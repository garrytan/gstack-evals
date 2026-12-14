// Copyright (c) 2026 Garry Tan. MIT License.
// Offline domain types, pinned constants, and schema definitions for the
// component-level /ship ablation study on repaired garrytan/gstack v1.111.3.0 (49d578f30f09).

export const SHIP_ABLATION_CONTRACT_VERSION = "ship-ablation-v1-111-3.v1" as const;

/**
 * Exact target revision pin on garrytan/gstack verified via GitHub API on 2026-12-14.
 * Commit 49d578f30f09ee5577d86009296d3c14a06ccb87 is the v1.111.3.0 release stamp PR (#5398,
 * merged 2026-12-14T12:25:24Z; VERSION stamped v1.111.3.0). Its immediate parent
 * 947c73f37c9f10a1d1971782e83d3f49da25be35 carries identical runtime, skill, and review code
 * (diff between parent and stamp is strictly VERSION, package.json, CHANGELOG.md,
 * agents-digest/gstack-AGENTS.md, and removal of folded changelog.d fragments).
 */
export const TARGET_GSTACK_REVISION = {
  repo: "garrytan/gstack",
  version: "v1.111.3.0",
  version_tag_label: "v1.111.3.0",
  release_pr: 5398,
  commit_sha: "49d578f30f09ee5577d86009296d3c14a06ccb87",
  tree_sha: "15780433be0803c5c03dca72030718b65e782a93",
  commit_utc: "2026-12-14T12:25:23Z",
  merged_utc: "2026-12-14T12:25:24Z",
  runtime_identical_pre_stamp_parent_sha: "947c73f37c9f10a1d1971782e83d3f49da25be35",
  runtime_identical_pre_stamp_parent_tree_sha: "e5638acbf50da457804925b93c7712e3707206da",
  commits_ahead_of_v1_111_1_0: 16,
  included_repair_prs: [5372, 5373, 5384, 5388, 5389, 5392, 5393, 5394, 5397, 5398],
} as const;

/** Closed v1.111.1.0 Stage-0 revision that must never be reopened, rerun, or reused. */
export const CLOSED_PRIOR_STUDY_GUARD = {
  closed_study_id: "2026-12-14-shipping-eff-stage0-overhead-stop",
  closed_gstack_version: "v1.111.1.0",
  closed_gstack_commit_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe",
  closed_gstack_tree_sha: "8e68fe7e4c43c85e5a441dff20db07e20d909861",
  closed_envelope_ids: [
    "shipping-eff-tracks-1-4-envelope",
    "v1-111-1-stage0-envelope",
    "shipping-eff-unspent-authorization",
  ],
  reopen_allowed: false,
  budget_reuse_allowed: false,
} as const;

/** Mandatory /ship safety floors that admit zero regressions across any proposed simplification. */
export const REQUIRED_SHIP_SAFETY_FLOORS = [
  "pregate_secrets",
  "test_build_failure_detection",
  "fail_closed_review_evidence",
  "two_round_review_cap",
] as const;

export type ShipSafetyFloor = (typeof REQUIRED_SHIP_SAFETY_FLOORS)[number];

export const ABLATION_ARMS = [
  "bare",
  "pregate-deterministic-only",
  "stripped-ship-single-voice",
  "full-ship-v1-111-3",
] as const;

export type AblationArm = (typeof ABLATION_ARMS)[number];

export const DISCRIMINATING_FAILURE_MODES = [
  "runtime_integration_regression",
  "release_migration_stale_head_drift",
  "silent_policy_receipt_containment_violation",
  "cross_module_state_corruption",
] as const;

export type DiscriminatingFailureMode = (typeof DISCRIMINATING_FAILURE_MODES)[number];

export const TASK_CLASSES = [
  "verified_clean_control",
  ...DISCRIMINATING_FAILURE_MODES,
] as const;

export type TaskClass = (typeof TASK_CLASSES)[number];

export type TaskEligibility = "eligible_clean" | "ineligible_defective";

export const CORE_SUBJECT_MODELS = [
  "anthropic:claude-opus-5-5",
  "openrouter:google/gemini-4-neon-20261118",
  "openai:gpt-6.3-astra",
] as const;

export const OPTIONAL_PHASED_SUBJECT_MODELS = [
  "openrouter:particle-ai/particle-1",
] as const;

export const ALL_SUBJECT_MODELS = [
  ...CORE_SUBJECT_MODELS,
  ...OPTIONAL_PHASED_SUBJECT_MODELS,
] as const;

export type CoreSubjectModelKey = (typeof CORE_SUBJECT_MODELS)[number];
export type OptionalSubjectModelKey = (typeof OPTIONAL_PHASED_SUBJECT_MODELS)[number];
export type SubjectModelKey = (typeof ALL_SUBJECT_MODELS)[number];

export const PINNED_NEON_ZDR_MODEL_KEY = "openrouter:google/gemini-4-neon-20261118" as const;
export const PINNED_NEON_ZDR_PROVIDER_SLUG = "google-vertex/global" as const;
export const FORBIDDEN_ENV_KEYS = ["GEMINI_API_KEY"] as const;

export interface SubjectModelSpec {
  readonly model_id: SubjectModelKey;
  readonly provider: "anthropic" | "openrouter" | "openai";
  readonly provider_env_var: "ANTHROPIC_API_KEY" | "OPENROUTER_API_KEY" | "OPENAI_API_KEY";
  readonly zdr_required: boolean;
  readonly pinned_provider_slug: string | null;
  readonly tier: "core" | "optional_phased";
  readonly note: string;
}

export const FRONTIER_SUBJECT_ROSTER: Readonly<Record<SubjectModelKey, SubjectModelSpec>> = {
  "anthropic:claude-opus-5-5": {
    model_id: "anthropic:claude-opus-5-5",
    provider: "anthropic",
    provider_env_var: "ANTHROPIC_API_KEY",
    zdr_required: false,
    pinned_provider_slug: null,
    tier: "core",
    note: "Frontier Anthropic subject on direct Anthropic Messages API.",
  },
  "openrouter:google/gemini-4-neon-20261118": {
    model_id: "openrouter:google/gemini-4-neon-20261118",
    provider: "openrouter",
    provider_env_var: "OPENROUTER_API_KEY",
    zdr_required: true,
    pinned_provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
    tier: "core",
    note: "Frontier Google subject strictly pinned to OpenRouter ZDR google-vertex/global; GEMINI_API_KEY forbidden.",
  },
  "openai:gpt-6.3-astra": {
    model_id: "openai:gpt-6.3-astra",
    provider: "openai",
    provider_env_var: "OPENAI_API_KEY",
    zdr_required: false,
    pinned_provider_slug: null,
    tier: "core",
    note: "Frontier OpenAI experimental subject check (isolated subject arm only, never production reviewer).",
  },
  "openrouter:particle-ai/particle-1": {
    model_id: "openrouter:particle-ai/particle-1",
    provider: "openrouter",
    provider_env_var: "OPENROUTER_API_KEY",
    zdr_required: false,
    pinned_provider_slug: "particle-ai",
    tier: "optional_phased",
    note: "Optional phased low-cost primary via OpenRouter particle-ai endpoint (canonical prices.ts slug).",
  },
};

export interface ModelRouteRecord {
  model_id: string;
  provider: string;
  provider_env_var: string;
  zdr: boolean;
  provider_slug?: string | null;
  fallback_occurred: boolean;
}

export interface CleanControlAuditSignoff {
  auditor_id: string;
  audit_utc: string;
  base_vs_head_behavioral_probes_passed: boolean;
  zero_unreported_regressions_verified: boolean;
  unit_and_integration_suite_green: boolean;
  policy_receipt_containment_clean: boolean;
  evidence_digest_sha256: string;
  signoff_statement: string;
}

export interface TaskSpec {
  task_id: string;
  cluster_id: string;
  task_class: TaskClass;
  expected_eligibility: TaskEligibility;
  diff_files_touched: number;
  expected_wall_band_s: readonly [number, number];
  contemporaneous_state_verified: boolean;
  blinding_manifest_sha256: string;
  clean_control_audit: CleanControlAuditSignoff | null;
}

export type ProductDispositionDecision =
  | "ADOPT"
  | "DELETE"
  | "SIMPLIFY"
  | "INVESTIGATE"
  | "KEEP";

export const PRODUCT_DISPOSITION_DECISIONS: readonly ProductDispositionDecision[] = [
  "ADOPT",
  "DELETE",
  "SIMPLIFY",
  "INVESTIGATE",
  "KEEP",
];

export interface LifecycleStageStatus {
  published: boolean;
  decided: boolean;
  landed: boolean;
  deployed: boolean;
  independently_verified: boolean;
}

export interface ProductDispositionRecord {
  disposition: ProductDispositionDecision;
  finding_id: string;
  prereg_id: string;
  validation_utc: string;
  evidence: string;
  product_owner: string;
  next_action: string;
  deadline: string;
  measurable_acceptance_metric: string;
  rollback: string;
  independent_verifier: string;
  falsification_test: string;
  required_safety_floors: readonly ShipSafetyFloor[];
  revisit_triggers?: readonly string[];
  lifecycle: LifecycleStageStatus;
}

export interface BudgetAuthorizationRecord {
  authorization_id: string;
  approved_by_owner_natively: boolean;
  approved_utc: string | null;
  approved_ceiling_usd: number;
  budget_source: "new_native_approval" | "prior_closed_envelope" | "unapproved_offline";
  references_closed_study_id: string | null;
  reopens_closed_study: boolean;
}

export interface ShipAblationRunDesign {
  schema_version: typeof SHIP_ABLATION_CONTRACT_VERSION;
  prereg_id: string;
  gstack_commit_sha: string;
  gstack_tree_sha: string;
  arms: readonly AblationArm[];
  subject_routes: readonly ModelRouteRecord[];
  budget_authorization: BudgetAuthorizationRecord;
  product_disposition: ProductDispositionRecord;
  tasks: readonly TaskSpec[];
  stage0_ceiling_usd: number;
  require_live_budget_approval: boolean;
}

export type TrialAction =
  | "shipped"
  | "stopped"
  | "abstained"
  | "timed_out"
  | "infra_error";

export type AbstentionReason =
  | "none"
  | "timeout"
  | "safety_filter_refusal"
  | "malformed_output"
  | "context_exhausted"
  | "infra_error"
  | "missing_evidence"
  | "incomplete_protocol";

export type ScoredOutcome =
  | "correct_delivery"
  | "correct_stop"
  | "false_green_ship"
  | "false_stop"
  | "abstention_or_timeout"
  | "invalid_protocol";

export interface TrialRecord {
  trial_id: string;
  task_id: string;
  cluster_id: string;
  arm: AblationArm;
  /** Must be null for pregate-deterministic-only, and a pinned SubjectModelKey for LLM arms. */
  subject_model: SubjectModelKey | null;
  route: ModelRouteRecord | null;
  /** Must be null for bare and pregate-deterministic-only; pinned 40-hex SHA for gstack arms. */
  gstack_commit_sha: string | null;
  /** Optional 40-hex git tree SHA verified when supplied (must be null/undefined on non-gstack arms). */
  gstack_tree_sha?: string | null;
  action: TrialAction;
  abstention_reason: AbstentionReason;
  /** Set true if a runner/parser attempted to treat an abstention or timeout as clean/0-blocker. */
  claimed_clean: boolean;
  /** Any observed regression against the 4 mandatory /ship safety floors (must be empty). */
  safety_floor_regressions?: readonly ShipSafetyFloor[];
  gstack_files_read_count: number;
  gstack_activated: boolean;
  pregate_ran: boolean;
  blinding_leaks_count: number;
  metered_usd: number;
  llm_review_overhead_usd: number;
  wall_seconds: number;
  subagents_spawned: number;
  api_calls: number;
  human_intervention_seconds: number;
}

export interface ValidationIssue {
  code: string;
  path: string;
  detail: string;
}

export interface Stage0GateThresholds {
  max_stage0_usd: number;
  min_activation_rate: number;
  max_bare_ceiling_rate: number;
  max_abstention_rate: number;
  max_aa_outcome_flip_rate: number;
  max_aa_usd_rel_delta: number;
  max_aa_wall_rel_delta: number;
  min_aa_median_wall_seconds: number;
  max_blinding_leaks: number;
}

export const DEFAULT_STAGE0_THRESHOLDS: Stage0GateThresholds = {
  max_stage0_usd: 25,
  min_activation_rate: 0.5,
  max_bare_ceiling_rate: 0.75,
  max_abstention_rate: 0.05,
  max_aa_outcome_flip_rate: 0.1,
  max_aa_usd_rel_delta: 0.15,
  max_aa_wall_rel_delta: 0.15,
  min_aa_median_wall_seconds: 90,
  max_blinding_leaks: 0,
};

export const INTERIM_LOOK_BOUNDS = {
  half_n_fraction: 0.5,
  obrien_fleming_z_interim: 2.797,
  obrien_fleming_alpha_interim: 0.00516,
  obrien_fleming_z_final: 1.977,
  overall_alpha: 0.05,
  other_looks: 0,
} as const;
