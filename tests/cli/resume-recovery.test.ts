import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLease, recordApproval, recordedStop } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger, STAGE_STOP_SCOPE } from "../../src/runner/ledger/local.ts";
import { MeteringProxy } from "../../src/runner/proxy/metering-proxy.ts";
import { resolveCall } from "../../src/skill-eval/cli/call.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { preflight } from "../../src/skill-eval/cli/preflight.ts";
import { runOnRealHost } from "../../src/skill-eval/cli/skill-eval.ts";
import { collect } from "./helpers.ts";

// --resume after a stage's run died: the recovery stops the proxy, reconciles its journal and settles the stage before
// the run leases again. The journal here is written by a real metering proxy over the real local ledger, and the run's
// own layer (runOnRealHost) does the recovery; only the Docker rig is replaced, by one that leases the next stage.

const DOLLAR = 1_000_000;
const MODEL = "claude-opus-5-5";
const ITEM = "resume-stage";
let dirs: string[] = [];
let proxies: MeteringProxy[] = [];
afterEach(() => {
  for (const p of proxies) p.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  proxies = [];
  dirs = [];
});

function armDir(root: string, name: string): string {
  const dir = join(root, "arms", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: Demo skill, arm " + name + ".\n---\n# Demo " + name + "\n");
  return dir;
}

/** A stage of a shared budget with its run's out directory, and the call that resumes it. */
function setup(plan: number, spendCap: string) {
  const root = mkdtempSync(join(tmpdir(), "gse-resume-stage-"));
  dirs.push(root);
  const tasks = join(root, "tasks", "tasks.json");
  mkdirSync(join(root, "tasks"), { recursive: true });
  writeFileSync(tasks, JSON.stringify([{ id: "hello", prompt: "Say hello.", must: ["hello"] }]));
  const record = join(root, "record");
  recordApproval(record, { action: "init", item: ITEM, cap_micros: 25 * DOLLAR, quotes: [{ words: "keyless test, no model call", by: "tests/cli", source: "tests/cli/resume-recovery.test.ts" }], admission: "warn" });
  const ledger = join(root, "ledger.sqlite");
  const out = join(root, "out");
  const env = { ANTHROPIC_API_KEY: "fake-anthropic-value", GSTACK_EVALS_DOCKER_BIN: "true" };
  const call = (extra: string[]) => {
    const parsed = parseFlags(["--arms", "before=" + armDir(root, "before") + ",after=" + armDir(root, "after") + ",none", "--tasks", tasks, "--host", "claude", "--model", MODEL, "--trials", "1", "--spend-cap", spendCap, "--item", ITEM, "--stage", "smoke", "--ledger", ledger, "--ledger-record", record, "--isolation", "docker", "--no-noise-floor", "--out", out, ...extra], SKILL_EVAL_FLAGS, env);
    if (typeof parsed === "string") throw new Error(parsed);
    const c = resolveCall(parsed, env);
    if ("code" in c) throw new Error(c.code + " " + c.message);
    return c;
  };
  const first = call([]);
  const report = preflight(first, { env, dryRun: true, host: () => null });
  const local = LocalLedger.open(ledger);
  const stage = openLease(record, local, { item: ITEM, run_id: first.runId, stage: "smoke", amount_micros: plan });
  const journal = join(root, "journal.ndjson");
  let upstream: () => Response | Promise<Response> = () => Response.json({ id: "msg", usage: { input_tokens: 10, output_tokens: 5 } });
  const proxy = new MeteringProxy({ ledger: local, leaseId: stage.lease_id, host: "127.0.0.1", managementSocket: join(root, "management.sock"), managementToken: "management-token-0123456789abcdef", journal, retry: { attempts: 1, elapsed_ms: 60_000 }, env: { ANTHROPIC_API_KEY: "stub-anthropic" }, sleep: async () => {}, fetch: async () => upstream() });
  proxy.start();
  proxies.push(proxy);
  const slot = proxy.bind({ cell: { run_id: first.runId, arm: "after", task: "hello", model: MODEL, trial: 0, attempt: 1 }, models: ["anthropic:" + MODEL], allowance_micros: 50 * DOLLAR });
  const send = () => fetch("http://127.0.0.1:" + proxy.port + "/" + slot.slot + "/anthropic/v1/messages", { method: "POST", headers: { authorization: "Bearer " + slot.token, "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }) });
  const lines = () => readFileSync(journal, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  /** The run dies: its proxy is gone with nothing settled, and run.json names the stage to recover and has no end. */
  const die = () => {
    proxy.stop();
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ schema_version: 1, run_id: first.runId, verdict_id: first.runId, started_at: new Date().toISOString(), committed_before: 0, repair: null, recovery: { lease_id: stage.lease_id, proxy_container: "none", journal } }));
  };
  const resume = async (rig: (cap: number, run: string) => void) => {
    const io = collect();
    const code = await runOnRealHost(call(["--resume", out]), report, io, env, false, (c, o) => {
      rig(o.cap, c.runId);
      throw new Error("E_USAGE: the test rig leases and stops here");
    });
    return { code, ...io.text() };
  };
  return { record, local, stage, budget: stage.lease_id.slice(0, stage.lease_id.lastIndexOf("+")), journal, send, lines, die, resume, runId: first.runId, setUpstream: (u: typeof upstream) => void (upstream = u) };
}

describe("--resume recovers a stage whose run died", () => {
  // Value: protects=a stage that hit its cap is stopped for good even when its run died before it could settle: the next stage of the budget is refused, under the stop's own code; fails_when=recovery settles the stage with no stop, so a later stage retries the cap stop, or the lease's refusal surfaces as an internal error; why_new=the stop was written only when the run returned; seam=a real proxy's journal over the real local ledger, recovered by runOnRealHost with the Docker rig replaced; no_claim=a stop the run decided in memory with no refused call, which a crash in the same instant still loses
  test("a cap stop the live proxy journaled is kept through the crash: the stage settles stopped and the next lease is refused as CAP_STOP", async () => {
    const s = setup(10_000, "0.01");
    const refused = await s.send();
    expect([refused.status, JSON.stringify(await refused.json())]).toEqual([402, expect.stringContaining("CAP_STOP")]);
    expect(s.lines().filter((l) => l.kind === "refusal").map((l) => l.code)).toEqual(["CAP_STOP"]);
    s.die();
    expect(recordedStop(s.record, s.budget)).toBeUndefined();

    let leased = "not asked";
    const r = await s.resume((cap, run) => {
      leased = "asked";
      openLease(s.record, s.local, { item: ITEM, run_id: run, stage: "smoke", amount_micros: cap });
      leased = "admitted";
    });
    expect(leased).toBe("asked");
    expect(r.code).toBe(2);
    expect(r.err).toContain("CAP_STOP ");
    expect(r.err).toContain("a cap stop is not retried, so no new lease is admitted on it");
    expect(r.err).not.toContain("E_INTERNAL");
    expect(s.local.stages(s.budget).map((st) => [st.stage, st.state, st.close?.cap_stop])).toEqual([["smoke", "settled", STAGE_STOP_SCOPE]]);
    expect(recordedStop(s.record, s.budget)).toBe(STAGE_STOP_SCOPE);
    let pilot = "admitted";
    try {
      openLease(s.record, s.local, { item: ITEM, run_id: "run-pilot", stage: "pilot", amount_micros: DOLLAR });
    } catch (error) {
      pilot = String((error as { code?: string }).code);
    }
    expect(pilot).toBe("CAP_STOP");
    s.local.close();
  });

  // Value: protects=a healthy stage that died is recovered with no stop, though recovery's own probe of a journaled reserve is refused for the plan, and the resumed attempt leases its cap less what the stage spent and less what it left held as unknown; fails_when=the probe's refusal stops the budget, or the resumed lease takes off only the settled spend and so plans the unknown hold twice; why_new=the stop now comes from the journal's refusal lines, which a probe never writes, and the hold is new in the resumed cap; seam=as above; no_claim=the verdict's spend lines
  test("a healthy stage recovers with no stop, a refused probe included, and the resumed lease is the cap less spent and held", async () => {
    const s = setup(2 * DOLLAR, "2");
    expect((await s.send()).status).toBe(200);
    s.setUpstream(() => {
      throw new Error("the socket closed");
    });
    await s.send().then((r) => r.text(), () => "");
    const reserve = s.lines().find((l) => l.kind === "reserve")!;
    // A reserve whose answer was lost: the journal holds it and nothing after it. Recovery asks the ledger for it again, and here that probe is above what the stage has left.
    appendFileSync(s.journal, JSON.stringify({ ...reserve, idempotency_key: "lost-answer-key", max_micros: 2 * DOLLAR }) + "\n");
    expect(s.lines().some((l) => l.kind === "refusal")).toBe(false);
    s.die();

    let cap = -1;
    let leased = "not asked";
    const r = await s.resume((c, run) => {
      cap = c;
      openLease(s.record, s.local, { item: ITEM, run_id: run, stage: "smoke", amount_micros: c });
      leased = "admitted";
    });
    expect([r.code, leased]).toEqual([2, "admitted"]);
    expect(r.err).toContain("E_USAGE the test rig leases and stops here");
    const [first, second] = s.local.stages(s.budget);
    expect([first!.state, first!.close?.cap_stop, second!.state]).toEqual(["settled", undefined, "open"]);
    expect(recordedStop(s.record, s.budget)).toBeUndefined();
    const close = first!.close!;
    expect(close.spent_micros).toBeGreaterThan(0);
    expect(close.unknown_micros).toBeGreaterThan(0);
    expect(cap).toBe(2 * DOLLAR - close.spent_micros - close.unknown_micros);
    s.local.close();
  });
});
