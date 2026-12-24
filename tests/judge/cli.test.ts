// End-to-end keyless tests for gstack-evals panel (src/judge/cli.ts): the real metering proxy, local ledger and spend
// lease against a fake upstream, the cap stop, the Capy-subagent fallback, and the Judge check block run through the
// real wiki:check rules.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimOut, panelCli } from "../../src/judge/cli.ts";
import { CODES } from "../../src/errors/codes.ts";
import { recordApproval, ledgerStatus } from "../../src/runner/ledger/ledger.ts";
import { checkWiki } from "../../scripts/wiki.ts";
import { createSpend } from "../../src/runner/spend.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const DOLLAR = 1_000_000;
const KEYS = { ANTHROPIC_API_KEY: "sk-ant-test-0123456789", OPENAI_API_KEY: "sk-openai-test-0123456789", OPENROUTER_API_KEY: "sk-or-test-0123456789" };

/** A run world: n labelled items whose text names the true label, two anchors, the judge's labels and a ledger item. */
function world(n: number, cap = 50 * DOLLAR, judgeWrong = 0) {
  const d = mkdtempSync(join(tmpdir(), "panel-cli-"));
  dirs.push(d);
  const items = [
    ...Array.from({ length: n }, (_, i) => ({ id: "t" + i, arm: i % 2 ? "gstack" : "none", text: "Output " + i + " from arm " + (i % 2 ? "gstack" : "none") + ". TRUE=" + (i % 3 ? "pass" : "fail") })),
    { id: "a-pass", anchor: "pass", text: "Anchor. TRUE=pass" },
    { id: "a-fail", anchor: "fail", text: "Anchor. TRUE=fail" },
  ];
  writeFileSync(join(d, "items.json"), JSON.stringify({ labels: ["pass", "fail"], scores: ["anthropic/claude-opus-5-5"], blind_terms: ["none"], items }));
  writeFileSync(join(d, "labels.json"), JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => ["t" + i, (i % 3 ? "pass" : "fail") === "pass" ? (i < judgeWrong ? "fail" : "pass") : i < judgeWrong ? "pass" : "fail"]))));
  writeFileSync(join(d, "rubric.md"), "Label pass when the output is correct, fail when it is not.");
  const record = join(d, "record");
  recordApproval(record, { action: "init", item: "panel-proof", cap_micros: cap, quotes: [{ words: "(test) approve the panel proof", by: "Captain", source: "test" }], admission: "warn" });
  const args = (out: string) => ["check", "--judge", "openai/gpt-6.2-astra", "--items", join(d, "items.json"), "--rubric", join(d, "rubric.md"), "--labels", join(d, "labels.json"), "--out", join(d, out), "--item", "panel-proof", "--ledger", join(d, "ledger.sqlite"), "--record", record, "--max-tokens", "2000"];
  return { d, record, args };
}

/** A fake upstream in each provider's response shape: it reads TRUE=<label> from the prompt and answers it. */
function upstream(o: { seen?: Array<{ url: string; body: any }>; inputTokens?: number } = {}) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    o.seen?.push({ url: u, body });
    const prompt = JSON.stringify(body);
    const label = /TRUE=(pass|fail)/.exec(prompt)?.[1] ?? "pass";
    const answer = JSON.stringify({ label });
    if (u.includes("openrouter.ai")) {
      return Response.json({ id: "gen-1", model: body.model, provider: "Google", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage: { prompt_tokens: o.inputTokens ?? 200, completion_tokens: 10 } });
    }
    if (u.includes("api.openai.com")) return Response.json({ id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: answer }] }], usage: { input_tokens: 200, output_tokens: 10 } });
    return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: answer }], stop_reason: "end_turn", usage: { input_tokens: 200, output_tokens: 10 } });
  };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

describe("panel check through the metering proxy", () => {
  test("a judge that agrees passes; every call is metered on one lease, OpenRouter voters pin ZDR providers with effort, 4th family seats automatically, and nothing goes to the judge's family", async () => {
    const w = world(100);
    const seen: Array<{ url: string; body: any }> = [];
    const c = io();
    const code = await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never });
    expect(c.err.filter((l) => !l.startsWith("RIG_UNPROVEN"))).toEqual([]);
    expect(code).toBe(0);
    expect(seen).toHaveLength(408);
    const openrouter = seen.filter((s) => s.url.includes("openrouter.ai"));
    expect(openrouter).toHaveLength(306);
    expect(new Set(openrouter.map((s) => s.body.model))).toEqual(new Set(["google/gemini-4-neon", "google/gemini-4-carbon", "x-ai/grok-4.7"]));
    const gemini = openrouter.filter((s) => s.body.model.startsWith("google/"));
    expect(gemini).toHaveLength(204);
    expect(gemini.every((s) => s.body.provider.only[0] === "google-vertex" && s.body.reasoning.effort === "medium")).toBe(true);
    const grok = openrouter.filter((s) => s.body.model === "x-ai/grok-4.7");
    expect(grok).toHaveLength(102);
    expect(grok.every((s) => s.body.provider.only[0] === "xai" && s.body.provider.zdr === true && s.body.provider.data_collection === "deny" && s.body.reasoning.effort === "medium")).toBe(true);
    expect(seen.filter((s) => s.url.includes("api.openai.com"))).toHaveLength(0);
    for (const s of seen) expect(JSON.stringify(s.body)).not.toMatch(/gstack|"t\d+"/);
    const result = JSON.parse(readFileSync(join(w.d, "run1", "result.json"), "utf8"));
    expect(result).toMatchObject({ verdict: "pass", weighting: "family-1.0", total_family_weight: 3, majority_items: 100, cant_tell: 0, cant_tell_cap: 0.15, kappa: 1, kappa_ci95: { low: 1, high: 1, se: 0, method: "fleiss-cohen-everitt-1969" }, off_ledger: [] });
    expect(result.spend.spent_micros).toBeGreaterThan(0);
    expect(result.spend.unknown_micros).toBe(0);
    const status = ledgerStatus(w.record, "panel-proof")[0]!;
    expect(status.leases).toBe(1);
    const receipt = JSON.parse(readFileSync(join(w.d, "run1", "receipt.json"), "utf8"));
    expect(receipt.regime).toBe("amended");
    expect(receipt.weighting).toBe("family-1.0");
    expect(receipt.voter_weights["google/gemini-4-neon"]).toEqual({ num: 1, den: 2, value: 0.5, family: "google" });
    expect(receipt.voter_weights["anthropic/claude-opus-5-6"]).toEqual({ num: 1, den: 1, value: 1, family: "anthropic" });
    expect(receipt.voter_weights["x-ai/grok-4.7"]).toEqual({ num: 1, den: 1, value: 1, family: "x-ai" });
    expect(Object.values(receipt.orders).every((o: any) => /^[0-9a-f]{64}$/.test(o.seed))).toBe(true);
    expect(readdirSync(join(w.d, "run1", "packets")).sort()).toEqual(["claude-opus-5-6", "gemini-4-carbon", "gemini-4-neon", "grok-4-7"]);

    const block = readFileSync(join(w.d, "run1", "judge-check.md"), "utf8");
    expect(block).toContain("Label notes: checked by a model panel, not people");
    expect(block).toContain("Panel: gemini-4-neon, gemini-4-carbon, claude-opus-5-6, grok-4-7");
    expect(block).toContain("Panel vote: family-weighted majority");
    expect(block).toContain("Panel weighting: family-1.0 (1.0 per provider family; total weight 3)");
    expect(block).toContain("Kappa 1.000 (95% CI [1.000, 1.000])");
    expect(block).toContain("can't tell on 0 of 100 (0.0%, cap 15%)");
    expect(block).toContain("| Voter | Family | Weight | Votes | Failures | Anchors | Kappa vs judge |");
    expect(block).toContain("span 3 provider families");
    expect(block).toContain("Panel check: pass\nPanel floor: 100 majority items\n");
    expect(wikiProblems(block, "2026-12-24")).toEqual([]);
    expect(wikiProblems(block, "2026-11-30").length).toBeGreaterThan(0);
    expect(wikiProblems(block, "2026-11-29").length).toBeGreaterThan(0);

    const rescore = io();
    expect(await panelCli(["score", "--out", join(w.d, "run1")], { env: KEYS, io: rescore.io })).toBe(2);
    expect(rescore.err[0]).toContain("already holds a verdict");

    const again = io();
    expect(await panelCli(w.args("run1"), { env: KEYS, io: again.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    expect(again.err[0]).toContain("is not empty");
  });

  test("the judge cache reuses replies by digest, so a rerun on the same items, rubric, effort and cap spends nothing", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    const first = await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never });
    expect(first).toBe(0);
    const seen: Array<{ url: string; body: any }> = [];
    expect(await panelCli([...w.args("run2"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(0);
    expect(seen).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(w.d, "run2", "result.json"), "utf8")).spend).toMatchObject({ lease_id: null, spent_micros: 0 });
  });

  test("a cached reply is reused only for the same blinded prompt: a new blind term calls every voter again on each item it changes", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    const m = JSON.parse(readFileSync(join(w.d, "items.json"), "utf8"));
    writeFileSync(join(w.d, "items.json"), JSON.stringify({ ...m, blind_terms: ["none", "Output"] }));
    const seen: Array<{ url: string; body: any }> = [];
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const args = w.args("run2").map((a) => (a === "panel-proof" ? "panel-proof-2" : a));
    expect(await panelCli([...args, "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(0);
    expect(seen).toHaveLength(400);
    expect(seen.every((s) => !JSON.stringify(s.body).includes("Anchor."))).toBe(true);
  });

  test("a judge from the lab of a model it scores is refused before any packet, lease or call", async () => {
    const w = world(100);
    const m = JSON.parse(readFileSync(join(w.d, "items.json"), "utf8"));
    writeFileSync(join(w.d, "items.json"), JSON.stringify({ ...m, scores: ["openai/gpt-6.2-sol"] }));
    const seen: Array<{ url: string; body: any }> = [];
    const c = io();
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(2);
    expect(c.err[0]).toStartWith("E_PANEL_ITEMS the judge openai/gpt-6.2-astra is from the same lab as openai/gpt-6.2-sol");
    expect(seen).toHaveLength(0);
    expect(ledgerStatus(w.record, "panel-proof")[0]!.leases).toBe(0);
  });

  test("a lease that runs out mid-run is a cap stop: exit 10, the stop is recorded on the item, nothing is scored, and paid replies still reach replies/ and the cache", async () => {
    const w = world(100);
    const c = io();
    const cache = join(w.d, "cache");
    expect(await panelCli([...w.args("run1"), "--concurrency", "1", "--cache", cache], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ inputTokens: 3_000_000 }) as never })).toBe(10);
    expect(readdirSync(cache).length).toBeGreaterThan(0);
    expect(c.err.find((l) => l.startsWith("CAP_STOP"))).toContain("ran out mid-run");
    expect(existsSync(join(w.d, "run1", "judge-check.md"))).toBe(false);
    expect(readFileSync(join(w.d, "run1", "replies", "gemini-4-neon.jsonl"), "utf8")).toContain('"status":200');
    expect(JSON.parse(readFileSync(join(w.d, "run1", "run.json"), "utf8"))).toMatchObject({ mode: "check", state: "stopped" });
    const score = io();
    expect(await panelCli(["score", "--out", join(w.d, "run1")], { env: KEYS, io: score.io })).toBe(2);
    expect(score.err[0]).toStartWith("E_PANEL_ITEMS " + join(w.d, "run1") + " stopped with CAP_STOP");
    const spend = createSpend({ record: w.record, local: null, run_id: JSON.parse(readFileSync(join(w.d, "run1", "run.json"), "utf8")).run_id, requireAdmission: () => null });
    expect(spend.admit("panel-proof", DOLLAR, { kind: "batch", journal: join(w.d, "b.jsonl") })).toMatchObject({ ok: false, code: "CAP_STOP", exit: 10 });
  });

  test("a reply that is not a vote is never cached, so a rerun asks that voter again", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    const base = upstream();
    const truncatedOpus = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes("api.anthropic.com")) return base(url, init);
      return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: '{"label": "pa' }], stop_reason: "max_tokens", usage: { input_tokens: 200, output_tokens: 10 } });
    }) as never;
    // Under amended R138, truncated Opus still leaves Google (1.0) + Grok (1.0) = 2.0 > 1.5 so run1 passes (exit 0), while Opus's truncated replies are never cached.
    expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: truncatedOpus })).toBe(0);
    expect(JSON.parse(readFileSync(join(w.d, "run1", "result.json"), "utf8"))).toMatchObject({ verdict: "pass", majority_items: 100, cant_tell: 0 });
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const seen: Array<{ url: string; body: any }> = [];
    expect(await panelCli([...w.args("run2").map((a) => (a === "panel-proof" ? "panel-proof-2" : a)), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(0);
    expect(seen).toHaveLength(102);
    expect(seen.every((s) => s.url.includes("api.anthropic.com"))).toBe(true);
  });

  test("Capy-subagent replies are refused for a voter that answered on its API route", async () => {
    const w = world(100);
    expect(await panelCli(w.args("run1"), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    const out = join(w.d, "run1");
    rmSync(join(out, "result.json"));
    writeFileSync(join(out, "replies", "gemini-4-neon.capy.jsonl"), "");
    const c = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: c.io })).toBe(2);
    expect(c.err[0]).toContain("google/gemini-4-neon answered on its API route");
  });

  test("a judge that disagrees fails its check with exit 3, and too few items is incomplete with exit 2", async () => {
    const w = world(100, 50 * DOLLAR, 40);
    const c = io();
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(3);
    expect(c.err.some((l) => l.startsWith("E_PANEL_KAPPA"))).toBe(true);
    const small = world(10);
    const s = io();
    expect(await panelCli(small.args("run1"), { env: KEYS, io: s.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    expect(s.err.some((l) => l.startsWith("E_PANEL_INCOMPLETE"))).toBe(true);
  });

  test("a worst case past the item's cap is a cap stop: exit 10, no lease and no call", async () => {
    const w = world(100, 100_000);
    const seen: Array<{ url: string; body: any }> = [];
    const c = io();
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(10);
    expect(c.err[0]).toStartWith("CAP_STOP");
    expect(seen).toHaveLength(0);
    expect(ledgerStatus(w.record, "panel-proof")[0]!.leases).toBe(0);
  });

  test("a failed provider route (no OpenRouter key) prints the Capy-subagent packet set; score refuses until those replies are in, then marks them off the ledger", async () => {
    const w = world(100);
    const c = io();
    const seen: Array<{ url: string; body: any }> = [];
    expect(await panelCli(w.args("run1"), { env: { ...KEYS, OPENROUTER_API_KEY: undefined }, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(2);
    expect(seen.filter((s) => s.url.includes("openrouter.ai"))).toHaveLength(0);
    const err = c.err.join("\n");
    expect(err).toContain("E_PANEL_ROUTE_FALLBACK google/gemini-4-neon, google/gemini-4-carbon, x-ai/grok-4.7 answered no call");
    expect(err).toContain("off the ledger");
    const out = join(w.d, "run1");
    expect(existsSync(join(out, "replies", "gemini-4-neon.api-failed.jsonl"))).toBe(true);
    expect(existsSync(join(out, "replies", "grok-4-7.api-failed.jsonl"))).toBe(true);
    const pending = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: pending.io })).toBe(2);
    expect(pending.err[0]).toStartWith("E_PANEL_ROUTE_FALLBACK no replies yet from google/gemini-4-neon, google/gemini-4-carbon, x-ai/grok-4.7");
    for (const v of ["gemini-4-neon", "gemini-4-carbon", "grok-4-7"]) {
      const lines = readdirSync(join(out, "packets", v)).map((f) => {
        const label = f.replace(/^\d+-/, "").replace(/\.txt$/, "");
        const truth = /TRUE=(pass|fail)/.exec(readFileSync(join(out, "packets", v, f), "utf8"))![1];
        return JSON.stringify({ label, text: JSON.stringify({ label: truth }) });
      });
      writeFileSync(join(out, "replies", v + ".capy.jsonl"), lines.join("\n") + "\n");
    }
    const done = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: done.io })).toBe(0);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.off_ledger).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "x-ai/grok-4.7"]);
    expect(result.spend.spent_micros).toBeGreaterThan(0);
    const block = readFileSync(join(out, "judge-check.md"), "utf8");
    expect(block).toContain("answered through Capy subagents, so that spend is not on the ledger");
    expect(wikiProblems(block, "2026-12-24")).toEqual([]);
  });

  test("panel packets writes the blind set and spends nothing", async () => {
    const w = world(4);
    const c = io();
    const args = w.args("pk").filter((_, i, a) => !["--item", "--ledger", "--record"].includes(a[i]!) && !["--item", "--ledger", "--record"].includes(a[i - 1]!));
    expect(await panelCli(["packets", ...args.slice(1)], { env: {}, io: c.io })).toBe(0);
    expect(c.out[0]).toContain("Capy subagent on google/gemini-4-neon");
    expect(readdirSync(join(w.d, "pk", "packets", "gemini-4-neon"))).toHaveLength(6);
  });
});

/** Capy-subagent replies for each voter's packets, each answering the label the packet's text names. */
function capyReplies(out: string, voters: string[]): void {
  mkdirSync(join(out, "replies"), { recursive: true });
  for (const v of voters) {
    const lines = readdirSync(join(out, "packets", v)).map((f) => {
      const label = f.replace(/^\d+-/, "").replace(/\.txt$/, "");
      const truth = /TRUE=(pass|fail)/.exec(readFileSync(join(out, "packets", v, f), "utf8"))![1];
      return JSON.stringify({ label, text: JSON.stringify({ label: truth }) });
    });
    writeFileSync(join(out, "replies", v + ".capy.jsonl"), lines.join("\n") + "\n");
  }
}

/** An upstream that holds every call until release(), so a test can look at a run while it is spending. */
function held() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const base = upstream();
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    await gate;
    return base(url, init);
  }) as never;
  const started = async () => {
    for (let i = 0; calls === 0 && i < 400; i++) await Bun.sleep(5);
    expect(calls).toBeGreaterThan(0);
  };
  return { fetch, release, started };
}

/** The base upstream, with Opus answered by reply() instead. */
const opusAnswers = (reply: () => Response) => {
  const base = upstream();
  return (async (url: string | URL | Request, init?: RequestInit) => (String(url).includes("api.anthropic.com") ? reply() : base(url, init))) as never;
};
const fiveHundred = () => new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), { status: 500, headers: { "content-type": "application/json", "retry-after-ms": "1" } });
const VOTERS = ["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-6", "grok-4-7"];

describe("pre-live-panel hardening", () => {
  test("a live check writes run.json as running before it spends, so a check killed mid-spend is never scored from replies planted later", async () => {
    const w = world(100);
    const h = held();
    const out = join(w.d, "run1");
    const running = panelCli(w.args("run1"), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: h.fetch });
    await h.started();
    expect(JSON.parse(readFileSync(join(out, "run.json"), "utf8"))).toMatchObject({ mode: "check", state: "running", item: "panel-proof" });
    expect(ledgerStatus(w.record, "panel-proof")[0]!.open_lease).toBeTruthy();
    capyReplies(out, VOTERS);
    const c = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: c.io })).toBe(2);
    expect(c.err[0]).toStartWith("E_PANEL_ITEMS " + out + " holds a live check on panel-proof that never finished");
    expect(existsSync(join(out, "result.json"))).toBe(false);
    rmSync(join(out, "replies"), { recursive: true });
    h.release();
    expect(await running).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "run.json"), "utf8"))).toMatchObject({ mode: "check", state: "replied", failed_routes: [] });
  });

  test("a check run's answered voter cannot be replaced by Capy-subagent replies, and a packets run holds no API replies", async () => {
    const w = world(100);
    expect(await panelCli(w.args("run1"), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    const out = join(w.d, "run1");
    rmSync(join(out, "result.json"));
    rmSync(join(out, "replies", "gemini-4-neon.jsonl"));
    capyReplies(out, ["gemini-4-neon"]);
    const c = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: c.io })).toBe(2);
    expect(c.err[0]).toContain("google/gemini-4-neon has no API replies");
    const args = w.args("pk").filter((_, i, a) => !["--item", "--ledger", "--record"].includes(a[i]!) && !["--item", "--ledger", "--record"].includes(a[i - 1]!));
    expect(await panelCli(["packets", ...args.slice(1)], { env: {}, io: io().io })).toBe(0);
    capyReplies(join(w.d, "pk"), VOTERS);
    writeFileSync(join(w.d, "pk", "replies", "claude-opus-5-6.jsonl"), "");
    const p = io();
    expect(await panelCli(["score", "--out", join(w.d, "pk")], { env: KEYS, io: p.io })).toBe(2);
    expect(p.err[0]).toContain("is in a panel packets run, which made no API calls");
  });

  test("--out is claimed by an exclusive create: of two processes claiming one directory at once, exactly one wins", async () => {
    const root = mkdtempSync(join(tmpdir(), "panel-claim-"));
    dirs.push(root);
    const script = "import { claimOut } from " + JSON.stringify(join(import.meta.dir, "../../src/judge/cli.ts")) + "; process.stdout.write(String(claimOut(process.argv[1], { mode: 'packets' }) === null));";
    for (let i = 0; i < 8; i++) {
      const out = join(root, "o" + i);
      const procs = [0, 1, 2].map(() => Bun.spawn([process.execPath, "-e", script, out], { stdout: "pipe" }));
      const won = await Promise.all(procs.map((p) => new Response(p.stdout).text()));
      expect(won.filter((x) => x === "true")).toHaveLength(1);
    }
    const used = join(root, "used");
    mkdirSync(used);
    writeFileSync(join(used, "receipt.json"), "{}");
    expect(claimOut(used, { mode: "packets" })).toContain("is not empty");
    expect(readdirSync(used)).toEqual(["receipt.json"]);
  });

  test("a throw after the lease is admitted still writes replies, settles the lease, writes stopped.json, and the run is never scored", async () => {
    const w = world(100);
    const h = held();
    const out = join(w.d, "run1");
    const running = panelCli(w.args("run1"), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: h.fetch });
    await h.started();
    writeFileSync(join(out, "replies"), "a file where replies/ goes, so writing the replies throws");
    h.release();
    await expect(running).rejects.toThrow();
    expect(ledgerStatus(w.record, "panel-proof")[0]!.open_lease).toBeFalsy();
    expect(ledgerStatus(w.record, "panel-proof")[0]!.committed_micros).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(out, "stopped.json"), "utf8")).code).toBe("E_INTERNAL");
    expect(JSON.parse(readFileSync(join(out, "run.json"), "utf8"))).toMatchObject({ state: "stopped" });
    const c = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: c.io })).toBe(2);
    expect(c.err[0]).toContain("stopped with E_INTERNAL");
  });

  test("a 200 reply in the wrong shape is a failed reply for that item, not a throw past settlement", async () => {
    const w = world(100);
    const c = io();
    const bad = opusAnswers(() => Response.json({ id: "msg_1", type: "message", content: "not a list", stop_reason: "end_turn", usage: { input_tokens: 200, output_tokens: 10 } }));
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: bad })).toBe(2);
    expect(c.err.join("\n")).toContain("E_PANEL_ROUTE_FALLBACK anthropic/claude-opus-5-6 answered no call");
    expect(ledgerStatus(w.record, "panel-proof")[0]!.open_lease).toBeFalsy();
    const failed = readFileSync(join(w.d, "run1", "replies", "claude-opus-5-6.api-failed.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(failed).toHaveLength(102);
    expect(failed.every((r) => r.status === 200 && r.error.startsWith("the 200 reply is not the provider's reply shape"))).toBe(true);
  });

  test("replies reach replies/ before the cache, and a cache that cannot be written is a warning, never a lost reply", async () => {
    const w = world(100);
    const c = io();
    expect(await panelCli([...w.args("run1"), "--cache", join(w.d, "items.json", "cache")], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    expect(c.err.filter((l) => l.startsWith("E_PANEL_CACHE"))).toHaveLength(1);
    expect(readdirSync(join(w.d, "run1", "replies")).sort()).toEqual(VOTERS.map((v) => v + ".jsonl").sort());
  });

  test("cache writes use a temp name of their own, so a temp file another run left at the shared name does not block them", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    const names = readdirSync(cache);
    expect(names).toHaveLength(408);
    for (const n of names) {
      rmSync(join(cache, n));
      mkdirSync(join(cache, n + ".tmp"));
    }
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const c = io();
    expect(await panelCli([...w.args("run2").map((a) => (a === "panel-proof" ? "panel-proof-2" : a)), "--cache", cache], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    expect(c.err.filter((l) => l.startsWith("E_PANEL_CACHE"))).toEqual([]);
    expect(readdirSync(cache).filter((n) => n.endsWith(".json")).sort()).toEqual(names.sort());
  });

  test("the lease reserves every attempt the proxy may send, so charged 5xx retries leave a failed route, not a cap stop", async () => {
    const w = world(10);
    const c = io();
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: opusAnswers(fiveHundred) })).toBe(2);
    expect(c.err.some((l) => l.startsWith("CAP_STOP"))).toBe(false);
    expect(c.err.join("\n")).toContain("E_PANEL_ROUTE_FALLBACK anthropic/claude-opus-5-6 answered no call");
    const spend = JSON.parse(readFileSync(join(w.d, "run1", "result.json"), "utf8")).spend;
    expect(spend.spent_micros).toBeLessThanOrEqual(spend.reserved_micros);
  });

  test("a voter whose live calls the provider answered only with a 200-wrapped error is a failed route", async () => {
    const w = world(100);
    const c = io();
    const wrapped = opusAnswers(() => Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    expect(await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: wrapped })).toBe(2);
    expect(c.err.join("\n")).toContain("E_PANEL_ROUTE_FALLBACK anthropic/claude-opus-5-6 answered no call");
  });

  test("cache hits do not count as a live route answering: a voter whose only live call failed is a failed route", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    const m = JSON.parse(readFileSync(join(w.d, "items.json"), "utf8"));
    m.items[0].text += " Changed.";
    writeFileSync(join(w.d, "items.json"), JSON.stringify(m));
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const c = io();
    expect(await panelCli([...w.args("run2").map((a) => (a === "panel-proof" ? "panel-proof-2" : a)), "--cache", cache], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: opusAnswers(fiveHundred) })).toBe(2);
    expect(c.err.join("\n")).toContain("E_PANEL_ROUTE_FALLBACK anthropic/claude-opus-5-6 answered no call");
  });

  test("--frozen takes only a real calendar day", async () => {
    const w = world(4);
    const args = w.args("pk").filter((_, i, a) => !["--item", "--ledger", "--record"].includes(a[i]!) && !["--item", "--ledger", "--record"].includes(a[i - 1]!)).slice(1);
    for (const bad of ["2026-13-45", "2026-02-30", "2026-11-31", "26-11-20"]) {
      const c = io();
      expect(await panelCli(["packets", ...args, "--frozen", bad], { env: {}, io: c.io })).toBe(2);
      expect(c.err[0]).toStartWith("E_USAGE --frozen takes the plan's freeze date as a real day");
    }
    expect(await panelCli(["packets", ...args, "--frozen", "2024-02-29"], { env: {}, io: io().io })).toBe(0);
    const frozenRec = JSON.parse(readFileSync(join(w.d, "pk", "receipt.json"), "utf8"));
    expect(frozenRec.floor).toBe(40);
    expect(frozenRec.regime).toBe("legacy");
  });

  test("each check gets its own ledger run id, so two --out dirs with the same last name never share one; --run-id names it", async () => {
    const w = world(4);
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const a = join("a", "out");
    const b = join("b", "out");
    expect(await panelCli(w.args(a), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    expect(await panelCli(w.args(b).map((x) => (x === "panel-proof" ? "panel-proof-2" : x)), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    const runOf = (out: string) => JSON.parse(readFileSync(join(w.d, out, "run.json"), "utf8")).run_id as string;
    expect(runOf(a)).toMatch(/^panel-out-[0-9a-f]{8}$/);
    expect(runOf(b)).toMatch(/^panel-out-[0-9a-f]{8}$/);
    expect(runOf(a)).not.toBe(runOf(b));
    expect(createSpend({ record: w.record, local: null, run_id: runOf(b), requireAdmission: () => null }).admit("panel-proof", 1, { kind: "batch", journal: join(w.d, "b.jsonl") })).toMatchObject({ ok: false, code: "E_ITEM_BOUND" });
    recordApproval(w.record, { action: "init", item: "panel-proof-3", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a third panel run", by: "Captain", source: "test" }], admission: "warn" });
    const c = io();
    expect(await panelCli([...w.args("named").map((x) => (x === "panel-proof" ? "panel-proof-3" : x)), "--run-id", "proof-2026-11-30"], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    expect(runOf("named")).toBe("proof-2026-11-30");
    expect(c.out.join("\n")).toContain("(run proof-2026-11-30)");
    const bad = io();
    expect(await panelCli([...w.args("bad"), "--run-id", "has space"], { env: KEYS, io: bad.io })).toBe(2);
    expect(bad.err[0]).toStartWith("E_USAGE --run-id takes 1 to 128 letters");
    expect(existsSync(join(w.d, "bad"))).toBe(false);
    recordApproval(w.record, { action: "init", item: "panel-proof-4", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a fourth panel run", by: "Captain", source: "test" }], admission: "warn" });
    expect(await panelCli(w.args("blind packets").map((x) => (x === "panel-proof" ? "panel-proof-4" : x)), { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream() as never })).toBe(2);
    expect(runOf("blind packets")).toMatch(/^panel-blind_packets-[0-9a-f]{8}$/);
    const pk = w.args("spaced packets").filter((_, i, a) => !["--item", "--ledger", "--record"].includes(a[i]!) && !["--item", "--ledger", "--record"].includes(a[i - 1]!)).slice(1);
    expect(await panelCli(["packets", ...pk], { env: {}, io: io().io })).toBe(0);
  });

  test("run.json says replied before result.json is written, so a kill after the lease settled never leaves a run score refuses as live", async () => {
    const w = world(100);
    const out = join(w.d, "run1");
    const dies = { out: (s: string) => { if (s.startsWith("Spend on")) throw new Error("killed"); }, err: () => {} };
    await expect(panelCli(w.args("run1"), { env: KEYS, io: dies, requireAdmission: () => null, fetch: upstream() as never })).rejects.toThrow("killed");
    expect(JSON.parse(readFileSync(join(out, "run.json"), "utf8"))).toMatchObject({ mode: "check", state: "replied", failed_routes: [], spend: { item: "panel-proof" } });
    expect(ledgerStatus(w.record, "panel-proof")[0]!.open_lease).toBeFalsy();
    rmSync(join(out, "result.json"), { force: true });
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: io().io })).toBe(0);
    const spent = JSON.parse(readFileSync(join(out, "result.json"), "utf8")).spend;
    expect(spent).toMatchObject({ item: "panel-proof" });
    expect(spent.spent_micros).toBe(ledgerStatus(w.record, "panel-proof")[0]!.committed_micros);
  });

  test("a cache that loses its permissions mid-write, so a temp file cannot be cleaned up, is a warning: the settled run still scores", async () => {
    const w = world(100);
    const cache = join(w.d, "cache");
    const inCache = (p: unknown) => String(p).startsWith(cache) && String(p).endsWith(".tmp");
    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    const rename = spyOn(fs, "renameSync").mockImplementation(((a: fs.PathLike, b: fs.PathLike) => {
      if (inCache(a)) throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      return realRename(a, b);
    }) as never);
    const rm = spyOn(fs, "rmSync").mockImplementation(((p: fs.PathLike, o?: fs.RmOptions) => {
      if (inCache(p)) throw Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" });
      return realRm(p, o);
    }) as never);
    const c = io();
    try {
      expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream() as never })).toBe(0);
    } finally {
      rename.mockRestore();
      rm.mockRestore();
    }
    expect(c.err.some((l) => l.startsWith("E_PANEL_CACHE ") && l.includes("was not cached"))).toBe(true);
    expect(JSON.parse(readFileSync(join(w.d, "run1", "run.json"), "utf8"))).toMatchObject({ state: "replied" });
    expect(existsSync(join(w.d, "run1", "judge-check.md"))).toBe(true);
  });

  test("panel score refuses an unfinished legacy receipt without family-1.0 weighting before prompting for missing replies", async () => {
    const w = world(100);
    const out = join(w.d, "legacy");
    expect(await panelCli(["packets", "--judge", "openai/gpt-6.2-astra", "--items", join(w.d, "items.json"), "--rubric", join(w.d, "rubric.md"), "--labels", join(w.d, "labels.json"), "--out", out], { env: {}, io: io().io })).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "receipt.json"), "utf8"));
    delete rec.weighting;
    delete rec.voter_weights;
    writeFileSync(join(out, "receipt.json"), JSON.stringify(rec, null, 2) + "\n");
    const c = io();
    expect(await panelCli(["score", "--out", out], { env: {}, io: c.io })).toBe(2);
    expect(c.err[0]).toStartWith("E_PANEL_ITEMS missing or unsupported panel weighting");
    expect(c.err.join("\n")).not.toContain("E_PANEL_ROUTE_FALLBACK");
  });

  test("--exclude-family drops named families, backfills DeepSeek V4 Pro / Muse Spark 1.3 with ZDR routing, passes wiki:check, and refuses invalid/over-excluded input before claiming --out", async () => {
    const w = world(100);
    const seen: Array<{ url: string; body: any }> = [];
    const c = io();
    expect(await panelCli([...w.args("ex1"), "--exclude-family", "anthropic"], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(0);
    expect(new Set(seen.map((s) => s.body.model))).toEqual(new Set(["google/gemini-4-neon", "google/gemini-4-carbon", "x-ai/grok-4.7", "deepseek/deepseek-v4-pro"]));
    const ds = seen.filter((s) => s.body.model === "deepseek/deepseek-v4-pro");
    expect(ds).toHaveLength(102);
    expect(ds.every((s) => s.body.provider.only[0] === "deepinfra/fp8" && s.body.provider.quantizations?.[0] === "fp8" && s.body.provider.zdr === true && s.body.provider.data_collection === "deny")).toBe(true);
    // panel packets prints Capy subagent id xai/grok-4.7 (not OpenRouter id x-ai/grok-4.7)
    const pkOut = io();
    expect(await panelCli(["packets", "--judge", "openai/gpt-6.2-astra", "--items", join(w.d, "items.json"), "--rubric", join(w.d, "rubric.md"), "--labels", join(w.d, "labels.json"), "--out", join(w.d, "pk-grok")], { env: {}, io: pkOut.io })).toBe(0);
    expect(pkOut.out.join("\n")).toContain("through a Capy subagent on xai/grok-4.7");
    expect(pkOut.out.join("\n")).not.toContain("through a Capy subagent on x-ai/grok-4.7");
    const rec = JSON.parse(readFileSync(join(w.d, "ex1", "receipt.json"), "utf8"));
    expect(rec.excluded_families).toEqual(["anthropic"]);
    const block = readFileSync(join(w.d, "ex1", "judge-check.md"), "utf8");
    expect(block).toContain("Panel exclude: anthropic");
    expect(block).toContain("Panel: gemini-4-neon, gemini-4-carbon, grok-4-7, deepseek-v4-pro");
    expect(wikiProblems(block, "2026-12-01")).toEqual([]);

    // Google judge excludes all Google voters and seats active GPT-6.3 Astra, Opus, Grok
    recordApproval(w.record, { action: "init", item: "panel-proof-neon", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve neon judge panel", by: "Captain", source: "test" }], admission: "warn" });
    const neonSeen: Array<{ url: string; body: any }> = [];
    const neonArgs = w.args("neon1").map((a) => (a === "openai/gpt-6.2-astra" ? "google/gemini-4-neon" : a === "panel-proof" ? "panel-proof-neon" : a));
    expect(await panelCli(neonArgs, { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen: neonSeen }) as never })).toBe(0);
    expect(new Set(neonSeen.map((s) => s.body.model))).toEqual(new Set(["gpt-6.3-astra", "claude-opus-5-6", "x-ai/grok-4.7"]));
    expect(wikiProblems(readFileSync(join(w.d, "neon1", "judge-check.md"), "utf8"), "2026-12-24")).toEqual([]);

    // Pre-2026-12-11 frozen plan retains GPT-6.2 Astra cleanly
    recordApproval(w.record, { action: "init", item: "panel-proof-neon-legacy", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve frozen neon judge panel", by: "Captain", source: "test" }], admission: "warn" });
    const legacyNeonSeen: Array<{ url: string; body: any }> = [];
    const legacyNeonArgs = [...w.args("neon-legacy").map((a) => (a === "openai/gpt-6.2-astra" ? "google/gemini-4-neon" : a === "panel-proof" ? "panel-proof-neon-legacy" : a)), "--frozen", "2026-12-01"];
    expect(await panelCli(legacyNeonArgs, { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen: legacyNeonSeen }) as never })).toBe(0);
    expect(new Set(legacyNeonSeen.map((s) => s.body.model))).toEqual(new Set(["gpt-6.2-astra", "claude-opus-5-5", "x-ai/grok-4.7"]));
    expect(wikiProblems(readFileSync(join(w.d, "neon-legacy", "judge-check.md"), "utf8"), "2026-12-01")).toEqual([]);

    // Typo/alias and over-excluded --exclude-family fail before creating --out
    const typoEx = io();
    expect(await panelCli([...w.args("typo-ex"), "--exclude-family", "gemini"], { env: KEYS, io: typoEx.io })).toBe(2);
    expect(typoEx.err[0]).toContain("unknown provider family");
    expect(existsSync(join(w.d, "typo-ex"))).toBe(false);

    const badEx = io();
    expect(await panelCli([...w.args("bad-ex"), "--exclude-family", "anthropic,google,x-ai"], { env: KEYS, io: badEx.io })).toBe(2);
    expect(badEx.err[0]).toContain("requires at least 3 distinct provider families");
    expect(existsSync(join(w.d, "bad-ex"))).toBe(false);
  });

  test("E_PANEL_ITEMS says what panel score checks and that it does not digest-check the receipt or replies; a cache failure is a warning", () => {
    const meaning = CODES.E_PANEL_ITEMS.meaning;
    for (const part of ["no run.json", "still says running", "sha256 differs", "not JSON lines", "does not check receipt.json or the reply files against a digest"]) expect(meaning).toContain(part);
    expect(meaning).not.toContain("receipt, replies or judge labels are missing or changed");
    expect(CODES.E_PANEL_CACHE.exit).toBeNull();
  });
});

/** The block inside a preregistration dated 2026-12-01 by default, checked by scripts/wiki.ts's own rules. */
function wikiProblems(block: string, date = "2026-12-01"): string[] {
  const root = mkdtempSync(join(tmpdir(), "panel-wiki-"));
  dirs.push(root);
  mkdirSync(join(root, "wiki", "plans"), { recursive: true });
  writeFileSync(join(root, "wiki", "README.md"), "# rules\n");
  const id = date + "-geva-9-panel-prereg";
  const body = ["---", "id: " + id, "kind: plan", 'title: "Preregistration: panel"', "summary: A summary.", "author: GEVA-9", "date: " + date, "status: open", "---", "", "# Preregistration: panel", "", "## Decision", "", "- If it helps: keep it.", "- If not: drop it.", "", "## Pilots", "", "| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |", "|---|---|---|---|---|---|", "| a | $400 | $40 | ran | panel check on this arm | 6 tasks |", "", block, "## Interim look", "", "Planned paid spend: $400", ""].join("\n");
  writeFileSync(join(root, "wiki", "plans", id + ".md"), body);
  return checkWiki(root, { baseFiles: new Map(), markers: [] }).problems.map((p) => p.message);
}
