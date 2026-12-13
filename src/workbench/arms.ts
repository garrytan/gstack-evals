// The workbench's arm runners, arm cache, grader and exposure detector (workbench plan v2, sections 1.2 and 4; F11, F12).
//
// An ArmRunner wraps a harness that already exists: review units (gstack-evals review-units, src/trial/review) for
// /review-style skills, and the L1 host launcher (quick/laneb/runner/launch.sh) for bug-fix tasks. Each run spends
// against one lease that compare admitted, and its spend is settled from that harness's metered journal: the local
// ledger review-units' metering proxy fills, or the L1 ledger file launch.sh's proxy and VM blocks settle into.
//
// The no-gstack arm and the current-best arm are cached under src/trial/cache.ts's 14-part session key (arm tree,
// slice, trials, model and the harness pins), so a try reruns them only when a pin changes or a keep moves the best.
// Grading stays out of that key: the grader's judgeKey is recorded beside each result, and a new grader regrades
// cached sessions without rerunning them.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { canonical, judgeKey, sessionKey, SESSION_KEY_PARTS, type SessionKey, type SessionKeyInput } from "../trial/cache.ts";
import { removeTree } from "../trial/cleanup.ts";
import { capStopFile, isValidReviewEntry, readReviewJournalEntries, sessionDir, type ReviewEntry } from "../trial/review/run.ts";
import { DEFAULT_BRANCHES } from "../trial/review/unit.ts";
import { loadSuite, resolveUnit, SUITES_DIR } from "../../lanes/review-noloss/suite.ts";
import { readUnit, type SmUnit } from "../../lanes/outcome-skills/statemachines/unit.ts";
import { exposure, readEvents, readStrictExposure, SESSION_HOME } from "../../lanes/outcome-skills/h2h/sessions/exposure.ts";
import type { Entry, Exposure, H2hArm, H2hScore, H2hSession, H2hUnit, Outcome as H2hOutcome, SessionEnd } from "../../lanes/outcome-skills/h2h/types.ts";
import {
  isValidPreflightGateProof,
  PreflightGateError,
  PROVIDER_KEY_ENV,
  resolvePreflightTargets,
  runPreflightGate,
  type FetchLike,
  type PreflightGateProof,
  type PreflightProvider,
  type SelftestRunner,
} from "../rig/preflight-gate.ts";
import { CAP_STOP_EXIT } from "../runner/spend.ts";
import type { L1SessionRow, TrialRecord } from "../types.ts";
import type { MeterRoute, SpendLease } from "../runner/spend.ts";
import { DEADLINE_GRACE_MS, isSafeGitBranch, L1_VM_LEAD_S, l1VmMicros, type ArmRole, type ExposureConfig, type GraderConfig, type H2hRunnerConfig, type L1RunnerConfig, type LoopConfig, type ReviewUnitsRunnerConfig } from "./loop.ts";

/** Failures counted apart from scores (R38, R95): a provider safety stop is its own outcome, never a model failure. */
export type FailureClass = "safety_stop" | "timeout" | "upstream" | "cap_stop" | "allowance_stop" | "arm_failure" | "contaminated";

export interface ArmSession {
  model: string;
  arm: ArmRole;
  task: string;
  trial: number;
  /** The harness's own outcome (1 pass, 0 fail, or a metric), or null when the session has no outcome to count. */
  value: number | null;
  failure: FailureClass | null;
  /** The adapter's signal that the session opened the arm's skill; null where the harness records none. */
  opened: boolean | null;
  /** The harness's structured signal that the skill's procedure ran; null where the harness records none. */
  procedure: boolean | null;
  transcript: string | null;
  /** Proxy refusals recorded on this session's meter (e.g. a subagent 402 E_ALLOWANCE), when non-zero. */
  refused?: number;
  /** A review unit's coverage gap, when its pass's output was malformed or incomplete: the kind alone, since the parser's reason can quote model output. */
  gap?: string;
  /** Exact session spend in USD when reported by the harness. */
  cost_usd?: number;
  /** Structured scoring outcome class (e.g. h2h's clean_fix | fix_broke | no_fix | no_fix_broke), preserved alongside binary value. */
  outcome_class?: H2hOutcome;
  /** Exposure markers matched for this session (diagnostic metadata). */
  exposure_markers?: string[];
  /** Raw outputs to archive. */
  files: string[];
}

export interface ArmRequest {
  /** This run's own directory; never reused, so a stopped run never resumes into the same output. */
  dir: string;
  arms: { role: ArmRole; sha: string | null }[];
  models: LoopConfig["models"];
  tasks: string[];
  trials: number;
  lease: SpendLease;
  allowance_usd: number;
  record: string;
  ledger: string;
  /** The try's deadline (epoch ms): a command still running then is stopped. */
  deadline_ms?: number;
  /** Optional in-process preflight gate proof minted by ops.ts for reuse when prepared proxy targets match. */
  preflight_proof?: PreflightGateProof | null;
  /** Optional injectable fetch for prepared L1 proxy.json preflight checks in keyless unit tests. */
  preflight_fetch?: FetchLike;
  /** Optional environment for prepared L1 proxy.json preflight checks when l1Runner's own env is omitted. */
  preflight_env?: Record<string, string | undefined>;
  /** Optional injectable selftest runner for prepared L1 proxy.json preflight checks in keyless unit tests. */
  preflight_selftest?: SelftestRunner;
}

/** A harness's own cap stop: compare records it as CAP_STOP and exits 10, and it is never retried to change a verdict. */
export class RunnerCapStop extends Error {}

/**
 * A run that may have left a paid resource up: launch.sh ended with a VM block still open on its L1 ledger, and it settles
 * a block only once its VM is down. compare leaves the run's lease open at its whole reservation instead of settling it.
 */
export class UnsettledRun extends Error {
  constructor(
    message: string,
    readonly capStop: boolean,
  ) {
    super(message);
  }
}

export type Exec = (argv: string[], o: { cwd: string; env: Record<string, string | undefined>; log: string; deadline_ms?: number; grace_ms?: number }) => Promise<number>;

export interface ArmRunner {
  kind: string;
  /** The session-key parts the harness pins, for one model. */
  pins(model: LoopConfig["models"][number]): Omit<SessionKeyInput, "arm_tree" | "task" | "sidecar_entry" | "model">;
  /** Why the harness cannot run the pinned inputs, or null: compare checks it before a try records or spends anything. */
  preflight?(): string | null;
  /** Why the harness cannot launch now (a port another process holds), or null: checked before a try records anything and again right before each launch. */
  busy?(): string | null;
  /** Where this run's spend is metered; the lease for the run is admitted on this route. */
  route(dir: string): MeterRoute;
  /** Spend each run can add beside its sessions (L1's VM hours), held in the run's lease. */
  overhead_micros?: number;
  /** The command lines run() would run, for --dry-run. */
  plan(req: ArmRequest): string[][];
  run(req: ArmRequest): Promise<ArmSession[]>;
}

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** The exit code execLogged gives a command it stopped at the try's deadline. */
export const DEADLINE_EXIT = 124;
/** The exit code execLogged gives a command it passed a signal on to, whatever the command itself exited. */
export const SIGNAL_EXIT = 143;
/** How long execLogged waits for a command's output pipes to close after it exits; a background child can hold them. */
const DRAIN_MS = 5000;
const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs a command in its own process group with stdout and stderr appended to a log file; resolves to its exit code once
 * it exits (output its background children still write after DRAIN_MS is not waited for). At the deadline it sends the
 * command SIGTERM, so its own trap stops its children and tears down what it started (launch.sh keeps reserving VM
 * blocks until then), and resolves DEADLINE_EXIT. Once a stopped command exits, whatever it left in its process group is
 * killed; a command still running after the grace is killed with its group, and the log says so. A SIGINT, SIGTERM or
 * SIGHUP compare receives while the command runs reaches it as SIGTERM, so it stops and cleans up rather than spending on;
 * the signal is latched, so the command resolves SIGNAL_EXIT even when it exits 0, and it gets the same grace.
 */
export const execLogged: Exec = (argv, o) =>
  new Promise((resolve) => {
    mkdirSync(o.cwd, { recursive: true });
    mkdirSync(dirname(o.log), { recursive: true });
    const out = Bun.file(o.log).writer();
    const child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stopped = false;
    let signalled = false;
    let settled = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const grace = o.grace_ms ?? DEADLINE_GRACE_MS;
    const stop = (why: string) => {
      out.write("compare: " + why + "; sending SIGTERM\n");
      child.kill("SIGTERM");
      kill ??= setTimeout(() => {
        out.write("compare: the command was still running " + grace / 60000 + " min after SIGTERM; killing its process group, so anything it started outside that group (a VM, a container) may still be up\n");
        killGroup();
      }, grace);
    };
    const forward = () => {
      signalled = true;
      stop("compare got a signal, so this step counts as stopped whatever the command exits");
    };
    for (const sig of FORWARDED) process.on(sig, forward);
    const timer = o.deadline_ms === undefined ? undefined : setTimeout(() => {
      stopped = true;
      stop("the try's deadline passed");
    }, Math.max(0, o.deadline_ms - Date.now()));
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      for (const sig of FORWARDED) process.off(sig, forward);
      for (const t of [timer, kill, drain]) clearTimeout(t);
      void out.end();
      resolve(signalled ? SIGNAL_EXIT : stopped ? DEADLINE_EXIT : code);
    };
    child.stdout.on("data", (b: Buffer) => settled || out.write(b));
    child.stderr.on("data", (b: Buffer) => settled || out.write(b));
    child.on("error", (e) => {
      out.write("spawn failed: " + e.message + "\n");
      done(127);
    });
    child.on("exit", (code) => {
      clearTimeout(kill);
      if (stopped || signalled) killGroup();
      drain = setTimeout(() => done(code ?? 1), DRAIN_MS);
    });
    child.on("close", (code) => done(code ?? 1));
  });

const armRef = (c: LoopConfig, sha40: string) => c.skill.repo + "@" + sha40;

/** Deterministic opaque token for a task ID or sealed path, matching lockHoldoutSplit's sha256Hex(id) prefix. */
export const opaqueTaskToken = (rawTask: string): string => "task:" + createHash("sha256").update(rawTask).digest("hex").slice(0, 12);

const opaqueCellLabel = (cell: { model: string | { id: string }; arm: string | { role: string }; task: string; trial: number }): string =>
  (typeof cell.model === "string" ? cell.model : cell.model.id) +
  " " +
  (typeof cell.arm === "string" ? cell.arm : cell.arm.role) +
  " " +
  opaqueTaskToken(cell.task) +
  " trial " +
  cell.trial;

/** The VM blocks launch.sh reserved on an L1 ledger file (<prefix>vm, <prefix>vm-<n>) that no settle row closes. */
function openVmBlocks(ledger: string, prefix: string): string[] {
  if (!existsSync(ledger)) return [];
  const rows = readFileSync(ledger, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { kind?: string; id?: string });
  const settled = new Set(rows.filter((r) => r.kind === "settle").map((r) => r.id));
  const vm = (id: unknown): id is string => typeof id === "string" && id.startsWith(prefix) && /^vm(-\d+)?$/.test(id.slice(prefix.length));
  return [...new Set(rows.flatMap((r) => (r.kind === "reserve" && vm(r.id) && !settled.has(r.id) ? [r.id] : [])))];
}

/**
 * Why launch.sh's batch ended at a cap, or null: exit 9 (the ledger refused the first VM block), a refused later block
 * (vm-cap-stop), or the proxy's cap stop in the pulled cap-stop.json or proxy-status-end.json, whatever launch.sh exited.
 * A proxy file that does not parse cannot rule a cap stop out, so it counts as one.
 */
function launchCapStop(run: string, code: number): string | null {
  if (code === 9) return "exit 9: the ledger refused the VM reserve";
  const vmStop = join(run, "vm-cap-stop");
  if (existsSync(vmStop) && readFileSync(vmStop, "utf8").startsWith("the ledger refused")) return readFileSync(vmStop, "utf8").trim();
  for (const f of ["cap-stop.json", "proxy-status-end.json"]) {
    const path = join(run, "pulled", "out", f);
    if (!existsSync(path)) continue;
    let status: { cap_stop?: unknown } | null;
    try {
      status = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return path + " is unreadable, so a proxy cap stop cannot be ruled out";
    }
    if (status?.cap_stop) return "the proxy recorded a cap stop in " + path + ": " + String(status.cap_stop);
  }
  return null;
}

/** A file's sha256, so a cache key moves when the file's content does; a missing file keys as missing. */
const fileSha = (path: string) => (existsSync(path) ? sha(readFileSync(path)) : "missing:" + path);

export type Checkout = (root: string) => { head: string | null; dirty: boolean };

/** The checkout's HEAD and whether a tracked file differs from it. */
export const gitCheckout: Checkout = (root) => {
  const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  const status = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" });
  return { head: head.status === 0 ? head.stdout.trim() : null, dirty: status.status !== 0 || status.stdout.trim() !== "" };
};

/** The arms run the code in this checkout, so it must be the evals_sha the cache keys name, with no tracked change. */
const checkoutProblem = (root: string, evalsSha: string, checkout: Checkout): string | null => {
  const c = checkout(root);
  if (c.head !== evalsSha) return "the checkout at " + root + " is at " + (c.head ?? "no readable HEAD") + ", not the loop's evals_sha " + evalsSha + "; the cached arms are keyed to that commit";
  return c.dirty ? "the checkout at " + root + " has tracked changes on top of evals_sha " + evalsSha + "; the cached arms are keyed to that commit alone" : null;
};

/** The suite file a review-units --suite value names: an id under the lane's suites dir, or a path from the checkout. */
export const suitePath = (suite: string, root: string) => (/^[a-z0-9][a-z0-9-]*$/.test(suite) ? join(SUITES_DIR, suite + ".json") : resolve(root, suite));

/**
 * The suite's sha256 as review-units loads it, so a cache key moves when a unit's head or check does. A sealed suite's
 * stub loads its sealed copy from sealed_root and keys by that copy; a stub with no sealed root, or whose sealed copy
 * does not load, throws rather than key by an error message, and the runner's preflight refuses it first. Any other file
 * that does not load keys by its bytes, and a missing one as missing.
 */
const suiteSha = (suite: string, root: string, sealedRoot: string | undefined) => {
  const path = suitePath(suite, root);
  try {
    return loadSuite(path, { sealedRoot: sealedRoot ?? null }).sha256;
  } catch (e) {
    let stub = false;
    try {
      stub = (JSON.parse(readFileSync(path, "utf8")) as { stub?: unknown }).stub === true;
    } catch {}
    if (stub) throw new Error("suite " + suite + " is a sealed stub that does not load" + (sealedRoot ? " from sealed_root " + sealedRoot : "; set runner.sealed_root") + ": " + (e as Error).message);
    return fileSha(path);
  }
};

/** review-units arm names: none for the no-gstack arm, else the role. */
const armName = (a: { role: ArmRole; sha: string | null }) => (a.sha === null ? "none" : a.role);

/** Classifies a review-units session's termination; completed and turn-cap sessions keep their outcome. */
export function reviewFailure(r: Pick<TrialRecord, "termination" | "provider_stop">, opts?: { codexAllowanceStops?: number; allowanceExhausted?: boolean }): FailureClass | null {
  const t = r.termination;
  if (r.provider_stop?.class === "filtered") return "safety_stop";
  switch (t.kind) {
    case "completed":
    case "turn_cap":
      return null;
    case "timeout":
      return "timeout";
    case "cap_stop":
      return "cap_stop";
    case "allowance_stop":
      return "allowance_stop";
    case "missing":
      if (t.code === "DR_ALLOWANCE_STOP") return "allowance_stop";
      if (t.code === "E_ALLOWANCE" && (opts?.allowanceExhausted === true || (opts?.codexAllowanceStops ?? 0) > 0)) return "allowance_stop";
      if (t.code === "UPSTREAM" && (opts?.codexAllowanceStops ?? 0) > 0) return "allowance_stop";
      return "upstream";
    case "arm_failure":
      return t.failure === "refusal" ? "safety_stop" : "arm_failure";
    default:
      return "upstream";
  }
}

/**
 * Pure path bindings for turning validated review-units journal entries into ArmSession records.
 * Used both by reviewUnitsRunner on live step directories and by offline regrade on restored copies.
 */
export interface ReviewSessionPaths {
  cellsFile: string;
  unitsFile?: string | null;
  taskDirs?: ReadonlyMap<string, string>;
  transcriptFor?: (entry: ReviewEntry, taskDir: string | undefined) => string | null;
}

/** Pure conversion from review-units journal entries to ArmSession records without touching the filesystem. */
export function reviewJournalToSessions(journal: readonly ReviewEntry[], paths: ReviewSessionPaths): ArmSession[] {
  const sessions: ArmSession[] = [];
  for (const e of journal) {
    const role = e.cell.arm as ArmRole;
    const failure = reviewFailure(e.record, { codexAllowanceStops: e.codex?.allowance_stops });
    const task = paths.taskDirs?.get(e.cell.unit);
    const kept = paths.transcriptFor ? paths.transcriptFor(e, task) : null;
    const refused = e.cost?.refused ?? 0;
    const kind = (e.parse as { kind?: string } | undefined)?.kind;
    const gap = kind === "malformed" || kind === "incomplete" ? kind : null;
    sessions.push({
      model: e.cell.model,
      arm: role,
      task: e.cell.unit,
      trial: e.cell.pass,
      value: failure === null || failure === "arm_failure" ? (e.record.check === null ? null : e.record.check ? 1 : 0) : null,
      failure,
      opened: e.record.opened,
      procedure: null,
      transcript: kept,
      ...(refused > 0 ? { refused } : {}),
      ...(gap ? { gap } : {}),
      files: [paths.cellsFile, ...(paths.unitsFile ? [paths.unitsFile] : []), ...(kept ? [kept] : [])],
    });
  }
  return sessions;
}

/**
 * Every entry of a review-units journal (cells.ndjson), in order, repeated cells kept. readReviewJournal merges a repeated
 * cell into its last entry, which would hide a duplicate cell from the smoke's and the grid's one-session-per-cell checks.
 */
function journalEntries(out: string, onWarning: (line: string) => void = console.error): ReviewEntry[] {
  return readReviewJournalEntries(out, onWarning, { requireReusable: false }).entries;
}

/** Best-effort count of valid entries for non-zero exit diagnostics; never throws so cap stops and signal exits are never masked. */
function bestEffortJournalCount(out: string): number {
  const file = join(out, "cells.ndjson");
  if (!existsSync(file)) return 0;
  try {
    let count = 0;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        if (isValidReviewEntry(JSON.parse(line))) count++;
      } catch {
        continue;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function cleanUnitTrees(out: string, log: string): void {
  const unitsDir = join(out, "units");
  const problems: string[] = [];
  try {
    if (!existsSync(unitsDir)) return;
    const scratchErr = removeTree(join(unitsDir, ".scratch"));
    if (scratchErr) problems.push(scratchErr);
    for (const entry of readdirSync(unitsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const treeErr = removeTree(join(unitsDir, entry.name, "tree"));
      if (treeErr) problems.push(treeErr);
    }
  } catch (e) {
    problems.push("could not inspect " + unitsDir + ": " + (e as Error).message);
  }
  if (problems.length) {
    try {
      mkdirSync(dirname(log), { recursive: true });
      appendFileSync(log, problems.map((p) => "cleanup warning: " + p + "\n").join(""));
    } catch {
      // cleanup is best-effort and must never mask the runner outcome
    }
  }
}

export function reviewUnitsRunner(c: LoopConfig & { runner: ReviewUnitsRunnerConfig }, o: { root: string; exec?: Exec; env?: Record<string, string | undefined>; checkout?: Checkout }): ArmRunner {
  const r = c.runner;
  const exec = o.exec ?? execLogged;
  const codexFile = (req: ArmRequest, host: string) => join(req.dir, "codex-arms-" + host + ".json");
  const groups = (models: LoopConfig["models"]) => [...new Set(models.map((m) => m.host))].map((host) => ({ host, models: models.filter((m) => m.host === host) }));
  const argvFor = (req: ArmRequest, host: string, models: string[]) => {
    const allowMicros = Math.round(req.allowance_usd * 1_000_000);
    const expectedSessionMicros = Math.round(c.smoke_session_usd * 1_000_000);
    const width = Math.max(1, req.arms.length);
    const totalSessions = width * models.length * req.tasks.length * req.trials;
    let maxParallel = 4;
    if (allowMicros > 0 && req.lease.reserved_micros < totalSessions * allowMicros) {
      const minRound = width * allowMicros;
      const priorExpected = Math.round(Math.max(0, totalSessions - width) * expectedSessionMicros * 1.35);
      const headroomBudget = Math.max(0, req.lease.reserved_micros - priorExpected);
      const maxUnitsPerRound = Math.max(1, Math.min(Math.floor(headroomBudget / minRound), Math.floor(req.lease.reserved_micros / minRound)));
      maxParallel = Math.min(4, maxUnitsPerRound * width);
    } else if (allowMicros > 0) {
      maxParallel = Math.min(4, Math.max(1, Math.floor(req.lease.reserved_micros / allowMicros)));
    }
    return [
      "bun", join(o.root, "bin", "gstack-evals"), "review-units",
      "--host", host,
      ...(host === "codex" && r.codex_arms ? ["--codex-arms", codexFile(req, host)] : []),
      "--suite", r.suite,
      "--units", ...req.tasks,
      "--arms", ...req.arms.map((a) => (a.sha === null ? "none" : armName(a) + "=" + armRef(c, a.sha))),
      "--models", ...models,
      "--source", ...r.sources,
      ...(r.base_branches?.length ? ["--base-branch", ...r.base_branches] : []),
      ...(r.installs?.length ? ["--install", ...r.installs] : []),
      ...(r.tests?.length ? ["--test", ...r.tests] : []),
      ...(host === "claude" && r.voice !== true ? ["--no-voice"] : []),
      ...(host === "claude" ? ["--cap-stops"] : []),
      "--allow-coverage-gaps",
      "--no-retain-trees",
      "--queue-reservations",
      ...(maxParallel < 4 ? ["--parallel", String(Math.max(1, maxParallel))] : []),
      ...(r.sealed_root ? ["--sealed-root", r.sealed_root] : []),
      "--passes", String(req.trials),
      "--timeout", String(r.timeout_s),
      "--allowance", String(req.allowance_usd),
      "--lease", req.lease.lease_id,
      "--ledger", req.ledger,
      "--record", req.record,
      "--out", join(req.dir, "review-units-" + host),
    ];
  };
  return {
    kind: "review-units",
    pins: (m) => ({ fixture_tree: { suite: r.suite, suite_sha256: suiteSha(r.suite, o.root, r.sealed_root), units: r.units, ...(r.base_branches?.length ? { base_branches: [...r.base_branches] } : {}), ...(r.installs?.length ? { installs: [...r.installs] } : {}), ...(r.tests?.length ? { tests: [...r.tests] } : {}) }, verifier: r.evals_sha, image_digest: null, recipe: r.evals_sha, host_version: m.host === "codex" ? { host: m.host, codex_arms_sha256: r.codex_arms ? fileSha(resolve(o.root, r.codex_arms)) : null } : r.voice === true ? { host: m.host, voice: true } : m.host, adapter_sha256: r.evals_sha, isolation: "docker", timeout_s: r.timeout_s, env_values: null, policy: null }),
    preflight: () => {
      const checkout = checkoutProblem(o.root, r.evals_sha, o.checkout ?? gitCheckout);
      if (checkout) return checkout;
      if (c.grader.kind === "native") return "grader " + c.grader.id + " is native, but a review unit's session carries no native score (review-units sets no check on it), so every session would be scored as missing; name a command grader";
      let loaded: ReturnType<typeof loadSuite>;
      try {
        loaded = loadSuite(suitePath(r.suite, o.root), { sealedRoot: r.sealed_root ?? null });
      } catch (e) {
        return "suite " + r.suite + " does not load, so review-units would refuse it after the try's lease was admitted: " + (e as Error).message;
      }
      const isSealedSuite = loaded.suite.sealed === true || Boolean(r.sealed_root);
      const resolved = c.dev_slice.tasks.map((t) => ({ t, ...resolveUnit(loaded.suite, t) }));
      const refs = resolved.filter((x) => x.unit?.id !== x.t);
      if (refs.length) {
        if (isSealedSuite) {
          return "dev_slice names " + refs.length + " unit(s) by something other than their full unit id (" + refs.slice(0, 5).map((x) => opaqueTaskToken(x.t)).join("; ") + "), and review-units reports sessions by full id, so the grid check would fail after spending; write each dev task as its full id";
        }
        return "dev_slice names " + refs.length + " unit(s) by something other than their full unit id, and review-units reports sessions by full id, so the grid check would fail after spending: " + refs.slice(0, 5).map((x) => JSON.stringify(x.t) + (x.unit ? " is " + x.unit.id : ": " + x.problem)).join("; ") + "; write each dev task as its full id";
      }
      const parsePairs = (entries: readonly string[] | undefined): Map<string, string> => {
        const map = new Map<string, string>();
        for (const entry of entries ?? []) {
          const at = entry.indexOf("=");
          if (at > 0 && entry.slice(at + 1).trim().length > 0) map.set(entry.slice(0, at), entry.slice(at + 1));
        }
        return map;
      };
      const sourceMap = parsePairs(r.sources);
      const branchMap = parsePairs(r.base_branches);
      const installMap = parsePairs(r.installs);
      for (const [repo, branch] of branchMap) {
        if (!isSafeGitBranch(branch)) return "runner.base_branches gives " + repo + " an unsafe or invalid git branch name " + JSON.stringify(branch);
      }
      const resolvedRepos = [...new Set(resolved.map((x) => x.unit!.repo))];
      const missingBranch = resolvedRepos.filter((repo) => !branchMap.has(repo) && !Object.hasOwn(DEFAULT_BRANCHES, repo));
      if (missingBranch.length) return "no base branch is known for " + missingBranch.join(", ") + ", so review-units would refuse it after the try's lease was admitted; add <owner>/<repo>=<branch> entries to runner.base_branches";
      const enforceSourceCoverage = resolvedRepos.length > 1 || (r.base_branches?.length ?? 0) > 0 || (r.installs?.length ?? 0) > 0 || resolvedRepos.some((repo) => !Object.hasOwn(DEFAULT_BRANCHES, repo));
      if (enforceSourceCoverage) {
        const missingSource = resolvedRepos.filter((repo) => !sourceMap.has(repo));
        if (missingSource.length) return "no --source entry in runner.sources for " + missingSource.join(", ") + ", so review-units would refuse it after the try's lease was admitted; add <owner>/<repo>=<clone path> entries to runner.sources";
        const unknownBranches = [...branchMap.keys()].filter((repo) => !sourceMap.has(repo));
        if (unknownBranches.length) return "runner.base_branches names " + unknownBranches.join(", ") + ", which is not in runner.sources";
        const unknownInstalls = [...installMap.keys()].filter((repo) => !sourceMap.has(repo));
        if (unknownInstalls.length) return "runner.installs names " + unknownInstalls.join(", ") + ", which is not in runner.sources";
      }
      const refCollisions = resolved
        .map((x) => {
          const u = x.unit!;
          const effectiveBranch = branchMap.get(u.repo) ?? DEFAULT_BRANCHES[u.repo];
          return effectiveBranch === "pr-" + u.pr ? (isSealedSuite ? opaqueTaskToken(u.id) : u.id) + " (base branch " + effectiveBranch + " collides with generated head ref pr-" + u.pr + ")" : null;
        })
        .filter((x): x is string => x !== null);
      if (refCollisions.length) return "runner.base_branches collides with generated PR head ref(s): " + refCollisions.slice(0, 5).join("; ");
      try {
        suiteSha(r.suite, o.root, r.sealed_root);
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    },
    route: () => ({ kind: "proxy" }),
    plan: (req) => groups(req.models).map((g) => argvFor(req, g.host, g.models.map((m) => m.id))),
    async run(req) {
      mkdirSync(req.dir, { recursive: true });
      const sessions: ArmSession[] = [];
      for (const g of groups(req.models)) {
        const out = join(req.dir, "review-units-" + g.host);
        const log = join(req.dir, "review-units-" + g.host + ".log");
        if (g.host === "codex" && r.codex_arms) {
          const file = JSON.parse(readFileSync(resolve(o.root, r.codex_arms), "utf8")) as { arms?: Record<string, unknown> };
          writeFileSync(codexFile(req, g.host), JSON.stringify({ ...file, arms: Object.fromEntries(req.arms.map((a) => [armName(a), file.arms?.[armName(a)]])) }, null, 2) + "\n");
        }
        let code: number;
        try {
          code = await exec(argvFor(req, g.host, g.models.map((m) => m.id)), { cwd: o.root, env: o.env ?? process.env, log, ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
        } finally {
          cleanUnitTrees(out, log);
        }
        if (code !== 0) {
          const count = bestEffortJournalCount(out);
          throw new (code === CAP_STOP_EXIT || existsSync(capStopFile(out)) ? RunnerCapStop : Error)("review-units exited " + code + (count ? " after journaling " + count + " session(s); a stopped grid is incomplete, and its outputs stay in " + out : " with no session journaled") + "; see " + log);
        }
        const journal = journalEntries(out, (warning) => {
          try {
            mkdirSync(dirname(log), { recursive: true });
            appendFileSync(log, warning + "\n");
          } catch {
            // warning log is best-effort and must never mask the runner outcome
          }
          console.error(warning);
        });
        const unitsFile = join(out, "units.json");
        const hasUnits = existsSync(unitsFile);
        const taskDirs = new Map(hasUnits ? (JSON.parse(readFileSync(unitsFile, "utf8")) as { units: { id: string; task: string }[] }).units.map((u) => [u.id, u.task]) : []);
        sessions.push(
          ...reviewJournalToSessions(journal, {
            cellsFile: join(out, "cells.ndjson"),
            unitsFile: hasUnits ? unitsFile : null,
            taskDirs,
            transcriptFor: (e, task) => {
              if (task === undefined) return null;
              const transcript = join(sessionDir(out, e.cell.model, e.cell.arm, task, e.cell.pass), "host", "transcript.ndjson");
              return existsSync(transcript) ? transcript : null;
            },
          }),
        );
      }
      return sessions;
    },
  };
}

/**
 * The L1 host launcher: the loop's prepare command builds the run dir from request.json, launch.sh runs the batch on a
 * fresh VM against this run's own L1 ledger file (its approval row is the lease's amount), and table.ts writes the
 * session table the sessions are read from. launch.sh always meters the VM at the loop's frozen rate, whatever the
 * caller's environment says, and the lease holds the VM's worst case beside the sessions. The table reads a config
 * bound to this run: the loop's template with "{run}" replaced by the run dir, and no path outside it.
 */
const RUN = "{run}/";

/** Why an L1 table template cannot be bound to one run, or null. */
export function tableTemplateProblem(root: string, tableConfig: string): string | null {
  const path = resolve(root, tableConfig);
  if (isAbsolute(tableConfig) || !path.startsWith(resolve(root) + sep)) return "table_config " + JSON.stringify(tableConfig) + " is not a path inside the checkout " + root;
  let cfg: { jobs?: { dir?: unknown }[]; sessions?: unknown[] };
  try {
    cfg = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return "table_config " + path + " is not readable JSON: " + (e as Error).message;
  }
  if (!Array.isArray(cfg.jobs) || !cfg.jobs.length || !Array.isArray(cfg.sessions) || !cfg.sessions.length) return "table_config " + path + " needs jobs and sessions, each under " + RUN;
  const bad = [...cfg.jobs.map((j) => j?.dir), ...cfg.sessions].filter((x) => typeof x !== "string" || !x.startsWith(RUN) || x.split("/").includes("..") || x.slice(RUN.length).includes("{run}"));
  return bad.length ? "table_config " + path + " names " + bad.length + " path(s) that are not under the step's run dir, so its table could grade another run's sessions: " + bad.slice(0, 3).map((x) => JSON.stringify(x)).join(", ") + "; write every jobs[].dir and sessions[] path as " + RUN + "<path>" : null;
}
/**
 * Whether something accepts TCP connections on host:port, the check quick/laneb/r3/r3b.ts makes before it launches: true
 * when a connection opens, false when it is refused, null when the probe itself could not run or timed out.
 */
export function portTaken(host: string, port: string): boolean | null {
  const r = spawnSync("bash", ["-c", 'exec 3<>"/dev/tcp/$1/$2"', "bash", host, port], { stdio: "ignore", timeout: 10_000 });
  return r.error || r.status === null ? null : r.status === 0;
}

/**
 * Why a smoke's sessions do not match its plan, one line per problem: each (model, arm) must come back as exactly one
 * clean session on task, trial 1 (no failure, no proxy refusal and no coverage gap, which review-units records without
 * stopping under --allow-coverage-gaps), and a session for any other cell is a problem too. compare try and tier 1 share it.
 */
export function smokeCellProblems(sessions: readonly ArmSession[], models: readonly { id: string }[], arms: readonly ArmRole[], task: string): string[] {
  const cellKey = (s: { model: string; arm: string; task: string; trial: number }) => s.model + "\u0000" + s.arm + "\u0000" + s.task + "\u0000" + s.trial;
  const planned = new Set(models.flatMap((m) => arms.map((role) => cellKey({ model: m.id, arm: role, task, trial: 1 }))));
  return [
    ...models.flatMap((m) => arms.flatMap((role) => {
      const own = sessions.filter((s) => s.model === m.id && s.arm === role && s.task === task && s.trial === 1);
      if (!own.length) return [role + " on " + m.id + " ran no session"];
      if (own.length > 1) return [role + " on " + m.id + " ran " + own.length + " sessions for one cell"];
      if (own[0]!.failure !== null) return [role + " on " + m.id + ": " + own[0]!.failure];
      if ((own[0]!.refused ?? 0) > 0) return [role + " on " + m.id + ": proxy refused " + own[0]!.refused + " request(s)"];
      if (own[0]!.gap) return [role + " on " + m.id + ": coverage gap (" + own[0]!.gap + " output; see the run's cells.ndjson)"];
      return [];
    })),
    ...sessions.filter((s) => !planned.has(cellKey(s))).map((s) => opaqueCellLabel(s) + " is a session the smoke did not plan"),
  ];
}

/** launch.sh's exit when its own ledger service did not bind the ledger port, which it checks after the probe above. */
export const LAUNCH_UNBOUND_EXIT = 8;

const CANONICAL_L1_PROVIDER_BASE_URLS: Record<PreflightProvider, string> = {
  anthropic: "https://api.anthropic.com",
  openrouter: "https://openrouter.ai/api",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
};

function preflightConfigError(reason: string): PreflightGateError {
  return new PreflightGateError("E_PREFLIGHT_GATE", reason, {
    ok: false,
    code: "E_PREFLIGHT_GATE",
    reason,
    selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
    providers: null,
    proof: null,
    durationMs: 0,
  });
}

function validatePreparedL1ProxyConfig(proxyPath: string, models: LoopConfig["models"]): void {
  const abs = resolve(proxyPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw preflightConfigError("malformed proxy config at " + abs + ": " + (err instanceof Error ? err.message : String(err)));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw preflightConfigError("proxy config at " + abs + " is not a JSON object");
  }
  const obj = parsed as {
    routes?: Record<string, { key_env?: unknown; base_url?: unknown }>;
    models?: Record<string, { route?: unknown }>;
  };
  if (!obj.models || typeof obj.models !== "object" || Array.isArray(obj.models)) {
    throw preflightConfigError("prepared proxy config at " + abs + " is missing a models object");
  }
  if (!obj.routes || typeof obj.routes !== "object" || Array.isArray(obj.routes)) {
    throw preflightConfigError("prepared proxy config at " + abs + " is missing a routes object");
  }
  for (const m of models) {
    const entry = obj.models[m.id];
    if (!entry || typeof entry !== "object") {
      throw preflightConfigError("prepared proxy config at " + abs + " has no model entry for " + JSON.stringify(m.id));
    }
    const route = typeof entry.route === "string" ? entry.route.trim() : "";
    if (!(route in PROVIDER_KEY_ENV)) {
      throw preflightConfigError("prepared proxy config at " + abs + " maps " + JSON.stringify(m.id) + " to unsupported route " + JSON.stringify(entry.route));
    }
    const provider = route as PreflightProvider;
    const routeCfg = obj.routes[provider];
    if (!routeCfg || typeof routeCfg !== "object") {
      throw preflightConfigError("prepared proxy config at " + abs + " is missing route definition " + JSON.stringify(provider) + " for " + JSON.stringify(m.id));
    }
    if (routeCfg.key_env !== undefined) {
      if (typeof routeCfg.key_env !== "string" || routeCfg.key_env.trim() !== PROVIDER_KEY_ENV[provider]) {
        throw preflightConfigError(
          "prepared proxy config at " +
            abs +
            " route " +
            JSON.stringify(provider) +
            " sets unsupported key_env " +
            JSON.stringify(routeCfg.key_env) +
            " (expected " +
            PROVIDER_KEY_ENV[provider] +
            ")",
        );
      }
    }
    if (routeCfg.base_url !== undefined) {
      const normalized = typeof routeCfg.base_url === "string" ? routeCfg.base_url.trim().replace(/\/+$/, "") : "";
      const expected = CANONICAL_L1_PROVIDER_BASE_URLS[provider];
      if (normalized !== expected) {
        throw preflightConfigError(
          "prepared proxy config at " +
            abs +
            " route " +
            JSON.stringify(provider) +
            " sets unverified base_url " +
            JSON.stringify(routeCfg.base_url) +
            " (expected " +
            expected +
            ")",
        );
      }
    }
  }
}

export function l1Runner(c: LoopConfig & { runner: L1RunnerConfig }, o: { root: string; exec?: Exec; env?: Record<string, string | undefined>; checkout?: Checkout; portTaken?: (host: string, port: string) => boolean | null; preflightFetch?: FetchLike; preflightSelftest?: SelftestRunner }): ArmRunner {
  const r = c.runner;
  const exec = o.exec ?? execLogged;
  let preparedProof: PreflightGateProof | null = null;
  const busy = () => {
    const port = (o.env ?? process.env).LEDGER_PORT || "9911";
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return "LEDGER_PORT " + JSON.stringify(port) + " is not a TCP port from 1 to 65535";
    const taken = (o.portTaken ?? portTaken)("127.0.0.1", port);
    if (taken === null) return "127.0.0.1:" + port + " could not be probed, so a stale ledger service there cannot be ruled out; check the port by hand or set LEDGER_PORT to one that can be probed";
    return taken ? "127.0.0.1:" + port + " is already taken, so launch.sh's ledger service could not bind it and the VM's tunnel would meter against whatever holds it (a stale ledger service from a killed launch.sh, or another run's); stop that process or set LEDGER_PORT to a free port" : null;
  };
  const ledgerOf = (dir: string) => join(dir, "l1-ledger.jsonl");
  const steps = (req: ArmRequest) => {
    const run = join(req.dir, "run");
    return [
      r.prepare_argv,
      ["bash", join(o.root, "quick", "laneb", "runner", "launch.sh"), run, c.loop_id + "-", String(req.lease.reserved_micros / 1_000_000)],
      ["bun", join(o.root, "quick", "laneb", "l1", "table.ts"), join(req.dir, "table-config.json"), join(req.dir, "sessions.jsonl")],
    ];
  };
  const bindTable = (req: ArmRequest) => {
    const problem = tableTemplateProblem(o.root, r.table_config);
    if (problem) throw new Error(problem);
    const run = join(req.dir, "run") + "/";
    const cfg = JSON.parse(readFileSync(resolve(o.root, r.table_config), "utf8")) as { jobs: { dir: string }[]; sessions: string[] };
    writeFileSync(join(req.dir, "table-config.json"), JSON.stringify({ ...cfg, jobs: cfg.jobs.map((j) => ({ ...j, dir: run + j.dir.slice(RUN.length) })), sessions: cfg.sessions.map((x) => run + x.slice(RUN.length)) }, null, 2) + "\n");
  };
  return {
    kind: "l1",
    pins: (m) => ({ fixture_tree: r.task_set, verifier: r.evals_sha, image_digest: null, recipe: { evals_sha: r.evals_sha, prepare_argv: r.prepare_argv, table_config_sha256: fileSha(resolve(o.root, r.table_config)) }, host_version: m.host, adapter_sha256: r.evals_sha, isolation: "ubicloud-vm", timeout_s: r.timeout_s, env_values: null, policy: null }),
    preflight: () => checkoutProblem(o.root, r.evals_sha, o.checkout ?? gitCheckout) ?? tableTemplateProblem(o.root, r.table_config),
    busy,
    route: (dir) => ({ kind: "l1-ledger", ledger: ledgerOf(dir) }),
    overhead_micros: l1VmMicros(r, c.try_hours),
    plan: steps,
    async run(req) {
      mkdirSync(req.dir, { recursive: true });
      const ledger = ledgerOf(req.dir);
      if (!existsSync(ledger)) writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), item: c.ledger.item, kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros, lease_id: req.lease.lease_id, note: "the try's lease on " + c.ledger.item + "; spend here settles that lease" }) + "\n");
      const request = join(req.dir, "request.json");
      writeFileSync(request, JSON.stringify({ run: join(req.dir, "run"), arms: req.arms.map((a) => ({ role: a.role, arm: r.arm_map[a.role], ref: a.sha ? armRef(c, a.sha) : null })), models: req.models, tasks: req.tasks, trials: req.trials, allowance_usd: req.allowance_usd }, null, 2) + "\n");
      bindTable(req);
      const env = { ...(o.env ?? process.env), LEDGER: ledger, ITEM: c.ledger.item, WORKBENCH_REQUEST: request, VM_USD_PER_HOUR: String(r.vm_usd_per_hour), VM_RESERVE_HOURS: String(r.vm_reserve_hours), VM_EXTEND_LEAD_SEC: String(L1_VM_LEAD_S) };
      for (const [i, argv] of steps(req).entries()) {
        const taken = i === 1 ? busy() : null;
        if (taken) throw new Error("E_LEDGER_PORT_BUSY launch.sh was not started: " + taken);
        const code = await exec(argv, { cwd: o.root, env, log: join(req.dir, "l1-step-" + (i + 1) + ".log"), ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
        if (i === 1) {
          const log = join(req.dir, "l1-step-2.log");
          const capStop = launchCapStop(join(req.dir, "run"), code);
          const vms = openVmBlocks(ledger, c.loop_id + "-");
          if (vms.length) {
            const name = existsSync(log) ? /^vm: (\S+)$/m.exec(readFileSync(log, "utf8"))?.[1] : undefined;
            throw new UnsettledRun("launch.sh exited " + code + " with VM block(s) " + vms.join(", ") + " still open on " + ledger + ", and it settles a block only once its VM is down, so VM " + (name ?? "(its name is not in the log)") + " may still be up and billing" + (capStop ? "; the batch also stopped at a cap (" + capStop + ")" : "") + "; the VM may hold the only copy of the trial outputs and the proxy's session journal, so first pull them and reconcile the sessions with the commands launch.sh printed in " + log + ", then take the VM down (ubi-runner.sh down " + (name ?? "<vm>") + "), settle each open VM block in that ledger at the VM's hours; the try's lease stays held at its whole reservation and closes through reconcileLate, with the owner's words, once it expires", capStop !== null);
          }
          if (capStop) throw new RunnerCapStop("launch.sh stopped at the lease's cap (" + capStop + "); see " + log);
          const unbound = code === LAUNCH_UNBOUND_EXIT && existsSync(log) ? /^E_LEDGER_PORT_BUSY (.*)$/m.exec(readFileSync(log, "utf8"))?.[1] : undefined;
          if (unbound) throw new Error("E_LEDGER_PORT_BUSY " + unbound);
        }
        if (code !== 0) throw new Error("L1 step " + (i + 1) + " (" + argv.slice(0, 2).join(" ") + ") exited " + code + "; see " + join(req.dir, "l1-step-" + (i + 1) + ".log"));
        if (i === 0) {
          const preparedProxy = join(req.dir, "run", "proxy.json");
          if (existsSync(preparedProxy)) {
            validatePreparedL1ProxyConfig(preparedProxy, req.models);
            const targets = resolvePreflightTargets(req.models, { proxyConfigPath: preparedProxy });
            const usableProof =
              (req.preflight_proof &&
              isValidPreflightGateProof(
                req.preflight_proof,
                targets.providers,
                targets.models,
                targets.providerPins,
                targets.targets,
              )
                ? req.preflight_proof
                : null) ??
              (preparedProof &&
              isValidPreflightGateProof(
                preparedProof,
                targets.providers,
                targets.models,
                targets.providerPins,
                targets.targets,
              )
                ? preparedProof
                : null);
            const gate = await runPreflightGate({
              providers: targets.providers,
              targets: targets.targets,
              models: targets.models,
              providerPins: targets.providerPins,
              env: o.env ?? req.preflight_env,
              fetchImpl: req.preflight_fetch ?? o.preflightFetch,
              selftest: req.preflight_selftest ?? o.preflightSelftest,
              proof: usableProof,
            });
            if (!gate.ok) {
              throw new PreflightGateError(
                gate.code ?? "E_PREFLIGHT_GATE",
                gate.reason ?? "pre-fleet gate refused prepared run/proxy.json",
                gate,
              );
            }
            if (gate.proof) preparedProof = gate.proof;
          }
        }
      }
      const roleOf = new Map(Object.entries(r.arm_map).map(([role, arm]) => [arm, role as ArmRole]));
      const rows = readFileSync(join(req.dir, "sessions.jsonl"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as L1SessionRow);
      const counts = new Map<string, number>();
      return rows.map((row) => {
        const k = row.model + "|" + row.arm + "|" + row.task;
        counts.set(k, (counts.get(k) ?? 0) + 1);
        const failure: FailureClass | null = row.outcome === "graded" ? null : row.outcome === "cap_stop" ? "cap_stop" : row.outcome === "contaminated" ? "contaminated" : "upstream";
        return { model: row.model, arm: roleOf.get(row.arm) ?? ("unknown:" + row.arm as ArmRole), task: row.task, trial: counts.get(k)!, value: failure === null ? (row.pass ? 1 : 0) : null, failure, opened: row.load_investigate, procedure: row.complete, transcript: null, files: [join(req.dir, "sessions.jsonl"), ledger] };
      });
    },
  };
}

const SAFE_UNIT_ID = /^[A-Za-z0-9_.-]+$/;
const H2H_RUNNER_FILES = ["lanes/outcome-skills/h2h/sessions/run.ts", "lanes/outcome-skills/h2h/sessions/exposure.ts", "lanes/outcome-skills/h2h/sessions/markers.json", "lanes/outcome-skills/h2h/sessions/session.ts"];
const H2H_SCORER_FILES = ["lanes/outcome-skills/h2h/score/score.ts", "lanes/outcome-skills/h2h/score/rules.ts", "lanes/outcome-skills/h2h/score/tree.ts"];
const H2H_INSTALL_FILES = ["lanes/outcome-skills/h2h/arms/install.ts", "lanes/outcome-skills/h2h/arms/recipes.ts"];

interface H2hUnitSet {
  baseDir: string;
  manifestPath: string | null;
  manifestSha: string | null;
  manifestUnits: Map<string, Partial<H2hUnit>> | null;
}

function resolveSafeUnitDir(baseDir: string, id: string): string | null {
  if (!SAFE_UNIT_ID.test(id) || id === "." || id === "..") return null;
  const base = resolve(baseDir);
  const dir = resolve(base, id);
  return dir.startsWith(base + sep) ? dir : null;
}

function loadH2hUnitSet(unitsDir: string, root: string): { ok: true; set: H2hUnitSet } | { ok: false; error: string } {
  if (!unitsDir || unitsDir.split(/[\\/]/).includes("..")) return { ok: false, error: "units_dir " + JSON.stringify(unitsDir) + " is missing or contains a .. traversal segment" };
  const target = resolve(root, unitsDir);
  if (!existsSync(target)) return { ok: false, error: "units_dir " + target + " does not exist" };
  const st = statSync(target);
  const parseManifest = (file: string): { ok: true; units: Map<string, Partial<H2hUnit>>; unitDirs?: string; sha256: string } | { ok: false; error: string } => {
    try {
      const raw = readFileSync(file);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<H2hUnit>[] | { units?: Partial<H2hUnit>[]; unit_dirs?: unknown };
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.units) ? parsed.units : null;
      if (!list || list.some((u) => typeof u?.id !== "string" || !u.id)) return { ok: false, error: "unit manifest " + file + " must be a JSON array or { units: [...] } with string unit ids" };
      const unitDirs = !Array.isArray(parsed) && typeof parsed?.unit_dirs === "string" ? parsed.unit_dirs : undefined;
      return { ok: true, units: new Map(list.map((u) => [u.id!, u])), ...(unitDirs !== undefined ? { unitDirs } : {}), sha256: sha(raw) };
    } catch (e) {
      return { ok: false, error: "unit manifest " + file + " is not readable JSON: " + (e as Error).message };
    }
  };
  if (st.isFile()) {
    const m = parseManifest(target);
    if (!m.ok) return m;
    const parent = dirname(target);
    let baseDir = parent;
    if (m.unitDirs !== undefined) {
      if (isAbsolute(m.unitDirs) || m.unitDirs.split(/[\\/]/).includes("..")) return { ok: false, error: "unit manifest " + target + " sets unit_dirs outside its directory: " + JSON.stringify(m.unitDirs) };
      const candidate = resolve(parent, m.unitDirs);
      if (candidate !== parent && !candidate.startsWith(parent + sep)) return { ok: false, error: "unit manifest " + target + " sets unit_dirs outside its directory: " + JSON.stringify(m.unitDirs) };
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) return { ok: false, error: "unit manifest " + target + " names missing unit_dirs " + candidate };
      baseDir = candidate;
    }
    return { ok: true, set: { baseDir, manifestPath: target, manifestSha: m.sha256, manifestUnits: m.units } };
  }
  if (!st.isDirectory()) return { ok: false, error: "units_dir " + target + " is neither a directory nor a manifest JSON file" };
  const manifest = join(target, "units.json");
  if (existsSync(manifest) && statSync(manifest).isFile()) {
    const m = parseManifest(manifest);
    if (!m.ok) return m;
    return { ok: true, set: { baseDir: target, manifestPath: manifest, manifestSha: m.sha256, manifestUnits: m.units } };
  }
  return { ok: true, set: { baseDir: target, manifestPath: null, manifestSha: null, manifestUnits: null } };
}

function resolveArmHomesPath(armHomes: string, root: string): string {
  const home = resolve(homedir());
  const expanded = armHomes === "~" ? home : armHomes.startsWith("~/") ? join(home, armHomes.slice(2)) : armHomes;
  return resolve(root, expanded);
}

function resolveRealTarget(target: string, depth = 0): string {
  const abs = resolve(target);
  if (depth > 16) return abs;
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const linked = resolve(dirname(cur), readlinkSync(cur));
        return resolveRealTarget(tail.length ? join(linked, ...tail) : linked, depth + 1);
      }
    } catch {}
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return tail.length ? join(realpathSync(cur), ...tail) : realpathSync(cur);
}

function hostClaudeProblem(armHomes: string | undefined, root: string): string | null {
  if (!armHomes) return null;
  const homeLex = resolve(homedir());
  const homeReal = resolveRealTarget(homeLex);
  const claudeLex = join(homeLex, ".claude");
  const claudeReal = resolveRealTarget(claudeLex);
  const claudeUnderReal = join(homeReal, ".claude");
  const touchesHostClaude = (p: string) =>
    p === homeLex || p === homeReal ||
    p === claudeLex || p.startsWith(claudeLex + sep) ||
    p === claudeReal || p.startsWith(claudeReal + sep) ||
    p === claudeUnderReal || p.startsWith(claudeUnderReal + sep);
  const resolvedLex = resolveArmHomesPath(armHomes, root);
  const resolvedReal = resolveRealTarget(resolvedLex);
  if (touchesHostClaude(resolvedLex) || touchesHostClaude(resolvedReal)) {
    return "runner.arm_homes (" + resolvedReal + ") must be an isolated directory and must never touch host ~/.claude";
  }
  if (existsSync(resolvedReal) && statSync(resolvedReal).isDirectory()) {
    for (const ent of readdirSync(resolvedReal, { withFileTypes: true })) {
      const childReal = resolveRealTarget(join(resolvedReal, ent.name));
      if (touchesHostClaude(childReal)) {
        return "runner.arm_homes child " + ent.name + " (" + childReal + ") resolves inside host ~/.claude";
      }
    }
  }
  return null;
}

const H2H_SESSION_ENDS = new Set<SessionEnd>(["completed", "limit_wall", "limit_turns", "limit_allowance", "upstream", "infra", "safety_stop", "cap_stop"]);
const H2H_OUTCOMES = new Set<H2hOutcome>(["clean_fix", "fix_broke", "no_fix", "no_fix_broke"]);

/** Classifies an h2h session's termination and score gap into the workbench's failure classes.
 *  limit_allowance stops a single session at its per-session dollar allowance and is scored normally by h2h score;
 *  only ledger cap_stop (or score gap CAP_STOP) maps to cap_stop. */
export function h2hFailure(s: Pick<H2hSession, "end" | "gap">, score?: Pick<H2hScore, "outcome" | "gap"> | null): FailureClass | null {
  if (s.end === "cap_stop" || score?.gap === "CAP_STOP") return "cap_stop";
  if (s.end === "limit_wall") return "timeout";
  if (s.end === "safety_stop") return "safety_stop";
  if (s.end === "upstream" || s.end === "infra" || s.gap != null) return "upstream";
  if (score && score.outcome === null && score.gap != null) return "upstream";
  return null;
}

export interface H2hCellInput {
  index: number;
  cell_id: string;
  model: LoopConfig["models"][number];
  arm: { role: ArmRole; sha: string | null; h2h_arm: H2hArm; ref: string | null; home: string };
  task: string;
  trial: number;
  entry: Entry;
  unit_dir: string;
  unit: SmUnit;
  out_dir: string;
  allowance_usd: number;
  timeout_s: number;
  strict_exposure: boolean;
  ledger: string;
  lease: SpendLease;
  deadline_ms?: number;
}

export interface H2hCellOutput {
  session: H2hSession;
  score: H2hScore | null;
  /** Optional explicit transcript path(s) inside req.dir; when omitted, sdk-messages.jsonl, claude-session.jsonl, and session.transcript under out_dir are checked. */
  transcript?: string | string[] | null;
  files?: string[];
}

export type H2hRunCell = (cell: H2hCellInput) => Promise<H2hCellOutput>;

const h2hCellKey = (model: string, role: string, task: string, trial: number) => model + "\u0000" + role + "\u0000" + task + "\u0000" + trial;

const h2hCellSlug = (model: string, role: ArmRole, task: string, trial: number) =>
  [model, role, task, "t" + trial].map((p) => p.replace(/[^A-Za-z0-9_.-]+/g, "_")).join("__") +
  "-" + sha(h2hCellKey(model, role, task, trial)).slice(0, 8);

function resolveConfinedFile(rawPath: string, rootAbs: string, rootReal: string, baseDir: string, label: string, required: boolean): string | null {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    if (required) throw new Error("h2h " + label + " path must be a non-empty string");
    return null;
  }
  const inRoot = (p: string) => p === rootAbs || p.startsWith(rootAbs + sep) || p === rootReal || p.startsWith(rootReal + sep);
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
  if (!inRoot(candidate)) {
    throw new Error("h2h " + label + " path " + JSON.stringify(rawPath) + " escapes run directory " + rootReal);
  }
  if (!existsSync(candidate)) {
    if (required) throw new Error("h2h " + label + " file does not exist inside run directory");
    return null;
  }
  const real = realpathSync(candidate);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new Error("h2h " + label + " path " + JSON.stringify(rawPath) + " resolves outside run directory " + rootReal);
  }
  if (!statSync(real).isFile()) {
    if (required) throw new Error("h2h " + label + " path is not a regular file: " + rawPath);
    return null;
  }
  return real;
}

function resolveH2hExposure(o: {
  role: ArmRole;
  h2hArm: H2hArm;
  host: "claude" | "codex";
  entry: Entry;
  strict: boolean;
  transcriptFiles: string[];
  fallback: Exposure | null;
  skillName: string;
}): { opened: boolean; procedure: boolean; markers: string[] } {
  if (o.role === "none") return { opened: false, procedure: false, markers: [] };
  const skill = {
    name: o.skillName,
    roots: [join(SESSION_HOME, ".claude", "skills", o.skillName), join(SESSION_HOME, ".codex", "skills", o.skillName)],
    home: SESSION_HOME,
    namespaces: ["gstack"],
  };
  if (o.transcriptFiles.length) {
    const e = o.strict
      ? readStrictExposure(o.h2hArm, o.entry, o.transcriptFiles, { skill, host: o.host })
      : exposure(o.h2hArm, o.entry, readEvents(o.transcriptFiles));
    return { opened: e.loaded, procedure: e.procedure, markers: e.markers };
  }
  if (o.strict) return { opened: false, procedure: false, markers: [] };
  if (!o.fallback) return { opened: false, procedure: false, markers: [] };
  return { opened: o.fallback.loaded, procedure: o.fallback.procedure, markers: o.fallback.markers };
}

function h2hTranscriptFiles(reqRootAbs: string, reqRootReal: string, runDir: string, outDir: string, session: H2hSession, explicit?: string | string[] | null): string[] {
  const found: string[] = [];
  if (typeof explicit === "string") {
    const p = resolveConfinedFile(explicit, reqRootAbs, reqRootReal, outDir, "transcript", true);
    if (p) found.push(p);
  } else if (Array.isArray(explicit)) {
    for (const item of explicit) {
      const p = resolveConfinedFile(item, reqRootAbs, reqRootReal, outDir, "transcript", true);
      if (p) found.push(p);
    }
  }
  for (const dir of [runDir, outDir]) {
    for (const name of ["sdk-messages.jsonl", "claude-session.jsonl"]) {
      const p = resolveConfinedFile(join(dir, name), reqRootAbs, reqRootReal, dir, "transcript", false);
      if (p) found.push(p);
    }
    if (typeof session.transcript === "string" && session.transcript.trim()) {
      const p = resolveConfinedFile(session.transcript, reqRootAbs, reqRootReal, dir, "session.transcript", false);
      if (p) found.push(p);
    }
  }
  return [...new Set(found)];
}

const ACTIVE_HOME_SKILL_MD = /^\.(?:claude|codex|agents)\/skills\/[^/]+\/SKILL\.md$/;

function hashDirectoryTree(rootDir: string): { files: string[]; sha256: string } {
  const h = createHash("sha256");
  const files: string[] = [];
  const walk = (dir: string, relBase: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, ent.name);
      const rel = relBase ? relBase + "/" + ent.name : ent.name;
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) {
        files.push(rel);
        h.update("F\0" + rel + "\0").update(readFileSync(full)).update("\0");
      } else if (st.isSymbolicLink()) {
        files.push(rel);
        h.update("L\0" + rel + "\0" + readlinkSync(full) + "\0");
      }
    }
  };
  walk(rootDir, "");
  return { files, sha256: h.digest("hex") };
}

function verifyActiveArmHome(homeDir: string, skillName: string): { ok: true; sha256: string } | { ok: false; error: string } {
  if (!existsSync(homeDir) || !statSync(homeDir).isDirectory()) {
    return { ok: false, error: "active arm home " + homeDir + " does not exist or is not a directory" };
  }
  const { files, sha256 } = hashDirectoryTree(homeDir);
  const hasSkill = files.some((f) => f === ".claude/skills/" + skillName + "/SKILL.md" || f === ".codex/skills/" + skillName + "/SKILL.md" || ACTIVE_HOME_SKILL_MD.test(f));
  if (!files.length || !hasSkill) {
    return { ok: false, error: "active arm home " + homeDir + " has no installed SKILL.md under .claude/skills/, .codex/skills/, or .agents/skills/ (refusing to run an empty or settings-only home under a pinned arm SHA)" };
  }
  return { ok: true, sha256 };
}

function validCostMicros(session: H2hSession, label: string): number {
  if (typeof session.cost_usd !== "number" || !Number.isFinite(session.cost_usd) || session.cost_usd < 0) {
    throw new Error("h2h session " + label + " reported invalid cost_usd " + String(session.cost_usd));
  }
  return Math.round(session.cost_usd * 1_000_000);
}

function validateH2hCellOutput(cell: { cellId: string; task: string; trial: number; model: LoopConfig["models"][number]; arm: { role: ArmRole } }, out: H2hCellOutput): void {
  const s = out.session;
  const cellLabel = opaqueCellLabel(cell);
  const expectedArm: H2hArm = cell.arm.role === "none" ? "none" : "gstack";
  if (!s || typeof s !== "object" || Array.isArray(s)) {
    throw new Error("h2h cell " + cellLabel + " missing valid session object");
  }
  if (s.unit !== cell.task) {
    throw new Error("h2h cell " + cellLabel + " session.unit " + opaqueTaskToken(String(s.unit ?? "")) + " does not match planned task " + opaqueTaskToken(cell.task));
  }
  if (s.arm !== expectedArm) {
    throw new Error("h2h cell " + cellLabel + " session.arm " + JSON.stringify(s.arm) + " does not match planned arm " + JSON.stringify(expectedArm));
  }
  if (s.model !== cell.model.id) {
    throw new Error("h2h cell " + cellLabel + " session.model " + JSON.stringify(s.model) + " does not match planned model " + JSON.stringify(cell.model.id));
  }
  if (typeof s.end !== "string" || !H2H_SESSION_ENDS.has(s.end)) {
    throw new Error("h2h cell " + cellLabel + " has invalid session.end " + JSON.stringify(s.end));
  }
  if (s.gap !== null && typeof s.gap !== "string") {
    throw new Error("h2h cell " + cellLabel + " has invalid session.gap " + JSON.stringify(s.gap));
  }
  validCostMicros(s, cellLabel);
  if (out.score !== null && out.score !== undefined) {
    const sc = out.score;
    if (typeof sc !== "object" || Array.isArray(sc)) {
      throw new Error("h2h cell " + cellLabel + " has invalid score object");
    }
    if (sc.unit !== cell.task) {
      throw new Error("h2h cell " + cellLabel + " score.unit " + opaqueTaskToken(String(sc.unit ?? "")) + " does not match planned task " + opaqueTaskToken(cell.task));
    }
    if (sc.arm !== expectedArm) {
      throw new Error("h2h cell " + cellLabel + " score.arm " + JSON.stringify(sc.arm) + " does not match planned arm " + JSON.stringify(expectedArm));
    }
    if (sc.outcome !== null && (typeof sc.outcome !== "string" || !H2H_OUTCOMES.has(sc.outcome))) {
      throw new Error("h2h cell " + cellLabel + " has invalid score.outcome " + JSON.stringify(sc.outcome));
    }
    if (sc.gap !== null && typeof sc.gap !== "string") {
      throw new Error("h2h cell " + cellLabel + " has invalid score.gap " + JSON.stringify(sc.gap));
    }
  }
}

interface H2hLedgerRow {
  kind?: string;
  id?: string;
  usd_micros?: number;
}

function readL1Rows(ledger: string): H2hLedgerRow[] {
  if (!existsSync(ledger)) return [];
  const rows: H2hLedgerRow[] = [];
  const lines = readFileSync(ledger, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      throw new Error("h2h ledger " + ledger + " line " + (i + 1) + " is not valid JSON: " + (e as Error).message);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("h2h ledger " + ledger + " line " + (i + 1) + " must be a JSON object");
    }
    rows.push(parsed as H2hLedgerRow);
  }
  return rows;
}

function isVmRowId(id: string, loopId: string): boolean {
  const prefix = loopId + "-";
  return id.startsWith(prefix) && /^vm(-\d+)?$/.test(id.slice(prefix.length));
}

function meteredSessionSummary(ledger: string, loopId: string): { count: number; totalMicros: number } {
  const reserves = new Map<string, number>();
  const settledIds = new Set<string>();
  const allIds = new Set<string>();
  let settledMicros = 0;
  for (const row of readL1Rows(ledger)) {
    if (typeof row.id !== "string" || isVmRowId(row.id, loopId)) continue;
    if (row.kind === "reserve" && typeof row.usd_micros === "number" && Number.isSafeInteger(row.usd_micros) && row.usd_micros >= 0) {
      reserves.set(row.id, row.usd_micros);
      allIds.add(row.id);
    } else if (row.kind === "settle" && typeof row.usd_micros === "number" && Number.isSafeInteger(row.usd_micros) && row.usd_micros >= 0) {
      settledMicros += row.usd_micros;
      settledIds.add(row.id);
      allIds.add(row.id);
    }
  }
  let openReserveMicros = 0;
  for (const [id, micros] of reserves) if (!settledIds.has(id)) openReserveMicros += micros;
  return { count: allIds.size, totalMicros: settledMicros + openReserveMicros };
}

function hasMeteredSessionRows(ledger: string, loopId: string): boolean {
  try {
    return meteredSessionSummary(ledger, loopId).count > 0;
  } catch {
    return false;
  }
}

function argvScriptPin(argv: readonly string[] | undefined, root: string): { script: string; sha256: string | null } | null {
  if (!argv || !argv.length) return null;
  const script = graderScript(argv);
  if (!script) return null;
  const full = resolve(root, script);
  return { script, sha256: existsSync(full) && statSync(full).isFile() ? fileSha(full) : null };
}

function settledLedgerIds(ledger: string): Set<string> {
  const ids = new Set<string>();
  for (const row of readL1Rows(ledger)) if (row.kind === "settle" && typeof row.id === "string") ids.add(row.id);
  return ids;
}

function reservedLedgerIds(ledger: string): Set<string> {
  const ids = new Set<string>();
  for (const row of readL1Rows(ledger)) if (row.kind === "reserve" && typeof row.id === "string") ids.add(row.id);
  return ids;
}

function appendH2hLedgerReserve(ledger: string, item: string, id: string, usdMicros: number): void {
  appendFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), item, kind: "reserve", id, usd_micros: usdMicros }) + "\n");
}

function appendH2hLedgerSettle(ledger: string, item: string, id: string, session: H2hSession): void {
  const usdMicros = validCostMicros(session, id);
  const tok = session.tokens ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  appendFileSync(ledger, JSON.stringify({
    ts: new Date().toISOString(),
    item,
    kind: "settle",
    id,
    usd_micros: usdMicros,
    usage: { input_tokens: tok.input ?? 0, output_tokens: tok.output ?? 0, cache_read_input_tokens: tok.cache_read ?? 0, cache_creation_input_tokens: tok.cache_write ?? 0 },
  }) + "\n");
}

async function runPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const errors: unknown[] = [];
  const worker = async () => {
    while (!errors.length) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (e) {
        errors.push(e);
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) }, worker));
  if (errors.length) {
    const cap = errors.find((e) => e instanceof RunnerCapStop);
    if (cap) throw cap;
    const unsettled = errors.find((e) => e instanceof UnsettledRun);
    if (unsettled) throw unsettled;
    throw errors[0];
  }
  return results;
}

export function h2hRunner(
  c: LoopConfig & { runner: H2hRunnerConfig },
  o: {
    root: string;
    exec?: Exec;
    env?: Record<string, string | undefined>;
    checkout?: Checkout;
    portTaken?: (host: string, port: string) => boolean | null;
    runCell?: H2hRunCell;
  },
): ArmRunner {
  const r = c.runner;
  const exec = o.exec ?? execLogged;
  const strict = r.strict_exposure !== false;
  const concurrency = r.concurrency ?? 1;
  const gstackRepo = r.gstack_repo ?? c.skill.repo;
  const ledgerOf = (dir: string) => join(dir, "h2h-ledger.jsonl");
  const codeHash = (files: readonly string[]) => sha(canonical(files.map((f) => [f, fileSha(resolve(o.root, f))])));
  const armHomeDir = (req: ArmRequest, arm: { role: ArmRole; sha: string | null }) => {
    if (arm.role === "none") return join(req.dir, "homes", "none");
    const base = r.arm_homes ? resolveArmHomesPath(r.arm_homes, o.root) : join(req.dir, "homes");
    return join(base, arm.role + "-" + (arm.sha ?? "none").slice(0, 12));
  };
  const armSpecRef = (sha40: string | null) => (sha40 === null ? null : gstackRepo + "@" + sha40);
  const cellCap = (allowanceUsd: number) => Math.min(r.per_session_cap_usd ?? allowanceUsd, allowanceUsd);
  const busy = r.execution === "ubicloud"
    ? () => {
        const port = (o.env ?? process.env).LEDGER_PORT || "9911";
        if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return "LEDGER_PORT " + JSON.stringify(port) + " is not a TCP port from 1 to 65535";
        const taken = (o.portTaken ?? portTaken)("127.0.0.1", port);
        if (taken === null) return "127.0.0.1:" + port + " could not be probed, so a stale ledger service there cannot be ruled out";
        return taken ? "127.0.0.1:" + port + " is already taken; stop that process or set LEDGER_PORT to a free port" : null;
      }
    : undefined;

  const resolveEntry = (unitSet: H2hUnitSet, task: string): Entry | null => {
    const raw = unitSet.manifestUnits?.get(task)?.entry;
    if (raw === "feature" || raw === "bug") return raw;
    return r.default_entry ?? null;
  };

  const unitSetPin = () => {
    const loaded = loadH2hUnitSet(r.units_dir, o.root);
    if (!loaded.ok) return { units_dir: r.units_dir, status: "missing" };
    const { set } = loaded;
    const units = c.dev_slice.tasks.map((id) => {
      const dir = resolveSafeUnitDir(set.baseDir, id);
      const unitJson = dir ? join(dir, "unit.json") : "";
      const issueMd = dir ? join(dir, "issue.md") : "";
      const sessionImg = dir ? join(dir, "session-image.json") : "";
      let imageRef: string | null = null;
      if (unitJson && existsSync(unitJson)) {
        try {
          imageRef = (JSON.parse(readFileSync(unitJson, "utf8")) as { image?: { ref?: string } }).image?.ref ?? null;
        } catch {}
      }
      return {
        id,
        entry: resolveEntry(set, id) ?? "unset",
        unit_json_sha256: unitJson ? fileSha(unitJson) : "invalid",
        issue_md_sha256: issueMd && existsSync(issueMd) ? fileSha(issueMd) : null,
        session_image_sha256: sessionImg && existsSync(sessionImg) ? fileSha(sessionImg) : null,
        image_ref: imageRef,
      };
    });
    return { manifest_sha256: set.manifestSha, units };
  };

  const armHomesPin = (): Record<string, string> | null => {
    if (!r.arm_homes) return null;
    const dir = resolveArmHomesPath(r.arm_homes, o.root);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
    const pins: Record<string, string> = {};
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || ent.name === "none" || ent.name.startsWith("candidate-")) continue;
      pins[ent.name] = hashDirectoryTree(join(dir, ent.name)).sha256;
    }
    return pins;
  };

  const plannedCells = (req: ArmRequest) => {
    const out: { index: number; key: string; cellId: string; model: LoopConfig["models"][number]; arm: { role: ArmRole; sha: string | null }; task: string; trial: number; outDir: string; runDir: string }[] = [];
    for (const model of req.models) {
      for (const arm of req.arms) {
        for (const task of req.tasks) {
          for (let trial = 1; trial <= req.trials; trial++) {
            const key = h2hCellKey(model.id, arm.role, task, trial);
            const cellId = h2hCellSlug(model.id, arm.role, task, trial);
            const outDir = join(req.dir, "sessions", cellId);
            out.push({ index: out.length, key, cellId, model, arm, task, trial, outDir, runDir: join(outDir, "run") });
          }
        }
      }
    }
    return out;
  };

  return {
    kind: "h2h",
    pins: (m) => {
      const up = unitSetPin();
      return {
        fixture_tree: up,
        verifier: { evals_sha: r.evals_sha, scorer_sha256: codeHash(H2H_SCORER_FILES) },
        image_digest: "units" in up && up.units ? up.units.map((u) => [u.id, u.image_ref, u.session_image_sha256]) : null,
        recipe: {
          evals_sha: r.evals_sha,
          gstack_repo: gstackRepo,
          install_argv: r.install_argv ?? null,
          install_script: argvScriptPin(r.install_argv, o.root),
          run_argv: r.run_argv,
          run_script: argvScriptPin(r.run_argv, o.root),
          arm_homes_sha256: armHomesPin(),
          install_sha256: codeHash(H2H_INSTALL_FILES),
          default_entry: r.default_entry ?? null,
        },
        host_version: m.host,
        adapter_sha256: { evals_sha: r.evals_sha, runner_sha256: codeHash(H2H_RUNNER_FILES) },
        isolation: r.execution === "ubicloud" ? "ubicloud-vm" : "docker",
        timeout_s: r.timeout_s,
        env_values: null,
        policy: { strict_exposure: strict, per_session_cap_usd: r.per_session_cap_usd ?? c.session_allowance_usd },
      };
    },
    preflight: () => {
      const checkout = checkoutProblem(o.root, r.evals_sha, o.checkout ?? gitCheckout);
      if (checkout) return checkout;
      if (c.grader.kind !== "native") return "grader " + c.grader.id + " is " + c.grader.kind + ', but the h2h runner uses native clean_fix binary scoring; set grader.kind to "native"';
      if (!Array.isArray(r.run_argv) || !r.run_argv.length || r.run_argv.some((a) => typeof a !== "string" || !a || a.includes("FILL:"))) {
        return "h2h runner requires runner.run_argv (a non-empty batch driver command with no FILL: placeholder)";
      }
      const homeErr = hostClaudeProblem(r.arm_homes, o.root);
      if (homeErr) return homeErr;
      if (r.arm_homes && !r.install_argv) {
        const homesRoot = resolveArmHomesPath(r.arm_homes, o.root);
        if (!existsSync(homesRoot) || !statSync(homesRoot).isDirectory()) {
          return "h2h preinstalled arm_homes directory does not exist: " + homesRoot;
        }
        const baseHome = join(homesRoot, "best-" + c.skill.base_sha.slice(0, 12));
        if (existsSync(baseHome)) {
          const v = verifyActiveArmHome(baseHome, c.skill.name);
          if (!v.ok) return "h2h preinstalled arm_homes verification failed: " + v.error;
        } else {
          const activeDirs = readdirSync(homesRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory() && d.name !== "none")
            .map((d) => join(homesRoot, d.name));
          if (!activeDirs.length) {
            return "h2h preinstalled arm_homes " + homesRoot + " has no active arm home directory (expected best-" + c.skill.base_sha.slice(0, 12) + " or another pinned arm home)";
          }
          for (const d of activeDirs) {
            const v = verifyActiveArmHome(d, c.skill.name);
            if (!v.ok) return "h2h preinstalled arm_homes verification failed: " + v.error;
          }
        }
      }
      const loaded = loadH2hUnitSet(r.units_dir, o.root);
      if (!loaded.ok) return loaded.error;
      const { set } = loaded;
      const heldDigests = new Set(c.heldout_slice.task_digests);
      const checkUnit = (id: string, sliceLabel: string, expectedDigest: string | null, checkHeldoutLeak: boolean): string | null => {
        const tok = opaqueTaskToken(id);
        const dir = resolveSafeUnitDir(set.baseDir, id);
        if (!dir) return sliceLabel + " names unsafe unit id " + tok + " (must not escape units_dir)";
        if (set.manifestUnits && !set.manifestUnits.has(id)) return sliceLabel + " names unit " + tok + " which is missing from unit manifest " + set.manifestPath;
        if (resolveEntry(set, id) === null) return sliceLabel + " unit " + tok + " has no bug/feature entry in units.json and runner.default_entry is not set; provide units.json with per-unit entries or set runner.default_entry explicitly";
        if (!existsSync(join(dir, "unit.json"))) return sliceLabel + " unit " + tok + " has no staged sm-unit.v1 directory under " + set.baseDir;
        let u: SmUnit;
        try {
          u = readUnit(dir);
        } catch (e) {
          const rawMsg = e instanceof Error ? e.message : String(e);
          return sliceLabel + " unit " + tok + " is invalid: " + rawMsg.replaceAll(dir, tok).replaceAll(id, tok);
        }
        if (u.id !== id) return sliceLabel + " unit " + tok + " has mismatched unit.json id " + opaqueTaskToken(u.id);
        const imgDigest = u.image.ref.split("@sha256:")[1] ?? "";
        const unitSha = sha(readFileSync(join(dir, "unit.json")));
        if (expectedDigest !== null && expectedDigest !== imgDigest && expectedDigest !== unitSha) {
          return sliceLabel + " unit " + tok + " does not match its frozen digest " + expectedDigest + " (staged image digest " + (imgDigest || "none") + ", unit.json sha256 " + unitSha + ")";
        }
        if (checkHeldoutLeak) {
          if ((imgDigest && heldDigests.has(imgDigest)) || heldDigests.has(unitSha)) return "dev_slice unit " + tok + " matches a digest in heldout_slice, so the held-out set would not stay held out";
        }
        return null;
      };
      for (let i = 0; i < c.dev_slice.tasks.length; i++) {
        const err = checkUnit(c.dev_slice.tasks[i]!, "dev_slice", c.dev_slice.task_digests[i] ?? null, true);
        if (err) return err;
      }
      if (r.heldout_units?.length) {
        const devSet = new Set(c.dev_slice.tasks);
        for (const id of r.heldout_units) {
          if (devSet.has(id)) return "heldout_units overlaps dev_slice on unit " + opaqueTaskToken(id);
          const err = checkUnit(id, "heldout_units", null, false);
          if (err) return err;
        }
      }
      return null;
    },
    ...(busy ? { busy } : {}),
    route: (dir) => ({ kind: "l1-ledger", ledger: ledgerOf(dir) }),
    ...(r.execution === "ubicloud" ? { overhead_micros: l1VmMicros({ vm_usd_per_hour: r.vm_usd_per_hour!, vm_reserve_hours: r.vm_reserve_hours! }, c.try_hours) } : {}),
    plan: (req) => {
      const installSteps = r.install_argv ? req.arms.filter((a) => a.role !== "none").map(() => [...r.install_argv!]) : [];
      return [...installSteps, [...r.run_argv]];
    },
    async run(req) {
      const homeErr = hostClaudeProblem(r.arm_homes, o.root);
      if (homeErr) throw new Error(homeErr);
      const loaded = loadH2hUnitSet(r.units_dir, o.root);
      if (!loaded.ok) throw new Error(loaded.error);
      const { set } = loaded;
      const units = new Map<string, { dir: string; unit: SmUnit; entry: Entry }>();
      for (const task of req.tasks) {
        const tok = opaqueTaskToken(task);
        const dir = resolveSafeUnitDir(set.baseDir, task);
        if (!dir) throw new Error("h2h runner refused unsafe task id " + tok);
        if (set.manifestUnits && !set.manifestUnits.has(task)) throw new Error("h2h runner refused unit " + tok + " missing from " + set.manifestPath);
        const entry = resolveEntry(set, task);
        if (entry === null) throw new Error("h2h runner refused unit " + tok + " with no bug/feature entry in units.json and no runner.default_entry");
        let unit: SmUnit;
        try {
          unit = readUnit(dir);
        } catch (e) {
          const rawMsg = e instanceof Error ? e.message : String(e);
          throw new Error("h2h runner refused invalid unit " + tok + ": " + rawMsg.replaceAll(dir, tok).replaceAll(task, tok));
        }
        units.set(task, { dir, unit, entry });
      }
      mkdirSync(req.dir, { recursive: true });
      const reqRootAbs = resolve(req.dir);
      const reqRootReal = realpathSync(reqRootAbs);
      const ledger = ledgerOf(req.dir);
      if (!existsSync(ledger)) writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), item: c.ledger.item, kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros, lease_id: req.lease.lease_id, note: "the try's lease on " + c.ledger.item + "; spend here settles that lease" }) + "\n");

      const armHomes = new Map<ArmRole, string>();
      for (const arm of req.arms) {
        const dir = armHomeDir(req, arm);
        if (arm.role === "none") {
          mkdirSync(dir, { recursive: true });
          if (readdirSync(dir).length > 0) throw new Error("h2h baseline none home " + dir + " is not empty; refusing to run baseline with leftover files");
        } else if (!r.arm_homes || r.install_argv) {
          mkdirSync(dir, { recursive: true });
        }
        armHomes.set(arm.role, dir);
      }

      const cap = cellCap(req.allowance_usd);
      const capMicros = Math.round(cap * 1_000_000);
      const baseEnv: Record<string, string | undefined> = {
        ...(o.env ?? process.env),
        LEDGER: ledger,
        ITEM: c.ledger.item,
        H2H_UNITS: set.baseDir,
        H2H_CONCURRENCY: String(concurrency),
        H2H_PER_SESSION_CAP_USD: String(cap),
        H2H_STRICT_EXPOSURE: strict ? "1" : "0",
        ...(r.execution === "ubicloud" ? { VM_USD_PER_HOUR: String(r.vm_usd_per_hour), VM_RESERVE_HOURS: String(r.vm_reserve_hours), VM_EXTEND_LEAD_SEC: String(L1_VM_LEAD_S) } : {}),
      };

      const homePins: Record<string, string> = {};
      if (r.install_argv) {
        for (const arm of req.arms) {
          if (arm.role === "none") continue;
          const home = armHomes.get(arm.role)!;
          const spec = join(req.dir, "install-" + arm.role + ".json");
          writeFileSync(spec, JSON.stringify({ role: arm.role, sha: arm.sha, ref: armSpecRef(arm.sha), gstack_repo: gstackRepo, home }, null, 2) + "\n");
          const code = await exec(r.install_argv, { cwd: o.root, env: { ...baseEnv, WORKBENCH_ARM_INSTALL: spec, H2H_ARM_HOME: home }, log: join(req.dir, "install-" + arm.role + ".log"), ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
          if (code !== 0) throw new Error("h2h arm install for " + arm.role + " exited " + code + "; see " + join(req.dir, "install-" + arm.role + ".log"));
          const v = verifyActiveArmHome(home, c.skill.name);
          if (!v.ok) throw new Error(v.error);
          homePins[arm.role] = v.sha256;
        }
      } else if (r.arm_homes) {
        for (const arm of req.arms) {
          if (arm.role === "none") continue;
          const v = verifyActiveArmHome(armHomes.get(arm.role)!, c.skill.name);
          if (!v.ok) throw new Error(v.error);
          homePins[arm.role] = v.sha256;
        }
      }
      const homePinsFile = Object.keys(homePins).length ? join(req.dir, "home-pins.json") : null;
      if (homePinsFile) writeFileSync(homePinsFile, JSON.stringify(homePins, null, 2) + "\n");

      const cells = plannedCells(req);
      const batchFile = join(req.dir, "results.jsonl");
      const requestPath = join(req.dir, "request.json");
      writeFileSync(requestPath, JSON.stringify({
        run: join(req.dir, "run"),
        results_path: batchFile,
        units_dir: set.baseDir,
        arms: req.arms.map((a) => ({ role: a.role, sha: a.sha, h2h_arm: a.role === "none" ? "none" : "gstack", ref: armSpecRef(a.sha), home: armHomes.get(a.role)!, ...(homePins[a.role] ? { home_sha256: homePins[a.role] } : {}) })),
        models: req.models,
        tasks: req.tasks,
        entries: Object.fromEntries(req.tasks.map((t) => [t, units.get(t)!.entry])),
        cells: cells.map((cell) => ({ model: cell.model.id, host: cell.model.host, arm: cell.arm.role, task: cell.task, trial: cell.trial, cell_id: cell.cellId, out_dir: cell.outDir })),
        trials: req.trials,
        concurrency,
        timeout_s: r.timeout_s,
        per_session_cap_usd: cap,
        allowance_usd: req.allowance_usd,
        strict_exposure: strict,
        execution: r.execution ?? "docker",
        ledger,
        lease_id: req.lease.lease_id,
        reserved_micros: req.lease.reserved_micros,
      }, null, 2) + "\n");

      const toArmSession = (cell: (typeof cells)[number], out: H2hCellOutput, defaultFiles: string[]): ArmSession => {
        const u = units.get(cell.task);
        if (!u) throw new Error("h2h runner received unexpected task " + opaqueTaskToken(cell.task));
        validateH2hCellOutput(cell, out);
        const h2hArm: H2hArm = cell.arm.role === "none" ? "none" : "gstack";
        const failure = h2hFailure(out.session, out.score);
        const outcome = out.score?.outcome ?? null;
        const value = failure === null && outcome !== null ? (outcome === "clean_fix" ? 1 : 0) : null;
        const transcriptFiles = h2hTranscriptFiles(reqRootAbs, reqRootReal, cell.runDir, cell.outDir, out.session, out.transcript);
        const exp = resolveH2hExposure({ role: cell.arm.role, h2hArm, host: cell.model.host, entry: u.entry, strict, transcriptFiles, fallback: out.session.exposure, skillName: c.skill.name });
        const gap = out.session.gap ?? out.score?.gap ?? undefined;
        const refused = out.session.reservation_refusals > 0 ? out.session.reservation_refusals : undefined;
        const treeBundle = typeof out.session.tree_bundle === "string" && out.session.tree_bundle.trim()
          ? (resolveConfinedFile(out.session.tree_bundle, reqRootAbs, reqRootReal, cell.runDir, "tree_bundle", false) ??
             resolveConfinedFile(out.session.tree_bundle, reqRootAbs, reqRootReal, cell.outDir, "tree_bundle", false))
          : null;
        const extraFiles = (out.files ?? []).map((p) => resolveConfinedFile(p, reqRootAbs, reqRootReal, cell.outDir, "artifact", true)!);
        const defaults = [...defaultFiles, ...(treeBundle ? [treeBundle] : []), ...(homePinsFile ? [homePinsFile] : []), ledger]
          .map((p) => resolveConfinedFile(p, reqRootAbs, reqRootReal, reqRootReal, "output", false))
          .filter((p): p is string => p !== null);
        const files = [...new Set([...defaults, ...extraFiles, ...transcriptFiles])];
        return {
          model: cell.model.id,
          arm: cell.arm.role,
          task: cell.task,
          trial: cell.trial,
          value,
          failure,
          opened: exp.opened,
          procedure: exp.procedure,
          transcript: transcriptFiles[0] ?? null,
          ...(refused !== undefined ? { refused } : {}),
          ...(gap ? { gap } : {}),
          cost_usd: out.session.cost_usd,
          ...(outcome ? { outcome_class: outcome } : {}),
          exposure_markers: exp.markers,
          files,
        };
      };

      if (o.runCell) {
        const reserved = reservedLedgerIds(ledger);
        const settled = settledLedgerIds(ledger);
        const reserveCell = (cellId: string) => {
          if (reserved.has(cellId)) return;
          reserved.add(cellId);
          appendH2hLedgerReserve(ledger, c.ledger.item, cellId, capMicros);
        };
        const settleCell = (cellId: string, session: H2hSession) => {
          if (settled.has(cellId) || settledLedgerIds(ledger).has(cellId)) return;
          appendH2hLedgerSettle(ledger, c.ledger.item, cellId, session);
          settled.add(cellId);
        };
        return await runPool(cells, concurrency, async (cell) => {
          if (req.deadline_ms !== undefined && Date.now() >= req.deadline_ms) throw new Error("h2h cell " + opaqueCellLabel(cell) + " skipped past try deadline");
          mkdirSync(cell.outDir, { recursive: true });
          const u = units.get(cell.task)!;
          const h2hArm: H2hArm = cell.arm.role === "none" ? "none" : "gstack";
          const home = armHomes.get(cell.arm.role)!;
          const sessionFile = join(cell.outDir, "session.json");
          const scoreFile = join(cell.outDir, "score.json");
          reserveCell(cell.cellId);
          let out: H2hCellOutput;
          try {
            out = await o.runCell!({
              index: cell.index,
              cell_id: cell.cellId,
              model: cell.model,
              arm: { role: cell.arm.role, sha: cell.arm.sha, h2h_arm: h2hArm, ref: armSpecRef(cell.arm.sha), home },
              task: cell.task,
              trial: cell.trial,
              entry: u.entry,
              unit_dir: u.dir,
              unit: u.unit,
              out_dir: cell.outDir,
              allowance_usd: cap,
              timeout_s: r.timeout_s,
              strict_exposure: strict,
              ledger,
              lease: req.lease,
              ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}),
            });
          } catch (e) {
            if (existsSync(sessionFile)) {
              try {
                const partial = JSON.parse(readFileSync(sessionFile, "utf8")) as H2hSession;
                settleCell(cell.cellId, partial);
              } catch {}
            }
            throw e;
          }
          validateH2hCellOutput(cell, out);
          if (!existsSync(sessionFile)) writeFileSync(sessionFile, JSON.stringify(out.session, null, 2) + "\n");
          if (out.score && !existsSync(scoreFile)) writeFileSync(scoreFile, JSON.stringify(out.score, null, 2) + "\n");
          settleCell(cell.cellId, out.session);
          if (out.session.end === "cap_stop") throw new RunnerCapStop("h2h cell " + opaqueCellLabel(cell) + " stopped at cap");
          return toArmSession(cell, out, [sessionFile, scoreFile]);
        });
      }

      if (!Array.isArray(r.run_argv) || !r.run_argv.length) {
        throw new Error("h2h runner requires runner.run_argv");
      }
      if (busy) {
        const taken = busy();
        if (taken) throw new Error("E_LEDGER_PORT_BUSY h2h run was not started: " + taken);
      }

      const log = join(req.dir, "h2h-run.log");
      let code: number;
      try {
        code = await exec(r.run_argv, { cwd: o.root, env: { ...baseEnv, WORKBENCH_REQUEST: requestPath }, log, ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
      } catch (e) {
        if (!hasMeteredSessionRows(ledger, c.loop_id)) {
          throw new UnsettledRun("h2h run threw before recording metered spend in " + ledger + ": " + (e as Error).message, false);
        }
        throw e;
      }

      if (r.execution === "ubicloud") {
        const vms = openVmBlocks(ledger, c.loop_id + "-");
        if (vms.length) throw new UnsettledRun("h2h run exited " + code + " with VM block(s) " + vms.join(", ") + " still open on " + ledger + "; see " + log, code === CAP_STOP_EXIT);
      }
      if (!hasMeteredSessionRows(ledger, c.loop_id)) {
        throw new UnsettledRun("h2h run exited " + code + " without recording any metered reserve/settle rows in " + ledger + "; run_argv must meter live API spend through LEDGER; see " + log, code === CAP_STOP_EXIT);
      }
      if (code === CAP_STOP_EXIT) throw new RunnerCapStop("h2h run stopped at cap (exit " + code + "); see " + log);
      if (code !== 0) throw new Error("h2h run exited " + code + "; see " + log);

      const plannedByKey = new Map(cells.map((cell) => [cell.key, cell]));
      type BatchRow = { model: string; arm: ArmRole; task: string; trial?: number; session: H2hSession; score?: H2hScore | null; transcript?: string | string[] | null; files?: string[] };
      const byKey = new Map<string, BatchRow>();

      if (existsSync(batchFile)) {
        const lines = readFileSync(batchFile, "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const raw = lines[i]!;
          if (!raw.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch (e) {
            throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " is not valid JSON: " + (e as Error).message);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " must be a JSON object");
          }
          const row = parsed as BatchRow;
          const trial = row.trial ?? 1;
          const k = h2hCellKey(String(row.model ?? ""), String(row.arm ?? ""), String(row.task ?? ""), trial);
          const cell = plannedByKey.get(k);
          if (!cell) {
            throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " names unplanned cell " + String(row.model) + " " + String(row.arm) + " " + opaqueTaskToken(String(row.task ?? "")) + " trial " + String(trial));
          }
          if (byKey.has(k)) {
            throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " duplicates cell " + opaqueCellLabel(cell));
          }
          byKey.set(k, row);
        }
        if (byKey.size !== cells.length) {
          const missing = cells.filter((c2) => !byKey.has(c2.key)).map((c2) => opaqueCellLabel(c2));
          throw new Error("h2h results file " + batchFile + " is missing " + missing.length + " planned cell(s): " + missing.slice(0, 3).join(", "));
        }
      } else {
        for (const cell of cells) {
          const sessionFile = existsSync(join(cell.runDir, "session.json")) ? join(cell.runDir, "session.json") : join(cell.outDir, "session.json");
          if (!existsSync(sessionFile)) throw new Error("h2h batch output missing session.json for cell " + opaqueCellLabel(cell));
          let session: H2hSession;
          try {
            session = JSON.parse(readFileSync(sessionFile, "utf8")) as H2hSession;
          } catch (e) {
            throw new Error("h2h session file for cell " + opaqueCellLabel(cell) + " is not valid JSON: " + (e as Error).message);
          }
          const scoreFile = join(cell.outDir, "score.json");
          let score: H2hScore | null = null;
          if (existsSync(scoreFile)) {
            try {
              score = JSON.parse(readFileSync(scoreFile, "utf8")) as H2hScore;
            } catch (e) {
              throw new Error("h2h score file for cell " + opaqueCellLabel(cell) + " is not valid JSON: " + (e as Error).message);
            }
          }
          byKey.set(cell.key, { model: cell.model.id, arm: cell.arm.role, task: cell.task, trial: cell.trial, session, score });
        }
      }

      let reportedMicros = 0;
      let paidCells = 0;
      for (const cell of cells) {
        const row = byKey.get(cell.key)!;
        validateH2hCellOutput(cell, { session: row.session, score: row.score ?? null, transcript: row.transcript, files: row.files });
        const cost = validCostMicros(row.session, opaqueCellLabel(cell));
        reportedMicros += cost;
        if (cost > 0) paidCells++;
      }
      const metered = meteredSessionSummary(ledger, c.loop_id);
      if (metered.count < paidCells || (reportedMicros > 0 && metered.totalMicros + cells.length < reportedMicros)) {
        throw new UnsettledRun("h2h batch reported " + paidCells + " paid cell(s) totaling " + reportedMicros + " micros, but " + ledger + " only metered " + metered.count + " non-VM entry/entries totaling " + metered.totalMicros + " micros; holding lease open so unmetered spend cannot settle low", false);
      }

      return cells.map((cell) => {
        const row = byKey.get(cell.key)!;
        const defaults = existsSync(batchFile)
          ? [batchFile]
          : [existsSync(join(cell.runDir, "session.json")) ? join(cell.runDir, "session.json") : join(cell.outDir, "session.json"), join(cell.outDir, "score.json")];
        return toArmSession(cell, { session: row.session, score: row.score ?? null, transcript: row.transcript, files: row.files }, defaults);
      });
    },
  };
}

/** The cache key of one arm's sessions on one model: the 14-part session key with the arm's tree, the slice and the trials. */
export function armKey(runner: ArmRunner, model: LoopConfig["models"][number], arm: { role: ArmRole; sha: string | null }, slice: string, trials: number): SessionKey {
  return sessionKey({ ...runner.pins(model), arm_tree: arm.sha ?? "none", task: slice, sidecar_entry: { trials }, model: model.id } as SessionKeyInput);
}

export interface CachedArm {
  key: SessionKey;
  role: ArmRole;
  model: string;
  /** The try that ran these sessions. */
  try: number;
  sessions: ArmSession[];
}

export function readCachedArm(dir: string, key: SessionKey): CachedArm | null {
  const path = join(dir, key.sha256 + ".json");
  if (!existsSync(path)) return null;
  const cached = JSON.parse(readFileSync(path, "utf8")) as CachedArm;
  return cached.key.sha256 === key.sha256 && SESSION_KEY_PARTS.every((p) => cached.key.parts[p] === key.parts[p]) ? cached : null;
}

export function writeCachedArm(dir: string, entry: CachedArm): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, entry.key.sha256 + ".json");
  writeFileSync(path + ".tmp", JSON.stringify(entry, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}

/** Runtimes whose next argv token is the script they run. */
export const GRADER_RUNTIMES: readonly string[] = ["bun", "node", "deno", "python", "python3", "bash", "sh", "ruby", "perl"];

/**
 * The argv token that is a command grader's script: argv[1] when argv[0]'s basename is one of GRADER_RUNTIMES, so
 * ["bun", "score.ts"] runs score.ts, otherwise argv[0], the executable itself, written as a path (["./score.sh"]): a bare
 * name would be looked up on PATH when it runs, not read from the checkout the pin hashed. A runtime flag or subcommand before the
 * script (["node", "--x", "score.js"], ["bun", "run", "score.ts"]) is not searched past: a flag names no script, and a
 * subcommand is read as the script, so its pin fails.
 */
export function graderScript(argv: readonly string[]): string | null {
  const direct = !GRADER_RUNTIMES.includes(basename(argv[0] ?? ""));
  const script = direct ? argv[0] : argv[1];
  return script && !script.startsWith("-") && !(direct && !script.includes("/")) ? script : null;
}

/** Why a command grader's pinned code is not what runs, or null: its script (graderScript), read from root, must hash to its sha256. */
export function graderPinProblem(g: GraderConfig, root: string): string | null {
  if (g.kind !== "command") return null;
  const script = graderScript(g.argv);
  if (script === null) return "grader " + g.id + "'s argv " + JSON.stringify(g.argv) + " names no script: write it as [<runtime>, <script>, ...] with the script right after one of " + GRADER_RUNTIMES.join(", ") + ", or as [<path to the script>, ...] such as [\"./score.sh\"]";
  const path = resolve(root, script);
  const pinned = existsSync(path) && statSync(path).isFile() && sha(readFileSync(path)) === g.sha256;
  return pinned ? null : "grader " + g.id + "'s script " + path + " does not hash to its pinned sha256 " + g.sha256 + ", so its scores would come from code the cached arms were not graded with";
}

/** The grader's key: its id, its code's sha256 and the evals commit, so a changed grader regrades and never reruns. */
export const graderKey = (g: GraderConfig, evalsSha: string): string => judgeKey({ model: g.id, rubric: g.kind === "command" ? g.sha256 : "native", code: evalsSha });

/** Scores sessions: the harness's own outcome, or a command grader's scores.jsonl keyed by model, arm, task and trial. */
/**
 * Scores sessions: the harness's own outcome, or a command grader's scores.jsonl keyed by model, arm, task and trial.
 * Either way a partial score is refused, never read as missing observations: a native grader must have an outcome for
 * every session that ended without a failure, and a command grader must write exactly one row per scoreable session
 * (value a number, or null for an explicit no outcome), with no duplicate row and no row for a session it was not given.
 */
export async function grade(g: GraderConfig, sessions: ArmSession[], dir: string, o: { root: string; exec?: Exec; env?: Record<string, string | undefined>; deadline_ms?: number }): Promise<ArmSession[]> {
  const keyOf = (s: { model: string; arm: string; task: string; trial: number }) => canonical([s.model, s.arm, s.task, s.trial]);
  const scoreable = (s: ArmSession) => s.failure === null || s.failure === "arm_failure";
  if (g.kind === "native") {
    const unscored = sessions.filter((s) => s.failure === null && s.value === null);
    if (unscored.length) throw new Error("native grader " + g.id + " has no outcome for " + unscored.length + " session(s) that ended without a failure, so it would score them as missing: " + unscored.slice(0, 3).map((s) => [s.model, s.arm, opaqueTaskToken(s.task), s.trial].join(" ")).join("; "));
    return sessions;
  }
  mkdirSync(dir, { recursive: true });
  const input = join(dir, "sessions.jsonl");
  const output = join(dir, "scores.jsonl");
  writeFileSync(input, sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const code = await (o.exec ?? execLogged)([...g.argv, input, output], { cwd: o.root, env: o.env ?? process.env, log: join(dir, "grader.log"), ...(o.deadline_ms !== undefined ? { deadline_ms: o.deadline_ms } : {}) });
  if (code !== 0 || !existsSync(output)) throw new Error("grader " + g.id + " exited " + code + (existsSync(output) ? "" : " and wrote no " + output));
  const given = new Set(sessions.map(keyOf));
  const scores = new Map<string, number | null>();
  const problems: string[] = [];
  for (const [i, l] of readFileSync(output, "utf8").split("\n").entries()) {
    if (!l.trim()) continue;
    let row: { model?: unknown; arm?: unknown; task?: unknown; trial?: unknown; value?: unknown };
    try {
      row = JSON.parse(l);
    } catch {
      problems.push("line " + (i + 1) + " is not JSON");
      continue;
    }
    if (typeof row?.model !== "string" || typeof row.arm !== "string" || typeof row.task !== "string" || !Number.isSafeInteger(row.trial) || !(row.value === null || (typeof row.value === "number" && Number.isFinite(row.value)))) {
      problems.push("line " + (i + 1) + " is not {model, arm, task, trial, value} with value a finite number or null");
      continue;
    }
    const k = keyOf(row as { model: string; arm: string; task: string; trial: number });
    const rowLabel = [row.model, row.arm, opaqueTaskToken(row.task), row.trial].join(" ");
    if (!given.has(k)) problems.push("line " + (i + 1) + " scores a session it was not given (" + rowLabel + ")");
    else if (scores.has(k)) problems.push("line " + (i + 1) + " scores " + rowLabel + " a second time");
    else scores.set(k, row.value as number | null);
  }
  const missing = sessions.filter((s) => scoreable(s) && !scores.has(keyOf(s)));
  if (missing.length) problems.push(missing.length + " scoreable session(s) have no row, such as " + missing.slice(0, 3).map((s) => [s.model, s.arm, opaqueTaskToken(s.task), s.trial].join(" ")).join("; "));
  if (problems.length) throw new Error("grader " + g.id + " wrote a partial or malformed " + output + ", which is refused rather than read as missing outcomes: " + problems.slice(0, 5).join("; "));
  return sessions.map((s) => ({ ...s, value: scoreable(s) ? scores.get(keyOf(s))! : null }));
}

/**
 * Whether a session used the skill: it opened it (by the adapter's signal or the open pattern) and its transcript shows the
 * procedure ran, or, for a harness with no transcript (L1), the harness's own open and procedure signals are both true.
 */
export function exposed(e: ExposureConfig, s: ArmSession): boolean {
  if (e.kind === "harness") return s.opened === true && s.procedure === true;
  const text = s.transcript && existsSync(s.transcript) ? readFileSync(s.transcript, "utf8") : "";
  const opened = e.kind === "opened" ? s.opened === true : new RegExp(e.open_pattern).test(text);
  return opened && new RegExp(e.procedure_pattern).test(text);
}

export const sessionsSha256 = (sessions: ArmSession[]) => sha(canonical(sessions));
