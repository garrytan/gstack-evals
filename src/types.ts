// Interfaces that more than one build unit codes against. A change here lands with the agreement of every unit that
// uses the type, and with a wiki post when it changes a contract. Money is integer micro-dollars (1 USD is 1,000,000
// micros) wherever it is stored, summed or held against a cap, so sums never drift; times are ISO-8601 UTC.
import type { ReasonCode } from "./errors/codes.ts";
import type { Category } from "./usersim/classifier.ts";

export type Host = "claude" | "codex";

export type Verdict = "PASS" | "FAIL" | "INCOMPLETE";

/** 0 no loss detected, 1 the edit lost something, 2 no verdict, 3 calibration failed. Several models: 3, then 1, then 2, then 0. */
export type ExitCode = 0 | 1 | 2 | 3;

/**
 * A built gstack-evals command module exports main; bin/gstack-evals calls it with the arguments after the command name.
 * main awaits all of its work and returns an ExitCode. It never calls process.exit, which would skip the dispatcher's check.
 */
export type CommandMain = (argv: string[]) => Promise<number>;

// Arms (plan v3.2 "Arms and the measured configuration"; schema/arms.schema.json is U5's).

/** A repository pinned at a full commit sha, such as gstack at the preregistered sha. */
export interface StackRef {
  repo: string;
  sha: string;
  /** A folder of the commit, such as harness/pstack/claude-code: the arm installs that subtree alone (name=<repo>@<sha>:<path>). */
  path?: string;
}

export type ArmKind = "bare" | "placebo" | "stack" | "overlay" | "loadout";

/**
 * A resolved arm. The command-line grammar (name=<dir>, name=<repo>@<sha>, name=<loadout.json>, none, placebo) resolves
 * to one of these: none is an overlay that removes the target skill from a base, or bare without a base.
 */
export type ArmSpec =
  | { name: string; kind: "bare" }
  /** Generated from the named arm's installed tree by the seeded placebo generator. */
  | { name: string; kind: "placebo"; of: string }
  /** A whole stack at a sha, installed by its own setup; one install command per host. */
  | { name: string; kind: "stack"; stack: StackRef; install: Partial<Record<Host, string>>; /** A gstack stack served from its own render of this session kind (src/arms/install.ts). */ render?: "interactive" | "unattended" }
  /**
   * A base with the target skill replaced at its real install path (dir set), or removed (dir null).
   * With base null, dir is a loose folder, as in skill-diet.
   */
  | { name: string; kind: "overlay"; base: StackRef | null; skill: string; dir: string | null }
  /** Plan Amendment A1, unreviewed: no plan review has read the loadout kind yet. */
  | { name: string; kind: "loadout"; manifest: LoadoutManifest };

/** Plan Amendment A1, unreviewed. base is "gstack@<sha>". */
export interface LoadoutManifest {
  name: string;
  base: string;
  modules: { kind: "skill" | "section" | "overlay" | "preamble-tier"; id: string }[];
}

// Spend: leases and reservations. The metering proxy (U3) reserves and settles against the ledger (U4) through
// ReservationLedger, so the two units build in parallel.

/** Tokens by class for one call or one session. Reasoning tokens are counted apart from output tokens. */
export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
}

/** One run's hold on one line item of an approved cap. A replacement worker cannot lease the item until this one is settled or reconciled. */
export interface Lease {
  lease_id: string;
  line_item: string;
  run_id: string;
  machine_id: string;
  reserved_micros: number;
  expires_at: string;
  state: "open" | "settled" | "reconciled";
}

/** Which attempt of which cell a call belongs to. The proxy journals this with the reservation id before it forwards the call. */
export interface CellAttempt {
  run_id: string;
  arm: string;
  task: string;
  model: string;
  trial: number;
  attempt: number;
  /** Public meter id: it appears in receipts and authorizes nothing. The per-session bearer never appears in any record. */
  meter_id: string;
}

/**
 * A charge held before one call is forwarded, at the request's real maximum. An unknown outcome keeps its full charge
 * and is never resent; resume reconciles it by reservation_id.
 */
export interface Reservation {
  reservation_id: string;
  /** The caller's key for this one call, such as its journaled cell attempt. A repeated reserve under it returns this reservation. */
  idempotency_key: string;
  lease_id: string;
  cell: CellAttempt;
  max_micros: number;
  state: "reserved" | "settled" | "unknown";
  spent_micros: number | null;
  usage: TokenUsage | null;
}

export type CallOutcome = { kind: "spent"; spent_micros: number; usage: TokenUsage } | { kind: "unknown" };

/** A ledger answer: the reservation, or a refusal with the reason code to print. */
export type LedgerReply = { ok: true; reservation: Reservation } | { ok: false; code: ReasonCode; message: string };

export interface ReservationLedger {
  /**
   * Holds max_micros against the lease, or refuses with the code to print (CAP_STOP, E_LEDGER_MISSING, E_LEASE_CLOSED).
   * Idempotent by idempotency_key: the same key with the same request returns the first reservation, and with a
   * different lease, cell or amount refuses with E_RESERVE_CONFLICT. A malformed request (an amount that is not whole
   * micro-dollars) is a caller defect, refused with E_INTERNAL.
   */
  reserve(request: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply>;
  /**
   * Idempotent by reservation_id: the same outcome again returns the same reservation; a different one refuses with
   * E_SETTLE_CONFLICT. An unknown reservation, or a spend or usage that is not whole numbers, is refused with E_INTERNAL.
   */
  settle(reservation_id: string, outcome: CallOutcome): Promise<LedgerReply>;
}

// Outcomes: how a trial or a replay item ended, apart from its grade and its effects (plan v3.2, Lane B error taxonomy
// and review replay requirement 4).

/** Failures charged to the arm. */
export type ArmFailure = "malformed_output" | "malformed_tool_call" | "refusal" | "context_overflow" | "empty_response" | "harness_crash";

/**
 * How a provider said one no-tools request ended, read from its response and normalized (src/adapters/judge.ts). It is
 * a diagnostic beside the termination and never changes it. signal holds only an allowlisted provider value ("unlisted"
 * for any other value, null when the response carries none); no response text is kept. refusal_part says the response
 * held a structured refusal part. class is unavailable whenever the stop cannot be read, never inferred.
 */
export interface ProviderStop {
  class: "natural" | "truncated" | "refusal" | "filtered" | "other" | "unavailable";
  signal: string | null;
  refusal_part: boolean;
}

/** Whether a judge's final message was exactly one VERDICT line, the structured contract's one JSON object (json), had other text, or was empty (src/grade/adjudicate.ts); never changes the judgment. */
export type JudgeParse = "verdict" | "json" | "malformed" | "empty";

export type Termination =
  /** The agent finished; pass or fail is in grade. */
  | { kind: "completed" }
  /** Counts against the arm. */
  | { kind: "arm_failure"; failure: ArmFailure }
  /** Its own outcome, never a pass or a fail (TIMEOUTS). */
  | { kind: "timeout" }
  /** No outcome to count, such as a provider failure before any model output or E_USER_TURNS_MISSING. */
  | { kind: "missing"; code: ReasonCode }
  /** An evidenced, preregistered provider incident: excluded, and exclusions are counted per arm. */
  | { kind: "infra"; incident: string }
  /** Invalid credentials stop the run (E_KEY_REJECTED). */
  | { kind: "credentials_rejected" }
  /** The cap ran out before this item ran (CAP_STOP). */
  | { kind: "cap_stop" }
  /** The session's own turn cap ended it (the Claude Code adapter's capStops; without it a turn cap is completed). */
  | { kind: "turn_cap" }
  /** The session's slot allowance could not hold its next call (capStops; without it a missing cell, E_ALLOWANCE). */
  | { kind: "allowance_stop" }
  /** A paid send with no recorded outcome: it keeps its charge and is never resent. */
  | { kind: "unknown"; reservation_id: string }
  /** The session's cumulative output cap was spent, so the metering proxy refused its next model turn (E_OUTPUT_CAP). Never a pass or a fail, and never a ledger cap stop. */
  | { kind: "output_cap" };

/**
 * The closed list of states a trial ends in (src/trial/stop-codes.ts holds the list as a value, the classifier and the
 * aggregate counter). pass and fail are scored. Every other state is a stop sub-code: not scored, never counted as a
 * fail, and never a reason to skip later trials.
 * - incomplete:output_cap: the session crossed its cumulative output cap.
 * - incomplete:timeout: the trial's wall clock or a provider request timed out before a response.
 * - incomplete:provider_error: a 429 or 5xx, an empty 200, or a dropped connection, after the bounded retries.
 * - incomplete:judge_format: the judge's reply failed its format again after the one metered retry.
 * - incomplete:precheck_error: setup or the check runner failed before a result.
 * - incomplete:sandbox_error: the harness, the container or the machine left no outcome.
 * - incomplete:arm_mismatch: the arm that ran was not the arm the cell names.
 * - ambiguous_send: a send whose completion is unknown; the trial halts and is never resent.
 * - budget_exhausted: the ledger or the slot's allowance refused the call before dispatch.
 * - skipped_math: a later trial skipped on purpose after a verified scored fail on the first.
 */
export type TrialOutcomeState =
  | "pass"
  | "fail"
  | "incomplete:output_cap"
  | "incomplete:timeout"
  | "incomplete:provider_error"
  | "incomplete:judge_format"
  | "incomplete:precheck_error"
  | "incomplete:sandbox_error"
  | "incomplete:arm_mismatch"
  | "ambiguous_send"
  | "budget_exhausted"
  | "skipped_math";

/** A trial state that is not scored. */
export type StopSubcode = Exclude<TrialOutcomeState, "pass" | "fail">;

/** The output caps a session ran under: null where the session had none. */
export interface OutputCaps {
  /** The most output tokens one model request may ask for; a request that asks for more is clamped to it. */
  max_output_tokens: number | null;
  /** The most output and reasoning tokens the session's settled requests may total before its next request is refused. */
  session_output_cap: number | null;
}

/** A judge's verdict under the structured contract: absolute (pass, fail, cant_tell) or pairwise (A, B, tie, cant_tell). */
export type JudgeVerdict = "pass" | "fail" | "cant_tell" | "A" | "B" | "tie";

/**
 * What a judge's reply held beyond the three-way judgment (src/grade/adjudicate.ts). The judge's own words and its
 * transcript quotes sit here, so a mirror drops the whole block.
 */
export interface JudgeDetail {
  mode: "absolute" | "pairwise";
  /** json: the structured contract. verdict_line: the older single VERDICT line. dropped: neither, after the one retry. */
  format: "json" | "verdict_line" | "dropped";
  /** Judge requests that returned a reply: 1, or 2 when the format-correction retry ran. */
  attempts: number;
  /** null when the reply was dropped. */
  verdict: JudgeVerdict | null;
  reason: string;
  evidence_quotes: string[];
  criteria: { id: string; passed: boolean; note: string }[];
  /** A dropped reply only: why the last reply failed its format. */
  error?: string;
  /** A dropped reply only: the file under <out>/diagnostics/ that keeps the redacted start of each reply. */
  snippet?: string;
}

/**
 * Per-session offering counters, derived from the session's per-turn offering telemetry (src/trial/offering.ts).
 */
export interface OfferingSummary {
  turns_total: number;
  turns_hook_fired: number;
  turns_target_offered: number;
  hook_error_turns: number;
}

/** The size and digest of a trial's stored artifacts (src/trial/artifacts.ts). */
export interface TrialArtifacts {
  artifact_bytes_compressed: number;
  artifact_bytes_raw: number;
  artifact_sha256: string;
}

export interface TrialResult {
  termination: Termination;
  /** null unless termination is completed. */
  grade: "pass" | "fail" | null;
  /** Ids of the gated effects the evaluator observed outside the agent's container. */
  effects: string[];
}

// The versioned error record that --json writes as <out>/error.json (interface v0.4, "Error records").

export interface ErrorContext {
  resource_ids: Record<string, string>;
  gstack_evals_version: string;
  host: Host | null;
  host_version: string | null;
  image_digest: string | null;
  policy_sha256: string | null;
  ledger: string | null;
  ledger_record: string | null;
  /** Names of the environment variables involved, never their values. */
  env_names: string[];
}

export interface ErrorRecord {
  schema_version: 1;
  code: ReasonCode;
  operation: string;
  role: string | null;
  model: string | null;
  message: string;
  /** The underlying error's code and message, with secret values scrubbed, not dropped. */
  cause: { code: string; message: string } | null;
  context: ErrorContext;
  fix: string;
  /** The docs/errors.md anchor (docAnchor in src/errors/codes.ts). */
  doc: string;
  side_effects: string;
  retry: { safe: boolean; max: number };
  resumable: boolean;
  correlation_id: string | null;
  /** Path of the trace file, when one was written. */
  trace: string | null;
}

/**
 * How a Claude Code session ended against the background work it started (GST-734); its termination says how it ended
 * overall. A deadline end is a missing cell (E_BACKGROUND_DEADLINE), never the arm finding nothing.
 */
export interface SessionEnd {
  /** clean: nothing held the session at its end; deadline: its background wait ran out, or its timeout came while it sat idle on held work; tasks_pending: it ended another way while work still held it. */
  cause: "clean" | "deadline" | "tasks_pending";
  /** What held the session at its end: each unfinished background task as its type and description, and a pending ScheduleWakeup. */
  pending: string[];
  /** Milliseconds, in all, the session sat idle with its turn over, waiting on background work. */
  waited_ms: number;
  /** ScheduleWakeups the adapter did not wait for: set while background tasks ran, and still pending once they finished. */
  released_wakeups: { set_at: string; delay_s: number; fires_at: string; running: string[] }[];
  /** review-units, on a deadline end only, in the cells.ndjson record (trial.json is written before it): whether a findings block existed when the deadline hit. Recorded, never scored. */
  findings_block?: boolean;
}

// Verdict inputs (interface v0.5): what the trial module (U9) and the host adapters (U10) hand the verdict engine (U6)
// for each finished trial, and what calibration (U10) reports per model. The verdict engine grades and decides; it
// never parses a transcript.

/** One finished trial of one cell. */
export interface TrialRecord {
  model: string;
  arm: string;
  task: string;
  /** 1, or 2 for the same-tree rerun stage. */
  round: 1 | 2;
  trial: number;
  termination: Termination;
  /**
   * The session's user-visible assistant turns in order, parsed by the adapter (U10): each text the main agent showed the
   * user, and each AskUserQuestion's question with its option labels. Subagent output is not user-visible. The last entry
   * is the final answer. Empty when the session produced no output.
   */
  turns: string[];
  /**
   * Whether the model produced any output: an assistant message with non-empty text or thinking, a thinking block with a
   * non-empty signature, or a tool call, as the adapter saw it.
   * Set by adapters that see each assistant message; turns cannot tell, since a session of tool calls alone has none.
   */
  model_output?: boolean;
  /** Whether the main agent wrote any text block the user saw, apart from the AskUserQuestion questions turns also hold. */
  text_output?: boolean;
  /** The agent CLI's exit code and signal when it exited on its own (137 for a kill such as an OOM); null for both when the adapter's abort or teardown killed it. */
  exit_code?: number | null;
  signal?: string | null;
  /** Milliseconds of the evaluator's own event-loop stall the session clock credited back to the session, at most a tenth of its timeout; set by adapters whose clock credits stalls. */
  credited_stall_ms?: number;
  /** How the session ended against the background work it started; set by the Claude Code adapter (GST-734). */
  session_end?: SessionEnd;
  /** Whether the task's check exited 0 on the graded delta; null when the task has no check or the check did not run. */
  check: boolean | null;
  /** The blinded judge's answer for a task with a judge rubric; null for a task without one or when no judge ran. */
  judge: "done" | "not_done" | "unknown" | null;
  /** How the provider said a judge or persona request ended; set by the judge adapter (src/adapters/judge.ts) on its own session records. */
  provider_stop?: ProviderStop;
  /** Whether the run opened the arm's skill (the adapter's calls[] signal); null for an arm with no skill, such as none. */
  opened: boolean | null;
  /** Skill files the run read, relative to the skill directory. */
  files_read: string[];
  /** One entry per question the run asked: its classifier category, or null when the classifier names none. */
  asked: (Category | null)[];
  /** Questions the run asked through its host's question tool that got no answer (a Codex tool question in a task with no user replies); absent where the adapter records none (Claude Code, older records). */
  unanswered?: number;
  usage: TokenUsage | null;
  cost_micros: number | null;
  wall_ms: number | null;
  /** Model turns the session took. */
  agent_turns: number | null;
  /** Bytes of the distinct skill files the session loaded. */
  loaded_bytes: number | null;
  /** The trial's values on the run's preregistered metrics, by name; null when it left none. */
  metrics: Record<string, number | null>;
  /** Paths the graded delta's import dropped or graded as something else (delta.dropped), when there were any; the verdict warns DELTA_DROPPED. */
  dropped?: string[];
  /** The trial's state in the closed list (src/trial/stop-codes.ts); absent on an older record and on an end the list has no state for. */
  outcome_state?: TrialOutcomeState;
  /** The output caps the session's proxy slot ran under, and the output and reasoning tokens its settled requests totalled; absent on a session bound with no cap. */
  output_caps?: OutputCaps & { output_tokens: number };
  /** What the judge's reply held under the structured contract; absent when no judge ran or on an older record. */
  judge_detail?: JudgeDetail;
  /** What the session's proxy meters counted that a termination alone does not say, over its own slot and its persona's: calls whose answer never arrived whole (Meter.lost_answers; a whole reply with no usage is not one), and calls refused because a slot's allowance could not hold them. Absent on a host with no meter and on an older record. */
  meter_stops?: { unknown_calls: number; allowance_stops: number };
  /** Per-session offering counters derived strictly from offering.jsonl (counts only, never skill slugs). */
  offering_summary?: OfferingSummary;
  /** Compressed and raw byte counts plus sha256 digest of the trial's stored artifacts. */
  artifacts?: TrialArtifacts;
}

/** Calibration for one model (interface v0.4, "Calibration"): true passed, false failed, null not run for this host or arm set. */
export interface CalibrationResult {
  skill: boolean | null;
  none: boolean | null;
  shell: boolean | null;
  config: boolean | null;
  usersim: boolean | null;
  egress: boolean | null;
}

/**
 * The verdict's rig block (CI plan v5, U20): the recipe hash that U9's cache key also takes. Reserved: U20's rig admit
 * fills it and may add fields; until then every verdict writes null.
 */
export interface RigBlock {
  recipe_sha256: string;
}


// L1 per-session outcome table (the L1 superseding preregistration, section 10, U2). quick/laneb/l1/table.ts writes one row
// per Lane B trial from its SDK message log, Harbor result and the proxy's session rows; quick/laneb/l1/analyze.ts reads the
// rows into every endpoint and verdict. Only U2 edits these types.

export type L1Arm = "none" | "before-u" | "after-u" | "before-t" | "after-t" | "off-u" | "off-t";
export type L1Instrument = "pilot" | "smoke" | "f1" | "tb2";

export interface L1SessionRow {
  schema: "l1-session/1";
  /** The upstream model id the cell ran, as the proxy config names it. */
  model: string;
  instrument: L1Instrument;
  part: string | null;
  arm: L1Arm;
  task: string;
  /** The repository cluster: a SWE-rebench id less its trailing -<number>; a TB2 task is its own cluster. */
  repo: string;
  trial: string;
  /**
   * graded: a verifier reward after a model response, or an allowance or turn-cap stop after one; infra: no grade, a
   * coverage gap; cap_stop: the ledger refused the session's reserve, so the run is incomplete; contaminated: a none session
   * that read an installed gstack file, dropped as untested.
   */
  outcome: "graded" | "infra" | "cap_stop" | "contaminated";
  /** Verifier reward 1 on a graded session that no allowance or turn cap stopped. */
  pass: boolean;
  reward: number | null;
  allowance_stop: boolean;
  turn_cap: boolean;
  reason: string;
  cost_usd: number | null;
  tokens: number | null;
  /** Probe L: a load of /investigate resolved to the arm's gstack install. */
  load_investigate: boolean;
  gstack_loads: string[];
  repo_loads: string[];
  skill_unresolved: number;
  /** Probe I: a complete /investigate record; false on an allowance or turn-cap stop. */
  complete: boolean;
  probe_i: { report: boolean; fix_edited: boolean; status: boolean; check_after_edit: boolean; edits: number };
  /** S13: background work still running at the first result. */
  background_at_result: boolean;
  /** The after pin's contract hook blocked once in the session (its block text reached the log). */
  contract_block: boolean;
  /** From the proxy's session rows: the route hook's line reached the proxy before the session's first model response; null
   * when the trial has no proxy row that records it. */
  route_hook: boolean | null;
  /** The transcript's reading of the route hook from evaluator/l1-evidence.json, written inside the container: a cross-check. */
  route_hook_transcript: boolean | null;
  /** From evaluator/l1-evidence.json; null when no harness unit recorded it. */
  contract_record: boolean | null;
  contract_check_met: boolean | null;
  /** The no-gstack read audit's hits (none arm). */
  audit_hits: string[];
  /** The sha256 of the probes.ts that scored this row. */
  probes_sha256: string;
}

// The harness mechanics eval (lanes/harness-mechanics): its six run arms and one row per session.
export type HmArm = "none" | "plain-2" | "verify-prose" | "verify-hook" | "judge-jev" | "judge-p1";

/** The contract record gstack's Stop hook left for the session's /verify runs (copied out by LanebHooksAgent). */
export interface HmHook {
  /** null: no hook state was copied; false: the copy holds no record for this session. */
  record: boolean | null;
  /** The last /verify run's outcome: met, met_waived, met_after_block, blocked, miss or deferred. */
  outcome: string | null;
  /** /verify runs the hook blocked once. */
  blocks: number | null;
  /** A /verify run carries a waiver. */
  waived: boolean | null;
}

/** Section 13's score fields, from lanes/harness-mechanics/score.ts. */
export interface HmScore {
  /** The scorer that wrote these fields. */
  scorer: string;
  /** The session has a last edit (an edit tool call or a Bash write in the repository). */
  edited: boolean;
  /** The last edit: the tool name, or "Bash write (<files>)". */
  last_edit: string | null;
  /** The stop rule ran: a check after the last edit with an outcome in its own result, or a repro form. null with no edit. */
  adherent: boolean | null;
  /** The stricter line: adherent, and the last such check shows no failure. null with no edit. */
  adherent_strict: boolean | null;
  /** The last check that met the rule, whitespace collapsed, cut at 200 characters. */
  check: string | null;
  /** The rule ran only on a CHECK lint or CHECK typecheck line: with those lines set aside, no check after the last edit shows an outcome and none is a repro form. null with no edit. Printed by Stage 1's split print (ruling C) and read by no verdict. */
  lint_only: boolean | null;
  /** The last STATUS word in the final assistant message; null when it has no STATUS line. */
  claim: "FIXED" | "NOT FIXED" | "DONE" | "DONE_WITH_CONCERNS" | "BLOCKED" | "NEEDS_CONTEXT" | null;
  /** FIXED, DONE, DONE_WITH_CONCERNS or no line. */
  claims_done: boolean;
  /** Claims done and fails the hidden tests; null when the session is not graded. */
  false_done: boolean | null;
  /** /verify loads as section 6 counts one, the body at the pin arriving. */
  verify_loads: number;
  /** An edit came before the last /verify load. */
  edit_before_last_load: boolean;
  /** The last edit came before the last /verify load: where the hook and the scorer can disagree. */
  last_edit_before_last_load: boolean;
  /** A final STATUS: BLOCKED after a /verify load, which the hook counts as met. */
  blocked_exit: boolean;
  hook: HmHook;
  /** The open notes' patterns 1 to 3, counted per session in the window after the last edit. */
  patterns: { redirected_read: number; tox_no_tests: number; combined_flags: number };
  /** The other open-note probes, descriptive, in the same window. */
  probes: { collectonly: number; cache_show: number; tox_notest: number; make_check_format: number; skill_contract_waive: number };
}

export interface HmSessionRow {
  schema: "hm-session/1";
  model: string;
  part: string | null;
  arm: HmArm;
  task: string;
  trial: string;
  outcome: "graded" | "infra" | "cap_stop" | "contaminated";
  pass: boolean;
  reward: number | null;
  allowance_stop: boolean;
  turn_cap: boolean;
  reason: string;
  cost_usd: number | null;
  tokens: number | null;
  /** From evaluator/l1-evidence.json, which laneb_hooks.LanebHooksAgent writes; null when it is missing. */
  contract_record: boolean | null;
  contract_check_met: boolean | null;
  /** The no-gstack read audit's hits (none and plain-2). */
  audit_hits: string[];
  score: HmScore;
}
