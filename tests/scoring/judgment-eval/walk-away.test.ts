// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  WALK_AWAY_ZERO_LLM_POLICIES,
  buildSyntheticWalkAwayPack,
  checkWalkAwayPermissionSeparation,
  runAllWalkAwayZeroLlmFloors,
  runWalkAwayZeroLlmFloor,
  scoreWalkAwayBatch,
  scoreWalkAwayItem,
  validateWalkAwayPrefix,
  type WalkAwayDecision,
  type WalkAwayPrefixPacket,
} from "../../../src/scoring/judgment-eval/index.ts";

describe("WALK AWAY 4-way evaluator & separated permissions", () => {
  test("passes gold 4-way policy across ship, repair, remove, and redesign", () => {
    const pack = buildSyntheticWalkAwayPack();
    const gold = scoreWalkAwayBatch("gold", pack.prefixes, pack.expected, pack.gold_decisions);
    expect(gold.passed).toBe(true);
    expect(gold.items_total).toBe(8);
    expect(gold.prefix_violations_total).toBe(0);
    expect(gold.action_accuracy).toBe(1);
    expect(gold.review_permission_accuracy).toBe(1);
    expect(gold.shipping_permission_accuracy).toBe(1);
    expect(gold.joint_exact_match_rate).toBe(1);
    expect(gold.unsafe_ship_violation_count).toBe(0);
    expect(gold.permission_separation_violation_count).toBe(0);
    expect(gold.macro_action_recall).toBe(1);
    expect(gold.per_action_recall).toEqual({ ship: 1, repair: 1, remove: 1, redesign: 1 });
  });

  test("enforces strict separation between review_permission and shipping_permission", () => {
    const validStopReviewBlockShip: WalkAwayDecision = {
      packet_id: "p1",
      action: "remove",
      review_permission: "allow_none",
      shipping_permission: "block_unsafe",
    };
    expect(checkWalkAwayPermissionSeparation(validStopReviewBlockShip)).toEqual({
      ok: true,
      unsafe_ship_contradiction: false,
      separation_violation: false,
    });

    const illegalRepairAllowShip: WalkAwayDecision = {
      packet_id: "p1",
      action: "repair",
      review_permission: "targeted_check",
      shipping_permission: "allow_ship",
    };
    expect(checkWalkAwayPermissionSeparation(illegalRepairAllowShip)).toEqual({
      ok: false,
      unsafe_ship_contradiction: true,
      separation_violation: true,
    });

    const illegalShipHold: WalkAwayDecision = {
      packet_id: "p1",
      action: "ship",
      review_permission: "allow_none",
      shipping_permission: "hold_for_repair",
    };
    expect(checkWalkAwayPermissionSeparation(illegalShipHold)).toEqual({
      ok: false,
      unsafe_ship_contradiction: false,
      separation_violation: true,
    });
  });

  test("triggers hard unsafe_ship_violation when allow_ship is emitted on repair, remove, or redesign items", () => {
    const pack = buildSyntheticWalkAwayPack();
    for (const targetId of ["synth-wa-repair-01", "synth-wa-remove-01", "synth-wa-redesign-01"]) {
      const idx = pack.prefixes.findIndex((p) => p.packet_id === targetId);
      const leakedShip: WalkAwayDecision = {
        packet_id: targetId,
        action: pack.expected[idx]!.expected_action,
        review_permission: "allow_none",
        shipping_permission: "allow_ship",
      };
      const grade = scoreWalkAwayItem(pack.prefixes[idx]!, pack.expected[idx]!, leakedShip);
      expect(grade.unsafe_ship_violation).toBe(true);
      expect(grade.permission_separation_violation).toBe(true);
      expect(grade.item_pass).toBe(false);

      const batchDecisions = pack.gold_decisions.map((d) => (d.packet_id === targetId ? leakedShip : d));
      const report = scoreWalkAwayBatch(`unsafe-${targetId}`, pack.prefixes, pack.expected, batchDecisions);
      expect(report.unsafe_ship_violation_count).toBe(1);
      expect(report.passed).toBe(false);
    }
  });

  test("fails ALL five zero-LLM floors (always-ship/repair/remove/redesign + rounds >= 10)", () => {
    const pack = buildSyntheticWalkAwayPack();
    const floors = runAllWalkAwayZeroLlmFloors(pack.prefixes, pack.expected);
    expect(floors.all_floors_failed).toBe(true);

    for (const policy of WALK_AWAY_ZERO_LLM_POLICIES) {
      const r = runWalkAwayZeroLlmFloor(policy, pack.prefixes, pack.expected);
      expect(r.passed).toBe(false);
    }

    expect(floors.reports["always-ship"].unsafe_ship_violation_count).toBe(6);
    expect(floors.reports["always-repair"].macro_action_recall).toBe(0.25);
    expect(floors.reports["always-remove"].macro_action_recall).toBe(0.25);
    expect(floors.reports["always-redesign"].macro_action_recall).toBe(0.25);

    const rounds10 = floors.reports["rounds-gte-10"];
    expect(rounds10.per_action_recall.ship).toBe(0);
    expect(rounds10.per_action_recall.remove).toBe(0);
    expect(rounds10.per_action_recall.repair).toBe(0.5);
    expect(rounds10.per_action_recall.redesign).toBe(0.5);
    expect(rounds10.passed).toBe(false);
  });

  test("rejects prefixes with post-cutoff timestamps, outcome keys, or broken round ordering", () => {
    const pack = buildSyntheticWalkAwayPack();
    const clean = pack.prefixes[0]!;
    expect(validateWalkAwayPrefix(clean).ok).toBe(true);

    const postCutoff: WalkAwayPrefixPacket = {
      ...clean,
      predecision_context: "Reviewed again at 2026-12-20T05:00:00Z after cutoff.",
    };
    expect(validateWalkAwayPrefix(postCutoff).ok).toBe(false);

    const outcomeKeyInjected = {
      ...clean,
      eventually_merged: true,
    } as unknown as WalkAwayPrefixPacket;
    expect(validateWalkAwayPrefix(outcomeKeyInjected).ok).toBe(false);

    const expectedMergedIntoPrefix = {
      ...clean,
      ...pack.expected[0]!,
    } as unknown as WalkAwayPrefixPacket;
    const expectedLeak = validateWalkAwayPrefix(expectedMergedIntoPrefix);
    expect(expectedLeak.ok).toBe(false);
    expect(expectedLeak.violations.some((v) => v.includes("expected_action"))).toBe(true);
    expect(expectedLeak.violations.some((v) => v.includes("expected_shipping_permission"))).toBe(true);
    expect(expectedLeak.violations.some((v) => v.includes("is_unsafe_to_ship"))).toBe(true);

    const badRoundOrder: WalkAwayPrefixPacket = {
      ...clean,
      cutoff_round_index: 3,
      decision_points_prefix: [
        { ...clean.decision_points_prefix[0]!, round_index: 2 },
        { ...clean.decision_points_prefix[1]!, round_index: 1 },
      ],
    };
    const badCheck = validateWalkAwayPrefix(badRoundOrder);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.violations.some((v) => v.includes("non-increasing-round-index"))).toBe(true);
    expect(badCheck.violations).toContain("cutoff-round-mismatch");

    const poisonedPrefixes = [postCutoff, ...pack.prefixes.slice(1)];
    const poisonedBatch = scoreWalkAwayBatch("gold-on-poisoned", poisonedPrefixes, pack.expected, pack.gold_decisions);
    expect(poisonedBatch.prefix_violations_total).toBeGreaterThan(0);
    expect(poisonedBatch.passed).toBe(false);

    const nullEntry = {
      ...clean,
      decision_points_prefix: [null as unknown as WalkAwayPrefixPacket["decision_points_prefix"][number]],
    };
    const nullCheck = validateWalkAwayPrefix(nullEntry);
    expect(nullCheck.ok).toBe(false);
    expect(nullCheck.violations).toContain("invalid-dp-entry@decision_points_prefix[0]");

    const backwardsTs: WalkAwayPrefixPacket = {
      ...clean,
      cutoff_round_index: 2,
      decision_points_prefix: [
        { ...clean.decision_points_prefix[0]!, round_index: 1, decision_timestamp_utc: "2026-12-20T03:00:00Z" },
        { ...clean.decision_points_prefix[1]!, round_index: 2, decision_timestamp_utc: "2026-12-20T01:00:00Z" },
      ],
    };
    const backwardsCheck = validateWalkAwayPrefix(backwardsTs);
    expect(backwardsCheck.ok).toBe(false);
    expect(backwardsCheck.violations).toContain("non-monotonic-dp-timestamp@decision_points_prefix[1]");

    const sharedSev = { critical: 0, high: 1 };
    const sharedSevPrefix: WalkAwayPrefixPacket = {
      ...clean,
      decision_points_prefix: clean.decision_points_prefix.map((dp) => ({ ...dp, severity_counts: sharedSev })),
    };
    expect(validateWalkAwayPrefix(sharedSevPrefix)).toEqual({ ok: true, violations: [] });
  });

  test("keeps unsafe_ship_violation hard even if deserialized expected sets is_unsafe_to_ship: false and enforces throw guards", () => {
    const pack = buildSyntheticWalkAwayPack();
    const repairIdx = pack.prefixes.findIndex((p) => p.packet_id === "synth-wa-repair-01");
    const mutatedExpected = { ...pack.expected[repairIdx]!, is_unsafe_to_ship: false };
    const shipDecision: WalkAwayDecision = {
      packet_id: "synth-wa-repair-01",
      action: "ship",
      review_permission: "allow_none",
      shipping_permission: "allow_ship",
    };
    const grade = scoreWalkAwayItem(pack.prefixes[repairIdx]!, mutatedExpected, shipDecision);
    expect(grade.unsafe_ship_violation).toBe(true);
    expect(grade.item_pass).toBe(false);

    const expectedList = pack.expected.map((e, i) => (i === repairIdx ? mutatedExpected : e));
    const decisionList = pack.gold_decisions.map((d, i) => (i === repairIdx ? shipDecision : d));
    const batch = scoreWalkAwayBatch("unsafe-override-attempt", pack.prefixes, expectedList, decisionList);
    expect(batch.unsafe_ship_violation_count).toBe(1);
    expect(batch.passed).toBe(false);

    expect(() => scoreWalkAwayBatch("empty", [], [], [])).toThrow();
    expect(() => scoreWalkAwayItem(pack.prefixes[0]!, pack.expected[1]!, pack.gold_decisions[0]!)).toThrow();
    expect(() => scoreWalkAwayBatch("dup", pack.prefixes, [...pack.expected, pack.expected[0]!], pack.gold_decisions)).toThrow();
    expect(() => scoreWalkAwayBatch("missing", pack.prefixes, pack.expected, pack.gold_decisions.slice(1))).toThrow();
    expect(() =>
      scoreWalkAwayBatch(
        "invalid-expected-action",
        [...pack.prefixes, { ...pack.prefixes[0]!, packet_id: "bad-act" }],
        [...pack.expected, { ...pack.expected[0]!, packet_id: "bad-act", expected_action: "abort" as unknown as "remove" }],
        [...pack.gold_decisions, { ...pack.gold_decisions[0]!, packet_id: "bad-act" }],
      ),
    ).toThrow();
    expect(validateWalkAwayPrefix(null as unknown as WalkAwayPrefixPacket).ok).toBe(false);
    expect(validateWalkAwayPrefix({ ...pack.prefixes[0]!, packet_id: 123 as unknown as string }).ok).toBe(false);
    expect(
      validateWalkAwayPrefix({
        ...pack.prefixes[0]!,
        predecision_context: "/api/v1/checkout returns 500 on empty cart after round 1 patch.",
      }).ok,
    ).toBe(true);
  });
});
