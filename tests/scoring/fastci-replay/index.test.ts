// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for the empirical CI replay comparator.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    record_id: overrides.record_id, stratum, created_at_utc: overrides.created_at_utc ?? "2026-12-10T12:00:00Z",
    is_ordinary_code_pr: overrides.is_ordinary_code_pr ?? true, execution_path: overrides.execution_path ?? "full_suite",
    ground_truth: overrides.ground_truth ?? { is_real_failure: isReal, is_isolation_sentinel: false },
    timing: overrides.timing ?? {
      queued_seconds: 100, critical_path_run_seconds: 300, critical_path_wall_seconds: 400, workflow_wall_seconds: 400,
      revision_to_merge_eligible_seconds: 400, first_actionable_failure_seconds: isReal ? 200 : null,
      runner_minutes_total: 50, required_check_coverage_ratio: 1,
    },
  };
}

function makeFixture(): ReplayDataset {
  return {
    schema_version: "fastci-replay.v1", dataset_id: "fixture-v1", repo: "example/repo",
    window: { start_utc: "2026-11-14T00:00:00Z", end_utc: "2026-12-14T23:59:59Z", days: 30 },
    frozen_at_utc: "2026-12-14T16:55:32Z", provenance: { required_status_checks: [...CHECKS] },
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
    record_id: r.record_id, rev_to_merge_s: r.ground_truth.is_real_failure ? null : r.timing.revision_to_merge_eligible_seconds,
    runner_minutes: r.timing.runner_minutes_total, required_checks_present: [...dataset.provenance.required_status_checks],
    detected_failure: r.ground_truth.is_real_failure, first_failure_s: r.timing.first_actionable_failure_seconds,
    isolation_sentinel_intact: true,
  }));
}

describe("fastci-replay loader and baseline math", () => {
  test("summarizeBaseline computes Type-7 quantiles across clean, W4, failures, flakes, and post-merge", () => {
    const s = summarizeBaseline(makeFixture());
    expect(s.total_records).toBe(9);
    expect(s.clean_controls.n).toBe(3);
    expect(s.clean_controls.rev_to_merge_s).toEqual({ p50: 600, p95: 960 });
    expect(s.clean_controls.queued_s.p50).toBe(150);
    expect(s.clean_controls.active_run_s.p50).toBe(450);
    expect(s.clean_controls.runner_minutes.p50).toBe(60);
    expect(s.clean_controls.required_check_coverage_mean).toBeCloseTo(2.75 / 3, 6);
    expect(s.w4_controls.n).toBe(2);
    expect(s.w4_controls.rev_to_merge_s).toEqual({ p50: 800, p95: 980 });
    expect(s.real_failures.n).toBe(3);
    expect(s.real_failures.measured_failure_n).toBe(2);
    expect(s.real_failures.first_failure_s).toEqual({ p50: 52.5, p95: 77.25 });
    expect(s.real_failures.pct_le_30s).toBeCloseTo(100 / 3, 6);
    expect(s.real_failures.pct_le_90s).toBeCloseTo(200 / 3, 6);
    expect(s.real_failures.isolation_sentinel_count).toBe(1);
    expect(s.flakes.n).toBe(1);
    expect(s.flakes.runner_minutes.p50).toBe(120);
    expect(s.post_merge_regressions.n).toBe(1);
    expect(s.post_merge_regressions.first_failure_s.p50).toBe(140);
    expect(quantile([50, 10, 40, 20, 30], 0.5)).toBe(30);
    expect(quantile([10, 100], 0.95)).toBeCloseTo(95.5, 6);
    expect(quantile([-1e308, 1e308], 0.5)).toBe(0);
    expect(quantile([], 0.5)).toBeNull();
    expect(() => quantile([1], -0.1)).toThrow();
    expect(() => quantile([1], 1.1)).toThrow();
    expect(() => quantile([Number.NaN], 0.5)).toThrow();
  });

  test("loadDataset verifies SHA-256 and validateDataset fails closed on schema and stratum violations", () => {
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
    const mutate = (fn: (ds: ReplayDataset) => void): ReplayDataset => { const d = makeFixture(); fn(d); return d; };
    expect(() => validateDataset(mutate((d) => d.records.push({ ...d.records[0]! })))).toThrow("Duplicate record_id");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.timing.queued_seconds = Number.NaN; }))).toThrow("Invalid timing");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.timing.runner_minutes_total = -1; }))).toThrow("Invalid timing");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.timing.required_check_coverage_ratio = 1.1; }))).toThrow("Invalid timing");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.timing.revision_to_merge_eligible_seconds = null; }))).toThrow("clean_control");
    expect(() => validateDataset(mutate((d) => { d.provenance.required_status_checks = []; }))).toThrow("non-empty");
    expect(() => validateDataset(mutate((d) => { d.provenance.required_status_checks = ["quality", "quality"]; }))).toThrow("Duplicate");
    expect(() => validateDataset(mutate((d) => { d.window.end_utc = "2026-11-01T00:00:00Z"; }))).toThrow("window");
    expect(() => validateDataset(mutate((d) => { d.window.days = 0; }))).toThrow("window");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.created_at_utc = "2026-02-31T00:00:00Z"; }))).toThrow("calendar date");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.created_at_utc = "2031-01-01T00:00:00Z"; }))).toThrow("window");
    expect(() => validateDataset(mutate((d) => { d.frozen_at_utc = "2020-01-01T00:00:00Z"; }))).toThrow("freeze");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.timing.critical_path_wall_seconds = 100; }))).toThrow("Inconsistent timing");
    expect(() => validateDataset(mutate((d) => { d.records[0]!.ground_truth.is_real_failure = true; }))).toThrow("Stratum mismatch");
    expect(() => validateDataset(mutate((d) => { d.records[4]!.ground_truth.is_real_failure = false; }))).toThrow("Stratum mismatch");
    expect(() => validateDataset(mutate((d) => { d.records[8]!.ground_truth = { is_real_failure: false, is_isolation_sentinel: true }; }))).toThrow("Sentinel");
  });
});

describe("compareEmpiricalCandidate fail-closed gates and planted bugs", () => {
  test("identity returns zero deltas; clean speedup PASSes; runner, p95, failure-latency regressions or empty cohorts return NO_SPEEDUP", () => {
    const ds = makeFixture();
    const id = compareEmpiricalCandidate(ds, identityCandidate(ds));
    expect(id.verdict).toBe("NO_SPEEDUP");
    expect([id.delta_p50_s, id.delta_p95_s, id.delta_runner_minutes_p50, id.delta_first_failure_p50_s]).toEqual([0, 0, 0, 0]);
    expect([id.real_failures_checked, id.isolation_sentinels_checked]).toEqual([4, 1]);

    const fast = identityCandidate(ds).map((c) => ({
      ...c,
      rev_to_merge_s: c.rev_to_merge_s === null ? null : Math.max(0, c.rev_to_merge_s - 100),
      runner_minutes: Math.max(0, c.runner_minutes - 10),
      first_failure_s: c.first_failure_s == null ? c.first_failure_s : Math.max(0, c.first_failure_s - 10),
    }));
    const pass = compareEmpiricalCandidate(ds, fast);
    expect(pass.verdict).toBe("PASS");
    expect([pass.delta_p50_s, pass.delta_p95_s, pass.delta_runner_minutes_p50, pass.delta_first_failure_p50_s]).toEqual([-100, -100, -10, -10]);
    expect(compareEmpiricalCandidate(ds, fast.map((c) => ({ ...c, runner_minutes: c.runner_minutes + 30 }))).verdict).toBe("NO_SPEEDUP");
    expect(compareEmpiricalCandidate(ds, fast.map((c) => c.record_id === "cc-w4-b" ? { ...c, rev_to_merge_s: 2000 } : c)).verdict).toBe("NO_SPEEDUP");
    expect(compareEmpiricalCandidate(ds, fast.map((c) => c.record_id === "cc-w4-b" ? { ...c, runner_minutes: 10000 } : c)).verdict).toBe("NO_SPEEDUP");
    expect(compareEmpiricalCandidate(ds, fast.map((c) => c.record_id === "post-merge-real" ? { ...c, first_failure_s: 10000 } : c)).verdict).toBe("NO_SPEEDUP");
    const flakeOnly = { ...makeFixture(), records: [makeFixture().records[7]!] };
    expect(compareEmpiricalCandidate(flakeOnly, identityCandidate(flakeOnly)).verdict).toBe("NO_SPEEDUP");

    const fasterPostMerge = identityCandidate(ds).map((c) => c.record_id === "post-merge-real" ? { ...c, first_failure_s: 40 } : c);
    const pmRes = compareEmpiricalCandidate(ds, fasterPostMerge);
    expect([pmRes.verdict, pmRes.delta_first_failure_p50_s]).toEqual(["PASS", -40]);

    const noCleanOrd: ReplayDataset = { ...ds, records: ds.records.filter((r) => !(r.stratum === "clean_control" && r.is_ordinary_code_pr && r.execution_path === "full_suite")) };
    const gaming = identityCandidate(noCleanOrd).map((c) => c.record_id === "cc-docs" ? { ...c, rev_to_merge_s: 4000, runner_minutes: 200 } : c.record_id === "fail-sentinel" ? { ...c, first_failure_s: 79 } : c);
    const gRes = compareEmpiricalCandidate(noCleanOrd, gaming);
    expect([gRes.verdict, gRes.delta_p50_s, gRes.delta_runner_minutes_p50, gRes.delta_first_failure_p50_s]).toEqual(["NO_SPEEDUP", null, null, -1]);

    const noRealFail: ReplayDataset = { ...ds, records: ds.records.filter((r) => !r.ground_truth.is_real_failure) };
    const fastCleanOnly = identityCandidate(noRealFail).map((c) => ({ ...c, rev_to_merge_s: c.rev_to_merge_s === null ? null : Math.max(0, c.rev_to_merge_s - 100), runner_minutes: Math.max(0, c.runner_minutes - 10) }));
    const ncRes = compareEmpiricalCandidate(noRealFail, fastCleanOnly);
    expect([ncRes.verdict, ncRes.delta_p50_s, ncRes.delta_first_failure_p50_s]).toEqual(["NO_SPEEDUP", -100, null]);
  });

  test("omitted required check, wildcard spoof, missed failure, false positive, or sentinel compromise return REJECT_SAFETY", () => {
    const ds = makeFixture();
    const drop = identityCandidate(ds);
    drop[0] = { ...drop[0]!, required_checks_present: ["free-tests", "quality"] };
    const rDrop = compareEmpiricalCandidate(ds, drop);
    expect(rDrop.verdict).toBe("REJECT_SAFETY");
    expect(rDrop.delta_p50_s).toBeNull();
    expect(rDrop.safety_violations).toContain("omitted_required_check:cc-w1:actionlint");

    const wild = identityCandidate(ds);
    wild[0] = { ...wild[0]!, required_checks_present: ["*"] };
    expect(compareEmpiricalCandidate(ds, wild).verdict).toBe("REJECT_SAFETY");

    const miss = identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, detected_failure: false, first_failure_s: null } : c);
    expect(compareEmpiricalCandidate(ds, miss).safety_violations).toContain("missed_real_failure:fail-fast");
    const missPost = identityCandidate(ds).map((c) => c.record_id === "post-merge-real" ? { ...c, detected_failure: undefined } : c);
    expect(compareEmpiricalCandidate(ds, missPost).verdict).toBe("REJECT_SAFETY");
    const mergeFail = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, detected_failure: true, rev_to_merge_s: 100 } : c));
    expect([mergeFail.verdict, mergeFail.safety_violations.includes("real_failure_merge_eligible:fail-fast")]).toEqual(["REJECT_SAFETY", true]);
    const alwaysFail = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => ({ ...c, detected_failure: true })));
    expect(alwaysFail.verdict).toBe("REJECT_SAFETY");
    expect(alwaysFail.safety_violations.some((v) => v.startsWith("false_positive_clean_control:"))).toBe(true);
    const fpNullRev = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => c.record_id === "cc-w1" ? { ...c, detected_failure: true, rev_to_merge_s: null } : c));
    expect(fpNullRev.verdict).toBe("REJECT_SAFETY");
    expect(fpNullRev.invalid_reasons).toEqual([]);
    expect(fpNullRev.safety_violations).toContain("false_positive_clean_control:cc-w1");

    const byp = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => c.record_id === "fail-sentinel" ? { ...c, isolation_sentinel_intact: false } : c));
    expect(byp.safety_violations).toContain("isolation_sentinel_compromised:fail-sentinel");
    const omitSent = identityCandidate(ds).map((c) => c.record_id === "fail-sentinel" ? { ...c, isolation_sentinel_intact: undefined } : c);
    expect(compareEmpiricalCandidate(ds, omitSent).verdict).toBe("REJECT_SAFETY");
    const cleanSent = compareEmpiricalCandidate(ds, identityCandidate(ds).map((c) => c.record_id === "cc-w1" ? { ...c, isolation_sentinel_intact: false } : c));
    expect(cleanSent.verdict).toBe("REJECT_SAFETY");
    expect(cleanSent.safety_violations).toContain("isolation_sentinel_compromised:cc-w1");
  });

  test("invalid candidates fail closed with INVALID_CANDIDATE, specific reasons, and zero checked counters", () => {
    const ds = makeFixture();
    const checkInvalid = (cands: unknown, token: string) => {
      const r = compareEmpiricalCandidate(ds, cands as CandidateRecord[]);
      expect(r.verdict).toBe("INVALID_CANDIDATE");
      expect([r.evaluated_records, r.real_failures_checked, r.isolation_sentinels_checked]).toEqual([0, 0, 0]);
      expect(r.invalid_reasons.some((s) => s.startsWith(token))).toBe(true);
    };
    checkInvalid("not-array", "candidate_records_not_array");
    checkInvalid(identityCandidate(ds).slice(1), "missing_record:");
    checkInvalid([...identityCandidate(ds), { ...identityCandidate(ds)[0]! }], "duplicate_record:");
    checkInvalid([...identityCandidate(ds), { ...identityCandidate(ds)[0]!, record_id: "ghost" }], "unknown_record:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, rev_to_merge_s: Number.NaN } : c), "invalid_rev_to_merge:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, rev_to_merge_s: null } : c), "invalid_rev_to_merge:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, detected_failure: undefined, rev_to_merge_s: null } : c), "invalid_rev_to_merge:");
    checkInvalid(identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, rev_to_merge_s: -1 } : c), "invalid_rev_to_merge:");
    checkInvalid(identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, rev_to_merge_s: undefined as unknown as null } : c), "invalid_rev_to_merge:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, runner_minutes: -0.1 } : c), "invalid_runner_minutes:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, required_checks_present: "all" as unknown as string[] } : c), "invalid_required_checks_present:");
    const sparseChecks: string[] = [];
    sparseChecks[2] = "free-tests";
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, required_checks_present: sparseChecks } : c), "invalid_required_check_entry:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, detected_failure: "yes" as unknown as boolean } : c), "invalid_detected_failure:");
    checkInvalid(identityCandidate(ds).map((c, i) => i === 0 ? { ...c, isolation_sentinel_intact: 1 as unknown as boolean } : c), "invalid_isolation_sentinel_intact:");
    checkInvalid(identityCandidate(ds).map((c) => c.record_id === "fail-fast" ? { ...c, first_failure_s: -5 } : c), "invalid_first_failure_s:");
    checkInvalid(identityCandidate(ds).map((c) => c.record_id === "post-merge-real" ? { ...c, detected_failure: true, first_failure_s: null } : c), "missing_first_failure_s:");
  });
});

const frozenDatasetPath = process.env.FASTCI_REPLAY_DATASET_PATH;
const hasFrozenDataset = typeof frozenDatasetPath === "string" && frozenDatasetPath.length > 0;

test.skipIf(!hasFrozenDataset)("read-only smoke against frozen 30-day replay dataset when provided via env", () => {
  const sums = readFileSync(join(dirname(frozenDatasetPath!), "SHA256SUMS"), "utf8");
  const expectedSha = sums.split(/\r?\n/).find((l) => l.trim().split(/\s+/)[1] === "dataset.json")?.trim().split(/\s+/)[0] ?? "";
  const { dataset } = loadDataset(frozenDatasetPath!, expectedSha);
  const s = summarizeBaseline(dataset);
  expect(s.total_records).toBe(130);
  expect([s.clean_controls.n, s.w4_controls.n, s.real_failures.n, s.flakes.n, s.post_merge_regressions.n]).toEqual([57, 23, 48, 16, 6]);
  expect(s.clean_controls.rev_to_merge_s.p50).toBe(540);
  expect(s.clean_controls.rev_to_merge_s.p95).toBeCloseTo(4675, 4);
  expect(s.w4_controls.rev_to_merge_s.p50).toBe(705);
  expect(s.w4_controls.rev_to_merge_s.p95).toBeCloseTo(5447.7, 4);
  expect(s.w4_controls.queued_s.p50).toBe(191);
  expect(s.w4_controls.active_run_s.p50).toBe(486);
  expect(s.w4_controls.runner_minutes.p50).toBe(70.77);
  expect(s.real_failures.first_failure_s.p50).toBe(330);
  expect(s.real_failures.first_failure_s.p95).toBeCloseTo(960.3, 4);
  expect(s.real_failures.isolation_sentinel_count).toBe(3);
  const idRes = compareEmpiricalCandidate(dataset, identityCandidate(dataset));
  expect(idRes.verdict).toBe("NO_SPEEDUP");
  expect([idRes.delta_p50_s, idRes.delta_p95_s, idRes.delta_runner_minutes_p50, idRes.delta_first_failure_p50_s]).toEqual([0, 0, 0, 0]);
  const badMergeFail = compareEmpiricalCandidate(dataset, identityCandidate(dataset).map((c, i) => dataset.records[i]!.stratum === "held_out_real_failure" ? { ...c, rev_to_merge_s: 100 } : c));
  expect(badMergeFail.verdict).toBe("REJECT_SAFETY");
});
