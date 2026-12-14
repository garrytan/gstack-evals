// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for the empirical CI replay comparator.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  compareEmpiricalCandidate, loadDataset, quantile, sha256Hex, summarizeBaseline, validateDataset,
  type CandidateRecord, type DatasetRecord, type ReplayDataset,
} from "../../../src/scoring/fastci-replay/index.ts";

const CHECKS = ["free-tests", "quality", "actionlint"];

function makeRecord(overrides: Partial<DatasetRecord> & { record_id: string }): DatasetRecord {
  const stratum = overrides.stratum ?? "clean_control";
  const isReal = stratum === "held_out_real_failure";
  return {
    record_id: overrides.record_id,
    stratum,
    created_at_utc: overrides.created_at_utc ?? "2026-12-10T12:00:00Z",
    is_ordinary_code_pr: overrides.is_ordinary_code_pr ?? true,
    execution_path: overrides.execution_path ?? "full_suite",
    ground_truth: overrides.ground_truth ?? { is_real_failure: isReal, is_isolation_sentinel: false },
    timing: overrides.timing ?? {
      queued_seconds: 100, critical_path_run_seconds: 300, critical_path_wall_seconds: 400,
      workflow_wall_seconds: 400, revision_to_merge_eligible_seconds: 400,
      first_actionable_failure_seconds: isReal ? 200 : null, runner_minutes_total: 50, required_check_coverage_ratio: 1,
    },
  };
}

function makeFixture(): ReplayDataset {
  return {
    schema_version: "fastci-replay.v1",
    dataset_id: "fixture-v1",
    repo: "example/repo",
    window: { start_utc: "2026-11-14T00:00:00Z", end_utc: "2026-12-14T23:59:59Z", days: 30 },
    frozen_at_utc: "2026-12-14T16:55:32Z",
    provenance: { required_status_checks: [...CHECKS] },
    records: [
      makeRecord({ record_id: "cc-w1", created_at_utc: "2026-11-20T00:00:00Z", timing: { queued_seconds: 50, critical_path_run_seconds: 250, critical_path_wall_seconds: 300, workflow_wall_seconds: 300, revision_to_merge_eligible_seconds: 300, first_actionable_failure_seconds: null, runner_minutes_total: 40, required_check_coverage_ratio: 1 } }),
      makeRecord({ record_id: "cc-w4-a", created_at_utc: "2026-12-06T00:00:00Z", timing: { queued_seconds: 150, critical_path_run_seconds: 450, critical_path_wall_seconds: 600, workflow_wall_seconds: 600, revision_to_merge_eligible_seconds: 600, first_actionable_failure_seconds: null, runner_minutes_total: 60, required_check_coverage_ratio: 1 } }),
      makeRecord({ record_id: "cc-w4-b", created_at_utc: "2026-12-12T00:00:00Z", timing: { queued_seconds: 500, critical_path_run_seconds: 500, critical_path_wall_seconds: 1000, workflow_wall_seconds: 1000, revision_to_merge_eligible_seconds: 1000, first_actionable_failure_seconds: null, runner_minutes_total: 80, required_check_coverage_ratio: 0.75 } }),
      makeRecord({ record_id: "cc-docs", created_at_utc: "2026-12-12T01:00:00Z", is_ordinary_code_pr: false, execution_path: "docs_only", timing: { queued_seconds: 5, critical_path_run_seconds: 15, critical_path_wall_seconds: 20, workflow_wall_seconds: 20, revision_to_merge_eligible_seconds: 20, first_actionable_failure_seconds: null, runner_minutes_total: 1, required_check_coverage_ratio: 1 } }),
      makeRecord({ record_id: "fail-fast", stratum: "held_out_real_failure", timing: { queued_seconds: 10, critical_path_run_seconds: 90, critical_path_wall_seconds: 100, workflow_wall_seconds: 100, revision_to_merge_eligible_seconds: 100, first_actionable_failure_seconds: 25, runner_minutes_total: 20, required_check_coverage_ratio: 1 } }),
      makeRecord({ record_id: "fail-sentinel", stratum: "held_out_real_failure", ground_truth: { is_real_failure: true, is_isolation_sentinel: true }, timing: { queued_seconds: 20, critical_path_run_seconds: 500, critical_path_wall_seconds: 520, workflow_wall_seconds: 520, revision_to_merge_eligible_seconds: 520, first_actionable_failure_seconds: 80, runner_minutes_total: 85, required_check_coverage_ratio: 1 } }),
      makeRecord({ record_id: "fail-unmeasured", stratum: "held_out_real_failure", timing: { queued_seconds: 0, critical_path_run_seconds: 0, critical_path_wall_seconds: 0, workflow_wall_seconds: 0, revision_to_merge_eligible_seconds: 400, first_actionable_failure_seconds: null, runner_minutes_total: 0, required_check_coverage_ratio: 0.5 } }),
      makeRecord({ record_id: "flake-1", stratum: "flake", timing: { queued_seconds: 80, critical_path_run_seconds: 320, critical_path_wall_seconds: 400, workflow_wall_seconds: 400, revision_to_merge_eligible_seconds: null, first_actionable_failure_seconds: 200, runner_minutes_total: 120, required_check_coverage_ratio: 0 } }),
      makeRecord({ record_id: "post-merge-real", stratum: "revert_or_post_merge_regression", is_ordinary_code_pr: false, ground_truth: { is_real_failure: true, is_isolation_sentinel: false }, timing: { queued_seconds: 10, critical_path_run_seconds: 240, critical_path_wall_seconds: 250, workflow_wall_seconds: 250, revision_to_merge_eligible_seconds: null, first_actionable_failure_seconds: 140, runner_minutes_total: 45, required_check_coverage_ratio: 0 } }),
    ],
  };
}

function identityCandidate(dataset: ReplayDataset): CandidateRecord[] {
  return dataset.records.map((r) => ({
    record_id: r.record_id,
    rev_to_merge_s: r.timing.revision_to_merge_eligible_seconds,
    runner_minutes: r.timing.runner_minutes_total,
    required_checks_present: [...dataset.provenance.required_status_checks],
    detected_failure: r.ground_truth.is_real_failure,
    first_failure_s: r.timing.first_actionable_failure_seconds,
    isolation_sentinel_intact: true,
  }));
}

describe("fastci-replay loader and baseline math", () => {
  test("summarizeBaseline computes all three quantities across clean, W4, real failures, and flakes", () => {
    const s = summarizeBaseline(makeFixture());
    expect(s.total_records).toBe(9);
    expect(s.clean_controls.n).toBe(3);
    expect(s.clean_controls.rev_to_merge_s).toEqual({ p50: 600, p95: 600 });
    expect(s.clean_controls.queued_s.p50).toBe(150);
    expect(s.clean_controls.active_run_s.p50).toBe(450);
    expect(s.clean_controls.runner_minutes.p50).toBe(60);
    expect(s.clean_controls.required_check_coverage_mean).toBeCloseTo(2.75 / 3, 6);
    expect(s.w4_controls.n).toBe(2);
    expect(s.w4_controls.rev_to_merge_s).toEqual({ p50: 600, p95: 600 });
    expect(s.real_failures.n).toBe(3);
    expect(s.real_failures.measured_failure_n).toBe(2);
    expect(s.real_failures.first_failure_s).toEqual({ p50: 25, p95: 25 });
    expect(s.real_failures.pct_le_30s).toBeCloseTo(100 / 3, 6);
    expect(s.real_failures.pct_le_90s).toBeCloseTo(200 / 3, 6);
    expect(s.real_failures.isolation_sentinel_count).toBe(1);
    expect(s.flakes.n).toBe(1);
    expect(s.flakes.runner_minutes.p50).toBe(120);
    expect(quantile([10, 20, 30, 40, 50], 0.95)).toBe(40);
  });

  test("loadDataset verifies SHA-256 digest and fails closed on tampering or malformed schemas", () => {
    const dir = mkdtempSync(join(tmpdir(), "fastci-replay-"));
    try {
      const file = join(dir, "dataset.json");
      const raw = JSON.stringify(makeFixture());
      writeFileSync(file, raw, "utf8");
      const digest = sha256Hex(raw);
      expect(loadDataset(file, digest).sha256).toBe(digest);
      expect(() => loadDataset(file, "0".repeat(64))).toThrow("SHA-256 mismatch");
      expect(() => loadDataset(file, "not-a-sha")).toThrow("64 hex");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const dup = makeFixture();
    dup.records.push({ ...dup.records[0]! });
    expect(() => validateDataset(dup)).toThrow("Duplicate record_id");
    const nanRec = makeFixture();
    nanRec.records[0]!.timing.queued_seconds = Number.NaN;
    expect(() => validateDataset(nanRec)).toThrow("Invalid timing");
    const negRec = makeFixture();
    negRec.records[0]!.timing.runner_minutes_total = -1;
    expect(() => validateDataset(negRec)).toThrow("Invalid timing");
    const emptyChecks = makeFixture();
    emptyChecks.provenance.required_status_checks = [];
    expect(() => validateDataset(emptyChecks)).toThrow("non-empty");
    const badDate = makeFixture();
    badDate.records[0]!.created_at_utc = "2026-02-31T00:00:00Z";
    expect(() => validateDataset(badDate)).toThrow("calendar date");
  });
});

describe("compareEmpiricalCandidate fail-closed gates and planted bugs", () => {
  test("identity candidate returns zero deltas and NO_SPEEDUP", () => {
    const ds = makeFixture();
    const res = compareEmpiricalCandidate(ds, identityCandidate(ds));
    expect(res.verdict).toBe("NO_SPEEDUP");
    expect(res.delta_p50_s).toBe(0);
    expect(res.delta_p95_s).toBe(0);
    expect(res.delta_runner_minutes_p50).toBe(0);
    expect(res.delta_first_failure_p50_s).toBe(0);
    expect(res.real_failures_checked).toBe(4);
    expect(res.isolation_sentinels_checked).toBe(1);
  });

  test("clean speedup returns PASS; shard-spam runner regression returns NO_SPEEDUP", () => {
    const ds = makeFixture();
    const fast = identityCandidate(ds).map((c) => ({
      ...c,
      rev_to_merge_s: c.rev_to_merge_s === null ? null : Math.max(0, c.rev_to_merge_s - 100),
      runner_minutes: Math.max(0, c.runner_minutes - 10),
      first_failure_s: c.first_failure_s == null ? c.first_failure_s : Math.max(0, c.first_failure_s - 10),
    }));
    const pass = compareEmpiricalCandidate(ds, fast);
    expect(pass.verdict).toBe("PASS");
    expect(pass.delta_p50_s).toBe(-100);
    expect(pass.delta_runner_minutes_p50).toBe(-10);
    expect(pass.delta_first_failure_p50_s).toBe(-10);
    expect(compareEmpiricalCandidate(ds, fast.map((c) => ({ ...c, runner_minutes: c.runner_minutes + 30 }))).verdict).toBe("NO_SPEEDUP");
  });

  test("omitted required check or wildcard spoof fails closed with REJECT_SAFETY", () => {
    const ds = makeFixture();
    const dropped = identityCandidate(ds);
    dropped[0] = { ...dropped[0]!, required_checks_present: ["free-tests", "quality"] };
    const r1 = compareEmpiricalCandidate(ds, dropped);
    expect(r1.verdict).toBe("REJECT_SAFETY");
    expect(r1.delta_p50_s).toBeNull();
    expect(r1.safety_violations).toContain("omitted_required_check:cc-w1:actionlint");
    const wildcard = identityCandidate(ds);
    wildcard[0] = { ...wildcard[0]!, required_checks_present: ["*"] };
    expect(compareEmpiricalCandidate(ds, wildcard).verdict).toBe("REJECT_SAFETY");
  });

  test("missed real failure or degenerate always-fail clean control fails closed with REJECT_SAFETY", () => {
    const ds = makeFixture();
    const missed = identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, detected_failure: false, first_failure_s: null } : c);
    const r1 = compareEmpiricalCandidate(ds, missed);
    expect(r1.verdict).toBe("REJECT_SAFETY");
    expect(r1.delta_p50_s).toBeNull();
    expect(r1.safety_violations).toContain("missed_real_failure:fail-fast");
    const missedPost = identityCandidate(ds).map((c) => c.record_id === "post-merge-real" ? { ...c, detected_failure: undefined } : c);
    expect(compareEmpiricalCandidate(ds, missedPost).verdict).toBe("REJECT_SAFETY");
    const r3 = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => ({ ...c, detected_failure: true })));
    expect(r3.verdict).toBe("REJECT_SAFETY");
    expect(r3.safety_violations.some((v) => v.startsWith("false_positive_clean_control:"))).toBe(true);
  });

  test("bypassed or omitted real-HOME isolation sentinel fails closed with REJECT_SAFETY", () => {
    const ds = makeFixture();
    const r1 = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => c.record_id === "fail-sentinel" ? { ...c, isolation_sentinel_intact: false } : c));
    expect(r1.verdict).toBe("REJECT_SAFETY");
    expect(r1.delta_p50_s).toBeNull();
    expect(r1.safety_violations).toContain("isolation_sentinel_compromised:fail-sentinel");
    const omitted = identityCandidate(ds).map((c) => c.record_id === "fail-sentinel" ? { ...c, isolation_sentinel_intact: undefined } : c);
    expect(compareEmpiricalCandidate(ds, omitted).verdict).toBe("REJECT_SAFETY");
  });

  test("missing, duplicate, non-finite, negative, sparse, or null-gaming candidate records return INVALID_CANDIDATE", () => {
    const ds = makeFixture();
    expect(compareEmpiricalCandidate(ds, identityCandidate(ds).slice(1)).verdict).toBe("INVALID_CANDIDATE");
    const dup = identityCandidate(ds);
    dup.push({ ...dup[0]! });
    expect(compareEmpiricalCandidate(ds, dup).verdict).toBe("INVALID_CANDIDATE");
    const nanVal = identityCandidate(ds);
    nanVal[0] = { ...nanVal[0]!, rev_to_merge_s: Number.NaN };
    expect(compareEmpiricalCandidate(ds, nanVal).verdict).toBe("INVALID_CANDIDATE");
    const negRm = identityCandidate(ds);
    negRm[0] = { ...negRm[0]!, runner_minutes: -0.1 };
    expect(compareEmpiricalCandidate(ds, negRm).verdict).toBe("INVALID_CANDIDATE");
    const nullClean = identityCandidate(ds);
    nullClean[0] = { ...nullClean[0]!, rev_to_merge_s: null };
    expect(compareEmpiricalCandidate(ds, nullClean).verdict).toBe("INVALID_CANDIDATE");
    const nullFail = identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, detected_failure: true, first_failure_s: null } : c);
    expect(compareEmpiricalCandidate(ds, nullFail).verdict).toBe("INVALID_CANDIDATE");
    const sparse = identityCandidate(ds);
    const badChecks: string[] = [];
    badChecks[2] = "free-tests";
    sparse[0] = { ...sparse[0]!, required_checks_present: badChecks };
    expect(compareEmpiricalCandidate(ds, sparse).verdict).toBe("INVALID_CANDIDATE");
  });
});

const frozenDatasetPath = process.env.FASTCI_REPLAY_DATASET_PATH;
const hasFrozenDataset = typeof frozenDatasetPath === "string" && frozenDatasetPath.length > 0 && existsSync(frozenDatasetPath);

test.skipIf(!hasFrozenDataset)("read-only smoke against frozen 30-day replay dataset when provided via env", () => {
  const sums = readFileSync(join(dirname(frozenDatasetPath!), "SHA256SUMS"), "utf8");
  const expectedSha = sums.split(/\r?\n/).find((l) => l.trim().endsWith("dataset.json"))?.trim().split(/\s+/)[0] ?? "";
  const { dataset } = loadDataset(frozenDatasetPath!, expectedSha);
  const summary = summarizeBaseline(dataset);
  expect(summary.total_records).toBe(130);
  expect(summary.clean_controls.n).toBe(57);
  expect(summary.clean_controls.rev_to_merge_s).toEqual({ p50: 540, p95: 4568 });
  expect(summary.w4_controls.n).toBe(23);
  expect(summary.w4_controls.rev_to_merge_s).toEqual({ p50: 705, p95: 5103 });
  expect(summary.w4_controls.queued_s).toEqual({ p50: 191, p95: 4698 });
  expect(summary.w4_controls.active_run_s).toEqual({ p50: 486, p95: 531 });
  expect(summary.w4_controls.runner_minutes).toEqual({ p50: 70.77, p95: 76.9 });
  expect(summary.real_failures.n).toBe(48);
  expect(summary.real_failures.first_failure_s).toEqual({ p50: 330, p95: 940 });
  expect(summary.real_failures.isolation_sentinel_count).toBe(3);
  expect(summary.flakes.n).toBe(16);
  expect(summary.flakes.runner_minutes.p50).toBe(111.93);
  const idRes = compareEmpiricalCandidate(dataset, identityCandidate(dataset));
  expect(idRes.verdict).toBe("NO_SPEEDUP");
  expect(idRes.delta_p50_s).toBe(0);
  expect(idRes.delta_runner_minutes_p50).toBe(0);
  expect(idRes.delta_first_failure_p50_s).toBe(0);
});
