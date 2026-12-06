// The workbench's statistics: each try's paired, task-clustered comparison per model (src/runner/stats/paired.ts and
// task-means.ts), try 0's noise floor, the numeric keep rule's outcome, and graduation sizing (T3, T4, F13).
import { normalQuantile, clusteredPairedDelta } from "../runner/stats/paired.ts";
import { pairTaskMeans, type TrialValue } from "../runner/stats/task-means.ts";
import { minimumDetectable, requiredTasks } from "../runner/stats/sizing.ts";
import {
  buildSliceMatrix,
  classifyLanes,
  compareReliability,
  formatSliceMatrixMarkdown,
  summarizeReliability,
  type EvalLane,
  type LaneClassification,
  type PairedReliabilityDelta,
  type RegressionGateThresholds,
  type ReliabilitySummary,
  type ReliabilityTrial,
  type SliceMatrix,
  type SliceTrialRow,
} from "../runner/stats/reliability.ts";
import type { ArmSession, FailureClass } from "./arms.ts";
import { DEFAULT_DESIGN, type ArmRole } from "./loop.ts";
import type { StopRule } from "./plan.ts";

export const DRAWS = 4000;

export interface Comparison {
  n_tasks: number;
  dropped: string[];
  mean_best: number;
  mean_candidate: number;
  /** candidate minus best. */
  delta: number;
  ci95: [number, number] | null;
  /** Sample SD of the per-task paired differences; null with fewer than two tasks. */
  sd_diff: number | null;
}

export type Outcome = "keep" | "revert" | "inconclusive" | "not_exposed";

export interface ModelResult {
  model: string;
  comparison: Comparison;
  exposure: Record<ArmRole, number | null>;
  /** The none arm's mean on the slice, and whether its sessions came from the cache. */
  none_mean: number | null;
  failures: Record<ArmRole, Partial<Record<FailureClass, number>>>;
  outcome: Outcome;
}

/** One arm's trials; with several models, each model's trials keep their own indices inside the task's cluster. */
const values = (sessions: ArmSession[], arm: ArmRole): TrialValue[] => {
  const models = [...new Set(sessions.map((s) => s.model))].sort();
  return sessions.filter((s) => s.arm === arm).map((s) => ({ task: s.task, trial: models.indexOf(s.model) * 1_000_000 + s.trial, value: s.value }));
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Candidate against best on one set of sessions: task means paired by task, a task with no valid trial in either arm dropped and listed. */
export function compare(sessions: ArmSession[], seed: number): Comparison {
  const paired = pairTaskMeans(values(sessions, "best"), values(sessions, "candidate"), { min_trials: 1, on_missing: "drop_task" });
  const d = clusteredPairedDelta(paired.pairs, { seed, draws: DRAWS });
  const diffs = paired.pairs.map((p) => p.b - p.a);
  const sd = diffs.length > 1 ? Math.sqrt(diffs.reduce((s, x) => s + (x - d.delta) ** 2, 0) / (diffs.length - 1)) : null;
  return { n_tasks: paired.pairs.length, dropped: paired.dropped.map((x) => x.task), mean_best: d.mean_a, mean_candidate: d.mean_b, delta: d.delta, ci95: d.ci95, sd_diff: sd };
}

/**
 * Candidate against best pooled across models, matched within each model first: a model's task counts only when both
 * arms have a valid trial on it on that model, and a task's value in each arm is the mean over those matched models'
 * own task means. A model with a missing cell therefore never stands in for the other arm, and every unmatched model
 * and task is listed in dropped as "<model> <task>".
 */
export function compareJoint(sessions: ArmSession[], seed: number): Comparison {
  const cell = new Map<string, { best: number[]; candidate: number[] }>();
  for (const s of sessions) {
    if ((s.arm !== "best" && s.arm !== "candidate") || s.value === null) continue;
    const k = s.model + "\u0000" + s.task;
    const c = cell.get(k) ?? { best: [], candidate: [] };
    c[s.arm].push(s.value);
    cell.set(k, c);
  }
  const tasks = [...new Set(sessions.map((s) => s.task))].sort();
  const models = [...new Set(sessions.map((s) => s.model))].sort();
  const best: TrialValue[] = [];
  const candidate: TrialValue[] = [];
  const dropped: string[] = [];
  for (const task of tasks) {
    const matched: { best: number[]; candidate: number[] }[] = [];
    for (const m of models) {
      const c = cell.get(m + "\u0000" + task);
      if (c?.best.length && c.candidate.length) matched.push(c);
      else dropped.push(m + " " + task);
    }
    if (!matched.length) continue;
    best.push({ task, trial: 1, value: mean(matched.map((c) => mean(c.best)!))! });
    candidate.push({ task, trial: 1, value: mean(matched.map((c) => mean(c.candidate)!))! });
  }
  const paired = pairTaskMeans(best, candidate, { min_trials: 1, on_missing: "drop_task" });
  const d = clusteredPairedDelta(paired.pairs, { seed, draws: DRAWS });
  const diffs = paired.pairs.map((p) => p.b - p.a);
  const sd = diffs.length > 1 ? Math.sqrt(diffs.reduce((acc, x) => acc + (x - d.delta) ** 2, 0) / (diffs.length - 1)) : null;
  return { n_tasks: paired.pairs.length, dropped, mean_best: d.mean_a, mean_candidate: d.mean_b, delta: d.delta, ci95: d.ci95, sd_diff: sd };
}

/** The A/A noise floor try 0 measured: the farthest end of its 95% interval from zero. */
export const noiseOf = (c: Comparison): number => (c.ci95 ? Math.max(Math.abs(c.ci95[0]), Math.abs(c.ci95[1])) : Math.abs(c.delta));

/**
 * One comparison under a try's numeric stop rule. Low exposure is its own outcome, never a revert (F13). A comparison that
 * dropped any task (or, pooled, any model's task) never keeps: the missing pairs could be the ones the candidate lost, so
 * the try is inconclusive unless it is a revert on what was paired.
 */
export function outcomeOf(rule: StopRule, c: Comparison, noise: number, candidateExposure: number | null, minRate: number): Outcome {
  if (candidateExposure === null || candidateExposure < minRate) return "not_exposed";
  const keep = rule.kind === "ci_low_above_zero" ? c.ci95 !== null && c.ci95[0] > 0 : c.delta > (rule.kind === "delta_above_noise" ? noise : Math.max(rule.threshold, noise));
  if (keep) return c.dropped.length ? "inconclusive" : "keep";
  return (c.ci95 ? c.ci95[1] < 0 : c.delta < 0) ? "revert" : "inconclusive";
}

/** The try's outcome across models. per-model keeps only when every model keeps; any model not exposed makes the try not exposed. */
export function combine(outcomes: Outcome[]): Outcome {
  if (outcomes.includes("not_exposed")) return "not_exposed";
  if (outcomes.every((o) => o === "keep")) return "keep";
  return outcomes.includes("revert") ? "revert" : "inconclusive";
}

export function exposureRate(sessions: ArmSession[], arm: ArmRole, isExposed: (s: ArmSession) => boolean): number | null {
  const counted = sessions.filter((s) => s.arm === arm && s.failure !== "upstream" && s.failure !== "cap_stop");
  return counted.length ? counted.filter(isExposed).length / counted.length : null;
}

export function failureCounts(sessions: ArmSession[], arm: ArmRole): Partial<Record<FailureClass, number>> {
  const out: Partial<Record<FailureClass, number>> = {};
  for (const s of sessions) if (s.arm === arm && s.failure) out[s.failure] = (out[s.failure] ?? 0) + 1;
  return out;
}

export const armMean = (sessions: ArmSession[], arm: ArmRole) => mean(sessions.filter((s) => s.arm === arm && s.value !== null).map((s) => s.value!));

/**
 * The upper end of a one-sided 95% interval on the SD pooled from every try's per-task differences: sqrt(SS / chi2_0.05(df)),
 * with the chi-square quantile from Wilson and Hilferty's approximation. null with no degrees of freedom.
 */
export function pooledSdUpper(samples: { n: number; sd: number | null }[]): { pooled: number; upper: number; df: number } | null {
  let ss = 0;
  let df = 0;
  for (const s of samples) {
    if (s.sd === null || s.n < 2) continue;
    ss += (s.n - 1) * s.sd ** 2;
    df += s.n - 1;
  }
  if (df === 0) return null;
  const z = normalQuantile(0.05);
  const chi2 = df * (1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df))) ** 3;
  return { pooled: Math.sqrt(ss / df), upper: Math.sqrt(ss / Math.max(chi2, 1e-9)), df };
}

/** Graduation sizing from the frozen decision effect and the conservative pooled SD, never from the best try's delta (T4). */
export function graduationSize(minEffect: number, sdUpper: number, heldoutTasks: number) {
  const needed = requiredTasks(sdUpper, minEffect, DEFAULT_DESIGN);
  const mdd = minimumDetectable(heldoutTasks, sdUpper, DEFAULT_DESIGN);
  return { needed, mdd, fits: needed <= heldoutTasks && mdd <= minEffect };
}

export type WorkbenchReliabilitySession = Pick<ArmSession, "model" | "arm" | "task" | "trial" | "value" | "cost_usd"> & {
  /** Optional slice name (language, repo, diff stratum). Overrides options.slices[task] when set. */
  slice?: string;
  /** Optional wall-clock latency in milliseconds. */
  wall_ms?: number | null;
  /** Optional wall-clock latency in seconds. */
  wall_s?: number | null;
};

export interface WorkbenchReliabilityOptions {
  /** Control arm for paired deltas, lane graduation, and regression-gate flags. Defaults to "best". */
  controlArm?: ArmRole;
  /** Candidate arm for paired deltas. Defaults to "candidate". */
  candidateArm?: ArmRole;
  /** Optional task -> slice mapping; tasks absent from both session.slice and slices fall back to defaultSlice ("all"). */
  slices?: Readonly<Record<string, string>>;
  /** Fallback slice name when neither session.slice nor options.slices supplies one. Defaults to "all". */
  defaultSlice?: string;
  /** Filter to one model when sessions span multiple models. */
  model?: string;
  /** Binary pass cutoff on numeric ArmSession.value (passed iff value >= passThreshold). Defaults to 1. */
  passThreshold?: number;
  /** Seed for clustered bootstrap 95% CIs. Defaults to 1. */
  seed?: number;
  /** Bootstrap draws (>= 1000). Defaults to DRAWS (4000). */
  draws?: number;
  /** Optional pre-frozen per-task lane assignments for unbiased mixed-slice regression gating. */
  taskLanes?: Readonly<Record<string, EvalLane>>;
  /** Optional regression-gate threshold overrides. */
  thresholds?: Partial<RegressionGateThresholds>;
}

export interface WorkbenchReliabilityReport {
  model: string | null;
  control_arm: ArmRole;
  candidate_arm: ArmRole;
  arms: Partial<Record<ArmRole, ReliabilitySummary>>;
  paired: {
    pass_at_1: PairedReliabilityDelta | null;
    pass_pow_3: PairedReliabilityDelta | null;
  };
  lanes: LaneClassification;
  slice_matrix: SliceMatrix;
  markdown: string;
}

/**
 * Compute pass^3 consistency, Regression (>=95%) vs Capability (40-70%) lane graduation, and the per-slice
 * capability x cost x latency matrix over one model's workbench trial rows.
 */
export function reliabilitySummary(
  sessions: readonly WorkbenchReliabilitySession[],
  options?: WorkbenchReliabilityOptions,
): WorkbenchReliabilityReport {
  const controlArm: ArmRole = options?.controlArm ?? "best";
  const candidateArm: ArmRole = options?.candidateArm ?? "candidate";
  const passThreshold = options?.passThreshold ?? 1;
  const defaultSlice = options?.defaultSlice ?? "all";
  const seed = options?.seed ?? 1;
  const draws = options?.draws ?? DRAWS;

  const filtered = options?.model !== undefined ? sessions.filter((s) => s.model === options.model) : [...sessions];
  const models = [...new Set(filtered.map((s) => s.model))].sort();
  if (models.length > 1) {
    throw new RangeError(`reliabilitySummary requires a single model or options.model (found ${models.join(", ")}); use reliabilityByModel for multi-model sessions`);
  }
  const seenTrials = new Set<string>();
  for (const s of filtered) {
    const key = `${s.model}\u0000${s.arm}\u0000${s.task}\u0000${s.trial}`;
    if (seenTrials.has(key)) {
      throw new Error(`duplicate trial ${s.trial} for ${s.model}/${s.arm}/${s.task}`);
    }
    seenTrials.add(key);
  }

  const toPassed = (v: number | null): boolean | null => (v === null || !Number.isFinite(v) ? null : v >= passThreshold);
  const toTrials = (arm: ArmRole): ReliabilityTrial[] =>
    filtered.filter((s) => s.arm === arm).map((s) => ({ task: s.task, passed: toPassed(s.value) }));

  const comp = compareReliability(toTrials(controlArm), toTrials(candidateArm), { k: 3, seed, draws });
  const arms: Partial<Record<ArmRole, ReliabilitySummary>> = {};
  const presentArms = [...new Set(filtered.map((s) => s.arm))];
  for (const arm of presentArms) {
    if (arm === controlArm) arms[arm] = comp.control;
    else if (arm === candidateArm) arms[arm] = comp.candidate;
    else arms[arm] = summarizeReliability(toTrials(arm), { k: 3 });
  }

  const lanes = classifyLanes(comp.control.per_task.map((t) => ({ task: t.task, pass_rate: t.pass_at_1 })), {
    thresholds: options?.thresholds,
  });

  const sliceRows: SliceTrialRow[] = filtered.map((s) => ({
    task: s.task,
    arm: s.arm,
    slice: s.slice ?? options?.slices?.[s.task] ?? defaultSlice,
    passed: toPassed(s.value),
    cost_usd: s.cost_usd ?? null,
    wall_ms: s.wall_ms ?? null,
    wall_s: s.wall_s ?? null,
  }));
  const sliceMatrix = buildSliceMatrix(sliceRows, {
    controlArm,
    gateArms: [candidateArm],
    taskLanes: options?.taskLanes,
    thresholds: options?.thresholds,
  });

  return {
    model: options?.model ?? models[0] ?? null,
    control_arm: controlArm,
    candidate_arm: candidateArm,
    arms,
    paired: {
      pass_at_1: comp.pass_at_1,
      pass_pow_3: comp.pass_pow_k,
    },
    lanes,
    slice_matrix: sliceMatrix,
    markdown: formatSliceMatrixMarkdown(sliceMatrix),
  };
}

/** Per-model pass^3 reliability, lane graduation, and slice matrix over multi-model workbench trial rows. */
export function reliabilityByModel(
  sessions: readonly WorkbenchReliabilitySession[],
  options?: Omit<WorkbenchReliabilityOptions, "model">,
): Record<string, WorkbenchReliabilityReport> {
  const models = [...new Set(sessions.map((s) => s.model))].sort();
  return Object.fromEntries(models.map((model) => [model, reliabilitySummary(sessions, { ...options, model })]));
}
