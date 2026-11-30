// End-to-end keyless tests for gstack-evals panel (src/judge/cli.ts): the real metering proxy, local ledger and spend
// lease against a fake upstream, the cap stop, the Capy-subagent fallback, and the Judge check block run through the
// real wiki:check rules.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panelCli } from "../../src/judge/cli.ts";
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
  writeFileSync(join(d, "items.json"), JSON.stringify({ labels: ["pass", "fail"], scores: ["anthropic/claude-opus-5-5"], items }));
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
  test("a judge that agrees passes; every call is metered on one lease, the Gemini voters go through OpenRouter pinned to Google Vertex, and nothing goes to the judge's own model", async () => {
    const w = world(100);
    const seen: Array<{ url: string; body: any }> = [];
    const c = io();
    const code = await panelCli(w.args("run1"), { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ seen }) as never });
    expect(c.err.filter((l) => !l.startsWith("RIG_UNPROVEN"))).toEqual([]);
    expect(code).toBe(0);
    expect(seen).toHaveLength(306);
    const gemini = seen.filter((s) => s.url.includes("openrouter.ai"));
    expect(gemini).toHaveLength(204);
    expect(new Set(gemini.map((s) => s.body.model))).toEqual(new Set(["google/gemini-4-neon", "google/gemini-4-carbon"]));
    expect(gemini.every((s) => s.body.provider.only[0] === "google-vertex" && s.body.reasoning.effort === "medium")).toBe(true);
    expect(seen.filter((s) => s.url.includes("api.openai.com"))).toHaveLength(0);
    for (const s of seen) expect(JSON.stringify(s.body)).not.toMatch(/gstack|"t\d+"/);
    const result = JSON.parse(readFileSync(join(w.d, "run1", "result.json"), "utf8"));
    expect(result).toMatchObject({ verdict: "pass", majority_items: 100, cant_tell: 0, kappa: 1, off_ledger: [] });
    expect(result.spend.spent_micros).toBeGreaterThan(0);
    expect(result.spend.unknown_micros).toBe(0);
    const status = ledgerStatus(w.record, "panel-proof")[0]!;
    expect(status.leases).toBe(1);
    const receipt = JSON.parse(readFileSync(join(w.d, "run1", "receipt.json"), "utf8"));
    expect(Object.values(receipt.orders).every((o: any) => /^[0-9a-f]{64}$/.test(o.seed))).toBe(true);
    expect(readdirSync(join(w.d, "run1", "packets")).sort()).toEqual(["claude-opus-5-5", "gemini-4-carbon", "gemini-4-neon"]);

    const block = readFileSync(join(w.d, "run1", "judge-check.md"), "utf8");
    expect(block).toContain("Label notes: checked by a model panel, not people");
    expect(block).toContain("Panel: gemini-4-neon, gemini-4-carbon, claude-opus-5-5");
    expect(block).toContain("span 2 provider families");
    expect(block).toContain("seats Fable 5.2 where R131 names Carbon");
    expect(block).toContain("Panel check: pass\nPanel floor: 100 majority items\n");
    expect(wikiProblems(block)).toEqual([]);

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
    writeFileSync(join(w.d, "items.json"), JSON.stringify({ ...m, blind_terms: ["Output"] }));
    const seen: Array<{ url: string; body: any }> = [];
    recordApproval(w.record, { action: "init", item: "panel-proof-2", cap_micros: 50 * DOLLAR, quotes: [{ words: "(test) approve a second panel run", by: "Captain", source: "test" }], admission: "warn" });
    const args = w.args("run2").map((a) => (a === "panel-proof" ? "panel-proof-2" : a));
    expect(await panelCli([...args, "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: upstream({ seen }) as never })).toBe(0);
    expect(seen).toHaveLength(300);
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

  test("a lease that runs out mid-run is a cap stop: exit 10, the stop is recorded on the item, nothing is scored, and paid replies still reach the cache", async () => {
    const w = world(100);
    const c = io();
    const cache = join(w.d, "cache");
    expect(await panelCli([...w.args("run1"), "--concurrency", "1", "--cache", cache], { env: KEYS, io: c.io, requireAdmission: () => null, fetch: upstream({ inputTokens: 3_000_000 }) as never })).toBe(10);
    expect(readdirSync(cache).length).toBeGreaterThan(0);
    expect(c.err.find((l) => l.startsWith("CAP_STOP"))).toContain("ran out mid-run");
    expect(existsSync(join(w.d, "run1", "judge-check.md"))).toBe(false);
    expect(existsSync(join(w.d, "run1", "replies"))).toBe(false);
    const score = io();
    expect(await panelCli(["score", "--out", join(w.d, "run1")], { env: KEYS, io: score.io })).toBe(2);
    expect(score.err[0]).toStartWith("E_PANEL_ITEMS " + join(w.d, "run1") + " stopped with CAP_STOP");
    const spend = createSpend({ record: w.record, local: null, run_id: "panel-run1", requireAdmission: () => null });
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
    expect(await panelCli([...w.args("run1"), "--cache", cache], { env: KEYS, io: io().io, requireAdmission: () => null, fetch: truncatedOpus })).toBe(0);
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
    expect(err).toContain("E_PANEL_ROUTE_FALLBACK google/gemini-4-neon, google/gemini-4-carbon answered no call");
    expect(err).toContain("off the ledger");
    const out = join(w.d, "run1");
    expect(existsSync(join(out, "replies", "gemini-4-neon.api-failed.jsonl"))).toBe(true);
    const pending = io();
    expect(await panelCli(["score", "--out", out], { env: KEYS, io: pending.io })).toBe(2);
    expect(pending.err[0]).toStartWith("E_PANEL_ROUTE_FALLBACK no replies yet from google/gemini-4-neon, google/gemini-4-carbon");
    for (const v of ["gemini-4-neon", "gemini-4-carbon"]) {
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
    expect(result.off_ledger).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon"]);
    expect(result.spend.spent_micros).toBeGreaterThan(0);
    const block = readFileSync(join(out, "judge-check.md"), "utf8");
    expect(block).toContain("answered through Capy subagents, so that spend is not on the ledger");
    expect(wikiProblems(block)).toEqual([]);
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

/** The block inside a preregistration dated 2026-11-29, checked by scripts/wiki.ts's own rules. */
function wikiProblems(block: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "panel-wiki-"));
  dirs.push(root);
  mkdirSync(join(root, "wiki", "plans"), { recursive: true });
  writeFileSync(join(root, "wiki", "README.md"), "# rules\n");
  const id = "2026-11-29-geva-9-panel-prereg";
  const body = ["---", "id: " + id, "kind: plan", 'title: "Preregistration: panel"', "summary: A summary.", "author: GEVA-9", "date: 2026-11-29", "status: open", "---", "", "# Preregistration: panel", "", "## Decision", "", "- If it helps: keep it.", "- If not: drop it.", "", "## Pilots", "", "| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |", "|---|---|---|---|---|---|", "| a | $400 | $40 | ran | panel check on this arm | 6 tasks |", "", block, "## Interim look", "", "Planned paid spend: $400", ""].join("\n");
  writeFileSync(join(root, "wiki", "plans", id + ".md"), body);
  return checkWiki(root, { baseFiles: new Map(), markers: [] }).problems.map((p) => p.message);
}
