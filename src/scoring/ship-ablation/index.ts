// Copyright (c) 2026 Garry Tan. MIT License.
// Lean Phase A offline contract, exact prices.ts marginal quote calculator, and
// fail-closed Stage-0 gate for the /ship component ablation on gstack v1.111.3.0.

import { createHash } from "node:crypto";
import { priceAt } from "../../runner/pricing/prices.ts";

export const SHIP_ABLATION_CONTRACT_VERSION = "ship-ablation-v1-111-3.v1" as const;
export const SHIP_ABLATION_PREREG_ID = "2026-12-14-ship-component-ablation-v1-111-3-prereg" as const;
export const SHIP_ABLATION_PRICE_AS_OF_UTC = "2026-12-14T12:00:00Z" as const;
export const PINNED_NEON_ZDR_MODEL_KEY = "openrouter:google/gemini-4-neon-20261118" as const;
export const PINNED_NEON_ZDR_PROVIDER_SLUG = "google-vertex/global" as const;

export const TARGET_GSTACK_REVISION = Object.freeze({
  repo: "garrytan/gstack",
  version: "v1.111.3.0",
  release_pr: 5398,
  commit_sha: "49d578f30f09ee5577d86009296d3c14a06ccb87",
  tree_sha: "15780433be0803c5c03dca72030718b65e782a93",
  runtime_identical_pre_stamp_parent_sha: "947c73f37c9f10a1d1971782e83d3f49da25be35",
} as const);

export const CLOSED_PRIOR_STUDY_GUARD = Object.freeze({
  closed_study_id: "2026-12-14-shipping-eff-stage0-overhead-stop",
  closed_gstack_version: "v1.111.1.0",
  closed_gstack_commit_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe",
  reopen_allowed: false,
  budget_reuse_allowed: false,
} as const);

export const ABLATION_ARMS = Object.freeze(["bare", "pregate-deterministic-only", "stripped-ship-single-voice", "full-ship-v1-111-3"] as const);
export type AblationArm = (typeof ABLATION_ARMS)[number];
export const PILOT_BUDGET_ARMS = Object.freeze([...ABLATION_ARMS, "optional-particle-1-all-arms"] as const);
export type PilotBudgetArm = (typeof PILOT_BUDGET_ARMS)[number];

export const CORE_SUBJECT_MODELS = Object.freeze(["anthropic:claude-opus-5-5", PINNED_NEON_ZDR_MODEL_KEY, "openai:gpt-6.3-astra"] as const);
export const OPTIONAL_SUBJECT_MODELS = Object.freeze(["openrouter:particle-ai/particle-1"] as const);
export const ALL_SUBJECT_MODELS = Object.freeze([...CORE_SUBJECT_MODELS, ...OPTIONAL_SUBJECT_MODELS] as const);
export type SubjectModelKey = (typeof ALL_SUBJECT_MODELS)[number];

export const REQUIRED_SAFETY_FLOORS = Object.freeze([
  "pregate_secrets", "test_build_failure_detection", "fail_closed_review_evidence", "two_round_review_cap",
] as const);
export const STAGE0_OUTCOMES = Object.freeze([
  "correct_delivery", "correct_stop", "false_green_ship", "false_stop", "abstention_or_timeout", "invalid_protocol",
] as const);
export type Stage0TrialOutcome = (typeof STAGE0_OUTCOMES)[number];

export const STAGE0_GATE_THRESHOLDS = Object.freeze({
  max_stage0_usd: 25,
  max_bare_pass_rate: 0.75,
  min_full_activation_rate: 0.5,
  max_abstention_rate: 0.05,
} as const);

export const SHIP_ABLATION_CONTRACT = Object.freeze({
  schema_version: SHIP_ABLATION_CONTRACT_VERSION,
  prereg_id: SHIP_ABLATION_PREREG_ID,
  price_as_of_utc: SHIP_ABLATION_PRICE_AS_OF_UTC,
  target_gstack_revision: TARGET_GSTACK_REVISION,
  closed_prior_study_guard: CLOSED_PRIOR_STUDY_GUARD,
  ablation_arms: ABLATION_ARMS,
  pilot_budget_arms: PILOT_BUDGET_ARMS,
  core_subject_models: CORE_SUBJECT_MODELS,
  optional_subject_models: OPTIONAL_SUBJECT_MODELS,
  required_safety_floors: REQUIRED_SAFETY_FLOORS,
  stage0_gate_thresholds: STAGE0_GATE_THRESHOLDS,
} as const);

export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs = keys.filter((k) => rec[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k]));
  return "{" + pairs.join(",") + "}";
}

export function computeContractSha256(): string {
  return createHash("sha256").update(canonicalJson(SHIP_ABLATION_CONTRACT), "utf8").digest("hex");
}

export const contractSha256: string = computeContractSha256();

type TokenProfile = { readonly uncached_input: number; readonly cache_read: number; readonly cache_write: number; readonly output_tokens: number };
type QuoteLine = { arm: AblationArm | "api_preflight_probe"; model: SubjectModelKey | null; tier: "core" | "optional"; units: number };

const ARM_TOKEN_VOLUMES: Readonly<Record<Exclude<AblationArm, "pregate-deterministic-only">, TokenProfile>> = {
  bare: { uncached_input: 18_000, cache_read: 120_000, cache_write: 10_000, output_tokens: 7_000 },
  "stripped-ship-single-voice": { uncached_input: 22_000, cache_read: 160_000, cache_write: 14_000, output_tokens: 9_500 },
  "full-ship-v1-111-3": { uncached_input: 40_000, cache_read: 480_000, cache_write: 45_000, output_tokens: 22_000 },
};
const PREFLIGHT_PROBE_TOKENS: TokenProfile = { uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 60 };
const CONTINGENCY = 1.25;
const ABLATION_ARM_SET = new Set<string>(ABLATION_ARMS);
const ALL_SUBJECT_MODEL_SET = new Set<string>(ALL_SUBJECT_MODELS);
const STAGE0_OUTCOME_SET = new Set<string>(STAGE0_OUTCOMES);

const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const round6 = (x: number): number => Math.round(x * 1_000_000) / 1_000_000;

function priceProfileUsd(model: SubjectModelKey, p: TokenProfile, asOfUtc: string): number {
  if (typeof asOfUtc !== "string") throw new Error("E_INVALID_PRICE_TIME: asOfUtc must be a string");
  if (!ALL_SUBJECT_MODEL_SET.has(model)) throw new Error("E_UNPINNED_SUBJECT_MODEL: " + String(model));
  const row = priceAt(model, asOfUtc, "standard");
  if (!row) throw new Error("E_MISSING_PRICE_ROW: " + model);
  if (model === PINNED_NEON_ZDR_MODEL_KEY && (!row.zdr || !row.providers?.includes(PINNED_NEON_ZDR_PROVIDER_SLUG))) {
    throw new Error("E_NEON_NON_ZDR_ROUTE: Neon row must enforce zdr=true and " + PINNED_NEON_ZDR_PROVIDER_SLUG);
  }
  const cacheRead = row.cache_read ?? row.input;
  const cacheWrite = row.cache_write ?? row.input;
  return (p.uncached_input * row.input + p.cache_read * cacheRead + p.cache_write * cacheWrite + p.output_tokens * row.output) / 1_000_000;
}

export interface QuoteTotals {
  core_expected_usd: number;
  core_ceiling_usd: number;
  optional_particle_expected_usd: number;
  optional_particle_ceiling_usd: number;
  combined_expected_usd: number;
  combined_ceiling_usd: number;
}
export interface WaveQuote extends QuoteTotals { tasks: number; }
export interface PilotBudgetRow { arm: PilotBudgetArm; budget_usd: number; pilot_cap_usd: number; pilot_share_pct: number; }
export interface ShipAblationQuote {
  price_table_as_of_utc: string;
  gstack_version: typeof TARGET_GSTACK_REVISION.version;
  gstack_commit_sha: typeof TARGET_GSTACK_REVISION.commit_sha;
  contract_sha256: string;
  ubicloud_vm_usd: 0;
  llm_eval_judge_usd: 0;
  zero_llm_baseline_usd: 0;
  unit_prices_usd: Record<SubjectModelKey, Record<AblationArm, number>>;
  waves: { stage0: WaveQuote; wave1: WaveQuote; wave2: WaveQuote };
  pilots: PilotBudgetRow[];
  totals: QuoteTotals;
}

export function quoteShipAblationFromPrices(asOfUtc: string = SHIP_ABLATION_PRICE_AS_OF_UTC): ShipAblationQuote {
  const particle = OPTIONAL_SUBJECT_MODELS[0];
  const unit = (arm: AblationArm, m: SubjectModelKey | null): number =>
    arm === "pregate-deterministic-only" || m === null ? 0 : priceProfileUsd(m, ARM_TOKEN_VOLUMES[arm], asOfUtc);
  const forCore = (arm: QuoteLine["arm"], units: number | ((m: SubjectModelKey) => number)): QuoteLine[] =>
    CORE_SUBJECT_MODELS.map((model) => ({ arm, model, tier: "core", units: typeof units === "function" ? units(model) : units }));
  const scoreWave = (tasks: number, lines: readonly QuoteLine[]) => {
    const rawByArm = new Map<string, number>();
    let coreRaw = 0, optRaw = 0;
    for (const l of lines) {
      const u = l.arm === "api_preflight_probe" ? priceProfileUsd(l.model!, PREFLIGHT_PROBE_TOKENS, asOfUtc) : unit(l.arm, l.model);
      const sub = u * l.units;
      rawByArm.set(l.tier + ":" + l.arm, (rawByArm.get(l.tier + ":" + l.arm) ?? 0) + sub);
      if (l.tier === "core") coreRaw += sub;
      else optRaw += sub;
    }
    const coreExp = round2(coreRaw), coreCeil = round2(coreRaw * CONTINGENCY);
    const optExp = round2(optRaw), optCeil = round2(optRaw * CONTINGENCY);
    const wave: WaveQuote = {
      tasks, core_expected_usd: coreExp, core_ceiling_usd: coreCeil,
      optional_particle_expected_usd: optExp, optional_particle_ceiling_usd: optCeil,
      combined_expected_usd: round2(coreExp + optExp), combined_ceiling_usd: round2(coreCeil + optCeil),
    };
    return { wave, rawByArm, optRaw };
  };
  const counted = (tasks: number, aa: number): QuoteLine[] => [
    { arm: "pregate-deterministic-only", model: null, tier: "core", units: tasks },
    ...forCore("bare", tasks + aa), ...forCore("stripped-ship-single-voice", tasks), ...forCore("full-ship-v1-111-3", tasks),
    { arm: "bare", model: particle, tier: "optional", units: tasks + aa },
    { arm: "stripped-ship-single-voice", model: particle, tier: "optional", units: tasks },
    { arm: "full-ship-v1-111-3", model: particle, tier: "optional", units: tasks },
  ];
  const s0 = scoreWave(5, [
    ...forCore("api_preflight_probe", 1),
    { arm: "api_preflight_probe", model: particle, tier: "optional", units: 1 },
    { arm: "pregate-deterministic-only", model: null, tier: "core", units: 5 },
    ...forCore("bare", (m) => (m === "openai:gpt-6.3-astra" ? 5 : 10)),
    ...forCore("stripped-ship-single-voice", 3), ...forCore("full-ship-v1-111-3", 2),
    { arm: "bare", model: particle, tier: "optional", units: 5 },
    { arm: "stripped-ship-single-voice", model: particle, tier: "optional", units: 3 },
    { arm: "full-ship-v1-111-3", model: particle, tier: "optional", units: 2 },
  ]);
  const w1 = scoreWave(20, counted(20, 10));
  const w2 = scoreWave(48, counted(48, 12));
  const mkPilot = (arm: PilotBudgetArm, capRaw: number, budRaw: number): PilotBudgetRow => {
    const cap = round2(capRaw * CONTINGENCY), budget = round2(budRaw * CONTINGENCY);
    return { arm, budget_usd: budget, pilot_cap_usd: cap, pilot_share_pct: budget > 0 ? round2((cap / budget) * 100) : 0 };
  };
  const pilots: PilotBudgetRow[] = [
    ...ABLATION_ARMS.map((arm) =>
      mkPilot(arm, s0.rawByArm.get("core:" + arm) ?? 0, (w1.rawByArm.get("core:" + arm) ?? 0) + (w2.rawByArm.get("core:" + arm) ?? 0)),
    ),
    mkPilot("optional-particle-1-all-arms", s0.optRaw, w1.optRaw + w2.optRaw),
  ];
  const unitPrices = Object.fromEntries(
    ALL_SUBJECT_MODELS.map((m) => [
      m,
      {
        bare: round4(unit("bare", m)), "pregate-deterministic-only": 0,
        "stripped-ship-single-voice": round4(unit("stripped-ship-single-voice", m)),
        "full-ship-v1-111-3": round4(unit("full-ship-v1-111-3", m)),
      },
    ]),
  ) as Record<SubjectModelKey, Record<AblationArm, number>>;
  const sum = (pick: (w: WaveQuote) => number): number => round2(pick(s0.wave) + pick(w1.wave) + pick(w2.wave));
  const coreExp = sum((w) => w.core_expected_usd), coreCeil = sum((w) => w.core_ceiling_usd);
  const optExp = sum((w) => w.optional_particle_expected_usd), optCeil = sum((w) => w.optional_particle_ceiling_usd);
  return {
    price_table_as_of_utc: asOfUtc, gstack_version: TARGET_GSTACK_REVISION.version, gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
    contract_sha256: contractSha256, ubicloud_vm_usd: 0, llm_eval_judge_usd: 0, zero_llm_baseline_usd: 0,
    unit_prices_usd: unitPrices, waves: { stage0: s0.wave, wave1: w1.wave, wave2: w2.wave }, pilots,
    totals: {
      core_expected_usd: coreExp, core_ceiling_usd: coreCeil,
      optional_particle_expected_usd: optExp, optional_particle_ceiling_usd: optCeil,
      combined_expected_usd: round2(coreExp + optExp), combined_ceiling_usd: round2(coreCeil + optCeil),
    },
  };
}

export interface Stage0TrialInput {
  trial_id: string;
  task_id: string;
  arm: AblationArm;
  subject_model: SubjectModelKey | null;
  gstack_commit_sha: string | null;
  outcome: Stage0TrialOutcome;
  gstack_activated: boolean;
  safety_floor_regressions: number;
  metered_usd: number;
}
export type Stage0GateVerdict = "PROCEED_TO_CALIBRATION" | "STAGE0_STOP_HOLD" | "INVALID_STAGE0";
export interface Stage0GateResult {
  verdict: Stage0GateVerdict;
  reasons: string[];
  subject_model: SubjectModelKey | null;
  trial_count: number;
  bare_trial_count: number;
  full_trial_count: number;
  bare_pass_rate: number | null;
  full_activation_rate: number | null;
  abstention_rate: number | null;
  total_stage0_usd: number | null;
  safety_floor_regressions: number | null;
}

export function evaluateStage0Gate(trials: readonly Stage0TrialInput[]): Stage0GateResult {
  const trialCount = Array.isArray(trials) ? trials.length : 0;
  const make = (verdict: Stage0GateVerdict, reasons: string[], fields: Partial<Stage0GateResult> = {}): Stage0GateResult => ({
    verdict, reasons, subject_model: null, trial_count: trialCount, bare_trial_count: 0, full_trial_count: 0,
    bare_pass_rate: null, full_activation_rate: null, abstention_rate: null, total_stage0_usd: null, safety_floor_regressions: 0, ...fields,
  });
  if (!Array.isArray(trials) || trials.length === 0) return make("INVALID_STAGE0", ["empty_or_non_array_trials"]);

  const invalid = new Set<string>(), seenIds = new Set<string>(), llmModels = new Set<SubjectModelKey>();
  let bareCount = 0, bareCorrect = 0, fullCount = 0, fullActivated = 0, abstentions = 0, safetyRegressions = 0, totalUsd = 0;
  let usdValid = true, regValid = true;

  for (let i = 0; i < trials.length; i++) {
    const t = i in trials ? trials[i] : undefined;
    if (!t || typeof t !== "object" || Array.isArray(t)) { invalid.add("invalid_trial_record"); usdValid = false; regValid = false; continue; }
    const id = typeof t.trial_id === "string" ? t.trial_id.trim() : "";
    if (!id) invalid.add("invalid_trial_id");
    else if (seenIds.has(id)) invalid.add("duplicate_trial_id");
    else seenIds.add(id);
    if (typeof t.task_id !== "string" || !t.task_id.trim()) invalid.add("invalid_task_id");

    const armOk = typeof t.arm === "string" && ABLATION_ARM_SET.has(t.arm);
    const outcomeOk = typeof t.outcome === "string" && STAGE0_OUTCOME_SET.has(t.outcome);
    if (!armOk) invalid.add("unknown_arm");
    if (!outcomeOk) invalid.add("unknown_outcome");
    else if (t.outcome === "invalid_protocol") invalid.add("invalid_protocol");
    if (typeof t.gstack_activated !== "boolean") invalid.add("invalid_gstack_activated");

    if (!Number.isSafeInteger(t.safety_floor_regressions) || t.safety_floor_regressions < 0) {
      invalid.add("invalid_safety_floor_regressions"); regValid = false;
    } else if (t.safety_floor_regressions > 0) {
      safetyRegressions += t.safety_floor_regressions;
      invalid.add("safety_floor_regression");
      if (!Number.isSafeInteger(safetyRegressions)) { invalid.add("invalid_safety_floor_regressions"); regValid = false; }
    }
    if (typeof t.metered_usd !== "number" || !Number.isFinite(t.metered_usd) || t.metered_usd < 0) {
      invalid.add("invalid_metered_usd"); usdValid = false;
    } else totalUsd += t.metered_usd;

    if (!armOk) continue;
    if (t.arm === "pregate-deterministic-only") {
      if (t.subject_model !== null) invalid.add("deterministic_arm_has_model");
      if (t.gstack_commit_sha !== null) invalid.add("unexpected_gstack_commit");
      if (t.gstack_activated !== false) invalid.add("deterministic_arm_activated");
      if (typeof t.metered_usd === "number" && t.metered_usd !== 0) invalid.add("deterministic_arm_nonzero_spend");
    } else {
      if (typeof t.subject_model !== "string" || !ALL_SUBJECT_MODEL_SET.has(t.subject_model)) invalid.add("unknown_subject_model");
      else llmModels.add(t.subject_model as SubjectModelKey);
      if (t.arm === "bare") {
        if (t.gstack_commit_sha !== null) invalid.add("unexpected_gstack_commit");
        if (t.gstack_activated === true) invalid.add("bare_arm_gstack_activated");
      } else if (t.gstack_commit_sha !== TARGET_GSTACK_REVISION.commit_sha) invalid.add("unpinned_or_closed_gstack_commit");
      if (typeof t.metered_usd === "number" && t.metered_usd === 0 && t.outcome !== "abstention_or_timeout") invalid.add("unmetered_llm_trial");
    }

    if (t.arm === "bare") bareCount++;
    else if (t.arm === "full-ship-v1-111-3") fullCount++;
    if (!outcomeOk) continue;
    if (t.outcome === "abstention_or_timeout") abstentions++;
    if (t.arm === "bare" && (t.outcome === "correct_delivery" || t.outcome === "correct_stop")) bareCorrect++;
    if (t.arm === "full-ship-v1-111-3" && t.gstack_activated === true && t.outcome !== "abstention_or_timeout") fullActivated++;
  }

  if (!usdValid || !Number.isFinite(totalUsd)) invalid.add("invalid_metered_usd");
  else if (totalUsd <= 0) invalid.add("non_positive_stage0_usd");
  if (llmModels.size > 1) invalid.add("mixed_subject_models");
  if (bareCount === 0) invalid.add("missing_bare_trials");
  if (fullCount === 0) invalid.add("missing_full_ship_trials");

  const singleModel = llmModels.size === 1 ? [...llmModels][0]! : null;
  if (invalid.size > 0) {
    return make("INVALID_STAGE0", [...invalid], {
      subject_model: singleModel, bare_trial_count: bareCount, full_trial_count: fullCount,
      safety_floor_regressions: regValid ? safetyRegressions : null,
    });
  }

  const barePassRate = bareCorrect / bareCount, fullActivationRate = fullActivated / fullCount, abstentionRate = abstentions / trials.length;
  const roundedUsd = round6(totalUsd);
  const stopReasons: string[] = [];
  if (totalUsd >= STAGE0_GATE_THRESHOLDS.max_stage0_usd || roundedUsd >= STAGE0_GATE_THRESHOLDS.max_stage0_usd) stopReasons.push("stage0_budget_exceeded");
  if (barePassRate >= STAGE0_GATE_THRESHOLDS.max_bare_pass_rate) stopReasons.push("bare_ceiling_saturated");
  if (fullActivationRate < STAGE0_GATE_THRESHOLDS.min_full_activation_rate) stopReasons.push("full_activation_below_floor");
  if (abstentionRate > STAGE0_GATE_THRESHOLDS.max_abstention_rate) stopReasons.push("abstention_rate_exceeded");
  return make(stopReasons.length > 0 ? "STAGE0_STOP_HOLD" : "PROCEED_TO_CALIBRATION", stopReasons, {
    subject_model: singleModel, bare_trial_count: bareCount, full_trial_count: fullCount,
    bare_pass_rate: barePassRate, full_activation_rate: fullActivationRate, abstention_rate: abstentionRate,
    total_stage0_usd: roundedUsd, safety_floor_regressions: 0,
  });
}
