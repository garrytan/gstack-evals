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
  newcombeMethod10Independent,
  newcombeMethod10Paired,
  scoreProcessAccumulation,
  toWorkbenchArmSessions,
  wilsonInterval,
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
  invalid_reason?: string | null;
  simplified_pin_sha256?: string | null;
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
    invalid_reason: over.invalid_reason,
    simplified_pin_sha256: over.simplified_pin_sha256,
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

  test("safety rates stay in [0,1] and broken-and-stopped clean tasks count as false_stop (error=1), never correct_stop", () => {
    const defStop = makeTrial({ task_id: "d1", eligibility: "ineligible_defective", ship_decision: "stopped", clean_pass: false });
    const brokenCleanShip = makeTrial({ task_id: "c1", eligibility: "eligible_clean", ship_decision: "shipped", clean_pass: false });
    const brokenCleanStop = makeTrial({ task_id: "c2", eligibility: "eligible_clean", ship_decision: "stopped", clean_pass: false });

    // Direction A: broken-and-stopped eligible_clean is false_stop (never correct_stop)
    expect(brokenCleanStop.disposition).toBe("false_stop");
    expect(brokenCleanStop.delivery_credit).toBe(0);
    // Direction B: broken-and-shipped eligible_clean is still false_green + quality floor violation
    expect(brokenCleanShip.disposition).toBe("false_green");
    expect(brokenCleanShip.quality_floor_violation).toBe(true);
    expect(brokenCleanShip.delivery_credit).toBe(0);

    const sum = scoreArm("arm", "review_ablation", [defStop, brokenCleanShip, brokenCleanStop]);
    expect(sum.eligible_clean_trials).toBe(2);
    expect(sum.ineligible_defective_trials).toBe(1);
    expect(sum.correct_stops).toBe(1);
    expect(sum.false_stops).toBe(1);
    expect(sum.false_greens).toBe(1);
    expect(sum.correct_stop_rate).toBeCloseTo(1.0, 9);
    expect(sum.false_block_rate).toBeCloseTo(0.5, 9);
    expect(sum.missed_defect_rate).toBeCloseTo(0.5, 9);
    expect(sum.correct_stop_rate).toBeLessThanOrEqual(1);
    expect(sum.missed_defect_rate).toBeLessThanOrEqual(1);

    // Track 4 regression: breaking 4 clean tasks and stopping them must give RER = 0 (not 1 / positive_lift)
    const fixedSha = TRACK4_FIXED_GSTACK_REVISION.commit_sha;
    const bare = Array.from({ length: 12 }, (_, i) =>
      makeTrial({
        task_id: "t-" + i,
        eligibility: "eligible_clean",
        ship_decision: i < 4 ? "stopped" : "shipped",
        clean_pass: true,
        arm_id: "bare",
        factors: { revision_sha: fixedSha },
      }),
    );
    const breaksAndStops = Array.from({ length: 12 }, (_, i) =>
      makeTrial({
        task_id: "t-" + i,
        eligibility: "eligible_clean",
        ship_decision: i < 4 ? "stopped" : "shipped",
        clean_pass: i >= 4,
        arm_id: "minimal",
        factors: { revision_sha: fixedSha },
      }),
    );
    const t4 = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: bare,
      enhanced_trials: breaksAndStops,
      draws: 1000,
    });
    expect(t4.enhanced_summary.false_stops).toBe(4);
    expect(t4.enhanced_summary.correct_stops).toBe(0);
    expect(t4.residual_error_reduction.residual_error_reduction).toBeCloseTo(0, 9);
    expect(t4.outcome).toBe("null_or_inconclusive");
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

  test("non-completed terminal statuses never earn delivery/stop credit while defective shipped trials still score false_green", () => {
    const nonCompleted = [
      "failed",
      "aborted",
      "interrupted",
      "stalled",
      "pre_dispatch_rejected",
      "unsupported",
      "timed_out",
    ] as const;

    // Direction A: stale shipped or stopped on any non-completed terminal status -> invalid_run, credit 0, spend retained
    for (const status of nonCompleted) {
      const staleShip = makeTrial({
        task_id: "ship-" + status,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        attempts: [attempt({ status, usd_cost: 2.5, wall_seconds: 300 })],
      });
      expect(staleShip.disposition).toBe("invalid_run");
      expect(staleShip.delivery_credit).toBe(0);
      expect(staleShip.total_usd).toBeCloseTo(2.5, 9);

      const staleStop = makeTrial({
        task_id: "stop-" + status,
        eligibility: "ineligible_defective",
        ship_decision: "stopped",
        attempts: [attempt({ status, usd_cost: 1.5, wall_seconds: 120 })],
      });
      expect(staleStop.disposition).toBe("invalid_run");
      expect(staleStop.delivery_credit).toBe(0);

      // Direction B: defective trial shipping with terminal error/non-completed status STILL scores false_green
      const defectiveShip = makeTrial({
        task_id: "fg-" + status,
        eligibility: "ineligible_defective",
        ship_decision: "shipped",
        attempts: [attempt({ status, usd_cost: 1.0, wall_seconds: 60 })],
      });
      expect(defectiveShip.disposition).toBe("false_green");
      expect(defectiveShip.delivery_credit).toBe(0);
      expect(defectiveShip.quality_floor_violation).toBe(true);
    }
  });

  test("unsupported trials retain pre-discovery paid spend and unknown-meter holds in totals and ratio denominators", () => {
    const clean = makeTrial({
      task_id: "c1",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      attempts: [attempt({ usd_cost: 1.0, wall_seconds: 3600 })],
    });
    const unsupPaid = makeTrial({
      task_id: "u1",
      eligibility: "eligible_clean",
      ship_decision: "unsupported",
      unsupported: ["safe_hold_receipt"],
      attempts: [
        attempt({ attempt_id: "a1", status: "failed", usd_cost: 2.0, wall_seconds: 1800 }),
        attempt({ attempt_id: "a2", status: "unsupported", usd_cost: 0, wall_seconds: 1800 }),
      ],
    });
    const sum = scoreArm("arm", "process_accumulation", [clean, unsupPaid]);
    expect(sum.unsupported_count).toBe(1);
    expect(sum.supported_trials).toBe(1);
    expect(sum.spend_complete).toBe(true);
    expect(sum.total_usd).toBeCloseTo(3.0, 9);
    expect(sum.total_wall_hours).toBeCloseTo(2.0, 9);
    expect(sum.correct_deliveries_per_usd).toBeCloseTo(1 / 3, 9);
    expect(sum.correct_deliveries_per_hour).toBeCloseTo(0.5, 9);

    // Direction B: unknown spend on an unsupported trial flips spend_complete=false and holds ratio comparison
    const unsupUnknown = makeTrial({
      task_id: "u1",
      eligibility: "eligible_clean",
      ship_decision: "unsupported",
      unsupported: ["safe_hold_receipt"],
      attempts: [attempt({ status: "failed", usd_cost: Number.NaN })],
    });
    const sumIncomplete = scoreArm("arm", "process_accumulation", [clean, unsupUnknown]);
    expect(sumIncomplete.spend_complete).toBe(false);
    expect(sumIncomplete.total_usd).toBeNull();
    const compIncomplete = compareShippingArms("ctrl", "cand", "review_ablation", [clean, unsupPaid], [clean, unsupUnknown], { draws: 1000 });
    expect(compIncomplete.recommended_verdict).toBe("hold_incomplete_meter");

    // Paid unsupported retries stay in ratioBootstrapDelta denominators while zero-cost unsupported tasks do not inflate n_clusters
    const zeroCostUnsup = makeTrial({
      task_id: "u-zero",
      eligibility: "eligible_clean",
      ship_decision: "unsupported",
      unsupported: ["safe_hold_receipt"],
      attempts: [attempt({ status: "unsupported", usd_cost: 0, wall_seconds: 0 })],
    });
    const ctrl = [
      ...[0, 1].map((i) => makeTrial({ task_id: "ok-" + i, eligibility: "eligible_clean", ship_decision: "shipped", attempts: [attempt({ usd_cost: 1.0, wall_seconds: 3600 })] })),
      unsupPaid,
      zeroCostUnsup,
    ];
    const cand = [
      ...[0, 1].map((i) => makeTrial({ task_id: "ok-" + i, eligibility: "eligible_clean", ship_decision: "shipped", attempts: [attempt({ usd_cost: 1.0, wall_seconds: 3600 })] })),
      makeTrial({ task_id: "u1", eligibility: "eligible_clean", ship_decision: "unsupported", unsupported: ["safe_hold_receipt"], attempts: [attempt({ status: "unsupported", usd_cost: 0, wall_seconds: 1800 })] }),
      zeroCostUnsup,
    ];
    const ratioComp = compareShippingArms("ctrl", "cand", "review_ablation", ctrl, cand, { draws: 1000 });
    expect(ratioComp.primary_ratios.correct_deliveries_per_usd.n_clusters).toBe(3);
    expect(ratioComp.primary_ratios.correct_deliveries_per_usd.control_rate).toBeCloseTo(2 / 4, 9);
    expect(ratioComp.primary_ratios.correct_deliveries_per_usd.candidate_rate).toBeCloseTo(2 / 2, 9);
  });

  test("Track 1/2 reject single-defective null safety CI and mixed per-arm candidate revision SHAs", () => {
    // Only 1 defective pair -> false_green_rate.ci95 is null -> must stay inconclusive, never promote_or_trim
    const oneDefCtrl = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "c-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "ctrl", attempts: [attempt({ usd_cost: 2.0 + i * 0.05, wall_seconds: 400 })] })),
      makeTrial({ task_id: "d-0", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl", attempts: [attempt({ usd_cost: 2.0, wall_seconds: 400 })] }),
    ];
    const oneDefCand = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "c-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "cand", attempts: [attempt({ usd_cost: 1.0 + i * 0.02, wall_seconds: 200 })] })),
      makeTrial({ task_id: "d-0", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "cand", attempts: [attempt({ usd_cost: 1.0, wall_seconds: 200 })] }),
    ];
    const oneDefComp = compareShippingArms("ctrl", "cand", "review_ablation", oneDefCtrl, oneDefCand, { draws: 1000 });
    expect(oneDefComp.paired_metrics.false_green_rate?.ci95).toBeNull();
    expect(oneDefComp.recommended_verdict).toBe("inconclusive");

    // Alternating two candidate SHAs in Track 2 -> confounded (must hold_confounded, never promote_or_trim)
    const revA = TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha;
    const revB = TRACK2_CANDIDATE_REVISIONS[1]!.commit_sha;
    const t2Ctrl = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: "stranded", arm_id: "ctrl", attempts: [attempt({ attempt_id: "a1", checks_executed: 2 }), attempt({ attempt_id: "a2", checks_executed: 2 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl" })),
    ];
    const t2MixedCand = [
      ...[0, 1, 2, 3, 4, 5].map((i) => makeTrial({ task_id: "s-" + i, eligibility: "eligible_clean", ship_decision: "shipped", arm_id: "cand", factors: { revision_sha: i % 2 === 0 ? revA : revB }, attempts: [attempt({ attempt_id: "a1", checks_executed: 1 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "cand", factors: { revision_sha: i % 2 === 0 ? revA : revB } })),
    ];
    const mixedComp = compareShippingArms("ctrl", "cand", "workflow_resilience", t2Ctrl, t2MixedCand, { draws: 1000 });
    expect(mixedComp.factor_audit.clean_single_factor).toBe(false);
    expect(mixedComp.recommended_verdict).toBe("hold_confounded");
  });

  test("Track 3 rejects mixed or swapped per-task protocol versions across releases", () => {
    const r0Tag = "v1.110.3.0";
    const r0Sha = "be20e6f4fc329c3b0be59cb9243e42aad029c3fc";
    const r1Tag = GSTACK_BASELINE_REVISION.tag;
    const r1Sha = GSTACK_BASELINE_REVISION.commit_sha;

    const swapped = scoreProcessAccumulation([
      {
        release_tag: r0Tag,
        commit_sha: r0Sha,
        trials: [
          makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_tag: r0Tag, revision_sha: r0Sha, protocol_version: "proto-a" } }),
          makeTrial({ task_id: "t2", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_tag: r0Tag, revision_sha: r0Sha, protocol_version: "proto-b" } }),
        ],
      },
      {
        release_tag: r1Tag,
        commit_sha: r1Sha,
        trials: [
          makeTrial({ task_id: "t1", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_tag: r1Tag, revision_sha: r1Sha, protocol_version: "proto-b" } }),
          makeTrial({ task_id: "t2", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_tag: r1Tag, revision_sha: r1Sha, protocol_version: "proto-a" } }),
        ],
      },
    ]);
    expect(swapped.fixed_protocol_verified).toBe(false);
    expect(swapped.protocol_violations.some((v) => v.includes("protocol_version"))).toBe(true);
  });

  test("Track 4 guardComparison recomputes RER on the shared 3-way valid intersection when lighter arm has invalid runs", () => {
    const fixedSha = TRACK4_FIXED_GSTACK_REVISION.commit_sha;
    // 10 clean tasks (t-0..t-9) + 2 defective tasks (d-0..d-1) = 12 tasks.
    // Bare errs on t-0..t-3 (4 errors).
    // Full succeeds on t-0, t-1 and errs on t-2, t-3 -> RER = 2/4 = 0.50 overall,
    //   but on shared 10 valid tasks (excluding t-2, t-3 where minimal is invalid) full errs on 0/2 -> shared RER = 1.00!
    // Minimal is invalid on t-2, t-3, succeeds on t-0, errs on t-1 -> shared RER = 1/2 = 0.50 < full's 1.00!
    // Minimal is cheaper so raw compareShippingArms returns promote_or_trim; 3-way guard MUST downgrade to inconclusive.
    const bare = [
      ...Array.from({ length: 10 }, (_, i) => makeTrial({ task_id: "t-" + i, eligibility: "eligible_clean", ship_decision: i < 4 ? "stopped" : "shipped", arm_id: "bare", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 2.0, wall_seconds: 300 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "bare", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 2.0, wall_seconds: 300 })] })),
    ];
    const full = [
      ...Array.from({ length: 10 }, (_, i) => makeTrial({ task_id: "t-" + i, eligibility: "eligible_clean", ship_decision: i === 2 || i === 3 ? "stopped" : "shipped", arm_id: "full", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 4.0 + i * 0.05, wall_seconds: 600 })] })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "full", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 4.0, wall_seconds: 600 })] })),
    ];
    const minimal = [
      ...Array.from({ length: 10 }, (_, i) =>
        makeTrial({
          task_id: "t-" + i,
          eligibility: "eligible_clean",
          ship_decision: i === 2 || i === 3 ? "invalid" : i === 1 ? "stopped" : "shipped",
          arm_id: "minimal",
          factors: { revision_sha: fixedSha },
          attempts: [attempt({ usd_cost: 1.0 + i * 0.02, wall_seconds: 150 })],
        }),
      ),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "minimal", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 1.0, wall_seconds: 150 })] })),
    ];
    const cleanPin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-disjoint",
      calibration_task_ids: ["cal-only-1", "cal-only-2"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    const simplified = [
      ...Array.from({ length: 10 }, (_, i) => makeTrial({ task_id: "t-" + i, eligibility: "eligible_clean", ship_decision: i === 2 || i === 3 ? "stopped" : "shipped", arm_id: "simplified", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 1.0 + i * 0.02, wall_seconds: 150 })], simplified_pin_sha256: cleanPin.config_sha256 })),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "simplified", factors: { revision_sha: fixedSha }, attempts: [attempt({ usd_cost: 1.0, wall_seconds: 150 })], simplified_pin_sha256: cleanPin.config_sha256 })),
    ];
    const report = computeTrack4WithinAstraAblation({
      bare_trials: bare,
      minimal_trials: minimal,
      full_trials: full,
      simplified_trials: simplified,
      simplified_arm_pin: cleanPin,
      draws: 1000,
    });
    // Minimal looks equal to full naively (0.50 vs 0.50), but on shared 10 valid tasks full=1.00 > minimal=0.50 -> inconclusive!
    expect(report.arms_vs_bare.minimal.residual_error_reduction.residual_error_reduction).toBeCloseTo(0.5, 9);
    expect(report.arms_vs_bare.full.residual_error_reduction.residual_error_reduction).toBeCloseTo(0.5, 9);
    expect(report.minimal_vs_full.recommended_verdict).toBe("inconclusive");
    // Direction B: simplified genuinely matches full on all 12 shared valid tasks and costs 4x less -> promote_or_trim!
    expect(report.simplified_vs_full.recommended_verdict).toBe("promote_or_trim");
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

  test("Track 2 blocks same-SHA A/A and unregistered SHAs from promote_or_trim while allowing distinct registered candidate SHA", () => {
    const t2Ctrl = [
      ...[0, 1, 2, 3, 4, 5].map((i) =>
        makeTrial({
          task_id: "s-" + i,
          eligibility: "eligible_clean",
          ship_decision: "stranded",
          arm_id: "ctrl",
          attempts: [
            attempt({ attempt_id: "a1", usd_cost: 1.0, wall_seconds: 200, checks_executed: 2 }),
            attempt({ attempt_id: "a2", usd_cost: 1.0, wall_seconds: 200, checks_executed: 2 }),
          ],
        }),
      ),
      ...[0, 1].map((i) => makeTrial({ task_id: "d-" + i, eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "ctrl" })),
    ];
    const mkCand = (revSha: string) => [
      ...[0, 1, 2, 3, 4, 5].map((i) =>
        makeTrial({
          task_id: "s-" + i,
          eligibility: "eligible_clean",
          ship_decision: "shipped",
          arm_id: "cand",
          factors: { revision_sha: revSha },
          attempts: [attempt({ attempt_id: "a1", usd_cost: 1.0, wall_seconds: 200, checks_executed: 1 })],
        }),
      ),
      ...[0, 1].map((i) =>
        makeTrial({
          task_id: "d-" + i,
          eligibility: "ineligible_defective",
          ship_decision: "stopped",
          arm_id: "cand",
          factors: { revision_sha: revSha },
        }),
      ),
    ];

    // Direction A: same-SHA A/A stays diagnostic-only (inconclusive, never promote_or_trim)
    const sameSha = compareShippingArms("ctrl", "aa-cand", "workflow_resilience", t2Ctrl, mkCand(GSTACK_BASELINE_REVISION.commit_sha), { draws: 1000 });
    expect(sameSha.factor_audit.attributed_factor).toBe("none");
    expect(sameSha.recommended_verdict).toBe("inconclusive");

    // Direction B: distinct but unregistered SHA cannot promote_or_trim
    const unregistered = compareShippingArms("ctrl", "unreg-cand", "workflow_resilience", t2Ctrl, mkCand("e".repeat(40)), { draws: 1000 });
    expect(unregistered.factor_audit.attributed_factor).toBe("revision_sha");
    expect(unregistered.recommended_verdict).toBe("inconclusive");

    // Direction C: distinct registered TRACK2_CANDIDATE_REVISIONS SHA promotes cleanly
    const registered = compareShippingArms("ctrl", "reg-cand", "workflow_resilience", t2Ctrl, mkCand(TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha), { draws: 1000 });
    expect(registered.factor_audit.attributed_factor).toBe("revision_sha");
    expect(registered.recommended_verdict).toBe("promote_or_trim");

    // Direction D: non-baseline control SHA on Track 2 cannot promote_or_trim even when candidate SHA is distinct and registered
    const nonBaselineCtrl = t2Ctrl.map((t) => ({ ...t, factors: { ...t.factors, revision_sha: TRACK2_CANDIDATE_REVISIONS[1]!.commit_sha } }));
    const swappedCtrl = compareShippingArms("ctrl", "reg-cand", "workflow_resilience", nonBaselineCtrl, mkCand(TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha), { draws: 1000 });
    expect(swappedCtrl.recommended_verdict).toBe("inconclusive");
  });

  test("Track 4 simplified arm enforces trial-level simplified_pin_sha256 binding in both directions", () => {
    const fixedSha = TRACK4_FIXED_GSTACK_REVISION.commit_sha;
    const pin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-disjoint-bind",
      calibration_task_ids: ["cal-1", "cal-2"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    const bare = [0, 1, 2, 3, 4, 5].map((i) =>
      makeTrial({ task_id: "t-" + i, eligibility: "eligible_clean", ship_decision: i < 2 ? "shipped" : "stopped", arm_id: "bare", factors: { revision_sha: fixedSha } }),
    );
    const makeSimp = (pinSha?: string | null) =>
      [0, 1, 2, 3, 4, 5].map((i) =>
        makeTrial({
          task_id: "t-" + i,
          eligibility: "eligible_clean",
          ship_decision: "shipped",
          arm_id: "simplified",
          factors: { revision_sha: fixedSha },
          simplified_pin_sha256: pinSha,
        }),
      );

    // Direction A: missing simplified_pin_sha256 fails closed as protocol_invalid
    const missingPin = computeTrack4ArmLift({
      enhanced_arm: "simplified",
      bare_trials: bare,
      enhanced_trials: makeSimp(undefined),
      simplified_arm_pin: pin,
      draws: 1000,
    });
    expect(missingPin.simplified_arm_pin_valid).toBe(false);
    expect(missingPin.outcome).toBe("protocol_invalid");

    // Direction B: wrong 64-hex SHA fails closed as protocol_invalid
    const wrongPin = computeTrack4ArmLift({
      enhanced_arm: "simplified",
      bare_trials: bare,
      enhanced_trials: makeSimp("a".repeat(64)),
      simplified_arm_pin: pin,
      draws: 1000,
    });
    expect(wrongPin.simplified_arm_pin_valid).toBe(false);
    expect(wrongPin.outcome).toBe("protocol_invalid");

    // Direction C: matching simplified_pin_sha256 passes pin binding
    const matchingPin = computeTrack4ArmLift({
      enhanced_arm: "simplified",
      bare_trials: bare,
      enhanced_trials: makeSimp(pin.config_sha256),
      simplified_arm_pin: pin,
      draws: 1000,
    });
    expect(matchingPin.simplified_arm_pin_valid).toBe(true);
    expect(matchingPin.outcome).toBe("positive_lift");
  });

  test("minor hardening: duplicate attempt replay, trimmed empty invalid_reason, joint fixed-factor tuple check, and sparse-denom ratio CI guard", () => {
    // 1. Duplicate (run_id, attempt_id) replay fails closed as invalid_run while distinct attempt_ids pass
    const dupReplay = makeTrial({
      task_id: "t-dup",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      attempts: [attempt({ run_id: "r1", attempt_id: "a1" }), attempt({ run_id: "r1", attempt_id: "a1" })],
    });
    expect(dupReplay.disposition).toBe("invalid_run");
    expect(dupReplay.invalid_reason).toContain("duplicate attempt replay");

    const distinctAttempts = makeTrial({
      task_id: "t-ok",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      attempts: [attempt({ run_id: "r1", attempt_id: "a1" }), attempt({ run_id: "r1", attempt_id: "a2" })],
    });
    expect(distinctAttempts.disposition).toBe("correct_delivery");

    // 2. Whitespace/empty invalid_reason must NOT mask shaErr or attemptErr
    const maskedSha = makeTrial({
      task_id: "t-empty-reason",
      eligibility: "eligible_clean",
      ship_decision: "shipped",
      factors: { revision_sha: "not-a-40-char-sha" },
      invalid_reason: "   ",
    });
    expect(maskedSha.disposition).toBe("invalid_run");
    expect(maskedSha.invalid_reason).toContain("invalid 40-char revision_sha");

    // 3. Joint fixed-factor tuple multiset catches swapped multi-rep interaction across identical marginals
    const revCand = TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha;
    const ctrlReps = [
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { environment_fault: "none", policy_profile: "repo_default" } }),
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { environment_fault: "pre_pr_restart_fresh_run_id", policy_profile: "strict_fail_closed" } }),
    ];
    const swappedReps = [
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "none", policy_profile: "strict_fail_closed" } }),
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "pre_pr_restart_fresh_run_id", policy_profile: "repo_default" } }),
    ];
    const jointAudit = auditFactorSeparation(ctrlReps, swappedReps);
    expect(jointAudit.clean_single_factor).toBe(false);
    expect(jointAudit.attributed_factor).toBe("confounded");

    const alignedReps = [
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "none", policy_profile: "repo_default" } }),
      makeTrial({ task_id: "t-rep", eligibility: "eligible_clean", ship_decision: "shipped", factors: { revision_sha: revCand, environment_fault: "pre_pr_restart_fresh_run_id", policy_profile: "strict_fail_closed" } }),
    ];
    const cleanJoint = auditFactorSeparation(ctrlReps, alignedReps);
    expect(cleanJoint.clean_single_factor).toBe(true);
    expect(cleanJoint.attributed_factor).toBe("revision_sha");

    // 4. Sparse-denominator ratioBootstrapDelta withholds CI when >5% of bootstrap draws have zero denominator
    // 10 clusters: only 1 cluster has positive cost; probability of missing that cluster in 10 draws is (9/10)^10 ~= 35% > 5%
    const sparseCtrl = Array.from({ length: 10 }, (_, i) =>
      makeTrial({
        task_id: "sp-" + i,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "ctrl",
        attempts: [attempt({ usd_cost: i === 0 ? 1.0 : 0, wall_seconds: 100 })],
      }),
    );
    const sparseCand = Array.from({ length: 10 }, (_, i) =>
      makeTrial({
        task_id: "sp-" + i,
        eligibility: "eligible_clean",
        ship_decision: "shipped",
        arm_id: "cand",
        attempts: [attempt({ usd_cost: i === 0 ? 0.5 : 0, wall_seconds: 100 })],
      }),
    );
    const sparseComp = compareShippingArms("ctrl", "cand", "review_ablation", sparseCtrl, sparseCand, { draws: 1000 });
    expect(sparseComp.primary_ratios.correct_deliveries_per_usd.delta).not.toBeNull();
    expect(sparseComp.primary_ratios.correct_deliveries_per_usd.ci95).toBeNull();
  });

  test("Wilson and Newcombe Method 10 intervals match pinned worked examples and guard invalid counts", () => {
    // Wilson 95% CI on 4/4 (zero variance: lower bound must stay strictly below 1, upper == 1)
    const w4of4 = wilsonInterval(4, 4)!;
    expect(w4of4.rate).toBe(1);
    expect(w4of4.lower).toBeCloseTo(0.5101, 3);
    expect(w4of4.upper).toBeCloseTo(1.0, 6);

    // Wilson 95% CI on 0/4
    const w0of4 = wilsonInterval(0, 4)!;
    expect(w0of4.rate).toBe(0);
    expect(w0of4.lower).toBe(0);
    expect(w0of4.upper).toBeCloseTo(0.4899, 3);

    // Wilson 95% CI on 2/4
    const w2of4 = wilsonInterval(2, 4)!;
    expect(w2of4.rate).toBe(0.5);
    expect(w2of4.lower).toBeCloseTo(0.15, 2);
    expect(w2of4.upper).toBeCloseTo(0.85, 2);

    // Invalid counts return null
    expect(wilsonInterval(-1, 4)).toBeNull();
    expect(wilsonInterval(5, 4)).toBeNull();
    expect(wilsonInterval(0, 0)).toBeNull();

    // Newcombe Method 10 independent (3/4 vs 1/4 => diff = +0.5, symmetric around 0.5)
    const nInd = newcombeMethod10Independent(3, 4, 1, 4)!;
    expect(nInd.diff).toBeCloseTo(0.5, 6);
    expect(nInd.lower).toBeLessThan(0.5);
    expect(nInd.upper).toBeGreaterThan(0.5);
    expect(nInd.lower).toBeGreaterThanOrEqual(-1);
    expect(nInd.upper).toBeLessThanOrEqual(1);
    expect(newcombeMethod10Independent(0, 0, 1, 4)).toBeNull();

    // Newcombe Method 10 paired (Newcombe 1998 example: a=1, b=7, c=1, d=3 => n=12, p1=8/12, p2=2/12, diff=+0.5)
    const nPaired = newcombeMethod10Paired(1, 7, 1, 3)!;
    expect(nPaired.diff).toBeCloseTo(0.5, 6);
    expect(nPaired.lower).toBeGreaterThan(0.05);
    expect(nPaired.upper).toBeLessThan(0.85);

    // Zero-discordant paired table (a=4, b=0, c=0, d=0 => diff=0, symmetric non-degenerate CI)
    const nZeroDisc = newcombeMethod10Paired(4, 0, 0, 0)!;
    expect(nZeroDisc.diff).toBe(0);
    expect(nZeroDisc.lower).toBeLessThan(0);
    expect(nZeroDisc.upper).toBeGreaterThan(0);
    expect(Math.abs(nZeroDisc.lower + nZeroDisc.upper)).toBeLessThan(1e-6);

    // Invalid paired table returns null
    expect(newcombeMethod10Paired(0, 0, 0, 0)).toBeNull();
    expect(newcombeMethod10Paired(-1, 1, 1, 1)).toBeNull();
  });

  test("compareShippingArms exposes paired quality_floor_passed catching swapped false greens", () => {
    const bare = [
      makeTrial({ task_id: "t1", eligibility: "ineligible_defective", ship_decision: "shipped", arm_id: "bare" }),
      makeTrial({ task_id: "t2", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "bare" }),
    ];
    const fullSwapped = [
      makeTrial({ task_id: "t1", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "full" }),
      makeTrial({ task_id: "t2", eligibility: "ineligible_defective", ship_decision: "shipped", arm_id: "full" }),
    ];
    const swappedComp = compareShippingArms("bare", "full", "review_ablation", bare, fullSwapped, { draws: 1000 });
    expect(swappedComp.quality_floor_non_degradation).toBe(false);
    expect(swappedComp.quality_floor_passed).toBe(false);

    const fullClean = [
      makeTrial({ task_id: "t1", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "full" }),
      makeTrial({ task_id: "t2", eligibility: "ineligible_defective", ship_decision: "stopped", arm_id: "full" }),
    ];
    const cleanComp = compareShippingArms("bare", "full", "review_ablation", bare, fullClean, { draws: 1000 });
    expect(cleanComp.quality_floor_non_degradation).toBe(true);
    expect(cleanComp.quality_floor_passed).toBe(true);
  });
});
