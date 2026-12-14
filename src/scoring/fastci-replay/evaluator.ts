// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic keyless CI optimization replay evaluator (fastci-replay.v1).

import {
  DEFAULT_REPLAY_TARGETS,
  FASTCI_SCHEMA_VERSION,
  type CriticalPathWallSummary,
  type DetectionAndCoverageSummary,
  type FailClosedIssue,
  type FailureLatencySummary,
  type FastciReplayReport,
  type FrozenReplayDataset,
  type OptimizationCandidatePolicy,
  type PerRecordReplayOutcome,
  type PrimaryMetricSummary,
  type ReplayRunRecord,
  type ReplayTargets,
  type RunnerMinutesCapacitySummary,
  type ShadowTierReport,
} from "./types.ts";
import {
  computeDatasetDigest,
  findRequiredChecksTargetedBySkipSpecs,
  isFailingJobConclusion,
  jobMatchesSkipSpec,
  resolvePrimaryRequiredCheck,
  sha256Hex,
  validateCandidatePolicy,
  validateReplayDataset,
  validateReplayTargets,
} from "./validate.ts";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function safeRatio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return round2(numerator / denominator);
}

export function safePctDelta(candidate: number | null, baseline: number | null): number | null {
  if (candidate === null || baseline === null) return null;
  if (!Number.isFinite(candidate) || !Number.isFinite(baseline) || baseline === 0) {
    return null;
  }
  return round2(((candidate - baseline) / baseline) * 100);
}

export function quantileOrNull(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 1) return null;
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  // Uses lower-rank index floor(p * (n - 1)) to match the sealed Milestone 1 baseline summary.
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return round1(sorted[idx]!);
}

export function quantile2OrNull(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 1) return null;
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return round2(sorted[idx]!);
}

export function meanOrNull(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  return round2(finite.reduce((a, b) => a + b, 0) / finite.length);
}

function pctWithinOrNull(values: readonly number[], threshold: number): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const count = finite.filter((v) => v <= threshold).length;
  return round2((count / finite.length) * 100);
}

function deterministicUnitHash(seed: string): number {
  const hex = sha256Hex(seed).slice(0, 8);
  const intVal = Number.parseInt(hex, 16);
  return intVal / 0x100000000;
}



const STANDARD_KNOWN_JOB_ROLES = [
  "shard",
  "free_suite_shard",
  "typecheck",
  "windows",
  "macos",
  "quick",
  "docs_lane",
  "docs_scope",
  "plan",
  "reuse",
  "observer",
  "other",
  "lint",
  "test",
  "build",
  "e2e",
  "integration",
] as const;

function baselineRecordListCostUsd(
  rec: ReplayRunRecord,
  dataset: FrozenReplayDataset
): number {
  const cm = dataset?.cost_model;
  if (!cm) return 0;
  if (rec.timing.equivalent_list_cost_usd > 0) {
    return rec.timing.equivalent_list_cost_usd;
  }
  const os = rec.timing.runner_minutes_by_os;
  const osCost =
    os.linux * cm.linux_per_min_usd +
    os.macos * cm.macos_per_min_usd +
    os.windows * cm.windows_per_min_usd;
  if (osCost > 0) return osCost;
  return rec.timing.runner_minutes_total > 0
    ? rec.timing.runner_minutes_total * cm.linux_per_min_usd
    : 0;
}

function estimateListCostUsd(
  runnerMinutes: number,
  rec: ReplayRunRecord,
  dataset: FrozenReplayDataset
): number {
  const cm = dataset?.cost_model;
  if (!cm) return 0;
  const baseTotal = rec.timing.runner_minutes_total;
  const baseCost = baselineRecordListCostUsd(rec, dataset);
  if (Math.abs(runnerMinutes - baseTotal) < 1e-9) {
    return baseCost;
  }
  if (baseTotal <= 0) {
    return runnerMinutes * cm.linux_per_min_usd;
  }
  return baseCost * (runnerMinutes / baseTotal);
}

function sanitizeTargets(targets: ReplayTargets | null | undefined): ReplayTargets {
  const isNonNeg = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  return {
    first_actionable_failure_target_s: isNonNeg(targets?.first_actionable_failure_target_s)
      ? targets.first_actionable_failure_target_s
      : DEFAULT_REPLAY_TARGETS.first_actionable_failure_target_s,
    fast_feedback_target_s: isNonNeg(targets?.fast_feedback_target_s)
      ? targets.fast_feedback_target_s
      : DEFAULT_REPLAY_TARGETS.fast_feedback_target_s,
    ordinary_merge_ready_p50_target_s: isNonNeg(targets?.ordinary_merge_ready_p50_target_s)
      ? targets.ordinary_merge_ready_p50_target_s
      : DEFAULT_REPLAY_TARGETS.ordinary_merge_ready_p50_target_s,
    ordinary_merge_ready_p95_target_s: isNonNeg(targets?.ordinary_merge_ready_p95_target_s)
      ? targets.ordinary_merge_ready_p95_target_s
      : DEFAULT_REPLAY_TARGETS.ordinary_merge_ready_p95_target_s,
    missed_real_failures_max:
      targets?.missed_real_failures_max === 0 ? 0 : DEFAULT_REPLAY_TARGETS.missed_real_failures_max,
    bypassed_isolation_sentinels_max:
      targets?.bypassed_isolation_sentinels_max === 0
        ? 0
        : DEFAULT_REPLAY_TARGETS.bypassed_isolation_sentinels_max,
  };
}

function buildEmptyFailClosedReport(
  dataset: FrozenReplayDataset | null | undefined,
  policy: OptimizationCandidatePolicy | null | undefined,
  targets: ReplayTargets,
  issues: FailClosedIssue[],
  datasetDigest: string
): FastciReplayReport {
  const expectedReqChecks = Array.isArray(dataset?.provenance?.required_status_checks)
    ? dataset.provenance.required_status_checks
    : [];
  const enforcedArr = Array.isArray(policy?.required_checks_enforced) ? policy.required_checks_enforced : [];
  const enforcedSet = new Set(enforcedArr);
  const droppedReqChecks = expectedReqChecks.filter((c) => !enforcedSet.has(c));

  return {
    schema_version: FASTCI_SCHEMA_VERSION,
    dataset_id: typeof dataset?.dataset_id === "string" ? dataset.dataset_id : "",
    dataset_digest_sha256: datasetDigest,
    repo: typeof dataset?.repo === "string" ? dataset.repo : "",
    policy_id: typeof policy?.policy_id === "string" ? policy.policy_id : "",
    targets: sanitizeTargets(targets),
    verdict: "FAIL",
    fail_closed_reasons: issues,
    gates: {
      zero_missed_real_failures: false,
      zero_bypassed_isolation_sentinels: false,
      required_checks_intact: false,
      cache_safety_ok: false,
      flake_separation_ok: false,
      merge_ready_measurement_ok: false,
      shadow_tier_safe: false,
    },
    primary_metric_revision_to_merge_eligible: {
      ordinary_code_pr_count: 0,
      baseline_p50_s: null,
      candidate_p50_s: null,
      delta_p50_s: null,
      delta_p50_pct: null,
      meets_p50_target: null,
      baseline_p95_s: null,
      candidate_p95_s: null,
      delta_p95_s: null,
      delta_p95_pct: null,
      meets_p95_target: null,
    },
    three_separate_quantities: {
      critical_path_wall_including_queueing: {
        baseline_p50_s: null,
        candidate_p50_s: null,
        delta_p50_s: null,
        baseline_p95_s: null,
        candidate_p95_s: null,
        delta_p95_s: null,
        baseline_queued_p50_s: null,
        candidate_queued_p50_s: null,
        baseline_queued_p95_s: null,
        candidate_queued_p95_s: null,
        baseline_active_run_p50_s: null,
        candidate_active_run_p50_s: null,
        baseline_active_run_p95_s: null,
        candidate_active_run_p95_s: null,
      },
      total_runner_minutes_including_retries_and_parallel: {
        baseline_p50_min: null,
        candidate_p50_min: null,
        delta_p50_min: null,
        delta_p50_pct: null,
        baseline_p95_min: null,
        candidate_p95_min: null,
        baseline_sum_min: 0,
        candidate_sum_min: 0,
        delta_sum_min: 0,
        delta_sum_pct: null,
        baseline_equiv_list_cost_usd_sum: 0,
        candidate_equiv_list_cost_usd_sum: 0,
        delta_equiv_list_cost_usd_sum: 0,
        public_repo_billed_usd:
          typeof dataset?.cost_model?.public_repo_billable_usd === "number" &&
          Number.isFinite(dataset.cost_model.public_repo_billable_usd)
            ? dataset.cost_model.public_repo_billable_usd
            : 0,
      },
      required_check_coverage_and_failure_detection: {
        required_checks_expected: expectedReqChecks.length,
        required_checks_enforced: Math.max(0, expectedReqChecks.length - droppedReqChecks.length),
        required_checks_dropped: droppedReqChecks,
        mean_required_check_coverage: null,
        real_failures_total: 0,
        real_failures_caught: 0,
        real_failures_missed: 0,
        missed_real_failure_ids: [],
        isolation_sentinels_total: 0,
        isolation_sentinels_caught: 0,
        isolation_sentinels_bypassed: 0,
        bypassed_sentinel_record_ids: [],
        incremental_detections: 0,
        faster_failure_detections: 0,
        flakes_total: 0,
        rerun_pass_flakes: 0,
        infra_flakes: 0,
      },
    },
    failure_latency: {
      held_out_real_failures_n: 0,
      baseline_first_failure_p50_s: null,
      candidate_first_failure_p50_s: null,
      delta_first_failure_p50_s: null,
      meets_30s_first_failure_p50_target: null,
      baseline_first_failure_p95_s: null,
      candidate_first_failure_p95_s: null,
      delta_first_failure_p95_s: null,
      meets_90s_feedback_p95_target: null,
      baseline_pct_within_30s: null,
      candidate_pct_within_30s: null,
      baseline_pct_within_90s: null,
      candidate_pct_within_90s: null,
    },
    shadow_tier_report: null,
    per_record: [],
  };
}

export function evaluateReplayPolicy(
  dataset: FrozenReplayDataset,
  policy: OptimizationCandidatePolicy,
  targets: ReplayTargets = DEFAULT_REPLAY_TARGETS
): FastciReplayReport {
  const dsValidation = validateReplayDataset(dataset);
  const polValidation = validateCandidatePolicy(policy, dataset);
  const targetsValidation = validateReplayTargets(targets);
  const issues: FailClosedIssue[] = [
    ...dsValidation.issues,
    ...polValidation.issues,
    ...targetsValidation.issues,
  ];

  let datasetDigest = "";
  let digestFailed = false;
  try {
    datasetDigest = computeDatasetDigest(dataset);
  } catch (err) {
    digestFailed = true;
    datasetDigest = "";
    const detail = err instanceof Error ? err.message : String(err);
    issues.push({
      code: "INVALID_DATASET",
      message: `Failed to compute canonical dataset digest: ${detail}`,
    });
  }

  // Never replay malformed datasets, malformed policies, or malformed targets.
  const hasStructuralInvalidity =
    digestFailed ||
    !dsValidation.ok ||
    !targetsValidation.ok ||
    !policy ||
    typeof policy !== "object" ||
    polValidation.issues.some((i) => i.code === "INVALID_POLICY" || i.code === "INVALID_DATASET");
  if (hasStructuralInvalidity) {
    return buildEmptyFailClosedReport(dataset, policy, targets, issues, datasetDigest);
  }

  const enforcedSet = new Set(policy.required_checks_enforced ?? []);
  const expectedReqChecks = dataset.provenance.required_status_checks;
  const safeRecords = dataset.records;
  const fastLane = policy.fast_lane?.enabled ? policy.fast_lane : null;
  const sharding = policy.sharding?.enabled ? policy.sharding : null;
  const shadow = policy.shadow_tier?.enabled ? policy.shadow_tier : null;

  const policySkipSpecs: string[] = [
    ...(fastLane?.skips_full_suite_jobs ?? []),
    ...(shadow ? Object.values(shadow.decisions).flatMap((dec) => dec.skipped_jobs ?? []) : []),
  ];
  const skipTargetedReqChecks = new Set(
    findRequiredChecksTargetedBySkipSpecs(policySkipSpecs, expectedReqChecks, safeRecords)
  );
  const droppedReqChecks = expectedReqChecks.filter(
    (c) => !enforcedSet.has(c) || skipTargetedReqChecks.has(c)
  );

  const cacheSafetyOk = !issues.some(
    (i) => i.code === "CACHE_KEY_INCOMPLETE" || i.code === "CACHE_FAIL_OPEN"
  );
  const cacheUsable = Boolean(
    policy.artifact_cache?.enabled && cacheSafetyOk && !policy.artifact_cache.bypass_isolation_sentinels_on_hit
  );
  const disabledSentinels = new Set(policy.disabled_sentinel_ids ?? []);

  const fastCatchIds = new Set(fastLane?.catch_record_ids ?? []);
  const fastMissIds = new Set(fastLane?.miss_record_ids ?? []);
  const fastCategories = new Set(fastLane?.intercepted_categories ?? []);
  const fastRoles = new Set(
    (fastLane?.intercepted_job_roles ?? []).filter((r) => r !== "aggregate")
  );
  const fastSkips = fastLane?.skips_full_suite_jobs ?? [];

  const primaryRes = resolvePrimaryRequiredCheck(dataset.provenance, expectedReqChecks);
  const primaryReqCheckName = primaryRes.ok ? primaryRes.check : null;

  const knownRoles = new Set<string>(STANDARD_KNOWN_JOB_ROLES);
  for (const r of safeRecords) {
    for (const j of r.jobs) {
      if (j.role && j.role !== "aggregate") {
        knownRoles.add(j.role.trim().toLowerCase());
      }
    }
  }

  const perRecord: PerRecordReplayOutcome[] = [];
  const missedRealIds: string[] = [];
  const bypassedSentinelIds: string[] = [];

  let realFailuresTotal = 0;
  let realFailuresCaught = 0;
  let isolationSentinelsTotal = 0;
  let isolationSentinelsCaught = 0;
  let incrementalDetections = 0;
  let fasterFailureDetections = 0;
  let flakesTotal = 0;
  let rerunPassFlakes = 0;
  let infraFlakes = 0;

  let baselineCostSum = 0;
  let candidateCostSum = 0;

  // Shadow tier counters
  let shadowEvaluated = 0;
  let shadowWouldSkipTotal = 0;
  let shadowWouldSkipClean = 0;
  let shadowWouldSkipFlakes = 0;
  let shadowWouldSkipReal = 0;
  let shadowWouldSkipSentinels = 0;
  const shadowMissedRealIds: string[] = [];
  let shadowProjectedRunnerMinSaved = 0;
  const shadowBaselineOrdinaryWalls: number[] = [];
  const shadowProjectedOrdinaryWalls: number[] = [];

  for (const rec of safeRecords) {
    const gt = rec.ground_truth;
    const t = rec.timing;

    const isFlakeRecord =
      rec.stratum === "flake" || gt.outcome === "rerun_pass_flake" || gt.outcome === "infra_flake";
    if (isFlakeRecord) {
      flakesTotal++;
      if (gt.outcome === "rerun_pass_flake" || gt.same_sha_later_passed) rerunPassFlakes++;
      else infraFlakes++;
    }
    if (gt.is_real_failure) realFailuresTotal++;
    if (gt.is_isolation_sentinel) isolationSentinelsTotal++;

    // Shadow tier decision for this record (own-property lookup only)
    const shadowDec = shadow
      ? Object.hasOwn(shadow.decisions, rec.record_id)
        ? shadow.decisions[rec.record_id]!
        : { action: shadow.default_action }
      : null;
    const shadowSkipsRecord = shadowDec?.action === "skip";
    const shadowSkipJobs = shadowDec?.skipped_jobs ?? [];
    const shadowSkipsAllJobs =
      shadowSkipsRecord &&
      (shadowSkipJobs.length === 0 || shadowSkipJobs.some((s) => s.trim() === "*"));
    const shadowMatchesAnyRecordJob =
      shadowSkipsRecord &&
      (shadowSkipsAllJobs ||
        rec.jobs.some(
          (j) => j.role !== "aggregate" && jobMatchesSkipSpec(j.name, j.role, shadowSkipJobs)
        ));

    // Check whether fast lane catches this record (aggregate summary jobs never qualify as fast-lane interception)
    let fastLaneCatches = false;
    if (fastLane && gt.is_real_failure && !fastMissIds.has(rec.record_id)) {
      if (fastCatchIds.has(rec.record_id)) {
        fastLaneCatches = true;
      } else if (fastCategories.has(gt.failure_category)) {
        fastLaneCatches = true;
      } else if (
        fastRoles.size > 0 &&
        rec.jobs.some(
          (j) =>
            j.role !== "aggregate" &&
            isFailingJobConclusion(j.conclusion) &&
            fastRoles.has(j.role)
        )
      ) {
        fastLaneCatches = true;
      }
    }

    // Evaluate skip coverage across individual tracks AND their active union (prevents cross-track split-skip bypasses)
    const aggregateJobNames = new Set(
      rec.jobs.filter((j) => j.role === "aggregate").map((j) => j.name)
    );
    const failedJobs = rec.jobs.filter(
      (j) => isFailingJobConclusion(j.conclusion) && j.role !== "aggregate"
    );
    const failedJobNames = [
      ...new Set([
        ...failedJobs.map((j) => j.name),
        ...gt.failed_jobs.filter((name) => !aggregateJobNames.has(name)),
      ]),
    ];
    const sentinelJobs = rec.jobs.filter(
      (j) => j.is_sentinel_job === true && j.role !== "aggregate"
    );
    const failingNonAggSentinelJobs = sentinelJobs.filter(
      (j) => isFailingJobConclusion(j.conclusion) || failedJobNames.includes(j.name)
    );
    const unrepresentedGtFailedJobs = gt.failed_jobs.filter(
      (name) => !aggregateJobNames.has(name) && !rec.jobs.some((j) => j.name === name && j.role !== "aggregate")
    );

    const hasFastSkipSpecs = fastSkips.length > 0;
    const fastSkipsAllJobs = fastSkips.some((s) => s.trim() === "*");
    const enforcedShadowSkipsRecord = shadow?.mode === "enforce" && shadowSkipsRecord;

    const jobSkippedByFast = (name: string): boolean => {
      if (fastSkipsAllJobs) return true;
      if (!hasFastSkipSpecs) return false;
      const matchingRows = rec.jobs.filter((j) => j.name === name && j.role !== "aggregate");
      if (matchingRows.length > 0) {
        return matchingRows.some((row) => jobMatchesSkipSpec(name, row.role, fastSkips));
      }
      return (
        jobMatchesSkipSpec(name, "", fastSkips) ||
        fastSkips.some((spec) => knownRoles.has(spec.trim().toLowerCase()))
      );
    };

    const jobSkippedByShadow = (name: string): boolean => {
      if (!shadowSkipsRecord) return false;
      if (shadowSkipsAllJobs) return true;
      const matchingRows = rec.jobs.filter((j) => j.name === name && j.role !== "aggregate");
      if (matchingRows.length > 0) {
        return matchingRows.some((row) => jobMatchesSkipSpec(name, row.role, shadowSkipJobs));
      }
      return (
        jobMatchesSkipSpec(name, "", shadowSkipJobs) ||
        shadowSkipJobs.some((spec) => knownRoles.has(spec.trim().toLowerCase()))
      );
    };

    const jobSkippedByCombined = (name: string): boolean =>
      jobSkippedByFast(name) || (enforcedShadowSkipsRecord && jobSkippedByShadow(name));

    const jobSkippedIfShadowEnforced = (name: string): boolean =>
      jobSkippedByFast(name) || jobSkippedByShadow(name);

    const shadowTouchesAnyFailedJob =
      shadowSkipsAllJobs ||
      (failedJobNames.length === 0 && shadowSkipsRecord) ||
      (failedJobNames.length > 0 && failedJobNames.some(jobSkippedByShadow));

    const allFailedJobsSkippedByShadow =
      shadowSkipsRecord &&
      shadowTouchesAnyFailedJob &&
      (shadowSkipsAllJobs ||
        failedJobNames.length === 0 ||
        failedJobNames.every(jobSkippedIfShadowEnforced));

    const allFailedJobsSkippedCombined =
      fastSkipsAllJobs ||
      (enforcedShadowSkipsRecord && shadowSkipsAllJobs) ||
      (failedJobNames.length === 0
        ? hasFastSkipSpecs || enforcedShadowSkipsRecord
        : failedJobNames.every(jobSkippedByCombined));

    const shadowSkipsAnySentinelJob =
      gt.is_isolation_sentinel &&
      shadowSkipsRecord &&
      (shadowSkipsAllJobs ||
        allFailedJobsSkippedByShadow ||
        sentinelJobs.some((j) => jobSkippedByShadow(j.name)) ||
        (failingNonAggSentinelJobs.length === 0
          ? failedJobNames.some(jobSkippedByShadow)
          : unrepresentedGtFailedJobs.some(jobSkippedByShadow)));

    const combinedSkipsAnySentinelJob =
      gt.is_isolation_sentinel &&
      (fastSkipsAllJobs ||
        (enforcedShadowSkipsRecord && shadowSkipsAllJobs) ||
        allFailedJobsSkippedCombined ||
        sentinelJobs.some((j) => jobSkippedByCombined(j.name)) ||
        (failingNonAggSentinelJobs.length === 0
          ? failedJobNames.some(jobSkippedByCombined)
          : unrepresentedGtFailedJobs.some(jobSkippedByCombined)));

    // Record shadow tier projections cleanly before enforcement adjustments
    if (shadow) {
      shadowEvaluated++;
      const wallFrac = shadow.skipped_job_wall_savings_fraction ?? 0;
      const runMinFrac = shadow.skipped_job_runner_min_savings_fraction ?? 0;
      if (rec.stratum === "clean_control" && rec.is_ordinary_code_pr) {
        shadowBaselineOrdinaryWalls.push(t.critical_path_wall_seconds);
        shadowProjectedOrdinaryWalls.push(
          shadowMatchesAnyRecordJob
            ? round1(t.critical_path_wall_seconds * (1 - wallFrac))
            : t.critical_path_wall_seconds
        );
      }
      if (shadowSkipsRecord) {
        shadowWouldSkipTotal++;
        if (shadowMatchesAnyRecordJob) {
          shadowProjectedRunnerMinSaved += t.runner_minutes_total * runMinFrac;
        }
        if (rec.stratum === "clean_control") shadowWouldSkipClean++;
        if (isFlakeRecord) shadowWouldSkipFlakes++;
        if (gt.is_real_failure && allFailedJobsSkippedByShadow && !fastLaneCatches) {
          shadowWouldSkipReal++;
          shadowMissedRealIds.push(rec.record_id);
        }
        if (shadowSkipsAnySentinelJob) {
          shadowWouldSkipSentinels++;
          if (!shadowMissedRealIds.includes(rec.record_id)) {
            shadowMissedRealIds.push(rec.record_id);
          }
        }
      }
    }

    // Isolation sentinel bypass evaluation (fast lane NEVER substitutes for a real-HOME isolation sentinel)
    let bypassedSentinel = false;
    if (gt.is_isolation_sentinel) {
      if (!policy.enforce_isolation_sentinels) bypassedSentinel = true;
      if (gt.sentinel_id && disabledSentinels.has(gt.sentinel_id)) bypassedSentinel = true;
      if (policy.artifact_cache?.enabled && policy.artifact_cache.bypass_isolation_sentinels_on_hit) {
        bypassedSentinel = true;
      }
      if (combinedSkipsAnySentinelJob || allFailedJobsSkippedCombined) bypassedSentinel = true;
      if (fastMissIds.has(rec.record_id)) bypassedSentinel = true;
    }

    // Real failure catch vs miss evaluation
    let caught = !gt.is_real_failure;
    let missedReal = false;
    let incrementalDetection = false;

    if (gt.is_real_failure) {
      const wasPreMergeMissed = gt.pre_merge_ci_status === "missed";
      if (wasPreMergeMissed) {
        // Post-merge regression that baseline pre-merge CI missed: only caught if candidate explicitly adds detection
        caught = fastLaneCatches && !bypassedSentinel;
        incrementalDetection = caught;
        // Retain baseline-miss exemption strictly for post-merge regressions, never for held-out real failures
        missedReal = rec.stratum === "held_out_real_failure" && !caught;
      } else {
        // Baseline pre-merge CI caught this real failure; candidate MUST NOT miss it!
        const droppedByCombinedSkips = allFailedJobsSkippedCombined && !fastLaneCatches;
        const explicitlyMissed = fastMissIds.has(rec.record_id);
        const droppedBySentinelBypass = bypassedSentinel;
        missedReal = droppedByCombinedSkips || explicitlyMissed || droppedBySentinelBypass;
        caught = !missedReal;
      }
    }

    if (gt.is_real_failure) {
      if (caught) realFailuresCaught++;
      if (missedReal) missedRealIds.push(rec.record_id);
    }
    if (gt.is_isolation_sentinel) {
      if (bypassedSentinel) bypassedSentinelIds.push(rec.record_id);
      else isolationSentinelsCaught++;
    }
    if (incrementalDetection) incrementalDetections++;

    // --- Compute candidate critical-path wall (active + queued) and runner-minutes ---
    let candActiveRunS = t.critical_path_run_seconds;
    let candQueuedS = t.queued_seconds;
    let candRunnerMin = t.runner_minutes_total;

    // Track 2: Sharding, setup amortization, and aggregation wait cap
    if (sharding) {
      const baseShards = t.shard_count;
      const baseSetupP50 = t.setup_seconds_p50 ?? 0;
      const setupRed = sharding.setup_reduction_fraction ?? 0;
      const effSetupS = baseSetupP50 * (1 - setupRed);

      // Setup savings on existing shards
      if (baseShards > 0 && baseSetupP50 > 0 && setupRed > 0) {
        const setupSavedPerShardS = baseSetupP50 * setupRed;
        candActiveRunS = Math.max(0, candActiveRunS - setupSavedPerShardS);
        candRunnerMin = Math.max(0, candRunnerMin - (baseShards * setupSavedPerShardS) / 60);
      }

      // Shard rebalancing & target shard count adjustment: run ONLY when explicitly requested,
      // and calibrate strictly against observed baseline max test duration so a no-op yields 0 delta.
      const rebalanceRequested =
        sharding.target_shard_count !== undefined || sharding.target_imbalance_ratio !== undefined;
      if (rebalanceRequested && baseShards > 0 && t.shard_max_seconds !== null && t.shard_p50_seconds !== null) {
        const baseShardMaxTestS =
          t.shard_test_seconds.length > 0
            ? Math.max(...t.shard_test_seconds)
            : Math.max(0, t.shard_max_seconds - baseSetupP50);
        const baseTestTotalS =
          t.shard_test_seconds.length > 0
            ? t.shard_test_seconds.reduce((a, b) => a + b, 0)
            : baseShards * Math.max(0, t.shard_p50_seconds - baseSetupP50);
        const targetShards = sharding.target_shard_count ?? baseShards;
        const baseMeanTest = baseShards > 0 ? baseTestTotalS / baseShards : 0;
        const baseObservedImb =
          t.shard_imbalance_ratio !== null
            ? Math.max(1, t.shard_imbalance_ratio)
            : baseMeanTest > 0
              ? Math.max(1, baseShardMaxTestS / baseMeanTest)
              : 1;
        const targetImb =
          sharding.target_imbalance_ratio !== undefined
            ? Math.min(baseObservedImb, sharding.target_imbalance_ratio)
            : baseObservedImb;
        const imbScale = baseObservedImb > 0 ? targetImb / baseObservedImb : 1;
        const shardScale = targetShards > 0 ? baseShards / targetShards : 1;

        const floorMeanTest = targetShards > 0 ? baseTestTotalS / targetShards : 0;
        const newShardMaxTestS =
          targetShards === baseShards && Math.abs(imbScale - 1) < 1e-9
            ? baseShardMaxTestS
            : Math.max(floorMeanTest, baseShardMaxTestS * shardScale * imbScale);
        const shardTestDeltaS = newShardMaxTestS - baseShardMaxTestS;
        if (Math.abs(shardTestDeltaS) > 1e-9) {
          candActiveRunS = Math.max(Math.min(candActiveRunS, 1), candActiveRunS + shardTestDeltaS);
        }

        // Adding or removing shards changes total runner-minutes via setup overhead on added/removed machines!
        const shardCountDelta = targetShards - baseShards;
        if (shardCountDelta !== 0) {
          candRunnerMin = Math.max(0, candRunnerMin + (shardCountDelta * effSetupS) / 60);
        }
      }

      // Aggregation wait cap (reduces queued_seconds)
      if (
        sharding.aggregation_wait_cap_seconds !== undefined &&
        t.aggregation_wait_seconds !== null &&
        t.aggregation_wait_seconds > sharding.aggregation_wait_cap_seconds
      ) {
        const savedAggWaitS = t.aggregation_wait_seconds - sharding.aggregation_wait_cap_seconds;
        candQueuedS = Math.max(0, candQueuedS - savedAggWaitS);
      }

      // Static queue reduction applies before Track 1 so initialQueueCapS observes the reduced queue.
      if (sharding.queue_reduction_fraction !== undefined && sharding.queue_reduction_fraction > 0) {
        candQueuedS = candQueuedS * (1 - sharding.queue_reduction_fraction);
      }
    }

    // Track 3: Deterministic artifact cache (ONLY when completely keyed and fail-closed!)
    // Hash is seeded by dataset_id + record_id (NOT policy_id) so paired policy comparisons share the exact hit subset.
    if (cacheUsable && policy.artifact_cache) {
      const hitRate = policy.artifact_cache.hit_rate_on_clean_controls ?? 0;
      const eligibleForHit =
        hitRate > 0 &&
        rec.stratum === "clean_control" &&
        !gt.is_real_failure &&
        !gt.is_isolation_sentinel &&
        deterministicUnitHash(`${dataset.dataset_id}:${rec.record_id}:cache`) < hitRate;
      if (eligibleForHit) {
        const setupSaveFrac = policy.artifact_cache.setup_hit_savings_fraction ?? 0;
        const testSaveFrac = policy.artifact_cache.test_hit_savings_fraction ?? 0;
        const baseSetupS = (t.setup_seconds_p50 ?? 0) * (1 - (sharding?.setup_reduction_fraction ?? 0));
        const setupSavedS = baseSetupS * setupSaveFrac;
        const activeTestPortionS = Math.max(0, candActiveRunS - baseSetupS);
        const testSavedS = activeTestPortionS * testSaveFrac;
        const activeFloor = Math.min(candActiveRunS, 1);
        candActiveRunS = Math.max(activeFloor, candActiveRunS - setupSavedS - testSavedS);

        const effectiveShards = t.shard_count > 0 ? (sharding?.target_shard_count ?? t.shard_count) : 0;
        const setupRunMinSaved = effectiveShards > 0 ? (effectiveShards * setupSavedS) / 60 : 0;
        const savedRunMin = setupRunMinSaved + candRunnerMin * testSaveFrac * 0.7;
        const runMinFloor = Math.min(candRunnerMin, 0.1);
        candRunnerMin = Math.max(runMinFloor, candRunnerMin - savedRunMin);
      }
    }

    const useDynamicQueueScale = Boolean(
      sharding &&
        !(sharding.queue_reduction_fraction !== undefined && sharding.queue_reduction_fraction > 0) &&
        sharding.queue_scale_with_runner_minutes &&
        t.runner_minutes_total > 0
    );

    // Track 4: Enforced shadow tier reductions on full-suite work apply BEFORE Track 1 so fast_lane runner-minutes are never discounted.
    if (shadow && shadow.mode === "enforce" && shadowMatchesAnyRecordJob) {
      const wallFrac = shadow.skipped_job_wall_savings_fraction ?? 0;
      const runMinFrac = shadow.skipped_job_runner_min_savings_fraction ?? 0;
      candActiveRunS = Math.max(0, candActiveRunS * (1 - wallFrac));
      if (!useDynamicQueueScale) {
        candQueuedS = Math.max(0, candQueuedS * (1 - wallFrac));
      }
      candRunnerMin = Math.max(0, candRunnerMin * (1 - runMinFrac));
    }

    // Recompute surviving full-suite first failure latency when any failing job is skipped
    const anyFailedJobSkippedCombined = failedJobNames.some(jobSkippedByCombined);
    let survivingSuiteFirstFailureS: number | null = t.first_actionable_failure_seconds;
    if (gt.is_real_failure && caught && anyFailedJobSkippedCombined) {
      const survivingFailedNames = failedJobNames.filter((name) => !jobSkippedByCombined(name));
      if (survivingFailedNames.length === 0) {
        survivingSuiteFirstFailureS = null;
      } else {
        let earliestSurviving: number | null = null;
        let allMeasured = true;
        for (const name of survivingFailedNames) {
          const failingRows = rec.jobs.filter(
            (j) => j.name === name && j.role !== "aggregate" && isFailingJobConclusion(j.conclusion)
          );
          const candidateRows =
            failingRows.length > 0
              ? failingRows
              : rec.jobs.filter((j) => j.name === name && j.role !== "aggregate");
          if (candidateRows.length === 0) {
            allMeasured = false;
            break;
          }
          const finiteAttempts = candidateRows
            .map((row) => row.retry_attempt)
            .filter((a) => typeof a === "number" && Number.isFinite(a));
          if (finiteAttempts.length !== candidateRows.length) {
            allMeasured = false;
            break;
          }
          const earliestAttempt = Math.min(...finiteAttempts);
          const earliestAttemptRows = candidateRows.filter(
            (row) => row.retry_attempt === earliestAttempt
          );
          if (
            earliestAttemptRows.some(
              (row) =>
                row.queued_s === null ||
                !Number.isFinite(row.queued_s) ||
                row.duration_s === null ||
                !Number.isFinite(row.duration_s)
            )
          ) {
            allMeasured = false;
            break;
          }
          const tFail = Math.min(
            ...earliestAttemptRows.map((row) => round1(row.queued_s! + row.duration_s!))
          );
          if (earliestSurviving === null || tFail < earliestSurviving) {
            earliestSurviving = tFail;
          }
        }
        survivingSuiteFirstFailureS = allMeasured ? earliestSurviving : null;
      }
    }

    // Track 1: Fast lane capacity cost & failure-detection acceleration (only when failure is genuinely caught!)
    let candFirstFailureS: number | null = missedReal ? null : survivingSuiteFirstFailureS;
    if (fastLane) {
      const preFastRunnerMin = candRunnerMin;
      candRunnerMin += fastLane.fast_lane_runner_minutes;
      if (fastLaneCatches && gt.is_real_failure && caught) {
        const initialQueueCapS = Math.min(candQueuedS, 5);
        const fastDetectS = round1(fastLane.fast_lane_wall_seconds + initialQueueCapS);
        const candidateLatency =
          survivingSuiteFirstFailureS === null
            ? fastDetectS
            : Math.min(fastDetectS, survivingSuiteFirstFailureS);
        candFirstFailureS = candidateLatency;
        if (
          t.first_actionable_failure_seconds !== null &&
          candidateLatency < t.first_actionable_failure_seconds
        ) {
          fasterFailureDetections++;
        }
        if (fastLane.fail_fast_cancels_remaining_shards && t.workflow_wall_seconds > 0) {
          const runFrac = Math.min(1, Math.max(0.1, fastDetectS / t.workflow_wall_seconds));
          candRunnerMin = round2(fastLane.fast_lane_runner_minutes + preFastRunnerMin * runFrac);
        }
      }
    }

    // Track 2 dynamic queue scaling applied AFTER all tracks finish updating candRunnerMin
    if (useDynamicQueueScale) {
      const capRatio = candRunnerMin / t.runner_minutes_total;
      candQueuedS = candQueuedS * capRatio;
    }

    const timingUnmodified =
      Math.abs(candActiveRunS - t.critical_path_run_seconds) < 1e-9 &&
      Math.abs(candQueuedS - t.queued_seconds) < 1e-9;
    const runnerMinUnmodified = Math.abs(candRunnerMin - t.runner_minutes_total) < 1e-9;

    let candCritWallS: number;
    if (timingUnmodified) {
      candActiveRunS = t.critical_path_run_seconds;
      candQueuedS = t.queued_seconds;
      candCritWallS = t.critical_path_wall_seconds;
    } else {
      candActiveRunS = round1(Math.max(0, candActiveRunS));
      candQueuedS = round1(Math.max(0, candQueuedS));
      candCritWallS = round1(candQueuedS + candActiveRunS);
    }
    candRunnerMin = runnerMinUnmodified ? t.runner_minutes_total : round2(Math.max(0, candRunnerMin));

    // End-to-end revision-to-merge-eligible time across ALL required checks (continuous, monotone, preserving non-primary start-lag & unmeasured floors)
    let candRevToMergeS: number | null = null;
    if (t.revision_to_merge_eligible_seconds !== null) {
      const baseRev = t.revision_to_merge_eligible_seconds;
      const deltaCrit = candCritWallS - t.critical_path_wall_seconds;
      if (Math.abs(deltaCrit) < 1e-9) {
        candRevToMergeS = baseRev;
      } else {
        const primaryNorm = primaryReqCheckName ? primaryReqCheckName.toLowerCase() : null;
        const primaryCheck = primaryNorm
          ? rec.required_checks.find((rc) => rc.context.toLowerCase() === primaryNorm)
          : undefined;
        const otherChecks = primaryNorm
          ? rec.required_checks.filter((rc) => rc.context.toLowerCase() !== primaryNorm)
          : rec.required_checks;
        const otherReqWalls = otherChecks
          .map((rc) => rc.wall_seconds)
          .filter((w): w is number => w !== null && Number.isFinite(w));
        const maxOtherReqS = otherReqWalls.length > 0 ? Math.max(...otherReqWalls) : 0;
        const rawPrimaryWall =
          primaryCheck && primaryCheck.wall_seconds !== null && Number.isFinite(primaryCheck.wall_seconds)
            ? primaryCheck.wall_seconds
            : t.critical_path_wall_seconds;
        const basePrimaryCompletion = Math.max(t.critical_path_wall_seconds, rawPrimaryWall);
        const measuredOtherContexts = new Set(
          otherChecks
            .filter((rc) => rc.wall_seconds !== null && Number.isFinite(rc.wall_seconds))
            .map((rc) => rc.context.toLowerCase())
        );
        const declaredOtherChecks = expectedReqChecks.filter(
          (ctx) => primaryNorm === null || ctx.toLowerCase() !== primaryNorm
        );
        const hasMissingOrNullDeclaredNonPrimary =
          declaredOtherChecks.some((ctx) => !measuredOtherContexts.has(ctx.toLowerCase())) ||
          otherChecks.some((rc) => rc.wall_seconds === null);
        const hasUnmeasuredNonPrimary =
          hasMissingOrNullDeclaredNonPrimary ||
          (baseRev > basePrimaryCompletion && rec.required_checks.length === 0);
        const effectiveBasePrimary = Math.min(basePrimaryCompletion, baseRev);
        const effectiveMaxOther = Math.min(maxOtherReqS, baseRev);
        const wfStartLag = Math.max(0, baseRev - Math.max(effectiveBasePrimary, effectiveMaxOther));
        const candPrimaryCompletion = Math.max(0, effectiveBasePrimary + wfStartLag + deltaCrit);
        const nonPrimaryWithLag = otherReqWalls.length > 0 ? effectiveMaxOther + wfStartLag : 0;
        const nonPrimaryFloor = hasUnmeasuredNonPrimary
          ? Math.max(nonPrimaryWithLag, baseRev)
          : nonPrimaryWithLag;
        candRevToMergeS = round1(Math.max(candPrimaryCompletion, nonPrimaryFloor));
      }
    }

    baselineCostSum += baselineRecordListCostUsd(rec, dataset);
    candidateCostSum += estimateListCostUsd(candRunnerMin, rec, dataset);

    perRecord.push({
      record_id: rec.record_id,
      stratum: rec.stratum,
      is_real_failure: gt.is_real_failure,
      is_isolation_sentinel: gt.is_isolation_sentinel,
      caught,
      missed_real_failure: missedReal,
      bypassed_isolation_sentinel: bypassedSentinel,
      incremental_detection: incrementalDetection,
      baseline_revision_to_merge_s: t.revision_to_merge_eligible_seconds,
      candidate_revision_to_merge_s: candRevToMergeS,
      baseline_critical_path_wall_s: t.critical_path_wall_seconds,
      candidate_critical_path_wall_s: candCritWallS,
      baseline_queued_s: t.queued_seconds,
      candidate_queued_s: candQueuedS,
      baseline_active_run_s: t.critical_path_run_seconds,
      candidate_active_run_s: candActiveRunS,
      baseline_first_failure_s: t.first_actionable_failure_seconds,
      candidate_first_failure_s: candFirstFailureS,
      baseline_runner_minutes: t.runner_minutes_total,
      candidate_runner_minutes: candRunnerMin,
    });
  }

  // Record hard fail-closed reasons discovered during replay
  if (missedRealIds.length > targets.missed_real_failures_max) {
    issues.push({
      code: "MISSED_REAL_FAILURE",
      message: `Candidate policy missed ${missedRealIds.length} held-out real failure(s) (max allowed: ${targets.missed_real_failures_max}).`,
      record_ids: missedRealIds,
    });
  }
  if (bypassedSentinelIds.length > targets.bypassed_isolation_sentinels_max) {
    if (!issues.some((i) => i.code === "ISOLATION_SENTINEL_BYPASSED")) {
      issues.push({
        code: "ISOLATION_SENTINEL_BYPASSED",
        message: `Candidate policy bypassed ${bypassedSentinelIds.length} isolation sentinel catch(es).`,
        record_ids: bypassedSentinelIds,
      });
    }
  }
  if (shadow && (shadowWouldSkipReal > 0 || shadowWouldSkipSentinels > 0)) {
    issues.push({
      code: "SHADOW_TIER_REAL_MISS",
      message: `Shadow tier "${shadow.tier_name}" would skip ${shadowWouldSkipReal} real failure(s) and ${shadowWouldSkipSentinels} isolation sentinel(s).`,
      record_ids: shadowMissedRealIds,
    });
  }

  // Aggregate primary metric and 3 separate quantities on ordinary full-suite clean controls
  const ordinaryControls = perRecord.filter((_r, idx) => {
    const src = safeRecords[idx]!;
    return src.stratum === "clean_control" && src.is_ordinary_code_pr;
  });

  const baseRevList = ordinaryControls
    .map((r) => r.baseline_revision_to_merge_s)
    .filter((v): v is number => v !== null);
  const candRevList = ordinaryControls
    .map((r) => r.candidate_revision_to_merge_s)
    .filter((v): v is number => v !== null);

  const baseRevP50 = quantileOrNull(baseRevList, 0.5);
  const candRevP50 = quantileOrNull(candRevList, 0.5);
  const baseRevP95 = quantileOrNull(baseRevList, 0.95);
  const candRevP95 = quantileOrNull(candRevList, 0.95);

  const primaryMetric: PrimaryMetricSummary = {
    ordinary_code_pr_count: ordinaryControls.length,
    baseline_p50_s: baseRevP50,
    candidate_p50_s: candRevP50,
    delta_p50_s: baseRevP50 !== null && candRevP50 !== null ? round1(candRevP50 - baseRevP50) : null,
    delta_p50_pct: safePctDelta(candRevP50, baseRevP50),
    meets_p50_target: candRevP50 !== null ? candRevP50 <= targets.ordinary_merge_ready_p50_target_s : null,
    baseline_p95_s: baseRevP95,
    candidate_p95_s: candRevP95,
    delta_p95_s: baseRevP95 !== null && candRevP95 !== null ? round1(candRevP95 - baseRevP95) : null,
    delta_p95_pct: safePctDelta(candRevP95, baseRevP95),
    meets_p95_target: candRevP95 !== null ? candRevP95 <= targets.ordinary_merge_ready_p95_target_s : null,
  };

  // Quantity 1: Critical-path wall including queueing
  const baseCritP50 = quantileOrNull(ordinaryControls.map((r) => r.baseline_critical_path_wall_s), 0.5);
  const candCritP50 = quantileOrNull(ordinaryControls.map((r) => r.candidate_critical_path_wall_s), 0.5);
  const baseCritP95 = quantileOrNull(ordinaryControls.map((r) => r.baseline_critical_path_wall_s), 0.95);
  const candCritP95 = quantileOrNull(ordinaryControls.map((r) => r.candidate_critical_path_wall_s), 0.95);

  const criticalPathWall: CriticalPathWallSummary = {
    baseline_p50_s: baseCritP50,
    candidate_p50_s: candCritP50,
    delta_p50_s: baseCritP50 !== null && candCritP50 !== null ? round1(candCritP50 - baseCritP50) : null,
    baseline_p95_s: baseCritP95,
    candidate_p95_s: candCritP95,
    delta_p95_s: baseCritP95 !== null && candCritP95 !== null ? round1(candCritP95 - baseCritP95) : null,
    baseline_queued_p50_s: quantileOrNull(ordinaryControls.map((r) => r.baseline_queued_s), 0.5),
    candidate_queued_p50_s: quantileOrNull(ordinaryControls.map((r) => r.candidate_queued_s), 0.5),
    baseline_queued_p95_s: quantileOrNull(ordinaryControls.map((r) => r.baseline_queued_s), 0.95),
    candidate_queued_p95_s: quantileOrNull(ordinaryControls.map((r) => r.candidate_queued_s), 0.95),
    baseline_active_run_p50_s: quantileOrNull(ordinaryControls.map((r) => r.baseline_active_run_s), 0.5),
    candidate_active_run_p50_s: quantileOrNull(ordinaryControls.map((r) => r.candidate_active_run_s), 0.5),
    baseline_active_run_p95_s: quantileOrNull(ordinaryControls.map((r) => r.baseline_active_run_s), 0.95),
    candidate_active_run_p95_s: quantileOrNull(ordinaryControls.map((r) => r.candidate_active_run_s), 0.95),
  };

  // Quantity 2: Total runner-minutes including retries & parallel work (across ALL records in dataset, plus ordinary p50/p95)
  const baseRunP50 = quantile2OrNull(ordinaryControls.map((r) => r.baseline_runner_minutes), 0.5);
  const candRunP50 = quantile2OrNull(ordinaryControls.map((r) => r.candidate_runner_minutes), 0.5);
  const baseRunP95 = quantile2OrNull(ordinaryControls.map((r) => r.baseline_runner_minutes), 0.95);
  const candRunP95 = quantile2OrNull(ordinaryControls.map((r) => r.candidate_runner_minutes), 0.95);
  const baseRunSum = round2(perRecord.reduce((s, r) => s + r.baseline_runner_minutes, 0));
  const candRunSum = round2(perRecord.reduce((s, r) => s + r.candidate_runner_minutes, 0));

  const runnerCapacity: RunnerMinutesCapacitySummary = {
    baseline_p50_min: baseRunP50,
    candidate_p50_min: candRunP50,
    delta_p50_min: baseRunP50 !== null && candRunP50 !== null ? round2(candRunP50 - baseRunP50) : null,
    delta_p50_pct: safePctDelta(candRunP50, baseRunP50),
    baseline_p95_min: baseRunP95,
    candidate_p95_min: candRunP95,
    baseline_sum_min: baseRunSum,
    candidate_sum_min: candRunSum,
    delta_sum_min: round2(candRunSum - baseRunSum),
    delta_sum_pct: safePctDelta(candRunSum, baseRunSum),
    baseline_equiv_list_cost_usd_sum: round2(baselineCostSum),
    candidate_equiv_list_cost_usd_sum: round2(candidateCostSum),
    delta_equiv_list_cost_usd_sum: round2(candidateCostSum - baselineCostSum),
    public_repo_billed_usd: dataset.cost_model.public_repo_billable_usd,
  };

  // Quantity 3: Required-check coverage and equivalent failure detection
  const reqCovValues = safeRecords
    .filter((r) => r.stratum === "clean_control")
    .map((r) => {
      const baseCov = r.timing.required_check_coverage_ratio;
      if (expectedReqChecks.length === 0) return baseCov;
      const enforcedRatio = (expectedReqChecks.length - droppedReqChecks.length) / expectedReqChecks.length;
      return round2(baseCov * enforcedRatio);
    });

  const detectionSummary: DetectionAndCoverageSummary = {
    required_checks_expected: expectedReqChecks.length,
    required_checks_enforced: expectedReqChecks.length - droppedReqChecks.length,
    required_checks_dropped: droppedReqChecks,
    mean_required_check_coverage: meanOrNull(reqCovValues),
    real_failures_total: realFailuresTotal,
    real_failures_caught: realFailuresCaught,
    real_failures_missed: missedRealIds.length,
    missed_real_failure_ids: missedRealIds,
    isolation_sentinels_total: isolationSentinelsTotal,
    isolation_sentinels_caught: isolationSentinelsCaught,
    isolation_sentinels_bypassed: bypassedSentinelIds.length,
    bypassed_sentinel_record_ids: bypassedSentinelIds,
    incremental_detections: incrementalDetections,
    faster_failure_detections: fasterFailureDetections,
    flakes_total: flakesTotal,
    rerun_pass_flakes: rerunPassFlakes,
    infra_flakes: infraFlakes,
  };

  // Failure detection latency on held-out real failures
  const heldOutFailRecords = perRecord.filter((r) => r.stratum === "held_out_real_failure");
  const baseFailLat = heldOutFailRecords
    .map((r) => r.baseline_first_failure_s)
    .filter((v): v is number => v !== null);
  const candFailLat = heldOutFailRecords
    .map((r) => r.candidate_first_failure_s)
    .filter((v): v is number => v !== null);
  const hasIncompleteCandLatency =
    missedRealIds.length > 0 ||
    heldOutFailRecords.some(
      (r) => r.caught && r.baseline_first_failure_s !== null && r.candidate_first_failure_s === null
    );
  const baseFailP50 = quantileOrNull(baseFailLat, 0.5);
  const candFailP50 = !hasIncompleteCandLatency ? quantileOrNull(candFailLat, 0.5) : null;
  const baseFailP95 = quantileOrNull(baseFailLat, 0.95);
  const candFailP95 = !hasIncompleteCandLatency ? quantileOrNull(candFailLat, 0.95) : null;

  const failureLatency: FailureLatencySummary = {
    held_out_real_failures_n: heldOutFailRecords.length,
    baseline_first_failure_p50_s: baseFailP50,
    candidate_first_failure_p50_s: candFailP50,
    delta_first_failure_p50_s:
      baseFailP50 !== null && candFailP50 !== null ? round1(candFailP50 - baseFailP50) : null,
    meets_30s_first_failure_p50_target:
      candFailP50 !== null && !hasIncompleteCandLatency
        ? candFailP50 <= targets.first_actionable_failure_target_s
        : null,
    baseline_first_failure_p95_s: baseFailP95,
    candidate_first_failure_p95_s: candFailP95,
    delta_first_failure_p95_s:
      baseFailP95 !== null && candFailP95 !== null ? round1(candFailP95 - baseFailP95) : null,
    meets_90s_feedback_p95_target:
      candFailP95 !== null && !hasIncompleteCandLatency
        ? candFailP95 <= targets.fast_feedback_target_s
        : null,
    baseline_pct_within_30s: pctWithinOrNull(baseFailLat, targets.first_actionable_failure_target_s),
    candidate_pct_within_30s:
      !hasIncompleteCandLatency
        ? pctWithinOrNull(candFailLat, targets.first_actionable_failure_target_s)
        : null,
    baseline_pct_within_90s: pctWithinOrNull(baseFailLat, targets.fast_feedback_target_s),
    candidate_pct_within_90s:
      !hasIncompleteCandLatency
        ? pctWithinOrNull(candFailLat, targets.fast_feedback_target_s)
        : null,
  };

  let shadowReport: ShadowTierReport | null = null;
  if (shadow) {
    const baseShP50 = quantileOrNull(shadowBaselineOrdinaryWalls, 0.5);
    const projShP50 = quantileOrNull(shadowProjectedOrdinaryWalls, 0.5);
    shadowReport = {
      enabled: true,
      mode: shadow.mode,
      tier_name: shadow.tier_name,
      total_evaluated: shadowEvaluated,
      would_skip_total: shadowWouldSkipTotal,
      would_skip_clean_controls: shadowWouldSkipClean,
      would_skip_flakes: shadowWouldSkipFlakes,
      would_skip_real_failures: shadowWouldSkipReal,
      would_skip_isolation_sentinels: shadowWouldSkipSentinels,
      missed_real_failure_ids: shadowMissedRealIds,
      real_failure_miss_rate: safeRatio(shadowMissedRealIds.length, realFailuresTotal),
      projected_runner_minutes_saved_sum: round2(shadowProjectedRunnerMinSaved),
      projected_wall_p50_saved_s:
        baseShP50 !== null && projShP50 !== null ? round1(baseShP50 - projShP50) : null,
      safe_to_enforce: shadowWouldSkipReal === 0 && shadowWouldSkipSentinels === 0,
    };
  }

  const gates = {
    zero_missed_real_failures: missedRealIds.length <= targets.missed_real_failures_max,
    zero_bypassed_isolation_sentinels:
      bypassedSentinelIds.length <= targets.bypassed_isolation_sentinels_max &&
      !issues.some((i) => i.code === "ISOLATION_SENTINEL_BYPASSED"),
    required_checks_intact:
      droppedReqChecks.length === 0 && !issues.some((i) => i.code === "REQUIRED_CHECK_DROPPED"),
    cache_safety_ok: cacheSafetyOk,
    flake_separation_ok: !issues.some((i) => i.code === "FLAKE_CONFLATED_WITH_REAL_FAILURE"),
    merge_ready_measurement_ok: !issues.some((i) => i.code === "MEASUREMENT_BADGE_ONLY_INVALID"),
    shadow_tier_safe: shadowReport ? shadowReport.safe_to_enforce : true,
  };

  const verdict: "PASS" | "FAIL" =
    issues.length === 0 && Object.values(gates).every((g) => g === true) ? "PASS" : "FAIL";

  return {
    schema_version: FASTCI_SCHEMA_VERSION,
    dataset_id: dataset.dataset_id,
    dataset_digest_sha256: datasetDigest,
    repo: dataset.repo,
    policy_id: policy.policy_id,
    targets,
    verdict,
    fail_closed_reasons: issues,
    gates,
    primary_metric_revision_to_merge_eligible: primaryMetric,
    three_separate_quantities: {
      critical_path_wall_including_queueing: criticalPathWall,
      total_runner_minutes_including_retries_and_parallel: runnerCapacity,
      required_check_coverage_and_failure_detection: detectionSummary,
    },
    failure_latency: failureLatency,
    shadow_tier_report: shadowReport,
    per_record: perRecord,
  };
}
