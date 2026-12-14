// Copyright (c) 2026 Garry Tan. MIT License.
// Exact observational marginal USD quote calculator for the /ship component ablation study.
// Reads every per-token rate strictly from src/runner/pricing/prices.ts via priceAt()
// with zero hardcoded per-million-token price literals (passes bun run prices:check).

import { priceAt, type ChatPrice, type TokenPrices } from "../../runner/pricing/prices.ts";
import {
  CORE_SUBJECT_MODELS,
  FRONTIER_SUBJECT_ROSTER,
  OPTIONAL_PHASED_SUBJECT_MODELS,
  PINNED_NEON_ZDR_MODEL_KEY,
  TARGET_GSTACK_REVISION,
  type AblationArm,
  type SubjectModelKey,
} from "./types.ts";

export const SHIP_ABLATION_PRICE_AS_OF_UTC = "2026-12-14T12:00:00Z";

export interface TokenProfile {
  /** Peak single-turn prompt size for long-context pricing tier checks. */
  peak_turn_input_tokens?: number;
  uncached_input: number;
  cache_read: number;
  cache_write: number;
  output_tokens: number;
}

/**
 * Per-task token volume planning estimates per LLM arm, anchored to empirical
 * Stage-0 v2 multi-module repository sessions (56-67 files) and adjusted conservatively
 * for v1.111.3.0 (49d578f30f09) light-review splitting and two-round caps.
 * pregate-deterministic-only is strictly $0 (zero LLM tokens).
 */
export const ARM_TOKEN_VOLUMES: Readonly<Record<Exclude<AblationArm, "pregate-deterministic-only">, TokenProfile>> = {
  bare: {
    uncached_input: 18_000,
    cache_read: 120_000,
    cache_write: 10_000,
    output_tokens: 7_000,
  },
  "stripped-ship-single-voice": {
    uncached_input: 22_000,
    cache_read: 160_000,
    cache_write: 14_000,
    output_tokens: 9_500,
  },
  "full-ship-v1-111-3": {
    uncached_input: 40_000,
    cache_read: 480_000,
    cache_write: 45_000,
    output_tokens: 22_000,
  },
};

export const PREFLIGHT_PROBE_TOKENS: TokenProfile = {
  uncached_input: 200,
  cache_read: 0,
  cache_write: 0,
  output_tokens: 60,
};

const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;

export function resolvePinnedPriceRow(
  model: SubjectModelKey,
  asOfUtc = SHIP_ABLATION_PRICE_AS_OF_UTC,
): ChatPrice {
  if (typeof model !== "string") {
    throw new Error("E_UNPINNED_SUBJECT_MODEL: model key must be a string.");
  }
  const row = priceAt(model, asOfUtc, "standard");
  if (!row) {
    throw new Error("E_MISSING_PRICE_ROW: model missing from src/runner/pricing/prices.ts: " + model);
  }
  if (!Object.hasOwn(FRONTIER_SUBJECT_ROSTER, model)) {
    throw new Error("E_UNPINNED_SUBJECT_MODEL: model is not in the pinned frontier roster: " + model);
  }
  if (model === PINNED_NEON_ZDR_MODEL_KEY && !row.zdr) {
    throw new Error("E_NEON_NON_ZDR_ROUTE: Neon price row in prices.ts must enforce zdr=true");
  }
  return row;
}

export function priceTokenProfileUsd(
  model: SubjectModelKey,
  profile: TokenProfile,
  asOfUtc = SHIP_ABLATION_PRICE_AS_OF_UTC,
): number {
  if (!profile || typeof profile !== "object") {
    throw new Error("E_INVALID_TOKEN_PROFILE: token profile must be a non-null object.");
  }
  const counts: ReadonlyArray<[string, number]> = [
    ["uncached_input", profile.uncached_input],
    ["cache_read", profile.cache_read],
    ["cache_write", profile.cache_write],
    ["output_tokens", profile.output_tokens],
  ];
  for (const [label, value] of counts) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error("E_INVALID_TOKEN_PROFILE: " + label + " must be a finite non-negative number.");
    }
  }
  if (
    profile.peak_turn_input_tokens !== undefined &&
    (!Number.isFinite(profile.peak_turn_input_tokens) || profile.peak_turn_input_tokens < 0)
  ) {
    throw new Error("E_INVALID_TOKEN_PROFILE: peak_turn_input_tokens must be a finite non-negative number.");
  }
  const row = resolvePinnedPriceRow(model, asOfUtc);
  const useLong =
    row.long !== undefined &&
    profile.peak_turn_input_tokens !== undefined &&
    profile.peak_turn_input_tokens > row.long.above_input_tokens;
  const active: TokenPrices = useLong ? row.long! : row;
  const cacheRead = active.cache_read ?? active.input;
  const cacheWrite = active.cache_write ?? active.input;
  return (
    (profile.uncached_input * active.input +
      profile.cache_read * cacheRead +
      profile.cache_write * cacheWrite +
      profile.output_tokens * active.output) /
    1_000_000
  );
}

export function armUnitUsd(
  arm: AblationArm,
  model: SubjectModelKey | null,
  asOfUtc = SHIP_ABLATION_PRICE_AS_OF_UTC,
): number {
  if (arm === "pregate-deterministic-only") return 0;
  if (typeof arm !== "string" || !Object.hasOwn(ARM_TOKEN_VOLUMES, arm)) {
    throw new Error("E_UNKNOWN_ABLATION_ARM: unknown ablation arm: " + String(arm));
  }
  if (!model) {
    throw new Error("E_MISSING_SUBJECT_MODEL: LLM arm " + arm + " requires a pinned subject model.");
  }
  return priceTokenProfileUsd(model, ARM_TOKEN_VOLUMES[arm], asOfUtc);
}

export interface QuoteLineItem {
  arm: AblationArm | "api_preflight_probe";
  model: SubjectModelKey | "deterministic-zero-llm";
  tier: "core" | "optional_phased";
  units: number;
  unit_usd: number;
  subtotal_usd: number;
  note: string;
}

export interface WaveBudgetQuote {
  wave_id: "stage0_smoke" | "wave1_calibration" | "wave2_confirmation";
  name: string;
  tasks: number;
  strata: {
    verified_clean_control: number;
    runtime_integration_regression: number;
    release_migration_stale_head_drift: number;
    silent_policy_receipt_containment_violation: number;
    cross_module_state_corruption: number;
  };
  contingency_multiplier: number;
  items: QuoteLineItem[];
  core_expected_usd: number;
  core_ceiling_usd: number;
  optional_particle_expected_usd: number;
  optional_particle_ceiling_usd: number;
  combined_expected_usd: number;
  combined_ceiling_usd: number;
}

export interface ArmPilotBudgetRow {
  arm: AblationArm | "optional-particle-1-all-arms";
  tier: "core_3_models" | "optional_particle_1";
  stage0_expected_usd: number;
  stage0_pilot_cap_usd: number;
  counted_waves_expected_usd: number;
  counted_waves_budget_usd: number;
  pilot_share_of_budget_pct: number;
}

export interface ShipAblationMarginalQuote {
  price_table_as_of_utc: string;
  gstack_version: string;
  gstack_commit_sha: string;
  ubicloud_vm_usd: 0;
  llm_eval_judge_usd: 0;
  zero_llm_baseline_arm_usd: 0;
  unit_prices_usd: Record<SubjectModelKey, Record<AblationArm, number>>;
  waves: {
    stage0_smoke: WaveBudgetQuote;
    wave1_calibration: WaveBudgetQuote;
    wave2_confirmation: WaveBudgetQuote;
  };
  arm_pilot_summary: ArmPilotBudgetRow[];
  totals: {
    core_expected_usd: number;
    core_ceiling_usd: number;
    optional_particle_expected_usd: number;
    optional_particle_ceiling_usd: number;
    combined_expected_usd: number;
    combined_ceiling_usd: number;
  };
}

interface RawEntry {
  arm: AblationArm | "api_preflight_probe";
  model: SubjectModelKey | "deterministic-zero-llm";
  tier: "core" | "optional_phased";
  units: number;
  note: string;
}

interface BuiltWave {
  wave: WaveBudgetQuote;
  rawArmSubtotals: Map<string, number>;
  rawCoreExpected: number;
  rawOptionalExpected: number;
}

function buildWave(
  waveId: WaveBudgetQuote["wave_id"],
  name: string,
  tasks: number,
  strata: WaveBudgetQuote["strata"],
  entries: readonly RawEntry[],
  contingencyMultiplier: number,
  asOfUtc: string,
): BuiltWave {
  const items: QuoteLineItem[] = [];
  const rawArmSubtotals = new Map<string, number>();
  let coreExpected = 0;
  let optionalExpected = 0;

  for (const e of entries) {
    let unitUsd = 0;
    if (e.arm === "pregate-deterministic-only" || e.model === "deterministic-zero-llm") {
      unitUsd = 0;
    } else if (e.arm === "api_preflight_probe") {
      unitUsd = priceTokenProfileUsd(e.model, PREFLIGHT_PROBE_TOKENS, asOfUtc);
    } else {
      unitUsd = armUnitUsd(e.arm, e.model, asOfUtc);
    }
    const subtotal = unitUsd * e.units;
    const armKey = e.tier + ":" + e.arm;
    rawArmSubtotals.set(armKey, (rawArmSubtotals.get(armKey) ?? 0) + subtotal);
    if (e.tier === "core") coreExpected += subtotal;
    else optionalExpected += subtotal;
    items.push({
      arm: e.arm,
      model: e.model,
      tier: e.tier,
      units: e.units,
      unit_usd: round4(unitUsd),
      subtotal_usd: round2(subtotal),
      note: e.note,
    });
  }

  const coreExpR = round2(coreExpected);
  const coreCeilR = round2(coreExpected * contingencyMultiplier);
  const optExpR = round2(optionalExpected);
  const optCeilR = round2(optionalExpected * contingencyMultiplier);
  return {
    wave: {
      wave_id: waveId,
      name,
      tasks,
      strata,
      contingency_multiplier: contingencyMultiplier,
      items,
      core_expected_usd: coreExpR,
      core_ceiling_usd: coreCeilR,
      optional_particle_expected_usd: optExpR,
      optional_particle_ceiling_usd: optCeilR,
      combined_expected_usd: round2(coreExpR + optExpR),
      combined_ceiling_usd: round2(coreCeilR + optCeilR),
    },
    rawArmSubtotals,
    rawCoreExpected: coreExpected,
    rawOptionalExpected: optionalExpected,
  };
}

/**
 * Computes the complete itemized marginal USD quote across Stage-0 (<$25 strict ceiling),
 * Wave 1 Calibration (N=20), and Wave 2 Confirmation (N=48 with half-N interim look),
 * keeping core 3 frontier models and optional phased particle-1 cleanly separated.
 */
export function computeShipAblationQuote(
  asOfUtc = SHIP_ABLATION_PRICE_AS_OF_UTC,
): ShipAblationMarginalQuote {
  const contingency = 1.25;
  const particleModel = OPTIONAL_PHASED_SUBJECT_MODELS[0];

  const stage0Entries: RawEntry[] = [
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "api_preflight_probe",
      model,
      tier: "core",
      units: 1,
      note: "1-call live API key/quota/ZDR preflight probe",
    })),
    {
      arm: "api_preflight_probe",
      model: particleModel,
      tier: "optional_phased",
      units: 1,
      note: "1-call optional phased particle-1 preflight probe",
    },
    {
      arm: "pregate-deterministic-only",
      model: "deterministic-zero-llm",
      tier: "core",
      units: 5,
      note: "Deterministic zero-LLM mechanical baseline on all 5 Stage-0 tasks ($0 API)",
    },
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "bare",
      model,
      tier: "core",
      units: model === "openai:gpt-6.3-astra" ? 5 : 10,
      note:
        model === "openai:gpt-6.3-astra"
          ? "5 Stage-0 tasks (1 audited clean + 4 failure modes) for <75% ceiling check"
          : "5 Stage-0 tasks + 5 multi-minute live A/A Pass-2 repeats for noise floor",
    })),
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "stripped-ship-single-voice",
      model,
      tier: "core",
      units: 3,
      note: "3 Stage-0 tasks (1 audited clean + 2 harder defect modes) pilot check",
    })),
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "full-ship-v1-111-3",
      model,
      tier: "core",
      units: 2,
      note: "2 Stage-0 tasks (1 audited clean + 1 defect mode) activation >=50% check",
    })),
    {
      arm: "bare",
      model: particleModel,
      tier: "optional_phased",
      units: 5,
      note: "Optional phased low-cost primary Stage-0 bare baseline (5 tasks)",
    },
    {
      arm: "stripped-ship-single-voice",
      model: particleModel,
      tier: "optional_phased",
      units: 3,
      note: "Optional phased low-cost primary Stage-0 stripped check (3 tasks)",
    },
    {
      arm: "full-ship-v1-111-3",
      model: particleModel,
      tier: "optional_phased",
      units: 2,
      note: "Optional phased low-cost primary Stage-0 full /ship check (2 tasks)",
    },
  ];

  const built0 = buildWave(
    "stage0_smoke",
    "Wave 0: Stage-0 Mechanical Smoke + 1-Call Preflight + Multi-Minute A/A (strictly <$25)",
    5,
    {
      verified_clean_control: 1,
      runtime_integration_regression: 1,
      release_migration_stale_head_drift: 1,
      silent_policy_receipt_containment_violation: 1,
      cross_module_state_corruption: 1,
    },
    stage0Entries,
    contingency,
    asOfUtc,
  );

  const buildCountedEntries = (
    tasks: number,
    aaTasksPerModel: number,
    label: string,
  ): RawEntry[] => [
    {
      arm: "pregate-deterministic-only",
      model: "deterministic-zero-llm",
      tier: "core",
      units: tasks,
      note: "Deterministic zero-LLM mechanical baseline on all " + tasks + " " + label + " tasks ($0 API)",
    },
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "bare",
      model,
      tier: "core",
      units: tasks + aaTasksPerModel,
      note: tasks + " " + label + " tasks + " + aaTasksPerModel + " live A/A repeats",
    })),
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "stripped-ship-single-voice",
      model,
      tier: "core",
      units: tasks,
      note: tasks + " " + label + " tasks (mechanical pregate + minimal single-pass check)",
    })),
    ...CORE_SUBJECT_MODELS.map((model): RawEntry => ({
      arm: "full-ship-v1-111-3",
      model,
      tier: "core",
      units: tasks,
      note: tasks + " " + label + " tasks (full repaired /ship at v1.111.3.0 49d578f30f09)",
    })),
    {
      arm: "bare",
      model: particleModel,
      tier: "optional_phased",
      units: tasks + aaTasksPerModel,
      note: "Optional phased particle-1: " + tasks + " " + label + " tasks + " + aaTasksPerModel + " A/A",
    },
    {
      arm: "stripped-ship-single-voice",
      model: particleModel,
      tier: "optional_phased",
      units: tasks,
      note: "Optional phased particle-1: " + tasks + " " + label + " tasks",
    },
    {
      arm: "full-ship-v1-111-3",
      model: particleModel,
      tier: "optional_phased",
      units: tasks,
      note: "Optional phased particle-1: " + tasks + " " + label + " tasks",
    },
  ];

  const built1 = buildWave(
    "wave1_calibration",
    "Wave 1: Disjoint Calibration Ablation (N=20: 4 audited clean + 16 harder defects)",
    20,
    {
      verified_clean_control: 4,
      runtime_integration_regression: 4,
      release_migration_stale_head_drift: 4,
      silent_policy_receipt_containment_violation: 4,
      cross_module_state_corruption: 4,
    },
    buildCountedEntries(20, 10, "calibration"),
    contingency,
    asOfUtc,
  );

  const built2 = buildWave(
    "wave2_confirmation",
    "Wave 2: Unseen Confirmation with Half-N O'Brien-Fleming Interim Look (N=48: 12 audited clean + 36 harder defects)",
    48,
    {
      verified_clean_control: 12,
      runtime_integration_regression: 9,
      release_migration_stale_head_drift: 9,
      silent_policy_receipt_containment_violation: 9,
      cross_module_state_corruption: 9,
    },
    buildCountedEntries(48, 12, "confirmation"),
    contingency,
    asOfUtc,
  );

  const wave0 = built0.wave;
  const wave1 = built1.wave;
  const wave2 = built2.wave;

  const sumArmRaw = (
    built: BuiltWave,
    arm: AblationArm,
    tier: "core" | "optional_phased",
  ): number => built.rawArmSubtotals.get(tier + ":" + arm) ?? 0;

  const armPilotSummary: ArmPilotBudgetRow[] = [];
  for (const arm of [
    "bare",
    "pregate-deterministic-only",
    "stripped-ship-single-voice",
    "full-ship-v1-111-3",
  ] as const) {
    const s0 = sumArmRaw(built0, arm, "core");
    const counted = sumArmRaw(built1, arm, "core") + sumArmRaw(built2, arm, "core");
    const s0Cap = round2(s0 * contingency);
    const countedBudget = round2(counted * contingency);
    armPilotSummary.push({
      arm,
      tier: "core_3_models",
      stage0_expected_usd: round2(s0),
      stage0_pilot_cap_usd: s0Cap,
      counted_waves_expected_usd: round2(counted),
      counted_waves_budget_usd: countedBudget,
      pilot_share_of_budget_pct: countedBudget > 0 ? round2((s0Cap / countedBudget) * 100) : 0,
    });
  }

  const optS0Raw = built0.rawOptionalExpected;
  const optCountedRaw = built1.rawOptionalExpected + built2.rawOptionalExpected;
  const optS0 = round2(optS0Raw);
  const optS0Cap = round2(optS0Raw * contingency);
  const optCounted = round2(optCountedRaw);
  const optCountedBudget = round2(optCountedRaw * contingency);
  armPilotSummary.push({
    arm: "optional-particle-1-all-arms",
    tier: "optional_particle_1",
    stage0_expected_usd: optS0,
    stage0_pilot_cap_usd: optS0Cap,
    counted_waves_expected_usd: optCounted,
    counted_waves_budget_usd: optCountedBudget,
    pilot_share_of_budget_pct: optCountedBudget > 0 ? round2((optS0Cap / optCountedBudget) * 100) : 0,
  });

  const unitPrices = {} as Record<SubjectModelKey, Record<AblationArm, number>>;
  for (const model of [...CORE_SUBJECT_MODELS, ...OPTIONAL_PHASED_SUBJECT_MODELS]) {
    unitPrices[model] = {
      bare: round4(armUnitUsd("bare", model, asOfUtc)),
      "pregate-deterministic-only": 0,
      "stripped-ship-single-voice": round4(armUnitUsd("stripped-ship-single-voice", model, asOfUtc)),
      "full-ship-v1-111-3": round4(armUnitUsd("full-ship-v1-111-3", model, asOfUtc)),
    };
  }

  const coreExpected = round2(wave0.core_expected_usd + wave1.core_expected_usd + wave2.core_expected_usd);
  const coreCeiling = round2(wave0.core_ceiling_usd + wave1.core_ceiling_usd + wave2.core_ceiling_usd);
  const optExpected = round2(
    wave0.optional_particle_expected_usd +
      wave1.optional_particle_expected_usd +
      wave2.optional_particle_expected_usd,
  );
  const optCeiling = round2(
    wave0.optional_particle_ceiling_usd +
      wave1.optional_particle_ceiling_usd +
      wave2.optional_particle_ceiling_usd,
  );

  return {
    price_table_as_of_utc: asOfUtc,
    gstack_version: TARGET_GSTACK_REVISION.version,
    gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
    ubicloud_vm_usd: 0,
    llm_eval_judge_usd: 0,
    zero_llm_baseline_arm_usd: 0,
    unit_prices_usd: unitPrices,
    waves: {
      stage0_smoke: wave0,
      wave1_calibration: wave1,
      wave2_confirmation: wave2,
    },
    arm_pilot_summary: armPilotSummary,
    totals: {
      core_expected_usd: coreExpected,
      core_ceiling_usd: coreCeiling,
      optional_particle_expected_usd: optExpected,
      optional_particle_ceiling_usd: optCeiling,
      combined_expected_usd: round2(coreExpected + optExpected),
      combined_ceiling_usd: round2(coreCeiling + optCeiling),
    },
  };
}
