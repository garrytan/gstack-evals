// Copyright (c) 2026 Garry Tan. MIT License.
// Reads what each runner's own result file says about the eval: whether it passed, and why not.

import type { EvalOutcome } from "./contract.ts";

const PASSED: Readonly<Record<string, readonly string[]>> = {
  "skill-eval": ["PASS"],
  "weekly-stable": ["GAIN", "NO_CHANGE"],
  "simplify-eval": ["PROCEED_TO_CALIBRATION"],
  "shipping-effectiveness": ["STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK", "AA_GATE_PASSED"],
};

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const texts = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && x.trim() !== "");

/** An eval passed only when its file says so in every part this runner reports. A verdict nobody knows is not a pass. */
export function readEvalOutcome(runner: string, result: unknown): EvalOutcome {
  const data = object(result);
  let verdict: unknown = data.verdict, reasons: string[] = [], parts: Array<[string, unknown]> = [];
  if (runner === "skill-eval") {
    reasons = texts(data.reasons);
    if (verdict === "PASS") parts = Object.entries(object(Array.isArray(data.models) ? { ...data.models } : data.models)).map(([k, v]) => [texts(object(v).model)[0] ?? k, object(v).verdict]);
  } else if (runner === "weekly-stable") {
    reasons = [...texts(data.incomplete_reason), ...texts(data.flags)];
    parts = Object.entries({ ...object(data.model_verdicts), ...object(data.advisory_models) }).map(([k, v]) => [k, object(v).verdict]);
  } else if (runner === "simplify-eval") {
    const evaluation = object(data.evaluation);
    verdict = evaluation.verdict;
    reasons = [...texts(evaluation.integrity_failures), ...texts(evaluation.stop_reasons)];
  } else if (runner === "shipping-effectiveness") {
    const gates = object(data.gates);
    verdict = gates.automated_verdict ?? (data.gate3_passed === true ? "AA_GATE_PASSED" : data.gate3_passed === false ? "AA_GATE_FAILED" : undefined);
    const crashed = object(data.partial_crash).crashed_trials;
    reasons = [...texts(gates.hold_reasons), ...texts(data.aborted_early_reason), ...(data.partial_crash ? [`${Array.isArray(crashed) ? crashed.length : "some"} trial(s) crashed`] : [])];
  }
  const known = PASSED[runner] ?? [];
  const failedParts = parts.filter(([, v]) => v !== undefined && !known.includes(String(v)));
  const stopped = runner === "shipping-effectiveness" && Boolean(texts(data.aborted_early_reason).length || data.partial_crash);
  return {
    passed: typeof verdict === "string" && known.includes(verdict) && failedParts.length === 0 && !stopped,
    verdict: typeof verdict === "string" && verdict !== "" ? verdict : "without a verdict this reader knows",
    subject: texts(object(data.effective).skill)[0] ?? "unknown",
    reasons: [...new Set([...reasons, ...failedParts.map(([name, v]) => `${name} ${String(v)}`)])],
  };
}
