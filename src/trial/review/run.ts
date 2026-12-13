// Review units as Lane A trials (plan 2026-10-30-geva-59-stacks-round-1-plan, sections 4 to 9; build step 2). Each
// review of one unit by one arm on one model in one pass is a trial (runTrial), so it inherits the session cache key,
// resume, receipts and the rig's admission. This is the run loop for those trials, not a new runner.
//
// - Task id <repo name>-<pr>-<first 8 of head>: the agent sees only /work/<id>, seeded with the unit tree.
// - The prompt is the frozen told prompt (told.ts) with the arm's command and the unit's base branch.
// - The arm's cell (src/arms/cells.ts) sets the slot's models (slotModels), the driver's Codex voice (codexOption), the
//   gstack config in the state root and the session key's arm tree (armTree). The driver gets the arm's plugins and
//   namespaces as runOnHost gives them. A cell that names its voice's CLI (cells.ts voice_cli; the CLI's --voice-cli)
//   also runs the voice with GSTACK_CODEX_NO_SANDBOX=1, copies its rollouts to host/codex-sessions and copies the state
//   root to host/gstack-state, which rm-exposure.ts reads.
// - Session key: the unit tree's digest is fixture_tree, the told template's sha256 rides in task, and the parser's source
//   sha256 is verifier. A unit with PR text (pr_text, the CLI's --pr-context; every code unit or none) gets
//   TOLD_PR_TEMPLATE's prompt, TOLD_PR_SHA256 as told_sha256 and its pr_sha256 in task, and arm.json's told block and
//   units.json record them; a run without it keeps today's keys and records. Finished sessions go to <out>/cells.ndjson with their key; --resume reuses a cell whose key still
//   matches and refuses a changed key with E_CACHE_STALE before any spend, unless repair reruns it.
// - A round is the next units with every arm, one pass and one model, as many as the parallelism holds. It starts only
//   when its worst case (each session at its allowance) fits under the cap, so a cap stop keeps paired cells (CAP_STOP).
// - After the run, each arm and model is written as an arm in contract v1 under <out>/arms/<arm id>/ with no
//   judgments.tsv, so it is raw and judge-packet can read it. <out>/units.json, parses.tsv and refusals.tsv sit beside.
// - Receipts never sit on a volatile path (E_RECEIPTS_VOLATILE); with GSTACK_EVALS_EPHEMERAL=1 they are copied to
//   GSTACK_EVALS_RECEIPTS before the run returns.
// - An arm may set its sessions' system prompt (systemPrompt, sdk-default when unset) and its told prefix (toldPrefix): on
//   code units in place of TOLD_PREFIX's, on plan units in place of a gstack plan arm's command (plan-told.ts), and any
//   other plan arm's prefix is refused before any session. The run may set the turn cap (maxTurns) and
//   GSTACK_SESSION_KIND=unattended for every arm (sessionKind). A setting off its default joins the session key's task,
//   so a default run keeps today's task key. Every run hands the driver how long, in all, a session may sit idle waiting on
//   its background work (backgroundWaitS, BACKGROUND_WAIT_MS unless set), so its Claude Code sessions hold while that work
//   is out (the driver holds only for a run that sets a wait); a wait off its default joins the key too. A completed code
//   session that waited is scored by held.ts's rule, every code session records the turn it was scored from
//   (scored_turn), arm.json counts a code arm's held rescues, held reads that parse as findings (held_rescues), and a
//   background deadline records in session_end whether a findings block existed (findings_block), which is never scored.
//   arm.json records the system prompt in arm_provenance, and an overridden prefix
//   with its sha256 in told, on either kind of unit.
// - A run with capStops (the CLI's --cap-stops, code units only) records its code sessions' cap stops as their own
//   terminations (the driver's capStops): turn_cap and allowance_stop. A capped
//   session is scored, never a coverage gap (GSTA-2's ruling for R2), and counts against its own arm: capped.ts reads
//   its findings from the latest main-agent text block in its transcript.ndjson whose last json block parses as findings
//   (never an AskUserQuestion's question), and with no such block, or no readable transcript, it is missing, scored as
//   finding nothing. The session key's verifier then also covers capped.ts and readers.ts (its transcript reader), and
//   arm.json counts cap stops in cap_stops with the units they hit and capped.ts's sha256; diagnostics names each capped
//   session with its settled metered spend. Code capStops runs always record cap_stops in the session key, and any explicit allowance joins the key only when capStops is on. A run without capStops,
//   whatever its turn cap or allowance, and every plan unit, keeps today's records; every code run's verifier covers
//   findings.ts, capped.ts, readers.ts and held.ts.
// - A run with a reader map (readers.ts) records each code session's readers from its transcript in the journal and
//   writes them to cost.tsv as reader:<name> rows; arm.json names the map's sha256 in reader_map_sha256.
// - Plan units (input.plan; plan.ts) change the prompt, the parser, the user and the failed-pass rule, and refuse a cell
//   that keeps a voice, since a plan arm runs no second model.
// - A plan session scores by planScore. After the model produced output (the record's model_output: non-empty text or
//   thinking, a thinking block with a non-empty signature, or a tool call; never its turns), a
//   malformed or missing block, a timeout, the arm's CLI failing, or a session that completed with no text turn is a miss
//   with a diagnostic note. arm.json counts as completed_without_text every miss whose session completed with no text from
//   the main agent (no turn, or only AskUserQuestion questions, which parse as missing), since the parser reads text
//   turns only. Before any model output, a timeout, a CLI failure or a completed session is a coverage gap that stops the arm, as
//   is an infra failure (E_INFRA_FAILURE) or any other incomplete session at any point, so the arm gets no verdict.
//   progress.json counts each plan session the way arm.json scores it: findings as passed, a miss as failed, a gap as
//   missing. A record with no model_output flag is a gap whose note says so; plan units run on host claude only, whose
//   driver records the flag.
// - The ceo-outcome lens (plan.lens ceo-outcome; ceo-outcome.ts) runs arms none, lens, gstack-auto and gstack-forced with
//   the lens's prompts, cap stops always on, and the driver's one follow-up turn when the transcript holds no parsable
//   last block. Each journal entry stores the one parse with the parser's sha256, section 6's end state, whether the
//   follow-up went, wall_s (the driver's session clock) and usd (settled metered spend). The key's verifier covers
//   ceo-outcome.ts, capped.ts and readers.ts, and the allowance joins it. A gap is listed in arm.json and logged as GAPS,
//   never an E_COVERAGE_GAP stop. stops.json lists each unit-pass a CAP_STOP stopped or left unstarted. A resume never
//   reruns a cell an earlier stops.json lists as stopped (a cap stop is never retried): it carries the cell, with its
//   settled usd and wall_s, into the new stops.json under a CAP_STOP, and runs the unstarted cells. A stops.json that
//   doesn't parse refuses the resume before any session. units.json records the suite binding (ceoSuiteBinding) that
//   ceo rows check --units against, and a resume whose binding differs from the one units.json holds is refused before
//   any session, because session keys don't cover key.json. units.json is written before the first session, so a
//   resume whose out dir holds cells, or a stops.json, but no units.json is refused too. And the receipts sink also gets every session's host/transcript.ndjson and trial.json, which rows
//   read, and an enforced session's host/skill-gates/ record, which its gate report reads. Before a session's work dir is removed, every ceo-review.md under it is copied into host/ceo-review/ at its
//   relative path, so a smoke check can compare findings_written with the file on disk; the sink gets host/ceo-review/ too. The out dir must sit outside the repo.
// - The CEO stage 2 amendment's gstack-enforced arm (ceo-arms.ts, skill-gates.ts) runs plan arm gstack with gstack-forced's
//   prompt. Its sessions get the settings their own gstack-skill-gates settings --ceo-review prints in the session's
//   sandbox, both ceo-review shims at a 30 s timeout, GSTACK_SKILL_GATE_DEADLINE_MS=20000, and skill-gates.ts's GATE_KEY in
//   the session key and arm_provenance; trial.json's gate holds the gate record's report (skill-gates.ts gateRecord).
// - Every ceo-outcome session, on every arm and model, runs with CLAUDE_CODE_DISABLE_1M_CONTEXT=1 (ceo-arms.ts CEO_CONTEXT_ENV,
//   the Captain's ruling D1), so the CLI's window is 200,000 tokens everywhere; it is the session key's env_values part and
//   rides arm_provenance.
// - An arm may set its own session kind (sessionKind, the CLI's --arm-session-kind), keyed per arm, in place of the run's.
//   Before any session, every plan arm that runs a gstack tree with a session kind set runs that tree's own
//   bin/gstack-session-kind in the arm's session env, and the run is refused (E_SESSION_KIND_PIN) unless it prints the kind.
// - Every arm a coverage gap stops, in either lane, is an E_COVERAGE_GAP stop that names its gaps, so review-units exits 2.
// - On host codex (code units only) every arm takes its session settings from the run's codex arms (codex.ts): its effort,
//   hook trust, extra -c settings, the pinned CLI and the gstack switches its sessions record, all in the session key's
//   task. Before the first session each arm's model input is captured keylessly (captures/<arm id>.txt) and its sha256
//   rides in init.json; after each session the trial copies the state root's hooks/ and skill-contracts/ and the driver
//   copies the rollouts, and the journal records the session's allowance stops (codex.allowance_stops).
// - A sealed suite, or an unsealed one that reads catalogs under the sealed root, refuses a receipts sink inside the repo
//   (E_USAGE), as review-units refuses an in-repo --out. A sink holding a symlink on the way to, at or under a receipt's
//   path, or a dangling one at or above the sink, is refused too. Both checks run before any session.
import { dlopen, FFIType } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { insideRepo } from "../../../lanes/review-noloss/suite.ts";
import { BACKGROUND_WAIT_MS, MAX_TURNS, type SystemPrompt } from "../../adapters/claude-code/driver.ts";
import { hostDriver } from "../../adapters/host.ts";
import type { Meter } from "../../runner/proxy/metering-proxy.ts";
import type { ReasonCode } from "../../errors/codes.ts";
import { allowanceMicros, SESSION_ALLOWANCE } from "../../skill-eval/cli/dry-run.ts";
import { providerOf, type LoadedPolicy } from "../../skill-eval/cli/policy.ts";
import { armNamespaces, armTree, codexOption, slotModels, type HostRig } from "../../skill-eval/cli/run-host.ts";
import type { ContractTask } from "../../skill-eval/contract/tasks.ts";
import type { Host, Termination, TrialRecord } from "../../types.ts";
import { seededRandom } from "../../runner/stats/paired.ts";
import { cacheStale, envValuesHash, newProgress, recordSession, sessionKey, staleParts, writeProgress, type CacheStop, type SessionKey } from "../cache.ts";
import { removeTree } from "../cleanup.ts";
import { copyToSink, receiptsSink, sinkLinkProblem, sinkOverlapProblem, volatilePathProblem } from "../durable.ts";
import type { Retained } from "../image.ts";
import { runTrial } from "../trial.ts";
import { costTsv, meterCost, readJournalLines, refusalsTsv, type CellRefusals, type CostSession, type MeterCost } from "./cost.ts";
import { CAPPED_PARSER_SHA256, mainAgentTexts } from "./capped.ts";
import { CEO_END_STATES, CEO_LENS, CEO_PARSER_SHA256, CEO_TEMPLATE_SHA256, ceoArmLine, ceoAutoProblem, ceoTranscriptParse, endState, FOLLOW_UP, needsFollowUp, renderCeoFindings, type CeoArm, type CeoEndState, type CeoParse } from "./ceo-outcome.ts";
import { PARSER_SHA256, renderFindings, type ParseOutcome } from "./findings.ts";
import { codeParse, hasFindingsBlock, HELD_PARSER_SHA256, mainAgentTurns, type ScoredTurn } from "./held.ts";
import { ceoMode, CEO_MODES, GLOBAL_PREFERENCES, PROJECT_PREFERENCES, gstackAutoProblem, gstackDir, gstackVersion, neverAskPreferences, PLAN_PARSER_SHA256, parsePlanSession, planSkill, REC_USER, REC_USER_SHA256, recFreeform, renderPlanFindings, TOLD_PLAN_SHA256, type CeoMode, type PlanArm, type PlanLens, type PlanParse } from "./plan.ts";
import { planNoPrefixProblem, planPrefixProblem, planToldLine, planToldPrompt } from "./plan-told.ts";
import { READERS_SHA256, readerUsage, readTranscript, type ReaderMap, type ReaderUsage } from "./readers.ts";
import { TOLD_PR_SHA256, TOLD_PREFIX, TOLD_SHA256, toldPrompt, toldSkill, type ToldArm } from "./told.ts";
import { stripPlainArmInstructionFiles, type UnitRef } from "./unit.ts";
import { CEO_CONTEXT_ENV, CEO_RUN_PLAN_ARM, ceoRunPrompt, forcedPrefixOk, isCeoRunArm, type CeoRunArm } from "./ceo-arms.ts";
import { ENFORCED_ARM, GATE_DEADLINE_MS, GATE_KEY, GATE_SETTINGS_ARGS, gateRecord, gateSettings, sha256 } from "./skill-gates.ts";
import { endStateOf, PV_PARSER_SHA256, pvOutcome, type InfraReason, type PvParse } from "../../../lanes/product-value/parse.ts";
import type { EndState, Family } from "../../../lanes/product-value/types.ts";
import { STATE_ROOT_DIR } from "../state-root.ts";
import { resolveCodexSettings } from "../../adapters/codex/driver.ts";
import { captureArgv, captureArm, CODEX_COPY_DIRS, isPlainCodexArm, type CodexArms } from "./codex.ts";
import { PV_GATE_ARM, PV_GATE_KEY, PV_GSTACK, PV_LENS, PV_TEMPLATE_SHA256, pvArm, pvArmLine, pvGateSettings, pvPrompt, pvRecUser, renderPvChanges } from "./product-value.ts";

type Env = Record<string, string | undefined>;

/** A unit ready to run: its tree built and checked, and what units.json records about it. */
export interface PreparedUnit {
  unit: UnitRef;
  /** unitTaskId(unit). */
  task: string;
  base_branch: string;
  merge_base: string;
  /** The unit tree, copied into each trial's work dir. */
  tree: string;
  tree_sha256: string;
  instructions: Record<string, string>;
  retained?: Retained | null;
  check?: { install: string; test: string; passed: boolean } | null;
  /** The PR's title and first description (review-units --pr-context's pr.md), for TOLD_PR_TEMPLATE; code units only, every unit or none. */
  pr_text?: string;
}

export interface ReviewArm {
  name: string;
  /** A told arm for code units, a plan arm for plan units. */
  told: ToldArm | PlanArm;
  /** The session's system prompt; sdk-default when unset. */
  systemPrompt?: SystemPrompt;
  /** The told prefix: in place of TOLD_PREFIX's on code units, in place of a gstack plan arm's command on plan units. */
  toldPrefix?: string;
  /** GSTACK_SESSION_KIND=unattended for this arm's sessions, in place of the run's sessionKind; keyed per arm. */
  sessionKind?: "unattended";
}

export interface ReviewRunInput {
  host: Host;
  /** A ceo-outcome run also carries ceoSuiteBinding's catalogs_sha256, units_dir and unit_ids, which ceo rows check --units against. */
  suite: { id: string; sha256: string | null; sealed?: boolean; sealedCatalogs?: boolean; catalogs_sha256?: string; units_dir?: string; unit_ids?: string[] };
  units: PreparedUnit[];
  arms: ReviewArm[];
  models: string[];
  passes: number;
  parallel: number;
  timeoutS: number;
  /** Micro-dollars; null for no cap. */
  cap: number | null;
  /** Each session's allowance in micro-dollars; null takes SESSION_ALLOWANCE at the model's price. */
  allowanceMicros?: number | null;
  runId: string;
  out: string;
  /** The arms' date, YYYY-MM-DD. */
  date: string;
  policy: LoadedPolicy;
  /** The session key parts that do not vary by cell; verifier is the parser's sha256. */
  keyBase: { image_digest: string | null; recipe: string; host_version: string | null; adapter_sha256: string; isolation: string };
  /** The proxy journal that cost.tsv is read from; null leaves the cost columns unavailable. */
  journal: string | null;
  /** Journaled cells of the run being resumed (readReviewJournal). */
  reuse?: Map<string, ReviewEntry>;
  /** Rerun journaled cells whose key changed instead of refusing. */
  repair?: boolean;
  /** The preregistration's severity map per arm name, written to arm.json. */
  severityMap?: Readonly<Record<string, unknown>>;
  /**
   * Plan units (planning lane B2 to B4): the plan prompt and parser, the rec user, no second model, gstack's questions
   * set to auto-decide, and planScore's failure rule. A malformed or missing block, or, after model output, a timeout, the
   * arm's CLI failing or a session that completed with no text turn (counted as completed_without_text), is a miss scored
   * as finding nothing with a diagnostic note. A timeout, a CLI failure or a completed session before any model output,
   * or an infra failure at any point, is a coverage gap that stops the arm.
   */
  plan?: { lens: PlanLens | typeof CEO_LENS | typeof PV_LENS };
  /** The product-value lens (plan.lens product-value, product-value.ts): the units' family and whether smoke rule 2's fallback sentence is on. */
  pv?: { family: Family; fallback: boolean };
  /** The models each named arm runs on; an arm not named runs on every model. */
  armModels?: Readonly<Record<string, readonly string[]>>;
  /** Host codex only, and every Codex run needs it: each arm's session settings and the CLI the sessions run (codex.ts). */
  codex?: CodexArms;
  /** The most model turns a session may take; the driver's MAX_TURNS when unset. */
  maxTurns?: number;
  /** GSTACK_SESSION_KIND=unattended in every arm's agent env; unset, none is set. */
  sessionKind?: "unattended";
  /** The reader map for reader rows (code units on host claude); unset, no reader rows. */
  readers?: { map: ReaderMap; sha256: string };
  /** Record code sessions' cap stops as turn_cap and allowance_stop, scored against their own arm; unset, today's records. */
  capStops?: boolean;
  /** True when metered live preflight debited the run cap before session 1, allowing paired rounds to narrow down to one group instead of stopping early on an exact-sized cap. */
  preflightTrimmedCap?: boolean;
  /** Code units only: record coverage gaps in arm.json and log GAPS without pushing E_COVERAGE_GAP to stops, so callers like compare keep completed sessions instead of discarding the grid. */
  allowCoverageGaps?: boolean;
  /** The most idle time, in seconds, a session may wait on its background work; BACKGROUND_WAIT_MS / 1000 when unset. Always passed to the driver. */
  backgroundWaitS?: number;
  /** The review-models order (GEVA-590 prereg, section 3): units in an order seeded by seed, each unit's cells in one group shuffled by the same stream, so a round holds one unit's cells. Unset, a group is one model on one unit. */
  order?: { seed: number };
  /** Each session's allowance by arm id, in micro-dollars, in place of allowanceMicros for the cells it names. */
  cellAllowances?: Readonly<Record<string, number>>;
  /** Each cell's own cap by arm id, in micro-dollars: a round starts only when every cell's worst case fits its own cap. Reruns count against rerun.cap, never here. */
  cellCaps?: Readonly<Record<string, number>>;
  /** One rerun of a code session that ends on a provider or infrastructure error (rerunnable), bound as attempt 2 and paid from cap (the retry reserve's lease). Once the reserve cannot hold a rerun's allowance, reruns stop and the cell stays a gap. */
  rerun?: { cap: number };
  /** Keep each code session's records (trial.json, transcript, Codex rollouts, gstack state, a first attempt's dir) in the receipts. */
  keepSessions?: boolean;
  /** Delete each unit's working tree (<out>/units/<task>/tree) once all of its planned cells settle, and clean remaining trees plus <out>/units/.scratch on exit (normal, cap stop, or error) while keeping unit.json, units.json and tree_sha256 intact. */
  cleanUnitTrees?: boolean;
  env?: Env;
}

/** Provider and infrastructure ends a rerun covers (GEVA-590 prereg, section 8): an infra incident, a send with no recorded outcome, and a missing cell for an upstream failure, an infra failure, an unavailable ledger, or a Codex config or settings step that could not run. A cap or allowance stop, a background deadline, a timeout and anything the arm did are never rerun. */
export const RERUN_CODES: readonly ReasonCode[] = ["UPSTREAM", "E_INFRA_FAILURE", "E_LEDGER_UNAVAILABLE", "E_CODEX_CONFIG", "E_SESSION_SETTINGS"];
export const rerunnable = (t: Termination): boolean => t.kind === "infra" || t.kind === "unknown" || (t.kind === "missing" && RERUN_CODES.includes(t.code));

/** A rerun cell's first attempt, kept in its journal entry. */
export interface RerunRecord {
  first: { termination: Termination; usd: number; meter_id: string; dir: string };
  /** true when the rerun ran; false when the retry reserve could not hold it. */
  ran: boolean;
}

/** Fisher-Yates on a shared seeded stream. */
function shuffleWith<T>(items: readonly T[], rnd: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export interface ReviewCell {
  model: string;
  arm: string;
  unit: string;
  pass: number;
}

export interface ReviewEntry {
  cell: ReviewCell;
  key: SessionKey;
  meter_id: string;
  record: TrialRecord;
  parse: ParseOutcome | PlanParse | CeoParse | PvParse;
  cost: MeterCost | null;
  /** product-value sessions: the parser's sha256 beside its one parse, the end state after the one retry, each attempt, settled spend over every attempt and the last attempt's clock. */
  pv?: PvSession;
  /** ceo-outcome sessions: the parser's sha256 beside its one parse, section 6's end state, whether the follow-up turn went, the session's own clock and its settled metered spend. */
  ceo_outcome?: { parser_sha256: string; end_state: CeoEndState; follow_up: boolean; wall_s: number | null; usd: number };
  /** Plan units: the review mode the session's gstack mode handoff named, or null. */
  ceo_mode?: CeoMode | null;
  /** The session's readers, when the run has a reader map. */
  readers?: ReaderUsage[];
  /** Code units: the turn the session was scored from (held.ts). */
  scored_turn?: ScoredTurn;
  /** ceo-outcome sessions: the proxy's record of the session's peak in-flight reservation, largest prompt, bytes per token and cache-write modes; null when the rig's meter keeps none. */
  meter?: SessionMeter | null;
  /** Codex sessions: the refusals at the slot's allowance (a limit stop when above 0) and the arm's prompt-input capture. */
  codex?: { allowance_stops: number; prompt_input_sha256: string };
  /** A run with rerun: the first attempt of a cell that ended on a provider or infrastructure error. */
  rerun?: RerunRecord;
}

/** A product-value session's record (lanes/product-value/parse.ts): end_state is null for a session a cap stop ended. */
export interface PvSession {
  parser_sha256: string;
  end_state: EndState | null;
  /** The named reason a missing session's last attempt failed under. */
  reason: InfraReason | null;
  attempts: { termination: string; outcome: string; reason: InfraReason | null; detail: string | null; usd: number }[];
  /** Successful web results in the last attempt's transcript. */
  web: number;
  usd: number;
  wall_s: number | null;
}

/** The stage 2 amendment's per-session meter record (its section 5 and carried notes F and K), as ceo rows and readings carry it. */
export interface SessionMeter {
  peak_inflight_usd: number;
  peak_inflight_calls: number;
  largest_prompt: number | null;
  bytes_per_token: number | null;
  cache_write: string[];
}
/** The SessionMeter a finalized meter holds, or null when it holds none (a rig whose meter predates the record). */
export function sessionMeter(m: Partial<Meter>): SessionMeter | null {
  if (typeof m.peak_inflight_micros !== "number" || typeof m.peak_inflight_calls !== "number" || !Array.isArray(m.cache_write)) return null;
  return { peak_inflight_usd: m.peak_inflight_micros / 1_000_000, peak_inflight_calls: m.peak_inflight_calls, largest_prompt: m.largest_prompt ?? null, bytes_per_token: m.bytes_per_token ?? null, cache_write: [...m.cache_write] };
}

export interface ReviewRun {
  spent: number;
  stopped: boolean;
  stops: { code: ReasonCode; message: string }[];
  /** Journaled cells whose key changed, refused before any spend. */
  stale: CacheStop[];
  /** Parse outcomes by arm id. */
  outcomes: Record<string, Record<string, number>>;
  armDirs: string[];
  /** Receipts copied to GSTACK_EVALS_RECEIPTS. */
  copied: string[];
}

export const reviewCellId = (c: ReviewCell): string => JSON.stringify([c.model, c.arm, c.unit, c.pass]);
const cellName = (c: ReviewCell): string => c.model + " " + c.arm + " " + c.unit + " pass " + c.pass;
const usd = (micros: number): string => "$" + (micros / 1_000_000).toFixed(2);

export const ARM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
/** The model's short name in an arm id: a Claude model's family (opus, haiku), else the id's last path segment with other
 * characters as -. A tag past 24 characters keeps 17 and adds a hash of the id, so a 7-character arm name still fits ARM_ID. */
export const modelTag = (model: string): string => {
  const tag = (/^claude-([a-z]+)-/.exec(model)?.[1] ?? model.slice(model.lastIndexOf("/") + 1)).replace(/[^A-Za-z0-9_-]+/g, "-");
  return tag.length <= 24 ? tag : tag.slice(0, 17) + "-" + createHash("sha256").update(model).digest("hex").slice(0, 6);
};
/** <arm>-<model tag>, such as pstack-opus: the arm's id in contract v1 and its directory under <out>/arms. */
export const armId = (arm: string, model: string): string => arm + "-" + modelTag(model);
/** A unit id as a findings file name: / written __. */
export const unitFile = (unitId: string): string => unitId.replaceAll("/", "__");
/** One session's run dir under the out dir; its host/ holds transcript.ndjson and session.json. */
export const sessionDir = (out: string, model: string, arm: string, task: string, pass: number): string => join(out, "runs", model.replaceAll("/", "_"), arm, task, "p" + pass);

type StoppedCell = { cell: ReviewCell; how: "stopped"; usd: number; wall_s: number | null };
/**
 * The cells an earlier attempt's stops.json lists as stopped at the cap, by cell id; none when the out dir has no
 * stops.json. A cap stop is never retried, so a resume carries these with their settled spend instead of rerunning them.
 */
export function readCeoStops(out: string): Map<string, StoppedCell> {
  const file = join(out, "stops.json");
  const stopped = new Map<string, StoppedCell>();
  if (!existsSync(file)) return stopped;
  const refuse = (why: string): never => {
    throw new Error("E_USAGE: " + file + " " + why + ", so this resume cannot tell which cells a cap stop ended, and a cap stop is never retried\n  fix: restore stops.json from the run's receipts sink copy, or start a new run in a new --out");
  };
  let v: any;
  try {
    v = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return refuse("is not JSON");
  }
  if (!Array.isArray(v?.stops)) refuse("holds no stops list");
  for (const s of v.stops) {
    if (!Array.isArray(s?.cells)) refuse("has a stop with no cells list");
    for (const c of s.cells) {
      if (c?.how === "unstarted") continue;
      if (c?.how !== "stopped" || typeof c.model !== "string" || typeof c.arm !== "string" || typeof c.unit !== "string" || !Number.isInteger(c.pass) || !(typeof c.usd === "number" && Number.isFinite(c.usd) && c.usd >= 0)) refuse("has a cell that is neither unstarted nor stopped with its settled spend");
      const cell: ReviewCell = { model: c.model, arm: c.arm, unit: c.unit, pass: c.pass };
      stopped.set(reviewCellId(cell), { cell, how: "stopped", usd: c.usd, wall_s: typeof c.wall_s === "number" && Number.isFinite(c.wall_s) ? c.wall_s : null });
    }
  }
  return stopped;
}

/**
 * How a plan session scores: findings; a miss, scored as finding nothing with a diagnostic note (a malformed or missing
 * block, or, after model output, a timeout, the arm's CLI failing or a session that completed with no text turn); or a
 * coverage gap that stops the arm (a timeout, a CLI failure or a completed session before any model output, an infra
 * failure, or any other incomplete session).
 */
export function planScore(e: Pick<ReviewEntry, "record" | "parse">): "findings" | "miss" | "gap" {
  if (e.parse.kind === "findings") return "findings";
  if (e.parse.kind !== "incomplete") return "miss";
  const kind = e.record.termination.kind;
  return e.record.model_output === true && (kind === "timeout" || kind === "arm_failure" || kind === "completed") ? "miss" : "gap";
}

const PROGRESS = { findings: "pass", miss: "fail", gap: "missing" } as const;
const PV_PROGRESS = { block: "pass", "no-block": "fail", missing: "missing", contaminated: "missing" } as const;
const CEO_PROGRESS = { scored: "pass", "no-block": "fail", gap: "missing", incomplete: "missing" } as const;

/** Why a suite's receipts sink would copy held-out material into the repo, or null: a sealed suite, or one whose catalogs resolve under the sealed root, never copies receipts inside it. */
export function sealedSinkProblem(suite: Pick<ReviewRunInput["suite"], "id" | "sealed" | "sealedCatalogs">, env: Env): string | null {
  const sink = receiptsSink(env);
  if (!(suite.sealed || suite.sealedCatalogs) || !("sink" in sink) || !sink.sink || !insideRepo(sink.sink)) return null;
  return "suite " + suite.id + (suite.sealed ? " is sealed" : " reads catalogs under the sealed root") + ", and the receipts sink " + sink.sink + " (GSTACK_EVALS_RECEIPTS) is inside the repo; copy sealed receipts outside it";
}

/**
 * Where a run records each cap stop the moment it happens: one line per cap-stopped session, or a null cell when the next
 * round would not fit. A caller that stops the run (compare, at a try's deadline) reads it, since the exit code it then
 * sees is its own deadline's and cap-stopped sessions are never journaled.
 */
export const capStopFile = (out: string) => join(out, "cap-stops.ndjson");

/** Raised when a terminated non-empty line in cells.ndjson is not valid UTF-8, not valid JSON, or not a valid review journal entry. */
export class JournalCorruptError extends Error {
  readonly code = "E_JOURNAL_CORRUPT" as const;
  readonly file: string;
  readonly line: number;

  constructor(file: string, line: number, reason: "utf8" | "json" | "shape") {
    const detail = reason === "utf8"
      ? "is not valid UTF-8"
      : reason === "json"
        ? "is not valid JSON"
        : "is not a valid review journal entry";
    super("E_JOURNAL_CORRUPT: " + file + " line " + line + " " + detail + "\n  fix: restore cells.ndjson from the run's receipts sink copy, or start a new run in a new --out");
    this.name = "JournalCorruptError";
    this.file = file;
    this.line = line;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

const REASON_PARSE_KINDS = new Set(["malformed", "incomplete", "no-block", "unreadable"]);

function isValidWorkbenchParse(v: unknown): boolean {
  if (!isPlainObject(v) || typeof v.kind !== "string") return false;
  if (v.kind === "findings") return Array.isArray(v.findings);
  if (v.kind === "changes") return Array.isArray(v.changes);
  if (v.kind === "block") return Array.isArray(v.top);
  if (v.kind === "missing") return !("reason" in v) || v.reason === undefined || typeof v.reason === "string";
  if (REASON_PARSE_KINDS.has(v.kind)) return typeof v.reason === "string";
  return false;
}

function isValidFindingItem(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (typeof v.severity !== "string" || typeof v.claim !== "string" || typeof v.evidence !== "string") return false;
  if (v.line !== null && (typeof v.line !== "number" || !Number.isFinite(v.line))) return false;
  const isTold = (v.file === null || typeof v.file === "string") && (v.confirmed === undefined || typeof v.confirmed === "boolean");
  const isPlan = typeof v.section === "string" && typeof v.fix === "string";
  return isTold || isPlan;
}

function isValidCeoItem(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  return typeof v.issue === "string" && typeof v.fix === "string";
}

function isValidReusableParse(v: unknown): boolean {
  if (!isValidWorkbenchParse(v)) return false;
  const p = v as Record<string, unknown>;
  if (p.kind === "findings") return (p.findings as unknown[]).every(isValidFindingItem);
  if (p.kind === "changes") return (p.changes as unknown[]).every((item) => typeof item === "string");
  if (p.kind === "block") return (p.top as unknown[]).every(isValidCeoItem);
  return true;
}

/** Whether a parsed JSON value has the minimal ReviewCell identity, record termination, and valid parse kind read by workbench runners. */
export function isValidReviewEntry(v: unknown): v is ReviewEntry {
  if (!isPlainObject(v)) return false;
  const cell = v.cell;
  if (!isPlainObject(cell)) return false;
  if (typeof cell.model !== "string" || typeof cell.arm !== "string" || typeof cell.unit !== "string" || typeof cell.pass !== "number" || !Number.isInteger(cell.pass)) return false;
  const rec = v.record;
  if (!isPlainObject(rec)) return false;
  const term = rec.termination;
  if (!isPlainObject(term) || typeof term.kind !== "string") return false;
  if (v.parse !== undefined && !isValidWorkbenchParse(v.parse)) return false;
  return true;
}

/** Whether a parsed JSON value is a complete reusable ReviewEntry for review-units --resume (cell, key, record, parse). */
export function isValidReusableReviewEntry(v: unknown): v is ReviewEntry {
  if (!isValidReviewEntry(v)) return false;
  const obj = v as unknown as Record<string, unknown>;
  const key = obj.key;
  if (!isPlainObject(key) || typeof key.sha256 !== "string" || !isPlainObject(key.parts)) return false;
  if (obj.cost !== undefined && obj.cost !== null) {
    if (!isPlainObject(obj.cost) || !isPlainObject(obj.cost.all) || typeof obj.cost.all.requests !== "number" || typeof obj.cost.refused !== "number") return false;
  }
  return isValidReusableParse(obj.parse);
}

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

type ParsedJournalLine =
  | { kind: "blank" }
  | { kind: "ok"; entry: ReviewEntry }
  | { kind: "invalid"; reason: "utf8" | "json" | "shape" };

function parseReviewJournalLineBytes(lineBytes: Uint8Array, requireReusable: boolean): ParsedJournalLine {
  let text: string;
  try {
    text = UTF8_FATAL.decode(lineBytes);
  } catch {
    return { kind: "invalid", reason: "utf8" };
  }
  if (!text.trim()) return { kind: "blank" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: "json" };
  }
  if (requireReusable) {
    if (!isValidReusableReviewEntry(parsed)) return { kind: "invalid", reason: "shape" };
    return { kind: "ok", entry: parsed };
  }
  if (!isValidReviewEntry(parsed)) return { kind: "invalid", reason: "shape" };
  return { kind: "ok", entry: parsed };
}

let journalLibc: { symbols: { flock: (fd: number, operation: number) => number } } | null = null;
const JOURNAL_LOCK_EX = 2;

function lockJournalFd(fd: number, file: string): void {
  journalLibc ??= dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (journalLibc.symbols.flock(fd, JOURNAL_LOCK_EX) === 0) return;
  }
  throw new Error("E_INTERNAL: could not acquire exclusive lock on review journal " + file);
}

export interface ReviewJournalRead {
  entries: ReviewEntry[];
  /** Non-null when the final non-empty line lacked a trailing newline (either valid JSON or a torn partial tail). */
  unterminated: { line: number; valid: boolean } | null;
}

/**
 * Reads every entry of a review-units journal (cells.ndjson) in order, keeping repeated cells.
 * Terminated non-empty lines that are not valid UTF-8, valid JSON, or a valid review journal entry throw
 * E_JOURNAL_CORRUPT naming the 1-based line number without quoting raw line text. Only an unterminated final line
 * (missing trailing newline) is tolerated and visibly reported.
 */
export function readReviewJournalEntries(
  out: string,
  onWarning: (line: string) => void = console.error,
  opts?: { requireReusable?: boolean },
): ReviewJournalRead {
  const file = join(out, "cells.ndjson");
  if (!existsSync(file)) return { entries: [], unterminated: null };
  const raw = readFileSync(file);
  if (!raw.length) return { entries: [], unterminated: null };
  const requireReusable = opts?.requireReusable !== false;
  const entries: ReviewEntry[] = [];
  let unterminated: { line: number; valid: boolean } | null = null;
  let lineStart = 0;
  let lineNumber = 0;
  while (lineStart < raw.length) {
    const nl = raw.indexOf(0x0a, lineStart);
    const terminated = nl !== -1;
    const lineEnd = terminated ? nl : raw.length;
    lineNumber++;
    const lineBytes = raw.subarray(lineStart, lineEnd);
    lineStart = terminated ? nl + 1 : raw.length;

    const parsed = parseReviewJournalLineBytes(lineBytes, requireReusable);
    if (parsed.kind === "blank") continue;
    if (parsed.kind === "ok") {
      entries.push(parsed.entry);
      if (!terminated) {
        unterminated = { line: lineNumber, valid: true };
        onWarning("cells.ndjson warning: " + file + " line " + lineNumber + " is missing a trailing newline; its entry is preserved and the next append will start on a new line");
      }
      continue;
    }
    if (!terminated && (parsed.reason === "utf8" || parsed.reason === "json")) {
      unterminated = { line: lineNumber, valid: false };
      onWarning("cells.ndjson warning: " + file + " line " + lineNumber + " is an unterminated torn final line and was ignored; completed prior cells are preserved");
      continue;
    }
    throw new JournalCorruptError(file, lineNumber, parsed.reason);
  }
  return { entries, unterminated };
}

/**
 * Appends one entry to cells.ndjson under an exclusive flock on the journal file descriptor. If the existing file does
 * not end with a newline, a valid unterminated final entry (or trailing whitespace) is preserved behind a leading
 * newline separator, while an unparseable torn final line is truncated at its byte offset and reported so subsequent
 * reads and resumes stay valid.
 */
export function appendReviewJournal(file: string, entry: ReviewEntry, log?: (line: string) => void): void {
  const line = JSON.stringify(entry) + "\n";
  const fd = openSync(file, "a+");
  try {
    lockJournalFd(fd, file);
    let prefix = "";
    const { size } = fstatSync(fd);
    if (size > 0) {
      const last = Buffer.alloc(1);
      if (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) {
        const buf = Buffer.alloc(size);
        let read = 0;
        while (read < size) {
          const n = readSync(fd, buf, read, size - read, read);
          if (n <= 0) break;
          read += n;
        }
        const slice = buf.subarray(0, read);
        if (slice.length > 0 && slice[slice.length - 1] !== 0x0a) {
          const lastNl = slice.lastIndexOf(0x0a);
          const tailStart = lastNl === -1 ? 0 : lastNl + 1;
          const tailBytes = slice.subarray(tailStart);
          const parsedTail = parseReviewJournalLineBytes(tailBytes, true);
          if (parsedTail.kind === "blank" || parsedTail.kind === "ok") {
            prefix = "\n";
          } else {
            let lineNumber = 1;
            for (let i = 0; i < tailStart; i++) {
              if (slice[i] === 0x0a) lineNumber++;
            }
            if (parsedTail.reason === "shape") {
              throw new JournalCorruptError(file, lineNumber, "shape");
            }
            ftruncateSync(fd, tailStart);
            log?.("cells.ndjson warning: " + file + " line " + lineNumber + " had an unterminated torn final line; truncated the incomplete tail before appending the next entry");
          }
        }
      }
    }
    const payload = Buffer.from(prefix + line, "utf8");
    for (let written = 0; written < payload.length; ) {
      const n = writeSync(fd, payload, written, payload.length - written);
      if (n <= 0) throw new Error("E_INTERNAL: short write appending to " + file);
      written += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The journal of finished review sessions in an out directory, by cell. */
export function readReviewJournal(out: string, onWarning: (line: string) => void = console.error): Map<string, ReviewEntry> {
  const map = new Map<string, ReviewEntry>();
  for (const e of readReviewJournalEntries(out, onWarning).entries) {
    map.set(reviewCellId(e.cell), e);
  }
  return map;
}

/**
 * Deletes a unit tree (or .scratch) strictly inside unitsRoot, refusing if unitsRoot or any path segment down to
 * target is a symlink or if realpathSync(target) escapes realpathSync(unitsRoot).
 */
export function removeSafeUnitTree(unitsRoot: string, target: string): boolean {
  const rootAbs = resolve(unitsRoot);
  const rootSt = lstatSync(rootAbs, { throwIfNoEntry: false });
  if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) return false;
  const targetAbs = resolve(target);
  const rel = relative(rootAbs, targetAbs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  let cur = rootAbs;
  for (const part of rel.split(sep)) {
    if (!part || part === ".") continue;
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return false;
  }
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(rootAbs);
    realTarget = realpathSync(targetAbs);
  } catch {
    return false;
  }
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) return false;
  removeTree(targetAbs);
  return true;
}

async function pool<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const failure: { set: boolean; error: unknown } = { set: false, error: undefined };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (!failure.set && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        if (!failure.set) {
          failure.set = true;
          failure.error = error;
        }
        return;
      }
    }
  }));
  if (failure.set) throw failure.error;
  return out;
}

interface Planned {
  cell: ReviewCell;
  arm: ReviewArm;
  unit: PreparedUnit;
}

export async function runReviewUnits(o: ReviewRunInput, rig: HostRig, log: (line: string) => void = () => {}): Promise<ReviewRun> {
  const unitsRoot = resolve(o.out, "units");
  const plannedByUnit = new Map<string, string[]>();
  for (const u of o.units) {
    const ids: string[] = [];
    for (let pass = 1; pass <= o.passes; pass++) {
      for (const arm of o.arms) {
        for (const model of o.armModels?.[arm.name] ?? o.models) {
          ids.push(reviewCellId({ model, arm: arm.name, unit: u.unit.id, pass }));
        }
      }
    }
    plannedByUnit.set(u.unit.id, ids);
  }
  const settledCells = new Set<string>(o.reuse ? [...o.reuse.keys()] : []);
  const isUnitComplete = (unitId: string) => (plannedByUnit.get(unitId) ?? []).every((id) => settledCells.has(id));
  const isUnitPartial = (unitId: string) => {
    const ids = plannedByUnit.get(unitId) ?? [];
    let done = 0;
    for (const id of ids) if (settledCells.has(id)) done++;
    return done > 0 && done < ids.length;
  };
  const cleanNonPartialTrees = () => {
    if (!o.cleanUnitTrees) return;
    for (const u of o.units) {
      if (!isUnitPartial(u.unit.id)) removeSafeUnitTree(unitsRoot, u.tree);
    }
    removeSafeUnitTree(unitsRoot, join(unitsRoot, ".scratch"));
  };
  try {
  const env = o.env ?? process.env;
  const stops: ReviewRun["stops"] = [];
  const stale: CacheStop[] = [];
  const outcomes: ReviewRun["outcomes"] = {};
  let spent = 0;
  const result = (armDirs: string[] = [], copied: string[] = []): ReviewRun => ({ spent, stopped: stops.some((s) => s.code === "CAP_STOP"), stops, stale, outcomes, armDirs, copied });
  const sink = receiptsSink(env);
  const volatile = volatilePathProblem(o.out) ?? ("problem" in sink ? sink.problem : null);
  if (volatile) {
    stops.push({ code: "E_RECEIPTS_VOLATILE", message: volatile });
    return result();
  }
  const overlap = "sink" in sink && sink.sink ? sinkOverlapProblem(o.out, sink.sink) : null;
  if (overlap) throw new Error("E_USAGE: " + overlap);
  const inside = (f: string) => !relative(resolve(o.out), resolve(f)).startsWith("..") && !relative(resolve(o.out), resolve(f)).startsWith(sep);
  const pvRun = o.plan?.lens === PV_LENS;
  const transcripts = o.plan?.lens !== CEO_LENS && !pvRun ? [] : o.arms.flatMap((arm) => (o.armModels?.[arm.name] ?? o.models).flatMap((model) => o.units.flatMap((unit) => Array.from({ length: o.passes }, (_, i) => {
    const dir = sessionDir(o.out, model, arm.name, unit.task, i + 1);
    if (pvRun) return [dir, dir + "-attempt1"].flatMap((d) => [join(d, "trial.json"), ...["transcript.ndjson", "session.json", "gstack-state", "skill-gates"].map((f) => join(d, "host", f))]);
    return [join(dir, "trial.json"), ...["transcript.ndjson", "ceo-review", "skill-gates"].map((f) => join(dir, "host", f))];
  }).flat())));
  const codexFiles = o.host !== "codex" ? [] : [join(o.out, "captures"), ...o.arms.flatMap((arm) => (o.armModels?.[arm.name] ?? o.models).flatMap((model) => o.units.flatMap((unit) => Array.from({ length: o.passes }, (_, i) => {
    const dir = sessionDir(o.out, model, arm.name, unit.task, i + 1);
    return [join(dir, "trial.json"), ...["init.json", "transcript.ndjson", "codex-sessions", ...CODEX_COPY_DIRS.map((d) => d.to)].map((f) => join(dir, "host", f))];
  }).flat())))];
  const sessionFiles = !o.keepSessions ? [] : o.arms.flatMap((arm) => (o.armModels?.[arm.name] ?? o.models).flatMap((model) => o.units.flatMap((unit) => Array.from({ length: o.passes }, (_, i) => {
    const dir = sessionDir(o.out, model, arm.name, unit.task, i + 1);
    return [dir, dir + "-attempt1"].flatMap((d) => [join(d, "trial.json"), ...["init.json", "transcript.ndjson", "session.json", "codex-sessions", "gstack-state"].map((f) => join(d, "host", f))]);
  }).flat())));
  const receipts = [...codexFiles, ...sessionFiles, ...(rig.journals ?? []).filter(inside), ...(o.order ? [join(o.out, "order.tsv")] : []), join(o.out, "run.json"), join(o.out, "cells.ndjson"), join(o.out, "progress.json"), join(o.out, "units.json"), join(o.out, "refused.json"), join(o.out, "parses.tsv"), join(o.out, "refusals.tsv"), join(o.out, "arms"), ...(o.plan ? [join(o.out, "modes.tsv")] : []), ...(o.plan?.lens === CEO_LENS || pvRun ? [join(o.out, "stops.json")] : []), ...(o.journal && inside(o.journal) ? [o.journal] : []), ...transcripts];
  const sealedSink = sealedSinkProblem(o.suite, env);
  if (sealedSink) throw new Error("E_USAGE: " + sealedSink);
  const linked = "sink" in sink && sink.sink ? sinkLinkProblem(o.out, receipts, sink.sink) : null;
  if (linked) throw new Error("E_USAGE: " + linked);
  const plan = o.plan ?? null;
  const ceo = plan?.lens === CEO_LENS;
  const pv = pvRun ? (o.pv ?? null) : null;
  if (pvRun && !pv) throw new Error("E_USAGE: a product-value run needs its family\n  fix: run it through review-units --plan product-value --family plan|brief");
  if (pv && insideRepo(o.out)) throw new Error("E_USAGE: a product-value run holds review text, and its out dir " + o.out + " is inside the repo\n  fix: write the run to an --out outside the repo");
  const lens: PlanLens = "ceo";
  if (ceo && insideRepo(o.out)) throw new Error("E_USAGE: a ceo-outcome run holds review text, and its out dir " + o.out + " is inside the repo\n  fix: write the run to an --out outside the repo");
  if ((ceo || pv) && !existsSync(join(o.out, "units.json")) && ((o.reuse?.size ?? 0) > 0 || existsSync(join(o.out, "stops.json")) || (existsSync(join(o.out, "cells.ndjson")) && readFileSync(join(o.out, "cells.ndjson"), "utf8").trim() !== ""))) throw new Error("E_USAGE: " + o.out + " holds cells from an earlier attempt but no units.json, so this resume cannot check the suite binding (catalogs_sha256) those cells ran on\n  fix: restore units.json from the run's receipts sink copy, or start a new run in a new --out");
  if ((ceo || pv) && existsSync(join(o.out, "units.json"))) {
    const file = join(o.out, "units.json");
    let prior: Partial<ReviewRunInput["suite"]> | undefined;
    try {
      prior = JSON.parse(readFileSync(file, "utf8"))?.suite;
    } catch {
      throw new Error("E_USAGE: " + file + " is not JSON, so this resume cannot check the suite binding (catalogs_sha256) the run started with\n  fix: restore units.json from the run's receipts sink copy, or start a new run in a new --out");
    }
    const bindingOf = (s: Partial<ReviewRunInput["suite"]> | undefined) => JSON.stringify([s?.id ?? null, s?.sha256 ?? null, s?.catalogs_sha256 ?? null, s?.units_dir ?? null, s?.unit_ids ?? null]);
    if (bindingOf(prior) !== bindingOf(o.suite)) throw new Error("E_USAGE: " + file + " binds suite " + (prior?.id ?? "none") + " (catalogs_sha256 " + (prior?.catalogs_sha256 ?? "none") + ", units dir " + (prior?.units_dir ?? "none") + "), and this resume gives suite " + o.suite.id + " (catalogs_sha256 " + (o.suite.catalogs_sha256 ?? "none") + ", units dir " + (o.suite.units_dir ?? "none") + "); its cached cells would be labelled with units they did not run on\n  fix: resume with the units dir and suite the run started with, or start a new run in a new --out");
  }
  if (plan && o.host !== "claude") throw new Error("E_USAGE: plan units score from the Claude Code driver's model_output, which host " + o.host + " does not record; run plan units with host claude");
  if (o.host === "codex" && !o.codex) throw new Error("E_USAGE: a Codex review run takes each arm's effort and settings from --codex-arms, and none was given");
  const codexArm = (arm: string) => o.codex?.arms[arm] ?? null;
  for (const arm of o.host === "codex" ? o.arms : []) if (!codexArm(arm.name)) throw new Error("E_USAGE: --codex-arms has no entry for arm " + arm.name);
  const modelsOf = (arm: string): readonly string[] => o.armModels?.[arm] ?? o.models;
  const ids = new Set<string>();
  for (const arm of o.arms) for (const model of modelsOf(arm.name)) {
    const id = armId(arm.name, model);
    if (!ARM_ID.test(id)) throw new Error("E_USAGE: arm id " + JSON.stringify(id) + " (arm " + arm.name + ", model " + model + ") does not match " + ARM_ID + "; use a shorter arm name");
    if (ids.has(id)) throw new Error("E_USAGE: arm id " + JSON.stringify(id) + " names two arm and model pairs (arm " + arm.name + ", model " + model + "); rename an arm or drop one of the models");
    ids.add(id);
  }
  const allowance = (model: string): number => {
    const micros = o.allowanceMicros ?? allowanceMicros({ policy: o.policy }, model, SESSION_ALLOWANCE);
    if (micros === null) throw new Error("E_MODEL_POLICY: " + model + " has no price row, so its session allowance is unknown");
    return micros;
  };
  const allowanceOf = (arm: string, model: string): number => o.cellAllowances?.[armId(arm, model)] ?? allowance(model);
  const capStops = ceo || pv !== null || (!plan && o.capStops === true);
  const prRun = o.units.some((u) => u.pr_text !== undefined);
  if (prRun && (plan || o.units.some((u) => u.pr_text === undefined))) throw new Error("E_USAGE: PR text goes to every code unit or to none, and this run " + (plan ? "is a plan run" : "gives it to only some units"));
  const toldSha = plan ? TOLD_PLAN_SHA256 : prRun ? TOLD_PR_SHA256 : TOLD_SHA256;
  const readers = !plan && o.host === "claude" ? (o.readers ?? null) : null;
  const prefs = new Map<string, string | null>();
  if (plan) for (const arm of o.arms) for (const model of modelsOf(arm.name)) {
    const voice = rig.cells?.[arm.name]?.[model]?.codex?.model;
    if (voice) throw new Error("E_USAGE: plan units run no second model, but arm " + arm.name + "'s cell on " + model + " keeps the voice " + voice + "; build the rig's cells without voices");
  }
  if (plan && o.arms.some((a) => a.told === "placebo") && o.arms.some((a) => a.name === "gstack" && a.toldPrefix !== undefined)) throw new Error("E_USAGE: the placebo arm runs the gstack arm's default line, so arm gstack takes no --told-prefix beside it; give the forced line to a gstack-<suffix> arm");
  for (const arm of plan ? o.arms : []) {
    if (pv) {
      const spec = pvArm(pv.family, arm.name);
      if (!spec || spec.told !== arm.told) throw new Error("E_USAGE: arm " + arm.name + " (plan arm " + arm.told + "): the product-value " + pv.family + " family runs arms none, lens and its gstack arm by the names product-value.ts gives\n  fix: run only those arms");
      if (arm.toldPrefix !== undefined) throw new Error("E_USAGE: arm " + arm.name + ": the product-value lens takes each arm's first line from the prereg, so no arm takes --told-prefix\n  fix: leave out --told-prefix");
      continue;
    }
    if (ceo) {
      if (!isCeoRunArm(arm.name) || CEO_RUN_PLAN_ARM[arm.name] !== arm.told) throw new Error("E_USAGE: arm " + arm.name + " (plan arm " + arm.told + "): the ceo-outcome lens runs arms none, lens, gstack-auto, gstack-forced and gstack-enforced, each as its own plan arm\n  fix: run only those five arms");
      if (arm.toldPrefix !== undefined && !forcedPrefixOk(arm.name, arm.toldPrefix)) throw new Error("E_USAGE: arm " + arm.name + ": --told-prefix: the ceo-outcome lens takes its line from the lens, and only gstack-forced's and gstack-enforced's is CEO v2's forced line\n  fix: leave out --told-prefix");
      continue;
    }
    const refused = arm.toldPrefix === undefined ? null : planPrefixProblem(arm.told as PlanArm, plan!.lens as PlanLens, arm.toldPrefix);
    if (refused) throw new Error("E_USAGE: arm " + arm.name + ": --told-prefix: " + refused);
    const lone = planNoPrefixProblem(arm.name, arm.told as PlanArm, arm.toldPrefix);
    if (lone) throw new Error("E_USAGE: " + lone);
  }
  for (const arm of plan ? o.arms : []) {
    const install = rig.arms[arm.name]!;
    if (arm.told !== "gstack" && arm.told !== "gstack-auto") continue;
    const dir = gstackDir(install);
    if (pv && gstackVersion(dir) !== PV_GSTACK.version) throw new Error("E_USAGE: arm " + arm.name + ": its gstack tree reads VERSION " + (gstackVersion(dir) ?? "none") + ", and the prereg pins " + PV_GSTACK.repo + "@" + PV_GSTACK.sha + " at VERSION " + PV_GSTACK.version + "\n  fix: run the arm from that commit");
    const kind = arm.sessionKind ?? o.sessionKind;
    if (kind) {
      const model = modelsOf(arm.name)[0]!;
      const provider = providerOf(o.policy, model);
      const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: o.out, LANG: "C.UTF-8", TERM: "dumb", ...(provider ? (rig.driver ?? hostDriver)({ host: o.host, model, provider, proxy: { baseUrl: rig.baseUrl, slot: "session-kind-check", token: "" }, interactive: true, skill: null, out: o.out, sessionKind: kind }).env : {}), CLAUDE_CODE_ENTRYPOINT: "sdk-ts" };
      const r = dir ? spawnSync("bash", [join(dir, "bin", "gstack-session-kind")], { env, encoding: "utf8", timeout: 10_000 }) : null;
      const printed = r?.stdout?.trim() ?? "";
      if (printed !== kind) throw new Error("E_SESSION_KIND_PIN: arm " + arm.name + ": " + (dir ? "its gstack tree's bin/gstack-session-kind prints " + JSON.stringify(printed) + " (exit " + r!.status + ") in the arm's session env, not " + kind : "the arm has no gstack tree to run bin/gstack-session-kind from") + "\n  fix: run a gstack tree whose gstack-session-kind honors GSTACK_SESSION_KIND=" + kind);
    }
    if (arm.told === "gstack-auto") {
      const problem = ceo ? ceoAutoProblem(gstackVersion(dir)) : gstackAutoProblem(gstackVersion(dir));
      if (problem) throw new Error("E_USAGE: arm " + arm.name + ": " + problem);
    }
    const text = neverAskPreferences(dir);
    if (text === null) throw new Error("E_USAGE: arm " + arm.name + "'s gstack tree has no question registry (scripts/question-registry.ts), so its questions cannot be set to auto-decide");
    prefs.set(arm.name, text);
  }
  const taskOf = (arm: ReviewArm, unit: PreparedUnit): ContractTask => ({ id: unit.task, prompt: pv ? pvPrompt(pv.family, arm.name, pv.fallback) : ceo ? ceoRunPrompt(arm.name as CeoRunArm) : plan ? planToldPrompt(arm.told as PlanArm, plan.lens as PlanLens, arm.toldPrefix) : toldPrompt(arm.told as ToldArm, unit.base_branch, arm.toldPrefix, unit.pr_text) });
  const planKey = (arm: ReviewArm) => (plan ? { plan: { lens: plan.lens, rec_user_sha256: pv ? pvRecUser(pv.family).sha256 : REC_USER_SHA256, preferences_sha256: prefs.has(arm.name) ? createHash("sha256").update(prefs.get(arm.name)!).digest("hex") : null } } : {});
  const keyOf = (model: string, arm: ReviewArm, unit: PreparedUnit): SessionKey =>
    sessionKey({ ...o.keyBase, arm_tree: armTree(rig, arm.name, model), task: { ...taskOf(arm, unit), told_sha256: pv ? PV_TEMPLATE_SHA256 : ceo ? CEO_TEMPLATE_SHA256 : toldSha, unit: unit.unit.id, head: unit.unit.head, merge_base: unit.merge_base, ...(unit.pr_text !== undefined ? { pr_sha256: sha256(unit.pr_text) } : {}), ...planKey(arm), ...(arm.systemPrompt && arm.systemPrompt !== "sdk-default" ? { system_prompt: arm.systemPrompt } : {}), ...(o.maxTurns && o.maxTurns !== MAX_TURNS ? { max_turns: o.maxTurns } : {}), ...(!plan && capStops ? { cap_stops: true } : {}), ...(ceo || pv ? { allowance_micros: allowance(model) } : capStops && ((o.allowanceMicros ?? null) !== null || (o.cellAllowances && o.cellAllowances[armId(arm.name, model)] !== undefined)) ? { allowance_micros: allowanceOf(arm.name, model) } : {}), ...(arm.sessionKind ?? o.sessionKind ? { session_kind: arm.sessionKind ?? o.sessionKind } : {}), ...(ceo && arm.name === ENFORCED_ARM ? { skill_gates: GATE_KEY } : {}), ...(pv && arm.name === PV_GATE_ARM ? { skill_gates: PV_GATE_KEY } : {}), ...(o.backgroundWaitS !== undefined && o.backgroundWaitS * 1000 !== BACKGROUND_WAIT_MS ? { background_wait_s: o.backgroundWaitS } : {}), ...(codexArm(arm.name) ? { codex: { bin: o.codex!.bin, effort: codexArm(arm.name)!.effort, hook_trust: codexArm(arm.name)!.hook_trust, settings: resolveCodexSettings({ model, bin: o.codex!.bin ?? undefined, settings: codexArm(arm.name)!.settings, ...(isPlainCodexArm(arm) ? { disableProjectDocs: true } : {}) }), switches: codexArm(arm.name)!.switches, ...(isPlainCodexArm(arm) ? { plain_instruction_strip: true } : {}) } } : {}) }, sidecar_entry: null, fixture_tree: unit.tree_sha256, verifier: pv ? PV_PARSER_SHA256 + "+" + CAPPED_PARSER_SHA256 + "+" + READERS_SHA256 : ceo ? CEO_PARSER_SHA256 + "+" + CAPPED_PARSER_SHA256 + "+" + READERS_SHA256 : plan ? PLAN_PARSER_SHA256 : PARSER_SHA256 + "+" + CAPPED_PARSER_SHA256 + "+" + READERS_SHA256 + "+" + HELD_PARSER_SHA256, model, timeout_s: o.timeoutS, env_values: ceo || pv ? envValuesHash(Object.keys(CEO_CONTEXT_ENV), CEO_CONTEXT_ENV) : envValuesHash([], env), policy: o.policy.sha256 });

  const groups: Planned[][] = [];
  if (o.order) {
    const rnd = seededRandom(o.order.seed);
    for (let pass = 1; pass <= o.passes; pass++) for (const unit of shuffleWith(o.units, rnd)) {
      const cells = o.models.flatMap((model) => o.arms.filter((arm) => modelsOf(arm.name).includes(model)).map((arm) => ({ cell: { model, arm: arm.name, unit: unit.unit.id, pass }, arm, unit })));
      if (cells.length) groups.push(shuffleWith(cells, rnd));
    }
  } else for (let pass = 1; pass <= o.passes; pass++) for (const model of o.models) for (const unit of o.units) {
    const arms = o.arms.filter((arm) => modelsOf(arm.name).includes(model));
    if (arms.length) groups.push(arms.map((arm) => ({ cell: { model, arm: arm.name, unit: unit.unit.id, pass }, arm, unit })));
  }
  const order = join(o.out, "order.tsv");
  if (o.order) {
    mkdirSync(o.out, { recursive: true });
    writeFileSync(order, ["round_group\tposition\tarm_id\tunit\tpass", ...groups.flatMap((g, i) => g.map((p, j) => [i + 1, j + 1, armId(p.cell.arm, p.cell.model), p.cell.unit, p.cell.pass].join("\t")))].join("\n") + "\n");
  }
  const planned = new Map(groups.flat().map((p) => [reviewCellId(p.cell), p]));
  const entries = new Map<string, ReviewEntry>();
  for (const [id, e] of o.reuse ?? []) {
    const p = planned.get(id);
    if (!p) continue;
    const changed = staleParts(e.key, keyOf(p.cell.model, p.arm, p.unit));
    if (!changed.length) entries.set(id, e);
    else if (!o.repair) stale.push(cacheStale(cellName(p.cell), changed));
  }
  if (stale.length) {
    for (const s of stale) stops.push({ code: s.code, message: s.message });
    return result();
  }
  const carried = ceo || pv ? [...readCeoStops(o.out)].filter(([id]) => !entries.has(id)).map(([, c]) => c) : [];
  const settled = new Set([...entries.keys(), ...carried.map((c) => reviewCellId(c.cell))]);
  settledCells.clear();
  for (const id of settled) settledCells.add(id);
  if (o.cleanUnitTrees) {
    for (const u of o.units) if (isUnitComplete(u.unit.id)) removeSafeUnitTree(unitsRoot, u.tree);
  }

  const unitsJson = pv ? JSON.stringify({ schema_version: 1, suite: o.suite, lens: PV_LENS, told_sha256: PV_TEMPLATE_SHA256, parser_sha256: PV_PARSER_SHA256, pv: { family: pv.family, fallback: pv.fallback, passes: o.passes, arms: o.arms.map((a) => ({ name: a.name, told: a.told, models: [...modelsOf(a.name)] })), units: o.units.map((u) => ({ id: u.unit.id, task: u.task, tree_sha256: u.tree_sha256 })) } }, null, 2) + "\n" : JSON.stringify({ schema_version: 1, suite: o.suite, told_sha256: ceo ? CEO_TEMPLATE_SHA256 : toldSha, parser_sha256: ceo ? CEO_PARSER_SHA256 : plan ? PLAN_PARSER_SHA256 : PARSER_SHA256, units: o.units.map((u) => ({ id: u.unit.id, repo: u.unit.repo, pr: u.unit.pr, task: u.task, head: u.unit.head, base: u.unit.base, base_branch: u.base_branch, merge_base: u.merge_base, tree_sha256: u.tree_sha256, retained: u.retained ?? null, instructions: u.instructions, check: u.check ?? null, ...(u.pr_text !== undefined ? { pr_sha256: sha256(u.pr_text) } : {}) })) }, null, 2) + "\n";
  mkdirSync(o.out, { recursive: true });
  if (ceo || pv) writeFileSync(join(o.out, "units.json"), unitsJson);
  const captures = new Map<string, string>();
  if (o.host === "codex" && settled.size < planned.size) {
    const dir = join(o.out, "captures");
    mkdirSync(dir, { recursive: true });
    const taken: Record<string, { sha256: string; argv: string[] }> = {};
    for (const arm of o.arms) for (const model of modelsOf(arm.name)) {
      const id = armId(arm.name, model);
      const argv = captureArgv(o.codex!.bin, model, codexArm(arm.name)!, toldPrompt(arm.told as ToldArm, "main", arm.toldPrefix), { disableProjectDocs: isPlainCodexArm(arm) });
      const sandbox = rig.sandbox(arm.name, false, model);
      const got = await captureArm(sandbox, { argv, dir, id, home: sandbox.homePath(join(dir, id)) });
      if ("problem" in got) throw new Error("E_CODEX_CAPTURE: arm " + arm.name + " on " + model + ": the keyless prompt-input capture failed: " + got.problem + "\n  fix: check that the arm image holds " + argv[0] + ", then rerun; nothing was spent");
      captures.set(id, got.sha256);
      taken[id] = { sha256: got.sha256, argv: argv.slice(0, -1) };
      log("captured " + id + "'s model input: " + got.file + " (sha256 " + got.sha256 + ")");
    }
    writeFileSync(join(dir, "captures.json"), JSON.stringify({ schema_version: 1, codex_arms_sha256: o.codex!.sha256, captures: taken }, null, 2) + "\n");
  }
  const empty = join(o.out, "fixtures");
  mkdirSync(empty, { recursive: true });
  const journal = join(o.out, "cells.ndjson");
  let progress = newProgress(o.runId, planned.size - settled.size);
  let wall = 0;
  let ran = 0;

  const codexSession = (cx: NonNullable<ReturnType<typeof codexArm>>, arm: ReviewArm, install: HostRig["arms"][string], home: string, model: string) => {
    const dir = gstackDir(install);
    const prov = (install as { provenance?: { stack?: { repo?: unknown; sha?: unknown } } }).provenance?.stack;
    const gstack = install.gstack && typeof prov?.repo === "string" && typeof prov.sha === "string" ? { repo: prov.repo, sha: prov.sha, version: gstackVersion(dir) ?? "unknown" } : null;
    return {
      hookTrust: cx.hook_trust,
      ...(o.codex!.bin ? { bin: o.codex!.bin } : {}),
      settings: cx.settings,
      ...(isPlainCodexArm(arm) ? { disableProjectDocs: true } : {}),
      ...(install.gstack && cx.switches.length ? { switches: { bin: posix.join(home, posix.dirname(install.gstack), "gstack-config"), keys: cx.switches } } : {}),
      arm: { gstack, tree_sha256: armTree(rig, arm.name, model), prompt_input_sha256: captures.get(armId(arm.name, model)) ?? null },
    };
  };
  const cellSpent = new Map<string, number>();
  let retrySpent = 0;
  const session = async (p: Planned, attempt = 1, before: PvSession["attempts"] = [], first: RerunRecord["first"] | null = null): Promise<ReviewEntry> => {
    const { cell, arm, unit } = p;
    const provider = providerOf(o.policy, cell.model);
    if (!provider) throw new Error("E_MODEL_POLICY: " + cell.model + " has no provider in the policy");
    const settings = rig.cells?.[arm.name]?.[cell.model] ?? null;
    const codex = o.host === "claude" ? codexOption(o.policy, settings) : null;
    const via = rig.route?.(arm.name, cell.model, attempt) ?? null;
    const binding = await rig.bind({ cell: { run_id: o.runId, arm: arm.name, task: unit.task, model: cell.model, trial: cell.pass, attempt }, models: slotModels(o.policy, cell.model, codex ? settings : null), allowance_micros: allowanceOf(arm.name, cell.model), ...(codex ? { voices: [codex.provider + ":" + codex.model] } : {}) });
    const sandbox = via?.sandbox ?? rig.sandbox(arm.name, false, cell.model);
    const dir = sessionDir(o.out, cell.model, arm.name, unit.task, cell.pass);
    rmSync(dir, { recursive: true, force: true });
    const home = sandbox.homePath(dir);
    const install = rig.arms[arm.name]!;
    const plugins = (install.plugins ?? []).map((pl) => posix.join(home, pl));
    const name = pv ? pvArm(pv.family, arm.name)!.skill : plan ? planSkill(arm.told as PlanArm, ceo ? lens : (plan.lens as PlanLens)) : toldSkill(arm.told as ToldArm, arm.toldPrefix);
    const enforced = (ceo && arm.name === ENFORCED_ARM) || (pv !== null && arm.name === PV_GATE_ARM);
    const cx = o.host === "codex" ? codexArm(arm.name) : null;
    let printedSha: string | null = null;
    const skill = install.skill && name ? { name, roots: install.skill.roots.map((r) => posix.join(home, r)), home, dir: install.skill.dir, namespaces: armNamespaces(install) } : null;
    const agent = (rig.driver ?? hostDriver)({ host: o.host, model: cell.model, provider, proxy: { baseUrl: via?.baseUrl ?? rig.baseUrl, slot: binding.slot, token: binding.token }, interactive: plan !== null, skill, out: join(dir, "host"), ...(pv ? { entry: { user: pvRecUser(pv.family).user }, freeform: pvRecUser(pv.family).freeform } : plan ? { entry: { user: REC_USER }, freeform: recFreeform } : {}), ...(plugins.length ? { plugins } : {}), ...(codex ? { codex } : {}), ...(codex?.binDir ? { codexNoSandbox: true, codexRollouts: true } : {}), ...(arm.systemPrompt ? { systemPrompt: arm.systemPrompt } : {}), ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}), ...(arm.sessionKind ?? o.sessionKind ? { sessionKind: arm.sessionKind ?? o.sessionKind } : {}), ...(ceo || pv ? { disable1mContext: true } : {}), ...(enforced ? { skillGateDeadlineMs: GATE_DEADLINE_MS, settings: { command: [posix.join(home, posix.dirname(install.gstack ?? ""), "gstack-skill-gates"), ...GATE_SETTINGS_ARGS].map((w) => "'" + w.replace(/'/g, "'\\''") + "'").join(" "), make: (printed: string) => ((printedSha = sha256(printed)), pv ? pvGateSettings(printed) : gateSettings(printed)) } } : {}), ...(capStops ? { capStops } : {}), ...(ceo ? { followUp: { text: FOLLOW_UP, needed: needsFollowUp } } : {}), backgroundWaitMs: (o.backgroundWaitS ?? BACKGROUND_WAIT_MS / 1000) * 1000, ...(cx ? { effort: cx.effort, codexSession: codexSession(cx, arm, install, home, cell.model) } : {}) });
    const config = settings && Object.keys(settings.gstack_config).length ? settings.gstack_config : null;
    const state = { ...(config ? { stateConfig: config } : {}), ...(prefs.has(arm.name) ? { stateFiles: { [GLOBAL_PREFERENCES]: prefs.get(arm.name)! }, stateProjectFiles: { [PROJECT_PREFERENCES]: prefs.get(arm.name)! } } : {}), ...(enforced ? { gate: (work: string) => gateRecord({ work, host: join(dir, "host"), gstack: gstackDir(install) ?? "", settingsSha256: printedSha }) } : {}) };
    const trial = await runTrial({ cell: { model: cell.model, arm: arm.name, round: 1, trial: cell.pass }, task: taskOf(arm, unit), tasksDir: empty, sandbox, agent, dir, timeoutS: o.timeoutS, network: via ? via.network : rig.network, seed: unit.tree, ...(cx && isPlainCodexArm(arm) ? { prepareWork: (work: string) => { stripPlainArmInstructionFiles(work, unit.base_branch); } } : {}), ...(ceo ? { copyOut: { name: "ceo-review.md", to: join(dir, "host", "ceo-review") } } : {}), ...(pv || codex?.binDir ? { copyDir: { from: STATE_ROOT_DIR, to: join(dir, "host", "gstack-state") } } : {}), ...(cx ? { copyDirs: CODEX_COPY_DIRS.map((d) => ({ from: STATE_ROOT_DIR + "/" + d.from, to: join(dir, "host", d.to) })) } : {}), ...state });
    const meter = await rig.finalize(binding.meter_id);
    spent += meter.micros;
    if (attempt === 1) cellSpent.set(armId(arm.name, cell.model), (cellSpent.get(armId(arm.name, cell.model)) ?? 0) + meter.micros);
    else if (first) retrySpent += meter.micros;
    trial.record.cost_micros = meter.micros;
    const kind = trial.record.termination.kind;
    let rerun: RerunRecord | undefined = first ? { first, ran: true } : undefined;
    if (o.rerun && !plan && attempt === 1 && rerunnable(trial.record.termination)) {
      const firstRecord = { termination: trial.record.termination, usd: meter.micros / 1_000_000, meter_id: binding.meter_id, dir: dir + "-attempt1" };
      if (retrySpent + allowanceOf(arm.name, cell.model) <= o.rerun.cap) {
        log(cellName(cell) + ": ended " + kind + ("code" in trial.record.termination ? " (" + trial.record.termination.code + ")" : "") + "; its one rerun runs on the retry reserve");
        retrySpent += allowanceOf(arm.name, cell.model);
        rmSync(dir + "-attempt1", { recursive: true, force: true });
        renameSync(dir, dir + "-attempt1");
        try {
          return await session(p, 2, [], firstRecord);
        } finally {
          retrySpent -= allowanceOf(arm.name, cell.model);
        }
      }
      log("E_RM_RESERVE " + cellName(cell) + ": ended " + kind + ", and the retry reserve has " + usd(o.rerun.cap - retrySpent) + " left, under the rerun's allowance of " + usd(allowanceOf(arm.name, cell.model)) + "; the cell stays a gap, reported as an infrastructure miss");
      rerun = { first: firstRecord, ran: false };
    }
    const capStopped = !plan && (kind === "turn_cap" || kind === "allowance_stop");
    const ended = trial.record.termination;
    const deadline = ended.kind === "missing" && ended.code === "E_BACKGROUND_DEADLINE";
    const waited = kind === "completed" && (trial.record.session_end?.waited_ms ?? 0) > 0;
    let transcript = "";
    let unreadable = false;
    try {
      transcript = ceo || pv || readers || (!plan && (capStopped || waited || deadline)) ? readFileSync(join(dir, "host", "transcript.ndjson"), "utf8") : "";
    } catch {
      transcript = "";
      unreadable = ceo || pv !== null;
      if (!plan && (waited || deadline)) log(cellName(cell) + ": host/transcript.ndjson is unreadable, so the session is scored on its final turn" + (deadline ? " and its findings_block is false" : ""));
    }
    const texts = plan ? [] : mainAgentTexts(transcript);
    const ceoParse: CeoParse | null = !ceo ? null : unreadable ? { kind: "unreadable", reason: "host/transcript.ndjson is unreadable" } : ceoTranscriptParse(transcript);
    const pvRead = pv ? pvOutcome(trial.record.termination, unreadable ? null : transcript) : null;
    if (pvRead?.outcome.state === "infra" && attempt === 1) {
      log(cellName(cell) + ": " + pvRead.outcome.reason + " (" + pvRead.outcome.detail + "); its one retry runs under that reason");
      rmSync(dir + "-attempt1", { recursive: true, force: true });
      renameSync(dir, dir + "-attempt1");
      return session(p, 2, [{ termination: kind, outcome: "infra", reason: pvRead.outcome.reason, detail: pvRead.outcome.detail, usd: meter.micros / 1_000_000 }]);
    }
    if (deadline && trial.record.session_end) trial.record.session_end = { ...trial.record.session_end, findings_block: pvRead ? pvRead.parse.kind === "changes" : ceoParse ? ceoParse.kind === "block" : plan ? parsePlanSession({ termination: { kind: "completed" }, turns: trial.record.turns }).kind === "findings" : hasFindingsBlock(texts) };
    const code = plan ? null : codeParse(trial.record, texts, mainAgentTurns(transcript));
    const parse = code ? code.parse : pvRead ? pvRead.parse : (ceoParse ?? parsePlanSession(trial.record));
    let clock: { session_ms?: unknown; follow_up?: unknown } = {};
    try {
      if (ceo || pv) clock = JSON.parse(readFileSync(join(dir, "host", "session.json"), "utf8"));
    } catch {
      clock = {};
    }
    const ceoOutcome = ceoParse ? { parser_sha256: CEO_PARSER_SHA256, end_state: endState(trial.record.termination, ceoParse), follow_up: clock.follow_up === true, wall_s: typeof clock.session_ms === "number" ? clock.session_ms / 1000 : null, usd: meter.micros / 1_000_000 } : null;
    const pvAttempts = pvRead ? [...before, { termination: kind, outcome: pvRead.outcome.state, reason: pvRead.outcome.state === "infra" ? pvRead.outcome.reason : null, detail: pvRead.outcome.state === "infra" ? pvRead.outcome.detail : null, usd: meter.micros / 1_000_000 }] : [];
    const pvSession: PvSession | null = pvRead ? { parser_sha256: PV_PARSER_SHA256, end_state: endStateOf(pvRead.outcome), reason: pvRead.outcome.state === "infra" ? pvRead.outcome.reason : null, attempts: pvAttempts, web: pvRead.outcome.state === "contaminated" ? pvRead.outcome.web.length : 0, usd: pvAttempts.reduce((s, a) => s + a.usd, 0), wall_s: typeof clock.session_ms === "number" ? clock.session_ms / 1000 : null } : null;
    if (pvSession?.end_state === "missing") log("E_PV_INFRA_MISSING " + cellName(cell) + ": " + pvAttempts.map((a) => a.reason + " (" + a.detail + ")").join(", then ") + "; the session is missing, never 0");
    if (pvSession?.end_state === "contaminated") log("E_PV_WEB_CONTAMINATED " + cellName(cell) + ": " + pvSession.web + " successful web result" + (pvSession.web === 1 ? "" : "s") + "; the session is excluded as missing");
    const entry: ReviewEntry = { cell, key: keyOf(cell.model, arm, unit), meter_id: binding.meter_id, record: trial.record, parse, ...(pvSession ? { pv: pvSession, meter: sessionMeter(meter) } : {}), ...(code ? { scored_turn: code.scored_turn } : {}), ...(ceoOutcome ? { ceo_outcome: ceoOutcome, meter: sessionMeter(meter) } : {}), cost: (via ? via.journal : o.journal) ? meterCost(readJournalLines((via ? via.journal : o.journal)!), binding.meter_id, codex?.model ?? null) : null, ...(rerun ? { rerun } : {}), ...(plan ? { ceo_mode: ceoMode(trial.record.turns) } : {}), ...(readers ? { readers: readerUsage(readTranscript(transcript), readers.map) } : {}), ...(cx ? { codex: { allowance_stops: (meter as Partial<Meter>).allowance_stops ?? 0, prompt_input_sha256: captures.get(armId(arm.name, cell.model))! } } : {}) };
    entries.set(reviewCellId(cell), entry);
    wall += trial.record.wall_ms ?? 0;
    ran++;
    progress = recordSession(progress, cellName(cell), pvSession ? PV_PROGRESS[pvSession.end_state ?? "missing"] : ceoOutcome ? CEO_PROGRESS[ceoOutcome.end_state] : plan ? PROGRESS[planScore(entry)] : kind === "timeout" ? "timeout" : parse.kind === "findings" ? "pass" : parse.kind === "incomplete" ? "missing" : "fail", wall / 1000 / ran, o.parallel);
    writeProgress(o.out, progress);
    if (kind !== "cap_stop") {
      appendReviewJournal(journal, entry, log);
      settledCells.add(reviewCellId(cell));
    } else {
      appendFileSync(capStopFile(o.out), JSON.stringify({ cell, at: new Date().toISOString() }) + "\n");
    }
    return entry;
  };

  const runCell = async (p: Planned): Promise<ReviewEntry> => {
    try {
      return await session(p);
    } finally {
      if (o.cleanUnitTrees && isUnitComplete(p.unit.unit.id)) {
        removeSafeUnitTree(unitsRoot, p.unit.tree);
      }
    }
  };
  const width = o.order ? Math.max(1, ...groups.map((g) => g.length)) : Math.max(1, o.arms.length);
  const per = Math.max(1, Math.floor(o.parallel / width));
  const capCells: { cell: ReviewCell; how: "stopped" | "unstarted"; usd?: number; wall_s?: number | null }[] = [...carried];
  const unstarted = (from: number) => groups.slice(from).flat().filter((p) => !settled.has(reviewCellId(p.cell))).map((p) => ({ cell: p.cell, how: "unstarted" as const }));
  for (let i = 0; i < groups.length; ) {
    const batchFor = (count: number) => {
      const fresh = groups.slice(i, i + count).flat().filter((p) => !settled.has(reviewCellId(p.cell)));
      const worst = fresh.reduce((s, p) => s + allowanceOf(p.cell.arm, p.cell.model), 0) * (pv ? 2 : 1);
      const over = Object.entries(o.cellCaps ?? {}).filter(([id, cap]) => (cellSpent.get(id) ?? 0) + fresh.filter((p) => armId(p.cell.arm, p.cell.model) === id).reduce((s, p) => s + allowanceOf(p.cell.arm, p.cell.model), 0) > cap);
      return { fresh, worst, over };
    };
    let take = Math.min(per, groups.length - i);
    let batch = batchFor(take);
    if (o.preflightTrimmedCap) {
      while (take > 1 && batch.fresh.length > 0 && ((o.cap !== null && spent + batch.worst > o.cap) || batch.over.length > 0)) {
        take--;
        batch = batchFor(take);
      }
    }
    const { fresh, worst, over } = batch;
    if (!fresh.length) {
      i += take;
      continue;
    }
    if (o.cap !== null && spent + worst > o.cap) {
      stops.push({ code: "CAP_STOP", message: "the next round's worst case (" + fresh.length + " sessions at their allowance) does not fit under the cap" });
      appendFileSync(capStopFile(o.out), JSON.stringify({ cell: null, at: new Date().toISOString() }) + "\n");
      capCells.push(...unstarted(i));
      break;
    }
    if (over.length) {
      stops.push({ code: "CAP_STOP", message: "the next round's worst case does not fit under the cap of " + over.map(([id, cap]) => id + " (" + usd(cellSpent.get(id) ?? 0) + " spent of " + usd(cap) + ")").join(", ") });
      capCells.push(...unstarted(i));
      break;
    }
    const done = await pool(fresh, Math.min(o.parallel, fresh.length), runCell);
    if (done.some((e) => e.record.termination.kind === "cap_stop")) {
      stops.push({ code: "CAP_STOP", message: "the proxy stopped a session at the cap" });
      capCells.push(...done.filter((e) => e.record.termination.kind === "cap_stop").map((e) => ({ cell: e.cell, how: "stopped" as const, usd: e.pv?.usd ?? (e.record.cost_micros ?? 0) / 1_000_000, wall_s: e.ceo_outcome?.wall_s ?? e.pv?.wall_s ?? null })), ...unstarted(i + take));
      break;
    }
    i += take;
  }
  if (carried.length && !stops.some((s) => s.code === "CAP_STOP")) stops.push({ code: "CAP_STOP", message: carried.length + " cell" + (carried.length === 1 ? "" : "s") + " a cap stop ended before this resume, carried with " + (carried.length === 1 ? "its" : "their") + " settled spend and never retried" });
  for (const s of stops) log(s.code + " " + s.message);

  const parseRows = [["arm_id", "arm", "model", "unit", "pass", "outcome", "findings", "reason"].join("\t")];
  const modeRows = [["arm_id", "arm", "model", "unit", "pass", "mode"].join("\t")];
  const label = (p: ParseOutcome | PlanParse | CeoParse | PvParse) => (p.kind === "changes" ? (p.changes.length ? "changes" : "empty") : p.kind === "findings" ? (p.findings.length ? "findings" : "empty") : p.kind === "block" ? (p.top.length ? "findings" : "empty") : p.kind);
  const ceoLogs: string[] = [];
  const refusals: CellRefusals[] = [];
  const armDirs: string[] = [];
  const armStops: ReviewRun["stops"] = [];
  rmSync(join(o.out, "arms"), { recursive: true, force: true });
  for (const arm of o.arms) for (const model of modelsOf(arm.name)) {
    const id = armId(arm.name, model);
    const dir = join(o.out, "arms", id);
    mkdirSync(join(dir, "findings"), { recursive: true });
    const counts: Record<string, number> = pv ? { changes: 0, empty: 0, "no-block": 0, unreadable: 0, not_run: 0 } : { findings: 0, empty: 0, missing: 0, malformed: 0, incomplete: 0, not_run: 0, ...(ceo ? { unreadable: 0 } : {}) };
    const states: Record<string, number> = { scored: 0, "no-block": 0, gap: 0, not_run: 0 };
    const ceoGaps: string[] = [];
    const pvStates: Record<string, number> = { block: 0, "no-block": 0, missing: 0, contaminated: 0, not_run: 0 };
    const pvMissing: string[] = [];
    let retries = 0;
    let lenient = 0;
    const followEnds: Record<string, number> = {};
    let followUps = 0;
    let overThree = 0;
    let zeroOutput = 0;
    const gaps: string[] = [];
    const diagnostics: string[] = [];
    const modes: Record<string, number> = {};
    let withoutText = 0;
    let held = 0;
    const reruns = { ran: 0, reserve_out: 0 };
    const capped = { turn_cap: 0, allowance_stop: 0 };
    const cappedUnits = new Set<string>();
    const sessions: CostSession[] = [];
    const refused: CellRefusals = { arm_id: id, arm: arm.name, model, sessions: 0, requests: 0, refused: 0 };
    for (const unit of o.units) {
      const lines: string[] = [];
      for (let pass = 1; pass <= o.passes; pass++) {
        const e = entries.get(reviewCellId({ model, arm: arm.name, unit: unit.unit.id, pass }));
        if (!e) {
          counts.not_run!++;
          states.not_run!++;
          pvStates.not_run!++;
          continue;
        }
        const outcome = label(e.parse);
        counts[outcome]!++;
        const note = unit.unit.id + " pass " + pass + ": " + outcome + ("reason" in e.parse ? ", " + e.parse.reason.replace(/\s+/g, " ") : "");
        const score = ceo || pv ? null : plan ? planScore(e) : outcome === "malformed" || outcome === "incomplete" ? "gap" : null;
        const ended = e.record.termination.kind;
        if (e.ceo_outcome) {
          const state = e.ceo_outcome.end_state;
          states[state] = (states[state] ?? 0) + 1;
          if (state === "gap") ceoGaps.push(note + "; ended " + ended + ("code" in e.record.termination && e.record.termination.code ? " (" + e.record.termination.code + ")" : ""));
          if (e.ceo_outcome.follow_up) {
            followUps++;
            followEnds[ended] = (followEnds[ended] ?? 0) + 1;
          }
          if (e.parse.kind === "block" && e.parse.top.length > 3) overThree++;
          if (ended === "completed" && e.record.model_output === false) zeroOutput++;
        }
        if (e.pv) {
          const state = e.pv.end_state ?? "missing";
          pvStates[state] = (pvStates[state] ?? 0) + 1;
          if (e.pv.attempts.length > 1) retries++;
          if (e.parse.kind === "changes" && e.parse.lenient) lenient++;
          if (state === "missing" || state === "contaminated") pvMissing.push(note + "; " + (state === "contaminated" ? "E_PV_WEB_CONTAMINATED: " + e.pv.web + " successful web result" + (e.pv.web === 1 ? "" : "s") : "E_PV_INFRA_MISSING: " + e.pv.attempts.map((a) => a.reason ?? a.outcome).join(", then ")));
        }
        if (e.scored_turn?.rule === "held" && e.parse.kind === "findings") held++;
        if (e.rerun) reruns[e.rerun.ran ? "ran" : "reserve_out"]++;
        if (ended === "turn_cap" || ended === "allowance_stop") {
          capped[ended]++;
          cappedUnits.add(unit.unit.id);
          diagnostics.push(note + "; ended " + ended + ", settled spend " + (e.record.cost_micros === null ? "unavailable" : "$" + (e.record.cost_micros / 1_000_000).toFixed(6)) + ", " + (e.ceo_outcome ? "end state " + e.ceo_outcome.end_state : e.parse.kind === "findings" ? "scored on the findings it wrote before the stop" : "scored as finding nothing"));
        }
        if (score === "miss" && ended === "completed" && (e.parse.kind === "incomplete" || e.record.text_output === false)) withoutText++;
        if (score === "miss") diagnostics.push(note + "; scored as finding nothing");
        else if (score === "gap") gaps.push(note + (!plan || (ended !== "arm_failure" && ended !== "timeout" && ended !== "completed") ? "" : e.record.model_output !== false ? " with no model_output recorded" : ended === "completed" ? " and no model output" : " before any model output"));
        parseRows.push([id, arm.name, model, unit.unit.id, String(pass), outcome, e.parse.kind === "changes" ? String(e.parse.changes.length) : e.parse.kind === "findings" ? String(e.parse.findings.length) : e.parse.kind === "block" ? String(e.parse.top.length) : "", "reason" in e.parse ? e.parse.reason.replace(/\s+/g, " ") : ""].join("\t"));
        if (plan) {
          modes[e.ceo_mode ?? "unstated"] = (modes[e.ceo_mode ?? "unstated"] ?? 0) + 1;
          modeRows.push([id, arm.name, model, unit.unit.id, String(pass), e.ceo_mode ?? "unstated"].join("\t"));
        }
        if (e.parse.kind === "block") for (const f of renderCeoFindings(e.parse.top, pass)) lines.push(JSON.stringify(f));
        if (e.parse.kind === "changes" && pv) for (const f of renderPvChanges(e.parse.changes, pass, pv.family)) lines.push(JSON.stringify(f));
        if (e.parse.kind === "findings") for (const f of plan ? renderPlanFindings((e.parse as Extract<PlanParse, { kind: "findings" }>).findings, pass) : renderFindings((e.parse as Extract<ParseOutcome, { kind: "findings" }>).findings, pass, "/work/" + unit.task)) lines.push(JSON.stringify(f));
        sessions.push({ pr: unit.unit.id, pass, wall_ms: e.record.wall_ms, cost: e.cost, ...(readers ? { readers: e.readers ?? [] } : {}) });
        refused.sessions++;
        refused.requests += e.cost?.all.requests ?? 0;
        refused.refused += e.cost?.refused ?? 0;
      }
      writeFileSync(join(dir, "findings", unitFile(unit.unit.id) + ".jsonl"), lines.map((l) => l + "\n").join(""));
    }
    refusals.push(refused);
    outcomes[id] = counts;
    writeFileSync(join(dir, "cost.tsv"), costTsv(sessions));
    const settings = rig.cells?.[arm.name]?.[model] ?? null;
    const voice = o.host === "claude" ? (codexOption(o.policy, settings)?.model ?? null) : null;
    const provenance = (rig.arms[arm.name] as { provenance?: Record<string, unknown> }).provenance ?? null;
    const source = provenance && typeof provenance.repo === "string" && typeof provenance.sha === "string" ? { repo: provenance.repo, sha: provenance.sha } : null;
    const armJson = {
      contract_version: 1, id, label: arm.name + " on " + model, suite: o.suite.id, ...(o.suite.sha256 ? { suite_sha256: o.suite.sha256 } : {}), date: o.date, passes: o.passes, provenance: "live",
      status: counts.not_run || stops.length || gaps.length ? "stopped" : "complete", ...(gaps.length ? { coverage_gaps: gaps } : {}), ...(diagnostics.length ? { diagnostics } : {}), ...(source ? { source } : {}),
      models: [{ role: "driver", model }, ...(voice ? [{ role: "voice", model: voice }] : [])], run_by: o.runId,
      ...(o.severityMap?.[arm.name] ? { severity_map: o.severityMap[arm.name] } : {}),
      told: pv ? { arm: arm.name, plan_arm: arm.told, lens: PV_LENS, family: pv.family, line: pvArmLine(pv.family, arm.name, pv.fallback), fallback: pv.fallback, template_sha256: PV_TEMPLATE_SHA256, rec_user_sha256: pvRecUser(pv.family).sha256 } : ceo ? { arm: arm.name, plan_arm: arm.told, lens: CEO_LENS, line: ceoArmLine(arm.name as CeoArm), template_sha256: CEO_TEMPLATE_SHA256, rec_user_sha256: REC_USER_SHA256 } : plan ? { arm: arm.told, lens: plan.lens, line: planToldLine(arm.told as PlanArm, plan.lens as PlanLens, arm.toldPrefix), ...(arm.toldPrefix !== undefined ? { prefix: arm.toldPrefix, prefix_sha256: createHash("sha256").update(arm.toldPrefix).digest("hex") } : {}), template_sha256: TOLD_PLAN_SHA256, rec_user_sha256: REC_USER_SHA256 } : { arm: arm.told, prefix: arm.toldPrefix ?? TOLD_PREFIX[arm.told as ToldArm], ...(arm.toldPrefix !== undefined ? { prefix_sha256: createHash("sha256").update(arm.toldPrefix).digest("hex") } : {}), template_sha256: toldSha, ...(prRun ? { pr_sha256: Object.fromEntries(o.units.map((u) => [u.unit.id, sha256(u.pr_text!)])) } : {}) }, parser_sha256: pv ? PV_PARSER_SHA256 : ceo ? CEO_PARSER_SHA256 : plan ? PLAN_PARSER_SHA256 : PARSER_SHA256,
      ...(plan && prefs.has(arm.name) ? { question_preferences: "every registered question never-ask (auto-decide) in " + GLOBAL_PREFERENCES + ", written over any the unit ships, and over each projects/<slug>/" + PROJECT_PREFERENCES + " the unit ships", question_preferences_sha256: createHash("sha256").update(prefs.get(arm.name)!).digest("hex") } : {}), ...(plan ? { ...(ceo || pv ? {} : { completed_without_text: withoutText }), ceo_modes: Object.fromEntries([...CEO_MODES, "unstated"].filter((m) => modes[m]).map((m) => [m, modes[m]])) } : {}),
      arm_provenance: { ...provenance, system_prompt: arm.systemPrompt ?? "sdk-default", ...(ceo || pv ? { context_env: CEO_CONTEXT_ENV } : {}), ...(ceo && arm.name === ENFORCED_ARM ? { skill_gates: GATE_KEY } : {}), ...(pv && arm.name === PV_GATE_ARM ? { skill_gates: PV_GATE_KEY } : {}) }, cell_tree_sha256: armTree(rig, arm.name, model), parse_outcomes: counts, ...(plan ? {} : { held_rescues: held }), ...(o.rerun ? { reruns } : {}),
      ...(capStops ? { cap_stops: { ...capped, units: [...cappedUnits], parser_sha256: CAPPED_PARSER_SHA256 } } : {}), ...(readers ? { reader_map_sha256: readers.sha256 } : {}),
      ...(codexArm(arm.name) ? { codex: { ...codexArm(arm.name)!, bin: o.codex!.bin, codex_arms_sha256: o.codex!.sha256, prompt_input_sha256: captures.get(id) ?? null } } : {}),
      ...(pv ? { product_value: { end_states: pvStates, retries, lenient, missing: pvMissing, parser_sha256: PV_PARSER_SHA256, template_sha256: PV_TEMPLATE_SHA256 } } : {}),
      ...(ceo ? { ceo_outcome: { end_states: states, follow_ups: followUps, follow_up_terminations: followEnds, over_three: overThree, zero_output: zeroOutput, gaps: ceoGaps, parser_sha256: CEO_PARSER_SHA256, template_sha256: CEO_TEMPLATE_SHA256 } } : {}),
    };
    writeFileSync(join(dir, "arm.json"), JSON.stringify(armJson, null, 2) + "\n");
    armDirs.push(dir);
    if (pvMissing.length) ceoLogs.push("MISSING " + id + ": " + pvMissing.length + " session" + (pvMissing.length === 1 ? "" : "s") + " missing or contaminated, each counted against coverage (not an arm stop): " + pvMissing.join("; "));
    if (ceoGaps.length) ceoLogs.push("GAPS " + id + ": " + ceoGaps.length + " gap" + (ceoGaps.length === 1 ? "" : "s") + ", each dropped from the contrasts that hold this arm (not an arm stop): " + ceoGaps.join("; "));
    if (gaps.length) {
      if (o.allowCoverageGaps && !plan) ceoLogs.push("GAPS " + id + ": " + gaps.length + " coverage gap" + (gaps.length === 1 ? "" : "s") + ", recorded in arm.json without stopping the run: " + gaps.join("; "));
      else armStops.push({ code: "E_COVERAGE_GAP", message: "arm " + id + " stopped with " + gaps.length + " coverage gap" + (gaps.length === 1 ? "" : "s") + ", so it gets no verdict: " + gaps.join("; ") });
    }
  }
  for (const s of armStops) {
    stops.push(s);
    log(s.code + " " + s.message);
  }
  for (const line of ceoLogs) log(line);
  if (ceo || pv) writeFileSync(join(o.out, "stops.json"), JSON.stringify({ schema_version: 1, stops: stops.filter((s) => s.code === "CAP_STOP").map((s) => ({ ...s, cells: capCells.map((c) => ({ ...c.cell, how: c.how, ...(c.how === "stopped" ? { usd: c.usd, wall_s: c.wall_s } : {}) })) })) }, null, 2) + "\n");
  writeFileSync(join(o.out, "parses.tsv"), parseRows.join("\n") + "\n");
  if (plan) writeFileSync(join(o.out, "modes.tsv"), modeRows.join("\n") + "\n");
  writeFileSync(join(o.out, "refusals.tsv"), refusalsTsv(refusals));
  writeFileSync(join(o.out, "units.json"), unitsJson);

  const copied = "sink" in sink && sink.sink ? copyToSink(o.out, receipts, sink.sink, { includeCompressedSiblings: true }) : [];
  return result(armDirs, copied);
  } finally {
    cleanNonPartialTrees();
  }
}
