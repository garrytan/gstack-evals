// Copyright (c) 2026 Garry Tan. MIT License.
// Stage-0 reliability scoring and R139 mechanical smoke verdict engine.
// Reuses src/runner/stats/reliability.ts (summarizeReliability, buildSliceMatrix, formatSliceMatrixMarkdown).
import {
  buildSliceMatrix,
  formatSliceMatrixMarkdown,
  summarizeReliability,
  type ReliabilitySummary,
  type SliceMatrix,
  type SliceTrialRow,
} from "../../src/runner/stats/reliability.ts";
import {
  STAGE0_MAX_CAP_PER_SUITE_USD,
  STAGE0_MAX_TOTAL_CAP_USD,
  SUITE_IDS,
  SUITE_KNOB_MAP,
  type ArmId,
  type Stage0TrialRecord,
  type Stage0VerdictCode,
  type SuiteId,
  type SuiteStage0Verdict,
} from "./types.ts";

export const R139_MAX_BASELINE_CEILING = 0.75;
export const R139_MIN_UNFORCED_ACTIVATION = 0.50;

export interface Stage0ScoreOptions {
  suites?: readonly SuiteId[];
  baselineArm?: ArmId;
  activationArm?: ArmId;
  capUsdPerSuite?: number;
  totalCapUsd?: number;
  /** Marks synthetic offline dry-run fixture contrasts so verdicts never claim live R139 qualification. */
  dryRun?: boolean;
}

export interface Stage0Report {
  synthetic: boolean;
  verdicts: SuiteStage0Verdict[];
  sliceMatrix: SliceMatrix;
  reliabilityBySuiteAndArm: Record<string, ReliabilitySummary>;
  totalSpendUsd: number;
  totalCapUsd: number;
  withinTotalBudget: boolean;
  verdictTableMarkdown: string;
  sliceMatrixMarkdown: string;
}

/** Validate per-suite and combined Stage-0 cost caps fail-closed. */
export function validateStage0BudgetCap(
  capUsdPerSuite: number,
  suiteCount: number,
  explicitTotalCapUsd?: number,
): { capUsdPerSuite: number; totalCapUsd: number } {
  if (!Number.isFinite(capUsdPerSuite) || capUsdPerSuite <= 0) {
    throw new RangeError("capUsdPerSuite must be a positive finite number, got " + String(capUsdPerSuite));
  }
  if (capUsdPerSuite > STAGE0_MAX_CAP_PER_SUITE_USD) {
    throw new RangeError(
      "capUsdPerSuite (" +
        capUsdPerSuite +
        ") exceeds Stage-0 limit of $" +
        STAGE0_MAX_CAP_PER_SUITE_USD +
        "/suite",
    );
  }
  const derivedTotal = Math.min(STAGE0_MAX_TOTAL_CAP_USD, capUsdPerSuite * Math.max(1, suiteCount));
  let totalCapUsd = derivedTotal;
  if (explicitTotalCapUsd !== undefined) {
    if (!Number.isFinite(explicitTotalCapUsd) || explicitTotalCapUsd <= 0) {
      throw new RangeError("totalCapUsd must be a positive finite number, got " + String(explicitTotalCapUsd));
    }
    if (explicitTotalCapUsd > STAGE0_MAX_TOTAL_CAP_USD || explicitTotalCapUsd > derivedTotal) {
      throw new RangeError(
        "totalCapUsd (" +
          explicitTotalCapUsd +
          ") exceeds Stage-0 combined cap of $" +
          derivedTotal,
      );
    }
    totalCapUsd = explicitTotalCapUsd;
  }
  return { capUsdPerSuite, totalCapUsd };
}

/** Stateful budget guardrail used by live runners before every trial call. */
export class Stage0BudgetLedger {
  readonly capUsdPerSuite: number;
  readonly totalCapUsd: number;
  private readonly spentBySuite = new Map<SuiteId, number>();
  private totalSpent = 0;

  constructor(capUsdPerSuite: number, suiteCount: number, explicitTotalCapUsd?: number) {
    const validated = validateStage0BudgetCap(capUsdPerSuite, suiteCount, explicitTotalCapUsd);
    this.capUsdPerSuite = validated.capUsdPerSuite;
    this.totalCapUsd = validated.totalCapUsd;
  }

  suiteSpend(suite: SuiteId): number {
    return this.spentBySuite.get(suite) ?? 0;
  }

  totalSpend(): number {
    return this.totalSpent;
  }

  canAfford(suite: SuiteId, projectedUsd: number): boolean {
    if (!Number.isFinite(projectedUsd) || projectedUsd < 0) return false;
    return (
      this.suiteSpend(suite) + projectedUsd <= this.capUsdPerSuite + 1e-9 &&
      this.totalSpent + projectedUsd <= this.totalCapUsd + 1e-9
    );
  }

  record(suite: SuiteId, spendUsd: number): void {
    if (!Number.isFinite(spendUsd) || spendUsd < 0) {
      throw new RangeError("Spend must be non-negative finite USD");
    }
    if (!this.canAfford(suite, spendUsd)) {
      throw new Error(
        "Stage-0 budget guardrail tripped on " +
          suite +
          ": projected spend exceeds $" +
          this.capUsdPerSuite +
          "/suite or $" +
          this.totalCapUsd +
          " total",
      );
    }
    this.spentBySuite.set(suite, this.suiteSpend(suite) + spendUsd);
    this.totalSpent += spendUsd;
  }
}

/** Compute the exact R139 Stage-0 verdict code from baseline pass rate and unforced activation rate. */
export function classifyStage0Verdict(
  baselinePassRate: number | null,
  unforcedActivationRate: number | null,
): { verdict: Stage0VerdictCode; reasons: string[] } {
  const reasons: string[] = [];
  if (baselinePassRate === null || unforcedActivationRate === null) {
    if (baselinePassRate === null) reasons.push("missing baseline pass rate");
    if (unforcedActivationRate === null) reasons.push("missing treatment unforced activation rate");
    return { verdict: "INSUFFICIENT_DATA", reasons };
  }

  const basePct = (baselinePassRate * 100).toFixed(1) + "%";
  const actPct = (unforcedActivationRate * 100).toFixed(1) + "%";

  if (baselinePassRate >= R139_MAX_BASELINE_CEILING) {
    reasons.push("baseline pass@1 " + basePct + " >= 75.0% ceiling");
    if (unforcedActivationRate < R139_MIN_UNFORCED_ACTIVATION) {
      reasons.push("unforced activation " + actPct + " < 50.0% floor");
    }
    return { verdict: "CEILING_SATURATED", reasons };
  }

  if (unforcedActivationRate < R139_MIN_UNFORCED_ACTIVATION) {
    reasons.push("unforced activation " + actPct + " < 50.0% floor (baseline " + basePct + " < 75.0%)");
    return { verdict: "LOW_ACTIVATION", reasons };
  }

  reasons.push("baseline pass@1 " + basePct + " < 75.0% and unforced activation " + actPct + " >= 50.0%");
  return { verdict: "PASS_HEADROOM", reasons };
}

function fmtPct(v: number | null): string {
  return v === null ? "n/a" : (v * 100).toFixed(1) + "%";
}

function fmtUsd(v: number): string {
  return "$" + v.toFixed(2);
}

/** Format the R139 Stage-0 Verdict Markdown table (explicitly labelled when dry-run synthetic). */
export function formatStage0VerdictMarkdown(
  verdicts: readonly SuiteStage0Verdict[],
  totalSpendUsd: number,
  totalCapUsd: number,
  dryRun: boolean = false,
): string {
  const heading = dryRun
    ? "## Stage-0 Offline Fixture Contrast (DRY RUN -- no model trials)"
    : "## Stage-0 Mechanical Smoke Verdicts";
  const baselineLabel = verdicts[0]?.baseline_arm ?? "none";
  const lines: string[] = [
    heading,
    "",
    ...(dryRun
      ? [
          "> DRY RUN: Synthetic naive=0 vs gold=1 fixture contrast only. No frontier model ran; verdicts are DRY_RUN and do not qualify R139 Stage-0.",
          "",
        ]
      : []),
    "| Suite | Knob | Tasks | Baseline (" + baselineLabel + ") | gstack v1.109 | Single-Knob | Unforced Activation | False-Stale | Spend / Cap | Verdict |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---|",
  ];

  for (const v of verdicts) {
    lines.push(
      "| " +
        [
          v.suite,
          v.knob,
          String(v.tasks),
          fmtPct(v.baseline_pass_rate),
          fmtPct(v.gstack_pass_rate),
          fmtPct(v.knob_pass_rate),
          fmtPct(v.unforced_activation_rate),
          fmtPct(v.false_positive_rate),
          fmtUsd(v.spend_usd) + " / " + fmtUsd(v.cap_usd),
          v.verdict,
        ].join(" | ") +
        " |",
    );
  }

  lines.push("");
  lines.push(
    "Total API spend: " + fmtUsd(totalSpendUsd) + " / " + fmtUsd(totalCapUsd) + " cap.",
  );
  return lines.join("\n");
}

/**
 * Score Stage-0 trial records across suites using src/runner/stats/reliability.ts.
 * Fails closed on invalid/negative costs, excessive budget caps, missing treatment-arm
 * activation observations, or over-budget suites.
 */
export function scoreStage0Trials(
  trials: readonly Stage0TrialRecord[],
  options: Stage0ScoreOptions = {},
): Stage0Report {
  for (const row of trials) {
    if (!Number.isFinite(row.cost_usd) || row.cost_usd < 0) {
      throw new RangeError(
        "Invalid cost_usd on task " + row.task + " (" + row.arm + "): expected non-negative finite number, got " + String(row.cost_usd),
      );
    }
    if (!Number.isFinite(row.wall_ms) || row.wall_ms < 0) {
      throw new RangeError(
        "Invalid wall_ms on task " + row.task + " (" + row.arm + "): expected non-negative finite number, got " + String(row.wall_ms),
      );
    }
  }

  const dryRun = Boolean(options.dryRun);
  const suites: SuiteId[] = options.suites
    ? [...new Set(options.suites)]
    : [...new Set(trials.map((t) => t.suite))].length > 0
      ? SUITE_IDS.filter((s) => trials.some((t) => t.suite === s))
      : [...SUITE_IDS];

  const baselineArm: ArmId = options.baselineArm ?? "none";
  const capUsdPerSuite = options.capUsdPerSuite ?? STAGE0_MAX_CAP_PER_SUITE_USD;
  const validated = validateStage0BudgetCap(capUsdPerSuite, suites.length, options.totalCapUsd);
  const totalCapUsd = validated.totalCapUsd;

  const reliabilityBySuiteAndArm: Record<string, ReliabilitySummary> = {};
  const verdicts: SuiteStage0Verdict[] = [];
  let totalSpendUsd = 0;

  for (const suite of suites) {
    const knob = SUITE_KNOB_MAP[suite];
    const suiteTrials = trials.filter((t) => t.suite === suite);
    const taskIds = [...new Set(suiteTrials.map((t) => t.task))].sort();
    const armsInSuite = [...new Set(suiteTrials.map((t) => t.arm))];

    for (const arm of armsInSuite) {
      const armRows = suiteTrials.filter((t) => t.arm === arm);
      const summary = summarizeReliability(
        armRows.map((r) => ({ task: r.task, passed: r.passed })),
        { k: 3, tasks: taskIds },
      );
      reliabilityBySuiteAndArm[suite + "::" + arm] = summary;
    }

    const baseSummary = reliabilityBySuiteAndArm[suite + "::" + baselineArm] ?? null;
    const gstackSummary = reliabilityBySuiteAndArm[suite + "::gstack-v1.109.0.0"] ?? null;
    const knobSummary = reliabilityBySuiteAndArm[suite + "::" + knob] ?? null;

    // Treatment activation must come from an explicit non-baseline treatment arm belonging to
    // this suite (its own knob or gstack-v1.109.0.0), never 'none', baselineArm, or another suite's knob.
    let activationArm: ArmId = knob !== baselineArm ? knob : "gstack-v1.109.0.0";
    if (options.activationArm !== undefined) {
      if (options.activationArm === baselineArm) {
        throw new RangeError("activationArm must be a treatment arm, not baselineArm (" + baselineArm + ")");
      }
      if (options.activationArm === "none") {
        throw new RangeError("activationArm must be a treatment arm, not 'none'");
      }
      if (options.activationArm !== "gstack-v1.109.0.0" && options.activationArm !== knob) {
        throw new RangeError(
          "activationArm '" +
            options.activationArm +
            "' does not belong to suite " +
            suite +
            " (expected '" +
            knob +
            "' or 'gstack-v1.109.0.0')",
        );
      }
      activationArm = options.activationArm;
    } else if (knob !== baselineArm && armsInSuite.includes(knob)) {
      activationArm = knob;
    } else if (baselineArm !== "gstack-v1.109.0.0" && armsInSuite.includes("gstack-v1.109.0.0")) {
      activationArm = "gstack-v1.109.0.0";
    }

    const baseTrials = suiteTrials.filter((t) => t.arm === baselineArm && t.passed !== null);
    const actTrials = activationArm === baselineArm ? [] : suiteTrials.filter((t) => t.arm === activationArm);
    const baseTaskSet = new Set(baseTrials.map((t) => t.task));
    const actTaskSet = new Set(actTrials.map((t) => t.task));
    const sharedTasks = [...baseTaskSet].filter((t) => actTaskSet.has(t)).sort();
    const sharedTaskSet = new Set(sharedTasks);

    // Restrict headroom scoring strictly to tasks evaluated in BOTH baselineArm and activationArm
    // so unpaired rows cannot inflate or deflate baseline ceiling or unforced activation.
    const pairedBaseTrials = baseTrials.filter((t) => sharedTaskSet.has(t.task));
    const pairedActTrials = actTrials.filter((t) => sharedTaskSet.has(t.task));

    let unforcedActivationRate: number | null = null;
    if (sharedTasks.length > 0) {
      let sumTaskAct = 0;
      for (const task of sharedTasks) {
        const rows = pairedActTrials.filter((t) => t.task === task);
        sumTaskAct += rows.filter((t) => t.activated).length / rows.length;
      }
      unforcedActivationRate = sumTaskAct / sharedTasks.length;
    }

    const fpCandidates = pairedActTrials.filter((t) => typeof t.false_positive === "boolean");
    const falsePositiveRate =
      fpCandidates.length > 0
        ? fpCandidates.filter((t) => t.false_positive === true).length / fpCandidates.length
        : null;

    const suiteSpend = suiteTrials.reduce((acc, r) => acc + r.cost_usd, 0);
    totalSpendUsd += suiteSpend;

    const pairedBaseSummary =
      sharedTasks.length > 0
        ? summarizeReliability(
            pairedBaseTrials.map((r) => ({ task: r.task, passed: r.passed })),
            { k: 3, tasks: sharedTasks },
          )
        : null;
    const baselinePassRate =
      sharedTasks.length > 0 ? (pairedBaseSummary?.pass_at_1 ?? null) : (baseSummary?.pass_at_1 ?? null);
    const withinBudget = suiteSpend <= validated.capUsdPerSuite + 1e-9;

    let verdict: Stage0VerdictCode;
    let reasons: string[];
    if (dryRun) {
      verdict = "DRY_RUN";
      reasons = ["offline synthetic fixture contrast (no model trials)"];
    } else if (!withinBudget) {
      verdict = "BUDGET_EXCEEDED";
      reasons = [
        "spend " + fmtUsd(suiteSpend) + " exceeded suite cap " + fmtUsd(validated.capUsdPerSuite),
      ];
    } else if (sharedTasks.length === 0) {
      verdict = "INSUFFICIENT_DATA";
      reasons = ["no shared tasks between baseline arm (" + baselineArm + ") and treatment arm (" + activationArm + ")"];
    } else {
      const classified = classifyStage0Verdict(baselinePassRate, unforcedActivationRate);
      verdict = classified.verdict;
      reasons = classified.reasons;
    }

    verdicts.push({
      suite,
      knob,
      tasks: taskIds.length,
      baseline_arm: baselineArm,
      activation_arm: activationArm,
      baseline_pass_rate: baselinePassRate,
      gstack_pass_rate: gstackSummary?.pass_at_1 ?? null,
      knob_pass_rate: knobSummary?.pass_at_1 ?? null,
      unforced_activation_rate: unforcedActivationRate,
      false_positive_rate: falsePositiveRate,
      spend_usd: suiteSpend,
      cap_usd: validated.capUsdPerSuite,
      within_budget: withinBudget,
      verdict,
      reasons,
    });
  }

  const withinTotalBudget = totalSpendUsd <= totalCapUsd + 1e-9;
  if (!dryRun && !withinTotalBudget) {
    for (const v of verdicts) {
      if (v.verdict === "PASS_HEADROOM") {
        v.verdict = "BUDGET_EXCEEDED";
      }
      v.reasons.push(
        "combined run spend " + fmtUsd(totalSpendUsd) + " exceeded total cap " + fmtUsd(totalCapUsd),
      );
    }
  }

  const sliceRows: SliceTrialRow[] = trials.map((t) => ({
    task: t.task,
    arm: t.arm,
    slice: t.suite,
    passed: t.passed,
    cost_usd: t.cost_usd,
    wall_ms: t.wall_ms,
  }));

  const sliceMatrix = buildSliceMatrix(sliceRows, {
    controlArm: baselineArm,
    slices: suites,
  });

  const populatedSliceMatrix: SliceMatrix = {
    ...sliceMatrix,
    rows: sliceMatrix.rows.filter((r) => r.trials > 0),
  };

  const verdictTableMarkdown = formatStage0VerdictMarkdown(verdicts, totalSpendUsd, totalCapUsd, dryRun);
  const sliceMatrixMarkdown = formatSliceMatrixMarkdown(populatedSliceMatrix, {
    title: dryRun
      ? "Stage-0 Offline Fixture Contrast Matrix (DRY RUN -- no model trials)"
      : "Stage-0 Capability x Cost x Latency Slice Matrix",
  });

  return {
    synthetic: dryRun,
    verdicts,
    sliceMatrix,
    reliabilityBySuiteAndArm,
    totalSpendUsd,
    totalCapUsd,
    withinTotalBudget,
    verdictTableMarkdown,
    sliceMatrixMarkdown,
  };
}
