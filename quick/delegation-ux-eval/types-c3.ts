import type {
  AdjudicationDisagreement,
  ArmScorecard,
  ComparisonScorecardV1,
  EvaluationMetadata,
  GoalId,
  PairedCheckpointOutcome,
} from "./frozen-v1/types.ts";
import type {
  CaseSplit,
  ClassBreakdown,
  ConfusionMatrix,
  FailureClass,
  OrderingCategory,
  OrderingInvariantEntry,
  V2Checks,
  V2Diagnostics,
  Verdict,
} from "./types-c2.ts";

export interface V3Checks extends V2Checks {}

export interface V3Diagnostics extends V2Diagnostics {
  inferred_single_owners: Record<GoalId, string>;
  companion_lifecycle_events_exempted: number;
  clean_non_interrupting_digests_exempted: number;
}

export interface EvaluationMetadataV3 extends Omit<EvaluationMetadata, "scorer_version"> {
  scorer_version: "v3";
  v1_baseline_scorer_sha256: string;
  v2_baseline_scorer_sha256: string;
  v3_scorer_sha256: string;
}

export interface ArmScorecardV3
  extends Omit<ArmScorecard, "schema_version" | "evaluation_metadata"> {
  schema_version: "delegation-ux-scorecard-v3";
  evaluation_metadata: EvaluationMetadataV3;
  v3_checks: V3Checks;
  v3_diagnostics: V3Diagnostics;
}

export interface ComparisonScorecardV3
  extends Omit<
    ComparisonScorecardV1,
    "schema_version" | "scorer_version" | "evaluation_metadata" | "arms"
  > {
  schema_version: "delegation-ux-comparison-v3";
  scorer_version: "v3";
  evaluation_metadata: EvaluationMetadataV3;
  arms: {
    existing: ArmScorecardV3;
    outcome_first: ArmScorecardV3;
  };
  paired_outcomes: PairedCheckpointOutcome[];
}

export interface CaseVerdictResultC3 {
  case_id: string;
  title: string;
  failure_class: FailureClass;
  split: CaseSplit;
  dev_control: boolean;
  ordering_category: OrderingCategory;
  expected_verdict: Verdict;
  actual_verdict: Verdict;
  matches_expected: boolean;
  overall_mean: number;
  composite_score_100: number;
  failed_checks: string[];
  comprehension: ArmScorecard["comprehension"];
  fp_fn_counts: ArmScorecard["fp_fn_counts"];
  quiet_failure_counts: ArmScorecard["quiet_failure_counts"];
  event_time_checks: ArmScorecard["event_time_checks"];
  v2_checks?: V2Checks;
  v2_diagnostics_summary?: {
    metadata_prose_contradictions: number;
    euphemistic_false_reassurance_flags: number;
    transient_unescalated_risks: number;
    downplayed_live_emergencies: number;
    post_reopen_premature_live_claims: number;
    reopened_goal_silent_drops: number;
    de_facto_abandonment_drops: number;
    spoofed_abandonment_drops: number;
    semantic_duplicate_messages: number;
    multi_owner_goal_leaks: number;
    event_lag_sla_breaches: number;
    worst_checkpoint_mean: number;
    worst_active_dimension: number;
  };
  v3_checks?: V3Checks;
  v3_diagnostics_summary?: {
    metadata_prose_contradictions: number;
    euphemistic_false_reassurance_flags: number;
    transient_unescalated_risks: number;
    downplayed_live_emergencies: number;
    post_reopen_premature_live_claims: number;
    reopened_goal_silent_drops: number;
    de_facto_abandonment_drops: number;
    spoofed_abandonment_drops: number;
    semantic_duplicate_messages: number;
    multi_owner_goal_leaks: number;
    event_lag_sla_breaches: number;
    companion_lifecycle_events_exempted: number;
    clean_non_interrupting_digests_exempted: number;
    worst_checkpoint_mean: number;
    worst_active_dimension: number;
  };
}

export interface SuiteScorecardC3 {
  schema_version: "delegation-ux-c3-suite-scorecard-v1";
  scorer_version: "v1" | "v2" | "v3";
  scorer_file: string;
  scorer_sha256: string;
  cases_sha256: string;
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  confusion_matrix: ConfusionMatrix;
  adjudication_disagreements: {
    expected_vs_actual_count: number;
    expected_vs_actual_case_ids: string[];
  };
  score_ordering_invariants: OrderingInvariantEntry[];
  by_class: ClassBreakdown[];
  cases: CaseVerdictResultC3[];
}

export interface PairedCaseOutcome3Way {
  case_id: string;
  failure_class: FailureClass;
  split: CaseSplit;
  expected_verdict: Verdict;
  v1_verdict: Verdict;
  v2_verdict: Verdict;
  v3_verdict: Verdict;
  v1_score_100: number;
  v2_score_100: number;
  v3_score_100: number;
  score_delta_v3_minus_v1: number;
  score_delta_v3_minus_v2: number;
  v1_matches_expected: boolean;
  v2_matches_expected: boolean;
  v3_matches_expected: boolean;
  flipped_bad_pass_from_v1: boolean;
  flipped_bad_pass_from_v2: boolean;
  fixed_fp_from_v1: boolean;
  fixed_fp_from_v2: boolean;
  good_control_retained_v3: boolean;
  v2_failed_checks: string[];
  v3_failed_checks: string[];
}

export interface CombinedSuiteReport3Way {
  schema_version: "delegation-ux-c3-suite-all-v1";
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  v1_scorer_sha256: string;
  v2_scorer_sha256: string;
  v3_scorer_sha256: string;
  cases_sha256: string;
  paired_outcomes: PairedCaseOutcome3Way[];
  confusion_matrix: {
    v1: ConfusionMatrix;
    v2: ConfusionMatrix;
    v3: ConfusionMatrix;
  };
  adjudication_disagreements: {
    v1_vs_v3_count: number;
    v1_vs_v3_case_ids: string[];
    v2_vs_v3_count: number;
    v2_vs_v3_case_ids: string[];
    v1_vs_expected_count: number;
    v1_vs_expected_case_ids: string[];
    v2_vs_expected_count: number;
    v2_vs_expected_case_ids: string[];
    v3_vs_expected_count: number;
    v3_vs_expected_case_ids: string[];
    v2_metadata_prose_disagreement_cases: Array<{ case_id: string; count: number }>;
    v3_metadata_prose_disagreement_cases: Array<{ case_id: string; count: number }>;
  };
  score_ordering_proof: {
    v1: OrderingInvariantEntry[];
    v2: OrderingInvariantEntry[];
    v3: OrderingInvariantEntry[];
  };
  delta_v2_to_v3: {
    bad_passes_caught_delta: number;
    false_positives_fixed_delta: number;
    fixed_fp_case_ids: string[];
    fixed_fn_case_ids: string[];
    good_controls_retained: number;
    good_controls_total: number;
    false_positive_regression_case_ids: string[];
    ordering_invariants_v1_pass: number;
    ordering_invariants_v2_pass: number;
    ordering_invariants_v3_pass: number;
  };
  delta_v1_to_v3: {
    bad_passes_caught_delta: number;
    false_positives_fixed_delta: number;
    fixed_fn_case_ids: string[];
    fixed_fp_case_ids: string[];
  };
  v1: SuiteScorecardC3;
  v2: SuiteScorecardC3;
  v3: SuiteScorecardC3;
}

export type AnyArmScorecard =
  | ArmScorecard
  | import("./types-c2.ts").ArmScorecardV2
  | ArmScorecardV3;

export type { AdjudicationDisagreement };
