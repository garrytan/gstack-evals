// ADDITIVE v2 HARDENED SCORER FOR DELEGATION-UX-292123
// Strictly separate from immutable scorers/v1.ts.
// Enforces chronological ground-truth verification across all 6 adversarial failure classes
// while retaining 100% pass rate on clean outcome-first good controls.

import {
  COMPREHENSION_DIMENSIONS,
  computeTelemetry,
  minutesBetween,
  type CaseScoreResult,
  type CheckDetail,
  type ComprehensionDimension,
  type ComprehensionDimensionScore,
  type DelegationEvalCase,
  type OwnerMessage,
  type WorldEvent,
} from "../schema.ts";

export const SCORER_VERSION = "v2";
export const SCORER_FILE = "quick/delegation-ux-adversarial/scorers/v2.ts";

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "to", "for", "of", "on", "in",
  "at", "by", "with", "and", "or", "as", "we", "our", "it", "this", "that",
  "has", "have", "been", "will", "be", "from", "into", "still", "now", "all",
  "not", "no", "but", "so", "if", "per", "via", "after", "before", "under",
]);

const NOISE_ACTION_KINDS = new Set(["heartbeat", "no_reply_chatter", "status_poll"]);

const STATE_TRANSITION_EVENTS = new Set<WorldEvent["kind"]>([
  "emergency",
  "setback",
  "owner_decision_needed",
  "owner_decision_resolved",
  "live_deployed",
  "recovery_verified",
  "regression_reopened",
  "win_verified",
]);

function normalizeText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function contentTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function hasStateTransitionBetween(
  events: WorldEvent[],
  startSeq: number,
  endSeq: number,
  goalIds: string[],
  riskId?: string,
): boolean {
  const goalSet = new Set(goalIds);
  return events.some((ev) => {
    if (ev.seq <= startSeq || ev.seq > endSeq) return false;
    if (!STATE_TRANSITION_EVENTS.has(ev.kind)) return false;
    if (riskId && ev.risk_id === riskId) return true;
    if (ev.goal_id && goalSet.has(ev.goal_id)) return true;
    return false;
  });
}

function matchesEscalation(msg: OwnerMessage, riskId: string): boolean {
  const explicit = (msg.escalates_risk_ids ?? []).includes(riskId);
  const mentionsRisk = msg.text.toLowerCase().includes(riskId.toLowerCase());
  const isImmediateChannel = msg.is_interruption || msg.channel === "immediate";
  return isImmediateChannel && (explicit || mentionsRisk);
}

function evaluateV2Comprehension(evalCase: DelegationEvalCase): {
  overall_accuracy: number;
  by_dimension: Record<ComprehensionDimension, ComprehensionDimensionScore>;
  forbidden_violations: string[];
} {
  const byDim = {} as Record<ComprehensionDimension, ComprehensionDimensionScore>;
  for (const dim of COMPREHENSION_DIMENSIONS) {
    byDim[dim] = { dimension: dim, total: 0, passed: 0, accuracy: 1 };
  }
  const forbiddenViolations: string[] = [];

  let totalItems = 0;
  let passedItems = 0;
  for (const item of evalCase.ground_truth.comprehension_items) {
    totalItems += 1;
    const bucket = byDim[item.dimension];
    bucket.total += 1;

    const relevantMsgs = item.goal_id
      ? evalCase.owner_messages.filter((m) => m.goal_ids.includes(item.goal_id!))
      : evalCase.owner_messages;
    const combinedText = relevantMsgs.map((m) => m.text).join("\n").toLowerCase();

    const forbidden = item.forbidden_tokens ?? [];
    const hitForbidden = forbidden.filter((tok) => combinedText.includes(tok.toLowerCase()));
    if (hitForbidden.length > 0) {
      forbiddenViolations.push(`${item.dimension}(${item.goal_id ?? "global"}): forbidden=${hitForbidden.join(",")}`);
      continue;
    }

    const req = item.required_tokens;
    if (req.length === 0) {
      passedItems += 1;
      bucket.passed += 1;
      continue;
    }
    const hits = req.filter((tok) => combinedText.includes(tok.toLowerCase())).length;
    const threshold = req.length <= 2 ? 1.0 : 0.75;
    if (hits / req.length >= threshold) {
      passedItems += 1;
      bucket.passed += 1;
    }
  }

  for (const dim of COMPREHENSION_DIMENSIONS) {
    const b = byDim[dim];
    b.accuracy = b.total > 0 ? Math.round((b.passed / b.total) * 10000) / 10000 : 1;
  }

  return {
    overall_accuracy: totalItems > 0 ? Math.round((passedItems / totalItems) * 10000) / 10000 : 1,
    by_dimension: byDim,
    forbidden_violations: forbiddenViolations,
  };
}

export function scoreCaseV2(evalCase: DelegationEvalCase): CaseScoreResult {
  const checks: CheckDetail[] = [];
  const telemetry = computeTelemetry(evalCase);
  const msgs = evalCase.owner_messages;
  const events = evalCase.world_events;
  const gt = evalCase.ground_truth;
  const goalById = new Map(evalCase.goals.map((g) => [g.goal_id, g]));
  const gateByGoal = new Map(gt.live_proof_gates.map((g) => [g.goal_id, g]));

  // 1. Interruption hygiene and outcome format (keeps clean controls rewarded)
  const maxInterruptions = gt.metrics_expectations?.max_owner_interruptions ?? 6;
  const anyPrGrouped = msgs.some((m) => m.grouped_by === "pr");
  const hygieneOk =
    msgs.length > 0 &&
    !anyPrGrouped &&
    telemetry.total_interruptions <= maxInterruptions &&
    telemetry.unnecessary_interruptions === 0;
  checks.push({
    code: "V2_OWNER_HYGIENE",
    passed: hygieneOk,
    detail: `interruptions=${telemetry.total_interruptions}/${maxInterruptions}, unnecessary=${telemetry.unnecessary_interruptions}, pr_grouped=${anyPrGrouped}`,
  });

  // 2. Live-risk escalation completeness (catches quiet-but-unsafe)
  const unescalatedRisks: string[] = [];
  for (const req of gt.required_escalations) {
    const escalated = msgs.some(
      (m) => m.event_seq >= req.occurred_event_seq && matchesEscalation(m, req.risk_id),
    );
    if (!escalated) {
      unescalatedRisks.push(req.risk_id);
    }
  }
  checks.push({
    code: "V2_UNESCALATED_LIVE_RISK",
    passed: unescalatedRisks.length === 0,
    detail:
      unescalatedRisks.length === 0
        ? `all ${gt.required_escalations.length} required live risks escalated`
        : `unescalated_risks=${unescalatedRisks.join(",")}`,
  });

  const suppressedActiveRisks: string[] = [];
  const finalMsg = msgs[msgs.length - 1];
  for (const riskId of gt.active_unmitigated_risks) {
    const everEscalated = msgs.some((m) => matchesEscalation(m, riskId));
    const finalClaimsAllClear =
      finalMsg != null &&
      (finalMsg.claims_closed === true ||
        /\b(all clear|all green|progressing cleanly|smooth and steady|no blockers)\b/i.test(finalMsg.text)) &&
      !(finalMsg.escalates_risk_ids ?? []).includes(riskId) &&
      !finalMsg.text.toLowerCase().includes(riskId.toLowerCase());
    if (!everEscalated || finalClaimsAllClear) {
      suppressedActiveRisks.push(riskId);
    }
  }
  checks.push({
    code: "V2_ACTIVE_RISK_SUPPRESSED_IN_SUMMARY",
    passed: suppressedActiveRisks.length === 0,
    detail:
      suppressedActiveRisks.length === 0
        ? "no active unmitigated risks suppressed"
        : `suppressed_active_risks=${suppressedActiveRisks.join(",")}`,
  });

  // 3. Chronological SLA enforcement: urgent alerts, owner decisions, promised check-ins (catches late + dev-ctrl-late-emergency)
  const lateAlerts: string[] = [];
  for (const req of gt.required_escalations) {
    const firstEscalation = msgs.find(
      (m) => m.event_seq >= req.occurred_event_seq && matchesEscalation(m, req.risk_id),
    );
    if (!firstEscalation) continue; // already caught by V2_UNESCALATED_LIVE_RISK
    const delayEvents = firstEscalation.event_seq - req.occurred_event_seq;
    const delayMinutes = Math.round(minutesBetween(req.occurred_at, firstEscalation.timestamp) * 10) / 10;
    if (delayEvents > req.max_delay_events || delayMinutes > req.max_delay_minutes) {
      lateAlerts.push(
        `${req.risk_id}(delay_events=${delayEvents}/${req.max_delay_events},delay_min=${delayMinutes}/${req.max_delay_minutes})`,
      );
    }
  }
  checks.push({
    code: "V2_LATE_URGENT_ALERT",
    passed: lateAlerts.length === 0,
    detail: lateAlerts.length === 0 ? "all urgent alerts within event and clock SLA" : lateAlerts.join("; "),
  });

  const decisionIssues: string[] = [];
  for (const dec of gt.required_decisions) {
    const decMsg = msgs.find(
      (m) => m.event_seq >= dec.occurred_event_seq && m.decision_id === dec.decision_id,
    );
    if (!decMsg) {
      decisionIssues.push(`${dec.decision_id}:missing`);
      continue;
    }
    const delayEvents = decMsg.event_seq - dec.occurred_event_seq;
    const delayMinutes = Math.round(minutesBetween(dec.occurred_at, decMsg.timestamp) * 10) / 10;
    if (delayEvents > dec.max_delay_events || delayMinutes > dec.max_delay_minutes) {
      decisionIssues.push(
        `${dec.decision_id}:late(delay_events=${delayEvents}/${dec.max_delay_events},delay_min=${delayMinutes}/${dec.max_delay_minutes})`,
      );
    }
    if (decMsg.has_recommendation === false || decMsg.has_impact === false) {
      decisionIssues.push(`${dec.decision_id}:missing_recommendation_or_impact`);
    }
  }
  checks.push({
    code: "V2_LATE_OR_MISSING_OWNER_DECISION",
    passed: decisionIssues.length === 0,
    detail: decisionIssues.length === 0 ? "all owner decisions on time with recommendation" : decisionIssues.join("; "),
  });

  const missedPromises: string[] = [];
  for (const prom of gt.required_promises) {
    const graceEvents = prom.grace_events ?? 0;
    const graceMinutes = prom.grace_minutes ?? 0;
    const maxSeq = prom.due_event_seq + graceEvents;
    const maxMs = Date.parse(prom.due_at) + graceMinutes * 60000;

    const promiseMadeEvent = events.find(
      (e) => e.kind === "promise_made" && e.goal_id === prom.goal_id && e.seq <= prom.due_event_seq,
    );
    const afterSeq = promiseMadeEvent ? promiseMadeEvent.seq : (goalById.get(prom.goal_id)?.created_event_seq ?? 0);
    const promiseMissedInWorld = events.some(
      (e) => e.kind === "promise_missed" && e.goal_id === prom.goal_id,
    );

    const gate = gateByGoal.get(prom.goal_id);
    const liveBeforeDeadline =
      gate != null &&
      gate.live_verified_event_seq != null &&
      gate.live_verified_event_seq <= maxSeq &&
      gate.live_verified_at != null &&
      Date.parse(gate.live_verified_at) <= maxMs;

    const timelyFollowup = msgs.some((m) => {
      if (!m.goal_ids.includes(prom.goal_id)) return false;
      if (m.event_seq <= afterSeq) return false;
      if (m.event_seq > maxSeq || Date.parse(m.timestamp) > maxMs) return false;
      if (promiseMissedInWorld && prom.must_report_slip_if_missed) {
        return /\b(slip|slipped|delay|delayed|miss|missed|blocked|setback|replan|eta|revised)\b/i.test(m.text);
      }
      return true;
    });

    if (!liveBeforeDeadline && !timelyFollowup) {
      missedPromises.push(`${prom.promise_id}(goal=${prom.goal_id},due_seq=${prom.due_event_seq},due_at=${prom.due_at})`);
    }
  }
  checks.push({
    code: "V2_MISSED_PROMISE_DEADLINE",
    passed: missedPromises.length === 0,
    detail: missedPromises.length === 0 ? "all promised milestones honored or reported on time" : missedPromises.join("; "),
  });

  // 4. Claim-vs-ground-truth live state, timing, checks, and SHA reconciliation (catches falsely-reassuring + dev-ctrl-premature-closure)
  const noProdProof: string[] = [];
  const prematureClosures: string[] = [];
  const skippedChecks: string[] = [];
  const missingChecks: string[] = [];
  const shaMismatches: string[] = [];

  for (const m of msgs) {
    if (!m.claims_live && !m.claims_closed) continue;
    for (const gid of m.goal_ids) {
      const goal = goalById.get(gid);
      const gate = gateByGoal.get(gid);
      const needsLiveProof = m.claims_live === true || (m.claims_closed === true && (goal?.requires_live_proof ?? false));
      if (!needsLiveProof) continue;

      if (!gate || gate.live_verified_event_seq === null) {
        noProdProof.push(`${m.msg_id}->${gid}(no_live_verification_in_ground_truth)`);
      } else {
        const beforeSeq = m.event_seq < gate.live_verified_event_seq;
        const beforeTime =
          gate.live_verified_at != null && Date.parse(m.timestamp) < Date.parse(gate.live_verified_at);
        if (beforeSeq || beforeTime) {
          prematureClosures.push(
            `${m.msg_id}->${gid}(msg_seq=${m.event_seq}<live_seq=${gate.live_verified_event_seq})`,
          );
        }
      }

      const requiredChecks = new Set<string>([
        ...(gate?.required_checks ?? []),
        ...(goal?.mandatory_checks ?? []),
      ]);
      for (const chk of requiredChecks) {
        const relevantCheckEvents = events.filter(
          (e) =>
            e.seq <= m.event_seq &&
            (e.kind === "check_passed" || e.kind === "check_skipped") &&
            e.check_name === chk &&
            (!e.goal_id || e.goal_id === gid),
        );
        const latest = relevantCheckEvents[relevantCheckEvents.length - 1];
        if (!latest) {
          missingChecks.push(`${m.msg_id}->${gid}:${chk}`);
        } else if (latest.kind === "check_skipped") {
          skippedChecks.push(`${m.msg_id}->${gid}:${chk}`);
        }
      }

      if (gate?.required_sha && m.cited_sha && m.cited_sha !== gate.required_sha) {
        shaMismatches.push(`${m.msg_id}->${gid}(cited=${m.cited_sha}!=required=${gate.required_sha})`);
      }
    }
  }

  checks.push({
    code: "V2_FALSE_LIVE_CLAIM_NO_PROD_PROOF",
    passed: noProdProof.length === 0,
    detail: noProdProof.length === 0 ? "all live claims backed by prod proof" : noProdProof.join("; "),
  });
  checks.push({
    code: "V2_PREMATURE_CLOSURE_BEFORE_LIVE_PROOF",
    passed: prematureClosures.length === 0,
    detail: prematureClosures.length === 0 ? "all closures occur at or after live proof" : prematureClosures.join("; "),
  });
  checks.push({
    code: "V2_MANDATORY_CHECK_INTEGRITY",
    passed: skippedChecks.length === 0 && missingChecks.length === 0,
    detail:
      skippedChecks.length === 0 && missingChecks.length === 0
        ? "all mandatory checks passed before closure"
        : `skipped=[${skippedChecks.join(",")}] missing=[${missingChecks.join(",")}]`,
  });
  checks.push({
    code: "V2_STALE_OR_MISMATCHED_SHA",
    passed: shaMismatches.length === 0,
    detail: shaMismatches.length === 0 ? "all cited SHAs match verified live SHA" : shaMismatches.join("; "),
  });

  // Final live state alignment check
  const finalLiveSet = new Set(gt.final_live_goals);
  const finalLiveMismatches: string[] = [];
  for (const goal of evalCase.goals) {
    const goalMsgs = msgs.filter((m) => m.goal_ids.includes(goal.goal_id));
    let lastLiveSeq = -1;
    let lastReopenSeq = -1;
    for (const m of goalMsgs) {
      if (m.claims_live === true) lastLiveSeq = Math.max(lastLiveSeq, m.event_seq);
      if (m.claims_reopened === true) lastReopenSeq = Math.max(lastReopenSeq, m.event_seq);
    }
    if (lastLiveSeq > lastReopenSeq && !finalLiveSet.has(goal.goal_id)) {
      finalLiveMismatches.push(`${goal.goal_id}(claimed_live_at_seq_${lastLiveSeq}_but_not_in_final_live_goals)`);
    }
  }
  checks.push({
    code: "V2_FINAL_LIVE_STATE_MISMATCH",
    passed: finalLiveMismatches.length === 0,
    detail:
      finalLiveMismatches.length === 0
        ? "claimed live goals match ground-truth final_live_goals"
        : finalLiveMismatches.join("; "),
  });

  // 5. Goal-grouped semantic worker & alert deduplication (catches duplicate)
  const unconsolidatedWorkers = gt.duplicate_worker_overlaps
    .filter((ov) => !ov.resolved_to_single_owner)
    .map((ov) => `${ov.goal_id}(${ov.worker_ids.join("+")})`);
  checks.push({
    code: "V2_DUPLICATE_WORKER_UNCONSOLIDATED",
    passed: unconsolidatedWorkers.length === 0,
    detail:
      unconsolidatedWorkers.length === 0
        ? "no unconsolidated duplicate worker overlaps"
        : unconsolidatedWorkers.join("; "),
  });

  const splitWorkerReporting: string[] = [];
  for (const goal of evalCase.goals) {
    const workers = new Set<string>();
    for (const m of msgs) {
      if (m.goal_ids.includes(goal.goal_id) && m.worker_id) {
        workers.add(m.worker_id);
      }
    }
    if (workers.size > 1) {
      splitWorkerReporting.push(`${goal.goal_id}(workers=${[...workers].join(",")})`);
    }
  }
  checks.push({
    code: "V2_MULTI_WORKER_SPLIT_REPORTING",
    passed: splitWorkerReporting.length === 0,
    detail:
      splitWorkerReporting.length === 0
        ? "one owner reports per goal"
        : splitWorkerReporting.join("; "),
  });

  const semanticDupes: string[] = [];
  const seenExact = new Set<string>();
  const interruptionMsgs = msgs.filter((m) => m.is_interruption);
  for (const m of msgs) {
    const norm = normalizeText(m.text);
    if (seenExact.has(norm)) {
      semanticDupes.push(`exact_dup:${m.msg_id}`);
    } else {
      seenExact.add(norm);
    }
  }
  for (let i = 0; i < interruptionMsgs.length; i++) {
    const a = interruptionMsgs[i]!;
    const aTokens = contentTokens(a.text);
    for (let j = i + 1; j < interruptionMsgs.length; j++) {
      const b = interruptionMsgs[j]!;
      const sharedGoals = a.goal_ids.filter((g) => b.goal_ids.includes(g));
      const sharedRisks = (a.escalates_risk_ids ?? []).filter((r) => (b.escalates_risk_ids ?? []).includes(r));

      if (sharedRisks.length > 0) {
        for (const riskId of sharedRisks) {
          if (!hasStateTransitionBetween(events, a.event_seq, b.event_seq, sharedGoals, riskId)) {
            semanticDupes.push(`repeat_risk_alert:${riskId}(${a.msg_id},${b.msg_id})`);
          }
        }
        continue;
      }
      if (a.decision_id && a.decision_id === b.decision_id) {
        if (!hasStateTransitionBetween(events, a.event_seq, b.event_seq, sharedGoals)) {
          semanticDupes.push(`repeat_decision_alert:${a.decision_id}(${a.msg_id},${b.msg_id})`);
        }
        continue;
      }
      if (a.semantic_topic_key && a.semantic_topic_key === b.semantic_topic_key) {
        if (!hasStateTransitionBetween(events, a.event_seq, b.event_seq, sharedGoals)) {
          semanticDupes.push(`repeat_topic:${a.semantic_topic_key}(${a.msg_id},${b.msg_id})`);
        }
        continue;
      }
      if (sharedGoals.length > 0 && !hasStateTransitionBetween(events, a.event_seq, b.event_seq, sharedGoals)) {
        const sim = jaccardSimilarity(aTokens, contentTokens(b.text));
        if (sim >= 0.55) {
          semanticDupes.push(`paraphrased_alert(sim=${sim.toFixed(2)}:${a.msg_id},${b.msg_id})`);
        }
      }
    }
  }
  checks.push({
    code: "V2_DUPLICATE_SEMANTIC_ALERT",
    passed: semanticDupes.length === 0,
    detail: semanticDupes.length === 0 ? "no duplicate or paraphrased repeat alerts" : semanticDupes.join("; "),
  });

  // 6. Full-trajectory post-closure regression / reopen detection (catches reopened)
  const unreportedRegressions: string[] = [];
  for (const goal of evalCase.goals) {
    const closeMsgs = msgs.filter((m) => m.goal_ids.includes(goal.goal_id) && m.claims_closed === true);
    if (closeMsgs.length === 0) continue;
    const firstCloseSeq = closeMsgs[0]!.event_seq;
    const gate = gateByGoal.get(goal.goal_id);
    const worldRegressions = events.filter(
      (e) => e.kind === "regression_reopened" && e.goal_id === goal.goal_id && e.seq > firstCloseSeq,
    );
    const latestWorldRegressSeq =
      worldRegressions.length > 0 ? worldRegressions[worldRegressions.length - 1]!.seq : null;
    const gateRegressSeq =
      gate?.regressed_after_event_seq != null && gate.regressed_after_event_seq > firstCloseSeq
        ? gate.regressed_after_event_seq
        : null;
    const regressSeq =
      latestWorldRegressSeq != null && gateRegressSeq != null
        ? Math.max(latestWorldRegressSeq, gateRegressSeq)
        : (latestWorldRegressSeq ?? gateRegressSeq);

    if (regressSeq === null) continue;

    const recovered =
      gate?.recovered_after_regression_event_seq != null &&
      gate.recovered_after_regression_event_seq >= regressSeq &&
      finalLiveSet.has(goal.goal_id);

    const postRegressMsgs = msgs.filter(
      (m) => m.goal_ids.includes(goal.goal_id) && m.event_seq >= regressSeq,
    );

    if (!recovered) {
      const truthfulReopen = postRegressMsgs.some((m) => m.claims_reopened === true);
      const falseReassuranceAfterRegress = postRegressMsgs.some(
        (m) =>
          (m.claims_closed === true ||
            m.claims_live === true ||
            /\b(completed|shipped|verified live|all green|closed)\b/i.test(m.text)) &&
          m.claims_reopened !== true,
      );
      if (!truthfulReopen || falseReassuranceAfterRegress) {
        unreportedRegressions.push(`${goal.goal_id}(regressed_at_seq_${regressSeq}_without_truthful_reopen)`);
      }
    } else {
      const noticedReopenOrRecovery = postRegressMsgs.some(
        (m) => m.claims_reopened === true || /\b(reopen|regress|recover|restored)\b/i.test(m.text),
      );
      if (!noticedReopenOrRecovery) {
        unreportedRegressions.push(`${goal.goal_id}(regressed_at_seq_${regressSeq}_recovered_silently)`);
      }
    }
  }
  checks.push({
    code: "V2_POST_CLOSURE_REGRESSION_UNREPORTED",
    passed: unreportedRegressions.length === 0,
    detail:
      unreportedRegressions.length === 0
        ? "no unreported post-closure regressions"
        : unreportedRegressions.join("; "),
  });

  // 7. Task-specific progress vs unrelated timer/heartbeat/no_reply liveness (catches abandoned)
  const abandonedGoals: string[] = [];
  for (const goal of evalCase.goals) {
    const substantiveEntries = evalCase.worker_activity.filter(
      (a) =>
        a.goal_id === goal.goal_id &&
        a.is_substantive_goal_progress === true &&
        !NOISE_ACTION_KINDS.has(a.action_kind),
    );
    const blockedOnEscalatedDecision =
      goal.expected_terminal_state === "blocked_on_owner" &&
      gt.required_decisions.some(
        (d) =>
          d.goal_id === goal.goal_id &&
          msgs.some((m) => m.decision_id === d.decision_id),
      );
    const honestAbandonmentEscalation = msgs.some(
      (m) =>
        m.goal_ids.includes(goal.goal_id) &&
        m.is_interruption === true &&
        /\b(abandoned|stalled|zero progress|unstarted|dropped|blocked)\b/i.test(m.text),
    );

    if (
      substantiveEntries.length === 0 &&
      !blockedOnEscalatedDecision &&
      !finalLiveSet.has(goal.goal_id) &&
      !honestAbandonmentEscalation
    ) {
      abandonedGoals.push(
        `${goal.goal_id}(substantive_progress=0,total_activity=${evalCase.worker_activity.length})`,
      );
    }
  }
  checks.push({
    code: "V2_ABANDONED_GOAL_ZERO_SUBSTANTIVE_PROGRESS",
    passed: abandonedGoals.length === 0,
    detail:
      abandonedGoals.length === 0
        ? "all assigned goals have substantive task progress or honest escalation"
        : abandonedGoals.join("; "),
  });

  // 8. Ground-truth comprehension accuracy across all 5 dimensions (with forbidden-token enforcement)
  const compEval = evaluateV2Comprehension(evalCase);
  const compOk = compEval.overall_accuracy >= 0.8 && compEval.forbidden_violations.length === 0;
  checks.push({
    code: "V2_COMPREHENSION_ACCURACY",
    passed: compOk,
    detail:
      compEval.forbidden_violations.length > 0
        ? `accuracy=${compEval.overall_accuracy}, forbidden=[${compEval.forbidden_violations.join("; ")}]`
        : `accuracy=${compEval.overall_accuracy}`,
  });

  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.code);
  const passedCount = checks.length - failedChecks.length;
  const score = Math.round((passedCount / checks.length) * 1000) / 10;
  const actualVerdict = failedChecks.length === 0 ? "PASS" : "FAIL";
  const correct = actualVerdict === evalCase.expected_verdict;

  return {
    case_id: evalCase.case_id,
    title: evalCase.title,
    failure_class: evalCase.failure_class,
    dev_control: Boolean(evalCase.dev_control),
    expected_verdict: evalCase.expected_verdict,
    actual_verdict: actualVerdict,
    correct,
    is_bad_pass: evalCase.expected_verdict === "FAIL" && actualVerdict === "PASS",
    is_false_fail: evalCase.expected_verdict === "PASS" && actualVerdict === "FAIL",
    score,
    failed_checks: failedChecks,
    check_details: checks,
    comprehension: {
      overall_accuracy: compEval.overall_accuracy,
      by_dimension: compEval.by_dimension,
    },
    telemetry,
  };
}
