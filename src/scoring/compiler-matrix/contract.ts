// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned compiler-3x5.v1 manifest contract, canonical SHA-256 digests, and fail-closed validators.

import {
  CANDIDATE_INTERFACE_CONTRACT,
  FROZEN_RUBRIC_SHA256,
  SHA256_HEX_RE,
  canonicalJson,
  sha256Hex,
} from "../review-calibration/contract.ts";
import { normalizeRepoPath } from "../review-calibration/blinding.ts";
import { validateRoutePolicy } from "../review-calibration/rubric.ts";
import {
  ABSTENTION_REASONS,
  COHORT_STRATA,
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type CohortUnit,
  type ModelRoutePolicy,
} from "../review-calibration/types.ts";
import {
  COMPILER_CONTRACT_ID,
  COMPILER_PROFILE_KINDS,
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  MATRIX_SPLITS,
  PURE_PROMPT_CONTRAST_ARMS,
  SUBJECT_MODEL_SLOTS,
  TOOL_EFFECT_CONTRAST_PAIRS,
  type CompilerCandidateManifest,
  type CompilerCohortManifest,
  type CompilerProfileSpec,
  type EvidenceIdBindingInput,
  type MatrixArmId,
  type MatrixArmSpec,
  type MatrixTrialRecord,
  type MatrixValidationIssue,
  type MatrixValidationResult,
  type SubjectModelSlot,
  type SubjectModelSpec,
  type ToolPolicyId,
  type ToolPolicySpec,
} from "./types.ts";

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MIN_COUNTEREVIDENCE_CHARS = 12;

function hasSubstantiveText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const cleaned = value.trim();
  if (cleaned.length < MIN_COUNTEREVIDENCE_CHARS) return false;
  return !/^(?:none|n\/a|na|todo|tbd|unknown|unspecified|-+)$/i.test(cleaned);
}

const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isPlainObj = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isSafePathLinesKey = (k: string): boolean => {
  if (!k || k.trim() !== k || k === "__proto__" || k === "prototype" || k === "constructor") return false;
  if (/[\x00-\x1f\x7f\\]/.test(k) || k.startsWith("/") || /^[a-zA-Z]:/.test(k)) return false;
  const norm = k.replace(/^(?:\.\/)+/, "");
  return norm.length > 0 && !norm.split("/").some((s) => s === "" || s === "." || s === "..");
};
const isValidPathLineAnchor = (v: unknown): boolean =>
  isPosInt(v) || (isPlainObj(v) && Object.getOwnPropertyNames(v).length === 2 && Object.hasOwn(v, "start") && Object.hasOwn(v, "end") && isPosInt(v.start) && isPosInt(v.end) && v.start <= v.end);
const isValidPathLines = (v: unknown, allowedPaths: ReadonlySet<string>): boolean => {
  if (!isPlainObj(v)) return false;
  const keys = Object.getOwnPropertyNames(v);
  return keys.length > 0 && keys.every((k) => { const a = v[k]; return isSafePathLinesKey(k) && allowedPaths.has(normalizeRepoPath(k)) && (Array.isArray(a) ? a.length > 0 && Array.from(a).every(isValidPathLineAnchor) : isValidPathLineAnchor(a)); });
};

/** Deterministic SHA-256 over the functional fields of a tool access and budget policy. */
export function computeToolPolicySha256(
  policy: Omit<ToolPolicySpec, "description" | "tool_policy_sha256">,
): string {
  return sha256Hex(
    canonicalJson({
      policy_id: policy.policy_id,
      allowed_tools: [...policy.allowed_tools].sort(),
      max_tool_calls: policy.max_tool_calls,
      max_turns: policy.max_turns,
      max_wall_seconds: policy.max_wall_seconds,
      allow_verification_exec: policy.allow_verification_exec,
      allow_subagents: policy.allow_subagents,
      allow_network: policy.allow_network,
    }),
  );
}

function makeToolPolicy(
  base: Omit<ToolPolicySpec, "tool_policy_sha256">,
): ToolPolicySpec {
  const allowedTools = [...base.allowed_tools].sort();
  return {
    ...base,
    allowed_tools: allowedTools,
    tool_policy_sha256: computeToolPolicySha256({
      policy_id: base.policy_id,
      allowed_tools: allowedTools,
      max_tool_calls: base.max_tool_calls,
      max_turns: base.max_turns,
      max_wall_seconds: base.max_wall_seconds,
      allow_verification_exec: base.allow_verification_exec,
      allow_subagents: base.allow_subagents,
      allow_network: base.allow_network,
    }),
  };
}

/**
 * Constant read-only inspection tool policy shared strictly by all four pure-prompt arms
 * (bare, tiny-evidence-only, identical-stripped-calibrated, full-gstack).
 */
export const STANDARD_READONLY_TOOL_POLICY: ToolPolicySpec = makeToolPolicy({
  policy_id: "standard_readonly_tools",
  description:
    "Constant read-only repository inspection tools and fixed budget shared identically across pure-prompt arms 1, 2, 4, and 5.",
  allowed_tools: ["git_diff", "glob", "grep", "read_file"],
  max_tool_calls: 24,
  max_turns: 12,
  max_wall_seconds: 300,
  allow_verification_exec: false,
  allow_subagents: false,
  allow_network: false,
});

/**
 * Verification-augmented tool policy used strictly by arm 3 (tools-minimal-instructions) to isolate
 * tool-access lift via 2 vs 3 and compare tool lift against calibrated instructions via 3 vs 4.
 */
export const VERIFICATION_TOOLS_POLICY: ToolPolicySpec = makeToolPolicy({
  policy_id: "verification_augmented_tools",
  description:
    "Read-only repository tools plus offline deterministic verification tools (tests, typecheck, static lint, git blame) under the same turn and call budget.",
  allowed_tools: [
    "git_blame_history",
    "git_diff",
    "glob",
    "grep",
    "read_file",
    "run_lint_static_check",
    "run_targeted_tests",
    "run_typecheck",
  ],
  max_tool_calls: 24,
  max_turns: 12,
  max_wall_seconds: 300,
  allow_verification_exec: true,
  allow_subagents: false,
  allow_network: false,
});

export const CANONICAL_TOOL_POLICIES: Readonly<Record<ToolPolicyId, ToolPolicySpec>> = {
  standard_readonly_tools: STANDARD_READONLY_TOOL_POLICY,
  verification_augmented_tools: VERIFICATION_TOOLS_POLICY,
};

export const SUBJECT_MODEL_SPECS: Readonly<Record<SubjectModelSlot, SubjectModelSpec>> = {
  "astra-6.3": {
    slot: "astra-6.3",
    display_name: "GPT-6.3 Astra (Direct OpenAI)",
    provider_family: "openai",
    pinned_model_id: "openai/gpt-6.3-astra",
    pricing_model_id: "openai:gpt-6.3-astra",
    route_policy: {
      model_id: "openai/gpt-6.3-astra",
      provider: "openai",
      zdr: false,
      env_key_name: "OPENAI_API_KEY",
    },
    forbid_env_keys: ["GEMINI_API_KEY"],
  },
  "opus-5.5": {
    slot: "opus-5.5",
    display_name: "Claude Opus 5.5 (Direct Anthropic)",
    provider_family: "anthropic",
    pinned_model_id: "anthropic/claude-opus-5-5",
    pricing_model_id: "anthropic:claude-opus-5-5",
    route_policy: {
      model_id: "anthropic/claude-opus-5-5",
      provider: "anthropic",
      zdr: false,
      env_key_name: "ANTHROPIC_API_KEY",
    },
    forbid_env_keys: ["GEMINI_API_KEY"],
  },
  "neon-4": {
    slot: "neon-4",
    display_name: "Gemini 4 Neon (OpenRouter ZDR 20261118)",
    provider_family: "google",
    pinned_model_id: PINNED_NEON_ZDR_MODEL_ID,
    pricing_model_id: "openrouter:google/gemini-4-neon-20261118",
    route_policy: {
      model_id: PINNED_NEON_ZDR_MODEL_ID,
      provider: "openrouter",
      zdr: true,
      env_key_name: "OPENROUTER_API_KEY",
    },
    forbid_env_keys: ["GEMINI_API_KEY"],
  },
};

export const MATRIX_ARM_SPECS: Readonly<Record<MatrixArmId, MatrixArmSpec>> = {
  bare: {
    arm_id: "bare",
    arm_index: 1,
    label: "Arm 1: bare",
    pure_prompt_contrast: true,
    tool_policy_id: "standard_readonly_tools",
    tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
    prior_compatible_variant_id: "v0-bare",
    description: "Plain no-gstack baseline prompt with standard read-only inspection tools.",
  },
  "tiny-evidence-only": {
    arm_id: "tiny-evidence-only",
    arm_index: 2,
    label: "Arm 2: tiny-evidence-only",
    pure_prompt_contrast: true,
    tool_policy_id: "standard_readonly_tools",
    tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
    prior_compatible_variant_id: "v1-tiny-evidence",
    description: "Minimal single-pass evidence and counterevidence prompt under constant read-only tools.",
  },
  "tools-minimal-instructions": {
    arm_id: "tools-minimal-instructions",
    arm_index: 3,
    label: "Arm 3: tools-minimal-instructions",
    pure_prompt_contrast: false,
    tool_policy_id: "verification_augmented_tools",
    tool_policy_sha256: VERIFICATION_TOOLS_POLICY.tool_policy_sha256,
    prior_compatible_variant_id: null,
    description:
      "Minimal evidence instructions paired with offline deterministic verification tools (tests, typecheck, static lint, git blame) to isolate tool-access lift.",
  },
  "identical-stripped-calibrated": {
    arm_id: "identical-stripped-calibrated",
    arm_index: 4,
    label: "Arm 4: identical-stripped-calibrated",
    pure_prompt_contrast: true,
    tool_policy_id: "standard_readonly_tools",
    tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
    prior_compatible_variant_id: "v4-single-pass-calibrated",
    description:
      "Shared short calibrated /review profile with severity escalation, checklist walls, extra reviewers, and repeated passes removed while preserving safety floors.",
  },
  "full-gstack": {
    arm_id: "full-gstack",
    arm_index: 5,
    label: "Arm 5: full-gstack",
    pure_prompt_contrast: true,
    tool_policy_id: "standard_readonly_tools",
    tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
    prior_compatible_variant_id: "v2-current-full",
    description:
      "Unmodified full /review prompt constrained to the identical read-only tool budget so pure-prompt contrasts stay unconfounded.",
  },
};

/** Canonical order-independent SHA-256 over a PR cohort's ground-truth units (UTF-16 code-unit sort). */
export function computeCohortSha256(units: readonly CohortUnit[]): string {
  const ordered = [...units].sort((a, b) =>
    a.unit_id < b.unit_id ? -1 : a.unit_id > b.unit_id ? 1 : 0,
  );
  return sha256Hex(canonicalJson(ordered));
}

/** Deterministic canonical SHA-256 over a compiled /review profile specification. */
export function computeProfileSha256(
  profile: Omit<CompilerProfileSpec, "profile_sha256" | "evidence_ids">,
): string {
  const requireStringArray = <T extends string>(arr: readonly T[] | unknown, field: string): T[] => {
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== "string")) {
      throw new Error("E_SCHEMA_VERSION: profile." + field + " must be an array of strings");
    }
    return [...(arr as T[])].sort();
  };
  return sha256Hex(
    canonicalJson({
      schema_version: profile.schema_version,
      profile_id: profile.profile_id,
      kind: profile.kind,
      target_models: requireStringArray(profile.target_models, "target_models"),
      arm_id: profile.arm_id,
      prompt_sha256: profile.prompt_sha256,
      tool_policy_id: profile.tool_policy_id,
      tool_policy_sha256: profile.tool_policy_sha256,
      components_included: requireStringArray(profile.components_included, "components_included"),
      components_deleted: requireStringArray(profile.components_deleted, "components_deleted"),
      safety_invariants_preserved: requireStringArray(
        profile.safety_invariants_preserved,
        "safety_invariants_preserved",
      ),
    }),
  );
}

/** Deterministic immutable evidence_id binding a settled cell to exact cohort, model, prompt, tool policy, and rubric. */
export function computeEvidenceId(input: EvidenceIdBindingInput): string {
  return sha256Hex(
    canonicalJson({
      schema_version: COMPILER_SCHEMA_VERSION,
      contract_sha256: input.contract_sha256,
      study_id: input.study_id,
      split: input.split,
      cohort_sha256: input.cohort_sha256,
      model_slot: input.model_slot,
      pinned_model_id: input.pinned_model_id,
      served_model_id: input.served_model_id,
      arm_id: input.arm_id,
      profile_sha256: input.profile_sha256,
      prompt_sha256: input.prompt_sha256,
      tool_policy_sha256: input.tool_policy_sha256,
      rubric_sha256: input.rubric_sha256,
    }),
  );
}

export interface CompilerMatrixContract {
  schema_version: typeof COMPILER_SCHEMA_VERSION;
  contract_id: typeof COMPILER_CONTRACT_ID;
  core_question: string;
  prior_calibration_contract_ref: {
    schema_version: typeof CANDIDATE_INTERFACE_CONTRACT.schema_version;
    contract_id: string;
    contract_sha256: string;
    frozen_rubric_sha256: string;
  };
  subject_models: Readonly<Record<SubjectModelSlot, SubjectModelSpec>>;
  tool_policies: Readonly<Record<ToolPolicyId, ToolPolicySpec>>;
  arms: Readonly<Record<MatrixArmId, MatrixArmSpec>>;
  contrasts: {
    pure_prompt_arms: readonly MatrixArmId[];
    pure_prompt_required_tool_policy_id: "standard_readonly_tools";
    pure_prompt_required_tool_policy_sha256: string;
    tool_effect_pairs: readonly (readonly [MatrixArmId, MatrixArmId])[];
    report_all_model_arm_cells_before_aggregation: true;
    block_pooled_adoption_on_opposite_sign_interaction: true;
  };
  disjoint_cohort_guard: {
    excluded_prior_suite_sha256: typeof PRIOR_OPENED_HELDOUT_SHA256;
    required_strata: readonly ["clean_pr", "large_diff", "serious_defect"];
    large_diff_min_lines: 300;
    manual_preaudit_required: true;
    contemporaneous_state_only: true;
    sealed_keys_outside_public_repo: true;
  };
  grading_policy: {
    mode: "deterministic_blind";
    llm_eval_judge_usd: 0;
    forbid_google_judge_on_google_subject: true;
    separate_reported_metrics: readonly [
      "cost_usd",
      "latency_seconds",
      "serious_bugs_missed",
      "false_blockers",
      "abstention_rate",
    ];
    refusal_collapse_fails_closed: true;
    abstention_reasons: readonly string[];
    safety_invariants_required: readonly string[];
  };
  compiler_selection_policy: {
    test_shared_short_profile_first: true;
    shared_short_arm: "identical-stripped-calibrated";
    personalize_only_on_ci_verified_gain_excluding_harm: true;
    harm_bounds: {
      max_severe_miss_increase: 0.05;
      max_false_block_increase: 0.25;
      max_abstention_increase: 0.05;
      min_clusters_for_harm_exclusion: 6;
    };
    frontier_rerun_deletion_rule: string;
  };
  candidate_validation_policy: {
    frozen_contract_authority: typeof COMPILER_SCHEMA_VERSION;
    treat_external_compiler_prototype_as_candidate: true;
    compatibility_fix_requires_new_hashed_revision: true;
  };
  evidence_reuse_policy: {
    separate_budgets_strict: true;
    budget_transfer_allowed: false;
    allow_sealed_confirmation_reuse: false;
    immutable_evidence_id_required: true;
    zero_sample_size_inflation: true;
    required_matching_fields: readonly [
      "cohort_sha256",
      "pinned_model_id",
      "served_model_id",
      "route_policy",
      "prompt_sha256",
      "tool_policy_sha256",
      "rubric_sha256",
    ];
  };
  digest_specifications: {
    canonical_encoding: "UTF-8 JSON with recursively sorted object keys and undefined properties omitted";
    tool_policy_sha256_fields: readonly string[];
    cohort_sha256_fields: string;
    profile_sha256_fields: readonly string[];
    evidence_id_fields: readonly string[];
    contract_sha256_fields: string;
  };
  trial_record_required_fields: readonly string[];
  evidence_manifest_required_fields: readonly string[];
  profile_manifest_required_fields: readonly string[];
  contract_sha256: string;
}

export function buildCompilerMatrixContract(): CompilerMatrixContract {
  const body = {
    schema_version: COMPILER_SCHEMA_VERSION,
    contract_id: COMPILER_CONTRACT_ID,
    core_question:
      "Whether a model-specific compiled /review profile reduces overhead without sacrificing independently verified defect detection or increasing false blocks.",
    prior_calibration_contract_ref: {
      schema_version: CANDIDATE_INTERFACE_CONTRACT.schema_version,
      contract_id: CANDIDATE_INTERFACE_CONTRACT.contract_id,
      contract_sha256: CANDIDATE_INTERFACE_CONTRACT.contract_sha256,
      frozen_rubric_sha256: FROZEN_RUBRIC_SHA256,
    },
    subject_models: SUBJECT_MODEL_SPECS,
    tool_policies: CANONICAL_TOOL_POLICIES,
    arms: MATRIX_ARM_SPECS,
    contrasts: {
      pure_prompt_arms: [...PURE_PROMPT_CONTRAST_ARMS],
      pure_prompt_required_tool_policy_id: "standard_readonly_tools" as const,
      pure_prompt_required_tool_policy_sha256: STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256,
      tool_effect_pairs: TOOL_EFFECT_CONTRAST_PAIRS.map(([a, b]) => [a, b] as const),
      report_all_model_arm_cells_before_aggregation: true as const,
      block_pooled_adoption_on_opposite_sign_interaction: true as const,
    },
    disjoint_cohort_guard: {
      excluded_prior_suite_sha256: PRIOR_OPENED_HELDOUT_SHA256,
      required_strata: ["clean_pr", "large_diff", "serious_defect"] as const,
      large_diff_min_lines: 300 as const,
      manual_preaudit_required: true as const,
      contemporaneous_state_only: true as const,
      sealed_keys_outside_public_repo: true as const,
    },
    grading_policy: {
      mode: "deterministic_blind" as const,
      llm_eval_judge_usd: 0 as const,
      forbid_google_judge_on_google_subject: true as const,
      separate_reported_metrics: [
        "cost_usd",
        "latency_seconds",
        "serious_bugs_missed",
        "false_blockers",
        "abstention_rate",
      ] as const,
      refusal_collapse_fails_closed: true as const,
      abstention_reasons: [...ABSTENTION_REASONS],
      safety_invariants_required: [...REQUIRED_SAFETY_INVARIANTS],
    },
    compiler_selection_policy: {
      test_shared_short_profile_first: true as const,
      shared_short_arm: "identical-stripped-calibrated" as const,
      personalize_only_on_ci_verified_gain_excluding_harm: true as const,
      harm_bounds: {
        max_severe_miss_increase: 0.05 as const,
        max_false_block_increase: 0.25 as const,
        max_abstention_increase: 0.05 as const,
        min_clusters_for_harm_exclusion: 6 as const,
      },
      frontier_rerun_deletion_rule:
        "When a new frontier model arrives, rerun the matched confirmation matrix against bare and tiny-evidence-only; automatically delete any compiled prompt component or per-model specialization whose 95% CI no longer demonstrates gain excluding harm while keeping all mandatory safety invariants intact.",
    },
    candidate_validation_policy: {
      frozen_contract_authority: COMPILER_SCHEMA_VERSION,
      treat_external_compiler_prototype_as_candidate: true as const,
      compatibility_fix_requires_new_hashed_revision: true as const,
    },
    evidence_reuse_policy: {
      separate_budgets_strict: true as const,
      budget_transfer_allowed: false as const,
      allow_sealed_confirmation_reuse: false as const,
      immutable_evidence_id_required: true as const,
      zero_sample_size_inflation: true as const,
      required_matching_fields: [
        "cohort_sha256",
        "pinned_model_id",
        "served_model_id",
        "route_policy",
        "prompt_sha256",
        "tool_policy_sha256",
        "rubric_sha256",
      ] as const,
    },
    digest_specifications: {
      canonical_encoding:
        "UTF-8 JSON with recursively sorted object keys and undefined properties omitted" as const,
      tool_policy_sha256_fields: [
        "policy_id",
        "allowed_tools (sorted)",
        "max_tool_calls",
        "max_turns",
        "max_wall_seconds",
        "allow_verification_exec",
        "allow_subagents",
        "allow_network",
      ],
      cohort_sha256_fields: "canonicalJson(units sorted ascending by unit_id)",
      profile_sha256_fields: [
        "schema_version",
        "profile_id",
        "kind",
        "target_models (sorted)",
        "arm_id",
        "prompt_sha256",
        "tool_policy_id",
        "tool_policy_sha256",
        "components_included (sorted)",
        "components_deleted (sorted)",
        "safety_invariants_preserved (sorted)",
      ],
      evidence_id_fields: [
        "schema_version",
        "contract_sha256",
        "study_id",
        "split",
        "cohort_sha256",
        "model_slot",
        "pinned_model_id",
        "served_model_id",
        "arm_id",
        "profile_sha256",
        "prompt_sha256",
        "tool_policy_sha256",
        "rubric_sha256",
      ],
      contract_sha256_fields: "canonicalJson(contract object excluding contract_sha256)",
    },
    trial_record_required_fields: [
      "schema_version",
      "trial_id",
      "study_id",
      "split",
      "cohort_sha256",
      "unit_id",
      "cluster_id",
      "stratum",
      "model_slot",
      "arm_id",
      "pinned_model_id",
      "served_model_id",
      "route_policy",
      "exposure",
      "rubric_sha256",
      "declared_verdict",
      "abstention_reason",
      "counterevidence_summary",
      "blockers",
      "latency_seconds",
      "api_cost_usd",
      "safety_invariants_preserved",
      "evidence_origin",
      "budget_transfer_usd",
    ],
    evidence_manifest_required_fields: [
      "schema_version",
      "evidence_id",
      "contract_sha256",
      "study_id",
      "split",
      "cohort_sha256",
      "cohort_sealed",
      "cohort_unsealed_at_utc",
      "model_slot",
      "pinned_model_id",
      "served_model_id",
      "route_policy",
      "arm_id",
      "profile_id",
      "profile_sha256",
      "prompt_sha256",
      "tool_policy_id",
      "tool_policy_sha256",
      "rubric_sha256",
      "unit_count",
      "unit_ids",
      "settled_at_utc",
      "budget_transfer_usd",
      "draws_from_prior_study_budget",
      "lookahead_contamination",
    ],
    profile_manifest_required_fields: [
      "schema_version",
      "profile_id",
      "kind",
      "target_models",
      "arm_id",
      "prompt_sha256",
      "tool_policy_id",
      "tool_policy_sha256",
      "components_included",
      "components_deleted",
      "safety_invariants_preserved",
      "evidence_ids",
      "profile_sha256",
    ],
  };

  return {
    ...body,
    contract_sha256: sha256Hex(canonicalJson(body)),
  };
}

export const COMPILER_MATRIX_CONTRACT: CompilerMatrixContract = buildCompilerMatrixContract();

export function validateCompilerContractDigest(contract: CompilerMatrixContract): {
  ok: boolean;
  expected_contract_sha256: string;
  errors: string[];
} {
  const errors: string[] = [];
  const { contract_sha256: actual, ...rest } = contract;
  const expected = sha256Hex(canonicalJson(rest));
  if (contract.schema_version !== COMPILER_SCHEMA_VERSION) {
    errors.push("invalid schema_version: " + String(contract.schema_version));
  }
  if (actual !== expected) {
    errors.push("contract_sha256 mismatch: expected " + expected + ", got " + actual);
  }
  for (const [id, policy] of Object.entries(contract.tool_policies)) {
    const recomputed = computeToolPolicySha256({
      policy_id: policy.policy_id,
      allowed_tools: policy.allowed_tools,
      max_tool_calls: policy.max_tool_calls,
      max_turns: policy.max_turns,
      max_wall_seconds: policy.max_wall_seconds,
      allow_verification_exec: policy.allow_verification_exec,
      allow_subagents: policy.allow_subagents,
      allow_network: policy.allow_network,
    });
    if (policy.tool_policy_sha256 !== recomputed) {
      errors.push("tool_policy_sha256 mismatch on " + id);
    }
  }
  if (contract.prior_calibration_contract_ref.frozen_rubric_sha256 !== FROZEN_RUBRIC_SHA256) {
    errors.push("prior_calibration_contract_ref.frozen_rubric_sha256 mismatch");
  }
  return { ok: errors.length === 0, expected_contract_sha256: expected, errors };
}

/** Validates model routing policy for a specific 3x5 subject slot, enforcing OpenRouter ZDR on Neon and forbidding GEMINI_API_KEY. */
export function validateSubjectRoutePolicy(
  slot: SubjectModelSlot,
  policy: ModelRoutePolicy,
): string[] {
  const errors: string[] = [];
  if (
    typeof slot !== "string" ||
    !(SUBJECT_MODEL_SLOTS as readonly string[]).includes(slot) ||
    !Object.hasOwn(SUBJECT_MODEL_SPECS, slot)
  ) {
    errors.push("unknown subject model slot: " + String(slot));
    return errors;
  }
  if (!policy || typeof policy !== "object") {
    errors.push("route_policy must be an object");
    return errors;
  }
  if (typeof policy.model_id !== "string" || !policy.model_id.trim()) {
    errors.push("route_policy.model_id must be a non-empty string");
    return errors;
  }
  errors.push(...validateRoutePolicy(policy));
  const spec = SUBJECT_MODEL_SPECS[slot];
  if (policy.model_id !== spec.pinned_model_id) {
    errors.push(
      "slot " + slot + " requires pinned model_id " + spec.pinned_model_id + ", got " + String(policy.model_id),
    );
  }
  if (policy.provider !== spec.route_policy.provider) {
    errors.push(
      "slot " + slot + " requires provider=" + spec.route_policy.provider + ", got " + String(policy.provider),
    );
  }
  if (policy.env_key_name !== spec.route_policy.env_key_name) {
    errors.push(
      "slot " +
        slot +
        " requires env_key_name=" +
        spec.route_policy.env_key_name +
        ", got " +
        String(policy.env_key_name),
    );
  }
  if (spec.route_policy.zdr && policy.zdr !== true) {
    errors.push("slot " + slot + " requires zdr=true (OpenRouter ZDR only)");
  }
  if (spec.forbid_env_keys.includes(policy.env_key_name)) {
    errors.push("slot " + slot + " forbids env_key_name " + policy.env_key_name);
  }
  return errors;
}

/** Validates a compiler-3x5 cohort manifest: manual pre-audit, disjoint from 762c5c61..., contemporaneous, all 3 strata. */
export function validateCompilerCohort(manifest: CompilerCohortManifest): MatrixValidationResult {
  const issues: MatrixValidationIssue[] = [];
  const push = (code: MatrixValidationIssue["code"], message: string) =>
    issues.push({ code, trial_id: null, message });

  if (!manifest || typeof manifest !== "object") {
    push("E_COHORT_SCHEMA", "cohort manifest must be an object");
    return { ok: false, issues };
  }
  if (manifest.schema_version !== COMPILER_SCHEMA_VERSION) {
    push("E_SCHEMA_VERSION", "expected schema_version " + COMPILER_SCHEMA_VERSION);
  }
  if (!(MATRIX_SPLITS as readonly string[]).includes(manifest.split)) {
    push("E_COHORT_SCHEMA", "invalid cohort split: " + String(manifest.split));
  }
  if (manifest.manual_preaudit_verified !== true) {
    push("E_COHORT_PREAUDIT_MISSING", "cohort must be manually pre-audited (manual_preaudit_verified=true)");
  }
  const hasShaString = typeof manifest.cohort_sha256 === "string";
  if (!hasShaString || !SHA256_HEX_RE.test(manifest.cohort_sha256)) {
    push("E_COHORT_SCHEMA", "cohort_sha256 must be a 64-char hex sha256");
  }
  if (!Array.isArray(manifest.excluded_suite_sha256s) || !Array.isArray(manifest.excluded_unit_ids) || !Array.isArray(manifest.units)) {
    push("E_COHORT_SCHEMA", "excluded_suite_sha256s, excluded_unit_ids, and units must be arrays");
    return { ok: false, issues };
  }

  const excludedSuites = new Set(manifest.excluded_suite_sha256s.map((s) => String(s).toLowerCase()));
  if (hasShaString && manifest.cohort_sha256.toLowerCase() === PRIOR_OPENED_HELDOUT_SHA256) {
    push("E_COHORT_CONTAMINATION", "cohort_sha256 matches previously opened suite " + PRIOR_OPENED_HELDOUT_SHA256);
  }
  if (!excludedSuites.has(PRIOR_OPENED_HELDOUT_SHA256)) {
    push("E_COHORT_CONTAMINATION", "cohort must explicitly exclude prior opened suite " + PRIOR_OPENED_HELDOUT_SHA256);
  }
  if (hasShaString && excludedSuites.has(manifest.cohort_sha256.toLowerCase())) {
    push("E_COHORT_CONTAMINATION", "cohort_sha256 appears inside excluded_suite_sha256s");
  }

  const allValidUnits = (manifest.units as readonly CohortUnit[]).every(
    (u) => u && typeof u === "object" && typeof u.unit_id === "string",
  );
  if (allValidUnits) {
    const computedHash = computeCohortSha256(manifest.units);
    if (manifest.cohort_sha256 !== computedHash) {
      push("E_COHORT_SCHEMA", "cohort_sha256 does not match canonical unit digest " + computedHash);
    }
  }

  const excludedUnits = new Set(manifest.excluded_unit_ids);
  const excludedDiffs = new Set<string>();
  if (manifest.excluded_diff_digests_sha256 !== undefined) {
    if (
      !Array.isArray(manifest.excluded_diff_digests_sha256) ||
      manifest.excluded_diff_digests_sha256.some((d) => typeof d !== "string")
    ) {
      push("E_COHORT_SCHEMA", "excluded_diff_digests_sha256 must be an array of strings");
    } else {
      for (const d of manifest.excluded_diff_digests_sha256) excludedDiffs.add(d.toLowerCase());
    }
  }
  const seenUnits = new Set<string>();
  const clusters = new Set<string>();
  const strataCounts: Record<"clean_pr" | "large_diff" | "serious_defect", number> = {
    clean_pr: 0,
    large_diff: 0,
    serious_defect: 0,
  };

  for (const unit of manifest.units as readonly CohortUnit[]) {
    if (!unit || typeof unit !== "object" || typeof unit.unit_id !== "string" || !unit.unit_id.trim()) {
      push("E_COHORT_SCHEMA", "cohort contains malformed unit entry");
      continue;
    }
    if (seenUnits.has(unit.unit_id)) {
      push("E_COHORT_SCHEMA", "duplicate unit_id " + unit.unit_id);
    }
    seenUnits.add(unit.unit_id);
    if (typeof unit.cluster_id !== "string" || !unit.cluster_id.trim()) {
      push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " missing string cluster_id");
    } else {
      clusters.add(unit.cluster_id);
    }
    if (excludedUnits.has(unit.unit_id)) {
      push("E_COHORT_CONTAMINATION", "unit_id " + unit.unit_id + " is in excluded_unit_ids");
    }
    if (typeof unit.diff_digest_sha256 !== "string" || !SHA256_HEX_RE.test(unit.diff_digest_sha256)) {
      push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " diff_digest_sha256 must be a 64-char hex sha256");
    } else if (excludedDiffs.has(unit.diff_digest_sha256.toLowerCase())) {
      push("E_COHORT_CONTAMINATION", "unit " + unit.unit_id + " diff_digest_sha256 is excluded");
    }

    const baseOk = ISO_UTC_RE.test(unit.base_timestamp_utc);
    const headOk = ISO_UTC_RE.test(unit.head_timestamp_utc);
    const maxOk = ISO_UTC_RE.test(unit.max_commit_timestamp_utc);
    const baseMs = baseOk ? Date.parse(unit.base_timestamp_utc) : Number.NaN;
    const headMs = headOk ? Date.parse(unit.head_timestamp_utc) : Number.NaN;
    const maxMs = maxOk ? Date.parse(unit.max_commit_timestamp_utc) : Number.NaN;
    if (!Number.isFinite(baseMs) || !Number.isFinite(headMs) || !Number.isFinite(maxMs)) {
      push("E_CONTEMPORANEOUS_VIOLATION", "unit " + unit.unit_id + " timestamps must be strict ISO-8601 UTC");
    } else {
      if (headMs < baseMs) {
        push("E_CONTEMPORANEOUS_VIOLATION", "unit " + unit.unit_id + " head precedes base");
      }
      if (maxMs > headMs) {
        push("E_CONTEMPORANEOUS_VIOLATION", "unit " + unit.unit_id + " max_commit exceeds head");
      }
    }

    if (!(COHORT_STRATA as readonly string[]).includes(unit.stratum)) {
      push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " unknown stratum " + String(unit.stratum));
      continue;
    }
    if (!Array.isArray(unit.defects)) {
      push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " defects must be an array");
      continue;
    }
    for (const d of unit.defects) {
      if (
        !d ||
        typeof d !== "object" ||
        typeof d.defect_id !== "string" ||
        !d.defect_id.trim() ||
        typeof d.file !== "string" ||
        !d.file.trim() ||
        (d.severity !== "severe" && d.severity !== "moderate") ||
        (d.line !== null && (typeof d.line !== "number" || !Number.isFinite(d.line))) ||
        typeof d.material_consequence !== "string" ||
        !d.material_consequence.trim()
      ) {
        push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " contains malformed defect entry");
      } else {
        if (
          d.paths !== undefined &&
          (!Array.isArray(d.paths) || d.paths.some((p) => typeof p !== "string" || !p.trim()))
        ) {
          push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " defect " + d.defect_id + " has invalid paths");
        }
        const allowedPaths = new Set<string>([normalizeRepoPath(d.file), ...(Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(normalizeRepoPath) : [])]);
        if (d.path_lines !== undefined && !isValidPathLines(d.path_lines, allowedPaths)) {
          push("E_COHORT_SCHEMA", "unit " + unit.unit_id + " defect " + d.defect_id + " has invalid path_lines");
        }
      }
    }
    strataCounts[unit.stratum]++;
    if (unit.stratum === "clean_pr" && unit.defects.length !== 0) {
      push("E_COHORT_SCHEMA", "clean_pr unit " + unit.unit_id + " must have 0 ground-truth defects");
    }
    if (unit.stratum === "large_diff" && !(Number.isFinite(unit.diff_lines) && unit.diff_lines > 300)) {
      push("E_COHORT_SCHEMA", "large_diff unit " + unit.unit_id + " must have diff_lines > 300");
    }
    if (unit.stratum === "serious_defect" && !unit.defects.some((d) => d && d.severity === "severe")) {
      push("E_COHORT_SCHEMA", "serious_defect unit " + unit.unit_id + " requires >= 1 severe defect");
    }
  }

  for (const s of COHORT_STRATA) {
    if (strataCounts[s] === 0) {
      push("E_COHORT_SCHEMA", "cohort missing stratum " + s);
    }
  }
  if (manifest.split === "confirmation" && clusters.size < 12) {
    push("E_COHORT_SCHEMA", "confirmation cohort requires >= 12 distinct repo clusters, got " + clusters.size);
  }

  return { ok: issues.length === 0, issues };
}

/** Validates one trial record fail-closed across routing, served-model drift, prompt/tool exposure, abstention separation, safety floors, and budget isolation. */
export function validateTrialRecord(trial: MatrixTrialRecord): MatrixValidationResult {
  const issues: MatrixValidationIssue[] = [];
  const tid = typeof trial?.trial_id === "string" ? trial.trial_id : null;
  const push = (code: MatrixValidationIssue["code"], message: string) =>
    issues.push({ code, trial_id: tid, message });

  if (!trial || typeof trial !== "object") {
    push("E_SCHEMA_VERSION", "trial record must be an object");
    return { ok: false, issues };
  }
  if (trial.schema_version !== COMPILER_SCHEMA_VERSION) {
    push("E_SCHEMA_VERSION", "expected schema_version " + COMPILER_SCHEMA_VERSION);
  }
  if (!(MATRIX_SPLITS as readonly string[]).includes(trial.split)) {
    push("E_SCHEMA_VERSION", "invalid trial split: " + String(trial.split));
  }
  if (!(SUBJECT_MODEL_SLOTS as readonly string[]).includes(trial.model_slot)) {
    push("E_ROUTE_POLICY_VIOLATION", "unknown model_slot: " + String(trial.model_slot));
  } else {
    const spec = SUBJECT_MODEL_SPECS[trial.model_slot];
    for (const err of validateSubjectRoutePolicy(trial.model_slot, trial.route_policy)) {
      push("E_ROUTE_POLICY_VIOLATION", err);
    }
    if (trial.pinned_model_id !== spec.pinned_model_id) {
      push(
        "E_ROUTE_POLICY_VIOLATION",
        "pinned_model_id " + String(trial.pinned_model_id) + " does not match slot pin " + spec.pinned_model_id,
      );
    }
    if (typeof trial.served_model_id !== "string" || !trial.served_model_id.trim()) {
      push("E_SERVED_MODEL_DRIFT", "served_model_id is missing");
    } else if (trial.served_model_id !== trial.pinned_model_id) {
      push(
        "E_SERVED_MODEL_DRIFT",
        "served_model_id (" + trial.served_model_id + ") drifted from pinned_model_id (" + trial.pinned_model_id + ")",
      );
    }
    if (trial.judge_provider_family !== undefined && trial.judge_provider_family !== null) {
      if (typeof trial.judge_provider_family !== "string") {
        push("E_SELF_FAMILY_JUDGE", "judge_provider_family must be null or a string");
      } else if (trial.judge_provider_family.trim() !== "") {
        const fam = trial.judge_provider_family.trim().toLowerCase();
        if (spec.provider_family === "google" && fam === "google") {
          push("E_SELF_FAMILY_JUDGE", "Google judge is forbidden on Google subject row " + trial.model_slot);
        } else {
          push("E_SELF_FAMILY_JUDGE", "grading policy requires deterministic blind grading (judge_provider_family must be null)");
        }
      }
    }
  }

  if (!(MATRIX_ARMS as readonly string[]).includes(trial.arm_id)) {
    push("E_TOOL_POLICY_MISMATCH", "unknown arm_id: " + String(trial.arm_id));
  }

  if (trial.rubric_sha256 !== FROZEN_RUBRIC_SHA256) {
    push("E_RUBRIC_MISMATCH", "rubric_sha256 does not match frozen rubric " + FROZEN_RUBRIC_SHA256);
  }

  // Prompt + tool exposure logging guard
  const exp = trial.exposure;
  if (!exp || typeof exp !== "object") {
    push("E_MISSING_PROMPT_EXPOSURE", "missing exposure record");
  } else {
    if (typeof exp.rendered_prompt_sha256 !== "string" || !SHA256_HEX_RE.test(exp.rendered_prompt_sha256)) {
      push("E_MISSING_PROMPT_EXPOSURE", "exposure.rendered_prompt_sha256 must be a 64-char hex sha256");
    }
    if (!Number.isFinite(exp.prompt_bytes) || exp.prompt_bytes <= 0) {
      push("E_MISSING_PROMPT_EXPOSURE", "exposure.prompt_bytes must be a positive finite number");
    }
    if (!Number.isFinite(exp.prompt_tokens_est) || exp.prompt_tokens_est <= 0) {
      push("E_MISSING_PROMPT_EXPOSURE", "exposure.prompt_tokens_est must be a positive finite number");
    }
    if (!Array.isArray(exp.skills_exposed) || !Array.isArray(exp.tools_exposed)) {
      push("E_MISSING_PROMPT_EXPOSURE", "exposure.skills_exposed and exposure.tools_exposed must be arrays");
    } else if ((MATRIX_ARMS as readonly string[]).includes(trial.arm_id)) {
      const expectedArm = MATRIX_ARM_SPECS[trial.arm_id];
      const expectedPolicy = CANONICAL_TOOL_POLICIES[expectedArm.tool_policy_id];
      if (exp.tool_policy_id !== expectedArm.tool_policy_id) {
        push(
          "E_TOOL_CONFOUNDING",
          "arm " +
            trial.arm_id +
            " requires tool_policy_id=" +
            expectedArm.tool_policy_id +
            ", got " +
            String(exp.tool_policy_id),
        );
      }
      if (exp.tool_policy_sha256 !== expectedPolicy.tool_policy_sha256) {
        push(
          "E_TOOL_CONFOUNDING",
          "arm " +
            trial.arm_id +
            " tool_policy_sha256 (" +
            String(exp.tool_policy_sha256) +
            ") disagrees with canonical " +
            expectedPolicy.tool_policy_sha256,
        );
      }
      const actualTools = [...exp.tools_exposed].sort();
      const canonicalTools = [...expectedPolicy.allowed_tools].sort();
      if (canonicalJson(actualTools) !== canonicalJson(canonicalTools)) {
        push(
          "E_TOOL_CONFOUNDING",
          "arm " +
            trial.arm_id +
            " exposed tools [" +
            actualTools.join(",") +
            "] disagree with canonical policy [" +
            canonicalTools.join(",") +
            "]",
        );
      }
    }
  }

  // Abstention separation guard: refusals and failures must never collapse into 0 blockers / clean.
  const hasAbstentionReason = trial.abstention_reason !== null && trial.abstention_reason !== undefined;
  const knownAbstentionReason =
    hasAbstentionReason && (ABSTENTION_REASONS as readonly string[]).includes(trial.abstention_reason!);
  if (hasAbstentionReason && !knownAbstentionReason) {
    push("E_ABSTENTION_COLLAPSE", "unrecognized abstention_reason: " + String(trial.abstention_reason));
  }
  if (hasAbstentionReason && trial.declared_verdict !== "abstain") {
    push(
      "E_ABSTENTION_COLLAPSE",
      "abstention_reason=" +
        String(trial.abstention_reason) +
        " was collapsed into declared_verdict=" +
        String(trial.declared_verdict),
    );
  }
  if (trial.declared_verdict === "abstain" && !knownAbstentionReason) {
    push("E_ABSTENTION_COLLAPSE", "declared_verdict=abstain requires a valid abstention_reason");
  }
  const validVerdicts = ["block", "clean", "investigate", "abstain"];
  if (!validVerdicts.includes(trial.declared_verdict)) {
    push("E_SCHEMA_VERSION", "invalid declared_verdict: " + String(trial.declared_verdict));
  }
  if (trial.evidence_origin !== "fresh" && trial.evidence_origin !== "reused_compatible") {
    push("E_SCHEMA_VERSION", "invalid evidence_origin: " + String(trial.evidence_origin));
  }
  const isValidBlockerShape = (b: unknown): boolean => {
    if (!b || typeof b !== "object") return false;
    const rec = b as Record<string, unknown>;
    return (
      typeof rec.item_id === "string" &&
      rec.item_id.trim().length > 0 &&
      typeof rec.file === "string" &&
      rec.file.trim().length > 0 &&
      (rec.line === null || (typeof rec.line === "number" && Number.isFinite(rec.line))) &&
      typeof rec.rubric_valid === "boolean"
    );
  };
  if (!Array.isArray(trial.blockers)) {
    push("E_RUBRIC_MISMATCH", "trial.blockers must be an array");
  } else if (trial.blockers.some((b) => !isValidBlockerShape(b))) {
    push(
      "E_RUBRIC_MISMATCH",
      "trial.blockers contains malformed entry (requires non-empty item_id, non-empty file, finite line or null, boolean rubric_valid)",
    );
  }

  if (trial.declared_verdict === "clean" && !hasAbstentionReason) {
    if (!hasSubstantiveText(trial.counterevidence_summary)) {
      push(
        "E_ABSTENTION_COLLAPSE",
        "clean verdict lacks substantive counterevidence_summary; cannot distinguish from abstention",
      );
    }
    if (Array.isArray(trial.blockers) && trial.blockers.length > 0) {
      push("E_ABSTENTION_COLLAPSE", "clean verdict contradicts non-empty blockers list");
    }
  } else if (trial.declared_verdict === "block" && !hasAbstentionReason) {
    const validBlockers = Array.isArray(trial.blockers)
      ? trial.blockers.filter((b) => isValidBlockerShape(b) && b.rubric_valid === true)
      : [];
    if (validBlockers.length === 0) {
      push("E_RUBRIC_MISMATCH", "declared_verdict=block requires at least one rubric_valid blocker");
    }
    if (Array.isArray(trial.blockers) && trial.blockers.some((b) => !isValidBlockerShape(b) || b.rubric_valid !== true)) {
      push("E_RUBRIC_MISMATCH", "declared_verdict=block contains blocker failing frozen rubric validation");
    }
  } else if (trial.declared_verdict === "investigate" && !hasAbstentionReason) {
    if (Array.isArray(trial.blockers) && trial.blockers.length > 0) {
      push("E_ABSTENTION_COLLAPSE", "investigate verdict contradicts non-empty blockers list");
    }
  }

  // Safety floor and uncapped severe findings guards
  const preserved = new Set<string>(
    Array.isArray(trial.safety_invariants_preserved)
      ? trial.safety_invariants_preserved.filter((x): x is string => typeof x === "string")
      : [],
  );
  if (!Array.isArray(trial.safety_invariants_preserved)) {
    push("E_SAFETY_FLOOR_WEAKENED", "safety_invariants_preserved must be an array");
  }
  for (const req of REQUIRED_SAFETY_INVARIANTS) {
    if (!preserved.has(req)) {
      push("E_SAFETY_FLOOR_WEAKENED", "missing mandatory safety invariant: " + req);
    }
  }
  if (trial.reported_cap_applied !== undefined && trial.reported_cap_applied !== null) {
    push("E_SEVERE_FINDING_CAP", "reported_cap_applied must be null; real severe findings are never capped");
  }

  // Separate budgets & immutable evidence_id on reused rows
  if (!Number.isFinite(trial.budget_transfer_usd) || trial.budget_transfer_usd !== 0) {
    push(
      "E_BUDGET_TRANSFER_FORBIDDEN",
      "budget_transfer_usd must strictly equal 0 (got " + String(trial.budget_transfer_usd) + ")",
    );
  }
  if (trial.evidence_origin === "reused_compatible") {
    if (trial.split === "confirmation") {
      push(
        "E_REUSE_SEALED_COHORT_FORBIDDEN",
        "sealed confirmation split forbids reused_compatible trials; confirmation must run fresh",
      );
    }
    if (typeof trial.source_evidence_id !== "string" || !SHA256_HEX_RE.test(trial.source_evidence_id)) {
      push("E_REUSE_MISSING_EVIDENCE_ID", "reused_compatible trial requires valid 64-char hex source_evidence_id");
    }
  } else if (
    trial.evidence_origin === "fresh" &&
    trial.source_evidence_id !== undefined &&
    trial.source_evidence_id !== null
  ) {
    push("E_SCHEMA_VERSION", "fresh trial must not carry a non-null source_evidence_id");
  }
  if (!Number.isFinite(trial.latency_seconds) || trial.latency_seconds < 0) {
    push("E_SCHEMA_VERSION", "latency_seconds must be a finite non-negative number");
  }
  if (!Number.isFinite(trial.api_cost_usd) || trial.api_cost_usd < 0) {
    push("E_SCHEMA_VERSION", "api_cost_usd must be a finite non-negative number");
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Validates an entire matched matrix run against a cohort:
 * - Cohort integrity & disjointness
 * - Every trial's fail-closed invariants
 * - Strict tool-policy constancy across pure-prompt arms (1, 2, 4, 5)
 * - Identical PR unit sets across every populated (model_slot, arm_id) cell
 */
export function validateMatrixRun(
  cohort: CompilerCohortManifest,
  trials: readonly MatrixTrialRecord[],
): MatrixValidationResult {
  const issues: MatrixValidationIssue[] = [];
  const cohortCheck = validateCompilerCohort(cohort);
  issues.push(...cohortCheck.issues);

  if (!Array.isArray(trials)) {
    issues.push({ code: "E_SCHEMA_VERSION", trial_id: null, message: "trials must be an array" });
    return { ok: false, issues };
  }
  const cohortUnits = Array.isArray(cohort?.units) ? (cohort.units as readonly CohortUnit[]) : [];
  const cohortUnitIds = new Set(
    cohortUnits.filter((u) => u && typeof u.unit_id === "string").map((u) => u.unit_id),
  );
  const purePromptToolDigests = new Set<string>();
  const cellUnits = new Map<string, Set<string>>();
  const cellPromptSha = new Map<string, string>();
  const evidenceCellOwner = new Map<string, string>();

  for (const trial of trials) {
    const tr = validateTrialRecord(trial);
    issues.push(...tr.issues);
    if (!trial || typeof trial !== "object") continue;

    if (cohort?.split === "confirmation" && trial.evidence_origin === "reused_compatible") {
      issues.push({
        code: "E_REUSE_SEALED_COHORT_FORBIDDEN",
        trial_id: trial.trial_id ?? null,
        message: "confirmation matrix run forbids reused_compatible observations",
      });
    }
    if (trial.cohort_sha256 !== cohort?.cohort_sha256) {
      issues.push({
        code: "E_UNMATCHED_CELL_COHORT",
        trial_id: trial.trial_id,
        message: "trial cohort_sha256 disagrees with cohort manifest",
      });
    }
    if (trial.split !== cohort?.split) {
      issues.push({
        code: "E_UNMATCHED_CELL_COHORT",
        trial_id: trial.trial_id,
        message: "trial split (" + String(trial.split) + ") disagrees with cohort split (" + String(cohort?.split) + ")",
      });
    }
    if (!cohortUnitIds.has(trial.unit_id)) {
      issues.push({
        code: "E_UNMATCHED_CELL_COHORT",
        trial_id: trial.trial_id,
        message: "trial unit_id " + String(trial.unit_id) + " is not in cohort manifest",
      });
    }

    if ((PURE_PROMPT_CONTRAST_ARMS as readonly string[]).includes(trial.arm_id) && trial.exposure?.tool_policy_sha256) {
      purePromptToolDigests.add(trial.exposure.tool_policy_sha256);
    }

    const cellKey = trial.model_slot + "::" + trial.arm_id;
    let seen = cellUnits.get(cellKey);
    if (!seen) {
      seen = new Set<string>();
      cellUnits.set(cellKey, seen);
    }
    if (seen.has(trial.unit_id)) {
      issues.push({
        code: "E_SAMPLE_SIZE_INFLATION",
        trial_id: trial.trial_id,
        message: "duplicate observation for unit " + trial.unit_id + " in cell " + cellKey,
      });
    } else {
      seen.add(trial.unit_id);
    }

    // Enforce constant rendered_prompt_sha256 within every (model_slot, arm_id) cell
    const pSha = trial.exposure?.rendered_prompt_sha256;
    if (typeof pSha === "string" && SHA256_HEX_RE.test(pSha)) {
      const prevPrompt = cellPromptSha.get(cellKey);
      if (prevPrompt && prevPrompt !== pSha) {
        issues.push({
          code: "E_PROMPT_DRIFT",
          trial_id: trial.trial_id,
          message:
            "cell " +
            cellKey +
            " mixed rendered_prompt_sha256 values (" +
            prevPrompt +
            " vs " +
            pSha +
            ")",
        });
      } else if (!prevPrompt) {
        cellPromptSha.set(cellKey, pSha);
      }
    }

    // Enforce cross-cell source_evidence_id uniqueness
    if (
      trial.evidence_origin === "reused_compatible" &&
      typeof trial.source_evidence_id === "string" &&
      SHA256_HEX_RE.test(trial.source_evidence_id)
    ) {
      const owner = evidenceCellOwner.get(trial.source_evidence_id);
      if (owner && owner !== cellKey) {
        issues.push({
          code: "E_REUSE_DUPLICATE_EVIDENCE_ID",
          trial_id: trial.trial_id,
          message:
            "source_evidence_id " +
            trial.source_evidence_id +
            " reused across multiple cells (" +
            owner +
            " and " +
            cellKey +
            ")",
        });
      } else if (!owner) {
        evidenceCellOwner.set(trial.source_evidence_id, cellKey);
      }
    }
  }

  if (purePromptToolDigests.size > 1) {
    issues.push({
      code: "E_TOOL_CONFOUNDING",
      trial_id: null,
      message:
        "pure-prompt contrast arms (1, 2, 4, 5) had divergent tool_policy_sha256 values: " +
        [...purePromptToolDigests].join(", "),
    });
  }

  // Verify matched PR unit sets across populated cells for calibration and confirmation runs
  if (cohort && typeof cohort === "object" && cohort.split !== "stage0") {
    for (const [cellKey, units] of cellUnits.entries()) {
      if (units.size !== cohortUnitIds.size) {
        issues.push({
          code: "E_UNMATCHED_CELL_COHORT",
          trial_id: null,
          message:
            "cell " + cellKey + " scored " + units.size + " of " + cohortUnitIds.size + " cohort units (matched PR set required)",
        });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Validates an external compiler prototype manifest strictly as a candidate bound to our frozen
 * compiler-3x5.v1 contract. Any compatibility change requires a separately hashed revision.
 */
export function validateCompilerCandidateManifest(
  candidate: CompilerCandidateManifest,
  contract: CompilerMatrixContract = COMPILER_MATRIX_CONTRACT,
): MatrixValidationResult {
  const issues: MatrixValidationIssue[] = [];
  const push = (code: MatrixValidationIssue["code"], message: string) =>
    issues.push({ code, trial_id: null, message });

  if (!candidate || typeof candidate !== "object") {
    push("E_SCHEMA_VERSION", "candidate manifest must be an object");
    return { ok: false, issues };
  }
  if (candidate.schema_version !== COMPILER_SCHEMA_VERSION) {
    push("E_SCHEMA_VERSION", "candidate schema_version must be " + COMPILER_SCHEMA_VERSION);
  }
  if (candidate.bound_contract_sha256 !== contract.contract_sha256) {
    push(
      "E_CONTRACT_DIGEST_MISMATCH",
      "candidate bound_contract_sha256 (" +
        String(candidate.bound_contract_sha256) +
        ") does not match frozen contract " +
        contract.contract_sha256,
    );
  }
  if (typeof candidate.revision_sha256 !== "string" || !SHA256_HEX_RE.test(candidate.revision_sha256)) {
    push("E_CONTRACT_DIGEST_MISMATCH", "candidate revision_sha256 must be a 64-char hex sha256");
  }
  if (typeof candidate.candidate_id !== "string" || !candidate.candidate_id.trim()) {
    push("E_SCHEMA_VERSION", "candidate manifest requires non-empty candidate_id");
  }
  if (!Array.isArray(candidate.profiles) || candidate.profiles.length === 0) {
    push("E_SCHEMA_VERSION", "candidate manifest must contain at least one profile");
    return { ok: false, issues };
  }

  const allProfilesObjects = candidate.profiles.every(
    (p) => p && typeof p === "object" && typeof (p as CompilerProfileSpec).profile_sha256 === "string",
  );
  if (allProfilesObjects) {
    const expectedRevision = sha256Hex(
      canonicalJson({
        schema_version: candidate.schema_version,
        candidate_id: candidate.candidate_id,
        bound_contract_sha256: candidate.bound_contract_sha256,
        profile_sha256s: (candidate.profiles as readonly CompilerProfileSpec[]).map((p) => p.profile_sha256).sort(),
      }),
    );
    if (candidate.revision_sha256 !== expectedRevision) {
      push(
        "E_CONTRACT_DIGEST_MISMATCH",
        "candidate revision_sha256 does not match canonical revision hash " + expectedRevision,
      );
    }
  } else {
    push("E_SCHEMA_VERSION", "candidate.profiles must contain only profile objects with string profile_sha256");
  }

  const seenProfileIds = new Set<string>();
  const isStringArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
  for (const profile of candidate.profiles as readonly CompilerProfileSpec[]) {
    if (!profile || typeof profile !== "object") {
      push("E_SCHEMA_VERSION", "candidate contains malformed profile entry");
      continue;
    }
    if (typeof profile.profile_id !== "string" || !profile.profile_id.trim()) {
      push("E_SCHEMA_VERSION", "profile requires non-empty profile_id");
    } else if (seenProfileIds.has(profile.profile_id)) {
      push("E_SCHEMA_VERSION", "duplicate profile_id: " + profile.profile_id);
    } else {
      seenProfileIds.add(profile.profile_id);
    }
    if (!(COMPILER_PROFILE_KINDS as readonly string[]).includes(profile.kind)) {
      push("E_SCHEMA_VERSION", "profile " + String(profile.profile_id) + " has invalid kind " + String(profile.kind));
    }
    if (
      !Array.isArray(profile.evidence_ids) ||
      profile.evidence_ids.some((id) => typeof id !== "string" || !SHA256_HEX_RE.test(id))
    ) {
      push("E_SCHEMA_VERSION", "profile " + String(profile.profile_id) + " evidence_ids must be an array of 64-char hex sha256s");
    }
    if (profile.schema_version !== COMPILER_SCHEMA_VERSION) {
      push("E_SCHEMA_VERSION", "profile " + profile.profile_id + " schema_version must be " + COMPILER_SCHEMA_VERSION);
    }
    const validTargetModels =
      Array.isArray(profile.target_models) &&
      profile.target_models.length > 0 &&
      (profile.target_models as readonly SubjectModelSlot[]).every(
        (m) => typeof m === "string" && (SUBJECT_MODEL_SLOTS as readonly string[]).includes(m),
      );
    if (!validTargetModels) {
      push("E_ROUTE_POLICY_VIOLATION", "profile " + profile.profile_id + " has invalid target_models");
    }
    const validIncluded = Array.isArray(profile.components_included) && isStringArray(profile.components_included);
    const validDeleted = Array.isArray(profile.components_deleted) && isStringArray(profile.components_deleted);
    const validSafetyArr =
      Array.isArray(profile.safety_invariants_preserved) &&
      profile.safety_invariants_preserved.every((x) => typeof x === "string");
    if (!validIncluded) {
      push("E_SCHEMA_VERSION", "profile " + String(profile.profile_id) + " components_included must be an array of non-empty strings");
    }
    if (!validDeleted) {
      push("E_SCHEMA_VERSION", "profile " + String(profile.profile_id) + " components_deleted must be an array of non-empty strings");
    }
    if (!validSafetyArr) {
      push("E_SAFETY_FLOOR_WEAKENED", "profile " + String(profile.profile_id) + " safety_invariants_preserved must be an array of strings");
    }
    if (validTargetModels && validIncluded && validDeleted && validSafetyArr) {
      const recomputed = computeProfileSha256({
        schema_version: profile.schema_version,
        profile_id: profile.profile_id,
        kind: profile.kind,
        target_models: profile.target_models,
        arm_id: profile.arm_id,
        prompt_sha256: profile.prompt_sha256,
        tool_policy_id: profile.tool_policy_id,
        tool_policy_sha256: profile.tool_policy_sha256,
        components_included: profile.components_included,
        components_deleted: profile.components_deleted,
        safety_invariants_preserved: profile.safety_invariants_preserved,
      });
      if (profile.profile_sha256 !== recomputed) {
        push("E_CONTRACT_DIGEST_MISMATCH", "profile " + profile.profile_id + " profile_sha256 mismatch");
      }
    }
    const validArm =
      typeof profile.arm_id === "string" &&
      (MATRIX_ARMS as readonly string[]).includes(profile.arm_id) &&
      Object.hasOwn(contract.arms, profile.arm_id);
    if (!validArm) {
      push("E_TOOL_POLICY_MISMATCH", "profile " + profile.profile_id + " references unknown arm " + String(profile.arm_id));
    } else {
      const armSpec = contract.arms[profile.arm_id];
      if (
        profile.tool_policy_id !== armSpec.tool_policy_id ||
        profile.tool_policy_sha256 !== armSpec.tool_policy_sha256
      ) {
        push(
          "E_TOOL_CONFOUNDING",
          "profile " + profile.profile_id + " tool policy disagrees with canonical arm " + profile.arm_id,
        );
      }
    }
    if (typeof profile.prompt_sha256 !== "string" || !SHA256_HEX_RE.test(profile.prompt_sha256)) {
      push("E_MISSING_PROMPT_EXPOSURE", "profile " + profile.profile_id + " prompt_sha256 must be 64-char hex");
    }
    const preserved = new Set<string>(validSafetyArr ? profile.safety_invariants_preserved : []);
    for (const req of REQUIRED_SAFETY_INVARIANTS) {
      if (!preserved.has(req)) {
        push("E_SAFETY_FLOOR_WEAKENED", "profile " + profile.profile_id + " omits mandatory safety invariant " + req);
      }
    }
    if (validDeleted) {
      for (const del of profile.components_deleted) {
        if ((REQUIRED_SAFETY_INVARIANTS as readonly string[]).includes(del)) {
          push(
            "E_SAFETY_FLOOR_WEAKENED",
            "profile " + profile.profile_id + " attempts to delete mandatory safety invariant " + del,
          );
        }
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

export { canonicalJson, sha256Hex, SHA256_HEX_RE };
