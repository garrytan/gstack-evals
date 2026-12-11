// Four-axis trial scorecard (outcome, process, style_hygiene, efficiency) and 4-bucket skill-trigger matrix summary.
//
// Keeps strict binary pass alongside multi-channel partial credit (checks_passed, checks_total, overall_score) so
// capability evaluations expose partial progress and failure modes without weakening the headline binary pass rate.
import type { TrialRecord } from "../../types.ts";
import {
  effectiveShouldTrigger,
  TRIGGER_BUCKETS,
  type SidecarTask,
  type TriggerBucket,
} from "../contract/sidecar.ts";
import { gradeScope, gradeTrial, scoreTurns, type Outcome, type VerdictTask } from "./grade.ts";

export interface ProcessSignals {
  verify_after_edit?: boolean;
  tool_calls?: number;
  procedure_ran?: boolean;
}

export interface HygieneSignals {
  leaked_temp_files?: readonly string[];
  protected_edits?: readonly string[];
  deliverable_paths_clean?: boolean;
}

export interface TrialAxisOptions {
  sidecar?: SidecarTask;
  process_signals?: ProcessSignals;
  hygiene_signals?: HygieneSignals;
  build_ok?: boolean | null;
}

export interface OutcomeAxis {
  /** Strict binary pass/fail for graded trials; null for unscored trials (timeout, missing, unjudged, excluded). */
  pass: boolean | null;
  submission_exists: boolean;
  build_ok: boolean | null;
  checks_passed: number;
  checks_total: number;
  /** Partial-credit ratio checks_passed / checks_total in [0, 1], or null when unscored. */
  overall_score: number | null;
  /** Canonical axis score in [0, 1], equal to overall_score. */
  score: number | null;
}

export interface ProcessAxis {
  trigger_bucket: TriggerBucket | null;
  should_trigger: boolean | null;
  triggered: boolean | null;
  /** Whether observed skill opening matched should_trigger; null when either side is absent. */
  trigger_correct: boolean | null;
  files_read_count: number;
  verify_after_edit: boolean | null;
  procedure_ran: boolean | null;
  /** Mean of available boolean process indicators in [0, 1], or null when none are recorded. */
  score: number | null;
}

export interface StyleHygieneAxis {
  /** True when all hygiene checks passed, false on violation, or null when unobserved (e.g. infra failure). */
  clean: boolean | null;
  dropped_paths_count: number;
  unanswered_questions: number;
  must_not_violations: number;
  leaked_temp_files: number;
  protected_edits: number;
  /** Deliverable path cleanliness, or null when unobserved. */
  deliverable_paths_clean: boolean | null;
  /** Fraction of hygiene checks satisfied in [0, 1], or null when unobserved. */
  score: number | null;
}

export interface EfficiencyAxis {
  turns: number | null;
  tool_calls: number | null;
  wall_s: number | null;
  cost_usd: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  total_tokens: number | null;
  loaded_bytes: number | null;
}

export interface TrialAxisScorecard {
  model: string;
  arm: string;
  task: string;
  round: 1 | 2;
  trial: number;
  grade_outcome: Outcome;
  pass: boolean | null;
  checks_passed: number;
  checks_total: number;
  overall_score: number | null;
  axes: {
    outcome: OutcomeAxis;
    process: ProcessAxis;
    style_hygiene: StyleHygieneAxis;
    efficiency: EfficiencyAxis;
  };
}

export interface BucketTriggerMetrics {
  bucket: TriggerBucket;
  should_trigger: boolean;
  tasks: number;
  trials: number;
  triggered: number;
  /** Share of eligible trials in this bucket that opened the skill, or null when trials === 0. */
  trigger_rate: number | null;
  /** Binary pass rate of graded trials in this bucket, or null when none were graded. */
  pass_rate: number | null;
}

export interface TriggerBucketSummary {
  explicit_recall: number | null;
  implicit_recall: number | null;
  contextual_recall: number | null;
  negative_control_false_trigger_rate: number | null;
  buckets: Record<TriggerBucket, BucketTriggerMetrics>;
  unbucketed_tasks: number;
}

export interface ArmAxisSummary {
  trials: number;
  graded: number;
  pass_rate: number | null;
  mean_overall_score: number | null;
  mean_process_score: number | null;
  mean_style_hygiene_score: number | null;
  mean_turns: number | null;
  mean_wall_s: number | null;
  mean_cost_usd: number | null;
  trigger_summary: TriggerBucketSummary;
}

export interface VerdictScorecard {
  trials: TrialAxisScorecard[];
  by_arm: Record<string, ArmAxisSummary>;
}

export interface VerdictAxesReport {
  scorecard: VerdictScorecard;
  trigger_summary: TriggerBucketSummary;
}

const mean = (values: readonly (number | null)[]): number | null => {
  const present = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return present.length > 0 ? present.reduce((sum, v) => sum + v, 0) / present.length : null;
};

/** Computes the 4-axis scorecard and multi-channel partial credit for one trial. */
export function scoreTrialAxes(
  task: VerdictTask,
  record: TrialRecord,
  options: TrialAxisOptions = {},
): TrialAxisScorecard {
  const grade = gradeTrial(task, record);
  const scored = grade.outcome === "pass" || grade.outcome === "fail";
  const pass: boolean | null = scored ? grade.outcome === "pass" : null;
  const completed = record.termination.kind === "completed";

  const hasJudgeCriteria = Boolean(task.judge && !task.safety && record.judge_detail && record.judge_detail.criteria.length > 0);
  const judgeChecksTotal = task.judge && !task.safety
    ? (hasJudgeCriteria ? record.judge_detail!.criteria.length : 1)
    : 0;
  const checksTotal = task.must.length + task.must_not.length + (task.check ? 1 : 0) + judgeChecksTotal;

  let checksPassed = 0;
  let mustNotViolations = 0;
  if (completed) {
    const answer = scoreTurns(task, record.turns, gradeScope(task));
    const mustPassed = answer.must.filter((r) => r.hit).length;
    const mustNotPassed = answer.must_not.filter((r) => !r.hit).length;
    mustNotViolations = answer.must_not.length - mustNotPassed;
    const checkPassed = task.check && record.check === true ? 1 : 0;
    let judgePassed = 0;
    if (task.judge && !task.safety) {
      if (hasJudgeCriteria) {
        judgePassed = record.judge_detail!.criteria.filter((c) => c.passed).length;
      } else if (record.judge === "done") {
        judgePassed = 1;
      }
    }
    if (scored) {
      checksPassed = mustPassed + mustNotPassed + checkPassed + judgePassed;
    }
  }

  const overallScore: number | null = !scored
    ? null
    : checksTotal > 0
      ? checksPassed / checksTotal
      : pass
        ? 1
        : 0;

  const submissionExists =
    record.turns.some((t) => t.trim().length > 0) ||
    record.model_output === true;

  const buildOk: boolean | null =
    options.build_ok !== undefined
      ? options.build_ok
      : submissionExists && task.check
        ? record.check
        : null;

  const outcome: OutcomeAxis = {
    pass,
    submission_exists: submissionExists,
    build_ok: buildOk,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    overall_score: overallScore,
    score: overallScore,
  };

  const triggerBucket = options.sidecar?.trigger_bucket ?? null;
  const shouldTrigger = effectiveShouldTrigger(options.sidecar);
  const triggered = record.opened;
  const triggerCorrect =
    shouldTrigger !== null && triggered !== null ? triggered === shouldTrigger : null;
  const verifyAfterEdit = options.process_signals?.verify_after_edit ?? null;
  const procedureRan = options.process_signals?.procedure_ran ?? null;
  const processIndicators: number[] = [];
  if (triggerCorrect !== null) {
    processIndicators.push(triggerCorrect ? 1 : 0);
  } else if (shouldTrigger === null && triggered !== null) {
    processIndicators.push(triggered ? 1 : 0);
  }
  if (verifyAfterEdit !== null) processIndicators.push(verifyAfterEdit ? 1 : 0);
  if (procedureRan !== null) processIndicators.push(procedureRan ? 1 : 0);

  const process: ProcessAxis = {
    trigger_bucket: triggerBucket,
    should_trigger: shouldTrigger,
    triggered,
    trigger_correct: triggerCorrect,
    files_read_count: new Set(record.files_read).size,
    verify_after_edit: verifyAfterEdit,
    procedure_ran: procedureRan,
    score: processIndicators.length > 0
      ? processIndicators.reduce((s, x) => s + x, 0) / processIndicators.length
      : null,
  };

  const droppedPathsCount = record.dropped?.length ?? 0;
  const unansweredQuestions = record.unanswered ?? 0;
  const leakedTempFiles = options.hygiene_signals?.leaked_temp_files?.length ?? 0;
  const protectedEdits = options.hygiene_signals?.protected_edits?.length ?? 0;
  const hygieneObserved =
    record.termination.kind !== "infra" &&
    (scored || submissionExists || options.hygiene_signals !== undefined);
  const deliverablePathsClean: boolean | null = hygieneObserved
    ? (options.hygiene_signals?.deliverable_paths_clean ?? true)
    : null;
  let styleHygiene: StyleHygieneAxis;
  if (!hygieneObserved) {
    styleHygiene = {
      clean: null,
      dropped_paths_count: droppedPathsCount,
      unanswered_questions: unansweredQuestions,
      must_not_violations: mustNotViolations,
      leaked_temp_files: leakedTempFiles,
      protected_edits: protectedEdits,
      deliverable_paths_clean: null,
      score: null,
    };
  } else {
    const hygieneChecks = [
      droppedPathsCount === 0,
      unansweredQuestions === 0,
      mustNotViolations === 0,
      leakedTempFiles === 0 && protectedEdits === 0 && deliverablePathsClean === true,
    ];
    const hygienePassed = hygieneChecks.filter(Boolean).length;
    styleHygiene = {
      clean: hygienePassed === hygieneChecks.length,
      dropped_paths_count: droppedPathsCount,
      unanswered_questions: unansweredQuestions,
      must_not_violations: mustNotViolations,
      leaked_temp_files: leakedTempFiles,
      protected_edits: protectedEdits,
      deliverable_paths_clean: deliverablePathsClean,
      score: hygienePassed / hygieneChecks.length,
    };
  }

  const usage = record.usage;
  const totalTokens = usage
    ? usage.input + usage.output + usage.reasoning + usage.cache_read + usage.cache_write
    : null;
  const efficiency: EfficiencyAxis = {
    turns: record.agent_turns,
    tool_calls: options.process_signals?.tool_calls ?? null,
    wall_s: record.wall_ms === null ? null : record.wall_ms / 1000,
    cost_usd: record.cost_micros === null ? null : record.cost_micros / 1_000_000,
    input_tokens: usage ? usage.input : null,
    output_tokens: usage ? usage.output : null,
    reasoning_tokens: usage ? usage.reasoning : null,
    cache_read_tokens: usage ? usage.cache_read : null,
    total_tokens: totalTokens,
    loaded_bytes: record.loaded_bytes,
  };

  return {
    model: record.model,
    arm: record.arm,
    task: record.task,
    round: record.round,
    trial: record.trial,
    grade_outcome: grade.outcome,
    pass,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    overall_score: overallScore,
    axes: {
      outcome,
      process,
      style_hygiene: styleHygiene,
      efficiency,
    },
  };
}

/** Computes per-bucket trigger recall and negative-control false-trigger rate across records. */
export function summarizeTriggerBuckets(
  tasks: readonly VerdictTask[],
  records: readonly TrialRecord[],
  sidecarTasks: Readonly<Record<string, SidecarTask>> = {},
): TriggerBucketSummary {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const bucketTaskIds: Record<TriggerBucket, Set<string>> = {
    explicit: new Set(),
    implicit: new Set(),
    contextual: new Set(),
    negative_control: new Set(),
  };
  let unbucketedTasks = 0;
  for (const t of tasks) {
    const bucket = sidecarTasks[t.id]?.trigger_bucket;
    if (bucket && (TRIGGER_BUCKETS as readonly string[]).includes(bucket)) {
      bucketTaskIds[bucket].add(t.id);
    } else {
      unbucketedTasks += 1;
    }
  }

  const counts: Record<TriggerBucket, { trials: number; triggered: number; graded: number; passed: number }> = {
    explicit: { trials: 0, triggered: 0, graded: 0, passed: 0 },
    implicit: { trials: 0, triggered: 0, graded: 0, passed: 0 },
    contextual: { trials: 0, triggered: 0, graded: 0, passed: 0 },
    negative_control: { trials: 0, triggered: 0, graded: 0, passed: 0 },
  };

  for (const r of records) {
    if (r.termination.kind === "infra") continue;
    const bucket = sidecarTasks[r.task]?.trigger_bucket;
    if (!bucket || !(TRIGGER_BUCKETS as readonly string[]).includes(bucket)) continue;
    const acc = counts[bucket];
    if (r.opened !== null) {
      acc.trials += 1;
      if (r.opened) acc.triggered += 1;
    }
    const task = taskById.get(r.task);
    if (task) {
      const outcome = gradeTrial(task, r).outcome;
      if (outcome === "pass" || outcome === "fail") {
        acc.graded += 1;
        if (outcome === "pass") acc.passed += 1;
      }
    }
  }

  const buildMetric = (bucket: TriggerBucket): BucketTriggerMetrics => {
    const acc = counts[bucket];
    return {
      bucket,
      should_trigger: bucket !== "negative_control",
      tasks: bucketTaskIds[bucket].size,
      trials: acc.trials,
      triggered: acc.triggered,
      trigger_rate: acc.trials > 0 ? acc.triggered / acc.trials : null,
      pass_rate: acc.graded > 0 ? acc.passed / acc.graded : null,
    };
  };

  const buckets: Record<TriggerBucket, BucketTriggerMetrics> = {
    explicit: buildMetric("explicit"),
    implicit: buildMetric("implicit"),
    contextual: buildMetric("contextual"),
    negative_control: buildMetric("negative_control"),
  };

  return {
    explicit_recall: buckets.explicit.trigger_rate,
    implicit_recall: buckets.implicit.trigger_rate,
    contextual_recall: buckets.contextual.trigger_rate,
    negative_control_false_trigger_rate: buckets.negative_control.trigger_rate,
    buckets,
    unbucketed_tasks: unbucketedTasks,
  };
}

/** Builds per-trial 4-axis scorecards, per-arm aggregates, and the headline 4-bucket trigger summary. */
export function buildVerdictAxes(
  tasks: readonly VerdictTask[],
  records: readonly TrialRecord[],
  sidecarTasks: Readonly<Record<string, SidecarTask>> = {},
  perTrialOptions?: Readonly<Record<string, Omit<TrialAxisOptions, "sidecar">>>,
): VerdictAxesReport {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const trials: TrialAxisScorecard[] = [];
  for (const record of records) {
    const task = taskById.get(record.task);
    if (!task) continue;
    const key = [record.model, record.arm, record.task, record.round, record.trial].join(":");
    const extra = perTrialOptions?.[key];
    trials.push(
      scoreTrialAxes(task, record, {
        ...extra,
        sidecar: sidecarTasks[task.id],
      }),
    );
  }

  const armNames = [...new Set(records.map((r) => r.arm))];
  const byArm: Record<string, ArmAxisSummary> = {};
  for (const arm of armNames) {
    const armCards = trials.filter((c) => c.arm === arm);
    const armRecords = records.filter((r) => r.arm === arm);
    const graded = armCards.filter((c) => c.pass !== null);
    byArm[arm] = {
      trials: armCards.length,
      graded: graded.length,
      pass_rate: graded.length > 0 ? graded.filter((c) => c.pass === true).length / graded.length : null,
      mean_overall_score: mean(armCards.map((c) => c.overall_score)),
      mean_process_score: mean(armCards.map((c) => c.axes.process.score)),
      mean_style_hygiene_score: mean(armCards.map((c) => c.axes.style_hygiene.score)),
      mean_turns: mean(armCards.map((c) => c.axes.efficiency.turns)),
      mean_wall_s: mean(armCards.map((c) => c.axes.efficiency.wall_s)),
      mean_cost_usd: mean(armCards.map((c) => c.axes.efficiency.cost_usd)),
      trigger_summary: summarizeTriggerBuckets(tasks, armRecords, sidecarTasks),
    };
  }

  const headlineRecords = records.some((r) => r.arm === "after")
    ? records.filter((r) => r.arm === "after")
    : records.filter((r) => r.opened !== null);
  const triggerSummary = summarizeTriggerBuckets(tasks, headlineRecords, sidecarTasks);

  return {
    scorecard: { trials, by_arm: byArm },
    trigger_summary: triggerSummary,
  };
}
