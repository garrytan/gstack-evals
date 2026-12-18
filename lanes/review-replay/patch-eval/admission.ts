// Copyright (c) 2026 Garry Tan. MIT License.
// Strict 3-point executable admission gate (pretask_pass -> start_fail -> fix_pass),
// pre_existing_discovery segregation, post-cutoff anachronism exclusion, and positive
// clean-control invariant verification for patch-eval cohorts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdmissionClassification,
  DefectLocation,
  ThreePointGateDecision,
  ThreePointGateEvidence,
  ThreePointOutcome,
} from "./types.ts";

function parseUtcMs(raw: string | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Evaluate strict 3-point admission rules for one defect blocker or clean control.
 * - Rejects post-cutoff anachronisms fail-closed when check_contract_introduced_utc > pretask_cutoff_utc.
 * - Requires pretask_pass -> start_fail -> fix_pass for strict_3point_regression admission.
 * - Segregates pretask_fail -> start_fail -> fix_pass into pre_existing_discovery (never mixed into regressions).
 * - Labels pretask symbol_absent -> start_fail -> fix_pass explicitly as new_feature_defect.
 * - Requires positive passing invariants and zero post-merge fix PRs for clean controls.
 */
export function evaluateThreePointAdmissionGate(evidence: ThreePointGateEvidence): ThreePointGateDecision {
  const reasons: string[] = [];
  const base = {
    task_id: evidence.task_id,
    ...(evidence.blocker_id ? { blocker_id: evidence.blocker_id } : {}),
  };

  const cutoffMs = parseUtcMs(evidence.pretask_cutoff_utc);
  const introMs = parseUtcMs(evidence.check_contract_introduced_utc);
  if (cutoffMs !== null && introMs !== null && introMs > cutoffMs) {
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

  if (evidence.is_clean_control) {
    const invTotal = evidence.clean_control_invariants_total ?? 0;
    const invPassed = evidence.clean_control_invariants_passed ?? 0;
    const postFixPrs = evidence.clean_control_post_merge_fix_prs ?? 0;
    if (postFixPrs > 0) {
      reasons.push("clean control has " + postFixPrs + " post-merge fix PR(s)");
    }
    if (invTotal < 1) {
      reasons.push("clean control lacks positive executable invariant checks");
    } else if (invPassed < invTotal) {
      reasons.push("clean control failed " + (invTotal - invPassed) + "/" + invTotal + " positive invariants");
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
      reasons: ["clean control verified by " + invPassed + "/" + invTotal + " positive executable invariants and 0 post-merge fix PRs"],
    };
  }

  if (evidence.start_outcome !== "fail") {
    reasons.push("start_outcome must be fail to reproduce defect; got " + evidence.start_outcome);
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "rejected_invalid_check",
      reasons,
    };
  }

  if (evidence.fix_outcome !== "pass") {
    reasons.push("fix_outcome must be pass to confirm valid repair oracle; got " + evidence.fix_outcome);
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
      reasons: ["verified pretask_pass -> start_fail -> fix_pass"],
    };
  }

  if (evidence.pretask_outcome === "fail") {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: true,
      classification: "pre_existing_discovery",
      reasons: ["pretask_outcome=fail proves defect pre-existed starting patch; segregated into pre_existing_discovery stratum"],
    };
  }

  if (evidence.pretask_outcome === "symbol_absent") {
    return {
      ...base,
      admitted_to_regression_cohort: false,
      admitted_to_clean_cohort: false,
      admitted_to_pre_existing_stratum: false,
      classification: "new_feature_defect",
      reasons: ["symbol absent before starting patch; classified as new_feature_defect rather than strict_3point_regression"],
    };
  }

  reasons.push("invalid pretask_outcome for defect case: " + evidence.pretask_outcome);
  return {
    ...base,
    admitted_to_regression_cohort: false,
    admitted_to_clean_cohort: false,
    admitted_to_pre_existing_stratum: false,
    classification: "rejected_invalid_check",
    reasons,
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

function runCheckAtDir(checkFile: string, workDir: string, timeoutMs = 45_000): {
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
    let m: RegExpExecArray | null;
    while ((m = caseRe.exec(xml)) !== null) {
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      const nameMatch = attrs.match(/\bname="([^"]*)"/);
      const name = nameMatch ? nameMatch[1]! : "";
      const failed = /<(?:failure|error)\b/.test(body);
      if (name.includes("[blocker]")) {
        if (failed) bf++;
        else bp++;
      }
    }
    const exitCode = r.status ?? 1;
    const combined = (r.stdout ?? "") + "\n" + (r.stderr ?? "");
    const symbolMissing =
      bp + bf === 0 &&
      /(?:Cannot find module|ENOENT|is not a function|has no exported member)/i.test(combined);
    const outcome: ThreePointOutcome = symbolMissing
      ? "symbol_absent"
      : exitCode === 0 && bf === 0 && bp > 0
        ? "pass"
        : "fail";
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
  const pre = runCheckAtDir(options.check_file, options.pretask_dir, options.timeout_ms);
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
  return {
    evidence,
    decision: evaluateThreePointAdmissionGate(evidence),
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
