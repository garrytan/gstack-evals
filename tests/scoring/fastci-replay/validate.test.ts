// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for fastci-replay.v1 schema validation, canonical digests, and fail-closed policy guards.

import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  computeDatasetDigest,
  validateCandidatePolicy,
  validateReplayDataset,
} from "../../../src/scoring/fastci-replay/index.ts";
import { buildMultiStratumDataset, buildPolicy } from "./fixtures.ts";

describe("fastci-replay dataset validation", () => {
  test("accepts a well-formed multi-stratum dataset and produces deterministic canonical digests", () => {
    const dsA = buildMultiStratumDataset("garrytan/gstack");
    const dsB = structuredClone(dsA);
    expect(validateReplayDataset(dsA)).toEqual({ ok: true, issues: [] });
    expect(computeDatasetDigest(dsA)).toBe(computeDatasetDigest(dsB));
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  test("supports gbrain datasets with the exact same fastci-replay.v1 schema", () => {
    const gbrain = buildMultiStratumDataset("garrytan/gbrain");
    expect(validateReplayDataset(gbrain).ok).toBe(true);
  });

  test("rejects duplicate record IDs and critical-path wall mismatches", () => {
    const ds = buildMultiStratumDataset();
    ds.records.push(structuredClone(ds.records[0]!));
    const dupRes = validateReplayDataset(ds);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.issues.some((i) => i.code === "INVALID_DATASET")).toBe(true);

    const ds2 = buildMultiStratumDataset();
    ds2.records[0]!.timing.critical_path_wall_seconds = 9999;
    const sumRes = validateReplayDataset(ds2);
    expect(sumRes.ok).toBe(false);
    expect(sumRes.issues.some((i) => i.message.includes("does not equal queued_seconds + critical_path_run_seconds"))).toBe(true);
  });

  test("fails closed when a rerun-pass flake or infra flake is conflated with a real failure", () => {
    const ds = buildMultiStratumDataset();
    const rerunFlake = ds.records.find((r) => r.record_id === "fixture-flake-rerun")!;
    rerunFlake.ground_truth.is_real_failure = true;
    const res = validateReplayDataset(ds);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE")).toBe(true);

    const dsInfra = buildMultiStratumDataset();
    const infraFlake = dsInfra.records.find((r) => r.record_id === "fixture-flake-infra")!;
    infraFlake.ground_truth.is_real_failure = true;
    const resInfra = validateReplayDataset(dsInfra);
    expect(resInfra.ok).toBe(false);
    expect(resInfra.issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE")).toBe(true);

    const ds2 = buildMultiStratumDataset();
    const realFail = ds2.records.find((r) => r.record_id === "fixture-real-suite")!;
    realFail.ground_truth.same_sha_later_passed = true;
    const res2 = validateReplayDataset(ds2);
    expect(res2.ok).toBe(false);
    expect(res2.issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE")).toBe(true);
  });

  test("fails closed without throwing on malformed null/nested records and invalid timing fields", () => {
    const ds = buildMultiStratumDataset();
    expect(validateReplayDataset(null as never).ok).toBe(false);
    expect(validateCandidatePolicy(buildPolicy(), null as never).ok).toBe(false);
    expect(validateCandidatePolicy(null as never, ds).ok).toBe(false);

    const brokenNested = {
      ...structuredClone(ds),
      records: [null, { record_id: "partial-null-gt", stratum: "clean_control", execution_path: "full_suite", ground_truth: null, timing: null }],
    } as never;
    const brokenRes = validateReplayDataset(brokenNested);
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.issues.some((i) => i.code === "INVALID_DATASET")).toBe(true);

    const negLatDs = structuredClone(ds);
    negLatDs.records[0]!.timing.revision_to_merge_eligible_seconds = -1;
    expect(validateReplayDataset(negLatDs).ok).toBe(false);

    const negFirstFailDs = structuredClone(ds);
    negFirstFailDs.records.find((r) => r.record_id === "fixture-real-suite")!.timing.first_actionable_failure_seconds = -5;
    expect(validateReplayDataset(negFirstFailDs).ok).toBe(false);

    const badImbDs = structuredClone(ds);
    badImbDs.records[0]!.timing.shard_imbalance_ratio = 0.5;
    expect(validateReplayDataset(badImbDs).ok).toBe(false);

    const heldOutMissedDs = structuredClone(ds);
    heldOutMissedDs.records.find((r) => r.record_id === "fixture-real-suite")!.ground_truth.pre_merge_ci_status = "missed";
    expect(validateReplayDataset(heldOutMissedDs).ok).toBe(false);
  });

  test("canonicalJson preserves own __proto__ keys instead of silently dropping them", () => {
    const withProto = JSON.parse('{"__proto__":{"injected":1},"b":2}');
    const withoutProto = { b: 2 };
    expect(canonicalJson(withProto)).not.toBe(canonicalJson(withoutProto));
  });

  test("validates primary_required_check when primary_workflow does not uniquely match required_status_checks", () => {
    const ds = buildMultiStratumDataset("acme/service");
    ds.provenance.primary_workflow = "CI";
    ds.provenance.required_status_checks = ["test", "lint"];
    for (const r of ds.records) {
      r.required_checks = [
        { context: "test", conclusion: "success", started_at_utc: null, completed_at_utc: null, wall_seconds: 705, queued_seconds: 15 },
        { context: "lint", conclusion: "success", started_at_utc: null, completed_at_utc: null, wall_seconds: 100, queued_seconds: 5 },
      ];
    }
    const unresolved = validateReplayDataset(ds);
    expect(unresolved.ok).toBe(false);
    expect(unresolved.issues.some((i) => i.code === "INVALID_DATASET")).toBe(true);

    ds.provenance.primary_required_check = "nonexistent";
    expect(validateReplayDataset(ds).ok).toBe(false);

    ds.provenance.primary_required_check = "test";
    expect(validateReplayDataset(ds).ok).toBe(true);
  });

  test("rejects empty strings in ground_truth.failed_jobs and unattributed isolation sentinels", () => {
    const dsEmptyStr = buildMultiStratumDataset();
    dsEmptyStr.records.find((r) => r.record_id === "fixture-real-suite")!.ground_truth.failed_jobs = [""];
    expect(validateReplayDataset(dsEmptyStr).ok).toBe(false);

    const dsUnattr = buildMultiStratumDataset();
    const sent = dsUnattr.records.find((r) => r.record_id === "fixture-anchor-home-sentinel")!;
    sent.ground_truth.failed_jobs = [];
    sent.jobs = [];
    expect(validateReplayDataset(dsUnattr).ok).toBe(false);

    // Shared non-circular DAG objects canonicalize cleanly
    const shared = { count: 7 };
    const dsDag = buildMultiStratumDataset();
    dsDag.provenance.exclusions = { a: shared, b: shared };
    expect(validateReplayDataset(dsDag).ok).toBe(true);
    expect(computeDatasetDigest(dsDag).length).toBe(64);

    // Strict boolean and stratum/outcome consistency checks
    const dsBadBool = buildMultiStratumDataset();
    (dsBadBool.records[0] as unknown as Record<string, unknown>).is_ordinary_code_pr = "yes";
    expect(validateReplayDataset(dsBadBool).ok).toBe(false);

    const dsBadOutcome = buildMultiStratumDataset();
    dsBadOutcome.records.find((r) => r.record_id === "fixture-clean-01")!.ground_truth.outcome = "infra_flake";
    expect(validateReplayDataset(dsBadOutcome).ok).toBe(false);

    const dsBadPolBool = validateCandidatePolicy(
      buildPolicy({ enforce_isolation_sentinels: "false" as unknown as boolean }),
      buildMultiStratumDataset()
    );
    expect(dsBadPolBool.ok).toBe(false);
    expect(dsBadPolBool.issues.some((i) => i.code === "INVALID_POLICY")).toBe(true);
  });
});

describe("fastci-replay policy validation", () => {
  test("fails closed on every missing artifact cache key dimension and fail-open uncertainty", () => {
    const ds = buildMultiStratumDataset();
    for (const missingKey of ["inputs_digest", "base_commit_or_tree", "toolchain_version", "env_fingerprint"] as const) {
      const pol = buildPolicy({
        artifact_cache: {
          enabled: true,
          key_components: {
            inputs_digest: missingKey !== "inputs_digest",
            base_commit_or_tree: missingKey !== "base_commit_or_tree",
            toolchain_version: missingKey !== "toolchain_version",
            env_fingerprint: missingKey !== "env_fingerprint",
          },
          fail_closed_on_uncertainty: true,
        },
      });
      const res = validateCandidatePolicy(pol, ds);
      expect(res.ok).toBe(false);
      expect(res.issues.some((i) => i.code === "CACHE_KEY_INCOMPLETE" && i.message.includes(missingKey))).toBe(true);
    }

    const failOpen = buildPolicy({
      artifact_cache: {
        enabled: true,
        key_components: {
          inputs_digest: true,
          base_commit_or_tree: true,
          toolchain_version: true,
          env_fingerprint: true,
        },
        fail_closed_on_uncertainty: false,
      },
    });
    const resOpen = validateCandidatePolicy(failOpen, ds);
    expect(resOpen.ok).toBe(false);
    expect(resOpen.issues.some((i) => i.code === "CACHE_FAIL_OPEN")).toBe(true);
  });

  test("fails closed on single-badge measurement mode, dropped required checks, and disabled sentinels", () => {
    const ds = buildMultiStratumDataset();

    const badgeRes = validateCandidatePolicy(buildPolicy({ measurement_mode: "single_badge_only" }), ds);
    expect(badgeRes.ok).toBe(false);
    expect(badgeRes.issues.some((i) => i.code === "MEASUREMENT_BADGE_ONLY_INVALID")).toBe(true);

    const reqRes = validateCandidatePolicy(buildPolicy({ required_checks_enforced: ["free-tests"] }), ds);
    expect(reqRes.ok).toBe(false);
    expect(reqRes.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);

    const sentRes = validateCandidatePolicy(buildPolicy({ enforce_isolation_sentinels: false }), ds);
    expect(sentRes.ok).toBe(false);
    expect(sentRes.issues.some((i) => i.code === "ISOLATION_SENTINEL_BYPASSED")).toBe(true);

    const cacheBypassRes = validateCandidatePolicy(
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
          bypass_isolation_sentinels_on_hit: true,
        },
      }),
      ds
    );
    expect(cacheBypassRes.ok).toBe(false);
    expect(cacheBypassRes.issues.some((i) => i.code === "ISOLATION_SENTINEL_BYPASSED")).toBe(true);

    const aggRoleRes = validateCandidatePolicy(
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          intercepted_job_roles: ["aggregate"],
          fast_lane_wall_seconds: 15,
          fast_lane_runner_minutes: 0.3,
        },
      }),
      ds
    );
    expect(aggRoleRes.ok).toBe(false);
    expect(aggRoleRes.issues.some((i) => i.code === "INVALID_POLICY")).toBe(true);

    const missingDecisionsShadow = validateCandidatePolicy(
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "broken-shadow",
          default_action: "run",
        } as never,
      }),
      ds
    );
    expect(missingDecisionsShadow.ok).toBe(false);
    expect(missingDecisionsShadow.issues.some((i) => i.code === "INVALID_POLICY")).toBe(true);
  });

  test("rejects out-of-range bounds, invalid enums, and aggregate or required-check skip specs across all four track sections", () => {
    const ds = buildMultiStratumDataset();
    const invalidPolicies = [
      buildPolicy({ fast_lane: { enabled: true, intercepted_categories: [], fast_lane_wall_seconds: -1, fast_lane_runner_minutes: 0.2 } }),
      buildPolicy({ fast_lane: { enabled: true, intercepted_categories: [], fast_lane_wall_seconds: 10, fast_lane_runner_minutes: -0.1 } }),
      buildPolicy({ fast_lane: { enabled: true, intercepted_categories: [], fast_lane_wall_seconds: 10, fast_lane_runner_minutes: 0.2, skips_full_suite_jobs: ["aggregate"] } }),
      buildPolicy({ fast_lane: { enabled: true, intercepted_categories: [], fast_lane_wall_seconds: 10, fast_lane_runner_minutes: 0.2, skips_full_suite_jobs: ["free-tests"] } }),
      buildPolicy({ sharding: { enabled: true, target_shard_count: 0 } }),
      buildPolicy({ sharding: { enabled: true, target_imbalance_ratio: 0.9 } }),
      buildPolicy({ sharding: { enabled: true, setup_reduction_fraction: 1.2 } }),
      buildPolicy({ sharding: { enabled: true, aggregation_wait_cap_seconds: -5 } }),
      buildPolicy({ sharding: { enabled: true, queue_reduction_fraction: -0.1 } }),
      buildPolicy({
        artifact_cache: {
          enabled: true,
          key_components: { inputs_digest: true, base_commit_or_tree: true, toolchain_version: true, env_fingerprint: true },
          fail_closed_on_uncertainty: true,
          hit_rate_on_clean_controls: 1.5,
        },
      }),
      buildPolicy({
        artifact_cache: {
          enabled: true,
          key_components: { inputs_digest: true, base_commit_or_tree: true, toolchain_version: true, env_fingerprint: true },
          fail_closed_on_uncertainty: true,
          setup_hit_savings_fraction: -0.2,
        },
      }),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "invalid" as never,
          tier_name: "bad-mode",
          default_action: "run",
          decisions: {},
        },
      }),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "bad-default",
          default_action: "invalid" as never,
          decisions: {},
        },
      }),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "shadow_only",
          tier_name: "bad-frac",
          default_action: "run",
          decisions: {},
          skipped_job_wall_savings_fraction: 2,
        },
      }),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "skip-agg",
          default_action: "run",
          decisions: { "fixture-clean-01": { action: "skip", skipped_jobs: ["aggregate"] } },
        },
      }),
      buildPolicy({
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "skip-req",
          default_action: "run",
          decisions: { "fixture-clean-01": { action: "skip", skipped_jobs: ["windows-smoke"] } },
        },
      }),
    ];
    for (const pol of invalidPolicies) {
      expect(validateCandidatePolicy(pol, ds).ok).toBe(false);
    }
  });

  test("rejects role-based skips backing required checks, free-suite alias, wildcards, and case-insensitive aggregate specs with exact codes", () => {
    const ds = buildMultiStratumDataset();

    // Prefix wildcard and uppercase required-check specs emit REQUIRED_CHECK_DROPPED
    const wildReq = validateCandidatePolicy(
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["FREE-*"],
        },
      }),
      ds
    );
    expect(wildReq.ok).toBe(false);
    expect(wildReq.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);

    const upperReq = validateCandidatePolicy(
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["FREE-TESTS"],
        },
      }),
      ds
    );
    expect(upperReq.ok).toBe(false);
    expect(upperReq.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);

    // Uppercase "AGGREGATE" and non-required aggregate job names emit INVALID_POLICY
    const upperAgg = validateCandidatePolicy(
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["AGGREGATE"],
        },
      }),
      ds
    );
    expect(upperAgg.ok).toBe(false);
    expect(upperAgg.issues.some((i) => i.code === "INVALID_POLICY")).toBe(true);

    const dsNonReqAgg = buildMultiStratumDataset();
    dsNonReqAgg.records[0]!.jobs.push({
      name: "summary-gate",
      role: "aggregate",
      os: "linux",
      conclusion: "success",
      queued_s: 1,
      setup_s: null,
      test_run_s: null,
      duration_s: 2,
      failed_steps: [],
      is_sentinel_job: false,
      retry_attempt: 1,
    });
    const nonReqAgg = validateCandidatePolicy(
      buildPolicy({
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["summary-gate"],
        },
      }),
      dsNonReqAgg
    );
    expect(nonReqAgg.ok).toBe(false);
    expect(nonReqAgg.issues.some((i) => i.code === "INVALID_POLICY")).toBe(true);
    expect(nonReqAgg.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(false);

    // Blocker 2a: skipping by role of a non-aggregate job backing provenance.required_status_checks emits REQUIRED_CHECK_DROPPED
    const dsRoleReq = buildMultiStratumDataset();
    dsRoleReq.provenance.required_status_checks = ["free-tests", "CI / typecheck"];
    for (const r of dsRoleReq.records) {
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
    const roleSkipFast = validateCandidatePolicy(
      buildPolicy({
        required_checks_enforced: ["free-tests", "CI / typecheck"],
        fast_lane: {
          enabled: true,
          intercepted_categories: ["typecheck_failure"],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["typecheck"],
        },
      }),
      dsRoleReq
    );
    expect(roleSkipFast.ok).toBe(false);
    expect(roleSkipFast.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);

    const roleSkipShadow = validateCandidatePolicy(
      buildPolicy({
        required_checks_enforced: ["free-tests", "CI / typecheck"],
        shadow_tier: {
          enabled: true,
          mode: "enforce",
          tier_name: "role-req-skip",
          default_action: "run",
          decisions: {
            "fixture-clean-01": { action: "skip", skipped_jobs: ["TYPECHECK"] },
          },
          skipped_job_wall_savings_fraction: 0.2,
          skipped_job_runner_min_savings_fraction: 0.2,
        },
      }),
      dsRoleReq
    );
    expect(roleSkipShadow.ok).toBe(false);
    expect(roleSkipShadow.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);

    // Blocker 2b: "free-suite" word-boundary alias targeting a required status check emits REQUIRED_CHECK_DROPPED
    const dsAlias = buildMultiStratumDataset();
    dsAlias.provenance.required_status_checks = ["free-tests", "free-suite-summary"];
    const aliasSkip = validateCandidatePolicy(
      buildPolicy({
        required_checks_enforced: ["free-tests", "free-suite-summary"],
        fast_lane: {
          enabled: true,
          intercepted_categories: [],
          fast_lane_wall_seconds: 10,
          fast_lane_runner_minutes: 0.2,
          skips_full_suite_jobs: ["free-suite"],
        },
      }),
      dsAlias
    );
    expect(aliasSkip.ok).toBe(false);
    expect(aliasSkip.issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED")).toBe(true);
  });
});
