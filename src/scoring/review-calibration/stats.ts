// Copyright (c) 2026 Garry Tan. MIT License.
// Pinned statistical primitives: Wilson 95% CI, Newcombe (1998) method 10 paired CI,
// exact paired McNemar power/MDD, and paired clustered bootstrap via src/runner/stats/paired.ts.

import { clusteredPairedDelta, type PairedItem } from "../../runner/stats/paired.ts";
import type { PairedMetricContrast } from "./types.ts";

export const Z975 = 1.959963984540054;
export const DEFAULT_BOOTSTRAP_SEED = 20261214;
export const DEFAULT_BOOTSTRAP_DRAWS = 4000;
const MAX_EXACT_MCNEMAR_N = 2000;

/** Wilson score 95% confidence interval for k successes out of n trials. */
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

/** Paired binary contingency counts: a=both yes, b=arm1 only, c=arm2 only, d=neither. */
export interface PairedCounts {
  a: number;
  b: number;
  c: number;
  d: number;
}

export interface NewcombeResult extends PairedCounts {
  n: number;
  p1: number;
  p2: number;
  diff: number;
  lo: number;
  hi: number;
}

/**
 * Newcombe (1998) method 10 confidence interval for a paired difference in proportions (p1 - p2),
 * using Wilson score intervals for each marginal combined with phi attenuated toward 0 when ad > bc.
 */
export function newcombeMethod10(counts: PairedCounts, z = Z975): NewcombeResult | null {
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
    p1,
    p2,
    diff,
    lo: Math.max(-1, diff - dl),
    hi: Math.min(1, diff + du),
  };
}

const LOG_FACT: number[] = [0];
function logFact(n: number): number {
  while (LOG_FACT.length <= n) {
    LOG_FACT.push(LOG_FACT[LOG_FACT.length - 1]! + Math.log(LOG_FACT.length));
  }
  return LOG_FACT[n]!;
}

function binomPmf(k: number, n: number, p: number): number {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  return Math.exp(
    logFact(n) - logFact(k) - logFact(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p),
  );
}

const MCNEMAR_CRIT = new Map<number, (number | null)[]>();

function mcnemarCritTable(n: number): (number | null)[] {
  const cached = MCNEMAR_CRIT.get(n);
  if (cached) return cached;
  const table: (number | null)[] = [];
  for (let D = 0; D <= n; D++) {
    const tail = new Array<number>(D + 2).fill(0);
    for (let g = D; g >= 0; g--) tail[g] = tail[g + 1]! + binomPmf(g, D, 0.5);
    let need: number | null = null;
    for (let g = 0; g <= D; g++) {
      if (g > D / 2 && 2 * tail[g]! <= 0.05) {
        need = g;
        break;
      }
    }
    table.push(need);
  }
  if (MCNEMAR_CRIT.size < 64) MCNEMAR_CRIT.set(n, table);
  return table;
}

/** Exact two-sided McNemar power at alpha = 0.05 given integer n pairs, 0 < disc <= 1, and effect diff. */
export function exactMcNemarPower(n: number, disc: number, diff: number): number {
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > MAX_EXACT_MCNEMAR_N ||
    !Number.isFinite(disc) ||
    disc <= 0 ||
    disc > 1 ||
    !Number.isFinite(diff) ||
    diff <= 0 ||
    diff > disc + 1e-12
  ) {
    return 0;
  }
  const boundedDiff = Math.min(diff, disc);
  const pg = (disc + boundedDiff) / (2 * disc);
  const table = mcnemarCritTable(n);
  let power = 0;
  for (let D = 0; D <= n; D++) {
    const need = table[D];
    const pD = binomPmf(D, n, disc);
    if (need === null || need === undefined || pD < 1e-12) continue;
    let s = 0;
    for (let g = need; g <= D; g++) s += binomPmf(g, D, pg);
    power += pD * s;
  }
  return power;
}

/** Minimum detectable paired proportion difference (in percentage points) at 80% power, alpha = 0.05. */
export function exactMcNemarMddPp(n: number, disc: number, targetPower = 0.8): number | null {
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > MAX_EXACT_MCNEMAR_N ||
    !Number.isFinite(disc) ||
    disc <= 0 ||
    disc > 1
  ) {
    return null;
  }
  const maxStep = Math.floor(disc / 0.005 + 1e-9);
  for (let step = 1; step <= maxStep; step++) {
    const d = Math.min(disc, step * 0.005);
    if (exactMcNemarPower(n, disc, d) >= targetPower) {
      return Math.round(d * 1000) / 10;
    }
  }
  if (exactMcNemarPower(n, disc, disc) >= targetPower) {
    return Math.round(disc * 1000) / 10;
  }
  return null;
}

/** Computes a paired clustered bootstrap contrast (candidate - baseline) using src/runner/stats/paired.ts. */
export function pairedClusterContrast(
  metric: string,
  pairs: readonly PairedItem[],
  opts: { seed?: number; draws?: number } = {},
): PairedMetricContrast {
  if (pairs.length === 0) {
    return {
      metric,
      baseline_mean: 0,
      candidate_mean: 0,
      delta: 0,
      ci95: null,
      p_two_sided: null,
      n_pairs: 0,
      n_clusters: 0,
    };
  }
  const d = clusteredPairedDelta(pairs, {
    seed: opts.seed ?? DEFAULT_BOOTSTRAP_SEED,
    draws: opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS,
  });
  return {
    metric,
    baseline_mean: d.mean_a,
    candidate_mean: d.mean_b,
    delta: d.delta,
    ci95: d.ci95,
    p_two_sided: d.p_two_sided,
    n_pairs: d.n_pairs,
    n_clusters: d.n_clusters,
  };
}
