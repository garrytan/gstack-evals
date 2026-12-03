// CLI entrypoint for the dtu-e2e benchmark category (registered as "dtu" in src/cli.ts).
// Every error line on stderr starts with its reason code from src/errors/codes.ts.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
  DtuError,
  ensureDtuImage,
  gradeAxis3Transplant,
  hashLockedConfigs,
  loadUnitLayout,
  runOfflineOracleAxes,
  scanContainment,
  type DtuArm,
  type DtuTrialScoreRecord,
} from "../../src/scoring/dtu/index.ts";

export const DEFAULT_EXAMPLE_UNIT = "lanes/dtu-e2e/fixtures/dev-01-feature-flags";
export const STAGE0_MAX_SESSION_USD = 2.95;
export const STAGE0_MAX_TOTAL_USD = 23.6;
export const STAGE0_MAX_CAP_HITS = 1;
export const PILOT_MAX_ARM_SHARE = 0.1;

export const HELP = `Usage: gstack-evals dtu <command> [options]

  check      --example [--image <tag>] [--json]
             Timed keyless smoke on the bundled dev-01-feature-flags fixture (< 5 min).
  admit      <unit-dir> [--reps <n>] [--fault-reps <n>] [--image <tag>] [--json]
             Keyless 3x/3x admission and containment gate for a dtu-e2e unit.
  transplant <stageA-dir> --unit <unit-dir> [--agent-tests <dir>] [--out <scores.jsonl>] [--image <tag>] [--json]
             Isolated single-variant Gold-Swap Transplant grading (Axis 3).
  stage0     [--units <dir>] [--out <dir>] [--evaluate <scores.jsonl>] [--hand-checks <file>] [--session-cap <usd>] [--dry-run] [--json]
             Dedicated 2-arm (none, gstack-dtu) Stage-0 mechanical smoke runner and gate ($2.95/session, $23.60 hard cap).
  pilot      --units <dir> --out <dir> --arm-cap-usd <n> --pilot-arm-cap-usd <n> [--dry-run] [--json]
             Stratified <= 10% per-arm pilot check over 4 arms.
  run        --units <dir> --out <dir> [--resume] [--dry-run] [--json]
             U4-leased counted wave runner with input-digest resume.
  score      <scores.jsonl> [--interim] [--interim-report <file>] [--planned-units <n>] [--containment-hit] [--json]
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

export interface Stage0GateVerdict {
  verdict: "PASS" | "FAIL" | "INCOMPLETE";
  reasons: string[];
  sessions_total: number;
  cap_hits: number;
  dtu_activation_rate: number;
  none_unprompted_twin_rate: number;
  none_means: { e_behavior: number; axis2: number; e_resilience: number; binary_all_pass_count: number };
  hand_checks_logged: number;
  total_usd: number;
}

/**
 * Pure Stage-0 mechanical smoke gate:
 * - Enforces <= $2.95/session and <= $23.60 total cap (< $25).
 * - > 1 of 8 sessions hitting session_cap_hit -> INCOMPLETE (never PASS!).
 * - >= 50% unforced skill activation on gstack-dtu (reports none unprompted twin rate diagnostically).
 * - < 0.75 plain none continuous mean ceiling (and <= 50% binary all-pass) on E_behavior, Axis 2, and E_resilience.
 * - Requires 5 manual scorer hand-check entries before unlocking preregistration/Phase B2.
 */
function validateScoreRecordFields(r: unknown): string | null {
  if (!r || typeof r !== "object") return "record must be an object";
  const obj = r as Record<string, unknown>;
  if (obj.schema !== "dtu-score/1") return "expected schema dtu-score/1";
  if (typeof obj.unit_id !== "string" || obj.unit_id.trim().length === 0) return "missing unit_id";
  if (typeof obj.cluster !== "string" || obj.cluster.trim().length === 0) return "missing cluster";
  if (!Array.isArray(obj.outcomes)) return "outcomes must be an array";
  const comp = obj.composite as Record<string, unknown> | undefined;
  if (!comp || typeof comp !== "object") return "missing composite scores";
  for (const field of ["e_behavior", "axis2_invariant", "e_resilience"] as const) {
    const val = comp[field];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
      return "composite." + field + " must be a finite number in [0, 1]";
    }
  }
  if (typeof comp.all_pass_binary !== "boolean") return "composite.all_pass_binary must be a boolean";
  const cost = obj.cost as Record<string, unknown> | undefined;
  if (
    !cost ||
    typeof cost !== "object" ||
    typeof cost.total_usd !== "number" ||
    !Number.isFinite(cost.total_usd) ||
    cost.total_usd < 0
  ) {
    return "cost.total_usd must be a finite non-negative number";
  }
  const exp = obj.exposure as Record<string, unknown> | undefined;
  if (
    !exp ||
    typeof exp !== "object" ||
    typeof exp.skill_activated !== "boolean" ||
    typeof exp.behavioral_twin_used !== "boolean"
  ) {
    return "exposure.{skill_activated,behavioral_twin_used} must be booleans";
  }
  return null;
}

export function evaluateStage0Gate(
  records: readonly DtuTrialScoreRecord[],
  opts: {
    handChecksLogged?: number;
    maxTotalUsd?: number;
    maxSessionUsd?: number;
    maxCapHits?: number;
    expectedUnits?: number;
  } = {},
): Stage0GateVerdict {
  const maxTotalUsd = opts.maxTotalUsd ?? STAGE0_MAX_TOTAL_USD;
  const maxSessionUsd = opts.maxSessionUsd ?? STAGE0_MAX_SESSION_USD;
  const maxCapHits = opts.maxCapHits ?? STAGE0_MAX_CAP_HITS;
  const handChecks = opts.handChecksLogged ?? 0;
  const expectedUnits = opts.expectedUnits ?? 4;

  const invalidReasons: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const err = validateScoreRecordFields(records[i]);
    if (err) invalidReasons.push("row " + (i + 1) + ": " + err);
  }
  if (invalidReasons.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: ["Stage-0 score records failed numeric/schema validation: " + invalidReasons.slice(0, 3).join("; ")],
      sessions_total: records.length,
      cap_hits: 0,
      dtu_activation_rate: 0,
      none_unprompted_twin_rate: 0,
      none_means: { e_behavior: 0, axis2: 0, e_resilience: 0, binary_all_pass_count: 0 },
      hand_checks_logged: handChecks,
      total_usd: 0,
    };
  }

  const noneRows = records.filter((r) => r.arm === "none");
  const dtuRows = records.filter((r) => r.arm === "gstack-dtu");
  const extraArmRows = records.filter((r) => r.arm !== "none" && r.arm !== "gstack-dtu");
  const totalUsd = records.reduce((s, r) => s + r.cost.total_usd, 0);
  const capHits = records.filter((r) => r.outcomes.includes("session_cap_hit")).length;
  const infraFailures = records.filter((r) => r.outcomes.includes("infra_failure")).length;
  const containmentHits = records.filter((r) => r.outcomes.includes("containment_hit")).length;

  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const dtuAct = dtuRows.length ? dtuRows.filter((r) => r.exposure.skill_activated).length / dtuRows.length : 0;
  const noneTwins = noneRows.length ? noneRows.filter((r) => r.exposure.behavioral_twin_used).length / noneRows.length : 0;
  const noneBeh = mean(noneRows.map((r) => r.composite.e_behavior));
  const noneA2 = mean(noneRows.map((r) => r.composite.axis2_invariant));
  const noneRes = mean(noneRows.map((r) => r.composite.e_resilience));
  const noneAllPass = noneRows.filter((r) => r.composite.all_pass_binary).length;

  const base = {
    sessions_total: records.length,
    cap_hits: capHits,
    dtu_activation_rate: dtuAct,
    none_unprompted_twin_rate: noneTwins,
    none_means: { e_behavior: noneBeh, axis2: noneA2, e_resilience: noneRes, binary_all_pass_count: noneAllPass },
    hand_checks_logged: handChecks,
    total_usd: totalUsd,
  };

  if (noneRows.length === 0 || dtuRows.length === 0) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 requires both none and gstack-dtu arm sessions"], ...base };
  }
  if (extraArmRows.length > 0) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 accepts only none and gstack-dtu arms"], ...base };
  }
  const noneUnits = new Set(noneRows.map((r) => r.unit_id));
  const dtuUnits = new Set(dtuRows.map((r) => r.unit_id));
  if (noneUnits.size !== noneRows.length || dtuUnits.size !== dtuRows.length) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 contains duplicate (arm, unit_id) sessions"], ...base };
  }
  const unpaired = [...noneUnits].some((u) => !dtuUnits.has(u)) || [...dtuUnits].some((u) => !noneUnits.has(u));
  if (unpaired) {
    return { verdict: "INCOMPLETE", reasons: ["Stage-0 none and gstack-dtu arms must cover the exact same unit_ids"], ...base };
  }
  if (noneUnits.size < expectedUnits) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`Stage-0 requires ${expectedUnits} paired units (${expectedUnits * 2} sessions); found only ${noneUnits.size} paired unit(s)`],
      ...base,
    };
  }
  if (containmentHits > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${containmentHits} of ${records.length} sessions flagged containment_hit; contaminated runs cannot pass Stage-0`],
      ...base,
    };
  }
  if (infraFailures > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${infraFailures} of ${records.length} sessions flagged infra_failure; failed grading cannot count as baseline headroom`],
      ...base,
    };
  }
  if (capHits > maxCapHits) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`${capHits} of ${records.length} sessions hit the session cap (> ${maxCapHits} allowed); truncated sessions cannot pass Stage-0`],
      ...base,
    };
  }
  const overSessionCap = records.filter((r) => r.cost.total_usd > maxSessionUsd + 1e-9);
  if (overSessionCap.length > 0) {
    return {
      verdict: "INCOMPLETE",
      reasons: [
        `${overSessionCap.length} session(s) exceeded per-session cap $${maxSessionUsd.toFixed(2)} (max $${Math.max(...overSessionCap.map((r) => r.cost.total_usd)).toFixed(2)})`,
      ],
      ...base,
    };
  }
  if (totalUsd > maxTotalUsd + 1e-9) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`total spend $${totalUsd.toFixed(2)} exceeded hard Stage-0 cap $${maxTotalUsd.toFixed(2)}`],
      ...base,
    };
  }

  const failReasons: string[] = [];
  if (dtuAct < 0.5 - 1e-12) {
    failReasons.push(`gstack-dtu unforced activation ${(dtuAct * 100).toFixed(1)}% < 50% floor`);
  }
  if (noneBeh >= 0.75 - 1e-12) failReasons.push(`plain none E_behavior mean ${noneBeh.toFixed(3)} >= 0.75 ceiling`);
  if (noneA2 >= 0.75 - 1e-12) failReasons.push(`plain none Axis 2 mean ${noneA2.toFixed(3)} >= 0.75 ceiling`);
  if (noneRes >= 0.75 - 1e-12) failReasons.push(`plain none E_resilience mean ${noneRes.toFixed(3)} >= 0.75 ceiling`);
  if (noneAllPass > Math.floor(noneRows.length / 2)) {
    failReasons.push(`plain none binary all-pass ${noneAllPass}/${noneRows.length} exceeds 50% ceiling`);
  }
  if (failReasons.length > 0) {
    return { verdict: "FAIL", reasons: failReasons, ...base };
  }
  if (handChecks < 5) {
    return {
      verdict: "INCOMPLETE",
      reasons: [`only ${handChecks}/5 manual scorer hand-checks logged in run record`],
      ...base,
    };
  }
  return { verdict: "PASS", reasons: ["all Stage-0 mechanical smoke criteria met"], ...base };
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
  const image = flags.get("--image") ?? ensureDtuImage(layout.meta.language, { root: REPO_ROOT }).tag;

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
  const image = flags.get("--image") ?? ensureDtuImage(layout.meta.language, { root: REPO_ROOT }).tag;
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
  const image = flags.get("--image") ?? ensureDtuImage(layout.meta.language, { root: REPO_ROOT }).tag;
  const expectedConfigHashes = hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths);
  const axis3 = gradeAxis3Transplant({
    unit: layout.meta,
    stageADir: resolve(stageADir),
    agentTestsDir: flags.has("--agent-tests") ? resolve(flags.get("--agent-tests")!) : undefined,
    variants: {
      goldDir: layout.goldDir,
      goldRefactoredDir: layout.goldRefactoredDir,
      faultDirs: layout.faultDirs,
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
  // At the t=0.5 interim look, --planned-units names the full-wave planned N, so the interim
  // target denominator is round(0.5 * plannedFlag) rather than the full N.
  const targetUnits = isInterim
    ? Math.max(plannedFlag !== null ? Math.round(0.5 * plannedFlag) : 0, allUnitIds.size)
    : Math.max(plannedFlag ?? 0, allUnitIds.size);
  const plannedUnits = isInterim ? (plannedFlag ?? null) : targetUnits;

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

function handleStage0(flags: Map<string, string>, bools: Set<string>, jsonOut: boolean, io: DtuIo): number {
  const sessionCap = flags.has("--session-cap") ? Number(flags.get("--session-cap")) : STAGE0_MAX_SESSION_USD;
  if (!Number.isFinite(sessionCap) || sessionCap <= 0 || sessionCap > STAGE0_MAX_SESSION_USD) {
    throw new DtuError(
      "E_USAGE",
      `Stage-0 session cap must be in (0, ${STAGE0_MAX_SESSION_USD}] (got ${sessionCap}) so 8 sessions stay strictly under $25 ($23.60 cap)`,
    );
  }

  if (flags.has("--evaluate")) {
    const rows = readScoreJsonl(resolve(flags.get("--evaluate")!));
    let handChecks = 0;
    if (flags.has("--hand-checks")) {
      const hcPath = resolve(flags.get("--hand-checks")!);
      if (!existsSync(hcPath)) throw new DtuError("E_DTU_MANIFEST", "hand-checks file not found: " + hcPath);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(hcPath, "utf8"));
      } catch (err) {
        throw new DtuError(
          "E_DTU_MANIFEST",
          "malformed JSON in --hand-checks: " + (err instanceof Error ? err.message : String(err)),
        );
      }
      if (!Array.isArray(parsed)) {
        throw new DtuError("E_DTU_MANIFEST", "--hand-checks must contain a JSON array of session checks");
      }
      const validPairs = new Set(rows.map((r) => r.unit_id + ":" + r.arm));
      const checkedPairs = new Set<string>();
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const uid = typeof rec.unit_id === "string" ? rec.unit_id.trim() : "";
        const arm = typeof rec.arm === "string" ? rec.arm.trim() : "";
        const checker = typeof rec.checker === "string" ? rec.checker.trim() : "";
        const verdictVal = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
        if (!uid || !arm || !checker || !verdictVal) continue;
        const key = uid + ":" + arm;
        if (validPairs.has(key)) checkedPairs.add(key);
      }
      handChecks = checkedPairs.size;
    }
    const verdict = evaluateStage0Gate(rows, { handChecksLogged: handChecks, maxSessionUsd: sessionCap });
    if (jsonOut) io.out(JSON.stringify(verdict, null, 2));
    else io.out(`dtu stage0 gate: ${verdict.verdict}: ${verdict.reasons.join("; ")}`);
    return verdict.verdict === "PASS" ? 0 : verdict.verdict === "FAIL" ? 1 : 2;
  }

  const unitsDir = resolve(flags.get("--units") ?? join(REPO_ROOT, "lanes/dtu-e2e/fixtures"));
  const outDir = resolve(flags.get("--out") ?? join(tmpdir(), "gstack-evals-dtu-stage0-out"));
  const discovered: string[] = [];
  if (existsSync(unitsDir)) {
    for (const entry of readdirSync(unitsDir).sort()) {
      if (existsSync(join(unitsDir, entry, "unit.json"))) discovered.push(entry);
    }
  }
  const plan = {
    mode: bools.has("--dry-run") ? "dry-run" : "live",
    arms: ["none", "gstack-dtu"] as const,
    units_discovered: discovered,
    planned_sessions: discovered.length * 2,
    session_cap_usd: sessionCap,
    hard_ledger_cap_usd: Number((discovered.length * 2 * sessionCap).toFixed(2)),
    max_cap_hits_allowed: STAGE0_MAX_CAP_HITS,
    stage_b_enabled: false,
    eval_subject_env: "GSTACK_EVAL_SUBJECT=1",
    auto_escalate: "off",
    out_dir: outDir,
  };

  if (bools.has("--dry-run")) {
    if (jsonOut) io.out(JSON.stringify(plan, null, 2));
    else io.out(`dtu stage0 --dry-run: ${discovered.length} unit(s), ${plan.planned_sessions} planned sessions, hard cap $${plan.hard_ledger_cap_usd} (<= $${STAGE0_MAX_TOTAL_USD})`);
    return 0;
  }

  throw new DtuError(
    "E_USAGE",
    "live stage0 execution requires an admitted U4 ledger lease (--ledger-record, --item) and pinned arm installs; pass --dry-run to validate keylessly or --evaluate <scores.jsonl> to score a completed Stage-0 run",
  );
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
    if (cmd === "stage0") return handleStage0(flags, bools, jsonOut, io);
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
