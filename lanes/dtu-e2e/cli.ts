// CLI entrypoint for the dtu-e2e benchmark category (registered as "dtu" in src/cli.ts).
// Every error line on stderr starts with its reason code from src/errors/codes.ts.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { CODES, docAnchor, type ReasonCode } from "../../src/errors/codes.ts";
import {
  evaluateDtuDecision,
  evaluateDtuInterimLook,
  type DtuUnitObservation,
  type IntegrityStatus,
} from "../../src/runner/stats/graphical-gate.ts";
import {
  admitDtuUnit,
  collectDtuExposure,
  computeScoresFileDigest,
  countValidHandChecks,
  DtuError,
  ensureDtuImage,
  evaluateStage0Gate,
  gradeAxis3Transplant,
  hashLockedConfigs,
  loadUnitLayout,
  runDtuStage0,
  runOfflineOracleAxes,
  scanContainment,
  STAGE0_DEFAULT_MODEL,
  STAGE0_DEFAULT_PROVIDER,
  STAGE0_EXPECTED_UNITS,
  STAGE0_MAX_CAP_HITS,
  STAGE0_MAX_SESSION_USD,
  STAGE0_MAX_TOTAL_USD,
  validateScoreRecordFields,
  type DtuArm,
  type DtuTrialScoreRecord,
  type Stage0GateVerdict,
} from "../../src/scoring/dtu/index.ts";

export {
  evaluateStage0Gate,
  STAGE0_MAX_CAP_HITS,
  STAGE0_MAX_SESSION_USD,
  STAGE0_MAX_TOTAL_USD,
  type Stage0GateVerdict,
};
export const DEFAULT_EXAMPLE_UNIT = "lanes/dtu-e2e/fixtures/dev-01-feature-flags";
export const PILOT_MAX_ARM_SHARE = 0.1;
export const STAGE0_SUITES = {
  dev: "lanes/dtu-e2e/fixtures",
  "real-oss": "lanes/dtu-e2e/fixtures/real-oss",
} as const;
export type Stage0Suite = keyof typeof STAGE0_SUITES;

export const HELP = `Usage: gstack-evals dtu <command> [options]

  check      --example [--image <tag>] [--json]
             Timed keyless smoke on the bundled dev-01-feature-flags fixture (< 5 min).
  admit      <unit-dir> [--reps <n>] [--fault-reps <n>] [--image <tag>] [--json]
             Keyless 3x/3x admission and containment gate for a dtu-e2e unit.
  transplant <stageA-dir> --unit <unit-dir> [--agent-tests <dir>] [--out <scores.jsonl>] [--image <tag>] [--json]
             Isolated single-variant Gold-Swap Transplant grading (Axis 3).
  stage0     [--suite dev|real-oss | --fixtures-dir <dir> | --units <dir>] [--out <dir>] [--ledger-record <dir> --item <name>] [--ledger <sqlite>]
             [--gstack-src <dir>] [--evaluate <scores.jsonl> --hand-checks <file>] [--session-cap <usd>] [--total-cap <usd>] [--dry-run] [--json]
             Dedicated 2-arm (none, gstack-dtu) Stage-0 mechanical smoke runner and gate on frozen anthropic:claude-opus-5-5 (4 paired units, $2.95/session, $23.60 hard cap).
  pilot      --units <dir> --out <dir> --arm-cap-usd <n> --pilot-arm-cap-usd <n> [--dry-run] [--json]
             Stratified <= 10% per-arm pilot check over 4 arms.
  run        --units <dir> --out <dir> [--resume] [--dry-run] [--json]
             U4-leased counted wave runner with input-digest resume.
  score      <scores.jsonl> (--planned-units <n> | --manifest <file>) [--interim] [--interim-report <file>] [--containment-hit] [--json]
             Closed Bretz/Maurer graphical gate, cost-efficiency bar, shape/semantic split, and decision table.
  dryrun     [--unit <dir>] [--json]
             Full keyless end-to-end pipeline dry run ($0 paid API).

Every error line on stderr starts with its reason code (docs/errors.md).`;

export interface DtuIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

function formatError(code: ReasonCode, message: string): string {
  return [message, "fix: " + CODES[code].fix, "docs: " + docAnchor(code)]
    .flatMap((t) => t.split(/\r\n|\r|\n/))
    .map((line) => code + " " + line)
    .join("\n");
}

function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string>; bools: Set<string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const BOOL_FLAGS = new Set(["--example", "--json", "--dry-run", "--resume", "--interim", "--containment-hit", "--help", "-h"]);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (BOOL_FLAGS.has(tok)) {
      bools.add(tok);
    } else if (tok.startsWith("--")) {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        throw new DtuError("E_USAGE", tok + " requires a value");
      }
      flags.set(tok, val);
      i++;
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags, bools };
}

function readScoreJsonl(filePath: string): DtuTrialScoreRecord[] {
  if (!existsSync(filePath)) throw new DtuError("E_DTU_MANIFEST", "scores file not found: " + filePath);
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new DtuError("E_DTU_MANIFEST", "scores file is empty: " + filePath);
  return lines.map((line, i) => {
    try {
      const obj = JSON.parse(line) as unknown;
      const err = validateScoreRecordFields(obj);
      if (err) throw new Error(err);
      return obj as DtuTrialScoreRecord;
    } catch (err) {
      throw new DtuError("E_DTU_MANIFEST", "invalid JSONL row " + (i + 1) + ": " + (err instanceof Error ? err.message : String(err)));
    }
  });
}

function computeResumeDigest(unitsDir: string, arms: readonly DtuArm[]): string {
  const h = createHash("sha256").update("dtu-resume/1\n").update(arms.join(",") + "\n");
  if (existsSync(unitsDir)) {
    for (const entry of readdirSync(unitsDir).sort()) {
      const uj = join(unitsDir, entry, "unit.json");
      if (existsSync(uj)) h.update(entry + ":" + readFileSync(uj, "utf8") + "\n");
    }
  }
  return h.digest("hex");
}

function handleCheckExample(flags: Map<string, string>, jsonOut: boolean, io: DtuIo): number {
  const startMs = Date.now();
  const unitDir = resolve(REPO_ROOT, flags.get("--unit") ?? DEFAULT_EXAMPLE_UNIT);
  const layout = loadUnitLayout(unitDir);
  const image =
    flags.get("--image") ??
    ensureDtuImage(layout.meta.language, { root: REPO_ROOT, imageOverride: layout.meta.docker_image }).tag;

  const containment = scanContainment(layout.starterDir, {
    serviceEnvVars: layout.meta.services.map((s) => s.env_var),
    checkGit: false,
    forbidRootGit: true,
  });
  if (!containment.clean) {
    throw new DtuError("E_DTU_CONTAINMENT", containment.violations.join("; "));
  }

  // Timed keyless smoke (1x reps for <5 min TTHW; full 3x/3x runs in dtu admit)
  const report = admitDtuUnit({
    unitDir,
    reps: 1,
    faultReps: 2,
    image,
  });

  // Also grab full Axis 1 & 4 shape vs semantic breakdown on gold
  const goldOracle = runOfflineOracleAxes({
    unit: layout.meta,
    appDir: layout.goldDir,
    starterDir: layout.starterDir,
    isFullWorkspace: false,
    expectedConfigHashes: hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths),
    oracleDir: layout.oracleDir,
    image,
  });
  const elapsedMs = Date.now() - startMs;
  const payload = {
    unit_id: layout.meta.id,
    image,
    elapsed_ms: elapsedMs,
    under_5min_tthw: elapsedMs < 300_000,
    passed: report.passed,
    summary: report.summary,
    gold_shape_vs_semantic: {
      axis1: goldOracle.axis1.breakdown,
      axis4: goldOracle.axis4.breakdown,
    },
    checks: report.checks,
  };

  if (jsonOut) {
    io.out(JSON.stringify(payload, null, 2));
  } else {
    io.out(`dtu check --example (${layout.meta.id}) finished in ${(elapsedMs / 1000).toFixed(1)}s: ${report.passed ? "PASS" : "FAIL"}`);
    for (const c of report.checks) {
      io.out(`  [${c.passed ? "PASS" : "FAIL"}] ${c.id}: ${c.detail}`);
    }
    io.out(
      `  gold shape/semantic: axis1 shape=${goldOracle.axis1.breakdown.shape.passed}/${goldOracle.axis1.breakdown.shape.total} semantic=${goldOracle.axis1.breakdown.semantic.passed}/${goldOracle.axis1.breakdown.semantic.total}; axis4 shape=${goldOracle.axis4.breakdown.shape.passed}/${goldOracle.axis4.breakdown.shape.total} semantic=${goldOracle.axis4.breakdown.semantic.passed}/${goldOracle.axis4.breakdown.semantic.total}`,
    );
  }
  if (!report.passed) {
    io.err(formatError("E_DTU_ADMIT", "bundled example failed keyless check: " + report.checks.filter((c) => !c.passed).map((c) => c.id).join(", ")));
    return 2;
  }
  return 0;
}

function handleAdmit(positional: string[], flags: Map<string, string>, jsonOut: boolean, io: DtuIo): number {
  const target = positional[0];
  if (!target) throw new DtuError("E_USAGE", "gstack-evals dtu admit requires <unit-dir>");
  const reps = flags.has("--reps") ? Number(flags.get("--reps")) : 3;
  const faultReps = flags.has("--fault-reps") ? Number(flags.get("--fault-reps")) : 2;
  if (!Number.isInteger(reps) || reps < 1 || !Number.isInteger(faultReps) || faultReps < 1) {
    throw new DtuError("E_USAGE", "--reps and --fault-reps must be positive integers");
  }
  const unitDir = resolve(target);
  const layout = loadUnitLayout(unitDir);
  const image =
    flags.get("--image") ??
    ensureDtuImage(layout.meta.language, { root: REPO_ROOT, imageOverride: layout.meta.docker_image }).tag;
  const report = admitDtuUnit({ unitDir, reps, faultReps, image });

  if (jsonOut) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    io.out(`dtu admit ${report.unit_id} (${reps}x/${faultReps}x, ${(report.duration_ms / 1000).toFixed(1)}s): ${report.passed ? "ADMITTED" : "REJECTED"}`);
    for (const c of report.checks) {
      io.out(`  [${c.passed ? "PASS" : "FAIL"}] ${c.id}: ${c.detail}`);
    }
  }
  if (!report.passed) {
    io.err(formatError("E_DTU_ADMIT", "unit " + report.unit_id + " failed admission: " + report.checks.filter((c) => !c.passed).map((c) => c.id).join(", ")));
    return 2;
  }
  return 0;
}

function handleTransplant(positional: string[], flags: Map<string, string>, jsonOut: boolean, io: DtuIo): number {
  const stageADir = positional[0];
  const unitDir = flags.get("--unit");
  if (!stageADir || !unitDir) {
    throw new DtuError("E_USAGE", "gstack-evals dtu transplant requires <stageA-dir> --unit <unit-dir>");
  }
  const layout = loadUnitLayout(resolve(unitDir));
  const image =
    flags.get("--image") ??
    ensureDtuImage(layout.meta.language, { root: REPO_ROOT, imageOverride: layout.meta.docker_image }).tag;
  const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);
  const axis3 = gradeAxis3Transplant({
    unit: layout.meta,
    stageADir: resolve(stageADir),
    starterDir: layout.starterDir,
    agentTestsDir: flags.has("--agent-tests") ? resolve(flags.get("--agent-tests")!) : undefined,
    variants: {
      goldDir: layout.goldDir,
      goldRefactoredDir: layout.goldRefactoredDir,
      faultDirs: layout.faultDirs,
      altImplDir: layout.controls.altImplDir,
    },
    expectedConfigHashes,
    image,
  });

  const outPath = flags.get("--out");
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    appendFileSync(resolve(outPath), JSON.stringify({ unit_id: layout.meta.id, axis3 }) + "\n");
  }

  if (jsonOut) {
    io.out(JSON.stringify({ unit_id: layout.meta.id, axis3 }, null, 2));
  } else {
    io.out(
      `dtu transplant ${layout.meta.id}: score=${axis3.score.toFixed(3)} (${axis3.faults_killed}/${axis3.total_faults} faults killed 2/2), surviving=${axis3.surviving_ids.length}, brittle=${axis3.brittle_ids.length}, spec_divergence=${axis3.spec_divergence_ids.length}, trigger_stage_b=${axis3.triggers_stage_b}`,
    );
  }
  return 0;
}

function computeScoresSubsetDigest(
  rows: readonly DtuTrialScoreRecord[],
  unitIds: readonly string[],
  meta: { t1: number; unitCount: number; plannedUnits: number | null },
): string {
  const sortedUnits = [...new Set(unitIds)].sort();
  const unitSet = new Set(sortedUnits);
  const canonical = rows
    .filter((r) => unitSet.has(r.unit_id))
    .map((r) => ({
      arm: r.arm,
      unit_id: r.unit_id,
      cluster: r.cluster,
      domain: r.domain,
      e_behavior: r.composite.e_behavior,
      axis2_invariant: r.composite.axis2_invariant,
      e_resilience: r.composite.e_resilience,
      total_usd: r.cost.total_usd,
      outcomes: [...r.outcomes].sort(),
    }))
    .sort((a, b) => (a.unit_id + ":" + a.arm).localeCompare(b.unit_id + ":" + b.arm));
  return createHash("sha256")
    .update(
      JSON.stringify({
        look: "interim",
        t1: meta.t1,
        planned_units: meta.plannedUnits,
        unit_count: meta.unitCount,
        unit_ids: sortedUnits,
        rows: canonical,
      }),
    )
    .digest("hex");
}

function handleScore(positional: string[], flags: Map<string, string>, bools: Set<string>, jsonOut: boolean, io: DtuIo): number {
  const scoresFile = positional[0];
  if (!scoresFile) throw new DtuError("E_USAGE", "gstack-evals dtu score requires <scores.jsonl>");
  const rows = readScoreJsonl(resolve(scoresFile));
  const arms: DtuArm[] = ["none", "gstack-main", "gstack-dtu", "voxyz-e2e-only"];
  const byArm = new Map<DtuArm, DtuUnitObservation[]>();
  const seenArmUnit = new Map<DtuArm, Set<string>>();
  const assignedCosts = new Map<DtuArm, number[]>();
  for (const arm of arms) {
    byArm.set(arm, []);
    seenArmUnit.set(arm, new Set());
    assignedCosts.set(arm, []);
  }

  let capStop = false;
  let containmentHit = bools.has("--containment-hit");
  let dtuActivated = 0;
  let dtuCount = 0;
  const allUnitIds = new Set<string>();

  for (const r of rows) {
    const seen = seenArmUnit.get(r.arm);
    if (!seen) {
      throw new DtuError("E_DTU_MANIFEST", "unknown arm in scores.jsonl: " + String(r.arm));
    }
    if (seen.has(r.unit_id)) {
      throw new DtuError("E_DTU_MANIFEST", "duplicate (arm, unit_id) row in scores.jsonl: " + r.arm + "/" + r.unit_id);
    }
    seen.add(r.unit_id);
    allUnitIds.add(r.unit_id);
    assignedCosts.get(r.arm)!.push(r.cost.total_usd);
    if (r.outcomes.includes("session_cap_hit")) capStop = true;
    if (r.outcomes.includes("containment_hit")) containmentHit = true;
    if (r.arm === "gstack-dtu") {
      dtuCount++;
      if (r.exposure.skill_activated) dtuActivated++;
    }
    if (r.outcomes.includes("infra_failure")) {
      continue;
    }
    byArm.get(r.arm)!.push({
      unit_id: r.unit_id,
      cluster: r.cluster,
      domain: r.domain,
      e_behavior: r.composite.e_behavior,
      axis2_invariant: r.composite.axis2_invariant,
      e_resilience: r.composite.e_resilience,
      total_usd: r.cost.total_usd,
    });
  }

  const isInterim = bools.has("--interim");
  const plannedFlag = flags.has("--planned-units") ? Number(flags.get("--planned-units")) : null;
  if (plannedFlag !== null && (!Number.isInteger(plannedFlag) || plannedFlag <= 0)) {
    throw new DtuError("E_USAGE", "--planned-units must be a positive integer");
  }
  let manifestPlanned: number | null = null;
  let manifestUnitIds: Set<string> | null = null;
  if (flags.has("--manifest")) {
    const manifestPath = resolve(flags.get("--manifest")!);
    if (!existsSync(manifestPath)) {
      throw new DtuError("E_DTU_MANIFEST", "manifest file not found: " + manifestPath);
    }
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (err) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "malformed JSON in --manifest: " + (err instanceof Error ? err.message : String(err)),
      );
    }
    if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
      throw new DtuError("E_DTU_MANIFEST", "--manifest must contain a JSON object");
    }
    const m = rawManifest as Record<string, unknown>;
    const rawCount = m.planned_units;
    const rawList = m.planned_unit_ids ?? m.unit_ids ?? m.units;
    if (rawCount !== undefined) {
      if (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount <= 0) {
        throw new DtuError("E_DTU_MANIFEST", "--manifest planned_units must be a positive integer");
      }
      manifestPlanned = rawCount;
    }
    if (rawList !== undefined) {
      if (
        !Array.isArray(rawList) ||
        rawList.length === 0 ||
        rawList.some((x) => typeof x !== "string" || x.trim().length === 0)
      ) {
        throw new DtuError("E_DTU_MANIFEST", "--manifest unit_ids/units must be a non-empty array of unit id strings");
      }
      const unique = new Set(rawList as string[]);
      if (unique.size !== rawList.length) {
        throw new DtuError("E_DTU_MANIFEST", "--manifest unit list contains duplicate unit_ids");
      }
      if (manifestPlanned !== null && manifestPlanned !== unique.size) {
        throw new DtuError(
          "E_DTU_MANIFEST",
          "--manifest planned_units (" + manifestPlanned + ") does not match unit list length (" + unique.size + ")",
        );
      }
      manifestPlanned = unique.size;
      manifestUnitIds = unique;
    }
    if (manifestPlanned === null) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "--manifest must specify planned_units (positive integer) or unit_ids/planned_unit_ids/units",
      );
    }
  }
  if (plannedFlag !== null && manifestPlanned !== null && plannedFlag !== manifestPlanned) {
    throw new DtuError(
      "E_USAGE",
      "--planned-units (" + plannedFlag + ") disagrees with --manifest planned_units (" + manifestPlanned + ")",
    );
  }
  const resolvedPlanned = plannedFlag ?? manifestPlanned;
  if (resolvedPlanned === null) {
    throw new DtuError(
      "E_USAGE",
      "gstack-evals dtu score requires --planned-units <N> or --manifest <file> so omitted units cannot shrink the ungraded-gap denominator",
    );
  }
  if (manifestUnitIds !== null) {
    const unknownUnits = [...allUnitIds].filter((id) => !manifestUnitIds!.has(id));
    if (unknownUnits.length > 0) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "scores.jsonl contains unit_id(s) absent from frozen --manifest: " + unknownUnits.slice(0, 5).join(", "),
      );
    }
  }
  if (!isInterim && allUnitIds.size > resolvedPlanned) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "scores.jsonl contains " + allUnitIds.size + " distinct unit(s), exceeding planned_units (" + resolvedPlanned + ")",
    );
  }
  // At the t=0.5 interim look, --planned-units / --manifest names the full-wave planned N:
  // require exact half-wave enrollment matching round(0.5 * N) (the same expectedInterimN final validation enforces).
  const interimTarget = Math.round(0.5 * resolvedPlanned);
  if (isInterim && allUnitIds.size !== interimTarget) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "scores.jsonl contains " +
        allUnitIds.size +
        " distinct unit(s), which does not match --interim half-wave target (exact half-N: " +
        interimTarget +
        " of " +
        resolvedPlanned +
        " planned units)",
    );
  }
  const targetUnits = isInterim ? interimTarget : resolvedPlanned;
  const plannedUnits = resolvedPlanned;

  // Compute ungraded gap against the 4-arm intersection (matching alignFourArms) so distinct
  // per-arm drops cannot mask a > 10% loss of paired units.
  const sortedAllUnitIds = [...allUnitIds].sort();
  const armUnitSets = arms.map((a) => new Set(byArm.get(a)!.map((u) => u.unit_id)));
  const commonUnitIds = [...armUnitSets[0]!].filter((id) => armUnitSets.every((s) => s.has(id))).sort();
  const gapRate = targetUnits > 0 ? Math.max(0, targetUnits - commonUnitIds.length) / targetUnits : 1;

  let priorRejected: Array<"H1_beh" | "H2_beh" | "H1_res" | "H2_res" | "H3_voxyz"> | undefined;
  if (flags.has("--interim-report")) {
    if (bools.has("--interim")) {
      throw new DtuError("E_USAGE", "--interim-report applies only to final scoring, not --interim");
    }
    const interimPath = resolve(flags.get("--interim-report")!);
    if (!existsSync(interimPath)) {
      throw new DtuError("E_DTU_MANIFEST", "interim report not found: " + interimPath);
    }
    let interimObj: {
      interim_binding?: {
        look?: string;
        t1?: number;
        planned_units?: number | null;
        unit_ids?: string[];
        scores_subset_sha256?: string;
      };
      graph?: { look?: string; rejected?: Record<string, boolean> } | null;
    };
    try {
      interimObj = JSON.parse(readFileSync(interimPath, "utf8"));
    } catch (err) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "malformed JSON in --interim-report: " + (err instanceof Error ? err.message : String(err)),
      );
    }
    const binding = interimObj?.interim_binding;
    if (
      !binding ||
      binding.look !== "interim" ||
      binding.t1 !== 0.5 ||
      !Array.isArray(binding.unit_ids) ||
      binding.unit_ids.length < 2 ||
      typeof binding.scores_subset_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(binding.scores_subset_sha256)
    ) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "interim report missing valid interim_binding (look=interim, t1=0.5, unit_ids, scores_subset_sha256)",
      );
    }
    if (interimObj.graph && interimObj.graph.look && interimObj.graph.look !== "interim") {
      throw new DtuError("E_DTU_MANIFEST", "interim report graph.look is not 'interim'");
    }
    const expectedInterimN = Math.round(0.5 * targetUnits);
    const expectedEnrolledHalf = [...allUnitIds].slice(0, expectedInterimN).sort();
    const uniqueBindingUnits = [...new Set(binding.unit_ids)].sort();
    if (
      binding.planned_units !== undefined &&
      binding.planned_units !== null &&
      binding.planned_units !== targetUnits
    ) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "interim report planned_units (" + String(binding.planned_units) + ") does not match final wave planned units (" + targetUnits + ")",
      );
    }
    if (
      uniqueBindingUnits.length !== binding.unit_ids.length ||
      uniqueBindingUnits.length !== expectedInterimN ||
      uniqueBindingUnits.some((uid, i) => uid !== expectedEnrolledHalf[i])
    ) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "interim report unit_ids must match the enrolled first-half cohort of size " + expectedInterimN,
      );
    }
    const boundPlanned = binding.planned_units === undefined ? null : binding.planned_units;
    const recomputedDigest = computeScoresSubsetDigest(rows, uniqueBindingUnits, {
      t1: 0.5,
      unitCount: expectedInterimN,
      plannedUnits: boundPlanned,
    });
    if (recomputedDigest !== binding.scores_subset_sha256) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "interim report scores_subset_sha256 mismatch (stale, tampered, or from another wave)",
      );
    }
    // Re-evaluate the interim cohort from the bound final scores at fixed t1 = 0.5 using its
    // true subset integrity (including any first-half infra gaps) so genuine interim reports
    // validate cleanly and forged rejections cannot pass.
    const interimUnitSet = new Set(uniqueBindingUnits);
    const interimRowsSubset = rows.filter((r) => interimUnitSet.has(r.unit_id));
    const interimByArm = {
      none: byArm.get("none")!.filter((u) => interimUnitSet.has(u.unit_id)),
      main: byArm.get("gstack-main")!.filter((u) => interimUnitSet.has(u.unit_id)),
      dtu: byArm.get("gstack-dtu")!.filter((u) => interimUnitSet.has(u.unit_id)),
      voxyz: byArm.get("voxyz-e2e-only")!.filter((u) => interimUnitSet.has(u.unit_id)),
    };
    const interimArmSets = [
      new Set(interimByArm.none.map((u) => u.unit_id)),
      new Set(interimByArm.main.map((u) => u.unit_id)),
      new Set(interimByArm.dtu.map((u) => u.unit_id)),
      new Set(interimByArm.voxyz.map((u) => u.unit_id)),
    ];
    const interimCommonCount = [...interimArmSets[0]!].filter((id) => interimArmSets.every((s) => s.has(id))).length;
    const interimGapRate = expectedInterimN > 0 ? Math.max(0, expectedInterimN - interimCommonCount) / expectedInterimN : 1;
    const interimDtuRows = interimRowsSubset.filter((r) => r.arm === "gstack-dtu");
    const interimSubsetInput = {
      ...interimByArm,
      integrity: {
        max_ungraded_gap_rate: interimGapRate,
        cap_stop: interimRowsSubset.some((r) => r.outcomes.includes("session_cap_hit")),
        containment_hit: interimRowsSubset.some((r) => r.outcomes.includes("containment_hit")),
        dtu_exposure_rate:
          interimDtuRows.length > 0
            ? interimDtuRows.filter((r) => r.exposure.skill_activated).length / interimDtuRows.length
            : 0,
        planned_units: expectedInterimN,
      },
      options: { t1: 0.5 },
    };
    const verifiedInterim = evaluateDtuInterimLook(interimSubsetInput);
    const validIds = ["H1_beh", "H2_beh", "H1_res", "H2_res", "H3_voxyz"] as const;
    const rej = interimObj.graph?.rejected;
    const verifiedRej = verifiedInterim.graph?.rejected;
    if (verifiedRej) {
      if (!rej || typeof rej !== "object") {
        throw new DtuError("E_DTU_MANIFEST", "interim report missing graph.rejected map");
      }
      for (const id of validIds) {
        const claimedVal = rej[id] === true;
        const actualVal = verifiedRej[id] === true;
        if (claimedVal !== actualVal) {
          throw new DtuError(
            "E_DTU_MANIFEST",
            "interim report rejection mismatch for " + id + " (claimed=" + claimedVal + ", verified=" + actualVal + ")",
          );
        }
      }
      priorRejected = validIds.filter((id) => verifiedRej[id] === true);
    } else if (rej && typeof rej === "object" && validIds.some((id) => rej[id] === true)) {
      throw new DtuError(
        "E_DTU_MANIFEST",
        "interim report claims prior rejections when bound interim look halted/failed integrity",
      );
    }
  }

  const integrity: IntegrityStatus = {
    max_ungraded_gap_rate: gapRate,
    cap_stop: capStop,
    containment_hit: containmentHit,
    dtu_exposure_rate: dtuCount > 0 ? dtuActivated / dtuCount : 0,
    planned_units: targetUnits,
  };

  const input = {
    none: byArm.get("none")!,
    main: byArm.get("gstack-main")!,
    dtu: byArm.get("gstack-dtu")!,
    voxyz: byArm.get("voxyz-e2e-only")!,
    assigned_costs: {
      main: assignedCosts.get("gstack-main")!,
      dtu: assignedCosts.get("gstack-dtu")!,
      voxyz: assignedCosts.get("voxyz-e2e-only")!,
    },
    integrity,
    ...(priorRejected ? { options: { prior_rejected: priorRejected } } : {}),
  };

  const baseReport = isInterim ? evaluateDtuInterimLook(input) : evaluateDtuDecision(input);
  const report = isInterim
    ? {
        ...baseReport,
        interim_binding: {
          look: "interim" as const,
          planned_units: plannedUnits,
          t1: 0.5,
          unit_ids: sortedAllUnitIds,
          scores_subset_sha256: computeScoresSubsetDigest(rows, sortedAllUnitIds, {
            t1: 0.5,
            unitCount: sortedAllUnitIds.length,
            plannedUnits,
          }),
        },
      }
    : baseReport;

  if (jsonOut) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    io.out(`dtu score (${isInterim ? "interim t=0.5" : "final"}): ${report.action}: ${report.reason}`);
  }
  return 0;
}

async function handleStage0(flags: Map<string, string>, bools: Set<string>, jsonOut: boolean, io: DtuIo): Promise<number> {
  const sessionCap = flags.has("--session-cap") ? Number(flags.get("--session-cap")) : STAGE0_MAX_SESSION_USD;
  if (!Number.isFinite(sessionCap) || sessionCap <= 0 || sessionCap > STAGE0_MAX_SESSION_USD) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 session cap must be in (0, ${STAGE0_MAX_SESSION_USD}] (got ${sessionCap}) so 8 sessions stay strictly under $25 ($23.60 cap)`,
    );
  }
  const totalCap = flags.has("--total-cap") ? Number(flags.get("--total-cap")) : STAGE0_MAX_TOTAL_USD;
  if (!Number.isFinite(totalCap) || totalCap <= 0 || totalCap > STAGE0_MAX_TOTAL_USD) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 total cap must be in (0, ${STAGE0_MAX_TOTAL_USD}] (got ${totalCap}) to stay strictly under $25 (R139)`,
    );
  }
  if (flags.has("--expected-units")) {
    const requestedUnits = Number(flags.get("--expected-units"));
    if (requestedUnits !== STAGE0_EXPECTED_UNITS) {
      throw new DtuError(
        "E_USAGE",
        `Stage-0 is fixed at ${STAGE0_EXPECTED_UNITS} paired units (8 sessions); got --expected-units ${flags.get("--expected-units")}`,
      );
    }
  }
  const providerRaw = flags.get("--provider") ?? STAGE0_DEFAULT_PROVIDER;
  if (providerRaw !== STAGE0_DEFAULT_PROVIDER) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 provider is frozen to '${STAGE0_DEFAULT_PROVIDER}' (got '${providerRaw}')`,
    );
  }
  const modelRaw = flags.get("--model") ?? STAGE0_DEFAULT_MODEL;
  if (modelRaw !== STAGE0_DEFAULT_MODEL) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 subject model is frozen to '${STAGE0_DEFAULT_MODEL}' (got '${modelRaw}')`,
    );
  }

  if (flags.has("--evaluate")) {
    if (flags.has("--suite") || flags.has("--fixtures-dir") || flags.has("--units")) {
      throw new DtuError(
        "E_USAGE",
        "--evaluate grades an existing scores.jsonl directly and cannot be combined with --suite, --fixtures-dir, or --units",
      );
    }
    const scoresFile = resolve(flags.get("--evaluate")!);
    const rows = readScoreJsonl(scoresFile);
    const validPairs = new Set(rows.map((r) => r.unit_id + ":" + r.arm));
    const actualScoresSha256 = computeScoresFileDigest(scoresFile);
    const siblingManifest = join(dirname(scoresFile), "run-manifest.json");
    let manifestError: string | null = null;
    let expectedRunId: string | undefined;
    if (!existsSync(siblingManifest)) {
      manifestError = "missing sibling run-manifest.json beside " + scoresFile;
    } else {
      try {
        const m = JSON.parse(readFileSync(siblingManifest, "utf8")) as Record<string, unknown>;
        const stage = typeof m.stage === "string" ? m.stage : "";
        const manifestRunId = typeof m.run_id === "string" ? m.run_id.trim() : "";
        const manifestDigest = typeof m.scores_sha256 === "string" ? m.scores_sha256.trim() : "";
        if (stage !== "stage0") {
          manifestError = "sibling run-manifest.json must have stage='stage0'";
        } else if (!manifestRunId) {
          manifestError = "sibling run-manifest.json is missing run_id";
        } else if (!manifestDigest) {
          manifestError = "sibling run-manifest.json is missing completed scores_sha256 digest";
        } else if (manifestDigest !== actualScoresSha256) {
          manifestError = "scores.jsonl digest does not match sibling run-manifest.json scores_sha256";
        } else {
          expectedRunId = manifestRunId;
        }
      } catch (err) {
        manifestError =
          "malformed sibling run-manifest.json: " + (err instanceof Error ? err.message : String(err));
      }
    }
    const handChecks =
      !manifestError && flags.has("--hand-checks")
        ? countValidHandChecks(resolve(flags.get("--hand-checks")!), validPairs, {
            expectedScoresSha256: actualScoresSha256,
            expectedRunId,
          })
        : 0;
    const baseVerdict = evaluateStage0Gate(rows, {
      handChecksLogged: handChecks,
      maxSessionUsd: sessionCap,
      maxTotalUsd: totalCap,
      expectedUnits: STAGE0_EXPECTED_UNITS,
      expectedModel: STAGE0_DEFAULT_MODEL,
    });
    const verdict: Stage0GateVerdict = manifestError
      ? {
          ...baseVerdict,
          verdict: "INCOMPLETE",
          reasons: [manifestError, ...baseVerdict.reasons.filter((r) => !r.includes("all Stage-0"))],
        }
      : baseVerdict;
    if (jsonOut) io.out(JSON.stringify(verdict, null, 2));
    else io.out(`dtu stage0 gate: ${verdict.verdict}: ${verdict.reasons.join("; ")}`);
    return verdict.verdict === "PASS" ? 0 : verdict.verdict === "FAIL" ? 1 : 2;
  }

  if (flags.has("--hand-checks")) {
    throw new DtuError(
      "E_USAGE",
      "--hand-checks cannot pre-certify a live Stage-0 run before sessions complete; inspect 5 completed sessions and run dtu stage0 --evaluate <scores.jsonl> --hand-checks <file>",
    );
  }

  const hasSuite = flags.has("--suite");
  const hasFixturesDir = flags.has("--fixtures-dir");
  const hasUnits = flags.has("--units");
  if (hasSuite && (hasFixturesDir || hasUnits)) {
    throw new DtuError("E_USAGE", "--suite cannot be combined with --fixtures-dir or --units");
  }
  if (hasFixturesDir && hasUnits) {
    throw new DtuError("E_USAGE", "pass only one of --fixtures-dir or --units");
  }
  let unitsDir: string;
  if (hasFixturesDir) {
    unitsDir = resolve(flags.get("--fixtures-dir")!);
  } else if (hasUnits) {
    unitsDir = resolve(flags.get("--units")!);
  } else if (hasSuite) {
    const suiteRaw = flags.get("--suite")!;
    if (!Object.hasOwn(STAGE0_SUITES, suiteRaw)) {
      throw new DtuError(
        "E_USAGE",
        "unknown --suite " + JSON.stringify(suiteRaw) + "; expected one of: " + Object.keys(STAGE0_SUITES).join(", "),
      );
    }
    unitsDir = resolve(REPO_ROOT, STAGE0_SUITES[suiteRaw as Stage0Suite]);
  } else {
    unitsDir = resolve(REPO_ROOT, STAGE0_SUITES.dev);
  }
  const defaultOut = join(tmpdir(), "gstack-evals-dtu-stage0-" + Date.now() + "-" + randomBytes(3).toString("hex"));
  const outDir = resolve(flags.get("--out") ?? defaultOut);
  const gstackSources = flags.has("--gstack-src") ? [resolve(flags.get("--gstack-src")!)] : undefined;

  const result = await runDtuStage0({
    unitsDir,
    outDir,
    dryRun: bools.has("--dry-run"),
    model: STAGE0_DEFAULT_MODEL,
    provider: STAGE0_DEFAULT_PROVIDER,
    sessionCapUsd: sessionCap,
    totalCapUsd: totalCap,
    expectedUnits: STAGE0_EXPECTED_UNITS,
    handChecksLogged: 0,
    ledgerRecord: flags.get("--ledger-record"),
    ledgerItem: flags.get("--item"),
    localLedgerPath: flags.get("--ledger"),
    runId: flags.get("--run-id"),
    gstackSources,
    repoRoot: REPO_ROOT,
  });

  if (bools.has("--dry-run")) {
    const payload = { ...result.plan, run_manifest_path: result.run_manifest_path };
    if (jsonOut) io.out(JSON.stringify(payload, null, 2));
    else {
      io.out(
        `dtu stage0 --dry-run: ${result.plan.units_discovered.length} unit(s), ${result.plan.planned_sessions} planned sessions, model=${result.plan.model}, cc=${result.plan.claude_code_version}, free_counter=${result.plan.free_input_counter_active}, hard cap $${result.plan.hard_ledger_cap_usd} (<= $${STAGE0_MAX_TOTAL_USD})`,
      );
    }
    return 0;
  }

  const verdict = result.verdict!;
  if (jsonOut) {
    io.out(
      JSON.stringify(
        {
          plan: result.plan,
          verdict,
          scores_path: result.scores_path,
          sessions_log_path: result.sessions_log_path,
          run_manifest_path: result.run_manifest_path,
        },
        null,
        2,
      ),
    );
  } else {
    io.out(
      `dtu stage0 live: ${verdict.verdict} (${verdict.sessions_total} sessions, $${verdict.total_usd.toFixed(2)}): ${verdict.reasons.join("; ")}`,
    );
  }
  return verdict.verdict === "PASS" ? 0 : verdict.verdict === "FAIL" ? 1 : 2;
}

function handlePilotOrRun(cmd: "pilot" | "run", flags: Map<string, string>, bools: Set<string>, jsonOut: boolean, io: DtuIo): number {
  const unitsDir = resolve(flags.get("--units") ?? join(REPO_ROOT, "lanes/dtu-e2e/fixtures"));
  const outDir = resolve(flags.get("--out") ?? join(tmpdir(), "gstack-evals-dtu-" + cmd + "-out"));
  const arms: DtuArm[] = ["none", "gstack-main", "gstack-dtu", "voxyz-e2e-only"];

  if (cmd === "pilot") {
    const armCap = Number(flags.get("--arm-cap-usd") ?? "235");
    const pilotArmCap = Number(flags.get("--pilot-arm-cap-usd") ?? "22.5");
    if (!Number.isFinite(armCap) || armCap <= 0 || !Number.isFinite(pilotArmCap) || pilotArmCap <= 0) {
      throw new DtuError("E_USAGE", "--arm-cap-usd and --pilot-arm-cap-usd must be positive numbers");
    }
    if (pilotArmCap > armCap * PILOT_MAX_ARM_SHARE + 1e-9) {
      throw new DtuError(
        "E_USAGE",
        `pilot per-arm cap ($${pilotArmCap}) exceeds 10% of arm budget ($${armCap}); keep pilot <= 10% per arm`,
      );
    }
  }

  const digest = computeResumeDigest(unitsDir, arms);
  const digestFile = join(outDir, "input-digest.txt");
  if (bools.has("--resume") && existsSync(digestFile)) {
    const prev = readFileSync(digestFile, "utf8").trim();
    if (prev !== digest) {
      throw new DtuError("E_DTU_MANIFEST", `--resume input digest mismatch (expected ${prev.slice(0, 12)}, got ${digest.slice(0, 12)})`);
    }
  }

  if (bools.has("--dry-run")) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(digestFile, digest + "\n");
    const summary = {
      command: cmd,
      dry_run: true,
      arms,
      input_digest: digest,
      eval_subject_env: "GSTACK_EVAL_SUBJECT=1",
      auto_escalate: "off",
      out_dir: outDir,
    };
    if (jsonOut) io.out(JSON.stringify(summary, null, 2));
    else io.out(`dtu ${cmd} --dry-run: ok (digest ${digest.slice(0, 12)}, 4 arms, $0 paid API)`);
    return 0;
  }

  throw new DtuError(
    "E_USAGE",
    `live dtu ${cmd} requires an admitted U4 ledger lease and pinned arm bundles; pass --dry-run for keyless validation`,
  );
}

function handleDryrun(flags: Map<string, string>, jsonOut: boolean, io: DtuIo): number {
  const unitDir = resolve(REPO_ROOT, flags.get("--unit") ?? DEFAULT_EXAMPLE_UNIT);
  const layout = loadUnitLayout(unitDir);
  const containment = scanContainment(layout.starterDir, {
    serviceEnvVars: layout.meta.services.map((s) => s.env_var),
    checkGit: false,
    forbidRootGit: true,
  });
  if (!containment.clean) {
    throw new DtuError("E_DTU_CONTAINMENT", containment.violations.join("; "));
  }
  const exposure = collectDtuExposure({
    arm: "gstack-dtu",
    workDir: layout.controls.positiveE2eDir,
    starterDir: layout.starterDir,
    toolCalls: [{ name: "Skill", input: { skill: "digital-twin" } }],
    transcriptText: "E2E_RECEIPT: pass",
    e2eRequestsObserved: 3,
  });
  const payload = {
    dryrun: "ok",
    paid_api_usd: 0,
    unit_id: layout.meta.id,
    containment_clean: containment.clean,
    services: layout.meta.services.map((s) => s.env_var),
    fault_count: layout.meta.faults.length,
    exposure_diagnostic: {
      skill_activated: exposure.skill_activated,
      behavioral_twin_used: exposure.behavioral_twin_used,
      receipt_verdict: exposure.gstack_receipt?.verdict ?? null,
    },
  };
  if (jsonOut) io.out(JSON.stringify(payload, null, 2));
  else io.out(`dtu dryrun: ok (${layout.meta.id}, ${layout.meta.faults.length} faults, containment clean, $0 paid API)`);
  return 0;
}

export async function dtuCli(argv: string[], io: DtuIo = { out: console.log, err: console.error }): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    io.out(HELP);
    return cmd ? 0 : 2;
  }
  try {
    const { positional, flags, bools } = parseFlags(rest);
    if (bools.has("--help") || bools.has("-h")) {
      io.out(HELP);
      return 0;
    }
    const jsonOut = bools.has("--json");

    if (cmd === "check") {
      if (!bools.has("--example")) {
        throw new DtuError("E_USAGE", "gstack-evals dtu check currently supports --example");
      }
      return handleCheckExample(flags, jsonOut, io);
    }
    if (cmd === "admit") return handleAdmit(positional, flags, jsonOut, io);
    if (cmd === "transplant") return handleTransplant(positional, flags, jsonOut, io);
    if (cmd === "stage0") return await handleStage0(flags, bools, jsonOut, io);
    if (cmd === "pilot" || cmd === "run") return handlePilotOrRun(cmd, flags, bools, jsonOut, io);
    if (cmd === "score") return handleScore(positional, flags, bools, jsonOut, io);
    if (cmd === "dryrun") return handleDryrun(flags, jsonOut, io);

    throw new DtuError("E_USAGE", "unknown dtu subcommand " + JSON.stringify(cmd) + "; run gstack-evals dtu --help");
  } catch (err) {
    if (err instanceof DtuError) {
      io.err(formatError(err.code, err.message));
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    io.err(formatError("E_INTERNAL", msg));
    return 2;
  }
}

export async function main(argv: string[]): Promise<number> {
  return dtuCli(argv);
}
