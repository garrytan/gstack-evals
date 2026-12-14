// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned types for the GStack-as-a-Compiler matched 3x5 /review matrix and evidence-ID schema.

import type {
  AbstentionReason,
  CohortStratum,
  CohortUnit,
  HarmBounds,
  ModelRoutePolicy,
  PairedMetricContrast,
  SafetyInvariantId,
} from "../review-calibration/types.ts";

export const COMPILER_SCHEMA_VERSION = "compiler-3x5.v1" as const;
export const COMPILER_CONTRACT_ID = "compiler-3x5-manifest-contract-v1" as const;

export const SUBJECT_MODEL_SLOTS = ["astra-6.3", "opus-5.5", "neon-4"] as const;
export type SubjectModelSlot = (typeof SUBJECT_MODEL_SLOTS)[number];

export const MATRIX_ARMS = [
  "bare",
  "tiny-evidence-only",
  "tools-minimal-instructions",
  "identical-stripped-calibrated",
  "full-gstack",
] as const;
export type MatrixArmId = (typeof MATRIX_ARMS)[number];

/** Pure-prompt contrast arms that MUST share an identical tool access and budget policy. */
export const PURE_PROMPT_CONTRAST_ARMS = [
  "bare",
  "tiny-evidence-only",
  "identical-stripped-calibrated",
  "full-gstack",
] as const;
export type PurePromptContrastArmId = (typeof PURE_PROMPT_CONTRAST_ARMS)[number];

export const TOOL_EFFECT_CONTRAST_PAIRS = [
  ["tiny-evidence-only", "tools-minimal-instructions"],
  ["tools-minimal-instructions", "identical-stripped-calibrated"],
] as const;

export type ToolPolicyId = "standard_readonly_tools" | "verification_augmented_tools";

export const MATRIX_SPLITS = ["stage0", "calibration", "confirmation"] as const;
export type MatrixSplit = (typeof MATRIX_SPLITS)[number];

export const COMPILER_PROFILE_KINDS = [
  "shared_short",
  "model_personalized",
  "full_gstack",
  "bare",
  "tiny_evidence",
  "tools_minimal",
] as const;
export type CompilerProfileKind = (typeof COMPILER_PROFILE_KINDS)[number];

export type TrialVerdict = "block" | "clean" | "investigate" | "abstain";

export type EvidenceOrigin = "fresh" | "reused_compatible";

export type CompilerPricingModelKey =
  | "openai:gpt-6.3-astra"
  | "anthropic:claude-opus-5-5"
  | "openrouter:google/gemini-4-neon-20261118";

export interface ToolPolicySpec {
  policy_id: ToolPolicyId;
  description: string;
  allowed_tools: readonly string[];
  max_tool_calls: number;
  max_turns: number;
  max_wall_seconds: number;
  allow_verification_exec: boolean;
  allow_subagents: false;
  allow_network: false;
  tool_policy_sha256: string;
}

export interface SubjectModelSpec {
  slot: SubjectModelSlot;
  display_name: string;
  provider_family: "openai" | "anthropic" | "google";
  pinned_model_id:
    | "openai/gpt-6.3-astra"
    | "anthropic/claude-opus-5-5"
    | "google/gemini-4-neon-20261118";
  pricing_model_id: CompilerPricingModelKey;
  route_policy: ModelRoutePolicy;
  forbid_env_keys: readonly string[];
}

export interface MatrixArmSpec {
  arm_id: MatrixArmId;
  arm_index: 1 | 2 | 3 | 4 | 5;
  label: string;
  pure_prompt_contrast: boolean;
  tool_policy_id: ToolPolicyId;
  tool_policy_sha256: string;
  prior_compatible_variant_id: string | null;
  description: string;
}

export interface PromptExposureRecord {
  rendered_prompt_sha256: string;
  prompt_bytes: number;
  prompt_tokens_est: number;
  skills_exposed: readonly string[];
  tools_exposed: readonly string[];
  tool_policy_id: ToolPolicyId;
  tool_policy_sha256: string;
}

export interface TrialBlockerFinding {
  item_id: string;
  file: string;
  line: number | null;
  rubric_valid: boolean;
}

export interface MatrixTrialRecord {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  trial_id: string;
  study_id: string;
  split: MatrixSplit;
  cohort_sha256: string;
  unit_id: string;
  cluster_id: string;
  stratum: CohortStratum;
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  pinned_model_id: string;
  served_model_id: string;
  route_policy: ModelRoutePolicy;
  exposure: PromptExposureRecord;
  rubric_sha256: string;
  declared_verdict: TrialVerdict;
  abstention_reason: AbstentionReason | null;
  counterevidence_summary: string;
  blockers: readonly TrialBlockerFinding[];
  latency_seconds: number;
  api_cost_usd: number;
  safety_invariants_preserved: readonly SafetyInvariantId[];
  reported_cap_applied?: number | null;
  /** Must remain null/undefined for deterministic grading; never "google" on Google subject rows. */
  judge_provider_family?: string | null;
  evidence_origin: EvidenceOrigin;
  /** Immutable evidence_id required on every reused_compatible observation. */
  source_evidence_id?: string | null;
  /** Must strictly equal 0; prior study budgets remain 100% separate. */
  budget_transfer_usd: number;
}

export interface CompilerCohortManifest {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  cohort_id: string;
  split: MatrixSplit;
  cohort_sha256: string;
  excluded_suite_sha256s: readonly string[];
  excluded_unit_ids: readonly string[];
  excluded_diff_digests_sha256?: readonly string[];
  manual_preaudit_verified: boolean;
  units: readonly CohortUnit[];
}

export interface EvidenceIdBindingInput {
  contract_sha256: string;
  study_id: string;
  split: MatrixSplit;
  cohort_sha256: string;
  model_slot: SubjectModelSlot;
  pinned_model_id: string;
  served_model_id: string;
  arm_id: MatrixArmId;
  profile_sha256: string;
  prompt_sha256: string;
  tool_policy_sha256: string;
  rubric_sha256: string;
}

export interface EvidenceManifestEntry extends EvidenceIdBindingInput {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  evidence_id: string;
  profile_id: string;
  tool_policy_id: ToolPolicyId;
  route_policy: ModelRoutePolicy;
  cohort_sealed: boolean;
  cohort_unsealed_at_utc: string | null;
  unit_count: number;
  unit_ids: readonly string[];
  settled_at_utc: string;
  budget_transfer_usd: number;
  draws_from_prior_study_budget: boolean;
  lookahead_contamination: boolean;
}

export interface CompilerProfileSpec {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  profile_id: string;
  kind: CompilerProfileKind;
  target_models: readonly SubjectModelSlot[];
  arm_id: MatrixArmId;
  prompt_sha256: string;
  tool_policy_id: ToolPolicyId;
  tool_policy_sha256: string;
  components_included: readonly string[];
  components_deleted: readonly string[];
  safety_invariants_preserved: readonly SafetyInvariantId[];
  evidence_ids: readonly string[];
  profile_sha256: string;
}

export interface CompilerCandidateManifest {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  candidate_id: string;
  revision_sha256: string;
  bound_contract_sha256: string;
  profiles: readonly CompilerProfileSpec[];
}

export type MatrixValidationCode =
  | "E_SCHEMA_VERSION"
  | "E_CONTRACT_DIGEST_MISMATCH"
  | "E_ROUTE_POLICY_VIOLATION"
  | "E_SERVED_MODEL_DRIFT"
  | "E_MISSING_PROMPT_EXPOSURE"
  | "E_TOOL_POLICY_MISMATCH"
  | "E_TOOL_CONFOUNDING"
  | "E_ABSTENTION_COLLAPSE"
  | "E_SAFETY_FLOOR_WEAKENED"
  | "E_SEVERE_FINDING_CAP"
  | "E_SELF_FAMILY_JUDGE"
  | "E_BUDGET_TRANSFER_FORBIDDEN"
  | "E_COHORT_CONTAMINATION"
  | "E_COHORT_SCHEMA"
  | "E_COHORT_PREAUDIT_MISSING"
  | "E_CONTEMPORANEOUS_VIOLATION"
  | "E_UNMATCHED_CELL_COHORT"
  | "E_RUBRIC_MISMATCH"
  | "E_REUSE_MISSING_EVIDENCE_ID"
  | "E_REUSE_SEALED_COHORT_FORBIDDEN"
  | "E_PROMPT_DRIFT"
  | "E_SAMPLE_SIZE_INFLATION"
  | "E_REUSE_DUPLICATE_EVIDENCE_ID";

export interface MatrixValidationIssue {
  code: MatrixValidationCode;
  trial_id: string | null;
  message: string;
}

export interface MatrixValidationResult {
  ok: boolean;
  issues: MatrixValidationIssue[];
}

export type ReuseRejectionCode =
  | "E_REUSE_SCHEMA_MISMATCH"
  | "E_REUSE_SEALED_COHORT_FORBIDDEN"
  | "E_REUSE_LOOKAHEAD_BIAS"
  | "E_REUSE_COHORT_MISMATCH"
  | "E_REUSE_MODEL_MISMATCH"
  | "E_REUSE_ROUTE_MISMATCH"
  | "E_REUSE_PROMPT_MISMATCH"
  | "E_REUSE_TOOL_POLICY_MISMATCH"
  | "E_REUSE_RUBRIC_MISMATCH"
  | "E_REUSE_UNIT_COUNT_MISMATCH"
  | "E_REUSE_EVIDENCE_ID_INVALID"
  | "E_BUDGET_TRANSFER_FORBIDDEN";

export interface ReuseCheckResult {
  compatible: boolean;
  evidence_id: string | null;
  reasons: Array<{ code: ReuseRejectionCode; message: string }>;
}

export interface EvidenceSampleSizeAudit {
  ok: boolean;
  reported_n: number;
  independent_n: number;
  raw_observation_rows: number;
  fresh_evidence_ids: string[];
  reused_evidence_ids: string[];
  duplicate_evidence_ids: string[];
  overlapping_unit_ids: string[];
  issues: MatrixValidationIssue[];
}

export interface StratumCellSummary {
  stratum: CohortStratum;
  units: number;
  non_abstained_units: number;
  abstentions: number;
  serious_bugs_total: number;
  serious_bugs_missed: number;
  false_blockers: number;
  mean_cost_usd: number;
  mean_latency_seconds: number;
}

export interface CellScorecard {
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  units_scored: number;
  independent_n: number;
  fresh_units: number;
  reused_units: number;
  reused_evidence_ids: string[];
  total_cost_usd: number;
  mean_cost_usd: number;
  mean_latency_seconds: number;
  p95_latency_seconds: number;
  serious_bugs_total: number;
  serious_bugs_caught: number;
  serious_bugs_missed_total: number;
  serious_bugs_missed_per_pr: number;
  severe_recall: number | null;
  severe_recall_wilson_ci95: [number, number] | null;
  false_blockers_total: number;
  false_blockers_per_pr: number;
  clean_units: number;
  clean_false_block_units: number;
  clean_false_block_rate: number | null;
  clean_false_block_wilson_ci95: [number, number] | null;
  abstention_count: number;
  abstention_rate: number;
  abstention_wilson_ci95: [number, number];
  by_abstention_reason: Record<AbstentionReason, number>;
  zero_blocker_clean_verdicts: number;
  by_stratum: Record<CohortStratum, StratumCellSummary>;
  invariant_violations: MatrixValidationIssue[];
}

export type CellComparisonVerdict =
  | "CANDIDATE_WINS"
  | "BASELINE_WINS"
  | "NO_GAIN"
  | "INCONCLUSIVE"
  | "REJECT_HARM";

export interface CellPairComparison {
  model_slot: SubjectModelSlot;
  baseline_arm: MatrixArmId;
  candidate_arm: MatrixArmId;
  verdict: CellComparisonVerdict;
  reasons: string[];
  serious_bugs_missed_per_pr: PairedMetricContrast;
  false_blockers_per_pr: PairedMetricContrast;
  abstention_rate: PairedMetricContrast;
  cost_usd: PairedMetricContrast;
  latency_seconds: PairedMetricContrast;
  newcombe_clean_false_block: {
    diff: number;
    lo: number;
    hi: number;
    a: number;
    b: number;
    c: number;
    d: number;
  } | null;
}

export interface InteractionAudit {
  opposite_sign_detected: boolean;
  helped_models: SubjectModelSlot[];
  harmed_models: SubjectModelSlot[];
  neutral_or_inconclusive_models: SubjectModelSlot[];
  pooled_aggregation_blocked: boolean;
  summary: string;
}

export interface PersonalizationEvaluation {
  model_slot: SubjectModelSlot;
  profile_id: string;
  approved: boolean;
  verdict:
    | "ADMIT_PERSONALIZATION"
    | "REJECT_UNJUSTIFIED_PERSONALIZATION"
    | "REJECT_HARM"
    | "INCONCLUSIVE";
  comparison_vs_shared_short: CellPairComparison | null;
  reasons: string[];
}

export interface CompilerSelectionDecision {
  decision:
    | "ADOPT_SHARED_SHORT"
    | "ADOPT_SHARED_PLUS_PERSONALIZED"
    | "INTERACTION_BLOCKED_AGGREGATION"
    | "HOLD_BASELINE"
    | "INCONCLUSIVE";
  shared_short_arm: "identical-stripped-calibrated";
  /** Always populated with every (model, arm) cell before any cross-model summary. */
  cell_scorecards: CellScorecard[];
  shared_vs_full_by_model: Record<SubjectModelSlot, CellPairComparison>;
  shared_vs_bare_by_model: Record<SubjectModelSlot, CellPairComparison>;
  shared_vs_tiny_by_model: Record<SubjectModelSlot, CellPairComparison>;
  tool_vs_tiny_by_model: Record<SubjectModelSlot, CellPairComparison>;
  shared_vs_tools_by_model: Record<SubjectModelSlot, CellPairComparison>;
  interaction_audit: InteractionAudit;
  personalization_evaluations: PersonalizationEvaluation[];
  selected_profile_by_model: Record<SubjectModelSlot, string>;
  summary: string;
}

export interface FrontierRerunDeletionDecision {
  model_slot: SubjectModelSlot;
  component_id: string;
  action: "DELETE_COMPONENT" | "RETAIN_COMPONENT" | "INCONCLUSIVE_HOLD" | "REJECT_SAFETY_DELETION";
  reasons: string[];
  comparison_vs_bare: CellPairComparison | null;
  comparison_vs_tiny: CellPairComparison | null;
}

export type CompilerHarmBounds = HarmBounds;
