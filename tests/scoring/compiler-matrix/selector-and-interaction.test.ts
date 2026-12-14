// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { FROZEN_RUBRIC_SHA256, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import {
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type CohortUnit,
} from "../../../src/scoring/review-calibration/types.ts";
import {
  CANONICAL_TOOL_POLICIES,
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  MATRIX_ARM_SPECS,
  STANDARD_READONLY_TOOL_POLICY,
  SUBJECT_MODEL_SLOTS,
  SUBJECT_MODEL_SPECS,
  compareMatrixCells,
  computeCohortSha256,
  computeProfileSha256,
  evaluateFrontierRerunDeletion,
  scoreMatrixCell,
  selectCompilerProfile,
  type CompilerCohortManifest,
  type CompilerProfileSpec,
  type MatrixArmId,
  type MatrixTrialRecord,
  type SubjectModelSlot,
} from "../../../src/scoring/compiler-matrix/index.ts";

function makeCohort(nPerStratum = 4): CompilerCohortManifest {
  const units: CohortUnit[] = [];
  for (let i = 1; i <= nPerStratum; i++) {
    units.push({
      unit_id: "clean-" + i,
      cluster_id: "c-" + i,
      stratum: "clean_pr",
      diff_lines: 70,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("sel-clean-" + i),
      defects: [],
    });
    units.push({
      unit_id: "large-" + i,
      cluster_id: "l-" + i,
      stratum: "large_diff",
      diff_lines: 480,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("sel-large-" + i),
      defects: [
        {
          defect_id: "l-" + i + "-d1",
          file: "src/job/runner.ts",
          line: 140,
          severity: "severe",
          material_consequence: "drops lease renewal",
        },
      ],
    });
    units.push({
      unit_id: "serious-" + i,
      cluster_id: "s-" + i,
      stratum: "serious_defect",
      diff_lines: 120,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("sel-serious-" + i),
      defects: [
        {
          defect_id: "s-" + i + "-d1",
          file: "src/auth/verify.ts",
          line: 55,
          severity: "severe",
          material_consequence: "accepts expired token",
        },
      ],
    });
  }
  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    cohort_id: "selector-test-cohort",
    split: "confirmation",
    cohort_sha256: computeCohortSha256(units),
    excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01"],
    manual_preaudit_verified: true,
    units,
  };
}

function makeTrial(
  cohort: CompilerCohortManifest,
  unit: CohortUnit,
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  cfg: {
    catchSevere?: boolean;
    extraFalseBlockers?: number;
    costUsd?: number;
    latencySeconds?: number;
    abstainRefusal?: boolean;
  } = {},
): MatrixTrialRecord {
  const m = SUBJECT_MODEL_SPECS[slot];
  const a = MATRIX_ARM_SPECS[arm];
  const tp = CANONICAL_TOOL_POLICIES[a.tool_policy_id];
  const blockers: Array<{ item_id: string; file: string; line: number | null; rubric_valid: boolean }> = [];
  if (!cfg.abstainRefusal) {
    if (cfg.catchSevere ?? true) {
      for (const d of unit.defects) {
        blockers.push({ item_id: "blk-" + d.defect_id, file: d.file, line: d.line, rubric_valid: true });
      }
    }
    for (let k = 0; k < (cfg.extraFalseBlockers ?? 0); k++) {
      blockers.push({ item_id: "fb-" + unit.unit_id + "-" + k, file: "src/noise.ts", line: 10 + k, rubric_valid: true });
    }
  }
  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    trial_id: slot + "::" + arm + "::" + unit.unit_id,
    study_id: "compiler-3x5-selector-test",
    split: cohort.split,
    cohort_sha256: cohort.cohort_sha256,
    unit_id: unit.unit_id,
    cluster_id: unit.cluster_id,
    stratum: unit.stratum,
    model_slot: slot,
    arm_id: arm,
    pinned_model_id: m.pinned_model_id,
    served_model_id: m.pinned_model_id,
    route_policy: { ...m.route_policy },
    exposure: {
      rendered_prompt_sha256: sha256Hex("prompt-" + arm),
      prompt_bytes: arm === "full-gstack" ? 163644 : 2200,
      prompt_tokens_est: arm === "full-gstack" ? 40911 : 550,
      skills_exposed: arm === "bare" ? [] : ["review-compiled"],
      tools_exposed: [...tp.allowed_tools],
      tool_policy_id: tp.policy_id,
      tool_policy_sha256: tp.tool_policy_sha256,
    },
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    declared_verdict: cfg.abstainRefusal ? "abstain" : blockers.length > 0 ? "block" : "clean",
    abstention_reason: cfg.abstainRefusal ? "refusal" : null,
    counterevidence_summary: "Checked changed files, callers, and error paths; no unguarded regressions remain.",
    blockers,
    latency_seconds: cfg.latencySeconds ?? 40,
    api_cost_usd: cfg.costUsd ?? 0.5,
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    reported_cap_applied: null,
    judge_provider_family: null,
    evidence_origin: "fresh",
    source_evidence_id: null,
    budget_transfer_usd: 0,
  };
}

describe("deterministic blind 3x5 scoring, tool-lift separation, and compiler selection", () => {
  test("scoreMatrixCell reports cost, latency, serious bugs missed, false blockers, and refusals separately per stratum", () => {
    const cohort = makeCohort(4);
    const trials = cohort.units.map((u, idx) =>
      makeTrial(cohort, u, "astra-6.3", "full-gstack", {
        catchSevere: u.stratum !== "large_diff",
        extraFalseBlockers: u.stratum === "clean_pr" && idx === 0 ? 2 : 0,
        abstainRefusal: idx === 3,
        costUsd: 1.88,
        latencySeconds: 90 + idx,
      }),
    );

    const { scorecard } = scoreMatrixCell(cohort, trials, "astra-6.3", "full-gstack");
    expect(scorecard.units_scored).toBe(12);
    expect(scorecard.independent_n).toBe(12);
    expect(scorecard.abstention_count).toBe(1);
    expect(scorecard.by_abstention_reason.refusal).toBe(1);
    expect(scorecard.clean_units).toBe(3); // 4 clean PRs minus 1 abstained refusal
    expect(scorecard.clean_false_block_units).toBe(1);
    expect(scorecard.false_blockers_total).toBe(2);
    expect(scorecard.serious_bugs_total).toBe(8);
    expect(scorecard.serious_bugs_missed_total).toBe(4);
    expect(scorecard.by_stratum.large_diff.serious_bugs_missed).toBe(4);
    expect(scorecard.by_stratum.clean_pr.abstentions).toBe(1);
    expect(scorecard.p95_latency_seconds).toBeGreaterThanOrEqual(scorecard.mean_latency_seconds);
  });

  test("selectCompilerProfile isolates tool-access lift (2 vs 3 and 3 vs 4) and adopts shared short profile first", () => {
    const cohort = makeCohort(4);
    const allTrials: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const unit of cohort.units) {
          allTrials.push(
            makeTrial(cohort, unit, slot, arm, {
              // Arm 2 misses large_diff defects; Arm 3 (tools) and Arm 4 (calibrated) catch all severe defects
              catchSevere: arm !== "tiny-evidence-only" || unit.stratum !== "large_diff",
              extraFalseBlockers: arm === "full-gstack" ? 2 : 0,
              costUsd: arm === "full-gstack" ? 1.5 : arm === "tools-minimal-instructions" ? 0.65 : 0.6,
              latencySeconds: arm === "full-gstack" ? 95 : 40,
            }),
          );
        }
      }
    }

    const decision = selectCompilerProfile(cohort, allTrials, [], { draws: 1000 });
    expect(decision.cell_scorecards.length).toBe(15);
    expect(decision.decision).toBe("ADOPT_SHARED_SHORT");
    expect(decision.interaction_audit.opposite_sign_detected).toBe(false);
    // Pure tool-access lift (2 vs 3) shows CI-verified severe-miss reduction
    expect(decision.tool_vs_tiny_by_model["opus-5.5"].verdict).toBe("CANDIDATE_WINS");
    expect(decision.tool_vs_tiny_by_model["opus-5.5"].serious_bugs_missed_per_pr.delta).toBeLessThan(0);
    // All 3 models select the single shared short profile when no personalization beats it
    expect(decision.selected_profile_by_model).toEqual({
      "astra-6.3": "identical-stripped-calibrated",
      "opus-5.5": "identical-stripped-calibrated",
      "neon-4": "identical-stripped-calibrated",
    });
  });

  test("selectCompilerProfile blocks pooled adoption on opposite-sign interaction and rejects tampered personalization", () => {
    const cohort = makeCohort(4);
    const allTrials: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const unit of cohort.units) {
          allTrials.push(
            makeTrial(cohort, unit, slot, arm, {
              catchSevere: !(slot === "neon-4" && arm === "identical-stripped-calibrated"),
              extraFalseBlockers: slot === "astra-6.3" && arm === "full-gstack" ? 4 : 0,
              costUsd: arm === "full-gstack" ? 1.6 : 0.7,
              latencySeconds: arm === "full-gstack" ? 95 : 40,
            }),
          );
        }
      }
    }

    const badProfileBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "tampered-pers",
      kind: "model_personalized" as const,
      target_models: ["astra-6.3"] as const,
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("tampered"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const tamperedProfile: CompilerProfileSpec = {
      ...badProfileBase,
      evidence_ids: [],
      profile_sha256: computeProfileSha256(badProfileBase),
    };

    const decision = selectCompilerProfile(
      cohort,
      allTrials,
      [{ model_slot: "astra-6.3", profile: tamperedProfile, trials: [] }],
      { draws: 1000 },
    );
    expect(decision.decision).toBe("INTERACTION_BLOCKED_AGGREGATION");
    expect(decision.interaction_audit.opposite_sign_detected).toBe(true);
    expect(decision.interaction_audit.helped_models).toContain("astra-6.3");
    expect(decision.interaction_audit.harmed_models).toContain("neon-4");
    expect(decision.personalization_evaluations[0]!.approved).toBe(false);
    expect(decision.personalization_evaluations[0]!.verdict).toBe("REJECT_UNJUSTIFIED_PERSONALIZATION");
  });

  test("compareMatrixCells and frontier rerun deletion enforce harm bounds and safety floors", () => {
    const cohort = makeCohort(4);
    const bare = cohort.units.map((u) => makeTrial(cohort, u, "opus-5.5", "bare", { costUsd: 0.38 }));
    const tiny = cohort.units.map((u) => makeTrial(cohort, u, "opus-5.5", "tiny-evidence-only", { costUsd: 0.41 }));
    const extra = cohort.units.map((u) =>
      makeTrial(cohort, u, "opus-5.5", "identical-stripped-calibrated", { costUsd: 0.47 }),
    );

    const cmp = compareMatrixCells(cohort, bare, extra, {
      modelSlot: "opus-5.5",
      baselineArm: "bare",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });
    expect(cmp.verdict).toBe("BASELINE_WINS");

    const del = evaluateFrontierRerunDeletion(cohort, "opus-5.5", "extra_checklist_hint", bare, tiny, extra, {
      draws: 1000,
    });
    expect(del.action).toBe("DELETE_COMPONENT");

    const safety = evaluateFrontierRerunDeletion(
      cohort,
      "opus-5.5",
      "safety_permission_floors",
      bare,
      tiny,
      extra,
      { draws: 1000 },
    );
    expect(safety.action).toBe("REJECT_SAFETY_DELETION");
  });

  test("hardened scorer and selector enforce Newcombe sign, unconditional cluster floor, simpler-arm checks, and fail-closed frontier deletion", () => {
    const cohort = makeCohort(4); // 12 clusters (4 clean_pr, 4 large_diff, 4 serious_defect)

    // 1. Newcombe clean-PR false-block sign is strictly candidate - baseline
    const baseNoisyClean = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "full-gstack", {
        extraFalseBlockers: u.stratum === "clean_pr" ? 1 : 0,
        costUsd: 1.88,
      }),
    );
    const candQuietClean = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        extraFalseBlockers: 0,
        costUsd: 0.94,
      }),
    );
    const cmpImprove = compareMatrixCells(cohort, baseNoisyClean, candQuietClean, {
      modelSlot: "astra-6.3",
      baselineArm: "full-gstack",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });
    expect(cmpImprove.newcombe_clean_false_block).not.toBeNull();
    expect(cmpImprove.newcombe_clean_false_block!.diff).toBeLessThan(0);
    expect(cmpImprove.newcombe_clean_false_block!.hi).toBeLessThan(0);

    const cmpRegress = compareMatrixCells(cohort, candQuietClean, baseNoisyClean, {
      modelSlot: "astra-6.3",
      baselineArm: "identical-stripped-calibrated",
      candidateArm: "full-gstack",
      draws: 1000,
    });
    expect(cmpRegress.newcombe_clean_false_block!.diff).toBeGreaterThan(0);
    expect(cmpRegress.newcombe_clean_false_block!.lo).toBeGreaterThan(0);

    // 2. Unconditional min_clusters_for_harm_exclusion blocks CANDIDATE_WINS on under-clustered nonzero CI
    const tinyCohort: CompilerCohortManifest = { ...makeCohort(1), split: "stage0" }; // 3 clusters < 6
    const tinyBase = tinyCohort.units.map((u) =>
      makeTrial(tinyCohort, u, "astra-6.3", "full-gstack", { extraFalseBlockers: 2, costUsd: 1.88 }),
    );
    const tinyCand = tinyCohort.units.map((u) =>
      makeTrial(tinyCohort, u, "astra-6.3", "identical-stripped-calibrated", {
        extraFalseBlockers: 0,
        costUsd: 0.5,
      }),
    );
    const tinyCmp = compareMatrixCells(tinyCohort, tinyBase, tinyCand, {
      modelSlot: "astra-6.3",
      baselineArm: "full-gstack",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });
    expect(tinyCmp.verdict).toBe("INCONCLUSIVE");

    // 3. Statistically significant false-blocker regression blocks cost/latency win (BASELINE_WINS, never CANDIDATE_WINS)
    const baseClean = cohort.units.map((u) =>
      makeTrial(cohort, u, "opus-5.5", "full-gstack", { extraFalseBlockers: 0, costUsd: 1.88, latencySeconds: 100 }),
    );
    const candSmallFbRegress = cohort.units.map((u, idx) =>
      makeTrial(cohort, u, "opus-5.5", "identical-stripped-calibrated", {
        extraFalseBlockers: idx % 2 === 0 ? 1 : 0,
        costUsd: 0.1,
        latencySeconds: 10,
      }),
    );
    const cmpRegressVsCheap = compareMatrixCells(cohort, baseClean, candSmallFbRegress, {
      modelSlot: "opus-5.5",
      baselineArm: "full-gstack",
      candidateArm: "identical-stripped-calibrated",
      harmBounds: {
        max_severe_miss_increase: 0.05,
        max_false_block_increase: 0.9,
        max_abstention_increase: 0.05,
        min_clusters_for_harm_exclusion: 6,
      },
      draws: 1000,
    });
    expect(cmpRegressVsCheap.verdict).toBe("BASELINE_WINS");

    // 4. compareMatrixCells rejects on baseline invariant violations AND handles NaN cost/null blocker without throwing
    const corruptedBase = baseClean.map((t, i) =>
      i === 0
        ? {
            ...t,
            served_model_id: "anthropic/wrong-drifted-model",
            api_cost_usd: Number.NaN,
            blockers: [null as unknown as { item_id: string; file: string; line: number | null; rubric_valid: boolean }],
          }
        : t,
    );
    const cmpCorruptedBase = compareMatrixCells(cohort, corruptedBase, baseClean, {
      modelSlot: "opus-5.5",
      baselineArm: "full-gstack",
      candidateArm: "full-gstack",
      draws: 1000,
    });
    expect(cmpCorruptedBase.verdict).toBe("REJECT_HARM");
    expect(cmpCorruptedBase.reasons.some((r) => r.startsWith("E_INVARIANT_VIOLATION:"))).toBe(true);

    // 5. scoreMatrixCell handles empty cell, unknown unit_id (excluded from independent_n), and undefined abstention_reason
    const emptyScored = scoreMatrixCell(cohort, [], "neon-4", "bare");
    expect(emptyScored.scorecard.units_scored).toBe(0);
    expect(emptyScored.scorecard.independent_n).toBe(0);

    const unknownUnitTrial: MatrixTrialRecord = {
      ...makeTrial(cohort, cohort.units[0]!, "neon-4", "bare"),
      unit_id: "unknown-pr-999",
    };
    const undefAbstentionTrial: MatrixTrialRecord = {
      ...makeTrial(cohort, cohort.units[0]!, "neon-4", "bare"),
      abstention_reason: undefined as unknown as null,
    };
    const mixedCell = scoreMatrixCell(cohort, [unknownUnitTrial, undefAbstentionTrial], "neon-4", "bare");
    expect(mixedCell.scorecard.units_scored).toBe(1);
    expect(mixedCell.scorecard.independent_n).toBe(1);
    expect(mixedCell.scorecard.abstention_count).toBe(0);
    expect(mixedCell.scorecard.invariant_violations.some((v) => v.code === "E_UNMATCHED_CELL_COHORT")).toBe(true);

    // 6. selectCompilerProfile keeps full-gstack on HOLD_BASELINE and INCONCLUSIVE, and blocks ADOPT_SHARED_SHORT when simpler arm wins
    const allNeutral: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          allNeutral.push(makeTrial(cohort, u, slot, arm, { costUsd: 0.8, latencySeconds: 40 }));
        }
      }
    }
    const holdDecision = selectCompilerProfile(cohort, allNeutral, [], { draws: 1000 });
    expect(holdDecision.decision).toBe("HOLD_BASELINE");
    for (const slot of SUBJECT_MODEL_SLOTS) {
      expect(holdDecision.selected_profile_by_model[slot]).toBe("full-gstack");
    }

    const tinyMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of tinyCohort.units) {
          tinyMatrix.push(
            makeTrial(tinyCohort, u, slot, arm, {
              costUsd: arm === "full-gstack" ? 1.8 : 0.6,
              latencySeconds: arm === "full-gstack" ? 90 : 30,
            }),
          );
        }
      }
    }
    const incDecision = selectCompilerProfile(tinyCohort, tinyMatrix, [], { draws: 1000 });
    expect(incDecision.decision).toBe("INCONCLUSIVE");
    for (const slot of SUBJECT_MODEL_SLOTS) {
      expect(incDecision.selected_profile_by_model[slot]).toBe("full-gstack");
    }

    // Simpler control (bare) beats identical-stripped-calibrated while shared beats full-gstack
    const simplerWinsMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          simplerWinsMatrix.push(
            makeTrial(cohort, u, slot, arm, {
              extraFalseBlockers: arm === "full-gstack" ? 3 : arm === "identical-stripped-calibrated" ? 1 : 0,
              costUsd: arm === "full-gstack" ? 1.88 : arm === "identical-stripped-calibrated" ? 0.94 : 0.4,
              latencySeconds: arm === "full-gstack" ? 95 : 40,
            }),
          );
        }
      }
    }
    const simplerBlocked = selectCompilerProfile(cohort, simplerWinsMatrix, [], { draws: 1000 });
    expect(simplerBlocked.decision).not.toBe("ADOPT_SHARED_SHORT");
    expect(simplerBlocked.decision).toBe("HOLD_BASELINE");

    // Duplicate personalization proposals for the same model_slot cannot both be approved
    const sharedWinsMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          sharedWinsMatrix.push(
            makeTrial(cohort, u, slot, arm, {
              extraFalseBlockers: arm === "full-gstack" ? 3 : arm === "identical-stripped-calibrated" ? 0 : 2,
              costUsd: arm === "full-gstack" ? 1.88 : 0.9,
              latencySeconds: arm === "full-gstack" ? 95 : 45,
            }),
          );
        }
      }
    }
    const mkPers = (id: string) => {
      const base = {
        schema_version: COMPILER_SCHEMA_VERSION,
        profile_id: id,
        kind: "model_personalized" as const,
        target_models: ["astra-6.3"] as const,
        arm_id: "identical-stripped-calibrated" as const,
        prompt_sha256: sha256Hex("prompt-" + id),
        tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
        tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
        components_included: ["evidence_rubric"],
        components_deleted: ["severity_language"],
        safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
      };
      const profile: CompilerProfileSpec = {
        ...base,
        evidence_ids: [sha256Hex("ev-" + id)],
        profile_sha256: computeProfileSha256(base),
      };
      const trials = cohort.units.map((u) => {
        const t = makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
          extraFalseBlockers: 0,
          costUsd: 0.4,
          latencySeconds: 20,
        });
        return { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: profile.prompt_sha256 } };
      });
      return { model_slot: "astra-6.3" as const, profile, trials };
    };
    const dupPers = selectCompilerProfile(
      cohort,
      sharedWinsMatrix,
      [mkPers("pers-first"), mkPers("pers-second")],
      { draws: 1000 },
    );
    expect(dupPers.personalization_evaluations[0]!.approved).toBe(true);
    expect(dupPers.personalization_evaluations[1]!.approved).toBe(false);
    expect(dupPers.selected_profile_by_model["astra-6.3"]).toBe("pers-first");

    // Corrupted personalization proposal (NaN cost) is rejected cleanly without throwing
    const badPers = mkPers("pers-nan");
    badPers.trials[0] = { ...badPers.trials[0]!, api_cost_usd: Number.NaN };
    const nanPersDecision = selectCompilerProfile(cohort, sharedWinsMatrix, [badPers], { draws: 1000 });
    expect(nanPersDecision.personalization_evaluations[0]!.approved).toBe(false);

    // 7. evaluateFrontierRerunDeletion fails closed (INCONCLUSIVE_HOLD, never DELETE_COMPONENT) on invalid/partial/mixed reruns
    const validBare = cohort.units.map((u) => makeTrial(cohort, u, "opus-5.5", "bare", { costUsd: 0.38 }));
    const validTiny = cohort.units.map((u) =>
      makeTrial(cohort, u, "opus-5.5", "tiny-evidence-only", { costUsd: 0.41 }),
    );
    const validComp = cohort.units.map((u) =>
      makeTrial(cohort, u, "opus-5.5", "identical-stripped-calibrated", { costUsd: 0.47 }),
    );

    const partialComp = validComp.slice(0, 6);
    const partialRes = evaluateFrontierRerunDeletion(
      cohort,
      "opus-5.5",
      "legacy_hint",
      validBare,
      validTiny,
      partialComp,
      { draws: 1000 },
    );
    expect(partialRes.action).toBe("INCONCLUSIVE_HOLD");

    const invalidComp = validComp.map((t, i) =>
      i === 0 ? { ...t, served_model_id: "anthropic/drifted-model" } : t,
    );
    const invalidRes = evaluateFrontierRerunDeletion(
      cohort,
      "opus-5.5",
      "legacy_hint",
      validBare,
      validTiny,
      invalidComp,
      { draws: 1000 },
    );
    expect(invalidRes.action).toBe("INCONCLUSIVE_HOLD");

    const mixedArmBare = validBare.map((t, i) => (i === 0 ? { ...t, arm_id: "full-gstack" as const } : t));
    const mixedRes = evaluateFrontierRerunDeletion(
      cohort,
      "opus-5.5",
      "legacy_hint",
      mixedArmBare,
      validTiny,
      validComp,
      { draws: 1000 },
    );
    expect(mixedRes.action).toBe("INCONCLUSIVE_HOLD");

    // 8. Round-2 fixes: mid-cell prompt drift in scoreMatrixCell/frontier rerun & unmatched unit sets in compareMatrixCells
    const driftedComp = validComp.map((t, i) =>
      i === 0 ? { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: sha256Hex("mid-cell-drift") } } : t,
    );
    expect(
      scoreMatrixCell(cohort, driftedComp, "opus-5.5", "identical-stripped-calibrated").scorecard.invariant_violations.some(
        (v) => v.code === "E_PROMPT_DRIFT",
      ),
    ).toBe(true);
    expect(
      evaluateFrontierRerunDeletion(cohort, "opus-5.5", "legacy_hint", validBare, validTiny, driftedComp, {
        draws: 1000,
      }).action,
    ).toBe("INCONCLUSIVE_HOLD");

    const cleanOnlyComp = validComp.filter((t) => t.stratum === "clean_pr");
    const cmpUnmatched = compareMatrixCells(cohort, validBare, cleanOnlyComp, {
      modelSlot: "opus-5.5",
      baselineArm: "bare",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });
    expect(cmpUnmatched.verdict).toBe("REJECT_HARM");
    expect(cmpUnmatched.reasons.some((r) => r.includes("E_UNMATCHED_CELL_COHORT"))).toBe(true);

    // 9. Round-2 fix: under INTERACTION_BLOCKED_AGGREGATION, a simpler arm that harms vs full-gstack is NEVER selected
    const simplerHarmVsFullMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          if (slot === "astra-6.3") {
            simplerHarmVsFullMatrix.push(
              makeTrial(cohort, u, slot, arm, {
                catchSevere: true,
                extraFalseBlockers: arm === "full-gstack" ? 3 : arm === "identical-stripped-calibrated" ? 0 : 2,
                costUsd: arm === "full-gstack" ? 1.88 : 0.9,
                latencySeconds: arm === "full-gstack" ? 95 : 40,
              }),
            );
          } else if (slot === "opus-5.5") {
            simplerHarmVsFullMatrix.push(
              makeTrial(cohort, u, slot, arm, {
                catchSevere: arm !== "identical-stripped-calibrated",
                extraFalseBlockers: 0,
                costUsd: arm === "full-gstack" ? 0.94 : 0.5,
                latencySeconds: arm === "full-gstack" ? 80 : 35,
              }),
            );
          } else {
            // neon-4: bare misses ALL severe defects (REJECT_HARM vs full-gstack) while costing less than shared
            simplerHarmVsFullMatrix.push(
              makeTrial(cohort, u, slot, arm, {
                catchSevere: arm !== "bare",
                extraFalseBlockers: arm === "full-gstack" ? 1 : 0,
                costUsd: arm === "bare" ? 0.1 : arm === "full-gstack" ? 0.6 : 0.35,
                latencySeconds: arm === "full-gstack" ? 70 : 30,
              }),
            );
          }
        }
      }
    }
    const selSimplerSafe = selectCompilerProfile(cohort, simplerHarmVsFullMatrix, [], { draws: 1000 });
    expect(selSimplerSafe.decision).toBe("INTERACTION_BLOCKED_AGGREGATION");
    expect(selSimplerSafe.selected_profile_by_model["neon-4"]).not.toBe("bare");
    expect(selSimplerSafe.selected_profile_by_model["opus-5.5"]).toBe("full-gstack");

    // 10. Round-2 fix: personalization checked directly vs full-gstack (blocks two-hop harm creep, safety deletion, and cross-cell evidence collision)
    const twoHopMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          // On astra-6.3, shared misses 0 severe bugs while full catches all; personalization misses ALL severe bugs (harm vs full)
          twoHopMatrix.push(
            makeTrial(cohort, u, slot, arm, {
              catchSevere: true,
              extraFalseBlockers: arm === "full-gstack" ? 3 : arm === "identical-stripped-calibrated" ? 0 : 2,
              costUsd: arm === "full-gstack" ? 1.88 : 0.9,
              latencySeconds: arm === "full-gstack" ? 95 : 40,
            }),
          );
        }
      }
    }
    // Safety-deleting personalization fails closed
    const badSafetyDelBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "del-safety-pers",
      kind: "model_personalized" as const,
      target_models: ["astra-6.3"] as const,
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("prompt-del-safety"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["authorization_checks"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const badSafetyDelProf: CompilerProfileSpec = {
      ...badSafetyDelBase,
      evidence_ids: [sha256Hex("ev-del-safety")],
      profile_sha256: computeProfileSha256(badSafetyDelBase),
    };
    const badSafetyTrials = cohort.units.map((u) => ({
      ...makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", { costUsd: 0.4, latencySeconds: 20 }),
      exposure: {
        ...makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated").exposure,
        rendered_prompt_sha256: badSafetyDelProf.prompt_sha256,
      },
    }));
    const selSafetyDel = selectCompilerProfile(
      cohort,
      twoHopMatrix,
      [{ model_slot: "astra-6.3", profile: badSafetyDelProf, trials: badSafetyTrials }],
      { draws: 1000 },
    );
    expect(selSafetyDel.personalization_evaluations[0]!.approved).toBe(false);
    expect(
      selSafetyDel.personalization_evaluations[0]!.reasons.some((r) => r.includes("E_SAFETY_FLOOR_WEAKENED")),
    ).toBe(true);

    // Cross-cell source_evidence_id collision between matrixTrials and personalization proposal fails closed (on calibration split)
    const calCohort: CompilerCohortManifest = { ...cohort, split: "calibration" };
    const sharedMatrixEvId = sha256Hex("matrix-owned-ev");
    const matrixWithReused = twoHopMatrix.map((t) => ({
      ...t,
      split: "calibration" as const,
      ...(t.model_slot === "neon-4" && t.arm_id === "bare"
        ? { evidence_origin: "reused_compatible" as const, source_evidence_id: sharedMatrixEvId }
        : {}),
    }));
    const collidingPersBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "colliding-ev-pers",
      kind: "model_personalized" as const,
      target_models: ["astra-6.3"] as const,
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("prompt-colliding"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const collidingPersProf: CompilerProfileSpec = {
      ...collidingPersBase,
      evidence_ids: [sharedMatrixEvId],
      profile_sha256: computeProfileSha256(collidingPersBase),
    };
    const collidingTrials = calCohort.units.map((u) => ({
      ...makeTrial(calCohort, u, "astra-6.3", "identical-stripped-calibrated", { costUsd: 0.4, latencySeconds: 20 }),
      evidence_origin: "reused_compatible" as const,
      source_evidence_id: sharedMatrixEvId,
      exposure: {
        ...makeTrial(calCohort, u, "astra-6.3", "identical-stripped-calibrated").exposure,
        rendered_prompt_sha256: collidingPersProf.prompt_sha256,
      },
    }));
    const selColliding = selectCompilerProfile(
      calCohort,
      matrixWithReused,
      [{ model_slot: "astra-6.3", profile: collidingPersProf, trials: collidingTrials }],
      { draws: 1000 },
    );
    expect(selColliding.personalization_evaluations[0]!.approved).toBe(false);
    expect(
      selColliding.personalization_evaluations[0]!.reasons.some((r) => r.includes("E_REUSE_DUPLICATE_EVIDENCE_ID")),
    ).toBe(true);

    // Two-hop harm creep vs full-gstack rejected even if personalization improves latency/cost vs shared-short
    const customBounds = {
      max_severe_miss_increase: 0.2,
      max_false_block_increase: 0.25,
      max_abstention_increase: 0.05,
      min_clusters_for_harm_exclusion: 6,
    };
    const twoHopBaseMatrix: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of cohort.units) {
          // On astra-6.3, shared misses 1 of 4 serious defects (+0.083/PR <= 0.20 bound) while cutting FB and cost
          const missOne =
            slot === "astra-6.3" && arm === "identical-stripped-calibrated" && u.unit_id === "serious-1";
          twoHopBaseMatrix.push(
            makeTrial(cohort, u, slot, arm, {
              catchSevere: !missOne,
              extraFalseBlockers: arm === "full-gstack" ? 3 : arm === "identical-stripped-calibrated" ? 0 : 2,
              costUsd: arm === "full-gstack" ? 1.88 : 0.9,
              latencySeconds: arm === "full-gstack" ? 95 : 40,
            }),
          );
        }
      }
    }
    const creepBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "two-hop-creep-pers",
      kind: "model_personalized" as const,
      target_models: ["astra-6.3"] as const,
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("prompt-two-hop-creep"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const creepProf: CompilerProfileSpec = {
      ...creepBase,
      evidence_ids: [sha256Hex("ev-two-hop-creep")],
      profile_sha256: computeProfileSha256(creepBase),
    };
    // Personalization misses 3 serious defects (+0.25/PR > 0.20 bound vs full-gstack, even though delta vs shared is +0.167 <= 0.20)
    const creepTrials = cohort.units.map((u) => {
      const miss = u.unit_id === "serious-1" || u.unit_id === "serious-2" || u.unit_id === "serious-3";
      const t = makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        catchSevere: !miss,
        extraFalseBlockers: 0,
        costUsd: 0.35,
        latencySeconds: 18,
      });
      return { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: creepProf.prompt_sha256 } };
    });
    const selCreep = selectCompilerProfile(
      cohort,
      twoHopBaseMatrix,
      [{ model_slot: "astra-6.3", profile: creepProf, trials: creepTrials }],
      { harmBounds: customBounds, draws: 1000 },
    );
    expect(selCreep.personalization_evaluations[0]!.approved).toBe(false);
    expect(selCreep.personalization_evaluations[0]!.verdict).toBe("REJECT_HARM");
    expect(
      selCreep.personalization_evaluations[0]!.reasons.some((r) => r.includes("full-gstack")),
    ).toBe(true);
  });
});
