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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { canonical, judgeKey, sessionKey, SESSION_KEY_PARTS, type SessionKey, type SessionKeyInput } from "../trial/cache.ts";
import { readReviewJournal, sessionDir } from "../trial/review/run.ts";
import { loadSuite } from "../../lanes/review-noloss/suite.ts";
import type { L1SessionRow, TrialRecord } from "../types.ts";
import type { MeterRoute, SpendLease } from "../runner/spend.ts";
import type { ArmRole, ExposureConfig, GraderConfig, L1RunnerConfig, LoopConfig, ReviewUnitsRunnerConfig } from "./loop.ts";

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
}

export type Exec = (argv: string[], o: { cwd: string; env: Record<string, string | undefined>; log: string }) => Promise<number>;

export interface ArmRunner {
  kind: string;
  /** The session-key parts the harness pins, for one model. */
  pins(model: LoopConfig["models"][number]): Omit<SessionKeyInput, "arm_tree" | "task" | "sidecar_entry" | "model">;
  /** Why the harness cannot run the pinned inputs, or null: compare checks it before a try records or spends anything. */
  preflight?(): string | null;
  /** Where this run's spend is metered; the lease for the run is admitted on this route. */
  route(dir: string): MeterRoute;
  /** The command lines run() would run, for --dry-run. */
  plan(req: ArmRequest): string[][];
  run(req: ArmRequest): Promise<ArmSession[]>;
}

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Runs a command with stdout and stderr appended to a log file; resolves to its exit code. */
export const execLogged: Exec = (argv, o) =>
  new Promise((resolve) => {
    mkdirSync(o.cwd, { recursive: true });
    const out = Bun.file(o.log).writer();
    const child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (b: Buffer) => out.write(b));
    child.stderr.on("data", (b: Buffer) => out.write(b));
    child.on("error", (e) => {
      out.write("spawn failed: " + e.message + "\n");
      void out.end();
      resolve(127);
    });
    child.on("close", (code) => {
      void out.end();
      resolve(code ?? 1);
    });
  });

const armRef = (c: LoopConfig, sha40: string) => c.skill.repo + "@" + sha40;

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

/** The suite file's sha256 as review-units loads it, so a cache key moves when a unit's head or check does. */
const suiteSha = (suite: string) => {
  try {
    return loadSuite(suite, { sealedRoot: null }).sha256;
  } catch (e) {
    return existsSync(suite) ? fileSha(suite) : "unloadable:" + (e as Error).message;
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
    pins: (m) => ({ fixture_tree: { suite: r.suite, suite_sha256: suiteSha(/^[a-z0-9][a-z0-9-]*$/.test(r.suite) || isAbsolute(r.suite) ? r.suite : resolve(o.root, r.suite)), units: r.units }, verifier: r.evals_sha, image_digest: null, recipe: r.evals_sha, host_version: m.host === "codex" ? { host: m.host, codex_arms_sha256: r.codex_arms ? fileSha(resolve(o.root, r.codex_arms)) : null } : m.host, adapter_sha256: r.evals_sha, isolation: "docker", timeout_s: r.timeout_s, env_values: null, policy: null }),
    preflight: () => checkoutProblem(o.root, r.evals_sha, o.checkout ?? gitCheckout),
    route: () => ({ kind: "proxy" }),
    plan: (req) => groups(req.models).map((g) => argvFor(req, g.host, g.models.map((m) => m.id))),
    async run(req) {
      const sessions: ArmSession[] = [];
      for (const g of groups(req.models)) {
        const out = join(req.dir, "review-units-" + g.host);
        const log = join(req.dir, "review-units-" + g.host + ".log");
        if (g.host === "codex" && r.codex_arms) {
          const file = JSON.parse(readFileSync(resolve(o.root, r.codex_arms), "utf8")) as { arms?: Record<string, unknown> };
          mkdirSync(req.dir, { recursive: true });
          writeFileSync(codexFile(req, g.host), JSON.stringify({ ...file, arms: Object.fromEntries(req.arms.map((a) => [armName(a), file.arms?.[armName(a)]])) }, null, 2) + "\n");
        }
        const code = await exec(argvFor(req, g.host, g.models.map((m) => m.id)), { cwd: o.root, env: o.env ?? process.env, log });
        const journal = readReviewJournal(out);
        if (code !== 0) throw new Error("review-units exited " + code + (journal.size ? " after journaling " + journal.size + " session(s); a stopped grid is incomplete, and its outputs stay in " + out : " with no session journaled") + "; see " + log);
        const unitsFile = join(out, "units.json");
        const taskDir = new Map(existsSync(unitsFile) ? (JSON.parse(readFileSync(unitsFile, "utf8")) as { units: { id: string; task: string }[] }).units.map((u) => [u.id, u.task]) : []);
        for (const e of journal.values()) {
          const role = e.cell.arm as ArmRole;
          const failure = reviewFailure(e.record);
          const task = taskDir.get(e.cell.unit);
          const transcript = task === undefined ? null : join(sessionDir(out, e.cell.model, e.cell.arm, task, e.cell.pass), "host", "transcript.ndjson");
          const kept = transcript !== null && existsSync(transcript) ? transcript : null;
          sessions.push({ model: e.cell.model, arm: role, task: e.cell.unit, trial: e.cell.pass, value: failure === null || failure === "arm_failure" ? (e.record.check === null ? null : e.record.check ? 1 : 0) : null, failure, opened: e.record.opened, procedure: null, transcript: kept, files: [join(out, "cells.ndjson"), ...(existsSync(unitsFile) ? [unitsFile] : []), ...(kept ? [kept] : [])] });
        }
      }
      return sessions;
    },
  };
}

/**
 * The L1 host launcher: the loop's prepare command builds the run dir from request.json, launch.sh runs the batch on a
 * fresh VM against this run's own L1 ledger file (its approval row is the lease's amount), and table.ts writes the
 * session table the sessions are read from.
 */
export function l1Runner(c: LoopConfig & { runner: L1RunnerConfig }, o: { root: string; exec?: Exec; env?: Record<string, string | undefined>; checkout?: Checkout }): ArmRunner {
  const r = c.runner;
  const exec = o.exec ?? execLogged;
  const ledgerOf = (dir: string) => join(dir, "l1-ledger.jsonl");
  const steps = (req: ArmRequest) => {
    const run = join(req.dir, "run");
    return [
      r.prepare_argv,
      ["bash", join(o.root, "quick", "laneb", "runner", "launch.sh"), run, c.loop_id + "-", String(req.lease.reserved_micros / 1_000_000)],
      ["bun", join(o.root, "quick", "laneb", "l1", "table.ts"), r.table_config, join(req.dir, "sessions.jsonl")],
    ];
  };
  return {
    kind: "l1",
    pins: (m) => ({ fixture_tree: r.task_set, verifier: r.evals_sha, image_digest: null, recipe: { evals_sha: r.evals_sha, prepare_argv: r.prepare_argv, table_config_sha256: fileSha(resolve(o.root, r.table_config)) }, host_version: m.host, adapter_sha256: r.evals_sha, isolation: "ubicloud-vm", timeout_s: r.timeout_s, env_values: null, policy: null }),
    preflight: () => checkoutProblem(o.root, r.evals_sha, o.checkout ?? gitCheckout),
    route: (dir) => ({ kind: "l1-ledger", ledger: ledgerOf(dir) }),
    plan: steps,
    async run(req) {
      mkdirSync(req.dir, { recursive: true });
      const ledger = ledgerOf(req.dir);
      if (!existsSync(ledger)) writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), item: c.ledger.item, kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros, lease_id: req.lease.lease_id, note: "the try's lease on " + c.ledger.item + "; spend here settles that lease" }) + "\n");
      const request = join(req.dir, "request.json");
      writeFileSync(request, JSON.stringify({ run: join(req.dir, "run"), arms: req.arms.map((a) => ({ role: a.role, arm: r.arm_map[a.role], ref: a.sha ? armRef(c, a.sha) : null })), models: req.models, tasks: req.tasks, trials: req.trials, allowance_usd: req.allowance_usd }, null, 2) + "\n");
      const env = { ...(o.env ?? process.env), LEDGER: ledger, ITEM: c.ledger.item, WORKBENCH_REQUEST: request };
      for (const [i, argv] of steps(req).entries()) {
        const code = await exec(argv, { cwd: o.root, env, log: join(req.dir, "l1-step-" + (i + 1) + ".log") });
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

/** The grader's key: its id, its code's sha256 and the evals commit, so a changed grader regrades and never reruns. */
export const graderKey = (g: GraderConfig, evalsSha: string): string => judgeKey({ model: g.id, rubric: g.kind === "command" ? g.sha256 : "native", code: evalsSha });

/** Scores sessions: the harness's own outcome, or a command grader's scores.jsonl keyed by model, arm, task and trial. */
export async function grade(g: GraderConfig, sessions: ArmSession[], dir: string, o: { root: string; exec?: Exec; env?: Record<string, string | undefined> }): Promise<ArmSession[]> {
  if (g.kind === "native") return sessions;
  mkdirSync(dir, { recursive: true });
  const input = join(dir, "sessions.jsonl");
  const output = join(dir, "scores.jsonl");
  writeFileSync(input, sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const code = await (o.exec ?? execLogged)([...g.argv, input, output], { cwd: o.root, env: o.env ?? process.env, log: join(dir, "grader.log") });
  if (code !== 0 || !existsSync(output)) throw new Error("grader " + g.id + " exited " + code + (existsSync(output) ? "" : " and wrote no " + output));
  const scores = new Map<string, number | null>();
  for (const l of readFileSync(output, "utf8").split("\n").filter((x) => x.trim())) {
    const s = JSON.parse(l) as { model: string; arm: string; task: string; trial: number; value: number | null };
    scores.set(canonical([s.model, s.arm, s.task, s.trial]), typeof s.value === "number" && Number.isFinite(s.value) ? s.value : null);
  }
  return sessions.map((s) => ({ ...s, value: s.failure === null || s.failure === "arm_failure" ? (scores.get(canonical([s.model, s.arm, s.task, s.trial])) ?? null) : null }));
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
