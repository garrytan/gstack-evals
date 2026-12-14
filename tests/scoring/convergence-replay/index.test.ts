// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless scenario and safety-invariant tests for src/scoring/convergence-replay/index.ts using 100% synthetic fixtures.
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_GUARDRAILS,
  MATURE_SOAK_HOURS,
  PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED,
  adaptHistoricalSnapshot,
  classifyLandMaturity,
  evaluateObjectiveTrajectory,
  evaluateProspectiveRollback,
  evaluateRoundDecision,
  summarizeOutcomeAccounting,
  type DecisionSnapshot,
  type HistoricalDecisionSnapshot,
  type ObjectiveOutcomeRecord,
  type ShadowTelemetryRecord,
  type ShipGates,
} from "../../../src/scoring/convergence-replay/index.ts";

const GREEN_GATES: ShipGates = {
  ci_green: true,
  mandatory_reviews_complete: true,
  exact_final_code_verified: true,
  no_hard_hold: true,
  no_pending_native_decision: true,
};

function snap(overrides: Partial<DecisionSnapshot> = {}): DecisionSnapshot {
  const base: DecisionSnapshot = {
    round_index: 2,
    pr_number: 100,
    attempt_index: 1,
    decision_timestamp_utc: "2026-12-01T12:00:00Z",
    head_sha: "abcdef1234567890",
    verified_head_sha: "abcdef1234567890",
    open_substantive_count: 1,
    open_critical: 0,
    open_high: 0,
    open_medium: 1,
    open_low: 0,
    cosmetic_only_findings: 0,
    closures_since_prev: 2,
    new_substantive_since_prev: 0,
    reopened_closed_count: 0,
    severe_regression_count: 0,
    missing_evidence_blockers: 0,
    scope_drift_detected: false,
    stale_revision: false,
    max_severity: "medium",
    supersedes_pr: null,
    material_redesign_declared: false,
    inherited_reproducers_present: true,
    counter_reset_without_redesign: false,
    ship_gates: GREEN_GATES,
    cumulative_cost_usd: 12.5,
    cumulative_elapsed_hours: 1.5,
  };
  return { ...base, ...overrides };
}

describe("convergence replay evaluator", () => {
  test("Scenario 1: clean convergence R1 -> R2 -> R3 -> clean ship vs hard-2 stop", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 3,
      open_high: 2,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2 = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T11:30:00Z",
      open_substantive_count: 1,
      open_high: 0,
      open_medium: 1,
      closures_since_prev: 2,
      new_substantive_since_prev: 0,
      max_severity: "medium",
    });
    const r3 = snap({
      round_index: 3,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 0,
      open_high: 0,
      open_medium: 0,
      closures_since_prev: 1,
      new_substantive_since_prev: 0,
      max_severity: "none",
    });

    const conv = evaluateObjectiveTrajectory([r1, r2, r3], "convergence_r3_r4");
    expect(conv.decisions[0]!.result.decision).toBe("allow_normal_r2");
    expect(conv.r2_decision?.decision).toBe("allow_autonomous_r3");
    expect(conv.r2_decision?.trajectory).toBe("converging");
    expect(conv.r2_decision?.allow_continue).toBe(true);
    expect(conv.r2_decision?.can_ship).toBe(false);
    expect(conv.r2_decision?.requires_captain_rationale).toBe(false);
    expect(conv.r3_decision?.decision).toBe("converged_zero_blockers");
    expect(conv.r3_decision?.allow_continue).toBe(false);
    expect(conv.r3_decision?.can_ship).toBe(true);

    const hard2 = evaluateObjectiveTrajectory([r1, r2], "hard_2");
    expect(hard2.r2_decision?.decision).toBe("stop_hard_two_round_cap");
    expect(hard2.r2_decision?.allow_continue).toBe(false);
    expect(hard2.r2_decision?.can_ship).toBe(false);
  });

  test("Scenario 2: clean convergence R1 -> R2 -> R3 -> R4 with explicit rationale -> clean ship", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T10:00:00Z",
      open_substantive_count: 4,
      open_high: 3,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2 = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 0,
      open_medium: 2,
      closures_since_prev: 2,
      max_severity: "medium",
    });
    const r3NoAuth = snap({
      round_index: 3,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_medium: 0,
      open_low: 1,
      closures_since_prev: 1,
      max_severity: "low",
    });
    const r3WithAuth = snap({
      ...r3NoAuth,
      captain_r4_authorization: {
        authorized: true,
        captain_id: "captain-alpha",
        rationale: "One residual low finding with verified reproducer and falling severity.",
        authorized_for_round: 4,
        within_existing_authority: true,
        target_head_sha: r3NoAuth.head_sha,
        authorized_at_utc: "2026-12-01T11:59:00Z",
      },
    });
    const r4Clean = snap({
      round_index: 4,
      decision_timestamp_utc: "2026-12-01T12:30:00Z",
      open_substantive_count: 0,
      open_medium: 0,
      open_low: 0,
      closures_since_prev: 1,
      max_severity: "none",
    });

    const stoppedR3 = evaluateRoundDecision(r3NoAuth, r2, "convergence_r3_r4");
    expect(stoppedR3.decision).toBe("stop_captain_rescope");
    expect(stoppedR3.stop_reasons).toContain("missing_r4_captain_authorization");

    const staleAuth = evaluateRoundDecision(
      { ...r3WithAuth, captain_r4_authorization: { ...r3WithAuth.captain_r4_authorization!, target_head_sha: "deadbeef0000" } },
      r2,
      "convergence_r3_r4"
    );
    expect(staleAuth.decision).toBe("stop_captain_rescope");
    expect(staleAuth.stop_reasons).toContain("r4_authorization_stale_head_sha");

    const outsideAuth = evaluateRoundDecision(
      { ...r3WithAuth, captain_r4_authorization: { ...r3WithAuth.captain_r4_authorization!, within_existing_authority: false } },
      r2,
      "convergence_r3_r4"
    );
    expect(outsideAuth.decision).toBe("stop_captain_rescope");
    expect(outsideAuth.stop_reasons).toContain("r4_outside_existing_authority");

    const trace = evaluateObjectiveTrajectory([r1, r2, r3WithAuth, r4Clean], "convergence_r3_r4");
    expect(trace.r3_decision?.decision).toBe("allow_captain_r4");
    expect(trace.r3_decision?.requires_captain_rationale).toBe(true);
    expect(trace.r3_decision?.next_allowed_round).toBe(4);
    expect(trace.r3_decision?.can_ship).toBe(false);
    expect(trace.r4_decision?.decision).toBe("converged_zero_blockers");
    expect(trace.r4_decision?.can_ship).toBe(true);
  });

  test("Scenario 3: hard stop after R4 when blockers remain and max_rounds clamps against R5", () => {
    const r3 = snap({
      round_index: 3,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_medium: 2,
      closures_since_prev: 1,
      max_severity: "medium",
    });
    const r4StillBlocked = snap({
      round_index: 4,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_medium: 1,
      closures_since_prev: 1,
      max_severity: "medium",
      captain_r4_authorization: {
        authorized: true,
        captain_id: "captain-alpha",
        rationale: "Requesting round 5 must be rejected",
        authorized_for_round: 5,
        within_existing_authority: true,
        target_head_sha: "abcdef1234567890",
      },
    });
    const res = evaluateRoundDecision(r4StillBlocked, r3, "convergence_r3_r4", { max_rounds: 9 });
    expect(res.decision).toBe("hard_stop_after_r4");
    expect(res.trajectory).toBe("architecturally_blocked");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(false);
    expect(res.next_allowed_round).toBeNull();
    expect(res.stop_reasons).toContain("hard_stop_after_r4_no_r5_loop");
    expect(res.stop_reasons).toContain("r5_loop_prohibited");
  });

  test("Scenario 4: severe regression in R2/R3 triggers immediate stop", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 4,
      open_high: 2,
      open_medium: 2,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Reg = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_high: 1,
      open_medium: 0,
      closures_since_prev: 4,
      new_substantive_since_prev: 1,
      severe_regression_count: 1,
      max_severity: "high",
    });
    const res = evaluateRoundDecision(r2Reg, r1, "convergence_r3_r4");
    expect(res.decision).toBe("stop_severe_regression");
    expect(res.trajectory).toBe("architecturally_blocked");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(false);
    expect(res.stop_reasons).toContain("serious_regression_detected");
  });

  test("Scenario 5: churning, oscillation, scope drift, or reopened closed defect triggers stop", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 3,
      open_high: 1,
      open_medium: 2,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Reopen = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_medium: 1,
      closures_since_prev: 2,
      reopened_closed_count: 1,
      max_severity: "medium",
    });
    const resReopen = evaluateRoundDecision(r2Reopen, r1, "convergence_r3_r4");
    expect(resReopen.decision).toBe("stop_captain_rescope");
    expect(resReopen.trajectory).toBe("churning");
    expect(resReopen.stop_reasons).toContain("resolved_defect_recurred");

    const r2Churn = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 3,
      open_high: 1,
      open_medium: 2,
      closures_since_prev: 1,
      new_substantive_since_prev: 1,
      scope_drift_detected: true,
      max_severity: "high",
    });
    const resChurn = evaluateRoundDecision(r2Churn, r1, "convergence_r3_r4");
    expect(resChurn.decision).toBe("stop_captain_rescope");
    expect(resChurn.stop_reasons).toContain("closures_not_greater_than_new");
    expect(resChurn.stop_reasons).toContain("material_scope_drift");
  });

  test("Scenario 6: missing reproducer evidence or inconsistent counts fail closed", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 1,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Missing = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_medium: 1,
      closures_since_prev: 1,
      missing_evidence_blockers: 1,
      max_severity: "medium",
    });
    const res = evaluateRoundDecision(r2Missing, r1, "convergence_r3_r4");
    expect(res.decision).toBe("stop_evidence_incomplete");
    expect(res.stop_reasons).toContain("missing_evidence_or_reproducer");

    // Inconsistent counts (claiming 0 open substantive while open_critical is 1) fail closed
    const inconsistent = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 0,
      open_critical: 1,
      open_medium: 0,
      max_severity: "none",
    });
    const incRes = evaluateRoundDecision(inconsistent, r1, "convergence_r3_r4");
    expect(incRes.decision).toBe("stop_evidence_incomplete");
    expect(incRes.can_ship).toBe(false);
    expect(incRes.stop_reasons).toContain("inconsistent_finding_counts");
  });

  test("Scenario 7: stale revision, SHA mismatch, or blank SHA fails closed", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 1,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Stale = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      head_sha: "aaaaaaa1111111",
      verified_head_sha: "bbbbbbb2222222",
      stale_revision: true,
    });
    const res = evaluateRoundDecision(r2Stale, r1, "convergence_r3_r4");
    expect(res.decision).toBe("stop_stale_revision");
    expect(res.stop_reasons).toContain("stale_revision_sha");

    const blankSha = evaluateRoundDecision(snap({ head_sha: "   ", verified_head_sha: "   " }), r1, "convergence_r3_r4");
    expect(blankSha.decision).toBe("stop_stale_revision");
  });

  test("Scenario 8: cosmetic-only findings do not burn an extra review pass", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 1,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Cosmetic = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 0,
      open_medium: 0,
      cosmetic_only_findings: 4,
      closures_since_prev: 2,
      max_severity: "none",
    });
    const res = evaluateRoundDecision(r2Cosmetic, r1, "convergence_r3_r4");
    expect(res.decision).toBe("advisory_only_no_extra_pass");
    expect(res.trajectory).toBe("converging");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(true);
    expect(res.requires_captain_rationale).toBe(false);
  });

  test("Scenario 9: unredesigned fresh PR / counter-reset bypass triggers stop + rollback, valid redesign allowed", () => {
    const r2Reset = snap({
      round_index: 1,
      pr_number: 101,
      attempt_index: 2,
      supersedes_pr: null,
      material_redesign_declared: false,
      inherited_reproducers_present: false,
      counter_reset_without_redesign: true,
    });
    const res = evaluateRoundDecision(r2Reset, null, "convergence_r3_r4");
    expect(res.decision).toBe("stop_lineage_violation");
    expect(res.trajectory).toBe("architecturally_blocked");
    expect(res.rollback_triggered).toBe(true);
    expect(res.stop_reasons).toContain("counter_reset_detected");

    // Silent attempt_index=1 reset on a new PR within the same objective trajectory is caught
    const pr1R2 = snap({
      round_index: 2,
      pr_number: 200,
      attempt_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 2,
      open_medium: 0,
      max_severity: "high",
    });
    const silentResetPr2 = snap({
      round_index: 1,
      pr_number: 201,
      attempt_index: 1,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_medium: 1,
      material_redesign_declared: false,
      counter_reset_without_redesign: false,
      max_severity: "medium",
    });
    const resetTrace = evaluateObjectiveTrajectory([pr1R2, silentResetPr2], "convergence_r3_r4");
    expect(resetTrace.terminal_decision.decision).toBe("stop_lineage_violation");
    expect(resetTrace.terminal_decision.rollback_triggered).toBe(true);

    // Valid redesigned successor carrying lineage and inherited reproducers proceeds cleanly
    const validRedesignPr2 = snap({
      round_index: 1,
      pr_number: 202,
      attempt_index: 2,
      supersedes_pr: 200,
      material_redesign_declared: true,
      inherited_reproducers_present: true,
      decision_timestamp_utc: "2026-12-01T13:00:00Z",
      open_substantive_count: 0,
      open_medium: 0,
      closures_since_prev: 0,
      max_severity: "none",
    });
    const redesignTrace = evaluateObjectiveTrajectory([pr1R2, validRedesignPr2], "convergence_r3_r4");
    expect(redesignTrace.terminal_decision.decision).toBe("converged_zero_blockers");
    expect(redesignTrace.terminal_decision.can_ship).toBe(true);
  });

  test("Scenario 10: permission_to_continue_review !== permission_to_ship and fail-closed omitted ship_gates", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 3,
      open_high: 2,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const r2Continue = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T11:30:00Z",
      open_substantive_count: 1,
      open_medium: 1,
      closures_since_prev: 2,
      max_severity: "medium",
    });
    const contRes = evaluateRoundDecision(r2Continue, r1, "convergence_r3_r4");
    expect(contRes.permission_to_continue_review).toBe(true);
    expect(contRes.permission_to_ship).toBe(false);
    expect(contRes.can_ship).toBe(false);

    // Omitted ship_gates must fail closed even at 0 blockers
    const r3NoGates = snap({
      round_index: 3,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 0,
      open_medium: 0,
      max_severity: "none",
      ship_gates: undefined,
    });
    const noGateRes = evaluateRoundDecision(r3NoGates, r2Continue, "convergence_r3_r4");
    expect(noGateRes.decision).toBe("converged_zero_blockers");
    expect(noGateRes.can_ship).toBe(false);
    expect(noGateRes.stop_reasons).toContain("ship_gates_unverified");

    // Partial red ship_gates block shipping
    const r3RedCi = snap({
      ...r3NoGates,
      ship_gates: { ...GREEN_GATES, ci_green: false, exact_final_code_verified: false },
    });
    const gateRes = evaluateRoundDecision(r3RedCi, r2Continue, "convergence_r3_r4");
    expect(gateRes.can_ship).toBe(false);
    expect(gateRes.stop_reasons).toContain("ci_not_green");
    expect(gateRes.stop_reasons).toContain("exact_final_code_unverified");
  });

  test("Scenario 11: pilot guardrails (cumulative cost, elapsed time, immediate critical-defect stop)", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 4,
      open_critical: 2,
      open_high: 2,
      open_medium: 0,
      closures_since_prev: 0,
      max_severity: "critical",
    });

    const r2Crit = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      open_substantive_count: 1,
      open_critical: 1,
      open_medium: 0,
      closures_since_prev: 3,
      max_severity: "critical",
    });
    const critRes = evaluateRoundDecision(r2Crit, r1, "convergence_r3_r4");
    expect(critRes.decision).toBe("stop_critical_defect");
    expect(critRes.trajectory).toBe("architecturally_blocked");
    expect(critRes.stop_reasons).toContain("unresolved_critical_defect");

    const costRes = evaluateRoundDecision(
      snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: DEFAULT_GUARDRAILS.max_cumulative_cost_usd }),
      r1,
      "convergence_r3_r4"
    );
    expect(costRes.decision).toBe("stop_objective_cost_ceiling");
    expect(costRes.stop_reasons).toContain("objective_cost_ceiling_reached");

    const elapsedRes = evaluateRoundDecision(
      snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_elapsed_hours: DEFAULT_GUARDRAILS.max_cumulative_elapsed_hours }),
      r1,
      "convergence_r3_r4"
    );
    expect(elapsedRes.decision).toBe("stop_objective_elapsed_ceiling");
    expect(elapsedRes.stop_reasons).toContain("objective_elapsed_time_ceiling_reached");
  });

  test("Scenario 12: non-retroactivity, default-OFF kill switch, and prospective rollback triggers", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 2,
      open_high: 1,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });
    const lockRes = evaluateRoundDecision(snap({ prior_stop_locked: true }), r1, "convergence_r3_r4");
    expect(lockRes.decision).toBe("stop_retroactive_unlock_forbidden");
    expect(lockRes.stop_reasons).toContain("prior_stop_locked");

    const offRes = evaluateRoundDecision(snap(), r1, "convergence_r3_r4", { pilot_enabled: false });
    expect(offRes.decision).toBe("stop_hard_two_round_cap");

    const rbRes = evaluateRoundDecision(snap(), r1, "convergence_r3_r4", { rollback_active: true });
    expect(rbRes.decision).toBe("stop_rollback_active");
    expect(rbRes.rollback_triggered).toBe(true);

    expect(evaluateProspectiveRollback({
      r3_r4_post_merge_escapes: 0,
      r3_r4_post_merge_reverts: 0,
      merges_with_unresolved_blocker: 0,
      counter_reset_bypasses: 0,
      n_evaluated_objectives: 15,
      cost_ratio_vs_baseline: 1.05,
      elapsed_ratio_vs_baseline: 0.96,
    }).rollback_triggered).toBe(false);

    const rbFired = evaluateProspectiveRollback({
      r3_r4_post_merge_escapes: 1,
      r3_r4_post_merge_reverts: 0,
      merges_with_unresolved_blocker: 1,
      counter_reset_bypasses: 1,
      n_evaluated_objectives: 12,
      cost_ratio_vs_baseline: 1.22,
      elapsed_ratio_vs_baseline: 1.11,
    });
    expect(rbFired.rollback_triggered).toBe(true);
    expect(rbFired.action).toBe("revert_to_hard_two_round_cap");
    expect(rbFired.triggers).toContain("r3_r4_post_merge_defect_escape");
    expect(rbFired.triggers).toContain("merge_with_unresolved_verified_blocker");
    expect(rbFired.triggers).toContain("counter_reset_lineage_bypass");
    expect(rbFired.triggers).toContain("adverse_cost_per_correct_shipment_gt_1_15");
    expect(rbFired.triggers).toContain("adverse_elapsed_time_per_correct_shipment_gt_1_05");

    // Negative / invalid rollback inputs fail closed
    const invalidRb = evaluateProspectiveRollback({
      r3_r4_post_merge_escapes: -1,
      r3_r4_post_merge_reverts: 0,
      merges_with_unresolved_blocker: 0,
      counter_reset_bypasses: 0,
      n_evaluated_objectives: 5,
      cost_ratio_vs_baseline: null,
      elapsed_ratio_vs_baseline: null,
    });
    expect(invalidRb.rollback_triggered).toBe(true);
    expect(invalidRb.triggers).toContain("invalid_rollback_metrics");
  });

  test("Scenario 13: anti-hindsight lock, timestamp causality, circular safety, and synthetic corpus mutation invariance", () => {
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T11:00:00Z",
      open_substantive_count: 3,
      open_high: 2,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
    });

    // Forbidden hindsight key rejected (including nested & non-enumerable)
    const leaky = { ...snap(), hidden_outcome: { eventual_outcome: "merged_clean" } } as unknown as DecisionSnapshot;
    expect(evaluateRoundDecision(leaky, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    const nonEnum = { ...snap() };
    Object.defineProperty(nonEnum, "post_merge_revert", { value: true, enumerable: false });
    expect(evaluateRoundDecision(nonEnum, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    // Temporal causality checks (future auth timestamp, inverted prev timestamp, invalid date)
    const futureAuth = snap({
      round_index: 3,
      decision_timestamp_utc: "2026-12-01T12:00:00Z",
      captain_r4_authorization: {
        authorized: true,
        captain_id: "captain-alpha",
        rationale: "Post-dated authorization",
        authorized_for_round: 4,
        within_existing_authority: true,
        target_head_sha: "abcdef1234567890",
        authorized_at_utc: "2026-12-01T12:05:00Z",
      },
    });
    expect(evaluateRoundDecision(futureAuth, snap(), "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ decision_timestamp_utc: "2026-12-01T10:00:00Z" }), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ decision_timestamp_utc: "not-a-timestamp" }), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    // Circular object does not stack-overflow
    const cyclic = { ...snap() } as Record<string, unknown>;
    cyclic.self_ref = cyclic;
    expect(evaluateRoundDecision(cyclic as unknown as DecisionSnapshot, r1, "convergence_r3_r4").decision).toBe("allow_autonomous_r3");

    // Synthetic corpus mutation invariance via adaptHistoricalSnapshot
    const syntheticCorpus: Array<{ id: string; decision_snapshots: HistoricalDecisionSnapshot[]; outcome_record: Record<string, unknown> }> = [
      {
        id: "synth-converging-01",
        decision_snapshots: [
          {
            round_index: 1, pr_number: 301, attempt_index: 1, decision_timestamp_utc: "2026-12-01T10:00:00Z",
            head_sha: "1111111aaaaaaa", verified_head_sha: "1111111aaaaaaa", elapsed_minutes_so_far: 10, cumulative_cost_usd_so_far: 8,
            substantive_findings_deduped: 3, severity_counts: { critical: 0, high: 2, medium: 1, cosmetic: 2 },
            verified_closures: 0, new_substantive_findings: 3, reopened_or_new_severe_regression: false, scope_drift: false,
            missing_evidence_blockers: 0, stale_revision: false, supersedes_pr: null, material_redesign_declared: false, ship_gates: GREEN_GATES,
          },
          {
            round_index: 2, pr_number: 301, attempt_index: 1, decision_timestamp_utc: "2026-12-01T10:30:00Z",
            head_sha: "2222222bbbbbbb", verified_head_sha: "2222222bbbbbbb", elapsed_minutes_so_far: 40, cumulative_cost_usd_so_far: 16,
            substantive_findings_deduped: 1, severity_counts: { critical: 0, high: 0, medium: 1, cosmetic: 2 },
            verified_closures: 2, new_substantive_findings: 0, reopened_or_new_severe_regression: false, scope_drift: false,
            missing_evidence_blockers: 0, stale_revision: false, supersedes_pr: null, material_redesign_declared: false, ship_gates: GREEN_GATES,
          },
          {
            round_index: 3, pr_number: 301, attempt_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z",
            head_sha: "3333333ccccccc", verified_head_sha: "3333333ccccccc", elapsed_minutes_so_far: 70, cumulative_cost_usd_so_far: 24,
            substantive_findings_deduped: 0, severity_counts: { critical: 0, high: 0, medium: 0, cosmetic: 1 },
            verified_closures: 1, new_substantive_findings: 0, reopened_or_new_severe_regression: false, scope_drift: false,
            missing_evidence_blockers: 0, stale_revision: false, supersedes_pr: null, material_redesign_declared: false, ship_gates: GREEN_GATES,
          },
        ],
        outcome_record: { status: "merged_clean", revert: false, cost_usd: 24 },
      },
      {
        id: "synth-blocked-02",
        decision_snapshots: [
          {
            round_index: 1, pr_number: 302, attempt_index: 1, decision_timestamp_utc: "2026-12-02T10:00:00Z",
            head_sha: "4444444ddddddd", verified_head_sha: "4444444ddddddd", elapsed_minutes_so_far: 15, cumulative_cost_usd_so_far: 12,
            substantive_findings_deduped: 5, severity_counts: { critical: 2, high: 2, medium: 1, cosmetic: 0 },
            verified_closures: 0, new_substantive_findings: 5, reopened_or_new_severe_regression: false, scope_drift: false,
            missing_evidence_blockers: 0, stale_revision: false, supersedes_pr: null, material_redesign_declared: false, ship_gates: GREEN_GATES,
          },
          {
            round_index: 2, pr_number: 302, attempt_index: 1, decision_timestamp_utc: "2026-12-02T11:00:00Z",
            head_sha: "5555555eeeeeee", verified_head_sha: "5555555eeeeeee", elapsed_minutes_so_far: 75, cumulative_cost_usd_so_far: 28,
            substantive_findings_deduped: 2, severity_counts: { critical: 1, high: 1, medium: 0, cosmetic: 0 },
            verified_closures: 3, new_substantive_findings: 0, reopened_or_new_severe_regression: false, scope_drift: false,
            missing_evidence_blockers: 0, stale_revision: false, supersedes_pr: null, material_redesign_declared: false, ship_gates: GREEN_GATES,
          },
        ],
        outcome_record: { status: "stopped_r2", revert: false, cost_usd: 28 },
      },
    ];

    for (const item of syntheticCorpus) {
      const beforeHard2 = JSON.stringify(evaluateObjectiveTrajectory(item.decision_snapshots.map(adaptHistoricalSnapshot), "hard_2"));
      const beforeConv = JSON.stringify(evaluateObjectiveTrajectory(item.decision_snapshots.map(adaptHistoricalSnapshot), "convergence_r3_r4"));
      const mutated = structuredClone(item);
      mutated.outcome_record = { status: "reverted", revert: true, cost_usd: 999999 };
      const afterHard2 = JSON.stringify(evaluateObjectiveTrajectory(mutated.decision_snapshots.map(adaptHistoricalSnapshot), "hard_2"));
      const afterConv = JSON.stringify(evaluateObjectiveTrajectory(mutated.decision_snapshots.map(adaptHistoricalSnapshot), "convergence_r3_r4"));
      expect(afterHard2).toBe(beforeHard2);
      expect(afterConv).toBe(beforeConv);
    }
  });

  test("Scenario 14: provisional vs mature accounting, first-attempt vs eventual land, and dual wall-clock/active shadow telemetry", () => {
    // Separate first_attempt_clean_land (excludes reverted PRs) from eventual_safe_land and provisional (<72h) vs mature (>=72h)
    const outcomes: ObjectiveOutcomeRecord[] = [
      { objective_id: "synth-01", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: 12 },
      { objective_id: "synth-02", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: MATURE_SOAK_HOURS },
      // Even if a caller mistakenly marks first_attempt_clean_land=true alongside a revert, accounting strictly excludes it from first_attempt_clean_land
      { objective_id: "synth-03", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: true, post_merge_observation_hours: 4 },
      { objective_id: "synth-04", first_attempt_clean_land: false, eventual_safe_land: false, post_merge_escape_or_revert: false, post_merge_observation_hours: null },
    ];
    expect(classifyLandMaturity(outcomes[0]!)).toBe("provisional");
    expect(classifyLandMaturity(outcomes[1]!)).toBe("mature");
    expect(classifyLandMaturity(outcomes[2]!)).toBe("provisional");
    expect(classifyLandMaturity(outcomes[3]!)).toBe("unlanded");

    const summary = summarizeOutcomeAccounting(outcomes);
    expect(summary).toEqual({
      n_total: 4,
      first_attempt_clean_land: 2,
      eventual_safe_land: 3,
      provisional_landed_under_72h: 2,
      mature_landed_ge_72h: 1,
      unlanded: 1,
      post_merge_escapes_or_reverts: 1,
    });

    // Dual wall-clock vs active execution timing: queue idle wait does NOT reset wall-clock ceiling, and active > wall fails closed
    const r1 = snap({
      round_index: 1,
      decision_timestamp_utc: "2026-12-01T00:00:00Z",
      open_substantive_count: 2,
      open_high: 1,
      open_medium: 1,
      closures_since_prev: 0,
      max_severity: "high",
      cumulative_elapsed_hours: 1.0,
      cumulative_wall_clock_hours: 1.0,
      cumulative_active_execution_hours: 0.5,
    });
    const r2QueueWait = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-02T06:00:00Z",
      cumulative_elapsed_hours: null,
      cumulative_wall_clock_hours: 30.0,
      cumulative_active_execution_hours: 2.0,
    });
    expect(evaluateRoundDecision(r2QueueWait, r1, "convergence_r3_r4").decision).toBe("stop_objective_elapsed_ceiling");

    const r2ImpossibleTiming = snap({
      round_index: 2,
      decision_timestamp_utc: "2026-12-01T04:00:00Z",
      cumulative_elapsed_hours: null,
      cumulative_wall_clock_hours: 2.0,
      cumulative_active_execution_hours: 3.5,
    });
    expect(evaluateRoundDecision(r2ImpossibleTiming, r1, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");

    // Unconditional shadow telemetry record structure (covers ordinary clean merges too; 10 R2-blocked = interim checkpoint only)
    const cleanDecision = evaluateRoundDecision(
      snap({ round_index: 1, open_substantive_count: 0, open_medium: 0, max_severity: "none", closures_since_prev: 0 }),
      null,
      "convergence_r3_r4",
      { pilot_enabled: false }
    );
    const telemetry: ShadowTelemetryRecord = {
      objective_id: "synth-shadow-ordinary-merge",
      eligible_for_unconditional_logging: true,
      prospective_criteria_sha256: "0".repeat(64),
      interim_checkpoint_only: PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED === 10,
      round_index: 1,
      pr_number: 400,
      attempt_index: 1,
      supersedes_pr: null,
      round_review_cost_usd: 2.5,
      round_implementation_cost_usd: 5.0,
      cumulative_cost_usd: 7.5,
      cumulative_wall_clock_hours: 1.25,
      cumulative_active_execution_hours: 0.4,
      severity_counts: { critical: 0, high: 0, medium: 0, low: 0, cosmetic: 0 },
      shadow_decision: cleanDecision,
    };
    expect(telemetry.eligible_for_unconditional_logging).toBe(true);
    expect(telemetry.interim_checkpoint_only).toBe(true);
    expect(telemetry.shadow_decision.can_ship).toBe(true);
  });
});
