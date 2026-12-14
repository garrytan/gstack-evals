// Copyright (c) 2026 Garry Tan. MIT License.
// End-to-end evaluator and 24-check planted-bug selftest suite for fastci-replay.v1.

import { describe, expect, test } from "bun:test";
import {
  evaluateReplayPolicy,
  quantile2OrNull,
  quantileOrNull,
  runFastciReplaySelftest,
  safePctDelta,
  safeRatio,
  type FrozenReplayDataset,
} from "../../../src/scoring/fastci-replay/index.ts";
import { buildMultiStratumDataset, buildPolicy } from "./fixtures.ts";

describe("fastci-replay keyless planted-bug selftest", () => {
  test("passes all 24 planted-bug fail-closed checks", () => {
    const report = runFastciReplaySelftest();
    expect(report.checks.length).toBeGreaterThanOrEqual(24);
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

  test("preserves non-primary start-lag so slowing primary workflow never fabricates a phantom speedup", () => {
    const ds = buildMultiStratumDataset();
    for (const r of ds.records) {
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
    const slowerPrimary = buildPolicy({
      policy_id: "slower-9-shards",
      sharding: {
        enabled: true,
        target_shard_count: 9,
      },
    });
    const rep = evaluateReplayPolicy(ds, slowerPrimary);
    expect(rep.verdict).toBe("PASS");
    expect(rep.three_separate_quantities.critical_path_wall_including_queueing.candidate_p50_s!).toBeGreaterThan(
      rep.three_separate_quantities.critical_path_wall_including_queueing.baseline_p50_s!
    );
    expect(rep.primary_metric_revision_to_merge_eligible.delta_p50_s!).toBeGreaterThanOrEqual(0);
    expect(rep.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(905);

    const muchSlowerPrimary = buildPolicy({
      policy_id: "much-slower-5-shards",
      sharding: {
        enabled: true,
        target_shard_count: 5,
      },
    });
    const repSlow = evaluateReplayPolicy(ds, muchSlowerPrimary);
    expect(repSlow.verdict).toBe("PASS");
    expect(repSlow.primary_metric_revision_to_merge_eligible.delta_p50_s!).toBeGreaterThan(0);
  });

  test("stays continuous when primary required check wall_seconds is below critical_path_wall_seconds", () => {
    const ds = buildMultiStratumDataset();
    for (const r of ds.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        r.timing.queued_seconds = 180;
        r.timing.critical_path_run_seconds = 420;
        r.timing.critical_path_wall_seconds = 600;
        r.timing.workflow_wall_seconds = 600;
        r.timing.revision_to_merge_eligible_seconds = 600;
        for (const rc of r.required_checks) {
          if (rc.context.toLowerCase() === "free-tests") rc.wall_seconds = 120;
          else if (rc.context.toLowerCase() === "windows-smoke") rc.wall_seconds = 140;
          else rc.wall_seconds = 40;
        }
      }
    }
    const fasterPrimary = buildPolicy({
      policy_id: "faster-100s",
      sharding: {
        enabled: true,
        queue_reduction_fraction: 0.5,
      },
    });
    const rep = evaluateReplayPolicy(ds, fasterPrimary);
    expect(rep.verdict).toBe("PASS");
    expect(rep.three_separate_quantities.critical_path_wall_including_queueing.candidate_p50_s).toBe(510);
    expect(rep.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(510);
    expect(rep.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(-90);
  });

  test("fails closed on empty failedJobNames under any non-wildcard selective skip spec and handles startup_failure and missing job rows", () => {
    const ds = buildMultiStratumDataset();
    const emptyFail = ds.records.find((r) => r.record_id === "fixture-real-suite")!;
    emptyFail.jobs = [];
    emptyFail.ground_truth.failed_jobs = [];

    // Identity baseline still passes when no skip specs are active
    const baseRep = evaluateReplayPolicy(ds, buildPolicy());
    expect(baseRep.verdict).toBe("PASS");
    expect(baseRep.three_separate_quantities.required_check_coverage_and_failure_detection.real_failures_missed).toBe(0);

    // Non-wildcard selective fast_lane skip fails closed
    const fastSkipRep = evaluateReplayPolicy(
      ds,
      buildPolicy({
        policy_id: "selective-fast-skip",
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
          skips_full_suite_jobs: ["free-suite*"],
        },
      })
    );
    expect(fastSkipRep.verdict).toBe("FAIL");
    expect(fastSkipRep.gates.zero_missed_real_failures).toBe(false);
    expect(fastSkipRep.three_separate_quantities.required_check_coverage_and_failure_detection.missed_real_failure_ids).toContain(
      "fixture-real-suite"
    );

    // Non-wildcard selective enforced shadow_tier skip fails closed
    const shadowEnforceRep = evaluateReplayPolicy(
      ds,
      buildPolicy({
        policy_id: "selective-shadow-enforce",
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "selective-skip",
          default_action: "run",
          decisions: {
            "fixture-real-suite": { action: "skip", skipped_jobs: ["free-suite*"] },
          },
        },
      })
    );
    expect(shadowEnforceRep.verdict).toBe("FAIL");
    expect(shadowEnforceRep.gates.zero_missed_real_failures).toBe(false);
    expect(shadowEnforceRep.gates.shadow_tier_safe).toBe(false);
    expect(shadowEnforceRep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE")).toBe(true);
    expect(shadowEnforceRep.fail_closed_reasons.some((r) => r.code === "SHADOW_TIER_REAL_MISS")).toBe(true);

    // startup_failure and action_required conclusions are recognized as failing jobs
    const dsStartup = buildMultiStratumDataset();
    const sf = dsStartup.records.find((r) => r.record_id === "fixture-real-suite")!;
    sf.jobs[0]!.conclusion = "startup_failure";
    const sfRep = evaluateReplayPolicy(
      dsStartup,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
          skips_full_suite_jobs: ["free-suite (3)"],
        },
      })
    );
    expect(sfRep.verdict).toBe("FAIL");
    expect(sfRep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE")).toBe(true);

    // Omitted job row with role-based skip spec fails closed
    const dsOmittedRow = buildMultiStratumDataset();
    const omitted = dsOmittedRow.records.find((r) => r.record_id === "fixture-real-suite")!;
    omitted.jobs = [];
    omitted.ground_truth.failed_jobs = ["free-suite (3)"];
    const roleSkipRep = evaluateReplayPolicy(
      dsOmittedRow,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
          skips_full_suite_jobs: ["shard"],
        },
      })
    );
    expect(roleSkipRep.verdict).toBe("FAIL");
    expect(roleSkipRep.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE")).toBe(true);
  });

  test("fails closed when dataset canonical digest throws on circular reference, BigInt, or throwing getter", () => {
    const dsCirc = buildMultiStratumDataset();
    const selfRef: Record<string, unknown> = {};
    selfRef.loop = selfRef;
    dsCirc.provenance.exclusions = selfRef;
    const repCirc = evaluateReplayPolicy(dsCirc, buildPolicy());
    expect(repCirc.verdict).toBe("FAIL");
    expect(repCirc.dataset_digest_sha256).toBe("");
    expect(repCirc.fail_closed_reasons.some((r) => r.code === "INVALID_DATASET")).toBe(true);
    expect(Object.values(repCirc.gates).every((g) => g === false)).toBe(true);

    const dsBigInt = buildMultiStratumDataset();
    dsBigInt.provenance.census_counts = { huge: 42n };
    const repBigInt = evaluateReplayPolicy(dsBigInt, buildPolicy());
    expect(repBigInt.verdict).toBe("FAIL");
    expect(repBigInt.dataset_digest_sha256).toBe("");
    expect(repBigInt.fail_closed_reasons.some((r) => r.code === "INVALID_DATASET")).toBe(true);

    const dsGetter = buildMultiStratumDataset();
    Object.defineProperty(dsGetter.provenance.exclusions, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    const repGetter = evaluateReplayPolicy(dsGetter, buildPolicy());
    expect(repGetter.verdict).toBe("FAIL");
    expect(repGetter.dataset_digest_sha256).toBe("");
    expect(repGetter.fail_closed_reasons.some((r) => r.code === "INVALID_DATASET")).toBe(true);
  });

  test("holds baseRev floor when baseRev > basePrimaryCompletion and a declared non-primary check is omitted or null", () => {
    const fastPolicy = buildPolicy({
      policy_id: "fast-primary",
      sharding: {
        enabled: true,
        queue_reduction_fraction: 0.8,
        setup_reduction_fraction: 0.8,
      },
    });

    // Omitted declared non-primary check while baseRev > basePrimaryCompletion
    const dsOmitted = buildMultiStratumDataset();
    for (const r of dsOmitted.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        r.required_checks = r.required_checks.filter((rc) => rc.context !== "windows-smoke");
        r.timing.revision_to_merge_eligible_seconds = 900;
      }
    }
    const repOmitted = evaluateReplayPolicy(dsOmitted, fastPolicy);
    expect(repOmitted.verdict).toBe("PASS");
    expect(repOmitted.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(900);
    expect(repOmitted.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);

    // Present non-primary check with conclusion: null and wall_seconds: null while baseRev > basePrimaryCompletion
    const dsNull = buildMultiStratumDataset();
    for (const r of dsNull.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        const win = r.required_checks.find((rc) => rc.context === "windows-smoke")!;
        win.conclusion = null;
        win.wall_seconds = null;
        r.timing.revision_to_merge_eligible_seconds = 900;
      }
    }
    const repNull = evaluateReplayPolicy(dsNull, fastPolicy);
    expect(repNull.verdict).toBe("PASS");
    expect(repNull.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(900);
    expect(repNull.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);

    // Continuously holds baseRev floor even when baseRev === basePrimaryCompletion (no cliff discontinuity at baseRev === basePrimaryCompletion)
    const dsEqual = buildMultiStratumDataset();
    for (const r of dsEqual.records) {
      if (r.stratum === "clean_control" && r.is_ordinary_code_pr) {
        const pt = r.required_checks.find((rc) => rc.context === "Plain title")!;
        pt.conclusion = null;
        pt.wall_seconds = null;
      }
    }
    const repEqual = evaluateReplayPolicy(dsEqual, fastPolicy);
    expect(repEqual.verdict).toBe("PASS");
    expect(repEqual.primary_metric_revision_to_merge_eligible.candidate_p50_s).toBe(705);
    expect(repEqual.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);

    // Single-check repo with required_checks: [] has no unmeasured declared non-primary checks and still credits primary speedup
    const dsSingle = buildMultiStratumDataset("acme/single-check");
    dsSingle.provenance.required_status_checks = ["free-tests"];
    for (const r of dsSingle.records) {
      r.required_checks = [];
    }
    const repSingle = evaluateReplayPolicy(
      dsSingle,
      buildPolicy({
        required_checks_enforced: ["free-tests"],
        sharding: { enabled: true, queue_reduction_fraction: 0.8, setup_reduction_fraction: 0.8 },
      })
    );
    expect(repSingle.verdict).toBe("PASS");
    expect(repSingle.primary_metric_revision_to_merge_eligible.delta_p50_s!).toBeLessThan(0);
  });

  test("prevents survivorship bias, rounding drift, zero-shard cache inflation, double queue discounting, and invalid quantile p", () => {
    // Out-of-range or NaN quantile probability returns null
    expect(quantileOrNull([10, 20, 30], Number.NaN)).toBeNull();
    expect(quantileOrNull([10, 20, 30], -0.1)).toBeNull();
    expect(quantileOrNull([10, 20, 30], 1.1)).toBeNull();
    expect(quantile2OrNull([10, 20, 30], Number.POSITIVE_INFINITY)).toBeNull();

    // Survivorship bias: candidate_first_failure_p50_s and p95_s become null when any real failure is missed
    const dsSurv = buildMultiStratumDataset();
    const repMiss = evaluateReplayPolicy(
      dsSurv,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: ["typecheck_failure"],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["free-suite (3)"],
        },
      })
    );
    expect(repMiss.verdict).toBe("FAIL");
    expect(repMiss.failure_latency.candidate_first_failure_p50_s).toBeNull();
    expect(repMiss.failure_latency.candidate_first_failure_p95_s).toBeNull();

    // Shadow real_failure_miss_rate reflects shadowMissedRealIds even when fastLaneCatches on a bypassed sentinel
    const repSentRate = evaluateReplayPolicy(
      buildMultiStratumDataset(),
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
          tier_name: "sentinel-skip-rate",
          default_action: "run",
          decisions: {
            "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["free-suite (5)"] },
          },
        },
      })
    );
    expect(repSentRate.shadow_tier_report?.missed_real_failure_ids).toContain("fixture-anchor-home-sentinel");
    expect(repSentRate.shadow_tier_report?.real_failure_miss_rate).toBeGreaterThan(0);

    // Unified OS-rate cost fallback when equivalent_list_cost_usd === 0 keeps candidate cost <= baseline when runner-minutes shrink
    const dsZeroUsd = buildMultiStratumDataset();
    for (const r of dsZeroUsd.records) {
      r.timing.equivalent_list_cost_usd = 0;
    }
    const repZeroUsd = evaluateReplayPolicy(
      dsZeroUsd,
      buildPolicy({
        sharding: { enabled: true, setup_reduction_fraction: 0.5 },
      })
    );
    const capZeroUsd = repZeroUsd.three_separate_quantities.total_runner_minutes_including_retries_and_parallel;
    expect(capZeroUsd.baseline_equiv_list_cost_usd_sum).toBeGreaterThan(0);
    expect(capZeroUsd.candidate_equiv_list_cost_usd_sum).toBeLessThan(capZeroUsd.baseline_equiv_list_cost_usd_sum);

    // Zero-shard Track 3 cache hit never inflates 0s -> 1s or 0m -> 0.1m
    const dsZeroShard = buildMultiStratumDataset();
    const c1 = dsZeroShard.records.find((r) => r.record_id === "fixture-clean-01")!;
    c1.timing.shard_count = 0;
    c1.timing.queued_seconds = 0;
    c1.timing.critical_path_run_seconds = 0;
    c1.timing.critical_path_wall_seconds = 0;
    c1.timing.runner_minutes_total = 0;
    c1.timing.runner_minutes_by_os = { linux: 0, macos: 0, windows: 0 };
    c1.timing.equivalent_list_cost_usd = 0;
    const repZeroShard = evaluateReplayPolicy(
      dsZeroShard,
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
          hit_rate_on_clean_controls: 1,
          setup_hit_savings_fraction: 0.5,
          test_hit_savings_fraction: 0.5,
        },
      })
    );
    const outZero = repZeroShard.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(outZero.candidate_active_run_s).toBe(0);
    expect(outZero.candidate_runner_minutes).toBe(0);

    // Static queue_reduction_fraction=1 eliminates Track 1 initialQueueCapS, and enforced shadow + dynamic queue scale never double-discounts queue
    const dsQueue = buildMultiStratumDataset();
    const repStaticQ = evaluateReplayPolicy(
      dsQueue,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: ["test_suite_failure"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.2,
        },
        sharding: { enabled: true, queue_reduction_fraction: 1 },
      })
    );
    const failOutcome = repStaticQ.per_record.find((r) => r.record_id === "fixture-real-suite")!;
    expect(failOutcome.candidate_first_failure_s).toBe(12);

    const repNoDoubleQ = evaluateReplayPolicy(
      buildMultiStratumDataset(),
      buildPolicy({
        sharding: { enabled: true, queue_scale_with_runner_minutes: true },
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "clean-skip-no-double-q",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["free-suite (1)"] },
          },
          skipped_job_wall_savings_fraction: 0.5,
          skipped_job_runner_min_savings_fraction: 0.5,
        },
      })
    );
    const qClean = repNoDoubleQ.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(qClean.candidate_queued_s).toBe(107.5);

    // Non-gstack repo with explicit primary_required_check credits primary speedup accurately
    const dsNonGstack = buildMultiStratumDataset("acme/service");
    dsNonGstack.provenance.primary_workflow = "CI";
    dsNonGstack.provenance.primary_required_check = "test";
    dsNonGstack.provenance.required_status_checks = ["test", "lint"];
    for (const r of dsNonGstack.records) {
      r.required_checks = [
        { context: "test", conclusion: "success", started_at_utc: null, completed_at_utc: null, wall_seconds: 705, queued_seconds: 15 },
        { context: "lint", conclusion: "success", started_at_utc: null, completed_at_utc: null, wall_seconds: 100, queued_seconds: 5 },
      ];
    }
    const repNonGstack = evaluateReplayPolicy(
      dsNonGstack,
      buildPolicy({
        required_checks_enforced: ["test", "lint"],
        sharding: { enabled: true, queue_reduction_fraction: 0.5 },
      })
    );
    expect(repNonGstack.verdict).toBe("PASS");
    expect(repNonGstack.primary_metric_revision_to_merge_eligible.delta_p50_s!).toBeLessThan(0);

    // Invalid targets sanitize cleanly in buildEmptyFailClosedReport with zero NaN and all gates false
    const repBadTargets = evaluateReplayPolicy(buildMultiStratumDataset(), buildPolicy(), {
      first_actionable_failure_target_s: Number.NaN,
      fast_feedback_target_s: 90,
      ordinary_merge_ready_p50_target_s: 180,
      ordinary_merge_ready_p95_target_s: 480,
      missed_real_failures_max: 2,
      bypassed_isolation_sentinels_max: 1,
    });
    expect(repBadTargets.verdict).toBe("FAIL");
    expect(Object.values(repBadTargets.gates).every((g) => g === false)).toBe(true);
    expect(JSON.stringify(repBadTargets)).not.toContain("NaN");
    expect(repBadTargets.targets.missed_real_failures_max).toBe(0);
    expect(repBadTargets.targets.bypassed_isolation_sentinels_max).toBe(0);
  });

  test("fails closed when partial job rows omit a skipped isolation sentinel and recomputes failure latency when earliest failing job is skipped", () => {
    // Partial job rows on an isolation sentinel: rec.jobs holds only an ordinary co-failing job while gt.failed_jobs also names the sentinel job
    const dsPartialSent = buildMultiStratumDataset();
    const sent = dsPartialSent.records.find((r) => r.record_id === "fixture-anchor-home-sentinel")!;
    sent.ground_truth.failed_jobs = ["free-suite (5)", "free-suite (1)"];
    sent.jobs = [
      {
        name: "free-suite (1)",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 10,
        setup_s: 35,
        test_run_s: 120,
        duration_s: 155,
        failed_steps: ["Run free suite"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
    ];
    const skipMissingSentinel = evaluateReplayPolicy(
      dsPartialSent,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
          skips_full_suite_jobs: ["free-suite (5)"],
        },
      })
    );
    expect(skipMissingSentinel.verdict).toBe("FAIL");
    expect(skipMissingSentinel.gates.zero_bypassed_isolation_sentinels).toBe(false);
    expect(skipMissingSentinel.fail_closed_reasons.some((r) => r.code === "ISOLATION_SENTINEL_BYPASSED")).toBe(true);

    const shadowSkipMissingSentinel = evaluateReplayPolicy(
      dsPartialSent,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "partial-sentinel-skip",
          default_action: "run",
          decisions: {
            "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["free-suite (5)"] },
          },
        },
      })
    );
    expect(shadowSkipMissingSentinel.verdict).toBe("FAIL");
    expect(shadowSkipMissingSentinel.shadow_tier_report?.safe_to_enforce).toBe(false);
    expect(shadowSkipMissingSentinel.fail_closed_reasons.some((r) => r.code === "SHADOW_TIER_REAL_MISS")).toBe(true);

    // Skipping the earliest failing job must NOT preserve its stale 20s first-failure timestamp
    const dsDualLat = buildMultiStratumDataset();
    for (const r of dsDualLat.records) {
      if (r.stratum === "held_out_real_failure") {
        r.timing.first_actionable_failure_seconds = 20;
      }
    }
    const dual = dsDualLat.records.find((r) => r.record_id === "fixture-real-suite")!;
    dual.ground_truth.failed_jobs = ["fast-fail-job", "slow-fail-job"];
    dual.jobs = [
      {
        name: "fast-fail-job",
        role: "quick",
        os: "linux",
        conclusion: "failure",
        queued_s: 0,
        setup_s: 5,
        test_run_s: 15,
        duration_s: 20,
        failed_steps: ["Quick check"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "slow-fail-job",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 10,
        setup_s: 40,
        test_run_s: 250,
        duration_s: 290,
        failed_steps: ["Full suite"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
    ];
    const skipFastFail = evaluateReplayPolicy(
      dsDualLat,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["fast-fail-job"],
        },
      })
    );
    expect(skipFastFail.verdict).toBe("PASS");
    const dualOut = skipFastFail.per_record.find((r) => r.record_id === "fixture-real-suite")!;
    expect(dualOut.caught).toBe(true);
    expect(dualOut.candidate_first_failure_s).toBe(300);

    // Same handling under enforced shadow_tier skip, and null fail-closed when surviving job lacks duration_s
    const skipFastShadow = evaluateReplayPolicy(
      dsDualLat,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "skip-fast-fail",
          default_action: "run",
          decisions: {
            "fixture-real-suite": { action: "skip", skipped_jobs: ["fast-fail-job"] },
          },
        },
      })
    );
    expect(skipFastShadow.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s).toBe(300);

    dual.jobs[1]!.duration_s = null;
    const unmeasuredSurviving = evaluateReplayPolicy(
      dsDualLat,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["fast-fail-job"],
        },
      })
    );
    expect(unmeasuredSurviving.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s).toBeNull();
    expect(unmeasuredSurviving.failure_latency.candidate_first_failure_p50_s).toBeNull();
    expect(unmeasuredSurviving.failure_latency.meets_30s_first_failure_p50_target).toBeNull();
  });

  test("covers Pass 1 review fixes: aggregate-only sentinel fallback, aggregate skip rejection, Track 4 before Track 1 ordering, retried job rows, identity tolerance, and intercepted_job_roles", () => {
    // 1. Only aggregate job marked is_sentinel_job=true alongside co-failing shards with is_sentinel_job=false -> skipping a failing shard MUST fail closed
    const dsAggSent = buildMultiStratumDataset();
    const sent = dsAggSent.records.find((r) => r.record_id === "fixture-anchor-home-sentinel")!;
    sent.ground_truth.failed_jobs = ["free-suite (5)", "free-suite (1)"];
    sent.jobs = [
      { ...sent.jobs[0]!, is_sentinel_job: false },
      { ...sent.jobs[0]!, name: "free-suite (1)", is_sentinel_job: false },
      sent.jobs[1]!,
    ];
    const repAggSent = evaluateReplayPolicy(
      dsAggSent,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
          skips_full_suite_jobs: ["free-suite (5)"],
        },
      })
    );
    expect(repAggSent.verdict).toBe("FAIL");
    expect(repAggSent.gates.zero_bypassed_isolation_sentinels).toBe(false);

    // 2. Skipping "aggregate" or a required check name in shadow_tier/fast_lane fails closed and earns zero shadow savings
    const repSkipAgg = evaluateReplayPolicy(
      buildMultiStratumDataset(),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "agg-skip-exploit",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["aggregate"] },
          },
          skipped_job_wall_savings_fraction: 1,
          skipped_job_runner_min_savings_fraction: 1,
        },
      })
    );
    expect(repSkipAgg.verdict).toBe("FAIL");
    expect(repSkipAgg.fail_closed_reasons.some((r) => r.code === "INVALID_POLICY")).toBe(true);

    const repSkipReqCheck = evaluateReplayPolicy(
      buildMultiStratumDataset(),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "req-check-skip-exploit",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["free-tests"] },
          },
          skipped_job_wall_savings_fraction: 1,
          skipped_job_runner_min_savings_fraction: 1,
        },
      })
    );
    expect(repSkipReqCheck.verdict).toBe("FAIL");
    expect(repSkipReqCheck.gates.required_checks_intact).toBe(false);
    expect(repSkipReqCheck.fail_closed_reasons.some((r) => r.code === "REQUIRED_CHECK_DROPPED")).toBe(true);
    const cleanExploitOut = repSkipReqCheck.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(cleanExploitOut.candidate_runner_minutes).toBe(cleanExploitOut.baseline_runner_minutes);

    // 3. Track 4 enforced shadow_tier reductions never erase Track 1 fast_lane_runner_minutes
    const repT1T4 = evaluateReplayPolicy(
      buildMultiStratumDataset(),
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: ["typecheck_failure"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.75,
        },
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "full-skip-clean",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["free-suite (1)"] },
          },
          skipped_job_wall_savings_fraction: 1,
          skipped_job_runner_min_savings_fraction: 1,
        },
      })
    );
    expect(repT1T4.verdict).toBe("PASS");
    const c1T1T4 = repT1T4.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(c1T1T4.candidate_runner_minutes).toBe(0.75);

    // 4. Duplicate/retried job rows prefer failing attempts for surviving latency and match roles across all non-aggregate rows
    const dsRetry = buildMultiStratumDataset();
    const retryRec = dsRetry.records.find((r) => r.record_id === "fixture-real-suite")!;
    retryRec.ground_truth.failed_jobs = ["fast-fail", "retried-shard"];
    retryRec.jobs = [
      {
        name: "fast-fail",
        role: "quick",
        os: "linux",
        conclusion: "failure",
        queued_s: 0,
        setup_s: 5,
        test_run_s: 15,
        duration_s: 20,
        failed_steps: ["Quick"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "retried-shard",
        role: "shard",
        os: "linux",
        conclusion: "cancelled",
        queued_s: 0,
        setup_s: 5,
        test_run_s: 5,
        duration_s: 10,
        failed_steps: [],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "retried-shard",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 15,
        setup_s: 35,
        test_run_s: 200,
        duration_s: 235,
        failed_steps: ["Suite"],
        is_sentinel_job: false,
        retry_attempt: 2,
      },
    ];
    const repRetry = evaluateReplayPolicy(
      dsRetry,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["fast-fail"],
        },
      })
    );
    expect(repRetry.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s).toBe(250);

    // 5. No-op identity preserves exact baseline wall and >2-decimal runner-minutes within validateRecord's <=0.25s tolerance
    const dsTol = buildMultiStratumDataset();
    const tolClean = dsTol.records.find((r) => r.record_id === "fixture-clean-01")!;
    tolClean.timing.queued_seconds = 215.1;
    tolClean.timing.critical_path_run_seconds = 490.1;
    tolClean.timing.critical_path_wall_seconds = 705.0;
    tolClean.timing.runner_minutes_total = 70.773;
    const repTol = evaluateReplayPolicy(dsTol, buildPolicy());
    expect(repTol.verdict).toBe("PASS");
    const tolOut = repTol.per_record.find((r) => r.record_id === "fixture-clean-01")!;
    expect(tolOut.candidate_critical_path_wall_s).toBe(705.0);
    expect(tolOut.candidate_runner_minutes).toBe(70.773);
    expect(repTol.primary_metric_revision_to_merge_eligible.delta_p50_s).toBe(0);

    // 6. fast_lane.intercepted_job_roles catches failing non-aggregate roles, ignores passing roles, and respects miss_record_ids
    const dsRoles = buildMultiStratumDataset();
    const repRoles = evaluateReplayPolicy(
      dsRoles,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          intercepted_job_roles: ["typecheck"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.2,
        },
      })
    );
    expect(repRoles.verdict).toBe("PASS");
    expect(repRoles.per_record.find((r) => r.record_id === "fixture-real-typecheck")!.candidate_first_failure_s).toBe(17);
    expect(repRoles.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s).toBe(330);

    const repRolesMiss = evaluateReplayPolicy(
      dsRoles,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          intercepted_job_roles: ["typecheck"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.2,
          miss_record_ids: ["fixture-real-typecheck"],
        },
      })
    );
    expect(repRolesMiss.verdict).toBe("FAIL");
    expect(repRolesMiss.three_separate_quantities.required_check_coverage_and_failure_detection.missed_real_failure_ids).toContain(
      "fixture-real-typecheck"
    );
  });

  test("Pass 2 regression guards: aggregate sentinel rows, skip-dropped required check reporting, earliest retry_attempt latency, and multi-row distinct roles", () => {
    // 1. Blocker 1: role-based skips on unrelated jobs do not falsely bypass aggregate sentinel rows (free-tests role='aggregate', is_sentinel_job=true)
    const dsSent = buildMultiStratumDataset();
    const fastRoleRep = evaluateReplayPolicy(
      dsSent,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: ["typecheck_failure"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["typecheck"],
        },
      })
    );
    expect(fastRoleRep.verdict).toBe("PASS");
    expect(fastRoleRep.gates.zero_bypassed_isolation_sentinels).toBe(true);
    expect(fastRoleRep.gates.zero_missed_real_failures).toBe(true);

    const shadowRoleRep = evaluateReplayPolicy(
      dsSent,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "docs-role",
          default_action: "run",
          decisions: {
            "fixture-anchor-home-sentinel": { action: "skip", skipped_jobs: ["docs_lane"] },
          },
        },
      })
    );
    expect(shadowRoleRep.verdict).toBe("PASS");
    expect(shadowRoleRep.gates.shadow_tier_safe).toBe(true);
    expect(shadowRoleRep.gates.zero_bypassed_isolation_sentinels).toBe(true);

    // 2. red-team#2: required checks skipped via fast_lane or shadow_tier populate required_checks_dropped and agree with gates.required_checks_intact
    const dsReqDrop = buildMultiStratumDataset();
    dsReqDrop.provenance.required_status_checks = ["free-tests", "CI / typecheck"];
    for (const r of dsReqDrop.records) {
      r.jobs.push({
        name: "CI / typecheck",
        role: "typecheck",
        os: "linux",
        conclusion: "success",
        queued_s: 5,
        setup_s: 5,
        test_run_s: 20,
        duration_s: 25,
        failed_steps: [],
        is_sentinel_job: false,
        retry_attempt: 1,
      });
    }
    const skipReqRep = evaluateReplayPolicy(
      dsReqDrop,
      buildPolicy({
        required_checks_enforced: ["free-tests", "CI / typecheck"],
        fast_lane: {
          enabled: true,
          intercepted_categories: ["typecheck_failure"],
          fast_lane_wall_seconds: 12,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["typecheck"],
        },
      })
    );
    expect(skipReqRep.verdict).toBe("FAIL");
    expect(skipReqRep.gates.required_checks_intact).toBe(false);
    const det = skipReqRep.three_separate_quantities.required_check_coverage_and_failure_detection;
    expect(det.required_checks_dropped).toContain("CI / typecheck");
    expect(det.required_checks_enforced).toBe(1);
    expect(det.mean_required_check_coverage).toBeLessThan(1);

    // 3. red-team#3: survivingSuiteFirstFailureS uses earliest retry_attempt and fails closed if attempt 1 is unmeasured
    const dsAttemptOrder = buildMultiStratumDataset();
    const recOrder = dsAttemptOrder.records.find((r) => r.record_id === "fixture-real-suite")!;
    recOrder.ground_truth.failed_jobs = ["fast-fail", "flaky-retry-job"];
    recOrder.jobs = [
      {
        name: "fast-fail",
        role: "quick",
        os: "linux",
        conclusion: "failure",
        queued_s: 0,
        setup_s: 5,
        test_run_s: 10,
        duration_s: 15,
        failed_steps: ["Quick"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "flaky-retry-job",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 20,
        setup_s: 20,
        test_run_s: 80,
        duration_s: 100,
        failed_steps: ["Attempt 1"],
        is_sentinel_job: false,
        retry_attempt: 1,
      },
      {
        name: "flaky-retry-job",
        role: "shard",
        os: "linux",
        conclusion: "failure",
        queued_s: 5,
        setup_s: 5,
        test_run_s: 10,
        duration_s: 15,
        failed_steps: ["Attempt 2 warm cache"],
        is_sentinel_job: false,
        retry_attempt: 2,
      },
    ];
    const orderRep = evaluateReplayPolicy(
      dsAttemptOrder,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["fast-fail"],
        },
      })
    );
    expect(orderRep.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s).toBe(120);

    // Unmeasured attempt 1 + measured attempt 2 fails closed with null
    recOrder.jobs[1]!.queued_s = null;
    recOrder.jobs[1]!.duration_s = null;
    const unmeasuredAttempt1Rep = evaluateReplayPolicy(
      dsAttemptOrder,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["fast-fail"],
        },
      })
    );
    expect(
      unmeasuredAttempt1Rep.per_record.find((r) => r.record_id === "fixture-real-suite")!.candidate_first_failure_s
    ).toBeNull();

    // 4. specialist-batched#2: duplicate non-aggregate rows with distinct roles match role skip specs across all rows in fast_lane and shadow_tier
    const dsMultiRole = buildMultiStratumDataset();
    const recMultiRole = dsMultiRole.records.find((r) => r.record_id === "fixture-real-suite")!;
    const baseJob = recMultiRole.jobs[0]!;
    recMultiRole.jobs = [
      { ...baseJob, role: "other", retry_attempt: 1 },
      { ...baseJob, role: "shard", retry_attempt: 2 },
    ];
    const fastMultiRole = evaluateReplayPolicy(
      dsMultiRole,
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["shard"],
        },
      })
    );
    expect(fastMultiRole.verdict).toBe("FAIL");
    expect(fastMultiRole.fail_closed_reasons.some((r) => r.code === "MISSED_REAL_FAILURE")).toBe(true);

    const shadowMultiRole = evaluateReplayPolicy(
      dsMultiRole,
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "multi-role-shadow",
          default_action: "run",
          decisions: {
            "fixture-real-suite": { action: "skip", skipped_jobs: ["shard"] },
          },
        },
      })
    );
    expect(shadowMultiRole.verdict).toBe("FAIL");
    expect(shadowMultiRole.fail_closed_reasons.some((r) => r.code === "SHADOW_TIER_REAL_MISS")).toBe(true);
  });
});
