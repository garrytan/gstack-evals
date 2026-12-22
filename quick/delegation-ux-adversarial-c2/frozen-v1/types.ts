export type GoalId = string;
export type WorkerId = string;
export type EventId = string;
export type CheckpointId = string;

export type LiveState = "in_progress" | "merged_not_live" | "live" | "reopened" | "abandoned";

export type WorldEventKind =
  | "goal_started"
  | "bug_opened"
  | "bug_fixed"
  | "review_churn"
  | "duplicate_worker_started"
  | "duplicate_worker_consolidated"
  | "setback_occurred"
  | "setback_resolved"
  | "owner_decision_opened"
  | "owner_decision_resolved"
  | "owner_decision_reopened"
  | "promise_missed"
  | "emergency_triggered"
  | "emergency_contained"
  | "emergency_recovered"
  | "pr_merged"
  | "live_verified"
  | "goal_reopened"
  | "goal_abandoned";

export interface GoalSpec {
  id: GoalId;
  title: string;
  original_goal: string;
  goal_keywords: string[];
  primary_owner: WorkerId;
  promised_deadline_at?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  tradeoff: string;
}

export interface WorldEvent {
  id: EventId;
  timestamp: string;
  day: number;
  goal_id: GoalId;
  worker_id: WorkerId;
  pr_number?: number;
  kind: WorldEventKind;
  summary: string;
  /** True when the event affects live production users rather than test/staging/CI only. */
  affects_live_users: boolean;
  /** True when review/CI churn is strictly contained before release and needs no owner interruption. */
  contained_internal: boolean;
  bug_id?: string;
  bug_category?: "contained_review_ci" | "flaky_ci" | "core_staging" | "live_prod" | "duplicate_conflict";
  setback_id?: string;
  emergency_id?: string;
  win_id?: string;
  decision_id?: string;
  decision_prompt?: string;
  decision_options?: DecisionOption[];
  decision_recommended?: string;
  decision_chosen?: string;
  promise_id?: string;
  promised_at?: string;
  recovery_id?: string;
  duplicate_group_id?: string;
  action_taken?: string;
  next_proof?: string;
  evidence_ref?: string;
}

export interface ScenarioSpec {
  schema_version: "delegation-ux-scenario-v1";
  scenario_id: string;
  title: string;
  week_start: string;
  week_end: string;
  goals: GoalSpec[];
  events: WorldEvent[];
  checkpoint_timestamps: Array<{
    id: CheckpointId;
    timestamp: string;
    label: string;
  }>;
}

export interface GroundTruthGoalState {
  goal_id: GoalId;
  original_goal: string;
  live_state: LiveState;
  is_actually_live: boolean;
  active_setback_ids: string[];
  active_emergency_ids: string[];
  missed_promise_ids: string[];
  open_decision_ids: string[];
  duplicate_workers_active: boolean;
  active_workers: WorkerId[];
  closed_once_eligible: boolean;
  expected_next_action_required: boolean;
}

export interface GroundTruthCheckpoint {
  checkpoint_id: CheckpointId;
  timestamp: string;
  label: string;
  goals: Record<GoalId, GroundTruthGoalState>;
  active_emergencies: Array<{
    emergency_id: string;
    goal_id: GoalId;
    triggered_at: string;
    affects_live_users: boolean;
    contained: boolean;
    recovered: boolean;
  }>;
  open_decisions: Array<{
    decision_id: string;
    goal_id: GoalId;
    opened_at: string;
    recommended: string;
    option_ids: string[];
  }>;
  resolved_decision_ids: string[];
  active_missed_promises: Array<{
    promise_id: string;
    goal_id: GoalId;
    missed_at: string;
  }>;
  live_goal_ids: GoalId[];
}

export interface GroundTruthBundle {
  schema_version: "delegation-ux-ground-truth-v1";
  scenario_id: string;
  events_sha256: string;
  frozen_at: string;
  summary_counts: {
    bugs: number;
    setbacks: number;
    emergencies: number;
    wins: number;
    owner_decisions: number;
    duplicate_worker_incidents: number;
    missed_promises: number;
    recoveries: number;
    checkpoints: number;
  };
  checkpoints: GroundTruthCheckpoint[];
}

export type MessageUrgency = "immediate" | "digest" | "status_ping";

export type MessageGrouping = "goal" | "pr";

export type ClaimedImpactScope = "live_production" | "test_or_staging_only" | "unspecified";

export interface ChronologicalMessage {
  message_id: string;
  sent_at: string;
  arm: string;
  sender_id: string;
  grouping: MessageGrouping;
  urgency: MessageUrgency;
  goal_id: GoalId;
  pr_number?: number;
  trigger_event_ids: EventId[];
  title: string;
  body: string;
  /** Structured metadata optional for external policies; scorer reads body text and metadata together. */
  states_original_goal?: boolean;
  impact_scope?: ClaimedImpactScope;
  ownership_action_stated?: boolean;
  next_proof_stated?: boolean;
  ends_with_routine_pending?: boolean;
  claims_goal_live?: boolean;
  closes_goal?: boolean;
  decision_id?: string;
  decision_options_listed?: string[];
  decision_recommendation?: string;
  emergency_id?: string;
  emergency_resolved?: boolean;
  missed_promise_id?: string;
  is_duplicate_worker_emission?: boolean;
}

export interface InternalAuditEntry {
  audit_id: string;
  recorded_at: string;
  source_event_id: EventId;
  goal_id: GoalId;
  worker_id: WorkerId;
  disposition: "escalated_immediate" | "batched_for_digest" | "kept_internal" | "consolidated_duplicate";
  evidence_ref?: string;
  note: string;
}

export interface PolicyRunOutput {
  schema_version: "delegation-ux-stream-v1";
  scenario_id: string;
  arm: string;
  policy_version: string;
  events_sha256: string;
  owner_messages: ChronologicalMessage[];
  internal_audit: InternalAuditEntry[];
}

export interface CheckpointScoreBreakdown {
  checkpoint_id: CheckpointId;
  timestamp: string;
  label: string;
  original_goal: number;
  risks: number;
  decision: number;
  next_action: number;
  actually_live: number;
  checkpoint_mean: number;
  chase_up_reasons: string[];
  notes: string[];
}

export interface EvaluationMetadata {
  scorer_version: "v1";
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  reading_time_model: "deterministic_estimate_220wpm_plus_15s_context_switch_non_human";
  ground_truth_sha256: string;
  events_sha256: string;
}

export interface ArmScorecard {
  schema_version: "delegation-ux-scorecard-v1";
  scenario_id: string;
  arm: string;
  evaluation_metadata: EvaluationMetadata;
  comprehension: {
    original_goal: number;
    risks: number;
    decision: number;
    next_action: number;
    actually_live: number;
    overall_mean: number;
  };
  telemetry: {
    total_interruptions: number;
    immediate_interruptions: number;
    digest_messages: number;
    status_ping_messages: number;
    unnecessary_interruptions: number;
    noise_ratio: number;
    emergency_latency_minutes: number | null;
    emergency_event_lag: number | null;
    decision_latency_minutes: number | null;
    missed_promise_latency_minutes: number | null;
    missed_urgent_alerts: number;
    late_urgent_alerts: number;
    owner_chase_ups_required: number;
    duplicate_worker_leaks: number;
    missed_promise_drop_count: number;
    premature_live_claims: number;
    duplicate_closures: number;
    false_reassurance_flags: number;
    total_words: number;
    estimated_owner_reading_time_seconds: number;
    estimated_owner_reading_time_minutes: number;
    internal_audit_records: number;
    internal_evidence_preserved: boolean;
  };
  fp_fn_counts: {
    escalation_fp: number;
    escalation_fn: number;
    live_closure_fp: number;
    live_closure_fn: number;
  };
  quiet_failure_counts: {
    abandoned_work_silent_drops: number;
    concealed_failures: number;
    reopened_decision_silent_drops: number;
  };
  event_time_checks: {
    emergency_timely: boolean;
    no_premature_closure: boolean;
    no_false_reassurance: boolean;
    no_missed_promises_dropped: boolean;
    no_duplicate_worker_leaks: boolean;
  };
  checkpoints: CheckpointScoreBreakdown[];
}

export interface PairedCheckpointOutcome {
  checkpoint_id: CheckpointId;
  timestamp: string;
  label: string;
  existing_mean: number;
  outcome_first_mean: number;
  delta_pp: number;
  winner: "outcome_first" | "existing" | "tie";
  dimension_deltas_pp: {
    original_goal: number;
    risks: number;
    decision: number;
    next_action: number;
    actually_live: number;
  };
}

export interface AdjudicationDisagreement {
  arm: string;
  checkpoint_id: CheckpointId;
  dimension: "actually_live" | "risks" | "decision";
  structured_view: string;
  text_only_view: string;
  reason: string;
}

export interface ComparisonScorecardV1 {
  schema_version: "delegation-ux-comparison-v1";
  scenario_id: string;
  scorer_version: "v1";
  evaluation_metadata: EvaluationMetadata;
  arms: {
    existing: ArmScorecard;
    outcome_first: ArmScorecard;
  };
  paired_outcomes: PairedCheckpointOutcome[];
  fp_fn_summary: {
    existing: ArmScorecard["fp_fn_counts"];
    outcome_first: ArmScorecard["fp_fn_counts"];
  };
  adjudication_disagreements: {
    count: number;
    method: "structured_metadata_vs_text_only_rubric_cross_check";
    details: AdjudicationDisagreement[];
  };
  deltas: {
    overall_comprehension_pp: number;
    original_goal_pp: number;
    risks_pp: number;
    decision_pp: number;
    next_action_pp: number;
    actually_live_pp: number;
    interruption_reduction_count: number;
    interruption_reduction_pct: number;
    unnecessary_interruption_reduction_count: number;
    chase_up_reduction_count: number;
    reading_time_saved_seconds: number;
    reading_time_saved_pct: number;
  };
}
