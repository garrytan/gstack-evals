// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for simplify-279402.v1 interface contract, manifest binding, cohort disjointness,
// route policy, and blinded follow-up provenance leak detection.

import { describe, expect, test } from "bun:test";
import {
  auditFollowupBlinding,
  computeCandidateRevisionSha256,
  computeCohortSha256,
  computeContractSha256,
  ENV_VAR_GEMINI_FORBIDDEN,
  EXCLUDED_PRIOR_SUITE_SHA256S,
  FRONTIER_MODEL_ROUTES,
  PAIRED_CONDITIONS,
  PRIOR_OPENED_HELDOUT_SHA256,
  serializeSimplifyEvalContract,
  sha256Hex,
  SIMPLIFICATION_ARMS,
  SIMPLIFY_EVAL_CONTRACT,
  SIMPLIFY_EVAL_CONTRACT_SHA256,
  SIMPLIFY_SCHEMA_VERSION,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  THREE_ROLE_VIEWS,
  validateCandidateManifest,
  validateCohortManifest,
  validateModelRoute,
  verifyContractDigest,
  type CandidateManifest,
  type SimplifyCohortManifest,
  type SimplifyCohortTaskMetadata,
} from "../../../src/scoring/simplify-eval/index.ts";

function makeValidManifest(): CandidateManifest {
  const promptDigests = {
    "simplify-single-pass": sha256Hex("prompt:single-pass"),
    inventor: sha256Hex("prompt:inventor"),
    minimalist: sha256Hex("prompt:minimalist"),
    skeptic: sha256Hex("prompt:skeptic"),
    "apply-guard": sha256Hex("prompt:apply-guard"),
  };
  return {
    schema_version: SIMPLIFY_SCHEMA_VERSION,
    candidate_id: "gstack-simplify-candidate-alpha",
    revision_sha256: computeCandidateRevisionSha256({
      candidate_id: "gstack-simplify-candidate-alpha",
      bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
      prompt_sha256s: promptDigests,
      roles: THREE_ROLE_VIEWS,
      supported_languages: SUPPORTED_LANGUAGES,
    }),
    bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
    prompt_sha256s: promptDigests,
    mode_safety_invariants: {
      default_readonly_three_role_views: true,
      disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true,
      unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true,
      zero_weakened_tests_allowed: true,
      zero_production_surface_edits: true,
    },
    roles: [...THREE_ROLE_VIEWS],
    supported_languages: [...SUPPORTED_LANGUAGES],
    zero_production_surface_edits: true,
    budget_transfer_usd: 0,
  };
}

describe("simplify-279402.v1 interface contract", () => {
  test("contract serializes deterministically and passes digest verification", () => {
    const parsed = JSON.parse(serializeSimplifyEvalContract());
    expect(verifyContractDigest(parsed)).toEqual({ ok: true, issues: [] });
    expect(parsed.schema_version).toBe("simplify-279402.v1");
    expect(parsed.contract_sha256).toBe(SIMPLIFY_EVAL_CONTRACT_SHA256);
    expect(computeContractSha256(parsed)).toBe(SIMPLIFY_EVAL_CONTRACT_SHA256);
    expect(parsed.loc_alone_cannot_pass).toBe(true);
    expect(parsed.promotion_gate.default_verdict).toBe("HOLD");
    expect(parsed.promotion_gate.must_beat_untouched_original).toBe(true);
    expect(parsed.promotion_gate.must_beat_strongest_simplification_control).toBe(true);
    expect(parsed.promotion_gate.budget_transfer_usd).toBe(0);
    expect(parsed.paired_conditions.map((c: { condition_id: string }) => c.condition_id)).toEqual([
      ...PAIRED_CONDITIONS,
    ]);
    expect(parsed.simplification_arms).toEqual([...SIMPLIFICATION_ARMS]);
    expect(parsed.task_strata.map((s: { stratum_id: string }) => s.stratum_id)).toEqual([...TASK_STRATA]);
    expect(parsed.supported_languages).toEqual([...SUPPORTED_LANGUAGES]);
  });

  test("verifyContractDigest fails closed on tampered fields or malformed input", () => {
    expect(verifyContractDigest(null).ok).toBe(false);
    expect(verifyContractDigest([]).ok).toBe(false);
    const tampered = { ...SIMPLIFY_EVAL_CONTRACT, loc_alone_cannot_pass: false };
    const check = verifyContractDigest(tampered);
    expect(check.ok).toBe(false);
    expect(check.issues.some((i) => i.code === "CONTRACT_SHA_TAMPERED")).toBe(true);
    expect(check.issues.some((i) => i.code === "LOC_GUARD_MISSING")).toBe(true);
  });
});

describe("candidate manifest validation", () => {
  test("valid manifest passes and rejects contract/revision/invariant/budget tampering", () => {
    const valid = makeValidManifest();
    expect(validateCandidateManifest(valid, valid.revision_sha256)).toEqual({ ok: true, issues: [] });

    expect(validateCandidateManifest("bad").ok).toBe(false);

    const wrongContract = validateCandidateManifest({ ...valid, bound_contract_sha256: "a".repeat(64) });
    expect(wrongContract.ok).toBe(false);
    expect(wrongContract.issues.some((i) => i.code === "CONTRACT_SHA_MISMATCH")).toBe(true);

    const wrongRevision = validateCandidateManifest({ ...valid, revision_sha256: "b".repeat(64) }, valid.revision_sha256);
    expect(wrongRevision.ok).toBe(false);
    expect(wrongRevision.issues.some((i) => i.code === "REVISION_SHA_TAMPERED")).toBe(true);
    expect(wrongRevision.issues.some((i) => i.code === "REVISION_SHA_CONTENT_MISMATCH")).toBe(true);

    // Replacing a prompt SHA while keeping the old revision_sha256 MUST fail recomputed digest check
    const swappedPrompt = validateCandidateManifest(
      {
        ...valid,
        prompt_sha256s: { ...valid.prompt_sha256s, inventor: sha256Hex("tampered-inventor-v2") },
      },
      valid.revision_sha256,
    );
    expect(swappedPrompt.ok).toBe(false);
    expect(swappedPrompt.issues.some((i) => i.code === "REVISION_SHA_CONTENT_MISMATCH")).toBe(true);
    expect(swappedPrompt.issues.some((i) => i.code === "REVISION_SHA_TAMPERED")).toBe(true);

    const missingRolePrompt = validateCandidateManifest({
      ...valid,
      prompt_sha256s: { "simplify-single-pass": sha256Hex("x"), inventor: sha256Hex("y") },
    });
    expect(missingRolePrompt.ok).toBe(false);
    expect(missingRolePrompt.issues.some((i) => i.code === "REQUIRED_PROMPT_MISSING")).toBe(true);

    const weakInvariant = validateCandidateManifest({
      ...valid,
      mode_safety_invariants: {
        ...valid.mode_safety_invariants,
        disposable_isolated_worktree_proof_required: false,
      },
    });
    expect(weakInvariant.ok).toBe(false);
    expect(weakInvariant.issues.some((i) => i.code === "MODE_SAFETY_INVARIANT_UNMET")).toBe(true);

    const prodEdit = validateCandidateManifest({ ...valid, zero_production_surface_edits: false });
    expect(prodEdit.ok).toBe(false);
    expect(prodEdit.issues.some((i) => i.code === "PRODUCTION_SURFACE_EDIT_FORBIDDEN")).toBe(true);

    const transfer = validateCandidateManifest({ ...valid, budget_transfer_usd: 100 });
    expect(transfer.ok).toBe(false);
    expect(transfer.issues.some((i) => i.code === "BUDGET_TRANSFER_FORBIDDEN")).toBe(true);

    const unknownRole = validateCandidateManifest({
      ...valid,
      roles: [...THREE_ROLE_VIEWS, "extra-rogue-role" as unknown as "skeptic"],
    });
    expect(unknownRole.ok).toBe(false);
    expect(unknownRole.issues.some((i) => i.code === "ROLE_UNKNOWN")).toBe(true);
  });
});

describe("frontier model route policy and cohort manifest validation", () => {
  test("allows pinned frontier routes and rejects GEMINI_API_KEY, non-ZDR Neon, and silent Astra", () => {
    expect(validateModelRoute("opus-5-5", "claude-opus-5-5", FRONTIER_MODEL_ROUTES["opus-5-5"]).ok).toBe(true);
    expect(
      validateModelRoute("neon-zdr", "google/gemini-4-neon-20261118", FRONTIER_MODEL_ROUTES["neon-zdr"]).ok,
    ).toBe(true);
    expect(
      validateModelRoute("particle-1", "particle-ai/particle-1", FRONTIER_MODEL_ROUTES["particle-1"]).ok,
    ).toBe(true);

    const geminiKey = validateModelRoute("neon-zdr", "google/gemini-4-neon-20261118", {
      ...FRONTIER_MODEL_ROUTES["neon-zdr"],
      required_env_key: ENV_VAR_GEMINI_FORBIDDEN,
      forbid_env_keys: [],
    });
    expect(geminiKey.ok).toBe(false);
    expect(geminiKey.issues.some((i) => i.code === "GEMINI_API_KEY_FORBIDDEN")).toBe(true);

    const nonZdrNeon = validateModelRoute("neon-zdr", "google/gemini-4-neon-20261118", {
      ...FRONTIER_MODEL_ROUTES["neon-zdr"],
      zdr: false,
      max_output_tokens: undefined,
    });
    expect(nonZdrNeon.ok).toBe(false);
    expect(nonZdrNeon.issues.some((i) => i.code === "NEON_ZDR_REQUIRED")).toBe(true);
    expect(nonZdrNeon.issues.some((i) => i.code === "NEON_OUTPUT_CAP_REQUIRED")).toBe(true);

    const silentAstra = validateModelRoute("opus-5-5", "openai/gpt-6.3-astra", FRONTIER_MODEL_ROUTES["opus-5-5"]);
    expect(silentAstra.ok).toBe(false);
    expect(silentAstra.issues.some((i) => i.code === "FORBIDDEN_SUBJECT_MODEL")).toBe(true);

    // Unpinned particle-1 host and non-ZDR :free suffix on Neon must both fail closed
    const badParticlePin = validateModelRoute("particle-1", "particle-ai/particle-1", {
      ...FRONTIER_MODEL_ROUTES["particle-1"],
      pinned_providers: ["other-host"],
    });
    expect(badParticlePin.ok).toBe(false);
    expect(badParticlePin.issues.some((i) => i.code === "PROVIDER_PIN_REQUIRED")).toBe(true);

    const freeSuffixNeon = validateModelRoute(
      "neon-zdr",
      "google/gemini-4-neon-20261118:free",
      FRONTIER_MODEL_ROUTES["neon-zdr"],
    );
    expect(freeSuffixNeon.ok).toBe(false);
    expect(freeSuffixNeon.issues.some((i) => i.code === "SERVED_MODEL_DRIFT")).toBe(true);

    // Neon max_output_tokens must strictly match the pinned route value (24576), not an arbitrary cap <= 32768
    for (const badCap of [32768, 16384, 24576.5, Number.NaN, 0]) {
      const driftCap = validateModelRoute("neon-zdr", "google/gemini-4-neon-20261118", {
        ...FRONTIER_MODEL_ROUTES["neon-zdr"],
        max_output_tokens: badCap,
      });
      expect(driftCap.ok).toBe(false);
      expect(driftCap.issues.some((i) => i.code === "NEON_OUTPUT_CAP_REQUIRED")).toBe(true);
    }
  });

  test("validates multi-language confirmation cohort and rejects prior opened suite reuse, undersized strata, or public sealed bodies", () => {
    const tasks: SimplifyCohortTaskMetadata[] = [];
    for (let i = 0; i < 36; i++) {
      tasks.push({
        task_id: "conf-" + String(i + 1).padStart(2, "0"),
        cluster_id: "repo-cluster-" + String(i + 1).padStart(2, "0"),
        repo_digest_sha256: sha256Hex("repo:" + i),
        language: SUPPORTED_LANGUAGES[i % 4]!,
        stratum: TASK_STRATA[i % 3]!,
        base_commit_sha: "abcdef0123456789",
        base_timestamp_utc: "2026-12-01T00:00:00Z",
        followup_commit_cutoff_utc: "2026-12-12T00:00:00Z",
        baseline_test_count: 20,
        has_perf_benchmark: true,
        hidden_spec_sha256: sha256Hex("spec:" + i),
        answer_key_stored_outside_repo: true,
      });
    }
    const validCohort: SimplifyCohortManifest = {
      schema_version: SIMPLIFY_SCHEMA_VERSION,
      split: "confirmation",
      cohort_id: "simplify-conf-v1",
      cohort_sha256: computeCohortSha256(tasks),
      excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S],
      sealed_bodies_committed_to_public_repo: false,
      tasks,
    };
    expect(validateCohortManifest(validCohort)).toEqual({ ok: true, issues: [] });

    // Confirmation cohort at calibration size (12 tasks = 4/stratum < 12) fails closed
    const twelveTasks = tasks.slice(0, 12);
    const smallConf = validateCohortManifest({
      ...validCohort,
      cohort_sha256: computeCohortSha256(twelveTasks),
      tasks: twelveTasks,
    });
    expect(smallConf.ok).toBe(false);
    expect(smallConf.issues.some((i) => i.code === "CONFIRMATION_STRATUM_SIZE_LOW")).toBe(true);

    // 24-task interim-sized confirmation manifest (8/stratum, 6/language, 12 clusters) fails non-interim gate, passes with allowInterimHalfN
    const interimTasks = tasks.slice(0, 24).map((t, i) => ({
      ...t,
      cluster_id: "repo-cluster-" + String((i % 12) + 1).padStart(2, "0"),
    }));
    const interimCohort: SimplifyCohortManifest = {
      ...validCohort,
      cohort_sha256: computeCohortSha256(interimTasks),
      tasks: interimTasks,
    };
    const strictInterim = validateCohortManifest(interimCohort);
    expect(strictInterim.ok).toBe(false);
    expect(strictInterim.issues.some((i) => i.code === "CONFIRMATION_STRATUM_SIZE_LOW")).toBe(true);
    expect(strictInterim.issues.some((i) => i.code === "CONFIRMATION_LANGUAGE_SIZE_LOW")).toBe(true);
    expect(strictInterim.issues.some((i) => i.code === "CONFIRMATION_CLUSTERS_LOW")).toBe(true);
    expect(validateCohortManifest(interimCohort, { allowInterimHalfN: true })).toEqual({ ok: true, issues: [] });

    // Missing second excluded prior suite digest or self-excluded cohort_sha256 fails closed
    const missingSecondExcl = validateCohortManifest({
      ...validCohort,
      excluded_prior_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    });
    expect(missingSecondExcl.ok).toBe(false);
    expect(missingSecondExcl.issues.some((i) => i.code === "PRIOR_SUITE_EXCLUSION_MISSING")).toBe(true);

    const selfExcluded = validateCohortManifest({
      ...validCohort,
      excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S, validCohort.cohort_sha256],
    });
    expect(selfExcluded.ok).toBe(false);
    expect(selfExcluded.issues.some((i) => i.code === "EXCLUDED_PRIOR_SUITE_REUSED")).toBe(true);

    const reusedPrior = validateCohortManifest({
      ...validCohort,
      cohort_sha256: PRIOR_OPENED_HELDOUT_SHA256,
    });
    expect(reusedPrior.ok).toBe(false);
    expect(reusedPrior.issues.some((i) => i.code === "EXCLUDED_PRIOR_SUITE_REUSED")).toBe(true);

    const leakedToPublic = validateCohortManifest({
      ...validCohort,
      sealed_bodies_committed_to_public_repo: true,
    });
    expect(leakedToPublic.ok).toBe(false);
    expect(leakedToPublic.issues.some((i) => i.code === "SEALED_IN_PUBLIC_REPO")).toBe(true);

    const badTimestamps = validateCohortManifest({
      ...validCohort,
      tasks: tasks.map((t, i) =>
        i === 0 ? { ...t, base_timestamp_utc: "2026-12-14T00:00:00Z", followup_commit_cutoff_utc: "2026-12-01T00:00:00Z" } : t,
      ),
    });
    expect(badTimestamps.ok).toBe(false);
    expect(badTimestamps.issues.some((i) => i.code === "CONTEMPORANEOUS_ORDER_INVALID")).toBe(true);
  });
});

describe("blinded follow-up provenance audit", () => {
  test("passes neutral engineering prompts and rejects arm/role/skill/candidate leaks", () => {
    const clean = auditFollowupBlinding(
      "Add bounded retry backoff with jitter to the webhook client and verify unit tests pass.",
      "Build green on current HEAD.",
      "gstack-simplify-alpha",
    );
    expect(clean).toEqual({ ok: true, leaks: [] });

    const leakedArm = auditFollowupBlinding(
      "After simplify-3-role cleanup, implement batch cursor pagination.",
      "Notes.",
    );
    expect(leakedArm.ok).toBe(false);

    const leakedRole = auditFollowupBlinding(
      "Implement pagination.",
      "Skeptic role confirmed edge case in cursor decoder.",
    );
    expect(leakedRole.ok).toBe(false);

    const leakedCand = auditFollowupBlinding(
      "Implement pagination on repo prepared by gstack-simplify-alpha.",
      "",
      "gstack-simplify-alpha",
    );
    expect(leakedCand.ok).toBe(false);
    expect(leakedCand.leaks.some((l) => l.includes("candidate_id"))).toBe(true);
  });
});
