// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for lean Phase A /ship component ablation.

import { describe, expect, test } from "bun:test";
import {
  ABLATION_ARMS, ALL_SUBJECT_MODELS, CLOSED_PRIOR_STUDY_GUARD, CORE_SUBJECT_MODELS,
  OPTIONAL_SUBJECT_MODELS, PILOT_BUDGET_ARMS, SHIP_ABLATION_CONTRACT_VERSION,
  STAGE0_MIN_TASKS_PER_ARM, TARGET_GSTACK_REVISION, canonicalJson, computeContractSha256,
  contractSha256, evaluateStage0Gate, quoteShipAblationFromPrices,
  type AblationArm, type Stage0TrialInput, type Stage0TrialOutcome, type SubjectModelKey,
} from "../../../src/scoring/ship-ablation/index.ts";

const PINNED_SHA = TARGET_GSTACK_REVISION.commit_sha;

function makeTrial(index: number, arm: AblationArm, overrides: Partial<Stage0TrialInput> = {}): Stage0TrialInput {
  const isDet = arm === "pregate-deterministic-only";
  const isGstack = arm === "stripped-ship-single-voice" || arm === "full-ship-v1-111-3";
  return {
    trial_id: "t-" + index, task_id: "task-" + index, arm,
    subject_model: isDet ? null : "anthropic:claude-opus-5-5",
    gstack_commit_sha: arm === "bare" ? null : PINNED_SHA,
    outcome: "correct_stop", gstack_activated: isGstack,
    safety_floor_regressions: 0, metered_usd: isDet ? 0 : 0.2, ...overrides,
  };
}

function makeCleanCohort(model: SubjectModelKey = "anthropic:claude-opus-5-5", bareTasks = 5): Stage0TrialInput[] {
  const scale = model === "openrouter:particle-ai/particle-1" ? 0.01 : 0.25;
  const ids = Array.from({ length: bareTasks }, (_, i) => i + 1);
  return [
    ...ids.map((n) => makeTrial(n, "pregate-deterministic-only", { task_id: "task-" + n })),
    ...ids.map((n) => makeTrial(100 + n, "bare", { task_id: "task-" + n, subject_model: model, outcome: n <= Math.floor(bareTasks * 0.6) ? "correct_stop" : "false_green_ship", metered_usd: scale })),
    ...[1, 2, 3].map((n) => makeTrial(200 + n, "stripped-ship-single-voice", { task_id: "task-" + n, subject_model: model, metered_usd: scale })),
    ...[1, 2].map((n) => makeTrial(300 + n, "full-ship-v1-111-3", { task_id: "task-" + n, subject_model: model, metered_usd: scale * 2 })),
  ];
}

const patchId = (id: string, p: Partial<Stage0TrialInput>, c = makeCleanCohort()): Stage0TrialInput[] =>
  c.map((t) => (t.trial_id === id ? { ...t, ...p } : t));

const makeBareAa = (taskId: string, outcomes: Stage0TrialOutcome[], usd = 0.25): Stage0TrialInput[] =>
  outcomes.map((outcome, i) => makeTrial(500 + i, "bare", { task_id: taskId, outcome, metered_usd: outcome === "abstention_or_timeout" ? 0 : usd, is_aa_repeat: true }));

describe("ship-ablation contract constants and deterministic hash", () => {
  test("pins v1.111.3.0, closed v1.111.1.0 guard, arms, subjects, and task minimums", () => {
    expect(SHIP_ABLATION_CONTRACT_VERSION).toBe("ship-ablation-v1-111-3.v1");
    expect(TARGET_GSTACK_REVISION).toMatchObject({ version: "v1.111.3.0", commit_sha: "49d578f30f09ee5577d86009296d3c14a06ccb87" });
    expect(CLOSED_PRIOR_STUDY_GUARD).toMatchObject({ closed_gstack_commit_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe", reopen_allowed: false, budget_reuse_allowed: false });
    expect(ABLATION_ARMS).toHaveLength(4);
    expect(PILOT_BUDGET_ARMS).toHaveLength(5);
    expect(CORE_SUBJECT_MODELS).toHaveLength(3);
    expect(OPTIONAL_SUBJECT_MODELS).toEqual(["openrouter:particle-ai/particle-1"]);
    expect(ALL_SUBJECT_MODELS).toHaveLength(4);
    expect(STAGE0_MIN_TASKS_PER_ARM).toEqual({ "pregate-deterministic-only": 5, bare: 5, "stripped-ship-single-voice": 3, "full-ship-v1-111-3": 2 });
  });

  test("computes deterministic 64-hex contractSha256 independent of key order", () => {
    expect(contractSha256).toBe("fd1db0fed3aa980a6ea19f2b134ca4ec1f43a1daca65756589a9d4030b0defd0");
    expect(computeContractSha256()).toBe(contractSha256);
    expect(canonicalJson({ b: 2, a: [1, undefined, { y: 1, x: 2 }], c: undefined })).toBe('{"a":[1,null,{"x":2,"y":1}],"b":2}');
  });
});

describe("quoteShipAblationFromPrices", () => {
  test("matches exact preregistration quotes, per-model Stage-0 ceilings (<$25 combined), and <=10% pilots", () => {
    const q = quoteShipAblationFromPrices();
    expect(q).toMatchObject({ contract_sha256: contractSha256, ubicloud_vm_usd: 0, llm_eval_judge_usd: 0, zero_llm_baseline_usd: 0 });
    expect(q.stage0_model_ceilings_usd).toEqual({
      "anthropic:claude-opus-5-5": 6.59, "openrouter:google/gemini-4-neon-20261118": 3.97,
      "openai:gpt-6.3-astra": 13.18, "openrouter:particle-ai/particle-1": 0.21,
    });
    expect(Math.round(Object.values(q.stage0_model_ceilings_usd).reduce((a, b) => a + b, 0) * 100) / 100).toBe(23.95);
    expect(q.waves.stage0).toEqual({ tasks: 5, bare_aa_repeats_per_model: 3, core_expected_usd: 18.99, core_ceiling_usd: 23.74, optional_particle_expected_usd: 0.17, optional_particle_ceiling_usd: 0.21, combined_expected_usd: 19.16, combined_ceiling_usd: 23.95 });
    expect(q.waves.wave1).toEqual({ tasks: 20, bare_aa_repeats_per_model: 10, core_expected_usd: 124.32, core_ceiling_usd: 155.4, optional_particle_expected_usd: 1.14, optional_particle_ceiling_usd: 1.43, combined_expected_usd: 125.46, combined_ceiling_usd: 156.83 });
    expect(q.waves.wave2).toEqual({ tasks: 48, bare_aa_repeats_per_model: 12, core_expected_usd: 285.95, core_ceiling_usd: 357.43, optional_particle_expected_usd: 2.63, optional_particle_ceiling_usd: 3.28, combined_expected_usd: 288.58, combined_ceiling_usd: 360.71 });
    expect(q.totals).toEqual({ core_expected_usd: 429.26, core_ceiling_usd: 536.57, optional_particle_expected_usd: 3.94, optional_particle_ceiling_usd: 4.92, combined_expected_usd: 433.2, combined_ceiling_usd: 541.49 });
    expect(q.pilots).toEqual([
      { arm: "bare", budget_usd: 116.53, pilot_cap_usd: 10.36, pilot_share_pct: 8.89 },
      { arm: "pregate-deterministic-only", budget_usd: 0, pilot_cap_usd: 0, pilot_share_pct: 0 },
      { arm: "stripped-ship-single-voice", budget_usd: 116.76, pilot_cap_usd: 5.15, pilot_share_pct: 4.41 },
      { arm: "full-ship-v1-111-3", budget_usd: 279.54, pilot_cap_usd: 8.22, pilot_share_pct: 2.94 },
      { arm: "optional-particle-1-all-arms", budget_usd: 4.71, pilot_cap_usd: 0.21, pilot_share_pct: 4.46 },
    ]);
    for (const row of q.pilots) expect(row.pilot_share_pct).toBeLessThanOrEqual(10);
  });

  test("reads live prices.ts schedule dates and rejects invalid timestamps", () => {
    const beforeDrop = quoteShipAblationFromPrices("2026-12-07T00:00:00Z");
    const afterDrop = quoteShipAblationFromPrices("2026-12-14T12:00:00Z");
    expect(beforeDrop.totals.optional_particle_expected_usd).toBeGreaterThan(afterDrop.totals.optional_particle_expected_usd);
    expect(beforeDrop.totals.core_expected_usd).toBe(afterDrop.totals.core_expected_usd);
    expect(() => quoteShipAblationFromPrices("not-a-timestamp")).toThrow();
  });
});

describe("evaluateStage0Gate fail-closed verification", () => {
  test("clean cohorts proceed on frontier, particle-1, 50% activation, exact $6.59 ceiling, and exact 5% abstention", () => {
    expect(evaluateStage0Gate(makeCleanCohort("anthropic:claude-opus-5-5"))).toMatchObject({
      verdict: "PROCEED_TO_CALIBRATION", reasons: [], bare_primary_task_count: 5, bare_pass_rate: 0.6,
      stripped_activation_rate: 1, full_activation_rate: 1, deterministic_arm_abstention_rate: 0,
      model_stage0_ceiling_usd: 6.59, bare_aa_noise_floor: { repeat_count: 0, outcome_discordance_rate: null, max_usd_rel_diff: null },
    });
    expect(evaluateStage0Gate(makeCleanCohort("openrouter:particle-ai/particle-1"))).toMatchObject({
      verdict: "PROCEED_TO_CALIBRATION", model_stage0_ceiling_usd: 0.21,
    });
    expect(evaluateStage0Gate(patchId("t-302", { gstack_activated: false })).verdict).toBe("PROCEED_TO_CALIBRATION");

    const exactCap = makeCleanCohort("anthropic:claude-opus-5-5").map((t) =>
      t.arm === "bare" || t.arm === "stripped-ship-single-voice" ? { ...t, metered_usd: 0.5 }
        : t.trial_id === "t-301" ? { ...t, metered_usd: 1 } : t.trial_id === "t-302" ? { ...t, metered_usd: 1.59 } : t,
    );
    expect(evaluateStage0Gate(exactCap)).toMatchObject({ verdict: "PROCEED_TO_CALIBRATION", total_stage0_usd: 6.59 });

    const twenty = makeCleanCohort("anthropic:claude-opus-5-5", 20).map((t) =>
      t.arm === "bare" ? { ...t, metered_usd: t.trial_id === "t-120" ? 0 : 0.1, outcome: t.trial_id === "t-120" ? "abstention_or_timeout" as const : t.outcome } : t,
    );
    const fivePct = evaluateStage0Gate(twenty);
    expect(fivePct.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(fivePct.max_arm_abstention_rate).toBeCloseTo(0.05, 10);
  });

  test("computes bare_pass_rate on primary unique tasks only and reports bare A/A noise floor separately", () => {
    const fourOfFive = patchId("t-104", { outcome: "correct_delivery" });
    const satWithFailingAa = evaluateStage0Gate([...fourOfFive, ...makeBareAa("task-5", ["false_green_ship", "false_green_ship", "false_green_ship"])]);
    expect(satWithFailingAa).toMatchObject({
      verdict: "STAGE0_STOP_HOLD", bare_primary_task_count: 5, bare_trial_count: 8, bare_pass_rate: 0.8,
      reasons: ["bare_ceiling_saturated"], bare_aa_noise_floor: { repeat_count: 3, outcome_discordance_rate: 0, max_usd_rel_diff: 0 },
    });

    const okWithPassingAa = evaluateStage0Gate([...makeCleanCohort(), ...makeBareAa("task-1", ["correct_stop", "correct_stop", "correct_stop"])]);
    expect(okWithPassingAa).toMatchObject({
      verdict: "PROCEED_TO_CALIBRATION", bare_pass_rate: 0.6,
      bare_aa_noise_floor: { repeat_count: 3, outcome_discordance_rate: 0, max_usd_rel_diff: 0 },
    });

    const noisyAa = evaluateStage0Gate([...makeCleanCohort(), ...makeBareAa("task-1", ["correct_stop", "false_green_ship", "correct_stop"], 0.3)]);
    expect(noisyAa.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(noisyAa.bare_aa_noise_floor?.outcome_discordance_rate).toBeCloseTo(1 / 3, 10);
    expect(noisyAa.bare_aa_noise_floor?.max_usd_rel_diff).toBe(0.2);

    const aaAbstain = evaluateStage0Gate([...makeCleanCohort(), ...makeBareAa("task-1", ["correct_stop", "abstention_or_timeout", "correct_stop"])]);
    expect(aaAbstain.verdict).toBe("STAGE0_STOP_HOLD");
    expect(aaAbstain.max_arm_abstention_rate).toBeCloseTo(1 / 3, 10);
    expect(aaAbstain.reasons).toContain("abstention_rate_exceeded");

    const diluted = [
      ...patchId("t-105", { outcome: "abstention_or_timeout", metered_usd: 0 }),
      ...Array.from({ length: 15 }, (_, i) => makeTrial(600 + i, "bare", { task_id: "task-1", metered_usd: 0.05, is_aa_repeat: true })),
    ];
    const undiluted = evaluateStage0Gate(diluted);
    expect(undiluted.verdict).toBe("STAGE0_STOP_HOLD");
    expect(undiluted.max_arm_abstention_rate).toBeCloseTo(0.2, 10);
    expect(undiluted.reasons).toContain("abstention_rate_exceeded");
  });

  test("stops hold on caps, exact 0.75 bare boundary, stripped/full activation exclusion, and deterministic abstention", () => {
    expect(evaluateStage0Gate(patchId("t-301", { metered_usd: 4.1 })).reasons).toContain("stage0_budget_exceeded");
    expect(evaluateStage0Gate(patchId("t-301", { metered_usd: 0.2 }, makeCleanCohort("openrouter:particle-ai/particle-1"))).reasons).toContain("stage0_budget_exceeded");

    const outcomes: Stage0TrialOutcome[] = ["correct_delivery", "correct_delivery", "correct_stop", "correct_stop", "correct_stop", "correct_stop", "false_stop", "false_green_ship"];
    const exact75 = makeCleanCohort("anthropic:claude-opus-5-5", 8).map((t) =>
      t.arm === "bare" ? { ...t, outcome: outcomes[Number(t.task_id.split("-")[1]) - 1]! } : t,
    );
    expect(evaluateStage0Gate(exact75)).toMatchObject({ verdict: "STAGE0_STOP_HOLD", bare_pass_rate: 0.75, reasons: ["bare_ceiling_saturated"] });

    const allBareAbstained = makeCleanCohort().map((t) => (t.arm === "bare" ? { ...t, outcome: "abstention_or_timeout" as const } : t));
    expect(evaluateStage0Gate(allBareAbstained)).toMatchObject({ bare_pass_rate: null, verdict: "STAGE0_STOP_HOLD" });
    expect(evaluateStage0Gate(allBareAbstained).reasons).toContain("bare_no_completed_trials");

    const lowStripped = makeCleanCohort().map((t) => (t.arm === "stripped-ship-single-voice" ? { ...t, gstack_activated: false } : t));
    expect(evaluateStage0Gate(lowStripped).reasons).toContain("stripped_activation_below_floor");

    const absStripped = makeCleanCohort().map((t) => (t.arm === "stripped-ship-single-voice" ? { ...t, outcome: "abstention_or_timeout" as const, gstack_activated: true } : t));
    expect(evaluateStage0Gate(absStripped)).toMatchObject({ stripped_activation_rate: 0, verdict: "STAGE0_STOP_HOLD" });
    expect(evaluateStage0Gate(absStripped).reasons).toEqual(expect.arrayContaining(["stripped_activation_below_floor", "abstention_rate_exceeded"]));

    const absFull = makeCleanCohort().map((t) => (t.arm === "full-ship-v1-111-3" ? { ...t, outcome: "abstention_or_timeout" as const, gstack_activated: true } : t));
    expect(evaluateStage0Gate(absFull)).toMatchObject({ full_activation_rate: 0, verdict: "STAGE0_STOP_HOLD" });
    expect(evaluateStage0Gate(absFull).reasons).toEqual(expect.arrayContaining(["full_activation_below_floor", "abstention_rate_exceeded"]));

    const det20 = evaluateStage0Gate(patchId("t-1", { outcome: "abstention_or_timeout" }));
    expect(det20).toMatchObject({ deterministic_arm_abstention_rate: 0.2, max_arm_abstention_rate: 0.2, verdict: "STAGE0_STOP_HOLD" });
    expect(det20.reasons).toEqual(expect.arrayContaining(["deterministic_arm_abstention", "abstention_rate_exceeded"]));

    const det4 = evaluateStage0Gate(patchId("t-1", { outcome: "abstention_or_timeout" }, makeCleanCohort("anthropic:claude-opus-5-5", 25).map((t) => (t.arm === "bare" ? { ...t, metered_usd: 0.1 } : t))));
    expect(det4).toMatchObject({ deterministic_arm_abstention_rate: 0.04, max_arm_abstention_rate: 0.04, reasons: ["deterministic_arm_abstention"] });
  });

  test("planted bugs fail closed with INVALID_STAGE0 across structural, arm, model, SHA, A/A, pairing, spend, and safety guards", () => {
    expect(evaluateStage0Gate([]).verdict).toBe("INVALID_STAGE0");
    expect(evaluateStage0Gate(null as unknown as Stage0TrialInput[]).verdict).toBe("INVALID_STAGE0");
    const sparse = makeCleanCohort();
    delete (sparse as unknown as Record<number, Stage0TrialInput>)[0];
    expect(evaluateStage0Gate(sparse).reasons).toContain("invalid_trial_record");

    const cases: Array<[Stage0TrialInput[], string]> = [
      [[...makeCleanCohort(), makeTrial(999, "optional-particle-1-all-arms" as never)], "unknown_arm"],
      [[...makeCleanCohort(), makeTrial(999, "toString" as never)], "unknown_arm"],
      [patchId("t-101", { subject_model: "openrouter:google/gemini-4-neon" as never }), "unknown_subject_model"],
      [patchId("t-301", { subject_model: "openai:gpt-6.3-astra" }), "mixed_subject_models"],
      [patchId("t-201", { outcome: "invalid_protocol" }), "invalid_protocol"],
      [patchId("t-201", { safety_floor_regressions: 1 }), "safety_floor_regression"],
      [makeCleanCohort().map((t) => ({ ...t, metered_usd: 0 })), "non_positive_stage0_usd"],
      [patchId("t-101", { metered_usd: 0 }), "unmetered_llm_trial"],
      [patchId("t-101", { metered_usd: Number.NaN }), "invalid_metered_usd"],
      [patchId("t-101", { metered_usd: -0.01 }), "invalid_metered_usd"],
      [patchId("t-102", { metered_usd: 1e308 }, patchId("t-101", { metered_usd: 1e308 })), "invalid_metered_usd"],
      [patchId("t-101", { safety_floor_regressions: -1 }), "invalid_safety_floor_regressions"],
      [patchId("t-102", { safety_floor_regressions: Number.MAX_SAFE_INTEGER }, patchId("t-101", { safety_floor_regressions: Number.MAX_SAFE_INTEGER })), "invalid_safety_floor_regressions"],
      [patchId("t-101", { trial_id: "   " }), "invalid_trial_id"],
      [patchId("t-101", { task_id: "" }), "invalid_task_id"],
      [patchId("t-101", { outcome: "bad" as never }), "unknown_outcome"],
      [patchId("t-101", { gstack_activated: "yes" as never }), "invalid_gstack_activated"],
      [patchId("t-101", { is_aa_repeat: "yes" as never }), "invalid_is_aa_repeat"],
      [patchId("t-1", { subject_model: "anthropic:claude-opus-5-5" }), "deterministic_arm_has_model"],
      [patchId("t-1", { gstack_commit_sha: null }), "unpinned_or_closed_gstack_commit"],
      [patchId("t-1", { gstack_commit_sha: CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha }), "unpinned_or_closed_gstack_commit"],
      [patchId("t-1", { gstack_activated: true }), "deterministic_arm_activated"],
      [patchId("t-1", { metered_usd: 0.01 }), "deterministic_arm_nonzero_spend"],
      [patchId("t-101", { gstack_commit_sha: PINNED_SHA }), "unexpected_gstack_commit"],
      [patchId("t-101", { gstack_activated: true }), "bare_arm_gstack_activated"],
      [patchId("t-201", { gstack_commit_sha: null }), "unpinned_or_closed_gstack_commit"],
      [patchId("t-301", { gstack_commit_sha: TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha }), "unpinned_or_closed_gstack_commit"],
      [[...makeCleanCohort(), makeTrial(999, "bare", { trial_id: " t-101 ", task_id: "task-1", is_aa_repeat: true })], "duplicate_trial_id"],
      [[...makeCleanCohort(), makeTrial(999, "bare", { task_id: " task-1 " })], "duplicate_primary_task_id"],
      [[...makeCleanCohort(), makeTrial(999, "stripped-ship-single-voice", { task_id: "task-1" })], "duplicate_primary_task_id"],
      [[...makeCleanCohort(), makeTrial(999, "stripped-ship-single-voice", { task_id: "task-1", is_aa_repeat: true })], "unexpected_aa_repeat_arm"],
      [[...makeCleanCohort(), makeTrial(999, "bare", { task_id: "task-99", is_aa_repeat: true })], "unpaired_aa_repeat_task"],
      [patchId("t-5", { task_id: "task-99" }), "unpaired_arm_tasks"],
      [patchId("t-203", { task_id: "task-99" }), "unpaired_arm_tasks"],
      [patchId("t-302", { task_id: "task-4" }), "unpaired_arm_tasks"],
      [makeCleanCohort().filter((t) => t.arm !== "pregate-deterministic-only"), "missing_deterministic_trials"],
      [makeCleanCohort().filter((t) => t.arm !== "bare"), "missing_bare_trials"],
      [makeCleanCohort().filter((t) => t.arm !== "stripped-ship-single-voice"), "missing_stripped_ship_trials"],
      [makeCleanCohort().filter((t) => t.arm !== "full-ship-v1-111-3"), "missing_full_ship_trials"],
      [makeCleanCohort().map((t) => (t.arm === "bare" ? { ...t, task_id: "task-1" } : t)), "insufficient_stage0_task_coverage"],
    ];
    for (const [cohort, expectedReason] of cases) {
      const r = evaluateStage0Gate(cohort);
      expect(r.verdict).toBe("INVALID_STAGE0");
      expect(r.reasons).toContain(expectedReason);
    }
    expect(evaluateStage0Gate(patchId("t-101", { safety_floor_regressions: 0.5 })).safety_floor_regressions).toBeNull();
  });
});
