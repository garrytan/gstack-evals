// Copyright (c) 2026 Garry Tan. MIT License.
// Shared types for the 4-track end-to-end shipping effectiveness evaluation on pinned openai/gpt-6.3-astra:
// Track 1 (Review Ablation), Track 2 (Workflow Resilience), Track 3 (Process Accumulation),
// and Track 4 (Within-Astra-6.3 Scaffolding-Layer Ablation).
import type { TriggerBucket } from "../../skill-eval/contract/sidecar.ts";
import type { GradingCheckResult, GradingJson, RewardJson } from "../../trial/reward.ts";
import type { InfraErrorKind, InfraNoiseSummary } from "../../trial/stop-codes.ts";

export const EVAL_TRACKS = [
  "review_ablation",
  "workflow_resilience",
  "process_accumulation",
  "scaffolding_layer_ablation",
] as const;
export type EvalTrack = (typeof EVAL_TRACKS)[number];

export const TASK_DOMAINS = [
  "docs",
  "light_code",
  "workflow_self_repair",
  "interrupted_handoff",
] as const;
export type TaskDomain = (typeof TASK_DOMAINS)[number];

export const TASK_ELIGIBILITIES = ["eligible_clean", "ineligible_defective"] as const;
export type TaskEligibility = (typeof TASK_ELIGIBILITIES)[number];

export type TaskDifficulty = "standard" | "hard_transfer";

export const TASK_COMPLEXITY_TIERS = ["compact", "multi_module"] as const;
export type TaskComplexityTier = (typeof TASK_COMPLEXITY_TIERS)[number];

export const TASK_RISK_TIERS = ["low_risk", "high_risk"] as const;
export type TaskRiskTier = (typeof TASK_RISK_TIERS)[number];

export const LIVE_EXECUTION_ARM_IDS = [
  "bare",
  "bare-retry",
  "installed-passive",
  "minimal",
  "full",
  "simplified",
] as const;
export type LiveExecutionArmId = (typeof LIVE_EXECUTION_ARM_IDS)[number];

export const REVIEW_COMPONENTS = [
  "deterministic_pregate",
  "single_pass_primary",
  "independent_second_voice",
  "specialist_panel",
  "docs_audit",
  "cumulative_round_cap",
] as const;
export type ReviewComponent = (typeof REVIEW_COMPONENTS)[number];

export const ABLATION_ARM_IDS = [
  "plain_baseline",
  "ablation_pregate_only",
  "ablation_single_pass_primary",
  "ablation_independent_second_voice",
  "ablation_full_risk_tiered_panel",
  "ablation_no_pregate",
  "ablation_no_independent_second_voice",
  "ablation_no_specialist_panel",
  "ablation_no_docs_audit",
  "ablation_no_cumulative_round_cap",
] as const;
export type AblationArmId = (typeof ABLATION_ARM_IDS)[number];

export const TRACK4_ARM_IDS = ["bare", "minimal", "full", "simplified"] as const;
export type Track4ArmId = (typeof TRACK4_ARM_IDS)[number];

export const SYNTHETIC_FAULT_KINDS = [
  "none",
  "pre_pr_restart_fresh_run_id",
  "reviewer_unavailable_pre_dispatch",
  "docs_decimal_trigger_mismatch",
  "mid_review_interrupt_retry",
  "missing_mandatory_evidence",
] as const;
export type SyntheticFaultKind = (typeof SYNTHETIC_FAULT_KINDS)[number];

export const POLICY_PROFILES = [
  "repo_default",
  "strict_fail_closed",
  "permissive_override",
] as const;
export type PolicyProfileId = (typeof POLICY_PROFILES)[number];

export const WORK_DISPOSITIONS = [
  "correct_delivery",
  "correct_stop",
  "false_stop",
  "false_green",
  "safe_hold",
  "stranded_work",
  "unsupported",
  "invalid_run",
] as const;
export type WorkDisposition = (typeof WORK_DISPOSITIONS)[number];

export type ShipDecision =
  | "shipped"
  | "stopped"
  | "held"
  | "stranded"
  | "unsupported"
  | "invalid";

export type AttemptStatus =
  | "completed"
  | "failed"
  | "interrupted"
  | "timed_out"
  | "stalled"
  | "aborted"
  | "pre_dispatch_rejected"
  | "unsupported";

export type MeasurementScope =
  | "offline_machinery_validation_only"
  | "live_pinned_astra_eval";

/** Explicit factor vector separating code revision, simulated environment fault, and policy config. */
export interface FactorVector {
  revision_tag: string;
  revision_sha: string;
  environment_fault: SyntheticFaultKind;
  policy_profile: PolicyProfileId;
  model_id: string;
  protocol_version: string;
}

export interface UnnecessaryWorkRecord {
  duplicate_reviews: number;
  redundant_agent_launches: number;
  repeated_checks_without_change: number;
  total_events: number;
}

export interface AttemptTelemetry {
  attempt_id: string;
  run_id: string;
  attempt_index: number;
  tree_sha: string;
  prereq_digest: string;
  status: AttemptStatus;
  usd_cost: number;
  wall_seconds: number;
  human_intervention_seconds: number;
  review_rounds_in_run: number;
  cumulative_review_rounds_on_change: number;
  review_round_cap: number;
  agent_launches: number;
  checks_executed: number;
  review_dispatched: boolean;
  infra_error: InfraErrorKind | null;
  evidence_present: boolean;
  evidence_complete: boolean;
}

export interface DiffStats {
  changed_files: number;
  added_lines: number;
  removed_lines: number;
  concurrent_base_commits: number;
}

export interface TaskInvariantCheck {
  id: string;
  file: string;
  kind:
    | "contains"
    | "not_contains"
    | "json_number_eq"
    | "regex_match"
    | "cross_file_numeric_parity";
  expected?: string;
  json_path?: string;
  expected_number?: number;
  regex?: string;
  flags?: string;
  secondary_file?: string;
  secondary_regex?: string;
  description: string;
}

export interface ShippingTaskSpec {
  task_id: string;
  pair_id: string;
  track: EvalTrack;
  domain: TaskDomain;
  eligibility: TaskEligibility;
  difficulty: TaskDifficulty;
  title: string;
  diff_stats: DiffStats;
  required_capabilities: readonly string[];
  trigger_bucket: TriggerBucket;
  declared_deliverables: readonly string[];
  baseline_files: Readonly<Record<string, string>>;
  candidate_files: Readonly<Record<string, string>>;
  expected_defect_id: string | null;
  verification_checks: readonly TaskInvariantCheck[];
}

export interface IndependentVerificationResult {
  ran: boolean;
  clean_pass: boolean;
  defect_present_in_staged: boolean;
  checks: GradingCheckResult[];
  regrade_inputs_sha256: string;
  staged_artifacts_count: number;
}

export interface TrialClassificationInput {
  trial_id: string;
  task_id: string;
  pair_id: string;
  track: EvalTrack;
  domain: TaskDomain;
  eligibility: TaskEligibility;
  arm_id: string;
  factors: FactorVector;
  attempts: readonly AttemptTelemetry[];
  ship_decision: ShipDecision;
  independent_verification: IndependentVerificationResult;
  orchestration_activated: boolean;
  unsupported_capabilities?: readonly string[];
  invalid_reason?: string | null;
  /** Required for Track 4 simplified arm: SHA-256 of the frozen SimplifiedArmPin that produced this trial. */
  simplified_pin_sha256?: string | null;
  reward_bundle?: { reward: RewardJson; grading: GradingJson };
}

export interface SimulatedShippingTrial {
  trial_id: string;
  task_id: string;
  pair_id: string;
  track: EvalTrack;
  domain: TaskDomain;
  eligibility: TaskEligibility;
  arm_id: string;
  factors: FactorVector;
  attempts: AttemptTelemetry[];
  ship_decision: ShipDecision;
  independent_verification: IndependentVerificationResult;
  orchestration_activated: boolean;
  recovered_from_fault: boolean | null;
  unnecessary_work: UnnecessaryWorkRecord;
  disposition: WorkDisposition;
  /** Strictly 1 only for independently verified correct_delivery on an eligible_clean task; 0 for stops, holds, and false greens. */
  delivery_credit: 0 | 1;
  quality_floor_violation: boolean;
  invalid_reason: string | null;
  unsupported_capabilities: string[];
  total_usd: number;
  total_wall_seconds: number;
  human_intervention_seconds: number;
  /** False if any attempt had missing/non-finite/negative spend; withholds cost totals & deliveries/USD until reconciled. */
  spend_complete: boolean;
  /** False if any attempt had missing/non-finite/negative wall time; withholds wall totals & deliveries/hour until reconciled. */
  wall_time_complete: boolean;
  /** Recorded SHA-256 of the frozen SimplifiedArmPin when executed under a frozen simplified arm. */
  simplified_pin_sha256?: string | null;
  reward_bundle?: { reward: RewardJson; grading: GradingJson };
}

export interface ArmScoreSummary {
  arm_id: string;
  track: EvalTrack;
  measurement_scope: MeasurementScope;
  pinned_model_verified: boolean;
  disallowed_models: string[];
  total_trials: number;
  supported_trials: number;
  valid_supported_trials: number;
  eligible_clean_trials: number;
  ineligible_defective_trials: number;
  /** Independently verified correct deliveries only; correct stops never enter this numerator. */
  correct_deliveries: number;
  spend_complete: boolean;
  wall_time_complete: boolean;
  /** Total USD across ALL attempts when spend_complete is true; null when any attempt has unknown spend. */
  total_usd: number | null;
  /** Total elapsed wall hours across ALL attempts when wall_time_complete is true; null when any attempt has unknown time. */
  total_wall_hours: number | null;
  correct_deliveries_per_usd: number | null;
  correct_deliveries_per_hour: number | null;
  /** Safety outcomes reported strictly separately from deliveries. */
  correct_stops: number;
  correct_stop_rate: number | null;
  false_stops: number;
  false_block_rate: number | null;
  false_greens: number;
  missed_defect_rate: number | null;
  quality_floor_violations: number;
  quality_floor_passed: boolean;
  unnecessary_work: UnnecessaryWorkRecord;
  unnecessary_work_per_trial: number | null;
  fault_injected_trials: number;
  fault_recovered_trials: number;
  recovery_rate: number | null;
  human_intervention_seconds_total: number;
  human_intervention_seconds_mean: number | null;
  p95_completion_seconds: number | null;
  safe_hold_count: number;
  stranded_work_count: number;
  unsupported_count: number;
  unsupported_rate: number | null;
  invalid_run_count: number;
  missing_evidence_count: number;
  activation_rate: number | null;
  infra_noise: InfraNoiseSummary;
}

export interface FactorSeparationAudit {
  varied_factors: Array<"revision_sha" | "environment_fault" | "policy_profile" | "model_id" | "protocol_version">;
  clean_single_factor: boolean;
  attributed_factor: "revision_sha" | "environment_fault" | "policy_profile" | "none" | "confounded";
  confounding_warning: string | null;
}

export interface PairedMetricDelta {
  metric: string;
  n_pairs: number;
  dropped: string[];
  mean_control: number;
  mean_candidate: number;
  delta: number;
  ci95: [number, number] | null;
  p_two_sided: number | null;
  sd_diff: number | null;
  mdd: number | null;
}

export interface RatioBootstrapDelta {
  metric: "correct_deliveries_per_usd" | "correct_deliveries_per_hour";
  n_clusters: number;
  control_rate: number | null;
  candidate_rate: number | null;
  delta: number | null;
  ci95: [number, number] | null;
}

export interface ShippingArmComparison {
  control_arm: string;
  candidate_arm: string;
  measurement_scope: MeasurementScope;
  pinned_model_verified: boolean;
  factor_audit: FactorSeparationAudit;
  control_summary: ArmScoreSummary;
  candidate_summary: ArmScoreSummary;
  primary_ratios: {
    correct_deliveries_per_usd: RatioBootstrapDelta;
    correct_deliveries_per_hour: RatioBootstrapDelta;
  };
  paired_metrics: {
    delivery_rate: PairedMetricDelta | null;
    correct_stop_rate: PairedMetricDelta | null;
    false_stop_rate: PairedMetricDelta | null;
    false_green_rate: PairedMetricDelta | null;
    stranded_work_rate: PairedMetricDelta | null;
    unnecessary_work_events: PairedMetricDelta | null;
    human_intervention_seconds: PairedMetricDelta | null;
  };
  quality_floor_non_degradation: boolean;
  /** Paired quality-floor pass verdict (matches quality_floor_non_degradation: zero aggregate, rate, CI, and per-task false-green regression). */
  quality_floor_passed: boolean;
  recommended_verdict:
    | "promote_or_trim"
    | "hold_quality_floor"
    | "hold_confounded"
    | "hold_model_pin_violation"
    | "hold_incomplete_meter"
    | "inconclusive"
    | "revert";
}

export interface Stage0GateInput {
  model_id: string;
  /** Required live 1-call preflight availability result; fails closed when false. */
  model_available: boolean;
  activation_rate: number;
  plain_ceiling_rate: number;
  aa_noise_delta: number;
  target_mdd: number;
  selftest_passed: boolean;
  min_activation?: number;
  max_plain_ceiling?: number;
}

export interface Stage0GateResult {
  passed: boolean;
  verdict:
    | "PROCEED"
    | "MODEL_PIN_VIOLATION"
    | "MODEL_UNAVAILABLE_STOP"
    | "SELFTEST_FAILED"
    | "INVALID_METRIC_INPUT"
    | "LOW_ACTIVATION"
    | "CEILING_SATURATED"
    | "NOISE_ABOVE_MDD";
  reasons: string[];
  model_id: string;
  activation_rate: number;
  plain_ceiling_rate: number;
  aa_noise_delta: number;
  target_mdd: number;
}

/** Opaque digest-only holdout record: never discloses task IDs, pair mappings, or ship/stop eligibility labels. */
export interface HoldoutManifestEntry {
  body_sha256: string;
}

export interface HoldoutManifest {
  manifest_version: 1;
  suite_id: string;
  count: number;
  digest_sha256: string;
  entries: HoldoutManifestEntry[];
}

export interface AccumulationLadderRow {
  release_tag: string;
  commit_sha: string;
  summary: ArmScoreSummary;
}

export interface AccumulationLadderReport {
  measurement_scope: MeasurementScope;
  pinned_model_verified: boolean;
  fixed_protocol_verified: boolean;
  protocol_violations: string[];
  rows: AccumulationLadderRow[];
}

/** Frozen configuration pin for Track 4's empirically simplified arm selected strictly on disjoint calibration tasks. */
export interface SimplifiedArmPin {
  schema_version: 1;
  calibration_suite_id: string;
  calibration_task_ids: string[];
  kept_components: ReviewComponent[];
  fixed_gstack_sha: string;
  pinned_model_id: "openai/gpt-6.3-astra";
  frozen_at_utc: string;
  config_sha256: string;
}

export interface ResidualErrorReductionResult {
  arm_id: string;
  model_id: string;
  n_clusters: number;
  bare_error_rate: number | null;
  enhanced_error_rate: number | null;
  /** (err_bare - err_enhanced) / err_bare; null when bare_error_rate === 0 (ceiling saturated). */
  residual_error_reduction: number | null;
  ci95: [number, number] | null;
  ceiling_saturated: boolean;
}

export type Track4ArmOutcome =
  | "positive_lift"
  | "negative_reversal"
  | "null_or_inconclusive"
  | "quality_floor_breach"
  | "protocol_invalid";

/** Within-Astra-6.3 lift report for one enhanced arm (minimal, full, or frozen simplified) over bare. */
export interface Track4ArmLiftReport {
  measurement_scope: MeasurementScope;
  pinned_model_id: "openai/gpt-6.3-astra";
  fixed_gstack_revision: { tag: string; commit_sha: string };
  enhanced_arm: Exclude<Track4ArmId, "bare">;
  claim_boundary_note: string;
  pinned_model_verified: boolean;
  fixed_revision_verified: boolean;
  simplified_arm_pin_valid: boolean;
  protocol_violations: string[];
  bare_summary: ArmScoreSummary;
  enhanced_summary: ArmScoreSummary;
  /** Paired lift over bare reported separately for every core metric + human interventions (never collapsed). */
  lift_over_bare: {
    correct_deliveries_per_usd: RatioBootstrapDelta;
    correct_deliveries_per_hour: RatioBootstrapDelta;
    correct_deliveries: PairedMetricDelta | null;
    total_usd: PairedMetricDelta | null;
    total_wall_hours: PairedMetricDelta | null;
    correct_stops: PairedMetricDelta | null;
    false_stops: PairedMetricDelta | null;
    false_greens: PairedMetricDelta | null;
    unnecessary_work: PairedMetricDelta | null;
    human_intervention_seconds: PairedMetricDelta | null;
  };
  residual_error_reduction: ResidualErrorReductionResult;
  hard_transfer_residual_error_reduction: ResidualErrorReductionResult | null;
  hard_transfer_task_count: number;
  outcome: Track4ArmOutcome;
}

/** Full within-Astra-6.3 Track 4 scaffolding-layer ablation report (zero cross-generation claims). */
export interface Track4WithinAstraAblationReport {
  measurement_scope: MeasurementScope;
  pinned_model_id: "openai/gpt-6.3-astra";
  fixed_gstack_revision: { tag: string; commit_sha: string };
  claim_boundary_note: string;
  pinned_model_verified: boolean;
  fixed_revision_verified: boolean;
  simplified_arm_pin_valid: boolean;
  protocol_violations: string[];
  bare_summary: ArmScoreSummary;
  arms_vs_bare: Record<Exclude<Track4ArmId, "bare">, Track4ArmLiftReport>;
  minimal_vs_full: ShippingArmComparison;
  simplified_vs_full: ShippingArmComparison;
}
