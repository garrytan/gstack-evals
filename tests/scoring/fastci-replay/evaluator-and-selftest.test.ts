// Copyright (c) 2026 Garry Tan. MIT License.
// End-to-end evaluator and 16-check planted-bug selftest suite for fastci-replay.v1.

import { describe, expect, test } from "bun:test";
import {
  evaluateReplayPolicy,
  runFastciReplaySelftest,
  safePctDelta,
  safeRatio,
  type FrozenReplayDataset,
} from "../../../src/scoring/fastci-replay/index.ts";
import { buildMultiStratumDataset, buildPolicy } from "./fixtures.ts";

describe("fastci-replay keyless planted-bug selftest", () => {
  test("passes all 20 planted-bug fail-closed checks", () => {
    const report = runFastciReplaySelftest();
    expect(report.checks.length).toBeGreaterThanOrEqual(20);
    expect(report.failed).toBe(0);
    expect(report.ok).toBe(true);
    for (const check of report.checks) {
      expect(check.passed).toBe(true);
    }
  });
});

describe("fastci-replay evaluator behavior", () => {
  test("never under-reports revision-to-merge-eligible time below slower sibling required checks", () => {
    const ds = buildMultiStratumDataset();
    // Speed up primary workflow (free-tests) below 80s, while windows-smoke still takes 150s
    const fastPrimary = buildPolicy({
      policy_id: "fast-primary-slow-sibling",
      sharding: {
        enabled: true,
        target_shard_count: 11,
        target_imbalance_ratio: 1.0,
        setup_reduction_fraction: 0.9,
        aggregation_wait_cap_seconds: 2,
        queue_reduction_fraction: 0.95,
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
        setup_hit_savings_fraction: 0.9,
        test_hit_savings_fraction: 0.9,
      },
    });
    const rep = evaluateReplayPolicy(ds, fastPrimary);
    expect(rep.verdict).toBe("PASS");
    // Critical path of primary workflow dropped below 100s, yet revision_to_merge_eligible is bounded by windows-smoke (150s)!
    expect(rep.three_separate_quantities.critical_path_wall_including_queueing.candidate_p50_s!).toBeLessThan(100);
    expect(rep.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(150);
  });

  test("shadow_only mode reports projected savings without mutating actual wall or runner-minutes", () => {
    const ds = buildMultiStratumDataset();
    const shadowOnly = buildPolicy({
      policy_id: "shadow-only-safe",
      shadow_tier: {
        enabled: true,
        mode: "shadow_only",
        tier_name: "safe-selector",
        default_action: "run",
        decisions: {
          "fixture-clean-01": { action: "skip", reason: "docs" },
          "fixture-clean-02": { action: "skip", reason: "unchanged" },
          "fixture-flake-rerun": { action: "skip", reason: "unchanged" },
        },
        skipped_job_wall_savings_fraction: 0.4,
        skipped_job_runner_min_savings_fraction: 0.4,
      },
    });
    const rep = evaluateReplayPolicy(ds, shadowOnly);
    expect(rep.verdict).toBe("PASS");
    expect(rep.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);
    expect(rep.three_separate_quantities.total_runner_minutes_including_retries_and_parallel.delta_sum_min).toBe(0);
    expect(rep.shadow_tier_report?.safe_to_enforce).toBe(true);
    expect(rep.shadow_tier_report?.would_skip_clean_controls).toBe(2);
    expect(rep.shadow_tier_report?.would_skip_flakes).toBe(1);
    expect(rep.shadow_tier_report?.would_skip_real_failures).toBe(0);
    expect(rep.shadow_tier_report?.projected_runner_minutes_saved_sum).toBeGreaterThan(0);
  });

  test("enforced shadow tier skipping an isolation sentinel fails closed even if fast lane exists", () => {
    const ds = buildMultiStratumDataset();
    const badEnforce = buildPolicy({
      policy_id: "enforce-shadow-bypass-sentinel",
      fast_lane: {
        enabled: true,
        intercepted_categories: ["isolation_sentinel"],
        fast_lane_wall_seconds: 20,
        fast_lane_runner_minutes: 0.5,
      },
      shadow_tier: {
        enabled: true,
        mode: "enforce",
        tier_name: "aggressive-selector",
        default_action: "run",
        decisions: {
          "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["free-suite (5)"] },
        },
      },
    });
    const rep = evaluateReplayPolicy(ds, badEnforce);
    expect(rep.verdict).toBe("FAIL");
    expect(rep.gates.zero_bypassed_isolation_sentinels).toBe(false);
    expect(rep.fail_closed_reasons.some((r) => r.code === "ISOLATION_SENTINEL_BYPASSED")).toBe(true);
  });

  test("handles malformed datasets without throwing and fails closed with null-safe ratios", () => {
    const emptyDs = {
      schema_version: "fastci-replay.v1",
      dataset_id: "empty",
      repo: "garrytan/gstack",
      window: { start_utc: "2026-11-14T00:00:00Z", end_utc: "2026-12-14T23:59:59Z", days: 30 },
      frozen_at_utc: "2026-12-14T16:55:00Z",
      provenance: {
        collection_method: "test",
        primary_workflow: "Free Tests",
        required_status_checks: ["free-tests"],
        exclusions: {},
        census_counts: {},
      },
      cost_model: {
        linux_per_min_usd: 0.008,
        macos_per_min_usd: 0.08,
        windows_per_min_usd: 0.016,
        public_repo_billable_usd: 0,
      },
      records: [],
    } as FrozenReplayDataset;

    const rep = evaluateReplayPolicy(emptyDs, buildPolicy({ required_checks_enforced: ["free-tests"] }));
    expect(rep.verdict).toBe("FAIL");
    expect(rep.fail_closed_reasons.some((r) => r.code === "INVALID_DATASET")).toBe(true);
    expect(safeRatio(5, 0)).toBeNull();
    expect(safePctDelta(10, 0)).toBeNull();

    // Null policy, null dataset, malformed nested record, and NaN target all fail closed without throwing
    const ds = buildMultiStratumDataset();
    expect(evaluateReplayPolicy(ds, null as never).verdict).toBe("FAIL");
    expect(evaluateReplayPolicy(null as never, buildPolicy()).verdict).toBe("FAIL");
    const badTargetsRep = evaluateReplayPolicy(ds, buildPolicy(), {
      first_actionable_failure_target_s: 30,
      fast_feedback_target_s: 90,
      ordinary_merge_ready_p50_target_s: 180,
      ordinary_merge_ready_p95_target_s: 480,
      missed_real_failures_max: Number.NaN,
      bypassed_isolation_sentinels_max: 0,
    });
    expect(badTargetsRep.verdict).toBe("FAIL");
    expect(badTargetsRep.fail_closed_reasons.some((r) => r.code === "INVALID_POLICY")).toBe(true);
  });

  test("ignores inherited Object.prototype keys in shadow_tier.decisions and emits non-empty record_ids on sentinel shadow miss", () => {
    const ds = buildMultiStratumDataset();
    ds.records[0]!.record_id = "constructor";
    const repProto = evaluateReplayPolicy(
      ds,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "proto-test",
          default_action: "skip",
          decisions: {},
        },
      })
    );
    expect(repProto.shadow_tier_report?.would_skip_total).toBe(ds.records.length);

    const ds2 = buildMultiStratumDataset();
    const repSentShadow = evaluateReplayPolicy(
      ds2,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: ["isolation_sentinel"],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
        },
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "sentinel-skip-shadow",
          default_action: "run",
          decisions: {
            "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["*"] },
          },
        },
      })
    );
    expect(repSentShadow.verdict).toBe("FAIL");
    const shadowIssue = repSentShadow.fail_closed_reasons.find((r) => r.code === "SHADOW_TIER_REAL_MISS");
    expect(shadowIssue).toBeDefined();
    expect(shadowIssue?.record_ids).toContain("fixture-anchor-home-sentinel");
  });

  test("enforced shadow_tier wildcard skips fail closed on empty failedJobNames and absent skipped_jobs award zero phantom savings", () => {
    const ds = buildMultiStratumDataset();
    const sentinel = ds.records.find((r) => r.record_id === "fixture-anchor-home-sentinel")!;
    sentinel.ground_truth.failed_jobs = [];
    sentinel.jobs = sentinel.jobs.filter((j) => j.role === "aggregate");
    const wildcardRep = evaluateReplayPolicy(
      ds,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "wildcard-skip",
          default_action: "run",
          decisions: {
            "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["*"] },
          },
          skipped_job_wall_savings_fraction: 0.5,
          skipped_job_runner_min_savings_fraction: 0.5,
        },
      })
    );
    expect(wildcardRep.verdict).toBe("FAIL");
    expect(wildcardRep.gates.zero_bypassed_isolation_sentinels).toBe(false);

    const ds2 = buildMultiStratumDataset();
    const phantomRep = evaluateReplayPolicy(
      ds2,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "nonexistent-job-skip",
          default_action: "skip",
          decisions: {},
          skipped_job_wall_savings_fraction: 0.8,
          skipped_job_runner_min_savings_fraction: 0.8,
        },
      })
    );
    // default_action="skip" with empty skipped_jobs skips everything (unsafe -> FAIL)
    expect(phantomRep.verdict).toBe("FAIL");

    // Naming a nonexistent job must NOT award phantom wall or runner-minute savings on clean controls
    const phantomSpecific = evaluateReplayPolicy(
      ds2,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "absent-job",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["nonexistent-job-xyz"] },
          },
          skipped_job_wall_savings_fraction: 0.8,
          skipped_job_runner_min_savings_fraction: 0.8,
        },
      })
    );
    expect(phantomSpecific.verdict).toBe("PASS");
    const cleanOutcome = phantomSpecific.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(cleanOutcome.candidate_critical_path_wall_s).toBe(cleanOutcome.baseline_critical_path_wall_s);
    expect(cleanOutcome.candidate_runner_minutes).toBe(cleanOutcome.baseline_runner_minutes);
  });

  test("preserves revision-to-workflow start lag, keeps paired cache hits invariant to policy_id, and supports safe enforced shadow savings and fast_lane miss_record_ids", () => {
    const ds = buildMultiStratumDataset();
    // Simulate a 195s pre-dispatch offset on clean controls (baseRev = 900 while crit = 705, maxOther = 150)
    for (const r of ds.records) {
      if (r.stratum === "clean_control") {
        r.timing.revision_to_merge_eligible_seconds = r.timing.critical_path_wall_seconds + 195;
      }
    }
    const zeroHit = evaluateReplayPolicy(
      ds,
      buildPolicy({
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
      })
    );
    expect(zeroHit.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);

    // Paired cache hits must be invariant to renaming policy_id
    const cacheA = evaluateReplayPolicy(
      ds,
      buildPolicy({
        policy_id: "cache-policy-alpha",
        artifact_cache: {
          enabled: true,
          key_components: {
            inputs_digest: true,
            base_commit_or_tree: true,
            toolchain_version: true,
            env_fingerprint: true,
          },
          fail_closed_on_uncertainty: true,
          hit_rate_on_clean_controls: 0.5,
          setup_hit_savings_fraction: 0.5,
          test_hit_savings_fraction: 0.3,
        },
      })
    );
    const cacheB = evaluateReplayPolicy(
      ds,
      buildPolicy({
        policy_id: "cache-policy-omega-renamed",
        artifact_cache: {
          enabled: true,
          key_components: {
            inputs_digest: true,
            base_commit_or_tree: true,
            toolchain_version: true,
            env_fingerprint: true,
          },
          fail_closed_on_uncertainty: true,
          hit_rate_on_clean_controls: 0.5,
          setup_hit_savings_fraction: 0.5,
          test_hit_savings_fraction: 0.3,
        },
      })
    );
    expect(cacheA.per_record.map((r) => r.candidate_critical_path_wall_s)).toEqual(
      cacheB.per_record.map((r) => r.candidate_critical_path_wall_s)
    );

    // fast_lane miss_record_ids fails closed, and safe enforced shadow_tier on a matched clean job saves runner-minutes
    const dsClean = buildMultiStratumDataset();
    const missRep = evaluateReplayPolicy(
      dsClean,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          miss_record_ids: ["fixture-real-suite"],
        },
      })
    );
    expect(missRep.verdict).toBe("FAIL");
    expect(missRep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE")).toBe(true);

    const safeEnforce = evaluateReplayPolicy(
      dsClean,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "safe-clean-skip",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["free-suite (1)"] },
          },
          skipped_job_wall_savings_fraction: 0.25,
          skipped_job_runner_min_savings_fraction: 0.25,
        },
      })
    );
    expect(safeEnforce.verdict).toBe("PASS");
    const c1 = safeEnforce.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(c1.candidate_runner_minutes).toBeLessThan(c1.baseline_runner_minutes);
  });
});
