// Preflight (interface v0.4, "Preflight and the vacuity check"): the free checks every paid command runs before any
// spend, and gstack-evals preflight runs alone. In order: the contract (sanity), the host, the model policy, keys by
// name, the vacuity check, the lock, the ledger and the spend cap, the PDF flag, free disk on a real host, and last
// the host adapter.
//
// Vacuity runs before the lock step, so an unlocked task set gets its vacuity and sanity verdict before anyone runs
// --lock, and skill-eval --lock itself refuses a set that fails them (GST-109 decision 1: a rebuilt set, such as the
// office-hours set gstack rebuilt in U12, is a new set that is checked and locked fresh; the CLI keeps no numbers
// across task sets). Every step that can run does, so one call reports every stop.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ASYNC_QUESTION_MODELS, offersAsyncQuestion } from "../../adapters/codex/driver.ts";
import { cellFor } from "../../arms/cells.ts";
import type { ReasonCode } from "../../errors/codes.ts";
import { usd } from "../../runner/ledger/money.ts";
import { ledgerStatus, sharedRun, stageRoom } from "../../runner/ledger/ledger.ts";
import { openLocalLedger, type LocalLedger } from "../../runner/ledger/local.ts";
import { remoteMount, type Mount, readMounts } from "../../runner/ledger/paths.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { ARM_REPO, stateRoot } from "../../trial/image.ts";
import { isInteractive, loadContract, type Contract } from "../contract/sidecar.ts";
import type { ContractTask } from "../contract/tasks.ts";
import { checkVacuity, type ShellRunner, type VacuityReport } from "../contract/vacuity.ts";
import { readSkillFiles } from "../lock/contract-lines.ts";
import { owningSkill } from "../lock/cli.ts";
import { LOCK_FILE, lockCommit, lockDrift, readLock, type Lock } from "../lock/lock.ts";
import type { GateEvidence } from "../verdict/lock.ts";
import { rederiveLock } from "../verdict/lock.ts";
import {
  PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS,
  runPreflightGate,
  shouldEnforcePreflightGate,
  type FetchLike,
  type OpenRouterApiFormat,
  type PreflightGateProof,
  type PreflightGateReport,
  type PreflightMeteringOptions,
  type PreflightProvider,
  type PreflightTarget,
  type SelftestRunner,
} from "../../rig/preflight-gate.ts";
import { HOST_PROVIDERS, type Call } from "./call.ts";
import { plan, type Plan } from "./dry-run.ts";
import { DEFAULT_POLICY, familyOf, modelProblem, providerOf, type PolicyProvider } from "./policy.ts";

interface ResumeRunFile {
  run_id?: string;
  committed_before?: number;
  held_before?: number;
  recovery?: { lease_id?: string } | null;
  ended?: { committed?: number; held?: number };
}

function readResumeRunFile(dir: string): { ok: true; data: ResumeRunFile | null } | { ok: false } {
  const file = join(dir, "run.json");
  if (!existsSync(file)) return { ok: true, data: null };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
    const runId = (parsed as ResumeRunFile).run_id;
    if (typeof runId !== "string" || !runId.length) return { ok: false };
    return { ok: true, data: parsed as ResumeRunFile };
  } catch {
    return { ok: false };
  }
}

export const PROVIDER_KEYS: Record<PolicyProvider, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY" };

export interface Stop {
  code: ReasonCode;
  message: string;
  fix?: string;
}

export interface PreflightReport {
  stops: Stop[];
  warnings: { code: ReasonCode; message: string }[];
  /** One line per step that passed. */
  passed: string[];
  contract: Contract | null;
  /** The tasks the run uses, after --tasks-only. */
  tasks: ContractTask[];
  plan: Plan | null;
  vacuity: VacuityReport | null;
  lock: { lock: Lock; commit: string; gate: GateEvidence | null } | null;
  /** Names of the variables preflight read, never their values. */
  env_names: string[];
  /** In-process proof minted when runLivePreflightGate passes, avoiding duplicate live probes in runOnRealHost. */
  gateProof?: PreflightGateProof | null;
}

export interface PreflightOptions {
  env?: Record<string, string | undefined>;
  /** --dry-run: the contract, host, policy and plan only; no key, ledger, lock or vacuity step. */
  dryRun?: boolean;
  /** The host adapter's own readiness, checked last; null when it is ready. */
  host: () => Stop | null;
  runner?: ShellRunner;
  /** Why no container runner was given under --isolation docker (U9's containerRunner: no daemon, or no pinned trial image). */
  isolationStop?: Stop;
  mounts?: Mount[];
  /** The filesystems a real-host call fills and what each has free (diskReadings); absent on the fake host and under --dry-run. */
  disk?: DiskReading[];
}

export interface DiskReading {
  /** What the call keeps there: the state root, Docker's root dir, or both on one filesystem. */
  what: string;
  path: string;
  /** Bytes free to this user. */
  free: number;
  /** Bytes a real-host call can need there at its peak. */
  need: number;
}

/** A real-host call's peak on each filesystem it fills, from a measured call (docs/rig.md, "Disk space"): installs, retained trees and the trial image tar under the state root; arm images and build cache under Docker's root dir. */
export const DISK_NEED = { state: 10e9, docker: 10e9 };

/** Free space on the state root's filesystem and on Docker's root dir's, one reading per filesystem. A path not made yet is read at its nearest parent; a root dir that is not on this machine (Docker Desktop's VM) or that docker info cannot name is not read. */
export function diskReadings(env: Record<string, string | undefined>): DiskReading[] {
  const state = stateRoot(env);
  let at = resolve(state);
  while (!existsSync(at)) at = dirname(at);
  const free = (path: string) => {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  };
  const info = spawnSync(env.GSTACK_EVALS_DOCKER_BIN || "docker", ["info", "--format", "{{.DockerRootDir}}"], { encoding: "utf8", timeout: 30_000 });
  const docker = info.status === 0 ? info.stdout.trim() : "";
  if (!docker.startsWith("/") || !existsSync(docker)) return [{ what: "the state root", path: state, free: free(at), need: DISK_NEED.state }];
  if (statSync(docker).dev === statSync(at).dev) return [{ what: "the state root and Docker's root dir", path: state, free: free(at), need: DISK_NEED.state + DISK_NEED.docker }];
  return [{ what: "the state root", path: state, free: free(at), need: DISK_NEED.state }, { what: "Docker's root dir", path: docker, free: free(docker), need: DISK_NEED.docker }];
}

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");
const show = (path: string) => {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") ? rel : path;
};

/** A task sends a PDF when its prompt, setup, check or mutant names one, or when it has a setup and its fixtures hold one. */
function pdfTasks(contract: Contract, tasks: readonly ContractTask[]): string[] {
  const hasPdf = (dir: string, depth: number): boolean =>
    readdirSync(dir).some((name) => {
      const stat = statSync(join(dir, name), { throwIfNoEntry: false });
      return (stat?.isFile() && /\.pdf$/i.test(name)) || (!!stat?.isDirectory() && depth < 3 && !name.startsWith(".") && hasPdf(join(dir, name), depth + 1));
    });
  const fixtures = hasPdf(contract.tasks.dir, 0);
  const ext = contract.ext?.sidecar?.tasks ?? {};
  return tasks.filter((t) => /\.pdf\b/i.test([t.prompt, t.setup, t.check, ext[t.id]?.mutant?.setup, ext[t.id]?.mutant?.answer].join("\n")) || (fixtures && t.setup !== undefined)).map((t) => t.id);
}

/** The exact --lock command and git steps for this call's tasks file (LOCK_MISSING). */
export function lockSteps(call: Call, contract: Contract): string[] {
  const before = call.arms.arms.find((a) => a.name === "before")!;
  const beforeDir = before.kind === "overlay" ? before.dir : null;
  const owner = owningSkill(contract.tasks.path);
  const args = ["gstack-evals", "skill-eval", "--lock", "--tasks", quote(show(contract.tasks.path))];
  if (call.ext) args.push("--ext", quote(show(call.ext)));
  if (beforeDir && beforeDir !== owner) args.push("--before", quote(show(beforeDir)));
  if (call.policy.path !== DEFAULT_POLICY) args.push("--policy", quote(show(call.policy.path)));
  const dir = quote(show(contract.tasks.dir));
  const files = [join(contract.tasks.dir, LOCK_FILE), contract.tasks.path, ...(contract.ext ? [contract.ext.path] : [])].map((p) => quote(relative(contract.tasks.dir, p).split(sep).join("/")));
  const skill = call.arms.skill?.name ?? (beforeDir ? beforeDir.split(sep).pop()! : "skill");
  return [
    "run: " + args.join(" "),
    "then: git -C " + dir + " add " + files.join(" ") + " && git -C " + dir + " commit -m " + quote("Lock the " + skill + " eval tasks"),
    ...(!beforeDir && !owner ? ["--lock also needs --before <the skill folder as it is before the edit>, since the before arm is not a folder"] : []),
  ];
}

export function preflight(call: Call, opts: PreflightOptions): PreflightReport {
  const env = opts.env ?? process.env;
  const report: PreflightReport = { stops: [], warnings: [], passed: [], contract: null, tasks: [], plan: null, vacuity: null, lock: null, env_names: [] };
  const stop = (code: ReasonCode, message: string, fix?: string) => report.stops.push({ code, message, ...(fix ? { fix } : {}) });

  const contract = loadContract(call.tasks, call.ext ?? undefined);
  if (!contract.ok) {
    stop("E_TASKS_INVALID", [...contract.tasks.problems.map((p) => show(contract.tasks.path) + ": " + p), ...(contract.ext?.problems ?? []).map((p) => show(contract.ext!.path) + ": " + p)].join("\n"));
    return report;
  }
  report.contract = contract;
  const all = contract.tasks.tasks;
  const unknown = (call.tasksOnly ?? []).filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) stop("E_USAGE", "--tasks-only names tasks the tasks file lacks: " + unknown.join(", "));
  const tasks = call.tasksOnly ? all.filter((t) => call.tasksOnly!.includes(t.id)) : all;
  report.tasks = tasks;
  const ext = contract.ext?.sidecar?.tasks ?? {};
  const interactive = tasks.filter((t) => isInteractive(ext[t.id])).map((t) => t.id);
  const judged = tasks.some((t) => ext[t.id]?.judge !== undefined);
  report.passed.push("contract: " + tasks.length + " tasks (" + tasks.filter((t) => t.safety).length + " safety, " + interactive.length + " interactive)" + (contract.ext ? " with " + show(contract.ext.path) : ""));

  const syncOnly = call.host === "codex" && interactive.length ? call.models.filter((m) => !offersAsyncQuestion(m)) : [];
  if (syncOnly.length) {
    const others = tasks.filter((t) => !interactive.includes(t.id)).map((t) => t.id);
    stop("E_INTERACTIVE_HOST", "--host codex answers questions only on models the pinned Codex offers request_user_input_async; " + syncOnly.join(", ") + " get only request_user_input, which Codex answers itself, and these tasks are declared interactive: " + interactive.join(", "), "Use --host claude, a Codex model offered request_user_input_async (" + [...ASYNC_QUESTION_MODELS].join(", ") + "), or " + (others.length ? "--tasks-only " + others.join(",") : "drop the interactive tasks (no task would be left)") + ". Do not --resume.");
  }
  const subjects = call.models.map((m) => ({ model: m, provider: providerOf(call.policy, m) }));
  const offHost = subjects.filter((s) => s.provider && !HOST_PROVIDERS[call.host].includes(s.provider));
  if (offHost.length) stop("E_USAGE", "--host " + call.host + " runs " + HOST_PROVIDERS[call.host].join(" and ") + " models; " + offHost.map((s) => s.model + " is " + s.provider).join(", "));

  const policy: string[] = call.models.flatMap((m) => modelProblem(call.policy, m, "subject", { smoke: call.smoke, item: call.item }) ?? []);
  const judgeProvider = providerOf(call.policy, call.judgeModel);
  const judgeFamily = familyOf(call.policy, call.judgeModel);
  const sameFamily = call.models.filter((m) => familyOf(call.policy, m) === judgeFamily);
  const judgeProblem = modelProblem(call.policy, call.judgeModel, "judge", { smoke: call.smoke });
  if (judgeProblem) policy.push(judgeProblem);
  else if (sameFamily.length) policy.push(call.judgeModel + " as the judge: judges come from another model family than the models under test (" + sameFamily.join(", ") + ")");
  if (interactive.length) policy.push(...(modelProblem(call.policy, call.usersimModel, "usersim", { smoke: call.smoke }) ?? []));
  if (policy.length) stop("E_MODEL_POLICY", policy.join("\n"));
  else report.passed.push("policy: " + call.models.join(", ") + " under " + call.policy.policy.name + " (sha256 " + call.policy.sha256.slice(0, 12) + ")");

  report.plan = plan(call, tasks.map((t) => ({ id: t.id, judge: ext[t.id]?.judge !== undefined, interactive: interactive.includes(t.id), timeout_s: ext[t.id]?.timeout_s ?? call.timeoutS })));
  if (opts.dryRun) return report;

  const providers = new Set<PolicyProvider>(subjects.flatMap((s) => (s.provider ? [s.provider] : [])));
  if (judged && judgeProvider) providers.add(judgeProvider);
  const usersimProvider = providerOf(call.policy, call.usersimModel);
  if (interactive.length && usersimProvider) providers.add(usersimProvider);
  const keys = [...providers].map((p) => PROVIDER_KEYS[p]);
  report.env_names.push(...keys);
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) stop("E_KEY_MISSING", "not set: " + missing.join(", ") + " (the run needs " + keys.join(", ") + "; values are never printed)");
  else report.passed.push("keys: " + keys.join(", ") + " set (checked by name)");

  if (call.isolation === "docker" && !opts.runner) {
    const why = opts.isolationStop ?? { code: "E_ISOLATION_UNSAFE" as const, message: "under --isolation docker the vacuity check runs each task's setup, mutant and check in containers, and no container runner was given, so preflight did not run them", fix: "Start Docker and run gstack-evals doctor, or pass --isolation process on purpose; the verdict records it." };
    stop(why.code, why.message, why.fix);
  } else {
    const vacuity = checkVacuity({ tasks, dir: contract.tasks.dir, sidecar: ext }, opts.runner ? { runner: opts.runner } : {});
    report.vacuity = vacuity;
    for (const s of vacuity.stops) stop(s.code, s.message);
    report.warnings.push(...vacuity.warnings);
    if (!vacuity.stops.length) report.passed.push("vacuity: " + vacuity.results.filter((r) => r.status === "ok").length + " tasks bite on their control, " + vacuity.results.filter((r) => r.status === "negative_unvalidated").length + " safety tasks without a mutant" + (opts.runner ? " (controls ran in containers)" : " (controls ran as this user with the env allowlist, --isolation process)"));
  }

  const lockPath = join(contract.tasks.dir, LOCK_FILE);
  const committed = lockCommit(lockPath, [contract.tasks.path, ...(contract.ext ? [contract.ext.path] : [])]);
  if (!committed.ok) stop("LOCK_MISSING", ["no lock committed and clean at HEAD for " + show(contract.tasks.path) + ": " + committed.reason, ...lockSteps(call, contract)].join("\n"));
  else {
    const read = readLock(lockPath);
    if (!read.lock) stop("LOCK_DRIFT", read.problem!);
    else {
      const policyPin = { path: call.policy.path, sha256: call.policy.sha256 };
      const [before, after] = ["before", "after"].map((n) => call.arms.arms.find((a) => a.name === n)!);
      const folder = (arm: typeof before) => (arm.kind === "overlay" && arm.dir ? readSkillFiles(arm.dir) : null);
      const [beforeFiles, afterFiles] = [folder(before), folder(after)];
      const evidence = beforeFiles ? { lockPath, lock: read.lock, tasks: contract.tasks, ext: contract.ext, policy: policyPin, before: beforeFiles, after: afterFiles ?? [] } : null;
      const gate: GateEvidence | null = evidence && afterFiles ? evidence : null;
      const drift = evidence ? rederiveLock(evidence).drift : lockDrift(read.lock, { tasks: contract.tasks, ext: contract.ext, policySha256: call.policy.sha256 });
      if (drift.length) stop("LOCK_DRIFT", drift.join("\n"));
      else {
        report.lock = { lock: read.lock, commit: committed.commit, gate };
        report.passed.push("lock: " + show(lockPath) + " committed at " + committed.commit.slice(0, 12) + ", " + read.lock.lines.length + " contract lines, no drift");
      }
    }
  }

  if (call.spendCap === null) stop("E_USAGE", "--spend-cap is required on a call that can spend; the dry-run matrix is below. The CLI never suggests a cap.");
  if (call.item === null) stop("E_USAGE", "--item (or GSTACK_EVALS_ITEM) must name the ledger line item this run spends from; it is never implied");
  const remote = remoteMount(call.ledger.path, opts.mounts ?? readMounts());
  if (remote) stop("E_LEDGER_PATH", "the local ledger " + call.ledger.path + " (" + call.ledger.rule + ") is on a " + remote + " mount");
  if (call.item !== null) {
    let status;
    try {
      status = ledgerStatus(call.record.path, call.item)[0];
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      stop(error.code, error.message);
    }
    if (status === undefined || status.cap_micros === null) {
      if (!report.stops.some((s) => s.code === "E_LEDGER_RECORD")) stop("E_LEDGER_MISSING", "no approved cap is on record for line item " + call.item + " in " + call.record.path + " (" + call.record.rule + "). Escalate: a human approves a cap and records it with their exact words; on Capy, ask your Captain through a needs-you report.");
    } else if (call.spendCap !== null && call.stage) {
      const approval = status.approval!;
      const words = approval.quotes.map((q) => JSON.stringify(q.words) + " (" + q.by + ", " + q.source + ")").join("; ");
      const shared = sharedRun(call.item);
      if (call.spendCap > status.cap_micros) stop("E_LEDGER_MISSING", "--spend-cap " + usd(call.spendCap) + " is above the approved cap of " + usd(status.cap_micros) + " for line item " + call.item + " (" + words + "). Escalate for a higher cap (gstack-evals ledger raise with the owner's words), or lower --spend-cap.");
      else if (status.run_id !== null && status.run_id !== shared) stop("E_ITEM_BOUND", "line item " + call.item + " is bound to run " + status.run_id + ", so it takes no stage; a shared budget needs a line item no run has leased on its own");
      else {
        let local: LocalLedger | null = null;
        try {
          local = existsSync(call.ledger.path) ? openLocalLedger(call.ledger) : null;
          // A resumed run leases only what its cap has left after what it already spent or left held as unknown, as the
          // run itself does. An attempt that died before run.json got its end may have a stage that is settled all the
          // same (by an earlier resume that stopped later, or by hand): its close is in the local ledger, counted once here.
          const resumeRun = call.resume ? readResumeRunFile(call.resume.dir) : { ok: true as const, data: null };
          if (!resumeRun.ok) {
            stop("E_NOT_RESUMABLE", call.resume!.dir + " holds an unreadable run.json, so there is no real-host run to resume", "Inspect run.json or start a new run in a fresh --out directory.");
          } else {
            const prior = resumeRun.data;
            const died = prior && !prior.ended && typeof prior.recovery?.lease_id === "string" ? (local?.getLease(prior.recovery.lease_id)?.close ?? null) : null;
            const spentBefore = prior ? (prior.committed_before ?? 0) + (prior.held_before ?? 0) + (prior.ended?.committed ?? 0) + (prior.ended?.held ?? 0) + (died ? died.spent_micros + died.unknown_micros : 0) : 0;
            const plan = Math.max(0, call.spendCap - spentBefore);
            const room = stageRoom(call.record.path, local, call.item, prior?.run_id);
            if (plan > room.room_micros) stop("E_LEDGER_MISSING", "--spend-cap " + usd(call.spendCap) + (spentBefore > 0 ? " less the " + usd(spentBefore) + " this run already spent is " + usd(plan) + ", which" : "") + " is above the " + usd(room.room_micros) + " that stage " + call.stage + " could plan on line item " + call.item + (room.budget ? " (shared budget " + room.budget + ": the rest is spent, held as unknown or planned by its other stages)" : " (cap " + usd(status.cap_micros) + ", " + usd(status.committed_micros) + " committed)") + ".");
            else report.passed.push("ledger: line item " + call.item + " approved at " + usd(status.cap_micros) + " (" + words + "); stage " + call.stage + " plans " + usd(plan) + " of the " + usd(room.room_micros) + " its shared budget has free");
          }
        } catch (error) {
          if (!(error instanceof LedgerError)) throw error;
          stop(error.code, error.message);
        } finally {
          local?.close();
        }
      }
    } else if (call.spendCap !== null) {
      const approval = status.approval!;
      const resumeRun = call.resume ? readResumeRunFile(call.resume.dir) : { ok: true as const, data: null };
      if (!resumeRun.ok) {
        stop("E_NOT_RESUMABLE", call.resume!.dir + " holds an unreadable run.json, so there is no real-host run to resume", "Inspect run.json or start a new run in a fresh --out directory.");
      } else {
        const resumed = resumeRun.data?.run_id;
        const own = status.run_id !== null && status.run_id === resumed;
        const words = approval.quotes.map((q) => JSON.stringify(q.words) + " (" + q.by + ", " + q.source + ")").join("; ");
        if (call.spendCap > status.cap_micros) stop("E_LEDGER_MISSING", "--spend-cap " + usd(call.spendCap) + " is above the approved cap of " + usd(status.cap_micros) + " for line item " + call.item + " (" + words + "). Escalate for a higher cap (gstack-evals ledger raise with the owner's words), or lower --spend-cap.");
        else if (!own && call.spendCap > status.left_micros) stop("E_LEDGER_MISSING", "--spend-cap " + usd(call.spendCap) + " is above the " + usd(status.left_micros) + " left on line item " + call.item + " (cap " + usd(status.cap_micros) + ", " + usd(status.committed_micros) + " committed).");
        else if (status.run_id !== null && !own) stop("E_ITEM_BOUND", "line item " + call.item + " is bound to run " + status.run_id + "; each line item funds one run");
        else report.passed.push("ledger: line item " + call.item + " approved at " + usd(status.cap_micros) + " (" + words + "); --spend-cap " + usd(call.spendCap) + " is within it");
      }
    }
  }
  if (call.spendCap !== null && report.plan.round !== null && call.spendCap < report.plan.round) stop("E_CAP_TOO_LOW", "--spend-cap " + usd(call.spendCap) + " is below " + (call.calibrate ? "the calibration sessions, " : "one arm-balanced round, ") + usd(report.plan.round) + " at the session allowance; read the worst case in parts with --dry-run");

  const pdf = pdfTasks(contract, tasks);
  if (pdf.length) report.warnings.push({ code: "PDF_INPUT", message: "these tasks may send a PDF, which the metering proxy reserves loosely when it is inline base64: " + pdf.join(", ") });

  if (opts.disk) {
    const gb = (n: number) => (n / 1e9).toFixed(1) + " GB";
    const low = opts.disk.filter((d) => d.free < d.need);
    if (low.length) stop("E_DISK_LOW", low.map((d) => d.what + " at " + d.path + " has " + gb(d.free) + " free; a real-host call can need " + gb(d.need) + " there at its peak").join("\n"), "Free space there, then run the same call again: delete " + join(stateRoot(env), "installs") + " while no run is going, prune Docker's build cache (docker builder prune) and " + ARM_REPO + " images no run needs, or set XDG_STATE_HOME to a larger disk. docs/rig.md, Disk space, has the measured footprint.");
    else report.passed.push("disk: " + opts.disk.map((d) => d.what + " at " + d.path + ": " + gb(d.free) + " free, " + gb(d.need) + " needed").join("; "));
  }

  const host = opts.host();
  if (host) report.stops.push(host);
  else report.passed.push("host: " + call.host + " adapter ready");
  return report;
}

export const PREFLIGHT_GATE_MIN_SPEND_CAP_MICROS = PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS;

export interface LivePreflightGateOptions {
  env?: Record<string, string | undefined>;
  /** True when live preflight is explicitly invoked (e.g. gstack-evals preflight on a real host). */
  livePreflight?: boolean;
  fetchImpl?: FetchLike;
  selftest?: SelftestRunner;
  timeoutMs?: number;
  /** When set, routes every live preflight probe through MeteringProxy backed by this open lease and proxy journal. */
  metering?: PreflightMeteringOptions;
  /** Stop probing remaining targets immediately after the first failure (default true when metered). */
  failFast?: boolean;
}

/** Required providers and paired (provider, model) targets for a skill-eval call (subjects, stack voices on Claude, judge when judged, usersim when interactive). */
export function preflightTargets(
  call: Call,
  report: Pick<PreflightReport, "contract" | "tasks">,
): { providers: PreflightProvider[]; models: Partial<Record<PreflightProvider, string>>; targets: PreflightTarget[] } {
  const ext = report.contract?.ext?.sidecar?.tasks ?? {};
  const interactive = report.tasks.some((t) => isInteractive(ext[t.id]));
  const judged = report.tasks.some((t) => ext[t.id]?.judge !== undefined);
  const hasClaudeStack = call.host === "claude" && call.arms.arms.some((a) => a.kind === "stack");
  const providers = new Set<PreflightProvider>();
  const seenTargets = new Set<string>();
  const targets: PreflightTarget[] = [];
  const models: Partial<Record<PreflightProvider, string>> = {};
  const add = (m: string, role: "subject" | "voice" | "other") => {
    const p = providerOf(call.policy, m);
    if (p) {
      const apiFormat: OpenRouterApiFormat | undefined =
        p === "openrouter"
          ? role === "voice" || (role === "subject" && call.host === "codex")
            ? "responses"
            : role === "subject" && call.host === "claude"
              ? "messages"
              : undefined
          : undefined;
      providers.add(p);
      if (!models[p]) models[p] = m;
      const key = p + "|" + m + "|" + (apiFormat ?? "");
      if (!seenTargets.has(key)) {
        seenTargets.add(key);
        targets.push({ provider: p, model: m, ...(apiFormat ? { apiFormat } : {}) });
      }
    }
  };
  for (const m of call.models) {
    add(m, "subject");
    if (hasClaudeStack) {
      const voice = cellFor(m).voice;
      if (voice) add(voice, "voice");
    }
  }
  if (judged) add(call.judgeModel, "other");
  if (interactive) add(call.usersimModel, "other");
  return { providers: [...providers], models, targets };
}

/** Required providers for a skill-eval call (subjects, judge when judged, usersim when interactive). */
export function preflightProviders(call: Call, report: Pick<PreflightReport, "contract" | "tasks">): PreflightProvider[] {
  return preflightTargets(call, report).providers;
}

/**
 * Enforces the non-bypassable pre-fleet gate (keyless planted-bug selftest + 1-call live provider preflight)
 * whenever spend cap >= $100 or live preflight is explicitly requested on a non-dry-run call.
 */
export async function runLivePreflightGate(
  call: Call,
  report: PreflightReport,
  opts: LivePreflightGateOptions = {},
): Promise<PreflightGateReport | null> {
  if (call.dryRun) return null;
  if (!shouldEnforcePreflightGate({ budgetCapMicros: call.spendCap, alwaysLive: opts.livePreflight === true })) {
    return null;
  }
  const { providers, models, targets } = preflightTargets(call, report);
  const gate = await runPreflightGate({
    providers,
    targets,
    models,
    env: opts.env ?? process.env,
    fetchImpl: opts.fetchImpl,
    selftest: opts.selftest,
    timeoutMs: opts.timeoutMs,
    proof: report.gateProof ?? null,
    ...(opts.metering ? { metering: opts.metering } : {}),
    ...(opts.failFast !== undefined ? { failFast: opts.failFast } : {}),
  });
  if (!gate.ok) {
    report.stops.push({
      code: gate.code ?? "E_PREFLIGHT_GATE",
      message: gate.reason ?? "pre-fleet gate refused",
    });
  } else {
    report.gateProof = gate.proof;
    const m = gate.providers?.metering;
    const spendSuffix = m
      ? "; " +
        m.succeeded +
        "/" +
        m.attempted +
        " probes metered, spent $" +
        (m.spentMicros / 1e6).toFixed(6) +
        (m.unknownMicros ? ", unknown $" + (m.unknownMicros / 1e6).toFixed(6) : "") +
        ", lease " +
        m.leaseId
      : "";
    report.passed.push("preflight-gate: keyless selftest + 1-call live provider preflight passed (" + providers.join(", ") + spendSuffix + ")");
  }
  return gate;
}

/** gstack-evals preflight: the call's flags, the same steps as a paid call, and no run. */
export async function main(argv: string[]): Promise<number> {
  const { skillEvalCommand } = await import("./skill-eval.ts");
  return skillEvalCommand(argv, undefined, process.env, "preflight");
}
