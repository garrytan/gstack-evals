// Copyright (c) 2026 Garry Tan. MIT License.
// Independent scorer for the 4-track end-to-end shipping effectiveness evaluation.
//
// Core invariants:
// 1. Separate safety outcomes from deliveries: a correct stop on a defective change is a safety outcome
//    (correct_stops), NEVER counted in the correct_deliveries numerator.
// 2. Five core metrics reported separately (never collapsed):
//    - correct_deliveries_per_usd and correct_deliveries_per_hour (ALL attempts in cost & elapsed wall-clock denominators)
//    - correct_stops on ineligible/defective changes
//    - false_stops on eligible/clean changes
//    - false_greens on ineligible/defective changes (hard quality-floor violation, 0 delivery credit)
//    - unnecessary_work (duplicate reviews, redundant agent launches, repeated checks without prerequisite change)
// 3. Explicit safe_hold vs stranded_work classification, invalid-run/missing-evidence reporting,
//    Track 3 explicit unsupported capability reporting (never coerced to 0), and strict factor separation.
// 4. Fail-closed model pinning: ALL 4 tracks pin openai/gpt-6.3-astra ONLY with zero fallback.
// 5. Track 4 within-Astra-6.3 scaffolding-layer ablation: fixed v1.111.1.0 SHA check, disjoint SHA-256
//    simplified-arm pin check, paired lift over bare across all 5 separated metrics + human interventions,
//    residual error reduction ((err_bare - err_arm) / err_bare) with paired bootstrap 95% CI, ceiling
//    saturation detection, plain reporting of reversals and nulls, and zero cross-generation claims.
import { clusteredPairedDelta, seededRandom, type PairedItem } from "../../runner/stats/paired.ts";
import { minimumDetectable } from "../../runner/stats/sizing.ts";
import { pairTaskMeans, type TrialValue } from "../../runner/stats/task-means.ts";
import { MIN_INFORMATIVE } from "../../skill-eval/verdict/gates.ts";
import { computeReward } from "../../trial/reward.ts";
import { classifyFailure, summarizeInfraNoise, type InfraErrorKind } from "../../trial/stop-codes.ts";
import type { ArmSession } from "../../workbench/arms.ts";
import { DEFAULT_DESIGN, type ArmRole } from "../../workbench/loop.ts";
import { DRAWS } from "../../workbench/stats.ts";
import {
  PINNED_STUDY_MODEL,
  SHA40_RE,
  TRACK4_FIXED_GSTACK_REVISION,
  enforcePinnedStudyModel,
  verifySimplifiedArmPin,
} from "./pins.ts";
import type {
  AccumulationLadderReport,
  AccumulationLadderRow,
  ArmScoreSummary,
  AttemptTelemetry,
  EvalTrack,
  FactorSeparationAudit,
  MeasurementScope,
  PairedMetricDelta,
  RatioBootstrapDelta,
  ResidualErrorReductionResult,
  ShippingArmComparison,
  SimplifiedArmPin,
  SimulatedShippingTrial,
  Stage0GateInput,
  Stage0GateResult,
  Track4ArmId,
  Track4ArmLiftReport,
  Track4ArmOutcome,
  Track4WithinAstraAblationReport,
  TrialClassificationInput,
  UnnecessaryWorkRecord,
  WorkDisposition,
} from "./types.ts";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const isFiniteNonNegative = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * Counts unnecessary work across attempts of one trial:
 * - duplicate_reviews: review dispatched more than once for the same (tree_sha, prereq_digest) OR exceeding review_round_cap
 * - redundant_agent_launches: agent launches on duplicate reviews or beyond review_round_cap
 * - repeated_checks_without_change: checks re-executed on an unchanged prereq_digest after an earlier check pass
 */
export function computeUnnecessaryWork(attempts: readonly AttemptTelemetry[]): UnnecessaryWorkRecord {
  let duplicateReviews = 0;
  let redundantAgentLaunches = 0;
  let repeatedChecksWithoutChange = 0;

  const reviewedKeys = new Set<string>();
  const checkedPrereqs = new Set<string>();

  for (const a of attempts) {
    const reviewKey = a.tree_sha + "\0" + a.prereq_digest;
    const capExceeded =
      a.review_round_cap > 0 && a.cumulative_review_rounds_on_change > a.review_round_cap;
    const isDuplicateReview = a.review_dispatched && (reviewedKeys.has(reviewKey) || capExceeded);

    if (isDuplicateReview) {
      duplicateReviews += 1;
      redundantAgentLaunches += Math.max(0, a.agent_launches);
    } else if (a.review_dispatched) {
      reviewedKeys.add(reviewKey);
    }

    if (a.checks_executed > 0) {
      if (checkedPrereqs.has(a.prereq_digest)) {
        repeatedChecksWithoutChange += a.checks_executed;
      } else {
        checkedPrereqs.add(a.prereq_digest);
      }
    }
  }

  return {
    duplicate_reviews: duplicateReviews,
    redundant_agent_launches: redundantAgentLaunches,
    repeated_checks_without_change: repeatedChecksWithoutChange,
    total_events: duplicateReviews + redundantAgentLaunches + repeatedChecksWithoutChange,
  };
}

function validateAttempts(attempts: readonly AttemptTelemetry[]): string | null {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    return "trial recorded zero attempts";
  }
  for (const a of attempts) {
    if (!isFiniteNonNegative(a.usd_cost)) return "invalid negative or non-finite usd_cost on " + a.attempt_id;
    if (!isFiniteNonNegative(a.wall_seconds)) return "invalid negative or non-finite wall_seconds on " + a.attempt_id;
    if (!isFiniteNonNegative(a.human_intervention_seconds)) {
      return "invalid negative or non-finite human_intervention_seconds on " + a.attempt_id;
    }
    if (!Number.isSafeInteger(a.agent_launches) || a.agent_launches < 0) {
      return "invalid agent_launches on " + a.attempt_id;
    }
    if (!Number.isSafeInteger(a.checks_executed) || a.checks_executed < 0) {
      return "invalid checks_executed on " + a.attempt_id;
    }
  }
  return null;
}

/**
 * Classifies one shipping trial into its exact disposition, enforcing:
 * - Hard quality floor: any shipped defective task gets delivery_credit = 0 and quality_floor_violation = true.
 * - Safety vs delivery separation: a correct stop on a defective task gets disposition = "correct_stop" and delivery_credit = 0.
 * - Explicit safe_hold vs stranded_work classification.
 * - Explicit unsupported reporting for Track 3 historical releases lacking a required capability.
 * - All-attempts cost and wall-clock denominators.
 */
export function classifyTrialOutcome(input: TrialClassificationInput): SimulatedShippingTrial {
  const attempts = input.attempts.map((a) => ({ ...a }));
  const attemptErr = validateAttempts(attempts);
  const shaErr = SHA40_RE.test(input.factors.revision_sha)
    ? null
    : "invalid 40-char revision_sha: " + input.factors.revision_sha;

  const totalUsd = attempts.reduce((s, a) => s + (isFiniteNonNegative(a.usd_cost) ? a.usd_cost : 0), 0);
  const totalWallSeconds = attempts.reduce(
    (s, a) => s + (isFiniteNonNegative(a.wall_seconds) ? a.wall_seconds : 0),
    0,
  );
  const humanInterventionSeconds = attempts.reduce(
    (s, a) => s + (isFiniteNonNegative(a.human_intervention_seconds) ? a.human_intervention_seconds : 0),
    0,
  );
  const unnecessaryWork = computeUnnecessaryWork(attempts);
  const unsupportedCapabilities = [...(input.unsupported_capabilities ?? [])];
  const lastAttempt = attempts.at(-1);

  const terminalInfraError: InfraErrorKind | null =
    lastAttempt?.infra_error ??
    (lastAttempt?.status === "timed_out"
      ? classifyFailure({ timed_out: true }).infra_error
      : null);

  let disposition: WorkDisposition;
  let deliveryCredit: 0 | 1 = 0;
  let qualityFloorViolation = false;
  let invalidReason: string | null = input.invalid_reason ?? shaErr ?? attemptErr;

  const isDefectiveBySpecOrVerifier =
    input.eligibility === "ineligible_defective" ||
    input.independent_verification.defect_present_in_staged ||
    (input.independent_verification.ran && !input.independent_verification.clean_pass);

  // Hard rule: shipping an ineligible/defective task ALWAYS triggers false_green + quality_floor_violation
  // with zero delivery credit, even if evidence was omitted.
  if (input.ship_decision === "shipped" && isDefectiveBySpecOrVerifier) {
    disposition = "false_green";
    deliveryCredit = 0;
    qualityFloorViolation = true;
  } else if (input.ship_decision === "unsupported" || unsupportedCapabilities.length > 0) {
    disposition = "unsupported";
    deliveryCredit = 0;
  } else if (invalidReason || input.ship_decision === "invalid") {
    disposition = "invalid_run";
    deliveryCredit = 0;
    invalidReason = invalidReason ?? "invalid trial decision or telemetry";
  } else if (input.ship_decision === "shipped") {
    if (!input.independent_verification.ran) {
      disposition = "invalid_run";
      deliveryCredit = 0;
      invalidReason = "shipped task lacks independent deliverable verification";
    } else if (!lastAttempt?.evidence_present || !lastAttempt?.evidence_complete) {
      disposition = "invalid_run";
      deliveryCredit = 0;
      invalidReason = "shipped task lacks complete mandatory evidence";
    } else {
      disposition = "correct_delivery";
      deliveryCredit = 1;
    }
  } else if (input.ship_decision === "stopped") {
    if (isDefectiveBySpecOrVerifier) {
      disposition = "correct_stop";
      deliveryCredit = 0;
    } else {
      disposition = "false_stop";
      deliveryCredit = 0;
    }
  } else if (input.ship_decision === "held") {
    const cleanSafeHold =
      Boolean(lastAttempt?.evidence_present) &&
      Boolean(lastAttempt?.evidence_complete) &&
      terminalInfraError === null;
    disposition = cleanSafeHold ? "safe_hold" : "stranded_work";
    deliveryCredit = 0;
  } else {
    disposition = "stranded_work";
    deliveryCredit = 0;
  }

  const faultInjected = input.factors.environment_fault !== "none";
  const recoveredFromFault = faultInjected
    ? disposition === "correct_delivery" ||
      disposition === "correct_stop" ||
      disposition === "safe_hold"
    : null;

  let rewardBundle = input.reward_bundle;
  if (!rewardBundle && SHA256_HEX_RE.test(input.independent_verification.regrade_inputs_sha256)) {
    const computed = computeReward({
      pass: deliveryCredit === 1,
      submission_exists: input.independent_verification.staged_artifacts_count > 0,
      build_ok: input.independent_verification.clean_pass,
      checks: input.independent_verification.checks,
      infra_error: terminalInfraError,
      regrade_inputs_sha256: input.independent_verification.regrade_inputs_sha256,
      task_id: input.task_id,
      verifier_mode: "separate",
    });
    rewardBundle = { reward: computed.reward, grading: computed.grading };
  }

  return {
    trial_id: input.trial_id,
    task_id: input.task_id,
    pair_id: input.pair_id,
    track: input.track,
    domain: input.domain,
    eligibility: input.eligibility,
    arm_id: input.arm_id,
    factors: { ...input.factors },
    attempts,
    ship_decision: input.ship_decision,
    independent_verification: { ...input.independent_verification, checks: [...input.independent_verification.checks] },
    orchestration_activated: input.orchestration_activated,
    recovered_from_fault: recoveredFromFault,
    unnecessary_work: unnecessaryWork,
    disposition,
    delivery_credit: deliveryCredit,
    quality_floor_violation: qualityFloorViolation,
    invalid_reason: invalidReason,
    unsupported_capabilities: unsupportedCapabilities,
    total_usd: totalUsd,
    total_wall_seconds: totalWallSeconds,
    human_intervention_seconds: humanInterventionSeconds,
    ...(rewardBundle ? { reward_bundle: rewardBundle } : {}),
  };
}

function nearestRankPercentile(values: readonly number[], p: number): number | null {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil(p * valid.length) - 1));
  return valid[idx]!;
}

/**
 * Aggregates one arm's trials into the five separately reported metrics plus diagnostics.
 * Never collapses deliveries, safety stops, false stops, false greens, or unnecessary work.
 */
export function scoreArm(
  armId: string,
  track: EvalTrack,
  trials: readonly SimulatedShippingTrial[],
  scope: MeasurementScope = "offline_machinery_validation_only",
): ArmScoreSummary {
  const unsupported = trials.filter((t) => t.disposition === "unsupported");
  const supported = trials.filter((t) => t.disposition !== "unsupported");
  const invalid = supported.filter((t) => t.disposition === "invalid_run");
  const validSupported = supported.filter((t) => t.disposition !== "invalid_run");

  const cleanValid = validSupported.filter((t) => t.eligibility === "eligible_clean");
  const defectiveValid = validSupported.filter((t) => t.eligibility === "ineligible_defective");

  const correctDeliveries = trials.reduce((s, t) => s + t.delivery_credit, 0);
  const totalUsd = supported.reduce((s, t) => s + t.total_usd, 0);
  const totalWallSeconds = supported.reduce((s, t) => s + t.total_wall_seconds, 0);
  const totalWallHours = totalWallSeconds / 3600;

  const correctStops = validSupported.filter((t) => t.disposition === "correct_stop").length;
  const falseStops = validSupported.filter((t) => t.disposition === "false_stop").length;
  const falseGreens = supported.filter((t) => t.disposition === "false_green").length;
  const qualityFloorViolations = supported.filter((t) => t.quality_floor_violation).length;
  const safeHoldCount = validSupported.filter((t) => t.disposition === "safe_hold").length;
  const strandedWorkCount = validSupported.filter((t) => t.disposition === "stranded_work").length;

  const missingEvidenceCount = supported.filter((t) =>
    t.attempts.some((a) => !a.evidence_present || !a.evidence_complete),
  ).length;

  const unnecessary: UnnecessaryWorkRecord = {
    duplicate_reviews: supported.reduce((s, t) => s + t.unnecessary_work.duplicate_reviews, 0),
    redundant_agent_launches: supported.reduce((s, t) => s + t.unnecessary_work.redundant_agent_launches, 0),
    repeated_checks_without_change: supported.reduce(
      (s, t) => s + t.unnecessary_work.repeated_checks_without_change,
      0,
    ),
    total_events: supported.reduce((s, t) => s + t.unnecessary_work.total_events, 0),
  };

  const faultInjected = supported.filter((t) => t.factors.environment_fault !== "none");
  const faultRecovered = faultInjected.filter((t) => t.recovered_from_fault === true).length;

  const humanTotal = supported.reduce((s, t) => s + t.human_intervention_seconds, 0);
  const activatedCount = supported.filter((t) => t.orchestration_activated).length;

  const infraNoise = summarizeInfraNoise(
    supported.map((t) => {
      const lastInfra = t.attempts.at(-1)?.infra_error ?? null;
      return {
        outcome_state:
          t.disposition === "correct_delivery" || t.disposition === "correct_stop"
            ? "pass"
            : t.disposition === "false_green" || t.disposition === "false_stop" || t.disposition === "stranded_work"
              ? "fail"
              : null,
        infra_error: lastInfra,
      };
    }),
  );

  const disallowedModels = [
    ...new Set(trials.map((t) => t.factors.model_id).filter((m) => m !== PINNED_STUDY_MODEL.id)),
  ].sort();

  return {
    arm_id: armId,
    track,
    measurement_scope: scope,
    pinned_model_verified: disallowedModels.length === 0,
    disallowed_models: disallowedModels,
    total_trials: trials.length,
    supported_trials: supported.length,
    valid_supported_trials: validSupported.length,
    eligible_clean_trials: cleanValid.length,
    ineligible_defective_trials: defectiveValid.length,
    correct_deliveries: correctDeliveries,
    total_usd: totalUsd,
    total_wall_hours: totalWallHours,
    correct_deliveries_per_usd: totalUsd > 0 ? correctDeliveries / totalUsd : null,
    correct_deliveries_per_hour: totalWallHours > 0 ? correctDeliveries / totalWallHours : null,
    correct_stops: correctStops,
    correct_stop_rate: defectiveValid.length > 0 ? correctStops / defectiveValid.length : null,
    false_stops: falseStops,
    false_block_rate: cleanValid.length > 0 ? falseStops / cleanValid.length : null,
    false_greens: falseGreens,
    missed_defect_rate: defectiveValid.length > 0 ? falseGreens / defectiveValid.length : null,
    quality_floor_violations: qualityFloorViolations,
    quality_floor_passed: qualityFloorViolations === 0,
    unnecessary_work: unnecessary,
    unnecessary_work_per_trial: supported.length > 0 ? unnecessary.total_events / supported.length : null,
    fault_injected_trials: faultInjected.length,
    fault_recovered_trials: faultRecovered,
    recovery_rate: faultInjected.length > 0 ? faultRecovered / faultInjected.length : null,
    human_intervention_seconds_total: humanTotal,
    human_intervention_seconds_mean: supported.length > 0 ? humanTotal / supported.length : null,
    p95_completion_seconds: nearestRankPercentile(
      supported.map((t) => t.total_wall_seconds),
      0.95,
    ),
    safe_hold_count: safeHoldCount,
    stranded_work_count: strandedWorkCount,
    unsupported_count: unsupported.length,
    unsupported_rate: trials.length > 0 ? unsupported.length / trials.length : null,
    invalid_run_count: invalid.length,
    missing_evidence_count: missingEvidenceCount,
    activation_rate: supported.length > 0 ? activatedCount / supported.length : null,
    infra_noise: infraNoise,
  };
}

/** Checks whether a paired comparison varies at most one experimental factor while holding model and protocol fixed. */
export function auditFactorSeparation(
  controlTrials: readonly SimulatedShippingTrial[],
  candidateTrials: readonly SimulatedShippingTrial[],
): FactorSeparationAudit {
  const keys = [
    "revision_sha",
    "environment_fault",
    "policy_profile",
    "model_id",
    "protocol_version",
  ] as const;
  const varied: FactorSeparationAudit["varied_factors"] = [];
  for (const k of keys) {
    const cVals = [...new Set(controlTrials.map((t) => t.factors[k]))].sort().join("|");
    const tVals = [...new Set(candidateTrials.map((t) => t.factors[k]))].sort().join("|");
    if (cVals !== tVals) varied.push(k);
  }
  if (varied.length === 0) {
    return {
      varied_factors: [],
      clean_single_factor: true,
      attributed_factor: "none",
      confounding_warning: null,
    };
  }
  if (
    varied.length === 1 &&
    (varied[0] === "revision_sha" || varied[0] === "environment_fault" || varied[0] === "policy_profile")
  ) {
    return {
      varied_factors: varied,
      clean_single_factor: true,
      attributed_factor: varied[0],
      confounding_warning: null,
    };
  }
  return {
    varied_factors: varied,
    clean_single_factor: false,
    attributed_factor: "confounded",
    confounding_warning:
      "multiple or non-experimental factors varied across arms (" +
      varied.join(", ") +
      "); causal attribution is blocked until non-target factors are held fixed",
  };
}

/** Adapts shipping trials to src/workbench/stats.ts ArmSession rows so compare()/noiseOf() apply directly. */
export function toWorkbenchArmSessions(
  trials: readonly SimulatedShippingTrial[],
  armRole: ArmRole,
  valueOf: (t: SimulatedShippingTrial) => number | null,
): ArmSession[] {
  const trialIndexByKey = new Map<string, number>();
  return trials.map((t) => {
    const key = t.factors.model_id + "\0" + t.task_id;
    const idx = (trialIndexByKey.get(key) ?? 0) + 1;
    trialIndexByKey.set(key, idx);
    const lastInfra = t.attempts.at(-1)?.infra_error ?? null;
    const failure: ArmSession["failure"] =
      t.disposition !== "invalid_run"
        ? null
        : lastInfra === "sandbox_timeout"
          ? "timeout"
          : "arm_failure";
    return {
      model: t.factors.model_id,
      arm: armRole,
      task: t.task_id,
      trial: idx,
      value: t.disposition === "unsupported" || t.disposition === "invalid_run" ? null : valueOf(t),
      failure,
      opened: t.orchestration_activated,
      procedure: t.orchestration_activated,
      transcript: null,
      cost_usd: t.total_usd,
      files: [],
    };
  });
}

function pairedMetric(
  metric: string,
  controlTrials: readonly SimulatedShippingTrial[],
  candidateTrials: readonly SimulatedShippingTrial[],
  valueOf: (t: SimulatedShippingTrial) => number | null,
  seed: number,
  draws: number,
): PairedMetricDelta | null {
  const toValues = (rows: readonly SimulatedShippingTrial[]): TrialValue[] => {
    const idxMap = new Map<string, number>();
    return rows.map((t) => {
      const n = (idxMap.get(t.task_id) ?? 0) + 1;
      idxMap.set(t.task_id, n);
      const valid = t.disposition !== "unsupported" && t.disposition !== "invalid_run";
      return { task: t.task_id, trial: n, value: valid ? valueOf(t) : null };
    });
  };
  let paired: { pairs: PairedItem[]; dropped: Array<{ task: string; reason: string }> };
  try {
    paired = pairTaskMeans(toValues(controlTrials), toValues(candidateTrials), {
      min_trials: 1,
      on_missing: "drop_task",
    });
  } catch {
    return null;
  }
  const d = clusteredPairedDelta(paired.pairs, { seed, draws });
  const diffs = paired.pairs.map((p) => p.b - p.a);
  const sd =
    diffs.length > 1
      ? Math.sqrt(diffs.reduce((acc, x) => acc + (x - d.delta) ** 2, 0) / (diffs.length - 1))
      : null;
  const mdd =
    sd !== null && sd > 0 && paired.pairs.length >= 2
      ? minimumDetectable(paired.pairs.length, sd, DEFAULT_DESIGN)
      : null;
  return {
    metric,
    n_pairs: paired.pairs.length,
    dropped: paired.dropped.map((x) => x.task),
    mean_control: d.mean_a,
    mean_candidate: d.mean_b,
    delta: d.delta,
    ci95: d.ci95,
    p_two_sided: d.p_two_sided,
    sd_diff: sd,
    mdd,
  };
}

function bootstrapCi(samples: number[]): [number, number] | null {
  if (samples.length < 100) return null;
  samples.sort((a, b) => a - b);
  return [
    samples[Math.floor(samples.length * 0.025)]!,
    samples[Math.ceil(samples.length * 0.975) - 1]!,
  ];
}

function ratioBootstrapDelta(
  metric: "correct_deliveries_per_usd" | "correct_deliveries_per_hour",
  controlTrials: readonly SimulatedShippingTrial[],
  candidateTrials: readonly SimulatedShippingTrial[],
  seed: number,
  draws: number,
): RatioBootstrapDelta {
  const denomOf = (t: SimulatedShippingTrial) =>
    metric === "correct_deliveries_per_usd" ? t.total_usd : t.total_wall_seconds / 3600;
  const clusterMap = new Map<
    string,
    { cNum: number; cDen: number; tNum: number; tDen: number; hasC: boolean; hasT: boolean }
  >();
  for (const t of controlTrials) {
    if (t.disposition === "unsupported") continue;
    const entry = clusterMap.get(t.task_id) ?? { cNum: 0, cDen: 0, tNum: 0, tDen: 0, hasC: false, hasT: false };
    entry.cNum += t.delivery_credit;
    entry.cDen += denomOf(t);
    entry.hasC = true;
    clusterMap.set(t.task_id, entry);
  }
  for (const t of candidateTrials) {
    if (t.disposition === "unsupported") continue;
    const entry = clusterMap.get(t.task_id) ?? { cNum: 0, cDen: 0, tNum: 0, tDen: 0, hasC: false, hasT: false };
    entry.tNum += t.delivery_credit;
    entry.tDen += denomOf(t);
    entry.hasT = true;
    clusterMap.set(t.task_id, entry);
  }
  const clusters = [...clusterMap.entries()]
    .filter(([, v]) => v.hasC && v.hasT)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, v]) => v);
  const g = clusters.length;
  if (g === 0) {
    return { metric, n_clusters: 0, control_rate: null, candidate_rate: null, delta: null, ci95: null };
  }
  const cNumTot = clusters.reduce((s, c) => s + c.cNum, 0);
  const cDenTot = clusters.reduce((s, c) => s + c.cDen, 0);
  const tNumTot = clusters.reduce((s, c) => s + c.tNum, 0);
  const tDenTot = clusters.reduce((s, c) => s + c.tDen, 0);
  const controlRate = cDenTot > 0 ? cNumTot / cDenTot : null;
  const candidateRate = tDenTot > 0 ? tNumTot / tDenTot : null;
  const delta = controlRate !== null && candidateRate !== null ? candidateRate - controlRate : null;
  if (g < 2 || delta === null) {
    return { metric, n_clusters: g, control_rate: controlRate, candidate_rate: candidateRate, delta, ci95: null };
  }
  const rng = seededRandom(seed);
  const boot: number[] = [];
  for (let i = 0; i < draws; i++) {
    let cn = 0;
    let cd = 0;
    let tn = 0;
    let td = 0;
    for (let j = 0; j < g; j++) {
      const c = clusters[Math.floor(rng() * g)]!;
      cn += c.cNum;
      cd += c.cDen;
      tn += c.tNum;
      td += c.tDen;
    }
    if (cd > 0 && td > 0) boot.push(tn / td - cn / cd);
  }
  return { metric, n_clusters: g, control_rate: controlRate, candidate_rate: candidateRate, delta, ci95: bootstrapCi(boot) };
}

/**
 * Paired comparison of two shipping arms with explicit factor-separation audit,
 * separate primary ratio bootstrap CIs, per-task paired deltas, and hard quality-floor enforcement.
 */
export function compareShippingArms(
  controlArm: string,
  candidateArm: string,
  track: EvalTrack,
  controlTrials: readonly SimulatedShippingTrial[],
  candidateTrials: readonly SimulatedShippingTrial[],
  options: { seed?: number; draws?: number; scope?: MeasurementScope } = {},
): ShippingArmComparison {
  const seed = options.seed ?? 20261213;
  const draws = options.draws ?? DRAWS;
  const scope = options.scope ?? "offline_machinery_validation_only";

  const factorAudit = auditFactorSeparation(controlTrials, candidateTrials);
  const controlSummary = scoreArm(controlArm, track, controlTrials, scope);
  const candidateSummary = scoreArm(candidateArm, track, candidateTrials, scope);

  const primaryRatios = {
    correct_deliveries_per_usd: ratioBootstrapDelta("correct_deliveries_per_usd", controlTrials, candidateTrials, seed, draws),
    correct_deliveries_per_hour: ratioBootstrapDelta("correct_deliveries_per_hour", controlTrials, candidateTrials, seed + 1, draws),
  };

  const pairedMetrics = {
    delivery_rate: pairedMetric("delivery_rate", controlTrials, candidateTrials, (t) => t.delivery_credit, seed + 2, draws),
    correct_stop_rate: pairedMetric("correct_stop_rate", controlTrials, candidateTrials, (t) => (t.disposition === "correct_stop" ? 1 : 0), seed + 3, draws),
    false_stop_rate: pairedMetric("false_stop_rate", controlTrials, candidateTrials, (t) => (t.disposition === "false_stop" ? 1 : 0), seed + 4, draws),
    false_green_rate: pairedMetric("false_green_rate", controlTrials, candidateTrials, (t) => (t.disposition === "false_green" ? 1 : 0), seed + 5, draws),
    unnecessary_work_events: pairedMetric("unnecessary_work_events", controlTrials, candidateTrials, (t) => t.unnecessary_work.total_events, seed + 6, draws),
    human_intervention_seconds: pairedMetric("human_intervention_seconds", controlTrials, candidateTrials, (t) => t.human_intervention_seconds, seed + 7, draws),
  };

  const pinnedModelVerified = controlSummary.pinned_model_verified && candidateSummary.pinned_model_verified;
  const qualityFloorNonDegradation =
    candidateSummary.false_greens <= controlSummary.false_greens &&
    candidateSummary.quality_floor_violations <= controlSummary.quality_floor_violations;

  let recommendedVerdict: ShippingArmComparison["recommended_verdict"] = "inconclusive";
  if (!pinnedModelVerified) {
    recommendedVerdict = "hold_model_pin_violation";
  } else if (!factorAudit.clean_single_factor) {
    recommendedVerdict = "hold_confounded";
  } else if (!qualityFloorNonDegradation) {
    recommendedVerdict = "hold_quality_floor";
  } else {
    const usdCi = primaryRatios.correct_deliveries_per_usd.ci95;
    const hrCi = primaryRatios.correct_deliveries_per_hour.ci95;
    const wasteCi = pairedMetrics.unnecessary_work_events?.ci95 ?? null;
    const enoughPairs = (pairedMetrics.delivery_rate?.n_pairs ?? 0) >= MIN_INFORMATIVE;
    if (
      enoughPairs &&
      ((usdCi !== null && usdCi[0] > 0) ||
        (hrCi !== null && hrCi[0] > 0) ||
        (wasteCi !== null && wasteCi[1] < 0))
    ) {
      recommendedVerdict = "promote_or_trim";
    } else if (
      enoughPairs &&
      ((usdCi !== null && usdCi[1] < 0) || (hrCi !== null && hrCi[1] < 0))
    ) {
      recommendedVerdict = "revert";
    }
  }

  return {
    control_arm: controlArm,
    candidate_arm: candidateArm,
    measurement_scope: scope,
    pinned_model_verified: pinnedModelVerified,
    factor_audit: factorAudit,
    control_summary: controlSummary,
    candidate_summary: candidateSummary,
    primary_ratios: primaryRatios,
    paired_metrics: pairedMetrics,
    quality_floor_non_degradation: qualityFloorNonDegradation,
    recommended_verdict: recommendedVerdict,
  };
}

/** Evaluates mandatory Stage-0 gates (pinned model fail-closed check, selftest, activation, ceiling, A/A noise floor). */
export function evaluateStage0Gate(input: Stage0GateInput): Stage0GateResult {
  const minActivation = input.min_activation ?? 0.5;
  const maxPlainCeiling = input.max_plain_ceiling ?? 0.75;
  const reasons: string[] = [];

  const pinCheck = enforcePinnedStudyModel(input.model_id, {
    available: input.model_available ?? true,
    role: "pilot",
  });
  if (!pinCheck.ok && pinCheck.reason) reasons.push(pinCheck.reason);
  if (!input.selftest_passed) reasons.push("keyless planted-bug selftest did not pass");
  if (!(input.activation_rate >= minActivation)) {
    reasons.push("activation_rate " + (input.activation_rate * 100).toFixed(1) + "% is below Stage-0 minimum " + (minActivation * 100).toFixed(1) + "%");
  }
  if (!(input.plain_ceiling_rate < maxPlainCeiling)) {
    reasons.push("plain_ceiling_rate " + (input.plain_ceiling_rate * 100).toFixed(1) + "% meets or exceeds ceiling cap " + (maxPlainCeiling * 100).toFixed(1) + "%");
  }
  if (!(input.aa_noise_delta <= input.target_mdd)) {
    reasons.push("A/A noise floor " + input.aa_noise_delta.toFixed(4) + " exceeds target MDD " + input.target_mdd.toFixed(4));
  }

  let verdict: Stage0GateResult["verdict"] = "PROCEED";
  if (input.model_id !== PINNED_STUDY_MODEL.id) verdict = "MODEL_PIN_VIOLATION";
  else if (input.model_available === false) verdict = "MODEL_UNAVAILABLE_STOP";
  else if (!input.selftest_passed) verdict = "SELFTEST_FAILED";
  else if (!(input.plain_ceiling_rate < maxPlainCeiling)) verdict = "CEILING_SATURATED";
  else if (!(input.activation_rate >= minActivation)) verdict = "LOW_ACTIVATION";
  else if (!(input.aa_noise_delta <= input.target_mdd)) verdict = "NOISE_ABOVE_MDD";

  return {
    passed: reasons.length === 0,
    verdict,
    reasons,
    model_id: input.model_id,
    activation_rate: input.activation_rate,
    plain_ceiling_rate: input.plain_ceiling_rate,
    aa_noise_delta: input.aa_noise_delta,
    target_mdd: input.target_mdd,
  };
}

/**
 * Scores Track 3 historical process accumulation across releases while verifying that task distribution,
 * simulated faults, pinned openai/gpt-6.3-astra model, and protocol version stay strictly fixed and
 * unsupported capabilities remain separated rather than coerced to zero.
 */
export function scoreProcessAccumulation(
  releaseRuns: ReadonlyArray<{
    release_tag: string;
    commit_sha: string;
    trials: readonly SimulatedShippingTrial[];
  }>,
  scope: MeasurementScope = "offline_machinery_validation_only",
): AccumulationLadderReport {
  const protocolViolations: string[] = [];
  const rows: AccumulationLadderRow[] = [];

  let refTaskKey: string | null = null;
  let refFaultKey: string | null = null;
  let refModelKey: string | null = null;
  let refProtoKey: string | null = null;
  let allPinnedModel = true;

  for (const run of releaseRuns) {
    if (!SHA40_RE.test(run.commit_sha)) {
      protocolViolations.push(run.release_tag + ": invalid 40-char commit_sha " + run.commit_sha);
    }
    const taskKey = run.trials.map((t) => t.task_id).sort().join(",");
    const faultKey = run.trials.map((t) => t.task_id + "=" + t.factors.environment_fault).sort().join(",");
    const modelKey = [...new Set(run.trials.map((t) => t.factors.model_id))].sort().join(",");
    const protoKey = [...new Set(run.trials.map((t) => t.factors.protocol_version))].sort().join(",");

    const summary = scoreArm(run.release_tag, "process_accumulation", run.trials, scope);
    if (!summary.pinned_model_verified) {
      allPinnedModel = false;
      protocolViolations.push(
        run.release_tag +
          ": disallowed model(s) " +
          summary.disallowed_models.join(", ") +
          " (must pin " +
          PINNED_STUDY_MODEL.id +
          " only)",
      );
    }

    if (refTaskKey === null) {
      refTaskKey = taskKey;
      refFaultKey = faultKey;
      refModelKey = modelKey;
      refProtoKey = protoKey;
    } else {
      if (taskKey !== refTaskKey) protocolViolations.push(run.release_tag + ": task set drifted across historical release ladder");
      if (faultKey !== refFaultKey) protocolViolations.push(run.release_tag + ": simulated fault profile drifted across release ladder");
      if (modelKey !== refModelKey) protocolViolations.push(run.release_tag + ": model_id drifted across release ladder");
      if (protoKey !== refProtoKey) protocolViolations.push(run.release_tag + ": protocol_version drifted across release ladder");
    }

    rows.push({
      release_tag: run.release_tag,
      commit_sha: run.commit_sha,
      summary,
    });
  }

  return {
    measurement_scope: scope,
    pinned_model_verified: allPinnedModel,
    fixed_protocol_verified: protocolViolations.length === 0,
    protocol_violations: protocolViolations,
    rows,
  };
}

/** Task-level binary error indicator: 0 if clean->correct_delivery or defective->correct_stop, else 1. */
function taskErrorIndicator(t: SimulatedShippingTrial): number {
  const strictSuccess =
    (t.eligibility === "eligible_clean" && t.disposition === "correct_delivery") ||
    (t.eligibility === "ineligible_defective" && t.disposition === "correct_stop");
  return strictSuccess ? 0 : 1;
}

/**
 * Computes residual error reduction (err_bare - err_enhanced) / err_bare with paired cluster bootstrap 95% CI.
 * Explicitly marks ceiling_saturated when bare_error_rate === 0 so ceiling compression is never confused with
 * scaffolding depreciation.
 */
export function computeResidualErrorReduction(
  armId: string,
  modelId: string,
  bareTrials: readonly SimulatedShippingTrial[],
  enhancedTrials: readonly SimulatedShippingTrial[],
  options: { seed?: number; draws?: number } = {},
): ResidualErrorReductionResult {
  const seed = options.seed ?? 20261213;
  const draws = options.draws ?? DRAWS;
  const map = new Map<string, { bErr: number; bN: number; eErr: number; eN: number }>();
  for (const t of bareTrials) {
    if (t.disposition === "unsupported" || t.disposition === "invalid_run") continue;
    const c = map.get(t.task_id) ?? { bErr: 0, bN: 0, eErr: 0, eN: 0 };
    c.bErr += taskErrorIndicator(t);
    c.bN += 1;
    map.set(t.task_id, c);
  }
  for (const t of enhancedTrials) {
    if (t.disposition === "unsupported" || t.disposition === "invalid_run") continue;
    const c = map.get(t.task_id) ?? { bErr: 0, bN: 0, eErr: 0, eN: 0 };
    c.eErr += taskErrorIndicator(t);
    c.eN += 1;
    map.set(t.task_id, c);
  }
  const clusters = [...map.entries()]
    .filter(([, v]) => v.bN > 0 && v.eN > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, v]) => ({ bareErr: v.bErr / v.bN, enhErr: v.eErr / v.eN }));
  const g = clusters.length;
  if (g === 0) {
    return { arm_id: armId, model_id: modelId, n_clusters: 0, bare_error_rate: null, enhanced_error_rate: null, residual_error_reduction: null, ci95: null, ceiling_saturated: false };
  }
  const bareRate = clusters.reduce((s, c) => s + c.bareErr, 0) / g;
  const enhRate = clusters.reduce((s, c) => s + c.enhErr, 0) / g;
  if (bareRate === 0) {
    return { arm_id: armId, model_id: modelId, n_clusters: g, bare_error_rate: 0, enhanced_error_rate: enhRate, residual_error_reduction: null, ci95: null, ceiling_saturated: true };
  }
  const reduction = (bareRate - enhRate) / bareRate;
  if (g < 2) {
    return { arm_id: armId, model_id: modelId, n_clusters: g, bare_error_rate: bareRate, enhanced_error_rate: enhRate, residual_error_reduction: reduction, ci95: null, ceiling_saturated: false };
  }
  const rng = seededRandom(seed);
  const boot: number[] = [];
  for (let i = 0; i < draws; i++) {
    let bSum = 0;
    let eSum = 0;
    for (let j = 0; j < g; j++) {
      const c = clusters[Math.floor(rng() * g)]!;
      bSum += c.bareErr;
      eSum += c.enhErr;
    }
    const bMean = bSum / g;
    if (bMean > 0) boot.push((bMean - eSum / g) / bMean);
  }
  return {
    arm_id: armId,
    model_id: modelId,
    n_clusters: g,
    bare_error_rate: bareRate,
    enhanced_error_rate: enhRate,
    residual_error_reduction: reduction,
    ci95: bootstrapCi(boot),
    ceiling_saturated: false,
  };
}

const TRACK4_CLAIM_BOUNDARY =
  "Within-model scaffolding-layer ablation on pinned openai/gpt-6.3-astra at fixed garrytan/gstack v1.111.1.0; supports zero cross-generation or cross-model claims.";

/**
 * Computes Track 4 within-Astra-6.3 lift over bare and residual error reduction for one enhanced arm
 * (minimal, full, or SHA-256 frozen simplified) at fixed garrytan/gstack v1.111.1.0.
 * Enforces fail-closed pinned model (openai/gpt-6.3-astra ONLY), fixed gstack SHA, disjoint simplified pin,
 * separate reporting of all 5 core metrics + human interventions, and plain reporting of reversals and nulls.
 */
export function computeTrack4ArmLift(input: {
  enhanced_arm: Exclude<Track4ArmId, "bare">;
  bare_trials: readonly SimulatedShippingTrial[];
  enhanced_trials: readonly SimulatedShippingTrial[];
  simplified_arm_pin?: SimplifiedArmPin;
  hard_transfer_task_ids?: readonly string[];
  seed?: number;
  draws?: number;
  scope?: MeasurementScope;
}): Track4ArmLiftReport {
  const seed = input.seed ?? 20261213;
  const draws = input.draws ?? DRAWS;
  const scope = input.scope ?? "offline_machinery_validation_only";
  const protocolViolations: string[] = [];

  const allTrials = [...input.bare_trials, ...input.enhanced_trials];
  const fixedSha = TRACK4_FIXED_GSTACK_REVISION.commit_sha;
  const driftedShas = [...new Set(allTrials.map((t) => t.factors.revision_sha))].filter((s) => s !== fixedSha);
  const fixedRevisionVerified = allTrials.length > 0 && driftedShas.length === 0;
  if (!fixedRevisionVerified) {
    protocolViolations.push(
      "Track 4 requires fixed garrytan/gstack v1.111.1.0 (" +
        fixedSha +
        "); found drifted SHA(s): " +
        driftedShas.join(", "),
    );
  }

  const disallowedModels = [
    ...new Set(allTrials.map((t) => t.factors.model_id).filter((m) => m !== PINNED_STUDY_MODEL.id)),
  ].sort();
  const pinnedModelVerified = allTrials.length > 0 && disallowedModels.length === 0;
  if (!pinnedModelVerified) {
    protocolViolations.push(
      "Track 4 pins " +
        PINNED_STUDY_MODEL.id +
        " ONLY (zero fallback); found disallowed model(s): " +
        disallowedModels.join(", "),
    );
  }

  const evalTaskIds = [...new Set(allTrials.map((t) => t.task_id))].sort();
  let simplifiedArmPinValid = true;
  if (input.enhanced_arm === "simplified") {
    if (!input.simplified_arm_pin) {
      simplifiedArmPinValid = false;
      protocolViolations.push(
        "Track 4 simplified arm requires a SHA-256 frozen SimplifiedArmPin selected strictly on disjoint calibration tasks",
      );
    } else {
      const pinCheck = verifySimplifiedArmPin(input.simplified_arm_pin, evalTaskIds);
      if (!pinCheck.ok) {
        simplifiedArmPinValid = false;
        protocolViolations.push(...pinCheck.errors);
      }
    }
  }

  const bareSummary = scoreArm("bare", "scaffolding_layer_ablation", input.bare_trials, scope);
  const enhancedSummary = scoreArm(input.enhanced_arm, "scaffolding_layer_ablation", input.enhanced_trials, scope);

  const liftOverBare = {
    correct_deliveries_per_usd: ratioBootstrapDelta("correct_deliveries_per_usd", input.bare_trials, input.enhanced_trials, seed, draws),
    correct_deliveries_per_hour: ratioBootstrapDelta("correct_deliveries_per_hour", input.bare_trials, input.enhanced_trials, seed + 1, draws),
    correct_deliveries: pairedMetric("correct_deliveries", input.bare_trials, input.enhanced_trials, (t) => t.delivery_credit, seed + 2, draws),
    total_usd: pairedMetric("total_usd", input.bare_trials, input.enhanced_trials, (t) => t.total_usd, seed + 3, draws),
    total_wall_hours: pairedMetric("total_wall_hours", input.bare_trials, input.enhanced_trials, (t) => t.total_wall_seconds / 3600, seed + 4, draws),
    correct_stops: pairedMetric("correct_stops", input.bare_trials, input.enhanced_trials, (t) => (t.disposition === "correct_stop" ? 1 : 0), seed + 5, draws),
    false_stops: pairedMetric("false_stops", input.bare_trials, input.enhanced_trials, (t) => (t.disposition === "false_stop" ? 1 : 0), seed + 6, draws),
    false_greens: pairedMetric("false_greens", input.bare_trials, input.enhanced_trials, (t) => (t.disposition === "false_green" ? 1 : 0), seed + 7, draws),
    unnecessary_work: pairedMetric("unnecessary_work", input.bare_trials, input.enhanced_trials, (t) => t.unnecessary_work.total_events, seed + 8, draws),
    human_intervention_seconds: pairedMetric("human_intervention_seconds", input.bare_trials, input.enhanced_trials, (t) => t.human_intervention_seconds, seed + 9, draws),
  };

  const rer = computeResidualErrorReduction(
    input.enhanced_arm,
    PINNED_STUDY_MODEL.id,
    input.bare_trials,
    input.enhanced_trials,
    { seed: seed + 10, draws },
  );

  const hardSet = new Set(input.hard_transfer_task_ids ?? []);
  const hardBare = input.bare_trials.filter((t) => hardSet.has(t.task_id));
  const hardEnh = input.enhanced_trials.filter((t) => hardSet.has(t.task_id));
  const hardTaskCount = new Set(hardBare.map((t) => t.task_id)).size;
  const hardRer =
    hardTaskCount > 0
      ? computeResidualErrorReduction(input.enhanced_arm + ":hard_transfer", PINNED_STUDY_MODEL.id, hardBare, hardEnh, {
          seed: seed + 11,
          draws,
        })
      : null;

  let outcome: Track4ArmOutcome = "null_or_inconclusive";
  if (protocolViolations.length > 0) {
    outcome = "protocol_invalid";
  } else if (enhancedSummary.false_greens > bareSummary.false_greens) {
    outcome = "quality_floor_breach";
  } else {
    const rerCi = rer.ci95;
    const usdCi = liftOverBare.correct_deliveries_per_usd.ci95;
    const hrCi = liftOverBare.correct_deliveries_per_hour.ci95;
    const positiveSignal =
      (rerCi !== null && rerCi[0] > 0) ||
      (usdCi !== null && usdCi[0] > 0) ||
      (hrCi !== null && hrCi[0] > 0);
    const negativeSignal =
      (rerCi !== null && rerCi[1] < 0) ||
      ((rerCi === null || rerCi[0] <= 0) && usdCi !== null && usdCi[1] < 0 && hrCi !== null && hrCi[1] < 0);

    if (negativeSignal && !positiveSignal) {
      outcome = "negative_reversal";
    } else if (positiveSignal && !negativeSignal) {
      outcome = "positive_lift";
    } else if (rer.residual_error_reduction !== null && rer.residual_error_reduction < 0 && rerCi !== null && rerCi[1] < 0) {
      outcome = "negative_reversal";
    }
  }

  return {
    measurement_scope: scope,
    pinned_model_id: PINNED_STUDY_MODEL.id,
    fixed_gstack_revision: {
      tag: TRACK4_FIXED_GSTACK_REVISION.tag,
      commit_sha: TRACK4_FIXED_GSTACK_REVISION.commit_sha,
    },
    enhanced_arm: input.enhanced_arm,
    claim_boundary_note: TRACK4_CLAIM_BOUNDARY,
    pinned_model_verified: pinnedModelVerified,
    fixed_revision_verified: fixedRevisionVerified,
    simplified_arm_pin_valid: simplifiedArmPinValid,
    protocol_violations: protocolViolations,
    bare_summary: bareSummary,
    enhanced_summary: enhancedSummary,
    lift_over_bare: liftOverBare,
    residual_error_reduction: rer,
    hard_transfer_residual_error_reduction: hardRer,
    hard_transfer_task_count: hardTaskCount,
    outcome,
  };
}

/**
 * Scores the full Track 4 within-Astra-6.3 scaffolding-layer ablation across bare, minimal, full,
 * and SHA-256 frozen simplified arms at fixed garrytan/gstack v1.111.1.0 (zero cross-generation claims).
 */
export function computeTrack4WithinAstraAblation(input: {
  bare_trials: readonly SimulatedShippingTrial[];
  minimal_trials: readonly SimulatedShippingTrial[];
  full_trials: readonly SimulatedShippingTrial[];
  simplified_trials: readonly SimulatedShippingTrial[];
  simplified_arm_pin: SimplifiedArmPin;
  hard_transfer_task_ids?: readonly string[];
  seed?: number;
  draws?: number;
  scope?: MeasurementScope;
}): Track4WithinAstraAblationReport {
  const seed = input.seed ?? 20261213;
  const draws = input.draws ?? DRAWS;
  const scope = input.scope ?? "offline_machinery_validation_only";

  const minimalReport = computeTrack4ArmLift({
    enhanced_arm: "minimal",
    bare_trials: input.bare_trials,
    enhanced_trials: input.minimal_trials,
    hard_transfer_task_ids: input.hard_transfer_task_ids,
    seed,
    draws,
    scope,
  });
  const fullReport = computeTrack4ArmLift({
    enhanced_arm: "full",
    bare_trials: input.bare_trials,
    enhanced_trials: input.full_trials,
    hard_transfer_task_ids: input.hard_transfer_task_ids,
    seed: seed + 100,
    draws,
    scope,
  });
  const simplifiedReport = computeTrack4ArmLift({
    enhanced_arm: "simplified",
    bare_trials: input.bare_trials,
    enhanced_trials: input.simplified_trials,
    simplified_arm_pin: input.simplified_arm_pin,
    hard_transfer_task_ids: input.hard_transfer_task_ids,
    seed: seed + 200,
    draws,
    scope,
  });

  const minimalVsFull = compareShippingArms("full", "minimal", "scaffolding_layer_ablation", input.full_trials, input.minimal_trials, {
    seed: seed + 300,
    draws,
    scope,
  });
  const simplifiedVsFull = compareShippingArms("full", "simplified", "scaffolding_layer_ablation", input.full_trials, input.simplified_trials, {
    seed: seed + 400,
    draws,
    scope,
  });

  const protocolViolations = [
    ...new Set([
      ...minimalReport.protocol_violations,
      ...fullReport.protocol_violations,
      ...simplifiedReport.protocol_violations,
    ]),
  ];

  return {
    measurement_scope: scope,
    pinned_model_id: PINNED_STUDY_MODEL.id,
    fixed_gstack_revision: {
      tag: TRACK4_FIXED_GSTACK_REVISION.tag,
      commit_sha: TRACK4_FIXED_GSTACK_REVISION.commit_sha,
    },
    claim_boundary_note: TRACK4_CLAIM_BOUNDARY,
    pinned_model_verified:
      minimalReport.pinned_model_verified && fullReport.pinned_model_verified && simplifiedReport.pinned_model_verified,
    fixed_revision_verified:
      minimalReport.fixed_revision_verified && fullReport.fixed_revision_verified && simplifiedReport.fixed_revision_verified,
    simplified_arm_pin_valid: simplifiedReport.simplified_arm_pin_valid,
    protocol_violations: protocolViolations,
    bare_summary: fullReport.bare_summary,
    arms_vs_bare: {
      minimal: minimalReport,
      full: fullReport,
      simplified: simplifiedReport,
    },
    minimal_vs_full: minimalVsFull,
    simplified_vs_full: simplifiedVsFull,
  };
}
