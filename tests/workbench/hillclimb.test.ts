import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertHoldoutUntouched,
  assertOvernightBudget,
  checkSingleKnobDiff,
  createOvernightBudget,
  decideHillclimbStep,
  DEFAULT_OVERNIGHT_CAP_USD,
  evaluateHillclimbStep,
  HillclimbGuardError,
  loadHillclimbTemplate,
  loadOvernightBudget,
  lockHoldoutSplit,
  parseGitNumstat,
  parseHillclimbTemplate,
  reserveOvernightStep,
  runGuardedHillclimbStep,
  settleOvernightStep,
  verifyHoldoutLock,
  withBudgetLock,
  type HillclimbMetrics,
} from "../../src/workbench/hillclimb.ts";

const tempDirs: string[] = [];
const makeTemp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-hc-" + label + "-"));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});
import { checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function expectGuardError(fn: () => unknown, pattern?: RegExp): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HillclimbGuardError);
  expect((caught as HillclimbGuardError).code).toBe("E_HILLCLIMB_GUARD");
  if (pattern) expect((caught as Error).message).toMatch(pattern);
}

describe("overnight $150 cap enforcement", () => {
  test("DEFAULT_OVERNIGHT_CAP_USD is $150 and refuses invalid or higher caps", () => {
    expect(DEFAULT_OVERNIGHT_CAP_USD).toBe(150);
    expect(createOvernightBudget()).toMatchObject({ capUsd: 150, spentUsd: 0, activeReservedUsd: 0 });
    expect(createOvernightBudget(75).capUsd).toBe(75);
    expectGuardError(() => createOvernightBudget(150.01), /at most \$150/);
    expectGuardError(() => createOvernightBudget(0), /above \$0/);
    expectGuardError(() => createOvernightBudget(-10), /above \$0/);
  });

  test("allows exact $150 reserve-inclusive boundary and stops any step crossing the cap", () => {
    let budget = createOvernightBudget(150);
    // Step 1: reserve $45 + $5 = $50, settle at $42.50.
    budget = reserveOvernightStep(budget, "step-1", { worstCaseUsd: 45, reserveUsd: 5 });
    expect(budget.activeReservedUsd).toBe(50);
    budget = settleOvernightStep(budget, "step-1", 42.5);
    expect(budget.spentUsd).toBe(42.5);
    expect(budget.activeReservedUsd).toBe(0);

    // Step 2: reserve $40 + $10 = $50, settle at $47.50 (cumulative $90.00).
    budget = reserveOvernightStep(budget, "step-2", { worstCaseUsd: 40, reserveUsd: 10 });
    budget = settleOvernightStep(budget, "step-2", 47.5);
    expect(budget.spentUsd).toBe(90);

    // Step 3 at exact $60.00 reserve-inclusive worst case ($90 + $50 + $10 = $150.00) passes.
    const exact = assertOvernightBudget(budget, { worstCaseUsd: 50, reserveUsd: 10 });
    expect(exact).toEqual({ allowed: true, capUsd: 150, projectedUsd: 150, remainingUsd: 0 });

    // Even $0.01 over ($90 + $50 + $10.01 = $150.01) is refused with E_HILLCLIMB_GUARD.
    expectGuardError(
      () => assertOvernightBudget(budget, { worstCaseUsd: 50, reserveUsd: 10.01 }),
      /exceeding the \$150\.00 overnight cap/,
    );

    // Active reservations count against subsequent concurrent steps.
    const withActive = reserveOvernightStep(budget, "step-3", { worstCaseUsd: 45, reserveUsd: 5 });
    expectGuardError(
      () => reserveOvernightStep(withActive, "step-4", { worstCaseUsd: 15, reserveUsd: 0 }),
      /exceeding the \$150\.00 overnight cap/,
    );
    expectGuardError(() => reserveOvernightStep(withActive, "step-3", { worstCaseUsd: 1 }), /duplicate/);
    expectGuardError(() => settleOvernightStep(withActive, "step-missing", 1), /unknown step/);
  });
});

describe("locked ~30% holdout split and leakage refusal", () => {
  const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (1000 + i) + "@" + sha256("u" + i).slice(0, 12));

  test("produces deterministic order-independent 30% holdout split with SHA-256 lock and no raw seed on lock", () => {
    const splitA = lockHoldoutSplit(units, { seed: "deterministic-r149-split-v1" });
    const splitB = lockHoldoutSplit([...units].reverse(), { seed: "deterministic-r149-split-v1" });
    const splitOther = lockHoldoutSplit(units, { seed: "different-seed-v2" });

    expect(splitA.holdoutUnitIds).toHaveLength(6);
    expect(splitA.devUnitIds).toHaveLength(14);
    expect(splitA.lock).toEqual(splitB.lock);
    expect(splitA.holdoutUnitIds).toEqual(splitB.holdoutUnitIds);
    expect(splitA.holdoutUnitIds).not.toEqual(splitOther.holdoutUnitIds);

    // Raw seed and plaintext holdout IDs must never appear inside the serialized lock.
    const lockText = JSON.stringify(splitA.lock);
    expect(lockText).not.toContain("deterministic-r149-split-v1");
    for (const h of splitA.holdoutUnitIds) {
      expect(lockText).not.toContain(h);
    }

    // Passes cleanly when iteration only uses dev units.
    expect(() => assertHoldoutUntouched(splitA.devUnitIds, splitA.lock, { requireKnownDevUnits: true })).not.toThrow();
  });

  test("refuses holdout leakage by unit ID, whitespace-padded ID, raw digest, or tampered lock", () => {
    const split = lockHoldoutSplit(units, { seed: "split-alpha" });
    const leakedId = split.holdoutUnitIds[0]!;
    const leakedDigest = sha256(leakedId);

    expectGuardError(() => assertHoldoutUntouched([...split.devUnitIds, leakedId], split.lock), /locked holdout/);
    expectGuardError(() => assertHoldoutUntouched(["  " + leakedId + "  "], split.lock), /locked holdout/);
    expectGuardError(() => assertHoldoutUntouched([leakedDigest], split.lock), /locked holdout/);
    expectGuardError(
      () => assertHoldoutUntouched(["garrytan/gstack#9999@000000000000"], split.lock, { requireKnownDevUnits: true }),
      /outside the locked dev split/,
    );

    // Tampering with lock fields fails closed.
    const tamperedLock = { ...split.lock, holdout_unit_digests: split.lock.holdout_unit_digests.slice(1) };
    expectGuardError(() => verifyHoldoutLock(tamperedLock), /counts do not match/);
    const tamperedHash = { ...split.lock, lock_sha256: "f".repeat(64) };
    expectGuardError(() => assertHoldoutUntouched(split.devUnitIds, tamperedHash), /lock_sha256 mismatch/);
  });
});

describe("single-knob diff guard", () => {
  const allowedPaths = ["review/SKILL.md", "review/checklist.md"];

  test("accepts one bounded edit inside allowedPaths and supports git numstat parsing", () => {
    const ok = checkSingleKnobDiff(
      { files: [{ path: "review/SKILL.md", added: 35, deleted: 45 }], knobs: 1 },
      { allowedPaths },
    );
    expect(ok).toEqual({ ok: true, filesChanged: 1, changedLines: 80, paths: ["review/SKILL.md"] });

    const parsed = parseGitNumstat("12\t8\treview/checklist.md\n");
    expect(checkSingleKnobDiff(parsed, { allowedPaths })).toEqual({
      ok: true,
      filesChanged: 1,
      changedLines: 20,
      paths: ["review/checklist.md"],
    });
  });

  test("refuses multi-file, over-line-limit, multi-knob, out-of-scope, binary, traversal, and empty edits", () => {
    expectGuardError(
      () =>
        checkSingleKnobDiff(
          {
            files: [
              { path: "review/SKILL.md", added: 5, deleted: 2 },
              { path: "review/checklist.md", added: 3, deleted: 1 },
            ],
          },
          { allowedPaths },
        ),
      /multi-file edit refused/,
    );
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "review/SKILL.md", added: 50, deleted: 31 }] }, { allowedPaths }),
      /exceeding single-knob limit of 80/,
    );
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "review/SKILL.md", added: 5, deleted: 0 }], knobs: 2 }, { allowedPaths }),
      /multi-knob candidate refused/,
    );
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "ship/SKILL.md", added: 5, deleted: 0 }] }, { allowedPaths }),
      /out-of-scope edit refused/,
    );
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "../review/SKILL.md", added: 5, deleted: 0 }] }, { allowedPaths }),
      /unsafe or non-relative/,
    );
    expectGuardError(
      () => checkSingleKnobDiff(parseGitNumstat("-\t-\treview/SKILL.md\n"), { allowedPaths }),
      /binary file edit refused/,
    );
    expectGuardError(() => checkSingleKnobDiff({ files: [] }, { allowedPaths }), /empty candidate diff/);
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "review/SKILL.md", added: 0, deleted: 0 }] }, { allowedPaths }),
      /0 lines changed/,
    );
    expectGuardError(
      () => checkSingleKnobDiff({ files: [{ path: "review/SKILL.md", added: 1, deleted: 0 }] }, { allowedPaths: [] }),
      /allowedPaths/,
    );
  });
});

describe("strict multi-metric auto-revert decision", () => {
  const best: HillclimbMetrics = {
    primaryScore: 0.3133,
    recall: 0.3333,
    falseBlockersPerPr: 0.63,
    meanCostPerPrUsd: 2.92,
    p95LatencyMs: 60_000,
  };

  test("keeps when primary improves, recall holds, false blockers drop, and cost/latency stay within +20%", () => {
    const candidate: HillclimbMetrics = {
      primaryScore: 0.39,
      recall: 0.3333,
      falseBlockersPerPr: 0.28,
      meanCostPerPrUsd: 2.92 * 1.2, // exact +20% boundary
      p95LatencyMs: 60_000 * 1.2, // exact +20% boundary
    };
    const decision = decideHillclimbStep(candidate, best);
    expect(decision.action).toBe("keep");
    expect(decision.deltas.primaryImprovement).toBeGreaterThan(0);
    expect(decision.deltas.falseBlockersDelta).toBeLessThan(0);

    // Exact IEEE-754 boundary check: 3.00 -> 3.60 is mathematically +20.0%.
    const fpBoundary = decideHillclimbStep(
      { ...candidate, meanCostPerPrUsd: 3.6 },
      { ...best, meanCostPerPrUsd: 3.0 },
    );
    expect(fpBoundary.action).toBe("keep");
  });

  test("reverts automatically on EVERY independent guardrail breach", () => {
    const good: HillclimbMetrics = {
      primaryScore: 0.38,
      recall: 0.3333,
      falseBlockersPerPr: 0.35,
      meanCostPerPrUsd: 2.95,
      p95LatencyMs: 61_000,
    };

    // 1. Primary fails to improve (flat or worse).
    const flatPrimary = decideHillclimbStep({ ...good, primaryScore: best.primaryScore }, best);
    expect(flatPrimary.action).toBe("revert");
    expect(flatPrimary.reasons[0]).toContain("primary objective failed to improve");

    // 2. Recall drops beyond maxRecallDrop (default 0).
    const recallDrop = decideHillclimbStep({ ...good, recall: best.recall - 0.001 }, best);
    expect(recallDrop.action).toBe("revert");
    expect(recallDrop.reasons[0]).toContain("recall dropped");
    // Respects explicit maxRecallDrop tolerance.
    expect(decideHillclimbStep({ ...good, recall: best.recall - 0.01 }, best, { maxRecallDrop: 0.02 }).action).toBe("keep");

    // 3. False blockers/PR fail to drop (flat) or regress.
    const flatFb = decideHillclimbStep({ ...good, falseBlockersPerPr: best.falseBlockersPerPr }, best);
    expect(flatFb.action).toBe("revert");
    expect(flatFb.reasons[0]).toContain("false blockers/PR failed to drop");
    const regressedFb = decideHillclimbStep({ ...good, falseBlockersPerPr: best.falseBlockersPerPr + 0.05 }, best);
    expect(regressedFb.action).toBe("revert");
    expect(regressedFb.reasons[0]).toContain("false blockers/PR regressed");

    // 4. Mean cost/PR spikes >20%.
    const costSpike = decideHillclimbStep({ ...good, meanCostPerPrUsd: best.meanCostPerPrUsd * 1.201 }, best);
    expect(costSpike.action).toBe("revert");
    expect(costSpike.reasons[0]).toContain("mean cost/PR spiked");

    // 5. p95 latency spikes >20%.
    const latencySpike = decideHillclimbStep({ ...good, p95LatencyMs: best.p95LatencyMs * 1.201 }, best);
    expect(latencySpike.action).toBe("revert");
    expect(latencySpike.reasons[0]).toContain("p95 latency spiked");

    // 6. Non-finite metric reverts fail-closed; invalid policy throws E_HILLCLIMB_GUARD.
    expect(decideHillclimbStep({ ...good, primaryScore: Number.NaN }, best).action).toBe("revert");
    expectGuardError(() => decideHillclimbStep(good, best, { maxCostSpikeRatio: -0.1 }), /maxCostSpikeRatio/);
  });
});

describe("review false-blocker hill-climber template and composed gate", () => {
  const templatePath = join(import.meta.dir, "../../src/workbench/templates/review-false-blocker-hillclimb.loop.json");
  const template = JSON.parse(readFileSync(templatePath, "utf8")) as LoopConfig & {
    hillclimb: {
      overnight_cap_usd: number;
      holdout_fraction: number;
      baseline_reference: { false_blockers_per_pr: number; target_false_blockers_per_pr: number; recall_minp05: number; mean_cost_per_pr_usd: number };
      single_knob: { max_files: number; max_changed_lines: number; allowed_paths: string[] };
      revert_policy: {
        primary_direction: "higher" | "lower";
        min_primary_improvement: number;
        max_recall_drop: number;
        require_false_blocker_drop: boolean;
        min_false_blocker_drop: number;
        max_cost_spike_ratio: number;
        max_p95_latency_spike_ratio: number;
      };
    };
  };

  test("as shipped it refuses unfilled FILL values and encodes R149 Target #1 bounds", () => {
    expect(JSON.stringify(template)).toContain("FILL:");
    expect(new Set(checkLoop(template).problems.map((p) => p.code))).toEqual(new Set(["E_LOOP_CONFIG"]));
    expect(template.hillclimb.overnight_cap_usd).toBe(150);
    expect(template.hillclimb.holdout_fraction).toBe(0.3);
    expect(template.hillclimb.baseline_reference.false_blockers_per_pr).toBe(0.63);
    expect(template.hillclimb.single_knob).toEqual({
      max_files: 1,
      max_changed_lines: 80,
      allowed_paths: ["review/SKILL.md", "review/checklist.md"],
    });
  });

  test("with FILL values populated from lockHoldoutSplit(20 units), it passes checkLoop and evaluateHillclimbStep", () => {
    const allUnits = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (500 + i) + "@" + sha256("pr" + i).slice(0, 12));
    const split = lockHoldoutSplit(allUnits, {
      holdoutFraction: template.hillclimb.holdout_fraction,
      seed: "r149-review-fb-test-seed",
    });
    expect(split.devUnitIds).toHaveLength(14);
    expect(split.holdoutUnitIds).toHaveLength(6);

    const filled: LoopConfig = {
      ...template,
      skill: { ...template.skill, base_sha: "679b8829215faa7f7462b164fd87f9e53834b387" },
      runner: {
        ...template.runner,
        suite: "review-fb-dev",
        units: split.devUnitIds,
        sources: ["garrytan/gstack=/src/gstack"],
        evals_sha: "d5b84250e17ce35419ae87ac816eb1b4bcf76e5a",
      } as LoopConfig["runner"],
      dev_slice: {
        tasks: split.devUnitIds,
        task_digests: split.lock.dev_unit_digests,
      },
      heldout_slice: {
        tasks: split.lock.holdout_count,
        task_digests: split.lock.holdout_unit_digests,
      },
      grader: {
        kind: "command",
        id: "review-units-grader-v2-f1",
        argv: ["bun", "scripts/workbench/review-units-grader-v2.ts", "--suite", "/tmp/dev.json", "--line-window", "25", "--score-mode", "f1"],
        sha256: sha256("grader-v2"),
      },
      exposure: { kind: "opened", procedure_pattern: "gstack-review-precision", min_rate: 0.5 },
      approval: { words: "run overnight hillclimb", by: "Captain", source: "test" },
    };

    const checked = checkLoop(filled);
    expect(checked.problems).toEqual([]);
    expect(checked.frozen!.mdd).toBeLessThan(0.25);

    const stepResult = evaluateHillclimbStep({
      budget: createOvernightBudget(template.hillclimb.overnight_cap_usd),
      stepBudget: { worstCaseUsd: template.per_try_cap_usd, reserveUsd: 0 },
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      requireKnownDevUnits: true,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 18, deleted: 6 }], knobs: 1 },
      diffPolicy: {
        maxFiles: template.hillclimb.single_knob.max_files,
        maxChangedLines: template.hillclimb.single_knob.max_changed_lines,
        allowedPaths: template.hillclimb.single_knob.allowed_paths,
      },
      best: {
        primaryScore: 0.3133,
        recall: 0.3333,
        falseBlockersPerPr: 0.63,
        meanCostPerPrUsd: 2.92,
        p95LatencyMs: 60_000,
      },
      candidate: {
        primaryScore: 0.41,
        recall: 0.3333,
        falseBlockersPerPr: 0.19,
        meanCostPerPrUsd: 2.85,
        p95LatencyMs: 58_000,
      },
      decisionPolicy: {
        primaryDirection: template.hillclimb.revert_policy.primary_direction,
        minPrimaryImprovement: template.hillclimb.revert_policy.min_primary_improvement,
        maxRecallDrop: template.hillclimb.revert_policy.max_recall_drop,
        requireFalseBlockerDrop: template.hillclimb.revert_policy.require_false_blocker_drop,
        minFalseBlockerDrop: template.hillclimb.revert_policy.min_false_blocker_drop,
        maxCostSpikeRatio: template.hillclimb.revert_policy.max_cost_spike_ratio,
        maxP95LatencySpikeRatio: template.hillclimb.revert_policy.max_p95_latency_spike_ratio,
      },
    });
    expect(stepResult.budgetProjection.remainingUsd).toBe(100);
    expect(stepResult.decision.action).toBe("keep");
  });

  test("loadHillclimbTemplate refuses unfilled templates and runGuardedHillclimbStep persists cumulative $150 cap on disk", async () => {
    expectGuardError(() => loadHillclimbTemplate(templatePath), /FILL:|split_seed/);

    const filledPolicy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, split_seed: "r149-persistent-test-seed" },
    });
    expect(filledPolicy.overnight_cap_usd).toBe(150);

    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (700 + i) + "@" + sha256("p" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: filledPolicy.holdout_fraction, seed: filledPolicy.split_seed });
    const budgetPath = join(makeTemp("budget"), "overnight-budget.json");

    const best: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };

    const s1 = await runGuardedHillclimbStep({
      budgetPath,
      stepId: "try-1",
      stepBudget: { worstCaseUsd: 50, reserveUsd: 10 },
      templatePolicy: filledPolicy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      requireKnownDevUnits: true,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 15, deleted: 5 }], knobs: 1 },
      best,
      execute: async () => ({
        actualUsd: 48,
        candidate: { primaryScore: 0.38, recall: 0.3333, falseBlockersPerPr: 0.30, meanCostPerPrUsd: 2.88, p95LatencyMs: 59_000 },
      }),
    });
    expect(s1.decision.action).toBe("keep");
    expect(s1.budget.spentUsd).toBe(48);
    expect(loadOvernightBudget(budgetPath, 150).spentUsd).toBe(48);

    const s2 = await runGuardedHillclimbStep({
      budgetPath,
      stepId: "try-2",
      stepBudget: { worstCaseUsd: 55, reserveUsd: 10 },
      templatePolicy: filledPolicy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      diffSummary: { files: [{ path: "review/checklist.md", added: 10, deleted: 2 }], knobs: 1 },
      best,
      execute: async () => ({
        actualUsd: 52,
        candidate: { primaryScore: 0.40, recall: 0.30, falseBlockersPerPr: 0.20, meanCostPerPrUsd: 2.80, p95LatencyMs: 55_000 },
      }),
    });
    // Recall dropped below best (0.3333 -> 0.30): auto-revert, spend still accounted persistently ($100).
    expect(s2.decision.action).toBe("revert");
    expect(loadOvernightBudget(budgetPath, 150).spentUsd).toBe(100);

    // Step 3 requesting $55 worst-case ($100 + $55 = $155 > $150) must be refused BEFORE execute() runs.
    let executedOverCap = false;
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "try-3",
        stepBudget: { worstCaseUsd: 55, reserveUsd: 0 },
        templatePolicy: filledPolicy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 4, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => {
          executedOverCap = true;
          return { actualUsd: 1, candidate: best };
        },
      }),
    ).rejects.toThrow(HillclimbGuardError);
    expect(executedOverCap).toBe(false);

    // If execute() throws mid-flight, its reservation stays persisted on disk fail-closed.
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "try-crash",
        stepBudget: { worstCaseUsd: 40, reserveUsd: 5 },
        templatePolicy: filledPolicy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 4, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => {
          throw new Error("simulated runner crash");
        },
      }),
    ).rejects.toThrow(/simulated runner crash/);
    const afterCrash = loadOvernightBudget(budgetPath, 150);
    expect(afterCrash.spentUsd).toBe(100);
    expect(afterCrash.activeReservedUsd).toBe(45);
  });

  test("serializes overlapping concurrent runGuardedHillclimbStep updates and persists overrun spend fail-closed", async () => {
    const filledPolicy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, overnight_cap_usd: 100, split_seed: "r149-concurrent-test-seed" },
    });
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (800 + i) + "@" + sha256("c" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: filledPolicy.holdout_fraction, seed: filledPolicy.split_seed });
    const budgetPath = join(makeTemp("concurrent"), "overnight-budget.json");

    const best: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };

    // Two overlapping steps reserve before either finishes; both settlements must be preserved on disk.
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const pA = runGuardedHillclimbStep({
      budgetPath,
      stepId: "conc-a",
      stepBudget: { worstCaseUsd: 35, reserveUsd: 5 },
      templatePolicy: filledPolicy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 5, deleted: 2 }], knobs: 1 },
      best,
      execute: async () => {
        await gateA;
        return {
          actualUsd: 22.5,
          candidate: { primaryScore: 0.36, recall: 0.3333, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 2.9, p95LatencyMs: 59_000 },
        };
      },
    });
    const pB = runGuardedHillclimbStep({
      budgetPath,
      stepId: "conc-b",
      stepBudget: { worstCaseUsd: 35, reserveUsd: 5 },
      templatePolicy: filledPolicy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      diffSummary: { files: [{ path: "review/checklist.md", added: 4, deleted: 1 }], knobs: 1 },
      best,
      execute: async () => {
        releaseA();
        return {
          actualUsd: 30.25,
          candidate: { primaryScore: 0.37, recall: 0.3333, falseBlockersPerPr: 0.35, meanCostPerPrUsd: 2.9, p95LatencyMs: 58_000 },
        };
      },
    });
    await Promise.all([pA, pB]);

    const afterConcurrent = loadOvernightBudget(budgetPath, 100);
    expect(afterConcurrent.spentUsd).toBe(52.75);
    expect(afterConcurrent.activeReservedUsd).toBe(0);
    expect(afterConcurrent.reservations).toEqual({});

    // A step whose actual spend overruns the $100 cap persists the true spend, releases its reservation,
    // throws E_HILLCLIMB_GUARD, and blocks all subsequent steps.
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "overrun-step",
        stepBudget: { worstCaseUsd: 40, reserveUsd: 5 },
        templatePolicy: filledPolicy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 3, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => ({
          actualUsd: 60,
          candidate: { primaryScore: 0.4, recall: 0.3333, falseBlockersPerPr: 0.2, meanCostPerPrUsd: 2.8, p95LatencyMs: 55_000 },
        }),
      }),
    ).rejects.toThrow(HillclimbGuardError);

    const afterOverrun = loadOvernightBudget(budgetPath, 100);
    expect(afterOverrun.spentUsd).toBe(112.75);
    expect(afterOverrun.activeReservedUsd).toBe(0);
    expect(afterOverrun.reservations).toEqual({});

    // Even a $0 step is now blocked fail-closed because recorded spend exceeds the $100 cap.
    expectGuardError(() => assertOvernightBudget(afterOverrun, { worstCaseUsd: 0 }), /exceeding the \$100\.00 overnight cap/);
  });

  test("withBudgetLock reclaims dead/empty stale locks, times out on live locks, and runGuardedHillclimbStep pins holdout seed, fraction, and lock digest", async () => {
    const lockDir = makeTemp("lock-paths");
    const budgetPath = join(lockDir, "budget.json");
    const lockPath = budgetPath + ".lock";

    // Dead PID past staleMs is safely reclaimed via atomic tombstone.
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, created_at: 1 }) + "\n");
    utimesSync(lockPath, 1, 1);
    expect(withBudgetLock(budgetPath, () => "recovered-dead", { staleMs: 1 })).toBe("recovered-dead");

    // Empty/corrupt lock left by crash between open and write past staleMs is reclaimed.
    writeFileSync(lockPath, "");
    utimesSync(lockPath, 1, 1);
    expect(withBudgetLock(budgetPath, () => "recovered-empty", { staleMs: 1 })).toBe("recovered-empty");

    // Live PID lock cannot be stolen and fails closed on timeout with E_HILLCLIMB_GUARD.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, created_at: Date.now() }) + "\n");
    utimesSync(lockPath, 1, 1);
    expectGuardError(() => withBudgetLock(budgetPath, () => "never", { timeoutMs: 40, staleMs: 1 }), /timed out acquiring overnight budget lock/);
    rmSync(lockPath, { force: true });

    // Holdout lock must match template split_seed and holdout_fraction and stays pinned across steps.
    const policy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, split_seed: "r149-pin-seed-v1" },
    });
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (900 + i) + "@" + sha256("q" + i).slice(0, 12));
    const rightSplit = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r149-pin-seed-v1" });
    const wrongSeedSplit = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r149-wrong-seed" });
    const wrongFracSplit = lockHoldoutSplit(units, { holdoutFraction: 0.1, seed: "r149-pin-seed-v1" });
    const best: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };

    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "bad-seed",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: wrongSeedSplit.devUnitIds,
        holdoutLock: wrongSeedSplit.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => ({ actualUsd: 1, candidate: best }),
      }),
    ).rejects.toThrow(/seed_sha256 does not match/);

    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "bad-frac",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: wrongFracSplit.devUnitIds,
        holdoutLock: wrongFracSplit.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => ({ actualUsd: 1, candidate: best }),
      }),
    ).rejects.toThrow(/holdout lock fraction/);

    // Step 1 pins rightSplit.lock.lock_sha256 on disk.
    await runGuardedHillclimbStep({
      budgetPath,
      stepId: "pin-1",
      stepBudget: { worstCaseUsd: 10 },
      templatePolicy: policy,
      usedUnitIds: rightSplit.devUnitIds,
      holdoutLock: rightSplit.lock,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
      best,
      execute: async () => ({
        actualUsd: 5,
        candidate: { primaryScore: 0.36, recall: 0.3333, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 2.9, p95LatencyMs: 59_000 },
      }),
    });
    expect(loadOvernightBudget(budgetPath, 150).holdoutLockSha256).toBe(rightSplit.lock.lock_sha256);

    // Step 2 with a different unit universe (different lock_sha256 even with same seed/fraction) is refused mid-run.
    const otherUnits = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (950 + i) + "@" + sha256("z" + i).slice(0, 12));
    const swappedSplit = lockHoldoutSplit(otherUnits, { holdoutFraction: 0.3, seed: "r149-pin-seed-v1" });
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "pin-2-swap",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: swappedSplit.devUnitIds,
        holdoutLock: swappedSplit.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => ({ actualUsd: 5, candidate: best }),
      }),
    ).rejects.toThrow(/holdout lock changed mid-run/);
  });
});
