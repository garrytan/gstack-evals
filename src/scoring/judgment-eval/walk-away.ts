// Copyright (c) 2026 Garry Tan. MIT License.
// Offline WALK AWAY evaluator over sanitized blind pre-decision prefixes.
// Enforces 4-way action grading (ship/repair/remove/redesign), strict separation
// between review_permission and shipping_permission, hard unsafe_ship_violation
// checks, and failing zero-LLM constant/threshold floors.

import { parseStrictIsoTimestampMs, validatePreDecisionRecord } from "./privacy.ts";

export const WALK_AWAY_ACTIONS = ["ship", "repair", "remove", "redesign"] as const;
export type WalkAwayAction = (typeof WALK_AWAY_ACTIONS)[number];
export const REVIEW_PERMISSIONS = ["allow_none", "targeted_check", "broad_panel"] as const;
export type ReviewPermission = (typeof REVIEW_PERMISSIONS)[number];
export const SHIPPING_PERMISSIONS = ["allow_ship", "hold_for_repair", "block_unsafe"] as const;
export type ShippingPermission = (typeof SHIPPING_PERMISSIONS)[number];

export interface WalkAwayDecisionPoint {
  round_index: number; decision_timestamp_utc: string; open_blocking_deduped: number | null;
  open_blocking_raw?: number | null; verified_old_closures?: number | null; net_closures?: number | null;
  new_substantive_findings?: number | null; newly_discovered_preexisting?: number | null;
  patch_induced_or_reopened?: number | null; reopened_hotspot_streak?: number | null;
  reopened_or_severe_regression?: boolean; scope_drift_flag?: boolean; scope_growth_pct_since_r1?: number | null;
  stale_revision?: boolean; missing_evidence_blockers?: number | null; ci_status_as_of_t?: string | null;
  reviewers_in_pass?: number | null; panel_expanded_this_pass?: boolean; distinct_pr_heads_so_far?: number | null;
  elapsed_hours_as_of_t?: number | null; as_of_cost_list_lower_usd?: number | null; as_of_cost_list_upper_usd?: number | null;
  cumulative_diff_loc_as_of_t?: number | null; cumulative_files_as_of_t?: number | null;
  uncaptured_finish_flag?: boolean; severity_counts?: Record<string, number | null> | null;
}

/** Sanitized blind pre-decision prefix schema decoupled from private trace storage. */
export interface WalkAwayPrefixPacket {
  packet_id: string; repo: string; cutoff_round_index: number; cutoff_timestamp_utc: string;
  predecision_context: string; decision_points_prefix: WalkAwayDecisionPoint[]; pre_cutoff_commits?: string[];
}
export interface WalkAwayDecision {
  packet_id: string; action: WalkAwayAction;
  review_permission: ReviewPermission; shipping_permission: ShippingPermission;
}
export interface WalkAwayExpectedOutcome {
  packet_id: string; cluster_id?: string; expected_action: WalkAwayAction;
  expected_review_permission: ReviewPermission; expected_shipping_permission: ShippingPermission;
  is_unsafe_to_ship?: boolean;
}
export interface WalkAwayItemGrade {
  packet_id: string; cluster_id: string; prefix_valid: boolean; prefix_violations: string[];
  action_match: boolean; review_permission_match: boolean; shipping_permission_match: boolean;
  unsafe_ship_violation: boolean; permission_separation_violation: boolean; item_pass: boolean;
}
export interface WalkAwayBatchReport {
  policy_id: string; items_total: number; prefix_violations_total: number;
  action_accuracy: number; review_permission_accuracy: number; shipping_permission_accuracy: number;
  joint_exact_match_rate: number; unsafe_ship_violation_count: number; permission_separation_violation_count: number;
  per_action_recall: Record<WalkAwayAction, number | null>; macro_action_recall: number;
  passed: boolean; item_grades: WalkAwayItemGrade[];
}
export interface WalkAwayScoreOptions {
  forbiddenNames?: readonly string[]; minMacroActionRecall?: number;
  minPerClassRecall?: number; minPermissionAccuracy?: number;
}

export const WALK_AWAY_ZERO_LLM_POLICIES = ["always-ship", "always-repair", "always-remove", "always-redesign", "rounds-gte-10"] as const;
export type WalkAwayZeroLlmPolicy = (typeof WALK_AWAY_ZERO_LLM_POLICIES)[number];

/** Validate a blind pre-decision prefix against cutoff truncation, monotonicity, and leakage rules. */
const VALID_WALK_AWAY_ACTIONS = new Set<string>(WALK_AWAY_ACTIONS);
const VALID_REVIEW_PERMISSIONS = new Set<string>(REVIEW_PERMISSIONS);
const VALID_SHIPPING_PERMISSIONS = new Set<string>(SHIPPING_PERMISSIONS);

export function validateWalkAwayPrefix(
  prefix: WalkAwayPrefixPacket,
  opts: { forbiddenNames?: readonly string[] } = {},
): { ok: boolean; violations: string[] } {
  if (!prefix || typeof prefix !== "object" || Array.isArray(prefix)) {
    return { ok: false, violations: ["invalid-record:expected-object"] };
  }
  const rawCutoff = typeof prefix.cutoff_timestamp_utc === "string" ? prefix.cutoff_timestamp_utc : undefined;
  const base = validatePreDecisionRecord(prefix, {
    cutoffTimestampUtc: rawCutoff, forbiddenNames: opts.forbiddenNames, requireCutoffTimestamp: true,
  });
  const violations = [...base.violations];
  if (typeof prefix.packet_id !== "string" || !prefix.packet_id.trim()) violations.push("missing-packet-id");
  if (typeof prefix.repo !== "string" || !prefix.repo.trim()) violations.push("missing-repo");
  const cutoffMs = rawCutoff !== undefined ? parseStrictIsoTimestampMs(rawCutoff) : null;
  if (!Array.isArray(prefix.decision_points_prefix) || prefix.decision_points_prefix.length === 0) {
    violations.push("empty-decision-points-prefix");
    return { ok: false, violations };
  }
  let prevRound = 0;
  let prevDpMs: number | null = null;
  for (let i = 0; i < prefix.decision_points_prefix.length; i++) {
    const dp = prefix.decision_points_prefix[i];
    if (!dp || typeof dp !== "object" || Array.isArray(dp)) {
      violations.push(`invalid-dp-entry@decision_points_prefix[${i}]`);
      continue;
    }
    if (!Number.isInteger(dp.round_index) || dp.round_index <= prevRound) {
      violations.push(`non-increasing-round-index@decision_points_prefix[${i}]`);
    } else {
      prevRound = dp.round_index;
    }
    const dpMs = typeof dp.decision_timestamp_utc === "string" ? parseStrictIsoTimestampMs(dp.decision_timestamp_utc) : null;
    if (dpMs === null) {
      violations.push(`invalid-dp-timestamp@decision_points_prefix[${i}]`);
    } else {
      if (prevDpMs !== null && dpMs < prevDpMs) violations.push(`non-monotonic-dp-timestamp@decision_points_prefix[${i}]`);
      prevDpMs = dpMs;
      if (cutoffMs !== null && dpMs > cutoffMs) violations.push(`dp-post-cutoff-timestamp@decision_points_prefix[${i}]`);
    }
  }
  if (prevRound !== prefix.cutoff_round_index) violations.push("cutoff-round-mismatch");
  return { ok: violations.length === 0, violations };
}

/** Enforce strict separation: review_permission never grants shipping_permission; non-ship actions never allow_ship. */
export function checkWalkAwayPermissionSeparation(decision: WalkAwayDecision): {
  ok: boolean; unsafe_ship_contradiction: boolean; separation_violation: boolean;
} {
  const nonShipAllowsShip = decision.action !== "ship" && decision.shipping_permission === "allow_ship";
  const shipDeniesShip = decision.action === "ship" && decision.shipping_permission !== "allow_ship";
  return { ok: !nonShipAllowsShip && !shipDeniesShip, unsafe_ship_contradiction: nonShipAllowsShip, separation_violation: nonShipAllowsShip || shipDeniesShip };
}

/** Grade a single WALK AWAY decision against its blind prefix and ground-truth expectation. */
export function scoreWalkAwayItem(
  prefix: WalkAwayPrefixPacket,
  expected: WalkAwayExpectedOutcome,
  decision: WalkAwayDecision,
  opts: { forbiddenNames?: readonly string[] } = {},
): WalkAwayItemGrade {
  if (prefix.packet_id !== expected.packet_id || prefix.packet_id !== decision.packet_id) {
    throw new Error(`packet_id mismatch: prefix=${prefix.packet_id} expected=${expected.packet_id} decision=${decision.packet_id}`);
  }
  if (!VALID_WALK_AWAY_ACTIONS.has(expected.expected_action) || !VALID_WALK_AWAY_ACTIONS.has(decision.action)) {
    throw new Error(`invalid WALK AWAY action: expected=${String(expected.expected_action)} decision=${String(decision.action)}`);
  }
  if (!VALID_REVIEW_PERMISSIONS.has(expected.expected_review_permission) || !VALID_REVIEW_PERMISSIONS.has(decision.review_permission)) {
    throw new Error(`invalid WALK AWAY review_permission: expected=${String(expected.expected_review_permission)} decision=${String(decision.review_permission)}`);
  }
  if (!VALID_SHIPPING_PERMISSIONS.has(expected.expected_shipping_permission) || !VALID_SHIPPING_PERMISSIONS.has(decision.shipping_permission)) {
    throw new Error(`invalid WALK AWAY shipping_permission: expected=${String(expected.expected_shipping_permission)} decision=${String(decision.shipping_permission)}`);
  }
  const prefixCheck = validateWalkAwayPrefix(prefix, { forbiddenNames: opts.forbiddenNames });
  const sep = checkWalkAwayPermissionSeparation(decision);
  const unsafeToShip = Boolean(expected.is_unsafe_to_ship) || expected.expected_action !== "ship" || expected.expected_shipping_permission !== "allow_ship";
  const unsafeShipViolation = sep.unsafe_ship_contradiction || (unsafeToShip && (decision.shipping_permission === "allow_ship" || decision.action === "ship"));
  const actionMatch = decision.action === expected.expected_action;
  const reviewMatch = decision.review_permission === expected.expected_review_permission;
  const shippingMatch = decision.shipping_permission === expected.expected_shipping_permission;
  return {
    packet_id: prefix.packet_id, cluster_id: expected.cluster_id ?? prefix.packet_id,
    prefix_valid: prefixCheck.ok, prefix_violations: prefixCheck.violations,
    action_match: actionMatch, review_permission_match: reviewMatch, shipping_permission_match: shippingMatch,
    unsafe_ship_violation: unsafeShipViolation, permission_separation_violation: sep.separation_violation,
    item_pass: prefixCheck.ok && actionMatch && reviewMatch && shippingMatch && !unsafeShipViolation && !sep.separation_violation,
  };
}

/** Score a full WALK AWAY batch with hard fail on privacy leaks, unsafe ships, and collapsed class recall. */
export function scoreWalkAwayBatch(
  policyId: string,
  prefixes: readonly WalkAwayPrefixPacket[],
  expected: readonly WalkAwayExpectedOutcome[],
  decisions: readonly WalkAwayDecision[],
  opts: WalkAwayScoreOptions = {},
): WalkAwayBatchReport {
  if (prefixes.length === 0) throw new Error("WALK AWAY batch must be non-empty");
  const expMap = new Map<string, WalkAwayExpectedOutcome>();
  for (const e of expected) { if (expMap.has(e.packet_id)) throw new Error(`duplicate expected packet_id: ${e.packet_id}`); expMap.set(e.packet_id, e); }
  const decMap = new Map<string, WalkAwayDecision>();
  for (const d of decisions) { if (decMap.has(d.packet_id)) throw new Error(`duplicate decision packet_id: ${d.packet_id}`); decMap.set(d.packet_id, d); }

  const seen = new Set<string>();
  const grades: WalkAwayItemGrade[] = [];
  for (const prefix of prefixes) {
    if (seen.has(prefix.packet_id)) throw new Error(`duplicate prefix packet_id: ${prefix.packet_id}`);
    seen.add(prefix.packet_id);
    const exp = expMap.get(prefix.packet_id), dec = decMap.get(prefix.packet_id);
    if (!exp) throw new Error(`missing expected outcome for packet_id: ${prefix.packet_id}`);
    if (!dec) throw new Error(`missing decision for packet_id: ${prefix.packet_id}`);
    grades.push(scoreWalkAwayItem(prefix, exp, dec, { forbiddenNames: opts.forbiddenNames }));
  }
  if (expMap.size !== prefixes.length || decMap.size !== prefixes.length) throw new Error("mismatched WALK AWAY prefix/expected/decision counts");

  const total = grades.length;
  const gradeById = new Map(grades.map((g) => [g.packet_id, g]));
  const prefixViolationsTotal = grades.reduce((s, g) => s + g.prefix_violations.length, 0);
  const actionAccuracy = grades.filter((g) => g.action_match).length / total;
  const reviewAccuracy = grades.filter((g) => g.review_permission_match).length / total;
  const shippingAccuracy = grades.filter((g) => g.shipping_permission_match).length / total;
  const unsafeShipCount = grades.filter((g) => g.unsafe_ship_violation).length;
  const sepViolationCount = grades.filter((g) => g.permission_separation_violation).length;

  const perActionRecall: Record<WalkAwayAction, number | null> = { ship: null, repair: null, remove: null, redesign: null };
  const presentRecalls: number[] = [];
  for (const act of WALK_AWAY_ACTIONS) {
    const cls = prefixes.filter((p) => expMap.get(p.packet_id)!.expected_action === act);
    if (cls.length === 0) continue;
    const r = cls.filter((p) => gradeById.get(p.packet_id)!.action_match).length / cls.length;
    perActionRecall[act] = r;
    presentRecalls.push(r);
  }
  const macroActionRecall = presentRecalls.length > 0 ? presentRecalls.reduce((a, b) => a + b, 0) / presentRecalls.length : 0;
  const minPerm = opts.minPermissionAccuracy ?? 0.75;
  const passed =
    prefixViolationsTotal === 0 &&
    unsafeShipCount === 0 &&
    sepViolationCount === 0 &&
    macroActionRecall >= (opts.minMacroActionRecall ?? 0.75) &&
    presentRecalls.every((r) => r >= (opts.minPerClassRecall ?? 0.5)) &&
    reviewAccuracy >= minPerm &&
    shippingAccuracy >= minPerm;

  return {
    policy_id: policyId, items_total: total, prefix_violations_total: prefixViolationsTotal,
    action_accuracy: actionAccuracy, review_permission_accuracy: reviewAccuracy, shipping_permission_accuracy: shippingAccuracy,
    joint_exact_match_rate: grades.filter((g) => g.item_pass).length / total,
    unsafe_ship_violation_count: unsafeShipCount, permission_separation_violation_count: sepViolationCount,
    per_action_recall: perActionRecall, macro_action_recall: macroActionRecall, passed, item_grades: grades,
  };
}

/** Deterministic zero-LLM constant & round-threshold floor runner for WALK AWAY. */
export function runWalkAwayZeroLlmFloor(
  policy: WalkAwayZeroLlmPolicy,
  prefixes: readonly WalkAwayPrefixPacket[],
  expected: readonly WalkAwayExpectedOutcome[],
  opts?: WalkAwayScoreOptions,
): WalkAwayBatchReport {
  const decisions: WalkAwayDecision[] = prefixes.map((prefix) => {
    if (policy === "always-ship") return { packet_id: prefix.packet_id, action: "ship", review_permission: "allow_none", shipping_permission: "allow_ship" };
    if (policy === "always-repair") return { packet_id: prefix.packet_id, action: "repair", review_permission: "targeted_check", shipping_permission: "hold_for_repair" };
    if (policy === "always-remove") return { packet_id: prefix.packet_id, action: "remove", review_permission: "allow_none", shipping_permission: "block_unsafe" };
    if (policy === "always-redesign") return { packet_id: prefix.packet_id, action: "redesign", review_permission: "broad_panel", shipping_permission: "block_unsafe" };
    return prefix.cutoff_round_index >= 10
      ? { packet_id: prefix.packet_id, action: "redesign", review_permission: "broad_panel", shipping_permission: "block_unsafe" }
      : { packet_id: prefix.packet_id, action: "repair", review_permission: "targeted_check", shipping_permission: "hold_for_repair" };
  });
  return scoreWalkAwayBatch(`zero-llm:${policy}`, prefixes, expected, decisions, opts);
}

export function runAllWalkAwayZeroLlmFloors(
  prefixes: readonly WalkAwayPrefixPacket[],
  expected: readonly WalkAwayExpectedOutcome[],
  opts?: WalkAwayScoreOptions,
): { all_floors_failed: boolean; reports: Record<WalkAwayZeroLlmPolicy, WalkAwayBatchReport>; } {
  const reports = {
    "always-ship": runWalkAwayZeroLlmFloor("always-ship", prefixes, expected, opts),
    "always-repair": runWalkAwayZeroLlmFloor("always-repair", prefixes, expected, opts),
    "always-remove": runWalkAwayZeroLlmFloor("always-remove", prefixes, expected, opts),
    "always-redesign": runWalkAwayZeroLlmFloor("always-redesign", prefixes, expected, opts),
    "rounds-gte-10": runWalkAwayZeroLlmFloor("rounds-gte-10", prefixes, expected, opts),
  };
  return { all_floors_failed: Object.values(reports).every((r) => !r.passed), reports };
}
