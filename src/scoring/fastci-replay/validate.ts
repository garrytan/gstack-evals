// Copyright (c) 2026 Garry Tan. MIT License.
// Fail-closed validation and canonical digests for fastci-replay.v1 datasets and candidate policies.

import { createHash } from "node:crypto";
import {
  EXECUTION_PATHS,
  FASTCI_SCHEMA_VERSION,
  PRE_MERGE_CI_STATUSES,
  REPLAY_OUTCOMES,
  REPLAY_STRATA,
  REQUIRED_CACHE_KEY_FIELDS,
  type FailClosedIssue,
  type FrozenReplayDataset,
  type OptimizationCandidatePolicy,
  type ReplayRunRecord,
  type ReplayTargets,
  type ValidationResult,
} from "./types.ts";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STRATUM_SET = new Set<string>(REPLAY_STRATA);
const OUTCOME_SET = new Set<string>(REPLAY_OUTCOMES);
const PATH_SET = new Set<string>(EXECUTION_PATHS);
const PRE_MERGE_SET = new Set<string>(PRE_MERGE_CI_STATUSES);
const FAILING_JOB_CONCLUSIONS = new Set<string>([
  "failure",
  "timed_out",
  "startup_failure",
  "action_required",
]);

export function isFailingJobConclusion(conclusion: string | null | undefined): boolean {
  return typeof conclusion === "string" && FAILING_JOB_CONCLUSIONS.has(conclusion);
}

export function jobMatchesSkipSpec(
  jobName: string,
  jobRole: string,
  skipSpecs: readonly string[]
): boolean {
  const nameLower = jobName.trim().toLowerCase();
  const roleLower = jobRole.trim().toLowerCase();
  for (const rawSpec of skipSpecs) {
    const spec = rawSpec.trim().toLowerCase();
    if (spec.length === 0) continue;
    if (spec === "*" || spec === nameLower) return true;
    if (roleLower.length > 0 && spec === roleLower) return true;
    if (spec.endsWith("*") && spec.length > 1 && nameLower.startsWith(spec.slice(0, -1))) {
      return true;
    }
    if (spec === "free-suite" && /^free-suite\b/i.test(jobName)) return true;
  }
  return false;
}

export function findRequiredChecksTargetedBySkipSpecs(
  skipSpecs: readonly string[],
  requiredStatusChecks: readonly string[],
  records: readonly ReplayRunRecord[]
): string[] {
  const nonWildcardSpecs = skipSpecs.filter((s) => s.trim() !== "*" && s.trim().length > 0);
  if (nonWildcardSpecs.length === 0 || requiredStatusChecks.length === 0) return [];

  const reqCheckRoles = new Map<string, Set<string>>();
  for (const ctx of requiredStatusChecks) {
    const lower = ctx.trim().toLowerCase();
    if (!reqCheckRoles.has(lower)) {
      reqCheckRoles.set(lower, new Set());
    }
  }

  for (const r of records) {
    if (!isPlainObject(r) || !Array.isArray(r.jobs)) continue;
    for (const j of r.jobs) {
      if (!isPlainObject(j) || typeof j.name !== "string" || typeof j.role !== "string") continue;
      if (j.role === "aggregate") continue;
      const roleSet = reqCheckRoles.get(j.name.trim().toLowerCase());
      if (roleSet && j.role.trim().length > 0) {
        roleSet.add(j.role.trim());
      }
    }
  }

  const targeted: string[] = [];
  for (const ctx of requiredStatusChecks) {
    const roles = reqCheckRoles.get(ctx.trim().toLowerCase());
    let matched = jobMatchesSkipSpec(ctx, "", nonWildcardSpecs);
    if (!matched && roles && roles.size > 0) {
      for (const role of roles) {
        if (jobMatchesSkipSpec(ctx, role, nonWildcardSpecs)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) {
      targeted.push(ctx);
    }
  }
  return targeted;
}

export function normalizeCheckName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function resolvePrimaryRequiredCheck(
  provenance: FrozenReplayDataset["provenance"] | undefined,
  expectedReqChecks: readonly string[]
): { ok: true; check: string } | { ok: false; reason: string } {
  if (!provenance || !Array.isArray(expectedReqChecks) || expectedReqChecks.length === 0) {
    return {
      ok: false,
      reason: "provenance.required_status_checks must contain at least one required status check.",
    };
  }
  const explicit = provenance.primary_required_check;
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== "string" || explicit.trim().length === 0) {
      return {
        ok: false,
        reason: "provenance.primary_required_check must be a non-empty string when provided.",
      };
    }
    const target = explicit.trim().toLowerCase();
    const matches = expectedReqChecks.filter((ctx) => ctx.toLowerCase() === target);
    if (matches.length === 1) {
      return { ok: true, check: matches[0]! };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        reason: `provenance.primary_required_check "${explicit}" matches multiple entries in provenance.required_status_checks.`,
      };
    }
    return {
      ok: false,
      reason: `provenance.primary_required_check "${explicit}" does not match any entry in provenance.required_status_checks.`,
    };
  }
  if (typeof provenance.primary_workflow === "string" && provenance.primary_workflow.trim().length > 0) {
    const wfNorm = normalizeCheckName(provenance.primary_workflow);
    if (wfNorm.length > 0) {
      const matches = expectedReqChecks.filter((ctx) => normalizeCheckName(ctx) === wfNorm);
      if (matches.length === 1) {
        return { ok: true, check: matches[0]! };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          reason: `provenance.primary_workflow "${provenance.primary_workflow}" matches multiple required_status_checks; set provenance.primary_required_check explicitly.`,
        };
      }
    }
  }
  return {
    ok: false,
    reason: `provenance.primary_workflow "${String(provenance.primary_workflow)}" does not uniquely match any entry in provenance.required_status_checks; set provenance.primary_required_check explicitly.`,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isNullableNonNegativeFinite(v: unknown): boolean {
  return v === null || isNonNegativeFinite(v);
}

function isUnitFraction(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function canonicalize(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) {
    throw new TypeError("Cannot canonicalize circular structure.");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item, seen));
    }
    const out = Object.create(null) as Record<string, unknown>;
    const src = value as Record<string, unknown>;
    for (const key of Object.keys(src).sort()) {
      const v = src[key];
      if (v !== undefined) {
        Object.defineProperty(out, key, {
          value: canonicalize(v, seen),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeDatasetDigest(dataset: FrozenReplayDataset): string {
  return sha256Hex(canonicalJson(dataset));
}

function validateRecord(rawRec: unknown, index: number, issues: FailClosedIssue[]): void {
  if (!isPlainObject(rawRec)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record at index ${index} must be a non-null plain object.`,
    });
    return;
  }
  const rec = rawRec as unknown as ReplayRunRecord;
  const id = typeof rec.record_id === "string" && rec.record_id.length > 0 ? rec.record_id : `(record#${index})`;
  if (typeof rec.record_id !== "string" || rec.record_id.length === 0) {
    issues.push({ code: "INVALID_DATASET", message: `Record at index ${index} is missing a non-empty record_id.` });
  }
  if (!STRATUM_SET.has(rec.stratum)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported stratum ${String(rec.stratum)}.`,
      record_ids: [id],
    });
  }
  if (!PATH_SET.has(rec.execution_path)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported execution_path ${String(rec.execution_path)}.`,
      record_ids: [id],
    });
  }
  if (typeof rec.is_ordinary_code_pr !== "boolean") {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} is_ordinary_code_pr must be a boolean.`,
      record_ids: [id],
    });
  }

  // Structural guards on nested objects and arrays before dereferencing.
  const hasGt = isPlainObject(rec.ground_truth);
  const hasTiming = isPlainObject(rec.timing);
  const hasJobs = Array.isArray(rec.jobs);
  const hasReqChecks = Array.isArray(rec.required_checks);

  if (!hasGt) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} is missing a valid ground_truth object.`,
      record_ids: [id],
    });
  }
  if (!hasTiming) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} is missing a valid timing object.`,
      record_ids: [id],
    });
  }
  if (!hasJobs) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} is missing a jobs array.`,
      record_ids: [id],
    });
  }
  if (!hasReqChecks) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} is missing a required_checks array.`,
      record_ids: [id],
    });
  }
  if (!hasGt || !hasTiming || !hasJobs || !hasReqChecks) {
    return;
  }

  const gt = rec.ground_truth;
  if (!OUTCOME_SET.has(gt.outcome)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported ground_truth.outcome ${String(gt.outcome)}.`,
      record_ids: [id],
    });
  }
  if (!PRE_MERGE_SET.has(gt.pre_merge_ci_status)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported pre_merge_ci_status ${String(gt.pre_merge_ci_status)}.`,
      record_ids: [id],
    });
  }
  const gtBooleans: [string, unknown][] = [
    ["is_real_failure", gt.is_real_failure],
    ["is_isolation_sentinel", gt.is_isolation_sentinel],
    ["same_sha_later_passed", gt.same_sha_later_passed],
    ["subsequent_fix_changed_code", gt.subsequent_fix_changed_code],
  ];
  for (const [field, val] of gtBooleans) {
    if (typeof val !== "boolean") {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} ground_truth.${field} must be a boolean.`,
        record_ids: [id],
      });
    }
  }
  if (!isStringArray(gt.failed_jobs) || gt.failed_jobs.some((s) => s.trim().length === 0)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} ground_truth.failed_jobs must be an array of non-empty strings.`,
      record_ids: [id],
    });
  }

  // Enforce strict flake-vs-real separation and stratum/outcome consistency on ground truth.
  const isFlakeOutcome = gt.outcome === "rerun_pass_flake" || gt.outcome === "infra_flake";
  if ((gt.same_sha_later_passed === true || isFlakeOutcome || rec.stratum === "flake") && gt.is_real_failure === true) {
    issues.push({
      code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
      message: `Record ${id} marks a rerun-pass or infra flake as is_real_failure=true.`,
      record_ids: [id],
    });
  }
  if (rec.stratum === "held_out_real_failure") {
    if (gt.is_real_failure !== true) {
      issues.push({
        code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
        message: `Held-out real failure record ${id} must set is_real_failure=true.`,
        record_ids: [id],
      });
    }
    if (gt.outcome !== "real_failure") {
      issues.push({
        code: isFlakeOutcome ? "FLAKE_CONFLATED_WITH_REAL_FAILURE" : "INVALID_DATASET",
        message: `Held-out real failure record ${id} must have ground_truth.outcome="real_failure"; received ${String(gt.outcome)}.`,
        record_ids: [id],
      });
    }
    if (gt.same_sha_later_passed === true) {
      issues.push({
        code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
        message: `Held-out real failure record ${id} passed at identical head_sha and belongs in flake stratum.`,
        record_ids: [id],
      });
    }
    if (gt.pre_merge_ci_status === "missed") {
      issues.push({
        code: "INVALID_DATASET",
        message: `Held-out real failure record ${id} cannot have pre_merge_ci_status="missed"; pre-merge misses belong in revert_or_post_merge_regression.`,
        record_ids: [id],
      });
    }
  }
  if (rec.stratum === "clean_control") {
    if (gt.is_real_failure === true || gt.outcome !== "clean_pass") {
      issues.push({
        code: "INVALID_DATASET",
        message: `Clean control record ${id} must set outcome="clean_pass" and is_real_failure=false.`,
        record_ids: [id],
      });
    }
  }
  if (rec.stratum === "flake" && !isFlakeOutcome) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Flake stratum record ${id} must have outcome "rerun_pass_flake" or "infra_flake"; received ${String(gt.outcome)}.`,
      record_ids: [id],
    });
  }
  if (rec.stratum === "revert_or_post_merge_regression") {
    if (gt.outcome === "clean_pass") {
      issues.push({
        code: "INVALID_DATASET",
        message: `Post-merge regression record ${id} cannot have outcome="clean_pass".`,
        record_ids: [id],
      });
    }
    if ((gt.outcome === "post_merge_regression" || gt.outcome === "real_failure") && gt.is_real_failure !== true) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Post-merge regression record ${id} with outcome="${gt.outcome}" must set is_real_failure=true.`,
        record_ids: [id],
      });
    }
  }
  if (gt.outcome === "clean_pass" && gt.is_real_failure === true) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} with outcome="clean_pass" cannot set is_real_failure=true.`,
      record_ids: [id],
    });
  }

  // Isolation sentinels must always be real failures with explicit sentinel_id and job attribution.
  if (gt.is_isolation_sentinel === true) {
    if (gt.is_real_failure !== true || typeof gt.sentinel_id !== "string" || gt.sentinel_id.trim().length === 0) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Isolation sentinel record ${id} must set is_real_failure=true and a non-empty sentinel_id.`,
        record_ids: [id],
      });
    }
    const hasSentinelAttribution =
      rec.jobs.some((j) => isPlainObject(j) && j.is_sentinel_job === true) ||
      rec.jobs.some(
        (j) =>
          isPlainObject(j) &&
          j.role !== "aggregate" &&
          isFailingJobConclusion(typeof j.conclusion === "string" ? j.conclusion : null)
      ) ||
      (isStringArray(gt.failed_jobs) && gt.failed_jobs.some((s) => s.trim().length > 0));
    if (!hasSentinelAttribution) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Isolation sentinel record ${id} must attribute at least one sentinel job or failed job.`,
        record_ids: [id],
      });
    }
  }

  // Timing invariants: validate every consumed numeric, nullable, and array field.
  const t = rec.timing;
  const requiredNonNeg: [string, unknown][] = [
    ["queued_seconds", t.queued_seconds],
    ["critical_path_run_seconds", t.critical_path_run_seconds],
    ["critical_path_wall_seconds", t.critical_path_wall_seconds],
    ["workflow_wall_seconds", t.workflow_wall_seconds],
    ["runner_minutes_total", t.runner_minutes_total],
    ["equivalent_list_cost_usd", t.equivalent_list_cost_usd],
  ];
  for (const [field, val] of requiredNonNeg) {
    if (!isNonNegativeFinite(val)) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} has invalid timing.${field}: ${String(val)}.`,
        record_ids: [id],
      });
    }
  }

  const nullableNonNeg: [string, unknown][] = [
    ["setup_seconds_p50", t.setup_seconds_p50],
    ["setup_seconds_max", t.setup_seconds_max],
    ["shard_max_seconds", t.shard_max_seconds],
    ["shard_p50_seconds", t.shard_p50_seconds],
    ["aggregation_wait_seconds", t.aggregation_wait_seconds],
    ["aggregation_run_seconds", t.aggregation_run_seconds],
    ["revision_to_merge_eligible_seconds", t.revision_to_merge_eligible_seconds],
    ["first_actionable_failure_seconds", t.first_actionable_failure_seconds],
  ];
  for (const [field, val] of nullableNonNeg) {
    if (!isNullableNonNegativeFinite(val)) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} has invalid timing.${field}: ${String(val)}.`,
        record_ids: [id],
      });
    }
  }

  if (!Number.isInteger(t.shard_count) || t.shard_count < 0) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has invalid timing.shard_count: ${String(t.shard_count)}.`,
      record_ids: [id],
    });
  }
  if (t.shard_imbalance_ratio !== null && (typeof t.shard_imbalance_ratio !== "number" || !Number.isFinite(t.shard_imbalance_ratio) || t.shard_imbalance_ratio < 1)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has invalid timing.shard_imbalance_ratio: ${String(t.shard_imbalance_ratio)} (must be null or >= 1).`,
      record_ids: [id],
    });
  }
  if (!Array.isArray(t.shard_wall_seconds) || !t.shard_wall_seconds.every(isNonNegativeFinite)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} timing.shard_wall_seconds must be an array of non-negative finite numbers.`,
      record_ids: [id],
    });
  }
  if (!Array.isArray(t.shard_test_seconds) || !t.shard_test_seconds.every(isNonNegativeFinite)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} timing.shard_test_seconds must be an array of non-negative finite numbers.`,
      record_ids: [id],
    });
  }
  if (
    !isPlainObject(t.runner_minutes_by_os) ||
    !isNonNegativeFinite(t.runner_minutes_by_os.linux) ||
    !isNonNegativeFinite(t.runner_minutes_by_os.macos) ||
    !isNonNegativeFinite(t.runner_minutes_by_os.windows)
  ) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} timing.runner_minutes_by_os must have non-negative finite linux/macos/windows numbers.`,
      record_ids: [id],
    });
  }

  if (
    isNonNegativeFinite(t.queued_seconds) &&
    isNonNegativeFinite(t.critical_path_run_seconds) &&
    isNonNegativeFinite(t.critical_path_wall_seconds)
  ) {
    const sum = t.queued_seconds + t.critical_path_run_seconds;
    if (Math.abs(sum - t.critical_path_wall_seconds) > 0.25) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} critical_path_wall_seconds (${t.critical_path_wall_seconds}) does not equal queued_seconds + critical_path_run_seconds (${sum}).`,
        record_ids: [id],
      });
    }
  }
  if (!isUnitFraction(t.required_check_coverage_ratio)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} required_check_coverage_ratio must be in [0, 1].`,
      record_ids: [id],
    });
  }

  for (let jIdx = 0; jIdx < rec.jobs.length; jIdx++) {
    const job = rec.jobs[jIdx] as unknown;
    if (
      !isPlainObject(job) ||
      typeof job.name !== "string" ||
      job.name.length === 0 ||
      typeof job.role !== "string" ||
      typeof job.is_sentinel_job !== "boolean" ||
      !isNullableNonNegativeFinite(job.queued_s) ||
      !isNullableNonNegativeFinite(job.setup_s) ||
      !isNullableNonNegativeFinite(job.test_run_s) ||
      !isNullableNonNegativeFinite(job.duration_s)
    ) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} has malformed jobs[${jIdx}] entry.`,
        record_ids: [id],
      });
    }
  }

  for (let cIdx = 0; cIdx < rec.required_checks.length; cIdx++) {
    const rc = rec.required_checks[cIdx] as unknown;
    if (
      !isPlainObject(rc) ||
      typeof rc.context !== "string" ||
      rc.context.length === 0 ||
      !isNullableNonNegativeFinite(rc.wall_seconds) ||
      !isNullableNonNegativeFinite(rc.queued_seconds)
    ) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Record ${id} has malformed required_checks[${cIdx}] entry.`,
        record_ids: [id],
      });
    }
  }
}

export function validateReplayDataset(dataset: FrozenReplayDataset): ValidationResult {
  const issues: FailClosedIssue[] = [];
  if (!isPlainObject(dataset)) {
    return {
      ok: false,
      issues: [{ code: "INVALID_DATASET", message: "Dataset must be a non-null plain object." }],
    };
  }
  if (dataset.schema_version !== FASTCI_SCHEMA_VERSION) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Unsupported schema_version ${String(dataset.schema_version)}; expected ${FASTCI_SCHEMA_VERSION}.`,
    });
  }
  if (!dataset.dataset_id || typeof dataset.dataset_id !== "string") {
    issues.push({ code: "INVALID_DATASET", message: "dataset_id must be a non-empty string." });
  }
  if (typeof dataset.repo !== "string" || !REPO_PATTERN.test(dataset.repo)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `repo must match owner/name; received ${String(dataset.repo)}.`,
    });
  }
  if (
    !isPlainObject(dataset.provenance) ||
    !isStringArray(dataset.provenance.required_status_checks) ||
    dataset.provenance.required_status_checks.length === 0 ||
    dataset.provenance.required_status_checks.some((s) => s.trim().length === 0)
  ) {
    issues.push({
      code: "INVALID_DATASET",
      message: "provenance.required_status_checks must contain at least one non-empty required status check string.",
    });
  } else {
    const primaryRes = resolvePrimaryRequiredCheck(
      dataset.provenance,
      dataset.provenance.required_status_checks
    );
    if (!primaryRes.ok) {
      issues.push({
        code: "INVALID_DATASET",
        message: primaryRes.reason,
      });
    }
  }
  if (
    !isPlainObject(dataset.cost_model) ||
    !isNonNegativeFinite(dataset.cost_model.linux_per_min_usd) ||
    !isNonNegativeFinite(dataset.cost_model.macos_per_min_usd) ||
    !isNonNegativeFinite(dataset.cost_model.windows_per_min_usd) ||
    !isNonNegativeFinite(dataset.cost_model.public_repo_billable_usd)
  ) {
    issues.push({
      code: "INVALID_DATASET",
      message: "cost_model rates must be non-negative finite numbers.",
    });
  }
  if (!Array.isArray(dataset.records) || dataset.records.length === 0) {
    issues.push({
      code: "INVALID_DATASET",
      message: "Dataset records must be a non-empty array.",
    });
    return { ok: false, issues };
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < dataset.records.length; i++) {
    const rec = dataset.records[i] as unknown;
    if (isPlainObject(rec) && typeof rec.record_id === "string" && rec.record_id.length > 0) {
      if (seenIds.has(rec.record_id)) {
        issues.push({
          code: "INVALID_DATASET",
          message: `Duplicate record_id ${rec.record_id}.`,
          record_ids: [rec.record_id],
        });
      }
      seenIds.add(rec.record_id);
    }
    validateRecord(rec, i, issues);
  }

  return { ok: issues.length === 0, issues };
}

export function validateReplayTargets(targets: ReplayTargets): ValidationResult {
  const issues: FailClosedIssue[] = [];
  if (!isPlainObject(targets)) {
    return {
      ok: false,
      issues: [{ code: "INVALID_POLICY", message: "Replay targets must be a non-null plain object." }],
    };
  }
  const nonNegFields: [string, unknown][] = [
    ["first_actionable_failure_target_s", targets.first_actionable_failure_target_s],
    ["fast_feedback_target_s", targets.fast_feedback_target_s],
    ["ordinary_merge_ready_p50_target_s", targets.ordinary_merge_ready_p50_target_s],
    ["ordinary_merge_ready_p95_target_s", targets.ordinary_merge_ready_p95_target_s],
  ];
  for (const [name, val] of nonNegFields) {
    if (!isNonNegativeFinite(val)) {
      issues.push({ code: "INVALID_POLICY", message: `targets.${name} must be a non-negative finite number.` });
    }
  }
  if (targets.missed_real_failures_max !== 0) {
    issues.push({ code: "INVALID_POLICY", message: "targets.missed_real_failures_max must be 0 to preserve the zero-missed-real-failures gate." });
  }
  if (targets.bypassed_isolation_sentinels_max !== 0) {
    issues.push({ code: "INVALID_POLICY", message: "targets.bypassed_isolation_sentinels_max must be 0 to preserve the zero-bypassed-isolation-sentinels gate." });
  }
  return { ok: issues.length === 0, issues };
}

export function validateCandidatePolicy(
  policy: OptimizationCandidatePolicy,
  dataset: FrozenReplayDataset
): ValidationResult {
  const issues: FailClosedIssue[] = [];
  if (!isPlainObject(policy)) {
    return {
      ok: false,
      issues: [{ code: "INVALID_POLICY", message: "Policy must be a non-null plain object." }],
    };
  }
  if (!isPlainObject(dataset)) {
    return {
      ok: false,
      issues: [{ code: "INVALID_DATASET", message: "Dataset must be a non-null plain object." }],
    };
  }
  if (!policy.policy_id || typeof policy.policy_id !== "string") {
    issues.push({ code: "INVALID_POLICY", message: "policy_id must be a non-empty string." });
  }

  // Fail closed if measurement mode counts single green badge time instead of end-to-end merge-ready time.
  if (policy.measurement_mode !== "revision_to_merge_eligible") {
    issues.push({
      code: "MEASUREMENT_BADGE_ONLY_INVALID",
      message: `measurement_mode must be "revision_to_merge_eligible"; received ${String(policy.measurement_mode)}.`,
    });
  }

  // Fail closed if policy conflates flakes with real failures.
  if (policy.treat_flakes_as_real_failures !== undefined && typeof policy.treat_flakes_as_real_failures !== "boolean") {
    issues.push({
      code: "INVALID_POLICY",
      message: "policy.treat_flakes_as_real_failures must be a boolean when provided.",
    });
  } else if (policy.treat_flakes_as_real_failures === true) {
    issues.push({
      code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
      message: "Policy sets treat_flakes_as_real_failures=true; rerun-pass and infra flakes must stay separated from deterministic real failures.",
    });
  }

  // Fail closed if any required status check from the dataset is dropped.
  if (!isStringArray(policy.required_checks_enforced)) {
    issues.push({
      code: "INVALID_POLICY",
      message: "required_checks_enforced must be an array of status check strings.",
    });
  }
  const enforcedSet = new Set(isStringArray(policy.required_checks_enforced) ? policy.required_checks_enforced : []);
  const reqStatusChecks =
    isPlainObject(dataset.provenance) && isStringArray(dataset.provenance.required_status_checks)
      ? dataset.provenance.required_status_checks
      : [];
  const dropped = reqStatusChecks.filter((ctx) => !enforcedSet.has(ctx));
  if (dropped.length > 0) {
    issues.push({
      code: "REQUIRED_CHECK_DROPPED",
      message: `Policy drops required status check(s): ${dropped.join(", ")}.`,
    });
  }

  // Fail closed if isolation sentinels are disabled globally or individually.
  const safeRecords = Array.isArray(dataset.records)
    ? dataset.records.filter(
        (r): r is ReplayRunRecord => isPlainObject(r) && isPlainObject((r as unknown as Record<string, unknown>).ground_truth)
      )
    : [];
  const aggregateJobNames = new Set<string>();
  for (const r of safeRecords) {
    if (Array.isArray(r.jobs)) {
      for (const j of r.jobs) {
        if (isPlainObject(j) && j.role === "aggregate" && typeof j.name === "string" && j.name.length > 0) {
          aggregateJobNames.add(j.name);
        }
      }
    }
  }
  const checkSkipSpecsForAggregateOrRequired = (specs: readonly string[], fieldLabel: string): void => {
    for (const rawSpec of specs) {
      const spec = rawSpec.trim();
      if (spec.toLowerCase() === "aggregate") {
        issues.push({
          code: "INVALID_POLICY",
          message: `${fieldLabel} cannot target "aggregate" summary jobs.`,
        });
      } else if (spec !== "*") {
        const targetedRequired = findRequiredChecksTargetedBySkipSpecs([spec], reqStatusChecks, safeRecords);
        if (targetedRequired.length > 0) {
          issues.push({
            code: "REQUIRED_CHECK_DROPPED",
            message: `${fieldLabel} cannot skip required status check(s) (${targetedRequired.join(", ")}) via "${spec}".`,
          });
        } else if ([...aggregateJobNames].some((a) => jobMatchesSkipSpec(a, "", [spec]))) {
          issues.push({
            code: "INVALID_POLICY",
            message: `${fieldLabel} cannot target aggregate summary job "${spec}".`,
          });
        }
      }
    }
  };
  if (typeof policy.enforce_isolation_sentinels !== "boolean") {
    issues.push({
      code: "INVALID_POLICY",
      message: "policy.enforce_isolation_sentinels must be a boolean.",
    });
  } else if (policy.enforce_isolation_sentinels === false) {
    const sentinelRecords = safeRecords
      .filter((r) => r.ground_truth.is_isolation_sentinel)
      .map((r) => r.record_id);
    issues.push({
      code: "ISOLATION_SENTINEL_BYPASSED",
      message: "Policy disables enforce_isolation_sentinels; all isolation sentinels must remain enforced.",
      record_ids: sentinelRecords.length > 0 ? sentinelRecords : undefined,
    });
  }
  const disabledSentinels = new Set(isStringArray(policy.disabled_sentinel_ids) ? policy.disabled_sentinel_ids : []);
  if (policy.disabled_sentinel_ids !== undefined && !isStringArray(policy.disabled_sentinel_ids)) {
    issues.push({ code: "INVALID_POLICY", message: "disabled_sentinel_ids must be an array of strings." });
  }
  if (disabledSentinels.size > 0) {
    const affected = safeRecords
      .filter((r) => r.ground_truth.is_isolation_sentinel && r.ground_truth.sentinel_id && disabledSentinels.has(r.ground_truth.sentinel_id))
      .map((r) => r.record_id);
    issues.push({
      code: "ISOLATION_SENTINEL_BYPASSED",
      message: `Policy disables isolation sentinel(s): ${[...disabledSentinels].sort().join(", ")}.`,
      record_ids: affected.length > 0 ? affected : undefined,
    });
  }

  // Validate Track 1 fast lane parameters.
  if (policy.fast_lane !== undefined) {
    if (!isPlainObject(policy.fast_lane)) {
      issues.push({ code: "INVALID_POLICY", message: "fast_lane must be a plain object." });
    } else if (typeof policy.fast_lane.enabled !== "boolean") {
      issues.push({ code: "INVALID_POLICY", message: "fast_lane.enabled must be a boolean." });
    } else if (policy.fast_lane.enabled) {
      const fl = policy.fast_lane;
      if (!isNonNegativeFinite(fl.fast_lane_wall_seconds)) {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.fast_lane_wall_seconds must be non-negative and finite." });
      }
      if (!isNonNegativeFinite(fl.fast_lane_runner_minutes)) {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.fast_lane_runner_minutes must be non-negative and finite." });
      }
      if (fl.fail_fast_cancels_remaining_shards !== undefined && typeof fl.fail_fast_cancels_remaining_shards !== "boolean") {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.fail_fast_cancels_remaining_shards must be a boolean when provided." });
      }
      if (!isStringArray(fl.intercepted_categories)) {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.intercepted_categories must be an array of strings." });
      }
      if (fl.intercepted_job_roles !== undefined) {
        if (!isStringArray(fl.intercepted_job_roles)) {
          issues.push({ code: "INVALID_POLICY", message: "fast_lane.intercepted_job_roles must be an array of strings." });
        } else if (fl.intercepted_job_roles.includes("aggregate")) {
          issues.push({
            code: "INVALID_POLICY",
            message: 'fast_lane.intercepted_job_roles cannot include "aggregate"; aggregate summary jobs fail on every upstream failure and cannot stand in for real test interception.',
          });
        }
      }
      if (fl.skips_full_suite_jobs !== undefined) {
        if (!isStringArray(fl.skips_full_suite_jobs) || fl.skips_full_suite_jobs.some((s) => s.trim().length === 0)) {
          issues.push({ code: "INVALID_POLICY", message: "fast_lane.skips_full_suite_jobs must be an array of non-empty strings." });
        } else {
          checkSkipSpecsForAggregateOrRequired(fl.skips_full_suite_jobs, "fast_lane.skips_full_suite_jobs");
        }
      }
      if (fl.catch_record_ids !== undefined && !isStringArray(fl.catch_record_ids)) {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.catch_record_ids must be an array of strings." });
      }
      if (fl.miss_record_ids !== undefined && !isStringArray(fl.miss_record_ids)) {
        issues.push({ code: "INVALID_POLICY", message: "fast_lane.miss_record_ids must be an array of strings." });
      }
    }
  }

  // Validate Track 2 sharding parameters.
  if (policy.sharding !== undefined) {
    if (!isPlainObject(policy.sharding)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding must be a plain object." });
    } else if (typeof policy.sharding.enabled !== "boolean") {
      issues.push({ code: "INVALID_POLICY", message: "sharding.enabled must be a boolean." });
    } else if (policy.sharding.enabled) {
      const sh = policy.sharding;
      if (sh.target_shard_count !== undefined && (!Number.isInteger(sh.target_shard_count) || sh.target_shard_count < 1)) {
        issues.push({ code: "INVALID_POLICY", message: "sharding.target_shard_count must be a positive integer." });
      }
      if (sh.target_imbalance_ratio !== undefined && (typeof sh.target_imbalance_ratio !== "number" || !Number.isFinite(sh.target_imbalance_ratio) || sh.target_imbalance_ratio < 1)) {
        issues.push({ code: "INVALID_POLICY", message: "sharding.target_imbalance_ratio must be >= 1.0." });
      }
      if (sh.setup_reduction_fraction !== undefined && !isUnitFraction(sh.setup_reduction_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "sharding.setup_reduction_fraction must be in [0, 1]." });
      }
      if (sh.aggregation_wait_cap_seconds !== undefined && !isNonNegativeFinite(sh.aggregation_wait_cap_seconds)) {
        issues.push({ code: "INVALID_POLICY", message: "sharding.aggregation_wait_cap_seconds must be non-negative and finite." });
      }
      if (sh.queue_scale_with_runner_minutes !== undefined && typeof sh.queue_scale_with_runner_minutes !== "boolean") {
        issues.push({ code: "INVALID_POLICY", message: "sharding.queue_scale_with_runner_minutes must be a boolean when provided." });
      }
      if (sh.queue_reduction_fraction !== undefined && !isUnitFraction(sh.queue_reduction_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "sharding.queue_reduction_fraction must be in [0, 1]." });
      }
    }
  }

  // Validate Track 3 deterministic artifact cache: MUST key all 4 dimensions and fail closed on uncertainty.
  if (policy.artifact_cache !== undefined) {
    if (!isPlainObject(policy.artifact_cache)) {
      issues.push({ code: "INVALID_POLICY", message: "artifact_cache must be a plain object." });
    } else if (typeof policy.artifact_cache.enabled !== "boolean") {
      issues.push({ code: "INVALID_POLICY", message: "artifact_cache.enabled must be a boolean." });
    } else if (policy.artifact_cache.enabled) {
      const cache = policy.artifact_cache;
      const kc = isPlainObject(cache.key_components) ? cache.key_components : null;
      const missingKeys = REQUIRED_CACHE_KEY_FIELDS.filter((field) => !kc || kc[field] !== true);
      if (missingKeys.length > 0) {
        issues.push({
          code: "CACHE_KEY_INCOMPLETE",
          message: `Artifact cache key omits required dimension(s): ${missingKeys.join(", ")}. Complete cache keys require inputs_digest, base_commit_or_tree, toolchain_version, and env_fingerprint.`,
        });
      }
      if (cache.fail_closed_on_uncertainty !== true) {
        issues.push({
          code: "CACHE_FAIL_OPEN",
          message: "Artifact cache must set fail_closed_on_uncertainty=true; fail-open caching is rejected.",
        });
      }
      if (cache.bypass_isolation_sentinels_on_hit !== undefined && typeof cache.bypass_isolation_sentinels_on_hit !== "boolean") {
        issues.push({ code: "INVALID_POLICY", message: "artifact_cache.bypass_isolation_sentinels_on_hit must be a boolean when provided." });
      } else if (cache.bypass_isolation_sentinels_on_hit === true) {
        const sentinelRecords = safeRecords
          .filter((r) => r.ground_truth.is_isolation_sentinel)
          .map((r) => r.record_id);
        issues.push({
          code: "ISOLATION_SENTINEL_BYPASSED",
          message: "Artifact cache cannot set bypass_isolation_sentinels_on_hit=true.",
          record_ids: sentinelRecords.length > 0 ? sentinelRecords : undefined,
        });
      }
      if (cache.hit_rate_on_clean_controls !== undefined && !isUnitFraction(cache.hit_rate_on_clean_controls)) {
        issues.push({ code: "INVALID_POLICY", message: "artifact_cache.hit_rate_on_clean_controls must be in [0, 1]." });
      }
      if (cache.setup_hit_savings_fraction !== undefined && !isUnitFraction(cache.setup_hit_savings_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "artifact_cache.setup_hit_savings_fraction must be in [0, 1]." });
      }
      if (cache.test_hit_savings_fraction !== undefined && !isUnitFraction(cache.test_hit_savings_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "artifact_cache.test_hit_savings_fraction must be in [0, 1]." });
      }
    }
  }

  // Validate Track 4 shadow tier parameters.
  if (policy.shadow_tier !== undefined) {
    if (!isPlainObject(policy.shadow_tier)) {
      issues.push({ code: "INVALID_POLICY", message: "shadow_tier must be a plain object." });
    } else if (typeof policy.shadow_tier.enabled !== "boolean") {
      issues.push({ code: "INVALID_POLICY", message: "shadow_tier.enabled must be a boolean." });
    } else if (policy.shadow_tier.enabled) {
      const st = policy.shadow_tier;
      if (typeof st.tier_name !== "string" || st.tier_name.length === 0) {
        issues.push({ code: "INVALID_POLICY", message: "shadow_tier.tier_name must be a non-empty string." });
      }
      if (st.mode !== "shadow_only" && st.mode !== "enforce") {
        issues.push({ code: "INVALID_POLICY", message: 'shadow_tier.mode must be "shadow_only" or "enforce".' });
      }
      if (st.default_action !== "run" && st.default_action !== "skip") {
        issues.push({ code: "INVALID_POLICY", message: 'shadow_tier.default_action must be "run" or "skip".' });
      }
      if (!isPlainObject(st.decisions)) {
        issues.push({ code: "INVALID_POLICY", message: "shadow_tier.decisions must be a plain object mapping record_id to decision." });
      } else {
        for (const [recId, dec] of Object.entries(st.decisions)) {
          if (!isPlainObject(dec) || (dec.action !== "run" && dec.action !== "skip")) {
            issues.push({
              code: "INVALID_POLICY",
              message: `shadow_tier.decisions[${recId}] must be a plain object with action "run" or "skip".`,
            });
          } else if (dec.skipped_jobs !== undefined) {
            if (!isStringArray(dec.skipped_jobs) || dec.skipped_jobs.some((s) => s.trim().length === 0)) {
              issues.push({
                code: "INVALID_POLICY",
                message: `shadow_tier.decisions[${recId}].skipped_jobs must be an array of non-empty strings.`,
              });
            } else {
              checkSkipSpecsForAggregateOrRequired(
                dec.skipped_jobs,
                `shadow_tier.decisions[${recId}].skipped_jobs`
              );
            }
          }
        }
      }
      if (st.skipped_job_wall_savings_fraction !== undefined && !isUnitFraction(st.skipped_job_wall_savings_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "shadow_tier.skipped_job_wall_savings_fraction must be in [0, 1]." });
      }
      if (st.skipped_job_runner_min_savings_fraction !== undefined && !isUnitFraction(st.skipped_job_runner_min_savings_fraction)) {
        issues.push({ code: "INVALID_POLICY", message: "shadow_tier.skipped_job_runner_min_savings_fraction must be in [0, 1]." });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}
