// Copyright (c) 2026 Garry Tan. MIT License.
// Exact observational marginal USD quote calculator anchored to src/runner/pricing/prices.ts.
// Contains zero hardcoded per-million-token price literals (passes bun run prices:check).

import { priceAt, type TokenPrices } from "../../runner/pricing/prices.ts";
import { exactMcNemarMddPp, wilsonCi95 } from "./stats.ts";

export const QUOTE_PRICE_AS_OF_UTC = "2026-12-14T06:00:00Z";

export type QuoteModelKey =
  | "openai:gpt-6.3-astra"
  | "anthropic:claude-opus-5-5"
  | "openrouter:google/gemini-4-neon-20261118";

export interface TokenVolume {
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output_tokens: number;
}

export interface ArmUnitSpec {
  id: string;
  label: string;
  model: QuoteModelKey;
  tokens: TokenVolume;
  /** Optional second-stage adjudicator model + tokens when this row bundles a two-stage pair. */
  stage2?: {
    model: QuoteModelKey;
    tokens: TokenVolume;
  };
  /** True when this arm consumes an already-generated shared blinded discovery packet. */
  reuses_shared_discovery?: "astra_discovery";
}

/**
 * Per-PR token volumes calibrated to prior 9-PR held-out settled sessions:
 * - openai:gpt-6.3-astra current-full reproduces $1.880/PR (95% cache hit rate).
 * - anthropic:claude-opus-5-5 discovery+adjudication reproduces ~$0.596/PR (~$0.56 full single-pass).
 * - google/gemini-4-neon-20261118 routed via OpenRouter ZDR (google-vertex/global).
 */
export const ARM_TOKEN_PROFILES: Readonly<Record<string, ArmUnitSpec>> = {
  preflight_probe_astra: {
    id: "preflight_probe_astra",
    label: "1-call OpenAI Astra API preflight probe",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  preflight_probe_opus: {
    id: "preflight_probe_opus",
    label: "1-call Anthropic Opus 5.5 API preflight probe",
    model: "anthropic:claude-opus-5-5",
    tokens: { uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  preflight_probe_neon: {
    id: "preflight_probe_neon",
    label: "1-call OpenRouter ZDR Neon API preflight probe",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  bare: {
    id: "bare",
    label: "Plain no-gstack Astra 6.3 baseline",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 20000, cache_read: 180000, cache_write: 18000, output_tokens: 12000 },
  },
  "tiny-evidence-only": {
    id: "tiny-evidence-only",
    label: "Minimal single-pass evidence-only Astra 6.3",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 22000, cache_read: 200000, cache_write: 20000, output_tokens: 13500 },
  },
  "current-full": {
    id: "current-full",
    label: "Current v1.111.1.0 full /review Astra 6.3",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 35000, cache_read: 450000, cache_write: 40000, output_tokens: 25500 },
  },
  "strip-severity": {
    id: "strip-severity",
    label: "Whole-bundle strip: remove severity language",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 32000, cache_read: 400000, cache_write: 36000, output_tokens: 21000 },
  },
  "strip-checklists": {
    id: "strip-checklists",
    label: "Whole-bundle strip: remove mandatory checklists",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 25000, cache_read: 280000, cache_write: 24000, output_tokens: 17000 },
  },
  "strip-extra-reviewers": {
    id: "strip-extra-reviewers",
    label: "Whole-bundle strip: remove extra reviewers",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 26000, cache_read: 300000, cache_write: 26000, output_tokens: 16000 },
  },
  "strip-repeat-passes": {
    id: "strip-repeat-passes",
    label: "Whole-bundle strip: remove repeated passes",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 28000, cache_read: 310000, cache_write: 28000, output_tokens: 17500 },
  },
  "strip-all-four": {
    id: "strip-all-four",
    label: "Subtract all four bundles (safety floor intact)",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 21000, cache_read: 190000, cache_write: 19000, output_tokens: 12500 },
  },
  "rebuilt-single-pass": {
    id: "rebuilt-single-pass",
    label: "Add-back winner (demonstrated wins only)",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 25000, cache_read: 260000, cache_write: 24000, output_tokens: 16000 },
  },
  "astra-discovery-shared": {
    id: "astra-discovery-shared",
    label: "Stage 1 Astra 6.3 Discovery (generated ONCE per PR, blinded and reused)",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 24000, cache_read: 240000, cache_write: 22000, output_tokens: 14500 },
  },
  "astra-to-astra-adj": {
    id: "astra-to-astra-adj",
    label: "Stage 2 Adjudication: calibrated Astra 6.3 on shared blinded packet",
    model: "openai:gpt-6.3-astra",
    tokens: { uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "astra-to-opus-adj": {
    id: "astra-to-opus-adj",
    label: "Stage 2 Adjudication: Opus 5.5 on shared blinded packet",
    model: "anthropic:claude-opus-5-5",
    tokens: { uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "astra-to-neon-adj": {
    id: "astra-to-neon-adj",
    label: "Stage 2 Adjudication: Neon OpenRouter ZDR on shared blinded packet",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "opus-to-opus": {
    id: "opus-to-opus",
    label: "Two-stage Opus 5.5 Discovery -> Opus 5.5 Adjudication",
    model: "anthropic:claude-opus-5-5",
    tokens: { uncached_input: 20000, cache_read: 220000, cache_write: 22000, output_tokens: 10000 },
    stage2: {
      model: "anthropic:claude-opus-5-5",
      tokens: { uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    },
  },
  "neon-to-neon": {
    id: "neon-to-neon",
    label: "Two-stage Neon ZDR Discovery -> Neon ZDR Adjudication",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { uncached_input: 24000, cache_read: 240000, cache_write: 22000, output_tokens: 14500 },
    stage2: {
      model: "openrouter:google/gemini-4-neon-20261118",
      tokens: { uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    },
  },
  "neon-current-full": {
    id: "neon-current-full",
    label: "Current Neon ZDR full /review control",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { uncached_input: 35000, cache_read: 450000, cache_write: 40000, output_tokens: 25500 },
  },
};

export function resolveModelPricing(model: QuoteModelKey, asOfUtc = QUOTE_PRICE_AS_OF_UTC): TokenPrices {
  const row = priceAt(model, asOfUtc, "standard");
  if (!row) throw new Error("E_MISSING_PRICE: model not found in src/runner/pricing/prices.ts: " + model);
  return row;
}

export function priceTokensUsd(
  model: QuoteModelKey,
  tokens: TokenVolume,
  asOfUtc = QUOTE_PRICE_AS_OF_UTC,
): number {
  const row = resolveModelPricing(model, asOfUtc);
  const cacheRead = row.cache_read ?? row.input;
  const cacheWrite = row.cache_write ?? row.input;
  return (
    (tokens.uncached_input * row.input +
      tokens.cache_read * cacheRead +
      tokens.cache_write * cacheWrite +
      tokens.output_tokens * row.output) /
    1_000_000
  );
}

export function armPerUnitUsd(spec: ArmUnitSpec, asOfUtc = QUOTE_PRICE_AS_OF_UTC): number {
  const s1 = priceTokensUsd(spec.model, spec.tokens, asOfUtc);
  const s2 = spec.stage2 ? priceTokensUsd(spec.stage2.model, spec.stage2.tokens, asOfUtc) : 0;
  return s1 + s2;
}

export interface WaveLineItem {
  id: string;
  label: string;
  model: string;
  units: number;
  unit_usd: number;
  subtotal_usd: number;
}

export interface WaveQuote {
  wave_id: "stage0_smoke" | "calibration_ablation" | "unseen_confirmation";
  name: string;
  prs: number;
  strata: { clean_pr: number; large_diff: number; serious_defect: number };
  items: WaveLineItem[];
  expected_usd: number;
  contingency_multiplier: number;
  ceiling_usd: number;
  without_discovery_reuse_usd: number;
  discovery_reuse_savings_usd: number;
  discovery_reuse_savings_pct: number;
}

export interface FullMarginalQuote {
  price_table_as_of_utc: string;
  ubicloud_vm_usd: 0;
  llm_eval_judge_usd: 0;
  waves: {
    stage0_smoke: WaveQuote;
    calibration_ablation: WaveQuote;
    unseen_confirmation: WaveQuote;
  };
  totals: {
    expected_usd: number;
    ceiling_usd: number;
    without_discovery_reuse_usd: number;
    discovery_reuse_savings_usd: number;
    discovery_reuse_savings_pct: number;
  };
  confirmation_power: {
    n_total_prs: number;
    n_defect_prs: number;
    n_clean_prs: number;
    wilson_half_width_all_prs_at_50pct: number;
    wilson_half_width_defect_prs_at_50pct: number;
    mcnemar_mdd_pp_all_prs_disc35: number | null;
    mcnemar_mdd_pp_all_prs_disc25: number | null;
    mcnemar_mdd_pp_defect_prs_disc35: number | null;
  };
}

const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10000) / 10000;

function buildWaveQuote(
  waveId: WaveQuote["wave_id"],
  name: string,
  prs: number,
  strata: WaveQuote["strata"],
  entries: ReadonlyArray<{ spec_id: string; units: number }>,
  contingencyMultiplier: number,
  asOfUtc: string,
): WaveQuote {
  const items: WaveLineItem[] = [];
  let expected = 0;
  let sharedReuseConsumers = 0;
  for (const e of entries) {
    const spec = ARM_TOKEN_PROFILES[e.spec_id];
    if (!spec) throw new Error("Unknown arm spec: " + e.spec_id);
    if (spec.reuses_shared_discovery === "astra_discovery") sharedReuseConsumers++;
    const unitUsd = armPerUnitUsd(spec, asOfUtc);
    const sub = unitUsd * e.units;
    expected += sub;
    items.push({
      id: spec.id,
      label: spec.label,
      model: spec.stage2 ? spec.model + " -> " + spec.stage2.model : spec.model,
      units: e.units,
      unit_usd: round4(unitUsd),
      subtotal_usd: round2(sub),
    });
  }
  const astraDiscUnitUsd = armPerUnitUsd(ARM_TOKEN_PROFILES["astra-discovery-shared"]!, asOfUtc);
  const avoidedCopies = Math.max(0, sharedReuseConsumers - 1);
  const savings = avoidedCopies * prs * astraDiscUnitUsd;
  const withoutReuse = expected + savings;
  return {
    wave_id: waveId,
    name,
    prs,
    strata,
    items,
    expected_usd: round2(expected),
    contingency_multiplier: contingencyMultiplier,
    ceiling_usd: round2(expected * contingencyMultiplier),
    without_discovery_reuse_usd: round2(withoutReuse),
    discovery_reuse_savings_usd: round2(savings),
    discovery_reuse_savings_pct: withoutReuse > 0 ? round2((savings / withoutReuse) * 100) : 0,
  };
}

/**
 * Computes the complete itemized observational marginal USD quote across Stage-0 (<$25),
 * disjoint calibration ablation (N=18), and fresh unseen confirmation (N=36).
 */
export function computeMarginalUsdQuote(asOfUtc = QUOTE_PRICE_AS_OF_UTC): FullMarginalQuote {
  const stage0 = buildWaveQuote(
    "stage0_smoke",
    "Wave 0: Stage-0 Smoke + 1-Call Preflight (strictly <$25)",
    3,
    { clean_pr: 1, large_diff: 1, serious_defect: 1 },
    [
      { spec_id: "preflight_probe_astra", units: 1 },
      { spec_id: "preflight_probe_opus", units: 1 },
      { spec_id: "preflight_probe_neon", units: 1 },
      { spec_id: "bare", units: 3 },
      { spec_id: "tiny-evidence-only", units: 3 },
      { spec_id: "current-full", units: 3 },
      { spec_id: "strip-all-four", units: 3 },
      { spec_id: "astra-discovery-shared", units: 3 },
      { spec_id: "astra-to-astra-adj", units: 3 },
      { spec_id: "astra-to-opus-adj", units: 3 },
      { spec_id: "astra-to-neon-adj", units: 3 },
      { spec_id: "opus-to-opus", units: 3 },
      { spec_id: "neon-to-neon", units: 3 },
    ],
    1.1,
    asOfUtc,
  );

  const calibration = buildWaveQuote(
    "calibration_ablation",
    "Wave 1: Disjoint Calibration Ablation (Subtract-First + Two-Stage Matrix)",
    18,
    { clean_pr: 6, large_diff: 6, serious_defect: 6 },
    [
      { spec_id: "bare", units: 18 },
      { spec_id: "tiny-evidence-only", units: 18 },
      { spec_id: "current-full", units: 18 },
      { spec_id: "strip-severity", units: 18 },
      { spec_id: "strip-checklists", units: 18 },
      { spec_id: "strip-extra-reviewers", units: 18 },
      { spec_id: "strip-repeat-passes", units: 18 },
      { spec_id: "strip-all-four", units: 18 },
      { spec_id: "rebuilt-single-pass", units: 18 },
      { spec_id: "astra-discovery-shared", units: 18 },
      { spec_id: "astra-to-astra-adj", units: 18 },
      { spec_id: "astra-to-opus-adj", units: 18 },
      { spec_id: "astra-to-neon-adj", units: 18 },
      { spec_id: "opus-to-opus", units: 18 },
      { spec_id: "neon-to-neon", units: 18 },
      { spec_id: "neon-current-full", units: 18 },
    ],
    1.25,
    asOfUtc,
  );

  const confirmation = buildWaveQuote(
    "unseen_confirmation",
    "Wave 2: Fresh Unseen Confirmation (Disjoint from 762c5c61...)",
    36,
    { clean_pr: 12, large_diff: 12, serious_defect: 12 },
    [
      { spec_id: "bare", units: 36 },
      { spec_id: "tiny-evidence-only", units: 36 },
      { spec_id: "current-full", units: 36 },
      { spec_id: "rebuilt-single-pass", units: 36 },
      { spec_id: "neon-current-full", units: 36 },
      { spec_id: "astra-discovery-shared", units: 36 },
      { spec_id: "astra-to-astra-adj", units: 36 },
      { spec_id: "astra-to-opus-adj", units: 36 },
      { spec_id: "astra-to-neon-adj", units: 36 },
      { spec_id: "opus-to-opus", units: 36 },
      { spec_id: "neon-to-neon", units: 36 },
    ],
    1.25,
    asOfUtc,
  );

  const totalExpected = round2(stage0.expected_usd + calibration.expected_usd + confirmation.expected_usd);
  const totalCeiling = round2(stage0.ceiling_usd + calibration.ceiling_usd + confirmation.ceiling_usd);
  const totalSavings = round2(
    stage0.discovery_reuse_savings_usd +
      calibration.discovery_reuse_savings_usd +
      confirmation.discovery_reuse_savings_usd,
  );
  const totalWithoutReuse = round2(totalExpected + totalSavings);

  const [wLoAll, wHiAll] = wilsonCi95(18, 36);
  const [wLoDef, wHiDef] = wilsonCi95(12, 24);

  return {
    price_table_as_of_utc: asOfUtc,
    ubicloud_vm_usd: 0,
    llm_eval_judge_usd: 0,
    waves: {
      stage0_smoke: stage0,
      calibration_ablation: calibration,
      unseen_confirmation: confirmation,
    },
    totals: {
      expected_usd: totalExpected,
      ceiling_usd: totalCeiling,
      without_discovery_reuse_usd: totalWithoutReuse,
      discovery_reuse_savings_usd: totalSavings,
      discovery_reuse_savings_pct:
        totalWithoutReuse > 0 ? round2((totalSavings / totalWithoutReuse) * 100) : 0,
    },
    confirmation_power: {
      n_total_prs: 36,
      n_defect_prs: 24,
      n_clean_prs: 12,
      wilson_half_width_all_prs_at_50pct: round4((wHiAll - wLoAll) / 2),
      wilson_half_width_defect_prs_at_50pct: round4((wHiDef - wLoDef) / 2),
      mcnemar_mdd_pp_all_prs_disc35: exactMcNemarMddPp(36, 0.35),
      mcnemar_mdd_pp_all_prs_disc25: exactMcNemarMddPp(36, 0.25),
      mcnemar_mdd_pp_defect_prs_disc35: exactMcNemarMddPp(24, 0.35),
    },
  };
}
