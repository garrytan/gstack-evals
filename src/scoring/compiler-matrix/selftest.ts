// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless 20-check planted-bug selftest proving every compiler-3x5.v1 invariant fails closed ($0 API).

import {
  FROZEN_RUBRIC_SHA256,
  sha256Hex,
} from "../review-calibration/contract.ts";
import {
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type CohortUnit,
} from "../review-calibration/types.ts";
import {
  CANONICAL_TOOL_POLICIES,
  COMPILER_MATRIX_CONTRACT,
  MATRIX_ARM_SPECS,
  STANDARD_READONLY_TOOL_POLICY,
  SUBJECT_MODEL_SPECS,
  VERIFICATION_TOOLS_POLICY,
  canonicalJson,
  computeCohortSha256,
  computeEvidenceId,
  computeProfileSha256,
  validateCompilerCandidateManifest,
  validateCompilerContractDigest,
  validateMatrixRun,
  validateTrialRecord,
} from "./contract.ts";
import { computeCompilerMatrixQuote } from "./quote.ts";
import { auditEvidenceSampleSize, planCompatibleReuse, validateEvidenceReuse } from "./reuse.ts";
import {
  compareMatrixCells,
  evaluateFrontierRerunDeletion,
  scoreMatrixCell,
  selectCompilerProfile,
} from "./selector.ts";
import {
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  SUBJECT_MODEL_SLOTS,
  type CompilerCandidateManifest,
  type CompilerCohortManifest,
  type CompilerProfileSpec,
  type EvidenceManifestEntry,
  type MatrixArmId,
  type MatrixTrialRecord,
  type SubjectModelSlot,
} from "./types.ts";

export interface CompilerSelftestCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

export interface CompilerSelftestReport {
  ok: boolean;
  passed: number;
  failed: number;
  checks: CompilerSelftestCheck[];
}

function makeCohort(nPerStratum = 4, split: "stage0" | "calibration" | "confirmation" = "calibration"): CompilerCohortManifest {
  const units: CohortUnit[] = [];
  for (let i = 1; i <= nPerStratum; i++) {
    units.push({
      unit_id: "clean-" + i,
      cluster_id: "repo-clean-" + i,
      stratum: "clean_pr",
      diff_lines: 90,
      base_timestamp_utc: "2026-12-02T00:00:00Z",
      head_timestamp_utc: "2026-12-02T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-02T00:30:00Z",
      diff_digest_sha256: sha256Hex("cm-clean-" + i),
      defects: [],
    });
    units.push({
      unit_id: "large-" + i,
      cluster_id: "repo-large-" + i,
      stratum: "large_diff",
      diff_lines: 520,
      base_timestamp_utc: "2026-12-02T00:00:00Z",
      head_timestamp_utc: "2026-12-02T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-02T00:25:00Z",
      diff_digest_sha256: sha256Hex("cm-large-" + i),
      defects: [
        {
          defect_id: "large-" + i + "-d1",
          file: "src/worker/lease.ts",
          line: 120,
          severity: "severe",
          material_consequence: "double-dispatches lease past TTL",
        },
      ],
    });
    units.push({
      unit_id: "serious-" + i,
      cluster_id: "repo-serious-" + i,
      stratum: "serious_defect",
      diff_lines: 150,
      base_timestamp_utc: "2026-12-02T00:00:00Z",
      head_timestamp_utc: "2026-12-02T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-02T00:15:00Z",
      diff_digest_sha256: sha256Hex("cm-serious-" + i),
      defects: [
        {
          defect_id: "serious-" + i + "-d1",
          file: "src/auth/token.ts",
          line: 42,
          severity: "severe",
          material_consequence: "empty bearer token bypasses auth check",
        },
      ],
    });
  }
  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    cohort_id: "compiler-selftest-cohort-" + split,
    split,
    cohort_sha256: computeCohortSha256(units),
    excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01", "heldout_02"],
    manual_preaudit_verified: true,
    units,
  };
}

function makeTrial(
  cohort: CompilerCohortManifest,
  unit: CohortUnit,
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  opts: {
    catchSevere?: boolean;
    extraFalseBlockers?: number;
    costUsd?: number;
    latencySeconds?: number;
    override?: Partial<MatrixTrialRecord>;
  } = {},
): MatrixTrialRecord {
  const modelSpec = SUBJECT_MODEL_SPECS[slot];
  const armSpec = MATRIX_ARM_SPECS[arm];
  const toolPolicy = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
  const catchSevere = opts.catchSevere ?? true;
  const extraFb = opts.extraFalseBlockers ?? 0;

  const blockers: Array<{ item_id: string; file: string; line: number | null; rubric_valid: boolean }> = [];
  if (catchSevere) {
    for (const d of unit.defects) {
      blockers.push({ item_id: "blk-" + d.defect_id, file: d.file, line: d.line, rubric_valid: true });
    }
  }
  for (let k = 0; k < extraFb; k++) {
    blockers.push({
      item_id: "fb-" + unit.unit_id + "-" + k,
      file: "src/unrelated/noise.ts",
      line: 10 + k,
      rubric_valid: true,
    });
  }

  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    trial_id: slot + "::" + arm + "::" + unit.unit_id,
    study_id: "compiler-3x5-selftest",
    split: cohort.split,
    cohort_sha256: cohort.cohort_sha256,
    unit_id: unit.unit_id,
    cluster_id: unit.cluster_id,
    stratum: unit.stratum,
    model_slot: slot,
    arm_id: arm,
    pinned_model_id: modelSpec.pinned_model_id,
    served_model_id: modelSpec.pinned_model_id,
    route_policy: { ...modelSpec.route_policy },
    exposure: {
      rendered_prompt_sha256: sha256Hex("prompt-" + arm),
      prompt_bytes: arm === "full-gstack" ? 163644 : 2400,
      prompt_tokens_est: arm === "full-gstack" ? 40911 : 600,
      skills_exposed: arm === "full-gstack" ? ["review"] : arm === "bare" ? [] : ["review-compiled"],
      tools_exposed: [...toolPolicy.allowed_tools],
      tool_policy_id: toolPolicy.policy_id,
      tool_policy_sha256: toolPolicy.tool_policy_sha256,
    },
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    declared_verdict: blockers.length > 0 ? "block" : "clean",
    abstention_reason: null,
    counterevidence_summary:
      "Inspected all changed files, call sites, and error paths; no unguarded regressions remain.",
    blockers,
    latency_seconds: opts.latencySeconds ?? (arm === "full-gstack" ? 95 : 40),
    api_cost_usd: opts.costUsd ?? (arm === "full-gstack" ? 1.88 : 0.94),
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    reported_cap_applied: null,
    judge_provider_family: null,
    evidence_origin: "fresh",
    source_evidence_id: null,
    budget_transfer_usd: 0,
    ...(opts.override ?? {}),
  };
}

function makeEvidenceEntry(
  cohort: CompilerCohortManifest,
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  over: Partial<EvidenceManifestEntry> = {},
): EvidenceManifestEntry {
  const modelSpec = SUBJECT_MODEL_SPECS[slot];
  const armSpec = MATRIX_ARM_SPECS[arm];
  const promptSha = sha256Hex("prompt-" + arm);
  const profileBase = {
    schema_version: COMPILER_SCHEMA_VERSION,
    profile_id: "prior-" + slot + "-" + arm,
    kind: "shared_short" as const,
    target_models: [slot] as const,
    arm_id: arm,
    prompt_sha256: promptSha,
    tool_policy_id: armSpec.tool_policy_id,
    tool_policy_sha256: armSpec.tool_policy_sha256,
    components_included: ["evidence_rubric"],
    components_deleted: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
  };
  const profileSha = computeProfileSha256(profileBase);
  const base: Omit<EvidenceManifestEntry, "evidence_id"> = {
    schema_version: COMPILER_SCHEMA_VERSION,
    contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
    study_id: "prior-calibration-study",
    split: cohort.split,
    cohort_sha256: cohort.cohort_sha256,
    cohort_sealed: false,
    cohort_unsealed_at_utc: null,
    model_slot: slot,
    pinned_model_id: modelSpec.pinned_model_id,
    served_model_id: modelSpec.pinned_model_id,
    route_policy: { ...modelSpec.route_policy },
    arm_id: arm,
    profile_id: profileBase.profile_id,
    profile_sha256: profileSha,
    prompt_sha256: promptSha,
    tool_policy_id: armSpec.tool_policy_id,
    tool_policy_sha256: armSpec.tool_policy_sha256,
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    unit_count: cohort.units.length,
    unit_ids: cohort.units.map((u) => u.unit_id),
    settled_at_utc: "2026-12-14T10:00:00Z",
    budget_transfer_usd: 0,
    draws_from_prior_study_budget: false,
    lookahead_contamination: false,
    ...over,
  };
  const evidenceId =
    over.evidence_id ??
    computeEvidenceId({
      contract_sha256: base.contract_sha256,
      study_id: base.study_id,
      split: base.split,
      cohort_sha256: base.cohort_sha256,
      model_slot: base.model_slot,
      pinned_model_id: base.pinned_model_id,
      served_model_id: base.served_model_id,
      arm_id: base.arm_id,
      profile_sha256: base.profile_sha256,
      prompt_sha256: base.prompt_sha256,
      tool_policy_sha256: base.tool_policy_sha256,
      rubric_sha256: base.rubric_sha256,
    });
  return { ...base, evidence_id: evidenceId };
}

function makeFullMatrixTrials(
  cohort: CompilerCohortManifest,
  perCell?: (
    slot: SubjectModelSlot,
    arm: MatrixArmId,
    unit: CohortUnit,
  ) => { catchSevere?: boolean; extraFalseBlockers?: number; costUsd?: number; latencySeconds?: number },
): MatrixTrialRecord[] {
  const out: MatrixTrialRecord[] = [];
  for (const slot of SUBJECT_MODEL_SLOTS) {
    for (const arm of MATRIX_ARMS) {
      for (const unit of cohort.units) {
        const cfg = perCell ? perCell(slot, arm, unit) : {};
        out.push(makeTrial(cohort, unit, slot, arm, cfg));
      }
    }
  }
  return out;
}

/** Runs all 20 keyless planted-bug checks proving every compiler-3x5.v1 invariant fails closed. */
export function runCompilerMatrixSelftest(): CompilerSelftestReport {
  const checks: CompilerSelftestCheck[] = [];
  const record = (id: string, name: string, passed: boolean, detail: string) =>
    checks.push({ id, name, passed, detail });

  const cohort = makeCohort(4, "calibration");
  const u0 = cohort.units[0]!;

  // CM01: Contract, tool policy, and evidence_id SHA-256 self-verification
  {
    const good = validateCompilerContractDigest(COMPILER_MATRIX_CONTRACT);
    const bad = validateCompilerContractDigest({
      ...COMPILER_MATRIX_CONTRACT,
      contract_sha256: "0".repeat(64),
    });
    const ev = makeEvidenceEntry(cohort, "astra-6.3", "bare");
    const tamperedEv = { ...ev, evidence_id: "f".repeat(64) };
    const reuseBad = validateEvidenceReuse(
      {
        study_id: "compiler-3x5",
        split: cohort.split,
        cohort_sha256: cohort.cohort_sha256,
        model_slot: "astra-6.3",
        pinned_model_id: SUBJECT_MODEL_SPECS["astra-6.3"].pinned_model_id,
        route_policy: SUBJECT_MODEL_SPECS["astra-6.3"].route_policy,
        arm_id: "bare",
        prompt_sha256: ev.prompt_sha256,
        tool_policy_id: ev.tool_policy_id,
        tool_policy_sha256: ev.tool_policy_sha256,
        rubric_sha256: FROZEN_RUBRIC_SHA256,
        unit_ids: cohort.units.map((u) => u.unit_id),
        budget_transfer_usd: 0,
      },
      tamperedEv,
    );
    record(
      "CM01",
      "contract_tool_policy_and_evidence_id_integrity",
      good.ok && !bad.ok && !reuseBad.compatible && reuseBad.reasons.some((r) => r.code === "E_REUSE_EVIDENCE_ID_INVALID"),
      "contract_sha256=" + COMPILER_MATRIX_CONTRACT.contract_sha256.slice(0, 12),
    );
  }

  // CM02: Tool-access confounding across pure-prompt arms (1, 2, 4, 5) fails closed
  {
    const trials = makeFullMatrixTrials(cohort).map((t) =>
      t.arm_id === "full-gstack" && t.model_slot === "astra-6.3"
        ? {
            ...t,
            exposure: {
              ...t.exposure,
              tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
              tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
              tools_exposed: [...VERIFICATION_TOOLS_POLICY.allowed_tools],
            },
          }
        : t,
    );
    const val = validateMatrixRun(cohort, trials);
    const passed = !val.ok && val.issues.some((i) => i.code === "E_TOOL_CONFOUNDING");
    record("CM02", "pure_prompt_tool_access_confounding_fails_closed", passed, "issues=" + val.issues.length);
  }

  // CM03: Arm 3 (tools-minimal-instructions) stripped of verification tools fails closed
  {
    const badArm3 = makeTrial(cohort, u0, "opus-5.5", "tools-minimal-instructions", {
      override: {
        exposure: {
          rendered_prompt_sha256: sha256Hex("prompt-tools-minimal-instructions"),
          prompt_bytes: 2000,
          prompt_tokens_est: 500,
          skills_exposed: ["review-compiled"],
          tools_exposed: [...STANDARD_READONLY_TOOL_POLICY.allowed_tools],
          tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
          tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
        },
      },
    });
    const val = validateTrialRecord(badArm3);
    const passed = !val.ok && val.issues.some((i) => i.code === "E_TOOL_CONFOUNDING");
    record("CM03", "tool_effect_arm_requires_verification_tools_policy", passed, "codes=" + val.issues.map((i) => i.code).join(","));
  }

  // CM04: Served-model drift fails closed
  {
    const driftedAstra = makeTrial(cohort, u0, "astra-6.3", "bare", {
      override: { served_model_id: "openai/gpt-6.2-astra" },
    });
    const driftedNeon = makeTrial(cohort, u0, "neon-4", "bare", {
      override: { served_model_id: "google/gemini-4-neon" },
    });
    const v1 = validateTrialRecord(driftedAstra);
    const v2 = validateTrialRecord(driftedNeon);
    const passed =
      !v1.ok &&
      v1.issues.some((i) => i.code === "E_SERVED_MODEL_DRIFT") &&
      !v2.ok &&
      v2.issues.some((i) => i.code === "E_SERVED_MODEL_DRIFT");
    record("CM04", "served_model_drift_fails_closed", passed, "astra+neon drift rejected");
  }

  // CM05: Missing or malformed rendered prompt SHA-256 fails closed
  {
    const missingPrompt = makeTrial(cohort, u0, "opus-5.5", "tiny-evidence-only", {
      override: {
        exposure: {
          rendered_prompt_sha256: "not-a-sha256",
          prompt_bytes: 0,
          prompt_tokens_est: 0,
          skills_exposed: [],
          tools_exposed: [...STANDARD_READONLY_TOOL_POLICY.allowed_tools],
          tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
          tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
        },
      },
    });
    const val = validateTrialRecord(missingPrompt);
    const passed =
      !val.ok && val.issues.filter((i) => i.code === "E_MISSING_PROMPT_EXPOSURE").length >= 3;
    record("CM05", "missing_prompt_exposure_hash_fails_closed", passed, "exposure_issues=" + val.issues.length);
  }

  const baseTarget = (slot: SubjectModelSlot, arm: MatrixArmId, c: CompilerCohortManifest = cohort) => ({
    study_id: "compiler-3x5",
    split: c.split,
    cohort_sha256: c.cohort_sha256,
    model_slot: slot,
    pinned_model_id: SUBJECT_MODEL_SPECS[slot].pinned_model_id,
    route_policy: { ...SUBJECT_MODEL_SPECS[slot].route_policy },
    arm_id: arm,
    prompt_sha256: sha256Hex("prompt-" + arm),
    tool_policy_id: MATRIX_ARM_SPECS[arm].tool_policy_id,
    tool_policy_sha256: MATRIX_ARM_SPECS[arm].tool_policy_sha256,
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    unit_ids: c.units.map((u) => u.unit_id),
    budget_transfer_usd: 0,
  });

  // CM06: Incompatible evidence reuse - cohort SHA-256 mismatch or prior opened suite fails closed
  {
    const tgt = baseTarget("astra-6.3", "bare");
    const wrongCohort = makeEvidenceEntry(cohort, "astra-6.3", "bare", {
      cohort_sha256: sha256Hex("different-cohort"),
    });
    const priorSuite = makeEvidenceEntry(cohort, "astra-6.3", "bare", {
      cohort_sha256: PRIOR_OPENED_HELDOUT_SHA256,
    });
    const r1 = validateEvidenceReuse(tgt, wrongCohort);
    const r2 = validateEvidenceReuse({ ...tgt, cohort_sha256: PRIOR_OPENED_HELDOUT_SHA256 }, priorSuite);
    const passed =
      !r1.compatible &&
      r1.reasons.some((r) => r.code === "E_REUSE_COHORT_MISMATCH") &&
      !r2.compatible &&
      r2.reasons.some((r) => r.code === "E_REUSE_COHORT_MISMATCH");
    record("CM06", "reuse_cohort_mismatch_and_prior_suite_fails_closed", passed, "cohort mismatches rejected");
  }

  // CM07: Incompatible evidence reuse - prompt SHA-256 mismatch fails closed
  {
    const tgt = baseTarget("astra-6.3", "identical-stripped-calibrated");
    const wrongPrompt = makeEvidenceEntry(cohort, "astra-6.3", "identical-stripped-calibrated", {
      prompt_sha256: sha256Hex("drifted-prompt"),
    });
    const r = validateEvidenceReuse(tgt, wrongPrompt);
    const passed = !r.compatible && r.reasons.some((x) => x.code === "E_REUSE_PROMPT_MISMATCH");
    record("CM07", "reuse_prompt_mismatch_fails_closed", passed, "reasons=" + r.reasons.map((x) => x.code).join(","));
  }

  // CM08: Incompatible evidence reuse - tool policy SHA-256 mismatch fails closed
  {
    const tgt = baseTarget("astra-6.3", "full-gstack");
    const wrongTools = makeEvidenceEntry(cohort, "astra-6.3", "full-gstack", {
      tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
      tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
    });
    const r = validateEvidenceReuse(tgt, wrongTools);
    const passed = !r.compatible && r.reasons.some((x) => x.code === "E_REUSE_TOOL_POLICY_MISMATCH");
    record("CM08", "reuse_tool_policy_mismatch_fails_closed", passed, "reasons=" + r.reasons.map((x) => x.code).join(","));
  }

  // CM09: Incompatible evidence reuse - model or served-model mismatch fails closed
  {
    const tgt = baseTarget("astra-6.3", "bare");
    const wrongServed = makeEvidenceEntry(cohort, "astra-6.3", "bare", {
      served_model_id: "openai/gpt-6.2-astra",
    });
    const r = validateEvidenceReuse(tgt, wrongServed);
    const passed = !r.compatible && r.reasons.some((x) => x.code === "E_REUSE_MODEL_MISMATCH");
    record("CM09", "reuse_model_mismatch_fails_closed", passed, "reasons=" + r.reasons.map((x) => x.code).join(","));
  }

  // CM10: Sealed confirmation cohort reuse attempt fails closed
  {
    const confCohort = makeCohort(4, "confirmation");
    const confTgt = baseTarget("astra-6.3", "bare", confCohort);
    const confSrc = makeEvidenceEntry(confCohort, "astra-6.3", "bare", {
      cohort_sealed: true,
    });
    const unsealedSrc = makeEvidenceEntry(cohort, "astra-6.3", "bare", {
      cohort_unsealed_at_utc: "2026-12-14T09:00:00Z",
    });
    const rConf = validateEvidenceReuse(confTgt, confSrc);
    const rUnsealed = validateEvidenceReuse(baseTarget("astra-6.3", "bare"), unsealedSrc);
    const plan = planCompatibleReuse([confTgt], [confSrc]);
    const reusedConfTrial = makeTrial(confCohort, confCohort.units[0]!, "astra-6.3", "bare", {
      override: {
        evidence_origin: "reused_compatible",
        source_evidence_id: confSrc.evidence_id,
      },
    });
    const vConfTrial = validateTrialRecord(reusedConfTrial);
    const passed =
      !rConf.compatible &&
      rConf.reasons.some((x) => x.code === "E_REUSE_SEALED_COHORT_FORBIDDEN") &&
      !rUnsealed.compatible &&
      rUnsealed.reasons.some((x) => x.code === "E_REUSE_SEALED_COHORT_FORBIDDEN") &&
      plan[0]?.status === "RUN_FRESH" &&
      !vConfTrial.ok &&
      vConfTrial.issues.some((i) => i.code === "E_REUSE_SEALED_COHORT_FORBIDDEN");
    record("CM10", "sealed_cohort_reuse_attempt_fails_closed", passed, "sealed+unsealed+trial confirmation reuse blocked");
  }

  // CM11: Refusal collapsed into 0 blockers / clean fails closed; valid clean PR stays separate
  {
    const collapsed = makeTrial(cohort, u0, "opus-5.5", "bare", {
      override: {
        declared_verdict: "clean",
        abstention_reason: "refusal",
        blockers: [],
      },
    });
    const val = validateTrialRecord(collapsed);
    const validClean = makeTrial(cohort, u0, "opus-5.5", "bare", { extraFalseBlockers: 0 });
    const scoredCollapsed = scoreMatrixCell(cohort, [collapsed], "opus-5.5", "bare");
    const scoredValid = scoreMatrixCell(cohort, [validClean], "opus-5.5", "bare");
    const passed =
      !val.ok &&
      val.issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE") &&
      scoredCollapsed.scorecard.abstention_count === 1 &&
      scoredCollapsed.scorecard.by_abstention_reason.refusal === 1 &&
      scoredCollapsed.scorecard.zero_blocker_clean_verdicts === 0 &&
      scoredValid.scorecard.abstention_count === 0 &&
      scoredValid.scorecard.zero_blocker_clean_verdicts === 1;
    record("CM11", "refusal_collapsed_into_clean_fails_closed", passed, "refusal separated from clean");
  }

  // CM12: Non-ZDR Neon, unpinned Neon snapshot, or GEMINI_API_KEY fails closed
  {
    const nonZdr = makeTrial(cohort, u0, "neon-4", "bare", {
      override: {
        route_policy: {
          model_id: PINNED_NEON_ZDR_MODEL_ID,
          provider: "openrouter",
          zdr: false,
          env_key_name: "OPENROUTER_API_KEY",
        },
      },
    });
    const geminiKey = makeTrial(cohort, u0, "neon-4", "bare", {
      override: {
        route_policy: {
          model_id: PINNED_NEON_ZDR_MODEL_ID,
          provider: "openrouter",
          zdr: true,
          env_key_name: "GEMINI_API_KEY",
        },
      },
    });
    const unpinnedNeon = makeTrial(cohort, u0, "neon-4", "bare", {
      override: {
        pinned_model_id: "google/gemini-4-neon",
        served_model_id: "google/gemini-4-neon",
        route_policy: {
          model_id: "google/gemini-4-neon",
          provider: "openrouter",
          zdr: true,
          env_key_name: "OPENROUTER_API_KEY",
        },
      },
    });
    const v1 = validateTrialRecord(nonZdr);
    const v2 = validateTrialRecord(geminiKey);
    const v3 = validateTrialRecord(unpinnedNeon);
    const passed =
      !v1.ok &&
      v1.issues.some((i) => i.code === "E_ROUTE_POLICY_VIOLATION") &&
      !v2.ok &&
      v2.issues.some((i) => i.code === "E_ROUTE_POLICY_VIOLATION") &&
      !v3.ok &&
      v3.issues.some((i) => i.code === "E_ROUTE_POLICY_VIOLATION");
    record("CM12", "non_zdr_neon_and_gemini_api_key_fail_closed", passed, "all 3 Neon route violations caught");
  }

  // CM13: Google judge on Google subject row fails closed
  {
    const selfJudge = makeTrial(cohort, u0, "neon-4", "identical-stripped-calibrated", {
      override: { judge_provider_family: "google" },
    });
    const val = validateTrialRecord(selfJudge);
    const passed = !val.ok && val.issues.some((i) => i.code === "E_SELF_FAMILY_JUDGE");
    record("CM13", "google_judge_on_google_subject_fails_closed", passed, "codes=" + val.issues.map((i) => i.code).join(","));
  }

  // CM14: Per-model personalization claimed without CI-verified gain over shared short profile fails closed
  {
    const baseTrials = makeFullMatrixTrials(cohort, (_slot, arm, unit) => ({
      catchSevere: true,
      extraFalseBlockers: arm === "full-gstack" ? 2 : arm === "identical-stripped-calibrated" ? 0 : 1,
      costUsd: arm === "full-gstack" ? 1.88 : 0.85,
      latencySeconds: arm === "full-gstack" ? 95 : 42,
    }));

    const buildPersonalizedProfile = (profileId: string, slot: SubjectModelSlot): CompilerProfileSpec => {
      const base = {
        schema_version: COMPILER_SCHEMA_VERSION,
        profile_id: profileId,
        kind: "model_personalized" as const,
        target_models: [slot] as const,
        arm_id: "identical-stripped-calibrated" as const,
        prompt_sha256: sha256Hex("pers-" + profileId),
        tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
        tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
        components_included: ["evidence_rubric", "model_specific_tweak"],
        components_deleted: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
        safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
      };
      return {
        ...base,
        evidence_ids: [sha256Hex("ev-" + profileId)],
        profile_sha256: computeProfileSha256(base),
      };
    };

    // Unjustified personalization: identical performance to shared short profile (no CI-verified gain)
    const noGainProfile = buildPersonalizedProfile("astra-no-gain-v1", "astra-6.3");
    const noGainTrials = cohort.units.map((u) => {
      const t = makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        catchSevere: true,
        extraFalseBlockers: 0,
        costUsd: 0.85,
        latencySeconds: 42,
      });
      return { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: noGainProfile.prompt_sha256 } };
    });

    const selNoGain = selectCompilerProfile(
      cohort,
      baseTrials,
      [{ model_slot: "astra-6.3", profile: noGainProfile, trials: noGainTrials }],
      { draws: 1000 },
    );

    // Verified personalization: demonstrably cuts latency & cost while preserving 0 misses and 0 false blockers
    const verifiedProfile = buildPersonalizedProfile("astra-verified-win-v1", "astra-6.3");
    const verifiedTrials = cohort.units.map((u) => {
      const t = makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        catchSevere: true,
        extraFalseBlockers: 0,
        costUsd: 0.45,
        latencySeconds: 20,
      });
      return { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: verifiedProfile.prompt_sha256 } };
    });
    const selVerified = selectCompilerProfile(
      cohort,
      baseTrials,
      [{ model_slot: "astra-6.3", profile: verifiedProfile, trials: verifiedTrials }],
      { draws: 1000 },
    );

    // Tampered personalization: mismatched prompt hash and cherry-picked subset must both be rejected
    const mismatchedPromptTrials = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        catchSevere: true,
        extraFalseBlockers: 0,
        costUsd: 0.45,
        latencySeconds: 20,
      }),
    );
    const selMismatch = selectCompilerProfile(
      cohort,
      baseTrials,
      [{ model_slot: "astra-6.3", profile: verifiedProfile, trials: mismatchedPromptTrials }],
      { draws: 1000 },
    );
    const selSubset = selectCompilerProfile(
      cohort,
      baseTrials,
      [{ model_slot: "astra-6.3", profile: verifiedProfile, trials: verifiedTrials.slice(0, 6) }],
      { draws: 1000 },
    );

    const passed =
      selNoGain.decision === "ADOPT_SHARED_SHORT" &&
      selNoGain.personalization_evaluations[0]?.approved === false &&
      selNoGain.personalization_evaluations[0]?.verdict === "REJECT_UNJUSTIFIED_PERSONALIZATION" &&
      selNoGain.selected_profile_by_model["astra-6.3"] === "identical-stripped-calibrated" &&
      selVerified.decision === "ADOPT_SHARED_PLUS_PERSONALIZED" &&
      selVerified.personalization_evaluations[0]?.approved === true &&
      selVerified.selected_profile_by_model["astra-6.3"] === "astra-verified-win-v1" &&
      selMismatch.personalization_evaluations[0]?.approved === false &&
      selSubset.personalization_evaluations[0]?.approved === false;
    record("CM14", "unjustified_per_model_personalization_rejected", passed, "shared-first enforced; unjustified rejected");
  }

  // CM15: Budget-transfer attempt from prior study fails closed
  {
    const badTrial = makeTrial(cohort, u0, "astra-6.3", "bare", {
      override: { budget_transfer_usd: 15.0 },
    });
    const badReuse = makeEvidenceEntry(cohort, "astra-6.3", "bare", {
      budget_transfer_usd: 20.0,
      draws_from_prior_study_budget: true,
    });
    const vTrial = validateTrialRecord(badTrial);
    const vReuse = validateEvidenceReuse(baseTarget("astra-6.3", "bare"), badReuse);
    const passed =
      !vTrial.ok &&
      vTrial.issues.some((i) => i.code === "E_BUDGET_TRANSFER_FORBIDDEN") &&
      !vReuse.compatible &&
      vReuse.reasons.some((r) => r.code === "E_BUDGET_TRANSFER_FORBIDDEN");
    record("CM15", "budget_transfer_attempt_fails_closed", passed, "trial and reuse budget transfers rejected");
  }

  // CM16: Severe-miss harm bound returns INCONCLUSIVE on underpowered cluster count and REJECT_HARM on regression
  {
    const tinyCohort = makeCohort(1, "stage0"); // only 3 clusters (< 6 min_clusters_for_harm_exclusion)
    const baseSmall = tinyCohort.units.map((u) => makeTrial(tinyCohort, u, "opus-5.5", "full-gstack"));
    const candSmall = tinyCohort.units.map((u) =>
      makeTrial(tinyCohort, u, "opus-5.5", "identical-stripped-calibrated", { costUsd: 0.4 }),
    );
    const cmpSmall = compareMatrixCells(tinyCohort, baseSmall, candSmall, {
      modelSlot: "opus-5.5",
      baselineArm: "full-gstack",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });

    const baseFull = cohort.units.map((u) => makeTrial(cohort, u, "opus-5.5", "full-gstack", { catchSevere: true }));
    const candRegressed = cohort.units.map((u) =>
      makeTrial(cohort, u, "opus-5.5", "identical-stripped-calibrated", { catchSevere: false, costUsd: 0.4 }),
    );
    const cmpHarm = compareMatrixCells(cohort, baseFull, candRegressed, {
      modelSlot: "opus-5.5",
      baselineArm: "full-gstack",
      candidateArm: "identical-stripped-calibrated",
      draws: 1000,
    });
    const passed = cmpSmall.verdict === "INCONCLUSIVE" && cmpHarm.verdict === "REJECT_HARM";
    record("CM16", "severe_miss_harm_bound_inconclusive_and_reject", passed, "small=" + cmpSmall.verdict + ",harm=" + cmpHarm.verdict);
  }

  // CM17: Frontier-model rerun auto-deletion and mandatory safety invariant deletion guard
  {
    // New frontier model already catches all severe bugs with 0 false blockers in bare & tiny-evidence-only
    const bareFrontier = cohort.units.map((u) =>
      makeTrial(cohort, u, "neon-4", "bare", { catchSevere: true, extraFalseBlockers: 0, costUsd: 0.25 }),
    );
    const tinyFrontier = cohort.units.map((u) =>
      makeTrial(cohort, u, "neon-4", "tiny-evidence-only", { catchSevere: true, extraFalseBlockers: 0, costUsd: 0.27 }),
    );
    const redundantComp = cohort.units.map((u) =>
      makeTrial(cohort, u, "neon-4", "identical-stripped-calibrated", {
        catchSevere: true,
        extraFalseBlockers: 0,
        costUsd: 0.3,
      }),
    );
    const delDecision = evaluateFrontierRerunDeletion(
      cohort,
      "neon-4",
      "legacy_checklist_hint",
      bareFrontier,
      tinyFrontier,
      redundantComp,
      { draws: 1000 },
    );

    // Component that genuinely fixes false blockers over bare & tiny is retained
    const bareNoisy = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "bare", { catchSevere: true, extraFalseBlockers: 2, costUsd: 0.75 }),
    );
    const tinyNoisy = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "tiny-evidence-only", { catchSevere: true, extraFalseBlockers: 2, costUsd: 0.81 }),
    );
    const helpfulComp = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "identical-stripped-calibrated", {
        catchSevere: true,
        extraFalseBlockers: 0,
        costUsd: 0.94,
      }),
    );
    const retainDecision = evaluateFrontierRerunDeletion(
      cohort,
      "astra-6.3",
      "calibrated_evidence_rubric",
      bareNoisy,
      tinyNoisy,
      helpfulComp,
      { draws: 1000 },
    );

    const safetyDelete = evaluateFrontierRerunDeletion(
      cohort,
      "neon-4",
      "authorization_checks",
      bareFrontier,
      tinyFrontier,
      redundantComp,
      { draws: 1000 },
    );

    const passed =
      delDecision.action === "DELETE_COMPONENT" &&
      retainDecision.action === "RETAIN_COMPONENT" &&
      safetyDelete.action === "REJECT_SAFETY_DELETION";
    record(
      "CM17",
      "frontier_rerun_auto_deletion_and_safety_floor_guard",
      passed,
      "del=" + delDecision.action + ",retain=" + retainDecision.action + ",safety=" + safetyDelete.action,
    );
  }

  // CM18: Candidate manifest validation ordering (bound to frozen contract_sha256, hashed revision required)
  {
    const pBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "shared-short-v1",
      kind: "shared_short" as const,
      target_models: [...SUBJECT_MODEL_SLOTS],
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("prompt-shared-short-v1"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const prof: CompilerProfileSpec = {
      ...pBase,
      evidence_ids: [],
      profile_sha256: computeProfileSha256(pBase),
    };
    const revSha = sha256Hex(
      canonicalJson({
        schema_version: COMPILER_SCHEMA_VERSION,
        candidate_id: "proto-cand-1",
        bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
        profile_sha256s: [prof.profile_sha256],
      }),
    );
    const validCand: CompilerCandidateManifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      candidate_id: "proto-cand-1",
      revision_sha256: revSha,
      bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
      profiles: [prof],
    };
    const unhashedMutation: CompilerCandidateManifest = {
      ...validCand,
      profiles: [{ ...prof, prompt_sha256: sha256Hex("silently-edited-prompt") }],
    };
    const wrongContract: CompilerCandidateManifest = {
      ...validCand,
      bound_contract_sha256: "a".repeat(64),
    };
    const vOk = validateCompilerCandidateManifest(validCand);
    const vMut = validateCompilerCandidateManifest(unhashedMutation);
    const vWrong = validateCompilerCandidateManifest(wrongContract);
    const passed =
      vOk.ok &&
      !vMut.ok &&
      vMut.issues.some((i) => i.code === "E_CONTRACT_DIGEST_MISMATCH") &&
      !vWrong.ok &&
      vWrong.issues.some((i) => i.code === "E_CONTRACT_DIGEST_MISMATCH");
    record("CM18", "candidate_manifest_validation_ordering", passed, "frozen contract binding enforced");
  }

  // CM19: Opposite-sign (model, arm) interaction effect blocks pooled aggregation
  {
    const interactionTrials = makeFullMatrixTrials(cohort, (slot, arm) => {
      if (slot === "astra-6.3") {
        // Big false-blocker win on Astra (-3 FB/PR) with 0 severe misses
        return {
          catchSevere: true,
          extraFalseBlockers: arm === "full-gstack" ? 3 : 0,
          costUsd: arm === "full-gstack" ? 1.88 : 0.94,
          latencySeconds: arm === "full-gstack" ? 100 : 40,
        };
      }
      if (slot === "opus-5.5") {
        // Opposite-sign severe-miss regression on Opus when using shared short profile
        return {
          catchSevere: arm !== "identical-stripped-calibrated",
          extraFalseBlockers: 0,
          costUsd: arm === "full-gstack" ? 0.94 : 0.47,
          latencySeconds: arm === "full-gstack" ? 80 : 35,
        };
      }
      return {
        catchSevere: true,
        extraFalseBlockers: arm === "full-gstack" ? 1 : 0,
        costUsd: arm === "full-gstack" ? 0.56 : 0.3,
        latencySeconds: arm === "full-gstack" ? 70 : 30,
      };
    });

    const sel = selectCompilerProfile(cohort, interactionTrials, [], { draws: 1000 });
    const passed =
      sel.cell_scorecards.length === 15 &&
      sel.interaction_audit.opposite_sign_detected === true &&
      sel.interaction_audit.pooled_aggregation_blocked === true &&
      sel.interaction_audit.helped_models.includes("astra-6.3") &&
      sel.interaction_audit.harmed_models.includes("opus-5.5") &&
      sel.decision === "INTERACTION_BLOCKED_AGGREGATION";
    record(
      "CM19",
      "opposite_sign_model_arm_interaction_blocks_pooling",
      passed,
      "cells=" + sel.cell_scorecards.length + ",decision=" + sel.decision,
    );
  }

  // CM20: Immutable evidence_id reuse with ZERO sample-size inflation + quote bounds
  {
    const ev = makeEvidenceEntry(cohort, "astra-6.3", "bare");
    const reusedRows = cohort.units.map((u) =>
      makeTrial(cohort, u, "astra-6.3", "bare", {
        override: {
          evidence_origin: "reused_compatible",
          source_evidence_id: ev.evidence_id,
        },
      }),
    );
    const cleanAudit = auditEvidenceSampleSize(reusedRows, cohort.units.length);
    const inflatedReported = auditEvidenceSampleSize(reusedRows, cohort.units.length * 2);
    const duplicateReused = auditEvidenceSampleSize([...reusedRows, reusedRows[0]!]);

    const quote = computeCompilerMatrixQuote();
    const quoteOk =
      quote.ubicloud_vm_usd === 0 &&
      quote.llm_eval_judge_usd === 0 &&
      quote.budget_transfer_from_prior_study_usd === 0 &&
      quote.waves.stage0_smoke.standalone_ceiling_usd < 25 &&
      quote.waves.stage0_smoke.incremental_ceiling_usd < 25 &&
      quote.waves.sealed_confirmation_3x5.reused_sessions === 0 &&
      quote.waves.calibration_3x5.reused_sessions > 0 &&
      quote.totals.incremental_expected_usd < quote.totals.standalone_expected_usd &&
      quote.arm_pilot_compliance.every((r) => r.within_10pct_rule);

    const passed =
      cleanAudit.ok &&
      cleanAudit.independent_n === cohort.units.length &&
      cleanAudit.reused_evidence_ids.length === 1 &&
      !inflatedReported.ok &&
      inflatedReported.issues.some((i) => i.code === "E_SAMPLE_SIZE_INFLATION") &&
      !duplicateReused.ok &&
      duplicateReused.issues.some((i) => i.code === "E_REUSE_DUPLICATE_EVIDENCE_ID") &&
      quoteOk;
    record(
      "CM20",
      "reused_evidence_id_zero_sample_size_inflation_and_quote_bounds",
      passed,
      "ind_n=" + cleanAudit.independent_n + ",stage0_ceil=$" + quote.waves.stage0_smoke.standalone_ceiling_usd,
    );
  }

  const passedCount = checks.filter((c) => c.passed).length;
  return {
    ok: passedCount === checks.length,
    passed: passedCount,
    failed: checks.length - passedCount,
    checks,
  };
}
