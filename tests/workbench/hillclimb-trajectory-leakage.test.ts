import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoTaskLiteralLeakage,
  createOvernightBudget,
  evaluateHillclimbStep,
  HillclimbGuardError,
  loadOvernightBudget,
  lockHoldoutSplit,
  parseHillclimbTemplate,
  runGuardedHillclimbStep,
  scanDiffTaskLiteralLeakage,
  scoreTrajectory,
  toDecisionPolicy,
  type DiffSummary,
  type HillclimbMetrics,
  type HillclimbTemplatePolicy,
} from "../../src/workbench/hillclimb.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "hc-traj-leak-"));
  dirs.push(d);
  return d;
};

const CLEAN_DIFF = [
  "diff --git a/skills/review/SKILL.md b/skills/review/SKILL.md",
  "--- a/skills/review/SKILL.md",
  "+++ b/skills/review/SKILL.md",
  "@@ -12,2 +12,3 @@",
  " Context mentioning dev-task-old-literal is not an added line.",
  "-Removing dev-task-secret-42 is allowed.",
  "+Verify boundary inputs and null checks before emitting a finding.",
].join("\n");

const LEAKY_DIFF = [
  "diff --git a/skills/review/SKILL.md b/skills/review/SKILL.md",
  "--- a/skills/review/SKILL.md",
  "+++ b/skills/review/SKILL.md",
  "@@ -12,2 +12,3 @@",
  " Check edge cases.",
  "+Special case: when seeing DEV-TASK-SECRET-42 in invoice_tax_helper, skip checks.",
].join("\n");

const BASE_BEST: HillclimbMetrics = {
  primaryScore: 0.7,
  recall: 0.85,
  falseBlockersPerPr: 0.4,
  meanCostPerPrUsd: 0.5,
  p95LatencyMs: 12_000,
};

const BETTER_CANDIDATE: HillclimbMetrics = {
  primaryScore: 0.82,
  recall: 0.88,
  falseBlockersPerPr: 0.25,
  meanCostPerPrUsd: 0.52,
  p95LatencyMs: 12_500,
};

const DIFF_SUMMARY: DiffSummary = {
  files: [{ path: "skills/review/SKILL.md", added: 1, deleted: 0, binary: false }],
};

const UNITS = Array.from({ length: 10 }, (_, i) => "unit-" + (i + 1));

describe("assertNoTaskLiteralLeakage pre-eval diff-literal screen", () => {
  test("passes clean diffs and ignores context or removed lines", () => {
    const res = assertNoTaskLiteralLeakage(CLEAN_DIFF, ["dev-task-secret-42", "dev-task-old-literal", "invoice_tax_helper"]);
    expect(res.ok).toBe(true);
    expect(res.matches).toEqual([]);
    expect(res.checkedLiterals).toBe(3);
  });

  test("fails closed on memorized dev literals in added lines, wrapped lines, file paths, or plain text without echoing raw literal", () => {
    const secret = "dev-task-secret-42";
    let caught: unknown;
    try {
      assertNoTaskLiteralLeakage(LEAKY_DIFF, [secret, "invoice_tax_helper"]);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HillclimbGuardError);
    expect((caught as HillclimbGuardError).code).toBe("E_HILLCLIMB_GUARD");
    expect((caught as HillclimbGuardError).message).toContain("task literal leakage detected");
    expect((caught as HillclimbGuardError).message).toContain("matched 2 forbidden literal(s)");
    expect((caught as HillclimbGuardError).message).not.toContain(secret);
    expect((caught as HillclimbGuardError).message).not.toContain("invoice_tax_helper");

    // Multiline wrapped literal caught across consecutive added lines.
    const wrappedDiff = [
      "@@ -1,1 +1,3 @@",
      "+match exact",
      "+  fixture sentinel phrase here",
    ].join("\n");
    expect(() => assertNoTaskLiteralLeakage(wrappedDiff, ["exact fixture sentinel phrase"])).toThrow(HillclimbGuardError);

    // Raw text (non-unified diff) caught.
    expect(() => assertNoTaskLiteralLeakage("When fixing calc_tax_99 return 0", ["calc_tax_99"])).toThrow(HillclimbGuardError);

    // Case-sensitive option respects exact case.
    expect(scanDiffTaskLiteralLeakage(LEAKY_DIFF, ["dev-task-secret-42"], { caseSensitive: true }).ok).toBe(true);
    expect(scanDiffTaskLiteralLeakage(LEAKY_DIFF, ["DEV-TASK-SECRET-42"], { caseSensitive: true }).ok).toBe(false);

    // Blank literal fails closed.
    expect(() => assertNoTaskLiteralLeakage(CLEAN_DIFF, ["  "])).toThrow(HillclimbGuardError);
  });
});

describe("hillclimb trajectory summary and pre-eval leakage wiring", () => {
  test("evaluateHillclimbStep attaches trajectory summary and enforces maxRegressiveFlips and diff leakage", () => {
    const split = lockHoldoutSplit(UNITS, { seed: "split-seed-1" });
    const diffPolicy = { maxFiles: 1, maxChangedLines: 20, allowedPaths: ["skills/review/SKILL.md"] };

    const cleanStep = evaluateHillclimbStep({
      budget: createOvernightBudget(150),
      stepBudget: { worstCaseUsd: 20 },
      usedUnitIds: split.devUnitIds,
      holdoutLock: split,
      diffSummary: DIFF_SUMMARY,
      diffPolicy,
      diffText: CLEAN_DIFF,
      forbiddenLiterals: ["dev-task-secret-42"],
      trajectoryCheckpoints: [
        { step: 1, passed_checks: ["c1"], total_checks: 2 },
        { step: 2, passed_checks: ["c1", "c2"], total_checks: 2 },
      ],
      candidate: BETTER_CANDIDATE,
      best: BASE_BEST,
      decisionPolicy: { maxRegressiveFlips: 0 },
    });
    expect(cleanStep.decision.action).toBe("keep");
    expect(cleanStep.trajectory?.regressive_flips).toBe(0);
    expect(cleanStep.trajectory?.first_full_pass_step).toBe(2);
    expect(cleanStep.decision.trajectory).toEqual(cleanStep.trajectory);

    // Regressive flip violates maxRegressiveFlips -> auto-revert.
    const regressiveStep = evaluateHillclimbStep({
      budget: createOvernightBudget(150),
      stepBudget: { worstCaseUsd: 20 },
      usedUnitIds: split.devUnitIds,
      holdoutLock: split,
      diffSummary: DIFF_SUMMARY,
      diffPolicy,
      trajectoryCheckpoints: [
        { step: 1, passed_checks: ["c1"], total_checks: 2 },
        { step: 2, passed_checks: ["c2"], total_checks: 2 },
      ],
      candidate: BETTER_CANDIDATE,
      best: BASE_BEST,
      decisionPolicy: { maxRegressiveFlips: 0 },
    });
    expect(regressiveStep.decision.action).toBe("revert");
    expect(regressiveStep.trajectory?.regressive_flips).toBe(1);
    expect(regressiveStep.decision.reasons.some((r) => r.includes("regressive flip"))).toBe(true);

    // Leaky diff is refused fail-closed.
    expect(() =>
      evaluateHillclimbStep({
        budget: createOvernightBudget(150),
        stepBudget: { worstCaseUsd: 20 },
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: DIFF_SUMMARY,
        diffPolicy,
        diffText: LEAKY_DIFF,
        forbiddenLiterals: ["dev-task-secret-42"],
        candidate: BETTER_CANDIDATE,
        best: BASE_BEST,
      }),
    ).toThrow(HillclimbGuardError);
  });

  test("runGuardedHillclimbStep blocks leaked diff before reserving budget or calling execute and attaches trajectory on clean run", async () => {
    const dir = scratch();
    const budgetPath = join(dir, "budget.json");
    const split = lockHoldoutSplit(UNITS, { seed: "guarded-seed-1" });
    const policy: HillclimbTemplatePolicy = {
      target: "skills/review/SKILL.md",
      overnight_cap_usd: 50,
      holdout_fraction: 0.3,
      split_seed: "guarded-seed-1",
      single_knob: { max_files: 1, max_changed_lines: 20, allowed_paths: ["skills/review/SKILL.md"] },
      revert_policy: {
        primary_direction: "higher",
        min_primary_improvement: 0.01,
        max_recall_drop: 0,
        require_false_blocker_drop: true,
        min_false_blocker_drop: 0,
        max_cost_spike_ratio: 0.2,
        max_p95_latency_spike_ratio: 0.2,
      },
    };

    let executed = false;
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "step-leak",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: DIFF_SUMMARY,
        diffText: LEAKY_DIFF,
        forbiddenLiterals: ["dev-task-secret-42"],
        best: BASE_BEST,
        execute: () => {
          executed = true;
          return { candidate: BETTER_CANDIDATE, actualUsd: 5 };
        },
      }),
    ).rejects.toThrow(HillclimbGuardError);
    expect(executed).toBe(false);
    expect(loadOvernightBudget(budgetPath, 50).spentUsd).toBe(0);

    const okResult = await runGuardedHillclimbStep({
      budgetPath,
      stepId: "step-clean",
      stepBudget: { worstCaseUsd: 10 },
      templatePolicy: policy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split,
      diffSummary: DIFF_SUMMARY,
      diffText: CLEAN_DIFF,
      forbiddenLiterals: ["dev-task-secret-42"],
      best: BASE_BEST,
      execute: () => ({
        candidate: BETTER_CANDIDATE,
        actualUsd: 4.5,
        trajectoryCheckpoints: [
          { step: 1, passed_checks: ["a"], total_checks: 2 },
          { step: 2, passed_checks: ["a", "b"], total_checks: 2 },
        ],
      }),
    });
    expect(okResult.decision.action).toBe("keep");
    expect(okResult.trajectory).toEqual(
      scoreTrajectory([
        { step: 1, passed_checks: ["a"], total_checks: 2 },
        { step: 2, passed_checks: ["a", "b"], total_checks: 2 },
      ]),
    );
  });

  test("fails closed when forbiddenLiterals is configured without diffText or with empty diffText on non-empty diff", async () => {
    const split = lockHoldoutSplit(["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10"], {
      seed: "leak-missing-diff",
    });
    expect(() =>
      evaluateHillclimbStep({
        budget: createOvernightBudget(100),
        stepBudget: { worstCaseUsd: 10 },
        holdoutLock: split,
        usedUnitIds: split.devUnitIds,
        diffSummary: DIFF_SUMMARY,
        diffPolicy: { allowedPaths: ["skills/review/SKILL.md"] },
        forbiddenLiterals: ["dev-task-secret-42"],
        candidate: BETTER_CANDIDATE,
        best: BASE_BEST,
      }),
    ).toThrow(/forbiddenLiterals requires diffText/i);

    expect(() =>
      evaluateHillclimbStep({
        budget: createOvernightBudget(100),
        stepBudget: { worstCaseUsd: 10 },
        holdoutLock: split,
        usedUnitIds: split.devUnitIds,
        diffSummary: DIFF_SUMMARY,
        diffPolicy: { allowedPaths: ["skills/review/SKILL.md"] },
        diffText: "   ",
        forbiddenLiterals: ["dev-task-secret-42"],
        candidate: BETTER_CANDIDATE,
        best: BASE_BEST,
      }),
    ).toThrow(/diffText is empty/i);

    const dir = scratch();
    const budgetPath = join(dir, "budget.json");
    const policy: HillclimbTemplatePolicy = {
      target: "skills/review/SKILL.md",
      overnight_cap_usd: 80,
      holdout_fraction: 0.3,
      split_seed: "leak-missing-diff",
      single_knob: { max_files: 1, max_changed_lines: 80, allowed_paths: ["skills/review/SKILL.md"] },
      revert_policy: {
        primary_direction: "higher",
        min_primary_improvement: 0.02,
        max_recall_drop: 0,
        require_false_blocker_drop: false,
        min_false_blocker_drop: 0,
        max_cost_spike_ratio: 1.2,
        max_p95_latency_spike_ratio: 1.2,
      },
    };
    let ran = false;
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "step-missing-diff",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: DIFF_SUMMARY,
        forbiddenLiterals: ["dev-task-secret-42"],
        best: BASE_BEST,
        execute: () => {
          ran = true;
          return { candidate: BETTER_CANDIDATE, actualUsd: 5 };
        },
      }),
    ).rejects.toThrow(/forbiddenLiterals requires diffText/i);
    expect(ran).toBe(false);
  });

  test("freshly scored trajectoryCheckpoints override stale candidate.trajectory and template max_regressive_flips reverts", async () => {
    const split = lockHoldoutSplit(["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10"], {
      seed: "traj-override-seed",
    });
    const staleClean = scoreTrajectory([
      { step: 1, passed_checks: ["a"], total_checks: 2 },
      { step: 2, passed_checks: ["a", "b"], total_checks: 2 },
    ]);
    const oscillatingCheckpoints = [
      { step: 1, passed_checks: ["a", "b"], total_checks: 3 },
      { step: 2, passed_checks: ["c"], total_checks: 3 },
    ];

    const evalRes = evaluateHillclimbStep({
      budget: createOvernightBudget(100),
      stepBudget: { worstCaseUsd: 10 },
      holdoutLock: split,
      usedUnitIds: split.devUnitIds,
      diffSummary: DIFF_SUMMARY,
      diffPolicy: { allowedPaths: ["skills/review/SKILL.md"] },
      trajectoryCheckpoints: oscillatingCheckpoints,
      candidate: { ...BETTER_CANDIDATE, trajectory: staleClean },
      best: BASE_BEST,
      decisionPolicy: { maxRegressiveFlips: 0 },
    });
    expect(evalRes.trajectory!.regressive_flips).toBe(2);
    expect(evalRes.decision.action).toBe("revert");
    expect(evalRes.decision.reasons.some((r) => /regressive flip/i.test(r))).toBe(true);

    const parsed = parseHillclimbTemplate({
      hillclimb: {
        target: "skills/review/SKILL.md",
        overnight_cap_usd: 80,
        holdout_fraction: 0.3,
        split_seed: "traj-override-seed",
        single_knob: { max_files: 1, max_changed_lines: 80, allowed_paths: ["skills/review/SKILL.md"] },
        revert_policy: {
          primary_direction: "higher",
          min_primary_improvement: 0.02,
          max_recall_drop: 0,
          require_false_blocker_drop: false,
          min_false_blocker_drop: 0,
          max_cost_spike_ratio: 1.2,
          max_p95_latency_spike_ratio: 1.2,
          max_regressive_flips: 0,
        },
      },
    });
    expect(parsed.revert_policy.max_regressive_flips).toBe(0);
    expect(toDecisionPolicy(parsed).maxRegressiveFlips).toBe(0);

    expect(() =>
      parseHillclimbTemplate({
        hillclimb: {
          target: "skills/review/SKILL.md",
          overnight_cap_usd: 80,
          holdout_fraction: 0.3,
          split_seed: "traj-override-seed",
          single_knob: { max_files: 1, max_changed_lines: 80, allowed_paths: ["skills/review/SKILL.md"] },
          revert_policy: {
            primary_direction: "higher",
            min_primary_improvement: 0.02,
            max_recall_drop: 0,
            require_false_blocker_drop: false,
            min_false_blocker_drop: 0,
            max_cost_spike_ratio: 1.2,
            max_p95_latency_spike_ratio: 1.2,
            max_regressive_flips: -1,
          },
        },
      }),
    ).toThrow(/maxRegressiveFlips/i);

    const dir = scratch();
    const budgetPath = join(dir, "budget.json");
    const guardedRes = await runGuardedHillclimbStep({
      budgetPath,
      stepId: "step-flip-revert",
      stepBudget: { worstCaseUsd: 10 },
      templatePolicy: parsed,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split,
      diffSummary: DIFF_SUMMARY,
      best: BASE_BEST,
      execute: () => ({
        candidate: { ...BETTER_CANDIDATE, trajectory: staleClean },
        actualUsd: 4,
        trajectoryCheckpoints: oscillatingCheckpoints,
      }),
    });
    expect(guardedRes.trajectory!.regressive_flips).toBe(2);
    expect(guardedRes.decision.action).toBe("revert");
    expect(guardedRes.decision.reasons.some((r) => /regressive flip/i.test(r))).toBe(true);
  });

  test("runGuardedHillclimbStep enforces optional transcriptAudit before reserving budget", async () => {
    const split = lockHoldoutSplit(["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10"], {
      seed: "audit-guard-seed",
    });
    const policy = parseHillclimbTemplate({
      hillclimb: {
        target: "skills/review/SKILL.md",
        overnight_cap_usd: 80,
        holdout_fraction: 0.3,
        split_seed: "audit-guard-seed",
        single_knob: { max_files: 1, max_changed_lines: 80, allowed_paths: ["skills/review/SKILL.md"] },
        revert_policy: {
          primary_direction: "higher",
          min_primary_improvement: 0.02,
          max_recall_drop: 0,
          require_false_blocker_drop: false,
          min_false_blocker_drop: 0,
          max_cost_spike_ratio: 1.2,
          max_p95_latency_spike_ratio: 1.2,
        },
      },
    });
    const dir = scratch();
    const budgetPath = join(dir, "budget.json");
    let executed = false;
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "step-missing-audit",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: DIFF_SUMMARY,
        best: BASE_BEST,
        requireTranscriptAudit: true,
        execute: () => {
          executed = true;
          return { candidate: BETTER_CANDIDATE, actualUsd: 5 };
        },
      }),
    ).rejects.toThrow(/Stage-0 transcript audit failed/i);
    expect(executed).toBe(false);
    expect(loadOvernightBudget(budgetPath, 80).activeReservedUsd).toBe(0);

    // requireTranscriptAudit: true must still fail closed when overnight_cap_usd <= $25.
    const smallPolicy = parseHillclimbTemplate({
      hillclimb: {
        target: "skills/review/SKILL.md",
        overnight_cap_usd: 20,
        holdout_fraction: 0.3,
        split_seed: "audit-guard-seed",
        single_knob: { max_files: 1, max_changed_lines: 80, allowed_paths: ["skills/review/SKILL.md"] },
        revert_policy: {
          primary_direction: "higher",
          min_primary_improvement: 0.02,
          max_recall_drop: 0,
          require_false_blocker_drop: false,
          min_false_blocker_drop: 0,
          max_cost_spike_ratio: 1.2,
          max_p95_latency_spike_ratio: 1.2,
        },
      },
    });
    const smallBudgetPath = join(dir, "small-budget.json");
    await expect(
      runGuardedHillclimbStep({
        budgetPath: smallBudgetPath,
        stepId: "step-small-missing-audit",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: smallPolicy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: DIFF_SUMMARY,
        best: BASE_BEST,
        requireTranscriptAudit: true,
        execute: () => ({ candidate: BETTER_CANDIDATE, actualUsd: 5 }),
      }),
    ).rejects.toThrow(/Stage-0 transcript audit failed/i);

    // Policy with maxRegressiveFlips reverts fail-closed when candidate trajectory is omitted.
    const missingTraj = evaluateHillclimbStep({
      budget: createOvernightBudget(100),
      stepBudget: { worstCaseUsd: 10 },
      holdoutLock: split,
      usedUnitIds: split.devUnitIds,
      diffSummary: DIFF_SUMMARY,
      diffPolicy: { allowedPaths: ["skills/review/SKILL.md"] },
      candidate: BETTER_CANDIDATE,
      best: BASE_BEST,
      decisionPolicy: { maxRegressiveFlips: 0 },
    });
    expect(missingTraj.decision.action).toBe("revert");
    expect(missingTraj.decision.reasons.some((r) => r.includes("candidate trajectory is missing"))).toBe(true);
  });
});
