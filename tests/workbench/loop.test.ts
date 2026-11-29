// Keyless tests for the workbench's loop checks, plan lines, statistics and hash-chained attempt log.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveRun, archiveVerify } from "../../src/workbench/archive.ts";
import { appendLog, readLog } from "../../src/workbench/log.ts";
import { checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";
import { parsePlan, parseStopRule } from "../../src/workbench/plan.ts";
import { combine, graduationSize, outcomeOf, pooledSdUpper, type Comparison } from "../../src/workbench/stats.ts";
import { requiredTasks } from "../../src/runner/stats/sizing.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "workbench-"));
  dirs.push(d);
  return d;
};
const hex = (n: number, len = 64) => n.toString(16).padStart(len, "0");

export function loopConfig(over: Partial<LoopConfig> = {}): LoopConfig {
  const tasks = Array.from({ length: 12 }, (_, i) => "t" + (i + 1));
  return {
    schema: 1,
    loop_id: "review-r1",
    skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: hex(1, 40) },
    models: [{ id: "claude-opus-5-5", host: "claude" }],
    runner: { kind: "review-units", suite: "review-loop-dev", units: tasks, sources: ["garrytan/gstack-evals=/src/gstack-evals"], timeout_s: 1800, evals_sha: hex(2, 40) },
    arms: ["candidate", "best", "none"],
    dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i)) },
    heldout_slice: { tasks: 40, task_digests: Array.from({ length: 40 }, (_, i) => hex(500 + i)) },
    grader: { kind: "native", id: "review-units-check" },
    exposure: { kind: "opened", procedure_pattern: "PROCEDURE", min_rate: 0.5 },
    trials_per_task: 1,
    per_try_cap_usd: 100,
    session_allowance_usd: 2,
    smoke_session_usd: 1,
    try_hours: 6,
    ledger: { item: "loop-review-r1" },
    decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "per-model" },
    approval: { words: "(paraphrase) a loop of up to 20 tries at up to $100", by: "Captain", source: "test" },
    ...over,
  };
}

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
  });

  test("dev and held-out slices that share a task digest are refused", () => {
    const c = loopConfig();
    c.heldout_slice.task_digests[3] = c.dev_slice.task_digests[5]!;
    expect(codes(c)).toEqual(["E_LOOP_SLICE_OVERLAP"]);
  });

  test("a try cap over $100, a try over a day, or a worst case over the cap is refused", () => {
    expect(codes(loopConfig({ per_try_cap_usd: 150 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ try_hours: 25 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ session_allowance_usd: 3 }))).toEqual(["E_LOOP_TRY_CAP"]);
    expect(codes(loopConfig({ smoke_session_usd: 2.5 }))).toEqual(["E_LOOP_TRY_CAP"]);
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
  test("as shipped it is refused until its FILL values are replaced", () => {
    expect(JSON.stringify(template)).toContain("FILL");
    expect(new Set(codes(template))).toEqual(new Set(["E_LOOP_CONFIG"]));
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
