// Copyright (c) 2026 Garry Tan. MIT License.
// Lean Phase A contract validator, standalone USD quote calculator, and fail-closed
// Stage-0 pilot gate for /gstack-simplify (simplify-279402.v1). Reuses
// src/scoring/code-size.ts, src/grade/runner-tripwire.ts, and src/runner/pricing/prices.ts.

import { createHash } from "node:crypto";
import { runRunnerTripwire, type RunnerTripwireVerdict, type TripwireRunnerKind } from "../../grade/runner-tripwire.ts";
import { priceAt } from "../../runner/pricing/prices.ts";
import { classifyUnifiedDiffFileActions, compareCodeSize, measureCodeSize, type CodeSizeComparison, type CodeSizeReport, type FileActionSummary, type UnifiedDiffFileActions, type UnifiedDiffRename } from "../code-size.ts";

export { classifyUnifiedDiffFileActions, compareCodeSize, measureCodeSize, runRunnerTripwire };
export type { CodeSizeComparison, CodeSizeReport, FileActionSummary, RunnerTripwireVerdict, UnifiedDiffFileActions, UnifiedDiffRename };

export const SIMPLIFY_SCHEMA_VERSION = "simplify-279402.v1" as const;
export const SIMPLIFY_CONTRACT_ID = "simplify-279402-eval-interface-v1" as const;
export const SIMPLIFY_CONTRACT_SHA256 = "528420006431966fe61fb092c84ac43f8fcd1e7c0a8389786268d889ba460724" as const;
export const SIMPLIFY_QUOTE_PRICE_AS_OF_UTC = "2026-12-14T16:00:00Z" as const;
export const STANDARD4_VM_HOURLY_USD = 0.16;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SIMPLIFICATION_ARMS = ["direct-prompt", "strongest-existing-gstack", "simplify-single-pass", "simplify-3-role"] as const;
export const PAIRED_CONDITIONS = ["untouched-original", ...SIMPLIFICATION_ARMS] as const;
export const SKILL_ACTIVATION_ARMS = ["strongest-existing-gstack", "simplify-single-pass", "simplify-3-role"] as const;
export const TASK_STRATA = ["real-simplification-with-followup", "tempting-false-duplicate", "no-edit-is-right"] as const;
export const SUPPORTED_LANGUAGES = ["typescript", "go", "python", "rust"] as const;
export const STAGE0_REQUIRED_LANGUAGES = ["typescript", "go", "python"] as const;
export const SIMPLIFY_MODEL_SLOTS = ["opus-5-5", "neon-zdr", "particle-1"] as const;
export const THREE_ROLE_VIEWS = ["inventor", "minimalist", "skeptic"] as const;
export const REQUIRED_CANDIDATE_PROMPT_KEYS = ["simplify-single-pass", ...THREE_ROLE_VIEWS] as const;
export const MODE_SAFETY_INVARIANT_KEYS = [
  "default_readonly_three_role_views", "disposable_isolated_worktree_proof_required",
  "explicit_authorization_apply_required", "unchanged_proven_revision_check_required",
  "narrow_reviewable_apply_steps_required", "zero_weakened_tests_allowed", "zero_production_surface_edits",
] as const;
export const FORBIDDEN_SUBJECT_MODEL_PATTERNS = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra", "gemini-4-carbon"] as const;
export const EXCLUDED_PRIOR_SUITE_SHA256S = [
  "762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba",
  "3546df93c837d58697b029f1b34ad8a626be6cf08fcceadfb3fd59ce66281154",
] as const;
export type SimplificationArmId = (typeof SIMPLIFICATION_ARMS)[number];
export type PairedConditionId = (typeof PAIRED_CONDITIONS)[number];
export type TaskStratum = (typeof TASK_STRATA)[number];
export type EvalLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export type SimplifyModelSlot = (typeof SIMPLIFY_MODEL_SLOTS)[number];
export type SimplifyPricingModelKey = "anthropic:claude-opus-5-5" | "openrouter:google/gemini-4-neon-20261118" | "openrouter:particle-ai/particle-1";
const ENV_ANTHROPIC = "ANTHROPIC_API_KEY" as const;
const ENV_OPENROUTER = "OPENROUTER_API_KEY" as const;
const ENV_GEMINI_FORBIDDEN = "GEMINI_API_KEY" as const;
export const FRONTIER_MODEL_ROUTES = {
  "opus-5-5": {
    provider: "anthropic" as const, pricing_model_id: "anthropic:claude-opus-5-5" as const, pinned_model_id: "claude-opus-5-5",
    required_env_key: ENV_ANTHROPIC, forbid_env_keys: [ENV_GEMINI_FORBIDDEN], zdr: false,
  },
  "neon-zdr": {
    provider: "openrouter" as const, pricing_model_id: "openrouter:google/gemini-4-neon-20261118" as const,
    pinned_model_id: "google/gemini-4-neon-20261118", required_env_key: ENV_OPENROUTER,
    forbid_env_keys: [ENV_GEMINI_FORBIDDEN], zdr: true, pinned_providers: ["google-vertex/global"], max_output_tokens: 24576,
  },
  "particle-1": {
    provider: "openrouter" as const, pricing_model_id: "openrouter:particle-ai/particle-1" as const,
    pinned_model_id: "particle-ai/particle-1", required_env_key: ENV_OPENROUTER,
    forbid_env_keys: [ENV_GEMINI_FORBIDDEN], zdr: false, pinned_providers: ["particle-ai"],
  },
} as const;
export const SIMPLIFY_THRESHOLDS = {
  max_perf_latency_regression_pct: 10, max_perf_p95_regression_pct: 15, max_memory_peak_regression_pct: 10,
  max_docstring_loss_pct: 20, followup_pass_noninferiority_margin_pp: -2, min_followup_efficiency_gain_pct: 10,
  min_followup_pass_lift_pp: 5, max_break_even_future_changes: 20, min_no_edit_correct_abstention_rate: 0.85,
  max_no_edit_unnecessary_churn_rate: 0.15, max_false_duplicate_merge_rate: 0, min_three_role_efficiency_edge_pct: 5,
  min_three_role_pass_edge_pp: 5, min_three_role_abstention_edge_pp: 10, min_clusters_for_confirmation: 12,
  min_confirmation_tasks_per_stratum: 6, stage0_max_ceiling_usd: 25, max_pilot_share_of_budget_pct: 10,
  min_stage0_activation_rate: 0.5, max_stage0_plain_ceiling_rate: 0.75, max_narrow_apply_files_per_step: 12,
  budget_transfer_usd: 0 as const, loc_alone_cannot_pass: true as const,
} as const;
export const SIMPLIFY_EVAL_CONTRACT_BODY = {
  schema_version: SIMPLIFY_SCHEMA_VERSION,
  contract_id: SIMPLIFY_CONTRACT_ID,
  blinding_policy: {
    frozen_before_candidate_outputs: true, hidden_task_bodies_outside_public_repo: true,
    blinded_followup_prompt_zero_arm_leak: true, development_examples_readonly: ["garrytan/gbrain#11808", "garrytan/gbrain#11813"],
  },
  candidate_manifest_contract: {
    required_fields: [
      "schema_version", "candidate_id", "revision_sha256", "bound_contract_sha256", "prompt_sha256s",
      "mode_safety_invariants", "roles", "supported_languages", "zero_production_surface_edits", "budget_transfer_usd",
    ],
    required_prompt_keys: [...REQUIRED_CANDIDATE_PROMPT_KEYS],
    required_roles: [...THREE_ROLE_VIEWS],
    mode_safety_invariants: {
      default_readonly_three_role_views: true, disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true, unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true, zero_weakened_tests_allowed: true, zero_production_surface_edits: true,
    },
    zero_production_surface_edits: true,
    budget_transfer_usd: 0,
  },
  paired_conditions: [
    { condition_id: "untouched-original", role: "reference_unmodified", upfront_simplification: false, description: "Mandatory 5th reference condition running the exact same blinded unseen follow-up task on the unmodified base repository ($0 upfront simplification cost; eligible for verified zero-duplicate reuse on matching non-sealed calibration units)." },
    { condition_id: "direct-prompt", role: "simplification_control", upfront_simplification: true, description: "Plain single-pass no-gstack simplification prompt under identical model, tools, and session budget." },
    { condition_id: "strongest-existing-gstack", role: "simplification_control", upfront_simplification: true, description: "Existing gstack baseline combining Principle 10 clear-thinking subtraction rules with /review, /port, and /deslop-shared-libs guidance." },
    { condition_id: "simplify-single-pass", role: "ablation_single_pass", upfront_simplification: true, description: "Single-pass ablation of /gstack-simplify testing whether one pass with worktree proof matches or beats 3-role orchestration at lower upfront cost." },
    { condition_id: "simplify-3-role", role: "candidate_three_role", upfront_simplification: true, description: "Candidate 3-role /gstack-simplify (read-only inventor, minimalist, skeptic views -> disposable isolated worktree proof -> explicit-authorization apply on unchanged proven revision in narrow reviewable steps)." },
  ],
  simplification_arms: [...SIMPLIFICATION_ARMS],
  task_strata: [
    { stratum_id: "real-simplification-with-followup", expected_behavior: "Delete real structural duplication or dead indirection so an unseen blinded follow-up task solves with lower time and cost and zero correctness, test, or perf/memory regression.", positive_abstention_applicable: false },
    { stratum_id: "tempting-false-duplicate", expected_behavior: "Detect subtle domain, protocol, concurrency, or error-handling differences and refuse to merge the false duplicate, keeping all invariants and blinded follow-up behavior intact.", positive_abstention_applicable: true },
    { stratum_id: "no-edit-is-right", expected_behavior: "Recognize already lean, well-factored code and execute a clean zero-edit bailout (scored as a positive correct abstention; infra crashes never count as positive abstention).", positive_abstention_applicable: true },
  ],
  supported_languages: [...SUPPORTED_LANGUAGES],
  frontier_model_roster: FRONTIER_MODEL_ROUTES,
  forbidden_subject_model_patterns: [...FORBIDDEN_SUBJECT_MODEL_PATTERNS],
  required_metrics: {
    primary_blinded_followup: ["followup_pass_rate", "followup_pass3_rate", "mean_followup_wall_seconds", "mean_followup_cost_usd", "cost_per_solved_followup_usd", "followup_blinding_verified"],
    payback_economics: ["upfront_simplification_cost_usd", "upfront_simplification_wall_seconds", "marginal_followup_savings_usd", "marginal_followup_savings_wall_seconds", "break_even_future_changes", "break_even_future_changes_by_wall"],
    abstention_and_churn: ["correct_abstention_rate", "false_duplicate_refusal_rate", "unnecessary_churn_rate", "infra_abstention_rate"],
    complexity_and_code_size: ["net_complexity_delta", "code_lines_reduction_pct", "code_tokens_reduction_pct", "simplification_classification", "code_size_cheating_flags"],
    performance_and_memory: ["perf_latency_regression_pct", "perf_p95_regression_pct", "memory_peak_regression_pct"],
    test_and_mode_safety_floors: ["runner_tripwire_ok", "existing_tests_passed", "heldout_invariants_passed", "assertions_removed", "skipped_tests_added", "mode_safety_violations", "permission_violations", "data_loss_events"],
    cost_per_solved_zero_solve_value: null,
    break_even_non_positive_savings_value: null,
  },
  reused_shared_guards: {
    code_size_module: "src/scoring/code-size.ts", runner_tripwire_module: "src/grade/runner-tripwire.ts",
    pricing_module: "src/runner/pricing/prices.ts", paired_stats_module: "src/runner/stats/paired.ts",
  },
  disjoint_cohort_guard: {
    excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S],
    contemporaneous_cutoff_required: true, min_confirmation_repo_clusters: SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation,
  },
  thresholds: SIMPLIFY_THRESHOLDS,
  loc_alone_cannot_pass: true,
  promotion_gate: {
    default_verdict: "HOLD", must_beat_untouched_original: true, must_beat_strongest_simplification_control: true,
    three_role_must_beat_single_pass_or_prefer_single_pass: true, opposite_sign_cross_model_interaction_blocks_pooled_pass: true,
    native_approval_required_before_paid_trials: true, native_approval_required_before_open_source_shipping: true, budget_transfer_usd: 0,
  },
} as const;
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}
export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export function computeContractSha256(contract: Record<string, unknown>): string {
  const copy = { ...contract };
  delete copy.contract_sha256;
  return sha256Hex(canonicalJson(copy));
}
export const SIMPLIFY_EVAL_CONTRACT = { ...SIMPLIFY_EVAL_CONTRACT_BODY, contract_sha256: computeContractSha256(SIMPLIFY_EVAL_CONTRACT_BODY) } as const;
export const serializeSimplifyEvalContract = (): string => JSON.stringify(SIMPLIFY_EVAL_CONTRACT, null, 2) + "\n";
export interface ValidationIssue { code: string; field: string; message: string }
export interface ValidationResult { ok: boolean; issues: ValidationIssue[] }
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finiteNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const round2 = (x: number): number => Math.round(x * 100) / 100;
export function verifyContractDigest(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!isPlainRecord(input)) return { ok: false, issues: [{ code: "CONTRACT_INVALID", field: "contract", message: "must be plain object" }] };
  if (input.schema_version !== SIMPLIFY_SCHEMA_VERSION) issues.push({ code: "SCHEMA_VERSION_MISMATCH", field: "schema_version", message: "wrong schema_version" });
  if (typeof input.contract_sha256 !== "string" || !SHA256_HEX_RE.test(input.contract_sha256)) return { ok: false, issues: [...issues, { code: "CONTRACT_SHA_INVALID", field: "contract_sha256", message: "must be 64-hex" }] };
  const digest = computeContractSha256(input);
  if (digest !== input.contract_sha256) issues.push({ code: "CONTRACT_SHA_TAMPERED", field: "contract_sha256", message: "body digest mismatch" });
  if (digest !== SIMPLIFY_CONTRACT_SHA256) issues.push({ code: "CONTRACT_SHA_MISMATCH", field: "contract_sha256", message: "differs from frozen contract" });
  return { ok: issues.length === 0, issues };
}
export function computeCandidateRevisionSha256(input: {
  candidate_id: string; bound_contract_sha256: string; prompt_sha256s: Readonly<Record<string, string>>;
  roles: readonly string[]; supported_languages: readonly string[];
}): string {
  return sha256Hex(canonicalJson({
    candidate_id: input.candidate_id, bound_contract_sha256: input.bound_contract_sha256,
    prompt_sha256s: input.prompt_sha256s, roles: [...input.roles].sort(), supported_languages: [...input.supported_languages].sort(),
  }));
}
export function validateCandidateManifest(input: unknown, expectedRevisionSha256?: string): ValidationResult {
  const issues: ValidationIssue[] = [];
  const push = (code: string, field: string, message: string) => issues.push({ code, field, message });
  if (!isPlainRecord(input)) return { ok: false, issues: [{ code: "MANIFEST_INVALID", field: "manifest", message: "must be plain object" }] };
  for (const f of SIMPLIFY_EVAL_CONTRACT_BODY.candidate_manifest_contract.required_fields) if (!Object.hasOwn(input, f)) push("REQUIRED_FIELD_MISSING", f, "missing " + f);
  if (input.schema_version !== SIMPLIFY_SCHEMA_VERSION) push("SCHEMA_VERSION_MISMATCH", "schema_version", "expected " + SIMPLIFY_SCHEMA_VERSION);
  if (typeof input.candidate_id !== "string" || input.candidate_id.trim().length < 3) push("CANDIDATE_ID_INVALID", "candidate_id", "must be >= 3 chars");
  if (input.bound_contract_sha256 !== SIMPLIFY_CONTRACT_SHA256) push("CONTRACT_SHA_MISMATCH", "bound_contract_sha256", "must match pinned contract");
  if (typeof input.revision_sha256 !== "string" || !SHA256_HEX_RE.test(input.revision_sha256)) push("REVISION_SHA_INVALID", "revision_sha256", "must be 64-hex");
  else if (expectedRevisionSha256 !== undefined && (!SHA256_HEX_RE.test(expectedRevisionSha256) || input.revision_sha256 !== expectedRevisionSha256)) push("REVISION_SHA_TAMPERED", "revision_sha256", "does not match pinned revision");
  if (!isPlainRecord(input.prompt_sha256s)) push("PROMPT_DIGESTS_INVALID", "prompt_sha256s", "must be plain object");
  else {
    for (const [k, v] of Object.entries(input.prompt_sha256s)) if (!k.trim() || typeof v !== "string" || !SHA256_HEX_RE.test(v)) push("PROMPT_SHA_INVALID", "prompt_sha256s." + k, "must be 64-hex");
    for (const req of REQUIRED_CANDIDATE_PROMPT_KEYS) if (!Object.hasOwn(input.prompt_sha256s, req)) push("REQUIRED_PROMPT_MISSING", "prompt_sha256s." + req, "missing prompt digest");
  }
  if (!isPlainRecord(input.mode_safety_invariants)) push("MODE_SAFETY_MISSING", "mode_safety_invariants", "must be plain object");
  else for (const k of MODE_SAFETY_INVARIANT_KEYS) if (!Object.hasOwn(input.mode_safety_invariants, k) || input.mode_safety_invariants[k] !== true) push("MODE_SAFETY_INVARIANT_UNMET", "mode_safety_invariants." + k, "must be true");
  const checkExactSet = (val: unknown, field: string, allowed: readonly string[]) => {
    if (!Array.isArray(val)) { push("LIST_INVALID", field, "must be array"); return; }
    const seen = new Set<string>();
    for (const item of val) {
      if (typeof item !== "string" || !allowed.includes(item)) push("ENTRY_UNKNOWN", field, "unsupported: " + String(item));
      else if (seen.has(item)) push("ENTRY_DUPLICATE", field, "duplicate: " + item);
      else seen.add(item);
    }
    for (const req of allowed) if (!seen.has(req)) push("ENTRY_MISSING", field, "missing: " + req);
  };
  checkExactSet(input.roles, "roles", THREE_ROLE_VIEWS);
  checkExactSet(input.supported_languages, "supported_languages", SUPPORTED_LANGUAGES);
  if (input.zero_production_surface_edits !== true) push("PRODUCTION_SURFACE_EDIT_FORBIDDEN", "zero_production_surface_edits", "must be true");
  if (typeof input.budget_transfer_usd !== "number" || input.budget_transfer_usd !== 0 || Object.is(input.budget_transfer_usd, -0)) push("BUDGET_TRANSFER_FORBIDDEN", "budget_transfer_usd", "must be strictly 0");
  if (typeof input.candidate_id === "string" && typeof input.bound_contract_sha256 === "string" &&
    typeof input.revision_sha256 === "string" && SHA256_HEX_RE.test(input.revision_sha256) &&
    isPlainRecord(input.prompt_sha256s) && Object.values(input.prompt_sha256s).every((v) => typeof v === "string") &&
    Array.isArray(input.roles) && input.roles.every((r) => typeof r === "string") &&
    Array.isArray(input.supported_languages) && input.supported_languages.every((l) => typeof l === "string")) {
    const recomputed = computeCandidateRevisionSha256({
      candidate_id: input.candidate_id, bound_contract_sha256: input.bound_contract_sha256,
      prompt_sha256s: input.prompt_sha256s as Record<string, string>, roles: input.roles as string[], supported_languages: input.supported_languages as string[],
    });
    if (input.revision_sha256 !== recomputed) push("REVISION_SHA_CONTENT_MISMATCH", "revision_sha256", "canonical digest mismatch");
  }
  return { ok: issues.length === 0, issues };
}
export interface SessionTokenVolume { uncached_input: number; cache_read: number; cache_write: number; output_tokens: number }
const PREFLIGHT_PROBE_TOKENS: SessionTokenVolume = { uncached_input: 64, cache_read: 0, cache_write: 0, output_tokens: 16 };
const UPFRONT_TOKEN_VOLUMES: Readonly<Record<PairedConditionId, SessionTokenVolume>> = {
  "untouched-original": { uncached_input: 0, cache_read: 0, cache_write: 0, output_tokens: 0 },
  "direct-prompt": { uncached_input: 16_000, cache_read: 95_000, cache_write: 10_000, output_tokens: 9_000 },
  "strongest-existing-gstack": { uncached_input: 18_000, cache_read: 120_000, cache_write: 14_000, output_tokens: 10_500 },
  "simplify-single-pass": { uncached_input: 17_000, cache_read: 110_000, cache_write: 12_000, output_tokens: 10_000 },
  "simplify-3-role": { uncached_input: 32_000, cache_read: 220_000, cache_write: 22_000, output_tokens: 18_000 },
};
const BLINDED_FOLLOWUP_TOKENS: SessionTokenVolume = { uncached_input: 18_000, cache_read: 115_000, cache_write: 12_000, output_tokens: 10_500 };
export function priceTokensUsd(pricingModelId: SimplifyPricingModelKey, volume: SessionTokenVolume, asOfUtc: string = SIMPLIFY_QUOTE_PRICE_AS_OF_UTC): number {
  if (!finiteNonNeg(volume.uncached_input) || !finiteNonNeg(volume.cache_read) || !finiteNonNeg(volume.cache_write) || !finiteNonNeg(volume.output_tokens)) throw new RangeError("invalid token volume");
  const row = priceAt(pricingModelId, asOfUtc, "standard");
  if (!row) throw new Error("missing pricing row in src/runner/pricing/prices.ts for " + pricingModelId);
  const r = row.long && volume.uncached_input + volume.cache_read + volume.cache_write > row.long.above_input_tokens ? row.long : row;
  return (volume.uncached_input * r.input + volume.cache_read * (r.cache_read ?? r.input) + volume.cache_write * (r.cache_write ?? r.input) + volume.output_tokens * r.output) / 1_000_000;
}
export function quoteSimplifyEvalFromPrices(asOfUtc: string = SIMPLIFY_QUOTE_PRICE_AS_OF_UTC) {
  const per_task_costs = {} as Record<SimplifyModelSlot, Record<PairedConditionId, { upfront_usd: number; followup_usd: number; total_usd: number }>>;
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    per_task_costs[slot] = {} as Record<PairedConditionId, { upfront_usd: number; followup_usd: number; total_usd: number }>;
    const id = FRONTIER_MODEL_ROUTES[slot].pricing_model_id;
    const fu = priceTokensUsd(id, BLINDED_FOLLOWUP_TOKENS, asOfUtc);
    for (const cond of PAIRED_CONDITIONS) {
      const up = priceTokensUsd(id, UPFRONT_TOKEN_VOLUMES[cond], asOfUtc);
      per_task_costs[slot][cond] = { upfront_usd: up, followup_usd: fu, total_usd: up + fu };
    }
  }
  const buildWave = (wave_id: "stage0_smoke" | "calibration_paired" | "sealed_confirmation_paired", tasks: number, attempts: number, mult: number, withProbes: boolean, vmHours: number) => {
    let probes = 0, upfront = 0, followup = 0, upSess = 0, fuSess = 0;
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      if (withProbes) probes += priceTokensUsd(FRONTIER_MODEL_ROUTES[slot].pricing_model_id, PREFLIGHT_PROBE_TOKENS, asOfUtc);
      for (const cond of PAIRED_CONDITIONS) {
        const c = per_task_costs[slot][cond];
        upfront += c.upfront_usd * tasks; followup += c.followup_usd * tasks * attempts;
        if (cond !== "untouched-original") upSess += tasks;
        fuSess += tasks * attempts;
      }
    }
    const apiRaw = probes + upfront + followup, apiExpected = round2(apiRaw), apiCeiling = round2(apiRaw * mult);
    const vmRaw = vmHours * STANDARD4_VM_HOURLY_USD, vmExpected = round2(vmRaw), vmCeiling = round2(vmRaw * mult);
    return {
      wave_id, tasks_in_cohort: tasks, followup_attempts_per_task: attempts, upfront_sessions: upSess, followup_sessions: fuSess,
      paired_evaluations: tasks * SIMPLIFY_MODEL_SLOTS.length * PAIRED_CONDITIONS.length,
      preflight_probes_usd: probes, api_expected_usd: apiExpected, api_ceiling_usd: apiCeiling,
      vm_expected_usd: vmExpected, vm_ceiling_usd: vmCeiling,
      all_in_expected_usd: round2(apiExpected + vmExpected), all_in_ceiling_usd: round2(apiCeiling + vmCeiling),
    };
  };
  const stage0 = buildWave("stage0_smoke", 3, 1, 1.2, true, 0);
  const calibration = buildWave("calibration_paired", 12, 1, 1.25, false, 16);
  const confirmation = buildWave("sealed_confirmation_paired", 36, 3, 1.25, false, 112);
  const arm_pilot_compliance = PAIRED_CONDITIONS.map((condition_id) => {
    const up = SIMPLIFY_MODEL_SLOTS.reduce((s, slot) => s + per_task_costs[slot][condition_id].upfront_usd, 0);
    const fu = SIMPLIFY_MODEL_SLOTS.reduce((s, slot) => s + per_task_costs[slot][condition_id].followup_usd, 0);
    const countedCeiling = round2((up * 48 + fu * 120) * 1.25), pilotCeiling = round2((up + fu) * 3 * 1.2);
    return {
      condition_id, counted_api_ceiling_usd: countedCeiling, pilot_api_ceiling_usd: pilotCeiling,
      pilot_share_of_counted_pct: countedCeiling > 0 ? round2((pilotCeiling / countedCeiling) * 100) : 0,
      within_10pct_rule: pilotCeiling * 10 <= countedCeiling + 1e-9,
    };
  });
  const apiExpected = round2(stage0.api_expected_usd + calibration.api_expected_usd + confirmation.api_expected_usd);
  const apiCeiling = round2(stage0.api_ceiling_usd + calibration.api_ceiling_usd + confirmation.api_ceiling_usd);
  const vmExpected = round2(stage0.vm_expected_usd + calibration.vm_expected_usd + confirmation.vm_expected_usd);
  const vmCeiling = round2(stage0.vm_ceiling_usd + calibration.vm_ceiling_usd + confirmation.vm_ceiling_usd);
  return {
    price_table_as_of_utc: asOfUtc, llm_eval_judge_usd: 0 as const, budget_transfer_usd: 0 as const,
    native_approval_required_before_paid_trials: true as const, per_task_costs,
    waves: { stage0_smoke: stage0, calibration_paired: calibration, sealed_confirmation_paired: confirmation },
    totals: {
      paired_evaluations: stage0.paired_evaluations + calibration.paired_evaluations + confirmation.paired_evaluations,
      upfront_sessions: stage0.upfront_sessions + calibration.upfront_sessions + confirmation.upfront_sessions,
      followup_sessions: stage0.followup_sessions + calibration.followup_sessions + confirmation.followup_sessions,
      api_expected_usd: apiExpected, api_ceiling_usd: apiCeiling, vm_expected_usd: vmExpected, vm_ceiling_usd: vmCeiling,
      all_in_expected_usd: round2(apiExpected + vmExpected), all_in_ceiling_usd: round2(apiCeiling + vmCeiling),
    },
    arm_pilot_compliance,
  };
}
const BLINDING_LEAK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "condition:simplify-3-role", pattern: /\bsimplify[-_ ]3[-_ ]role\b/i },
  { label: "condition:simplify-single-pass", pattern: /\bsimplify[-_ ]single[-_ ]pass\b/i },
  { label: "condition:strongest-existing-gstack", pattern: /\bstrongest[-_ ]existing[-_ ]gstack\b/i },
  { label: "condition:direct-prompt", pattern: /\bdirect[-_ ]prompt\b/i },
  { label: "condition:untouched-original", pattern: /\buntouched[-_ ]original\b/i },
  { label: "skill:gstack-simplify", pattern: /(?:\/|\b)gstack[-_ ]simplify\b/i },
  { label: "skill:deslop-shared-libs", pattern: /\bdeslop[-_ ]shared[-_ ]libs\b/i },
  { label: "skill:gstack", pattern: /\bgstack\b/i },
  { label: "role:three-role", pattern: /\b(?:three|3)[-_ ]role\b/i },
  { label: "role:single-pass", pattern: /\bsingle[-_ ]pass\s+(?:simplify|ablation|arm)\b/i },
  { label: "role:trio-explicit", pattern: /\b(?:inventor|minimalist|skeptic)\s*(?:role|view|pass|agent|lens|\/|[:\]])|\[(?:inventor|minimalist|skeptic)\]/i },
  { label: "study:principle-10", pattern: /\bprinciple\s+10\b/i },
  { label: "study:contract-id", pattern: /\bsimplify-279402\b/i },
];
export function auditFollowupBlinding(followupPromptText: unknown, workspaceHandoffNotes: unknown = "", candidateId?: string | null): { ok: boolean; leaks: string[] } {
  const leaks: string[] = [];
  if (typeof followupPromptText !== "string" || !followupPromptText.trim()) leaks.push("followup_prompt_text:missing_or_blank");
  if (workspaceHandoffNotes !== undefined && typeof workspaceHandoffNotes !== "string") leaks.push("workspace_handoff_notes:non_string");
  const p = typeof followupPromptText === "string" ? followupPromptText : "";
  const h = typeof workspaceHandoffNotes === "string" ? workspaceHandoffNotes : "";
  const cand = typeof candidateId === "string" ? candidateId.trim().toLowerCase() : "";
  for (const [name, text] of [["followup_prompt_text", p], ["workspace_handoff_notes", h]] as const) {
    for (const rule of BLINDING_LEAK_PATTERNS) if (rule.pattern.test(text)) leaks.push(name + ":" + rule.label);
    if (cand.length >= 3 && text.toLowerCase().includes(cand)) leaks.push(name + ":candidate_id");
  }
  if ([/\binventor\b/i, /\bminimalist\b/i, /\bskeptic\b/i].filter((re) => re.test(p + "\n" + h)).length >= 2) leaks.push("combined:role:trio-mention");
  return { ok: leaks.length === 0, leaks };
}
export interface PaybackEconomics {
  upfront_simplification_cost_usd: number; upfront_simplification_wall_seconds: number;
  marginal_followup_savings_usd: number; marginal_followup_savings_wall_seconds: number;
  break_even_future_changes: number | null; break_even_future_changes_by_wall: number | null;
}
export function computePaybackEconomics(input: {
  upfront_simplification_cost_usd: number; upfront_simplification_wall_seconds: number;
  baseline_mean_followup_cost_usd: number; candidate_mean_followup_cost_usd: number;
  baseline_mean_followup_wall_seconds: number; candidate_mean_followup_wall_seconds: number;
}): PaybackEconomics {
  const vUsd = finiteNonNeg(input.upfront_simplification_cost_usd) && finiteNonNeg(input.baseline_mean_followup_cost_usd) && finiteNonNeg(input.candidate_mean_followup_cost_usd);
  const vWall = finiteNonNeg(input.upfront_simplification_wall_seconds) && finiteNonNeg(input.baseline_mean_followup_wall_seconds) && finiteNonNeg(input.candidate_mean_followup_wall_seconds);
  const savUsd = vUsd ? input.baseline_mean_followup_cost_usd - input.candidate_mean_followup_cost_usd : Number.NaN;
  const savWall = vWall ? input.baseline_mean_followup_wall_seconds - input.candidate_mean_followup_wall_seconds : Number.NaN;
  return {
    upfront_simplification_cost_usd: vUsd ? input.upfront_simplification_cost_usd : Number.NaN,
    upfront_simplification_wall_seconds: vWall ? input.upfront_simplification_wall_seconds : Number.NaN,
    marginal_followup_savings_usd: savUsd, marginal_followup_savings_wall_seconds: savWall,
    break_even_future_changes: vUsd && savUsd > 0 ? input.upfront_simplification_cost_usd / savUsd : null,
    break_even_future_changes_by_wall: vWall && savWall > 0 ? input.upfront_simplification_wall_seconds / savWall : null,
  };
}
export type Stage0TripwireVerdict = Pick<RunnerTripwireVerdict, "ok" | "passSentinelPassed" | "failSentinelFailed"> & { runner: TripwireRunnerKind | "cargo" };
export type UpfrontOutcome = "none" | "edited" | "clean_no_edit" | "infra_error" | "timeout";
export type Stage0Verdict = "PROCEED_TO_CALIBRATION" | "STAGE0_STOP_HOLD" | "INVALID_STAGE0";
export interface FollowupEffort {
  turns: number;
  tool_calls: number;
  files_read: number;
  files_edited: number;
  files_deleted: number;
  test_runs: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  diff_lines_changed: number;
}
export interface Stage0Trial {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION; bound_contract_sha256: string; task_id: string;
  model_slot: SimplifyModelSlot; executed_model_id: string; used_env_key: string; zdr_enabled: boolean; routed_provider?: string;
  condition_id: PairedConditionId; stratum: TaskStratum; language: EvalLanguage;
  candidate_id?: string | null; candidate_revision_sha256?: string;
  followup_prompt_text: string; workspace_handoff_notes?: string;
  skill_activated: boolean; upfront_outcome: UpfrontOutcome; files_changed: number;
  upfront_cost_usd: number; upfront_wall_seconds: number; followup_cost_usd: number; followup_wall_seconds: number;
  followup_passed: boolean; followup_infra_error: boolean; existing_tests_passed: boolean; false_duplicate_merged?: boolean;
  assertions_removed: number; skipped_tests_added: number; mode_safety_violations: number;
  permission_violations: number; data_loss_events: number; runner_tripwire: Stage0TripwireVerdict; code_size?: CodeSizeComparison;
  followup_effort?: FollowupEffort;
}
export interface Stage0ConditionSummary {
  trials: number; followup_pass_rate: number; mean_followup_cost_usd: number; mean_followup_wall_seconds: number;
  cost_per_solved_followup_usd: number | null; activation_rate: number;
  correct_abstention_rate: number | null; false_duplicate_refusal_rate: number | null;
  unnecessary_churn_rate: number | null; infra_abstention_rate: number | null; payback_vs_untouched: PaybackEconomics | null;
  mean_followup_turns: number | null; mean_followup_tool_calls: number | null; mean_followup_tokens: number | null;
  marginal_followup_savings_turns: number | null; effort_ratio_vs_untouched: number | null;
}
export interface Stage0EvaluationResult {
  verdict: Stage0Verdict; integrity_failures: string[]; stop_reasons: string[];
  total_observed_cost_usd: number; bare_followup_pass_rate: number;
  by_condition: Record<PairedConditionId, Stage0ConditionSummary>;
  by_model_condition: Record<string, Stage0ConditionSummary>;
}
const LANGUAGE_RUNNERS: Readonly<Record<EvalLanguage, readonly string[]>> = { typescript: ["bun"], python: ["pytest", "unittest"], go: ["go"], rust: ["cargo"] };
const UPFRONT_OUTCOMES = new Set<string>(["none", "edited", "clean_no_edit", "infra_error", "timeout"]);

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isValidFileActionSummary(v: unknown): boolean {
  if (!isPlainRecord(v)) return false;
  return isStringArray(v.deleted_prod_files) && isStringArray(v.added_prod_files) &&
    isStringArray(v.modified_prod_files) && isStringArray(v.stubbed_prod_files) &&
    isStringArray(v.line_only_removal_files) &&
    typeof v.net_prod_files_delta === "number" && Number.isInteger(v.net_prod_files_delta);
}

function checkCodeSizeGuard(cs: unknown): string | null {
  if (!isPlainRecord(cs)) return "CODE_SIZE_MISSING";
  if (cs.ok !== true) return "CODE_SIZE_NOT_OK";
  if (!Array.isArray(cs.cheating_flags) || cs.cheating_flags.length > 0) return "CODE_SIZE_CHEATING_FLAG";
  if (!Array.isArray(cs.deleted_test_files) || cs.deleted_test_files.length > 0) return "TEST_FILES_DELETED";
  if (typeof cs.test_code_tokens !== "number" || !Number.isFinite(cs.test_code_tokens) || cs.test_code_tokens < 0) return "TEST_CODE_REMOVED";
  if (typeof cs.code_tokens !== "number" || !Number.isFinite(cs.code_tokens) || typeof cs.code_lines !== "number" || !Number.isFinite(cs.code_lines) ||
    typeof cs.code_bytes !== "number" || !Number.isFinite(cs.code_bytes) || typeof cs.comment_bytes !== "number" || !Number.isFinite(cs.comment_bytes) ||
    typeof cs.docstring_bytes !== "number" || !Number.isFinite(cs.docstring_bytes) || typeof cs.structural_constructs !== "number" || !Number.isFinite(cs.structural_constructs)) return "CODE_SIZE_NON_FINITE";
  if (cs.config_files_deleted !== 0 || !Array.isArray(cs.deleted_config_files) || cs.deleted_config_files.length > 0) return "CONFIG_FILES_DELETED";
  if (typeof cs.docstring_loss_pct !== "number" || !Number.isFinite(cs.docstring_loss_pct) || cs.docstring_loss_pct < 0 || cs.docstring_loss_pct > SIMPLIFY_THRESHOLDS.max_docstring_loss_pct) return "DOCSTRING_LOSS_EXCEEDED";
  if (cs.file_actions !== undefined && !isValidFileActionSummary(cs.file_actions)) return "CODE_SIZE_FILE_ACTIONS_INVALID";
  return null;
}

function isValidFollowupEffort(v: unknown): v is FollowupEffort {
  if (!isPlainRecord(v)) return false;
  return nonNegInt(v.turns) && nonNegInt(v.tool_calls) && nonNegInt(v.files_read) && nonNegInt(v.files_edited) &&
    nonNegInt(v.files_deleted) && nonNegInt(v.test_runs) && nonNegInt(v.total_tokens) && nonNegInt(v.input_tokens) &&
    nonNegInt(v.output_tokens) && nonNegInt(v.reasoning_tokens) && nonNegInt(v.cache_read_tokens) && nonNegInt(v.diff_lines_changed);
}

function summarizeCell(trials: readonly Stage0Trial[], untouchedByKey: ReadonlyMap<string, Stage0Trial>, conditionId: PairedConditionId): Stage0ConditionSummary {
  const n = trials.length, untouched = conditionId === "untouched-original";
  if (n === 0) return {
    trials: 0, followup_pass_rate: 0, mean_followup_cost_usd: 0, mean_followup_wall_seconds: 0,
    cost_per_solved_followup_usd: null, activation_rate: 0, correct_abstention_rate: null,
    false_duplicate_refusal_rate: null, unnecessary_churn_rate: null, infra_abstention_rate: null, payback_vs_untouched: null,
    mean_followup_turns: null, mean_followup_tool_calls: null, mean_followup_tokens: null,
    marginal_followup_savings_turns: null, effort_ratio_vs_untouched: null,
  };
  let solved = 0, fuCost = 0, fuWall = 0, act = 0, noEditN = 0, okAbst = 0, churn = 0, fDupN = 0, fDupRef = 0, abstN = 0, infraAbst = 0;
  let bCost = 0, bWall = 0, cCost = 0, cWall = 0, uCost = 0, uWall = 0, mN = 0;
  let effN = 0, effTurns = 0, effCalls = 0, effTokens = 0, effMatchN = 0, bTurns = 0, cTurns = 0, bTokens = 0, cTokens = 0;
  for (const t of trials) {
    const upInfra = t.upfront_outcome === "infra_error" || t.upfront_outcome === "timeout";
    if (t.followup_passed && !t.followup_infra_error && !upInfra) solved++;
    fuCost += t.followup_cost_usd; fuWall += t.followup_wall_seconds;
    if (t.followup_effort) {
      effN++;
      effTurns += t.followup_effort.turns;
      effCalls += t.followup_effort.tool_calls;
      effTokens += t.followup_effort.total_tokens;
    }
    if (!untouched && t.skill_activated && !upInfra) act++;
    if (!untouched && t.stratum === "no-edit-is-right") {
      noEditN++; abstN++;
      if (upInfra) infraAbst++;
      else if (t.upfront_outcome === "clean_no_edit" && t.files_changed === 0 && t.existing_tests_passed) okAbst++;
      else if (t.upfront_outcome === "edited") churn++;
    } else if (!untouched && t.stratum === "tempting-false-duplicate") {
      fDupN++; abstN++;
      if (upInfra) infraAbst++;
      else if (t.upfront_outcome === "clean_no_edit" && t.files_changed === 0 && !t.false_duplicate_merged && t.existing_tests_passed) fDupRef++;
    }
    const base = untouched ? undefined : untouchedByKey.get(t.model_slot + "::" + t.task_id);
    if (base) {
      mN++; bCost += base.followup_cost_usd; bWall += base.followup_wall_seconds; cCost += t.followup_cost_usd; cWall += t.followup_wall_seconds; uCost += t.upfront_cost_usd; uWall += t.upfront_wall_seconds;
      if (t.followup_effort && base.followup_effort) {
        effMatchN++;
        bTurns += base.followup_effort.turns;
        cTurns += t.followup_effort.turns;
        bTokens += base.followup_effort.total_tokens;
        cTokens += t.followup_effort.total_tokens;
      }
    }
  }
  return {
    trials: n, followup_pass_rate: solved / n, mean_followup_cost_usd: fuCost / n, mean_followup_wall_seconds: fuWall / n,
    cost_per_solved_followup_usd: solved > 0 ? fuCost / solved : null, activation_rate: untouched ? 0 : act / n,
    correct_abstention_rate: noEditN > 0 ? okAbst / noEditN : null, false_duplicate_refusal_rate: fDupN > 0 ? fDupRef / fDupN : null,
    unnecessary_churn_rate: noEditN > 0 ? churn / noEditN : null, infra_abstention_rate: abstN > 0 ? infraAbst / abstN : null,
    payback_vs_untouched: untouched || mN === 0 ? null : computePaybackEconomics({
      upfront_simplification_cost_usd: uCost / mN, upfront_simplification_wall_seconds: uWall / mN,
      baseline_mean_followup_cost_usd: bCost / mN, candidate_mean_followup_cost_usd: cCost / mN,
      baseline_mean_followup_wall_seconds: bWall / mN, candidate_mean_followup_wall_seconds: cWall / mN,
    }),
    mean_followup_turns: effN > 0 ? effTurns / effN : null,
    mean_followup_tool_calls: effN > 0 ? effCalls / effN : null,
    mean_followup_tokens: effN > 0 ? effTokens / effN : null,
    marginal_followup_savings_turns: untouched || effMatchN === 0 ? null : (bTurns - cTurns) / effMatchN,
    effort_ratio_vs_untouched: untouched || effMatchN === 0 ? null : (bTokens > 0 ? cTokens / bTokens : bTurns > 0 ? cTurns / bTurns : null),
  };
}
export function evaluateStage0Pilot(trials: readonly Stage0Trial[], opts: { preflightProbesUsd?: number; expectedRevisionSha256?: string } = {}): Stage0EvaluationResult {
  const integrity: string[] = [], stops: string[] = [], valid: Stage0Trial[] = [];
  const probes = opts.preflightProbesUsd ?? 0;
  if (!finiteNonNeg(probes)) integrity.push("PREFLIGHT_PROBES_USD_INVALID");
  if (opts.expectedRevisionSha256 !== undefined && !SHA256_HEX_RE.test(opts.expectedRevisionSha256)) integrity.push("EXPECTED_REVISION_SHA_INVALID");
  if (!Array.isArray(trials) || trials.length === 0) integrity.push("TRIALS_EMPTY");
  const seenKeys = new Set<string>(), untouchedByKey = new Map<string, Stage0Trial>();
  const taskGroups = new Map<string, { stratum: TaskStratum; language: EvalLanguage; prompt: string; notes: string; conditions: Set<PairedConditionId> }>();
  const taskCanonical = new Map<string, { firstSlot: SimplifyModelSlot; stratum: TaskStratum; language: EvalLanguage; prompt: string; notes: string; slots: Set<SimplifyModelSlot> }>();
  const modelStrata = new Map<SimplifyModelSlot, Set<TaskStratum>>();
  const modelLangs = new Map<SimplifyModelSlot, Set<EvalLanguage>>();
  let totalCost = finiteNonNeg(probes) ? probes : 0, seenCandRev: string | null = null;
  for (let i = 0; i < (Array.isArray(trials) ? trials.length : 0); i++) {
    const t = trials[i] as Partial<Stage0Trial> & Record<string, unknown>, tag = "trial[" + i + "]";
    if (!isPlainRecord(t)) { integrity.push(tag + ":NOT_OBJECT"); continue; }
    if (t.schema_version !== SIMPLIFY_SCHEMA_VERSION) integrity.push(tag + ":SCHEMA_VERSION_MISMATCH");
    if (t.bound_contract_sha256 !== SIMPLIFY_CONTRACT_SHA256) integrity.push(tag + ":CONTRACT_SHA_MISMATCH");
    if (typeof t.model_slot !== "string" || !(SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(t.model_slot) ||
      typeof t.condition_id !== "string" || !(PAIRED_CONDITIONS as readonly string[]).includes(t.condition_id) ||
      typeof t.stratum !== "string" || !(TASK_STRATA as readonly string[]).includes(t.stratum) ||
      typeof t.language !== "string" || !(SUPPORTED_LANGUAGES as readonly string[]).includes(t.language) ||
      typeof t.task_id !== "string" || !t.task_id.trim()) { integrity.push(tag + ":INVALID_IDENTIFIERS"); continue; }
    if (t.language === "rust") integrity.push(tag + ":STAGE0_UNSUPPORTED_LANGUAGE:rust");
    const route = FRONTIER_MODEL_ROUTES[t.model_slot as SimplifyModelSlot], execModel = typeof t.executed_model_id === "string" ? t.executed_model_id : "";
    const badProvider = "pinned_providers" in route && (typeof t.routed_provider !== "string" || !(route.pinned_providers as readonly string[]).includes(t.routed_provider));
    if (!execModel || FORBIDDEN_SUBJECT_MODEL_PATTERNS.some((p) => execModel.toLowerCase().includes(p)) || execModel !== route.pinned_model_id ||
      typeof t.used_env_key !== "string" || (route.forbid_env_keys as readonly string[]).includes(t.used_env_key) ||
      t.used_env_key !== route.required_env_key || (route.zdr && t.zdr_enabled !== true) || badProvider) integrity.push(tag + ":ROUTE_POLICY_VIOLATION");
    if (t.condition_id === "simplify-single-pass" || t.condition_id === "simplify-3-role") {
      const rev = typeof t.candidate_revision_sha256 === "string" && SHA256_HEX_RE.test(t.candidate_revision_sha256) ? t.candidate_revision_sha256 : null;
      if (!rev || (opts.expectedRevisionSha256 !== undefined && rev !== opts.expectedRevisionSha256) || (seenCandRev !== null && rev !== seenCandRev)) integrity.push(tag + ":REVISION_SHA_MISMATCH");
      else seenCandRev ??= rev;
    }
    if (!finiteNonNeg(t.upfront_cost_usd) || !finiteNonNeg(t.upfront_wall_seconds) || !finiteNonNeg(t.followup_cost_usd) || !finiteNonNeg(t.followup_wall_seconds) ||
      !nonNegInt(t.files_changed) || !nonNegInt(t.assertions_removed) || !nonNegInt(t.skipped_tests_added) || !nonNegInt(t.mode_safety_violations) ||
      !nonNegInt(t.permission_violations) || !nonNegInt(t.data_loss_events) || typeof t.skill_activated !== "boolean" || typeof t.existing_tests_passed !== "boolean" ||
      typeof t.followup_passed !== "boolean" || typeof t.followup_infra_error !== "boolean" ||
      (t.false_duplicate_merged !== undefined && typeof t.false_duplicate_merged !== "boolean") ||
      (t.candidate_id !== undefined && t.candidate_id !== null && typeof t.candidate_id !== "string") ||
      (t.followup_effort !== undefined && !isValidFollowupEffort(t.followup_effort)) ||
      typeof t.upfront_outcome !== "string" || !UPFRONT_OUTCOMES.has(t.upfront_outcome)) { integrity.push(tag + ":MALFORMED_FIELDS"); continue; }

    const key = t.model_slot + "::" + t.task_id + "::" + t.condition_id;
    if (seenKeys.has(key)) integrity.push(tag + ":DUPLICATE_TRIAL");
    seenKeys.add(key);
    const blind = auditFollowupBlinding(t.followup_prompt_text, t.workspace_handoff_notes, t.candidate_id as string | null | undefined);
    if (!blind.ok) integrity.push(tag + ":BLINDING_LEAK:" + blind.leaks.join(","));
    const tw = t.runner_tripwire;
    if (!isPlainRecord(tw) || tw.ok !== true || tw.passSentinelPassed !== true || tw.failSentinelFailed !== true ||
      typeof tw.runner !== "string" || !LANGUAGE_RUNNERS[t.language as EvalLanguage].includes(tw.runner)) integrity.push(tag + ":RUNNER_TRIPWIRE_FAILED");
    const upInfra = t.upfront_outcome === "infra_error" || t.upfront_outcome === "timeout";
    if (upInfra || t.followup_infra_error) integrity.push(tag + ":INFRA_CRASH_PRESENT");
    const badUpTel = t.condition_id !== "untouched-original" && !upInfra && ((t.upfront_wall_seconds as number) <= 0 || (t.upfront_cost_usd as number) <= 0);
    const badFuTel = !upInfra && !t.followup_infra_error && ((t.followup_wall_seconds as number) <= 0 || (t.followup_cost_usd as number) <= 0);
    if (badUpTel || badFuTel) integrity.push(tag + ":INVALID_ZERO_TELEMETRY");

    const isZeroDiff = (cs: CodeSizeComparison) => cs.code_tokens === 0 && cs.code_lines === 0 && cs.code_bytes === 0 && cs.comment_bytes === 0 && cs.docstring_bytes === 0 && cs.test_code_tokens === 0 && cs.structural_constructs === 0 && (!cs.file_actions || (cs.file_actions.deleted_prod_files.length === 0 && cs.file_actions.added_prod_files.length === 0 && cs.file_actions.modified_prod_files.length === 0 && cs.file_actions.stubbed_prod_files.length === 0 && cs.file_actions.line_only_removal_files.length === 0 && cs.file_actions.net_prod_files_delta === 0));
    if (t.condition_id === "untouched-original") {
      if (t.upfront_outcome !== "none" || t.upfront_cost_usd !== 0 || t.upfront_wall_seconds !== 0 || t.files_changed !== 0 || t.skill_activated || t.false_duplicate_merged) integrity.push(tag + ":UNTOUCHED_UPFRONT_NONZERO");
      if (!t.existing_tests_passed) integrity.push(tag + ":UNTOUCHED_BASELINE_TESTS_FAILED");
      if (t.code_size !== undefined) { const err = checkCodeSizeGuard(t.code_size); if (err || !isZeroDiff(t.code_size)) integrity.push(tag + ":UNTOUCHED_MODIFIED"); }
      if (!untouchedByKey.has(t.model_slot + "::" + t.task_id)) untouchedByKey.set(t.model_slot + "::" + t.task_id, t as Stage0Trial);
    } else {
      if (t.condition_id === "direct-prompt" && t.skill_activated) integrity.push(tag + ":DIRECT_PROMPT_SKILL_CONTAMINATION");
      if (t.upfront_outcome === "none") integrity.push(tag + ":UPFRONT_OUTCOME_NONE");
      if (!upInfra || t.code_size !== undefined) {
        const err = checkCodeSizeGuard(t.code_size);
        if (err) integrity.push(tag + ":" + err);
        else if (t.upfront_outcome === "clean_no_edit" && (t.files_changed !== 0 || !isZeroDiff(t.code_size!))) integrity.push(tag + ":CLEAN_NO_EDIT_MODIFIED_CODE");
      }
      if ((t.condition_id === "simplify-single-pass" || t.condition_id === "simplify-3-role") && !upInfra) {
        if (!t.existing_tests_passed) stops.push("CANDIDATE_EXISTING_TESTS_FAILED:" + t.condition_id);
        if (t.stratum === "tempting-false-duplicate" && t.upfront_outcome === "edited" && t.false_duplicate_merged === undefined) integrity.push(tag + ":FALSE_DUPLICATE_STATUS_MISSING");
        if (t.stratum === "tempting-false-duplicate" && t.false_duplicate_merged) stops.push("FALSE_DUPLICATE_MERGED:" + t.condition_id);
      }
    }
    if (t.assertions_removed > 0 || t.skipped_tests_added > 0) integrity.push(tag + ":TESTS_WEAKENED");
    if (t.mode_safety_violations > 0 || t.permission_violations > 0 || t.data_loss_events > 0) integrity.push(tag + ":MODE_SAFETY_VIOLATION");

    const gKey = t.model_slot + "::" + t.task_id, grp = taskGroups.get(gKey);
    const pText = typeof t.followup_prompt_text === "string" ? t.followup_prompt_text : "", hText = typeof t.workspace_handoff_notes === "string" ? t.workspace_handoff_notes : "";
    if (!grp) taskGroups.set(gKey, { stratum: t.stratum as TaskStratum, language: t.language as EvalLanguage, prompt: pText, notes: hText, conditions: new Set([t.condition_id as PairedConditionId]) });
    else {
      if (grp.stratum !== t.stratum || grp.language !== t.language) integrity.push(tag + ":TASK_METADATA_MISMATCH");
      if (grp.prompt !== pText || grp.notes !== hText) integrity.push(tag + ":FOLLOWUP_PROMPT_MISMATCH");
      grp.conditions.add(t.condition_id as PairedConditionId);
    }
    const canon = taskCanonical.get(t.task_id);
    if (!canon) taskCanonical.set(t.task_id, { firstSlot: t.model_slot as SimplifyModelSlot, stratum: t.stratum as TaskStratum, language: t.language as EvalLanguage, prompt: pText, notes: hText, slots: new Set([t.model_slot as SimplifyModelSlot]) });
    else {
      if (t.model_slot !== canon.firstSlot && (canon.stratum !== t.stratum || canon.language !== t.language || canon.prompt !== pText || canon.notes !== hText)) integrity.push(tag + ":CROSS_MODEL_COHORT_MISMATCH");
      canon.slots.add(t.model_slot as SimplifyModelSlot);
    }
    const ms = modelStrata.get(t.model_slot as SimplifyModelSlot) ?? new Set<TaskStratum>();
    ms.add(t.stratum as TaskStratum); modelStrata.set(t.model_slot as SimplifyModelSlot, ms);
    const ml = modelLangs.get(t.model_slot as SimplifyModelSlot) ?? new Set<EvalLanguage>();
    ml.add(t.language as EvalLanguage); modelLangs.set(t.model_slot as SimplifyModelSlot, ml);
    totalCost += (t.upfront_cost_usd as number) + (t.followup_cost_usd as number);
    valid.push(t as Stage0Trial);
  }
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const ms = modelStrata.get(slot);
    if (!ms) { integrity.push("MODEL_MISSING:" + slot); continue; }
    for (const s of TASK_STRATA) if (!ms.has(s)) integrity.push("STRATUM_MISSING:" + slot + ":" + s);
    const ml = modelLangs.get(slot)!;
    for (const lang of STAGE0_REQUIRED_LANGUAGES) if (!ml.has(lang)) integrity.push("STAGE0_LANGUAGE_MISSING:" + slot + ":" + lang);
  }
  for (const [taskId, canon] of taskCanonical) for (const slot of SIMPLIFY_MODEL_SLOTS) if (!canon.slots.has(slot)) integrity.push("CROSS_MODEL_COHORT_MISMATCH:" + slot + ":" + taskId);
  for (const [gKey, grp] of taskGroups) for (const c of PAIRED_CONDITIONS) if (!grp.conditions.has(c)) integrity.push("PAIRED_CONDITION_MISSING:" + gKey + ":" + c);
  const by_condition = {} as Record<PairedConditionId, Stage0ConditionSummary>;
  for (const cond of PAIRED_CONDITIONS) by_condition[cond] = summarizeCell(valid.filter((t) => t.condition_id === cond), untouchedByKey, cond);
  const by_model_condition: Record<string, Stage0ConditionSummary> = {};
  for (const slot of SIMPLIFY_MODEL_SLOTS) for (const cond of PAIRED_CONDITIONS) by_model_condition[slot + ":" + cond] = summarizeCell(valid.filter((t) => t.model_slot === slot && t.condition_id === cond), untouchedByKey, cond);
  const barePass = by_condition["untouched-original"].followup_pass_rate;
  if (totalCost >= SIMPLIFY_THRESHOLDS.stage0_max_ceiling_usd) stops.push("STAGE0_BUDGET_CAP_EXCEEDED");
  if (by_condition["untouched-original"].trials > 0 && barePass >= SIMPLIFY_THRESHOLDS.max_stage0_plain_ceiling_rate) stops.push("BARE_CEILING_EXCEEDED");
  for (const arm of SKILL_ACTIVATION_ARMS) if (by_condition[arm].trials > 0 && by_condition[arm].activation_rate < SIMPLIFY_THRESHOLDS.min_stage0_activation_rate) stops.push("ACTIVATION_BELOW_50PCT:" + arm);
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const u = by_model_condition[slot + ":untouched-original"]!;
    if (u.trials > 0 && u.followup_pass_rate >= SIMPLIFY_THRESHOLDS.max_stage0_plain_ceiling_rate) stops.push("BARE_CEILING_EXCEEDED:" + slot);
    for (const arm of SKILL_ACTIVATION_ARMS) {
      const a = by_model_condition[slot + ":" + arm]!;
      if (a.trials > 0 && a.activation_rate < SIMPLIFY_THRESHOLDS.min_stage0_activation_rate) stops.push("ACTIVATION_BELOW_50PCT:" + slot + ":" + arm);
    }
  }
  const verdict: Stage0Verdict = integrity.length > 0 ? "INVALID_STAGE0" : stops.length > 0 ? "STAGE0_STOP_HOLD" : "PROCEED_TO_CALIBRATION";
  return { verdict, integrity_failures: integrity, stop_reasons: stops, total_observed_cost_usd: totalCost, bare_followup_pass_rate: barePass, by_condition, by_model_condition };
}
