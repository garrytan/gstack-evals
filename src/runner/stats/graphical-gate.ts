// Closed Bretz/Maurer graphical gatekeeping, Lan-DeMets O'Brien-Fleming spending,
// continuous cost-efficiency bar, and mutually exclusive decision table for dtu-e2e.
//
// References:
// - Bretz, Maurer, Brannath, Posch (2009), "A graphical approach to sequentially rejective
//   multiple test procedures", Statistics in Medicine 28(4):586-604.
// - Maurer & Bretz (2013), "Multiple testing in group sequential trials using graphical
//   approaches", Statistics in Biopharmaceutical Research 5(4):311-320.
// - Lan & DeMets (1983), "Discrete sequential boundaries for clinical trials", Biometrika 70(3):659-663.
import {
  clusteredPairedDelta,
  holmAdjusted,
  normalQuantile,
  type PairedDelta,
  type PairedItem,
} from "./paired.ts";
import { marginShiftedSignFlipP } from "./sign-flip.ts";

const EPS = 1e-12;

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
    Math.exp(-ax * ax);
  return sign * (1 - poly);
}

/** Standard normal PDF. */
export function normalPdf(z: number): number {
  return Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * One-sided Lan-DeMets O'Brien-Fleming alpha-spending function at information fraction t in [0, 1].
 * alpha*(t) = 2 - 2 * Phi(z_{1 - alpha/2} / sqrt(t)) for 0 < t < 1.
 */
export function obfSpending(alpha: number, t: number): number {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 0.5) {
    throw new Error("alpha must lie strictly in (0, 0.5)");
  }
  if (!Number.isFinite(t) || t < 0 || t > 1) {
    throw new Error("information fraction t must lie in [0, 1]");
  }
  if (t === 0) return 0;
  if (t === 1) return alpha;
  const zHalf = normalQuantile(1 - alpha / 2);
  return Math.min(alpha, Math.max(0, 2 * (1 - normalCdf(zHalf / Math.sqrt(t)))));
}

/**
 * Exact bivariate normal probability P(Z1 < c1, Z2 >= c2) where (Z1, Z2) are standard normal
 * with Corr(Z1, Z2) = sqrt(t1), computed via composite Simpson quadrature.
 */
function probContinueAndReject(c1: number, c2: number, t1: number): number {
  const rho = Math.sqrt(t1);
  const sd = Math.sqrt(1 - t1);
  const lo = -10;
  const hi = Math.min(c1, 10);
  if (hi <= lo) return 0;
  const steps = 400;
  const h = (hi - lo) / steps;
  let sum = 0;
  for (let i = 0; i <= steps; i++) {
    const z1 = lo + i * h;
    const weight = i === 0 || i === steps ? 1 : i % 2 === 1 ? 4 : 2;
    const cond = 1 - normalCdf((c2 - rho * z1) / sd);
    sum += weight * normalPdf(z1) * cond;
  }
  return (sum * h) / 3;
}

export interface TwoLookBoundaries {
  alpha: number;
  t1: number;
  interim_p: number;
  interim_z: number;
  final_p: number;
  final_z: number;
  total_type1: number;
}

/**
 * Computes exact one-sided two-look Lan-DeMets O'Brien-Fleming p-value and z boundaries
 * at information fraction t1 (default 0.5) and final look t2 = 1.0.
 */
const obfBoundaryCache = new Map<string, TwoLookBoundaries>();

export function obfTwoLookBoundaries(alpha: number, t1 = 0.5): TwoLookBoundaries {
  if (!Number.isFinite(t1) || t1 <= 0 || t1 >= 1) {
    throw new Error("interim information fraction t1 must lie strictly in (0, 1)");
  }
  const key = alpha.toPrecision(15) + ":" + t1.toPrecision(15);
  const cached = obfBoundaryCache.get(key);
  if (cached) return cached;
  const interimP = obfSpending(alpha, t1);
  const interimZ = normalQuantile(1 - interimP);
  const remaining = alpha - interimP;
  let lo = 0;
  let hi = 8;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (probContinueAndReject(interimZ, mid, t1) > remaining) lo = mid;
    else hi = mid;
  }
  const finalZ = (lo + hi) / 2;
  const finalP = 1 - normalCdf(finalZ);
  const totalType1 = interimP + probContinueAndReject(interimZ, finalZ, t1);
  const result: TwoLookBoundaries = {
    alpha,
    t1,
    interim_p: interimP,
    interim_z: interimZ,
    final_p: finalP,
    final_z: finalZ,
    total_type1: totalType1,
  };
  obfBoundaryCache.set(key, result);
  return result;
}

/**
 * Conditional power at information fraction t under the current-trend alternative (drift = z_obs / sqrt(t)).
 * Used for the non-binding futility check at t = 0.5.
 */
export function conditionalPower(zObserved: number, t: number, zFinalCritical: number): number {
  if (!Number.isFinite(zObserved) || !Number.isFinite(zFinalCritical)) {
    throw new Error("zObserved and zFinalCritical must be finite");
  }
  if (!Number.isFinite(t) || t <= 0 || t >= 1) {
    throw new Error("information fraction t must lie strictly in (0, 1)");
  }
  // Under observed trend theta_hat = z_obs / sqrt(t):
  // Z_2 | Z_1 = z_obs ~ N(z_obs / sqrt(t), 1 - t)
  // P(Z_2 >= z_crit | Z_1 = z_obs) = 1 - Phi((z_crit - z_obs / sqrt(t)) / sqrt(1 - t))
  const meanFinal = zObserved / Math.sqrt(t);
  return 1 - normalCdf((zFinalCritical - meanFinal) / Math.sqrt(1 - t));
}

export interface GraphicalSpec {
  /** Hypothesis identifiers in fixed order. */
  nodes: readonly string[];
  /** Initial weights w_i >= 0 with sum(w_i) <= 1. */
  weights: readonly number[];
  /** Transition matrix G where transitions[i][j] = g_{ij}, g_{ii} = 0, row sum <= 1. */
  transitions: readonly (readonly number[])[];
}

export interface GraphicalStep {
  rejected: string;
  p_value: number;
  threshold: number;
  weight_at_rejection: number;
}

export interface GraphicalResult {
  alpha: number;
  rejected: string[];
  retained: string[];
  steps: GraphicalStep[];
  final_weights: Record<string, number>;
}

/**
 * General Bretz, Maurer, Brannath, Posch (2009) Algorithm 1 for sequentially rejective
 * graphical multiple test procedures. Order-invariant (Theorem 1).
 */
export function runBretzMaurerGraph(
  spec: GraphicalSpec,
  pValues: Readonly<Record<string, number>>,
  alpha: number,
): GraphicalResult {
  const m = spec.nodes.length;
  if (m === 0) throw new Error("graphical procedure requires at least one hypothesis");
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) throw new Error("alpha must lie in (0, 1]");
  if (spec.weights.length !== m || spec.transitions.length !== m) {
    throw new Error("weights and transitions dimensions must match nodes.length");
  }
  const seen = new Set<string>();
  let weightSum = 0;
  for (let i = 0; i < m; i++) {
    const id = spec.nodes[i]!;
    if (!id || seen.has(id)) throw new Error("duplicate or empty node id: " + id);
    seen.add(id);
    const wi = spec.weights[i]!;
    if (!Number.isFinite(wi) || wi < -EPS) throw new Error("negative or non-finite weight for " + id);
    weightSum += wi;
    const row = spec.transitions[i]!;
    if (row.length !== m) throw new Error("transition row length mismatch for " + id);
    let rowSum = 0;
    for (let j = 0; j < m; j++) {
      const g = row[j]!;
      if (!Number.isFinite(g) || g < -EPS) throw new Error("negative or non-finite transition weight");
      if (i === j && Math.abs(g) > EPS) throw new Error("self-transition g_{ii} must be 0 for " + id);
      rowSum += g;
    }
    if (rowSum > 1 + 1e-9) throw new Error("transition row sum exceeds 1 for " + id);
    const pv = pValues[id];
    if (!Number.isFinite(pv) || pv < 0 || pv > 1) throw new Error("invalid p-value for " + id + ": " + String(pv));
  }
  if (weightSum > 1 + 1e-9) throw new Error("initial weights sum exceeds 1");

  const active = new Set<number>(Array.from({ length: m }, (_, i) => i));
  const w = [...spec.weights];
  const g = spec.transitions.map((row) => [...row]);
  const steps: GraphicalStep[] = [];
  const rejected: string[] = [];

  while (active.size > 0) {
    let pick: number | null = null;
    let bestRatio = Infinity;
    for (const j of active) {
      const wj = w[j]!;
      if (wj <= EPS) continue;
      const pj = pValues[spec.nodes[j]!]!;
      const threshold = wj * alpha;
      if (pj <= threshold + EPS) {
        const ratio = pj / wj;
        if (pick === null || ratio < bestRatio - EPS || (Math.abs(ratio - bestRatio) <= EPS && j < pick)) {
          pick = j;
          bestRatio = ratio;
        }
      }
    }
    if (pick === null) break;

    const id = spec.nodes[pick]!;
    const wj = w[pick]!;
    steps.push({
      rejected: id,
      p_value: pValues[id]!,
      threshold: wj * alpha,
      weight_at_rejection: wj,
    });
    rejected.push(id);
    active.delete(pick);

    const oldG = g.map((row) => [...row]);
    for (const l of active) {
      w[l] = w[l]! + wj * oldG[pick]![l]!;
    }
    for (const l of active) {
      for (const k of active) {
        if (l === k) {
          g[l]![k] = 0;
        } else {
          const denom = 1 - oldG[l]![pick]! * oldG[pick]![l]!;
          g[l]![k] = denom > EPS ? (oldG[l]![k]! + oldG[l]![pick]! * oldG[pick]![k]!) / denom : 0;
        }
      }
    }
    w[pick] = 0;
  }

  const finalWeights: Record<string, number> = {};
  for (let i = 0; i < m; i++) finalWeights[spec.nodes[i]!] = w[i]!;
  const rejectedSet = new Set(rejected);
  const retained = spec.nodes.filter((id) => !rejectedSet.has(id));
  return { alpha, rejected, retained, steps, final_weights: finalWeights };
}

export type DtuHypothesisId = "H1_beh" | "H2_beh" | "H1_res" | "H2_res" | "H3_voxyz";

export interface DtuGraphPValues {
  H1_beh: number;
  H2_beh: number;
  H1_res: number;
  H2_res: number;
  H3_voxyz: number;
}

export interface DtuGraphOptions {
  /** Total one-sided FWER alpha. Defaults to 0.025 (equivalent to two-sided 0.05). */
  totalAlpha?: number;
  /** Group-sequential look: "single" uses totalAlpha directly; "interim" uses t=t1 OBF; "final" uses t=1.0 OBF. */
  look?: "single" | "interim" | "final";
  /** Interim information fraction when look is "interim" or "final". Defaults to 0.5. */
  t1?: number;
  /** Hypotheses already rejected at the t=t1 interim look, persisted into the final look with recycled alpha. */
  prior_rejected?: readonly DtuHypothesisId[];
}

export interface DtuGraphResult {
  look: "single" | "interim" | "final";
  branch_threshold: number;
  full_threshold: number;
  rejected: Record<DtuHypothesisId, boolean>;
  h3_unlocked: boolean;
  steps: GraphicalStep[];
}

/**
 * Exact closed Bretz/Maurer testing graph for dtu-e2e:
 *   H1_beh (w=0.5) --1.0--> H2_beh --1.0--> H1_res
 *   H1_res (w=0.5) --1.0--> H2_res --1.0--> H1_beh
 *   H3_voxyz receives full recycled alpha ONLY once BOTH H2_beh and H2_res reject.
 *
 * Under Maurer & Bretz (2013), for group-sequential OBF looks at t1=0.5 and t2=1.0:
 *   - Hypotheses tested at branch weight w=0.5 use obfTwoLookBoundaries(0.5 * totalAlpha, t1).
 *   - Hypotheses tested at recycled full weight w=1.0 use obfTwoLookBoundaries(totalAlpha, t1).
 */
export function runDtuClosedGraph(
  pValues: DtuGraphPValues,
  options: DtuGraphOptions = {},
): DtuGraphResult {
  const totalAlpha = options.totalAlpha ?? 0.025;
  const look = options.look ?? "final";
  const t1 = options.t1 ?? 0.5;

  for (const [k, v] of Object.entries(pValues)) {
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error("invalid p-value for " + k + ": " + String(v));
    }
  }

  let branchThreshold: number;
  let fullThreshold: number;
  if (look === "single") {
    branchThreshold = 0.5 * totalAlpha;
    fullThreshold = totalAlpha;
  } else {
    const bHalf = obfTwoLookBoundaries(0.5 * totalAlpha, t1);
    const bFull = obfTwoLookBoundaries(totalAlpha, t1);
    branchThreshold = look === "interim" ? bHalf.interim_p : bHalf.final_p;
    fullThreshold = look === "interim" ? bFull.interim_p : bFull.final_p;
  }

  // Exact closed-testing shortcut for the 4-node recycling subgraph {H1_beh, H2_beh, H1_res, H2_res}
  // with weight-indexed group-sequential boundaries (Maurer & Bretz 2013).
  const rejected: Record<DtuHypothesisId, boolean> = {
    H1_beh: false,
    H2_beh: false,
    H1_res: false,
    H2_res: false,
    H3_voxyz: false,
  };
  const steps: GraphicalStep[] = [];

  // Validate and carry forward hypotheses already rejected at the earlier group-sequential look
  // so their rejection status and recycled alpha persist cleanly without violating graph order.
  const priorSet = new Set<DtuHypothesisId>();
  for (const id of options.prior_rejected ?? []) {
    if (!(id in rejected)) {
      throw new Error("unknown hypothesis in prior_rejected: " + String(id));
    }
    priorSet.add(id);
  }
  if (priorSet.has("H2_beh") && !priorSet.has("H1_beh")) {
    throw new Error("invalid prior_rejected graph order: H2_beh requires H1_beh");
  }
  if (priorSet.has("H2_res") && !priorSet.has("H1_res")) {
    throw new Error("invalid prior_rejected graph order: H2_res requires H1_res");
  }
  if (priorSet.has("H3_voxyz") && (!priorSet.has("H2_beh") || !priorSet.has("H2_res"))) {
    throw new Error("invalid prior_rejected graph order: H3_voxyz requires both H2_beh and H2_res");
  }
  for (const id of options.prior_rejected ?? []) {
    if (!rejected[id]) {
      rejected[id] = true;
      steps.push({ rejected: id, p_value: pValues[id], threshold: 0, weight_at_rejection: 0 });
    }
  }

  const reject = (id: DtuHypothesisId, weight: number, threshold: number) => {
    rejected[id] = true;
    steps.push({ rejected: id, p_value: pValues[id], threshold, weight_at_rejection: weight });
  };

  let progress = true;
  while (progress) {
    progress = false;
    const behDone = rejected.H1_beh && rejected.H2_beh;
    const resDone = rejected.H1_res && rejected.H2_res;

    const behWeight = resDone ? 1.0 : 0.5;
    const behThresh = resDone ? fullThreshold : branchThreshold;
    const resWeight = behDone ? 1.0 : 0.5;
    const resThresh = behDone ? fullThreshold : branchThreshold;

    if (!rejected.H1_beh && pValues.H1_beh <= behThresh + EPS) {
      reject("H1_beh", behWeight, behThresh);
      progress = true;
    }
    if (rejected.H1_beh && !rejected.H2_beh && pValues.H2_beh <= behThresh + EPS) {
      reject("H2_beh", behWeight, behThresh);
      progress = true;
    }
    if (!rejected.H1_res && pValues.H1_res <= resThresh + EPS) {
      reject("H1_res", resWeight, resThresh);
      progress = true;
    }
    if (rejected.H1_res && !rejected.H2_res && pValues.H2_res <= resThresh + EPS) {
      reject("H2_res", resWeight, resThresh);
      progress = true;
    }
  }

  // H3_voxyz receives full recycled alpha ONLY once BOTH H2_beh and H2_res reject.
  const h3Unlocked = rejected.H2_beh && rejected.H2_res;
  if (h3Unlocked && pValues.H3_voxyz <= fullThreshold + EPS) {
    reject("H3_voxyz", 1.0, fullThreshold);
  }

  return {
    look,
    branch_threshold: branchThreshold,
    full_threshold: fullThreshold,
    rejected,
    h3_unlocked: h3Unlocked,
    steps,
  };
}

export interface DtuUnitObservation {
  unit_id: string;
  cluster: string;
  domain?: string;
  e_behavior: number;
  axis2_invariant: number;
  e_resilience: number;
  total_usd: number;
}

export interface CostEfficiencyResult {
  dtu_mean_usd: number;
  main_mean_usd: number;
  dtu_mean_composite: number;
  main_mean_composite: number;
  dtu_cost_per_composite_point: number | null;
  main_cost_per_composite_point: number | null;
  cost_ratio: number;
  relative_score_gain: number | null;
  max_allowed_cost_ratio: number | null;
  passes: boolean;
  reason: string;
}

/**
 * Continuous cost-efficiency bar replacing binary break-even:
 * Includes Stage-A + Stage-B metered USD per assigned ITT unit.
 * Requires cost_ratio <= 1 + 2 * relative_score_gain (extra cost buys at least half its
 * proportional composite score lift), guarded cleanly against zero denominators.
 */
export function evaluateCostEfficiency(
  dtuUnits: readonly DtuUnitObservation[],
  mainUnits: readonly DtuUnitObservation[],
  spendOverride?: { dtuUsdRows?: readonly number[]; mainUsdRows?: readonly number[] },
): CostEfficiencyResult {
  if (!dtuUnits.length || !mainUnits.length) {
    throw new Error("cost efficiency requires at least one observation per arm");
  }
  const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const composite = (u: DtuUnitObservation) => 0.5 * u.e_behavior + 0.5 * u.e_resilience;

  const dtuUsdSeries =
    spendOverride?.dtuUsdRows && spendOverride.dtuUsdRows.length > 0
      ? spendOverride.dtuUsdRows
      : dtuUnits.map((u) => u.total_usd);
  const mainUsdSeries =
    spendOverride?.mainUsdRows && spendOverride.mainUsdRows.length > 0
      ? spendOverride.mainUsdRows
      : mainUnits.map((u) => u.total_usd);
  const dtuUsd = mean(dtuUsdSeries);
  const mainUsd = mean(mainUsdSeries);
  const dtuComp = mean(dtuUnits.map(composite));
  const mainComp = mean(mainUnits.map(composite));

  const dtuPerPt = dtuComp > EPS ? dtuUsd / dtuComp : null;
  const mainPerPt = mainComp > EPS ? mainUsd / mainComp : null;
  const costRatio = mainUsd > EPS ? dtuUsd / mainUsd : dtuUsd <= EPS ? 1 : Infinity;

  if (mainComp <= EPS) {
    const passes = dtuComp > EPS && Number.isFinite(dtuUsd);
    return {
      dtu_mean_usd: dtuUsd,
      main_mean_usd: mainUsd,
      dtu_mean_composite: dtuComp,
      main_mean_composite: mainComp,
      dtu_cost_per_composite_point: dtuPerPt,
      main_cost_per_composite_point: mainPerPt,
      cost_ratio: costRatio,
      relative_score_gain: null,
      max_allowed_cost_ratio: null,
      passes,
      reason: passes
        ? "gstack-main composite mean is 0 while gstack-dtu scored positive at finite cost"
        : "both arms scored 0 composite mean",
    };
  }

  const relGain = (dtuComp - mainComp) / mainComp;
  const maxAllowed = 1 + 2 * relGain;
  const passes = relGain >= -EPS && costRatio <= maxAllowed + EPS;
  return {
    dtu_mean_usd: dtuUsd,
    main_mean_usd: mainUsd,
    dtu_mean_composite: dtuComp,
    main_mean_composite: mainComp,
    dtu_cost_per_composite_point: dtuPerPt,
    main_cost_per_composite_point: mainPerPt,
    cost_ratio: costRatio,
    relative_score_gain: relGain,
    max_allowed_cost_ratio: maxAllowed,
    passes,
    reason: passes
      ? `cost_ratio ${costRatio.toFixed(3)} <= 1 + 2 * ${relGain.toFixed(3)} (${maxAllowed.toFixed(3)})`
      : `cost_ratio ${costRatio.toFixed(3)} exceeds limit ${maxAllowed.toFixed(3)} for relative gain ${(relGain * 100).toFixed(1)}%`,
  };
}

export interface IntegrityStatus {
  max_ungraded_gap_rate: number;
  cap_stop: boolean;
  containment_hit: boolean;
  /** Unforced activation rate on gstack-dtu (diagnostic; < 0.50 halts interim / fails final to FIX-METHOD). */
  dtu_exposure_rate: number;
  /** Planned wave size N (when provided, enforces 4-arm intersection gap <= 10%). */
  planned_units?: number;
}

export interface DtuDecisionInput {
  none: readonly DtuUnitObservation[];
  main: readonly DtuUnitObservation[];
  dtu: readonly DtuUnitObservation[];
  voxyz: readonly DtuUnitObservation[];
  /** Optional full assigned-session spend per arm (including sessions whose unit failed on another arm). */
  assigned_costs?: {
    main?: readonly number[];
    dtu?: readonly number[];
    voxyz?: readonly number[];
  };
  integrity: IntegrityStatus;
  options?: {
    totalAlpha?: number;
    t1?: number;
    look?: "single" | "final";
    prior_rejected?: readonly DtuHypothesisId[];
    practicalFloor?: number;
    niMargin?: number;
    harmFloor?: number;
    seed?: number;
    draws?: number;
  };
}

export type DtuDecisionAction =
  | "INCOMPLETE"
  | "DO_NOT_SHIP_CUT_CANDIDATE"
  | "KEEP_FULL_HYBRID"
  | "KEEP_HYBRID_TIE_UNRESOLVED"
  | "SIMPLIFY_TO_E2E_FIRST"
  | "TRIGGER_COMPONENT_ABLATION"
  | "FIX_METHOD_OR_CUT";

export interface ContrastSummary {
  paired: Omit<PairedDelta, "bootstrap">;
  domain_ci95: [number, number] | null;
}

export interface DtuDecisionReport {
  row: "0" | "1" | "2a" | "2b" | "3" | "4" | "5";
  action: DtuDecisionAction;
  reason: string;
  graph: DtuGraphResult | null;
  cost: CostEfficiencyResult | null;
  harm: {
    p_beh: number;
    p_res: number;
    p_axis2: number;
    p_holm: { beh: number; res: number; axis2: number };
    delta_beh: number;
    delta_res: number;
    delta_axis2: number;
    confirmed_harm: boolean;
  } | null;
  no_harm_guardrail: {
    axis2_ni_p: number;
    axis2_delta: number;
    axis2_holds: boolean;
    beh_ni_p: number;
    beh_holds: boolean;
    res_ni_p: number;
    res_holds: boolean;
  } | null;
  voxyz_ni: {
    axis2_ni_p: number;
    beh_ni_p: number;
    res_ni_p: number;
    voxyz_mean_usd: number;
    dtu_mean_usd: number;
    all_ni_and_cost_le: boolean;
  } | null;
  contrasts: {
    beh_dtu_vs_main: ContrastSummary;
    beh_dtu_vs_none: ContrastSummary;
    res_dtu_vs_main: ContrastSummary;
    res_dtu_vs_none: ContrastSummary;
    axis2_dtu_vs_main: ContrastSummary;
    axis2_dtu_vs_voxyz: ContrastSummary;
    beh_voxyz_vs_dtu: ContrastSummary;
    res_voxyz_vs_dtu: ContrastSummary;
  } | null;
}

function pairByUnit(
  armA: readonly DtuUnitObservation[],
  armB: readonly DtuUnitObservation[],
  metric: (u: DtuUnitObservation) => number,
  clusterBy: "cluster" | "domain" = "cluster",
): PairedItem[] {
  const byA = new Map<string, DtuUnitObservation>();
  for (const u of armA) {
    if (byA.has(u.unit_id)) throw new Error("duplicate unit_id in arm A: " + u.unit_id);
    byA.set(u.unit_id, u);
  }
  const byB = new Map<string, DtuUnitObservation>();
  for (const u of armB) {
    if (byB.has(u.unit_id)) throw new Error("duplicate unit_id in arm B: " + u.unit_id);
    byB.set(u.unit_id, u);
  }
  const ids = [...byA.keys()].sort();
  if (ids.length !== byB.size || ids.some((id) => !byB.has(id))) {
    throw new Error("arms must contain the exact same unit_ids for paired evaluation");
  }
  return ids.map((id) => {
    const a = byA.get(id)!;
    const b = byB.get(id)!;
    const cl = clusterBy === "domain" ? (a.domain ?? a.cluster) : a.cluster;
    return { id, cluster: cl, a: metric(a), b: metric(b) };
  });
}

function summarizeContrast(
  armA: readonly DtuUnitObservation[],
  armB: readonly DtuUnitObservation[],
  metric: (u: DtuUnitObservation) => number,
  seed: number,
  draws: number,
): { pairs: PairedItem[]; summary: ContrastSummary } {
  const pairs = pairByUnit(armA, armB, metric, "cluster");
  const full = clusteredPairedDelta(pairs, { seed, draws });
  const { bootstrap: _boot, ...stripped } = full;
  let domainCi: [number, number] | null = null;
  if (armA.every((u) => typeof u.domain === "string" && u.domain.length > 0)) {
    const dPairs = pairByUnit(armA, armB, metric, "domain");
    domainCi = clusteredPairedDelta(dPairs, { seed: seed + 17, draws }).ci95;
  }
  return { pairs, summary: { paired: stripped, domain_ci95: domainCi } };
}

function safeMarginP(
  pairs: readonly PairedItem[],
  margin: number,
  direction: "higher" | "lower",
  seed: number,
  draws: number,
): number {
  const p = marginShiftedSignFlipP(pairs, margin, direction, { seed, draws });
  if (p !== null) return p;
  // When every paired difference is identically 0, sign-flip returns null:
  // - For margin === 0 (superiority or harm), exact tie provides zero evidence -> p = 1.
  // - For margin > 0 (non-inferiority), every cluster's shifted sum is strictly positive (+n_c * margin),
  //   so the exact one-sided cluster sign-flip p-value is 2^-g (e.g. 0.25 at g=2, 0.0625 at g=4).
  const clusters = new Set(pairs.map((x) => x.cluster)).size;
  if (clusters < 2 || margin <= 0 || !pairs.every((x) => x.b === x.a)) return 1;
  return clusters <= 20 ? Math.pow(2, -clusters) : Math.max(Math.pow(2, -clusters), 1 / (draws + 1));
}

/**
 * Evaluates the mutually exclusive R97 decision table strictly top-to-bottom (Rows 0 -> 1 -> 2a/3/2b -> 4 -> 5).
 */
function alignFourArms(input: Pick<DtuDecisionInput, "none" | "main" | "dtu" | "voxyz">): {
  none: DtuUnitObservation[];
  main: DtuUnitObservation[];
  dtu: DtuUnitObservation[];
  voxyz: DtuUnitObservation[];
} {
  const indexArm = (rows: readonly DtuUnitObservation[], name: string) => {
    const m = new Map<string, DtuUnitObservation>();
    for (const r of rows) {
      if (m.has(r.unit_id)) throw new Error("duplicate unit_id in " + name + ": " + r.unit_id);
      m.set(r.unit_id, r);
    }
    return m;
  };
  const mNone = indexArm(input.none, "none");
  const mMain = indexArm(input.main, "gstack-main");
  const mDtu = indexArm(input.dtu, "gstack-dtu");
  const mVoxyz = indexArm(input.voxyz, "voxyz-e2e-only");
  const common = [...mNone.keys()]
    .filter((id) => mMain.has(id) && mDtu.has(id) && mVoxyz.has(id))
    .sort();
  return {
    none: common.map((id) => mNone.get(id)!),
    main: common.map((id) => mMain.get(id)!),
    dtu: common.map((id) => mDtu.get(id)!),
    voxyz: common.map((id) => mVoxyz.get(id)!),
  };
}

export function evaluateDtuDecision(input: DtuDecisionInput): DtuDecisionReport {
  const opts = input.options ?? {};
  const totalAlpha = opts.totalAlpha ?? 0.025;
  const t1 = opts.t1 ?? 0.5;
  const look = opts.look ?? "final";
  const practicalFloor = opts.practicalFloor ?? 0.1;
  const niMargin = opts.niMargin ?? 0.05;
  const harmFloor = opts.harmFloor ?? -0.05;
  const seed = opts.seed ?? 20261202;
  const draws = opts.draws ?? 10000;

  // Row 0: Integrity MUST execute BEFORE pairing so missing trials return INCOMPLETE instead of throwing.
  if (input.integrity.max_ungraded_gap_rate > 0.1 + EPS || input.integrity.cap_stop || input.integrity.containment_hit) {
    const reasons: string[] = [];
    if (input.integrity.max_ungraded_gap_rate > 0.1 + EPS) {
      reasons.push(`ungraded gap rate ${(input.integrity.max_ungraded_gap_rate * 100).toFixed(1)}% > 10%`);
    }
    if (input.integrity.cap_stop) reasons.push("budget cap stop triggered");
    if (input.integrity.containment_hit) reasons.push("confirmed containment violation");
    return {
      row: "0",
      action: "INCOMPLETE",
      reason: "Integrity gate failed: " + reasons.join("; "),
      graph: null,
      cost: null,
      harm: null,
      no_harm_guardrail: null,
      voxyz_ni: null,
      contrasts: null,
    };
  }

  const aligned = alignFourArms(input);
  const observedUnion = new Set([
    ...input.none.map((u) => u.unit_id),
    ...input.main.map((u) => u.unit_id),
    ...input.dtu.map((u) => u.unit_id),
    ...input.voxyz.map((u) => u.unit_id),
  ]).size;
  const plannedDenominator = Math.max(input.integrity.planned_units ?? 0, observedUnion);
  const intersectionGapRate =
    plannedDenominator > 0 ? Math.max(0, plannedDenominator - aligned.dtu.length) / plannedDenominator : 1;
  if (intersectionGapRate > 0.1 + EPS) {
    return {
      row: "0",
      action: "INCOMPLETE",
      reason:
        "Integrity gate failed: 4-arm intersection ungraded gap rate " +
        (intersectionGapRate * 100).toFixed(1) +
        "% > 10% (" +
        aligned.dtu.length +
        "/" +
        plannedDenominator +
        " common units)",
      graph: null,
      cost: null,
      harm: null,
      no_harm_guardrail: null,
      voxyz_ni: null,
      contrasts: null,
    };
  }
  if (aligned.dtu.length < 2) {
    return {
      row: "0",
      action: "INCOMPLETE",
      reason: "Integrity gate failed: fewer than 2 common graded units across all 4 arms (" + aligned.dtu.length + ")",
      graph: null,
      cost: null,
      harm: null,
      no_harm_guardrail: null,
      voxyz_ni: null,
      contrasts: null,
    };
  }

  const behMain = summarizeContrast(aligned.main, aligned.dtu, (u) => u.e_behavior, seed + 1, draws);
  const behNone = summarizeContrast(aligned.none, aligned.dtu, (u) => u.e_behavior, seed + 2, draws);
  const resMain = summarizeContrast(aligned.main, aligned.dtu, (u) => u.e_resilience, seed + 3, draws);
  const resNone = summarizeContrast(aligned.none, aligned.dtu, (u) => u.e_resilience, seed + 4, draws);
  const axis2Main = summarizeContrast(aligned.main, aligned.dtu, (u) => u.axis2_invariant, seed + 5, draws);
  const axis2Voxyz = summarizeContrast(aligned.voxyz, aligned.dtu, (u) => u.axis2_invariant, seed + 6, draws);
  const behVoxyzVsDtu = summarizeContrast(aligned.dtu, aligned.voxyz, (u) => u.e_behavior, seed + 7, draws);
  const resVoxyzVsDtu = summarizeContrast(aligned.dtu, aligned.voxyz, (u) => u.e_resilience, seed + 8, draws);
  const axis2VoxyzVsDtu = pairByUnit(aligned.dtu, aligned.voxyz, (u) => u.axis2_invariant, "cluster");

  const graph = runDtuClosedGraph(
    {
      H1_beh: behMain.summary.paired.p_greater,
      H2_beh: behNone.summary.paired.p_greater,
      H1_res: resMain.summary.paired.p_greater,
      H2_res: resNone.summary.paired.p_greater,
      H3_voxyz: axis2Voxyz.summary.paired.p_greater,
    },
    { totalAlpha, t1, look, prior_rejected: opts.prior_rejected },
  );

  // Charge actual spend across ALL assigned sessions (including rows whose unit failed on another arm),
  // while keeping score contrasts strictly paired on the 4-arm intersection.
  const dtuAssignedUsd =
    input.assigned_costs?.dtu && input.assigned_costs.dtu.length > 0
      ? input.assigned_costs.dtu
      : input.dtu.map((u) => u.total_usd);
  const mainAssignedUsd =
    input.assigned_costs?.main && input.assigned_costs.main.length > 0
      ? input.assigned_costs.main
      : input.main.map((u) => u.total_usd);
  const voxyzAssignedUsd =
    input.assigned_costs?.voxyz && input.assigned_costs.voxyz.length > 0
      ? input.assigned_costs.voxyz
      : input.voxyz.map((u) => u.total_usd);
  const cost = evaluateCostEfficiency(aligned.dtu, aligned.main, {
    dtuUsdRows: dtuAssignedUsd,
    mainUsdRows: mainAssignedUsd,
  });

  // Confirmed harm (Row 1): Holm-adjusted lower-tail sign-flip p < full_threshold AND delta <= harmFloor
  const harmPBeh = safeMarginP(behMain.pairs, 0, "lower", seed + 11, draws);
  const harmPRes = safeMarginP(resMain.pairs, 0, "lower", seed + 12, draws);
  const harmPAxis2 = safeMarginP(axis2Main.pairs, 0, "lower", seed + 13, draws);
  const [holmBeh, holmRes, holmAxis2] = holmAdjusted([harmPBeh, harmPRes, harmPAxis2]);
  const behHarmed = holmBeh! < graph.full_threshold && behMain.summary.paired.delta <= harmFloor + EPS;
  const resHarmed = holmRes! < graph.full_threshold && resMain.summary.paired.delta <= harmFloor + EPS;
  const axis2Harmed = holmAxis2! < graph.full_threshold && axis2Main.summary.paired.delta <= harmFloor + EPS;
  const confirmedHarm = (behHarmed && resHarmed) || axis2Harmed;

  // No-Harm Guardrail: marginShiftedSignFlipP NI (-niMargin) + point estimate >= -niMargin
  const axis2NiP = safeMarginP(axis2Main.pairs, niMargin, "higher", seed + 21, draws);
  const behNiP = safeMarginP(behMain.pairs, niMargin, "higher", seed + 22, draws);
  const resNiP = safeMarginP(resMain.pairs, niMargin, "higher", seed + 23, draws);
  const axis2NoHarm = axis2NiP < graph.full_threshold && axis2Main.summary.paired.delta >= -niMargin - EPS;
  const behNoHarm = behNiP < graph.full_threshold && behMain.summary.paired.delta >= -niMargin - EPS;
  const resNoHarm = resNiP < graph.full_threshold && resMain.summary.paired.delta >= -niMargin - EPS;

  // Voxyz formal NI check for Row 3 (voxyz no worse than dtu by > niMargin on Axis 2, E_behavior, E_resilience at <= dtu cost)
  const voxAxis2NiP = safeMarginP(axis2VoxyzVsDtu, niMargin, "higher", seed + 31, draws);
  const voxBehNiP = safeMarginP(behVoxyzVsDtu.pairs, niMargin, "higher", seed + 32, draws);
  const voxResNiP = safeMarginP(resVoxyzVsDtu.pairs, niMargin, "higher", seed + 33, draws);
  const voxMeanUsd = voxyzAssignedUsd.reduce((s, x) => s + x, 0) / voxyzAssignedUsd.length;
  const dtuMeanUsd = cost.dtu_mean_usd;
  const voxyzAllNiAndCostLe =
    voxAxis2NiP < graph.full_threshold &&
    voxBehNiP < graph.full_threshold &&
    voxResNiP < graph.full_threshold &&
    -axis2Voxyz.summary.paired.delta >= -niMargin - EPS &&
    behVoxyzVsDtu.summary.paired.delta >= -niMargin - EPS &&
    resVoxyzVsDtu.summary.paired.delta >= -niMargin - EPS &&
    voxMeanUsd <= dtuMeanUsd + EPS;

  const basePayload = {
    graph,
    cost,
    harm: {
      p_beh: harmPBeh,
      p_res: harmPRes,
      p_axis2: harmPAxis2,
      p_holm: { beh: holmBeh!, res: holmRes!, axis2: holmAxis2! },
      delta_beh: behMain.summary.paired.delta,
      delta_res: resMain.summary.paired.delta,
      delta_axis2: axis2Main.summary.paired.delta,
      confirmed_harm: confirmedHarm,
    },
    no_harm_guardrail: {
      axis2_ni_p: axis2NiP,
      axis2_delta: axis2Main.summary.paired.delta,
      axis2_holds: axis2NoHarm,
      beh_ni_p: behNiP,
      beh_holds: behNoHarm,
      res_ni_p: resNiP,
      res_holds: resNoHarm,
    },
    voxyz_ni: {
      axis2_ni_p: voxAxis2NiP,
      beh_ni_p: voxBehNiP,
      res_ni_p: voxResNiP,
      voxyz_mean_usd: voxMeanUsd,
      dtu_mean_usd: dtuMeanUsd,
      all_ni_and_cost_le: voxyzAllNiAndCostLe,
    },
    contrasts: {
      beh_dtu_vs_main: behMain.summary,
      beh_dtu_vs_none: behNone.summary,
      res_dtu_vs_main: resMain.summary,
      res_dtu_vs_none: resNone.summary,
      axis2_dtu_vs_main: axis2Main.summary,
      axis2_dtu_vs_voxyz: axis2Voxyz.summary,
      beh_voxyz_vs_dtu: behVoxyzVsDtu.summary,
      res_voxyz_vs_dtu: resVoxyzVsDtu.summary,
    },
  };

  // Row 0 was already short-circuited before pairing above.

  // Row 1: Confirmed Harm
  if (confirmedHarm) {
    const where = axis2Harmed ? "Axis 2" : "both E_behavior and E_resilience";
    return {
      row: "1",
      action: "DO_NOT_SHIP_CUT_CANDIDATE",
      reason: `Confirmed harm on ${where} (Holm-adjusted sign-flip p < ${graph.full_threshold.toFixed(4)} and delta <= ${harmFloor})`,
      ...basePayload,
    };
  }

  const behWon =
    graph.rejected.H1_beh &&
    graph.rejected.H2_beh &&
    behMain.summary.paired.delta >= practicalFloor - EPS &&
    behNone.summary.paired.delta >= practicalFloor - EPS;
  const resWon =
    graph.rejected.H1_res &&
    graph.rejected.H2_res &&
    resMain.summary.paired.delta >= practicalFloor - EPS &&
    resNone.summary.paired.delta >= practicalFloor - EPS;

  const exposureOk = input.integrity.dtu_exposure_rate >= 0.5 - EPS;

  // Rows 2a, 3, 2b: BOTH components won + cost bar + Axis 2 No-Harm + exposure
  if (behWon && resWon && cost.passes && axis2NoHarm && exposureOk) {
    if (graph.rejected.H3_voxyz) {
      return {
        row: "2a",
        action: "KEEP_FULL_HYBRID",
        reason: "Both E_behavior and E_resilience cleared closed graph + practical floor + cost bar with Axis 2 no-harm, and H3_voxyz proved gstack-dtu > voxyz-e2e-only on Axis 2.",
        ...basePayload,
      };
    }
    if (voxyzAllNiAndCostLe) {
      return {
        row: "3",
        action: "SIMPLIFY_TO_E2E_FIRST",
        reason: "Both components beat controls, and voxyz-e2e-only proved formal non-inferiority (-5pp) on Axis 2, E_behavior, and E_resilience at <= gstack-dtu cost.",
        ...basePayload,
      };
    }
    return {
      row: "2b",
      action: "KEEP_HYBRID_TIE_UNRESOLVED",
      reason: "Both E_behavior and E_resilience beat controls with Axis 2 no-harm; gstack-dtu vs voxyz-e2e-only is unresolved on Axis 2 (neither superior nor formally non-inferior across all endpoints at <= cost), so keep hybrid as safer default and report the tie explicitly.",
      ...basePayload,
    };
  }

  // Row 4: Partial Endpoint Win (exactly ONE component wins with no-harm on the other and Axis 2)
  if (behWon !== resWon && cost.passes && axis2NoHarm && exposureOk) {
    const otherNoHarm = behWon ? resNoHarm : behNoHarm;
    if (otherNoHarm) {
      const winner = behWon ? "E_behavior" : "E_resilience";
      return {
        row: "4",
        action: "TRIGGER_COMPONENT_ABLATION",
        reason: `Only ${winner} cleared the closed graph and practical floor (with no-harm on the other component and Axis 2); trigger bounded component-only ablation (gstack-pr1 vs gstack-dtu).`,
        ...basePayload,
      };
    }
  }

  // Row 5: Inconclusive / Null
  const details: string[] = [];
  if (!exposureOk) details.push(`exposure ${(input.integrity.dtu_exposure_rate * 100).toFixed(1)}% < 50%`);
  if (!cost.passes) details.push("cost bar failed: " + cost.reason);
  if (!axis2NoHarm) details.push("Axis 2 no-harm guardrail did not hold");
  if (!behWon && !resWon) details.push("neither E_behavior nor E_resilience cleared closed graph + practical floor");
  return {
    row: "5",
    action: "FIX_METHOD_OR_CUT",
    reason: "Inconclusive or null result (" + (details.join("; ") || "criteria not met") + ").",
    ...basePayload,
  };
}

export type InterimAction =
  | "HALT_INCOMPLETE"
  | "STOP_HARM"
  | "STOP_EFFICACY"
  | "STOP_FUTILITY"
  | "CONTINUE";

export interface DtuInterimReport {
  action: InterimAction;
  reason: string;
  graph: DtuGraphResult | null;
  conditional_power: { e_behavior: number; e_resilience: number } | null;
  harm: { p_holm: { beh: number; res: number; axis2: number }; confirmed_harm: boolean } | null;
}

/**
 * Evaluates the single planned half-N interim look (t = 0.5, N = 24):
 * - Integrity halt: exposure < 50%, ungraded gap > 10%, cap stop, or containment hit (checked BEFORE pairing!).
 * - Unified harm stop: Holm-adjusted p < 0.01 and delta <= -0.10 on BOTH components OR Axis 2.
 * - Early efficacy stop: ONLY if full closed graph rejects H1+H2 on BOTH components at t=0.5 OBF
 *   AND resolves H3_voxyz (superiority or Row 3 NI) with zero harm and cost bar passing.
 * - Non-binding futility stop: ONLY when conditional power < 10% on BOTH components.
 */
export function evaluateDtuInterimLook(input: DtuDecisionInput): DtuInterimReport {
  const opts = input.options ?? {};
  const totalAlpha = opts.totalAlpha ?? 0.025;
  const t1 = opts.t1 ?? 0.5;
  const practicalFloor = opts.practicalFloor ?? 0.1;
  const niMargin = opts.niMargin ?? 0.05;
  const seed = opts.seed ?? 20261202;
  const draws = opts.draws ?? 10000;

  if (
    input.integrity.dtu_exposure_rate < 0.5 - EPS ||
    input.integrity.max_ungraded_gap_rate > 0.1 + EPS ||
    input.integrity.cap_stop ||
    input.integrity.containment_hit
  ) {
    return {
      action: "HALT_INCOMPLETE",
      reason: "Interim integrity gate failed (exposure < 50%, gap > 10%, cap stop, or containment hit).",
      graph: null,
      conditional_power: null,
      harm: null,
    };
  }

  const aligned = alignFourArms(input);
  const observedUnion = new Set([
    ...input.none.map((u) => u.unit_id),
    ...input.main.map((u) => u.unit_id),
    ...input.dtu.map((u) => u.unit_id),
    ...input.voxyz.map((u) => u.unit_id),
  ]).size;
  const plannedDenominator = Math.max(input.integrity.planned_units ?? 0, observedUnion);
  const intersectionGapRate =
    plannedDenominator > 0 ? Math.max(0, plannedDenominator - aligned.dtu.length) / plannedDenominator : 1;
  if (intersectionGapRate > 0.1 + EPS) {
    return {
      action: "HALT_INCOMPLETE",
      reason:
        "Interim integrity gate failed: 4-arm intersection ungraded gap rate " +
        (intersectionGapRate * 100).toFixed(1) +
        "% > 10% (" +
        aligned.dtu.length +
        "/" +
        plannedDenominator +
        " common units).",
      graph: null,
      conditional_power: null,
      harm: null,
    };
  }
  if (aligned.dtu.length < 2) {
    return {
      action: "HALT_INCOMPLETE",
      reason: "Interim integrity gate failed: fewer than 2 common graded units across all 4 arms (" + aligned.dtu.length + ").",
      graph: null,
      conditional_power: null,
      harm: null,
    };
  }

  const behMain = summarizeContrast(aligned.main, aligned.dtu, (u) => u.e_behavior, seed + 1, draws);
  const behNone = summarizeContrast(aligned.none, aligned.dtu, (u) => u.e_behavior, seed + 2, draws);
  const resMain = summarizeContrast(aligned.main, aligned.dtu, (u) => u.e_resilience, seed + 3, draws);
  const resNone = summarizeContrast(aligned.none, aligned.dtu, (u) => u.e_resilience, seed + 4, draws);
  const axis2Main = summarizeContrast(aligned.main, aligned.dtu, (u) => u.axis2_invariant, seed + 5, draws);
  const axis2Voxyz = summarizeContrast(aligned.voxyz, aligned.dtu, (u) => u.axis2_invariant, seed + 6, draws);

  const graph = runDtuClosedGraph(
    {
      H1_beh: behMain.summary.paired.p_greater,
      H2_beh: behNone.summary.paired.p_greater,
      H1_res: resMain.summary.paired.p_greater,
      H2_res: resNone.summary.paired.p_greater,
      H3_voxyz: axis2Voxyz.summary.paired.p_greater,
    },
    { totalAlpha, t1, look: "interim" },
  );

  const bBranch = obfTwoLookBoundaries(0.5 * totalAlpha, t1);
  const zFromP = (p: number) => normalQuantile(Math.min(1 - 1e-12, Math.max(1e-12, 1 - p)));
  const cpBeh = conditionalPower(zFromP(behMain.summary.paired.p_greater), t1, bBranch.final_z);
  const cpRes = conditionalPower(zFromP(resMain.summary.paired.p_greater), t1, bBranch.final_z);

  const harmPBeh = safeMarginP(behMain.pairs, 0, "lower", seed + 11, draws);
  const harmPRes = safeMarginP(resMain.pairs, 0, "lower", seed + 12, draws);
  const harmPAxis2 = safeMarginP(axis2Main.pairs, 0, "lower", seed + 13, draws);
  const [holmBeh, holmRes, holmAxis2] = holmAdjusted([harmPBeh, harmPRes, harmPAxis2]);
  const behHarmed = holmBeh! < 0.01 && behMain.summary.paired.delta <= -0.1 + EPS;
  const resHarmed = holmRes! < 0.01 && resMain.summary.paired.delta <= -0.1 + EPS;
  const axis2Harmed = holmAxis2! < 0.01 && axis2Main.summary.paired.delta <= -0.1 + EPS;
  const confirmedHarm = (behHarmed && resHarmed) || axis2Harmed;

  const base = {
    graph,
    conditional_power: { e_behavior: cpBeh, e_resilience: cpRes },
    harm: { p_holm: { beh: holmBeh!, res: holmRes!, axis2: holmAxis2! }, confirmed_harm: confirmedHarm },
  };

  if (confirmedHarm) {
    return { action: "STOP_HARM", reason: "Interim unified harm stop triggered (p_holm < 0.01 and delta <= -10pp).", ...base };
  }

  const dtuAssignedUsd =
    input.assigned_costs?.dtu && input.assigned_costs.dtu.length > 0
      ? input.assigned_costs.dtu
      : input.dtu.map((u) => u.total_usd);
  const mainAssignedUsd =
    input.assigned_costs?.main && input.assigned_costs.main.length > 0
      ? input.assigned_costs.main
      : input.main.map((u) => u.total_usd);
  const voxyzAssignedUsd =
    input.assigned_costs?.voxyz && input.assigned_costs.voxyz.length > 0
      ? input.assigned_costs.voxyz
      : input.voxyz.map((u) => u.total_usd);
  const cost = evaluateCostEfficiency(aligned.dtu, aligned.main, {
    dtuUsdRows: dtuAssignedUsd,
    mainUsdRows: mainAssignedUsd,
  });
  const axis2NiP = safeMarginP(axis2Main.pairs, niMargin, "higher", seed + 21, draws);
  const axis2NoHarm = axis2NiP < graph.full_threshold && axis2Main.summary.paired.delta >= -niMargin - EPS;
  const behWon = graph.rejected.H1_beh && graph.rejected.H2_beh && behMain.summary.paired.delta >= practicalFloor - EPS && behNone.summary.paired.delta >= practicalFloor - EPS;
  const resWon = graph.rejected.H1_res && graph.rejected.H2_res && resMain.summary.paired.delta >= practicalFloor - EPS && resNone.summary.paired.delta >= practicalFloor - EPS;

  const axis2Vox = pairByUnit(aligned.dtu, aligned.voxyz, (u) => u.axis2_invariant, "cluster");
  const behVox = pairByUnit(aligned.dtu, aligned.voxyz, (u) => u.e_behavior, "cluster");
  const resVox = pairByUnit(aligned.dtu, aligned.voxyz, (u) => u.e_resilience, "cluster");
  const voxMeanUsd = voxyzAssignedUsd.reduce((s, x) => s + x, 0) / voxyzAssignedUsd.length;
  const voxNiResolved =
    safeMarginP(axis2Vox, niMargin, "higher", seed + 31, draws) < graph.full_threshold &&
    safeMarginP(behVox, niMargin, "higher", seed + 32, draws) < graph.full_threshold &&
    safeMarginP(resVox, niMargin, "higher", seed + 33, draws) < graph.full_threshold &&
    voxMeanUsd <= cost.dtu_mean_usd + EPS;

  if (behWon && resWon && cost.passes && axis2NoHarm && (graph.rejected.H3_voxyz || voxNiResolved)) {
    return { action: "STOP_EFFICACY", reason: "Early efficacy boundary crossed on both components and H3_voxyz resolved with no harm.", ...base };
  }

  if (cpBeh < 0.1 && cpRes < 0.1) {
    return { action: "STOP_FUTILITY", reason: `Non-binding futility triggered: conditional power < 10% on both E_behavior (${(cpBeh * 100).toFixed(1)}%) and E_resilience (${(cpRes * 100).toFixed(1)}%).`, ...base };
  }

  return { action: "CONTINUE", reason: "No interim stop boundary crossed; continue to final look.", ...base };
}
