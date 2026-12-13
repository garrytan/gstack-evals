// Read-only cross-loop lookup index and offline archived regrade for gstack-evals compare.
// Every command here spends $0, opens no ledger/record, reads only verified hash-chained attempt logs and
// content-addressed archives, and runs the loop's frozen command grader under env -i against sanitized restored copies.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadSuite, readsSealedRoot, realPath } from "../../lanes/review-noloss/suite.ts";
import { REPO_ROOT } from "../cli.ts";
import type { ReasonCode } from "../errors/codes.ts";
import { canonical } from "../trial/cache.ts";
import { JournalCorruptError, readReviewJournalEntries, sessionDir } from "../trial/review/run.ts";
import {
  ArchiveRestoreError,
  archiveRestoreMany,
  assertEmptyRestoreDest,
  assertPathInsideDir,
  localArchiveSource,
  sealedRestoreOutProblem,
  type ArchiveRestoreResult,
  type ArchiveSource,
  type RestoredFileEntry,
} from "./archive.ts";
import {
  execLogged,
  graderKey,
  graderPinProblem,
  graderScript,
  opaqueTaskToken,
  reviewJournalToSessions,
  suitePath,
  type ArmSession,
  type Exec,
} from "./arms.ts";
import { LogError, readLog, type LogRow } from "./log.ts";
import { checkLoop, type ArmRole, type Frozen, type LoopConfig } from "./loop.ts";
import { loopPaths } from "./ops.ts";
import type { Outcome } from "./stats.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const RESULT_OUTCOMES = ["keep", "revert", "inconclusive", "not_exposed", "noise_floor"] as const;
export type ResultOutcome = Outcome | "noise_floor";
export type TryStatus = ResultOutcome | "incomplete";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const asciiCmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const emptyStatusCounts = (): Record<TryStatus, number> => ({
  keep: 0,
  revert: 0,
  inconclusive: 0,
  not_exposed: 0,
  noise_floor: 0,
  incomplete: 0,
});

export class ReplayError extends Error {
  constructor(
    readonly code: ReasonCode,
    readonly reason: string,
  ) {
    super(code + " " + reason);
    this.name = "ReplayError";
  }
}

export type HillclimbActionStatus = "keep" | "revert" | "error" | "pending";

export interface StudyTryRow {
  loop_id: string;
  loop_rel: string;
  skill_name: string;
  try: number;
  seq: number;
  at: string;
  aa: boolean;
  skill_sha: string;
  best_sha: string | null;
  best_after: string | null;
  row_kind: "result" | "incomplete" | "plan";
  outcome: ResultOutcome | null;
  status: TryStatus;
  hillclimb_action: HillclimbActionStatus | null;
  stage: string | null;
  code: string | null;
  grid_ran: boolean;
  paid_micros: number;
  archive_manifest: string | null;
  grader_key: string | null;
  cached: string[];
  cached_origins: Record<string, number> | null;
  row_sha256: string;
  log_head_sha256: string;
}

export interface StudyLoopSummary {
  loop_id: string;
  loop_rel: string;
  skill_name: string;
  skill_repo: string;
  skill_path: string;
  base_sha: string;
  closed: boolean;
  rows: number;
  tries: number;
  paid_micros: number;
  by_status: Record<TryStatus, number>;
  log_head_sha256: string;
}

export interface SkillShaTotal {
  skill_sha: string;
  tries: number;
  paid_micros: number;
  by_status: Record<TryStatus, number>;
  loops: string[];
}

export interface StudyIndex {
  schema: 1;
  loops: StudyLoopSummary[];
  tries: StudyTryRow[];
  totals: {
    loops: number;
    tries: number;
    paid_micros: number;
    by_status: Record<TryStatus, number>;
    by_skill_sha: Record<string, SkillShaTotal>;
  };
}

interface VerifiedLoop {
  dir: string;
  config: LoopConfig;
  frozen: Frozen;
  rows: LogRow[];
  logHeadSha256: string;
}

function loadVerifiedLoop(dir: string): VerifiedLoop {
  const paths = loopPaths(dir);
  if (!existsSync(paths.log)) {
    throw new ReplayError("E_USAGE", "no loop at " + dir + "; open one with gstack-evals compare open <loop.json>");
  }
  const rows = readLog(paths.log, paths.archive);
  const open = rows[0];
  if (open?.kind !== "open") {
    throw new ReplayError("E_LOG_CHAIN", paths.log + " does not start with its open row");
  }
  let config: LoopConfig;
  try {
    config = JSON.parse(readFileSync(paths.config, "utf8")) as LoopConfig;
  } catch (e) {
    throw new ReplayError("E_LOOP_CONFIG", paths.config + " is not readable JSON: " + (e as Error).message);
  }
  const frozen = open.frozen as Frozen;
  if (!frozen || checkLoop(config).frozen?.config_sha256 !== frozen.config_sha256) {
    throw new ReplayError("E_LOOP_CONFIG", paths.config + " changed after the loop opened; a loop's config is frozen at open");
  }
  return { dir, config, frozen, rows, logHeadSha256: rows.at(-1)!.row_sha256 };
}

function discoverLoopDirs(rootDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    const logPath = join(dir, "attempts.jsonl");
    if (existsSync(logPath)) {
      const st = lstatSync(logPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        found.push(dir);
        return;
      }
    }
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => asciiCmp(a.name, b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      walk(join(dir, entry.name));
    }
  };
  walk(rootDir);
  return found;
}

function parseCachedList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string").sort(asciiCmp);
}

function parseCachedOrigins(raw: unknown): Record<string, number> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, number> = {};
  for (const k of Object.keys(raw).sort(asciiCmp)) {
    const v = raw[k];
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) out[k] = v;
  }
  return out;
}

function validPaidMicros(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

/**
 * Read-only cross-loop lookup index over all loops under loopsRoot.
 * Verifies every loop's hash-chained attempt log and frozen config, handles empty roots and open-only loops cleanly,
 * and derives try status strictly from attempts.jsonl row kind/outcome.
 */
const hasHillclimbConfig = (config: LoopConfig): boolean =>
  Object.hasOwn(config, "hillclimb") && (config as unknown as Record<string, unknown>).hillclimb !== undefined;

export function buildStudyIndex(loopsRoot: string): StudyIndex {
  const absRoot = resolve(loopsRoot);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new ReplayError("E_USAGE", "loops root " + absRoot + " does not exist or is not a directory");
  }
  return buildStudyIndexFromDiscovered(absRoot, discoverLoopDirs(absRoot));
}

function buildStudyIndexFromDiscovered(absRoot: string, discoveredDirs: readonly string[]): StudyIndex {
  const loopDirs = discoveredDirs
    .map((dir) => ({ dir, rel: relative(absRoot, dir).split(sep).join("/") || "." }))
    .sort((a, b) => asciiCmp(a.rel, b.rel));

  const loops: StudyLoopSummary[] = [];
  const tries: StudyTryRow[] = [];
  const totalByStatus = emptyStatusCounts();
  let totalPaid = 0;
  const skillAcc = new Map<string, { tries: number; paid_micros: number; by_status: Record<TryStatus, number>; loops: Set<string> }>();

  const recordTryRow = (row: StudyTryRow, loopStatus: Record<TryStatus, number>) => {
    tries.push(row);
    loopStatus[row.status]++;
    totalByStatus[row.status]++;
    totalPaid += row.paid_micros;
    let bucket = skillAcc.get(row.skill_sha);
    if (!bucket) {
      bucket = { tries: 0, paid_micros: 0, by_status: emptyStatusCounts(), loops: new Set<string>() };
      skillAcc.set(row.skill_sha, bucket);
    }
    bucket.tries++;
    bucket.paid_micros += row.paid_micros;
    bucket.by_status[row.status]++;
    bucket.loops.add(row.loop_id);
  };

  for (const { dir, rel } of loopDirs) {
    const loop = loadVerifiedLoop(dir);
    const hillclimbLoop = hasHillclimbConfig(loop.config);
    const loopStatus = emptyStatusCounts();
    let loopPaid = 0;
    const loopTryRows: StudyTryRow[] = [];
    const pendingPlans = new Map<number, LogRow>();

    const emitUnclosedPlan = (planRow: LogRow) => {
      const tryN = planRow.try as number;
      const skillSha = typeof planRow.skill_sha === "string" ? planRow.skill_sha : "";
      loopTryRows.push({
        loop_id: loop.config.loop_id,
        loop_rel: rel,
        skill_name: loop.config.skill.name,
        try: tryN,
        seq: planRow.seq,
        at: planRow.at,
        aa: planRow.aa === true,
        skill_sha: skillSha,
        best_sha: typeof planRow.best_sha === "string" ? planRow.best_sha : null,
        best_after: null,
        row_kind: "plan",
        outcome: null,
        status: "incomplete",
        hillclimb_action: null,
        stage: null,
        code: null,
        grid_ran: false,
        paid_micros: 0,
        archive_manifest: null,
        grader_key: null,
        cached: parseCachedList(planRow.cached),
        cached_origins: parseCachedOrigins(planRow.cached_origins),
        row_sha256: planRow.row_sha256,
        log_head_sha256: loop.logHeadSha256,
      });
    };

    for (const r of loop.rows) {
      if (r.kind === "plan" && typeof r.try === "number") {
        const prior = pendingPlans.get(r.try);
        if (prior) emitUnclosedPlan(prior);
        pendingPlans.set(r.try, r);
        continue;
      }
      if (r.kind === "result") {
        const tryN = typeof r.try === "number" ? r.try : -1;
        const planRow = pendingPlans.get(tryN);
        pendingPlans.delete(tryN);
        const outcome = r.outcome;
        if (typeof outcome !== "string" || !(RESULT_OUTCOMES as readonly string[]).includes(outcome)) {
          throw new ReplayError("E_LOG_CHAIN", "loop " + loop.config.loop_id + " result row " + r.seq + " has invalid outcome " + JSON.stringify(outcome));
        }
        const paid = validPaidMicros(r.paid_micros);
        const pendingHillclimb = outcome === "keep" && (r.hillclimb_pending === true || (hillclimbLoop && r.aa !== true));
        loopTryRows.push({
          loop_id: loop.config.loop_id,
          loop_rel: rel,
          skill_name: loop.config.skill.name,
          try: tryN,
          seq: r.seq,
          at: r.at,
          aa: r.aa === true,
          skill_sha: typeof r.skill_sha === "string" ? r.skill_sha : "",
          best_sha: typeof r.best_sha === "string" ? r.best_sha : typeof planRow?.best_sha === "string" ? planRow.best_sha : null,
          best_after: typeof r.best_after === "string" ? r.best_after : null,
          row_kind: "result",
          outcome: outcome as ResultOutcome,
          status: pendingHillclimb ? "incomplete" : (outcome as ResultOutcome),
          hillclimb_action: pendingHillclimb ? "pending" : null,
          stage: pendingHillclimb ? "hillclimb_pending" : null,
          code: null,
          grid_ran: r.grid_ran === true,
          paid_micros: paid,
          archive_manifest: typeof r.archive_manifest === "string" ? r.archive_manifest : null,
          grader_key: typeof r.grader_key === "string" ? r.grader_key : null,
          cached: parseCachedList(planRow?.cached),
          cached_origins: parseCachedOrigins(planRow?.cached_origins),
          row_sha256: r.row_sha256,
          log_head_sha256: loop.logHeadSha256,
        });
        loopPaid += paid;
        continue;
      }
      if (r.kind === "correction") {
        const action = r.hillclimb_action;
        if (action !== "keep" && action !== "revert" && action !== "error") continue;
        let target: StudyTryRow | undefined;
        if (typeof r.supersedes_seq === "number") {
          target = loopTryRows.find((row) => row.row_kind === "result" && row.seq === r.supersedes_seq);
        }
        if (!target && typeof r.try === "number") {
          target = [...loopTryRows].reverse().find((row) => row.row_kind === "result" && row.try === r.try);
        }
        if (!target) continue;
        target.hillclimb_action = action;
        if (typeof r.best_after === "string") target.best_after = r.best_after;
        if (action === "keep") {
          target.status = "keep";
          target.stage = null;
        } else if (action === "revert") {
          target.status = "revert";
          target.stage = null;
        } else {
          target.status = "incomplete";
          target.stage = "hillclimb";
        }
        continue;
      }
      if (r.kind === "incomplete") {
        const tryN = typeof r.try === "number" ? r.try : -1;
        const planRow = pendingPlans.get(tryN);
        pendingPlans.delete(tryN);
        const paid = validPaidMicros(r.paid_micros);
        loopTryRows.push({
          loop_id: loop.config.loop_id,
          loop_rel: rel,
          skill_name: loop.config.skill.name,
          try: tryN,
          seq: r.seq,
          at: r.at,
          aa: r.aa === true,
          skill_sha: typeof r.skill_sha === "string" ? r.skill_sha : "",
          best_sha: typeof planRow?.best_sha === "string" ? planRow.best_sha : null,
          best_after: null,
          row_kind: "incomplete",
          outcome: null,
          status: "incomplete",
          hillclimb_action: null,
          stage: typeof r.stage === "string" ? r.stage : null,
          code: typeof r.code === "string" ? r.code : null,
          grid_ran: r.grid_ran === true,
          paid_micros: paid,
          archive_manifest: null,
          grader_key: null,
          cached: parseCachedList(planRow?.cached),
          cached_origins: parseCachedOrigins(planRow?.cached_origins),
          row_sha256: r.row_sha256,
          log_head_sha256: loop.logHeadSha256,
        });
        loopPaid += paid;
      }
    }

    const dangling = [...pendingPlans.values()].sort((a, b) => a.seq - b.seq);
    for (const planRow of dangling) emitUnclosedPlan(planRow);

    for (const row of loopTryRows) recordTryRow(row, loopStatus);
    const loopTryCount = loopTryRows.length;

    loops.push({
      loop_id: loop.config.loop_id,
      loop_rel: rel,
      skill_name: loop.config.skill.name,
      skill_repo: loop.config.skill.repo,
      skill_path: loop.config.skill.path,
      base_sha: loop.config.skill.base_sha,
      closed: loop.rows.some((r) => r.kind === "close"),
      rows: loop.rows.length,
      tries: loopTryCount,
      paid_micros: loopPaid,
      by_status: loopStatus,
      log_head_sha256: loop.logHeadSha256,
    });
  }

  const bySkillSha: Record<string, SkillShaTotal> = {};
  for (const skillSha of [...skillAcc.keys()].sort(asciiCmp)) {
    const b = skillAcc.get(skillSha)!;
    bySkillSha[skillSha] = {
      skill_sha: skillSha,
      tries: b.tries,
      paid_micros: b.paid_micros,
      by_status: b.by_status,
      loops: [...b.loops].sort(asciiCmp),
    };
  }

  return {
    schema: 1,
    loops,
    tries,
    totals: {
      loops: loops.length,
      tries: tries.length,
      paid_micros: totalPaid,
      by_status: totalByStatus,
      by_skill_sha: bySkillSha,
    },
  };
}

function isInsideOrSameDir(candidate: string, dir: string): boolean {
  const rel = relative(dir, candidate);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function protectedIndexDirs(absRoot: string, discoveredDirs: readonly string[]): string[] {
  const realRoot = realPath(absRoot);
  if (realRoot === null) {
    throw new ReplayError("E_USAGE", "loops root " + absRoot + " could not be canonicalized safely");
  }
  const dirs = new Set<string>([absRoot, realRoot]);
  for (const loopDir of discoveredDirs) {
    const absLoop = resolve(loopDir);
    const realLoop = realPath(absLoop);
    if (realLoop === null) {
      throw new ReplayError("E_USAGE", "loop directory " + absLoop + " could not be canonicalized safely");
    }
    dirs.add(absLoop);
    dirs.add(realLoop);
  }
  return [...dirs];
}

function assertSafeIndexOut(absRoot: string, discoveredDirs: readonly string[], outFile: string): string {
  const target = resolve(outFile);
  const protectedDirs = protectedIndexDirs(absRoot, discoveredDirs);
  const parentReal = realPath(dirname(target));
  const targetReal = realPath(target);
  const tmpReal = realPath(target + ".tmp-" + process.pid);
  if (parentReal === null || targetReal === null || tmpReal === null) {
    throw new ReplayError(
      "E_USAGE",
      "--out " + target + " could not be canonicalized safely (possible symlink loop); pass a file path outside " + absRoot,
    );
  }
  const entryReal = dirname(target) === target ? target : join(parentReal, basename(target));
  const candidates = [target, entryReal, targetReal, tmpReal];
  for (const dir of protectedDirs) {
    if (candidates.some((c) => isInsideOrSameDir(c, dir))) {
      throw new ReplayError(
        "E_USAGE",
        "--out " + target + " resolves inside loops root or a loop directory (" + dir + "); pass a file path outside study inputs",
      );
    }
  }
  return target;
}

/** CLI handler for gstack-evals compare index <loops-root> [--out <file>]. */
export function indexLoopsCli(
  loopsRoot: string,
  opts: { outFile?: string },
  io: { out: (s: string) => void; err: (s: string) => void },
): number {
  try {
    const absRoot = resolve(loopsRoot);
    if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
      throw new ReplayError("E_USAGE", "loops root " + absRoot + " does not exist or is not a directory");
    }
    const discoveredDirs = discoverLoopDirs(absRoot);
    const safeTarget = opts.outFile !== undefined ? assertSafeIndexOut(absRoot, discoveredDirs, opts.outFile) : undefined;
    if (safeTarget !== undefined && existsSync(safeTarget) && statSync(safeTarget).isDirectory()) {
      io.err("E_USAGE --out " + safeTarget + " is a directory; pass a file path");
      return 2;
    }
    const index = buildStudyIndexFromDiscovered(absRoot, discoveredDirs);
    const json = JSON.stringify(index, null, 2);
    if (safeTarget !== undefined) {
      mkdirSync(dirname(safeTarget), { recursive: true });
      const tmp = safeTarget + ".tmp-" + process.pid;
      writeFileSync(tmp, json + "\n");
      renameSync(tmp, safeTarget);
      io.out("wrote " + safeTarget + " (" + index.loops.length + " loop(s), " + index.tries.length + " try row(s))");
      return 0;
    }
    io.out(json);
    return 0;
  } catch (e) {
    if (e instanceof ReplayError || e instanceof ArchiveRestoreError) {
      io.err(e.code + " " + e.reason);
      return 2;
    }
    if (e instanceof LogError) {
      io.err(e.code + " " + e.message);
      return 2;
    }
    throw e;
  }
}

function detectSealedLoop(
  config: LoopConfig,
  root: string,
  resultRow?: LogRow | null,
): { sealed: boolean; sealedCatalogs: boolean; unverifiedReason?: string; suiteId?: string } {
  let sealed = resultRow?.sealed === true;
  let sealedCatalogs = false;
  let unverifiedReason: string | undefined;
  let suiteId: string | undefined;
  const sealedRoot = config.runner.kind === "review-units" ? (config.runner.sealed_root ?? null) : null;

  const inspectSuiteFile = (filePath: string, fallbackId?: string) => {
    if (fallbackId) suiteId ??= fallbackId;
    if (!existsSync(filePath)) {
      sealed = true;
      unverifiedReason ??= "suite file " + filePath + " is missing";
      return;
    }
    let raw: { id?: unknown; sealed?: unknown; stub?: unknown };
    try {
      raw = JSON.parse(readFileSync(filePath, "utf8")) as { id?: unknown; sealed?: unknown; stub?: unknown };
    } catch (err) {
      sealed = true;
      unverifiedReason ??= "suite file " + filePath + " is unreadable JSON (" + ((err as Error).message || "parse error") + ")";
      return;
    }
    if (typeof raw?.id === "string") suiteId = raw.id;
    if (raw?.sealed === true || raw?.stub === true) {
      sealed = true;
      return;
    }
    try {
      const loaded = loadSuite(filePath, { sealedRoot });
      suiteId = loaded.suite.id;
      if (loaded.suite.sealed) sealed = true;
      if (readsSealedRoot(loaded.suite)) sealedCatalogs = true;
    } catch (err) {
      sealed = true;
      unverifiedReason ??= "suite file " + filePath + " could not be loaded (" + ((err as Error).message || "loadSuite error") + ")";
    }
  };

  if (config.runner.kind === "review-units") {
    suiteId = config.runner.suite;
    if (config.runner.sealed_root) sealed = true;
    inspectSuiteFile(suitePath(config.runner.suite, root), config.runner.suite);
  }
  if (config.grader.kind === "command") {
    for (let i = 0; i < config.grader.argv.length; i++) {
      const arg = config.grader.argv[i]!;
      if (arg === "--sealed-root" || arg.startsWith("--sealed-root=")) {
        sealed = true;
      } else if (arg === "--suite" && i + 1 < config.grader.argv.length) {
        const graderSuite = config.grader.argv[i + 1];
        if (graderSuite) inspectSuiteFile(resolve(root, graderSuite), graderSuite);
      } else if (arg.startsWith("--suite=")) {
        const graderSuite = arg.slice("--suite=".length);
        if (graderSuite) inspectSuiteFile(resolve(root, graderSuite), graderSuite);
      }
    }
  }
  return { sealed, sealedCatalogs, ...(unverifiedReason ? { unverifiedReason } : {}), suiteId };
}

function isGradeArtifact(origPath: string, filename: string): boolean {
  const norm = origPath.replace(/\\/g, "/");
  return norm.endsWith("/grade/" + filename) || norm === "grade/" + filename;
}

function isSmokePath(origPath: string): boolean {
  const parts = origPath.replace(/\\/g, "/").split("/");
  return parts.some((p) => p.startsWith("smoke-"));
}

function isGridPath(origPath: string): boolean {
  const parts = origPath.replace(/\\/g, "/").split("/");
  return parts.some((p) => p.startsWith("grid-"));
}

function parseArchivedSessions(path: string): ArmSession[] {
  let text: string;
  try {
    text = UTF8_FATAL.decode(readFileSync(path));
  } catch (e) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "archived sessions.jsonl " + path + " is not valid UTF-8: " + (e as Error).message);
  }
  const sessions: ArmSession[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new ReplayError("E_ARCHIVE_TAMPER", "archived sessions.jsonl line " + (i + 1) + " is not valid JSON");
    }
    if (
      !isPlainObject(raw) ||
      typeof raw.model !== "string" ||
      typeof raw.arm !== "string" ||
      typeof raw.task !== "string" ||
      typeof raw.trial !== "number" ||
      !Number.isSafeInteger(raw.trial) ||
      (raw.failure !== null && typeof raw.failure !== "string") ||
      !Array.isArray(raw.files) ||
      raw.files.some((f) => typeof f !== "string") ||
      (raw.transcript !== undefined && raw.transcript !== null && typeof raw.transcript !== "string")
    ) {
      throw new ReplayError("E_ARCHIVE_TAMPER", "archived sessions.jsonl line " + (i + 1) + " is not a valid session object");
    }
    sessions.push(raw as unknown as ArmSession);
  }
  return sessions;
}

function readRestoredUnitsMap(unitsPath: string): Map<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(UTF8_FATAL.decode(readFileSync(unitsPath)));
  } catch (e) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "restored units.json " + unitsPath + " is not valid UTF-8 JSON: " + (e as Error).message);
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.units)) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "restored units.json " + unitsPath + " has no units array");
  }
  const map = new Map<string, string>();
  for (const item of raw.units) {
    if (isPlainObject(item) && typeof item.id === "string" && typeof item.task === "string") {
      map.set(item.id, item.task);
    }
  }
  return map;
}

const PROMOTED_CACHE_JOURNAL_RE = /(?:^|\/)cache\/[0-9a-f]{64}-journals\/\d+\/cells\.ndjson$/;

function isPromotedCacheJournalPath(origPath: string): boolean {
  return PROMOTED_CACHE_JOURNAL_RE.test(origPath.replace(/\\/g, "/"));
}

function leaseStepOrder(row: LogRow | null | undefined): Map<string, number> {
  const order = new Map<string, number>();
  if (!row || !Array.isArray(row.leases)) return order;
  let idx = 0;
  for (const item of row.leases) {
    if (isPlainObject(item) && typeof item.label === "string" && !order.has(item.label)) {
      order.set(item.label, idx++);
    }
  }
  return order;
}

function naturalPathCmp(a: string, b: string): number {
  const ta = a.split(/(\d+)/);
  const tb = b.split(/(\d+)/);
  const n = Math.min(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const sa = ta[i]!;
    const sb = tb[i]!;
    if (sa === sb) continue;
    if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
      const diff = Number(sa) - Number(sb);
      if (diff !== 0) return diff;
    }
    return asciiCmp(sa, sb);
  }
  return ta.length - tb.length;
}

function stepOrderOf(origPath: string, stepOrder: ReadonlyMap<string, number>): number | undefined {
  const parts = origPath.replace(/\\/g, "/").split("/");
  for (let i = parts.length - 2; i >= 0; i--) {
    const idx = stepOrder.get(parts[i]!);
    if (idx !== undefined) return idx;
  }
  return undefined;
}

function rebuildReviewSessions(
  restored: ArchiveRestoreResult,
  filter: (arm: ArmRole, model: string) => boolean,
  stepOrder?: ReadonlyMap<string, number>,
): ArmSession[] {
  const allCells = restored.entries.filter(
    (e) =>
      basename(e.originalPath.replace(/\\/g, "/")) === "cells.ndjson" &&
      !isSmokePath(e.originalPath) &&
      !isPromotedCacheJournalPath(e.originalPath),
  );
  const gridCells = allCells.filter((e) => isGridPath(e.originalPath));
  const chosen: RestoredFileEntry[] = (gridCells.length > 0 ? gridCells : allCells).sort((a, b) => {
    if (stepOrder && stepOrder.size > 0) {
      const oa = stepOrderOf(a.originalPath, stepOrder);
      const ob = stepOrderOf(b.originalPath, stepOrder);
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      if (oa !== undefined && ob === undefined) return -1;
      if (oa === undefined && ob !== undefined) return 1;
    }
    return naturalPathCmp(a.originalPath, b.originalPath);
  });
  const out: ArmSession[] = [];
  for (const cellEntry of chosen) {
    const restoredDir = dirname(cellEntry.restoredPath);
    const journal = readReviewJournalEntries(restoredDir, () => {}, { requireReusable: false }).entries;
    const origOutDir = dirname(cellEntry.originalPath);
    const restoredUnits = restored.byOriginalPath.get(join(origOutDir, "units.json")) ?? null;
    const taskDirs = restoredUnits ? readRestoredUnitsMap(restoredUnits) : new Map<string, string>();
    const built = reviewJournalToSessions(journal, {
      cellsFile: cellEntry.restoredPath,
      unitsFile: restoredUnits,
      taskDirs,
      transcriptFor: (e, task) => {
        if (task === undefined) return null;
        const origTranscript = join(sessionDir(origOutDir, e.cell.model, e.cell.arm, task, e.cell.pass), "host", "transcript.ndjson");
        return restored.byOriginalPath.get(origTranscript) ?? null;
      },
    });
    for (const s of built) {
      if (filter(s.arm, s.model)) out.push(s);
    }
  }
  return out;
}

function offlineGraderExecArgv(argv: readonly string[]): string[] {
  if (argv.length > 0 && basename(argv[0]!) === "bun" && argv[1] !== "--no-env-file") {
    return [argv[0]!, "--no-env-file", ...argv.slice(1)];
  }
  return [...argv];
}

function graderLockProblem(absLoop: string, config: LoopConfig, rows: readonly LogRow[], resultRow: LogRow): string | null {
  const rawConfig = config as unknown as Record<string, unknown>;
  const hc = rawConfig.hillclimb;
  if (isPlainObject(hc) && Object.hasOwn(hc, "grader_lock") && hc.grader_lock !== undefined && hc.grader_lock !== null) {
    return (
      "loop " +
      config.loop_id +
      " configures hillclimb.grader_lock; offline compare regrade does not verify or execute immutable grader_lock snapshots and refuses to fall back to mutable working-tree code"
    );
  }
  for (const r of rows) {
    if (
      (Object.hasOwn(r, "grader_lock") && r.grader_lock !== undefined && r.grader_lock !== null) ||
      (Object.hasOwn(r, "grader_lock_sha256") && r.grader_lock_sha256 !== undefined && r.grader_lock_sha256 !== null) ||
      (Object.hasOwn(r, "graderLockSha256") && r.graderLockSha256 !== undefined && r.graderLockSha256 !== null)
    ) {
      return (
        "loop " +
        config.loop_id +
        " records a grader lock on attempt log row " +
        r.seq +
        "; offline compare regrade does not verify or execute immutable grader_lock snapshots and refuses to fall back to mutable working-tree code"
      );
    }
  }
  const budgetPath = join(absLoop, "hillclimb-budget.json");
  let budgetStat: ReturnType<typeof lstatSync> | null = null;
  try {
    budgetStat = lstatSync(budgetPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      return (
        "loop " +
        config.loop_id +
        " could not inspect hillclimb-budget.json; offline compare regrade cannot verify whether a grader_lock was pinned"
      );
    }
  }
  if (budgetStat !== null) {
    if (budgetStat.isSymbolicLink() || !budgetStat.isFile()) {
      return (
        "loop " +
        config.loop_id +
        " has a non-regular hillclimb-budget.json; offline compare regrade cannot verify whether a grader_lock was pinned"
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(budgetPath, "utf8"));
    } catch {
      return (
        "loop " +
        config.loop_id +
        " has an unreadable hillclimb-budget.json; offline compare regrade cannot verify whether a grader_lock was pinned"
      );
    }
    if (!isPlainObject(parsed)) {
      return (
        "loop " +
        config.loop_id +
        " has a malformed hillclimb-budget.json; offline compare regrade cannot verify whether a grader_lock was pinned"
      );
    }
    if (
      (Object.hasOwn(parsed, "graderLockSha256") && parsed.graderLockSha256 !== undefined && parsed.graderLockSha256 !== null) ||
      (Object.hasOwn(parsed, "grader_lock") && parsed.grader_lock !== undefined && parsed.grader_lock !== null) ||
      (Object.hasOwn(parsed, "grader_lock_sha256") && parsed.grader_lock_sha256 !== undefined && parsed.grader_lock_sha256 !== null)
    ) {
      return (
        "loop " +
        config.loop_id +
        " pins a grader lock in hillclimb-budget.json; offline compare regrade does not verify or execute immutable grader_lock snapshots and refuses to fall back to mutable working-tree code"
      );
    }
  } else if (hasHillclimbConfig(config) && resultRow.grader_locked !== false) {
    return (
      "loop " +
      config.loop_id +
      " carries a hillclimb policy without hillclimb-budget.json or an explicit unlocked marker on its result row; offline compare regrade cannot verify whether a runtime grader_lock was used and refuses to fall back to mutable working-tree code"
    );
  }
  return null;
}

function buildMinimalGraderEnv(env?: Record<string, string | undefined>): Record<string, string> {
  const parts: string[] = [];
  const execDir = dirname(process.execPath);
  if (execDir) parts.push(execDir);
  const rawPath = env?.PATH || process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  for (const p of rawPath.split(":")) {
    if (p && !parts.includes(p)) parts.push(p);
  }
  return { PATH: parts.join(":") };
}

function writeExclusiveText(targetPath: string, text: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(targetPath, flags, 0o600);
  try {
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}

const cellKey = (s: { model: string; arm: string; task: string; trial: number }) => canonical([s.model, s.arm, s.task, s.trial]);
const scoreable = (s: ArmSession) => s.failure === null || s.failure === "arm_failure";
const opaqueCellLabel = (s: { model: string; arm: string; task: string; trial: number }) =>
  [s.model, s.arm, opaqueTaskToken(s.task), s.trial].join(" ");

export interface RegradeOptions {
  tryN: number;
  outDir: string;
  anchor?: string;
  root?: string;
  archiveSource?: ArchiveSource;
  exec?: Exec;
  env?: Record<string, string | undefined>;
}

export interface RegradeResult {
  loop_id: string;
  try: number;
  anchor: string | "none";
  anchor_status: "anchored" | "unanchored";
  log_head_sha256: string;
  archive_manifest: string;
  origin_manifests: Record<number, string>;
  grader_id: string;
  grader_key: string;
  sessions_source: "archived" | "rebuilt";
  expected_grid_cells: number;
  scored_rows: number;
  archived_scores_sha256: string;
  regraded_scores_sha256: string;
  byte_identical: true;
  out_dir: string;
  restored_root: string;
  scores_path: string;
}

/**
 * Replays and byte-verifies one archived try offline under env -i against sanitized restored copies inside outDir.
 * Makes zero network/model calls, reads zero live mutable files or arm caches, and refuses any integrity or pin gap.
 */
export async function replayTryOffline(loopDir: string, opts: RegradeOptions): Promise<RegradeResult> {
  if (!Number.isSafeInteger(opts.tryN) || opts.tryN < 0) {
    throw new ReplayError("E_USAGE", "--try takes a whole number from 0");
  }
  if (opts.anchor !== undefined && !HEX64.test(opts.anchor)) {
    throw new ReplayError("E_USAGE", "--anchor takes a 64-character lowercase sha256 log-head digest");
  }
  const root = resolve(opts.root ?? REPO_ROOT);
  const absLoop = resolve(loopDir);
  const absOut = resolve(opts.outDir);

  const loop = loadVerifiedLoop(absLoop);
  const { config, rows, logHeadSha256 } = loop;

  const resultRows = rows.filter((r) => r.kind === "result" && r.try === opts.tryN);
  const sealedInfo = detectSealedLoop(config, root, resultRows.length === 1 ? resultRows[0] : null);
  const sealedProblem = sealedRestoreOutProblem(absOut, { ...sealedInfo, repoRoot: root });
  if (sealedProblem) throw new ReplayError("E_USAGE", sealedProblem);

  assertEmptyRestoreDest(absOut);

  if (opts.anchor !== undefined && opts.anchor !== logHeadSha256) {
    throw new ReplayError("E_ANCHOR_MISMATCH", "attempt log head " + logHeadSha256 + " does not match --anchor " + opts.anchor);
  }
  if (resultRows.length === 0) {
    const incomplete = rows.find((r) => r.kind === "incomplete" && r.try === opts.tryN);
    if (incomplete) {
      throw new ReplayError("E_TRY_INCOMPLETE", "try " + opts.tryN + " is incomplete (" + String(incomplete.code ?? "incomplete") + " at " + String(incomplete.stage ?? "unknown") + ") and has no archived result manifest to regrade");
    }
    throw new ReplayError("E_USAGE", "loop " + config.loop_id + " has no try " + opts.tryN);
  }
  if (resultRows.length > 1) {
    throw new ReplayError("E_LOG_CHAIN", "loop " + config.loop_id + " has multiple result rows for try " + opts.tryN);
  }
  const resultRow = resultRows[0]!;
  const primaryManifest = resultRow.archive_manifest;
  if (typeof primaryManifest !== "string" || !HEX64.test(primaryManifest)) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "try " + opts.tryN + " result row has no valid archive_manifest digest");
  }
  const planRow = [...rows].reverse().find((r) => r.kind === "plan" && r.try === opts.tryN && r.seq < resultRow.seq) ?? null;

  const lockProblem = graderLockProblem(absLoop, config, rows, resultRow);
  if (lockProblem) throw new ReplayError("E_REGRADE_GRADER_LOCK", lockProblem);

  if (config.grader.kind !== "command") {
    throw new ReplayError("E_TRY_PIN", "loop " + config.loop_id + " uses native grader " + config.grader.id + ", which has no frozen command grader to replay offline");
  }
  const script = graderScript(config.grader.argv);
  if (script !== null) {
    const resolvedScript = resolve(root, script);
    const v1Script = resolve(root, "scripts/workbench/review-units-grader.ts");
    const realResolved = existsSync(resolvedScript) ? realpathSync(resolvedScript) : resolvedScript;
    const realV1 = existsSync(v1Script) ? realpathSync(v1Script) : v1Script;
    const v1Hash = existsSync(v1Script) && statSync(v1Script).isFile() ? sha(readFileSync(v1Script)) : null;
    if (
      basename(script) === "review-units-grader.ts" ||
      resolvedScript === v1Script ||
      realResolved === realV1 ||
      (v1Hash !== null && config.grader.sha256 === v1Hash)
    ) {
      throw new ReplayError("E_TRY_PIN", "grader " + config.grader.id + " points to legacy v1 review-units-grader.ts; offline regrade refuses v1 graders and requires review-units-grader-v2.ts or a pinned v2+ grader");
    }
  }
  const pinProblem = graderPinProblem(config.grader, root);
  if (pinProblem) throw new ReplayError("E_TRY_PIN", pinProblem);

  const expectedGraderKey = graderKey(config.grader, config.runner.evals_sha);
  if (typeof resultRow.grader_key !== "string" || resultRow.grader_key !== expectedGraderKey) {
    throw new ReplayError("E_TRY_PIN", "try " + opts.tryN + " recorded grader_key " + String(resultRow.grader_key ?? "none") + ", which does not match frozen loop.json grader_key " + expectedGraderKey);
  }

  const cachedKeys = new Set<string>(parseCachedList(planRow?.cached));
  if (Array.isArray(resultRow.models)) {
    for (const m of resultRow.models as Array<{ model?: unknown; best_reused?: unknown; none_reused?: unknown }>) {
      if (typeof m?.model !== "string") continue;
      if (m.best_reused === true) cachedKeys.add("best|" + m.model);
      if (m.none_reused === true) cachedKeys.add("none|" + m.model);
    }
  }

  const cachedOriginByKey = new Map<string, number>();
  const originManifests = new Map<number, string>();
  const originResultRows = new Map<number, LogRow>();
  const promotedOriginKeys = new Set<string>();
  const wasPromotedKeep = (originTry: number, originRes: LogRow): boolean => {
    if (originRes.outcome !== "keep") return false;
    let accepted = false;
    for (const r of rows) {
      if (r.kind !== "correction") continue;
      if (typeof r.supersedes_seq === "number" ? r.supersedes_seq !== originRes.seq : r.try !== originTry) continue;
      if (r.hillclimb_action === "keep") accepted = true;
      else if (r.hillclimb_action === "revert" || r.hillclimb_action === "error") accepted = false;
    }
    return accepted;
  };
  if (cachedKeys.size > 0) {
    const rawOrigins = planRow?.cached_origins;
    if (!isPlainObject(rawOrigins)) {
      throw new ReplayError(
        "E_REGRADE_CACHED_ARM",
        "try " + opts.tryN + " reused cached arm(s) (" + [...cachedKeys].sort(asciiCmp).join(", ") + ") without recorded origin tries in its plan row; legacy cached-arm tries are refused rather than reading mutable arm caches",
      );
    }
    for (const k of [...cachedKeys].sort(asciiCmp)) {
      const originTry = rawOrigins[k];
      if (typeof originTry !== "number" || !Number.isSafeInteger(originTry) || originTry < 0 || originTry >= opts.tryN) {
        throw new ReplayError(
          "E_REGRADE_CACHED_ARM",
          "try " + opts.tryN + " reused cached arm " + k + " without a valid earlier origin try in its plan row",
        );
      }
      const originResults = rows.filter((r) => r.kind === "result" && r.try === originTry);
      if (originResults.length !== 1) {
        throw new ReplayError(
          "E_REGRADE_CACHED_ARM",
          "try " + opts.tryN + " cached arm " + k + " names origin try " + originTry + ", which has no unique archived result row",
        );
      }
      const originRes = originResults[0]!;
      const originManifest = originRes.archive_manifest;
      if (typeof originManifest !== "string" || !HEX64.test(originManifest)) {
        throw new ReplayError(
          "E_REGRADE_CACHED_ARM",
          "try " + opts.tryN + " cached arm " + k + " names origin try " + originTry + ", which has no valid archive_manifest",
        );
      }
      const [role] = k.split("|");
      const originPlan = [...rows].reverse().find((r) => r.kind === "plan" && r.try === originTry && r.seq < originRes.seq) ?? null;
      const promoted = role === "best" && wasPromotedKeep(originTry, originRes);
      if (Array.isArray(originPlan?.cached) && originPlan.cached.includes(k) && !promoted) {
        throw new ReplayError(
          "E_REGRADE_CACHED_ARM",
          "try " + opts.tryN + " cached arm " + k + " points to origin try " + originTry + ", which itself reused " + k + " rather than running it",
        );
      }
      if (promoted) promotedOriginKeys.add(k);
      cachedOriginByKey.set(k, originTry);
      originManifests.set(originTry, originManifest);
      originResultRows.set(originTry, originRes);
    }
  }

  const paths = loopPaths(absLoop);
  const source: ArchiveSource = opts.archiveSource ?? localArchiveSource(paths.archive);
  const sortedOriginTries = [...originManifests.keys()].sort((a, b) => a - b);
  const primaryLabel = "try-" + opts.tryN;
  const manifestBatch = [
    { label: primaryLabel, digest: primaryManifest },
    ...sortedOriginTries.map((t) => ({ label: "origin-try-" + t, digest: originManifests.get(t)! })),
  ];

  const restored = archiveRestoreMany(source, manifestBatch, absOut, { ...sealedInfo, repoRoot: root });
  const primaryRestored = restored.results.get(primaryLabel)!;

  const archivedScoresEntries = primaryRestored.entries.filter((e) => isGradeArtifact(e.originalPath, "scores.jsonl"));
  if (archivedScoresEntries.length !== 1) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "try " + opts.tryN + "'s archive manifest must contain exactly one grade/scores.jsonl (found " + archivedScoresEntries.length + ")");
  }
  const archivedScoresEntry = archivedScoresEntries[0]!;

  const archivedSessionsEntries = primaryRestored.entries.filter((e) => isGradeArtifact(e.originalPath, "sessions.jsonl"));
  if (archivedSessionsEntries.length > 1) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "try " + opts.tryN + "'s archive manifest contains multiple grade/sessions.jsonl entries");
  }

  let sessionsSource: "archived" | "rebuilt";
  let rewrittenSessions: ArmSession[];

  if (archivedSessionsEntries.length === 1) {
    sessionsSource = "archived";
    const parsedSessions = parseArchivedSessions(archivedSessionsEntries[0]!.restoredPath);
    rewrittenSessions = parsedSessions.map((s) => {
      const k = s.arm + "|" + s.model;
      const originTry = cachedOriginByKey.get(k);
      const isPromoted = promotedOriginKeys.has(k);
      const originMap = originTry !== undefined ? restored.results.get("origin-try-" + originTry)!.byOriginalPath : null;
      const resolvePath = (orig: string): string | undefined => {
        if (originMap) {
          const hit = originMap.get(orig);
          if (hit) return hit;
          if (isPromoted) return primaryRestored.byOriginalPath.get(orig);
          return undefined;
        }
        return primaryRestored.byOriginalPath.get(orig);
      };
      const missingCode: ReasonCode = originTry !== undefined ? "E_REGRADE_CACHED_ARM" : "E_ARCHIVE_TAMPER";
      const missingSource = originTry !== undefined ? "origin try " + originTry : "try " + opts.tryN;
      const rewrittenFiles = s.files.map((f) => {
        const mapped = resolvePath(f);
        if (!mapped) {
          throw new ReplayError(missingCode, "session " + opaqueCellLabel(s) + " references file " + JSON.stringify(f) + " which is missing from " + missingSource + "'s archive manifest");
        }
        return mapped;
      });
      let rewrittenTranscript: string | null = null;
      if (typeof s.transcript === "string") {
        const mapped = resolvePath(s.transcript);
        if (!mapped) {
          throw new ReplayError(missingCode, "session " + opaqueCellLabel(s) + " references transcript " + JSON.stringify(s.transcript) + " which is missing from " + missingSource + "'s archive manifest");
        }
        rewrittenTranscript = mapped;
      }
      return {
        ...s,
        transcript: rewrittenTranscript,
        files: rewrittenFiles,
      };
    });
  } else {
    sessionsSource = "rebuilt";
    if (config.runner.kind !== "review-units") {
      throw new ReplayError("E_ARCHIVE_TAMPER", "try " + opts.tryN + "'s archive manifest has no grade/sessions.jsonl and runner kind " + config.runner.kind + " cannot rebuild sessions from cells.ndjson");
    }
    const freshSessions = rebuildReviewSessions(
      primaryRestored,
      (arm, model) => !cachedOriginByKey.has(arm + "|" + model),
      leaseStepOrder(resultRow),
    );
    const cachedSessions: ArmSession[] = [];
    for (const m of config.models) {
      for (const role of config.arms as ArmRole[]) {
        const k = role + "|" + m.id;
        const originTry = cachedOriginByKey.get(k);
        if (originTry === undefined) continue;
        const originRestored = restored.results.get("origin-try-" + originTry)!;
        const built = rebuildReviewSessions(
          originRestored,
          (arm, model) => arm === role && model === m.id,
          leaseStepOrder(originResultRows.get(originTry)),
        );
        if (built.length === 0) {
          throw new ReplayError("E_REGRADE_CACHED_ARM", "origin try " + originTry + "'s restored archive contains no review-units journal sessions for cached arm " + k);
        }
        cachedSessions.push(...built);
      }
    }
    rewrittenSessions = [...freshSessions, ...cachedSessions];
  }

  for (const s of rewrittenSessions) {
    if (s.files.length === 0) {
      throw new ReplayError("E_ARCHIVE_TAMPER", "session " + opaqueCellLabel(s) + " has no restored input files");
    }
    for (const f of s.files) {
      assertPathInsideDir(f, restored.root, "rewritten session file");
    }
    if (typeof s.transcript === "string") {
      assertPathInsideDir(s.transcript, restored.root, "rewritten session transcript");
    }
  }

  const expectedGrid = new Set<string>();
  const roles = config.arms as ArmRole[];
  for (const m of config.models) {
    for (const r of roles) {
      for (const t of config.dev_slice.tasks) {
        for (let trial = 1; trial <= config.trials_per_task; trial++) {
          expectedGrid.add(cellKey({ model: m.id, arm: r, task: t, trial }));
        }
      }
    }
  }

  const sessionCounts = new Map<string, number>();
  const expectedScoreable = new Set<string>();
  for (const s of rewrittenSessions) {
    const k = cellKey(s);
    sessionCounts.set(k, (sessionCounts.get(k) ?? 0) + 1);
    if (scoreable(s)) expectedScoreable.add(k);
  }
  const sessionGaps = [
    ...[...expectedGrid].filter((k) => sessionCounts.get(k) !== 1),
    ...[...sessionCounts.keys()].filter((k) => !expectedGrid.has(k)),
  ];
  if (sessionGaps.length > 0) {
    throw new ReplayError("E_ARCHIVE_TAMPER", "restored sessions do not match the loop's dev-slice grid one to one (" + sessionGaps.length + " cell mismatch(es))");
  }
  if (expectedScoreable.size === 0) {
    throw new ReplayError("E_REGRADE_MISMATCH", "try " + opts.tryN + " has zero scoreable sessions to regrade");
  }

  const regradeDir = join(absOut, "regrade");
  mkdirSync(regradeDir, { mode: 0o700 });
  const rewrittenSessionsPath = join(regradeDir, "sessions.jsonl");
  const regradedScoresPath = join(regradeDir, "scores.jsonl");
  const graderLogPath = join(regradeDir, "grader.log");
  writeExclusiveText(rewrittenSessionsPath, rewrittenSessions.map((s) => JSON.stringify(s)).join("\n") + "\n");

  const minimalEnv = buildMinimalGraderEnv(opts.env);
  const graderArgv = offlineGraderExecArgv([...config.grader.argv, rewrittenSessionsPath, regradedScoresPath]);
  const exitCode = opts.exec
    ? await opts.exec(graderArgv, { cwd: root, env: minimalEnv, log: graderLogPath })
    : await execLogged(["env", "-i", "PATH=" + minimalEnv.PATH, ...graderArgv], { cwd: root, env: minimalEnv, log: graderLogPath });

  if (exitCode !== 0 || !existsSync(regradedScoresPath)) {
    throw new ReplayError(
      "E_REGRADE_MISMATCH",
      "frozen grader " + config.grader.id + " exited " + exitCode + (existsSync(regradedScoresPath) ? "" : " and wrote no " + regradedScoresPath) + "; see " + graderLogPath,
    );
  }

  assertPathInsideDir(regradedScoresPath, regradeDir, "regraded scores.jsonl");
  const regradedBytes = readFileSync(regradedScoresPath);
  let regradedText: string;
  try {
    regradedText = UTF8_FATAL.decode(regradedBytes);
  } catch (e) {
    throw new ReplayError("E_REGRADE_MISMATCH", "regraded scores.jsonl is not valid UTF-8: " + (e as Error).message);
  }

  const seenScored = new Map<string, number | null>();
  const problems: string[] = [];
  for (const [i, line] of regradedText.split("\n").entries()) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      problems.push("line " + (i + 1) + " is not valid JSON");
      continue;
    }
    if (
      !isPlainObject(row) ||
      typeof row.model !== "string" ||
      typeof row.arm !== "string" ||
      typeof row.task !== "string" ||
      typeof row.trial !== "number" ||
      !Number.isSafeInteger(row.trial) ||
      !(row.value === null || (typeof row.value === "number" && Number.isFinite(row.value)))
    ) {
      problems.push("line " + (i + 1) + " is malformed or has a nonfinite value");
      continue;
    }
    const typed = row as { model: string; arm: string; task: string; trial: number; value: number | null };
    const k = cellKey(typed);
    const label = opaqueCellLabel(typed);
    if (!expectedGrid.has(k)) {
      problems.push("line " + (i + 1) + " scores extra cell outside dev slice (" + label + ")");
    } else if (!expectedScoreable.has(k)) {
      problems.push("line " + (i + 1) + " scores non-scoreable failed cell (" + label + ")");
    } else if (seenScored.has(k)) {
      problems.push("line " + (i + 1) + " duplicates scored cell (" + label + ")");
    } else {
      seenScored.set(k, typed.value);
    }
  }

  const missingScored = [...expectedScoreable].filter((k) => !seenScored.has(k));
  if (missingScored.length > 0) {
    problems.push(missingScored.length + " expected scoreable cell(s) missing from regraded scores.jsonl");
  }
  if (problems.length > 0) {
    throw new ReplayError(
      "E_REGRADE_MISMATCH",
      "regraded scores.jsonl failed one-to-one dev-slice validation: " + problems.slice(0, 5).join("; "),
    );
  }

  const archivedBytes = readFileSync(archivedScoresEntry.restoredPath);
  const archivedSha = sha(archivedBytes);
  const regradedSha = sha(regradedBytes);
  if (Buffer.compare(archivedBytes, regradedBytes) !== 0) {
    throw new ReplayError(
      "E_REGRADE_MISMATCH",
      "regraded scores.jsonl (" + regradedSha + ", " + regradedBytes.length + " bytes) differs from archived grade/scores.jsonl (" + archivedSha + ", " + archivedBytes.length + " bytes)",
    );
  }

  return {
    loop_id: config.loop_id,
    try: opts.tryN,
    anchor: opts.anchor ?? "none",
    anchor_status: opts.anchor !== undefined ? "anchored" : "unanchored",
    log_head_sha256: logHeadSha256,
    archive_manifest: primaryManifest,
    origin_manifests: Object.fromEntries(sortedOriginTries.map((t) => [t, originManifests.get(t)!])),
    grader_id: config.grader.id,
    grader_key: expectedGraderKey,
    sessions_source: sessionsSource,
    expected_grid_cells: expectedGrid.size,
    scored_rows: seenScored.size,
    archived_scores_sha256: archivedSha,
    regraded_scores_sha256: regradedSha,
    byte_identical: true,
    out_dir: absOut,
    restored_root: restored.root,
    scores_path: regradedScoresPath,
  };
}

/** CLI handler for gstack-evals compare regrade <loop-dir> --try <n> --out <empty-dir> [--anchor <sha256>]. */
export async function regradeTryCli(
  loopDir: string,
  opts: RegradeOptions,
  io: { out: (s: string) => void; err: (s: string) => void },
): Promise<number> {
  try {
    const res = await replayTryOffline(loopDir, opts);
    io.out("regrade ok: loop " + res.loop_id + " try " + res.try + " (byte-identical scores.jsonl, " + res.scored_rows + " scored rows)");
    if (res.anchor_status === "anchored") {
      io.out("anchor: " + res.anchor + " (anchored)");
    } else {
      io.out("anchor: none (unanchored: verified against local attempt log head " + res.log_head_sha256 + " only, not an external anchor)");
    }
    io.out("log_head_sha256: " + res.log_head_sha256);
    io.out("scores_sha256: " + res.regraded_scores_sha256);
    io.out("sessions_source: " + res.sessions_source);
    io.out("out: " + res.out_dir);
    return 0;
  } catch (e) {
    if (e instanceof ReplayError || e instanceof ArchiveRestoreError) {
      io.err(e.code + " " + e.reason);
      return 2;
    }
    if (e instanceof LogError) {
      io.err(e.code + " " + e.message);
      return 2;
    }
    if (e instanceof JournalCorruptError) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
}
