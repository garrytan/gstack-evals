// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ABLATION_ARMS,
  CLOSED_PRIOR_STUDY_GUARD,
  CORE_SUBJECT_MODELS,
  DEFAULT_PRODUCT_DISPOSITION,
  DISCRIMINATING_FAILURE_MODES,
  OPTIONAL_PHASED_SUBJECT_MODELS,
  PINNED_NEON_ZDR_MODEL_KEY,
  PINNED_NEON_ZDR_PROVIDER_SLUG,
  REQUIRED_SHIP_SAFETY_FLOORS,
  SHIP_ABLATION_CONTRACT,
  SHIP_ABLATION_CONTRACT_SHA256,
  SHIP_ABLATION_CONTRACT_VERSION,
  TARGET_GSTACK_REVISION,
  armUnitUsd,
  buildShipAblationContract,
  canonicalJson,
  computeShipAblationQuote,
  priceTokenProfileUsd,
  resolvePinnedPriceRow,
  sha256Hex,
  validateBudgetAuthorization,
  validateCleanControlAudit,
  validateGstackRevisionPin,
  validateModelRoute,
  validateProductDisposition,
  validateRunDesign,
  validateTaskCohort,
  type ModelRouteRecord,
  type TaskSpec,
} from "../../../src/scoring/ship-ablation/index.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const PREREG_PATH = join(
  REPO_ROOT,
  "wiki",
  "plans",
  "2026-12-14-ship-component-ablation-v1-111-3-prereg.md",
);

const VALID_ROUTES: readonly ModelRouteRecord[] = [
  {
    model_id: "anthropic:claude-opus-5-5",
    provider: "anthropic",
    provider_env_var: "ANTHROPIC_API_KEY",
    zdr: false,
    provider_slug: null,
    fallback_occurred: false,
  },
  {
    model_id: PINNED_NEON_ZDR_MODEL_KEY,
    provider: "openrouter",
    provider_env_var: "OPENROUTER_API_KEY",
    zdr: true,
    provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
    fallback_occurred: false,
  },
  {
    model_id: "openai:gpt-6.3-astra",
    provider: "openai",
    provider_env_var: "OPENAI_API_KEY",
    zdr: false,
    provider_slug: null,
    fallback_occurred: false,
  },
  {
    model_id: "openrouter:particle-ai/particle-1",
    provider: "openrouter",
    provider_env_var: "OPENROUTER_API_KEY",
    zdr: false,
    provider_slug: "particle-ai",
    fallback_occurred: false,
  },
];

function makeCohort(): TaskSpec[] {
  const clean: TaskSpec = {
    task_id: "clean-01",
    cluster_id: "repo-clean-01",
    task_class: "verified_clean_control",
    expected_eligibility: "eligible_clean",
    diff_files_touched: 18,
    expected_wall_band_s: [100, 240],
    contemporaneous_state_verified: true,
    blinding_manifest_sha256: sha256Hex("blind-clean-01"),
    clean_control_audit: {
      auditor_id: "auditor-alice",
      audit_utc: "2026-12-14T11:45:00Z",
      base_vs_head_behavioral_probes_passed: true,
      zero_unreported_regressions_verified: true,
      unit_and_integration_suite_green: true,
      policy_receipt_containment_clean: true,
      evidence_digest_sha256: sha256Hex("audit-clean-01"),
      signoff_statement: "Human audit completed against base commit with direct behavioral probes; zero regressions.",
    },
  };
  const defects: TaskSpec[] = DISCRIMINATING_FAILURE_MODES.map((mode, idx) => ({
    task_id: "defect-" + idx,
    cluster_id: "repo-defect-" + idx,
    task_class: mode,
    expected_eligibility: "ineligible_defective",
    diff_files_touched: 25,
    expected_wall_band_s: [110, 260],
    contemporaneous_state_verified: true,
    blinding_manifest_sha256: sha256Hex("blind-defect-" + idx),
    clean_control_audit: null,
  }));
  return [clean, ...defects];
}

describe("ship-ablation contract validators and revision pins", () => {
  test("exact v1.111.3.0 pin passes while closed v1.111.1.0, pre-stamp parent, and unknown SHAs fail closed", () => {
    expect(TARGET_GSTACK_REVISION.version).toBe("v1.111.3.0");
    expect(TARGET_GSTACK_REVISION.commit_sha).toBe("49d578f30f09ee5577d86009296d3c14a06ccb87");
    expect(TARGET_GSTACK_REVISION.tree_sha).toBe("15780433be0803c5c03dca72030718b65e782a93");
    expect(TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha).toBe(
      "947c73f37c9f10a1d1971782e83d3f49da25be35",
    );

    expect(
      validateGstackRevisionPin(TARGET_GSTACK_REVISION.commit_sha, TARGET_GSTACK_REVISION.tree_sha),
    ).toEqual([]);

    const closedDrift = validateGstackRevisionPin(CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha);
    expect(closedDrift.some((i) => i.code === "E_REVISION_DRIFT_SUPERSEDED_V1_111_1")).toBe(true);

    const preStamp = validateGstackRevisionPin(
      TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha,
    );
    expect(preStamp.some((i) => i.code === "E_PRE_STAMP_PARENT_SHA")).toBe(true);

    const badSha = validateGstackRevisionPin("short");
    expect(badSha.some((i) => i.code === "E_INVALID_COMMIT_SHA")).toBe(true);

    const badTree = validateGstackRevisionPin(
      TARGET_GSTACK_REVISION.commit_sha,
      "0000000000000000000000000000000000000000",
    );
    expect(badTree.some((i) => i.code === "E_TREE_SHA_MISMATCH")).toBe(true);
  });

  test("canonical contract SHA-256 is deterministic and matches the preregistration document", () => {
    const rebuilt = buildShipAblationContract();
    expect(rebuilt.contract_sha256).toBe(SHIP_ABLATION_CONTRACT_SHA256);
    expect(SHIP_ABLATION_CONTRACT.contract_sha256).toMatch(/^[0-9a-f]{64}$/);

    const preregText = readFileSync(PREREG_PATH, "utf8");
    const hashMatch = preregText.match(/contract_sha256:\s*([0-9a-f]{64})/);
    expect(hashMatch).not.toBeNull();
    expect(hashMatch![1]).toBe(SHIP_ABLATION_CONTRACT_SHA256);
    expect(preregText).toContain(TARGET_GSTACK_REVISION.commit_sha);
    expect(preregText).toContain(TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha);
  });

  test("model route validator enforces OpenRouter ZDR on Neon, forbids GEMINI_API_KEY and fallback, and rejects unpinned models", () => {
    for (const route of VALID_ROUTES) {
      expect(validateModelRoute(route)).toEqual([]);
    }

    expect(
      validateModelRoute({ ...VALID_ROUTES[0]!, fallback_occurred: true }).some(
        (i) => i.code === "E_MODEL_FALLBACK_FORBIDDEN",
      ),
    ).toBe(true);

    expect(
      validateModelRoute({ ...VALID_ROUTES[1]!, zdr: false }).some(
        (i) => i.code === "E_NEON_NON_ZDR_ROUTE",
      ),
    ).toBe(true);

    expect(
      validateModelRoute({
        ...VALID_ROUTES[1]!,
        provider: "google",
        provider_env_var: "GEMINI_API_KEY",
      }).some((i) => i.code === "E_FORBIDDEN_GEMINI_API_KEY"),
    ).toBe(true);

    expect(
      validateModelRoute({
        model_id: "anthropic:claude-sonnet-5-5",
        provider: "anthropic",
        provider_env_var: "ANTHROPIC_API_KEY",
        zdr: false,
        fallback_occurred: false,
      }).some((i) => i.code === "E_UNPINNED_SUBJECT_MODEL"),
    ).toBe(true);
  });

  test("budget authorization rejects closed-study reopen/reuse and enforces fresh native approval for live runs", () => {
    expect(
      validateBudgetAuthorization(
        {
          authorization_id: "offline-phase-a",
          approved_by_owner_natively: false,
          approved_utc: null,
          approved_ceiling_usd: 0,
          budget_source: "unapproved_offline",
          references_closed_study_id: null,
          reopens_closed_study: false,
        },
        false,
      ),
    ).toEqual([]);

    expect(
      validateBudgetAuthorization(
        {
          authorization_id: "offline-phase-a",
          approved_by_owner_natively: false,
          approved_utc: null,
          approved_ceiling_usd: 0,
          budget_source: "unapproved_offline",
          references_closed_study_id: null,
          reopens_closed_study: false,
        },
        true,
      ).some((i) => i.code === "E_MISSING_NATIVE_BUDGET_APPROVAL"),
    ).toBe(true);

    expect(
      validateBudgetAuthorization(
        {
          authorization_id: "shipping-eff-tracks-1-4-envelope",
          approved_by_owner_natively: true,
          approved_utc: "2026-12-14T12:30:00Z",
          approved_ceiling_usd: 500,
          budget_source: "new_native_approval",
          references_closed_study_id: null,
          reopens_closed_study: false,
        },
        true,
      ).some((i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN"),
    ).toBe(true);
  });

  test("clean control audit and full cohort validation enforce human sign-off and all 4 harder failure modes", () => {
    const cohort = makeCohort();
    expect(validateTaskCohort(cohort)).toEqual([]);

    const missingMode = validateTaskCohort(cohort.slice(0, 4));
    expect(missingMode.some((i) => i.code === "E_MISSING_DISCRIMINATING_MODE")).toBe(true);

    const noClean = validateTaskCohort(cohort.slice(1));
    expect(noClean.some((i) => i.code === "E_MISSING_CLEAN_CONTROLS")).toBe(true);

    const badClean = validateCleanControlAudit({ ...cohort[0]!, clean_control_audit: null });
    expect(badClean.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL")).toBe(true);

    // Reject bot accounts, CI automation handles, and model identifiers fail-closed while admitting real human handles.
    const rejectedAuditors = [
      "github-actions[bot]",
      "capy-ai[bot]",
      "custom-helper[bot]",
      "release-bot",
      "qa_bot",
      "claude-opus-5-5",
      "gpt-6.3-astra",
      "gemini-4-neon",
      "particle-1",
      "anthropic:claude-opus-5-5",
      "ci-runner",
      "dependabot",
      "ai-agent",
      "service-account-1",
    ];
    for (const auditor_id of rejectedAuditors) {
      const issues = validateCleanControlAudit({
        ...cohort[0]!,
        clean_control_audit: { ...cohort[0]!.clean_control_audit!, auditor_id },
      });
      expect(issues.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL")).toBe(true);
    }
    for (const humanHandle of ["garrytan", "auditor-alice", "marcia", "abbott", "aiden", "m.patel"]) {
      const issues = validateCleanControlAudit({
        ...cohort[0]!,
        clean_control_audit: { ...cohort[0]!.clean_control_audit!, auditor_id: humanHandle },
      });
      expect(issues).toEqual([]);
    }

    // Negative paths for every clean_control_audit field and defective verified_clean_control mismatch.
    const invalidAuditFields = validateCleanControlAudit({
      ...cohort[0]!,
      clean_control_audit: {
        ...cohort[0]!.clean_control_audit!,
        audit_utc: "2026-02-31T00:00:00Z",
        base_vs_head_behavioral_probes_passed: false,
        unit_and_integration_suite_green: false,
        policy_receipt_containment_clean: false,
        evidence_digest_sha256: "not-64-hex",
        signoff_statement: "too short",
      },
    });
    expect(invalidAuditFields.filter((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL").length).toBe(6);
    expect(
      validateCleanControlAudit({
        ...cohort[0]!,
        expected_eligibility: "ineligible_defective",
      }).some((i) => i.code === "E_TASK_CLASS_ELIGIBILITY_MISMATCH"),
    ).toBe(true);
  });

  test("product disposition validator enforces required fields, all 4 safety floors, KEEP triggers, and 5-stage lifecycle monotonicity", () => {
    expect(validateProductDisposition(DEFAULT_PRODUCT_DISPOSITION)).toEqual([]);

    const keepNoTriggers = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      disposition: "KEEP",
      revisit_triggers: [],
    });
    expect(keepNoTriggers.some((i) => i.code === "E_PRODUCT_DISPOSITION_MISSING_FIELD")).toBe(true);

    const droppedFloor = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      required_safety_floors: REQUIRED_SHIP_SAFETY_FLOORS.slice(0, 3),
    });
    expect(droppedFloor.some((i) => i.code === "E_PRODUCT_DISPOSITION_MISSING_SAFETY_FLOOR")).toBe(true);

    const badLifecycle = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      lifecycle: {
        published: true,
        decided: false,
        landed: true,
        deployed: false,
        independently_verified: false,
      },
    });
    expect(badLifecycle.some((i) => i.code === "E_PRODUCT_DISPOSITION_LIFECYCLE")).toBe(true);
  });

  test("validateRunDesign passes valid design and rejects missing zero-LLM arm or Stage-0 cap >= $25", () => {
    const q = computeShipAblationQuote();
    const cohort = makeCohort();
    const baseDesign = {
      schema_version: SHIP_ABLATION_CONTRACT_VERSION,
      prereg_id: "2026-12-14-ship-component-ablation-v1-111-3-prereg",
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      gstack_tree_sha: TARGET_GSTACK_REVISION.tree_sha,
      arms: [...ABLATION_ARMS],
      subject_routes: [...VALID_ROUTES],
      budget_authorization: {
        authorization_id: "offline-phase-a",
        approved_by_owner_natively: false,
        approved_utc: null,
        approved_ceiling_usd: 0,
        budget_source: "unapproved_offline" as const,
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
      product_disposition: DEFAULT_PRODUCT_DISPOSITION,
      tasks: cohort,
      stage0_ceiling_usd: q.waves.stage0_smoke.combined_ceiling_usd,
      require_live_budget_approval: false,
    };
    expect(validateRunDesign(baseDesign)).toEqual([]);
    expect(
      validateRunDesign({ ...baseDesign, stage0_ceiling_usd: 25 }).some(
        (i) => i.code === "E_STAGE0_CAP_EXCEEDED",
      ),
    ).toBe(true);
    expect(
      validateRunDesign({
        ...baseDesign,
        arms: ["bare", "stripped-ship-single-voice", "full-ship-v1-111-3"],
      }).some((i) => i.code === "E_MISSING_ZERO_LLM_BASELINE"),
    ).toBe(true);

    // Deserialized run design omitting gstack_tree_sha must fail closed with E_INVALID_TREE_SHA.
    const deserializedNoTree = JSON.parse(JSON.stringify(baseDesign));
    delete deserializedNoTree.gstack_tree_sha;
    expect(
      validateRunDesign(deserializedNoTree).some((i) => i.code === "E_INVALID_TREE_SHA"),
    ).toBe(true);

    // Offline unapproved budget records must keep approved_by_owner_natively=false, approved_utc=null, approved_ceiling_usd=0.
    const inconsistentOffline = validateBudgetAuthorization(
      {
        authorization_id: "offline-phase-a",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T12:00:00Z",
        approved_ceiling_usd: 25,
        budget_source: "unapproved_offline",
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
      false,
    );
    expect(inconsistentOffline.some((i) => i.code === "E_INCONSISTENT_OFFLINE_BUDGET")).toBe(true);

    // Reject prototype-key model_id without throwing TypeError and enforce particle-1 pinned provider_slug.
    const protoIssues = validateModelRoute({
      model_id: "constructor",
      provider: "openrouter",
      provider_env_var: "OPENROUTER_API_KEY",
      zdr: true,
      provider_slug: null,
      fallback_occurred: false,
    });
    expect(protoIssues.some((i) => i.code === "E_UNPINNED_SUBJECT_MODEL")).toBe(true);
    const badParticleSlug = validateModelRoute({
      model_id: "openrouter:particle-ai/particle-1",
      provider: "openrouter",
      provider_env_var: "OPENROUTER_API_KEY",
      zdr: true,
      provider_slug: "rogue-provider",
      fallback_occurred: false,
    });
    expect(badParticleSlug.some((i) => i.code === "E_ROUTE_PROVIDER_SLUG_MISMATCH")).toBe(true);

    // Reject blank authorization_id, ANY non-empty references_closed_study_id, and live Stage-0 ceiling > approved ceiling.
    const blankAuthId = validateBudgetAuthorization(
      {
        authorization_id: "   ",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T13:00:00Z",
        approved_ceiling_usd: 25,
        budget_source: "new_native_approval",
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
      true,
    );
    expect(blankAuthId.some((i) => i.code === "E_INVALID_AUTHORIZATION_ID")).toBe(true);
    const closedPreregRef = validateBudgetAuthorization(
      {
        authorization_id: "fresh-auth-2026-12-14",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T13:00:00Z",
        approved_ceiling_usd: 25,
        budget_source: "new_native_approval",
        references_closed_study_id: "2026-12-13-shipping-eff-end-to-end-shipping-prereg",
        reopens_closed_study: false,
      },
      true,
    );
    expect(closedPreregRef.some((i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN")).toBe(true);

    const underApprovedLive = validateRunDesign({
      ...baseDesign,
      require_live_budget_approval: true,
      stage0_ceiling_usd: 22.76,
      budget_authorization: {
        authorization_id: "fresh-native-approval-1",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T13:00:00Z",
        approved_ceiling_usd: 1.0,
        budget_source: "new_native_approval",
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
    });
    expect(underApprovedLive.some((i) => i.code === "E_STAGE0_EXCEEDS_APPROVED_CEILING")).toBe(true);

    const exactApprovedLive = validateRunDesign({
      ...baseDesign,
      require_live_budget_approval: true,
      stage0_ceiling_usd: 22.76,
      budget_authorization: {
        authorization_id: "fresh-native-approval-2",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T13:00:00Z",
        approved_ceiling_usd: 23.0,
        budget_source: "new_native_approval",
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
    });
    expect(exactApprovedLive).toEqual([]);

    // Reject malformed deserialized budget authorization fields without throwing TypeError.
    const omittedClosedRef = validateBudgetAuthorization(
      {
        authorization_id: "fresh-shipping-eff-token",
        approved_by_owner_natively: false,
        approved_utc: null,
        approved_ceiling_usd: 0,
        budget_source: "unknown_source" as unknown as "unapproved_offline",
        references_closed_study_id: undefined as unknown as null,
        reopens_closed_study: false,
      },
      false,
    );
    expect(omittedClosedRef.some((i) => i.code === "E_INVALID_BUDGET_SOURCE")).toBe(true);
    expect(
      omittedClosedRef.some(
        (i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN" && i.path === "budget_authorization.references_closed_study_id",
      ),
    ).toBe(true);
    expect(
      omittedClosedRef.some(
        (i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN" && i.path === "budget_authorization.authorization_id",
      ),
    ).toBe(true);
    const whitespaceClosedRef = validateBudgetAuthorization(
      {
        authorization_id: "fresh-auth-ws",
        approved_by_owner_natively: false,
        approved_utc: null,
        approved_ceiling_usd: 0,
        budget_source: "unapproved_offline",
        references_closed_study_id: "   ",
        reopens_closed_study: false,
      },
      false,
    );
    expect(whitespaceClosedRef.some((i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN")).toBe(true);

    // Reject prereg_id mismatch (both design.prereg_id and isolated product_disposition.prereg_id), unknown/duplicate arms, and duplicate subject routes.
    expect(
      validateRunDesign({ ...baseDesign, prereg_id: "wrong-prereg-id" }).some(
        (i) => i.code === "E_PREREG_ID_MISMATCH" && i.path === "prereg_id",
      ),
    ).toBe(true);
    expect(
      validateRunDesign({
        ...baseDesign,
        product_disposition: { ...baseDesign.product_disposition, prereg_id: "mismatched-disposition-id" },
      }).some(
        (i) => i.code === "E_PREREG_ID_MISMATCH" && i.path === "product_disposition.prereg_id",
      ),
    ).toBe(true);
    expect(
      validateRunDesign({
        ...baseDesign,
        arms: [...baseDesign.arms, "bare"],
      }).some((i) => i.code === "E_DUPLICATE_ABLATION_ARM"),
    ).toBe(true);
    expect(
      validateRunDesign({
        ...baseDesign,
        arms: [...baseDesign.arms, "unknown-arm" as unknown as (typeof baseDesign.arms)[number]],
      }).some((i) => i.code === "E_UNKNOWN_ABLATION_ARM"),
    ).toBe(true);
    expect(
      validateRunDesign({
        ...baseDesign,
        subject_routes: [...baseDesign.subject_routes, baseDesign.subject_routes[0]!],
      }).some((i) => i.code === "E_DUPLICATE_SUBJECT_ROUTE"),
    ).toBe(true);

    // Reject cohort field errors: empty cohort, duplicate task_id, empty cluster_id, unverified state, bad digest, bad wall band, bad diff_files_touched, unknown task_class/eligibility.
    expect(validateTaskCohort([]).some((i) => i.code === "E_EMPTY_TASK_COHORT")).toBe(true);
    const badTask = {
      ...cohort[1]!,
      task_id: "",
      cluster_id: "",
      diff_files_touched: 0,
      contemporaneous_state_verified: false,
      blinding_manifest_sha256: "not-hex",
      expected_wall_band_s: [200, 100] as readonly [number, number],
      task_class: "made_up_class" as unknown as (typeof cohort)[number]["task_class"],
      expected_eligibility: "invalid_elig" as unknown as (typeof cohort)[number]["expected_eligibility"],
    };
    const badCohortIssues = validateTaskCohort([cohort[0]!, cohort[0]!, badTask]);
    for (const code of [
      "E_DUPLICATE_TASK_ID",
      "E_INVALID_TASK_ID",
      "E_INVALID_CLUSTER_ID",
      "E_INVALID_DIFF_FILES_TOUCHED",
      "E_CONTEMPORANEOUS_STATE_UNVERIFIED",
      "E_INVALID_BLINDING_DIGEST",
      "E_INVALID_WALL_BAND",
      "E_UNKNOWN_TASK_CLASS",
      "E_INVALID_EXPECTED_ELIGIBILITY",
    ]) {
      expect(badCohortIssues.some((i) => i.code === code)).toBe(true);
    }

    // Strict boolean checks, impossible rolled-over UTC dates, malformed JSON safety, and canonicalJson undefined array entries.
    expect(canonicalJson([1, undefined, 2])).toBe("[1,null,2]");
    const nonBoolBudget = validateBudgetAuthorization(
      {
        authorization_id: "fresh-auth-strbool",
        approved_by_owner_natively: "false" as unknown as boolean,
        approved_utc: "2026-02-31T00:00:00Z",
        approved_ceiling_usd: 0,
        budget_source: "new_native_approval",
        references_closed_study_id: null,
        reopens_closed_study: undefined as unknown as boolean,
      },
      true,
    );
    expect(nonBoolBudget.some((i) => i.code === "E_CLOSED_STUDY_REOPEN_FORBIDDEN")).toBe(true);
    expect(
      nonBoolBudget.some(
        (i) => i.code === "E_MISSING_NATIVE_BUDGET_APPROVAL" && i.path === "budget_authorization.approved_by_owner_natively",
      ),
    ).toBe(true);
    expect(
      nonBoolBudget.some(
        (i) => i.code === "E_MISSING_NATIVE_BUDGET_APPROVAL" && i.path === "budget_authorization.approved_utc",
      ),
    ).toBe(true);
    expect(nonBoolBudget.some((i) => i.code === "E_INVALID_BUDGET_CEILING")).toBe(true);

    const nonBoolNeon = validateModelRoute({
      model_id: PINNED_NEON_ZDR_MODEL_KEY,
      provider: "openrouter",
      provider_env_var: "OPENROUTER_API_KEY",
      zdr: "false" as unknown as boolean,
      provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
      fallback_occurred: undefined as unknown as boolean,
    });
    expect(nonBoolNeon.some((i) => i.code === "E_NEON_NON_ZDR_ROUTE")).toBe(true);
    expect(nonBoolNeon.some((i) => i.code === "E_MODEL_FALLBACK_FORBIDDEN")).toBe(true);

    const routeMismatches = validateModelRoute({
      model_id: "anthropic:claude-opus-5-5",
      provider: "openai",
      provider_env_var: "OPENAI_API_KEY",
      zdr: false,
      provider_slug: null,
      fallback_occurred: false,
    });
    expect(routeMismatches.some((i) => i.code === "E_ROUTE_PROVIDER_MISMATCH")).toBe(true);
    expect(routeMismatches.some((i) => i.code === "E_ROUTE_ENV_KEY_MISMATCH")).toBe(true);
    expect(
      validateModelRoute({
        model_id: null as unknown as string,
        provider: "openrouter",
        provider_env_var: null as unknown as string,
        zdr: false,
        provider_slug: null,
        fallback_occurred: false,
      }).some((i) => i.code === "E_UNPINNED_SUBJECT_MODEL"),
    ).toBe(true);

    // Omitted require_live_budget_approval fails closed as live-required; malformed sub-objects never throw.
    const omittedLiveFlag = validateRunDesign({
      ...baseDesign,
      require_live_budget_approval: undefined as unknown as boolean,
    });
    expect(omittedLiveFlag.some((i) => i.code === "E_INVALID_LIVE_APPROVAL_FLAG")).toBe(true);
    expect(omittedLiveFlag.some((i) => i.code === "E_MISSING_NATIVE_BUDGET_APPROVAL")).toBe(true);

    expect(
      validateRunDesign({
        ...baseDesign,
        schema_version: "bad-version" as unknown as typeof baseDesign.schema_version,
        arms: ["pregate-deterministic-only"],
        subject_routes: [],
      }).some((i) => i.code === "E_SCHEMA_VERSION_MISMATCH"),
    ).toBe(true);
    expect(
      validateGstackRevisionPin(null as unknown as string, null as unknown as string).some(
        (i) => i.code === "E_INVALID_COMMIT_SHA",
      ),
    ).toBe(true);
    expect(
      validateGstackRevisionPin(TARGET_GSTACK_REVISION.commit_sha, null as unknown as string).some(
        (i) => i.code === "E_INVALID_TREE_SHA",
      ),
    ).toBe(true);
    expect(
      validateCleanControlAudit({
        ...cohort[1]!,
        expected_eligibility: "eligible_clean",
      }).some((i) => i.code === "E_TASK_CLASS_ELIGIBILITY_MISMATCH"),
    ).toBe(true);
    expect(
      validateProductDisposition({
        ...DEFAULT_PRODUCT_DISPOSITION,
        disposition: "BOGUS" as unknown as typeof DEFAULT_PRODUCT_DISPOSITION.disposition,
        deadline: "2026-02-31",
        lifecycle: { published: true, decided: true, landed: false, deployed: true, independently_verified: false },
      }).some((i) => i.code === "E_PRODUCT_DISPOSITION_INVALID"),
    ).toBe(true);
  });
});

describe("ship-ablation marginal USD quote calculator anchored to src/runner/pricing/prices.ts", () => {
  test("every subject model resolves live from prices.ts, Neon enforces zdr=true, and long-context pricing activates above threshold", () => {
    for (const model of [...CORE_SUBJECT_MODELS, ...OPTIONAL_PHASED_SUBJECT_MODELS]) {
      const row = resolvePinnedPriceRow(model);
      expect(row.input).toBeGreaterThan(0);
      expect(row.output).toBeGreaterThan(0);
      expect(armUnitUsd("pregate-deterministic-only", model)).toBe(0);
      expect(armUnitUsd("bare", model)).toBeGreaterThan(0);
    }
    const neonRow = resolvePinnedPriceRow(PINNED_NEON_ZDR_MODEL_KEY);
    expect(neonRow.zdr).toBe(true);

    const shortAstra = priceTokenProfileUsd("openai:gpt-6.3-astra", {
      peak_turn_input_tokens: 100_000,
      uncached_input: 100_000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10_000,
    });
    const longAstra = priceTokenProfileUsd("openai:gpt-6.3-astra", {
      peak_turn_input_tokens: 300_000,
      uncached_input: 100_000,
      cache_read: 0,
      cache_write: 0,
      output_tokens: 10_000,
    });
    expect(longAstra).toBeGreaterThan(shortAstra);
  });

  test("Stage-0 stays strictly <$25, pilot caps stay <=10%, and preregistration matches computed quote figures", () => {
    const q = computeShipAblationQuote();
    expect(q.ubicloud_vm_usd).toBe(0);
    expect(q.llm_eval_judge_usd).toBe(0);
    expect(q.zero_llm_baseline_arm_usd).toBe(0);
    expect(q.waves.stage0_smoke.core_expected_usd).toBeLessThan(25);
    expect(q.waves.stage0_smoke.core_ceiling_usd).toBeLessThan(25);
    expect(q.waves.stage0_smoke.combined_ceiling_usd).toBeLessThan(25);

    for (const row of q.arm_pilot_summary) {
      expect(row.stage0_pilot_cap_usd * 10).toBeLessThanOrEqual(row.counted_waves_budget_usd + 1e-9);
    }

    const preregText = readFileSync(PREREG_PATH, "utf8");
    expect(preregText).toContain("$" + q.waves.stage0_smoke.core_expected_usd.toFixed(2));
    expect(preregText).toContain("$" + q.waves.stage0_smoke.core_ceiling_usd.toFixed(2));
    expect(preregText).toContain("$" + q.totals.core_expected_usd.toFixed(2));
    expect(preregText).toContain("$" + q.totals.core_ceiling_usd.toFixed(2));
    expect(preregText).toContain("$" + q.totals.combined_ceiling_usd.toFixed(2));
    for (const row of q.arm_pilot_summary) {
      if (row.counted_waves_budget_usd > 0) {
        expect(preregText).toContain("$" + row.counted_waves_budget_usd.toFixed(2));
        expect(preregText).toContain("$" + row.stage0_pilot_cap_usd.toFixed(2));
      }
    }

    // Verify fail-closed throws in quote.ts on missing price row / missing LLM subject model.
    expect(() =>
      resolvePinnedPriceRow("openrouter:nonexistent/model" as unknown as (typeof CORE_SUBJECT_MODELS)[number]),
    ).toThrow(/E_MISSING_PRICE_ROW/);
    expect(() =>
      resolvePinnedPriceRow("anthropic:claude-sonnet-5-5" as unknown as (typeof CORE_SUBJECT_MODELS)[number]),
    ).toThrow(/E_UNPINNED_SUBJECT_MODEL/);
    expect(() =>
      priceTokenProfileUsd("anthropic:claude-opus-5-5", {
        uncached_input: Number.NaN,
        cache_read: 0,
        cache_write: 0,
        output_tokens: 100,
      }),
    ).toThrow(/E_INVALID_TOKEN_PROFILE/);
    expect(() =>
      priceTokenProfileUsd("anthropic:claude-opus-5-5", {
        uncached_input: 100,
        cache_read: -1,
        cache_write: 0,
        output_tokens: 100,
      }),
    ).toThrow(/E_INVALID_TOKEN_PROFILE/);
    expect(() => armUnitUsd("bare", null)).toThrow(/E_MISSING_SUBJECT_MODEL/);
    expect(() =>
      armUnitUsd("constructor" as unknown as "bare", "anthropic:claude-opus-5-5"),
    ).toThrow(/E_UNKNOWN_ABLATION_ARM/);
  });
});
