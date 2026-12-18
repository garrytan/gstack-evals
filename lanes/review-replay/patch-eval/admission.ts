// Copyright (c) 2026 Garry Tan. MIT License.
// Strict 3-point executable admission gate (pretask_pass -> start_fail -> fix_pass),
// pre_existing_discovery segregation, post-cutoff anachronism exclusion, and positive
// clean-control invariant verification for patch-eval cohorts.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AdmissionClassification,
  DefectLocation,
  ThreePointGateDecision,
  ThreePointGateEvidence,
  ThreePointOutcome,
} from "./types.ts";

function parseUtcMs(raw: string | undefined): number | null {
  if (!raw || typeof raw !== "string" || raw.trim().length === 0) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isNonNegativeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}

const MODULE_OR_EXPORT_ABSENT_RE =
  /(?:Export(?: named)? ['"][^'"]+['"] not found|Importing binding name ['"][^'"]+['"] is not found|does not provide an export named|Cannot find module|ResolveMessage|has no exported member)/i;
const LOAD_TIME_SYMBOL_ABSENT_RE =
  /(?:Export(?: named)? ['"][^'"]+['"] not found|Importing binding name ['"][^'"]+['"] is not found|does not provide an export named|Cannot find module|ResolveMessage|ENOENT|is not a function|is not a constructor|has no exported member)/i;
const DYNAMIC_EXPORT_CALL_MISSING_RE =
  /(?:is not a function|is not a constructor|is not defined)/i;

const BUILTIN_PROTOTYPE_METHODS = new Set([
  "then", "catch", "finally", "map", "filter", "forEach", "reduce", "flatMap",
  "slice", "splice", "split", "trim", "push", "pop", "shift", "unshift", "join",
  "includes", "indexOf", "match", "replace", "startsWith", "endsWith",
  "toLowerCase", "toUpperCase", "toString", "valueOf", "keys", "values",
  "entries", "has", "get", "set", "delete", "add", "bind", "call", "apply",
]);

function extractDirectMissingCallSymbol(decoded: string): string | null {
  const inClause = decoded.match(/\(In '([^']+)',\s*'([^']+)' is undefined\)/);
  if (inClause) {
    const callee = inClause[2]!.trim();
    const direct = callee.match(/^(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)$/);
    if (!direct) return null;
    const sym = direct[1]!;
    return BUILTIN_PROTOTYPE_METHODS.has(sym) ? null : sym;
  }
  const msgMatch = decoded.match(/message="([^"]+)"/);
  const target = msgMatch ? msgMatch[1]!.trim() : decoded.trim();
  const directType = target.match(
    /^(?:(?:TypeError|ReferenceError):\s*)?(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\s+is not (?:a function|a constructor|defined)\b/,
  );
  if (!directType) return null;
  const sym = directType[1]!;
  return BUILTIN_PROTOTYPE_METHODS.has(sym) ? null : sym;
}

function dirContainsIdentifier(rootDir: string, ident: string): boolean {
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp("\\b" + escaped + "\\b");
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!existsSync(cur)) continue;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(cur, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && st.size <= 1_048_576) {
        const buf = readFileSync(full);
        if (buf.includes(0)) continue;
        if (tokenRe.test(buf.toString("utf8"))) return true;
      }
    }
  }
  return false;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&lt;|&#60;/g, "<")
    .replace(/&gt;|&#62;/g, ">")
    .replace(/&amp;|&#38;/g, "&");
}

function hasTopFrameInCheckFile(output: string, checkFile: string): boolean {
  const candidates = new Set<string>([resolve(checkFile)]);
  if (existsSync(checkFile)) {
    candidates.add(realpathSync(checkFile));
  }
  const lines = output.split(/\r?\n/);
  let matchedFrames = 0;
  for (let i = 0; i < lines.length; i++) {
    if (DYNAMIC_EXPORT_CALL_MISSING_RE.test(lines[i]!)) {
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const trimmed = lines[j]!.trim();
        if (trimmed.startsWith("at ")) {
          let inCheck = false;
          for (const c of candidates) {
            if (trimmed.includes(c)) {
              inCheck = true;
              break;
            }
          }
          if (!inCheck) return false;
          matchedFrames++;
          break;
        }
      }
    }
  }
  return matchedFrames > 0;
}

/**
 * Evaluate strict 3-point admission rules for one defect blocker or clean control.
 * - Fails closed on invalid pretask_cutoff_utc or unparseable check_contract_introduced_utc.
 * - Rejects post-cutoff anachronisms fail-closed when check_contract_introduced_utc > pretask_cutoff_utc.
 * - Requires pretask_pass -> start_fail -> fix_pass for strict_3point_regression admission.
 * - Segregates pretask_fail -> start_fail -> fix_pass into pre_existing_discovery (never mixed into regressions).
 * - Labels pretask symbol_absent -> start_fail -> fix_pass explicitly as new_feature_defect.
 * - Requires positive passing invariants, non-failing start, and explicit zero post-merge fix PRs for clean controls.
 */
export function evaluateThreePointAdmissionGate(evidence: ThreePointGateEvidence): ThreePointGateDecision {
  const reasons: string[] = [];
  const base = {
    task_id: evidence.task_id,
    ...(evidence.blocker_id ? { blocker_id: evidence.blocker_id } : {}),
  };

  const cutoffMs = parseUtcMs(evidence.pretask_cutoff_utc);
  if (cutoffMs === null) {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "rejected_invalid_check",
      reasons: ["invalid or missing pretask_cutoff_utc timestamp"],
    };
  }

  if (evidence.check_contract_introduced_utc !== undefined) {
    const introMs = parseUtcMs(evidence.check_contract_introduced_utc);
    if (introMs === null) {
      return {
        ...base,
        admitted_to_regression_cohort: false,
        admitted_to_clean_cohort: false,
        admitted_to_pre_existing_stratum: false,
        classification: "rejected_invalid_check",
        reasons: ["invalid check_contract_introduced_utc timestamp: " + String(evidence.check_contract_introduced_utc)],
      };
    }
    if (introMs > cutoffMs) {
      reasons.push(
        "post_cutoff_anachronism: check contract introduced at " +
          evidence.check_contract_introduced_utc +
          " after pretask cutoff " +
          evidence.pretask_cutoff_utc,
      );
      return {
        ...base,
        admitted_to_regression_cohort: false,
        admitted_to_clean_cohort: false,
        admitted_to_pre_existing_stratum: false,
        classification: "excluded_anachronism",
        reasons,
      };
    }
  }

  if (evidence.is_clean_control) {
    const invTotal = evidence.clean_control_invariants_total;
    const invPassed = evidence.clean_control_invariants_passed;
    const postFixPrs = evidence.clean_control_post_merge_fix_prs;

    if (!isNonNegativeInt(postFixPrs)) {
      reasons.push("clean control missing explicit finite clean_control_post_merge_fix_prs audit count");
    } else if (postFixPrs > 0) {
      reasons.push("clean control has " + postFixPrs + " post-merge fix PR(s)");
    }

    if (!isNonNegativeInt(invTotal) || invTotal < 1) {
      reasons.push("clean control lacks positive executable invariant checks");
    } else if (!isNonNegativeInt(invPassed) || invPassed > invTotal) {
      reasons.push("clean control has invalid clean_control_invariants_passed count");
    } else if (invPassed < invTotal) {
      reasons.push("clean control failed " + (invTotal - invPassed) + "/" + invTotal + " positive invariants");
    }

    if (evidence.start_outcome === "fail") {
      reasons.push("clean control failed on start state (start_outcome=fail)");
    }

    if (reasons.length > 0) {
      return {
        ...base,
        admitted_to_regression_cohort: false,
        admitted_to_clean_cohort: false,
        admitted_to_pre_existing_stratum: false,
        classification: "rejected_invalid_check",
        reasons,
      };
    }
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: true,
      admitted_to_pre_existing_stratum: false,
      classification: "clean_control_verified",
      reasons: ["clean control verified with " + invPassed + "/" + invTotal + " positive invariants and 0 post-merge fix PRs"],
    };
  }

  if (evidence.start_outcome !== "fail") {
    reasons.push("defect check did not fail on starting patch (start_outcome=" + evidence.start_outcome + ")");
  }
  if (evidence.fix_outcome !== "pass") {
    reasons.push("defect check did not pass on merged fix (fix_outcome=" + evidence.fix_outcome + ")");
  }
  if (reasons.length > 0) {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "rejected_invalid_check",
      reasons,
    };
  }

  if (evidence.pretask_outcome === "pass") {
    return {
      ...base,
      admitted_to_regression_cohort: true,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "strict_3point_regression",
      reasons: ["strict 3-point verified: pretask_pass -> start_fail -> fix_pass"],
    };
  }

  if (evidence.pretask_outcome === "symbol_absent") {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "new_feature_defect",
      reasons: [
        "starting patch introduced new symbol/file absent at pretask_base_sha; admitted as new_feature_defect (distinct from strict_3point_regression)",
      ],
    };
  }

  if (evidence.pretask_outcome === "fail") {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: true,
      classification: "pre_existing_discovery",
      reasons: [
        "check already failed at pretask_base_sha (pretask_fail -> start_fail -> fix_pass); segregated into pre_existing_discovery, excluded from regression cohort",
      ],
    };
  }

  return {
    ...base,
    admitted_to_regression_cohort: false,
    admitted_to_clean_cohort: false,
    admitted_to_pre_existing_stratum: false,
    classification: "rejected_invalid_check",
    reasons: ["unresolved pretask_outcome=" + evidence.pretask_outcome],
  };
}

export interface ExecutableThreePointRun {
  evidence: ThreePointGateEvidence;
  decision: ThreePointGateDecision;
  point_details: {
    pretask: { exit_code: number; blocker_passed: number; blocker_failed: number };
    start: { exit_code: number; blocker_passed: number; blocker_failed: number };
    fix: { exit_code: number; blocker_passed: number; blocker_failed: number };
  };
}

function runCheckAtDir(
  checkFile: string,
  workDir: string,
  timeoutMs = 45_000,
  symbolDiffDirs?: { pretaskDir: string; startDir: string },
): {
  exit_code: number;
  blocker_passed: number;
  blocker_failed: number;
  outcome: ThreePointOutcome;
} {
  const scratch = mkdtempSync(join(tmpdir(), "patch-eval-3pt-"));
  const junitPath = join(scratch, "junit.xml");
  try {
    const r = spawnSync(
      process.execPath,
      ["test", "--reporter=junit", "--reporter-outfile=" + junitPath, checkFile],
      {
        cwd: workDir,
        encoding: "utf8",
        timeout: timeoutMs,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: scratch,
          TMPDIR: scratch,
          GSTACK_PATCH_EVAL_WORKDIR: workDir,
        },
      },
    );
    const xml = existsSync(junitPath) ? readFileSync(junitPath, "utf8") : "";
    const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
    let bp = 0;
    let bf = 0;
    let anySkipped = 0;
    let otherFailed = 0;
    let totalCases = 0;
    const blockerFailureBodies: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = caseRe.exec(xml)) !== null) {
      totalCases++;
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      const nameMatch = attrs.match(/\bname="([^"]*)"/);
      const name = nameMatch ? nameMatch[1]! : "";
      if (/<skipped\b/i.test(body)) {
        anySkipped++;
        continue;
      }
      const failed = /<(?:failure|error)\b/i.test(body);
      if (name.includes("[blocker]")) {
        if (failed) {
          bf++;
          blockerFailureBodies.push(body);
        } else {
          bp++;
        }
      } else if (failed) {
        otherFailed++;
      }
    }
    const exitCode = r.status ?? 1;
    const combined = (r.stdout ?? "") + "\n" + (r.stderr ?? "");
    const loadTimeSymbolMissing =
      totalCases === 0 && exitCode !== 0 && LOAD_TIME_SYMBOL_ABSENT_RE.test(combined);
    const dynamicSymbolMissing =
      totalCases > 0 &&
      exitCode !== 0 &&
      anySkipped === 0 &&
      bp === 0 &&
      bf > 0 &&
      otherFailed === 0 &&
      blockerFailureBodies.every((body) => {
        const decoded = decodeXmlEntities(body);
        if (MODULE_OR_EXPORT_ABSENT_RE.test(decoded)) return true;
        if (
          symbolDiffDirs &&
          DYNAMIC_EXPORT_CALL_MISSING_RE.test(decoded) &&
          hasTopFrameInCheckFile(combined, checkFile)
        ) {
          const sym = extractDirectMissingCallSymbol(decoded);
          if (
            sym !== null &&
            !dirContainsIdentifier(symbolDiffDirs.pretaskDir, sym) &&
            dirContainsIdentifier(symbolDiffDirs.startDir, sym)
          ) {
            return true;
          }
        }
        return !/\bmessage="[^"]+"/.test(body) && MODULE_OR_EXPORT_ABSENT_RE.test(combined);
      });
    const symbolMissing = loadTimeSymbolMissing || dynamicSymbolMissing;
    let outcome: ThreePointOutcome;
    if (symbolMissing) {
      outcome = "symbol_absent";
    } else if (anySkipped > 0) {
      // Skipped blocker or invariant checks never prove pass or reproduction (aligned with scoring.ts)
      outcome = "not_applicable";
    } else if (exitCode === 0 && bf === 0 && otherFailed === 0 && bp > 0) {
      outcome = "pass";
    } else if (bf > 0) {
      outcome = "fail";
    } else {
      // Non-zero exit with zero blocker failures (e.g. invariant-only failure or empty suite)
      outcome = "not_applicable";
    }
    return { exit_code: exitCode, blocker_passed: bp, blocker_failed: bf, outcome };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Executably verify a hidden check across isolated pretask, start, and fix directories.
 */
export function runExecutableThreePointGate(options: {
  task_id: string;
  blocker_id?: string;
  defect_location: DefectLocation;
  pretask_cutoff_utc: string;
  check_contract_introduced_utc?: string;
  check_file: string;
  pretask_dir: string;
  start_dir: string;
  fix_dir: string;
  timeout_ms?: number;
}): ExecutableThreePointRun {
  const pre = runCheckAtDir(options.check_file, options.pretask_dir, options.timeout_ms, {
    pretaskDir: options.pretask_dir,
    startDir: options.start_dir,
  });
  const start = runCheckAtDir(options.check_file, options.start_dir, options.timeout_ms);
  const fix = runCheckAtDir(options.check_file, options.fix_dir, options.timeout_ms);
  const evidence: ThreePointGateEvidence = {
    task_id: options.task_id,
    ...(options.blocker_id ? { blocker_id: options.blocker_id } : {}),
    is_clean_control: false,
    defect_location: options.defect_location,
    pretask_cutoff_utc: options.pretask_cutoff_utc,
    ...(options.check_contract_introduced_utc
      ? { check_contract_introduced_utc: options.check_contract_introduced_utc }
      : {}),
    pretask_outcome: pre.outcome,
    start_outcome: start.outcome,
    fix_outcome: fix.outcome,
  };
  const decision = evaluateThreePointAdmissionGate(evidence);
  return {
    evidence,
    decision,
    point_details: {
      pretask: { exit_code: pre.exit_code, blocker_passed: pre.blocker_passed, blocker_failed: pre.blocker_failed },
      start: { exit_code: start.exit_code, blocker_passed: start.blocker_passed, blocker_failed: start.blocker_failed },
      fix: { exit_code: fix.exit_code, blocker_passed: fix.blocker_passed, blocker_failed: fix.blocker_failed },
    },
  };
}

export interface AdmissionCohortSummary {
  total_evaluated: number;
  by_classification: Record<AdmissionClassification, number>;
  strict_3point_by_defect_location: Record<DefectLocation, number>;
  admitted_regression_ids: string[];
  admitted_clean_ids: string[];
  pre_existing_discovery_ids: string[];
  excluded_anachronism_ids: string[];
}

export function summarizeAdmissionCohort(
  entries: readonly { evidence: ThreePointGateEvidence; decision: ThreePointGateDecision }[],
): AdmissionCohortSummary {
  const byClass: Record<AdmissionClassification, number> = {
    strict_3point_regression: 0,
    new_feature_defect: 0,
    pre_existing_discovery: 0,
    excluded_anachronism: 0,
    clean_control_verified: 0,
    rejected_invalid_check: 0,
  };
  const byLoc: Record<DefectLocation, number> = {
    in_changed_lines: 0,
    outside_lines_same_file_or_contract: 0,
    cross_file_dependent: 0,
    not_applicable: 0,
  };
  const regIds: string[] = [];
  const cleanIds: string[] = [];
  const preIds: string[] = [];
  const anaIds: string[] = [];

  for (const { evidence, decision } of entries) {
    byClass[decision.classification]++;
    const id = decision.blocker_id ? decision.task_id + "::" + decision.blocker_id : decision.task_id;
    if (decision.admitted_to_regression_cohort) {
      byLoc[evidence.defect_location]++;
      regIds.push(id);
    }
    if (decision.admitted_to_clean_cohort) cleanIds.push(id);
    if (decision.admitted_to_pre_existing_stratum) preIds.push(id);
    if (decision.classification === "excluded_anachronism") anaIds.push(id);
  }

  return {
    total_evaluated: entries.length,
    by_classification: byClass,
    strict_3point_by_defect_location: byLoc,
    admitted_regression_ids: regIds,
    admitted_clean_ids: cleanIds,
    pre_existing_discovery_ids: preIds,
    excluded_anachronism_ids: anaIds,
  };
}
