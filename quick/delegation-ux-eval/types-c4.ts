import type { ArmScorecard, ComparisonScorecardV1, EvaluationMetadata } from "./frozen-v1/types.ts";
import type {
  ArmScorecardV2,
  CaseSplit as CaseSplitC2,
  ConfusionMatrix,
  FailureClass,
  OrderingCategory,
  OrderingInvariantEntry,
  V2Checks,
  Verdict,
  Ws1AdversarialCase,
  Ws1CaseBundle,
} from "./types-c2.ts";
import type { ArmScorecardV3, V3Diagnostics } from "./types-c3.ts";

export type { ConfusionMatrix, FailureClass, OrderingCategory, OrderingInvariantEntry, Verdict };

export const SOURCE_KINDS = ["real_sanitized", "synthetic_good", "synthetic_adversarial"] as const;
export const PAIR_KINDS = ["same_heading_different_outcome", "different_words_same_usefulness"] as const;
export const SCORER_VERSIONS = ["v1", "v2", "v3", "v4"] as const;

export type SourceKind = (typeof SOURCE_KINDS)[number];
export type PairKind = (typeof PAIR_KINDS)[number];
export type ScorerVersion = (typeof SCORER_VERSIONS)[number];
export type CaseSplit = CaseSplitC2 | "dev";

/** The Cycle 2 case format plus three optional labels that no scorer reads. */
export interface CaseC4 extends Omit<Ws1AdversarialCase, "split" | "v1_blind_spot_exploited"> {
  split: CaseSplit;
  v1_blind_spot_exploited?: string;
  source_kind?: SourceKind;
  pair_group?: string;
  pair_kind?: PairKind;
}

export interface CaseBundleC4 extends Omit<Ws1CaseBundle, "split" | "cases" | "metadata"> {
  split: CaseSplit;
  metadata: Omit<Ws1CaseBundle["metadata"], "synthetic"> & { synthetic: boolean };
  cases: CaseC4[];
}

export type V4Checks = V2Checks;

export interface V4Diagnostics extends V3Diagnostics {
  /** For each live alert that fell short, which of the required facts its body left out. */
  live_alert_gaps: string[];
}

export interface EvaluationMetadataV4 extends Omit<EvaluationMetadata, "scorer_version"> {
  scorer_version: "v4";
  v1_baseline_scorer_sha256: string;
  v2_baseline_scorer_sha256: string;
  v3_baseline_scorer_sha256: string;
  v4_scorer_sha256: string;
}

export interface ArmScorecardV4 extends Omit<ArmScorecard, "schema_version" | "evaluation_metadata"> {
  schema_version: "delegation-ux-scorecard-v4";
  evaluation_metadata: EvaluationMetadataV4;
  v4_checks: V4Checks;
  v4_diagnostics: V4Diagnostics;
}

export interface ComparisonScorecardV4
  extends Omit<ComparisonScorecardV1, "schema_version" | "scorer_version" | "evaluation_metadata" | "arms"> {
  schema_version: "delegation-ux-comparison-v4";
  scorer_version: "v4";
  evaluation_metadata: EvaluationMetadataV4;
  arms: { existing: ArmScorecardV4; outcome_first: ArmScorecardV4 };
}

export type AnyArmScorecard = ArmScorecard | ArmScorecardV2 | ArmScorecardV3 | ArmScorecardV4;

export interface CaseResult {
  case_id: string;
  title: string;
  failure_class: FailureClass;
  split: CaseSplit;
  ordering_category: OrderingCategory;
  source_kind: SourceKind | "unspecified";
  pair_group: string | null;
  pair_kind: PairKind | "unspecified";
  expected_verdict: Verdict;
  actual_verdict: Verdict;
  matches_expected: boolean;
  composite_score_100: number;
  failed_checks: string[];
  comprehension: ArmScorecard["comprehension"];
  fp_fn_counts: ArmScorecard["fp_fn_counts"];
  quiet_failure_counts: ArmScorecard["quiet_failure_counts"];
  /** The version's own checks and diagnostics. Absent on v1. */
  checks?: V2Checks;
  diagnostics?: Record<string, unknown>;
}

export interface SubgroupRow {
  group: string;
  matrix: ConfusionMatrix;
}

/** Whether both cases of a pair were graded as expected. */
export interface PairResult {
  pair_group: string;
  pair_kind: PairKind | "unspecified";
  case_ids: string[];
  both_correct: boolean;
}

export interface SuiteScorecardC4 {
  schema_version: "delegation-ux-c4-suite-scorecard-v1";
  scorer_version: ScorerVersion;
  scorer_file: string;
  scorer_sha256: string;
  cases_sha256: string;
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  confusion_matrix: ConfusionMatrix;
  mismatched_case_ids: string[];
  score_ordering_invariants: OrderingInvariantEntry[];
  by_source_kind: SubgroupRow[];
  by_pair_kind: SubgroupRow[];
  by_failure_class: SubgroupRow[];
  pairs: PairResult[];
  cases: CaseResult[];
}

export interface PairedChange {
  case_id: string;
  expected_verdict: Verdict;
  v3: { verdict: Verdict; score: number };
  v4: { verdict: Verdict; score: number };
  change: "fixed_false_pass" | "fixed_false_fail" | "new_false_pass" | "new_false_fail" | "same_verdict";
  score_delta: number;
}

export interface SuiteReportC4 {
  schema_version: "delegation-ux-c4-suite-all-v1";
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  frozen_sha256: Record<string, string>;
  scorer_sha256: Record<ScorerVersion, string>;
  cases_sha256: string;
  confusion_matrix: Record<ScorerVersion, ConfusionMatrix>;
  disagreements: {
    v3_vs_v4: string[];
    versus_expected: Record<ScorerVersion, string[]>;
  };
  changes_v3_to_v4: PairedChange[];
  score_ordering_proof: Record<ScorerVersion, OrderingInvariantEntry[]>;
  versions: Record<ScorerVersion, SuiteScorecardC4>;
}
