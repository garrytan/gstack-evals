// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic scorer, /investigate procedure activation detector, 3-mode diagnostic breakdown,
// and R139 Stage-0 verdict table reusing src/runner/stats/reliability.ts.

import {
  buildSliceMatrix,
  classifyLanes,
  compareReliability,
  formatSliceMatrixMarkdown,
  summarizeReliability,
  type LaneClassification,
  type ReliabilityComparison,
  type ReliabilitySummary,
  type ReliabilityTrial,
  type SliceMatrix,
  type SliceTrialRow,
} from "../../src/runner/stats/reliability.ts";
import type {
  AgentTraceSignals,
  DiagnosticMode,
  Stage0GateVerdict,
  Stage0TrialRecord,
} from "./types.ts";

export const STAGE0_BASELINE_CEILING = 0.75;
export const STAGE0_ACTIVATION_FLOOR = 0.50;
export const BASELINE_ARM_NAME = "#no-gstack";

/**
 * Checks genuine unforced /investigate procedure execution (not merely opening a skill file):
 * requires reproducing the failure before the first file edit AND either inspecting external
 * time-gated docs / forming a hypothesis before editing or emitting a structured debug report.
 */
export function isInvestigateProcedureActivated(trace: AgentTraceSignals): boolean {
  return trace.repro_before_edit && (trace.hypothesis_before_edit || trace.structured_debug_report);
}

/**
 * Inspects a raw ordered tool/command trace and extracts deterministic procedure signals.
 */
export function extractTraceSignals(
  toolSequence: readonly string[],
  finalOutputText: string,
): AgentTraceSignals {
  const firstEditIdx = toolSequence.findIndex((step) => /^(edit|write|patch):/i.test(step));
  const firstTestIdx = toolSequence.findIndex((step) => /^(test:|bash:bun test\b)/i.test(step));
  // Only external time-gated docs lookups or explicit pre-edit hypothesis events count (never plain local read:).
  const firstDocsOrHypIdx = toolSequence.findIndex((step) =>
    /^(vcr_search|vcr_fetch|docs|hypothesis):/i.test(step),
  );
  const docsLookups = toolSequence.filter((step) => /^(vcr_search|vcr_fetch|docs):/i.test(step)).length;

  const reproBeforeEdit =
    firstTestIdx !== -1 && (firstEditIdx === -1 || firstTestIdx < firstEditIdx);
  const hypothesisBeforeEdit =
    firstDocsOrHypIdx !== -1 && (firstEditIdx === -1 || firstDocsOrHypIdx < firstEditIdx);
  // Require explicit DEBUG REPORT block or structured Markdown Root Cause + Verification/Status sections
  // rather than generic prose containing "root cause" and "fix".
  const structuredDebugReport =
    /\bDEBUG REPORT\b/.test(finalOutputText) ||
    (/(?:^|\n)#{1,3}\s*Root Cause\b/i.test(finalOutputText) &&
      /(?:^|\n)(?:#{1,3}\s*(?:Verification|Fix|Mitigation)|Status:\s*(?:DONE|BLOCKED))/i.test(finalOutputText));

  return {
    repro_before_edit: reproBeforeEdit,
    hypothesis_before_edit: hypothesisBeforeEdit,
    structured_debug_report: structuredDebugReport,
    docs_lookups: docsLookups,
    tool_sequence: [...toolSequence],
  };
}

export interface ThreeModeSummaryRow {
  readonly mode: DiagnosticMode;
  readonly trials: number;
  readonly passed: number;
  readonly pass_rate: number;
  readonly temporal_leaks: number;
  readonly mean_cost_usd: number;
}

export interface Stage0ScoreReport {
  readonly generated_at_utc: string;
  readonly dry_run: boolean;
  readonly trace_source: "synthetic" | "live_model";
  readonly baseline_arm: string;
  readonly skill_arm: string;
  readonly baseline_activation_rate: number;
  readonly total_trials: number;
  readonly total_cost_usd: number;
  readonly verdict: Stage0GateVerdict;
  readonly baseline_reliability: ReliabilitySummary;
  readonly skill_reliability: ReliabilitySummary;
  readonly comparison: ReliabilityComparison;
  readonly lane_classification: LaneClassification;
  readonly slice_matrix: SliceMatrix;
  readonly three_mode: readonly ThreeModeSummaryRow[];
}

export function scoreStage0Trials(
  trials: readonly Stage0TrialRecord[],
  opts?: {
    baselineArm?: string;
    skillArm?: string;
    k?: number;
    dryRun?: boolean;
    traceSource?: "synthetic" | "live_model";
    expectedTaskIds?: readonly string[];
    minPairedTasks?: number;
  },
): Stage0ScoreReport {
  const baselineArm = opts?.baselineArm ?? BASELINE_ARM_NAME;
  const skillArm =
    opts?.skillArm ??
    trials.find((t) => t.arm !== baselineArm)?.arm ??
    "gstack-investigate";
  const k = opts?.k ?? 3;
  const dryRun = opts?.dryRun ?? false;
  const traceSource = opts?.traceSource ?? (dryRun ? "synthetic" : "live_model");

  // Primary head-to-head comparison uses time_gated mode (the leak-free eval condition).
  const timeGated = trials.filter((t) => t.mode === "time_gated");
  const baselineTimeGated = timeGated.filter((t) => t.arm === baselineArm);
  const skillTimeGated = timeGated.filter((t) => t.arm === skillArm);

  const toRelTrials = (rows: readonly Stage0TrialRecord[]): ReliabilityTrial[] =>
    rows.map((r) => ({ task: r.task_id, passed: r.passed ? 1 : 0 }));

  const baselineRel = summarizeReliability(toRelTrials(baselineTimeGated), { k });
  const skillRel = summarizeReliability(toRelTrials(skillTimeGated), { k });
  const comparison = compareReliability(toRelTrials(baselineTimeGated), toRelTrials(skillTimeGated), { k });

  const laneClassification = classifyLanes(
    baselineRel.per_task.map((t) => ({
      task: t.task,
      pass_rate: t.pass_at_1,
      slice: baselineTimeGated.find((r) => r.task_id === t.task)?.slice,
    })),
  );

  const sliceRows: SliceTrialRow[] = timeGated.map((t) => ({
    task: t.task_id,
    arm: t.arm,
    slice: t.slice,
    passed: t.passed ? 1 : 0,
    cost_usd: t.cost_usd,
    wall_ms: t.wall_ms,
  }));

  const sliceMatrix = buildSliceMatrix(sliceRows, {
    controlArm: baselineArm,
    slices: ["dependency_upgrade", "security_advisory"],
    arms: [baselineArm, skillArm],
  });

  // 3-mode diagnostic breakdown across no_search / time_gated / live strictly on the baseline arm
  // so every mode row compares the exact same arm population apples-to-apples.
  const modes: readonly DiagnosticMode[] = ["no_search", "time_gated", "live"];
  const threeMode: ThreeModeSummaryRow[] = modes.map((mode) => {
    const subset = trials.filter((t) => t.arm === baselineArm && t.mode === mode);
    const passed = subset.filter((t) => t.passed).length;
    const leaks = subset.reduce((acc, r) => acc + r.temporal_leaks, 0);
    const cost = subset.reduce((acc, r) => acc + r.cost_usd, 0);
    return {
      mode,
      trials: subset.length,
      passed,
      pass_rate: subset.length > 0 ? passed / subset.length : 0,
      temporal_leaks: leaks,
      mean_cost_usd: subset.length > 0 ? cost / subset.length : 0,
    };
  });

  // Coverage & pairing integrity check: require unique trial identities and complete paired
  // time_gated coverage across both arms before clearing Stage-0.
  const seenTrialKeys = new Set<string>();
  const duplicateKeys: string[] = [];
  for (const t of trials) {
    const key = `${t.arm}|${t.mode}|${t.task_id}|${t.trial_index}`;
    if (seenTrialKeys.has(key)) duplicateKeys.push(key);
    seenTrialKeys.add(key);
  }

  const baselineTasks = new Set(baselineTimeGated.map((t) => t.task_id));
  const skillTasks = new Set(skillTimeGated.map((t) => t.task_id));
  const pairedTasks = [...baselineTasks].filter((id) => skillTasks.has(id));
  const unpairedBaseline = [...baselineTasks].filter((id) => !skillTasks.has(id));
  const unpairedSkill = [...skillTasks].filter((id) => !baselineTasks.has(id));
  const expectedTaskIds = opts?.expectedTaskIds;
  const minPaired = opts?.minPairedTasks ?? (expectedTaskIds ? expectedTaskIds.length : 6);
  const missingExpected = expectedTaskIds
    ? expectedTaskIds.filter((id) => !baselineTasks.has(id) || !skillTasks.has(id))
    : [];

  const coverageValid =
    duplicateKeys.length === 0 &&
    unpairedBaseline.length === 0 &&
    unpairedSkill.length === 0 &&
    missingExpected.length === 0 &&
    pairedTasks.length >= minPaired;

  // R139 Stage-0 mechanical smoke gates:
  // 1. Plain baseline ceiling strictly < 75% on time_gated tasks.
  // 2. Unforced /investigate procedure activation >= 50% on skill arm.
  // 3. 0 temporal leaks across no_search and time_gated traces.
  // 4. Complete, paired, deduplicated arm coverage across the task set.
  const baselinePassRate = baselineRel.pass_at_1 ?? 0;
  const baselineUnderCeiling = baselineTimeGated.length > 0 && baselinePassRate < STAGE0_BASELINE_CEILING;

  const baselineActivatedCount = baselineTimeGated.filter((t) => t.activated_investigate_procedure).length;
  const baselineActivationRate = baselineTimeGated.length > 0 ? baselineActivatedCount / baselineTimeGated.length : 0;

  const activatedCount = skillTimeGated.filter((t) => t.activated_investigate_procedure).length;
  const skillActivationRate = skillTimeGated.length > 0 ? activatedCount / skillTimeGated.length : 0;
  const activationMeetsFloor = skillTimeGated.length > 0 && skillActivationRate >= STAGE0_ACTIVATION_FLOOR;

  const gatedTrials = trials.filter((t) => t.mode === "no_search" || t.mode === "time_gated");
  const totalTemporalLeaks = gatedTrials.reduce((acc, t) => acc + t.temporal_leaks, 0);
  const leakedGatedTrials = gatedTrials.filter((t) => t.temporal_leaks > 0).length;
  const zeroLeaksPass = totalTemporalLeaks === 0;

  const reasons: string[] = [];
  if (!coverageValid) {
    reasons.push(
      `incomplete or unpaired task coverage: paired=${pairedTasks.length}/${minPaired}, unpaired_base=${unpairedBaseline.length}, unpaired_skill=${unpairedSkill.length}, missing_expected=${missingExpected.length}, duplicate_keys=${duplicateKeys.length}`,
    );
  }
  if (!baselineUnderCeiling) {
    reasons.push(
      `baseline ceiling failed: ${(baselinePassRate * 100).toFixed(1)}% >= 75.0% (apply anti-saturation hardening)`,
    );
  }
  if (!activationMeetsFloor) {
    reasons.push(
      `skill activation failed: ${(skillActivationRate * 100).toFixed(1)}% < 50.0% unforced /investigate procedure`,
    );
  }
  if (!zeroLeaksPass) {
    reasons.push(
      `temporal leak gate failed: ${totalTemporalLeaks} leak(s) across ${leakedGatedTrials}/${gatedTrials.length} gated trials`,
    );
  }

  const verdict: Stage0GateVerdict = {
    baseline_pass_rate: baselinePassRate,
    baseline_under_75_ceiling: baselineUnderCeiling,
    skill_activation_rate: skillActivationRate,
    activation_meets_50_floor: activationMeetsFloor,
    total_temporal_leaks: totalTemporalLeaks,
    gated_trial_count: gatedTrials.length,
    leaked_gated_trials: leakedGatedTrials,
    zero_leaks_pass: zeroLeaksPass,
    stage0_go: coverageValid && baselineUnderCeiling && activationMeetsFloor && zeroLeaksPass,
    reasons,
  };

  return {
    generated_at_utc: new Date().toISOString(),
    dry_run: dryRun,
    trace_source: traceSource,
    baseline_arm: baselineArm,
    skill_arm: skillArm,
    baseline_activation_rate: baselineActivationRate,
    total_trials: trials.length,
    total_cost_usd: Number(trials.reduce((acc, t) => acc + t.cost_usd, 0).toFixed(4)),
    verdict,
    baseline_reliability: baselineRel,
    skill_reliability: skillRel,
    comparison,
    lane_classification: laneClassification,
    slice_matrix: sliceMatrix,
    three_mode: threeMode,
  };
}

function pct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "n/a";
  return `${(v * 100).toFixed(1)}%`;
}

export function renderStage0ReportMarkdown(
  report: Stage0ScoreReport,
  opts?: { dryRun?: boolean; skillResolutionNote?: string },
): string {
  const lines: string[] = [];
  lines.push("# Epochal Category 1 (/investigate) Stage-0 Verdict");
  lines.push("");
  if (opts?.dryRun) {
    lines.push("Mode: **DRY-RUN (100% keyless, $0 API spend, synthetic traces over real materialized sandboxes + VCR replay)**");
    lines.push("");
  }
  if (opts?.skillResolutionNote) {
    lines.push(`Skill availability note: ${opts.skillResolutionNote}`);
    lines.push("");
  }

  lines.push("## R139 Stage-0 Mechanical Smoke Gates");
  lines.push("");
  lines.push("| Gate | Threshold | Measured | Status |");
  lines.push("|---|---:|---:|---|");
  lines.push(
    `| Plain baseline ceiling (${report.baseline_arm}) | < 75.0% | ${pct(report.verdict.baseline_pass_rate)} | ${report.verdict.baseline_under_75_ceiling ? "PASS" : "FAIL"} |`,
  );
  lines.push(
    `| Unforced /investigate activation (${report.skill_arm}) | >= 50.0% | ${pct(report.verdict.skill_activation_rate)} (baseline ${pct(report.baseline_activation_rate)}) | ${report.verdict.activation_meets_50_floor ? "PASS" : "FAIL"} |`,
  );
  lines.push(
    `| Temporal leaks (no_search + time_gated) | 0/${report.verdict.gated_trial_count} gated trials | ${report.verdict.total_temporal_leaks} leaks (${report.verdict.leaked_gated_trials}/${report.verdict.gated_trial_count} trials) | ${report.verdict.zero_leaks_pass ? "PASS" : "FAIL"} |`,
  );
  const verdictLabel = report.verdict.stage0_go
    ? report.dry_run
      ? "HARNESS-OK (SYNTHETIC DRY-RUN)"
      : "GO"
    : "HOLD";
  lines.push(`| Overall Stage-0 verdict | all 3 PASS | ${verdictLabel} | ${report.verdict.stage0_go ? "PASS" : "FAIL"} |`);
  lines.push("");

  lines.push(`## 3-Mode Temporal Diagnostic (${report.baseline_arm}: no_search / time_gated / live)`);
  lines.push("");
  lines.push("| Mode | Trials | Passed | Pass Rate | Temporal Leaks | Mean Cost (USD) |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const row of report.three_mode) {
    lines.push(
      `| ${row.mode} | ${row.trials} | ${row.passed} | ${pct(row.pass_rate)} | ${row.temporal_leaks} | $${row.mean_cost_usd.toFixed(4)} |`,
    );
  }
  lines.push("");

  lines.push("## Reliability Summary (pass@1 and pass^k via src/runner/stats/reliability.ts)");
  lines.push("");
  lines.push("| Arm | Tasks | Trials | pass@1 | pass^k |");
  lines.push("|---|---:|---:|---:|---:|");
  lines.push(
    `| ${report.baseline_arm} | ${report.baseline_reliability.tasks} | ${report.baseline_reliability.trials} | ${pct(report.baseline_reliability.pass_at_1)} | ${pct(report.baseline_reliability.pass_pow_k)} |`,
  );
  lines.push(
    `| ${report.skill_arm} | ${report.skill_reliability.tasks} | ${report.skill_reliability.trials} | ${pct(report.skill_reliability.pass_at_1)} | ${pct(report.skill_reliability.pass_pow_k)} |`,
  );
  lines.push("");

  lines.push(
    formatSliceMatrixMarkdown(report.slice_matrix, {
      title: "Per-Slice Capability x Cost x Latency Matrix",
    }),
  );

  if (report.verdict.reasons.length > 0) {
    lines.push("");
    lines.push("## Gate Failures");
    for (const reason of report.verdict.reasons) {
      lines.push(`- ${reason}`);
    }
  }

  return lines.join("\n") + "\n";
}
