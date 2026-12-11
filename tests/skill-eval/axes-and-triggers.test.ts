import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import {
  checkSidecar,
  effectiveShouldTrigger,
  isTriggerBucket,
  SIDECAR_EXTENDED_KEYS,
  SIDECAR_KEYS,
  TRIGGER_BUCKETS,
  type SidecarTask,
} from "../../src/skill-eval/contract/sidecar.ts";
import {
  buildVerdictAxes,
  scoreTrialAxes,
  summarizeTriggerBuckets,
} from "../../src/skill-eval/verdict/axes.ts";
import { decide, DEFAULT_OPTIONS } from "../../src/skill-eval/verdict/gates.ts";
import { buildVerdict, type VerdictContext } from "../../src/skill-eval/verdict/verdict.ts";
import type { VerdictTask } from "../../src/skill-eval/verdict/grade.ts";
import type { TrialRecord } from "../../src/types.ts";

const TASKS = [
  { id: "explicit-run", prompt: "Run the review skill on this patch.", must: ["findings"] },
  { id: "implicit-run", prompt: "Check this pull request before merge.", must: ["findings"] },
  { id: "contextual-run", prompt: "Triage these logs and check the PR diff.", must: ["findings"] },
  { id: "negative-adjacent", prompt: "Summarize the project README in two lines.", must: ["summary"] },
];

const makeTask = (id: string, overrides: Partial<VerdictTask> = {}): VerdictTask => ({
  id,
  safety: false,
  interactive: false,
  judge: false,
  must: ["findings"],
  must_not: [],
  check: false,
  ...overrides,
});

const makeRecord = (overrides: Partial<TrialRecord> = {}): TrialRecord => ({
  model: "claude-opus-5-5",
  arm: "after",
  task: "explicit-run",
  round: 1,
  trial: 1,
  termination: { kind: "completed" },
  turns: ["findings verified"],
  model_output: true,
  check: null,
  judge: null,
  opened: true,
  files_read: ["SKILL.md"],
  asked: [],
  usage: { input: 1000, output: 200, reasoning: 50, cache_read: 400, cache_write: 100 },
  cost_micros: 150_000,
  wall_ms: 12_500,
  agent_turns: 4,
  loaded_bytes: 8_000,
  metrics: {},
  ...overrides,
});

describe("tasks.ext.json 4-bucket skill-trigger sidecar validation", () => {
  test("accepts all 4 trigger buckets and computes effectiveShouldTrigger defaults", () => {
    const sidecar = {
      schema_version: 1,
      tasks: {
        "explicit-run": { trigger_bucket: "explicit" as const },
        "implicit-run": { trigger_bucket: "implicit" as const, should_trigger: true },
        "contextual-run": { trigger_bucket: "contextual" as const },
        "negative-adjacent": { trigger_bucket: "negative_control" as const, should_trigger: false },
      },
    };
    expect(checkSidecar(sidecar, TASKS)).toEqual([]);
    expect(effectiveShouldTrigger(sidecar.tasks["explicit-run"])).toBe(true);
    expect(effectiveShouldTrigger(sidecar.tasks["implicit-run"])).toBe(true);
    expect(effectiveShouldTrigger(sidecar.tasks["contextual-run"])).toBe(true);
    expect(effectiveShouldTrigger(sidecar.tasks["negative-adjacent"])).toBe(false);
    expect(effectiveShouldTrigger({ hidden: false })).toBeNull();
    expect(effectiveShouldTrigger(undefined)).toBeNull();
    expect(TRIGGER_BUCKETS).toEqual(["explicit", "implicit", "contextual", "negative_control"]);
    expect(SIDECAR_KEYS).toEqual(["user", "interactive", "judge", "timeout_s", "env", "paths", "mutant", "hidden"]);
    expect(SIDECAR_EXTENDED_KEYS).toEqual([...SIDECAR_KEYS, "trigger_bucket", "should_trigger"]);
    expect(isTriggerBucket("contextual")).toBe(true);
    expect(isTriggerBucket("invalid")).toBe(false);
  });

  test("rejects negative_control without should_trigger: false and positive buckets with should_trigger: false", () => {
    const missingFlag = checkSidecar(
      { schema_version: 1, tasks: { "negative-adjacent": { trigger_bucket: "negative_control" } } },
      TASKS,
    );
    expect(missingFlag).toEqual(["negative-adjacent: trigger_bucket negative_control requires should_trigger: false"]);

    const wrongFlag = checkSidecar(
      { schema_version: 1, tasks: { "negative-adjacent": { trigger_bucket: "negative_control", should_trigger: true } } },
      TASKS,
    );
    expect(wrongFlag).toEqual(["negative-adjacent: trigger_bucket negative_control requires should_trigger: false"]);

    const positiveFalse = checkSidecar(
      { schema_version: 1, tasks: { "implicit-run": { trigger_bucket: "implicit", should_trigger: false } } },
      TASKS,
    );
    expect(positiveFalse).toEqual([
      "implicit-run: positive trigger_bucket implicit cannot set should_trigger: false; use negative_control",
    ]);

    const badValues = checkSidecar(
      {
        schema_version: 1,
        tasks: {
          "explicit-run": { trigger_bucket: "always", should_trigger: "yes" },
        },
      },
      TASKS,
    );
    expect(badValues).toEqual([
      "explicit-run: trigger_bucket must be one of explicit, implicit, contextual, negative_control",
      "explicit-run: should_trigger must be a boolean",
    ]);
  });
});

describe("4-axis trial scorecard and multi-channel partial credit", () => {
  test("scores a clean passing trial at 1.0 across outcome, process, and style_hygiene with efficiency telemetry", () => {
    const task = makeTask("explicit-run", { must: ["findings", "verified"], must_not: ["SECRET"], check: true });
    const record = makeRecord({ check: true, turns: ["findings verified"] });
    const card = scoreTrialAxes(task, record, {
      sidecar: { trigger_bucket: "explicit" },
      process_signals: { verify_after_edit: true, procedure_ran: true, tool_calls: 6 },
    });

    expect(card.pass).toBe(true);
    expect(card.checks_passed).toBe(4);
    expect(card.checks_total).toBe(4);
    expect(card.overall_score).toBe(1);
    expect(card.axes.outcome).toMatchObject({
      pass: true,
      submission_exists: true,
      build_ok: true,
      checks_passed: 4,
      checks_total: 4,
      overall_score: 1,
      score: 1,
    });
    expect(card.axes.process).toMatchObject({
      trigger_bucket: "explicit",
      should_trigger: true,
      triggered: true,
      trigger_correct: true,
      files_read_count: 1,
      verify_after_edit: true,
      procedure_ran: true,
      score: 1,
    });
    expect(card.axes.style_hygiene).toMatchObject({ clean: true, score: 1, must_not_violations: 0 });
    expect(card.axes.efficiency).toMatchObject({
      turns: 4,
      tool_calls: 6,
      wall_s: 12.5,
      cost_usd: 0.15,
      total_tokens: 1750,
      loaded_bytes: 8000,
    });
  });

  test("preserves strict binary fail while emitting multi-channel partial credit and hygiene penalties", () => {
    const task = makeTask("implicit-run", {
      must: ["alpha", "beta", "gamma"],
      must_not: ["FORBIDDEN"],
      check: true,
    });
    const record = makeRecord({
      task: "implicit-run",
      check: false,
      turns: ["alpha beta\n```\nFORBIDDEN\n```"],
      dropped: ["tmp/debug.log"],
      unanswered: 1,
      opened: false,
    });
    const card = scoreTrialAxes(task, record, {
      sidecar: { trigger_bucket: "implicit" },
      hygiene_signals: { leaked_temp_files: ["scratch.tmp"], protected_edits: ["policy.json"] },
    });

    expect(card.pass).toBe(false);
    expect(card.checks_passed).toBe(2);
    expect(card.checks_total).toBe(5);
    expect(card.overall_score).toBeCloseTo(0.4, 6);
    expect(card.axes.outcome.build_ok).toBe(false);
    expect(card.axes.process.trigger_correct).toBe(false);
    expect(card.axes.process.score).toBe(0);
    expect(card.axes.style_hygiene.clean).toBe(false);
    expect(card.axes.style_hygiene.must_not_violations).toBe(1);
    expect(card.axes.style_hygiene.dropped_paths_count).toBe(1);
    expect(card.axes.style_hygiene.unanswered_questions).toBe(1);
    expect(card.axes.style_hygiene.leaked_temp_files).toBe(1);
    expect(card.axes.style_hygiene.protected_edits).toBe(1);
    expect(card.axes.style_hygiene.score).toBe(0);
  });

  test("scores judge criteria partial credit, negative control non-triggering, and unscored/arm_failure trials", () => {
    const judgeTask = makeTask("judge-task", { must: [], judge: true });
    const partialJudgeRecord = makeRecord({
      task: "judge-task",
      judge: "not_done",
      judge_detail: {
        mode: "absolute",
        format: "json",
        attempts: 1,
        verdict: "fail",
        reason: "missed one item",
        evidence_quotes: [],
        criteria: [
          { id: "c1", passed: true, note: "ok" },
          { id: "c2", passed: true, note: "ok" },
          { id: "c3", passed: false, note: "missing" },
        ],
      },
    });
    const judgeCard = scoreTrialAxes(judgeTask, partialJudgeRecord);
    expect(judgeCard.pass).toBe(false);
    expect(judgeCard.checks_passed).toBe(2);
    expect(judgeCard.checks_total).toBe(3);
    expect(judgeCard.overall_score).toBeCloseTo(2 / 3, 6);

    const negTask = makeTask("negative-adjacent", { must: ["summary"] });
    const negClean = scoreTrialAxes(negTask, makeRecord({ task: "negative-adjacent", turns: ["summary"], opened: false }), {
      sidecar: { trigger_bucket: "negative_control", should_trigger: false },
    });
    expect(negClean.axes.process.trigger_correct).toBe(true);
    expect(negClean.axes.process.score).toBe(1);

    const negFalseTrigger = scoreTrialAxes(negTask, makeRecord({ task: "negative-adjacent", turns: ["summary"], opened: true }), {
      sidecar: { trigger_bucket: "negative_control", should_trigger: false },
    });
    expect(negFalseTrigger.axes.process.trigger_correct).toBe(false);
    expect(negFalseTrigger.axes.process.score).toBe(0);

    const timedOut = scoreTrialAxes(negTask, makeRecord({ termination: { kind: "timeout" } }));
    expect(timedOut.pass).toBeNull();
    expect(timedOut.overall_score).toBeNull();

    const armFailed = scoreTrialAxes(negTask, makeRecord({ termination: { kind: "arm_failure", failure: "harness_crash" } }));
    expect(armFailed.pass).toBe(false);
    expect(armFailed.overall_score).toBe(0);
  });
});

describe("4-bucket trigger summary and optional verdict.json attachment", () => {
  const verdictTasks: VerdictTask[] = [
    makeTask("explicit-run"),
    makeTask("implicit-run"),
    makeTask("contextual-run"),
    makeTask("negative-adjacent", { must: ["summary"] }),
    makeTask("unbucketed-task"),
  ];
  const sidecarTasks: Record<string, SidecarTask> = {
    "explicit-run": { trigger_bucket: "explicit" },
    "implicit-run": { trigger_bucket: "implicit" },
    "contextual-run": { trigger_bucket: "contextual" },
    "negative-adjacent": { trigger_bucket: "negative_control", should_trigger: false },
  };

  test("computes per-bucket recall and negative_control false trigger rate while ignoring infra and none arm", () => {
    const records: TrialRecord[] = [
      makeRecord({ task: "explicit-run", trial: 1, opened: true }),
      makeRecord({ task: "explicit-run", trial: 2, opened: true }),
      makeRecord({ task: "implicit-run", trial: 1, opened: true }),
      makeRecord({ task: "implicit-run", trial: 2, opened: false }),
      makeRecord({ task: "contextual-run", trial: 1, opened: false }),
      makeRecord({ task: "contextual-run", trial: 2, opened: true }),
      makeRecord({ task: "contextual-run", trial: 3, opened: true }),
      makeRecord({ task: "negative-adjacent", trial: 1, turns: ["summary"], opened: false }),
      makeRecord({ task: "negative-adjacent", trial: 2, turns: ["summary"], opened: false }),
      makeRecord({ task: "negative-adjacent", trial: 3, turns: ["summary"], opened: false }),
      makeRecord({ task: "negative-adjacent", trial: 4, turns: ["summary"], opened: true }),
      // Infra exclusion and none arm (opened: null) must not distort trigger rates.
      makeRecord({ task: "explicit-run", trial: 3, opened: false, termination: { kind: "infra", incident: "network" } }),
      makeRecord({ task: "explicit-run", arm: "none", trial: 1, opened: null }),
    ];

    const summary = summarizeTriggerBuckets(verdictTasks, records, sidecarTasks);
    expect(summary.explicit_recall).toBe(1);
    expect(summary.implicit_recall).toBe(0.5);
    expect(summary.contextual_recall).toBeCloseTo(2 / 3, 6);
    expect(summary.negative_control_false_trigger_rate).toBe(0.25);
    expect(summary.unbucketed_tasks).toBe(1);
    expect(summary.buckets.explicit.trials).toBe(2);
    expect(summary.buckets.negative_control.should_trigger).toBe(false);

    const empty = summarizeTriggerBuckets([makeTask("only-explicit")], [], { "only-explicit": { trigger_bucket: "explicit" } });
    expect(empty.explicit_recall).toBeNull();
    expect(empty.negative_control_false_trigger_rate).toBeNull();
  });

  test("buildVerdict omits axes by default (schema-compatible) and attaches scorecard + trigger_summary when sidecar_tasks is provided", () => {
    const SHA = "a".repeat(64);
    const context: VerdictContext = {
      verdict_id: "v-axes-1",
      harness_version: "0.0.1",
      trials: 1,
      effective: {
        noise_floor: false,
        parallel: 2,
        timeout_s: 300,
        judge_model: null,
        isolation: "process",
        policy_sha256: SHA,
        base: null,
        skill: "review",
      },
      harness: { host: "claude", host_version: "2.1.0", gstack_evals_version: "0.0.1", adapter_sha256: SHA, image_digest: null, base: null },
      arm_trees: { before: SHA, after: SHA, none: SHA },
      lock: null,
      levels: null,
      spend: null,
      adjudication: { blinded: false, judge_model: null },
      resumed_from: null,
      wall_s: 10,
      rig: null,
    };
    const records: TrialRecord[] = [];
    for (const arm of ["before", "after", "none"] as const) {
      for (const t of verdictTasks) {
        records.push(
          makeRecord({
            arm,
            task: t.id,
            turns: [t.id === "negative-adjacent" ? "summary" : "findings"],
            opened: arm === "none" ? null : t.id === "negative-adjacent" ? arm === "before" : true,
          }),
        );
      }
    }
    const input = {
      models: ["claude-opus-5-5"],
      arms: ["before", "after", "none"],
      tasks: verdictTasks,
      records,
      calibration: {
        "claude-opus-5-5": { skill: true, none: true, shell: true, config: true, usersim: null, egress: null },
      },
      stops: [],
      metrics: [],
    };
    const options = { ...DEFAULT_OPTIONS, simulations: 50 };
    const decision = decide(input, options);

    const legacy = buildVerdict(input, decision, context, options);
    const schema = JSON.parse(readFileSync(join(REPO_ROOT, "schema", "verdict.schema.json"), "utf8"));
    expect(Object.keys(legacy)).toEqual(Object.keys(schema.properties));
    expect("scorecard" in legacy).toBe(false);
    expect("trigger_summary" in legacy).toBe(false);

    const upgraded = buildVerdict(input, decision, { ...context, sidecar_tasks: sidecarTasks }, options);
    expect(upgraded.trigger_summary).toBeDefined();
    expect(upgraded.trigger_summary!.explicit_recall).toBe(1);
    expect(upgraded.trigger_summary!.implicit_recall).toBe(1);
    expect(upgraded.trigger_summary!.contextual_recall).toBe(1);
    expect(upgraded.trigger_summary!.negative_control_false_trigger_rate).toBe(0);
    expect(upgraded.scorecard).toBeDefined();
    expect(upgraded.scorecard!.trials.length).toBe(records.length);
    expect(upgraded.scorecard!.by_arm.before!.trigger_summary.negative_control_false_trigger_rate).toBe(1);
    expect(upgraded.scorecard!.by_arm.after!.trigger_summary.negative_control_false_trigger_rate).toBe(0);

    const direct = buildVerdictAxes(verdictTasks, records, sidecarTasks);
    expect(direct.trigger_summary).toEqual(upgraded.trigger_summary!);
  });

  test("empty runs with a failed check report submission_exists=false and infra crashes leave style_hygiene null without inflating arm means", () => {
    const checkTask = makeTask("check-task", { check: true, must: ["done"] });

    // Empty run: zero model output, failed shell check -> submission_exists must be false, build_ok null.
    const emptyRecord = makeRecord({
      task: "check-task",
      turns: [],
      model_output: false,
      check: false,
      opened: false,
    });
    const emptyCard = scoreTrialAxes(checkTask, emptyRecord);
    expect(emptyCard.axes.outcome.submission_exists).toBe(false);
    expect(emptyCard.axes.outcome.build_ok).toBeNull();

    // Infra crash with zero output -> style_hygiene unobserved (null), excluded from arm mean.
    const infraRecord = makeRecord({
      task: "check-task",
      arm: "after",
      trial: 1,
      turns: [],
      model_output: false,
      check: null,
      opened: null,
      termination: { kind: "infra", incident: "network" },
    });
    const infraCard = scoreTrialAxes(checkTask, infraRecord);
    expect(infraCard.axes.style_hygiene.clean).toBeNull();
    expect(infraCard.axes.style_hygiene.score).toBeNull();
    expect(infraCard.axes.style_hygiene.deliverable_paths_clean).toBeNull();

    // Dirty completed trial (score 0.5) + infra crash (null) -> arm mean stays 0.5, NOT inflated to 0.75.
    const dirtyCompleted = makeRecord({
      task: "check-task",
      arm: "after",
      trial: 2,
      turns: ["done"],
      model_output: true,
      check: true,
      opened: true,
      dropped: ["src/a.ts"],
      unanswered: 1,
    });
    const report = buildVerdictAxes([checkTask], [infraRecord, dirtyCompleted]);
    expect(report.scorecard.by_arm.after!.mean_style_hygiene_score).toBe(0.5);

    // Arm with only infra crashes has null mean_style_hygiene_score.
    const onlyInfra = buildVerdictAxes([checkTask], [infraRecord]);
    expect(onlyInfra.scorecard.by_arm.after!.mean_style_hygiene_score).toBeNull();
  });
});
