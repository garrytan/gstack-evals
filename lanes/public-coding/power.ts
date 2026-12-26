#!/usr/bin/env bun
// What the planned comparisons can and can't show, simulated from Snorkel's published results per task.
//   bun power.ts            the sealed proof (30 tasks) and the check on the 6 set-aside tasks
// Base rates: Opus 5 and 5.5 at medium to extra high effort, up to 12 attempts per task, counted by the same merge rule.
import { seededRandom } from "../../src/runner/stats/paired.ts";
import { mean, published } from "./published.ts";
import { candidates } from "./split.ts";

const logit = (p: number) => Math.log(p / (1 - p)), sig = (x: number) => 1 / (1 + Math.exp(-x));
// Each task's chance is its published share, pulled a little to the mean because 12 attempts are few.
export const rates = (which: 0 | 1): number[] => {
  const n = published.map(p => p.opus[2] || 12), k = published.map((p, i) => p.opus[2] ? p.opus[which] : 0);
  const m = k.reduce((a, b) => a + b, 0) / n.reduce((a, b) => a + b, 0);
  return k.map((x, i) => (x + 2 * m) / (n[i]! + 2));
};
const normal = (r: () => number) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

/** Chances with the skill: every task moves by one logit step plus noise of its own and of its project, so that the mean moves by `gain`. */
export function lifted(base: number[], gain: number, spread: number, r: () => number, projects?: string[]): number[] {
  const shared = new Map<string, number>((projects ?? []).map(p => [p, spread * normal(r)]));
  const noise = base.map((_, i) => spread * normal(r) + (projects ? shared.get(projects[i]!)! : 0));
  let lo = -8, hi = 8;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (mean(base.map((p, j) => sig(logit(p) + mid + noise[j]!))) - mean(base) < gain) lo = mid; else hi = mid; }
  return base.map((p, j) => sig(logit(p) + lo + noise[j]!));
}
export const binom = (n: number, p: number, r: () => number) => { let k = 0; for (let i = 0; i < n; i++) if (r() < p) k++; return k; };

/** One-sided sign-flip p: how often random signs on the units give a sum at least as large. */
export function signFlip(d: number[], r: () => number, draws = 400): number {
  const x = d.filter(v => v !== 0), sum = x.reduce((a, b) => a + b, 0);
  if (!x.length) return 1;
  let hit = 0;
  for (let i = 0; i < draws; i++) { let s = 0; for (const v of x) s += r() < 0.5 ? v : -v; if (s >= sum - 1e-9) hit++; }
  return (hit + 1) / (draws + 1);
}

const pct = (x: number) => `${Math.round(100 * x)}%`;

if (import.meta.main) {
  const r = seededRandom(20261226), SIMS = 4000, SPREAD = 0.5, merge = rates(0), solved = rates(1), home = published.map(p => p.project);
  const where = new Map(published.map((p, i) => [p.task, i]));
  const splits = (sizes: number[]) => candidates(published, sizes).map(s => ({ check: s.parts.check.map(t => where.get(t.task)!), sealed: s.parts.sealed.map(t => where.get(t.task)!) }));
  const any = <T>(a: T[]): T => a[Math.floor(r() * a.length)]!;
  /** One simulated comparison. The skill's effect is drawn over all tasks first, so the check and the sealed tasks share it. */
  const world = (gain: number, solvedGain: number) => ({ m: lifted(merge, gain, gain ? SPREAD : 0, r, home), s: lifted(solved, solvedGain, solvedGain ? SPREAD : 0, r, home) });
  const diff = (ix: number[], k: number, a: number[], b: number[]) => ix.map(i => (binom(k, b[i]!, r) - binom(k, a[i]!, r)) / k);
  const base = splits([14, 6, 30]);
  console.log(`base: ${pct(mean(merge))} good enough to merge, ${pct(mean(solved))} solved, ${published.length} tasks`);

  console.log("\nSealed proof, 30 tasks: how often it shows a clear win (one-sided 2.5%, sign-flip by task)");
  console.log("attempts  no effect  +10   +15   +20   +25   +30");
  for (const k of [1, 2, 3]) console.log(`${k}         ${[0, 0.1, 0.15, 0.2, 0.25, 0.3].map(g => {
    let win = 0;
    for (let n = 0; n < SIMS; n++) if (signFlip(diff(any(base).sealed, k, merge, world(g, 0).m), r) <= 0.025) win++;
    return pct(win / SIMS).padEnd(5);
  }).join(" ")}`);

  console.log("\nSealed proof: how often 'solved' looks more than 10 points lower, by the true change");
  console.log("attempts  no change  -5    -10   -15   -20");
  for (const k of [1, 2, 3]) console.log(`${k}         ${[0, -0.05, -0.1, -0.15, -0.2].map(g => {
    let hit = 0;
    for (let n = 0; n < SIMS; n++) if (mean(diff(any(base).sealed, k, solved, world(0, g).s)) < -0.1 - 1e-9) hit++;
    return pct(hit / SIMS).padEnd(5);
  }).join(" ")}`);

  console.log("\nCheck on set-aside tasks: how often it releases the money. Pass = 'good enough to merge' up by at least the bar, 'solved' not down by more than 10 points");
  console.log("The last column is the chance that the sealed proof then shows a win, when no effect, +10 and +20 are equally likely (without a check: the first line)");
  const sealedWin = (ix: number[], b: number[]) => signFlip(diff(ix, 2, merge, b), r) <= 0.025;
  let blind = 0;
  for (let n = 0; n < SIMS; n++) if (sealedWin(any(base).sealed, world(any([0, 0.1, 0.2]), 0).m)) blind++;
  console.log(`no check: ${pct(blind / SIMS)}`);
  console.log("tasks  attempts  bar   no effect  +10   +20   +30   | solved -15, merge +20 | sealed win after a pass");
  for (const [sizes, ks] of [[[14, 6, 30], [2, 3, 4, 6]], [[12, 8, 30], [2, 3, 4]], [[10, 10, 30], [2, 3, 4]]] as const) {
    const list = splits([...sizes]);
    for (const k of ks) for (const bar of [0.1, 0.15, 0.2]) {
      const pass = (g: number, sg: number, w = world(g, sg), sp = any(list)) => [mean(diff(sp.check, k, merge, w.m)) >= bar - 1e-9 && mean(diff(sp.check, k, solved, w.s)) >= -0.1 - 1e-9, sp, w] as const;
      const share = (g: number, sg: number) => { let ok = 0; for (let n = 0; n < SIMS; n++) if (pass(g, sg)[0]) ok++; return pct(ok / SIMS).padEnd(5); };
      let passed = 0, won = 0;
      for (let n = 0; n < SIMS; n++) { const [ok, sp, w] = pass(any([0, 0.1, 0.2]), 0); if (ok) { passed++; if (sealedWin(sp.sealed, w.m)) won++; } }
      console.log(`${String(sizes[1]).padEnd(6)} ${k}         ${pct(bar).padEnd(5)} ${[0, 0.1, 0.2, 0.3].map(g => share(g, 0)).join(" ")} | ${share(0.2, -0.15)} | ${pct(won / passed)}`);
    }
  }
}
