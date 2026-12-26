#!/usr/bin/env bun
// Splits the usable tasks once, by whole project: for the skill writer, for the check it never sees, and sealed.
//   bun split.ts --seed SECRET --out DIR [--unusable a,b] [--sizes 14,6,30]
// The script is public, so the seed, the lists and the exact balance of the drawn split stay private: each would give the split away.
// What it prints is safe to publish: the checksums, and how far any of the splits it could have drawn is from an even balance.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seededRandom } from "../../src/runner/stats/paired.ts";
import { mean, published, type Published } from "./published.ts";

export const PARTS = ["writer", "check", "sealed"] as const;
export type Part = (typeof PARTS)[number];
/** How many of the best balanced splits the seed picks from. */
const POOL = 50;

const rate = (p: Published, i: 0 | 1) => p.opus[2] ? p.opus[i] / p.opus[2] : p.everyone / 100;
const traits = (p: Published): number[] => [
  p.kind === "design" ? 1 : 0,
  p.everyone / 100,
  rate(p, 0),
  rate(p, 1),
  rate(p, 0) < 0.1 ? 1 : 0,
  rate(p, 0) > 0.9 ? 1 : 0,
];
export const TRAIT_NAMES = ["design tasks", "all models, good enough to merge", "Opus 5 and 5.5, good enough to merge", "Opus 5 and 5.5, solved", "tasks under 10% for Opus 5 and 5.5", "tasks over 90% for Opus 5 and 5.5"];

export interface Split { parts: Record<Part, Published[]>; distance: number }

/** Every way to give whole projects to the three parts at the asked sizes, best balanced first. */
export function candidates(tasks: Published[], sizes: readonly number[]): Split[] {
  const projects = [...new Set(tasks.map(t => t.project))].sort(), groups = projects.map(p => tasks.filter(t => t.project === p));
  const all = traits(tasks[0]!).map((_, k) => mean(tasks.map(t => traits(t)[k]!)));
  const sums = groups.map(g => traits(g[0]!).map((_, k) => g.reduce((s, t) => s + traits(t)[k]!, 0)));
  const found: { at: number[]; distance: number }[] = [];
  const walk = (i: number, at: number[], left: number[]) => {
    if (left.some(n => n < 0)) return;
    if (i === groups.length) {
      // The six check tasks come from at least two projects, so that one project can't decide the $450.
      if (new Set(groups.filter((_, j) => at[j] === 1).map(g => g[0]!.project)).size < 2) return;
      let distance = 0;
      sizes.forEach((n, part) => all.forEach((m, k) => { distance += n * (sums.reduce((s, x, j) => s + (at[j] === part ? x[k]! : 0), 0) / n - m) ** 2; }));
      found.push({ at: [...at], distance });
      return;
    }
    sizes.forEach((_, part) => { at.push(part); left[part]! -= groups[i]!.length; walk(i + 1, at, left); left[part]! += groups[i]!.length; at.pop(); });
  };
  walk(0, [], [...sizes]);
  return found.sort((a, b) => a.distance - b.distance).slice(0, POOL).map(f => ({ distance: f.distance, parts: Object.fromEntries(PARTS.map((name, part) => [name, groups.filter((_, j) => f.at[j] === part).flat()])) as Split["parts"] }));
}

export const checksum = (names: string[], salt: string) => createHash("sha256").update(`${salt}\n${[...names].sort().join("\n")}\n`).digest("hex");

if (import.meta.main) {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const seed = arg("seed"), out = arg("out"), unusable = (arg("unusable") ?? "").split(",").filter(Boolean), sizes = (arg("sizes") ?? "14,6,30").split(",").map(Number);
  if (!seed || !out) { console.error("usage: split.ts --seed SECRET --out DIR [--unusable a,b] [--sizes 14,6,30]"); process.exit(2); }
  for (const u of unusable) if (!published.some(p => p.task === u)) throw new Error(`unknown task ${u}`);
  const list = candidates(published.filter(p => !unusable.includes(p.task)), sizes);
  if (!list.length) throw new Error("no split by whole projects has these sizes");
  const pick = Math.floor(seededRandom(createHash("sha256").update(seed).digest().readUInt32BE(0))() * list.length), split = list[pick]!, salt = randomBytes(16).toString("hex");
  mkdirSync(out, { recursive: true });
  const names = (p: Part) => split.parts[p].map(t => t.task).sort();
  // The writer's list lives in a folder of its own and names no other task.
  mkdirSync(join(out, "writer"), { recursive: true });
  writeFileSync(join(out, "writer", "tasks.txt"), names("writer").join("\n") + "\n");
  // If money runs short, sealed tasks are cut from the end of this order.
  const rnd = seededRandom(createHash("sha256").update(`${seed} order`).digest().readUInt32BE(0)), order = names("sealed").map((t) => [rnd(), t] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  writeFileSync(join(out, "split.json"), JSON.stringify({ seed, picked: pick, of: list.length, distance: split.distance, salt, unusable, ...Object.fromEntries(PARTS.map(p => [p, names(p)])), sealed_order: order, checksums: Object.fromEntries(PARTS.map(p => [p, checksum(names(p), salt)])) }, null, 1) + "\n");
  const share = (t: Published[]) => TRAIT_NAMES.map((_, k) => 100 * mean(t.map(x => traits(x)[k]!)));
  const table = PARTS.map((p) => `${p.padEnd(7)} ${String(split.parts[p].length).padEnd(6)} ${String(new Set(split.parts[p].map(x => x.project)).size).padEnd(9)} ${share(split.parts[p]).map((x) => `${Math.round(x)}%`).join(" | ")}`);
  writeFileSync(join(out, "balance.private.txt"), ["part    tasks  projects  " + TRAIT_NAMES.join(" | "), ...table].join("\n") + "\n");
  const all = share(list[0]!.parts.writer.concat(list[0]!.parts.check, list[0]!.parts.sealed));
  console.log(`sizes ${sizes.join(", ")}; furthest any of the ${list.length} splits it could have drawn is from all tasks, in points:`);
  TRAIT_NAMES.forEach((name, k) => console.log(`  ${name}: ${PARTS.map((p) => `${p} ${Math.round(Math.max(...list.map((s) => Math.abs(share(s.parts[p])[k]! - all[k]!))))}`).join(", ")}`));
  for (const p of PARTS) console.log(`${p} sha256 with salt: ${checksum(names(p), salt)}`);
  console.log(`picked at random among the ${list.length} best balanced splits`);
}
