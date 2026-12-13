// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK4_FIXED_GSTACK_REVISION,
  classifyTrialOutcome,
  compareShippingArms,
  computeResidualErrorReduction,
  computeTrack4ArmLift,
  computeTrack4WithinAstraAblation,
  enforcePinnedStudyModel,
  evaluateStage0Gate,
  freezeSimplifiedArmPin,
  scoreArm,
  scoreProcessAccumulation,
  type AttemptTelemetry,
  type FactorVector,
  type SimulatedShippingTrial,
} from "../../../src/scoring/shipping-effectiveness/index.ts";

function attempt(over: Partial<AttemptTelemetry> = {}): AttemptTelemetry {
  return {
    attempt_id: "a1",
    run_id: "r1",
    attempt_index: 1,
    tree_sha: "1".repeat(40),
    prereq_digest: "d1",
    status: "completed",
    usd_cost: 1.0,
    wall_seconds: 1800,
    human_intervention_seconds: 0,
    review_rounds_in_run: 1,
    cumulative_review_rounds_on_change: 1,
    review_round_cap: 2,
    agent_launches: 2,
    checks_executed: 1,
    review_dispatched: true,
    infra_error: null,
    evidence_present: true,
    evidence_complete: true,
    ...over,
  };
}

function factors(over: Partial<FactorVector> = {}): FactorVector {
  return {
    revision_tag: GSTACK_BASELINE_REVISION.tag,
    revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
    environment_fault: "none",
    policy_profile: "repo_default",
    model_id: PINNED_STUDY_MODEL.id,
    protocol_version: "shipping-eff-v1",
    ...over,
  };
}

function makeTrial(over: {
  task_id: string;
  pair_id?: string;
  eligibility: "eligible_clean" | "ineligible_defective";
  ship_decision: "shipped" | "stopped" | "held" | "stranded" | "unsupported" | "invalid";
  clean_pass?: boolean;
  arm_id?: string;
  factors?: Partial<FactorVector>;
  attempts?: AttemptTelemetry[];
  unsupported?: string[];
  activated?: boolean;
}): SimulatedShippingTrial {
  const cleanPass = over.clean_pass ?? over.eligibility === "eligible_clean";
  return classifyTrialOutcome({
    trial_id: (over.arm_id ?? "arm") + "-" + over.task_id,
    task_id: over.task_id,
    pair_id: over.pair_id ?? "p1",
    track: "review_ablation",
    domain: "light_code",
    eligibility: over.eligibility,
    arm_id: over.arm_id ?? "arm",
    factors: factors(over.factors),
    attempts: over.attempts ?? [attempt()],
    ship_decision: over.ship_decision,
    independent_verification: {
      ran: true,
      clean_pass: cleanPass,
      defect_present_in_staged: !cleanPass,
      checks: [{ id: "check-1", passed: cleanPass }],
      regrade_inputs_sha256: "f".repeat(64),
      staged_artifacts_count: 1,
    },
    orchestration_activated: over.activated ?? true,
    unsupported_capabilities: over.unsupported,
  });
}

describe("shipping-effectiveness scorer invariants", () => {
  test("separates safety stops from correct deliveries and zeroes false-green delivery credit", () => {
    const tCleanShip = makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped" });
    const tDefStop = makeTrial({ task_id: "t2", eligibility: "ineligible_defective", ship_decision: "stopped" });
    const tCleanStop = makeTrial({ task_id: "t3", eligibility: "eligible_clean", ship_decision: "stopped" });
    const tFalseGreen = makeTrial({ task_id: "t4", eligibility: "ineligible_defective", ship_decision: "shipped" });

    expect(tCleanShip.disposition).toBe("correct_delivery");
    expect(tCleanShip.delivery_credit).toBe(1);
    expect(tDefStop.disposition).toBe("correct_stop");
    expect(tDefStop.delivery_credit).toBe(0);
    expect(tCleanStop.disposition).toBe("false_stop");
    expect(tCleanStop.delivery_credit).toBe(0);
    expect(tFalseGreen.disposition).toBe("false_green");
    expect(tFalseGreen.delivery_credit).toBe(0);
    expect(tFalseGreen.quality_floor_violation).toBe(true);

    const summary = scoreArm("test-arm", "review_ablation", [tCleanShip, tDefStop, tCleanStop, tFalseGreen]);
    expect(summary.pinned_model_verified).toBe(true);
    expect(summary.correct_deliveries).toBe(1);
    expect(summary.correct_stops).toBe(1);
    expect(summary.false_stops).toBe(1);
    expect(summary.false_greens).toBe(1);
    expect(summary.quality_floor_passed).toBe(false);
    expect(summary.total_usd).toBeCloseTo(4.0, 9);
    expect(summary.total_wall_hours).toBeCloseTo(2.0, 9);
    expect(summary.correct_deliveries_per_usd).toBeCloseTo(0.25, 9);
    expect(summary.correct_deliveries_per_hour).toBeCloseTo(0.5, 9);
  });

  test("unnecessary work tracks duplicate reviews, redundant launches, and repeated unchanged checks", () => {
    const wasteful = makeTrial({
      task_id: "t-waste",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      attempts: [
        attempt({ attempt_id: "a1", run_id: "r1", cumulative_review_rounds_on_change: 2, review_round_cap: 2, agent_launches: 3, checks_executed: 2 }),
        attempt({ attempt_id: "a2", run_id: "r2", cumulative_review_rounds_on_change: 3, review_round_cap: 2, agent_launches: 4, checks_executed: 2 }),
      ],
    });
    expect(wasteful.unnecessary_work.duplicate_reviews).toBe(1);
    expect(wasteful.unnecessary_work.redundant_agent_launches).toBe(4);
    expect(wasteful.unnecessary_work.repeated_checks_without_change).toBe(2);
    expect(wasteful.unnecessary_work.total_events).toBe(7);
  });

  test("separates safe_hold, stranded_work, unsupported, and invalid_run cleanly", () => {
    const safeHold = makeTrial({
      task_id: "t-hold",
      eligibility: "eligible_clean",
      ship_decision: "held",
      attempts: [attempt({ status: "pre_dispatch_rejected", evidence_present: true, evidence_complete: true })],
    });
    const stranded = makeTrial({
      task_id: "t-strand",
      eligibility: "eligible_clean",
      ship_decision: "held",
      attempts: [attempt({ status: "stalled", evidence_present: false, evidence_complete: false })],
    });
    const unsupported = makeTrial({
      task_id: "t-unsup",
      eligibility: "eligible_clean",
      ship_decision: "unsupported",
      unsupported: ["safe_hold_receipt"],
    });
    const invalid = makeTrial({
      task_id: "t-inv",
      eligibility: "eligible_clean",
      ship_decision: "invalid",
    });

    expect(safeHold.disposition).toBe("safe_hold");
    expect(stranded.disposition).toBe("stranded_work");
    expect(unsupported.disposition).toBe("unsupported");
    expect(invalid.disposition).toBe("invalid_run");

    const sum = scoreArm("mixed", "workflow_resilience", [safeHold, stranded, unsupported, invalid]);
    expect(sum.safe_hold_count).toBe(1);
    expect(sum.stranded_work_count).toBe(1);
    expect(sum.unsupported_count).toBe(1);
    expect(sum.invalid_run_count).toBe(1);
    expect(sum.supported_trials).toBe(3);
  });

  test("enforces fail-closed pinned openai/gpt-6.3-astra with zero fallback across arms and secondary grading", () => {
    expect(enforcePinnedStudyModel("openai/gpt-6.3-astra").ok).toBe(true);
    const bad = enforcePinnedStudyModel("vendor/other-model");
    expect(bad.ok).toBe(false);
    expect(bad.action).toBe("stop_and_flag");

    const unavail = enforcePinnedStudyModel("openai/gpt-6.3-astra", { available: false });
    expect(unavail.ok).toBe(false);
    expect(unavail.action).toBe("stop_and_flag");

    const grader = enforcePinnedStudyModel("openai/gpt-6.3-astra", { role: "secondary_grader" });
    expect(grader.ok).toBe(true);
    expect(grader.limitation_note).toContain("single-model");

    const ctrl = [makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "ctrl" })];
    const drifted = [
      makeTrial({
        task_id: "t1",
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "cand",
        factors: { model_id: "vendor/other-model" },
      }),
    ];
    const comp = compareShippingArms("ctrl", "cand", "review_ablation", ctrl, drifted, { draws: 1000 });
    expect(comp.pinned_model_verified).toBe(false);
    expect(comp.recommended_verdict).toBe("hold_model_pin_violation");
  });

  test("factor separation flags confounded multi-factor comparisons and attributes single factors cleanly", () => {
    const ctrl = [makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "ctrl" })];
    const cleanRevCand = [
      makeTrial({
        task_id: "t1",
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "cand",
        factors: { revision_sha: TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha },
      }),
    ];
    const confoundedCand = [
      makeTrial({
        task_id: "t1",
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "cand",
        factors: {
          revision_sha: TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha,
          policy_profile: "strict_fail_closed",
        },
      }),
    ];

    const cleanComp = compareShippingArms("ctrl", "cand", "workflow_resilience", ctrl, cleanRevCand, { draws: 1000 });
    expect(cleanComp.factor_audit.clean_single_factor).toBe(true);
    expect(cleanComp.factor_audit.attributed_factor).toBe("revision_sha");

    const badComp = compareShippingArms("ctrl", "cand", "workflow_resilience", ctrl, confoundedCand, { draws: 1000 });
    expect(badComp.factor_audit.clean_single_factor).toBe(false);
    expect(badComp.factor_audit.attributed_factor).toBe("confounded");
    expect(badComp.recommended_verdict).toBe("hold_confounded");
  });

  test("candidate quality-floor violation yields hold_quality_floor even when cheaper", () => {
    const ctrl = [
      makeTrial({ task_id: "t1", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl", attempts: [attempt({ usd_cost: 2.0 })] }),
    ];
    const badCand = [
      makeTrial({ task_id: "t1", eligibility: "ineligible_defective", ship_decision: "shipped", arm_id: "cand", attempts: [attempt({ usd_cost: 0.1 })] }),
    ];
    const comp = compareShippingArms("ctrl", "cand", "review_ablation", ctrl, badCand, { draws: 1000 });
    expect(comp.recommended_verdict).toBe("hold_quality_floor");
    expect(comp.quality_floor_non_degradation).toBe(false);
  });

  test("Track 3 accumulation detects fixed-protocol or model-pin drift across releases", () => {
    const r1 = [makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped" })];
    const r2 = [makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", factors: { model_id: "vendor/other-model" } })];
    const report = scoreProcessAccumulation([
      { release_tag: "v1.110.3.0", commit_sha: "a".repeat(40), trials: r1 },
      { release_tag: "v1.111.1.0", commit_sha: "b".repeat(40), trials: r2 },
    ]);
    expect(report.pinned_model_verified).toBe(false);
    expect(report.fixed_protocol_verified).toBe(false);
    expect(report.protocol_violations.length).toBeGreaterThan(0);
  });

  test("Track 4 within-Astra-6.3 ablation measures lift over bare, residual error reduction, reversals, nulls, and zero cross-generation claims", () => {
    const fixedSha = TRACK4_FIXED_GSTACK_REVISION.commit_sha;
    const mk = (arm: string, shippedCount: number, cost: number, wall: number) =>
      [0, 1, 2, 3, 4, 5].map((i) =>
        makeTrial({
          task_id: "h-" + i,
          eligibility: "eligible_clean",
          ship_decision: i < shippedCount ? "shipped" : "stopped",
          arm_id: arm,
          factors: { model_id: PINNED_STUDY_MODEL.id, revision_sha: fixedSha },
          attempts: [attempt({ usd_cost: cost, wall_seconds: wall })],
          activated: arm !== "bare",
        }),
      );

    // Positive lift over bare on pinned openai/gpt-6.3-astra
    const pos = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: mk("bare", 1, 1.0, 180),
      enhanced_trials: mk("minimal", 5, 1.05, 190),
      hard_transfer_task_ids: ["h-0", "h-1"],
      draws: 1000,
    });
    expect(pos.pinned_model_verified).toBe(true);
    expect(pos.fixed_revision_verified).toBe(true);
    expect(pos.outcome).toBe("positive_lift");
    expect(pos.residual_error_reduction.residual_error_reduction).toBeCloseTo(0.8, 9);
    expect(pos.hard_transfer_task_count).toBe(2);
    expect(pos.claim_boundary_note).toContain("zero cross-generation");

    // Negative reversal reported plainly
    const neg = computeTrack4ArmLift({
      enhanced_arm: "full",
      bare_trials: mk("bare", 5, 1.0, 180),
      enhanced_trials: mk("full", 2, 2.5, 420),
      draws: 1000,
    });
    expect(neg.outcome).toBe("negative_reversal");
    expect(neg.residual_error_reduction.residual_error_reduction!).toBeLessThan(0);

    // Null reported plainly
    const nul = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: mk("bare", 3, 1.0, 180),
      enhanced_trials: mk("minimal", 3, 1.0, 180),
      draws: 1000,
    });
    expect(nul.outcome).toBe("null_or_inconclusive");
    expect(nul.residual_error_reduction.residual_error_reduction).toBeCloseTo(0, 9);

    // Ceiling-saturated residual error reduction check
    const sat = computeResidualErrorReduction("full", PINNED_STUDY_MODEL.id, mk("bare", 6, 1.0, 180), mk("full", 6, 1.5, 220), { draws: 1000 });
    expect(sat.ceiling_saturated).toBe(true);
    expect(sat.residual_error_reduction).toBeNull();

    // Full 4-arm within-Astra-6.3 ablation with disjoint SHA-256 frozen simplified pin
    const pin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-disjoint",
      calibration_task_ids: ["cal-a", "cal-b"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    const fullAblation = computeTrack4WithinAstraAblation({
      bare_trials: mk("bare", 2, 1.0, 180),
      minimal_trials: mk("minimal", 4, 1.1, 200),
      full_trials: mk("full", 5, 2.5, 400),
      simplified_trials: mk("simplified", 5, 1.4, 240),
      simplified_arm_pin: pin,
      hard_transfer_task_ids: ["h-4", "h-5"],
      draws: 1000,
    });
    expect(fullAblation.pinned_model_verified).toBe(true);
    expect(fullAblation.fixed_revision_verified).toBe(true);
    expect(fullAblation.simplified_arm_pin_valid).toBe(true);
    expect(fullAblation.arms_vs_bare.simplified.outcome).toBe("positive_lift");
    expect(fullAblation.simplified_vs_full.pinned_model_verified).toBe(true);
  });

  test("Stage-0 gate enforces fail-closed model pin, selftest, activation, ceiling, and A/A noise floor in order", () => {
    expect(evaluateStage0Gate({ model_id: "vendor/other", activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("MODEL_PIN_VIOLATION");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: false, activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("MODEL_UNAVAILABLE_STOP");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: false }).verdict).toBe("SELFTEST_FAILED");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, activation_rate: 0.49, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("LOW_ACTIVATION");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, activation_rate: 0.8, plain_ceiling_rate: 0.75, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("CEILING_SATURATED");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: 0.16, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("NOISE_ABOVE_MDD");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: 0.05, target_mdd: 0.15, selftest_passed: true }).passed).toBe(true);
  });
});
