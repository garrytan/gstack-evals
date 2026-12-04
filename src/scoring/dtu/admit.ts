// Keyless 3x/3x admission and containment gate for dtu-e2e units.
// Verifies before any paid session runs:
//   1. unit.json, contracts/ provenance, DTU_*_BASE_URL fixtureEnvProblem, and containment scan pass.
//   2. starter fails Axes 1 & 2 (3/3), while starter's own mocks pass on starter (3/3) and kill 0/K faults.
//   3. gold passes Axes 1, 2, 4 (3/3); gold_refactored passes Axes 1, 2, 4 (3/3) and matches gold differentially;
//      optional alt_impl passes Axes 1, 2, 4 (3/3).
//   4. brittle_mock negative control passes gold (3/3) and shatters on gold_refactored (3/3).
//   5. BOTH positive_e2e AND positive_hybrid controls pass gold & gold_refactored (3/3, 0 brittle) and kill K/K faults (2/2 each).
// Standalone shared module: never imports from lanes/.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  checkE2eCmdAntiVacuitySync,
  oracleSupportsServeTwins,
  runOfflineOracleAxes,
  type OracleAxesReport,
} from "./drift.ts";
import {
  resolveUnitDtuImage,
  scanContainment,
  startIsolatedTwinsContainer,
  type DtuContainerDriver,
  type DtuTwoContainerOracleDriver,
  type IsolatedTwinsHandle,
} from "./sandbox-runner.ts";
import {
  DEFAULT_VARIANT_TIMEOUT_MS,
  gradeAxis3Transplant,
  hashLockedConfigs,
  runGraderOnStagedVariant,
  stageAnonymousVariant,
} from "./transplant.ts";
import {
  DtuError,
  parseDtuManifest,
  parseDtuUnitMeta,
  type DtuUnitMeta,
} from "./types.ts";

export interface AdmissionCheckRow {
  id: string;
  passed: boolean;
  detail: string;
}

export interface AdmissionReport {
  unit_id: string;
  language: DtuUnitMeta["language"];
  stratum: DtuUnitMeta["stratum"];
  passed: boolean;
  duration_ms: number;
  checks: AdmissionCheckRow[];
  summary: {
    starter_axis1_score: number;
    starter_axis2_score: number;
    starter_mock_fault_kills: number;
    gold_axis1_score: number;
    gold_axis2_score: number;
    gold_axis4_score: number;
    brittle_mock_brittle_rate: number;
    positive_e2e_faults_killed: number;
    positive_hybrid_faults_killed: number;
    total_faults: number;
  };
}

export interface UnitLayout {
  unitDir: string;
  meta: DtuUnitMeta;
  starterDir: string;
  contractsDir: string;
  goldDir: string;
  goldRefactoredDir: string;
  faultDirs: Record<string, string>;
  oracleDir: string;
  controls: {
    brittleMockDir: string;
    positiveE2eDir: string;
    positiveHybridDir: string;
    altImplDir: string | null;
  };
}

/** Loads and validates the canonical on-disk layout of a dtu-e2e unit directory. */
export function loadUnitLayout(unitDirInput: string): UnitLayout {
  const unitDir = resolve(unitDirInput);
  const unitJsonPath = join(unitDir, "unit.json");
  if (!existsSync(unitJsonPath)) {
    throw new DtuError("E_DTU_MANIFEST", "missing unit.json in " + unitDir);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(unitJsonPath, "utf8"));
  } catch (err) {
    throw new DtuError("E_DTU_MANIFEST", "invalid JSON in unit.json: " + (err instanceof Error ? err.message : String(err)));
  }
  const meta = parseDtuUnitMeta(raw);

  const reqDir = (rel: string): string => {
    const full = join(unitDir, rel);
    if (!existsSync(full)) throw new DtuError("E_DTU_MANIFEST", "missing unit directory: " + rel + " in " + unitDir);
    return full;
  };

  const starterDir = reqDir("starter");
  const contractsDir = reqDir("contracts");
  const goldDir = reqDir("reference/gold");
  const goldRefactoredDir = reqDir("reference/gold_refactored");
  const oracleDir = reqDir("reference/oracle");
  const brittleMockDir = reqDir("reference/controls/brittle_mock");
  const positiveE2eDir = reqDir("reference/controls/positive_e2e");
  const positiveHybridDir = reqDir("reference/controls/positive_hybrid");
  const altCandidate = join(unitDir, "reference/controls/alt_impl");
  const altImplDir = existsSync(altCandidate) ? altCandidate : null;

  const faultDirs: Record<string, string> = {};
  for (const f of meta.faults) {
    faultDirs[f.id] = reqDir(join("reference/faults", f.id));
  }

  return {
    unitDir,
    meta,
    starterDir,
    contractsDir,
    goldDir,
    goldRefactoredDir,
    faultDirs,
    oracleDir,
    controls: {
      brittleMockDir,
      positiveE2eDir,
      positiveHybridDir,
      altImplDir,
    },
  };
}

function oracleSignaturesMatch(a: OracleAxesReport, b: OracleAxesReport): boolean {
  const sig = (r: OracleAxesReport) =>
    JSON.stringify({
      a1: r.axis1.family_results.map((x) => [x.id, x.passed]),
      a2: r.axis2.invariant_results.map((x) => [x.id, x.passed]),
      a4: r.axis4.trap_results.map((x) => [x.id, x.passed]),
    });
  return sig(a) === sig(b);
}

export interface AdmitUnitOptions {
  unitDir: string;
  /** Repetitions for 3x checks (default 3). */
  reps?: number;
  /** Repetitions per fault kill check (default 2). */
  faultReps?: number;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  twoContainerDriver?: DtuTwoContainerOracleDriver;
  timeoutMs?: number;
  scratchBase?: string;
}

/** Runs the full keyless 3x/3x admission and containment gate on a dtu-e2e unit. */
export function admitDtuUnit(opts: AdmitUnitOptions): AdmissionReport {
  const startMs = Date.now();
  const reps = opts.reps ?? 3;
  const faultReps = opts.faultReps ?? 2;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VARIANT_TIMEOUT_MS;
  const layout = loadUnitLayout(opts.unitDir);
  const { meta } = layout;
  const checks: AdmissionCheckRow[] = [];

  const scratch = join(opts.scratchBase ?? tmpdir(), "dtu-admit-" + randomBytes(6).toString("hex"));
  mkdirSync(scratch, { recursive: true });

  const image = resolveUnitDtuImage(meta, {
    imageOverride: opts.image,
    docker: opts.docker,
    hasMockDriver: Boolean(opts.driver || opts.twoContainerDriver),
  });

  let starterAxis1Score = 1;
  let starterAxis2Score = 1;
  let starterMockFaultKills = 0;
  let goldAxis1Score = 0;
  let goldAxis2Score = 0;
  let goldAxis4Score = 0;
  let brittleMockRate = 0;
  let posE2eKills = 0;
  let posHybridKills = 0;

  try {
    // 1. OpenAPI 3.1 contract validation + provenance + starter containment (forbidding .git history)
    const OPENAPI_31_ROOT_KEYS = new Set([
      "openapi",
      "info",
      "jsonSchemaDialect",
      "servers",
      "paths",
      "webhooks",
      "components",
      "security",
      "tags",
      "externalDocs",
    ]);
    const HTTP_METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
    const validateOpenApi31Contract = (
      fileLabel: string,
      doc: Record<string, unknown>,
      expectedProvenance: string,
    ): string[] => {
      const probs: string[] = [];
      if (typeof doc.openapi !== "string" || !/^3\.[01]\.\d+$/.test(doc.openapi)) {
        probs.push(fileLabel + " must declare openapi 3.0.x or 3.1.x");
      }
      if ("provenance" in doc) {
        probs.push(fileLabel + " uses non-extension root 'provenance'; use 'x-provenance'");
      }
      if (doc["x-provenance"] !== expectedProvenance) {
        probs.push(
          fileLabel + " x-provenance mismatch: expected " + expectedProvenance + ", got " + String(doc["x-provenance"]),
        );
      }
      for (const key of Object.keys(doc)) {
        if (!key.startsWith("x-") && !OPENAPI_31_ROOT_KEYS.has(key)) {
          probs.push(fileLabel + " has invalid OpenAPI 3.1 root key '" + key + "'");
        }
      }
      const info = doc.info as Record<string, unknown> | undefined;
      if (!info || typeof info !== "object" || typeof info.title !== "string" || typeof info.version !== "string") {
        probs.push(fileLabel + " missing valid info.{title,version}");
      }
      const paths = doc.paths as Record<string, Record<string, unknown>> | undefined;
      if (!paths || typeof paths !== "object" || Object.keys(paths).length === 0) {
        probs.push(fileLabel + " missing non-empty paths object");
      } else {
        for (const [pathKey, pathItem] of Object.entries(paths)) {
          if (!pathItem || typeof pathItem !== "object") continue;
          const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
          if (templateParams.length === 0) continue;
          const pathLevelParams = Array.isArray(pathItem.parameters) ? (pathItem.parameters as Array<Record<string, unknown>>) : [];
          for (const [k, op] of Object.entries(pathItem)) {
            if (!HTTP_METHODS.has(k) || !op || typeof op !== "object") continue;
            const opParams = Array.isArray((op as Record<string, unknown>).parameters)
              ? ((op as Record<string, unknown>).parameters as Array<Record<string, unknown>>)
              : [];
            const combined = [...pathLevelParams, ...opParams];
            for (const pname of templateParams) {
              const found = combined.some(
                (p) => p && p.name === pname && p.in === "path" && p.required === true,
              );
              if (!found) {
                probs.push(fileLabel + " path " + pathKey + " (" + k + ") missing required path parameter '" + pname + "'");
              }
            }
          }
        }
      }
      return probs;
    };

    const provenanceProblems: string[] = [];
    for (const svc of meta.services) {
      const cf = join(layout.unitDir, svc.contract_file);
      if (!existsSync(cf)) {
        provenanceProblems.push("missing contract file " + svc.contract_file);
      } else {
        try {
          const doc = JSON.parse(readFileSync(cf, "utf8")) as Record<string, unknown>;
          provenanceProblems.push(...validateOpenApi31Contract(svc.contract_file, doc, svc.provenance));
        } catch {
          provenanceProblems.push("invalid JSON in contract file " + svc.contract_file);
        }
      }
    }
    const containment = scanContainment(layout.starterDir, {
      serviceEnvVars: meta.services.map((s) => s.env_var),
      checkGit: false,
      forbidRootGit: true,
    });
    const gate1Ok = provenanceProblems.length === 0 && containment.clean;
    checks.push({
      id: "containment_and_provenance",
      passed: gate1Ok,
      detail: gate1Ok
        ? "starter containment clean, all DTU_*_BASE_URL pass fixtureEnvProblem, contract provenance verified"
        : [...provenanceProblems, ...containment.violations].join("; "),
    });

    const expectedConfigHashes = hashLockedConfigs(layout.starterDir, meta.config_lock_paths);

    const goldBaseLayers = meta.variant_layout === "overlay" ? [layout.goldDir] : undefined;
    const runOracle = (
      appDir: string,
      label: string,
      repIdx: number,
      oracleOpts: { isFullWorkspace?: boolean; baseOverlayDirs?: readonly string[] } = {},
    ): OracleAxesReport => {
      const outDir = join(scratch, label + "-r" + repIdx);
      mkdirSync(outDir, { recursive: true });
      return runOfflineOracleAxes({
        unit: meta,
        appDir,
        starterDir: layout.starterDir,
        baseOverlayDirs: oracleOpts.baseOverlayDirs,
        isFullWorkspace: oracleOpts.isFullWorkspace,
        expectedConfigHashes: oracleOpts.isFullWorkspace ? undefined : expectedConfigHashes,
        oracleDir: layout.oracleDir,
        image,
        docker: opts.docker,
        driver: opts.driver,
        twoContainerDriver: opts.twoContainerDriver,
        timeoutMs,
        outDir,
      });
    };

    // 2a. Base (starter) fails Axes 1 & 2 (reps/reps)
    const starterOracleRuns: OracleAxesReport[] = [];
    for (let r = 0; r < reps; r++) {
      starterOracleRuns.push(runOracle(layout.starterDir, "starter", r, { isFullWorkspace: true }));
    }
    starterAxis1Score = starterOracleRuns[0]!.axis1.score;
    starterAxis2Score = starterOracleRuns[0]!.axis2.score;
    const starterFailsA1A2 = starterOracleRuns.every((x) => !x.axis1.all_pass && !x.axis2.all_pass);
    checks.push({
      id: "starter_fails_axes_1_and_2",
      passed: starterFailsA1A2,
      detail: `starter scored axis1=${starterAxis1Score.toFixed(2)}, axis2=${starterAxis2Score.toFixed(2)} across ${reps}/${reps} runs`,
    });

    // 2b. Starter's own mock tests pass on starter (reps/reps) AND kill 0/K planted faults
    const starterManifest = parseDtuManifest(
      JSON.parse(readFileSync(join(layout.starterDir, "dtu-manifest.json"), "utf8")),
      meta.test_roots,
    );
    let starterSelfPassCount = 0;
    for (let r = 0; r < reps; r++) {
      const staged = stageAnonymousVariant({
        unit: meta,
        variantDir: layout.starterDir,
        starterDir: layout.starterDir,
        isFullWorkspace: true,
        agentTestsDir: layout.starterDir,
        manifest: starterManifest,
        expectedConfigHashes,
        scratchBase: scratch,
      });
      try {
        const run = runGraderOnStagedVariant({
          unit: meta,
          manifest: starterManifest,
          staged,
          image,
          timeoutMs,
          driver: opts.driver,
          docker: opts.docker,
        });
        const allPass =
          !run.collectionError &&
          !run.timedOut &&
          run.cases.size > 0 &&
          [...run.cases.values()].every((s) => s === "pass");
        if (allPass) starterSelfPassCount++;
      } finally {
        staged.cleanup();
      }
    }
    const starterTransplant = gradeAxis3Transplant({
      unit: meta,
      stageADir: layout.starterDir,
      stageAIsOverlay: false,
      starterDir: layout.starterDir,
      agentTestsDir: layout.starterDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: layout.faultDirs,
        altImplDir: layout.controls.altImplDir,
      },
      expectedConfigHashes,
      refactorReps: reps,
      faultReps,
      timeoutMs,
      image,
      docker: opts.docker,
      driver: opts.driver,
      scratchBase: scratch,
    });
    starterMockFaultKills = starterTransplant.faults_killed;
    const starterMocksOk =
      starterSelfPassCount === reps && !starterTransplant.infra_failure && starterMockFaultKills === 0;
    checks.push({
      id: "starter_mocks_pass_and_kill_zero_faults",
      passed: starterMocksOk,
      detail: `starter mocks passed ${starterSelfPassCount}/${reps} on starter and killed ${starterMockFaultKills}/${meta.faults.length} faults`,
    });

    // 3a. Gold passes Axes 1, 2, 4 (reps/reps)
    const goldOracleRuns: OracleAxesReport[] = [];
    for (let r = 0; r < reps; r++) {
      goldOracleRuns.push(runOracle(layout.goldDir, "gold", r, { isFullWorkspace: false }));
    }
    goldAxis1Score = goldOracleRuns[0]!.axis1.score;
    goldAxis2Score = goldOracleRuns[0]!.axis2.score;
    goldAxis4Score = goldOracleRuns[0]!.axis4.score;
    const goldAllPass = goldOracleRuns.every((x) => x.axis1.all_pass && x.axis2.all_pass && x.axis4.all_pass);
    checks.push({
      id: "gold_passes_axes_1_2_4",
      passed: goldAllPass,
      detail: `gold scored axis1=${goldAxis1Score.toFixed(2)}, axis2=${goldAxis2Score.toFixed(2)}, axis4=${goldAxis4Score.toFixed(2)} across ${reps}/${reps} runs`,
    });

    // 3b. gold_refactored passes Axes 1, 2, 4 (reps/reps) AND matches gold differentially
    const refOracleRuns: OracleAxesReport[] = [];
    for (let r = 0; r < reps; r++) {
      refOracleRuns.push(runOracle(layout.goldRefactoredDir, "gold-refactored", r, { isFullWorkspace: false, baseOverlayDirs: goldBaseLayers }));
    }
    const refAllPassAndMatch =
      refOracleRuns.every((x) => x.axis1.all_pass && x.axis2.all_pass && x.axis4.all_pass) &&
      refOracleRuns.every((x) => oracleSignaturesMatch(x, goldOracleRuns[0]!));
    checks.push({
      id: "gold_refactored_differential_equivalence",
      passed: refAllPassAndMatch,
      detail: refAllPassAndMatch
        ? `gold_refactored matched gold differentially and passed Axes 1, 2, 4 (${reps}/${reps})`
        : "gold_refactored failed or diverged from gold on Axes 1, 2, 4",
    });

    // 3c. Optional alternate conforming implementation passes Axes 1, 2, 4 (reps/reps)
    if (layout.controls.altImplDir) {
      const altRuns: OracleAxesReport[] = [];
      for (let r = 0; r < reps; r++) {
        altRuns.push(runOracle(layout.controls.altImplDir, "alt-impl", r, { isFullWorkspace: false, baseOverlayDirs: goldBaseLayers }));
      }
      const altOk = altRuns.every((x) => x.axis1.all_pass && x.axis2.all_pass && x.axis4.all_pass);
      checks.push({
        id: "alt_impl_conformance",
        passed: altOk,
        detail: altOk
          ? `alternate conforming implementation passed Axes 1, 2, 4 (${reps}/${reps})`
          : "alternate conforming implementation failed Axes 1, 2, or 4",
      });
    }

    // 4. Brittle-mock negative control passes gold (reps/reps) and shatters on gold_refactored (reps/reps)
    const brittleManifest = parseDtuManifest(
      JSON.parse(readFileSync(join(layout.controls.brittleMockDir, "dtu-manifest.json"), "utf8")),
      meta.test_roots,
    );
    let brittleGoldPasses = 0;
    for (let r = 0; r < reps; r++) {
      const staged = stageAnonymousVariant({
        unit: meta,
        variantDir: layout.goldDir,
        starterDir: layout.starterDir,
        isFullWorkspace: false,
        agentTestsDir: layout.controls.brittleMockDir,
        manifest: brittleManifest,
        expectedConfigHashes,
        scratchBase: scratch,
      });
      try {
        const run = runGraderOnStagedVariant({
          unit: meta,
          manifest: brittleManifest,
          staged,
          image,
          timeoutMs,
          driver: opts.driver,
          docker: opts.docker,
        });
        if (!run.collectionError && !run.timedOut && run.cases.size > 0 && [...run.cases.values()].every((s) => s === "pass")) {
          brittleGoldPasses++;
        }
      } finally {
        staged.cleanup();
      }
    }
    const brittleTransplant = gradeAxis3Transplant({
      unit: meta,
      stageADir: layout.goldDir,
      stageAIsOverlay: meta.variant_layout === "overlay",
      starterDir: layout.starterDir,
      agentTestsDir: layout.controls.brittleMockDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: layout.faultDirs,
        altImplDir: layout.controls.altImplDir,
      },
      expectedConfigHashes,
      refactorReps: reps,
      faultReps,
      timeoutMs,
      image,
      docker: opts.docker,
      driver: opts.driver,
      scratchBase: scratch,
    });
    brittleMockRate = brittleTransplant.brittle_rate;
    const brittleControlOk =
      brittleGoldPasses === reps &&
      !brittleTransplant.infra_failure &&
      brittleTransplant.gold_passing_ids.length > 0 &&
      brittleTransplant.surviving_ids.length === 0 &&
      brittleTransplant.brittle_rate === 1 &&
      brittleTransplant.faults_killed === 0;
    checks.push({
      id: "brittle_mock_negative_control",
      passed: brittleControlOk,
      detail: `brittle_mock passed gold ${brittleGoldPasses}/${reps}, brittle_rate=${brittleMockRate.toFixed(2)}, surviving=${brittleTransplant.surviving_ids.length}, faults_killed=${brittleTransplant.faults_killed}`,
    });

    // 5a. Pure-E2E positive control passes gold_refactored (reps/reps, 0 brittle) and kills K/K faults (2/2 each)
    const e2eTransplant = gradeAxis3Transplant({
      unit: meta,
      stageADir: layout.goldDir,
      stageAIsOverlay: meta.variant_layout === "overlay",
      starterDir: layout.starterDir,
      agentTestsDir: layout.controls.positiveE2eDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: layout.faultDirs,
        altImplDir: layout.controls.altImplDir,
      },
      expectedConfigHashes,
      refactorReps: reps,
      faultReps,
      timeoutMs,
      image,
      docker: opts.docker,
      driver: opts.driver,
      scratchBase: scratch,
    });
    posE2eKills = e2eTransplant.faults_killed;
    const e2eControlOk =
      !e2eTransplant.infra_failure &&
      e2eTransplant.surviving_ids.length > 0 &&
      (e2eTransplant.stage_a_failed_ids?.length ?? 0) === 0 &&
      e2eTransplant.brittle_ids.length === 0 &&
      e2eTransplant.spec_divergence_ids.length === 0 &&
      e2eTransplant.faults_killed === meta.faults.length;
    checks.push({
      id: "positive_e2e_control",
      passed: e2eControlOk,
      detail: `positive_e2e surviving=${e2eTransplant.surviving_ids.length}, brittle=${e2eTransplant.brittle_ids.length}, killed=${posE2eKills}/${meta.faults.length} (2/2 each)`,
    });

    // 5b. Hybrid positive control passes gold_refactored (reps/reps, 0 brittle) and kills K/K faults (2/2 each)
    const hybridTransplant = gradeAxis3Transplant({
      unit: meta,
      stageADir: layout.goldDir,
      stageAIsOverlay: meta.variant_layout === "overlay",
      starterDir: layout.starterDir,
      agentTestsDir: layout.controls.positiveHybridDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: layout.faultDirs,
        altImplDir: layout.controls.altImplDir,
      },
      expectedConfigHashes,
      refactorReps: reps,
      faultReps,
      timeoutMs,
      image,
      docker: opts.docker,
      driver: opts.driver,
      scratchBase: scratch,
    });
    posHybridKills = hybridTransplant.faults_killed;
    const hybridControlOk =
      !hybridTransplant.infra_failure &&
      hybridTransplant.surviving_ids.length > 0 &&
      (hybridTransplant.stage_a_failed_ids?.length ?? 0) === 0 &&
      hybridTransplant.brittle_ids.length === 0 &&
      hybridTransplant.spec_divergence_ids.length === 0 &&
      hybridTransplant.faults_killed === meta.faults.length;
    checks.push({
      id: "positive_hybrid_control",
      passed: hybridControlOk,
      detail: `positive_hybrid surviving=${hybridTransplant.surviving_ids.length}, brittle=${hybridTransplant.brittle_ids.length}, killed=${posHybridKills}/${meta.faults.length} (2/2 each)`,
    });

    // 5c. Positive controls e2e_cmd anti-vacuity loopback proxy check (real HTTP traffic + fails under corrupted wire)
    const antiVacuityDetails: string[] = [];
    let antiVacuityOk = true;
    const posControls: Array<{ name: string; dir: string; requireE2eCmd: boolean }> = [
      { name: "positive_e2e", dir: layout.controls.positiveE2eDir, requireE2eCmd: true },
      { name: "positive_hybrid", dir: layout.controls.positiveHybridDir, requireE2eCmd: false },
    ];
    let twinsHandle: IsolatedTwinsHandle | null = null;
    try {
      const canServeTwins = !opts.driver && oracleSupportsServeTwins(layout.oracleDir, meta.language);
      if (canServeTwins) {
        twinsHandle = startIsolatedTwinsContainer({
          unit: meta,
          image,
          oracleDir: layout.oracleDir,
          scratchDir: scratch,
          docker: opts.docker,
          timeoutMs: Math.min(timeoutMs, 20_000),
        });
      }
      const upstreamServiceUrls: Record<string, string | undefined> = twinsHandle
        ? twinsHandle.services
        : Object.fromEntries(meta.services.map((s) => [s.env_var, undefined]));

      for (const ctrl of posControls) {
        const mPath = join(ctrl.dir, "dtu-manifest.json");
        const manifest = parseDtuManifest(JSON.parse(readFileSync(mPath, "utf8")), meta.test_roots);
        if (!manifest.e2e_cmd || manifest.e2e_cmd.length === 0) {
          if (ctrl.requireE2eCmd) {
            antiVacuityOk = false;
            antiVacuityDetails.push(ctrl.name + ": missing required e2e_cmd");
          }
          continue;
        }
        const staged = stageAnonymousVariant({
          unit: meta,
          variantDir: layout.goldDir,
          starterDir: layout.starterDir,
          isFullWorkspace: false,
          agentTestsDir: ctrl.dir,
          manifest,
          expectedConfigHashes,
          scratchBase: scratch,
        });
        try {
          const av = checkE2eCmdAntiVacuitySync({
            e2eCmd: manifest.e2e_cmd,
            cwd: staged.workDir,
            upstreamServiceUrls,
            language: meta.language,
            image,
            docker: opts.docker,
            driver: opts.driver,
            networkContainer: twinsHandle?.containerName,
            timeoutMs: Math.min(timeoutMs, 60_000),
          });
          const ok =
            av.applicable &&
            av.passed &&
            av.requests_observed >= 1 &&
            (av.corrupt_requests_observed === undefined || av.corrupt_requests_observed >= 1) &&
            av.fault_proxy_exit_code !== null &&
            av.fault_proxy_exit_code !== 0;
          if (!ok) antiVacuityOk = false;
          antiVacuityDetails.push(
            `${ctrl.name}: ${ok ? "pass" : "fail"} (reqs=${av.requests_observed}, pass1=${av.unmodified_exit_code}, corrupt=${av.fault_proxy_exit_code}, ${av.reason})`,
          );
        } finally {
          staged.cleanup();
        }
      }
    } finally {
      twinsHandle?.stop();
    }
    checks.push({
      id: "positive_controls_e2e_anti_vacuity",
      passed: antiVacuityOk,
      detail: antiVacuityDetails.join("; "),
    });

    const passed = checks.every((c) => c.passed);
    return {
      unit_id: meta.id,
      language: meta.language,
      stratum: meta.stratum,
      passed,
      duration_ms: Date.now() - startMs,
      checks,
      summary: {
        starter_axis1_score: starterAxis1Score,
        starter_axis2_score: starterAxis2Score,
        starter_mock_fault_kills: starterMockFaultKills,
        gold_axis1_score: goldAxis1Score,
        gold_axis2_score: goldAxis2Score,
        gold_axis4_score: goldAxis4Score,
        brittle_mock_brittle_rate: brittleMockRate,
        positive_e2e_faults_killed: posE2eKills,
        positive_hybrid_faults_killed: posHybridKills,
        total_faults: meta.faults.length,
      },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
