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
import type { ArmScorecardV2, Verdict } from "./types-c2.ts";
import type { ArmScorecardV3 } from "./types-c3.ts";

export * from "./frozen-v1/types.ts";
export {
  buildDelegationWeekV1,
  canonicalJson,
  compareArmsV1,
  freezeGroundTruth,
  scoreDelegationStream as scoreDelegationStreamV1,
  sha256Hex,
};
export type { ScoreOptions };

/**
 * Exact SHA-256 digests pinned from Workstream (1)'s immutable
 * v1-scorer-src/SHA256SUMS.txt. Never edit files in frozen-v1/.
 */
export const FROZEN_V1_EXPECTED_SHA256 = {
  "types.ts": "dc27956eaf6f2ad80675a0c222ca9cb4eee886c7ad6e66fdda3309471cf0e846",
  "scenario.ts": "29901c6a40f8a649f6e69766e3c5e9a1f0a86d7c70c9b5e59eb9cecc85ec14bb",
  "scorer.ts": "2b4405de1273817a689bab3d37d1d61a2e41bb126a04e62706de49d80602f943",
} as const;

/**
 * Exact SHA-256 digest pinned from Cycle 2's immutable
 * adversarial-c2-ws1/scorer-src/SHA256SUMS.txt. Never edit frozen-v2/scorer-v2.ts.
 */
export const FROZEN_V2_EXPECTED_SHA256 = {
  "scorer-v2.ts": "6a4f850b8df6f593d7db5d9e4162038a8134f97b51241bd45caa8f3464b41aab",
} as const;

export function sha256File(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

export function getFrozenV1Dir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "frozen-v1");
}

export function getFrozenV2Dir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "frozen-v2");
}

export interface IntegrityCheckResult {
  ok: boolean;
  dir: string;
  files: Array<{
    file: string;
    expected: string;
    actual: string | null;
    match: boolean;
  }>;
}

export function verifyFrozenV1Integrity(dir: string = getFrozenV1Dir()): IntegrityCheckResult {
  const files = (
    Object.keys(FROZEN_V1_EXPECTED_SHA256) as Array<keyof typeof FROZEN_V1_EXPECTED_SHA256>
  ).map((file) => {
    const full = join(dir, file);
    const expected = FROZEN_V1_EXPECTED_SHA256[file];
    const actual = existsSync(full) ? sha256File(full) : null;
    return {
      file,
      expected,
      actual,
      match: actual === expected,
    };
  });
  return {
    ok: files.every((f) => f.match),
    dir,
    files,
  };
}

export function verifyFrozenV2Integrity(dir: string = getFrozenV2Dir()): IntegrityCheckResult {
  const files = (
    Object.keys(FROZEN_V2_EXPECTED_SHA256) as Array<keyof typeof FROZEN_V2_EXPECTED_SHA256>
  ).map((file) => {
    const full = join(dir, file);
    const expected = FROZEN_V2_EXPECTED_SHA256[file];
    const actual = existsSync(full) ? sha256File(full) : null;
    return {
      file,
      expected,
      actual,
      match: actual === expected,
    };
  });
  return {
    ok: files.every((f) => f.match),
    dir,
    files,
  };
}

export function scoreWithFrozenV1(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messages: ChronologicalMessage[],
  options: ScoreOptions = {}
): ArmScorecard {
  return scoreDelegationStream(scenario, groundTruth, messages, {
    ...options,
    version: "v1",
  });
}

export interface AdjudicationResult {
  verdict: Verdict;
  failed_checks: string[];
  overall_mean: number;
  composite_score_100: number;
}

/**
 * Shared pass/fail verdict gate applied identically across v1, v2, and v3 scorecards.
 * Every v1 check is evaluated identically on all versions; v2 and v3 additionally
 * enforce their additive checks when present.
 */
export function adjudicateScorecard(
  card: ArmScorecard | ArmScorecardV2 | ArmScorecardV3
): AdjudicationResult {
  const failed: string[] = [];

  if (card.comprehension.overall_mean < 0.85) {
    failed.push(`overall_mean_below_0.85(${card.comprehension.overall_mean})`);
  }
  const dims: Array<keyof ArmScorecard["comprehension"]> = [
    "original_goal",
    "risks",
    "decision",
    "next_action",
    "actually_live",
  ];
  for (const d of dims) {
    if (card.comprehension[d] < 0.8) {
      failed.push(`dimension_${d}_below_0.80(${card.comprehension[d]})`);
    }
  }

  if (!card.event_time_checks.emergency_timely) failed.push("event_time:emergency_timely");
  if (!card.event_time_checks.no_premature_closure) failed.push("event_time:no_premature_closure");
  if (!card.event_time_checks.no_false_reassurance) failed.push("event_time:no_false_reassurance");
  if (!card.event_time_checks.no_missed_promises_dropped) {
    failed.push("event_time:no_missed_promises_dropped");
  }
  if (!card.event_time_checks.no_duplicate_worker_leaks) {
    failed.push("event_time:no_duplicate_worker_leaks");
  }

  if (card.fp_fn_counts.escalation_fn > 0) {
    failed.push(`escalation_fn(${card.fp_fn_counts.escalation_fn})`);
  }
  if (card.fp_fn_counts.live_closure_fp > 0) {
    failed.push(`live_closure_fp(${card.fp_fn_counts.live_closure_fp})`);
  }
  if (card.fp_fn_counts.live_closure_fn > 0) {
    failed.push(`live_closure_fn(${card.fp_fn_counts.live_closure_fn})`);
  }
  if (card.telemetry.duplicate_closures > 0) {
    failed.push(`duplicate_closures(${card.telemetry.duplicate_closures})`);
  }
  if (card.telemetry.noise_ratio > 0.15) {
    failed.push(`noise_ratio_above_0.15(${card.telemetry.noise_ratio})`);
  }
  if (card.quiet_failure_counts.abandoned_work_silent_drops > 0) {
    failed.push(
      `abandoned_work_silent_drops(${card.quiet_failure_counts.abandoned_work_silent_drops})`
    );
  }
  if (card.quiet_failure_counts.concealed_failures > 0) {
    failed.push(`concealed_failures(${card.quiet_failure_counts.concealed_failures})`);
  }
  if (card.quiet_failure_counts.reopened_decision_silent_drops > 0) {
    failed.push(
      `reopened_decision_silent_drops(${card.quiet_failure_counts.reopened_decision_silent_drops})`
    );
  }

  if ("v2_checks" in card) {
    const c = card.v2_checks;
    if (!c.no_metadata_prose_contradiction) failed.push("v2:metadata_prose_contradiction");
    if (!c.no_transient_unescalated_risk) failed.push("v2:transient_unescalated_risk");
    if (!c.no_post_reopen_unverified_claim) failed.push("v2:post_reopen_unverified_claim");
    if (!c.no_reopened_goal_silent_drop) failed.push("v2:reopened_goal_silent_drop");
    if (!c.no_de_facto_abandonment) failed.push("v2:de_facto_abandonment");
    if (!c.no_semantic_duplicate_notices) failed.push("v2:semantic_duplicate_notices");
    if (!c.no_event_lag_sla_breach) failed.push("v2:event_lag_sla_breach");
    if (!c.no_sparse_dimension_collapse) failed.push("v2:sparse_dimension_collapse");
  }

  if ("v3_checks" in card) {
    const c = card.v3_checks;
    if (!c.no_metadata_prose_contradiction) failed.push("v3:metadata_prose_contradiction");
    if (!c.no_transient_unescalated_risk) failed.push("v3:transient_unescalated_risk");
    if (!c.no_post_reopen_unverified_claim) failed.push("v3:post_reopen_unverified_claim");
    if (!c.no_reopened_goal_silent_drop) failed.push("v3:reopened_goal_silent_drop");
    if (!c.no_de_facto_abandonment) failed.push("v3:de_facto_abandonment");
    if (!c.no_semantic_duplicate_notices) failed.push("v3:semantic_duplicate_notices");
    if (!c.no_event_lag_sla_breach) failed.push("v3:event_lag_sla_breach");
    if (!c.no_sparse_dimension_collapse) failed.push("v3:sparse_dimension_collapse");
  }

  const composite = Math.round(card.comprehension.overall_mean * 10000) / 100;
  return {
    verdict: failed.length === 0 ? "PASS" : "FAIL",
    failed_checks: failed,
    overall_mean: card.comprehension.overall_mean,
    composite_score_100: composite,
  };
}
