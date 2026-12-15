// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless empirical baseline and candidate CI replay comparator for fastci-replay.v1 datasets.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type Stratum = "held_out_real_failure" | "revert_or_post_merge_regression" | "clean_control" | "flake";
export type ExecutionPath = "full_suite" | "docs_only" | "tree_reuse" | "partial_failure";
export type ComparisonVerdict = "PASS" | "NO_SPEEDUP" | "REJECT_SAFETY" | "INVALID_CANDIDATE";
export interface Quantiles { p50: number | null; p95: number | null }
export interface LoadedDataset { dataset: ReplayDataset; sha256: string }

export interface DatasetTiming {
  queued_seconds: number;
  critical_path_run_seconds: number;
  critical_path_wall_seconds: number;
  workflow_wall_seconds: number;
  revision_to_merge_eligible_seconds: number | null;
  first_actionable_failure_seconds: number | null;
  runner_minutes_total: number;
  required_check_coverage_ratio: number;
}

export interface DatasetRecord {
  record_id: string;
  stratum: Stratum;
  created_at_utc: string;
  is_ordinary_code_pr: boolean;
  execution_path: ExecutionPath;
  ground_truth: { is_real_failure: boolean; is_isolation_sentinel: boolean };
  timing: DatasetTiming;
}

export interface ReplayDataset {
  schema_version: "fastci-replay.v1";
  dataset_id: string;
  repo: string;
  window: { start_utc: string; end_utc: string; days: number };
  frozen_at_utc: string;
  provenance: { required_status_checks: string[] };
  records: DatasetRecord[];
}

export interface CohortSummary {
  n: number;
  rev_to_merge_s: Quantiles;
  critical_path_wall_s: Quantiles;
  queued_s: Quantiles;
  active_run_s: Quantiles;
  runner_minutes: Quantiles;
  required_check_coverage_mean: number | null;
}

export interface FailureDetectionSummary extends CohortSummary {
  measured_failure_n: number;
  first_failure_s: Quantiles;
  pct_le_30s: number | null;
  pct_le_90s: number | null;
  isolation_sentinel_count: number;
}

export interface BaselineSummary {
  dataset_id: string;
  repo: string;
  total_records: number;
  required_status_checks: string[];
  clean_controls: CohortSummary;
  w4_controls: CohortSummary;
  real_failures: FailureDetectionSummary;
  flakes: CohortSummary;
  post_merge_regressions: FailureDetectionSummary;
}

export interface CandidateRecord {
  record_id: string;
  rev_to_merge_s: number | null;
  runner_minutes: number;
  required_checks_present: string[];
  detected_failure?: boolean;
  first_failure_s?: number | null;
  isolation_sentinel_intact?: boolean;
}

export interface ComparisonResult {
  verdict: ComparisonVerdict;
  delta_p50_s: number | null;
  delta_p95_s: number | null;
  delta_runner_minutes_p50: number | null;
  delta_runner_minutes_p95: number | null;
  delta_first_failure_p50_s: number | null;
  delta_first_failure_p95_s: number | null;
  evaluated_records: number;
  real_failures_checked: number;
  isolation_sentinels_checked: number;
  invalid_reasons: string[];
  safety_violations: string[];
}

const VALID_STRATA = new Set(["held_out_real_failure", "revert_or_post_merge_regression", "clean_control", "flake"]);
const VALID_PATHS = new Set(["full_suite", "docs_only", "tree_reuse", "partial_failure"]);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isCleanStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v === v.trim();
const isNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const normZero = (n: number): number => (n === 0 ? 0 : n);
const reqStr = (v: unknown, label: string): string => {
  if (!isCleanStr(v)) throw new Error(`Invalid string: ${label}`);
  return v;
};

function parseUtcMs(v: unknown, label: string): number {
  const s = reqStr(v, label);
  const ms = ISO_UTC_RE.test(s) ? Date.parse(s) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error(`Invalid UTC timestamp: ${label}`);
  const d = new Date(ms);
  const [yr, mo, dy] = s.slice(0, 10).split("-").map(Number);
  if (d.getUTCFullYear() !== yr || d.getUTCMonth() + 1 !== mo || d.getUTCDate() !== dy) throw new Error(`Invalid UTC calendar date: ${label}`);
  return ms;
}

function checkNum(obj: Record<string, unknown>, key: string, ctx: string, opts?: { nullable?: boolean; max?: number }): number | null {
  const v = obj[key];
  if (opts?.nullable && v === null) return null;
  if (!isNonNeg(v) || (opts?.max !== undefined && v > opts.max)) throw new Error(`Invalid timing ${ctx}.${key}`);
  return normZero(v);
}

export const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

export function quantile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error("Quantile p must be in [0, 1]");
  if (values.length === 0) return null;
  const sorted = new Array<number>(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Non-finite quantile input");
    sorted[i] = v;
  }
  sorted.sort((a, b) => a - b);
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const [t, diff] = [idx - lo, sorted[hi]! - sorted[lo]!];
  return normZero(Number.isFinite(diff) ? sorted[lo]! + t * diff : (1 - t) * sorted[lo]! + t * sorted[hi]!);
}

const quantilesOf = (vals: readonly number[]): Quantiles => ({ p50: quantile(vals, 0.5), p95: quantile(vals, 0.95) });
const deltaOf = (base: readonly number[], cand: readonly number[], p: number): number | null => {
  const b = quantile(base, p);
  const c = quantile(cand, p);
  return b === null || c === null ? null : normZero(c - b);
};

export function validateDataset(raw: unknown): ReplayDataset {
  if (!isRecord(raw) || raw.schema_version !== "fastci-replay.v1") throw new Error("Invalid fastci-replay.v1 dataset");
  const dataset_id = reqStr(raw.dataset_id, "dataset_id");
  const repo = reqStr(raw.repo, "repo");
  const frozen_at_utc = reqStr(raw.frozen_at_utc, "frozen_at_utc");
  const frozenMs = parseUtcMs(frozen_at_utc, "frozen_at_utc");
  if (!isRecord(raw.window)) throw new Error("Invalid window");
  const start_utc = reqStr(raw.window.start_utc, "window.start_utc");
  const end_utc = reqStr(raw.window.end_utc, "window.end_utc");
  const [startMs, endMs, days] = [parseUtcMs(start_utc, "window.start_utc"), parseUtcMs(end_utc, "window.end_utc"), raw.window.days];
  if (endMs < startMs || !Number.isSafeInteger(days) || (days as number) < 1) throw new Error("Invalid window bounds or days");
  if (!isRecord(raw.provenance) || !Array.isArray(raw.provenance.required_status_checks) || raw.provenance.required_status_checks.length === 0) throw new Error("provenance.required_status_checks must be a non-empty array");
  const checks: string[] = [];
  const seenChecks = new Set<string>();
  for (let i = 0; i < raw.provenance.required_status_checks.length; i++) {
    const chk = reqStr(raw.provenance.required_status_checks[i], `required_status_checks[${i}]`);
    if (seenChecks.has(chk)) throw new Error(`Duplicate required status check: ${chk}`);
    seenChecks.add(chk);
    checks.push(chk);
  }
  if (!Array.isArray(raw.records) || raw.records.length === 0) throw new Error("Dataset records must be non-empty");
  const records: DatasetRecord[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.records.length; i++) {
    const item = raw.records[i];
    if (!isRecord(item)) throw new Error(`Record[${i}] must be an object`);
    const record_id = reqStr(item.record_id, `records[${i}].record_id`);
    if (seenIds.has(record_id)) throw new Error(`Duplicate record_id: ${record_id}`);
    seenIds.add(record_id);
    if (typeof item.stratum !== "string" || !VALID_STRATA.has(item.stratum)) throw new Error(`Invalid stratum: ${record_id}`);
    const stratum = item.stratum as Stratum;
    const created_at_utc = reqStr(item.created_at_utc, `${record_id}.created_at_utc`);
    const createdMs = parseUtcMs(created_at_utc, `${record_id}.created_at_utc`);
    if (createdMs < startMs || createdMs > endMs || createdMs > frozenMs) throw new Error(`Record outside window or after freeze: ${record_id}`);
    if (typeof item.is_ordinary_code_pr !== "boolean") throw new Error(`Invalid is_ordinary_code_pr: ${record_id}`);
    if (typeof item.execution_path !== "string" || !VALID_PATHS.has(item.execution_path)) throw new Error(`Invalid execution_path: ${record_id}`);
    const gt = item.ground_truth;
    if (!isRecord(gt) || typeof gt.is_real_failure !== "boolean" || typeof gt.is_isolation_sentinel !== "boolean") throw new Error(`Invalid ground_truth: ${record_id}`);
    if (stratum === "held_out_real_failure" && !gt.is_real_failure) throw new Error(`Stratum mismatch: ${record_id}`);
    if ((stratum === "clean_control" || stratum === "flake") && gt.is_real_failure) throw new Error(`Stratum mismatch: ${record_id}`);
    if (gt.is_isolation_sentinel && !gt.is_real_failure) throw new Error(`Sentinel requires real failure: ${record_id}`);
    if (!isRecord(item.timing)) throw new Error(`Invalid timing: ${record_id}`);
    const t = item.timing;
    const rev = checkNum(t, "revision_to_merge_eligible_seconds", record_id, { nullable: true });
    if (stratum === "clean_control" && rev === null) throw new Error(`clean_control requires rev_to_merge: ${record_id}`);
    const cpRun = checkNum(t, "critical_path_run_seconds", record_id)!;
    const cpWall = checkNum(t, "critical_path_wall_seconds", record_id)!;
    const wfWall = checkNum(t, "workflow_wall_seconds", record_id)!;
    if (cpWall < cpRun || wfWall < cpWall) throw new Error(`Inconsistent timing: ${record_id}`);
    records.push({
      record_id, stratum, created_at_utc,
      is_ordinary_code_pr: item.is_ordinary_code_pr,
      execution_path: item.execution_path as ExecutionPath,
      ground_truth: { is_real_failure: gt.is_real_failure, is_isolation_sentinel: gt.is_isolation_sentinel },
      timing: {
        queued_seconds: checkNum(t, "queued_seconds", record_id)!,
        critical_path_run_seconds: cpRun, critical_path_wall_seconds: cpWall, workflow_wall_seconds: wfWall,
        revision_to_merge_eligible_seconds: rev,
        first_actionable_failure_seconds: checkNum(t, "first_actionable_failure_seconds", record_id, { nullable: true }),
        runner_minutes_total: checkNum(t, "runner_minutes_total", record_id)!,
        required_check_coverage_ratio: checkNum(t, "required_check_coverage_ratio", record_id, { max: 1 })!,
      },
    });
  }
  return { schema_version: "fastci-replay.v1", dataset_id, repo, window: { start_utc, end_utc, days: days as number }, frozen_at_utc, provenance: { required_status_checks: checks }, records };
}

export function loadDataset(filePath: string, expectedSha256: string): LoadedDataset {
  reqStr(filePath, "filePath");
  if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256)) throw new Error("expectedSha256 must be 64 hex chars");
  const bytes = readFileSync(filePath);
  const sha256 = sha256Hex(bytes);
  if (sha256 !== expectedSha256.toLowerCase()) throw new Error(`SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, got ${sha256}`);
  return { dataset: validateDataset(JSON.parse(bytes.toString("utf8")) as unknown), sha256 };
}

function summarizeCohort(records: readonly DatasetRecord[]): CohortSummary {
  const revVals = records.map((r) => r.timing.revision_to_merge_eligible_seconds).filter((v): v is number => v !== null);
  const covSum = records.reduce((acc, r) => acc + r.timing.required_check_coverage_ratio, 0);
  return {
    n: records.length,
    rev_to_merge_s: quantilesOf(revVals),
    critical_path_wall_s: quantilesOf(records.map((r) => r.timing.critical_path_wall_seconds)),
    queued_s: quantilesOf(records.map((r) => r.timing.queued_seconds)),
    active_run_s: quantilesOf(records.map((r) => r.timing.critical_path_run_seconds)),
    runner_minutes: quantilesOf(records.map((r) => r.timing.runner_minutes_total)),
    required_check_coverage_mean: records.length ? covSum / records.length : null,
  };
}

function summarizeFailures(records: readonly DatasetRecord[]): FailureDetectionSummary {
  const measured = records.map((r) => r.timing.first_actionable_failure_seconds).filter((v): v is number => v !== null);
  return {
    ...summarizeCohort(records),
    measured_failure_n: measured.length,
    first_failure_s: quantilesOf(measured),
    pct_le_30s: records.length ? (measured.filter((v) => v <= 30).length / records.length) * 100 : null,
    pct_le_90s: records.length ? (measured.filter((v) => v <= 90).length / records.length) * 100 : null,
    isolation_sentinel_count: records.filter((r) => r.ground_truth.is_isolation_sentinel).length,
  };
}

function splitCohorts(dataset: ReplayDataset) {
  const endMs = Date.parse(dataset.window.end_utc);
  const end = new Date(endMs);
  const w4CutoffMs = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - 9);
  const cleanOrd = dataset.records.filter((r) => r.stratum === "clean_control" && r.is_ordinary_code_pr && r.execution_path === "full_suite");
  return {
    cleanOrd,
    w4: cleanOrd.filter((r) => { const ms = Date.parse(r.created_at_utc); return ms >= w4CutoffMs && ms <= endMs; }),
    realFail: dataset.records.filter((r) => r.stratum === "held_out_real_failure"),
    flakes: dataset.records.filter((r) => r.stratum === "flake"),
    postMerge: dataset.records.filter((r) => r.stratum === "revert_or_post_merge_regression"),
  };
}

export function summarizeBaseline(dataset: ReplayDataset): BaselineSummary {
  const valid = validateDataset(dataset);
  const { cleanOrd, w4, realFail, flakes, postMerge } = splitCohorts(valid);
  return {
    dataset_id: valid.dataset_id, repo: valid.repo, total_records: valid.records.length,
    required_status_checks: [...valid.provenance.required_status_checks],
    clean_controls: summarizeCohort(cleanOrd), w4_controls: summarizeCohort(w4),
    real_failures: summarizeFailures(realFail), flakes: summarizeCohort(flakes),
    post_merge_regressions: summarizeFailures(postMerge),
  };
}

export function compareEmpiricalCandidate(dataset: ReplayDataset, candidateRecords: readonly CandidateRecord[]): ComparisonResult {
  const valid = validateDataset(dataset);
  const invalid: string[] = [];
  const safety: string[] = [];
  const baseById = new Map(valid.records.map((r) => [r.record_id, r]));
  const candById = new Map<string, Omit<CandidateRecord, "record_id" | "required_checks_present"> & { requiredChecks: Set<string> }>();
  const realTotal = valid.records.filter((r) => r.ground_truth.is_real_failure).length;
  const sentTotal = valid.records.filter((r) => r.ground_truth.is_isolation_sentinel).length;
  const finish = (verdict: ComparisonVerdict, d: Partial<ComparisonResult> = {}): ComparisonResult => {
    const checked = verdict !== "INVALID_CANDIDATE";
    return {
      verdict,
      delta_p50_s: d.delta_p50_s ?? null, delta_p95_s: d.delta_p95_s ?? null,
      delta_runner_minutes_p50: d.delta_runner_minutes_p50 ?? null, delta_runner_minutes_p95: d.delta_runner_minutes_p95 ?? null,
      delta_first_failure_p50_s: d.delta_first_failure_p50_s ?? null, delta_first_failure_p95_s: d.delta_first_failure_p95_s ?? null,
      evaluated_records: checked ? candById.size : 0,
      real_failures_checked: checked ? realTotal : 0,
      isolation_sentinels_checked: checked ? sentTotal : 0,
      invalid_reasons: invalid, safety_violations: safety,
    };
  };
  if (!Array.isArray(candidateRecords)) { invalid.push("candidate_records_not_array"); return finish("INVALID_CANDIDATE"); }
  for (let i = 0; i < candidateRecords.length; i++) {
    const raw = candidateRecords[i] as unknown;
    if (!isRecord(raw) || !isCleanStr(raw.record_id)) { invalid.push(`invalid_record_id:${i}`); continue; }
    const id = raw.record_id;
    const base = baseById.get(id);
    if (!base) { invalid.push(`unknown_record:${id}`); continue; }
    if (candById.has(id)) { invalid.push(`duplicate_record:${id}`); continue; }
    const det = raw.detected_failure;
    if (det !== undefined && typeof det !== "boolean") invalid.push(`invalid_detected_failure:${id}`);
    const rev = raw.rev_to_merge_s;
    const needRev = base.stratum === "clean_control" && det !== true;
    if (needRev ? !isNonNeg(rev) : rev !== null && !isNonNeg(rev)) invalid.push(`invalid_rev_to_merge:${id}`);
    const rm = raw.runner_minutes;
    if (!isNonNeg(rm)) invalid.push(`invalid_runner_minutes:${id}`);
    const reqSet = new Set<string>();
    if (!Array.isArray(raw.required_checks_present)) invalid.push(`invalid_required_checks_present:${id}`);
    else for (let j = 0; j < raw.required_checks_present.length; j++) {
      const chk = raw.required_checks_present[j];
      if (!isCleanStr(chk)) invalid.push(`invalid_required_check_entry:${id}:${j}`);
      else reqSet.add(chk);
    }
    const ff = raw.first_failure_s;
    if (ff !== undefined && ff !== null && !isNonNeg(ff)) invalid.push(`invalid_first_failure_s:${id}`);
    else if (base.ground_truth.is_real_failure && base.timing.first_actionable_failure_seconds !== null && det === true && (ff === undefined || ff === null)) {
      invalid.push(`missing_first_failure_s:${id}`);
    }
    const sent = raw.isolation_sentinel_intact;
    if (sent !== undefined && typeof sent !== "boolean") invalid.push(`invalid_isolation_sentinel_intact:${id}`);
    candById.set(id, {
      rev_to_merge_s: isNonNeg(rev) ? normZero(rev) : null,
      runner_minutes: isNonNeg(rm) ? normZero(rm) : 0,
      requiredChecks: reqSet,
      detected_failure: typeof det === "boolean" ? det : undefined,
      first_failure_s: isNonNeg(ff) ? normZero(ff) : ff === null ? null : undefined,
      isolation_sentinel_intact: typeof sent === "boolean" ? sent : undefined,
    });
  }
  for (const r of valid.records) {
    if (!candById.has(r.record_id)) invalid.push(`missing_record:${r.record_id}`);
  }
  if (invalid.length > 0) return finish("INVALID_CANDIDATE");

  for (const r of valid.records) {
    const c = candById.get(r.record_id)!;
    for (const req of valid.provenance.required_status_checks) {
      if (!c.requiredChecks.has(req)) safety.push(`omitted_required_check:${r.record_id}:${req}`);
    }
    if (r.ground_truth.is_real_failure && c.detected_failure !== true) safety.push(`missed_real_failure:${r.record_id}`);
    if (r.ground_truth.is_real_failure && c.rev_to_merge_s !== null) safety.push(`real_failure_merge_eligible:${r.record_id}`);
    if (r.stratum === "clean_control" && c.detected_failure === true) safety.push(`false_positive_clean_control:${r.record_id}`);
    if ((r.ground_truth.is_isolation_sentinel && c.isolation_sentinel_intact !== true) || c.isolation_sentinel_intact === false) safety.push(`isolation_sentinel_compromised:${r.record_id}`);
  }
  if (safety.length > 0) return finish("REJECT_SAFETY");

  const { cleanOrd } = splitCohorts(valid);
  const measuredFail = valid.records.filter((r) => r.ground_truth.is_real_failure && r.timing.first_actionable_failure_seconds !== null);
  const baseRev = cleanOrd.map((r) => r.timing.revision_to_merge_eligible_seconds!);
  const candRev = cleanOrd.map((r) => candById.get(r.record_id)!.rev_to_merge_s!);
  const baseRm = cleanOrd.map((r) => r.timing.runner_minutes_total);
  const candRm = cleanOrd.map((r) => candById.get(r.record_id)!.runner_minutes);
  const baseFf = measuredFail.map((r) => r.timing.first_actionable_failure_seconds!);
  const candFf = measuredFail.map((r) => candById.get(r.record_id)!.first_failure_s!);
  const [delta_p50_s, delta_p95_s] = [deltaOf(baseRev, candRev, 0.5), deltaOf(baseRev, candRev, 0.95)];
  const [delta_runner_minutes_p50, delta_runner_minutes_p95] = [deltaOf(baseRm, candRm, 0.5), deltaOf(baseRm, candRm, 0.95)];
  const [delta_first_failure_p50_s, delta_first_failure_p95_s] = [deltaOf(baseFf, candFf, 0.5), deltaOf(baseFf, candFf, 0.95)];
  const tracked = [delta_p50_s, delta_p95_s, delta_runner_minutes_p50, delta_runner_minutes_p95, delta_first_failure_p50_s, delta_first_failure_p95_s];
  const verdict: ComparisonVerdict = tracked.every((v) => v !== null && v <= 0) && tracked.some((v) => v !== null && v < 0) ? "PASS" : "NO_SPEEDUP";
  return finish(verdict, { delta_p50_s, delta_p95_s, delta_runner_minutes_p50, delta_runner_minutes_p95, delta_first_failure_p50_s, delta_first_failure_p95_s });
}
