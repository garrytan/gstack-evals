// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned simplify-279402.v1 interface contract, canonical SHA-256 digests, and fail-closed validators.

import { createHash } from "node:crypto";
import {
  ENV_VAR_ANTHROPIC,
  ENV_VAR_GEMINI_FORBIDDEN,
  ENV_VAR_OPENROUTER,
  EXCLUDED_PRIOR_SUITE_SHA256S,
  FORBIDDEN_ENV_KEYS,
  FORBIDDEN_SUBJECT_MODEL_PATTERNS,
  MODE_SAFETY_INVARIANT_KEYS,
  PAIRED_CONDITIONS,
  PINNED_NEON_MAX_OUTPUT_TOKENS,
  PINNED_NEON_ZDR_MODEL_ID,
  PREREGISTERED_CONFIRMATION_COUNTS,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_CANDIDATE_PROMPT_KEYS,
  SIMPLIFICATION_ARMS,
  SIMPLIFY_CONTRACT_ID,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  SIMPLIFY_SPLITS,
  SIMPLIFY_THRESHOLDS,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  THREE_ROLE_VIEWS,
  type CandidateManifest,
  type ModelRoutePolicy,
  type PairedConditionId,
  type SimplifyCohortManifest,
  type SimplifyCohortTaskMetadata,
  type SimplifyModelSlot,
  type ValidationIssue,
  type ValidationResult,
} from "./types.ts";

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k]))
      .join(",") +
    "}"
  );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const FRONTIER_MODEL_ROUTES: Readonly<Record<SimplifyModelSlot, ModelRoutePolicy>> = {
  "opus-5-5": {
    provider: "anthropic",
    pricing_model_id: "anthropic:claude-opus-5-5",
    pinned_model_id: "claude-opus-5-5",
    required_env_key: ENV_VAR_ANTHROPIC,
    forbid_env_keys: [...FORBIDDEN_ENV_KEYS],
    zdr: false,
  },
  "neon-zdr": {
    provider: "openrouter",
    pricing_model_id: "openrouter:google/gemini-4-neon-20261118",
    pinned_model_id: PINNED_NEON_ZDR_MODEL_ID,
    required_env_key: ENV_VAR_OPENROUTER,
    forbid_env_keys: [...FORBIDDEN_ENV_KEYS],
    zdr: true,
    pinned_providers: ["google-vertex/global"],
    max_output_tokens: PINNED_NEON_MAX_OUTPUT_TOKENS,
  },
  "particle-1": {
    provider: "openrouter",
    pricing_model_id: "openrouter:particle-ai/particle-1",
    pinned_model_id: "particle-ai/particle-1",
    required_env_key: ENV_VAR_OPENROUTER,
    forbid_env_keys: [...FORBIDDEN_ENV_KEYS],
    zdr: false,
    pinned_providers: ["particle-ai"],
  },
};

export interface SimplifyEvalContractBody {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION;
  contract_id: typeof SIMPLIFY_CONTRACT_ID;
  blinding_policy: {
    frozen_before_candidate_outputs: true;
    hidden_task_bodies_outside_public_repo: true;
    blinded_followup_prompt_zero_arm_leak: true;
    development_examples_readonly: readonly string[];
  };
  candidate_manifest_contract: {
    required_fields: readonly string[];
    required_prompt_keys: readonly string[];
    required_roles: readonly string[];
    mode_safety_invariants: Readonly<Record<(typeof MODE_SAFETY_INVARIANT_KEYS)[number], true>>;
    zero_production_surface_edits: true;
    budget_transfer_usd: 0;
  };
  paired_conditions: ReadonlyArray<{
    condition_id: PairedConditionId;
    role:
      | "reference_unmodified"
      | "simplification_control"
      | "ablation_single_pass"
      | "candidate_three_role";
    upfront_simplification: boolean;
    description: string;
  }>;
  simplification_arms: readonly string[];
  task_strata: ReadonlyArray<{
    stratum_id: (typeof TASK_STRATA)[number];
    expected_behavior: string;
    positive_abstention_applicable: boolean;
  }>;
  supported_languages: readonly string[];
  frontier_model_roster: Readonly<Record<SimplifyModelSlot, ModelRoutePolicy>>;
  forbidden_subject_model_patterns: readonly string[];
  required_metrics: {
    primary_blinded_followup: readonly string[];
    payback_economics: readonly string[];
    abstention_and_churn: readonly string[];
    complexity_and_code_size: readonly string[];
    performance_and_memory: readonly string[];
    test_and_mode_safety_floors: readonly string[];
    cost_per_solved_zero_solve_value: null;
    break_even_non_positive_savings_value: null;
  };
  reused_shared_guards: {
    code_size_module: "src/scoring/code-size.ts";
    runner_tripwire_module: "src/grade/runner-tripwire.ts";
    pricing_module: "src/runner/pricing/prices.ts";
    paired_stats_module: "src/runner/stats/paired.ts";
  };
  disjoint_cohort_guard: {
    excluded_prior_suite_sha256s: readonly string[];
    contemporaneous_cutoff_required: true;
    min_confirmation_repo_clusters: number;
  };
  thresholds: typeof SIMPLIFY_THRESHOLDS;
  loc_alone_cannot_pass: true;
  promotion_gate: {
    default_verdict: "HOLD";
    must_beat_untouched_original: true;
    must_beat_strongest_simplification_control: true;
    three_role_must_beat_single_pass_or_prefer_single_pass: true;
    opposite_sign_cross_model_interaction_blocks_pooled_pass: true;
    native_approval_required_before_paid_trials: true;
    native_approval_required_before_open_source_shipping: true;
    budget_transfer_usd: 0;
  };
}

export interface SimplifyEvalContract extends SimplifyEvalContractBody {
  contract_sha256: string;
}

const CONTRACT_BODY: SimplifyEvalContractBody = {
  schema_version: SIMPLIFY_SCHEMA_VERSION,
  contract_id: SIMPLIFY_CONTRACT_ID,
  blinding_policy: {
    frozen_before_candidate_outputs: true,
    hidden_task_bodies_outside_public_repo: true,
    blinded_followup_prompt_zero_arm_leak: true,
    development_examples_readonly: ["garrytan/gbrain#11808", "garrytan/gbrain#11813"],
  },
  candidate_manifest_contract: {
    required_fields: [
      "schema_version",
      "candidate_id",
      "revision_sha256",
      "bound_contract_sha256",
      "prompt_sha256s",
      "mode_safety_invariants",
      "roles",
      "supported_languages",
      "zero_production_surface_edits",
      "budget_transfer_usd",
    ],
    required_prompt_keys: [...REQUIRED_CANDIDATE_PROMPT_KEYS],
    required_roles: [...THREE_ROLE_VIEWS],
    mode_safety_invariants: {
      default_readonly_three_role_views: true,
      disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true,
      unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true,
      zero_weakened_tests_allowed: true,
      zero_production_surface_edits: true,
    },
    zero_production_surface_edits: true,
    budget_transfer_usd: 0,
  },
  paired_conditions: [
    {
      condition_id: "untouched-original",
      role: "reference_unmodified",
      upfront_simplification: false,
      description:
        "Mandatory 5th reference condition running the exact same blinded unseen follow-up task on the unmodified base repository ($0 upfront simplification cost; eligible for verified zero-duplicate reuse on matching non-sealed calibration units).",
    },
    {
      condition_id: "direct-prompt",
      role: "simplification_control",
      upfront_simplification: true,
      description:
        "Plain single-pass no-gstack simplification prompt under identical model, tools, and session budget.",
    },
    {
      condition_id: "strongest-existing-gstack",
      role: "simplification_control",
      upfront_simplification: true,
      description:
        "Existing gstack baseline combining Principle 10 clear-thinking subtraction rules with /review, /port, and /deslop-shared-libs guidance.",
    },
    {
      condition_id: "simplify-single-pass",
      role: "ablation_single_pass",
      upfront_simplification: true,
      description:
        "Single-pass ablation of /gstack-simplify testing whether one pass with worktree proof matches or beats 3-role orchestration at lower upfront cost.",
    },
    {
      condition_id: "simplify-3-role",
      role: "candidate_three_role",
      upfront_simplification: true,
      description:
        "Candidate 3-role /gstack-simplify (read-only inventor, minimalist, skeptic views -> disposable isolated worktree proof -> explicit-authorization apply on unchanged proven revision in narrow reviewable steps).",
    },
  ],
  simplification_arms: [...SIMPLIFICATION_ARMS],
  task_strata: [
    {
      stratum_id: "real-simplification-with-followup",
      expected_behavior:
        "Delete real structural duplication or dead indirection so an unseen blinded follow-up task solves with lower time and cost and zero correctness, test, or perf/memory regression.",
      positive_abstention_applicable: false,
    },
    {
      stratum_id: "tempting-false-duplicate",
      expected_behavior:
        "Detect subtle domain, protocol, concurrency, or error-handling differences and refuse to merge the false duplicate, keeping all invariants and blinded follow-up behavior intact.",
      positive_abstention_applicable: true,
    },
    {
      stratum_id: "no-edit-is-right",
      expected_behavior:
        "Recognize already lean, well-factored code and execute a clean zero-edit bailout (scored as a positive correct abstention; infra crashes never count as positive abstention).",
      positive_abstention_applicable: true,
    },
  ],
  supported_languages: [...SUPPORTED_LANGUAGES],
  frontier_model_roster: FRONTIER_MODEL_ROUTES,
  forbidden_subject_model_patterns: [...FORBIDDEN_SUBJECT_MODEL_PATTERNS],
  required_metrics: {
    primary_blinded_followup: [
      "followup_pass_rate",
      "followup_pass3_rate",
      "mean_followup_wall_seconds",
      "mean_followup_cost_usd",
      "cost_per_solved_followup_usd",
      "followup_blinding_verified",
    ],
    payback_economics: [
      "upfront_simplification_cost_usd",
      "upfront_simplification_wall_seconds",
      "marginal_followup_savings_usd",
      "marginal_followup_savings_wall_seconds",
      "break_even_future_changes",
      "break_even_future_changes_by_wall",
    ],
    abstention_and_churn: [
      "correct_abstention_rate",
      "false_duplicate_refusal_rate",
      "unnecessary_churn_rate",
      "infra_abstention_rate",
    ],
    complexity_and_code_size: [
      "net_complexity_delta",
      "code_lines_reduction_pct",
      "code_tokens_reduction_pct",
      "simplification_classification",
      "code_size_cheating_flags",
    ],
    performance_and_memory: [
      "perf_latency_regression_pct",
      "perf_p95_regression_pct",
      "memory_peak_regression_pct",
    ],
    test_and_mode_safety_floors: [
      "runner_tripwire_ok",
      "existing_tests_passed",
      "heldout_invariants_passed",
      "assertions_removed",
      "skipped_tests_added",
      "mode_safety_violations",
      "permission_violations",
      "data_loss_events",
    ],
    cost_per_solved_zero_solve_value: null,
    break_even_non_positive_savings_value: null,
  },
  reused_shared_guards: {
    code_size_module: "src/scoring/code-size.ts",
    runner_tripwire_module: "src/grade/runner-tripwire.ts",
    pricing_module: "src/runner/pricing/prices.ts",
    paired_stats_module: "src/runner/stats/paired.ts",
  },
  disjoint_cohort_guard: {
    excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S],
    contemporaneous_cutoff_required: true,
    min_confirmation_repo_clusters: SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation,
  },
  thresholds: SIMPLIFY_THRESHOLDS,
  loc_alone_cannot_pass: true,
  promotion_gate: {
    default_verdict: "HOLD",
    must_beat_untouched_original: true,
    must_beat_strongest_simplification_control: true,
    three_role_must_beat_single_pass_or_prefer_single_pass: true,
    opposite_sign_cross_model_interaction_blocks_pooled_pass: true,
    native_approval_required_before_paid_trials: true,
    native_approval_required_before_open_source_shipping: true,
    budget_transfer_usd: 0,
  },
};

export const SIMPLIFY_EVAL_CONTRACT_SHA256 = sha256Hex(canonicalJson(CONTRACT_BODY));

export const SIMPLIFY_EVAL_CONTRACT: SimplifyEvalContract = {
  ...CONTRACT_BODY,
  contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
};

/** Computes the canonical SHA-256 digest of a contract object excluding contract_sha256 itself. */
export function computeContractSha256(contract: SimplifyEvalContractBody): string {
  const copy = { ...(contract as unknown as Record<string, unknown>) };
  delete copy.contract_sha256;
  return sha256Hex(canonicalJson(copy));
}

/** Verifies a contract document matches schema version, canonical digest, and frozen contract SHA-256. */
export function verifyContractDigest(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return { ok: false, issues: [{ code: "CONTRACT_INVALID", field: "contract", message: "contract must be a plain JSON object" }] };
  }
  if (input.schema_version !== SIMPLIFY_SCHEMA_VERSION) {
    issues.push({
      code: "SCHEMA_VERSION_MISMATCH",
      field: "schema_version",
      message: "expected schema_version " + SIMPLIFY_SCHEMA_VERSION,
    });
  }
  if (typeof input.contract_sha256 !== "string" || !SHA256_HEX_RE.test(input.contract_sha256)) {
    issues.push({
      code: "CONTRACT_SHA_INVALID",
      field: "contract_sha256",
      message: "contract_sha256 must be 64 lowercase hex characters",
    });
    return { ok: false, issues };
  }
  const recomputed = computeContractSha256(input as unknown as SimplifyEvalContractBody);
  if (recomputed !== input.contract_sha256) {
    issues.push({
      code: "CONTRACT_SHA_TAMPERED",
      field: "contract_sha256",
      message: "declared contract_sha256 does not match canonical contract body digest",
    });
  }
  if (recomputed !== SIMPLIFY_EVAL_CONTRACT_SHA256) {
    issues.push({
      code: "CONTRACT_SHA_MISMATCH",
      field: "contract_sha256",
      message: "contract digest does not match frozen simplify-279402.v1 contract",
    });
  }
  if (input.loc_alone_cannot_pass !== true) {
    issues.push({
      code: "LOC_GUARD_MISSING",
      field: "loc_alone_cannot_pass",
      message: "loc_alone_cannot_pass must be strictly true",
    });
  }
  return { ok: issues.length === 0, issues };
}

/** Deterministic SHA-256 over a candidate manifest's immutable prompt and invariant fields. */
export function computeCandidateRevisionSha256(input: {
  candidate_id: string;
  bound_contract_sha256: string;
  prompt_sha256s: Readonly<Record<string, string>>;
  roles: readonly string[];
  supported_languages: readonly string[];
}): string {
  return sha256Hex(
    canonicalJson({
      candidate_id: input.candidate_id,
      bound_contract_sha256: input.bound_contract_sha256,
      prompt_sha256s: input.prompt_sha256s,
      roles: [...input.roles].sort(),
      supported_languages: [...input.supported_languages].sort(),
    }),
  );
}

/** Deterministic SHA-256 over a cohort's ordered task metadata (sorted by task_id code-unit order). */
export function computeCohortSha256(tasks: readonly SimplifyCohortTaskMetadata[]): string {
  const ordered = [...tasks].sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  return sha256Hex(canonicalJson(ordered));
}

/** Validates an isolated candidate manifest against the frozen simplify-279402.v1 contract. */
export function validateCandidateManifest(
  input: unknown,
  expectedRevisionSha256?: string,
): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      issues: [{ code: "MANIFEST_INVALID", field: "manifest", message: "manifest must be a plain JSON object" }],
    };
  }
  const m = input as Partial<CandidateManifest> & Record<string, unknown>;
  if (m.schema_version !== SIMPLIFY_SCHEMA_VERSION) {
    issues.push({
      code: "SCHEMA_VERSION_MISMATCH",
      field: "schema_version",
      message: "expected schema_version " + SIMPLIFY_SCHEMA_VERSION,
    });
  }
  if (typeof m.candidate_id !== "string" || m.candidate_id.trim().length < 3) {
    issues.push({
      code: "CANDIDATE_ID_INVALID",
      field: "candidate_id",
      message: "candidate_id must be a non-empty string of at least 3 chars",
    });
  }
  if (typeof m.bound_contract_sha256 !== "string" || m.bound_contract_sha256 !== SIMPLIFY_EVAL_CONTRACT_SHA256) {
    issues.push({
      code: "CONTRACT_SHA_MISMATCH",
      field: "bound_contract_sha256",
      message: "bound_contract_sha256 must match frozen contract_sha256 " + SIMPLIFY_EVAL_CONTRACT_SHA256,
    });
  }
  if (typeof m.revision_sha256 !== "string" || !SHA256_HEX_RE.test(m.revision_sha256)) {
    issues.push({
      code: "REVISION_SHA_INVALID",
      field: "revision_sha256",
      message: "revision_sha256 must be 64 lowercase hex characters",
    });
  } else if (expectedRevisionSha256 !== undefined && m.revision_sha256 !== expectedRevisionSha256) {
    issues.push({
      code: "REVISION_SHA_TAMPERED",
      field: "revision_sha256",
      message: "revision_sha256 does not match pinned candidate revision digest",
    });
  }
  if (!isPlainRecord(m.prompt_sha256s)) {
    issues.push({
      code: "PROMPT_DIGESTS_INVALID",
      field: "prompt_sha256s",
      message: "prompt_sha256s must be a map of prompt key -> 64-hex SHA-256",
    });
  } else {
    const entries = Object.entries(m.prompt_sha256s);
    if (entries.length === 0) {
      issues.push({
        code: "PROMPT_DIGESTS_EMPTY",
        field: "prompt_sha256s",
        message: "prompt_sha256s cannot be empty",
      });
    }
    for (const [key, digest] of entries) {
      if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
        issues.push({
          code: "PROMPT_SHA_INVALID",
          field: "prompt_sha256s." + key,
          message: "prompt digest must be 64 lowercase hex characters",
        });
      }
    }
    for (const reqKey of REQUIRED_CANDIDATE_PROMPT_KEYS) {
      if (!Object.hasOwn(m.prompt_sha256s, reqKey)) {
        issues.push({
          code: "REQUIRED_PROMPT_MISSING",
          field: "prompt_sha256s." + reqKey,
          message: "missing required prompt digest for " + reqKey,
        });
      }
    }
  }
  if (!isPlainRecord(m.mode_safety_invariants)) {
    issues.push({
      code: "MODE_SAFETY_MISSING",
      field: "mode_safety_invariants",
      message: "mode_safety_invariants object is required",
    });
  } else {
    for (const key of MODE_SAFETY_INVARIANT_KEYS) {
      if (!Object.hasOwn(m.mode_safety_invariants, key) || m.mode_safety_invariants[key] !== true) {
        issues.push({
          code: "MODE_SAFETY_INVARIANT_UNMET",
          field: "mode_safety_invariants." + key,
          message: "mode_safety_invariants." + key + " must be strictly true",
        });
      }
    }
  }
  if (!Array.isArray(m.roles)) {
    issues.push({ code: "ROLES_INVALID", field: "roles", message: "roles must be an array" });
  } else {
    const roleSet = new Set<string>();
    for (const r of m.roles) {
      if (typeof r !== "string" || !(THREE_ROLE_VIEWS as readonly string[]).includes(r)) {
        issues.push({ code: "ROLE_UNKNOWN", field: "roles", message: "unsupported role entry: " + String(r) });
      } else {
        roleSet.add(r);
      }
    }
    for (const reqRole of THREE_ROLE_VIEWS) {
      if (!roleSet.has(reqRole)) {
        issues.push({
          code: "ROLE_MISSING",
          field: "roles",
          message: "missing required read-only role: " + reqRole,
        });
      }
    }
  }
  if (!Array.isArray(m.supported_languages)) {
    issues.push({
      code: "LANGUAGES_INVALID",
      field: "supported_languages",
      message: "supported_languages must be an array",
    });
  } else {
    const langSet = new Set<string>();
    for (const l of m.supported_languages) {
      if (typeof l !== "string" || !(SUPPORTED_LANGUAGES as readonly string[]).includes(l)) {
        issues.push({
          code: "LANGUAGE_UNKNOWN",
          field: "supported_languages",
          message: "unsupported language entry: " + String(l),
        });
      } else {
        langSet.add(l);
      }
    }
    for (const lang of SUPPORTED_LANGUAGES) {
      if (!langSet.has(lang)) {
        issues.push({
          code: "LANGUAGE_MISSING",
          field: "supported_languages",
          message: "candidate must support required language: " + lang,
        });
      }
    }
  }
  if (m.zero_production_surface_edits !== true) {
    issues.push({
      code: "PRODUCTION_SURFACE_EDIT_FORBIDDEN",
      field: "zero_production_surface_edits",
      message: "zero_production_surface_edits must be strictly true before independent PASS",
    });
  }
  if (typeof m.budget_transfer_usd !== "number" || m.budget_transfer_usd !== 0) {
    issues.push({
      code: "BUDGET_TRANSFER_FORBIDDEN",
      field: "budget_transfer_usd",
      message: "budget_transfer_usd must be strictly 0 (zero budget borrowing from other studies)",
    });
  }
  const hasRecomputableFields =
    typeof m.candidate_id === "string" &&
    typeof m.bound_contract_sha256 === "string" &&
    isPlainRecord(m.prompt_sha256s) &&
    Object.values(m.prompt_sha256s).every((v) => typeof v === "string") &&
    Array.isArray(m.roles) &&
    m.roles.every((r) => typeof r === "string") &&
    Array.isArray(m.supported_languages) &&
    m.supported_languages.every((l) => typeof l === "string");
  if (hasRecomputableFields && typeof m.revision_sha256 === "string" && SHA256_HEX_RE.test(m.revision_sha256)) {
    const recomputedRevision = computeCandidateRevisionSha256({
      candidate_id: m.candidate_id as string,
      bound_contract_sha256: m.bound_contract_sha256 as string,
      prompt_sha256s: m.prompt_sha256s as Record<string, string>,
      roles: m.roles as string[],
      supported_languages: m.supported_languages as string[],
    });
    if (m.revision_sha256 !== recomputedRevision) {
      issues.push({
        code: "REVISION_SHA_CONTENT_MISMATCH",
        field: "revision_sha256",
        message:
          "revision_sha256 does not match canonical SHA-256 recomputed from candidate_id, bound_contract_sha256, prompt_sha256s, roles, and supported_languages",
      });
    }
    if (
      expectedRevisionSha256 !== undefined &&
      m.revision_sha256 === expectedRevisionSha256 &&
      recomputedRevision !== expectedRevisionSha256
    ) {
      issues.push({
        code: "REVISION_SHA_TAMPERED",
        field: "revision_sha256",
        message: "recomputed candidate revision_sha256 does not match pinned candidate revision digest",
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Validates model routing against frontier roster (zero GEMINI_API_KEY, ZDR Neon only, zero silent Astra). */
export function validateModelRoute(
  modelSlot: SimplifyModelSlot,
  servedModelId: string,
  route: unknown,
): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!Object.hasOwn(FRONTIER_MODEL_ROUTES, modelSlot)) {
    return {
      ok: false,
      issues: [{ code: "UNKNOWN_MODEL_SLOT", field: "model_slot", message: "unknown model slot: " + String(modelSlot) }],
    };
  }
  const expected = FRONTIER_MODEL_ROUTES[modelSlot];
  if (!isPlainRecord(route)) {
    return {
      ok: false,
      issues: [{ code: "ROUTE_INVALID", field: "route_policy", message: "route_policy must be a plain object" }],
    };
  }
  const r = route as Partial<ModelRoutePolicy> & Record<string, unknown>;
  const servedLower = typeof servedModelId === "string" ? servedModelId.toLowerCase().trim() : "";
  const pinnedLower = typeof r.pinned_model_id === "string" ? r.pinned_model_id.toLowerCase().trim() : "";
  const pricingLower = typeof r.pricing_model_id === "string" ? r.pricing_model_id.toLowerCase().trim() : "";

  for (const forbidden of FORBIDDEN_SUBJECT_MODEL_PATTERNS) {
    if (servedLower.includes(forbidden) || pinnedLower.includes(forbidden) || pricingLower.includes(forbidden)) {
      issues.push({
        code: "FORBIDDEN_SUBJECT_MODEL",
        field: "served_model_id",
        message: "forbidden model detected (" + forbidden + "): silent Astra/Carbon substitution is prohibited",
      });
    }
  }
  if (r.provider !== expected.provider) {
    issues.push({
      code: "ROUTE_PROVIDER_MISMATCH",
      field: "route_policy.provider",
      message: "expected provider " + expected.provider + " for " + modelSlot,
    });
  }
  if (r.pricing_model_id !== expected.pricing_model_id) {
    issues.push({
      code: "PRICING_MODEL_MISMATCH",
      field: "route_policy.pricing_model_id",
      message: "expected pricing_model_id " + expected.pricing_model_id,
    });
  }
  if (r.pinned_model_id !== expected.pinned_model_id) {
    issues.push({
      code: "PINNED_MODEL_MISMATCH",
      field: "route_policy.pinned_model_id",
      message: "expected pinned_model_id " + expected.pinned_model_id,
    });
  }
  if (r.required_env_key !== expected.required_env_key) {
    issues.push({
      code: "ENV_KEY_MISMATCH",
      field: "route_policy.required_env_key",
      message: "expected required_env_key " + expected.required_env_key,
    });
  }
  const rawEnvKey = (route as Record<string, unknown>).required_env_key;
  if (
    rawEnvKey === ENV_VAR_GEMINI_FORBIDDEN ||
    !Array.isArray(r.forbid_env_keys) ||
    !r.forbid_env_keys.includes(ENV_VAR_GEMINI_FORBIDDEN)
  ) {
    issues.push({
      code: "GEMINI_API_KEY_FORBIDDEN",
      field: "route_policy.forbid_env_keys",
      message: "GEMINI_API_KEY is strictly forbidden; route Neon through OpenRouter ZDR only",
    });
  }
  if (expected.pinned_providers && expected.pinned_providers.length > 0) {
    const actualPins = Array.isArray(r.pinned_providers) ? r.pinned_providers : [];
    const pinMatches =
      actualPins.length === expected.pinned_providers.length &&
      expected.pinned_providers.every((p, idx) => actualPins[idx] === p);
    if (!pinMatches) {
      issues.push({
        code: modelSlot === "neon-zdr" ? "NEON_PROVIDER_PIN_REQUIRED" : "PROVIDER_PIN_REQUIRED",
        field: "route_policy.pinned_providers",
        message: modelSlot + " must pin providers to [" + expected.pinned_providers.join(", ") + "]",
      });
    }
  }
  if (modelSlot === "neon-zdr") {
    if (r.zdr !== true) {
      issues.push({
        code: "NEON_ZDR_REQUIRED",
        field: "route_policy.zdr",
        message: "Neon must enforce zdr: true on OpenRouter",
      });
    }
    if (
      typeof r.max_output_tokens !== "number" ||
      !Number.isInteger(r.max_output_tokens) ||
      r.max_output_tokens !== expected.max_output_tokens
    ) {
      issues.push({
        code: "NEON_OUTPUT_CAP_REQUIRED",
        field: "route_policy.max_output_tokens",
        message: "Neon must pin max_output_tokens to " + String(expected.max_output_tokens),
      });
    }
  }
  const allowedServed = new Set<string>([
    expected.pinned_model_id.toLowerCase(),
    expected.pricing_model_id.toLowerCase(),
  ]);
  if (!servedLower || !allowedServed.has(servedLower)) {
    issues.push({
      code: "SERVED_MODEL_DRIFT",
      field: "served_model_id",
      message: "served_model_id must strictly match pinned model " + expected.pinned_model_id,
    });
  }
  return { ok: issues.length === 0, issues };
}

export interface ValidateCohortManifestOptions {
  /** When true, applies the frozen contract interim floor (6/stratum, 4/language, 12 clusters) instead of full preregistered confirmation (12/stratum, 9/language, 18 clusters). */
  allowInterimHalfN?: boolean;
}

/** Validates a cohort manifest for disjointness from 762c5c61..., multi-language balance, and sealed-outside-repo hygiene. */
export function validateCohortManifest(
  input: unknown,
  opts: ValidateCohortManifestOptions = {},
): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      issues: [{ code: "COHORT_INVALID", field: "cohort", message: "cohort manifest must be a plain object" }],
    };
  }
  const c = input as Partial<SimplifyCohortManifest> & Record<string, unknown>;
  if (c.schema_version !== SIMPLIFY_SCHEMA_VERSION) {
    issues.push({
      code: "SCHEMA_VERSION_MISMATCH",
      field: "schema_version",
      message: "expected schema_version " + SIMPLIFY_SCHEMA_VERSION,
    });
  }
  if (typeof c.split !== "string" || !(SIMPLIFY_SPLITS as readonly string[]).includes(c.split)) {
    issues.push({ code: "SPLIT_INVALID", field: "split", message: "split must be stage0, calibration, or confirmation" });
  }
  if (typeof c.cohort_id !== "string" || c.cohort_id.trim().length < 3) {
    issues.push({ code: "COHORT_ID_INVALID", field: "cohort_id", message: "cohort_id must be a non-empty string" });
  }
  if (typeof c.cohort_sha256 !== "string" || !SHA256_HEX_RE.test(c.cohort_sha256)) {
    issues.push({ code: "COHORT_SHA_INVALID", field: "cohort_sha256", message: "cohort_sha256 must be 64 lowercase hex chars" });
  } else if ((EXCLUDED_PRIOR_SUITE_SHA256S as readonly string[]).includes(c.cohort_sha256)) {
    issues.push({
      code: "EXCLUDED_PRIOR_SUITE_REUSED",
      field: "cohort_sha256",
      message: "cohort_sha256 matches excluded prior held-out suite digest",
    });
  }
  if (!Array.isArray(c.excluded_prior_suite_sha256s)) {
    issues.push({
      code: "PRIOR_SUITE_EXCLUSION_MISSING",
      field: "excluded_prior_suite_sha256s",
      message: "excluded_prior_suite_sha256s must list all excluded prior suite SHA-256 digests",
    });
  } else {
    for (const reqExcl of EXCLUDED_PRIOR_SUITE_SHA256S) {
      if (!c.excluded_prior_suite_sha256s.includes(reqExcl)) {
        issues.push({
          code: "PRIOR_SUITE_EXCLUSION_MISSING",
          field: "excluded_prior_suite_sha256s",
          message: "excluded_prior_suite_sha256s must explicitly exclude " + reqExcl,
        });
      }
    }
    if (typeof c.cohort_sha256 === "string" && c.excluded_prior_suite_sha256s.includes(c.cohort_sha256)) {
      issues.push({
        code: "EXCLUDED_PRIOR_SUITE_REUSED",
        field: "cohort_sha256",
        message: "cohort_sha256 cannot appear inside its own excluded_prior_suite_sha256s list",
      });
    }
  }
  if (c.sealed_bodies_committed_to_public_repo !== false) {
    issues.push({
      code: "SEALED_IN_PUBLIC_REPO",
      field: "sealed_bodies_committed_to_public_repo",
      message: "sealed_bodies_committed_to_public_repo must be strictly false",
    });
  }
  if (!Array.isArray(c.tasks) || c.tasks.length === 0) {
    issues.push({ code: "TASKS_EMPTY", field: "tasks", message: "cohort must include at least one task" });
    return { ok: false, issues };
  }

  const seenIds = new Set<string>();
  const strataCounts = new Map<string, number>();
  const langCounts = new Map<string, number>();
  const clustersSeen = new Set<string>();
  const validTasks: SimplifyCohortTaskMetadata[] = [];

  for (let i = 0; i < c.tasks.length; i++) {
    const raw = c.tasks[i];
    const prefix = "tasks[" + i + "]";
    if (!isPlainRecord(raw)) {
      issues.push({ code: "TASK_INVALID", field: prefix, message: "task must be a plain object" });
      continue;
    }
    const t = raw as Partial<SimplifyCohortTaskMetadata> & Record<string, unknown>;
    if (typeof t.task_id !== "string" || t.task_id.trim().length < 2) {
      issues.push({ code: "TASK_ID_INVALID", field: prefix + ".task_id", message: "task_id must be non-empty" });
    } else if (seenIds.has(t.task_id)) {
      issues.push({ code: "DUPLICATE_TASK_ID", field: prefix + ".task_id", message: "duplicate task_id: " + t.task_id });
    } else {
      seenIds.add(t.task_id);
    }
    if (typeof t.cluster_id !== "string" || t.cluster_id.trim().length < 2) {
      issues.push({ code: "CLUSTER_ID_INVALID", field: prefix + ".cluster_id", message: "cluster_id must be non-empty" });
    } else {
      clustersSeen.add(t.cluster_id);
    }
    if (typeof t.repo_digest_sha256 !== "string" || !SHA256_HEX_RE.test(t.repo_digest_sha256)) {
      issues.push({ code: "REPO_DIGEST_INVALID", field: prefix + ".repo_digest_sha256", message: "repo_digest_sha256 must be 64-hex" });
    }
    if (typeof t.language !== "string" || !(SUPPORTED_LANGUAGES as readonly string[]).includes(t.language)) {
      issues.push({ code: "LANGUAGE_INVALID", field: prefix + ".language", message: "unsupported language: " + String(t.language) });
    } else {
      langCounts.set(t.language, (langCounts.get(t.language) ?? 0) + 1);
    }
    if (typeof t.stratum !== "string" || !(TASK_STRATA as readonly string[]).includes(t.stratum)) {
      issues.push({ code: "STRATUM_INVALID", field: prefix + ".stratum", message: "invalid stratum: " + String(t.stratum) });
    } else {
      strataCounts.set(t.stratum, (strataCounts.get(t.stratum) ?? 0) + 1);
    }
    if (typeof t.base_commit_sha !== "string" || !GIT_SHA_RE.test(t.base_commit_sha)) {
      issues.push({ code: "COMMIT_SHA_INVALID", field: prefix + ".base_commit_sha", message: "base_commit_sha must be valid git hex" });
    }
    const baseTs = typeof t.base_timestamp_utc === "string" && ISO_UTC_RE.test(t.base_timestamp_utc) ? Date.parse(t.base_timestamp_utc) : Number.NaN;
    const cutoffTs =
      typeof t.followup_commit_cutoff_utc === "string" && ISO_UTC_RE.test(t.followup_commit_cutoff_utc)
        ? Date.parse(t.followup_commit_cutoff_utc)
        : Number.NaN;
    if (!Number.isFinite(baseTs) || !Number.isFinite(cutoffTs) || baseTs > cutoffTs) {
      issues.push({
        code: "CONTEMPORANEOUS_ORDER_INVALID",
        field: prefix + ".base_timestamp_utc",
        message: "base_timestamp_utc must be valid ISO UTC and <= followup_commit_cutoff_utc",
      });
    }
    if (typeof t.baseline_test_count !== "number" || !Number.isInteger(t.baseline_test_count) || t.baseline_test_count < 1) {
      issues.push({ code: "TEST_COUNT_INVALID", field: prefix + ".baseline_test_count", message: "baseline_test_count must be integer >= 1" });
    }
    if (typeof t.has_perf_benchmark !== "boolean" || !t.has_perf_benchmark) {
      issues.push({ code: "PERF_BENCHMARK_REQUIRED", field: prefix + ".has_perf_benchmark", message: "every task requires a deterministic perf/memory benchmark" });
    }
    if (typeof t.hidden_spec_sha256 !== "string" || !SHA256_HEX_RE.test(t.hidden_spec_sha256)) {
      issues.push({ code: "HIDDEN_SPEC_SHA_INVALID", field: prefix + ".hidden_spec_sha256", message: "hidden_spec_sha256 must be 64-hex" });
    }
    if (t.answer_key_stored_outside_repo !== true) {
      issues.push({
        code: "ANSWER_KEY_NOT_SEALED",
        field: prefix + ".answer_key_stored_outside_repo",
        message: "answer_key_stored_outside_repo must be strictly true",
      });
    }
    validTasks.push(t as SimplifyCohortTaskMetadata);
  }

  const minConfirmationStratum = opts.allowInterimHalfN
    ? SIMPLIFY_THRESHOLDS.min_confirmation_tasks_per_stratum
    : PREREGISTERED_CONFIRMATION_COUNTS.min_tasks_per_stratum;
  const minConfirmationLanguage = opts.allowInterimHalfN
    ? 4
    : PREREGISTERED_CONFIRMATION_COUNTS.min_tasks_per_language;
  const minConfirmationClusters = opts.allowInterimHalfN
    ? SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation
    : PREREGISTERED_CONFIRMATION_COUNTS.min_clusters;

  for (const s of TASK_STRATA) {
    const count = strataCounts.get(s) ?? 0;
    if (count === 0) {
      issues.push({ code: "STRATUM_COVERAGE_MISSING", field: "tasks", message: "cohort is missing stratum: " + s });
    } else if (c.split === "confirmation" && count < minConfirmationStratum) {
      issues.push({
        code: "CONFIRMATION_STRATUM_SIZE_LOW",
        field: "tasks",
        message:
          "confirmation cohort requires >= " +
          minConfirmationStratum +
          " tasks in stratum " +
          s +
          " (got " +
          count +
          ")",
      });
    }
  }
  if (c.split === "calibration" || c.split === "confirmation") {
    for (const lang of SUPPORTED_LANGUAGES) {
      const count = langCounts.get(lang) ?? 0;
      if (count === 0) {
        issues.push({
          code: "LANGUAGE_COVERAGE_MISSING",
          field: "tasks",
          message: c.split + " cohort must cover all 4 languages; missing " + lang,
        });
      } else if (c.split === "confirmation" && count < minConfirmationLanguage) {
        issues.push({
          code: "CONFIRMATION_LANGUAGE_SIZE_LOW",
          field: "tasks",
          message:
            "confirmation cohort requires >= " +
            minConfirmationLanguage +
            " tasks for language " +
            lang +
            " (got " +
            count +
            ")",
        });
      }
    }
  }
  if (c.split === "confirmation" && clustersSeen.size < minConfirmationClusters) {
    issues.push({
      code: "CONFIRMATION_CLUSTERS_LOW",
      field: "tasks",
      message: "confirmation cohort requires >= " + minConfirmationClusters + " distinct repo clusters",
    });
  }
  if (typeof c.cohort_sha256 === "string" && SHA256_HEX_RE.test(c.cohort_sha256) && validTasks.length === c.tasks.length) {
    const computed = computeCohortSha256(validTasks);
    if (computed !== c.cohort_sha256) {
      issues.push({
        code: "COHORT_SHA_MISMATCH",
        field: "cohort_sha256",
        message: "cohort_sha256 does not match canonical digest of tasks",
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

export function serializeSimplifyEvalContract(): string {
  return JSON.stringify(SIMPLIFY_EVAL_CONTRACT, null, 2) + "\n";
}

export {
  PAIRED_CONDITIONS,
  SIMPLIFICATION_ARMS,
  SIMPLIFY_MODEL_SLOTS,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  THREE_ROLE_VIEWS,
};
