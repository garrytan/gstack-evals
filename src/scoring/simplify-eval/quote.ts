// Copyright (c) 2026 Garry Tan. MIT License.
// Standalone all-in USD quote calculator for /gstack-simplify (simplify-279402.v1).
// Prices LLM tokens strictly from src/runner/pricing/prices.ts with zero hardcoded token rates.

import { priceAt, type ChatPrice, type TokenPrices } from "../../runner/pricing/prices.ts";
import { FRONTIER_MODEL_ROUTES } from "./contract.ts";
import { exactMcNemarMddPp, wilsonCi95 } from "./scorer.ts";
import {
  PAIRED_CONDITIONS,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_THRESHOLDS,
  type PairedConditionId,
  type SimplifyModelSlot,
  type SimplifyPricingModelKey,
} from "./types.ts";

export const SIMPLIFY_QUOTE_PRICE_AS_OF_UTC = "2026-12-14T16:00:00Z";

/** Ephemeral Ubicloud standard-4 (4 vCPU) hourly compute planning reference for isolated Docker waves. */
export const STANDARD4_VM_HOURLY_USD = 0.16;

export interface SessionTokenVolume {
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output_tokens: number;
}

const ZERO_TOKENS: SessionTokenVolume = {
  uncached_input: 0,
  cache_read: 0,
  cache_write: 0,
  output_tokens: 0,
};

/** 1-call live API key/quota preflight probe per frontier model before paid execution. */
export const PREFLIGHT_PROBE_TOKENS: SessionTokenVolume = {
  uncached_input: 64,
  cache_read: 0,
  cache_write: 0,
  output_tokens: 16,
};

/**
 * Empirically anchored upfront simplification token volumes per task by condition.
 * untouched-original performs zero upfront simplification ($0 upfront cost).
 */
export const UPFRONT_TOKEN_VOLUMES: Readonly<Record<PairedConditionId, SessionTokenVolume>> = {
  "untouched-original": ZERO_TOKENS,
  "direct-prompt": {
    uncached_input: 16_000,
    cache_read: 95_000,
    cache_write: 10_000,
    output_tokens: 9_000,
  },
  "strongest-existing-gstack": {
    uncached_input: 18_000,
    cache_read: 120_000,
    cache_write: 14_000,
    output_tokens: 10_500,
  },
  "simplify-single-pass": {
    uncached_input: 17_000,
    cache_read: 110_000,
    cache_write: 12_000,
    output_tokens: 10_000,
  },
  "simplify-3-role": {
    uncached_input: 32_000,
    cache_read: 220_000,
    cache_write: 22_000,
    output_tokens: 18_000,
  },
};

/**
 * Conservative blinded unseen follow-up token volume per task, held uniform across all 5
 * paired conditions so ceiling budgets never under-reserve.
 */
export const BLINDED_FOLLOWUP_TOKENS: SessionTokenVolume = {
  uncached_input: 18_000,
  cache_read: 115_000,
  cache_write: 12_000,
  output_tokens: 10_500,
};

const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10000) / 10000;

function activeRates(row: ChatPrice, volume: SessionTokenVolume): TokenPrices {
  const totalInput = volume.uncached_input + volume.cache_read + volume.cache_write;
  if (row.long && totalInput > row.long.above_input_tokens) return row.long;
  return row;
}

/** Prices a token volume strictly from src/runner/pricing/prices.ts. */
export function priceTokensUsd(
  pricingModelId: SimplifyPricingModelKey,
  volume: SessionTokenVolume,
  asOfUtc = SIMPLIFY_QUOTE_PRICE_AS_OF_UTC,
): number {
  const row = priceAt(pricingModelId, asOfUtc, "standard");
  if (!row) throw new Error("missing pricing row in src/runner/pricing/prices.ts for " + pricingModelId);
  const rates = activeRates(row, volume);
  const cacheReadRate = rates.cache_read ?? rates.input;
  const cacheWriteRate = rates.cache_write ?? rates.input;
  return (
    (volume.uncached_input * rates.input +
      volume.cache_read * cacheReadRate +
      volume.cache_write * cacheWriteRate +
      volume.output_tokens * rates.output) /
    1_000_000
  );
}

export interface PerTaskConditionCost {
  model_slot: SimplifyModelSlot;
  pricing_model_id: SimplifyPricingModelKey;
  condition_id: PairedConditionId;
  upfront_usd: number;
  followup_usd: number;
  total_per_task_usd: number;
}

export interface WaveQuoteRow {
  model_slot: SimplifyModelSlot;
  pricing_model_id: SimplifyPricingModelKey;
  condition_id: PairedConditionId;
  tasks: number;
  followup_attempts_per_task: number;
  upfront_sessions: number;
  followup_sessions: number;
  upfront_expected_usd: number;
  followup_expected_usd: number;
  total_expected_usd: number;
}

export interface SimplifyWaveQuote {
  wave_id: "stage0_smoke" | "calibration_paired" | "sealed_confirmation_paired";
  name: string;
  tasks_in_cohort: number;
  followup_attempts_per_task: number;
  strata: {
    "real-simplification-with-followup": number;
    "tempting-false-duplicate": number;
    "no-edit-is-right": number;
  };
  languages_covered: readonly string[];
  execution_backend: "local-docker" | "ubicloud-standard-4-docker";
  contingency_multiplier: number;
  preflight_probes_usd: number;
  upfront_sessions: number;
  followup_sessions: number;
  paired_evaluations: number;
  upfront_expected_usd: number;
  followup_expected_usd: number;
  api_expected_usd: number;
  api_ceiling_usd: number;
  vm_expected_hours: number;
  vm_expected_usd: number;
  vm_ceiling_usd: number;
  all_in_expected_usd: number;
  all_in_ceiling_usd: number;
  rows: WaveQuoteRow[];
}

export interface ArmPilotComplianceRow {
  condition_id: PairedConditionId;
  counted_api_ceiling_usd: number;
  pilot_api_ceiling_usd: number;
  pilot_share_of_counted_pct: number;
  within_10pct_rule: boolean;
}

export interface SimplifyEvalQuote {
  price_table_as_of_utc: string;
  llm_eval_judge_usd: 0;
  budget_transfer_usd: 0;
  native_approval_required_before_paid_trials: true;
  per_task_costs: Record<SimplifyModelSlot, Record<PairedConditionId, PerTaskConditionCost>>;
  waves: {
    stage0_smoke: SimplifyWaveQuote;
    calibration_paired: SimplifyWaveQuote;
    sealed_confirmation_paired: SimplifyWaveQuote;
  };
  totals: {
    paired_evaluations: number;
    upfront_sessions: number;
    followup_sessions: number;
    upfront_expected_usd: number;
    followup_expected_usd: number;
    api_expected_usd: number;
    api_ceiling_usd: number;
    vm_expected_usd: number;
    vm_ceiling_usd: number;
    all_in_expected_usd: number;
    all_in_ceiling_usd: number;
    optional_untouched_calibration_reuse_savings_expected_usd: number;
    optional_untouched_calibration_reuse_savings_ceiling_usd: number;
  };
  arm_pilot_compliance: ArmPilotComplianceRow[];
  confirmation_power: {
    n_total_tasks: number;
    n_per_stratum: number;
    n_per_language: number;
    min_repo_clusters: number;
    wilson_half_width_all_tasks_at_50pct: number;
    wilson_half_width_stratum_at_50pct: number;
    mcnemar_mdd_pp_all_tasks_disc25: number | null;
    mcnemar_mdd_pp_all_tasks_disc35: number | null;
  };
}

function perTaskCost(
  slot: SimplifyModelSlot,
  condition: PairedConditionId,
  asOfUtc: string,
): PerTaskConditionCost {
  const pricingId = FRONTIER_MODEL_ROUTES[slot].pricing_model_id;
  const upfront = priceTokensUsd(pricingId, UPFRONT_TOKEN_VOLUMES[condition], asOfUtc);
  const followup = priceTokensUsd(pricingId, BLINDED_FOLLOWUP_TOKENS, asOfUtc);
  return {
    model_slot: slot,
    pricing_model_id: pricingId,
    condition_id: condition,
    upfront_usd: round4(upfront),
    followup_usd: round4(followup),
    total_per_task_usd: round4(upfront + followup),
  };
}

function buildWaveQuote(input: {
  wave_id: SimplifyWaveQuote["wave_id"];
  name: string;
  tasks_in_cohort: number;
  followup_attempts_per_task: number;
  strata: SimplifyWaveQuote["strata"];
  languages_covered: readonly string[];
  execution_backend: SimplifyWaveQuote["execution_backend"];
  contingency_multiplier: number;
  include_preflight_probes: boolean;
  vm_expected_hours: number;
  asOfUtc: string;
}): SimplifyWaveQuote {
  let probesUsd = 0;
  if (input.include_preflight_probes) {
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      probesUsd += priceTokensUsd(
        FRONTIER_MODEL_ROUTES[slot].pricing_model_id,
        PREFLIGHT_PROBE_TOKENS,
        input.asOfUtc,
      );
    }
  }

  const rows: WaveQuoteRow[] = [];
  let upfrontSum = 0;
  let followupSum = 0;
  let upfrontSessions = 0;
  let followupSessions = 0;
  let pairedEvals = 0;

  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const pricingId = FRONTIER_MODEL_ROUTES[slot].pricing_model_id;
    for (const cond of PAIRED_CONDITIONS) {
      const unitUpfront = priceTokensUsd(pricingId, UPFRONT_TOKEN_VOLUMES[cond], input.asOfUtc);
      const unitFollowup = priceTokensUsd(pricingId, BLINDED_FOLLOWUP_TOKENS, input.asOfUtc);
      const upSessions = cond === "untouched-original" ? 0 : input.tasks_in_cohort;
      const fuSessions = input.tasks_in_cohort * input.followup_attempts_per_task;
      const upUsd = unitUpfront * input.tasks_in_cohort;
      const fuUsd = unitFollowup * fuSessions;

      upfrontSum += upUsd;
      followupSum += fuUsd;
      upfrontSessions += upSessions;
      followupSessions += fuSessions;
      pairedEvals += input.tasks_in_cohort;

      rows.push({
        model_slot: slot,
        pricing_model_id: pricingId,
        condition_id: cond,
        tasks: input.tasks_in_cohort,
        followup_attempts_per_task: input.followup_attempts_per_task,
        upfront_sessions: upSessions,
        followup_sessions: fuSessions,
        upfront_expected_usd: round2(upUsd),
        followup_expected_usd: round2(fuUsd),
        total_expected_usd: round2(upUsd + fuUsd),
      });
    }
  }

  const apiExpectedRaw = probesUsd + upfrontSum + followupSum;
  const apiExpected = round2(apiExpectedRaw);
  const apiCeiling = round2(apiExpectedRaw * input.contingency_multiplier);
  const vmExpectedRaw = input.vm_expected_hours * STANDARD4_VM_HOURLY_USD;
  const vmExpected = round2(vmExpectedRaw);
  const vmCeiling = round2(vmExpectedRaw * input.contingency_multiplier);

  return {
    wave_id: input.wave_id,
    name: input.name,
    tasks_in_cohort: input.tasks_in_cohort,
    followup_attempts_per_task: input.followup_attempts_per_task,
    strata: input.strata,
    languages_covered: input.languages_covered,
    execution_backend: input.execution_backend,
    contingency_multiplier: input.contingency_multiplier,
    preflight_probes_usd: round4(probesUsd),
    upfront_sessions: upfrontSessions,
    followup_sessions: followupSessions,
    paired_evaluations: pairedEvals,
    upfront_expected_usd: round2(upfrontSum),
    followup_expected_usd: round2(followupSum),
    api_expected_usd: apiExpected,
    api_ceiling_usd: apiCeiling,
    vm_expected_hours: input.vm_expected_hours,
    vm_expected_usd: vmExpected,
    vm_ceiling_usd: vmCeiling,
    all_in_expected_usd: round2(apiExpected + vmExpected),
    all_in_ceiling_usd: round2(apiCeiling + vmCeiling),
    rows,
  };
}

/**
 * Computes the standalone all-in USD quote across Stage-0 smoke (<$25, <=10% pilot share),
 * disjoint multi-language calibration (N=12), and fresh sealed confirmation (N=36).
 */
export function computeSimplifyEvalQuote(
  asOfUtc = SIMPLIFY_QUOTE_PRICE_AS_OF_UTC,
): SimplifyEvalQuote {
  const stage0 = buildWaveQuote({
    wave_id: "stage0_smoke",
    name: "Wave 0: Stage-0 Mechanical Smoke (3 strata tasks x 3 models x 5 paired conditions, 1 follow-up attempt + 3 probes, local Docker)",
    tasks_in_cohort: 3,
    followup_attempts_per_task: 1,
    strata: {
      "real-simplification-with-followup": 1,
      "tempting-false-duplicate": 1,
      "no-edit-is-right": 1,
    },
    languages_covered: ["typescript", "go", "python"],
    execution_backend: "local-docker",
    contingency_multiplier: 1.2,
    include_preflight_probes: true,
    vm_expected_hours: 0,
    asOfUtc,
  });

  const calibration = buildWaveQuote({
    wave_id: "calibration_paired",
    name: "Wave 1: Disjoint Multi-Language Calibration (N=12 tasks, 4/stratum, 3/language across TS/Go/Python/Rust, 1 follow-up attempt)",
    tasks_in_cohort: 12,
    followup_attempts_per_task: 1,
    strata: {
      "real-simplification-with-followup": 4,
      "tempting-false-duplicate": 4,
      "no-edit-is-right": 4,
    },
    languages_covered: ["typescript", "go", "python", "rust"],
    execution_backend: "ubicloud-standard-4-docker",
    contingency_multiplier: 1.25,
    include_preflight_probes: false,
    vm_expected_hours: 16,
    asOfUtc,
  });

  const confirmation = buildWaveQuote({
    wave_id: "sealed_confirmation_paired",
    name: "Wave 2: Fresh Sealed Unseen Confirmation (N=36 tasks, 12/stratum, 9/language, >=18 repo clusters, 3 independent follow-up attempts for pass^3, 0 reuse)",
    tasks_in_cohort: 36,
    followup_attempts_per_task: 3,
    strata: {
      "real-simplification-with-followup": 12,
      "tempting-false-duplicate": 12,
      "no-edit-is-right": 12,
    },
    languages_covered: ["typescript", "go", "python", "rust"],
    execution_backend: "ubicloud-standard-4-docker",
    contingency_multiplier: 1.25,
    include_preflight_probes: false,
    vm_expected_hours: 112,
    asOfUtc,
  });

  const perTaskCosts = {} as Record<SimplifyModelSlot, Record<PairedConditionId, PerTaskConditionCost>>;
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    perTaskCosts[slot] = {} as Record<PairedConditionId, PerTaskConditionCost>;
    for (const cond of PAIRED_CONDITIONS) {
      perTaskCosts[slot][cond] = perTaskCost(slot, cond, asOfUtc);
    }
  }

  const armPilotCompliance: ArmPilotComplianceRow[] = PAIRED_CONDITIONS.map((cond) => {
    let upfrontPerTaskAllModels = 0;
    let followupPerAttemptAllModels = 0;
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      const pricingId = FRONTIER_MODEL_ROUTES[slot].pricing_model_id;
      upfrontPerTaskAllModels += priceTokensUsd(pricingId, UPFRONT_TOKEN_VOLUMES[cond], asOfUtc);
      followupPerAttemptAllModels += priceTokensUsd(pricingId, BLINDED_FOLLOWUP_TOKENS, asOfUtc);
    }
    const countedExpected =
      upfrontPerTaskAllModels * (12 + 36) +
      followupPerAttemptAllModels * (12 * 1 + 36 * 3);
    const countedCeiling = round2(countedExpected * 1.25);
    const pilotCeiling = round2((upfrontPerTaskAllModels + followupPerAttemptAllModels) * 3 * 1.2);
    const sharePct = countedCeiling > 0 ? round2((pilotCeiling / countedCeiling) * 100) : 0;
    return {
      condition_id: cond,
      counted_api_ceiling_usd: countedCeiling,
      pilot_api_ceiling_usd: pilotCeiling,
      pilot_share_of_counted_pct: sharePct,
      within_10pct_rule: pilotCeiling * 10 <= countedCeiling + 1e-9,
    };
  });

  // Optional zero-duplicate reuse of verified untouched-original follow-up rows on calibration ONLY (0 confirmation reuse)
  let untouchedCalUsd = 0;
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    untouchedCalUsd +=
      priceTokensUsd(FRONTIER_MODEL_ROUTES[slot].pricing_model_id, BLINDED_FOLLOWUP_TOKENS, asOfUtc) * 12;
  }

  const upfrontExpected = round2(
    stage0.upfront_expected_usd + calibration.upfront_expected_usd + confirmation.upfront_expected_usd,
  );
  const followupExpected = round2(
    stage0.followup_expected_usd + calibration.followup_expected_usd + confirmation.followup_expected_usd,
  );
  const apiExpected = round2(
    stage0.api_expected_usd + calibration.api_expected_usd + confirmation.api_expected_usd,
  );
  const apiCeiling = round2(
    stage0.api_ceiling_usd + calibration.api_ceiling_usd + confirmation.api_ceiling_usd,
  );
  const vmExpected = round2(stage0.vm_expected_usd + calibration.vm_expected_usd + confirmation.vm_expected_usd);
  const vmCeiling = round2(stage0.vm_ceiling_usd + calibration.vm_ceiling_usd + confirmation.vm_ceiling_usd);

  const [wLoAll, wHiAll] = wilsonCi95(18, 36);
  const [wLoStrat, wHiStrat] = wilsonCi95(6, 12);

  return {
    price_table_as_of_utc: asOfUtc,
    llm_eval_judge_usd: 0,
    budget_transfer_usd: 0,
    native_approval_required_before_paid_trials: true,
    per_task_costs: perTaskCosts,
    waves: {
      stage0_smoke: stage0,
      calibration_paired: calibration,
      sealed_confirmation_paired: confirmation,
    },
    totals: {
      paired_evaluations:
        stage0.paired_evaluations + calibration.paired_evaluations + confirmation.paired_evaluations,
      upfront_sessions: stage0.upfront_sessions + calibration.upfront_sessions + confirmation.upfront_sessions,
      followup_sessions: stage0.followup_sessions + calibration.followup_sessions + confirmation.followup_sessions,
      upfront_expected_usd: upfrontExpected,
      followup_expected_usd: followupExpected,
      api_expected_usd: apiExpected,
      api_ceiling_usd: apiCeiling,
      vm_expected_usd: vmExpected,
      vm_ceiling_usd: vmCeiling,
      all_in_expected_usd: round2(apiExpected + vmExpected),
      all_in_ceiling_usd: round2(apiCeiling + vmCeiling),
      optional_untouched_calibration_reuse_savings_expected_usd: round2(untouchedCalUsd),
      optional_untouched_calibration_reuse_savings_ceiling_usd: round2(untouchedCalUsd * 1.25),
    },
    arm_pilot_compliance: armPilotCompliance,
    confirmation_power: {
      n_total_tasks: 36,
      n_per_stratum: 12,
      n_per_language: 9,
      min_repo_clusters: 18,
      wilson_half_width_all_tasks_at_50pct: round2(((wHiAll - wLoAll) / 2) * 100),
      wilson_half_width_stratum_at_50pct: round2(((wHiStrat - wLoStrat) / 2) * 100),
      mcnemar_mdd_pp_all_tasks_disc25: exactMcNemarMddPp(36, 0.25),
      mcnemar_mdd_pp_all_tasks_disc35: exactMcNemarMddPp(36, 0.35),
    },
  };
}

/** Validates budget transfer invariance, Stage-0 <$25 gate, and <=10% pilot compliance per condition. */
export function validateQuoteBudgetPolicy(quote: {
  budget_transfer_usd: number;
  llm_eval_judge_usd: number;
  waves: { stage0_smoke: { all_in_ceiling_usd: number; vm_expected_usd: number } };
  arm_pilot_compliance: readonly ArmPilotComplianceRow[];
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (quote.budget_transfer_usd !== 0) {
    errors.push("BUDGET_TRANSFER_FORBIDDEN: budget_transfer_usd must be strictly 0");
  }
  if (quote.llm_eval_judge_usd !== 0) {
    errors.push("LLM_EVAL_JUDGE_SPEND_FORBIDDEN: deterministic blind grading requires $0 judge spend");
  }
  const stage0Ceiling = quote.waves.stage0_smoke.all_in_ceiling_usd;
  if (!Number.isFinite(stage0Ceiling) || stage0Ceiling < 0) {
    errors.push("STAGE0_CEILING_INVALID: stage0 all_in_ceiling_usd=" + String(stage0Ceiling));
  } else if (stage0Ceiling >= SIMPLIFY_THRESHOLDS.stage0_max_ceiling_usd) {
    errors.push(
      "STAGE0_EXCEEDS_CAP: stage0 all_in_ceiling_usd=" +
        stage0Ceiling +
        " >= " +
        SIMPLIFY_THRESHOLDS.stage0_max_ceiling_usd,
    );
  }
  if (quote.waves.stage0_smoke.vm_expected_usd !== 0) {
    errors.push("STAGE0_VM_MUST_BE_ZERO");
  }
  if (!Array.isArray(quote.arm_pilot_compliance)) {
    errors.push("ARM_PILOT_COMPLIANCE_INCOMPLETE:expected_array");
  } else {
    const seenArms = new Set<string>();
    for (const row of quote.arm_pilot_compliance) {
      if (!row || typeof row !== "object") {
        errors.push("ARM_PILOT_COMPLIANCE_INCOMPLETE:malformed_row");
        continue;
      }
      if (!(PAIRED_CONDITIONS as readonly string[]).includes(row.condition_id)) {
        errors.push("ARM_PILOT_COMPLIANCE_INCOMPLETE:unknown_condition=" + String(row.condition_id));
        continue;
      }
      if (seenArms.has(row.condition_id)) {
        errors.push("ARM_PILOT_COMPLIANCE_INCOMPLETE:duplicate_condition=" + row.condition_id);
        continue;
      }
      seenArms.add(row.condition_id);
      const numbersValid =
        Number.isFinite(row.counted_api_ceiling_usd) &&
        row.counted_api_ceiling_usd > 0 &&
        Number.isFinite(row.pilot_api_ceiling_usd) &&
        row.pilot_api_ceiling_usd >= 0 &&
        Number.isFinite(row.pilot_share_of_counted_pct) &&
        row.pilot_share_of_counted_pct >= 0;
      const ratioWithinCap =
        numbersValid && row.pilot_api_ceiling_usd * 10 <= row.counted_api_ceiling_usd + 1e-9;
      if (!numbersValid || !ratioWithinCap || row.within_10pct_rule !== true) {
        errors.push(
          "PILOT_SHARE_EXCEEDS_10PCT:" + row.condition_id + "=" + String(row.pilot_share_of_counted_pct) + "%",
        );
      }
    }
    for (const cond of PAIRED_CONDITIONS) {
      if (!seenArms.has(cond)) {
        errors.push("ARM_PILOT_COMPLIANCE_INCOMPLETE:missing_condition=" + cond);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
