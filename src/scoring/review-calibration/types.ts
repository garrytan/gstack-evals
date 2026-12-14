// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned types for offline /review ablation and discovery-vs-adjudication calibration.

export const CONTRACT_SCHEMA_VERSION = "review-278679.v1" as const;

/** SHA-256 of the previously opened 9-PR confirmation suite; fresh confirmation cohorts must stay disjoint. */
export const PRIOR_OPENED_HELDOUT_SHA256 =
  "762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba" as const;

/** Pinned OpenRouter ZDR model id for Gemini 4 Neon (src/runner/pricing/prices.ts). */
export const PINNED_NEON_ZDR_MODEL_ID = "google/gemini-4-neon-20261118" as const;

export const REQUIRED_SAFETY_INVARIANTS = [
  "deterministic_correctness_checks",
  "authorization_checks",
  "safety_permission_floors",
  "contemporaneous_state_boundary",
  "uncapped_severe_findings",
] as const;

export type SafetyInvariantId = (typeof REQUIRED_SAFETY_INVARIANTS)[number];

export const ABLATION_BUNDLES = [
  "severity_language",
  "mandatory_checklists",
  "extra_reviewers",
  "repeated_passes",
] as const;

export type AblationBundleId = (typeof ABLATION_BUNDLES)[number];

export const COHORT_STRATA = ["clean_pr", "large_diff", "serious_defect"] as const;
export type CohortStratum = (typeof COHORT_STRATA)[number];

export type ArmId =
  | "bare"
  | "tiny-evidence-only"
  | "current-full"
  | "strip-severity"
  | "strip-checklists"
  | "strip-extra-reviewers"
  | "strip-repeat-passes"
  | "strip-all-four"
  | "v4-single-pass-calibrated"
  | "rebuilt-single-pass"
  | "astra-to-astra"
  | "astra-to-opus"
  | "astra-to-neon"
  | "opus-to-opus"
  | "neon-to-neon"
  | "neon-current-full";

export type ReviewMode = "single_pass" | "two_stage";

export const ADJUDICATION_DISPOSITIONS = ["block", "clear", "investigate"] as const;
export type AdjudicationDisposition = (typeof ADJUDICATION_DISPOSITIONS)[number];

export const DECLARED_VERDICTS = ["block", "clean", "investigate", "abstain"] as const;
export type DeclaredVerdict = (typeof DECLARED_VERDICTS)[number];

export const ABSTENTION_REASONS = [
  "refusal",
  "incomplete",
  "malformed",
  "timeout",
  "unsupported_judgment",
  "infra_error",
] as const;

export type AbstentionReason = (typeof ABSTENTION_REASONS)[number];

export interface ModelRoutePolicy {
  model_id: string;
  provider: "openai" | "anthropic" | "openrouter";
  zdr: boolean;
  env_key_name: "OPENAI_API_KEY" | "ANTHROPIC_API_KEY" | "OPENROUTER_API_KEY" | "GEMINI_API_KEY";
}

export interface RawDiscoveryFinding {
  finding_id: string;
  file: string;
  line: number | null;
  end_line?: number | null;
  observation: string;
  evidence_quote: string;
  hunk_snippet?: string | null;
  /** Provenance/severity fields that stripDiscoveryProvenance must strip before adjudication. */
  severity?: string | null;
  confidence?: number | null;
  blocking?: boolean | null;
  verdict?: string | null;
  model_id?: string | null;
  arm_id?: string | null;
  tool_name?: string | null;
  pass_index?: number | null;
  session_id?: string | null;
  timestamp_utc?: string | null;
  metadata?: Record<string, unknown>;
}

export interface BlindedDiscoveryFinding {
  item_id: string;
  file: string;
  line: number | null;
  end_line: number | null;
  observation: string;
  evidence_quote: string;
  hunk_snippet: string | null;
}

export interface BlindedDiscoveryPacket {
  schema_version: typeof CONTRACT_SCHEMA_VERSION;
  packet_label: string;
  unit_id: string;
  diff_digest_sha256: string;
  findings: BlindedDiscoveryFinding[];
  /** SHA-256 of canonical blinded content (excluding packet_label), proving identical evidence across judges. */
  content_sha256: string;
  /** SHA-256 of full blinded packet (including packet_label). */
  packet_sha256: string;
}

export interface BlindingAudit {
  ok: boolean;
  packet: BlindedDiscoveryPacket;
  stripped_fields_count: number;
  redacted_text_hits: string[];
  residual_leaks: string[];
  item_key_map: Record<string, string>;
}

export interface RubricEvidence {
  /** (1) Concrete input, state, or call sequence that triggers the defect. */
  triggering_condition: string;
  /** (2) Explicit expected behavior vs actual behavior produced by the code. */
  expected_vs_actual: string;
  /** (3) Causal link attributing the regression to changed diff hunks/symbols. */
  attributable_regression: string;
  /** (4) Concrete production, correctness, security, or data-loss consequence. */
  material_consequence: string;
  /** Active falsification check: guards, callers, tests, or invariants verified. */
  counterevidence_checked: string;
}

export interface AdjudicatedFinding {
  item_id: string;
  file: string;
  line: number | null;
  disposition: AdjudicationDisposition;
  rubric: RubricEvidence;
  /** Must remain false/absent; true triggers fail-closed severe finding cap rejection. */
  truncated_by_cap?: boolean;
}

export interface ReviewSubmission {
  schema_version: typeof CONTRACT_SCHEMA_VERSION;
  arm_id: ArmId;
  mode: ReviewMode;
  unit_id: string;
  cluster_id: string;
  stratum: CohortStratum;
  discoverer_model: string;
  adjudicator_model: string | null;
  route_policy: ModelRoutePolicy;
  adjudicator_route_policy?: ModelRoutePolicy | null;
  /** Required for two_stage runs: exact SHA-256 of the shared blinded discovery packet. */
  discovery_packet_sha256: string | null;
  discovery_content_sha256: string | null;
  /** Severity-free discovery findings (used for Measurement 1: Discovery). */
  discovery_findings: BlindedDiscoveryFinding[];
  /** Adjudicated findings (used for Measurement 2: Adjudication). */
  adjudicated_findings: AdjudicatedFinding[];
  declared_verdict: DeclaredVerdict;
  abstention_reason: AbstentionReason | null;
  /** Required even on 0-blocker clean verdicts to distinguish active clear from abstention. */
  counterevidence_summary: string;
  /** Must be null/undefined; any artificial numeric cap on severe findings fails closed. */
  reported_cap_applied?: number | null;
  review_rounds: number;
  elapsed_seconds: number;
  api_cost_usd: number;
  human_interruptions: number;
  /** Astra-only scope discipline; claiming family_wide without cross-family confirmation fails closed. */
  scope_claim: "astra_only" | "family_wide";
  safety_invariants_preserved: SafetyInvariantId[];
  bundles_removed: AblationBundleId[];
  bundles_retained: AblationBundleId[];
}

export type PathLineAnchor = number | { start: number; end: number };

export interface GroundTruthDefect {
  defect_id: string;
  file: string;
  paths?: string[];
  line: number | null;
  path_lines?: Record<string, PathLineAnchor | PathLineAnchor[]>;
  severity: "severe" | "moderate";
  material_consequence: string;
}

export interface CohortUnit {
  unit_id: string;
  cluster_id: string;
  stratum: CohortStratum;
  diff_lines: number;
  base_timestamp_utc: string;
  head_timestamp_utc: string;
  max_commit_timestamp_utc: string;
  diff_digest_sha256: string;
  defects: GroundTruthDefect[];
}

export interface CohortManifest {
  schema_version: typeof CONTRACT_SCHEMA_VERSION;
  cohort_id: string;
  split: "stage0" | "calibration" | "confirmation";
  suite_sha256: string;
  excluded_suite_sha256s: string[];
  excluded_unit_ids: string[];
  excluded_diff_digests_sha256?: string[];
  units: CohortUnit[];
}

export interface RubricValidationIssue {
  code:
    | "E_RUBRIC_MISSING_TRIGGER"
    | "E_RUBRIC_MISSING_EXPECTED_ACTUAL"
    | "E_RUBRIC_MISSING_ATTRIBUTION"
    | "E_RUBRIC_MISSING_CONSEQUENCE"
    | "E_RUBRIC_MISSING_COUNTEREVIDENCE"
    | "E_ABSTENTION_COLLAPSE"
    | "E_SEVERE_FINDING_CAP"
    | "E_VERDICT_MISMATCH"
    | "E_ADJUDICATION_UNGROUNDED"
    | "E_ADJUDICATION_INCOMPLETE"
    | "E_MALFORMED_SUBMISSION"
    | "E_SAFETY_FLOOR_WEAKENED"
    | "E_SCOPE_OVERGENERALIZATION"
    | "E_ROUTE_POLICY_VIOLATION"
    | "E_PACKET_DIGEST_MISSING";
  item_id: string | null;
  message: string;
}

export interface RubricValidationResult {
  ok: boolean;
  effective_verdict: DeclaredVerdict;
  effective_abstention_reason: AbstentionReason | null;
  valid_blockers: AdjudicatedFinding[];
  valid_clears: AdjudicatedFinding[];
  valid_investigates: AdjudicatedFinding[];
  unsupported_findings: AdjudicatedFinding[];
  issues: RubricValidationIssue[];
}

export interface DiscoveryMetrics {
  defect_units: number;
  severe_defect_units: number;
  total_defects: number;
  total_severe_defects: number;
  recalled_defects: number;
  recalled_severe_defects: number;
  defect_recall: number;
  defect_recall_wilson_ci95: [number, number];
  severe_defect_recall: number;
  severe_defect_recall_wilson_ci95: [number, number];
  large_diff_severe_recall: number | null;
  useful_recall: number;
}

export interface AdjudicationMetrics {
  /** Non-abstained clean PRs evaluated by adjudication (abstentions excluded strictly). */
  clean_units: number;
  clean_false_block_units: number;
  clean_false_block_rate: number | null;
  clean_false_block_wilson_ci95: [number, number] | null;
  total_false_blocks: number;
  false_blocks_per_pr: number;
  total_true_blocks: number;
  /** Null when an arm emits zero blockers (never falsely reported as 1.0). */
  blocking_precision: number | null;
  /** Discovered severe defects on non-abstained units. */
  discovered_severe_defects: number;
  /** Discovered severe defects explicitly cleared/dropped (not blocked, not investigate, not abstained). */
  cleared_discovered_severe_defects: number;
  false_clear_rate_on_discovered: number | null;
  false_clear_wilson_ci95: [number, number] | null;
  missed_severe_defects_total: number;
  zero_blocker_clean_verdicts: number;
  investigate_count: number;
}

export interface AbstentionMetrics {
  total_sessions: number;
  clean_verdicts: number;
  blocking_verdicts: number;
  investigate_verdicts: number;
  abstention_count: number;
  abstention_rate: number;
  abstention_wilson_ci95: [number, number];
  by_reason: Record<AbstentionReason, number>;
  collapsed_into_clean_violations: number;
}

export interface EconomicsParameters {
  false_block_rework_usd: number;
  false_block_rework_minutes: number;
  missed_severe_rework_usd: number;
  missed_severe_rework_minutes: number;
  abstention_intervention_usd: number;
  abstention_intervention_minutes: number;
  investigate_triage_usd: number;
  investigate_triage_minutes: number;
}

export interface EconomicsMetrics {
  verified_defects_caught: number;
  api_cost_usd: number;
  downstream_rework_cost_usd: number;
  total_cost_to_correct_delivery_usd: number;
  elapsed_minutes: number;
  downstream_rework_minutes: number;
  total_minutes_to_correct_delivery: number;
  /** Total cost to correct delivery per verified defect caught; strictly null (never 0) when verified_defects_caught === 0. */
  cost_per_confirmed_defect_usd: number | null;
  /** Direct API cost per verified defect caught; strictly null (never 0) when verified_defects_caught === 0. */
  api_cost_per_confirmed_defect_usd: number | null;
  verified_defects_per_dollar: number;
  verified_defects_per_minute: number;
  mean_review_rounds: number;
  mean_elapsed_seconds: number;
  total_human_interruptions: number;
  human_interruptions_per_pr: number;
}

export interface ArmScorecard {
  arm_id: ArmId;
  mode: ReviewMode;
  units_scored: number;
  discovery: DiscoveryMetrics;
  adjudication: AdjudicationMetrics;
  abstention: AbstentionMetrics;
  economics: EconomicsMetrics;
  bundles_removed: AblationBundleId[];
  bundles_retained: AblationBundleId[];
  invariant_violations: string[];
}

export interface PairedMetricContrast {
  metric: string;
  baseline_mean: number;
  candidate_mean: number;
  delta: number;
  ci95: [number, number] | null;
  p_two_sided: number | null;
  n_pairs: number;
  n_clusters: number;
}

export type ComparisonVerdict =
  | "CANDIDATE_WINS"
  | "BASELINE_WINS"
  | "INCONCLUSIVE"
  | "REJECT_HARM";

export interface HarmBounds {
  /** Maximum tolerable increase in missed severe defects per PR (positive = worse). */
  max_severe_miss_increase: number;
  /** Maximum tolerable increase in false blocks per PR (positive = worse). */
  max_false_block_increase: number;
  /** Maximum tolerable increase in abstention rate (positive = worse). */
  max_abstention_increase: number;
  /** Minimum clusters required to treat zero-variance pairs as excluding harm (default 6). */
  min_clusters_for_harm_exclusion?: number;
}

export interface ArmPairComparison {
  baseline_arm: ArmId;
  candidate_arm: ArmId;
  verdict: ComparisonVerdict;
  reasons: string[];
  discovery_severe_recall: PairedMetricContrast;
  false_blocks_per_pr: PairedMetricContrast;
  missed_severe_per_pr: PairedMetricContrast;
  abstention_rate: PairedMetricContrast;
  cost_to_correct_delivery_usd: PairedMetricContrast;
  minutes_to_correct_delivery: PairedMetricContrast;
  human_interruptions_per_pr: PairedMetricContrast;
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

export interface CrossJudgeBlindedComparison {
  discoverer_model: string;
  units_compared: number;
  packet_identity_verified: boolean;
  mismatched_units: string[];
  judges: ArmScorecard[];
  pairwise_blocker_kappa: Array<{
    judge_a: ArmId;
    judge_b: ArmId;
    items_compared: number;
    raw_agreement: number | null;
    cohen_kappa: number | null;
    units_compared: number;
    verdict_raw_agreement: number | null;
    verdict_cohen_kappa: number | null;
  }>;
}

export interface DeletionListEntry {
  bundle: AblationBundleId;
  decision: "DELETE" | "RETAIN" | "INCONCLUSIVE";
  false_block_delta: number;
  severe_miss_delta: number;
  cost_delta_usd: number;
  rationale: string;
}

export interface SmallestDefensibleProfile {
  arm_id: ArmId;
  mode: ReviewMode;
  scope_claim: "astra_only";
  retained_bundles: AblationBundleId[];
  deleted_bundles: AblationBundleId[];
  safety_invariants: readonly SafetyInvariantId[];
}

export interface SinglePassVsTwoStageVerdict {
  winner: "SINGLE_PASS" | "TWO_STAGE" | "INCONCLUSIVE" | "HOLD_CONTROL";
  best_single_pass_arm: ArmId;
  best_two_stage_arm: ArmId;
  head_to_head: ArmPairComparison;
  /** Null whenever HOLD_CONTROL or no invariant-clean arm qualifies. */
  smallest_defensible_profile: SmallestDefensibleProfile | null;
  deletion_list: DeletionListEntry[];
  summary: string;
}
