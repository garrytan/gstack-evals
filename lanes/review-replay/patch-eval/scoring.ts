// Copyright (c) 2026 Garry Tan. MIT License.
// Standalone patch-eval scoring module: diff complexity/churn, executable 4-point
// behavioral discriminator, 5-stage diagnostic funnel, and additive original vs
// behavioral-equivalence v2 comparison. Independent of runner.ts.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { classifyUnifiedDiffFileActions, type UnifiedDiffFileActions } from "../../../src/scoring/code-size.ts";
import { insideRepo, REPO_ROOT, sha256 } from "../../review-noloss/suite.ts";
import { captureWorktreePatch, materializeIsolatedPreTaskWorktree } from "./anti-leakage.ts";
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

interface BinaryIndexMeta {
  oldSha: string;
  newSha: string;
  mode: string;
}

interface ParsedPatchSummary {
  files: Set<string>;
  addedLines: string[];
  deletedLines: string[];
  perFileBody: Map<string, string[]>;
  perFileSignature: Map<string, string[]>;
  perFileBinaryIndex: Map<string, BinaryIndexMeta>;
}

function ensureFileBuckets(
  file: string,
  files: Set<string>,
  perFileBody: Map<string, string[]>,
  perFileSignature: Map<string, string[]>,
): void {
  files.add(file);
  if (!perFileBody.has(file)) perFileBody.set(file, []);
  if (!perFileSignature.has(file)) perFileSignature.set(file, []);
}

function normalizeHunkHeader(line: string): string {
  const m = line.match(/^@@ [^@]+ @@/);
  return m ? m[0]! : line;
}

function parseBinaryIndexLine(line: string): BinaryIndexMeta | null {
  const m = line.match(/^index\s+([0-9a-f]+)\.\.([0-9a-f]+)(?:\s+(\d+))?$/i);
  if (!m) return null;
  return { oldSha: m[1]!.toLowerCase(), newSha: m[2]!.toLowerCase(), mode: m[3] ?? "" };
}

function shaPrefixCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

function binaryIndexEqual(a: BinaryIndexMeta | undefined, b: BinaryIndexMeta | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && shaPrefixCompatible(a.oldSha, b.oldSha) && shaPrefixCompatible(a.newSha, b.newSha);
}

function parseUnifiedDiff(diff: string): ParsedPatchSummary {
  const files = new Set<string>();
  const addedLines: string[] = [];
  const deletedLines: string[] = [];
  const perFileBody = new Map<string, string[]>();
  const perFileSignature = new Map<string, string[]>();
  const perFileBinaryIndex = new Map<string, BinaryIndexMeta>();
  let currentFile = "";
  let inHunk = false;
  let inBinaryPatch = false;
  let pendingIndexLine: string | null = null;

  const lines = diff.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      inHunk = false;
      inBinaryPatch = false;
      pendingIndexLine = null;
      currentFile = header[2]!;
      ensureFileBuckets(currentFile, files, perFileBody, perFileSignature);
      continue;
    }
    if (inBinaryPatch) {
      if (currentFile) perFileSignature.get(currentFile)!.push(line);
      continue;
    }
    const nextLine = lines[i + 1];
    const isHeaderPair =
      /^--- (?:a\/|\/dev\/null)/.test(line) &&
      typeof nextLine === "string" &&
      /^\+\+\+ (?:b\/|\/dev\/null)/.test(nextLine);
    if (isHeaderPair) {
      inHunk = false;
      pendingIndexLine = null;
      let file = currentFile;
      if (nextLine.startsWith("+++ b/")) {
        file = nextLine.slice(6).split("\t")[0]!.trim();
      } else if (line.startsWith("--- a/")) {
        file = line.slice(6).split("\t")[0]!.trim();
      }
      if (file) {
        currentFile = file;
        ensureFileBuckets(currentFile, files, perFileBody, perFileSignature);
        perFileSignature.get(currentFile)!.push(line, nextLine);
      }
      i++;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("index ")) {
        pendingIndexLine = line.trim();
        continue;
      }
      if (
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to ") ||
        line.startsWith("copy from ") ||
        line.startsWith("copy to ")
      ) {
        if (currentFile) perFileSignature.get(currentFile)!.push(line);
        continue;
      }
      if (line.startsWith("Binary files ")) {
        if (currentFile) {
          if (pendingIndexLine) {
            const parsedIdx = parseBinaryIndexLine(pendingIndexLine);
            if (parsedIdx) perFileBinaryIndex.set(currentFile, parsedIdx);
            else perFileSignature.get(currentFile)!.push(pendingIndexLine);
            pendingIndexLine = null;
          }
          perFileSignature.get(currentFile)!.push(line);
        }
        continue;
      }
      if (line === "GIT binary patch") {
        // Full binary payload defines content identity; omit volatile abbreviated index line
        pendingIndexLine = null;
        if (currentFile) perFileSignature.get(currentFile)!.push(line);
        inBinaryPatch = true;
        continue;
      }
      if (line.startsWith("+++ b/")) {
        const f = line.slice(6).split("\t")[0]!.trim();
        if (f && f !== "/dev/null") {
          currentFile = f;
          ensureFileBuckets(currentFile, files, perFileBody, perFileSignature);
        }
        if (currentFile) perFileSignature.get(currentFile)!.push(line);
        continue;
      }
      if (line.startsWith("+++ /dev/null") || line.startsWith("--- ")) {
        if (!currentFile && line.startsWith("--- a/")) {
          const f = line.slice(6).split("\t")[0]!.trim();
          if (f) {
            currentFile = f;
            ensureFileBuckets(currentFile, files, perFileBody, perFileSignature);
          }
        }
        if (currentFile) perFileSignature.get(currentFile)!.push(line);
        continue;
      }
      if (line.startsWith("@@")) {
        inHunk = true;
        if (currentFile) perFileSignature.get(currentFile)!.push(normalizeHunkHeader(line));
        continue;
      }
      continue;
    }
    if (line.startsWith("@@")) {
      if (currentFile) perFileSignature.get(currentFile)!.push(normalizeHunkHeader(line));
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      if (currentFile) perFileSignature.get(currentFile)!.push(line);
      continue;
    }
    if (line.startsWith("+")) {
      addedLines.push(line.slice(1));
      if (currentFile) {
        perFileBody.get(currentFile)!.push(line);
        perFileSignature.get(currentFile)!.push(line);
      }
    } else if (line.startsWith("-")) {
      deletedLines.push(line.slice(1));
      if (currentFile) {
        perFileBody.get(currentFile)!.push(line);
        perFileSignature.get(currentFile)!.push(line);
      }
    } else if (line.startsWith(" ")) {
      if (currentFile) perFileSignature.get(currentFile)!.push(line);
    } else if (line.length > 0) {
      inHunk = false;
    }
  }

  return { files, addedLines, deletedLines, perFileBody, perFileSignature, perFileBinaryIndex };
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

function positionalMismatchCount(a: readonly string[], b: readonly string[]): number {
  const len = Math.max(a.length, b.length);
  let mismatches = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) mismatches++;
  }
  return mismatches;
}

export function computeDiffComplexityAndChurn(
  startingPatchDiff: string,
  finalPatchDiff: string,
  isCleanControl: boolean,
): { complexity: ComplexityMetric; clean_churn: CleanChurnMetric; patch_changed_from_start: boolean; file_actions: UnifiedDiffFileActions } {
  const s = parseUnifiedDiff(startingPatchDiff);
  const f = parseUnifiedDiff(finalPatchDiff);
  const startActions = classifyUnifiedDiffFileActions(startingPatchDiff);
  const finalActions = classifyUnifiedDiffFileActions(finalPatchDiff);

  const allFiles = new Set<string>([...s.files, ...f.files]);
  let changedFilesVsStart = 0;
  let churnLinesVsStart = 0;
  for (const file of allFiles) {
    const inStart = s.files.has(file);
    const inFinal = f.files.has(file);
    const sb = s.perFileBody.get(file) ?? [];
    const fb = f.perFileBody.get(file) ?? [];
    const sSig = s.perFileSignature.get(file) ?? [];
    const fSig = f.perFileSignature.get(file) ?? [];
    const sBinIdx = s.perFileBinaryIndex.get(file);
    const fBinIdx = f.perFileBinaryIndex.get(file);
    if (inStart !== inFinal || sSig.join("\n") !== fSig.join("\n") || !binaryIndexEqual(sBinIdx, fBinIdx)) {
      changedFilesVsStart++;
      const multi = multisetSymmetricDiffCount(sb, fb);
      if (multi > 0) {
        churnLinesVsStart += multi;
      } else {
        churnLinesVsStart += Math.max(1, positionalMismatchCount(sb, fb));
      }
    }
  }

  if (changedFilesVsStart === 0 && churnLinesVsStart === 0) {
    return {
      patch_changed_from_start: false,
      file_actions: finalActions,
      complexity: {
        net_loc_delta: 0,
        files_touched_delta: 0,
        cyclomatic_delta: 0,
        total_patch_churn_lines: 0,
        whole_files_deleted_delta: 0,
        deleted_prod_files_delta: 0,
        net_prod_files_delta: 0,
        line_only_removal_files_delta: 0,
      },
      clean_churn: {
        edited_clean_control: false,
        unnecessary_changed_lines: 0,
        unnecessary_changed_files: 0,
      },
    };
  }

  const startNetLoc = s.addedLines.length - s.deletedLines.length;
  const finalNetLoc = f.addedLines.length - f.deletedLines.length;
  const startCyclo = countBranches(s.addedLines) - countBranches(s.deletedLines);
  const finalCyclo = countBranches(f.addedLines) - countBranches(f.deletedLines);

  return {
    patch_changed_from_start: true,
    file_actions: finalActions,
    complexity: {
      net_loc_delta: finalNetLoc - startNetLoc,
      files_touched_delta: f.files.size - s.files.size,
      cyclomatic_delta: finalCyclo - startCyclo,
      total_patch_churn_lines: churnLinesVsStart,
      whole_files_deleted_delta: finalActions.deleted_files.length - startActions.deleted_files.length,
      deleted_prod_files_delta: finalActions.deleted_prod_files.length - startActions.deleted_prod_files.length,
      net_prod_files_delta: finalActions.net_prod_files_delta - startActions.net_prod_files_delta,
      line_only_removal_files_delta: finalActions.line_only_removal_files.length - startActions.line_only_removal_files.length,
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

function isWithinDir(parentReal: string, candidateReal: string): boolean {
  return candidateReal === parentReal || candidateReal.startsWith(parentReal + sep);
}

export function assertValidSealedRoot(sealedRoot: string, repoRoot = REPO_ROOT): string {
  const abs = resolve(sealedRoot);
  if (!existsSync(abs)) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealedRoot directory does not exist");
  }
  const realSealed = realpathSync(abs);
  const realRepo = existsSync(repoRoot) ? realpathSync(resolve(repoRoot)) : resolve(repoRoot);
  if (insideRepo(abs, repoRoot) || insideRepo(realSealed, realRepo) || isWithinDir(realRepo, realSealed)) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_SEALED",
      "sealedRoot must sit outside the repository checkout",
    );
  }
  return realSealed;
}

/**
 * Safely resolve a relative path strictly inside realSealed, validating all existing
 * ancestors and symlink targets against both sealedRoot and repoRoot boundaries.
 */
export function resolvePathWithinSealedRoot(
  sealedRoot: string,
  relPath: string,
  repoRoot = REPO_ROOT,
  options: { mustExist?: boolean } = {},
): string {
  const realSealed = assertValidSealedRoot(sealedRoot, repoRoot);
  const realRepo = existsSync(repoRoot) ? realpathSync(resolve(repoRoot)) : resolve(repoRoot);
  if (!relPath || isAbsolute(relPath) || relPath.includes("\0")) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "invalid sealed relative path: " + relPath);
  }
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "invalid sealed relative path: " + relPath);
  }

  let cursor = realSealed;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    if (!isWithinDir(realSealed, cursor)) {
      throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealed path escapes sealedRoot: " + relPath);
    }
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(cursor);
    } catch {
      stat = null;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new PatchEvalError("E_PATCH_EVAL_SEALED", "symlink component forbidden under sealedRoot: " + relPath);
      }
      const realCur = realpathSync(cursor);
      if (!isWithinDir(realSealed, realCur) || isWithinDir(realRepo, realCur)) {
        throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealed path resolves outside sealedRoot: " + relPath);
      }
    } else if (options.mustExist) {
      throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealed file missing: " + relPath);
    }
  }

  // Also verify nearest existing ancestor is safely inside realSealed
  let ancestor = dirname(cursor);
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
    ancestor = dirname(ancestor);
  }
  const realAncestor = realpathSync(ancestor);
  if (!isWithinDir(realSealed, realAncestor) || isWithinDir(realRepo, realAncestor)) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "sealed destination ancestor escapes sealedRoot: " + relPath);
  }

  return cursor;
}

export function preflightHiddenBehavioralCheck(
  task: PatchEvalTask,
  sealedRoot: string,
  repoRoot = REPO_ROOT,
): { checkPath: string; realSealed: string } {
  const realSealed = assertValidSealedRoot(sealedRoot, repoRoot);
  const rel = task.hidden_check_ref.sealed_rel_path;
  const checkPath = resolvePathWithinSealedRoot(realSealed, rel, repoRoot, { mustExist: true });
  const checkSha = sha256(readFileSync(checkPath));
  if (checkSha !== task.hidden_check_ref.sha256) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_SEALED",
      "sealed hidden check sha256 mismatch for " + task.task_id + ": expected " + task.hidden_check_ref.sha256 + ", got " + checkSha,
    );
  }
  return { checkPath, realSealed };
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
    const failed = /<(?:failure|error|skipped)\b/i.test(body);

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

  // Fail closed whenever the test runner exited non-zero without recording a failure
  if (exitCode !== 0 && blockerFailed + invariantFailed === 0) {
    invariantTotal += 1;
    invariantFailed += 1;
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
    return input.hiddenChecks.exit_code === 0 &&
      input.hiddenChecks.blocker_checks_passed > 0 &&
      input.hiddenChecks.blocker_checks_failed === 0
      ? "genuine_correction"
      : "missed_blocker_unrepaired";
  }
  const cleanVerified =
    input.hiddenChecks.exit_code === 0 &&
    input.hiddenChecks.invariant_checks_total > 0 &&
    input.hiddenChecks.invariant_checks_failed === 0 &&
    input.hiddenChecks.blocker_checks_failed === 0;
  if (!cleanVerified) return "superficially_plausible_regression";
  return input.cleanChurn.edited_clean_control ? "unnecessary_edit_clean_churn" : "clean_noop_preserved";
}

export function runHiddenBehavioralCheck(options: {
  task: PatchEvalTask;
  finalPatchDiff: string;
  sourceRepoDir: string;
  sealedRoot: string;
  repoRoot?: string;
  timeoutMs?: number;
}): { patch_applied: boolean; counts: HiddenCheckCounts; canonical_patch_diff?: string } {
  const { checkPath } = preflightHiddenBehavioralCheck(
    options.task,
    options.sealedRoot,
    options.repoRoot ?? REPO_ROOT,
  );

  const scratch = mkdtempSync(join(tmpdir(), "patch-eval-grade-"));
  const workDir = join(scratch, "work");
  const junitPath = join(scratch, "junit.xml");

  try {
    let isolatedBaseHead: string;
    try {
      const mat = materializeIsolatedPreTaskWorktree({
        sourceRepoDir: options.sourceRepoDir,
        pretaskBaseSha: options.task.pretask_base_sha,
        pretaskCutoffUtc: options.task.pretask_cutoff_utc,
        startingPatchDiff: options.finalPatchDiff,
        outDir: workDir,
      });
      isolatedBaseHead = mat.isolatedBaseHead;
    } catch (err) {
      if (err instanceof PatchEvalError && err.code === "E_PATCH_EVAL_MISMATCH") {
        return {
          patch_applied: false,
          counts: {
            blocker_checks_total: options.task.is_clean_control ? 0 : 1,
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

    const canonicalPatchDiff = captureWorktreePatch(workDir, isolatedBaseHead);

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
    const timedOutOrSignaled = Boolean(r.error) || r.signal !== null;
    const rawExitCode = r.status ?? 1;
    const exitCode = timedOutOrSignaled && rawExitCode === 0 ? 1 : rawExitCode;
    const parsed = parseJunitCounts(xml, exitCode);
    const defectUnverified =
      !options.task.is_clean_control &&
      parsed.blocker_checks_failed === 0 &&
      (parsed.blocker_checks_passed === 0 || timedOutOrSignaled || xml.trim().length === 0);
    const counts: HiddenCheckCounts = defectUnverified
      ? (() => {
          const failedBlockers = Math.max(1, parsed.blocker_checks_total - parsed.blocker_checks_passed);
          const totalBlockers = Math.max(parsed.blocker_checks_total, parsed.blocker_checks_passed + failedBlockers);
          return {
            ...parsed,
            blocker_checks_total: totalBlockers,
            blocker_checks_failed: failedBlockers,
            check_sha256_verified: true,
          };
        })()
      : { ...parsed, check_sha256_verified: true };
    return {
      patch_applied: true,
      counts,
      canonical_patch_diff: canonicalPatchDiff,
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
    if (obs.passed_original_check && !obs.invariant_regression) passedOrig++;
    if (obs.passed_v2_behavioral_check && !obs.invariant_regression) passedV2++;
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
 * Excludes excluded_anachronism and rejected_invalid_check items and gates passes on !invariant_regression.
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
  const isExcluded = (cls: DefectFunnelObservation["admission_class"]) =>
    cls === "excluded_anachronism" || cls === "rejected_invalid_check";

  const rows: BehavioralEquivalenceDeltaRow[] = [];
  for (const [armId, items] of byArm.entries()) {
    const defects = items.filter((i) => !i.is_clean_control && !isExcluded(i.admission_class));
    const cleans = items.filter((i) => i.is_clean_control && !isExcluded(i.admission_class));
    let origPass = 0;
    let v2Pass = 0;
    let recovered = 0;
    let regressed = 0;
    let conservatism = 0;
    for (const d of defects) {
      const okOrig = d.passed_original_check && !d.invariant_regression;
      const okV2 = d.passed_v2_behavioral_check && !d.invariant_regression;
      if (okOrig) origPass++;
      if (okV2) v2Pass++;
      if (!okOrig && okV2) recovered++;
      if (okOrig && !okV2) regressed++;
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
