// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for lean Phase A /ship component ablation.

import { describe, expect, test } from "bun:test";
import {
  ABLATION_ARMS, ALL_SUBJECT_MODELS, CLOSED_PRIOR_STUDY_GUARD, CORE_SUBJECT_MODELS,
  OPTIONAL_SUBJECT_MODELS, PILOT_BUDGET_ARMS, SHIP_ABLATION_CONTRACT_VERSION,
  STAGE0_MIN_TASKS_PER_ARM, TARGET_GSTACK_REVISION, canonicalJson, computeContractSha256,
  contractSha256, evaluateStage0Gate, quoteShipAblationFromPrices,
  type AblationArm, type Stage0TrialInput, type SubjectModelKey,
} from "../../../src/scoring/ship-ablation/index.ts";

const PINNED_SHA = TARGET_GSTACK_REVISION.commit_sha;

function makeTrial(index: number, arm: AblationArm, overrides: Partial<Stage0TrialInput> = {}): Stage0TrialInput {
  const isDet = arm === "pregate-deterministic-only";
  const isGstack = arm === "stripped-ship-single-voice" || arm === "full-ship-v1-111-3";
  return {
    trial_id: "t-" + index, task_id: "task-" + index, arm,
    subject_model: isDet ? null : "anthropic:claude-opus-5-5",
    gstack_commit_sha: isGstack ? PINNED_SHA : null,
    outcome: "correct_stop", gstack_activated: isGstack,
    safety_floor_regressions: 0, metered_usd: isDet ? 0 : 0.2, ...overrides,
  };
}

function makeCleanCohort(model: SubjectModelKey = "anthropic:claude-opus-5-5"): Stage0TrialInput[] {
  const scale = model === "openrouter:particle-ai/particle-1" ? 0.01 : 0.25;
  const det = [1, 2, 3, 4, 5].map((n) => makeTrial(n, "pregate-deterministic-only", { task_id: "task-" + n }));
  const bare = [1, 2, 3, 4, 5].map((n) =>
    makeTrial(10 + n, "bare", {
      task_id: "task-" + n, subject_model: model,
      outcome: n <= 3 ? "correct_stop" : "false_green_ship", metered_usd: scale,
    }),
  );
  const stripped = [1, 2, 3].map((n) =>
    makeTrial(20 + n, "stripped-ship-single-voice", { task_id: "task-" + n, subject_model: model, metered_usd: scale }),
  );
  const full = [1, 2].map((n) =>
    makeTrial(30 + n, "full-ship-v1-111-3", { task_id: "task-" + n, subject_model: model, metered_usd: scale * 2 }),
  );
  return [...det, ...bare, ...stripped, ...full];
}

describe("ship-ablation contract constants and deterministic hash", () => {
  test("pins v1.111.3.0, closed v1.111.1.0 guard, arms, subjects, and task minimums", () => {
    expect(SHIP_ABLATION_CONTRACT_VERSION).toBe("ship-ablation-v1-111-3.v1");
    expect(TARGET_GSTACK_REVISION.version).toBe("v1.111.3.0");
    expect(TARGET_GSTACK_REVISION.commit_sha).toBe("49d578f30f09ee5577d86009296d3c14a06ccb87");
    expect(CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha).toBe("2f2e799f262306c130b2c251f99dbd0311b74cbe");
    expect(CLOSED_PRIOR_STUDY_GUARD.reopen_allowed).toBe(false);
    expect(CLOSED_PRIOR_STUDY_GUARD.budget_reuse_allowed).toBe(false);
    expect(ABLATION_ARMS).toHaveLength(4);
    expect(PILOT_BUDGET_ARMS).toHaveLength(5);
    expect(CORE_SUBJECT_MODELS).toHaveLength(3);
    expect(OPTIONAL_SUBJECT_MODELS).toEqual(["openrouter:particle-ai/particle-1"]);
    expect(ALL_SUBJECT_MODELS).toHaveLength(4);
    expect(STAGE0_MIN_TASKS_PER_ARM).toEqual({
      "pregate-deterministic-only": 5, bare: 5, "stripped-ship-single-voice": 3, "full-ship-v1-111-3": 2,
    });
  });

  test("computes deterministic 64-hex contractSha256 independent of key order", () => {
    expect(contractSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(contractSha256).toBe("fd1db0fed3aa980a6ea19f2b134ca4ec1f43a1daca65756589a9d4030b0defd0");
    expect(computeContractSha256()).toBe(contractSha256);
    expect(canonicalJson({ b: 2, a: [1, undefined, { y: 1, x: 2 }], c: undefined })).toBe(
      '{"a":[1,null,{"x":2,"y":1}],"b":2}',
    );
  });
});

describe("quoteShipAblationFromPrices", () => {
  test("matches exact preregistration quotes, per-model Stage-0 ceilings (<$25 combined), and <=10% pilots", () => {
    const q = quoteShipAblationFromPrices();
    expect(q.contract_sha256).toBe(contractSha256);
    expect(q.ubicloud_vm_usd).toBe(0);
    expect(q.llm_eval_judge_usd).toBe(0);
    expect(q.zero_llm_baseline_usd).toBe(0);
    expect(q.stage0_model_ceilings_usd).toEqual({
      "anthropic:claude-opus-5-5": 6.59, "openrouter:google/gemini-4-neon-20261118": 3.97,
      "openai:gpt-6.3-astra": 13.18, "openrouter:particle-ai/particle-1": 0.21,
    });
    const ceilingSum = Object.values(q.stage0_model_ceilings_usd).reduce((a, b) => a + b, 0);
    expect(Math.round(ceilingSum * 100) / 100).toBe(23.95);
    expect(ceilingSum).toBeLessThan(25);
    expect(q.waves.stage0).toEqual({
      tasks: 5, bare_aa_repeats_per_model: 3, core_expected_usd: 18.99, core_ceiling_usd: 23.74,
      optional_particle_expected_usd: 0.17, optional_particle_ceiling_usd: 0.21,
      combined_expected_usd: 19.16, combined_ceiling_usd: 23.95,
    });
    expect(q.waves.wave1).toEqual({
      tasks: 20, bare_aa_repeats_per_model: 10, core_expected_usd: 124.32, core_ceiling_usd: 155.4,
      optional_particle_expected_usd: 1.14, optional_particle_ceiling_usd: 1.43,
      combined_expected_usd: 125.46, combined_ceiling_usd: 156.83,
    });
    expect(q.waves.wave2).toEqual({
      tasks: 48, bare_aa_repeats_per_model: 12, core_expected_usd: 285.95, core_ceiling_usd: 357.43,
      optional_particle_expected_usd: 2.63, optional_particle_ceiling_usd: 3.28,
      combined_expected_usd: 288.58, combined_ceiling_usd: 360.71,
    });
    expect(q.totals).toEqual({
      core_expected_usd: 429.26, core_ceiling_usd: 536.57,
      optional_particle_expected_usd: 3.94, optional_particle_ceiling_usd: 4.92,
      combined_expected_usd: 433.2, combined_ceiling_usd: 541.49,
    });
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
  test("clean cohorts proceed on core frontier model, particle-1, 50% activation, and exact 5% LLM abstention", () => {
    const res = evaluateStage0Gate(makeCleanCohort("anthropic:claude-opus-5-5"));
    expect(res.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(res.reasons).toEqual([]);
    expect(res.bare_pass_rate).toBeCloseTo(0.6, 10);
    expect(res.stripped_activation_rate).toBe(1);
    expect(res.full_activation_rate).toBe(1);
    expect(res.model_stage0_ceiling_usd).toBe(6.59);

    const particleRes = evaluateStage0Gate(makeCleanCohort("openrouter:particle-ai/particle-1"));
    expect(particleRes.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(particleRes.model_stage0_ceiling_usd).toBe(0.21);

    const halfAct = makeCleanCohort().map((t) => (t.trial_id === "t-32" ? { ...t, gstack_activated: false } : t));
    expect(evaluateStage0Gate(halfAct).verdict).toBe("PROCEED_TO_CALIBRATION");

    const extraBare = Array.from({ length: 15 }, (_, i) =>
      makeTrial(100 + i, "bare", {
        task_id: "task-" + ((i % 5) + 1), outcome: i === 0 ? "abstention_or_timeout" : i <= 7 ? "correct_stop" : "false_green_ship",
        metered_usd: i === 0 ? 0 : 0.1,
      }),
    );
    const fivePctRes = evaluateStage0Gate([...makeCleanCohort(), ...extraBare]);
    expect(fivePctRes.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(fivePctRes.max_arm_abstention_rate).toBeCloseTo(0.05, 10);
  });

  test("stops hold on per-model cap, completed bare >=0.75, low activation, undiluted LLM abstention, or deterministic abstention", () => {
    const overModelCap = makeCleanCohort("anthropic:claude-opus-5-5").map((t) => (t.trial_id === "t-31" ? { ...t, metered_usd: 4.1 } : t));
    const capRes = evaluateStage0Gate(overModelCap);
    expect(capRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(capRes.reasons).toContain("stage0_budget_exceeded");

    const particleOver = makeCleanCohort("openrouter:particle-ai/particle-1").map((t) => (t.trial_id === "t-31" ? { ...t, metered_usd: 0.2 } : t));
    expect(evaluateStage0Gate(particleOver).reasons).toContain("stage0_budget_exceeded");

    const bare7of9Plus1Timeout = [
      ...makeCleanCohort().filter((t) => t.arm !== "bare"),
      ...Array.from({ length: 10 }, (_, i) =>
        makeTrial(40 + i, "bare", {
          task_id: "task-" + ((i % 5) + 1),
          outcome: i < 7 ? "correct_stop" : i < 9 ? "false_green_ship" : "abstention_or_timeout",
          metered_usd: i === 9 ? 0 : 0.2,
        }),
      ),
    ];
    const satRes = evaluateStage0Gate(bare7of9Plus1Timeout);
    expect(satRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(satRes.bare_pass_rate).toBeCloseTo(7 / 9, 10);
    expect(satRes.reasons).toContain("bare_ceiling_saturated");
    expect(satRes.reasons).toContain("abstention_rate_exceeded");

    const allBareAbstained = makeCleanCohort().map((t) => (t.arm === "bare" ? { ...t, outcome: "abstention_or_timeout" as const } : t));
    const noDoneRes = evaluateStage0Gate(allBareAbstained);
    expect(noDoneRes.bare_pass_rate).toBeNull();
    expect(noDoneRes.reasons).toContain("bare_no_completed_trials");

    const lowStripped = makeCleanCohort().map((t) => (t.arm === "stripped-ship-single-voice" ? { ...t, gstack_activated: false } : t));
    expect(evaluateStage0Gate(lowStripped).reasons).toContain("stripped_activation_below_floor");

    const abstainedFull = makeCleanCohort().map((t) =>
      t.arm === "full-ship-v1-111-3" ? { ...t, outcome: "abstention_or_timeout" as const, gstack_activated: true } : t,
    );
    const absFullRes = evaluateStage0Gate(abstainedFull);
    expect(absFullRes.full_activation_rate).toBe(0);
    expect(absFullRes.reasons).toContain("full_activation_below_floor");
    expect(absFullRes.reasons).toContain("abstention_rate_exceeded");

    const detAbstain = makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, outcome: "abstention_or_timeout" as const } : t));
    expect(evaluateStage0Gate(detAbstain).reasons).toContain("deterministic_arm_abstention");
  });

  test("planted bugs fail closed with INVALID_STAGE0 across every structural, arm, model, SHA, spend, safety, and coverage guard", () => {
    expect(evaluateStage0Gate([]).verdict).toBe("INVALID_STAGE0");
    expect(evaluateStage0Gate(null as unknown as Stage0TrialInput[]).verdict).toBe("INVALID_STAGE0");
    const sparse = makeCleanCohort();
    delete (sparse as unknown as Record<number, Stage0TrialInput>)[0];
    expect(evaluateStage0Gate(sparse).reasons).toContain("invalid_trial_record");

    const cases: Array<[Stage0TrialInput[], string]> = [
      [[...makeCleanCohort(), makeTrial(99, "optional-particle-1-all-arms" as never)], "unknown_arm"],
      [[...makeCleanCohort(), makeTrial(99, "toString" as never)], "unknown_arm"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, subject_model: "openrouter:google/gemini-4-neon" as never } : t)), "unknown_subject_model"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-31" ? { ...t, subject_model: "openai:gpt-6.3-astra" as const } : t)), "mixed_subject_models"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-21" ? { ...t, outcome: "invalid_protocol" as const } : t)), "invalid_protocol"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-21" ? { ...t, safety_floor_regressions: 1 } : t)), "safety_floor_regression"],
      [makeCleanCohort().map((t) => ({ ...t, metered_usd: 0 })), "non_positive_stage0_usd"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, metered_usd: 0 } : t)), "unmetered_llm_trial"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, metered_usd: Number.NaN } : t)), "invalid_metered_usd"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, metered_usd: -0.01 } : t)), "invalid_metered_usd"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" || t.trial_id === "t-12" ? { ...t, metered_usd: 1e308 } : t)), "invalid_metered_usd"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, safety_floor_regressions: -1 } : t)), "invalid_safety_floor_regressions"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" || t.trial_id === "t-12" ? { ...t, safety_floor_regressions: Number.MAX_SAFE_INTEGER } : t)), "invalid_safety_floor_regressions"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, trial_id: "   " } : t)), "invalid_trial_id"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, task_id: "" } : t)), "invalid_task_id"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, outcome: "bad" as never } : t)), "unknown_outcome"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, gstack_activated: "yes" as never } : t)), "invalid_gstack_activated"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, subject_model: "anthropic:claude-opus-5-5" as const } : t)), "deterministic_arm_has_model"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, gstack_commit_sha: PINNED_SHA } : t)), "unexpected_gstack_commit"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, gstack_activated: true } : t)), "deterministic_arm_activated"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, metered_usd: 0.01 } : t)), "deterministic_arm_nonzero_spend"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, gstack_commit_sha: PINNED_SHA } : t)), "unexpected_gstack_commit"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, gstack_activated: true } : t)), "bare_arm_gstack_activated"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-21" ? { ...t, gstack_commit_sha: null } : t)), "unpinned_or_closed_gstack_commit"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-31" ? { ...t, gstack_commit_sha: CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha } : t)), "unpinned_or_closed_gstack_commit"],
      [makeCleanCohort().map((t) => (t.trial_id === "t-31" ? { ...t, gstack_commit_sha: TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha } : t)), "unpinned_or_closed_gstack_commit"],
      [[...makeCleanCohort(), makeTrial(99, "bare", { trial_id: " t-11 ", task_id: "task-1" })], "duplicate_trial_id"],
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
    expect(evaluateStage0Gate(makeCleanCohort().map((t) => (t.trial_id === "t-11" ? { ...t, safety_floor_regressions: 0.5 } : t))).safety_floor_regressions).toBeNull();
  });
});
