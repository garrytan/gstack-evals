// The R132 loop's operations behind gstack-evals compare (workbench plan v2, section 1): open, try, log, graduate and
// close. Every state change is one row in the loop's hash-chained attempt log, and a try writes its plan row before it
// spends and a result or incomplete row after, so a try that crashes or cap-stops still leaves its row (F14).
//
// A loop's first try is try 0, the current best against itself (A/A), which measures the noise floor; no other try runs
// until try 0 has a result. Tries 1 to 20 each test one candidate sha under a numeric stop rule. A 21st try needs an
// override row with the owner's words. Each try runs a real-model smoke (one unit per arm and model) on its own lease
// before the grid, and a failed smoke, or a smoke where the candidate shows no exposure, spends nothing else. The best
// and no-gstack arms come from the arm cache when their session key matches (F12), and an arm is cached only after its
// try's outputs are archived. Both happen before the comparison, so a grid with no scored best and candidate pair still
// keeps its outputs and its complete arms when the comparison stops the try. A keep needs every no-gstack cell scored on
// each model it covers; with any of them missing, a win is inconclusive. Under baseline_seeding "per-arm", try 0 (the uncached A/A baseline-seeding try) runs each
// grid arm (none, best, candidate) sequentially in its own step directory and settled lease <= per_try_cap_usd, while
// every non-A/A try enforces its full summed worst case <= per_try_cap_usd. Every lease is
// admitted and settled through src/runner/spend.ts, and a cap stop anywhere,
// the harness's own included, exits 10. Every command that writes the log holds the loop's lock (log.ts), and a try
// stops at its try_hours deadline. A result needs exactly one scored session per dev-slice cell.
// The smoke also refuses a session that left a coverage gap (malformed or incomplete output), which review-units records
// without stopping because the workbench always passes --allow-coverage-gaps.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { ReasonCode } from "../errors/codes.ts";
import { rigAdmission } from "../rig/admission.ts";
import {
  PreflightGateError,
  resolvePreflightTargets,
  runPreflightGate,
  shouldEnforcePreflightGate,
  type FetchLike,
  type InferredPreflightTargets,
  type PreflightGateProof,
  type SelftestRunner,
} from "../rig/preflight-gate.ts";
import { ledgerStatus } from "../runner/ledger/ledger.ts";
import type { LocalLedger } from "../runner/ledger/local.ts";
import { usd } from "../runner/ledger/money.ts";
import { LedgerError, type Quote } from "../runner/ledger/record.ts";
import { createSpend, type SpendLease } from "../runner/spend.ts";
import { canonical } from "../trial/cache.ts";
import { loadSuite, readsSealedRoot } from "../../lanes/review-noloss/suite.ts";
import { archiveRun } from "./archive.ts";
import { armKey, exposed, grade, graderKey, graderPinProblem, h2hRunner, l1Runner, opaqueTaskToken, smokeCellProblems, readCachedArm, reviewUnitsRunner, RunnerCapStop, suitePath, UnsettledRun, writeCachedArm, type ArmRunner, type ArmSession, type Exec } from "./arms.ts";
import {
  assertHoldoutUntouched,
  assertOvernightBudget,
  bindLockedCommandGrader,
  checkSingleKnobDiff,
  GraderLockError,
  HillclimbGuardError,
  loadOvernightBudget,
  mergeGraderLockConfig,
  parseHillclimbTemplate,
  releaseOvernightReservation,
  reserveOvernightStep,
  runGuardedHillclimbStep,
  saveOvernightBudget,
  settleOvernightStep,
  toSingleKnobOptions,
  verifyGraderLock,
  withBudgetLock,
  type BoundLockedGrader,
  type DiffSummary,
  type GraderLockConfig,
  type GraderLockExec,
  type GuardedHillclimbStepResult,
  type HillclimbDecision,
  type HillclimbMetrics,
  type HoldoutSplitLock,
  type HoldoutSplitResult,
  type OvernightBudgetState,
  type VerifiedGraderLock,
} from "./hillclimb.ts";
import { appendLog, lockLoop, LockError, LogError, readLog, type LogRow } from "./log.ts";
import { buildInterleavedSchedule, checkLoop, l1VmMicros, MAX_TRIES, MAX_TRY_USD, type ArmRole, type Frozen, type InterleavedSchedule, type LoopConfig } from "./loop.ts";
import { parsePlan } from "./plan.ts";
import { armMean, combine, compare, compareJoint, exposureRate, failureCounts, graduationSize, noiseOf, outcomeOf, pooledSdUpper, type Comparison, type Outcome } from "./stats.ts";

type Env = Record<string, string | undefined>;

export interface LoopDeps {
  /** The gstack-evals checkout the runners call. */
  root: string;
  record: string;
  ledger: string;
  local: () => LocalLedger | null;
  runner?: (c: LoopConfig) => ArmRunner;
  exec?: Exec;
  env?: Env;
  now?: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Optional injectable fetch for Check B provider preflight in keyless unit tests (never a bypass). */
  preflightFetch?: FetchLike;
  /** Optional injectable selftest runner for Check A in keyless unit tests (never a bypass). */
  preflightSelftest?: SelftestRunner;
}

const loopExecutionKind = (c: LoopConfig): "ubicloud" | "docker" =>
  c.runner.kind === "l1" || (c.runner.kind === "h2h" && c.runner.execution === "ubicloud") ? "ubicloud" : "docker";

export const loopPreflightTargets = (
  c: LoopConfig,
  root: string,
  opts?: { proxyConfigPath?: string; models?: LoopConfig["models"] },
): InferredPreflightTargets =>
  resolvePreflightTargets(opts?.models ?? c.models, {
    codexVoice: c.runner.kind === "review-units" && c.runner.voice === true,
    ...(c.runner.kind === "l1"
      ? { proxyConfigPath: opts?.proxyConfigPath ?? join(root, "quick/laneb/config/proxy.json") }
      : {}),
  });

export const loopPaths = (dir: string) => ({ config: join(dir, "loop.json"), log: join(dir, "attempts.jsonl"), archive: join(dir, "archive"), cache: join(dir, "cache"), tries: join(dir, "tries") });

class Stop extends Error {
  constructor(
    readonly code: ReasonCode,
    readonly exit: 2 | 10,
    message: string,
  ) {
    super(message);
  }
}

const fail = (deps: LoopDeps, code: string, message: string, exit: 2 | 10 = 2) => {
  deps.err(code + " " + message);
  return exit;
};

const hasHillclimbBlock = (config: LoopConfig): boolean =>
  Object.hasOwn(config, "hillclimb") && (config as unknown as Record<string, unknown>).hillclimb !== undefined;

function isSealedRunConfig(c: LoopConfig, root: string): boolean {
  const sealedRoot = c.runner.kind === "review-units" ? (c.runner.sealed_root ?? null) : null;
  if (sealedRoot) return true;
  const checkSuiteFile = (filePath: string): boolean => {
    if (!existsSync(filePath)) return false;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as { sealed?: unknown; stub?: unknown };
      if (raw?.sealed === true || raw?.stub === true) return true;
    } catch (err) {
      void err;
      return false;
    }
    try {
      const loaded = loadSuite(filePath, { sealedRoot });
      return loaded.suite.sealed || readsSealedRoot(loaded.suite);
    } catch (err) {
      void err;
      return false;
    }
  };
  if (c.runner.kind === "review-units" && checkSuiteFile(suitePath(c.runner.suite, root))) return true;
  if (c.grader.kind === "command") {
    for (let i = 0; i < c.grader.argv.length; i++) {
      const arg = c.grader.argv[i]!;
      if (arg === "--sealed-root" || arg.startsWith("--sealed-root=")) return true;
      if (arg === "--suite" && i + 1 < c.grader.argv.length) {
        if (checkSuiteFile(resolve(root, c.grader.argv[i + 1]!))) return true;
      } else if (arg.startsWith("--suite=")) {
        const val = arg.slice("--suite=".length);
        if (val && checkSuiteFile(resolve(root, val))) return true;
      }
    }
  }
  return false;
}

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

export { opaqueTaskToken } from "./arms.ts";

function scrubStopTasks(msg: string, c: LoopConfig): string {
  let scrubbed = msg;
  const rawTasks = [
    ...c.dev_slice.tasks,
    ...(c.runner.kind === "h2h" ? (c.runner.heldout_units ?? []) : []),
  ];
  const tasksByLen = [...new Set(rawTasks)].sort((x, y) => y.length - x.length);
  for (const task of tasksByLen) {
    if (!scrubbed.includes(task)) continue;
    const escaped = task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbed = scrubbed.replace(
      new RegExp(`(^|[\\s"'(\\[{,;:=\\\\/]|__)${escaped}(?=$|[\\s"')\\]}.,;:\\\\/]|__)`, "g"),
      (_, prefix: string) => prefix + opaqueTaskToken(task),
    );
  }
  return scrubbed;
}

function gridRoundWidth(c: LoopConfig, armCount: number, modelCount: number, sessions: number): number {
  if (c.runner.kind === "review-units") return Math.min(sessions, armCount);
  if (c.runner.kind === "h2h") return Math.min(sessions, Math.max(1, c.runner.concurrency ?? 1));
  return Math.min(sessions, modelCount);
}

function effectiveSessionCapMicros(c: LoopConfig): number {
  const capUsd =
    c.runner.kind === "h2h" && c.runner.per_session_cap_usd !== undefined
      ? Math.min(c.session_allowance_usd, c.runner.per_session_cap_usd)
      : c.session_allowance_usd;
  return Math.round(capUsd * 1_000_000);
}

function stepOverheadMicros(c: LoopConfig): number {
  if (c.runner.kind === "l1") return l1VmMicros(c.runner, c.try_hours);
  if (c.runner.kind === "h2h" && c.runner.execution === "ubicloud") {
    return l1VmMicros({ vm_usd_per_hour: c.runner.vm_usd_per_hour!, vm_reserve_hours: c.runner.vm_reserve_hours! }, c.try_hours);
  }
  return 0;
}

/**
 * Peak sequential budget required for a per-arm baseline seeding try 0 to finish at configured smoke_session_usd
 * without hitting a predictable mid-run runFloor CAP_STOP on a later arm step.
 */
export function perArmSeedingAdmissionFloorMicros(c: LoopConfig): number {
  const allow = effectiveSessionCapMicros(c);
  const expected = Math.round(c.smoke_session_usd * 1_000_000);
  const tryCap = Math.round(c.per_try_cap_usd * 1_000_000);
  const maxModelCap = Math.round(MAX_TRY_USD * 1_000_000);
  const overhead = stepOverheadMicros(c);
  const rawHosts = [...new Set(c.models.map((m) => m.host))].map((host) => ({
    host,
    models: c.models.filter((m) => m.host === host),
  }));
  const bucketModelCounts = rawHosts.flatMap((g) => {
    const share = Math.floor((tryCap * g.models.length) / c.models.length);
    return g.models.length > 1 && share > maxModelCap ? g.models.map(() => 1) : [g.models.length];
  });
  const smokeArms = c.arms.filter((a) => a !== "none").length;
  const tasksPerArm = c.dev_slice.tasks.length * c.trials_per_task;
  const bucketCapOf = (mCount: number) =>
    bucketModelCounts.length === 1 ? tryCap : Math.floor((tryCap * mCount) / c.models.length);

  let priorExpected = 0;
  let peak = 0;
  for (const mCount of bucketModelCounts) {
    if (smokeArms === 0) continue;
    const sessions = mCount * smokeArms;
    const worst = sessions * allow + overhead;
    peak = Math.max(peak, priorExpected + Math.min(worst, bucketCapOf(mCount)));
    priorExpected += sessions * expected + overhead;
  }
  for (let armIdx = 0; armIdx < c.arms.length; armIdx++) {
    for (const mCount of bucketModelCounts) {
      const sessions = mCount * tasksPerArm;
      const rawWorst = sessions * allow + overhead;
      const stepExpected = sessions * expected + overhead;
      const roundWidth = gridRoundWidth(c, 1, mCount, sessions);
      const stepFloor = Math.max(0, sessions - roundWidth) * expected + roundWidth * allow + overhead;
      const runFloor = Math.min(rawWorst, stepFloor, bucketCapOf(mCount));
      peak = Math.max(peak, priorExpected + runFloor);
      priorExpected += stepExpected;
    }
  }
  return Math.max(peak, priorExpected);
}

/** Runs one command under the loop's lock, released when it returns or throws; a lock another command holds is E_LOOP_LOCKED and nothing runs. */
function locked<T extends number | Promise<number>>(dir: string, deps: LoopDeps, run: () => T): T | number {
  if (!existsSync(dir)) return run();
  let release: () => void;
  try {
    release = lockLoop(dir);
  } catch (e) {
    if (e instanceof LockError) return fail(deps, e.code, e.message);
    throw e;
  }
  let out: T;
  try {
    out = run();
  } catch (e) {
    release();
    throw e;
  }
  if (out instanceof Promise) return out.finally(release) as T;
  release();
  return out;
}

/** Checks loop.json, refuses it on any problem, and records the loop with what it freezes. */
export function openLoop(configPath: string, root: string, deps: LoopDeps): number {
  let config: LoopConfig;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8")) as LoopConfig;
  } catch (e) {
    return fail(deps, "E_LOOP_CONFIG", configPath + " is not a readable JSON loop config: " + (e as Error).message);
  }
  const { problems, frozen } = checkLoop(config);
  if (!frozen) {
    for (const p of problems) deps.err(p.code + " " + p.message);
    return 2;
  }
  if (hasHillclimbBlock(config)) {
    try {
      const policy = parseHillclimbTemplate(config);
      if (policy.grader_lock && config.grader.kind !== "command") {
        return fail(
          deps,
          "E_GRADER_LOCK",
          "hillclimb.grader_lock requires a command grader whose script is covered by the lock manifest; loop configures native grader " +
            config.grader.id,
        );
      }
      const capMicros = Math.round(policy.overnight_cap_usd * 1_000_000);
      if (frozen.try_worst_micros > capMicros) {
        return fail(deps, "E_HILLCLIMB_GUARD", "try worst case " + usd(frozen.try_worst_micros) + " exceeds hillclimb overnight cap $" + policy.overnight_cap_usd.toFixed(2));
      }
      if (frozen.baseline_seeding === "per-arm") {
        const seedingAdmissionFloor = Math.max(
          frozen.seeding_expected_micros ?? 0,
          perArmSeedingAdmissionFloorMicros(config),
        );
        if (seedingAdmissionFloor > capMicros) {
          return fail(
            deps,
            "E_HILLCLIMB_GUARD",
            "baseline seeding admission floor " +
              usd(seedingAdmissionFloor) +
              " (expected " +
              usd(frozen.seeding_expected_micros!) +
              " plus final-step headroom) exceeds hillclimb overnight cap $" +
              policy.overnight_cap_usd.toFixed(2),
          );
        }
      } else if ((frozen.seeding_worst_micros ?? 0) > capMicros) {
        return fail(deps, "E_HILLCLIMB_GUARD", "baseline seeding worst case " + usd(frozen.seeding_worst_micros!) + " exceeds hillclimb overnight cap $" + policy.overnight_cap_usd.toFixed(2));
      }
    } catch (e) {
      if (e instanceof HillclimbGuardError || e instanceof GraderLockError) return fail(deps, e.code, e.reason);
      throw e;
    }
  }
  const status = ledgerStatus(deps.record, config.ledger.item)[0];
  if (!status?.cap_micros) return fail(deps, "E_LEDGER_MISSING", "line item " + config.ledger.item + " has no approved cap in " + deps.record + "; the loop's cap is recorded with the owner's words before it opens");
  if (status.run_id !== null && status.run_id !== config.loop_id) return fail(deps, "E_ITEM_BOUND", "line item " + config.ledger.item + " is bound to run " + status.run_id + ", not loop " + config.loop_id);
  const seedingFloor =
    frozen.baseline_seeding === "per-arm"
      ? Math.max(frozen.seeding_expected_micros ?? 0, perArmSeedingAdmissionFloorMicros(config))
      : (frozen.seeding_expected_micros ?? 0);
  const openNeed = Math.max(frozen.try_worst_micros, seedingFloor);
  if (status.left_micros < openNeed) {
    const needDesc =
      frozen.baseline_seeding === "per-arm" && openNeed === seedingFloor
        ? "try 0's baseline-seeding admission floor " +
          usd(openNeed) +
          " (expected " +
          usd(frozen.seeding_expected_micros!) +
          ", seeding lease sum " +
          usd(frozen.seeding_worst_micros!) +
          ", steady-state worst case " +
          usd(frozen.try_worst_micros) +
          ")"
        : "one try's " + usd(frozen.try_worst_micros) + " worst case";
    return fail(deps, "CAP_STOP", "line item " + config.ledger.item + " has " + usd(status.left_micros) + " left, less than " + needDesc, 10);
  }
  const dir = join(root, config.skill.name, config.loop_id);
  const paths = loopPaths(dir);
  mkdirSync(dir, { recursive: true });
  return locked(dir, deps, () => {
    if (existsSync(paths.log)) return fail(deps, "E_USAGE", "loop " + dir + " is already open; read it with gstack-evals compare log " + dir);
    writeFileSync(paths.config, JSON.stringify(config, null, 2) + "\n");
    appendLog(paths.log, paths.archive, "open", { loop_id: config.loop_id, skill: config.skill, models: config.models.map((m) => m.id), arms: config.arms, item: config.ledger.item, approval: config.approval, frozen }, deps.now?.());
    deps.out("opened loop " + config.loop_id + " at " + dir);
    deps.out("frozen: decision effect " + frozen.min_effect + ", per-try MDD " + frozen.mdd.toFixed(3) + " at SD " + frozen.sd_conservative + ", keep " + frozen.keep + ", try worst case " + usd(frozen.try_worst_micros) + " (smoke " + usd(frozen.smoke_micros) + (frozen.baseline_seeding === "per-arm" ? "; baseline seeding per-arm, seeding lease sum " + usd(frozen.seeding_worst_micros!) + ", expected " + usd(frozen.seeding_expected_micros!) : "") + (frozen.execution_order === "interleaved" ? "; execution order interleaved" : "") + ")");
    deps.out("next: try 0, the current best (" + config.skill.base_sha + ") against itself");
    return 0;
  });
}

interface LoopState {
  config: LoopConfig;
  frozen: Frozen;
  rows: LogRow[];
  closed: LogRow | null;
  /** try 0's result: per model (and joint) noise floors. */
  noise: Record<string, number> | null;
  best: string;
  /** The next try's number and whether it is the A/A. */
  next: { n: number; aa: boolean };
  keeps: number;
  looks: number;
  revertedTries: Set<number>;
  pendingHillclimbTries: Set<number>;
  acceptedHillclimbTries: Set<number>;
}

function loadLoop(dir: string): LoopState {
  const paths = loopPaths(dir);
  if (!existsSync(paths.log)) throw new Stop("E_USAGE", 2, "no loop at " + dir + "; open one with gstack-evals compare open <loop.json>");
  const rows = readLog(paths.log, paths.archive);
  const open = rows[0];
  if (open?.kind !== "open") throw new Stop("E_LOG_CHAIN", 2, paths.log + " does not start with its open row");
  const config = JSON.parse(readFileSync(paths.config, "utf8")) as LoopConfig;
  const frozen = open.frozen as Frozen;
  if (checkLoop(config).frozen?.config_sha256 !== frozen.config_sha256) throw new Stop("E_LOOP_CONFIG", 2, paths.config + " changed after the loop opened; a loop's config is frozen at open");
  const hillclimbLoop = hasHillclimbBlock(config);
  const results = rows.filter((r) => r.kind === "result");
  const aa = results.find((r) => r.aa === true) ?? null;
  const plans = rows.filter((r) => r.kind === "plan");
  const revertedTries = new Set<number>();
  const pendingHillclimbTries = new Set<number>();
  const acceptedHillclimbTries = new Set<number>();
  let best: string | undefined;
  for (const r of rows) {
    if (r.kind === "result" && r.outcome === "keep" && typeof r.skill_sha === "string") {
      if (r.hillclimb_pending === true || (hillclimbLoop && r.aa !== true)) {
        if (typeof r.try === "number") pendingHillclimbTries.add(r.try);
      } else {
        best = r.skill_sha;
      }
    } else if (r.kind === "correction" && r.hillclimb_action === "keep") {
      if (typeof r.try === "number") {
        pendingHillclimbTries.delete(r.try);
        revertedTries.delete(r.try);
        acceptedHillclimbTries.add(r.try);
      }
      if (typeof r.best_after === "string") best = r.best_after;
    } else if (r.kind === "correction" && r.hillclimb_action === "revert") {
      if (typeof r.try === "number") {
        pendingHillclimbTries.delete(r.try);
        acceptedHillclimbTries.delete(r.try);
        revertedTries.add(r.try);
      }
      if (typeof r.best_after === "string") best = r.best_after;
    } else if (r.kind === "correction" && r.hillclimb_action === "error") {
      if (typeof r.try === "number") {
        pendingHillclimbTries.delete(r.try);
        acceptedHillclimbTries.delete(r.try);
      }
      if (typeof r.best_after === "string") best = r.best_after;
    }
  }
  const candidateTries = plans.filter((r) => r.aa !== true).length;
  return {
    config,
    frozen,
    rows,
    closed: rows.find((r) => r.kind === "close") ?? null,
    noise: aa ? (aa.noise as Record<string, number>) : null,
    best: best ?? config.skill.base_sha,
    next: aa ? { n: candidateTries + 1, aa: false } : { n: 0, aa: true },
    keeps: results.filter((r) => {
      if (r.outcome !== "keep") return false;
      const t = r.try as number;
      if (revertedTries.has(t) || pendingHillclimbTries.has(t)) return false;
      if (hillclimbLoop && r.aa !== true) return acceptedHillclimbTries.has(t);
      return true;
    }).length,
    looks: rows.filter((r) => (r.kind === "result" || r.kind === "incomplete") && r.grid_ran === true).length,
    revertedTries,
    pendingHillclimbTries,
    acceptedHillclimbTries,
  };
}

/** The loop's state, or the exit code after printing why it cannot be read. */
function load(dir: string, deps: LoopDeps): LoopState | number {
  try {
    return loadLoop(dir);
  } catch (e) {
    if (e instanceof Stop) return fail(deps, e.code, e.message, e.exit);
    if (e instanceof LogError) return fail(deps, e.code, e.message);
    throw e;
  }
}

export interface TryArgs {
  skill_sha: string;
  plan: string;
  next_action?: string;
  override?: Quote;
  dry_run?: boolean;
}

function tryPreconditionError(s: LoopState, a: TryArgs): { code: ReasonCode; message: string } | null {
  const c = s.config;
  if (s.closed) return { code: "E_LOOP_CLOSED", message: "loop " + c.loop_id + " was closed: " + String(s.closed.reason) };
  if (!/^[0-9a-f]{40}$/.test(a.skill_sha)) return { code: "E_USAGE", message: "--skill takes the candidate's full 40-character sha" };
  if (s.next.aa && a.skill_sha !== s.best) return { code: "E_TRY_ZERO", message: "try 0 is the A/A run of the current best, " + s.best + ", against itself; it has no result yet, so no other try runs" };
  if (!s.next.aa && a.skill_sha === s.best) return { code: "E_TRY_PLAN", message: "the candidate is the current best, " + s.best + "; try 0 already measured it against itself" };
  const parsed = parsePlan(a.plan);
  if (!parsed.ok) return { code: "E_TRY_PLAN", message: parsed.message };
  const plan = parsed.plan;
  if (s.noise && plan.rule.kind === "delta_above") {
    const below = Object.entries(s.noise).filter(([, n]) => plan.rule.kind === "delta_above" && plan.rule.threshold < n);
    if (below.length) return { code: "E_TRY_PLAN", message: "the keep threshold " + plan.rule.threshold + " is below try 0's measured noise (" + below.map(([m, n]) => m + " " + n.toFixed(3)).join(", ") + "); use a threshold at least that high, or \"delta > noise\"" };
  }
  const overrides = s.rows.filter((r) => r.kind === "override" && r.try === s.next.n);
  const capRow = s.rows.map((r) => r.kind === "incomplete" && r.code === "CAP_STOP").lastIndexOf(true);
  if (capRow >= 0 && !a.override && !s.rows.slice(capRow + 1).some((r) => r.kind === "override")) return { code: "E_LOOP_CAPPED", message: "loop " + c.loop_id + "'s try " + String(s.rows[capRow]!.try) + " stopped at a cap (row " + s.rows[capRow]!.seq + "), and a cap stop is never retried to change a verdict. Another try needs an override with the owner's words (--override, --by, --source), or a new loop on a new item" };
  if (s.next.n > MAX_TRIES && !overrides.length && !a.override) return { code: "E_TRY_LIMIT", message: "loop " + c.loop_id + " has had " + MAX_TRIES + " tries; R132 hands the evidence to the Captain and Garry. A " + (s.next.n === MAX_TRIES + 1 ? "21st" : s.next.n + "th") + " try needs an override with the owner's words (--override, --by, --source)" };
  return null;
}

/**
 * One quick look, under the loop's lock from reading its state to its last row. Returns 0 with a result row, 10 on a cap
 * stop, 2 on any other refusal or an incomplete try.
 */
export async function runTry(dir: string, a: TryArgs, deps: LoopDeps): Promise<number> {
  return locked(dir, deps, () => runTryLocked(dir, a, deps, false));
}

function resolveRunner(c: LoopConfig, deps: LoopDeps): ArmRunner {
  const runnerOpts = { root: deps.root, ...(deps.exec ? { exec: deps.exec } : {}), ...(deps.env ? { env: deps.env } : {}) };
  return deps.runner
    ? deps.runner(c)
    : c.runner.kind === "review-units"
      ? reviewUnitsRunner(c as LoopConfig & { runner: typeof c.runner & { kind: "review-units" } }, runnerOpts)
      : c.runner.kind === "l1"
        ? l1Runner(c as LoopConfig & { runner: typeof c.runner & { kind: "l1" } }, {
            ...runnerOpts,
            ...(deps.preflightFetch ? { preflightFetch: deps.preflightFetch } : {}),
            ...(deps.preflightSelftest ? { preflightSelftest: deps.preflightSelftest } : {}),
          })
        : h2hRunner(c as LoopConfig & { runner: typeof c.runner & { kind: "h2h" } }, runnerOpts);
}

/**
 * Promotes a completed candidate arm's sessions into the best arm cache for a newly accepted hill-climb SHA.
 * Rewrites arm: "candidate" -> "best" on cached ArmSessions and materializes an isolated promoted copy of any
 * referenced cells.ndjson journal (filtering to this model's candidate entries rewritten as best) so
 * review-units graders match e.cell.arm === "best" without mutating the original archived try directory.
 */
function promoteCandidateArmToBest(
  cacheDir: string,
  bestKey: ReturnType<typeof armKey>,
  modelId: string,
  tryN: number,
  sessions: ArmSession[],
): void {
  const journalMap = new Map<string, string>();
  let journalIdx = 0;
  for (const sess of sessions) {
    for (const f of sess.files) {
      if (basename(f) !== "cells.ndjson" || journalMap.has(f) || !existsSync(f)) continue;
      const lines = readFileSync(f, "utf8").split("\n").filter((l) => l.trim().length > 0);
      const promotedLines: string[] = [];
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const cell = parsed?.cell as Record<string, unknown> | undefined;
        if (cell && cell.model === modelId && cell.arm === "candidate") {
          promotedLines.push(JSON.stringify({ ...parsed, cell: { ...cell, arm: "best" } }));
        }
      }
      const journalDir = join(cacheDir, bestKey.sha256 + "-journals", String(journalIdx++));
      mkdirSync(journalDir, { recursive: true });
      const target = join(journalDir, "cells.ndjson");
      const tmp = target + ".tmp-" + process.pid;
      writeFileSync(tmp, promotedLines.length ? promotedLines.join("\n") + "\n" : "");
      renameSync(tmp, target);
      journalMap.set(f, target);
    }
  }
  const promotedSessions: ArmSession[] = sessions.map((sess) => ({
    ...sess,
    arm: "best",
    files: sess.files.map((f) => journalMap.get(f) ?? f),
  }));
  writeCachedArm(cacheDir, { key: bestKey, role: "best", model: modelId, try: tryN, sessions: promotedSessions });
}

interface HillclimbTryCapture {
  promoteCandidateToBest?: () => void;
}

function canPromoteCandidateToBest(
  c: LoopConfig,
  model: LoopConfig["models"][number],
  root: string,
): boolean {
  if (c.runner.kind !== "review-units") return false;
  if (model.host === "claude") return true;
  if (model.host !== "codex" || !c.runner.codex_arms) return false;
  try {
    const parsed = JSON.parse(readFileSync(resolve(root, c.runner.codex_arms), "utf8")) as {
      arms?: Record<string, unknown>;
    };
    const candSpec = parsed?.arms?.candidate;
    const bestSpec = parsed?.arms?.best;
    if (
      !candSpec ||
      typeof candSpec !== "object" ||
      Array.isArray(candSpec) ||
      !bestSpec ||
      typeof bestSpec !== "object" ||
      Array.isArray(bestSpec)
    ) {
      return false;
    }
    return canonical(candSpec) === canonical(bestSpec);
  } catch {
    return false;
  }
}

export interface LoggedComparison extends Comparison {
  dropped_count: number;
}

const HEX_DIGEST = /^[0-9a-f]{12,}$/i;

/**
 * Replaces raw dropped task IDs and sealed paths with opaque digest tokens before persisting
 * comparison rows into attempts.jsonl, preserving dropped_count and joint model attribution.
 */
export function sanitizeComparisonForLog(
  comparison: Comparison,
  opts: {
    joint: boolean;
    devSliceDigest: string;
    taskDigests?: ReadonlyMap<string, string>;
    modelIds?: readonly string[];
  },
): LoggedComparison {
  const tokenOf = (rawTask: string): string => {
    const known = opts.taskDigests?.get(rawTask);
    if (typeof known === "string" && HEX_DIGEST.test(known)) {
      return "task:" + known.toLowerCase().slice(0, 12);
    }
    return opaqueTaskToken(rawTask);
  };
  const knownModels = [...(opts.modelIds ?? [])].sort((a, b) => b.length - a.length);
  const dropped = comparison.dropped.map((entry) => {
    if (opts.joint) {
      const model = knownModels.find((m) => entry.startsWith(m + " "));
      if (model !== undefined) return model + " " + tokenOf(entry.slice(model.length + 1));
    }
    return tokenOf(entry);
  });
  return {
    ...comparison,
    dropped,
    dropped_count: dropped.length,
  };
}

function resolveTry0PerArmBudget(
  budget: OvernightBudgetState,
  seedingWorstMicros: number,
  seedingFloorMicros: number,
  reserveUsd: number,
): { worstCaseMicros: number; runCapMicros: number } {
  if (!Number.isFinite(reserveUsd) || reserveUsd < 0) {
    return { worstCaseMicros: seedingWorstMicros, runCapMicros: seedingWorstMicros };
  }
  const capMicros = Math.round(budget.capUsd * 1_000_000);
  const usedMicros = Math.round(budget.spentUsd * 1_000_000) + Math.round(budget.activeReservedUsd * 1_000_000);
  const reserveMicros = Math.round(reserveUsd * 1_000_000);
  const availableMicros = capMicros - usedMicros - reserveMicros;
  if (seedingWorstMicros <= availableMicros) {
    return { worstCaseMicros: seedingWorstMicros, runCapMicros: seedingWorstMicros };
  }
  if (availableMicros >= seedingFloorMicros) {
    return { worstCaseMicros: availableMicros, runCapMicros: availableMicros };
  }
  return { worstCaseMicros: seedingWorstMicros, runCapMicros: seedingWorstMicros };
}

async function runTryLocked(
  dir: string,
  a: TryArgs,
  deps: LoopDeps,
  hillclimbGuarded: boolean,
  hillclimbCapture?: HillclimbTryCapture,
  lockedGrader?: BoundLockedGrader,
  preflightProof?: PreflightGateProof | null,
  runCapMicros?: number,
): Promise<number> {
  const s = load(dir, deps);
  if (typeof s === "number") return s;
  const { config: c, frozen } = s;
  const paths = loopPaths(dir);
  const now = () => (deps.now ? deps.now() : new Date());
  if (hasHillclimbBlock(c)) {
    try {
      parseHillclimbTemplate(c);
    } catch (e) {
      if (e instanceof HillclimbGuardError || e instanceof GraderLockError) return fail(deps, e.code, e.reason);
      throw e;
    }
    if (!a.dry_run && !hillclimbGuarded) {
      return fail(
        deps,
        "E_HILLCLIMB_GUARD",
        "loop " +
          c.loop_id +
          " carries a hillclimb policy; run tries through runHillclimbTry so overnight cap, holdout lock, single-knob diff, and multi-metric auto-revert are enforced",
      );
    }
  }
  const preErr = tryPreconditionError(s, a);
  if (preErr) return fail(deps, preErr.code, preErr.message);
  const parsed = parsePlan(a.plan);
  if (!parsed.ok) return fail(deps, "E_TRY_PLAN", parsed.message);
  const plan = parsed.plan;

  const runner = resolveRunner(c, deps);
  const effectiveGrader = lockedGrader?.grader ?? c.grader;
  const pinProblem = runner.preflight?.() || graderPinProblem(effectiveGrader, deps.root);
  if (pinProblem) return fail(deps, "E_TRY_PIN", scrubStopTasks(pinProblem, c));
  const portProblem = runner.busy?.();
  if (portProblem) return fail(deps, "E_LEDGER_PORT_BUSY", portProblem);

  const allowance = Math.round(c.session_allowance_usd * 1_000_000);
  const cellCap = effectiveSessionCapMicros(c);
  const roles = c.arms as ArmRole[];
  const shaOf = (role: ArmRole) => (role === "candidate" ? a.skill_sha : role === "best" ? s.best : null);
  const keyOf = (role: ArmRole, model: LoopConfig["models"][number]) => armKey(runner, model, { role, sha: shaOf(role) }, frozen.dev_slice_digest, c.trials_per_task);
  const interleaved = c.execution_order === "interleaved";
  if (interleaved && c.baseline_seeding === "per-arm") {
    return fail(
      deps,
      "E_LOOP_CONFIG",
      "baseline_seeding \"per-arm\" cannot be combined with execution_order \"interleaved\"",
    );
  }
  const cached = new Map<string, ArmSession[]>();
  const cachedOrigins = new Map<string, number>();
  for (const m of c.models) {
    for (const role of roles) {
      if (role === "candidate" || ((s.next.aa || interleaved) && role === "best")) continue;
      const hit = readCachedArm(paths.cache, keyOf(role, m));
      if (hit) {
        const key = role + "|" + m.id;
        cached.set(key, hit.sessions);
        if (typeof hit.try === "number" && Number.isSafeInteger(hit.try) && hit.try >= 0) {
          cachedOrigins.set(key, hit.try);
        }
      }
    }
  }
  const toRun = (m: LoopConfig["models"][number]) => roles.filter((r) => !cached.has(r + "|" + m.id));
  const tryCapMicros = Math.round(c.per_try_cap_usd * 1_000_000);
  const maxModelCapMicros = Math.round(MAX_TRY_USD * 1_000_000);
  const rawHosts = [...new Set(c.models.map((m) => m.host))].map((host) => ({ host, models: c.models.filter((m) => m.host === host) }));
  const safeModelKey = (host: string, id: string) => {
    const clean = id.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_");
    const slug = clean === id && clean.length > 0 && !id.startsWith(".") ? clean : (clean || "model") + "-" + createHash("sha256").update(id).digest("hex").slice(0, 8);
    return host + "-" + slug;
  };
  const hosts = rawHosts.flatMap((g) => {
    const share = Math.floor((tryCapMicros * g.models.length) / c.models.length);
    if (g.models.length > 1 && share > maxModelCapMicros) {
      return g.models.map((m) => ({ key: safeModelKey(g.host, m.id), host: g.host, models: [m] }));
    }
    return [{ key: g.host, host: g.host, models: g.models }];
  });
  const seq = s.rows.length + 1;
  const tryDir = join(paths.tries, seq + "-try" + s.next.n);
  const armsOf = (g: (typeof hosts)[number]) => [...new Set(g.models.flatMap(toRun))];
  const seedOrder: readonly ArmRole[] = ["none", "best", "candidate"];
  const splitGrid = c.baseline_seeding === "per-arm" && s.next.aa && hosts.some((g) => armsOf(g).length > 1);
  const interleavedSchedule: InterleavedSchedule | null =
    interleaved && !splitGrid
      ? buildInterleavedSchedule(c.dev_slice.tasks, c.loop_id + ":try:" + s.next.n + ":" + frozen.dev_slice_digest)
      : null;
  const smokeSteps = hosts.map((g) => ({ bucket: g.key, host: g.host, label: "smoke-" + g.key, models: g.models, arms: armsOf(g).filter((r) => r !== "none"), tasks: c.dev_slice.tasks.slice(0, 1), trials: 1 })).filter((st) => st.arms.length);
  const gridSteps = splitGrid
    ? seedOrder.flatMap((role) => hosts.filter((g) => armsOf(g).includes(role)).map((g) => ({ bucket: g.key, host: g.host, label: "grid-" + g.key + "-" + role, models: g.models, arms: [role], tasks: c.dev_slice.tasks, trials: c.trials_per_task })))
    : interleavedSchedule
      ? hosts.flatMap((g) => {
          const arms = armsOf(g);
          if (!arms.length) return [];
          if (arms.includes("best") && arms.includes("candidate")) {
            const hasNone = arms.includes("none");
            return interleavedSchedule.pairs.map((pair) => ({
              bucket: g.key,
              host: g.host,
              label: "grid-" + g.key + "-p" + pair.pair_index,
              models: g.models,
              arms: (hasNone ? [pair.first, pair.second, "none"] : [pair.first, pair.second]) as ArmRole[],
              tasks: [pair.unit],
              trials: c.trials_per_task,
            }));
          }
          return [{ bucket: g.key, host: g.host, label: "grid-" + g.key, models: g.models, arms, tasks: interleavedSchedule.units, trials: c.trials_per_task }];
        })
      : hosts.map((g) => ({ bucket: g.key, host: g.host, label: "grid-" + g.key, models: g.models, arms: armsOf(g), tasks: c.dev_slice.tasks, trials: c.trials_per_task })).filter((st) => st.arms.length);
  const steps = [...smokeSteps, ...gridSteps];
  for (const k of hosts.flatMap((g) => g.models.flatMap((m) => armsOf(g).map((r) => r + "|" + m.id)))) {
    cached.delete(k);
    cachedOrigins.delete(k);
  }
  const missingCached: string[] = [];
  for (const [k, list] of cached) {
    const gone = [...new Set(list.flatMap((x) => [...x.files, ...(x.transcript ? [x.transcript] : [])]).filter((p) => !existsSync(p)))];
    if (gone.length) missingCached.push(k.replace("|", " on ") + ": " + gone.slice(0, 3).join(", ") + (gone.length > 3 ? " (+" + (gone.length - 3) + " more)" : ""));
  }
  if (missingCached.length) return fail(deps, "E_TRY_PIN", "cached arm outputs are missing on disk, so grading would fail after spending: " + missingCached.join("; ") + "; restore the loop's tries/ directory or remove the stale file under " + paths.cache + " before retrying");
  const expectedSession = Math.round(c.smoke_session_usd * 1_000_000);
  const overhead = runner.overhead_micros ?? 0;
  const sessionsOf = (st: (typeof steps)[number]) => st.arms.length * st.models.length * st.tasks.length * st.trials;
  const worstOf = (st: (typeof steps)[number]) => sessionsOf(st) * allowance + overhead;
  const expectedOf = (st: (typeof steps)[number]) => sessionsOf(st) * expectedSession + overhead;
  const bucketCap = (bucket: string) => {
    if (hosts.length === 1) return tryCapMicros;
    const bucketModels = hosts.find((g) => g.key === bucket)!.models.length;
    return Math.floor((tryCapMicros * bucketModels) / c.models.length);
  };
  const smokeWorst = smokeSteps.reduce((t, st) => t + worstOf(st), 0);
  if (smokeWorst > tryCapMicros) return fail(deps, "E_LOOP_TRY_CAP", "this try's smoke worst case " + usd(smokeWorst) + " passes the " + usd(tryCapMicros) + " try cap");
  for (const st of smokeSteps) {
    if (worstOf(st) > bucketCap(st.bucket)) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s smoke worst case " + usd(worstOf(st)) + " passes its " + usd(bucketCap(st.bucket)) + " cap share of the " + usd(tryCapMicros) + " try cap");
  }
  const stepHeadroom = (st: (typeof steps)[number]) => {
    const total = sessionsOf(st);
    const width = gridRoundWidth(c, st.arms.length, st.models.length, total);
    return Math.max(0, total - width) * expectedSession + width * cellCap + overhead;
  };
  if (splitGrid) {
    for (const role of seedOrder) {
      const armSteps = gridSteps.filter((st) => st.arms[0] === role);
      const armExpected = armSteps.reduce((t, st) => t + expectedOf(st), 0);
      if (armExpected > tryCapMicros) return fail(deps, "E_LOOP_TRY_CAP", "this try's " + role + " grid expected spend " + usd(armExpected) + " passes the " + usd(tryCapMicros) + " try cap");
      for (const st of armSteps) {
        const capShare = bucketCap(st.bucket);
        if (expectedOf(st) > capShare) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s expected spend " + usd(expectedOf(st)) + " passes its " + usd(capShare) + " cap share of the " + usd(tryCapMicros) + " try cap");
        const minRound = gridRoundWidth(c, st.arms.length, st.models.length, sessionsOf(st)) * cellCap;
        if (overhead + minRound > capShare) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s minimum round (" + usd(minRound) + ") plus overhead passes its " + usd(capShare) + " cap share");
        if ((c.runner.kind === "review-units" || c.runner.kind === "h2h") && stepHeadroom(st) > capShare) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s prior expected spend plus final round (" + usd(stepHeadroom(st)) + ") passes its " + usd(capShare) + " cap share");
      }
    }
  } else {
    const expectedTotal = steps.reduce((t, st) => t + expectedOf(st), 0);
    if (expectedTotal > tryCapMicros) return fail(deps, "E_LOOP_TRY_CAP", "this try's expected spend " + usd(expectedTotal) + " passes the " + usd(tryCapMicros) + " try cap");
    const gridOverhead = gridSteps.reduce((t, st) => t + overhead, 0);
    if (smokeWorst + gridOverhead > tryCapMicros) return fail(deps, "E_LOOP_TRY_CAP", "this try's smoke worst case plus grid overhead " + usd(smokeWorst + gridOverhead) + " passes the " + usd(tryCapMicros) + " try cap");
    for (const g of hosts) {
      const capShare = bucketCap(g.key);
      const groupExpected = steps.filter((st) => st.bucket === g.key).reduce((t, st) => t + expectedOf(st), 0);
      if (groupExpected > capShare) return fail(deps, "E_LOOP_TRY_CAP", g.key + "'s expected spend " + usd(groupExpected) + " passes its " + usd(capShare) + " cap share of the " + usd(tryCapMicros) + " try cap");
      const groupSmokeWorst = smokeSteps.filter((st) => st.bucket === g.key).reduce((t, st) => t + worstOf(st), 0);
      const groupGridOverhead = gridSteps.filter((st) => st.bucket === g.key).reduce((t, st) => t + overhead, 0);
      if (groupSmokeWorst + groupGridOverhead > capShare) return fail(deps, "E_LOOP_TRY_CAP", g.key + "'s smoke worst case plus grid overhead " + usd(groupSmokeWorst + groupGridOverhead) + " passes its " + usd(capShare) + " cap share");
      for (const st of gridSteps.filter((x) => x.bucket === g.key)) {
        const minRound = gridRoundWidth(c, st.arms.length, st.models.length, sessionsOf(st)) * cellCap;
        if (overhead + minRound > capShare) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s minimum round (" + usd(minRound) + ") plus overhead passes its " + usd(capShare) + " cap share");
        const priorGroupExpected = groupExpected - expectedOf(st);
        if ((c.runner.kind === "review-units" || c.runner.kind === "h2h") && priorGroupExpected + stepHeadroom(st) > capShare) return fail(deps, "E_LOOP_TRY_CAP", st.label + "'s smoke plus prior expected spend and final round (" + usd(priorGroupExpected + stepHeadroom(st)) + ") passes its " + usd(capShare) + " cap share");
      }
    }
  }
  const plannedLease = (st: (typeof steps)[number]) => Math.min(worstOf(st), bucketCap(st.bucket));
  const rawWorst = steps.reduce((t, st) => t + worstOf(st), 0);
  const worst = splitGrid ? steps.reduce((t, st) => t + plannedLease(st), 0) : Math.min(rawWorst, tryCapMicros);

  if (a.dry_run) {
    deps.out("try " + s.next.n + (s.next.aa ? " (A/A: the current best against itself)" : "") + " on loop " + c.loop_id + ", candidate " + a.skill_sha + ", best " + s.best);
    if (splitGrid) {
      const stepCap = Math.max(...steps.map(plannedLease));
      deps.out("plan sha256 " + plan.sha256 + "; stop rule " + JSON.stringify(plan.stop_rule) + "; per-arm baseline seeding, largest lease " + usd(stepCap) + " of the " + usd(tryCapMicros) + " try cap (sum across " + steps.length + " steps " + usd(worst) + ")");
    } else {
      deps.out("plan sha256 " + plan.sha256 + "; stop rule " + JSON.stringify(plan.stop_rule) + "; worst case " + usd(worst) + " of the " + usd(tryCapMicros) + " try cap");
    }
    for (const [k] of cached) deps.out("cached: " + k.replace("|", " on "));
    for (const st of steps) {
      const leaseCap = plannedLease(st);
      const fake: SpendLease = { lease_id: "<lease>", item: c.ledger.item, run_id: c.loop_id, reserved_micros: leaseCap, expires_at: "", route: runner.route(join(tryDir, st.label)) };
      deps.out(st.label + ": " + usd(leaseCap) + " lease");
      for (const argv of runner.plan({ dir: join(tryDir, st.label), arms: st.arms.map((r) => ({ role: r, sha: shaOf(r) })), models: st.models, tasks: st.tasks, trials: st.trials, lease: fake, allowance_usd: c.session_allowance_usd, record: deps.record, ledger: deps.ledger })) deps.out("  " + argv.join(" "));
    }
    deps.out("dry run: nothing was recorded or spent");
    return 0;
  }

  let stepPreflightProof: PreflightGateProof | null = preflightProof ?? null;
  if (shouldEnforcePreflightGate({ execution: loopExecutionKind(c), budgetCapUsd: c.per_try_cap_usd, budgetCapMicros: worst })) {
    let targets: InferredPreflightTargets;
    try {
      targets = loopPreflightTargets(c, deps.root);
    } catch (err) {
      if (err instanceof PreflightGateError) return fail(deps, err.code, err.report.reason ?? err.message);
      throw err;
    }
    const gate = await runPreflightGate({
      providers: targets.providers,
      targets: targets.targets,
      models: targets.models,
      providerPins: targets.providerPins,
      env: deps.env,
      fetchImpl: deps.preflightFetch,
      selftest: deps.preflightSelftest,
      proof: stepPreflightProof,
    });
    if (!gate.ok) {
      return fail(deps, gate.code ?? "E_PREFLIGHT_GATE", gate.reason ?? "pre-fleet gate refused");
    }
    stepPreflightProof = gate.proof;
  }

  if (a.override) appendLog(paths.log, paths.archive, "override", { try: s.next.n, quotes: [a.override] }, now());
  const graderLockFields = lockedGrader ? { grader_lock_sha256: lockedGrader.lockSha256 } : hillclimbGuarded ? { grader_locked: false } : {};
  appendLog(paths.log, paths.archive, "plan", { try: s.next.n, aa: s.next.aa, skill_sha: a.skill_sha, best_sha: s.best, plan: { question: plan.question, decision: plan.decision, stop_rule: plan.stop_rule }, plan_sha256: plan.sha256, dev_slice_digest: frozen.dev_slice_digest, worst_micros: worst, cached: [...cached.keys()], cached_origins: Object.fromEntries([...cached.keys()].flatMap((k) => (cachedOrigins.has(k) ? [[k, cachedOrigins.get(k)!]] : []))), dir: tryDir, ...graderLockFields, ...(interleavedSchedule ? { execution_order: "interleaved", interleaved_balance: interleavedSchedule.balance } : {}) }, now());
  mkdirSync(tryDir, { recursive: true });

  const started = now();
  const deadline = started.getTime() + c.try_hours * 3_600_000;
  const pastDeadline = (at: string) => {
    if (now().getTime() >= deadline) throw new Stop("E_TRY_INCOMPLETE", 2, "the try passed its " + c.try_hours + " h deadline (" + new Date(deadline).toISOString() + ") at " + at + "; a quick look takes at most try_hours end to end");
  };
  const spend = createSpend({ record: deps.record, local: runner.route(tryDir).kind === "proxy" ? deps.local() : null, run_id: c.loop_id, ...(c.runner.kind === "review-units" ? { requireAdmission: rigAdmission({ proof: "trial" }) } : {}), warn: (code, m) => deps.err(code + " " + m), now });
  const leases: { label: string; lease_id: string; reserved_micros: number; spent_micros: number | null; unknown_micros: number | null; held?: boolean }[] = [];
  let paid = 0;
  const paidByBucket = new Map<string, number>();
  let stage = "smoke";
  let gridRan = false;
  const fresh: ArmSession[] = [];
  const files: string[] = [];
  try {
    if (splitGrid) {
      let priorExpected = 0;
      let peakRequired = 0;
      for (const st of steps) {
        const isGridStep = st.label.startsWith("grid");
        const rawW = worstOf(st);
        const capShare = bucketCap(st.bucket);
        const stFloor = isGridStep ? stepHeadroom(st) : rawW;
        const reqFloor = isGridStep ? Math.min(rawW, stFloor, capShare) : Math.min(rawW, capShare);
        peakRequired = Math.max(peakRequired, priorExpected + reqFloor);
        priorExpected += expectedOf(st);
      }
      const initItem = (() => {
        try {
          return ledgerStatus(deps.record, c.ledger.item)[0] ?? null;
        } catch {
          return null;
        }
      })();
      const initItemLeft = initItem && initItem.cap_micros !== null ? Math.max(0, initItem.left_micros) : null;
      if (initItemLeft !== null && initItemLeft < peakRequired) {
        throw new Stop(
          "CAP_STOP",
          10,
          "line item " +
            c.ledger.item +
            " has " +
            usd(initItemLeft) +
            " left before try 0 starts (needs " +
            usd(peakRequired) +
            " for expected per-arm seeding spend plus final-step headroom), so no lease can be admitted",
        );
      }
    }
    for (const st of steps) {
      stage = st.label;
      pastDeadline(st.label);
      const stepDir = join(tryDir, st.label);
      const resolvedTry = resolve(tryDir);
      if (!resolve(stepDir).startsWith(resolvedTry + sep)) throw new Stop("E_LOOP_CONFIG", 2, st.label + " resolves outside " + tryDir);
      const runLeft = runCapMicros !== undefined ? Math.max(0, runCapMicros - paid) : null;
      const stepBudget = splitGrid
        ? Math.min(bucketCap(st.bucket), ...(runLeft !== null ? [runLeft] : []))
        : Math.min(Math.max(0, tryCapMicros - paid), Math.max(0, bucketCap(st.bucket) - (paidByBucket.get(st.bucket) ?? 0)), ...(runLeft !== null ? [runLeft] : []));
      const isGrid = st.label.startsWith("grid");
      const itemStatus = (() => {
        try {
          return ledgerStatus(deps.record, c.ledger.item)[0] ?? null;
        } catch {
          return null;
        }
      })();
      const itemLeft = itemStatus && itemStatus.cap_micros !== null ? Math.max(0, itemStatus.left_micros) : null;
      const stepRoundWidth = isGrid ? gridRoundWidth(c, st.arms.length, st.models.length, sessionsOf(st)) : 0;
      const minStepRound = stepRoundWidth * cellCap;
      const rawStepWorst = worstOf(st);
      const stepFloor = isGrid ? stepHeadroom(st) : rawStepWorst;
      if (runLeft !== null) {
        const runFloor = isGrid ? Math.min(rawStepWorst, stepFloor, bucketCap(st.bucket)) : Math.min(rawStepWorst, bucketCap(st.bucket));
        if (runLeft < runFloor) {
          throw new Stop("CAP_STOP", 10, st.label + " has " + usd(runLeft) + " left inside the " + usd(runCapMicros!) + " overnight run cap (needs " + usd(runFloor) + "), so no lease can be admitted");
        }
      }
      if (stepBudget <= overhead || (minStepRound > 0 && stepBudget < overhead + minStepRound)) throw new Stop("CAP_STOP", 10, st.label + " has " + usd(stepBudget) + " left inside the " + usd(tryCapMicros) + " try cap (needs " + usd(overhead + minStepRound) + " minimum), so no round can be admitted");
      let stepLease = Math.min(rawStepWorst, stepBudget);
      if (isGrid && (splitGrid || rawStepWorst > stepBudget) && itemLeft !== null && itemLeft < stepLease) {
        const clampFloor = Math.min(rawStepWorst, stepFloor, stepLease);
        if (itemLeft < clampFloor) throw new Stop("CAP_STOP", 10, st.label + " has " + usd(itemLeft) + " left on line item " + c.ledger.item + " (needs " + usd(clampFloor) + " for expected spend and final round headroom), so no lease can be admitted");
        stepLease = itemLeft;
      }
      const admitted = spend.admit(c.ledger.item, stepLease, runner.route(stepDir));
      if (!admitted.ok) throw new Stop(admitted.code, admitted.exit, admitted.message);
      const entry: (typeof leases)[number] = { label: st.label, lease_id: admitted.lease.lease_id, reserved_micros: admitted.lease.reserved_micros, spent_micros: null, unknown_micros: null };
      leases.push(entry);
      if (st.label.startsWith("grid")) gridRan = true;
      let sessions: ArmSession[] = [];
      let runError: unknown = null;
      try {
        sessions = await runner.run({
          dir: stepDir,
          arms: st.arms.map((r) => ({ role: r, sha: shaOf(r) })),
          models: st.models,
          tasks: st.tasks,
          trials: st.trials,
          lease: admitted.lease,
          allowance_usd: c.session_allowance_usd,
          record: deps.record,
          ledger: deps.ledger,
          deadline_ms: deadline,
          preflight_proof: stepPreflightProof,
          ...(deps.env ? { preflight_env: deps.env } : {}),
          ...(deps.preflightFetch ? { preflight_fetch: deps.preflightFetch } : {}),
          ...(deps.preflightSelftest ? { preflight_selftest: deps.preflightSelftest } : {}),
        });
      } catch (e) {
        runError = e;
      }
      if (runError instanceof UnsettledRun) {
        entry.unknown_micros = admitted.lease.reserved_micros;
        entry.held = true;
        paid += admitted.lease.reserved_micros;
        paidByBucket.set(st.bucket, (paidByBucket.get(st.bucket) ?? 0) + admitted.lease.reserved_micros);
        throw new Stop(runError.capStop ? "CAP_STOP" : "E_TRY_INCOMPLETE", runError.capStop ? 10 : 2, st.label + " left its spend unknown: " + runError.message + "; its lease " + admitted.lease.lease_id + " stays open and is not settled, so its whole " + usd(admitted.lease.reserved_micros) + " stays committed on " + c.ledger.item);
      }
      const settled = spend.settle(admitted.lease);
      if (settled.ok) {
        entry.spent_micros = settled.close.spent_micros;
        entry.unknown_micros = settled.close.unknown_micros;
        const stepPaid = settled.close.spent_micros + settled.close.unknown_micros;
        paid += stepPaid;
        paidByBucket.set(st.bucket, (paidByBucket.get(st.bucket) ?? 0) + stepPaid);
      }
      const unsettled = settled.ok ? "" : "; its lease " + admitted.lease.lease_id + " is not settled (" + settled.code + " " + settled.message + ")";
      if (runError instanceof RunnerCapStop) throw new Stop("CAP_STOP", 10, st.label + " hit a cap stop: " + runError.message + unsettled);
      if (runError instanceof PreflightGateError) throw new Stop(runError.code, 2, st.label + " failed pre-fleet gate: " + (runError.report.reason ?? runError.message) + unsettled);
      if (runError) throw new Stop("E_TRY_INCOMPLETE", 2, st.label + " failed: " + (runError as Error).message + unsettled);
      if (!settled.ok) throw new Stop(settled.code, 2, st.label + "'s lease " + admitted.lease.lease_id + " did not settle: " + settled.message);
      for (const x of sessions) files.push(...x.files);
      const cellKey = (model: string, arm: string, task: string, trial: number) => model + "\u0000" + arm + "\u0000" + task + "\u0000" + trial;
      const formatCellKey = (k: string) => {
        const [model, arm, task, trial] = k.split("\u0000");
        return model + " " + arm + " " + opaqueTaskToken(task ?? "") + " " + trial;
      };
      const capped = sessions.filter((x) => x.failure === "cap_stop");
      if (capped.length) throw new Stop("CAP_STOP", 10, st.label + " ended " + capped.length + " session(s) at a cap stop, so the try is incomplete: " + capped.slice(0, 3).map((x) => x.arm + " on " + x.model + " " + opaqueTaskToken(x.task)).join("; "));
      pastDeadline("the end of " + st.label);
      if (st.label.startsWith("smoke")) {
        const broken = smokeCellProblems(sessions, st.models, st.arms, st.tasks[0]!);
        if (broken.length) throw new Stop("E_TRY_SMOKE", 2, "the real-model smoke failed, so the grid spends nothing: " + broken.join("; "));
        const unexposed = st.arms.includes("candidate") ? st.models.filter((m) => !sessions.some((x) => x.model === m.id && x.arm === "candidate" && x.task === st.tasks[0] && x.trial === 1 && exposed(c.exposure!, x))) : [];
        if (unexposed.length) throw new Stop("E_TRY_SMOKE", 2, "the candidate's smoke shows no exposure on " + unexposed.map((m) => m.id).join(", ") + " (no session opened the skill and ran its procedure), so the grid spends nothing on a build the model does not use");
      } else {
        const keys = sessions.map((x) => cellKey(x.model, x.arm, x.task, x.trial));
        const seen = new Set(keys);
        const repeated = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
        if (repeated.length) throw new Stop("E_TRY_INCOMPLETE", 2, st.label + " returned " + repeated.length + " cell(s) more than once, so its grid is not one session per cell: " + repeated.slice(0, 3).map(formatCellKey).join("; "));
        const missing = st.models.flatMap((m) => st.arms.flatMap((r) => st.tasks.flatMap((t) => Array.from({ length: st.trials }, (_, i) => cellKey(m.id, r, t, i + 1))))).filter((k) => !seen.has(k));
        if (missing.length) throw new Stop("E_TRY_INCOMPLETE", 2, st.label + " returned no session for " + missing.length + " cell(s), so its grid is incomplete: " + missing.slice(0, 3).map(formatCellKey).join("; "));
        fresh.push(...sessions);
      }
    }
    stage = "grade";
    pastDeadline("grade");
    if (lockedGrader) {
      try {
        lockedGrader.verifyBeforeGrade();
      } catch (err) {
        if (err instanceof GraderLockError) throw new Stop(err.code, 2, err.reason);
        throw err;
      }
    }
    const all = await grade(effectiveGrader, [...fresh, ...[...cached.values()].flat()], join(tryDir, "grade"), { root: deps.root, ...(deps.exec ? { exec: deps.exec } : {}), ...(deps.env ? { env: deps.env } : {}), deadline_ms: deadline });
    pastDeadline("the end of grading");
    const formatScoredKey = (k: string) => {
      const [model, arm, task, trial] = k.split("\u0000");
      return model + " " + arm + " " + opaqueTaskToken(task ?? "") + " " + trial;
    };
    const scored = new Map<string, number>();
    for (const x of all) {
      const k = x.model + "\u0000" + x.arm + "\u0000" + x.task + "\u0000" + x.trial;
      scored.set(k, (scored.get(k) ?? 0) + 1);
    }
    const want = new Set(c.models.flatMap((m) => roles.flatMap((r) => c.dev_slice.tasks.flatMap((t) => Array.from({ length: c.trials_per_task }, (_, i) => m.id + "\u0000" + r + "\u0000" + t + "\u0000" + (i + 1))))));
    const gaps = [...[...want].filter((k) => scored.get(k) !== 1), ...[...scored.keys()].filter((k) => !want.has(k))];
    if (gaps.length) throw new Stop("E_TRY_INCOMPLETE", 2, "the scored sessions do not match the dev slice one to one (" + gaps.length + " cell(s) missing, repeated or outside it), so a dropped task cannot pass as a result: " + gaps.slice(0, 3).map(formatScoredKey).join("; "));
    stage = "archive";
    const cachePrefix = resolve(paths.cache) + sep;
    const promotedCacheFiles = [...cached.values()]
      .flat()
      .flatMap((x) => x.files)
      .filter((f) => resolve(f).startsWith(cachePrefix));
    const archived = archiveRun(paths.archive, c.loop_id + "/" + seq, [...files, ...promotedCacheFiles, ...(existsSync(join(tryDir, "grade", "sessions.jsonl")) ? [join(tryDir, "grade", "sessions.jsonl")] : []), ...(existsSync(join(tryDir, "grade", "scores.jsonl")) ? [join(tryDir, "grade", "scores.jsonl")] : [])]);
    if (archived.missing.length) throw new Stop("E_ARCHIVE_PUT", 2, archived.missing.length + " raw output(s) the runner named are missing, so the try's outputs are not all kept: " + archived.missing.slice(0, 3).join(", "));
    const graded = new Map(all.map((x) => [x.model + "\u0000" + x.arm + "\u0000" + x.task + "\u0000" + x.trial, x]));
    for (const m of c.models) {
      for (const role of roles) {
        if (role === "candidate" || cached.has(role + "|" + m.id)) continue;
        const own = fresh.filter((x) => x.model === m.id && x.arm === role);
        const complete = own.length === c.dev_slice.tasks.length * c.trials_per_task && own.every((x) => {
          if (x.failure !== null && x.failure !== "arm_failure") return false;
          const g = graded.get(x.model + "\u0000" + x.arm + "\u0000" + x.task + "\u0000" + x.trial);
          return g !== undefined && g.value !== null;
        });
        if (complete) writeCachedArm(paths.cache, { key: keyOf(role, m), role, model: m.id, try: s.next.n, sessions: own });
      }
    }
    stage = "compare";
    const isExposed = (x: ArmSession) => exposed(c.exposure!, x);
    const seed = parseInt(plan.sha256.slice(0, 8), 16);
    const modelIds = c.models.map((m) => m.id);
    const summarize = (sessions: ArmSession[], label: string) => {
      const rawComparison: Comparison = label === "joint" ? compareJoint(sessions, seed) : compare(sessions, seed);
      const exposure = Object.fromEntries(roles.map((r) => [r, exposureRate(sessions, r, isExposed)])) as Record<ArmRole, number | null>;
      const none_mean = armMean(sessions, "none");
      const ruled: Outcome | "noise_floor" = s.next.aa ? "noise_floor" : outcomeOf(plan.rule, rawComparison, s.noise![label] ?? 0, exposure.candidate, c.exposure!.min_rate);
      const noneMissing = roles.includes("none") && (label === "joint" ? c.models.map((m) => m.id) : [label]).some((m) => armMean(sessions.filter((x) => x.model === m), "none") === null || sessions.some((x) => x.model === m && x.arm === "none" && x.value === null));
      const outcome = ruled === "keep" && noneMissing ? "inconclusive" : ruled;
      const outcomeClasses = (arm: ArmRole) => {
        const out: Partial<Record<NonNullable<ArmSession["outcome_class"]>, number>> = {};
        for (const x of sessions) if (x.arm === arm && x.outcome_class) out[x.outcome_class] = (out[x.outcome_class] ?? 0) + 1;
        return out;
      };
      const hasOutcomeClasses = sessions.some((x) => x.outcome_class !== undefined);
      const comparison = sanitizeComparisonForLog(rawComparison, {
        joint: label === "joint",
        devSliceDigest: frozen.dev_slice_digest,
        modelIds,
      });
      return {
        comparison,
        exposure,
        outcome,
        none_mean,
        failures: Object.fromEntries(roles.map((r) => [r, failureCounts(sessions, r)])),
        ...(hasOutcomeClasses ? { outcome_classes: Object.fromEntries(roles.map((r) => [r, outcomeClasses(r)])) } : {}),
      };
    };
    const models = c.models.map((m) => ({ model: m.id, trials: c.trials_per_task, best_reused: cached.has("best|" + m.id), none_reused: cached.has("none|" + m.id), ...summarize(all.filter((x) => x.model === m.id), m.id) }));
    const joint = c.decision.keep === "joint" ? summarize(all, "joint") : null;
    const outcome = s.next.aa ? "noise_floor" : c.decision.keep === "joint" ? (joint!.outcome as Outcome) : combine(models.map((x) => x.outcome as Outcome));
    const noise = s.next.aa ? { ...Object.fromEntries(models.map((x) => [x.model, noiseOf(x.comparison)])), ...(joint ? { joint: noiseOf(joint.comparison) } : {}) } : undefined;
    const pendingHillclimb = hillclimbGuarded && !s.next.aa && outcome === "keep";
    if (pendingHillclimb && hillclimbCapture && roles.includes("best")) {
      const promotable: Array<{ key: ReturnType<typeof armKey>; modelId: string; sessions: ArmSession[] }> = [];
      for (const m of c.models) {
        if (!canPromoteCandidateToBest(c, m, deps.root)) continue;
        const own = fresh.filter((x) => x.model === m.id && x.arm === "candidate");
        const complete =
          own.length === c.dev_slice.tasks.length * c.trials_per_task &&
          own.every((x) => {
            if (x.failure !== null && x.failure !== "arm_failure") return false;
            const g = graded.get(x.model + "\u0000" + x.arm + "\u0000" + x.task + "\u0000" + x.trial);
            return g !== undefined && g.value !== null;
          });
        if (complete) {
          promotable.push({
            key: armKey(runner, m, { role: "best", sha: a.skill_sha }, frozen.dev_slice_digest, c.trials_per_task),
            modelId: m.id,
            sessions: own,
          });
        }
      }
      if (promotable.length > 0) {
        const tryN = s.next.n;
        hillclimbCapture.promoteCandidateToBest = () => {
          for (const item of promotable) {
            promoteCandidateArmToBest(paths.cache, item.key, item.modelId, tryN, item.sessions);
          }
        };
      }
    }
    const keeps = s.keeps + (outcome === "keep" && !pendingHillclimb ? 1 : 0);
    const row = appendLog(paths.log, paths.archive, "result", {
      try: s.next.n, aa: s.next.aa, skill_sha: a.skill_sha, best_sha: s.best, plan_sha256: plan.sha256, dev_slice_digest: frozen.dev_slice_digest,
      models, ...(joint && !s.next.aa ? { joint } : {}), ...(noise ? { noise } : {}), outcome, grid_ran: true,
      keeps, dev_looks: s.looks + 1, best_after: outcome === "keep" && !pendingHillclimb ? a.skill_sha : s.best,
      ...(pendingHillclimb ? { hillclimb_pending: true } : {}),
      ...(isSealedRunConfig(c, deps.root) ? { sealed: true } : {}),
      paid_micros: paid, meter_usd: null, leases, wall_s: Math.round((now().getTime() - started.getTime()) / 1000),
      archive_manifest: archived.digest, grader_key: graderKey(effectiveGrader, c.runner.evals_sha), ...graderLockFields, next_action: a.next_action ?? null,
    }, now());
    deps.out("try " + s.next.n + ": " + outcome + "; " + models.map((x) => x.model + " delta " + x.comparison.delta.toFixed(3) + (x.comparison.ci95 ? " [" + x.comparison.ci95.map((v) => v.toFixed(3)).join(", ") + "]" : "") + ", candidate exposure " + (x.exposure.candidate ?? "n/a")).join("; ") + "; paid " + usd(paid) + "; row " + row.seq);
    return 0;
  } catch (e) {
    const rawStop = e instanceof Stop ? e : e instanceof LedgerError ? new Stop(e.code, e.code === "CAP_STOP" ? 10 : 2, e.message) : new Stop("E_TRY_INCOMPLETE", 2, (e as Error).message ?? String(e));
    const safeMessage = scrubStopTasks(rawStop.message, c);
    appendLog(paths.log, paths.archive, "incomplete", { try: s.next.n, aa: s.next.aa, skill_sha: a.skill_sha, stage, code: rawStop.code, message: safeMessage, grid_ran: gridRan, paid_micros: paid, leases, wall_s: Math.round((now().getTime() - started.getTime()) / 1000), next_action: a.next_action ?? null }, now());
    return fail(deps, rawStop.code, "try " + s.next.n + " is incomplete at " + stage + ": " + safeMessage + "; its row is in the log, and a try is never rerun into the same output", rawStop.exit);
  }
}

const fmt = (x: unknown) => (typeof x === "number" ? x.toFixed(3) : "-");

/** Prints the attempt table after verifying the log's chain. */
export function showLog(dir: string, deps: LoopDeps): number {
  const s = load(dir, deps);
  if (typeof s === "number") return s;
  deps.out("loop " + s.config.loop_id + " (" + s.config.skill.repo + ":" + s.config.skill.path + "), chain verified over " + s.rows.length + " rows; per-try MDD " + s.frozen.mdd.toFixed(3) + ", decision effect " + s.frozen.min_effect + ", keep " + s.frozen.keep);
  deps.out("| try | row | skill | outcome | per model: delta [95% CI], candidate exposure | paid | next |");
  deps.out("|---|---|---|---|---|---|---|");
  for (const r of s.rows) {
    if (r.kind === "result") {
      const per = (r.models as { model: string; comparison: Comparison; exposure: Record<string, number | null> }[]).map((m) => m.model + " " + fmt(m.comparison.delta) + (m.comparison.ci95 ? " [" + m.comparison.ci95.map(fmt).join(", ") + "]" : "") + ", " + fmt(m.exposure.candidate)).join("; ");
      deps.out("| " + r.try + " | " + r.seq + " | " + String(r.skill_sha).slice(0, 12) + " | " + r.outcome + " | " + per + " | " + usd(r.paid_micros as number) + " | " + (r.next_action ?? "") + " |");
    } else if (r.kind === "incomplete") deps.out("| " + r.try + " | " + r.seq + " | " + String(r.skill_sha).slice(0, 12) + " | incomplete (" + r.code + " at " + r.stage + ") | | " + usd(r.paid_micros as number) + " | " + (r.next_action ?? "") + " |");
    else if (r.kind !== "plan" && r.kind !== "open") deps.out("| | " + r.seq + " | | " + r.kind + " | | | " + String(r.reason ?? r.note ?? "") + " |");
  }
  deps.out("keeps " + s.keeps + "; tries that looked at the dev slice " + s.looks + "; current best " + s.best + (s.closed ? "; closed" : "; next try " + s.next.n));
  return 0;
}

/** Writes a draft preregistration for a kept try, sized from the frozen decision effect and the conservative pooled SD. */
export function graduate(dir: string, tryN: number, outPath: string, deps: LoopDeps): number {
  return locked(dir, deps, () => graduateLocked(dir, tryN, outPath, deps));
}

function graduateLocked(dir: string, tryN: number, outPath: string, deps: LoopDeps): number {
  const s = load(dir, deps);
  if (typeof s === "number") return s;
  const c = s.config;
  const row = s.rows.find((r) => r.kind === "result" && r.try === tryN && r.aa !== true);
  if (!row) return fail(deps, "E_LOOP_GRADUATE", "loop " + c.loop_id + " has no result for try " + tryN);
  if (row.outcome !== "keep") return fail(deps, "E_LOOP_GRADUATE", "try " + tryN + " ended " + String(row.outcome) + "; only a kept try graduates");
  if (s.revertedTries.has(tryN)) return fail(deps, "E_LOOP_GRADUATE", "try " + tryN + " was auto-reverted by the hillclimb policy; only a kept try graduates");
  if (s.pendingHillclimbTries.has(tryN) || (hasHillclimbBlock(c) && !s.acceptedHillclimbTries.has(tryN))) {
    return fail(deps, "E_LOOP_GRADUATE", "try " + tryN + " has no completed hillclimb guard acceptance; only an accepted kept try graduates");
  }
  const samples = s.rows.filter((r) => r.kind === "result").flatMap((r) => (r.models as { comparison: Comparison }[]).map((m) => ({ n: m.comparison.n_tasks, sd: m.comparison.sd_diff })));
  const sd = pooledSdUpper(samples);
  if (!sd) return fail(deps, "E_LOOP_GRADUATE", "no try has two or more paired tasks, so there is no pooled SD to size from");
  if (!(sd.upper > 0)) return fail(deps, "E_LOOP_GRADUATE", "every try's per-task differences were identical, so the pooled SD is 0 and sizing has no spread to size from; run another try, or size the counted run by hand from the frozen sd_conservative " + c.decision.sd_conservative);
  const size = graduationSize(s.frozen.min_effect, sd.upper, c.heldout_slice.tasks);
  if (!size.fits) return fail(deps, "E_LOOP_GRADUATE_MDD", "at the conservative pooled SD " + sd.upper.toFixed(3) + " (upper 95% end over " + sd.df + " df), the counted run needs " + size.needed + " held-out tasks and the " + c.heldout_slice.tasks + " held out detect " + size.mdd.toFixed(3) + ", more than the " + s.frozen.min_effect + " decision effect; add held-out tasks before graduating");
  const allowance = c.session_allowance_usd;
  const armBudget = size.needed * c.trials_per_task * c.models.length * allowance;
  const total = armBudget * c.arms.length;
  const plan = (s.rows.find((r) => r.kind === "plan" && r.try === tryN)?.plan ?? {}) as { question?: string; decision?: string };
  const lines = [
    "# Draft preregistration: " + c.skill.name + " loop " + c.loop_id + ", try " + tryN,
    "",
    "Drafted by gstack-evals compare graduate from the loop's attempt log. A draft is not a preregistration until it is reviewed and merged.",
    "",
    "## Decision",
    "",
    "Question: " + (plan.question ?? "") + ". Decision it changes: " + (plan.decision ?? "") + ".",
    "The candidate " + String(row.skill_sha) + " against the best it was kept over, " + String(row.best_sha) + (row.best_sha === c.skill.base_sha ? " (the loop's base)" : " (the loop's base was " + c.skill.base_sha + ")") + ", and the no-gstack arm, on " + c.models.map((m) => m.id).join(" and ") + ". The keep rule is per " + (s.frozen.keep === "joint" ? "the pooled models" : "model") + ", frozen at loop open.",
    "This loop looked at its dev slice in " + s.looks + " tries and kept " + s.keeps + ". The dev result is selected and inflated, so it sets nothing here; the held-out slice (" + c.heldout_slice.tasks + " tasks, digest " + s.frozen.heldout_slice_digest + ") is the confirmatory set, never opened by the loop.",
    "",
    "## Sizing",
    "",
    "Minimum effect that changes the decision: " + s.frozen.min_effect + " (frozen at loop open). Conservative SD: " + sd.upper.toFixed(3) + ", the upper end of a one-sided 95% interval on the SD pooled across every try (try 0 included; pooled " + sd.pooled.toFixed(3) + " over " + sd.df + " df), never the best try's delta. Tasks needed at one-sided alpha 0.025 and 80% power: " + size.needed + ". Smallest detectable difference on the held-out slice: " + size.mdd.toFixed(3) + ".",
    "",
    "## Pilots",
    "",
    "| Arm | Arm budget | Pilot cap (at most a tenth) |",
    "|---|---|---|",
    ...c.arms.map((arm) => "| " + arm + " | $" + armBudget.toFixed(2) + " | $" + (armBudget / 10).toFixed(2) + " |"),
    "",
    "## Judge check",
    "",
    c.grader.kind === "native" ? "Judge: none (the harness's own deterministic outcome, " + c.grader.id + ")." : "Judge: none (deterministic scorer " + c.grader.id + ", code sha256 " + c.grader.sha256 + ").",
    "",
    "## Interim look",
    "",
    total > 500 ? "Planned at $" + total.toFixed(2) + ", above $500: one look at half the units, with stop bounds fixed here before the run (R113)." : "Planned at $" + total.toFixed(2) + ", at most $500: no interim look.",
    "",
  ];
  writeFileSync(outPath, lines.join("\n"));
  appendLog(loopPaths(dir).log, loopPaths(dir).archive, "graduate", { try: tryN, draft: outPath, sd_upper: sd.upper, sd_pooled: sd.pooled, df: sd.df, needed: size.needed, mdd: size.mdd, dev_looks: s.looks, keeps: s.keeps }, deps.now?.());
  deps.out("wrote " + outPath + ": " + size.needed + " held-out tasks needed, MDD " + size.mdd.toFixed(3) + " at SD " + sd.upper.toFixed(3));
  return 0;
}

/** Ends a loop with a verdict line for the Captain. */
export function closeLoop(dir: string, reason: string, deps: LoopDeps): number {
  return locked(dir, deps, () => closeLocked(dir, reason, deps));
}

function closeLocked(dir: string, reason: string, deps: LoopDeps): number {
  const s = load(dir, deps);
  if (typeof s === "number") return s;
  if (s.closed) return fail(deps, "E_LOOP_CLOSED", "loop " + s.config.loop_id + " is already closed");
  if (!reason.trim()) return fail(deps, "E_USAGE", "--reason needs the verdict in words");
  const tries = s.rows.filter((r) => r.kind === "plan" && r.aa !== true).length;
  const verdict = "loop " + s.config.loop_id + " closed after " + tries + " tries (" + s.keeps + " kept, " + s.looks + " looks at the dev slice); best " + s.best + (s.best === s.config.skill.base_sha ? " (the base)" : "") + ": " + reason.trim();
  appendLog(loopPaths(dir).log, loopPaths(dir).archive, "close", { reason: reason.trim(), verdict, best: s.best, tries, keeps: s.keeps, dev_looks: s.looks }, deps.now?.());
  deps.out(verdict);
  return 0;
}

export interface HillclimbTryArgs {
  /** Standard workbench try arguments (skill_sha, plan, optional next_action, override, dry_run). */
  tryArgs: TryArgs;
  /** Locked ~30% holdout split or lock matching loop.json's hillclimb.split_seed and holdout_fraction. */
  holdoutLock: HoldoutSplitLock | HoldoutSplitResult;
  /** Unique idempotent step identifier (defaults to try-<n>-<sha12>). */
  stepId?: string;
  /** Single-knob diff summary for candidate tries (required when try >= 1). */
  diffSummary?: DiffSummary;
  /** Optional unified diff text screened pre-eval against forbiddenLiterals. */
  diffText?: string;
  /** Optional forbidden task literals screened out of diffText before spending. */
  forbiddenLiterals?: readonly string[];
  /** Incumbent best metrics for multi-metric auto-revert (required when try >= 1). */
  best?: HillclimbMetrics;
  /** Extracts candidate HillclimbMetrics from the try's completed result row (required when try >= 1). */
  extractMetrics?: (resultRow: LogRow) => HillclimbMetrics;
  /** Optional explicit overnight budget JSON path (defaults to <dir>/hillclimb-budget.json). */
  budgetPath?: string;
  /** Optional additional safety/VM reserve USD for this step (default 0). */
  reserveUsd?: number;
  /** Optional opt-out from strict dev-unit membership check (defaults to true, fail-closed). */
  requireKnownDevUnits?: boolean;
  /** Optional immutable grader lock configuration (merges fail-closed with loop.json hillclimb.grader_lock). */
  graderLock?: GraderLockConfig;
  /** Optional verifier runner override for keyless tests (defaults to spawning gstack-eval-plan). */
  graderLockExec?: GraderLockExec;
}

export interface HillclimbTryOutcome {
  exit: number;
  stepId: string;
  budgetPath: string;
  budget?: OvernightBudgetState;
  guarded?: GuardedHillclimbStepResult;
  graderLock?: VerifiedGraderLock;
  error?: string;
}

/**
 * Executes a workbench try under full persistent R149 hill-climber enforcement (runGuardedHillclimbStep):
 * verifies the loop's hillclimb policy and locked holdout digests, charges baseline seeding (try 0) and
 * candidate steps (try >= 1) against the persistent <=$150 overnight budget ledger, enforces single-knob
 * diff discipline on candidates, and records a hash-chained correction row when multi-metric auto-revert
 * overturns a scalar keep.
 */
export async function runHillclimbTry(
  dir: string,
  args: HillclimbTryArgs,
  deps: LoopDeps,
): Promise<HillclimbTryOutcome> {
  const budgetPath = args.budgetPath ?? join(dir, "hillclimb-budget.json");
  const fallbackStepId = args.stepId ?? "try-pending-" + String(args.tryArgs.skill_sha ?? "").slice(0, 12);

  let release: (() => void) | null = null;
  if (existsSync(dir)) {
    try {
      release = lockLoop(dir);
    } catch (e) {
      if (e instanceof LockError) {
        fail(deps, e.code, e.message);
        return { exit: 2, stepId: fallbackStepId, budgetPath, error: e.message };
      }
      throw e;
    }
  }

  let stepId = fallbackStepId;
  try {
    const s = load(dir, deps);
    if (typeof s === "number") {
      return { exit: s, stepId, budgetPath, error: "could not load loop at " + dir };
    }
    const priorPlansForTry = s.rows.filter((r) => r.kind === "plan" && r.try === s.next.n).length;
    stepId =
      args.stepId ??
      "try-" + s.next.n + "-" + args.tryArgs.skill_sha.slice(0, 12) + (priorPlansForTry > 0 ? "-a" + (priorPlansForTry + 1) : "");
    if (!hasHillclimbBlock(s.config)) {
      const msg = "loop " + s.config.loop_id + " has no hillclimb policy block";
      fail(deps, "E_HILLCLIMB_GUARD", msg);
      return { exit: 2, stepId, budgetPath, error: msg };
    }
    const templatePolicy = parseHillclimbTemplate(s.config);
    const preErr = tryPreconditionError(s, args.tryArgs);
    if (preErr) {
      fail(deps, preErr.code, preErr.message);
      return { exit: 2, stepId, budgetPath, error: preErr.message };
    }

    const lock: HoldoutSplitLock = "lock" in args.holdoutLock ? args.holdoutLock.lock : args.holdoutLock;
    const requireKnownDevUnits = args.requireKnownDevUnits ?? true;
    assertHoldoutUntouched(s.config.dev_slice.tasks, lock, { requireKnownDevUnits });
    const expectedSeedSha = sha256Hex(templatePolicy.split_seed);
    if (lock.seed_sha256 !== expectedSeedSha) {
      throw new HillclimbGuardError("holdout lock seed_sha256 does not match templatePolicy.split_seed");
    }
    if (Math.abs(lock.holdout_fraction - templatePolicy.holdout_fraction) > 1e-12) {
      throw new HillclimbGuardError(
        "holdout lock fraction (" +
          lock.holdout_fraction +
          ") does not match templatePolicy.holdout_fraction (" +
          templatePolicy.holdout_fraction +
          ")",
      );
    }
    const loopHeldoutDigests = [...s.config.heldout_slice.task_digests].sort();
    const lockHeldoutDigests = [...lock.holdout_unit_digests].sort();
    if (
      s.config.heldout_slice.tasks !== lock.holdout_count ||
      loopHeldoutDigests.length !== lockHeldoutDigests.length ||
      loopHeldoutDigests.some((d, idx) => d !== lockHeldoutDigests[idx])
    ) {
      throw new HillclimbGuardError("loop heldout_slice digests do not match locked holdout split");
    }

    const paths = loopPaths(dir);
    const effectiveGraderLock = mergeGraderLockConfig(templatePolicy.grader_lock, args.graderLock, deps.root);
    if (effectiveGraderLock && s.config.grader.kind !== "command") {
      throw new GraderLockError(
        "grader_lock requires a command grader whose script is covered by the lock manifest; loop configures native grader " +
          s.config.grader.id,
      );
    }
    const tryCapMicros = Math.round(s.config.per_try_cap_usd * 1_000_000);
    let stepWorstMicros = s.next.aa
      ? (s.frozen.seeding_worst_micros ?? s.frozen.try_worst_micros)
      : s.frozen.try_worst_micros;
    if (!s.next.aa && stepWorstMicros < tryCapMicros) {
      try {
        const probeRunner = resolveRunner(s.config, deps);
        const nonCandidateRoles = (s.config.arms as ArmRole[]).filter((r) => r !== "candidate");
        const anyUncached = s.config.models.some((m) =>
          nonCandidateRoles.some((role) => {
            const sha = role === "best" ? s.best : null;
            const k = armKey(probeRunner, m, { role, sha }, s.frozen.dev_slice_digest, s.config.trials_per_task);
            return !readCachedArm(paths.cache, k);
          }),
        );
        if (anyUncached) stepWorstMicros = tryCapMicros;
      } catch {
        stepWorstMicros = tryCapMicros;
      }
    }
    const perArmTry0 =
      s.next.aa && s.frozen.baseline_seeding === "per-arm" && s.frozen.seeding_worst_micros !== undefined;
    const seedingFloorMicros = Math.max(
      s.frozen.try_worst_micros,
      s.frozen.seeding_expected_micros ?? 0,
      perArmTry0 ? perArmSeedingAdmissionFloorMicros(s.config) : 0,
    );
    const reserveUsd = args.reserveUsd ?? 0;
    const stepWorstUsd = stepWorstMicros / 1_000_000;
    const stepBudget = { worstCaseUsd: stepWorstUsd, reserveUsd };

    if (args.tryArgs.dry_run) {
      if (!s.next.aa) {
        if (!args.diffSummary) throw new HillclimbGuardError("candidate hillclimb try requires diffSummary");
        checkSingleKnobDiff(args.diffSummary, toSingleKnobOptions(templatePolicy));
      }
      const currentBudget = loadOvernightBudget(budgetPath, templatePolicy.overnight_cap_usd);
      if (currentBudget.holdoutLockSha256 && currentBudget.holdoutLockSha256 !== lock.lock_sha256) {
        throw new HillclimbGuardError(
          "holdout lock changed mid-run: pinned " + currentBudget.holdoutLockSha256 + ", got " + lock.lock_sha256,
        );
      }
      const dryBudget = perArmTry0
        ? {
            worstCaseUsd:
              resolveTry0PerArmBudget(currentBudget, stepWorstMicros, seedingFloorMicros, reserveUsd).worstCaseMicros /
              1_000_000,
            reserveUsd,
          }
        : stepBudget;
      assertOvernightBudget(currentBudget, dryBudget);
      const dryExit = await runTryLocked(dir, args.tryArgs, deps, true);
      return { exit: dryExit, stepId, budgetPath, budget: currentBudget };
    }

    const rowsBeforeCount = s.rows.length;
    const reconcileFailedReservation = (): OvernightBudgetState | undefined => {
      const rowsAfter = readLog(paths.log, paths.archive);
      const added = rowsAfter.slice(rowsBeforeCount);
      const hasPlanOrOutcome = added.some((r) => r.kind === "plan" || r.kind === "result" || r.kind === "incomplete");
      if (!hasPlanOrOutcome) {
        // Refused pre-spend before writing a plan row or starting any session: release cleanly for retry.
        return withBudgetLock(budgetPath, () => {
          const current = loadOvernightBudget(budgetPath, templatePolicy.overnight_cap_usd);
          if (!Object.hasOwn(current.reservations ?? {}, stepId)) return current;
          const next = releaseOvernightReservation(current, stepId);
          saveOvernightBudget(budgetPath, next);
          return next;
        });
      }
      const outcomeRow = [...added]
        .reverse()
        .find((r) => (r.kind === "result" || r.kind === "incomplete") && r.try === s.next.n);
      const leases =
        (outcomeRow?.leases as Array<{ held?: boolean; spent_micros?: number | null; unknown_micros?: number | null }> | undefined) ??
        [];
      const spendKnown =
        outcomeRow !== undefined &&
        typeof outcomeRow.paid_micros === "number" &&
        leases.every((l) => l.held !== true && typeof l.spent_micros === "number" && l.unknown_micros === 0) &&
        leases.reduce((sum, l) => sum + l.spent_micros!, 0) === outcomeRow.paid_micros;
      if (spendKnown) {
        const knownUsd = (outcomeRow!.paid_micros as number) / 1_000_000;
        return withBudgetLock(budgetPath, () => {
          const current = loadOvernightBudget(budgetPath, templatePolicy.overnight_cap_usd);
          if (!Object.hasOwn(current.reservations ?? {}, stepId)) return current;
          const next = settleOvernightStep(current, stepId, knownUsd, { allowOverrun: true });
          saveOvernightBudget(budgetPath, next);
          return next;
        });
      }
      // Unsettled/held lease or crash without outcome row: keep full reservation held fail-closed on disk.
      return undefined;
    };

    const execution = loopExecutionKind(s.config);
    const effectiveBudgetCapUsd = Math.max(
      templatePolicy.overnight_cap_usd,
      s.config.per_try_cap_usd,
      stepBudget.worstCaseUsd + (stepBudget.reserveUsd ?? 0),
    );

    if (s.next.aa) {
      const verifiedGraderLock = effectiveGraderLock
        ? verifyGraderLock(effectiveGraderLock, { exec: args.graderLockExec, cwd: deps.root })
        : undefined;
      const lockedGrader = verifiedGraderLock
        ? bindLockedCommandGrader(s.config.grader, verifiedGraderLock, deps.root)
        : undefined;
      let try0RunCapMicros: number | undefined;
      withBudgetLock(budgetPath, () => {
        const loaded = loadOvernightBudget(budgetPath, templatePolicy.overnight_cap_usd);
        if (loaded.holdoutLockSha256 && loaded.holdoutLockSha256 !== lock.lock_sha256) {
          throw new HillclimbGuardError(
            "holdout lock changed mid-run: pinned " + loaded.holdoutLockSha256 + ", got " + lock.lock_sha256,
          );
        }
        if (loaded.graderLockSha256) {
          if (!verifiedGraderLock) {
            throw new GraderLockError(
              "grader lock was pinned at " + loaded.graderLockSha256 + " and cannot be omitted mid-run",
            );
          }
          if (loaded.graderLockSha256 !== verifiedGraderLock.lock_sha256) {
            throw new GraderLockError(
              "grader lock changed mid-run: pinned " + loaded.graderLockSha256 + ", got " + verifiedGraderLock.lock_sha256,
            );
          }
        }
        const pinned: OvernightBudgetState = {
          ...loaded,
          holdoutLockSha256: loaded.holdoutLockSha256 ?? lock.lock_sha256,
          ...(loaded.graderLockSha256 || verifiedGraderLock
            ? { graderLockSha256: loaded.graderLockSha256 ?? verifiedGraderLock!.lock_sha256 }
            : {}),
        };
        const try0Resolved = perArmTry0
          ? resolveTry0PerArmBudget(pinned, stepWorstMicros, seedingFloorMicros, reserveUsd)
          : { worstCaseMicros: stepWorstMicros, runCapMicros: undefined };
        try0RunCapMicros = try0Resolved.runCapMicros;
        const reserved = reserveOvernightStep(pinned, stepId, {
          worstCaseUsd: try0Resolved.worstCaseMicros / 1_000_000,
          reserveUsd,
        });
        saveOvernightBudget(budgetPath, reserved);
      });

      let try0Proof: PreflightGateProof | null = null;
      if (shouldEnforcePreflightGate({ execution, budgetCapUsd: effectiveBudgetCapUsd })) {
        let gate: Awaited<ReturnType<typeof runPreflightGate>>;
        try {
          const targets = loopPreflightTargets(s.config, deps.root);
          gate = await runPreflightGate({
            providers: targets.providers,
            targets: targets.targets,
            models: targets.models,
            providerPins: targets.providerPins,
            env: deps.env,
            fetchImpl: deps.preflightFetch,
            selftest: deps.preflightSelftest,
          });
        } catch (e) {
          try {
            reconcileFailedReservation();
          } catch {
            // Preserve the primary preflight error if reservation reconciliation also fails.
          }
          throw e;
        }
        if (!gate.ok) {
          const reconciled = reconcileFailedReservation();
          const code = gate.code ?? "E_PREFLIGHT_GATE";
          const reason = gate.reason ?? "pre-fleet gate refused";
          fail(deps, code, reason);
          return {
            exit: 2,
            stepId,
            budgetPath,
            ...(reconciled ? { budget: reconciled } : {}),
            ...(verifiedGraderLock ? { graderLock: verifiedGraderLock } : {}),
            error: code + " " + reason,
          };
        }
        try0Proof = gate.proof;
      }

      let tryExit: number;
      try {
        tryExit = await runTryLocked(dir, args.tryArgs, deps, true, undefined, lockedGrader, try0Proof, try0RunCapMicros);
      } catch (e) {
        try {
          reconcileFailedReservation();
        } catch {
          // Preserve the primary try error if reservation reconciliation also fails.
        }
        throw e;
      }
      if (tryExit !== 0) {
        const reconciled = reconcileFailedReservation();
        return {
          exit: tryExit,
          stepId,
          budgetPath,
          ...(reconciled ? { budget: reconciled } : {}),
          ...(verifiedGraderLock ? { graderLock: verifiedGraderLock } : {}),
          error: "baseline seeding try 0 exited " + tryExit,
        };
      }

      const rowsAfter = readLog(paths.log, paths.archive);
      const resultRow = [...rowsAfter].reverse().find((r) => r.kind === "result" && r.try === s.next.n);
      if (!resultRow) {
        reconcileFailedReservation();
        throw new HillclimbGuardError("baseline seeding try 0 completed without writing a result row");
      }
      const actualUsd = ((resultRow.paid_micros as number | undefined) ?? 0) / 1_000_000;
      let overrunMessage: string | null = null;
      const settled = withBudgetLock(budgetPath, () => {
        const current = loadOvernightBudget(budgetPath, templatePolicy.overnight_cap_usd);
        const next = settleOvernightStep(current, stepId, actualUsd, { allowOverrun: true });
        saveOvernightBudget(budgetPath, next);
        if (Math.round((next.spentUsd + next.activeReservedUsd) * 1_000_000) > Math.round(next.capUsd * 1_000_000)) {
          overrunMessage =
            "settled overnight spend plus remaining reservations ($" +
            (next.spentUsd + next.activeReservedUsd).toFixed(2) +
            ") exceeded the $" +
            next.capUsd.toFixed(2) +
            " overnight cap (recorded on disk; further steps blocked)";
        }
        return next;
      });
      if (overrunMessage) throw new HillclimbGuardError(overrunMessage);
      deps.out("hillclimb " + stepId + ": baseline_seeded (spent $" + settled.spentUsd.toFixed(2) + "/$" + settled.capUsd.toFixed(2) + ")");
      return {
        exit: 0,
        stepId,
        budgetPath,
        budget: settled,
        ...(verifiedGraderLock ? { graderLock: verifiedGraderLock } : {}),
      };
    }

    if (!args.diffSummary) throw new HillclimbGuardError("candidate hillclimb try requires diffSummary");
    if (!args.best) throw new HillclimbGuardError("candidate hillclimb try requires incumbent best metrics");
    if (!args.extractMetrics) throw new HillclimbGuardError("candidate hillclimb try requires extractMetrics callback");

    let resultRow: LogRow | null = null;
    let tryExitLogged = false;
    let executeEntered = false;
    let lockedGrader: BoundLockedGrader | undefined;
    let tryGateProof: PreflightGateProof | null = null;
    const hillclimbCapture: HillclimbTryCapture = {};
    let guarded: GuardedHillclimbStepResult;
    try {
      guarded = await runGuardedHillclimbStep({
        budgetPath,
        stepId,
        stepBudget,
        templatePolicy,
        usedUnitIds: s.config.dev_slice.tasks,
        holdoutLock: lock,
        requireKnownDevUnits,
        diffSummary: args.diffSummary,
        ...(args.diffText !== undefined ? { diffText: args.diffText } : {}),
        ...(args.forbiddenLiterals !== undefined ? { forbiddenLiterals: args.forbiddenLiterals } : {}),
        best: args.best,
        execution,
        budgetCapUsd: s.config.per_try_cap_usd,
        ...(shouldEnforcePreflightGate({ execution, budgetCapUsd: effectiveBudgetCapUsd })
          ? (() => {
              const targets = loopPreflightTargets(s.config, deps.root);
              return {
                providers: targets.providers,
                preflightTargets: targets.targets,
                probeModels: targets.models,
                providerPins: targets.providerPins,
              };
            })()
          : {}),
        env: deps.env,
        preflightFetch: deps.preflightFetch,
        preflightSelftest: deps.preflightSelftest,
        ...(effectiveGraderLock ? { graderLock: effectiveGraderLock } : {}),
        ...(args.graderLockExec ? { graderLockExec: args.graderLockExec } : {}),
        graderLockCwd: deps.root,
        onGraderLockVerified: (verified) => {
          lockedGrader = bindLockedCommandGrader(s.config.grader, verified, deps.root);
        },
        onPreflightGatePassed: (gateReport) => {
          tryGateProof = gateReport.proof;
        },
        execute: async () => {
          executeEntered = true;
          const tryExit = await runTryLocked(dir, args.tryArgs, deps, true, hillclimbCapture, lockedGrader, tryGateProof);
          if (tryExit !== 0) {
            tryExitLogged = true;
            throw new Stop("E_TRY_INCOMPLETE", tryExit === 10 ? 10 : 2, "try " + s.next.n + " exited " + tryExit);
          }
          const rowsAfter = readLog(paths.log, paths.archive);
          const found = [...rowsAfter].reverse().find((r) => r.kind === "result" && r.try === s.next.n) ?? null;
          if (!found) {
            throw new Stop("E_TRY_INCOMPLETE", 2, "try " + s.next.n + " completed without writing a result row");
          }
          resultRow = found;
          const actualUsd = ((found.paid_micros as number | undefined) ?? 0) / 1_000_000;
          const candidate = args.extractMetrics!(found);
          return { candidate, actualUsd };
        },
      });
    } catch (e) {
      const reconciled = executeEntered ? reconcileFailedReservation() : undefined;
      if (resultRow && (resultRow as LogRow).outcome === "keep") {
        appendLog(
          paths.log,
          paths.archive,
          "correction",
          {
            supersedes_seq: (resultRow as LogRow).seq,
            try: s.next.n,
            step_id: stepId,
            hillclimb_action: "error",
            reverted_sha: args.tryArgs.skill_sha,
            best_after: s.best,
            reason: "hillclimb evaluation failed (fail-closed): " + ((e as Error)?.message ?? String(e)),
            ...(reconciled
              ? { overnight_spent_usd: reconciled.spentUsd, overnight_cap_usd: reconciled.capUsd }
              : {}),
          },
          deps.now?.(),
        );
      }
      if (e instanceof Stop) {
        if (!tryExitLogged) fail(deps, e.code, e.message, e.exit);
        return {
          exit: e.exit,
          stepId,
          budgetPath,
          ...(reconciled ? { budget: reconciled } : {}),
          error: e.message,
        };
      }
      throw e;
    }

    const compareOutcome = String((resultRow as LogRow | null)?.outcome ?? "unknown");
    const effectiveDecision: HillclimbDecision =
      compareOutcome === "keep"
        ? guarded.decision
        : {
            action: "revert",
            reasons:
              guarded.decision.action === "keep"
                ? ["workbench compare outcome was " + compareOutcome + " (not keep); candidate not promoted"]
                : ["workbench compare outcome was " + compareOutcome + " (not keep)", ...guarded.decision.reasons],
            deltas: guarded.decision.deltas,
          };
    const effectiveGuarded: GuardedHillclimbStepResult = {
      ...guarded,
      decision: effectiveDecision,
    };

    if (resultRow && compareOutcome === "keep") {
      if (effectiveGuarded.decision.action === "keep") {
        hillclimbCapture.promoteCandidateToBest?.();
        appendLog(
          paths.log,
          paths.archive,
          "correction",
          {
            supersedes_seq: (resultRow as LogRow).seq,
            try: s.next.n,
            step_id: stepId,
            hillclimb_action: "keep",
            kept_sha: args.tryArgs.skill_sha,
            best_after: args.tryArgs.skill_sha,
            reason: "hillclimb guard accepted: " + effectiveGuarded.decision.reasons.join("; "),
            reasons: effectiveGuarded.decision.reasons,
            deltas: effectiveGuarded.decision.deltas,
            overnight_spent_usd: effectiveGuarded.budget.spentUsd,
            overnight_cap_usd: effectiveGuarded.budget.capUsd,
          },
          deps.now?.(),
        );
      } else {
        appendLog(
          paths.log,
          paths.archive,
          "correction",
          {
            supersedes_seq: (resultRow as LogRow).seq,
            try: s.next.n,
            step_id: stepId,
            hillclimb_action: "revert",
            reverted_sha: args.tryArgs.skill_sha,
            best_after: s.best,
            reason: "hillclimb auto-revert: " + effectiveGuarded.decision.reasons.join("; "),
            reasons: effectiveGuarded.decision.reasons,
            deltas: effectiveGuarded.decision.deltas,
            overnight_spent_usd: effectiveGuarded.budget.spentUsd,
            overnight_cap_usd: effectiveGuarded.budget.capUsd,
          },
          deps.now?.(),
        );
      }
    }

    deps.out(
      "hillclimb " +
        stepId +
        ": " +
        effectiveGuarded.decision.action +
        " (spent $" +
        effectiveGuarded.budget.spentUsd.toFixed(2) +
        "/$" +
        effectiveGuarded.budget.capUsd.toFixed(2) +
        "): " +
        effectiveGuarded.decision.reasons.join("; "),
    );
    return {
      exit: 0,
      stepId,
      budgetPath,
      budget: effectiveGuarded.budget,
      guarded: effectiveGuarded,
      ...(effectiveGuarded.graderLock ? { graderLock: effectiveGuarded.graderLock } : {}),
    };
  } catch (e) {
    if (e instanceof HillclimbGuardError || e instanceof GraderLockError) {
      fail(deps, e.code, e.reason);
      return { exit: 2, stepId, budgetPath, error: e.message };
    }
    if (e instanceof PreflightGateError) {
      fail(deps, e.code, e.report.reason ?? e.message);
      return { exit: 2, stepId, budgetPath, error: e.message };
    }
    if (e instanceof Stop) {
      return { exit: e.exit, stepId, budgetPath, error: e.message };
    }
    throw e;
  } finally {
    release?.();
  }
}
