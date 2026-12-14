// Copyright (c) 2026 Garry Tan. MIT License.
// Exact observational marginal USD quote calculator for the matched 3x5 GStack-as-a-Compiler matrix.
// Prices strictly from src/runner/pricing/prices.ts with zero hardcoded per-million-token literals.

import { priceAt, type ChatPrice, type TokenPrices } from "../../runner/pricing/prices.ts";
import { exactMcNemarMddPp, wilsonCi95 } from "../review-calibration/stats.ts";
import { SUBJECT_MODEL_SPECS } from "./contract.ts";
import {
  MATRIX_ARMS,
  SUBJECT_MODEL_SLOTS,
  type CompilerPricingModelKey,
  type MatrixArmId,
  type SubjectModelSlot,
} from "./types.ts";

export const COMPILER_QUOTE_PRICE_AS_OF_UTC = "2026-12-14T12:00:00Z";

/** Measured candidate prompt token baseline (pinned commit 48c50b7acc02, manifest digest 6f7ea96f...). */
export const COMPILER_PROMPT_MANIFEST_ANCHOR = {
  baseline_commit: "48c50b7acc02a3e524ba11b6b1266d9809290f34",
  manifest_sha256: "6f7ea96fd3afa83db0a1499725f8545e04266799e5130f1f0f142da5b598b133",
} as const;

export interface MatrixTokenVolume {
  prompt_tokens: number;
  peak_turn_input_tokens?: number;
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output_tokens: number;
}

/**
 * Empirically anchored per-PR token volumes by arm, consistent with prior 9-PR settled
 * sessions ($1.88/PR on Astra full-gstack) and measured prompt token counts.
 */
export const MATRIX_ARM_TOKEN_VOLUMES: Readonly<Record<MatrixArmId, MatrixTokenVolume>> = {
  bare: {
    prompt_tokens: 412,
    uncached_input: 18000,
    cache_read: 120000,
    cache_write: 10000,
    output_tokens: 11500,
  },
  "tiny-evidence-only": {
    prompt_tokens: 586,
    uncached_input: 19000,
    cache_read: 130000,
    cache_write: 11000,
    output_tokens: 12500,
  },
  "tools-minimal-instructions": {
    prompt_tokens: 650,
    uncached_input: 22000,
    cache_read: 160000,
    cache_write: 14000,
    output_tokens: 13500,
  },
  "identical-stripped-calibrated": {
    prompt_tokens: 1079,
    uncached_input: 21000,
    cache_read: 165000,
    cache_write: 15000,
    output_tokens: 14000,
  },
  "full-gstack": {
    prompt_tokens: 40911,
    uncached_input: 35000,
    cache_read: 450000,
    cache_write: 40000,
    output_tokens: 25500,
  },
};

export const PREFLIGHT_PROBE_TOKENS: MatrixTokenVolume = {
  prompt_tokens: 0,
  uncached_input: 200,
  cache_read: 0,
  cache_write: 0,
  output_tokens: 120,
};

/**
 * Cells eligible for zero-duplicate compatible reuse on non-sealed splits ONLY (Stage-0 and Calibration)
 * when cohort_sha256, pinned/served model, route policy, prompt_sha256, tool_policy_sha256, and rubric match.
 * Sealed confirmation NEVER reuses prior study cells (0 cells reused).
 */
export const COMPATIBLE_REUSE_CELLS_BY_SPLIT = {
  stage0: [
    { model_slot: "astra-6.3" as const, arm_id: "bare" as const },
    { model_slot: "astra-6.3" as const, arm_id: "tiny-evidence-only" as const },
    { model_slot: "astra-6.3" as const, arm_id: "full-gstack" as const },
  ],
  calibration: [
    { model_slot: "astra-6.3" as const, arm_id: "bare" as const },
    { model_slot: "astra-6.3" as const, arm_id: "tiny-evidence-only" as const },
    { model_slot: "astra-6.3" as const, arm_id: "identical-stripped-calibrated" as const },
    { model_slot: "astra-6.3" as const, arm_id: "full-gstack" as const },
    { model_slot: "neon-4" as const, arm_id: "full-gstack" as const },
  ],
  confirmation: [] as readonly { model_slot: SubjectModelSlot; arm_id: MatrixArmId }[],
} as const;

export function resolveCompilerModelPricing(
  pricingKey: CompilerPricingModelKey,
  asOfUtc = COMPILER_QUOTE_PRICE_AS_OF_UTC,
): ChatPrice {
  const row = priceAt(pricingKey, asOfUtc, "standard");
  if (!row) {
    throw new Error("E_MISSING_PRICE: model not found in src/runner/pricing/prices.ts: " + pricingKey);
  }
  return row;
}

export function priceMatrixTokensUsd(
  pricingKey: CompilerPricingModelKey,
  tokens: MatrixTokenVolume,
  asOfUtc = COMPILER_QUOTE_PRICE_AS_OF_UTC,
): number {
  const row = resolveCompilerModelPricing(pricingKey, asOfUtc);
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

export function cellPerPrUsd(
  slot: SubjectModelSlot,
  arm: MatrixArmId,
  asOfUtc = COMPILER_QUOTE_PRICE_AS_OF_UTC,
): number {
  const pricingKey = SUBJECT_MODEL_SPECS[slot].pricing_model_id;
  return priceMatrixTokensUsd(pricingKey, MATRIX_ARM_TOKEN_VOLUMES[arm], asOfUtc);
}

export interface MatrixCellQuoteRow {
  model_slot: SubjectModelSlot;
  pricing_model_id: CompilerPricingModelKey;
  arm_id: MatrixArmId;
  units: number;
  unit_usd: number;
  standalone_usd: number;
  reusable_compatible: boolean;
  reused_units: number;
  incremental_units: number;
  incremental_usd: number;
  reuse_savings_usd: number;
}

export interface MatrixWaveQuote {
  wave_id: "stage0_smoke" | "calibration_3x5" | "sealed_confirmation_3x5";
  name: string;
  prs_in_cohort: number;
  units_per_cell: number;
  strata: { clean_pr: number; large_diff: number; serious_defect: number };
  contingency_multiplier: number;
  preflight_probes_usd: number;
  cells: MatrixCellQuoteRow[];
  standalone_sessions: number;
  reused_sessions: number;
  incremental_sessions: number;
  standalone_expected_usd: number;
  standalone_ceiling_usd: number;
  incremental_expected_usd: number;
  incremental_ceiling_usd: number;
  reuse_savings_expected_usd: number;
  reuse_savings_ceiling_usd: number;
  reuse_savings_pct: number;
}

export interface ArmPilotComplianceRow {
  arm_id: MatrixArmId;
  counted_budget_standalone_ceiling_usd: number;
  pilot_cap_standalone_ceiling_usd: number;
  pilot_share_of_budget_pct: number;
  within_10pct_rule: boolean;
}

export interface CompilerMatrixFullQuote {
  price_table_as_of_utc: string;
  prompt_manifest_anchor: typeof COMPILER_PROMPT_MANIFEST_ANCHOR;
  ubicloud_vm_usd: 0;
  llm_eval_judge_usd: 0;
  budget_transfer_from_prior_study_usd: 0;
  per_pr_cell_usd: Record<SubjectModelSlot, Record<MatrixArmId, number>>;
  waves: {
    stage0_smoke: MatrixWaveQuote;
    calibration_3x5: MatrixWaveQuote;
    sealed_confirmation_3x5: MatrixWaveQuote;
  };
  totals: {
    standalone_sessions: number;
    reused_sessions: number;
    incremental_sessions: number;
    standalone_expected_usd: number;
    standalone_ceiling_usd: number;
    incremental_expected_usd: number;
    incremental_ceiling_usd: number;
    reuse_savings_expected_usd: number;
    reuse_savings_ceiling_usd: number;
    reuse_savings_pct: number;
  };
  arm_pilot_compliance: ArmPilotComplianceRow[];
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

function buildMatrixWaveQuote(
  waveId: MatrixWaveQuote["wave_id"],
  name: string,
  prsInCohort: number,
  unitsPerCell: number,
  strata: MatrixWaveQuote["strata"],
  reusableCells: ReadonlyArray<{ model_slot: SubjectModelSlot; arm_id: MatrixArmId }>,
  contingencyMultiplier: number,
  includePreflightProbes: boolean,
  asOfUtc: string,
): MatrixWaveQuote {
  const reuseSet = new Set(reusableCells.map((c) => c.model_slot + "::" + c.arm_id));
  const cells: MatrixCellQuoteRow[] = [];
  let standaloneSum = 0;
  let incrementalSum = 0;
  let standaloneSessions = 0;
  let reusedSessions = 0;

  let probesUsd = 0;
  if (includePreflightProbes) {
    for (const slot of SUBJECT_MODEL_SLOTS) {
      probesUsd += priceMatrixTokensUsd(SUBJECT_MODEL_SPECS[slot].pricing_model_id, PREFLIGHT_PROBE_TOKENS, asOfUtc);
    }
  }
  standaloneSum += probesUsd;
  incrementalSum += probesUsd;

  for (const slot of SUBJECT_MODEL_SLOTS) {
    const pricingKey = SUBJECT_MODEL_SPECS[slot].pricing_model_id;
    for (const arm of MATRIX_ARMS) {
      const unitUsd = cellPerPrUsd(slot, arm, asOfUtc);
      const cellStandalone = unitUsd * unitsPerCell;
      const reusable = reuseSet.has(slot + "::" + arm);
      const reusedUnits = reusable ? unitsPerCell : 0;
      const incUnits = unitsPerCell - reusedUnits;
      const cellIncremental = unitUsd * incUnits;
      const cellSavings = cellStandalone - cellIncremental;

      standaloneSum += cellStandalone;
      incrementalSum += cellIncremental;
      standaloneSessions += unitsPerCell;
      reusedSessions += reusedUnits;

      cells.push({
        model_slot: slot,
        pricing_model_id: pricingKey,
        arm_id: arm,
        units: unitsPerCell,
        unit_usd: round4(unitUsd),
        standalone_usd: round2(cellStandalone),
        reusable_compatible: reusable,
        reused_units: reusedUnits,
        incremental_units: incUnits,
        incremental_usd: round2(cellIncremental),
        reuse_savings_usd: round2(cellSavings),
      });
    }
  }

  const standaloneExpected = round2(standaloneSum);
  const standaloneCeiling = round2(standaloneSum * contingencyMultiplier);
  const incrementalExpected = round2(incrementalSum);
  const incrementalCeiling = round2(incrementalSum * contingencyMultiplier);
  const savingsExpected = round2(standaloneSum - incrementalSum);
  const savingsCeiling = round2((standaloneSum - incrementalSum) * contingencyMultiplier);

  return {
    wave_id: waveId,
    name,
    prs_in_cohort: prsInCohort,
    units_per_cell: unitsPerCell,
    strata,
    contingency_multiplier: contingencyMultiplier,
    preflight_probes_usd: round4(probesUsd),
    cells,
    standalone_sessions: standaloneSessions,
    reused_sessions: reusedSessions,
    incremental_sessions: standaloneSessions - reusedSessions,
    standalone_expected_usd: standaloneExpected,
    standalone_ceiling_usd: standaloneCeiling,
    incremental_expected_usd: incrementalExpected,
    incremental_ceiling_usd: incrementalCeiling,
    reuse_savings_expected_usd: savingsExpected,
    reuse_savings_ceiling_usd: savingsCeiling,
    reuse_savings_pct: standaloneSum > 0 ? round2(((standaloneSum - incrementalSum) / standaloneSum) * 100) : 0,
  };
}

/**
 * Computes BOTH full standalone 3x5 marginal USD AND exact incremental marginal USD after
 * compatible zero-duplicate evidence reuse (Stage-0 <$25 standalone and incremental; $0 VMs;
 * $0 LLM eval judge; $0 budget transfer from prior studies; 0 sealed confirmation reuse).
 */
export function computeCompilerMatrixQuote(
  asOfUtc = COMPILER_QUOTE_PRICE_AS_OF_UTC,
): CompilerMatrixFullQuote {
  const stage0 = buildMatrixWaveQuote(
    "stage0_smoke",
    "Wave 0: Stage-0 Smoke (balanced cyclic 2 PRs/cell across 3 strata = 30 sessions + 3 probes, strictly <$25)",
    3,
    2,
    { clean_pr: 1, large_diff: 1, serious_defect: 1 },
    COMPATIBLE_REUSE_CELLS_BY_SPLIT.stage0,
    1.2,
    true,
    asOfUtc,
  );

  const calibration = buildMatrixWaveQuote(
    "calibration_3x5",
    "Wave 1: Disjoint Calibration 3x5 Matrix (N=18 PRs, 15 cells = 270 sessions)",
    18,
    18,
    { clean_pr: 6, large_diff: 6, serious_defect: 6 },
    COMPATIBLE_REUSE_CELLS_BY_SPLIT.calibration,
    1.25,
    false,
    asOfUtc,
  );

  const confirmation = buildMatrixWaveQuote(
    "sealed_confirmation_3x5",
    "Wave 2: Fresh Sealed Unseen Confirmation 3x5 Matrix (N=36 PRs, 15 cells = 540 sessions, 0 cross-study reuse)",
    36,
    36,
    { clean_pr: 12, large_diff: 12, serious_defect: 12 },
    COMPATIBLE_REUSE_CELLS_BY_SPLIT.confirmation,
    1.25,
    false,
    asOfUtc,
  );

  const perPrCellUsd = {} as Record<SubjectModelSlot, Record<MatrixArmId, number>>;
  for (const slot of SUBJECT_MODEL_SLOTS) {
    perPrCellUsd[slot] = {} as Record<MatrixArmId, number>;
    for (const arm of MATRIX_ARMS) {
      perPrCellUsd[slot][arm] = round4(cellPerPrUsd(slot, arm, asOfUtc));
    }
  }

  const armPilotCompliance: ArmPilotComplianceRow[] = MATRIX_ARMS.map((arm) => {
    let perPrAllModels = 0;
    for (const slot of SUBJECT_MODEL_SLOTS) perPrAllModels += cellPerPrUsd(slot, arm, asOfUtc);
    const countedCeiling = round2(perPrAllModels * (18 + 36) * 1.25);
    const pilotCeiling = round2(perPrAllModels * 2 * 1.2);
    const pct = countedCeiling > 0 ? round2((pilotCeiling / countedCeiling) * 100) : 0;
    return {
      arm_id: arm,
      counted_budget_standalone_ceiling_usd: countedCeiling,
      pilot_cap_standalone_ceiling_usd: pilotCeiling,
      pilot_share_of_budget_pct: pct,
      within_10pct_rule: pilotCeiling * 10 <= countedCeiling + 1e-9,
    };
  });

  const standaloneExpected = round2(
    stage0.standalone_expected_usd +
      calibration.standalone_expected_usd +
      confirmation.standalone_expected_usd,
  );
  const standaloneCeiling = round2(
    stage0.standalone_ceiling_usd +
      calibration.standalone_ceiling_usd +
      confirmation.standalone_ceiling_usd,
  );
  const incrementalExpected = round2(
    stage0.incremental_expected_usd +
      calibration.incremental_expected_usd +
      confirmation.incremental_expected_usd,
  );
  const incrementalCeiling = round2(
    stage0.incremental_ceiling_usd +
      calibration.incremental_ceiling_usd +
      confirmation.incremental_ceiling_usd,
  );
  const reuseSavingsExpected = round2(standaloneExpected - incrementalExpected);
  const reuseSavingsCeiling = round2(standaloneCeiling - incrementalCeiling);

  const [wLoAll, wHiAll] = wilsonCi95(18, 36);
  const [wLoDef, wHiDef] = wilsonCi95(12, 24);

  return {
    price_table_as_of_utc: asOfUtc,
    prompt_manifest_anchor: COMPILER_PROMPT_MANIFEST_ANCHOR,
    ubicloud_vm_usd: 0,
    llm_eval_judge_usd: 0,
    budget_transfer_from_prior_study_usd: 0,
    per_pr_cell_usd: perPrCellUsd,
    waves: {
      stage0_smoke: stage0,
      calibration_3x5: calibration,
      sealed_confirmation_3x5: confirmation,
    },
    totals: {
      standalone_sessions:
        stage0.standalone_sessions +
        calibration.standalone_sessions +
        confirmation.standalone_sessions,
      reused_sessions:
        stage0.reused_sessions +
        calibration.reused_sessions +
        confirmation.reused_sessions,
      incremental_sessions:
        stage0.incremental_sessions +
        calibration.incremental_sessions +
        confirmation.incremental_sessions,
      standalone_expected_usd: standaloneExpected,
      standalone_ceiling_usd: standaloneCeiling,
      incremental_expected_usd: incrementalExpected,
      incremental_ceiling_usd: incrementalCeiling,
      reuse_savings_expected_usd: reuseSavingsExpected,
      reuse_savings_ceiling_usd: reuseSavingsCeiling,
      reuse_savings_pct:
        standaloneExpected > 0 ? round2((reuseSavingsExpected / standaloneExpected) * 100) : 0,
    },
    arm_pilot_compliance: armPilotCompliance,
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
