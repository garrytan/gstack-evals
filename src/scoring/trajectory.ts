// Trajectory retention and non-regression checkpoint scorer for multi-turn / multi-step evaluations.
//
// Scores ordered verification checkpoints to detect regressive oscillation (fixing check B while breaking
// already-passing check A), first full-pass step, final retention of ever-passed checks, and monotonicity.

export interface TrajectoryCheckpoint {
  /** Strictly increasing non-negative integer step or turn number. */
  step: number;
  /** Check identifiers that passed at this checkpoint. */
  passed_checks: readonly string[];
  /** Total number of checks evaluated at this checkpoint (non-negative integer). */
  total_checks: number;
  /** Optional explicit check identifiers evaluated at this checkpoint; when set, unevaluated checks do not count as regressive flips. */
  evaluated_checks?: readonly string[];
}

export interface RegressiveFlipEvent {
  /** Earlier checkpoint step where the check passed. */
  from_step: number;
  /** Subsequent checkpoint step where the check flipped to fail. */
  to_step: number;
  /** Identifier of the check that regressed from PASS to FAIL. */
  check_id: string;
}

export interface TrajectoryScore {
  /** Total checkpoints scored. */
  checkpoints: number;
  /** Count of individual check PASS -> FAIL transitions between consecutive checkpoints (t-1 -> t). */
  regressive_flips: number;
  /** Individual check regression events in chronological order. */
  flip_events: RegressiveFlipEvent[];
  /** Earliest step where all checks passed (passed_checks.length === total_checks and total_checks > 0), or null. */
  first_full_pass_step: number | null;
  /** Fraction of all checks that ever passed which remain passing at the final checkpoint, in [0, 1]. */
  final_retention_rate: number;
  /** Fraction of consecutive check-retention opportunities that did not regress, in [0, 1] (1.0 when zero flips). */
  monotonicity_score: number;
  /** Pass fraction at the final checkpoint (0 when empty or total_checks === 0). */
  final_pass_rate: number;
  /** Maximum pass fraction observed across all checkpoints. */
  peak_pass_rate: number;
  /** True when regressive_flips === 0. */
  non_regressive: boolean;
}

export interface TrajectoryAggregateSummary {
  count: number;
  total_regressive_flips: number;
  mean_regressive_flips: number | null;
  mean_final_retention_rate: number | null;
  mean_monotonicity_score: number | null;
  full_pass_rate: number | null;
  non_regressive_rate: number | null;
}

/**
 * Scores an ordered sequence of multi-turn / multi-step verification checkpoints.
 * Validates checkpoint monotonicity and bounds fail-closed so malformed inputs never produce silent metrics.
 */
export function scoreTrajectory(checkpoints: readonly TrajectoryCheckpoint[]): TrajectoryScore {
  if (!Array.isArray(checkpoints)) {
    throw new Error("scoreTrajectory requires an array of checkpoints");
  }
  if (checkpoints.length === 0) {
    return {
      checkpoints: 0,
      regressive_flips: 0,
      flip_events: [],
      first_full_pass_step: null,
      final_retention_rate: 0,
      monotonicity_score: 1,
      final_pass_rate: 0,
      peak_pass_rate: 0,
      non_regressive: true,
    };
  }

  const passedSets: Set<string>[] = [];
  const evaluatedSets: Array<Set<string> | null> = [];
  let prevStep: number | null = null;
  let firstFullPassStep: number | null = null;
  let peakPassRate = 0;
  const everPassed = new Set<string>();
  const latestStatus = new Map<string, boolean>();

  for (let i = 0; i < checkpoints.length; i++) {
    const cp = checkpoints[i];
    if (!cp || typeof cp !== "object") {
      throw new Error("checkpoint[" + i + "] must be an object");
    }
    if (!Number.isSafeInteger(cp.step) || cp.step < 0) {
      throw new Error("checkpoint[" + i + "].step must be a non-negative integer, got " + JSON.stringify(cp.step));
    }
    if (prevStep !== null && cp.step <= prevStep) {
      throw new Error(
        "checkpoint[" + i + "].step (" + cp.step + ") must be strictly greater than previous step (" + prevStep + ")",
      );
    }
    if (!Number.isSafeInteger(cp.total_checks) || cp.total_checks < 0) {
      throw new Error(
        "checkpoint[" + i + "].total_checks must be a non-negative integer, got " + JSON.stringify(cp.total_checks),
      );
    }
    if (!Array.isArray(cp.passed_checks)) {
      throw new Error("checkpoint[" + i + "].passed_checks must be an array of non-empty strings");
    }

    let evaluatedSet: Set<string> | null = null;
    if (cp.evaluated_checks !== undefined) {
      if (!Array.isArray(cp.evaluated_checks)) {
        throw new Error("checkpoint[" + i + "].evaluated_checks must be an array of non-empty strings");
      }
      evaluatedSet = new Set<string>();
      for (const id of cp.evaluated_checks) {
        if (typeof id !== "string" || !id.trim()) {
          throw new Error("checkpoint[" + i + "].evaluated_checks contains a non-string or blank check id");
        }
        evaluatedSet.add(id);
      }
      if (evaluatedSet.size > cp.total_checks) {
        throw new Error(
          "checkpoint[" +
            i +
            "] has " +
            evaluatedSet.size +
            " unique evaluated checks, exceeding total_checks (" +
            cp.total_checks +
            ")",
        );
      }
    }

    const set = new Set<string>();
    for (const id of cp.passed_checks) {
      if (typeof id !== "string" || !id.trim()) {
        throw new Error("checkpoint[" + i + "].passed_checks contains a non-string or blank check id");
      }
      if (evaluatedSet !== null && !evaluatedSet.has(id)) {
        throw new Error(
          "checkpoint[" + i + "] passed check " + JSON.stringify(id) + " is absent from evaluated_checks",
        );
      }
      set.add(id);
      everPassed.add(id);
    }
    if (set.size > cp.total_checks) {
      throw new Error(
        "checkpoint[" +
          i +
          "] has " +
          set.size +
          " unique passed checks, exceeding total_checks (" +
          cp.total_checks +
          ")",
      );
    }

    if (evaluatedSet === null) {
      for (const prevId of latestStatus.keys()) {
        if (!set.has(prevId)) latestStatus.set(prevId, false);
      }
    } else {
      for (const evalId of evaluatedSet) {
        if (latestStatus.has(evalId) && !set.has(evalId)) {
          latestStatus.set(evalId, false);
        }
      }
    }
    for (const id of set) {
      latestStatus.set(id, true);
    }

    const rate = cp.total_checks > 0 ? set.size / cp.total_checks : 0;
    if (rate > peakPassRate) peakPassRate = rate;
    if (firstFullPassStep === null && cp.total_checks > 0 && set.size === cp.total_checks) {
      firstFullPassStep = cp.step;
    }

    passedSets.push(set);
    evaluatedSets.push(evaluatedSet);
    prevStep = cp.step;
  }

  let regressiveFlips = 0;
  let retentionOpportunities = 0;
  const flipEvents: RegressiveFlipEvent[] = [];

  for (let t = 1; t < checkpoints.length; t++) {
    const prev = passedSets[t - 1]!;
    const curr = passedSets[t]!;
    const currEvaluated = evaluatedSets[t];
    const fromStep = checkpoints[t - 1]!.step;
    const toStep = checkpoints[t]!.step;
    for (const checkId of prev) {
      if (currEvaluated !== null && !currEvaluated.has(checkId)) continue;
      retentionOpportunities += 1;
      if (!curr.has(checkId)) {
        regressiveFlips += 1;
        flipEvents.push({ from_step: fromStep, to_step: toStep, check_id: checkId });
      }
    }
  }

  const last = checkpoints[checkpoints.length - 1]!;
  const lastPassed = passedSets[passedSets.length - 1]!;
  let retainedCount = 0;
  for (const id of everPassed) {
    if (latestStatus.get(id) === true) retainedCount += 1;
  }
  const finalRetentionRate = everPassed.size > 0 ? retainedCount / everPassed.size : 0;
  const monotonicityScore =
    retentionOpportunities > 0 ? (retentionOpportunities - regressiveFlips) / retentionOpportunities : 1;
  const finalPassRate = last.total_checks > 0 ? lastPassed.size / last.total_checks : 0;

  return {
    checkpoints: checkpoints.length,
    regressive_flips: regressiveFlips,
    flip_events: flipEvents,
    first_full_pass_step: firstFullPassStep,
    final_retention_rate: finalRetentionRate,
    monotonicity_score: monotonicityScore,
    final_pass_rate: finalPassRate,
    peak_pass_rate: peakPassRate,
    non_regressive: regressiveFlips === 0,
  };
}

/** Aggregates a collection of TrajectoryScore records into a compact summary. */
export function summarizeTrajectories(trajectories: readonly TrajectoryScore[]): TrajectoryAggregateSummary {
  const count = trajectories.length;
  if (count === 0) {
    return {
      count: 0,
      total_regressive_flips: 0,
      mean_regressive_flips: null,
      mean_final_retention_rate: null,
      mean_monotonicity_score: null,
      full_pass_rate: null,
      non_regressive_rate: null,
    };
  }
  const totalFlips = trajectories.reduce((sum, t) => sum + t.regressive_flips, 0);
  const sumRetention = trajectories.reduce((sum, t) => sum + t.final_retention_rate, 0);
  const sumMonotonicity = trajectories.reduce((sum, t) => sum + t.monotonicity_score, 0);
  const fullPasses = trajectories.filter((t) => t.first_full_pass_step !== null).length;
  const nonRegressive = trajectories.filter((t) => t.regressive_flips === 0).length;
  return {
    count,
    total_regressive_flips: totalFlips,
    mean_regressive_flips: totalFlips / count,
    mean_final_retention_rate: sumRetention / count,
    mean_monotonicity_score: sumMonotonicity / count,
    full_pass_rate: fullPasses / count,
    non_regressive_rate: nonRegressive / count,
  };
}
