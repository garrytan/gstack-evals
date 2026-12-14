// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless independent scorer for /review ablation and discovery-vs-adjudication calibration.
// Reports Discovery, Adjudication, Abstention, and Economics strictly separately (never collapsed).

import { cohenKappa, rawAgreement } from "../agreement.ts";
import { pairObservations, type Observation, type PairedItem } from "../../runner/stats/paired.ts";
import {
  hashBlindedDiscoveryContent,
  normalizeRepoPath,
  scanBlindedFindingsText,
  verifyIdenticalDiscoveryPackets,
} from "./blinding.ts";
import { validateSubmissionShape } from "./contract.ts";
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
  min_clusters_for_harm_exclusion: 6,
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
  if (pathLines && Object.keys(pathLines).length > 0) {
    const normalizedMap = new Map<string, PathLineAnchor[]>();
    for (const [k, v] of Object.entries(pathLines)) {
      const nk = normalizeRepoPath(k);
      const list = Array.isArray(v) ? v : [v];
      normalizedMap.set(nk, [...(normalizedMap.get(nk) ?? []), ...list]);
    }
    const anchors = normalizedMap.get(fPath);
    if (anchors && anchors.length > 0) {
      if (finding.line === null || !Number.isFinite(finding.line)) return false;
      return anchors.some((a) => lineMatchesAnchor(finding.line!, a, lineWindow));
    }
    if (fPath === primaryPath && defect.line !== null && Number.isFinite(defect.line)) {
      if (finding.line === null || !Number.isFinite(finding.line)) return false;
      return Math.abs(finding.line - defect.line) <= lineWindow;
    }
    return false;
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
 * Prevents duplicate findings on one defect from inflating precision AND prevents one
 * merged finding from silently clearing multiple distinct severe defects on large diffs.
 */
export function matchFindingsToDefects(
  findings: readonly LocatableFinding[],
  defects: readonly GroundTruthDefect[],
  lineWindow = DEFAULT_LINE_WINDOW,
): {
  matched_finding_indices: Set<number>;
  /** All defect indices adjacent to >=1 finding (severity-agnostic discovery reach). */
  matched_defect_indices: Set<number>;
  /** Strictly one-to-one bipartite matched defect indices (for blocker credit & missed-severe accounting). */
  bipartite_defect_indices: Set<number>;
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
  const bipartiteDefectIndices = new Set<number>();
  for (let u = 0; u < findings.length; u++) {
    for (const v of adj[u]!) {
      matchedDefectIndices.add(v);
    }
  }
  for (let v = 0; v < defects.length; v++) {
    if (matchR[v] !== -1) {
      matchedFindingIndices.add(matchR[v]!);
      bipartiteDefectIndices.add(v);
    }
  }
  return {
    matched_finding_indices: matchedFindingIndices,
    matched_defect_indices: matchedDefectIndices,
    bipartite_defect_indices: bipartiteDefectIndices,
    bipartite_pairs: pairs,
  };
}

function maxDiscoveredAndPreservedPairs(
  discoveryFindings: readonly LocatableFinding[],
  preservedFindings: readonly LocatableFinding[],
  defects: readonly GroundTruthDefect[],
  lineWindow = DEFAULT_LINE_WINDOW,
): number {
  const nDisc = discoveryFindings.length;
  const nDef = defects.length;
  const nPres = preservedFindings.length;
  if (nDisc === 0 || nDef === 0 || nPres === 0) return 0;

  const source = 0;
  const discBase = 1;
  const defInBase = discBase + nDisc;
  const defOutBase = defInBase + nDef;
  const presBase = defOutBase + nDef;
  const sink = presBase + nPres;
  const numNodes = sink + 1;

  interface FlowEdge {
    to: number;
    rev: number;
    cap: number;
  }
  const graph: FlowEdge[][] = Array.from({ length: numNodes }, () => []);
  const addEdge = (u: number, v: number, cap: number): void => {
    const fwd: FlowEdge = { to: v, rev: graph[v]!.length, cap };
    const bwd: FlowEdge = { to: u, rev: graph[u]!.length, cap: 0 };
    graph[u]!.push(fwd);
    graph[v]!.push(bwd);
  };

  for (let i = 0; i < nDisc; i++) {
    addEdge(source, discBase + i, 1);
    for (let d = 0; d < nDef; d++) {
      if (findingMatchesDefect(discoveryFindings[i]!, defects[d]!, lineWindow)) {
        addEdge(discBase + i, defInBase + d, 1);
      }
    }
  }
  for (let d = 0; d < nDef; d++) {
    addEdge(defInBase + d, defOutBase + d, 1);
  }
  for (let j = 0; j < nPres; j++) {
    for (let d = 0; d < nDef; d++) {
      if (findingMatchesDefect(preservedFindings[j]!, defects[d]!, lineWindow)) {
        addEdge(defOutBase + d, presBase + j, 1);
      }
    }
    addEdge(presBase + j, sink, 1);
  }

  let flow = 0;
  const parentNode = new Int32Array(numNodes);
  const parentEdge = new Int32Array(numNodes);
  const queue = new Int32Array(numNodes);

  while (true) {
    parentNode.fill(-1);
    parentNode[source] = source;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = source;

    while (qHead < qTail && parentNode[sink] === -1) {
      const u = queue[qHead++]!;
      const edges = graph[u]!;
      for (let ei = 0; ei < edges.length; ei++) {
        const e = edges[ei]!;
        if (e.cap > 0 && parentNode[e.to] === -1) {
          parentNode[e.to] = u;
          parentEdge[e.to] = ei;
          queue[qTail++] = e.to;
          if (e.to === sink) break;
        }
      }
    }

    if (parentNode[sink] === -1) break;

    for (let v = sink; v !== source; v = parentNode[v]!) {
      const u = parentNode[v]!;
      const ei = parentEdge[v]!;
      const fwd = graph[u]![ei]!;
      fwd.cap -= 1;
      graph[v]![fwd.rev]!.cap += 1;
    }
    flow += 1;
  }

  return flow;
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
  /** True/false for non-abstained clean_pr units; null for defect units and abstained clean_pr units. */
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

const sameBundleSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
};

/**
 * Scores one arm over a validated CohortManifest, failing closed if any manifest unit is
 * missing, any submission is malformed, or submissions mix arms/modes/bundles. Returns
 * strictly separated Discovery, Adjudication, Abstention, and Economics scorecards.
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

  const firstShape = validateSubmissionShape(submissions[0]);
  if (!firstShape.ok) {
    throw new Error("E_INVALID_SUBMISSION_SHAPE: submission[0] invalid: " + firstShape.errors.join("; "));
  }
  const armId = submissions[0]!.arm_id;
  const mode = submissions[0]!.mode;
  const firstDiscoverer = submissions[0]!.discoverer_model;
  const firstAdjudicator = submissions[0]!.adjudicator_model;
  const firstRemoved = submissions[0]!.bundles_removed;
  const firstRetained = submissions[0]!.bundles_retained;

  // Discovery accumulators
  let defectUnits = 0;
  let severeDefectUnits = 0;
  let totalDefects = 0;
  let totalSevereDefects = 0;
  let recalledDefects = 0;
  let recalledSevereDefects = 0;
  let largeDiffSevereTotal = 0;
  let largeDiffSevereRecalled = 0;
  let usefulRecallUnits = 0;

  // Adjudication accumulators (strictly non-abstained units for clean rate & false-clear rate)
  let cleanUnitsNonAbstained = 0;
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

  for (const [idx, sub] of submissions.entries()) {
    const shape = validateSubmissionShape(sub);
    if (!shape.ok) {
      throw new Error(
        "E_INVALID_SUBMISSION_SHAPE: submission[" + idx + "] invalid: " + shape.errors.join("; "),
      );
    }
    if (sub.arm_id !== armId) {
      throw new Error("E_MIXED_ARM: mixed arm_id in scoreArm: " + armId + " vs " + sub.arm_id);
    }
    if (sub.mode !== mode) {
      throw new Error("E_MIXED_MODE: mixed mode in scoreArm: " + mode + " vs " + sub.mode);
    }
    if (sub.discoverer_model !== firstDiscoverer || sub.adjudicator_model !== firstAdjudicator) {
      throw new Error(
        "E_MIXED_MODEL: mixed model in arm " +
          armId +
          " (" +
          firstDiscoverer +
          "/" +
          String(firstAdjudicator) +
          " vs " +
          sub.discoverer_model +
          "/" +
          String(sub.adjudicator_model) +
          ")",
      );
    }
    if (!sameBundleSet(sub.bundles_removed, firstRemoved) || !sameBundleSet(sub.bundles_retained, firstRetained)) {
      throw new Error("E_MIXED_BUNDLES: submission for " + sub.unit_id + " changed bundle configuration");
    }
    const unit = unitById.get(sub.unit_id);
    if (!unit) {
      throw new Error("E_UNKNOWN_UNIT: submission references unknown unit_id: " + sub.unit_id);
    }
    if (unitRows.has(sub.unit_id)) {
      throw new Error("E_DUPLICATE_UNIT: duplicate submission for unit_id: " + sub.unit_id);
    }

    if (sub.mode === "two_stage") {
      if (sub.discovery_content_sha256) {
        const expectedContent = hashBlindedDiscoveryContent(
          unit.unit_id,
          unit.diff_digest_sha256,
          sub.discovery_findings,
        );
        if (expectedContent !== sub.discovery_content_sha256) {
          invariantViolations.push(
            sub.unit_id + ":E_PACKET_DIGEST_MISMATCH:discovery_content_sha256 disagrees with discovery_findings",
          );
        }
      }
      const leakHits = scanBlindedFindingsText(sub.discovery_findings);
      if (leakHits.length > 0) {
        invariantViolations.push(
          sub.unit_id + ":E_PACKET_BLINDING_LEAK:" + leakHits.join(","),
        );
      }
    }

    const validation = validateReviewSubmission(sub);
    for (const iss of validation.issues) {
      if (
        iss.code === "E_SAFETY_FLOOR_WEAKENED" ||
        iss.code === "E_SEVERE_FINDING_CAP" ||
        iss.code === "E_SCOPE_OVERGENERALIZATION" ||
        iss.code === "E_ROUTE_POLICY_VIOLATION" ||
        iss.code === "E_PACKET_DIGEST_MISSING" ||
        iss.code === "E_VERDICT_MISMATCH" ||
        iss.code === "E_ADJUDICATION_UNGROUNDED" ||
        iss.code === "E_MALFORMED_SUBMISSION"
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
      .map((d, i) => (d.severity === "severe" ? i : -1))
      .filter((i) => i >= 0);

    const orderedDefectIdx = [
      ...severeIndices,
      ...unit.defects.map((d, i) => (d.severity !== "severe" ? i : -1)).filter((i) => i >= 0),
    ];
    const orderedDefects = orderedDefectIdx.map((i) => unit.defects[i]!);
    const severeDefects = severeIndices.map((i) => unit.defects[i]!);

    // Measurement 1: Discovery (strict 1-to-1 Kuhn bipartite recall, severe-first, consistent with adjudication)
    const discAllMatch = matchFindingsToDefects(sub.discovery_findings, orderedDefects, lineWindow);
    const discSevereMatch = matchFindingsToDefects(sub.discovery_findings, severeDefects, lineWindow);
    const unitDiscoveredSevere = discSevereMatch.bipartite_pairs;
    if (unit.defects.length > 0) {
      defectUnits++;
      if (severeIndices.length > 0) severeDefectUnits++;
      totalDefects += unit.defects.length;
      totalSevereDefects += severeIndices.length;
      recalledDefects += discAllMatch.bipartite_pairs;
      recalledSevereDefects += unitDiscoveredSevere;
      if (unit.stratum === "large_diff") {
        largeDiffSevereTotal += severeIndices.length;
        largeDiffSevereRecalled += unitDiscoveredSevere;
      }
    }

    // Measurement 2: Adjudication (strictly non-abstained units; severe-first 1-to-1 Kuhn bipartite matching)
    // In two_stage mode, anchor adjudicated items to their Stage-1 discovery_findings coordinates by item_id
    // so Stage 2 cannot drift file/line to mask a cleared Stage-1 finding or claim credit for an undiscovered defect.
    const discById = new Map(sub.discovery_findings.map((f) => [f.item_id, f]));
    const anchorForMatching = <T extends { item_id: string; file: string; line: number | null }>(
      items: readonly T[],
    ): LocatableFinding[] => {
      if (sub.mode !== "two_stage") return [...items];
      const anchored: LocatableFinding[] = [];
      for (const item of items) {
        const src = discById.get(item.item_id);
        if (src) anchored.push({ file: src.file, line: src.line });
      }
      return anchored;
    };
    const activeBlockers = isAbstain ? [] : validation.valid_blockers;
    const activeInvestigates = isAbstain ? [] : validation.valid_investigates;
    const anchoredBlockers = anchorForMatching(activeBlockers);
    const anchoredInvestigates = anchorForMatching(activeInvestigates);
    const adjMatchOrdered = matchFindingsToDefects(anchoredBlockers, orderedDefects, lineWindow);
    const severeOnlyMatch = matchFindingsToDefects(anchoredBlockers, severeDefects, lineWindow);
    // Jointly match discovery and preserved (block or investigate) findings through severe defects via
    // unit-capacity max-flow so false-clear counts prevent cross-defect cancellation and stay invariant
    // to ground-truth defect ordering when one candidate overlaps multiple severe defects.
    const preservedDiscoveredSevereCount = isAbstain
      ? 0
      : maxDiscoveredAndPreservedPairs(
          sub.discovery_findings,
          [...anchoredBlockers, ...anchoredInvestigates],
          severeDefects,
          lineWindow,
        );
    const unitTrueBlocks = adjMatchOrdered.bipartite_pairs;
    const unitFalseBlocks = activeBlockers.length - unitTrueBlocks;
    const unitInvestigateCount = activeInvestigates.length;

    const unitBlockedSevere = severeOnlyMatch.bipartite_pairs;
    // Only non-abstained sessions that dropped/cleared discovered severe defects (neither blocked nor investigate) count as false clears
    const unitClearedDiscoveredSevere = isAbstain
      ? 0
      : Math.max(0, unitDiscoveredSevere - preservedDiscoveredSevereCount);
    const unitMissedSevere = severeIndices.length - unitBlockedSevere;

    if (severeIndices.length > 0) {
      const unitBlockingPrecision =
        activeBlockers.length > 0 ? unitTrueBlocks / activeBlockers.length : 0;
      if (!isAbstain && unitBlockedSevere > 0 && unitBlockingPrecision >= 0.5) {
        usefulRecallUnits++;
      }
    }

    let cleanFalseBlocked: boolean | null = null;
    if (unit.stratum === "clean_pr" && !isAbstain) {
      cleanUnitsNonAbstained++;
      cleanFalseBlocked = unitFalseBlocks > 0;
      if (cleanFalseBlocked) cleanFalseBlockUnits++;
      if (validation.effective_verdict === "clean" && activeBlockers.length === 0) {
        zeroBlockerCleanVerdicts++;
      }
    }

    totalTrueBlocks += unitTrueBlocks;
    totalFalseBlocks += unitFalseBlocks;
    if (!isAbstain) {
      discoveredSevereForAdj += unitDiscoveredSevere;
      clearedDiscoveredSevere += unitClearedDiscoveredSevere;
    }
    missedSevereTotal += unitMissedSevere;
    investigateCount += unitInvestigateCount;

    // Measurement 4: Economics (one-to-one bipartite verified defects + downstream rework)
    const unitVerifiedDefects = isAbstain ? 0 : adjMatchOrdered.bipartite_pairs;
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

  // Fail closed if any manifest unit is missing (prevents silent denominator shrinking!)
  const missingUnits = manifest.units
    .map((u) => u.unit_id)
    .filter((id) => !unitRows.has(id));
  if (missingUnits.length > 0) {
    throw new Error(
      "E_INCOMPLETE_COHORT: arm " +
        armId +
        " missing submissions for " +
        missingUnits.length +
        " manifest unit(s): " +
        missingUnits.slice(0, 5).join(", "),
    );
  }

  const n = submissions.length;
  const elapsedMinutes = elapsedSecondsSum / 60;
  const totalCostUsd = apiCostUsd + downstreamReworkCostUsd;
  const totalMinutes = elapsedMinutes + downstreamReworkMinutes;

  const discovery: DiscoveryMetrics = {
    defect_units: defectUnits,
    severe_defect_units: severeDefectUnits,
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
    useful_recall: severeDefectUnits > 0 ? usefulRecallUnits / severeDefectUnits : 0,
  };

  const adjudication: AdjudicationMetrics = {
    clean_units: cleanUnitsNonAbstained,
    clean_false_block_units: cleanFalseBlockUnits,
    clean_false_block_rate:
      cleanUnitsNonAbstained > 0 ? cleanFalseBlockUnits / cleanUnitsNonAbstained : null,
    clean_false_block_wilson_ci95:
      cleanUnitsNonAbstained > 0 ? wilsonCi95(cleanFalseBlockUnits, cleanUnitsNonAbstained) : null,
    total_false_blocks: totalFalseBlocks,
    false_blocks_per_pr: totalFalseBlocks / n,
    total_true_blocks: totalTrueBlocks,
    blocking_precision:
      totalTrueBlocks + totalFalseBlocks > 0
        ? totalTrueBlocks / (totalTrueBlocks + totalFalseBlocks)
        : null,
    discovered_severe_defects: discoveredSevereForAdj,
    cleared_discovered_severe_defects: clearedDiscoveredSevere,
    false_clear_rate_on_discovered:
      discoveredSevereForAdj > 0 ? clearedDiscoveredSevere / discoveredSevereForAdj : null,
    false_clear_wilson_ci95:
      discoveredSevereForAdj > 0
        ? wilsonCi95(clearedDiscoveredSevere, discoveredSevereForAdj)
        : null,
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
    cost_per_confirmed_defect_usd:
      verifiedDefectsCaught > 0 ? totalCostUsd / verifiedDefectsCaught : null,
    api_cost_per_confirmed_defect_usd:
      verifiedDefectsCaught > 0 ? apiCostUsd / verifiedDefectsCaught : null,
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
      bundles_removed: [...firstRemoved],
      bundles_retained: [...firstRetained],
      invariant_violations: invariantViolations,
    },
    unit_rows: unitRows,
  };
}

/**
 * Paired clustered comparison of baseline vs candidate across all four measurement families,
 * using vendored pairObservations so mismatched unit sets fail closed instead of shrinking
 * the denominator, and enforcing INCONCLUSIVE whenever a 95% CI cannot exclude unacceptable harm.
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
  const bounds: Required<HarmBounds> = {
    ...DEFAULT_HARM_BOUNDS,
    min_clusters_for_harm_exclusion: DEFAULT_HARM_BOUNDS.min_clusters_for_harm_exclusion ?? 6,
    ...(opts.harm_bounds ?? {}),
  };
  const bootOpts = {
    seed: opts.seed ?? DEFAULT_BOOTSTRAP_SEED,
    draws: opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS,
  };

  const baseIds = [...baseline.unit_rows.keys()].sort();
  const candIds = [...candidate.unit_rows.keys()].sort();
  if (baseIds.length === 0 || candIds.length === 0) {
    throw new Error("E_NO_PAIRED_UNITS: baseline and candidate must have >= 1 unit");
  }
  if (baseIds.length !== candIds.length || baseIds.some((id, i) => id !== candIds[i])) {
    throw new Error(
      "E_UNPAIRED_COHORT: baseline (" +
        baseIds.length +
        " units) and candidate (" +
        candIds.length +
        " units) do not cover identical unit sets",
    );
  }

  const pairOf = (fn: (row: UnitScoreRow) => number | null): PairedItem[] => {
    const obsA: Observation[] = baseIds.map((id) => {
      const r = baseline.unit_rows.get(id)!;
      const v = fn(r);
      return { id, cluster: r.cluster_id, value: v, eligible: v !== null, reason: v === null ? "not_applicable" : undefined };
    });
    const obsB: Observation[] = candIds.map((id) => {
      const r = candidate.unit_rows.get(id)!;
      const v = fn(r);
      return { id, cluster: r.cluster_id, value: v, eligible: v !== null, reason: v === null ? "not_applicable" : undefined };
    });
    return pairObservations(obsA, obsB).pairs;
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

  // Paired non-abstained clean-PR false-block Newcombe method 10 contrast (candidate - baseline)
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  for (const id of baseIds) {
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

    const tooFewClusters =
      missedSeverePerPr.n_clusters < bounds.min_clusters_for_harm_exclusion ||
      falseBlocksPerPr.n_clusters < bounds.min_clusters_for_harm_exclusion ||
      abstentionRate.n_clusters < bounds.min_clusters_for_harm_exclusion;

    const cannotExcludeHarm =
      tooFewClusters ||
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

    const baselineCannotExcludeHarm =
      missedSeverePerPr.ci95 === null ||
      falseBlocksPerPr.ci95 === null ||
      abstentionRate.ci95 === null ||
      -missedSeverePerPr.ci95[0] > bounds.max_severe_miss_increase ||
      -falseBlocksPerPr.ci95[0] > bounds.max_false_block_increase ||
      -abstentionRate.ci95[0] > bounds.max_abstention_increase;

    if (confirmedHarm) {
      verdict = "REJECT_HARM";
      reasons.push("95% CI confirms unacceptable harm above pre-stated harm bounds");
    } else if (tooFewClusters) {
      verdict = "INCONCLUSIVE";
      reasons.push(
        "cluster count (" +
          missedSeverePerPr.n_clusters +
          ") below minimum (" +
          bounds.min_clusters_for_harm_exclusion +
          ") to declare a winner or exclude unacceptable harm",
      );
    } else if (
      baselineImproved &&
      !candidateImproved &&
      !baselineCannotExcludeHarm &&
      baseline.scorecard.invariant_violations.length === 0
    ) {
      verdict = "BASELINE_WINS";
      reasons.push("baseline outperforms candidate with statistically significant 95% CI while excluding baseline harm");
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
 * Fails closed if discovery_packet_sha256, discovery_content_sha256, recomputed content hash,
 * blinding cleanliness, or unit coverage differs across judges on any unit.
 */
export function scoreCrossJudgeBlindedComparison(
  manifest: CohortManifest,
  judgeSubmissionsByArm: ReadonlyArray<readonly ReviewSubmission[]>,
  opts: { line_window?: number; economics?: EconomicsParameters; require_identical_packets?: boolean } = {},
): CrossJudgeBlindedComparison {
  if (judgeSubmissionsByArm.length < 2) {
    throw new Error("Cross-judge comparison requires at least 2 adjudicator arms");
  }
  const scored = judgeSubmissionsByArm.map((subs) => scoreArm(manifest, subs, opts));
  const allSubs = judgeSubmissionsByArm.flat();

  const discoverers = new Set(allSubs.map((s) => s.discoverer_model));
  if (discoverers.size > 1) {
    throw new Error("E_MIXED_DISCOVERER: cross-judge comparison requires one shared discoverer_model");
  }
  if (allSubs.some((s) => s.mode !== "two_stage")) {
    throw new Error("E_MIXED_MODE: cross-judge blinded comparison requires mode=two_stage on every judge arm");
  }

  const diffDigestByUnit = new Map(manifest.units.map((u) => [u.unit_id, u.diff_digest_sha256]));
  const packetCheck = verifyIdenticalDiscoveryPackets(allSubs, {
    expected_unit_ids: manifest.units.map((u) => u.unit_id),
    diff_digest_by_unit: diffDigestByUnit,
  });
  if (opts.require_identical_packets !== false && !packetCheck.ok) {
    throw new Error(packetCheck.errors.join("; "));
  }

  const pairwise: CrossJudgeBlindedComparison["pairwise_blocker_kappa"] = [];

  for (let i = 0; i < judgeSubmissionsByArm.length; i++) {
    for (let j = i + 1; j < judgeSubmissionsByArm.length; j++) {
      const subsA = judgeSubmissionsByArm[i]!;
      const subsB = judgeSubmissionsByArm[j]!;
      const mapA = new Map<string, string>();
      const mapB = new Map<string, string>();
      const verdictA = new Map<string, string>();
      const verdictB = new Map<string, string>();

      for (const s of subsA) {
        const val = validateReviewSubmission(s);
        verdictA.set(s.unit_id, val.effective_verdict);
        if (val.effective_verdict !== "abstain") {
          for (const f of [...val.valid_blockers, ...val.valid_clears, ...val.valid_investigates]) {
            mapA.set(s.unit_id + "::" + f.item_id, f.disposition);
          }
        }
      }
      for (const s of subsB) {
        const val = validateReviewSubmission(s);
        verdictB.set(s.unit_id, val.effective_verdict);
        if (val.effective_verdict !== "abstain") {
          for (const f of [...val.valid_blockers, ...val.valid_clears, ...val.valid_investigates]) {
            mapB.set(s.unit_id + "::" + f.item_id, f.disposition);
          }
        }
      }
      const pairs: Array<readonly [string, string]> = [];
      for (const [key, dispA] of mapA) {
        const dispB = mapB.get(key);
        if (dispB !== undefined) pairs.push([dispA, dispB]);
      }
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
    units_compared: manifest.units.length,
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
    if (fullArm.scorecard.invariant_violations.length > 0) {
      entries.push({
        bundle,
        decision: "INCONCLUSIVE",
        false_block_delta: 0,
        severe_miss_delta: 0,
        cost_delta_usd: 0,
        rationale: "baseline full arm has invariant violation(s); cannot attribute bundle effect",
      });
      continue;
    }
    if (stripped.scorecard.invariant_violations.length > 0) {
      entries.push({
        bundle,
        decision: "INCONCLUSIVE",
        false_block_delta: 0,
        severe_miss_delta: 0,
        cost_delta_usd: 0,
        rationale: "stripped arm has invariant violation(s); cannot attribute bundle effect",
      });
      continue;
    }
    if (!stripped.scorecard.bundles_removed.includes(bundle)) {
      entries.push({
        bundle,
        decision: "INCONCLUSIVE",
        false_block_delta: 0,
        severe_miss_delta: 0,
        cost_delta_usd: 0,
        rationale: "stripped arm did not declare " + bundle + " in bundles_removed",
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
 * smallest defensible profile plus explicit deletion list. Never returns an invariant-violating
 * arm as smallest_defensible_profile, and handles both REJECT_HARM directions symmetrically.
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

  const singleViolated = bestSinglePass.scorecard.invariant_violations.length > 0;
  const twoViolated = bestTwoStage.scorecard.invariant_violations.length > 0;
  const twoVsSingle = compareArmPair(bestSinglePass, bestTwoStage, opts);
  const singleVsTwo = compareArmPair(bestTwoStage, bestSinglePass, opts);

  let winner: SinglePassVsTwoStageVerdict["winner"];
  let chosen: ScoredArmDetail | null = null;
  let summary: string;

  if (singleViolated && twoViolated) {
    winner = "HOLD_CONTROL";
    chosen = null;
    summary = "Both single-pass and two-stage arms have invariant violations; hold current control.";
  } else if (singleViolated && !twoViolated) {
    if (twoVsSingle.verdict === "CANDIDATE_WINS") {
      winner = "TWO_STAGE";
      chosen = bestTwoStage;
      summary =
        "Single-pass arm failed safety/rubric invariants and two-stage (" +
        bestTwoStage.scorecard.arm_id +
        ") passed harm-exclusion and cluster floors.";
    } else {
      winner = twoVsSingle.verdict === "REJECT_HARM" ? "HOLD_CONTROL" : "INCONCLUSIVE";
      chosen = null;
      summary =
        "Single-pass violated invariants and two-stage did not clear harm-exclusion/cluster floors (" +
        twoVsSingle.verdict +
        "); hold control.";
    }
  } else if (twoViolated && !singleViolated) {
    if (singleVsTwo.verdict === "CANDIDATE_WINS") {
      winner = "SINGLE_PASS";
      chosen = bestSinglePass;
      summary =
        "Two-stage arm failed safety/rubric invariants and single-pass (" +
        bestSinglePass.scorecard.arm_id +
        ") passed harm-exclusion and cluster floors.";
    } else {
      winner = singleVsTwo.verdict === "REJECT_HARM" ? "HOLD_CONTROL" : "INCONCLUSIVE";
      chosen = null;
      summary =
        "Two-stage violated invariants and single-pass did not clear harm-exclusion/cluster floors (" +
        singleVsTwo.verdict +
        "); hold control.";
    }
  } else if (singleVsTwo.verdict === "CANDIDATE_WINS" && twoVsSingle.verdict !== "CANDIDATE_WINS") {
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
  } else if (singleVsTwo.verdict === "REJECT_HARM" && twoVsSingle.verdict === "REJECT_HARM") {
    winner = "HOLD_CONTROL";
    chosen = null;
    summary = "Both candidate arms failed harm/invariant bounds; hold current control.";
  } else if (twoVsSingle.verdict === "REJECT_HARM" || singleVsTwo.verdict === "REJECT_HARM") {
    winner = "INCONCLUSIVE";
    chosen = null;
    summary =
      "One arm failed harm bounds while the other did not pass harm-exclusion/cluster floors; hold control until powered confirmation.";
  } else {
    winner = "INCONCLUSIVE";
    chosen = null;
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
    smallest_defensible_profile: chosen
      ? {
          arm_id: chosen.scorecard.arm_id,
          mode: chosen.scorecard.mode,
          scope_claim: "astra_only",
          retained_bundles: [...chosen.scorecard.bundles_retained],
          deleted_bundles: [...chosen.scorecard.bundles_removed],
          safety_invariants: REQUIRED_SAFETY_INVARIANTS,
        }
      : null,
    deletion_list: [...deletionList],
    summary,
  };
}
