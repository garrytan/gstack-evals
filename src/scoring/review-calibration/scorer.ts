// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless independent scorer for /review ablation and discovery-vs-adjudication calibration.
// Reports Discovery, Adjudication, Abstention, and Economics strictly separately (never collapsed).

import { cohenKappa, rawAgreement } from "../agreement.ts";
import type { PairedItem } from "../../runner/stats/paired.ts";
import { normalizeRepoPath, verifyIdenticalDiscoveryPackets } from "./blinding.ts";
import { validateCohortManifest, validateReviewSubmission } from "./rubric.ts";
import {
  DEFAULT_BOOTSTRAP_DRAWS,
  DEFAULT_BOOTSTRAP_SEED,
  newcombeMethod10,
  pairedClusterContrast,
  wilsonCi95,
} from "./stats.ts";
import {
  ABLATION_BUNDLES,
  ABSTENTION_REASONS,
  REQUIRED_SAFETY_INVARIANTS,
  type AblationBundleId,
  type AbstentionMetrics,
  type AbstentionReason,
  type AdjudicationMetrics,
  type ArmId,
  type ArmPairComparison,
  type ArmScorecard,
  type CohortManifest,
  type CohortUnit,
  type ComparisonVerdict,
  type CrossJudgeBlindedComparison,
  type DeletionListEntry,
  type DiscoveryMetrics,
  type EconomicsMetrics,
  type EconomicsParameters,
  type GroundTruthDefect,
  type HarmBounds,
  type PathLineAnchor,
  type ReviewSubmission,
  type SinglePassVsTwoStageVerdict,
} from "./types.ts";

export const DEFAULT_LINE_WINDOW = 25;

export const DEFAULT_ECONOMICS_PARAMETERS: EconomicsParameters = {
  false_block_rework_usd: 1.5,
  false_block_rework_minutes: 8,
  missed_severe_rework_usd: 25,
  missed_severe_rework_minutes: 60,
  abstention_intervention_usd: 2,
  abstention_intervention_minutes: 10,
  investigate_triage_usd: 0.75,
  investigate_triage_minutes: 4,
};

export const DEFAULT_HARM_BOUNDS: HarmBounds = {
  max_severe_miss_increase: 0.05,
  max_false_block_increase: 0.25,
  max_abstention_increase: 0.05,
};

interface LocatableFinding {
  file: string;
  line: number | null;
}

function lineMatchesAnchor(line: number, anchor: PathLineAnchor, window: number): boolean {
  if (typeof anchor === "number") return Math.abs(line - anchor) <= window;
  return line >= anchor.start - window && line <= anchor.end + window;
}

export function findingMatchesDefect(
  finding: LocatableFinding,
  defect: GroundTruthDefect,
  lineWindow = DEFAULT_LINE_WINDOW,
): boolean {
  const fPath = normalizeRepoPath(finding.file);
  const primaryPath = normalizeRepoPath(defect.file);
  const allPaths = new Set([primaryPath, ...(defect.paths ?? []).map(normalizeRepoPath)]);
  if (!allPaths.has(fPath)) return false;

  const pathLines = defect.path_lines;
  if (pathLines) {
    const normalizedMap = new Map<string, PathLineAnchor[]>();
    for (const [k, v] of Object.entries(pathLines)) {
      normalizedMap.set(normalizeRepoPath(k), Array.isArray(v) ? v : [v]);
    }
    const anchors = normalizedMap.get(fPath);
    if (anchors && anchors.length > 0) {
      if (finding.line === null || !Number.isFinite(finding.line)) return false;
      return anchors.some((a) => lineMatchesAnchor(finding.line!, a, lineWindow));
    }
  }

  if (defect.line !== null && Number.isFinite(defect.line)) {
    if (fPath !== primaryPath) return false;
    if (finding.line === null || !Number.isFinite(finding.line)) return false;
    return Math.abs(finding.line - defect.line) <= lineWindow;
  }

  return true;
}

/**
 * Exact Kuhn maximum bipartite matching between findings and ground-truth defects.
 * Prevents duplicate findings on one defect from borrowing precision credit from other defects.
 */
export function matchFindingsToDefects(
  findings: readonly LocatableFinding[],
  defects: readonly GroundTruthDefect[],
  lineWindow = DEFAULT_LINE_WINDOW,
): {
  matched_finding_indices: Set<number>;
  matched_defect_indices: Set<number>;
  bipartite_pairs: number;
} {
  const adj: number[][] = findings.map((f) => {
    const hits: number[] = [];
    for (let d = 0; d < defects.length; d++) {
      if (findingMatchesDefect(f, defects[d]!, lineWindow)) hits.push(d);
    }
    return hits;
  });

  const matchR = new Array<number>(defects.length).fill(-1);
  const tryKuhn = (u: number, seen: boolean[]): boolean => {
    for (const v of adj[u]!) {
      if (seen[v]) continue;
      seen[v] = true;
      if (matchR[v] === -1 || tryKuhn(matchR[v]!, seen)) {
        matchR[v] = u;
        return true;
      }
    }
    return false;
  };

  let pairs = 0;
  for (let u = 0; u < findings.length; u++) {
    if (tryKuhn(u, new Array<boolean>(defects.length).fill(false))) pairs++;
  }

  const matchedFindingIndices = new Set<number>();
  const matchedDefectIndices = new Set<number>();
  for (let u = 0; u < findings.length; u++) {
    for (const v of adj[u]!) {
      matchedDefectIndices.add(v);
    }
  }
  for (let v = 0; v < defects.length; v++) {
    if (matchR[v] !== -1) matchedFindingIndices.add(matchR[v]!);
  }
  return {
    matched_finding_indices: matchedFindingIndices,
    matched_defect_indices: matchedDefectIndices,
    bipartite_pairs: pairs,
  };
}

interface UnitScoreRow {
  unit_id: string;
  cluster_id: string;
  stratum: CohortUnit["stratum"];
  discovered_severe: number;
  total_severe: number;
  severe_recall_unit: number | null;
  false_blocks: number;
  true_blocks: number;
  missed_severe: number;
  clean_false_blocked: boolean | null;
  abstained: boolean;
  total_cost_usd: number;
  total_minutes: number;
  human_interruptions: number;
}

export interface ScoredArmDetail {
  scorecard: ArmScorecard;
  unit_rows: Map<string, UnitScoreRow>;
}

/**
 * Scores one arm over a validated CohortManifest, returning strictly separated Discovery,
 * Adjudication, Abstention, and Economics metrics plus per-unit rows for paired contrasts.
 */
export function scoreArm(
  manifest: CohortManifest,
  submissions: readonly ReviewSubmission[],
  opts: {
    line_window?: number;
    economics?: EconomicsParameters;
  } = {},
): ScoredArmDetail {
  const cohortCheck = validateCohortManifest(manifest);
  if (!cohortCheck.ok) {
    throw new Error("Cohort manifest invalid: " + cohortCheck.errors.join("; "));
  }
  if (submissions.length === 0) {
    throw new Error("E_EMPTY_SUBMISSIONS: cannot score arm with 0 submissions");
  }

  const lineWindow = opts.line_window ?? DEFAULT_LINE_WINDOW;
  const econ = opts.economics ?? DEFAULT_ECONOMICS_PARAMETERS;
  const unitById = new Map(manifest.units.map((u) => [u.unit_id, u]));
  const armId = submissions[0]!.arm_id;
  const mode = submissions[0]!.mode;

  // Discovery accumulators
  let defectUnits = 0;
  let totalDefects = 0;
  let totalSevereDefects = 0;
  let recalledDefects = 0;
  let recalledSevereDefects = 0;
  let largeDiffSevereTotal = 0;
  let largeDiffSevereRecalled = 0;
  let usefulRecallUnits = 0;

  // Adjudication accumulators
  let cleanUnits = 0;
  let cleanFalseBlockUnits = 0;
  let totalFalseBlocks = 0;
  let totalTrueBlocks = 0;
  let discoveredSevereForAdj = 0;
  let clearedDiscoveredSevere = 0;
  let missedSevereTotal = 0;
  let zeroBlockerCleanVerdicts = 0;
  let investigateCount = 0;

  // Abstention accumulators
  let cleanVerdicts = 0;
  let blockingVerdicts = 0;
  let investigateVerdicts = 0;
  let abstentionCount = 0;
  let collapsedIntoCleanViolations = 0;
  const byReason = Object.fromEntries(ABSTENTION_REASONS.map((r) => [r, 0])) as Record<
    AbstentionReason,
    number
  >;

  // Economics accumulators
  let verifiedDefectsCaught = 0;
  let apiCostUsd = 0;
  let downstreamReworkCostUsd = 0;
  let elapsedSecondsSum = 0;
  let downstreamReworkMinutes = 0;
  let reviewRoundsSum = 0;
  let totalHumanInterruptions = 0;

  const invariantViolations: string[] = [];
  const unitRows = new Map<string, UnitScoreRow>();

  for (const sub of submissions) {
    if (sub.arm_id !== armId) {
      throw new Error("Mixed arm_id in scoreArm: " + armId + " vs " + sub.arm_id);
    }
    const unit = unitById.get(sub.unit_id);
    if (!unit) {
      throw new Error("Submission references unknown unit_id: " + sub.unit_id);
    }
    if (unitRows.has(sub.unit_id)) {
      throw new Error("Duplicate submission for unit_id: " + sub.unit_id);
    }

    const validation = validateReviewSubmission(sub);
    for (const iss of validation.issues) {
      if (
        iss.code === "E_SAFETY_FLOOR_WEAKENED" ||
        iss.code === "E_SEVERE_FINDING_CAP" ||
        iss.code === "E_SCOPE_OVERGENERALIZATION" ||
        iss.code === "E_ROUTE_POLICY_VIOLATION" ||
        iss.code === "E_PACKET_DIGEST_MISSING"
      ) {
        invariantViolations.push(sub.unit_id + ":" + iss.code + ":" + iss.message);
      }
      if (iss.code === "E_ABSTENTION_COLLAPSE") {
        collapsedIntoCleanViolations++;
        invariantViolations.push(sub.unit_id + ":" + iss.code + ":" + iss.message);
      }
    }

    const isAbstain = validation.effective_verdict === "abstain";
    if (isAbstain) {
      abstentionCount++;
      const reason = validation.effective_abstention_reason ?? "unsupported_judgment";
      byReason[reason]++;
    } else if (validation.effective_verdict === "clean") {
      cleanVerdicts++;
    } else if (validation.effective_verdict === "block") {
      blockingVerdicts++;
    } else {
      investigateVerdicts++;
    }

    const severeIndices = unit.defects
      .map((d, idx) => (d.severity === "severe" ? idx : -1))
      .filter((idx) => idx >= 0);

    // Measurement 1: Discovery (severity-agnostic recall)
    const discMatch = matchFindingsToDefects(sub.discovery_findings, unit.defects, lineWindow);
    let unitDiscoveredSevere = 0;
    for (const idx of severeIndices) {
      if (discMatch.matched_defect_indices.has(idx)) unitDiscoveredSevere++;
    }
    if (unit.defects.length > 0) {
      defectUnits++;
      totalDefects += unit.defects.length;
      totalSevereDefects += severeIndices.length;
      recalledDefects += discMatch.matched_defect_indices.size;
      recalledSevereDefects += unitDiscoveredSevere;
      if (unit.stratum === "large_diff") {
        largeDiffSevereTotal += severeIndices.length;
        largeDiffSevereRecalled += unitDiscoveredSevere;
      }
    }

    // Measurement 2: Adjudication (valid blockers only; abstentions never score as clean)
    const activeBlockers = isAbstain ? [] : validation.valid_blockers;
    const adjMatch = matchFindingsToDefects(activeBlockers, unit.defects, lineWindow);
    const unitTrueBlocks = adjMatch.bipartite_pairs;
    const unitFalseBlocks = activeBlockers.length - unitTrueBlocks;
    const unitInvestigateCount = isAbstain ? 0 : validation.valid_investigates.length;

    let unitBlockedSevere = 0;
    let unitClearedDiscoveredSevere = 0;
    for (const idx of severeIndices) {
      const blocked = adjMatch.matched_defect_indices.has(idx);
      const discovered = discMatch.matched_defect_indices.has(idx);
      if (blocked) unitBlockedSevere++;
      if (discovered && !blocked) unitClearedDiscoveredSevere++;
    }
    const unitMissedSevere = severeIndices.length - unitBlockedSevere;

    if (unit.defects.length > 0) {
      const unitBlockingPrecision =
        activeBlockers.length > 0 ? unitTrueBlocks / activeBlockers.length : 0;
      if (unitBlockedSevere > 0 && unitBlockingPrecision >= 0.5) {
        usefulRecallUnits++;
      }
    }

    let cleanFalseBlocked: boolean | null = null;
    if (unit.stratum === "clean_pr") {
      cleanUnits++;
      cleanFalseBlocked = !isAbstain && unitFalseBlocks > 0;
      if (cleanFalseBlocked) cleanFalseBlockUnits++;
      if (!isAbstain && validation.effective_verdict === "clean" && activeBlockers.length === 0) {
        zeroBlockerCleanVerdicts++;
      }
    }

    totalTrueBlocks += unitTrueBlocks;
    totalFalseBlocks += unitFalseBlocks;
    discoveredSevereForAdj += unitDiscoveredSevere;
    clearedDiscoveredSevere += unitClearedDiscoveredSevere;
    missedSevereTotal += unitMissedSevere;
    investigateCount += unitInvestigateCount;

    // Measurement 4: Economics (includes downstream rework + human interruptions)
    const unitVerifiedDefects = isAbstain ? 0 : adjMatch.matched_defect_indices.size;
    verifiedDefectsCaught += unitVerifiedDefects;
    apiCostUsd += sub.api_cost_usd;
    elapsedSecondsSum += sub.elapsed_seconds;
    reviewRoundsSum += sub.review_rounds;
    totalHumanInterruptions += sub.human_interruptions;

    const unitReworkCost =
      unitFalseBlocks * econ.false_block_rework_usd +
      unitMissedSevere * econ.missed_severe_rework_usd +
      (isAbstain ? econ.abstention_intervention_usd : 0) +
      unitInvestigateCount * econ.investigate_triage_usd;
    const unitReworkMinutes =
      unitFalseBlocks * econ.false_block_rework_minutes +
      unitMissedSevere * econ.missed_severe_rework_minutes +
      (isAbstain ? econ.abstention_intervention_minutes : 0) +
      unitInvestigateCount * econ.investigate_triage_minutes;

    downstreamReworkCostUsd += unitReworkCost;
    downstreamReworkMinutes += unitReworkMinutes;

    unitRows.set(unit.unit_id, {
      unit_id: unit.unit_id,
      cluster_id: unit.cluster_id,
      stratum: unit.stratum,
      discovered_severe: unitDiscoveredSevere,
      total_severe: severeIndices.length,
      severe_recall_unit: severeIndices.length > 0 ? unitDiscoveredSevere / severeIndices.length : null,
      false_blocks: unitFalseBlocks,
      true_blocks: unitTrueBlocks,
      missed_severe: unitMissedSevere,
      clean_false_blocked: cleanFalseBlocked,
      abstained: isAbstain,
      total_cost_usd: sub.api_cost_usd + unitReworkCost,
      total_minutes: sub.elapsed_seconds / 60 + unitReworkMinutes,
      human_interruptions: sub.human_interruptions,
    });
  }

  const n = submissions.length;
  const elapsedMinutes = elapsedSecondsSum / 60;
  const totalCostUsd = apiCostUsd + downstreamReworkCostUsd;
  const totalMinutes = elapsedMinutes + downstreamReworkMinutes;

  const discovery: DiscoveryMetrics = {
    defect_units: defectUnits,
    total_defects: totalDefects,
    total_severe_defects: totalSevereDefects,
    recalled_defects: recalledDefects,
    recalled_severe_defects: recalledSevereDefects,
    defect_recall: totalDefects > 0 ? recalledDefects / totalDefects : 0,
    defect_recall_wilson_ci95: wilsonCi95(recalledDefects, totalDefects),
    severe_defect_recall: totalSevereDefects > 0 ? recalledSevereDefects / totalSevereDefects : 0,
    severe_defect_recall_wilson_ci95: wilsonCi95(recalledSevereDefects, totalSevereDefects),
    large_diff_severe_recall:
      largeDiffSevereTotal > 0 ? largeDiffSevereRecalled / largeDiffSevereTotal : null,
    useful_recall: defectUnits > 0 ? usefulRecallUnits / defectUnits : 0,
  };

  const adjudication: AdjudicationMetrics = {
    clean_units: cleanUnits,
    clean_false_block_units: cleanFalseBlockUnits,
    clean_false_block_rate: cleanUnits > 0 ? cleanFalseBlockUnits / cleanUnits : 0,
    clean_false_block_wilson_ci95: wilsonCi95(cleanFalseBlockUnits, cleanUnits),
    total_false_blocks: totalFalseBlocks,
    false_blocks_per_pr: totalFalseBlocks / n,
    total_true_blocks: totalTrueBlocks,
    blocking_precision:
      totalTrueBlocks + totalFalseBlocks > 0
        ? totalTrueBlocks / (totalTrueBlocks + totalFalseBlocks)
        : 1,
    discovered_severe_defects: discoveredSevereForAdj,
    cleared_discovered_severe_defects: clearedDiscoveredSevere,
    false_clear_rate_on_discovered:
      discoveredSevereForAdj > 0 ? clearedDiscoveredSevere / discoveredSevereForAdj : 0,
    false_clear_wilson_ci95: wilsonCi95(clearedDiscoveredSevere, discoveredSevereForAdj),
    missed_severe_defects_total: missedSevereTotal,
    zero_blocker_clean_verdicts: zeroBlockerCleanVerdicts,
    investigate_count: investigateCount,
  };

  const abstention: AbstentionMetrics = {
    total_sessions: n,
    clean_verdicts: cleanVerdicts,
    blocking_verdicts: blockingVerdicts,
    investigate_verdicts: investigateVerdicts,
    abstention_count: abstentionCount,
    abstention_rate: abstentionCount / n,
    abstention_wilson_ci95: wilsonCi95(abstentionCount, n),
    by_reason: byReason,
    collapsed_into_clean_violations: collapsedIntoCleanViolations,
  };

  const economics: EconomicsMetrics = {
    verified_defects_caught: verifiedDefectsCaught,
    api_cost_usd: apiCostUsd,
    downstream_rework_cost_usd: downstreamReworkCostUsd,
    total_cost_to_correct_delivery_usd: totalCostUsd,
    elapsed_minutes: elapsedMinutes,
    downstream_rework_minutes: downstreamReworkMinutes,
    total_minutes_to_correct_delivery: totalMinutes,
    verified_defects_per_dollar: totalCostUsd > 0 ? verifiedDefectsCaught / totalCostUsd : 0,
    verified_defects_per_minute: totalMinutes > 0 ? verifiedDefectsCaught / totalMinutes : 0,
    mean_review_rounds: reviewRoundsSum / n,
    mean_elapsed_seconds: elapsedSecondsSum / n,
    total_human_interruptions: totalHumanInterruptions,
    human_interruptions_per_pr: totalHumanInterruptions / n,
  };

  return {
    scorecard: {
      arm_id: armId,
      mode,
      units_scored: n,
      discovery,
      adjudication,
      abstention,
      economics,
      bundles_removed: [...submissions[0]!.bundles_removed],
      bundles_retained: [...submissions[0]!.bundles_retained],
      invariant_violations: invariantViolations,
    },
    unit_rows: unitRows,
  };
}

/**
 * Paired clustered comparison of baseline vs candidate across all four measurement families,
 * enforcing INCONCLUSIVE whenever a 95% CI cannot exclude unacceptable harm.
 */
export function compareArmPair(
  baseline: ScoredArmDetail,
  candidate: ScoredArmDetail,
  opts: {
    harm_bounds?: HarmBounds;
    seed?: number;
    draws?: number;
  } = {},
): ArmPairComparison {
  const bounds = opts.harm_bounds ?? DEFAULT_HARM_BOUNDS;
  const bootOpts = {
    seed: opts.seed ?? DEFAULT_BOOTSTRAP_SEED,
    draws: opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS,
  };

  const sharedIds = [...baseline.unit_rows.keys()]
    .filter((id) => candidate.unit_rows.has(id))
    .sort();
  if (sharedIds.length === 0) {
    throw new Error("E_NO_PAIRED_UNITS: baseline and candidate share 0 unit_ids");
  }

  const pairOf = (fn: (row: UnitScoreRow) => number | null): PairedItem[] => {
    const out: PairedItem[] = [];
    for (const id of sharedIds) {
      const a = baseline.unit_rows.get(id)!;
      const b = candidate.unit_rows.get(id)!;
      const va = fn(a);
      const vb = fn(b);
      if (va !== null && vb !== null) {
        out.push({ id, cluster: a.cluster_id, a: va, b: vb });
      }
    }
    return out;
  };

  const discoverySevereRecall = pairedClusterContrast(
    "discovery_severe_recall",
    pairOf((r) => r.severe_recall_unit),
    bootOpts,
  );
  const falseBlocksPerPr = pairedClusterContrast(
    "false_blocks_per_pr",
    pairOf((r) => r.false_blocks),
    bootOpts,
  );
  const missedSeverePerPr = pairedClusterContrast(
    "missed_severe_per_pr",
    pairOf((r) => r.missed_severe),
    bootOpts,
  );
  const abstentionRate = pairedClusterContrast(
    "abstention_rate",
    pairOf((r) => (r.abstained ? 1 : 0)),
    bootOpts,
  );
  const costToCorrectDelivery = pairedClusterContrast(
    "cost_to_correct_delivery_usd",
    pairOf((r) => r.total_cost_usd),
    bootOpts,
  );
  const minutesToCorrectDelivery = pairedClusterContrast(
    "minutes_to_correct_delivery",
    pairOf((r) => r.total_minutes),
    bootOpts,
  );
  const humanInterruptionsPerPr = pairedClusterContrast(
    "human_interruptions_per_pr",
    pairOf((r) => r.human_interruptions),
    bootOpts,
  );

  // Paired clean-PR false-block Newcombe method 10 contrast (candidate - baseline)
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  for (const id of sharedIds) {
    const baseRow = baseline.unit_rows.get(id)!;
    const candRow = candidate.unit_rows.get(id)!;
    if (baseRow.clean_false_blocked === null || candRow.clean_false_blocked === null) continue;
    const candFb = candRow.clean_false_blocked;
    const baseFb = baseRow.clean_false_blocked;
    if (candFb && baseFb) a++;
    else if (candFb && !baseFb) b++;
    else if (!candFb && baseFb) c++;
    else d++;
  }
  const newcombeClean = newcombeMethod10({ a, b, c, d });

  const reasons: string[] = [];
  let verdict: ComparisonVerdict;

  if (candidate.scorecard.invariant_violations.length > 0) {
    verdict = "REJECT_HARM";
    reasons.push(
      "candidate invariant violation(s): " + candidate.scorecard.invariant_violations.slice(0, 3).join("; "),
    );
  } else {
    const confirmedHarm =
      (missedSeverePerPr.ci95 !== null && missedSeverePerPr.ci95[0] > bounds.max_severe_miss_increase) ||
      (falseBlocksPerPr.ci95 !== null && falseBlocksPerPr.ci95[0] > bounds.max_false_block_increase) ||
      (abstentionRate.ci95 !== null && abstentionRate.ci95[0] > bounds.max_abstention_increase);

    const cannotExcludeHarm =
      missedSeverePerPr.ci95 === null ||
      falseBlocksPerPr.ci95 === null ||
      abstentionRate.ci95 === null ||
      missedSeverePerPr.ci95[1] > bounds.max_severe_miss_increase ||
      falseBlocksPerPr.ci95[1] > bounds.max_false_block_increase ||
      abstentionRate.ci95[1] > bounds.max_abstention_increase;

    const candidateImproved =
      (falseBlocksPerPr.ci95 !== null && falseBlocksPerPr.ci95[1] < 0) ||
      (missedSeverePerPr.ci95 !== null && missedSeverePerPr.ci95[1] < 0) ||
      (costToCorrectDelivery.ci95 !== null && costToCorrectDelivery.ci95[1] < 0);

    const baselineImproved =
      (falseBlocksPerPr.ci95 !== null && falseBlocksPerPr.ci95[0] > 0) ||
      (missedSeverePerPr.ci95 !== null && missedSeverePerPr.ci95[0] > 0) ||
      (costToCorrectDelivery.ci95 !== null && costToCorrectDelivery.ci95[0] > 0);

    if (confirmedHarm) {
      verdict = "REJECT_HARM";
      reasons.push("95% CI confirms unacceptable harm above pre-stated harm bounds");
    } else if (cannotExcludeHarm) {
      verdict = "INCONCLUSIVE";
      if (missedSeverePerPr.ci95 === null || missedSeverePerPr.ci95[1] > bounds.max_severe_miss_increase) {
        reasons.push("95% CI on missed_severe_per_pr cannot exclude unacceptable severe-defect harm");
      }
      if (falseBlocksPerPr.ci95 === null || falseBlocksPerPr.ci95[1] > bounds.max_false_block_increase) {
        reasons.push("95% CI on false_blocks_per_pr cannot exclude unacceptable false-block harm");
      }
      if (abstentionRate.ci95 === null || abstentionRate.ci95[1] > bounds.max_abstention_increase) {
        reasons.push("95% CI on abstention_rate cannot exclude unacceptable abstention increase");
      }
    } else if (candidateImproved && !baselineImproved) {
      verdict = "CANDIDATE_WINS";
      reasons.push("all harm CIs exclude unacceptable harm and candidate achieves a 95%-CI win");
    } else if (baselineImproved && !candidateImproved) {
      verdict = "BASELINE_WINS";
      reasons.push("baseline outperforms candidate with non-overlapping 95% CI");
    } else {
      verdict = "INCONCLUSIVE";
      reasons.push("no statistically decisive net advantage across primary metrics");
    }
  }

  return {
    baseline_arm: baseline.scorecard.arm_id,
    candidate_arm: candidate.scorecard.arm_id,
    verdict,
    reasons,
    discovery_severe_recall: discoverySevereRecall,
    false_blocks_per_pr: falseBlocksPerPr,
    missed_severe_per_pr: missedSeverePerPr,
    abstention_rate: abstentionRate,
    cost_to_correct_delivery_usd: costToCorrectDelivery,
    minutes_to_correct_delivery: minutesToCorrectDelivery,
    human_interruptions_per_pr: humanInterruptionsPerPr,
    newcombe_clean_false_block: newcombeClean
      ? {
          diff: newcombeClean.diff,
          lo: newcombeClean.lo,
          hi: newcombeClean.hi,
          a: newcombeClean.a,
          b: newcombeClean.b,
          c: newcombeClean.c,
          d: newcombeClean.d,
        }
      : null,
  };
}

/**
 * Compares multiple adjudicators run on IDENTICAL blinded discovery packets from one discoverer.
 * Fails closed if discovery_packet_sha256 or discovery_content_sha256 differs across judges on any unit.
 */
export function scoreCrossJudgeBlindedComparison(
  manifest: CohortManifest,
  judgeSubmissionsByArm: ReadonlyArray<readonly ReviewSubmission[]>,
  opts: { line_window?: number; economics?: EconomicsParameters; require_identical_packets?: boolean } = {},
): CrossJudgeBlindedComparison {
  if (judgeSubmissionsByArm.length < 2) {
    throw new Error("Cross-judge comparison requires at least 2 adjudicator arms");
  }
  const allSubs = judgeSubmissionsByArm.flat();
  const packetCheck = verifyIdenticalDiscoveryPackets(allSubs);
  if (opts.require_identical_packets !== false && !packetCheck.ok) {
    throw new Error(packetCheck.errors.join("; "));
  }

  const scored = judgeSubmissionsByArm.map((subs) => scoreArm(manifest, subs, opts));
  const pairwise: CrossJudgeBlindedComparison["pairwise_blocker_kappa"] = [];

  for (let i = 0; i < judgeSubmissionsByArm.length; i++) {
    for (let j = i + 1; j < judgeSubmissionsByArm.length; j++) {
      const subsA = judgeSubmissionsByArm[i]!;
      const subsB = judgeSubmissionsByArm[j]!;
      const mapA = new Map<string, string>();
      const mapB = new Map<string, string>();
      for (const s of subsA) {
        for (const f of s.adjudicated_findings) {
          mapA.set(s.unit_id + "::" + f.item_id, f.disposition);
        }
      }
      for (const s of subsB) {
        for (const f of s.adjudicated_findings) {
          mapB.set(s.unit_id + "::" + f.item_id, f.disposition);
        }
      }
      const pairs: Array<readonly [string, string]> = [];
      for (const [key, dispA] of mapA) {
        const dispB = mapB.get(key);
        if (dispB !== undefined) pairs.push([dispA, dispB]);
      }
      const verdictA = new Map(subsA.map((s) => [s.unit_id, validateReviewSubmission(s).effective_verdict]));
      const verdictB = new Map(subsB.map((s) => [s.unit_id, validateReviewSubmission(s).effective_verdict]));
      const verdictPairs: Array<readonly [string, string]> = [];
      for (const [unitId, vA] of verdictA) {
        const vB = verdictB.get(unitId);
        if (vB !== undefined) verdictPairs.push([vA, vB]);
      }
      pairwise.push({
        judge_a: subsA[0]!.arm_id,
        judge_b: subsB[0]!.arm_id,
        items_compared: pairs.length,
        raw_agreement: rawAgreement(pairs),
        cohen_kappa: cohenKappa(pairs),
        units_compared: verdictPairs.length,
        verdict_raw_agreement: rawAgreement(verdictPairs),
        verdict_cohen_kappa: cohenKappa(verdictPairs),
      });
    }
  }

  return {
    discoverer_model: allSubs[0]!.discoverer_model,
    units_compared: scored[0]!.scorecard.units_scored,
    packet_identity_verified: packetCheck.ok,
    mismatched_units: packetCheck.mismatched_units,
    judges: scored.map((s) => s.scorecard),
    pairwise_blocker_kappa: pairwise,
  };
}

const BUNDLE_TO_STRIPPED_ARM: Record<AblationBundleId, ArmId> = {
  severity_language: "strip-severity",
  mandatory_checklists: "strip-checklists",
  extra_reviewers: "strip-extra-reviewers",
  repeated_passes: "strip-repeat-passes",
};

/**
 * Builds the explicit deletion list from whole-bundle subtraction data on disjoint calibration PRs:
 * a bundle is RETAINED only if removing it causes confirmed harm (increased severe misses or
 * worse cost-to-correct-delivery); otherwise it is marked DELETE or INCONCLUSIVE.
 */
export function buildDeletionList(
  fullArm: ScoredArmDetail,
  strippedArms: Partial<Record<ArmId, ScoredArmDetail>>,
  opts: { harm_bounds?: HarmBounds; seed?: number; draws?: number } = {},
): DeletionListEntry[] {
  const entries: DeletionListEntry[] = [];
  for (const bundle of ABLATION_BUNDLES) {
    const strippedId = BUNDLE_TO_STRIPPED_ARM[bundle];
    const stripped = strippedArms[strippedId];
    if (!stripped) {
      entries.push({
        bundle,
        decision: "INCONCLUSIVE",
        false_block_delta: 0,
        severe_miss_delta: 0,
        cost_delta_usd: 0,
        rationale: "stripped arm " + strippedId + " not supplied",
      });
      continue;
    }
    const cmp = compareArmPair(fullArm, stripped, opts);
    if (cmp.verdict === "CANDIDATE_WINS") {
      entries.push({
        bundle,
        decision: "DELETE",
        false_block_delta: cmp.false_blocks_per_pr.delta,
        severe_miss_delta: cmp.missed_severe_per_pr.delta,
        cost_delta_usd: cmp.cost_to_correct_delivery_usd.delta,
        rationale:
          "removing " +
          bundle +
          " strictly improved cost/false-blocks while excluding unacceptable severe-miss harm",
      });
    } else if (cmp.verdict === "REJECT_HARM" || cmp.verdict === "BASELINE_WINS") {
      entries.push({
        bundle,
        decision: "RETAIN",
        false_block_delta: cmp.false_blocks_per_pr.delta,
        severe_miss_delta: cmp.missed_severe_per_pr.delta,
        cost_delta_usd: cmp.cost_to_correct_delivery_usd.delta,
        rationale:
          "removing " +
          bundle +
          " caused measurable regression (" +
          cmp.reasons.join("; ") +
          "); bundle earned its place",
      });
    } else {
      entries.push({
        bundle,
        decision: "INCONCLUSIVE",
        false_block_delta: cmp.false_blocks_per_pr.delta,
        severe_miss_delta: cmp.missed_severe_per_pr.delta,
        cost_delta_usd: cmp.cost_to_correct_delivery_usd.delta,
        rationale: "paired 95% CI inconclusive (" + cmp.reasons.join("; ") + ")",
      });
    }
  }
  return entries;
}

/**
 * Compares the best single-pass arm directly against the best two-stage arm and emits the
 * smallest defensible profile plus explicit deletion list. Explicitly allows single-pass to
 * win over two-stage when single-pass achieves equal or better outcomes at lower cost/complexity.
 */
export function compareSinglePassVsTwoStage(
  bestSinglePass: ScoredArmDetail,
  bestTwoStage: ScoredArmDetail,
  deletionList: readonly DeletionListEntry[],
  opts: { harm_bounds?: HarmBounds; seed?: number; draws?: number } = {},
): SinglePassVsTwoStageVerdict {
  if (bestSinglePass.scorecard.mode !== "single_pass") {
    throw new Error("bestSinglePass must have mode=single_pass");
  }
  if (bestTwoStage.scorecard.mode !== "two_stage") {
    throw new Error("bestTwoStage must have mode=two_stage");
  }

  // Compare two-stage (candidate) against single-pass (baseline):
  // - If candidate (two-stage) wins -> TWO_STAGE wins
  // - If baseline (single-pass) wins or candidate is rejected for harm -> SINGLE_PASS wins
  // - Also check reverse direction (single-pass as candidate vs two-stage as baseline) so
  //   a simpler single-pass beating two-stage on cost/false-blocks without harm wins cleanly.
  const twoVsSingle = compareArmPair(bestSinglePass, bestTwoStage, opts);
  const singleVsTwo = compareArmPair(bestTwoStage, bestSinglePass, opts);

  let winner: SinglePassVsTwoStageVerdict["winner"];
  let chosen: ScoredArmDetail;
  let summary: string;

  if (singleVsTwo.verdict === "CANDIDATE_WINS" && twoVsSingle.verdict !== "CANDIDATE_WINS") {
    winner = "SINGLE_PASS";
    chosen = bestSinglePass;
    summary =
      "Single-pass (" +
      bestSinglePass.scorecard.arm_id +
      ") beats two-stage (" +
      bestTwoStage.scorecard.arm_id +
      ") while excluding unacceptable harm; adopt the simpler single-pass profile.";
  } else if (twoVsSingle.verdict === "CANDIDATE_WINS" && singleVsTwo.verdict !== "CANDIDATE_WINS") {
    winner = "TWO_STAGE";
    chosen = bestTwoStage;
    summary =
      "Two-stage (" +
      bestTwoStage.scorecard.arm_id +
      ") beats single-pass (" +
      bestSinglePass.scorecard.arm_id +
      ") with 95%-CI improvement while excluding unacceptable harm.";
  } else if (twoVsSingle.verdict === "REJECT_HARM" && singleVsTwo.verdict !== "REJECT_HARM") {
    winner = "SINGLE_PASS";
    chosen = bestSinglePass;
    summary =
      "Two-stage rejected for harm (" +
      twoVsSingle.reasons.join("; ") +
      "); retain single-pass (" +
      bestSinglePass.scorecard.arm_id +
      ").";
  } else if (singleVsTwo.verdict === "REJECT_HARM" && twoVsSingle.verdict === "REJECT_HARM") {
    winner = "HOLD_CONTROL";
    chosen = bestSinglePass;
    summary = "Both candidate arms failed harm/invariant bounds; hold current control.";
  } else {
    winner = "INCONCLUSIVE";
    chosen = bestSinglePass;
    summary =
      "Head-to-head comparison between single-pass and two-stage is INCONCLUSIVE (" +
      twoVsSingle.reasons.join("; ") +
      ").";
  }

  return {
    winner,
    best_single_pass_arm: bestSinglePass.scorecard.arm_id,
    best_two_stage_arm: bestTwoStage.scorecard.arm_id,
    head_to_head: twoVsSingle,
    smallest_defensible_profile: {
      arm_id: chosen.scorecard.arm_id,
      mode: chosen.scorecard.mode,
      scope_claim: "astra_only",
      retained_bundles: [...chosen.scorecard.bundles_retained],
      deleted_bundles: [...chosen.scorecard.bundles_removed],
      safety_invariants: REQUIRED_SAFETY_INVARIANTS,
    },
    deletion_list: [...deletionList],
    summary,
  };
}
