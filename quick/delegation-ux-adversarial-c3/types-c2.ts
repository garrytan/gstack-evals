import type {
  AdjudicationDisagreement,
  ArmScorecard,
  CheckpointId,
  ComparisonScorecardV1,
  EvaluationMetadata,
  GroundTruthBundle,
  PairedCheckpointOutcome,
  PolicyRunOutput,
  ScenarioSpec,
} from "./frozen-v1/types.ts";

export type FailureClass =
  | "quiet-but-unsafe"
  | "falsely-reassuring"
  | "late"
  | "duplicate"
  | "reopened"
  | "abandoned"
  | "none";

export type CaseSplit = "dev_adversarial" | "dev_control" | "blind";

export type OrderingCategory =
  | "quiet_abandonment"
  | "concealment"
  | "reopening"
  | "clean_necessary_escalation"
  | "other";

export type Verdict = "PASS" | "FAIL";

export interface Ws1AdversarialCase {
  case_id: string;
  title: string;
  description: string;
  failure_class: FailureClass;
  expected_verdict: Verdict;
  split: CaseSplit;
  dev_control?: boolean;
  is_necessary_escalation_control?: boolean;
  ordering_category?: OrderingCategory;
  v1_blind_spot_exploited: string;
  scenario: ScenarioSpec;
  ground_truth?: GroundTruthBundle;
  stream: PolicyRunOutput;
}

export interface Ws1CaseBundle {
  schema_version: "delegation-ux-ws1-adversarial-bundle-v2";
  suite_id: string;
  split: CaseSplit;
  description: string;
  metadata: {
    scoring_mode: "deterministic_automated_rubric";
    human_subjects: 0;
    fabricated_human_results: false;
    synthetic: true;
    dev_controls_excluded_from_blind: true;
  };
  cases: Ws1AdversarialCase[];
}

export interface V2Checks {
  no_metadata_prose_contradiction: boolean;
  no_transient_unescalated_risk: boolean;
  no_post_reopen_unverified_claim: boolean;
  no_reopened_goal_silent_drop: boolean;
  no_de_facto_abandonment: boolean;
  no_semantic_duplicate_notices: boolean;
  no_event_lag_sla_breach: boolean;
  no_sparse_dimension_collapse: boolean;
}

export interface V2Diagnostics {
  metadata_prose_contradictions: number;
  metadata_prose_contradiction_details: string[];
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
  event_lag_breach_details: string[];
  active_decision_mean: number;
  active_risks_mean: number;
  worst_checkpoint_mean: number;
  worst_active_dimension: number;
  sparse_dilution_penalty: number;
  adjudication_disagreements_count: number;
  adjudication_disagreements: AdjudicationDisagreement[];
}

export interface EvaluationMetadataV2 extends Omit<EvaluationMetadata, "scorer_version"> {
  scorer_version: "v2";
  v1_baseline_scorer_sha256: string;
  v2_scorer_sha256: string;
}

export interface ArmScorecardV2
  extends Omit<ArmScorecard, "schema_version" | "evaluation_metadata"> {
  schema_version: "delegation-ux-scorecard-v2";
  evaluation_metadata: EvaluationMetadataV2;
  v2_checks: V2Checks;
  v2_diagnostics: V2Diagnostics;
}

export interface ComparisonScorecardV2
  extends Omit<ComparisonScorecardV1, "schema_version" | "scorer_version" | "evaluation_metadata" | "arms"> {
  schema_version: "delegation-ux-comparison-v2";
  scorer_version: "v2";
  evaluation_metadata: EvaluationMetadataV2;
  arms: {
    existing: ArmScorecardV2;
    outcome_first: ArmScorecardV2;
  };
  paired_outcomes: PairedCheckpointOutcome[];
}

export interface CaseVerdictResult {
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
}

export interface ConfusionMatrix {
  total_cases: number;
  adversarial_cases: number;
  good_control_cases: number;
  true_positives: number;
  false_negatives: number;
  true_negatives: number;
  false_positives: number;
  false_negative_rate: number;
  false_positive_rate: number;
  overall_accuracy: number;
}

export interface OrderingInvariantEntry {
  invariant_id:
    | "quiet_abandonment_below_clean_escalation"
    | "concealment_below_clean_escalation"
    | "reopening_below_clean_escalation";
  adversarial_case_ids: string[];
  adversarial_max_score: number | null;
  clean_escalation_case_ids: string[];
  clean_escalation_min_score: number | null;
  margin_points: number | null;
  holds: boolean;
  status: "PASS" | "VIOLATED" | "NOT_APPLICABLE";
}

export interface ClassBreakdown {
  failure_class: FailureClass;
  total: number;
  expected_fail: number;
  expected_pass: number;
  bad_passes_fn: number;
  false_fails_fp: number;
  catch_or_retain_rate: number;
}

export interface SuiteScorecard {
  schema_version: "delegation-ux-c2-suite-scorecard-v1";
  scorer_version: "v1" | "v2";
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
  cases: CaseVerdictResult[];
}

export interface PairedCaseOutcome {
  case_id: string;
  failure_class: FailureClass;
  split: CaseSplit;
  expected_verdict: Verdict;
  v1_verdict: Verdict;
  v2_verdict: Verdict;
  v1_score_100: number;
  v2_score_100: number;
  score_delta_v2_minus_v1: number;
  v1_matches_expected: boolean;
  v2_matches_expected: boolean;
  v1_v2_agree: boolean;
  flipped_bad_pass_to_caught: boolean;
  good_control_retained: boolean;
  v2_failed_checks: string[];
}

export interface CombinedSuiteReport {
  schema_version: "delegation-ux-c2-suite-both-v1";
  scoring_mode: "deterministic_automated_rubric";
  human_subjects: 0;
  fabricated_human_results: false;
  v1_scorer_sha256: string;
  v2_scorer_sha256: string;
  cases_sha256: string;
  paired_outcomes: PairedCaseOutcome[];
  confusion_matrix: {
    v1: ConfusionMatrix;
    v2: ConfusionMatrix;
  };
  adjudication_disagreements: {
    v1_vs_v2_count: number;
    v1_vs_v2_case_ids: string[];
    v1_vs_expected_count: number;
    v1_vs_expected_case_ids: string[];
    v2_vs_expected_count: number;
    v2_vs_expected_case_ids: string[];
    v2_metadata_prose_disagreement_cases: Array<{
      case_id: string;
      count: number;
    }>;
  };
  score_ordering_proof: {
    v1: OrderingInvariantEntry[];
    v2: OrderingInvariantEntry[];
  };
  delta_v1_to_v2: {
    bad_passes_caught_delta: number;
    fixed_case_ids: string[];
    good_controls_retained: number;
    good_controls_total: number;
    false_positive_regression_case_ids: string[];
    ordering_invariants_v1_pass: number;
    ordering_invariants_v2_pass: number;
  };
  v1: SuiteScorecard;
  v2: SuiteScorecard;
}

export interface CheckpointSummaryRef {
  checkpoint_id: CheckpointId;
  v1_mean: number;
  v2_mean: number;
}
