// The R131 panel's live calls (workbench plan v2, section 2.2). One spend lease covers every voter's calls at their worst
// case on every attempt the proxy may send, admitted through src/runner/spend.ts; each call goes through an in-process metering proxy on that lease, one slot
// per call, and the lease settles only from what the proxy metered. A reply already in the judge cache (keyed by
// judgeCacheKey: output digest, voter, rubric, effort and cap) is reused and costs nothing, but only when it answered the
// same blinded prompt byte for byte; only replies that count as votes are cached, so a failure is asked again. A proxy cap
// stop ends the run with exit 10 and records the stop on the lease, so the item admits nothing more. Once the lease is
// admitted, every path, a throw included, writes replies/ and then settles the lease before the cache is touched; a cache
// write that fails is a warning, never a lost reply. A voter none of whose live calls the provider answered (a cache hit
// is not a live call, and a 200 carrying an error is not an answer) is a failed route: check prints the packet set for
// the Capy-subagent route, whose spend is off the ledger.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWANCE_SPENT, refusalIn } from "../adapters/claude-code/driver.ts";
import { judgeAnswer, judgeCacheKey, panelRequest, PANEL_ROUTES, providerStop, STOP_UNAVAILABLE } from "../adapters/judge.ts";
import type { ReasonCode } from "../errors/codes.ts";
import { recordStop, type RequireAdmission } from "../runner/ledger/ledger.ts";
import type { LocalLedger } from "../runner/ledger/local.ts";
import { priceRequest, reservationMicros } from "../runner/pricing/prices.ts";
import { MeteringProxy, reconcileJournal, UPSTREAM_DEADLINE_MS } from "../runner/proxy/metering-proxy.ts";
import { resolveReasoningBounds, type ResolvedReasoningBounds } from "../runner/reasoning-bounds.ts";
import { createSpend } from "../runner/spend.ts";
import { sha256, type PacketSet } from "./packets.ts";
import { bareModel } from "./roster.ts";
import { classify, type Reply } from "./score.ts";

/**
 * The proxy retries a 429 or 5xx at most twice more inside 15 minutes; past that the call is a provider error. A 5xx
 * without usage is charged at its reservation, so the lease reserves every attempt.
 */
export const RETRY = { attempts: 3, elapsed_ms: 900_000 };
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
  /** Optional per-call timeout override in ms (validated against reasoning-model bounds; >=300s for reasoning voters). */
  callTimeoutMs?: number;
  /** Explicit test-only escape hatch allowing undersized token caps or <300s timeouts in unit tests. */
  allowUnsafeTestOverride?: boolean;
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
  timeoutMs: number;
}

const cacheFile = (dir: string, key: string) => join(dir, key + ".json");

export async function runLive(o: LiveOptions): Promise<LiveResult> {
  const { receipt, prompts, prefix } = o.packets;
  const voterBounds = new Map<string, ResolvedReasoningBounds>();
  for (const voter of receipt.voters) {
    voterBounds.set(
      voter,
      resolveReasoningBounds(voter, {
        maxOutputTokens: receipt.max_tokens,
        ...(o.callTimeoutMs !== undefined ? { timeoutMs: o.callTimeoutMs } : {}),
        ...(o.allowUnsafeTestOverride ? { allowUnsafeTestOverride: true } : {}),
      }),
    );
  }
  const digest = new Map(receipt.items.map((i) => [i.label, i.output_digest]));
  const replies: Record<string, Reply[]> = Object.fromEntries(receipt.voters.map((v) => [v, []]));
  const calls: Call[] = [];
  for (const voter of receipt.voters) {
    const bounds = voterBounds.get(voter)!;
    const effectiveMaxTokens = bounds.maxOutputTokens;
    // When callTimeoutMs is not overridden, cover the metering proxy's retry start window plus a full final upstream
    // attempt (RETRY.elapsed_ms + UPSTREAM_DEADLINE_MS + 60s) so client aborts never cut off a valid in-flight retry.
    const clientTimeoutMs =
      o.callTimeoutMs !== undefined
        ? bounds.timeoutMs
        : Math.max(bounds.timeoutMs, RETRY.elapsed_ms + UPSTREAM_DEADLINE_MS + 60_000);
    for (const label of receipt.orders[voter]!.order) {
      const req = panelRequest(voter, prompts[label]!, effectiveMaxTokens, receipt.effort, prefix);
      const key = judgeCacheKey({ output_digest: digest.get(label)!, judge_model: voter, rubric_sha256: receipt.rubric_sha256, effort: receipt.effort, max_tokens: effectiveMaxTokens });
      const prompt_sha256 = sha256(prompts[label]!);
      let stored: Reply | null = null;
      if (o.cacheDir && existsSync(cacheFile(o.cacheDir, key)))
        try {
          stored = JSON.parse(readFileSync(cacheFile(o.cacheDir, key), "utf8")) as Reply;
        } catch (e) {
          o.warn("E_PANEL_CACHE", "cache entry " + cacheFile(o.cacheDir, key) + " is unreadable, so the call is made: " + (e instanceof Error ? e.message : String(e)));
        }
      if (stored?.prompt_sha256 === prompt_sha256) replies[voter]!.push({ ...stored, label, micros: 0 });
      else calls.push({ voter, label, ...req, key, prompt_sha256, worst: reservationMicros(priceRequest(req.provider, req.body, effectiveMaxTokens, req.route)), timeoutMs: clientTimeoutMs });
    }
  }
  if (!calls.length) {
    writeReplies(o.out, replies);
    return { ok: true, replies, failedRoutes: [], spend: { item: o.item, lease_id: null, reserved_micros: 0, spent_micros: 0, unknown_micros: 0 } };
  }

  const proxyMaxOutputTokens = Math.max(...[...voterBounds.values()].map((b) => b.maxOutputTokens), 1);
  const spend = createSpend({ record: o.record, local: o.local, run_id: o.run_id, ...(o.requireAdmission ? { requireAdmission: o.requireAdmission } : {}), warn: o.warn });
  const worst = Math.ceil(calls.reduce((s, c) => s + c.worst, 0) * RETRY.attempts * WORST_MARGIN);
  const admitted = spend.admit(o.item, worst);
  if (!admitted.ok) return admitted;
  const lease = admitted.lease;
  const journal = join(o.out, "journal.ndjson");
  let capStop: string | null = null;
  let thrown: { error: unknown } | null = null;
  const fail = (e: unknown) => {
    thrown ??= { error: e };
  };
  const answered = new Set<string>();
  let proxy: MeteringProxy | null = null;
  try {
    proxy = new MeteringProxy({ ledger: o.local, leaseId: lease.lease_id, host: "127.0.0.1", managementSocket: join(tmpdir(), "panel-" + randomBytes(6).toString("hex") + ".sock"), managementToken: randomBytes(24).toString("hex"), journal, retry: RETRY, env: o.env, maxOutputTokens: proxyMaxOutputTokens, ...(o.fetch ? { fetch: o.fetch as never } : {}) });
    proxy.start();
    const p = proxy;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(o.concurrency, calls.length) }, async () => {
        while (next < calls.length && capStop === null && thrown === null) {
          const c = calls[next++]!;
          try {
            const r = await send(p, c, lease.reserved_micros);
            const stop = r.status !== 200 ? refusalIn(r.error ?? "") : null;
            if (stop === "CAP_STOP" || (stop === "E_ALLOWANCE" && ALLOWANCE_SPENT.test(r.error ?? ""))) capStop ??= c.voter + " on " + c.label + " was refused " + stop + " by the metering proxy";
            const v = classify(r, receipt.labels);
            if (r.status === 200 && !("failure" in v && v.failure === "provider_error")) answered.add(c.voter);
            replies[c.voter]!.push(r);
          } catch (e) {
            fail(e);
          }
        }
      }),
    );
  } catch (e) {
    fail(e);
  }
  try {
    proxy?.stop();
  } catch (e) {
    fail(e);
  }
  try {
    await reconcileJournal(journal, o.local);
  } catch (e) {
    fail(e);
  }
  try {
    writeReplies(o.out, replies);
  } catch (e) {
    fail(e);
  }
  if (capStop !== null)
    try {
      recordStop(o.record, lease.lease_id, "panel");
    } catch (e) {
      fail(e);
    }
  const settled = spend.settle(lease);
  if (thrown !== null) {
    if (!settled.ok) o.warn(settled.code, settled.message);
    throw (thrown as { error: unknown }).error;
  }
  if (!settled.ok) return { ok: false, code: settled.code, exit: 2, message: settled.message };
  if (o.cacheDir) writeCache(o.cacheDir);
  if (capStop !== null) return { ok: false, code: "CAP_STOP", exit: 10, message: "the lease on " + o.item + " ran out mid-run (" + capStop + "), so the check stopped, scored nothing and settled " + settled.close.spent_micros + " micro-dollars; a cap stop is never retried to change a verdict" };
  const failedRoutes = receipt.voters.filter((v) => calls.some((c) => c.voter === v) && !answered.has(v));
  return { ok: true, replies, failedRoutes, spend: { item: o.item, lease_id: lease.lease_id, reserved_micros: lease.reserved_micros, spent_micros: settled.close.spent_micros, unknown_micros: settled.close.unknown_micros } };

  /** Caches each live reply that counts as a vote, through a temp file no other run shares. A failed write, or a temp file it cannot clean up because the cache lost its permissions mid-run, warns and keeps going. */
  function writeCache(dir: string): void {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      o.warn("E_PANEL_CACHE", "the judge cache " + dir + " cannot be made, so no reply was cached: " + (e instanceof Error ? e.message : String(e)));
      return;
    }
    const run = process.pid + "-" + randomBytes(6).toString("hex");
    for (const c of calls) {
      const r = replies[c.voter]!.find((x) => x.label === c.label);
      if (!r || !("vote" in classify(r, receipt.labels))) continue;
      const tmp = cacheFile(dir, c.key) + "." + run + ".tmp";
      try {
        writeFileSync(tmp, JSON.stringify(r), { mode: 0o600, flag: "wx" });
        renameSync(tmp, cacheFile(dir, c.key));
      } catch (e) {
        try {
          rmSync(tmp, { force: true });
        } catch {}
        o.warn("E_PANEL_CACHE", "the reply for " + c.voter + " on " + c.label + " was not cached: " + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  async function send(p: MeteringProxy, c: Call, allowance: number): Promise<Reply> {
    const api = PANEL_ROUTES[c.voter]!.api;
    const b = p.bind({ cell: { run_id: o.run_id, arm: "panel", task: c.label, model: api, trial: 1, attempt: 1 }, models: [c.provider + ":" + api], allowance_micros: allowance });
    let status: number | null = null;
    let text = "";
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("judge call timed out after " + c.timeoutMs + "ms")), c.timeoutMs);
    try {
      const res = await fetch("http://127.0.0.1:" + p.port + "/" + b.slot + "/" + c.provider + c.route, { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json", "anthropic-version": "2023-06-01" }, body: JSON.stringify(c.body), signal: ac.signal, timeout: false } as RequestInit);
      status = res.status;
      text = await res.text();
    } catch (e) {
      text = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
      await p.finalize(b.meter_id);
      p.unbind(b.slot);
    }
    const micros = o.local.meters(lease.lease_id).get(b.meter_id)?.spent_micros ?? null;
    const base = { label: c.label, voter: c.voter, route: "api" as const, cache_key: c.key, prompt_sha256: c.prompt_sha256, micros };
    if (status !== 200) return { ...base, status, stop: null, text: "", error: text.slice(0, 2000) };
    try {
      const body = JSON.parse(text);
      const answer = judgeAnswer(c.provider, body);
      if (typeof answer !== "string") throw new Error("its answer is not text");
      const err = body?.error ?? body?.choices?.[0]?.error;
      return { ...base, status, stop: providerStop(c.provider, body), text: answer, ...(err != null ? { error: String(JSON.stringify(err)).slice(0, 2000) } : {}) };
    } catch (e) {
      return { ...base, status, stop: { ...STOP_UNAVAILABLE }, text: "", error: "the 200 reply is not the provider's reply shape: " + (e instanceof Error ? e.message : String(e)) };
    }
  }
}

/** Writes each voter's replies to replies/<voter>.jsonl. */
export function writeReplies(out: string, replies: Record<string, Reply[]>): void {
  mkdirSync(join(out, "replies"), { recursive: true });
  for (const [v, rs] of Object.entries(replies)) writeFileSync(join(out, "replies", bareModel(v) + ".jsonl"), rs.map((r) => JSON.stringify(r)).join("\n") + (rs.length ? "\n" : ""), { mode: 0o600 });
}
