// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless convergence-based review replay evaluator comparing a hard 2-round cap against a bounded R3/R4 policy.
// Retrospective replay measures retrospective preservation (not causal improvement); aggregate-receipt reconstructions
// carry lower fidelity than native per-round ledgers, small-sample zero-failure counts are underpowered, and the first
// 10 prospective R2-blocked shadow objectives serve only as an interim checkpoint under separately pre-frozen criteria.

export type TrajectoryClass = "converging" | "churning" | "architecturally_blocked";
export type SeverityLevel = "none" | "low" | "medium" | "high" | "critical";
export type PolicyMode = "hard_2" | "convergence_r3_r4";
export type LandMaturity = "provisional" | "mature" | "unlanded";
export type DecisionAction =
  | "allow_normal_r2" | "allow_autonomous_r3" | "allow_captain_r4"
  | "converged_zero_blockers" | "advisory_only_no_extra_pass"
  | "stop_hard_two_round_cap" | "stop_rollback_active" | "stop_retroactive_unlock_forbidden"
  | "stop_anti_hindsight_violation" | "stop_lineage_violation" | "stop_stale_revision"
  | "stop_evidence_incomplete" | "stop_objective_cost_ceiling" | "stop_objective_elapsed_ceiling"
  | "stop_critical_defect" | "stop_severe_regression" | "stop_captain_rescope" | "hard_stop_after_r4";

export interface CaptainR4Authorization {
  authorized: boolean; captain_id: string; rationale: string;
  authorized_for_round: number; within_existing_authority: boolean;
  target_head_sha: string; authorized_at_utc?: string;
}

export interface ShipGates {
  ci_green: boolean; mandatory_reviews_complete: boolean; exact_final_code_verified: boolean;
  no_hard_hold: boolean; no_pending_native_decision: boolean;
}

export interface DecisionSnapshot {
  round_index: number; pr_number: number | null; attempt_index: number;
  decision_timestamp_utc: string; head_sha: string; verified_head_sha: string;
  open_substantive_count: number; open_critical: number; open_high: number; open_medium: number; open_low: number;
  cosmetic_only_findings: number; closures_since_prev: number; new_substantive_since_prev: number;
  reopened_closed_count: number; severe_regression_count: number; missing_evidence_blockers: number;
  scope_drift_detected: boolean; stale_revision: boolean; max_severity: SeverityLevel;
  supersedes_pr: number | null; material_redesign_declared: boolean;
  inherited_reproducers_present: boolean; counter_reset_without_redesign: boolean;
  prior_stop_locked?: boolean; captain_r4_authorization?: CaptainR4Authorization | null;
  ship_gates?: ShipGates; cumulative_cost_usd?: number | null;
  cumulative_elapsed_hours?: number | null; cumulative_wall_clock_hours?: number | null;
  cumulative_active_execution_hours?: number | null;
  round_evidence_precision?: "explicit_per_round" | "aggregate_receipt_reconstructed"; note?: string;
}

export interface HistoricalDecisionSnapshot {
  round_index: number; pr_number: number | null; attempt_index: number;
  decision_timestamp_utc: string; head_sha: string; verified_head_sha: string;
  elapsed_minutes_so_far?: number | null; active_execution_minutes_so_far?: number | null;
  cumulative_cost_usd_so_far?: number | null; substantive_findings_deduped: number;
  severity_counts: { critical: number; high: number; medium: number; low?: number; cosmetic: number };
  verified_closures: number; new_substantive_findings: number;
  reopened_or_new_severe_regression: boolean; scope_drift: boolean;
  missing_evidence_blockers: number; stale_revision: boolean;
  supersedes_pr: number | null; material_redesign_declared: boolean;
  inherited_reproducers_present?: boolean; counter_reset_without_redesign?: boolean;
  prior_stop_locked?: boolean; captain_r4_rationale?: string | null;
  within_existing_authority?: boolean; ship_gates?: ShipGates;
  round_evidence_precision?: "explicit_per_round" | "aggregate_receipt_reconstructed";
}

export interface ShadowTelemetryRecord {
  objective_id: string; eligible_for_unconditional_logging: true;
  prospective_criteria_sha256: string; interim_checkpoint_only: boolean;
  round_index: number; pr_number: number | null; attempt_index: number; supersedes_pr: number | null;
  round_review_cost_usd: number; round_implementation_cost_usd: number; cumulative_cost_usd: number;
  cumulative_wall_clock_hours: number; cumulative_active_execution_hours: number;
  severity_counts: { critical: number; high: number; medium: number; low: number; cosmetic: number };
  shadow_decision: EvaluatorDecision;
}

export interface ObjectiveOutcomeRecord {
  objective_id: string; first_attempt_clean_land: boolean; eventual_safe_land: boolean;
  post_merge_escape_or_revert: boolean; post_merge_observation_hours: number | null;
}

export interface OutcomeAccountingSummary {
  n_total: number; first_attempt_clean_land: number; eventual_safe_land: number;
  provisional_landed_under_72h: number; mature_landed_ge_72h: number;
  unlanded: number; post_merge_escapes_or_reverts: number;
}

export interface PilotGuardrails {
  max_rounds: number; max_cumulative_cost_usd: number; max_cumulative_elapsed_hours: number;
  rollback_active: boolean; pilot_enabled: boolean;
}

export interface EvaluatorDecision {
  decision: DecisionAction; trajectory: TrajectoryClass; allow_continue: boolean; can_ship: boolean;
  permission_to_continue_review: boolean; permission_to_ship: boolean;
  next_allowed_round: number | null; requires_captain_rationale: boolean;
  rollback_triggered: boolean; stop_reasons: string[];
}

export interface ObjectiveReplayTrace {
  policy: PolicyMode;
  decisions: Array<{ round_index: number; pr_number: number | null; result: EvaluatorDecision }>;
  r2_decision: EvaluatorDecision | null; r3_decision: EvaluatorDecision | null; r4_decision: EvaluatorDecision | null;
  ever_continued_past_r2: boolean; continued_rounds: number[]; terminal_decision: EvaluatorDecision;
}

export interface RollbackMetricsInput {
  r3_r4_post_merge_escapes: number; r3_r4_post_merge_reverts: number;
  merges_with_unresolved_blocker: number; counter_reset_bypasses: number;
  n_evaluated_objectives: number; cost_ratio_vs_baseline: number | null; elapsed_ratio_vs_baseline: number | null;
}

export interface RollbackEvaluationResult {
  rollback_triggered: boolean; action: "keep_pilot_active" | "revert_to_hard_two_round_cap"; triggers: string[];
}

export const DEFAULT_GUARDRAILS: PilotGuardrails = {
  max_rounds: 4, max_cumulative_cost_usd: 150.0, max_cumulative_elapsed_hours: 24.0,
  rollback_active: false, pilot_enabled: true,
};
export const MATURE_SOAK_HOURS = 72;
export const PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED = 10;
export const FORBIDDEN_HINDSIGHT_KEYS = new Set<string>([
  "hidden_outcome", "eventual_outcome", "eventual_status", "final_disposition",
  "merged_at_utc", "actual_land_timestamp_utc", "post_merge_revert", "post_merge_escape",
  "post_merge_defects", "reverted", "reverted_at_utc", "future_rounds", "subsequent_rounds",
  "post_decision_outcomes", "post_decision_metrics",
]);

const SEVERITY_RANK: Record<SeverityLevel, number> = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
const MAX_HARD_ROUNDS = 4;

function hasForbiddenHindsightKey(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (depth > 16) return true;
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => hasForbiddenHindsightKey(item, depth + 1, seen));
  for (const k of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_HINDSIGHT_KEYS.has(k) || hasForbiddenHindsightKey((value as Record<string, unknown>)[k], depth + 1, seen)) return true;
  }
  return false;
}

function isNonNegativeInt(n: number): boolean { return Number.isInteger(n) && n >= 0; }
function isInvalidOptNonNeg(v: number | null | undefined): boolean {
  return v !== undefined && v !== null && (!Number.isFinite(v) || v < 0);
}

function hasInvalidSnapshotMetrics(s: DecisionSnapshot): boolean {
  const counts = [
    s.open_substantive_count, s.open_critical, s.open_high, s.open_medium, s.open_low,
    s.cosmetic_only_findings, s.closures_since_prev, s.new_substantive_since_prev,
    s.reopened_closed_count, s.severe_regression_count, s.missing_evidence_blockers,
  ];
  if (!Number.isInteger(s.round_index) || s.round_index < 1 || !Number.isInteger(s.attempt_index) || s.attempt_index < 1) return true;
  if (counts.some((n) => !isNonNegativeInt(n))) return true;
  if (s.open_critical + s.open_high + s.open_medium + s.open_low !== s.open_substantive_count) return true;
  const derivedMax: SeverityLevel =
    s.open_critical > 0 ? "critical" : s.open_high > 0 ? "high" : s.open_medium > 0 ? "medium" : s.open_low > 0 ? "low" : "none";
  if (s.max_severity !== derivedMax) return true;
  if (isInvalidOptNonNeg(s.cumulative_cost_usd) || isInvalidOptNonNeg(s.cumulative_elapsed_hours) ||
      isInvalidOptNonNeg(s.cumulative_wall_clock_hours) || isInvalidOptNonNeg(s.cumulative_active_execution_hours)) return true;
  if (typeof s.cumulative_active_execution_hours === "number" && typeof s.cumulative_wall_clock_hours === "number" &&
      s.cumulative_active_execution_hours > s.cumulative_wall_clock_hours) return true;
  return false;
}

export function adaptHistoricalSnapshot(raw: HistoricalDecisionSnapshot): DecisionSnapshot {
  if (hasForbiddenHindsightKey(raw)) return { ...(raw as unknown as DecisionSnapshot) };
  const sc = raw.severity_counts;
  const low = sc.low ?? Math.max(0, raw.substantive_findings_deduped - sc.critical - sc.high - sc.medium);
  const maxSev: SeverityLevel =
    sc.critical > 0 ? "critical" : sc.high > 0 ? "high" : sc.medium > 0 ? "medium" : low > 0 ? "low" : "none";
  const wallHours = typeof raw.elapsed_minutes_so_far === "number" ? raw.elapsed_minutes_so_far / 60 : null;
  const activeHours = typeof raw.active_execution_minutes_so_far === "number" ? raw.active_execution_minutes_so_far / 60 : null;
  return {
    round_index: raw.round_index, pr_number: raw.pr_number, attempt_index: raw.attempt_index,
    decision_timestamp_utc: raw.decision_timestamp_utc, head_sha: raw.head_sha, verified_head_sha: raw.verified_head_sha,
    open_substantive_count: raw.substantive_findings_deduped, open_critical: sc.critical, open_high: sc.high,
    open_medium: sc.medium, open_low: low, cosmetic_only_findings: sc.cosmetic,
    closures_since_prev: raw.verified_closures, new_substantive_since_prev: raw.new_substantive_findings,
    reopened_closed_count: 0, severe_regression_count: raw.reopened_or_new_severe_regression ? 1 : 0,
    missing_evidence_blockers: raw.missing_evidence_blockers, scope_drift_detected: raw.scope_drift,
    stale_revision: raw.stale_revision, max_severity: maxSev, supersedes_pr: raw.supersedes_pr,
    material_redesign_declared: raw.material_redesign_declared,
    inherited_reproducers_present: raw.inherited_reproducers_present ?? true,
    counter_reset_without_redesign: raw.counter_reset_without_redesign ?? false,
    prior_stop_locked: raw.prior_stop_locked,
    captain_r4_authorization: raw.captain_r4_rationale
      ? { authorized: true, captain_id: "Captain", rationale: raw.captain_r4_rationale, authorized_for_round: 4, within_existing_authority: raw.within_existing_authority ?? true, target_head_sha: raw.head_sha }
      : null,
    ship_gates: raw.ship_gates, cumulative_cost_usd: raw.cumulative_cost_usd_so_far ?? null,
    cumulative_elapsed_hours: wallHours, cumulative_wall_clock_hours: wallHours,
    cumulative_active_execution_hours: activeHours, round_evidence_precision: raw.round_evidence_precision,
  };
}

function makeDecision(
  decision: DecisionAction, trajectory: TrajectoryClass, allowContinue: boolean, canShip: boolean,
  nextAllowedRound: number | null, stopReasons: string[], rollbackTriggered = false
): EvaluatorDecision {
  const noRationale =
    decision === "allow_normal_r2" || decision === "allow_autonomous_r3" ||
    decision === "converged_zero_blockers" || decision === "advisory_only_no_extra_pass";
  const safeCanShip = allowContinue ? false : canShip;
  return {
    decision, trajectory, allow_continue: allowContinue, can_ship: safeCanShip,
    permission_to_continue_review: allowContinue, permission_to_ship: safeCanShip,
    next_allowed_round: allowContinue ? nextAllowedRound : null,
    requires_captain_rationale: !noRationale, rollback_triggered: rollbackTriggered,
    stop_reasons: [...new Set(stopReasons)].sort(),
  };
}

function checkShipGates(gates?: ShipGates): { canShip: boolean; reasons: string[] } {
  if (!gates) return { canShip: false, reasons: ["ship_gates_unverified"] };
  const reasons: string[] = [];
  if (!gates.ci_green) reasons.push("ci_not_green");
  if (!gates.mandatory_reviews_complete) reasons.push("mandatory_reviews_incomplete");
  if (!gates.exact_final_code_verified) reasons.push("exact_final_code_unverified");
  if (!gates.no_hard_hold) reasons.push("hard_hold_active");
  if (!gates.no_pending_native_decision) reasons.push("native_decision_pending");
  return { canShip: reasons.length === 0, reasons };
}

export function evaluateRoundDecision(
  snapshot: DecisionSnapshot, prevSnapshot: DecisionSnapshot | null,
  policy: PolicyMode, guardrailsInput?: Partial<PilotGuardrails>
): EvaluatorDecision {
  const merged = { ...DEFAULT_GUARDRAILS, ...guardrailsInput };
  const cfg: PilotGuardrails = {
    ...merged,
    max_rounds: Number.isInteger(merged.max_rounds) ? Math.min(MAX_HARD_ROUNDS, Math.max(2, merged.max_rounds)) : MAX_HARD_ROUNDS,
  };
  const pilotActive = policy === "convergence_r3_r4" && cfg.pilot_enabled;

  if (hasForbiddenHindsightKey(snapshot) || hasForbiddenHindsightKey(prevSnapshot)) {
    return makeDecision("stop_anti_hindsight_violation", "architecturally_blocked", false, false, null, ["anti_hindsight_violation"]);
  }
  const decisionMs = Date.parse(snapshot.decision_timestamp_utc);
  if (Number.isNaN(decisionMs)) return makeDecision("stop_anti_hindsight_violation", "architecturally_blocked", false, false, null, ["anti_hindsight_violation"]);
  if (prevSnapshot) {
    const prevMs = Date.parse(prevSnapshot.decision_timestamp_utc);
    if (Number.isNaN(prevMs) || prevMs > decisionMs) return makeDecision("stop_anti_hindsight_violation", "architecturally_blocked", false, false, null, ["anti_hindsight_violation"]);
  }
  if (snapshot.captain_r4_authorization?.authorized_at_utc !== undefined) {
    const authMs = Date.parse(snapshot.captain_r4_authorization.authorized_at_utc);
    if (Number.isNaN(authMs) || authMs > decisionMs) return makeDecision("stop_anti_hindsight_violation", "architecturally_blocked", false, false, null, ["anti_hindsight_violation"]);
  }
  if (snapshot.prior_stop_locked === true) return makeDecision("stop_retroactive_unlock_forbidden", "architecturally_blocked", false, false, null, ["prior_stop_locked"]);

  const lineageReasons: string[] = [];
  let counterReset = false;
  if (snapshot.counter_reset_without_redesign) { lineageReasons.push("counter_reset_detected"); counterReset = true; }
  if (snapshot.attempt_index > 1) {
    if (snapshot.supersedes_pr === null && !snapshot.material_redesign_declared) lineageReasons.push("missing_supersedes_lineage");
    if (!snapshot.material_redesign_declared) lineageReasons.push("missing_material_redesign");
    if (!snapshot.inherited_reproducers_present) lineageReasons.push("missing_inherited_reproducers");
  }
  if (prevSnapshot && snapshot.round_index <= prevSnapshot.round_index) { lineageReasons.push("counter_reset_detected"); counterReset = true; }
  if (lineageReasons.length > 0) return makeDecision("stop_lineage_violation", "architecturally_blocked", false, false, null, lineageReasons, counterReset);
  if (snapshot.stale_revision || !snapshot.head_sha.trim() || !snapshot.verified_head_sha.trim() || snapshot.verified_head_sha !== snapshot.head_sha) {
    return makeDecision("stop_stale_revision", "churning", false, false, null, ["stale_revision_sha"]);
  }
  if (hasInvalidSnapshotMetrics(snapshot) || (prevSnapshot && hasInvalidSnapshotMetrics(prevSnapshot))) {
    return makeDecision("stop_evidence_incomplete", "churning", false, false, null, ["inconsistent_finding_counts"]);
  }
  if (snapshot.missing_evidence_blockers > 0) return makeDecision("stop_evidence_incomplete", "churning", false, false, null, ["missing_evidence_or_reproducer"]);
  if (snapshot.open_substantive_count === 0) {
    const gate = checkShipGates(snapshot.ship_gates);
    return makeDecision(snapshot.cosmetic_only_findings > 0 ? "advisory_only_no_extra_pass" : "converged_zero_blockers", "converging", false, gate.canShip, null, gate.reasons);
  }
  if (pilotActive) {
    if (typeof snapshot.cumulative_cost_usd === "number" && snapshot.cumulative_cost_usd >= cfg.max_cumulative_cost_usd) {
      return makeDecision("stop_objective_cost_ceiling", "architecturally_blocked", false, false, null, ["objective_cost_ceiling_reached"]);
    }
    const wallClockHours = snapshot.cumulative_wall_clock_hours ?? snapshot.cumulative_elapsed_hours;
    if (typeof wallClockHours === "number" && wallClockHours >= cfg.max_cumulative_elapsed_hours) {
      return makeDecision("stop_objective_elapsed_ceiling", "architecturally_blocked", false, false, null, ["objective_elapsed_time_ceiling_reached"]);
    }
  }
  if (snapshot.round_index <= 1) return makeDecision("allow_normal_r2", "converging", true, false, 2, []);

  const prevOpen = prevSnapshot ? prevSnapshot.open_substantive_count : snapshot.open_substantive_count + snapshot.closures_since_prev;
  const prevRank = prevSnapshot ? SEVERITY_RANK[prevSnapshot.max_severity] : SEVERITY_RANK[snapshot.max_severity];
  const curRank = SEVERITY_RANK[snapshot.max_severity];
  const closuresGtNew = snapshot.closures_since_prev > snapshot.new_substantive_since_prev && snapshot.open_substantive_count < prevOpen;
  const severityFalling = curRank < prevRank || (curRank <= SEVERITY_RANK.medium && snapshot.open_substantive_count < prevOpen);
  const noRecurrences = snapshot.reopened_closed_count === 0;
  const noScopeDrift = !snapshot.scope_drift_detected;
  const noCritical = snapshot.open_critical === 0;
  const noSevereReg = snapshot.severe_regression_count === 0;
  const isHardBlocked = snapshot.round_index >= cfg.max_rounds || !noCritical || !noSevereReg;
  const isConverging = !isHardBlocked && closuresGtNew && severityFalling && noRecurrences && noScopeDrift;
  const trajectory: TrajectoryClass = isHardBlocked ? "architecturally_blocked" : isConverging ? "converging" : "churning";

  if (cfg.rollback_active) return makeDecision("stop_rollback_active", trajectory, false, false, null, ["rollback_active_reverted_to_two_round_cap"], true);
  if (!pilotActive) return makeDecision("stop_hard_two_round_cap", trajectory, false, false, null, ["pilot_disabled_hard_two_round_cap"]);
  if (snapshot.round_index >= cfg.max_rounds) {
    const reasons = ["hard_stop_after_r4_no_r5_loop"];
    if ((snapshot.captain_r4_authorization?.authorized_for_round ?? 0) >= 5) reasons.push("r5_loop_prohibited");
    return makeDecision("hard_stop_after_r4", "architecturally_blocked", false, false, null, reasons);
  }
  if (!noCritical) return makeDecision("stop_critical_defect", "architecturally_blocked", false, false, null, ["unresolved_critical_defect"]);
  if (!noSevereReg) return makeDecision("stop_severe_regression", "architecturally_blocked", false, false, null, ["serious_regression_detected"]);

  const churnReasons: string[] = [];
  if (!closuresGtNew) churnReasons.push("closures_not_greater_than_new");
  if (!severityFalling) churnReasons.push("severity_not_falling");
  if (!noRecurrences) churnReasons.push("resolved_defect_recurred");
  if (!noScopeDrift) churnReasons.push("material_scope_drift");
  if (churnReasons.length > 0) return makeDecision("stop_captain_rescope", "churning", false, false, null, churnReasons);
  if (snapshot.round_index === 2) return makeDecision("allow_autonomous_r3", "converging", true, false, 3, []);

  const auth = snapshot.captain_r4_authorization;
  const authReasons: string[] = [];
  if (!auth || !auth.authorized || !auth.captain_id.trim() || !auth.rationale.trim()) authReasons.push("missing_r4_captain_authorization");
  else {
    if (auth.authorized_for_round >= 5) authReasons.push("r5_loop_prohibited");
    else if (auth.authorized_for_round !== 4) authReasons.push("missing_r4_captain_authorization");
    if (!auth.within_existing_authority) authReasons.push("r4_outside_existing_authority");
    if (auth.target_head_sha !== snapshot.head_sha) authReasons.push("r4_authorization_stale_head_sha");
  }
  if (authReasons.length > 0) return makeDecision("stop_captain_rescope", "churning", false, false, null, authReasons);
  return makeDecision("allow_captain_r4", "converging", true, false, 4, []);
}

export function evaluateObjectiveTrajectory(
  snapshots: readonly DecisionSnapshot[], policy: PolicyMode, guardrails?: Partial<PilotGuardrails>
): ObjectiveReplayTrace {
  if (snapshots.length === 0) {
    const emptyStop = makeDecision("stop_evidence_incomplete", "churning", false, false, null, ["missing_evidence_or_reproducer"]);
    return { policy, decisions: [], r2_decision: null, r3_decision: null, r4_decision: null, ever_continued_past_r2: false, continued_rounds: [], terminal_decision: emptyStop };
  }
  const decisions: Array<{ round_index: number; pr_number: number | null; result: EvaluatorDecision }> = [];
  let r2Decision: EvaluatorDecision | null = null, r3Decision: EvaluatorDecision | null = null, r4Decision: EvaluatorDecision | null = null;
  const continuedRounds: number[] = [];
  const seenPrs = new Set<number>();

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i]!;
    const prevRaw = i > 0 ? snapshots[i - 1]! : null;
    const isValidRedesignSwitch =
      prevRaw !== null && snap.pr_number !== prevRaw.pr_number && snap.attempt_index > 1 &&
      snap.material_redesign_declared && snap.inherited_reproducers_present && snap.supersedes_pr !== null;
    const isUnredesignedNewPr =
      prevRaw !== null && snap.pr_number !== null && seenPrs.size > 0 && !seenPrs.has(snap.pr_number) && !isValidRedesignSwitch;
    const result = evaluateRoundDecision(isUnredesignedNewPr ? { ...snap, counter_reset_without_redesign: true } : snap, isValidRedesignSwitch ? null : prevRaw, policy, guardrails);
    if (snap.pr_number !== null) seenPrs.add(snap.pr_number);
    decisions.push({ round_index: snap.round_index, pr_number: snap.pr_number, result });
    if (snap.round_index === 2 && r2Decision === null) r2Decision = result;
    if (snap.round_index === 3 && r3Decision === null) r3Decision = result;
    if (snap.round_index === 4 && r4Decision === null) r4Decision = result;
    if (snap.round_index >= 2 && result.allow_continue) continuedRounds.push(snap.round_index);
  }
  return {
    policy, decisions, r2_decision: r2Decision, r3_decision: r3Decision, r4_decision: r4Decision,
    ever_continued_past_r2: continuedRounds.length > 0, continued_rounds: continuedRounds,
    terminal_decision: decisions[decisions.length - 1]!.result,
  };
}

export function classifyLandMaturity(record: ObjectiveOutcomeRecord): LandMaturity {
  if (!record.eventual_safe_land) return "unlanded";
  if (typeof record.post_merge_observation_hours === "number" && Number.isFinite(record.post_merge_observation_hours) &&
      record.post_merge_observation_hours >= MATURE_SOAK_HOURS) return "mature";
  return "provisional";
}

export function summarizeOutcomeAccounting(records: readonly ObjectiveOutcomeRecord[]): OutcomeAccountingSummary {
  let firstAttemptClean = 0, eventualSafe = 0, provisional = 0, mature = 0, unlanded = 0, escapes = 0;
  for (const r of records) {
    if (r.post_merge_escape_or_revert) escapes++;
    if (r.first_attempt_clean_land && !r.post_merge_escape_or_revert) firstAttemptClean++;
    if (r.eventual_safe_land) eventualSafe++;
    const m = classifyLandMaturity(r);
    if (m === "mature") mature++;
    else if (m === "provisional") provisional++;
    else unlanded++;
  }
  return {
    n_total: records.length, first_attempt_clean_land: firstAttemptClean, eventual_safe_land: eventualSafe,
    provisional_landed_under_72h: provisional, mature_landed_ge_72h: mature, unlanded, post_merge_escapes_or_reverts: escapes,
  };
}

export function evaluateProspectiveRollback(metrics: RollbackMetricsInput): RollbackEvaluationResult {
  const triggers: string[] = [];
  const nonNeg = [
    metrics.r3_r4_post_merge_escapes, metrics.r3_r4_post_merge_reverts,
    metrics.merges_with_unresolved_blocker, metrics.counter_reset_bypasses, metrics.n_evaluated_objectives,
  ];
  const invalid = nonNeg.some((n) => !isNonNegativeInt(n)) ||
    isInvalidOptNonNeg(metrics.cost_ratio_vs_baseline) || isInvalidOptNonNeg(metrics.elapsed_ratio_vs_baseline);
  if (invalid) triggers.push("invalid_rollback_metrics");
  if (metrics.r3_r4_post_merge_escapes > 0) triggers.push("r3_r4_post_merge_defect_escape");
  if (metrics.r3_r4_post_merge_reverts > 0) triggers.push("r3_r4_post_merge_revert");
  if (metrics.merges_with_unresolved_blocker > 0) triggers.push("merge_with_unresolved_verified_blocker");
  if (metrics.counter_reset_bypasses > 0) triggers.push("counter_reset_lineage_bypass");
  if (!invalid && metrics.n_evaluated_objectives >= 10) {
    if (metrics.cost_ratio_vs_baseline !== null && metrics.cost_ratio_vs_baseline > 1.15) triggers.push("adverse_cost_per_correct_shipment_gt_1_15");
    if (metrics.elapsed_ratio_vs_baseline !== null && metrics.elapsed_ratio_vs_baseline > 1.05) triggers.push("adverse_elapsed_time_per_correct_shipment_gt_1_05");
  }
  return { rollback_triggered: triggers.length > 0, action: triggers.length > 0 ? "revert_to_hard_two_round_cap" : "keep_pilot_active", triggers };
}
