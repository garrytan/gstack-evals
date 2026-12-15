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
  | "allow_normal_r2" | "allow_autonomous_r3" | "allow_captain_r4" | "converged_zero_blockers"
  | "advisory_only_no_extra_pass" | "stop_hard_two_round_cap" | "stop_rollback_active"
  | "stop_retroactive_unlock_forbidden" | "stop_anti_hindsight_violation" | "stop_lineage_violation"
  | "stop_stale_revision" | "stop_evidence_incomplete" | "stop_objective_cost_ceiling"
  | "stop_objective_elapsed_ceiling" | "stop_critical_defect" | "stop_severe_regression"
  | "stop_captain_rescope" | "hard_stop_after_r4";

export interface CaptainR4Authorization {
  authorized: boolean; captain_id: string; rationale: string; authorized_for_round: number;
  within_existing_authority: boolean; target_head_sha: string; authorized_at_utc?: string;
}
export interface ShipGates {
  ci_green: boolean; mandatory_reviews_complete: boolean; exact_final_code_verified: boolean;
  no_hard_hold: boolean; no_pending_native_decision: boolean;
}
export interface DecisionSnapshot {
  round_index: number; pr_number: number | null; attempt_index: number; decision_timestamp_utc: string;
  head_sha: string; verified_head_sha: string; open_substantive_count: number;
  open_critical: number; open_high: number; open_medium: number; open_low: number;
  cosmetic_only_findings: number; closures_since_prev: number; new_substantive_since_prev: number;
  reopened_closed_count: number; severe_regression_count: number; missing_evidence_blockers: number;
  scope_drift_detected: boolean; stale_revision: boolean; max_severity: SeverityLevel;
  supersedes_pr: number | null; material_redesign_declared: boolean; inherited_reproducers_present: boolean;
  counter_reset_without_redesign: boolean; prior_stop_locked?: boolean;
  captain_r4_authorization?: CaptainR4Authorization | null; ship_gates?: ShipGates;
  cumulative_cost_usd?: number | null; cumulative_elapsed_hours?: number | null;
  cumulative_wall_clock_hours?: number | null; cumulative_active_execution_hours?: number | null;
  round_evidence_precision?: "explicit_per_round" | "aggregate_receipt_reconstructed"; note?: string;
}
export interface HistoricalDecisionSnapshot {
  round_index: number; pr_number: number | null; attempt_index: number; decision_timestamp_utc: string;
  head_sha: string; verified_head_sha: string; elapsed_minutes_so_far?: number | null;
  active_execution_minutes_so_far?: number | null; cumulative_cost_usd_so_far?: number | null;
  substantive_findings_deduped: number;
  severity_counts: { critical: number; high: number; medium: number; low?: number; cosmetic: number };
  verified_closures: number; new_substantive_findings: number; reopened_or_new_severe_regression: boolean;
  scope_drift: boolean; missing_evidence_blockers: number; stale_revision: boolean;
  supersedes_pr: number | null; material_redesign_declared: boolean; inherited_reproducers_present?: boolean;
  counter_reset_without_redesign?: boolean; prior_stop_locked?: boolean; captain_r4_rationale?: string | null;
  within_existing_authority?: boolean; ship_gates?: ShipGates;
  round_evidence_precision?: "explicit_per_round" | "aggregate_receipt_reconstructed";
}
export interface ShadowTelemetryRecord {
  objective_id: string; eligible_for_unconditional_logging: true; prospective_criteria_sha256: string;
  interim_checkpoint_only: boolean; round_index: number; pr_number: number | null; attempt_index: number;
  supersedes_pr: number | null; round_review_cost_usd: number; round_implementation_cost_usd: number;
  cumulative_cost_usd: number; cumulative_wall_clock_hours: number; cumulative_active_execution_hours: number;
  severity_counts: { critical: number; high: number; medium: number; low: number; cosmetic: number };
  shadow_decision: EvaluatorDecision;
}
export interface ObjectiveOutcomeRecord {
  objective_id: string; first_attempt_clean_land: boolean; eventual_safe_land: boolean;
  post_merge_escape_or_revert: boolean; relanded_cleanly?: boolean; post_merge_observation_hours: number | null;
}
export interface OutcomeAccountingSummary {
  n_total: number; first_attempt_clean_land: number; eventual_safe_land: number;
  provisional_landed_under_72h: number; mature_landed_ge_72h: number; unlanded: number;
  post_merge_escapes_or_reverts: number;
}
export interface PilotGuardrails {
  max_rounds: number; max_cumulative_cost_usd: number; max_cumulative_elapsed_hours: number;
  rollback_active: boolean; pilot_enabled: boolean;
}
export interface EvaluatorDecision {
  decision: DecisionAction; trajectory: TrajectoryClass; allow_continue: boolean; can_ship: boolean;
  permission_to_continue_review: boolean; permission_to_ship: boolean; next_allowed_round: number | null;
  requires_captain_rationale: boolean; rollback_triggered: boolean; stop_reasons: string[];
}
export interface ObjectiveReplayTrace {
  policy: PolicyMode; decisions: Array<{ round_index: number; pr_number: number | null; result: EvaluatorDecision }>;
  r2_decision: EvaluatorDecision | null; r3_decision: EvaluatorDecision | null; r4_decision: EvaluatorDecision | null;
  ever_continued_past_r2: boolean; continued_rounds: number[]; terminal_decision: EvaluatorDecision;
}
export interface RollbackMetricsInput {
  r3_r4_post_merge_escapes: number; r3_r4_post_merge_reverts: number; merges_with_unresolved_blocker: number;
  counter_reset_bypasses: number; n_evaluated_objectives: number;
  cost_ratio_vs_baseline: number | null; elapsed_ratio_vs_baseline: number | null;
}
export interface RollbackEvaluationResult {
  rollback_triggered: boolean; action: "keep_pilot_active" | "revert_to_hard_two_round_cap"; triggers: string[];
}

export const DEFAULT_GUARDRAILS: PilotGuardrails = {
  max_rounds: 4, max_cumulative_cost_usd: 150.0, max_cumulative_elapsed_hours: 24.0, rollback_active: false, pilot_enabled: true,
};
export const MATURE_SOAK_HOURS = 72;
export const PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED = 10;
export const FORBIDDEN_HINDSIGHT_KEYS = new Set<string>([
  "hidden_outcome", "eventual_outcome", "eventual_status", "final_disposition", "merged_at_utc",
  "actual_land_timestamp_utc", "post_merge_revert", "post_merge_escape", "post_merge_defects",
  "reverted", "reverted_at_utc", "future_rounds", "subsequent_rounds", "post_decision_outcomes", "post_decision_metrics",
]);

const SEVERITY_RANK: Record<SeverityLevel, number> = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
const MAX_HARD_ROUNDS = 4;
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const STOP_PROTOS = new Set<object | null>([null, Object.prototype, Array.prototype, Map.prototype, Set.prototype]);
const FATAL_DECISIONS = new Set<DecisionAction>([
  "stop_anti_hindsight_violation", "stop_retroactive_unlock_forbidden", "stop_lineage_violation",
  "stop_rollback_active", "stop_objective_cost_ceiling", "stop_objective_elapsed_ceiling", "stop_evidence_incomplete",
]);
const isNonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
const isPosInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1;
const isBadOptNonNeg = (v: unknown): boolean => v !== undefined && v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0);
const parseIsoTs = (v: unknown): number => {
  if (typeof v !== "string") return Number.NaN;
  const m = ISO_TS_RE.exec(v);
  if (!m) return Number.NaN;
  const [yr, mo, dy, hr, mn, sc] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const check = new Date(Date.UTC(yr, mo - 1, dy));
  if (mo < 1 || mo > 12 || hr > 23 || mn > 59 || sc > 59 || check.getUTCFullYear() !== yr || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== dy) return Number.NaN;
  return Date.parse(v);
};
const getEffectiveElapsedHours = (s: DecisionSnapshot): number | null => {
  const vals = [s.cumulative_wall_clock_hours, s.cumulative_elapsed_hours, s.cumulative_active_execution_hours].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return vals.length > 0 ? Math.max(...vals) : null;
};
const isFatal = (d: EvaluatorDecision): boolean => d.rollback_triggered || FATAL_DECISIONS.has(d.decision);

function hasForbiddenHindsightKey(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (depth > 16) return true;
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  try {
    if (value instanceof Map) {
      for (const [k, v] of value.entries()) if ((typeof k === "string" && FORBIDDEN_HINDSIGHT_KEYS.has(k)) || hasForbiddenHindsightKey(k, depth + 1, seen) || hasForbiddenHindsightKey(v, depth + 1, seen)) return true;
    } else if (value instanceof Set) {
      for (const v of value.values()) if ((typeof v === "string" && FORBIDDEN_HINDSIGHT_KEYS.has(v)) || hasForbiddenHindsightKey(v, depth + 1, seen)) return true;
    }
    for (let cur: object | null = value; cur && !STOP_PROTOS.has(cur); cur = Object.getPrototypeOf(cur)) {
      for (const k of Object.getOwnPropertyNames(cur)) if (FORBIDDEN_HINDSIGHT_KEYS.has(k) || hasForbiddenHindsightKey((value as Record<string, unknown>)[k], depth + 1, seen)) return true;
    }
  } catch { return true; }
  return false;
}

function hasInvalidSnapshotMetrics(s: DecisionSnapshot): boolean {
  if (!s || typeof s !== "object") return true;
  const counts = [s.open_substantive_count, s.open_critical, s.open_high, s.open_medium, s.open_low,
    s.cosmetic_only_findings, s.closures_since_prev, s.new_substantive_since_prev,
    s.reopened_closed_count, s.severe_regression_count, s.missing_evidence_blockers];
  if (!isPosInt(s.round_index) || !isPosInt(s.attempt_index) || counts.some((n) => !isNonNegInt(n))) return true;
  if (typeof s.scope_drift_detected !== "boolean" || typeof s.stale_revision !== "boolean") return true;
  if (s.open_critical + s.open_high + s.open_medium + s.open_low !== s.open_substantive_count) return true;
  const maxSev: SeverityLevel = s.open_critical > 0 ? "critical" : s.open_high > 0 ? "high" : s.open_medium > 0 ? "medium" : s.open_low > 0 ? "low" : "none";
  if (s.max_severity !== maxSev) return true;
  if (isBadOptNonNeg(s.cumulative_cost_usd) || isBadOptNonNeg(s.cumulative_elapsed_hours) || isBadOptNonNeg(s.cumulative_wall_clock_hours) || isBadOptNonNeg(s.cumulative_active_execution_hours)) return true;
  if (typeof s.cumulative_wall_clock_hours === "number" && typeof s.cumulative_elapsed_hours === "number" && Math.abs(s.cumulative_wall_clock_hours - s.cumulative_elapsed_hours) > 1e-6) return true;
  const outer = s.cumulative_wall_clock_hours ?? s.cumulative_elapsed_hours;
  return typeof s.cumulative_active_execution_hours === "number" && typeof outer === "number" && s.cumulative_active_execution_hours > outer + 1e-6;
}

function sanitizeGuardrails(input?: Partial<PilotGuardrails>): { cfg: PilotGuardrails; valid: boolean } {
  const cfg: PilotGuardrails = { ...DEFAULT_GUARDRAILS };
  if (!input) return { cfg, valid: true };
  let valid = true;
  const pos = (v: unknown, fn: (n: number) => void) => { if (v !== undefined) { if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) valid = false; else fn(v); } };
  const bool = (v: unknown, fn: (b: boolean) => void) => { if (v !== undefined) { if (typeof v !== "boolean") valid = false; else fn(v); } };
  if (input.max_rounds !== undefined) {
    if (typeof input.max_rounds !== "number" || !Number.isInteger(input.max_rounds) || input.max_rounds < 2) valid = false;
    else cfg.max_rounds = Math.min(MAX_HARD_ROUNDS, input.max_rounds);
  }
  pos(input.max_cumulative_cost_usd, (n) => { cfg.max_cumulative_cost_usd = n; });
  pos(input.max_cumulative_elapsed_hours, (n) => { cfg.max_cumulative_elapsed_hours = n; });
  bool(input.rollback_active, (b) => { cfg.rollback_active = b; });
  bool(input.pilot_enabled, (b) => { cfg.pilot_enabled = b; });
  return { cfg, valid };
}

export function adaptHistoricalSnapshot(raw: HistoricalDecisionSnapshot): DecisionSnapshot {
  if (!raw || typeof raw !== "object") return { round_index: 0 } as unknown as DecisionSnapshot;
  if (hasForbiddenHindsightKey(raw)) return { ...(raw as unknown as DecisionSnapshot), hidden_outcome: true } as unknown as DecisionSnapshot;
  const sc = raw.severity_counts;
  if (!sc || typeof sc !== "object" || typeof raw.reopened_or_new_severe_regression !== "boolean") {
    return { round_index: 0, decision_timestamp_utc: raw.decision_timestamp_utc, head_sha: raw.head_sha, verified_head_sha: raw.verified_head_sha, stale_revision: raw.stale_revision } as unknown as DecisionSnapshot;
  }
  const low = sc.low ?? Math.max(0, raw.substantive_findings_deduped - sc.critical - sc.high - sc.medium);
  const maxSev: SeverityLevel = sc.critical > 0 ? "critical" : sc.high > 0 ? "high" : sc.medium > 0 ? "medium" : low > 0 ? "low" : "none";
  const toOptHrs = (v: unknown): number | null => (v === undefined || v === null ? null : typeof v === "number" ? v / 60 : Number.NaN);
  const toOptNum = (v: unknown): number | null => (v === undefined || v === null ? null : typeof v === "number" ? v : Number.NaN);
  const wallHours = toOptHrs(raw.elapsed_minutes_so_far), activeHours = toOptHrs(raw.active_execution_minutes_so_far);
  return {
    round_index: raw.round_index, pr_number: raw.pr_number, attempt_index: raw.attempt_index,
    decision_timestamp_utc: raw.decision_timestamp_utc, head_sha: raw.head_sha, verified_head_sha: raw.verified_head_sha,
    open_substantive_count: raw.substantive_findings_deduped, open_critical: sc.critical, open_high: sc.high,
    open_medium: sc.medium, open_low: low, cosmetic_only_findings: sc.cosmetic, closures_since_prev: raw.verified_closures,
    new_substantive_since_prev: raw.new_substantive_findings, reopened_closed_count: 0,
    severe_regression_count: raw.reopened_or_new_severe_regression ? 1 : 0, missing_evidence_blockers: raw.missing_evidence_blockers,
    scope_drift_detected: raw.scope_drift, stale_revision: raw.stale_revision, max_severity: maxSev,
    supersedes_pr: raw.supersedes_pr, material_redesign_declared: raw.material_redesign_declared,
    inherited_reproducers_present: raw.inherited_reproducers_present ?? (raw.attempt_index <= 1),
    counter_reset_without_redesign: raw.counter_reset_without_redesign ?? false, prior_stop_locked: raw.prior_stop_locked,
    captain_r4_authorization: typeof raw.captain_r4_rationale === "string" && raw.captain_r4_rationale.trim()
      ? { authorized: true, captain_id: "Captain", rationale: raw.captain_r4_rationale, authorized_for_round: 4, within_existing_authority: raw.within_existing_authority === true, target_head_sha: raw.head_sha } : null,
    ship_gates: raw.ship_gates, cumulative_cost_usd: toOptNum(raw.cumulative_cost_usd_so_far),
    cumulative_elapsed_hours: wallHours, cumulative_wall_clock_hours: wallHours,
    cumulative_active_execution_hours: activeHours, round_evidence_precision: raw.round_evidence_precision,
  };
}

function makeDecision(
  decision: DecisionAction, trajectory: TrajectoryClass, allowContinue: boolean, canShip: boolean,
  nextAllowedRound: number | null, stopReasons: string[], rollbackTriggered = false
): EvaluatorDecision {
  const noRat = decision === "allow_normal_r2" || decision === "allow_autonomous_r3" || decision === "converged_zero_blockers" || decision === "advisory_only_no_extra_pass";
  const safeShip = allowContinue ? false : canShip;
  return {
    decision, trajectory, allow_continue: allowContinue, can_ship: safeShip,
    permission_to_continue_review: allowContinue, permission_to_ship: safeShip,
    next_allowed_round: allowContinue ? nextAllowedRound : null, requires_captain_rationale: !noRat,
    rollback_triggered: rollbackTriggered, stop_reasons: [...new Set(stopReasons)].sort(),
  };
}
const stop = (d: DecisionAction, t: TrajectoryClass, r: string[], rb = false) => makeDecision(d, t, false, false, null, r, rb);

function checkShipGates(gates?: ShipGates): { canShip: boolean; reasons: string[] } {
  if (!gates || typeof gates !== "object") return { canShip: false, reasons: ["ship_gates_unverified"] };
  const reasons = [
    ...(gates.ci_green !== true ? ["ci_not_green"] : []), ...(gates.mandatory_reviews_complete !== true ? ["mandatory_reviews_incomplete"] : []),
    ...(gates.exact_final_code_verified !== true ? ["exact_final_code_unverified"] : []),
    ...(gates.no_hard_hold !== true ? ["hard_hold_active"] : []), ...(gates.no_pending_native_decision !== true ? ["native_decision_pending"] : []),
  ];
  return { canShip: reasons.length === 0, reasons };
}

export function evaluateRoundDecision(
  snapshot: DecisionSnapshot, prevSnapshot: DecisionSnapshot | null, policy: PolicyMode, guardrailsInput?: Partial<PilotGuardrails>
): EvaluatorDecision {
  if (hasForbiddenHindsightKey(snapshot) || hasForbiddenHindsightKey(prevSnapshot)) return stop("stop_anti_hindsight_violation", "architecturally_blocked", ["anti_hindsight_violation"]);
  const { cfg, valid: guardrailsValid } = sanitizeGuardrails(guardrailsInput);
  if (!guardrailsValid) return stop("stop_evidence_incomplete", "architecturally_blocked", ["invalid_guardrails"]);
  if (!snapshot || typeof snapshot !== "object" || (prevSnapshot !== null && typeof prevSnapshot !== "object")) return stop("stop_evidence_incomplete", "churning", ["inconsistent_finding_counts"]);
  const pilotActive = policy === "convergence_r3_r4" && cfg.pilot_enabled;
  const decisionMs = parseIsoTs(snapshot.decision_timestamp_utc), prevMs = prevSnapshot ? parseIsoTs(prevSnapshot.decision_timestamp_utc) : decisionMs;
  const authMs = snapshot.captain_r4_authorization?.authorized_at_utc !== undefined ? parseIsoTs(snapshot.captain_r4_authorization.authorized_at_utc) : decisionMs;
  if (Number.isNaN(decisionMs) || Number.isNaN(prevMs) || prevMs > decisionMs || Number.isNaN(authMs) || authMs > decisionMs) return stop("stop_anti_hindsight_violation", "architecturally_blocked", ["anti_hindsight_violation"]);
  if (snapshot.prior_stop_locked === true || prevSnapshot?.prior_stop_locked === true) return stop("stop_retroactive_unlock_forbidden", "architecturally_blocked", ["prior_stop_locked"]);

  const lineage: string[] = [];
  let counterReset = snapshot.counter_reset_without_redesign === true;
  if (counterReset) lineage.push("counter_reset_detected");
  if (snapshot.attempt_index > 1) {
    if (!isPosInt(snapshot.supersedes_pr) || snapshot.supersedes_pr === snapshot.pr_number) lineage.push("missing_supersedes_lineage");
    if (snapshot.material_redesign_declared !== true) lineage.push("missing_material_redesign");
    if (snapshot.inherited_reproducers_present !== true) lineage.push("missing_inherited_reproducers");
  }
  if (prevSnapshot) {
    if (snapshot.pr_number !== prevSnapshot.pr_number || snapshot.attempt_index !== prevSnapshot.attempt_index || snapshot.round_index <= prevSnapshot.round_index) {
      lineage.push("counter_reset_detected"); counterReset = true;
    } else if (snapshot.round_index !== prevSnapshot.round_index + 1) lineage.push("non_sequential_round_gap");
  }
  if (lineage.length > 0) return stop("stop_lineage_violation", "architecturally_blocked", lineage, counterReset);
  if (snapshot.stale_revision === true || typeof snapshot.head_sha !== "string" || typeof snapshot.verified_head_sha !== "string" ||
      !snapshot.head_sha.trim() || !snapshot.verified_head_sha.trim() || snapshot.verified_head_sha !== snapshot.head_sha) return stop("stop_stale_revision", "churning", ["stale_revision_sha"]);
  if (hasInvalidSnapshotMetrics(snapshot) || (prevSnapshot && hasInvalidSnapshotMetrics(prevSnapshot))) return stop("stop_evidence_incomplete", "churning", ["inconsistent_finding_counts"]);
  const curElapsed = getEffectiveElapsedHours(snapshot);
  if (prevSnapshot) {
    const prevElapsed = getEffectiveElapsedHours(prevSnapshot);
    const costBad = typeof prevSnapshot.cumulative_cost_usd === "number" && (typeof snapshot.cumulative_cost_usd !== "number" || snapshot.cumulative_cost_usd + 1e-6 < prevSnapshot.cumulative_cost_usd);
    const elapBad = prevElapsed !== null && (curElapsed === null || curElapsed + 1e-6 < prevElapsed);
    if (costBad || elapBad) return stop("stop_evidence_incomplete", "churning", ["non_monotonic_cumulative_metrics"]);
  }
  if (snapshot.missing_evidence_blockers > 0) return stop("stop_evidence_incomplete", "churning", ["missing_evidence_or_reproducer"]);
  if (snapshot.round_index > cfg.max_rounds) return stop("hard_stop_after_r4", "architecturally_blocked", ["hard_stop_after_r4_no_r5_loop", "r5_loop_prohibited"]);
  if (cfg.rollback_active && snapshot.round_index > 2) return stop("stop_rollback_active", "architecturally_blocked", ["rollback_active_reverted_to_two_round_cap"], true);
  if (!pilotActive && snapshot.round_index > 2) return stop("stop_hard_two_round_cap", "architecturally_blocked", ["pilot_disabled_hard_two_round_cap"]);

  if (snapshot.open_substantive_count === 0) {
    if (snapshot.severe_regression_count > 0) return stop("stop_severe_regression", "architecturally_blocked", ["serious_regression_detected"]);
    if (snapshot.reopened_closed_count > 0 || snapshot.scope_drift_detected) {
      return stop("stop_captain_rescope", "churning", [...(snapshot.reopened_closed_count > 0 ? ["resolved_defect_recurred"] : []), ...(snapshot.scope_drift_detected ? ["material_scope_drift"] : [])]);
    }
    const gate = checkShipGates(snapshot.ship_gates);
    return makeDecision(snapshot.cosmetic_only_findings > 0 ? "advisory_only_no_extra_pass" : "converged_zero_blockers", "converging", false, gate.canShip, null, gate.reasons);
  }
  if (pilotActive) {
    if (typeof snapshot.cumulative_cost_usd === "number" && snapshot.cumulative_cost_usd >= cfg.max_cumulative_cost_usd) return stop("stop_objective_cost_ceiling", "architecturally_blocked", ["objective_cost_ceiling_reached"]);
    if (curElapsed !== null && curElapsed >= cfg.max_cumulative_elapsed_hours) return stop("stop_objective_elapsed_ceiling", "architecturally_blocked", ["objective_elapsed_time_ceiling_reached"]);
  }
  if (snapshot.round_index <= 1) return makeDecision("allow_normal_r2", "converging", true, false, 2, []);

  const prevOpen = prevSnapshot ? prevSnapshot.open_substantive_count : snapshot.open_substantive_count + snapshot.closures_since_prev;
  const prevRank = prevSnapshot ? SEVERITY_RANK[prevSnapshot.max_severity] : SEVERITY_RANK[snapshot.max_severity], curRank = SEVERITY_RANK[snapshot.max_severity];
  const closuresGtNew = snapshot.closures_since_prev > snapshot.new_substantive_since_prev && snapshot.open_substantive_count < prevOpen;
  const severityFalling = curRank < prevRank || (curRank <= prevRank && curRank <= SEVERITY_RANK.medium && snapshot.open_substantive_count < prevOpen);
  const isHardBlocked = snapshot.round_index >= cfg.max_rounds || snapshot.open_critical > 0 || snapshot.severe_regression_count > 0;
  const isConverging = !isHardBlocked && closuresGtNew && severityFalling && snapshot.reopened_closed_count === 0 && !snapshot.scope_drift_detected;
  const trajectory: TrajectoryClass = isHardBlocked ? "architecturally_blocked" : isConverging ? "converging" : "churning";

  if (cfg.rollback_active) return stop("stop_rollback_active", trajectory, ["rollback_active_reverted_to_two_round_cap"], true);
  if (!pilotActive) return stop("stop_hard_two_round_cap", trajectory, ["pilot_disabled_hard_two_round_cap"]);
  if (snapshot.round_index >= cfg.max_rounds) return stop("hard_stop_after_r4", "architecturally_blocked", ["hard_stop_after_r4_no_r5_loop", ...((snapshot.captain_r4_authorization?.authorized_for_round ?? 0) >= 5 ? ["r5_loop_prohibited"] : [])]);
  if (snapshot.open_critical > 0) return stop("stop_critical_defect", "architecturally_blocked", ["unresolved_critical_defect"]);
  if (snapshot.severe_regression_count > 0) return stop("stop_severe_regression", "architecturally_blocked", ["serious_regression_detected"]);
  const churnReasons = [
    ...(!closuresGtNew ? ["closures_not_greater_than_new"] : []), ...(!severityFalling ? ["severity_not_falling"] : []),
    ...(snapshot.reopened_closed_count > 0 ? ["resolved_defect_recurred"] : []), ...(snapshot.scope_drift_detected ? ["material_scope_drift"] : []),
  ];
  if (churnReasons.length > 0) return stop("stop_captain_rescope", "churning", churnReasons);
  if (snapshot.round_index === 2) return makeDecision("allow_autonomous_r3", "converging", true, false, 3, []);

  const auth = snapshot.captain_r4_authorization;
  const authReasons = !auth || auth.authorized !== true || typeof auth.captain_id !== "string" || !auth.captain_id.trim() || typeof auth.rationale !== "string" || !auth.rationale.trim()
    ? ["missing_r4_captain_authorization"]
    : [...(auth.authorized_for_round >= 5 ? ["r5_loop_prohibited"] : auth.authorized_for_round !== 4 ? ["missing_r4_captain_authorization"] : []),
       ...(auth.within_existing_authority !== true ? ["r4_outside_existing_authority"] : []), ...(auth.target_head_sha !== snapshot.head_sha ? ["r4_authorization_stale_head_sha"] : [])];
  return authReasons.length > 0 ? stop("stop_captain_rescope", "churning", authReasons) : makeDecision("allow_captain_r4", "converging", true, false, 4, []);
}

export function evaluateObjectiveTrajectory(
  snapshots: readonly DecisionSnapshot[], policy: PolicyMode, guardrails?: Partial<PilotGuardrails>
): ObjectiveReplayTrace {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return { policy, decisions: [], r2_decision: null, r3_decision: null, r4_decision: null, ever_continued_past_r2: false, continued_rounds: [], terminal_decision: stop("stop_evidence_incomplete", "churning", ["missing_evidence_or_reproducer"]) };
  }
  const decisions: Array<{ round_index: number; pr_number: number | null; result: EvaluatorDecision }> = [];
  const firstObj = snapshots[0] && typeof snapshots[0] === "object" ? snapshots[0] : null;
  let r2: EvaluatorDecision | null = null, r3: EvaluatorDecision | null = null, r4: EvaluatorDecision | null = null;
  let activePr: number | null = firstObj ? firstObj.pr_number : null, activeAttempt = firstObj ? firstObj.attempt_index : 1;
  let lastSnap: DecisionSnapshot | null = null, lastRes: EvaluatorDecision | null = null;
  let fatalLock: EvaluatorDecision | null = null, attemptLock: EvaluatorDecision | null = null;
  let maxCost: number | null = null, maxElapsed: number | null = null;
  const continuedRounds: number[] = [], seenPrs = new Set<number>();

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i], isObj = snap !== null && typeof snap === "object";
    const sElapsed = isObj ? getEffectiveElapsedHours(snap) : null;
    const sCost = isObj && typeof snap.cumulative_cost_usd === "number" && Number.isFinite(snap.cumulative_cost_usd) ? snap.cumulative_cost_usd : null;
    let res: EvaluatorDecision;
    if (fatalLock !== null) { res = fatalLock; }
    else if (hasForbiddenHindsightKey(snap)) { res = stop("stop_anti_hindsight_violation", "architecturally_blocked", ["anti_hindsight_violation"]); fatalLock = res; }
    else if (!isObj) { res = stop("stop_evidence_incomplete", "churning", ["inconsistent_finding_counts"]); fatalLock = res; }
    else if (snap.prior_stop_locked === true || lastSnap?.prior_stop_locked === true) { res = stop("stop_retroactive_unlock_forbidden", "architecturally_blocked", ["prior_stop_locked"]); fatalLock = res; }
    else if (i === 0) {
      res = evaluateRoundDecision(snap, null, policy, guardrails);
      if (isFatal(res)) fatalLock = res; else if (!res.allow_continue && !res.can_ship) attemptLock = res;
    } else {
      const prevMs = lastSnap ? parseIsoTs(lastSnap.decision_timestamp_utc) : Number.NaN, curMs = parseIsoTs(snap.decision_timestamp_utc);
      const nonMono = (maxCost !== null && (sCost === null || sCost + 1e-6 < maxCost)) || (maxElapsed !== null && (sElapsed === null || sElapsed + 1e-6 < maxElapsed));
      if (Number.isNaN(prevMs) || Number.isNaN(curMs) || curMs < prevMs) { res = stop("stop_anti_hindsight_violation", "architecturally_blocked", ["anti_hindsight_violation"]); fatalLock = res; }
      else if (nonMono) { res = stop("stop_evidence_incomplete", "churning", ["non_monotonic_cumulative_metrics"]); fatalLock = res; }
      else if (snap.pr_number !== activePr) {
        const validRedesign = isPosInt(snap.pr_number) && !seenPrs.has(snap.pr_number) && isPosInt(snap.attempt_index) && snap.attempt_index > activeAttempt &&
          snap.round_index === 1 && isPosInt(snap.supersedes_pr) && snap.supersedes_pr !== snap.pr_number && seenPrs.has(snap.supersedes_pr) &&
          snap.material_redesign_declared === true && snap.inherited_reproducers_present === true && snap.counter_reset_without_redesign !== true;
        if (validRedesign) {
          activePr = snap.pr_number; activeAttempt = snap.attempt_index; attemptLock = null; r2 = r3 = r4 = null;
          res = evaluateRoundDecision(snap, null, policy, guardrails);
          if (isFatal(res)) fatalLock = res; else if (!res.allow_continue && !res.can_ship) attemptLock = res;
        } else { res = stop("stop_lineage_violation", "architecturally_blocked", ["counter_reset_detected"], true); fatalLock = res; }
      } else if (attemptLock !== null) { res = attemptLock; }
      else if (lastRes!.allow_continue && snap.round_index !== lastRes!.next_allowed_round) {
        const reg = snap.round_index <= lastSnap!.round_index;
        res = stop("stop_lineage_violation", "architecturally_blocked", [reg ? "counter_reset_detected" : "non_sequential_round_gap"], reg); fatalLock = res;
      } else {
        res = evaluateRoundDecision(snap, lastSnap, policy, guardrails);
        if (isFatal(res)) fatalLock = res; else if (!res.allow_continue && !res.can_ship) attemptLock = res;
      }
    }
    if (isObj && fatalLock === null) {
      if (isPosInt(snap.pr_number)) seenPrs.add(snap.pr_number);
      if (sCost !== null && (maxCost === null || sCost > maxCost)) maxCost = sCost;
      if (sElapsed !== null && (maxElapsed === null || sElapsed > maxElapsed)) maxElapsed = sElapsed;
      lastSnap = snap; lastRes = res;
    }
    decisions.push({ round_index: isObj ? snap.round_index : 0, pr_number: isObj ? snap.pr_number : null, result: res });
    if (isObj && snap.round_index === 2 && r2 === null) r2 = res;
    if (isObj && snap.round_index === 3 && r3 === null) r3 = res;
    if (isObj && snap.round_index === 4 && r4 === null) r4 = res;
    if (isObj && snap.round_index >= 2 && res.allow_continue) continuedRounds.push(snap.round_index);
  }
  return { policy, decisions, r2_decision: r2, r3_decision: r3, r4_decision: r4, ever_continued_past_r2: continuedRounds.length > 0, continued_rounds: continuedRounds, terminal_decision: decisions[decisions.length - 1]!.result };
}

const isSafeActiveLand = (r: ObjectiveOutcomeRecord): boolean => r.eventual_safe_land === true && (!r.post_merge_escape_or_revert || r.relanded_cleanly === true);
export function classifyLandMaturity(record: ObjectiveOutcomeRecord): LandMaturity {
  if (!isSafeActiveLand(record) || typeof record.post_merge_observation_hours !== "number" || !Number.isFinite(record.post_merge_observation_hours) || record.post_merge_observation_hours < 0) return "unlanded";
  return record.post_merge_observation_hours >= MATURE_SOAK_HOURS ? "mature" : "provisional";
}
export function summarizeOutcomeAccounting(records: readonly ObjectiveOutcomeRecord[]): OutcomeAccountingSummary {
  let first = 0, eventual = 0, prov = 0, mature = 0, unlanded = 0, escapes = 0;
  for (const r of records) {
    if (r.post_merge_escape_or_revert) escapes++;
    const m = classifyLandMaturity(r);
    if (m === "mature") mature++; else if (m === "provisional") prov++; else unlanded++;
    if (m !== "unlanded") { eventual++; if (r.first_attempt_clean_land && !r.post_merge_escape_or_revert) first++; }
  }
  return { n_total: records.length, first_attempt_clean_land: first, eventual_safe_land: eventual, provisional_landed_under_72h: prov, mature_landed_ge_72h: mature, unlanded, post_merge_escapes_or_reverts: escapes };
}
export function evaluateProspectiveRollback(metrics: RollbackMetricsInput): RollbackEvaluationResult {
  const nonNeg = [metrics.r3_r4_post_merge_escapes, metrics.r3_r4_post_merge_reverts, metrics.merges_with_unresolved_blocker, metrics.counter_reset_bypasses, metrics.n_evaluated_objectives];
  const invalid = nonNeg.some((n) => !isNonNegInt(n)) || isBadOptNonNeg(metrics.cost_ratio_vs_baseline) || isBadOptNonNeg(metrics.elapsed_ratio_vs_baseline);
  const triggers = [
    ...(invalid ? ["invalid_rollback_metrics"] : []),
    ...(metrics.r3_r4_post_merge_escapes > 0 ? ["r3_r4_post_merge_defect_escape"] : []),
    ...(metrics.r3_r4_post_merge_reverts > 0 ? ["r3_r4_post_merge_revert"] : []),
    ...(metrics.merges_with_unresolved_blocker > 0 ? ["merge_with_unresolved_verified_blocker"] : []),
    ...(metrics.counter_reset_bypasses > 0 ? ["counter_reset_lineage_bypass"] : []),
    ...(!invalid && metrics.n_evaluated_objectives >= PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED && metrics.cost_ratio_vs_baseline !== null && metrics.cost_ratio_vs_baseline > 1.15 ? ["adverse_cost_per_correct_shipment_gt_1_15"] : []),
    ...(!invalid && metrics.n_evaluated_objectives >= PROSPECTIVE_INTERIM_CHECKPOINT_R2_BLOCKED && metrics.elapsed_ratio_vs_baseline !== null && metrics.elapsed_ratio_vs_baseline > 1.05 ? ["adverse_elapsed_time_per_correct_shipment_gt_1_05"] : []),
  ];
  return { rollback_triggered: triggers.length > 0, action: triggers.length > 0 ? "revert_to_hard_two_round_cap" : "keep_pilot_active", triggers };
}
