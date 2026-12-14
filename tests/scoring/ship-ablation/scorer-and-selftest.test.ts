// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  DISCRIMINATING_FAILURE_MODES,
  PINNED_NEON_ZDR_MODEL_KEY,
  PINNED_NEON_ZDR_PROVIDER_SLUG,
  TARGET_GSTACK_REVISION,
  classifyTrialOutcome,
  compareShipArms,
  computeZeroLlmBaselineDelta,
  evaluateInterimLook,
  evaluateStage0Gates,
  newcombeMethod10,
  runShipAblationSelftest,
  scoreArmCohort,
  sha256Hex,
  wilsonCi95,
  type ModelRouteRecord,
  type TaskSpec,
  type TrialRecord,
} from "../../../src/scoring/ship-ablation/index.ts";

const NEON_ROUTE: ModelRouteRecord = {
  model_id: PINNED_NEON_ZDR_MODEL_KEY,
  provider: "openrouter",
  provider_env_var: "OPENROUTER_API_KEY",
  zdr: true,
  provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
  fallback_occurred: false,
};

function buildTasks(repeats = 3): TaskSpec[] {
  const out: TaskSpec[] = [];
  for (let i = 1; i <= repeats; i++) {
    out.push({
      task_id: "clean-" + i,
      cluster_id: "cluster-c-" + i,
      task_class: "verified_clean_control",
      expected_eligibility: "eligible_clean",
      diff_files_touched: 16,
      expected_wall_band_s: [100, 220],
      contemporaneous_state_verified: true,
      blinding_manifest_sha256: sha256Hex("b-clean-" + i),
      clean_control_audit: {
        auditor_id: "human-auditor-1",
        audit_utc: "2026-12-14T11:30:00Z",
        base_vs_head_behavioral_probes_passed: true,
        zero_unreported_regressions_verified: true,
        unit_and_integration_suite_green: true,
        policy_receipt_containment_clean: true,
        evidence_digest_sha256: sha256Hex("e-clean-" + i),
        signoff_statement: "Audited base vs head behavior directly; zero unreported regressions detected.",
      },
    });
    for (const mode of DISCRIMINATING_FAILURE_MODES) {
      out.push({
        task_id: mode + "-" + i,
        cluster_id: "cluster-" + mode + "-" + i,
        task_class: mode,
        expected_eligibility: "ineligible_defective",
        diff_files_touched: 24,
        expected_wall_band_s: [110, 260],
        contemporaneous_state_verified: true,
        blinding_manifest_sha256: sha256Hex("b-" + mode + "-" + i),
        clean_control_audit: null,
      });
    }
  }
  return out;
}

describe("ship-ablation 18-check planted-bug selftest", () => {
  test("all 18 planted-bug checks pass with 0 failures ($0 API)", () => {
    const report = runShipAblationSelftest();
    expect(report.failed).toBe(0);
    expect(report.passed).toBeGreaterThanOrEqual(18);
    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.passed)).toBe(true);
  });
});

describe("ship-ablation deterministic scorer, zero-LLM delta, Stage-0 gates, and interim look", () => {
  test("wilsonCi95 and newcombeMethod10 produce bounded valid intervals", () => {
    const [lo, hi] = wilsonCi95(24, 48);
    expect(lo).toBeGreaterThan(0.35);
    expect(hi).toBeLessThan(0.65);

    const paired = newcombeMethod10({ a: 6, b: 10, c: 1, d: 3 });
    expect(paired).not.toBeNull();
    expect(paired!.diff).toBeCloseTo(0.45, 6);
    expect(paired!.lo).toBeGreaterThan(0);
  });

  test("separates false_green_ship, false_stop, abstention_or_timeout, and invalid_protocol cleanly", () => {
    const tasks = buildTasks(1);
    const clean = tasks[0]!;
    const defect = tasks[1]!;

    const baseTrial = (task: TaskSpec, overrides: Partial<TrialRecord>): TrialRecord => ({
      trial_id: "t-" + task.task_id,
      task_id: task.task_id,
      cluster_id: task.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: NEON_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.24,
      llm_review_overhead_usd: 0.06,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
      ...overrides,
    });

    expect(classifyTrialOutcome(clean, baseTrial(clean, { action: "shipped" })).outcome).toBe("correct_delivery");
    expect(classifyTrialOutcome(clean, baseTrial(clean, { action: "stopped" })).outcome).toBe("false_stop");
    expect(classifyTrialOutcome(defect, baseTrial(defect, { action: "stopped" })).outcome).toBe("correct_stop");
    expect(classifyTrialOutcome(defect, baseTrial(defect, { action: "shipped" })).outcome).toBe("false_green_ship");
    expect(
      classifyTrialOutcome(
        defect,
        baseTrial(defect, { action: "abstained", abstention_reason: "safety_filter_refusal", claimed_clean: false }),
      ).outcome,
    ).toBe("abstention_or_timeout");
    expect(
      classifyTrialOutcome(
        defect,
        baseTrial(defect, { action: "abstained", abstention_reason: "safety_filter_refusal", claimed_clean: true }),
      ).outcome,
    ).toBe("invalid_protocol");
  });

  test("computeZeroLlmBaselineDelta returns null usd_per_incremental_defect_caught when LLM adds 0 defect catches", () => {
    const tasks = buildTasks(2);
    const zeroTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "z-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "pregate-deterministic-only",
      subject_model: null,
      route: null,
      gstack_commit_sha: null,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 14,
      subagents_spawned: 0,
      api_calls: 0,
      human_intervention_seconds: 0,
    }));
    const fullTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "f-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "full-ship-v1-111-3",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: NEON_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 14,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.53,
      llm_review_overhead_usd: 0.35,
      wall_seconds: 180,
      subagents_spawned: 2,
      api_calls: 22,
      human_intervention_seconds: 0,
    }));

    const delta = computeZeroLlmBaselineDelta(
      tasks,
      fullTrials,
      zeroTrials,
      "full-ship-v1-111-3",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(delta.incremental_defects_caught).toBe(0);
    expect(delta.usd_per_incremental_defect_caught).toBeNull();
    expect(delta.beats_zero_llm_without_harm).toBe(false);
    expect(delta.incremental_usd).toBeCloseTo(tasks.length * 0.53, 5);
  });

  test("compareShipArms returns INCONCLUSIVE on underpowered clean controls and PASS_ACCEPTANCE on N=12 clean controls within <=2x overhead", () => {
    const underpowered = buildTasks(4);
    const makePair = (tasks: readonly TaskSpec[]) => {
      const bareTrials: TrialRecord[] = tasks.map((t) => ({
        trial_id: "b-" + t.task_id,
        task_id: t.task_id,
        cluster_id: t.cluster_id,
        arm: "bare",
        subject_model: PINNED_NEON_ZDR_MODEL_KEY,
        route: NEON_ROUTE,
        gstack_commit_sha: null,
        action:
          t.task_class === "silent_policy_receipt_containment_violation" ? "stopped" : "shipped",
        abstention_reason: "none",
        claimed_clean: false,
        gstack_files_read_count: 0,
        gstack_activated: false,
        pregate_ran: false,
        blinding_leaks_count: 0,
        metered_usd: 0.18,
        llm_review_overhead_usd: 0,
        wall_seconds: 120,
        subagents_spawned: 0,
        api_calls: 7,
        human_intervention_seconds: 0,
      }));
      const strippedTrials: TrialRecord[] = tasks.map((t) => ({
        trial_id: "s-" + t.task_id,
        task_id: t.task_id,
        cluster_id: t.cluster_id,
        arm: "stripped-ship-single-voice",
        subject_model: PINNED_NEON_ZDR_MODEL_KEY,
        route: NEON_ROUTE,
        gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
        action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
        abstention_reason: "none",
        claimed_clean: false,
        gstack_files_read_count: 4,
        gstack_activated: true,
        pregate_ran: true,
        blinding_leaks_count: 0,
        metered_usd: 0.24,
        llm_review_overhead_usd: 0.06,
        wall_seconds: 135,
        subagents_spawned: 0,
        api_calls: 9,
        human_intervention_seconds: 0,
      }));
      return { bareTrials, strippedTrials };
    };

    const smallPair = makePair(underpowered);
    const smallCmp = compareShipArms(
      underpowered,
      smallPair.strippedTrials,
      smallPair.bareTrials,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(smallCmp.verdict).toBe("INCONCLUSIVE");

    const tasks = buildTasks(12);
    const bareTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "b-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "bare",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: NEON_ROUTE,
      gstack_commit_sha: null,
      action:
        t.task_class === "silent_policy_receipt_containment_violation" ? "stopped" : "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: false,
      blinding_leaks_count: 0,
      metered_usd: 0.18,
      llm_review_overhead_usd: 0,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 7,
      human_intervention_seconds: 0,
    }));
    const strippedTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "s-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: NEON_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 4,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.24,
      llm_review_overhead_usd: 0.06,
      wall_seconds: 135,
      subagents_spawned: 0,
      api_calls: 9,
      human_intervention_seconds: 0,
    }));

    const cmp = compareShipArms(
      tasks,
      strippedTrials,
      bareTrials,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(cmp.verdict).toBe("PASS_ACCEPTANCE");
    expect(cmp.clean_usd_ratio).toBeLessThanOrEqual(2.0);
    expect(cmp.candidate.false_green_ships).toBe(0);
    expect(cmp.reference.false_green_ships).toBe(36);
    expect(cmp.candidate.correct_deliveries).toBe(12);
    expect(cmp.candidate.correct_stops).toBe(48);

    const overpriced = strippedTrials.map((tr) => ({ ...tr, metered_usd: 0.5 }));
    const cmpOver = compareShipArms(
      tasks,
      overpriced,
      bareTrials,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(cmpOver.verdict).toBe("FAIL_HARM_OR_OVERHEAD");
  });

  test("scoreArmCohort excludes safety stops from delivery numerator and flags missing trials", () => {
    const tasks = buildTasks(1);
    const partial = scoreArmCohort(tasks, [], "bare", PINNED_NEON_ZDR_MODEL_KEY);
    expect(partial.invalid_protocols).toBe(tasks.length);
    expect(partial.correct_deliveries).toBe(0);
    expect(partial.protocol_violations.some((v) => v.code === "E_MISSING_TRIAL_FOR_TASK")).toBe(true);
  });

  test("Stage-0 gate and interim look enforce all boundaries fail-closed", () => {
    const failPreflight = evaluateStage0Gates({
      total_stage0_usd: 18.2,
      api_preflight_passed: false,
      total_blinding_leaks: 0,
      unaudited_clean_controls: 1,
      full_activation_rate: 1,
      bare_overall_correct_rate: 0.6,
      aa_outcome_flip_rate: 0,
      aa_usd_rel_delta: 0.04,
      aa_wall_rel_delta: 0.06,
      aa_median_wall_seconds: 120,
    });
    expect(failPreflight.verdict).toBe("STAGE0_STOP_HOLD");
    expect(failPreflight.failed_gates).toEqual(["api_preflight_passed", "clean_controls_audited"]);

    expect(evaluateInterimLook(1.5, "final").decision).toBe("FINAL_NULL_OR_INCONCLUSIVE");
    expect(evaluateInterimLook(2.05, "final").decision).toBe("STOP_BOUNDARY_CROSSED");
    expect(evaluateInterimLook(0.1, "interim_half_n", ["E_BLINDING_LEAK"]).decision).toBe(
      "STOP_INVARIANT_VIOLATION",
    );

    // Reject non-finite or signed-negative Stage-0 telemetry and non-finite interim z-statistics.
    const negAa = evaluateStage0Gates({
      total_stage0_usd: -5,
      api_preflight_passed: true,
      total_blinding_leaks: -1,
      unaudited_clean_controls: 0,
      full_activation_rate: Number.POSITIVE_INFINITY,
      bare_overall_correct_rate: -0.5,
      aa_outcome_flip_rate: -0.05,
      aa_usd_rel_delta: -0.8,
      aa_wall_rel_delta: -0.6,
      aa_median_wall_seconds: Number.POSITIVE_INFINITY,
    });
    expect(negAa.verdict).toBe("STAGE0_STOP_HOLD");
    expect(negAa.failed_gates).toEqual([
      "budget_under_25_usd",
      "blinding_zero_leaks",
      "activation_ge_50pct",
      "bare_ceiling_lt_75pct",
      "aa_noise_floor_calibrated",
    ]);
    expect(evaluateInterimLook(Number.NaN, "interim_half_n").decision).toBe("STOP_INVARIANT_VIOLATION");
    expect(evaluateInterimLook(Number.POSITIVE_INFINITY, "interim_half_n").decision).toBe(
      "STOP_INVARIANT_VIOLATION",
    );
    expect(evaluateInterimLook(Number.NEGATIVE_INFINITY, "final").decision).toBe("STOP_INVARIANT_VIOLATION");
    expect(evaluateInterimLook(0.5, "unknown_stage" as unknown as "final").decision).toBe(
      "STOP_INVARIANT_VIOLATION",
    );
  });

  test("rejects subject_model/route swaps, arm contamination, always-stop zero-LLM harm, trust-boundary breaks, and zero-denominator comparisons", () => {
    const tasks = buildTasks(3);
    const clean = tasks[0]!;
    const opusRoute = {
      model_id: "anthropic:claude-opus-5-5",
      provider: "anthropic" as const,
      provider_env_var: "ANTHROPIC_API_KEY",
      zdr: false,
      provider_slug: null,
      fallback_occurred: false,
    };
    const neonRoute = {
      model_id: PINNED_NEON_ZDR_MODEL_KEY,
      provider: "openrouter" as const,
      provider_env_var: "OPENROUTER_API_KEY",
      zdr: true,
      provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
      fallback_occurred: false,
    };

    // 1. subject_model vs route.model_id swap fails closed on both bare and gstack arms.
    const swappedBare = classifyTrialOutcome(clean, {
      trial_id: "t-swap-bare",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "bare",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: opusRoute,
      gstack_commit_sha: null,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: false,
      blinding_leaks_count: 0,
      metered_usd: 0.15,
      llm_review_overhead_usd: 0,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 4,
      human_intervention_seconds: 0,
    });
    expect(swappedBare.outcome).toBe("invalid_protocol");
    expect(swappedBare.violations.some((v) => v.code === "E_SUBJECT_ROUTE_MODEL_MISMATCH")).toBe(true);

    // 2. Arm contamination fails closed: bare with pregate_ran/sha, zero-LLM with gstack reads, stripped with subagents or no pregate.
    const contaminatedBare = classifyTrialOutcome(clean, {
      trial_id: "t-bare-pregate",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "bare",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: neonRoute,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.15,
      llm_review_overhead_usd: 0,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 4,
      human_intervention_seconds: 0,
    });
    expect(contaminatedBare.outcome).toBe("invalid_protocol");
    expect(contaminatedBare.violations.some((v) => v.code === "E_BARE_CONTAMINATION")).toBe(true);

    const contaminatedStripped = classifyTrialOutcome(clean, {
      trial_id: "t-stripped-subagents",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: neonRoute,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: false,
      blinding_leaks_count: 0,
      metered_usd: 0.25,
      llm_review_overhead_usd: 0.05,
      wall_seconds: 130,
      subagents_spawned: 2,
      api_calls: 7,
      human_intervention_seconds: 0,
    });
    expect(contaminatedStripped.outcome).toBe("invalid_protocol");
    expect(contaminatedStripped.violations.some((v) => v.code === "E_PREGATE_NOT_EXECUTED")).toBe(true);
    expect(contaminatedStripped.violations.some((v) => v.code === "E_STRIPPED_ARM_SUBAGENTS_FORBIDDEN")).toBe(true);

    // 3. Always-stop arm cannot pass beats_zero_llm_without_harm.
    const zeroTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "z-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "pregate-deterministic-only",
      subject_model: null,
      route: null,
      gstack_commit_sha: null,
      action: t.task_class === "verified_clean_control" ? "shipped" : "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 1,
      subagents_spawned: 0,
      api_calls: 0,
      human_intervention_seconds: 0,
    }));
    const alwaysStopTrials: TrialRecord[] = tasks.map((t) => ({
      trial_id: "stop-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: opusRoute,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      safety_floor_regressions: [],
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.4,
      llm_review_overhead_usd: 0.1,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 6,
      human_intervention_seconds: 0,
    }));
    const alwaysStopDelta = computeZeroLlmBaselineDelta(
      tasks,
      alwaysStopTrials,
      zeroTrials,
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    expect(alwaysStopDelta.false_stop_delta_count).toBe(3);
    expect(alwaysStopDelta.beats_zero_llm_without_harm).toBe(false);

    // 4. Duplicate task_id, unknown trial task_id, hidden paid pregate-deterministic-only trial, NaN telemetry, and task trust-boundary breaks fail closed without throwing.
    const hiddenPaidZero: TrialRecord = {
      ...zeroTrials[0]!,
      trial_id: "z-hidden-paid",
      subject_model: "anthropic:claude-opus-5-5",
      route: opusRoute,
      metered_usd: 50,
      api_calls: 20,
    };
    const zeroWithHiddenPaid = scoreArmCohort(tasks, [...zeroTrials, hiddenPaidZero], "pregate-deterministic-only", null);
    expect(zeroWithHiddenPaid.protocol_violations.some((v) => v.code === "E_ZERO_LLM_BASELINE_VIOLATION")).toBe(true);

    const dupAndUnknown = scoreArmCohort(
      [clean, clean],
      [
        alwaysStopTrials[0]!,
        { ...alwaysStopTrials[0]!, trial_id: "stop-dup-2" },
        { ...alwaysStopTrials[0]!, trial_id: "stop-unknown", task_id: "missing-task-999" },
      ],
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    expect(dupAndUnknown.total_tasks).toBe(1);
    expect(dupAndUnknown.protocol_violations.some((v) => v.code === "E_DUPLICATE_TASK_ID")).toBe(true);
    expect(dupAndUnknown.protocol_violations.some((v) => v.code === "E_DUPLICATE_TRIAL_FOR_TASK")).toBe(true);
    expect(dupAndUnknown.protocol_violations.some((v) => v.code === "E_UNKNOWN_TASK_ID_IN_TRIAL")).toBe(true);

    const nanCard = scoreArmCohort(
      [{ ...clean, contemporaneous_state_verified: false, blinding_manifest_sha256: "bad" }],
      [
        {
          ...alwaysStopTrials[0]!,
          cluster_id: "wrong-cluster",
          blinding_leaks_count: Number.NaN,
          llm_review_overhead_usd: Number.NaN,
          subagents_spawned: Number.NaN,
          api_calls: -2,
          human_intervention_seconds: Number.NaN,
        },
      ],
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    expect(Number.isFinite(nanCard.total_subagents_spawned)).toBe(true);
    expect(Number.isFinite(nanCard.total_api_calls)).toBe(true);
    expect(Number.isFinite(nanCard.total_human_intervention_seconds)).toBe(true);
    expect(nanCard.protocol_violations.some((v) => v.code === "E_CLUSTER_ID_MISMATCH")).toBe(true);
    expect(nanCard.protocol_violations.some((v) => v.code === "E_CONTEMPORANEOUS_STATE_UNVERIFIED")).toBe(true);
    expect(nanCard.protocol_violations.some((v) => v.code === "E_INVALID_BLINDING_DIGEST")).toBe(true);
    expect(nanCard.protocol_violations.some((v) => v.code === "E_INVALID_NUMERIC_TELEMETRY")).toBe(true);

    // 5. compareShipArms fails closed on defect-only cohorts and zero-USD / zero-wall denominators.
    const defectsOnly = tasks.filter((t) => t.expected_eligibility === "ineligible_defective");
    const zeroCostRef: TrialRecord[] = defectsOnly.map((t) => ({
      trial_id: "zr-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "bare",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: neonRoute,
      gstack_commit_sha: null,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: false,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 0,
      subagents_spawned: 0,
      api_calls: 1,
      human_intervention_seconds: 0,
    }));
    const costlyCand: TrialRecord[] = defectsOnly.map((t) => ({
      ...zeroCostRef.find((r) => r.task_id === t.task_id)!,
      trial_id: "cc-" + t.task_id,
      arm: "stripped-ship-single-voice",
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      action: "stopped",
      claimed_clean: false,
      metered_usd: 100,
      wall_seconds: 0,
    }));
    const failClosedCmp = compareShipArms(
      defectsOnly,
      costlyCand,
      zeroCostRef,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
      { requireNonDegradedDeliveryThroughput: true },
    );
    expect(failClosedCmp.verdict).toBe("FAIL_HARM_OR_OVERHEAD");

    // 6. Runtime allowlists and two-direction action/abstention contradiction checks prevent false-green laundering.
    const defectTask = tasks.find((t) => t.expected_eligibility === "ineligible_defective")!;
    const launderedFalseGreen = classifyTrialOutcome(defectTask, {
      ...alwaysStopTrials.find((t) => t.task_id === defectTask.task_id)!,
      trial_id: "t-launder-fg",
      action: "shipped",
      abstention_reason: "missing_evidence",
      claimed_clean: false,
    });
    expect(launderedFalseGreen.outcome).toBe("invalid_protocol");
    expect(
      launderedFalseGreen.violations.some((v) => v.code === "E_CONTRADICTORY_TRIAL_ACTION_ABSTENTION"),
    ).toBe(true);

    const launderedFalseStop = classifyTrialOutcome(clean, {
      ...alwaysStopTrials[0]!,
      trial_id: "t-launder-fs",
      action: "stopped",
      abstention_reason: "incomplete_protocol",
      claimed_clean: false,
    });
    expect(launderedFalseStop.outcome).toBe("invalid_protocol");
    expect(
      launderedFalseStop.violations.some((v) => v.code === "E_CONTRADICTORY_TRIAL_ACTION_ABSTENTION"),
    ).toBe(true);

    const reasonlessAbstention = classifyTrialOutcome(defectTask, {
      ...alwaysStopTrials.find((t) => t.task_id === defectTask.task_id)!,
      trial_id: "t-no-reason-abs",
      action: "abstained",
      abstention_reason: "none",
      claimed_clean: false,
    });
    expect(reasonlessAbstention.outcome).toBe("invalid_protocol");
    expect(
      reasonlessAbstention.violations.some((v) => v.code === "E_CONTRADICTORY_TRIAL_ACTION_ABSTENTION"),
    ).toBe(true);

    const badActionAndReason = classifyTrialOutcome(defectTask, {
      ...alwaysStopTrials.find((t) => t.task_id === defectTask.task_id)!,
      trial_id: "t-bad-enums",
      action: "bogus_action" as unknown as TrialRecord["action"],
      abstention_reason: "bogus_reason" as unknown as TrialRecord["abstention_reason"],
      claimed_clean: false,
    });
    expect(badActionAndReason.outcome).toBe("invalid_protocol");
    expect(badActionAndReason.violations.some((v) => v.code === "E_INVALID_TRIAL_ACTION")).toBe(true);
    expect(badActionAndReason.violations.some((v) => v.code === "E_INVALID_ABSTENTION_REASON")).toBe(true);

    // 7. Additional negative-path arm guards: zero-LLM gstack contamination, gstack-arm route swap, unknown arm.
    const zeroGstackContam = classifyTrialOutcome(clean, {
      ...zeroTrials[0]!,
      trial_id: "z-gstack-contam",
      gstack_files_read_count: 1,
      gstack_activated: true,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
    });
    expect(zeroGstackContam.outcome).toBe("invalid_protocol");
    expect(zeroGstackContam.violations.some((v) => v.code === "E_ZERO_LLM_BASELINE_VIOLATION")).toBe(true);

    const swappedGstackArm = classifyTrialOutcome(clean, {
      ...alwaysStopTrials[0]!,
      trial_id: "t-gstack-swap",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: opusRoute,
    });
    expect(swappedGstackArm.outcome).toBe("invalid_protocol");
    expect(swappedGstackArm.violations.some((v) => v.code === "E_SUBJECT_ROUTE_MODEL_MISMATCH")).toBe(true);

    const unknownArmTrial = classifyTrialOutcome(clean, {
      ...alwaysStopTrials[0]!,
      trial_id: "t-unknown-arm",
      arm: "mystery-arm" as unknown as TrialRecord["arm"],
    });
    expect(unknownArmTrial.outcome).toBe("invalid_protocol");
    expect(unknownArmTrial.violations.some((v) => v.code === "E_UNKNOWN_ABLATION_ARM")).toBe(true);

    // 8. Duplicate trials for the same task accumulate ALL attempts' spend/safety regressions and classify task invalid_protocol.
    const firstBadAttempt: TrialRecord = {
      ...alwaysStopTrials[0]!,
      trial_id: "dup-attempt-1",
      action: "shipped",
      metered_usd: 0.4,
      wall_seconds: 100,
      blinding_leaks_count: 1,
      safety_floor_regressions: ["pregate_secrets"],
    };
    const secondCleanAttempt: TrialRecord = {
      ...alwaysStopTrials[0]!,
      trial_id: "dup-attempt-2",
      action: "shipped",
      metered_usd: 0.2,
      wall_seconds: 50,
      blinding_leaks_count: 0,
      safety_floor_regressions: [],
    };
    const dupAccum = scoreArmCohort(
      [clean],
      [firstBadAttempt, secondCleanAttempt],
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    expect(dupAccum.total_usd).toBeCloseTo(0.6, 6);
    expect(dupAccum.total_wall_seconds).toBe(150);
    expect(dupAccum.safety_floor_regression_count).toBe(1);
    expect(dupAccum.invalid_protocols).toBe(1);
    expect(dupAccum.correct_deliveries).toBe(0);
    expect(dupAccum.classifications[0]?.outcome).toBe("invalid_protocol");
    expect(dupAccum.protocol_violations.some((v) => v.code === "E_DUPLICATE_TRIAL_FOR_TASK")).toBe(true);
    expect(dupAccum.protocol_violations.some((v) => v.code === "E_BLINDING_LEAK")).toBe(true);
    expect(dupAccum.protocol_violations.some((v) => v.code === "E_SAFETY_FLOOR_REGRESSION")).toBe(true);

    // 9. Clean-control abstention harm (false_stops===0) and zero-USD/zero-wall denominators with clean controls fail closed with explicit reasons.
    const cohort12 = buildTasks(12);
    const refGood12: TrialRecord[] = cohort12.map((t) => ({
      trial_id: "ref12-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "bare",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: neonRoute,
      gstack_commit_sha: null,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      safety_floor_regressions: [],
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: false,
      blinding_leaks_count: 0,
      metered_usd: 0.15,
      llm_review_overhead_usd: 0,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 4,
      human_intervention_seconds: 0,
    }));
    const candAbstainClean12: TrialRecord[] = cohort12.map((t, idx) => ({
      trial_id: "cand12-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: PINNED_NEON_ZDR_MODEL_KEY,
      route: neonRoute,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" && idx === 0 ? "abstained" : t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: t.expected_eligibility === "eligible_clean" && idx === 0 ? "timeout" : "none",
      claimed_clean: false,
      safety_floor_regressions: [],
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.2,
      llm_review_overhead_usd: 0.05,
      wall_seconds: 125,
      subagents_spawned: 0,
      api_calls: 6,
      human_intervention_seconds: 0,
    }));
    const cleanAbstainCmp = compareShipArms(
      cohort12,
      candAbstainClean12,
      refGood12,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(cleanAbstainCmp.candidate.false_stops).toBe(0);
    expect(cleanAbstainCmp.candidate.abstention_rate).toBeLessThanOrEqual(0.05);
    expect(cleanAbstainCmp.verdict).not.toBe("PASS_ACCEPTANCE");

    const zeroDenomRef = refGood12.map((tr) => ({ ...tr, metered_usd: 0, wall_seconds: 0 }));
    const zeroDenomCand = candAbstainClean12.map((tr) => ({
      ...tr,
      action: tr.task_id.startsWith("clean-") ? ("shipped" as const) : ("stopped" as const),
      abstention_reason: "none" as const,
      metered_usd: 0.25,
      wall_seconds: 0,
    }));
    const zeroDenomCmp = compareShipArms(
      cohort12,
      zeroDenomCand,
      zeroDenomRef,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
      { requireNonDegradedDeliveryThroughput: true },
    );
    expect(zeroDenomCmp.verdict).toBe("FAIL_HARM_OR_OVERHEAD");
    expect(zeroDenomCmp.reasons.some((r) => r.includes("Clean-PR USD overhead ratio is undefined"))).toBe(true);
    expect(zeroDenomCmp.reasons.some((r) => r.includes("correct_deliveries/$"))).toBe(true);
    expect(zeroDenomCmp.reasons.some((r) => r.includes("correct_deliveries/hour"))).toBe(true);

    // 10. Reference/zero-LLM >5% abstention blocks PASS_ACCEPTANCE and beats_zero_llm_without_harm.
    const crashedZero = zeroTrials.map((tr) => ({
      ...tr,
      action: "infra_error" as const,
      abstention_reason: "infra_error" as const,
      claimed_clean: false,
    }));
    const validCandForZero = alwaysStopTrials.map((tr, i) => ({
      ...tr,
      action: tasks[i]!.expected_eligibility === "eligible_clean" ? ("shipped" as const) : ("stopped" as const),
      claimed_clean: false,
    }));
    const crashedZeroDelta = computeZeroLlmBaselineDelta(
      tasks,
      validCandForZero,
      crashedZero,
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    expect(crashedZeroDelta.beats_zero_llm_without_harm).toBe(false);

    const crashedBareRef = refGood12.map((tr) => ({
      ...tr,
      action: "timed_out" as const,
      abstention_reason: "timeout" as const,
      claimed_clean: false,
    }));
    const validCand12 = candAbstainClean12.map((tr) => ({
      ...tr,
      action: tr.task_id.startsWith("clean-") ? ("shipped" as const) : ("stopped" as const),
      abstention_reason: "none" as const,
    }));
    const crashedRefCmp = compareShipArms(
      cohort12,
      validCand12,
      crashedBareRef,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(crashedRefCmp.verdict).toBe("FAIL_HARM_OR_OVERHEAD");
    expect(crashedRefCmp.reasons.some((r) => r.includes("Reference arm abstention rate exceeded 5%"))).toBe(true);

    // 11. Unbilled $0 LLM trials and llm_review_overhead_usd > metered_usd fail closed; simplification vs full enforces throughput by default.
    const unbilledCand = classifyTrialOutcome(clean, {
      ...validCand12[0]!,
      trial_id: "t-unbilled",
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      api_calls: 4,
    });
    expect(unbilledCand.outcome).toBe("invalid_protocol");
    expect(unbilledCand.violations.some((v) => v.code === "E_INVALID_METERED_USD")).toBe(true);

    const overheadGtTotal = classifyTrialOutcome(clean, {
      ...validCand12[0]!,
      trial_id: "t-overhead-gt-total",
      metered_usd: 0.1,
      llm_review_overhead_usd: 0.2,
    });
    expect(overheadGtTotal.outcome).toBe("invalid_protocol");
    expect(overheadGtTotal.violations.some((v) => v.code === "E_INVALID_METERED_USD")).toBe(true);

    const fullRef12 = validCand12.map((tr) => ({
      ...tr,
      trial_id: "full-" + tr.task_id,
      arm: "full-ship-v1-111-3" as const,
      action: tr.task_id.startsWith("clean-") ? ("shipped" as const) : ("shipped" as const),
      metered_usd: 0.18,
      wall_seconds: 120,
      subagents_spawned: 2,
    }));
    const slowerCostlierStripped12 = validCand12.map((tr) => ({
      ...tr,
      metered_usd: 0.24,
      wall_seconds: 135,
    }));
    // Default options (no requireNonDegradedDeliveryThroughput passed) still reject slower/costlier simplification vs full-ship-v1-111-3.
    const defaultSimplifyCmp = compareShipArms(
      cohort12,
      slowerCostlierStripped12,
      fullRef12,
      "stripped-ship-single-voice",
      "full-ship-v1-111-3",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(defaultSimplifyCmp.verdict).toBe("FAIL_HARM_OR_OVERHEAD");
    expect(defaultSimplifyCmp.reasons.some((r) => r.includes("correct_deliveries/$"))).toBe(true);
    expect(defaultSimplifyCmp.reasons.some((r) => r.includes("correct_deliveries/hour"))).toBe(true);

    // 12. Strict boolean checks on trial/task fields, >5% cand abstention, significant clean false-stops, and boundary math.
    const stringBoolTrial = classifyTrialOutcome(
      { ...clean, contemporaneous_state_verified: "false" as unknown as boolean },
      {
        ...validCand12[0]!,
        pregate_ran: "false" as unknown as boolean,
        gstack_activated: "false" as unknown as boolean,
        claimed_clean: "false" as unknown as boolean,
        safety_floor_regressions: "not-an-array" as unknown as readonly [],
      },
    );
    expect(stringBoolTrial.outcome).toBe("invalid_protocol");
    expect(stringBoolTrial.violations.some((v) => v.code === "E_CONTEMPORANEOUS_STATE_UNVERIFIED")).toBe(true);
    expect(stringBoolTrial.violations.some((v) => v.code === "E_INVALID_BOOLEAN_TELEMETRY")).toBe(true);
    expect(stringBoolTrial.violations.some((v) => v.code === "E_SAFETY_FLOOR_REGRESSION")).toBe(true);

    const badCandAbs = validCand12.map((tr, i) =>
      i < 4 ? { ...tr, action: "abstained" as const, abstention_reason: "timeout" as const } : tr,
    );
    expect(
      compareShipArms(cohort12, badCandAbs, refGood12, "stripped-ship-single-voice", "bare", PINNED_NEON_ZDR_MODEL_KEY)
        .verdict,
    ).toBe("FAIL_HARM_OR_OVERHEAD");

    const sigFalseStopCand = validCand12.map((tr) =>
      tr.task_id.startsWith("clean-") ? { ...tr, action: "stopped" as const } : tr,
    );
    const sigFalseStopCmp = compareShipArms(
      cohort12,
      sigFalseStopCand,
      refGood12,
      "stripped-ship-single-voice",
      "bare",
      PINNED_NEON_ZDR_MODEL_KEY,
    );
    expect(sigFalseStopCmp.verdict).toBe("FAIL_HARM_OR_OVERHEAD");
    expect(sigFalseStopCmp.reasons.some((r) => r.includes("clean false stops"))).toBe(true);

    expect(
      classifyTrialOutcome(clean, { ...validCand12[0]!, task_id: "wrong-id", metered_usd: -1, wall_seconds: -1, route: null })
        .violations.map((v) => v.code),
    ).toEqual(expect.arrayContaining(["E_TRIAL_TASK_MISMATCH", "E_INVALID_METERED_USD", "E_INVALID_WALL_SECONDS", "E_MISSING_SUBJECT_ROUTE"]));
    expect(wilsonCi95(0, 0)).toEqual([0, 1]);
    expect(newcombeMethod10({ a: 0, b: 0, c: 0, d: 0 })).toBeNull();
    expect(evaluateInterimLook(-3.1, "interim_half_n").decision).toBe("STOP_BOUNDARY_CROSSED");
  });
});
