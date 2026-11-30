// The R131 panel's live calls (workbench plan v2, section 2.2). One spend lease covers every voter's calls at their worst
// case, admitted through src/runner/spend.ts; each call goes through an in-process metering proxy on that lease, one slot
// per call, and the lease settles only from what the proxy metered. A reply already in the judge cache (keyed by
// judgeCacheKey: output digest, voter, rubric, effort and cap) is reused and costs nothing, but only when it answered the
// same blinded prompt byte for byte; only replies that count as votes are cached, so a failure is asked again. A proxy cap stop ends the run with exit 10 and records the stop on the lease, so the
// item admits nothing more. A voter whose route answers no
// call is a failed route: check prints the packet set for the Capy-subagent route, whose spend is off the ledger.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWANCE_SPENT, refusalIn } from "../adapters/claude-code/driver.ts";
import { judgeAnswer, judgeCacheKey, panelRequest, PANEL_ROUTES, providerStop } from "../adapters/judge.ts";
import type { ReasonCode } from "../errors/codes.ts";
import { recordStop, type RequireAdmission } from "../runner/ledger/ledger.ts";
import type { LocalLedger } from "../runner/ledger/local.ts";
import { priceRequest, reservationMicros } from "../runner/pricing/prices.ts";
import { MeteringProxy, reconcileJournal } from "../runner/proxy/metering-proxy.ts";
import { createSpend } from "../runner/spend.ts";
import { sha256, type PacketSet } from "./packets.ts";
import { bareModel } from "./roster.ts";
import { classify, type Reply } from "./score.ts";

/** The proxy retries a 429 or 5xx at most twice more inside 15 minutes; past that the call is a provider error. */
const RETRY = { attempts: 3, elapsed_ms: 900_000 };
/** Headroom on the summed worst case, because the proxy adds its routing and usage fields to each body before it reserves. */
const WORST_MARGIN = 1.1;

export interface LiveOptions {
  out: string;
  packets: PacketSet;
  record: string;
  local: LocalLedger;
  item: string;
  run_id: string;
  cacheDir: string | null;
  env: Record<string, string | undefined>;
  concurrency: number;
  requireAdmission?: RequireAdmission;
  fetch?: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  warn: (code: ReasonCode, message: string) => void;
}

export type LiveResult =
  | { ok: true; replies: Record<string, Reply[]>; failedRoutes: string[]; spend: { item: string; lease_id: string | null; reserved_micros: number; spent_micros: number; unknown_micros: number } }
  | { ok: false; code: ReasonCode; exit: 2 | 10; message: string };

interface Call {
  voter: string;
  label: string;
  provider: ReturnType<typeof panelRequest>["provider"];
  route: string;
  body: Record<string, unknown>;
  key: string;
  prompt_sha256: string;
  worst: number;
}

const cacheFile = (dir: string, key: string) => join(dir, key + ".json");

export async function runLive(o: LiveOptions): Promise<LiveResult> {
  const { receipt, prompts, prefix } = o.packets;
  const digest = new Map(receipt.items.map((i) => [i.label, i.output_digest]));
  const replies: Record<string, Reply[]> = Object.fromEntries(receipt.voters.map((v) => [v, []]));
  const calls: Call[] = [];
  for (const voter of receipt.voters)
    for (const label of receipt.orders[voter]!.order) {
      const req = panelRequest(voter, prompts[label]!, receipt.max_tokens, receipt.effort, prefix);
      const key = judgeCacheKey({ output_digest: digest.get(label)!, judge_model: voter, rubric_sha256: receipt.rubric_sha256, effort: receipt.effort, max_tokens: receipt.max_tokens });
      const prompt_sha256 = sha256(prompts[label]!);
      const stored = o.cacheDir && existsSync(cacheFile(o.cacheDir, key)) ? (JSON.parse(readFileSync(cacheFile(o.cacheDir, key), "utf8")) as Reply) : null;
      if (stored && stored.prompt_sha256 === prompt_sha256) replies[voter]!.push({ ...stored, label, micros: 0 });
      else calls.push({ voter, label, ...req, key, prompt_sha256, worst: reservationMicros(priceRequest(req.provider, req.body, receipt.max_tokens, req.route)) });
    }
  if (!calls.length) return { ok: true, replies, failedRoutes: [], spend: { item: o.item, lease_id: null, reserved_micros: 0, spent_micros: 0, unknown_micros: 0 } };

  const spend = createSpend({ record: o.record, local: o.local, run_id: o.run_id, ...(o.requireAdmission ? { requireAdmission: o.requireAdmission } : {}), warn: o.warn });
  const worst = Math.ceil(calls.reduce((s, c) => s + c.worst, 0) * WORST_MARGIN);
  const admitted = spend.admit(o.item, worst);
  if (!admitted.ok) return admitted;
  const lease = admitted.lease;
  const journal = join(o.out, "journal.ndjson");
  const proxy = new MeteringProxy({ ledger: o.local, leaseId: lease.lease_id, host: "127.0.0.1", managementSocket: join(tmpdir(), "panel-" + randomBytes(6).toString("hex") + ".sock"), managementToken: randomBytes(24).toString("hex"), journal, retry: RETRY, env: o.env, maxOutputTokens: receipt.max_tokens, ...(o.fetch ? { fetch: o.fetch as never } : {}) });
  proxy.start();
  let capStop: string | null = null;
  try {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(o.concurrency, calls.length) }, async () => {
        while (next < calls.length && capStop === null) {
          const c = calls[next++]!;
          const r = await send(proxy, c, lease.reserved_micros);
          const stop = r.status !== 200 ? refusalIn(r.error ?? "") : null;
          if (stop === "CAP_STOP" || (stop === "E_ALLOWANCE" && ALLOWANCE_SPENT.test(r.error ?? ""))) capStop ??= c.voter + " on " + c.label + " was refused " + stop + " by the metering proxy";
          replies[c.voter]!.push(r);
        }
      }),
    );
  } finally {
    proxy.stop();
  }
  await reconcileJournal(journal, o.local);
  if (capStop !== null) recordStop(o.record, lease.lease_id, "panel");
  const settled = spend.settle(lease);
  if (!settled.ok) return { ok: false, code: settled.code, exit: 2, message: settled.message };
  if (o.cacheDir) {
    mkdirSync(o.cacheDir, { recursive: true, mode: 0o700 });
    for (const c of calls) {
      const r = replies[c.voter]!.find((x) => x.label === c.label);
      if (!r || !("vote" in classify(r, receipt.labels))) continue;
      writeFileSync(cacheFile(o.cacheDir, c.key) + ".tmp", JSON.stringify(r), { mode: 0o600 });
      renameSync(cacheFile(o.cacheDir, c.key) + ".tmp", cacheFile(o.cacheDir, c.key));
    }
  }
  if (capStop !== null) return { ok: false, code: "CAP_STOP", exit: 10, message: "the lease on " + o.item + " ran out mid-run (" + capStop + "), so the check stopped, scored nothing and settled " + settled.close.spent_micros + " micro-dollars; a cap stop is never retried to change a verdict" };
  const failedRoutes = receipt.voters.filter((v) => calls.some((c) => c.voter === v) && !replies[v]!.some((r) => r.status === 200));
  return { ok: true, replies, failedRoutes, spend: { item: o.item, lease_id: lease.lease_id, reserved_micros: lease.reserved_micros, spent_micros: settled.close.spent_micros, unknown_micros: settled.close.unknown_micros } };

  async function send(p: MeteringProxy, c: Call, allowance: number): Promise<Reply> {
    const api = PANEL_ROUTES[c.voter]!.api;
    const b = p.bind({ cell: { run_id: o.run_id, arm: "panel", task: c.label, model: api, trial: 1, attempt: 1 }, models: [c.provider + ":" + api], allowance_micros: allowance });
    let status: number | null = null;
    let text = "";
    try {
      const res = await fetch("http://127.0.0.1:" + p.port + "/" + b.slot + "/" + c.provider + c.route, { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json", "anthropic-version": "2023-06-01" }, body: JSON.stringify(c.body), timeout: false } as RequestInit);
      status = res.status;
      text = await res.text();
    } catch (e) {
      text = e instanceof Error ? e.message : String(e);
    } finally {
      await p.finalize(b.meter_id);
      p.unbind(b.slot);
    }
    const micros = o.local.meters(lease.lease_id).get(b.meter_id)?.spent_micros ?? null;
    const base = { label: c.label, voter: c.voter, route: "api" as const, cache_key: c.key, prompt_sha256: c.prompt_sha256, micros };
    if (status !== 200) return { ...base, status, stop: null, text: "", error: text.slice(0, 2000) };
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      return { ...base, status, stop: { class: "unavailable", signal: null, refusal_part: false }, text: "", error: "the 200 reply is not JSON" };
    }
    const err = body?.error ?? body?.choices?.[0]?.error;
    return { ...base, status, stop: providerStop(c.provider, body), text: judgeAnswer(c.provider, body), ...(err != null ? { error: JSON.stringify(err).slice(0, 2000) } : {}) };
  }
}

/** Writes each voter's replies to replies/<voter>.jsonl. */
export function writeReplies(out: string, replies: Record<string, Reply[]>): void {
  mkdirSync(join(out, "replies"), { recursive: true });
  for (const [v, rs] of Object.entries(replies)) writeFileSync(join(out, "replies", bareModel(v) + ".jsonl"), rs.map((r) => JSON.stringify(r)).join("\n") + (rs.length ? "\n" : ""), { mode: 0o600 });
}
