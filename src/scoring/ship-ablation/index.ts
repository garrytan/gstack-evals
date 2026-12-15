// Copyright (c) 2026 Garry Tan. MIT License.
// Lean Phase A offline contract, exact prices.ts marginal quote calculator, and
// fail-closed single-model Stage-0 trial gate for the /ship ablation on v1.111.3.0.

import { createHash } from "node:crypto";
import { priceAt } from "../../runner/pricing/prices.ts";

export const SHIP_ABLATION_CONTRACT_VERSION = "ship-ablation-v1-111-3.v1" as const;
export const SHIP_ABLATION_PREREG_ID = "2026-12-14-ship-component-ablation-v1-111-3-prereg" as const;
export const SHIP_ABLATION_PRICE_AS_OF_UTC = "2026-12-14T12:00:00Z" as const;
export const PINNED_NEON_ZDR_MODEL_KEY = "openrouter:google/gemini-4-neon-20261118" as const;
export const PINNED_NEON_ZDR_PROVIDER_SLUG = "google-vertex/global" as const;

export const TARGET_GSTACK_REVISION = Object.freeze({
  repo: "garrytan/gstack", version: "v1.111.3.0", release_pr: 5398,
  commit_sha: "49d578f30f09ee5577d86009296d3c14a06ccb87",
  tree_sha: "15780433be0803c5c03dca72030718b65e782a93",
  runtime_identical_pre_stamp_parent_sha: "947c73f37c9f10a1d1971782e83d3f49da25be35",
} as const);
export const CLOSED_PRIOR_STUDY_GUARD = Object.freeze({
  closed_study_id: "2026-12-14-shipping-eff-stage0-overhead-stop", closed_gstack_version: "v1.111.1.0",
  closed_gstack_commit_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe", reopen_allowed: false, budget_reuse_allowed: false,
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
export const STAGE0_MIN_TASKS_PER_ARM: Readonly<Record<AblationArm, number>> = Object.freeze({
  "pregate-deterministic-only": 5, bare: 5, "stripped-ship-single-voice": 3, "full-ship-v1-111-3": 2,
});
export const STAGE0_GATE_THRESHOLDS = Object.freeze({
  max_stage0_usd: 25, max_bare_pass_rate: 0.75, min_stripped_activation_rate: 0.5, min_full_activation_rate: 0.5, max_arm_abstention_rate: 0.05,
} as const);
export const SHIP_ABLATION_CONTRACT = Object.freeze({
  schema_version: SHIP_ABLATION_CONTRACT_VERSION, prereg_id: SHIP_ABLATION_PREREG_ID, price_as_of_utc: SHIP_ABLATION_PRICE_AS_OF_UTC,
  target_gstack_revision: TARGET_GSTACK_REVISION, closed_prior_study_guard: CLOSED_PRIOR_STUDY_GUARD,
  ablation_arms: ABLATION_ARMS, pilot_budget_arms: PILOT_BUDGET_ARMS, core_subject_models: CORE_SUBJECT_MODELS,
  optional_subject_models: OPTIONAL_SUBJECT_MODELS, required_safety_floors: REQUIRED_SAFETY_FLOORS,
  stage0_min_tasks_per_arm: STAGE0_MIN_TASKS_PER_ARM, stage0_gate_thresholds: STAGE0_GATE_THRESHOLDS,
} as const);

export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.filter((k) => rec[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k])).join(",") + "}";
}
export const computeContractSha256 = (): string =>
  createHash("sha256").update(canonicalJson(SHIP_ABLATION_CONTRACT), "utf8").digest("hex");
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
const MISSING_ARM_REASON: Readonly<Record<AblationArm, string>> = {
  "pregate-deterministic-only": "missing_deterministic_trials", bare: "missing_bare_trials",
  "stripped-ship-single-voice": "missing_stripped_ship_trials", "full-ship-v1-111-3": "missing_full_ship_trials",
};
const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const round6 = (x: number): number => Math.round(x * 1_000_000) / 1_000_000;

function priceProfileUsd(model: SubjectModelKey, p: TokenProfile, asOfUtc: string): number {
  if (typeof asOfUtc !== "string") throw new Error("asOfUtc must be an ISO-8601 UTC string");
  if (!ALL_SUBJECT_MODEL_SET.has(model)) throw new Error("unpinned subject model: " + String(model));
  const row = priceAt(model, asOfUtc, "standard");
  if (!row) throw new Error("missing price row in prices.ts: " + model);
  if (model === PINNED_NEON_ZDR_MODEL_KEY && (!row.zdr || !row.providers?.includes(PINNED_NEON_ZDR_PROVIDER_SLUG))) {
    throw new Error("Neon price row must enforce zdr=true and " + PINNED_NEON_ZDR_PROVIDER_SLUG);
  }
  const cacheRead = row.cache_read ?? row.input, cacheWrite = row.cache_write ?? row.input;
  return (p.uncached_input * row.input + p.cache_read * cacheRead + p.cache_write * cacheWrite + p.output_tokens * row.output) / 1_000_000;
}

export interface QuoteTotals {
  core_expected_usd: number; core_ceiling_usd: number; optional_particle_expected_usd: number;
  optional_particle_ceiling_usd: number; combined_expected_usd: number; combined_ceiling_usd: number;
}
export interface WaveQuote extends QuoteTotals { tasks: number; bare_aa_repeats_per_model: number; }
export interface PilotBudgetRow { arm: PilotBudgetArm; budget_usd: number; pilot_cap_usd: number; pilot_share_pct: number; }
export interface ShipAblationQuote {
  price_table_as_of_utc: string; gstack_version: typeof TARGET_GSTACK_REVISION.version;
  gstack_commit_sha: typeof TARGET_GSTACK_REVISION.commit_sha; contract_sha256: string;
  ubicloud_vm_usd: 0; llm_eval_judge_usd: 0; zero_llm_baseline_usd: 0;
  unit_prices_usd: Record<SubjectModelKey, Record<AblationArm, number>>;
  stage0_model_ceilings_usd: Record<SubjectModelKey, number>;
  waves: { stage0: WaveQuote; wave1: WaveQuote; wave2: WaveQuote }; pilots: PilotBudgetRow[]; totals: QuoteTotals;
}

export function quoteShipAblationFromPrices(asOfUtc: string = SHIP_ABLATION_PRICE_AS_OF_UTC): ShipAblationQuote {
  const particle = OPTIONAL_SUBJECT_MODELS[0];
  const unit = (arm: AblationArm, m: SubjectModelKey | null): number =>
    arm === "pregate-deterministic-only" || m === null ? 0 : priceProfileUsd(m, ARM_TOKEN_VOLUMES[arm], asOfUtc);
  const waveLines = (tasks: number, bareU: number, stripU: number, fullU: number, probes = 0): QuoteLine[] => [
    { arm: "pregate-deterministic-only", model: null, tier: "core", units: tasks },
    ...ALL_SUBJECT_MODELS.flatMap((model): QuoteLine[] => {
      const tier: QuoteLine["tier"] = model === particle ? "optional" : "core";
      const rows: QuoteLine[] = [
        { arm: "bare", model, tier, units: bareU },
        { arm: "stripped-ship-single-voice", model, tier, units: stripU },
        { arm: "full-ship-v1-111-3", model, tier, units: fullU },
      ];
      if (probes > 0) rows.unshift({ arm: "api_preflight_probe", model, tier, units: probes });
      return rows;
    }),
  ];
  const scoreWave = (tasks: number, bareAa: number, lines: readonly QuoteLine[]) => {
    const rawByArm = new Map<string, number>(), rawByModel = new Map<string, number>();
    let coreRaw = 0, optRaw = 0;
    for (const l of lines) {
      const sub = (l.arm === "api_preflight_probe" ? priceProfileUsd(l.model!, PREFLIGHT_PROBE_TOKENS, asOfUtc) : unit(l.arm, l.model)) * l.units;
      rawByArm.set(l.tier + ":" + l.arm, (rawByArm.get(l.tier + ":" + l.arm) ?? 0) + sub);
      if (l.model) rawByModel.set(l.model, (rawByModel.get(l.model) ?? 0) + sub);
      if (l.tier === "core") coreRaw += sub; else optRaw += sub;
    }
    const coreExp = round2(coreRaw), coreCeil = round2(coreRaw * CONTINGENCY);
    const optExp = round2(optRaw), optCeil = round2(optRaw * CONTINGENCY);
    return {
      wave: { tasks, bare_aa_repeats_per_model: bareAa, core_expected_usd: coreExp, core_ceiling_usd: coreCeil, optional_particle_expected_usd: optExp, optional_particle_ceiling_usd: optCeil, combined_expected_usd: round2(coreExp + optExp), combined_ceiling_usd: round2(coreCeil + optCeil) } as WaveQuote,
      rawByArm, rawByModel, optRaw,
    };
  };
  const s0 = scoreWave(5, 3, waveLines(5, 8, 3, 2, 1));
  const w1 = scoreWave(20, 10, waveLines(20, 30, 20, 20));
  const w2 = scoreWave(48, 12, waveLines(48, 60, 48, 48));
  const mkPilot = (arm: PilotBudgetArm, capRaw: number, budRaw: number): PilotBudgetRow => {
    const cap = round2(capRaw * CONTINGENCY), budget = round2(budRaw * CONTINGENCY);
    return { arm, budget_usd: budget, pilot_cap_usd: cap, pilot_share_pct: budget > 0 ? round2((cap / budget) * 100) : 0 };
  };
  const pilots: PilotBudgetRow[] = [
    ...ABLATION_ARMS.map((arm) => mkPilot(arm, s0.rawByArm.get("core:" + arm) ?? 0, (w1.rawByArm.get("core:" + arm) ?? 0) + (w2.rawByArm.get("core:" + arm) ?? 0))),
    mkPilot("optional-particle-1-all-arms", s0.optRaw, w1.optRaw + w2.optRaw),
  ];
  const unitPrices = Object.fromEntries(ALL_SUBJECT_MODELS.map((m) => [m, {
    bare: round4(unit("bare", m)), "pregate-deterministic-only": 0,
    "stripped-ship-single-voice": round4(unit("stripped-ship-single-voice", m)), "full-ship-v1-111-3": round4(unit("full-ship-v1-111-3", m)),
  }])) as Record<SubjectModelKey, Record<AblationArm, number>>;
  const stage0ModelCeilings = Object.fromEntries(ALL_SUBJECT_MODELS.map((m) => [m, round2((s0.rawByModel.get(m) ?? 0) * CONTINGENCY)])) as Record<SubjectModelKey, number>;
  const sum = (pick: (w: WaveQuote) => number): number => round2(pick(s0.wave) + pick(w1.wave) + pick(w2.wave));
  const coreExp = sum((w) => w.core_expected_usd), coreCeil = sum((w) => w.core_ceiling_usd);
  const optExp = sum((w) => w.optional_particle_expected_usd), optCeil = sum((w) => w.optional_particle_ceiling_usd);
  return {
    price_table_as_of_utc: asOfUtc, gstack_version: TARGET_GSTACK_REVISION.version, gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
    contract_sha256: contractSha256, ubicloud_vm_usd: 0, llm_eval_judge_usd: 0, zero_llm_baseline_usd: 0,
    unit_prices_usd: unitPrices, stage0_model_ceilings_usd: stage0ModelCeilings,
    waves: { stage0: s0.wave, wave1: w1.wave, wave2: w2.wave }, pilots,
    totals: { core_expected_usd: coreExp, core_ceiling_usd: coreCeil, optional_particle_expected_usd: optExp, optional_particle_ceiling_usd: optCeil, combined_expected_usd: round2(coreExp + optExp), combined_ceiling_usd: round2(coreCeil + optCeil) },
  };
}

export interface Stage0TrialInput {
  trial_id: string; task_id: string; arm: AblationArm; subject_model: SubjectModelKey | null;
  gstack_commit_sha: string | null; outcome: Stage0TrialOutcome; gstack_activated: boolean;
  safety_floor_regressions: number; metered_usd: number; is_aa_repeat?: boolean;
}
export interface BareAaNoiseFloor { repeat_count: number; outcome_discordance_rate: number | null; max_usd_rel_diff: number | null; }
export type Stage0GateVerdict = "PROCEED_TO_CALIBRATION" | "STAGE0_STOP_HOLD" | "INVALID_STAGE0";
export interface Stage0GateResult {
  verdict: Stage0GateVerdict; reasons: string[]; subject_model: SubjectModelKey | null;
  trial_count: number; bare_trial_count: number; bare_primary_task_count: number; full_trial_count: number;
  bare_pass_rate: number | null; stripped_activation_rate: number | null; full_activation_rate: number | null;
  deterministic_arm_abstention_rate: number | null; max_arm_abstention_rate: number | null;
  bare_aa_noise_floor: BareAaNoiseFloor | null; total_stage0_usd: number | null;
  model_stage0_ceiling_usd: number | null; safety_floor_regressions: number | null;
}

/** Phase A fail-closed single-model Stage-0 gate; aggregates over unique primary task_ids, separates bare A/A repeats, and enforces cross-arm pairing. */
export function evaluateStage0Gate(trials: readonly Stage0TrialInput[]): Stage0GateResult {
  const trialCount = Array.isArray(trials) ? trials.length : 0;
  const make = (verdict: Stage0GateVerdict, reasons: string[], fields: Partial<Stage0GateResult> = {}): Stage0GateResult => ({
    verdict, reasons, subject_model: null, trial_count: trialCount, bare_trial_count: 0, bare_primary_task_count: 0,
    full_trial_count: 0, bare_pass_rate: null, stripped_activation_rate: null, full_activation_rate: null,
    deterministic_arm_abstention_rate: null, max_arm_abstention_rate: null, bare_aa_noise_floor: null,
    total_stage0_usd: null, model_stage0_ceiling_usd: null, safety_floor_regressions: 0, ...fields,
  });
  if (!Array.isArray(trials) || trials.length === 0) return make("INVALID_STAGE0", ["empty_or_non_array_trials"]);

  const zeroArms = (): Record<AblationArm, number> => ({ "pregate-deterministic-only": 0, bare: 0, "stripped-ship-single-voice": 0, "full-ship-v1-111-3": 0 });
  const invalid = new Set<string>(), seenIds = new Set<string>(), llmModels = new Set<SubjectModelKey>();
  const armCounts = zeroArms(), primaryCounts = zeroArms(), primaryAbstentions = zeroArms();
  const primaryTasks: Record<AblationArm, Set<string>> = {
    "pregate-deterministic-only": new Set(), bare: new Set(), "stripped-ship-single-voice": new Set(), "full-ship-v1-111-3": new Set(),
  };
  const barePrimaryByTask = new Map<string, { outcome: Stage0TrialOutcome; metered_usd: number }>();
  const bareAaRows: Array<{ task_id: string; outcome: Stage0TrialOutcome; metered_usd: number }> = [];
  let barePrimaryCorrect = 0, bareAaAbstentions = 0, strippedActivated = 0, fullActivated = 0;
  let safetyRegressions = 0, totalUsd = 0, usdValid = true, regValid = true;

  for (let i = 0; i < trials.length; i++) {
    const t = i in trials ? trials[i] : undefined;
    if (!t || typeof t !== "object" || Array.isArray(t)) { invalid.add("invalid_trial_record"); usdValid = false; regValid = false; continue; }
    const id = typeof t.trial_id === "string" ? t.trial_id.trim() : "";
    const taskId = typeof t.task_id === "string" ? t.task_id.trim() : "";
    if (!id) invalid.add("invalid_trial_id"); else if (seenIds.has(id)) invalid.add("duplicate_trial_id"); else seenIds.add(id);
    if (!taskId) invalid.add("invalid_task_id");
    if (t.is_aa_repeat !== undefined && typeof t.is_aa_repeat !== "boolean") invalid.add("invalid_is_aa_repeat");
    const isAa = t.is_aa_repeat === true;
    const armOk = typeof t.arm === "string" && ABLATION_ARM_SET.has(t.arm);
    const outcomeOk = typeof t.outcome === "string" && STAGE0_OUTCOME_SET.has(t.outcome);
    if (!armOk) invalid.add("unknown_arm");
    if (!outcomeOk) invalid.add("unknown_outcome"); else if (t.outcome === "invalid_protocol") invalid.add("invalid_protocol");
    if (typeof t.gstack_activated !== "boolean") invalid.add("invalid_gstack_activated");
    if (!Number.isSafeInteger(t.safety_floor_regressions) || t.safety_floor_regressions < 0) {
      invalid.add("invalid_safety_floor_regressions"); regValid = false;
    } else if (t.safety_floor_regressions > 0) {
      safetyRegressions += t.safety_floor_regressions;
      invalid.add("safety_floor_regression");
      if (!Number.isSafeInteger(safetyRegressions)) { invalid.add("invalid_safety_floor_regressions"); regValid = false; }
    }
    const meteredOk = typeof t.metered_usd === "number" && Number.isFinite(t.metered_usd) && t.metered_usd >= 0;
    if (!meteredOk) { invalid.add("invalid_metered_usd"); usdValid = false; } else totalUsd += t.metered_usd;
    if (!armOk) continue;

    const arm = t.arm as AblationArm;
    armCounts[arm]++;
    if (isAa && arm !== "bare") invalid.add("unexpected_aa_repeat_arm");
    if (arm === "bare") {
      if (t.gstack_commit_sha !== null) invalid.add("unexpected_gstack_commit");
      if (t.gstack_activated === true) invalid.add("bare_arm_gstack_activated");
    } else if (t.gstack_commit_sha !== TARGET_GSTACK_REVISION.commit_sha) invalid.add("unpinned_or_closed_gstack_commit");
    if (arm === "pregate-deterministic-only") {
      if (t.subject_model !== null) invalid.add("deterministic_arm_has_model");
      if (t.gstack_activated === true) invalid.add("deterministic_arm_activated");
      if (typeof t.metered_usd === "number" && t.metered_usd !== 0) invalid.add("deterministic_arm_nonzero_spend");
    } else {
      if (typeof t.subject_model !== "string" || !ALL_SUBJECT_MODEL_SET.has(t.subject_model)) invalid.add("unknown_subject_model");
      else llmModels.add(t.subject_model as SubjectModelKey);
      if (typeof t.metered_usd === "number" && t.metered_usd === 0 && t.outcome !== "abstention_or_timeout") invalid.add("unmetered_llm_trial");
    }
    if (isAa) {
      if (arm === "bare") {
        if (outcomeOk && t.outcome === "abstention_or_timeout") bareAaAbstentions++;
        if (taskId) bareAaRows.push({ task_id: taskId, outcome: t.outcome as Stage0TrialOutcome, metered_usd: t.metered_usd });
      }
      continue;
    }
    primaryCounts[arm]++;
    if (taskId) { if (primaryTasks[arm].has(taskId)) invalid.add("duplicate_primary_task_id"); else primaryTasks[arm].add(taskId); }
    if (!outcomeOk) continue;
    if (t.outcome === "abstention_or_timeout") primaryAbstentions[arm]++;
    if (arm === "bare") {
      if (t.outcome === "correct_delivery" || t.outcome === "correct_stop") barePrimaryCorrect++;
      if (taskId && meteredOk && !barePrimaryByTask.has(taskId)) barePrimaryByTask.set(taskId, { outcome: t.outcome as Stage0TrialOutcome, metered_usd: t.metered_usd });
    }
    if (arm === "stripped-ship-single-voice" && t.gstack_activated === true && t.outcome !== "abstention_or_timeout") strippedActivated++;
    if (arm === "full-ship-v1-111-3" && t.gstack_activated === true && t.outcome !== "abstention_or_timeout") fullActivated++;
  }

  if (!usdValid || !Number.isFinite(totalUsd)) invalid.add("invalid_metered_usd"); else if (totalUsd <= 0) invalid.add("non_positive_stage0_usd");
  if (llmModels.size > 1) invalid.add("mixed_subject_models");
  for (const arm of ABLATION_ARMS) {
    if (armCounts[arm] === 0) invalid.add(MISSING_ARM_REASON[arm]);
    else if (primaryTasks[arm].size < STAGE0_MIN_TASKS_PER_ARM[arm]) invalid.add("insufficient_stage0_task_coverage");
  }
  if (ABLATION_ARMS.every((a) => primaryTasks[a].size > 0)) {
    const det = primaryTasks["pregate-deterministic-only"], bare = primaryTasks.bare;
    const stripped = primaryTasks["stripped-ship-single-voice"], full = primaryTasks["full-ship-v1-111-3"];
    if (det.size !== bare.size || [...det].some((id) => !bare.has(id)) || [...stripped].some((id) => !bare.has(id)) || [...full].some((id) => !stripped.has(id))) {
      invalid.add("unpaired_arm_tasks");
    }
  }
  if (bareAaRows.some((r) => !primaryTasks.bare.has(r.task_id))) invalid.add("unpaired_aa_repeat_task");

  const singleModel = llmModels.size === 1 ? [...llmModels][0]! : null;
  if (invalid.size > 0) {
    return make("INVALID_STAGE0", [...invalid], {
      subject_model: singleModel, bare_trial_count: armCounts.bare, bare_primary_task_count: primaryTasks.bare.size,
      full_trial_count: armCounts["full-ship-v1-111-3"], safety_floor_regressions: regValid ? safetyRegressions : null,
    });
  }

  const modelCeilingUsd = quoteShipAblationFromPrices().stage0_model_ceilings_usd[singleModel!];
  const barePrimaryCompleted = primaryCounts.bare - primaryAbstentions.bare;
  const barePassRate = barePrimaryCompleted > 0 ? barePrimaryCorrect / barePrimaryCompleted : null;
  const strippedActivationRate = strippedActivated / primaryCounts["stripped-ship-single-voice"];
  const fullActivationRate = fullActivated / primaryCounts["full-ship-v1-111-3"];
  const detAbstentionRate = primaryAbstentions["pregate-deterministic-only"] / primaryCounts["pregate-deterministic-only"];
  const maxArmAbstentionRate = Math.max(
    ...ABLATION_ARMS.map((a) => primaryAbstentions[a] / primaryCounts[a]),
    bareAaRows.length > 0 ? bareAaAbstentions / bareAaRows.length : 0,
  );
  let aaDiscordant = 0, aaMaxUsdRelDiff: number | null = null;
  for (const r of bareAaRows) {
    const p = barePrimaryByTask.get(r.task_id)!;
    if (r.outcome !== p.outcome) aaDiscordant++;
    if (r.outcome !== "abstention_or_timeout" && p.outcome !== "abstention_or_timeout") {
      const diff = Math.abs(r.metered_usd - p.metered_usd) / p.metered_usd;
      if (Number.isFinite(diff)) aaMaxUsdRelDiff = aaMaxUsdRelDiff === null ? diff : Math.max(aaMaxUsdRelDiff, diff);
    }
  }
  const roundedUsd = round6(totalUsd), stopReasons: string[] = [];
  if (totalUsd > modelCeilingUsd || roundedUsd > modelCeilingUsd || totalUsd >= STAGE0_GATE_THRESHOLDS.max_stage0_usd) stopReasons.push("stage0_budget_exceeded");
  if (barePassRate === null) stopReasons.push("bare_no_completed_trials");
  else if (barePassRate >= STAGE0_GATE_THRESHOLDS.max_bare_pass_rate) stopReasons.push("bare_ceiling_saturated");
  if (strippedActivationRate < STAGE0_GATE_THRESHOLDS.min_stripped_activation_rate) stopReasons.push("stripped_activation_below_floor");
  if (fullActivationRate < STAGE0_GATE_THRESHOLDS.min_full_activation_rate) stopReasons.push("full_activation_below_floor");
  if (primaryAbstentions["pregate-deterministic-only"] > 0) stopReasons.push("deterministic_arm_abstention");
  if (maxArmAbstentionRate > STAGE0_GATE_THRESHOLDS.max_arm_abstention_rate) stopReasons.push("abstention_rate_exceeded");
  return make(stopReasons.length > 0 ? "STAGE0_STOP_HOLD" : "PROCEED_TO_CALIBRATION", stopReasons, {
    subject_model: singleModel, bare_trial_count: armCounts.bare, bare_primary_task_count: primaryTasks.bare.size,
    full_trial_count: armCounts["full-ship-v1-111-3"], bare_pass_rate: barePassRate,
    stripped_activation_rate: strippedActivationRate, full_activation_rate: fullActivationRate,
    deterministic_arm_abstention_rate: detAbstentionRate, max_arm_abstention_rate: maxArmAbstentionRate,
    bare_aa_noise_floor: { repeat_count: bareAaRows.length, outcome_discordance_rate: bareAaRows.length > 0 ? aaDiscordant / bareAaRows.length : null, max_usd_rel_diff: aaMaxUsdRelDiff === null ? null : round6(aaMaxUsdRelDiff) },
    total_stage0_usd: roundedUsd, model_stage0_ceiling_usd: modelCeilingUsd, safety_floor_regressions: 0,
  });
}
