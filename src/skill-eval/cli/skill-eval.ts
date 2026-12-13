// gstack-evals skill-eval: the Lane A command (interface v0.5, v0.4 where v0.5 is silent). It routes init and --lock to
// U5's commands and --example to the keyless examples, resolves the call with its effective defaults, prints --dry-run's
// plan, runs preflight before any spend, then runs the trials and writes U6's verdict. gstack-evals preflight runs the
// same steps and stops after preflight.
//
// The host: GSTACK_EVALS_FAKE_HOST selects the keyless fake host (src/adapters/_fake/), which makes no model call, so a
// literal call (diet.md's) runs in tests. The real Claude Code and Codex adapters are U10's and the trial module U9's;
// until they land, a call on a real host stops after preflight's own checks.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FakeHostError, loadScript } from "../../adapters/_fake/host.ts";
import { codexHostVersion } from "../../adapters/host.ts";
import { containerRunner } from "../../trial/sandbox.ts";
import { REPO_ROOT, type Io } from "../../cli.ts";
import type { ErrorContext, TokenUsage } from "../../types.ts";
import { codeLines, consoleIo, parseFlags as parseLockFlags } from "../contract/cli-io.ts";
import { loadContract } from "../contract/sidecar.ts";
import { checkVacuity } from "../contract/vacuity.ts";
import { readSkillFiles } from "../lock/contract-lines.ts";
import { initCommand, lockCommand } from "../lock/cli.ts";
import { treeSha256 } from "../lock/lock.ts";
import { errorLines, errorRecord, scrubSecrets, writeErrorRecord } from "../verdict/error-record.ts";
import { DEFAULT_OPTIONS } from "../verdict/gates.ts";
import { verdictTasks } from "../verdict/grade.ts";
import type { VerdictContext } from "../verdict/verdict.ts";
import { effectiveLines, resolveCall, SKILL_EVAL_HELP, type Call } from "./call.ts";
import { planLines } from "./dry-run.ts";
import { runExample, type ExampleMode } from "./example.ts";
import { FAKE_ADAPTER_SHA256, finishCalibration, finishRun, runFake } from "./run.ts";
import { adapterSha256, dockerRig, hostReadiness, JournalCorruptError, readJournal, runOnHost, verifierSha256, withDirLockSync, type HostRig, type JournalEntry } from "./run-host.ts";
import { hostFingerprint, rigAdmission } from "../../rig/admission.ts";
import { recipeHash } from "../../rig/recipe.ts";
import { openLocalLedger, STAGE_STOP_SCOPE } from "../../runner/ledger/local.ts";
import { journaledStop, openLease, settleLease } from "../../runner/ledger/ledger.ts";
import { LedgerError, readItem, type CloseFile } from "../../runner/ledger/record.ts";
import { journalCapStops, reconcileJournal } from "../../runner/proxy/metering-proxy.ts";
import { DEFAULT_MAX_TOOL_OUTPUT_BYTES, type ArtifactBoundsConfig } from "../../trial/artifacts.ts";
import { DEFAULT_RESOLVER_MODE } from "../../trial/offering.ts";
import { recoverRun } from "../../trial/proxy.ts";
import { spawnSync } from "node:child_process";
import { skillName } from "./arms.ts";
import { isReasonCode, type ReasonCode } from "../../errors/codes.ts";
import { flagHelp, parseFlags, SKILL_EVAL_FLAGS } from "./flags.ts";
import { diskReadings, preflight, preflightTargets, runLivePreflightGate, type PreflightReport, type Stop } from "./preflight.ts";
import { isValidPreflightGateProof, runPreflightSelftest, shouldEnforcePreflightGate, type FetchLike, type PreflightGateReport, type SelftestRunner } from "../../rig/preflight-gate.ts";
import { MirrorAliasError, mirrorRun } from "./mirror.ts";
import { outputCapsFor } from "./policy.ts";
import { homedir, tmpdir } from "node:os";

type Env = Record<string, string | undefined>;
const HINT = "gstack-evals skill-eval --help shows the call and every flag.";

export const version = (): string => {
  try {
    return readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim();
  } catch {
    return "unknown";
  }
};

export const isFakeHost = (env: Env): boolean => !!env.GSTACK_EVALS_FAKE_HOST;

function hostCheck(call: Call, env: Env): () => Stop | null {
  if (isFakeHost(env)) {
    return () => {
      try {
        loadScript(env.GSTACK_EVALS_FAKE_HOST!);
        return null;
      } catch (error) {
        if (error instanceof FakeHostError) return { code: "E_USAGE", message: error.message };
        throw error;
      }
    };
  }
  return () => hostReadiness(call, []);
}

export function errorContext(call: Call | null, env_names: string[], env: Env): ErrorContext {
  return {
    resource_ids: call ? { tasks: call.tasks, out: call.out.path, run_id: call.runId } : {},
    gstack_evals_version: version(),
    host: call?.host ?? null,
    host_version: call && isFakeHost(env) ? "fake" : null,
    image_digest: null,
    policy_sha256: call?.policy.sha256 ?? null,
    ledger: call?.ledger.path ?? null,
    ledger_record: call?.record.path ?? null,
    env_names,
  };
}

/**
 * --lock runs the contract and vacuity checks first and refuses to lock a set that fails them (GST-109 decision 1). The
 * controls run in containers on the pinned trial image when Docker answers (U9's container runner); otherwise as this
 * user with the env allowlist, since the lock is the author's own step on their own committed tasks, and the line says
 * which. Preflight, which honors --isolation, never falls back.
 */
async function lockWithChecks(argv: string[], io: Io, env: Env): Promise<number> {
  const parsed = parseLockFlags(argv, ["--tasks", "--ext", "--before", "--policy"], ["--help", "-h"]);
  if (typeof parsed !== "string" && parsed.values.has("--tasks") && !parsed.set.size) {
    const contract = loadContract(parsed.values.get("--tasks")!, parsed.values.get("--ext"));
    if (contract.ok) {
      const isolated = containerRunner(contract.tasks.dir, env);
      const vacuity = checkVacuity({ tasks: contract.tasks.tasks, dir: contract.tasks.dir, sidecar: contract.ext?.sidecar?.tasks ?? {} }, "runner" in isolated ? { runner: isolated.runner } : {});
      for (const w of vacuity.warnings) io.err(w.code + " " + w.message);
      if (vacuity.stops.length) {
        for (const s of vacuity.stops) io.err(codeLines(s.code, [s.message, "--lock refuses a task set that fails the vacuity check, so a fix never needs a post-hoc relock."]));
        return 2;
      }
      io.out("vacuity: " + vacuity.results.filter((r) => r.status === "ok").length + " tasks bite on their control (" + ("runner" in isolated ? "the controls ran in containers on " + isolated.image : "the controls ran as this user with the env allowlist; " + isolated.stop.code + ": " + isolated.stop.message) + ")");
    }
  }
  return lockCommand(argv, io);
}

function printStops(io: Io, stops: readonly Stop[]): void {
  for (const s of stops) io.err(codeLines(s.code, [s.message], s.fix));
}

export interface SkillEvalGateOptions {
  preflightFetch?: FetchLike;
  preflightSelftest?: SelftestRunner;
  /** Optional per-probe slot allowance ceiling in micro-dollars (defaults to 1_000_000 = $1.00; lease cap still enforces overall budget). */
  preflightProbeAllowanceMicros?: number;
  /** When true, keep the open preflight lease for makeRig to reuse (defaults to true for dockerRig, false for custom makeRig). */
  reusePreflightLease?: boolean;
}

export interface PreflightProbeReceiptEntry {
  kind: "preflight_probe";
  provider: string;
  model: string;
  route: string;
  api_format: string | null;
  meter_id: string | null;
  reservation_id: string | null;
  ok: boolean;
  status: number | null;
  code: string | null;
  failure_kind: string | null;
  reserved_micros: number;
  spent_micros: number;
  unknown_micros: number;
  usage: TokenUsage | null;
  latency_ms: number;
  detail: string;
}

export interface PreflightReceipt {
  schema_version: 1;
  kind: "preflight_probe";
  run_id: string;
  lease_id: string;
  journal: string;
  recorded_at: string;
  ok: boolean;
  code: ReasonCode | null;
  attempted: number;
  succeeded: number;
  failed: number;
  reserved_micros: number;
  spent_micros: number;
  unknown_micros: number;
  unknown_calls: number;
  cost_usd: number;
  probes: PreflightProbeReceiptEntry[];
}

interface RunPreflightSummary {
  kind: "preflight_probe";
  receipt: string;
  lease_id: string;
  journal: string;
  ok: boolean;
  code: string | null;
  attempted: number;
  succeeded: number;
  failed: number;
  reserved_micros: number;
  spent_micros: number;
  unknown_micros: number;
  unknown_calls: number;
  cost_usd: number;
}

class MeteredPreflightInternalError extends Error {
  readonly out: string;
  readonly runId: string;
  readonly summaryLine: string;
  readonly sideEffects: string;
  readonly resourceIds: Record<string, string>;
  override readonly cause: unknown;

  constructor(
    message: string,
    cause: unknown,
    info: {
      out: string;
      runId: string;
      summaryLine: string;
      sideEffects: string;
      resourceIds: Record<string, string>;
    },
  ) {
    super(message);
    this.name = "MeteredPreflightInternalError";
    this.cause = cause;
    this.out = info.out;
    this.runId = info.runId;
    this.summaryLine = info.summaryLine;
    this.sideEffects = info.sideEffects;
    this.resourceIds = info.resourceIds;
  }
}

function journalCorruptStop(error: JournalCorruptError): Stop {
  const prefix = error.code + ": ";
  const firstLine = error.message.split("\n")[0] ?? error.message;
  const message = firstLine.startsWith(prefix) ? firstLine.slice(prefix.length) : firstLine;
  return { code: error.code, message };
}

type MeteredPreflightOutcome =
  | { ran: false; ok: true }
  | { ran: false; ok: false; stops: Stop[]; occupied?: boolean }
  | {
      ran: true;
      ok: boolean;
      receipt: PreflightReceipt;
      receiptPath: string;
      journal: string;
      leaseId: string;
      settled: CloseFile | null;
      sharedLeaseId: string | null;
      stops: Stop[];
      summaryLine: string;
      sideEffects: string;
      resourceIds: Record<string, string>;
      runSummary: RunPreflightSummary;
      passedLine: string | null;
    };

const PREFLIGHT_RECEIPT_FILE = "preflight.json";
const fmtUsd = (micros: number): string => "$" + (micros / 1e6).toFixed(6);

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid + "-" + randomUUID().slice(0, 8);
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
}

function buildPreflightReceipt(
  runId: string,
  leaseId: string,
  journal: string,
  gate: PreflightGateReport,
  settled: CloseFile | null,
): PreflightReceipt {
  const results = gate.providers?.results ?? [];
  const probes: PreflightProbeReceiptEntry[] = results.map((r) => ({
    kind: "preflight_probe",
    provider: r.provider,
    model: r.model,
    route: r.metering?.route ?? "",
    api_format: r.metering?.apiFormat ?? null,
    meter_id: r.metering?.meterId ?? null,
    reservation_id: r.metering?.reservationId ?? null,
    ok: r.ok,
    status: r.status,
    code: r.code,
    failure_kind: r.kind,
    reserved_micros: r.metering?.reservedMicros ?? 0,
    spent_micros: r.metering?.spentMicros ?? 0,
    unknown_micros: r.metering?.unknownMicros ?? 0,
    usage: r.metering?.usage ?? null,
    latency_ms: r.latencyMs,
    detail: r.detail,
  }));
  const metering = gate.providers?.metering;
  const spentMicros = settled ? settled.spent_micros : (metering?.spentMicros ?? probes.reduce((s, p) => s + p.spent_micros, 0));
  const unknownMicros = settled ? settled.unknown_micros : (metering?.unknownMicros ?? probes.reduce((s, p) => s + p.unknown_micros, 0));
  const unknownCalls = settled ? settled.unknown_calls : (metering?.unknownCalls ?? probes.filter((p) => p.unknown_micros > 0).length);
  const reservedMicros = metering?.reservedMicros ?? probes.reduce((s, p) => s + p.reserved_micros, 0);
  const attempted = metering?.attempted ?? probes.length;
  const succeeded = metering?.succeeded ?? probes.filter((p) => p.ok).length;
  const failed = metering?.failed ?? probes.filter((p) => !p.ok).length;
  return {
    schema_version: 1,
    kind: "preflight_probe",
    run_id: runId,
    lease_id: leaseId,
    journal,
    recorded_at: new Date().toISOString(),
    ok: gate.ok,
    code: gate.code,
    attempted,
    succeeded,
    failed,
    reserved_micros: reservedMicros,
    spent_micros: spentMicros,
    unknown_micros: unknownMicros,
    unknown_calls: unknownCalls,
    cost_usd: Number(((spentMicros + unknownMicros) / 1e6).toFixed(6)),
    probes,
  };
}

function preflightAccountingSummary(
  receipt: PreflightReceipt,
  receiptPath: string,
  writeState: {
    receiptState?: "written" | "write_failed" | "not_attempted";
    runFileWritten?: boolean;
    leaseSettled?: boolean;
    probeCountsKnown?: boolean;
    spendKnown?: boolean;
    settlementError?: string | null;
  } = {},
): {
  summaryLine: string;
  sideEffects: string;
  resourceIds: Record<string, string>;
  runSummary: RunPreflightSummary;
} {
  const receiptState = writeState.receiptState ?? "written";
  const receiptWritten = receiptState === "written";
  const runFileWritten = writeState.runFileWritten !== false;
  const leaseSettled = writeState.leaseSettled !== false;
  const probeCountsKnown = writeState.probeCountsKnown !== false;
  const spendKnown = writeState.spendKnown ?? leaseSettled;
  const settlementError = writeState.settlementError ?? null;
  const resumeDir = dirname(receiptPath);
  const runFile = join(resumeDir, "run.json");
  const hasLedgerTotals = receipt.spent_micros > 0 || receipt.unknown_micros > 0;
  const receiptSuffix =
    receiptState === "written"
      ? ""
      : receiptState === "write_failed"
        ? " (write failed)"
        : " (not written)";
  const leasePhrase = leaseSettled
    ? "settled lease " + receipt.lease_id
    : "open lease " +
      receipt.lease_id +
      " (settlement pending" +
      (settlementError ? ": " + settlementError : "") +
      "; run --resume " +
      resumeDir +
      " to settle)";
  const countsPhrase = probeCountsKnown
    ? receipt.attempted + " attempted (" + receipt.succeeded + " succeeded, " + receipt.failed + " failed)"
    : "probes started";
  const spendSummaryPhrase = spendKnown
    ? "spent " +
      fmtUsd(receipt.spent_micros) +
      (receipt.unknown_micros ? ", unknown " + fmtUsd(receipt.unknown_micros) : "")
    : hasLedgerTotals
      ? "spend pending settlement (ledger shows " +
        fmtUsd(receipt.spent_micros) +
        " settled" +
        (receipt.unknown_micros ? ", " + fmtUsd(receipt.unknown_micros) + " held as unknown" : "") +
        ")"
      : "spend unknown until lease settles";
  const summaryLine =
    "preflight probes metered: " +
    countsPhrase +
    "; " +
    spendSummaryPhrase +
    "; " +
    (leaseSettled ? "lease " + receipt.lease_id : leasePhrase) +
    "; receipt " +
    receiptPath +
    receiptSuffix +
    "; journal " +
    receipt.journal +
    "; retry or continue with --resume " +
    resumeDir;
  const receiptFailureVerb = receiptState === "write_failed" ? "preflight.json write failed" : "preflight.json was not written";
  const whereRecorded = receiptWritten
    ? "recorded in " + receiptPath + " and " + receipt.journal + "."
    : !leaseSettled
      ? runFileWritten
        ? receiptFailureVerb + " and lease settlement failed; recovery metadata remains in " + runFile + " and " + receipt.journal + "."
        : receiptFailureVerb + ", run.json is unavailable, and lease settlement failed; inspect ledger lease " + receipt.lease_id + " and " + receipt.journal + "."
      : receiptState === "write_failed"
        ? runFileWritten
          ? "preflight.json write failed, spend recorded in " + runFile + " and " + receipt.journal + "."
          : "preflight.json and run.json writes failed, spend recorded in ledger lease " + receipt.lease_id + " and " + receipt.journal + "."
        : runFileWritten
          ? "preflight.json was not written, spend recorded in " + runFile + " and " + receipt.journal + "."
          : "preflight.json was not written and run.json write failed, spend recorded in ledger lease " + receipt.lease_id + " and " + receipt.journal + ".";
  const anySpendOrSuccess = receipt.spent_micros > 0 || receipt.unknown_micros > 0 || receipt.succeeded > 0;
  const spendClause = spendKnown
    ? fmtUsd(receipt.spent_micros) +
      " committed" +
      (receipt.unknown_micros ? " and " + fmtUsd(receipt.unknown_micros) + " held as unknown" : "")
    : hasLedgerTotals
      ? "final spend is pending settlement (ledger shows " +
        fmtUsd(receipt.spent_micros) +
        " settled" +
        (receipt.unknown_micros ? " and " + fmtUsd(receipt.unknown_micros) + " held as unknown" : "") +
        ")"
      : "final spend is unknown until settlement";
  const sideEffects = anySpendOrSuccess || !leaseSettled
    ? "No eval wave was started, but " +
      (probeCountsKnown
        ? receipt.attempted + " live preflight probe(s) ran before stopping (" + receipt.succeeded + " succeeded, " + receipt.failed + " failed): "
        : "live preflight probes ran before stopping: ") +
      spendClause +
      " on " +
      leasePhrase +
      "; " +
      whereRecorded
    : "No eval wave was started. " +
      (probeCountsKnown ? receipt.attempted + " preflight probe(s) were attempted" : "Preflight probes started") +
      " with " +
      fmtUsd(0) +
      " spent on " +
      leasePhrase +
      "; " +
      whereRecorded;
  const resourceIds: Record<string, string> = {
    ...(receiptWritten ? { preflight_receipt: receiptPath } : runFileWritten ? { run_file: runFile } : {}),
    proxy_journal: receipt.journal,
    preflight_lease_id: receipt.lease_id,
    preflight_lease_settled: String(leaseSettled),
    ...(probeCountsKnown
      ? {
          preflight_probes_attempted: String(receipt.attempted),
          preflight_probes_succeeded: String(receipt.succeeded),
          preflight_probes_failed: String(receipt.failed),
        }
      : {}),
    ...(spendKnown
      ? {
          preflight_spent_micros: String(receipt.spent_micros),
          preflight_unknown_micros: String(receipt.unknown_micros),
          preflight_cost_usd: ((receipt.spent_micros + receipt.unknown_micros) / 1e6).toFixed(6),
        }
      : {
          preflight_spend_status: "unknown_until_settled",
          ...(hasLedgerTotals
            ? {
                preflight_ledger_settled_micros: String(receipt.spent_micros),
                preflight_ledger_unknown_micros: String(receipt.unknown_micros),
              }
            : {}),
        }),
  };
  const runSummary: RunPreflightSummary = {
    kind: "preflight_probe",
    receipt: PREFLIGHT_RECEIPT_FILE,
    lease_id: receipt.lease_id,
    journal: receipt.journal,
    ok: receipt.ok,
    code: receipt.code,
    attempted: receipt.attempted,
    succeeded: receipt.succeeded,
    failed: receipt.failed,
    reserved_micros: receipt.reserved_micros,
    spent_micros: receipt.spent_micros,
    unknown_micros: receipt.unknown_micros,
    unknown_calls: receipt.unknown_calls,
    cost_usd: receipt.cost_usd,
  };
  return { summaryLine, sideEffects, resourceIds, runSummary };
}

function settleOpenLeaseIfNeeded(
  recordPath: string,
  ledgerOpts: Call["ledger"],
  leaseId: string,
  capStopScope?: string,
): { settledNow: boolean; close: CloseFile | null } {
  const local = openLocalLedger(ledgerOpts);
  try {
    const lease = local.getLease(leaseId);
    if (!lease || lease.state === "settled" || lease.state === "reconciled") {
      return { settledNow: false, close: lease?.close ?? null };
    }
    return { settledNow: true, close: settleLease(recordPath, local, leaseId, undefined, capStopScope) };
  } finally {
    local.close();
  }
}

async function recoverPriorRun(
  call: Call,
  runFile: string,
  prior: RunFile,
  env: Env,
): Promise<void> {
  if (!prior.recovery || prior.ended) return;
  const bin = env.GSTACK_EVALS_DOCKER_BIN || "docker";
  const local = openLocalLedger(call.ledger);
  try {
    const recovery = prior.recovery;
    const { settled } = await recoverRun({
      stopProxy: () => {
        if (recovery.proxy_container) spawnSync(bin, ["rm", "-f", recovery.proxy_container], { stdio: "ignore" });
      },
      journal: recovery.journal,
      ledger: local,
      settle: (journaled) =>
        settleLease(call.record.path, local, recovery.lease_id, undefined, journaledStop(local, recovery.lease_id, journaled)),
    });
    prior.ended = {
      exit_code: 2,
      reasons: [],
      committed: settled.spent_micros,
      ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
      ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
    };
    prior.recovery = null;
    withDirLockSync(dirname(runFile), () => {
      atomicWriteJson(runFile, prior);
    });
  } finally {
    local.close();
  }
}

function readValidRunFile(runFile: string, dir: string): RunFile | null {
  if (!existsSync(runFile)) return null;
  try {
    const parsed = withDirLockSync(dir, () => JSON.parse(readFileSync(runFile, "utf8")));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as Partial<RunFile>).run_id !== "string" ||
      !(parsed as Partial<RunFile>).run_id!.length
    ) {
      return null;
    }
    return parsed as RunFile;
  } catch {
    return null;
  }
}

function isResumableRunDirOwned(dir: string): boolean {
  return readValidRunFile(join(dir, "run.json"), dir) !== null;
}

function isOutDirOccupiedByAnotherRun(out: string, runId: string): boolean {
  const runFile = join(out, "run.json");
  if (existsSync(runFile)) {
    try {
      const existing = JSON.parse(readFileSync(runFile, "utf8")) as Partial<RunFile>;
      if (existing?.run_id === runId) return false;
    } catch {
      return true;
    }
    return checkFreshOutDir(runFile, out, runId) !== null;
  }
  return existsSync(join(out, PREFLIGHT_RECEIPT_FILE)) || existsSync(join(out, "cells.ndjson"));
}

function checkFreshOutDir(runFile: string, out: string, runId: string): Stop | null {
  if (!existsSync(runFile)) return null;
  let existing: Partial<RunFile> | null = null;
  try {
    existing = JSON.parse(readFileSync(runFile, "utf8")) as Partial<RunFile>;
  } catch {
    return {
      code: "E_USAGE",
      message: out + " already holds an unreadable run.json; choose a fresh --out directory",
    };
  }
  if (existing?.recovery && !existing.ended) {
    return {
      code: "E_LEASE_UNSETTLED",
      message:
        out +
        " already holds an unrecovered run (" +
        (existing.run_id ?? "unknown") +
        ", lease " +
        existing.recovery.lease_id +
        "); recover it with --resume " +
        out +
        " or choose a fresh --out directory",
    };
  }
  if (existing?.run_id && existing.run_id !== runId) {
    return {
      code: "E_USAGE",
      message:
        out +
        " already holds run " +
        existing.run_id +
        "; pass --resume " +
        out +
        " to continue it or choose a fresh --out directory",
    };
  }
  return null;
}

async function runMeteredSkillEvalPreflight(
  call: Call,
  report: PreflightReport,
  opts: {
    out: string;
    runId: string;
    verdictId: string;
    startedAt: string;
    committedBefore: number;
    heldBefore: number;
    unknownBefore: number;
    repair: string | null;
    leaseCap: number;
    keepLeaseOpen: boolean;
    env: Env;
    gateOpts: SkillEvalGateOptions;
  },
): Promise<MeteredPreflightOutcome> {
  if (call.dryRun || !shouldEnforcePreflightGate({ budgetCapMicros: call.spendCap })) {
    return { ran: false, ok: true };
  }
  const { providers, models, targets } = preflightTargets(call, report);
  if (
    report.gateProof &&
    isValidPreflightGateProof(report.gateProof, providers, models, undefined, targets)
  ) {
    return { ran: false, ok: true };
  }

  // Check A runs strictly before opening any lease or sending any live provider probe ($0).
  const selftest = await (opts.gateOpts.preflightSelftest ?? runPreflightSelftest)();
  if (!selftest.ok) {
    const failed = selftest.checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail);
    const stop: Stop = {
      code: "E_PREFLIGHT_SELFTEST",
      message: "keyless planted-bug selftest failed: " + (failed.join("; ") || "selftest returned ok=false"),
    };
    report.stops.push(stop);
    return { ran: false, ok: false, stops: [stop] };
  }

  if (targets.length === 0) {
    const stop: Stop = {
      code: "E_PREFLIGHT_GATE",
      message: "preflight-gate requires at least one provider; refusing empty provider list",
    };
    report.stops.push(stop);
    return { ran: false, ok: false, stops: [stop] };
  }

  const runFile = join(opts.out, "run.json");
  if (!call.resume) {
    const occupied = checkFreshOutDir(runFile, opts.out, opts.runId);
    if (occupied) {
      report.stops.push(occupied);
      return { ran: false, ok: false, stops: [occupied], occupied: true };
    }
  }

  const bin = opts.env.GSTACK_EVALS_DOCKER_BIN || "docker";
  const local = openLocalLedger(call.ledger);
  let leaseId: string | null = null;
  let leaseSettled = false;
  let probesStarted = false;
  let settledGate: PreflightGateReport | null = null;
  const journal = join(opts.out, "proxy", "journal.ndjson");
  const receiptPath = join(opts.out, PREFLIGHT_RECEIPT_FILE);

  try {
    // Claim run.json exclusively on a fresh run before opening a lease so two concurrent fresh calls cannot clobber each other.
    let claimedFreshRunFile = false;
    if (!call.resume) {
      mkdirSync(opts.out, { recursive: true });
      try {
        writeFileSync(
          runFile,
          JSON.stringify(
            {
              schema_version: 1,
              run_id: opts.runId,
              verdict_id: opts.verdictId,
              started_at: opts.startedAt,
              committed_before: opts.committedBefore,
              ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
              ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
              repair: opts.repair,
              recovery: null,
            } satisfies RunFile,
            null,
            2,
          ) + "\n",
          { flag: "wx" },
        );
        claimedFreshRunFile = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          const occupied = checkFreshOutDir(runFile, opts.out, opts.runId) ?? {
            code: "E_USAGE" as ReasonCode,
            message: opts.out + " was claimed by another run; pass --resume " + opts.out + " or choose a fresh --out directory",
          };
          report.stops.push(occupied);
          return { ran: false, ok: false, stops: [occupied], occupied: true };
        }
        throw err;
      }
    }
    try {
      mkdirSync(join(opts.out, "proxy"), { recursive: true });
      writeFileSync(journal, "", { flag: "a" });
    } catch (error) {
      if (claimedFreshRunFile) rmSync(runFile, { force: true });
      throw error;
    }
    let lease;
    try {
      lease = openLease(call.record.path, local, {
        item: call.item!,
        run_id: opts.runId,
        amount_micros: opts.leaseCap,
        requireAdmission: rigAdmission({ proof: "trial", fingerprint: (proof) => hostFingerprint(proof, bin) }),
        ...(call.stage ? { stage: call.stage } : {}),
      });
    } catch (error) {
      if (claimedFreshRunFile) {
        let itemBoundToUs = false;
        try {
          itemBoundToUs = readItem(call.record.path, call.item!).run_id === opts.runId;
        } catch {}
        if (itemBoundToUs) {
          try {
            atomicWriteJson(runFile, {
              schema_version: 1,
              run_id: opts.runId,
              verdict_id: opts.verdictId,
              started_at: opts.startedAt,
              committed_before: opts.committedBefore,
              ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
              ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
              repair: opts.repair,
              recovery: null,
              ended: {
                exit_code: 2,
                reasons: [error instanceof LedgerError ? error.code + " " + error.message : String((error as Error)?.message ?? error)],
                committed: 0,
              },
            } satisfies RunFile);
          } catch {}
        } else {
          try {
            rmSync(runFile, { force: true });
          } catch {}
        }
      }
      if (error instanceof LedgerError) {
        const stop: Stop = { code: error.code, message: error.message };
        report.stops.push(stop);
        return { ran: false, ok: false, stops: [stop] };
      }
      throw error;
    }
    leaseId = lease.lease_id;
    // Persist recovery metadata BEFORE the first live probe sends so a mid-probe crash settles cleanly on --resume.
    withDirLockSync(opts.out, () => {
      atomicWriteJson(runFile, {
        schema_version: 1,
        run_id: opts.runId,
        verdict_id: opts.verdictId,
        started_at: opts.startedAt,
        committed_before: opts.committedBefore,
        ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
        ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
        repair: opts.repair,
        recovery: { lease_id: leaseId!, proxy_container: "", journal },
      } satisfies RunFile);
    });

    const stopsBefore = report.stops.length;
    const passedBefore = report.passed.length;
    probesStarted = true;
    const gate = await runLivePreflightGate(call, report, {
      env: opts.env,
      fetchImpl: opts.gateOpts.preflightFetch,
      selftest: async () => selftest,
      metering: {
        ledger: local,
        leaseId,
        runId: opts.runId,
        journal,
        ...(opts.gateOpts.preflightProbeAllowanceMicros !== undefined
          ? { probeAllowanceMicros: opts.gateOpts.preflightProbeAllowanceMicros }
          : {}),
      },
    });
    if (!gate) {
      const closed = settleLease(call.record.path, local, leaseId);
      leaseSettled = true;
      withDirLockSync(opts.out, () => {
        atomicWriteJson(runFile, {
          schema_version: 1,
          run_id: opts.runId,
          verdict_id: opts.verdictId,
          started_at: opts.startedAt,
          committed_before: opts.committedBefore,
          ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
          ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
          repair: opts.repair,
          recovery: null,
          ended: {
            exit_code: 0,
            reasons: [],
            committed: closed.spent_micros,
            ...(closed.unknown_micros ? { held: closed.unknown_micros } : {}),
            ...(closed.unknown_calls ? { unknown: closed.unknown_calls } : {}),
          },
        } satisfies RunFile);
      });
      return { ran: false, ok: true };
    }
    settledGate = gate;

    if (existsSync(journal)) {
      await reconcileJournal(journal, local);
    }

    const newStops = report.stops.slice(stopsBefore);
    const passedLine = report.passed.length > passedBefore ? report.passed[report.passed.length - 1]! : null;
    let settled: CloseFile | null = null;
    if (!gate.ok || !opts.keepLeaseOpen) {
      const journaled = existsSync(journal) ? journalCapStops(journal) : [];
      const capStopped = gate.code === "CAP_STOP" || journaled.includes(leaseId);
      const stopScope = capStopped && call.stage ? STAGE_STOP_SCOPE : journaledStop(local, leaseId, { cap_stops: journaled });
      settled = settleLease(call.record.path, local, leaseId, undefined, stopScope);
      leaseSettled = true;
    }

    const receipt = buildPreflightReceipt(opts.runId, leaseId, journal, gate, settled);
    const { summaryLine, sideEffects, resourceIds, runSummary } = preflightAccountingSummary(receipt, receiptPath);
    const runRecordBase = {
      schema_version: 1 as const,
      run_id: opts.runId,
      verdict_id: opts.verdictId,
      started_at: opts.startedAt,
      committed_before: opts.committedBefore,
      ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
      ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
      repair: opts.repair,
      recovery: null,
    };

    // Serialize finalization under an exclusive directory flock so a concurrent --resume cannot interleave between
    // persisting settled spend in run.json, writing preflight.json, and attaching the preflight summary to run.json.
    withDirLockSync(opts.out, () => {
      let runFilePersisted = false;
      let interimRunText: string | null = null;
      if (settled) {
        const interimRecord: RunFile = {
          ...runRecordBase,
          ended: {
            exit_code: gate.ok ? 0 : 2,
            reasons: newStops.map((s) => s.code + " " + s.message),
            committed: settled.spent_micros,
            ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
            ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
          },
        };
        try {
          atomicWriteJson(runFile, interimRecord);
          interimRunText = JSON.stringify(interimRecord, null, 2) + "\n";
          runFilePersisted = true;
        } catch (runWriteError) {
          const failedAccounting = preflightAccountingSummary(receipt, receiptPath, {
            receiptState: "not_attempted",
            runFileWritten: false,
            leaseSettled: true,
          });
          throw new MeteredPreflightInternalError(
            "failed to write " + runFile + ": " + String((runWriteError as Error)?.message ?? runWriteError),
            runWriteError,
            {
              out: opts.out,
              runId: opts.runId,
              summaryLine: failedAccounting.summaryLine,
              sideEffects: failedAccounting.sideEffects,
              resourceIds: failedAccounting.resourceIds,
            },
          );
        }
      }

      try {
        atomicWriteJson(receiptPath, receipt);
      } catch (receiptError) {
        let settleErrMsg: string | null = null;
        if (!leaseSettled) {
          try {
            const journaled = existsSync(journal) ? journalCapStops(journal) : [];
            const stopScope = journaled.includes(leaseId!) && call.stage ? STAGE_STOP_SCOPE : journaledStop(local, leaseId!, { cap_stops: journaled });
            settled = settleLease(call.record.path, local, leaseId!, undefined, stopScope);
            leaseSettled = true;
          } catch (settleErr) {
            settleErrMsg = String((settleErr as Error)?.message ?? settleErr);
          }
        }
        const errMsg = String((receiptError as Error)?.message ?? receiptError);
        const failReasons = [
          ...newStops.map((s) => s.code + " " + s.message),
          "E_INTERNAL failed to write " + receiptPath + ": " + errMsg,
          ...(settleErrMsg ? ["E_INTERNAL failed to settle lease " + leaseId + ": " + settleErrMsg] : []),
        ];
        if (settled) {
          try {
            const unchanged = interimRunText === null || (existsSync(runFile) && readFileSync(runFile, "utf8") === interimRunText);
            if (unchanged) {
              atomicWriteJson(runFile, {
                ...runRecordBase,
                ended: {
                  exit_code: 2,
                  reasons: failReasons,
                  committed: settled.spent_micros,
                  ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
                  ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
                },
              } satisfies RunFile);
              runFilePersisted = true;
            }
          } catch {
            // Interim run.json already recorded settled spend on disk when runFilePersisted is true.
          }
        }
        const finalReceipt = buildPreflightReceipt(opts.runId, leaseId!, journal, gate, settled);
        const finalAccounting = preflightAccountingSummary(finalReceipt, receiptPath, {
          receiptState: "write_failed",
          runFileWritten: runFilePersisted,
          leaseSettled: settled !== null,
          settlementError: settleErrMsg,
        });
        throw new MeteredPreflightInternalError(
          "failed to write preflight receipt " + receiptPath + ": " + errMsg + (settleErrMsg ? " (lease settlement also failed: " + settleErrMsg + ")" : ""),
          receiptError,
          {
            out: opts.out,
            runId: opts.runId,
            summaryLine: finalAccounting.summaryLine,
            sideEffects: finalAccounting.sideEffects,
            resourceIds: finalAccounting.resourceIds,
          },
        );
      }

      if (settled && interimRunText !== null && existsSync(runFile) && readFileSync(runFile, "utf8") === interimRunText) {
        try {
          atomicWriteJson(runFile, {
            ...runRecordBase,
            preflight: runSummary,
            ended: {
              exit_code: gate.ok ? 0 : 2,
              reasons: newStops.map((s) => s.code + " " + s.message),
              committed: settled.spent_micros,
              ...(settled.unknown_micros ? { held: settled.unknown_micros } : {}),
              ...(settled.unknown_calls ? { unknown: settled.unknown_calls } : {}),
            },
          } satisfies RunFile);
        } catch (runUpdateError) {
          throw new MeteredPreflightInternalError(
            "failed to update " + runFile + ": " + String((runUpdateError as Error)?.message ?? runUpdateError),
            runUpdateError,
            {
              out: opts.out,
              runId: opts.runId,
              summaryLine,
              sideEffects,
              resourceIds,
            },
          );
        }
      }
    });

    return {
      ran: true,
      ok: gate.ok,
      receipt,
      receiptPath,
      journal,
      leaseId,
      settled,
      sharedLeaseId: gate.ok && opts.keepLeaseOpen ? leaseId : null,
      stops: newStops,
      summaryLine,
      sideEffects,
      resourceIds,
      runSummary,
      passedLine,
    };
  } catch (error) {
    if (error instanceof MeteredPreflightInternalError) throw error;
    if (leaseId && !leaseSettled) {
      let closed: CloseFile | null = null;
      let journalReadable = true;
      let stopScope: string | undefined;
      let settleErrMsg: string | null = null;
      try {
        if (probesStarted && existsSync(journal)) {
          await reconcileJournal(journal, local);
          const journaled = journalCapStops(journal);
          stopScope = journaled.includes(leaseId) && call.stage ? STAGE_STOP_SCOPE : journaledStop(local, leaseId, { cap_stops: journaled });
        }
      } catch (reconcileErr) {
        journalReadable = false;
        settleErrMsg = String((reconcileErr as Error)?.message ?? reconcileErr);
      }
      if (journalReadable) {
        try {
          closed = settleLease(call.record.path, local, leaseId, undefined, stopScope);
        } catch (settleErr) {
          settleErrMsg = String((settleErr as Error)?.message ?? settleErr);
        }
      }
      if (closed) {
        let runSaved = false;
        try {
          withDirLockSync(opts.out, () => {
            atomicWriteJson(runFile, {
              schema_version: 1,
              run_id: opts.runId,
              verdict_id: opts.verdictId,
              started_at: opts.startedAt,
              committed_before: opts.committedBefore,
              ...(opts.heldBefore ? { held_before: opts.heldBefore } : {}),
              ...(opts.unknownBefore ? { unknown_before: opts.unknownBefore } : {}),
              repair: opts.repair,
              recovery: null,
              ended: {
                exit_code: 2,
                reasons: [String((error as Error)?.message ?? error)],
                committed: closed!.spent_micros,
                ...(closed!.unknown_micros ? { held: closed!.unknown_micros } : {}),
                ...(closed!.unknown_calls ? { unknown: closed!.unknown_calls } : {}),
              },
            } satisfies RunFile);
          });
          runSaved = true;
        } catch {
          // Ledger already recorded the settled close; report runFileWritten=false below.
        }
        if (closed.spent_micros > 0 || closed.unknown_micros > 0 || closed.unknown_calls > 0 || probesStarted) {
          const fallbackReceipt: PreflightReceipt = settledGate
            ? buildPreflightReceipt(opts.runId, leaseId, journal, settledGate, closed)
            : {
                schema_version: 1,
                kind: "preflight_probe",
                run_id: opts.runId,
                lease_id: leaseId,
                journal,
                recorded_at: new Date().toISOString(),
                ok: false,
                code: "E_INTERNAL",
                attempted: 0,
                succeeded: 0,
                failed: 0,
                reserved_micros: 0,
                spent_micros: closed.spent_micros,
                unknown_micros: closed.unknown_micros,
                unknown_calls: closed.unknown_calls,
                cost_usd: Number(((closed.spent_micros + closed.unknown_micros) / 1e6).toFixed(6)),
                probes: [],
              };
          const fallbackAccounting = preflightAccountingSummary(fallbackReceipt, receiptPath, {
            receiptState: "not_attempted",
            runFileWritten: runSaved,
            leaseSettled: true,
            probeCountsKnown: settledGate !== null,
          });
          throw new MeteredPreflightInternalError(
            String((error as Error)?.message ?? error),
            error,
            {
              out: opts.out,
              runId: opts.runId,
              summaryLine: fallbackAccounting.summaryLine,
              sideEffects: fallbackAccounting.sideEffects,
              resourceIds: fallbackAccounting.resourceIds,
            },
          );
        }
      } else if (probesStarted) {
        let ledgerSpent = 0;
        let ledgerUnknown = 0;
        let ledgerUnknownCalls = 0;
        try {
          for (const m of local.meters(leaseId).values()) {
            ledgerSpent += m.spent_micros;
            ledgerUnknown += m.unknown_micros;
            ledgerUnknownCalls += m.unknown_calls;
          }
        } catch {
          // Keep unknown status if the local ledger cannot be queried.
        }
        const openReceipt: PreflightReceipt = settledGate
          ? buildPreflightReceipt(opts.runId, leaseId, journal, settledGate, null)
          : {
              schema_version: 1,
              kind: "preflight_probe",
              run_id: opts.runId,
              lease_id: leaseId,
              journal,
              recorded_at: new Date().toISOString(),
              ok: false,
              code: "E_INTERNAL",
              attempted: 0,
              succeeded: 0,
              failed: 0,
              reserved_micros: ledgerSpent + ledgerUnknown,
              spent_micros: ledgerSpent,
              unknown_micros: ledgerUnknown,
              unknown_calls: ledgerUnknownCalls,
              cost_usd: Number(((ledgerSpent + ledgerUnknown) / 1e6).toFixed(6)),
              probes: [],
            };
        const openAccounting = preflightAccountingSummary(openReceipt, receiptPath, {
          receiptState: "not_attempted",
          runFileWritten: existsSync(runFile),
          leaseSettled: false,
          probeCountsKnown: settledGate !== null,
          spendKnown: false,
          settlementError: settleErrMsg,
        });
        throw new MeteredPreflightInternalError(
          String((error as Error)?.message ?? error) + (settleErrMsg ? " (lease settlement failed: " + settleErrMsg + ")" : ""),
          error,
          {
            out: opts.out,
            runId: opts.runId,
            summaryLine: openAccounting.summaryLine,
            sideEffects: openAccounting.sideEffects,
            resourceIds: openAccounting.resourceIds,
          },
        );
      }
    }
    throw error;
  } finally {
    local.close();
  }
}

export async function skillEvalCommand(argv: string[], io: Io = consoleIo, env: Env = process.env, mode: "run" | "preflight" = "run", gateOpts: SkillEvalGateOptions = {}): Promise<number> {
  if (mode === "run" && argv[0] === "init") return initCommand(argv.slice(1), io);
  if (mode === "run" && argv.includes("--lock")) return lockWithChecks(argv.filter((a) => a !== "--lock"), io, env);
  const parsed = parseFlags(argv, SKILL_EVAL_FLAGS, env);
  if (typeof parsed === "string") {
    io.err(codeLines("E_USAGE", ["skill-eval: " + parsed], HINT));
    return 2;
  }
  if (parsed.values.has("--help")) {
    io.out(SKILL_EVAL_HELP + "\n" + flagHelp(SKILL_EVAL_FLAGS));
    return 0;
  }
  const json = parsed.values.has("--json");
  if (parsed.values.has("--example")) {
    const others = [...parsed.from].filter(([name, source]) => source === "flag" && !["--example", "--out", "--json"].includes(name)).map(([name]) => name);
    if (others.length) {
      io.err(codeLines("E_USAGE", ["skill-eval: --example takes only --out and --json; drop " + others.join(", ")], HINT));
      return 2;
    }
    const value = parsed.values.get("--example");
    return runExample((value === true ? "pass" : value) as ExampleMode, parsed.values.has("--out") ? resolve(parsed.values.get("--out") as string) : null, json, io, version(), env);
  }
  const call = resolveCall(parsed, env);
  if ("code" in call) {
    io.err(codeLines(call.code, ["skill-eval: " + call.message], call.fix ?? (call.code === "E_USAGE" ? HINT : undefined)));
    if (json) writeErrorRecord(null, errorRecord({ code: call.code, operation: "call", message: call.message, context: errorContext(null, [], env) }, env), io.out);
    return 2;
  }
  if (call.resolverMode === "vector" || call.resolverMode === "keyword" || call.resolverMode === "hybrid") {
    const message =
      "--resolver-mode " +
      call.resolverMode +
      " requires an arm-scoped skill index or evaluator-side resolver via HostRunInput.offering; the standalone CLI supports static or none";
    io.err(codeLines("E_USAGE", ["skill-eval: " + message], HINT));
    if (json) writeErrorRecord(null, errorRecord({ code: "E_USAGE", operation: "call", message, context: errorContext(call, [], env) }, env), io.out);
    return 2;
  }
  if (!json) io.out(effectiveLines(call).join("\n"));
  let report: PreflightReport | null = null;
  try {
    const isolated = call.isolation === "docker" && !call.dryRun ? containerRunner(dirname(resolve(call.tasks)), env) : null;
    report = preflight(call, { env, dryRun: call.dryRun, host: hostCheck(call, env), ...(isFakeHost(env) || call.dryRun ? {} : { disk: diskReadings(env) }), ...(isolated ? ("runner" in isolated ? { runner: isolated.runner } : { isolationStop: isolated.stop }) : {}) });
    for (const w of report.warnings) io.err(w.code + " " + w.message);
    const refuse = (
      stops: readonly Stop[],
      names: string[],
      outDir: string | null = call.out.path,
      runIdOverride?: string,
    ): number => {
      printStops(io, stops);
      if (json) {
        const baseCtx = errorContext(call, names, env);
        const context: ErrorContext =
          outDir !== null || runIdOverride !== undefined
            ? {
                ...baseCtx,
                resource_ids: {
                  ...baseCtx.resource_ids,
                  ...(outDir !== null ? { out: outDir } : {}),
                  ...(runIdOverride !== undefined ? { run_id: runIdOverride } : {}),
                },
              }
            : baseCtx;
        writeErrorRecord(
          outDir,
          errorRecord({ code: stops[0]!.code, operation: "preflight", message: stops.map((s) => s.code + " " + s.message).join("\n"), context }, env),
          io.out,
        );
      }
      return 2;
    };
    const preflightOut = call.resume?.dir ?? call.out.path;
    let preflightRunId = call.runId;
    let pfPrior: RunFile | null = null;
    const resolveRefuseTarget = (occupied: boolean): { outDir: string | null; runId?: string } => {
      if (call.resume) {
        if (occupied) return { outDir: null };
        if (!pfPrior) {
          pfPrior = readValidRunFile(join(preflightOut, "run.json"), preflightOut);
          if (pfPrior) preflightRunId = pfPrior.run_id;
        }
        return pfPrior ? { outDir: preflightOut, runId: preflightRunId } : { outDir: null };
      }
      return {
        outDir: occupied || isOutDirOccupiedByAnotherRun(call.out.path, call.runId) ? null : call.out.path,
      };
    };
    if (call.dryRun) {
      if (report.stops.length) {
        const target = resolveRefuseTarget(false);
        return refuse(report.stops, report.env_names, target.outDir, target.runId);
      }
      io.out(json ? JSON.stringify(report.plan) : planLines(report.plan!, call.parallel).join("\n"));
      return 0;
    }
    let preflightMetered: Extract<MeteredPreflightOutcome, { ran: true }> | null = null;
    let preflightOccupied = false;
    const meteredEligible = shouldEnforcePreflightGate({ budgetCapMicros: call.spendCap });
    if (mode === "preflight" && !call.dryRun && !isFakeHost(env) && report.stops.length === 0) {
      if (call.resume) {
        const pfRunFile = join(preflightOut, "run.json");
        if (!existsSync(pfRunFile)) {
          report.stops.push({ code: "E_NOT_RESUMABLE", message: preflightOut + " holds no run.json, so there is no real-host run to resume", fix: "Point --resume at the out directory of a run on --host claude or codex." });
        } else {
          pfPrior = readValidRunFile(pfRunFile, preflightOut);
          if (!pfPrior) {
            report.stops.push({ code: "E_NOT_RESUMABLE", message: preflightOut + " holds an unreadable run.json, so there is no real-host run to resume", fix: "Inspect run.json or start a new run in a fresh --out directory." });
          } else {
            preflightRunId = pfPrior.run_id;
            const terminal = (pfPrior.ended?.reasons ?? []).map((r) => r.split(" ")[0]!).filter((c) => TERMINAL.includes(c));
            if (terminal.length) {
              report.stops.push({ code: "E_NOT_RESUMABLE", message: "the run ended on " + terminal.join(", ") + ", which continuing cannot change" });
            } else if (!meteredEligible && pfPrior.recovery && !pfPrior.ended) {
              // Sub-$100 preflight stays strictly read-only: never stop a potentially active proxy or settle an open lease.
              preflightOccupied = true;
              report.stops.push({
                code: "E_LEASE_UNSETTLED",
                message:
                  preflightOut +
                  " holds an active or unsettled run (" +
                  pfPrior.run_id +
                  ", lease " +
                  pfPrior.recovery.lease_id +
                  "); sub-$100 preflight does not stop proxies or settle open leases",
                fix: "Wait for an active run to finish, or resume with `gstack-evals skill-eval --resume " + preflightOut + "` to recover a crashed run.",
              });
            } else {
              if (meteredEligible) {
                await recoverPriorRun(call, pfRunFile, pfPrior, env);
              }
              try {
                readJournal(preflightOut, (line) => io.err(line));
              } catch (error) {
                if (!(error instanceof JournalCorruptError)) throw error;
                report.stops.push(journalCorruptStop(error));
              }
            }
          }
        }
      }
      if (report.stops.length === 0) {
        if (!meteredEligible) {
          // Under $100, preflight stays strictly $0 by running Check A (keyless planted-bug selftest) only.
          const st = await (gateOpts.preflightSelftest ?? runPreflightSelftest)();
          if (!st.ok) {
            const failed = st.checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail);
            report.stops.push({ code: "E_PREFLIGHT_SELFTEST", message: failed.join("; ") || "keyless planted-bug selftest failed" });
          } else {
            report.passed.push("preflight-gate: keyless planted-bug selftest passed ($0 API)");
          }
        } else {
          const pfCommittedBefore = pfPrior ? pfPrior.committed_before + (pfPrior.ended?.committed ?? 0) : 0;
          const pfHeldBefore = pfPrior ? (pfPrior.held_before ?? 0) + (pfPrior.ended?.held ?? 0) : 0;
          const pfUnknownBefore = pfPrior ? (pfPrior.unknown_before ?? 0) + (pfPrior.ended?.unknown ?? 0) : 0;
          preflightRunId = pfPrior?.run_id ?? call.runId;
          const pfVerdictId = pfPrior && !call.resume?.repair ? pfPrior.verdict_id : call.runId;
          const metered = await runMeteredSkillEvalPreflight(call, report, {
            out: preflightOut,
            runId: preflightRunId,
            verdictId: pfVerdictId,
            startedAt: pfPrior?.started_at ?? new Date().toISOString(),
            committedBefore: pfCommittedBefore,
            heldBefore: pfHeldBefore,
            unknownBefore: pfUnknownBefore,
            repair: call.resume?.repair ?? null,
            leaseCap: Math.max(0, call.spendCap! - pfCommittedBefore - pfHeldBefore),
            keepLeaseOpen: false,
            env,
            gateOpts,
          });
          if (metered.ran) preflightMetered = metered;
          else if (!metered.ok && metered.occupied) preflightOccupied = true;
        }
      }
    }
    if (!json) for (const line of report.passed) io.out("ok " + line);
    if (report.stops.length) {
      if (report.plan && report.stops.some((s) => s.code === "E_USAGE" && s.message.startsWith("--spend-cap"))) io.out(planLines(report.plan, call.parallel).join("\n"));
      if (preflightMetered) {
        for (const s of report.stops) io.err(codeLines(s.code, [s.message, preflightMetered.summaryLine], s.fix));
        if (json) {
          const baseCtx = errorContext(call, report.env_names, env);
          writeErrorRecord(
            preflightOut,
            errorRecord(
              {
                code: report.stops[0]!.code,
                operation: "preflight",
                message: report.stops.map((s) => s.code + " " + s.message).join("\n") + "\n" + preflightMetered.summaryLine,
                side_effects: preflightMetered.sideEffects,
                context: {
                  ...baseCtx,
                  resource_ids: { ...baseCtx.resource_ids, out: preflightOut, run_id: preflightRunId, ...preflightMetered.resourceIds },
                },
              },
              env,
            ),
            io.out,
          );
        }
        return 2;
      }
      const target = resolveRefuseTarget(preflightOccupied);
      return refuse(report.stops, report.env_names, target.outDir, target.runId);
    }
    if (mode === "preflight") {
      const spendNote = preflightMetered
        ? preflightMetered.receipt.succeeded +
          "/" +
          preflightMetered.receipt.attempted +
          " live preflight probe(s) metered on lease " +
          preflightMetered.leaseId +
          " (spent " +
          fmtUsd(preflightMetered.receipt.spent_micros) +
          (preflightMetered.receipt.unknown_micros ? ", unknown " + fmtUsd(preflightMetered.receipt.unknown_micros) : "") +
          "; receipt " +
          preflightMetered.receiptPath +
          "; continue with --resume " +
          preflightOut +
          "); no eval wave spent"
        : "nothing was spent";
      io.out(
        json
          ? JSON.stringify({
              preflight: "pass",
              steps: report.passed,
              live_provider_probe: preflightMetered !== null,
              ...(preflightMetered
                ? {
                    run_id: preflightRunId,
                    resume_dir: preflightOut,
                    preflight_probes: { ...preflightMetered.receipt, receipt: preflightMetered.receiptPath },
                  }
                : {}),
              warnings: report.warnings.map((w) => w.code + " " + w.message),
            })
          : "PREFLIGHT: pass (" + report.passed.length + " steps; " + spendNote + ")",
      );
      return 0;
    }
    if (isFakeHost(env) && call.resume) {
      io.err(codeLines("E_USAGE", ["skill-eval: --resume continues a run on Claude Code or Codex; the fake host keeps no journal to resume"], HINT));
      return 2;
    }
    const fake = isFakeHost(env);
    const exit = fake ? runOnFakeHost(call, report, io, env, json) : await runOnRealHost(call, report, io, env, json, dockerRig, gateOpts);
    const ownedOut =
      fake ||
      exit !== 2 ||
      (() => {
        if (call.resume) return isResumableRunDirOwned(call.resume.dir);
        const rf = join(call.out.path, "run.json");
        if (!existsSync(rf)) return false;
        try {
          const parsed = JSON.parse(readFileSync(rf, "utf8")) as Partial<RunFile>;
          return parsed.run_id === call.runId;
        } catch {
          return false;
        }
      })();
    return ownedOut && !mirrorReceipts(call, io, json) ? 2 : exit;
  } catch (error) {
    return internal(io, call, error, report?.env_names ?? [], env, json, mode);
  }
}

/** --mirror: the run's verdict and receipts, scrubbed of transcripts, machine paths and meter ids, copied to the mirror directory. False when the mirror directory is the out directory, after printing E_USAGE. */
export function mirrorReceipts(call: Call, io: Io, json: boolean): boolean {
  if (!call.mirror) return true;
  const roots = [dirname(resolve(call.tasks)), call.ledger.path, call.record.path, REPO_ROOT, homedir(), tmpdir(), process.cwd(), ...call.arms.arms.flatMap((a) => (a.kind === "overlay" && a.dir ? [a.dir] : []))];
  let written: string[];
  try {
    written = mirrorRun(call.resume?.dir ?? call.out.path, call.mirror, roots);
  } catch (error) {
    if (!(error instanceof MirrorAliasError)) throw error;
    io.err(codeLines("E_USAGE", ["skill-eval: --mirror: " + error.message], HINT));
    return false;
  }
  if (!json) io.out("mirror: " + written.length + " files in " + call.mirror);
  return true;
}

/** After preflight, which stops a real host until U9 and U10 land: the trials on the fake host, then U6's verdict. */
function runOnFakeHost(call: Call, report: PreflightReport, io: Io, env: Env, json: boolean): number {
  const started = Date.now();
  const ids = new Set(report.tasks.map((t) => t.id));
  const tasks = verdictTasks(report.contract!).filter((t) => ids.has(t.id));
  let run;
  try {
    run = runFake({ models: call.models, arms: call.arms.arms.map((a) => a.name), tasks, trials: call.trials, cap: call.spendCap, calibrateOnly: call.calibrate, ...(report.lock?.gate ? { gate: report.lock.gate } : {}) }, loadScript(env.GSTACK_EVALS_FAKE_HOST!));
  } catch (error) {
    if (!(error instanceof FakeHostError)) throw error;
    io.err(codeLines("E_USAGE", ["skill-eval: " + error.message], HINT));
    return 2;
  }
  if (call.calibrate) return finishCalibration(run, [], { committed: run.spent, unknown: 0, lease_id: null, cap: call.spendCap! }, call.out.path, io, json);
  const judged = tasks.some((t) => t.judge);
  const base = call.arms.base ? call.arms.base.ref.repo + "@" + call.arms.base.ref.sha : null;
  const context: VerdictContext = {
    verdict_id: call.runId,
    harness_version: version(),
    trials: call.trials,
    effective: { noise_floor: call.noiseFloor, parallel: call.parallel, timeout_s: call.timeoutS, judge_model: judged ? call.judgeModel : null, isolation: call.isolation, policy_sha256: call.policy.sha256, base, skill: call.arms.skill?.name ?? null },
    harness: { host: call.host, host_version: "fake", gstack_evals_version: version(), adapter_sha256: FAKE_ADAPTER_SHA256, image_digest: null, base },
    arm_trees: Object.fromEntries(call.arms.arms.flatMap((a) => (a.kind === "overlay" && a.dir ? [[a.name, treeSha256(readSkillFiles(a.dir))]] : []))),
    lock: report.lock ? { tasks_sha256: report.lock.lock.tasks.sha256, ext_sha256: report.lock.lock.ext?.sha256 ?? null, commit: report.lock.commit, post_hoc: false } : null,
    levels: null,
    spend: { ledger: call.ledger.path, ledger_record: call.record.path, committed: run.spent, reserved: 0, unknown: 0, cap: call.spendCap!, line_item: call.item, lease_id: null, approval: null, caps_history: [call.spendCap!] },
    adjudication: { blinded: true, judge_model: judged ? call.judgeModel : null },
    resumed_from: null,
    wall_s: (Date.now() - started) / 1000,
    rig: null,
  };
  return finishRun(run, context, call.out.path, io, json, { ...DEFAULT_OPTIONS, margin_points: call.margin });
}

/** Stop codes after which --resume refuses (E_NOT_RESUMABLE): the run cannot get further by continuing. */
const TERMINAL = ["NOT_MEASURABLE", "MARGIN_NOT_ATTEMPTED", "VACUOUS_CHECK", "LOCK_MISSING", "LOCK_DRIFT", "E_USER_TURNS_MISSING", "E_INTERACTIVE_HOST", "E_LOOSE_GSTACK"];

interface RunFile {
  schema_version: 1;
  run_id: string;
  verdict_id: string;
  started_at: string;
  /** Micro-dollars committed by earlier attempts of this run, before this one started. */
  committed_before: number;
  /** Micro-dollars earlier attempts of this run left held as unknown: sends whose spend is not known. Absent when none. A resumed attempt plans and leases its cap less both. */
  held_before?: number;
  /** Unknown-outcome call count left by earlier attempts of this run. Absent when none. */
  unknown_before?: number;
  repair: string | null;
  recovery: { lease_id: string; proxy_container: string; journal: string } | null;
  preflight?: RunPreflightSummary;
  ended?: { exit_code: number; reasons: string[]; committed: number; held?: number; unknown?: number };
}

/** After preflight on Claude Code or Codex: the Docker rig, calibration, the trials, then U6's verdict. makeRig is the Docker rig except in tests. --resume continues the run in its out directory; --repair reruns the cells whose key changed under a new verdict id. */
export async function runOnRealHost(call: Call, report: PreflightReport, io: Io, env: Env, json: boolean, makeRig: typeof dockerRig = dockerRig, gateOpts: SkillEvalGateOptions = {}): Promise<number> {
  const resume = call.resume;
  const started = Date.now();
  const ids = new Set(report.tasks.map((t) => t.id));
  const tasks = verdictTasks(report.contract!).filter((t) => ids.has(t.id));
  const notReady = hostReadiness(call, tasks, report.contract!.ext?.sidecar?.tasks ?? {});
  if (notReady) {
    printStops(io, [notReady]);
    return 2;
  }
  const out = resume?.dir ?? call.out.path;
  const runFile = join(out, "run.json");
  let prior: RunFile | null = null;
  let reuse: Map<string, JournalEntry> | undefined;
  if (resume) {
    if (!existsSync(runFile)) {
      const stop: Stop = { code: "E_NOT_RESUMABLE", message: out + " holds no run.json, so there is no real-host run to resume", fix: "Point --resume at the out directory of a run on --host claude or codex." };
      printStops(io, [stop]);
      if (json) writeErrorRecord(null, errorRecord({ code: stop.code, operation: "resume", message: stop.code + " " + stop.message, context: errorContext(call, report.env_names, env) }, env), io.out);
      return 2;
    }
    prior = readValidRunFile(runFile, out);
    if (!prior) {
      const stop: Stop = { code: "E_NOT_RESUMABLE", message: out + " holds an unreadable run.json, so there is no real-host run to resume", fix: "Inspect run.json or start a new run in a fresh --out directory." };
      printStops(io, [stop]);
      if (json) writeErrorRecord(null, errorRecord({ code: stop.code, operation: "resume", message: stop.code + " " + stop.message, context: errorContext(call, report.env_names, env) }, env), io.out);
      return 2;
    }
    const terminal = (prior.ended?.reasons ?? []).map((r) => r.split(" ")[0]!).filter((c) => TERMINAL.includes(c));
    if (terminal.length) {
      printStops(io, [{ code: "E_NOT_RESUMABLE", message: "the run ended on " + terminal.join(", ") + ", which continuing cannot change" }]);
      return 2;
    }
    await recoverPriorRun(call, runFile, prior, env);
    try {
      reuse = readJournal(out, (line) => io.err(line));
    } catch (error) {
      if (!(error instanceof JournalCorruptError)) throw error;
      const stop = journalCorruptStop(error);
      printStops(io, [stop]);
      if (json) {
        const baseCtx = errorContext(call, report.env_names, env);
        writeErrorRecord(
          out,
          errorRecord(
            {
              code: stop.code,
              operation: "resume",
              message: stop.message,
              context: {
                ...baseCtx,
                resource_ids: { ...baseCtx.resource_ids, out, run_id: prior.run_id ?? call.runId },
              },
            },
            env,
          ),
          io.out,
        );
      }
      return 2;
    }
  } else {
    const occupied = checkFreshOutDir(runFile, out, call.runId);
    if (occupied) {
      printStops(io, [occupied]);
      if (json) {
        writeErrorRecord(
          null,
          errorRecord(
            {
              code: occupied.code,
              operation: "preflight",
              message: occupied.code + " " + occupied.message,
              context: errorContext(call, report.env_names, env),
            },
            env,
          ),
          io.out,
        );
      }
      return 2;
    }
  }
  const priorCommittedBefore = prior ? prior.committed_before + (prior.ended?.committed ?? 0) : 0;
  let committedBefore = priorCommittedBefore;
  const runId = prior?.run_id ?? call.runId;
  const verdictId = prior && !resume?.repair ? prior.verdict_id : call.runId;
  const priorHeldBefore = prior ? (prior.held_before ?? 0) + (prior.ended?.held ?? 0) : 0;
  let heldBefore = priorHeldBefore;
  const priorUnknownBefore = prior ? (prior.unknown_before ?? 0) + (prior.ended?.unknown ?? 0) : 0;
  let unknownBefore = priorUnknownBefore;
  const runStartedAt = prior?.started_at ?? new Date(started).toISOString();
  const totalCap = Math.max(0, call.spendCap! - committedBefore - heldBefore);
  const reusePreflightLease = gateOpts.reusePreflightLease ?? (makeRig === dockerRig);

  // Enforce pre-fleet gate strictly AFTER any crash recovery (so dead proxy/lease always settle) and BEFORE makeRig.
  // Live probes (>= $100) are budgeted and metered through MeteringProxy on a real lease and recorded in <out>/proxy/journal.ndjson and <out>/preflight.json.
  const preflightOutcome = await runMeteredSkillEvalPreflight(call, report, {
    out,
    runId,
    verdictId,
    startedAt: runStartedAt,
    committedBefore,
    heldBefore,
    unknownBefore,
    repair: resume?.repair ?? null,
    leaseCap: totalCap,
    keepLeaseOpen: reusePreflightLease,
    env,
    gateOpts,
  });
  if (!preflightOutcome.ok) {
    if (preflightOutcome.ran) {
      for (const s of preflightOutcome.stops) io.err(codeLines(s.code, [s.message, preflightOutcome.summaryLine], s.fix));
      if (json) {
        const baseCtx = errorContext(call, report.env_names, env);
        writeErrorRecord(
          out,
          errorRecord(
            {
              code: preflightOutcome.stops[0]!.code,
              operation: "preflight",
              message: preflightOutcome.stops.map((s) => s.code + " " + s.message).join("\n") + "\n" + preflightOutcome.summaryLine,
              side_effects: preflightOutcome.sideEffects,
              context: {
                ...baseCtx,
                resource_ids: { ...baseCtx.resource_ids, out, run_id: runId, ...preflightOutcome.resourceIds },
              },
            },
            env,
          ),
          io.out,
        );
      }
      return 2;
    }
    printStops(io, preflightOutcome.stops);
    if (json) {
      writeErrorRecord(
        preflightOutcome.occupied ? null : out,
        errorRecord(
          {
            code: preflightOutcome.stops[0]!.code,
            operation: "preflight",
            message: preflightOutcome.stops.map((s) => s.code + " " + s.message).join("\n"),
            context: errorContext(call, report.env_names, env),
          },
          env,
        ),
        io.out,
      );
    }
    return 2;
  }

  let sharedLeaseId: string | null = null;
  let preflightRunSummary: RunPreflightSummary | undefined;
  let cap = totalCap;
  if (preflightOutcome.ran) {
    preflightRunSummary = preflightOutcome.runSummary;
    if (!json && preflightOutcome.passedLine) io.out("ok " + preflightOutcome.passedLine);
    if (preflightOutcome.sharedLeaseId) {
      sharedLeaseId = preflightOutcome.sharedLeaseId;
      cap = Math.max(0, totalCap - preflightOutcome.receipt.spent_micros - preflightOutcome.receipt.unknown_micros);
    } else if (preflightOutcome.settled) {
      committedBefore += preflightOutcome.settled.spent_micros;
      heldBefore += preflightOutcome.settled.unknown_micros;
      unknownBefore += preflightOutcome.settled.unknown_calls;
      cap = Math.max(0, call.spendCap! - committedBefore - heldBefore);
    }
  }

  const holder = call.arms.arms.find((a) => a.kind === "overlay" && a.dir !== null);
  const skill = call.arms.skill?.name ?? (holder && holder.kind === "overlay" && holder.dir ? skillName(holder.dir) : null);
  const nonce = randomUUID().slice(0, 8);
  const outputCaps = Object.fromEntries(call.models.map((m) => [m, outputCapsFor(m, call)]));
  let rig: HostRig;
  try {
    rig = makeRig({ ...call, runId, out: { ...call.out, path: out } }, { env, skill, nonce, cap, ...(sharedLeaseId ? { lease: sharedLeaseId } : {}) });
  } catch (error) {
    let closedShared: CloseFile | null = null;
    if (sharedLeaseId) {
      closedShared = settleOpenLeaseIfNeeded(call.record.path, call.ledger, sharedLeaseId).close;
    }
    const message = String((error as Error)?.message ?? error);
    const code = error instanceof LedgerError ? error.code : message.split(":")[0]!;
    if (preflightOutcome.ran) {
      const committedOnFail = sharedLeaseId
        ? (closedShared?.spent_micros ?? preflightOutcome.receipt.spent_micros)
        : (preflightOutcome.settled?.spent_micros ?? preflightOutcome.receipt.spent_micros);
      const heldOnFail = sharedLeaseId
        ? (closedShared?.unknown_micros ?? preflightOutcome.receipt.unknown_micros)
        : (preflightOutcome.settled?.unknown_micros ?? preflightOutcome.receipt.unknown_micros);
      const unknownOnFail = sharedLeaseId
        ? (closedShared?.unknown_calls ?? preflightOutcome.receipt.unknown_calls)
        : (preflightOutcome.settled?.unknown_calls ?? preflightOutcome.receipt.unknown_calls);
      mkdirSync(out, { recursive: true });
      withDirLockSync(out, () => {
        atomicWriteJson(runFile, {
          schema_version: 1,
          run_id: runId,
          verdict_id: verdictId,
          started_at: runStartedAt,
          committed_before: priorCommittedBefore,
          ...(priorHeldBefore ? { held_before: priorHeldBefore } : {}),
          ...(priorUnknownBefore ? { unknown_before: priorUnknownBefore } : {}),
          repair: resume?.repair ?? null,
          recovery: null,
          preflight: preflightRunSummary,
          ended: {
            exit_code: 2,
            reasons: [isReasonCode(code) ? code + " " + (error instanceof LedgerError ? message : message.slice(code.length + 1).trim()) : message],
            committed: committedOnFail,
            ...(heldOnFail ? { held: heldOnFail } : {}),
            ...(unknownOnFail ? { unknown: unknownOnFail } : {}),
          },
        } satisfies RunFile);
      });
    }
    if (!isReasonCode(code)) throw error;
    printStops(io, [{ code, message: error instanceof LedgerError ? message : message.slice(code.length + 1).trim() }]);
    return 2;
  }
  const effectiveRecovery = rig.recovery ?? (sharedLeaseId && preflightOutcome.ran ? { lease_id: sharedLeaseId, proxy_container: "", journal: preflightOutcome.journal } : null);
  const record: RunFile = { schema_version: 1, run_id: runId, verdict_id: verdictId, started_at: runStartedAt, committed_before: committedBefore, ...(heldBefore ? { held_before: heldBefore } : {}), ...(unknownBefore ? { unknown_before: unknownBefore } : {}), repair: resume?.repair ?? null, recovery: effectiveRecovery, ...(preflightRunSummary ? { preflight: preflightRunSummary } : {}) };
  let hostVersion: string | null = null;
  let run;
  let runJournalCorrupt: JournalCorruptError | null = null;
  let spend: Awaited<ReturnType<HostRig["close"]>>;
  const artifacts: ArtifactBoundsConfig = {
    maxToolOutputBytes: call.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES,
    ...(call.artifactMaxBytes != null ? { artifactMaxBytes: call.artifactMaxBytes } : {}),
  };
  const resolverMode = call.resolverMode ?? DEFAULT_RESOLVER_MODE;
  try {
    mkdirSync(out, { recursive: true });
    withDirLockSync(out, () => {
      atomicWriteJson(runFile, record);
    });
    const pins = JSON.parse(readFileSync(join(REPO_ROOT, "docker", "host-cli.json"), "utf8")) as Record<string, string | null>;
    hostVersion = call.host === "codex" ? codexHostVersion(call.models, pins.codex ?? null) : (pins[call.host] ?? null);
    run = await runOnHost({ host: call.host, models: call.models, trials: call.trials, parallel: call.parallel, timeoutS: call.timeoutS, cap, runId, out, tasksDir: dirname(resolve(call.tasks)), policy: call.policy, arms: call.arms.arms, skill, tasks: report.tasks, verdict: tasks, entries: report.contract!.ext?.sidecar?.tasks ?? {}, sidecar: report.contract!.ext?.path ?? null, nonce, calibrateOnly: call.calibrate, judgeModel: call.judgeModel, usersimModel: call.usersimModel, outputCaps, resolverMode, artifacts, keyBase: { image_digest: rig.imageDigest, recipe: recipeHash(), host_version: hostVersion, adapter_sha256: adapterSha256(call.host), isolation: call.isolation, verifier: verifierSha256() }, ...(reuse ? { reuse, repair: resume!.repair !== null } : {}), ...(report.lock?.gate ? { gate: report.lock.gate } : {}) }, rig, (line) => io.err(line));
  } catch (error) {
    if (error instanceof JournalCorruptError) {
      runJournalCorrupt = error;
    } else {
      throw error;
    }
  } finally {
    // A stage whose run stopped on its cap settles with the stop, in the write that closes it, so no later stage of the
    // shared budget is admitted: a cap stop is not retried under another stage's name.
    const capStopScope = call.stage && run?.stopped ? STAGE_STOP_SCOPE : undefined;
    spend = await rig.close(capStopScope ? { cap_stop: capStopScope } : undefined);
    if (sharedLeaseId) {
      const fallback = settleOpenLeaseIfNeeded(call.record.path, call.ledger, sharedLeaseId, capStopScope);
      if (fallback.settledNow && fallback.close) {
        spend = {
          committed: spend.committed + fallback.close.spent_micros,
          held: (spend.held ?? 0) + fallback.close.unknown_micros,
          unknown: spend.unknown + fallback.close.unknown_calls,
          lease_id: sharedLeaseId,
        };
      }
    }
  }
  if (runJournalCorrupt) {
    const stop = journalCorruptStop(runJournalCorrupt);
    printStops(io, [stop]);
    withDirLockSync(out, () => {
      atomicWriteJson(runFile, {
        ...record,
        recovery: null,
        ended: {
          exit_code: 2,
          reasons: ["E_JOURNAL_CORRUPT " + stop.message],
          committed: spend.committed,
          ...(spend.held ? { held: spend.held } : {}),
          ...(spend.unknown ? { unknown: spend.unknown } : {}),
        },
      } satisfies RunFile);
    });
    if (json) {
      const baseCtx = errorContext(call, report.env_names, env);
      writeErrorRecord(
        out,
        errorRecord(
          {
            code: stop.code,
            operation: "run",
            message: stop.message,
            side_effects:
              "Stopped on corrupt cells.ndjson; settled spend for this attempt is " +
              fmtUsd(spend.committed) +
              (spend.held ? " committed and " + fmtUsd(spend.held) + " held as unknown" : "") +
              (spend.lease_id ? " on lease " + spend.lease_id : "") +
              ", recorded in " +
              runFile +
              ".",
            context: {
              ...baseCtx,
              resource_ids: { ...baseCtx.resource_ids, out, run_id: runId, ...(spend.lease_id ? { lease_id: spend.lease_id } : {}) },
            },
          },
          env,
        ),
        io.out,
      );
    }
    return 2;
  }
  if (!run) throw new Error("E_INTERNAL: runOnHost returned no result");
  const finishedRun = run;
  if (finishedRun.stale.length) {
    printStops(io, finishedRun.stale);
    withDirLockSync(out, () => {
      atomicWriteJson(runFile, { ...record, ended: { exit_code: 2, reasons: ["E_CACHE_STALE"], committed: spend.committed, ...(spend.held ? { held: spend.held } : {}), ...(spend.unknown ? { unknown: spend.unknown } : {}) } } satisfies RunFile);
    });
    return 2;
  }
  for (const f of finishedRun.calibrationFailures) io.err(codeLines(f.code, [f.message], f.fix));
  if (call.calibrate) {
    const exit = finishCalibration(finishedRun, finishedRun.calibrationFailures, { committed: committedBefore + spend.committed, unknown: unknownBefore + spend.unknown, lease_id: spend.lease_id, cap: call.spendCap! }, out, io, json);
    withDirLockSync(out, () => {
      atomicWriteJson(runFile, { ...record, ended: { exit_code: exit, reasons: finishedRun.calibrationFailures.map((f) => f.code), committed: spend.committed, ...(spend.held ? { held: spend.held } : {}), ...(spend.unknown ? { unknown: spend.unknown } : {}) } } satisfies RunFile);
    });
    return exit;
  }
  const judged = tasks.some((t) => t.judge);
  const base = call.arms.base ? call.arms.base.ref.repo + "@" + call.arms.base.ref.sha : null;
  const context: VerdictContext = {
    verdict_id: verdictId,
    harness_version: version(),
    trials: call.trials,
    effective: { noise_floor: call.noiseFloor, parallel: call.parallel, timeout_s: call.timeoutS, judge_model: judged ? call.judgeModel : null, isolation: call.isolation, policy_sha256: call.policy.sha256, base, skill, output_caps: outputCaps, resolver_mode: resolverMode, max_tool_output_bytes: call.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES, artifact_max_bytes: call.artifactMaxBytes ?? null },
    harness: { host: call.host, host_version: hostVersion ?? "unpinned", gstack_evals_version: version(), adapter_sha256: adapterSha256(call.host), image_digest: rig.imageDigest, base },
    arm_trees: Object.fromEntries(call.arms.arms.flatMap((a) => (a.kind === "overlay" && a.dir ? [[a.name, treeSha256(readSkillFiles(a.dir))]] : []))),
    lock: report.lock ? { tasks_sha256: report.lock.lock.tasks.sha256, ext_sha256: report.lock.lock.ext?.sha256 ?? null, commit: report.lock.commit, post_hoc: false } : null,
    levels: null,
    spend: { ledger: call.ledger.path, ledger_record: call.record.path, committed: committedBefore + spend.committed, reserved: 0, unknown: unknownBefore + spend.unknown, cap: call.spendCap!, line_item: call.item, lease_id: spend.lease_id, approval: null, caps_history: [call.spendCap!] },
    adjudication: { blinded: true, judge_model: judged ? call.judgeModel : null },
    resumed_from: prior ? prior.verdict_id : null,
    wall_s: (Date.now() - started) / 1000,
    rig: null,
  };
  const exit = finishRun(run, context, out, io, json, { ...DEFAULT_OPTIONS, margin_points: call.margin });
  const verdict = JSON.parse(readFileSync(join(out, "verdict.json"), "utf8")) as { reasons?: string[] };
  withDirLockSync(out, () => {
    atomicWriteJson(runFile, { ...record, ended: { exit_code: exit, reasons: verdict.reasons ?? [], committed: spend.committed, ...(spend.held ? { held: spend.held } : {}), ...(spend.unknown ? { unknown: spend.unknown } : {}) } } satisfies RunFile);
  });
  return exit;
}

/** An unexpected error: an E_INTERNAL record with secrets scrubbed, a correlation id and a trace file in <out>. */
export function internal(io: Io, call: Call, error: unknown, envNames: string[], env: Env, json: boolean, operation: string): number {
  const metered = error instanceof MeteredPreflightInternalError ? error : null;
  const rawOutDir = metered?.out ?? call.resume?.dir ?? call.out.path;
  const outOccupied = !metered && (call.resume ? !isResumableRunDirOwned(rawOutDir) : isOutDirOccupiedByAnotherRun(rawOutDir, call.runId));
  const outDir: string | null = outOccupied ? null : rawOutDir;
  const correlation = randomUUID();
  let trace: string | null = outDir ? join(outDir, "trace-" + correlation + ".txt") : null;
  if (outDir && trace) {
    try {
      mkdirSync(outDir, { recursive: true });
      const rawCause = metered?.cause ?? error;
      writeFileSync(trace, scrubSecrets(String((rawCause as Error)?.stack ?? rawCause), env) + "\n");
    } catch {
      trace = null;
    }
  }
  const baseCtx = errorContext(call, envNames, env);
  const context: ErrorContext = metered
    ? {
        ...baseCtx,
        resource_ids: {
          ...baseCtx.resource_ids,
          out: metered.out,
          run_id: metered.runId,
          ...metered.resourceIds,
        },
      }
    : baseCtx;
  const message = metered
    ? "skill-eval " + operation + " hit an unexpected error after live preflight probes ran (" + metered.message + ")\n" + metered.summaryLine
    : "skill-eval " + operation + " hit an unexpected error; nothing was spent before preflight passed";
  const record = errorRecord(
    {
      code: "E_INTERNAL",
      operation,
      message,
      ...(metered ? { side_effects: metered.sideEffects } : {}),
      cause: metered?.cause ?? error,
      context,
      correlation_id: correlation,
      trace,
    },
    env,
  );
  io.err(errorLines(record).join("\n"));
  if (json) writeErrorRecord(outDir, record, io.out);
  return 2;
}

export const main = (argv: string[]): Promise<number> => skillEvalCommand(argv);
