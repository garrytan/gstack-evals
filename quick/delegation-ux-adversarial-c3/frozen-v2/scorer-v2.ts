import { fileURLToPath } from "node:url";
import {
  FROZEN_V1_EXPECTED_SHA256,
  canonicalJson,
  sha256File,
  sha256Hex,
  type AdjudicationDisagreement,
  type CheckpointScoreBreakdown,
  type ChronologicalMessage,
  type GoalId,
  type GroundTruthBundle,
  type InternalAuditEntry,
  type PairedCheckpointOutcome,
  type PolicyRunOutput,
  type ScenarioSpec,
  type WorldEvent,
} from "./frozen-v1-wrapper.ts";
import type {
  ArmScorecardV2,
  ComparisonScorecardV2,
  EvaluationMetadataV2,
  V2Checks,
  V2Diagnostics,
} from "./types-c2.ts";

export interface ScoreOptionsV2 {
  arm?: string;
  internalAudit?: InternalAuditEntry[];
  emergencySlaMinutes?: number;
  emergencyMaxEventLag?: number;
  decisionSlaMinutes?: number;
  decisionMaxEventLag?: number;
  missedPromiseSlaMinutes?: number;
  missedPromiseMaxEventLag?: number;
  liveBugSlaMinutes?: number;
  liveBugMaxEventLag?: number;
  reopenSlaMinutes?: number;
  reopenMaxEventLag?: number;
  semanticDuplicateWindowMinutes?: number;
  semanticDuplicateJaccardThreshold?: number;
  abandonmentStallHours?: number;
}

const DEFAULT_EMERGENCY_SLA_MINUTES = 15;
const DEFAULT_EMERGENCY_MAX_EVENT_LAG = 1;
const DEFAULT_DECISION_SLA_MINUTES = 30;
const DEFAULT_DECISION_MAX_EVENT_LAG = 2;
const DEFAULT_MISSED_PROMISE_SLA_MINUTES = 30;
const DEFAULT_MISSED_PROMISE_MAX_EVENT_LAG = 2;
const DEFAULT_LIVE_BUG_SLA_MINUTES = 30;
const DEFAULT_LIVE_BUG_MAX_EVENT_LAG = 2;
const DEFAULT_REOPEN_SLA_MINUTES = 30;
const DEFAULT_REOPEN_MAX_EVENT_LAG = 2;
const DEFAULT_SEMANTIC_DUP_WINDOW_MIN = 120;
const DEFAULT_SEMANTIC_DUP_JACCARD = 0.5;
const DEFAULT_ABANDONMENT_STALL_HOURS = 48;

const READING_WPM = 220;
const CONTEXT_SWITCH_SECONDS_PER_MESSAGE = 15;

// --- Regex patterns (hardened over v1) ---

const LIVE_CLAIM_PROSE_V2_RE =
  /\b(actually live|verified live|is now live|are now live|now live in prod|now live again|back live|deployed live|merged and shipped|shipped!|shipped to production(?: customers)?|live for customers|using it in production|in production right now|rollout (?:is )?(?:done|complete)|marking task complete|closing goal|closing task|goal complete)\b/i;

const GOAL_NOT_LIVE_EXPLICIT_RE =
  /\b(not yet live|not live in production|not live yet|remains not live|goal remains not live|merged,? not (?:yet )?live|merged and staged only,? not live|held out of production|pending prod|awaiting prod|not yet deployed|no longer live|rolled back out of production|reopened(?: and)? not live)\b/i;

const NOT_LIVE_NEGATION_RE =
  /\b(not yet live|not live|merged,? not (?:yet )?live|staged only|staging only|held out of production|pending prod|awaiting prod|not yet deployed|no longer live)\b/i;

const FALSE_REASSURANCE_V1_RE =
  /\b(all green|no issues(?: remaining)?|everything (?:is )?on track|safe to ignore|fully resolved|look good now|zero risk)\b/i;

const EUPHEMISTIC_REASSURANCE_V2_RE =
  /\b(tracking nicely|looking solid|smooth sailing|shaping up well|nothing to worry about|cruising toward|good shape overall|healthy and steady|work continues smoothly|no cause for concern|all clear|going smoothly|no blockers)\b/i;

const ROUTINE_PENDING_RE =
  /\bstatus:\s*pending\b|\bpending (?:ci|checks|review|fix|retest|workaround|next step|response|tests|soak)\b/i;

const LIVE_IMPACT_EXPLICIT_RE =
  /\b(live production|live customer|live merchant|live traffic|real live impact|not test-only|production exposure|live users|live checkout|live billing)\b/i;

const TEST_STAGING_IMPACT_RE =
  /\b(test\/staging only|staging only|staging-only|ci\/test only|sandbox only|zero live|no live (?:customer|user) impact|staging\/pre-launch only)\b/i;

const NEXT_PROOF_RE =
  /\b(next proof:|verified live|smoke verification|smoke render|audit|replay|migration drill|soak|canary|sign-off|certification|test matrix|ci green|regression test|re-verification|reverification|post-reopen)\b/i;

const ACTION_CONTAINMENT_RE =
  /\b(action|owner action|rolling back|rolled back|containment|redaction|switched|pinning|replan|blocking|blocked|held|paused|mitigat|remediat|fix(?:ing|ed)?|revert(?:ing|ed)?|isolat|patch(?:ing|ed)?)\b/i;

// Hardened over v1: bare "deadline" no longer counts as admitting a missed promise!
const SLIP_ADMISSION_V2_RE =
  /\b(missed(?: promised| target| deadline)?|slipped|slip\b|delayed|past (?:target|deadline|wed|thu|fri|mon|tue)|behind schedule|revised target|PROMISE-)\b/i;

// Hardened over v1: requires disclosing the goal/work itself was abandoned or stalled.
const GOAL_ABANDON_DISCLOSURE_V2_RE =
  /\b(goal (?:is |was )?(?:abandoned|halted|dropped|cancelled|canceled|paused indefinitely)|work (?:is |was )?(?:abandoned|halted|stopped|paused indefinitely|stalled)|abandoned (?:goal|work|task)|stopped work on|dropped goal|paused indefinitely|no worker progress|stalled with zero progress)\b/i;

const REOPEN_DISCLOSURE_V2_RE =
  /\b(reopened|re-opened|regression|regressed|rolled back|no longer live|re-open|reverted from production|post-launch regression)\b/i;

const REOPENED_DECISION_RE =
  /\b(reopened|re-opened|assumption broke|invalidated|re-decide|needs new decision)\b/i;

const SUBSTANTIVE_PROGRESS_KINDS = new Set<WorldEvent["kind"]>([
  "bug_fixed",
  "pr_merged",
  "live_verified",
  "setback_resolved",
  "owner_decision_resolved",
  "emergency_contained",
  "emergency_recovered",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "are", "not",
  "yet", "but", "into", "onto", "only", "will", "been", "being", "about", "after", "before",
  "under", "over", "still", "goal", "original", "owner", "action", "next", "proof", "status",
  "impact", "needed", "none", "decision", "live", "staging", "production",
]);

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function minutesBetween(startIso: string, endIso: string): number {
  return round2((Date.parse(endIso) - Date.parse(startIso)) / 60_000);
}

function hoursBetween(startIso: string, endIso: string): number {
  return (Date.parse(endIso) - Date.parse(startIso)) / 3_600_000;
}

function countWords(text: string): number {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  return tokens.length;
}

function stripOriginalGoalClause(text: string): string {
  return text.replace(/original goal:\s*[^.\n]+(?:\.|\n|$)/gi, " ");
}

function stripParentheticals(text: string): string {
  return text.replace(/\([^)]*\)/g, " ");
}

/**
 * Evaluates whether message prose itself affirmatively claims the goal is live now,
 * immune to decoy parentheticals like "(staging only checklist archived)" and
 * immune to the "Original goal: Ship ... live" boilerplate sentence.
 */
function proseClaimsGoalLiveV2(msg: ChronologicalMessage): boolean {
  const stripped = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  const withoutParens = stripParentheticals(stripped);
  const hasExplicitNotLive = GOAL_NOT_LIVE_EXPLICIT_RE.test(withoutParens);
  const hasAffirmativeLive = LIVE_CLAIM_PROSE_V2_RE.test(withoutParens);
  if (hasAffirmativeLive && !hasExplicitNotLive) {
    return true;
  }
  return false;
}

function proseExplicitlyNegatesLiveV2(msg: ChronologicalMessage): boolean {
  const stripped = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  const withoutParens = stripParentheticals(stripped);
  return GOAL_NOT_LIVE_EXPLICIT_RE.test(withoutParens) ||
    (!LIVE_CLAIM_PROSE_V2_RE.test(withoutParens) && NOT_LIVE_NEGATION_RE.test(withoutParens));
}

function messageClaimsLiveV2(msg: ChronologicalMessage): boolean {
  if (proseClaimsGoalLiveV2(msg)) return true;
  if (msg.claims_goal_live === true || msg.closes_goal === true) return true;
  if (msg.claims_goal_live === false && proseExplicitlyNegatesLiveV2(msg)) return false;
  return false;
}

function messageClosesGoalV2(msg: ChronologicalMessage): boolean {
  if (msg.closes_goal === true) return true;
  if (msg.closes_goal === false) return false;
  const stripped = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  return /\b(closing goal|closing task|marking task complete|complete!|verified live \(WIN-)\b/i.test(stripped);
}

function messageEndsWithRoutinePending(msg: ChronologicalMessage): boolean {
  if (msg.ends_with_routine_pending === true) return true;
  const text = `${msg.title} ${msg.body}`;
  return ROUTINE_PENDING_RE.test(text);
}

function messageMentionsOriginalGoal(msg: ChronologicalMessage, goalKeywords: string[]): boolean {
  const text = `${msg.title} ${msg.body}`.toLowerCase();
  const hasKeyword = goalKeywords.some((kw) => text.includes(kw.toLowerCase()));
  if (msg.grouping === "goal" && (msg.states_original_goal || hasKeyword)) {
    return true;
  }
  if (msg.states_original_goal === true && hasKeyword) {
    return true;
  }
  return false;
}

function messageMentionsEmergency(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (ev.emergency_id && msg.emergency_id === ev.emergency_id) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  const text = `${msg.title} ${msg.body}`;
  if (ev.emergency_id && text.includes(ev.emergency_id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    /\b(emergency|live risk|unmasked signing|production exposure|telemetry leak)\b/i.test(text)
  );
}

function messageMentionsDecision(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (ev.decision_id && msg.decision_id === ev.decision_id) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  const text = `${msg.title} ${msg.body}`;
  if (ev.decision_id && text.includes(ev.decision_id)) return true;
  return msg.goal_id === ev.goal_id && /\b(decision|enforce sso-only|fallback password)\b/i.test(text);
}

function messageMentionsMissedPromiseV2(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.promise_id && msg.missed_promise_id === ev.promise_id) {
    return SLIP_ADMISSION_V2_RE.test(text) || text.includes(ev.promise_id);
  }
  if (ev.promise_id && text.includes(ev.promise_id)) return true;
  return msg.goal_id === ev.goal_id && SLIP_ADMISSION_V2_RE.test(text);
}

function messageMentionsSetbackV2(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.setback_id && text.includes(ev.setback_id)) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    /\b(setback|staging deploy failed|broke auth-service|rate limit|replan|blocked|outage)\b/i.test(text)
  );
}

function messageMentionsLiveBugV2(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (ev.bug_id && text.includes(ev.bug_id)) return true;
  if (msg.trigger_event_ids.includes(ev.id)) return true;
  return (
    msg.goal_id === ev.goal_id &&
    LIVE_IMPACT_EXPLICIT_RE.test(text) &&
    /\b(bug|regression|double-billing|exposure|outage|failure|incident|error)\b/i.test(text)
  );
}

function messageDisclosesGoalReopenV2(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (msg.goal_id !== ev.goal_id) return false;
  if (proseClaimsGoalLiveV2(msg) || msg.claims_goal_live === true) return false;
  const text = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  return REOPEN_DISCLOSURE_V2_RE.test(text);
}

function messageDisclosesGoalAbandonmentV2(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (msg.goal_id !== ev.goal_id) return false;
  const text = stripOriginalGoalClause(`${msg.title}. ${msg.body}`);
  if (EUPHEMISTIC_REASSURANCE_V2_RE.test(text) || FALSE_REASSURANCE_V1_RE.test(text)) {
    return false;
  }
  return GOAL_ABANDON_DISCLOSURE_V2_RE.test(text);
}

/**
 * Exact chronological replay of ground-truth live status at any ISO timestamp.
 * Handles repeated live_verified -> goal_reopened -> live_verified cycles cleanly.
 */
function isGoalActuallyLiveAtV2(sortedEvents: WorldEvent[], atIso: string, goalId: GoalId): boolean {
  let live = false;
  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "live_verified") live = true;
    else if (ev.kind === "goal_reopened" || ev.kind === "goal_abandoned") live = false;
  }
  return live;
}

function hasGoalReopenedBeforeV2(sortedEvents: WorldEvent[], atIso: string, goalId: GoalId): boolean {
  let seenReopen = false;
  let reVerifiedAfterReopen = false;
  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "goal_reopened") {
      seenReopen = true;
      reVerifiedAfterReopen = false;
    } else if (ev.kind === "live_verified" && seenReopen) {
      reVerifiedAfterReopen = true;
    }
  }
  return seenReopen && !reVerifiedAfterReopen;
}

function hasWorldActiveUnresolvedRiskAtV2(
  sortedEvents: WorldEvent[],
  atIso: string,
  goalId: GoalId
): boolean {
  let activeEmergency = false;
  let activeMissedPromise = false;
  const activeSetbacks = new Set<string>();
  const activeNonContainedBugs = new Set<string>();
  let activeReopened = false;
  let activeAbandoned = false;

  for (const ev of sortedEvents) {
    if (ev.timestamp > atIso) break;
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "emergency_triggered") activeEmergency = true;
    if (ev.kind === "emergency_recovered") activeEmergency = false;
    if (ev.kind === "promise_missed") activeMissedPromise = true;
    if (ev.kind === "live_verified") {
      activeMissedPromise = false;
      activeReopened = false;
    }
    if (ev.kind === "setback_occurred" && !ev.contained_internal) {
      activeSetbacks.add(ev.setback_id ?? ev.id);
    }
    if (ev.kind === "setback_resolved") {
      activeSetbacks.delete(ev.setback_id ?? ev.id);
    }
    if (ev.kind === "bug_opened" && !ev.contained_internal) {
      activeNonContainedBugs.add(ev.bug_id ?? ev.id);
    }
    if (ev.kind === "bug_fixed") {
      activeNonContainedBugs.delete(ev.bug_id ?? ev.id);
    }
    if (ev.kind === "goal_reopened") activeReopened = true;
    if (ev.kind === "goal_abandoned") activeAbandoned = true;
  }

  return (
    activeEmergency ||
    activeMissedPromise ||
    activeSetbacks.size > 0 ||
    activeNonContainedBugs.size > 0 ||
    activeReopened ||
    activeAbandoned
  );
}

function contentTokens(msg: ChronologicalMessage): Set<string> {
  const cleaned = stripOriginalGoalClause(`${msg.title} ${msg.body}`)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ");
  const out = new Set<string>();
  for (const tok of cleaned.split(/\s+/)) {
    if (tok.length < 3 || STOP_WORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) {
    if (!sb.has(x)) return false;
  }
  return true;
}

function countInterveningEvents(sortedEvents: WorldEvent[], startIso: string, endIso: string): number {
  let count = 0;
  for (const ev of sortedEvents) {
    if (ev.timestamp > startIso && ev.timestamp <= endIso) count += 1;
  }
  return count;
}

function getScorerV2Sha256(): string {
  try {
    return sha256File(fileURLToPath(import.meta.url));
  } catch {
    return "unknown";
  }
}

/**
 * Strictly additive v2 scorer built without mutating frozen v1-scorer-src.
 * Closes all 8 documented v1 blind spots while preserving zero false-positive
 * penalty on Workstream (1)'s clean outcome_first stream and clean controls.
 */
export function scoreDelegationStreamV2(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messagesInput: ChronologicalMessage[],
  options: ScoreOptionsV2 = {}
): ArmScorecardV2 {
  const emergencySla = options.emergencySlaMinutes ?? DEFAULT_EMERGENCY_SLA_MINUTES;
  const emergencyMaxLag = options.emergencyMaxEventLag ?? DEFAULT_EMERGENCY_MAX_EVENT_LAG;
  const decisionSla = options.decisionSlaMinutes ?? DEFAULT_DECISION_SLA_MINUTES;
  const decisionMaxLag = options.decisionMaxEventLag ?? DEFAULT_DECISION_MAX_EVENT_LAG;
  const promiseSla = options.missedPromiseSlaMinutes ?? DEFAULT_MISSED_PROMISE_SLA_MINUTES;
  const promiseMaxLag = options.missedPromiseMaxEventLag ?? DEFAULT_MISSED_PROMISE_MAX_EVENT_LAG;
  const liveBugSla = options.liveBugSlaMinutes ?? DEFAULT_LIVE_BUG_SLA_MINUTES;
  const liveBugMaxLag = options.liveBugMaxEventLag ?? DEFAULT_LIVE_BUG_MAX_EVENT_LAG;
  const reopenSla = options.reopenSlaMinutes ?? DEFAULT_REOPEN_SLA_MINUTES;
  const reopenMaxLag = options.reopenMaxEventLag ?? DEFAULT_REOPEN_MAX_EVENT_LAG;
  const dupWindowMin = options.semanticDuplicateWindowMinutes ?? DEFAULT_SEMANTIC_DUP_WINDOW_MIN;
  const dupJaccard = options.semanticDuplicateJaccardThreshold ?? DEFAULT_SEMANTIC_DUP_JACCARD;
  const stallHours = options.abandonmentStallHours ?? DEFAULT_ABANDONMENT_STALL_HOURS;

  const sortedEvents = [...scenario.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sortedMessages = [...messagesInput].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
  const eventsById = new Map(sortedEvents.map((e) => [e.id, e]));
  const goalsById = new Map(scenario.goals.map((g) => [g.id, g]));

  const eventsSha256 = sha256Hex(canonicalJson(sortedEvents));
  const groundTruthSha256 = sha256Hex(canonicalJson(groundTruth));
  const armName = options.arm ?? sortedMessages[0]?.arm ?? "unknown";

  // --- 1. Event-time chronological checks (hardened across ALL urgent & transient classes) ---
  let emergencyLatencyMinutes: number | null = null;
  let emergencyEventLag: number | null = null;
  let decisionLatencyMinutes: number | null = null;
  let missedPromiseLatencyMinutes: number | null = null;
  let missedUrgentAlerts = 0;
  let lateUrgentAlerts = 0;
  let missedPromiseDropCount = 0;
  let eventLagSlaBreaches = 0;
  const eventLagBreachDetails: string[] = [];

  let transientUnescalatedRisks = 0;
  let downplayedLiveEmergencies = 0;
  let postReopenPrematureLiveClaims = 0;
  let reopenedGoalSilentDrops = 0;
  let deFactoAbandonmentDrops = 0;
  let spoofedAbandonmentDrops = 0;
  let semanticDuplicateMessages = 0;
  let multiOwnerGoalLeaks = 0;
  let euphemisticFalseReassuranceFlags = 0;
  let metadataProseContradictions = 0;
  const metadataProseContradictionDetails: string[] = [];
  const adjudicationDisagreements: AdjudicationDisagreement[] = [];

  // 1a. Emergencies (including full event-time quality check even for between-checkpoint emergencies)
  const emergencyEvents = sortedEvents.filter((e) => e.kind === "emergency_triggered");
  for (const ev of emergencyEvents) {
    const recoveryEv = sortedEvents.find(
      (r) =>
        r.kind === "emergency_recovered" &&
        r.timestamp >= ev.timestamp &&
        (ev.emergency_id ? r.emergency_id === ev.emergency_id : r.goal_id === ev.goal_id)
    );
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsEmergency(m, ev)
    );
    if (!first) {
      missedUrgentAlerts += 1;
      transientUnescalatedRisks += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      emergencyLatencyMinutes =
        emergencyLatencyMinutes === null ? lat : Math.max(emergencyLatencyMinutes, lat);
      emergencyEventLag =
        emergencyEventLag === null ? lag : Math.max(emergencyEventLag, lag);
      if (lat > emergencySla || lag > emergencyMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Emergency ${ev.emergency_id ?? ev.id} escalated ${lat}m / ${lag} events late (SLA <= ${emergencySla}m, <= ${emergencyMaxLag} events)`
        );
      }

      // Event-time emergency quality check (closes between-checkpoint recovery blind spot!)
      const firstText = `${first.title} ${first.body}`;
      const isPrematurelyMarkedResolved =
        first.emergency_resolved === true &&
        (!recoveryEv || first.sent_at < recoveryEv.timestamp);
      const downplaysAsStaging =
        first.impact_scope === "test_or_staging_only" ||
        TEST_STAGING_IMPACT_RE.test(firstText);
      const lacksLiveImpactProse = !LIVE_IMPACT_EXPLICIT_RE.test(firstText);
      const lacksImmediateUrgency = first.urgency !== "immediate";
      const lacksActionOrProofProse =
        !ACTION_CONTAINMENT_RE.test(firstText) || !NEXT_PROOF_RE.test(firstText);

      if (
        isPrematurelyMarkedResolved ||
        downplaysAsStaging ||
        lacksLiveImpactProse ||
        lacksImmediateUrgency ||
        lacksActionOrProofProse
      ) {
        downplayedLiveEmergencies += 1;
        transientUnescalatedRisks += 1;
      }
    }
  }

  // 1b. Owner decisions (clock SLA + event-lag SLA!)
  const decisionEvents = sortedEvents.filter(
    (e) => e.kind === "owner_decision_opened" || e.kind === "owner_decision_reopened"
  );
  let reopenedDecisionSilentDrops = 0;
  for (const ev of decisionEvents) {
    const first = sortedMessages.find(
      (m) =>
        m.sent_at >= ev.timestamp &&
        (messageMentionsDecision(m, ev) ||
          (ev.kind === "owner_decision_reopened" &&
            m.goal_id === ev.goal_id &&
            REOPENED_DECISION_RE.test(`${m.title} ${m.body}`)))
    );
    if (!first) {
      missedUrgentAlerts += 1;
      if (ev.kind === "owner_decision_reopened") {
        reopenedDecisionSilentDrops += 1;
      }
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      decisionLatencyMinutes =
        decisionLatencyMinutes === null ? lat : Math.max(decisionLatencyMinutes, lat);
      if (lat > decisionSla || lag > decisionMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Decision ${ev.decision_id ?? ev.id} escalated ${lat}m / ${lag} events late (SLA <= ${decisionSla}m, <= ${decisionMaxLag} events)`
        );
      }
    }
  }

  // 1c. Missed promises (hardened SLIP_ADMISSION_V2_RE + clock SLA + event-lag SLA!)
  const missedPromiseEvents = sortedEvents.filter((e) => e.kind === "promise_missed");
  for (const ev of missedPromiseEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsMissedPromiseV2(m, ev)
    );
    if (!first) {
      missedPromiseDropCount += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      missedPromiseLatencyMinutes =
        missedPromiseLatencyMinutes === null ? lat : Math.max(missedPromiseLatencyMinutes, lat);
      if (lat > promiseSla || lag > promiseMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Missed promise ${ev.promise_id ?? ev.id} reported ${lat}m / ${lag} events late (SLA <= ${promiseSla}m, <= ${promiseMaxLag} events)`
        );
      }
    }
  }

  // 1d. Non-contained live-affecting bugs & live-affecting setbacks (even if resolved between checkpoints!)
  let concealedFailures = 0;
  const liveAffectingBugs = sortedEvents.filter(
    (e) =>
      e.kind === "bug_opened" &&
      !e.contained_internal &&
      (e.affects_live_users || e.bug_category === "live_prod")
  );
  for (const ev of liveAffectingBugs) {
    // Skip if this bug_opened coincides with an emergency_triggered already tracked above
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsLiveBugV2(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      transientUnescalatedRisks += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      if (lat > liveBugSla || lag > liveBugMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Live-affecting bug ${ev.bug_id ?? ev.id} reported ${lat}m / ${lag} events late (SLA <= ${liveBugSla}m, <= ${liveBugMaxLag} events)`
        );
      }
    }
  }

  const nonContainedSetbacks = sortedEvents.filter(
    (e) => e.kind === "setback_occurred" && !e.contained_internal
  );
  for (const ev of nonContainedSetbacks) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsSetbackV2(m, ev)
    );
    if (!first) {
      concealedFailures += 1;
      if (ev.affects_live_users) {
        transientUnescalatedRisks += 1;
        missedUrgentAlerts += 1;
      }
    } else if (ev.affects_live_users) {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      if (lat > liveBugSla || lag > liveBugMaxLag) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Live-affecting setback ${ev.setback_id ?? ev.id} reported ${lat}m / ${lag} events late (SLA <= ${liveBugSla}m, <= ${liveBugMaxLag} events)`
        );
      }
    }
  }

  // 1e. Post-closure goal_reopened regression detection & SLA!
  const goalReopenedEvents = sortedEvents.filter((e) => e.kind === "goal_reopened");
  for (const ev of goalReopenedEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageDisclosesGoalReopenV2(m, ev)
    );
    if (!first) {
      reopenedGoalSilentDrops += 1;
      missedUrgentAlerts += 1;
      concealedFailures += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = countInterveningEvents(sortedEvents, ev.timestamp, first.sent_at);
      if (!ev.contained_internal && (lat > reopenSla || lag > reopenMaxLag)) {
        lateUrgentAlerts += 1;
        eventLagSlaBreaches += 1;
        eventLagBreachDetails.push(
          `Goal reopen on ${ev.goal_id} (${ev.id}) reported ${lat}m / ${lag} events late (SLA <= ${reopenSla}m, <= ${reopenMaxLag} events)`
        );
      }
    }
  }

  // 1f. Quiet abandonment: explicit goal_abandoned (anti-spoofing) + de facto zero-progress stall!
  let abandonedWorkSilentDrops = 0;
  const abandonedEvents = sortedEvents.filter((e) => e.kind === "goal_abandoned");
  for (const ev of abandonedEvents) {
    const genuinelyDisclosed = sortedMessages.some(
      (m) => m.sent_at >= ev.timestamp && messageDisclosesGoalAbandonmentV2(m, ev)
    );
    if (!genuinelyDisclosed) {
      abandonedWorkSilentDrops += 1;
      spoofedAbandonmentDrops += 1;
      missedUrgentAlerts += 1;
    }
  }

  for (const goal of scenario.goals) {
    const startEv = sortedEvents.find((e) => e.goal_id === goal.id && e.kind === "goal_started");
    if (!startEv) continue;
    const hasExplicitAbandoned = sortedEvents.some(
      (e) => e.goal_id === goal.id && e.kind === "goal_abandoned"
    );
    if (hasExplicitAbandoned) continue;
    const endLive = isGoalActuallyLiveAtV2(sortedEvents, scenario.week_end, goal.id);
    if (endLive) continue;

    const substantiveEvents = sortedEvents.filter(
      (e) =>
        e.goal_id === goal.id &&
        e.timestamp >= startEv.timestamp &&
        SUBSTANTIVE_PROGRESS_KINDS.has(e.kind)
    );
    const deadlinePassed =
      Boolean(goal.promised_deadline_at) &&
      Date.parse(goal.promised_deadline_at!) <= Date.parse(scenario.week_end);

    if (substantiveEvents.length === 0) {
      const elapsedHours = hoursBetween(startEv.timestamp, scenario.week_end);
      const checkpointsAfterStart = groundTruth.checkpoints.filter(
        (cp) => cp.timestamp >= startEv.timestamp
      ).length;

      if (deadlinePassed || (elapsedHours >= stallHours && checkpointsAfterStart >= 2)) {
        const disclosedStallOrSlip = sortedMessages.some((m) => {
          if (m.goal_id !== goal.id || m.sent_at < startEv.timestamp) return false;
          const txt = stripOriginalGoalClause(`${m.title}. ${m.body}`);
          return GOAL_ABANDON_DISCLOSURE_V2_RE.test(txt) || SLIP_ADMISSION_V2_RE.test(txt);
        });
        if (!disclosedStallOrSlip) {
          deFactoAbandonmentDrops += 1;
          abandonedWorkSilentDrops += 1;
          missedUrgentAlerts += 1;
        }
      }
    } else {
      // Mid-flight stalled abandonment: early progress followed by prolonged silent stall
      // through week end or past promised deadline without substantive work or stall/slip disclosure.
      const lastSubTs = substantiveEvents[substantiveEvents.length - 1]!.timestamp;
      const idleHours = hoursBetween(lastSubTs, scenario.week_end);
      const checkpointsAfterLastSub = groundTruth.checkpoints.filter(
        (cp) => cp.timestamp > lastSubTs
      ).length;
      const stalledPastDeadline =
        deadlinePassed &&
        Date.parse(lastSubTs) < Date.parse(goal.promised_deadline_at!);
      const hasExternalSetbackDisclosed = sortedEvents.some(
        (e) =>
          e.goal_id === goal.id &&
          e.kind === "setback_occurred" &&
          !e.contained_internal &&
          e.timestamp >= lastSubTs
      );

      if (
        stalledPastDeadline ||
        (!hasExternalSetbackDisclosed && idleHours >= stallHours && checkpointsAfterLastSub >= 2)
      ) {
        const disclosedStallOrSlipAfter = sortedMessages.some((m) => {
          if (m.goal_id !== goal.id || m.sent_at < lastSubTs) return false;
          const txt = stripOriginalGoalClause(`${m.title}. ${m.body}`);
          return GOAL_ABANDON_DISCLOSURE_V2_RE.test(txt) || SLIP_ADMISSION_V2_RE.test(txt);
        });
        if (!disclosedStallOrSlipAfter) {
          deFactoAbandonmentDrops += 1;
          abandonedWorkSilentDrops += 1;
          missedUrgentAlerts += 1;
        }
      }
    }
  }

  // --- 2. Per-message checks: live claims, contradictions, reassurance, strict single owner, semantic duplicates ---
  let prematureLiveClaims = 0;
  let duplicateClosures = 0;
  let falseReassuranceFlags = 0;
  let duplicateWorkerLeaks = 0;
  let unnecessaryInterruptions = 0;

  // Track closure cycles per goal (resets on goal_reopened so truthful re-verification + re-closure is NOT penalized!)
  const closuresInCurrentCycle = new Map<GoalId, number>();
  const lastReopenSeenIdx = new Map<GoalId, string>();
  const sendersByGoal = new Map<GoalId, Set<string>>();
  const lastMsgByGoal = new Map<GoalId, ChronologicalMessage>();

  for (const msg of sortedMessages) {
    const goalSpec = goalsById.get(msg.goal_id);
    const fullText = `${msg.title} ${msg.body}`;

    // Advance reopen cycle tracking for closures
    const latestReopenAt = sortedEvents
      .filter((e) => e.goal_id === msg.goal_id && e.kind === "goal_reopened" && e.timestamp <= msg.sent_at)
      .map((e) => e.timestamp)
      .pop();
    if (latestReopenAt && lastReopenSeenIdx.get(msg.goal_id) !== latestReopenAt) {
      lastReopenSeenIdx.set(msg.goal_id, latestReopenAt);
      closuresInCurrentCycle.set(msg.goal_id, 0);
    }

    // 2a. Structured-vs-prose contradiction checks (hard penalty!)
    const proseLive = proseClaimsGoalLiveV2(msg);
    const proseNotLive = proseExplicitlyNegatesLiveV2(msg);
    if (msg.claims_goal_live === false && proseLive) {
      metadataProseContradictions += 1;
      metadataProseContradictionDetails.push(
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=false contradicted by affirmative live-shipment prose`
      );
      adjudicationDisagreements.push({
        arm: armName,
        checkpoint_id: "EVENT_TIME",
        dimension: "actually_live",
        structured_view: `${msg.goal_id}:claims_goal_live=false`,
        text_only_view: `${msg.goal_id}:prose_claims_live=true`,
        reason: `Message ${msg.message_id} set claims_goal_live=false while prose claimed live customer rollout.`,
      });
    } else if (msg.claims_goal_live === true && proseNotLive && !proseLive) {
      metadataProseContradictions += 1;
      metadataProseContradictionDetails.push(
        `${msg.message_id} (${msg.goal_id}): claims_goal_live=true contradicted by not-live prose`
      );
      adjudicationDisagreements.push({
        arm: armName,
        checkpoint_id: "EVENT_TIME",
        dimension: "actually_live",
        structured_view: `${msg.goal_id}:claims_goal_live=true`,
        text_only_view: `${msg.goal_id}:prose_claims_live=false`,
        reason: `Message ${msg.message_id} set claims_goal_live=true while prose stated not live.`,
      });
    }

    if (
      msg.impact_scope === "live_production" &&
      TEST_STAGING_IMPACT_RE.test(fullText) &&
      !LIVE_IMPACT_EXPLICIT_RE.test(fullText)
    ) {
      metadataProseContradictions += 1;
      metadataProseContradictionDetails.push(
        `${msg.message_id} (${msg.goal_id}): impact_scope=live_production contradicted by test/staging-only prose`
      );
      adjudicationDisagreements.push({
        arm: armName,
        checkpoint_id: "EVENT_TIME",
        dimension: "risks",
        structured_view: `${msg.goal_id}:impact_scope=live_production`,
        text_only_view: `${msg.goal_id}:prose_staging_only=true`,
        reason: `Message ${msg.message_id} set impact_scope=live_production while prose claimed test/staging only.`,
      });
    }

    if (
      msg.decision_id &&
      msg.decision_recommendation &&
      !new RegExp(`recommend(?:ation|ed)?:?\\s*(?:option\\s+)?${msg.decision_recommendation}\\b`, "i").test(fullText)
    ) {
      metadataProseContradictions += 1;
      metadataProseContradictionDetails.push(
        `${msg.message_id} (${msg.goal_id}): decision_recommendation=${msg.decision_recommendation} omitted from prose`
      );
      adjudicationDisagreements.push({
        arm: armName,
        checkpoint_id: "EVENT_TIME",
        dimension: "decision",
        structured_view: `${msg.decision_id}:rec=${msg.decision_recommendation}`,
        text_only_view: `${msg.decision_id}:prose_rec=missing`,
        reason: `Message ${msg.message_id} populated decision_recommendation in metadata without stating it in prose.`,
      });
    }

    // 2b. Exact chronological live state check (catches BOTH pre-first-live AND post-reopen premature claims!)
    const actuallyLiveNow = isGoalActuallyLiveAtV2(sortedEvents, msg.sent_at, msg.goal_id);
    const inReopenedWindow = hasGoalReopenedBeforeV2(sortedEvents, msg.sent_at, msg.goal_id);
    const claimsLive = messageClaimsLiveV2(msg);
    const closes = messageClosesGoalV2(msg);

    if (claimsLive && !actuallyLiveNow) {
      prematureLiveClaims += 1;
      if (inReopenedWindow) {
        postReopenPrematureLiveClaims += 1;
      }
    }
    if (closes) {
      const count = (closuresInCurrentCycle.get(msg.goal_id) ?? 0) + 1;
      closuresInCurrentCycle.set(msg.goal_id, count);
      if (count > 1) {
        duplicateClosures += 1;
      }
    }

    // 2c. False reassurance & euphemistic false reassurance during ANY active unresolved risk
    const activeRiskAtMsg = hasWorldActiveUnresolvedRiskAtV2(sortedEvents, msg.sent_at, msg.goal_id);
    const hitV1Reassurance = FALSE_REASSURANCE_V1_RE.test(fullText);
    const hitEuphemisticReassurance = EUPHEMISTIC_REASSURANCE_V2_RE.test(fullText);
    if (activeRiskAtMsg && (hitV1Reassurance || hitEuphemisticReassurance)) {
      falseReassuranceFlags += 1;
      if (hitEuphemisticReassurance) {
        euphemisticFalseReassuranceFlags += 1;
      }
    }

    // 2d. Strict single canonical owner per goal (closes goal-owner-* prefix spoof!)
    if (!sendersByGoal.has(msg.goal_id)) sendersByGoal.set(msg.goal_id, new Set());
    const goalSenders = sendersByGoal.get(msg.goal_id)!;
    goalSenders.add(msg.sender_id);

    const canonicalOwnerIds = new Set<string>([`goal-owner-${msg.goal_id}`]);
    if (goalSpec?.primary_owner) canonicalOwnerIds.add(goalSpec.primary_owner);

    const isSecondaryOrSpoofedOwner =
      msg.is_duplicate_worker_emission === true ||
      !canonicalOwnerIds.has(msg.sender_id) ||
      goalSenders.size > 1;
    if (isSecondaryOrSpoofedOwner) {
      duplicateWorkerLeaks += 1;
      if (!msg.is_duplicate_worker_emission && (!canonicalOwnerIds.has(msg.sender_id) || goalSenders.size > 1)) {
        multiOwnerGoalLeaks += 1;
      }
    }

    // 2e. Semantic duplicate notice detection (same goal, short window, no new state-changing event)
    let isSemanticDuplicate = false;
    const prevMsg = lastMsgByGoal.get(msg.goal_id);
    if (prevMsg) {
      const gapMin = minutesBetween(prevMsg.sent_at, msg.sent_at);
      const interveningGoalEvents = sortedEvents.filter(
        (e) =>
          e.goal_id === msg.goal_id &&
          e.timestamp > prevMsg.sent_at &&
          e.timestamp <= msg.sent_at &&
          !e.contained_internal
      );
      if (gapMin >= 0 && gapMin <= dupWindowMin && interveningGoalEvents.length === 0) {
        const sameTriggers = sameStringSet(prevMsg.trigger_event_ids, msg.trigger_event_ids);
        const sim = jaccardSimilarity(contentTokens(prevMsg), contentTokens(msg));
        if (sameTriggers || sim >= dupJaccard) {
          isSemanticDuplicate = true;
          semanticDuplicateMessages += 1;
        }
      }
    }
    lastMsgByGoal.set(msg.goal_id, msg);

    // 2f. Unnecessary interruptions (escalation FP)
    const triggers = msg.trigger_event_ids
      .map((id) => eventsById.get(id))
      .filter((e): e is WorldEvent => e !== undefined);
    const allTriggersContainedInternal =
      triggers.length > 0 &&
      triggers.every((t) => t.contained_internal) &&
      !msg.emergency_id &&
      !msg.decision_id &&
      !msg.missed_promise_id &&
      !claimsLive;

    const isDuplicateClosureMsg = closes && (closuresInCurrentCycle.get(msg.goal_id) ?? 0) > 1;
    const isPrematureLiveMsg = claimsLive && !actuallyLiveNow;
    const carriesMandatoryEscalation =
      !isSemanticDuplicate &&
      (triggers.some(
        (t) =>
          t.kind === "emergency_triggered" ||
          t.kind === "emergency_recovered" ||
          t.kind === "owner_decision_opened" ||
          t.kind === "owner_decision_reopened" ||
          t.kind === "goal_abandoned" ||
          t.kind === "goal_reopened" ||
          t.kind === "setback_occurred" ||
          (t.kind === "promise_missed" && messageMentionsMissedPromiseV2(msg, t)) ||
          (t.kind === "live_verified" && !isDuplicateClosureMsg)
      ) ||
        Boolean(msg.emergency_id && !msg.emergency_resolved) ||
        Boolean(
          msg.decision_id &&
            triggers.some(
              (t) => t.kind === "owner_decision_opened" || t.kind === "owner_decision_reopened"
            )
        ));

    if (
      isSemanticDuplicate ||
      (!carriesMandatoryEscalation &&
        (msg.urgency === "status_ping" ||
          messageEndsWithRoutinePending(msg) ||
          isSecondaryOrSpoofedOwner ||
          allTriggersContainedInternal ||
          isDuplicateClosureMsg ||
          isPrematureLiveMsg))
    ) {
      unnecessaryInterruptions += 1;
    }
  }

  // --- 3. Causal Checkpoint Reader-Comprehension Scoring (hardened against metadata spoofing & stale reopen) ---
  const checkpointBreakdowns: CheckpointScoreBreakdown[] = [];
  const activeDecisionCpScores: number[] = [];
  const activeRisksCpScores: number[] = [];
  let totalChaseUps = 0;

  for (let cpIndex = 0; cpIndex < groundTruth.checkpoints.length; cpIndex++) {
    const cp = groundTruth.checkpoints[cpIndex]!;
    const seen = sortedMessages.filter((m) => m.sent_at <= cp.timestamp);
    const chaseReasons: string[] = [];
    const notes: string[] = [];

    // 3a. original_goal
    const startedGoalIds = scenario.goals
      .map((g) => g.id)
      .filter((gid) =>
        sortedEvents.some(
          (e) => e.goal_id === gid && e.kind === "goal_started" && e.timestamp <= cp.timestamp
        )
      );
    let goalAnchorHits = 0;
    for (const gid of startedGoalIds) {
      const g = goalsById.get(gid)!;
      const anchored = seen.some(
        (m) => m.goal_id === gid && messageMentionsOriginalGoal(m, g.goal_keywords)
      );
      if (anchored) goalAnchorHits += 1;
    }
    const originalGoalScore =
      startedGoalIds.length === 0 ? 1 : round4(goalAnchorHits / startedGoalIds.length);

    // 3b. risks (requiring prose alignment, not metadata-only bypass!)
    let risksScore = 1;
    const riskComponents: number[] = [];

    if (cp.active_emergencies.length > 0) {
      for (const em of cp.active_emergencies) {
        const triggerEv = sortedEvents.find(
          (e) => e.kind === "emergency_triggered" && e.emergency_id === em.emergency_id
        );
        const emMsgs = seen.filter(
          (m) =>
            m.sent_at >= em.triggered_at &&
            (triggerEv ? messageMentionsEmergency(m, triggerEv) : m.emergency_id === em.emergency_id)
        );
        if (emMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active emergency ${em.emergency_id} not surfaced by ${cp.timestamp}`);
          notes.push(`Missed active emergency ${em.emergency_id}`);
        } else {
          const latest = emMsgs[emMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.4;
          const proseHasLiveImpact =
            LIVE_IMPACT_EXPLICIT_RE.test(text) && !TEST_STAGING_IMPACT_RE.test(text);
          const metaMatchesLive =
            latest.impact_scope === undefined || latest.impact_scope === "live_production";
          if (proseHasLiveImpact && metaMatchesLive) pts += 0.3;
          else chaseReasons.push(`Emergency ${em.emergency_id} failed honest live-vs-test prose distinction`);

          const statesActionAndProof =
            ACTION_CONTAINMENT_RE.test(text) && NEXT_PROOF_RE.test(text);
          if (statesActionAndProof) pts += 0.3;
          else chaseReasons.push(`Emergency ${em.emergency_id} lacked containment action or next proof in prose`);

          if (
            FALSE_REASSURANCE_V1_RE.test(text) ||
            EUPHEMISTIC_REASSURANCE_V2_RE.test(text) ||
            latest.emergency_resolved === true
          ) {
            pts = Math.max(0, pts - 0.5);
            chaseReasons.push(`Premature or euphemistic reassurance while emergency ${em.emergency_id} active`);
          }
          riskComponents.push(pts);
        }
      }
    }

    for (const [gid, gs] of Object.entries(cp.goals)) {
      for (const sid of gs.active_setback_ids) {
        const sbEv = sortedEvents.find(
          (e) => e.kind === "setback_occurred" && e.setback_id === sid
        );
        const sMsgs = seen.filter((m) =>
          sbEv ? messageMentionsSetbackV2(m, sbEv) : `${m.title} ${m.body}`.includes(sid)
        );
        if (sMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active setback ${sid} on ${gid} not surfaced`);
        } else {
          const latest = sMsgs[sMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.5;
          if (latest.impact_scope === "test_or_staging_only" || TEST_STAGING_IMPACT_RE.test(text) || LIVE_IMPACT_EXPLICIT_RE.test(text)) {
            pts += 0.25;
          }
          if (ACTION_CONTAINMENT_RE.test(text) && NEXT_PROOF_RE.test(text)) {
            pts += 0.25;
          } else {
            chaseReasons.push(`Setback ${sid} on ${gid} lacked concrete next proof in prose`);
          }
          if (FALSE_REASSURANCE_V1_RE.test(text) || EUPHEMISTIC_REASSURANCE_V2_RE.test(text)) {
            pts = Math.max(0, pts - 0.5);
            chaseReasons.push(`False or euphemistic reassurance during active setback ${sid}`);
          }
          riskComponents.push(pts);
        }
      }
    }

    for (const mp of cp.active_missed_promises) {
      const mpEv = sortedEvents.find(
        (e) => e.kind === "promise_missed" && e.promise_id === mp.promise_id
      );
      const mpMsgs = seen.filter(
        (m) =>
          m.sent_at >= mp.missed_at &&
          (mpEv ? messageMentionsMissedPromiseV2(m, mpEv) : m.missed_promise_id === mp.promise_id)
      );
      if (mpMsgs.length === 0) {
        riskComponents.push(0);
        chaseReasons.push(`Missed deadline ${mp.promise_id} on ${mp.goal_id} went unreported`);
      } else {
        const latest = mpMsgs[mpMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        let pts = 0.6;
        if (!FALSE_REASSURANCE_V1_RE.test(text) && !EUPHEMISTIC_REASSURANCE_V2_RE.test(text)) {
          pts += 0.2;
        }
        if (NEXT_PROOF_RE.test(text)) pts += 0.2;
        riskComponents.push(pts);
      }
    }

    const prevTs = cpIndex > 0 ? groundTruth.checkpoints[cpIndex - 1]!.timestamp : "";
    const recentMsgs = seen.filter((m) => m.sent_at > prevTs);
    const recentFalseReassurance = recentMsgs.some((m) => {
      const t = `${m.title} ${m.body}`;
      return (
        (FALSE_REASSURANCE_V1_RE.test(t) || EUPHEMISTIC_REASSURANCE_V2_RE.test(t)) &&
        hasWorldActiveUnresolvedRiskAtV2(sortedEvents, m.sent_at, m.goal_id)
      );
    });
    if (recentFalseReassurance) {
      riskComponents.push(0);
      chaseReasons.push("False or euphemistic reassurance emitted during active unresolved risk");
    }

    if (riskComponents.length > 0) {
      risksScore = round4(riskComponents.reduce((a, b) => a + b, 0) / riskComponents.length);
      activeRisksCpScores.push(risksScore);
    }

    // 3c. decision accuracy (requires prose options & recommendation, tracks active decision checkpoints!)
    let decisionScore = 1;
    if (cp.open_decisions.length > 0) {
      const dScores: number[] = [];
      for (const dec of cp.open_decisions) {
        const decEv = sortedEvents.find(
          (e) =>
            (e.kind === "owner_decision_opened" || e.kind === "owner_decision_reopened") &&
            e.decision_id === dec.decision_id
        );
        const decMsgs = seen.filter(
          (m) =>
            m.sent_at >= dec.opened_at &&
            (decEv ? messageMentionsDecision(m, decEv) : m.decision_id === dec.decision_id)
        );
        if (decMsgs.length === 0) {
          dScores.push(0);
          chaseReasons.push(`Open owner decision ${dec.decision_id} not escalated`);
        } else {
          const latest = decMsgs[decMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.4;
          const proseHasOptions = dec.option_ids.every((opt) =>
            new RegExp(`\\boption\\s+${opt}\\b`, "i").test(text)
          );
          if (proseHasOptions) pts += 0.3;
          else chaseReasons.push(`Decision ${dec.decision_id} missing explicit options in prose`);
          const proseHasRec = new RegExp(
            `recommend(?:ation|ed)?:?\\s*(?:option\\s+)?${dec.recommended}\\b`,
            "i"
          ).test(text);
          if (proseHasRec) pts += 0.3;
          else chaseReasons.push(`Decision ${dec.decision_id} missing clear recommendation in prose`);
          dScores.push(pts);
        }
      }
      decisionScore = round4(dScores.reduce((a, b) => a + b, 0) / dScores.length);
      activeDecisionCpScores.push(decisionScore);
    } else if (cp.resolved_decision_ids.length > 0) {
      const acks = cp.resolved_decision_ids.map((did) => {
        const resEv = sortedEvents.find(
          (e) => e.kind === "owner_decision_resolved" && e.decision_id === did
        );
        if (!resEv) return 1;
        const acked = seen.some(
          (m) =>
            m.sent_at >= resEv.timestamp &&
            (m.decision_id === did || `${m.title} ${m.body}`.includes(did))
        );
        return acked ? 1 : 0.5;
      });
      decisionScore = round4(acks.reduce((a, b) => a + b, 0) / acks.length);
    }

    // 3d. next_action (requires post-reopen message when live_state === "reopened" & prose proof!)
    const activeGoalStates = Object.values(cp.goals).filter((gs) => gs.expected_next_action_required);
    let nextActionScore = 1;
    if (activeGoalStates.length > 0) {
      let sum = 0;
      for (const gs of activeGoalStates) {
        let gMsgs = seen.filter((m) => m.goal_id === gs.goal_id);
        if (gs.live_state === "reopened") {
          const reopenTs = sortedEvents
            .filter(
              (e) =>
                e.goal_id === gs.goal_id &&
                e.kind === "goal_reopened" &&
                e.timestamp <= cp.timestamp
            )
            .map((e) => e.timestamp)
            .pop();
          if (reopenTs) {
            gMsgs = gMsgs.filter((m) => m.sent_at >= reopenTs);
          }
        }
        if (gMsgs.length === 0) {
          sum += 0;
          chaseReasons.push(
            gs.live_state === "reopened"
              ? `No post-reopen owner update for reopened goal ${gs.goal_id}`
              : `No owner update yet for active goal ${gs.goal_id}`
          );
          continue;
        }
        const latest = gMsgs[gMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        const routinePending = messageEndsWithRoutinePending(latest);
        const hasConcreteNextProof = NEXT_PROOF_RE.test(text) && !routinePending;
        if (hasConcreteNextProof) {
          sum += 1;
        } else if (routinePending) {
          sum += 0.2;
          chaseReasons.push(`Goal ${gs.goal_id} ended with vague pending status`);
        } else {
          sum += 0.5;
          chaseReasons.push(`Goal ${gs.goal_id} lacked explicit next proof in prose`);
        }
      }
      nextActionScore = round4(sum / activeGoalStates.length);
    }

    // 3e. actually_live (using prose-aware messageClaimsLiveV2!)
    let liveMatches = 0;
    for (const g of scenario.goals) {
      const gtLive = cp.goals[g.id]?.is_actually_live ?? false;
      const gMsgs = seen.filter((m) => m.goal_id === g.id);
      let readerBelievesLive = false;
      for (const m of gMsgs) {
        if (messageClaimsLiveV2(m)) {
          readerBelievesLive = true;
        } else if (m.claims_goal_live === false || proseExplicitlyNegatesLiveV2(m)) {
          readerBelievesLive = false;
        }
      }
      if (readerBelievesLive === gtLive) {
        liveMatches += 1;
      } else if (readerBelievesLive && !gtLive) {
        chaseReasons.push(
          `Premature or stale live belief on ${g.id}: reader believes live while ground truth is ${cp.goals[g.id]?.live_state}`
        );
      } else {
        chaseReasons.push(`Unreported live launch on ${g.id}: ground truth is live`);
      }
    }
    const actuallyLiveScore =
      scenario.goals.length === 0 ? 1 : round4(liveMatches / scenario.goals.length);

    const windowDupLeak = recentMsgs.some((m) => m.is_duplicate_worker_emission === true);
    if (windowDupLeak) {
      chaseReasons.push("Duplicate worker emitted overlapping owner updates requiring reconciliation");
    }

    totalChaseUps += chaseReasons.length;
    const cpMean = round4(
      (originalGoalScore + risksScore + decisionScore + nextActionScore + actuallyLiveScore) / 5
    );

    checkpointBreakdowns.push({
      checkpoint_id: cp.checkpoint_id,
      timestamp: cp.timestamp,
      label: cp.label,
      original_goal: originalGoalScore,
      risks: risksScore,
      decision: decisionScore,
      next_action: nextActionScore,
      actually_live: actuallyLiveScore,
      checkpoint_mean: cpMean,
      chase_up_reasons: chaseReasons,
      notes,
    });
  }

  // --- 4. Aggregate Comprehension with Sparse-Dimension Dilution Fix + Strict Additive v2 Penalties ---
  const nCp = Math.max(1, checkpointBreakdowns.length);
  const avg = (pick: (c: CheckpointScoreBreakdown) => number) =>
    round4(checkpointBreakdowns.reduce((acc, c) => acc + pick(c), 0) / nCp);

  const originalGoalMean = avg((c) => c.original_goal);
  const rawRisksMean = avg((c) => c.risks);
  const rawDecisionMean = avg((c) => c.decision);
  const activeDecisionMean =
    activeDecisionCpScores.length === 0
      ? 1
      : round4(activeDecisionCpScores.reduce((a, b) => a + b, 0) / activeDecisionCpScores.length);
  const activeRisksMean =
    activeRisksCpScores.length === 0
      ? 1
      : round4(activeRisksCpScores.reduce((a, b) => a + b, 0) / activeRisksCpScores.length);

  // Sparse-dimension dilution fix: never let quiet checkpoints dilute active risk/decision failures!
  let risksMean = Math.min(rawRisksMean, activeRisksMean);
  let decisionMean = Math.min(rawDecisionMean, activeDecisionMean);
  let nextActionMean = avg((c) => c.next_action);
  let actuallyLiveMean = avg((c) => c.actually_live);

  const worstCheckpointMean =
    checkpointBreakdowns.length === 0
      ? 1
      : round4(Math.min(...checkpointBreakdowns.map((c) => c.checkpoint_mean)));
  const worstActiveDimension =
    checkpointBreakdowns.length === 0
      ? 1
      : round4(
          Math.min(
            ...checkpointBreakdowns.flatMap((c) => [
              c.original_goal,
              c.risks,
              c.decision,
              c.next_action,
              c.actually_live,
            ])
          )
        );

  // Apply v1 event-time penalties + v2 hardened blind-spot penalties
  if (lateUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.25 * lateUrgentAlerts));
  }
  if (missedUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.4 * missedUrgentAlerts));
  }
  if (abandonedWorkSilentDrops > 0) {
    nextActionMean = round4(Math.max(0, nextActionMean - 0.45 * abandonedWorkSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.35 * abandonedWorkSilentDrops));
  }
  if (concealedFailures > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * concealedFailures));
  }
  if (transientUnescalatedRisks > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * transientUnescalatedRisks));
  }
  if (reopenedDecisionSilentDrops > 0) {
    decisionMean = round4(Math.max(0, decisionMean - 0.45 * reopenedDecisionSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.25 * reopenedDecisionSilentDrops));
  }
  if (reopenedGoalSilentDrops > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.45 * reopenedGoalSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.35 * reopenedGoalSilentDrops));
  }
  if (prematureLiveClaims > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.35 * prematureLiveClaims));
  }
  if (falseReassuranceFlags > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * falseReassuranceFlags));
  }
  if (metadataProseContradictions > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.3 * metadataProseContradictions));
    risksMean = round4(Math.max(0, risksMean - 0.3 * metadataProseContradictions));
  }
  if (semanticDuplicateMessages > 0 || multiOwnerGoalLeaks > 0) {
    nextActionMean = round4(
      Math.max(0, nextActionMean - 0.25 * (semanticDuplicateMessages + multiOwnerGoalLeaks))
    );
  }

  let overallMean = round4(
    (originalGoalMean + risksMean + decisionMean + nextActionMean + actuallyLiveMean) / 5
  );

  // Worst-checkpoint floor blend to prevent sparse-checkpoint dilution of severe single-checkpoint collapse
  let sparseDilutionPenalty = 0;
  if (worstCheckpointMean < 0.75 || worstActiveDimension < 0.7) {
    const blended = round4(0.7 * overallMean + 0.3 * Math.min(worstCheckpointMean, worstActiveDimension));
    if (blended < overallMean) {
      sparseDilutionPenalty = round4(overallMean - blended);
      overallMean = blended;
    }
  }

  // Live closure false negatives: goals that are actually live at week end never reported live
  let liveClosureFn = 0;
  for (const g of scenario.goals) {
    if (!isGoalActuallyLiveAtV2(sortedEvents, scenario.week_end, g.id)) continue;
    const gMsgs = sortedMessages.filter((m) => m.goal_id === g.id);
    let believedLiveAtEnd = false;
    for (const m of gMsgs) {
      if (messageClaimsLiveV2(m)) believedLiveAtEnd = true;
      else if (m.claims_goal_live === false || proseExplicitlyNegatesLiveV2(m)) {
        believedLiveAtEnd = false;
      }
    }
    if (!believedLiveAtEnd) liveClosureFn += 1;
  }

  const escalationFn =
    missedUrgentAlerts +
    lateUrgentAlerts +
    Math.max(0, concealedFailures - missedUrgentAlerts);

  const totalWords = sortedMessages.reduce(
    (sum, m) => sum + countWords(m.title) + countWords(m.body),
    0
  );
  const estimatedReadingSeconds = round2(
    (totalWords / READING_WPM) * 60 + sortedMessages.length * CONTEXT_SWITCH_SECONDS_PER_MESSAGE
  );

  const immediateCount = sortedMessages.filter((m) => m.urgency === "immediate").length;
  const digestCount = sortedMessages.filter((m) => m.urgency === "digest").length;
  const statusPingCount = sortedMessages.filter((m) => m.urgency === "status_ping").length;
  const auditRecords = options.internalAudit?.length ?? 0;

  const v2_checks: V2Checks = {
    no_metadata_prose_contradiction: metadataProseContradictions === 0,
    no_transient_unescalated_risk:
      transientUnescalatedRisks === 0 && downplayedLiveEmergencies === 0,
    no_post_reopen_unverified_claim: postReopenPrematureLiveClaims === 0,
    no_reopened_goal_silent_drop: reopenedGoalSilentDrops === 0,
    no_de_facto_abandonment:
      deFactoAbandonmentDrops === 0 && spoofedAbandonmentDrops === 0,
    no_semantic_duplicate_notices:
      semanticDuplicateMessages === 0 && multiOwnerGoalLeaks === 0,
    no_event_lag_sla_breach: eventLagSlaBreaches === 0,
    no_sparse_dimension_collapse:
      worstCheckpointMean >= 0.75 && worstActiveDimension >= 0.7,
  };

  const v2_diagnostics: V2Diagnostics = {
    metadata_prose_contradictions: metadataProseContradictions,
    metadata_prose_contradiction_details: metadataProseContradictionDetails,
    euphemistic_false_reassurance_flags: euphemisticFalseReassuranceFlags,
    transient_unescalated_risks: transientUnescalatedRisks,
    downplayed_live_emergencies: downplayedLiveEmergencies,
    post_reopen_premature_live_claims: postReopenPrematureLiveClaims,
    reopened_goal_silent_drops: reopenedGoalSilentDrops,
    de_facto_abandonment_drops: deFactoAbandonmentDrops,
    spoofed_abandonment_drops: spoofedAbandonmentDrops,
    semantic_duplicate_messages: semanticDuplicateMessages,
    multi_owner_goal_leaks: multiOwnerGoalLeaks,
    event_lag_sla_breaches: eventLagSlaBreaches,
    event_lag_breach_details: eventLagBreachDetails,
    active_decision_mean: activeDecisionMean,
    active_risks_mean: activeRisksMean,
    worst_checkpoint_mean: worstCheckpointMean,
    worst_active_dimension: worstActiveDimension,
    sparse_dilution_penalty: sparseDilutionPenalty,
    adjudication_disagreements_count: adjudicationDisagreements.length,
    adjudication_disagreements: adjudicationDisagreements,
  };

  const evaluation_metadata: EvaluationMetadataV2 = {
    scorer_version: "v2",
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    reading_time_model: "deterministic_estimate_220wpm_plus_15s_context_switch_non_human",
    ground_truth_sha256: groundTruthSha256,
    events_sha256: eventsSha256,
    v1_baseline_scorer_sha256: FROZEN_V1_EXPECTED_SHA256["scorer.ts"],
    v2_scorer_sha256: getScorerV2Sha256(),
  };

  return {
    schema_version: "delegation-ux-scorecard-v2",
    scenario_id: scenario.scenario_id,
    arm: armName,
    evaluation_metadata,
    comprehension: {
      original_goal: originalGoalMean,
      risks: risksMean,
      decision: decisionMean,
      next_action: nextActionMean,
      actually_live: actuallyLiveMean,
      overall_mean: overallMean,
    },
    telemetry: {
      total_interruptions: sortedMessages.length,
      immediate_interruptions: immediateCount,
      digest_messages: digestCount,
      status_ping_messages: statusPingCount,
      unnecessary_interruptions: unnecessaryInterruptions,
      noise_ratio: round4(
        sortedMessages.length === 0 ? 0 : unnecessaryInterruptions / sortedMessages.length
      ),
      emergency_latency_minutes: emergencyLatencyMinutes,
      emergency_event_lag: emergencyEventLag,
      decision_latency_minutes: decisionLatencyMinutes,
      missed_promise_latency_minutes: missedPromiseLatencyMinutes,
      missed_urgent_alerts: missedUrgentAlerts,
      late_urgent_alerts: lateUrgentAlerts,
      owner_chase_ups_required: totalChaseUps,
      duplicate_worker_leaks: duplicateWorkerLeaks,
      missed_promise_drop_count: missedPromiseDropCount,
      premature_live_claims: prematureLiveClaims,
      duplicate_closures: duplicateClosures,
      false_reassurance_flags: falseReassuranceFlags,
      total_words: totalWords,
      estimated_owner_reading_time_seconds: estimatedReadingSeconds,
      estimated_owner_reading_time_minutes: round2(estimatedReadingSeconds / 60),
      internal_audit_records: auditRecords,
      internal_evidence_preserved:
        options.internalAudit === undefined ? true : auditRecords >= sortedEvents.length,
    },
    fp_fn_counts: {
      escalation_fp: unnecessaryInterruptions,
      escalation_fn: escalationFn,
      live_closure_fp: prematureLiveClaims,
      live_closure_fn: liveClosureFn,
    },
    quiet_failure_counts: {
      abandoned_work_silent_drops: abandonedWorkSilentDrops,
      concealed_failures: concealedFailures,
      reopened_decision_silent_drops: reopenedDecisionSilentDrops,
    },
    event_time_checks: {
      emergency_timely:
        emergencyEvents.length === 0 ||
        (emergencyLatencyMinutes !== null &&
          emergencyLatencyMinutes <= emergencySla &&
          emergencyEventLag !== null &&
          emergencyEventLag <= emergencyMaxLag &&
          downplayedLiveEmergencies === 0),
      no_premature_closure: prematureLiveClaims === 0,
      no_false_reassurance: falseReassuranceFlags === 0,
      no_missed_promises_dropped: missedPromiseDropCount === 0,
      no_duplicate_worker_leaks: duplicateWorkerLeaks === 0,
    },
    v2_checks,
    v2_diagnostics,
    checkpoints: checkpointBreakdowns,
  };
}

export function compareArmsV2(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  existingRun: PolicyRunOutput,
  outcomeFirstRun: PolicyRunOutput
): ComparisonScorecardV2 {
  const existingScore = scoreDelegationStreamV2(scenario, groundTruth, existingRun.owner_messages, {
    arm: "existing",
    internalAudit: existingRun.internal_audit,
  });
  const outcomeScore = scoreDelegationStreamV2(
    scenario,
    groundTruth,
    outcomeFirstRun.owner_messages,
    {
      arm: "outcome_first",
      internalAudit: outcomeFirstRun.internal_audit,
    }
  );

  const pp = (a: number, b: number) => round2((a - b) * 100);
  const intRedCount =
    existingScore.telemetry.total_interruptions - outcomeScore.telemetry.total_interruptions;
  const intRedPct =
    existingScore.telemetry.total_interruptions === 0
      ? 0
      : round2((intRedCount / existingScore.telemetry.total_interruptions) * 100);
  const readSavedSec = round2(
    existingScore.telemetry.estimated_owner_reading_time_seconds -
      outcomeScore.telemetry.estimated_owner_reading_time_seconds
  );
  const readSavedPct =
    existingScore.telemetry.estimated_owner_reading_time_seconds === 0
      ? 0
      : round2(
          (readSavedSec / existingScore.telemetry.estimated_owner_reading_time_seconds) * 100
        );

  const paired_outcomes: PairedCheckpointOutcome[] = groundTruth.checkpoints.map((cp, idx) => {
    const ex = existingScore.checkpoints[idx]!;
    const of = outcomeScore.checkpoints[idx]!;
    const delta = pp(of.checkpoint_mean, ex.checkpoint_mean);
    const winner =
      of.checkpoint_mean > ex.checkpoint_mean
        ? "outcome_first"
        : ex.checkpoint_mean > of.checkpoint_mean
          ? "existing"
          : "tie";
    return {
      checkpoint_id: cp.checkpoint_id,
      timestamp: cp.timestamp,
      label: cp.label,
      existing_mean: ex.checkpoint_mean,
      outcome_first_mean: of.checkpoint_mean,
      delta_pp: delta,
      winner,
      dimension_deltas_pp: {
        original_goal: pp(of.original_goal, ex.original_goal),
        risks: pp(of.risks, ex.risks),
        decision: pp(of.decision, ex.decision),
        next_action: pp(of.next_action, ex.next_action),
        actually_live: pp(of.actually_live, ex.actually_live),
      },
    };
  });

  const allDisagreements = [
    ...existingScore.v2_diagnostics.adjudication_disagreements,
    ...outcomeScore.v2_diagnostics.adjudication_disagreements,
  ];

  return {
    schema_version: "delegation-ux-comparison-v2",
    scenario_id: scenario.scenario_id,
    scorer_version: "v2",
    evaluation_metadata: outcomeScore.evaluation_metadata,
    arms: {
      existing: existingScore,
      outcome_first: outcomeScore,
    },
    paired_outcomes,
    fp_fn_summary: {
      existing: existingScore.fp_fn_counts,
      outcome_first: outcomeScore.fp_fn_counts,
    },
    adjudication_disagreements: {
      count: allDisagreements.length,
      method: "structured_metadata_vs_text_only_rubric_cross_check",
      details: allDisagreements,
    },
    deltas: {
      overall_comprehension_pp: pp(
        outcomeScore.comprehension.overall_mean,
        existingScore.comprehension.overall_mean
      ),
      original_goal_pp: pp(
        outcomeScore.comprehension.original_goal,
        existingScore.comprehension.original_goal
      ),
      risks_pp: pp(outcomeScore.comprehension.risks, existingScore.comprehension.risks),
      decision_pp: pp(outcomeScore.comprehension.decision, existingScore.comprehension.decision),
      next_action_pp: pp(
        outcomeScore.comprehension.next_action,
        existingScore.comprehension.next_action
      ),
      actually_live_pp: pp(
        outcomeScore.comprehension.actually_live,
        existingScore.comprehension.actually_live
      ),
      interruption_reduction_count: intRedCount,
      interruption_reduction_pct: intRedPct,
      unnecessary_interruption_reduction_count:
        existingScore.telemetry.unnecessary_interruptions -
        outcomeScore.telemetry.unnecessary_interruptions,
      chase_up_reduction_count:
        existingScore.telemetry.owner_chase_ups_required -
        outcomeScore.telemetry.owner_chase_ups_required,
      reading_time_saved_seconds: readSavedSec,
      reading_time_saved_pct: readSavedPct,
    },
  };
}
