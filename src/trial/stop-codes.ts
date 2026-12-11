// Trial outcome states and stop sub-codes: the closed list a trial's end is filed under, the one classifier that files
// it, and the aggregate count a run publishes.
//
// A run used to report every unfinished trial under one opaque stop. Each trial now ends in exactly one state of
// TRIAL_OUTCOME_STATES (the type lives in src/types.ts). pass and fail are the two scored states. Every other state is
// a stop sub-code: the trial is not scored, never counts as a fail, and never lets a caller skip later trials.
//
// - outcomeState files one finished trial from its termination, its grade and whether its judge reply was dropped for
//   its format. Progress, the summary and resume all read this one function. It returns null for an end the closed list
//   has no state for: a valid judge answer of cant_tell, and a session's own turn cap. Those stay unscored and are never
//   pushed into a state that says something else.
// - permitsSkippedMath says whether a first trial lets a caller skip the rest of its cell: only a completed trial that
//   was graded fail does. A missing, unknown, capped or dropped first trial never does.
// - countStopSubcodes is the only path to a published count. It is a pure counter over the closed list: it reads each
//   record's state and nothing else, and a value outside the list is not counted and never echoed. Its output holds
//   sub-code names and whole numbers, so no task, arm, cell, file name, snippet or error text can reach a public log,
//   a mirror or stderr through it. A custody caller publishes that object once, at the run's end.
import type { ReasonCode } from "../errors/codes.ts";
import type { StopSubcode, Termination, TrialOutcomeState } from "../types.ts";

export type { StopSubcode, TrialOutcomeState } from "../types.ts";

export const TRIAL_OUTCOME_STATES = [
  "pass",
  "fail",
  "incomplete:output_cap",
  "incomplete:timeout",
  "incomplete:provider_error",
  "incomplete:judge_format",
  "incomplete:precheck_error",
  "incomplete:sandbox_error",
  "incomplete:arm_mismatch",
  "ambiguous_send",
  "budget_exhausted",
  "skipped_math",
] as const satisfies readonly TrialOutcomeState[];

/** Fails to compile when TRIAL_OUTCOME_STATES leaves out a member of the union in src/types.ts. */
const _everyState: TrialOutcomeState extends (typeof TRIAL_OUTCOME_STATES)[number] ? true : never = true;
void _everyState;

export const SCORED_STATES = ["pass", "fail"] as const;

/** Every state but pass and fail, in the list's order. */
export const STOP_SUBCODES = TRIAL_OUTCOME_STATES.filter((s): s is StopSubcode => s !== "pass" && s !== "fail");

const STATES: ReadonlySet<string> = new Set(TRIAL_OUTCOME_STATES);
const SUBCODES: ReadonlySet<string> = new Set(STOP_SUBCODES);

export const isTrialOutcomeState = (value: unknown): value is TrialOutcomeState => typeof value === "string" && STATES.has(value);
export const isStopSubcode = (value: unknown): value is StopSubcode => typeof value === "string" && SUBCODES.has(value);
export const isScored = (state: TrialOutcomeState | null | undefined): state is "pass" | "fail" => state === "pass" || state === "fail";

/** The reason code in src/errors/codes.ts that documents each stop sub-code (docs/errors.md). */
export const SUBCODE_REASON: Readonly<Record<StopSubcode, ReasonCode>> = {
  "incomplete:output_cap": "INCOMPLETE_OUTPUT_CAP",
  "incomplete:timeout": "INCOMPLETE_TIMEOUT",
  "incomplete:provider_error": "INCOMPLETE_PROVIDER_ERROR",
  "incomplete:judge_format": "INCOMPLETE_JUDGE_FORMAT",
  "incomplete:precheck_error": "INCOMPLETE_PRECHECK_ERROR",
  "incomplete:sandbox_error": "INCOMPLETE_SANDBOX_ERROR",
  "incomplete:arm_mismatch": "INCOMPLETE_ARM_MISMATCH",
  ambiguous_send: "AMBIGUOUS_SEND",
  budget_exhausted: "BUDGET_EXHAUSTED",
  skipped_math: "SKIPPED_MATH",
};

/** The grade a verdict engine gave a trial (src/skill-eval/verdict/grade.ts's Outcome), or none when no grader ran. */
export type GradeOutcome = "pass" | "fail" | "timeout" | "missing" | "unjudged" | "excluded";

export interface OutcomeInput {
  termination: Termination;
  /** The trial's grade; without one a completed trial has no state. */
  grade?: GradeOutcome | null;
  /** The judge's reply failed its format after the one retry, so the judgment was dropped. */
  judge_format_drop?: boolean;
  /** A completed trial whose check did not run (setup or the check runner failed before a result). */
  check_missing?: boolean;
  /** The caller skipped this trial on purpose after a first trial that permitsSkippedMath allowed. */
  skipped?: boolean;
  /** What the session's proxy meter counted (TrialRecord.meter_stops). Absent when no meter was read (a keyless host, an older record): the termination then decides alone. */
  meter?: { unknown_calls: number; allowance_stops: number };
}

/** The state a missing cell's reason code files it under. A code not listed here is a sandbox error: the harness, not the model or the provider, left no outcome. */
const MISSING_CODE_STATE: Partial<Record<ReasonCode, StopSubcode>> = {
  UPSTREAM: "incomplete:provider_error",
  E_KEY_REJECTED: "incomplete:provider_error",
  E_KEY_MISSING: "incomplete:provider_error",
  E_OUTPUT_CAP: "incomplete:output_cap",
  E_ALLOWANCE: "budget_exhausted",
  CAP_STOP: "budget_exhausted",
  E_LEASE_CLOSED: "budget_exhausted",
  E_TASKS_INVALID: "incomplete:precheck_error",
  E_VERIFIER: "incomplete:precheck_error",
  E_USER_TURNS_MISSING: "incomplete:precheck_error",
  E_BACKGROUND_DEADLINE: "incomplete:timeout",
  E_SESSION_SETTINGS: "incomplete:arm_mismatch",
};

/**
 * The one classifier: a finished trial's state, or null when the closed list has none for it (a valid judge answer of
 * cant_tell or unknown, a turn cap, or a completed trial nobody graded). Only a completed trial graded pass or fail, or
 * an arm failure (which the verdict engine scores as a fail), is scored.
 *
 * Two ends need the meter to be filed right. A session that ended on a provider or harness failure after the proxy
 * sent a call whose answer never arrived whole is an ambiguous send, whatever code the host reported: the call may
 * have been billed. A reply that arrived whole with no usage in it is not one. And E_ALLOWANCE is the proxy's code for every request it will not price (a model off the slot's list, a body
 * it cannot read, a route with no price row) as well as for a spent allowance, so it is budget_exhausted only when the
 * meter counted an allowance stop; a metered session with none is a sandbox error.
 */
export function outcomeState(o: OutcomeInput): TrialOutcomeState | null {
  if (o.skipped) return "skipped_math";
  const t = o.termination;
  switch (t.kind) {
    case "completed":
      if (o.judge_format_drop) return "incomplete:judge_format";
      if (o.grade === "pass" || o.grade === "fail") return o.grade;
      if (o.check_missing) return "incomplete:precheck_error";
      return null;
    case "arm_failure":
      return "fail";
    case "timeout":
      return "incomplete:timeout";
    case "output_cap":
      return "incomplete:output_cap";
    case "cap_stop":
    case "allowance_stop":
      return "budget_exhausted";
    case "unknown":
      return "ambiguous_send";
    case "infra":
      return lost(o) ? "ambiguous_send" : "incomplete:provider_error";
    case "credentials_rejected":
      return "incomplete:provider_error";
    case "missing": {
      if (t.code === "E_ALLOWANCE" && o.meter !== undefined && o.meter.allowance_stops === 0) return lost(o) ? "ambiguous_send" : "incomplete:sandbox_error";
      const state = MISSING_CODE_STATE[t.code] ?? "incomplete:sandbox_error";
      return lost(o) && (state === "incomplete:provider_error" || state === "incomplete:sandbox_error") ? "ambiguous_send" : state;
    }
    case "turn_cap":
      return null;
  }
}

/** Whether the session's meter counted a call whose answer never arrived whole. */
const lost = (o: OutcomeInput): boolean => (o.meter?.unknown_calls ?? 0) > 0;

/**
 * Whether the first trial of a cell lets a caller skip the cell's later trials (early stop on pass^k): only a trial that
 * completed and was graded fail. An arm failure scores as a fail but verified nothing, so it does not; nor does any
 * stop sub-code or an unscored end.
 */
export function permitsSkippedMath(first: { termination: Termination; state: TrialOutcomeState | null | undefined }): boolean {
  return first.termination.kind === "completed" && first.state === "fail";
}

/** What progress.json counts a finished trial as. Only a scored state is a pass or a fail; a timeout keeps its own count; every other end is a missing cell. */
export function progressOutcome(state: TrialOutcomeState | null | undefined): "pass" | "fail" | "timeout" | "missing" {
  if (state === "pass" || state === "fail") return state;
  return state === "incomplete:timeout" ? "timeout" : "missing";
}

export type StopSubcodeCounts = Partial<Record<StopSubcode, number>>;

/**
 * The run's aggregate: how many records ended in each stop sub-code, with only the sub-codes that occurred, in the
 * list's order. It reads outcome_state alone. A value that is not a stop sub-code (a scored state, null, or any other
 * string) is skipped, so the result can hold nothing but names from STOP_SUBCODES and whole numbers.
 */
export function countStopSubcodes(records: Iterable<{ outcome_state?: unknown }>): StopSubcodeCounts {
  const counts = new Map<StopSubcode, number>();
  for (const r of records) {
    const state = r?.outcome_state;
    if (isStopSubcode(state)) counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const out: StopSubcodeCounts = {};
  for (const code of STOP_SUBCODES) if (counts.has(code)) out[code] = counts.get(code)!;
  return out;
}

/** The one line a run prints for its aggregate, or null when no trial stopped: STOP_SUBCODES: {"incomplete:timeout":2}. Built from countStopSubcodes's output alone. */
export function stopSubcodesLine(counts: StopSubcodeCounts): string | null {
  const kept = STOP_SUBCODES.flatMap((code) => {
    const n = counts[code];
    return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? [[code, n] as const] : [];
  });
  return kept.length ? "STOP_SUBCODES: " + JSON.stringify(Object.fromEntries(kept)) : null;
}

export const INFRA_ERROR_KINDS = [
  "oom_killed",
  "container_crash",
  "sandbox_timeout",
  "network_proxy_error",
] as const;

export type InfraErrorKind = (typeof INFRA_ERROR_KINDS)[number];

export type FailureClass = "infra_error" | "model_failure" | "none";

const INFRA_KINDS: ReadonlySet<string> = new Set(INFRA_ERROR_KINDS);

export const isInfraErrorKind = (value: unknown): value is InfraErrorKind => typeof value === "string" && INFRA_KINDS.has(value);

export interface FailureClassificationInput {
  termination?: Termination;
  outcome_state?: TrialOutcomeState | null;
  grade?: GradeOutcome | null;
  exit_code?: number | null;
  signal?: string | null;
  /** True when container runtime metadata explicitly reports an OOM kill (for example Docker State.OOMKilled). */
  oom_killed?: boolean;
  /** True when the step or container was killed due to a wall-clock timeout. */
  timed_out?: boolean;
  /** Diagnostic error string from harness/sandbox execution. */
  error?: string | null;
  /** Diagnostic stderr from harness/sandbox execution. */
  stderr?: string | null;
  /** Which infrastructure phase produced this outcome, if any. */
  sandbox_step?: "setup" | "check" | "agent_container" | null;
}

export interface FailureClassification {
  failure_class: FailureClass;
  infra_error: InfraErrorKind | null;
  /** True only when the trial reflects a scored model failure rather than an infrastructure glitch or unscored stop. */
  counts_as_model_failure: boolean;
  reason: string;
}

const TIMEOUT_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["E_BACKGROUND_DEADLINE", "TIMEOUTS"]);
const NETWORK_PROXY_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  "UPSTREAM",
  "E_REAL_SANDBOX_EGRESS",
  "E_RM_PROXY_PREFLIGHT",
  "E_REPLAY_TRANSPORT",
]);
const CONTAINER_CRASH_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  "E_INFRA_FAILURE",
  "E_ISOLATION_UNSAFE",
  "E_IMAGE_STALE",
  "E_IMAGE_BUILD",
  "E_SANDBOX_HYGIENE",
  "E_REAL_TASK_DOCKER",
  "E_REAL_SANDBOX_SETUP",
  "E_UNIT_IMAGE",
  "E_DISK_LOW",
]);
const CREDENTIAL_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["E_KEY_REJECTED", "E_KEY_MISSING"]);
const CRASH_EXIT_CODES: ReadonlySet<number> = new Set([125, 134, 135, 139]);
const CRASH_SIGNALS: ReadonlySet<string> = new Set(["SIGSEGV", "SIGABRT", "SIGBUS"]);
const NETWORK_PROXY_RE = /ECONNREFUSED|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|socket hang up|metering proxy|proxy refused|network unreachable/i;
const CONTAINER_CRASH_RE = /could not start the agent container|could not seed the agent's RAM-backed home|cannot connect to the docker daemon|oci runtime|no such container|container died|container is not running/i;

/**
 * Classifies a trial or sandbox step outcome into infra_error, model_failure, or none.
 * Infrastructure failures (oom_killed, container_crash, sandbox_timeout, network_proxy_error)
 * are always separated from model_failure so infra glitches are never silently counted as model zero-scores.
 */
export function classifyFailure(input: FailureClassificationInput): FailureClassification {
  const t = input.termination;
  const diag = [input.error ?? "", input.stderr ?? ""].filter(Boolean).join("\n");
  const isTimeout =
    input.timed_out === true ||
    t?.kind === "timeout" ||
    input.outcome_state === "incomplete:timeout" ||
    (t?.kind === "missing" && TIMEOUT_CODES.has(t.code));

  if (input.oom_killed === true) {
    return { failure_class: "infra_error", infra_error: "oom_killed", counts_as_model_failure: false, reason: "container runtime reported OOMKilled" };
  }
  if (!isTimeout && input.exit_code === 137 && input.oom_killed !== false) {
    return { failure_class: "infra_error", infra_error: "oom_killed", counts_as_model_failure: false, reason: "process exited 137 (SIGKILL / OOM)" };
  }
  if (isTimeout) {
    return { failure_class: "infra_error", infra_error: "sandbox_timeout", counts_as_model_failure: false, reason: "sandbox or session timed out" };
  }

  const isCredentialError = t?.kind === "credentials_rejected" || (t?.kind === "missing" && CREDENTIAL_CODES.has(t.code));
  const nonCompletedOrInfraStep = t?.kind !== "completed" || input.sandbox_step != null;

  if (
    t?.kind === "infra" ||
    (t?.kind === "missing" && NETWORK_PROXY_CODES.has(t.code)) ||
    (!isCredentialError && input.outcome_state === "incomplete:provider_error") ||
    (nonCompletedOrInfraStep && diag.length > 0 && NETWORK_PROXY_RE.test(diag))
  ) {
    return { failure_class: "infra_error", infra_error: "network_proxy_error", counts_as_model_failure: false, reason: "network or metering proxy error" };
  }

  if (
    (t?.kind === "missing" && CONTAINER_CRASH_CODES.has(t.code)) ||
    input.outcome_state === "incomplete:sandbox_error" ||
    (input.sandbox_step === "agent_container" && ((input.exit_code !== undefined && input.exit_code !== null && input.exit_code !== 0) || diag.length > 0)) ||
    (nonCompletedOrInfraStep && typeof input.exit_code === "number" && CRASH_EXIT_CODES.has(input.exit_code)) ||
    (typeof input.signal === "string" && CRASH_SIGNALS.has(input.signal)) ||
    (nonCompletedOrInfraStep && diag.length > 0 && CONTAINER_CRASH_RE.test(diag))
  ) {
    return { failure_class: "infra_error", infra_error: "container_crash", counts_as_model_failure: false, reason: "container or sandbox runtime crash" };
  }

  if (
    input.outcome_state === "fail" ||
    t?.kind === "arm_failure" ||
    ((t === undefined || t.kind === "completed") && input.grade === "fail")
  ) {
    return { failure_class: "model_failure", infra_error: null, counts_as_model_failure: true, reason: "completed trial graded fail" };
  }

  return { failure_class: "none", infra_error: null, counts_as_model_failure: false, reason: "no failure recorded" };
}

/** Returns the classified InfraErrorKind, or null when the outcome is not an infrastructure failure. */
export function classifyInfraError(input: FailureClassificationInput): InfraErrorKind | null {
  return classifyFailure(input).infra_error;
}

export interface InfraNoiseSummary {
  total: number;
  scored_pass: number;
  scored_fail: number;
  infra_error_total: number;
  infra_errors: Partial<Record<InfraErrorKind, number>>;
  unscored_other: number;
  /** Fraction of all trials that ended in an infra_error (null when total is 0). */
  infra_error_rate: number | null;
  /** Fraction of scored trials (pass + fail, excluding infra_error) that failed (null when no scored trials). */
  model_failure_rate: number | null;
}

/**
 * Aggregates trial records while keeping infra_error counts and rates strictly separate from scored model_failure rates.
 * A record carrying a valid infra_error is never counted as a scored model pass or fail.
 */
export function summarizeInfraNoise(
  records: Iterable<{ outcome_state?: unknown; infra_error?: unknown; failure_class?: unknown }>,
): InfraNoiseSummary {
  let total = 0;
  let scoredPass = 0;
  let scoredFail = 0;
  let infraTotal = 0;
  let unscoredOther = 0;
  const infraCounts = new Map<InfraErrorKind, number>();

  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    total++;
    if (isInfraErrorKind(r.infra_error)) {
      infraTotal++;
      infraCounts.set(r.infra_error, (infraCounts.get(r.infra_error) ?? 0) + 1);
      continue;
    }
    if (r.failure_class === "infra_error") {
      infraTotal++;
      infraCounts.set("container_crash", (infraCounts.get("container_crash") ?? 0) + 1);
      continue;
    }
    if (r.outcome_state === "pass") {
      scoredPass++;
    } else if (r.outcome_state === "fail" || r.failure_class === "model_failure") {
      scoredFail++;
    } else {
      unscoredOther++;
    }
  }

  const infra_errors: Partial<Record<InfraErrorKind, number>> = {};
  for (const kind of INFRA_ERROR_KINDS) {
    const count = infraCounts.get(kind);
    if (count) infra_errors[kind] = count;
  }
  const scoredTotal = scoredPass + scoredFail;
  return {
    total,
    scored_pass: scoredPass,
    scored_fail: scoredFail,
    infra_error_total: infraTotal,
    infra_errors,
    unscored_other: unscoredOther,
    infra_error_rate: total > 0 ? infraTotal / total : null,
    model_failure_rate: scoredTotal > 0 ? scoredFail / scoredTotal : null,
  };
}

