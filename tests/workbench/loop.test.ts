// Keyless tests for the workbench's loop checks, plan lines, statistics and hash-chained attempt log.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { archiveRun, archiveVerify } from "../../src/workbench/archive.ts";
import type { ArmSession } from "../../src/workbench/arms.ts";
import { appendLog, lockLoop, LockError, readLog } from "../../src/workbench/log.ts";
import { checkLoop, l1VmMicros, type L1RunnerConfig, type LoopConfig } from "../../src/workbench/loop.ts";
import { parsePlan, parseStopRule } from "../../src/workbench/plan.ts";
import { combine, compare, compareJoint, graduationSize, outcomeOf, pooledSdUpper, type Comparison } from "../../src/workbench/stats.ts";
import { requiredTasks } from "../../src/runner/stats/sizing.ts";
import { hex, loopConfig } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "workbench-"));
  dirs.push(d);
  return d;
};

const codes = (c: LoopConfig) => checkLoop(c).problems.map((p) => p.code);

describe("compare open's checks", () => {
  test("a good loop freezes its slices' digests, the per-try MDD, the smoke inside the try cap and the keep rule", () => {
    const { problems, frozen } = checkLoop(loopConfig());
    expect(problems).toEqual([]);
    expect(frozen).toMatchObject({ min_effect: 0.3, keep: "per-model", design: { alpha: 0.025, power: 0.8 } });
    expect(frozen!.mdd).toBeCloseTo(0.2425, 3);
    expect(frozen!.smoke_micros).toBe(2 * 2_000_000);
    expect(frozen!.smoke_expected_micros).toBe(2 * 1_000_000);
    expect(frozen!.try_worst_micros).toBe(2 * 2_000_000 + 36 * 2_000_000);
  });

  test("a loop with no none arm is refused (R44)", () => {
    expect(codes(loopConfig({ arms: ["candidate", "best"] }))).toContain("E_LOOP_NO_NONE_ARM");
  });

  test("a loop with no exposure detector, or one with no procedure pattern or a bad pattern, is refused", () => {
    expect(codes(loopConfig({ exposure: null }))).toEqual(["E_LOOP_NO_EXPOSURE"]);
    expect(codes(loopConfig({ exposure: { kind: "opened", procedure_pattern: "", min_rate: 0.5 } }))).toEqual(["E_LOOP_NO_EXPOSURE"]);
    expect(codes(loopConfig({ exposure: { kind: "transcript-regex", open_pattern: "(", procedure_pattern: "x", min_rate: 0.5 } }))).toEqual(["E_LOOP_NO_EXPOSURE"]);
    expect(codes(loopConfig({ exposure: { kind: "harness", min_rate: 0.5 } }))).toEqual(["E_LOOP_NO_EXPOSURE"]);
    const l1: LoopConfig["runner"] = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: "2".repeat(40), prepare_argv: ["p"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    expect(codes(loopConfig({ runner: l1 }))).toEqual(["E_LOOP_NO_EXPOSURE"]);
    expect(codes(loopConfig({ runner: l1, exposure: { kind: "harness", min_rate: 0.5 } }))).toEqual([]);
  });

  test("dev and held-out slices that share a task digest are refused", () => {
    const c = loopConfig();
    c.heldout_slice.task_digests[3] = c.dev_slice.task_digests[5]!;
    expect(codes(c)).toEqual(["E_LOOP_SLICE_OVERLAP"]);
  });

  test("a try cap over $100/model, a try over a day, an over-cap smoke, or expected spend over the cap is refused; high per-session allowance is decoupled", () => {
    expect(codes(loopConfig({ per_try_cap_usd: 150 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ try_hours: 25 }))).toEqual(["E_LOOP_TRY_CAP"]);
    // Decoupled session_allowance_usd: $3/session on 38 sessions ($114 naive sum) fits inside $100 try cap when expected spend ($38) and smoke ($6) fit.
    const decoupled = checkLoop(loopConfig({ session_allowance_usd: 3, smoke_session_usd: 1 }));
    expect(decoupled.problems).toEqual([]);
    expect(decoupled.frozen!.try_worst_micros).toBe(100_000_000);
    // Expected spend over cap (38 * $3 = $114 > $100), smoke over cap (2 * $60 = $120 > $100),
    // and combined review-units 3-arm round over cap (3 * $40 = $120 > $100) are still refused.
    expect(codes(loopConfig({ session_allowance_usd: 4, smoke_session_usd: 3 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ session_allowance_usd: 60, smoke_session_usd: 1 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ session_allowance_usd: 40, smoke_session_usd: 1 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ smoke_session_usd: 2.5 }))).toEqual(["E_LOOP_TRY_CAP"]);
    // Multi-model R54 loops scale the hard try cap to $100/model ($200 for 2 models), refusing $201.
    const twoModels = [{ id: "claude-opus-5-5", host: "claude" as const }, { id: "gpt-6.2-sol", host: "codex" as const }];
    const r54 = loopConfig({
      models: twoModels,
      per_try_cap_usd: 200,
      session_allowance_usd: 10,
      smoke_session_usd: 3.5,
      baseline_seeding: "per-arm",
      runner: { ...loopConfig().runner, codex_arms: "/codex-arms.json" } as LoopConfig["runner"],
    });
    expect(codes(r54)).toEqual([]);
    expect(checkLoop(r54).frozen!.try_worst_micros).toBe(200_000_000);
    expect(codes({ ...r54, per_try_cap_usd: 201 })).toEqual(["E_LOOP_TRY_CAP"]);
    // Review-units final-round headroom refusal: 14 tasks per-arm at $6 expected + $30 allowance needs 13*$6 + $30 = $108 > $100.
    expect(codes(loopConfig({
      baseline_seeding: "per-arm",
      dev_slice: { tasks: Array.from({ length: 14 }, (_, i) => "u" + (i + 1)), task_digests: Array.from({ length: 14 }, (_, i) => hex(300 + i)) },
      session_allowance_usd: 30,
      smoke_session_usd: 6,
      per_try_cap_usd: 100,
    }))).toEqual(["E_LOOP_TRY_CAP"]);
    // Same-host 2-model combined review-units loop executes rounds per model (width = 3 arms = $45, not 2*3 = $90):
    // at $15 allowance, $1 expected, $85 combined cap, smoke is $60, min round is $45, and final-round headroom is $58 <= $85.
    const sameHostTwo: LoopConfig["models"] = [
      { id: "claude-opus-5-5", host: "claude" },
      { id: "claude-fable-5-2", host: "claude" },
    ];
    const tasks2 = Array.from({ length: 2 }, (_, i) => "u" + (i + 1));
    expect(codes(loopConfig({
      models: sameHostTwo,
      dev_slice: { tasks: tasks2, task_digests: tasks2.map((_, i) => hex(350 + i)) },
      session_allowance_usd: 15,
      smoke_session_usd: 1,
      per_try_cap_usd: 85,
      decision: { min_effect: 1, sd_conservative: 0.3, keep: "per-model" },
    }))).toEqual([]);
    // Contrast: raising expected spend to $4 pushes final-round headroom to (4 + 9)*$4 + 3*$15 = $97 > $85, still refused.
    expect(codes(loopConfig({
      models: sameHostTwo,
      dev_slice: { tasks: tasks2, task_digests: tasks2.map((_, i) => hex(350 + i)) },
      session_allowance_usd: 15,
      smoke_session_usd: 4,
      per_try_cap_usd: 85,
      decision: { min_effect: 1, sd_conservative: 0.3, keep: "per-model" },
    }))).toEqual(["E_LOOP_TRY_CAP"]);
  });

  test("a loop whose per-try MDD is above the decision effect is refused", () => {
    expect(codes(loopConfig({ decision: { min_effect: 0.2, sd_conservative: 0.3, keep: "joint" } }))).toEqual(["E_LOOP_MDD"]);
  });

  test("a loop with fewer than two dev tasks, a short base sha or no approval words is a config refusal", () => {
    expect(codes(loopConfig({ dev_slice: { tasks: ["t1"], task_digests: [hex(9)] } }))).toContain("E_LOOP_CONFIG");
    expect(codes(loopConfig({ skill: { name: "review", repo: "garrytan/gstack", path: "x", base_sha: "abc" } }))).toContain("E_LOOP_CONFIG");
    expect(codes(loopConfig({ approval: { words: "", by: "", source: "" } }))).toContain("E_LOOP_CONFIG");
  });
});

describe("the first /review loop's template", () => {
  const template = JSON.parse(readFileSync(join(import.meta.dir, "../../src/workbench/templates/review-units.loop.json"), "utf8")) as LoopConfig;
  test("as shipped it is refused until its FILL values are replaced and sizes Opus 5.5 allowance >= $9", () => {
    expect(JSON.stringify(template)).toContain("FILL");
    expect(new Set(codes(template))).toEqual(new Set(["E_LOOP_CONFIG"]));
    expect(template.session_allowance_usd).toBeGreaterThanOrEqual(9);
  });

  test("with its FILL values replaced and 16 dev units it opens inside the $100 try cap", () => {
    const tasks = Array.from({ length: 16 }, (_, i) => "garrytan/gstack#" + (100 + i));
    const filled: LoopConfig = {
      ...template,
      skill: { ...template.skill, base_sha: hex(1, 40) },
      runner: { ...template.runner, suite: "dev-suite", units: tasks, sources: ["garrytan/gstack=/src/gstack"], evals_sha: hex(2, 40) } as LoopConfig["runner"],
      dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(10 + i)) },
      heldout_slice: { tasks: 60, task_digests: Array.from({ length: 60 }, (_, i) => hex(900 + i)) },
      grader: { kind: "command", id: "review-defects", argv: ["bun", "score.ts"], sha256: hex(3) },
      exposure: { kind: "opened", procedure_pattern: "specialist", min_rate: 0.5 },
      approval: { words: "open the loop", by: "Captain", source: "test" },
    };
    const { problems, frozen } = checkLoop(filled);
    expect(problems).toEqual([]);
    expect(frozen!.try_worst_micros).toBe(100_000_000);
    expect(frozen!.mdd).toBeLessThan(0.25);
  });

  test("with Opus 5.5 and Gemini 4 Neon both on host claude it opens cleanly inside the $200 ($100/model) cap", () => {
    const tasks = Array.from({ length: 16 }, (_, i) => "garrytan/gstack#" + (100 + i));
    const filled: LoopConfig = {
      ...template,
      models: [
        { id: "claude-opus-5-5", host: "claude" },
        { id: "google/gemini-4-neon", host: "claude" },
      ],
      per_try_cap_usd: 200,
      skill: { ...template.skill, base_sha: hex(1, 40) },
      runner: { ...template.runner, suite: "dev-suite", units: tasks, sources: ["garrytan/gstack=/src/gstack"], evals_sha: hex(2, 40) } as LoopConfig["runner"],
      dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(10 + i)) },
      heldout_slice: { tasks: 60, task_digests: Array.from({ length: 60 }, (_, i) => hex(900 + i)) },
      grader: { kind: "command", id: "review-defects", argv: ["bun", "score.ts"], sha256: hex(3) },
      exposure: { kind: "opened", procedure_pattern: "specialist", min_rate: 0.5 },
      approval: { words: "open the loop", by: "Captain", source: "test" },
    };
    const { problems, frozen } = checkLoop(filled);
    expect(problems).toEqual([]);
    expect(frozen!.try_worst_micros).toBe(200_000_000);
    expect(frozen!.mdd).toBeLessThan(0.25);
  });
});

describe("the frozen lane list", () => {
  test("it names 15 distinct lane folders that exist", () => {
    const lanes = readFileSync(join(import.meta.dir, "../../scripts/frozen-lanes.txt"), "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    expect(lanes).toHaveLength(15);
    expect(new Set(lanes).size).toBe(15);
    for (const lane of lanes) expect(existsSync(join(import.meta.dir, "../../lanes", lane))).toBe(true);
  });
});

describe("plan lines and the numeric stop rule", () => {
  test("the three numeric rules parse, with or without keep if", () => {
    expect(parseStopRule("keep if ci_low > 0")).toEqual({ kind: "ci_low_above_zero" });
    expect(parseStopRule("delta > noise")).toEqual({ kind: "delta_above_noise" });
    expect(parseStopRule("Keep if delta > 0.15")).toEqual({ kind: "delta_above", threshold: 0.15 });
  });

  test("free-text keep rules are refused", () => {
    for (const text of ["keep if it looks better", "keep if delta > 0", "keep if ci_low > 0.1", "delta >= noise", "keep if delta is positive", ""]) expect(parseStopRule(text)).toBeNull();
    expect(parsePlan("does it help|ship it|keep if it looks good")).toMatchObject({ ok: false });
    expect(parsePlan("only two|parts")).toMatchObject({ ok: false });
  });

  test("a plan is hashed over its three parts", () => {
    const a = parsePlan("q|d|keep if ci_low > 0");
    const b = parsePlan("q|d2|keep if ci_low > 0");
    expect(a.ok && b.ok && a.plan.sha256 !== b.plan.sha256).toBe(true);
  });
});

const cmp = (delta: number, ci: [number, number] | null): Comparison => ({ n_tasks: 10, dropped: [], mean_best: 0.5, mean_candidate: 0.5 + delta, delta, ci95: ci, sd_diff: 0.2 });

describe("outcomes and graduation sizing", () => {
  test("keep follows the numeric rule; a clearly worse candidate reverts; low exposure is not_exposed, never revert", () => {
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(0.3, [0.05, 0.5]), 0.1, 0.9, 0.5)).toBe("keep");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(0.3, [-0.05, 0.5]), 0.1, 0.9, 0.5)).toBe("inconclusive");
    expect(outcomeOf({ kind: "delta_above_noise" }, cmp(0.12, [-0.05, 0.3]), 0.1, 0.9, 0.5)).toBe("keep");
    expect(outcomeOf({ kind: "delta_above_noise" }, cmp(0.08, [-0.05, 0.3]), 0.1, 0.9, 0.5)).toBe("inconclusive");
    expect(outcomeOf({ kind: "delta_above", threshold: 0.05 }, cmp(0.08, [-0.05, 0.3]), 0.1, 0.9, 0.5)).toBe("inconclusive");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(-0.3, [-0.5, -0.1]), 0.1, 0.9, 0.5)).toBe("revert");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(-0.3, [-0.5, -0.1]), 0.1, 0.2, 0.5)).toBe("not_exposed");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(0.3, [0.1, 0.5]), 0.1, null, 0.5)).toBe("not_exposed");
  });

  test("per-model keep needs every model to keep", () => {
    expect(combine(["keep", "keep"])).toBe("keep");
    expect(combine(["keep", "inconclusive"])).toBe("inconclusive");
    expect(combine(["keep", "revert"])).toBe("revert");
    expect(combine(["keep", "not_exposed"])).toBe("not_exposed");
  });

  test("the pooled SD's upper bound matches a hand computation and sits above the pooled SD", () => {
    const sd = pooledSdUpper([{ n: 11, sd: 0.2 }, { n: 11, sd: 0.3 }, { n: 1, sd: null }])!;
    expect(sd.df).toBe(20);
    expect(sd.pooled).toBeCloseTo(Math.sqrt((10 * 0.04 + 10 * 0.09) / 20), 10);
    const chi2 = 20 * (1 - 2 / 180 + -1.6448536269514722 * Math.sqrt(2 / 180)) ** 3;
    expect(sd.upper).toBeCloseTo(Math.sqrt((10 * 0.04 + 10 * 0.09) / chi2), 6);
    expect(sd.upper).toBeCloseTo(Math.sqrt(1.3 / 10.851), 2);
    expect(sd.upper).toBeGreaterThan(sd.pooled);
    expect(pooledSdUpper([{ n: 1, sd: null }])).toBeNull();
  });

  test("graduation sizes from the decision effect and the SD upper bound, not from a try's delta", () => {
    const g = graduationSize(0.3, 0.35, 40);
    expect(g.needed).toBe(requiredTasks(0.35, 0.3, { alpha: 0.025, power: 0.8 }));
    expect(g.fits).toBe(true);
    expect(graduationSize(0.1, 0.35, 40).fits).toBe(false);
  });
});

describe("the attempt log", () => {
  test("rows chain and read back; an edit, a dropped row or a missing archive copy is E_LOG_CHAIN", () => {
    const dir = scratch();
    const log = join(dir, "attempts.jsonl");
    const archive = join(dir, "archive");
    appendLog(log, archive, "open", { loop_id: "l" });
    appendLog(log, archive, "plan", { try: 0 });
    appendLog(log, archive, "result", { try: 0, outcome: "noise_floor" });
    const rows = readLog(log, archive);
    expect(rows.map((r) => [r.seq, r.kind])).toEqual([[1, "open"], [2, "plan"], [3, "result"]]);
    expect(rows[1]!.prev_sha256).toBe(rows[0]!.row_sha256);
    const text = readFileSync(log, "utf8");
    writeFileSync(log, text.replace('"outcome":"noise_floor"', '"outcome":"keep"'));
    expect(() => readLog(log, archive)).toThrow(/does not chain/);
    expect(() => appendLog(log, archive, "close", {})).toThrow(/does not chain/);
    const lines = text.split("\n").filter(Boolean);
    writeFileSync(log, [lines[0], lines[2]].join("\n") + "\n");
    expect(() => readLog(log, archive)).toThrow(/does not chain/);
    writeFileSync(log, text + "{\"cut");
    expect(() => readLog(log, archive)).toThrow(/partial row/);
    writeFileSync(log, text);
    rmSync(join(archive, "objects", rows[2]!.row_sha256.slice(0, 2), rows[2]!.row_sha256));
    expect(() => readLog(log, archive)).toThrow(/no matching copy/);
  });

  test("a rewritten row whose hashes were recomputed still fails against the archive copies", () => {
    const dir = scratch();
    const log = join(dir, "attempts.jsonl");
    const archive = join(dir, "archive");
    appendLog(log, archive, "open", { loop_id: "l" });
    const forged = join(dir, "forged.jsonl");
    appendLog(forged, join(dir, "other-archive"), "open", { loop_id: "forged" });
    writeFileSync(log, readFileSync(forged, "utf8"));
    expect(() => readLog(log, archive)).toThrow(/no matching copy/);
  });
});

describe("the local archive", () => {
  test("a run's files are stored by content and its manifest verifies; missing files are listed", () => {
    const dir = scratch();
    const a = join(dir, "a.txt");
    writeFileSync(a, "hello");
    const archive = join(dir, "archive");
    const run = archiveRun(archive, "loop/1", [a, join(dir, "gone.txt")]);
    expect(run.missing).toEqual([join(dir, "gone.txt")]);
    expect(run.manifest.files).toEqual([{ path: a, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", bytes: 5 }]);
    expect(archiveVerify(archive, run.digest)).toEqual([]);
    writeFileSync(join(archive, "objects", "2c", "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"), "tampered");
    expect(archiveVerify(archive, run.digest)).toHaveLength(1);
  });
});

describe("hardening before try 0 (GST-4282)", () => {
  test("the loop lock admits one holder; a second fails fast with E_LOOP_LOCKED naming the holder, and release frees it", () => {
    const dir = scratch();
    const release = lockLoop(dir);
    expect(() => lockLoop(dir)).toThrow(LockError);
    try {
      lockLoop(dir);
    } catch (e) {
      expect((e as LockError).code).toBe("E_LOOP_LOCKED");
      expect((e as Error).message).toContain("pid " + process.pid);
      expect((e as Error).message).toContain("wait for it to finish");
    }
    release();
    expect(existsSync(join(dir, "lock"))).toBe(false);
    lockLoop(dir)();
  });

  test("a lock left by a process that is gone is named as such, and nobody's release removes a lock it does not hold", () => {
    const dir = scratch();
    const dead = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(dir, "lock"), JSON.stringify({ pid: dead, host: hostname(), at: "2026-11-30T00:00:00.000Z" }) + "\n");
    expect(() => lockLoop(dir)).toThrow(/no longer running: check that no compare runs on this loop, then remove/);
    const mine = lockLoop(scratch());
    mine();
    expect(existsSync(join(dir, "lock"))).toBe(true);
  });

  test("an l1 runner without VM metering, or with a table_config outside the checkout, is refused; its VM blocks count in the try's worst case", () => {
    const l1: L1RunnerConfig = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: "2".repeat(40), prepare_argv: ["p"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const ok = loopConfig({ runner: l1, exposure: { kind: "harness", min_rate: 0.5 } });
    for (const runner of [{ ...l1, vm_usd_per_hour: 0 }, { ...l1, vm_reserve_hours: undefined as unknown as number }, { ...l1, table_config: "/abs/table.json" }, { ...l1, table_config: "../table.json" }, { ...l1, table_config: "l1/../../table.json" }]) expect(codes({ ...ok, runner })).toEqual(["E_LOOP_CONFIG"]);
    expect(l1VmMicros(l1, 6)).toBe(4_000_000);
    expect(l1VmMicros(l1, 5)).toBe(3_000_000);
    expect(l1VmMicros({ vm_usd_per_hour: 1, vm_reserve_hours: 0.5 }, 1)).toBe(4 * 500_000);
    const frozen = checkLoop(ok).frozen!;
    expect(frozen.try_worst_micros).toBe(38 * 2_000_000 + 2 * 4_000_000);
    expect(codes({ ...ok, runner: { ...l1, vm_usd_per_hour: 4 } })).toEqual(["E_LOOP_TRY_CAP"]);
  });

  test("a signal that arrives while a harness command runs is left to that command, so the lock stays until the try ends", () => {
    const dir = scratch();
    const release = lockLoop(dir);
    const harness = () => {};
    process.on("SIGTERM", harness);
    process.emit("SIGTERM", "SIGTERM");
    process.off("SIGTERM", harness);
    expect(existsSync(join(dir, "lock"))).toBe(true);
    release();
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  test("a review-units loop's sealed_root must be absolute, and FILL: or malformed sources/tests are refused", () => {
    const c = loopConfig();
    expect(codes({ ...c, runner: { ...c.runner, sealed_root: "sealed" } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, sealed_root: "/FILL: sealed" } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, sealed_root: "/sealed" } as LoopConfig["runner"] })).toEqual([]);
    expect(codes({ ...c, runner: { ...c.runner, sources: ["garrytan/gstack=FILL: clone path"] } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, sources: ["not-a-repo-pair"] } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, suite: "FILL: suite" } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, tests: ["garrytan/gstack=FILL: cmd"] } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, tests: ["badtest"] } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
    expect(codes({ ...c, runner: { ...c.runner, tests: ["garrytan/gstack=true"], voice: false } as LoopConfig["runner"] })).toEqual([]);
    expect(codes({ ...c, runner: { ...c.runner, voice: "no" as unknown as boolean } as LoopConfig["runner"] })).toEqual(["E_LOOP_CONFIG"]);
  });

  test("review-units runner accepts valid base_branches and installs and rejects malformed, unsafe, or duplicate entries", () => {
    const c = loopConfig();
    const withRunner = (over: Record<string, unknown>) => ({ ...c, runner: { ...c.runner, ...over } as LoopConfig["runner"] });

    // Valid multi-repo base_branches and installs pass checkLoop (including empty arrays for backward compatibility).
    expect(codes(withRunner({
      sources: ["garrytan/gstack=/src/gstack", "honojs/hono=/src/hono", "colinhacks/zod=/src/zod", "fastapi/fastapi=/src/fastapi"],
      base_branches: ["honojs/hono=main", "colinhacks/zod=release/v3.x", "fastapi/fastapi=master"],
      installs: ["garrytan/gstack=true", "honojs/hono=bun install --frozen-lockfile", "fastapi/fastapi=PIP_NO_CACHE_DIR=1 uv sync --frozen"],
      tests: ["garrytan/gstack=true", "honojs/hono=true", "fastapi/fastapi=true"],
    }))).toEqual([]);
    expect(codes(withRunner({ base_branches: [], installs: [] }))).toEqual([]);

    const multiSources = ["garrytan/gstack-evals=/src/gstack-evals", "honojs/hono=/src/hono", "fastapi/fastapi=/src/fastapi"];
    // Malformed, empty, flag-like, reserved/unsafe branch, control-char, unknown/mis-cased repo, or duplicate base_branches fail closed.
    for (const badBranches of [
      "honojs/hono=main",
      [""],
      ["honojs/hono"],
      ["honojs/hono="],
      ["honojs/hono=   "],
      ["=main"],
      ["noslash=main"],
      ["--flag/repo=main"],
      ["-flag/repo=main"],
      ["owner/..=main"],
      ["honojs/hono=FILL: branch"],
      ["honojs/hono=-main"],
      ["honojs/hono=--delete"],
      ["honojs/hono=HEAD"],
      ["honojs/hono=release/$&"],
      ["honojs/hono=main$(id)"],
      ["honojs/hono=main;echo"],
      ["honojs/hono=main branch"],
      ["honojs/hono=main..dev"],
      ["honojs/hono=main@{0}"],
      ["honojs/hono=@"],
      ["honojs/hono=/main"],
      ["honojs/hono=main/"],
      ["honojs/hono=main.lock"],
      ["honojs/hono=main\ndev"],
      ["HonoJS/hono=main"],
      ["other/repo=main"],
      ["honojs/hono=main", "honojs/hono=develop"],
    ]) {
      expect(codes(withRunner({ sources: multiSources, base_branches: badBranches }))).toEqual(["E_LOOP_CONFIG"]);
    }

    // Malformed, empty, flag-like, control-char, unknown/mis-cased repo, or duplicate installs fail closed.
    for (const badInstalls of [
      "fastapi/fastapi=true",
      [""],
      ["fastapi/fastapi"],
      ["fastapi/fastapi="],
      ["fastapi/fastapi=   "],
      ["=true"],
      ["noslash=true"],
      ["--install/repo=true"],
      ["-flag/repo=true"],
      ["owner/.=true"],
      ["fastapi/fastapi=FILL: install cmd"],
      ["fastapi/fastapi=true\necho hi"],
      ["FastAPI/fastapi=true"],
      ["other/repo=true"],
      ["fastapi/fastapi=true", "fastapi/fastapi=uv sync --frozen"],
    ]) {
      expect(codes(withRunner({ sources: multiSources, installs: badInstalls }))).toEqual(["E_LOOP_CONFIG"]);
    }

    // Duplicate repos in sources and tests fail closed as well.
    expect(codes(withRunner({ sources: ["garrytan/gstack=/src/a", "garrytan/gstack=/src/b"] }))).toEqual(["E_LOOP_CONFIG"]);
    expect(codes(withRunner({ tests: ["garrytan/gstack=true", "garrytan/gstack=bun test"] }))).toEqual(["E_LOOP_CONFIG"]);
  });

  test("the joint comparison matches models within each task, so a model missing the candidate cannot lift the delta", () => {
    const s = (model: string, arm: "best" | "candidate", task: string, value: number | null): ArmSession => ({ model, arm, task, trial: 1, value, failure: value === null ? "timeout" : null, opened: true, procedure: null, transcript: null, files: [] });
    const tasks = ["t1", "t2", "t3", "t4"];
    const sessions = tasks.flatMap((t) => [s("a", "best", t, 1), s("a", "candidate", t, 1), s("b", "best", t, 0), s("b", "candidate", t, null)]);
    expect(compare(sessions, 7).delta).toBeCloseTo(0.5, 10);
    const joint = compareJoint(sessions, 7);
    expect(joint.delta).toBe(0);
    expect(joint.n_tasks).toBe(4);
    expect(joint.dropped).toEqual(tasks.map((t) => "b " + t));
    const full = tasks.flatMap((t, i) => [s("a", "best", t, 0), s("a", "candidate", t, 1), s("b", "best", t, 0), s("b", "candidate", t, i % 2)]);
    const j = compareJoint(full, 7);
    expect(j.dropped).toEqual([]);
    expect(j.delta).toBeCloseTo(0.75, 10);
  });

  test("a comparison that dropped a task never keeps, though it can still revert", () => {
    const gap = { ...cmp(0.3, [0.05, 0.5]), dropped: ["t9"] };
    expect(outcomeOf({ kind: "ci_low_above_zero" }, cmp(0.3, [0.05, 0.5]), 0.1, 0.9, 0.5)).toBe("keep");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, gap, 0.1, 0.9, 0.5)).toBe("inconclusive");
    expect(outcomeOf({ kind: "delta_above_noise" }, gap, 0.1, 0.9, 0.5)).toBe("inconclusive");
    expect(outcomeOf({ kind: "ci_low_above_zero" }, { ...cmp(-0.3, [-0.5, -0.1]), dropped: ["t9"] }, 0.1, 0.9, 0.5)).toBe("revert");
  });

  test("baseline_seeding per-arm sizes steady-state single-arm tries and each baseline step inside per_try_cap_usd", () => {
    const tasks = Array.from({ length: 14 }, (_, i) => "garrytan/gstack#" + (200 + i));
    const base14 = loopConfig({
      runner: { ...loopConfig().runner, units: tasks } as LoopConfig["runner"],
      dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i)) },
      session_allowance_usd: 5.5,
      smoke_session_usd: 3.5,
      decision: { min_effect: 0.25, sd_conservative: 0.3, keep: "per-model" },
    });
    expect(codes(base14)).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes({ ...base14, baseline_seeding: "combined" })).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes({ ...base14, baseline_seeding: "bogus" as unknown as "per-arm" })).toEqual(["E_LOOP_CONFIG"]);
    const ok = checkLoop({ ...base14, baseline_seeding: "per-arm" });
    expect(ok.problems).toEqual([]);
    expect(ok.frozen!.smoke_micros).toBe(11_000_000);
    expect(ok.frozen!.try_worst_micros).toBe(82_500_000);
    expect(ok.frozen!.baseline_seeding).toBe("per-arm");
    // Decoupled per-session allowance ($7 or $12) fits inside $100 try cap while try_worst_micros stays bounded at $100;
    // raising expected spend (smoke_session_usd) past $100/15 still refuses with E_LOOP_TRY_CAP.
    const highAllow = checkLoop({ ...base14, baseline_seeding: "per-arm", session_allowance_usd: 12 });
    expect(highAllow.problems).toEqual([]);
    expect(highAllow.frozen!.smoke_micros).toBe(24_000_000);
    expect(highAllow.frozen!.try_worst_micros).toBe(100_000_000);
    expect(highAllow.frozen!.seeding_worst_micros).toBe(24_000_000 + 3 * 100_000_000);
    expect(codes({ ...base14, baseline_seeding: "per-arm", session_allowance_usd: 12, smoke_session_usd: 7 })).toEqual(["E_LOOP_TRY_CAP"]);
    const l1: L1RunnerConfig = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: "2".repeat(40), prepare_argv: ["p"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 4, vm_reserve_hours: 2 };
    const l1PerArm = checkLoop(loopConfig({ runner: l1, exposure: { kind: "harness", min_rate: 0.5 }, baseline_seeding: "per-arm" }));
    expect(l1PerArm.problems).toEqual([]);
    expect(l1PerArm.frozen!.try_worst_micros).toBe(13 * 2_000_000 + 2 * 32_000_000);
    expect(l1PerArm.frozen!.seeding_worst_micros).toBe((2 + 36) * 2_000_000 + 4 * 32_000_000);
    expect(l1PerArm.frozen!.seeding_expected_micros).toBe((2 + 36) * 1_000_000 + 4 * 32_000_000);
    expect(checkLoop(loopConfig()).frozen!.seeding_worst_micros).toBeUndefined();
    expect(codes(loopConfig({ runner: { ...l1, vm_usd_per_hour: 5.5 }, exposure: { kind: "harness", min_rate: 0.5 }, baseline_seeding: "per-arm" }))).toEqual(["E_LOOP_TRY_CAP"]);
  });

  test("review-units.loop.json template starter and every documented multi-model recipe pass checkLoop at $9 allowance", () => {
    const raw = JSON.parse(readFileSync("src/workbench/templates/review-units.loop.json", "utf8")) as LoopConfig;
    expect(raw.session_allowance_usd).toBe(9);
    const fill = (n: number, overrides: Partial<LoopConfig> = {}): LoopConfig => {
      const tasks = Array.from({ length: n }, (_, i) => "garrytan/gstack#" + (i + 1) + "@1234567890ab");
      return {
        ...structuredClone(raw),
        skill: { ...raw.skill, base_sha: "a".repeat(40) },
        runner: { ...raw.runner, suite: "s", units: tasks, sources: ["garrytan/gstack=/tmp/g"], evals_sha: "b".repeat(40) } as LoopConfig["runner"],
        dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i, 64)) },
        heldout_slice: { tasks: 4, task_digests: Array.from({ length: 4 }, (_, i) => hex(200 + i, 64)) },
        grader: { kind: "command", id: "g", argv: ["bun", "g.ts"], sha256: "c".repeat(64) },
        exposure: { kind: "opened", procedure_pattern: "PROCEDURE", min_rate: 0.5 },
        approval: { words: "approve", by: "owner", source: "test" },
        ...overrides,
      };
    };
    const twoModels: LoopConfig["models"] = [
      { id: "claude-opus-5-5", host: "claude" },
      { id: "google/gemini-4-neon", host: "claude" },
    ];
    const threeModels: LoopConfig["models"] = [...twoModels, { id: "particle-ai/particle-1", host: "claude" }];

    // 1-model starter (16 units, $1, cap $100)
    expect(checkLoop(fill(16)).problems).toEqual([]);
    // 2-model combined at per_try_cap_usd $200: 16u @ $1, 16u @ $1.50, 12u @ $2
    expect(checkLoop(fill(16, { models: twoModels, smoke_session_usd: 1, per_try_cap_usd: 200 })).problems).toEqual([]);
    expect(checkLoop(fill(16, { models: twoModels, smoke_session_usd: 1.5, per_try_cap_usd: 200 })).problems).toEqual([]);
    expect(checkLoop(fill(12, { models: twoModels, smoke_session_usd: 2, per_try_cap_usd: 200 })).problems).toEqual([]);
    // 2-model per-arm 12u @ $3.50 cap $100 -> $266 expected, $336 lease sum
    const twoPerArm = checkLoop(fill(12, { models: twoModels, smoke_session_usd: 3.5, per_try_cap_usd: 100, baseline_seeding: "per-arm" }));
    expect(twoPerArm.problems).toEqual([]);
    expect(twoPerArm.frozen!.seeding_expected_micros).toBe(266_000_000);
    expect(twoPerArm.frozen!.seeding_worst_micros).toBe(336_000_000);
    // 3-model per-arm 12u @ $2.20 cap $100 -> $250.80 expected, $354 lease sum; @ $2.50 cap $300 -> $285 expected, $954 lease sum
    const threeCap100 = checkLoop(fill(12, { models: threeModels, smoke_session_usd: 2.2, per_try_cap_usd: 100, baseline_seeding: "per-arm" }));
    expect(threeCap100.problems).toEqual([]);
    expect(threeCap100.frozen!.seeding_expected_micros).toBe(250_800_000);
    expect(threeCap100.frozen!.seeding_worst_micros).toBe(354_000_000);
    const threeCap300 = checkLoop(fill(12, { models: threeModels, smoke_session_usd: 2.5, per_try_cap_usd: 300, baseline_seeding: "per-arm" }));
    expect(threeCap300.problems).toEqual([]);
    expect(threeCap300.frozen!.seeding_expected_micros).toBe(285_000_000);
    expect(threeCap300.frozen!.seeding_worst_micros).toBe(954_000_000);
  });
});

