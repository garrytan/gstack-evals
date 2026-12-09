// Keyless end-to-end tests for gstack-evals compare: open, try 0's A/A, numeric keeps, cached best and none arms,
// crashed and cap-stopped tries that still write their rows, the 21st try, graduation and close. The arm runner is a
// fake that meters each session into its own L1-style ledger file, so every lease settles from a metered journal.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ledgerStatus, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { compareCli } from "../../src/runner/compare.ts";
import { l1Runner, RunnerCapStop, type ArmRequest, type ArmRunner, type ArmSession } from "../../src/workbench/arms.ts";
import { appendLog, readLog } from "../../src/workbench/log.ts";
import type { LoopConfig } from "../../src/workbench/loop.ts";
import { closeLoop, graduate, loopPaths, opaqueTaskToken, openLoop, perArmSeedingAdmissionFloorMicros, runTry, sanitizeComparisonForLog, showLog, type LoopDeps } from "../../src/workbench/ops.ts";
import { loopConfig, mockOkPreflightFetch, mockOkPreflightSelftest, STUB_PREFLIGHT_ENV } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const hex = (n: number, len = 40) => n.toString(16).padStart(len, "0");
const BASE = hex(1);
const GOOD = hex(0xa);
const BAD = hex(0xb);
const HIDDEN = hex(0xc);
const PLAN = "does the edit find more defects|keep it as the new best|keep if ci_low > 0";
const bit = (text: string) => createHash("sha256").update(text).digest()[0]! % 2;

interface Fake {
  calls: { stage: string; arms: string[]; tasks: number }[];
  /** What each session settles at; $0.10 unless set. */
  cost?: number;
  failGrid?: boolean;
  failSmoke?: boolean;
  /** Each run's step label, in order. */
  labels?: string[];
  /** Only the smoke on this host fails. */
  failSmokeHost?: string;
  /** Proxy refusal count on smoke sessions (even when termination is completed). */
  smokeRefused?: number;
  /** The grid returns one session fewer than it ran. */
  dropGrid?: boolean;
  /** What the runner's preflight reports. */
  pin?: string;
  /** The HIDDEN candidate is never opened in the grid; with this it is not opened in its smoke either. */
  hideInSmoke?: boolean;
  /** Each run waits for this before it returns. */
  gate?: Promise<void>;
  /** Runs before each run's sessions are made, with the request. */
  onRun?: (req: ArmRequest) => void;
  /** In the grid, the candidate times out on the first n tasks on this model. */
  timeoutCandidate?: { model: string; tasks: number };
  /** In the grid, a specific arm fails or yields a null graded value on the first n tasks. */
  failArm?: { role: "best" | "none" | "candidate"; failure: "timeout" | "safety_stop" | "arm_failure" | "allowance_stop" | null; nullValue?: boolean; tasks: number };
  /** How the grid stops at a cap: the runner throws its cap stop, or one session ends at the cap. */
  capStop?: "throw" | "session";
  /** The smoke returns its first session twice. */
  repeatSmoke?: boolean;
  /** The grid returns its first session twice. */
  repeatGrid?: boolean;
  /** The grid names one raw output that does not exist. */
  missingFile?: boolean;
  /** Every none session in the grid is contaminated, so the arm has no score. */
  contaminateNone?: boolean;
  /** Only this model's none sessions in the grid are contaminated. */
  contaminateNoneModel?: string;
}

function fakeRunner(fake: Fake): ArmRunner {
  return {
    kind: "fake",
    pins: (m) => ({ fixture_tree: "fixture", verifier: "v1", image_digest: null, recipe: "r1", host_version: m.host, adapter_sha256: "a1", isolation: "none", timeout_s: 60, env_values: null, policy: null }),
    preflight: () => fake.pin ?? null,
    route: (dir) => ({ kind: "l1-ledger", ledger: join(dir, "l1.jsonl") }),
    plan: (req) => [["fake-run", req.dir, ...req.arms.map((a) => a.role)]],
    async run(req: ArmRequest) {
      const stage = req.tasks.length === 1 ? "smoke" : "grid";
      fake.onRun?.(req);
      fake.calls.push({ stage, arms: req.arms.map((a) => a.role).sort(), tasks: req.tasks.length });
      fake.labels?.push(basename(req.dir));
      mkdirSync(req.dir, { recursive: true });
      const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
      const sessions: ArmSession[] = [];
      for (const m of req.models) for (const a of req.arms) for (const [i, task] of req.tasks.entries()) for (let trial = 1; trial <= req.trials; trial++) {
        const id = [m.id, a.role, task, trial].join("/");
        rows.push({ kind: "reserve", id, usd_micros: 2_000_000 }, { kind: "settle", id, usd_micros: fake.cost ?? 100_000 });
        const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
        writeFileSync(transcript, a.role === "none" ? "plain run" : "opened the skill; PROCEDURE ran");
        const value = a.sha === GOOD ? (i < 11 ? 1 : 0) : a.sha === BAD ? 0 : bit(a.role + task + trial);
        const timedOut = stage === "grid" && a.role === "candidate" && fake.timeoutCandidate?.model === m.id && i < fake.timeoutCandidate.tasks;
        const armHit = stage === "grid" && fake.failArm?.role === a.role && i < fake.failArm.tasks ? fake.failArm : null;
        const tainted = stage === "grid" && a.role === "none" && (fake.contaminateNone === true || fake.contaminateNoneModel === m.id);
        const failure = stage === "smoke" && (fake.failSmoke || fake.failSmokeHost === m.host) ? "upstream" : timedOut ? "timeout" : armHit ? armHit.failure : tainted ? "contaminated" : null;
        const dropValue = failure !== null || armHit?.nullValue === true;
        const refused = stage === "smoke" && a.role === "candidate" ? (fake.smokeRefused ?? 0) : 0;
        sessions.push({ model: m.id, arm: a.role, task, trial, value: dropValue ? null : value, failure, opened: a.role !== "none" && !(a.sha === HIDDEN && (stage === "grid" || fake.hideInSmoke)), procedure: null, transcript, ...(refused > 0 ? { refused } : {}), files: [transcript] });
      }
      writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      await fake.gate;
      if (stage === "smoke" && fake.repeatSmoke) sessions.push(sessions[0]!);
      if (stage === "grid" && fake.failGrid) throw new Error("the runner host went away");
      if (stage === "grid" && fake.capStop === "throw") throw new RunnerCapStop("the proxy stopped a session at the cap");
      if (stage === "grid" && fake.capStop === "session") sessions[0]!.failure = "cap_stop";
      if (stage === "grid" && fake.dropGrid) sessions.pop();
      if (stage === "grid" && fake.repeatGrid) sessions.push(sessions[0]!);
      if (stage === "grid" && fake.missingFile) sessions[0]!.files.push(join(req.dir, "never-written.txt"));
      return sessions;
    },
  };
}

function setup(o: { cap?: number; config?: Partial<LoopConfig>; fake?: Fake } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "compare-"));
  dirs.push(dir);
  const record = join(dir, "record");
  const config = loopConfig(o.config);
  recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: (o.cap ?? 2000) * 1_000_000, quotes: [config.approval], admission: "warn" });
  const configPath = join(dir, "loop.json");
  writeFileSync(configPath, JSON.stringify(config));
  const fake: Fake = o.fake ?? { calls: [] };
  const out: string[] = [];
  const err: string[] = [];
  const deps: LoopDeps = { root: dir, record, ledger: join(dir, "ledger.sqlite"), local: () => null, runner: () => fakeRunner(fake), env: STUB_PREFLIGHT_ENV, preflightFetch: mockOkPreflightFetch, preflightSelftest: mockOkPreflightSelftest, out: (s) => out.push(s), err: (s) => err.push(s) };
  const loop = join(dir, "loops", config.skill.name, config.loop_id);
  return { dir, record, config, configPath, fake, out, err, deps, loop, rows: () => readLog(loopPaths(loop).log, loopPaths(loop).archive) };
}

async function opened(o: Parameters<typeof setup>[0] = {}) {
  const s = setup(o);
  expect(openLoop(s.configPath, join(s.dir, "loops"), s.deps)).toBe(0);
  return s;
}

async function afterTryZero(o: Parameters<typeof setup>[0] = {}) {
  const s = await opened(o);
  expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
  s.fake.calls.length = 0;
  return s;
}

describe("compare open", () => {
  test("open records the loop with what it freezes; a second open and an unapproved item are refused", async () => {
    const s = await opened();
    const [open] = s.rows();
    expect(open).toMatchObject({ kind: "open", loop_id: "review-r1", item: "loop-review-r1", frozen: { min_effect: 0.3, keep: "per-model" } });
    expect(openLoop(s.configPath, join(s.dir, "loops"), s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_USAGE");
    const t = setup();
    writeFileSync(t.configPath, JSON.stringify({ ...t.config, ledger: { item: "never-approved" } }));
    expect(openLoop(t.configPath, join(t.dir, "loops"), t.deps)).toBe(2);
    expect(t.err[0]).toStartWith("E_LEDGER_MISSING");
  });

  test("open prints every problem with its code and records nothing", () => {
    const s = setup({ config: { arms: ["candidate", "best"], exposure: null } });
    expect(openLoop(s.configPath, join(s.dir, "loops"), s.deps)).toBe(2);
    expect(s.err.map((l) => l.split(" ")[0])).toEqual(["E_LOOP_NO_NONE_ARM", "E_LOOP_NO_EXPOSURE"]);
    expect(existsSync(s.loop)).toBe(false);
  });

  test("an item without one try's worst case left is a cap stop at open (exit 10)", () => {
    const s = setup({ cap: 50 });
    expect(openLoop(s.configPath, join(s.dir, "loops"), s.deps)).toBe(10);
    expect(s.err[0]).toStartWith("CAP_STOP");
  });
});

describe("try 0, the A/A", () => {
  test("no candidate runs before try 0 has a result, and a dry run records and spends nothing", async () => {
    const s = await opened();
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_ZERO");
    expect(await runTry(s.loop, { skill_sha: BASE, plan: PLAN, dry_run: true }, s.deps)).toBe(0);
    expect(s.out.some((l) => l.includes("fake-run"))).toBe(true);
    expect(s.rows()).toHaveLength(1);
    expect(s.fake.calls).toEqual([]);
  });

  test("try 0 runs the smoke then the grid on their own leases, measures the noise floor and settles from the metered journal", async () => {
    const s = await opened();
    expect(await runTry(s.loop, { skill_sha: BASE, plan: PLAN }, s.deps)).toBe(0);
    expect(s.fake.calls).toEqual([{ stage: "smoke", arms: ["best", "candidate"], tasks: 1 }, { stage: "grid", arms: ["best", "candidate", "none"], tasks: 12 }]);
    const result = s.rows().at(-1)!;
    expect(result).toMatchObject({ kind: "result", try: 0, aa: true, outcome: "noise_floor", keeps: 0, dev_looks: 1, paid_micros: 38 * 100_000 });
    expect(Object.keys(result.noise as object).sort()).toEqual(["claude-opus-5-5"]);
    expect((result.noise as Record<string, number>)["claude-opus-5-5"]).toBeGreaterThan(0);
    expect((result.leases as { spent_micros: number }[]).map((l) => l.spent_micros)).toEqual([200_000, 3_600_000]);
    expect(readdirSync(join(s.record, "items", "loop-review-r1")).filter((f) => f.startsWith("close"))).toHaveLength(2);
  });
});

describe("candidate tries", () => {
  test("a free-text stop rule, the current best as candidate, or a threshold below try 0's noise is refused before anything is written", async () => {
    const s = await afterTryZero();
    const before = s.rows().length;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: "q|d|keep if it looks better" }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_PLAN");
    expect(await runTry(s.loop, { skill_sha: BASE, plan: PLAN }, s.deps)).toBe(2);
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: "q|d|keep if delta > 0.0001" }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toContain("below try 0's measured noise");
    expect(s.rows()).toHaveLength(before);
    expect(s.fake.calls).toEqual([]);
  });

  test("a clear win keeps; the cached best and none arms are not rerun; a keep moves the best, which reruns once", async () => {
    const s = await afterTryZero();
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN, next_action: "try a stronger edit" }, s.deps)).toBe(0);
    expect(s.fake.calls).toEqual([{ stage: "smoke", arms: ["candidate"], tasks: 1 }, { stage: "grid", arms: ["candidate"], tasks: 12 }]);
    const kept = s.rows().at(-1)!;
    expect(kept).toMatchObject({ try: 1, outcome: "keep", keeps: 1, best_after: GOOD, models: [{ best_reused: true, none_reused: true, outcome: "keep" }] });
    s.fake.calls.length = 0;
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.fake.calls.map((c) => c.arms)).toEqual([["best", "candidate"], ["best", "candidate"]]);
    expect(s.rows().at(-1)).toMatchObject({ try: 2, outcome: "revert", best_sha: GOOD, best_after: GOOD });
  });

  test("a candidate the model never opened is not_exposed, never a revert", async () => {
    const s = await afterTryZero();
    expect(await runTry(s.loop, { skill_sha: HIDDEN, plan: PLAN }, s.deps)).toBe(0);
    expect(s.rows().at(-1)).toMatchObject({ outcome: "not_exposed", models: [{ exposure: { candidate: 0, none: 0 } }] });
  });

  test("a crashed try still writes an incomplete row with its stage and settled spend, and the next try gets a new number", async () => {
    const s = await afterTryZero();
    s.fake.failGrid = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_INCOMPLETE");
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", try: 1, stage: "grid-claude", code: "E_TRY_INCOMPLETE", grid_ran: true, paid_micros: 13 * 100_000 });
    s.fake.failGrid = false;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", try: 2, dev_looks: 3 });
  });

  test("a failed smoke spends nothing on the grid", async () => {
    const s = await afterTryZero();
    s.fake.failSmoke = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_SMOKE", grid_ran: false, paid_micros: 100_000 });
  });

  test("every host's smoke runs before any grid, so a later host's failed smoke spends nothing on an earlier host's grid", async () => {
    const models: LoopConfig["models"] = [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }];
    const s = await opened({ config: { models, session_allowance_usd: 1, smoke_session_usd: 0.5, runner: { ...loopConfig().runner, codex_arms: "/codex-arms.json" } as LoopConfig["runner"] }, fake: { calls: [], labels: [] } });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
    expect(s.fake.labels).toEqual(["smoke-claude", "smoke-codex", "grid-claude", "grid-codex"]);
    s.fake.labels!.length = 0;
    s.fake.failSmokeHost = "codex";
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.fake.labels).toEqual(["smoke-claude", "smoke-codex"]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_SMOKE", grid_ran: false });
  });

  test("try 0 on two models of one host keeps each model's trials apart and needs no joint summary under a per-model keep", async () => {
    const models: LoopConfig["models"] = [{ id: "claude-opus-5-5", host: "claude" }, { id: "claude-fable-5-2", host: "claude" }];
    const s = await opened({ config: { models, session_allowance_usd: 1, smoke_session_usd: 0.5 } });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
    const row = s.rows().at(-1)!;
    expect(row).toMatchObject({ kind: "result", outcome: "noise_floor" });
    expect(Object.keys(row.noise as object).sort()).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);
    const j = await opened({ config: { models, session_allowance_usd: 1, smoke_session_usd: 0.5, decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "joint" } } });
    expect(await runTry(j.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, j.deps)).toBe(0);
    expect(j.rows().at(-1)!.noise).toHaveProperty("joint");
  });

  test("when one model on a host has an arm cached and another does not, the rerun replaces the cache hit instead of doubling its cells", async () => {
    const models: LoopConfig["models"] = [{ id: "claude-opus-5-5", host: "claude" }, { id: "claude-fable-5-2", host: "claude" }];
    const s = await afterTryZero({ config: { models, session_allowance_usd: 1, smoke_session_usd: 0.5 } });
    const cache = loopPaths(s.loop).cache;
    const victim = readdirSync(cache).find((f) => {
      const e = JSON.parse(readFileSync(join(cache, f), "utf8"));
      return e.role === "none" && e.model === "claude-fable-5-2";
    })!;
    rmSync(join(cache, victim));
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.fake.calls.at(-1)).toEqual({ stage: "grid", arms: ["candidate", "none"], tasks: 12 });
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", models: [{ model: "claude-opus-5-5", none_reused: false, best_reused: true }, { model: "claude-fable-5-2", none_reused: false, best_reused: true }] });
  });

  test("a win with no scored no-gstack session is inconclusive, never a keep", async () => {
    const s = await afterTryZero({ fake: { calls: [], contaminateNone: true } });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", outcome: "inconclusive", best_after: BASE, models: [{ none_mean: null, outcome: "inconclusive" }] });
  });

  test("a grid that returns fewer sessions than it ran is incomplete, never a result on the subset", async () => {
    const s = await afterTryZero();
    s.fake.dropGrid = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_INCOMPLETE");
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_INCOMPLETE", stage: "grid-claude", grid_ran: true });
  });

  test("a checkout off the loop's evals_sha is refused before the try records or spends anything", async () => {
    const s = await afterTryZero();
    s.fake.pin = "the checkout is at another commit";
    const before = s.rows().length;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_PIN");
    expect(s.rows()).toHaveLength(before);
    expect(s.fake.calls).toEqual([]);
  });

  test("a command grader whose pinned sha256 matches no file in its argv is refused before the try records anything", async () => {
    const s = await opened({ config: { grader: { kind: "command", id: "scorer", argv: ["bun", "scorer.ts"], sha256: "0".repeat(64) } } });
    writeFileSync(join(s.dir, "scorer.ts"), "export {}\n");
    const before = s.rows().length;
    expect(await runTry(s.loop, { skill_sha: BASE, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_PIN grader scorer's script .*scorer\.ts does not hash to its pinned sha256/);
    expect(s.rows()).toHaveLength(before);
  });

  test("a try the item cannot hold is a cap stop: exit 10 and an incomplete row, never retried", async () => {
    const s = await afterTryZero({ cap: 80, fake: { calls: [], cost: 1_500_000 } });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(10);
    expect(s.err.at(-1)).toStartWith("CAP_STOP");
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP", stage: "grid-claude", paid_micros: 1_500_000 });
  });

  test("after a cap stop, the next try is refused until an override with the owner's words is given", async () => {
    const s = await afterTryZero();
    s.fake.capStop = "throw";
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(10);
    s.fake.capStop = undefined;
    s.fake.calls.length = 0;
    const before = s.rows().length;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_LOOP_CAPPED loop review-r1's try 1 stopped at a cap/);
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN, dry_run: true }, s.deps)).toBe(2);
    expect(s.rows()).toHaveLength(before);
    expect(s.fake.calls).toEqual([]);
    const words = { words: "the cap stop was the old proxy; try again", by: "Captain", source: "GEVA-2" };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN, override: words }, s.deps)).toBe(0);
    expect(s.rows().filter((r) => r.kind === "override")).toMatchObject([{ try: 2, quotes: [words] }]);
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(0);
  });

  test("an L1 try refuses to start while its ledger port is taken, before it records anything, and checks again before launch.sh", async () => {
    const l1 = { kind: "l1" as const, task_set: "x", timeout_s: 3600, evals_sha: hex(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const s = await opened({ config: { runner: l1, exposure: { kind: "harness", min_rate: 0.5 } } });
    mkdirSync(join(s.dir, "l1"), { recursive: true });
    writeFileSync(join(s.dir, "l1", "table.json"), JSON.stringify({ jobs: [{ dir: "{run}/pulled/jobs" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"] }));
    const ran: string[] = [];
    const probed: string[] = [];
    let taken = [true];
    s.deps.runner = (c) => l1Runner(c as never, { root: s.dir, env: {}, portTaken: (host, port) => (probed.push(host + ":" + port), taken.shift() ?? true), checkout: () => ({ head: hex(2), dirty: false }), exec: async (argv) => (ran.push(argv[1]!), 0) });
    const before = s.rows().length;
    const aa = "how noisy is one try|sets the noise floor|keep if delta > noise";
    expect(await runTry(s.loop, { skill_sha: BASE, plan: aa }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_LEDGER_PORT_BUSY 127\.0\.0\.1:9911 is already taken/);
    expect(s.rows()).toHaveLength(before);
    expect(probed).toEqual(["127.0.0.1:9911"]);
    taken = [false];
    expect(await runTry(s.loop, { skill_sha: BASE, plan: aa }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_INCOMPLETE .*E_LEDGER_PORT_BUSY launch\.sh was not started/);
    expect(ran.some((a) => a.endsWith("launch.sh"))).toBe(false);
  });

  test("a smoke that returns a session twice fails before the grid spends anything, as tier 1's smoke does", async () => {
    const s = await afterTryZero();
    s.fake.repeatSmoke = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_SMOKE .*ran 2 sessions for one cell/);
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
  });

  test("an L1 ledger port that cannot be probed, or is not a port, is refused rather than passed", () => {
    const l1 = { kind: "l1" as const, task_set: "x", timeout_s: 3600, evals_sha: hex(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const c = loopConfig({ runner: l1, exposure: { kind: "harness", min_rate: 0.5 } });
    expect(l1Runner(c as never, { root: "/", env: {}, portTaken: () => null }).busy!()).toContain("could not be probed");
    expect(l1Runner(c as never, { root: "/", env: { LEDGER_PORT: "not-a-port" }, portTaken: () => false }).busy!()).toContain("is not a TCP port");
    expect(l1Runner(c as never, { root: "/", env: { LEDGER_PORT: "9920" }, portTaken: () => false }).busy!()).toBeNull();
  });

  test("a 21st try is refused without an override, and an override is recorded with its words", async () => {
    const s = await afterTryZero();
    const p = loopPaths(s.loop);
    for (let n = 1; n <= 20; n++) appendLog(p.log, p.archive, "plan", { try: n, aa: false, skill_sha: GOOD });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_TRY_LIMIT");
    const words = { words: "one more try on the new rubric", by: "Captain", source: "GEVA-2" };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN, override: words }, s.deps)).toBe(0);
    expect(s.rows().filter((r) => r.kind === "override")).toMatchObject([{ try: 21, quotes: [words] }]);
  });
});

describe("graduate, close and the log", () => {
  test("graduate drafts a prereg for a kept try only, sized from the frozen effect and the pooled SD bound", async () => {
    const s = await afterTryZero({ config: { heldout_slice: { tasks: 200, task_digests: Array.from({ length: 200 }, (_, i) => hex(5000 + i, 64)) } } });
    await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps);
    await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps);
    const draft = join(s.dir, "draft.md");
    expect(graduate(s.loop, 2, draft, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_GRADUATE");
    expect(graduate(s.loop, 1, draft, s.deps)).toBe(0);
    const text = readFileSync(draft, "utf8");
    for (const h of ["## Decision", "## Sizing", "## Pilots", "## Judge check", "## Interim look"]) expect(text).toContain(h);
    expect(text).toContain("looked at its dev slice in 3 tries");
    expect(s.rows().at(-1)).toMatchObject({ kind: "graduate", try: 1 });
  });

  test("graduate refuses, with its code, when every try's differences had zero spread", async () => {
    const s = await opened();
    const p = loopPaths(s.loop);
    const flat = { n_tasks: 12, dropped: [], mean_best: 0.5, mean_candidate: 0.5, delta: 0, ci95: [0, 0], sd_diff: 0 };
    appendLog(p.log, p.archive, "plan", { try: 0, aa: true, skill_sha: BASE });
    appendLog(p.log, p.archive, "result", { try: 0, aa: true, skill_sha: BASE, models: [{ model: "claude-opus-5-5", comparison: flat }], noise: { "claude-opus-5-5": 0 }, outcome: "noise_floor", grid_ran: true });
    appendLog(p.log, p.archive, "plan", { try: 1, aa: false, skill_sha: GOOD });
    appendLog(p.log, p.archive, "result", { try: 1, aa: false, skill_sha: GOOD, models: [{ model: "claude-opus-5-5", comparison: { ...flat, mean_candidate: 0.9, delta: 0.4, ci95: [0.4, 0.4] } }], outcome: "keep", grid_ran: true });
    expect(graduate(s.loop, 1, join(s.dir, "d.md"), s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_LOOP_GRADUATE .*pooled SD is 0/);
  });

  test("graduate refuses when the held-out slice cannot detect the decision effect", async () => {
    const s = await afterTryZero({ config: { heldout_slice: { tasks: 3, task_digests: [hex(901, 64), hex(902, 64), hex(903, 64)] } } });
    await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps);
    expect(graduate(s.loop, 1, join(s.dir, "d.md"), s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_GRADUATE_MDD");
  });

  test("close writes the verdict line, and a closed loop takes no try", async () => {
    const s = await afterTryZero();
    expect(closeLoop(s.loop, "no edit beat the base", s.deps)).toBe(0);
    expect(s.out.at(-1)).toContain("closed after 0 tries");
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_CLOSED");
  });

  test("log prints the table; an edited row or an edited loop.json is refused", async () => {
    const s = await afterTryZero();
    expect(showLog(s.loop, s.deps)).toBe(0);
    expect(s.out.some((l) => l.startsWith("| 0 |") && l.includes("noise_floor"))).toBe(true);
    const p = loopPaths(s.loop);
    const config = JSON.parse(readFileSync(p.config, "utf8"));
    writeFileSync(p.config, JSON.stringify({ ...config, trials_per_task: 2 }));
    expect(showLog(s.loop, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_CONFIG");
    writeFileSync(p.config, JSON.stringify(config));
    writeFileSync(p.log, readFileSync(p.log, "utf8").replace('"noise_floor"', '"keep"'));
    expect(showLog(s.loop, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOG_CHAIN");
  });
});

describe("the compare command", () => {
  test("help, unknown commands and missing arguments exit with E_USAGE lines", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (x: string) => out.push(x), err: (x: string) => err.push(x) };
    expect(await compareCli(["--help"], io, {})).toBe(0);
    expect(out[0]).toContain("gstack-evals compare");
    expect(await compareCli(["bogus", "x"], io, {})).toBe(2);
    expect(await compareCli(["try"], io, {})).toBe(2);
    expect(await compareCli(["try", "/nowhere", "--skill", BASE], io, {})).toBe(2);
    expect(await compareCli(["close", "/nowhere", "--wat", "x"], io, {})).toBe(2);
    expect(err.every((l) => l.startsWith("E_USAGE"))).toBe(true);
  });

  test("log on a missing loop is a usage refusal", async () => {
    const err: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "compare-cli-"));
    dirs.push(dir);
    expect(await compareCli(["log", join(dir, "none")], { out: () => {}, err: (x) => err.push(x) }, { GSTACK_EVALS_LEDGER_RECORD: join(dir, "r"), GSTACK_EVALS_LEDGER: join(dir, "l.sqlite") })).toBe(2);
    expect(err[0]).toStartWith("E_USAGE no loop");
  });
});

describe("hardening before try 0 (GST-4282)", () => {
  const NOISE_PLAN = "how noisy is one try|sets the noise floor|keep if delta > noise";

  test("a second compare command on a loop with a try running fails fast with E_LOOP_LOCKED and writes nothing; the lock goes when the try ends", async () => {
    const s = await opened();
    let open!: () => void;
    let enteredSmoke!: () => void;
    const smokeStarted = new Promise<void>((r) => (enteredSmoke = r));
    s.fake.onRun = () => enteredSmoke();
    s.fake.gate = new Promise<void>((r) => (open = r));
    const first = runTry(s.loop, { skill_sha: BASE, plan: NOISE_PLAN }, s.deps);
    await smokeStarted;
    expect(existsSync(join(s.loop, "lock"))).toBe(true);
    const rows = s.rows().length;
    expect(await runTry(s.loop, { skill_sha: BASE, plan: NOISE_PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_LOOP_LOCKED loop .* is locked by another compare command \(pid \d+ on /);
    expect(closeLoop(s.loop, "stop", s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_LOCKED");
    expect(graduate(s.loop, 0, join(s.dir, "d.md"), s.deps)).toBe(2);
    expect(s.rows()).toHaveLength(rows);
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
    open();
    expect(await first).toBe(0);
    expect(existsSync(join(s.loop, "lock"))).toBe(false);
    expect(s.rows().filter((r) => r.kind === "result" || r.kind === "plan").map((r) => r.kind)).toEqual(["plan", "result"]);
    expect(closeLoop(s.loop, "done", s.deps)).toBe(0);
  });

  test("a refused, crashed or cap-stopped command releases the lock", async () => {
    const s = await afterTryZero();
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: "q|d|keep if it looks better" }, s.deps)).toBe(2);
    expect(existsSync(join(s.loop, "lock"))).toBe(false);
    s.fake.failGrid = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(existsSync(join(s.loop, "lock"))).toBe(false);
    s.fake.failGrid = false;
    s.fake.capStop = "throw";
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(10);
    expect(existsSync(join(s.loop, "lock"))).toBe(false);
  });

  test("a joint keep pairs each model's own tasks: a model whose candidate cells are missing cannot lift the pooled delta, and a dropped cell never keeps", async () => {
    const models: LoopConfig["models"] = [{ id: "claude-opus-5-5", host: "claude" }, { id: "claude-fable-5-2", host: "claude" }];
    const config = { models, session_allowance_usd: 1, smoke_session_usd: 0.5, decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "joint" as const } };
    const clean = await afterTryZero({ config });
    expect(await runTry(clean.loop, { skill_sha: GOOD, plan: PLAN }, clean.deps)).toBe(0);
    expect(clean.rows().at(-1)).toMatchObject({ outcome: "keep", joint: { comparison: { dropped: [], dropped_count: 0 } } });
    const s = await afterTryZero({ config });
    const devTasks = (JSON.parse(readFileSync(loopPaths(s.loop).config, "utf8")) as LoopConfig).dev_slice.tasks;
    s.fake.timeoutCandidate = { model: "claude-fable-5-2", tasks: 3 };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    const row = s.rows().at(-1)!;
    const joint = (row.joint as { comparison: { dropped: string[]; dropped_count: number; n_tasks: number } }).comparison;
    expect(joint.dropped).toEqual([
      "claude-fable-5-2 " + opaqueTaskToken(devTasks[0]!),
      "claude-fable-5-2 " + opaqueTaskToken(devTasks[1]!),
      "claude-fable-5-2 " + opaqueTaskToken(devTasks[2]!),
    ]);
    expect(joint.dropped_count).toBe(3);
    expect(joint.n_tasks).toBe(12);
    expect(row.outcome).not.toBe("keep");
  });

  test("a smoke where the candidate shows no exposure stops the try before the grid spends anything", async () => {
    const s = await afterTryZero();
    s.fake.hideInSmoke = true;
    expect(await runTry(s.loop, { skill_sha: HIDDEN, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_SMOKE .*smoke shows no exposure on claude-opus-5-5/);
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_SMOKE", grid_ran: false });
  });

  test("a cap stop inside the harness exits 10 with a CAP_STOP row, whether the runner raises it or a session ends at it", async () => {
    for (const mode of ["throw", "session"] as const) {
      const s = await afterTryZero();
      s.fake.capStop = mode;
      expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(10);
      expect(s.err.at(-1)).toStartWith("CAP_STOP");
      expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP", stage: "grid-claude", grid_ran: true });
    }
  });

  test("a grid step that ends sessions at a cap and also passes its deadline is a cap stop, so cap memory refuses the next try (GST-4351)", async () => {
    const s = await afterTryZero();
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    let t = t0;
    s.deps.now = () => new Date(t);
    s.fake.capStop = "session";
    s.fake.onRun = (req) => {
      if (req.tasks.length > 1) t += 7 * 3_600_000;
    };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(10);
    expect(s.err.at(-1)).toMatch(/^CAP_STOP .*grid-claude ended 1 session\(s\) at a cap stop/);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP", stage: "grid-claude" });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_CAPPED");
  });

  test("a grid that returns one cell twice is incomplete before grading (GST-4351)", async () => {
    const s = await afterTryZero();
    s.fake.repeatGrid = true;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_INCOMPLETE .*grid-claude returned 1 cell\(s\) more than once/);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_INCOMPLETE", stage: "grid-claude" });
  });

  test("a try past its try_hours deadline stops at the next step, and the runner gets the deadline", async () => {
    const s = await afterTryZero();
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    let t = t0;
    s.deps.now = () => new Date(t);
    const deadlines: (number | undefined)[] = [];
    s.fake.onRun = (req) => {
      deadlines.push(req.deadline_ms);
      t += 7 * 3_600_000;
    };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_INCOMPLETE .*passed its 6 h deadline/);
    expect(s.fake.calls.map((c) => c.stage)).toEqual(["smoke"]);
    expect(deadlines).toEqual([t0 + 6 * 3_600_000]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", grid_ran: false });
  });

  test("graduate names the best the kept try was measured against, not the loop's base", async () => {
    const s = await opened({ config: { heldout_slice: { tasks: 200, task_digests: Array.from({ length: 200 }, (_, i) => hex(5000 + i, 64)) } } });
    const p = loopPaths(s.loop);
    const NEXT = hex(0xd);
    const cmp = (delta: number) => ({ n_tasks: 12, dropped: [], mean_best: 0.5, mean_candidate: 0.5 + delta, delta, ci95: [delta - 0.1, delta + 0.1], sd_diff: 0.3 });
    appendLog(p.log, p.archive, "plan", { try: 0, aa: true, skill_sha: BASE, best_sha: BASE });
    appendLog(p.log, p.archive, "result", { try: 0, aa: true, skill_sha: BASE, best_sha: BASE, models: [{ model: "claude-opus-5-5", comparison: cmp(0) }], noise: { "claude-opus-5-5": 0.1 }, outcome: "noise_floor", grid_ran: true });
    for (const [n, sha, best] of [[1, GOOD, BASE], [2, NEXT, GOOD]] as const) {
      appendLog(p.log, p.archive, "plan", { try: n, aa: false, skill_sha: sha, best_sha: best, plan: { question: "q", decision: "d" } });
      appendLog(p.log, p.archive, "result", { try: n, aa: false, skill_sha: sha, best_sha: best, models: [{ model: "claude-opus-5-5", comparison: cmp(0.3) }], outcome: "keep", grid_ran: true });
    }
    const draft = join(s.dir, "draft.md");
    expect(graduate(s.loop, 2, draft, s.deps)).toBe(0);
    const text = readFileSync(draft, "utf8");
    expect(text).toContain("The candidate " + NEXT + " against the best it was kept over, " + GOOD + " (the loop's base was " + BASE + ")");
    expect(graduate(s.loop, 1, join(s.dir, "d1.md"), s.deps)).toBe(0);
    expect(readFileSync(join(s.dir, "d1.md"), "utf8")).toContain("against the best it was kept over, " + BASE + " (the loop's base)");
  });

  test("an arm is cached only after the try's outputs are archived, so a try that stops at the archive leaves nothing to reuse", async () => {
    const s = await opened({ fake: { calls: [], missingFile: true } });
    const cache = loopPaths(s.loop).cache;
    expect(await runTry(s.loop, { skill_sha: BASE, plan: NOISE_PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_ARCHIVE_PUT");
    expect(existsSync(cache) ? readdirSync(cache) : []).toEqual([]);
    s.fake.missingFile = false;
    s.fake.calls.length = 0;
    expect(await runTry(s.loop, { skill_sha: BASE, plan: NOISE_PLAN }, s.deps)).toBe(0);
    expect(s.fake.calls.at(-1)).toEqual({ stage: "grid", arms: ["best", "candidate", "none"], tasks: 12 });
    expect(readdirSync(cache)).toHaveLength(2);
  });

  test("scored sessions that miss a dev-slice cell, here from a cached arm, stop the try instead of pairing the rest", async () => {
    const s = await afterTryZero();
    const cache = loopPaths(s.loop).cache;
    for (const f of readdirSync(cache)) {
      const entry = JSON.parse(readFileSync(join(cache, f), "utf8"));
      if (entry.role !== "none") continue;
      entry.sessions.pop();
      writeFileSync(join(cache, f), JSON.stringify(entry));
    }
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_INCOMPLETE .*do not match the dev slice one to one \(1 cell/);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", stage: "grade" });
  });
});



describe("final hardening before try 0 (GST-4300)", () => {
  test("a joint keep where one model has no scored no-gstack session is inconclusive, never a keep, and a contaminated no-gstack arm is rerun, never cached", async () => {
    const models: LoopConfig["models"] = [{ id: "claude-opus-5-5", host: "claude" }, { id: "claude-fable-5-2", host: "claude" }];
    const config = { models, session_allowance_usd: 1, smoke_session_usd: 0.5, decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "joint" as const } };
    const s = await afterTryZero({ config, fake: { calls: [], contaminateNoneModel: "claude-fable-5-2" } });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    const row = s.rows().at(-1)!;
    expect((row.joint as { none_mean: number | null }).none_mean).not.toBeNull();
    expect(s.fake.calls.at(-1)).toMatchObject({ stage: "grid", arms: ["candidate", "none"] });
    expect(row.models).toMatchObject([{ model: "claude-opus-5-5", none_reused: false }, { model: "claude-fable-5-2", none_reused: false }]);
    expect(row).toMatchObject({ kind: "result", outcome: "inconclusive", best_after: BASE, joint: { outcome: "inconclusive" } });
  });

  test("an L1 step whose launch.sh left a VM block open keeps its lease open at the whole reservation instead of settling it", async () => {
    for (const cap of [false, true]) {
      const l1 = { kind: "l1" as const, task_set: "x", timeout_s: 3600, evals_sha: hex(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
      const s = await opened({ config: { runner: l1, exposure: { kind: "harness", min_rate: 0.5 } } });
      mkdirSync(join(s.dir, "l1"), { recursive: true });
      writeFileSync(join(s.dir, "l1", "table.json"), JSON.stringify({ jobs: [{ dir: "{run}/pulled/jobs" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"] }));
      let launches = 0;
      s.deps.runner = (c) => l1Runner(c as never, { root: s.dir, portTaken: () => false, checkout: () => ({ head: hex(2), dirty: false }), exec: async (argv, o) => {
        if (!argv.some((a) => a.endsWith("launch.sh"))) return 0;
        launches++;
        writeFileSync(o.log, "vm: lw-try0\n");
        writeFileSync(o.env.LEDGER!, readFileSync(o.env.LEDGER!, "utf8") + JSON.stringify({ kind: "reserve", id: "review-r1-vm", usd_micros: 1_000_000 }) + "\n");
        if (cap) {
          mkdirSync(join(argv.at(-3)!, "pulled", "out"), { recursive: true });
          writeFileSync(join(argv.at(-3)!, "pulled", "out", "proxy-status-end.json"), JSON.stringify({ cap_stop: "ledger refused" }));
        }
        return 7;
      } });
      expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(cap ? 10 : 2);
      expect(launches).toBe(1);
      expect(s.err.at(-1)).toMatch(cap ? /^CAP_STOP .*VM lw-try0 may still be up.*stays open and is not settled/ : /^E_TRY_INCOMPLETE .*VM lw-try0 may still be up.*stays open and is not settled/);
      expect(s.err.at(-1)).toContain("closes through reconcileLate, with the owner's words, once it expires");
      expect(s.err.at(-1)).not.toContain("close the lease");
      const row = s.rows().at(-1)!;
      const lease = (row.leases as { lease_id: string; reserved_micros: number; spent_micros: number | null; unknown_micros: number | null; held?: boolean }[])[0]!;
      expect(row).toMatchObject({ kind: "incomplete", stage: "smoke-claude", paid_micros: lease.reserved_micros });
      expect(lease).toMatchObject({ spent_micros: null, unknown_micros: lease.reserved_micros, held: true });
      expect(ledgerStatus(s.record, s.config.ledger.item)[0]!.open_lease?.lease_id).toBe(lease.lease_id);
    }
  });

  test("a cached arm whose referenced files are missing on disk fails fast with E_TRY_PIN before spending or dry-run", async () => {
    const s = await afterTryZero();
    const beforeRows = s.rows().length;
    const cacheDir = join(s.loop, "cache");
    const cacheFile = join(cacheDir, readdirSync(cacheDir).find((f) => f.endsWith(".json"))!);
    const entry = JSON.parse(readFileSync(cacheFile, "utf8"));
    entry.sessions[0].files = [join(s.dir, "deleted-cells.ndjson")];
    writeFileSync(cacheFile, JSON.stringify(entry, null, 2));
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN, dry_run: true }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^E_TRY_PIN .*cached arm outputs are missing on disk/);
    const callsBefore = s.fake.calls.length;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.fake.calls.length).toBe(callsBefore);
    expect(s.rows().length).toBe(beforeRows);
  });

  test("a best or none arm with a timeout, safety_stop, or null-graded arm_failure/incomplete cell is not cached, so try 1 reruns it and can still keep", async () => {
    for (const role of ["best", "none"] as const) {
      for (const spec of [
        { failure: "timeout" as const },
        { failure: "safety_stop" as const },
        { failure: "arm_failure" as const, nullValue: true },
      ]) {
        const s = await opened({ fake: { calls: [], failArm: { role, ...spec, tasks: 1 } } });
        expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
        s.fake.failArm = undefined;
        s.fake.calls.length = 0;
        expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
        expect(s.fake.calls).toEqual([
          { stage: "smoke", arms: role === "best" ? ["best", "candidate"] : ["candidate"], tasks: 1 },
          { stage: "grid", arms: role === "best" ? ["best", "candidate"] : ["candidate", "none"], tasks: 12 },
        ]);
        expect(s.rows().at(-1)).toMatchObject({
          try: 1,
          outcome: "keep",
          best_after: GOOD,
          models: [{ best_reused: role !== "best", none_reused: role !== "none", outcome: "keep" }],
        });
      }
    }
    const script = "export {}\n";
    const s = await opened({ config: { grader: { kind: "command", id: "cmd", argv: ["bun", "cmd.ts"], sha256: createHash("sha256").update(script).digest("hex") } } });
    writeFileSync(join(s.dir, "cmd.ts"), script);
    let dropFirstBest = true;
    s.deps.exec = async (argv) => {
      const [input, output] = argv.slice(-2) as [string, string];
      const rows = readFileSync(input, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ArmSession);
      writeFileSync(output, rows.map((r) => JSON.stringify({ model: r.model, arm: r.arm, task: r.task, trial: r.trial, value: dropFirstBest && r.arm === "best" && r.task === s.config.dev_slice.tasks[0] ? null : r.value })).join("\n") + "\n");
      return 0;
    };
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
    dropFirstBest = false;
    s.fake.calls.length = 0;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.rows().at(-1)).toMatchObject({ try: 1, outcome: "keep", models: [{ best_reused: false, none_reused: true, outcome: "keep" }] });
  });

  test("baseline_seeding per-arm runs smoke then none, best, candidate in distinct leases on try 0 and caches none and best so try 1 runs candidate alone", async () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "t" + (i + 1));
    const leasesSeen: { label: string; reserved: number; arms: string[] }[] = [];
    const fake: Fake = {
      calls: [],
      labels: [],
      cost: 200_000,
      onRun: (req) => leasesSeen.push({ label: basename(req.dir), reserved: req.lease.reserved_micros, arms: req.arms.map((a) => a.role) }),
    };
    const s = await opened({
      cap: 198.45,
      config: {
        runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i, 64)) },
        session_allowance_usd: 5.5,
        smoke_session_usd: 3.5,
        baseline_seeding: "per-arm",
        decision: { min_effect: 0.25, sd_conservative: 0.3, keep: "per-model" },
      },
      fake,
    });
    expect(s.out.join("\n")).toContain("try worst case $82.50 (smoke $11.00; baseline seeding per-arm, seeding lease sum $242.00, expected $154.00)");

    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise", dry_run: true }, s.deps)).toBe(0);
    expect(s.out.join("\n")).toContain("per-arm baseline seeding, largest lease $77.00 of the $100.00 try cap");
    expect(s.out.join("\n")).toContain("grid-claude-none: $77.00 lease");
    expect(s.out.join("\n")).toContain("grid-claude-best: $77.00 lease");
    expect(s.out.join("\n")).toContain("grid-claude-candidate: $77.00 lease");
    expect(leasesSeen).toEqual([]);

    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 11_000_000, arms: ["candidate", "best"] },
      { label: "grid-claude-none", reserved: 77_000_000, arms: ["none"] },
      { label: "grid-claude-best", reserved: 77_000_000, arms: ["best"] },
      { label: "grid-claude-candidate", reserved: 77_000_000, arms: ["candidate"] },
    ]);
    const try0 = s.rows().at(-1)!;
    expect(try0).toMatchObject({ kind: "result", try: 0, outcome: "noise_floor", paid_micros: 44 * 200_000 });
    expect((try0.leases as { label: string }[]).map((l) => l.label)).toEqual(["smoke-claude", "grid-claude-none", "grid-claude-best", "grid-claude-candidate"]);

    leasesSeen.length = 0;
    s.fake.calls.length = 0;
    s.fake.labels!.length = 0;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 5_500_000, arms: ["candidate"] },
      { label: "grid-claude", reserved: 77_000_000, arms: ["candidate"] },
    ]);
    expect(s.rows().at(-1)).toMatchObject({
      kind: "result",
      try: 1,
      outcome: "keep",
      best_after: GOOD,
      paid_micros: 15 * 200_000,
      models: [{ best_reused: true, none_reused: true, outcome: "keep" }],
    });

    leasesSeen.length = 0;
    s.fake.calls.length = 0;
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_TRY_CAP");
    expect(leasesSeen).toEqual([]);
  });

  test("baseline_seeding per-arm records incomplete on later-arm failure without caching unarchived arms", async () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "t" + (i + 1));
    const seen: string[] = [];
    const fake: Fake = {
      calls: [],
      labels: [],
      cost: 200_000,
      onRun: (req) => {
        const label = basename(req.dir);
        seen.push(label);
        if (label === "grid-claude-candidate") throw new Error("candidate runner crashed");
      },
    };
    const s = await opened({
      cap: 198.45,
      config: {
        runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(200 + i, 64)) },
        session_allowance_usd: 5.5,
        smoke_session_usd: 3.5,
        baseline_seeding: "per-arm",
        decision: { min_effect: 0.25, sd_conservative: 0.3, keep: "per-model" },
      },
      fake,
    });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(2);
    expect(seen).toEqual(["smoke-claude", "grid-claude-none", "grid-claude-best", "grid-claude-candidate"]);
    const row = s.rows().at(-1)!;
    expect(row).toMatchObject({
      kind: "incomplete",
      try: 0,
      stage: "grid-claude-candidate",
      code: "E_TRY_INCOMPLETE",
      grid_ran: true,
      paid_micros: (2 + 14 + 14) * 200_000,
    });
    expect(existsSync(join(s.loop, "cache"))).toBe(false);
  });

  test("baseline_seeding per-arm stops before any grid arm runs on smoke failure and splits multi-host tries cleanly", async () => {
    const failedSmoke = await opened({ cap: 200, config: { session_allowance_usd: 5.5, smoke_session_usd: 3.5, baseline_seeding: "per-arm" }, fake: { calls: [], labels: [], failSmoke: true } });
    expect(await runTry(failedSmoke.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, failedSmoke.deps)).toBe(2);
    expect(failedSmoke.fake.labels).toEqual(["smoke-claude"]);
    expect(failedSmoke.rows().at(-1)).toMatchObject({ kind: "incomplete", stage: "smoke-claude", code: "E_TRY_SMOKE", grid_ran: false });

    const models = [{ id: "claude-opus-5-5", host: "claude" as const }, { id: "gpt-6.2-sol", host: "codex" as const }];
    const multi = await opened({
      cap: 200,
      config: { models, session_allowance_usd: 3, smoke_session_usd: 1.5, baseline_seeding: "per-arm", runner: { ...loopConfig().runner, codex_arms: "/codex-arms.json" } as LoopConfig["runner"] },
      fake: { calls: [], labels: [] },
    });
    expect(await runTry(multi.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, multi.deps)).toBe(0);
    expect(multi.fake.labels).toEqual(["smoke-claude", "smoke-codex", "grid-claude-none", "grid-codex-none", "grid-claude-best", "grid-codex-best", "grid-claude-candidate", "grid-codex-candidate"]);
    multi.fake.labels!.length = 0;
    expect(await runTry(multi.loop, { skill_sha: GOOD, plan: PLAN }, multi.deps)).toBe(0);
    expect(multi.fake.labels).toEqual(["smoke-claude", "smoke-codex", "grid-claude", "grid-codex"]);
    expect(multi.rows().at(-1)).toMatchObject({ kind: "result", try: 1, models: [{ best_reused: true, none_reused: true }, { best_reused: true, none_reused: true }] });
  });

  test("compare try rejects a smoke session with proxy refusals as E_TRY_SMOKE and spends nothing on the grid", async () => {
    const s = await opened({
      cap: 200,
      config: { session_allowance_usd: 5.5, smoke_session_usd: 3.5, baseline_seeding: "per-arm" },
      fake: { calls: [], labels: [], smokeRefused: 2 },
    });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(2);
    expect(s.fake.labels).toEqual(["smoke-claude"]);
    expect(s.err.at(-1)).toMatch(/^E_TRY_SMOKE .*proxy refused 2 request\(s\)/);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", stage: "smoke-claude", code: "E_TRY_SMOKE", grid_ran: false });
  });
});


describe("coverage gaps before standing loops", () => {
  // Value: protects=a candidate win where the no-gstack arm scored on one task of twelve is inconclusive, never a keep, because a keep needs every no-gstack cell scored; fails_when=one scored no-gstack session is enough for a keep; why_new=a /ship outside voice on partial no-gstack coverage under --allow-coverage-gaps (deferred before standing loops); seam=runTry's summarize; no_claim=none beyond protects
  test("a win with the no-gstack arm scored on only part of the dev slice is inconclusive, never a keep", async () => {
    const s = await afterTryZero({ fake: { calls: [], failArm: { role: "none", failure: "timeout", tasks: 11 } } });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    const row = s.rows().at(-1)!;
    expect(s.fake.calls.at(-1)).toEqual({ stage: "grid", arms: ["candidate", "none"], tasks: 12 });
    expect((row.models as { none_mean: number | null }[])[0]!.none_mean).not.toBeNull();
    expect(row).toMatchObject({ kind: "result", outcome: "inconclusive", best_after: BASE, models: [{ outcome: "inconclusive", failures: { none: { timeout: 11 } } }] });
  });

  // Value: protects=a grid that leaves no task scored in both best and candidate still archives its outputs and caches its complete best and no-gstack arms before the comparison stops the try, so the next try reuses them; fails_when=the empty comparison throws first and the paid best and no-gstack arms are rerun; why_new=a /ship outside voice on the empty-pair throw under --allow-coverage-gaps (deferred before standing loops); seam=runTry's archive, cache and compare order; no_claim=none beyond protects
  test("a grid with no scored candidate pair archives and caches its complete arms before it stops at compare", async () => {
    const s = await opened({ fake: { calls: [], timeoutCandidate: { model: "claude-opus-5-5", tasks: 12 } } });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(2);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_TRY_INCOMPLETE", stage: "compare", grid_ran: true });
    const cache = loopPaths(s.loop).cache;
    expect(readdirSync(cache).map((f) => JSON.parse(readFileSync(join(cache, f), "utf8")).role).sort()).toEqual(["best", "none"]);
    const objects = join(loopPaths(s.loop).archive, "objects");
    const manifests = readdirSync(objects, { recursive: true }).map(String).filter((f) => f.length > 3).map((f) => readFileSync(join(objects, f), "utf8")).filter((t) => t.includes('"schema":1') && t.includes('"run":'));
    expect(manifests.some((t) => t.includes("grid-claude"))).toBe(true);
    s.fake.timeoutCandidate = undefined;
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, s.deps)).toBe(0);
    expect(s.fake.calls.at(-1)).toEqual({ stage: "grid", arms: ["best", "candidate"], tasks: 12 });
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", outcome: "noise_floor", models: [{ none_reused: true }] });
  });
});

describe("decoupled per-session allowance, per-model caps, and allowance_stop separation", () => {
  test("a high per-session allowance ($12 on 14 tasks) runs under a $100 try cap with step leases bounded to min(worstSessions, tryCapRemaining)", async () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "t" + (i + 1));
    const leasesSeen: { label: string; reserved: number }[] = [];
    const s = await opened({
      cap: 400,
      config: {
        runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(300 + i, 64)) },
        per_try_cap_usd: 100,
        session_allowance_usd: 12,
        smoke_session_usd: 3.5,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        labels: [],
        cost: 3_000_000,
        onRun: (req) => {
          leasesSeen.push({ label: basename(req.dir), reserved: req.lease.reserved_micros });
        },
      },
    });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, s.deps)).toBe(0);
    // Try 0 per-arm seeding: smoke ($24) + three per-arm grids each capped at $100 (instead of 14 * $12 = $168).
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 24_000_000 },
      { label: "grid-claude-none", reserved: 100_000_000 },
      { label: "grid-claude-best", reserved: 100_000_000 },
      { label: "grid-claude-candidate", reserved: 100_000_000 },
    ]);

    // Try 1 steady state: smoke leases $12 and spends $3; grid leases min(14 * $12 = $168, $100 - $3 = $97) = $97!
    leasesSeen.length = 0;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 12_000_000 },
      { label: "grid-claude", reserved: 97_000_000 },
    ]);
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", try: 1, outcome: "keep", best_after: GOOD });

    // Leaving less than one review-units grid round after smoke triggers CAP_STOP before admitting an unusable grid lease.
    const exhausted = await opened({
      cap: 100,
      config: { per_try_cap_usd: 50, session_allowance_usd: 10, smoke_session_usd: 0.5 },
      fake: { calls: [], labels: [], cost: 15_000_000 },
    });
    expect(await runTry(exhausted.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, exhausted.deps)).toBe(10);
    expect(exhausted.fake.labels).toEqual(["smoke-claude"]);
    expect(exhausted.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP", stage: "grid-claude" });
  });

  test("multi-model R54 loop enforces $100/model per host inside a $200 try cap", async () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "t" + (i + 1));
    const leasesSeen: { label: string; reserved: number }[] = [];
    const models = [{ id: "claude-opus-5-5", host: "claude" as const }, { id: "gpt-6.2-sol", host: "codex" as const }];
    const s = await opened({
      cap: 600,
      config: {
        models,
        runner: { ...loopConfig().runner, units: tasks, codex_arms: "/codex-arms.json" } as LoopConfig["runner"],
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(400 + i, 64)) },
        per_try_cap_usd: 200,
        session_allowance_usd: 10,
        smoke_session_usd: 3.5,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        labels: [],
        cost: 2_000_000,
        onRun: (req) => {
          leasesSeen.push({ label: basename(req.dir), reserved: req.lease.reserved_micros });
        },
      },
    });
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, s.deps)).toBe(0);
    // Each host gets $100/model cap share; 14 * $10 = $140 clamps to $100 per host step!
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 20_000_000 },
      { label: "smoke-codex", reserved: 20_000_000 },
      { label: "grid-claude-none", reserved: 100_000_000 },
      { label: "grid-codex-none", reserved: 100_000_000 },
      { label: "grid-claude-best", reserved: 100_000_000 },
      { label: "grid-codex-best", reserved: 100_000_000 },
      { label: "grid-claude-candidate", reserved: 100_000_000 },
      { label: "grid-codex-candidate", reserved: 100_000_000 },
    ]);

    // Try 1: each host's smoke spends $2, so each host's grid leases min(14 * $10 = $140, $100 - $2 = $98) = $98.
    leasesSeen.length = 0;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(leasesSeen).toEqual([
      { label: "smoke-claude", reserved: 10_000_000 },
      { label: "smoke-codex", reserved: 10_000_000 },
      { label: "grid-claude", reserved: 98_000_000 },
      { label: "grid-codex", reserved: 98_000_000 },
    ]);

    // Same-host 2-model loop with per_try_cap_usd = $200 splits into separate <=$100 per-model buckets so neither model can spend past $100.
    const sameHostModels: LoopConfig["models"] = [
      { id: "claude-opus-5-5", host: "claude" },
      { id: "claude-fable-5-2", host: "claude" },
    ];
    const sameHostLeases: Array<{ label: string; reserved: number }> = [];
    const sh = await opened({
      config: {
        models: sameHostModels,
        per_try_cap_usd: 200,
        session_allowance_usd: 10,
        smoke_session_usd: 3,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        onRun: (req) => {
          sameHostLeases.push({ label: req.dir.split("/").at(-1)!, reserved: req.lease.reserved_micros });
        },
        cost: 2_000_000,
      },
    });
    expect(await runTry(sh.loop, { skill_sha: BASE, plan: "how noisy is one try|sets the noise floor|keep if delta > noise" }, sh.deps)).toBe(0);
    for (const l of sameHostLeases) expect(l.reserved).toBeLessThanOrEqual(100_000_000);
    expect(sameHostLeases.map((l) => l.label)).toEqual([
      "smoke-claude-claude-opus-5-5",
      "smoke-claude-claude-fable-5-2",
      "grid-claude-claude-opus-5-5-none",
      "grid-claude-claude-fable-5-2-none",
      "grid-claude-claude-opus-5-5-best",
      "grid-claude-claude-fable-5-2-best",
      "grid-claude-claude-opus-5-5-candidate",
      "grid-claude-claude-fable-5-2-candidate",
    ]);

    // Unsafe model IDs containing path traversal segments are sanitized to safe single-component directory labels inside tryDir.
    const unsafeLeases: string[] = [];
    const unsafe = await opened({
      config: {
        models: [
          { id: "../escape", host: "claude" },
          { id: "claude-opus-5-5", host: "claude" },
        ],
        per_try_cap_usd: 200,
        session_allowance_usd: 10,
        smoke_session_usd: 3,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        onRun: (req) => {
          unsafeLeases.push(req.dir);
        },
        cost: 1_000_000,
      },
    });
    expect(await runTry(unsafe.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, unsafe.deps)).toBe(0);
    for (const d of unsafeLeases) {
      expect(d).toContain(loopPaths(unsafe.loop).tries);
      expect(d).not.toContain("..");
    }

    // Per-arm seeding bounds each grid step lease by remaining ledger item balance:
    // 14 tasks ($12 allowance, $3.50 expected, $100 step cap) on a $190 item spends $7 smoke + $49 none + $49 best = $105,
    // leaving $85 on the item; candidate arm clamps its lease from $100 to $85 and succeeds instead of CAP_STOPping.
    const tasks14 = Array.from({ length: 14 }, (_, i) => "u" + (i + 1));
    const boundedLeases: Array<{ label: string; reserved: number }> = [];
    const bounded = await opened({
      cap: 190,
      config: {
        dev_slice: { tasks: tasks14, task_digests: tasks14.map((_, i) => hex(400 + i, 64)) },
        runner: { ...loopConfig().runner, units: tasks14 } as LoopConfig["runner"],
        session_allowance_usd: 12,
        smoke_session_usd: 3.5,
        per_try_cap_usd: 100,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        cost: 3_500_000,
        onRun: (req) => {
          boundedLeases.push({ label: basename(req.dir), reserved: req.lease.reserved_micros });
        },
      },
    });
    expect(await runTry(bounded.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, bounded.deps)).toBe(0);
    expect(boundedLeases).toEqual([
      { label: "smoke-claude", reserved: 24_000_000 },
      { label: "grid-claude-none", reserved: 100_000_000 },
      { label: "grid-claude-best", reserved: 100_000_000 },
      { label: "grid-claude-candidate", reserved: 85_000_000 },
    ]);

    // Contrast: when remaining item balance drops below a single full-allowance round ($12), the step stops cleanly with CAP_STOP before admitting a lease.
    const exhaustedLeases: string[] = [];
    const exhausted = await opened({
      cap: 190,
      config: {
        dev_slice: { tasks: tasks14, task_digests: tasks14.map((_, i) => hex(450 + i, 64)) },
        runner: { ...loopConfig().runner, units: tasks14 } as LoopConfig["runner"],
        session_allowance_usd: 12,
        smoke_session_usd: 3.5,
        per_try_cap_usd: 100,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        cost: 6_200_000,
        onRun: (req) => {
          exhaustedLeases.push(basename(req.dir));
        },
      },
    });
    // Smoke spends $12.40, none spends $86.80, best spends $86.80 -> $186 spent, leaving $4 < $12 minimum round for candidate.
    expect(await runTry(exhausted.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, exhausted.deps)).toBe(10);
    expect(exhaustedLeases).toEqual(["smoke-claude", "grid-claude-none", "grid-claude-best"]);
    expect(exhausted.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP" });
  });

  test("single-session allowance_stop records failure without triggering CAP_STOP or E_LOOP_CAPPED, while genuine cap_stop still locks the loop", async () => {
    const s = await afterTryZero({ fake: { calls: [], failArm: { role: "candidate", failure: "allowance_stop", tasks: 1 } } });
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    const try1 = s.rows().at(-1)!;
    expect(try1).toMatchObject({
      kind: "result",
      try: 1,
      outcome: "inconclusive",
      best_after: BASE,
      models: [{ failures: { candidate: { allowance_stop: 1 } } }],
    });
    // Loop is NOT locked by E_LOOP_CAPPED: try 2 runs cleanly without an override.
    s.fake.failArm = undefined;
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    expect(s.rows().at(-1)).toMatchObject({ kind: "result", try: 2, outcome: "keep", best_after: GOOD });

    // Contrast: genuine cap_stop still exits 10 and locks the loop with E_LOOP_CAPPED.
    s.fake.capStop = "session";
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(10);
    expect(s.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP" });
    s.fake.capStop = undefined;
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toStartWith("E_LOOP_CAPPED");
  });

  test("comparison.dropped in attempts.jsonl scrubs raw task IDs and sealed paths into opaque digest tokens with dropped_count", async () => {
    const sealedTasks = Array.from({ length: 12 }, (_, i) => "/sealed/custody/private-repo#" + (700 + i) + "@deadbeef" + String(i).padStart(4, "0"));
    const taskDigests = sealedTasks.map((t) => createHash("sha256").update("sealed-body:" + t).digest("hex"));
    const s = await afterTryZero({
      config: {
        dev_slice: { tasks: sealedTasks, task_digests: taskDigests },
        models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "claude-fable-5-2", host: "claude" }],
        session_allowance_usd: 1,
        smoke_session_usd: 0.5,
        decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "joint" },
      },
    });
    s.fake.timeoutCandidate = { model: "claude-fable-5-2", tasks: 2 };
    expect(await runTry(s.loop, { skill_sha: GOOD, plan: PLAN }, s.deps)).toBe(0);
    const logText = readFileSync(loopPaths(s.loop).log, "utf8");
    for (const task of sealedTasks) {
      expect(logText).not.toContain(task);
      expect(logText).not.toContain("private-repo#");
      expect(logText).not.toContain("/sealed/custody");
    }
    const row = s.rows().at(-1)!;
    const fableModel = (row.models as { model: string; comparison: { dropped: string[]; dropped_count: number } }[]).find(
      (m) => m.model === "claude-fable-5-2",
    )!;
    expect(fableModel.comparison.dropped).toEqual([
      opaqueTaskToken(sealedTasks[0]!),
      opaqueTaskToken(sealedTasks[1]!),
    ]);
    expect(fableModel.comparison.dropped_count).toBe(2);
    const joint = (row.joint as { comparison: { dropped: string[]; dropped_count: number } }).comparison;
    expect(joint.dropped).toEqual([
      "claude-fable-5-2 " + opaqueTaskToken(sealedTasks[0]!),
      "claude-fable-5-2 " + opaqueTaskToken(sealedTasks[1]!),
    ]);
    expect(joint.dropped_count).toBe(2);

    // Incomplete attempt logs (unplanned smoke on task 0, missing grid cell, and cap_stop) also scrub raw sealed task IDs.
    s.fake.timeoutCandidate = undefined;
    const smokeErr = await opened({
      config: {
        dev_slice: { tasks: sealedTasks, task_digests: taskDigests },
        models: [{ id: "claude-opus-5-5", host: "claude" }],
        session_allowance_usd: 1,
        smoke_session_usd: 0.5,
      },
      fake: {
        calls: [],
        onRun: () => {},
      },
    });
    const origRunner = smokeErr.deps.runner!;
    smokeErr.deps.runner = (c) => {
      const inner = origRunner(c);
      return {
        ...inner,
        async run(req) {
          const out = await inner.run(req);
          if (req.tasks.length === 1 && out[0]) {
            // Unplanned trial 2 on st.tasks[0]: smokeCellProblems must report opaque token, never raw sealed path.
            return [...out, { ...out[0], trial: 2 }];
          }
          return out;
        },
      };
    };
    expect(await runTry(smokeErr.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, smokeErr.deps)).toBe(2);
    const smokeLog = readFileSync(loopPaths(smokeErr.loop).log, "utf8");
    expect(smokeLog).not.toContain("/sealed/custody");
    expect(smokeLog).not.toContain("private-repo#");
    expect(smokeErr.err.join("\n")).not.toContain("/sealed/custody");
    expect(smokeLog).toContain(opaqueTaskToken(sealedTasks[0]!));

    s.fake.dropGrid = true;
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(2);
    s.fake.dropGrid = false;
    s.fake.capStop = "session";
    expect(await runTry(s.loop, { skill_sha: BAD, plan: PLAN }, s.deps)).toBe(10);
    const fullLog = readFileSync(loopPaths(s.loop).log, "utf8");
    for (const task of sealedTasks) {
      expect(fullLog).not.toContain(task);
      expect(fullLog).not.toContain("private-repo#");
      expect(fullLog).not.toContain("/sealed/custody");
    }
    const incompleteRows = s.rows().filter((r) => r.kind === "incomplete");
    expect(incompleteRows).toHaveLength(2);
    expect(String(incompleteRows[0]!.message)).toContain("task:");
    expect(String(incompleteRows[1]!.message)).toContain("task:");

    // openLoop also enforces the per-arm seeding admission floor ($103.60) against the ledger line item balance.
    const floorTasks = Array.from({ length: 14 }, (_, i) => "u" + (i + 1));
    const floorCfg = loopConfig({
      loop_id: "per-arm-ledger-floor",
      ledger: { item: "item-per-arm-ledger-floor" },
      dev_slice: { tasks: floorTasks, task_digests: floorTasks.map((_, i) => hex(600 + i, 64)) },
      runner: { ...loopConfig().runner, units: floorTasks } as LoopConfig["runner"],
      per_try_cap_usd: 45,
      session_allowance_usd: 9,
      smoke_session_usd: 2.2,
      baseline_seeding: "per-arm",
    });
    const floorDir = mkdtempSync(join(tmpdir(), "workbench-floor-"));
    dirs.push(floorDir);
    const floorRec = join(floorDir, "record");
    recordApproval(floorRec, { action: "init", item: floorCfg.ledger.item, cap_micros: 96_800_000, quotes: [floorCfg.approval], admission: "warn" });
    const floorPath = join(floorDir, "loop.json");
    writeFileSync(floorPath, JSON.stringify(floorCfg));
    const floorErr: string[] = [];
    const floorDeps: LoopDeps = {
      root: floorDir,
      record: floorRec,
      ledger: join(floorDir, "ledger.sqlite"),
      local: () => null,
      runner: () => fakeRunner({ calls: [] }),
      out: () => {},
      err: (line) => floorErr.push(line),
    };
    expect(openLoop(floorPath, join(floorDir, "loops"), floorDeps)).toBe(10);
    expect(floorErr.at(-1)).toContain("CAP_STOP");
    expect(floorErr.at(-1)).toContain("$103.60");
    // Raising the item cap to $103.60 admits openLoop cleanly.
    const floorRecOk = join(floorDir, "record-ok");
    recordApproval(floorRecOk, { action: "init", item: floorCfg.ledger.item, cap_micros: 103_600_000, quotes: [floorCfg.approval], admission: "warn" });
    expect(openLoop(floorPath, join(floorDir, "loops-ok"), { ...floorDeps, record: floorRecOk })).toBe(0);

    // Alignment test (ops.ts:860): when rawStepWorst ($24) <= stepBudget ($25) on per-arm seeding,
    // a $25 ledger item admits (floor $20.50) and completes Try 0 by clamping later arm leases to itemLeft;
    // contrast: an item below the $20.50 floor refuses before spending, and an overrun below the $7.50 step floor CAP_STOPs.
    const alignTasks = Array.from({ length: 12 }, (_, i) => "a" + (i + 1));
    const alignLeases: number[] = [];
    const alignOk = await opened({
      cap: 25,
      config: {
        dev_slice: { tasks: alignTasks, task_digests: alignTasks.map((_, i) => hex(700 + i, 64)) },
        runner: { ...loopConfig().runner, units: alignTasks } as LoopConfig["runner"],
        per_try_cap_usd: 25,
        session_allowance_usd: 2,
        smoke_session_usd: 0.5,
        baseline_seeding: "per-arm",
      },
      fake: {
        calls: [],
        cost: 500_000,
        onRun: (req) => alignLeases.push(req.lease.reserved_micros),
      },
    });
    expect(await runTry(alignOk.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, alignOk.deps)).toBe(0);
    // Smoke ($4 -> spends $1), none ($24 -> spends $6, $18 left), best clamps $24 -> $18 (spends $6, $12 left), candidate clamps $24 -> $12.
    expect(alignLeases).toEqual([4_000_000, 24_000_000, 18_000_000, 12_000_000]);

    const alignOverrun = await opened({
      cap: 25,
      config: {
        dev_slice: { tasks: alignTasks, task_digests: alignTasks.map((_, i) => hex(750 + i, 64)) },
        runner: { ...loopConfig().runner, units: alignTasks } as LoopConfig["runner"],
        per_try_cap_usd: 25,
        session_allowance_usd: 2,
        smoke_session_usd: 0.5,
        baseline_seeding: "per-arm",
      },
      fake: { calls: [], cost: 1_500_000 },
    });
    // Smoke spends $3 + none spends $18 = $21 -> $4 left < $7.50 step floor -> CAP_STOP before admitting grid-claude-best.
    expect(await runTry(alignOverrun.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, alignOverrun.deps)).toBe(10);
    expect(alignOverrun.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "CAP_STOP", stage: "grid-claude-best" });

    // L1 per-arm seeding admission floor includes final-round allowance headroom (not just expected spend).
    const l1Tasks = Array.from({ length: 14 }, (_, i) => "l1-" + (i + 1));
    const l1Cfg = loopConfig({
      dev_slice: { tasks: l1Tasks, task_digests: l1Tasks.map((_, i) => hex(800 + i, 64)) },
      runner: {
        kind: "l1",
        task_set: "x",
        timeout_s: 3600,
        evals_sha: "2".repeat(40),
        prepare_argv: ["p"],
        table_config: "l1/table.json",
        arm_map: { candidate: "a", best: "b", none: "none" },
        vm_usd_per_hour: 1,
        vm_reserve_hours: 1,
      },
      exposure: { kind: "harness", min_rate: 0.5 },
      per_try_cap_usd: 80,
      session_allowance_usd: 9,
      smoke_session_usd: 2.2,
      baseline_seeding: "per-arm",
      try_hours: 1,
    });
    // Overhead = $2/step (try_hours=1 + vm_reserve_hours=1 at $1/h); smoke expected = $4.40+$2=$6.40;
    // 2 prior grids = 2*($30.80+$2) = $65.60; final grid headroom = 13*$2.20+$9+$2 = $39.60 -> peak = $111.60.
    expect(perArmSeedingAdmissionFloorMicros(l1Cfg)).toBe(111_600_000);

    // Direct helper check: unknown tasks, malformed digest values, and prefix-overlapping model IDs fail closed,
    // and deriving from raw task IDs directly avoids index-order mismatches with independently sorted digest arrays.
    const raw = {
      n_tasks: 10,
      dropped: [
        "claude-opus-5-5-fast /sealed/alpha",
        "claude-opus-5-5 /sealed/beta",
        "unrecognized-prefix /sealed/gamma",
      ],
      mean_best: 0.5,
      mean_candidate: 0.6,
      delta: 0.1,
      ci95: [-0.1, 0.3] as [number, number],
      sd_diff: 0.2,
    };
    const scrubbed = sanitizeComparisonForLog(raw, {
      joint: true,
      devSliceDigest: "a".repeat(64),
      taskDigests: new Map([["/sealed/alpha", "not-a-hex-digest"]]),
      modelIds: ["claude-opus-5-5", "claude-opus-5-5-fast"],
    });
    expect(scrubbed.dropped_count).toBe(3);
    expect(scrubbed.dropped[0]).toBe("claude-opus-5-5-fast " + opaqueTaskToken("/sealed/alpha"));
    expect(scrubbed.dropped[1]).toBe("claude-opus-5-5 " + opaqueTaskToken("/sealed/beta"));
    expect(scrubbed.dropped[2]).toBe(opaqueTaskToken("unrecognized-prefix /sealed/gamma"));
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain("/sealed/");
    expect(serialized).not.toContain("not-a-hex-digest");
    expect(serialized).not.toContain("unrecognized-prefix");
  });

  test("scrubStopTasks scrubs path- and slug-embedded task IDs without corrupting superstrings", async () => {
    const tasks = ["a1", "a10", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11", "u12"];
    const s = await opened({
      config: {
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(900 + i, 64)) },
        runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
      },
    });
    const origRunner = s.deps.runner!;
    s.deps.runner = (c) => {
      const inner = origRunner(c);
      return {
        ...inner,
        async run() {
          throw new Error("failed reading sessions/claude__candidate__a1__t1/unit.json and /work/a10/a1/log with token a100");
        },
      };
    };
    expect(await runTry(s.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, s.deps)).toBe(2);
    const msg = String(s.rows().at(-1)!.message);
    expect(msg).toContain("__" + opaqueTaskToken("a1") + "__");
    expect(msg).toContain("/" + opaqueTaskToken("a10") + "/" + opaqueTaskToken("a1") + "/");
    // Superstring a100 must NOT be corrupted by scrubbing a1 or a10.
    expect(msg).toContain("token a100");
  });

  test("custom prepare_argv L1 loop binds runTry preflight to prepared run/proxy.json before launch.sh (both directions)", async () => {
    const l1 = {
      kind: "l1" as const,
      task_set: "x",
      timeout_s: 3600,
      evals_sha: hex(2),
      prepare_argv: ["bun", "custom-prepare.ts"],
      table_config: "l1/table.json",
      arm_map: { candidate: "a", best: "b", none: "none" },
      vm_usd_per_hour: 0.5,
      vm_reserve_hours: 2,
    };
    const customProxy = {
      routes: { openrouter: { base_url: "https://openrouter.ai/api", key_env: "OPENROUTER_API_KEY", auth: "bearer" } },
      models: { "claude-opus-5-5": { route: "openrouter", upstream_model: "anthropic/claude-opus-5-5" } },
    };

    // Direction 1 (fail closed): pre-try default Anthropic probe passes, but custom prepare_argv writes OpenRouter run/proxy.json
    // whose live probe returns 401 -> runTry exits 2 with E_PROVIDER_PREFLIGHT and launch.sh NEVER runs.
    const sFail = await opened({ config: { runner: l1, exposure: { kind: "harness", min_rate: 0.5 } } });
    mkdirSync(join(sFail.dir, "l1"), { recursive: true });
    writeFileSync(join(sFail.dir, "l1", "table.json"), JSON.stringify({ jobs: [{ dir: "{run}/pulled/jobs" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"] }));
    let failLaunches = 0;
    sFail.deps.preflightFetch = async (url, init) => {
      if (String(url).includes("openrouter.ai")) return new Response('{"error":"unauthorized"}', { status: 401 });
      return mockOkPreflightFetch(url, init);
    };
    sFail.deps.runner = (c) => l1Runner(c as never, {
      root: sFail.dir,
      portTaken: () => false,
      checkout: () => ({ head: hex(2), dirty: false }),
      exec: async (argv, o) => {
        if (argv[1] === "custom-prepare.ts") {
          const reqObj = JSON.parse(readFileSync(o.env.WORKBENCH_REQUEST!, "utf8")) as { run: string };
          mkdirSync(reqObj.run, { recursive: true });
          writeFileSync(join(reqObj.run, "proxy.json"), JSON.stringify(customProxy));
          return 0;
        }
        if (argv.some((a) => a.endsWith("launch.sh"))) failLaunches++;
        return 0;
      },
    });
    expect(await runTry(sFail.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, sFail.deps)).toBe(2);
    expect(failLaunches).toBe(0);
    expect(sFail.err.at(-1)).toMatch(/^E_PROVIDER_PREFLIGHT /);
    expect(sFail.rows().at(-1)).toMatchObject({ kind: "incomplete", code: "E_PROVIDER_PREFLIGHT" });

    // Direction 2 (pass): when OpenRouter probe succeeds for prepared run/proxy.json, launch.sh runs cleanly.
    const sOk = await opened({ config: { runner: l1, exposure: { kind: "harness", min_rate: 0.5 } } });
    mkdirSync(join(sOk.dir, "l1"), { recursive: true });
    writeFileSync(join(sOk.dir, "l1", "table.json"), JSON.stringify({ jobs: [{ dir: "{run}/pulled/jobs" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"] }));
    let okLaunches = 0;
    const probedUrls: string[] = [];
    sOk.deps.preflightFetch = async (url, init) => {
      probedUrls.push(String(url));
      return mockOkPreflightFetch(url, init);
    };
    sOk.deps.runner = (c) => l1Runner(c as never, {
      root: sOk.dir,
      portTaken: () => false,
      checkout: () => ({ head: hex(2), dirty: false }),
      exec: async (argv, o) => {
        if (argv[1] === "custom-prepare.ts") {
          const reqObj = JSON.parse(readFileSync(o.env.WORKBENCH_REQUEST!, "utf8")) as { run: string };
          mkdirSync(reqObj.run, { recursive: true });
          writeFileSync(join(reqObj.run, "proxy.json"), JSON.stringify(customProxy));
          return 0;
        }
        if (argv.some((a) => a.endsWith("launch.sh"))) {
          okLaunches++;
          return 1; // stop after proving launch.sh was reached
        }
        return 0;
      },
    });
    await runTry(sOk.loop, { skill_sha: BASE, plan: "noise|floor|keep if delta > noise" }, sOk.deps);
    expect(okLaunches).toBe(1);
    expect(probedUrls.some((u) => u.includes("openrouter.ai"))).toBe(true);
  });
});

