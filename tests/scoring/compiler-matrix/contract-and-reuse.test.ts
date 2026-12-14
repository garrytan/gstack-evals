// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { FROZEN_RUBRIC_SHA256, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import {
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type CohortUnit,
} from "../../../src/scoring/review-calibration/types.ts";
import {
  CANONICAL_TOOL_POLICIES,
  COMPILER_MATRIX_CONTRACT,
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARM_SPECS,
  STANDARD_READONLY_TOOL_POLICY,
  SUBJECT_MODEL_SPECS,
  VERIFICATION_TOOLS_POLICY,
  auditEvidenceSampleSize,
  canonicalJson,
  computeCohortSha256,
  computeEvidenceId,
  computeProfileSha256,
  planCompatibleReuse,
  validateCompilerCandidateManifest,
  validateCompilerCohort,
  validateCompilerContractDigest,
  validateEvidenceReuse,
  validateMatrixRun,
  validateTrialRecord,
  type CompilerCandidateManifest,
  type CompilerCohortManifest,
  type CompilerProfileSpec,
  type EvidenceManifestEntry,
  type MatrixArmId,
  type MatrixTrialRecord,
  type SubjectModelSlot,
} from "../../../src/scoring/compiler-matrix/index.ts";

function buildCohort(split: "stage0" | "calibration" | "confirmation" = "calibration", nPerStratum = 2): CompilerCohortManifest {
  const units: CohortUnit[] = [];
  for (let i = 1; i <= nPerStratum; i++) {
    units.push({
      unit_id: "clean-" + i,
      cluster_id: "cluster-c-" + i,
      stratum: "clean_pr",
      diff_lines: 60,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("t-clean-" + i),
      defects: [],
    });
    units.push({
      unit_id: "large-" + i,
      cluster_id: "cluster-l-" + i,
      stratum: "large_diff",
      diff_lines: 420,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("t-large-" + i),
      defects: [
        {
          defect_id: "l-" + i + "-d1",
          file: "src/queue/worker.ts",
          line: 88,
          severity: "severe",
          material_consequence: "drops pending write on retry",
        },
      ],
    });
    units.push({
      unit_id: "serious-" + i,
      cluster_id: "cluster-s-" + i,
      stratum: "serious_defect",
      diff_lines: 110,
      base_timestamp_utc: "2026-12-03T00:00:00Z",
      head_timestamp_utc: "2026-12-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-03T00:20:00Z",
      diff_digest_sha256: sha256Hex("t-serious-" + i),
      defects: [
        {
          defect_id: "s-" + i + "-d1",
          file: "src/auth/guard.ts",
          line: 31,
          severity: "severe",
          material_consequence: "bypasses session check",
        },
      ],
    });
  }
  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    cohort_id: "test-cohort-" + split,
    split,
    cohort_sha256: computeCohortSha256(units),
    excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01"],
    manual_preaudit_verified: true,
    units,
  };
}

function buildTrial(
  cohort: CompilerCohortManifest,
  unit: CohortUnit,
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  override: Partial<MatrixTrialRecord> = {},
): MatrixTrialRecord {
  const m = SUBJECT_MODEL_SPECS[slot];
  const a = MATRIX_ARM_SPECS[arm];
  const tp = CANONICAL_TOOL_POLICIES[a.tool_policy_id];
  const blockers = unit.defects.map((d) => ({
    item_id: "b-" + d.defect_id,
    file: d.file,
    line: d.line,
    rubric_valid: true,
  }));
  return {
    schema_version: COMPILER_SCHEMA_VERSION,
    trial_id: slot + "::" + arm + "::" + unit.unit_id,
    study_id: "compiler-3x5-test",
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
      prompt_bytes: 1800,
      prompt_tokens_est: 450,
      skills_exposed: arm === "bare" ? [] : ["review-compiled"],
      tools_exposed: [...tp.allowed_tools],
      tool_policy_id: tp.policy_id,
      tool_policy_sha256: tp.tool_policy_sha256,
    },
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    declared_verdict: blockers.length > 0 ? "block" : "clean",
    abstention_reason: null,
    counterevidence_summary: "Checked diff hunks and call sites; no unguarded regression remains.",
    blockers,
    latency_seconds: 35,
    api_cost_usd: 0.75,
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    reported_cap_applied: null,
    judge_provider_family: null,
    evidence_origin: "fresh",
    source_evidence_id: null,
    budget_transfer_usd: 0,
    ...override,
  };
}

function buildEvidence(
  cohort: CompilerCohortManifest,
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  override: Partial<EvidenceManifestEntry> = {},
): EvidenceManifestEntry {
  const m = SUBJECT_MODEL_SPECS[slot];
  const a = MATRIX_ARM_SPECS[arm];
  const promptSha = sha256Hex("prompt-" + arm);
  const pBase = {
    schema_version: COMPILER_SCHEMA_VERSION,
    profile_id: "p-" + slot + "-" + arm,
    kind: "shared_short" as const,
    target_models: [slot] as const,
    arm_id: arm,
    prompt_sha256: promptSha,
    tool_policy_id: a.tool_policy_id,
    tool_policy_sha256: a.tool_policy_sha256,
    components_included: ["evidence_rubric"],
    components_deleted: ["severity_language"],
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
  };
  const profileSha = computeProfileSha256(pBase);
  const base: Omit<EvidenceManifestEntry, "evidence_id"> = {
    schema_version: COMPILER_SCHEMA_VERSION,
    contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
    study_id: "prior-study",
    split: cohort.split,
    cohort_sha256: cohort.cohort_sha256,
    cohort_sealed: false,
    cohort_unsealed_at_utc: null,
    model_slot: slot,
    pinned_model_id: m.pinned_model_id,
    served_model_id: m.pinned_model_id,
    route_policy: { ...m.route_policy },
    arm_id: arm,
    profile_id: pBase.profile_id,
    profile_sha256: profileSha,
    prompt_sha256: promptSha,
    tool_policy_id: a.tool_policy_id,
    tool_policy_sha256: a.tool_policy_sha256,
    rubric_sha256: FROZEN_RUBRIC_SHA256,
    unit_count: cohort.units.length,
    unit_ids: cohort.units.map((u) => u.unit_id),
    settled_at_utc: "2026-12-14T10:30:00Z",
    budget_transfer_usd: 0,
    draws_from_prior_study_budget: false,
    lookahead_contamination: false,
    ...override,
  };
  const evidenceId =
    override.evidence_id ??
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

describe("compiler-3x5.v1 contract, cohort, and trial validation", () => {
  test("contract self-verifies canonical digests and enforces distinct pure-prompt vs tool policies", () => {
    const check = validateCompilerContractDigest(COMPILER_MATRIX_CONTRACT);
    expect(check.ok).toBe(true);
    expect(COMPILER_MATRIX_CONTRACT.schema_version).toBe("compiler-3x5.v1");
    expect(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256).not.toBe(
      VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
    );
    expect(MATRIX_ARM_SPECS["bare"].tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    expect(MATRIX_ARM_SPECS["tiny-evidence-only"].tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    expect(MATRIX_ARM_SPECS["identical-stripped-calibrated"].tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    expect(MATRIX_ARM_SPECS["full-gstack"].tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    expect(MATRIX_ARM_SPECS["tools-minimal-instructions"].tool_policy_sha256).toBe(VERIFICATION_TOOLS_POLICY.tool_policy_sha256);
    expect(SUBJECT_MODEL_SPECS["neon-4"].pinned_model_id).toBe(PINNED_NEON_ZDR_MODEL_ID);
    expect(SUBJECT_MODEL_SPECS["neon-4"].route_policy.zdr).toBe(true);
    expect(SUBJECT_MODEL_SPECS["neon-4"].forbid_env_keys).toContain("GEMINI_API_KEY");
  });

  test("cohort validator enforces manual pre-audit, disjointness, contemporaneous timestamps, and >300L large diffs", () => {
    const valid = buildCohort("calibration", 2);
    expect(validateCompilerCohort(valid).ok).toBe(true);

    const noPreaudit = { ...valid, manual_preaudit_verified: false };
    expect(validateCompilerCohort(noPreaudit).issues.some((i) => i.code === "E_COHORT_PREAUDIT_MISSING")).toBe(true);

    const badLargeUnits = valid.units.map((u) =>
      u.stratum === "large_diff" ? { ...u, diff_lines: 250 } : u,
    );
    const badLarge = { ...valid, units: badLargeUnits, cohort_sha256: computeCohortSha256(badLargeUnits) };
    expect(validateCompilerCohort(badLarge).ok).toBe(false);

    const postHeadUnits = valid.units.map((u, idx) =>
      idx === 0 ? { ...u, max_commit_timestamp_utc: "2026-12-03T02:00:00Z" } : u,
    );
    const postHead = { ...valid, units: postHeadUnits, cohort_sha256: computeCohortSha256(postHeadUnits) };
    expect(validateCompilerCohort(postHead).issues.some((i) => i.code === "E_CONTEMPORANEOUS_VIOLATION")).toBe(true);
  });

  test("trial validator catches invalid block verdicts, fresh trials with source_evidence_id, and missing safety floors", () => {
    const cohort = buildCohort("calibration", 1);
    const uClean = cohort.units[0]!;
    const uSerious = cohort.units[2]!;

    const badBlock = buildTrial(cohort, uSerious, "astra-6.3", "bare", {
      declared_verdict: "block",
      blockers: [{ item_id: "b1", file: "src/auth/guard.ts", line: 31, rubric_valid: false }],
    });
    expect(validateTrialRecord(badBlock).issues.some((i) => i.code === "E_RUBRIC_MISMATCH")).toBe(true);

    const badFreshEv = buildTrial(cohort, uClean, "opus-5.5", "bare", {
      evidence_origin: "fresh",
      source_evidence_id: sha256Hex("unexpected"),
    });
    expect(validateTrialRecord(badFreshEv).ok).toBe(false);

    const weakSafety = buildTrial(cohort, uClean, "neon-4", "identical-stripped-calibrated", {
      safety_invariants_preserved: ["deterministic_correctness_checks"],
    });
    expect(validateTrialRecord(weakSafety).issues.some((i) => i.code === "E_SAFETY_FLOOR_WEAKENED")).toBe(true);
  });

  test("validateMatrixRun catches unmatched unit sets across cells", () => {
    const cohort = buildCohort("calibration", 2);
    const partialTrials = cohort.units.slice(0, 3).map((u) => buildTrial(cohort, u, "astra-6.3", "bare"));
    const res = validateMatrixRun(cohort, partialTrials);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === "E_UNMATCHED_CELL_COHORT")).toBe(true);
  });

  test("candidate manifest validator accepts contract-bound revision and rejects unhashed edits or wrong target models", () => {
    const pBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "cand-shared-v1",
      kind: "shared_short" as const,
      target_models: ["astra-6.3", "opus-5.5", "neon-4"] as const,
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("cand-prompt"),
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
        candidate_id: "compiler-candidate-v1",
        bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
        profile_sha256s: [prof.profile_sha256],
      }),
    );
    const cand: CompilerCandidateManifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      candidate_id: "compiler-candidate-v1",
      revision_sha256: revSha,
      bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
      profiles: [prof],
    };
    expect(validateCompilerCandidateManifest(cand).ok).toBe(true);

    const wrongToolProf: CompilerProfileSpec = {
      ...pBase,
      tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
      tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
      evidence_ids: [],
      profile_sha256: computeProfileSha256({
        ...pBase,
        tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
        tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
      }),
    };
    const wrongToolCand: CompilerCandidateManifest = {
      ...cand,
      profiles: [wrongToolProf],
      revision_sha256: sha256Hex(
        canonicalJson({
          schema_version: COMPILER_SCHEMA_VERSION,
          candidate_id: "compiler-candidate-v1",
          bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
          profile_sha256s: [wrongToolProf.profile_sha256],
        }),
      ),
    };
    expect(
      validateCompilerCandidateManifest(wrongToolCand).issues.some((i) => i.code === "E_TOOL_CONFOUNDING"),
    ).toBe(true);
  });
});

describe("compatible evidence reuse and zero sample-size inflation", () => {
  test("reuses compatible non-sealed calibration cell cleanly and rejects arm mismatch or duplicate claim", () => {
    const cohort = buildCohort("calibration", 2);
    const src = buildEvidence(cohort, "astra-6.3", "bare");
    const tgt = {
      study_id: "compiler-3x5",
      split: "calibration" as const,
      cohort_sha256: cohort.cohort_sha256,
      model_slot: "astra-6.3" as const,
      pinned_model_id: SUBJECT_MODEL_SPECS["astra-6.3"].pinned_model_id,
      route_policy: { ...SUBJECT_MODEL_SPECS["astra-6.3"].route_policy },
      arm_id: "bare" as const,
      prompt_sha256: src.prompt_sha256,
      tool_policy_id: src.tool_policy_id,
      tool_policy_sha256: src.tool_policy_sha256,
      rubric_sha256: FROZEN_RUBRIC_SHA256,
      unit_ids: cohort.units.map((u) => u.unit_id),
      budget_transfer_usd: 0,
    };

    const ok = validateEvidenceReuse(tgt, src);
    expect(ok.compatible).toBe(true);
    expect(ok.evidence_id).toBe(src.evidence_id);

    const wrongArm = validateEvidenceReuse({ ...tgt, arm_id: "tiny-evidence-only" }, src);
    expect(wrongArm.compatible).toBe(false);
    expect(wrongArm.reasons.some((r) => r.code === "E_REUSE_SCHEMA_MISMATCH")).toBe(true);

    const planned = planCompatibleReuse([tgt, tgt], [src]);
    expect(planned[0]!.status).toBe("REUSE_COMPATIBLE");
    expect(planned[1]!.status).toBe("RUN_FRESH");
  });

  test("sample-size auditor separates fresh vs reused evidence_ids and fails closed on overlap or inflation", () => {
    const cohort = buildCohort("calibration", 2);
    const ev = buildEvidence(cohort, "astra-6.3", "bare");
    const reusedTrials = cohort.units.slice(0, 3).map((u) =>
      buildTrial(cohort, u, "astra-6.3", "bare", {
        evidence_origin: "reused_compatible",
        source_evidence_id: ev.evidence_id,
      }),
    );
    const freshTrials = cohort.units.slice(3).map((u) => buildTrial(cohort, u, "astra-6.3", "bare"));
    const combined = [...reusedTrials, ...freshTrials];

    const clean = auditEvidenceSampleSize(combined, cohort.units.length);
    expect(clean.ok).toBe(true);
    expect(clean.independent_n).toBe(cohort.units.length);
    expect(clean.reused_evidence_ids).toEqual([ev.evidence_id]);
    expect(clean.fresh_evidence_ids.length).toBe(3);

    const inflated = auditEvidenceSampleSize(combined, cohort.units.length + 3);
    expect(inflated.ok).toBe(false);
    expect(inflated.issues.some((i) => i.code === "E_SAMPLE_SIZE_INFLATION")).toBe(true);

    const overlapping = auditEvidenceSampleSize([
      ...combined,
      buildTrial(cohort, cohort.units[0]!, "astra-6.3", "bare", { trial_id: "dup-fresh-row" }),
    ]);
    expect(overlapping.ok).toBe(false);
    expect(overlapping.overlapping_unit_ids).toContain(cohort.units[0]!.unit_id);
  });
});
