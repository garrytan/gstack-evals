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
  type ValidationResult,
} from "./types.ts";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STRATUM_SET = new Set<string>(REPLAY_STRATA);
const OUTCOME_SET = new Set<string>(REPLAY_OUTCOMES);
const PATH_SET = new Set<string>(EXECUTION_PATHS);
const PRE_MERGE_SET = new Set<string>(PRE_MERGE_CI_STATUSES);

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalize(v);
  }
  return out;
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

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isUnitFraction(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

function validateRecord(rec: ReplayRunRecord, issues: FailClosedIssue[]): void {
  const id = rec.record_id || "(missing-id)";
  if (!rec.record_id || typeof rec.record_id !== "string") {
    issues.push({ code: "INVALID_DATASET", message: "Record is missing a non-empty record_id." });
  }
  if (!STRATUM_SET.has(rec.stratum)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported stratum ${String(rec.stratum)}.`,
      record_ids: [id],
    });
  }
  if (!OUTCOME_SET.has(rec.ground_truth.outcome)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported ground_truth.outcome ${String(rec.ground_truth.outcome)}.`,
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
  if (!PRE_MERGE_SET.has(rec.ground_truth.pre_merge_ci_status)) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Record ${id} has unsupported pre_merge_ci_status ${String(rec.ground_truth.pre_merge_ci_status)}.`,
      record_ids: [id],
    });
  }

  // Enforce strict flake-vs-real separation on ground truth.
  const isFlakeOutcome =
    rec.ground_truth.outcome === "rerun_pass_flake" || rec.ground_truth.outcome === "infra_flake";
  if ((rec.ground_truth.same_sha_later_passed || isFlakeOutcome || rec.stratum === "flake") && rec.ground_truth.is_real_failure) {
    issues.push({
      code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
      message: `Record ${id} marks a rerun-pass or infra flake as is_real_failure=true.`,
      record_ids: [id],
    });
  }
  if (rec.stratum === "held_out_real_failure") {
    if (!rec.ground_truth.is_real_failure) {
      issues.push({
        code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
        message: `Held-out real failure record ${id} must set is_real_failure=true.`,
        record_ids: [id],
      });
    }
    if (rec.ground_truth.same_sha_later_passed) {
      issues.push({
        code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
        message: `Held-out real failure record ${id} passed at identical head_sha and belongs in flake stratum.`,
        record_ids: [id],
      });
    }
  }
  if (rec.stratum === "clean_control" && rec.ground_truth.is_real_failure) {
    issues.push({
      code: "INVALID_DATASET",
      message: `Clean control record ${id} cannot set is_real_failure=true.`,
      record_ids: [id],
    });
  }

  // Isolation sentinels must always be real failures with explicit sentinel_id.
  if (rec.ground_truth.is_isolation_sentinel) {
    if (!rec.ground_truth.is_real_failure || !rec.ground_truth.sentinel_id) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Isolation sentinel record ${id} must set is_real_failure=true and a non-empty sentinel_id.`,
        record_ids: [id],
      });
    }
  }

  // Timing invariants.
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
}

export function validateReplayDataset(dataset: FrozenReplayDataset): ValidationResult {
  const issues: FailClosedIssue[] = [];
  if (!dataset || typeof dataset !== "object") {
    return {
      ok: false,
      issues: [{ code: "INVALID_DATASET", message: "Dataset must be a non-null object." }],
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
  if (!REPO_PATTERN.test(dataset.repo ?? "")) {
    issues.push({
      code: "INVALID_DATASET",
      message: `repo must match owner/name; received ${String(dataset.repo)}.`,
    });
  }
  if (!dataset.provenance || !Array.isArray(dataset.provenance.required_status_checks) || dataset.provenance.required_status_checks.length === 0) {
    issues.push({
      code: "INVALID_DATASET",
      message: "provenance.required_status_checks must contain at least one required status check.",
    });
  }
  if (!dataset.cost_model || !isNonNegativeFinite(dataset.cost_model.linux_per_min_usd) || !isNonNegativeFinite(dataset.cost_model.macos_per_min_usd) || !isNonNegativeFinite(dataset.cost_model.windows_per_min_usd) || !isNonNegativeFinite(dataset.cost_model.public_repo_billable_usd)) {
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
  for (const rec of dataset.records) {
    if (seenIds.has(rec.record_id)) {
      issues.push({
        code: "INVALID_DATASET",
        message: `Duplicate record_id ${rec.record_id}.`,
        record_ids: [rec.record_id],
      });
    }
    seenIds.add(rec.record_id);
    validateRecord(rec, issues);
  }

  return { ok: issues.length === 0, issues };
}

export function validateCandidatePolicy(
  policy: OptimizationCandidatePolicy,
  dataset: FrozenReplayDataset
): ValidationResult {
  const issues: FailClosedIssue[] = [];
  if (!policy || typeof policy !== "object") {
    return {
      ok: false,
      issues: [{ code: "INVALID_POLICY", message: "Policy must be a non-null object." }],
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
  if (policy.treat_flakes_as_real_failures === true) {
    issues.push({
      code: "FLAKE_CONFLATED_WITH_REAL_FAILURE",
      message: "Policy sets treat_flakes_as_real_failures=true; rerun-pass and infra flakes must stay separated from deterministic real failures.",
    });
  }

  // Fail closed if any required status check from the dataset is dropped.
  const enforcedSet = new Set(policy.required_checks_enforced ?? []);
  const dropped = (dataset.provenance?.required_status_checks ?? []).filter((ctx) => !enforcedSet.has(ctx));
  if (dropped.length > 0) {
    issues.push({
      code: "REQUIRED_CHECK_DROPPED",
      message: `Policy drops required status check(s): ${dropped.join(", ")}.`,
    });
  }

  // Fail closed if isolation sentinels are disabled globally or individually.
  const safeRecords = Array.isArray(dataset?.records) ? dataset.records : [];
  if (!policy.enforce_isolation_sentinels) {
    const sentinelRecords = safeRecords
      .filter((r) => r.ground_truth.is_isolation_sentinel)
      .map((r) => r.record_id);
    issues.push({
      code: "ISOLATION_SENTINEL_BYPASSED",
      message: "Policy disables enforce_isolation_sentinels; all isolation sentinels must remain enforced.",
      record_ids: sentinelRecords.length > 0 ? sentinelRecords : undefined,
    });
  }
  const disabledSentinels = new Set(policy.disabled_sentinel_ids ?? []);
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
  if (policy.fast_lane?.enabled) {
    if (!isNonNegativeFinite(policy.fast_lane.fast_lane_wall_seconds)) {
      issues.push({ code: "INVALID_POLICY", message: "fast_lane.fast_lane_wall_seconds must be non-negative and finite." });
    }
    if (!isNonNegativeFinite(policy.fast_lane.fast_lane_runner_minutes)) {
      issues.push({ code: "INVALID_POLICY", message: "fast_lane.fast_lane_runner_minutes must be non-negative and finite." });
    }
  }

  // Validate Track 2 sharding parameters.
  if (policy.sharding?.enabled) {
    const sh = policy.sharding;
    if (sh.target_shard_count !== undefined && (!Number.isInteger(sh.target_shard_count) || sh.target_shard_count < 1)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding.target_shard_count must be a positive integer." });
    }
    if (sh.target_imbalance_ratio !== undefined && (!Number.isFinite(sh.target_imbalance_ratio) || sh.target_imbalance_ratio < 1)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding.target_imbalance_ratio must be >= 1.0." });
    }
    if (sh.setup_reduction_fraction !== undefined && !isUnitFraction(sh.setup_reduction_fraction)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding.setup_reduction_fraction must be in [0, 1]." });
    }
    if (sh.aggregation_wait_cap_seconds !== undefined && !isNonNegativeFinite(sh.aggregation_wait_cap_seconds)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding.aggregation_wait_cap_seconds must be non-negative and finite." });
    }
    if (sh.queue_reduction_fraction !== undefined && !isUnitFraction(sh.queue_reduction_fraction)) {
      issues.push({ code: "INVALID_POLICY", message: "sharding.queue_reduction_fraction must be in [0, 1]." });
    }
  }

  // Validate Track 3 deterministic artifact cache: MUST key all 4 dimensions and fail closed on uncertainty.
  if (policy.artifact_cache?.enabled) {
    const cache = policy.artifact_cache;
    const missingKeys = REQUIRED_CACHE_KEY_FIELDS.filter((field) => cache.key_components?.[field] !== true);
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
    if (cache.bypass_isolation_sentinels_on_hit === true) {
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

  // Validate Track 4 shadow tier parameters.
  if (policy.shadow_tier?.enabled) {
    const st = policy.shadow_tier;
    if (st.mode !== "shadow_only" && st.mode !== "enforce") {
      issues.push({ code: "INVALID_POLICY", message: `shadow_tier.mode must be "shadow_only" or "enforce".` });
    }
    if (st.default_action !== "run" && st.default_action !== "skip") {
      issues.push({ code: "INVALID_POLICY", message: `shadow_tier.default_action must be "run" or "skip".` });
    }
    if (st.skipped_job_wall_savings_fraction !== undefined && !isUnitFraction(st.skipped_job_wall_savings_fraction)) {
      issues.push({ code: "INVALID_POLICY", message: "shadow_tier.skipped_job_wall_savings_fraction must be in [0, 1]." });
    }
    if (st.skipped_job_runner_min_savings_fraction !== undefined && !isUnitFraction(st.skipped_job_runner_min_savings_fraction)) {
      issues.push({ code: "INVALID_POLICY", message: "shadow_tier.skipped_job_runner_min_savings_fraction must be in [0, 1]." });
    }
  }

  return { ok: issues.length === 0, issues };
}
