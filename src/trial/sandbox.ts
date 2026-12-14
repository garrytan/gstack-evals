// Where a trial's steps run (plan v3.2, "Execution, isolation and secrets").
//
// --isolation docker (the default): setup, the agent and the check each run in their own container as this machine's
// uid, with every capability dropped and no new privileges.
// - setup: the work dir and a read-only copy of the tasks directory at /fixtures; no network.
// - agent: the arm image with the work dir only, never the tasks directory; on the trial network when a proxy serves it,
//   else no network. The container lives for the session and each step is a docker exec.
// - check: the grade tree and a read-only copy of the tasks directory, a read-only root filesystem with tmpfs for /tmp
//   and HOME, and no network.
// The work dir is mounted at /work/<task id>, so the project name the agent sees is the task id and never the
// evaluator's layout (arm names, run paths).
//
// --isolation process (explicit only): setup and check run as this user with the env allowlist, and the agent runs under
// bubblewrap with the system directories read-only, the trial's own HOME and the work dir, and no tasks directory. Without bwrap
// on PATH it refuses (E_ISOLATION_UNSAFE). The verdict records the mode.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReasonCode } from "../errors/codes.ts";
import type { ShellResult, ShellRunner } from "../skill-eval/contract/vacuity.ts";
import { removeTree } from "./cleanup.ts";
import { dockerEnvArgs } from "./env.ts";
import { checkImagePin, dockerRun, stateRoot, type Runner } from "./image.ts";
import { stageSeparateDeliverables, type StagedDeliverablesResult } from "./reward.ts";

/** Default ratio between hard memory ceiling (--memory) and guaranteed floor (--memory-reservation) to prevent strict-1x OOM crashes. */
export const DEFAULT_MEMORY_CEILING_MULTIPLIER = 3;

export interface ResourceEnvelope {
  /** Guaranteed memory floor in MiB (--memory-reservation). */
  memoryReservationMb?: number;
  /** Bounded hard memory ceiling in MiB (--memory). Defaults to 3x memoryReservationMb when floor is set. */
  memoryLimitMb?: number;
  /** Optional CPU quota (--cpus). */
  cpus?: number;
}

export interface ResolvedResourceEnvelope {
  memoryReservationMb?: number;
  memoryLimitMb?: number;
  cpus?: number;
}

export interface SeparateDeliverablesOptions {
  /** Relative deliverable file paths or globs copied from work into a clean staging directory before check runs. */
  deliverables: readonly string[];
  /** Explicit staging directory to populate (preserved after check unless keepStaged is false). */
  stageDir?: string;
  /** Keep the staging directory on disk after the check step finishes. */
  keepStaged?: boolean;
}

export interface StepResult extends ShellResult {
  stdout: string;
  /** True when Docker confirmed State.OOMKilled for the container. */
  oomKilled?: boolean;
  /** True when exit 137 occurred on Docker and State.OOMKilled inspection failed or timed out. */
  oomInspectFailed?: boolean;
  /** True when Docker exited 125 and inspection confirmed the container never started. */
  daemonFailed?: boolean;
  /** Populated when bounded container cleanup (docker rm -f) failed or timed out. */
  cleanupWarning?: string;
  /** Artifact staging receipt when separateDeliverables mode ran on a check step. */
  staged?: StagedDeliverablesResult;
}

export interface StepOptions {
  /** The work dir (setup) or grade tree (check) on this machine. */
  work: string;
  /** The read-only copy of the tasks directory on this machine. */
  fixtures: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Optional resource-envelope override for this step (Docker only). */
  resources?: ResourceEnvelope;
  /** Opt-in Harbor-compatible separate verifier mode (check role only): mounts only declared deliverables into the check step. */
  separateDeliverables?: SeparateDeliverablesOptions;
}

export interface AgentSession {
  /** Runs one shell step in the agent's environment, in the work dir; input, when given, is the step's stdin, so a value the step needs never rides in its arguments. */
  exec(command: string, timeoutMs: number, input?: string): StepResult;
  /**
   * Starts one long-lived process in the agent's environment, in the work dir, with stdin, stdout and stderr piped: the
   * host CLI a driver streams to. env adds non-credential names on top of the session's env. The caller kills it.
   */
  spawn(argv: string[], env?: Record<string, string>): ChildProcess;
  /** Returns true when Docker container state reports OOMKilled for this session's container. */
  inspectOomKilled?(): boolean;
  /** Ends the session and removes its container; safe to call twice. */
  stop(): void;
}

export interface Sandbox {
  isolation: "docker" | "process";
  /** Default resolved resource envelope configured on this sandbox, when any. */
  resources?: ResolvedResourceEnvelope;
  /** Where the work dir appears to the trial's children; root mounts it at the sandbox's work root itself (/work in docker). */
  workPath(work: string, task: string, root?: boolean): string;
  /** Where the tasks directory copy appears to setup and check. */
  fixturesPath(fixtures: string): string;
  /** The HOME every child gets, given the trial's evaluator-side directory. */
  homePath(dir: string): string;
  step(role: "setup" | "check", command: string, task: string, opts: StepOptions): StepResult;
  /** ram puts the agent's HOME and /tmp on tmpfs of that size, owned by the runner's uid and gid like the container's user, HOME seeded with the image's own copy; unset, both stay on the container's disk layer. readOnlyWork mounts the work dir read-only (:ro in docker, --ro-bind in bwrap). */
  agent(task: string, opts: { work: string; env: Record<string, string>; network?: string | null; root?: boolean; readOnlyWork?: boolean; mounts?: readonly ReadOnlyMount[]; ram?: { size: string }; resources?: ResourceEnvelope }): AgentSession;
}

/** A host file or directory the agent sees read-only at path. */
export interface ReadOnlyMount {
  host: string;
  path: string;
}

export class IsolationError extends Error {}

const STEP_BUFFER = 64 * 1024 * 1024;
const uid = () => (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
const HARDENING = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "1024"];

/**
 * Validates and resolves a Docker resource envelope.
 * When memoryReservationMb (floor) is provided without memoryLimitMb (ceiling), defaults the ceiling to 3x the floor
 * so transient memory spikes do not trigger spurious OOM kills.
 */
export function resolveResourceEnvelope(resources?: ResourceEnvelope): ResolvedResourceEnvelope | undefined {
  if (!resources) return undefined;
  const { memoryReservationMb, memoryLimitMb, cpus } = resources;
  if (memoryReservationMb === undefined && memoryLimitMb === undefined && cpus === undefined) return undefined;

  if (memoryReservationMb !== undefined && (!Number.isSafeInteger(memoryReservationMb) || memoryReservationMb <= 0)) {
    throw new IsolationError("memoryReservationMb must be a positive integer (got " + String(memoryReservationMb) + ")");
  }
  if (memoryLimitMb !== undefined && (!Number.isSafeInteger(memoryLimitMb) || memoryLimitMb <= 0)) {
    throw new IsolationError("memoryLimitMb must be a positive integer (got " + String(memoryLimitMb) + ")");
  }
  if (cpus !== undefined && (!Number.isFinite(cpus) || cpus <= 0)) {
    throw new IsolationError("cpus must be a finite positive number (got " + String(cpus) + ")");
  }

  const resolvedLimit =
    memoryLimitMb ??
    (memoryReservationMb !== undefined ? memoryReservationMb * DEFAULT_MEMORY_CEILING_MULTIPLIER : undefined);

  if (memoryReservationMb !== undefined && resolvedLimit !== undefined && resolvedLimit < memoryReservationMb) {
    throw new IsolationError(
      "memoryLimitMb (" + resolvedLimit + ") cannot be smaller than memoryReservationMb (" + memoryReservationMb + ")",
    );
  }

  return {
    ...(memoryReservationMb !== undefined ? { memoryReservationMb } : {}),
    ...(resolvedLimit !== undefined ? { memoryLimitMb: resolvedLimit } : {}),
    ...(cpus !== undefined ? { cpus } : {}),
  };
}

/** Formats a resolved resource envelope as Docker CLI flags (--memory-reservation, --memory, --cpus). */
export function dockerResourceFlags(resources?: ResourceEnvelope): string[] {
  const resolved = resolveResourceEnvelope(resources);
  if (!resolved) return [];
  const flags: string[] = [];
  if (resolved.memoryReservationMb !== undefined) flags.push("--memory-reservation", resolved.memoryReservationMb + "m");
  if (resolved.memoryLimitMb !== undefined) flags.push("--memory", resolved.memoryLimitMb + "m");
  if (resolved.cpus !== undefined) flags.push("--cpus", String(resolved.cpus));
  return flags;
}

const DOCKER_INSPECT_TIMEOUT_MS = 10_000;
const DOCKER_RM_TIMEOUT_MS = 15_000;

export type ContainerStateInspection =
  | { ok: true; oomKilled: boolean; started: boolean }
  | { ok: false; error: string };

/** Queries only State.OOMKilled and State.StartedAt for a Docker container (never inspects container Env). */
export function inspectContainerState(docker: string, name: string): ContainerStateInspection {
  const r = spawnSync(docker, ["inspect", "--format", "{{.State.OOMKilled}}|{{.State.StartedAt}}", name], {
    encoding: "utf8",
    timeout: DOCKER_INSPECT_TIMEOUT_MS,
  });
  if (r.status !== 0) {
    const reason = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
      ? "docker inspect timed out"
      : String(r.stderr ?? r.error?.message ?? "docker inspect exited " + String(r.status)).trim() || "docker inspect failed";
    return { ok: false, error: reason };
  }
  const raw = String(r.stdout ?? "").trim();
  const pipe = raw.indexOf("|");
  const oomStr = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim();
  const startedAt = pipe >= 0 ? raw.slice(pipe + 1).trim() : "";
  return {
    ok: true,
    oomKilled: oomStr === "true",
    started: startedAt.length > 0 && !startedAt.startsWith("0001-01-01"),
  };
}

/** Queries only State.OOMKilled for a Docker container (never inspects container Env). */
export function inspectContainerOomKilled(docker: string, name: string): boolean {
  const st = inspectContainerState(docker, name);
  return st.ok && st.oomKilled;
}

function result(r: ReturnType<typeof spawnSync>): StepResult {
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const exitCode = timedOut ? null : r.status;
  return {
    exitCode,
    timedOut,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    error: r.error?.message ?? (r.signal ? "ended by " + r.signal : undefined),
  };
}

/**
 * docker run with the env between its flags and its image, credential values through the docker client's own env, and
 * the named container removed with a bounded timeout (always in finally when inspectOom is enabled so State.OOMKilled
 * and State.StartedAt can be verified before removal without confusing non-OOM exit 137 or in-container exit 125).
 */
function dockerStep(
  docker: string,
  flags: string[],
  image: string[],
  name: string,
  env: Record<string, string>,
  timeoutMs: number,
  inspectOom = false,
): StepResult {
  const { args: envArgs, clientEnv } = dockerEnvArgs(env);
  const client = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  const r = result(spawnSync(docker, ["run", "--name", name, ...flags, ...envArgs, ...image], { env: { ...client, ...clientEnv }, timeout: timeoutMs, encoding: "utf8", maxBuffer: STEP_BUFFER }));
  if (inspectOom) {
    let out: StepResult = r;
    try {
      if (!r.timedOut && r.exitCode === 137) {
        const st = inspectContainerState(docker, name);
        if (!st.ok) {
          out = { ...r, oomInspectFailed: true, error: r.error ? r.error + "; " + st.error : st.error };
        } else if (st.oomKilled) {
          out = { ...r, oomKilled: true };
        }
      } else if (!r.timedOut && r.exitCode === 125) {
        const st = inspectContainerState(docker, name);
        if (!st.ok || !st.started) {
          out = { ...r, daemonFailed: true };
        }
      }
    } finally {
      const rmRes = spawnSync(docker, ["rm", "-f", name], { encoding: "utf8", timeout: DOCKER_RM_TIMEOUT_MS });
      if (rmRes.status !== 0 && !out.daemonFailed) {
        const detail = (rmRes.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
          ? "docker rm -f timed out"
          : String(rmRes.stderr ?? rmRes.error?.message ?? "exit " + String(rmRes.status)).trim();
        if (detail && !/no such container/i.test(detail)) {
          out = { ...out, cleanupWarning: "failed to remove container " + name + ": " + detail };
        }
      }
    }
    return out;
  }
  if (r.timedOut) spawnSync(docker, ["rm", "-f", name], { stdio: "ignore", timeout: DOCKER_RM_TIMEOUT_MS });
  return r;
}

export const dockerAvailable = (docker = "docker"): boolean => spawnSync(docker, ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", timeout: 15_000 }).status === 0;

/** Containers for setup and check (the trial image) and for the agent (the arm image). */
export function dockerSandbox(opts: { trialImage: string; armImage?: string; docker?: string; resources?: ResourceEnvelope }): Sandbox {
  const docker = opts.docker ?? "docker";
  const defaultResources = resolveResourceEnvelope(opts.resources);
  const workPath = (_work: string, task: string, root?: boolean) => (root ? "/work" : "/work/" + task);
  return {
    isolation: "docker",
    ...(defaultResources ? { resources: defaultResources } : {}),
    workPath,
    fixturesPath: () => "/fixtures",
    homePath: () => "/home/agent",
    step(role, command, task, o) {
      if (o.separateDeliverables && role !== "check") {
        throw new IsolationError("separateDeliverables is only supported for check steps");
      }
      const name = "gse-" + role + "-" + randomBytes(6).toString("hex");
      const path = workPath(o.work, task);
      const readOnly = role === "check" ? ["--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent:mode=1777"] : [];
      const resFlags = dockerResourceFlags(o.resources ?? defaultResources);
      let mountWork = o.work;
      let staged: StagedDeliverablesResult | undefined;
      let tempStageDir: string | null = null;
      let tempRunWork: string | null = null;
      try {
        if (o.separateDeliverables) {
          const autoDir = o.separateDeliverables.stageDir === undefined;
          const stageDir = o.separateDeliverables.stageDir ?? mkdtempSync(join(tmpdir(), "gse-separate-"));
          if (autoDir && o.separateDeliverables.keepStaged !== true) tempStageDir = stageDir;
          staged = stageSeparateDeliverables(o.work, stageDir, o.separateDeliverables.deliverables);
          // Give the verifier container a disposable copy so the hashed snapshot in stageDir stays immutable for regrading.
          tempRunWork = mkdtempSync(join(tmpdir(), "gse-separate-work-"));
          cpSync(stageDir, tempRunWork, { recursive: true });
          mountWork = tempRunWork;
        }
        const res = dockerStep(
          docker,
          ["--network", "none", "--user", uid(), ...HARDENING, ...resFlags, ...readOnly, "-v", mountWork + ":" + path, "-v", o.fixtures + ":/fixtures:ro", "-w", path],
          ["--entrypoint", "sh", opts.trialImage, "-c", command],
          name,
          o.env,
          o.timeoutMs,
          true,
        );
        return staged ? { ...res, staged } : res;
      } finally {
        if (tempRunWork) removeTree(tempRunWork);
        if (tempStageDir) removeTree(tempStageDir);
      }
    },
    agent(task, o) {
      const name = "gse-agent-" + randomBytes(6).toString("hex");
      const path = workPath(o.work, task, o.root);
      const ro = (o.mounts ?? []).flatMap((m) => ["-v", m.host + ":" + m.path + ":ro"]);
      const image = opts.armImage ?? opts.trialImage;
      const owner = ",uid=" + (process.getuid?.() ?? 1000) + ",gid=" + (process.getgid?.() ?? 1000);
      const ram = o.ram ? ["--tmpfs", "/tmp:rw,exec,mode=1777,size=" + o.ram.size + owner, "--tmpfs", "/home/agent:rw,exec,mode=1777,size=" + o.ram.size + owner] : [];
      const resFlags = dockerResourceFlags(o.resources ?? defaultResources);
      const workMount = o.work + ":" + path + (o.readOnlyWork ? ":ro" : "");
      const start = dockerStep(docker, ["-d", "--network", o.network ?? "none", "--user", uid(), ...HARDENING, ...resFlags, ...ram, "-v", workMount, ...ro, "-w", path], ["--entrypoint", "sleep", image, "infinity"], name, o.env, 120_000);
      if (start.exitCode !== 0) throw new IsolationError("could not start the agent container: " + start.stderr.trim().split("\n").slice(-1)[0]);
      if (o.ram) {
        const seed = 'set -o pipefail; d=$1 img=$2 n=$3; shift 3; "$d" run --rm --network none "$@" --entrypoint tar "$img" -C /home/agent -cf - . | "$d" exec -i "$n" tar -C /home/agent -xf -';
        const seeded = spawnSync("bash", ["-c", seed, "seed", docker, image, name, ...HARDENING], { timeout: 120_000, encoding: "utf8", maxBuffer: STEP_BUFFER });
        if (seeded.status !== 0) {
          spawnSync(docker, ["rm", "-f", name], { stdio: "ignore" });
          throw new IsolationError("could not seed the agent's RAM-backed home: " + String(seeded.stderr ?? seeded.error?.message ?? "").trim().split("\n").slice(-1)[0]);
        }
      }
      let stopped = false;
      return {
        spawn: (argv, env = {}) => {
          const { args: envArgs, clientEnv } = dockerEnvArgs(env);
          const client = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
          return spawn(docker, ["exec", "-i", "-w", path, ...envArgs, name, ...argv], { env: { ...client, ...clientEnv }, stdio: ["pipe", "pipe", "pipe"] });
        },
        exec: (command, timeoutMs, input) => {
          const r = result(spawnSync(docker, ["exec", ...(input === undefined ? [] : ["-i"]), "-w", path, name, "sh", "-c", command], { timeout: timeoutMs, encoding: "utf8", maxBuffer: STEP_BUFFER, input }));
          if (r.timedOut) spawnSync(docker, ["exec", name, "sh", "-c", "kill -9 -1"], { stdio: "ignore" });
          return r;
        },
        inspectOomKilled: () => (!stopped ? inspectContainerOomKilled(docker, name) : false),
        stop: () => {
          if (!stopped) spawnSync(docker, ["rm", "-f", name], { stdio: "ignore", timeout: DOCKER_RM_TIMEOUT_MS });
          stopped = true;
        },
      };
    },
  };
}

/** The bubblewrap command that runs one agent step: system directories read-only, the trial's own HOME, the work dir and nothing else. */
export function bwrapArgs(work: string, home: string, command: string, readOnlyWork = false): string[] {
  return bwrapArgv(work, home, ["sh", "-c", command], readOnlyWork);
}

/** The bubblewrap command for one agent process given as an argv. */
export function bwrapArgv(work: string, home: string, argv: readonly string[], readOnlyWork = false): string[] {
  return [
    "--die-with-parent", "--unshare-all", "--share-net", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", home, home, readOnlyWork ? "--ro-bind" : "--bind", work, work, "--chdir", work, ...argv,
  ];
}

const local = (command: string, cwd: string, env: Record<string, string>, timeoutMs: number): StepResult => result(spawnSync("sh", ["-c", command], { cwd, env, timeout: timeoutMs, encoding: "utf8", maxBuffer: STEP_BUFFER }));

/** Setup and check as this user; the agent under bubblewrap. Refuses without bwrap on PATH. */
export function processSandbox(opts: { bwrap?: string } = {}): Sandbox {
  const bwrap = opts.bwrap ?? "bwrap";
  if (spawnSync(bwrap, ["--version"], { stdio: "ignore" }).status !== 0) throw new IsolationError("--isolation process runs the agent under bubblewrap, and " + bwrap + " is not on PATH");
  return {
    isolation: "process",
    workPath: (work) => work,
    fixturesPath: (fixtures) => fixtures,
    homePath: (dir) => {
      mkdirSync(join(dir, "home"), { recursive: true });
      return join(dir, "home");
    },
    step: (_role, command, _task, o) => {
      if (o.separateDeliverables) {
        throw new IsolationError("separateDeliverables runs under --isolation docker");
      }
      const home = mkdtempSync(join(tmpdir(), "gse-step-home-"));
      try {
        return local(command, o.work, { ...o.env, HOME: home }, o.timeoutMs);
      } finally {
        removeTree(home);
      }
    },
    agent(_task, o) {
      const home = o.env.HOME;
      if (!home) throw new IsolationError("the agent's env has no HOME to bind into its bubblewrap session");
      if (o.root || o.mounts?.length) throw new IsolationError("a session with a work root or read-only mounts runs under --isolation docker");
      return {
        exec: (command, timeoutMs, input) => result(spawnSync(bwrap, bwrapArgs(o.work, home, command, o.readOnlyWork === true), { env: o.env, timeout: timeoutMs, encoding: "utf8", maxBuffer: STEP_BUFFER, input })),
        spawn: (argv, env = {}) => spawn(bwrap, bwrapArgv(o.work, home, argv, o.readOnlyWork === true), { env: { ...o.env, ...env }, stdio: ["pipe", "pipe", "pipe"] }),
        stop: () => {},
      };
    },
  };
}

/**
 * Vacuity's runner in containers: the control's temp root (work dir and HOME) and the tasks directory are mounted at
 * their own paths, so the env's paths hold inside, and nothing else of this machine is visible.
 */
export function dockerShell(image: string, fixtures: string, docker = "docker"): ShellRunner {
  return (command, { cwd, env, timeoutMs }): ShellResult => {
    const name = "gse-control-" + randomBytes(6).toString("hex");
    const root = dirname(cwd);
    const mounts = ["-v", root + ":" + root, ...(existsSync(fixtures) && !fixtures.startsWith(root + "/") ? ["-v", fixtures + ":" + fixtures + ":ro"] : [])];
    const r = dockerStep(docker, ["--rm", "--network", "none", "--user", uid(), ...HARDENING, ...mounts, "-w", cwd], ["--entrypoint", "sh", image, "-c", command], name, env, timeoutMs);
    return { exitCode: r.exitCode, timedOut: r.timedOut, stderr: r.stderr, ...(r.error ? { error: r.error } : {}) };
  };
}

/**
 * The runner for preflight's vacuity check and --lock under --isolation docker: the pinned trial image, or why there is
 * none (E_ISOLATION_UNSAFE with no daemon, E_IMAGE_STALE with no pin for this checkout's recipe). GSTACK_EVALS_DOCKER_BIN
 * names another docker client.
 */
export function containerRunner(tasksDir: string, env: Record<string, string | undefined> = process.env): { runner: ShellRunner; image: string } | { stop: { code: ReasonCode; message: string; fix?: string } } {
  const docker = env.GSTACK_EVALS_DOCKER_BIN || "docker";
  if (!dockerAvailable(docker)) return { stop: { code: "E_ISOLATION_UNSAFE", message: "no Docker daemon answered " + docker + " version, so under --isolation docker the vacuity check cannot run each task's setup, mutant and check in containers", fix: "Start Docker, or pass --isolation process on purpose; it is recorded in the verdict." } };
  const run: Runner = (_command, args, o) => dockerRun(docker, args, o);
  const pin = checkImagePin({ state: stateRoot(env), run });
  if (!pin.ok) return { stop: { code: pin.code, message: pin.message, ...(pin.fix ? { fix: pin.fix } : {}) } };
  return { runner: dockerShell(pin.pin.tag, tasksDir, docker), image: pin.pin.tag };
}
