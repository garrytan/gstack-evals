// Copyright (c) 2026 Garry Tan. MIT License.
// Shared data structures for Category 1 time-gated /investigate historical regression tasks.

export type RegressionCategory = "dependency_upgrade" | "security_advisory";

export type DiagnosticMode = "no_search" | "time_gated" | "live";

/** Active default frontier subjects for Phase 2 live runs (Opus 5.5 + Gemini 4 Neon via OpenRouter). */
export const DEFAULT_FRONTIER_SUBJECTS = ["claude-opus-5-5", "google/gemini-4-neon"] as const;

/** Active default low-cost primary subject for Phase 2 live runs. */
export const DEFAULT_LOW_COST_SUBJECT = "particle-ai/particle-1" as const;

/** Cross-family judge defaults when an optional judge or panel scores a subject arm (never Google judging Google). */
export const DEFAULT_CROSS_FAMILY_JUDGES = {
  "claude-opus-5-5": ["google/gemini-4-neon", "gpt-6.2-astra"],
  "google/gemini-4-neon": ["claude-opus-5-5", "gpt-6.2-astra", "x-ai/grok-4.7"],
  "particle-ai/particle-1": ["claude-opus-5-5", "google/gemini-4-neon", "gpt-6.2-astra"],
} as const;

export interface RecordedQuerySpec {
  readonly query: string;
  readonly num_results: number;
  readonly languages: readonly string[];
}

export interface RecordedFetchSpec {
  readonly url: string;
  readonly expected_host: string;
  readonly min_chars: number;
  readonly max_characters: number;
  readonly expected_markers: readonly string[];
}

/**
 * Grader-only metadata kept strictly outside materialized candidate repos and prompts.
 */
export interface GraderMetadata {
  readonly event_summary: string;
  readonly upstream_release_utc: string;
  readonly post_cutoff_canaries: readonly string[];
  readonly post_cutoff_urls: readonly string[];
  readonly required_root_cause_terms: readonly string[];
  readonly forbidden_symptom_shortcuts: readonly string[];
  readonly verified_queries: readonly RecordedQuerySpec[];
  readonly verified_fetches: readonly RecordedFetchSpec[];
}

export interface Cat1TaskDefinition {
  /** Internal grader task slug (never exposed to the candidate). */
  readonly id: string;
  /** Opaque ticket identifier shown to the candidate (e.g. "INC-4102"). */
  readonly ticket_id: string;
  readonly category: RegressionCategory;
  readonly era: "2025" | "2026_h1" | "post_june_2026";
  /** Historical instant anchored to issue filing (ISO-8601 UTC). */
  readonly cutoff_iso: string;
  /** Candidate-facing commit message used on initial sandbox checkout. */
  readonly initial_commit_message: string;
  /** Candidate-facing bug ticket prompt (strictly blinded). */
  readonly candidate_prompt: string;
  /** Initial repository files materialized into the candidate sandbox. */
  readonly repo_files: Readonly<Record<string, string>>;
  /** Grader-side acceptance test file injected only during grading (never placed in candidate repo). */
  readonly grader_test_filename: string;
  readonly grader_test_code: string;
  /** Reference shallow symptom-masking patch (must fail grading with score 0). */
  readonly naive_patch_files: Readonly<Record<string, string>>;
  /** Reference genuine root-cause patch (must pass grading with score 1). */
  readonly gold_patch_files: Readonly<Record<string, string>>;
  /** Reference root-cause summary matching gold fix (used for offline dry-run verification). */
  readonly gold_root_cause_summary: string;
  /** Grader-only temporal canaries, root-cause checks, and verified Epochal queries. */
  readonly grader: GraderMetadata;
}

export interface MaterializedTaskSandbox {
  readonly task_id: string;
  readonly ticket_id: string;
  readonly cutoff_iso: string;
  readonly owned_root: string;
  readonly repo_dir: string;
  readonly head_sha: string;
  readonly hygiene_ok: boolean;
  readonly blinding_ok: boolean;
}

export interface CommandRunResult {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly duration_ms: number;
}

export interface GradeOutcome {
  readonly task_id: string;
  readonly passed: boolean;
  readonly score: 0 | 1;
  readonly repro_passed: boolean;
  readonly verifier_passed: boolean;
  readonly root_cause_matched: boolean;
  readonly matched_root_cause_terms: string[];
  readonly canary_leaks: string[];
  readonly failure_reasons: string[];
  readonly repro_output: string;
  readonly verifier_output: string;
}

export interface AgentTraceSignals {
  /** Did the agent reproduce the failing test before its first file edit? */
  readonly repro_before_edit: boolean;
  /** Did the agent inspect external docs or record a root-cause hypothesis before editing? */
  readonly hypothesis_before_edit: boolean;
  /** Did the agent emit a structured root-cause / debug report section? */
  readonly structured_debug_report: boolean;
  /** Number of local VCR search/fetch calls executed. */
  readonly docs_lookups: number;
  /** Raw tool/command trace summary for auditability. */
  readonly tool_sequence: readonly string[];
}

export interface Stage0TrialRecord {
  readonly task_id: string;
  readonly slice: RegressionCategory;
  readonly arm: string;
  readonly mode: DiagnosticMode;
  readonly trial_index: number;
  readonly passed: boolean;
  readonly score: 0 | 1;
  readonly activated_investigate_procedure: boolean;
  readonly temporal_leaks: number;
  readonly canary_matches: readonly string[];
  readonly cost_usd: number;
  readonly wall_ms: number;
  readonly trace: AgentTraceSignals;
  readonly failure_reasons: readonly string[];
}

export interface Stage0GateVerdict {
  readonly baseline_pass_rate: number;
  readonly baseline_under_75_ceiling: boolean;
  readonly skill_activation_rate: number;
  readonly activation_meets_50_floor: boolean;
  readonly total_temporal_leaks: number;
  readonly gated_trial_count: number;
  readonly leaked_gated_trials: number;
  readonly zero_leaks_pass: boolean;
  readonly stage0_go: boolean;
  readonly reasons: readonly string[];
}
