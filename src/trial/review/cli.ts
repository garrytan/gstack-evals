// gstack-evals review-units: runs review units as Lane A trials (src/trial/review/README.md). It builds each unit's
// repository and tree from local source clones, builds the Docker rig (arm images, the lease with its rig admission, the
// trial network and the metering proxy) and runs runReviewUnits. --dry-run prints the plan and writes nothing. Whatever
// it cannot do refuses with E_USAGE before anything is built or spent.
import { dlopen, FFIType, read as ffiRead } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { BACKGROUND_WAIT_MS, MAX_TURNS, SYSTEM_PROMPTS, type SystemPrompt } from "../../adapters/claude-code/driver.ts";
import { appendFileSync, closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ceoSuiteBinding, insideRepo, loadSuite, readsSealedRoot, resolveUnit, type Unit } from "../../../lanes/review-noloss/suite.ts";
import { exportLease, journaledStop, ledgerStatus, machineId, openLease, settleLease } from "../../runner/ledger/ledger.ts";
import { openLocalLedger } from "../../runner/ledger/local.ts";
import { cellFor } from "../../arms/cells.ts";
import { hostFingerprint, rigAdmission } from "../../rig/admission.ts";
import {
  assertPreflightGate,
  PreflightGateError,
  PROVIDER_KEY_ENV,
  resolvePreflightTargets,
  runPreflightSelftest,
  shouldEnforcePreflightGate,
  type FetchLike,
  type PreflightGateReport,
  type ProviderPreflightMeteringSummary,
  type SelftestRunner,
} from "../../rig/preflight-gate.ts";
import { ledgerPath, recordPath, type Resolved } from "../../runner/ledger/paths.ts";
import { capStopRefusal, LedgerError, readItem, type CloseFile, type LeaseFile } from "../../runner/ledger/record.ts";
import { DEFAULT_RESERVATION_WAIT_MS, journalCapStops, reconcileJournal } from "../../runner/proxy/metering-proxy.ts";
import { CAP_STOP_EXIT } from "../../runner/spend.ts";
import { recipeHash, recipeInputs } from "../../rig/recipe.ts";
import { stackKind } from "../../arms/stacks.ts";
import { parseStackRef, type ResolvedArms } from "../../skill-eval/cli/arms.ts";
import type { ArmSpec } from "../../types.ts";
import { HOST_PROVIDERS, newRunId } from "../../skill-eval/cli/call.ts";
import type { Host } from "../../types.ts";
import { allowanceMicros, SESSION_ALLOWANCE } from "../../skill-eval/cli/dry-run.ts";
import { DEFAULT_POLICY, loadPolicy, modelProblem, providerOf, type LoadedPolicy } from "../../skill-eval/cli/policy.ts";
import { adapterSha256, dockerRig, type HostRig } from "../../skill-eval/cli/run-host.ts";
import { IsolationError, type AgentSession, type Sandbox } from "../sandbox.ts";
import type { ReservationLedger } from "../../types.ts";
import { dirTreeSha256 } from "../cache.ts";
import { volatilePathProblem } from "../durable.ts";
import { checkImagePin, stateRoot } from "../image.ts";
import { gstackArmInstall } from "./bundle.ts";
import { PARSER_SHA256 } from "./findings.ts";
import { ARM_ID, armId, readReviewJournal, removeSafeUnitTree, reviewCellId, runReviewUnits, sealedSinkProblem, type PreparedUnit, type ReviewArm } from "./run.ts";
import { GSTACK_AUTO, gstackAutoProblem, isPlanLens, PLAN_ASK, PLAN_LENSES, PLAN_PARSER_SHA256, PLAN_SEVERITY_MAP, planSkill, REC_USER_SHA256, TOLD_PLAN_SHA256, type PlanArm, type PlanLens } from "./plan.ts";
import { planArmFor, planNoPrefixProblem, planPrefixProblem, planToldLine, prefixControlProblem } from "./plan-told.ts";
import { loadReaderMap } from "./readers.ts";
import { CEO_LENS, CEO_PARSER_SHA256, CEO_SEVERITY_MAP, CEO_TEMPLATE_SHA256, ceoArmLine, type CeoArm } from "./ceo-outcome.ts";
import { CEO_RUN_PLAN_ARM, forcedPrefixOk, isCeoRunArm } from "./ceo-arms.ts";
import { ENFORCED_ARM, GATE_CONFIG } from "./skill-gates.ts";
import { PV_LENS } from "./product-value.ts";
import { pvMain } from "./pv-cli.ts";
import { ER_LENS } from "./eng-review.ts";
import { erMain } from "./er-cli.ts";
import { prTextProblem, TOLD_COMMANDS, TOLD_PR_SHA256, TOLD_PREFIX, TOLD_SHA256, toldArmOf, toldSkill } from "./told.ts";
import { loadCodexArms, type CodexArms } from "./codex.ts";
import { cellCheckMain } from "./rm-check.ts";
import { cellRigDir, cellRunId, composeRigs, loadCellItems, type CellItems } from "./cell-rigs.ts";
import { loadUnitRepos } from "./unit-repos.ts";
import { requireLive } from "../../../lanes/review-models/score/opening.ts";
import { buildUnitRepo, buildUnitTree, DEFAULT_BRANCHES, DEFAULT_INSTALL, historyProblems, UnitError, unitTaskId, type UnitRepo } from "./unit.ts";

type Env = Record<string, string | undefined>;
interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

export const REVIEW_UNITS_HELP = [
  "gstack-evals review-units --suite <id|path> --units <unit ref>...|all --arms <spec>... --models <id>... --out <dir>",
  "    --source <owner/repo>=<clone>... [--passes <n>] [--item <ledger item> --spend-cap <usd> | --lease <open lease id>] [--ledger <path>] [--record <dir>]",
  "    [--base-branch <owner/repo>=<name>]... [--install <owner/repo>=<command>]... [--test <owner/repo>=<command>]...",
  "    [--parallel <n>] [--timeout <s>] [--allowance <usd>] [--severity-map <file>] [--policy <file>] [--date YYYY-MM-DD]",
  "    [--resume] [--repair <note>] [--dry-run]",
  "    [--plan <lens> [--arm-models <arm>=<model>[,<model>]...]] [--sealed-root <dir>]",
  "    [--system-prompt <arm>=sdk-default|claude-code-preset]... [--told-prefix <arm>=<file>]... [--render <arm>=interactive|unattended]...",
  "    [--max-turns <n>] [--session-kind unattended | --arm-session-kind <arm>=unattended...] [--cap-stops] [--reader-map <file>] [--background-wait <s>]",
  "    [--pr-context <dir>] [--no-voice] [--allow-coverage-gaps] [--no-retain-trees] [--strip-arm-bundles]",
  "    [--host claude|codex --codex-arms <file> [--upstream <url>]]",
  "    [--arm-voice <arm>=<model>]... [--voice-cli <dir>] [--arm-models <arm>=<model>[,<model>]...]",
  "    [--unit-repos <dir> in place of --suite and --source] [--order-seed <n>] [--cell-items <file>] [--remove-voice-web-search] [--upstream <url>]",
  "gstack-evals review-units cell-check --gstack <dir> [--codex <bin>] [--out <dir>]: the review-models eval's keyless rig check (rm-check.ts)",
  "",
  "--plan ceo runs plan units (a plan suite): arms none, lens, placebo, gstack=<repo>@<sha>, gstack-<suffix>=<repo>@<sha> (a second",
  "gstack arm, which needs a --told-prefix) and gstack-auto=<repo>@<sha>, each with its plan line and the frozen plan output",
  "block, the rec user, no second model, and no install or test step. --arm-models limits an arm to some of --models.",
  "--plan ceo-outcome runs a ceo-outcome suite under the frozen ceo-outcome block (src/trial/review/ceo-outcome.ts): arms none,",
  "lens, gstack-auto=<repo>@<sha>, gstack-forced=<repo>@<sha> (CEO v2's forced line, from the lens) and gstack-enforced=<repo>@<sha>",
  "(the stage 2 amendment's hook-enforced arm: gstack-forced's prompt, the /plan-ceo-review gate on, its record in trial.json's gate), one follow-up turn,",
  "cap stops always on, gaps listed in arm.json rather than stopping the arm, stops.json for a cap stop, and an --out outside the repo.",
  "--sealed-root names the directory outside the repo that holds a sealed suite.",
  "--lease runs on a lease another command opened (a gstack-evals compare try); a cap stop then exits 10, as compare's does, and any other stop exits 2.",
  "On SIGTERM a --lease run stops its open sessions, removes their containers and settles the lease before it exits 143.",
  "--plan product-value runs the product-value eval's units (src/trial/review/pv-cli.ts); see review-units --plan product-value --help.",
  "--plan eng-review runs the plan-eng-review intentions eval's units (src/trial/review/er-cli.ts); see review-units --plan eng-review --help.",
  "",
  "--system-prompt sets an arm's system prompt: sdk-default (no system prompt option, the default) or claude-code-preset.",
  "--told-prefix gives a code arm's told command the text of a file (one line that opens with the arm's own command, or for a",
  "gstack arm with /ship) in place of the frozen one, and the arm installs the skill that command names. With --plan only a gstack arm takes one: the file's line opens with the lens's command, and the arm's",
  "line becomes that line, a space and \"" + PLAN_ASK + "\". --render serves a gstack stack arm from",
  "its own gstack-modules render of that session kind; on code units only an arm told /review takes one. --max-turns caps each session's model turns (default " + MAX_TURNS + ").",
  "--session-kind unattended sets GSTACK_SESSION_KIND=unattended in every arm's agent env, none included; left out, no arm",
  "gets one. --arm-session-kind sets it for one arm only (repeat it per arm), keyed per arm and recorded in run.json; it can't",
  "run beside --session-kind.",
  "",
  "--allowance caps each session's spend in dollars (default: 1.6M input and 32k output tokens at the model's price).",
  "--cap-stops, code units only, records a code session that the turn cap or the allowance ends as turn_cap or",
  "allowance_stop, scored on the findings it wrote before the stop; left out, both caps keep today's records.",
  "--reader-map writes each code session's readers (the subagents it",
  "launched, named through a map pinned to one gstack commit, such as src/trial/review/reader-maps/gstack-77fe28c39796.json)",
  "to cost.tsv as reader:<name> rows; every gstack arm must run the map's commit and be told /review. run.json records the allowance and the map",
  "when they are set.",
  "",
  "--background-wait bounds how long, in all, a session may sit idle after a turn ends with background work it started still",
  "out (a background Agent or Bash task, or a ScheduleWakeup set while nothing ran), default " + BACKGROUND_WAIT_MS / 1000 + " s. The CLI",
  "takes a turn when that work lands; at the deadline, or at the session timeout while the session sits idle on that work,",
  "the session ends as a missing cell, E_BACKGROUND_DEADLINE, which is a coverage gap, never the arm finding nothing. A",
  "completed session that waited and whose last turn has no json block is scored from its latest turn with a findings",
  "block. run.json records the wait.",
  "",
  "--pr-context, code units only, shows every arm the PR's title and first description: <dir>/<unit id with / # and @ as _>/pr.md,",
  "the layout harness-evals' scripts/review-bugs/build-unit.ts writes, goes after the told prompt's first paragraph (told.ts",
  "TOLD_PR_TEMPLATE), the same for every arm. Every selected unit needs a pr.md with no control character but line feeds and",
  "tabs, or the run is refused. The session key, arm.json's told record and units.json carry the template's and each pr.md's",
  "sha256; left out, every prompt and record is today's.",
  "",
  "--host codex runs code units in Codex CLI (src/trial/review/codex.ts) on models with an openai or openrouter route. Every",
  "arm then takes its effort, hook trust, extra -c settings, gstack config, recorded switches, installer and $skill prompt",
  "prefix from --codex-arms <file>, which also names the Codex binary every session runs; a gstack arm needs a told_prefix, and",
  "--told-prefix, --system-prompt, --render, --reader-map, --cap-stops, --no-voice and --plan do not apply. <name>=none names a no-skill",
  "arm. Each arm's model input is captured keylessly before the first session (captures/). --upstream <url> sends every",
  "model call to that base URL instead of the provider, for keyless checks only: it is refused while a provider key is set, and the proxy gets placeholder keys.",
  "On --host codex the proxy's journal also keeps each request's reasoning field on its request line, so every request's effort can be read.",
  "",
  "--no-voice, host claude only, turns off the Codex second-model voice so Claude Code code-unit arms run without",
  "binding a second provider or injecting OPENAI_API_KEY. run.json records it.",
  "--allow-coverage-gaps, code units only, keeps coverage gaps in arm.json and logs GAPS without adding E_COVERAGE_GAP",
  "to stops, so a completed grid with an isolated timeout, upstream failure or malformed output exits 0 instead of 2;",
  "real CAP_STOP and E_CACHE_STALE stops still exit 10 and 2.",
  "--no-retain-trees skips archiving each built unit tree tarball under <state>/retained/trees and deletes each built",
  "<out>/units/<task>/tree once its planned cells finish (plus unstarted trees and .scratch on exit, preserving partially",
  "settled unit trees for --resume), keeping unit.json, units.json and tree_sha256; intended for dev quick looks.",
  "--strip-arm-bundles trims each gstack stack arm's installed checkout to the target skill bundle and its transitive",
  "runtime helpers (removing .git/, tests, templates, changelogs, and unrelated skills). Off by default so frozen runs",
  "keep identical arm_tree keys; recorded in run.json and cannot be combined with --render.",
  "--queue-reservations waits up to 120 s in the proxy when in-flight reservations on a slot transiently overlap the",
  "slot's allowance while remaining settled allowance still fits the call; off by default and recorded in run.json.",
  "--arm-voice gives a gstack arm's cells that second-model voice in place of the default (gpt-6.1-sol in an Opus cell, none in",
  "any other), on host claude and code units, so one run holds main reviewer by voice cells (the review-models eval). --voice-cli",
  "runs every voice's Codex from <dir> in the arm image, first on PATH, with GSTACK_CODEX_NO_SANDBOX=1, and copies its",
  "rollouts and the gstack state root beside each session's records. Both change the cell's tree, so they join the session key.",
  "On code units --arm-models limits an arm to some of --models (the review-models eval runs the plain arm on Opus only).",
  "",
  "The review-models eval's run (src/trial/review/rm-run.ts writes these): --unit-repos <dir> runs the units gstack-evals rm-supply",
  "build wrote, each repository as built with its stripped config kept (unit-repos.ts); --units names them by full id or all. A",
  "unit whose install or test then fails is refused for every arm and listed in <out>/refused.json. --order-seed puts units in",
  "seeded order with each unit's cells together in one round, also seeded (order.tsv). --cell-items <file> gives every cell its",
  "own ledger item, lease and session allowance, and a retry item for one rerun of a session that ends on a provider or",
  "infrastructure error (cell-rigs.ts). --remove-voice-web-search has the proxy remove a web_search tool from each voice request",
  "and journal it. --upstream works on host claude too, under the same keyless rules.",
].join("\n");

const VALUE = new Set(["--host", "--codex-arms", "--upstream", "--suite", "--passes", "--out", "--ledger", "--record", "--item", "--spend-cap", "--lease", "--repair", "--parallel", "--timeout", "--allowance", "--severity-map", "--policy", "--date", "--plan", "--sealed-root", "--max-turns", "--session-kind", "--reader-map", "--background-wait", "--pr-context", "--unit-repos", "--order-seed", "--cell-items", "--voice-cli"]);
const LIST = new Set(["--units", "--arms", "--models", "--source", "--base-branch", "--install", "--test", "--arm-models", "--system-prompt", "--told-prefix", "--render", "--arm-session-kind", "--arm-voice"]);
const BOOL = new Set(["--resume", "--dry-run", "--cap-stops", "--no-voice", "--allow-coverage-gaps", "--no-retain-trees", "--strip-arm-bundles", "--queue-reservations", "--remove-voice-web-search"]);

class Usage extends Error {}

function parseArgs(argv: readonly string[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (BOOL.has(a)) flags.set(a, []);
    else if (VALUE.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Usage(a + " needs a value");
      if (flags.has(a)) throw new Usage(a + " is given twice");
      flags.set(a, [v]);
    } else if (LIST.has(a)) {
      const vals: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) vals.push(argv[++i]!);
      if (!vals.length) throw new Usage(a + " needs at least one value");
      flags.set(a, [...(flags.get(a) ?? []), ...vals]);
    } else throw new Usage("unknown argument " + JSON.stringify(a));
  }
  return flags;
}

const pairs = (flag: string, values: readonly string[] = []): Map<string, string> =>
  new Map(values.map((v) => {
    const at = v.indexOf("=");
    if (at <= 0 || at === v.length - 1) throw new Usage(flag + " takes <owner/repo>=<value>, not " + JSON.stringify(v));
    return [v.slice(0, at), v.slice(at + 1)];
  }));

const usd = (micros: number) => "$" + (micros / 1_000_000).toFixed(2);
const usdPrecise = (micros: number) => "$" + (micros / 1_000_000).toFixed(6);
const PREFLIGHT_RECOVERY_FILE = "preflight-recovery.json";
const PREFLIGHT_JOURNAL_REL = join("proxy", "preflight-journal.ndjson");
const LOCK_EX_NB = 2 | 4;
const ERRNO_EINTR = 4;
const ERRNO_EWOULDBLOCK = process.platform === "darwin" ? 35 : 11;
let lockLibc: { flock: (fd: number, operation: number) => number; errno: () => number } | null = null;

interface PreflightRecoveryFile {
  schema: 1;
  lease_id: string;
  journal: string;
  owned_lease: boolean;
  created_at: string;
}

interface PreflightPendingRun {
  schema: 1;
  run_id: string;
  out: string;
  item: string;
  cell_id: string | null;
  machine_id: string;
  created_at: string;
}

/**
 * Resolves symlinks on the physical --out path (walking up to the nearest existing ancestor when --out
 * has not been created yet) so two processes targeting the same directory via different symlinks share one identity.
 */
function canonicalOutPath(outDir: string): string {
  let cur = resolve(outDir);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let real = cur;
  try {
    real = realpathSync(cur);
  } catch {
    real = cur;
  }
  return tail.length ? join(real, ...tail) : real;
}

const outHash = (outDir: string): string => createHash("sha256").update(canonicalOutPath(outDir)).digest("hex").slice(0, 32);
export const preflightStateDir = (env: Env, outDir: string): string => join(stateRoot(env), "preflight-recovery", outHash(outDir));
export const pendingRunMarkerPath = (env: Env, outDir: string, targetItem: string, cellSuffix: string | null = null): string => {
  const tag = createHash("sha256").update(targetItem + "\0" + (cellSuffix ?? "")).digest("hex").slice(0, 24);
  return join(preflightStateDir(env, outDir), "pending-run-" + tag + ".json");
};

function preflightLockDir(env: Env): string {
  const base = existsSync("/tmp") ? "/tmp" : tmpdir();
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const dir = join(base, "gstack-evals-review-locks-" + uid);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== "function" || st.uid === process.getuid())) {
      return dir;
    }
  } catch {
    // Fall back to stateRoot below if host temp lock directory cannot be safely verified.
  }
  const fallback = join(stateRoot(env), "preflight-locks");
  mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

const preflightLockPath = (env: Env, outDir: string): string => join(preflightLockDir(env), outHash(outDir) + ".lock");

function loadFlockLib(): { flock: (fd: number, operation: number) => number; errno: () => number } {
  if (lockLibc) return lockLibc;
  const names = process.platform === "darwin" ? ["libc.dylib"] : ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
  const errnoSym = process.platform === "darwin" ? "__error" : "__errno_location";
  let lastErr: unknown = null;
  for (const libName of names) {
    try {
      const lib = dlopen(libName, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        [errnoSym]: { args: [], returns: FFIType.ptr },
      });
      const getErrnoPtr = lib.symbols[errnoSym] as () => number;
      lockLibc = {
        flock: (fd, op) => (lib.symbols.flock as (fd: number, op: number) => number)(fd, op),
        errno: () => {
          const ptr = getErrnoPtr();
          return ptr ? ffiRead.i32(ptr, 0) : 0;
        },
      };
      return lockLibc;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error("E_INTERNAL review-units: could not load libc flock: " + (lastErr instanceof Error ? lastErr.message : String(lastErr)));
}

/**
 * Holds a non-blocking exclusive flock per canonical physical --out directory (independent of XDG_STATE_HOME
 * and symlinks) across recovery, preflight probes, unit build, and rig handoff so overlapping launches cannot
 * settle an active owner's lease.
 */
function acquirePreflightStartupLock(env: Env, outDir: string): number {
  const lockPath = preflightLockPath(env, outDir);
  const libc = loadFlockLib();
  const fd = openSync(lockPath, "a+", 0o600);
  let rc = -1;
  let err = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    rc = libc.flock(fd, LOCK_EX_NB);
    if (rc === 0) break;
    err = libc.errno();
    if (err !== ERRNO_EINTR) break;
  }
  if (rc !== 0) {
    const holder = Buffer.alloc(32);
    const readBytes = readSync(fd, holder, 0, holder.length, 0);
    closeSync(fd);
    if (err === ERRNO_EWOULDBLOCK) {
      const pid = holder.subarray(0, readBytes).toString("utf8").trim() || "unknown";
      throw new LedgerError(
        "E_LEASE_UNSETTLED",
        "another review-units process (pid " + pid + ") is already running preflight or startup for " + canonicalOutPath(outDir) + "; wait for it to finish or stop it before retrying",
      );
    }
    throw new Error("E_INTERNAL review-units: flock failed on " + lockPath + " (errno " + err + ")");
  }
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, String(process.pid));
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function sameLeaseFile(a: LeaseFile, b: LeaseFile): boolean {
  return (
    a.schema === b.schema &&
    a.kind === b.kind &&
    a.item === b.item &&
    a.seq === b.seq &&
    a.lease_id === b.lease_id &&
    a.run_id === b.run_id &&
    a.machine_id === b.machine_id &&
    a.reserved_micros === b.reserved_micros &&
    a.expires_at === b.expires_at &&
    a.created_at === b.created_at &&
    a.beside === b.beside &&
    a.shared === b.shared &&
    (a.holder?.dir ?? null) === (b.holder?.dir ?? null) &&
    (a.holder?.nonce ?? null) === (b.holder?.nonce ?? null)
  );
}

function legacyPriorCapStops(outDir: string): boolean {
  for (const entry of readReviewJournal(outDir).values()) {
    const kind = entry.record?.termination?.kind;
    if (kind === "turn_cap" || kind === "allowance_stop") return true;
  }
  const armsDir = join(outDir, "arms");
  if (existsSync(armsDir)) {
    try {
      for (const name of readdirSync(armsDir)) {
        const armFile = join(armsDir, name, "arm.json");
        if (!existsSync(armFile)) continue;
        try {
          const parsed = JSON.parse(readFileSync(armFile, "utf8")) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "cap_stops")) return true;
        } catch {
          // Ignore unreadable arm.json; journal check above already ran.
        }
      }
    } catch {
      // Ignore unreadable arms directory.
    }
  }
  return false;
}

function priorCommittedMicros(record: string, itemName: string, targetRunId: string): number {
  try {
    const state = readItem(record, itemName);
    if (state.run_id === targetRunId) return state.committed_micros;
  } catch {
    // Missing or unreadable item records are surfaced by checkReviewLedgerAdmissions / openLease.
  }
  return 0;
}

/**
 * Recovers the bound run_id after a failed preflight or pre-rig startup failure (before run.json existed):
 * requires both an active preflight-only pending-run marker under stateRoot for this exact canonical --out
 * (deleted the moment dockerRig starts, so deleted --out dirs of finished runs can never hijack an item)
 * AND every lease on the item in the approval record to be held by this machine for this exact --out dir.
 */
export function recoverFreshPreflightRunId(
  record: string,
  targetItem: string | null,
  outDir: string,
  env: Env = {},
  cellSuffix: string | null = null,
): string | null {
  if (!targetItem) return null;
  const canonicalOut = canonicalOutPath(outDir);
  const pendingPath = pendingRunMarkerPath(env, canonicalOut, targetItem, cellSuffix);
  if (!existsSync(pendingPath)) return null;
  let pending: Partial<PreflightPendingRun>;
  try {
    pending = JSON.parse(readFileSync(pendingPath, "utf8")) as Partial<PreflightPendingRun>;
  } catch {
    return null;
  }
  const here = machineId();
  if (
    pending.schema !== 1 ||
    typeof pending.run_id !== "string" ||
    !pending.run_id ||
    pending.out !== canonicalOut ||
    pending.item !== targetItem ||
    (pending.cell_id ?? null) !== cellSuffix ||
    pending.machine_id !== here
  ) {
    return null;
  }
  try {
    const state = readItem(record, targetItem);
    if (!state.run_id || state.leases.length === 0) return null;
    if (!state.leases.every((l) => l.lease.holder?.dir === canonicalOut && l.lease.machine_id === here)) return null;
    const expectedRunId = cellSuffix !== null ? cellRunId(pending.run_id, cellSuffix) : pending.run_id;
    return state.run_id === expectedRunId ? pending.run_id : null;
  } catch {
    return null;
  }
}

function settleReviewLeaseIfNeeded(
  record: string,
  ledgerRef: Resolved,
  leaseId: string,
  capStopScope?: string,
): { settledNow: boolean; confirmedClosed: boolean; close: CloseFile | null } {
  const local = openLocalLedger(ledgerRef);
  try {
    const lease = local.getLease(leaseId);
    if (!lease) {
      return { settledNow: false, confirmedClosed: false, close: null };
    }
    if (lease.state === "settled" || lease.state === "reconciled") {
      return { settledNow: false, confirmedClosed: true, close: lease.close ?? null };
    }
    const close = settleLease(record, local, leaseId, undefined, capStopScope);
    return { settledNow: true, confirmedClosed: true, close };
  } finally {
    local.close();
  }
}

async function recoverReviewPreflight(record: string, ledgerRef: Resolved, outDir: string, env: Env): Promise<void> {
  const canonicalOut = canonicalOutPath(outDir);
  const stateDir = preflightStateDir(env, canonicalOut);
  const candidatePaths = [join(canonicalOut, PREFLIGHT_RECOVERY_FILE), join(stateDir, PREFLIGHT_RECOVERY_FILE)].filter(
    (p, i, arr) => arr.indexOf(p) === i && existsSync(p),
  );
  if (candidatePaths.length === 0) return;

  const local = openLocalLedger(ledgerRef);
  try {
    for (const recoveryPath of candidatePaths) {
      let rec: Partial<PreflightRecoveryFile>;
      try {
        rec = JSON.parse(readFileSync(recoveryPath, "utf8")) as Partial<PreflightRecoveryFile>;
      } catch {
        rmSync(recoveryPath, { force: true });
        continue;
      }
      if (typeof rec.lease_id !== "string" || !rec.lease_id) {
        rmSync(recoveryPath, { force: true });
        continue;
      }
      const lease = local.getLease(rec.lease_id);
      if (!lease) {
        // The supplied --ledger does not hold this lease (e.g. a retry passed the wrong --ledger).
        // Preserve the recovery marker so a retry with the matching ledger can reconcile and settle it.
        continue;
      }
      const journalPath = typeof rec.journal === "string" ? rec.journal : "";
      const trialJournalPath = join(canonicalOut, "proxy", "journal.ndjson");
      const journals = [journalPath, trialJournalPath].filter((p, i, arr) => Boolean(p) && arr.indexOf(p) === i && existsSync(p));
      for (const jp of journals) {
        await reconcileJournal(jp, local);
      }
      const stops = journals.flatMap((jp) => journalCapStops(jp));
      const stopScope = stops.includes(rec.lease_id) ? (journaledStop(local, rec.lease_id, { cap_stops: stops }) ?? "cap") : undefined;
      if (rec.owned_lease) {
        if (lease.state !== "settled" && lease.state !== "reconciled") {
          settleLease(record, local, rec.lease_id, undefined, stopScope);
        }
      } else if (stopScope) {
        local.stageStop(rec.lease_id, stopScope);
      }
      rmSync(recoveryPath, { force: true });
    }
  } finally {
    local.close();
  }
}

function formatPreflightMeteringNote(summary: ProviderPreflightMeteringSummary, settledLease: boolean): string {
  return (
    "preflight metered " +
    summary.attempted +
    " probe(s) (" +
    summary.succeeded +
    " succeeded, " +
    summary.failed +
    " failed): spent " +
    usdPrecise(summary.spentMicros) +
    (summary.unknownMicros ? ", unknown " + usdPrecise(summary.unknownMicros) : "") +
    " on " +
    (settledLease ? "settled " : "") +
    "lease " +
    summary.leaseId
  );
}

export interface ReviewUnitsGateOptions {
  /** Injectable fetch for keyless tests of the pre-fleet gate (never a bypass). */
  preflightFetch?: FetchLike;
  /** Injectable selftest runner for keyless tests of the pre-fleet gate (never a bypass). */
  preflightSelftest?: SelftestRunner;
  /** Optional per-probe slot allowance ceiling in micro-dollars (defaults to 1_000_000 = $1.00; lease cap still enforces overall budget). */
  preflightProbeAllowanceMicros?: number;
}

/** Sums cellItems cell caps and optional retry cap in rounded integer micro-dollars (zero float drift). */
export function sumCellItemsCapMicros(cellItems: CellItems): number {
  return (
    Object.values(cellItems.cells).reduce((sum, c) => sum + Math.round(c.cap_usd * 1_000_000), 0) +
    (cellItems.retry ? Math.round(cellItems.retry.cap_usd * 1_000_000) : 0)
  );
}

/**
 * Verifies ledger lease eligibility and required trial rig admission before live Check B probes run.
 * Throws registered LedgerError codes (E_LEDGER_MISSING, E_ITEM_BOUND, CAP_STOP, E_LEASE_UNSETTLED,
 * E_RIG_UNPROVEN, or E_LEDGER_RECORD on a damaged record) so billable probes never run on an item openLease will refuse.
 */
export function checkReviewLedgerAdmissions(
  record: string,
  entries: ReadonlyArray<{ item: string; runId: string; capMicros: number }>,
  dockerBin: string,
): void {
  const cachedFingerprints = new Map<string, ReturnType<typeof hostFingerprint>>();
  const checkAdmission = rigAdmission({
    proof: "trial",
    fingerprint: (proof) => {
      let fp = cachedFingerprints.get(proof);
      if (!fp) {
        fp = hostFingerprint(proof, dockerBin);
        cachedFingerprints.set(proof, fp);
      }
      return fp;
    },
  });
  const plannedMicrosByItem = new Map<string, number>();
  const slotsByItem = new Map<string, number>();
  const nowIso = new Date().toISOString();
  for (const entry of entries) {
    const state = readItem(record, entry.item);
    if (state.cap_micros === null) {
      throw new LedgerError(
        "E_LEDGER_MISSING",
        "no approved cap is on record for line item " +
          entry.item +
          " in " +
          record +
          "; record it with gstack-evals ledger init before running paid probes",
      );
    }
    if (state.run_id !== null && state.run_id !== entry.runId) {
      throw new LedgerError(
        "E_ITEM_BOUND",
        "line item " + entry.item + " is bound to run " + state.run_id + ", so run " + entry.runId + " cannot spend from it",
      );
    }
    const stop = capStopRefusal(state);
    if (stop) throw stop;
    if (state.open) {
      throw new LedgerError(
        "E_LEASE_UNSETTLED",
        "lease " +
          state.open.lease_id +
          " on line item " +
          entry.item +
          " (machine " +
          state.open.machine_id +
          ", " +
          usd(state.open.reserved_micros) +
          ") is still open; settle or reconcile it before running paid probes",
      );
    }
    const left = state.cap_micros - state.committed_micros;
    const needed = (plannedMicrosByItem.get(entry.item) ?? 0) + entry.capMicros;
    if (!Number.isSafeInteger(entry.capMicros) || entry.capMicros <= 0 || needed > left) {
      throw new LedgerError(
        "CAP_STOP",
        "line item " +
          entry.item +
          " has " +
          usd(Math.max(left, 0)) +
          " left of its " +
          usd(state.cap_micros) +
          " cap (" +
          usd(state.committed_micros) +
          " committed); this launch asks for " +
          usd(needed),
      );
    }
    plannedMicrosByItem.set(entry.item, needed);
    if (state.admission !== "required") continue;
    const offset = (slotsByItem.get(entry.item) ?? 0) + 1;
    slotsByItem.set(entry.item, offset);
    const seq = state.leases.length + offset;
    const candidate: LeaseFile = {
      schema: 1,
      kind: "lease",
      item: entry.item,
      seq,
      lease_id: entry.item + "." + String(seq).padStart(4, "0") + ".000000",
      run_id: entry.runId,
      machine_id: machineId(),
      reserved_micros: entry.capMicros,
      expires_at: nowIso,
      created_at: nowIso,
    };
    const unproven = checkAdmission(record, candidate);
    if (unproven) {
      throw new LedgerError(
        "E_RIG_UNPROVEN",
        "line item " + entry.item + " requires admission, and a review-units grid needs the trial proof: " + unproven,
      );
    }
  }
}

export async function main(argv: string[], io: Io = { out: console.log, err: console.error }, env: Env = process.env, gateOpts: ReviewUnitsGateOptions = {}): Promise<number> {
  if (argv.some((a, i) => a === "--plan" && argv[i + 1] === PV_LENS)) return pvMain(argv, io, env);
  if (argv.some((a, i) => a === "--plan" && argv[i + 1] === ER_LENS)) return erMain(argv, io, env);
  if (argv[0] === "cell-check") return cellCheckMain(argv.slice(1), io);
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(REVIEW_UNITS_HELP);
    return 0;
  }
  try {
    return await reviewUnits(argv, io, env, gateOpts);
  } catch (e) {
    if (e instanceof Usage) {
      io.err("E_USAGE review-units: " + e.message);
      io.err(REVIEW_UNITS_HELP);
      return 2;
    }
    const message = (e as Error).message;
    const code = (e as { code?: unknown }).code;
    io.err(/^(?:E_[A-Z_]+|CAP_STOP)[: ]/.test(message) ? message : (typeof code === "string" && /^(?:E_[A-Z_]+|CAP_STOP)$/.test(code) ? code : "E_INTERNAL") + " review-units: " + message);
    return 2;
  }
}

async function reviewUnits(argv: string[], io: Io, env: Env, gateOpts: ReviewUnitsGateOptions = {}): Promise<number> {
  const flags = parseArgs(argv);
  if (flags.has("--cell-items") && !flags.has("--dry-run")) requireLive("review-units --cell-items");
  const one = (f: string) => flags.get(f)?.[0] ?? null;
  const unitRepos = one("--unit-repos");
  if (unitRepos !== null && (flags.has("--suite") || flags.has("--source") || flags.has("--sealed-root"))) throw new Usage("--unit-repos takes its units from a build dir, so it runs without --suite, --source and --sealed-root");
  for (const f of [...(unitRepos === null ? ["--suite"] : []), "--units", "--arms", "--models", "--out"]) if (!flags.has(f)) throw new Usage("needs " + f);
  const dry = flags.has("--dry-run");
  const resume = flags.has("--resume");
  const host = (one("--host") ?? "claude") as Host;
  if (host !== "claude" && host !== "codex") throw new Usage("--host takes claude or codex");
  const codexOnly = ["--codex-arms"].filter((f) => flags.has(f));
  if (host === "claude" && codexOnly.length) throw new Usage(codexOnly.join(" and ") + " run with --host codex");
  if (host === "codex") {
    const claudeOnly = ["--plan", "--told-prefix", "--system-prompt", "--render", "--reader-map", "--cap-stops", "--no-voice", "--arm-models", "--arm-voice", "--voice-cli"].filter((f) => flags.has(f));
    if (claudeOnly.length) throw new Usage(claudeOnly.join(", ") + " run on host claude only");
    if (!flags.has("--codex-arms")) throw new Usage("--host codex needs --codex-arms <file>");
  }
  const upstream = one("--upstream");
  if (upstream !== null && ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"].some((k) => env[k])) throw new Usage("--upstream is for keyless checks, and a provider key is set in this environment; unset it, or leave out --upstream");
  let loaded: ReturnType<typeof loadSuite>;
  let prebuilt: ReturnType<typeof loadUnitRepos> | null = null;
  try {
    if (unitRepos !== null) prebuilt = loadUnitRepos(unitRepos, flags.get("--units") ?? []);
    loaded = prebuilt ? { suite: prebuilt.suite, path: join(resolve(unitRepos!), "units.json"), sha256: prebuilt.sha256, stub: null } : loadSuite(one("--suite")!, { sealedRoot: one("--sealed-root") });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const { suite } = loaded;
  const planFlag = one("--plan");
  if (planFlag !== null && !isPlanLens(planFlag) && planFlag !== CEO_LENS) throw new Usage("--plan takes a lens: " + [...Object.keys(PLAN_LENSES), CEO_LENS, PV_LENS, ER_LENS].join(", "));
  const ceo = planFlag === CEO_LENS;
  const lens: PlanLens | null = ceo ? "ceo" : (planFlag as PlanLens | null);
  if (ceo && suite.kind !== "ceo-outcome") throw new Usage("--plan ceo-outcome needs a ceo-outcome suite, and suite " + suite.id + " is " + suite.kind + "\n  fix: pass a ceo-outcome suite with --suite, or another --plan for this one");
  if (!ceo && suite.kind === "ceo-outcome") throw new Usage("suite " + suite.id + " is a ceo-outcome suite; pass --plan ceo-outcome\n  fix: rerun with --plan ceo-outcome");
  if (!ceo && (suite.kind === "plan") !== (lens !== null)) throw new Usage(lens ? "--plan needs a plan suite, and suite " + suite.id + " is " + suite.kind : "suite " + suite.id + " is a plan suite; pass --plan <lens>");
  if (lens && (flags.has("--arm-voice") || flags.has("--voice-cli"))) throw new Usage("--arm-voice and --voice-cli run on code units; plan units run no second model");
  const refs = flags.get("--units")!;
  const units: Unit[] = prebuilt ? prebuilt.units : refs.length === 1 && refs[0] === "all" ? [...suite.units] : refs.map((ref) => {
    const r = resolveUnit(suite, ref);
    if (!r.unit) throw new Usage("--units: " + r.problem);
    return r.unit;
  });
  if (new Set(units.map((u) => u.id)).size !== units.length) throw new Usage("--units names a unit twice");
  const policyFile = one("--policy") ?? DEFAULT_POLICY;
  const policy = loadPolicy(policyFile);
  if ("problem" in policy) throw new Usage("--policy " + policyFile + ": " + policy.problem);
  const models = flags.get("--models")!;
  for (const m of models) {
    const provider = providerOf(policy as LoadedPolicy, m);
    if (!provider || !HOST_PROVIDERS[host].includes(provider)) throw new Usage("--models: " + m + " has no " + (host === "claude" ? "Claude Code route in the policy (anthropic or openrouter)" : "Codex route in the policy (openai or openrouter)"));
    const problem = (policy as LoadedPolicy).policy.models[m]?.smoke_only ? modelProblem(policy as LoadedPolicy, m, "subject", { smoke: false, item: one("--item") }) : null;
    if (problem) throw new Usage("--models: " + problem);
  }
  const specs: ArmSpec[] = flags.get("--arms")!.map((s) => {
    if (s === "none") return { name: "none", kind: "bare" };
    if (/^[a-z][a-z0-9_-]*=none$/.test(s)) return { name: s.slice(0, s.indexOf("=")), kind: "bare" };
    if (lens && s === "lens") return { name: "lens", kind: "bare" };
    if (lens && s === "placebo") return { name: "placebo", kind: "placebo", of: "gstack" };
    const at = s.indexOf("=");
    if (at <= 0 || !/^[a-z][a-z0-9_-]*$/.test(s.slice(0, at))) throw new Usage("--arms takes none or <name>=<repo>@<sha>[:<subtree>], not " + JSON.stringify(s));
    const stack = parseStackRef(s.slice(at + 1));
    if (typeof stack === "string") throw new Usage("--arms " + s.slice(0, at) + ": " + stack);
    return { name: s.slice(0, at), kind: "stack", stack, install: { ...stackKind(stack)?.install } };
  });
  if (new Set(specs.map((a) => a.name)).size !== specs.length) throw new Usage("--arms names an arm twice");
  const perArm = (flag: string, values: readonly string[] | null): Map<string, string> => {
    const m = new Map<string, string>();
    for (const v of flags.get(flag) ?? []) {
      const at = v.indexOf("=");
      const arm = v.slice(0, at);
      const value = v.slice(at + 1);
      if (at <= 0 || !value) throw new Usage(flag + " takes <arm>=<value>, not " + JSON.stringify(v));
      if (!specs.some((a) => a.name === arm)) throw new Usage(flag + " names arm " + arm + ", which --arms does not run");
      if (m.has(arm)) throw new Usage(flag + " names arm " + arm + " twice");
      if (values && !values.includes(value)) throw new Usage(flag + " gives arm " + arm + " " + JSON.stringify(value) + "; it takes " + values.join(" or "));
      m.set(arm, value);
    }
    return m;
  };
  const systemPrompts = perArm("--system-prompt", SYSTEM_PROMPTS);
  const voices = perArm("--arm-voice", null);
  for (const [name, voice] of voices) {
    const spec = specs.find((a) => a.name === name)!;
    if (spec.kind !== "stack" || toldArmOf(spec) !== "gstack") throw new Usage("--arm-voice names arm " + name + ", which is not a gstack stack arm (<name>=<gstack repo>@<sha>)");
    const provider = providerOf(policy as LoadedPolicy, voice);
    if (provider !== "openai" && provider !== "openrouter") throw new Usage("--arm-voice gives arm " + name + " the voice " + voice + ", which has no Codex route in the policy (openai or openrouter)");
  }
  const voiceCli = one("--voice-cli");
  if (voiceCli !== null && !/^\/[\w./-]+$/.test(voiceCli)) throw new Usage("--voice-cli takes an absolute directory in the arm image, such as /opt/codex-0.170.0/bin");
  const renders = perArm("--render", ["interactive", "unattended"]);
  for (const name of renders.keys()) {
    const spec = specs.find((a) => a.name === name)!;
    if (spec.kind !== "stack" || toldArmOf(spec) !== "gstack") throw new Usage("--render names arm " + name + ", which is not a gstack stack arm (<name>=<gstack repo>@<sha>)");
  }
  const prefixes = new Map([...perArm("--told-prefix", null)].map(([arm, file]) => {
    try {
      return [arm, readFileSync(file, "utf8").replace(/\n$/, "")] as const;
    } catch (e) {
      throw new Usage("--told-prefix " + arm + ": " + (e as Error).message);
    }
  }));
  const maxTurns = Number(one("--max-turns") ?? MAX_TURNS);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw new Usage("--max-turns must be a whole number from 1");
  const sessionKind = one("--session-kind");
  if (sessionKind !== null && sessionKind !== "unattended") throw new Usage("--session-kind takes unattended; leave it out for no session kind");
  const armKinds = perArm("--arm-session-kind", ["unattended"]);
  if (armKinds.size && sessionKind !== null) throw new Usage("--arm-session-kind sets one arm's session kind, and --session-kind sets every arm's; pass one of them\n  fix: name each arm that runs unattended with --arm-session-kind, and leave out --session-kind");
  const backgroundWaitS = Number(one("--background-wait") ?? BACKGROUND_WAIT_MS / 1000);
  if (!Number.isSafeInteger(backgroundWaitS) || backgroundWaitS < 1) throw new Usage("--background-wait must be whole seconds, at least 1");
  const arms: ReviewArm[] = specs.map((a) => {
    if (ceo) {
      const plan = planArmFor(a);
      if (!isCeoRunArm(a.name) || plan !== CEO_RUN_PLAN_ARM[a.name]) throw new Usage("arm " + a.name + " (" + a.kind + "): --plan ceo-outcome runs arms none, lens, gstack-auto and gstack-forced, and the stage 2 arm gstack-enforced (gstack-auto=<gstack repo>@<sha>, gstack-forced=<gstack repo>@<sha>, gstack-enforced=<gstack repo>@<sha>)\n  fix: run only those five arms, by those names");
      const prefix = prefixes.get(a.name);
      if (prefix !== undefined && !forcedPrefixOk(a.name, prefix)) throw new Usage("--told-prefix " + a.name + ": the ceo-outcome lens takes its line from the lens, and only gstack-forced's and gstack-enforced's is CEO v2's forced line\n  fix: leave out --told-prefix");
      return { name: a.name, told: plan, ...(systemPrompts.has(a.name) ? { systemPrompt: systemPrompts.get(a.name) as SystemPrompt } : {}), ...(prefix !== undefined ? { toldPrefix: prefix } : {}) };
    }
    if (lens) {
      const plan = planArmFor(a);
      if (!plan) throw new Usage("arm " + a.name + " (" + a.kind + "): plan units run none, lens, placebo, gstack=<gstack repo>@<sha>, gstack-<suffix>=<gstack repo>@<sha> and gstack-auto=<gstack repo>@<sha>");
      const prefix = prefixes.get(a.name);
      const refused = prefix === undefined ? null : planPrefixProblem(plan, lens, prefix);
      if (refused) throw new Usage("--told-prefix " + a.name + ": " + refused);
      const lone = planNoPrefixProblem(a.name, plan, prefix);
      if (lone) throw new Usage(lone);
      if (plan === "gstack-auto" && GSTACK_AUTO.min_version === null) throw new Usage("arm gstack-auto: " + gstackAutoProblem(null));
      return { name: a.name, told: plan, ...(systemPrompts.has(a.name) ? { systemPrompt: systemPrompts.get(a.name) as SystemPrompt } : {}), ...(prefix !== undefined ? { toldPrefix: prefix } : {}) };
    }
    const told = toldArmOf(a);
    if (!told) throw new Usage("arm " + a.name + " (" + a.kind + "): review units run none, gstack, pstack and tstack arms only");
    const prefix = prefixes.get(a.name);
    if (prefix !== undefined) {
      if (told === "none") throw new Usage("arm " + a.name + " runs no told command, so it takes no --told-prefix");
      const control = prefixControlProblem(prefix);
      if (control) throw new Usage("--told-prefix " + a.name + ": " + control);
      if (!/^\/\S+( [^\n]*)?$/.test(prefix)) throw new Usage("--told-prefix " + a.name + ": the prefix must be one line that opens with the arm's command, such as " + JSON.stringify(TOLD_PREFIX[told]));
      if (!TOLD_COMMANDS[told].includes(prefix.split(" ")[0]!)) throw new Usage("--told-prefix " + a.name + " opens with " + prefix.split(" ")[0] + ", but the arm's told command opens with " + TOLD_COMMANDS[told].join(" or "));
    }
    const command = (prefix ?? TOLD_PREFIX[told]).split(" ")[0];
    if (renders.has(a.name) && command !== "/review") throw new Usage("--render names arm " + a.name + ", whose told prefix opens with " + command + "; the install checks a render's start line only in the review and investigate skills, so --render takes only an arm told /review");
    return { name: a.name, told, ...(systemPrompts.has(a.name) ? { systemPrompt: systemPrompts.get(a.name) as SystemPrompt } : {}), ...(prefix !== undefined ? { toldPrefix: prefix } : {}) };
  });
  for (const a of arms) if (armKinds.has(a.name)) a.sessionKind = "unattended";
  let codexArms: CodexArms | null = null;
  if (host === "codex") {
    try {
      codexArms = loadCodexArms(one("--codex-arms")!, arms.map((a) => a.name));
    } catch (e) {
      throw new Usage((e as Error).message.replace(/^E_USAGE: /, ""));
    }
    for (const a of arms) {
      const spec = codexArms.arms[a.name]!;
      const armSpec = specs.find((x) => x.name === a.name)!;
      if (a.told === "gstack" && spec.told_prefix === null) throw new Usage("--codex-arms: arm " + a.name + " runs gstack, so it needs a told_prefix that opens with its $skill mention, such as $review");
      if (a.told === "none" && (spec.told_prefix !== null || spec.install !== null)) throw new Usage("--codex-arms: arm " + a.name + " runs no skill, so it takes no told_prefix and no install");
      if (a.told !== "gstack" && (Object.keys(spec.gstack_config).length || spec.switches.length)) throw new Usage("--codex-arms: arm " + a.name + " installs no gstack, so it takes no gstack_config and no switches");
      if (spec.told_prefix !== null) a.toldPrefix = spec.told_prefix;
      if (spec.install !== null && armSpec.kind === "stack") armSpec.install.codex = spec.install;
    }
  }
  const mapFile = one("--reader-map");
  const readerMap = mapFile === null ? null : loadReaderMap(mapFile);
  if (readerMap && "problem" in readerMap) throw new Usage("--reader-map " + mapFile + ": " + readerMap.problem);
  if (readerMap && lens) throw new Usage("--reader-map runs on code units, not with --plan");
  const capStops = flags.has("--cap-stops");
  if (capStops && lens) throw new Usage("--cap-stops runs on code units, not with --plan");
  const noVoice = flags.has("--no-voice");
  const allowCoverageGaps = flags.has("--allow-coverage-gaps");
  const noRetainTrees = flags.has("--no-retain-trees");
  const stripArmBundles = flags.has("--strip-arm-bundles");
  if (stripArmBundles && renders.size > 0) throw new Usage("--strip-arm-bundles cannot be combined with --render (a rendered arm needs gstack template sources during install)");
  const queueReservations = flags.has("--queue-reservations");
  if (allowCoverageGaps && lens) throw new Usage("--allow-coverage-gaps runs on code units, not with --plan");
  const prDir = one("--pr-context");
  if (prDir !== null && lens) throw new Usage("--pr-context runs on code units, not with --plan");
  const prTexts = new Map<string, string>();
  const prRefused: string[] = [];
  for (const u of prDir === null ? [] : units) {
    const file = join(prDir!, u.id.replace(/[/#@]/g, "_"), "pr.md");
    try {
      const text = readFileSync(file, "utf8");
      const problem = prTextProblem(text);
      if (problem) prRefused.push(u.id + ": " + file + ": " + problem);
      else prTexts.set(u.id, text);
    } catch (e) {
      prRefused.push(u.id + ": " + (e as Error).message);
    }
  }
  if (prRefused.length) throw new Usage("--pr-context " + prDir + " gives every selected unit its PR text or none, and " + prRefused.length + " of " + units.length + " units cannot take it:\n  " + prRefused.join("\n  ") + "\n  fix: build each unit's pr.md with build-unit.ts, or leave out --pr-context to run every unit without it");
  if (readerMap && "map" in readerMap) for (const a of specs) {
    if (a.kind !== "stack" || toldArmOf(a) !== "gstack") continue;
    const command = (prefixes.get(a.name) ?? TOLD_PREFIX.gstack).split(" ")[0];
    if (command !== "/review") throw new Usage("--reader-map " + mapFile + " names /review's readers, and arm " + a.name + "'s told prefix opens with " + command + ", so cost.tsv would misname its readers; leave out --reader-map for that arm's run");
    const pin = readerMap.map.gstack;
    if (a.stack.repo !== pin.repo || a.stack.sha !== pin.sha) throw new Usage("--reader-map " + mapFile + " is pinned to " + pin.repo + "@" + pin.sha + ", and arm " + a.name + " runs " + a.stack.repo + "@" + a.stack.sha + "; use a map for that commit");
  }
  if (lens && specs.some((a) => a.kind === "placebo") && !specs.some((a) => a.name === "gstack")) throw new Usage("the placebo arm is generated from the gstack arm, so --arms needs gstack=<repo>@<sha> too");
  if (lens && specs.some((a) => a.kind === "placebo") && prefixes.has("gstack")) throw new Usage("the placebo arm runs the gstack arm's default line, so arm gstack takes no --told-prefix beside it; give the forced line to a gstack-<suffix> arm");
  const armModels = new Map<string, string[]>();
  for (const v of flags.get("--arm-models") ?? []) {
    const at = v.indexOf("=");
    const arm = v.slice(0, at);
    const list = v.slice(at + 1).split(",").filter(Boolean);
    if (at <= 0 || !list.length) throw new Usage("--arm-models takes <arm>=<model>[,<model>], not " + JSON.stringify(v));
    if (!arms.some((a) => a.name === arm)) throw new Usage("--arm-models names arm " + arm + ", which --arms does not run");
    if (armModels.has(arm)) throw new Usage("--arm-models names arm " + arm + " twice");
    for (const m of list) if (!models.includes(m)) throw new Usage("--arm-models gives arm " + arm + " model " + m + ", which --models does not run");
    armModels.set(arm, list);
  }
  const modelsOf = (arm: string) => armModels.get(arm) ?? models;
  const ids = new Map<string, string>();
  for (const a of arms) for (const m of modelsOf(a.name)) {
    const id = armId(a.name, m);
    if (!ARM_ID.test(id)) throw new Usage("arm id " + JSON.stringify(id) + " (arm " + a.name + ", model " + m + ") does not match " + ARM_ID + "; use a shorter arm name");
    const pair = a.name + " on " + m;
    if (ids.has(id)) throw new Usage("arm id " + JSON.stringify(id) + " names both " + ids.get(id) + " and " + pair + "; rename an arm or drop one of the models");
    ids.set(id, pair);
  }
  const orderFlag = one("--order-seed");
  const orderSeed = orderFlag === null ? null : Number(orderFlag);
  if (orderSeed !== null && (!/^\d+$/.test(orderFlag!) || !Number.isSafeInteger(orderSeed))) throw new Usage("--order-seed takes a whole number");
  const cellItemsFile = one("--cell-items");
  if (cellItemsFile !== null && ["--item", "--spend-cap", "--allowance", "--lease"].some((f) => flags.has(f))) throw new Usage("--cell-items gives each cell its own item, cap and allowance, so it runs without --item, --spend-cap, --allowance and --lease");
  if (cellItemsFile !== null && (host !== "claude" || lens)) throw new Usage("--cell-items runs code units on host claude");
  let cellItems: CellItems | null = null;
  try {
    cellItems = cellItemsFile === null ? null : loadCellItems(cellItemsFile, [...ids.keys()]);
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const removeWebSearch = flags.has("--remove-voice-web-search");
  if (removeWebSearch && (host !== "claude" || lens)) throw new Usage("--remove-voice-web-search acts on a gstack arm's voice, on host claude and code units");
  const skills = Object.fromEntries(arms.flatMap((a) => {
    const skill = lens ? planSkill(a.told as Parameters<typeof planSkill>[0], lens) : toldSkill(a.told as Parameters<typeof toldSkill>[0], a.toldPrefix);
    return skill ? [[a.name, skill]] : [];
  }));
  const passes = Number(one("--passes") ?? "1");
  if (!Number.isSafeInteger(passes) || passes < 1 || passes > 20) throw new Usage("--passes must be a whole number from 1 to 20");
  const parallel = Number(one("--parallel") ?? "4");
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Usage("--parallel must be a whole number from 1");
  const timeoutS = Number(one("--timeout") ?? "3600");
  if (!Number.isSafeInteger(timeoutS) || timeoutS < 60) throw new Usage("--timeout must be whole seconds, at least 60");
  const allowanceFlag = one("--allowance");
  const allowance = allowanceFlag === null ? null : Math.round(Number(allowanceFlag) * 1_000_000);
  if (allowance !== null && !(allowance > 0)) throw new Usage("--allowance must be a positive number of dollars");
  const leaseFlag = one("--lease");
  if (leaseFlag !== null && (one("--item") !== null || one("--spend-cap") !== null)) throw new Usage("--lease names its line item and amount; leave out --item and --spend-cap");
  const record = recordPath(one("--record") ?? undefined, env).path;
  const dockerBin = env.GSTACK_EVALS_DOCKER_BIN || "docker";
  let held: LeaseFile | null = null;
  try {
    held = leaseFlag === null ? null : exportLease(record, leaseFlag);
    const unproven =
      held && ledgerStatus(record, held.item)[0]?.admission === "required"
        ? rigAdmission({ proof: "trial", fingerprint: (proof) => hostFingerprint(proof, dockerBin) })(record, held)
        : null;
    if (unproven) throw new Usage("E_RIG_UNPROVEN line item " + held!.item + " requires admission, and a review-units grid needs the trial proof: " + unproven);
  } catch (e) {
    if (e instanceof LedgerError) throw new Usage(e.code + " " + e.message);
    throw e;
  }
  const capFlag = one("--spend-cap");
  const cap = held ? held.reserved_micros : capFlag === null ? null : Math.round(Number(capFlag) * 1_000_000);
  if (cap !== null && !(cap > 0)) throw new Usage("--spend-cap must be a positive number of dollars");
  const date = one("--date") ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Usage("--date must be YYYY-MM-DD");
  const sources = pairs("--source", flags.get("--source"));
  const branches = pairs("--base-branch", flags.get("--base-branch"));
  const installs = pairs("--install", flags.get("--install"));
  const tests = pairs("--test", flags.get("--test"));
  for (const repo of new Set(units.filter((u) => !prebuilt?.repos.has(u.id)).map((u) => u.repo))) {
    if (!sources.has(repo)) throw new Usage("no --source for " + repo + "; name a full local clone as " + repo + "=<path>");
    if (!branches.has(repo) && !DEFAULT_BRANCHES[repo]) throw new Usage("no base branch is known for " + repo + "; pass --base-branch " + repo + "=<name>");
  }
  let severityMap: Record<string, unknown> | undefined = lens ? Object.fromEntries(arms.map((a) => [a.name, ceo ? CEO_SEVERITY_MAP : PLAN_SEVERITY_MAP])) : undefined;
  const severityFile = one("--severity-map");
  if (severityFile) {
    try {
      severityMap = JSON.parse(readFileSync(severityFile, "utf8"));
    } catch (e) {
      throw new Usage("--severity-map " + severityFile + ": " + (e as Error).message);
    }
  }
  const out = canonicalOutPath(one("--out")!);
  if (ceo && insideRepo(out)) throw new Usage("a ceo-outcome run holds review text, and --out " + out + " is inside the repo\n  fix: pass an --out outside the repo");
  const sealedCatalogs = !suite.sealed && readsSealedRoot(suite);
  if ((suite.sealed || sealedCatalogs) && insideRepo(out)) throw new Usage("suite " + suite.id + (suite.sealed ? " is sealed" : " reads catalogs under the sealed root") + ", and --out " + out + " is inside the repo; write sealed runs outside it");
  const sealedSink = sealedSinkProblem({ id: suite.id, sealed: suite.sealed, sealedCatalogs }, env);
  if (sealedSink) throw new Usage(sealedSink);
  const runFile = join(out, "run.json");
  const allowanceUsd = allowance === null ? null : allowance / 1_000_000;
  const mapPin = readerMap && "map" in readerMap ? { file: mapFile!, sha256: readerMap.sha256, gstack: readerMap.map.gstack } : null;
  const prior = resume && existsSync(runFile) ? (JSON.parse(readFileSync(runFile, "utf8")) as { run_id: string; max_turns?: number; session_kind?: string | null; allowance_usd?: number; reader_map?: { sha256: string }; background_wait_s?: number; arm_session_kinds?: Record<string, string> }) : null;
  const priorWait = prior?.background_wait_s ?? BACKGROUND_WAIT_MS / 1000;
  if (prior && ((prior.max_turns ?? MAX_TURNS) !== maxTurns || (prior.session_kind ?? null) !== sessionKind || (prior.allowance_usd ?? null) !== allowanceUsd || (prior.reader_map?.sha256 ?? null) !== (mapPin?.sha256 ?? null) || priorWait !== backgroundWaitS)) {
    const waits = prior.background_wait_s !== undefined || backgroundWaitS !== BACKGROUND_WAIT_MS / 1000;
    const r2 = prior.allowance_usd !== undefined || prior.reader_map !== undefined || allowanceUsd !== null || mapPin !== null;
    const was = r2 ? "max turns " + (prior.max_turns ?? MAX_TURNS) + ", session kind " + (prior.session_kind ?? "not set") + ", allowance " + (prior.allowance_usd === undefined ? "default" : "$" + prior.allowance_usd) + " and reader map " + (prior.reader_map?.sha256 ?? "none") : "max turns " + (prior.max_turns ?? MAX_TURNS) + " and session kind " + (prior.session_kind ?? "not set");
    const now = r2 ? maxTurns + ", " + (sessionKind ?? "not set") + ", " + (allowanceUsd === null ? "default" : "$" + allowanceUsd) + " and " + (mapPin?.sha256 ?? "none") : maxTurns + " and " + (sessionKind ?? "not set");
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with " + was + (waits ? "; background wait " + priorWait + " s" : "") + ", and this resume gives " + now + (waits ? "; " + backgroundWaitS + " s" : "") + "\n  fix: resume with the run's own --max-turns, --session-kind, --allowance, --reader-map and --background-wait, or start a new run in a new --out");
    return 2;
  }
  const priorHost = (prior as { host?: string } | null)?.host ?? "claude";
  const priorCodex = (prior as { codex_arms_sha256?: string } | null)?.codex_arms_sha256 ?? null;
  if (prior && (priorHost !== host || priorCodex !== (codexArms?.sha256 ?? null))) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran on host " + priorHost + (priorCodex ? " with codex arms " + priorCodex : "") + ", and this resume gives host " + host + (codexArms ? " with codex arms " + codexArms.sha256 : "") + "\n  fix: resume with the run's own --host and --codex-arms file, or start a new run in a new --out");
    return 2;
  }
  const priorUpstream = (prior as { upstream?: string } | null)?.upstream ?? null;
  if (prior && priorUpstream !== (upstream !== null ? "keyless" : null)) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + (priorUpstream ? " ran keyless against --upstream" : " ran against the providers") + ", and this resume gives " + (upstream !== null ? "--upstream" : "no --upstream") + "; a keyless check's cells never count as results\n  fix: start a new run in a new --out");
    return 2;
  }
  const priorOrder = (prior as { order_seed?: number } | null)?.order_seed ?? null;
  if (prior && priorOrder !== orderSeed) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with order seed " + (priorOrder ?? "none") + ", and this resume gives " + (orderSeed ?? "none") + "\n  fix: resume with the run's own --order-seed, or start a new run in a new --out");
    return 2;
  }
  const kindsNow = JSON.stringify(Object.fromEntries([...armKinds].sort()));
  const kindsWas = JSON.stringify(Object.fromEntries(Object.entries(prior?.arm_session_kinds ?? {}).sort()));
  if (prior && kindsWas !== kindsNow) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with arm session kinds " + kindsWas + ", and this resume gives " + kindsNow + "\n  fix: resume with the run's own --arm-session-kind flags, or start a new run in a new --out");
    return 2;
  }
  const priorVoice = (prior as { voice?: boolean } | null)?.voice ?? true;
  if (prior && host === "claude" && !lens && priorVoice !== !noVoice) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with voice " + (priorVoice ? "on" : "off") + ", and this resume gives " + (noVoice ? "off (--no-voice)" : "on") + "\n  fix: resume with the run's own --no-voice setting, or start a new run in a new --out");
    return 2;
  }
  if (prior && host === "claude" && !lens) {
    const recordedCapStops = (prior as { cap_stops?: boolean }).cap_stops;
    if (recordedCapStops === undefined) {
      const legacyHadCapStops = legacyPriorCapStops(out);
      if (capStops || legacyHadCapStops) {
        const why = legacyHadCapStops
          ? "run " + prior.run_id + " has legacy --cap-stops artifacts without cap_stops in run.json"
          : "run " + prior.run_id + " ran with cap stops off (legacy run.json without cap_stops), and this resume gives on (--cap-stops)";
        const fix = legacyHadCapStops
          ? "start a new run in a new --out (legacy --cap-stops runs predate cap_stops key/metadata tracking)"
          : "resume with the run's own --cap-stops setting, or start a new run in a new --out";
        io.err("E_CACHE_STALE review-units: " + why + "\n  fix: " + fix);
        return 2;
      }
    } else if (recordedCapStops !== capStops) {
      io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with cap stops " + (recordedCapStops ? "on (--cap-stops)" : "off") + ", and this resume gives " + (capStops ? "on (--cap-stops)" : "off") + "\n  fix: resume with the run's own --cap-stops setting, or start a new run in a new --out");
      return 2;
    }
  }
  const priorQueue = (prior as { queue_reservations?: boolean } | null)?.queue_reservations ?? false;
  if (prior && priorQueue !== queueReservations) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with reservation queue " + (priorQueue ? "on (--queue-reservations)" : "off") + ", and this resume gives " + (queueReservations ? "on (--queue-reservations)" : "off") + "\n  fix: resume with the run's own --queue-reservations setting, or start a new run in a new --out");
    return 2;
  }
  const priorStrip = (prior as { strip_arm_bundles?: boolean } | null)?.strip_arm_bundles ?? false;
  if (prior && priorStrip !== stripArmBundles) {
    io.err("E_CACHE_STALE review-units: run " + prior.run_id + " ran with arm bundle stripping " + (priorStrip ? "on (--strip-arm-bundles)" : "off") + ", and this resume gives " + (stripArmBundles ? "on (--strip-arm-bundles)" : "off") + "\n  fix: resume with the run's own --strip-arm-bundles setting, or start a new run in a new --out");
    return 2;
  }
  const perSession = (m: string, arm?: string) => (cellItems && arm ? Math.round(cellItems.cells[armId(arm, m)]!.allowance_usd * 1_000_000) : null) ?? allowance ?? allowanceMicros({ policy: policy as LoadedPolicy }, m, SESSION_ALLOWANCE) ?? 0;
  const sessions = units.length * passes * arms.reduce((s, a) => s + modelsOf(a.name).length, 0);
  if (dry) {
    io.out("review-units dry run: nothing is built, written or spent");
    io.out("suite " + suite.id + " (sha256 " + loaded.sha256 + ")");
    io.out(ceo ? "plan lens " + CEO_LENS + "; ceo-outcome template sha256 " + CEO_TEMPLATE_SHA256 + "; ceo parser sha256 " + CEO_PARSER_SHA256 + "; rec user sha256 " + REC_USER_SHA256 + "; cap stops on; one follow-up turn; every arm's agent env sets CLAUDE_CODE_DISABLE_1M_CONTEXT=1 (a 200,000-token window)" : lens ? "plan lens " + lens + "; told plan template sha256 " + TOLD_PLAN_SHA256 + "; plan parser sha256 " + PLAN_PARSER_SHA256 + "; rec user sha256 " + REC_USER_SHA256 : "told template sha256 " + TOLD_SHA256 + "; parser sha256 " + PARSER_SHA256);
    if (codexArms) {
      io.out("host codex: every session runs " + (codexArms.bin ?? "the image's codex") + "; codex arms sha256 " + codexArms.sha256 + (upstream !== null ? "; every model call goes to " + upstream + " (keyless)" : ""));
      for (const [name, a] of Object.entries(codexArms.arms)) io.out("  " + name + ": effort " + a.effort + ", hook trust " + (a.hook_trust ? "on" : "off") + ", settings " + JSON.stringify(a.settings) + ", gstack config " + JSON.stringify(a.gstack_config) + ", switches " + (a.switches.join(",") || "none") + (a.install ? ", install " + JSON.stringify(a.install) : ""));
    }
    io.out("units (" + units.length + "):");
    for (const u of units) io.out("  " + u.id + "  task " + unitTaskId(u) + "  base branch " + (branches.get(u.repo) ?? DEFAULT_BRANCHES[u.repo]) + "  source " + sources.get(u.repo) + (lens ? "  plan unit: no install or test" : "  install " + JSON.stringify(installs.get(u.repo) ?? DEFAULT_INSTALL) + "  test " + JSON.stringify(tests.get(u.repo) ?? "bun test")));
    io.out("arms: " + arms.map((a) => a.name + (lens ? " (" + JSON.stringify(ceo ? ceoArmLine(a.name as CeoArm) : planToldLine(a.told as PlanArm, lens, a.toldPrefix)) + " on " + modelsOf(a.name).join(", ") + ")" : " (told " + a.told + ((a.toldPrefix ?? TOLD_PREFIX[a.told as keyof typeof TOLD_PREFIX]) ? ", " + JSON.stringify(a.toldPrefix ?? TOLD_PREFIX[a.told as keyof typeof TOLD_PREFIX]) : "") + ")") + (a.systemPrompt ? " system prompt " + a.systemPrompt : "") + (renders.has(a.name) ? " render " + renders.get(a.name) : "")).join(", "));
    io.out("models: " + models.map((m) => m + " (" + providerOf(policy as LoadedPolicy, m) + ")").join(", ") + "; passes " + passes + "; sessions " + sessions);
    if (armKinds.size) io.out("arm session kinds: " + arms.map((a) => a.name + " " + (a.sessionKind ?? "not set")).join(", "));
    if (voices.size || voiceCli !== null) io.out("voices: " + ([...voices].map(([a, v]) => a + " " + v).join(", ") || "the default per model") + (voiceCli !== null ? "; every voice runs " + voiceCli + "/codex with GSTACK_CODEX_NO_SANDBOX=1, its rollouts and the gstack state root copied out" : ""));
    if (maxTurns !== MAX_TURNS || sessionKind) io.out("max turns " + maxTurns + "; session kind " + (sessionKind ?? "not set"));
    io.out("background wait " + backgroundWaitS + " s: a session idle with background work it started still out ends at that deadline as a missing cell, E_BACKGROUND_DEADLINE");
    if (capStops) io.out("cap stops: a code session the turn cap or the allowance ends is recorded as turn_cap or allowance_stop and scored on the findings it wrote before the stop");
    if (noVoice) io.out("voice: off (--no-voice); Claude Code arms run without a Codex second-model voice");
    if (allowCoverageGaps) io.out("coverage gaps: kept in arm.json without stopping the run (--allow-coverage-gaps)");
    if (noRetainTrees) io.out("unit trees: not retained under <state>/retained/trees (--no-retain-trees); <out>/units/<task>/tree and .scratch are deleted once each unit finishes (partial units stay for --resume)");
    if (stripArmBundles) io.out("arm bundles: stripped after gstack ./setup (--strip-arm-bundles); only the target skill bundle and transitive runtime helpers stay in the arm image");
    if (queueReservations) io.out("reservation queue: on (--queue-reservations); concurrent calls wait up to " + (DEFAULT_RESERVATION_WAIT_MS / 1000) + " s for an in-flight reservation on their slot to settle");
    if (prDir !== null) io.out("pr context " + resolve(prDir) + ": each unit's pr.md after the told prompt's first paragraph; told pr template sha256 " + TOLD_PR_SHA256);
    if (mapPin) io.out("reader map " + mapPin.file + " (sha256 " + mapPin.sha256 + ", gstack " + mapPin.gstack.repo + "@" + mapPin.gstack.sha + ")");
    if (prebuilt) io.out("unit repos " + resolve(unitRepos!) + " (units.json sha256 " + prebuilt.sha256 + "): each unit's built repository as it stands, its stripped config kept; a unit whose install or test fails is refused for every arm and listed in refused.json");
    if (orderSeed !== null) io.out("order seed " + orderSeed + ": units in seeded order, each unit's cells together in one round in seeded order (order.tsv)");
    if (removeWebSearch) io.out("the proxy removes a web_search tool from each voice request and journals a tool_removed line");
    if (upstream !== null) io.out("every model call goes to " + upstream + " (keyless; the cells never count as results)");
    if (cellItems) {
      for (const [id, c] of Object.entries(cellItems.cells)) io.out("cell " + id + ": item " + c.item + ", lease " + usd(c.cap_usd * 1_000_000) + ", allowance " + usd(c.allowance_usd * 1_000_000) + " a session");
      io.out(cellItems.retry ? "retry: item " + cellItems.retry.item + " under run " + cellItems.retry.run_id + ", lease " + usd(cellItems.retry.cap_usd * 1_000_000) + "; one rerun of a session that ends on a provider or infrastructure error" : "retry: none; nothing reruns");
    }
    io.out("worst case at the allowance: " + usd(arms.reduce((s, a) => s + modelsOf(a.name).reduce((t, m) => t + perSession(m, a.name) * units.length * passes, 0), 0)) + "; spend cap " + (cellItems ? "per cell" : cap === null ? "none" : usd(cap)));
    io.out("out " + out + (resume ? " (resume)" : ""));
    return 0;
  }
  const item = held?.item ?? one("--item");
  if (!cellItems && (item === null || cap === null)) throw new Usage("a run needs a ledger line item (--item) and --spend-cap, an open --lease, or --cell-items");
  const volatile = volatilePathProblem(out);
  if (volatile) throw new Error("E_RECEIPTS_VOLATILE " + volatile);
  if (existsSync(out) && !resume) throw new Usage(out + " exists; pass --resume to continue that run, or a new --out");
  let bound: ReturnType<typeof ceoSuiteBinding> | null = null;
  try {
    bound = ceo ? ceoSuiteBinding(suite) : null;
  } catch (e) {
    throw new Usage((e as Error).message + "; a ceo-outcome run records its units dir's digest, so ceo rows can bind --units to it\n  fix: pass --sealed-root <dir>, the root whose units dir holds every unit's key.json and plan.md");
  }

  const orderedArms = [...specs.filter((a) => a.kind !== "placebo"), ...specs.filter((a) => a.kind === "placebo")];
  const firstCellTarget = cellItems
    ? (() => {
        for (const a of orderedArms) {
          for (const m of modelsOf(a.name)) {
            const id = armId(a.name, m);
            const c = cellItems.cells[id];
            if (c) return { id, item: c.item };
          }
        }
        return null;
      })()
    : null;
  const ledgerRef = ledgerPath(one("--ledger") ?? undefined, env);
  const recordRef = recordPath(one("--record") ?? undefined, env);
  const enforceLivePreflight =
    upstream === null &&
    shouldEnforcePreflightGate({ budgetCapMicros: cellItems ? sumCellItemsCapMicros(cellItems) : cap });
  let startupLockFd: number | null = null;
  let runId = held?.run_id ?? prior?.run_id ?? "";
  const runJsonText = () =>
    JSON.stringify(
      {
        run_id: runId,
        ...(host === "codex" ? { host, codex_arms_sha256: codexArms!.sha256 } : {}),
        ...(upstream !== null ? { upstream: "keyless" } : {}),
        ...(prebuilt ? { unit_repos_sha256: prebuilt.sha256 } : {}),
        ...(orderSeed !== null ? { order_seed: orderSeed } : {}),
        ...(cellItems ? { cell_items_sha256: createHash("sha256").update(readFileSync(cellItemsFile!)).digest("hex") } : {}),
        ...(removeWebSearch ? { remove_voice_web_search: true } : {}),
        ...(noVoice ? { voice: false } : {}),
        ...(capStops ? { cap_stops: true } : {}),
        ...(queueReservations ? { queue_reservations: true } : {}),
        ...(stripArmBundles ? { strip_arm_bundles: true } : {}),
        max_turns: maxTurns,
        session_kind: sessionKind,
        ...(armKinds.size ? { arm_session_kinds: Object.fromEntries([...armKinds].sort()) } : {}),
        background_wait_s: backgroundWaitS,
        ...(allowanceUsd !== null ? { allowance_usd: allowanceUsd } : {}),
        ...(mapPin ? { reader_map: { sha256: mapPin.sha256, gstack: mapPin.gstack } } : {}),
        ...(voices.size ? { arm_voices: Object.fromEntries([...voices].sort()) } : {}),
        ...(voiceCli !== null ? { voice_cli: voiceCli } : {}),
      },
      null,
      2,
    ) + "\n";

  let preflightLeaseId: string | null = null;
  let preflightOwnedLease = false;
  let preflightCellId: string | null = null;
  let preflightCommittedMicros = 0;
  let heldTotalAfterPreflight: number | null = null;
  let preflightStateJournal: string | null = null;
  let preflightRecoveryPath: string | null = null;
  let preflightRecoveryReconciled = false;
  let preflightPendingPath: string | null = null;
  let preflightCapStopScope: string | undefined;
  let effectiveItemCap = cap;
  const effectiveCellCaps = new Map<string, number>();
  let effectiveRetryCap: number | null = cellItems?.retry ? Math.round(cellItems.retry.cap_usd * 1_000_000) : null;

  try {
    if (enforceLivePreflight) {
      startupLockFd = acquirePreflightStartupLock(env, out);
      await recoverReviewPreflight(record, ledgerRef, out, env);
    }
    const recoveredFreshRunId =
      held === null && prior === null
        ? recoverFreshPreflightRunId(record, firstCellTarget ? firstCellTarget.item : item, out, env, firstCellTarget ? firstCellTarget.id : null)
        : null;
    if (!runId) {
      runId = recoveredFreshRunId ?? newRunId("review-units");
    }

    // Enforce non-bypassable Check A + metered Check B before any image check, unit build, or Docker rig on live >= $100 waves.
    if (enforceLivePreflight) {
        const cellEntries: Array<{ id: string; item: string; runId: string; capMicros: number }> = cellItems
          ? orderedArms.flatMap((a) =>
              modelsOf(a.name).map((m) => {
                const id = armId(a.name, m);
                const c = cellItems.cells[id]!;
                const cRunId = cellRunId(runId, id);
                const rawCap = Math.round(c.cap_usd * 1_000_000);
                const remaining = Math.max(0, rawCap - priorCommittedMicros(record, c.item, cRunId));
                effectiveCellCaps.set(id, remaining);
                return { id, item: c.item, runId: cRunId, capMicros: remaining };
              }),
            )
          : [];
        if (cellItems?.retry) {
          const rawRetryCap = Math.round(cellItems.retry.cap_usd * 1_000_000);
          effectiveRetryCap = Math.max(0, rawRetryCap - priorCommittedMicros(record, cellItems.retry.item, cellItems.retry.run_id));
        }
        if (!held && !cellItems && item !== null && cap !== null) {
          effectiveItemCap = Math.max(0, cap - priorCommittedMicros(record, item, runId));
        }

        // Check ledger lease eligibility and required admission for --item and --cell-items before Check A / Check B
        // live provider probes run, while preserving normal openLease flow for <$100 and keyless launches.
        if (!held) {
          const itemsToCheck: Array<{ item: string; runId: string; capMicros: number }> = cellItems
            ? [
                ...cellEntries.map(({ item: cItem, runId: cRunId, capMicros }) => ({ item: cItem, runId: cRunId, capMicros })),
                ...(cellItems.retry
                  ? [{ item: cellItems.retry.item, runId: cellItems.retry.run_id, capMicros: effectiveRetryCap! }]
                  : []),
              ]
            : item !== null && effectiveItemCap !== null
              ? [{ item, runId, capMicros: effectiveItemCap }]
              : [];
          checkReviewLedgerAdmissions(record, itemsToCheck, dockerBin);
        }

        const activeModels = [...new Set(arms.flatMap((a) => modelsOf(a.name)))];
        const probeModels = activeModels.length > 0 ? activeModels : models;
        const voiceModels: string[] = [];
        if (!(lens || host === "codex" || noVoice)) {
          for (const spec of specs) {
            if (spec.kind !== "stack") continue;
            const explicitVoice = voices.get(spec.name);
            if (explicitVoice) {
              voiceModels.push(explicitVoice);
            } else {
              for (const m of modelsOf(spec.name)) {
                const v = cellFor(m).voice;
                if (v) voiceModels.push(v);
              }
            }
          }
        }
        const targets = resolvePreflightTargets(probeModels, { host, voiceModels });

        // Run Check A (keyless selftest) and missing-key check before opening any lease so keyless/no-key
        // or selftest failures never burn a lease slot or bind the item on the ledger.
        const selftestRunner = gateOpts.preflightSelftest ?? runPreflightSelftest;
        const selftestResult = await selftestRunner();
        const missingKeyTargets = targets.targets.filter((t) => {
          const raw = env[PROVIDER_KEY_ENV[t.provider]];
          return typeof raw !== "string" || raw.trim().length === 0;
        });
        if (!selftestResult.ok || targets.targets.length === 0 || missingKeyTargets.length > 0) {
          const gateTargets = missingKeyTargets.length > 0 ? missingKeyTargets : targets.targets;
          await assertPreflightGate({
            providers: missingKeyTargets.length > 0 ? [...new Set(missingKeyTargets.map((t) => t.provider))] : targets.providers,
            targets: gateTargets,
            models: targets.models,
            providerPins: targets.providerPins,
            env,
            fetchImpl: gateOpts.preflightFetch,
            selftest: async () => selftestResult,
            failFast: false,
          });
        } else {
          const pfLocal = openLocalLedger(ledgerRef);
          let pfJournal: string | null = null;
          let leaseId: string | null = null;
          let probeRunId = runId;
          try {
            if (held) {
              const localHeld = pfLocal.getLease(held.lease_id);
              if (!localHeld) {
                throw new LedgerError(
                  "E_LEASE_UNSETTLED",
                  "lease " + held.lease_id + " of line item " + held.item + " is not in the local ledger " + pfLocal.path + "; run with the --ledger that holds it",
                );
              }
              if (localHeld.state !== "open") {
                throw new LedgerError(
                  "E_LEASE_CLOSED",
                  "lease " + held.lease_id + " is " + localHeld.state + " in the local ledger " + pfLocal.path + ", so it cannot fund preflight probes",
                );
              }
              if (!sameLeaseFile(localHeld.file, held)) {
                throw new LedgerError(
                  "E_INTERNAL",
                  "the local ledger " + pfLocal.path + " holds a different lease record for " + held.lease_id,
                );
              }
              const priorStop = pfLocal.stagedStop(held.lease_id);
              if (priorStop !== undefined) {
                io.err("CAP_STOP review-units: lease " + held.lease_id + " already hit a cap stop (scope " + priorStop + "); a cap stop is not retried");
                return CAP_STOP_EXIT;
              }
              leaseId = held.lease_id;
              preflightOwnedLease = false;
            } else {
              let targetItem: string;
              let targetRunId: string;
              let targetCap: number;
              let targetCellId: string | null = null;
              if (cellItems) {
                const first = cellEntries[0];
                if (!first) throw new Error("E_INTERNAL review-units: --cell-items resolved zero cells");
                targetItem = first.item;
                targetRunId = first.runId;
                targetCap = first.capMicros;
                targetCellId = first.id;
              } else {
                targetItem = item!;
                targetRunId = runId;
                targetCap = effectiveItemCap!;
              }

              // Record a preflight-only pending-run marker keyed by (item, cell) under stateRoot (deleted when
              // dockerRig starts) and bind the lease holder to the canonical --out path so failed fresh preflight /
              // pre-rig failures leave --out untouched while retries recover run_id and finished runs remain E_ITEM_BOUND.
              const pendingFile = pendingRunMarkerPath(env, out, targetItem, targetCellId);
              let wrotePending = false;
              if (prior === null && (recoveredFreshRunId === null || !existsSync(pendingFile))) {
                mkdirSync(dirname(pendingFile), { recursive: true });
                const pending: PreflightPendingRun = {
                  schema: 1,
                  run_id: runId,
                  out,
                  item: targetItem,
                  cell_id: targetCellId,
                  machine_id: machineId(),
                  created_at: new Date().toISOString(),
                };
                writeFileSync(pendingFile, JSON.stringify(pending, null, 2) + "\n");
                wrotePending = true;
              }
              preflightPendingPath = existsSync(pendingFile) ? pendingFile : null;

              let opened: ReturnType<typeof openLease>;
              try {
                opened = openLease(record, pfLocal, {
                  item: targetItem,
                  run_id: targetRunId,
                  amount_micros: targetCap,
                  holder: { dir: out, nonce: randomBytes(8).toString("hex") },
                  requireAdmission: rigAdmission({ proof: "trial", fingerprint: (proof) => hostFingerprint(proof, dockerBin) }),
                });
              } catch (openErr) {
                if (wrotePending) {
                  let boundToUs = false;
                  try {
                    boundToUs = readItem(record, targetItem).run_id === targetRunId;
                  } catch {
                    // Best-effort check.
                  }
                  if (!boundToUs) {
                    try {
                      rmSync(pendingFile, { force: true });
                    } catch {
                      // Preserve original openLease error.
                    }
                    preflightPendingPath = null;
                  }
                }
                throw openErr;
              }

              leaseId = opened.lease_id;
              probeRunId = targetRunId;
              preflightLeaseId = leaseId;
              preflightCellId = targetCellId;
              preflightOwnedLease = true;
            }

            if (existsSync(out)) {
              mkdirSync(join(out, "proxy"), { recursive: true });
              pfJournal = join(out, PREFLIGHT_JOURNAL_REL);
              preflightRecoveryPath = join(out, PREFLIGHT_RECOVERY_FILE);
            } else {
              const stateDir = preflightStateDir(env, out);
              mkdirSync(stateDir, { recursive: true });
              pfJournal = join(stateDir, "preflight-journal.ndjson");
              preflightStateJournal = pfJournal;
              preflightRecoveryPath = join(stateDir, PREFLIGHT_RECOVERY_FILE);
            }
            const recovery: PreflightRecoveryFile = {
              schema: 1,
              lease_id: leaseId,
              journal: pfJournal,
              owned_lease: preflightOwnedLease,
              created_at: new Date().toISOString(),
            };
            writeFileSync(preflightRecoveryPath, JSON.stringify(recovery, null, 2) + "\n");

            let latchedCapStop: string | null = null;
            const meteredLedger: ReservationLedger = {
              reserve: async (req) => {
                if (latchedCapStop !== null) {
                  return { ok: false, code: "CAP_STOP", message: latchedCapStop };
                }
                const reply = await pfLocal.reserve(req);
                if (!reply.ok && reply.code === "CAP_STOP") {
                  latchedCapStop = reply.message;
                }
                return reply;
              },
              settle: (id, outcome) => pfLocal.settle(id, outcome),
            };
            let gateReport: PreflightGateReport;
            try {
              gateReport = await assertPreflightGate({
                providers: targets.providers,
                targets: targets.targets,
                models: targets.models,
                providerPins: targets.providerPins,
                env,
                fetchImpl: gateOpts.preflightFetch,
                selftest: async () => selftestResult,
                failFast: false,
                metering: {
                  ledger: meteredLedger,
                  leaseId,
                  runId: probeRunId,
                  journal: pfJournal,
                  ...(gateOpts.preflightProbeAllowanceMicros !== undefined
                    ? { probeAllowanceMicros: gateOpts.preflightProbeAllowanceMicros }
                    : {}),
                },
              });
            } catch (e) {
              const gateErr = e instanceof PreflightGateError ? e : null;
              const summary = gateErr?.report.providers?.metering ?? null;
              const journalStops = pfJournal && existsSync(pfJournal) ? journalCapStops(pfJournal) : [];
              const stopScope =
                gateErr?.code === "CAP_STOP" || summary?.capStop || journalStops.includes(leaseId)
                  ? (journaledStop(pfLocal, leaseId, { cap_stops: journalStops }) ?? "cap")
                  : undefined;
              preflightCapStopScope = stopScope;
              if (pfJournal && existsSync(pfJournal)) {
                await reconcileJournal(pfJournal, pfLocal);
              }
              if (preflightOwnedLease && preflightLeaseId) {
                settleLease(record, pfLocal, preflightLeaseId, undefined, stopScope);
                preflightOwnedLease = false;
              } else if (held !== null && stopScope) {
                pfLocal.stageStop(leaseId, stopScope);
              }
              preflightRecoveryReconciled = true;
              if (preflightRecoveryPath) {
                rmSync(preflightRecoveryPath, { force: true });
                preflightRecoveryPath = null;
              }
              if (gateErr) {
                const resumeHint = !held && existsSync(runFile) ? "; retry or continue with --resume " + out : "";
                const detail = (summary ? gateErr.message + "; " + formatPreflightMeteringNote(summary, !held) : gateErr.message) + resumeHint;
                if (held !== null && gateErr.code === "CAP_STOP") {
                  io.err(detail);
                  return CAP_STOP_EXIT;
                }
                throw new Error(detail);
              }
              throw e;
            }
            if (pfJournal && existsSync(pfJournal)) {
              await reconcileJournal(pfJournal, pfLocal);
            }
            preflightRecoveryReconciled = true;
            const summary = gateReport.providers?.metering ?? null;
            preflightCommittedMicros = (summary?.spentMicros ?? 0) + (summary?.unknownMicros ?? 0);
            if (held) {
              heldTotalAfterPreflight = pfLocal.held(held.lease_id);
            }
          } finally {
            pfLocal.close();
          }
        }
      }

    const state = stateRoot(env);
    const docker = env.GSTACK_EVALS_DOCKER_BIN || "docker";
    const pin = checkImagePin({ state, docker });
    if (!pin.ok) throw new Error(pin.code + " " + pin.message);
    const reuseJournal = resume ? readReviewJournal(out) : new Map();
    const unitsRoot = resolve(out, "units");
    const ownedTrees = new Set<string>();
    const isPartialOnReuse = (unitId: string): boolean => {
      if (!resume) return false;
      let total = 0;
      let reused = 0;
      for (const a of arms) for (const m of modelsOf(a.name)) for (let p = 1; p <= passes; p++) {
        total++;
        if (reuseJournal.has(reviewCellId({ model: m, arm: a.name, unit: unitId, pass: p }))) reused++;
      }
      return reused > 0 && reused < total;
    };
    const cleanPreparedTrees = () => {
      if (!noRetainTrees) return;
      for (const tree of ownedTrees) removeSafeUnitTree(unitsRoot, tree);
      for (const p of prepared) {
        if (!isPartialOnReuse(p.unit.id)) removeSafeUnitTree(unitsRoot, p.tree);
      }
      removeSafeUnitTree(unitsRoot, join(unitsRoot, ".scratch"));
    };
    const prepared: PreparedUnit[] = [];
    const problems: string[] = [];
    const refusedFile = join(out, "refused.json");
    const refused: { unit: string; task: string; problems: string[] }[] = prebuilt && resume && existsSync(refusedFile) ? JSON.parse(readFileSync(refusedFile, "utf8")).units : [];
    try {
      for (const u of units) {
        const task = unitTaskId(u);
        const root = join(out, "units", task);
        const tree = join(root, "tree");
        if (refused.some((r) => r.unit === u.id)) continue;
        try {
          const allCellsReused = resume && !flags.has("--repair") && arms.every((a) => modelsOf(a.name).every((m) => Array.from({ length: passes }, (_, p) => reuseJournal.has(reviewCellId({ model: m, arm: a.name, unit: u.id, pass: p + 1 }))).every(Boolean)));
          if (resume && existsSync(join(root, "unit.json")) && (existsSync(tree) || allCellsReused)) {
            const kept = JSON.parse(readFileSync(join(root, "unit.json"), "utf8")) as { repo: UnitRepo; check: PreparedUnit["check"]; retained: PreparedUnit["retained"]; tree_sha256?: string };
            if (existsSync(tree)) {
              const hp = historyProblems(tree, kept.repo);
              if (hp.length && prebuilt) {
                refused.push({ unit: u.id, task, problems: hp });
                io.err("E_UNIT_REPO " + u.id + ": refused for every arm: " + hp.join("; "));
                continue;
              }
              if (hp.length) throw new UnitError("E_UNIT_REPO", hp.map((p) => u.id + ": " + p));
              prepared.push({ unit: u, task, base_branch: kept.repo.base_branch, merge_base: kept.repo.merge_base, tree, tree_sha256: dirTreeSha256(tree), instructions: kept.repo.instructions, retained: kept.retained, check: kept.check, ...(prTexts.has(u.id) ? { pr_text: prTexts.get(u.id)! } : {}) });
              continue;
            }
            if (typeof kept.tree_sha256 === "string" && kept.tree_sha256) {
              prepared.push({ unit: u, task, base_branch: kept.repo.base_branch, merge_base: kept.repo.merge_base, tree, tree_sha256: kept.tree_sha256, instructions: kept.repo.instructions, retained: kept.retained, check: kept.check, ...(prTexts.has(u.id) ? { pr_text: prTexts.get(u.id)! } : {}) });
              continue;
            }
          }
          rmSync(root, { recursive: true, force: true });
          const kept = prebuilt?.repos.get(u.id) ?? null;
          const repo = kept ?? buildUnitRepo({ unit: u, source: sources.get(u.repo)!, dest: join(root, "repo"), ...(branches.has(u.repo) ? { baseBranch: branches.get(u.repo)! } : {}) });
          const hp = historyProblems(repo.dir, repo);
          if (hp.length && kept) {
            refused.push({ unit: u.id, task, problems: hp });
            io.err("E_UNIT_REPO " + u.id + ": refused for every arm: " + hp.join("; "));
            continue;
          }
          if (hp.length) throw new UnitError("E_UNIT_REPO", hp.map((p) => u.id + ": " + p));
          mkdirSync(root, { recursive: true });
          ownedTrees.add(tree);
          const built = buildUnitTree({ repo, task, dest: tree, image: pin.pin.tag, test: lens ? null : (tests.get(u.repo) ?? "bun test"), ...(lens ? { install: null } : installs.has(u.repo) ? { install: installs.get(u.repo)! } : {}), scratch: join(out, "units", ".scratch"), retain: noRetainTrees ? null : join(state, "retained"), docker });
          if (!kept) rmSync(repo.dir, { recursive: true, force: true });
          if (built.problems.length && kept) {
            refused.push({ unit: u.id, task, problems: built.problems });
            rmSync(root, { recursive: true, force: true });
            io.err("E_UNIT_IMAGE " + u.id + ": refused for every arm: " + built.problems.join("; "));
            continue;
          }
          if (built.problems.length) throw new UnitError("E_UNIT_IMAGE", built.problems.map((p) => u.id + ": " + p));
          const check = built.install && built.test ? { install: built.install.command, test: built.test.command, passed: built.test.passed } : null;
          writeFileSync(join(root, "unit.json"), JSON.stringify({ repo, check, retained: built.retained, tree_sha256: built.tree_sha256 }, null, 2) + "\n");
          prepared.push({ unit: u, task, base_branch: repo.base_branch, merge_base: repo.merge_base, tree, tree_sha256: built.tree_sha256, instructions: repo.instructions, retained: built.retained, check, ...(prTexts.has(u.id) ? { pr_text: prTexts.get(u.id)! } : {}) });
        } catch (e) {
          if (!(e instanceof UnitError)) throw e;
          problems.push(...e.problems.map((p) => e.code + " " + p));
        }
      }
    } catch (e) {
      cleanPreparedTrees();
      throw e;
    }
    if (problems.length) {
      cleanPreparedTrees();
      for (const p of problems) io.err(p);
      return 2;
    }
    if (prebuilt) {
      mkdirSync(out, { recursive: true });
      writeFileSync(refusedFile, JSON.stringify({ schema: "rm-refused.v1", rule: "pre-run change 2, gate 4, and the Captain's ruling E (2026-11-25 01:00Z): a stripped unit that fails the history check, or whose install, test or clean-tree check fails, is refused for every arm", units: refused }, null, 2) + "\n");
    }
    if (!prepared.length) {
      cleanPreparedTrees();
      io.err("E_UNIT_IMAGE review-units: every unit was refused, so nothing runs");
      return 2;
    }
    const tasks = join(out, "fixtures", "tasks.json");
    mkdirSync(dirname(tasks), { recursive: true });
    writeFileSync(tasks, "[]\n");
    if (preflightStateJournal !== null && existsSync(preflightStateJournal)) {
      mkdirSync(join(out, "proxy"), { recursive: true });
      appendFileSync(join(out, PREFLIGHT_JOURNAL_REL), readFileSync(preflightStateJournal, "utf8"));
      rmSync(preflightStateJournal, { force: true });
      preflightStateJournal = null;
    }
    writeFileSync(runFile, runJsonText());
    const served = specs.map((a): ArmSpec => {
      if (a.kind !== "stack") return a;
      const withRender: ArmSpec = renders.has(a.name) ? { ...a, render: renders.get(a.name) as "interactive" | "unattended" } : a;
      const skill = skills[a.name];
      if (!stripArmBundles || stackKind(a.stack) || !skill) return withRender;
      return { ...withRender, install: { ...withRender.install, [host]: gstackArmInstall(host, { skill, baseCommand: withRender.install[host] }) } };
    });
    const resolved: ResolvedArms = { arms: [...served.filter((a) => a.kind !== "placebo"), ...served.filter((a) => a.kind === "placebo")], base: null, skill: null, notes: [] };
    const call = { host, arms: resolved, tasks, out: { path: out, rule: "--out" }, ledger: ledgerRef, record: recordRef, item, runId, models, policy: policy as LoadedPolicy };
    const codexConfig = codexArms ? Object.fromEntries(Object.entries(codexArms.arms).filter(([, a]) => Object.keys(a.gstack_config).length).map(([name, a]) => [name, a.gstack_config])) : {};
    const gstackConfig = { ...(ceo && specs.some((a) => a.name === ENFORCED_ARM) ? { [ENFORCED_ARM]: GATE_CONFIG } : {}), ...codexConfig };
    const rigOptions = { env: upstream !== null ? { ...env, ANTHROPIC_API_KEY: "stub-not-a-key", OPENAI_API_KEY: "stub-not-a-key", OPENROUTER_API_KEY: "stub-not-a-key" } : env, skill: null, skills, nonce: randomBytes(6).toString("hex"), ...(held ? { lease: held.lease_id } : {}), ...(lens || host === "codex" || noVoice ? { voice: false } : {}), sources: [...sources.values()].map((p) => resolve(p)), ...(Object.keys(gstackConfig).length ? { gstackConfig } : {}), ...(upstream !== null ? { upstream } : {}), ...(host === "codex" ? { requestFields: ["reasoning"] } : {}), ...(queueReservations ? { reservationWaitMs: DEFAULT_RESERVATION_WAIT_MS } : {}), ...(voices.size ? { voices: Object.fromEntries(voices) } : {}), ...(voiceCli !== null ? { voiceCli: { bin_dir: voiceCli } } : {}), ...(removeWebSearch ? { removeVoiceWebSearch: true } : {}) };
    const sharedSingleLease = !held && !cellItems && preflightLeaseId ? { lease: preflightLeaseId } : {};
    const build = () => dockerRig(call, { ...rigOptions, ...sharedSingleLease, cap: effectiveItemCap! });
    const cellRig = async (cellItems: CellItems) => {
      const opened = new Map<string, ReturnType<typeof dockerRig>>();
      let retryRig: ReturnType<typeof dockerRig> | null = null;
      try {
        for (const a of resolved.arms) for (const m of modelsOf(a.name)) {
          const id = armId(a.name, m);
          const c = cellItems.cells[id]!;
          const cCap = effectiveCellCaps.get(id) ?? Math.round(c.cap_usd * 1_000_000);
          const sharedCellLease = preflightCellId === id && preflightLeaseId ? { lease: preflightLeaseId } : {};
          opened.set(id, dockerRig({ ...call, arms: { ...resolved, arms: [a] }, models: [m], item: c.item, runId: cellRunId(runId, id), out: { path: cellRigDir(out, id), rule: "--out" } }, { ...rigOptions, ...sharedCellLease, cap: cCap }));
        }
        if (cellItems.retry) retryRig = dockerRig({ ...call, item: cellItems.retry.item, runId: cellItems.retry.run_id, out: { path: cellRigDir(out, "retry"), rule: "--out" } }, { ...rigOptions, cap: effectiveRetryCap ?? Math.round(cellItems.retry.cap_usd * 1_000_000) });
      } catch (e) {
        for (const r of [...opened.values(), ...(retryRig ? [retryRig] : [])]) await r.close().catch(() => undefined);
        throw e;
      }
      return composeRigs(opened, retryRig);
    };
    let guarded: Awaited<ReturnType<typeof guardedRig>> | null = null;
    let used: HostRig;
    try {
      guarded = held ? await guardedRig(build) : null;
      if (guarded?.terminated) {
        await guarded.terminated;
        guarded.release();
        cleanPreparedTrees();
        return 143;
      }
      used = guarded?.rig ?? (cellItems ? await cellRig(cellItems) : build());
    } catch (e) {
      guarded?.release();
      cleanPreparedTrees();
      throw e;
    }
    preflightOwnedLease = false;
    const runCap = cap === null ? null : Math.max(0, held ? cap - (heldTotalAfterPreflight ?? preflightCommittedMicros) : effectiveItemCap! - preflightCommittedMicros);
    let run: Awaited<ReturnType<typeof runReviewUnits>>;
    try {
      if (preflightPendingPath) {
        try {
          rmSync(preflightPendingPath, { force: true });
        } catch {
          // Best-effort marker cleanup; rig already owns the lease and run.json exists.
        }
        preflightPendingPath = null;
      }
      if (preflightRecoveryPath) {
        try {
          rmSync(preflightRecoveryPath, { force: true });
        } catch {
          // Best-effort marker cleanup; rig already owns the lease.
        }
        preflightRecoveryPath = null;
      }
      run = await runReviewUnits({ host, ...(codexArms ? { codex: codexArms } : {}), suite: { id: suite.id, sha256: loaded.sha256, sealed: suite.sealed, sealedCatalogs, ...(bound ?? {}) }, units: prepared, arms, models, passes, parallel, timeoutS, cap: runCap, allowanceMicros: allowance, runId, out, date, policy: policy as LoadedPolicy, keyBase: { image_digest: used.imageDigest, recipe: recipeHash(recipeInputs()), host_version: null, adapter_sha256: adapterSha256(host), isolation: "docker" }, journal: used.recovery?.journal ?? null, reuse: reuseJournal, repair: flags.has("--repair"), ...(severityMap ? { severityMap } : {}), ...(lens ? { plan: { lens: ceo ? CEO_LENS : lens } } : {}), ...(armModels.size ? { armModels: Object.fromEntries(armModels) } : {}), maxTurns, backgroundWaitS, ...(sessionKind ? { sessionKind: "unattended" as const } : {}), ...(orderSeed !== null ? { order: { seed: orderSeed } } : {}), ...(cellItems ? { cellAllowances: Object.fromEntries(Object.entries(cellItems.cells).map(([id, c]) => [id, Math.round(c.allowance_usd * 1_000_000)])), cellCaps: Object.fromEntries(Object.entries(cellItems.cells).map(([id, c]) => { const baseCap = effectiveCellCaps.get(id) ?? Math.round(c.cap_usd * 1_000_000); return [id, id === preflightCellId ? Math.max(0, baseCap - preflightCommittedMicros) : baseCap]; })), ...(cellItems.retry ? { rerun: { cap: effectiveRetryCap ?? Math.round(cellItems.retry.cap_usd * 1_000_000) } } : {}) } : {}), ...(voiceCli !== null ? { keepSessions: true } : {}), ...(readerMap && "map" in readerMap ? { readers: { map: readerMap.map, sha256: readerMap.sha256 } } : {}), ...(capStops ? { capStops: true } : {}), ...(preflightCommittedMicros > 0 ? { preflightTrimmedCap: true } : {}), ...(allowCoverageGaps ? { allowCoverageGaps: true } : {}), ...(noRetainTrees ? { cleanUnitTrees: true } : {}), env }, used, (line) => io.err(line));
    } finally {
      try {
        const closed = await used.close();
        io.out("lease " + closed.lease_id + " settled: " + usd(closed.committed) + " committed, " + closed.unknown + " unknown calls");
      } finally {
        guarded?.release();
      }
    }
    for (const s of run.stale) io.err(s.code + " " + s.message + "\n  fix: " + s.fix);
    for (const [id, counts] of Object.entries(run.outcomes)) io.out(id + ": " + Object.entries(counts).map(([k, v]) => k + " " + v).join(", "));
    io.out("spent " + usd(run.spent) + "; arms under " + join(out, "arms"));
    return reviewUnitsExit(run, held !== null);
  } finally {
    let recoveryClearable = !preflightOwnedLease && preflightRecoveryReconciled;
    if (preflightOwnedLease && preflightLeaseId) {
      try {
        const settled = settleReviewLeaseIfNeeded(record, ledgerRef, preflightLeaseId, preflightCapStopScope);
        if (settled.confirmedClosed) {
          preflightOwnedLease = false;
          recoveryClearable = true;
        }
      } catch {
        // Leave preflightRecoveryPath on disk so the next retry reconciles and settles the open lease cleanly.
      }
    }
    if (recoveryClearable && preflightRecoveryPath) {
      try {
        rmSync(preflightRecoveryPath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
      preflightRecoveryPath = null;
    }
    if (startupLockFd !== null) {
      try {
        closeSync(startupLockFd);
      } catch {
        // Best-effort unlock.
      }
      startupLockFd = null;
    }
  }
}

/**
 * Builds a --lease run's rig with its SIGTERM handler already in place, so a SIGTERM compare sends while the rig is being
 * set up (the proxy container and its network) is held until setup returns and then stops the rig and exits 143, instead
 * of ending the process with them left running. Setup is synchronous, so the runtime hands a signal that arrived during it
 * to the handler only on a later turn of the event loop: guardedRig yields one turn before it returns, and terminated is
 * the stopping rig's close when a signal came by then, so the caller starts no run. A setup that throws removes the
 * handler, its own undo having run. release() removes it once the run has closed its rig.
 */
export async function guardedRig(build: () => HostRig, exit: (code: number) => void = (code) => process.exit(code)): Promise<{ rig: HostRig; release: () => void; terminated: Promise<void> | null }> {
  let stoppable: ReturnType<typeof stoppableRig> | null = null;
  let signalled = false;
  let terminated: Promise<void> | null = null;
  const terminate = () => (terminated ??= stoppable!.terminate().then(() => undefined).finally(() => exit(143)));
  const onTerm = () => {
    signalled = true;
    if (stoppable) void terminate();
  };
  process.on("SIGTERM", onTerm);
  try {
    stoppable = stoppableRig(build());
  } catch (e) {
    process.off("SIGTERM", onTerm);
    throw e;
  }
  if (signalled) void terminate();
  await new Promise((resolve) => setImmediate(resolve));
  return { rig: stoppable.rig, release: () => process.off("SIGTERM", onTerm), terminated };
}

/**
 * The rig a --lease run uses, so its caller (compare, at a try's deadline) can stop it with SIGTERM and leave nothing
 * running: terminate() refuses new agent sessions, stops every open one (its container goes) and closes the rig once,
 * which stops the proxy, reconciles its journal and settles the lease. close() returns that same closing.
 */
export function stoppableRig(rig: HostRig): { rig: HostRig; terminate: () => ReturnType<HostRig["close"]> } {
  const live = new Set<AgentSession>();
  let stopping = false;
  let closing: ReturnType<HostRig["close"]> | null = null;
  const close = () => (closing ??= rig.close());
  const track = (sandbox: Sandbox): Sandbox => ({
    ...sandbox,
    agent: (task, o) => {
      if (stopping) throw new IsolationError("review-units is stopping on SIGTERM; no new session starts");
      const session = sandbox.agent(task, o);
      live.add(session);
      return { ...session, stop: () => (live.delete(session), session.stop()) };
    },
  });
  return {
    rig: { ...rig, sandbox: (arm, calibration, model) => track(rig.sandbox(arm, calibration, model)), judgeSandbox: () => track(rig.judgeSandbox()), close },
    terminate: () => {
      stopping = true;
      for (const session of [...live]) {
        live.delete(session);
        session.stop();
      }
      return close();
    },
  };
}

/** review-units' exit: 0 when no arm stopped, 2 for any stop, and 10 for a cap stop on a --lease run, the exit compare's spend contract (src/runner/spend.ts) gives a cap stop. */
export const reviewUnitsExit = (run: { stops: unknown[]; stopped: boolean }, leased: boolean): number => (!run.stops.length ? 0 : leased && run.stopped ? CAP_STOP_EXIT : 2);
