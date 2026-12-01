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
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { canonical, judgeKey, sessionKey, SESSION_KEY_PARTS, type SessionKey, type SessionKeyInput } from "../trial/cache.ts";
import { removeTree } from "../trial/cleanup.ts";
import { capStopFile, sessionDir, type ReviewEntry } from "../trial/review/run.ts";
import { loadSuite, resolveUnit, SUITES_DIR } from "../../lanes/review-noloss/suite.ts";
import type { SessionImage } from "../../lanes/outcome-skills/statemachines/image.ts";
import { readUnit, type SmUnit } from "../../lanes/outcome-skills/statemachines/unit.ts";
import { h2hLimits, h2hModel } from "../../lanes/outcome-skills/h2h/sessions/driver.ts";
import { exposure, PASSIVE_EXPOSURE_MARKERS, readEvents, readStrictExposure, SESSION_HOME } from "../../lanes/outcome-skills/h2h/sessions/exposure.ts";
import type { Entry, Exposure, H2hArm, H2hScore, H2hSession, H2hUnit, Outcome as H2hOutcome } from "../../lanes/outcome-skills/h2h/types.ts";
import { CAP_STOP_EXIT } from "../runner/spend.ts";
import type { L1SessionRow, TrialRecord } from "../types.ts";
import type { MeterRoute, SpendLease } from "../runner/spend.ts";
import { DEADLINE_GRACE_MS, L1_VM_LEAD_S, l1VmMicros, type ArmRole, type ExposureConfig, type GraderConfig, type H2hRunnerConfig, type L1RunnerConfig, type LoopConfig, type ReviewUnitsRunnerConfig } from "./loop.ts";

/** Failures counted apart from scores (R38, R95): a provider safety stop is its own outcome, never a model failure. */
export type FailureClass = "safety_stop" | "timeout" | "upstream" | "cap_stop" | "arm_failure" | "contaminated";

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
const suitePath = (suite: string, root: string) => (/^[a-z0-9][a-z0-9-]*$/.test(suite) ? join(SUITES_DIR, suite + ".json") : resolve(root, suite));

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
export function reviewFailure(r: Pick<TrialRecord, "termination" | "provider_stop">): FailureClass | null {
  const t = r.termination;
  if (r.provider_stop?.class === "filtered") return "safety_stop";
  switch (t.kind) {
    case "completed":
    case "turn_cap":
      return null;
    case "timeout":
      return "timeout";
    case "cap_stop":
    case "allowance_stop":
      return "cap_stop";
    case "arm_failure":
      return t.failure === "refusal" ? "safety_stop" : "arm_failure";
    default:
      return "upstream";
  }
}

/**
 * Every entry of a review-units journal (cells.ndjson), in order, repeated cells kept. readReviewJournal merges a repeated
 * cell into its last entry, which would hide a duplicate cell from the smoke's and the grid's one-session-per-cell checks.
 */
function journalEntries(out: string): ReviewEntry[] {
  const file = join(out, "cells.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as ReviewEntry];
    } catch {
      return [];
    }
  });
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
  const argvFor = (req: ArmRequest, host: string, models: string[]) => [
    "bun", join(o.root, "bin", "gstack-evals"), "review-units",
    "--host", host,
    ...(host === "codex" && r.codex_arms ? ["--codex-arms", codexFile(req, host)] : []),
    "--suite", r.suite,
    "--units", ...req.tasks,
    "--arms", ...req.arms.map((a) => (a.sha === null ? "none" : armName(a) + "=" + armRef(c, a.sha))),
    "--models", ...models,
    "--source", ...r.sources,
    ...(r.tests?.length ? ["--test", ...r.tests] : []),
    ...(host === "claude" && r.voice !== true ? ["--no-voice"] : []),
    "--allow-coverage-gaps",
    "--no-retain-trees",
    "--queue-reservations",
    ...(r.sealed_root ? ["--sealed-root", r.sealed_root] : []),
    "--passes", String(req.trials),
    "--timeout", String(r.timeout_s),
    "--allowance", String(req.allowance_usd),
    "--lease", req.lease.lease_id,
    "--ledger", req.ledger,
    "--record", req.record,
    "--out", join(req.dir, "review-units-" + host),
  ];
  return {
    kind: "review-units",
    pins: (m) => ({ fixture_tree: { suite: r.suite, suite_sha256: suiteSha(r.suite, o.root, r.sealed_root), units: r.units, ...(r.tests?.length ? { tests: [...r.tests] } : {}) }, verifier: r.evals_sha, image_digest: null, recipe: r.evals_sha, host_version: m.host === "codex" ? { host: m.host, codex_arms_sha256: r.codex_arms ? fileSha(resolve(o.root, r.codex_arms)) : null } : r.voice === true ? { host: m.host, voice: true } : m.host, adapter_sha256: r.evals_sha, isolation: "docker", timeout_s: r.timeout_s, env_values: null, policy: null }),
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
      const refs = c.dev_slice.tasks.map((t) => ({ t, ...resolveUnit(loaded.suite, t) })).filter((x) => x.unit?.id !== x.t);
      if (refs.length) return "dev_slice names " + refs.length + " unit(s) by something other than their full unit id, and review-units reports sessions by full id, so the grid check would fail after spending: " + refs.slice(0, 5).map((x) => JSON.stringify(x.t) + (x.unit ? " is " + x.unit.id : ": " + x.problem)).join("; ") + "; write each dev task as its full id";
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
        const journal = journalEntries(out);
        if (code !== 0) throw new (code === CAP_STOP_EXIT || existsSync(capStopFile(out)) ? RunnerCapStop : Error)("review-units exited " + code + (journal.length ? " after journaling " + journal.length + " session(s); a stopped grid is incomplete, and its outputs stay in " + out : " with no session journaled") + "; see " + log);
        const unitsFile = join(out, "units.json");
        const taskDir = new Map(existsSync(unitsFile) ? (JSON.parse(readFileSync(unitsFile, "utf8")) as { units: { id: string; task: string }[] }).units.map((u) => [u.id, u.task]) : []);
        for (const e of journal) {
          const role = e.cell.arm as ArmRole;
          const failure = reviewFailure(e.record);
          const task = taskDir.get(e.cell.unit);
          const transcript = task === undefined ? null : join(sessionDir(out, e.cell.model, e.cell.arm, task, e.cell.pass), "host", "transcript.ndjson");
          const kept = transcript !== null && existsSync(transcript) ? transcript : null;
          const refused = e.cost?.refused ?? 0;
          const kind = (e.parse as { kind?: string } | undefined)?.kind;
          const gap = kind === "malformed" || kind === "incomplete" ? kind : null;
          sessions.push({ model: e.cell.model, arm: role, task: e.cell.unit, trial: e.cell.pass, value: failure === null || failure === "arm_failure" ? (e.record.check === null ? null : e.record.check ? 1 : 0) : null, failure, opened: e.record.opened, procedure: null, transcript: kept, ...(refused > 0 ? { refused } : {}), ...(gap ? { gap } : {}), files: [join(out, "cells.ndjson"), ...(existsSync(unitsFile) ? [unitsFile] : []), ...(kept ? [kept] : [])] });
        }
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
  const cell = (s: { model: string; arm: string; task: string; trial: number }) => s.model + " " + s.arm + " " + s.task + " trial " + s.trial;
  const planned = new Set(models.flatMap((m) => arms.map((role) => cell({ model: m.id, arm: role, task, trial: 1 }))));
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
    ...sessions.filter((s) => !planned.has(cell(s))).map((s) => cell(s) + " is a session the smoke did not plan"),
  ];
}

/** launch.sh's exit when its own ledger service did not bind the ledger port, which it checks after the probe above. */
export const LAUNCH_UNBOUND_EXIT = 8;

export function l1Runner(c: LoopConfig & { runner: L1RunnerConfig }, o: { root: string; exec?: Exec; env?: Record<string, string | undefined>; checkout?: Checkout; portTaken?: (host: string, port: string) => boolean | null }): ArmRunner {
  const r = c.runner;
  const exec = o.exec ?? execLogged;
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

function hostClaudeProblem(armHomes: string | undefined, root: string): string | null {
  if (!armHomes) return null;
  const home = resolve(homedir());
  const expanded = armHomes === "~" ? home : armHomes.startsWith("~/") ? join(home, armHomes.slice(2)) : armHomes;
  const resolved = resolve(root, expanded);
  const claude = join(home, ".claude");
  if (resolved === home || resolved === claude || resolved.startsWith(claude + sep)) return "runner.arm_homes (" + resolved + ") must be an isolated directory and must never touch host ~/.claude";
  return null;
}

/** Classifies an h2h session's termination and score gap into the workbench's failure classes.
 *  limit_allowance stops a single session at its per-session dollar allowance and is scored normally by h2h score;
 *  only ledger cap_stop (or score gap CAP_STOP) maps to cap_stop. */
export function h2hFailure(s: Pick<H2hSession, "end" | "gap">, score?: Pick<H2hScore, "outcome" | "gap"> | null): FailureClass | null {
  if (s.end === "cap_stop" || score?.gap === "CAP_STOP") return "cap_stop";
  if (s.end === "limit_wall") return "timeout";
  if (s.end === "safety_stop") return "safety_stop";
  if (s.end === "upstream" || s.end === "infra" || s.gap !== null) return "upstream";
  if (score && score.outcome === null && score.gap !== null) return "upstream";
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
  /** Optional explicit transcript path(s); when omitted, sdk-messages.jsonl, claude-session.jsonl, and session.transcript under out_dir are checked. */
  transcript?: string | string[] | null;
  files?: string[];
}

export type H2hRunCell = (cell: H2hCellInput) => Promise<H2hCellOutput>;

const h2hCellSlug = (model: string, role: ArmRole, task: string, trial: number) =>
  [model, role, task, "t" + trial].map((p) => p.replace(/[^A-Za-z0-9_.-]+/g, "_")).join("__");

function resolveH2hExposure(o: {
  role: ArmRole;
  h2hArm: H2hArm;
  entry: Entry;
  strict: boolean;
  transcriptFiles: string[];
  fallback: Exposure | null;
  skillName: string;
  prompt: string;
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
      ? readStrictExposure(o.h2hArm, o.entry, o.transcriptFiles, { skill, prompt: o.prompt })
      : exposure(o.h2hArm, o.entry, readEvents(o.transcriptFiles));
    return { opened: e.loaded, procedure: e.procedure, markers: e.markers };
  }
  if (!o.fallback) return { opened: false, procedure: false, markers: [] };
  if (!o.strict) return { opened: o.fallback.loaded, procedure: o.fallback.procedure, markers: o.fallback.markers };
  const active = o.fallback.markers.filter((m) => !PASSIVE_EXPOSURE_MARKERS.has(m));
  return active.length > 0 ? { opened: o.fallback.loaded, procedure: o.fallback.procedure, markers: active } : { opened: false, procedure: false, markers: [] };
}

function h2hTranscriptFiles(runDir: string, outDir: string, session: H2hSession, explicit?: string | string[] | null): string[] {
  const candidates: string[] = [];
  if (typeof explicit === "string") candidates.push(explicit);
  else if (Array.isArray(explicit)) candidates.push(...explicit);
  for (const dir of [runDir, outDir]) {
    for (const name of ["sdk-messages.jsonl", "claude-session.jsonl"]) candidates.push(join(dir, name));
    if (session.transcript && !isAbsolute(session.transcript) && !session.transcript.split(/[\\/]/).includes("..")) {
      const rel = resolve(dir, session.transcript);
      if (rel.startsWith(resolve(dir) + sep)) candidates.push(rel);
    }
  }
  return [...new Set(candidates)].filter((p) => existsSync(p) && statSync(p).isFile());
}

function validEndpointUrl(raw: string | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.length > 0 && u.port !== "0";
  } catch {
    return false;
  }
}

function readUnitSessionImage(dir: string): SessionImage | null {
  const file = join(dir, "session-image.json");
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  try {
    const img = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionImage>;
    if (
      typeof img.tag === "string" && img.tag.length > 0 &&
      typeof img.image_id === "string" && img.image_id.length > 0 &&
      typeof img.runtime_id === "string" && img.runtime_id.length > 0 &&
      typeof img.volume === "string" && img.volume.length > 0 &&
      typeof img.commits === "number" && Number.isSafeInteger(img.commits) && img.commits >= 1 &&
      typeof img.head === "string" && img.head.length > 0
    ) {
      return {
        image_id: img.image_id,
        tag: img.tag,
        runtime_id: img.runtime_id,
        volume: img.volume,
        commits: img.commits,
        head: img.head,
        home: img.home === "qa" ? "qa" : "none",
        tree_patch_sha256: typeof img.tree_patch_sha256 === "string" ? img.tree_patch_sha256 : null,
        qa_home: img.qa_home ?? null,
        removed: Array.isArray(img.removed) ? img.removed : [],
      };
    }
    return null;
  } catch {
    return null;
  }
}

const ACTIVE_HOME_MARKERS = /^\.(?:claude\/skills\/|claude\/settings\.json$|codex\/skills\/|codex\/hooks\.json$|agents\/skills\/)/;

function verifyActiveArmHome(homeDir: string, skillName: string): { ok: true; sha256: string } | { ok: false; error: string } {
  if (!existsSync(homeDir) || !statSync(homeDir).isDirectory()) {
    return { ok: false, error: "active arm home " + homeDir + " does not exist or is not a directory" };
  }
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
        h.update("L\0" + rel + "\0");
      }
    }
  };
  walk(homeDir, "");
  const hasSkillOrHook = files.some((f) => f === ".claude/skills/" + skillName + "/SKILL.md" || ACTIVE_HOME_MARKERS.test(f));
  if (!files.length || !hasSkillOrHook) {
    return { ok: false, error: "active arm home " + homeDir + " has no installed skill or hook artifacts (refusing to run an empty home under a pinned arm SHA)" };
  }
  return { ok: true, sha256: h.digest("hex") };
}

function validCostMicros(session: H2hSession, label: string): number {
  if (typeof session.cost_usd !== "number" || !Number.isFinite(session.cost_usd) || session.cost_usd < 0) {
    throw new Error("h2h session " + label + " reported invalid cost_usd " + String(session.cost_usd));
  }
  return Math.round(session.cost_usd * 1_000_000);
}

interface H2hLedgerRow {
  kind?: string;
  id?: string;
  usd_micros?: number;
}

function readL1Rows(ledger: string): H2hLedgerRow[] {
  if (!existsSync(ledger)) return [];
  const rows: H2hLedgerRow[] = [];
  for (const line of readFileSync(ledger, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as H2hLedgerRow);
    } catch {}
  }
  return rows;
}

function isVmRowId(id: string, loopId: string): boolean {
  const prefix = loopId + "-";
  return id.startsWith(prefix) && /^vm(-\d+)?$/.test(id.slice(prefix.length));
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
  let error: unknown = null;
  let hasError = false;
  const worker = async () => {
    while (!hasError) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (e) {
        if (!hasError) {
          hasError = true;
          error = e;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) }, worker));
  if (hasError) throw error;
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
    const base = r.arm_homes ? resolve(o.root, r.arm_homes) : join(req.dir, "homes");
    return join(base, arm.role === "none" ? "none" : arm.role + "-" + (arm.sha ?? "none").slice(0, 12));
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

  const entryFor = (unitSet: H2hUnitSet, task: string): Entry => {
    const raw = unitSet.manifestUnits?.get(task)?.entry;
    return raw === "feature" || raw === "bug" ? raw : (r.default_entry ?? "bug");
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
        entry: entryFor(set, id),
        unit_json_sha256: unitJson ? fileSha(unitJson) : "invalid",
        issue_md_sha256: issueMd && existsSync(issueMd) ? fileSha(issueMd) : null,
        session_image_sha256: sessionImg && existsSync(sessionImg) ? fileSha(sessionImg) : null,
        image_ref: imageRef,
      };
    });
    return { manifest_sha256: set.manifestSha, units };
  };

  const plannedCells = (req: ArmRequest) => {
    const out: { index: number; cellId: string; model: LoopConfig["models"][number]; arm: { role: ArmRole; sha: string | null }; task: string; trial: number; outDir: string; runDir: string }[] = [];
    for (const model of req.models) {
      for (const arm of req.arms) {
        for (const task of req.tasks) {
          for (let trial = 1; trial <= req.trials; trial++) {
            const cellId = h2hCellSlug(model.id, arm.role, task, trial);
            const outDir = join(req.dir, "sessions", cellId);
            out.push({ index: out.length, cellId, model, arm, task, trial, outDir, runDir: join(outDir, "run") });
          }
        }
      }
    }
    return out;
  };

  const sessionRunArgv = (cell: { outDir: string; runDir: string; arm: { role: ArmRole; sha: string | null } }, req: ArmRequest, env: Record<string, string | undefined>) => [
    "bun", join(o.root, "bin", "gstack-evals"), "h2h", "session-run",
    "--plan", join(cell.outDir, "plan.json"),
    "--index", "0",
    "--unit", join(cell.outDir, "unit-input.json"),
    "--control", env.H2H_CONTROL ?? "<H2H_CONTROL>",
    "--proxy", env.H2H_PROXY ?? "<H2H_PROXY>",
    "--out", cell.runDir,
    "--home", armHomeDir(req, cell.arm),
    "--allowance", String(cellCap(req.allowance_usd)),
  ];

  const scoreArgv = (cell: { outDir: string; runDir: string }, unitDir: string) => [
    "bun", join(o.root, "bin", "gstack-evals"), "h2h", "score",
    "--session", join(cell.runDir, "session.json"),
    "--unit-dir", unitDir,
    "--out", join(cell.outDir, "score.json"),
  ];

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
          run_argv: r.run_argv ?? null,
          install_sha256: codeHash(H2H_INSTALL_FILES),
          default_entry: r.default_entry ?? "bug",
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
      const homeErr = hostClaudeProblem(r.arm_homes, o.root);
      if (homeErr) return homeErr;
      const loaded = loadH2hUnitSet(r.units_dir, o.root);
      if (!loaded.ok) return loaded.error;
      const { set } = loaded;
      const nativeMode = !r.run_argv && !o.runCell;
      const env = o.env ?? process.env;
      if (nativeMode) {
        if (!r.install_argv) {
          if (!r.arm_homes) return "h2h native per-cell mode requires runner.install_argv (or verified preinstalled homes under runner.arm_homes, or runner.run_argv) so active arms do not run with empty homes";
          const baseHome = join(resolve(o.root, r.arm_homes), "best-" + c.skill.base_sha.slice(0, 12));
          const v = verifyActiveArmHome(baseHome, c.skill.name);
          if (!v.ok) return "h2h native per-cell mode without runner.install_argv failed arm-home verification: " + v.error;
        }
        const pinnedModel = h2hModel();
        const badModel = c.models.find((m) => m.host !== "claude" || m.id !== pinnedModel);
        if (badModel) return "h2h native session-run supports only Claude model " + pinnedModel + " (got " + badModel.id + " on host " + badModel.host + "); configure runner.run_argv for other models or Codex hosts";
        const cap = cellCap(c.session_allowance_usd);
        let limits: ReturnType<typeof h2hLimits>;
        try {
          limits = h2hLimits(cap);
        } catch (e) {
          return "h2h native session-run rejected per-session allowance $" + cap + ": " + (e as Error).message + "; configure runner.run_argv for bounded workbench allowances";
        }
        if (r.timeout_s > limits.wall_limit_sec) {
          return "h2h native session-run enforces prereg wall_limit_sec " + limits.wall_limit_sec + "s, which is shorter than runner.timeout_s " + r.timeout_s + "s; set runner.timeout_s <= " + limits.wall_limit_sec + " or configure runner.run_argv";
        }
        if (!validEndpointUrl(env.H2H_CONTROL) || !validEndpointUrl(env.H2H_PROXY)) {
          return "h2h native session-run requires valid non-zero HTTP(S) URLs in H2H_CONTROL and H2H_PROXY (or configure runner.run_argv)";
        }
      }
      const heldDigests = new Set(c.heldout_slice.task_digests);
      const checkUnit = (id: string, sliceLabel: string, checkHeldoutLeak: boolean, checkSessionImage: boolean): string | null => {
        const dir = resolveSafeUnitDir(set.baseDir, id);
        if (!dir) return sliceLabel + " names unsafe unit id " + JSON.stringify(id) + " (must not escape units_dir)";
        if (set.manifestUnits && !set.manifestUnits.has(id)) return sliceLabel + " names unit " + JSON.stringify(id) + " which is missing from unit manifest " + set.manifestPath;
        if (!existsSync(join(dir, "unit.json"))) return sliceLabel + " unit " + JSON.stringify(id) + " has no staged sm-unit.v1 directory at " + dir;
        let u: SmUnit;
        try {
          u = readUnit(dir);
        } catch (e) {
          return sliceLabel + " unit " + JSON.stringify(id) + " is invalid: " + (e as Error).message;
        }
        if (u.id !== id) return sliceLabel + " unit " + JSON.stringify(id) + " has mismatched unit.json id " + JSON.stringify(u.id);
        if (checkSessionImage && !readUnitSessionImage(dir)) {
          return sliceLabel + " unit " + JSON.stringify(id) + " has no built session-image.json for native h2h session-run (prepare session images or configure runner.run_argv)";
        }
        if (checkHeldoutLeak) {
          const imgDigest = u.image.ref.split("@sha256:")[1] ?? "";
          const unitSha = sha(readFileSync(join(dir, "unit.json")));
          if ((imgDigest && heldDigests.has(imgDigest)) || heldDigests.has(unitSha)) return "dev_slice unit " + JSON.stringify(id) + " matches a digest in heldout_slice, so the held-out set would not stay held out";
        }
        return null;
      };
      for (const id of c.dev_slice.tasks) {
        const err = checkUnit(id, "dev_slice", true, nativeMode);
        if (err) return err;
      }
      if (r.heldout_units?.length) {
        const devSet = new Set(c.dev_slice.tasks);
        for (const id of r.heldout_units) {
          if (devSet.has(id)) return "heldout_units overlaps dev_slice on unit " + JSON.stringify(id);
          const err = checkUnit(id, "heldout_units", false, false);
          if (err) return err;
        }
      }
      return null;
    },
    ...(busy ? { busy } : {}),
    route: (dir) => ({ kind: "l1-ledger", ledger: ledgerOf(dir) }),
    ...(r.execution === "ubicloud" ? { overhead_micros: l1VmMicros({ vm_usd_per_hour: r.vm_usd_per_hour!, vm_reserve_hours: r.vm_reserve_hours! }, c.try_hours) } : {}),
    plan: (req) => {
      const env = o.env ?? process.env;
      const installSteps = r.install_argv ? req.arms.filter((a) => a.role !== "none").map(() => [...r.install_argv!]) : [];
      if (r.run_argv) return [...installSteps, [...r.run_argv]];
      const loaded = loadH2hUnitSet(r.units_dir, o.root);
      const base = loaded.ok ? loaded.set.baseDir : resolve(o.root, r.units_dir);
      const cellSteps = plannedCells(req).flatMap((cell) => [sessionRunArgv(cell, req, env), scoreArgv(cell, join(base, cell.task))]);
      return [...installSteps, ...cellSteps];
    },
    async run(req) {
      const homeErr = hostClaudeProblem(r.arm_homes, o.root);
      if (homeErr) throw new Error(homeErr);
      const loaded = loadH2hUnitSet(r.units_dir, o.root);
      if (!loaded.ok) throw new Error(loaded.error);
      const { set } = loaded;
      const units = new Map<string, { dir: string; unit: SmUnit; entry: Entry; issue: string; sessionImage: SessionImage | null }>();
      for (const task of req.tasks) {
        const dir = resolveSafeUnitDir(set.baseDir, task);
        if (!dir) throw new Error("h2h runner refused unsafe task id " + JSON.stringify(task));
        if (set.manifestUnits && !set.manifestUnits.has(task)) throw new Error("h2h runner refused unit " + JSON.stringify(task) + " missing from " + set.manifestPath);
        const unit = readUnit(dir);
        units.set(task, { dir, unit, entry: entryFor(set, task), issue: existsSync(join(dir, "issue.md")) ? readFileSync(join(dir, "issue.md"), "utf8") : "", sessionImage: readUnitSessionImage(dir) });
      }
      mkdirSync(req.dir, { recursive: true });
      const ledger = ledgerOf(req.dir);
      if (!existsSync(ledger)) writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), item: c.ledger.item, kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros, lease_id: req.lease.lease_id, note: "the try's lease on " + c.ledger.item + "; spend here settles that lease" }) + "\n");

      const armHomes = new Map<ArmRole, string>();
      for (const arm of req.arms) {
        const dir = armHomeDir(req, arm);
        mkdirSync(dir, { recursive: true });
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

      const requestPath = join(req.dir, "request.json");
      const cells = plannedCells(req);
      writeFileSync(requestPath, JSON.stringify({
        run: join(req.dir, "run"),
        units_dir: set.baseDir,
        arms: req.arms.map((a) => ({ role: a.role, sha: a.sha, h2h_arm: a.role === "none" ? "none" : "gstack", ref: armSpecRef(a.sha), home: armHomes.get(a.role)! })),
        models: req.models,
        tasks: req.tasks,
        entries: Object.fromEntries(req.tasks.map((t) => [t, units.get(t)!.entry])),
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
        }
      }

      const toArmSession = (cell: (typeof cells)[number], out: H2hCellOutput, defaultFiles: string[]): ArmSession => {
        const u = units.get(cell.task);
        if (!u) throw new Error("h2h runner received unexpected task " + JSON.stringify(cell.task));
        validCostMicros(out.session, cell.cellId);
        const h2hArm: H2hArm = cell.arm.role === "none" ? "none" : "gstack";
        const failure = h2hFailure(out.session, out.score);
        const outcome = out.score?.outcome ?? null;
        const value = failure === null && outcome !== null ? (outcome === "clean_fix" ? 1 : 0) : null;
        const transcriptFiles = h2hTranscriptFiles(cell.runDir, cell.outDir, out.session, out.transcript);
        const exp = resolveH2hExposure({ role: cell.arm.role, h2hArm, entry: u.entry, strict, transcriptFiles, fallback: out.session.exposure, skillName: c.skill.name, prompt: u.issue });
        const gap = out.session.gap ?? out.score?.gap ?? undefined;
        const refused = out.session.reservation_refusals > 0 ? out.session.reservation_refusals : undefined;
        const files = [...new Set([...defaultFiles, ...(out.files ?? []), ...transcriptFiles, ledger])].filter((p) => existsSync(p) && statSync(p).isFile());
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

      const cellKey = (model: string, arm: string, task: string, trial: number) => model + "\u0000" + arm + "\u0000" + task + "\u0000" + trial;

      if (r.run_argv) {
        if (busy) {
          const taken = busy();
          if (taken) throw new Error("E_LEDGER_PORT_BUSY h2h run was not started: " + taken);
        }
        const plannedByKey = new Map(cells.map((cell) => [cellKey(cell.model.id, cell.arm.role, cell.task, cell.trial), cell]));
        const batchFile = join(req.dir, "results.jsonl");
        type BatchRow = { model: string; arm: ArmRole; task: string; trial?: number; session: H2hSession; score?: H2hScore | null; transcript?: string | string[] | null; files?: string[] };

        const readBatchRows = (strictParse: boolean): { cell: (typeof cells)[number]; row: BatchRow }[] => {
          const found: { cell: (typeof cells)[number]; row: BatchRow }[] = [];
          const seen = new Set<string>();
          if (existsSync(batchFile)) {
            const lines = readFileSync(batchFile, "utf8").split("\n");
            for (let i = 0; i < lines.length; i++) {
              const raw = lines[i]!;
              if (!raw.trim()) continue;
              let row: BatchRow;
              try {
                row = JSON.parse(raw) as BatchRow;
              } catch (e) {
                if (!strictParse) continue;
                throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " is not valid JSON: " + (e as Error).message);
              }
              const trial = row.trial ?? 1;
              const k = cellKey(String(row.model ?? ""), String(row.arm ?? ""), String(row.task ?? ""), trial);
              const cell = plannedByKey.get(k);
              if (!cell) {
                if (!strictParse) continue;
                throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " names unplanned cell " + row.model + " " + row.arm + " " + row.task + " trial " + trial);
              }
              if (seen.has(k)) {
                if (!strictParse) continue;
                throw new Error("h2h results file " + batchFile + " line " + (i + 1) + " duplicates cell " + cell.cellId);
              }
              seen.add(k);
              found.push({ cell, row });
            }
            if (strictParse && found.length !== cells.length) {
              const missing = cells.filter((c2) => !seen.has(cellKey(c2.model.id, c2.arm.role, c2.task, c2.trial))).map((c2) => c2.cellId);
              throw new Error("h2h results file " + batchFile + " is missing " + missing.length + " planned cell(s): " + missing.slice(0, 3).join(", "));
            }
            return found;
          }
          for (const cell of cells) {
            const sessionFile = existsSync(join(cell.runDir, "session.json")) ? join(cell.runDir, "session.json") : join(cell.outDir, "session.json");
            if (!existsSync(sessionFile)) {
              if (!strictParse) continue;
              throw new Error("h2h batch output missing session.json for cell " + cell.cellId);
            }
            let session: H2hSession;
            try {
              session = JSON.parse(readFileSync(sessionFile, "utf8")) as H2hSession;
            } catch (e) {
              if (!strictParse) continue;
              throw new Error("h2h session file " + sessionFile + " is not valid JSON: " + (e as Error).message);
            }
            const scoreFile = join(cell.outDir, "score.json");
            const score = existsSync(scoreFile) ? (JSON.parse(readFileSync(scoreFile, "utf8")) as H2hScore) : null;
            found.push({ cell, row: { model: cell.model.id, arm: cell.arm.role, task: cell.task, trial: cell.trial, session, score } });
          }
          return found;
        };

        const reconcileBatchLedger = (completed: { cell: (typeof cells)[number]; row: BatchRow }[]) => {
          const rows = readL1Rows(ledger);
          const hasExternalProxy = rows.some((row) => (row.kind === "reserve" || row.kind === "settle") && typeof row.id === "string" && !row.id.startsWith("cell:") && !isVmRowId(row.id, c.loop_id));
          if (hasExternalProxy) return;
          const reserved = reservedLedgerIds(ledger);
          const settled = settledLedgerIds(ledger);
          const byCellId = new Map(completed.map(({ cell, row }) => [cell.cellId, row]));
          for (const cell of cells) {
            const id = "cell:" + cell.cellId;
            if (settled.has(id)) continue;
            if (!reserved.has(id)) {
              appendH2hLedgerReserve(ledger, c.ledger.item, id, capMicros);
              reserved.add(id);
            }
            const row = byCellId.get(cell.cellId);
            if (!row?.session) continue;
            try {
              appendH2hLedgerSettle(ledger, c.ledger.item, id, row.session);
              settled.add(id);
            } catch {}
          }
        };

        const log = join(req.dir, "h2h-run.log");
        let code: number;
        try {
          code = await exec(r.run_argv, { cwd: o.root, env: { ...baseEnv, WORKBENCH_REQUEST: requestPath }, log, ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
        } catch (e) {
          reconcileBatchLedger(readBatchRows(false));
          throw e;
        }
        if (r.execution === "ubicloud") {
          const vms = openVmBlocks(ledger, c.loop_id + "-");
          if (vms.length) throw new UnsettledRun("h2h run exited " + code + " with VM block(s) " + vms.join(", ") + " still open on " + ledger + "; see " + log, code === CAP_STOP_EXIT);
        }

        if (code === CAP_STOP_EXIT || code !== 0) {
          reconcileBatchLedger(readBatchRows(false));
          if (code === CAP_STOP_EXIT) throw new RunnerCapStop("h2h run stopped at cap (exit " + code + "); see " + log);
          throw new Error("h2h run exited " + code + "; see " + log);
        }

        let matched: { cell: (typeof cells)[number]; row: BatchRow }[];
        try {
          matched = readBatchRows(true);
          for (const { cell, row } of matched) validCostMicros(row.session, cell.cellId);
        } catch (e) {
          reconcileBatchLedger(readBatchRows(false));
          throw e;
        }
        reconcileBatchLedger(matched);
        const byId = new Map(matched.map(({ cell, row }) => [cell.cellId, row]));
        return cells.map((cell) => {
          const row = byId.get(cell.cellId)!;
          const defaults = existsSync(batchFile)
            ? [batchFile]
            : [existsSync(join(cell.runDir, "session.json")) ? join(cell.runDir, "session.json") : join(cell.outDir, "session.json"), join(cell.outDir, "score.json")];
          return toArmSession(cell, { session: row.session, score: row.score ?? null, transcript: row.transcript, files: row.files }, defaults);
        });
      }

      if (!o.runCell) {
        const pinnedModel = h2hModel();
        const badModel = req.models.find((m) => m.host !== "claude" || m.id !== pinnedModel);
        if (badModel) {
          throw new Error("h2h native session-run supports only Claude model " + pinnedModel + " (got " + badModel.id + " on host " + badModel.host + ")");
        }
        const limits = h2hLimits(cap);
        if (r.timeout_s > limits.wall_limit_sec) {
          throw new Error("h2h native session-run enforces prereg wall_limit_sec " + limits.wall_limit_sec + "s, which is shorter than runner.timeout_s " + r.timeout_s + "s");
        }
        if (!validEndpointUrl(baseEnv.H2H_CONTROL) || !validEndpointUrl(baseEnv.H2H_PROXY)) {
          throw new Error("h2h native session-run requires valid non-zero HTTP(S) URLs in H2H_CONTROL and H2H_PROXY");
        }
        for (const arm of req.arms) {
          if (arm.role === "none") continue;
          const v = verifyActiveArmHome(armHomes.get(arm.role)!, c.skill.name);
          if (!v.ok) throw new Error(v.error);
        }
      }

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
      const readRecordedSession = (file: string): H2hSession | null => {
        if (!existsSync(file)) return null;
        try {
          return JSON.parse(readFileSync(file, "utf8")) as H2hSession;
        } catch {
          return null;
        }
      };
      const trySettleFile = (cellId: string, file: string): H2hSession | null => {
        const session = readRecordedSession(file);
        if (!session) return null;
        try {
          settleCell(cellId, session);
        } catch {}
        return session;
      };

      return await runPool(cells, concurrency, async (cell) => {
        if (req.deadline_ms !== undefined && Date.now() >= req.deadline_ms) throw new Error("h2h cell " + cell.cellId + " skipped past try deadline");
        mkdirSync(cell.outDir, { recursive: true });
        const u = units.get(cell.task)!;
        const h2hArm: H2hArm = cell.arm.role === "none" ? "none" : "gstack";
        const home = armHomes.get(cell.arm.role)!;

        if (o.runCell) {
          const sessionFile = join(cell.outDir, "session.json");
          const scoreFile = join(cell.outDir, "score.json");
          reserveCell(cell.cellId);
          let out: H2hCellOutput;
          try {
            out = await o.runCell({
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
            trySettleFile(cell.cellId, sessionFile);
            throw e;
          }
          if (!existsSync(sessionFile)) writeFileSync(sessionFile, JSON.stringify(out.session, null, 2) + "\n");
          if (out.score && !existsSync(scoreFile)) writeFileSync(scoreFile, JSON.stringify(out.score, null, 2) + "\n");
          settleCell(cell.cellId, out.session);
          if (out.session.end === "cap_stop") throw new RunnerCapStop("h2h cell " + cell.cellId + " stopped at cap");
          return toArmSession(cell, out, [sessionFile, scoreFile]);
        }

        if (!u.sessionImage) {
          throw new Error("h2h unit " + JSON.stringify(cell.task) + " has no built session-image.json for native h2h session-run");
        }
        if (existsSync(cell.runDir)) {
          throw new Error("h2h session output dir " + cell.runDir + " already exists before session-run");
        }
        const planFile = join(cell.outDir, "plan.json");
        const unitInputFile = join(cell.outDir, "unit-input.json");
        const sessionFile = join(cell.runDir, "session.json");
        const scoreFile = join(cell.outDir, "score.json");
        writeFileSync(planFile, JSON.stringify({
          schema: "h2h-plan.v1",
          stage: "stage2",
          sessions: [{ unit: cell.task, kind: "O", entry: u.entry, stage: "stage2", index: 0, arm: h2hArm, item: c.ledger.item }],
        }, null, 2) + "\n");
        writeFileSync(unitInputFile, JSON.stringify({
          unit: { id: u.unit.id, class: "O", kind: "O", repo: u.unit.repo, month: u.unit.month, language: u.unit.lang, entry: u.entry, image_digest: u.unit.image.ref.split("@")[1] ?? "", licence: "", position: cell.index + 1, stage: "stage2" },
          statement: u.issue,
          image: u.sessionImage,
          repo_dir: u.unit.repo_dir,
          work_dir: u.unit.work_dir,
        }, null, 2) + "\n");

        reserveCell(cell.cellId);
        const cellDeadline = Math.min(Date.now() + r.timeout_s * 1_000, req.deadline_ms ?? Number.POSITIVE_INFINITY);
        const runCode = await exec(sessionRunArgv(cell, req, baseEnv), { cwd: o.root, env: { ...baseEnv, H2H_ARM_HOME: home, H2H_MODEL: cell.model.id }, log: join(cell.outDir, "session-run.log"), deadline_ms: cellDeadline });
        const recorded = trySettleFile(cell.cellId, sessionFile);
        if (runCode === CAP_STOP_EXIT || recorded?.end === "cap_stop") throw new RunnerCapStop("h2h session-run for " + cell.cellId + " stopped at cap (exit " + runCode + "); see " + join(cell.outDir, "session-run.log"));
        if (runCode !== 0 || !existsSync(sessionFile)) throw new Error("h2h session-run for " + cell.cellId + " exited " + runCode + "; see " + join(cell.outDir, "session-run.log"));
        const session = recorded ?? (JSON.parse(readFileSync(sessionFile, "utf8")) as H2hSession);
        settleCell(cell.cellId, session);
        if (session.end === "cap_stop") throw new RunnerCapStop("h2h session " + cell.cellId + " ended in cap_stop");

        let score: H2hScore | null = null;
        if (h2hFailure(session) === null || session.end === "safety_stop") {
          const scoreCode = await exec(scoreArgv(cell, u.dir), { cwd: o.root, env: baseEnv, log: join(cell.outDir, "score.log"), ...(req.deadline_ms !== undefined ? { deadline_ms: req.deadline_ms } : {}) });
          if (scoreCode !== 0 || !existsSync(scoreFile)) throw new Error("h2h score for " + cell.cellId + " exited " + scoreCode + "; see " + join(cell.outDir, "score.log"));
          score = JSON.parse(readFileSync(scoreFile, "utf8")) as H2hScore;
        }
        return toArmSession(cell, { session, score }, [sessionFile, scoreFile]);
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
    if (unscored.length) throw new Error("native grader " + g.id + " has no outcome for " + unscored.length + " session(s) that ended without a failure, so it would score them as missing: " + unscored.slice(0, 3).map((s) => [s.model, s.arm, s.task, s.trial].join(" ")).join("; "));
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
    if (!given.has(k)) problems.push("line " + (i + 1) + " scores a session it was not given (" + [row.model, row.arm, row.task, row.trial].join(" ") + ")");
    else if (scores.has(k)) problems.push("line " + (i + 1) + " scores " + [row.model, row.arm, row.task, row.trial].join(" ") + " a second time");
    else scores.set(k, row.value as number | null);
  }
  const missing = sessions.filter((s) => scoreable(s) && !scores.has(keyOf(s)));
  if (missing.length) problems.push(missing.length + " scoreable session(s) have no row, such as " + missing.slice(0, 3).map((s) => [s.model, s.arm, s.task, s.trial].join(" ")).join("; "));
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
