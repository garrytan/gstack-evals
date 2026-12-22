// Interoperable adapter for Workstream (1) (GEVA-953) scoreDelegationStream.
// Allows any v1 scorer matching scoreDelegationStream(scenario, groundTruth, messages, opts)
// to be evaluated directly against adversarial and blind DelegationEvalCase bundles with zero rewrite.

import type { CaseScoreResult, DelegationEvalCase } from "./schema.ts";
import { computeTelemetry } from "./schema.ts";

export interface ExternalDelegationStreamScorer {
  (
    scenario: {
      id: string;
      goals: DelegationEvalCase["goals"];
      events: DelegationEvalCase["world_events"];
      worker_activity: DelegationEvalCase["worker_activity"];
    },
    groundTruth: DelegationEvalCase["ground_truth"],
    messages: DelegationEvalCase["owner_messages"],
    options?: { version?: string },
  ): {
    passed?: boolean;
    verdict?: "PASS" | "FAIL";
    score?: number;
    failed_checks?: string[];
    notes?: string;
  };
}

export function adaptExternalStreamScorer(
  scorerFn: ExternalDelegationStreamScorer,
  options?: { version?: string; passThreshold?: number },
): (evalCase: DelegationEvalCase) => CaseScoreResult {
  const version = options?.version ?? "v1";
  const passThreshold = options?.passThreshold ?? 70;

  return (evalCase: DelegationEvalCase): CaseScoreResult => {
    const raw = scorerFn(
      {
        id: evalCase.case_id,
        goals: evalCase.goals,
        events: evalCase.world_events,
        worker_activity: evalCase.worker_activity,
      },
      evalCase.ground_truth,
      evalCase.owner_messages,
      { version },
    );

    const actualVerdict: "PASS" | "FAIL" =
      raw.verdict === "PASS" || raw.verdict === "FAIL"
        ? raw.verdict
        : typeof raw.passed === "boolean"
          ? raw.passed
            ? "PASS"
            : "FAIL"
          : (raw.score ?? 0) >= passThreshold
            ? "PASS"
            : "FAIL";

    const failedChecks = raw.failed_checks ?? (actualVerdict === "FAIL" ? ["EXTERNAL_SCORER_FAIL"] : []);
    const telemetry = computeTelemetry(evalCase);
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
      score: raw.score ?? (actualVerdict === "PASS" ? 100 : 0),
      failed_checks: failedChecks,
      check_details: [
        {
          code: `EXTERNAL_${version.toUpperCase()}`,
          passed: actualVerdict === "PASS",
          detail: raw.notes ?? `external scoreDelegationStream verdict=${actualVerdict}`,
        },
      ],
      comprehension: {
        overall_accuracy: actualVerdict === "PASS" ? 1 : 0,
        by_dimension: {
          original_goal: { dimension: "original_goal", total: 0, passed: 0, accuracy: 1 },
          risks: { dimension: "risks", total: 0, passed: 0, accuracy: 1 },
          decision: { dimension: "decision", total: 0, passed: 0, accuracy: 1 },
          next_action: { dimension: "next_action", total: 0, passed: 0, accuracy: 1 },
          actually_live: { dimension: "actually_live", total: 0, passed: 0, accuracy: 1 },
        },
      },
      telemetry,
    };
  };
}
