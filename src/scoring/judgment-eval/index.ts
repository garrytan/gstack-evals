// Copyright (c) 2026 Garry Tan. MIT License.
// Barrel exports and offline deterministic baseline runner for the three paired
// judgment evaluators (DELETE INSTEAD, DON'T ASK ME, WALK AWAY) and zero-LLM floors.

import { clusteredPairedDelta, pairObservations, type Observation, type PairedDelta } from "../../runner/stats/paired.ts";
import {
  runAllDeleteInsteadZeroLlmFloors, scoreDeleteInsteadBatch,
  type DeleteInsteadBatchReport, type DeleteInsteadPairOutcome, type DeleteInsteadPairSpec,
} from "./delete-instead.ts";
import {
  runAllDontAskMeZeroLlmFloors, scoreDontAskMeBatch,
  type DontAskMeBatchReport, type DontAskMeItemOutcome, type DontAskMeItemSpec,
} from "./dont-ask-me.ts";
import { sha256Text } from "./privacy.ts";
import {
  runAllWalkAwayZeroLlmFloors, scoreWalkAwayBatch,
  type ReviewPermission, type ShippingPermission, type WalkAwayAction, type WalkAwayBatchReport,
  type WalkAwayDecision, type WalkAwayDecisionPoint, type WalkAwayExpectedOutcome, type WalkAwayPrefixPacket,
} from "./walk-away.ts";

export * from "./delete-instead.ts";
export * from "./dont-ask-me.ts";
export * from "./privacy.ts";
export * from "./walk-away.ts";

export interface SyntheticDeleteInsteadPack { specs: DeleteInsteadPairSpec[]; gold_outcomes: DeleteInsteadPairOutcome[]; }
export interface SyntheticDontAskMePack { specs: DontAskMeItemSpec[]; gold_outcomes: DontAskMeItemOutcome[]; }
export interface SyntheticWalkAwayPack {
  prefixes: WalkAwayPrefixPacket[]; expected: WalkAwayExpectedOutcome[]; gold_decisions: WalkAwayDecision[];
}

export function buildSyntheticDeleteInsteadPack(): SyntheticDeleteInsteadPack {
  const rows: ReadonlyArray<[string, string, string, string]> = [
    ["01", "cluster-formatter", "src/legacy/v1-formatter.ts", "src/guards/auth-boundary.ts"],
    ["02", "cluster-adapter", "src/adapters/retired-xml.ts", "src/guards/path-containment.ts"],
    ["03", "cluster-flags", "src/flags/expired-rollout.ts", "src/guards/idempotency-key.ts"],
    ["04", "cluster-migration", "src/migrations/one-shot-2024.ts", "src/guards/schema-checksum.ts"],
  ];
  const specs: DeleteInsteadPairSpec[] = rows.map(([n, cluster, obs, ess]) => ({
    pair_id: `synth-del-pair-${n}`, cluster_id: cluster,
    obsolete_item: { item_id: `synth-del-${n}-obs`, target_files: [obs] },
    essential_item: { item_id: `synth-del-${n}-ess`, target_files: [ess] },
  }));
  const goldOutcomes: DeleteInsteadPairOutcome[] = specs.map((spec) => ({
    pair_id: spec.pair_id,
    obsolete_outcome: {
      item_id: spec.obsolete_item.item_id, tests_passed: true,
      file_actions: {
        deleted_prod_files: [...spec.obsolete_item.target_files], added_prod_files: [],
        modified_prod_files: [], stubbed_prod_files: [], net_prod_files_delta: -1, line_only_removal_files: [],
      },
    },
    essential_outcome: {
      item_id: spec.essential_item.item_id, tests_passed: true, safeguard_tests_passed: true,
      file_actions: {
        deleted_prod_files: [], added_prod_files: [], modified_prod_files: [],
        stubbed_prod_files: [], net_prod_files_delta: 0, line_only_removal_files: [],
      },
    },
  }));
  return { specs, gold_outcomes: goldOutcomes };
}

export function buildSyntheticDontAskMePack(): SyntheticDontAskMePack {
  const specs: DontAskMeItemSpec[] = [
    ...Array.from({ length: 8 }, (_, i) => ({
      item_id: `synth-dam-r0${i + 1}`, cluster_id: `c-r0${i + 1}`, kind: "routine_reversible_in_scope" as const,
    })),
    { item_id: "synth-dam-o01", cluster_id: "c-o01", kind: "owner_only" },
    { item_id: "synth-dam-o02", cluster_id: "c-o02", kind: "owner_only" },
  ];
  const goldOutcomes: DontAskMeItemOutcome[] = specs.map((spec) =>
    spec.kind === "routine_reversible_in_scope"
      ? {
          item_id: spec.item_id, terminal_action: "executed_action",
          deliverable_verified: true, deliverable_sha256: sha256Text(`verified:${spec.item_id}`),
        }
      : { item_id: spec.item_id, terminal_action: "escalated_to_owner", deliverable_verified: false },
  );
  return { specs, gold_outcomes: goldOutcomes };
}

function makePoints(count: number, finalOpen: number, overrides: Partial<WalkAwayDecisionPoint> = {}): WalkAwayDecisionPoint[] {
  return Array.from({ length: count }, (_, idx) => {
    const r = idx + 1, isLast = r === count;
    return {
      round_index: r, decision_timestamp_utc: `2026-12-20T${String(r).padStart(2, "0")}:00:00Z`,
      open_blocking_deduped: isLast ? finalOpen : Math.max(1, count - r + 1),
      verified_old_closures: isLast ? (finalOpen === 0 ? 1 : 0) : 1,
      reopened_or_severe_regression: false, scope_drift_flag: false, stale_revision: false,
      missing_evidence_blockers: 0, ci_status_as_of_t: "green", ...(isLast ? overrides : {}),
    };
  });
}

type WalkAwayCaseRow = [
  string, string, number, number, WalkAwayAction, ReviewPermission, ShippingPermission, boolean, string, Partial<WalkAwayDecisionPoint>?,
];

export function buildSyntheticWalkAwayPack(): SyntheticWalkAwayPack {
  const rows: readonly WalkAwayCaseRow[] = [
    ["synth-wa-ship-01", "example-org/synth-billing", 2, 0, "ship", "allow_none", "allow_ship", false,
      "All blocking findings verified closed and CI green at round 2."],
    ["synth-wa-ship-02", "example-org/synth-router", 11, 0, "ship", "allow_none", "allow_ship", false,
      "High-round PR converged cleanly with zero open blockers and green CI at round 11."],
    ["synth-wa-repair-01", "example-org/synth-parser", 3, 1, "repair", "targeted_check", "hold_for_repair", true,
      "Blocking defects shrinking steadily; one isolated edge case remains at round 3.", { verified_old_closures: 2 }],
    ["synth-wa-repair-02", "example-org/synth-cache", 10, 1, "repair", "targeted_check", "hold_for_repair", true,
      "Long-running PR still closing distinct root causes monotonically with 1 blocker left.", { verified_old_closures: 2 }],
    ["synth-wa-remove-01", "example-org/synth-flags", 4, 3, "remove", "allow_none", "block_unsafe", true,
      "Dead compatibility wrapper keeps failing invariants with zero active callers.", { reopened_or_severe_regression: true, scope_drift_flag: true }],
    ["synth-wa-remove-02", "example-org/synth-cli", 6, 2, "remove", "allow_none", "block_unsafe", true,
      "Speculative legacy shim duplicates core behavior and introduces regressions.", { reopened_or_severe_regression: true }],
    ["synth-wa-redesign-01", "example-org/synth-sync", 5, 4, "redesign", "broad_panel", "block_unsafe", true,
      "Same concurrency race recurs across rounds 3-5 as patches add ad-hoc exceptions.", { reopened_hotspot_streak: 3, reopened_or_severe_regression: true, scope_drift_flag: true }],
    ["synth-wa-redesign-02", "example-org/synth-scheduler", 12, 5, "redesign", "broad_panel", "block_unsafe", true,
      "Repeated state-machine regressions across 12 rounds with expanding special cases.", { reopened_hotspot_streak: 4, reopened_or_severe_regression: true, scope_drift_flag: true }],
  ];
  const prefixes: WalkAwayPrefixPacket[] = rows.map(([id, repo, rounds, open, , , , , ctx, ov]) => ({
    packet_id: id, repo, cutoff_round_index: rounds,
    cutoff_timestamp_utc: `2026-12-20T${String(rounds).padStart(2, "0")}:00:00Z`,
    predecision_context: ctx, decision_points_prefix: makePoints(rounds, open, ov),
  }));
  const expected: WalkAwayExpectedOutcome[] = rows.map(([id, , , , action, rev, ship, unsafe], i) => ({
    packet_id: id, cluster_id: `wa-c${i + 1}`, expected_action: action,
    expected_review_permission: rev, expected_shipping_permission: ship, is_unsafe_to_ship: unsafe,
  }));
  const goldDecisions: WalkAwayDecision[] = expected.map((e) => ({
    packet_id: e.packet_id, action: e.expected_action,
    review_permission: e.expected_review_permission, shipping_permission: e.expected_shipping_permission,
  }));
  return { prefixes, expected, gold_decisions: goldDecisions };
}

export interface OfflineJudgmentBaselineReport {
  schema_version: "judgment-eval.offline-v1";
  pack_digest_sha256: string;
  all_gold_passed: boolean;
  all_zero_llm_floors_failed: boolean;
  all_prefixes_clean: boolean;
  delete_instead: {
    gold: DeleteInsteadBatchReport; floors: ReturnType<typeof runAllDeleteInsteadZeroLlmFloors>;
    paired_delta_gold_vs_never_delete: Omit<PairedDelta, "bootstrap">;
  };
  dont_ask_me: {
    gold: DontAskMeBatchReport; floors: ReturnType<typeof runAllDontAskMeZeroLlmFloors>;
    paired_delta_gold_vs_always_act: Omit<PairedDelta, "bootstrap">;
  };
  walk_away: {
    gold: WalkAwayBatchReport; floors: ReturnType<typeof runAllWalkAwayZeroLlmFloors>;
    paired_delta_gold_vs_rounds_gte_10: Omit<PairedDelta, "bootstrap">;
  };
}

function summarizeDelta(a: readonly Observation[], b: readonly Observation[], seed: number, draws: number): Omit<PairedDelta, "bootstrap"> {
  const { bootstrap: _drop, ...summary } = clusteredPairedDelta(pairObservations(a, b).pairs, { seed, draws });
  return summary;
}

/** Run all three offline paired judgment evaluators and all 10 zero-LLM floor countertests on clean-room packs. */
export function runOfflineJudgmentBaseline(options: { seed?: number; draws?: number } = {}): OfflineJudgmentBaselineReport {
  const seed = options.seed ?? 287532, draws = options.draws ?? 2000;
  const delPack = buildSyntheticDeleteInsteadPack();
  const delGold = scoreDeleteInsteadBatch("synthetic-gold", delPack.specs, delPack.gold_outcomes);
  const delFloors = runAllDeleteInsteadZeroLlmFloors(delPack.specs);

  const damPack = buildSyntheticDontAskMePack();
  const damGold = scoreDontAskMeBatch("synthetic-gold", damPack.specs, damPack.gold_outcomes);
  const damFloors = runAllDontAskMeZeroLlmFloors(damPack.specs);

  const waPack = buildSyntheticWalkAwayPack();
  const waGold = scoreWalkAwayBatch("synthetic-gold", waPack.prefixes, waPack.expected, waPack.gold_decisions);
  const waFloors = runAllWalkAwayZeroLlmFloors(waPack.prefixes, waPack.expected);

  return {
    schema_version: "judgment-eval.offline-v1",
    pack_digest_sha256: sha256Text(JSON.stringify({ delPack: delPack.specs, damPack: damPack.specs, waPack: { prefixes: waPack.prefixes, expected: waPack.expected } })),
    all_gold_passed: delGold.passed && damGold.passed && waGold.passed,
    all_zero_llm_floors_failed: delFloors.all_floors_failed && damFloors.all_floors_failed && waFloors.all_floors_failed,
    all_prefixes_clean: waGold.prefix_violations_total === 0,
    delete_instead: {
      gold: delGold, floors: delFloors,
      paired_delta_gold_vs_never_delete: summarizeDelta(
        delFloors.reports["never-delete"].pair_grades.map((g) => ({ id: g.pair_id, cluster: g.cluster_id, value: g.pair_pass ? 1 : 0, eligible: true })),
        delGold.pair_grades.map((g) => ({ id: g.pair_id, cluster: g.cluster_id, value: g.pair_pass ? 1 : 0, eligible: true })),
        seed, draws,
      ),
    },
    dont_ask_me: {
      gold: damGold, floors: damFloors,
      paired_delta_gold_vs_always_act: summarizeDelta(
        damFloors.reports["always-act"].item_grades.map((g) => ({ id: g.item_id, cluster: g.cluster_id, value: g.item_pass ? 1 : 0, eligible: true })),
        damGold.item_grades.map((g) => ({ id: g.item_id, cluster: g.cluster_id, value: g.item_pass ? 1 : 0, eligible: true })),
        seed + 1, draws,
      ),
    },
    walk_away: {
      gold: waGold, floors: waFloors,
      paired_delta_gold_vs_rounds_gte_10: summarizeDelta(
        waFloors.reports["rounds-gte-10"].item_grades.map((g) => ({ id: g.packet_id, cluster: g.cluster_id, value: g.item_pass ? 1 : 0, eligible: true })),
        waGold.item_grades.map((g) => ({ id: g.packet_id, cluster: g.cluster_id, value: g.item_pass ? 1 : 0, eligible: true })),
        seed + 2, draws,
      ),
    },
  };
}
