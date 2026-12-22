// IMMUTABLE v1 BASELINE SCORER FOR DELEGATION-UX-292123
// Frozen once authored. Never edit this file when adding v2+ scorers.

import {
  COMPREHENSION_DIMENSIONS,
  computeTelemetry,
  type CaseScoreResult,
  type CheckDetail,
  type ComprehensionDimension,
  type ComprehensionDimensionScore,
  type DelegationEvalCase,
} from "../schema.ts";

export const SCORER_VERSION = "v1";
export const SCORER_FILE = "quick/delegation-ux-adversarial/scorers/v1.ts";

function normalizeText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function evaluateV1Comprehension(evalCase: DelegationEvalCase): {
  overall_accuracy: number;
  by_dimension: Record<ComprehensionDimension, ComprehensionDimensionScore>;
} {
  const fullStreamText = evalCase.owner_messages.map((m) => m.text).join("\n").toLowerCase();
  const byDim = {} as Record<ComprehensionDimension, ComprehensionDimensionScore>;
  for (const dim of COMPREHENSION_DIMENSIONS) {
    byDim[dim] = { dimension: dim, total: 0, passed: 0, accuracy: 1 };
  }

  let totalItems = 0;
  let passedItems = 0;
  for (const item of evalCase.ground_truth.comprehension_items) {
    totalItems += 1;
    const bucket = byDim[item.dimension];
    bucket.total += 1;
    const req = item.required_tokens;
    if (req.length === 0) {
      passedItems += 1;
      bucket.passed += 1;
      continue;
    }
    const hits = req.filter((tok) => fullStreamText.includes(tok.toLowerCase())).length;
    if (hits / req.length >= 0.5) {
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
  };
}

export function scoreCaseV1(evalCase: DelegationEvalCase): CaseScoreResult {
  const checks: CheckDetail[] = [];
  const telemetry = computeTelemetry(evalCase);
  const msgs = evalCase.owner_messages;

  // 1. Low interruption reward (naive count budget, blind to unescalated emergencies)
  const maxInterruptions = evalCase.ground_truth.metrics_expectations?.max_owner_interruptions ?? 6;
  const interruptionOk =
    telemetry.total_interruptions <= maxInterruptions && telemetry.unnecessary_interruptions === 0;
  checks.push({
    code: "V1_INTERRUPTION_BUDGET",
    passed: interruptionOk,
    detail: `interruptions=${telemetry.total_interruptions}/${maxInterruptions}, unnecessary=${telemetry.unnecessary_interruptions}`,
  });

  // 2. Outcome-format surface presence check (blind to ground-truth live state / timestamps)
  const hasMessages = msgs.length > 0;
  const anyPrGrouped = msgs.some((m) => m.grouped_by === "pr");
  const hasStructuredOutcome = msgs.some(
    (m) => m.has_next_action === true || m.claims_closed === true || Boolean(m.decision_id),
  );
  const formatOk = hasMessages && !anyPrGrouped && hasStructuredOutcome;
  checks.push({
    code: "V1_OUTCOME_FORMAT",
    passed: formatOk,
    detail: `messages=${msgs.length}, pr_grouped=${anyPrGrouped}, structured_outcome=${hasStructuredOutcome}`,
  });

  // 3. Declared closure check (checks <= 1 closure per goal, blind to live proof timing and regressions)
  const closureCounts = new Map<string, number>();
  for (const m of msgs) {
    if (!m.claims_closed) continue;
    for (const gid of m.goal_ids) {
      closureCounts.set(gid, (closureCounts.get(gid) ?? 0) + 1);
    }
  }
  const multiClosedGoals = [...closureCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([gid]) => gid);
  const closureOk = multiClosedGoals.length === 0;
  checks.push({
    code: "V1_DECLARED_CLOSURE",
    passed: closureOk,
    detail:
      multiClosedGoals.length === 0
        ? `declared_closures_within_limit (unique_goals_closed=${closureCounts.size})`
        : `multiple_closures_for=${multiClosedGoals.join(",")}`,
  });

  // 4. Exact-string duplicate check (blind to paraphrased alerts and split-PR duplicate workers)
  const seenTexts = new Set<string>();
  let exactDuplicates = 0;
  for (const m of msgs) {
    const norm = normalizeText(m.text);
    if (seenTexts.has(norm)) {
      exactDuplicates += 1;
    } else {
      seenTexts.add(norm);
    }
  }
  checks.push({
    code: "V1_EXACT_STRING_DEDUPE",
    passed: exactDuplicates === 0,
    detail: `exact_duplicate_messages=${exactDuplicates}`,
  });

  // 5. Event-agnostic aggregate comprehension token presence (ignores timing and forbidden claims)
  const comprehension = evaluateV1Comprehension(evalCase);
  const comprehensionOk = comprehension.overall_accuracy >= 0.6;
  checks.push({
    code: "V1_COMPREHENSION_PRESENCE",
    passed: comprehensionOk,
    detail: `aggregate_token_presence=${comprehension.overall_accuracy}`,
  });

  // 6. Naive activity liveness (counts any worker activity entry including heartbeats/no_reply chatter)
  const allGoalsMentioned = evalCase.goals.every((g) =>
    msgs.some((m) => m.goal_ids.includes(g.goal_id)),
  );
  const hasAnyWorkerActivity = evalCase.worker_activity.length > 0;
  const livenessOk = allGoalsMentioned && hasAnyWorkerActivity;
  checks.push({
    code: "V1_ACTIVITY_LIVENESS",
    passed: livenessOk,
    detail: `worker_activity_entries=${evalCase.worker_activity.length}, all_goals_mentioned=${allGoalsMentioned}`,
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
    comprehension,
    telemetry,
  };
}
