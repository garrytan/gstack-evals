// Copyright (c) 2026 Garry Tan. MIT License.
// Which lanes gstack-evals smoke runs (workbench plan v2, section 3.4; R65). Frozen lanes, listed in
// scripts/frozen-lanes.txt, are always skipped. --changed picks the non-frozen lanes whose folder a branch touches, and every
// non-frozen lane when the smoke itself, the frozen list or the shared code its targets use changed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const FROZEN_FILE = "scripts/frozen-lanes.txt";
/**
 * Paths whose change selects every non-frozen lane: the smoke's own code and tests, the frozen list, and the shared code
 * the targets build on (the judge adapter and fake host, the workbench loop code, the ledger and pricing, and the frozen
 * eng-review lane whose test planner eng-build's grader uses).
 */
export const SMOKE_PATHS = ["src/smoke/", "tests/smoke/", FROZEN_FILE, "src/adapters/", "src/workbench/", "src/runner/", "lanes/eng-review/"];

export function frozenLanes(root: string): string[] {
  const path = join(root, FROZEN_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
}

/** Every lane folder, sorted. */
export function laneFolders(root: string): string[] {
  const dir = join(root, "lanes");
  return existsSync(dir) ? readdirSync(dir).filter((d) => statSync(join(dir, d)).isDirectory()).sort() : [];
}

export const activeLanes = (root: string): string[] => {
  const frozen = new Set(frozenLanes(root));
  return laneFolders(root).filter((l) => !frozen.has(l));
};

/** Files changed between the merge base of base and HEAD, and HEAD, read NUL-separated so git never quotes a name. Throws when git cannot say. */
export function changedFiles(root: string, base: string): string[] {
  const r = spawnSync("git", ["-C", root, "diff", "--name-only", "-z", base + "...HEAD"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git diff --name-only " + base + "...HEAD failed: " + (r.stderr || "").trim().split("\n")[0]);
  return r.stdout.split("\0").filter(Boolean);
}

/** The non-frozen lanes the changed files select, with the reason for each. */
export function lanesForChanges(files: readonly string[], active: readonly string[]): { lane: string; why: string }[] {
  const all = files.find((f) => SMOKE_PATHS.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)));
  if (all) return active.map((lane) => ({ lane, why: all + " changed" }));
  return active.flatMap((lane) => {
    const hit = files.find((f) => f.startsWith("lanes/" + lane + "/"));
    return hit ? [{ lane, why: hit + " changed" }] : [];
  });
}
