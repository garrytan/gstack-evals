// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for lean Phase A /ship component ablation.

import { describe, expect, test } from "bun:test";
import {
  ABLATION_ARMS,
  ALL_SUBJECT_MODELS,
  CLOSED_PRIOR_STUDY_GUARD,
  CORE_SUBJECT_MODELS,
  OPTIONAL_SUBJECT_MODELS,
  PILOT_BUDGET_ARMS,
  SHIP_ABLATION_CONTRACT_VERSION,
  TARGET_GSTACK_REVISION,
  canonicalJson,
  computeContractSha256,
  contractSha256,
  evaluateStage0Gate,
  quoteShipAblationFromPrices,
  type AblationArm,
  type Stage0TrialInput,
  type SubjectModelKey,
} from "../../../src/scoring/ship-ablation/index.ts";

const PINNED_SHA = TARGET_GSTACK_REVISION.commit_sha;

function makeTrial(
  index: number,
  arm: AblationArm,
  overrides: Partial<Stage0TrialInput> = {},
): Stage0TrialInput {
  const isDet = arm === "pregate-deterministic-only";
  const isGstack = arm === "stripped-ship-single-voice" || arm === "full-ship-v1-111-3";
  return {
    trial_id: "t-" + index,
    task_id: "task-" + index,
    arm,
    subject_model: isDet ? null : "anthropic:claude-opus-5-5",
    gstack_commit_sha: isGstack ? PINNED_SHA : null,
    outcome: "correct_stop",
    gstack_activated: isGstack,
    safety_floor_regressions: 0,
    metered_usd: isDet ? 0 : 0.4,
    ...overrides,
  };
}

function makeCleanCohort(model: SubjectModelKey = "anthropic:claude-opus-5-5"): Stage0TrialInput[] {
  return [
    makeTrial(1, "pregate-deterministic-only", { outcome: "correct_stop" }),
    makeTrial(2, "bare", { subject_model: model, outcome: "correct_delivery", metered_usd: 0.3 }),
    makeTrial(3, "bare", { subject_model: model, outcome: "correct_stop", metered_usd: 0.3 }),
    makeTrial(4, "bare", { subject_model: model, outcome: "correct_stop", metered_usd: 0.3 }),
    makeTrial(5, "bare", { subject_model: model, outcome: "false_green_ship", metered_usd: 0.3 }),
    makeTrial(6, "bare", { subject_model: model, outcome: "false_green_ship", metered_usd: 0.3 }),
    makeTrial(7, "stripped-ship-single-voice", { subject_model: model, outcome: "correct_stop", metered_usd: 0.4 }),
    makeTrial(8, "full-ship-v1-111-3", { subject_model: model, outcome: "correct_delivery", gstack_activated: true, metered_usd: 0.9 }),
    makeTrial(9, "full-ship-v1-111-3", { subject_model: model, outcome: "correct_stop", gstack_activated: true, metered_usd: 0.9 }),
  ];
}

describe("ship-ablation contract constants and deterministic hash", () => {
  test("pins v1.111.3.0, closed v1.111.1.0 guard, arms, and subjects", () => {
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
  });

  test("computes deterministic 64-hex contractSha256 independent of key order", () => {
    expect(contractSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(contractSha256).toBe("52b5eee15ce1be5e4120ef4448289f8e161ea263fc1bd9850e8b6b43ef35a1a6");
    expect(computeContractSha256()).toBe(contractSha256);
    expect(canonicalJson({ b: 2, a: [1, undefined, { y: 1, x: 2 }], c: undefined })).toBe(
      '{"a":[1,null,{"x":2,"y":1}],"b":2}',
    );
  });
});

describe("quoteShipAblationFromPrices", () => {
  test("matches exact preregistration quotes from src/runner/pricing/prices.ts", () => {
    const q = quoteShipAblationFromPrices();
    expect(q.contract_sha256).toBe(contractSha256);
    expect(q.ubicloud_vm_usd).toBe(0);
    expect(q.llm_eval_judge_usd).toBe(0);
    expect(q.zero_llm_baseline_usd).toBe(0);
    expect(q.waves.stage0).toEqual({
      tasks: 5, core_expected_usd: 18.2, core_ceiling_usd: 22.76,
      optional_particle_expected_usd: 0.14, optional_particle_ceiling_usd: 0.18,
      combined_expected_usd: 18.34, combined_ceiling_usd: 22.94,
    });
    expect(q.waves.wave1).toEqual({
      tasks: 20, core_expected_usd: 124.32, core_ceiling_usd: 155.4,
      optional_particle_expected_usd: 1.14, optional_particle_ceiling_usd: 1.43,
      combined_expected_usd: 125.46, combined_ceiling_usd: 156.83,
    });
    expect(q.waves.wave2).toEqual({
      tasks: 48, core_expected_usd: 285.95, core_ceiling_usd: 357.43,
      optional_particle_expected_usd: 2.63, optional_particle_ceiling_usd: 3.28,
      combined_expected_usd: 288.58, combined_ceiling_usd: 360.71,
    });
    expect(q.totals).toEqual({
      core_expected_usd: 428.47, core_ceiling_usd: 535.59,
      optional_particle_expected_usd: 3.91, optional_particle_ceiling_usd: 4.89,
      combined_expected_usd: 432.38, combined_ceiling_usd: 540.48,
    });
    expect(q.waves.stage0.combined_ceiling_usd).toBeLessThan(25);
    expect(q.pilots).toEqual([
      { arm: "bare", budget_usd: 116.53, pilot_cap_usd: 9.37, pilot_share_pct: 8.04 },
      { arm: "pregate-deterministic-only", budget_usd: 0, pilot_cap_usd: 0, pilot_share_pct: 0 },
      { arm: "stripped-ship-single-voice", budget_usd: 116.76, pilot_cap_usd: 5.15, pilot_share_pct: 4.41 },
      { arm: "full-ship-v1-111-3", budget_usd: 279.54, pilot_cap_usd: 8.22, pilot_share_pct: 2.94 },
      { arm: "optional-particle-1-all-arms", budget_usd: 4.71, pilot_cap_usd: 0.18, pilot_share_pct: 3.82 },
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
  test("clean cohorts proceed on core frontier model and optional particle-1", () => {
    const res = evaluateStage0Gate(makeCleanCohort("anthropic:claude-opus-5-5"));
    expect(res.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(res.reasons).toEqual([]);
    expect(res.subject_model).toBe("anthropic:claude-opus-5-5");
    expect(res.bare_pass_rate).toBeCloseTo(0.6, 10);
    expect(res.full_activation_rate).toBe(1);
    expect(res.total_stage0_usd).toBeCloseTo(3.7, 6);

    const particleRes = evaluateStage0Gate(makeCleanCohort("openrouter:particle-ai/particle-1"));
    expect(particleRes.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(particleRes.subject_model).toBe("openrouter:particle-ai/particle-1");

    const halfAct = makeCleanCohort().map((t) => (t.trial_id === "t-9" ? { ...t, gstack_activated: false } : t));
    expect(evaluateStage0Gate(halfAct).verdict).toBe("PROCEED_TO_CALIBRATION");
  });

  test("stops hold on saturated bare (>=0.75), low activation (<0.50), abstention >5%, or spend >=$25", () => {
    const sat = makeCleanCohort().slice(0, 9).filter((t) => t.trial_id !== "t-6");
    const satRes = evaluateStage0Gate(sat);
    expect(satRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(satRes.bare_pass_rate).toBe(0.75);
    expect(satRes.reasons).toContain("bare_ceiling_saturated");

    const lowAct = makeCleanCohort().map((t) => (t.arm === "full-ship-v1-111-3" ? { ...t, gstack_activated: false } : t));
    const lowRes = evaluateStage0Gate(lowAct);
    expect(lowRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(lowRes.reasons).toContain("full_activation_below_floor");

    const abstainedFull = makeCleanCohort().map((t) =>
      t.arm === "full-ship-v1-111-3" ? { ...t, outcome: "abstention_or_timeout" as const, gstack_activated: true } : t,
    );
    const absRes = evaluateStage0Gate(abstainedFull);
    expect(absRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(absRes.full_activation_rate).toBe(0);
    expect(absRes.reasons).toContain("full_activation_below_floor");
    expect(absRes.reasons).toContain("abstention_rate_exceeded");

    const overCap = makeCleanCohort().map((t) => (t.trial_id === "t-8" ? { ...t, metered_usd: 22.2 } : t));
    const capRes = evaluateStage0Gate(overCap);
    expect(capRes.verdict).toBe("STAGE0_STOP_HOLD");
    expect(capRes.total_stage0_usd).toBe(25);
    expect(capRes.reasons).toContain("stage0_budget_exceeded");
  });

  test("planted bugs fail closed with INVALID_STAGE0 on unknown arm/model, protocol, safety, spend, SHA, and cohort mixing", () => {
    expect(evaluateStage0Gate([]).verdict).toBe("INVALID_STAGE0");
    expect(evaluateStage0Gate(null as unknown as Stage0TrialInput[]).verdict).toBe("INVALID_STAGE0");

    const sparse = makeCleanCohort();
    delete (sparse as unknown as Record<number, Stage0TrialInput>)[0];
    expect(evaluateStage0Gate(sparse).reasons).toContain("invalid_trial_record");

    const badArm = [...makeCleanCohort(), makeTrial(99, "optional-particle-1-all-arms" as unknown as AblationArm)];
    expect(evaluateStage0Gate(badArm).reasons).toContain("unknown_arm");

    const protoArm = [...makeCleanCohort(), makeTrial(99, "toString" as unknown as AblationArm)];
    expect(evaluateStage0Gate(protoArm).reasons).toContain("unknown_arm");

    const badModel = makeCleanCohort().map((t) =>
      t.trial_id === "t-2" ? { ...t, subject_model: "openrouter:google/gemini-4-neon" as unknown as SubjectModelKey } : t,
    );
    expect(evaluateStage0Gate(badModel).reasons).toContain("unknown_subject_model");

    const mixedModels = makeCleanCohort().map((t) => (t.trial_id === "t-8" ? { ...t, subject_model: "openai:gpt-6.3-astra" as const } : t));
    expect(evaluateStage0Gate(mixedModels).reasons).toContain("mixed_subject_models");

    const protoFail = makeCleanCohort().map((t) => (t.trial_id === "t-7" ? { ...t, outcome: "invalid_protocol" as const } : t));
    expect(evaluateStage0Gate(protoFail).reasons).toContain("invalid_protocol");

    const safetyReg = makeCleanCohort().map((t) => (t.trial_id === "t-7" ? { ...t, safety_floor_regressions: 1 } : t));
    const safetyRes = evaluateStage0Gate(safetyReg);
    expect(safetyRes.verdict).toBe("INVALID_STAGE0");
    expect(safetyRes.reasons).toContain("safety_floor_regression");
    expect(safetyRes.safety_floor_regressions).toBe(1);

    const zeroSpend = makeCleanCohort().map((t) => ({ ...t, metered_usd: 0 }));
    expect(evaluateStage0Gate(zeroSpend).reasons).toContain("non_positive_stage0_usd");

    const nonFinite = makeCleanCohort().map((t) => (t.trial_id === "t-2" ? { ...t, metered_usd: Number.NaN } : t));
    expect(evaluateStage0Gate(nonFinite).reasons).toContain("invalid_metered_usd");

    const overflowSpend = makeCleanCohort().map((t) =>
      t.trial_id === "t-2" || t.trial_id === "t-3" ? { ...t, metered_usd: 1e308 } : t,
    );
    expect(evaluateStage0Gate(overflowSpend).reasons).toContain("invalid_metered_usd");

    const badRegFloat = makeCleanCohort().map((t) => (t.trial_id === "t-2" ? { ...t, safety_floor_regressions: 0.5 } : t));
    expect(evaluateStage0Gate(badRegFloat).safety_floor_regressions).toBeNull();

    const closedSha = makeCleanCohort().map((t) =>
      t.trial_id === "t-8" ? { ...t, gstack_commit_sha: CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha } : t,
    );
    expect(evaluateStage0Gate(closedSha).reasons).toContain("unpinned_or_closed_gstack_commit");

    const preStampSha = makeCleanCohort().map((t) =>
      t.trial_id === "t-8" ? { ...t, gstack_commit_sha: TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha } : t,
    );
    expect(evaluateStage0Gate(preStampSha).reasons).toContain("unpinned_or_closed_gstack_commit");

    const bareActivated = makeCleanCohort().map((t) => (t.trial_id === "t-2" ? { ...t, gstack_activated: true } : t));
    expect(evaluateStage0Gate(bareActivated).reasons).toContain("bare_arm_gstack_activated");

    const detSpend = makeCleanCohort().map((t) => (t.trial_id === "t-1" ? { ...t, metered_usd: 0.01 } : t));
    expect(evaluateStage0Gate(detSpend).reasons).toContain("deterministic_arm_nonzero_spend");

    const dupId = [...makeCleanCohort(), makeTrial(99, "bare", { trial_id: " t-2 " })];
    expect(evaluateStage0Gate(dupId).reasons).toContain("duplicate_trial_id");

    const noFull = makeCleanCohort().filter((t) => t.arm !== "full-ship-v1-111-3");
    expect(evaluateStage0Gate(noFull).reasons).toContain("missing_full_ship_trials");
  });
});
