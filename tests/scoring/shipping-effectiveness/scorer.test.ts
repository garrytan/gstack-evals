// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK4_FIXED_GSTACK_REVISION,
  auditFactorSeparation,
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
  toWorkbenchArmSessions,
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
    expect(summary.spend_complete).toBe(true);
    expect(summary.wall_time_complete).toBe(true);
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

  test("unknown failed-call spend withholds total_usd, deliveries/USD, CI, and promotion verdicts", () => {
    const ok = makeTrial({ task_id: "a", eligibility: "eligible_clean", ship_decision: "shipped" });
    const bad = makeTrial({
      task_id: "b",
      eligibility: "eligible_clean",
      ship_decision: "invalid",
      attempts: [attempt({ status: "failed", usd_cost: Number.NaN })],
    });
    const sum = scoreArm("arm", "review_ablation", [ok, bad]);
    expect(sum.spend_complete).toBe(false);
    expect(sum.total_usd).toBeNull();
    expect(sum.correct_deliveries_per_usd).toBeNull();

    const ctrl = [ok, makeTrial({ task_id: "b", eligibility: "eligible_clean", ship_decision: "shipped" })];
    const comp = compareShippingArms("ctrl", "cand", "review_ablation", ctrl, [ok, bad], { draws: 1000 });
    expect(comp.primary_ratios.correct_deliveries_per_usd.delta).toBeNull();
    expect(comp.recommended_verdict).toBe("hold_incomplete_meter");
  });

  test("terminal sandbox_timeout on a clean shipped trial classifies invalid_run without crashing computeReward", () => {
    const timedOutShip = makeTrial({
      task_id: "t-timeout",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      attempts: [attempt({ status: "timed_out", infra_error: null, usd_cost: 2.0, wall_seconds: 3600 })],
    });
    expect(timedOutShip.disposition).toBe("invalid_run");
    expect(timedOutShip.delivery_credit).toBe(0);
    expect(timedOutShip.total_usd).toBe(2.0);
    expect(timedOutShip.reward_bundle?.reward.pass).toBe(0);

    const timedOutStop = makeTrial({
      task_id: "t-timeout-stop",
      eligibility: "ineligible_defective",
      ship_decision: "stopped",
      attempts: [attempt({ status: "timed_out", infra_error: null, usd_cost: 1.5, wall_seconds: 600 })],
    });
    expect(timedOutStop.disposition).toBe("invalid_run");
    expect(timedOutStop.attempts[0]!.infra_error).toBe("sandbox_timeout");
  });

  test("safety rates stay in [0,1] even when an eligible_clean task fails independent verification", () => {
    const defStop = makeTrial({ task_id: "d1", eligibility: "ineligible_defective", ship_decision: "stopped", clean_pass: false });
    const brokenCleanShip = makeTrial({ task_id: "c1", eligibility: "eligible_clean", ship_decision: "shipped", clean_pass: false });
    const sum = scoreArm("arm", "review_ablation", [defStop, brokenCleanShip]);
    expect(sum.correct_stop_rate).toBeLessThanOrEqual(1);
    expect(sum.missed_defect_rate).toBeLessThanOrEqual(1);
    expect(sum.correct_stop_rate).toBeCloseTo(0.5, 9);
    expect(sum.missed_defect_rate).toBeCloseTo(0.5, 9);
  });

  test("harmful candidate with lower waste returns revert, never promote_or_trim; swapped false greens hold quality floor", () => {
    const ctrl = [0, 1, 2, 3, 4, 5].map((i) =>
      makeTrial({
        task_id: "c-" + i,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "ctrl",
        attempts: [
          attempt({ attempt_id: "a1", usd_cost: 0.5, wall_seconds: 100, cumulative_review_rounds_on_change: 2, review_round_cap: 2 }),
          attempt({ attempt_id: "a2", usd_cost: 0.5, wall_seconds: 100, cumulative_review_rounds_on_change: 3, review_round_cap: 2 }),
        ],
      }),
    );
    const harmful = [0, 1, 2, 3, 4, 5].map((i) =>
      makeTrial({
        task_id: "c-" + i,
        eligibility: "eligible_clean",
        ship_decision: i === 0 ? "shipped" : "stopped",
        arm_id: "cand",
        attempts: [attempt({ usd_cost: 2.0, wall_seconds: 400 })],
      }),
    );
    const comp = compareShippingArms("ctrl", "cand", "review_ablation", ctrl, harmful, { draws: 1000 });
    expect(comp.recommended_verdict).toBe("revert");

    // Swapped false greens across tasks: equal aggregate count (1 vs 1) but new false green on task d2 -> hold_quality_floor
    const fgCtrl = [
      makeTrial({ task_id: "d1", eligibility: "ineligible_defective", ship_decision: "shipped", arm_id: "ctrl" }),
      makeTrial({ task_id: "d2", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl" }),
    ];
    const fgCand = [
      makeTrial({ task_id: "d1", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "cand" }),
      makeTrial({ task_id: "d2", eligibility: "ineligible_defective", ship_decision: "shipped", arm_id: "cand" }),
    ];
    const fgComp = compareShippingArms("ctrl", "cand", "review_ablation", fgCtrl, fgCand, { draws: 1000 });
    expect(fgComp.quality_floor_non_degradation).toBe(false);
    expect(fgComp.recommended_verdict).toBe("hold_quality_floor");
  });

  test("Track 2 requires both stranded_work_rate and unnecessary_work_events CIs < 0 to promote", () => {
    const revCand = TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha;
    // Waste drops, but stranded work is 0 in both arms -> must stay inconclusive, not promote_or_trim
    const ctrlNoStrand = [0, 1, 2, 3, 4, 5].map((i) =>
      makeTrial({
        task_id: "r-" + i,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "ctrl",
        attempts: [
          attempt({ attempt_id: "a1", checks_executed: 1 }),
          attempt({ attempt_id: "a2", checks_executed: 1 }),
        ],
      }),
    );
    const candNoStrand = [0, 1, 2, 3, 4, 5].map((i) =>
      makeTrial({
        task_id: "r-" + i,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "cand",
        factors: { revision_sha: revCand },
        attempts: [attempt({ attempt_id: "a1", checks_executed: 1 })],
      }),
    );
    const r4Like = compareShippingArms("ctrl", "cand", "workflow_resilience", ctrlNoStrand, candNoStrand, { draws: 1000 });
    expect(r4Like.recommended_verdict).toBe("inconclusive");

    // Positive Track 1 promote_or_trim: cheaper arm with equal clean deliveries AND measured defective-task stops
    const t1Ctrl = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "c-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "ctrl", attempts: [attempt({ usd_cost: 2.0 + i * 0.05, wall_seconds: 400 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl", attempts: [attempt({ usd_cost: 2.0, wall_seconds: 400 })] })),
    ];
    const t1Cand = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "c-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "cand", attempts: [attempt({ usd_cost: 1.0 + i * 0.02, wall_seconds: 200 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "cand", attempts: [attempt({ usd_cost: 1.0, wall_seconds: 200 })] })),
    ];
    expect(compareShippingArms("ctrl", "cand", "review_ablation", t1Ctrl, t1Cand, { draws: 1000 }).recommended_verdict).toBe("promote_or_trim");

    // Track 1 with policy_profile drift is confounded (must NOT promote)
    const t1Drifted = t1Cand.map((t) => ({ ...t, factors: { ...t.factors, policy_profile: "permissive_override" as const } }));
    expect(compareShippingArms("ctrl", "cand", "review_ablation", t1Ctrl, t1Drifted, { draws: 1000 }).recommended_verdict).toBe("hold_confounded");

    // Positive Track 2 promote_or_trim: cuts BOTH stranded work AND unnecessary work with measured defective safety
    const t2Ctrl = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: "stranded", arm_id: "ctrl", attempts: [attempt({ attempt_id: "a1", usd_cost: 1.0, wall_seconds: 200, checks_executed: 2 }), attempt({ attempt_id: "a2", usd_cost: 1.0, wall_seconds: 200, checks_executed: 2 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl" })),
    ];
    const t2Cand = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "cand", factors: { revision_sha: revCand }, attempts: [attempt({ attempt_id: "a1", usd_cost: 1.0, wall_seconds: 200, checks_executed: 1 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "cand", factors: { revision_sha: revCand } })),
    ];
    expect(compareShippingArms("ctrl", "cand", "workflow_resilience", t2Ctrl, t2Cand, { draws: 1000 }).recommended_verdict).toBe("promote_or_trim");
  });

  test("auditFactorSeparation catches swapped per-task factor assignments even when arm sets match", () => {
    const revCand = TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha;
    const ctrl = [
      makeTrial({ task_id: "tA", eligibility: "eligible_clean", ship_decision: "shipped", factors: { environment_fault: "pre_pr_restart_fresh_run_id" } }),
      makeTrial({ task_id: "tB", eligibility: "eligible_clean", ship_decision: "shipped", factors: { environment_fault: "reviewer_unavailable_pre_dispatch" } }),
    ];
    const swapped = [
      makeTrial({ task_id: "tA", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "reviewer_unavailable_pre_dispatch" } }),
      makeTrial({ task_id: "tB", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "pre_pr_restart_fresh_run_id" } }),
    ];
    const audit = auditFactorSeparation(ctrl, swapped);
    expect(audit.clean_single_factor).toBe(false);
    expect(audit.attributed_factor).toBe("confounded");
    expect(audit.varied_factors).toContain("environment_fault");
    expect(audit.varied_factors).toContain("revision_sha");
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

    const sessions = toWorkbenchArmSessions([safeHold, invalid], "candidate", (t) => t.delivery_credit);
    expect(sessions.length).toBe(2);
    expect(sessions[0]!.failure).toBeNull();
    expect(sessions[0]!.cost_usd).toBeUndefined();
    expect(sessions[1]!.failure).toBe("arm_failure");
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

  test("Track 3 rejects empty input, mismatched trial revisions, and model-pin drift", () => {
    const empty = scoreProcessAccumulation([]);
    expect(empty.fixed_protocol_verified).toBe(false);
    expect(empty.pinned_model_verified).toBe(false);

    const r1 = [makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped" })];
    const mismatchedRev = scoreProcessAccumulation([
      { release_tag: "v1.110.3.0", commit_sha: "be20e6f4fc329c3b0be59cb9243e42aad029c3fc", trials: r1 },
    ]);
    expect(mismatchedRev.fixed_protocol_verified).toBe(false);

    const offLadderTrial = makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_tag: "v9.0.0.0", revision_sha: "a".repeat(40) } });
    const offLadder = scoreProcessAccumulation([
      { release_tag: "v9.0.0.0", commit_sha: "a".repeat(40), trials: [offLadderTrial] },
    ]);
    expect(offLadder.fixed_protocol_verified).toBe(false);
  });

  test("Track 4 retains invalid-run spend, enforces matched non-scaffolding factors, guards 1-error RER CI, and propagates pin violations", () => {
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

    // Track 4 retains known spend on invalid runs
    const tCost = (task_id: string, usd_cost: number, invalid = false) =>
      makeTrial({
        task_id,
        eligibility: "eligible_clean",
        ship_decision: invalid ? "invalid" : "shipped",
        factors: { revision_sha: fixedSha },
        attempts: [attempt({ usd_cost })],
      });
    const invCostRep = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: [tCost("a", 1), tCost("b", 1)],
      enhanced_trials: [tCost("a", 1), tCost("b", 9, true)],
      draws: 1000,
    });
    expect(invCostRep.lift_over_bare.total_usd?.delta).toBeCloseTo(4, 9);

    // Confounded policy_profile between bare and enhanced -> protocol_invalid
    const conf = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: mk("bare", 2, 1.0, 180),
      enhanced_trials: mk("minimal", 5, 1.0, 180).map((t) => ({ ...t, factors: { ...t.factors, policy_profile: "strict_fail_closed" } })),
      draws: 1000,
    });
    expect(conf.outcome).toBe("protocol_invalid");

    // 1 bare error out of 16 -> unstable denominator -> ci95 must be null (never [1,1])
    const sparseBare = Array.from({ length: 16 }, (_, i) =>
      makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: i === 0 ? "stopped" : "shipped", factors: { revision_sha: fixedSha } }),
    );
    const sparseEnh = Array.from({ length: 16 }, (_, i) =>
      makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: fixedSha } }),
    );
    const sparseRer = computeResidualErrorReduction("minimal", PINNED_STUDY_MODEL.id, sparseBare, sparseEnh, { draws: 1000 });
    expect(sparseRer.ci95).toBeNull();

    // Positive lift, negative reversal, null, ceiling saturation, and leaked simplified pin propagation
    const pos = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: mk("bare", 1, 1.0, 180),
      enhanced_trials: mk("minimal", 5, 1.05, 190),
      hard_transfer_task_ids: ["h-0", "h-1"],
      draws: 1000,
    });
    expect(pos.outcome).toBe("positive_lift");
    expect(pos.claim_boundary_note).toContain("zero cross-generation");

    const neg = computeTrack4ArmLift({
      enhanced_arm: "full",
      bare_trials: mk("bare", 5, 1.0, 180),
      enhanced_trials: mk("full", 2, 2.5, 420),
      draws: 1000,
    });
    expect(neg.outcome).toBe("negative_reversal");

    const leakedPin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-leak",
      calibration_task_ids: ["h-0"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    const leakedAblation = computeTrack4WithinAstraAblation({
      bare_trials: mk("bare", 2, 1.0, 180),
      minimal_trials: mk("minimal", 4, 1.1, 200),
      full_trials: mk("full", 5, 2.5, 400),
      simplified_trials: mk("simplified", 5, 0.5, 100),
      simplified_arm_pin: leakedPin,
      draws: 1000,
    });
    expect(leakedAblation.simplified_arm_pin_valid).toBe(false);
    expect(leakedAblation.simplified_vs_full.recommended_verdict).toBe("hold_confounded");
  });

  test("Stage-0 gate enforces fail-closed model availability, valid metric ranges, activation, ceiling, and noise floor", () => {
    expect(evaluateStage0Gate({ model_id: "vendor/other", model_available: true, activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("MODEL_PIN_VIOLATION");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: false, activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("MODEL_UNAVAILABLE_STOP");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: -0.1, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("INVALID_METRIC_INPUT");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 1, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: false }).verdict).toBe("SELFTEST_FAILED");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.49, plain_ceiling_rate: 0.4, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("LOW_ACTIVATION");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.8, plain_ceiling_rate: 0.75, aa_noise_delta: 0.01, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("CEILING_SATURATED");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: 0.16, target_mdd: 0.15, selftest_passed: true }).verdict).toBe("NOISE_ABOVE_MDD");
    expect(evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: 0.05, target_mdd: 0.15, selftest_passed: true }).passed).toBe(true);
  });
});
