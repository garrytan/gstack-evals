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
  });
});
