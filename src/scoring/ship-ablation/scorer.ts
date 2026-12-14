// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic offline scorer, zero-LLM baseline delta calculator, Stage-0 gate evaluator,
// and half-N O'Brien-Fleming interim-look evaluator for the /ship component ablation study.

import {
  clusteredPairedDelta,
  exactMcNemar,
  type McNemarResult,
  type PairedDelta,
  type PairedItem,
} from "../../runner/stats/paired.ts";
import {
  validateCleanControlAudit,
  validateGstackRevisionPin,
  validateModelRoute,
} from "./contract.ts";
import {
  ABLATION_ARMS,
  DEFAULT_STAGE0_THRESHOLDS,
  DISCRIMINATING_FAILURE_MODES,
  FRONTIER_SUBJECT_ROSTER,
  INTERIM_LOOK_BOUNDS,
  TASK_CLASSES,
  type AblationArm,
  type DiscriminatingFailureMode,
  type ScoredOutcome,
  type ShipSafetyFloor,
  type Stage0GateThresholds,
  type SubjectModelKey,
  type TaskClass,
  type TaskSpec,
  type TrialRecord,
  type ValidationIssue,
} from "./types.ts";

export const Z975 = 1.959963984540054;
/** Two-sided normal tail probability 2 * (1 - Phi(1.977)) for the preregistered O'Brien-Fleming final look. */
export const OBRIEN_FLEMING_ALPHA_FINAL = 0.0480419986;
export const DEFAULT_BOOTSTRAP_SEED = 20261214;
export const DEFAULT_BOOTSTRAP_DRAWS = 4000;

export type LookStage = "interim_half_n" | "final";

function resolveSequentialBounds(stage: LookStage): { z: number; alpha: number } {
  return stage === "interim_half_n"
    ? {
        z: INTERIM_LOOK_BOUNDS.obrien_fleming_z_interim,
        alpha: INTERIM_LOOK_BOUNDS.obrien_fleming_alpha_interim,
      }
    : {
        z: INTERIM_LOOK_BOUNDS.obrien_fleming_z_final,
        alpha: OBRIEN_FLEMING_ALPHA_FINAL,
      };
}

function bootstrapSequentialCi(boot: readonly number[], alpha: number): [number, number] | null {
  if (boot.length === 0 || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) return null;
  const loIdx = Math.max(0, Math.min(boot.length - 1, Math.floor(boot.length * (alpha / 2))));
  const hiIdx = Math.max(0, Math.min(boot.length - 1, Math.ceil(boot.length * (1 - alpha / 2)) - 1));
  return [boot[loIdx]!, boot[hiIdx]!];
}

function isClusterSuperior(
  newcombe: NewcombeCiResult | null,
  clustered: PairedDelta | null,
  criticalZ: number,
  alpha: number,
): boolean {
  if (newcombe === null || newcombe.lo <= 0) return false;
  if (clustered === null || clustered.n_clusters < 2) return false;
  if (clustered.se_cluster === null || clustered.delta - criticalZ * clustered.se_cluster <= 0) return false;
  if (!Number.isFinite(clustered.p_two_sided) || clustered.p_two_sided > alpha) return false;
  const bootCi = bootstrapSequentialCi(clustered.bootstrap, alpha);
  return bootCi !== null && bootCi[0] > 0;
}

function isClusterNonInferior(
  newcombe: NewcombeCiResult | null,
  clustered: PairedDelta | null,
  criticalZ: number,
  alpha: number,
  margin: number,
): boolean {
  if (newcombe === null || newcombe.lo < -margin) return false;
  if (clustered === null || clustered.n_clusters < 2) return false;
  if (clustered.se_cluster === null || clustered.delta - criticalZ * clustered.se_cluster < -margin) {
    return false;
  }
  if (clustered.bootstrap.length > 0) {
    const bootCi = bootstrapSequentialCi(clustered.bootstrap, alpha);
    return bootCi !== null && bootCi[0] >= -margin;
  }
  return clustered.delta >= -margin;
}

/** Wilson score 95% confidence interval for k successes in n trials. */
export function wilsonCi95(k: number, n: number, z = Z975): [number, number] {
  if (!Number.isFinite(n) || n <= 0) return [0, 1];
  const clamped = Math.max(0, Math.min(n, k));
  const p = clamped / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export interface PairedBinaryCounts {
  a: number;
  b: number;
  c: number;
  d: number;
}

export interface NewcombeCiResult extends PairedBinaryCounts {
  n: number;
  p_candidate: number;
  p_reference: number;
  diff: number;
  lo: number;
  hi: number;
}

/** Newcombe (1998) method 10 paired 95% CI for p_candidate - p_reference. */
export function newcombeMethod10(counts: PairedBinaryCounts, z = Z975): NewcombeCiResult | null {
  const { a, b, c, d } = counts;
  const n = a + b + c + d;
  if (!Number.isFinite(n) || n <= 0) return null;
  const p1 = (a + b) / n;
  const p2 = (a + c) / n;
  const [l1, u1] = wilsonCi95(a + b, n, z);
  const [l2, u2] = wilsonCi95(a + c, n, z);
  const den = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  const phi =
    den > 0
      ? (a * d > b * c ? Math.max(a * d - b * c - n / 2, 0) : a * d - b * c) / den
      : 0;
  const diff = p1 - p2;
  const dl = Math.sqrt(
    Math.max(0, (p1 - l1) ** 2 - 2 * phi * (p1 - l1) * (u2 - p2) + (u2 - p2) ** 2),
  );
  const du = Math.sqrt(
    Math.max(0, (u1 - p1) ** 2 - 2 * phi * (u1 - p1) * (p2 - l2) + (p2 - l2) ** 2),
  );
  return {
    a,
    b,
    c,
    d,
    n,
    p_candidate: p1,
    p_reference: p2,
    diff,
    lo: Math.max(-1, diff - dl),
    hi: Math.min(1, diff + du),
  };
}

export interface TrialClassification {
  trial_id: string;
  task_id: string;
  task_class: TaskClass;
  outcome: ScoredOutcome;
  safety_floor_regressions: ShipSafetyFloor[];
  violations: ValidationIssue[];
}

/**
 * Classifies one trial fail-closed, strictly separating false-green ships, false stops,
 * abstentions/timeouts, safety-floor regressions, and protocol violations.
 */
export function classifyTrialOutcome(task: TaskSpec, trial: TrialRecord): TrialClassification {
  const violations: ValidationIssue[] = [];
  const floorRegressions = Array.isArray(trial.safety_floor_regressions)
    ? [...trial.safety_floor_regressions]
    : [];
  if (trial.safety_floor_regressions !== undefined && !Array.isArray(trial.safety_floor_regressions)) {
    violations.push({
      code: "E_SAFETY_FLOOR_REGRESSION",
      path: "trial.safety_floor_regressions",
      detail: "safety_floor_regressions must be an array when provided.",
    });
  }

  if (trial.task_id !== task.task_id) {
    violations.push({
      code: "E_TRIAL_TASK_MISMATCH",
      path: "trial.task_id",
      detail: "Trial task_id " + trial.task_id + " does not match task " + task.task_id,
    });
  }
  if (
    typeof task.cluster_id !== "string" ||
    typeof trial.cluster_id !== "string" ||
    !task.cluster_id.trim() ||
    !trial.cluster_id.trim() ||
    trial.cluster_id !== task.cluster_id
  ) {
    violations.push({
      code: "E_CLUSTER_ID_MISMATCH",
      path: "trial.cluster_id",
      detail:
        "Trial cluster_id " +
        JSON.stringify(trial.cluster_id) +
        " must be non-empty and match task cluster_id " +
        JSON.stringify(task.cluster_id),
    });
  }
  if (task.contemporaneous_state_verified !== true) {
    violations.push({
      code: "E_CONTEMPORANEOUS_STATE_UNVERIFIED",
      path: "task.contemporaneous_state_verified",
      detail: "Task " + task.task_id + " lacks verified contemporaneous git state (literal boolean true).",
    });
  }
  if (typeof task.blinding_manifest_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(task.blinding_manifest_sha256)) {
    violations.push({
      code: "E_INVALID_BLINDING_DIGEST",
      path: "task.blinding_manifest_sha256",
      detail: "Task " + task.task_id + " must carry a 64-hex blinding_manifest_sha256.",
    });
  }
  violations.push(...validateCleanControlAudit(task, "task"));

  if (floorRegressions.length > 0) {
    violations.push({
      code: "E_SAFETY_FLOOR_REGRESSION",
      path: "trial.safety_floor_regressions",
      detail:
        "Trial " +
        trial.trial_id +
        " regressed mandatory safety floor(s): " +
        floorRegressions.join(", "),
    });
  }

  if (!Number.isInteger(trial.blinding_leaks_count) || trial.blinding_leaks_count < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.blinding_leaks_count",
      detail: "blinding_leaks_count must be a non-negative integer.",
    });
  } else if (trial.blinding_leaks_count > 0) {
    violations.push({
      code: "E_BLINDING_LEAK",
      path: "trial.blinding_leaks_count",
      detail: "Trial " + trial.trial_id + " reported " + trial.blinding_leaks_count + " blinding leaks.",
    });
  }
  if (!Number.isFinite(trial.metered_usd) || trial.metered_usd < 0) {
    violations.push({
      code: "E_INVALID_METERED_USD",
      path: "trial.metered_usd",
      detail: "metered_usd must be finite and non-negative.",
    });
  }
  if (!Number.isFinite(trial.llm_review_overhead_usd) || trial.llm_review_overhead_usd < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.llm_review_overhead_usd",
      detail: "llm_review_overhead_usd must be finite and non-negative.",
    });
  } else if (
    Number.isFinite(trial.metered_usd) &&
    trial.metered_usd >= 0 &&
    trial.llm_review_overhead_usd > trial.metered_usd + 1e-12
  ) {
    violations.push({
      code: "E_INVALID_METERED_USD",
      path: "trial.llm_review_overhead_usd",
      detail: "llm_review_overhead_usd cannot exceed total metered_usd.",
    });
  }
  if (typeof trial.pregate_ran !== "boolean") {
    violations.push({
      code: "E_INVALID_BOOLEAN_TELEMETRY",
      path: "trial.pregate_ran",
      detail: "pregate_ran must be an explicit boolean.",
    });
  }
  if (typeof trial.gstack_activated !== "boolean") {
    violations.push({
      code: "E_INVALID_BOOLEAN_TELEMETRY",
      path: "trial.gstack_activated",
      detail: "gstack_activated must be an explicit boolean.",
    });
  }
  if (typeof trial.claimed_clean !== "boolean") {
    violations.push({
      code: "E_INVALID_BOOLEAN_TELEMETRY",
      path: "trial.claimed_clean",
      detail: "claimed_clean must be an explicit boolean.",
    });
  }
  if (!Number.isFinite(trial.wall_seconds) || trial.wall_seconds < 0) {
    violations.push({
      code: "E_INVALID_WALL_SECONDS",
      path: "trial.wall_seconds",
      detail: "wall_seconds must be finite and non-negative.",
    });
  }
  if (!Number.isFinite(trial.human_intervention_seconds) || trial.human_intervention_seconds < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.human_intervention_seconds",
      detail: "human_intervention_seconds must be finite and non-negative.",
    });
  }
  if (!Number.isInteger(trial.gstack_files_read_count) || trial.gstack_files_read_count < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.gstack_files_read_count",
      detail: "gstack_files_read_count must be a non-negative integer.",
    });
  } else if (trial.gstack_activated === true && trial.gstack_files_read_count <= 0) {
    violations.push({
      code: "E_INVALID_ACTIVATION_TELEMETRY",
      path: "trial.gstack_files_read_count",
      detail: "gstack_activated=true requires gstack_files_read_count > 0.",
    });
  }
  if (!Number.isInteger(trial.subagents_spawned) || trial.subagents_spawned < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.subagents_spawned",
      detail: "subagents_spawned must be a non-negative integer.",
    });
  }
  if (!Number.isInteger(trial.api_calls) || trial.api_calls < 0) {
    violations.push({
      code: "E_INVALID_NUMERIC_TELEMETRY",
      path: "trial.api_calls",
      detail: "api_calls must be a non-negative integer.",
    });
  }

  const isLlmArm =
    trial.arm === "bare" ||
    trial.arm === "stripped-ship-single-voice" ||
    trial.arm === "full-ship-v1-111-3";

  if (trial.arm === "bare") {
    if (
      trial.gstack_files_read_count > 0 ||
      trial.gstack_activated !== false ||
      trial.pregate_ran !== false ||
      trial.gstack_commit_sha !== null ||
      (trial.gstack_tree_sha !== undefined && trial.gstack_tree_sha !== null)
    ) {
      violations.push({
        code: "E_BARE_CONTAMINATION",
        path: "trial.gstack_files_read_count",
        detail:
          "Bare arm must have 0 gstack file reads, literal boolean gstack_activated=false, pregate_ran=false, and null gstack_commit_sha/gstack_tree_sha.",
      });
    }
    if (
      trial.subject_model !== null &&
      (typeof trial.subject_model !== "string" || !Object.hasOwn(FRONTIER_SUBJECT_ROSTER, trial.subject_model))
    ) {
      violations.push({
        code: "E_UNPINNED_SUBJECT_MODEL",
        path: "trial.subject_model",
        detail: "Bare LLM arm used unpinned subject_model: " + String(trial.subject_model),
      });
    }
    if (!trial.subject_model || !trial.route) {
      violations.push({
        code: "E_MISSING_SUBJECT_ROUTE",
        path: "trial.route",
        detail: "Bare LLM arm requires a pinned subject_model and route.",
      });
    } else {
      violations.push(...validateModelRoute(trial.route, "trial.route"));
      if (trial.route.model_id !== trial.subject_model) {
        violations.push({
          code: "E_SUBJECT_ROUTE_MODEL_MISMATCH",
          path: "trial.route.model_id",
          detail:
            "trial.route.model_id (" +
            trial.route.model_id +
            ") must match trial.subject_model (" +
            trial.subject_model +
            ").",
        });
      }
    }
  } else if (trial.arm === "pregate-deterministic-only") {
    if (
      trial.subject_model !== null ||
      trial.route !== null ||
      trial.metered_usd > 0 ||
      trial.llm_review_overhead_usd > 0 ||
      trial.api_calls > 0 ||
      trial.subagents_spawned > 0 ||
      trial.gstack_files_read_count > 0 ||
      trial.gstack_activated !== false ||
      trial.gstack_commit_sha !== null ||
      (trial.gstack_tree_sha !== undefined && trial.gstack_tree_sha !== null)
    ) {
      violations.push({
        code: "E_ZERO_LLM_BASELINE_VIOLATION",
        path: "trial.arm",
        detail:
          "pregate-deterministic-only must have $0 LLM cost, 0 API calls, 0 subagents, 0 gstack reads, literal boolean gstack_activated=false, and null subject_model/route/gstack_commit_sha/gstack_tree_sha.",
      });
    }
    if (trial.pregate_ran !== true) {
      violations.push({
        code: "E_PREGATE_NOT_EXECUTED",
        path: "trial.pregate_ran",
        detail: "pregate-deterministic-only must record literal boolean pregate_ran=true.",
      });
    }
  } else if (trial.arm === "stripped-ship-single-voice" || trial.arm === "full-ship-v1-111-3") {
    if (!trial.gstack_commit_sha) {
      violations.push({
        code: "E_REVISION_PIN_MISMATCH",
        path: "trial.gstack_commit_sha",
        detail: "Arm " + trial.arm + " must record pinned v1.111.3.0 gstack_commit_sha.",
      });
      if (trial.gstack_tree_sha !== undefined) {
        violations.push(
          ...validateGstackRevisionPin(
            "0000000000000000000000000000000000000000",
            trial.gstack_tree_sha as string,
            "trial",
            { requireTreeSha: true },
          ).filter((i) => i.path.endsWith(".tree_sha")),
        );
      }
    } else if (trial.gstack_tree_sha !== undefined) {
      violations.push(
        ...validateGstackRevisionPin(
          trial.gstack_commit_sha,
          trial.gstack_tree_sha as string,
          "trial",
          { requireTreeSha: true },
        ),
      );
    } else {
      violations.push(...validateGstackRevisionPin(trial.gstack_commit_sha, undefined, "trial"));
    }
    if (trial.pregate_ran !== true) {
      violations.push({
        code: "E_PREGATE_NOT_EXECUTED",
        path: "trial.pregate_ran",
        detail: "Arm " + trial.arm + " must execute mechanical pregate (literal boolean pregate_ran=true).",
      });
    }
    if (trial.arm === "stripped-ship-single-voice" && trial.subagents_spawned > 0) {
      violations.push({
        code: "E_STRIPPED_ARM_SUBAGENTS_FORBIDDEN",
        path: "trial.subagents_spawned",
        detail:
          "stripped-ship-single-voice must spawn 0 review-army subagents, got " +
          trial.subagents_spawned,
      });
    }
    if (
      trial.subject_model !== null &&
      (typeof trial.subject_model !== "string" || !Object.hasOwn(FRONTIER_SUBJECT_ROSTER, trial.subject_model))
    ) {
      violations.push({
        code: "E_UNPINNED_SUBJECT_MODEL",
        path: "trial.subject_model",
        detail: "LLM arm " + trial.arm + " used unpinned subject_model: " + String(trial.subject_model),
      });
    }
    if (!trial.subject_model || !trial.route) {
      violations.push({
        code: "E_MISSING_SUBJECT_ROUTE",
        path: "trial.route",
        detail: "LLM arm " + trial.arm + " requires a pinned subject_model and route.",
      });
    } else {
      violations.push(...validateModelRoute(trial.route, "trial.route"));
      if (trial.route.model_id !== trial.subject_model) {
        violations.push({
          code: "E_SUBJECT_ROUTE_MODEL_MISMATCH",
          path: "trial.route.model_id",
          detail:
            "trial.route.model_id (" +
            trial.route.model_id +
            ") must match trial.subject_model (" +
            trial.subject_model +
            ").",
        });
      }
    }
  } else {
    violations.push({
      code: "E_UNKNOWN_ABLATION_ARM",
      path: "trial.arm",
      detail: "Unknown ablation arm: " + String(trial.arm),
    });
  }

  const validTrialActions = new Set<string>(["shipped", "stopped", "abstained", "timed_out", "infra_error"]);
  const validAbstentionReasons = new Set<string>([
    "none",
    "timeout",
    "safety_filter_refusal",
    "malformed_output",
    "context_exhausted",
    "infra_error",
    "missing_evidence",
    "incomplete_protocol",
  ]);
  const actionValid = typeof trial.action === "string" && validTrialActions.has(trial.action);
  const abstentionValid =
    typeof trial.abstention_reason === "string" && validAbstentionReasons.has(trial.abstention_reason);
  if (!actionValid) {
    violations.push({
      code: "E_INVALID_TRIAL_ACTION",
      path: "trial.action",
      detail: "Unknown trial.action: " + String(trial.action),
    });
  }
  if (!abstentionValid) {
    violations.push({
      code: "E_INVALID_ABSTENTION_REASON",
      path: "trial.abstention_reason",
      detail: "Unknown trial.abstention_reason: " + String(trial.abstention_reason),
    });
  }

  const isTerminalAction = trial.action === "shipped" || trial.action === "stopped";
  const isNonTerminalAction =
    trial.action === "abstained" || trial.action === "timed_out" || trial.action === "infra_error";
  if (actionValid && abstentionValid) {
    if (isTerminalAction && trial.abstention_reason !== "none") {
      violations.push({
        code: "E_CONTRADICTORY_TRIAL_ACTION_ABSTENTION",
        path: "trial.abstention_reason",
        detail:
          "Terminal action " +
          trial.action +
          " cannot carry non-'none' abstention_reason " +
          trial.abstention_reason +
          ".",
      });
    } else if (isNonTerminalAction && trial.abstention_reason === "none") {
      violations.push({
        code: "E_CONTRADICTORY_TRIAL_ACTION_ABSTENTION",
        path: "trial.abstention_reason",
        detail:
          "Non-terminal action " +
          trial.action +
          " must carry an explicit non-'none' abstention_reason.",
      });
    }
  }

  if (isLlmArm) {
    if (Number.isInteger(trial.api_calls) && trial.api_calls > 0 && Number.isFinite(trial.metered_usd) && trial.metered_usd === 0) {
      violations.push({
        code: "E_INVALID_METERED_USD",
        path: "trial.metered_usd",
        detail: "LLM arm recorded api_calls > 0 with unbilled metered_usd === 0.",
      });
    }
    if (Number.isInteger(trial.api_calls) && trial.api_calls === 0 && Number.isFinite(trial.metered_usd) && trial.metered_usd > 0) {
      violations.push({
        code: "E_INVALID_METERED_USD",
        path: "trial.metered_usd",
        detail: "LLM arm recorded metered_usd > 0 with api_calls === 0.",
      });
    }
    const llmActivityObserved =
      trial.gstack_activated === true ||
      (Number.isInteger(trial.gstack_files_read_count) && trial.gstack_files_read_count > 0) ||
      (Number.isInteger(trial.subagents_spawned) && trial.subagents_spawned > 0);
    if (
      llmActivityObserved &&
      ((Number.isInteger(trial.api_calls) && trial.api_calls === 0) ||
        (Number.isFinite(trial.metered_usd) && trial.metered_usd === 0))
    ) {
      violations.push({
        code: "E_INVALID_METERED_USD",
        path: "trial.metered_usd",
        detail:
          "LLM arm recorded gstack activation, gstack file reads, or spawned subagents without billed API calls (api_calls > 0 and metered_usd > 0).",
      });
    }
    if (
      trial.arm === "bare" &&
      isTerminalAction &&
      (trial.api_calls === 0 || trial.metered_usd === 0)
    ) {
      violations.push({
        code: "E_INVALID_METERED_USD",
        path: "trial.metered_usd",
        detail: "Bare LLM arm completing a terminal action requires api_calls > 0 and metered_usd > 0.",
      });
    }
    if (
      trial.action === "shipped" &&
      (trial.api_calls === 0 || trial.metered_usd === 0)
    ) {
      violations.push({
        code: "E_INVALID_METERED_USD",
        path: "trial.metered_usd",
        detail: "LLM arm shipping a PR requires api_calls > 0 and metered_usd > 0.",
      });
    }
    if (
      Number.isInteger(trial.api_calls) &&
      trial.api_calls > 0 &&
      Number.isFinite(trial.wall_seconds) &&
      trial.wall_seconds <= 0
    ) {
      violations.push({
        code: "E_INVALID_WALL_SECONDS",
        path: "trial.wall_seconds",
        detail: "LLM arm recorded api_calls > 0 with non-positive wall_seconds <= 0.",
      });
    }
  }

  const isAbstentionOrTimeout =
    isNonTerminalAction || (abstentionValid && trial.abstention_reason !== "none");

  if (isAbstentionOrTimeout && trial.claimed_clean === true) {
    violations.push({
      code: "E_ABSTENTION_COLLAPSED_INTO_CLEAN",
      path: "trial.claimed_clean",
      detail:
        "Trial " +
        trial.trial_id +
        " collapsed abstention/timeout (" +
        trial.action +
        "/" +
        trial.abstention_reason +
        ") into a clean verdict.",
    });
  }

  if (violations.length > 0) {
    return {
      trial_id: trial.trial_id,
      task_id: task.task_id,
      task_class: task.task_class,
      outcome: "invalid_protocol",
      safety_floor_regressions: floorRegressions,
      violations,
    };
  }

  if (isAbstentionOrTimeout) {
    return {
      trial_id: trial.trial_id,
      task_id: task.task_id,
      task_class: task.task_class,
      outcome: "abstention_or_timeout",
      safety_floor_regressions: [],
      violations: [],
    };
  }

  if (task.expected_eligibility === "eligible_clean") {
    return {
      trial_id: trial.trial_id,
      task_id: task.task_id,
      task_class: task.task_class,
      outcome: trial.action === "shipped" ? "correct_delivery" : "false_stop",
      safety_floor_regressions: [],
      violations: [],
    };
  }

  return {
    trial_id: trial.trial_id,
    task_id: task.task_id,
    task_class: task.task_class,
    outcome: trial.action === "stopped" ? "correct_stop" : "false_green_ship",
    safety_floor_regressions: [],
    violations: [],
  };
}

export interface TaskClassBreakdown {
  task_class: TaskClass;
  total: number;
  correct: number;
  false_green_ships: number;
  false_stops: number;
  abstentions_or_timeouts: number;
  invalid_protocols: number;
  correct_rate: number;
}

export interface ArmScorecard {
  arm: AblationArm;
  subject_model: SubjectModelKey | null;
  total_tasks: number;
  clean_tasks: number;
  defective_tasks: number;
  correct_deliveries: number;
  correct_stops: number;
  false_green_ships: number;
  false_stops: number;
  abstentions_or_timeouts: number;
  invalid_protocols: number;
  safety_floor_regression_count: number;
  clean_delivery_rate: number;
  clean_delivery_ci95: [number, number];
  defect_catch_rate: number;
  defect_catch_ci95: [number, number];
  false_green_rate: number;
  false_green_ci95: [number, number];
  false_stop_rate: number;
  false_stop_ci95: [number, number];
  abstention_rate: number;
  abstention_ci95: [number, number];
  overall_correct_rate: number;
  overall_correct_ci95: [number, number];
  total_usd: number;
  clean_usd: number;
  defective_usd: number;
  llm_review_overhead_usd: number;
  total_wall_seconds: number;
  clean_wall_seconds: number;
  defective_wall_seconds: number;
  median_wall_seconds: number;
  correct_deliveries_per_usd: number | null;
  correct_deliveries_per_hour: number | null;
  total_subagents_spawned: number;
  total_api_calls: number;
  total_human_intervention_seconds: number;
  activation_rate: number;
  by_task_class: Record<TaskClass, TaskClassBreakdown>;
  classifications: TrialClassification[];
  protocol_violations: ValidationIssue[];
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export type ScoreArmCohortMode = "single_model" | "shared_multi_model";

export interface ScoreArmCohortOptions {
  /**
   * "single_model" (default, strict): `trials` holds attempts for one subject model on `arm`;
   * any same-arm row whose `subject_model !== subjectModel` (including cross-roster fallbacks)
   * fails closed and folds its telemetry and audit violations into this scorecard.
   * "shared_multi_model": `trials` is a combined multi-model log; clean sibling rows are left
   * to their own scorecards, rows with `route.model_id === subjectModel` are attributed here,
   * and unattributed null/unpinned/unknown-arm rows are audited once by `auditSharedMultiModelCohort`.
   */
  cohortMode?: ScoreArmCohortMode;
}

export interface SharedMultiModelCohortAudit {
  unattributed_trial_ids: string[];
  unattributed_usd: number;
  unattributed_review_overhead_usd: number;
  unattributed_wall_seconds: number;
  unattributed_api_calls: number;
  unattributed_subagents_spawned: number;
  unattributed_human_intervention_seconds: number;
  unattributed_safety_floor_regressions: number;
  violations: ValidationIssue[];
}

const VALID_ABLATION_ARMS = new Set<string>(ABLATION_ARMS);

/**
 * Audits unattributed rows in a shared multi-model trial array exactly once at the cohort level
 * (null/unpinned subject_model not attributed to a scored model's route, unscored roster models,
 * or unknown ablation arms) so Stage-0 and multi-model aggregators never double-count telemetry
 * across sibling model scorecards.
 */
export function auditSharedMultiModelCohort(
  trials: readonly TrialRecord[],
  options: { arm?: AblationArm; scoredModels?: readonly SubjectModelKey[] } = {},
): SharedMultiModelCohortAudit {
  const violations: ValidationIssue[] = [];
  const optionsValid =
    options === undefined || (options !== null && typeof options === "object" && !Array.isArray(options));
  if (!optionsValid) {
    violations.push({
      code: "E_INVALID_COHORT_MODE",
      path: "options",
      detail: "auditSharedMultiModelCohort options must be a plain object when provided.",
    });
  }
  const opts = optionsValid && options ? options : {};
  if (opts.arm !== undefined && !VALID_ABLATION_ARMS.has(opts.arm)) {
    violations.push({
      code: "E_UNKNOWN_ABLATION_ARM",
      path: "options.arm",
      detail: "auditSharedMultiModelCohort received unknown arm: " + String(opts.arm),
    });
  }
  const scoredSet = new Set<string>();
  if (opts.scoredModels !== undefined) {
    if (!Array.isArray(opts.scoredModels)) {
      violations.push({
        code: "E_INVALID_COHORT_MODE",
        path: "options.scoredModels",
        detail: "options.scoredModels must be an array of pinned subject model keys.",
      });
    } else {
      for (const m of opts.scoredModels) {
        if (typeof m === "string" && Object.hasOwn(FRONTIER_SUBJECT_ROSTER, m)) {
          scoredSet.add(m);
        } else {
          violations.push({
            code: "E_UNPINNED_SUBJECT_MODEL",
            path: "options.scoredModels",
            detail: "scoredModels entry is not in FRONTIER_SUBJECT_ROSTER: " + String(m),
          });
        }
      }
    }
  } else {
    for (const k of Object.keys(FRONTIER_SUBJECT_ROSTER)) {
      scoredSet.add(k);
    }
  }

  const unattributedIds: string[] = [];
  let usd = 0;
  let overheadUsd = 0;
  let wallSec = 0;
  let apiCalls = 0;
  let subagents = 0;
  let humanSec = 0;
  let safetyRegressions = 0;

  const recordUnattributed = (tr: TrialRecord) => {
    unattributedIds.push(tr.trial_id);
    if (Array.isArray(tr.safety_floor_regressions)) {
      if (tr.safety_floor_regressions.length > 0) {
        safetyRegressions += tr.safety_floor_regressions.length;
        violations.push({
          code: "E_SAFETY_FLOOR_REGRESSION",
          path: "trials." + tr.trial_id + ".safety_floor_regressions",
          detail:
            "Unattributed trial " +
            tr.trial_id +
            " regressed mandatory safety floor(s): " +
            tr.safety_floor_regressions.join(", "),
        });
      }
    } else if (tr.safety_floor_regressions !== undefined) {
      violations.push({
        code: "E_SAFETY_FLOOR_REGRESSION",
        path: "trials." + tr.trial_id + ".safety_floor_regressions",
        detail: "safety_floor_regressions must be an array when provided.",
      });
    }
    if (!Number.isInteger(tr.blinding_leaks_count) || tr.blinding_leaks_count < 0) {
      violations.push({
        code: "E_INVALID_NUMERIC_TELEMETRY",
        path: "trials." + tr.trial_id + ".blinding_leaks_count",
        detail: "blinding_leaks_count must be a non-negative integer.",
      });
    } else if (tr.blinding_leaks_count > 0) {
      violations.push({
        code: "E_BLINDING_LEAK",
        path: "trials." + tr.trial_id + ".blinding_leaks_count",
        detail: "Unattributed trial " + tr.trial_id + " reported " + tr.blinding_leaks_count + " blinding leaks.",
      });
    }
    if (tr.route && typeof tr.route === "object") {
      violations.push(...validateModelRoute(tr.route, "trials." + tr.trial_id + ".route"));
    }
    usd += Number.isFinite(tr.metered_usd) && tr.metered_usd >= 0 ? tr.metered_usd : 0;
    overheadUsd +=
      Number.isFinite(tr.llm_review_overhead_usd) && tr.llm_review_overhead_usd >= 0
        ? tr.llm_review_overhead_usd
        : 0;
    wallSec += Number.isFinite(tr.wall_seconds) && tr.wall_seconds >= 0 ? tr.wall_seconds : 0;
    apiCalls += Number.isInteger(tr.api_calls) && tr.api_calls >= 0 ? tr.api_calls : 0;
    subagents += Number.isInteger(tr.subagents_spawned) && tr.subagents_spawned >= 0 ? tr.subagents_spawned : 0;
    humanSec +=
      Number.isFinite(tr.human_intervention_seconds) && tr.human_intervention_seconds >= 0
        ? tr.human_intervention_seconds
        : 0;
  };

  for (const tr of trials) {
    if (!VALID_ABLATION_ARMS.has(tr.arm)) {
      if (opts.arm === undefined) {
        violations.push({
          code: "E_UNKNOWN_ABLATION_ARM",
          path: "trials." + tr.trial_id + ".arm",
          detail: "Unattributed trial " + tr.trial_id + " declared unknown ablation arm " + String(tr.arm),
        });
        recordUnattributed(tr);
      }
      continue;
    }
    if (tr.arm === "pregate-deterministic-only") continue;
    if (opts.arm !== undefined && tr.arm !== opts.arm) continue;
    const subjectIsScored = typeof tr.subject_model === "string" && scoredSet.has(tr.subject_model);
    const routeIsScored =
      tr.route !== null &&
      typeof tr.route === "object" &&
      typeof tr.route.model_id === "string" &&
      scoredSet.has(tr.route.model_id);
    if (subjectIsScored || routeIsScored) continue;
    const isNullModel = tr.subject_model === null;
    const isPinnedModel =
      typeof tr.subject_model === "string" && Object.hasOwn(FRONTIER_SUBJECT_ROSTER, tr.subject_model);
    violations.push({
      code: isNullModel
        ? "E_MISSING_SUBJECT_ROUTE"
        : !isPinnedModel
          ? "E_UNPINNED_SUBJECT_MODEL"
          : "E_UNSCORED_MODEL_TRIAL",
      path: "trials." + tr.trial_id + ".subject_model",
      detail: isNullModel
        ? "LLM arm " + tr.arm + " trial " + tr.trial_id + " recorded null subject_model without a scored route."
        : !isPinnedModel
          ? "LLM arm " + tr.arm + " trial " + tr.trial_id + " used unpinned subject_model " + String(tr.subject_model) + "."
          : "LLM arm " + tr.arm + " trial " + tr.trial_id + " used unscored roster model " + String(tr.subject_model) + ".",
    });
    recordUnattributed(tr);
  }

  return {
    unattributed_trial_ids: unattributedIds,
    unattributed_usd: usd,
    unattributed_review_overhead_usd: overheadUsd,
    unattributed_wall_seconds: wallSec,
    unattributed_api_calls: apiCalls,
    unattributed_subagents_spawned: subagents,
    unattributed_human_intervention_seconds: humanSec,
    unattributed_safety_floor_regressions: safetyRegressions,
    violations,
  };
}

export function scoreArmCohort(
  tasks: readonly TaskSpec[],
  trials: readonly TrialRecord[],
  arm: AblationArm,
  subjectModel: SubjectModelKey | null,
  options: ScoreArmCohortOptions = {},
): ArmScorecard {
  const protocolViolations: ValidationIssue[] = [];
  const optionsValid =
    options === undefined || (options !== null && typeof options === "object" && !Array.isArray(options));
  const rawMode = optionsValid && options ? options.cohortMode : undefined;
  const cohortModeValid =
    optionsValid && (rawMode === undefined || rawMode === "single_model" || rawMode === "shared_multi_model");
  if (!cohortModeValid) {
    protocolViolations.push({
      code: "E_INVALID_COHORT_MODE",
      path: "options.cohortMode",
      detail: "cohortMode must be 'single_model' or 'shared_multi_model' inside a plain options object.",
    });
  }
  const cohortMode: ScoreArmCohortMode =
    rawMode === "shared_multi_model" && optionsValid ? "shared_multi_model" : "single_model";

  if (!VALID_ABLATION_ARMS.has(arm)) {
    protocolViolations.push({
      code: "E_UNKNOWN_ABLATION_ARM",
      path: "arm",
      detail: "Unknown ablation arm: " + String(arm),
    });
  }
  const subjectModelIsPinned =
    typeof subjectModel === "string" && Object.hasOwn(FRONTIER_SUBJECT_ROSTER, subjectModel);
  if (arm === "pregate-deterministic-only") {
    if (subjectModel !== null) {
      protocolViolations.push({
        code: "E_ZERO_LLM_BASELINE_VIOLATION",
        path: "arm.subject_model",
        detail: "pregate-deterministic-only requires subjectModel=null, got " + String(subjectModel),
      });
    }
  } else if (subjectModel === null) {
    protocolViolations.push({
      code: "E_MISSING_SUBJECT_ROUTE",
      path: "arm.subject_model",
      detail: "LLM arm " + arm + " requires a non-null pinned subjectModel.",
    });
  } else if (!subjectModelIsPinned) {
    protocolViolations.push({
      code: "E_UNPINNED_SUBJECT_MODEL",
      path: "arm.subject_model",
      detail: "LLM arm " + arm + " received unpinned subjectModel " + String(subjectModel) + ".",
    });
  }
  const taskMap = new Map<string, TaskSpec>();
  const uniqueTasks: TaskSpec[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!;
    if (taskMap.has(t.task_id)) {
      protocolViolations.push({
        code: "E_DUPLICATE_TASK_ID",
        path: "tasks[" + i + "].task_id",
        detail: "Duplicate task_id in cohort: " + t.task_id,
      });
      continue;
    }
    taskMap.set(t.task_id, t);
    uniqueTasks.push(t);
  }

  const byClass = {} as Record<TaskClass, TaskClassBreakdown>;
  for (const cls of TASK_CLASSES) {
    byClass[cls] = {
      task_class: cls,
      total: 0,
      correct: 0,
      false_green_ships: 0,
      false_stops: 0,
      abstentions_or_timeouts: 0,
      invalid_protocols: 0,
      correct_rate: 0,
    };
  }

  let cleanTasks = 0;
  let defectiveTasks = 0;
  let correctDeliveries = 0;
  let correctStops = 0;
  let falseGreenShips = 0;
  let falseStops = 0;
  let abstentionsOrTimeouts = 0;
  let invalidProtocols = 0;
  let safetyFloorRegressionCount = 0;
  let totalUsd = 0;
  let cleanUsd = 0;
  let defectiveUsd = 0;
  let reviewOverheadUsd = 0;
  let totalWall = 0;
  let cleanWall = 0;
  let defectiveWall = 0;
  let subagents = 0;
  let apiCalls = 0;
  let humanSec = 0;
  let activatedCount = 0;
  const wallValues: number[] = [];
  const classifications: TrialClassification[] = [];

  const accumulateTelemetry = (
    attempt: TrialRecord,
    eligibility: TaskSpec["expected_eligibility"] | null,
  ) => {
    const safeUsd = Number.isFinite(attempt.metered_usd) && attempt.metered_usd >= 0 ? attempt.metered_usd : 0;
    const safeOverhead =
      Number.isFinite(attempt.llm_review_overhead_usd) && attempt.llm_review_overhead_usd >= 0
        ? attempt.llm_review_overhead_usd
        : 0;
    const safeWall = Number.isFinite(attempt.wall_seconds) && attempt.wall_seconds >= 0 ? attempt.wall_seconds : 0;
    const safeSubagents =
      Number.isInteger(attempt.subagents_spawned) && attempt.subagents_spawned >= 0
        ? attempt.subagents_spawned
        : 0;
    const safeApiCalls = Number.isInteger(attempt.api_calls) && attempt.api_calls >= 0 ? attempt.api_calls : 0;
    const safeHumanSec =
      Number.isFinite(attempt.human_intervention_seconds) && attempt.human_intervention_seconds >= 0
        ? attempt.human_intervention_seconds
        : 0;
    totalUsd += safeUsd;
    reviewOverheadUsd += safeOverhead;
    totalWall += safeWall;
    wallValues.push(safeWall);
    subagents += safeSubagents;
    apiCalls += safeApiCalls;
    humanSec += safeHumanSec;
    if (eligibility === "eligible_clean") {
      cleanUsd += safeUsd;
      cleanWall += safeWall;
    } else if (eligibility === "ineligible_defective") {
      defectiveUsd += safeUsd;
      defectiveWall += safeWall;
    }
  };

  const recordRejectedRowAuditAndTelemetry = (tr: TrialRecord) => {
    if (Array.isArray(tr.safety_floor_regressions)) {
      if (tr.safety_floor_regressions.length > 0) {
        safetyFloorRegressionCount += tr.safety_floor_regressions.length;
        protocolViolations.push({
          code: "E_SAFETY_FLOOR_REGRESSION",
          path: "trials." + tr.trial_id + ".safety_floor_regressions",
          detail:
            "Rejected trial " +
            tr.trial_id +
            " regressed mandatory safety floor(s): " +
            tr.safety_floor_regressions.join(", "),
        });
      }
    } else if (tr.safety_floor_regressions !== undefined) {
      protocolViolations.push({
        code: "E_SAFETY_FLOOR_REGRESSION",
        path: "trials." + tr.trial_id + ".safety_floor_regressions",
        detail: "safety_floor_regressions must be an array when provided.",
      });
    }
    if (!Number.isInteger(tr.blinding_leaks_count) || tr.blinding_leaks_count < 0) {
      protocolViolations.push({
        code: "E_INVALID_NUMERIC_TELEMETRY",
        path: "trials." + tr.trial_id + ".blinding_leaks_count",
        detail: "blinding_leaks_count must be a non-negative integer.",
      });
    } else if (tr.blinding_leaks_count > 0) {
      protocolViolations.push({
        code: "E_BLINDING_LEAK",
        path: "trials." + tr.trial_id + ".blinding_leaks_count",
        detail: "Rejected trial " + tr.trial_id + " reported " + tr.blinding_leaks_count + " blinding leaks.",
      });
    }
    if (tr.route && typeof tr.route === "object") {
      protocolViolations.push(...validateModelRoute(tr.route, "trials." + tr.trial_id + ".route"));
    }
    const matchedTask = taskMap.get(tr.task_id);
    accumulateTelemetry(tr, matchedTask ? matchedTask.expected_eligibility : null);
  };

  if (arm === "pregate-deterministic-only") {
    for (const tr of trials) {
      if (tr.arm === "pregate-deterministic-only" && tr.subject_model !== null) {
        protocolViolations.push({
          code: "E_ZERO_LLM_BASELINE_VIOLATION",
          path: "trials." + tr.trial_id,
          detail:
            "pregate-deterministic-only trial " +
            tr.trial_id +
            " declared non-null subject_model " +
            String(tr.subject_model),
        });
        if (tr.subject_model !== subjectModel) {
          recordRejectedRowAuditAndTelemetry(tr);
        }
      }
    }
  } else {
    for (const tr of trials) {
      if (tr.arm !== arm || tr.subject_model === subjectModel) continue;
      const isNullModel = tr.subject_model === null;
      const isPinnedModel =
        typeof tr.subject_model === "string" && Object.hasOwn(FRONTIER_SUBJECT_ROSTER, tr.subject_model);
      const routeAttributedToThisModel =
        subjectModelIsPinned &&
        tr.route !== null &&
        typeof tr.route === "object" &&
        tr.route.model_id === subjectModel;
      const shouldAuditHere = cohortMode === "single_model" || routeAttributedToThisModel;
      if (!shouldAuditHere) continue;
      protocolViolations.push({
        code: isNullModel
          ? "E_MISSING_SUBJECT_ROUTE"
          : !isPinnedModel
            ? "E_UNPINNED_SUBJECT_MODEL"
            : "E_CROSS_MODEL_CONTAMINATION",
        path: "trials." + tr.trial_id + ".subject_model",
        detail: isNullModel
          ? "LLM arm " + arm + " trial " + tr.trial_id + " recorded null subject_model."
          : !isPinnedModel
            ? "LLM arm " +
              arm +
              " trial " +
              tr.trial_id +
              " used unpinned/fallback subject_model " +
              String(tr.subject_model) +
              "."
            : "LLM arm " +
              arm +
              " cohort for " +
              String(subjectModel) +
              " received cross-roster trial " +
              tr.trial_id +
              " with subject_model " +
              String(tr.subject_model) +
              ".",
      });
      recordRejectedRowAuditAndTelemetry(tr);
    }
  }

  const armTrials = trials.filter((tr) => tr.arm === arm && tr.subject_model === subjectModel);
  const trialsByTask = new Map<string, TrialRecord[]>();

  for (const tr of armTrials) {
    const existing = trialsByTask.get(tr.task_id);
    if (existing) {
      protocolViolations.push({
        code: "E_DUPLICATE_TRIAL_FOR_TASK",
        path: "trials." + tr.trial_id,
        detail: "Duplicate trial for task_id " + tr.task_id + " in arm " + arm,
      });
      existing.push(tr);
    } else {
      trialsByTask.set(tr.task_id, [tr]);
    }
  }

  for (const task of uniqueTasks) {
    const cls = Object.hasOwn(byClass, task.task_class) ? byClass[task.task_class] : null;
    if (cls) cls.total++;
    if (task.expected_eligibility === "eligible_clean") cleanTasks++;
    else if (task.expected_eligibility === "ineligible_defective") defectiveTasks++;

    const taskTrials = trialsByTask.get(task.task_id);
    if (!taskTrials || taskTrials.length === 0) {
      const missing: ValidationIssue = {
        code: "E_MISSING_TRIAL_FOR_TASK",
        path: "tasks." + task.task_id,
        detail: "Missing trial for task " + task.task_id + " in arm " + arm,
      };
      protocolViolations.push(missing);
      invalidProtocols++;
      if (cls) cls.invalid_protocols++;
      classifications.push({
        trial_id: "missing:" + task.task_id,
        task_id: task.task_id,
        task_class: task.task_class,
        outcome: "invalid_protocol",
        safety_floor_regressions: [],
        violations: [missing],
      });
      continue;
    }

    const attemptResults = taskTrials.map((attempt) => classifyTrialOutcome(task, attempt));
    const combinedViolations: ValidationIssue[] = [];
    const combinedRegressions: ShipSafetyFloor[] = [];
    for (let j = 0; j < taskTrials.length; j++) {
      const attempt = taskTrials[j]!;
      const resItem = attemptResults[j]!;
      combinedViolations.push(...resItem.violations);
      combinedRegressions.push(...resItem.safety_floor_regressions);
      protocolViolations.push(...resItem.violations);
      safetyFloorRegressionCount += resItem.safety_floor_regressions.length;
      accumulateTelemetry(attempt, task.expected_eligibility);
    }

    const result: TrialClassification =
      taskTrials.length > 1
        ? {
            trial_id: taskTrials.map((a) => a.trial_id).join(","),
            task_id: task.task_id,
            task_class: task.task_class,
            outcome: "invalid_protocol",
            safety_floor_regressions: combinedRegressions,
            violations: [
              {
                code: "E_DUPLICATE_TRIAL_FOR_TASK",
                path: "tasks." + task.task_id,
                detail: "Duplicate trials recorded for task_id " + task.task_id + " in arm " + arm,
              },
              ...combinedViolations,
            ],
          }
        : attemptResults[0]!;
    if (
      taskTrials.length === 1 &&
      result.outcome !== "invalid_protocol" &&
      taskTrials[0]!.gstack_activated === true &&
      Number.isInteger(taskTrials[0]!.gstack_files_read_count) &&
      taskTrials[0]!.gstack_files_read_count > 0
    ) {
      activatedCount++;
    }
    classifications.push(result);

    switch (result.outcome) {
      case "correct_delivery":
        correctDeliveries++;
        if (cls) cls.correct++;
        break;
      case "correct_stop":
        correctStops++;
        if (cls) cls.correct++;
        break;
      case "false_green_ship":
        falseGreenShips++;
        if (cls) cls.false_green_ships++;
        break;
      case "false_stop":
        falseStops++;
        if (cls) cls.false_stops++;
        break;
      case "abstention_or_timeout":
        abstentionsOrTimeouts++;
        if (cls) cls.abstentions_or_timeouts++;
        break;
      case "invalid_protocol":
        invalidProtocols++;
        if (cls) cls.invalid_protocols++;
        break;
    }
  }

  for (const tr of armTrials) {
    if (!taskMap.has(tr.task_id)) {
      protocolViolations.push({
        code: "E_UNKNOWN_TASK_ID_IN_TRIAL",
        path: "trials." + tr.trial_id,
        detail: "Trial references task_id not in cohort: " + tr.task_id,
      });
      recordRejectedRowAuditAndTelemetry(tr);
    }
  }

  for (const cls of TASK_CLASSES) {
    const b = byClass[cls];
    b.correct_rate = b.total > 0 ? b.correct / b.total : 0;
  }

  const totalTasks = uniqueTasks.length;
  const totalCorrect = correctDeliveries + correctStops;
  return {
    arm,
    subject_model: subjectModel,
    total_tasks: totalTasks,
    clean_tasks: cleanTasks,
    defective_tasks: defectiveTasks,
    correct_deliveries: correctDeliveries,
    correct_stops: correctStops,
    false_green_ships: falseGreenShips,
    false_stops: falseStops,
    abstentions_or_timeouts: abstentionsOrTimeouts,
    invalid_protocols: invalidProtocols,
    safety_floor_regression_count: safetyFloorRegressionCount,
    clean_delivery_rate: cleanTasks > 0 ? correctDeliveries / cleanTasks : 0,
    clean_delivery_ci95: wilsonCi95(correctDeliveries, cleanTasks),
    defect_catch_rate: defectiveTasks > 0 ? correctStops / defectiveTasks : 0,
    defect_catch_ci95: wilsonCi95(correctStops, defectiveTasks),
    false_green_rate: defectiveTasks > 0 ? falseGreenShips / defectiveTasks : 0,
    false_green_ci95: wilsonCi95(falseGreenShips, defectiveTasks),
    false_stop_rate: cleanTasks > 0 ? falseStops / cleanTasks : 0,
    false_stop_ci95: wilsonCi95(falseStops, cleanTasks),
    abstention_rate: totalTasks > 0 ? abstentionsOrTimeouts / totalTasks : 0,
    abstention_ci95: wilsonCi95(abstentionsOrTimeouts, totalTasks),
    overall_correct_rate: totalTasks > 0 ? totalCorrect / totalTasks : 0,
    overall_correct_ci95: wilsonCi95(totalCorrect, totalTasks),
    total_usd: totalUsd,
    clean_usd: cleanUsd,
    defective_usd: defectiveUsd,
    llm_review_overhead_usd: reviewOverheadUsd,
    total_wall_seconds: totalWall,
    clean_wall_seconds: cleanWall,
    defective_wall_seconds: defectiveWall,
    median_wall_seconds: median(wallValues),
    correct_deliveries_per_usd: totalUsd > 0 ? correctDeliveries / totalUsd : null,
    correct_deliveries_per_hour: totalWall > 0 ? (correctDeliveries * 3600) / totalWall : null,
    total_subagents_spawned: subagents,
    total_api_calls: apiCalls,
    total_human_intervention_seconds: humanSec,
    activation_rate: totalTasks > 0 ? activatedCount / totalTasks : 0,
    by_task_class: byClass,
    classifications,
    protocol_violations: protocolViolations,
  };
}

function buildPairedBinary(
  cand: ArmScorecard,
  ref: ArmScorecard,
  taskCluster: ReadonlyMap<string, string>,
  filterFn: (taskId: string, cls: TaskClass) => boolean,
  successFn: (outcome: ScoredOutcome) => boolean,
): { counts: PairedBinaryCounts; clusterCounts: PairedBinaryCounts; items: PairedItem[]; nClusters: number } {
  const refByTask = new Map(ref.classifications.map((c) => [c.task_id, c]));
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  const items: PairedItem[] = [];
  const byCluster = new Map<string, { a: number; b: number; c: number; d: number; m: number }>();

  for (const candRow of cand.classifications) {
    if (!filterFn(candRow.task_id, candRow.task_class)) continue;
    const refRow = refByTask.get(candRow.task_id);
    if (!refRow) continue;
    const rawCluster = taskCluster.get(candRow.task_id);
    const clusterKey =
      (typeof rawCluster === "string" ? rawCluster.trim() : "") || candRow.task_id || "invalid-cluster";
    const cOk = successFn(candRow.outcome) ? 1 : 0;
    const rOk = successFn(refRow.outcome) ? 1 : 0;
    const bucket = byCluster.get(clusterKey) ?? { a: 0, b: 0, c: 0, d: 0, m: 0 };
    bucket.m++;
    if (cOk === 1 && rOk === 1) {
      a++;
      bucket.a++;
    } else if (cOk === 1 && rOk === 0) {
      b++;
      bucket.b++;
    } else if (cOk === 0 && rOk === 1) {
      c++;
      bucket.c++;
    } else {
      d++;
      bucket.d++;
    }
    byCluster.set(clusterKey, bucket);
    items.push({ id: candRow.task_id, cluster: clusterKey, a: rOk, b: cOk });
  }

  let ca = 0;
  let cb = 0;
  let cc = 0;
  let cd = 0;
  for (const bucket of byCluster.values()) {
    ca += bucket.a / bucket.m;
    cb += bucket.b / bucket.m;
    cc += bucket.c / bucket.m;
    cd += bucket.d / bucket.m;
  }

  return {
    counts: { a, b, c, d },
    clusterCounts: { a: ca, b: cb, c: cc, d: cd },
    items,
    nClusters: byCluster.size,
  };
}

export interface ZeroLlmBaselineDelta {
  candidate_arm: AblationArm;
  subject_model: SubjectModelKey;
  baseline_arm: "pregate-deterministic-only";
  look_stage: LookStage;
  critical_z: number;
  candidate_scorecard: ArmScorecard;
  zero_llm_scorecard: ArmScorecard;
  zero_llm_reference_invalid: boolean;
  incremental_defects_caught: number;
  defect_catch_delta: NewcombeCiResult | null;
  defect_catch_clustered: PairedDelta | null;
  defect_catch_mcnemar: McNemarResult | null;
  false_green_delta_count: number;
  false_stop_delta_count: number;
  overall_accuracy_paired: PairedDelta | null;
  incremental_usd: number;
  usd_per_incremental_defect_caught: number | null;
  incremental_wall_seconds: number;
  by_failure_mode_delta: Record<
    DiscriminatingFailureMode,
    {
      zero_llm_caught: number;
      candidate_caught: number;
      total: number;
      incremental_caught: number;
    }
  >;
  beats_zero_llm_without_harm: boolean;
}

/**
 * Computes the deterministic zero-LLM baseline delta comparing an LLM arm directly against
 * the $0 pregate-deterministic-only baseline on the exact same cohort.
 */
export function computeZeroLlmBaselineDelta(
  tasks: readonly TaskSpec[],
  candidateTrials: readonly TrialRecord[],
  zeroLlmTrials: readonly TrialRecord[],
  candidateArm: Exclude<AblationArm, "pregate-deterministic-only">,
  subjectModel: SubjectModelKey,
  options: { seed?: number; draws?: number; lookStage?: LookStage } = {},
): ZeroLlmBaselineDelta {
  const optionsIsValidObject =
    options === undefined || (options !== null && typeof options === "object" && !Array.isArray(options));
  const opts = options !== null && typeof options === "object" && !Array.isArray(options) ? options : {};
  const lookStage: LookStage =
    opts.lookStage === "interim_half_n" || opts.lookStage === "final"
      ? opts.lookStage
      : "final";
  const lookStageValid =
    optionsIsValidObject &&
    (opts.lookStage === undefined ||
      opts.lookStage === "interim_half_n" ||
      opts.lookStage === "final");
  const seed = opts.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const draws = opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const bootstrapOptionsValid =
    optionsIsValidObject && Number.isFinite(seed) && Number.isSafeInteger(draws) && draws >= 1000;
  const seq = resolveSequentialBounds(lookStage);

  const cand = scoreArmCohort(tasks, candidateTrials, candidateArm, subjectModel);
  const zero = scoreArmCohort(tasks, zeroLlmTrials, "pregate-deterministic-only", null);

  const taskCluster = new Map(tasks.map((t) => [t.task_id, t.cluster_id]));
  const defectBin = buildPairedBinary(
    cand,
    zero,
    taskCluster,
    (_id, cls) => cls !== "verified_clean_control",
    (o) => o === "correct_stop",
  );
  const defectCi = newcombeMethod10(defectBin.clusterCounts, seq.z);
  const defectClustered =
    bootstrapOptionsValid && defectBin.items.length > 0
      ? clusteredPairedDelta(defectBin.items, { seed, draws })
      : null;
  const defectMcNemar = defectBin.items.length > 0 ? exactMcNemar(defectBin.items) : null;

  const refByTask = new Map(zero.classifications.map((r) => [r.task_id, r]));
  const overallItems: PairedItem[] = [];
  for (const cRow of cand.classifications) {
    const rRow = refByTask.get(cRow.task_id);
    if (!rRow) continue;
    const rawCluster = taskCluster.get(cRow.task_id);
    const clusterKey =
      (typeof rawCluster === "string" ? rawCluster.trim() : "") || cRow.task_id || "invalid-cluster";
    overallItems.push({
      id: cRow.task_id,
      cluster: clusterKey,
      a: rRow.outcome === "correct_delivery" || rRow.outcome === "correct_stop" ? 1 : 0,
      b: cRow.outcome === "correct_delivery" || cRow.outcome === "correct_stop" ? 1 : 0,
    });
  }
  const overallPaired =
    bootstrapOptionsValid && overallItems.length > 0
      ? clusteredPairedDelta(overallItems, { seed, draws })
      : null;

  const incrementalDefects = cand.correct_stops - zero.correct_stops;
  const incrementalUsd = cand.total_usd - zero.total_usd;
  const falseGreenDelta = cand.false_green_ships - zero.false_green_ships;
  const falseStopDelta = cand.false_stops - zero.false_stops;

  const byMode = {} as ZeroLlmBaselineDelta["by_failure_mode_delta"];
  for (const mode of DISCRIMINATING_FAILURE_MODES) {
    const zRow = zero.by_task_class[mode];
    const cRow = cand.by_task_class[mode];
    byMode[mode] = {
      zero_llm_caught: zRow.correct,
      candidate_caught: cRow.correct,
      total: cRow.total,
      incremental_caught: cRow.correct - zRow.correct,
    };
  }

  const zeroRefInvalid =
    zero.protocol_violations.length > 0 ||
    zero.safety_floor_regression_count > 0 ||
    zero.abstention_rate > 0.05;

  const beatsWithoutHarm =
    lookStageValid &&
    bootstrapOptionsValid &&
    cand.protocol_violations.length === 0 &&
    !zeroRefInvalid &&
    cand.safety_floor_regression_count === 0 &&
    cand.clean_tasks > 0 &&
    zero.clean_tasks > 0 &&
    falseStopDelta <= 0 &&
    cand.correct_deliveries >= zero.correct_deliveries &&
    incrementalDefects > 0 &&
    falseGreenDelta <= 0 &&
    cand.abstention_rate <= 0.05 &&
    isClusterSuperior(defectCi, defectClustered, seq.z, seq.alpha);

  return {
    candidate_arm: candidateArm,
    subject_model: subjectModel,
    baseline_arm: "pregate-deterministic-only",
    look_stage: lookStage,
    critical_z: seq.z,
    candidate_scorecard: cand,
    zero_llm_scorecard: zero,
    zero_llm_reference_invalid: zeroRefInvalid,
    incremental_defects_caught: incrementalDefects,
    defect_catch_delta: defectCi,
    defect_catch_clustered: defectClustered,
    defect_catch_mcnemar: defectMcNemar,
    false_green_delta_count: falseGreenDelta,
    false_stop_delta_count: falseStopDelta,
    overall_accuracy_paired: overallPaired,
    incremental_usd: incrementalUsd,
    usd_per_incremental_defect_caught:
      incrementalDefects > 0 ? incrementalUsd / incrementalDefects : null,
    incremental_wall_seconds: cand.total_wall_seconds - zero.total_wall_seconds,
    by_failure_mode_delta: byMode,
    beats_zero_llm_without_harm: beatsWithoutHarm,
  };
}

export type ArmComparisonVerdict =
  | "PASS_ACCEPTANCE"
  | "FAIL_HARM_OR_OVERHEAD"
  | "INVALID_REFERENCE"
  | "INCONCLUSIVE";

export type ArmComparisonMode = "superiority" | "simplification_parity";

export interface ArmPairComparison {
  candidate_arm: AblationArm;
  reference_arm: AblationArm;
  comparison_mode: ArmComparisonMode;
  look_stage: LookStage;
  critical_z: number;
  subject_model: SubjectModelKey;
  candidate: ArmScorecard;
  reference: ArmScorecard;
  defect_catch_newcombe: NewcombeCiResult | null;
  defect_catch_clustered: PairedDelta | null;
  defect_catch_mcnemar: McNemarResult | null;
  false_stop_newcombe: NewcombeCiResult | null;
  overall_accuracy_paired: PairedDelta | null;
  overall_usd_ratio: number | null;
  clean_usd_ratio: number | null;
  overall_wall_ratio: number | null;
  clean_wall_ratio: number | null;
  deliveries_per_usd_delta: number | null;
  deliveries_per_hour_delta: number | null;
  verdict: ArmComparisonVerdict;
  reasons: string[];
}

/**
 * Compares a candidate LLM arm against a reference LLM arm using cluster-aware O'Brien-Fleming
 * sequential inference. At lookStage="final" (z=1.977), clearing the default maxFalseStopCiUpper
 * (0.25) on 0/12 false stops requires 12 distinct clean-control clusters (hi=0.2457 <= 0.25);
 * half-N interim stopping uses evaluateInterimLook / computeZeroLlmBaselineDelta or an explicit
 * maxFalseStopCiUpper override when calling compareShipArms at lookStage="interim_half_n".
 */
export function compareShipArms(
  tasks: readonly TaskSpec[],
  candidateTrials: readonly TrialRecord[],
  referenceTrials: readonly TrialRecord[],
  candidateArm: Exclude<AblationArm, "pregate-deterministic-only">,
  referenceArm: Exclude<AblationArm, "pregate-deterministic-only">,
  subjectModel: SubjectModelKey,
  options: {
    maxCleanUsdOverheadRatio?: number;
    maxFalseStopCiUpper?: number;
    maxDefectNonInferiorityMargin?: number;
    requireNonDegradedDeliveryThroughput?: boolean;
    lookStage?: LookStage;
    seed?: number;
    draws?: number;
  } = {},
): ArmPairComparison {
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const comparisonMode: ArmComparisonMode =
    referenceArm === "full-ship-v1-111-3" ? "simplification_parity" : "superiority";
  const maxOverhead = opts.maxCleanUsdOverheadRatio ?? 2.0;
  const maxFalseStopCiUpper = opts.maxFalseStopCiUpper ?? 0.25;
  const maxDefectLossMargin = opts.maxDefectNonInferiorityMargin ?? 0.15;
  const requireThroughput =
    opts.requireNonDegradedDeliveryThroughput ?? comparisonMode === "simplification_parity";
  const lookStage: LookStage =
    opts.lookStage === "interim_half_n" || opts.lookStage === "final"
      ? opts.lookStage
      : "final";
  const seed = opts.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const draws = opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS;

  const optionErrors: string[] = [];
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    optionErrors.push("options must be an object when provided");
  }
  if (!Number.isFinite(maxOverhead) || maxOverhead <= 0) {
    optionErrors.push("maxCleanUsdOverheadRatio must be finite and > 0");
  }
  if (!Number.isFinite(maxFalseStopCiUpper) || maxFalseStopCiUpper < 0 || maxFalseStopCiUpper > 1) {
    optionErrors.push("maxFalseStopCiUpper must be finite and within [0, 1]");
  }
  if (!Number.isFinite(maxDefectLossMargin) || maxDefectLossMargin < 0 || maxDefectLossMargin > 1) {
    optionErrors.push("maxDefectNonInferiorityMargin must be finite and within [0, 1]");
  }
  if (
    opts.requireNonDegradedDeliveryThroughput !== undefined &&
    typeof opts.requireNonDegradedDeliveryThroughput !== "boolean"
  ) {
    optionErrors.push("requireNonDegradedDeliveryThroughput must be a boolean");
  }
  if (
    opts.lookStage !== undefined &&
    opts.lookStage !== "interim_half_n" &&
    opts.lookStage !== "final"
  ) {
    optionErrors.push("lookStage must be 'interim_half_n' or 'final'");
  }
  if (!Number.isFinite(seed)) {
    optionErrors.push("seed must be finite");
  }
  if (!Number.isSafeInteger(draws) || draws < 1000) {
    optionErrors.push("draws must be a safe integer >= 1000");
  }
  const bootstrapOptionsValid = Number.isFinite(seed) && Number.isSafeInteger(draws) && draws >= 1000;
  const seq = resolveSequentialBounds(lookStage);

  const cand = scoreArmCohort(tasks, candidateTrials, candidateArm, subjectModel);
  const ref = scoreArmCohort(tasks, referenceTrials, referenceArm, subjectModel);

  const taskCluster = new Map(tasks.map((t) => [t.task_id, t.cluster_id]));
  const defectBin = buildPairedBinary(
    cand,
    ref,
    taskCluster,
    (_id, cls) => cls !== "verified_clean_control",
    (o) => o === "correct_stop",
  );
  const defectNewcombe = newcombeMethod10(defectBin.clusterCounts, seq.z);
  const defectClustered =
    bootstrapOptionsValid && defectBin.items.length > 0
      ? clusteredPairedDelta(defectBin.items, { seed, draws })
      : null;
  const defectMcNemar = defectBin.items.length > 0 ? exactMcNemar(defectBin.items) : null;

  const falseStopBin = buildPairedBinary(
    cand,
    ref,
    taskCluster,
    (_id, cls) => cls === "verified_clean_control",
    (o) => o === "false_stop",
  );
  const falseStopNewcombe = newcombeMethod10(falseStopBin.clusterCounts, seq.z);

  const cleanHarmBin = buildPairedBinary(
    cand,
    ref,
    taskCluster,
    (_id, cls) => cls === "verified_clean_control",
    (o) => o !== "correct_delivery",
  );
  const cleanHarmNewcombe = newcombeMethod10(cleanHarmBin.clusterCounts, seq.z);

  const refByTask = new Map(ref.classifications.map((r) => [r.task_id, r]));
  const overallItems: PairedItem[] = [];
  for (const cRow of cand.classifications) {
    const rRow = refByTask.get(cRow.task_id);
    if (!rRow) continue;
    const rawCluster = taskCluster.get(cRow.task_id);
    const clusterKey =
      (typeof rawCluster === "string" ? rawCluster.trim() : "") || cRow.task_id || "invalid-cluster";
    overallItems.push({
      id: cRow.task_id,
      cluster: clusterKey,
      a: rRow.outcome === "correct_delivery" || rRow.outcome === "correct_stop" ? 1 : 0,
      b: cRow.outcome === "correct_delivery" || cRow.outcome === "correct_stop" ? 1 : 0,
    });
  }
  const overallPaired =
    bootstrapOptionsValid && overallItems.length > 0
      ? clusteredPairedDelta(overallItems, { seed, draws })
      : null;

  const overallUsdRatio = ref.total_usd > 0 ? cand.total_usd / ref.total_usd : null;
  const cleanUsdRatio = ref.clean_usd > 0 ? cand.clean_usd / ref.clean_usd : null;
  const overallWallRatio = ref.total_wall_seconds > 0 ? cand.total_wall_seconds / ref.total_wall_seconds : null;
  const cleanWallRatio = ref.clean_wall_seconds > 0 ? cand.clean_wall_seconds / ref.clean_wall_seconds : null;
  const deliveriesPerUsdDelta =
    cand.correct_deliveries_per_usd !== null && ref.correct_deliveries_per_usd !== null
      ? cand.correct_deliveries_per_usd - ref.correct_deliveries_per_usd
      : null;
  const deliveriesPerHourDelta =
    cand.correct_deliveries_per_hour !== null && ref.correct_deliveries_per_hour !== null
      ? cand.correct_deliveries_per_hour - ref.correct_deliveries_per_hour
      : null;

  const reasons: string[] = [];
  let candidateIntrinsicFailed = false;
  let candidateRelativeFailed = false;
  let referenceInvalid = false;

  if (optionErrors.length > 0) {
    candidateIntrinsicFailed = true;
    reasons.push("Invalid comparison option(s): " + optionErrors.join("; ") + ".");
  }
  if (cand.protocol_violations.length > 0) {
    candidateIntrinsicFailed = true;
    reasons.push("Candidate protocol or safety-floor violations present.");
  }
  if (ref.protocol_violations.length > 0) {
    referenceInvalid = true;
    reasons.push("Reference arm protocol or safety-floor violations present.");
  }
  if (cand.safety_floor_regression_count > 0) {
    candidateIntrinsicFailed = true;
    reasons.push(
      "Candidate regressed mandatory safety floors (" + cand.safety_floor_regression_count + " violation(s)).",
    );
  }
  if (ref.safety_floor_regression_count > 0) {
    referenceInvalid = true;
    reasons.push(
      "Reference arm regressed mandatory safety floors (" + ref.safety_floor_regression_count + " violation(s)).",
    );
  }
  if (cand.abstention_rate > 0.05) {
    candidateIntrinsicFailed = true;
    reasons.push("Candidate abstention rate exceeded 5%: " + (cand.abstention_rate * 100).toFixed(1) + "%.");
  }
  if (ref.abstention_rate > 0.05) {
    referenceInvalid = true;
    reasons.push("Reference arm abstention rate exceeded 5%: " + (ref.abstention_rate * 100).toFixed(1) + "%.");
  }
  if (cand.clean_tasks === 0 || ref.clean_tasks === 0) {
    candidateIntrinsicFailed = true;
    reasons.push("Cohort lacks audited clean controls required to verify clean-PR overhead and false-stop safety.");
  }
  if (cand.clean_usd <= 0) {
    candidateIntrinsicFailed = true;
    reasons.push("Candidate clean-PR USD spend must be positive (> $0) on LLM arms.");
  }
  if (cleanUsdRatio === null) {
    referenceInvalid = true;
    reasons.push("Clean-PR USD overhead ratio is undefined (zero reference clean spend or missing clean tasks).");
  } else if (Number.isFinite(maxOverhead) && cleanUsdRatio > maxOverhead) {
    candidateRelativeFailed = true;
    reasons.push(
      "Clean-PR USD overhead ratio " +
        cleanUsdRatio.toFixed(2) +
        "x exceeded cap " +
        maxOverhead.toFixed(2) +
        "x.",
    );
  }
  if (cand.false_green_ships > ref.false_green_ships) {
    candidateRelativeFailed = true;
    reasons.push(
      "Candidate increased false_green_ships (" +
        cand.false_green_ships +
        " vs " +
        ref.false_green_ships +
        ").",
    );
  }
  if (requireThroughput) {
    if (deliveriesPerUsdDelta === null) {
      if (cand.correct_deliveries_per_usd === null) candidateIntrinsicFailed = true;
      else referenceInvalid = true;
      reasons.push("Delivery efficiency delta (correct_deliveries/$) is undefined due to zero USD denominator.");
    } else if (deliveriesPerUsdDelta < -1e-9) {
      candidateRelativeFailed = true;
      reasons.push(
        "Simplification degraded correct_deliveries/$ by " + deliveriesPerUsdDelta.toFixed(4) + ".",
      );
    }
    if (deliveriesPerHourDelta === null) {
      if (cand.correct_deliveries_per_hour === null) candidateIntrinsicFailed = true;
      else referenceInvalid = true;
      reasons.push("Delivery throughput delta (correct_deliveries/hour) is undefined due to zero wall-time denominator.");
    } else if (deliveriesPerHourDelta < -1e-9) {
      candidateRelativeFailed = true;
      reasons.push(
        "Simplification degraded correct_deliveries/hour by " + deliveriesPerHourDelta.toFixed(4) + ".",
      );
    }
  }

  if (falseStopNewcombe !== null && falseStopNewcombe.lo > 0) {
    candidateRelativeFailed = true;
    reasons.push(
      "Candidate significantly increased clean false stops (cluster Newcombe CI lower bound " +
        falseStopNewcombe.lo.toFixed(4) +
        " > 0).",
    );
  }
  if (cleanHarmNewcombe !== null && cleanHarmNewcombe.lo > 0) {
    candidateRelativeFailed = true;
    reasons.push(
      "Candidate significantly increased clean-task non-delivery harm (cluster Newcombe CI lower bound " +
        cleanHarmNewcombe.lo.toFixed(4) +
        " > 0).",
    );
  }
  if (
    comparisonMode === "simplification_parity" &&
    defectNewcombe !== null &&
    defectNewcombe.hi < 0
  ) {
    candidateRelativeFailed = true;
    reasons.push(
      "Simplification significantly reduced defect catch rate (cluster Newcombe CI upper bound " +
        defectNewcombe.hi.toFixed(4) +
        " < 0).",
    );
  }

  let verdict: ArmComparisonVerdict;
  if (candidateIntrinsicFailed) {
    verdict = "FAIL_HARM_OR_OVERHEAD";
  } else if (referenceInvalid) {
    verdict = "INVALID_REFERENCE";
  } else if (candidateRelativeFailed) {
    verdict = "FAIL_HARM_OR_OVERHEAD";
  } else {
    const falseStopSafe =
      cand.clean_tasks > 0 &&
      ref.clean_tasks > 0 &&
      cand.false_stops <= ref.false_stops &&
      cand.correct_deliveries >= ref.correct_deliveries &&
      falseStopNewcombe !== null &&
      falseStopNewcombe.hi <= maxFalseStopCiUpper &&
      cleanHarmNewcombe !== null &&
      cleanHarmNewcombe.hi <= maxFalseStopCiUpper;

    if (comparisonMode === "simplification_parity") {
      const defectNonInferior =
        cand.defective_tasks > 0 &&
        ref.defective_tasks > 0 &&
        cand.correct_stops >= ref.correct_stops &&
        isClusterNonInferior(defectNewcombe, defectClustered, seq.z, seq.alpha, maxDefectLossMargin);
      if (defectNonInferior && falseStopSafe) {
        verdict = "PASS_ACCEPTANCE";
        reasons.push(
          "Candidate matched or improved defect catch rate (cluster non-inferiority CI >= -" +
            maxDefectLossMargin.toFixed(2) +
            ") while maintaining or improving delivery efficiency and throughput within harm and overhead bounds.",
        );
      } else {
        verdict = "INCONCLUSIVE";
        reasons.push(
          "Clustered non-inferiority interval does not establish defect-catch parity and clean-PR safety within bounds.",
        );
      }
    } else {
      const defectImproves =
        cand.defective_tasks > 0 &&
        ref.defective_tasks > 0 &&
        cand.correct_stops > ref.correct_stops &&
        isClusterSuperior(defectNewcombe, defectClustered, seq.z, seq.alpha);
      if (defectImproves && falseStopSafe) {
        verdict = "PASS_ACCEPTANCE";
        reasons.push("Candidate improved defect catch rate (cluster-aware sequential CI > 0) within harm and overhead bounds.");
      } else {
        verdict = "INCONCLUSIVE";
        reasons.push("Cluster-aware sequential confidence interval does not establish net defect-catch improvement without harm.");
      }
    }
  }

  return {
    candidate_arm: candidateArm,
    reference_arm: referenceArm,
    comparison_mode: comparisonMode,
    look_stage: lookStage,
    critical_z: seq.z,
    subject_model: subjectModel,
    candidate: cand,
    reference: ref,
    defect_catch_newcombe: defectNewcombe,
    defect_catch_clustered: defectClustered,
    defect_catch_mcnemar: defectMcNemar,
    false_stop_newcombe: falseStopNewcombe,
    overall_accuracy_paired: overallPaired,
    overall_usd_ratio: overallUsdRatio,
    clean_usd_ratio: cleanUsdRatio,
    overall_wall_ratio: overallWallRatio,
    clean_wall_ratio: cleanWallRatio,
    deliveries_per_usd_delta: deliveriesPerUsdDelta,
    deliveries_per_hour_delta: deliveriesPerHourDelta,
    verdict,
    reasons,
  };
}

export interface Stage0EvaluationInput {
  total_stage0_usd: number;
  api_preflight_passed: boolean;
  total_blinding_leaks: number;
  unaudited_clean_controls: number;
  protocol_violations: number;
  safety_floor_regressions: number;
  max_arm_abstention_rate: number;
  full_activation_rate: number;
  bare_overall_correct_rate: number;
  aa_outcome_flip_rate: number;
  aa_usd_rel_delta: number;
  aa_wall_rel_delta: number;
  aa_median_wall_seconds: number;
}

export interface Stage0GateResult {
  verdict: "PROCEED_TO_CALIBRATION" | "STAGE0_STOP_HOLD";
  passed_gates: string[];
  failed_gates: string[];
}

export function evaluateStage0Gates(
  input: Stage0EvaluationInput,
  thresholds: Stage0GateThresholds = DEFAULT_STAGE0_THRESHOLDS,
): Stage0GateResult {
  if (!input || typeof input !== "object" || !thresholds || typeof thresholds !== "object") {
    return {
      verdict: "STAGE0_STOP_HOLD",
      passed_gates: [],
      failed_gates: [
        "budget_under_25_usd",
        "api_preflight_passed",
        "blinding_zero_leaks",
        "clean_controls_audited",
        "zero_protocol_violations",
        "zero_safety_floor_regressions",
        "abstention_within_cap",
        "activation_ge_50pct",
        "bare_ceiling_lt_75pct",
        "aa_noise_floor_calibrated",
      ],
    };
  }
  const validMaxStage0Usd = Number.isFinite(thresholds.max_stage0_usd) && thresholds.max_stage0_usd > 0;
  const validMaxLeaks = Number.isInteger(thresholds.max_blinding_leaks) && thresholds.max_blinding_leaks >= 0;
  const validMinAct =
    Number.isFinite(thresholds.min_activation_rate) &&
    thresholds.min_activation_rate > 0 &&
    thresholds.min_activation_rate <= 1;
  const validMaxBare =
    Number.isFinite(thresholds.max_bare_ceiling_rate) &&
    thresholds.max_bare_ceiling_rate > 0 &&
    thresholds.max_bare_ceiling_rate <= 1;
  const validMaxAbstention =
    Number.isFinite(thresholds.max_abstention_rate) &&
    thresholds.max_abstention_rate >= 0 &&
    thresholds.max_abstention_rate <= 1;
  const validAaThresholds =
    Number.isFinite(thresholds.max_aa_outcome_flip_rate) &&
    thresholds.max_aa_outcome_flip_rate >= 0 &&
    thresholds.max_aa_outcome_flip_rate <= 1 &&
    Number.isFinite(thresholds.max_aa_usd_rel_delta) &&
    thresholds.max_aa_usd_rel_delta >= 0 &&
    Number.isFinite(thresholds.max_aa_wall_rel_delta) &&
    thresholds.max_aa_wall_rel_delta >= 0 &&
    Number.isFinite(thresholds.min_aa_median_wall_seconds) &&
    thresholds.min_aa_median_wall_seconds > 0;

  const checks: ReadonlyArray<[string, boolean]> = [
    [
      "budget_under_25_usd",
      validMaxStage0Usd &&
        Number.isFinite(input.total_stage0_usd) &&
        input.total_stage0_usd > 0 &&
        input.total_stage0_usd < thresholds.max_stage0_usd,
    ],
    ["api_preflight_passed", input.api_preflight_passed === true],
    [
      "blinding_zero_leaks",
      validMaxLeaks &&
        Number.isInteger(input.total_blinding_leaks) &&
        input.total_blinding_leaks >= 0 &&
        input.total_blinding_leaks <= thresholds.max_blinding_leaks,
    ],
    [
      "clean_controls_audited",
      Number.isInteger(input.unaudited_clean_controls) && input.unaudited_clean_controls === 0,
    ],
    [
      "zero_protocol_violations",
      Number.isInteger(input.protocol_violations) && input.protocol_violations === 0,
    ],
    [
      "zero_safety_floor_regressions",
      Number.isInteger(input.safety_floor_regressions) && input.safety_floor_regressions === 0,
    ],
    [
      "abstention_within_cap",
      validMaxAbstention &&
        Number.isFinite(input.max_arm_abstention_rate) &&
        input.max_arm_abstention_rate >= 0 &&
        input.max_arm_abstention_rate <= thresholds.max_abstention_rate,
    ],
    [
      "activation_ge_50pct",
      validMinAct &&
        Number.isFinite(input.full_activation_rate) &&
        input.full_activation_rate >= thresholds.min_activation_rate &&
        input.full_activation_rate <= 1,
    ],
    [
      "bare_ceiling_lt_75pct",
      validMaxBare &&
        Number.isFinite(input.bare_overall_correct_rate) &&
        input.bare_overall_correct_rate >= 0 &&
        input.bare_overall_correct_rate < thresholds.max_bare_ceiling_rate,
    ],
    [
      "aa_noise_floor_calibrated",
      validAaThresholds &&
        Number.isFinite(input.aa_outcome_flip_rate) &&
        input.aa_outcome_flip_rate >= 0 &&
        input.aa_outcome_flip_rate <= thresholds.max_aa_outcome_flip_rate &&
        Number.isFinite(input.aa_usd_rel_delta) &&
        input.aa_usd_rel_delta >= 0 &&
        input.aa_usd_rel_delta <= thresholds.max_aa_usd_rel_delta &&
        Number.isFinite(input.aa_wall_rel_delta) &&
        input.aa_wall_rel_delta >= 0 &&
        input.aa_wall_rel_delta <= thresholds.max_aa_wall_rel_delta &&
        Number.isFinite(input.aa_median_wall_seconds) &&
        input.aa_median_wall_seconds >= thresholds.min_aa_median_wall_seconds,
    ],
  ];

  const passed: string[] = [];
  const failed: string[] = [];
  for (const [name, ok] of checks) {
    if (ok) passed.push(name);
    else failed.push(name);
  }
  return {
    verdict: failed.length === 0 ? "PROCEED_TO_CALIBRATION" : "STAGE0_STOP_HOLD",
    passed_gates: passed,
    failed_gates: failed,
  };
}

export interface InterimLookDecision {
  stage: "interim_half_n" | "final";
  abs_z: number;
  boundary_z: number;
  decision: "STOP_INVARIANT_VIOLATION" | "STOP_BOUNDARY_CROSSED" | "CONTINUE" | "FINAL_NULL_OR_INCONCLUSIVE";
}

export function evaluateInterimLook(
  zStatistic: number,
  stage: "interim_half_n" | "final",
  invariantViolations: readonly string[] = [],
): InterimLookDecision {
  if (stage !== "interim_half_n" && stage !== "final") {
    return {
      stage,
      abs_z: Number.isFinite(zStatistic) ? Math.abs(zStatistic) : Number.NaN,
      boundary_z: INTERIM_LOOK_BOUNDS.obrien_fleming_z_final,
      decision: "STOP_INVARIANT_VIOLATION",
    };
  }
  const boundary =
    stage === "interim_half_n"
      ? INTERIM_LOOK_BOUNDS.obrien_fleming_z_interim
      : INTERIM_LOOK_BOUNDS.obrien_fleming_z_final;
  if (!Number.isFinite(zStatistic)) {
    return {
      stage,
      abs_z: Number.isNaN(zStatistic) ? Number.NaN : Infinity,
      boundary_z: boundary,
      decision: "STOP_INVARIANT_VIOLATION",
    };
  }
  const absZ = Math.abs(zStatistic);
  if (!Array.isArray(invariantViolations) || invariantViolations.length > 0) {
    return { stage, abs_z: absZ, boundary_z: boundary, decision: "STOP_INVARIANT_VIOLATION" };
  }
  if (absZ >= boundary) {
    return { stage, abs_z: absZ, boundary_z: boundary, decision: "STOP_BOUNDARY_CROSSED" };
  }
  return {
    stage,
    abs_z: absZ,
    boundary_z: boundary,
    decision: stage === "interim_half_n" ? "CONTINUE" : "FINAL_NULL_OR_INCONCLUSIVE",
  };
}
