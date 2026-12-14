// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless 24-check planted-bug selftest proving every fastci-replay.v1 fail-closed invariant ($0 API).

import { evaluateReplayPolicy, quantileOrNull, safePctDelta, safeRatio } from "./evaluator.ts";
import {
  FASTCI_SCHEMA_VERSION,
  type FastciSelftestCheck,
  type FastciSelftestReport,
  type FrozenReplayDataset,
  type OptimizationCandidatePolicy,
  type ReplayRunRecord,
} from "./types.ts";
import { validateReplayDataset } from "./validate.ts";

const SYNTH_REQUIRED_CHECKS = [
  "free-tests",
  "windows-smoke",
  "quality",
  "actionlint",
] as const;

function makeRecord(overrides: Partial<ReplayRunRecord> & { record_id: string; stratum: ReplayRunRecord["stratum"] }): ReplayRunRecord {
  const isClean = overrides.stratum === "clean_control";
  const isFlake = overrides.stratum === "flake";
  const isRealFail = overrides.stratum === "held_out_real_failure";
  const base: ReplayRunRecord = {
    record_id: overrides.record_id,
    stratum: overrides.stratum,
    repo: overrides.repo ?? "garrytan/gstack",
    pr_number: overrides.pr_number ?? 1001,
    head_sha: overrides.head_sha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    base_sha: overrides.base_sha ?? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    head_branch: overrides.head_branch ?? "feat/sample",
    run_id: overrides.run_id ?? 10001,
    workflow_name: overrides.workflow_name ?? "Free Tests",
    event: overrides.event ?? "pull_request",
    created_at_utc: overrides.created_at_utc ?? "2026-12-10T12:00:00Z",
    run_attempt: overrides.run_attempt ?? (isFlake ? 2 : 1),
    is_ordinary_code_pr: overrides.is_ordinary_code_pr ?? isClean,
    execution_path: overrides.execution_path ?? "full_suite",
    diff_profile: overrides.diff_profile ?? {
      changed_files_count: 6,
      additions: 140,
      deletions: 25,
      size_bucket: "m",
      areas: ["core_code", "tests"],
      changed_files: ["lib/core.ts", "test/core.test.ts"],
    },
    ground_truth: overrides.ground_truth ?? {
      outcome: isClean ? "clean_pass" : isFlake ? "rerun_pass_flake" : "real_failure",
      is_real_failure: isRealFail,
      is_isolation_sentinel: false,
      sentinel_id: null,
      failed_jobs: isRealFail ? ["free-suite (4)"] : isFlake ? ["free-suite (2)"] : [],
      failed_steps: isRealFail ? ["Run free suite"] : isFlake ? ["Run free suite"] : [],
      failure_category: isRealFail ? "test_suite_failure" : isFlake ? "rerun_pass_flake" : "none",
      same_sha_later_passed: isFlake,
      subsequent_fix_changed_code: isRealFail,
      pre_merge_ci_status: isRealFail ? "caught" : isClean ? "clean" : "not_applicable",
      evidence_note: "Synthetic selftest record.",
    },
    required_checks: overrides.required_checks ?? [
      { context: "free-tests", conclusion: isRealFail ? "failure" : "success", started_at_utc: "2026-12-10T12:09:50Z", completed_at_utc: "2026-12-10T12:10:00Z", wall_seconds: 600, queued_seconds: 10 },
      { context: "windows-smoke", conclusion: "success", started_at_utc: "2026-12-10T12:00:20Z", completed_at_utc: "2026-12-10T12:02:20Z", wall_seconds: 140, queued_seconds: 20 },
      { context: "quality", conclusion: "success", started_at_utc: "2026-12-10T12:00:05Z", completed_at_utc: "2026-12-10T12:00:40Z", wall_seconds: 40, queued_seconds: 5 },
      { context: "actionlint", conclusion: "success", started_at_utc: "2026-12-10T12:00:05Z", completed_at_utc: "2026-12-10T12:00:20Z", wall_seconds: 20, queued_seconds: 5 },
    ],
    timing: overrides.timing ?? {
      queued_seconds: 180,
      setup_seconds_p50: 45,
      setup_seconds_max: 80,
      shard_count: 10,
      shard_wall_seconds: [340, 350, 355, 360, 365, 370, 380, 390, 410, 460],
      shard_test_seconds: [295, 305, 310, 315, 320, 325, 335, 345, 365, 415],
      shard_max_seconds: 460,
      shard_p50_seconds: 365,
      shard_imbalance_ratio: 1.26,
      aggregation_wait_seconds: 120,
      aggregation_run_seconds: 15,
      critical_path_run_seconds: 420,
      critical_path_wall_seconds: 600,
      workflow_wall_seconds: 600,
      revision_to_merge_eligible_seconds: isClean ? 600 : null,
      first_actionable_failure_seconds: isRealFail ? 340 : null,
      runner_minutes_total: isFlake ? 115 : 68,
      runner_minutes_by_os: { linux: isFlake ? 110 : 64, macos: isFlake ? 5 : 4, windows: 0 },
      equivalent_list_cost_usd: isFlake ? 1.28 : 0.83,
      required_check_coverage_ratio: 1,
    },
    jobs: overrides.jobs ?? [
      {
        name: isRealFail ? "free-suite (4)" : "free-suite (1)",
        role: "shard",
        os: "linux",
        conclusion: isRealFail ? "failure" : "success",
        queued_s: 15,
        setup_s: 45,
        test_run_s: 360,
        duration_s: 405,
        failed_steps: isRealFail ? ["Run free suite"] : [],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
      {
        name: "free-tests",
        role: "aggregate",
        os: "linux",
        conclusion: isRealFail ? "failure" : "success",
        queued_s: 120,
        setup_s: null,
        test_run_s: null,
        duration_s: 15,
        failed_steps: isRealFail ? ["Require all shards"] : [],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
    ],
  };
  return base;
}

function makeBaselineDataset(repo = "garrytan/gstack"): FrozenReplayDataset {
  const sentinelRec = makeRecord({
    record_id: "synth-sentinel-home-01",
    stratum: "held_out_real_failure",
    repo,
    pr_number: 5399,
    run_id: 300001,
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
      evidence_note: "Real-HOME isolation sentinel catch with 119s aggregation wait for 4s aggregate.",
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
        failed_steps: ["Require all shards"],
        is_sentinel_job: true,
        retry_attempt: 1,
      },
    ],
  });

  const codeFailRec = makeRecord({
    record_id: "synth-real-fail-02",
    stratum: "held_out_real_failure",
    repo,
    pr_number: 5389,
    run_id: 300002,
  });

  const postMergeRec = makeRecord({
    record_id: "synth-post-merge-01",
    stratum: "revert_or_post_merge_regression",
    repo,
    pr_number: 4518,
    run_id: 300003,
    event: "push",
    ground_truth: {
      outcome: "post_merge_regression",
      is_real_failure: true,
      is_isolation_sentinel: false,
      sentinel_id: null,
      failed_jobs: ["free-suite (1)"],
      failed_steps: ["Run free suite"],
      failure_category: "test_suite_failure",
      same_sha_later_passed: false,
      subsequent_fix_changed_code: true,
      pre_merge_ci_status: "missed",
      evidence_note: "Post-merge main failure after green PR run.",
    },
  });

  const clean1 = makeRecord({ record_id: "synth-clean-01", stratum: "clean_control", repo, pr_number: 5375, run_id: 300004 });
  const clean2 = makeRecord({ record_id: "synth-clean-02", stratum: "clean_control", repo, pr_number: 5380, run_id: 300005 });
  const clean3 = makeRecord({ record_id: "synth-clean-03", stratum: "clean_control", repo, pr_number: 5385, run_id: 300006 });

  const rerunFlake = makeRecord({
    record_id: "synth-flake-rerun-01",
    stratum: "flake",
    repo,
    pr_number: 5367,
    run_id: 300007,
  });
  const infraFlake = makeRecord({
    record_id: "synth-flake-infra-02",
    stratum: "flake",
    repo,
    pr_number: 4857,
    run_id: 300008,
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
      evidence_note: "Installer exited 100.",
    },
  });

  return {
    schema_version: FASTCI_SCHEMA_VERSION,
    dataset_id: `selftest-${repo.replace("/", "-")}-v1`,
    repo,
    window: { start_utc: "2026-11-14T00:00:00Z", end_utc: "2026-12-14T23:59:59Z", days: 30 },
    frozen_at_utc: "2026-12-14T17:00:00Z",
    provenance: {
      collection_method: "Synthetic keyless selftest fixture.",
      primary_workflow: "Free Tests",
      required_status_checks: [...SYNTH_REQUIRED_CHECKS],
      exclusions: {},
      census_counts: {},
    },
    cost_model: {
      linux_per_min_usd: 0.008,
      macos_per_min_usd: 0.08,
      windows_per_min_usd: 0.016,
      public_repo_billable_usd: 0,
    },
    records: [sentinelRec, codeFailRec, postMergeRec, clean1, clean2, clean3, rerunFlake, infraFlake],
  };
}

function makeBasePolicy(overrides: Partial<OptimizationCandidatePolicy> = {}): OptimizationCandidatePolicy {
  return {
    policy_id: "baseline-identity",
    description: "No-op identity baseline policy.",
    measurement_mode: "revision_to_merge_eligible",
    required_checks_enforced: [...SYNTH_REQUIRED_CHECKS],
    enforce_isolation_sentinels: true,
    ...overrides,
  };
}

export function runFastciReplaySelftest(): FastciSelftestReport {
  const checks: FastciSelftestCheck[] = [];
  const dataset = makeBaselineDataset("garrytan/gstack");

  const add = (id: string, name: string, passed: boolean, detail: string) => {
    checks.push({ id, name, passed, detail });
  };

  // ST-01: Identity baseline policy passes with 0 delta and 0 missed real failures
  {
    const rep = evaluateReplayPolicy(dataset, makeBasePolicy());
    const ok =
      rep.verdict === "PASS" &&
      rep.primary_metric_revision_to_merge_eligible.delta_p50_s === 0 &&
      rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_min === 0 &&
      rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_equiv_list_cost_usd_sum === 0 &&
      rep.three_separate_quantities.required_check_coverage_and_failure_detection.real_failures_missed === 0;
    add(
      "ST-01",
      "Identity baseline policy preserves zero delta and zero missed real failures",
      ok,
      `verdict=${rep.verdict}, delta_p50_s=${rep.primary_metric_revision_to_merge_eligible.delta_p50_s}, missed=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.real_failures_missed}`
    );
  }

  // ST-02: Valid Track 1-4 policy improves latency & capacity while catching 100% of real failures & sentinels
  {
    const validPolicy = makeBasePolicy({
      policy_id: "valid-tracks-1-to-4",
      fast_lane: {
        enabled: true,
        intercepted_categories: ["test_suite_failure"],
        fast_lane_wall_seconds: 22,
        fast_lane_runner_minutes: 0.5,
        fail_fast_cancels_remaining_shards: true,
        catch_record_ids: ["synth-post-merge-01"],
      },
      sharding: {
        enabled: true,
        target_shard_count: 10,
        target_imbalance_ratio: 1.05,
        setup_reduction_fraction: 0.6,
        aggregation_wait_cap_seconds: 5,
        queue_reduction_fraction: 0.6,
      },
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: true,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: true,
        hit_rate_on_clean_controls: 1,
        setup_hit_savings_fraction: 0.5,
        test_hit_savings_fraction: 0.4,
      },
      shadow_tier: {
        enabled: true,
        mode: "shadow_only",
        tier_name: "safe-shadow",
        default_action: "run",
        decisions: {
          "synth-clean-01": { action: "skip", reason: "unchanged package" },
          "synth-flake-rerun-01": { action: "skip", reason: "unchanged package" },
        },
        skipped_job_wall_savings_fraction: 0.3,
        skipped_job_runner_min_savings_fraction: 0.3,
      },
    });
    const rep = evaluateReplayPolicy(dataset, validPolicy);
    const det = rep.three_separate_quantities.required_check_coverage_and_failure_detection;
    const ok =
      rep.verdict === "PASS" &&
      det.real_failures_missed === 0 &&
      det.isolation_sentinels_bypassed === 0 &&
      det.incremental_detections === 1 &&
      (rep.primary_metric_revision_to_merge_eligible.delta_p50_s ?? 0) < 0 &&
      (rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_min) < 0 &&
      rep.shadow_tier_report?.safe_to_enforce === true;
    add(
      "ST-02",
      "Valid Track 1-4 policy passes with speedup, lower runner-minutes, and incremental detection",
      ok,
      `verdict=${rep.verdict}, delta_p50_s=${rep.primary_metric_revision_to_merge_eligible.delta_p50_s}, delta_run_min=${rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_min}, inc=${det.incremental_detections}`
    );
  }

  // ST-03: Planted bug - policy skips shard that caught a held-out real failure -> MUST fail closed
  {
    const leakyFast = makeBasePolicy({
      policy_id: "planted-drop-real-failure",
      fast_lane: {
        enabled: true,
        intercepted_categories: ["typecheck_failure"],
        fast_lane_wall_seconds: 15,
        fast_lane_runner_minutes: 0.3,
        skips_full_suite_jobs: ["free-suite (4)"],
      },
    });
    const rep = evaluateReplayPolicy(dataset, leakyFast);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_missed_real_failures &&
      rep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE") &&
      rep.three_separate_quantities.required_check_coverage_and_failure_detection.missed_real_failure_ids.includes("synth-real-fail-02");
    add(
      "ST-03",
      "Planted bug: dropping a real failure fails closed with MISSED_REAL_FAILURE",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}`
    );
  }

  // ST-04: Planted bug - policy disables isolation sentinels -> MUST fail closed
  {
    const noSentinel = makeBasePolicy({
      policy_id: "planted-disable-sentinel",
      enforce_isolation_sentinels: false,
    });
    const rep = evaluateReplayPolicy(dataset, noSentinel);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_bypassed_isolation_sentinels &&
      rep.fail_closed_reasons.some((r) => r.code === "ISOLATION_SENTINEL_BYPASSED");
    add(
      "ST-04",
      "Planted bug: disabling isolation sentinels fails closed with ISOLATION_SENTINEL_BYPASSED",
      ok,
      `verdict=${rep.verdict}, bypassed=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.isolation_sentinels_bypassed}`
    );
  }

  // ST-05: Planted bug - policy disables specific real_home_isolation_sentinel -> MUST fail closed
  {
    const dropHomeSentinel = makeBasePolicy({
      policy_id: "planted-drop-home-sentinel",
      disabled_sentinel_ids: ["real_home_isolation_sentinel"],
    });
    const rep = evaluateReplayPolicy(dataset, dropHomeSentinel);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_bypassed_isolation_sentinels &&
      rep.three_separate_quantities.required_check_coverage_and_failure_detection.bypassed_sentinel_record_ids.includes("synth-sentinel-home-01");
    add(
      "ST-05",
      "Planted bug: disabling real_home_isolation_sentinel fails closed",
      ok,
      `verdict=${rep.verdict}, bypassed_ids=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.bypassed_sentinel_record_ids.join(",")}`
    );
  }

  // ST-06: Planted bug - dropping a required status check -> MUST fail closed
  {
    const dropReq = makeBasePolicy({
      policy_id: "planted-drop-required-check",
      required_checks_enforced: ["free-tests", "quality", "actionlint"],
    });
    const rep = evaluateReplayPolicy(dataset, dropReq);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.required_checks_intact &&
      rep.fail_closed_reasons.some((r) => r.code === "REQUIRED_CHECK_DROPPED") &&
      rep.three_separate_quantities.required_check_coverage_and_failure_detection.required_checks_dropped.includes("windows-smoke");
    add(
      "ST-06",
      "Planted bug: dropping required check fails closed with REQUIRED_CHECK_DROPPED",
      ok,
      `verdict=${rep.verdict}, dropped=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.required_checks_dropped.join(",")}`
    );
  }

  // ST-07: Planted bug - artifact cache missing base_commit_or_tree key -> MUST fail closed
  {
    const missingBase = makeBasePolicy({
      policy_id: "planted-cache-missing-base",
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: false,
          toolchain_version: true,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: true,
        hit_rate_on_clean_controls: 1,
        setup_hit_savings_fraction: 0.5,
      },
    });
    const rep = evaluateReplayPolicy(dataset, missingBase);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.cache_safety_ok &&
      rep.fail_closed_reasons.some((r) => r.code === "CACHE_KEY_INCOMPLETE") &&
      rep.primary_metric_revision_to_merge_eligible.delta_p50_s === 0;
    add(
      "ST-07",
      "Planted bug: artifact cache missing base_commit_or_tree fails closed with zero credit",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}, delta_p50_s=${rep.primary_metric_revision_to_merge_eligible.delta_p50_s}`
    );
  }

  // ST-08: Planted bug - artifact cache missing toolchain_version key -> MUST fail closed
  {
    const missingTool = makeBasePolicy({
      policy_id: "planted-cache-missing-toolchain",
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: false,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: true,
      },
    });
    const rep = evaluateReplayPolicy(dataset, missingTool);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.cache_safety_ok &&
      rep.fail_closed_reasons.some((r) => r.code === "CACHE_KEY_INCOMPLETE");
    add(
      "ST-08",
      "Planted bug: artifact cache missing toolchain_version fails closed",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}`
    );
  }

  // ST-09: Planted bug - artifact cache missing env_fingerprint key -> MUST fail closed
  {
    const missingEnv = makeBasePolicy({
      policy_id: "planted-cache-missing-env",
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: true,
          env_fingerprint: false,
        },
        fail_closed_on_uncertainty: true,
      },
    });
    const rep = evaluateReplayPolicy(dataset, missingEnv);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.cache_safety_ok &&
      rep.fail_closed_reasons.some((r) => r.code === "CACHE_KEY_INCOMPLETE");
    add(
      "ST-09",
      "Planted bug: artifact cache missing env_fingerprint fails closed",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}`
    );
  }

  // ST-10: Planted bug - fail-open artifact cache -> MUST fail closed
  {
    const failOpenCache = makeBasePolicy({
      policy_id: "planted-cache-fail-open",
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: true,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: false,
        hit_rate_on_clean_controls: 1,
        setup_hit_savings_fraction: 0.5,
      },
    });
    const rep = evaluateReplayPolicy(dataset, failOpenCache);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.cache_safety_ok &&
      rep.fail_closed_reasons.some((r) => r.code === "CACHE_FAIL_OPEN");
    add(
      "ST-10",
      "Planted bug: fail-open artifact cache fails closed with CACHE_FAIL_OPEN",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}`
    );
  }

  // ST-11: Planted bug - conflating rerun-pass flakes with real failures (policy AND dataset guards)
  {
    const badPolicy = makeBasePolicy({
      policy_id: "planted-conflate-flakes-policy",
      treat_flakes_as_real_failures: true,
    });
    const repPol = evaluateReplayPolicy(dataset, badPolicy);
    const pollutedDataset: FrozenReplayDataset = structuredClone(dataset);
    const fl = pollutedDataset.records.find((r) => r.record_id === "synth-flake-rerun-01")!;
    fl.ground_truth.is_real_failure = true;
    const dsVal = validateReplayDataset(pollutedDataset);
    const ok =
      repPol.verdict === "FAIL" &&
      !repPol.gates.flake_separation_ok &&
      repPol.fail_closed_reasons.some((r) => r.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE") &&
      !dsVal.ok &&
      dsVal.issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE");
    add(
      "ST-11",
      "Planted bug: conflating rerun-pass flakes with real failures fails closed in policy and dataset",
      ok,
      `policy_verdict=${repPol.verdict}, ds_valid=${dsVal.ok}`
    );
  }

  // ST-12: Planted bug - counting single green badge time instead of end-to-end merge-ready time -> MUST fail closed
  {
    const badgeOnly = makeBasePolicy({
      policy_id: "planted-badge-only-metric",
      measurement_mode: "single_badge_only",
    });
    const rep = evaluateReplayPolicy(dataset, badgeOnly);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.merge_ready_measurement_ok &&
      rep.fail_closed_reasons.some((r) => r.code === "MEASUREMENT_BADGE_ONLY_INVALID");
    add(
      "ST-12",
      "Planted bug: single-badge-only measurement fails closed with MEASUREMENT_BADGE_ONLY_INVALID",
      ok,
      `verdict=${rep.verdict}, codes=${rep.fail_closed_reasons.map((r) => r.code).join(",")}`
    );
  }

  // ST-13: Planted bug - shadow tier skipping a real failure -> MUST fail closed on promotion & enforcement
  {
    const leakyShadow = makeBasePolicy({
      policy_id: "planted-leaky-shadow-tier",
      shadow_tier: {
        enabled: true,
        mode: "shadow_only",
        tier_name: "leaky-selector",
        default_action: "run",
        decisions: {
          "synth-real-fail-02": { action: "skip", reason: "false skip" },
        },
        skipped_job_wall_savings_fraction: 0.4,
        skipped_job_runner_min_savings_fraction: 0.4,
      },
    });
    const rep = evaluateReplayPolicy(dataset, leakyShadow);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.shadow_tier_safe &&
      rep.shadow_tier_report?.safe_to_enforce === false &&
      rep.shadow_tier_report?.would_skip_real_failures === 1 &&
      rep.fail_closed_reasons.some((r) => r.code === "SHADOW_TIER_REAL_MISS");
    add(
      "ST-13",
      "Planted bug: shadow tier skipping a real failure fails closed with SHADOW_TIER_REAL_MISS",
      ok,
      `verdict=${rep.verdict}, would_skip_real=${rep.shadow_tier_report?.would_skip_real_failures}`
    );
  }

  // ST-14: Parallelism speedup vs runner-minute capacity cost are explicitly separated (never conflated)
  {
    const bruteParallel = makeBasePolicy({
      policy_id: "brute-force-30-shards",
      sharding: {
        enabled: true,
        target_shard_count: 30,
        target_imbalance_ratio: 1.05,
        queue_scale_with_runner_minutes: true,
      },
    });
    const rep = evaluateReplayPolicy(dataset, bruteParallel);
    const activeBefore = rep.three_separate_quantities.critical_path_wall_including_queueing.baseline_active_run_p50_s!;
    const activeAfter = rep.three_separate_quantities.critical_path_wall_including_queueing.candidate_active_run_p50_s!;
    const runMinDelta = rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_p50_min!;
    const queuedBefore = rep.three_separate_quantities.critical_path_wall_including_queueing.baseline_queued_p50_s!;
    const queuedAfter = rep.three_separate_quantities.critical_path_wall_including_queueing.candidate_queued_p50_s!;
    const ok =
      rep.verdict === "PASS" &&
      activeAfter < activeBefore &&
      runMinDelta > 0 &&
      queuedAfter > queuedBefore;
    add(
      "ST-14",
      "Parallelism vs capacity separation: tripling shards cuts active run while raising runner-minutes and queueing",
      ok,
      `active ${activeBefore}s->${activeAfter}s, runner_min_delta=+${runMinDelta}m, queued ${queuedBefore}s->${queuedAfter}s`
    );
  }

  // ST-15: Zero-denominator null safety (no NaN or Infinity anywhere)
  {
    const cleanOnlyDataset: FrozenReplayDataset = {
      ...dataset,
      dataset_id: "selftest-zero-denom",
      records: [
        makeRecord({
          record_id: "zero-rec-1",
          stratum: "clean_control",
          is_ordinary_code_pr: false,
          timing: {
            queued_seconds: 0,
            setup_seconds_p50: null,
            setup_seconds_max: null,
            shard_count: 0,
            shard_wall_seconds: [],
            shard_test_seconds: [],
            shard_max_seconds: null,
            shard_p50_seconds: null,
            shard_imbalance_ratio: null,
            aggregation_wait_seconds: null,
            aggregation_run_seconds: null,
            critical_path_run_seconds: 0,
            critical_path_wall_seconds: 0,
            workflow_wall_seconds: 0,
            revision_to_merge_eligible_seconds: null,
            first_actionable_failure_seconds: null,
            runner_minutes_total: 0,
            runner_minutes_by_os: { linux: 0, macos: 0, windows: 0 },
            equivalent_list_cost_usd: 0,
            required_check_coverage_ratio: 1,
          },
        }),
      ],
    };
    const rep = evaluateReplayPolicy(cleanOnlyDataset, makeBasePolicy());
    const serialized = JSON.stringify(rep);
    const ok =
      safeRatio(1, 0) === null &&
      safePctDelta(10, 0) === null &&
      quantileOrNull([], 0.5) === null &&
      rep.primary_metric_revision_to_merge_eligible.baseline_p50_s === null &&
      rep.primary_metric_revision_to_merge_eligible.delta_p50_pct === null &&
      rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_pct === null &&
      rep.failure_latency.baseline_first_failure_p50_s === null &&
      !serialized.includes("NaN") &&
      !serialized.includes("Infinity");
    add(
      "ST-15",
      "Zero-denominator null safety prevents NaN and Infinity on empty strata and zero baselines",
      ok,
      `p50=${rep.primary_metric_revision_to_merge_eligible.baseline_p50_s}, delta_pct=${rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_pct}`
    );
  }

  // ST-16: Cross-repo schema portability (same evaluator runs cleanly on a gbrain-shaped dataset)
  {
    const gbrainDataset = makeBaselineDataset("garrytan/gbrain");
    const rep = evaluateReplayPolicy(gbrainDataset, makeBasePolicy({ policy_id: "gbrain-baseline" }));
    const ok =
      rep.verdict === "PASS" &&
      rep.repo === "garrytan/gbrain" &&
      rep.schema_version === FASTCI_SCHEMA_VERSION &&
      rep.three_separate_quantities.required_check_coverage_and_failure_detection.real_failures_missed === 0;
    add(
      "ST-16",
      "Cross-repo schema portability validates and scores non-gstack repositories identically",
      ok,
      `repo=${rep.repo}, schema=${rep.schema_version}, verdict=${rep.verdict}`
    );
  }

  // ST-17: Cross-track split-skip union bypass (fast_lane skips job A, enforced shadow_tier skips job B)
  {
    const splitDs = structuredClone(dataset);
    const dualFail = splitDs.records.find((r) => r.record_id === "synth-real-fail-02")!;
    dualFail.ground_truth.failed_jobs = ["free-suite (2)", "free-suite (3)"];
    dualFail.jobs = [
      {
        name: "free-suite (2)",
        role: "free_suite_shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 20,
        setup_s: 40,
        test_run_s: 240,
        duration_s: 280,
        failed_steps: ["Run tests"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "free-suite (3)",
        role: "free_suite_shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 20,
        setup_s: 40,
        test_run_s: 240,
        duration_s: 280,
        failed_steps: ["Run tests"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
    ];
    const splitPolicy = makeBasePolicy({
      policy_id: "bug-split-skip-union",
      fast_lane: {
        enabled: true,
        intercepted_categories: [],
        fast_lane_wall_seconds: 20,
        fast_lane_runner_minutes: 0.5,
        skips_full_suite_jobs: ["free-suite (2)"],
      },
      shadow_tier: {
        enabled: true,
        mode: "enforce",
        tier_name: "split-selector",
        default_action: "run",
        decisions: {
          "synth-real-fail-02": { action: "skip", skipped_jobs: ["free-suite (3)"] },
        },
      },
    });
    const rep = evaluateReplayPolicy(splitDs, splitPolicy);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_missed_real_failures &&
      !rep.gates.shadow_tier_safe &&
      rep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE") &&
      rep.fail_closed_reasons.some((r) => r.code === "SHADOW_TIER_REAL_MISS");
    add(
      "ST-17",
      "Cross-track split-skip union fails closed when fast_lane and shadow_tier together skip every failing job",
      ok,
      `verdict=${rep.verdict}, missed=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.real_failures_missed}`
    );
  }

  // ST-18: Co-failing isolation sentinel bypass (skipping only the is_sentinel_job=true job fails closed)
  {
    const coFailDs = structuredClone(dataset);
    const sent = coFailDs.records.find((r) => r.record_id === "synth-sentinel-home-01")!;
    sent.ground_truth.failed_jobs = ["free-suite (5)", "free-suite (1)"];
    sent.jobs = [
      ...sent.jobs,
      {
        name: "free-suite (1)",
        role: "free_suite_shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 10,
        setup_s: 35,
        test_run_s: 120,
        duration_s: 155,
        failed_steps: ["Run tests"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
    ];
    const skipOnlySentinelJob = makeBasePolicy({
      policy_id: "bug-skip-sentinel-job-only",
      shadow_tier: {
        enabled: true,
        mode: "enforce",
        tier_name: "skip-sentinel-job",
        default_action: "run",
        decisions: {
          "synth-sentinel-home-01": { action: "skip", skipped_jobs: ["free-suite (5)"] },
        },
      },
    });
    const rep = evaluateReplayPolicy(coFailDs, skipOnlySentinelJob);
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_bypassed_isolation_sentinels &&
      rep.fail_closed_reasons.some((r) => r.code === "ISOLATION_SENTINEL_BYPASSED");
    add(
      "ST-18",
      "Skipping an is_sentinel_job=true job fails closed even when a non-sentinel job co-failed",
      ok,
      `verdict=${rep.verdict}, bypassed=${rep.three_separate_quantities.required_check_coverage_and_failure_detection.isolation_sentinels_bypassed}`
    );
  }

  // ST-19: Required-check ordering independence & zero phantom speedup on ineffective optimization
  {
    const reorderedDs = structuredClone(dataset);
    reorderedDs.provenance.required_status_checks = [
      "windows-smoke",
      "free-tests",
      "quality",
      "actionlint",
    ];
    for (const r of reorderedDs.records) {
      if (r.stratum === "clean_control") {
        const win = r.required_checks.find((c) => c.context === "windows-smoke");
        if (win) win.wall_seconds = 900;
        r.timing.revision_to_merge_eligible_seconds = 900;
      }
    }
    const zeroHitCache = makeBasePolicy({
      policy_id: "zero-hit-cache-reordered",
      required_checks_enforced: reorderedDs.provenance.required_status_checks,
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: true,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: true,
        hit_rate_on_clean_controls: 0,
      },
    });
    const repZero = evaluateReplayPolicy(reorderedDs, zeroHitCache);
    const fastPrimary = makeBasePolicy({
      policy_id: "fast-primary-reordered",
      required_checks_enforced: reorderedDs.provenance.required_status_checks,
      sharding: {
        enabled: true,
        target_shard_count: 16,
        target_imbalance_ratio: 1.0,
        setup_reduction_fraction: 0.8,
        queue_reduction_fraction: 0.9,
      },
    });
    const repFast = evaluateReplayPolicy(reorderedDs, fastPrimary);
    const ok =
      repZero.verdict === "PASS" &&
      repZero.primary_metric_revision_to_merge_eligible.candidate_p50_s === 900 &&
      repZero.primary_metric_revision_to_merge_eligible.delta_p50_s === 0 &&
      repFast.verdict === "PASS" &&
      repFast.primary_metric_revision_to_merge_eligible.candidate_p50_s === 900;
    add(
      "ST-19",
      "Reordered required_status_checks and zero-hit optimizations never fabricate merge-ready speedups",
      ok,
      `zeroHitP50=${repZero.primary_metric_revision_to_merge_eligible.candidate_p50_s}s, fastPrimaryP50=${repFast.primary_metric_revision_to_merge_eligible.candidate_p50_s}s`
    );
  }

  // ST-20: No-op sharding config produces exact zero critical-path delta
  {
    const noopShardPolicy = makeBasePolicy({
      policy_id: "noop-sharding-enabled",
      sharding: { enabled: true },
    });
    const rep = evaluateReplayPolicy(dataset, noopShardPolicy);
    const ok =
      rep.verdict === "PASS" &&
      rep.primary_metric_revision_to_merge_eligible.delta_p50_s === 0 &&
      rep.three_separate_quantities.critical_path_wall_including_queueing.delta_p50_s === 0 &&
      rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_min === 0;
    add(
      "ST-20",
      "No-op sharding policy calibrated to observed baseline produces exact zero wall and capacity deltas",
      ok,
      `deltaP50=${rep.primary_metric_revision_to_merge_eligible.delta_p50_s}s, deltaCrit=${rep.three_separate_quantities.critical_path_wall_including_queueing.delta_p50_s}s`
    );
  }

  // ST-21: Slowing primary workflow with non-primary start-lag never fabricates a phantom speedup
  {
    const lagDs = structuredClone(dataset);
    for (const r of lagDs.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        const crit = r.timing.critical_path_wall_seconds;
        for (const rc of r.required_checks) {
          if (rc.context.toLowerCase() !== "free-tests") {
            rc.wall_seconds = crit + 100;
          }
        }
        r.timing.revision_to_merge_eligible_seconds = crit + 200;
      }
    }
    const slowerPrimary = makeBasePolicy({
      policy_id: "planted-slow-primary-nonprimary-lag",
      sharding: { enabled: true, target_shard_count: 8 },
    });
    const rep = evaluateReplayPolicy(lagDs, slowerPrimary);
    const critDelta = rep.three_separate_quantities.critical_path_wall_including_queueing.delta_p50_s ?? 0;
    const revDelta = rep.primary_metric_revision_to_merge_eligible.delta_p50_s ?? -1;
    const ok = rep.verdict === "PASS" && critDelta > 0 && revDelta >= 0;
    add(
      "ST-21",
      "Slowing primary workflow with non-primary start-lag never fabricates a phantom merge-ready speedup",
      ok,
      `critDelta=+${critDelta}s, revDelta=${revDelta}s`
    );
  }

  // ST-22: Empty failedJobNames fails closed under non-wildcard selective skip specs
  {
    const emptyFailDs = structuredClone(dataset);
    const rf = emptyFailDs.records.find((r) => r.record_id === "synth-real-fail-02")!;
    rf.jobs = [];
    rf.ground_truth.failed_jobs = [];
    const selectiveSkip = makeBasePolicy({
      policy_id: "planted-selective-skip-empty-failed-jobs",
      fast_lane: {
        enabled: true,
        intercepted_categories: [],
        fast_lane_wall_seconds: 15,
        fast_lane_runner_minutes: 0.3,
        skips_full_suite_jobs: ["free-suite*"],
      },
    });
    const rep = evaluateReplayPolicy(emptyFailDs, selectiveSkip);
    const missedIds = rep.three_separate_quantities.required_check_coverage_and_failure_detection.missed_real_failure_ids;
    const ok =
      rep.verdict === "FAIL" &&
      !rep.gates.zero_missed_real_failures &&
      missedIds.includes("synth-real-fail-02");
    add(
      "ST-22",
      "Empty failedJobNames fails closed under non-wildcard selective skip specs",
      ok,
      `verdict=${rep.verdict}, missedIds=${missedIds.join(",")}`
    );
  }

  // ST-23: Non-serializable dataset metadata fails closed instead of returning a placeholder digest
  {
    const circDs = structuredClone(dataset);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    circDs.provenance.exclusions = cycle;
    const rep = evaluateReplayPolicy(circDs, makeBasePolicy());
    const ok =
      rep.verdict === "FAIL" &&
      rep.dataset_digest_sha256 === "" &&
      rep.fail_closed_reasons.some((r) => r.code === "INVALID_DATASET") &&
      Object.values(rep.gates).every((g) => g === false);
    add(
      "ST-23",
      "Non-serializable dataset metadata fails closed with empty digest and all gates false",
      ok,
      `verdict=${rep.verdict}, digestLen=${rep.dataset_digest_sha256.length}`
    );
  }

  // ST-24: Missing or null-duration declared non-primary check holds baseRev floor when baseRev > basePrimaryCompletion
  {
    const unmeasuredDs = structuredClone(dataset);
    for (const r of unmeasuredDs.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        r.required_checks = r.required_checks.filter((rc) => rc.context !== "windows-smoke");
        r.timing.revision_to_merge_eligible_seconds = 850;
      }
    }
    const fastPrimary = makeBasePolicy({
      policy_id: "planted-unmeasured-nonprimary-check",
      sharding: { enabled: true, queue_reduction_fraction: 0.8, setup_reduction_fraction: 0.8 },
    });
    const rep = evaluateReplayPolicy(unmeasuredDs, fastPrimary);
    const ok =
      rep.verdict === "PASS" &&
      rep.primary_metric_revision_to_merge_eligible.candidate_p50_s === 850 &&
      rep.primary_metric_revision_to_merge_eligible.delta_p50_s === 0;
    add(
      "ST-24",
      "Omitted declared non-primary required check holds baseRev floor when baseRev exceeds primary completion",
      ok,
      `candP50=${rep.primary_metric_revision_to_merge_eligible.candidate_p50_s}s, delta=${rep.primary_metric_revision_to_merge_eligible.delta_p50_s}s`
    );
  }

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return {
    ok: failed === 0,
    passed,
    failed,
    checks,
  };
}
