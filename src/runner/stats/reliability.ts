// Copyright (c) 2026 Garry Tan. MIT License.
// Standardized pass^k consistency reporting, Regression (>=95%) vs Capability (40-70%) lane graduation,
// regression-gate flagging, and per-slice capability x cost x latency matrices.
import { clusteredPairedDelta, type PairedDelta, type PairedItem } from "./paired.ts";

const EPS = 1e-12;
export const DEFAULT_BOOTSTRAP_DRAWS = 4000;
export const DEFAULT_BOOTSTRAP_SEED = 20261206;

export const DEFAULT_LANE_THRESHOLDS = {
  regression_min: 0.95,
  capability_min: 0.40,
  capability_max: 0.70,
  below_target_min: 0.10,
} as const;

export const DEFAULT_REGRESSION_GATE_THRESHOLDS = {
  regression_min_pass_rate: 0.95,
  max_pass_rate_drop: 0.02,
  max_cost_spike_ratio: 0.20,
  max_p95_latency_spike_ratio: 0.20,
} as const;

export type EvalLane = "regression" | "above_target" | "capability" | "below_target" | "floor";

export interface LaneCounts {
  regression: number;
  capability: number;
  above_target: number;
  below_target: number;
  floor: number;
}

export interface ReliabilityTrial {
  task: string;
  /** Binary pass outcome; null or undefined marks an ungraded trial and is excluded from valid counts. */
  passed: boolean | 0 | 1 | null | undefined;
  /** Optional cluster id for task-clustered paired intervals; defaults to task. */
  cluster?: string;
}

export interface TaskReliability {
  task: string;
  cluster: string;
  n: number;
  c: number;
  pass_at_1: number | null;
  pass_at_k: number | null;
  pass_pow_k: number | null;
}

export interface ReliabilitySummary {
  k: number;
  tasks: number;
  eligible_k_tasks: number;
  trials: number;
  ungraded_trials: number;
  min_trials_per_task: number;
  pass_at_1: number | null;
  pass_at_k: number | null;
  pass_pow_k: number | null;
  per_task: TaskReliability[];
}

export type ReliabilityMetric = "pass_at_1" | "pass_pow_k" | "pass_at_k";

export interface PairedReliabilityDelta {
  k: number;
  metric: ReliabilityMetric;
  n_tasks: number;
  n_clusters: number;
  dropped_tasks: string[];
  control_mean: number;
  candidate_mean: number;
  /** candidate_mean - control_mean in proportion units (0..1). */
  delta: number;
  ci95: [number, number] | null;
  p_two_sided: number;
  p_greater: number;
  p_less: number;
  p_method: PairedDelta["p_method"];
  se_cluster: number | null;
}

export interface ReliabilityComparison {
  k: number;
  control: ReliabilitySummary;
  candidate: ReliabilitySummary;
  pass_at_1: PairedReliabilityDelta | null;
  pass_at_k: PairedReliabilityDelta | null;
  pass_pow_k: PairedReliabilityDelta | null;
}

export interface TaskBaselineInput {
  task: string;
  /** Control/baseline pass rate in [0, 1]; null or undefined leaves the task unclassified. */
  pass_rate: number | null | undefined;
  /** Optional candidate/current pass rate in [0, 1]. */
  current_pass_rate?: number | null;
  /** Optional candidate/current mean cost in USD. */
  cost_usd?: number | null;
  /** Optional reference/control mean cost in USD. */
  ref_cost_usd?: number | null;
  /** Optional candidate/current p95 latency in seconds. */
  p95_latency_s?: number | null;
  /** Optional reference/control p95 latency in seconds. */
  ref_p95_latency_s?: number | null;
  /** Optional slice name for grouping alerts. */
  slice?: string;
}

export interface ClassifiedTask {
  task: string;
  lane: EvalLane;
  pass_rate: number;
  slice?: string;
  current_pass_rate?: number | null;
  pass_rate_delta?: number | null;
  cost_ratio?: number | null;
  p95_latency_ratio?: number | null;
}

export type RegressionFlagKind = "pass_rate_drop" | "cost_spike" | "latency_spike";

export interface RegressionFlag {
  slice: string;
  arm?: string;
  kind: RegressionFlagKind;
  metric: "pass_at_1" | "mean_cost_usd" | "p95_latency_s";
  current: number;
  reference: number;
  /** Absolute drop (positive = regression) for pass_rate_drop, or relative increase ratio for cost/latency spikes. */
  change: number;
  threshold: number;
  message: string;
}

export interface LaneClassification {
  tasks: ClassifiedTask[];
  by_lane: Record<EvalLane, string[]>;
  counts: LaneCounts;
  total: number;
  unclassified: string[];
  /** Task-level alerts when optional current vs reference metrics are supplied on regression-lane tasks. */
  regression_alerts: RegressionFlag[];
}

export interface RegressionGateThresholds {
  regression_min_pass_rate: number;
  max_pass_rate_drop: number;
  max_cost_spike_ratio: number;
  max_p95_latency_spike_ratio: number;
}

export interface RegressionSliceMetric {
  slice: string;
  arm?: string;
  pass_at_1?: number | null;
  pass_rate?: number | null;
  mean_cost_usd?: number | null;
  p95_latency_s?: number | null;
  lane?: EvalLane;
  lane_counts?: LaneCounts;
}

export type RegressionGateStatus = "pass" | "fail" | "insufficient_data";

export interface RegressionGateResult {
  status: RegressionGateStatus;
  /** true when measured with 0 flags, false when any flag fired, null when insufficient data to verify. */
  passed: boolean | null;
  checked_slices: number;
  regression_slices: string[];
  unmeasured_regression_slices: string[];
  flags: RegressionFlag[];
  thresholds: RegressionGateThresholds;
}

export interface SliceTrialRow {
  task: string;
  arm: string;
  slice: string;
  /** Binary pass outcome; null or undefined is skipped as ungraded. */
  passed: boolean | 0 | 1 | null | undefined;
  /** Optional trial spend in USD. */
  cost_usd?: number | null;
  /** Optional wall-clock latency in milliseconds. */
  wall_ms?: number | null;
  /** Optional wall-clock latency in seconds (used when wall_ms is absent or null). */
  wall_s?: number | null;
}

export interface SliceMatrixRow {
  slice: string;
  arm: string;
  tasks: number;
  trials: number;
  min_trials_per_task: number;
  pass_at_1: number | null;
  pass_pow_3: number | null;
  mean_cost_usd: number | null;
  p50_latency_s: number | null;
  p95_latency_s: number | null;
  lane_counts: LaneCounts;
  shared_tasks: number | null;
  unmatched_tasks: number | null;
  delta_pass_at_1: number | null;
  delta_pass_pow_3: number | null;
  cost_ratio: number | null;
  p95_latency_ratio: number | null;
  regression_flags: RegressionFlag[];
}

export interface SliceMatrix {
  rows: SliceMatrixRow[];
  slices: string[];
  arms: string[];
  control_arm: string | null;
  regression_gate: RegressionGateResult | null;
}

export interface BuildSliceMatrixOptions {
  /** Control arm used to compute deltas, cost/latency ratios, and regression-gate flags. */
  controlArm?: string;
  /** Explicit ordered slice list (allows reporting empty slices). */
  slices?: readonly string[];
  /** Explicit ordered arm list. */
  arms?: readonly string[];
  /** Optional subset of non-control arms evaluated by the regression gate (defaults to all arms except controlArm). */
  gateArms?: readonly string[];
  /**
   * Pre-frozen per-task lane assignments (e.g. from a prior week or pinned manifest). When supplied, the regression
   * gate evaluates each slice's pre-frozen regression-lane task subset without post-hoc selection bias. When omitted,
   * the gate evaluates only whole slices whose control pass rate meets regression_min_pass_rate.
   */
  taskLanes?: Readonly<Record<string, EvalLane>>;
  /** Optional overrides for regression-gate thresholds. */
  thresholds?: Partial<RegressionGateThresholds>;
}

export interface FormatSliceMatrixOptions {
  /** Optional heading rendered above the table. */
  title?: string;
  /** Text rendered when there are no rows. */
  emptyText?: string;
  /** Format zero cells so gstack-eval-plan results --check does not treat them as unplanted diagnostic zeroes. */
  evalPlanSafe?: boolean;
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const cmpLex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function assertCounts(n: number, c: number, k: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`n must be a non-negative safe integer, got ${n}`);
  if (!Number.isSafeInteger(c) || c < 0 || c > n) throw new RangeError(`c must be a safe integer in [0, n], got ${c} for n=${n}`);
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError(`k must be a positive safe integer, got ${k}`);
}

function parseBinaryPass(value: boolean | 0 | 1 | null | undefined, task: string): 0 | 1 | null {
  if (value === null || value === undefined) return null;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new RangeError(`invalid binary outcome for task ${task}: ${String(value)}`);
}

function meanOf(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function emptyLaneCounts(): LaneCounts {
  return { regression: 0, capability: 0, above_target: 0, below_target: 0, floor: 0 };
}

function resolveThresholds(overrides?: Partial<RegressionGateThresholds>): RegressionGateThresholds {
  const t: RegressionGateThresholds = {
    regression_min_pass_rate: overrides?.regression_min_pass_rate ?? DEFAULT_REGRESSION_GATE_THRESHOLDS.regression_min_pass_rate,
    max_pass_rate_drop: overrides?.max_pass_rate_drop ?? DEFAULT_REGRESSION_GATE_THRESHOLDS.max_pass_rate_drop,
    max_cost_spike_ratio: overrides?.max_cost_spike_ratio ?? DEFAULT_REGRESSION_GATE_THRESHOLDS.max_cost_spike_ratio,
    max_p95_latency_spike_ratio: overrides?.max_p95_latency_spike_ratio ?? DEFAULT_REGRESSION_GATE_THRESHOLDS.max_p95_latency_spike_ratio,
  };
  if (!finite(t.regression_min_pass_rate) || t.regression_min_pass_rate < 0 || t.regression_min_pass_rate > 1) {
    throw new RangeError(`regression_min_pass_rate must be in [0, 1], got ${t.regression_min_pass_rate}`);
  }
  if (!finite(t.max_pass_rate_drop) || t.max_pass_rate_drop < 0 || t.max_pass_rate_drop > 1) {
    throw new RangeError(`max_pass_rate_drop must be in [0, 1], got ${t.max_pass_rate_drop}`);
  }
  if (!finite(t.max_cost_spike_ratio) || t.max_cost_spike_ratio < 0) {
    throw new RangeError(`max_cost_spike_ratio must be >= 0, got ${t.max_cost_spike_ratio}`);
  }
  if (!finite(t.max_p95_latency_spike_ratio) || t.max_p95_latency_spike_ratio < 0) {
    throw new RangeError(`max_p95_latency_spike_ratio must be >= 0, got ${t.max_p95_latency_spike_ratio}`);
  }
  return t;
}

/** Exact per-task pass@1 = c / n; returns null when n < 1. */
export function passAt1(n: number, c: number): number | null {
  assertCounts(n, c, 1);
  return n < 1 ? null : c / n;
}

/**
 * Unbiased pass@k estimator (Chen et al., 2021): 1 - C(n - c, k) / C(n, k).
 * Returns null when n < k. Computes the ratio via a direct product to avoid factorial overflow.
 */
export function passAtK(n: number, c: number, k: number): number | null {
  assertCounts(n, c, k);
  if (n < k) return null;
  if (k === 1) return c / n;
  if (c === 0) return 0;
  if (n - c < k) return 1;
  let failAll = 1;
  for (let i = 0; i < k; i++) failAll *= (n - c - i) / (n - i);
  return 1 - failAll;
}

/**
 * Exact finite-sample pass^k consistency estimator: C(c, k) / C(n, k).
 * For n = k = 3, equals 1 iff all 3/3 trials pass, else 0. Returns null when n < k.
 */
export function passPowerK(n: number, c: number, k: number): number | null {
  assertCounts(n, c, k);
  if (n < k) return null;
  if (k === 1) return c / n;
  if (c < k) return 0;
  if (c === n) return 1;
  let allPass = 1;
  for (let i = 0; i < k; i++) allPass *= (c - i) / (n - i);
  return allPass;
}

/** Summarize per-task and pooled suite pass@1, pass@k, and pass^k over binary trial outcomes. */
export function summarizeReliability(
  trials: readonly ReliabilityTrial[],
  options?: { k?: number; tasks?: readonly string[] },
): ReliabilitySummary {
  const k = options?.k ?? 3;
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError(`k must be a positive safe integer, got ${k}`);

  const taskFilter = options?.tasks ? new Set(options.tasks) : null;
  const byTask = new Map<string, { n: number; c: number; cluster: string | undefined }>();
  let ungraded = 0;
  for (const row of trials) {
    if (typeof row.task !== "string" || !row.task) throw new RangeError("trial row is missing a non-empty task id");
    const passed = parseBinaryPass(row.passed, row.task);
    const cluster = row.cluster && row.cluster.trim() ? row.cluster : undefined;
    if (passed === null) {
      if (taskFilter === null || taskFilter.has(row.task)) {
        ungraded++;
        const existing = byTask.get(row.task);
        if (existing) {
          if (cluster && existing.cluster && existing.cluster !== cluster) {
            throw new Error(`conflicting cluster ids for task ${row.task}: ${existing.cluster} vs ${cluster}`);
          }
          if (cluster && !existing.cluster) existing.cluster = cluster;
        } else {
          byTask.set(row.task, { n: 0, c: 0, cluster });
        }
      }
      continue;
    }
    const existing = byTask.get(row.task);
    if (existing) {
      if (cluster && existing.cluster && existing.cluster !== cluster) {
        throw new Error(`conflicting cluster ids for task ${row.task}: ${existing.cluster} vs ${cluster}`);
      }
      if (cluster && !existing.cluster) existing.cluster = cluster;
      existing.n++;
      existing.c += passed;
    } else {
      byTask.set(row.task, { n: 1, c: passed, cluster });
    }
  }

  const taskIds = options?.tasks
    ? [...new Set(options.tasks)].sort(cmpLex)
    : [...byTask.keys()].sort(cmpLex);

  const perTask: TaskReliability[] = [];
  const p1Vals: number[] = [];
  const pkVals: number[] = [];
  const ppkVals: number[] = [];
  let totalTrials = 0;
  let minTrials = Infinity;

  for (const task of taskIds) {
    const rec = byTask.get(task);
    const n = rec?.n ?? 0;
    const c = rec?.c ?? 0;
    const p1 = passAt1(n, c);
    const pk = passAtK(n, c, k);
    const ppk = passPowerK(n, c, k);
    perTask.push({ task, cluster: rec?.cluster ?? task, n, c, pass_at_1: p1, pass_at_k: pk, pass_pow_k: ppk });
    totalTrials += n;
    if (n < minTrials) minTrials = n;
    if (p1 !== null) p1Vals.push(p1);
    if (pk !== null) pkVals.push(pk);
    if (ppk !== null) ppkVals.push(ppk);
  }

  return {
    k,
    tasks: p1Vals.length,
    eligible_k_tasks: ppkVals.length,
    trials: totalTrials,
    ungraded_trials: ungraded,
    min_trials_per_task: perTask.length ? minTrials : 0,
    pass_at_1: meanOf(p1Vals),
    pass_at_k: meanOf(pkVals),
    pass_pow_k: meanOf(ppkVals),
    per_task: perTask,
  };
}

function pairedDeltaFromSummaries(
  control: ReliabilitySummary,
  candidate: ReliabilitySummary,
  metric: ReliabilityMetric,
  seed: number,
  draws: number,
): PairedReliabilityDelta | null {
  const left = new Map(control.per_task.map((t) => [t.task, t]));
  const right = new Map(candidate.per_task.map((t) => [t.task, t]));
  const allTasks = [...new Set([...left.keys(), ...right.keys()])].sort(cmpLex);

  const pairs: PairedItem[] = [];
  const dropped: string[] = [];
  for (const task of allTasks) {
    const a = left.get(task);
    const b = right.get(task);
    const aVal = a ? a[metric] : null;
    const bVal = b ? b[metric] : null;
    if (aVal === null || bVal === null) {
      dropped.push(task);
      continue;
    }
    const clusterA = a!.cluster;
    const clusterB = b!.cluster;
    if (clusterA !== clusterB) {
      throw new Error(`cluster differs for task ${task}: ${clusterA} vs ${clusterB}`);
    }
    pairs.push({ id: task, cluster: clusterA, a: aVal, b: bVal });
  }
  if (!pairs.length) return null;

  const stats = clusteredPairedDelta(pairs, { seed, draws });
  return {
    k: control.k,
    metric,
    n_tasks: stats.n_pairs,
    n_clusters: stats.n_clusters,
    dropped_tasks: dropped,
    control_mean: stats.mean_a,
    candidate_mean: stats.mean_b,
    delta: stats.delta,
    ci95: stats.ci95,
    p_two_sided: stats.p_two_sided,
    p_greater: stats.p_greater,
    p_less: stats.p_less,
    p_method: stats.p_method,
    se_cluster: stats.se_cluster,
  };
}

/**
 * Paired arm delta for pass@1, pass^k, or pass@k with task-clustered bootstrap 95% CIs
 * reusing clusteredPairedDelta from src/runner/stats/paired.ts. Returns null when 0 tasks qualify in both arms.
 */
export function pairedReliabilityDelta(
  controlTrials: readonly ReliabilityTrial[],
  candidateTrials: readonly ReliabilityTrial[],
  options?: { k?: number; metric?: ReliabilityMetric; seed?: number; draws?: number },
): PairedReliabilityDelta | null {
  const k = options?.k ?? 3;
  const metric = options?.metric ?? "pass_pow_k";
  const seed = options?.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const draws = options?.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const control = summarizeReliability(controlTrials, { k });
  const candidate = summarizeReliability(candidateTrials, { k });
  return pairedDeltaFromSummaries(control, candidate, metric, seed, draws);
}

/** Compare control vs candidate arms across pass@1, pass@k, and pass^k with clustered bootstrap 95% CIs. */
export function compareReliability(
  controlTrials: readonly ReliabilityTrial[],
  candidateTrials: readonly ReliabilityTrial[],
  options?: { k?: number; seed?: number; draws?: number },
): ReliabilityComparison {
  const k = options?.k ?? 3;
  const seed = options?.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const draws = options?.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const control = summarizeReliability(controlTrials, { k });
  const candidate = summarizeReliability(candidateTrials, { k });
  return {
    k,
    control,
    candidate,
    pass_at_1: pairedDeltaFromSummaries(control, candidate, "pass_at_1", seed, draws),
    pass_at_k: pairedDeltaFromSummaries(control, candidate, "pass_at_k", seed, draws),
    pass_pow_k: pairedDeltaFromSummaries(control, candidate, "pass_pow_k", seed, draws),
  };
}

/**
 * Classify a single task pass rate into its evaluation lane:
 *   - regression:   rate >= 0.95 (saturated CI regression guard)
 *   - above_target: 0.70 < rate < 0.95 (graduation watchlist)
 *   - capability:   0.40 <= rate <= 0.70 (active headroom)
 *   - below_target: 0.10 <= rate < 0.40
 *   - floor:        rate < 0.10
 */
export function classifyTaskLane(rate: number, regressionMin: number = DEFAULT_LANE_THRESHOLDS.regression_min): EvalLane {
  if (!finite(rate) || rate < 0 || rate > 1) {
    throw new RangeError(`pass rate must be a finite number in [0, 1], got ${rate}`);
  }
  if (!finite(regressionMin) || regressionMin < 0 || regressionMin > 1) {
    throw new RangeError(`regression_min_pass_rate must be a finite number in [0, 1], got ${regressionMin}`);
  }
  if (rate >= regressionMin - EPS) return "regression";
  if (rate > DEFAULT_LANE_THRESHOLDS.capability_max + EPS) return "above_target";
  if (rate >= DEFAULT_LANE_THRESHOLDS.capability_min - EPS) return "capability";
  if (rate >= DEFAULT_LANE_THRESHOLDS.below_target_min - EPS) return "below_target";
  return "floor";
}

function checkRegressionPair(
  slice: string,
  arm: string | undefined,
  curPass: number | null,
  refPass: number | null,
  curCost: number | null,
  refCost: number | null,
  curLat: number | null,
  refLat: number | null,
  t: RegressionGateThresholds,
): RegressionFlag[] {
  const flags: RegressionFlag[] = [];
  if (curPass !== null && refPass !== null) {
    const drop = refPass - curPass;
    if (drop > t.max_pass_rate_drop + EPS) {
      flags.push({
        slice,
        ...(arm !== undefined ? { arm } : {}),
        kind: "pass_rate_drop",
        metric: "pass_at_1",
        current: curPass,
        reference: refPass,
        change: drop,
        threshold: t.max_pass_rate_drop,
        message: `slice ${slice}${arm ? ` (${arm})` : ""}: pass rate dropped ${(drop * 100).toFixed(1)}pp (${(refPass * 100).toFixed(1)}% -> ${(curPass * 100).toFixed(1)}%), exceeding ${(t.max_pass_rate_drop * 100).toFixed(1)}pp limit`,
      });
    }
  }
  if (curCost !== null && refCost !== null && refCost > 0) {
    const increase = curCost / refCost - 1;
    if (increase > t.max_cost_spike_ratio + EPS) {
      flags.push({
        slice,
        ...(arm !== undefined ? { arm } : {}),
        kind: "cost_spike",
        metric: "mean_cost_usd",
        current: curCost,
        reference: refCost,
        change: increase,
        threshold: t.max_cost_spike_ratio,
        message: `slice ${slice}${arm ? ` (${arm})` : ""}: mean cost rose +${(increase * 100).toFixed(1)}% ($${refCost.toFixed(4)} -> $${curCost.toFixed(4)}), exceeding +${(t.max_cost_spike_ratio * 100).toFixed(0)}% limit`,
      });
    }
  }
  if (curLat !== null && refLat !== null && refLat > 0) {
    const increase = curLat / refLat - 1;
    if (increase > t.max_p95_latency_spike_ratio + EPS) {
      flags.push({
        slice,
        ...(arm !== undefined ? { arm } : {}),
        kind: "latency_spike",
        metric: "p95_latency_s",
        current: curLat,
        reference: refLat,
        change: increase,
        threshold: t.max_p95_latency_spike_ratio,
        message: `slice ${slice}${arm ? ` (${arm})` : ""}: p95 latency rose +${(increase * 100).toFixed(1)}% (${refLat.toFixed(2)}s -> ${curLat.toFixed(2)}s), exceeding +${(t.max_p95_latency_spike_ratio * 100).toFixed(0)}% limit`,
      });
    }
  }
  return flags;
}

/**
 * Classify tasks into Regression (>=95%), Above-target (70-95%), Capability (40-70%), Below-target (10-40%), and Floor (<10%)
 * lanes from per-task control/baseline pass rates. When optional current vs reference metrics are supplied, also emits
 * task-level regression alerts for regression-lane tasks.
 */
export function classifyLanes(
  input: readonly TaskBaselineInput[] | Readonly<Record<string, number | null | undefined>>,
  options?: { thresholds?: Partial<RegressionGateThresholds> },
): LaneClassification {
  const rows: TaskBaselineInput[] = Array.isArray(input)
    ? [...input]
    : Object.entries(input).map(([task, pass_rate]) => ({ task, pass_rate }));
  rows.sort((a, b) => cmpLex(a.task, b.task));

  const thresholds = resolveThresholds(options?.thresholds);
  const byLane: Record<EvalLane, string[]> = {
    regression: [],
    capability: [],
    above_target: [],
    below_target: [],
    floor: [],
  };
  const counts = emptyLaneCounts();
  const tasks: ClassifiedTask[] = [];
  const unclassified: string[] = [];
  const alerts: RegressionFlag[] = [];

  for (const row of rows) {
    if (row.pass_rate === null || row.pass_rate === undefined) {
      unclassified.push(row.task);
      continue;
    }
    const lane = classifyTaskLane(row.pass_rate, thresholds.regression_min_pass_rate);
    byLane[lane].push(row.task);
    counts[lane]++;

    const curPass = row.current_pass_rate !== undefined && row.current_pass_rate !== null ? row.current_pass_rate : null;
    if (curPass !== null && (!finite(curPass) || curPass < 0 || curPass > 1)) {
      throw new RangeError(`current_pass_rate for ${row.task} must be in [0, 1], got ${curPass}`);
    }
    const curCost = finite(row.cost_usd) && row.cost_usd >= 0 ? row.cost_usd : null;
    const refCost = finite(row.ref_cost_usd) && row.ref_cost_usd >= 0 ? row.ref_cost_usd : null;
    const curLat = finite(row.p95_latency_s) && row.p95_latency_s >= 0 ? row.p95_latency_s : null;
    const refLat = finite(row.ref_p95_latency_s) && row.ref_p95_latency_s >= 0 ? row.ref_p95_latency_s : null;

    const item: ClassifiedTask = {
      task: row.task,
      lane,
      pass_rate: row.pass_rate,
      ...(row.slice !== undefined ? { slice: row.slice } : {}),
      ...(row.current_pass_rate !== undefined ? { current_pass_rate: curPass, pass_rate_delta: curPass !== null ? curPass - row.pass_rate : null } : {}),
      ...(row.cost_usd !== undefined || row.ref_cost_usd !== undefined ? { cost_ratio: curCost !== null && refCost !== null && refCost > 0 ? curCost / refCost : null } : {}),
      ...(row.p95_latency_s !== undefined || row.ref_p95_latency_s !== undefined ? { p95_latency_ratio: curLat !== null && refLat !== null && refLat > 0 ? curLat / refLat : null } : {}),
    };
    tasks.push(item);

    if (lane === "regression") {
      alerts.push(
        ...checkRegressionPair(row.slice ?? row.task, undefined, curPass, row.pass_rate, curCost, refCost, curLat, refLat, thresholds),
      );
    }
  }

  return { tasks, by_lane: byLane, counts, total: tasks.length, unclassified, regression_alerts: alerts };
}

function slicePassRate(s: RegressionSliceMetric): number | null {
  const raw = s.pass_at_1 !== undefined ? s.pass_at_1 : s.pass_rate;
  if (raw === null || raw === undefined) return null;
  if (!finite(raw) || raw < 0 || raw > 1) throw new RangeError(`slice ${s.slice} pass rate must be in [0, 1], got ${raw}`);
  return raw;
}

function nonNegFinite(x: number | null | undefined): number | null {
  return finite(x) && x >= 0 ? x : null;
}

/**
 * Evaluate regression-lane slices against reference slices.
 * Flags any regression-lane slice (reference pass rate >= 95%, or explicitly labeled lane="regression") with:
 *   - >2pp (>0.02) pass-rate drop, OR
 *   - >20% mean cost spike, OR
 *   - >20% p95 latency spike.
 */
export function evaluateRegressionGate(
  slices: readonly RegressionSliceMetric[],
  refSlices: readonly RegressionSliceMetric[],
  thresholds?: Partial<RegressionGateThresholds>,
): RegressionGateResult {
  const t = resolveThresholds(thresholds);
  const bySliceArm = new Map<string, RegressionSliceMetric>();
  const bySlice = new Map<string, RegressionSliceMetric[]>();
  for (const ref of refSlices) {
    if (ref.arm !== undefined) bySliceArm.set(`${ref.slice}\u0000${ref.arm}`, ref);
    const list = bySlice.get(ref.slice) ?? [];
    list.push(ref);
    bySlice.set(ref.slice, list);
  }

  const flags: RegressionFlag[] = [];
  const regressionSlices = new Set<string>();
  const unmeasuredRegressionSlices = new Set<string>();
  const matchedRefs = new Set<RegressionSliceMetric>();
  let checked = 0;

  for (const cur of slices) {
    const exact = cur.arm !== undefined ? bySliceArm.get(`${cur.slice}\u0000${cur.arm}`) : undefined;
    const candidates = bySlice.get(cur.slice);
    const ref = exact ?? (candidates && candidates.length === 1 ? candidates[0] : undefined);
    if (!ref) continue;
    matchedRefs.add(ref);

    const refPass = slicePassRate(ref);
    const curPass = slicePassRate(cur);
    if (ref.lane === undefined && refPass === null) continue;
    checked++;

    const isRegression = ref.lane !== undefined
      ? ref.lane === "regression"
      : refPass !== null && refPass >= t.regression_min_pass_rate - EPS;
    if (!isRegression) continue;

    const curCost = nonNegFinite(cur.mean_cost_usd);
    const refCost = nonNegFinite(ref.mean_cost_usd);
    const curLat = nonNegFinite(cur.p95_latency_s);
    const refLat = nonNegFinite(ref.p95_latency_s);

    regressionSlices.add(cur.slice);
    if (
      curPass === null ||
      refPass === null ||
      (refCost !== null && refCost > 0 && curCost === null) ||
      (refLat !== null && refLat > 0 && curLat === null)
    ) {
      unmeasuredRegressionSlices.add(cur.slice);
    }
    flags.push(
      ...checkRegressionPair(
        cur.slice,
        cur.arm,
        curPass,
        refPass,
        curCost,
        refCost,
        curLat,
        refLat,
        t,
      ),
    );
  }

  for (const ref of refSlices) {
    if (matchedRefs.has(ref)) continue;
    const refPass = slicePassRate(ref);
    if (ref.lane === undefined && refPass === null) continue;
    checked++;

    const isRegression = ref.lane !== undefined
      ? ref.lane === "regression"
      : refPass !== null && refPass >= t.regression_min_pass_rate - EPS;
    if (!isRegression) continue;

    regressionSlices.add(ref.slice);
    unmeasuredRegressionSlices.add(ref.slice);
  }

  const status: RegressionGateStatus = flags.length > 0
    ? "fail"
    : checked === 0 || unmeasuredRegressionSlices.size > 0
      ? "insufficient_data"
      : "pass";

  return {
    status,
    passed: status === "pass" ? true : status === "fail" ? false : null,
    checked_slices: checked,
    regression_slices: [...regressionSlices].sort(cmpLex),
    unmeasured_regression_slices: [...unmeasuredRegressionSlices].sort(cmpLex),
    flags,
    thresholds: t,
  };
}

/** Type-7 linear interpolation percentile (matches NumPy percentile and R quantile type 7). */
export function percentile(values: readonly number[], p: number): number | null {
  if (!finite(p) || p < 0 || p > 1) throw new RangeError(`percentile p must be in [0, 1], got ${p}`);
  const valid = values.filter(finite);
  if (!valid.length) return null;
  valid.sort((a, b) => a - b);
  if (valid.length === 1) return valid[0]!;
  const idx = p * (valid.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return valid[lo]! + frac * (valid[hi]! - valid[lo]!);
}

function latencySecondsOf(row: SliceTrialRow): number | null {
  if (finite(row.wall_ms) && row.wall_ms >= 0) return row.wall_ms / 1000;
  if (finite(row.wall_s) && row.wall_s >= 0) return row.wall_s;
  return null;
}

/**
 * Build a per-slice capability x cost x latency matrix across arms.
 * Emits one row per (slice, arm) with pass@1, pass^3 (null when min_trials_per_task < 3),
 * mean cost, p50/p95 latency, lane graduation counts, and optional control-arm deltas + regression flags.
 */
export function buildSliceMatrix(
  trials: readonly SliceTrialRow[],
  options?: BuildSliceMatrixOptions,
): SliceMatrix {
  const controlArm = options?.controlArm ?? null;
  const sliceSet = new Set<string>(options?.slices ?? []);
  const armSet = new Set<string>(options?.arms ?? []);
  if (controlArm !== null && trials.some((r) => r.arm === controlArm)) armSet.add(controlArm);

  const grouped = new Map<string, SliceTrialRow[]>();
  for (const row of trials) {
    if (typeof row.task !== "string" || !row.task) throw new RangeError("slice trial row is missing a non-empty task id");
    if (typeof row.arm !== "string" || !row.arm) throw new RangeError("slice trial row is missing a non-empty arm");
    if (typeof row.slice !== "string" || !row.slice) throw new RangeError("slice trial row is missing a non-empty slice");
    sliceSet.add(row.slice);
    armSet.add(row.arm);
    const key = `${row.slice}\u0000${row.arm}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const slices = options?.slices
    ? [...new Set([...options.slices, ...[...sliceSet].filter((s) => !options.slices!.includes(s)).sort(cmpLex)])]
    : [...sliceSet].sort(cmpLex);
  const arms = options?.arms
    ? [...new Set([...options.arms, ...[...armSet].filter((a) => !options.arms!.includes(a)).sort(cmpLex)])]
    : [...armSet].sort((a, b) => (controlArm && a === controlArm ? -1 : controlArm && b === controlArm ? 1 : cmpLex(a, b)));

  const thresholds = resolveThresholds(options?.thresholds);

  interface CellDetail {
    row: SliceMatrixRow;
    allTasks: Set<string>;
    perTask: Map<string, TaskReliability>;
    taskCosts: Map<string, number[]>;
    taskLatencies: Map<string, number[]>;
  }

  const details = new Map<string, CellDetail>();
  for (const slice of slices) {
    for (const arm of arms) {
      const cell = grouped.get(`${slice}\u0000${arm}`) ?? [];
      const validRows: SliceTrialRow[] = [];
      const allTasks = new Set<string>();
      const costs: number[] = [];
      const latencies: number[] = [];
      const taskCosts = new Map<string, number[]>();
      const taskLatencies = new Map<string, number[]>();
      for (const r of cell) {
        allTasks.add(r.task);
        if (finite(r.cost_usd) && r.cost_usd >= 0) {
          costs.push(r.cost_usd);
          const tc = taskCosts.get(r.task) ?? [];
          tc.push(r.cost_usd);
          taskCosts.set(r.task, tc);
        }
        const lat = latencySecondsOf(r);
        if (lat !== null) {
          latencies.push(lat);
          const tl = taskLatencies.get(r.task) ?? [];
          tl.push(lat);
          taskLatencies.set(r.task, tl);
        }
        const passed = parseBinaryPass(r.passed, r.task);
        if (passed !== null) validRows.push(r);
      }

      const knownTasks = [...allTasks];
      const summary = summarizeReliability(validRows, { k: 3, tasks: knownTasks });
      const taskRates: TaskBaselineInput[] = summary.per_task.map((t) => ({ task: t.task, pass_rate: t.pass_at_1 }));
      const laneCounts = classifyLanes(taskRates, { thresholds }).counts;
      const passPow3 = summary.tasks > 0 && summary.min_trials_per_task >= 3 ? summary.pass_pow_k : null;

      const row: SliceMatrixRow = {
        slice,
        arm,
        tasks: summary.tasks,
        trials: summary.trials,
        min_trials_per_task: summary.min_trials_per_task,
        pass_at_1: summary.pass_at_1,
        pass_pow_3: passPow3,
        mean_cost_usd: meanOf(costs),
        p50_latency_s: percentile(latencies, 0.5),
        p95_latency_s: percentile(latencies, 0.95),
        lane_counts: laneCounts,
        shared_tasks: null,
        unmatched_tasks: null,
        delta_pass_at_1: null,
        delta_pass_pow_3: null,
        cost_ratio: null,
        p95_latency_ratio: null,
        regression_flags: [],
      };
      details.set(`${slice}\u0000${arm}`, {
        row,
        allTasks,
        perTask: new Map(summary.per_task.map((t) => [t.task, t])),
        taskCosts,
        taskLatencies,
      });
    }
  }

  const subsetPassAt1 = (cell: CellDetail, taskList: readonly string[]): number | null => {
    const p1: number[] = [];
    for (const t of taskList) {
      const tr = cell.perTask.get(t);
      if (tr && tr.pass_at_1 !== null) p1.push(tr.pass_at_1);
    }
    return meanOf(p1);
  };

  const pairedResourceMetrics = (
    ctrlCell: CellDetail,
    armCell: CellDetail,
    taskPool: readonly string[],
  ) => {
    const taskCostMean = (cell: CellDetail, tasks: readonly string[]): number | null =>
      meanOf(tasks.map((t) => meanOf(cell.taskCosts.get(t)!)!));
    const ctrlCostTasks = taskPool.filter((t) => (ctrlCell.taskCosts.get(t)?.length ?? 0) > 0);
    const pairedCostTasks = ctrlCostTasks.filter((t) => (armCell.taskCosts.get(t)?.length ?? 0) > 0);
    const refCost = pairedCostTasks.length > 0
      ? taskCostMean(ctrlCell, pairedCostTasks)
      : ctrlCostTasks.length > 0
        ? taskCostMean(ctrlCell, ctrlCostTasks)
        : null;
    const curCost = pairedCostTasks.length > 0
      ? taskCostMean(armCell, pairedCostTasks)
      : null;

    const ctrlLatTasks = taskPool.filter((t) => (ctrlCell.taskLatencies.get(t)?.length ?? 0) > 0);
    const pairedLatTasks = ctrlLatTasks.filter((t) => (armCell.taskLatencies.get(t)?.length ?? 0) > 0);
    const refLat = pairedLatTasks.length > 0
      ? percentile(pairedLatTasks.flatMap((t) => ctrlCell.taskLatencies.get(t)!), 0.95)
      : ctrlLatTasks.length > 0
        ? percentile(ctrlLatTasks.flatMap((t) => ctrlCell.taskLatencies.get(t)!), 0.95)
        : null;
    const curLat = pairedLatTasks.length > 0
      ? percentile(pairedLatTasks.flatMap((t) => armCell.taskLatencies.get(t)!), 0.95)
      : null;

    return { refCost, curCost, refLat, curLat };
  };

  const rows: SliceMatrixRow[] = [];
  const gateCurrent: RegressionSliceMetric[] = [];
  const gateRefs: RegressionSliceMetric[] = [];
  const seenGateRefSlices = new Set<string>();
  const partialFrozenSlices = new Set<string>();

  for (const slice of slices) {
    const sliceTaskSet = new Set<string>();
    for (const arm of arms) {
      const cell = details.get(`${slice}\u0000${arm}`);
      if (cell) for (const t of cell.allTasks) sliceTaskSet.add(t);
    }
    const sliceAllTasks = [...sliceTaskSet].sort(cmpLex);

    const ctrlDetail = controlArm !== null ? details.get(`${slice}\u0000${controlArm}`) : undefined;
    const ctrl = ctrlDetail?.row;
    const ctrlGradedTasks = ctrlDetail
      ? [...ctrlDetail.perTask.values()].filter((t) => t.pass_at_1 !== null).map((t) => t.task)
      : [];
    const ctrlGradedSet = new Set(ctrlGradedTasks);
    const frozenTaskLanes = options?.taskLanes;
    const frozenRegTasks = frozenTaskLanes
      ? sliceAllTasks.filter((t) => frozenTaskLanes[t] === "regression")
      : [];

    for (const arm of arms) {
      const cellDetail = details.get(`${slice}\u0000${arm}`)!;
      const row = cellDetail.row;
      if (controlArm !== null && ctrlDetail && ctrl) {
        const armGradedTasks = [...cellDetail.perTask.values()].filter((t) => t.pass_at_1 !== null).map((t) => t.task);
        const armGradedSet = new Set(armGradedTasks);
        const sharedGraded = ctrlGradedTasks.filter((t) => armGradedSet.has(t));
        const unionGraded = new Set([...ctrlGradedTasks, ...armGradedTasks]);
        const sharedAll = [...ctrlDetail.allTasks].filter((t) => cellDetail.allTasks.has(t));

        row.shared_tasks = sharedGraded.length;
        row.unmatched_tasks = unionGraded.size - sharedGraded.length;

        if (sharedGraded.length > 0) {
          const diffs = sharedGraded.map((t) => cellDetail.perTask.get(t)!.pass_at_1! - ctrlDetail.perTask.get(t)!.pass_at_1!);
          row.delta_pass_at_1 = meanOf(diffs);
        }
        if (row.pass_pow_3 !== null && ctrl.pass_pow_3 !== null) {
          const sharedK3 = sharedGraded.filter(
            (t) => cellDetail.perTask.get(t)!.pass_pow_k !== null && ctrlDetail.perTask.get(t)!.pass_pow_k !== null,
          );
          if (sharedK3.length > 0) {
            row.delta_pass_pow_3 = meanOf(
              sharedK3.map((t) => cellDetail.perTask.get(t)!.pass_pow_k! - ctrlDetail.perTask.get(t)!.pass_pow_k!),
            );
          }
        }

        const rowRes = pairedResourceMetrics(ctrlDetail, cellDetail, sharedAll);
        row.cost_ratio = rowRes.curCost !== null && rowRes.refCost !== null && rowRes.refCost > 0
          ? rowRes.curCost / rowRes.refCost
          : null;
        row.p95_latency_ratio = rowRes.curLat !== null && rowRes.refLat !== null && rowRes.refLat > 0
          ? rowRes.curLat / rowRes.refLat
          : null;

        const gated = arm !== controlArm && (!options?.gateArms || options.gateArms.includes(arm));
        if (gated) {
          const ctrlWholeIsReg = !frozenTaskLanes && ctrl.pass_at_1 !== null && ctrl.pass_at_1 >= thresholds.regression_min_pass_rate - EPS;
          let refMetric: RegressionSliceMetric;
          let curMetric: RegressionSliceMetric;

          if (frozenTaskLanes && frozenRegTasks.length > 0) {
            const ctrlRegGraded = frozenRegTasks.filter((t) => ctrlGradedSet.has(t));
            const sharedRegGraded = ctrlRegGraded.filter((t) => armGradedSet.has(t));
            if (sharedRegGraded.length < frozenRegTasks.length) partialFrozenSlices.add(slice);
            const evalTasks = sharedRegGraded.length > 0 ? sharedRegGraded : ctrlRegGraded;
            const res = pairedResourceMetrics(ctrlDetail, cellDetail, frozenRegTasks);
            refMetric = {
              slice,
              lane: "regression",
              pass_at_1: subsetPassAt1(ctrlDetail, evalTasks),
              mean_cost_usd: res.refCost,
              p95_latency_s: res.refLat,
            };
            curMetric = {
              slice,
              arm,
              pass_at_1: sharedRegGraded.length > 0 ? subsetPassAt1(cellDetail, sharedRegGraded) : null,
              mean_cost_usd: res.curCost,
              p95_latency_s: res.curLat,
            };
          } else if (ctrlWholeIsReg) {
            const evalTasks = sharedGraded.length > 0 ? sharedGraded : ctrlGradedTasks;
            const res = pairedResourceMetrics(ctrlDetail, cellDetail, sliceAllTasks);
            refMetric = {
              slice,
              lane: "regression",
              pass_at_1: subsetPassAt1(ctrlDetail, evalTasks),
              mean_cost_usd: res.refCost,
              p95_latency_s: res.refLat,
            };
            curMetric = {
              slice,
              arm,
              pass_at_1: sharedGraded.length > 0 ? subsetPassAt1(cellDetail, sharedGraded) : null,
              mean_cost_usd: res.curCost,
              p95_latency_s: res.curLat,
            };
          } else {
            const evalTasks = sharedGraded.length > 0 ? sharedGraded : ctrlGradedTasks;
            const res = pairedResourceMetrics(ctrlDetail, cellDetail, sliceAllTasks);
            const nonRegLane: EvalLane | undefined = frozenTaskLanes
              ? (sliceAllTasks.length > 0 ? "capability" : undefined)
              : (ctrl.pass_at_1 !== null ? classifyTaskLane(ctrl.pass_at_1, thresholds.regression_min_pass_rate) : undefined);
            refMetric = {
              slice,
              ...(nonRegLane !== undefined ? { lane: nonRegLane } : {}),
              pass_at_1: subsetPassAt1(ctrlDetail, evalTasks),
              mean_cost_usd: res.refCost,
              p95_latency_s: res.refLat,
            };
            curMetric = {
              slice,
              arm,
              pass_at_1: sharedGraded.length > 0 ? subsetPassAt1(cellDetail, sharedGraded) : null,
              mean_cost_usd: res.curCost,
              p95_latency_s: res.curLat,
            };
          }

          const singleGate = evaluateRegressionGate([curMetric], [refMetric], thresholds);
          row.regression_flags = singleGate.flags;
          gateCurrent.push(curMetric);
          if (!seenGateRefSlices.has(`${slice}\u0000${arm}`)) {
            seenGateRefSlices.add(`${slice}\u0000${arm}`);
            gateRefs.push({ ...refMetric, arm });
          }
        }
      }
      rows.push(row);
    }
  }

  let regressionGate = controlArm !== null
    ? evaluateRegressionGate(gateCurrent, gateRefs, thresholds)
    : null;
  if (regressionGate && partialFrozenSlices.size > 0) {
    const mergedUnmeasured = [...new Set([...regressionGate.unmeasured_regression_slices, ...partialFrozenSlices])].sort(cmpLex);
    const status: RegressionGateStatus = regressionGate.flags.length > 0
      ? "fail"
      : regressionGate.checked_slices === 0 || mergedUnmeasured.length > 0
        ? "insufficient_data"
        : "pass";
    regressionGate = {
      ...regressionGate,
      status,
      passed: status === "pass" ? true : status === "fail" ? false : null,
      unmeasured_regression_slices: mergedUnmeasured,
    };
  }

  return { rows, slices, arms, control_arm: controlArm, regression_gate: regressionGate };
}

const cleanCell = (s: string) => s.replace(/\|/g, "/").replace(/[\r\n]+/g, " ").trim();
const fmtPct = (x: number | null, evalPlanSafe: boolean, denom?: number): string => {
  if (x === null) return "n/a";
  const pct = (x * 100).toFixed(1) + "%";
  if (evalPlanSafe && pct === "0.0%") return x === 0 && denom !== undefined ? `0.0% (0 of ${denom})` : "0.0 pct";
  return pct;
};
const fmtDeltaPp = (x: number | null, isControl: boolean): string => {
  if (isControl) return "base";
  if (x === null) return "n/a";
  const rounded = Math.round(x * 1000) / 10;
  const pp = Object.is(rounded, -0) ? 0 : rounded;
  return (pp >= 0 ? "+" : "") + pp.toFixed(1) + "pp";
};
const fmtRatio = (x: number | null, isControl: boolean): string => {
  if (isControl) return "base";
  return x === null ? "n/a" : x.toFixed(2) + "x";
};
const fmtCost = (x: number | null): string => (x === null ? "n/a" : "$" + x.toFixed(2));
const fmtLat = (x: number | null): string => (x === null ? "n/a" : x.toFixed(1) + "s");
const fmtLanes = (c: LaneCounts): string => `R:${c.regression} C:${c.capability} A:${c.above_target} B:${c.below_target} F:${c.floor}`;
const fmtCount = (n: number, unit: string, evalPlanSafe: boolean): string => (evalPlanSafe ? `${n} ${unit}` : String(n));

/** Render a SliceMatrix (or row array) as a plain Markdown table. */
export function formatSliceMatrixMarkdown(
  input: SliceMatrix | readonly SliceMatrixRow[],
  options?: FormatSliceMatrixOptions,
): string {
  const rows: readonly SliceMatrixRow[] = Array.isArray(input) ? input : (input as SliceMatrix).rows;
  const controlArm = Array.isArray(input) ? null : (input as SliceMatrix).control_arm;
  const evalPlanSafe = options?.evalPlanSafe ?? false;
  const heading = options?.title ? `### ${options.title}\n\n` : "";
  if (!rows.length) return heading + (options?.emptyText ?? "No slice rows.") + "\n";

  const hasComparison = controlArm !== null || rows.some(
    (r) => r.delta_pass_at_1 !== null || r.delta_pass_pow_3 !== null || r.cost_ratio !== null || r.p95_latency_ratio !== null || r.regression_flags.length > 0,
  );

  const lines: string[] = [];
  if (hasComparison) {
    lines.push("| Slice | Arm | Tasks | Trials | pass@1 | pass^3 | d(pass@1) | d(pass^3) | Mean cost | Cost ratio | p50 lat | p95 lat | p95 ratio | Lanes (R/C/A/B/F) | Flags |");
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|");
    for (const r of rows) {
      const isControl = controlArm !== null && r.arm === controlArm;
      const flags = r.regression_flags.length ? r.regression_flags.map((f) => f.kind).join(", ") : "none";
      lines.push(
        `| ${cleanCell(r.slice)} | ${cleanCell(r.arm)} | ${fmtCount(r.tasks, "tasks", evalPlanSafe)} | ${fmtCount(r.trials, "trials", evalPlanSafe)} | ${fmtPct(r.pass_at_1, evalPlanSafe, r.tasks)} | ${fmtPct(r.pass_pow_3, evalPlanSafe, r.tasks)} | ${fmtDeltaPp(r.delta_pass_at_1, isControl)} | ${fmtDeltaPp(r.delta_pass_pow_3, isControl)} | ${fmtCost(r.mean_cost_usd)} | ${fmtRatio(r.cost_ratio, isControl)} | ${fmtLat(r.p50_latency_s)} | ${fmtLat(r.p95_latency_s)} | ${fmtRatio(r.p95_latency_ratio, isControl)} | ${fmtLanes(r.lane_counts)} | ${flags} |`,
      );
    }
  } else {
    lines.push("| Slice | Arm | Tasks | Trials | pass@1 | pass^3 | Mean cost | p50 lat | p95 lat | Lanes (R/C/A/B/F) |");
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---|");
    for (const r of rows) {
      lines.push(
        `| ${cleanCell(r.slice)} | ${cleanCell(r.arm)} | ${fmtCount(r.tasks, "tasks", evalPlanSafe)} | ${fmtCount(r.trials, "trials", evalPlanSafe)} | ${fmtPct(r.pass_at_1, evalPlanSafe, r.tasks)} | ${fmtPct(r.pass_pow_3, evalPlanSafe, r.tasks)} | ${fmtCost(r.mean_cost_usd)} | ${fmtLat(r.p50_latency_s)} | ${fmtLat(r.p95_latency_s)} | ${fmtLanes(r.lane_counts)} |`,
      );
    }
  }
  return heading + lines.join("\n") + "\n";
}
