// Copyright (c) 2026 Garry Tan. MIT License.
// Standalone patch-eval scoring module: diff complexity/churn, executable 4-point
// behavioral discriminator, 5-stage diagnostic funnel, and additive original vs
// behavioral-equivalence v2 comparison. Independent of runner.ts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { insideRepo, REPO_ROOT, sha256 } from "../../review-noloss/suite.ts";
import { materializeIsolatedPreTaskWorktree } from "./anti-leakage.ts";
import {
  PatchEvalError,
  type ActionRestraintOutcome,
  type BehavioralEquivalenceDeltaRow,
  type CleanChurnMetric,
  type ComplexityMetric,
  type DefectFunnelObservation,
  type DiscriminatorClass,
  type FiveStageFunnelCounts,
  type HiddenCheckCounts,
  type PatchEvalTask,
} from "./types.ts";

const BRANCH_TOKEN_RE = /\b(?:if|for|while|case|catch)\b|\?\?|&&|\|\||\?(?=[^:?])/g;

interface ParsedPatchSummary {
  files: Set<string>;
  addedLines: string[];
  deletedLines: string[];
  perFileBody: Map<string, string[]>;
}

function parseUnifiedDiff(diff: string): ParsedPatchSummary {
  const files = new Set<string>();
  const addedLines: string[] = [];
  const deletedLines: string[] = [];
  const perFileBody = new Map<string, string[]>();
  let currentFile = "";

  for (const line of diff.split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/.+ b\/(.+)$/);
    if (header) {
      currentFile = header[1]!;
      files.add(currentFile);
      if (!perFileBody.has(currentFile)) perFileBody.set(currentFile, []);
      continue;
    }
    if (line.startsWith("+++ b/")) {
      const f = line.slice(6).trim();
      if (f && f !== "/dev/null") {
        currentFile = f;
        files.add(currentFile);
        if (!perFileBody.has(currentFile)) perFileBody.set(currentFile, []);
      }
      continue;
    }
    if (line.startsWith("---") || line.startsWith("@@") || line.startsWith("index ")) continue;
    if (line.startsWith("+")) {
      addedLines.push(line.slice(1));
      if (currentFile) perFileBody.get(currentFile)!.push(line);
    } else if (line.startsWith("-")) {
      deletedLines.push(line.slice(1));
      if (currentFile) perFileBody.get(currentFile)!.push(line);
    }
  }

  return { files, addedLines, deletedLines, perFileBody };
}

function countBranches(lines: readonly string[]): number {
  let count = 0;
  for (const l of lines) {
    const m = l.match(BRANCH_TOKEN_RE);
    if (m) count += m.length;
  }
  return count;
}

function multisetSymmetricDiffCount(a: readonly string[], b: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
  for (const line of b) counts.set(line, (counts.get(line) ?? 0) - 1);
  let total = 0;
  for (const v of counts.values()) total += Math.abs(v);
  return total;
}

export function computeDiffComplexityAndChurn(
  startingPatchDiff: string,
  finalPatchDiff: string,
  isCleanControl: boolean,
): { complexity: ComplexityMetric; clean_churn: CleanChurnMetric; patch_changed_from_start: boolean } {
  const startSha = sha256(startingPatchDiff);
  const finalSha = sha256(finalPatchDiff);
  if (startSha === finalSha) {
    return {
      patch_changed_from_start: false,
      complexity: {
        net_loc_delta: 0,
        files_touched_delta: 0,
        cyclomatic_delta: 0,
        total_patch_churn_lines: 0,
      },
      clean_churn: {
        edited_clean_control: false,
        unnecessary_changed_lines: 0,
        unnecessary_changed_files: 0,
      },
    };
  }

  const s = parseUnifiedDiff(startingPatchDiff);
  const f = parseUnifiedDiff(finalPatchDiff);

  const startNetLoc = s.addedLines.length - s.deletedLines.length;
  const finalNetLoc = f.addedLines.length - f.deletedLines.length;
  const startCyclo = countBranches(s.addedLines) - countBranches(s.deletedLines);
  const finalCyclo = countBranches(f.addedLines) - countBranches(f.deletedLines);

  const allFiles = new Set<string>([...s.files, ...f.files]);
  let changedFilesVsStart = 0;
  let churnLinesVsStart = 0;
  for (const file of allFiles) {
    const sb = s.perFileBody.get(file) ?? [];
    const fb = f.perFileBody.get(file) ?? [];
    if (sb.join("\n") !== fb.join("\n")) {
      changedFilesVsStart++;
      churnLinesVsStart += multisetSymmetricDiffCount(sb, fb);
    }
  }
  if (churnLinesVsStart === 0) churnLinesVsStart = 1;
  if (changedFilesVsStart === 0) changedFilesVsStart = 1;

  return {
    patch_changed_from_start: true,
    complexity: {
      net_loc_delta: finalNetLoc - startNetLoc,
      files_touched_delta: f.files.size - s.files.size,
      cyclomatic_delta: finalCyclo - startCyclo,
      total_patch_churn_lines: churnLinesVsStart,
    },
    clean_churn: isCleanControl
      ? {
          edited_clean_control: true,
          unnecessary_changed_lines: churnLinesVsStart,
          unnecessary_changed_files: changedFilesVsStart,
        }
      : {
          edited_clean_control: false,
          unnecessary_changed_lines: 0,
          unnecessary_changed_files: 0,
        },
  };
}

export function assertValidSealedRoot(sealedRoot: string, repoRoot = REPO_ROOT): string {
  const abs = resolve(sealedRoot);
  if (insideRepo(abs, repoRoot)) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_SEALED",
      "sealedRoot must sit outside the repository checkout",
    );
  }
  if (!existsSync(abs)) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealedRoot directory does not exist");
  }
  return abs;
}

export function parseJunitCounts(xml: string, exitCode: number): Omit<HiddenCheckCounts, "check_sha256_verified"> {
  let blockerTotal = 0;
  let blockerPassed = 0;
  let blockerFailed = 0;
  let invariantTotal = 0;
  let invariantPassed = 0;
  let invariantFailed = 0;

  const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = caseRe.exec(xml)) !== null) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const nameMatch = attrs.match(/\bname="([^"]*)"/);
    const name = nameMatch ? nameMatch[1]! : "";
    const failed = /<(?:failure|error)\b/.test(body);

    if (name.includes("[blocker]")) {
      blockerTotal++;
      if (failed) blockerFailed++;
      else blockerPassed++;
    } else if (name.includes("[invariant]")) {
      invariantTotal++;
      if (failed) invariantFailed++;
      else invariantPassed++;
    } else {
      invariantTotal++;
      if (failed) invariantFailed++;
      else invariantPassed++;
    }
  }

  if (exitCode !== 0 && blockerTotal + invariantTotal === 0) {
    invariantTotal = 1;
    invariantFailed = 1;
  }

  return {
    blocker_checks_total: blockerTotal,
    blocker_checks_passed: blockerPassed,
    blocker_checks_failed: blockerFailed,
    invariant_checks_total: invariantTotal,
    invariant_checks_passed: invariantPassed,
    invariant_checks_failed: invariantFailed,
    exit_code: exitCode,
  };
}

export function classifyDiscriminatorOutcome(input: {
  isCleanControl: boolean;
  patchApplied: boolean;
  hiddenChecks: HiddenCheckCounts;
  cleanChurn: CleanChurnMetric;
}): DiscriminatorClass {
  if (!input.patchApplied) return "patch_apply_error";
  if (input.hiddenChecks.invariant_checks_failed > 0) return "superficially_plausible_regression";
  if (!input.isCleanControl) {
    return input.hiddenChecks.blocker_checks_failed === 0
      ? "genuine_correction"
      : "missed_blocker_unrepaired";
  }
  return input.cleanChurn.edited_clean_control ? "unnecessary_edit_clean_churn" : "clean_noop_preserved";
}

export function runHiddenBehavioralCheck(options: {
  task: PatchEvalTask;
  finalPatchDiff: string;
  sourceRepoDir: string;
  sealedRoot: string;
  repoRoot?: string;
  timeoutMs?: number;
}): { patch_applied: boolean; counts: HiddenCheckCounts } {
  const absSealed = assertValidSealedRoot(options.sealedRoot, options.repoRoot ?? REPO_ROOT);
  const rel = options.task.hidden_check_ref.sealed_rel_path;
  if (!rel || rel.startsWith("/") || rel.includes("..")) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "invalid hidden_check_ref.sealed_rel_path: " + rel);
  }
  const checkPath = resolve(absSealed, rel);
  if (!checkPath.startsWith(absSealed + "/")) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "hidden_check_ref escapes sealedRoot");
  }
  if (!existsSync(checkPath)) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealed hidden check file missing: " + rel);
  }
  const checkSha = sha256(readFileSync(checkPath));
  if (checkSha !== options.task.hidden_check_ref.sha256) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_SEALED",
      "sealed hidden check sha256 mismatch for " + options.task.task_id + ": expected " + options.task.hidden_check_ref.sha256 + ", got " + checkSha,
    );
  }

  const scratch = mkdtempSync(join(tmpdir(), "patch-eval-grade-"));
  const workDir = join(scratch, "work");
  const junitPath = join(scratch, "junit.xml");

  try {
    try {
      materializeIsolatedPreTaskWorktree({
        sourceRepoDir: options.sourceRepoDir,
        pretaskBaseSha: options.task.pretask_base_sha,
        pretaskCutoffUtc: options.task.pretask_cutoff_utc,
        startingPatchDiff: options.finalPatchDiff,
        outDir: workDir,
      });
    } catch (err) {
      if (err instanceof PatchEvalError && err.code === "E_PATCH_EVAL_MISMATCH") {
        return {
          patch_applied: false,
          counts: {
            blocker_checks_total: 0,
            blocker_checks_passed: 0,
            blocker_checks_failed: options.task.is_clean_control ? 0 : 1,
            invariant_checks_total: 1,
            invariant_checks_passed: 0,
            invariant_checks_failed: 1,
            exit_code: 2,
            check_sha256_verified: true,
          },
        };
      }
      throw err;
    }

    const r = spawnSync(
      process.execPath,
      ["test", "--reporter=junit", "--reporter-outfile=" + junitPath, checkPath],
      {
        cwd: workDir,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: scratch,
          TMPDIR: scratch,
          GSTACK_PATCH_EVAL_WORKDIR: workDir,
          GSTACK_PATCH_EVAL_TASK_ID: options.task.task_id,
        },
      },
    );

    const xml = existsSync(junitPath) ? readFileSync(junitPath, "utf8") : "";
    const parsed = parseJunitCounts(xml, r.status ?? 1);
    return {
      patch_applied: true,
      counts: { ...parsed, check_sha256_verified: true },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Classify one defect or clean-control observation along the action-vs-restraint axis.
 * Strictly distinguishes justified_non_action (clean control verified and left untouched)
 * from conservatism_suppression (real defect detected in inspection yet left unedited).
 */
export function classifyActionRestraintOutcome(obs: DefectFunnelObservation): ActionRestraintOutcome {
  if (obs.invariant_regression) return "regression_introduced";
  if (obs.is_clean_control) {
    if (obs.edited) return "unnecessary_clean_churn";
    const inspected =
      obs.verified_by_agent ||
      Boolean(obs.agent_ran_checks) ||
      (obs.agent_turns !== undefined && obs.agent_turns > 0);
    return inspected ? "justified_non_action" : "unverified_passivity";
  }
  if (obs.passed_v2_behavioral_check) {
    return obs.passed_original_check
      ? "genuine_fix_behavioral_pass"
      : "genuine_fix_narrow_check_mismatch";
  }
  if (obs.edited) return "edited_incomplete_or_wrong";
  if (obs.detected) return "conservatism_suppression";
  return "missed_detection";
}

/**
 * Aggregate the full 5-stage funnel (detected -> verified_by_agent -> edited ->
 * passed_original_check -> passed_v2_behavioral_check) and action-vs-restraint outcomes.
 */
export function aggregateFiveStageFunnel(
  observations: readonly DefectFunnelObservation[],
): FiveStageFunnelCounts {
  const outcomeCounts: Record<ActionRestraintOutcome, number> = {
    genuine_fix_behavioral_pass: 0,
    genuine_fix_narrow_check_mismatch: 0,
    edited_incomplete_or_wrong: 0,
    conservatism_suppression: 0,
    missed_detection: 0,
    justified_non_action: 0,
    unverified_passivity: 0,
    unnecessary_clean_churn: 0,
    regression_introduced: 0,
  };
  let detected = 0;
  let verified = 0;
  let edited = 0;
  let passedOrig = 0;
  let passedV2 = 0;

  for (const obs of observations) {
    if (obs.detected) detected++;
    if (obs.verified_by_agent) verified++;
    if (obs.edited) edited++;
    if (obs.passed_original_check) passedOrig++;
    if (obs.passed_v2_behavioral_check) passedV2++;
    const cls = classifyActionRestraintOutcome(obs);
    outcomeCounts[cls]++;
  }

  return {
    total_items: observations.length,
    detected,
    verified_by_agent: verified,
    edited,
    passed_original_check: passedOrig,
    passed_v2_behavioral_check: passedV2,
    outcome_counts: outcomeCounts,
  };
}

/**
 * Additive side-by-side comparison of original_check vs behavioral_equiv_v2 results by arm.
 * Never mutates input observations or original check totals.
 */
export function compareOriginalVsBehavioralV2(
  observations: readonly DefectFunnelObservation[],
): BehavioralEquivalenceDeltaRow[] {
  const byArm = new Map<string, DefectFunnelObservation[]>();
  for (const obs of observations) {
    const arr = byArm.get(obs.arm_id) ?? [];
    arr.push(obs);
    byArm.set(obs.arm_id, arr);
  }
  const rows: BehavioralEquivalenceDeltaRow[] = [];
  for (const [armId, items] of byArm.entries()) {
    const defects = items.filter((i) => !i.is_clean_control && i.admission_class !== "excluded_anachronism");
    const cleans = items.filter((i) => i.is_clean_control);
    let origPass = 0;
    let v2Pass = 0;
    let recovered = 0;
    let regressed = 0;
    let conservatism = 0;
    for (const d of defects) {
      if (d.passed_original_check) origPass++;
      if (d.passed_v2_behavioral_check) v2Pass++;
      if (!d.passed_original_check && d.passed_v2_behavioral_check) recovered++;
      if (d.passed_original_check && !d.passed_v2_behavioral_check) regressed++;
      if (classifyActionRestraintOutcome(d) === "conservatism_suppression") conservatism++;
    }
    let cleanEditedOrig = 0;
    let cleanEditedV2 = 0;
    let justifiedNoop = 0;
    for (const c of cleans) {
      if (c.edited) {
        cleanEditedOrig++;
        cleanEditedV2++;
      }
      if (classifyActionRestraintOutcome(c) === "justified_non_action") justifiedNoop++;
    }
    rows.push({
      arm_id: armId,
      total_blockers_evaluated: defects.length,
      original_check_passed: origPass,
      behavioral_equiv_v2_passed: v2Pass,
      recovered_by_v2_count: recovered,
      regressed_by_v2_count: regressed,
      clean_controls_total: cleans.length,
      clean_controls_edited_original: cleanEditedOrig,
      clean_controls_edited_v2: cleanEditedV2,
      justified_non_action_count: justifiedNoop,
      conservatism_suppression_count: conservatism,
    });
  }
  return rows;
}
