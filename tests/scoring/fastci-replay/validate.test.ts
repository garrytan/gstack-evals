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

    const ds2 = buildMultiStratumDataset();
    const realFail = ds2.records.find((r) => r.record_id === "fixture-real-suite")!;
    realFail.ground_truth.same_sha_later_passed = true;
    const res2 = validateReplayDataset(ds2);
    expect(res2.ok).toBe(false);
    expect(res2.issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE")).toBe(true);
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
  });
});
