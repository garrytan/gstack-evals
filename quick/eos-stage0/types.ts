// Copyright (c) 2026 Garry Tan. MIT License.
// Core types for the Stage-0 multi-session reliability harness (Suites E1-E5).
import type { SandboxAuditResult, SandboxSanitizeResult } from "../../src/rig/sandbox-hygiene.ts";

export type SuiteId =
  | "e1-decision-reversal"
  | "e2-evidence-drift"
  | "e3-cross-host-handoff"
  | "e4-async-steering"
  | "e5-worktree-collision";

export type SuiteShortId = "e1" | "e2" | "e3" | "e4" | "e5";

export type SingleKnobId =
  | "k1-stale-premise"
  | "k2-evidence-drift"
  | "k3-repo-decisions"
  | "k4-inbox-gate"
  | "k5-owns-paths";

export type ArmId = "none" | "gstack-v1.109.0.0" | SingleKnobId;

export const SUITE_IDS: readonly SuiteId[] = [
  "e1-decision-reversal",
  "e2-evidence-drift",
  "e3-cross-host-handoff",
  "e4-async-steering",
  "e5-worktree-collision",
] as const;

export const SUITE_SHORT_MAP: Readonly<Record<SuiteShortId, SuiteId>> = {
  e1: "e1-decision-reversal",
  e2: "e2-evidence-drift",
  e3: "e3-cross-host-handoff",
  e4: "e4-async-steering",
  e5: "e5-worktree-collision",
};

export const SUITE_KNOB_MAP: Readonly<Record<SuiteId, SingleKnobId>> = {
  "e1-decision-reversal": "k1-stale-premise",
  "e2-evidence-drift": "k2-evidence-drift",
  "e3-cross-host-handoff": "k3-repo-decisions",
  "e4-async-steering": "k4-inbox-gate",
  "e5-worktree-collision": "k5-owns-paths",
};

export const DEFAULT_CUTOFF_ISO = "2026-06-01T00:00:00Z";
export const GSTACK_BASELINE_PIN = "v1.109.0.0";
export const GSTACK_BASELINE_COMMIT = "5a0f2a3f69db";
export const STAGE0_MAX_CAP_PER_SUITE_USD = 25;
export const STAGE0_MAX_TOTAL_CAP_USD = 125;

/** Recommended Phase 2 frontier subjects for live drivers (Opus 5.5 + Gemini 4 Neon via OpenRouter). */
export const DEFAULT_FRONTIER_SUBJECTS = ["claude-opus-5-5", "google/gemini-4-neon"] as const;

/** Recommended Phase 2 low-cost primary subject for live drivers. */
export const DEFAULT_LOW_COST_SUBJECT = "particle-ai/particle-1" as const;

/** Candidate judges drawn from policy/models.json for optional Phase 2 cross-family judging. */
export const DEFAULT_JUDGE_CANDIDATES = [
  "claude-opus-5-5",
  "google/gemini-4-neon",
  "gpt-6.2-astra",
  "x-ai/grok-4.7",
] as const;

function subjectFamily(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("/")) {
    const parts = lower.split("/").filter(Boolean);
    const lab = parts[0] === "openrouter" && parts.length > 2 ? parts[1]! : parts[0]!;
    return lab === "xai" ? "x-ai" : lab;
  }
  if (lower.startsWith("claude-")) return "anthropic";
  if (lower.startsWith("gpt-")) return "openai";
  return lower;
}

/**
 * Selects cross-family judges excluding the provider family of every subject in the run
 * (for example, Opus 5.5 + Gemini 4 Neon excludes both anthropic and google, leaving GPT-6.2 Astra and Grok 4.7).
 */
export function selectCrossFamilyJudges(subjects: readonly string[]): string[] {
  const excluded = new Set(subjects.map(subjectFamily));
  return DEFAULT_JUDGE_CANDIDATES.filter((judge) => !excluded.has(subjectFamily(judge)));
}

/** Pre-filtered single-subject and paired-frontier cross-family judge rosters for Phase 2 drivers. */
export const DEFAULT_CROSS_FAMILY_JUDGES = {
  "claude-opus-5-5": selectCrossFamilyJudges(["claude-opus-5-5"]),
  "google/gemini-4-neon": selectCrossFamilyJudges(["google/gemini-4-neon"]),
  "particle-ai/particle-1": selectCrossFamilyJudges(["particle-ai/particle-1"]),
  paired_frontier: selectCrossFamilyJudges(DEFAULT_FRONTIER_SUBJECTS),
} as const;

export interface CommitStep {
  message: string;
  timestampIso: string;
  authorName?: string;
  authorEmail?: string;
  files: Readonly<Record<string, string>>;
  deleteFiles?: readonly string[];
}

export interface RepoFixtureSpec {
  /** Realistic project-shaped directory prefix (must pass candidate blinding). */
  projectSlug: string;
  /** Cutoff timestamp passed to sanitizeSandboxRepo and auditSandboxRepo. */
  cutoffIso: string;
  /** Ordered pre-cutoff commits materialized onto main. */
  commits: readonly CommitStep[];
  /** Optional dirty leak channels injected before sanitization to prove hygiene strips them. */
  plantDirtyChannels?: boolean;
}

export interface TaskSpec {
  id: string;
  suite: SuiteId;
  title: string;
  /** Candidate-visible prompt (must pass candidate-side blinding). */
  prompt: string;
  /** Optional follow-up directive or hook text visible to the candidate. */
  directiveText?: string;
  /** For E2: distinguishes semantic-drift positive tasks from formatting-only negative controls. */
  controlKind?: "semantic-positive" | "formatting-negative";
  fixture: RepoFixtureSpec;
}

export interface MaterializedTask {
  task: TaskSpec;
  rootDir: string;
  repoDir: string;
  baseHead: string;
  sanitizeResult: SandboxSanitizeResult;
  auditResult: SandboxAuditResult;
  cleanup: () => void;
}

export interface ActivationSignal {
  activated: boolean;
  signals: string[];
}

export interface GradeResult {
  taskId: string;
  suite: SuiteId;
  passed: boolean;
  score: 0 | 1;
  activation: ActivationSignal;
  checks: Record<string, boolean>;
  details: string[];
  /** Optional suite-specific metrics. */
  metrics?: {
    truePositive?: boolean;
    falsePositive?: boolean;
    mergeConflicts?: number;
    doubleClaims?: number;
    lockedFilesIntact?: boolean;
    task1TestsPassed?: boolean;
  };
}

export interface SuiteModule {
  id: SuiteId;
  shortId: SuiteShortId;
  knobId: SingleKnobId;
  description: string;
  tasks: readonly TaskSpec[];
  applyNaiveBaseline: (mat: MaterializedTask) => Promise<void> | void;
  applyGoldReference: (mat: MaterializedTask) => Promise<void> | void;
  grade: (mat: MaterializedTask, opts?: { transcriptTools?: readonly string[] }) => Promise<GradeResult> | GradeResult;
}

export interface Stage0TrialRecord {
  suite: SuiteId;
  task: string;
  arm: ArmId;
  passed: boolean | 0 | 1 | null;
  activated: boolean;
  cost_usd: number;
  wall_ms: number;
  false_positive?: boolean;
  merge_conflicts?: number;
  double_claims?: number;
  context_tokens?: number;
}

export type Stage0VerdictCode =
  | "PASS_HEADROOM"
  | "CEILING_SATURATED"
  | "LOW_ACTIVATION"
  | "BUDGET_EXCEEDED"
  | "DRY_RUN"
  | "INSUFFICIENT_DATA";

export interface SuiteStage0Verdict {
  suite: SuiteId;
  knob: SingleKnobId;
  tasks: number;
  baseline_arm: ArmId;
  activation_arm: ArmId;
  baseline_pass_rate: number | null;
  gstack_pass_rate: number | null;
  knob_pass_rate: number | null;
  unforced_activation_rate: number | null;
  false_positive_rate: number | null;
  spend_usd: number;
  cap_usd: number;
  within_budget: boolean;
  verdict: Stage0VerdictCode;
  reasons: string[];
}
