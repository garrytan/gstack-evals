// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned repo-agnostic types for frozen 30-day historical CI replay evaluation (fastci-replay.v1).

export const FASTCI_SCHEMA_VERSION = "fastci-replay.v1" as const;

export const REPLAY_STRATA = [
  "held_out_real_failure",
  "revert_or_post_merge_regression",
  "clean_control",
  "flake",
] as const;
export type ReplayStratum = (typeof REPLAY_STRATA)[number];

export const REPLAY_OUTCOMES = [
  "real_failure",
  "post_merge_regression",
  "clean_pass",
  "rerun_pass_flake",
  "infra_flake",
] as const;
export type ReplayOutcome = (typeof REPLAY_OUTCOMES)[number];

export const EXECUTION_PATHS = [
  "full_suite",
  "docs_only",
  "tree_reuse",
  "partial_failure",
] as const;
export type ExecutionPath = (typeof EXECUTION_PATHS)[number];

export const PRE_MERGE_CI_STATUSES = [
  "caught",
  "missed",
  "lagged",
  "clean",
  "not_applicable",
] as const;
export type PreMergeCiStatus = (typeof PRE_MERGE_CI_STATUSES)[number];

export const REQUIRED_CACHE_KEY_FIELDS = [
  "inputs_digest",
  "base_commit_or_tree",
  "toolchain_version",
  "env_fingerprint",
] as const;
export type RequiredCacheKeyField = (typeof REQUIRED_CACHE_KEY_FIELDS)[number];

export const FAIL_CLOSED_REASON_CODES = [
  "INVALID_DATASET",
  "INVALID_POLICY",
  "MISSED_REAL_FAILURE",
  "ISOLATION_SENTINEL_BYPASSED",
  "REQUIRED_CHECK_DROPPED",
  "CACHE_KEY_INCOMPLETE",
  "CACHE_FAIL_OPEN",
  "FLAKE_CONFLATED_WITH_REAL_FAILURE",
  "MEASUREMENT_BADGE_ONLY_INVALID",
  "SHADOW_TIER_REAL_MISS",
] as const;
export type FailClosedReasonCode = (typeof FAIL_CLOSED_REASON_CODES)[number];

export interface ReplayTargets {
  first_actionable_failure_target_s: number;
  fast_feedback_target_s: number;
  ordinary_merge_ready_p50_target_s: number;
  ordinary_merge_ready_p95_target_s: number;
  missed_real_failures_max: number;
  bypassed_isolation_sentinels_max: number;
}

export const DEFAULT_REPLAY_TARGETS: ReplayTargets = {
  first_actionable_failure_target_s: 30,
  fast_feedback_target_s: 90,
  ordinary_merge_ready_p50_target_s: 180,
  ordinary_merge_ready_p95_target_s: 480,
  missed_real_failures_max: 0,
  bypassed_isolation_sentinels_max: 0,
};

export interface ReplayCostModel {
  linux_per_min_usd: number;
  macos_per_min_usd: number;
  windows_per_min_usd: number;
  public_repo_billable_usd: number;
  note?: string;
}

export interface ReplayDiffProfile {
  changed_files_count: number;
  additions: number;
  deletions: number;
  size_bucket: "xs" | "s" | "m" | "l" | "xl";
  areas: string[];
  changed_files: string[];
}

export interface ReplayGroundTruth {
  outcome: ReplayOutcome;
  is_real_failure: boolean;
  is_isolation_sentinel: boolean;
  sentinel_id: string | null;
  failed_jobs: string[];
  failed_steps: string[];
  failure_category: string;
  same_sha_later_passed: boolean;
  subsequent_fix_changed_code: boolean;
  pre_merge_ci_status: PreMergeCiStatus;
  evidence_note: string;
}

export interface ReplayRequiredCheck {
  context: string;
  conclusion: string | null;
  started_at_utc: string | null;
  completed_at_utc: string | null;
  wall_seconds: number | null;
  queued_seconds: number | null;
}

export interface ReplayRunnerMinutesByOs {
  linux: number;
  macos: number;
  windows: number;
}

export interface ReplayTiming {
  queued_seconds: number;
  setup_seconds_p50: number | null;
  setup_seconds_max: number | null;
  shard_count: number;
  shard_wall_seconds: number[];
  shard_test_seconds: number[];
  shard_max_seconds: number | null;
  shard_p50_seconds: number | null;
  shard_imbalance_ratio: number | null;
  aggregation_wait_seconds: number | null;
  aggregation_run_seconds: number | null;
  critical_path_run_seconds: number;
  critical_path_wall_seconds: number;
  workflow_wall_seconds: number;
  revision_to_merge_eligible_seconds: number | null;
  first_actionable_failure_seconds: number | null;
  runner_minutes_total: number;
  runner_minutes_by_os: ReplayRunnerMinutesByOs;
  equivalent_list_cost_usd: number;
  required_check_coverage_ratio: number;
}

export interface ReplayJobTiming {
  name: string;
  role: string;
  os: "linux" | "macos" | "windows";
  conclusion: string | null;
  queued_s: number | null;
  setup_s: number | null;
  test_run_s: number | null;
  duration_s: number | null;
  failed_steps: string[];
  is_sentinel_job: boolean;
  retry_attempt: number;
}

export interface ReplayRunRecord {
  record_id: string;
  stratum: ReplayStratum;
  repo: string;
  pr_number: number | null;
  head_sha: string;
  base_sha: string | null;
  head_branch: string | null;
  run_id: number;
  workflow_name: string;
  event: "pull_request" | "push" | "workflow_dispatch" | "merge_group";
  created_at_utc: string;
  run_attempt: number;
  is_ordinary_code_pr: boolean;
  execution_path: ExecutionPath;
  diff_profile: ReplayDiffProfile;
  ground_truth: ReplayGroundTruth;
  required_checks: ReplayRequiredCheck[];
  timing: ReplayTiming;
  jobs: ReplayJobTiming[];
}

export interface ReplayProvenance {
  collection_method: string;
  primary_workflow: string;
  primary_workflow_id?: number | null;
  primary_required_check?: string | null;
  required_status_checks: string[];
  ruleset_id?: number | null;
  anchor_commit_sha?: string | null;
  anchor_pr_number?: number | null;
  anchor_run_id?: number | null;
  exclusions: Record<string, unknown>;
  census_counts: Record<string, unknown>;
}

export interface FrozenReplayDataset {
  schema_version: typeof FASTCI_SCHEMA_VERSION;
  dataset_id: string;
  repo: string;
  window: {
    start_utc: string;
    end_utc: string;
    days: number;
  };
  frozen_at_utc: string;
  provenance: ReplayProvenance;
  cost_model: ReplayCostModel;
  records: ReplayRunRecord[];
}

export interface FastLanePolicy {
  enabled: boolean;
  intercepted_categories: string[];
  intercepted_job_roles?: string[];
  fast_lane_wall_seconds: number;
  fast_lane_runner_minutes: number;
  fail_fast_cancels_remaining_shards?: boolean;
  skips_full_suite_jobs?: string[];
  catch_record_ids?: string[];
  miss_record_ids?: string[];
}

export interface ShardingPolicy {
  enabled: boolean;
  target_shard_count?: number;
  target_imbalance_ratio?: number;
  setup_reduction_fraction?: number;
  aggregation_wait_cap_seconds?: number;
  queue_scale_with_runner_minutes?: boolean;
  queue_reduction_fraction?: number;
}

export interface ArtifactCacheKeyComponents {
  inputs_digest: boolean;
  base_commit_or_tree: boolean;
  toolchain_version: boolean;
  env_fingerprint: boolean;
}

export interface ArtifactCachePolicy {
  enabled: boolean;
  key_components: ArtifactCacheKeyComponents;
  fail_closed_on_uncertainty: boolean;
  hit_rate_on_clean_controls?: number;
  setup_hit_savings_fraction?: number;
  test_hit_savings_fraction?: number;
  bypass_isolation_sentinels_on_hit?: boolean;
}

export interface ShadowTierDecision {
  action: "run" | "skip";
  skipped_jobs?: string[];
  reason?: string;
}

export interface ShadowTierPolicy {
  enabled: boolean;
  mode: "shadow_only" | "enforce";
  tier_name: string;
  decisions: Record<string, ShadowTierDecision>;
  default_action: "run" | "skip";
  skipped_job_wall_savings_fraction?: number;
  skipped_job_runner_min_savings_fraction?: number;
}

export interface OptimizationCandidatePolicy {
  policy_id: string;
  description: string;
  measurement_mode: "revision_to_merge_eligible" | "single_badge_only";
  treat_flakes_as_real_failures?: boolean;
  required_checks_enforced: string[];
  enforce_isolation_sentinels: boolean;
  disabled_sentinel_ids?: string[];
  fast_lane?: FastLanePolicy;
  sharding?: ShardingPolicy;
  artifact_cache?: ArtifactCachePolicy;
  shadow_tier?: ShadowTierPolicy;
}

export interface FailClosedIssue {
  code: FailClosedReasonCode;
  message: string;
  record_ids?: string[];
}

export interface ValidationResult {
  ok: boolean;
  issues: FailClosedIssue[];
}

export interface ReplayGates {
  zero_missed_real_failures: boolean;
  zero_bypassed_isolation_sentinels: boolean;
  required_checks_intact: boolean;
  cache_safety_ok: boolean;
  flake_separation_ok: boolean;
  merge_ready_measurement_ok: boolean;
  shadow_tier_safe: boolean;
}

export interface PrimaryMetricSummary {
  ordinary_code_pr_count: number;
  baseline_p50_s: number | null;
  candidate_p50_s: number | null;
  delta_p50_s: number | null;
  delta_p50_pct: number | null;
  meets_p50_target: boolean | null;
  baseline_p95_s: number | null;
  candidate_p95_s: number | null;
  delta_p95_s: number | null;
  delta_p95_pct: number | null;
  meets_p95_target: boolean | null;
}

export interface CriticalPathWallSummary {
  baseline_p50_s: number | null;
  candidate_p50_s: number | null;
  delta_p50_s: number | null;
  baseline_p95_s: number | null;
  candidate_p95_s: number | null;
  delta_p95_s: number | null;
  baseline_queued_p50_s: number | null;
  candidate_queued_p50_s: number | null;
  baseline_queued_p95_s: number | null;
  candidate_queued_p95_s: number | null;
  baseline_active_run_p50_s: number | null;
  candidate_active_run_p50_s: number | null;
  baseline_active_run_p95_s: number | null;
  candidate_active_run_p95_s: number | null;
}

export interface RunnerMinutesCapacitySummary {
  baseline_p50_min: number | null;
  candidate_p50_min: number | null;
  delta_p50_min: number | null;
  delta_p50_pct: number | null;
  baseline_p95_min: number | null;
  candidate_p95_min: number | null;
  baseline_sum_min: number;
  candidate_sum_min: number;
  delta_sum_min: number;
  delta_sum_pct: number | null;
  baseline_equiv_list_cost_usd_sum: number;
  candidate_equiv_list_cost_usd_sum: number;
  delta_equiv_list_cost_usd_sum: number;
  public_repo_billed_usd: number;
}

export interface DetectionAndCoverageSummary {
  required_checks_expected: number;
  required_checks_enforced: number;
  required_checks_dropped: string[];
  mean_required_check_coverage: number | null;
  real_failures_total: number;
  real_failures_caught: number;
  real_failures_missed: number;
  missed_real_failure_ids: string[];
  isolation_sentinels_total: number;
  isolation_sentinels_caught: number;
  isolation_sentinels_bypassed: number;
  bypassed_sentinel_record_ids: string[];
  incremental_detections: number;
  faster_failure_detections: number;
  flakes_total: number;
  rerun_pass_flakes: number;
  infra_flakes: number;
}

export interface FailureLatencySummary {
  held_out_real_failures_n: number;
  baseline_first_failure_p50_s: number | null;
  candidate_first_failure_p50_s: number | null;
  delta_first_failure_p50_s: number | null;
  meets_30s_first_failure_p50_target: boolean | null;
  baseline_first_failure_p95_s: number | null;
  candidate_first_failure_p95_s: number | null;
  delta_first_failure_p95_s: number | null;
  meets_90s_feedback_p95_target: boolean | null;
  baseline_pct_within_30s: number | null;
  candidate_pct_within_30s: number | null;
  baseline_pct_within_90s: number | null;
  candidate_pct_within_90s: number | null;
}

export interface ShadowTierReport {
  enabled: boolean;
  mode: "shadow_only" | "enforce";
  tier_name: string;
  total_evaluated: number;
  would_skip_total: number;
  would_skip_clean_controls: number;
  would_skip_flakes: number;
  would_skip_real_failures: number;
  would_skip_isolation_sentinels: number;
  missed_real_failure_ids: string[];
  real_failure_miss_rate: number | null;
  projected_runner_minutes_saved_sum: number;
  projected_wall_p50_saved_s: number | null;
  safe_to_enforce: boolean;
}

export interface PerRecordReplayOutcome {
  record_id: string;
  stratum: ReplayStratum;
  is_real_failure: boolean;
  is_isolation_sentinel: boolean;
  caught: boolean;
  missed_real_failure: boolean;
  bypassed_isolation_sentinel: boolean;
  incremental_detection: boolean;
  baseline_revision_to_merge_s: number | null;
  candidate_revision_to_merge_s: number | null;
  baseline_critical_path_wall_s: number;
  candidate_critical_path_wall_s: number;
  baseline_queued_s: number;
  candidate_queued_s: number;
  baseline_active_run_s: number;
  candidate_active_run_s: number;
  baseline_first_failure_s: number | null;
  candidate_first_failure_s: number | null;
  baseline_runner_minutes: number;
  candidate_runner_minutes: number;
}

export interface FastciReplayReport {
  schema_version: typeof FASTCI_SCHEMA_VERSION;
  dataset_id: string;
  dataset_digest_sha256: string;
  repo: string;
  policy_id: string;
  targets: ReplayTargets;
  verdict: "PASS" | "FAIL";
  fail_closed_reasons: FailClosedIssue[];
  gates: ReplayGates;
  primary_metric_revision_to_merge_eligible: PrimaryMetricSummary;
  three_separate_quantities: {
    critical_path_wall_including_queueing: CriticalPathWallSummary;
    total_runner_minutes_including_retries_and_parallel: RunnerMinutesCapacitySummary;
    required_check_coverage_and_failure_detection: DetectionAndCoverageSummary;
  };
  failure_latency: FailureLatencySummary;
  shadow_tier_report: ShadowTierReport | null;
  per_record: PerRecordReplayOutcome[];
}

export interface FastciSelftestCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

export interface FastciSelftestReport {
  ok: boolean;
  passed: number;
  failed: number;
  checks: FastciSelftestCheck[];
}
