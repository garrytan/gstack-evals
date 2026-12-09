import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradeFile } from "../../scripts/workbench/review-units-grader-v2.ts";
import {
  assertHoldoutUntouched,
  assertOvernightBudget,
  bindLockedCommandGrader,
  checkSingleKnobDiff,
  createOvernightBudget,
  decideHillclimbStep,
  DEFAULT_OVERNIGHT_CAP_USD,
  evaluateHillclimbStep,
  GraderLockError,
  HillclimbGuardError,
  loadHillclimbTemplate,
  loadOvernightBudget,
  lockHoldoutSplit,
  mergeGraderLockConfig,
  parseGitNumstat,
  parseHillclimbTemplate,
  reserveOvernightStep,
  runGuardedHillclimbStep as rawRunGuardedHillclimbStep,
  settleOvernightStep,
  verifyGraderLock,
  verifyHoldoutLock,
  withBudgetLock,
  type GraderLockExec,
  type HillclimbMetrics,
} from "../../src/workbench/hillclimb.ts";

const tempDirs: string[] = [];
const makeTemp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-hc-" + label + "-"));
  tempDirs.push(dir);
  return dir;
};
function unlockTree(path: string): void {
  if (!existsSync(path)) return;
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) unlockTree(join(path, name));
  } else if (st.isFile()) {
    chmodSync(path, 0o600);
  }
}
afterAll(() => {
  for (const d of tempDirs) {
    unlockTree(d);
    rmSync(d, { recursive: true, force: true });
  }
});
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import type { ArmRequest, ArmRunner, ArmSession } from "../../src/workbench/arms.ts";
import { readLog } from "../../src/workbench/log.ts";
import { checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";
import { graduate, loopPaths, openLoop, runHillclimbTry, runTry, showLog, type LoopDeps } from "../../src/workbench/ops.ts";
import { mockOkPreflightFetch, mockOkPreflightSelftest, STUB_PREFLIGHT_ENV } from "./helpers.ts";

const runGuardedHillclimbStep: typeof rawRunGuardedHillclimbStep = (input) =>
  rawRunGuardedHillclimbStep({
    models: ["claude-opus-5-5"],
    env: STUB_PREFLIGHT_ENV,
    preflightFetch: mockOkPreflightFetch,
    preflightSelftest: mockOkPreflightSelftest,
    ...input,
  });
import { loopConfig } from "./helpers.ts";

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
    expect((template.hillclimb.baseline_reference as Record<string, unknown>).gstack_sha).toBe(
      "0d0b83de2ab3ce6ee4024495d66f799bc181bc82",
    );
    expect((template.hillclimb.baseline_reference as Record<string, unknown>).report_gstack_sha).toBe(
      "679b8829215faa7f7462b164fd87f9e53834b387",
    );
    expect(template.skill.base_sha).toContain("0d0b83de2ab3ce6ee4024495d66f799bc181bc82");
    expect(String((template.hillclimb as Record<string, unknown>).single_knob_note ?? "")).toContain("review/checklist.md");
    expect(String((template.hillclimb as Record<string, unknown>).single_knob_note ?? "")).toContain("review/SKILL.md.tmpl");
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
      skill: { ...template.skill, base_sha: "0d0b83de2ab3ce6ee4024495d66f799bc181bc82" },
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
    // Opus 5.5 allowance >= $9.00 and try cap >= $45.00: try 0 sequential lease sum is $153 ($18 smoke + 3 x $45),
    // expected seeding is $96.80, and steady-state try worst case is $45 ($141.80 expected cold-start + 1 step <= $150).
    expect(template.session_allowance_usd).toBeGreaterThanOrEqual(9);
    expect(template.per_try_cap_usd).toBeGreaterThanOrEqual(45);
    expect(checked.frozen!.smoke_micros).toBe(18_000_000);
    expect(checked.frozen!.seeding_worst_micros).toBe(153_000_000);
    expect(checked.frozen!.seeding_expected_micros).toBe(96_800_000);
    expect(checked.frozen!.try_worst_micros).toBe(45_000_000);
    expect(checked.frozen!.seeding_expected_micros! + checked.frozen!.try_worst_micros).toBeLessThanOrEqual(
      template.hillclimb.overnight_cap_usd * 1_000_000,
    );

    const neonChecked = checkLoop({
      ...filled,
      models: [{ id: "google/gemini-4-neon", host: "claude" }],
    });
    expect(neonChecked.problems).toEqual([]);
    expect(neonChecked.frozen!.seeding_worst_micros).toBe(153_000_000);
    expect(neonChecked.frozen!.seeding_expected_micros).toBe(96_800_000);
    expect(neonChecked.frozen!.try_worst_micros).toBe(45_000_000);

    const multiRepoChecked = checkLoop({
      ...filled,
      runner: {
        ...filled.runner,
        sources: ["garrytan/gstack=/src/gstack", "honojs/hono=/src/hono", "colinhacks/zod=/src/zod", "fastapi/fastapi=/src/fastapi"],
        base_branches: ["honojs/hono=main", "colinhacks/zod=main", "fastapi/fastapi=master"],
        installs: ["honojs/hono=bun install --frozen-lockfile", "colinhacks/zod=pnpm install --frozen-lockfile", "fastapi/fastapi=uv sync --frozen"],
        tests: ["garrytan/gstack=true", "honojs/hono=true", "colinhacks/zod=true", "fastapi/fastapi=true"],
      } as LoopConfig["runner"],
    });
    expect(multiRepoChecked.problems).toEqual([]);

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
    expect(stepResult.budgetProjection.remainingUsd).toBe(105);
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

  test("requireKnownDevUnits defaults to true, stale-lock release verifies token/inode ownership, and settled stepId is crash-retry idempotent", async () => {
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (1000 + i) + "@" + sha256("def" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r149-default-strict-seed" });
    const unknownUnit = "garrytan/gstack#9999@" + sha256("unknown").slice(0, 12);

    // Default behavior rejects unknown unit IDs without explicitly passing requireKnownDevUnits: true.
    expectGuardError(() => assertHoldoutUntouched([...split.devUnitIds, unknownUnit], split.lock), /outside the locked dev split/);
    expect(() => assertHoldoutUntouched([...split.devUnitIds, unknownUnit], split.lock, { requireKnownDevUnits: false })).not.toThrow();

    const policy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, split_seed: "r149-default-strict-seed" },
    });
    const budgetPath = join(makeTemp("idempotent"), "budget.json");
    const best: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };

    // runGuardedHillclimbStep rejects unknown units by default.
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "unknown-unit-step",
        stepBudget: { worstCaseUsd: 10 },
        templatePolicy: policy,
        usedUnitIds: [...split.devUnitIds, unknownUnit],
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => ({ actualUsd: 1, candidate: best }),
      }),
    ).rejects.toThrow(/outside the locked dev split/);

    // Ownership-verified lock release never unlinks another live holder's replacement lock.
    const lockPath = budgetPath + ".lock";
    let replacementIno = 0;
    withBudgetLock(budgetPath, () => {
      const payload = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; token: string };
      expect(payload.pid).toBe(process.pid);
      expect(typeof payload.token).toBe("string");
      expect(payload.token.length).toBeGreaterThanOrEqual(16);
      // Simulate another holder taking over lockPath with a brand-new inode + token.
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "other-holder-token", created_at: Date.now() }) + "\n");
      replacementIno = statSync(lockPath).ino;
    });
    expect(existsSync(lockPath)).toBe(true);
    expect(statSync(lockPath).ino).toBe(replacementIno);
    rmSync(lockPath, { force: true });
    expect(existsSync(lockPath + ".reclaim")).toBe(false);

    // Crash-retry idempotency: settling an already-settled stepId with the same amount is a no-op;
    // conflicting amounts or re-running the same stepId fail closed without double-charging.
    let state = createOvernightBudget(150);
    state = reserveOvernightStep(state, "step-idem-1", { worstCaseUsd: 25 });
    state = settleOvernightStep(state, "step-idem-1", 18.5);
    expect(state.spentUsd).toBe(18.5);
    expect(state.settledSteps?.["step-idem-1"]).toBe(18.5);
    const idempotentAgain = settleOvernightStep(state, "step-idem-1", 18.5);
    expect(idempotentAgain.spentUsd).toBe(18.5);
    expectGuardError(() => settleOvernightStep(state, "step-idem-1", 19), /conflicting settlement/);
    expectGuardError(() => reserveOvernightStep(state, "step-idem-1", { worstCaseUsd: 10 }), /already settled/);

    // runGuardedHillclimbStep persists settledSteps on disk and refuses duplicate stepId BEFORE execute() runs.
    let calls = 0;
    await runGuardedHillclimbStep({
      budgetPath,
      stepId: "disk-idem-1",
      stepBudget: { worstCaseUsd: 20 },
      templatePolicy: policy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split.lock,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 3, deleted: 1 }], knobs: 1 },
      best,
      execute: async () => {
        calls++;
        return {
          actualUsd: 12.25,
          candidate: { primaryScore: 0.36, recall: 0.3333, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 2.9, p95LatencyMs: 59_000 },
        };
      },
    });
    expect(calls).toBe(1);
    expect(loadOvernightBudget(budgetPath, 150).settledSteps?.["disk-idem-1"]).toBe(12.25);

    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "disk-idem-1",
        stepBudget: { worstCaseUsd: 20 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 3, deleted: 1 }], knobs: 1 },
        best,
        execute: async () => {
          calls++;
          return { actualUsd: 12.25, candidate: best };
        },
      }),
    ).rejects.toThrow(/already settled/);
    expect(calls).toBe(1);
    expect(loadOvernightBudget(budgetPath, 150).spentUsd).toBe(12.25);
  });

  test("workbench ops wires hillclimb guards: openLoop validates policy, bare runTry fails closed, runHillclimbTry enforces $150 cap and writes auto-revert corrections", async () => {
    const dir = makeTemp("ops-hillclimb");
    const record = join(dir, "record");
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (1100 + i) + "@" + sha256("ops" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r149-ops-wiring-seed" });
    const hillclimbPolicy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, split_seed: "r149-ops-wiring-seed" },
    });

    const baseCfg = loopConfig();
    const BASE_SHA = baseCfg.skill.base_sha;
    const KEEP_SHA = "a".repeat(40);
    const REVERT_SHA = "b".repeat(40);
    const PLAN = "tighten review blocker bar|keep as new best if recall holds|keep if ci_low > 0";

    const cfg = {
      ...loopConfig({
        loop_id: "hc-ops-1",
        ledger: { item: "loop-hc-ops-1" },
        models: [{ id: "claude-opus-5-5", host: "claude" }],
        runner: { ...baseCfg.runner, units: split.devUnitIds } as LoopConfig["runner"],
        per_try_cap_usd: 35,
        session_allowance_usd: 3.5,
        smoke_session_usd: 1.0,
        baseline_seeding: "per-arm",
        dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
        heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
      }),
      hillclimb: hillclimbPolicy,
    };

    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 150 * 1_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });

    // openLoop refuses an invalid/unfilled hillclimb block fail-closed.
    const badCfgPath = join(dir, "bad-loop.json");
    writeFileSync(badCfgPath, JSON.stringify({ ...cfg, hillclimb: { ...hillclimbPolicy, split_seed: "FILL: seed" } }));
    const badErr: string[] = [];
    const badDeps: LoopDeps = {
      root: dir,
      record,
      ledger: join(dir, "ledger.sqlite"),
      local: () => null,
      runner: () => {
        throw new Error("should not run");
      },
      out: () => {},
      err: (s) => badErr.push(s),
    };
    expect(openLoop(badCfgPath, join(dir, "loops"), badDeps)).toBe(2);
    expect(badErr.some((l) => l.includes("E_HILLCLIMB_GUARD"))).toBe(true);

    // Build an in-process fake ArmRunner that returns strictly improving scalar scores:
    // BASE_SHA: 2/14 pass; KEEP_SHA: 8/14 pass; REVERT_SHA: 13/14 pass (so compare's scalar gate says "keep" on BOTH try 1 and try 2).
    // That specifically proves runHillclimbTry's multi-metric revert overrides a scalar keep when recall/false-blockers regress!
    const fakeRunner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake-run", req.dir]],
      async run(req: ArmRequest): Promise<ArmSession[]> {
        mkdirSync(req.dir, { recursive: true });
        const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const [i, task] of req.tasks.entries()) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                rows.push({ kind: "reserve", id, usd_micros: 2_000_000 }, { kind: "settle", id, usd_micros: 500_000 });
                const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(transcript, a.role === "none" ? "plain run" : "opened the skill; PROCEDURE ran");
                const value = a.sha === "d".repeat(40) ? 1 : a.sha === REVERT_SHA ? (i < 13 ? 1 : 0) : a.sha === KEEP_SHA ? (i < 8 ? 1 : 0) : i < 2 ? 1 : 0;
                sessions.push({
                  model: m.id,
                  arm: a.role,
                  task,
                  trial,
                  value,
                  failure: null,
                  opened: a.role !== "none",
                  procedure: null,
                  transcript,
                  files: [transcript],
                });
              }
            }
          }
        }
        writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = {
      root: dir,
      record,
      ledger: join(dir, "ledger.sqlite"),
      local: () => null,
      runner: () => fakeRunner,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    };

    const cfgPath = join(dir, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg));
    expect(openLoop(cfgPath, join(dir, "loops"), deps)).toBe(0);
    const loopDir = join(dir, "loops", cfg.skill.name, cfg.loop_id);

    // Bare runTry MUST fail closed on a hillclimb-configured loop.
    expect(await runTry(loopDir, { skill_sha: BASE_SHA, plan: PLAN }, deps)).toBe(2);
    expect(err.at(-1)).toContain("E_HILLCLIMB_GUARD");

    const best0: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };

    // Try 0 via runHillclimbTry seeds the baseline and persists its actual spend to hillclimb-budget.json.
    const t0 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: BASE_SHA, plan: "how noisy is one try|sets noise floor|keep if delta > noise" },
        holdoutLock: split.lock,
      },
      deps,
    );
    expect(t0.exit).toBe(0);
    expect(t0.guarded).toBeUndefined();
    const budgetPath = join(loopDir, "hillclimb-budget.json");
    const afterT0 = loadOvernightBudget(budgetPath, 150);
    expect(afterT0.spentUsd).toBeGreaterThan(0);
    expect(afterT0.holdoutLockSha256).toBe(split.lock.lock_sha256);

    // Try 1: candidate improves primary AND drops false blockers with recall intact -> kept!
    const keptMetrics: HillclimbMetrics = {
      primaryScore: 0.42,
      recall: 0.3333,
      falseBlockersPerPr: 0.25,
      meanCostPerPrUsd: 2.85,
      p95LatencyMs: 58_000,
    };
    const t1 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: KEEP_SHA, plan: PLAN },
        stepId: "ops-try-1",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 12, deleted: 4 }], knobs: 1 },
        best: best0,
        extractMetrics: () => keptMetrics,
      },
      deps,
    );
    expect(t1.exit).toBe(0);
    expect(t1.guarded?.decision.action).toBe("keep");
    out.length = 0;
    expect(showLog(loopDir, deps)).toBe(0);
    expect(out.at(-1)).toContain("current best " + KEEP_SHA);

    // Try 2: scalar primary rises (so compare writes outcome="keep"), BUT recall drops (0.3333 -> 0.20)
    // -> runHillclimbTry auto-reverts via a hash-chained correction row and restores best to KEEP_SHA!
    const t2 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: REVERT_SHA, plan: PLAN },
        stepId: "ops-try-2",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 8, deleted: 2 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => ({
          primaryScore: 0.45,
          recall: 0.2,
          falseBlockersPerPr: 0.15,
          meanCostPerPrUsd: 2.8,
          p95LatencyMs: 55_000,
        }),
      },
      deps,
    );
    expect(t2.exit).toBe(0);
    expect(t2.guarded?.decision.action).toBe("revert");
    out.length = 0;
    expect(showLog(loopDir, deps)).toBe(0);
    expect(out.at(-1)).toContain("current best " + KEEP_SHA);

    const logRows = readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive);
    expect(logRows.some((r) => r.kind === "correction" && r.hillclimb_action === "keep" && r.try === 1 && r.best_after === KEEP_SHA)).toBe(true);
    expect(logRows.some((r) => r.kind === "correction" && r.hillclimb_action === "revert" && r.try === 2 && r.best_after === KEEP_SHA)).toBe(true);

    // Graduate refuses reverted try 2 (only kept, non-reverted tries may graduate).
    expect(graduate(loopDir, 2, join(dir, "draft-try-2.md"), deps)).toBe(2);
    expect(err.at(-1)).toContain("auto-reverted by the hillclimb policy");

    // Accepted try 1 passes the hillclimb guard check in graduate (only reaches MDD sizing because 6 holdout units < needed;
    // a loop with enough holdout units graduates exit 0 cleanly, verified below).
    expect(graduate(loopDir, 1, join(dir, "draft-try-1.md"), deps)).toBe(2);
    expect(err.at(-1)).toStartWith("E_LOOP_GRADUATE_MDD");

    // Pre-spend refusal (transient pin/port busy before writing plan row) releases reservation cleanly for same-stepId retry.
    const preSpendBudgetBefore = loadOvernightBudget(budgetPath, 150);
    let failPreflight = true;
    const retryDeps: LoopDeps = {
      ...deps,
      runner: () => ({
        ...fakeRunner,
        preflight: () => (failPreflight ? "transient port busy" : null),
      }),
    };
    const transientRes = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: "e".repeat(40), plan: PLAN },
        stepId: "ops-transient-retry",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      retryDeps,
    );
    expect(transientRes.exit).toBe(2);
    const afterTransient = loadOvernightBudget(budgetPath, 150);
    expect(afterTransient.activeReservedUsd).toBe(0);
    expect(afterTransient.spentUsd).toBe(preSpendBudgetBefore.spentUsd);
    expect(afterTransient.settledSteps?.["ops-transient-retry"]).toBeUndefined();
    failPreflight = false;

    // Retrying the exact same stepId after pre-spend release works cleanly without duplicate-reservation error.

    // Positive graduation test on a 100-unit split (30 holdout units) proving accepted hillclimb try 1 graduates exit 0.
    const bigUnits = Array.from({ length: 100 }, (_, i) => "garrytan/gstack#" + (2000 + i) + "@" + sha256("big" + i).slice(0, 12));
    const bigSplit = lockHoldoutSplit(bigUnits, { holdoutFraction: 0.3, seed: "r149-grad-pass-seed" });
    const bigDev = bigSplit.devUnitIds.slice(0, 14);
    const bigSubLock = lockHoldoutSplit([...bigDev, ...bigSplit.holdoutUnitIds], {
      holdoutFraction: 30 / 44,
      seed: "r149-grad-pass-seed",
    });
    const bigPolicy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, holdout_fraction: bigSubLock.lock.holdout_fraction, split_seed: "r149-grad-pass-seed" },
    });
    const bigCfg = {
      ...loopConfig({
        loop_id: "hc-ops-grad",
        ledger: { item: "loop-hc-ops-grad" },
        models: [{ id: "claude-opus-5-5", host: "claude" }],
        runner: { ...baseCfg.runner, units: bigSubLock.devUnitIds } as LoopConfig["runner"],
        per_try_cap_usd: 35,
        session_allowance_usd: 3.5,
        smoke_session_usd: 1.0,
        baseline_seeding: "per-arm",
        decision: { min_effect: 0.4, sd_conservative: 0.3, keep: "per-model" },
        dev_slice: { tasks: bigSubLock.devUnitIds, task_digests: bigSubLock.lock.dev_unit_digests },
        heldout_slice: { tasks: bigSubLock.lock.holdout_count, task_digests: bigSubLock.lock.holdout_unit_digests },
      }),
      hillclimb: bigPolicy,
    };
    recordApproval(record, {
      action: "init",
      item: bigCfg.ledger.item,
      cap_micros: 150 * 1_000_000,
      quotes: [bigCfg.approval],
      admission: "warn",
    });
    const bigCfgPath = join(dir, "big-loop.json");
    writeFileSync(bigCfgPath, JSON.stringify(bigCfg));
    expect(openLoop(bigCfgPath, join(dir, "loops"), deps)).toBe(0);
    const bigLoopDir = join(dir, "loops", bigCfg.skill.name, bigCfg.loop_id);
    expect(
      (
        await runHillclimbTry(
          bigLoopDir,
          { tryArgs: { skill_sha: BASE_SHA, plan: "how noisy is one try|sets noise floor|keep if delta > noise" }, holdoutLock: bigSubLock.lock },
          deps,
        )
      ).exit,
    ).toBe(0);
    expect(
      (
        await runHillclimbTry(
          bigLoopDir,
          {
            tryArgs: { skill_sha: KEEP_SHA, plan: PLAN },
            stepId: "big-try-1",
            holdoutLock: bigSubLock.lock,
            diffSummary: { files: [{ path: "review/SKILL.md", added: 8, deleted: 2 }], knobs: 1 },
            best: best0,
            extractMetrics: () => keptMetrics,
          },
          deps,
        )
      ).exit,
    ).toBe(0);
    const gradDraft = join(dir, "grad-try-1.md");
    expect(graduate(bigLoopDir, 1, gradDraft, deps)).toBe(0);
    expect(existsSync(gradDraft)).toBe(true);

    // Duplicate stepId is refused fail-closed before running any sessions.
    const NEXT_SHA = "c".repeat(40);
    const dup = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: NEXT_SHA, plan: PLAN },
        stepId: "ops-try-1",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      deps,
    );
    expect(dup.exit).toBe(2);
    expect(dup.error).toContain("already settled");

    // Step whose worst-case + reserve crosses the $150 overnight cap fails closed BEFORE running any sessions.
    const overCap = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: NEXT_SHA, plan: PLAN },
        stepId: "ops-try-overcap",
        reserveUsd: 120,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      deps,
    );
    expect(overCap.exit).toBe(2);
    expect(overCap.error).toContain("overnight cap");

    // If extractMetrics throws AFTER runTryLocked writes a scalar keep row, the candidate must stay
    // pending (fail-closed): best remains KEEP_SHA, keeps stays 1, and graduate refuses try 3.
    const FAIL_EXTRACT_SHA = "d".repeat(40);
    await expect(
      runHillclimbTry(
        loopDir,
        {
          tryArgs: { skill_sha: FAIL_EXTRACT_SHA, plan: PLAN },
          stepId: "ops-try-3-extract-fail",
          holdoutLock: split.lock,
          diffSummary: { files: [{ path: "review/SKILL.md", added: 4, deleted: 1 }], knobs: 1 },
          best: keptMetrics,
          extractMetrics: () => {
            throw new Error("recall grader unavailable");
          },
        },
        deps,
      ),
    ).rejects.toThrow(/recall grader unavailable/);

    // extractMetrics throw must settle actual spend (no leaked reservation) AND clear pending-keep fail-closed.
    const afterExtractFail = loadOvernightBudget(budgetPath, 150);
    expect(afterExtractFail.activeReservedUsd).toBe(0);
    expect(afterExtractFail.reservations?.["ops-try-3-extract-fail"]).toBeUndefined();
    expect(afterExtractFail.settledSteps?.["ops-try-3-extract-fail"]).toBeGreaterThan(0);
    const rowsAfterExtractFail = readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive);
    expect(
      rowsAfterExtractFail.some(
        (r) =>
          r.kind === "correction" &&
          r.try === 3 &&
          r.hillclimb_action === "error" &&
          r.best_after === KEEP_SHA,
      ),
    ).toBe(true);

    out.length = 0;
    expect(showLog(loopDir, deps)).toBe(0);
    expect(out.at(-1)).toContain("keeps 1");
    expect(out.at(-1)).toContain("current best " + KEEP_SHA);
    expect(graduate(loopDir, 3, join(dir, "draft-try-3.md"), deps)).toBe(2);
    expect(err.at(-1)).toContain("no completed hillclimb guard acceptance");

    // Verify retry of released pre-spend stepId settles known smoke spend cleanly, AND verify a failed
    // spend.settle() (spent_micros: null, unknown_micros: null) keeps its full reservation held fail-closed.
    const smokeFailDeps: LoopDeps = {
      ...deps,
      runner: () => ({
        ...fakeRunner,
        async run(req: ArmRequest): Promise<ArmSession[]> {
          const sessions = await fakeRunner.run(req);
          if (req.tasks.length === 1) {
            return sessions.map((x) => ({ ...x, failure: "upstream" as const, value: null }));
          }
          return sessions;
        },
      }),
    };
    const budgetBeforeRetry = loadOvernightBudget(budgetPath, 150);
    const smokeFailRes = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: "e".repeat(40), plan: PLAN },
        stepId: "ops-transient-retry",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      smokeFailDeps,
    );
    expect(smokeFailRes.exit).toBe(2);
    const afterKnownIncomplete = loadOvernightBudget(budgetPath, 150);
    expect(afterKnownIncomplete.activeReservedUsd).toBe(budgetBeforeRetry.activeReservedUsd);
    expect(afterKnownIncomplete.spentUsd).toBeGreaterThan(budgetBeforeRetry.spentUsd);
    expect(afterKnownIncomplete.settledSteps?.["ops-transient-retry"]).toBeGreaterThan(0);

    // When spend.settle() fails (no l1.jsonl -> spent_micros: null, unknown_micros: null), spendKnown MUST
    // be false so the full $35 reservation stays held on disk fail-closed.
    const unsettledLedgerDeps: LoopDeps = {
      ...deps,
      runner: () => ({
        ...fakeRunner,
        async run(req: ArmRequest): Promise<ArmSession[]> {
          mkdirSync(req.dir, { recursive: true });
          return [];
        },
      }),
    };
    const beforeUnsettled = loadOvernightBudget(budgetPath, 150);
    const unsettledRes = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: "f".repeat(40), plan: PLAN },
        stepId: "ops-settle-failed",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      unsettledLedgerDeps,
    );
    expect(unsettledRes.exit).toBe(2);
    const afterUnsettled = loadOvernightBudget(budgetPath, 150);
    expect(afterUnsettled.spentUsd).toBe(beforeUnsettled.spentUsd);
    expect(afterUnsettled.activeReservedUsd).toBe(beforeUnsettled.activeReservedUsd + 35);
    expect(afterUnsettled.reservations?.["ops-settle-failed"]).toBe(35);
    expect(afterUnsettled.settledSteps?.["ops-settle-failed"]).toBeUndefined();

    // Retrying that same still-active stepId must fail closed BEFORE execute() WITHOUT releasing the held reservation.
    const dupActiveRes = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: "f".repeat(40), plan: PLAN },
        stepId: "ops-settle-failed",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }], knobs: 1 },
        best: keptMetrics,
        extractMetrics: () => keptMetrics,
      },
      deps,
    );
    expect(dupActiveRes.exit).toBe(2);
    expect(dupActiveRes.error).toContain("duplicate active reservation");
    const afterDupActive = loadOvernightBudget(budgetPath, 150);
    expect(afterDupActive.reservations?.["ops-settle-failed"]).toBe(35);
    expect(afterDupActive.activeReservedUsd).toBe(afterUnsettled.activeReservedUsd);
  }, 30_000);

  test("accepted hill-climb keep caches/promotes candidate as best (with promoted cells.ndjson compatible with review-units-grader-v2) and aligns non-keep return action", async () => {
    const dir = makeTemp("promote-and-align");
    const record = join(dir, "record");
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (3100 + i) + "@" + sha256("pa" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r149-promote-align-seed" });
    const hillclimbPolicy = parseHillclimbTemplate({
      ...template,
      hillclimb: { ...template.hillclimb, split_seed: "r149-promote-align-seed" },
    });

    const baseCfg = loopConfig();
    const BASE_SHA = baseCfg.skill.base_sha;
    const KEEP_SHA = "1".repeat(40);
    const NON_KEEP_SHA = "2".repeat(40);
    const NEXT_SHA = "3".repeat(40);
    const PLAN = "reduce false blockers|keep if recall holds and F1 rises|keep if ci_low > 0";

    // Write a real review-units suite matching the 14 dev units so we can prove review-units-grader-v2 scores promoted journals.
    const suitePath = join(dir, "dev-suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify({
        id: "hc-promote-dev",
        units: split.devUnitIds.map((id, i) => ({
          id,
          repo: "garrytan/gstack",
          pr: 3100 + i,
          blockers: [{ id: "b-" + i, paths: ["src/a.ts"], file: "src/a.ts", line: 10, counts: "blocking" }],
        })),
      }),
    );

    // Use the exact production template budget ($2.20 smoke_session_usd / $35 per_try_cap_usd):
    // if KEEP_SHA were NOT promoted to the best cache on try 1, try 2 would attempt 2 arms ($66 > $35) and fail E_LOOP_TRY_CAP!
    const cfg = {
      ...loopConfig({
        loop_id: "hc-promote-1",
        ledger: { item: "loop-hc-promote-1" },
        models: [{ id: "claude-opus-5-5", host: "claude" }],
        runner: { ...baseCfg.runner, units: split.devUnitIds } as LoopConfig["runner"],
        per_try_cap_usd: 35,
        session_allowance_usd: 3.5,
        smoke_session_usd: 2.2,
        baseline_seeding: "per-arm",
        dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
        heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
      }),
      hillclimb: hillclimbPolicy,
    };
    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 150 * 1_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });

    const armCalls: Array<{ arms: string[]; tasks: number }> = [];
    const fakeRunner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture-pa",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake-run", req.dir]],
      async run(req: ArmRequest): Promise<ArmSession[]> {
        armCalls.push({ arms: req.arms.map((a) => a.role), tasks: req.tasks.length });
        mkdirSync(req.dir, { recursive: true });
        const ledgerRows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const journalRows: object[] = [];
        const journalPath = join(req.dir, "cells.ndjson");
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const [i, task] of req.tasks.entries()) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                ledgerRows.push({ kind: "reserve", id, usd_micros: 1_000_000 }, { kind: "settle", id, usd_micros: 400_000 });
                const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(transcript, a.role === "none" ? "plain run" : "opened the skill; PROCEDURE ran");
                // BASE_SHA: 1/14; KEEP_SHA: 8/14 (clear keep); NON_KEEP_SHA: 1/14 (scalar revert); NEXT_SHA: 14/14 (clear keep over 8/14).
                const hit =
                  a.sha === NEXT_SHA
                    ? true
                    : a.sha === KEEP_SHA
                      ? i < 8
                      : i < 1;
                journalRows.push({
                  cell: { model: m.id, arm: a.role, unit: task, pass: trial },
                  parse: {
                    kind: "findings",
                    findings: hit ? [{ file: "src/a.ts", line: 10, severity: "CRITICAL" }] : [],
                  },
                });
                sessions.push({
                  model: m.id,
                  arm: a.role,
                  task,
                  trial,
                  value: hit ? 1 : 0,
                  failure: null,
                  opened: a.role !== "none",
                  procedure: null,
                  transcript,
                  files: [journalPath, transcript],
                });
              }
            }
          }
        }
        writeFileSync(journalPath, journalRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        writeFileSync(join(req.dir, "l1.jsonl"), ledgerRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = {
      root: dir,
      record,
      ledger: join(dir, "ledger.sqlite"),
      local: () => null,
      runner: () => fakeRunner,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    };

    const cfgPath = join(dir, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg));
    expect(openLoop(cfgPath, join(dir, "loops"), deps)).toBe(0);
    const loopDir = join(dir, "loops", cfg.skill.name, cfg.loop_id);

    const best0: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };
    const kept1Metrics: HillclimbMetrics = {
      primaryScore: 0.44,
      recall: 0.36,
      falseBlockersPerPr: 0.22,
      meanCostPerPrUsd: 2.8,
      p95LatencyMs: 58_000,
    };
    const evenBetterMetrics: HillclimbMetrics = {
      primaryScore: 0.52,
      recall: 0.4,
      falseBlockersPerPr: 0.14,
      meanCostPerPrUsd: 2.7,
      p95LatencyMs: 56_000,
    };

    // Try 0 seeds baseline (none + best cached).
    const t0 = await runHillclimbTry(
      loopDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" }, holdoutLock: split.lock },
      deps,
    );
    expect(t0.exit).toBe(0);

    // Try 1: KEEP_SHA wins BOTH scalar compare and multi-metric guard -> promoted AND cached as best!
    armCalls.length = 0;
    const t1 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: KEEP_SHA, plan: PLAN },
        stepId: "pa-try-1",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 8, deleted: 0 }], knobs: 1 },
        best: best0,
        extractMetrics: () => kept1Metrics,
      },
      deps,
    );
    expect(t1.exit).toBe(0);
    expect(t1.guarded?.decision.action).toBe("keep");
    expect(armCalls).toEqual([
      { arms: ["candidate"], tasks: 1 },
      { arms: ["candidate"], tasks: 14 },
    ]);

    // Verify the promoted cache entry's cells.ndjson actually grades cleanly under real review-units-grader-v2!
    const cacheDir = loopPaths(loopDir).cache;
    const { readdirSync } = await import("node:fs");
    const promotedEntryFile = readdirSync(cacheDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(cacheDir, f), "utf8")) as { role: string; try: number; sessions: ArmSession[] })
      .find((entry) => entry.role === "best" && entry.try === 1);
    expect(promotedEntryFile).toBeDefined();
    expect(promotedEntryFile!.sessions).toHaveLength(14);
    expect(promotedEntryFile!.sessions.every((s) => s.arm === "best")).toBe(true);
    const sessionsJsonl = join(dir, "promoted-sessions.jsonl");
    const scoresJsonl = join(dir, "promoted-scores.jsonl");
    writeFileSync(sessionsJsonl, promotedEntryFile!.sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
    expect(gradeFile(suitePath, sessionsJsonl, scoresJsonl, 25, { mode: "f1" })).toBe(14);
    const gradedRows = readFileSync(scoresJsonl, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { arm: string; value: number });
    expect(gradedRows.every((r) => r.arm === "best")).toBe(true);
    expect(gradedRows.filter((r) => r.value === 1)).toHaveLength(8);

    // Try 2 (1(b) + 1(a)): NON_KEEP_SHA loses scalar compare (1/14 vs 10/14 -> outcome="revert"),
    // EVEN THOUGH extractMetrics returns improving metrics!
    // Must reuse promoted KEEP_SHA best cache (ONLY runs candidate -> fits $35 cap at $2.20/session!)
    // AND return action === "revert" aligned with resultRow.outcome (never contradictory "keep")!
    armCalls.length = 0;
    out.length = 0;
    const t2 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: NON_KEEP_SHA, plan: PLAN },
        stepId: "pa-try-2-nonkeep",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 6, deleted: 1 }], knobs: 1 },
        best: kept1Metrics,
        extractMetrics: () => evenBetterMetrics,
      },
      deps,
    );
    expect(t2.exit).toBe(0);
    expect(armCalls).toEqual([
      { arms: ["candidate"], tasks: 1 },
      { arms: ["candidate"], tasks: 14 },
    ]);
    expect(t2.guarded?.decision.action).toBe("revert");
    expect(t2.guarded?.decision.reasons[0]).toContain("workbench compare outcome was revert");
    expect(out.at(-1)).toContain("pa-try-2-nonkeep: revert");
    const t2Row = readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive)
      .filter((r) => r.kind === "result" && r.try === 2)
      .at(-1) as Record<string, unknown>;
    expect(t2Row.outcome).toBe("revert");
    expect((t2Row.models as Array<{ best_reused: boolean; none_reused: boolean }>)[0]).toMatchObject({
      best_reused: true,
      none_reused: true,
    });

    // NON_KEEP_SHA must NOT have been promoted to best or cached as best; Try 3 still compares against cached KEEP_SHA!
    armCalls.length = 0;
    const t3 = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: NEXT_SHA, plan: PLAN },
        stepId: "pa-try-3",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 4, deleted: 0 }], knobs: 1 },
        best: kept1Metrics,
        extractMetrics: () => evenBetterMetrics,
      },
      deps,
    );
    expect(t3.exit).toBe(0);
    expect(t3.guarded?.decision.action).toBe("keep");
    expect(armCalls).toEqual([
      { arms: ["candidate"], tasks: 1 },
      { arms: ["candidate"], tasks: 14 },
    ]);
    out.length = 0;
    expect(showLog(loopDir, deps)).toBe(0);
    expect(out.at(-1)).toContain("current best " + NEXT_SHA);
  }, 30_000);
});

describe("immutable grader lock verification (gstack-eval-plan verify-grader, R152)", () => {
  const validManifest = sha256("manifest-v1");
  const altManifest = sha256("manifest-v2");

  function expectGraderLockError(fn: () => unknown, pattern?: RegExp): void {
    let caught: unknown = null;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GraderLockError);
    expect((caught as GraderLockError).code).toBe("E_GRADER_LOCK");
    if (pattern) expect((caught as Error).message).toMatch(pattern);
  }

  test("verifyGraderLock accepts clean gstack-eval-plan JSON and alias lock_sha256 JSON, and fails closed on tamper/drift/missing/invalid output", () => {
    const dir = makeTemp("verify-grader-unit");
    const lockPath = join(dir, "grader.lock.json");
    const roDir = join(dir, "grader-ro");
    const seenArgvs: string[][] = [];

    // 1. Clean real gstack-eval-plan JSON shape ({ ok: true, status: "ok", manifest_sha256, file_count, violations: [] }).
    const cleanExec: GraderLockExec = (argv) => {
      seenArgvs.push([...argv]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: "ok",
          file_count: 2,
          manifest_sha256: validManifest,
          lock_path: lockPath,
          materialized_dir: roDir,
          violations: [],
        }),
        stderr: "",
      };
    };
    const verified = verifyGraderLock(
      { lock_path: lockPath, expect_manifest_sha256: validManifest, materialized_dir: roDir },
      { exec: cleanExec, cwd: dir },
    );
    expect(verified).toEqual({
      status: "ok",
      lock_sha256: validManifest,
      manifest_sha256: validManifest,
      file_count: 2,
      lock_path: lockPath,
      materialized_dir: roDir,
    });
    expect(seenArgvs[0]).toContain("verify-grader");
    expect(seenArgvs[0]).toContain("--lock");
    expect(seenArgvs[0]).toContain(lockPath);
    expect(seenArgvs[0]).toContain("--materialized");
    expect(seenArgvs[0]).toContain(roDir);
    expect(seenArgvs[0]).toContain("--expect-manifest");
    expect(seenArgvs[0]).toContain(validManifest);
    expect(seenArgvs[0]).toContain("--check-source");
    expect(seenArgvs[0]).toContain("--json");

    // 2. Alias contract JSON ({ status: "ok", lock_sha256, file_count }).
    const aliasVerified = verifyGraderLock(
      { lock_path: lockPath, check_source: false },
      {
        exec: (argv) => {
          expect(argv).not.toContain("--check-source");
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "ok", lock_sha256: validManifest, file_count: 1 }),
            stderr: "",
          };
        },
        cwd: dir,
      },
    );
    expect(aliasVerified.lock_sha256).toBe(validManifest);
    expect(aliasVerified.file_count).toBe(1);

    // 3. Real subprocess execution via a temp executable fixture script (keyless, requires no gstack in PATH).
    const fixtureScript = join(dir, "fake-gstack-eval-plan.sh");
    const tamperedJson = JSON.stringify({
      ok: false,
      status: "tampered",
      file_count: 1,
      manifest_sha256: validManifest,
      violations: [{ kind: "source_drift", path: "review-units-grader-v2.ts", detail: "mutable source drifted" }],
    });
    const okJson = JSON.stringify({
      ok: true,
      status: "ok",
      file_count: 1,
      manifest_sha256: validManifest,
      violations: [],
    });
    writeFileSync(
      fixtureScript,
      [
        "#!/usr/bin/env bash",
        "if [ -f " + JSON.stringify(join(dir, "tamper.flag")) + " ]; then",
        "  printf '%s\n' " + JSON.stringify(tamperedJson),
        "  exit 1",
        "fi",
        "printf '%s\n' " + JSON.stringify(okJson),
      ].join("\n") + "\n",
    );
    chmodSync(fixtureScript, 0o755);
    const subOk = verifyGraderLock({ lock_path: lockPath, expect_manifest_sha256: validManifest, verifier_bin: fixtureScript });
    expect(subOk.lock_sha256).toBe(validManifest);
    writeFileSync(join(dir, "tamper.flag"), "drifted");
    expectGraderLockError(
      () => verifyGraderLock({ lock_path: lockPath, expect_manifest_sha256: validManifest, verifier_bin: fixtureScript }),
      /tampered.*source_drift/,
    );

    // 4. Fail-closed rejections: missing binary, non-zero exit, tampered status, violations, bad digest, file_count 0, bad JSON, mismatch.
    expectGraderLockError(
      () => verifyGraderLock({ lock_path: lockPath, verifier_bin: join(dir, "nonexistent-verifier-bin") }),
      /failed to execute grader lock verifier/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          {
            exec: () => ({
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                status: "invalid_lock",
                file_count: 0,
                manifest_sha256: null,
                violations: [{ kind: "invalid_lock", path: lockPath, detail: "lockfile does not exist" }],
              }),
              stderr: "EVAL_GRADER_LOCK_INVALID",
            }),
          },
        ),
      /invalid_lock/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          { exec: () => ({ exitCode: 0, stdout: "not json", stderr: "" }) },
        ),
      /non-JSON/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          {
            exec: () => ({
              exitCode: 0,
              stdout: JSON.stringify({ status: "tampered", lock_sha256: validManifest, file_count: 1 }),
              stderr: "",
            }),
          },
        ),
      /did not report status ok/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          {
            exec: () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                status: "ok",
                lock_sha256: validManifest,
                file_count: 1,
                violations: [{ kind: "writable_file", path: "grader.ts", detail: "mode 0644" }],
              }),
              stderr: "",
            }),
          },
        ),
      /reported violations/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          {
            exec: () => ({
              exitCode: 0,
              stdout: JSON.stringify({ status: "ok", lock_sha256: validManifest, file_count: 0 }),
              stderr: "",
            }),
          },
        ),
      /file_count/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath, expect_manifest_sha256: validManifest },
          {
            exec: () => ({
              exitCode: 0,
              stdout: JSON.stringify({ status: "ok", lock_sha256: altManifest, file_count: 1 }),
              stderr: "",
            }),
          },
        ),
      /does not match expected/,
    );
    expectGraderLockError(
      () =>
        verifyGraderLock(
          { lock_path: lockPath },
          {
            exec: () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                status: "ok",
                lock_sha256: validManifest,
                manifest_sha256: altManifest,
                file_count: 1,
              }),
              stderr: "",
            }),
          },
        ),
      /conflicting lock_sha256/,
    );

    // 5. mergeGraderLockConfig refuses conflicts (including verifier_bin) and check_source weakening,
    // while allowing explicit check_source strengthening (false -> true).
    expectGraderLockError(
      () =>
        mergeGraderLockConfig(
          { lock_path: lockPath, check_source: true },
          { lock_path: lockPath, check_source: false },
        ),
      /cannot weaken/,
    );
    expectGraderLockError(
      () =>
        mergeGraderLockConfig(
          { lock_path: lockPath, expect_manifest_sha256: validManifest },
          { lock_path: lockPath, expect_manifest_sha256: altManifest },
        ),
      /expect_manifest_sha256 conflict/,
    );
    expectGraderLockError(
      () =>
        mergeGraderLockConfig(
          { lock_path: lockPath, verifier_bin: "/opt/gstack/bin/gstack-eval-plan" },
          { lock_path: lockPath, verifier_bin: "/tmp/fake-verifier" },
        ),
      /verifier_bin conflict/,
    );
    const sameBinMerged = mergeGraderLockConfig(
      { lock_path: lockPath, verifier_bin: "/opt/gstack/bin/gstack-eval-plan", check_source: false },
      { lock_path: lockPath, verifier_bin: "/opt/gstack/bin/gstack-eval-plan", check_source: true },
    );
    expect(sameBinMerged?.verifier_bin).toBe("/opt/gstack/bin/gstack-eval-plan");
    expect(sameBinMerged?.check_source).toBe(true);
    const policyOnlyFalse = mergeGraderLockConfig(
      { lock_path: lockPath, check_source: false },
      { lock_path: lockPath },
    );
    expect(policyOnlyFalse?.check_source).toBe(false);
  });

  test("runGuardedHillclimbStep and runHillclimbTry bind and execute the materialized read-only grader snapshot and fail closed on drift, uncovered scripts, or tamper", async () => {
    const dir = makeTemp("verify-grader-ops");
    const record = join(dir, "record");
    const templatePath = join(import.meta.dir, "../../src/workbench/templates/review-false-blocker-hillclimb.loop.json");
    const tpl = JSON.parse(readFileSync(templatePath, "utf8")) as Record<string, unknown> & {
      hillclimb: Record<string, unknown>;
    };

    const relGrader = "scripts/mock-grader.ts";
    const srcGraderAbs = join(dir, relGrader);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const lockedGraderCode = [
      "#!/usr/bin/env bun",
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const [inPath, outPath] = process.argv.slice(2);",
      'const lines = readFileSync(inPath!, "utf8").split("\\n").filter((l) => l.trim());',
      "const out = lines.map((l) => {",
      "  const s = JSON.parse(l) as { model: string; arm: string; task: string; trial: number; value: number | null };",
      "  return JSON.stringify({ model: s.model, arm: s.arm, task: s.task, trial: s.trial, value: s.value });",
      "});",
      'writeFileSync(outPath!, out.join("\\n") + "\\n");',
    ].join("\n") + "\n";
    writeFileSync(srcGraderAbs, lockedGraderCode);
    const graderSha = sha256(lockedGraderCode);
    const graderBytes = Buffer.byteLength(lockedGraderCode, "utf8");

    const matDir = join(dir, "ro-grader");
    const matScriptsDir = join(matDir, "scripts");
    const matGraderAbs = join(matScriptsDir, "mock-grader.ts");
    mkdirSync(matScriptsDir, { recursive: true });
    writeFileSync(matGraderAbs, lockedGraderCode);
    chmodSync(matGraderAbs, 0o444);
    chmodSync(matScriptsDir, 0o555);
    chmodSync(matDir, 0o555);

    const lockedEntries = [{ path: relGrader, sha256: graderSha, bytes: graderBytes, mode: "0444" as const }];
    const realManifestDigest = sha256(
      lockedEntries.map((f) => JSON.stringify([f.path, f.sha256, f.bytes, f.mode])).join("\n"),
    );
    const lockPath = join(dir, "grader.lock.json");
    writeFileSync(
      lockPath,
      JSON.stringify(
        {
          schema_version: 1,
          kind: "gstack-eval-grader-lock",
          created_at: "2026-12-07T00:00:00Z",
          root: dir,
          materialized_dir: matDir,
          patterns: [relGrader],
          file_count: 1,
          manifest_sha256: realManifestDigest,
          files: lockedEntries,
        },
        null,
        2,
      ) + "\n",
    );

    const otherMatDir = join(dir, "ro-other");
    mkdirSync(join(otherMatDir, "scripts"), { recursive: true });
    const otherCode = "// unrelated\n";
    const otherPath = join(otherMatDir, "scripts", "other.ts");
    writeFileSync(otherPath, otherCode);
    chmodSync(otherPath, 0o444);
    chmodSync(join(otherMatDir, "scripts"), 0o555);
    chmodSync(otherMatDir, 0o555);
    const otherEntries = [
      { path: "scripts/other.ts", sha256: sha256(otherCode), bytes: Buffer.byteLength(otherCode, "utf8"), mode: "0444" as const },
    ];
    const otherManifestDigest = sha256(
      otherEntries.map((f) => JSON.stringify([f.path, f.sha256, f.bytes, f.mode])).join("\n"),
    );
    const uncoveredLockPath = join(dir, "uncovered.lock.json");
    writeFileSync(
      uncoveredLockPath,
      JSON.stringify({
        schema_version: 1,
        kind: "gstack-eval-grader-lock",
        created_at: "2026-12-07T00:00:00Z",
        root: dir,
        materialized_dir: otherMatDir,
        patterns: ["scripts/other.ts"],
        file_count: 1,
        manifest_sha256: otherManifestDigest,
        files: otherEntries,
      }),
    );

    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (4100 + i) + "@" + sha256("vg" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r152-grader-lock-seed" });
    const policyWithLock = parseHillclimbTemplate({
      ...tpl,
      hillclimb: {
        ...tpl.hillclimb,
        split_seed: "r152-grader-lock-seed",
        grader_lock: {
          lock_path: lockPath,
          materialized_dir: matDir,
          expect_manifest_sha256: realManifestDigest,
          check_source: true,
        },
      },
    });
    expect(policyWithLock.grader_lock?.expect_manifest_sha256).toBe(realManifestDigest);

    const baseCfg = loopConfig();
    const BASE_SHA = baseCfg.skill.base_sha;
    const CAND_SHA = "9".repeat(40);
    const PLAN = "tighten blocker bar|keep if recall holds|keep if ci_low > 0";
    const commandGrader: LoopConfig["grader"] = {
      kind: "command",
      id: "mock-cmd-grader",
      argv: ["bun", relGrader],
      sha256: graderSha,
    };
    const baseLoop = {
      ...loopConfig({
        loop_id: "hc-vglock-1",
        ledger: { item: "loop-hc-vglock-1" },
        models: [{ id: "claude-opus-5-5", host: "claude" }],
        runner: { ...baseCfg.runner, units: split.devUnitIds } as LoopConfig["runner"],
        grader: commandGrader,
        per_try_cap_usd: 35,
        session_allowance_usd: 3.5,
        smoke_session_usd: 1.0,
        baseline_seeding: "per-arm",
        dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
        heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
      }),
      hillclimb: policyWithLock,
    };
    recordApproval(record, {
      action: "init",
      item: baseLoop.ledger.item,
      cap_micros: 150 * 1_000_000,
      quotes: [baseLoop.approval],
      admission: "warn",
    });

    const badErr: string[] = [];
    const baseOut: string[] = [];
    let runnerCalls = 0;
    let mutateSourceDuringGrid = false;
    let tamperMaterializedDuringGrid = false;
    const executedGraderArgvs: string[][] = [];

    const fakeRunner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture-vg",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake-run", req.dir]],
      async run(req: ArmRequest): Promise<ArmSession[]> {
        runnerCalls++;
        if (mutateSourceDuringGrid && req.tasks.length > 1) {
          writeFileSync(srcGraderAbs, 'throw new Error("working-tree grader must never execute under grader_lock");\n');
        }
        if (tamperMaterializedDuringGrid && req.tasks.length > 1) {
          chmodSync(matDir, 0o700);
          chmodSync(matScriptsDir, 0o700);
          chmodSync(matGraderAbs, 0o600);
          writeFileSync(matGraderAbs, "// tampered mid-grid\n");
          chmodSync(matGraderAbs, 0o444);
          chmodSync(matScriptsDir, 0o555);
          chmodSync(matDir, 0o555);
        }
        mkdirSync(req.dir, { recursive: true });
        const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const [i, task] of req.tasks.entries()) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                rows.push({ kind: "reserve", id, usd_micros: 1_000_000 }, { kind: "settle", id, usd_micros: 300_000 });
                const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(transcript, a.role === "none" ? "plain" : "opened; PROCEDURE ran");
                sessions.push({
                  model: m.id,
                  arm: a.role,
                  task,
                  trial,
                  value: a.sha === CAND_SHA ? (i < 10 ? 1 : 0) : i < 2 ? 1 : 0,
                  failure: null,
                  opened: a.role !== "none",
                  procedure: null,
                  transcript,
                  files: [transcript],
                });
              }
            }
          }
        }
        writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    };
    const deps: LoopDeps = {
      root: dir,
      record,
      ledger: join(dir, "ledger.sqlite"),
      local: () => null,
      runner: () => fakeRunner,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      exec: async (argv, opts) => {
        executedGraderArgvs.push([...argv]);
        const proc = Bun.spawn(argv, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe" });
        return await proc.exited;
      },
      out: (s) => baseOut.push(s),
      err: (s) => badErr.push(s),
    };

    const badLockCfgPath = join(dir, "bad-grader-lock.json");
    writeFileSync(
      badLockCfgPath,
      JSON.stringify({
        ...baseLoop,
        hillclimb: { ...policyWithLock, grader_lock: { lock_path: "FILL: grader.lock.json" } },
      }),
    );
    expect(openLoop(badLockCfgPath, join(dir, "loops"), deps)).toBe(2);
    expect(badErr.at(-1)).toContain("E_GRADER_LOCK");

    const nativeLockCfgPath = join(dir, "native-grader-lock.json");
    writeFileSync(
      nativeLockCfgPath,
      JSON.stringify({
        ...baseLoop,
        loop_id: "hc-vglock-native",
        grader: { kind: "native", id: "native-1" },
      }),
    );
    expect(openLoop(nativeLockCfgPath, join(dir, "loops"), deps)).toBe(2);
    expect(badErr.at(-1)).toContain("E_GRADER_LOCK");

    const uncoveredLoop = {
      ...baseLoop,
      loop_id: "hc-vglock-uncovered",
      ledger: { item: "loop-hc-vglock-uncovered" },
      hillclimb: {
        ...policyWithLock,
        grader_lock: {
          lock_path: uncoveredLockPath,
          materialized_dir: otherMatDir,
          expect_manifest_sha256: otherManifestDigest,
          check_source: false,
        },
      },
    };
    recordApproval(record, {
      action: "init",
      item: uncoveredLoop.ledger.item,
      cap_micros: 150 * 1_000_000,
      quotes: [uncoveredLoop.approval],
      admission: "warn",
    });
    const uncoveredCfgPath = join(dir, "uncovered-loop.json");
    writeFileSync(uncoveredCfgPath, JSON.stringify(uncoveredLoop));
    expect(openLoop(uncoveredCfgPath, join(dir, "loops"), deps)).toBe(0);
    const uncoveredLoopDir = join(dir, "loops", uncoveredLoop.skill.name, uncoveredLoop.loop_id);
    const uncoveredRes = await runHillclimbTry(
      uncoveredLoopDir,
      {
        tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" },
        holdoutLock: split.lock,
        graderLockExec: () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: "ok",
            file_count: 1,
            manifest_sha256: otherManifestDigest,
            materialized_dir: otherMatDir,
            violations: [],
          }),
          stderr: "",
        }),
      },
      deps,
    );
    expect(uncoveredRes.exit).toBe(2);
    expect(uncoveredRes.error).toContain("E_GRADER_LOCK");
    expect(uncoveredRes.error).toContain("does not cover");
    expect(runnerCalls).toBe(0);
    expect(existsSync(join(uncoveredLoopDir, "hillclimb-budget.json"))).toBe(false);

    const cfgPath = join(dir, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(baseLoop));
    expect(openLoop(cfgPath, join(dir, "loops"), deps)).toBe(0);
    const loopDir = join(dir, "loops", baseLoop.skill.name, baseLoop.loop_id);
    const budgetPath = join(loopDir, "hillclimb-budget.json");

    let verifierCalls = 0;
    let verifierTampered = true;
    const toggleExec: GraderLockExec = () => {
      verifierCalls++;
      if (verifierTampered) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            status: "tampered",
            file_count: 1,
            manifest_sha256: realManifestDigest,
            materialized_dir: matDir,
            violations: [{ kind: "source_drift", path: relGrader, detail: "drifted" }],
          }),
          stderr: "EVAL_GRADER_TAMPERED",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: "ok",
          file_count: 1,
          manifest_sha256: realManifestDigest,
          materialized_dir: matDir,
          violations: [],
        }),
        stderr: "",
      };
    };

    const dry = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise", dry_run: true },
        holdoutLock: split.lock,
        graderLockExec: toggleExec,
      },
      deps,
    );
    expect(dry.exit).toBe(0);
    expect(verifierCalls).toBe(0);
    expect(runnerCalls).toBe(0);

    badErr.length = 0;
    const t0Tampered = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" },
        holdoutLock: split.lock,
        graderLockExec: toggleExec,
      },
      deps,
    );
    expect(t0Tampered.exit).toBe(2);
    expect(t0Tampered.error).toContain("E_GRADER_LOCK");
    expect(badErr.at(-1)).toContain("E_GRADER_LOCK");
    expect(verifierCalls).toBe(1);
    expect(runnerCalls).toBe(0);
    expect(existsSync(budgetPath)).toBe(false);

    verifierTampered = false;
    mutateSourceDuringGrid = true;
    const t0Clean = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" },
        holdoutLock: split.lock,
        graderLockExec: toggleExec,
      },
      deps,
    );
    mutateSourceDuringGrid = false;
    expect(t0Clean.exit).toBe(0);
    expect(t0Clean.graderLock?.lock_sha256).toBe(realManifestDigest);
    expect(loadOvernightBudget(budgetPath, 150).graderLockSha256).toBe(realManifestDigest);
    expect(executedGraderArgvs.length).toBe(1);
    expect(executedGraderArgvs[0]![1]).toBe(matGraderAbs);
    expect(executedGraderArgvs[0]![1]).not.toBe(relGrader);
    writeFileSync(srcGraderAbs, lockedGraderCode);
    const spentAfterT0 = loadOvernightBudget(budgetPath, 150).spentUsd;
    const callsAfterT0 = runnerCalls;

    const best0: HillclimbMetrics = {
      primaryScore: 0.3133,
      recall: 0.3333,
      falseBlockersPerPr: 0.63,
      meanCostPerPrUsd: 2.92,
      p95LatencyMs: 60_000,
    };
    const candMetrics: HillclimbMetrics = {
      primaryScore: 0.45,
      recall: 0.38,
      falseBlockersPerPr: 0.18,
      meanCostPerPrUsd: 2.8,
      p95LatencyMs: 57_000,
    };
    verifierTampered = true;
    const t1Drifted = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: CAND_SHA, plan: PLAN },
        stepId: "vg-try-1-drift",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 5, deleted: 0 }], knobs: 1 },
        best: best0,
        extractMetrics: () => candMetrics,
        graderLockExec: toggleExec,
      },
      deps,
    );
    expect(t1Drifted.exit).toBe(2);
    expect(t1Drifted.error).toContain("E_GRADER_LOCK");
    expect(runnerCalls).toBe(callsAfterT0);
    expect(loadOvernightBudget(budgetPath, 150).spentUsd).toBe(spentAfterT0);
    expect(loadOvernightBudget(budgetPath, 150).activeReservedUsd).toBe(0);

    verifierTampered = false;
    mutateSourceDuringGrid = true;
    const t1Clean = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: CAND_SHA, plan: PLAN },
        stepId: "vg-try-1-ok",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 5, deleted: 0 }], knobs: 1 },
        best: best0,
        extractMetrics: () => candMetrics,
        graderLockExec: toggleExec,
      },
      deps,
    );
    mutateSourceDuringGrid = false;
    expect(t1Clean.exit).toBe(0);
    expect(t1Clean.graderLock?.lock_sha256).toBe(realManifestDigest);
    expect(t1Clean.guarded?.decision.action).toBe("keep");
    expect(executedGraderArgvs.length).toBe(2);
    expect(executedGraderArgvs[1]![1]).toBe(matGraderAbs);
    writeFileSync(srcGraderAbs, lockedGraderCode);

    tamperMaterializedDuringGrid = true;
    const CAND_SHA_2 = "8".repeat(40);
    const t2MatTamper = await runHillclimbTry(
      loopDir,
      {
        tryArgs: { skill_sha: CAND_SHA_2, plan: PLAN },
        stepId: "vg-try-2-mat-tamper",
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 3, deleted: 0 }], knobs: 1 },
        best: candMetrics,
        extractMetrics: () => candMetrics,
        graderLockExec: toggleExec,
      },
      deps,
    );
    tamperMaterializedDuringGrid = false;
    expect(t2MatTamper.exit).toBe(2);
    expect(executedGraderArgvs.length).toBe(2);
    const rowsAfterTamper = readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive);
    expect(rowsAfterTamper.at(-1)?.kind).toBe("incomplete");
    expect(rowsAfterTamper.at(-1)?.code).toBe("E_GRADER_LOCK");

    const policyWithoutLock = parseHillclimbTemplate({
      ...tpl,
      hillclimb: { ...tpl.hillclimb, split_seed: "r152-grader-lock-seed" },
    });
    let omittedExecuted = false;
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "vg-omit-midrun",
        stepBudget: { worstCaseUsd: 20 },
        templatePolicy: policyWithoutLock,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 3, deleted: 0 }], knobs: 1 },
        best: candMetrics,
        execute: () => {
          omittedExecuted = true;
          return { candidate: candMetrics, actualUsd: 5 };
        },
      }),
    ).rejects.toThrow(/cannot be omitted mid-run/);
    expect(omittedExecuted).toBe(false);

    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "vg-swap-midrun",
        stepBudget: { worstCaseUsd: 20 },
        templatePolicy: policyWithoutLock,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 3, deleted: 0 }], knobs: 1 },
        best: candMetrics,
        graderLock: { lock_path: lockPath },
        graderLockExec: () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: "ok", lock_sha256: altManifest, file_count: 1 }),
          stderr: "",
        }),
        execute: () => {
          omittedExecuted = true;
          return { candidate: candMetrics, actualUsd: 5 };
        },
      }),
    ).rejects.toThrow(/grader lock changed mid-run/);
    expect(omittedExecuted).toBe(false);
  }, 30_000);

  test("candidate-to-best promotion skips Codex models whose codex_arms candidate and best settings differ, and promotes only when identical", async () => {
    const dir = makeTemp("codex-promotion-equiv");
    const record = join(dir, "record");
    const templatePath = join(import.meta.dir, "../../src/workbench/templates/review-false-blocker-hillclimb.loop.json");
    const tpl = JSON.parse(readFileSync(templatePath, "utf8")) as Record<string, unknown> & {
      hillclimb: Record<string, unknown>;
    };
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (4200 + i) + "@" + sha256("cx" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "r152-codex-equiv-seed" });
    const policy = parseHillclimbTemplate({
      ...tpl,
      hillclimb: { ...tpl.hillclimb, split_seed: "r152-codex-equiv-seed", overnight_cap_usd: 150 },
    });

    const mkCodexSpec = (effort: string) => ({
      effort,
      hook_trust: false,
      settings: {},
      gstack_config: {},
      switches: [],
      install: null,
      told_prefix: "$review",
    });

    const runScenario = async (label: string, candEffort: string, bestEffort: string) => {
      const codexPath = join(dir, "codex-arms-" + label + ".json");
      writeFileSync(
        codexPath,
        JSON.stringify({
          schema_version: 1,
          bin: null,
          arms: {
            none: { ...mkCodexSpec("low"), told_prefix: null },
            best: mkCodexSpec(bestEffort),
            candidate: mkCodexSpec(candEffort),
          },
        }),
      );
      const baseCfg = loopConfig();
      const BASE_SHA = baseCfg.skill.base_sha;
      const CAND_1 = "7".repeat(40);
      const CAND_2 = "6".repeat(40);
      const loop = {
        ...loopConfig({
          loop_id: "hc-cx-" + label,
          ledger: { item: "loop-hc-cx-" + label },
          models: [{ id: "gpt-6.2-sol", host: "codex" }],
          runner: { ...baseCfg.runner, units: split.devUnitIds, codex_arms: codexPath } as LoopConfig["runner"],
          per_try_cap_usd: 35,
          session_allowance_usd: 3.5,
          smoke_session_usd: 1.0,
          baseline_seeding: "per-arm",
          dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
          heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
        }),
        hillclimb: policy,
      };
      recordApproval(record, {
        action: "init",
        item: loop.ledger.item,
        cap_micros: 150 * 1_000_000,
        quotes: [loop.approval],
        admission: "warn",
      });
      const cfgPath = join(dir, "loop-" + label + ".json");
      writeFileSync(cfgPath, JSON.stringify(loop));
      const observedArmsPerTry: string[][] = [];
      const runner: ArmRunner = {
        kind: "fake-codex",
        pins: (m) => ({
          fixture_tree: "fixture-cx-" + label,
          verifier: "v1",
          image_digest: null,
          recipe: "r1",
          host_version: { host: m.host, codex_arms: codexPath },
          adapter_sha256: "a1",
          isolation: "none",
          timeout_s: 60,
          env_values: null,
          policy: null,
        }),
        preflight: () => null,
        route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
        plan: (req) => [["fake-codex", req.dir]],
        async run(req: ArmRequest): Promise<ArmSession[]> {
          if (req.tasks.length > 1) observedArmsPerTry.push(req.arms.map((a) => a.role));
          mkdirSync(req.dir, { recursive: true });
          const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
          const sessions: ArmSession[] = [];
          for (const m of req.models) {
            for (const a of req.arms) {
              for (const [i, task] of req.tasks.entries()) {
                for (let trial = 1; trial <= req.trials; trial++) {
                  const id = [m.id, a.role, task, trial].join("/");
                  rows.push({ kind: "reserve", id, usd_micros: 1_000_000 }, { kind: "settle", id, usd_micros: 200_000 });
                  const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                  writeFileSync(transcript, a.role === "none" ? "plain" : "opened; PROCEDURE ran");
                  sessions.push({
                    model: m.id,
                    arm: a.role,
                    task,
                    trial,
                    value: a.sha === CAND_1 || a.sha === CAND_2 ? (i < 10 ? 1 : 0) : i < 2 ? 1 : 0,
                    failure: null,
                    opened: a.role !== "none",
                    procedure: null,
                    transcript,
                    files: [transcript],
                  });
                }
              }
            }
          }
          writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
          return sessions;
        },
      };
      const deps: LoopDeps = {
        root: dir,
        record,
        ledger: join(dir, "ledger-" + label + ".sqlite"),
        local: () => null,
        runner: () => runner,
        env: STUB_PREFLIGHT_ENV,
        preflightFetch: mockOkPreflightFetch,
        preflightSelftest: mockOkPreflightSelftest,
        out: () => {},
        err: () => {},
      };
      expect(openLoop(cfgPath, join(dir, "loops"), deps)).toBe(0);
      const loopDir = join(dir, "loops", loop.skill.name, loop.loop_id);
      const t0 = await runHillclimbTry(
        loopDir,
        { tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" }, holdoutLock: split.lock },
        deps,
      );
      expect(t0.exit).toBe(0);

      const best0: HillclimbMetrics = {
        primaryScore: 0.31,
        recall: 0.33,
        falseBlockersPerPr: 0.63,
        meanCostPerPrUsd: 2.9,
        p95LatencyMs: 60_000,
      };
      const cand1: HillclimbMetrics = {
        primaryScore: 0.45,
        recall: 0.38,
        falseBlockersPerPr: 0.18,
        meanCostPerPrUsd: 2.8,
        p95LatencyMs: 57_000,
      };
      const t1 = await runHillclimbTry(
        loopDir,
        {
          tryArgs: { skill_sha: CAND_1, plan: "tighten|keep if recall holds|keep if ci_low > 0" },
          stepId: "cx-" + label + "-1",
          holdoutLock: split.lock,
          diffSummary: { files: [{ path: "review/checklist.md", added: 4, deleted: 0 }], knobs: 1 },
          best: best0,
          extractMetrics: () => cand1,
        },
        deps,
      );
      expect(t1.exit).toBe(0);
      expect(t1.guarded?.decision.action).toBe("keep");

      const t2 = await runHillclimbTry(
        loopDir,
        {
          tryArgs: { skill_sha: CAND_2, plan: "tighten2|keep if recall holds|keep if ci_low > 0" },
          stepId: "cx-" + label + "-2",
          holdoutLock: split.lock,
          diffSummary: { files: [{ path: "review/checklist.md", added: 2, deleted: 0 }], knobs: 1 },
          best: cand1,
          extractMetrics: () => ({ ...cand1, primaryScore: 0.46, falseBlockersPerPr: 0.15 }),
        },
        deps,
      );
      expect(t2.exit).toBe(0);
      return { try2Arms: observedArmsPerTry.at(-1) ?? [] };
    };

    const diffRoles = await runScenario("diff", "high", "medium");
    expect(diffRoles.try2Arms).toContain("best");
    expect(diffRoles.try2Arms).toContain("candidate");

    const sameRoles = await runScenario("same", "high", "high");
    expect(sameRoles.try2Arms).not.toContain("best");
    expect(sameRoles.try2Arms).toContain("candidate");
  }, 30_000);

  test("bindLockedCommandGrader resolves subdirectory manifest.root first and verifyBeforeGrade checks all helper files in the locked snapshot", () => {
    const repoRoot = makeTemp("grader-subdir-multifile");
    const subRoot = join(repoRoot, "scripts", "workbench");
    mkdirSync(subRoot, { recursive: true });
    const entrySrc = 'import { score } from "./helper.ts";\nconsole.log(score());\n';
    const helperSrc = "export const score = () => 1;\n";
    writeFileSync(join(subRoot, "g.ts"), entrySrc);
    writeFileSync(join(subRoot, "helper.ts"), helperSrc);

    const roDir = join(repoRoot, "ro-sub");
    mkdirSync(roDir, { recursive: true });
    const roEntry = join(roDir, "g.ts");
    const roHelper = join(roDir, "helper.ts");
    writeFileSync(roEntry, entrySrc);
    writeFileSync(roHelper, helperSrc);
    chmodSync(roEntry, 0o444);
    chmodSync(roHelper, 0o444);
    chmodSync(roDir, 0o555);

    const files = [
      { path: "g.ts", sha256: sha256(entrySrc), bytes: Buffer.byteLength(entrySrc, "utf8"), mode: "0444" as const },
      { path: "helper.ts", sha256: sha256(helperSrc), bytes: Buffer.byteLength(helperSrc, "utf8"), mode: "0444" as const },
    ];
    const manifestSha = sha256(files.map((f) => JSON.stringify([f.path, f.sha256, f.bytes, f.mode])).join("\n"));
    const lockPath = join(repoRoot, "subdir.lock.json");
    writeFileSync(
      lockPath,
      JSON.stringify({
        schema_version: 1,
        kind: "gstack-eval-grader-lock",
        created_at: "2026-12-07T00:00:00Z",
        root: subRoot,
        materialized_dir: roDir,
        patterns: ["g.ts", "helper.ts"],
        file_count: 2,
        manifest_sha256: manifestSha,
        files,
      }),
    );

    const bound = bindLockedCommandGrader(
      { kind: "command", id: "sub-grader", argv: ["bun", "scripts/workbench/g.ts"], sha256: sha256(entrySrc) },
      {
        status: "ok",
        lock_sha256: manifestSha,
        manifest_sha256: manifestSha,
        file_count: 2,
        lock_path: lockPath,
        materialized_dir: roDir,
      },
      repoRoot,
    );
    expect(bound.scriptRelPosix).toBe("g.ts");
    expect(bound.materializedScript).toBe(roEntry);
    expect(bound.grader.argv).toEqual(["bun", roEntry]);
    expect(() => bound.verifyBeforeGrade()).not.toThrow();

    chmodSync(roDir, 0o700);
    chmodSync(roHelper, 0o600);
    writeFileSync(roHelper, "export const score = () => 999;\n");
    chmodSync(roHelper, 0o444);
    chmodSync(roDir, 0o555);
    expectGraderLockError(() => bound.verifyBeforeGrade(), /helper\.ts/);

    chmodSync(roDir, 0o700);
    chmodSync(roHelper, 0o600);
    writeFileSync(roHelper, helperSrc);
    chmodSync(roHelper, 0o444);
    writeFileSync(join(roDir, "injected.ts"), "// extra\n");
    chmodSync(join(roDir, "injected.ts"), 0o444);
    chmodSync(roDir, 0o555);
    expectGraderLockError(() => bound.verifyBeforeGrade(), /unlisted file/);
  });

  test("raised Opus 5.5 $9 allowance / $45 try cap hillclimb template opens, runs try 0 and try 1, and clamps sequential try 0 leases strictly within the $150 overnight cap", async () => {
    const dir = makeTemp("opus-allowance-9-45");
    const record = join(dir, "record");
    const templatePath = join(import.meta.dir, "../../src/workbench/templates/review-false-blocker-hillclimb.loop.json");
    const tpl = JSON.parse(readFileSync(templatePath, "utf8")) as LoopConfig & {
      hillclimb: Record<string, unknown>;
    };
    const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (6100 + i) + "@" + sha256("opus9-" + i).slice(0, 12));
    const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "opus9-cap45-seed" });
    const BASE_SHA = "0d0b83de2ab3ce6ee4024495d66f799bc181bc82";
    const CAND_SHA = "8".repeat(40);
    const policy = parseHillclimbTemplate({
      ...tpl,
      hillclimb: { ...tpl.hillclimb, split_seed: "opus9-cap45-seed", overnight_cap_usd: 150 },
    });

    const mkLoop = (id: string, overrides: Partial<LoopConfig> = {}) => ({
      ...tpl,
      loop_id: id,
      ledger: { item: "loop-" + id },
      skill: { ...tpl.skill, base_sha: BASE_SHA },
      runner: {
        ...tpl.runner,
        suite: "review-fb-dev",
        units: split.devUnitIds,
        sources: ["garrytan/gstack=/src/gstack"],
        evals_sha: "d5b84250e17ce35419ae87ac816eb1b4bcf76e5a",
      } as LoopConfig["runner"],
      dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
      heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
      grader: { kind: "native" as const, id: "native-f1" },
      exposure: { kind: "opened" as const, procedure_pattern: "PROCEDURE", min_rate: 0.5 },
      approval: { words: "approve opus 9 allowance loop", by: "Captain", source: "test" },
      ...overrides,
      hillclimb: policy,
    });

    // 1. Refuse a per-arm loop whose seeding_expected_micros exceeds the $150 overnight cap.
    const tooExpensiveLoop = mkLoop("hc-opus9-too-high", {
      smoke_session_usd: 3.5,
      per_try_cap_usd: 60,
    });
    recordApproval(record, {
      action: "init",
      item: tooExpensiveLoop.ledger.item,
      cap_micros: 300_000_000,
      quotes: [tooExpensiveLoop.approval],
      admission: "warn",
    });
    const tooHighPath = join(dir, "too-high.json");
    writeFileSync(tooHighPath, JSON.stringify(tooExpensiveLoop));
    const tooHighErr: string[] = [];
    const baseDeps = (runner: ArmRunner, errOut: string[] = []): LoopDeps => ({
      record,
      ledger: join(dir, "ledger.sqlite"),
      local: () => {
        throw new Error("no proxy");
      },
      root: dir,
      runner: () => runner,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      out: () => {},
      err: (s) => errOut.push(s),
    });
    const noopRunner: ArmRunner = {
      kind: "review-units",
      pins: () => ({
        fixture_tree: "f",
        verifier: "v",
        image_digest: null,
        recipe: "r",
        host_version: {},
        adapter_sha256: "a",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake", req.dir]],
      async run() {
        return [];
      },
    };
    expect(openLoop(tooHighPath, join(dir, "loops"), baseDeps(noopRunner, tooHighErr))).toBe(2);
    expect(tooHighErr.at(-1)).toContain("E_HILLCLIMB_GUARD");

    // 2. Raised template ($9 allowance / $45 try cap / $153 sequential lease sum / $96.80 expected) opens and runs Try 0 + Try 1.
    const okLoop = mkLoop("hc-opus9-ok");
    recordApproval(record, {
      action: "init",
      item: okLoop.ledger.item,
      cap_micros: 150_000_000,
      quotes: [okLoop.approval],
      admission: "warn",
    });
    const okPath = join(dir, "ok.json");
    writeFileSync(okPath, JSON.stringify(okLoop));
    const okErr: string[] = [];
    const observedLeases: { label: string; reserved: number; allowance: number }[] = [];
    const makeFakeRunner = (costPerSessionMicros: number): ArmRunner => ({
      ...noopRunner,
      async run(req: ArmRequest): Promise<ArmSession[]> {
        observedLeases.push({
          label: req.dir.split("/").at(-1)!,
          reserved: req.lease.reserved_micros,
          allowance: req.allowance_usd,
        });
        mkdirSync(req.dir, { recursive: true });
        const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const [idx, task] of req.tasks.entries()) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                rows.push(
                  { kind: "reserve", id, usd_micros: costPerSessionMicros },
                  { kind: "settle", id, usd_micros: costPerSessionMicros },
                );
                const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(transcript, a.role === "none" ? "plain" : "opened; PROCEDURE ran");
                const value = a.role === "candidate" && a.sha === CAND_SHA ? (idx < 10 ? 1 : 0) : idx < 3 ? 1 : 0;
                sessions.push({
                  model: m.id,
                  arm: a.role,
                  task,
                  trial,
                  value,
                  failure: null,
                  opened: a.role !== "none",
                  procedure: a.role !== "none",
                  transcript,
                  files: [transcript],
                  cost_usd: costPerSessionMicros / 1_000_000,
                });
              }
            }
          }
        }
        writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    });
    const okDeps = baseDeps(makeFakeRunner(1_000_000), okErr);
    expect(openLoop(okPath, join(dir, "loops"), okDeps)).toBe(0);
    const okDir = join(dir, "loops", okLoop.skill.name, okLoop.loop_id);

    const dry = await runHillclimbTry(
      okDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise", dry_run: true }, holdoutLock: split.lock },
      okDeps,
    );
    expect(dry.exit).toBe(0);

    const t0 = await runHillclimbTry(
      okDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      okDeps,
    );
    expect(t0.exit).toBe(0);
    expect(t0.budget!.spentUsd).toBe(44);
    expect(observedLeases).toEqual([
      { label: "smoke-claude", reserved: 18_000_000, allowance: 9 },
      { label: "grid-claude-none", reserved: 45_000_000, allowance: 9 },
      { label: "grid-claude-best", reserved: 45_000_000, allowance: 9 },
      { label: "grid-claude-candidate", reserved: 45_000_000, allowance: 9 },
    ]);

    const t1 = await runHillclimbTry(
      okDir,
      {
        tryArgs: { skill_sha: CAND_SHA, plan: "improve|keep|keep if ci_low > 0" },
        holdoutLock: split.lock,
        diffSummary: { files: [{ path: "review/checklist.md", added: 4, deleted: 0 }] },
        best: { primaryScore: 0.31, recall: 0.33, falseBlockersPerPr: 0.63, meanCostPerPrUsd: 2.9, p95LatencyMs: 60_000 },
        extractMetrics: () => ({ primaryScore: 0.45, recall: 0.40, falseBlockersPerPr: 0.25, meanCostPerPrUsd: 2.5, p95LatencyMs: 55_000 }),
      },
      okDeps,
    );
    expect(t1.exit).toBe(0);
    expect(t1.guarded!.decision.action).toBe("keep");
    expect(t1.budget!.spentUsd).toBe(59);

    // 3. Even if the underlying ledger item has $300 cap, Try 0's runCapMicros enforces <= $150 fail-closed across sequential steps.
    const capLoop = mkLoop("hc-opus9-capclamp");
    recordApproval(record, {
      action: "init",
      item: capLoop.ledger.item,
      cap_micros: 300_000_000,
      quotes: [capLoop.approval],
      admission: "warn",
    });
    const capPath = join(dir, "capclamp.json");
    writeFileSync(capPath, JSON.stringify(capLoop));
    const capSteps: string[] = [];
    const heavyRunner: ArmRunner = {
      ...makeFakeRunner(3_200_000),
      async run(req: ArmRequest): Promise<ArmSession[]> {
        capSteps.push(req.dir.split("/").at(-1)!);
        // Smoke spends $18 ($9/session), none spends $44.80, best spends $44.80 -> $107.60 spent, leaving $42.40 >= $37.60 floor;
        // if smoke spends $18 and none/best spend $45 each -> $108 spent, leaving $42 (clamped lease <= $42, total <= $150!).
        // Push $45 per grid step + $18 smoke? Actually test overshoot stop: make smoke spend $18 and none+best spend $45 each -> $108 -> clamp candidate to $42.
        const perSession = req.tasks.length === 1 ? 9_000_000 : 3_200_000;
        const inner = makeFakeRunner(perSession);
        return inner.run(req);
      },
    };
    const capErr: string[] = [];
    const capDeps = baseDeps(heavyRunner, capErr);
    expect(openLoop(capPath, join(dir, "loops"), capDeps)).toBe(0);
    const capDir = join(dir, "loops", capLoop.skill.name, capLoop.loop_id);
    // Pre-spend $53.20 so exactly $96.80 remains: below the $103.60 sequential admission floor
    // ($4.40 smoke + 2 x $30.80 prior grids + $37.60 final-grid headroom), so must refuse BEFORE spending anything!
    const preBudgetPath = join(capDir, "hillclimb-budget.json");
    writeFileSync(
      preBudgetPath,
      JSON.stringify({
        schemaVersion: 1,
        capUsd: 150,
        spentUsd: 53.2,
        activeReservedUsd: 0,
        reservations: {},
        settledSteps: { "prior-step": 53.2 },
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const refused = await runHillclimbTry(
      capDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      capDeps,
    );
    expect(refused.exit).toBe(2);
    expect(refused.error).toContain("overnight cap");
    expect(capSteps).toEqual([]);

    // At exactly $103.60 remaining ($46.40 pre-spent) and exact $2.20/session actual spend,
    // all 4 sequential steps complete without hitting a predictable final-grid CAP_STOP!
    const exactLoop = mkLoop("hc-opus9-exact-floor");
    recordApproval(record, {
      action: "init",
      item: exactLoop.ledger.item,
      cap_micros: 300_000_000,
      quotes: [exactLoop.approval],
      admission: "warn",
    });
    const exactPath = join(dir, "exact-floor.json");
    writeFileSync(exactPath, JSON.stringify(exactLoop));
    const exactDeps = baseDeps(makeFakeRunner(2_200_000), []);
    expect(openLoop(exactPath, join(dir, "loops"), exactDeps)).toBe(0);
    const exactDir = join(dir, "loops", exactLoop.skill.name, exactLoop.loop_id);
    writeFileSync(
      join(exactDir, "hillclimb-budget.json"),
      JSON.stringify({
        schemaVersion: 1,
        capUsd: 150,
        spentUsd: 46.4,
        activeReservedUsd: 0,
        reservations: {},
        settledSteps: { "prior-step": 46.4 },
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const exactRes = await runHillclimbTry(
      exactDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      exactDeps,
    );
    expect(exactRes.exit).toBe(0);
    expect(exactRes.budget!.spentUsd).toBeCloseTo(143.2, 4);

    // Now pre-spend $35 on capDir so $115 >= $103.60 remains; smoke ($18) + none ($44.80) + best ($44.80) = $107.60 spent,
    // leaving $7.40 < $37.60 headroom floor for candidate -> must CAP_STOP BEFORE admitting candidate lease (total <= $150)!
    writeFileSync(
      preBudgetPath,
      JSON.stringify({
        schemaVersion: 1,
        capUsd: 150,
        spentUsd: 35,
        activeReservedUsd: 0,
        reservations: {},
        settledSteps: { "prior-step": 35 },
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const stopped = await runHillclimbTry(
      capDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      capDeps,
    );
    expect(stopped.exit).toBe(10);
    expect(capSteps).toEqual(["smoke-claude", "grid-claude-none", "grid-claude-best"]);
    expect(stopped.budget!.spentUsd).toBeLessThanOrEqual(150);
    expect(stopped.budget!.activeReservedUsd).toBe(0);

    // 4. Try 0 preflight ordering: over-budget refusal happens under budget lock BEFORE any live preflight fetch,
    // and when under budget a preflight failure releases the reservation cleanly without running the runner.
    const orderLoop = mkLoop("hc-preflight-order");
    recordApproval(record, {
      action: "init",
      item: orderLoop.ledger.item,
      cap_micros: 300_000_000,
      quotes: [orderLoop.approval],
      admission: "warn",
    });
    const orderPath = join(dir, "preflight-order.json");
    writeFileSync(orderPath, JSON.stringify(orderLoop));
    let probeCalls = 0;
    let runnerCalls = 0;
    const orderRunner: ArmRunner = {
      ...makeFakeRunner(1_000_000),
      async run(req: ArmRequest): Promise<ArmSession[]> {
        runnerCalls++;
        return makeFakeRunner(1_000_000).run(req);
      },
    };
    const orderErr: string[] = [];
    const orderDeps: LoopDeps = {
      ...baseDeps(orderRunner, orderErr),
      preflightFetch: async (url, init) => {
        probeCalls++;
        return mockOkPreflightFetch(url, init);
      },
    };
    expect(openLoop(orderPath, join(dir, "loops"), orderDeps)).toBe(0);
    const orderDir = join(dir, "loops", orderLoop.skill.name, orderLoop.loop_id);
    const orderBudgetPath = join(orderDir, "hillclimb-budget.json");

    // Direction A: overnight budget already exhausted ($145/$150 spent) -> refuses BEFORE any live preflight probe!
    writeFileSync(
      orderBudgetPath,
      JSON.stringify({
        schemaVersion: 1,
        capUsd: 150,
        spentUsd: 145,
        activeReservedUsd: 0,
        reservations: {},
        settledSteps: { "prior-step": 145 },
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const overBudget = await runHillclimbTry(
      orderDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      orderDeps,
    );
    expect(overBudget.exit).toBe(2);
    expect(overBudget.error).toContain("overnight cap");
    expect(probeCalls).toBe(0);
    expect(runnerCalls).toBe(0);

    // Direction B: under budget ($0 spent), but live preflight returns 401 -> probe runs once, fails closed,
    // releases reservation back to $0 activeReservedUsd, and never enters runner.run.
    writeFileSync(
      orderBudgetPath,
      JSON.stringify({
        schemaVersion: 1,
        capUsd: 150,
        spentUsd: 0,
        activeReservedUsd: 0,
        reservations: {},
        settledSteps: {},
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const failPreflightDeps: LoopDeps = {
      ...orderDeps,
      preflightFetch: async () => {
        probeCalls++;
        return new Response('{"error":"bad key"}', { status: 401 });
      },
    };
    const pfFail = await runHillclimbTry(
      orderDir,
      { tryArgs: { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, holdoutLock: split.lock },
      failPreflightDeps,
    );
    expect(pfFail.exit).toBe(2);
    expect(pfFail.error).toContain("E_PROVIDER_PREFLIGHT");
    expect(probeCalls).toBeGreaterThan(0);
    expect(runnerCalls).toBe(0);
    expect(pfFail.budget!.activeReservedUsd).toBe(0);
    expect(Object.keys(pfFail.budget!.reservations ?? {})).toEqual([]);
  });
});
