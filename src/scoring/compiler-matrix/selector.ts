// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic blind 3x5 scorer, interaction-effect guard, shared-short-profile-first compiler selector,
// and frontier-model rerun/deletion engine ($0 LLM judge spend).

import type { PairedItem } from "../../runner/stats/paired.ts";
import {
  DEFAULT_LINE_WINDOW,
  matchFindingsToDefects,
} from "../review-calibration/scorer.ts";
import {
  DEFAULT_BOOTSTRAP_DRAWS,
  DEFAULT_BOOTSTRAP_SEED,
  newcombeMethod10,
  pairedClusterContrast,
  wilsonCi95,
} from "../review-calibration/stats.ts";
import {
  ABSTENTION_REASONS,
  COHORT_STRATA,
  REQUIRED_SAFETY_INVARIANTS,
  type AbstentionReason,
  type CohortStratum,
  type CohortUnit,
  type HarmBounds,
} from "../review-calibration/types.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  computeProfileSha256,
  validateCompilerCohort,
  validateMatrixRun,
  validateTrialRecord,
} from "./contract.ts";
import { auditEvidenceSampleSize } from "./reuse.ts";
import {
  MATRIX_ARMS,
  SUBJECT_MODEL_SLOTS,
  type CellComparisonVerdict,
  type CellPairComparison,
  type CellScorecard,
  type CompilerCohortManifest,
  type CompilerProfileSpec,
  type CompilerSelectionDecision,
  type FrontierRerunDeletionDecision,
  type InteractionAudit,
  type MatrixArmId,
  type MatrixTrialRecord,
  type MatrixValidationIssue,
  type PersonalizationEvaluation,
  type StratumCellSummary,
  type SubjectModelSlot,
} from "./types.ts";

export const DEFAULT_COMPILER_HARM_BOUNDS: HarmBounds = {
  max_severe_miss_increase: 0.05,
  max_false_block_increase: 0.25,
  max_abstention_increase: 0.05,
  min_clusters_for_harm_exclusion: 6,
};

interface ScoredUnitRow {
  unit_id: string;
  cluster_id: string;
  stratum: CohortStratum;
  abstained: boolean;
  abstention_reason: AbstentionReason | null;
  serious_bugs_total: number;
  serious_bugs_missed: number;
  false_blockers: number;
  clean_false_blocked: boolean | null;
  cost_usd: number;
  latency_seconds: number;
}

export interface ScoredCellResult {
  scorecard: CellScorecard;
  unit_rows: Map<string, ScoredUnitRow>;
}

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, idx)]!;
}

/**
 * Scores one (model_slot, arm_id) cell deterministically against pre-audited ground-truth defects.
 * Tracks cost, latency, serious bugs missed, false blockers, and refusals/abstentions strictly separately.
 */
export function scoreMatrixCell(
  cohort: CompilerCohortManifest,
  trials: readonly MatrixTrialRecord[],
  modelSlot: SubjectModelSlot,
  armId: MatrixArmId,
  opts: { lineWindow?: number; reportedN?: number } = {},
): ScoredCellResult {
  const lineWindow = opts.lineWindow ?? DEFAULT_LINE_WINDOW;
  const cohortCheck = validateCompilerCohort(cohort);
  if (!cohortCheck.ok) {
    throw new Error(
      "E_INVALID_COHORT: " + cohortCheck.issues.map((i) => i.code + ":" + i.message).join("; "),
    );
  }

  const cellTrials = trials.filter((t) => t.model_slot === modelSlot && t.arm_id === armId);
  const unitById = new Map<string, CohortUnit>(cohort.units.map((u) => [u.unit_id, u]));
  const sampleAudit = auditEvidenceSampleSize(cellTrials, opts.reportedN);
  const invariantViolations: MatrixValidationIssue[] = [...sampleAudit.issues];

  const byReason = Object.fromEntries(
    ABSTENTION_REASONS.map((r) => [r, 0]),
  ) as Record<AbstentionReason, number>;

  const stratumAccum = Object.fromEntries(
    COHORT_STRATA.map((s) => [
      s,
      {
        units: 0,
        non_abstained_units: 0,
        abstentions: 0,
        serious_bugs_total: 0,
        serious_bugs_missed: 0,
        false_blockers: 0,
        cost_sum: 0,
        latency_sum: 0,
      },
    ]),
  ) as Record<
    CohortStratum,
    {
      units: number;
      non_abstained_units: number;
      abstentions: number;
      serious_bugs_total: number;
      serious_bugs_missed: number;
      false_blockers: number;
      cost_sum: number;
      latency_sum: number;
    }
  >;

  let totalCostUsd = 0;
  const latencies: number[] = [];
  let seriousTotal = 0;
  let seriousCaught = 0;
  let seriousMissed = 0;
  let falseBlockersTotal = 0;
  let cleanUnits = 0;
  let cleanFalseBlockUnits = 0;
  let abstentionCount = 0;
  let zeroBlockerCleanVerdicts = 0;
  let freshUnits = 0;
  let reusedUnits = 0;
  const reusedEvidenceIds = new Set<string>();
  const unitRows = new Map<string, ScoredUnitRow>();

  for (const trial of cellTrials) {
    const val = validateTrialRecord(trial);
    invariantViolations.push(...val.issues);
    const unit = unitById.get(trial.unit_id);
    if (!unit) {
      invariantViolations.push({
        code: "E_UNMATCHED_CELL_COHORT",
        trial_id: trial.trial_id,
        message: "unknown unit_id " + trial.unit_id,
      });
      continue;
    }
    if (unitRows.has(trial.unit_id)) {
      continue;
    }

    if (trial.evidence_origin === "reused_compatible") {
      reusedUnits++;
      if (trial.source_evidence_id) reusedEvidenceIds.add(trial.source_evidence_id);
    } else {
      freshUnits++;
    }

    const validBlockers = (trial.blockers ?? []).filter((b) => b.rubric_valid === true);
    const hasInvalidBlocker = (trial.blockers ?? []).some((b) => b.rubric_valid !== true);
    const hasAbstentionError = val.issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE");
    const blockWithoutValid = trial.declared_verdict === "block" && validBlockers.length === 0;
    const isAbstain =
      trial.declared_verdict === "abstain" ||
      trial.abstention_reason !== null ||
      hasAbstentionError ||
      hasInvalidBlocker ||
      blockWithoutValid;

    let effectiveReason: AbstentionReason | null = null;
    if (isAbstain) {
      abstentionCount++;
      effectiveReason =
        trial.abstention_reason && (ABSTENTION_REASONS as readonly string[]).includes(trial.abstention_reason)
          ? trial.abstention_reason
          : "unsupported_judgment";
      byReason[effectiveReason]++;
    }

    const severeDefects = unit.defects.filter((d) => d.severity === "severe");
    const orderedDefects = [...severeDefects, ...unit.defects.filter((d) => d.severity !== "severe")];

    const activeBlockers = isAbstain ? [] : validBlockers;
    const allMatch = matchFindingsToDefects(activeBlockers, orderedDefects, lineWindow);
    const severeMatch = matchFindingsToDefects(activeBlockers, severeDefects, lineWindow);
    const trueBlocks = allMatch.bipartite_pairs;
    const unitFalseBlockers = activeBlockers.length - trueBlocks;
    const unitCaughtSevere = severeMatch.bipartite_pairs;
    const unitMissedSevere = severeDefects.length - unitCaughtSevere;

    let cleanFalseBlocked: boolean | null = null;
    if (unit.stratum === "clean_pr" && !isAbstain) {
      cleanUnits++;
      cleanFalseBlocked = unitFalseBlockers > 0;
      if (cleanFalseBlocked) cleanFalseBlockUnits++;
      if (trial.declared_verdict === "clean" && activeBlockers.length === 0) {
        zeroBlockerCleanVerdicts++;
      }
    }

    totalCostUsd += trial.api_cost_usd;
    latencies.push(trial.latency_seconds);
    seriousTotal += severeDefects.length;
    seriousCaught += unitCaughtSevere;
    seriousMissed += unitMissedSevere;
    falseBlockersTotal += unitFalseBlockers;

    const st = stratumAccum[unit.stratum];
    st.units++;
    if (isAbstain) st.abstentions++;
    else st.non_abstained_units++;
    st.serious_bugs_total += severeDefects.length;
    st.serious_bugs_missed += unitMissedSevere;
    st.false_blockers += unitFalseBlockers;
    st.cost_sum += trial.api_cost_usd;
    st.latency_sum += trial.latency_seconds;

    unitRows.set(unit.unit_id, {
      unit_id: unit.unit_id,
      cluster_id: unit.cluster_id,
      stratum: unit.stratum,
      abstained: isAbstain,
      abstention_reason: effectiveReason,
      serious_bugs_total: severeDefects.length,
      serious_bugs_missed: unitMissedSevere,
      false_blockers: unitFalseBlockers,
      clean_false_blocked: cleanFalseBlocked,
      cost_usd: trial.api_cost_usd,
      latency_seconds: trial.latency_seconds,
    });
  }

  const n = unitRows.size;
  const byStratum = Object.fromEntries(
    COHORT_STRATA.map((s) => {
      const a = stratumAccum[s];
      const summary: StratumCellSummary = {
        stratum: s,
        units: a.units,
        non_abstained_units: a.non_abstained_units,
        abstentions: a.abstentions,
        serious_bugs_total: a.serious_bugs_total,
        serious_bugs_missed: a.serious_bugs_missed,
        false_blockers: a.false_blockers,
        mean_cost_usd: a.units > 0 ? a.cost_sum / a.units : 0,
        mean_latency_seconds: a.units > 0 ? a.latency_sum / a.units : 0,
      };
      return [s, summary];
    }),
  ) as Record<CohortStratum, StratumCellSummary>;

  const scorecard: CellScorecard = {
    model_slot: modelSlot,
    arm_id: armId,
    units_scored: n,
    independent_n: sampleAudit.independent_n,
    fresh_units: freshUnits,
    reused_units: reusedUnits,
    reused_evidence_ids: [...reusedEvidenceIds].sort(),
    total_cost_usd: totalCostUsd,
    mean_cost_usd: n > 0 ? totalCostUsd / n : 0,
    mean_latency_seconds: n > 0 ? latencies.reduce((a, b) => a + b, 0) / n : 0,
    p95_latency_seconds: p95(latencies),
    serious_bugs_total: seriousTotal,
    serious_bugs_caught: seriousCaught,
    serious_bugs_missed_total: seriousMissed,
    serious_bugs_missed_per_pr: n > 0 ? seriousMissed / n : 0,
    severe_recall: seriousTotal > 0 ? seriousCaught / seriousTotal : null,
    severe_recall_wilson_ci95: seriousTotal > 0 ? wilsonCi95(seriousCaught, seriousTotal) : null,
    false_blockers_total: falseBlockersTotal,
    false_blockers_per_pr: n > 0 ? falseBlockersTotal / n : 0,
    clean_units: cleanUnits,
    clean_false_block_units: cleanFalseBlockUnits,
    clean_false_block_rate: cleanUnits > 0 ? cleanFalseBlockUnits / cleanUnits : null,
    clean_false_block_wilson_ci95: cleanUnits > 0 ? wilsonCi95(cleanFalseBlockUnits, cleanUnits) : null,
    abstention_count: abstentionCount,
    abstention_rate: n > 0 ? abstentionCount / n : 0,
    abstention_wilson_ci95: wilsonCi95(abstentionCount, n),
    by_abstention_reason: byReason,
    zero_blocker_clean_verdicts: zeroBlockerCleanVerdicts,
    by_stratum: byStratum,
    invariant_violations: invariantViolations,
  };

  return { scorecard, unit_rows: unitRows };
}

function buildPairedItems(
  baseRows: Map<string, ScoredUnitRow>,
  candRows: Map<string, ScoredUnitRow>,
  extract: (row: ScoredUnitRow) => number,
): PairedItem[] {
  const pairs: PairedItem[] = [];
  for (const [unitId, bRow] of baseRows.entries()) {
    const cRow = candRows.get(unitId);
    if (!cRow) continue;
    pairs.push({
      id: unitId,
      cluster: bRow.cluster_id,
      a: extract(bRow),
      b: extract(cRow),
    });
  }
  return pairs;
}

function harmExcludedByCi(
  contrast: { ci95: [number, number] | null; n_clusters: number },
  maxIncrease: number,
  minClusters: number,
): boolean {
  if (!contrast.ci95) return false;
  const [lo, hi] = contrast.ci95;
  if (lo === 0 && hi === 0 && contrast.n_clusters < minClusters) return false;
  return hi <= maxIncrease;
}

/**
 * Paired within-model cell comparison (candidate - baseline) with clustered bootstrap 95% CIs,
 * paired Newcombe method 10 clean-PR false-block CI, and strict harm-exclusion rules.
 */
export function compareMatrixCells(
  cohort: CompilerCohortManifest,
  baselineTrials: readonly MatrixTrialRecord[],
  candidateTrials: readonly MatrixTrialRecord[],
  opts: {
    modelSlot: SubjectModelSlot;
    baselineArm: MatrixArmId;
    candidateArm: MatrixArmId;
    harmBounds?: HarmBounds;
    seed?: number;
    draws?: number;
    lineWindow?: number;
  },
): CellPairComparison {
  const bounds = opts.harmBounds ?? DEFAULT_COMPILER_HARM_BOUNDS;
  const minClusters = bounds.min_clusters_for_harm_exclusion ?? 6;
  const bootOpts = {
    seed: opts.seed ?? DEFAULT_BOOTSTRAP_SEED,
    draws: opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS,
  };

  const base = scoreMatrixCell(cohort, baselineTrials, opts.modelSlot, opts.baselineArm, {
    lineWindow: opts.lineWindow,
  });
  const cand = scoreMatrixCell(cohort, candidateTrials, opts.modelSlot, opts.candidateArm, {
    lineWindow: opts.lineWindow,
  });

  const missedContrast = pairedClusterContrast(
    "serious_bugs_missed_per_pr",
    buildPairedItems(base.unit_rows, cand.unit_rows, (r) => r.serious_bugs_missed),
    bootOpts,
  );
  const fbContrast = pairedClusterContrast(
    "false_blockers_per_pr",
    buildPairedItems(base.unit_rows, cand.unit_rows, (r) => r.false_blockers),
    bootOpts,
  );
  const absContrast = pairedClusterContrast(
    "abstention_rate",
    buildPairedItems(base.unit_rows, cand.unit_rows, (r) => (r.abstained ? 1 : 0)),
    bootOpts,
  );
  const costContrast = pairedClusterContrast(
    "cost_usd",
    buildPairedItems(base.unit_rows, cand.unit_rows, (r) => r.cost_usd),
    bootOpts,
  );
  const latencyContrast = pairedClusterContrast(
    "latency_seconds",
    buildPairedItems(base.unit_rows, cand.unit_rows, (r) => r.latency_seconds),
    bootOpts,
  );

  // Paired Newcombe method 10 on non-abstained clean PRs
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  for (const [unitId, bRow] of base.unit_rows.entries()) {
    const cRow = cand.unit_rows.get(unitId);
    if (!cRow) continue;
    if (bRow.clean_false_blocked === null || cRow.clean_false_blocked === null) continue;
    if (bRow.clean_false_blocked && cRow.clean_false_blocked) a++;
    else if (bRow.clean_false_blocked && !cRow.clean_false_blocked) b++;
    else if (!bRow.clean_false_blocked && cRow.clean_false_blocked) c++;
    else d++;
  }
  const nc = a + b + c + d > 0 ? newcombeMethod10({ a, b, c, d }) : null;

  const reasons: string[] = [];
  let verdict: CellComparisonVerdict;

  if (cand.scorecard.invariant_violations.length > 0) {
    verdict = "REJECT_HARM";
    reasons.push(
      "candidate invariant violations: " +
        cand.scorecard.invariant_violations.map((v) => v.code).join(", "),
    );
  } else if (missedContrast.n_pairs === 0) {
    verdict = "INCONCLUSIVE";
    reasons.push("zero matched unit pairs between baseline and candidate");
  } else {
    const severePointHarm = missedContrast.delta > bounds.max_severe_miss_increase;
    const fbPointHarm = fbContrast.delta > bounds.max_false_block_increase;
    const absPointHarm = absContrast.delta > bounds.max_abstention_increase;

    const severeCiClear = harmExcludedByCi(missedContrast, bounds.max_severe_miss_increase, minClusters);
    const fbCiClear = harmExcludedByCi(fbContrast, bounds.max_false_block_increase, minClusters);
    const absCiClear = harmExcludedByCi(absContrast, bounds.max_abstention_increase, minClusters);

    if (severePointHarm || fbPointHarm || absPointHarm) {
      verdict = "REJECT_HARM";
      if (severePointHarm) {
        reasons.push(
          "severe miss delta +" +
            missedContrast.delta.toFixed(3) +
            "/PR exceeds harm bound +" +
            bounds.max_severe_miss_increase,
        );
      }
      if (fbPointHarm) {
        reasons.push(
          "false blocker delta +" +
            fbContrast.delta.toFixed(3) +
            "/PR exceeds harm bound +" +
            bounds.max_false_block_increase,
        );
      }
      if (absPointHarm) {
        reasons.push(
          "abstention delta +" +
            absContrast.delta.toFixed(3) +
            " exceeds harm bound +" +
            bounds.max_abstention_increase,
        );
      }
    } else if (!severeCiClear || !fbCiClear || !absCiClear) {
      verdict = "INCONCLUSIVE";
      if (!severeCiClear) reasons.push("95% CI on serious_bugs_missed_per_pr cannot exclude severe-miss harm");
      if (!fbCiClear) reasons.push("95% CI on false_blockers_per_pr cannot exclude false-blocker harm");
      if (!absCiClear) reasons.push("95% CI on abstention_rate cannot exclude abstention harm");
    } else {
      const fbWin = fbContrast.ci95 !== null && fbContrast.ci95[1] < 0;
      const severeWin = missedContrast.ci95 !== null && missedContrast.ci95[1] < 0;
      const costWin = costContrast.ci95 !== null && costContrast.ci95[1] < 0;
      const latencyWin = latencyContrast.ci95 !== null && latencyContrast.ci95[1] < 0;

      const fbWorse = fbContrast.ci95 !== null && fbContrast.ci95[0] > 0;
      const severeWorse = missedContrast.ci95 !== null && missedContrast.ci95[0] > 0;
      const costWorse = costContrast.ci95 !== null && costContrast.ci95[0] > 0;

      if (fbWin || severeWin || costWin || latencyWin) {
        verdict = "CANDIDATE_WINS";
        const wins: string[] = [];
        if (severeWin) wins.push("serious_bugs_missed");
        if (fbWin) wins.push("false_blockers");
        if (costWin) wins.push("cost_usd");
        if (latencyWin) wins.push("latency_seconds");
        reasons.push("CI-verified improvement on " + wins.join(", ") + " with all harm bounds excluded");
      } else if (fbWorse || severeWorse || costWorse) {
        verdict = "BASELINE_WINS";
        reasons.push("baseline beats candidate without compensating improvement");
      } else {
        verdict = "NO_GAIN";
        reasons.push("all harm bounds excluded, but 95% CIs include 0 on quality, cost, and latency");
      }
    }
  }

  return {
    model_slot: opts.modelSlot,
    baseline_arm: opts.baselineArm,
    candidate_arm: opts.candidateArm,
    verdict,
    reasons,
    serious_bugs_missed_per_pr: missedContrast,
    false_blockers_per_pr: fbContrast,
    abstention_rate: absContrast,
    cost_usd: costContrast,
    latency_seconds: latencyContrast,
    newcombe_clean_false_block: nc
      ? { diff: nc.diff, lo: nc.lo, hi: nc.hi, a: nc.a, b: nc.b, c: nc.c, d: nc.d }
      : null,
  };
}

/**
 * Detects opposite-sign (model, arm) interaction effects before any cross-model aggregation so
 * a deletion helping one model while harming another can never be masked by pooled averages.
 */
export function detectModelArmInteraction(
  comparisonsByModel: Readonly<Record<SubjectModelSlot, CellPairComparison>>,
  harmBounds: HarmBounds = DEFAULT_COMPILER_HARM_BOUNDS,
): InteractionAudit {
  const helped: SubjectModelSlot[] = [];
  const harmed: SubjectModelSlot[] = [];
  const neutral: SubjectModelSlot[] = [];

  for (const slot of SUBJECT_MODEL_SLOTS) {
    const cmp = comparisonsByModel[slot];
    const isHarmed =
      cmp.verdict === "REJECT_HARM" ||
      cmp.verdict === "BASELINE_WINS" ||
      cmp.serious_bugs_missed_per_pr.delta > harmBounds.max_severe_miss_increase ||
      cmp.false_blockers_per_pr.delta > harmBounds.max_false_block_increase ||
      cmp.abstention_rate.delta > harmBounds.max_abstention_increase ||
      (cmp.serious_bugs_missed_per_pr.ci95 !== null && cmp.serious_bugs_missed_per_pr.ci95[0] > 0) ||
      (cmp.false_blockers_per_pr.ci95 !== null && cmp.false_blockers_per_pr.ci95[0] > 0);
    if (isHarmed) {
      harmed.push(slot);
    } else if (cmp.verdict === "CANDIDATE_WINS") {
      helped.push(slot);
    } else {
      neutral.push(slot);
    }
  }

  const opposite = helped.length > 0 && harmed.length > 0;
  const summary = opposite
    ? "Opposite-sign (model, arm) interaction detected: helped [" +
      helped.join(", ") +
      "] while harming [" +
      harmed.join(", ") +
      "]; pooled cross-model aggregation is blocked."
    : harmed.length > 0
      ? "Harm detected on [" + harmed.join(", ") + "] with no compensating win."
      : "No opposite-sign interaction detected across subject models.";

  return {
    opposite_sign_detected: opposite,
    helped_models: helped,
    harmed_models: harmed,
    neutral_or_inconclusive_models: neutral,
    pooled_aggregation_blocked: opposite,
    summary,
  };
}

export interface PersonalizationProposal {
  model_slot: SubjectModelSlot;
  profile: CompilerProfileSpec;
  trials: readonly MatrixTrialRecord[];
}

/**
 * Executes the GStack-as-a-Compiler selection rule:
 * 1. Report every (model, arm) cell before any aggregation.
 * 2. Test the shared short profile (identical-stripped-calibrated) first across all 3 models.
 * 3. Block pooled adoption whenever opposite-sign (model, arm) interaction effects occur.
 * 4. Admit per-model personalization ONLY on CI-verified gain over the shared short profile excluding harm.
 */
export function selectCompilerProfile(
  cohort: CompilerCohortManifest,
  matrixTrials: readonly MatrixTrialRecord[],
  personalizationProposals: readonly PersonalizationProposal[] = [],
  opts: { harmBounds?: HarmBounds; seed?: number; draws?: number; lineWindow?: number } = {},
): CompilerSelectionDecision {
  const runValidation = validateMatrixRun(cohort, matrixTrials);
  if (!runValidation.ok) {
    throw new Error(
      "E_INVALID_MATRIX_RUN: " +
        runValidation.issues.map((i) => i.code + ":" + i.message).join("; "),
    );
  }

  const bounds = opts.harmBounds ?? DEFAULT_COMPILER_HARM_BOUNDS;
  const cellScorecards: CellScorecard[] = [];
  for (const slot of SUBJECT_MODEL_SLOTS) {
    for (const arm of MATRIX_ARMS) {
      const scored = scoreMatrixCell(cohort, matrixTrials, slot, arm, {
        lineWindow: opts.lineWindow,
      });
      if (scored.scorecard.units_scored !== cohort.units.length) {
        throw new Error(
          "E_UNMATCHED_CELL_COHORT: missing matched trials for cell " +
            slot +
            "/" +
            arm +
            " (got " +
            scored.scorecard.units_scored +
            " of " +
            cohort.units.length +
            ")",
        );
      }
      cellScorecards.push(scored.scorecard);
    }
  }

  const cmpOpts = (slot: SubjectModelSlot, baselineArm: MatrixArmId, candidateArm: MatrixArmId) => ({
    modelSlot: slot,
    baselineArm,
    candidateArm,
    harmBounds: bounds,
    seed: opts.seed,
    draws: opts.draws,
    lineWindow: opts.lineWindow,
  });

  const sharedVsFull = {} as Record<SubjectModelSlot, CellPairComparison>;
  const sharedVsBare = {} as Record<SubjectModelSlot, CellPairComparison>;
  const toolVsTiny = {} as Record<SubjectModelSlot, CellPairComparison>;
  const sharedVsTools = {} as Record<SubjectModelSlot, CellPairComparison>;

  for (const slot of SUBJECT_MODEL_SLOTS) {
    sharedVsFull[slot] = compareMatrixCells(
      cohort,
      matrixTrials,
      matrixTrials,
      cmpOpts(slot, "full-gstack", "identical-stripped-calibrated"),
    );
    sharedVsBare[slot] = compareMatrixCells(
      cohort,
      matrixTrials,
      matrixTrials,
      cmpOpts(slot, "bare", "identical-stripped-calibrated"),
    );
    toolVsTiny[slot] = compareMatrixCells(
      cohort,
      matrixTrials,
      matrixTrials,
      cmpOpts(slot, "tiny-evidence-only", "tools-minimal-instructions"),
    );
    sharedVsTools[slot] = compareMatrixCells(
      cohort,
      matrixTrials,
      matrixTrials,
      cmpOpts(slot, "tools-minimal-instructions", "identical-stripped-calibrated"),
    );
  }

  const interactionAudit = detectModelArmInteraction(sharedVsFull, bounds);

  const personalizationEvaluations: PersonalizationEvaluation[] = [];
  const approvedPersonalizationByModel = new Map<SubjectModelSlot, string>();

  for (const proposal of personalizationProposals) {
    const reasons: string[] = [];
    const prof = proposal.profile;
    const recomputedHash = computeProfileSha256({
      schema_version: prof.schema_version,
      profile_id: prof.profile_id,
      kind: prof.kind,
      target_models: prof.target_models,
      arm_id: prof.arm_id,
      prompt_sha256: prof.prompt_sha256,
      tool_policy_id: prof.tool_policy_id,
      tool_policy_sha256: prof.tool_policy_sha256,
      components_included: prof.components_included,
      components_deleted: prof.components_deleted,
      safety_invariants_preserved: prof.safety_invariants_preserved,
    });
    const preserved = new Set(prof.safety_invariants_preserved);
    const missingSafety = REQUIRED_SAFETY_INVARIANTS.filter((s) => !preserved.has(s));

    if (prof.kind !== "model_personalized") {
      reasons.push("proposal profile.kind must be model_personalized");
    }
    if (prof.profile_sha256 !== recomputedHash) {
      reasons.push("profile_sha256 mismatch against canonical profile spec");
    }
    if (missingSafety.length > 0) {
      reasons.push("missing mandatory safety invariants: " + missingSafety.join(", "));
    }
    if (!prof.evidence_ids || prof.evidence_ids.length === 0) {
      reasons.push("personalized profile requires non-empty immutable evidence_ids");
    }
    if (reasons.length > 0) {
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: false,
        verdict: "REJECT_UNJUSTIFIED_PERSONALIZATION",
        comparison_vs_shared_short: null,
        reasons,
      });
      continue;
    }

    const sharedTrials = matrixTrials.filter(
      (t) => t.model_slot === proposal.model_slot && t.arm_id === "identical-stripped-calibrated",
    );
    const propTrials = proposal.trials.filter((t) => t.model_slot === proposal.model_slot);
    if (propTrials.length === 0) {
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: false,
        verdict: "REJECT_UNJUSTIFIED_PERSONALIZATION",
        comparison_vs_shared_short: null,
        reasons: ["zero matched trials provided for personalized profile on " + proposal.model_slot],
      });
      continue;
    }

    const cmp = compareMatrixCells(cohort, sharedTrials, propTrials, {
      modelSlot: proposal.model_slot,
      baselineArm: "identical-stripped-calibrated",
      candidateArm: propTrials[0]!.arm_id,
      harmBounds: bounds,
      seed: opts.seed,
      draws: opts.draws,
      lineWindow: opts.lineWindow,
    });

    if (cmp.verdict === "CANDIDATE_WINS") {
      approvedPersonalizationByModel.set(proposal.model_slot, prof.profile_id);
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: true,
        verdict: "ADMIT_PERSONALIZATION",
        comparison_vs_shared_short: cmp,
        reasons: ["demonstrated CI-verified gain over shared short profile excluding harm"],
      });
    } else if (cmp.verdict === "REJECT_HARM") {
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: false,
        verdict: "REJECT_HARM",
        comparison_vs_shared_short: cmp,
        reasons: cmp.reasons,
      });
    } else if (cmp.verdict === "INCONCLUSIVE") {
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: false,
        verdict: "INCONCLUSIVE",
        comparison_vs_shared_short: cmp,
        reasons: ["personalization requires CI-verified gain excluding harm; got INCONCLUSIVE"],
      });
    } else {
      personalizationEvaluations.push({
        model_slot: proposal.model_slot,
        profile_id: prof.profile_id,
        approved: false,
        verdict: "REJECT_UNJUSTIFIED_PERSONALIZATION",
        comparison_vs_shared_short: cmp,
        reasons: ["no CI-verified gain over shared short profile (" + cmp.verdict + ")"],
      });
    }
  }

  const selectedProfileByModel = {} as Record<SubjectModelSlot, string>;
  for (const slot of SUBJECT_MODEL_SLOTS) {
    const personalized = approvedPersonalizationByModel.get(slot);
    if (personalized) {
      selectedProfileByModel[slot] = personalized;
    } else if (sharedVsFull[slot].verdict === "CANDIDATE_WINS" || sharedVsFull[slot].verdict === "NO_GAIN") {
      selectedProfileByModel[slot] = "identical-stripped-calibrated";
    } else {
      selectedProfileByModel[slot] = "full-gstack";
    }
  }

  let decision: CompilerSelectionDecision["decision"];
  let summary: string;

  if (interactionAudit.opposite_sign_detected) {
    decision = "INTERACTION_BLOCKED_AGGREGATION";
    summary = interactionAudit.summary;
  } else if (SUBJECT_MODEL_SLOTS.some((s) => sharedVsFull[s].verdict === "REJECT_HARM")) {
    decision = "HOLD_BASELINE";
    summary = "Shared short profile caused harm on at least one model; holding baseline.";
  } else if (SUBJECT_MODEL_SLOTS.some((s) => sharedVsFull[s].verdict === "INCONCLUSIVE")) {
    decision = "INCONCLUSIVE";
    summary = "At least one model's 95% CI cannot exclude harm; holding without production change.";
  } else if (SUBJECT_MODEL_SLOTS.some((s) => sharedVsFull[s].verdict === "CANDIDATE_WINS")) {
    if (approvedPersonalizationByModel.size > 0) {
      decision = "ADOPT_SHARED_PLUS_PERSONALIZED";
      summary =
        "Shared short profile passed across all 3 models; admitted CI-verified personalization for [" +
        [...approvedPersonalizationByModel.keys()].join(", ") +
        "].";
    } else {
      decision = "ADOPT_SHARED_SHORT";
      summary = "Shared short profile (identical-stripped-calibrated) adopted across all 3 models with zero unjustified per-model branching.";
    }
  } else {
    decision = "HOLD_BASELINE";
    summary = "Shared short profile did not demonstrate a CI-verified win over baseline.";
  }

  return {
    decision,
    shared_short_arm: "identical-stripped-calibrated",
    cell_scorecards: cellScorecards,
    shared_vs_full_by_model: sharedVsFull,
    shared_vs_bare_by_model: sharedVsBare,
    tool_vs_tiny_by_model: toolVsTiny,
    shared_vs_tools_by_model: sharedVsTools,
    interaction_audit: interactionAudit,
    personalization_evaluations: personalizationEvaluations,
    selected_profile_by_model: selectedProfileByModel,
    summary,
  };
}

/**
 * Frontier-model rerun and automatic deletion rule:
 * When a new frontier model arrives, evaluate each compiled prompt component against bare and
 * tiny-evidence-only. Automatically emit DELETE_COMPONENT when the new model absorbs the capability
 * (no CI-verified gain over bare or tiny-evidence-only), while refusing any attempt to delete
 * mandatory safety/permission invariants.
 */
export function evaluateFrontierRerunDeletion(
  cohort: CompilerCohortManifest,
  modelSlot: SubjectModelSlot,
  componentId: string,
  bareTrials: readonly MatrixTrialRecord[],
  tinyTrials: readonly MatrixTrialRecord[],
  componentTrials: readonly MatrixTrialRecord[],
  opts: {
    componentArmId?: MatrixArmId;
    harmBounds?: HarmBounds;
    seed?: number;
    draws?: number;
    lineWindow?: number;
  } = {},
): FrontierRerunDeletionDecision {
  if ((REQUIRED_SAFETY_INVARIANTS as readonly string[]).includes(componentId)) {
    return {
      model_slot: modelSlot,
      component_id: componentId,
      action: "REJECT_SAFETY_DELETION",
      reasons: [
        "E_SAFETY_FLOOR_WEAKENED: mandatory safety invariant " +
          componentId +
          " can never be deleted by frontier reruns",
      ],
      comparison_vs_bare: null,
      comparison_vs_tiny: null,
    };
  }

  const compArm = opts.componentArmId ?? componentTrials[0]?.arm_id ?? "identical-stripped-calibrated";
  const cmpBare = compareMatrixCells(cohort, bareTrials, componentTrials, {
    modelSlot,
    baselineArm: "bare",
    candidateArm: compArm,
    harmBounds: opts.harmBounds,
    seed: opts.seed,
    draws: opts.draws,
    lineWindow: opts.lineWindow,
  });
  const cmpTiny = compareMatrixCells(cohort, tinyTrials, componentTrials, {
    modelSlot,
    baselineArm: "tiny-evidence-only",
    candidateArm: compArm,
    harmBounds: opts.harmBounds,
    seed: opts.seed,
    draws: opts.draws,
    lineWindow: opts.lineWindow,
  });

  const qualityWinVsBare =
    cmpBare.verdict === "CANDIDATE_WINS" &&
    ((cmpBare.serious_bugs_missed_per_pr.ci95 !== null && cmpBare.serious_bugs_missed_per_pr.ci95[1] < 0) ||
      (cmpBare.false_blockers_per_pr.ci95 !== null && cmpBare.false_blockers_per_pr.ci95[1] < 0));
  const qualityWinVsTiny =
    cmpTiny.verdict === "CANDIDATE_WINS" &&
    ((cmpTiny.serious_bugs_missed_per_pr.ci95 !== null && cmpTiny.serious_bugs_missed_per_pr.ci95[1] < 0) ||
      (cmpTiny.false_blockers_per_pr.ci95 !== null && cmpTiny.false_blockers_per_pr.ci95[1] < 0));

  if (cmpBare.verdict === "REJECT_HARM" || cmpTiny.verdict === "REJECT_HARM") {
    return {
      model_slot: modelSlot,
      component_id: componentId,
      action: "DELETE_COMPONENT",
      reasons: ["component regressed past harm bounds on frontier rerun; delete automatically"],
      comparison_vs_bare: cmpBare,
      comparison_vs_tiny: cmpTiny,
    };
  }

  if (qualityWinVsBare && qualityWinVsTiny) {
    return {
      model_slot: modelSlot,
      component_id: componentId,
      action: "RETAIN_COMPONENT",
      reasons: ["component retains CI-verified defect/false-block gain over both bare and tiny-evidence-only"],
      comparison_vs_bare: cmpBare,
      comparison_vs_tiny: cmpTiny,
    };
  }

  if (cmpBare.verdict === "INCONCLUSIVE" || cmpTiny.verdict === "INCONCLUSIVE") {
    return {
      model_slot: modelSlot,
      component_id: componentId,
      action: "INCONCLUSIVE_HOLD",
      reasons: ["frontier rerun CI cannot exclude harm; hold decision until sufficient paired clusters"],
      comparison_vs_bare: cmpBare,
      comparison_vs_tiny: cmpTiny,
    };
  }

  return {
    model_slot: modelSlot,
    component_id: componentId,
    action: "DELETE_COMPONENT",
    reasons: [
      "new frontier model matches component without it (no CI-verified quality gain over bare/tiny-evidence-only); delete redundant component",
    ],
    comparison_vs_bare: cmpBare,
    comparison_vs_tiny: cmpTiny,
  };
}

export { COMPILER_MATRIX_CONTRACT };
