// One Lane A trial (plan v3.2, "Execution, isolation and secrets"): setup in its own container, the state root seeded,
// the baseline snapshot, the agent with the work dir only, the filesystem delta imported against the baseline, and the
// check run on the grade tree from a read-only copy of the tasks directory. The answer key never enters the agent's
// environment: the tasks directory, the sidecar, mutants and hidden tasks reach setup and check only. Evaluator records
// (delta.json, trial.json, the steps' logs) sit beside the work dir, never inside it. The check reads a copy of delta.json
// in its tasks directory copy through SKILL_EVAL_DELTA; a tasks directory that holds that file's name, or a setup that
// writes it, is refused as invalid. A trial whose import dropped anything names those paths in its record (dropped),
// which the verdict reports as DELTA_DROPPED. When the import stood in for an escaping symlink, the grade tree is copied
// before the check runs; if the check passes, it runs again on that copy without the placeholders, and the trial passes
// only when that run passes too. A fail or an error in that run, or a copy that cannot be built, is a fail, never a
// missing cell.
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { ReasonCode } from "../errors/codes.ts";
import { judgeCheck } from "../skill-eval/contract/check.ts";
import type { SidecarTask } from "../skill-eval/contract/sidecar.ts";
import { FIXTURES_VAR, type ContractTask } from "../skill-eval/contract/tasks.ts";
import type { Category } from "../usersim/classifier.ts";
import type { ProviderStop, SessionEnd, Termination, TokenUsage, TrialRecord } from "../types.ts";
import { compressTrialArtifacts, toTrialArtifacts, type ArtifactBoundsConfig, type ArtifactReceipt, type TrialArtifacts } from "./artifacts.ts";
import { removeTree, type CleanupOptions } from "./cleanup.ts";
import { importDelta, PLACEHOLDER, snapshot, type Delta } from "./delta.ts";
import { DELTA_VAR, EVAL_SUBJECT_ENV, trialEnv, TrialEnvError } from "./env.ts";
import { formatOfferingLine, loadLocalSkillIndex, MAX_SANDBOX_TELEMETRY_BYTES, OFFERING_TELEMETRY_FILE, OfferingIsolationError, parseOfferingTelemetry, prepareArmIndexMount, readSandboxOfferingTelemetry, reconcileOfferingTurns, sanitizeOfferingForCustody, serializeLocalSkillIndex, summarizeOfferingTelemetry, type OfferingConfig, type OfferingSummary } from "./offering.ts";
import { DeliverableStageError } from "./reward.ts";
import { IsolationError, resolveResourceEnvelope, type AgentSession, type ReadOnlyMount, type ResourceEnvelope, type Sandbox, type SeparateDeliverablesOptions, type StepResult } from "./sandbox.ts";
import { seedStateRoot, type Proactive } from "./state-root.ts";
import { classifyFailure, type FailureClass, type InfraErrorKind } from "./stop-codes.ts";

/** What a host adapter (U10) or the replay driver reports for one session. */
export interface AgentOutcome {
  turns: string[];
  termination: Termination;
  /** Whether the model produced any output (non-empty text or thinking, a thinking block with a non-empty signature, or a tool call); set by drivers that see each assistant message. */
  model_output?: boolean;
  /** Whether the main agent wrote any text block, apart from the AskUserQuestion questions turns also hold. */
  text_output?: boolean;
  /** The agent CLI's exit code and signal when it exited on its own; null for both when the adapter's abort or teardown killed it. */
  exit_code?: number | null;
  signal?: string | null;
  /** Milliseconds of the evaluator's own event-loop stall the session clock credited back to the session, at most a tenth of its timeout; set by drivers whose clock credits stalls. */
  credited_stall_ms?: number;
  /** How the session ended against the background work it started; set by drivers that track it (Claude Code). */
  session_end?: SessionEnd;
  opened: boolean | null;
  files_read: string[];
  asked: (Category | null)[];
  /** Questions the session asked through its host's question tool that got no answer; set by drivers where that can happen (Codex). */
  unanswered?: number;
  /** How the provider said the request ended; set by the judge adapter. */
  provider_stop?: ProviderStop;
  usage: TokenUsage | null;
  cost_micros: number | null;
  agent_turns: number | null;
  loaded_bytes: number | null;
  /** Session-level offering telemetry counters derived strictly from offering.jsonl (diagnostic; never gates verdicts). */
  offering?: OfferingSummary;
  /** Compressed bounded trial artifact receipt (sizes and sha256, plus optional diagnostic metadata). */
  artifacts?: TrialArtifacts | ArtifactReceipt;
}

export interface AgentDriver {
  /** Names and values the driver adds to the agent's env: the session bearer, the proxy base URL, host settings. */
  env?: Record<string, string>;
  run(session: AgentSession, task: ContractTask, timeoutMs: number): Promise<AgentOutcome>;
}

export interface TrialSpec {
  cell: { model: string; arm: string; round: 1 | 2; trial: number };
  task: ContractTask;
  entry?: SidecarTask;
  /** The tasks file's directory. */
  tasksDir: string;
  sandbox: Sandbox;
  agent: AgentDriver;
  /** The trial's evaluator-side directory. The work dir is <dir>/work/<task id>, so no task id can name an evaluator tree. */
  dir: string;
  timeoutS: number;
  proactive?: Proactive;
  /** The agent's network (the trial network when a proxy serves it); none by default. */
  network?: string | null;
  /** The evaluator's environment, which the task's declared variables are read from. */
  source?: Record<string, string | undefined>;
  /** Keep the work, baseline and grade trees after the trial. */
  keep?: boolean;
  /** Before the trees are removed, every regular file under the work dir named name is copied to the same relative path
   * under to, byte for byte, such as a ceo-outcome session's ceo-review.md; a symlink is never followed. */
  copyOut?: { name: string; to: string };
  /** Before the trees are removed, after copyOut: copies out a session's gate record from the work dir and returns trial.json's
   * gate and any copy failures, which join logs.copy_out (an enforced ceo-outcome session; src/trial/review/skill-gates.ts). */
  gate?: (work: string) => { copy_out: string[]; gate: unknown };
  /** Before the trees are removed, after copyOut: the directory <work dir>/from is copied to to, regular files and
   * directories only, symlinks skipped, such as a product-value session's gstack state root. Failures join logs.copy_out. */
  copyDir?: { from: string; to: string };
  /** How the trees are removed (src/trial/cleanup.ts): an image removes root-owned leftovers. */
  cleanup?: CleanupOptions;
  /** Keys appended to the gstack state root's config.yaml after the seed: a stack cell's gstack config (src/arms/cells.ts). */
  stateConfig?: Record<string, string>;
  /** Files written at the top of the gstack state root after the seed, such as a plan run's global question preferences. */
  stateFiles?: Record<string, string>;
  /** Files written over the same name in each projects/<slug>/ the unit ships under the state root, such as a plan run's never-ask preferences. */
  stateProjectFiles?: Record<string, string>;
  /** A directory copied into the work dir before setup, such as a review unit's repository; it never holds an answer key. */
  seed?: string;
  /** Optional arm-specific transform run on the copied work dir before the baseline snapshot and agent container start. */
  prepareWork?: (work: string) => void;
  /** The agent sees the work dir at the sandbox's work root (/work in docker) instead of under its task id. */
  root?: boolean;
  /** Host files and directories the agent sees read-only, such as an eng-review eng phase session's rendered input. */
  mounts?: readonly ReadOnlyMount[];
  /** false: no gstack state root is seeded and no GSTACK_STATE_ROOT or GSTACK_HOME is set (an arm with no gstack). */
  stateRoot?: false;
  /** Like copyDir, for more directories, after it. */
  copyDirs?: ReadonlyArray<{ from: string; to: string }>;
  /** Optional arm-scoped offering resolver and per-turn telemetry configuration. */
  offering?: OfferingConfig;
  /** Optional zstd compression and bounding config applied to trial artifacts at trial close. */
  artifacts?: ArtifactBoundsConfig;
  /** Optional Docker resource envelope (floor vs bounded spike ceiling) applied to trial steps and agent container. */
  resources?: ResourceEnvelope;
  /** Optional Harbor-compatible separate verifier mode staging only declared deliverables for the check step. */
  separateDeliverables?: SeparateDeliverablesOptions;
}

export interface TrialProvenance {
  host_cpus: number;
  host_memory_mb: number;
  started_at_utc: string;
  finished_at_utc: string;
  resource_floor_mb?: number;
  resource_ceiling_mb?: number;
}

/** Builds deterministic host and runtime provenance metadata stamped onto every trial receipt. */
export function collectTrialProvenance(opts: {
  startedAtMs: number;
  finishedAtMs: number;
  resources?: ResourceEnvelope;
  hostCpus?: number;
  hostMemoryMb?: number;
}): TrialProvenance {
  const resolved = resolveResourceEnvelope(opts.resources);
  const hostCpus = opts.hostCpus ?? (cpus().length || 1);
  const hostMemoryMb = opts.hostMemoryMb ?? Math.floor(totalmem() / (1024 * 1024));
  return {
    host_cpus: hostCpus,
    host_memory_mb: hostMemoryMb,
    started_at_utc: new Date(opts.startedAtMs).toISOString(),
    finished_at_utc: new Date(opts.finishedAtMs).toISOString(),
    ...(resolved?.memoryReservationMb !== undefined ? { resource_floor_mb: resolved.memoryReservationMb } : {}),
    ...(resolved?.memoryLimitMb !== undefined ? { resource_ceiling_mb: resolved.memoryLimitMb } : {}),
  };
}

export interface TrialRun {
  record: TrialRecord;
  delta: Delta | null;
  /** Where the trial's records are. */
  dir: string;
  /** Why a tree is still on disk after the trial (CLEANUP_INCOMPLETE), one line per tree; also in trial.json. */
  leftovers: string[];
  /** Deterministic host and runtime provenance stamped into trial.json. */
  provenance: TrialProvenance;
  /** Separates infrastructure errors from scored model failures so infra glitches are never miscounted as zero-scores. */
  failure_class: FailureClass;
  /** Specific infrastructure error kind when failure_class is infra_error, else null. */
  infra_error: InfraErrorKind | null;
  /** Custody-safe offering summary counters derived from offering.jsonl, when offering telemetry was enabled. */
  offering?: OfferingSummary;
  /** Custody-safe artifact size and digest receipt, when artifact compression ran at trial close. */
  artifacts?: TrialArtifacts | ArtifactReceipt;
}

const PATH = "/usr/local/bin:/usr/bin:/bin";
/** The check's copy of delta.json, in the trial's copy of the tasks directory. */
const DELTA_FILE = ".skill-eval-delta.json";
const tail = (r: StepResult) => r.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 300);

/** Copies each regular file named name under root to the same relative path under to; symlinks are skipped, never followed.
 * Returns one line for each directory it could not read and each file it could not copy, so one bad entry never drops the rest. */
export function copyNamed(root: string, name: string, to: string, rel = ""): string[] {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch (e) {
    return [String(e)];
  }
  return entries.flatMap((e) => {
    const path = join(rel, e.name);
    if (e.isDirectory()) return copyNamed(root, name, to, path);
    if (!e.isFile() || e.name !== name) return [];
    try {
      mkdirSync(join(to, rel), { recursive: true });
      copyFileSync(join(root, path), join(to, path));
      return [];
    } catch (err) {
      return [String(err)];
    }
  });
}

/** Copies the tree at from to to, regular files and directories only; a symlink is skipped, never followed, and a missing from copies nothing. Returns one line per entry it could not copy. */
export function copyDir(from: string, to: string, rel = ""): string[] {
  if (!rel && !lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) return [];
  let entries;
  try {
    mkdirSync(join(to, rel), { recursive: true });
    entries = readdirSync(join(from, rel), { withFileTypes: true });
  } catch (e) {
    return [String(e)];
  }
  return entries.flatMap((e) => {
    const path = join(rel, e.name);
    if (e.isDirectory()) return copyDir(from, to, path);
    if (!e.isFile()) return [];
    try {
      copyFileSync(join(from, path), join(to, path));
      return [];
    } catch (err) {
      return [String(err)];
    }
  });
}

export async function runTrial(spec: TrialSpec): Promise<TrialRun> {
  const started = Date.now();
  const { task, sandbox } = spec;
  const work = join(spec.dir, "work", task.id);
  const baseline = join(spec.dir, "baseline");
  const grade = join(spec.dir, "grade");
  const bare = join(spec.dir, "grade-bare");
  const fixtures = join(spec.dir, "fixtures");
  const timeoutMs = (spec.entry?.timeout_s ?? spec.timeoutS) * 1000;
  mkdirSync(work, { recursive: true });
  if (spec.seed) cpSync(spec.seed, work, { recursive: true, verbatimSymlinks: true });
  spec.prepareWork?.(work);
  cpSync(spec.tasksDir, fixtures, { recursive: true });
  const workPath = sandbox.workPath(work, task.id, spec.root);
  const home = sandbox.homePath(spec.dir);
  const declared = spec.entry?.env ?? [];
  const source = spec.source ?? process.env;
  const effectiveResources = resolveResourceEnvelope(spec.resources ?? sandbox.resources);
  const logs: Record<string, unknown> = {};
  let offeringSummary: OfferingSummary | undefined;
  let artifactReceipt: TrialArtifacts | ArtifactReceipt | undefined;
  let sandboxTelemetryUpdated = false;
  let infraDiag: {
    exit_code?: number | null;
    timed_out?: boolean;
    oom_killed?: boolean;
    stderr?: string;
    error?: string;
    sandbox_step?: "setup" | "check" | "agent_container";
  } | null = null;
  const record: TrialRecord = {
    ...spec.cell, task: task.id, termination: { kind: "completed" }, turns: [], check: null, judge: null, opened: null, files_read: [], asked: [],
    usage: null, cost_micros: null, wall_ms: null, agent_turns: null, loaded_bytes: null, metrics: {},
  };
  const finish = (delta: Delta | null): TrialRun => {
    const finished = Date.now();
    record.wall_ms = finished - started;
    const provenance = collectTrialProvenance({ startedAtMs: started, finishedAtMs: finished, resources: effectiveResources });
    const classification = classifyFailure({
      termination: record.termination,
      grade: record.check === true ? "pass" : record.check === false ? "fail" : null,
      exit_code: infraDiag ? infraDiag.exit_code : record.termination.kind === "completed" ? null : record.exit_code,
      signal: record.termination.kind === "completed" ? null : record.signal,
      oom_killed: infraDiag ? infraDiag.oom_killed : sandbox.isolation === "docker" ? false : undefined,
      timed_out: infraDiag?.timed_out,
      stderr: infraDiag?.stderr,
      error: infraDiag?.error,
      sandbox_step: infraDiag?.sandbox_step,
    });
    if (spec.copyOut) {
      const failures = copyNamed(work, spec.copyOut.name, spec.copyOut.to);
      if (failures.length) logs.copy_out = failures;
    }
    for (const c of [...(spec.copyDir ? [spec.copyDir] : []), ...(spec.copyDirs ?? [])]) {
      const failures = copyDir(join(work, c.from), c.to).map((f) => c.from + ": " + f);
      if (failures.length) logs.copy_out = [...((logs.copy_out as string[] | undefined) ?? []), ...failures];
    }
    const gate = spec.gate?.(work);
    if (gate?.copy_out.length) logs.copy_out = [...((logs.copy_out as string[] | undefined) ?? []), ...gate.copy_out];
    const leftovers = spec.keep ? [] : [work, baseline, grade, bare, fixtures].flatMap((tree) => removeTree(tree, spec.cleanup) ?? []);
    if (leftovers.length) logs.leftovers = leftovers;
    if (offeringSummary) {
      offeringSummary = sanitizeOfferingForCustody(offeringSummary);
      record.offering_summary = offeringSummary;
    }
    if (spec.artifacts && (!artifactReceipt || sandboxTelemetryUpdated)) {
      try {
        artifactReceipt = compressTrialArtifacts({ trialDir: spec.dir, config: spec.artifacts }).receipt;
      } catch (error) {
        artifactReceipt = undefined;
        logs.artifacts_error = error instanceof Error ? error.message : String(error);
      }
    }
    if (artifactReceipt) {
      record.artifacts = toTrialArtifacts(artifactReceipt);
    }
    writeFileSync(
      join(spec.dir, "trial.json"),
      JSON.stringify(
        {
          record,
          delta,
          logs,
          provenance,
          failure_class: classification.failure_class,
          infra_error: classification.infra_error,
          ...(gate ? { gate: gate.gate } : {}),
          ...(offeringSummary ? { offering: offeringSummary } : {}),
          ...(artifactReceipt ? { artifacts: artifactReceipt } : {}),
        },
        null,
        2,
      ) + "\n",
    );
    return {
      record,
      delta,
      dir: spec.dir,
      leftovers,
      provenance,
      failure_class: classification.failure_class,
      infra_error: classification.infra_error,
      ...(offeringSummary ? { offering: offeringSummary } : {}),
      ...(artifactReceipt ? { artifacts: artifactReceipt } : {}),
    };
  };
  const missing = (code: ReasonCode, why: string): TrialRun => {
    record.termination = { kind: "missing", code };
    logs.missing = why;
    return finish(null);
  };
  if (spec.separateDeliverables && sandbox.isolation !== "docker") {
    throw new IsolationError("separateDeliverables runs under --isolation docker");
  }
  try {
    if (lstatSync(join(fixtures, DELTA_FILE), { throwIfNoEntry: false })) return missing("E_TASKS_INVALID", "the tasks directory holds " + DELTA_FILE + ", a name the evaluator reserves for the check's copy of delta.json");
    const childEnv = (role: "setup" | "check", state: Record<string, string>) => trialEnv(role, { PATH, HOME: home, LANG: "C.UTF-8", TERM: "dumb", [FIXTURES_VAR]: sandbox.fixturesPath(fixtures), ...state }, declared, source);
    const stateVars = (path: string) => ({ GSTACK_STATE_ROOT: path + "/.gstack-home", GSTACK_HOME: path + "/.gstack-home" });
    if (task.setup !== undefined) {
      const r = sandbox.step("setup", task.setup, task.id, { work, fixtures, env: childEnv("setup", stateVars(workPath)), timeoutMs, ...(effectiveResources ? { resources: effectiveResources } : {}) });
      logs.setup = { exitCode: r.exitCode, timedOut: r.timedOut, ...(r.oomKilled ? { oomKilled: true } : {}), ...(r.cleanupWarning ? { cleanupWarning: r.cleanupWarning } : {}), stderr: tail(r) };
      if (r.exitCode !== 0) {
        const setupInfra = r.oomKilled === true || r.oomInspectFailed === true || r.daemonFailed === true;
        infraDiag = { exit_code: r.exitCode, timed_out: r.timedOut, oom_killed: r.oomKilled, stderr: r.stderr, error: r.error, sandbox_step: "setup" };
        return missing(
          setupInfra ? "E_INFRA_FAILURE" : "E_TASKS_INVALID",
          "setup " +
            (r.oomKilled
              ? "was OOM-killed (exit 137)"
              : r.oomInspectFailed
                ? "exited 137 and OOM state inspection failed"
                : r.daemonFailed
                  ? "failed to start container (docker exit 125)"
                  : r.timedOut
                    ? "timed out"
                    : "exited " + r.exitCode) +
            ": " +
            tail(r),
        );
      }
    }
    const stateEnv = spec.stateRoot === false ? {} : seedStateRoot(work, workPath, spec.proactive ?? "core", spec.stateConfig, spec.stateFiles, spec.stateProjectFiles);
    const offeringMounts: ReadOnlyMount[] = [...(spec.mounts ?? [])];
    const offeringEnv: Record<string, string> = {};
    let safeSandboxTelemetryRel: string | null = null;
    if (spec.offering) {
      const expectedArm = spec.offering.arm ?? spec.cell.arm;
      const evaluatorCanInject =
        spec.offering.mode !== "none" &&
        spec.offering.injectPrompt !== false &&
        (spec.offering.index !== undefined || spec.offering.resolver !== undefined);
      if (evaluatorCanInject && spec.offering.sandboxTelemetryRelPath) {
        throw new OfferingIsolationError(
          "ambiguous offering delivery: set injectPrompt: false when collecting sandbox hook telemetry alongside an evaluator index or resolver",
        );
      }
      if (spec.offering.index !== undefined) {
        const loadedIndex = loadLocalSkillIndex(spec.offering.index, spec.offering.forbiddenSlugs, expectedArm, spec.offering.allowedIndexArms);
        if (sandbox.isolation === "docker" && spec.offering.mode !== "none" && !evaluatorCanInject) {
          const mounted = prepareArmIndexMount({
            dir: spec.dir,
            index: loadedIndex,
            mode: spec.offering.mode,
            forbiddenSlugs: spec.offering.forbiddenSlugs,
            expectedArm,
            allowedIndexArms: spec.offering.allowedIndexArms,
          });
          offeringMounts.push(mounted.mount);
          Object.assign(offeringEnv, mounted.env);
          logs.offering_index_sha256 = mounted.indexSha256;
        } else {
          logs.offering_index_sha256 = serializeLocalSkillIndex(loadedIndex).sha256;
          if (!evaluatorCanInject) {
            offeringEnv.GSTACK_EVAL_RESOLVER_MODE = spec.offering.mode;
          }
        }
      } else if (!evaluatorCanInject) {
        offeringEnv.GSTACK_EVAL_RESOLVER_MODE = spec.offering.mode;
      }
      if (spec.offering.sandboxTelemetryRelPath) {
        const cleaned = spec.offering.sandboxTelemetryRelPath.replace(/^\/+/, "");
        if (!cleaned || cleaned.includes("..") || !/^[A-Za-z0-9._/-]+$/.test(cleaned)) {
          throw new OfferingIsolationError("invalid sandboxTelemetryRelPath: " + JSON.stringify(spec.offering.sandboxTelemetryRelPath));
        }
        safeSandboxTelemetryRel = cleaned;
        offeringEnv.GSTACK_EVAL_OFFERING_TELEMETRY = home.replace(/\/+$/, "") + "/" + cleaned;
      }
    }
    snapshot(work, baseline);
    const session = sandbox.agent(task.id, { work, env: trialEnv("agent", { PATH, HOME: home, LANG: "C.UTF-8", TERM: "dumb", [EVAL_SUBJECT_ENV]: "1", ...stateEnv, ...offeringEnv, ...spec.agent.env }, declared, source), network: spec.network ?? null, ...(spec.root ? { root: true } : {}), ...(offeringMounts.length ? { mounts: offeringMounts } : {}), ...(effectiveResources ? { resources: effectiveResources } : {}) });
    let outcome: AgentOutcome | undefined;
    let dockerDiagPath: string | null = null;
    let agentOomKilled = false;
    try {
      outcome = await spec.agent.run(session, task, timeoutMs);
      if (safeSandboxTelemetryRel && sandbox.isolation === "docker") {
        try {
          const r = session.exec(
            'f="$HOME/' + safeSandboxTelemetryRel + '"; [ -f "$f" ] && [ ! -h "$f" ] && head -c ' + (MAX_SANDBOX_TELEMETRY_BYTES + 1) + ' -- "$f"',
            5_000,
          );
          if (r.exitCode === 0 && r.stdout.length > 0) {
            dockerDiagPath = join(spec.dir, ".sandbox-offering-diag.jsonl");
            writeFileSync(dockerDiagPath, r.stdout);
          }
        } catch {
          dockerDiagPath = null;
        }
      }
    } finally {
      try {
        agentOomKilled = session.inspectOomKilled?.() ?? false;
      } catch {
        agentOomKilled = false;
      }
      session.stop();
    }
    if (outcome.offering) {
      offeringSummary = sanitizeOfferingForCustody(outcome.offering);
    }
    if (spec.offering && safeSandboxTelemetryRel) {
      const totalTurns =
        outcome.offering !== undefined
          ? outcome.offering.turns_total
          : Math.max(outcome.turns.length, outcome.agent_turns ?? 0);
      let diag: ReturnType<typeof readSandboxOfferingTelemetry>;
      if (sandbox.isolation === "docker") {
        if (dockerDiagPath) {
          diag = readSandboxOfferingTelemetry(dockerDiagPath, {
            defaultResolverMode: spec.offering.mode,
            targetSkill: spec.offering.targetSkill,
            forbiddenSlugs: spec.offering.forbiddenSlugs,
            maxTurn: totalTurns,
          });
          rmSync(dockerDiagPath, { force: true });
        } else {
          diag = { rows: [], diagnostic_warnings: ["sandbox offering telemetry unavailable in docker container"] };
        }
      } else {
        diag = readSandboxOfferingTelemetry(join(home, safeSandboxTelemetryRel), {
          defaultResolverMode: spec.offering.mode,
          targetSkill: spec.offering.targetSkill,
          forbiddenSlugs: spec.offering.forbiddenSlugs,
          maxTurn: totalTurns,
        });
      }
      if (diag.diagnostic_warnings.length) logs.offering_diagnostic_warnings = diag.diagnostic_warnings;
      const hostTelemetry = join(spec.dir, "host", OFFERING_TELEMETRY_FILE);
      const targetTelemetry = existsSync(hostTelemetry) ? hostTelemetry : join(spec.dir, OFFERING_TELEMETRY_FILE);
      const existingRaw = existsSync(targetTelemetry) ? readFileSync(targetTelemetry, "utf8") : null;
      const evaluatorOnlyObserves = spec.offering.injectPrompt === false &&
        (spec.offering.index !== undefined || spec.offering.resolver !== undefined);
      const rows = evaluatorOnlyObserves || existingRaw === null
        ? diag.rows
        : [...parseOfferingTelemetry(existingRaw), ...diag.rows];
      const reconciled = reconcileOfferingTurns({ totalTurns, rows, resolverMode: spec.offering.mode });
      const jsonlBody = reconciled.map(formatOfferingLine).join("\n") + (reconciled.length ? "\n" : "");
      if (existingRaw !== jsonlBody) {
        writeFileSync(targetTelemetry, jsonlBody);
        sandboxTelemetryUpdated = true;
      }
      offeringSummary = sanitizeOfferingForCustody(summarizeOfferingTelemetry(jsonlBody));
    }
    if (outcome.artifacts) artifactReceipt = outcome.artifacts;
    Object.assign(record, { turns: outcome.turns, termination: outcome.termination, model_output: outcome.model_output, text_output: outcome.text_output, exit_code: outcome.exit_code, signal: outcome.signal, credited_stall_ms: outcome.credited_stall_ms, session_end: outcome.session_end, opened: outcome.opened, files_read: outcome.files_read, asked: outcome.asked, ...(outcome.unanswered === undefined ? {} : { unanswered: outcome.unanswered }), ...(outcome.provider_stop === undefined ? {} : { provider_stop: outcome.provider_stop }), usage: outcome.usage, cost_micros: outcome.cost_micros, agent_turns: outcome.agent_turns, loaded_bytes: outcome.loaded_bytes });
    if (agentOomKilled && outcome.exit_code !== 0) {
      infraDiag = {
        exit_code: outcome.exit_code ?? 137,
        oom_killed: true,
        sandbox_step: "agent_container",
      };
      if (outcome.termination.kind === "completed" || outcome.termination.kind === "arm_failure") {
        record.termination = { kind: "missing", code: "E_INFRA_FAILURE" };
        logs.missing = "agent container was OOM-killed (Docker OOMKilled)";
        return finish(null);
      }
    }
    if (outcome.termination.kind !== "completed") return finish(null);
    snapshot(baseline, grade);
    const delta = importDelta(baseline, work, grade, spec.entry?.paths);
    const deltaJson = JSON.stringify(delta, null, 2) + "\n";
    writeFileSync(join(spec.dir, "delta.json"), deltaJson);
    if (delta.dropped.length) record.dropped = delta.dropped.map((d) => d.path);
    if (task.check !== undefined) {
      if (lstatSync(join(fixtures, DELTA_FILE), { throwIfNoEntry: false })) return missing("E_TASKS_INVALID", "setup wrote " + DELTA_FILE + ", a name the evaluator reserves for the check's copy of delta.json");
      const mode = statSync(fixtures).mode & 0o7777;
      chmodSync(fixtures, mode | 0o700);
      try {
        writeFileSync(join(fixtures, DELTA_FILE), deltaJson, { flag: "wx" });
      } finally {
        chmodSync(fixtures, mode);
      }
      const check = (tree: string, isBare = false) => {
        const path = sandbox.workPath(tree, task.id);
        const separateOpts = spec.separateDeliverables
          ? isBare
            ? { deliverables: spec.separateDeliverables.deliverables }
            : spec.separateDeliverables
          : undefined;
        let r: StepResult;
        try {
          r = sandbox.step("check", task.check!, task.id, {
            work: tree,
            fixtures,
            env: childEnv("check", { ...stateVars(path), [DELTA_VAR]: sandbox.fixturesPath(fixtures) + "/" + DELTA_FILE }),
            timeoutMs,
            ...(effectiveResources ? { resources: effectiveResources } : {}),
            ...(separateOpts ? { separateDeliverables: separateOpts } : {}),
          });
        } catch (error) {
          if (error instanceof DeliverableStageError) {
            if (error.causeKind === "submission") {
              return {
                raw: null as StepResult | null,
                oom: false,
                infraFailure: false,
                log: { exitCode: null, timedOut: false, stderr: error.message },
                verdict: { kind: "fail" } as const,
              };
            }
            return {
              raw: null as StepResult | null,
              oom: false,
              infraFailure: true,
              log: { exitCode: null, timedOut: false, stderr: error.message },
              verdict: { kind: "error", reason: "deliverable staging config error: " + error.message } as const,
            };
          }
          throw error;
        }
        const confirmedOom = r.oomKilled === true;
        const inspectFailedOom = r.oomInspectFailed === true;
        const dockerDaemonError = r.daemonFailed === true;
        const infraFailure = confirmedOom || inspectFailedOom || dockerDaemonError;
        const verdict = confirmedOom
          ? ({ kind: "error", reason: "check container was OOM-killed (Docker OOMKilled)" } as const)
          : inspectFailedOom
            ? ({ kind: "error", reason: "check exited 137 and Docker OOM state inspection failed" } as const)
            : dockerDaemonError
              ? ({ kind: "error", reason: "docker failed to start check container (exit 125)" } as const)
              : judgeCheck(r, path);
        return {
          raw: r,
          oom: confirmedOom,
          infraFailure,
          log: {
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            ...(confirmedOom ? { oomKilled: true } : {}),
            ...(r.cleanupWarning ? { cleanupWarning: r.cleanupWarning } : {}),
            stderr: tail(r),
          },
          verdict,
        };
      };
      const placeholders = delta.dropped.map((d) => d.path).filter((p) => existsSync(join(grade, p, PLACEHOLDER)));
      let copyFailure: unknown;
      if (placeholders.length) {
        try {
          snapshot(grade, bare);
        } catch (error) {
          copyFailure = error;
        }
      }
      const first = check(grade, false);
      logs.check = first.log;
      if (first.raw?.staged) logs.staged_deliverables = { artifacts: first.raw.staged.artifacts.length, missing: first.raw.staged.missing, regrade_inputs_sha256: first.raw.staged.regrade_inputs_sha256 };
      if (first.verdict.kind === "error") {
        infraDiag = {
          exit_code: first.raw?.exitCode,
          timed_out: first.raw?.timedOut,
          oom_killed: first.oom || undefined,
          stderr: first.raw?.stderr,
          error: first.raw?.error,
          sandbox_step: "check",
        };
        record.termination = { kind: "missing", code: "E_VERIFIER" };
        logs.missing = first.verdict.reason;
        return finish(delta);
      }
      record.check = first.verdict.kind === "pass";
      if (!record.check || !placeholders.length) return finish(delta);
      try {
        if (copyFailure !== undefined) throw copyFailure;
        for (const p of placeholders) {
          const parent = dirname(join(bare, p));
          const mode = statSync(parent).mode & 0o7777;
          chmodSync(parent, mode | 0o700);
          rmSync(join(bare, p), { recursive: true, force: true });
          chmodSync(parent, mode);
        }
      } catch (error) {
        logs.check_bare = { error: "the copy without placeholders could not be built: " + (error instanceof Error ? error.message : String(error)) };
        record.check = false;
        return finish(delta);
      }
      const second = check(bare, true);
      logs.check_bare = second.log;
      if (second.infraFailure) {
        infraDiag = {
          exit_code: second.raw?.exitCode,
          timed_out: second.raw?.timedOut,
          oom_killed: second.oom || undefined,
          stderr: second.raw?.stderr,
          error: second.raw?.error,
          sandbox_step: "check",
        };
        record.check = null;
        record.termination = { kind: "missing", code: "E_VERIFIER" };
        logs.missing = second.verdict.kind === "error" ? second.verdict.reason : "bare check failed due to infrastructure error";
        return finish(delta);
      }
      record.check = second.verdict.kind === "pass";
    }
    return finish(delta);
  } catch (error) {
    if (error instanceof TrialEnvError) return missing("E_TASKS_INVALID", "env: " + error.message);
    throw error;
  }
}
