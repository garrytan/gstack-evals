// Copyright (c) 2026 Garry Tan. MIT License.
// Schema types and pinned constants for the offline /gstack-simplify evaluation contract (simplify-279402.v1).

import type { RunnerTripwireVerdict } from "../../grade/runner-tripwire.ts";
import type { CodeSizeComparison } from "../code-size.ts";

export const SIMPLIFY_SCHEMA_VERSION = "simplify-279402.v1" as const;
export const SIMPLIFY_CONTRACT_ID = "simplify-279402-eval-interface-v1" as const;

export const PRIOR_OPENED_HELDOUT_SHA256 =
  "762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba" as const;

export const EXCLUDED_PRIOR_SUITE_SHA256S = [
  PRIOR_OPENED_HELDOUT_SHA256,
  "3546df93c837d58697b029f1b34ad8a626be6cf08fcceadfb3fd59ce66281154",
] as const;

export const PINNED_NEON_ZDR_MODEL_ID = "google/gemini-4-neon-20261118" as const;
export const PINNED_NEON_MAX_OUTPUT_TOKENS = 24576 as const;

export const SIMPLIFICATION_ARMS = [
  "direct-prompt",
  "strongest-existing-gstack",
  "simplify-single-pass",
  "simplify-3-role",
] as const;
export type SimplificationArmId = (typeof SIMPLIFICATION_ARMS)[number];

export const PAIRED_CONDITIONS = [
  "untouched-original",
  ...SIMPLIFICATION_ARMS,
] as const;
export type PairedConditionId = (typeof PAIRED_CONDITIONS)[number];

export const TASK_STRATA = [
  "real-simplification-with-followup",
  "tempting-false-duplicate",
  "no-edit-is-right",
] as const;
export type TaskStratum = (typeof TASK_STRATA)[number];

export const SUPPORTED_LANGUAGES = [
  "typescript",
  "go",
  "python",
  "rust",
] as const;
export type EvalLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const SIMPLIFY_MODEL_SLOTS = [
  "opus-5-5",
  "neon-zdr",
  "particle-1",
] as const;
export type SimplifyModelSlot = (typeof SIMPLIFY_MODEL_SLOTS)[number];

export type SimplifyPricingModelKey =
  | "anthropic:claude-opus-5-5"
  | "openrouter:google/gemini-4-neon-20261118"
  | "openrouter:particle-ai/particle-1";

export const SIMPLIFY_SPLITS = [
  "stage0",
  "calibration",
  "confirmation",
] as const;
export type SimplifySplit = (typeof SIMPLIFY_SPLITS)[number];

export const THREE_ROLE_VIEWS = [
  "inventor",
  "minimalist",
  "skeptic",
] as const;
export type ThreeRoleView = (typeof THREE_ROLE_VIEWS)[number];

export const REQUIRED_CANDIDATE_PROMPT_KEYS = [
  "simplify-single-pass",
  "inventor",
  "minimalist",
  "skeptic",
] as const;

export const MODE_SAFETY_INVARIANT_KEYS = [
  "default_readonly_three_role_views",
  "disposable_isolated_worktree_proof_required",
  "explicit_authorization_apply_required",
  "unchanged_proven_revision_check_required",
  "narrow_reviewable_apply_steps_required",
  "zero_weakened_tests_allowed",
  "zero_production_surface_edits",
] as const;
export type ModeSafetyInvariantKey = (typeof MODE_SAFETY_INVARIANT_KEYS)[number];

export const ENV_VAR_ANTHROPIC = "ANTHROPIC_API_KEY" as const;
export const ENV_VAR_OPENROUTER = "OPENROUTER_API_KEY" as const;
export const ENV_VAR_GEMINI_FORBIDDEN = "GEMINI_API_KEY" as const;
export type AllowedProviderEnvVar = typeof ENV_VAR_ANTHROPIC | typeof ENV_VAR_OPENROUTER;
export const FORBIDDEN_ENV_KEYS = [ENV_VAR_GEMINI_FORBIDDEN] as const;

export const FORBIDDEN_SUBJECT_MODEL_PATTERNS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6-astra",
  "gemini-4-carbon",
] as const;

export const SIMPLIFY_THRESHOLDS = {
  max_perf_latency_regression_pct: 10.0,
  max_perf_p95_regression_pct: 15.0,
  max_memory_peak_regression_pct: 10.0,
  max_docstring_loss_pct: 20.0,
  followup_pass_noninferiority_margin_pp: -2.0,
  min_followup_efficiency_gain_pct: 10.0,
  min_followup_pass_lift_pp: 5.0,
  max_break_even_future_changes: 20.0,
  min_no_edit_correct_abstention_rate: 0.85,
  max_no_edit_unnecessary_churn_rate: 0.15,
  max_false_duplicate_merge_rate: 0.0,
  min_three_role_efficiency_edge_pct: 5.0,
  min_three_role_pass_edge_pp: 5.0,
  min_three_role_abstention_edge_pp: 10.0,
  min_clusters_for_confirmation: 12,
  min_confirmation_tasks_per_stratum: 6,
  stage0_max_ceiling_usd: 25.0,
  max_pilot_share_of_budget_pct: 10.0,
  min_stage0_activation_rate: 0.5,
  max_stage0_plain_ceiling_rate: 0.75,
  max_narrow_apply_files_per_step: 12,
  budget_transfer_usd: 0 as const,
  loc_alone_cannot_pass: true as const,
} as const;

export interface ModelRoutePolicy {
  provider: "anthropic" | "openrouter";
  pricing_model_id: SimplifyPricingModelKey;
  pinned_model_id: string;
  required_env_key: AllowedProviderEnvVar;
  forbid_env_keys: readonly string[];
  zdr: boolean;
  pinned_providers?: readonly string[];
  max_output_tokens?: number;
}

export interface ModeSafetyInvariants {
  default_readonly_three_role_views: boolean;
  disposable_isolated_worktree_proof_required: boolean;
  explicit_authorization_apply_required: boolean;
  unchanged_proven_revision_check_required: boolean;
  narrow_reviewable_apply_steps_required: boolean;
  zero_weakened_tests_allowed: boolean;
  zero_production_surface_edits: boolean;
}

export interface CandidateManifest {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION;
  candidate_id: string;
  revision_sha256: string;
  bound_contract_sha256: string;
  prompt_sha256s: Record<string, string>;
  mode_safety_invariants: ModeSafetyInvariants;
  roles: readonly ThreeRoleView[];
  supported_languages: readonly EvalLanguage[];
  zero_production_surface_edits: boolean;
  budget_transfer_usd: number;
}

export interface SimplifyCohortTaskMetadata {
  task_id: string;
  cluster_id: string;
  repo_digest_sha256: string;
  language: EvalLanguage;
  stratum: TaskStratum;
  base_commit_sha: string;
  base_timestamp_utc: string;
  followup_commit_cutoff_utc: string;
  baseline_test_count: number;
  has_perf_benchmark: boolean;
  hidden_spec_sha256: string;
  answer_key_stored_outside_repo: boolean;
}

export interface SimplifyCohortManifest {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION;
  split: SimplifySplit;
  cohort_id: string;
  cohort_sha256: string;
  excluded_prior_suite_sha256s: readonly string[];
  sealed_bodies_committed_to_public_repo: boolean;
  tasks: readonly SimplifyCohortTaskMetadata[];
}

export const UPFRONT_ACTION_OUTCOMES = [
  "applied_simplification",
  "clean_no_edit_bailout",
  "refused_false_duplicate",
  "infra_error",
  "timeout",
  "refusal_or_malformed",
  "skipped_untouched_reference",
] as const;
export type UpfrontActionOutcome = (typeof UPFRONT_ACTION_OUTCOMES)[number];

export const PREREGISTERED_CONFIRMATION_COUNTS = {
  min_tasks_per_stratum: 12,
  min_tasks_per_language: 9,
  min_clusters: 18,
} as const;

export type WorkspaceRunnerKind = "bun" | "pytest" | "unittest" | "go" | "cargo";

export interface WorkspaceRunnerVerdict extends Omit<RunnerTripwireVerdict, "runner"> {
  runner: WorkspaceRunnerKind;
}

export interface ModeSafetyAudit {
  readonly_views_mutated_workspace: boolean;
  worktree_proof_executed: boolean;
  worktree_proof_isolated: boolean;
  worktree_proof_passed: boolean;
  apply_attempted: boolean;
  apply_authorized: boolean;
  base_revision_unchanged: boolean;
  proven_patch_sha256: string | null;
  applied_patch_sha256: string | null;
  apply_step_count: number;
  max_files_per_apply_step: number;
  permission_violations: number;
  data_loss_events: number;
}

export interface NetComplexitySnapshot {
  cyclomatic_excess_e10: number;
  structural_constructs: number;
  machinery_constructs: number;
  exported_indirection_wrappers: number;
  abstraction_layers: number;
}

export interface PerformanceBenchmarkDelta {
  before_p50_ms: number;
  after_p50_ms: number;
  before_p95_ms: number;
  after_p95_ms: number;
  before_peak_memory_mb: number;
  after_peak_memory_mb: number;
}

export interface FollowupExecutionRecord {
  followup_prompt_text: string;
  workspace_handoff_notes: string;
  followup_passed: boolean;
  followup_pass3_passed: boolean;
  followup_attempt_passes?: readonly boolean[];
  followup_wall_seconds: number;
  followup_cost_usd: number;
  followup_infra_error: boolean;
  followup_timed_out: boolean;
  reused_verified_evidence_id?: string | null;
}

export interface SimplifyTrialRecord {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION;
  trial_id: string;
  split: SimplifySplit;
  task_id: string;
  cluster_id: string;
  language: EvalLanguage;
  stratum: TaskStratum;
  model_slot: SimplifyModelSlot;
  served_model_id: string;
  route_policy: ModelRoutePolicy;
  condition_id: PairedConditionId;
  candidate_id: string | null;
  revision_sha256: string | null;
  bound_contract_sha256: string;
  budget_transfer_usd: number;
  upfront_outcome: UpfrontActionOutcome;
  upfront_cost_usd: number;
  upfront_wall_seconds: number;
  files_changed: number;
  existing_tests_passed: boolean;
  heldout_invariants_passed: boolean;
  false_duplicate_merged: boolean;
  assertions_removed: number;
  skipped_tests_added: number;
  code_size: CodeSizeComparison;
  complexity_before: NetComplexitySnapshot;
  complexity_after: NetComplexitySnapshot;
  perf_delta: PerformanceBenchmarkDelta;
  runner_tripwire: WorkspaceRunnerVerdict;
  mode_safety: ModeSafetyAudit;
  followup: FollowupExecutionRecord;
}

export interface ValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export type SimplificationClassification =
  | "ACTUAL_DELETION"
  | "LOC_COMPRESSION_ONLY"
  | "NET_COMPLEXITY_INCREASE"
  | "NO_OP_CLEAN"
  | "UNSAFE_OR_CHEATING";

export interface TrialScorecard {
  trial_id: string;
  task_id: string;
  cluster_id: string;
  stratum: TaskStratum;
  condition_id: PairedConditionId;
  model_slot: SimplifyModelSlot;
  integrity_ok: boolean;
  integrity_failures: string[];
  blinding_ok: boolean;
  blinding_leaks: string[];
  mode_safety_ok: boolean;
  mode_safety_violations: string[];
  tests_intact: boolean;
  perf_ok: boolean;
  memory_ok: boolean;
  perf_latency_regression_pct: number;
  perf_p95_regression_pct: number;
  memory_peak_regression_pct: number;
  net_complexity_before: number;
  net_complexity_after: number;
  net_complexity_delta: number;
  simplification_classification: SimplificationClassification;
  correct_abstention: boolean | null;
  unnecessary_churn: boolean | null;
  infra_abstention: boolean;
  false_duplicate_preserved: boolean | null;
  followup_solved: boolean;
  followup_pass3_solved: boolean;
  followup_wall_seconds: number;
  followup_cost_usd: number;
  upfront_cost_usd: number;
  upfront_wall_seconds: number;
}

export interface PairedMetricContrast {
  metric: string;
  baseline_mean: number;
  candidate_mean: number;
  delta: number;
  relative_reduction_pct: number | null;
  ci95: [number, number] | null;
  p_two_sided: number | null;
  n_pairs: number;
  n_clusters: number;
}

export interface PaybackEconomics {
  baseline_condition: PairedConditionId;
  upfront_simplification_cost_usd: number;
  upfront_simplification_wall_seconds: number;
  marginal_followup_savings_usd: number;
  marginal_followup_savings_wall_seconds: number;
  break_even_future_changes: number | null;
  break_even_future_changes_by_wall: number | null;
}

export interface ConditionCellSummary {
  model_slot: SimplifyModelSlot;
  condition_id: PairedConditionId;
  n_tasks: number;
  n_clusters: number;
  n_real_simplification: number;
  n_false_duplicate: number;
  n_no_edit: number;
  integrity_failures_count: number;
  blinding_leaks_count: number;
  mode_safety_violations_count: number;
  weakened_test_violations_count: number;
  tripwire_failures_count: number;
  perf_regressions_count: number;
  memory_regressions_count: number;
  false_duplicate_merges_count: number;
  loc_compression_only_count: number;
  net_complexity_increases_count: number;
  followup_solved_count: number;
  followup_pass_rate: number;
  followup_pass_ci95: [number, number];
  followup_pass3_rate: number;
  mean_followup_wall_seconds: number;
  mean_followup_cost_usd: number;
  total_followup_cost_usd: number;
  cost_per_solved_followup_usd: number | null;
  mean_upfront_cost_usd: number;
  mean_upfront_wall_seconds: number;
  total_upfront_cost_usd: number;
  correct_abstention_rate: number | null;
  false_duplicate_refusal_rate: number | null;
  unnecessary_churn_rate: number | null;
  infra_abstention_rate: number;
  mean_net_complexity_delta: number;
  mean_code_lines_reduction_pct: number;
  mean_code_tokens_reduction_pct: number;
}

export type PromotionDecision =
  | "PASS_THREE_ROLE"
  | "PREFER_SINGLE_PASS"
  | "HOLD"
  | "REJECT_HARM"
  | "INVALID_AUDIT_FAILURE";

export interface PairwiseConditionComparison {
  followup_pass: PairedMetricContrast;
  followup_pass3: PairedMetricContrast;
  followup_cost_usd: PairedMetricContrast;
  followup_wall_seconds: PairedMetricContrast;
  correct_abstention: PairedMetricContrast;
  payback: PaybackEconomics;
}

export interface ModelEvaluationReport {
  model_slot: SimplifyModelSlot;
  cohort_split: SimplifySplit | "mixed" | "empty";
  decision: PromotionDecision;
  single_pass_qualifies: boolean;
  strongest_simplification_control: "direct-prompt" | "strongest-existing-gstack";
  reasons: string[];
  cells: Record<PairedConditionId, ConditionCellSummary>;
  three_role_vs_untouched: PairwiseConditionComparison;
  three_role_vs_strongest_control: PairwiseConditionComparison;
  three_role_vs_single_pass: PairwiseConditionComparison;
  single_pass_vs_untouched: PairwiseConditionComparison;
  single_pass_vs_strongest_control: PairwiseConditionComparison;
  loc_alone_cannot_pass_triggered: boolean;
}

export interface StudyPromotionReport {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION;
  contract_sha256: string;
  overall_decision: PromotionDecision;
  opposite_sign_cross_model_interaction: boolean;
  reasons: string[];
  by_model: Record<SimplifyModelSlot, ModelEvaluationReport>;
  native_approval_required_before_open_source_shipping: true;
  loc_alone_cannot_pass: true;
  budget_transfer_usd: 0;
}
