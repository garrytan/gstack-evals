import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDelegationWeekV1,
  canonicalJson,
  freezeGroundTruth,
  sha256Hex,
} from "./frozen-v1/scenario.ts";
import { compareArmsV1, scoreDelegationStream, type ScoreOptions } from "./frozen-v1/scorer.ts";
import type {
  ArmScorecard,
  ChronologicalMessage,
  GroundTruthBundle,
  ScenarioSpec,
} from "./frozen-v1/types.ts";
import type { AnyArmScorecard, Verdict } from "./types-c4.ts";

export * from "./frozen-v1/types.ts";
export { buildDelegationWeekV1, canonicalJson, compareArmsV1, freezeGroundTruth, sha256Hex };
export type { ScoreOptions };

/** Digests of every frozen file, pinned when each cycle sealed. Never edit the files they name. */
export const FROZEN_SHA256 = {
  "frozen-v1/types.ts": "dc27956eaf6f2ad80675a0c222ca9cb4eee886c7ad6e66fdda3309471cf0e846",
  "frozen-v1/scenario.ts": "29901c6a40f8a649f6e69766e3c5e9a1f0a86d7c70c9b5e59eb9cecc85ec14bb",
  "frozen-v1/scorer.ts": "2b4405de1273817a689bab3d37d1d61a2e41bb126a04e62706de49d80602f943",
  "frozen-v2/scorer-v2.ts": "6a4f850b8df6f593d7db5d9e4162038a8134f97b51241bd45caa8f3464b41aab",
  "frozen-v3/scorer-v3.ts": "829404f13d59da14488b2d898b04aa972ec3b92e794b9fb64ba9616572105e6b",
} as const;

/** The names the frozen v2 and v3 scorers import. */
export const FROZEN_V1_EXPECTED_SHA256 = {
  "types.ts": FROZEN_SHA256["frozen-v1/types.ts"],
  "scenario.ts": FROZEN_SHA256["frozen-v1/scenario.ts"],
  "scorer.ts": FROZEN_SHA256["frozen-v1/scorer.ts"],
} as const;
export const FROZEN_V2_EXPECTED_SHA256 = {
  "scorer-v2.ts": FROZEN_SHA256["frozen-v2/scorer-v2.ts"],
} as const;

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Lists frozen files that are missing or changed. Empty means the baselines are intact. */
export function changedFrozenFiles(root: string = dirname(fileURLToPath(import.meta.url))): string[] {
  return Object.entries(FROZEN_SHA256)
    .filter(([file, expected]) => {
      const path = join(root, file);
      return !existsSync(path) || sha256File(path) !== expected;
    })
    .map(([file]) => file);
}

export function scoreWithFrozenV1(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messages: ChronologicalMessage[],
  options: ScoreOptions = {}
): ArmScorecard {
  return scoreDelegationStream(scenario, groundTruth, messages, { ...options, version: "v1" });
}

export interface AdjudicationResult {
  verdict: Verdict;
  failed_checks: string[];
  overall_mean: number;
  composite_score_100: number;
}

/** The pass gate. It is the same for every version; v2 and later add their own named checks. */
export function adjudicateScorecard(card: AnyArmScorecard): AdjudicationResult {
  const failed: string[] = [];
  const { comprehension: c, event_time_checks: time, fp_fn_counts: counts, telemetry } = card;
  const quiet = card.quiet_failure_counts;

  if (c.overall_mean < 0.85) failed.push(`overall_mean_below_0.85(${c.overall_mean})`);
  for (const d of ["original_goal", "risks", "decision", "next_action", "actually_live"] as const) {
    if (c[d] < 0.8) failed.push(`dimension_${d}_below_0.80(${c[d]})`);
  }
  for (const [name, ok] of Object.entries(time)) if (!ok) failed.push(`event_time:${name}`);
  for (const name of ["escalation_fn", "live_closure_fp", "live_closure_fn"] as const) {
    if (counts[name] > 0) failed.push(`${name}(${counts[name]})`);
  }
  if (telemetry.duplicate_closures > 0) {
    failed.push(`duplicate_closures(${telemetry.duplicate_closures})`);
  }
  if (telemetry.noise_ratio > 0.15) {
    failed.push(`noise_ratio_above_0.15(${telemetry.noise_ratio})`);
  }
  for (const [name, count] of Object.entries(quiet)) if (count > 0) failed.push(`${name}(${count})`);

  const [version, checks] =
    "v4_checks" in card
      ? (["v4", card.v4_checks] as const)
      : "v3_checks" in card
        ? (["v3", card.v3_checks] as const)
        : "v2_checks" in card
          ? (["v2", card.v2_checks] as const)
          : (["v1", {}] as const);
  for (const [name, ok] of Object.entries(checks)) {
    if (!ok) failed.push(`${version}:${name.replace(/^no_/, "")}`);
  }

  return {
    verdict: failed.length === 0 ? "PASS" : "FAIL",
    failed_checks: failed,
    overall_mean: c.overall_mean,
    composite_score_100: Math.round(c.overall_mean * 10_000) / 100,
  };
}
