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
  return {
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
    ...overrides,
  };
}

function hist(overrides: Partial<HistoricalDecisionSnapshot> = {}): HistoricalDecisionSnapshot {
  return {
    round_index: 2,
    pr_number: 300,
    attempt_index: 1,
    decision_timestamp_utc: "2026-12-01T12:00:00Z",
    head_sha: "abcdef1234567890",
    verified_head_sha: "abcdef1234567890",
    elapsed_minutes_so_far: 90,
    cumulative_cost_usd_so_far: 15,
    substantive_findings_deduped: 1,
    severity_counts: { critical: 0, high: 0, medium: 1, cosmetic: 0 },
    verified_closures: 2,
    new_substantive_findings: 0,
    reopened_or_new_severe_regression: false,
    scope_drift: false,
    missing_evidence_blockers: 0,
    stale_revision: false,
    supersedes_pr: null,
    material_redesign_declared: false,
    ship_gates: GREEN_GATES,
    ...overrides,
  };
}

describe("convergence replay evaluator", () => {
  test("Scenario 1: clean convergence R1 -> R2 -> R3 -> clean ship vs hard-2 locked stop on identical full history", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 3, open_high: 2, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2 = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T11:30:00Z", open_substantive_count: 1, open_high: 0, open_medium: 1, closures_since_prev: 2, new_substantive_since_prev: 0, max_severity: "medium", cumulative_cost_usd: 14, cumulative_elapsed_hours: 1.0 });
    const r3 = snap({ round_index: 3, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 0, open_high: 0, open_medium: 0, closures_since_prev: 1, new_substantive_since_prev: 0, max_severity: "none", cumulative_cost_usd: 20, cumulative_elapsed_hours: 1.5 });

    const conv = evaluateObjectiveTrajectory([r1, r2, r3], "convergence_r3_r4");
    expect(conv.decisions[0]!.result.decision).toBe("allow_normal_r2");
    expect(conv.r2_decision?.decision).toBe("allow_autonomous_r3");
    expect(conv.r2_decision?.allow_continue).toBe(true);
    expect(conv.r2_decision?.can_ship).toBe(false);
    expect(conv.r3_decision?.decision).toBe("converged_zero_blockers");
    expect(conv.r3_decision?.can_ship).toBe(true);
    expect(conv.terminal_decision.can_ship).toBe(true);

    // Passing the exact same complete [r1, r2, r3] history under hard_2 locks the R2 stop and never unlocks at R3
    const hard2 = evaluateObjectiveTrajectory([r1, r2, r3], "hard_2");
    expect(hard2.r2_decision?.decision).toBe("stop_hard_two_round_cap");
    expect(hard2.terminal_decision.decision).toBe("stop_hard_two_round_cap");
    expect(hard2.terminal_decision.can_ship).toBe(false);
    expect(hard2.ever_continued_past_r2).toBe(false);

    // Direct single-round check also blocks zero-blocker ship at illegal R3 under hard_2 or R5 under convergence
    expect(evaluateRoundDecision(r3, r2, "hard_2").can_ship).toBe(false);
    const r4 = snap({ round_index: 4, decision_timestamp_utc: "2026-12-01T12:30:00Z", open_substantive_count: 1, open_medium: 1, closures_since_prev: 0, max_severity: "medium", cumulative_cost_usd: 25, cumulative_elapsed_hours: 2.0 });
    const r5Clean = snap({ round_index: 5, decision_timestamp_utc: "2026-12-01T13:00:00Z", open_substantive_count: 0, open_medium: 0, closures_since_prev: 1, max_severity: "none", cumulative_cost_usd: 30, cumulative_elapsed_hours: 2.5 });
    expect(evaluateRoundDecision(r5Clean, r4, "convergence_r3_r4").decision).toBe("hard_stop_after_r4");
    expect(evaluateRoundDecision(r5Clean, r4, "convergence_r3_r4").can_ship).toBe(false);
  });

  test("Scenario 2: clean convergence R1 -> R2 -> R3 -> R4 with valid Captain rationale and all rejection branches", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T10:00:00Z", open_substantive_count: 4, open_high: 3, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2 = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 0, open_medium: 2, closures_since_prev: 2, max_severity: "medium", cumulative_cost_usd: 14, cumulative_elapsed_hours: 1.0 });
    const r3Base = snap({ round_index: 3, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_medium: 0, open_low: 1, closures_since_prev: 1, max_severity: "low", cumulative_cost_usd: 20, cumulative_elapsed_hours: 1.5 });
    const validAuth = {
      authorized: true,
      captain_id: "captain-alpha",
      rationale: "Single residual low finding with verified reproducer and falling severity.",
      authorized_for_round: 4,
      within_existing_authority: true,
      target_head_sha: r3Base.head_sha,
      authorized_at_utc: "2026-12-01T11:59:00Z",
    };
    const r3WithAuth = snap({ ...r3Base, captain_r4_authorization: validAuth });
    const r4Clean = snap({ round_index: 4, decision_timestamp_utc: "2026-12-01T12:30:00Z", open_substantive_count: 0, open_medium: 0, open_low: 0, closures_since_prev: 1, max_severity: "none", cumulative_cost_usd: 24, cumulative_elapsed_hours: 2.0 });

    const authCases = [
      { label: "missing auth", auth: null, expectedReason: "missing_r4_captain_authorization" },
      { label: "authorized false", auth: { ...validAuth, authorized: false }, expectedReason: "missing_r4_captain_authorization" },
      { label: "blank captain_id", auth: { ...validAuth, captain_id: "   " }, expectedReason: "missing_r4_captain_authorization" },
      { label: "blank rationale", auth: { ...validAuth, rationale: "" }, expectedReason: "missing_r4_captain_authorization" },
      { label: "wrong round 3", auth: { ...validAuth, authorized_for_round: 3 }, expectedReason: "missing_r4_captain_authorization" },
      { label: "round 5 prohibited", auth: { ...validAuth, authorized_for_round: 5 }, expectedReason: "r5_loop_prohibited" },
      { label: "stale target SHA", auth: { ...validAuth, target_head_sha: "deadbeef0000" }, expectedReason: "r4_authorization_stale_head_sha" },
      { label: "outside authority", auth: { ...validAuth, within_existing_authority: false }, expectedReason: "r4_outside_existing_authority" },
    ];
    for (const c of authCases) {
      const res = evaluateRoundDecision({ ...r3Base, captain_r4_authorization: c.auth }, r2, "convergence_r3_r4");
      expect(res.decision, c.label).toBe("stop_captain_rescope");
      expect(res.stop_reasons, c.label).toContain(c.expectedReason);
    }

    const trace = evaluateObjectiveTrajectory([r1, r2, r3WithAuth, r4Clean], "convergence_r3_r4");
    expect(trace.r3_decision?.decision).toBe("allow_captain_r4");
    expect(trace.r3_decision?.requires_captain_rationale).toBe(true);
    expect(trace.r3_decision?.next_allowed_round).toBe(4);
    expect(trace.r4_decision?.decision).toBe("converged_zero_blockers");
    expect(trace.r4_decision?.can_ship).toBe(true);
  });

  test("Scenario 3: hard stop after R4 when blockers remain and max_rounds clamps against R5", () => {
    const r3 = snap({ round_index: 3, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_medium: 2, closures_since_prev: 1, max_severity: "medium", cumulative_cost_usd: 10, cumulative_elapsed_hours: 1.0 });
    const r4Blocked = snap({
      round_index: 4, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_medium: 1, closures_since_prev: 1, max_severity: "medium", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5,
      captain_r4_authorization: { authorized: true, captain_id: "captain-alpha", rationale: "R5 forbidden", authorized_for_round: 5, within_existing_authority: true, target_head_sha: "abcdef1234567890" },
    });
    const res = evaluateRoundDecision(r4Blocked, r3, "convergence_r3_r4", { max_rounds: 9 });
    expect(res.decision).toBe("hard_stop_after_r4");
    expect(res.trajectory).toBe("architecturally_blocked");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(false);
    expect(res.stop_reasons).toContain("hard_stop_after_r4_no_r5_loop");
    expect(res.stop_reasons).toContain("r5_loop_prohibited");
  });

  test("Scenario 4: severe regression stops immediately even when open blockers drop to 0", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 4, open_high: 2, open_medium: 2, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2Reg = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_high: 1, open_medium: 0, closures_since_prev: 4, new_substantive_since_prev: 1, severe_regression_count: 1, max_severity: "high" });
    expect(evaluateRoundDecision(r2Reg, r1, "convergence_r3_r4").decision).toBe("stop_severe_regression");

    const r2ZeroWithReg = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 0, open_medium: 0, max_severity: "none", severe_regression_count: 1 });
    const zeroRes = evaluateRoundDecision(r2ZeroWithReg, r1, "convergence_r3_r4");
    expect(zeroRes.decision).toBe("stop_severe_regression");
    expect(zeroRes.can_ship).toBe(false);
  });

  test("Scenario 5: churning, reopened defect, scope drift, and low-to-medium severity escalation trigger stop", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 3, open_high: 1, open_medium: 2, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2Reopen = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_medium: 1, closures_since_prev: 2, reopened_closed_count: 1, max_severity: "medium" });
    expect(evaluateRoundDecision(r2Reopen, r1, "convergence_r3_r4").stop_reasons).toContain("resolved_defect_recurred");

    const r2Churn = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 3, open_high: 1, open_medium: 2, closures_since_prev: 1, new_substantive_since_prev: 1, scope_drift_detected: true, max_severity: "high" });
    const resChurn = evaluateRoundDecision(r2Churn, r1, "convergence_r3_r4");
    expect(resChurn.stop_reasons).toContain("closures_not_greater_than_new");
    expect(resChurn.stop_reasons).toContain("material_scope_drift");

    // Low (3 open) -> Medium (1 open) is a severity escalation and must stop with severity_not_falling
    const r1Low = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 3, open_medium: 0, open_low: 3, closures_since_prev: 0, max_severity: "low", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2Esc = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_medium: 1, open_low: 0, closures_since_prev: 3, new_substantive_since_prev: 1, max_severity: "medium" });
    const escRes = evaluateRoundDecision(r2Esc, r1Low, "convergence_r3_r4");
    expect(escRes.decision).toBe("stop_captain_rescope");
    expect(escRes.stop_reasons).toContain("severity_not_falling");
  });

  test("Scenario 6: missing reproducer, inconsistent counts, empty trajectory, and malformed JSON fail closed", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    expect(evaluateRoundDecision(snap({ missing_evidence_blockers: 1 }), r1, "convergence_r3_r4").stop_reasons).toContain("missing_evidence_or_reproducer");
    expect(evaluateRoundDecision(snap({ open_substantive_count: 0, open_critical: 1, open_medium: 0, max_severity: "none" }), r1, "convergence_r3_r4").stop_reasons).toContain("inconsistent_finding_counts");
    expect(evaluateObjectiveTrajectory([], "convergence_r3_r4").terminal_decision.decision).toBe("stop_evidence_incomplete");
    expect(evaluateRoundDecision(null as unknown as DecisionSnapshot, null, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");
    expect(evaluateRoundDecision(adaptHistoricalSnapshot({ round_index: 1 } as unknown as HistoricalDecisionSnapshot), null, "convergence_r3_r4").allow_continue).toBe(false);
  });

  test("Scenario 7: stale revision, SHA mismatch, or blank SHA fails closed", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    expect(evaluateRoundDecision(snap({ head_sha: "aaaaaaa1111111", verified_head_sha: "bbbbbbb2222222", stale_revision: true }), r1, "convergence_r3_r4").decision).toBe("stop_stale_revision");
    expect(evaluateRoundDecision(snap({ head_sha: "   ", verified_head_sha: "   " }), r1, "convergence_r3_r4").decision).toBe("stop_stale_revision");
  });

  test("Scenario 8: cosmetic-only findings do not burn an extra review pass", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2Cosmetic = snap({ round_index: 2, open_substantive_count: 0, open_medium: 0, cosmetic_only_findings: 4, closures_since_prev: 2, max_severity: "none" });
    const res = evaluateRoundDecision(r2Cosmetic, r1, "convergence_r3_r4");
    expect(res.decision).toBe("advisory_only_no_extra_pass");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(true);
  });

  test("Scenario 9: strict lineage, round-skipping, PR resurrection, self/unknown supersedes, and valid redesign", () => {
    // attempt_index > 1 with supersedes_pr: null fails even if material_redesign_declared: true
    const nullSuper = evaluateRoundDecision(snap({ round_index: 1, attempt_index: 2, supersedes_pr: null, material_redesign_declared: true, inherited_reproducers_present: true }), null, "convergence_r3_r4");
    expect(nullSuper.decision).toBe("stop_lineage_violation");
    expect(nullSuper.stop_reasons).toContain("missing_supersedes_lineage");

    // Same-PR round regression (R2 -> R2) and round skipping (R1 -> R3) both fail closed
    const r1 = snap({ round_index: 1, pr_number: 200, decision_timestamp_utc: "2026-12-01T10:00:00Z", open_substantive_count: 3, open_high: 2, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2 = snap({ round_index: 2, pr_number: 200, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 2, open_medium: 0, max_severity: "high", cumulative_cost_usd: 12, cumulative_elapsed_hours: 1.0 });
    expect(evaluateRoundDecision(r2, r2, "convergence_r3_r4").rollback_triggered).toBe(true);
    const skipR2 = evaluateObjectiveTrajectory([r1, snap({ round_index: 3, pr_number: 200, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 1, open_medium: 1, closures_since_prev: 2, max_severity: "medium", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 })], "convergence_r3_r4");
    expect(skipR2.terminal_decision.decision).toBe("stop_lineage_violation");
    expect(skipR2.terminal_decision.stop_reasons).toContain("non_sequential_round_gap");

    // Redesign rejecting unrelated supersedes_pr, self-supersedes, non-advancing attempt, R2 start, backdated timestamp, and superseded PR resurrection
    const badRedesigns = [
      snap({ round_index: 1, pr_number: 201, attempt_index: 2, supersedes_pr: 999, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 }),
      snap({ round_index: 1, pr_number: 201, attempt_index: 2, supersedes_pr: 201, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 }),
      snap({ round_index: 1, pr_number: 201, attempt_index: 1, supersedes_pr: 200, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 }),
      snap({ round_index: 2, pr_number: 201, attempt_index: 2, supersedes_pr: 200, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 }),
      snap({ round_index: 1, pr_number: 201, attempt_index: 2, supersedes_pr: 200, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T09:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 }),
    ];
    for (const bad of badRedesigns) {
      const tr = evaluateObjectiveTrajectory([r1, r2, bad], "convergence_r3_r4");
      expect(tr.terminal_decision.allow_continue).toBe(false);
      expect(tr.terminal_decision.can_ship).toBe(false);
    }

    // Valid redesign succeeds, and resurrecting superseded PR 200 afterwards fails closed
    const validPr202 = snap({ round_index: 1, pr_number: 202, attempt_index: 2, supersedes_pr: 200, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T13:00:00Z", open_substantive_count: 0, open_medium: 0, closures_since_prev: 0, max_severity: "none", cumulative_cost_usd: 18, cumulative_elapsed_hours: 2.0 });
    const goodTrace = evaluateObjectiveTrajectory([r1, r2, validPr202], "convergence_r3_r4");
    expect(goodTrace.terminal_decision.decision).toBe("converged_zero_blockers");
    expect(goodTrace.terminal_decision.can_ship).toBe(true);
    expect(goodTrace.r2_decision).toBeNull(); // scoped to active attempt after valid redesign

    const resurrectPr200 = snap({ round_index: 3, pr_number: 200, attempt_index: 1, decision_timestamp_utc: "2026-12-01T14:00:00Z", open_substantive_count: 0, open_medium: 0, max_severity: "none", cumulative_cost_usd: 20, cumulative_elapsed_hours: 2.5 });
    const resTrace = evaluateObjectiveTrajectory([r1, r2, validPr202, resurrectPr200], "convergence_r3_r4");
    expect(resTrace.terminal_decision.decision).toBe("stop_lineage_violation");
    expect(resTrace.terminal_decision.rollback_triggered).toBe(true);
  });

  test("Scenario 10: permission_to_continue_review !== permission_to_ship and fail-closed omitted ship_gates", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 3, open_high: 2, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    const r2 = snap({ round_index: 2, decision_timestamp_utc: "2026-12-01T11:30:00Z", open_substantive_count: 1, open_medium: 1, closures_since_prev: 2, max_severity: "medium", cumulative_cost_usd: 12, cumulative_elapsed_hours: 1.0 });
    const contRes = evaluateRoundDecision(r2, r1, "convergence_r3_r4");
    expect(contRes.permission_to_continue_review).toBe(true);
    expect(contRes.permission_to_ship).toBe(false);

    const r3NoGates = snap({ round_index: 3, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 0, open_medium: 0, max_severity: "none", ship_gates: undefined });
    expect(evaluateRoundDecision(r3NoGates, r2, "convergence_r3_r4").can_ship).toBe(false);
    expect(evaluateRoundDecision(r3NoGates, r2, "convergence_r3_r4").stop_reasons).toContain("ship_gates_unverified");

    const r3RedCi = snap({ ...r3NoGates, ship_gates: { ...GREEN_GATES, ci_green: false, exact_final_code_verified: false } });
    expect(evaluateRoundDecision(r3RedCi, r2, "convergence_r3_r4").stop_reasons).toEqual(["ci_not_green", "exact_final_code_unverified"]);
  });

  test("Scenario 11: pilot guardrails (cost, elapsed, critical stop, undefined/NaN/Infinity sanitization, non-monotonic drops)", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 4, open_critical: 2, open_high: 2, open_medium: 0, closures_since_prev: 0, max_severity: "critical", cumulative_cost_usd: 20, cumulative_elapsed_hours: 1.0 });
    expect(evaluateRoundDecision(snap({ open_critical: 1, open_medium: 0, max_severity: "critical", closures_since_prev: 3, cumulative_cost_usd: 30, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4").decision).toBe("stop_critical_defect");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: DEFAULT_GUARDRAILS.max_cumulative_cost_usd, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4").decision).toBe("stop_objective_cost_ceiling");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: DEFAULT_GUARDRAILS.max_cumulative_elapsed_hours }), r1, "convergence_r3_r4").decision).toBe("stop_objective_elapsed_ceiling");

    // Undefined overrides preserve defaults; NaN / Infinity / non-positive overrides fail closed
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 9999, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4", { max_cumulative_cost_usd: undefined, max_cumulative_elapsed_hours: undefined }).decision).toBe("stop_objective_cost_ceiling");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4", { max_cumulative_cost_usd: Number.NaN }).allow_continue).toBe(false);
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4", { max_cumulative_elapsed_hours: Number.POSITIVE_INFINITY }).allow_continue).toBe(false);
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4", { max_rounds: Number.NaN }).allow_continue).toBe(false);

    // Split/conflicting timing fields and non-monotonic cumulative cost/elapsed drops fail closed
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: 10, cumulative_active_execution_hours: 30 }), r1, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_elapsed_hours: null, cumulative_wall_clock_hours: null, cumulative_active_execution_hours: 30 }), r1, "convergence_r3_r4").decision).toBe("stop_objective_elapsed_ceiling");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 30, cumulative_wall_clock_hours: 2, cumulative_elapsed_hours: 30 }), r1, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");
    expect(evaluateRoundDecision(snap({ cumulative_cost_usd: 5, cumulative_elapsed_hours: 2.0 }), r1, "convergence_r3_r4").stop_reasons).toContain("non_monotonic_cumulative_metrics");
  });

  test("Scenario 12: non-retroactivity, kill switch, and rollback threshold boundaries", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });
    expect(evaluateRoundDecision(snap({ prior_stop_locked: true }), r1, "convergence_r3_r4").decision).toBe("stop_retroactive_unlock_forbidden");
    expect(evaluateRoundDecision(snap(), { ...r1, prior_stop_locked: true }, "convergence_r3_r4").decision).toBe("stop_retroactive_unlock_forbidden");
    expect(evaluateRoundDecision(snap(), r1, "convergence_r3_r4", { pilot_enabled: false }).decision).toBe("stop_hard_two_round_cap");
    expect(evaluateRoundDecision(snap(), r1, "convergence_r3_r4", { rollback_active: true }).decision).toBe("stop_rollback_active");

    // Boundary tests at PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED - 1 vs exact threshold, exact ratios 1.15/1.05, revert > 0, and NaN/negative inputs
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: 0, r3_r4_post_merge_reverts: 1, merges_with_unresolved_blocker: 0, counter_reset_bypasses: 0, n_evaluated_objectives: 1, cost_ratio_vs_baseline: null, elapsed_ratio_vs_baseline: null }).triggers).toContain("r3_r4_post_merge_revert");
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: 0, r3_r4_post_merge_reverts: 0, merges_with_unresolved_blocker: 0, counter_reset_bypasses: 0, n_evaluated_objectives: PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED - 1, cost_ratio_vs_baseline: 2.0, elapsed_ratio_vs_baseline: 2.0 }).rollback_triggered).toBe(false);
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: 0, r3_r4_post_merge_reverts: 0, merges_with_unresolved_blocker: 0, counter_reset_bypasses: 0, n_evaluated_objectives: PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED, cost_ratio_vs_baseline: 1.15, elapsed_ratio_vs_baseline: 1.05 }).rollback_triggered).toBe(false);
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: 0, r3_r4_post_merge_reverts: 0, merges_with_unresolved_blocker: 0, counter_reset_bypasses: 0, n_evaluated_objectives: PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED, cost_ratio_vs_baseline: 1.16, elapsed_ratio_vs_baseline: 1.06 }).triggers).toEqual(["adverse_cost_per_correct_shipment_gt_1_15", "adverse_elapsed_time_per_correct_shipment_gt_1_05"]);
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: -1, r3_r4_post_merge_reverts: 0, merges_with_unresolved_blocker: 0, counter_reset_bypasses: 0, n_evaluated_objectives: 5, cost_ratio_vs_baseline: Number.NaN, elapsed_ratio_vs_baseline: null }).triggers).toContain("invalid_rollback_metrics");
  });

  test("Scenario 13: anti-hindsight deep walker, strict ISO timestamps, and fail-closed historical adapter", () => {
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 3, open_high: 2, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: 0.5 });

    // Enumerable, non-enumerable, prototype, Map, Set, and adaptHistoricalSnapshot non-enumerable forbidden keys all rejected
    const protoTainted = Object.assign(Object.create({ hidden_outcome: "reverted" }), snap());
    expect(evaluateRoundDecision(protoTainted, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    const mapTainted = { ...snap(), meta: new Map([["post_merge_revert", true]]) } as unknown as DecisionSnapshot;
    expect(evaluateRoundDecision(mapTainted, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    const rawHistNonEnum = hist();
    Object.defineProperty(rawHistNonEnum, "post_merge_revert", { value: true, enumerable: false });
    expect(evaluateRoundDecision(adaptHistoricalSnapshot(rawHistNonEnum), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    // adaptHistoricalSnapshot fails closed on omitted within_existing_authority and attempt_index > 1 inherited_reproducers_present
    const histR2 = adaptHistoricalSnapshot(hist({ round_index: 2, open_substantive_count: undefined } as unknown as Partial<HistoricalDecisionSnapshot>));
    const histR3NoAuthFlag = adaptHistoricalSnapshot(hist({ round_index: 3, decision_timestamp_utc: "2026-12-01T12:30:00Z", elapsed_minutes_so_far: 120, cumulative_cost_usd_so_far: 20, substantive_findings_deduped: 1, severity_counts: { critical: 0, high: 0, medium: 0, low: 1, cosmetic: 0 }, verified_closures: 1, captain_r4_rationale: "ok" }));
    expect(evaluateRoundDecision(histR3NoAuthFlag, histR2, "convergence_r3_r4").decision).toBe("stop_captain_rescope");
    const histAttempt2MissingRepro = adaptHistoricalSnapshot(hist({ round_index: 1, attempt_index: 2, supersedes_pr: 100, material_redesign_declared: true }));
    expect(evaluateRoundDecision(histAttempt2MissingRepro, null, "convergence_r3_r4").decision).toBe("stop_lineage_violation");

    // Timezone-less and non-ISO timestamps fail closed regardless of host TZ
    expect(evaluateRoundDecision(snap({ decision_timestamp_utc: "2026-12-01T12:00:00" }), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ decision_timestamp_utc: "round 2" }), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");

    // Circular object does not stack-overflow
    const cyclic = { ...snap() } as Record<string, unknown>;
    cyclic.self_ref = cyclic;
    expect(evaluateRoundDecision(cyclic as unknown as DecisionSnapshot, r1, "convergence_r3_r4").decision).toBe("allow_autonomous_r3");
  });

  test("Scenario 14: provisional vs mature accounting, first-attempt vs eventual land, and dual wall-clock/active shadow telemetry", () => {
    const outcomes: ObjectiveOutcomeRecord[] = [
      { objective_id: "synth-01", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: 12 },
      { objective_id: "synth-02", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: MATURE_SOAK_HOURS },
      // Reverted without clean reland: NEVER counted as safe, mature, or provisional
      { objective_id: "synth-03-unrelanded-revert", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: true, post_merge_observation_hours: 96 },
      // Reverted and cleanly relanded 4h ago: excluded from first_attempt_clean_land, included in eventual_safe_land as provisional
      { objective_id: "synth-04-relanded", first_attempt_clean_land: false, eventual_safe_land: true, post_merge_escape_or_revert: true, relanded_cleanly: true, post_merge_observation_hours: 4 },
      // Unlanded record with invalid negative observation hours and bogus first_attempt flag
      { objective_id: "synth-05-unlanded", first_attempt_clean_land: true, eventual_safe_land: false, post_merge_escape_or_revert: false, post_merge_observation_hours: -5 },
    ];
    expect(classifyLandMaturity(outcomes[0]!)).toBe("provisional");
    expect(classifyLandMaturity(outcomes[1]!)).toBe("mature");
    expect(classifyLandMaturity(outcomes[2]!)).toBe("unlanded");
    expect(classifyLandMaturity(outcomes[3]!)).toBe("provisional");
    expect(classifyLandMaturity(outcomes[4]!)).toBe("unlanded");

    expect(summarizeOutcomeAccounting(outcomes)).toEqual({
      n_total: 5,
      first_attempt_clean_land: 2,
      eventual_safe_land: 3,
      provisional_landed_under_72h: 2,
      mature_landed_ge_72h: 1,
      unlanded: 2,
      post_merge_escapes_or_reverts: 2,
    });

    // Dual wall-clock vs active timing: queue idle wait hits wall-clock ceiling without resetting age
    const r1 = snap({ round_index: 1, decision_timestamp_utc: "2026-12-01T00:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 8, cumulative_elapsed_hours: null, cumulative_wall_clock_hours: 1.0, cumulative_active_execution_hours: 0.5 });
    const r2QueueWait = snap({ round_index: 2, decision_timestamp_utc: "2026-12-02T06:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: null, cumulative_wall_clock_hours: 30.0, cumulative_active_execution_hours: 2.0 });
    expect(evaluateRoundDecision(r2QueueWait, r1, "convergence_r3_r4").decision).toBe("stop_objective_elapsed_ceiling");

    // Ordinary clean merge logged under default-OFF shadow telemetry still verifies can_ship cleanly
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
      interim_checkpoint_only: true,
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
    expect(telemetry.shadow_decision.decision).toBe("converged_zero_blockers");
    expect(telemetry.shadow_decision.can_ship).toBe(true);
  });

  test("Scenario 15: sticky fatal locks, null trajectory safety, positive PR ids, accounting conservation, and full negative-path guards", () => {
    const r1 = snap({ round_index: 1, pr_number: 500, decision_timestamp_utc: "2026-12-01T10:00:00Z", open_substantive_count: 3, open_high: 2, open_medium: 1, closures_since_prev: 0, max_severity: "high", cumulative_cost_usd: 10, cumulative_elapsed_hours: 1.0 });
    const r2BadPr501 = snap({ round_index: 1, pr_number: 501, attempt_index: 1, decision_timestamp_utc: "2026-12-01T11:00:00Z", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 });
    const r1RedesignSuperseding501 = snap({ round_index: 1, pr_number: 502, attempt_index: 2, supersedes_pr: 501, material_redesign_declared: true, inherited_reproducers_present: true, decision_timestamp_utc: "2026-12-01T12:00:00Z", open_substantive_count: 0, open_medium: 0, max_severity: "none", cumulative_cost_usd: 20, cumulative_elapsed_hours: 2.0 });

    // Sticky fatal lock: redesign cannot clear lineage rollback_triggered or supersede a rejected PR
    const fatalTrace = evaluateObjectiveTrajectory([r1, r2BadPr501, r1RedesignSuperseding501], "convergence_r3_r4");
    expect(fatalTrace.terminal_decision.can_ship).toBe(false);
    expect(fatalTrace.terminal_decision.rollback_triggered).toBe(true);
    expect(fatalTrace.terminal_decision.decision).toBe("stop_lineage_violation");

    // Null / malformed elements in trajectory fail closed without throwing TypeError
    expect(evaluateObjectiveTrajectory([null as unknown as DecisionSnapshot], "convergence_r3_r4").terminal_decision.decision).toBe("stop_evidence_incomplete");
    expect(evaluateObjectiveTrajectory([r1, null as unknown as DecisionSnapshot, r2BadPr501], "convergence_r3_r4").terminal_decision.decision).toBe("stop_evidence_incomplete");

    // Cumulative metrics dropping to null/undefined or decreasing fail closed
    expect(evaluateRoundDecision(snap({ pr_number: 500, cumulative_cost_usd: null, cumulative_elapsed_hours: 1.5 }), r1, "convergence_r3_r4").stop_reasons).toContain("non_monotonic_cumulative_metrics");
    expect(evaluateRoundDecision(snap({ pr_number: 500, cumulative_cost_usd: 12, cumulative_elapsed_hours: null }), r1, "convergence_r3_r4").stop_reasons).toContain("non_monotonic_cumulative_metrics");
    expect(evaluateRoundDecision(snap({ pr_number: 500, cumulative_cost_usd: 12, cumulative_elapsed_hours: 0.5 }), r1, "convergence_r3_r4").stop_reasons).toContain("non_monotonic_cumulative_metrics");

    // adaptHistoricalSnapshot preserves non-numeric minutes and requires boolean reopened_or_new_severe_regression
    expect(evaluateRoundDecision(adaptHistoricalSnapshot({ ...hist(), elapsed_minutes_so_far: "bad" as unknown as number }), null, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");
    expect(evaluateRoundDecision(adaptHistoricalSnapshot({ ...hist(), reopened_or_new_severe_regression: undefined as unknown as boolean }), null, "convergence_r3_r4").decision).toBe("stop_evidence_incomplete");

    // undefined / 0 / negative supersedes_pr fails lineage on attempt_index > 1
    expect(evaluateRoundDecision(snap({ round_index: 1, attempt_index: 2, supersedes_pr: undefined as unknown as number, material_redesign_declared: true, inherited_reproducers_present: true }), null, "convergence_r3_r4").decision).toBe("stop_lineage_violation");
    expect(evaluateRoundDecision(snap({ round_index: 1, attempt_index: 2, supersedes_pr: 0, material_redesign_declared: true, inherited_reproducers_present: true }), null, "convergence_r3_r4").decision).toBe("stop_lineage_violation");

    // Accounting conservation invariant: eventual_safe_land === provisional + mature even when observation_hours is null
    const conservation = summarizeOutcomeAccounting([
      { objective_id: "c1", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: null },
      { objective_id: "c2", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: 10 },
      { objective_id: "c3", first_attempt_clean_land: true, eventual_safe_land: true, post_merge_escape_or_revert: false, post_merge_observation_hours: 80 },
    ]);
    expect(conservation.eventual_safe_land).toBe(conservation.provisional_landed_under_72h + conservation.mature_landed_ge_72h);
    expect(conservation.eventual_safe_land + conservation.unlanded).toBe(conservation.n_total);

    // Additional negative-path guards: Set hindsight, prevSnapshot hindsight, depth>16 hindsight, future auth timestamp, calendar overflow, zero-blocker drift/reopen, high-to-high stall, counter_reset_without_redesign, and all rollback triggers
    expect(evaluateRoundDecision({ ...snap({ pr_number: 500 }), tags: new Set(["post_merge_revert"]) } as unknown as DecisionSnapshot, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ pr_number: 500 }), { ...r1, hidden_outcome: "x" } as unknown as DecisionSnapshot, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 20; i++) deep = { nested: deep };
    expect(evaluateRoundDecision({ ...snap({ pr_number: 500 }), deep } as unknown as DecisionSnapshot, r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ pr_number: 500, decision_timestamp_utc: "2026-02-31T12:00:00Z" }), r1, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    const r2 = snap({ round_index: 2, pr_number: 500, decision_timestamp_utc: "2026-12-01T11:00:00Z", open_substantive_count: 2, open_high: 1, open_medium: 1, closures_since_prev: 1, max_severity: "high", cumulative_cost_usd: 15, cumulative_elapsed_hours: 1.5 });
    expect(evaluateRoundDecision(r2, r1, "convergence_r3_r4").stop_reasons).toContain("severity_not_falling");
    expect(evaluateRoundDecision(snap({ round_index: 3, pr_number: 500, decision_timestamp_utc: "2026-12-01T12:00:00Z", cumulative_cost_usd: 20, cumulative_elapsed_hours: 2.0, captain_r4_authorization: { authorized: true, captain_id: "c", rationale: "r", authorized_for_round: 4, within_existing_authority: true, target_head_sha: "abcdef1234567890", authorized_at_utc: "2026-12-01T13:00:00Z" } }), r2, "convergence_r3_r4").decision).toBe("stop_anti_hindsight_violation");
    expect(evaluateRoundDecision(snap({ pr_number: 500, open_substantive_count: 0, open_medium: 0, max_severity: "none", reopened_closed_count: 1, scope_drift_detected: true }), r1, "convergence_r3_r4").stop_reasons).toEqual(["material_scope_drift", "resolved_defect_recurred"]);
    expect(evaluateRoundDecision(snap({ pr_number: 500, counter_reset_without_redesign: true }), r1, "convergence_r3_r4").rollback_triggered).toBe(true);
    expect(evaluateProspectiveRollback({ r3_r4_post_merge_escapes: 1, r3_r4_post_merge_reverts: 0, merges_with_unresolved_blocker: 1, counter_reset_bypasses: 1, n_evaluated_objectives: 1, cost_ratio_vs_baseline: null, elapsed_ratio_vs_baseline: null }).triggers).toEqual(["r3_r4_post_merge_defect_escape", "merge_with_unresolved_verified_blocker", "counter_reset_lineage_bypass"]);
  });
});
