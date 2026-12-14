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
});
