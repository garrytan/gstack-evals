// Copyright (c) 2026 Garry Tan. MIT License.
// Whether an eval passed. The runner decides and hands its decision over with the record. Its result file is only a check
// on that decision, so a status nobody planned for can never read as a pass.

import { sanitizeUntrustedText, type EvalOutcome, type EvalState, type PendingReference, type ReceiptOutcome, type RunDiscoveryRecord, type RunnerDecision } from "./contract.ts";

const PASSED: Readonly<Record<string, readonly string[]>> = {
  "skill-eval": ["PASS"],
  "weekly-stable": ["GAIN", "NO_CHANGE"],
  "simplify-eval": ["PROCEED_TO_CALIBRATION"],
  // No Stage-0 verdict is here: a person still has to check its sessions
  "shipping-effectiveness": ["AA_GATE_PASSED"],
};

/** The runners that record. */
export const RUNNERS: readonly string[] = Object.keys(PASSED);

/** Every verdict word a runner can write. No word means two things, so the runner is not part of the key. */
export const EVAL_STATES: Readonly<Record<string, EvalState>> = {
  PASS: "passed",
  GAIN: "passed",
  NO_CHANGE: "passed",
  PROCEED_TO_CALIBRATION: "passed",
  AA_GATE_PASSED: "passed",
  FAIL: "failed",
  REGRESSION: "failed",
  AA_GATE_FAILED: "failed",
  HOLD: "held",
  STAGE0_STOP_HOLD: "held",
  STAGE0_V2_STOP_HOLD: "held",
  STAGE0_V3_STOP_HOLD: "held",
  INCOMPLETE: "undecided",
  INVALID_STAGE0: "undecided",
  STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK: "undecided",
  STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK: "undecided",
  STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK: "undecided",
};

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const NO_VERDICT = "without a verdict this reader knows", NO_DECISION = "without a recorded decision";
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
    verdict: verdict ?? NO_VERDICT,
    subject: texts(object(data.effective).skill)[0] ?? "unknown",
    reasons: [...new Set([...reasons, ...failedParts.map(([name, v]) => `${name} ${texts(v)[0] ?? "has no verdict"}`)])],
  };
}

const wellFormed = (d: RunnerDecision | undefined) => (typeof d?.verdict === "string" && Array.isArray(d.reasons) ? d : undefined);
const stated = (o: { passed: boolean; verdict: string }): string => `${o.verdict} (${o.passed === true ? "passed" : "not passed"})`;

/**
 * A pass whose result another record says did not pass. It takes that record's verdict if it is a known word, and none
 * of its text, which may be for other readers.
 */
export function withEarlierFailure(decision: RunnerDecision, earlier: string | null | undefined): RunnerDecision {
  // A damaged decision is no pass already
  if (!wellFormed(decision)) return decision;
  const word = earlier && Object.hasOwn(EVAL_STATES, earlier) ? ` ${earlier}` : "";
  return { ...decision, passed: false, reasons: [...decision.reasons, `earlier-record${word}: the same result was recorded as one that did not pass`] };
}

/**
 * What recording the same result again adds to its waiting record. A record whose scope somebody named shows its text, so
 * it takes only the known verdict word of a decision recorded without one.
 */
export function addedDecision(kept: Pick<PendingReference, "scope_source">, again: Pick<PendingReference, "scope_source" | "decision">): RunnerDecision | undefined {
  const d = again.decision;
  if (!d || kept.scope_source !== "set" || again.scope_source === "set") return d;
  return { passed: d.passed, verdict: Object.hasOwn(EVAL_STATES, d.verdict) ? d.verdict : NO_VERDICT, reasons: [] };
}

/** The outcome a receipt reports: a pass needs the runner's own recorded decision and a result file that agrees with it. */
export function settleEvalOutcome(runner: string, result: unknown, recorded: RunnerDecision | undefined): EvalOutcome {
  const decision = wellFormed(recorded);
  const file = readEvalOutcome(runner, result, decision);
  if (!decision) {
    return file.passed ? { ...file, passed: false, verdict: NO_DECISION, reasons: [`its result file says ${file.verdict}, but the runner recorded no decision`] } : file;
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

/**
 * The verdict fields every receipt and weekly entry carry. When the word is a pass and the eval did not pass, the state is
 * the worst one among the parts its reasons name, each written as "<model> <VERDICT>", or unknown when no part explains it.
 */
export function verdictFields(verdict: string | null | undefined, eval_passed: boolean | null = null, reasons: readonly string[] = []): { eval_state: EvalState; eval_verdict: string | null } {
  const eval_verdict = !verdict || verdict === NO_VERDICT || verdict === NO_DECISION ? null : sanitizeUntrustedText(verdict);
  const stateOf = (word: string | null | undefined): EvalState => (word && Object.hasOwn(EVAL_STATES, word) ? EVAL_STATES[word]! : "unknown");
  const eval_state = stateOf(eval_verdict);
  if (eval_state !== "passed" || eval_passed !== false) return { eval_state, eval_verdict };
  const parts = reasons.map((r) => stateOf(/^\S+ ([A-Z0-9_]+)(?=:|$)/.exec(r)?.[1]));
  return { eval_state: (["failed", "held", "undecided"] as const).find((s) => parts.includes(s)) ?? "unknown", eval_verdict };
}

/** The same fields for a run whose result file nobody can read or has read yet. */
export function recordedVerdictFields(runner: string, recorded: RunnerDecision | undefined): ReturnType<typeof verdictFields> {
  return verdictFields(recordedVerdict(recorded), recordedFailure(runner, recorded) === null, wellFormed(recorded)?.reasons);
}

export const recordedVerdict = (recorded: RunnerDecision | undefined): string | null => wellFormed(recorded)?.verdict ?? null;

/** For a run whose result file nobody can read or has read yet: null only when its runner recorded a pass, by a verdict known to be one. */
export function recordedFailure(runner: string, recorded: RunnerDecision | undefined): string | null {
  const decision = wellFormed(recorded);
  if (!decision) return evalNotPassedLine({ verdict: NO_DECISION, reasons: ["the runner recorded no decision"] });
  if (decision.passed !== true) return evalNotPassedLine(decision);
  return PASSED[runner]?.includes(decision.verdict) ? null : evalNotPassedLine({ verdict: decision.verdict, reasons: [...decision.reasons, "the runner recorded a pass, but this verdict is not known to be one"] });
}

/** Why a receipt holds no evidence: what was not read. */
export function missingEvidence(record: Pick<RunDiscoveryRecord, "evidence_gaps"> | null): string {
  return record?.evidence_gaps.filter((g) => !g.startsWith("cost_not_checked: ")).join("; ") || "no trial was read";
}
