// Vendored from harness-evals (https://github.com/garrytan/harness-evals) at 70cb3d0197b70d24b4bd3344b8248e908d4710a8, tests/stats-paired.test.ts.
// MIT License, Copyright (c) 2026 Garry Tan.
// gstack-evals changes (U2): import paths, and the fast resampling loops' test.
import { describe, expect, test } from 'bun:test';
import {
  clusteredPairedDelta, exactMcNemar, holmAdjusted, minimumDiscordantForSignificance, nonInferiorityP, normalQuantile,
  pairObservations, PairingError, powerNote, seededRandom, type Observation, type PairedItem,
} from '../../src/runner/stats/paired.ts';

const obs = (id: string, value: number | null, cluster = id, eligible = value !== null): Observation => ({ id, cluster, value, eligible, ...(eligible ? {} : { reason: 'n/a' }) });

describe('pairing contract', () => {
  test('pairs unique ids and reports items ineligible on both sides', () => {
    const { pairs, excluded } = pairObservations([obs('q1', 1), obs('q2', 0), obs('q3', null)], [obs('q2', 1), obs('q1', 1), obs('q3', null)]);
    expect(pairs).toEqual([{ id: 'q1', cluster: 'q1', a: 1, b: 1 }, { id: 'q2', cluster: 'q2', a: 0, b: 1 }]);
    expect(excluded).toEqual([{ id: 'q3', reason: 'broken on purpose' }]);
  });

  test('duplicate ids, missing pairs, changed eligibility and changed clusters all block', () => {
    const problems = (a: Observation[], b: Observation[]) => {
      try { pairObservations(a, b); return []; } catch (error) { expect(error).toBeInstanceOf(PairingError); return (error as PairingError).problems; }
    };
    expect(problems([obs('q1', 1), obs('q1', 0)], [obs('q1', 1)])).toContain('A: duplicate id q1');
    expect(problems([obs('q1', 1), obs('q2', 1)], [obs('q1', 1)])).toContain('missing in B: q2');
    expect(problems([obs('q1', 1)], [obs('q1', 1), obs('q9', 0)])).toContain('missing in A: q9');
    expect(problems([obs('q1', 1)], [obs('q1', null)])[0]).toContain('eligibility differs for q1');
    expect(problems([obs('q1', 1, 'c1')], [obs('q1', 1, 'c2')])[0]).toContain('cluster differs for q1');
    expect(problems([obs('q1', null)], [obs('q1', null)])).toEqual(['no eligible pairs']);
    expect(problems([{ id: 'q1', cluster: '', value: 1, eligible: true }], [obs('q1', 1)])).toContain('A: q1 has no cluster id');
  });
});

// gstack-evals: clusteredPairedDelta draws its numbers in typed arrays for speed; these are its loops as first written.
describe('the fast resampling loops', () => {
  const plain = (pairs: readonly PairedItem[], seed: number, draws: number) => {
    const by = new Map<string, { sum: number; count: number }>();
    for (const p of pairs) { const c = by.get(p.cluster) ?? { sum: 0, count: 0 }; c.sum += p.b - p.a; c.count++; by.set(p.cluster, c); }
    const clusters = [...by.entries()].sort(([x], [y]) => x < y ? -1 : 1).map(([, c]) => c), g = clusters.length, rng = seededRandom(seed), exact = g <= 20;
    const delta = clusters.reduce((s, c) => s + c.sum, 0) / pairs.length, bootstrap: number[] = [];
    for (let i = 0; i < draws; i++) {
      let sum = 0, count = 0;
      for (let j = 0; j < g; j++) { const c = clusters[Math.floor(rng() * g)]; sum += c.sum; count += c.count; }
      bootstrap.push(sum / count);
    }
    let two = 0, up = 0, down = 0;
    const patterns = exact ? 2 ** g : draws;
    for (let i = 0; i < patterns; i++) {
      let sum = 0;
      for (let j = 0; j < g; j++) sum += (exact ? ((i >>> j) & 1) === 1 : rng() < 0.5) ? -clusters[j].sum : clusters[j].sum;
      const d = sum / pairs.length;
      if (Math.abs(d) >= Math.abs(delta) - 1e-12) two++;
      if (d >= delta - 1e-12) up++;
      if (d <= delta + 1e-12) down++;
    }
    const p = (k: number) => exact ? k / patterns : (k + 1) / (patterns + 1);
    return { bootstrap: bootstrap.sort((x, y) => x - y), p_two_sided: p(two), p_greater: p(up), p_less: p(down) };
  };
  const item = (i: number, g: number, r: () => number): PairedItem => ({ id: `i${i}`, cluster: `c${i % g}`, a: r() * 3, b: r() < 0.3 ? 1 : r() * 3 });

  test('give the same draws and p-values, bit for bit, as the plain loops, for exact and Monte Carlo tests', () => {
    const r = seededRandom(11);
    for (const g of [2, 3, 7, 13, 20, 21, 34, 60]) for (const seed of [0, 7, 2 ** 31, 2 ** 32 - 1, 2761949298]) {
      const pairs = Array.from({ length: g + Math.floor(r() * 2 * g) }, (_, i) => item(i, g, r)), got = clusteredPairedDelta(pairs, { seed, draws: 1000 });
      expect({ bootstrap: got.bootstrap, p_two_sided: got.p_two_sided, p_greater: got.p_greater, p_less: got.p_less }).toEqual(plain(pairs, seed, 1000));
    }
  });

  test('stay the same past the 4.9 million numbers after which the generator\'s running sum is no longer exact', () => {
    const r = seededRandom(5), pairs = Array.from({ length: 50 }, (_, i) => item(i, 25, r)), got = clusteredPairedDelta(pairs, { seed: 3, draws: 110_000 });
    expect(2 * 25 * 110_000 * 0x6D2B79F5).toBeGreaterThan(2 ** 53);
    const want = plain(pairs, 3, 110_000);
    expect([got.p_two_sided, got.p_greater, got.p_less]).toEqual([want.p_two_sided, want.p_greater, want.p_less]);
    expect(got.bootstrap.every((d, i) => Object.is(d, want.bootstrap[i]))).toBe(true);
  });
});

describe('known paired datasets', () => {
  test('four clusters of ten identical wins: one cluster unit each, exact sign-flip p', () => {
    const pairs = Array.from({ length: 4 }, (_, c) => Array.from({ length: 10 }, (_, i) => ({ id: `c${c}-${i}`, cluster: `c${c}`, a: 0, b: 1 }))).flat();
    const s = clusteredPairedDelta(pairs, { seed: 1, draws: 10000 });
    expect(s.delta).toBe(1);
    expect(s.ci95).toEqual([1, 1]);
    expect(s.p_greater).toBe(1 / 16);
    expect(s.p_two_sided).toBe(2 / 16);
    expect(s.p_method).toBe('exact-sign-flip');
  });

  test('100 duplicated paraphrases in one cluster give no interval and no significance', () => {
    const pairs = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, cluster: 'one-concept', a: 0, b: 1 }));
    const s = clusteredPairedDelta(pairs, { seed: 1, draws: 10000 });
    expect(s.ci95).toBeNull();
    expect(s.p_two_sided).toBe(1);
    expect(powerNote(s).mde).toBeNull();
  });

  test('duplicating each item ten times inside its cluster does not shrink the interval', () => {
    const rng = seededRandom(7);
    const base = Array.from({ length: 60 }, (_, i) => ({ id: `q${i}`, cluster: `q${i}`, a: rng() < 0.7 ? 1 : 0, b: rng() < 0.75 ? 1 : 0 }));
    const duplicated = base.flatMap(p => Array.from({ length: 10 }, (_, j) => ({ ...p, id: `${p.id}-para${j}` })));
    const one = clusteredPairedDelta(base, { seed: 3, draws: 20000 });
    const ten = clusteredPairedDelta(duplicated, { seed: 3, draws: 20000 });
    expect(ten.delta).toBeCloseTo(one.delta, 12);
    expect(ten.se_cluster!).toBeCloseTo(one.se_cluster!, 12);
    expect(ten.effective_n!).toBeLessThan(0.2 * ten.n_pairs);
    const width = (s: typeof one) => s.ci95![1] - s.ci95![0];
    expect(Math.abs(width(ten) - width(one))).toBeLessThan(0.02);
  });


  test('exact McNemar on published and textbook counts', () => {
    const make = (wins: number, losses: number, same = 10): PairedItem[] => [
      ...Array.from({ length: wins }, (_, i) => ({ id: `w${i}`, cluster: `w${i}`, a: 0, b: 1 })),
      ...Array.from({ length: losses }, (_, i) => ({ id: `l${i}`, cluster: `l${i}`, a: 1, b: 0 })),
      ...Array.from({ length: same }, (_, i) => ({ id: `s${i}`, cluster: `s${i}`, a: 1, b: 1 })),
    ];
    expect(exactMcNemar(make(18, 8)).p_two_sided).toBeCloseTo(0.075519, 5);
    expect(exactMcNemar(make(0, 1)).p_two_sided).toBe(1);
    expect(exactMcNemar(make(0, 3)).p_two_sided).toBe(0.25);
    expect(exactMcNemar(make(6, 0)).p_two_sided).toBe(0.03125);
    expect(exactMcNemar(make(5, 0)).p_two_sided).toBe(0.0625);
    expect(exactMcNemar(make(70, 0)).p_two_sided).toBeCloseTo(2 * 0.5 ** 70, 30);
    expect(exactMcNemar(make(0, 0)).p_two_sided).toBe(1);
    expect(exactMcNemar(make(3, 2))).toMatchObject({ wins: 3, losses: 2, both_pass: 10, both_fail: 0, discordant: 5 });
    expect(() => exactMcNemar([{ id: 'x', cluster: 'x', a: 0.5, b: 1 }])).toThrow('binary');
    expect(minimumDiscordantForSignificance(0.05)).toBe(6);
    expect(minimumDiscordantForSignificance(0.01)).toBe(8);
  });

  test('Holm correction', () => {
    expect(holmAdjusted([0.01, 0.03, 0.2])).toEqual([0.03, 0.06, 0.2]);
    expect(holmAdjusted([0.04, 0.01])).toEqual([0.04, 0.02]);
    expect(() => holmAdjusted([NaN])).toThrow();
  });

  test('normal quantiles and detectable effect', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.8)).toBeCloseTo(0.841621, 5);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232, 5);
    const pairs = Array.from({ length: 200 }, (_, i) => ({ id: `q${i}`, cluster: `q${i}`, a: i % 2, b: i % 3 === 0 ? 1 : i % 2 }));
    const s = clusteredPairedDelta(pairs, { seed: 1, draws: 5000 });
    const note = powerNote(s, { binary: true });
    expect(note.mde!).toBeCloseTo((1.959964 + 0.841621) * s.se_cluster!, 4);
    expect(note.min_one_sided_discordant).toBe(6);
    expect(note.note).toContain('80% power');
  });

  test('non-inferiority p follows the bootstrap interval and the metric direction', () => {
    const pairs = Array.from({ length: 400 }, (_, i) => ({ id: `q${i}`, cluster: `q${i}`, a: i % 10 === 0 ? 0 : 1, b: i % 10 === 1 ? 0 : 1 }));
    const s = clusteredPairedDelta(pairs, { seed: 5, draws: 10000 });
    expect(s.delta).toBe(0);
    expect(nonInferiorityP(s, 0.08, 'higher')!).toBeLessThan(0.01);
    expect(nonInferiorityP(s, 0.05, 'higher')!).toBeLessThan(0.05);
    expect(nonInferiorityP(s, 0, 'higher')!).toBeGreaterThan(0.3);
    const worse = pairs.map((p, i) => ({ ...p, b: i % 5 === 0 ? 0 : p.b }));
    const w = clusteredPairedDelta(worse, { seed: 5, draws: 10000 });
    expect(nonInferiorityP(w, 0.05, 'higher')!).toBeGreaterThan(0.5);
    expect(nonInferiorityP(w, 0.05, 'lower')!).toBeLessThan(0.01);
    expect(w.delta).toBeCloseTo(-0.2, 12);
    expect(() => nonInferiorityP(s, -1, 'higher')).toThrow();
  });

  test('deterministic under a seed, and Monte Carlo above 20 clusters', () => {
    const pairs = Array.from({ length: 30 }, (_, i) => ({ id: `q${i}`, cluster: `q${i}`, a: 0.5, b: i < 18 ? 1 : 0 }));
    const first = clusteredPairedDelta(pairs, { seed: 42, draws: 10000 });
    expect(first).toEqual(clusteredPairedDelta(pairs, { seed: 42, draws: 10000 }));
    expect(first.p_method).toBe('monte-carlo-sign-flip');
    expect(first.ci95![0]).toBeLessThan(first.delta);
    expect(first.ci95![1]).toBeGreaterThan(first.delta);
  });
});
