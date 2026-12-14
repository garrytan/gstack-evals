// Copyright (c) 2026 Garry Tan. MIT License.
// Shared synthetic fixture builders for keyless fastci-replay tests (non-test helper module).

import {
  FASTCI_SCHEMA_VERSION,
  type FrozenReplayDataset,
  type OptimizationCandidatePolicy,
  type ReplayRunRecord,
} from "../../../src/scoring/fastci-replay/index.ts";

export const DEFAULT_REQUIRED_CHECKS = [
  "free-tests",
  "windows-smoke",
  "Check VERSION is not stale vs queue",
  "quality",
  "check-freshness",
  "actionlint",
  "Plain title",
] as const;

export function buildRecord(
  overrides: Partial<ReplayRunRecord> & {
    record_id: string;
    stratum: ReplayRunRecord["stratum"];
  }
): ReplayRunRecord {
  const isClean = overrides.stratum === "clean_control";
  const isFlake = overrides.stratum === "flake";
  const isRealFail = overrides.stratum === "held_out_real_failure";
  const isPostMerge = overrides.stratum === "revert_or_post_merge_regression";

  return {
    record_id: overrides.record_id,
    stratum: overrides.stratum,
    repo: overrides.repo ?? "garrytan/gstack",
    pr_number: overrides.pr_number ?? 5390,
    head_sha: overrides.head_sha ?? "1111111111111111111111111111111111111111",
    base_sha: overrides.base_sha ?? "c4ac0b61147bd2e93e478c548659531d586106ed",
    head_branch: overrides.head_branch ?? "feat/sample",
    run_id: overrides.run_id ?? 200001,
    workflow_name: overrides.workflow_name ?? "Free Tests",
    event: overrides.event ?? (isPostMerge ? "push" : "pull_request"),
    created_at_utc: overrides.created_at_utc ?? "2026-12-14T10:00:00Z",
    run_attempt: overrides.run_attempt ?? (isFlake ? 2 : 1),
    is_ordinary_code_pr: overrides.is_ordinary_code_pr ?? isClean,
    execution_path: overrides.execution_path ?? "full_suite",
    diff_profile: overrides.diff_profile ?? {
      changed_files_count: 8,
      additions: 220,
      deletions: 45,
      size_bucket: "m",
      areas: ["core_code", "tests"],
      changed_files: ["lib/runner.ts", "test/runner.test.ts"],
    },
    ground_truth: overrides.ground_truth ?? {
      outcome: isClean
        ? "clean_pass"
        : isFlake
        ? "rerun_pass_flake"
        : isPostMerge
        ? "post_merge_regression"
        : "real_failure",
      is_real_failure: isRealFail || isPostMerge,
      is_isolation_sentinel: false,
      sentinel_id: null,
      failed_jobs: isRealFail || isPostMerge ? ["free-suite (3)"] : isFlake ? ["free-suite (6)"] : [],
      failed_steps: isRealFail || isPostMerge ? ["Run free suite"] : isFlake ? ["Run free suite"] : [],
      failure_category: isRealFail || isPostMerge ? "test_suite_failure" : isFlake ? "rerun_pass_flake" : "none",
      same_sha_later_passed: isFlake,
      subsequent_fix_changed_code: isRealFail || isPostMerge,
      pre_merge_ci_status: isRealFail ? "caught" : isPostMerge ? "missed" : isClean ? "clean" : "not_applicable",
      evidence_note: "Synthetic test fixture record.",
    },
    required_checks: overrides.required_checks ?? [
      { context: "free-tests", conclusion: isRealFail ? "failure" : "success", started_at_utc: "2026-12-14T10:11:25Z", completed_at_utc: "2026-12-14T10:11:45Z", wall_seconds: 705, queued_seconds: 15 },
      { context: "windows-smoke", conclusion: "success", started_at_utc: "2026-12-14T10:00:30Z", completed_at_utc: "2026-12-14T10:02:30Z", wall_seconds: 150, queued_seconds: 30 },
      { context: "Check VERSION is not stale vs queue", conclusion: "success", started_at_utc: "2026-12-14T10:00:05Z", completed_at_utc: "2026-12-14T10:00:30Z", wall_seconds: 30, queued_seconds: 5 },
      { context: "quality", conclusion: "success", started_at_utc: "2026-12-14T10:00:05Z", completed_at_utc: "2026-12-14T10:00:45Z", wall_seconds: 45, queued_seconds: 5 },
      { context: "check-freshness", conclusion: "success", started_at_utc: "2026-12-14T10:00:05Z", completed_at_utc: "2026-12-14T10:00:25Z", wall_seconds: 25, queued_seconds: 5 },
      { context: "actionlint", conclusion: "success", started_at_utc: "2026-12-14T10:00:05Z", completed_at_utc: "2026-12-14T10:00:20Z", wall_seconds: 20, queued_seconds: 5 },
      { context: "Plain title", conclusion: "success", started_at_utc: "2026-12-14T10:00:05Z", completed_at_utc: "2026-12-14T10:00:20Z", wall_seconds: 20, queued_seconds: 5 },
    ],
    timing: overrides.timing ?? {
      queued_seconds: 215,
      setup_seconds_p50: 46,
      setup_seconds_max: 88,
      shard_count: 11,
      shard_wall_seconds: [107, 340, 355, 360, 365, 370, 375, 385, 410, 440, 470],
      shard_test_seconds: [23, 294, 309, 314, 319, 324, 329, 339, 364, 394, 424],
      shard_max_seconds: 470,
      shard_p50_seconds: 370,
      shard_imbalance_ratio: 1.27,
      aggregation_wait_seconds: 119,
      aggregation_run_seconds: 4,
      critical_path_run_seconds: 490,
      critical_path_wall_seconds: 705,
      workflow_wall_seconds: 705,
      revision_to_merge_eligible_seconds: isClean ? 705 : null,
      first_actionable_failure_seconds: isRealFail ? 330 : null,
      runner_minutes_total: isFlake ? 112 : 70.8,
      runner_minutes_by_os: { linux: isFlake ? 107 : 67.3, macos: isFlake ? 5 : 3.5, windows: 0 },
      equivalent_list_cost_usd: isFlake ? 1.26 : 0.82,
      required_check_coverage_ratio: 1,
    },
    jobs: overrides.jobs ?? [
      {
        name: isRealFail || isPostMerge ? "free-suite (3)" : "free-suite (1)",
        role: "shard",
        os: "linux",
        conclusion: isRealFail || isPostMerge ? "failure" : "success",
        queued_s: 12,
        setup_s: 46,
        test_run_s: 360,
        duration_s: 406,
        failed_steps: isRealFail || isPostMerge ? ["Run free suite"] : [],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
      {
        name: "free-tests",
        role: "aggregate",
        os: "linux",
        conclusion: isRealFail || isPostMerge ? "failure" : "success",
        queued_s: 119,
        setup_s: null,
        test_run_s: null,
        duration_s: 4,
        failed_steps: isRealFail || isPostMerge ? ["Require shards"] : [],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
    ],
  };
}

export function buildMultiStratumDataset(repo = "garrytan/gstack"): FrozenReplayDataset {
  const anchorSentinel = buildRecord({
    record_id: "fixture-anchor-home-sentinel",
    stratum: "held_out_real_failure",
    repo,
    pr_number: 5399,
    run_id: 200002,
    ground_truth: {
      outcome: "real_failure",
      is_real_failure: true,
      is_isolation_sentinel: true,
      sentinel_id: "real_home_isolation_sentinel",
      failed_jobs: ["free-suite (5)"],
      failed_steps: ["Run free suite"],
      failure_category: "isolation_sentinel",
      same_sha_later_passed: false,
      subsequent_fix_changed_code: true,
      pre_merge_ci_status: "caught",
      evidence_note: "Real-HOME isolation sentinel caught unisolated writes.",
    },
    jobs: [
      {
        name: "free-suite (5)",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 9,
        setup_s: 39,
        test_run_s: 511,
        duration_s: 557,
        failed_steps: ["Run free suite"],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
      {
        name: "free-tests",
        role: "aggregate",
        os: "linux",
        conclusion: "failure",
        queued_s: 119,
        setup_s: null,
        test_run_s: null,
        duration_s: 4,
        failed_steps: ["Require shards"],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
    ],
  });

  const realFailTypecheck = buildRecord({
    record_id: "fixture-real-typecheck",
    stratum: "held_out_real_failure",
    repo,
    pr_number: 5391,
    run_id: 200003,
    ground_truth: {
      outcome: "real_failure",
      is_real_failure: true,
      is_isolation_sentinel: false,
      sentinel_id: null,
      failed_jobs: ["typecheck"],
      failed_steps: ["Typecheck product code"],
      failure_category: "typecheck_failure",
      same_sha_later_passed: false,
      subsequent_fix_changed_code: true,
      pre_merge_ci_status: "caught",
      evidence_note: "Deterministic typecheck error.",
    },
    jobs: [
      {
        name: "typecheck",
        role: "typecheck",
        os: "linux",
        conclusion: "failure",
        queued_s: 5,
        setup_s: 15,
        test_run_s: 18,
        duration_s: 33,
        failed_steps: ["Typecheck product code"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
    ],
  });

  const realFailSuite = buildRecord({
    record_id: "fixture-real-suite",
    stratum: "held_out_real_failure",
    repo,
    pr_number: 5389,
    run_id: 200004,
  });

  const postMergeMiss = buildRecord({
    record_id: "fixture-post-merge-miss",
    stratum: "revert_or_post_merge_regression",
    repo,
    pr_number: 4518,
    run_id: 200005,
  });

  const cleanControls = [1, 2, 3, 4].map((i) =>
    buildRecord({
      record_id: `fixture-clean-0${i}`,
      stratum: "clean_control",
      repo,
      pr_number: 5370 + i,
      run_id: 200010 + i,
    })
  );

  const rerunFlake = buildRecord({
    record_id: "fixture-flake-rerun",
    stratum: "flake",
    repo,
    pr_number: 5367,
    run_id: 200021,
  });

  const infraFlake = buildRecord({
    record_id: "fixture-flake-infra",
    stratum: "flake",
    repo,
    pr_number: 4857,
    run_id: 200022,
    ground_truth: {
      outcome: "infra_flake",
      is_real_failure: false,
      is_isolation_sentinel: false,
      sentinel_id: null,
      failed_jobs: ["free-suite (11)"],
      failed_steps: ["Retry the Playwright Chromium install once"],
      failure_category: "infra_flake",
      same_sha_later_passed: false,
      subsequent_fix_changed_code: true,
      pre_merge_ci_status: "not_applicable",
      evidence_note: "Runner installer flake.",
    },
  });

  return {
    schema_version: FASTCI_SCHEMA_VERSION,
    dataset_id: `fixture-${repo.replace("/", "-")}-v1`,
    repo,
    window: { start_utc: "2026-11-14T00:00:00Z", end_utc: "2026-12-14T23:59:59Z", days: 30 },
    frozen_at_utc: "2026-12-14T16:55:00Z",
    provenance: {
      collection_method: "Synthetic fixture.",
      primary_workflow: "Free Tests",
      required_status_checks: [...DEFAULT_REQUIRED_CHECKS],
      exclusions: { fork_pr_runs: 10 },
      census_counts: { own_branch_pr_runs_total: 100 },
    },
    cost_model: {
      linux_per_min_usd: 0.008,
      macos_per_min_usd: 0.08,
      windows_per_min_usd: 0.016,
      public_repo_billable_usd: 0,
    },
    records: [
      anchorSentinel,
      realFailTypecheck,
      realFailSuite,
      postMergeMiss,
      ...cleanControls,
      rerunFlake,
      infraFlake,
    ],
  };
}

export function buildPolicy(
  overrides: Partial<OptimizationCandidatePolicy> = {}
): OptimizationCandidatePolicy {
  return {
    policy_id: "baseline",
    description: "Baseline policy",
    measurement_mode: "revision_to_merge_eligible",
    required_checks_enforced: [...DEFAULT_REQUIRED_CHECKS],
    enforce_isolation_sentinels: true,
    ...overrides,
  };
}
