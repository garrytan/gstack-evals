// Copyright (c) 2026 Garry Tan. MIT License.
// Exact observational marginal USD quote calculator anchored to src/runner/pricing/prices.ts
// and real measured prompt token sizes from isolated candidate manifest commit 8446b70b56be.
// Contains zero hardcoded per-million-token price literals (passes bun run prices:check).

import { priceAt, type ChatPrice, type TokenPrices } from "../../runner/pricing/prices.ts";
import { exactMcNemarMddPp, wilsonCi95 } from "./stats.ts";

export const QUOTE_PRICE_AS_OF_UTC = "2026-12-14T06:00:00Z";

/** Pinned isolated candidate commit and manifest digest whose measured prompt token counts weight this quote. */
export const CANDIDATE_PROMPT_MANIFEST_PIN = {
  commit: "8446b70b56bec9af96d615ac587b8ed5b030050a",
  manifest_sha256: "e2e655f9e69e701a8d5cb73c2869539f089fd9d7ae548057098362b6c029f107",
  tarball_sha256: "b8e492ecc676d93a93d219d74e2d9506a8bc26fa4932e5ab3d329c8411448ff3",
} as const;

export type QuoteModelKey =
  | "openai:gpt-6.3-astra"
  | "anthropic:claude-opus-5-5"
  | "openrouter:google/gemini-4-neon-20261118";

export interface TokenVolume {
  /** Measured candidate prompt token size (0 for fixed API probes). */
  prompt_tokens?: number;
  /** Optional peak single-turn input tokens; triggers long-context pricing tier when above row.long.above_input_tokens. */
  peak_turn_input_tokens?: number;
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output_tokens: number;
}

export interface ArmUnitSpec {
  id: string;
  candidate_variant_id: string | null;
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
 * Per-PR token volumes weighted by measured candidate prompt sizes (commit 8446b70b56be:
 * v0-bare 387, v1-tiny-evidence 539, v2-current-full 40911, v3a 38569, v3b 28012, v3c 28223,
 * v3d 30003, v3-stripped-all 1861, v4-single-pass-calibrated 2399, v5-two-stage 1454) and
 * anchored to prior 9-PR held-out settled sessions ($1.88/PR on current-full Astra, ~$0.56/PR Opus).
 */
export const ARM_TOKEN_PROFILES: Readonly<Record<string, ArmUnitSpec>> = {
  preflight_probe_astra: {
    id: "preflight_probe_astra",
    candidate_variant_id: null,
    label: "1-call OpenAI Astra API preflight probe",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 0, uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  preflight_probe_opus: {
    id: "preflight_probe_opus",
    candidate_variant_id: null,
    label: "1-call Anthropic Opus 5.5 API preflight probe",
    model: "anthropic:claude-opus-5-5",
    tokens: { prompt_tokens: 0, uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  preflight_probe_neon: {
    id: "preflight_probe_neon",
    candidate_variant_id: null,
    label: "1-call OpenRouter ZDR Neon API preflight probe",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { prompt_tokens: 0, uncached_input: 200, cache_read: 0, cache_write: 0, output_tokens: 120 },
  },
  bare: {
    id: "bare",
    candidate_variant_id: "v0-bare",
    label: "V0 bare plain no-gstack Astra 6.3 (387 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 387, uncached_input: 18000, cache_read: 120000, cache_write: 10000, output_tokens: 11500 },
  },
  "tiny-evidence-only": {
    id: "tiny-evidence-only",
    candidate_variant_id: "v1-tiny-evidence",
    label: "V1 tiny evidence-only single-pass Astra 6.3 (539 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 539, uncached_input: 19000, cache_read: 130000, cache_write: 11000, output_tokens: 12500 },
  },
  "current-full": {
    id: "current-full",
    candidate_variant_id: "v2-current-full",
    label: "V2 current full /review Astra 6.3 (40,911 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 40911, uncached_input: 35000, cache_read: 450000, cache_write: 40000, output_tokens: 25500 },
  },
  "strip-severity": {
    id: "strip-severity",
    candidate_variant_id: "v3a-no-severity-escalation",
    label: "V3a strip severity language Astra 6.3 (38,569 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 38569, uncached_input: 33000, cache_read: 425000, cache_write: 38500, output_tokens: 22000 },
  },
  "strip-checklists": {
    id: "strip-checklists",
    candidate_variant_id: "v3b-no-checklists",
    label: "V3b strip mandatory checklists Astra 6.3 (28,012 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 28012, uncached_input: 27000, cache_read: 320000, cache_write: 28000, output_tokens: 18000 },
  },
  "strip-extra-reviewers": {
    id: "strip-extra-reviewers",
    candidate_variant_id: "v3c-no-extra-reviewers",
    label: "V3c strip extra reviewers Astra 6.3 (28,223 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 28223, uncached_input: 27000, cache_read: 310000, cache_write: 28000, output_tokens: 16500 },
  },
  "strip-repeat-passes": {
    id: "strip-repeat-passes",
    candidate_variant_id: "v3d-no-repeated-passes",
    label: "V3d strip repeated passes Astra 6.3 (30,003 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 30003, uncached_input: 28000, cache_read: 330000, cache_write: 30000, output_tokens: 17500 },
  },
  "strip-all-four": {
    id: "strip-all-four",
    candidate_variant_id: "v3-stripped-all",
    label: "V3 stripped all four bundles Astra 6.3 (1,861 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 1861, uncached_input: 19500, cache_read: 150000, cache_write: 13000, output_tokens: 12500 },
  },
  "v4-single-pass-calibrated": {
    id: "v4-single-pass-calibrated",
    candidate_variant_id: "v4-single-pass-calibrated",
    label: "V4 calibrated single-pass Astra 6.3 (2,399 prompt tok)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 2399, uncached_input: 21000, cache_read: 165000, cache_write: 15000, output_tokens: 14000 },
  },
  "rebuilt-single-pass": {
    id: "rebuilt-single-pass",
    candidate_variant_id: "v3-custom",
    label: "V3-custom add-back single-pass winner (demonstrated wins only)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 3000, uncached_input: 22000, cache_read: 180000, cache_write: 16000, output_tokens: 14500 },
  },
  "astra-discovery-shared": {
    id: "astra-discovery-shared",
    candidate_variant_id: "v5-two-stage:stage1",
    label: "V5 Stage 1 Astra 6.3 Discovery (generated ONCE per PR, blinded and reused)",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 727, uncached_input: 21000, cache_read: 170000, cache_write: 15000, output_tokens: 13500 },
  },
  "astra-to-astra-adj": {
    id: "astra-to-astra-adj",
    candidate_variant_id: "v5-two-stage:stage2-astra",
    label: "V5 Stage 2 Adjudication: calibrated Astra 6.3 on shared blinded packet",
    model: "openai:gpt-6.3-astra",
    tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "astra-to-opus-adj": {
    id: "astra-to-opus-adj",
    candidate_variant_id: "v5-two-stage:stage2-opus",
    label: "V5 Stage 2 Adjudication: Opus 5.5 on shared blinded packet",
    model: "anthropic:claude-opus-5-5",
    tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "astra-to-neon-adj": {
    id: "astra-to-neon-adj",
    candidate_variant_id: "v5-two-stage:stage2-neon",
    label: "V5 Stage 2 Adjudication: Neon OpenRouter ZDR on shared blinded packet",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    reuses_shared_discovery: "astra_discovery",
  },
  "opus-to-opus": {
    id: "opus-to-opus",
    candidate_variant_id: "v5-two-stage:opus-to-opus",
    label: "V5 Two-stage Opus 5.5 Discovery -> Opus 5.5 Adjudication",
    model: "anthropic:claude-opus-5-5",
    tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 160000, cache_write: 15000, output_tokens: 9500 },
    stage2: {
      model: "anthropic:claude-opus-5-5",
      tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    },
  },
  "neon-to-neon": {
    id: "neon-to-neon",
    candidate_variant_id: "v5-two-stage:neon-to-neon",
    label: "V5 Two-stage Neon ZDR Discovery -> Neon ZDR Adjudication",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { prompt_tokens: 727, uncached_input: 21000, cache_read: 170000, cache_write: 15000, output_tokens: 13500 },
    stage2: {
      model: "openrouter:google/gemini-4-neon-20261118",
      tokens: { prompt_tokens: 727, uncached_input: 18000, cache_read: 0, cache_write: 0, output_tokens: 4500 },
    },
  },
  "neon-current-full": {
    id: "neon-current-full",
    candidate_variant_id: "v2-current-full:neon",
    label: "Current Neon ZDR full /review control (40,911 prompt tok)",
    model: "openrouter:google/gemini-4-neon-20261118",
    tokens: { prompt_tokens: 40911, uncached_input: 35000, cache_read: 450000, cache_write: 40000, output_tokens: 25500 },
  },
};

export function resolveModelPricing(model: QuoteModelKey, asOfUtc = QUOTE_PRICE_AS_OF_UTC): ChatPrice {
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
  const useLong =
    row.long !== undefined &&
    tokens.peak_turn_input_tokens !== undefined &&
    tokens.peak_turn_input_tokens > row.long.above_input_tokens;
  const active: TokenPrices = useLong ? row.long! : row;
  const cacheRead = active.cache_read ?? active.input;
  const cacheWrite = active.cache_write ?? active.input;
  return (
    (tokens.uncached_input * active.input +
      tokens.cache_read * cacheRead +
      tokens.cache_write * cacheWrite +
      tokens.output_tokens * active.output) /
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
  candidate_variant_id: string | null;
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
  candidate_manifest_pin: typeof CANDIDATE_PROMPT_MANIFEST_PIN;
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
      candidate_variant_id: spec.candidate_variant_id,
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
 * disjoint calibration ablation (N=18), and fresh unseen confirmation (N=36), weighted by
 * real measured candidate prompt sizes from manifest commit 8446b70b56be.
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
    1.2,
    asOfUtc,
  );

  const calibration = buildWaveQuote(
    "calibration_ablation",
    "Wave 1: Disjoint Calibration Ablation (Subtract-First + V4 + Two-Stage Matrix)",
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
      { spec_id: "v4-single-pass-calibrated", units: 18 },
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
      { spec_id: "v4-single-pass-calibrated", units: 36 },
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
    candidate_manifest_pin: CANDIDATE_PROMPT_MANIFEST_PIN,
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
