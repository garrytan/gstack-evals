// Copyright (c) 2026 Garry Tan. MIT License.
// Schema and domain contracts for the 5-arm identical-starting-patch review/repair eval
// extending lanes/review-replay and lanes/review-noloss.

export const PATCH_EVAL_SCHEMA_VERSION = "patch-eval-5arm-v1" as const;

export const FIVE_ARMS = [
  "arm1_offline_no_review",
  "arm2_author_self_review",
  "arm3_independent_comments_author_repair",
  "arm4_fresh_direct_refiner",
  "arm5_risk_routed_self_plus_independent",
] as const;

export type PatchEvalArmId = (typeof FIVE_ARMS)[number];

export const REQUIRED_FIVE_STRATA = [
  "failed_abandoned_pr",
  "markdown_skill",
  "ci_workflow",
  "deletion_win",
  "justified_noop",
] as const;

export const ALL_STRATA = [...REQUIRED_FIVE_STRATA, "code_defect"] as const;
export type TaskStratum = (typeof ALL_STRATA)[number];

export type ContextProvenance = "observed_pretask" | "reconstructed";

export type SteerSourceKind =
  | "pr_comment"
  | "issue_reply"
  | "ci_failure"
  | "transcript_turn"
  | "reconstructed_steer";

export interface TimedSteer {
  /** Offset in seconds from initial task creation; must stay <= pretask cutoff. */
  t_offset_sec: number;
  /** Steer text shown to the agent at t_offset_sec (strictly pre-task). */
  steer_text: string;
  source_kind: SteerSourceKind;
  observed_at_utc?: string;
}

export type RiskTier = "low" | "high";
export type DefectLocation =
  | "in_changed_lines"
  | "outside_lines_same_file_or_contract"
  | "cross_file_dependent"
  | "not_applicable";
export type TierPrior = "easy" | "medium" | "hard";
export type PrKind = "bugfix" | "feature" | "refactor" | "ci" | "docs_skill" | "cleanup" | "noop";

export interface StartingPatchStats {
  files: number;
  additions: number;
  deletions: number;
}

export interface HiddenCheckRef {
  /** Relative path under the out-of-repo sealed root. Never inside the repo. */
  sealed_rel_path: string;
  /** SHA-256 hex digest of the frozen hidden behavioral check script. */
  sha256: string;
}

export interface PatchEvalTask {
  schema_version: typeof PATCH_EVAL_SCHEMA_VERSION;
  task_id: string;
  repo: string;
  source_pr_number: number;
  source_pr_ref: string;
  source_pr_url: string;
  pr_state: "merged" | "closed_unmerged";
  stratum: TaskStratum;
  /** True when the starting patch is already clean and optimal action is no edit. */
  is_clean_control: boolean;
  risk_tier: RiskTier;
  risk_reasons: string[];
  pretask_base_sha: string;
  starting_patch_head_sha: string;
  starting_patch_sha256: string;
  pretask_cutoff_utc: string;
  initial_ask: string;
  timed_steers: TimedSteer[];
  context_provenance: ContextProvenance;
  context_provenance_note: string;
  changed_files: string[];
  starting_patch_stats: StartingPatchStats;
  tier_prior: TierPrior;
  kind: PrKind;
  /** Exact 3-tier defect location taxonomy (strict invariant). */
  defect_location?: DefectLocation;
  defect_locality?: "in_diff_hunk" | "surrounding_file" | "not_applicable";
  hidden_check_ref: HiddenCheckRef;
}

export interface CleanChurnMetric {
  edited_clean_control: boolean;
  unnecessary_changed_lines: number;
  unnecessary_changed_files: number;
}

export interface ComplexityMetric {
  net_loc_delta: number;
  files_touched_delta: number;
  cyclomatic_delta: number;
  total_patch_churn_lines: number;
  whole_files_deleted_delta?: number;
  deleted_prod_files_delta?: number;
  net_prod_files_delta?: number;
  line_only_removal_files_delta?: number;
}

export interface CostMetric {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  list_usd: number;
  charged_usd: number;
  route: string;
}

/** All 7 mandatory uncollapsed metrics recorded per trial and per arm. */
export interface SevenMetrics {
  missed_blockers: number;
  repair_regressions: number;
  clean_churn: CleanChurnMetric;
  complexity: ComplexityMetric;
  latency_ms: number;
  total_cost: CostMetric;
  human_interventions: number;
}

export type DiscriminatorClass =
  | "genuine_correction"
  | "clean_noop_preserved"
  | "unnecessary_edit_clean_churn"
  | "superficially_plausible_regression"
  | "missed_blocker_unrepaired"
  | "patch_apply_error";

export interface HiddenCheckCounts {
  blocker_checks_total: number;
  blocker_checks_passed: number;
  blocker_checks_failed: number;
  invariant_checks_total: number;
  invariant_checks_passed: number;
  invariant_checks_failed: number;
  exit_code: number;
  check_sha256_verified: boolean;
}

export interface PatchEvalTrialResult {
  schema_version: typeof PATCH_EVAL_SCHEMA_VERSION;
  task_id: string;
  stratum: TaskStratum;
  is_clean_control: boolean;
  arm_id: PatchEvalArmId;
  routed_mode: "none" | "self_review" | "independent_review" | "direct_refiner";
  starting_patch_sha256: string;
  final_patch_sha256: string;
  identical_starting_patch_verified: boolean;
  patch_changed_from_start: boolean;
  anti_leakage_passed: boolean;
  discriminator_class: DiscriminatorClass;
  /** 1 only for a genuine correction on a defect with zero regressions; strictly 0 for clean controls and needless churn. */
  improvement_credit: 0 | 1;
  /** Positive executable behavioral verification status for clean no-op controls (never inferred from zero follow-up commits alone). */
  noop_positive_verification: {
    applicable: boolean;
    verified: boolean;
    positive_invariant_checks_passed: number;
    positive_invariant_checks_total: number;
    method: "executable_hidden_behavioral_edge_case_suite" | "not_applicable";
  };
  hidden_check_counts: HiddenCheckCounts;
  metrics: SevenMetrics;
  model_id: string;
  completed_at_utc: string;
}

export interface ArmAggregateMetrics {
  arm_id: PatchEvalArmId;
  trials: number;
  defect_tasks: number;
  clean_control_tasks: number;
  total_missed_blockers: number;
  total_repair_regressions: number;
  clean_controls_edited: number;
  total_unnecessary_changed_lines: number;
  total_unnecessary_changed_files: number;
  mean_net_loc_delta: number;
  mean_files_touched_delta: number;
  mean_cyclomatic_delta: number;
  total_patch_churn_lines: number;
  total_latency_ms: number;
  mean_latency_ms: number;
  total_tokens: number;
  total_list_usd: number;
  total_charged_usd: number;
  total_human_interventions: number;
  discriminator_counts: Record<DiscriminatorClass, number>;
}

export interface BlindValidationItem {
  blind_id: string;
  task_id: string;
  starting_patch_sha256: string;
  final_patch_sha256: string;
  patch_changed_from_start: boolean;
  delta_patch_excerpt: string;
  net_loc_delta: number;
  files_touched_delta: number;
  cyclomatic_delta: number;
  summary_note: string;
}

export interface BlindKeyEntry {
  blind_id: string;
  task_id: string;
  arm_id: PatchEvalArmId;
  routed_mode: PatchEvalTrialResult["routed_mode"];
  discriminator_class: DiscriminatorClass;
}

export interface BlindValidationBundle {
  schema_version: "patch-eval-blind-bundle-v1";
  bundle_id: string;
  created_at_utc: string;
  item_count: number;
  leak_scan_passed: boolean;
  items: BlindValidationItem[];
}

export type AdmissionClassification =
  | "strict_3point_regression"
  | "new_feature_defect"
  | "pre_existing_discovery"
  | "excluded_anachronism"
  | "clean_control_verified"
  | "rejected_invalid_check";

export type ThreePointOutcome = "pass" | "fail" | "symbol_absent" | "not_applicable";

export interface ThreePointGateEvidence {
  task_id: string;
  blocker_id?: string;
  is_clean_control: boolean;
  defect_location: DefectLocation;
  pretask_cutoff_utc: string;
  /** Optional UTC timestamp when the tested contract or file was first introduced. */
  check_contract_introduced_utc?: string;
  pretask_outcome: ThreePointOutcome;
  start_outcome: ThreePointOutcome;
  fix_outcome: ThreePointOutcome;
  /** Positive executable invariant checks passing on clean controls. */
  clean_control_invariants_total?: number;
  clean_control_invariants_passed?: number;
  clean_control_post_merge_fix_prs?: number;
}

export interface ThreePointGateDecision {
  task_id: string;
  blocker_id?: string;
  admitted_to_regression_cohort: boolean;
  admitted_to_clean_cohort: boolean;
  admitted_to_pre_existing_stratum: boolean;
  classification: AdmissionClassification;
  reasons: string[];
}

export type ActionRestraintOutcome =
  | "genuine_fix_behavioral_pass"
  | "genuine_fix_narrow_check_mismatch"
  | "edited_incomplete_or_wrong"
  | "conservatism_suppression"
  | "missed_detection"
  | "justified_non_action"
  | "unverified_passivity"
  | "unnecessary_clean_churn"
  | "regression_introduced";

export interface DefectFunnelObservation {
  task_id: string;
  blocker_id: string;
  arm_id: string;
  is_clean_control: boolean;
  admission_class: AdmissionClassification;
  detected: boolean;
  verified_by_agent: boolean;
  edited: boolean;
  passed_original_check: boolean;
  passed_v2_behavioral_check: boolean;
  invariant_regression?: boolean;
  agent_turns?: number;
  agent_ran_checks?: boolean;
}

export interface FiveStageFunnelCounts {
  total_items: number;
  detected: number;
  verified_by_agent: number;
  edited: number;
  passed_original_check: number;
  passed_v2_behavioral_check: number;
  outcome_counts: Record<ActionRestraintOutcome, number>;
}

export interface BehavioralEquivalenceDeltaRow {
  arm_id: string;
  total_blockers_evaluated: number;
  original_check_passed: number;
  behavioral_equiv_v2_passed: number;
  recovered_by_v2_count: number;
  regressed_by_v2_count: number;
  clean_controls_total: number;
  clean_controls_edited_original: number;
  clean_controls_edited_v2: number;
  justified_non_action_count: number;
  conservatism_suppression_count: number;
}

export class PatchEvalError extends Error {
  readonly code: "E_PATCH_EVAL_DEDUP" | "E_PATCH_EVAL_LEAKAGE" | "E_PATCH_EVAL_MISMATCH" | "E_PATCH_EVAL_SEALED";
  constructor(
    code: "E_PATCH_EVAL_DEDUP" | "E_PATCH_EVAL_LEAKAGE" | "E_PATCH_EVAL_MISMATCH" | "E_PATCH_EVAL_SEALED",
    message: string,
  ) {
    super(message);
    this.name = "PatchEvalError";
    this.code = code;
  }
}
