// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { FROZEN_RUBRIC_SHA256, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import { findingMatchesDefect } from "../../../src/scoring/review-calibration/scorer.ts";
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
  MATRIX_ARMS,
  MATRIX_ARM_SPECS,
  STANDARD_READONLY_TOOL_POLICY,
  SUBJECT_MODEL_SLOTS,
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

  test("hardened trust-boundary guards reject confirmation reuse, malformed JSON, canonical drift, cross-cell reuse, and prompt drift", () => {
    // 1. Confirmation split rejects reused_compatible in both validateTrialRecord and validateMatrixRun
    const confCohort = buildCohort("confirmation", 4);
    const fakeEvId = sha256Hex("fake-conf-ev");
    const reusedConfTrial = buildTrial(confCohort, confCohort.units[0]!, "astra-6.3", "bare", {
      evidence_origin: "reused_compatible",
      source_evidence_id: fakeEvId,
    });
    expect(
      validateTrialRecord(reusedConfTrial).issues.some((i) => i.code === "E_REUSE_SEALED_COHORT_FORBIDDEN"),
    ).toBe(true);

    // 2. Confirmation split enforces >= 12 distinct repo clusters even when units.length < 12
    const smallConf = buildCohort("confirmation", 2); // 6 units, 6 clusters < 12
    expect(
      validateCompilerCohort(smallConf).issues.some(
        (i) => i.code === "E_COHORT_SCHEMA" && i.message.includes("12 distinct repo clusters"),
      ),
    ).toBe(true);

    // 3. Non-canonical split and malformed inputs return issues without throwing
    expect(
      validateCompilerCohort({ ...smallConf, split: "CONFIRMATION" as unknown as "confirmation" }).ok,
    ).toBe(false);
    expect(validateCompilerCohort(null as unknown as CompilerCohortManifest).ok).toBe(false);
    expect(
      validateCompilerCohort({
        ...smallConf,
        cohort_sha256: 123 as unknown as string,
        units: "not-an-array" as unknown as CohortUnit[],
      }).ok,
    ).toBe(false);
    expect(validateTrialRecord(null as unknown as MatrixTrialRecord).ok).toBe(false);
    expect(
      validateMatrixRun(null as unknown as CompilerCohortManifest, [null as unknown as MatrixTrialRecord]).ok,
    ).toBe(false);

    // 4. validateMatrixRun rejects cross-cell duplicate source_evidence_id and mid-cell prompt drift
    const calCohort = buildCohort("calibration", 2);
    const fullTrials: MatrixTrialRecord[] = [];
    for (const slot of SUBJECT_MODEL_SLOTS) {
      for (const arm of MATRIX_ARMS) {
        for (const u of calCohort.units) {
          fullTrials.push(buildTrial(calCohort, u, slot, arm));
        }
      }
    }
    const sharedEvId = sha256Hex("cross-cell-ev");
    const withCrossCellReuse = fullTrials.map((t) =>
      (t.model_slot === "astra-6.3" && t.arm_id === "bare") ||
      (t.model_slot === "astra-6.3" && t.arm_id === "tiny-evidence-only")
        ? { ...t, evidence_origin: "reused_compatible" as const, source_evidence_id: sharedEvId }
        : t,
    );
    expect(
      validateMatrixRun(calCohort, withCrossCellReuse).issues.some(
        (i) => i.code === "E_REUSE_DUPLICATE_EVIDENCE_ID",
      ),
    ).toBe(true);

    const withMidCellPromptDrift = fullTrials.map((t, idx) =>
      idx === 0
        ? { ...t, exposure: { ...t.exposure, rendered_prompt_sha256: sha256Hex("drifted-mid-cell") } }
        : t,
    );
    expect(
      validateMatrixRun(calCohort, withMidCellPromptDrift).issues.some(
        (i) => i.code === "E_PROMPT_DRIFT" && i.message.includes("mixed rendered_prompt_sha256"),
      ),
    ).toBe(true);

    // 5. validateEvidenceReuse fails closed on omitted booleans, non-canonical split, and non-canonical model/tool pins
    const src = buildEvidence(calCohort, "astra-6.3", "bare");
    const tgt = {
      study_id: "compiler-3x5",
      split: "calibration" as const,
      cohort_sha256: calCohort.cohort_sha256,
      model_slot: "astra-6.3" as const,
      pinned_model_id: SUBJECT_MODEL_SPECS["astra-6.3"].pinned_model_id,
      route_policy: { ...SUBJECT_MODEL_SPECS["astra-6.3"].route_policy },
      arm_id: "bare" as const,
      prompt_sha256: src.prompt_sha256,
      tool_policy_id: src.tool_policy_id,
      tool_policy_sha256: src.tool_policy_sha256,
      rubric_sha256: FROZEN_RUBRIC_SHA256,
      unit_ids: calCohort.units.map((u) => u.unit_id),
      budget_transfer_usd: 0,
    };

    const omittedBooleans = {
      ...src,
      cohort_sealed: undefined as unknown as boolean,
      draws_from_prior_study_budget: undefined as unknown as boolean,
      lookahead_contamination: undefined as unknown as boolean,
    };
    const rOmitted = validateEvidenceReuse(tgt, omittedBooleans);
    expect(rOmitted.compatible).toBe(false);
    expect(rOmitted.reasons.some((r) => r.code === "E_REUSE_SEALED_COHORT_FORBIDDEN")).toBe(true);
    expect(rOmitted.reasons.some((r) => r.code === "E_BUDGET_TRANSFER_FORBIDDEN")).toBe(true);

    // Non-canonical pinned_model_id & tool_policy_sha256 matching each other still fail closed against canonical spec
    const customModelId = "openai/gpt-custom-spoofed";
    const spoofedSrc = buildEvidence(calCohort, "astra-6.3", "bare", {
      pinned_model_id: customModelId,
      served_model_id: customModelId,
      tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
      tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
    });
    const spoofedTgt = {
      ...tgt,
      pinned_model_id: customModelId,
      tool_policy_id: VERIFICATION_TOOLS_POLICY.policy_id,
      tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
    };
    const rSpoofed = validateEvidenceReuse(spoofedTgt, spoofedSrc);
    expect(rSpoofed.compatible).toBe(false);
    expect(rSpoofed.reasons.some((r) => r.code === "E_REUSE_MODEL_MISMATCH")).toBe(true);
    expect(rSpoofed.reasons.some((r) => r.code === "E_REUSE_TOOL_POLICY_MISMATCH")).toBe(true);

    // Malformed non-object reuse inputs return compatible: false without throwing
    expect(
      validateEvidenceReuse(null as unknown as typeof tgt, null as unknown as typeof src).compatible,
    ).toBe(false);

    // 6. computeCohortSha256 uses deterministic ASCII/UTF-16 order (independent of ICU localeCompare)
    const uUpper: CohortUnit = { ...calCohort.units[0]!, unit_id: "A-1" };
    const uLower: CohortUnit = { ...calCohort.units[0]!, unit_id: "a-1" };
    expect(computeCohortSha256([uLower, uUpper])).toBe(computeCohortSha256([uUpper, uLower]));

    // 7. validateCompilerCandidateManifest rejects invalid profile kind, duplicate profile_id, and bad evidence_ids
    const pBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "dup-prof",
      kind: "shared_short" as const,
      target_models: [...SUBJECT_MODEL_SLOTS],
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("p-dup"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const profDup = {
      ...pBase,
      evidence_ids: ["not-a-sha256"],
      profile_sha256: computeProfileSha256(pBase),
    };
    const badCand: CompilerCandidateManifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      candidate_id: "dup-cand",
      bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
      profiles: [profDup, { ...profDup, kind: "bogus" as unknown as "shared_short" }],
      revision_sha256: sha256Hex(
        canonicalJson({
          schema_version: COMPILER_SCHEMA_VERSION,
          candidate_id: "dup-cand",
          bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
          profile_sha256s: [profDup.profile_sha256, profDup.profile_sha256],
        }),
      ),
    };
    const candRes = validateCompilerCandidateManifest(badCand);
    expect(candRes.ok).toBe(false);
    expect(candRes.issues.some((i) => i.message.includes("duplicate profile_id"))).toBe(true);
    expect(candRes.issues.some((i) => i.message.includes("evidence_ids"))).toBe(true);
  });

  test("Round-2 hardening: malformed JSON, prototype keys, safety deletion, malformed blockers, auditEvidenceSampleSize, and full rejection code table", () => {
    const calCohort = buildCohort("calibration", 2);
    const u0 = calCohort.units[0]!;
    const seriousUnit = calCohort.units.find((u) => u.stratum === "serious_defect")!;

    // 1. Malformed route_policy: {}, non-string judge_provider_family, non-iterable safety_invariants_preserved
    const badRouteTrial = buildTrial(calCohort, u0, "astra-6.3", "bare", {
      route_policy: {} as unknown as MatrixTrialRecord["route_policy"],
    });
    expect(validateTrialRecord(badRouteTrial).ok).toBe(false);

    const badJudgeTrial = buildTrial(calCohort, u0, "neon-4", "bare", {
      judge_provider_family: true as unknown as string,
    });
    expect(
      validateTrialRecord(badJudgeTrial).issues.some((i) => i.code === "E_SELF_FAMILY_JUDGE"),
    ).toBe(true);

    const badSafetyIterTrial = buildTrial(calCohort, u0, "astra-6.3", "bare", {
      safety_invariants_preserved: 123 as unknown as MatrixTrialRecord["safety_invariants_preserved"],
    });
    expect(
      validateTrialRecord(badSafetyIterTrial).issues.some((i) => i.code === "E_SAFETY_FLOOR_WEAKENED"),
    ).toBe(true);

    // 2. Malformed blocker (file: null, rubric_valid: true) and non-array blockers rejected
    const badBlockerTrial = buildTrial(calCohort, seriousUnit, "astra-6.3", "bare", {
      declared_verdict: "block",
      blockers: [
        { item_id: "b1", file: seriousUnit.defects[0]!.file, line: seriousUnit.defects[0]!.line, rubric_valid: true },
        { item_id: "b2", file: null as unknown as string, line: 1, rubric_valid: true },
      ],
    });
    expect(validateTrialRecord(badBlockerTrial).ok).toBe(false);
    expect(
      validateTrialRecord(
        buildTrial(calCohort, u0, "astra-6.3", "bare", { blockers: "none" as unknown as MatrixTrialRecord["blockers"] }),
      ).ok,
    ).toBe(false);

    // 3. Candidate manifest: null profile entry, prototype key arm_id='toString', non-iterable safety, components_deleted deleting safety invariant, non-array components
    const pBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "r2-prof",
      kind: "shared_short" as const,
      target_models: [...SUBJECT_MODEL_SLOTS],
      arm_id: "identical-stripped-calibrated" as const,
      prompt_sha256: sha256Hex("r2-prompt"),
      tool_policy_id: STANDARD_READONLY_TOOL_POLICY.policy_id,
      tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const validProf: CompilerProfileSpec = {
      ...pBase,
      evidence_ids: [],
      profile_sha256: computeProfileSha256(pBase),
    };
    const mkCand = (profiles: CompilerProfileSpec[]): CompilerCandidateManifest => ({
      schema_version: COMPILER_SCHEMA_VERSION,
      candidate_id: "r2-cand",
      bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
      profiles,
      revision_sha256: sha256Hex(
        canonicalJson({
          schema_version: COMPILER_SCHEMA_VERSION,
          candidate_id: "r2-cand",
          bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
          profile_sha256s: profiles.filter(Boolean).map((p) => p.profile_sha256).sort(),
        }),
      ),
    });

    expect(validateCompilerCandidateManifest(mkCand([null as unknown as CompilerProfileSpec])).ok).toBe(false);
    expect(
      validateCompilerCandidateManifest(
        mkCand([{ ...validProf, safety_invariants_preserved: 99 as unknown as CompilerProfileSpec["safety_invariants_preserved"] }]),
      ).ok,
    ).toBe(false);
    expect(
      validateCompilerCandidateManifest(
        mkCand([
          {
            ...validProf,
            arm_id: "toString" as unknown as MatrixArmId,
            tool_policy_id: undefined as unknown as CompilerProfileSpec["tool_policy_id"],
            tool_policy_sha256: undefined as unknown as string,
          },
        ]),
      ).issues.some((i) => i.code === "E_TOOL_POLICY_MISMATCH"),
    ).toBe(true);

    const safetyDeleteBase = {
      ...pBase,
      components_deleted: ["authorization_checks", "safety_permission_floors"],
    };
    const safetyDeleteProf: CompilerProfileSpec = {
      ...safetyDeleteBase,
      evidence_ids: [],
      profile_sha256: computeProfileSha256(safetyDeleteBase),
    };
    expect(
      validateCompilerCandidateManifest(mkCand([safetyDeleteProf])).issues.some(
        (i) => i.code === "E_SAFETY_FLOOR_WEAKENED",
      ),
    ).toBe(true);

    // computeProfileSha256 throws on non-array components_included instead of masking as []
    expect(() =>
      computeProfileSha256({
        ...pBase,
        components_included: "not-an-array" as unknown as string[],
      }),
    ).toThrow("E_SCHEMA_VERSION");

    // 4. Cohort malformed defect entry, non-array excluded_diff_digests_sha256, non-string cluster_id
    const badDefectsUnit: CohortUnit = {
      ...seriousUnit,
      defects: [null as unknown as CohortUnit["defects"][number]],
    };
    const badCohortUnits = calCohort.units.map((u) => (u.unit_id === seriousUnit.unit_id ? badDefectsUnit : u));
    expect(
      validateCompilerCohort({
        ...calCohort,
        units: badCohortUnits,
        cohort_sha256: computeCohortSha256(badCohortUnits),
      }).ok,
    ).toBe(false);
    expect(
      validateCompilerCohort({
        ...calCohort,
        excluded_diff_digests_sha256: "not-array" as unknown as string[],
      }).ok,
    ).toBe(false);
    const badClusterUnits = calCohort.units.map((u, idx) =>
      idx === 0 ? { ...u, cluster_id: 42 as unknown as string } : u,
    );
    expect(
      validateCompilerCohort({
        ...calCohort,
        units: badClusterUnits,
        cohort_sha256: computeCohortSha256(badClusterUnits),
      }).ok,
    ).toBe(false);

    // 5. Prototype key slot='toString' in validateEvidenceReuse fails closed without throwing
    const src = buildEvidence(calCohort, "astra-6.3", "bare");
    const tgt = {
      study_id: "compiler-3x5",
      split: "calibration" as const,
      cohort_sha256: calCohort.cohort_sha256,
      model_slot: "astra-6.3" as const,
      pinned_model_id: SUBJECT_MODEL_SPECS["astra-6.3"].pinned_model_id,
      route_policy: { ...SUBJECT_MODEL_SPECS["astra-6.3"].route_policy },
      arm_id: "bare" as const,
      prompt_sha256: src.prompt_sha256,
      tool_policy_id: src.tool_policy_id,
      tool_policy_sha256: src.tool_policy_sha256,
      rubric_sha256: FROZEN_RUBRIC_SHA256,
      unit_ids: calCohort.units.map((u) => u.unit_id),
      budget_transfer_usd: 0,
    };
    expect(
      validateEvidenceReuse(
        { ...tgt, model_slot: "toString" as unknown as SubjectModelSlot },
        { ...src, model_slot: "toString" as unknown as SubjectModelSlot },
      ).compatible,
    ).toBe(false);

    // 6. auditEvidenceSampleSize rejects NaN/negative reportedN, null trial entry, unknown evidence_origin
    const validTrials = [buildTrial(calCohort, u0, "astra-6.3", "bare")];
    expect(auditEvidenceSampleSize(validTrials, Number.NaN).ok).toBe(false);
    expect(auditEvidenceSampleSize(validTrials, -1).ok).toBe(false);
    expect(auditEvidenceSampleSize([null as unknown as MatrixTrialRecord]).ok).toBe(false);
    expect(
      auditEvidenceSampleSize([
        buildTrial(calCohort, u0, "astra-6.3", "bare", {
          evidence_origin: "synthetic_bogus" as unknown as MatrixTrialRecord["evidence_origin"],
        }),
      ]).ok,
    ).toBe(false);

    // 7. Table-driven coverage of remaining rejection codes: E_COHORT_CONTAMINATION, E_SEVERE_FINDING_CAP, investigate contradiction, E_REUSE_ROUTE/RUBRIC/UNIT_COUNT/LOOKAHEAD
    expect(
      validateCompilerCohort({ ...calCohort, excluded_suite_sha256s: [] }).issues.some(
        (i) => i.code === "E_COHORT_CONTAMINATION",
      ),
    ).toBe(true);
    expect(
      validateCompilerCohort({ ...calCohort, excluded_unit_ids: [u0.unit_id] }).issues.some(
        (i) => i.code === "E_COHORT_CONTAMINATION",
      ),
    ).toBe(true);
    expect(
      validateCompilerCohort({ ...calCohort, excluded_diff_digests_sha256: [u0.diff_digest_sha256] }).issues.some(
        (i) => i.code === "E_COHORT_CONTAMINATION",
      ),
    ).toBe(true);
    expect(
      validateTrialRecord(buildTrial(calCohort, u0, "astra-6.3", "bare", { reported_cap_applied: 3 })).issues.some(
        (i) => i.code === "E_SEVERE_FINDING_CAP",
      ),
    ).toBe(true);
    expect(
      validateTrialRecord(
        buildTrial(calCohort, u0, "astra-6.3", "bare", {
          declared_verdict: "investigate",
          blockers: [{ item_id: "b1", file: "src/a.ts", line: 1, rubric_valid: true }],
        }),
      ).issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE"),
    ).toBe(true);
    expect(
      validateEvidenceReuse(tgt, buildEvidence(calCohort, "astra-6.3", "bare", { rubric_sha256: "0".repeat(64) })).reasons.some(
        (r) => r.code === "E_REUSE_RUBRIC_MISMATCH",
      ),
    ).toBe(true);
    expect(
      validateEvidenceReuse({ ...tgt, split: "stage0" }, src).reasons.some(
        (r) => r.code === "E_REUSE_LOOKAHEAD_BIAS",
      ),
    ).toBe(true);
    expect(
      validateEvidenceReuse({ ...tgt, unit_ids: calCohort.units.slice(0, 2).map((u) => u.unit_id) }, src).reasons.some(
        (r) => r.code === "E_REUSE_UNIT_COUNT_MISMATCH",
      ),
    ).toBe(true);
    expect(
      validateEvidenceReuse(
        { ...tgt, route_policy: { ...tgt.route_policy, env_key_name: "GEMINI_API_KEY" } },
        src,
      ).reasons.some((r) => r.code === "E_REUSE_ROUTE_MISMATCH"),
    ).toBe(true);
  });

  test("validateCompilerCohort accepts canonical Record<string, PathLineAnchor | PathLineAnchor[]> path_lines matching scorer.ts and rejects malformed shapes", () => {
    const base = buildCohort("stage0", 1);
    const withPathLines = (pathLines: unknown): CompilerCohortManifest => {
      const units = base.units.map((u) =>
        u.stratum === "serious_defect"
          ? {
              ...u,
              defects: u.defects.map((d) => ({
                ...d,
                paths: ["src/auth/guard.ts", "src/auth/helper.ts"],
                path_lines: pathLines as CohortUnit["defects"][number]["path_lines"],
              })),
            }
          : u,
      );
      return { ...base, units, cohort_sha256: computeCohortSha256(units) };
    };

    const validSingleRange = { "src/auth/guard.ts": { start: 28, end: 34 } };
    const validRangeArray = {
      "src/auth/guard.ts": [{ start: 28, end: 34 }, { start: 80, end: 92 }],
      "src/auth/helper.ts": [{ start: 108, end: 128 }],
    };
    const validMixedAnchors = {
      "./src/auth/guard.ts": 31,
      "src/auth/helper.ts": [10, { start: 40, end: 40 }],
    };
    const validNullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      "src/auth/guard.ts": { start: 30, end: 32 },
    });

    for (const good of [validSingleRange, validRangeArray, validMixedAnchors, validNullProto]) {
      const cohort = withPathLines(good);
      expect(validateCompilerCohort(cohort).ok).toBe(true);
    }

    const anchoredDefect = withPathLines(validRangeArray).units.find((u) => u.stratum === "serious_defect")!.defects[0]!;
    expect(findingMatchesDefect({ file: "src/auth/helper.ts", line: 115 }, anchoredDefect)).toBe(true);
    expect(findingMatchesDefect({ file: "src/auth/helper.ts", line: 300 }, anchoredDefect)).toBe(false);

    const protoOwnProp = JSON.parse('{"__proto__":{"start":1,"end":2}}') as Record<string, unknown>;
    const protoMutated = Object.setPrototypeOf({ "src/auth/guard.ts": { start: 1, end: 2 } }, { start: 1, end: 2 });
    const sparseAnchors: unknown[] = [{ start: 1, end: 2 }];
    sparseAnchors.length = 2;
    const badInputs: unknown[] = [
      [{ file: "src/auth/guard.ts", line: 31 }],
      null,
      "src/auth/guard.ts:31",
      {},
      new Date(),
      { "src/auth/guard.ts": [] },
      { "src/auth/guard.ts": { start: 40, end: 30 } },
      { "src/auth/guard.ts": { start: 0, end: 10 } },
      { "src/auth/guard.ts": { start: -1, end: 10 } },
      { "src/auth/guard.ts": { start: 1, end: 0 } },
      { "src/auth/guard.ts": { start: 1.5, end: 10 } },
      { "src/auth/guard.ts": { start: 10, end: 20, extra: 1 } },
      { "src/auth/guard.ts": 0 },
      { "src/auth/guard.ts": -5 },
      { "src/auth/guard.ts": 2.5 },
      { "../escape.ts": { start: 1, end: 2 } },
      { "src/../escape.ts": { start: 1, end: 2 } },
      { "./../escape.ts": { start: 1, end: 2 } },
      { "/abs/guard.ts": { start: 1, end: 2 } },
      { "src\\guard.ts": { start: 1, end: 2 } },
      { "C:/guard.ts": { start: 1, end: 2 } },
      { "": { start: 1, end: 2 } },
      { ".": { start: 1, end: 2 } },
      { "./": { start: 1, end: 2 } },
      { "src/./guard.ts": { start: 1, end: 2 } },
      { "src//guard.ts": { start: 1, end: 2 } },
      protoOwnProp,
      protoMutated,
      { prototype: { start: 1, end: 2 } },
      { constructor: { start: 1, end: 2 } },
      { " src/auth/guard.ts": { start: 1, end: 2 } },
      { "src/auth/guard.ts ": { start: 1, end: 2 } },
      { "src/auth/\u0000guard.ts": { start: 1, end: 2 } },
      { "src/auth/\nguard.ts": { start: 1, end: 2 } },
      { "src/auth/guard.ts": sparseAnchors },
      { "src/auth/guard.ts": [10, 0] },
      { "src/auth/guard.ts": "31" },
      { "src/auth/guard.ts": Number.NaN },
      { "src/auth/guard.ts": Number.MAX_SAFE_INTEGER + 1 },
      { "src/auth/guard.ts": { start: 1 } },
      { "src/auth/orphan-not-in-paths.ts": { start: 1, end: 2 } },
    ];

    for (const bad of badInputs) {
      const res = validateCompilerCohort(withPathLines(bad));
      expect(res.ok).toBe(false);
      expect(res.issues.some((i) => i.code === "E_COHORT_SCHEMA" && i.message.includes("has invalid path_lines"))).toBe(true);
    }
  });
});
