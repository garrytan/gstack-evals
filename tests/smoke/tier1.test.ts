// Keyless tests for gstack-evals smoke tier 1: sizing from the loop's measured session cost, admission inside the try's cap
// on the loop's own item, and a failed smoke that spends nothing more. The arm runner is a fake that meters each session into
// its own L1-style ledger file, so each lease settles from a metered journal; no model is called.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerStatus, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { createSpend } from "../../src/runner/spend.ts";
import { smokeCli } from "../../src/smoke/cli.ts";
import { admitTier1, planTier1, runTier1, type Tier1Plan } from "../../src/smoke/tier1.ts";
import type { ArmRequest, ArmRunner, ArmSession } from "../../src/workbench/arms.ts";
import { checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";
import { closeLoop, openLoop, type LoopDeps } from "../../src/workbench/ops.ts";
import { loopConfig } from "../workbench/helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "smoke-t1-"));
  dirs.push(d);
  return d;
};
const TWO_HOSTS: Partial<LoopConfig> = { models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }], runner: { ...loopConfig().runner, codex_arms: "codex-arms.json" } as LoopConfig["runner"], dev_slice: { tasks: ["t1", "t2", "t3", "t4", "t5", "t6"], task_digests: Array.from({ length: 6 }, (_, i) => (100 + i).toString(16).padStart(64, "0")) }, decision: { min_effect: 0.5, sd_conservative: 0.3, keep: "per-model" } };

function fakeRunner(o: { calls: string[]; cost?: number; fail?: string; crash?: boolean; mangle?: (s: ArmSession[]) => ArmSession[] }): ArmRunner {
  return {
    kind: "fake",
    pins: (m) => ({ fixture_tree: "f", verifier: "v", image_digest: null, recipe: "r", host_version: m.host, adapter_sha256: "a", isolation: "none", timeout_s: 60, env_values: null, policy: null }),
    route: (dir) => ({ kind: "l1-ledger", ledger: join(dir, "l1.jsonl") }),
    plan: (req) => [["fake", req.dir]],
    async run(req: ArmRequest) {
      const host = req.models[0]!.host;
      o.calls.push(host);
      mkdirSync(req.dir, { recursive: true });
      const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
      const sessions: ArmSession[] = [];
      for (const m of req.models) for (const a of req.arms) {
        const id = m.id + "/" + a.role;
        rows.push({ kind: "reserve", id, usd_micros: 2_000_000 }, { kind: "settle", id, usd_micros: o.cost ?? 700_000 });
        sessions.push({ model: m.id, arm: a.role, task: req.tasks[0]!, trial: 1, value: 1, failure: o.fail === host ? "upstream" : null, opened: true, procedure: null, transcript: null, files: [] });
      }
      writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      if (o.crash) throw new Error("the runner host went away");
      return o.mangle ? o.mangle(sessions) : sessions;
    },
  };
}

function setup(cap: number, over: Partial<LoopConfig> = {}) {
  const dir = tmp();
  const record = join(dir, "record");
  const config = loopConfig(over);
  recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: cap * 1_000_000, quotes: [config.approval], admission: "warn" });
  const planned = planTier1(config);
  if (!planned.ok) throw new Error(planned.message);
  const spend = createSpend({ record, local: null, run_id: config.loop_id });
  const run = (o: Parameters<typeof fakeRunner>[0], use = spend) => runTier1(planned.plan, { spend: use, runner: fakeRunner(o), dir: (h) => join(dir, "smoke", h), allowance_usd: config.session_allowance_usd, sha: (r) => (r === "none" ? null : config.skill.base_sha), record, ledger: join(dir, "ledger.sqlite") });
  return { dir, record, config, spend, plan: planned.plan, run, status: () => ledgerStatus(record, config.ledger.item)[0]! };
}

describe("tier 1 sizing", () => {
  test("an L1 loop whose arm_map gives two roles the same L1 arm is refused before any admission", () => {
    const l1 = { kind: "l1" as const, task_set: "x", timeout_s: 3600, evals_sha: "2".padStart(40, "0"), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "a", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const r = planTier1(loopConfig({ runner: l1, exposure: { kind: "harness", min_rate: 0.5 } }));
    expect(r).toMatchObject({ ok: false, code: "E_LOOP_CONFIG" });
    expect((r as { message: string }).message).toContain("names the same L1 arm for two roles");
    expect(planTier1(loopConfig({ runner: { ...l1, arm_map: { candidate: "a", best: "b", none: "none" } }, exposure: { kind: "harness", min_rate: 0.5 } })).ok).toBe(true);
  });

  test("one unit per arm (none excepted) and model, expected at the measured session cost and leased at the allowance, as compare open froze", () => {
    const c = loopConfig();
    const p = planTier1(c);
    expect(p.ok).toBe(true);
    const plan = (p as { plan: Tier1Plan }).plan;
    expect(plan).toMatchObject({ loop_id: "review-r1", item: "loop-review-r1", unit: "t1", sessions: 2, expected_micros: 2_000_000, worst_micros: 4_000_000, try_cap_micros: 100_000_000 });
    expect(plan.hosts).toEqual([{ host: "claude", models: c.models, arms: ["candidate", "best"], worst_micros: 4_000_000 }]);
    expect(plan.worst_micros).toBe(checkLoop(c).frozen!.smoke_micros);
    expect(plan.try_worst_micros).toBe(checkLoop(c).frozen!.try_worst_micros);
    expect(plan.try_worst_micros).toBeLessThanOrEqual(plan.try_cap_micros);
  });

  test("two hosts get a lease each, and the smoke counts inside the try cap rather than beside it", () => {
    const p = planTier1(loopConfig(TWO_HOSTS));
    expect(p.ok).toBe(true);
    const plan = (p as { plan: Tier1Plan }).plan;
    expect(plan.hosts.map((h) => [h.host, h.worst_micros])).toEqual([["claude", 4_000_000], ["codex", 4_000_000]]);
    expect(plan.sessions).toBe(4);
  });

  test("a smoke and grid over the try cap is refused before any spend, and so is a session that costs more than its allowance", () => {
    const over = planTier1(loopConfig({ per_try_cap_usd: 30 }));
    expect(over).toMatchObject({ ok: false, code: "E_SMOKE_CAP", exit: 2 });
    expect((over as { message: string }).message).toContain("smoke");
    // Decoupled session allowance fits when expected spend ($38) and smoke ($4) fit inside $40.
    expect(planTier1(loopConfig({ per_try_cap_usd: 40 }))).toMatchObject({ ok: true });
    expect(planTier1(loopConfig({ smoke_session_usd: 3 }))).toMatchObject({ ok: false, code: "E_SMOKE_CAP" });
    expect(planTier1(loopConfig({ arms: ["candidate", "best"] }))).toMatchObject({ ok: false, code: "E_LOOP_NO_NONE_ARM" });
  });
});

describe("tier 1 admission", () => {
  const plan = (planTier1(loopConfig()) as { plan: Tier1Plan }).plan;
  test("the smoke spends only on the loop's own approved item, and only when it holds a whole try's worst case", () => {
    expect(admitTier1(plan, undefined)).toMatchObject({ ok: false, code: "E_LEDGER_MISSING" });
    expect(admitTier1(plan, { cap_micros: 2e9, left_micros: 2e9, run_id: "another-loop" })).toMatchObject({ ok: false, code: "E_ITEM_BOUND" });
    expect(admitTier1(plan, { cap_micros: 2e9, left_micros: plan.try_worst_micros - 1, run_id: null })).toMatchObject({ ok: false, code: "E_SMOKE_CAP" });
    expect(admitTier1(plan, { cap_micros: 2e9, left_micros: plan.try_worst_micros, run_id: "review-r1" })).toEqual({ ok: true });
  });
});

describe("tier 1 run", () => {
  test("a clean smoke settles each host's lease from its metered journal on the loop's item", async () => {
    const s = setup(2000, TWO_HOSTS);
    const calls: string[] = [];
    const r = await s.run({ calls });
    expect(r).toMatchObject({ ok: true, paid_micros: 2_800_000 });
    expect(calls).toEqual(["claude", "codex"]);
    expect(s.status()).toMatchObject({ committed_micros: 2_800_000, open_lease: null });
  });

  test("a failed smoke stops at its host: the next host is never admitted, so nothing more is spent", async () => {
    const s = setup(2000, TWO_HOSTS);
    const calls: string[] = [];
    const r = await s.run({ calls, fail: "claude" });
    expect(r).toMatchObject({ ok: false, code: "E_SMOKE_FAILED", exit: 2, paid_micros: 1_400_000, hosts_run: 1 });
    expect((r as { message: string }).message).toContain("candidate on claude-opus-5-5: upstream");
    expect(calls).toEqual(["claude"]);
    expect(s.status()).toMatchObject({ committed_micros: 1_400_000, open_lease: null });
  });

  test("sessions are matched on model, arm, task and trial: a wrong trial, a repeat or an unplanned session fails the smoke", async () => {
    const cases: [string, (s: ArmSession[]) => ArmSession[], string][] = [
      ["wrong trial", (s) => s.map((x) => (x.arm === "candidate" ? { ...x, trial: 2 } : x)), "candidate on claude-opus-5-5 ran no session"],
      ["repeat", (s) => [...s, s[0]!], "ran 2 sessions for one cell"],
      ["unplanned", (s) => [...s, { ...s[0]!, task: "t9" }], "t9 trial 1 is a session the smoke did not plan"],
    ];
    for (const [, mangle, message] of cases) {
      const s = setup(2000);
      const r = await s.run({ calls: [], mangle });
      expect(r).toMatchObject({ ok: false, code: "E_SMOKE_FAILED" });
      expect((r as { message: string }).message).toContain(message);
    }
  });

  test("a runner that crashes still settles what it metered, and the smoke stops there", async () => {
    const s = setup(2000);
    const calls: string[] = [];
    const r = await s.run({ calls, crash: true });
    expect(r).toMatchObject({ ok: false, code: "E_SMOKE_FAILED", paid_micros: 1_400_000, hosts_run: 1 });
    expect((r as { message: string }).message).toContain("the runner host went away");
  });

  test("a runner that crashes and a lease that does not settle are both named", async () => {
    const s = setup(2000);
    const r = await s.run({ calls: [], crash: true }, { ...s.spend, settle: () => ({ ok: false, code: "E_LEDGER_MISSING", message: "no ledger" }) } as typeof s.spend);
    expect(r).toMatchObject({ ok: false, code: "E_SMOKE_FAILED" });
    expect((r as { message: string }).message).toContain("the runner host went away");
    expect((r as { message: string }).message).toContain("did not settle either (E_LEDGER_MISSING no ledger)");
  });

  test("an item with less left than the smoke's lease is a cap stop before any session runs (exit 10)", async () => {
    const s = setup(3);
    const calls: string[] = [];
    const r = await s.run({ calls });
    expect(r).toMatchObject({ ok: false, code: "CAP_STOP", exit: 10, paid_micros: 0, hosts_run: 0 });
    expect(calls).toEqual([]);
  });
});

describe("tier 1 command", () => {
  function opened(cap: number) {
    const root = tmp();
    const record = join(root, "record");
    const config = loopConfig();
    recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: cap * 1_000_000, quotes: [config.approval], admission: "warn" });
    writeFileSync(join(root, "loop.json"), JSON.stringify(config));
    const deps: LoopDeps = { root, record, ledger: join(root, "ledger.sqlite"), local: () => null, out: () => {}, err: () => {} };
    expect(openLoop(join(root, "loop.json"), join(root, "loops"), deps)).toBe(0);
    return { dir: join(root, "loops", config.skill.name, config.loop_id), record, deps };
  }

  test("without --run it prints the plan and the admission, and spends nothing", async () => {
    const { dir, record } = opened(2000);
    const out: string[] = [];
    const err: string[] = [];
    expect(await smokeCli(["--tier", "1", "--loop", dir, "--record", record], { out: (x) => out.push(x), err: (x) => err.push(x) }, {})).toBe(0);
    expect(out[0]).toContain("2 session(s) on unit t1, expected $2.00, leased $4.00");
    expect(out.at(-1)).toBe("admitted on loop-review-r1; nothing was spent (add --run to spend)");
    expect(ledgerStatus(record, "loop-review-r1")[0]).toMatchObject({ committed_micros: 0, open_lease: null });
    expect(err).toEqual([]);
  });

  test("a closed loop, or one whose loop.json changed or no longer parses, is refused before any admission", async () => {
    const closed = opened(2000);
    expect(closeLoop(closed.dir, "done", closed.deps)).toBe(0);
    const edited = opened(2000);
    const config = JSON.parse(readFileSync(join(edited.dir, "loop.json"), "utf8")) as LoopConfig;
    writeFileSync(join(edited.dir, "loop.json"), JSON.stringify({ ...config, per_try_cap_usd: config.per_try_cap_usd + 1 }));
    const truncated = opened(2000);
    writeFileSync(join(truncated.dir, "loop.json"), JSON.stringify(config).slice(0, 40));
    for (const [{ dir, record }, code] of [[closed, "E_LOOP_CLOSED"], [edited, "E_LOOP_CONFIG"], [truncated, "E_LOOP_CONFIG"]] as const) {
      const err: string[] = [];
      expect(await smokeCli(["--tier", "1", "--loop", dir, "--record", record, "--run"], { out: () => {}, err: (x) => err.push(x) }, {})).toBe(2);
      expect(err[0]).toStartWith(code + " ");
      expect(ledgerStatus(record, "loop-review-r1")[0]).toMatchObject({ committed_micros: 0, open_lease: null });
    }
  });

  test("planTier1 and admitTier1 admit a baseline_seeding per-arm loop at $5.50 allowance", () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "t" + (i + 1));
    const c = loopConfig({
      runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
      dev_slice: { tasks, task_digests: tasks.map((_, i) => (100 + i).toString(16).padStart(64, "0")) },
      session_allowance_usd: 5.5,
      smoke_session_usd: 3.5,
      baseline_seeding: "per-arm",
      decision: { min_effect: 0.25, sd_conservative: 0.3, keep: "per-model" },
    });
    const planned = planTier1(c);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.worst_micros).toBe(11_000_000);
    expect(planned.plan.expected_micros).toBe(7_000_000);
    expect(planned.plan.try_worst_micros).toBe(82_500_000);
    expect(admitTier1(planned.plan, { cap_micros: 200_000_000, left_micros: 198_450_000, run_id: c.loop_id })).toEqual({ ok: true });
    expect(admitTier1(planned.plan, { cap_micros: 200_000_000, left_micros: 82_499_999, run_id: c.loop_id })).toMatchObject({ ok: false, code: "E_SMOKE_CAP" });
  });

  test("tier flags are checked: tier 1 needs an open loop, and tier 0 flags are refused", async () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (x: string) => err.push(x) };
    expect(await smokeCli(["--tier", "1"], io, {})).toBe(2);
    expect(await smokeCli(["--tier", "1", "--loop", tmp()], io, {})).toBe(2);
    expect(await smokeCli(["--tier", "1", "--loop", "x", "--lanes", "tbv"], io, {})).toBe(2);
    expect(await smokeCli(["--tier", "0", "--run"], io, {})).toBe(2);
    expect(await smokeCli(["--tier", "2"], io, {})).toBe(2);
    expect(err.every((l) => l.startsWith("E_USAGE"))).toBe(true);
  });
});
