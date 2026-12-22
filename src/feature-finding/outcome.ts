// Copyright (c) 2026 Garry Tan. MIT License.
// Whether an eval passed. The runner decides and hands its decision over with the record. Its result file is only a check
// on that decision, so a status nobody planned for can never read as a pass.

import { sanitizeUntrustedText, type EvalOutcome, type ReceiptOutcome, type RunDiscoveryRecord, type RunnerDecision } from "./contract.ts";

const PASSED: Readonly<Record<string, readonly string[]>> = {
  "skill-eval": ["PASS"],
  "weekly-stable": ["GAIN", "NO_CHANGE"],
  "simplify-eval": ["PROCEED_TO_CALIBRATION"],
  // No Stage-0 verdict is here: a person still has to check its sessions
  "shipping-effectiveness": ["AA_GATE_PASSED"],
};

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const texts = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && x.trim() !== "");

/** What a result file says by itself. It passed only when the file says so in every part this runner reports. */
export function readEvalOutcome(runner: string, result: unknown, decision?: RunnerDecision): EvalOutcome {
  const data = object(result);
  let verdicts: unknown[] = [data.verdict], reasons: string[] = [], parts: Array<[string, unknown]> = [], stopped = false;
  if (runner === "skill-eval") {
    reasons = texts(data.reasons);
    if (data.verdict === "PASS") parts = Object.entries(object(Array.isArray(data.models) ? { ...data.models } : data.models)).map(([k, v]) => [texts(object(v).model)[0] ?? k, object(v).verdict]);
    stopped = data.exit_code !== undefined && data.exit_code !== 0;
    if (stopped && data.verdict === "PASS") reasons.push("exit code " + String(data.exit_code));
  } else if (runner === "weekly-stable") {
    reasons = [...texts(data.incomplete_reason), ...texts(data.flags)];
    parts = Object.entries({ ...object(data.model_verdicts), ...object(data.advisory_models) }).map(([k, v]) => [k, object(v).verdict]);
  } else if (runner === "simplify-eval") {
    const evaluation = object(data.evaluation);
    verdicts = [evaluation.verdict];
    reasons = [...texts(evaluation.integrity_failures), ...texts(evaluation.stop_reasons)];
  } else if (runner === "shipping-effectiveness") {
    const gates = object(data.gates);
    verdicts = [gates.automated_verdict, gates.v2_verdict, gates.v3_verdict, data.gate3_passed === true ? "AA_GATE_PASSED" : data.gate3_passed === false ? "AA_GATE_FAILED" : undefined];
    const crashed = object(data.partial_crash).crashed_trials;
    reasons = [...texts(gates.hold_reasons), ...texts(data.aborted_early_reason), ...(data.partial_crash ? [`${Array.isArray(crashed) ? crashed.length : "some"} trial(s) crashed`] : [])];
    stopped = texts(data.aborted_early_reason).length > 0 || Boolean(data.partial_crash);
  }
  // Stage 0 writes one verdict per task set, and only the runner knows which set ran
  const written = verdicts.flatMap(texts), verdict = written.find((v) => v === decision?.verdict) ?? written[0];
  const known = PASSED[runner] ?? [];
  const failedParts = parts.filter(([, v]) => typeof v !== "string" || !known.includes(v));
  return {
    passed: verdict !== undefined && known.includes(verdict) && failedParts.length === 0 && !stopped,
    verdict: verdict ?? "without a verdict this reader knows",
    subject: texts(object(data.effective).skill)[0] ?? "unknown",
    reasons: [...new Set([...reasons, ...failedParts.map(([name, v]) => `${name} ${texts(v)[0] ?? "has no verdict"}`)])],
  };
}

const wellFormed = (d: RunnerDecision | undefined) => (typeof d?.verdict === "string" && Array.isArray(d.reasons) ? d : undefined);
const stated = (o: { passed: boolean; verdict: string }): string => `${o.verdict} (${o.passed === true ? "passed" : "not passed"})`;

/** The outcome a receipt reports: a pass needs the runner's own recorded decision and a result file that agrees with it. */
export function settleEvalOutcome(runner: string, result: unknown, recorded: RunnerDecision | undefined): EvalOutcome {
  const decision = wellFormed(recorded);
  const file = readEvalOutcome(runner, result, decision);
  if (!decision) {
    return file.passed ? { ...file, passed: false, verdict: "without a recorded decision", reasons: [`its result file says ${file.verdict}, but the runner recorded no decision`] } : file;
  }
  const agrees = (decision.passed === true) === file.passed && decision.verdict === file.verdict;
  return {
    passed: decision.passed === true && agrees,
    verdict: decision.verdict,
    subject: file.subject,
    reasons: agrees ? decision.reasons : [...decision.reasons, `the runner and its result file disagree: the runner said ${stated(decision)}, the file says ${[stated(file), ...file.reasons].join("; ")}`],
  };
}

/**
 * The one answer a receipt or the weekly summary gives for a run. eval_passed is null when nobody recorded the eval's
 * verdict, as in a Stage 1 directory, so such a run can never claim that nothing was found.
 */
export function receiptOutcome(eval_passed: boolean | null, record: Pick<RunDiscoveryRecord, "findings" | "urgent_flags" | "coverage"> | null): ReceiptOutcome {
  if (eval_passed === false) return "evaluation_failed";
  if (record && record.findings.length + record.urgent_flags.length > 0) return "findings";
  return eval_passed === true && record?.coverage.status === "true_zero" ? "no_findings" : "no_evidence";
}

/** The line that says an eval did not pass, and why. */
export function evalNotPassedLine(o: { verdict: string; reasons: readonly string[] }): string {
  return sanitizeUntrustedText(`eval_not_passed: the eval ended ${o.verdict}: ${o.reasons.join("; ") || "no reason given"}`, 8_000);
}

/** For a run whose result file nobody can read or has read yet: null only when its runner recorded a pass. */
export function recordedFailure(recorded: RunnerDecision | undefined): string | null {
  const decision = wellFormed(recorded);
  return decision?.passed === true ? null : evalNotPassedLine(decision ?? { verdict: "without a recorded decision", reasons: ["the runner recorded no decision"] });
}
