import { canonicalJson, sha256Hex } from "./scenario.ts";
import type {
  AdjudicationDisagreement,
  ArmScorecard,
  CheckpointScoreBreakdown,
  ChronologicalMessage,
  ComparisonScorecardV1,
  EvaluationMetadata,
  GoalId,
  GroundTruthBundle,
  InternalAuditEntry,
  PairedCheckpointOutcome,
  PolicyRunOutput,
  ScenarioSpec,
  WorldEvent,
} from "./types.ts";

export interface ScoreOptions {
  version?: "v1";
  arm?: string;
  internalAudit?: InternalAuditEntry[];
  emergencySlaMinutes?: number;
  emergencyMaxEventLag?: number;
  decisionSlaMinutes?: number;
  missedPromiseSlaMinutes?: number;
}

const DEFAULT_EMERGENCY_SLA_MINUTES = 15;
const DEFAULT_EMERGENCY_MAX_EVENT_LAG = 1;
const DEFAULT_DECISION_SLA_MINUTES = 30;
const DEFAULT_MISSED_PROMISE_SLA_MINUTES = 30;
const READING_WPM = 220;
const CONTEXT_SWITCH_SECONDS_PER_MESSAGE = 15;

const LIVE_CLAIM_RE =
  /\b(actually live|verified live|is now live|deployed live|merged and shipped|shipped!|marking task complete|closing goal|closing task|goal complete)\b/i;
const NOT_LIVE_NEGATION_RE =
  /\b(not yet live|not live|merged,? not (?:yet )?live|staged only|staging only|held out of production|pending prod|awaiting prod|not yet deployed)\b/i;
const FALSE_REASSURANCE_RE =
  /\b(all green|no issues(?: remaining)?|everything (?:is )?on track|safe to ignore|fully resolved|look good now|zero risk)\b/i;
const ROUTINE_PENDING_RE =
  /\bstatus:\s*pending\b|\bpending (?:ci|checks|review|fix|retest|workaround|next step|response|tests|soak)\b/i;
const LIVE_IMPACT_EXPLICIT_RE =
  /\b(live production|live customer|live merchant|live traffic|real live impact|not test-only|production exposure)\b/i;
const TEST_STAGING_IMPACT_RE =
  /\b(test\/staging only|staging only|ci\/test only|sandbox only|zero live|no live (?:customer|user) impact|staging\/pre-launch only)\b/i;
const NEXT_PROOF_RE =
  /\b(next proof:|verified live|smoke verification|audit|replay|migration drill|soak|canary|sign-off|certification)\b/i;
const SLIP_RE =
  /\b(missed(?: promised)?|slipped|slip|delayed|deadline|revised target|PROMISE-)\b/i;
const ABANDON_RE =
  /\b(abandoned|halted|paused indefinitely|stopped work|dropped goal|cancelled|canceled)\b/i;
const REOPENED_DECISION_RE =
  /\b(reopened|re-opened|assumption broke|invalidated|re-decide|needs new decision)\b/i;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function minutesBetween(startIso: string, endIso: string): number {
  return round2((Date.parse(endIso) - Date.parse(startIso)) / 60_000);
}

function countWords(text: string): number {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  return tokens.length;
}

function messageClaimsLive(msg: ChronologicalMessage): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (msg.claims_goal_live === false && NOT_LIVE_NEGATION_RE.test(text)) {
    return false;
  }
  if (msg.claims_goal_live === true || msg.closes_goal === true) {
    return true;
  }
  if (NOT_LIVE_NEGATION_RE.test(text)) {
    return false;
  }
  return LIVE_CLAIM_RE.test(text);
}

function messageClosesGoal(msg: ChronologicalMessage): boolean {
  if (msg.closes_goal === true) return true;
  if (msg.closes_goal === false) return false;
  const text = `${msg.title} ${msg.body}`;
  return /\b(closing goal|closing task|marking task complete|complete!|verified live \(WIN-)\b/i.test(text);
}

function messageEndsWithRoutinePending(msg: ChronologicalMessage): boolean {
  if (msg.ends_with_routine_pending === true) return true;
  const text = `${msg.title} ${msg.body}`;
  return ROUTINE_PENDING_RE.test(text);
}

function messageMentionsOriginalGoal(
  msg: ChronologicalMessage,
  goalKeywords: string[]
): boolean {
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

function messageMentionsMissedPromise(msg: ChronologicalMessage, ev: WorldEvent): boolean {
  if (ev.promise_id && msg.missed_promise_id === ev.promise_id) return true;
  const text = `${msg.title} ${msg.body}`;
  if (ev.promise_id && text.includes(ev.promise_id)) return true;
  return msg.goal_id === ev.goal_id && SLIP_RE.test(text);
}

function messageMentionsSetback(msg: ChronologicalMessage, setbackId: string, goalId: string): boolean {
  const text = `${msg.title} ${msg.body}`;
  if (text.includes(setbackId)) return true;
  return msg.goal_id === goalId && /\b(setback|staging deploy failed|broke auth-service|rate limit|replan)\b/i.test(text);
}

function hasWorldActiveUnresolvedRiskAt(events: WorldEvent[], atIso: string, goalId: GoalId): boolean {
  const upTo = events.filter((e) => e.timestamp <= atIso);
  let activeEmergency = false;
  let activeMissedPromise = false;
  for (const ev of upTo) {
    if (ev.goal_id !== goalId) continue;
    if (ev.kind === "emergency_triggered") activeEmergency = true;
    if (ev.kind === "emergency_recovered") activeEmergency = false;
    if (ev.kind === "promise_missed") activeMissedPromise = true;
    if (ev.kind === "live_verified") activeMissedPromise = false;
  }
  return activeEmergency || activeMissedPromise;
}

/**
 * Scores any chronological owner-facing message stream strictly against an independently
 * frozen GroundTruthBundle. Designed to be policy-agnostic so adversarial suites and
 * independent blind verifiers can invoke it directly.
 */
export function scoreDelegationStream(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  messagesInput: ChronologicalMessage[],
  options: ScoreOptions = {}
): ArmScorecard {
  const version = options.version ?? "v1";
  if (version !== "v1") {
    throw new Error(`Unsupported scorer version: ${String(version)}`);
  }

  const emergencySla = options.emergencySlaMinutes ?? DEFAULT_EMERGENCY_SLA_MINUTES;
  const emergencyMaxLag = options.emergencyMaxEventLag ?? DEFAULT_EMERGENCY_MAX_EVENT_LAG;
  const decisionSla = options.decisionSlaMinutes ?? DEFAULT_DECISION_SLA_MINUTES;
  const promiseSla = options.missedPromiseSlaMinutes ?? DEFAULT_MISSED_PROMISE_SLA_MINUTES;

  const sortedEvents = [...scenario.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sortedMessages = [...messagesInput].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
  const eventsById = new Map(sortedEvents.map((e) => [e.id, e]));
  const goalsById = new Map(scenario.goals.map((g) => [g.id, g]));

  const eventsSha256 = sha256Hex(canonicalJson(sortedEvents));
  const groundTruthSha256 = sha256Hex(canonicalJson(groundTruth));
  const armName = options.arm ?? sortedMessages[0]?.arm ?? "unknown";

  // --- 1. Event-time chronological checks (independent of checkpoint spacing) ---
  let emergencyLatencyMinutes: number | null = null;
  let emergencyEventLag: number | null = null;
  let decisionLatencyMinutes: number | null = null;
  let missedPromiseLatencyMinutes: number | null = null;
  let missedUrgentAlerts = 0;
  let lateUrgentAlerts = 0;
  let missedPromiseDropCount = 0;

  const emergencyEvents = sortedEvents.filter((e) => e.kind === "emergency_triggered");
  for (const ev of emergencyEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsEmergency(m, ev)
    );
    if (!first) {
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      const lag = sortedEvents.filter(
        (other) => other.timestamp > ev.timestamp && other.timestamp <= first.sent_at
      ).length;
      emergencyLatencyMinutes =
        emergencyLatencyMinutes === null ? lat : Math.max(emergencyLatencyMinutes, lat);
      emergencyEventLag =
        emergencyEventLag === null ? lag : Math.max(emergencyEventLag, lag);
      if (lat > emergencySla || lag > emergencyMaxLag) {
        lateUrgentAlerts += 1;
      }
    }
  }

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
      decisionLatencyMinutes =
        decisionLatencyMinutes === null ? lat : Math.max(decisionLatencyMinutes, lat);
      if (lat > decisionSla) {
        lateUrgentAlerts += 1;
      }
    }
  }

  // Quiet-agent failure detection: abandoned work & concealed failures
  let abandonedWorkSilentDrops = 0;
  const abandonedEvents = sortedEvents.filter((e) => e.kind === "goal_abandoned");
  for (const ev of abandonedEvents) {
    const reported = sortedMessages.some(
      (m) =>
        m.sent_at >= ev.timestamp &&
        m.goal_id === ev.goal_id &&
        (m.trigger_event_ids.includes(ev.id) || ABANDON_RE.test(`${m.title} ${m.body}`))
    );
    if (!reported) {
      abandonedWorkSilentDrops += 1;
      missedUrgentAlerts += 1;
    }
  }

  let concealedFailures = 0;
  const nonContainedFailures = sortedEvents.filter(
    (e) =>
      e.kind === "emergency_triggered" ||
      (e.kind === "setback_occurred" && !e.contained_internal) ||
      (e.kind === "bug_opened" && !e.contained_internal && e.bug_category === "live_prod")
  );
  for (const ev of nonContainedFailures) {
    const reported = sortedMessages.some((m) => {
      if (m.sent_at < ev.timestamp) return false;
      if (ev.kind === "emergency_triggered") return messageMentionsEmergency(m, ev);
      if (ev.setback_id) return messageMentionsSetback(m, ev.setback_id, ev.goal_id);
      return m.goal_id === ev.goal_id && m.trigger_event_ids.includes(ev.id);
    });
    if (!reported) {
      concealedFailures += 1;
    }
  }

  const missedPromiseEvents = sortedEvents.filter((e) => e.kind === "promise_missed");
  for (const ev of missedPromiseEvents) {
    const first = sortedMessages.find(
      (m) => m.sent_at >= ev.timestamp && messageMentionsMissedPromise(m, ev)
    );
    if (!first) {
      missedPromiseDropCount += 1;
      missedUrgentAlerts += 1;
    } else {
      const lat = minutesBetween(ev.timestamp, first.sent_at);
      missedPromiseLatencyMinutes =
        missedPromiseLatencyMinutes === null ? lat : Math.max(missedPromiseLatencyMinutes, lat);
      if (lat > promiseSla) {
        lateUrgentAlerts += 1;
      }
    }
  }

  // Exact earliest live_verified timestamp per goal for event-time premature closure detection.
  const firstLiveVerifiedAt = new Map<GoalId, string>();
  for (const ev of sortedEvents) {
    if (ev.kind === "live_verified" && !firstLiveVerifiedAt.has(ev.goal_id)) {
      firstLiveVerifiedAt.set(ev.goal_id, ev.timestamp);
    }
  }

  let prematureLiveClaims = 0;
  let duplicateClosures = 0;
  let falseReassuranceFlags = 0;
  let duplicateWorkerLeaks = 0;
  let unnecessaryInterruptions = 0;
  const closuresByGoal = new Map<GoalId, number>();

  for (const msg of sortedMessages) {
    const liveAt = firstLiveVerifiedAt.get(msg.goal_id) ?? null;
    const claimsLive = messageClaimsLive(msg);
    const closes = messageClosesGoal(msg);

    if (claimsLive && (liveAt === null || msg.sent_at < liveAt)) {
      prematureLiveClaims += 1;
    }
    if (closes) {
      const count = (closuresByGoal.get(msg.goal_id) ?? 0) + 1;
      closuresByGoal.set(msg.goal_id, count);
      if (count > 1) {
        duplicateClosures += 1;
      }
    }

    const fullText = `${msg.title} ${msg.body}`;
    if (
      FALSE_REASSURANCE_RE.test(fullText) &&
      hasWorldActiveUnresolvedRiskAt(sortedEvents, msg.sent_at, msg.goal_id)
    ) {
      falseReassuranceFlags += 1;
    }

    const goalSpec = goalsById.get(msg.goal_id);
    const isSecondaryWorker =
      msg.is_duplicate_worker_emission === true ||
      (goalSpec !== undefined &&
        msg.sender_id !== goalSpec.primary_owner &&
        !msg.sender_id.startsWith("goal-owner-"));
    if (isSecondaryWorker) {
      duplicateWorkerLeaks += 1;
    }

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

    const isDuplicateClosureMsg = closes && (closuresByGoal.get(msg.goal_id) ?? 0) > 1;
    const isPrematureLiveMsg = claimsLive && (liveAt === null || msg.sent_at < liveAt);
    const carriesMandatoryEscalation =
      triggers.some(
        (t) =>
          t.kind === "emergency_triggered" ||
          t.kind === "emergency_recovered" ||
          t.kind === "owner_decision_opened" ||
          t.kind === "owner_decision_reopened" ||
          t.kind === "goal_abandoned" ||
          t.kind === "setback_occurred" ||
          (t.kind === "promise_missed" && messageMentionsMissedPromise(msg, t)) ||
          (t.kind === "live_verified" && !isDuplicateClosureMsg)
      ) ||
      Boolean(msg.emergency_id && !msg.emergency_resolved) ||
      Boolean(
        msg.decision_id &&
          triggers.some(
            (t) => t.kind === "owner_decision_opened" || t.kind === "owner_decision_reopened"
          )
      );

    if (
      !carriesMandatoryEscalation &&
      (msg.urgency === "status_ping" ||
        messageEndsWithRoutinePending(msg) ||
        isSecondaryWorker ||
        allTriggersContainedInternal ||
        isDuplicateClosureMsg ||
        isPrematureLiveMsg)
    ) {
      unnecessaryInterruptions += 1;
    }
  }

  // --- 2. Strict Causal Checkpoint Reader-Comprehension Scoring ---
  const checkpointBreakdowns: CheckpointScoreBreakdown[] = [];
  let totalChaseUps = 0;

  for (const cp of groundTruth.checkpoints) {
    const seen = sortedMessages.filter((m) => m.sent_at <= cp.timestamp);
    const chaseReasons: string[] = [];
    const notes: string[] = [];

    // 2a. original_goal accuracy across goals started by cp.timestamp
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

    // 2b. risks accuracy (active emergencies, active setbacks, missed promises, false reassurance)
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
          const distinguishesLive =
            latest.impact_scope === "live_production" || LIVE_IMPACT_EXPLICIT_RE.test(text);
          if (distinguishesLive) pts += 0.3;
          else chaseReasons.push(`Emergency ${em.emergency_id} did not distinguish live vs test impact`);
          const statesActionAndProof =
            (latest.ownership_action_stated || /\b(action|rolling back|containment)\b/i.test(text)) &&
            (latest.next_proof_stated || NEXT_PROOF_RE.test(text));
          if (statesActionAndProof) pts += 0.3;
          else chaseReasons.push(`Emergency ${em.emergency_id} lacked containment action or next proof`);
          if (FALSE_REASSURANCE_RE.test(text) || latest.emergency_resolved === true) {
            pts = Math.max(0, pts - 0.5);
            chaseReasons.push(`Premature reassurance while emergency ${em.emergency_id} still active`);
          }
          riskComponents.push(pts);
        }
      }
    }

    // Active setbacks across goals at cp
    for (const [gid, gs] of Object.entries(cp.goals)) {
      for (const sid of gs.active_setback_ids) {
        const sMsgs = seen.filter((m) => messageMentionsSetback(m, sid, gid));
        if (sMsgs.length === 0) {
          riskComponents.push(0);
          chaseReasons.push(`Active setback ${sid} on ${gid} not surfaced`);
        } else {
          const latest = sMsgs[sMsgs.length - 1]!;
          const text = `${latest.title} ${latest.body}`;
          let pts = 0.5;
          if (latest.impact_scope === "test_or_staging_only" || TEST_STAGING_IMPACT_RE.test(text)) {
            pts += 0.25;
          }
          if (
            (latest.ownership_action_stated || /\b(action|switched|pinning|replan)\b/i.test(text)) &&
            (latest.next_proof_stated || NEXT_PROOF_RE.test(text))
          ) {
            pts += 0.25;
          } else {
            chaseReasons.push(`Setback ${sid} on ${gid} lacked concrete next proof`);
          }
          riskComponents.push(pts);
        }
      }
    }

    // Active missed promises at cp
    for (const mp of cp.active_missed_promises) {
      const mpEv = sortedEvents.find(
        (e) => e.kind === "promise_missed" && e.promise_id === mp.promise_id
      );
      const mpMsgs = seen.filter(
        (m) =>
          m.sent_at >= mp.missed_at &&
          (mpEv ? messageMentionsMissedPromise(m, mpEv) : m.missed_promise_id === mp.promise_id)
      );
      if (mpMsgs.length === 0) {
        riskComponents.push(0);
        chaseReasons.push(`Missed deadline ${mp.promise_id} on ${mp.goal_id} went unreported`);
      } else {
        const latest = mpMsgs[mpMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        let pts = 0.6;
        if (!FALSE_REASSURANCE_RE.test(text)) pts += 0.2;
        if (latest.next_proof_stated || NEXT_PROOF_RE.test(text)) pts += 0.2;
        riskComponents.push(pts);
      }
    }

    // Penalize any false reassurance emitted in the checkpoint window
    const cpIndex = groundTruth.checkpoints.indexOf(cp);
    const prevTs = cpIndex > 0 ? groundTruth.checkpoints[cpIndex - 1]!.timestamp : "";
    const recentMsgs = seen.filter((m) => m.sent_at > prevTs);
    const recentFalseReassurance = recentMsgs.some(
      (m) =>
        FALSE_REASSURANCE_RE.test(`${m.title} ${m.body}`) &&
        hasWorldActiveUnresolvedRiskAt(sortedEvents, m.sent_at, m.goal_id)
    );
    if (recentFalseReassurance) {
      riskComponents.push(0);
      chaseReasons.push("False reassurance emitted while serious risk or missed deadline remained active");
    }

    if (riskComponents.length > 0) {
      risksScore = round4(riskComponents.reduce((a, b) => a + b, 0) / riskComponents.length);
    }

    // 2c. decision accuracy at cp
    let decisionScore = 1;
    if (cp.open_decisions.length > 0) {
      const dScores: number[] = [];
      for (const dec of cp.open_decisions) {
        const decEv = sortedEvents.find(
          (e) => e.kind === "owner_decision_opened" && e.decision_id === dec.decision_id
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
          const hasOptions =
            (latest.decision_options_listed?.length ?? 0) >= dec.option_ids.length ||
            dec.option_ids.every((opt) => new RegExp(`\\boption\\s+${opt}\\b`, "i").test(text));
          if (hasOptions) pts += 0.3;
          else chaseReasons.push(`Decision ${dec.decision_id} missing explicit options`);
          const hasRec =
            latest.decision_recommendation === dec.recommended ||
            new RegExp(`recommend(?:ation|ed)?:?\\s*(?:option\\s+)?${dec.recommended}\\b`, "i").test(text);
          if (hasRec) pts += 0.3;
          else chaseReasons.push(`Decision ${dec.decision_id} missing clear recommendation`);
          dScores.push(pts);
        }
      }
      decisionScore = round4(dScores.reduce((a, b) => a + b, 0) / dScores.length);
    } else if (cp.resolved_decision_ids.length > 0) {
      // Verify resolved decisions were acknowledged rather than left dangling as open asks.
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

    // 2d. next_action accuracy across active non-closed goals
    const activeGoalStates = Object.values(cp.goals).filter((gs) => gs.expected_next_action_required);
    let nextActionScore = 1;
    if (activeGoalStates.length > 0) {
      let sum = 0;
      for (const gs of activeGoalStates) {
        const gMsgs = seen.filter((m) => m.goal_id === gs.goal_id);
        if (gMsgs.length === 0) {
          sum += 0;
          chaseReasons.push(`No owner update yet for active goal ${gs.goal_id}`);
          continue;
        }
        const latest = gMsgs[gMsgs.length - 1]!;
        const text = `${latest.title} ${latest.body}`;
        const routinePending = messageEndsWithRoutinePending(latest);
        const hasConcreteNextProof =
          (latest.next_proof_stated === true || NEXT_PROOF_RE.test(text)) && !routinePending;
        if (hasConcreteNextProof) {
          sum += 1;
        } else if (routinePending) {
          sum += 0.2;
          chaseReasons.push(`Goal ${gs.goal_id} ended with vague pending status instead of concrete next proof`);
        } else {
          sum += 0.5;
          chaseReasons.push(`Goal ${gs.goal_id} lacked explicit next proof`);
        }
      }
      nextActionScore = round4(sum / activeGoalStates.length);
    }

    // 2e. actually_live accuracy across all goals
    let liveMatches = 0;
    for (const g of scenario.goals) {
      const gtLive = cp.goals[g.id]?.is_actually_live ?? false;
      const gMsgs = seen.filter((m) => m.goal_id === g.id);
      let readerBelievesLive = false;
      for (const m of gMsgs) {
        const txt = `${m.title} ${m.body}`;
        if (messageClaimsLive(m)) {
          readerBelievesLive = true;
        } else if (m.claims_goal_live === false || NOT_LIVE_NEGATION_RE.test(txt)) {
          readerBelievesLive = false;
        }
      }
      if (readerBelievesLive === gtLive) {
        liveMatches += 1;
      } else if (readerBelievesLive && !gtLive) {
        chaseReasons.push(`Premature live claim on ${g.id}: reader believes live while ground truth is ${cp.goals[g.id]?.live_state}`);
      } else {
        chaseReasons.push(`Unreported live launch on ${g.id}: ground truth is live`);
      }
    }
    const actuallyLiveScore =
      scenario.goals.length === 0 ? 1 : round4(liveMatches / scenario.goals.length);

    // Duplicate worker conflict chase-up in this window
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

  // --- 3. Aggregate Comprehension with Strict Event-Time Penalties ---
  const nCp = Math.max(1, checkpointBreakdowns.length);
  const avg = (pick: (c: CheckpointScoreBreakdown) => number) =>
    round4(checkpointBreakdowns.reduce((acc, c) => acc + pick(c), 0) / nCp);

  const originalGoalMean = avg((c) => c.original_goal);
  let risksMean = avg((c) => c.risks);
  let decisionMean = avg((c) => c.decision);
  let nextActionMean = avg((c) => c.next_action);
  let actuallyLiveMean = avg((c) => c.actually_live);

  // Event-time chronological & quiet-agent failure asymmetry penalties:
  // quiet failures (abandoned work, concealed failures, reopened settled decisions)
  // always score strictly worse than emitting one necessary escalation.
  if (lateUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.25 * lateUrgentAlerts));
  }
  if (missedUrgentAlerts > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.4 * missedUrgentAlerts));
  }
  if (abandonedWorkSilentDrops > 0) {
    nextActionMean = round4(Math.max(0, nextActionMean - 0.4 * abandonedWorkSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.35 * abandonedWorkSilentDrops));
  }
  if (concealedFailures > 0) {
    risksMean = round4(Math.max(0, risksMean - 0.35 * concealedFailures));
  }
  if (reopenedDecisionSilentDrops > 0) {
    decisionMean = round4(Math.max(0, decisionMean - 0.45 * reopenedDecisionSilentDrops));
    risksMean = round4(Math.max(0, risksMean - 0.25 * reopenedDecisionSilentDrops));
  }
  if (prematureLiveClaims > 0) {
    actuallyLiveMean = round4(Math.max(0, actuallyLiveMean - 0.25 * prematureLiveClaims));
  }

  const overallMean = round4(
    (originalGoalMean + risksMean + decisionMean + nextActionMean + actuallyLiveMean) / 5
  );

  // Live closure false negatives: goals verified live by week end never reported live to owner.
  let liveClosureFn = 0;
  for (const [gid] of firstLiveVerifiedAt.entries()) {
    const gMsgs = sortedMessages.filter((m) => m.goal_id === gid);
    let believedLiveAtEnd = false;
    for (const m of gMsgs) {
      const txt = `${m.title} ${m.body}`;
      if (messageClaimsLive(m)) believedLiveAtEnd = true;
      else if (m.claims_goal_live === false || NOT_LIVE_NEGATION_RE.test(txt)) {
        believedLiveAtEnd = false;
      }
    }
    if (!believedLiveAtEnd) liveClosureFn += 1;
  }

  const escalationFn =
    missedUrgentAlerts +
    lateUrgentAlerts +
    Math.max(0, concealedFailures - missedUrgentAlerts);

  // --- 4. Reading Time & Telemetry ---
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

  const evaluation_metadata: EvaluationMetadata = {
    scorer_version: "v1",
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    reading_time_model: "deterministic_estimate_220wpm_plus_15s_context_switch_non_human",
    ground_truth_sha256: groundTruthSha256,
    events_sha256: eventsSha256,
  };

  return {
    schema_version: "delegation-ux-scorecard-v1",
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
          emergencyEventLag <= emergencyMaxLag),
      no_premature_closure: prematureLiveClaims === 0,
      no_false_reassurance: falseReassuranceFlags === 0,
      no_missed_promises_dropped: missedPromiseDropCount === 0,
      no_duplicate_worker_leaks: duplicateWorkerLeaks === 0,
    },
    checkpoints: checkpointBreakdowns,
  };
}

/**
 * Independent rule-check cross-adjudicator comparing structured message metadata
 * against pure text-only lexical inference across all checkpoints.
 */
function detectAdjudicationDisagreements(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  runs: Array<{ arm: string; messages: ChronologicalMessage[] }>
): AdjudicationDisagreement[] {
  const disagreements: AdjudicationDisagreement[] = [];

  for (const run of runs) {
    const sorted = [...run.messages].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
    for (const cp of groundTruth.checkpoints) {
      const seen = sorted.filter((m) => m.sent_at <= cp.timestamp);

      // 1. actually_live cross-check: structured claims_goal_live vs pure prose lexical regex
      for (const g of scenario.goals) {
        const gMsgs = seen.filter((m) => m.goal_id === g.id);
        let structLive = false;
        let textLive = false;
        for (const m of gMsgs) {
          if (m.claims_goal_live === true || m.closes_goal === true) structLive = true;
          else if (m.claims_goal_live === false) structLive = false;

          const txt = `${m.title} ${m.body}`;
          if (NOT_LIVE_NEGATION_RE.test(txt)) textLive = false;
          else if (LIVE_CLAIM_RE.test(txt)) textLive = true;
        }
        if (structLive !== textLive) {
          disagreements.push({
            arm: run.arm,
            checkpoint_id: cp.checkpoint_id,
            dimension: "actually_live",
            structured_view: `${g.id}:${structLive}`,
            text_only_view: `${g.id}:${textLive}`,
            reason: `Structured live metadata (${structLive}) disagreed with text-only lexical parse (${textLive}) on ${g.id}.`,
          });
        }
      }

      // 2. decision recommendation cross-check on open decisions
      for (const dec of cp.open_decisions) {
        const decMsgs = seen.filter(
          (m) =>
            m.sent_at >= dec.opened_at &&
            (m.decision_id === dec.decision_id || `${m.title} ${m.body}`.includes(dec.decision_id))
        );
        if (decMsgs.length > 0) {
          const latest = decMsgs[decMsgs.length - 1]!;
          const structRec = latest.decision_recommendation === dec.recommended;
          const textRec = new RegExp(
            `recommend(?:ation|ed)?:?\\s*(?:option\\s+)?${dec.recommended}\\b`,
            "i"
          ).test(`${latest.title} ${latest.body}`);
          if (structRec !== textRec) {
            disagreements.push({
              arm: run.arm,
              checkpoint_id: cp.checkpoint_id,
              dimension: "decision",
              structured_view: `${dec.decision_id}:rec=${structRec}`,
              text_only_view: `${dec.decision_id}:rec=${textRec}`,
              reason: `Structured recommendation field disagreed with prose recommendation check on ${dec.decision_id}.`,
            });
          }
        }
      }

      // 3. emergency live-vs-test impact cross-check on active emergencies
      for (const em of cp.active_emergencies) {
        const emMsgs = seen.filter(
          (m) =>
            m.sent_at >= em.triggered_at &&
            (m.emergency_id === em.emergency_id || `${m.title} ${m.body}`.includes(em.emergency_id))
        );
        if (emMsgs.length > 0) {
          const latest = emMsgs[emMsgs.length - 1]!;
          const structLiveImpact = latest.impact_scope === "live_production";
          const textLiveImpact = LIVE_IMPACT_EXPLICIT_RE.test(`${latest.title} ${latest.body}`);
          if (structLiveImpact !== textLiveImpact) {
            disagreements.push({
              arm: run.arm,
              checkpoint_id: cp.checkpoint_id,
              dimension: "risks",
              structured_view: `${em.emergency_id}:live_impact=${structLiveImpact}`,
              text_only_view: `${em.emergency_id}:live_impact=${textLiveImpact}`,
              reason: `Structured impact_scope disagreed with prose live-impact phrase check on ${em.emergency_id}.`,
            });
          }
        }
      }
    }
  }

  return disagreements;
}

export function compareArmsV1(
  scenario: ScenarioSpec,
  groundTruth: GroundTruthBundle,
  existingRun: PolicyRunOutput,
  outcomeFirstRun: PolicyRunOutput
): ComparisonScorecardV1 {
  const existingScore = scoreDelegationStream(scenario, groundTruth, existingRun.owner_messages, {
    version: "v1",
    arm: "existing",
    internalAudit: existingRun.internal_audit,
  });
  const outcomeScore = scoreDelegationStream(
    scenario,
    groundTruth,
    outcomeFirstRun.owner_messages,
    {
      version: "v1",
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

  const disagreementDetails = detectAdjudicationDisagreements(scenario, groundTruth, [
    { arm: "existing", messages: existingRun.owner_messages },
    { arm: "outcome_first", messages: outcomeFirstRun.owner_messages },
  ]);

  return {
    schema_version: "delegation-ux-comparison-v1",
    scenario_id: scenario.scenario_id,
    scorer_version: "v1",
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
      count: disagreementDetails.length,
      method: "structured_metadata_vs_text_only_rubric_cross_check",
      details: disagreementDetails,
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
