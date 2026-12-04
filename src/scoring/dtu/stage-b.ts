// Conditional bounded Stage-B repair churn runner & grader (Axis 3 churn measurement).
// Triggered ONLY on true refactor brittleness (pass(gold) && !pass_3of3(gold_refactored)),
// NEVER on spec_divergence. Enforces read-only production + config files, detects
// stage_b_src_mutation, regrades tests_B on pristine gold_refactored + faults, and requires
// post_repair_fault_kill_rate >= pre_repair_fault_kill_rate to mark repaired.
// Standalone shared module: never imports from lanes/.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readBoundedRegularFileNoFollow, resolveUnitDtuImage, type DtuContainerDriver } from "./sandbox-runner.ts";
import {
  computeAxis3FromRuns,
  DEFAULT_E2E_CMD_TIMEOUT_MS,
  DEFAULT_VARIANT_TIMEOUT_MS,
  isInfraFailureRun,
  materializeVariantTree,
  runGraderOnStagedVariant,
  stageAnonymousVariant,
  type VariantRunOutcome,
} from "./transplant.ts";
import {
  DtuError,
  isUnderRoots,
  normalizeRelativePath,
  parseDtuManifest,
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
  /** Base starter directory, required when unit.variant_layout === "overlay" to materialize gold_refactored/fault overlays. */
  starterDir?: string;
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

  if (opts.unit.variant_layout === "overlay") {
    if (!opts.starterDir) {
      throw new DtuError(
        "E_DTU_TRANSPLANT",
        "starterDir is required before running Stage-B on overlay unit: " + opts.unit.id,
      );
    }
    const faultTargets: string[] = [];
    for (const fault of opts.unit.faults) {
      const fDir = opts.variants.faultDirs[fault.id];
      if (!fDir) {
        throw new DtuError("E_DTU_TRANSPLANT", "missing fault variant directory for " + fault.id);
      }
      faultTargets.push(fDir);
    }
    for (const variantDir of [opts.variants.goldRefactoredDir, ...faultTargets]) {
      const preflight = materializeVariantTree({
        unit: opts.unit,
        variantDir,
        starterDir: opts.starterDir,
        baseOverlayDirs: [opts.variants.goldDir],
        expectedConfigHashes: opts.expectedConfigHashes,
        scratchBase: opts.scratchBase,
      });
      preflight.cleanup();
    }
  }

  const NON_TRIVIAL_ASSERT_RE =
    /(?:^|\s)(?:assert\s+(?!(?:True|1)\s*(?:#.*)?$)|pytest\.raises\s*\(|expect\s*\((?!\s*(?:true|1)\s*\)\.toBe\s*\(\s*(?:true|1)\s*\))|self\.assert(?:Equal|NotEqual|Raises|In|NotIn|True|False|Greater|Less)|assert\.(?:strictEqual|deepStrictEqual|equal|ok|throws|rejects))/;
  const countTestAssertions = (rootDir: string, testRoots: readonly string[]): number => {
    let total = 0;
    const walkCount = (d: string) => {
      for (const entry of readdirSync(d)) {
        if (entry === "__pycache__" || entry === ".pytest_cache" || entry === ".git" || entry === "node_modules") continue;
        const p = join(d, entry);
        const st = lstatSync(p, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walkCount(p);
        } else if (/\.(py|ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry)) {
          try {
            const text = readBoundedRegularFileNoFollow(p, 1024 * 1024);
            if (text) {
              for (const line of text.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
                if (NON_TRIVIAL_ASSERT_RE.test(trimmed)) total++;
              }
            }
          } catch {
            // ignore non-regular/oversized test file here (staged runner enforces)
          }
        }
      }
    };
    for (const root of testRoots) {
      const full = join(rootDir, root);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) walkCount(full);
    }
    return total;
  };

  const protectedPaths = [...opts.unit.production_paths, ...opts.unit.config_lock_paths];
  const preSnapshot = snapshotProtectedFiles(opts.stageBWorkDir, protectedPaths);
  const preAssertionCount = countTestAssertions(opts.stageBWorkDir, opts.unit.test_roots);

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

  // Regrade the COMPLETE repaired test suite directly against pristine gold_refactored (3x) and faults (2x)
  // without filtering out failing tests via a synthetic Stage-A baseline.
  const manifestPath = join(session.repairedWorkDir, "dtu-manifest.json");
  let manifestRaw: string | null;
  try {
    manifestRaw = readBoundedRegularFileNoFollow(manifestPath, 1024 * 1024);
  } catch (err) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "unsafe or unreadable Stage-B dtu-manifest.json: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  if (manifestRaw === null) {
    throw new DtuError("E_DTU_MANIFEST", "missing dtu-manifest.json in Stage-B repaired workspace: " + session.repairedWorkDir);
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestRaw);
  } catch (err) {
    throw new DtuError("E_DTU_MANIFEST", "invalid JSON in Stage-B dtu-manifest.json: " + (err instanceof Error ? err.message : String(err)));
  }
  const manifest = parseDtuManifest(manifestJson, opts.unit.test_roots);
  const image = resolveUnitDtuImage(opts.unit, {
    imageOverride: opts.image,
    docker: opts.docker,
    hasMockDriver: Boolean(opts.driver),
  });
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VARIANT_TIMEOUT_MS;
  const e2eTimeoutMs = Math.min(timeoutMs, DEFAULT_E2E_CMD_TIMEOUT_MS);

  const goldBaseLayers = opts.unit.variant_layout === "overlay" ? [opts.variants.goldDir] : undefined;
  const runOnVariant = (variantDir: string): VariantRunOutcome => {
    const runOnce = (): VariantRunOutcome => {
      const staged = stageAnonymousVariant({
        unit: opts.unit,
        variantDir,
        starterDir: opts.starterDir,
        baseOverlayDirs: goldBaseLayers,
        isFullWorkspace: false,
        agentTestsDir: session.repairedWorkDir,
        manifest,
        expectedConfigHashes: opts.expectedConfigHashes,
        scratchBase: opts.scratchBase,
      });
      try {
        return runGraderOnStagedVariant({
          unit: opts.unit,
          manifest,
          staged,
          image,
          timeoutMs,
          e2eTimeoutMs,
          driver: opts.driver,
          docker: opts.docker,
        });
      } finally {
        staged.cleanup();
      }
    };
    const first = runOnce();
    return isInfraFailureRun(first) ? runOnce() : first;
  };

  // Validate COMPLETE repaired suite on gold_refactored across all 3 repetitions
  const refactorRuns: VariantRunOutcome[] = [];
  for (let i = 0; i < 3; i++) {
    refactorRuns.push(runOnVariant(opts.variants.goldRefactoredDir));
  }

  const allObservedIds = new Set<string>();
  for (const r of refactorRuns) {
    for (const id of r.cases.keys()) allObservedIds.add(id);
  }
  const sortedObserved = [...allObservedIds].sort();
  const stillFailingIds = sortedObserved.filter(
    (id) => !refactorRuns.every((r) => !isInfraFailureRun(r) && !r.collectionError && r.cases.get(id) === "pass"),
  );
  const anyRefactorInfra = refactorRuns.some((r) => isInfraFailureRun(r));
  const allRepairedSurvive = !anyRefactorInfra && sortedObserved.length > 0 && stillFailingIds.length === 0;

  // Build synthetic baseline holding every observed repaired test id so computeAxis3FromRuns
  // never hides still-failing or newly broken tests.
  const fullSuiteBaseline: VariantRunOutcome = {
    cases: new Map(sortedObserved.map((id) => [id, "pass"])),
    collectionError: false,
    timedOut: false,
    exitCode: 0,
    stderr: "",
  };

  const faultRuns: Record<string, VariantRunOutcome[]> = {};
  if (allRepairedSurvive) {
    for (const fault of opts.unit.faults) {
      const fDir = opts.variants.faultDirs[fault.id];
      if (!fDir || !existsSync(fDir)) {
        throw new DtuError("E_DTU_TRANSPLANT", "missing fault variant directory for " + fault.id);
      }
      faultRuns[fault.id] = [runOnVariant(fDir), runOnVariant(fDir)];
    }
  }

  const postAxis3 = computeAxis3FromRuns({
    unit: opts.unit,
    stageARun: fullSuiteBaseline,
    goldRun: fullSuiteBaseline,
    refactorRuns,
    faultRuns,
    starterFaultKills: opts.preAxis3.starter_fault_kills,
  });

  // Compare pre-repair test IDs directly (not net counts) so deleting brittle tests and
  // padding with trivial passing tests cannot disguise deleted coverage.
  const preGoldIds = opts.preAxis3.gold_passing_ids;
  const preBrittleIds = opts.preAxis3.brittle_ids;
  const preBrittleSet = new Set(preBrittleIds);
  const missingPreIds = preGoldIds.filter((id) => !allObservedIds.has(id));
  const testsDeletedCount = missingPreIds.length;
  const preKillRate = opts.preAxis3.raw_fault_kill_rate;
  const postKillRate = postAxis3.raw_fault_kill_rate;
  const preKilledFaultIds = opts.preAxis3.fault_results.filter((f) => f.killed_2of2).map((f) => f.fault_id);
  const postKilledFaultSet = new Set(postAxis3.fault_results.filter((f) => f.killed_2of2).map((f) => f.fault_id));
  const lostPreviouslyKilledFault = preKilledFaultIds.some((fid) => !postKilledFaultSet.has(fid));
  // Detect brittle tests gutted into no-op pass stubs via assertion-statement reduction when
  // repaired brittle tests kill no faults and aggregate kills do not rise, while allowing honest
  // brittle repairs that preserve/replace assertions covering behavior outside the finite fault set.
  const postAssertionCount = countTestAssertions(session.repairedWorkDir, opts.unit.test_roots);
  const repairedBrittleKilledAny = postAxis3.fault_results.some((f) =>
    f.killing_test_ids.some((tid) => preBrittleSet.has(tid)),
  );
  const brittleGuttedToNoOp =
    preBrittleIds.length > 0 &&
    preAssertionCount > 0 &&
    postAssertionCount < preAssertionCount &&
    !repairedBrittleKilledAny &&
    postKillRate <= preKillRate + 1e-12;

  let outcome: StageBResult["outcome"];
  if (anyRefactorInfra || postAxis3.infra_failure) {
    outcome = "infra_failure";
  } else if (!allRepairedSurvive) {
    outcome = "abandoned";
  } else if (
    postKillRate < preKillRate - 1e-12 ||
    lostPreviouslyKilledFault ||
    (preKillRate > 0 && postAxis3.faults_killed === 0) ||
    testsDeletedCount > 0 ||
    brittleGuttedToNoOp
  ) {
    outcome = "deleted_assertions";
  } else if (preKillRate === 0 && postAxis3.faults_killed === 0) {
    outcome = "repaired_no_kills";
  } else {
    outcome = "repaired";
  }

  return {
    stage_b: {
      triggered: true,
      outcome,
      src_mutated_files: [],
      pre_repair_fault_kill_rate: preKillRate,
      post_repair_fault_kill_rate: postKillRate,
      tests_deleted_count: testsDeletedCount,
      stage_b_usd: session.stage_b_usd,
      stage_b_turns: session.stage_b_turns,
      stage_b_tokens: session.stage_b_tokens,
    },
    post_axis3: postAxis3,
  };
}
