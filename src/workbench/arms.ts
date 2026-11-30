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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { canonical, judgeKey, sessionKey, SESSION_KEY_PARTS, type SessionKey, type SessionKeyInput } from "../trial/cache.ts";
import { removeTree } from "../trial/cleanup.ts";
import { capStopFile, sessionDir, type ReviewEntry } from "../trial/review/run.ts";
import { loadSuite, resolveUnit, SUITES_DIR } from "../../lanes/review-noloss/suite.ts";
import { CAP_STOP_EXIT } from "../runner/spend.ts";
import type { L1SessionRow, TrialRecord } from "../types.ts";
import type { MeterRoute, SpendLease } from "../runner/spend.ts";
import { DEADLINE_GRACE_MS, L1_VM_LEAD_S, l1VmMicros, type ArmRole, type ExposureConfig, type GraderConfig, type L1RunnerConfig, type LoopConfig, type ReviewUnitsRunnerConfig } from "./loop.ts";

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
  /** A review unit's coverage gap, when its pass's output was malformed or incomplete: the kind and the parser's reason. */
  gap?: string;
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
          const parse = e.parse as { kind?: string; reason?: string } | undefined;
          const gap = parse?.kind === "malformed" || parse?.kind === "incomplete" ? parse.kind + (parse.reason ? ": " + parse.reason.replace(/\s+/g, " ").slice(0, 200) : "") : null;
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
      if (own[0]!.gap) return [role + " on " + m.id + ": coverage gap (" + own[0]!.gap + ")"];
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
