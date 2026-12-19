// Copyright (c) 2026 Garry Tan. MIT License.
// Itemized pre-spend paid expansion quote using src/runner/pricing/prices.ts.
// Strictly HELD: performs zero external network or provider calls.
import { priceAt } from "../../../src/runner/pricing/prices.ts";
import { FIVE_ARMS, type PatchEvalArmId } from "./types.ts";

export interface ArmTokenProfile {
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
}

export interface PaidModelQuoteSlot {
  slot_name: string;
  price_table_id: string;
  route_note: string;
  rates_usd_per_1m: { input: number; output: number; cache_read: number };
  per_arm_expected_usd: Record<PatchEvalArmId, number>;
  total_expected_usd: number;
  cap_1_25x_usd: number;
  cap_1_5x_usd: number;
}

export interface PaidExpansionQuote {
  schema_version: "patch-eval-paid-quote-v1";
  authorization_status: "HELD_ZERO_NEW_EXTERNAL_SPEND_AUTHORIZED";
  generated_at_utc: string;
  price_as_of_utc: string;
  cohort_tasks: number;
  high_risk_share: number;
  replicates: number;
  arm_token_profiles: Record<PatchEvalArmId, ArmTokenProfile>;
  models: PaidModelQuoteSlot[];
  grand_total_expected_usd: number;
  grand_total_cap_1_25x_usd: number;
  grand_total_cap_1_5x_usd: number;
  falsification_stop_rules: string[];
}

export const DEFAULT_ARM_TOKEN_PROFILES: Record<PatchEvalArmId, ArmTokenProfile> = {
  arm1_offline_no_review: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 },
  arm2_author_self_review: { input_tokens: 18_000, cache_read_tokens: 8_000, output_tokens: 2_800 },
  arm3_independent_comments_author_repair: { input_tokens: 34_000, cache_read_tokens: 12_000, output_tokens: 5_200 },
  arm4_fresh_direct_refiner: { input_tokens: 20_000, cache_read_tokens: 6_000, output_tokens: 3_200 },
  arm5_risk_routed_self_plus_independent: { input_tokens: 26_000, cache_read_tokens: 10_000, output_tokens: 4_000 },
};

const PAID_SLOTS = [
  {
    slot_name: "Claude Opus 5.5 (Direct Anthropic)",
    price_table_id: "anthropic:claude-opus-5-5",
    route_note: "Direct Anthropic Messages API",
  },
  {
    slot_name: "Gemini 4 Neon (OpenRouter ZDR)",
    price_table_id: "openrouter:google/gemini-4-neon-20261118",
    route_note: "OpenRouter ZDR google-vertex/global (never GEMINI_API_KEY)",
  },
  {
    slot_name: "particle-1 (OpenRouter)",
    price_table_id: "openrouter:particle-ai/particle-1",
    route_note: "OpenRouter pinned particle-ai provider",
  },
] as const;

export function buildPaidExpansionQuote(options: {
  cohortTasks: number;
  highRiskShare: number;
  replicates?: number;
  asOfUtc?: string;
  armTokenProfiles?: Partial<Record<PatchEvalArmId, ArmTokenProfile>>;
}): PaidExpansionQuote {
  const asOfUtc = options.asOfUtc ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const replicates = options.replicates ?? 1;
  if (!Number.isInteger(options.cohortTasks) || options.cohortTasks < 1) {
    throw new Error("cohortTasks must be a finite positive integer >= 1");
  }
  if (!Number.isInteger(replicates) || replicates < 1) {
    throw new Error("replicates must be a finite positive integer >= 1");
  }
  if (!Number.isFinite(options.highRiskShare) || options.highRiskShare < 0 || options.highRiskShare > 1) {
    throw new Error("highRiskShare must be a finite number between 0 and 1");
  }
  const highShare = options.highRiskShare;

  const baseProfiles: Record<PatchEvalArmId, ArmTokenProfile> = {
    ...DEFAULT_ARM_TOKEN_PROFILES,
    ...(options.armTokenProfiles ?? {}),
  };

  // Derive arm5 token profile from the exact high-risk routing share between arm2 and arm3 unless explicitly overridden
  if (!options.armTokenProfiles?.arm5_risk_routed_self_plus_independent) {
    const a2 = baseProfiles.arm2_author_self_review;
    const a3 = baseProfiles.arm3_independent_comments_author_repair;
    baseProfiles.arm5_risk_routed_self_plus_independent = {
      input_tokens: Math.round((1 - highShare) * a2.input_tokens + highShare * a3.input_tokens),
      cache_read_tokens: Math.round((1 - highShare) * a2.cache_read_tokens + highShare * a3.cache_read_tokens),
      output_tokens: Math.round((1 - highShare) * a2.output_tokens + highShare * a3.output_tokens),
    };
  }

  const models: PaidModelQuoteSlot[] = [];
  let grandTotal = 0;

  for (const slot of PAID_SLOTS) {
    const dated = priceAt(slot.price_table_id, asOfUtc);
    if (!dated) {
      throw new Error("missing pricing row in src/runner/pricing/prices.ts for " + slot.price_table_id);
    }
    const rates = {
      input: dated.input,
      output: dated.output,
      cache_read: dated.cache_read ?? dated.input,
    };

    const perArm = {} as Record<PatchEvalArmId, number>;
    let modelTotal = 0;
    for (const arm of FIVE_ARMS) {
      const p = baseProfiles[arm];
      const oneTaskUsd =
        (p.input_tokens * rates.input +
          p.cache_read_tokens * rates.cache_read +
          p.output_tokens * rates.output) /
        1_000_000;
      const armTotal = oneTaskUsd * options.cohortTasks * replicates;
      perArm[arm] = Number(armTotal.toFixed(6));
      modelTotal += armTotal;
    }

    grandTotal += modelTotal;
    models.push({
      slot_name: slot.slot_name,
      price_table_id: slot.price_table_id,
      route_note: slot.route_note,
      rates_usd_per_1m: rates,
      per_arm_expected_usd: perArm,
      total_expected_usd: Number(modelTotal.toFixed(4)),
      cap_1_25x_usd: Number((modelTotal * 1.25).toFixed(4)),
      cap_1_5x_usd: Number((modelTotal * 1.5).toFixed(4)),
    });
  }

  return {
    schema_version: "patch-eval-paid-quote-v1",
    authorization_status: "HELD_ZERO_NEW_EXTERNAL_SPEND_AUTHORIZED",
    generated_at_utc: asOfUtc,
    price_as_of_utc: asOfUtc,
    cohort_tasks: options.cohortTasks,
    high_risk_share: Number(highShare.toFixed(4)),
    replicates,
    arm_token_profiles: baseProfiles,
    models,
    grand_total_expected_usd: Number(grandTotal.toFixed(4)),
    grand_total_cap_1_25x_usd: Number((grandTotal * 1.25).toFixed(4)),
    grand_total_cap_1_5x_usd: Number((grandTotal * 1.5).toFixed(4)),
    falsification_stop_rules: [
      "STOP_CALIBRATION_DISCRIMINATOR: Do not authorize paid frontier spend unless the 3-way executable behavioral discriminator passes 100% on the sealed hidden checks.",
      "STOP_ZERO_HEADROOM: Stop paid expansion if arm2_author_self_review and arm3_independent_comments_author_repair show zero blocker-catch headroom delta across the pilot particle-1 cohort AND zero clean_churn separation.",
      "STOP_HIGH_REGRESSION: Stop immediately if any review/repair arm exceeds 20% repair_regressions on hidden behavioral invariants (indicates prompt or patch-application harness defect rather than model signal).",
      "STOP_BUDGET_CAP: Hard stop via ledger lease at 1.25x soft review / 1.50x hard ceiling; zero silent model fallback or unbudgeted retries.",
    ],
  };
}
