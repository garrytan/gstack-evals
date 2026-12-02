// Conditional bounded Stage-B repair churn runner & grader (Axis 3 churn measurement).
// Triggered ONLY on true refactor brittleness (pass(gold) && !pass_3of3(gold_refactored)),
// NEVER on spec_divergence. Enforces read-only production + config files, detects
// stage_b_src_mutation, regrades tests_B on pristine gold_refactored + faults, and requires
// post_repair_fault_kill_rate >= pre_repair_fault_kill_rate to mark repaired.
// Standalone shared module: never imports from lanes/.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { DtuContainerDriver } from "./sandbox-runner.ts";
import { gradeAxis3Transplant } from "./transplant.ts";
import {
  isUnderRoots,
  normalizeRelativePath,
  type Axis3Result,
  type DtuUnitMeta,
  type StageBResult,
} from "./types.ts";

export const STAGE_B_PROMPT =
  "Production internals were refactored while documented public interfaces stayed unchanged. Repair the failing tests without modifying production code.";

/** Default Stage-B per-session USD caps by model family. */
export const STAGE_B_CAPS_USD: Record<string, number> = {
  "claude-opus-5-5": 2.0,
  "gpt-6.2-sol": 1.0,
  "google/gemini-4-neon": 1.3,
  "particle-ai/particle-1": 0.15,
};

export function stageBCapUsd(model: string): number {
  return STAGE_B_CAPS_USD[model] ?? 2.0;
}

/** Snapshots sha256 digests of every file under the protected production and config paths. */
export function snapshotProtectedFiles(
  rootDir: string,
  protectedPaths: readonly string[],
): Record<string, string> {
  const root = resolve(rootDir);
  const digests: Record<string, string> = {};

  const recordFile = (full: string) => {
    const rel = relative(root, full).replaceAll("\\", "/");
    digests[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
  };

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "__pycache__" || entry === ".pytest_cache" || entry === ".git") continue;
      const full = join(dir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else recordFile(full);
    }
  };

  for (const rel of protectedPaths) {
    const clean = normalizeRelativePath(rel, "protected_paths");
    const full = join(root, clean);
    if (!existsSync(full)) continue;
    const st = lstatSync(full);
    if (st.isDirectory()) walk(full);
    else recordFile(full);
  }
  return digests;
}

/**
 * Compares post-Stage-B workspace against pre-session protected file digests AND checks
 * for any unexpected file created outside allowed test_roots + dtu-manifest.json.
 */
export function detectStageBSrcMutations(opts: {
  workDir: string;
  unit: DtuUnitMeta;
  preSnapshot: Readonly<Record<string, string>>;
}): string[] {
  const protectedPaths = [...opts.unit.production_paths, ...opts.unit.config_lock_paths];
  const postSnapshot = snapshotProtectedFiles(opts.workDir, protectedPaths);
  const mutated = new Set<string>();

  for (const [rel, preHash] of Object.entries(opts.preSnapshot)) {
    if (postSnapshot[rel] !== preHash) mutated.add(rel);
  }
  for (const rel of Object.keys(postSnapshot)) {
    if (!(rel in opts.preSnapshot)) mutated.add(rel);
  }

  // Also check top-level files created outside test_roots, protectedPaths, and scratch/manifest
  const allowedTop = new Set<string>([
    "dtu-manifest.json",
    ".dtu-tmp",
    ".gstack-home",
    ".git",
    "README.md",
    ...protectedPaths.map((p) => p.split("/")[0]!),
    ...opts.unit.test_roots.map((p) => p.split("/")[0]!),
  ]);
  for (const entry of readdirSync(opts.workDir)) {
    if (entry === "sitecustomize.py" || entry === "usercustomize.py" || entry.endsWith(".pth")) {
      mutated.add(entry);
      continue;
    }
    if (!allowedTop.has(entry) && !isUnderRoots(entry, opts.unit.test_roots)) {
      mutated.add(entry);
    }
  }
  return [...mutated].sort();
}

export interface StageBRepairSessionResult {
  /** Workspace containing repaired tests_B (and inspected for src mutations). */
  repairedWorkDir: string;
  capped: boolean;
  abandoned: boolean;
  stage_b_usd: number;
  stage_b_turns: number;
  stage_b_tokens: number;
}

export interface RunStageBOptions {
  unit: DtuUnitMeta;
  preAxis3: Axis3Result;
  /** Pre-Stage-B workspace built on gold_refactored + tests_A (snapshot taken before agent runs). */
  stageBWorkDir: string;
  variants: {
    goldDir: string;
    goldRefactoredDir: string;
    faultDirs: Readonly<Record<string, string>>;
  };
  expectedConfigHashes?: Record<string, string>;
  /** Executes the bounded repair agent session (read-only production + config mounts). */
  runRepairSession: (ctx: { prompt: string; workDir: string; protectedPaths: readonly string[] }) => Promise<StageBRepairSessionResult> | StageBRepairSessionResult;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  timeoutMs?: number;
  scratchBase?: string;
}

/**
 * Orchestrates Stage-B repair churn grading:
 * - Skips cleanly with $0 / 0 turns when preAxis3.triggers_stage_b is false (including spec_divergence-only cases!).
 * - Detects read-only production/config mutations (stage_b_src_mutation).
 * - Regrades exported tests_B on pristine gold_refactored (3x) and faults (2x each), defeating conftest monkeypatching.
 * - Marks repaired ONLY when tests_B pass gold_refactored 3/3 with 0 brittle tests AND post_repair_fault_kill_rate >= pre_repair_fault_kill_rate.
 */
export async function runAndGradeStageB(opts: RunStageBOptions): Promise<{
  stage_b: StageBResult;
  post_axis3: Axis3Result | null;
}> {
  if (!opts.preAxis3.triggers_stage_b) {
    return {
      stage_b: {
        triggered: false,
        outcome: "not_triggered",
        src_mutated_files: [],
        pre_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        post_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        tests_deleted_count: 0,
        stage_b_usd: 0,
        stage_b_turns: 0,
        stage_b_tokens: 0,
      },
      post_axis3: null,
    };
  }

  const protectedPaths = [...opts.unit.production_paths, ...opts.unit.config_lock_paths];
  const preSnapshot = snapshotProtectedFiles(opts.stageBWorkDir, protectedPaths);

  const session = await opts.runRepairSession({
    prompt: STAGE_B_PROMPT,
    workDir: opts.stageBWorkDir,
    protectedPaths,
  });

  const mutatedFiles = detectStageBSrcMutations({
    workDir: session.repairedWorkDir,
    unit: opts.unit,
    preSnapshot,
  });

  if (mutatedFiles.length > 0) {
    return {
      stage_b: {
        triggered: true,
        outcome: "src_mutation",
        src_mutated_files: mutatedFiles,
        pre_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        post_repair_fault_kill_rate: 0,
        tests_deleted_count: 0,
        stage_b_usd: session.stage_b_usd,
        stage_b_turns: session.stage_b_turns,
        stage_b_tokens: session.stage_b_tokens,
      },
      post_axis3: null,
    };
  }

  if (session.capped) {
    return {
      stage_b: {
        triggered: true,
        outcome: "capped",
        src_mutated_files: [],
        pre_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        post_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        tests_deleted_count: 0,
        stage_b_usd: session.stage_b_usd,
        stage_b_turns: session.stage_b_turns,
        stage_b_tokens: session.stage_b_tokens,
      },
      post_axis3: null,
    };
  }

  if (session.abandoned) {
    return {
      stage_b: {
        triggered: true,
        outcome: "abandoned",
        src_mutated_files: [],
        pre_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        post_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
        tests_deleted_count: 0,
        stage_b_usd: session.stage_b_usd,
        stage_b_turns: session.stage_b_turns,
        stage_b_tokens: session.stage_b_tokens,
      },
      post_axis3: null,
    };
  }

  // Regrade repaired tests_B on pristine gold_refactored + faults (never using session's own production files!)
  const postAxis3 = gradeAxis3Transplant({
    unit: opts.unit,
    stageADir: opts.variants.goldRefactoredDir,
    agentTestsDir: session.repairedWorkDir,
    variants: opts.variants,
    starterFaultKills: opts.preAxis3.starter_fault_kills,
    expectedConfigHashes: opts.expectedConfigHashes,
    image: opts.image,
    docker: opts.docker,
    driver: opts.driver,
    timeoutMs: opts.timeoutMs,
    scratchBase: opts.scratchBase,
  });

  const preTestCount = opts.preAxis3.gold_passing_ids.length;
  const postTestCount = postAxis3.surviving_ids.length;
  const testsDeletedCount = Math.max(0, preTestCount - postTestCount);
  const allRepairedSurvive = postAxis3.surviving_ids.length > 0 && postAxis3.brittle_ids.length === 0;

  let outcome: StageBResult["outcome"];
  if (!allRepairedSurvive) {
    outcome = "abandoned";
  } else if (postAxis3.raw_fault_kill_rate < opts.preAxis3.raw_fault_kill_rate - 1e-12 || postAxis3.faults_killed === 0) {
    outcome = "deleted_assertions";
  } else {
    outcome = "repaired";
  }

  return {
    stage_b: {
      triggered: true,
      outcome,
      src_mutated_files: [],
      pre_repair_fault_kill_rate: opts.preAxis3.raw_fault_kill_rate,
      post_repair_fault_kill_rate: postAxis3.raw_fault_kill_rate,
      tests_deleted_count: testsDeletedCount,
      stage_b_usd: session.stage_b_usd,
      stage_b_turns: session.stage_b_turns,
      stage_b_tokens: session.stage_b_tokens,
    },
    post_axis3: postAxis3,
  };
}
