// Bounded automated single-knob hill-climber guards and auto-revert policy (R149).
//
// Enforces four fail-closed invariants on automated prompt/skill hill-climbing:
// 1. Overnight spend hard cap (<= $150 default) across cumulative spend + reserves.
// 2. Deterministic seeded ~30% holdout split with SHA-256 lock; any iteration that
//    references or touches a locked holdout unit (by ID or digest) is refused.
// 3. Single-knob diff discipline (default max 1 file, max 80 changed lines, inside
//    allowedPaths, no binary edits or path traversal).
// 4. Strict multi-metric auto-revert: keeps a candidate only when primary objective
//    improves, recall holds within maxRecallDrop (default 0), false blockers/PR drop
//    without regressing, mean cost/PR does not spike >20%, and p95 latency does not
//    spike >20%.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  assertPreflightGate,
  checkTranscriptAuditReceipt,
  PreflightGateError,
  resolvePreflightTargets,
  shouldEnforcePreflightGate,
  type FetchLike,
  type PreflightGateProof,
  type PreflightGateReport,
  type PreflightProvider,
  type PreflightTarget,
  type SelftestRunner,
} from "../rig/preflight-gate.ts";
import {
  scoreTrajectory,
  summarizeTrajectories,
  type RegressiveFlipEvent,
  type TrajectoryAggregateSummary,
  type TrajectoryCheckpoint,
  type TrajectoryScore,
} from "../scoring/trajectory.ts";
import { canonical } from "../trial/cache.ts";
import { GRADER_RUNTIMES, graderScript } from "./arms.ts";
import type { GraderConfig } from "./loop.ts";

export {
  scoreTrajectory,
  summarizeTrajectories,
  type RegressiveFlipEvent,
  type TrajectoryAggregateSummary,
  type TrajectoryCheckpoint,
  type TrajectoryScore,
};

export const DEFAULT_OVERNIGHT_CAP_USD = 150;
export const DEFAULT_HOLDOUT_FRACTION = 0.3;
export const DEFAULT_SINGLE_KNOB_MAX_FILES = 1;
export const DEFAULT_SINGLE_KNOB_MAX_CHANGED_LINES = 80;
export const DEFAULT_MAX_RECALL_DROP = 0;
export const DEFAULT_MAX_COST_SPIKE_RATIO = 0.2;
export const DEFAULT_MAX_P95_LATENCY_SPIKE_RATIO = 0.2;

const MICROS_PER_USD = 1_000_000;
const EPS = 1e-12;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export class HillclimbGuardError extends Error {
  readonly code = "E_HILLCLIMB_GUARD" as const;

  constructor(readonly reason: string, message?: string) {
    super(message ?? "E_HILLCLIMB_GUARD: " + reason);
    this.name = "HillclimbGuardError";
  }
}

export class GraderLockError extends Error {
  readonly code = "E_GRADER_LOCK" as const;

  constructor(readonly reason: string, message?: string) {
    super(message ?? "E_GRADER_LOCK: " + reason);
    this.name = "GraderLockError";
  }
}

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

function toMicros(usd: number, label: string): number {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) {
    throw new HillclimbGuardError(label + " must be a non-negative finite USD amount, got " + JSON.stringify(usd));
  }
  return Math.round(usd * MICROS_PER_USD);
}

const fromMicros = (micros: number): number => Math.round(micros) / MICROS_PER_USD;

// ---------------------------------------------------------------------------
// 1. Overnight hard cap enforcement (<= $150 default)
// ---------------------------------------------------------------------------

export interface OvernightBudgetState {
  capUsd: number;
  spentUsd: number;
  activeReservedUsd: number;
  /** Optional map of in-flight step reservations by step id, in USD. */
  reservations?: Record<string, number>;
  /** Optional map of settled step IDs to settled spend in USD for crash-retry idempotency. */
  settledSteps?: Record<string, number>;
  /** Pinned SHA-256 digest of the locked holdout split for this overnight run. */
  holdoutLockSha256?: string;
  /** Pinned SHA-256 manifest digest of the immutable grader lock for this overnight run. */
  graderLockSha256?: string;
}

export interface StepBudgetRequest {
  /** Worst-case spend for the candidate step itself, in USD. */
  worstCaseUsd: number;
  /** Optional additional safety/VM reserve for the step, in USD (default 0). */
  reserveUsd?: number;
}

export interface OvernightBudgetProjection {
  allowed: true;
  capUsd: number;
  projectedUsd: number;
  remainingUsd: number;
}

/** Creates an initialized overnight budget ledger capped at capUsd (at most DEFAULT_OVERNIGHT_CAP_USD). */
export function createOvernightBudget(capUsd: number = DEFAULT_OVERNIGHT_CAP_USD): OvernightBudgetState {
  if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd <= 0 || capUsd > DEFAULT_OVERNIGHT_CAP_USD) {
    throw new HillclimbGuardError(
      "overnight cap must be above $0 and at most $" + DEFAULT_OVERNIGHT_CAP_USD + ", got " + JSON.stringify(capUsd),
    );
  }
  return { capUsd, spentUsd: 0, activeReservedUsd: 0, reservations: {}, settledSteps: {} };
}

/**
 * Verifies fail-closed that cumulative spent + active reservations + next step's reserve-inclusive
 * worst-case spend does not cross the overnight cap. Throws HillclimbGuardError (E_HILLCLIMB_GUARD) on breach.
 */
export function assertOvernightBudget(
  budget: OvernightBudgetState,
  nextStep: StepBudgetRequest,
): OvernightBudgetProjection {
  if (
    typeof budget.capUsd !== "number" ||
    !Number.isFinite(budget.capUsd) ||
    budget.capUsd <= 0 ||
    budget.capUsd > DEFAULT_OVERNIGHT_CAP_USD
  ) {
    throw new HillclimbGuardError(
      "overnight cap must be above $0 and at most $" + DEFAULT_OVERNIGHT_CAP_USD + ", got " + JSON.stringify(budget.capUsd),
    );
  }
  const capMicros = toMicros(budget.capUsd, "capUsd");
  const spentMicros = toMicros(budget.spentUsd, "spentUsd");
  const activeMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd");
  const stepWorstMicros = toMicros(nextStep.worstCaseUsd, "worstCaseUsd");
  const stepReserveMicros = toMicros(nextStep.reserveUsd ?? 0, "reserveUsd");
  const stepTotalMicros = stepWorstMicros + stepReserveMicros;
  const projectedMicros = spentMicros + activeMicros + stepTotalMicros;

  if (projectedMicros > capMicros) {
    throw new HillclimbGuardError(
      "step reserve-inclusive worst-case spend ($" +
        fromMicros(stepTotalMicros).toFixed(2) +
        ") would bring overnight total to $" +
        fromMicros(projectedMicros).toFixed(2) +
        ", exceeding the $" +
        fromMicros(capMicros).toFixed(2) +
        " overnight cap",
    );
  }

  return {
    allowed: true,
    capUsd: fromMicros(capMicros),
    projectedUsd: fromMicros(projectedMicros),
    remainingUsd: fromMicros(capMicros - projectedMicros),
  };
}

/** Reserves a step's worst-case + reserve spend against the overnight budget, returning the updated state. */
export function reserveOvernightStep(
  budget: OvernightBudgetState,
  stepId: string,
  nextStep: StepBudgetRequest,
): OvernightBudgetState {
  if (typeof stepId !== "string" || !stepId.trim()) {
    throw new HillclimbGuardError("stepId must be a non-empty string");
  }
  const existing = budget.reservations ?? {};
  const existingSettled = budget.settledSteps ?? {};
  if (Object.hasOwn(existing, stepId)) {
    throw new HillclimbGuardError("duplicate active reservation for step " + JSON.stringify(stepId));
  }
  if (Object.hasOwn(existingSettled, stepId)) {
    throw new HillclimbGuardError(
      "step " +
        JSON.stringify(stepId) +
        " is already settled ($" +
        existingSettled[stepId]!.toFixed(2) +
        "); refusing duplicate reservation on crash-retry",
    );
  }
  assertOvernightBudget(budget, nextStep);
  const reserveMicros = toMicros(nextStep.worstCaseUsd, "worstCaseUsd") + toMicros(nextStep.reserveUsd ?? 0, "reserveUsd");
  const newActiveMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd") + reserveMicros;
  return {
    capUsd: budget.capUsd,
    spentUsd: budget.spentUsd,
    activeReservedUsd: fromMicros(newActiveMicros),
    reservations: { ...existing, [stepId]: fromMicros(reserveMicros) },
    settledSteps: { ...existingSettled },
    ...(budget.holdoutLockSha256 ? { holdoutLockSha256: budget.holdoutLockSha256 } : {}),
    ...(budget.graderLockSha256 ? { graderLockSha256: budget.graderLockSha256 } : {}),
  };
}

/**
 * Releases an active reservation without recording spend or marking stepId settled.
 * Only for steps refused pre-spend before any plan row or billable session was launched.
 */
export function releaseOvernightReservation(
  budget: OvernightBudgetState,
  stepId: string,
): OvernightBudgetState {
  const existing = budget.reservations ?? {};
  const existingSettled = budget.settledSteps ?? {};
  if (!Object.hasOwn(existing, stepId)) {
    throw new HillclimbGuardError("cannot release unknown step reservation " + JSON.stringify(stepId));
  }
  const reservedMicros = toMicros(existing[stepId]!, "step reservation");
  const activeMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd");
  const nextReservations = { ...existing };
  delete nextReservations[stepId];
  return {
    capUsd: budget.capUsd,
    spentUsd: budget.spentUsd,
    activeReservedUsd: fromMicros(Math.max(0, activeMicros - reservedMicros)),
    reservations: nextReservations,
    settledSteps: { ...existingSettled },
    ...(budget.holdoutLockSha256 ? { holdoutLockSha256: budget.holdoutLockSha256 } : {}),
    ...(budget.graderLockSha256 ? { graderLockSha256: budget.graderLockSha256 } : {}),
  };
}

/**
 * Settles a previously reserved step with its actual metered USD spend, releasing its reservation
 * and recording stepId in settledSteps so crash-retries are idempotent and never double-bill.
 */
export function settleOvernightStep(
  budget: OvernightBudgetState,
  stepId: string,
  actualUsd: number,
  opts?: { allowOverrun?: boolean },
): OvernightBudgetState {
  const actualMicros = toMicros(actualUsd, "actualUsd");
  const existing = budget.reservations ?? {};
  const existingSettled = budget.settledSteps ?? {};
  if (!Object.hasOwn(existing, stepId)) {
    if (Object.hasOwn(existingSettled, stepId)) {
      const priorMicros = toMicros(existingSettled[stepId]!, "settledSteps[" + stepId + "]");
      if (priorMicros === actualMicros) {
        return {
          capUsd: budget.capUsd,
          spentUsd: budget.spentUsd,
          activeReservedUsd: budget.activeReservedUsd,
          reservations: { ...existing },
          settledSteps: { ...existingSettled },
          ...(budget.holdoutLockSha256 ? { holdoutLockSha256: budget.holdoutLockSha256 } : {}),
          ...(budget.graderLockSha256 ? { graderLockSha256: budget.graderLockSha256 } : {}),
        };
      }
      throw new HillclimbGuardError(
        "step " +
          JSON.stringify(stepId) +
          " already settled at $" +
          fromMicros(priorMicros).toFixed(2) +
          "; refusing conflicting settlement $" +
          fromMicros(actualMicros).toFixed(2),
      );
    }
    throw new HillclimbGuardError("cannot settle unknown step reservation " + JSON.stringify(stepId));
  }
  const reservedMicros = toMicros(existing[stepId]!, "step reservation");
  const activeMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd");
  const spentMicros = toMicros(budget.spentUsd, "spentUsd");
  const capMicros = toMicros(budget.capUsd, "capUsd");
  const nextSpentMicros = spentMicros + actualMicros;
  const nextActiveMicros = Math.max(0, activeMicros - reservedMicros);
  if (!opts?.allowOverrun && nextSpentMicros + nextActiveMicros > capMicros) {
    throw new HillclimbGuardError(
      "settled overnight spend plus remaining reservations ($" +
        fromMicros(nextSpentMicros + nextActiveMicros).toFixed(2) +
        ") exceeded the $" +
        fromMicros(capMicros).toFixed(2) +
        " overnight cap",
    );
  }
  const nextReservations = { ...existing };
  delete nextReservations[stepId];
  return {
    capUsd: budget.capUsd,
    spentUsd: fromMicros(nextSpentMicros),
    activeReservedUsd: fromMicros(nextActiveMicros),
    reservations: nextReservations,
    settledSteps: { ...existingSettled, [stepId]: fromMicros(actualMicros) },
    ...(budget.holdoutLockSha256 ? { holdoutLockSha256: budget.holdoutLockSha256 } : {}),
    ...(budget.graderLockSha256 ? { graderLockSha256: budget.graderLockSha256 } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Deterministic seeded ~30% holdout split + SHA-256 lock
// ---------------------------------------------------------------------------

export interface HoldoutSplitOptions {
  /** Fraction of units reserved into the locked holdout split (default 0.30). */
  holdoutFraction?: number;
  /** Deterministic split seed (hashed in the serialized lock; never stored in plaintext). */
  seed: string;
}

export interface HoldoutSplitLock {
  schema: 1;
  seed_sha256: string;
  holdout_fraction: number;
  total_units: number;
  dev_count: number;
  holdout_count: number;
  dev_unit_digests: string[];
  holdout_unit_digests: string[];
  dev_slice_sha256: string;
  holdout_slice_sha256: string;
  lock_sha256: string;
}

export interface HoldoutSplitResult {
  devUnitIds: string[];
  holdoutUnitIds: string[];
  lock: HoldoutSplitLock;
}

function computeLockSha256(lock: Omit<HoldoutSplitLock, "lock_sha256">): string {
  return sha256Hex(
    canonical({
      schema: lock.schema,
      seed_sha256: lock.seed_sha256,
      holdout_fraction: lock.holdout_fraction,
      total_units: lock.total_units,
      dev_count: lock.dev_count,
      holdout_count: lock.holdout_count,
      dev_unit_digests: lock.dev_unit_digests,
      holdout_unit_digests: lock.holdout_unit_digests,
      dev_slice_sha256: lock.dev_slice_sha256,
      holdout_slice_sha256: lock.holdout_slice_sha256,
    }),
  );
}

/**
 * Deterministically partitions unitIds into a ~70% development set and a ~30% locked holdout set
 * using SHA-256 seeded ranking (independent of input ordering) and seals the split with lock_sha256.
 */
export function lockHoldoutSplit(
  unitIds: readonly string[],
  opts: HoldoutSplitOptions,
): HoldoutSplitResult {
  const holdoutFraction = opts.holdoutFraction ?? DEFAULT_HOLDOUT_FRACTION;
  if (typeof opts?.seed !== "string" || !opts.seed.trim()) {
    throw new HillclimbGuardError("holdout split requires a non-empty seed");
  }
  if (typeof holdoutFraction !== "number" || !Number.isFinite(holdoutFraction) || holdoutFraction <= 0 || holdoutFraction >= 1) {
    throw new HillclimbGuardError("holdoutFraction must be strictly between 0 and 1, got " + JSON.stringify(holdoutFraction));
  }
  if (!Array.isArray(unitIds) || unitIds.length < 2) {
    throw new HillclimbGuardError("holdout split requires at least 2 distinct unit IDs");
  }

  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of unitIds) {
    if (typeof raw !== "string" || !raw.trim() || raw !== raw.trim()) {
      throw new HillclimbGuardError("unit ID must be a non-empty trimmed string, got " + JSON.stringify(raw));
    }
    if (seen.has(raw)) {
      throw new HillclimbGuardError("duplicate unit ID in holdout split: " + JSON.stringify(raw));
    }
    seen.add(raw);
    cleaned.push(raw);
  }

  const ranked = [...cleaned]
    .map((id) => ({ id, rank: sha256Hex(opts.seed + "\0" + id) }))
    .sort((a, b) => (a.rank === b.rank ? a.id.localeCompare(b.id) : a.rank.localeCompare(b.rank)));

  const holdoutCount = Math.min(cleaned.length - 1, Math.max(1, Math.round(cleaned.length * holdoutFraction)));
  const holdoutUnitIds = ranked.slice(0, holdoutCount).map((r) => r.id).sort();
  const devUnitIds = ranked.slice(holdoutCount).map((r) => r.id).sort();

  const dev_unit_digests = devUnitIds.map(sha256Hex).sort();
  const holdout_unit_digests = holdoutUnitIds.map(sha256Hex).sort();
  const dev_slice_sha256 = sha256Hex(canonical(dev_unit_digests));
  const holdout_slice_sha256 = sha256Hex(canonical(holdout_unit_digests));

  const body: Omit<HoldoutSplitLock, "lock_sha256"> = {
    schema: 1,
    seed_sha256: sha256Hex(opts.seed),
    holdout_fraction: holdoutFraction,
    total_units: cleaned.length,
    dev_count: devUnitIds.length,
    holdout_count: holdoutUnitIds.length,
    dev_unit_digests,
    holdout_unit_digests,
    dev_slice_sha256,
    holdout_slice_sha256,
  };
  const lock: HoldoutSplitLock = { ...body, lock_sha256: computeLockSha256(body) };

  return { devUnitIds, holdoutUnitIds, lock };
}

/** Verifies integrity and non-overlap of a HoldoutSplitLock fail-closed. */
export function verifyHoldoutLock(lock: HoldoutSplitLock): void {
  if (!lock || typeof lock !== "object" || lock.schema !== 1) {
    throw new HillclimbGuardError("invalid holdout lock schema");
  }
  if (!SHA256_HEX.test(lock.seed_sha256 ?? "") || !SHA256_HEX.test(lock.lock_sha256 ?? "")) {
    throw new HillclimbGuardError("holdout lock has malformed SHA-256 digest fields");
  }
  if (
    typeof lock.holdout_fraction !== "number" ||
    !Number.isFinite(lock.holdout_fraction) ||
    lock.holdout_fraction <= 0 ||
    lock.holdout_fraction >= 1
  ) {
    throw new HillclimbGuardError("holdout lock has invalid holdout_fraction");
  }
  if (
    !Array.isArray(lock.dev_unit_digests) ||
    !Array.isArray(lock.holdout_unit_digests) ||
    lock.dev_unit_digests.length === 0 ||
    lock.holdout_unit_digests.length === 0
  ) {
    throw new HillclimbGuardError("holdout lock must contain non-empty dev and holdout digest lists");
  }
  if (
    lock.dev_count !== lock.dev_unit_digests.length ||
    lock.holdout_count !== lock.holdout_unit_digests.length ||
    lock.total_units !== lock.dev_count + lock.holdout_count
  ) {
    throw new HillclimbGuardError("holdout lock counts do not match digest arrays");
  }
  const devSet = new Set(lock.dev_unit_digests);
  const holdoutSet = new Set(lock.holdout_unit_digests);
  if (devSet.size !== lock.dev_unit_digests.length || holdoutSet.size !== lock.holdout_unit_digests.length) {
    throw new HillclimbGuardError("holdout lock contains duplicate unit digests");
  }
  for (const d of [...lock.dev_unit_digests, ...lock.holdout_unit_digests]) {
    if (!SHA256_HEX.test(d)) {
      throw new HillclimbGuardError("holdout lock contains invalid unit digest " + JSON.stringify(d));
    }
  }
  for (const d of holdoutSet) {
    if (devSet.has(d)) {
      throw new HillclimbGuardError("holdout lock has overlapping dev and holdout digest " + d);
    }
  }
  if (lock.dev_slice_sha256 !== sha256Hex(canonical([...lock.dev_unit_digests].sort()))) {
    throw new HillclimbGuardError("holdout lock dev_slice_sha256 mismatch (lock tampered)");
  }
  if (lock.holdout_slice_sha256 !== sha256Hex(canonical([...lock.holdout_unit_digests].sort()))) {
    throw new HillclimbGuardError("holdout lock holdout_slice_sha256 mismatch (lock tampered)");
  }
  const { lock_sha256, ...rest } = lock;
  if (lock_sha256 !== computeLockSha256(rest)) {
    throw new HillclimbGuardError("holdout lock lock_sha256 mismatch (lock tampered)");
  }
}

/**
 * Throws HillclimbGuardError (E_HILLCLIMB_GUARD) if any unit ID (or digest) referenced by a
 * search iteration belongs to the locked holdout split, or if the lock itself was tampered with.
 */
export function assertHoldoutUntouched(
  usedUnitIds: readonly string[],
  lockOrSplit: HoldoutSplitLock | HoldoutSplitResult,
  opts: { requireKnownDevUnits?: boolean } = {},
): void {
  const lock: HoldoutSplitLock = "lock" in lockOrSplit ? lockOrSplit.lock : lockOrSplit;
  verifyHoldoutLock(lock);

  if (!Array.isArray(usedUnitIds) || usedUnitIds.length === 0) {
    throw new HillclimbGuardError("iteration must declare at least one evaluated unit ID");
  }

  const requireKnownDevUnits = opts.requireKnownDevUnits ?? true;
  const holdoutDigests = new Set(lock.holdout_unit_digests);
  const devDigests = new Set(lock.dev_unit_digests);
  const leaked: string[] = [];
  const unknown: string[] = [];

  for (const raw of usedUnitIds) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new HillclimbGuardError("iteration unit reference must be a non-empty string, got " + JSON.stringify(raw));
    }
    const trimmed = raw.trim();
    const rawDigest = sha256Hex(raw);
    const trimmedDigest = sha256Hex(trimmed);
    if (
      holdoutDigests.has(rawDigest) ||
      holdoutDigests.has(trimmedDigest) ||
      holdoutDigests.has(raw) ||
      holdoutDigests.has(trimmed)
    ) {
      leaked.push(trimmed);
      continue;
    }
    if (requireKnownDevUnits && !devDigests.has(trimmedDigest) && !devDigests.has(trimmed)) {
      unknown.push(trimmed);
    }
  }

  if (leaked.length > 0) {
    throw new HillclimbGuardError(
      "search iteration touched " +
        leaked.length +
        " locked holdout unit(s): " +
        leaked.slice(0, 5).join(", "),
    );
  }
  if (unknown.length > 0) {
    throw new HillclimbGuardError(
      "search iteration referenced " +
        unknown.length +
        " unit(s) outside the locked dev split: " +
        unknown.slice(0, 5).join(", "),
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Single-knob diff discipline
// ---------------------------------------------------------------------------

export interface DiffFileChange {
  path: string;
  added: number;
  deleted: number;
  binary?: boolean;
}

export interface DiffSummary {
  files: readonly DiffFileChange[];
  /** Optional explicit count of independent knobs changed; anything other than 1 is refused. */
  knobs?: number;
}

export interface SingleKnobDiffOptions {
  maxFiles?: number;
  maxChangedLines?: number;
  allowedPaths: readonly string[];
}

export interface SingleKnobDiffResult {
  ok: true;
  filesChanged: number;
  changedLines: number;
  paths: string[];
}

function isSafeRepoRelativePath(p: string): boolean {
  if (typeof p !== "string" || !p || p.includes("\0") || p.includes("\\") || p.startsWith("/")) return false;
  const parts = p.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function compileAllowedPattern(pattern: string): RegExp {
  if (!isSafeRepoRelativePath(pattern)) {
    throw new HillclimbGuardError("invalid allowedPaths pattern: " + JSON.stringify(pattern));
  }
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "?") {
      source += "[^/]";
    } else if (ch !== "*") {
      source += ch.replace(/[.+^$()|[\]{}\\]/g, "\\$&");
    } else if (pattern[i + 1] !== "*") {
      source += "[^/]*";
    } else if (pattern[i + 2] === "/") {
      source += "(?:.*/)?";
      i += 2;
    } else {
      source += ".*";
      i += 1;
    }
  }
  return new RegExp("^" + source + "$");
}

/** Parses git diff --no-renames --numstat output into a DiffSummary. */
export function parseGitNumstat(numstat: string): DiffSummary {
  const files: DiffFileChange[] = [];
  for (const rawLine of numstat.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length !== 3) {
      throw new HillclimbGuardError("malformed git numstat line: " + JSON.stringify(line));
    }
    const [addedStr, deletedStr, path] = parts as [string, string, string];
    if (addedStr === "-" || deletedStr === "-") {
      files.push({ path, added: 0, deleted: 0, binary: true });
      continue;
    }
    const added = Number(addedStr);
    const deleted = Number(deletedStr);
    if (!Number.isSafeInteger(added) || added < 0 || !Number.isSafeInteger(deleted) || deleted < 0) {
      throw new HillclimbGuardError("invalid line counts in git numstat line: " + JSON.stringify(line));
    }
    files.push({ path, added, deleted });
  }
  return { files };
}

/**
 * Enforces single-knob discipline on a candidate diff: at most maxFiles (default 1) changed files,
 * at most maxChangedLines (default 80) added+deleted lines, no binary edits, no path traversal,
 * and every edited file inside allowedPaths. Throws HillclimbGuardError (E_HILLCLIMB_GUARD) on breach.
 */
export function checkSingleKnobDiff(
  diffSummary: DiffSummary,
  opts: SingleKnobDiffOptions,
): SingleKnobDiffResult {
  const maxFiles = opts.maxFiles ?? DEFAULT_SINGLE_KNOB_MAX_FILES;
  const maxChangedLines = opts.maxChangedLines ?? DEFAULT_SINGLE_KNOB_MAX_CHANGED_LINES;

  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw new HillclimbGuardError("maxFiles must be a positive integer, got " + JSON.stringify(maxFiles));
  }
  if (!Number.isSafeInteger(maxChangedLines) || maxChangedLines < 1) {
    throw new HillclimbGuardError("maxChangedLines must be a positive integer, got " + JSON.stringify(maxChangedLines));
  }
  if (!Array.isArray(opts.allowedPaths) || opts.allowedPaths.length === 0) {
    throw new HillclimbGuardError("allowedPaths must list at least one permitted relative path or glob");
  }
  const matchers = opts.allowedPaths.map(compileAllowedPattern);

  if (diffSummary.knobs !== undefined && (!Number.isSafeInteger(diffSummary.knobs) || diffSummary.knobs !== 1)) {
    throw new HillclimbGuardError(
      "multi-knob candidate refused: knobs=" + JSON.stringify(diffSummary.knobs) + " (must be 1)",
    );
  }
  if (!Array.isArray(diffSummary.files) || diffSummary.files.length === 0) {
    throw new HillclimbGuardError("empty candidate diff refused: expected 1 bounded edit");
  }
  if (diffSummary.files.length > maxFiles) {
    throw new HillclimbGuardError(
      "multi-file edit refused: diff modifies " +
        diffSummary.files.length +
        " files, exceeding single-knob limit of " +
        maxFiles +
        " (" +
        diffSummary.files.map((f) => f.path).join(", ") +
        ")",
    );
  }

  const seenPaths = new Set<string>();
  let totalChangedLines = 0;
  const paths: string[] = [];

  for (const f of diffSummary.files) {
    if (!isSafeRepoRelativePath(f.path)) {
      throw new HillclimbGuardError("unsafe or non-relative diff path refused: " + JSON.stringify(f.path));
    }
    if (seenPaths.has(f.path)) {
      throw new HillclimbGuardError("duplicate diff entry refused: " + JSON.stringify(f.path));
    }
    seenPaths.add(f.path);
    if (f.binary) {
      throw new HillclimbGuardError("binary file edit refused: " + f.path);
    }
    if (!Number.isSafeInteger(f.added) || f.added < 0 || !Number.isSafeInteger(f.deleted) || f.deleted < 0) {
      throw new HillclimbGuardError("invalid diff line counts for " + f.path);
    }
    if (!matchers.some((re) => re.test(f.path))) {
      throw new HillclimbGuardError(
        "out-of-scope edit refused: " + f.path + " is outside allowedPaths (" + opts.allowedPaths.join(", ") + ")",
      );
    }
    totalChangedLines += f.added + f.deleted;
    paths.push(f.path);
  }

  if (totalChangedLines === 0) {
    throw new HillclimbGuardError("no-op candidate diff refused: 0 lines changed");
  }
  if (totalChangedLines > maxChangedLines) {
    throw new HillclimbGuardError(
      "diff changes " + totalChangedLines + " lines, exceeding single-knob limit of " + maxChangedLines,
    );
  }

  return {
    ok: true,
    filesChanged: diffSummary.files.length,
    changedLines: totalChangedLines,
    paths,
  };
}

// ---------------------------------------------------------------------------
// 3b. Pre-eval diff-literal leakage screen
// ---------------------------------------------------------------------------

export interface TaskLiteralLeakageOptions {
  /** Match literals case-sensitively when true (default false: case-insensitive). */
  caseSensitive?: boolean;
}

export interface TaskLiteralLeakageMatch {
  /** 0-based index of the matched literal in forbiddenLiterals. */
  index: number;
  /** SHA-256 digest of the normalized forbidden literal (safe to log without echoing sealed text). */
  sha256: string;
  /** Character length of the normalized forbidden literal. */
  length: number;
}

export interface TaskLiteralLeakageResult {
  ok: boolean;
  scannedLines: number;
  checkedLiterals: number;
  matches: TaskLiteralLeakageMatch[];
}

function extractAddedDiffSegments(diffText: string): string[] {
  const lines = diffText.split(/\r?\n/);
  const isUnifiedDiff = lines.some(
    (line) => line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("@@ "),
  );
  if (!isUnifiedDiff) return lines;
  const added: string[] = [];
  for (const line of lines) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target && target !== "/dev/null") added.push(target);
    } else if (line.startsWith("+")) {
      added.push(line.slice(1));
    }
  }
  return added;
}

function normalizeForLiteralScan(text: string, caseSensitive: boolean): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return caseSensitive ? collapsed : collapsed.toLowerCase();
}

/**
 * Scans added diff lines (or raw candidate text) against forbidden dev/held-out task literals.
 * Returns match metadata using SHA-256 digests so potentially sealed literal text is never echoed.
 */
export function scanDiffTaskLiteralLeakage(
  diffText: string,
  forbiddenLiterals: readonly string[],
  options: TaskLiteralLeakageOptions = {},
): TaskLiteralLeakageResult {
  if (typeof diffText !== "string") {
    throw new HillclimbGuardError("diffText must be a string");
  }
  if (!Array.isArray(forbiddenLiterals)) {
    throw new HillclimbGuardError("forbiddenLiterals must be an array of non-empty strings");
  }
  const caseSensitive = options.caseSensitive === true;
  const segments = extractAddedDiffSegments(diffText);
  const normalizedLines = segments.map((s) => normalizeForLiteralScan(s, caseSensitive));
  const normalizedJoined = normalizeForLiteralScan(segments.join(" "), caseSensitive);
  const rawJoined = caseSensitive ? segments.join("\n") : segments.join("\n").toLowerCase();

  const matches: TaskLiteralLeakageMatch[] = [];
  for (let i = 0; i < forbiddenLiterals.length; i++) {
    const raw = forbiddenLiterals[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw new HillclimbGuardError("forbiddenLiterals[" + i + "] must be a non-empty string");
    }
    const norm = normalizeForLiteralScan(raw, caseSensitive);
    const rawNeedle = caseSensitive ? raw.trim() : raw.trim().toLowerCase();
    const hit =
      rawJoined.includes(rawNeedle) ||
      normalizedJoined.includes(norm) ||
      normalizedLines.some((line) => line.includes(norm));
    if (hit) {
      matches.push({
        index: i,
        sha256: sha256Hex(norm),
        length: norm.length,
      });
    }
  }

  return {
    ok: matches.length === 0,
    scannedLines: segments.length,
    checkedLiterals: forbiddenLiterals.length,
    matches,
  };
}

/**
 * Pre-eval diff-literal leakage guard: throws HillclimbGuardError (E_HILLCLIMB_GUARD) if any added line
 * in diffText contains a memorized dev or held-out task literal.
 */
export function assertNoTaskLiteralLeakage(
  diffText: string,
  forbiddenLiterals: readonly string[],
  options: TaskLiteralLeakageOptions = {},
): TaskLiteralLeakageResult {
  const result = scanDiffTaskLiteralLeakage(diffText, forbiddenLiterals, options);
  if (!result.ok) {
    const tags = result.matches
      .slice(0, 5)
      .map((m) => "index=" + m.index + " sha256=" + m.sha256.slice(0, 12))
      .join(", ");
    throw new HillclimbGuardError(
      "task literal leakage detected: diff matched " +
        result.matches.length +
        " forbidden literal(s) [" +
        tags +
        "]; candidate refused before evaluation",
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// 4. Strict multi-metric auto-revert decision
// ---------------------------------------------------------------------------

export interface HillclimbMetrics {
  /** Primary optimization objective (higher is better unless policy.primaryDirection === "lower"). */
  primaryScore: number;
  /** Blocker recall in [0, 1]. */
  recall: number;
  /** Automated false blockers per PR (>= 0; lower is better). */
  falseBlockersPerPr: number;
  /** Mean API cost per PR in USD (>= 0; lower is better). */
  meanCostPerPrUsd: number;
  /** p95 latency in milliseconds (>= 0; lower is better). */
  p95LatencyMs: number;
  /** Optional multi-turn trajectory retention / non-regression summary for this candidate. */
  trajectory?: TrajectoryScore;
}

export interface HillclimbDecisionPolicy {
  /** Direction of improvement for primaryScore (default "higher"). */
  primaryDirection?: "higher" | "lower";
  /** Minimum primary improvement required (default 0, requiring strict improvement). */
  minPrimaryImprovement?: number;
  /** Maximum allowed drop in recall (best.recall - candidate.recall; default 0). */
  maxRecallDrop?: number;
  /** Require falseBlockersPerPr to strictly drop when best > 0 (default true). When false, still forbids regression. */
  requireFalseBlockerDrop?: boolean;
  /** Minimum drop required in falseBlockersPerPr (default 0). */
  minFalseBlockerDrop?: number;
  /** Maximum allowed fractional increase in meanCostPerPrUsd (default 0.20 = +20%). */
  maxCostSpikeRatio?: number;
  /** Maximum allowed fractional increase in p95LatencyMs (default 0.20 = +20%). */
  maxP95LatencySpikeRatio?: number;
  /** Optional cap on regressive check flips when candidate.trajectory is supplied. */
  maxRegressiveFlips?: number;
}

export interface HillclimbDecision {
  action: "keep" | "revert";
  reasons: string[];
  deltas: {
    primaryImprovement: number;
    recallDelta: number;
    falseBlockersDelta: number;
    costSpikeRatio: number;
    p95LatencySpikeRatio: number;
  };
  trajectory?: TrajectoryScore;
}

type ValidatedDecisionPolicy = Required<Omit<HillclimbDecisionPolicy, "maxRegressiveFlips">> & {
  maxRegressiveFlips?: number;
};

function validatePolicy(policy: HillclimbDecisionPolicy): ValidatedDecisionPolicy {
  const primaryDirection = policy.primaryDirection ?? "higher";
  const minPrimaryImprovement = policy.minPrimaryImprovement ?? 0;
  const maxRecallDrop = policy.maxRecallDrop ?? DEFAULT_MAX_RECALL_DROP;
  const requireFalseBlockerDrop = policy.requireFalseBlockerDrop ?? true;
  const minFalseBlockerDrop = policy.minFalseBlockerDrop ?? 0;
  const maxCostSpikeRatio = policy.maxCostSpikeRatio ?? DEFAULT_MAX_COST_SPIKE_RATIO;
  const maxP95LatencySpikeRatio = policy.maxP95LatencySpikeRatio ?? DEFAULT_MAX_P95_LATENCY_SPIKE_RATIO;
  const maxRegressiveFlips = policy.maxRegressiveFlips;

  if (primaryDirection !== "higher" && primaryDirection !== "lower") {
    throw new HillclimbGuardError("policy.primaryDirection must be higher or lower");
  }
  for (const [name, value] of [
    ["minPrimaryImprovement", minPrimaryImprovement],
    ["maxRecallDrop", maxRecallDrop],
    ["minFalseBlockerDrop", minFalseBlockerDrop],
    ["maxCostSpikeRatio", maxCostSpikeRatio],
    ["maxP95LatencySpikeRatio", maxP95LatencySpikeRatio],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new HillclimbGuardError("policy." + name + " must be a non-negative finite number, got " + JSON.stringify(value));
    }
  }
  if (
    maxRegressiveFlips !== undefined &&
    (!Number.isSafeInteger(maxRegressiveFlips) || maxRegressiveFlips < 0)
  ) {
    throw new HillclimbGuardError(
      "policy.maxRegressiveFlips must be a non-negative integer, got " + JSON.stringify(maxRegressiveFlips),
    );
  }
  return {
    primaryDirection,
    minPrimaryImprovement,
    maxRecallDrop,
    requireFalseBlockerDrop,
    minFalseBlockerDrop,
    maxCostSpikeRatio,
    maxP95LatencySpikeRatio,
    ...(maxRegressiveFlips !== undefined ? { maxRegressiveFlips } : {}),
  };
}

function metricValidationProblems(label: string, m: HillclimbMetrics): string[] {
  const issues: string[] = [];
  if (!m || typeof m !== "object") return [label + " metrics object is missing"];
  if (typeof m.primaryScore !== "number" || !Number.isFinite(m.primaryScore)) {
    issues.push(label + ".primaryScore is not finite");
  }
  if (typeof m.recall !== "number" || !Number.isFinite(m.recall) || m.recall < 0 || m.recall > 1) {
    issues.push(label + ".recall must be finite in [0, 1]");
  }
  if (typeof m.falseBlockersPerPr !== "number" || !Number.isFinite(m.falseBlockersPerPr) || m.falseBlockersPerPr < 0) {
    issues.push(label + ".falseBlockersPerPr must be a non-negative finite number");
  }
  if (typeof m.meanCostPerPrUsd !== "number" || !Number.isFinite(m.meanCostPerPrUsd) || m.meanCostPerPrUsd < 0) {
    issues.push(label + ".meanCostPerPrUsd must be a non-negative finite number");
  }
  if (typeof m.p95LatencyMs !== "number" || !Number.isFinite(m.p95LatencyMs) || m.p95LatencyMs < 0) {
    issues.push(label + ".p95LatencyMs must be a non-negative finite number");
  }
  return issues;
}

function spikeRatio(candidateVal: number, bestVal: number): number {
  if (bestVal === 0) return candidateVal === 0 ? 0 : Number.POSITIVE_INFINITY;
  return (candidateVal - bestVal) / bestVal;
}

/**
 * Evaluates a candidate step against the incumbent best under strict multi-metric auto-revert rules.
 * Automatically returns action "revert" on ANY of:
 * - primary objective fails to improve,
 * - recall drops beyond maxRecallDrop (default 0),
 * - false blockers/PR fail to drop or regress,
 * - mean cost/PR spikes >20%,
 * - p95 latency spikes >20%,
 * - any metric is missing or non-finite.
 */
export function decideHillclimbStep(
  candidate: HillclimbMetrics,
  best: HillclimbMetrics,
  policy: HillclimbDecisionPolicy = {},
): HillclimbDecision {
  const p = validatePolicy(policy);
  const invalid = [...metricValidationProblems("candidate", candidate), ...metricValidationProblems("best", best)];
  if (invalid.length > 0) {
    return {
      action: "revert",
      reasons: invalid,
      deltas: {
        primaryImprovement: Number.NaN,
        recallDelta: Number.NaN,
        falseBlockersDelta: Number.NaN,
        costSpikeRatio: Number.NaN,
        p95LatencySpikeRatio: Number.NaN,
      },
    };
  }

  const primaryImprovement =
    p.primaryDirection === "higher"
      ? candidate.primaryScore - best.primaryScore
      : best.primaryScore - candidate.primaryScore;
  const recallDelta = candidate.recall - best.recall;
  const recallDrop = best.recall - candidate.recall;
  const falseBlockersDelta = candidate.falseBlockersPerPr - best.falseBlockersPerPr;
  const falseBlockerDrop = best.falseBlockersPerPr - candidate.falseBlockersPerPr;
  const costSpikeRatio = spikeRatio(candidate.meanCostPerPrUsd, best.meanCostPerPrUsd);
  const p95LatencySpikeRatio = spikeRatio(candidate.p95LatencyMs, best.p95LatencyMs);

  const reasons: string[] = [];

  const primaryPassed =
    p.minPrimaryImprovement > 0
      ? primaryImprovement >= p.minPrimaryImprovement - EPS
      : primaryImprovement > EPS;
  if (!primaryPassed) {
    reasons.push(
      "primary objective failed to improve (" +
        best.primaryScore.toFixed(4) +
        " -> " +
        candidate.primaryScore.toFixed(4) +
        ", improvement " +
        primaryImprovement.toFixed(4) +
        ")",
    );
  }

  if (recallDrop > p.maxRecallDrop + EPS) {
    reasons.push(
      "recall dropped by " +
        recallDrop.toFixed(4) +
        " (" +
        best.recall.toFixed(4) +
        " -> " +
        candidate.recall.toFixed(4) +
        "), exceeding maxRecallDrop " +
        p.maxRecallDrop.toFixed(4),
    );
  }

  if (candidate.falseBlockersPerPr > best.falseBlockersPerPr + EPS) {
    reasons.push(
      "false blockers/PR regressed (" +
        best.falseBlockersPerPr.toFixed(4) +
        " -> " +
        candidate.falseBlockersPerPr.toFixed(4) +
        ")",
    );
  } else if (p.requireFalseBlockerDrop && (best.falseBlockersPerPr > EPS || p.minFalseBlockerDrop > 0)) {
    const dropPassed =
      p.minFalseBlockerDrop > 0
        ? falseBlockerDrop >= p.minFalseBlockerDrop - EPS
        : falseBlockerDrop > EPS;
    if (!dropPassed) {
      reasons.push(
        "false blockers/PR failed to drop (" +
          best.falseBlockersPerPr.toFixed(4) +
          " -> " +
          candidate.falseBlockersPerPr.toFixed(4) +
          ", required drop > " +
          p.minFalseBlockerDrop.toFixed(4) +
          ")",
      );
    }
  }

  if (costSpikeRatio > p.maxCostSpikeRatio + EPS) {
    const pct = Number.isFinite(costSpikeRatio) ? (costSpikeRatio * 100).toFixed(1) + "%" : "infinite";
    reasons.push(
      "mean cost/PR spiked by " +
        pct +
        " ($" +
        best.meanCostPerPrUsd.toFixed(4) +
        " -> $" +
        candidate.meanCostPerPrUsd.toFixed(4) +
        ", limit +" +
        (p.maxCostSpikeRatio * 100).toFixed(0) +
        "%)",
    );
  }

  if (p95LatencySpikeRatio > p.maxP95LatencySpikeRatio + EPS) {
    const pct = Number.isFinite(p95LatencySpikeRatio) ? (p95LatencySpikeRatio * 100).toFixed(1) + "%" : "infinite";
    reasons.push(
      "p95 latency spiked by " +
        pct +
        " (" +
        best.p95LatencyMs.toFixed(1) +
        "ms -> " +
        candidate.p95LatencyMs.toFixed(1) +
        "ms, limit +" +
        (p.maxP95LatencySpikeRatio * 100).toFixed(0) +
        "%)",
    );
  }

  if (p.maxRegressiveFlips !== undefined) {
    if (candidate.trajectory === undefined) {
      reasons.push(
        "policy sets maxRegressiveFlips (" + p.maxRegressiveFlips + ") but candidate trajectory is missing",
      );
    } else if (candidate.trajectory.regressive_flips > p.maxRegressiveFlips) {
      reasons.push(
        "trajectory had " +
          candidate.trajectory.regressive_flips +
          " regressive flip(s), exceeding limit " +
          p.maxRegressiveFlips,
      );
    }
  }

  const deltas = {
    primaryImprovement,
    recallDelta,
    falseBlockersDelta,
    costSpikeRatio,
    p95LatencySpikeRatio,
  };

  if (reasons.length > 0) {
    return {
      action: "revert",
      reasons,
      deltas,
      ...(candidate.trajectory ? { trajectory: candidate.trajectory } : {}),
    };
  }
  return {
    action: "keep",
    reasons: ["all guardrails cleared: primary improved, recall held, false blockers reduced, cost and p95 latency within bounds"],
    deltas,
    ...(candidate.trajectory ? { trajectory: candidate.trajectory } : {}),
  };
}

export interface EvaluatedHillclimbStepInput {
  budget: OvernightBudgetState;
  stepBudget: StepBudgetRequest;
  usedUnitIds: readonly string[];
  holdoutLock: HoldoutSplitLock | HoldoutSplitResult;
  requireKnownDevUnits?: boolean;
  diffSummary: DiffSummary;
  diffPolicy: SingleKnobDiffOptions;
  /** Optional unified diff text screened pre-eval against forbiddenLiterals. */
  diffText?: string;
  /** Optional dev or held-out task literals forbidden from appearing in diffText. */
  forbiddenLiterals?: readonly string[];
  /** Optional multi-turn verification checkpoints scored and attached to the step result. */
  trajectoryCheckpoints?: readonly TrajectoryCheckpoint[];
  candidate: HillclimbMetrics;
  best: HillclimbMetrics;
  decisionPolicy?: HillclimbDecisionPolicy;
}

export interface EvaluatedHillclimbStepResult {
  budgetProjection: OvernightBudgetProjection;
  diff: SingleKnobDiffResult;
  decision: HillclimbDecision;
  trajectory?: TrajectoryScore;
}

/** Runs hill-climber gates in sequence: overnight cap, holdout lock, single-knob diff, optional diff-literal screen, and auto-revert decision. */
export function evaluateHillclimbStep(input: EvaluatedHillclimbStepInput): EvaluatedHillclimbStepResult {
  const budgetProjection = assertOvernightBudget(input.budget, input.stepBudget);
  assertHoldoutUntouched(input.usedUnitIds, input.holdoutLock, {
    requireKnownDevUnits: input.requireKnownDevUnits ?? true,
  });
  const diff = checkSingleKnobDiff(input.diffSummary, input.diffPolicy);
  if (input.forbiddenLiterals && input.forbiddenLiterals.length > 0) {
    if (typeof input.diffText !== "string") {
      throw new HillclimbGuardError(
        "forbiddenLiterals requires diffText to run the pre-eval literal leakage screen (fail-closed)",
      );
    }
    if (input.diffText.trim().length === 0 && diff.changedLines > 0) {
      throw new HillclimbGuardError(
        "diffText is empty while diffSummary reports " +
          diff.changedLines +
          " changed line(s); refusing to skip literal leakage screen",
      );
    }
    assertNoTaskLiteralLeakage(input.diffText, input.forbiddenLiterals);
  }
  const trajectory =
    input.trajectoryCheckpoints !== undefined
      ? scoreTrajectory(input.trajectoryCheckpoints)
      : input.candidate.trajectory;
  const candidate =
    trajectory !== undefined ? { ...input.candidate, trajectory } : input.candidate;
  const decision = decideHillclimbStep(candidate, input.best, input.decisionPolicy);
  return {
    budgetProjection,
    diff,
    decision,
    ...(trajectory ? { trajectory } : {}),
  };
}

// ---------------------------------------------------------------------------
// 5. Template policy loader and persistent overnight budget accounting
// ---------------------------------------------------------------------------

export interface GraderLockConfig {
  /** Path to the materialized grader lockfile produced by gstack-eval-plan verify-grader --materialize. */
  lock_path: string;
  /** Optional expected 64-hex manifest SHA-256 digest pinning the immutable lockfile. */
  expect_manifest_sha256?: string;
  /** Optional explicit read-only materialized directory path (defaults to lockfile materialized_dir). */
  materialized_dir?: string;
  /** Verify mutable source files still match locked hashes (--check-source). Defaults to true. */
  check_source?: boolean;
  /** Optional explicit path or command name for gstack-eval-plan. */
  verifier_bin?: string;
}

export interface GraderLockExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GraderLockExec = (argv: readonly string[], opts?: { cwd?: string }) => GraderLockExecResult;

export interface VerifiedGraderLock {
  status: "ok";
  lock_sha256: string;
  manifest_sha256: string;
  file_count: number;
  lock_path: string;
  materialized_dir: string | null;
}

export interface HillclimbTemplatePolicy {
  target: string;
  overnight_cap_usd: number;
  holdout_fraction: number;
  split_seed: string;
  grader_lock?: GraderLockConfig;
  single_knob: {
    max_files: number;
    max_changed_lines: number;
    allowed_paths: string[];
  };
  revert_policy: {
    primary_direction: "higher" | "lower";
    min_primary_improvement: number;
    max_recall_drop: number;
    require_false_blocker_drop: boolean;
    min_false_blocker_drop: number;
    max_cost_spike_ratio: number;
    max_p95_latency_spike_ratio: number;
    max_regressive_flips?: number;
  };
}

export function toSingleKnobOptions(policy: HillclimbTemplatePolicy): SingleKnobDiffOptions {
  return {
    maxFiles: policy.single_knob.max_files,
    maxChangedLines: policy.single_knob.max_changed_lines,
    allowedPaths: [...policy.single_knob.allowed_paths],
  };
}

export function toDecisionPolicy(policy: HillclimbTemplatePolicy): HillclimbDecisionPolicy {
  return {
    primaryDirection: policy.revert_policy.primary_direction,
    minPrimaryImprovement: policy.revert_policy.min_primary_improvement,
    maxRecallDrop: policy.revert_policy.max_recall_drop,
    requireFalseBlockerDrop: policy.revert_policy.require_false_blocker_drop,
    minFalseBlockerDrop: policy.revert_policy.min_false_blocker_drop,
    maxCostSpikeRatio: policy.revert_policy.max_cost_spike_ratio,
    maxP95LatencySpikeRatio: policy.revert_policy.max_p95_latency_spike_ratio,
    ...(policy.revert_policy.max_regressive_flips !== undefined
      ? { maxRegressiveFlips: policy.revert_policy.max_regressive_flips }
      : {}),
  };
}

/**
 * Validates and extracts the hillclimb policy block from a template JSON object fail-closed.
 * Refuses missing blocks, unfilled FILL: placeholders, caps above $150, invalid holdout fractions,
 * invalid single-knob limits/paths, and invalid auto-revert thresholds with E_HILLCLIMB_GUARD.
 */
export function parseHillclimbTemplate(raw: unknown): HillclimbTemplatePolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HillclimbGuardError("hillclimb template must be a JSON object");
  }
  const container = raw as Record<string, unknown>;
  const hc = (container.hillclimb ?? container) as Record<string, unknown>;
  if (!hc || typeof hc !== "object" || Array.isArray(hc)) {
    throw new HillclimbGuardError("template is missing its hillclimb policy block");
  }
  const target = hc.target;
  if (typeof target !== "string" || !target.trim() || target.includes("FILL:")) {
    throw new HillclimbGuardError("hillclimb.target must be a non-empty string with no FILL: placeholder");
  }
  const cap = hc.overnight_cap_usd;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0 || cap > DEFAULT_OVERNIGHT_CAP_USD) {
    throw new HillclimbGuardError(
      "hillclimb.overnight_cap_usd must be above $0 and at most $" + DEFAULT_OVERNIGHT_CAP_USD + ", got " + JSON.stringify(cap),
    );
  }
  const frac = hc.holdout_fraction;
  if (typeof frac !== "number" || !Number.isFinite(frac) || frac <= 0 || frac >= 1) {
    throw new HillclimbGuardError("hillclimb.holdout_fraction must be strictly between 0 and 1, got " + JSON.stringify(frac));
  }
  const splitSeed = hc.split_seed;
  if (typeof splitSeed !== "string" || !splitSeed.trim() || splitSeed.includes("FILL:")) {
    throw new HillclimbGuardError("hillclimb.split_seed must be filled with a private seed before execution");
  }
  const sk = hc.single_knob as Record<string, unknown> | undefined;
  if (!sk || typeof sk !== "object" || Array.isArray(sk)) {
    throw new HillclimbGuardError("hillclimb.single_knob block is required");
  }
  const maxFiles = sk.max_files;
  const maxLines = sk.max_changed_lines;
  const allowedPaths = sk.allowed_paths;
  if (!Number.isSafeInteger(maxFiles) || (maxFiles as number) < 1) {
    throw new HillclimbGuardError("hillclimb.single_knob.max_files must be a positive integer");
  }
  if (!Number.isSafeInteger(maxLines) || (maxLines as number) < 1) {
    throw new HillclimbGuardError("hillclimb.single_knob.max_changed_lines must be a positive integer");
  }
  if (
    !Array.isArray(allowedPaths) ||
    allowedPaths.length === 0 ||
    allowedPaths.some((p) => typeof p !== "string" || p.includes("FILL:") || !isSafeRepoRelativePath(p))
  ) {
    throw new HillclimbGuardError("hillclimb.single_knob.allowed_paths must contain safe relative paths with no FILL: placeholder");
  }
  const rp = hc.revert_policy as Record<string, unknown> | undefined;
  if (!rp || typeof rp !== "object" || Array.isArray(rp)) {
    throw new HillclimbGuardError("hillclimb.revert_policy block is required");
  }
  if (typeof rp.require_false_blocker_drop !== "boolean") {
    throw new HillclimbGuardError("hillclimb.revert_policy.require_false_blocker_drop must be a boolean");
  }
  const validatedRevert = validatePolicy({
    primaryDirection: rp.primary_direction as "higher" | "lower",
    minPrimaryImprovement: rp.min_primary_improvement as number,
    maxRecallDrop: rp.max_recall_drop as number,
    requireFalseBlockerDrop: rp.require_false_blocker_drop,
    minFalseBlockerDrop: rp.min_false_blocker_drop as number,
    maxCostSpikeRatio: rp.max_cost_spike_ratio as number,
    maxP95LatencySpikeRatio: rp.max_p95_latency_spike_ratio as number,
    ...(rp.max_regressive_flips !== undefined
      ? { maxRegressiveFlips: rp.max_regressive_flips as number }
      : {}),
  });
  const graderLock = hc.grader_lock !== undefined ? parseGraderLockConfig(hc.grader_lock) : undefined;

  return {
    target: target.trim(),
    overnight_cap_usd: cap,
    holdout_fraction: frac,
    split_seed: splitSeed,
    ...(graderLock ? { grader_lock: graderLock } : {}),
    single_knob: {
      max_files: maxFiles as number,
      max_changed_lines: maxLines as number,
      allowed_paths: [...(allowedPaths as string[])],
    },
    revert_policy: {
      primary_direction: validatedRevert.primaryDirection,
      min_primary_improvement: validatedRevert.minPrimaryImprovement,
      max_recall_drop: validatedRevert.maxRecallDrop,
      require_false_blocker_drop: validatedRevert.requireFalseBlockerDrop,
      min_false_blocker_drop: validatedRevert.minFalseBlockerDrop,
      max_cost_spike_ratio: validatedRevert.maxCostSpikeRatio,
      max_p95_latency_spike_ratio: validatedRevert.maxP95LatencySpikeRatio,
      ...(validatedRevert.maxRegressiveFlips !== undefined
        ? { max_regressive_flips: validatedRevert.maxRegressiveFlips }
        : {}),
    },
  };
}

/** Loads and validates a hillclimb template file from disk fail-closed. */
export function loadHillclimbTemplate(templatePath: string): HillclimbTemplatePolicy {
  const full = resolve(templatePath);
  if (!existsSync(full)) {
    throw new HillclimbGuardError("hillclimb template file not found: " + full);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (error) {
    throw new HillclimbGuardError("invalid JSON in hillclimb template " + full + ": " + (error as Error).message);
  }
  return parseHillclimbTemplate(parsed);
}

function validateBudgetState(state: OvernightBudgetState): void {
  if (
    typeof state.capUsd !== "number" ||
    !Number.isFinite(state.capUsd) ||
    state.capUsd <= 0 ||
    state.capUsd > DEFAULT_OVERNIGHT_CAP_USD
  ) {
    throw new HillclimbGuardError(
      "overnight budget capUsd must be above $0 and at most $" + DEFAULT_OVERNIGHT_CAP_USD,
    );
  }
  toMicros(state.capUsd, "capUsd");
  const spentMicros = toMicros(state.spentUsd, "spentUsd");
  const activeMicros = toMicros(state.activeReservedUsd, "activeReservedUsd");
  if (state.reservations !== undefined) {
    if (!state.reservations || typeof state.reservations !== "object" || Array.isArray(state.reservations)) {
      throw new HillclimbGuardError("persisted overnight budget reservations must be an object");
    }
    let sumMicros = 0;
    for (const [k, v] of Object.entries(state.reservations)) {
      sumMicros += toMicros(v, "reservation[" + k + "]");
    }
    if (sumMicros !== activeMicros) {
      throw new HillclimbGuardError("persisted overnight budget activeReservedUsd does not match reservations sum");
    }
  }
  if (state.settledSteps !== undefined) {
    if (!state.settledSteps || typeof state.settledSteps !== "object" || Array.isArray(state.settledSteps)) {
      throw new HillclimbGuardError("persisted overnight budget settledSteps must be an object");
    }
    let settledSumMicros = 0;
    for (const [k, v] of Object.entries(state.settledSteps)) {
      settledSumMicros += toMicros(v, "settledSteps[" + k + "]");
      if (state.reservations && Object.hasOwn(state.reservations, k)) {
        throw new HillclimbGuardError("step " + JSON.stringify(k) + " cannot be both active and settled");
      }
    }
    if (settledSumMicros > spentMicros) {
      throw new HillclimbGuardError("persisted overnight budget settledSteps sum exceeds spentUsd");
    }
  }
  if (state.holdoutLockSha256 !== undefined) {
    if (typeof state.holdoutLockSha256 !== "string" || !SHA256_HEX.test(state.holdoutLockSha256)) {
      throw new HillclimbGuardError("persisted overnight budget holdoutLockSha256 must be a valid sha256 hex digest");
    }
  }
  if (state.graderLockSha256 !== undefined) {
    if (typeof state.graderLockSha256 !== "string" || !SHA256_HEX.test(state.graderLockSha256)) {
      throw new GraderLockError("persisted overnight budget graderLockSha256 must be a valid sha256 hex digest");
    }
  }
}

/** Loads a persistent overnight budget ledger from disk, initializing a fresh one if absent. */
export function loadOvernightBudget(filePath: string, capUsd: number = DEFAULT_OVERNIGHT_CAP_USD): OvernightBudgetState {
  const full = resolve(filePath);
  const target = createOvernightBudget(capUsd);
  if (!existsSync(full)) return target;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (error) {
    throw new HillclimbGuardError("corrupt overnight budget file " + full + ": " + (error as Error).message);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HillclimbGuardError("invalid overnight budget object in " + full);
  }
  const state = parsed as OvernightBudgetState;
  validateBudgetState(state);
  if (toMicros(state.capUsd, "capUsd") > toMicros(capUsd, "requested capUsd")) {
    throw new HillclimbGuardError(
      "persisted overnight budget cap ($" +
        state.capUsd.toFixed(2) +
        ") exceeds requested policy cap ($" +
        capUsd.toFixed(2) +
        ")",
    );
  }
  return {
    capUsd: state.capUsd,
    spentUsd: state.spentUsd,
    activeReservedUsd: state.activeReservedUsd,
    reservations: { ...(state.reservations ?? {}) },
    settledSteps: { ...(state.settledSteps ?? {}) },
    ...(state.holdoutLockSha256 ? { holdoutLockSha256: state.holdoutLockSha256 } : {}),
    ...(state.graderLockSha256 ? { graderLockSha256: state.graderLockSha256 } : {}),
  };
}

/** Atomically persists an overnight budget state to disk. */
export function saveOvernightBudget(filePath: string, state: OvernightBudgetState): void {
  validateBudgetState(state);
  const full = resolve(filePath);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = full + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, full);
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

function isDeadOwnerPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  let parsed: { pid?: unknown };
  try {
    parsed = JSON.parse(trimmed) as { pid?: unknown };
  } catch {
    return true;
  }
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return true;
  try {
    process.kill(parsed.pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

interface BudgetLockHandle {
  lockPath: string;
  token: string;
  dev: number;
  ino: number;
}

function tryCreateBudgetLockFile(lockPath: string, token: string): BudgetLockHandle | null {
  const payload = JSON.stringify({ pid: process.pid, token, created_at: Date.now() }) + "\n";
  const tmp = lockPath + ".init." + process.pid + "." + token;
  let dev = -1;
  let ino = -1;
  try {
    const fd = openSync(tmp, "wx");
    try {
      writeFileSync(fd, payload, "utf8");
      const st = fstatSync(fd);
      dev = st.dev;
      ino = st.ino;
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, lockPath);
      return { lockPath, token, dev, ino };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return null;
      if (code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV") {
        try {
          const fd2 = openSync(lockPath, "wx");
          try {
            writeFileSync(fd2, payload, "utf8");
            const st2 = fstatSync(fd2);
            return { lockPath, token, dev: st2.dev, ino: st2.ino };
          } finally {
            closeSync(fd2);
          }
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw err2;
        }
      }
      throw err;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file already removed.
    }
  }
}

function releaseBudgetLockHandle(handle: BudgetLockHandle): void {
  try {
    const st = lstatSync(handle.lockPath);
    if (st.dev !== handle.dev || st.ino !== handle.ino) return;
    const raw = readFileSync(handle.lockPath, "utf8").trim();
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed.token !== handle.token) return;
    unlinkSync(handle.lockPath);
  } catch {
    // Lock file already removed or replaced.
  }
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
  try {
    const st1 = lstatSync(lockPath);
    if (Date.now() - st1.mtimeMs < staleMs) return false;
    const raw1 = readFileSync(lockPath, "utf8");
    if (!isDeadOwnerPayload(raw1)) return false;

    // Serialize stale-lock unlinks through a dedicated .reclaim mutex and verify (dev, ino, payload)
    // inside it so a 3-process race can never move, overwrite, or unlink a fresh live lock.
    const reclaimPath = lockPath + ".reclaim";
    const reclaimToken = randomBytes(12).toString("hex");
    let reclaimHandle = tryCreateBudgetLockFile(reclaimPath, reclaimToken);
    if (!reclaimHandle) {
      try {
        const rst = lstatSync(reclaimPath);
        if (Date.now() - rst.mtimeMs >= staleMs && isDeadOwnerPayload(readFileSync(reclaimPath, "utf8"))) {
          const rst2 = lstatSync(reclaimPath);
          if (rst2.dev === rst.dev && rst2.ino === rst.ino) {
            try {
              unlinkSync(reclaimPath);
            } catch {
              // Raced with another cleanup.
            }
          }
          reclaimHandle = tryCreateBudgetLockFile(reclaimPath, reclaimToken);
        }
      } catch {
        // Reclaim mutex vanished; caller will retry.
      }
      if (!reclaimHandle) return false;
    }

    try {
      const st2 = lstatSync(lockPath);
      if (st2.dev !== st1.dev || st2.ino !== st1.ino) return false;
      if (Date.now() - st2.mtimeMs < staleMs) return false;
      const raw2 = readFileSync(lockPath, "utf8");
      if (raw2 !== raw1 || !isDeadOwnerPayload(raw2)) return false;
      unlinkSync(lockPath);
      return true;
    } finally {
      releaseBudgetLockHandle(reclaimHandle);
    }
  } catch {
    return false;
  }
}

/**
 * Serializes read-modify-write updates to a persisted overnight budget file across concurrent
 * steps and processes via an atomic hard-link lockfile with ownership-token/inode-verified
 * release and mutex-serialized stale-lock reclaim.
 */
export function withBudgetLock<T>(
  filePath: string,
  fn: () => T,
  opts?: { timeoutMs?: number; staleMs?: number },
): T {
  const full = resolve(filePath);
  const lockPath = full + ".lock";
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const staleMs = opts?.staleMs ?? 30_000;
  mkdirSync(dirname(full), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let handle: BudgetLockHandle | null = null;
  while (!handle) {
    try {
      handle = tryCreateBudgetLockFile(lockPath, randomBytes(12).toString("hex"));
    } catch (error) {
      throw new HillclimbGuardError("failed acquiring overnight budget lock " + lockPath + ": " + (error as Error).message);
    }
    if (handle) break;
    if (tryReclaimStaleLock(lockPath, staleMs)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new HillclimbGuardError("timed out acquiring overnight budget lock " + lockPath);
    }
    sleepSync(10);
  }

  try {
    return fn();
  } finally {
    releaseBudgetLockHandle(handle);
  }
}

// ---------------------------------------------------------------------------
// 6. Immutable grader lock verification (gstack-eval-plan verify-grader, R152)
// ---------------------------------------------------------------------------

function safeCanonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Validates a GraderLockConfig object fail-closed (throws GraderLockError / E_GRADER_LOCK). */
export function parseGraderLockConfig(raw: unknown): GraderLockConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new GraderLockError("grader_lock must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.lock_path !== "string" || !obj.lock_path.trim() || obj.lock_path.includes("FILL:")) {
    throw new GraderLockError("grader_lock.lock_path must be a non-empty path with no FILL: placeholder");
  }
  const out: GraderLockConfig = { lock_path: obj.lock_path.trim() };
  if (obj.expect_manifest_sha256 !== undefined) {
    if (typeof obj.expect_manifest_sha256 !== "string" || !SHA256_HEX.test(obj.expect_manifest_sha256.trim().toLowerCase())) {
      throw new GraderLockError(
        "grader_lock.expect_manifest_sha256 must be a 64-character hex sha256 digest, got " +
          JSON.stringify(obj.expect_manifest_sha256),
      );
    }
    out.expect_manifest_sha256 = obj.expect_manifest_sha256.trim().toLowerCase();
  }
  if (obj.materialized_dir !== undefined) {
    if (typeof obj.materialized_dir !== "string" || !obj.materialized_dir.trim() || obj.materialized_dir.includes("FILL:")) {
      throw new GraderLockError("grader_lock.materialized_dir must be a non-empty path with no FILL: placeholder");
    }
    out.materialized_dir = obj.materialized_dir.trim();
  }
  if (obj.check_source !== undefined) {
    if (typeof obj.check_source !== "boolean") {
      throw new GraderLockError("grader_lock.check_source must be a boolean");
    }
    out.check_source = obj.check_source;
  }
  if (obj.verifier_bin !== undefined) {
    if (typeof obj.verifier_bin !== "string" || !obj.verifier_bin.trim() || obj.verifier_bin.includes("FILL:")) {
      throw new GraderLockError("grader_lock.verifier_bin must be a non-empty command or path with no FILL: placeholder");
    }
    out.verifier_bin = obj.verifier_bin.trim();
  }
  return out;
}

/** Merges policy-level and call-level grader lock configs fail-closed (never allows conflicts or weakening). */
export function mergeGraderLockConfig(
  policyLock: GraderLockConfig | undefined,
  overrideLock: GraderLockConfig | undefined,
  cwd: string = process.cwd(),
): GraderLockConfig | undefined {
  if (!policyLock && !overrideLock) return undefined;
  const p = policyLock ? parseGraderLockConfig(policyLock) : undefined;
  const o = overrideLock ? parseGraderLockConfig(overrideLock) : undefined;
  if (!p) return o;
  if (!o) return p;

  if (safeCanonicalPath(resolve(cwd, p.lock_path)) !== safeCanonicalPath(resolve(cwd, o.lock_path))) {
    throw new GraderLockError(
      "grader lock_path conflict: policy pins " + p.lock_path + ", call passed " + o.lock_path,
    );
  }
  if (p.expect_manifest_sha256 && o.expect_manifest_sha256 && p.expect_manifest_sha256 !== o.expect_manifest_sha256) {
    throw new GraderLockError(
      "grader lock expect_manifest_sha256 conflict: policy pins " +
        p.expect_manifest_sha256 +
        ", call passed " +
        o.expect_manifest_sha256,
    );
  }
  if (
    p.materialized_dir &&
    o.materialized_dir &&
    safeCanonicalPath(resolve(cwd, p.materialized_dir)) !== safeCanonicalPath(resolve(cwd, o.materialized_dir))
  ) {
    throw new GraderLockError(
      "grader lock materialized_dir conflict: policy pins " + p.materialized_dir + ", call passed " + o.materialized_dir,
    );
  }
  const canonicalVerifierBin = (bin: string): string =>
    bin.includes("/") || bin.includes("\\") ? safeCanonicalPath(resolve(cwd, bin)) : bin;
  if (p.verifier_bin && o.verifier_bin && canonicalVerifierBin(p.verifier_bin) !== canonicalVerifierBin(o.verifier_bin)) {
    throw new GraderLockError(
      "grader lock verifier_bin conflict: policy pins " + p.verifier_bin + ", call passed " + o.verifier_bin,
    );
  }
  const policyCheckSource = p.check_source ?? true;
  if (policyCheckSource && o.check_source === false) {
    throw new GraderLockError("grader lock call override cannot weaken policy check_source from true to false");
  }
  return {
    lock_path: p.lock_path,
    ...(p.expect_manifest_sha256 ?? o.expect_manifest_sha256
      ? { expect_manifest_sha256: p.expect_manifest_sha256 ?? o.expect_manifest_sha256 }
      : {}),
    ...(p.materialized_dir ?? o.materialized_dir
      ? { materialized_dir: p.materialized_dir ?? o.materialized_dir }
      : {}),
    check_source: o.check_source ?? policyCheckSource,
    ...(p.verifier_bin ?? o.verifier_bin ? { verifier_bin: p.verifier_bin ?? o.verifier_bin } : {}),
  };
}

/** Resolves the gstack-eval-plan verifier binary path without requiring PATH mutation on standard gstack installs. */
export function resolveGraderVerifierBin(explicit?: string, cwd: string = process.cwd()): string {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed || trimmed.includes("FILL:")) {
      throw new GraderLockError("grader_lock.verifier_bin must be a non-empty command or path with no FILL: placeholder");
    }
    return trimmed.includes("/") || trimmed.includes("\\") ? resolve(cwd, trimmed) : trimmed;
  }
  const candidates = [
    join(homedir(), ".local", "share", "gstack", "bin", "gstack-eval-plan"),
    join(homedir(), ".claude", "skills", "gstack", "bin", "gstack-eval-plan"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "gstack-eval-plan";
}

function defaultGraderLockExec(argv: readonly string[], opts?: { cwd?: string }): GraderLockExecResult {
  const [cmd, ...args] = argv;
  if (!cmd) throw new GraderLockError("verifier argv is empty");
  const res = spawnSync(cmd, args, {
    cwd: opts?.cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) {
    throw new GraderLockError(
      "failed to execute grader lock verifier " + JSON.stringify(cmd) + ": " + res.error.message,
    );
  }
  if (res.signal) {
    throw new GraderLockError("grader lock verifier terminated by signal " + res.signal);
  }
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function formatGraderViolations(parsed: Record<string, unknown>): string {
  const violations = parsed.violations;
  if (!Array.isArray(violations) || violations.length === 0) return "";
  return violations
    .slice(0, 5)
    .map((v) => {
      if (!v || typeof v !== "object") return String(v);
      const rec = v as Record<string, unknown>;
      return String(rec.kind ?? "violation") + "(" + String(rec.path ?? "?") + "): " + String(rec.detail ?? "");
    })
    .join("; ");
}

/**
 * Verifies the immutable grader lock via gstack-eval-plan verify-grader (--lock ... --check-source --json).
 * Accepts exit 0 JSON carrying status: "ok", a valid 64-hex lock_sha256/manifest_sha256, and file_count >= 1;
 * fails closed with GraderLockError (E_GRADER_LOCK) on missing, tampered, drifted, or malformed output.
 */
export function verifyGraderLock(
  config: GraderLockConfig,
  opts?: { exec?: GraderLockExec; cwd?: string },
): VerifiedGraderLock {
  const validated = parseGraderLockConfig(config);
  const cwd = opts?.cwd ?? process.cwd();
  const lockPath = resolve(cwd, validated.lock_path);
  const bin = resolveGraderVerifierBin(validated.verifier_bin, cwd);
  const argv: string[] = [bin, "verify-grader", "--lock", lockPath];
  const expectedMatDir = validated.materialized_dir ? resolve(cwd, validated.materialized_dir) : undefined;
  if (expectedMatDir) {
    argv.push("--materialized", expectedMatDir);
  }
  if (validated.expect_manifest_sha256) {
    argv.push("--expect-manifest", validated.expect_manifest_sha256);
  }
  if (validated.check_source ?? true) {
    argv.push("--check-source");
  }
  argv.push("--json");

  const run = opts?.exec ?? defaultGraderLockExec;
  let res: GraderLockExecResult;
  try {
    res = run(argv, { cwd });
  } catch (err) {
    if (err instanceof GraderLockError) throw err;
    throw new GraderLockError("grader lock verifier threw: " + ((err as Error)?.message ?? String(err)));
  }

  const rawStdout = (res.stdout ?? "").trim();
  let parsed: Record<string, unknown> | null = null;
  if (rawStdout) {
    try {
      const candidate = JSON.parse(rawStdout);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  if (res.exitCode !== 0) {
    const status = parsed && typeof parsed.status === "string" ? parsed.status : "exit_" + res.exitCode;
    const violationText = parsed ? formatGraderViolations(parsed) : "";
    const detail = violationText || (res.stderr ?? "").trim() || rawStdout || "verifier exited " + res.exitCode;
    throw new GraderLockError("grader lock verification failed (" + status + "): " + detail);
  }

  if (!parsed) {
    throw new GraderLockError("grader lock verifier returned non-JSON stdout: " + rawStdout.slice(0, 200));
  }
  if (parsed.ok === false || parsed.status !== "ok") {
    const violationText = formatGraderViolations(parsed);
    throw new GraderLockError(
      "grader lock verification did not report status ok (got " +
        JSON.stringify(parsed.status) +
        ")" +
        (violationText ? ": " + violationText : ""),
    );
  }
  if (Array.isArray(parsed.violations) && parsed.violations.length > 0) {
    throw new GraderLockError("grader lock verification reported violations: " + formatGraderViolations(parsed));
  }

  const rawLockSha = parsed.lock_sha256;
  const rawManifestSha = parsed.manifest_sha256;
  let normLockSha: string | null = null;
  let normManifestSha: string | null = null;
  if (rawLockSha !== undefined && rawLockSha !== null) {
    if (typeof rawLockSha !== "string" || !SHA256_HEX.test(rawLockSha.toLowerCase())) {
      throw new GraderLockError("grader lock verifier returned invalid lock_sha256: " + JSON.stringify(rawLockSha));
    }
    normLockSha = rawLockSha.toLowerCase();
  }
  if (rawManifestSha !== undefined && rawManifestSha !== null) {
    if (typeof rawManifestSha !== "string" || !SHA256_HEX.test(rawManifestSha.toLowerCase())) {
      throw new GraderLockError(
        "grader lock verifier returned invalid manifest_sha256: " + JSON.stringify(rawManifestSha),
      );
    }
    normManifestSha = rawManifestSha.toLowerCase();
  }
  if (normLockSha && normManifestSha && normLockSha !== normManifestSha) {
    throw new GraderLockError(
      "grader lock verifier returned conflicting lock_sha256 (" +
        normLockSha +
        ") and manifest_sha256 (" +
        normManifestSha +
        ")",
    );
  }
  const digest = normLockSha ?? normManifestSha;
  if (!digest) {
    throw new GraderLockError("grader lock verifier output is missing lock_sha256 / manifest_sha256");
  }
  if (validated.expect_manifest_sha256 && digest !== validated.expect_manifest_sha256) {
    throw new GraderLockError(
      "grader lock manifest digest " + digest + " does not match expected " + validated.expect_manifest_sha256,
    );
  }

  const fileCount = parsed.file_count;
  if (typeof fileCount !== "number" || !Number.isSafeInteger(fileCount) || fileCount < 1) {
    throw new GraderLockError(
      "grader lock verifier returned invalid file_count (must be integer >= 1): " + JSON.stringify(fileCount),
    );
  }

  const reportedMatDir = parsed.materialized_dir;
  if (reportedMatDir !== undefined && reportedMatDir !== null && typeof reportedMatDir !== "string") {
    throw new GraderLockError("grader lock verifier returned non-string materialized_dir");
  }
  if (
    expectedMatDir &&
    typeof reportedMatDir === "string" &&
    safeCanonicalPath(resolve(cwd, reportedMatDir)) !== safeCanonicalPath(expectedMatDir)
  ) {
    throw new GraderLockError(
      "grader lock materialized_dir mismatch: expected " + expectedMatDir + ", verifier reported " + reportedMatDir,
    );
  }

  return {
    status: "ok",
    lock_sha256: digest,
    manifest_sha256: digest,
    file_count: fileCount,
    lock_path: lockPath,
    materialized_dir: typeof reportedMatDir === "string" ? reportedMatDir : (expectedMatDir ?? null),
  };
}

export interface BoundLockedGrader {
  grader: Extract<GraderConfig, { kind: "command" }>;
  scriptRelPosix: string;
  materializedScript: string;
  expectedSha256: string;
  lockSha256: string;
  verifyBeforeGrade: () => void;
}

interface ParsedLockedFileEntry {
  path: string;
  sha256: string;
  bytes: number;
  mode: "0444" | "0555";
}

export function computeGraderManifestDigest(files: readonly ParsedLockedFileEntry[]): string {
  const body = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => JSON.stringify([f.path, f.sha256, f.bytes, f.mode]))
    .join("\n");
  return sha256Hex(body);
}

function resolveRelPosixInsideRoot(rootDir: string, targetAbs: string): string | null {
  const resolvedRoot = resolve(rootDir);
  const rel = relative(resolvedRoot, targetAbs).replaceAll("\\", "/");
  if (!rel || rel === "." || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return null;
  if (existsSync(targetAbs)) {
    const canonRoot = safeCanonicalPath(resolvedRoot);
    const canonTarget = safeCanonicalPath(targetAbs);
    const canonRel = relative(canonRoot, canonTarget).replaceAll("\\", "/");
    if (!canonRel || canonRel === "." || canonRel.startsWith("../") || canonRel === ".." || isAbsolute(canonRel)) {
      return null;
    }
  }
  return rel;
}

/**
 * Binds a configured command grader to its verified read-only materialized snapshot entry inside
 * a gstack-eval-plan grader lock manifest, returning a rewritten command grader whose argv executes
 * the immutable materialized copy instead of the mutable working-tree script.
 * Fails closed with GraderLockError (E_GRADER_LOCK) if the grader is native, uncovered, mismatched,
 * symlinked, writable, or tampered.
 */
export function bindLockedCommandGrader(
  grader: GraderConfig,
  verification: VerifiedGraderLock,
  cwd: string = process.cwd(),
): BoundLockedGrader {
  if (grader.kind !== "command") {
    throw new GraderLockError(
      "grader_lock requires a command grader covered by the lock manifest; loop configures native grader " + grader.id,
    );
  }
  const script = graderScript(grader.argv);
  if (!script) {
    throw new GraderLockError(
      "command grader " + grader.id + " argv " + JSON.stringify(grader.argv) + " names no lockable script",
    );
  }
  const scriptIndex = GRADER_RUNTIMES.includes(basename(grader.argv[0] ?? "")) ? 1 : 0;

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(verification.lock_path, "utf8"));
  } catch (err) {
    throw new GraderLockError(
      "failed to read grader lock manifest " + verification.lock_path + ": " + ((err as Error)?.message ?? String(err)),
    );
  }
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    throw new GraderLockError("grader lock manifest " + verification.lock_path + " must be a JSON object");
  }
  const manifest = rawManifest as Record<string, unknown>;
  if (manifest.schema_version !== 1 || manifest.kind !== "gstack-eval-grader-lock") {
    throw new GraderLockError(
      "grader lock manifest " + verification.lock_path + " is not a schema_version 1 gstack-eval-grader-lock",
    );
  }
  if (typeof manifest.manifest_sha256 !== "string" || !SHA256_HEX.test(manifest.manifest_sha256.toLowerCase())) {
    throw new GraderLockError("grader lock manifest " + verification.lock_path + " has invalid manifest_sha256");
  }
  const manifestDigest = manifest.manifest_sha256.toLowerCase();
  if (manifestDigest !== verification.lock_sha256) {
    throw new GraderLockError(
      "grader lock manifest digest " +
        manifestDigest +
        " does not match verified digest " +
        verification.lock_sha256,
    );
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new GraderLockError("grader lock manifest " + verification.lock_path + " lists no locked files");
  }
  const lockedFiles: ParsedLockedFileEntry[] = [];
  for (const item of manifest.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new GraderLockError("grader lock manifest " + verification.lock_path + " contains a malformed file entry");
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.path !== "string" ||
      !rec.path ||
      rec.path.startsWith("/") ||
      rec.path.includes("\\") ||
      rec.path.split("/").some((seg) => !seg || seg === "." || seg === "..")
    ) {
      throw new GraderLockError("grader lock manifest has invalid locked file path: " + JSON.stringify(rec.path));
    }
    if (typeof rec.sha256 !== "string" || !SHA256_HEX.test(rec.sha256.toLowerCase())) {
      throw new GraderLockError("grader lock manifest has invalid file sha256 for " + rec.path);
    }
    if (typeof rec.bytes !== "number" || !Number.isSafeInteger(rec.bytes) || rec.bytes < 0) {
      throw new GraderLockError("grader lock manifest has invalid file bytes for " + rec.path);
    }
    if (rec.mode !== "0444" && rec.mode !== "0555") {
      throw new GraderLockError("grader lock manifest has invalid file mode for " + rec.path);
    }
    lockedFiles.push({
      path: rec.path,
      sha256: rec.sha256.toLowerCase(),
      bytes: rec.bytes,
      mode: rec.mode,
    });
  }
  const recomputedDigest = computeGraderManifestDigest(lockedFiles);
  if (recomputedDigest !== verification.lock_sha256) {
    throw new GraderLockError(
      "grader lock manifest file list hashes to " +
        recomputedDigest +
        ", which does not match verified digest " +
        verification.lock_sha256,
    );
  }

  const manifestMatDir =
    typeof manifest.materialized_dir === "string" && manifest.materialized_dir.trim()
      ? resolve(dirname(verification.lock_path), manifest.materialized_dir.trim())
      : null;
  const verifiedMatDir = verification.materialized_dir ? resolve(cwd, verification.materialized_dir) : null;
  if (verifiedMatDir && manifestMatDir && safeCanonicalPath(verifiedMatDir) !== safeCanonicalPath(manifestMatDir)) {
    throw new GraderLockError(
      "grader lock materialized_dir conflict between verification (" +
        verifiedMatDir +
        ") and manifest (" +
        manifestMatDir +
        ")",
    );
  }
  const materializedDir = verifiedMatDir ?? manifestMatDir;
  if (!materializedDir) {
    throw new GraderLockError("grader lock does not specify a materialized_dir to execute");
  }

  const lockedByPath = new Map<string, ParsedLockedFileEntry>();
  for (const entry of lockedFiles) {
    if (lockedByPath.has(entry.path)) {
      throw new GraderLockError("grader lock manifest contains duplicate file path: " + entry.path);
    }
    lockedByPath.set(entry.path, entry);
  }

  const scriptAbs = resolve(cwd, script);
  const manifestRoot =
    typeof manifest.root === "string" && manifest.root.trim() ? resolve(cwd, manifest.root.trim()) : null;
  const scriptRelPosix = manifestRoot
    ? resolveRelPosixInsideRoot(manifestRoot, scriptAbs)
    : resolveRelPosixInsideRoot(cwd, scriptAbs);
  if (!scriptRelPosix) {
    throw new GraderLockError(
      "configured command grader script " + JSON.stringify(script) + " resolves outside the locked root",
    );
  }

  const lockedEntry = lockedByPath.get(scriptRelPosix);
  if (!lockedEntry) {
    throw new GraderLockError(
      "grader lock manifest " +
        verification.lock_path +
        " does not cover configured command grader script " +
        JSON.stringify(scriptRelPosix),
    );
  }
  if (lockedEntry.sha256 !== grader.sha256.toLowerCase()) {
    throw new GraderLockError(
      "grader lock manifest sha256 for " +
        JSON.stringify(scriptRelPosix) +
        " (" +
        lockedEntry.sha256 +
        ") does not match loop grader.sha256 (" +
        grader.sha256 +
        ")",
    );
  }

  const segments = scriptRelPosix.split("/");
  const materializedScript = join(materializedDir, ...segments);
  const expectedSha256 = lockedEntry.sha256;

  const verifyBeforeGrade = (): void => {
    let dirStat;
    try {
      dirStat = lstatSync(materializedDir);
    } catch {
      throw new GraderLockError("materialized grader directory is missing: " + materializedDir);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new GraderLockError("materialized grader directory must be a real directory (not a symlink): " + materializedDir);
    }
    if (process.platform !== "win32" && (dirStat.mode & 0o222) !== 0) {
      throw new GraderLockError("materialized grader directory is writable (expected read-only): " + materializedDir);
    }

    const observedFiles: ParsedLockedFileEntry[] = [];
    const visited = new Set<string>();
    const walk = (absDir: string, relPrefix: string): void => {
      const names = readdirSync(absDir).sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        const abs = join(absDir, name);
        const rel = relPrefix ? relPrefix + "/" + name : name;
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          throw new GraderLockError("materialized grader snapshot contains an unexpected symlink: " + rel);
        }
        if (st.isDirectory()) {
          if (process.platform !== "win32" && (st.mode & 0o222) !== 0) {
            throw new GraderLockError("materialized grader directory is writable: " + rel);
          }
          walk(abs, rel);
          continue;
        }
        if (!st.isFile()) {
          throw new GraderLockError("materialized grader snapshot contains an unexpected entry: " + rel);
        }
        const expected = lockedByPath.get(rel);
        if (!expected) {
          throw new GraderLockError("materialized grader snapshot contains an unlisted file: " + rel);
        }
        if (process.platform !== "win32") {
          if ((st.mode & 0o222) !== 0) {
            throw new GraderLockError("materialized grader file is writable: " + rel);
          }
          const actualMode = (st.mode & 0o777).toString(8).padStart(4, "0");
          if (actualMode !== expected.mode) {
            throw new GraderLockError(
              "materialized grader file " + rel + " mode " + actualMode + " does not match locked mode " + expected.mode,
            );
          }
        }
        if (st.size !== expected.bytes) {
          throw new GraderLockError(
            "materialized grader file " + rel + " size " + st.size + " does not match locked size " + expected.bytes,
          );
        }
        const actualSha = createHash("sha256").update(readFileSync(abs)).digest("hex");
        if (actualSha !== expected.sha256) {
          throw new GraderLockError(
            "materialized grader file " + rel + " sha256 " + actualSha + " does not match locked sha256 " + expected.sha256,
          );
        }
        visited.add(rel);
        observedFiles.push({
          path: rel,
          sha256: actualSha,
          bytes: st.size,
          mode: expected.mode,
        });
      }
    };
    walk(materializedDir, "");

    for (const entry of lockedFiles) {
      if (!visited.has(entry.path)) {
        throw new GraderLockError("materialized grader file is missing: " + entry.path);
      }
    }
    const observedDigest = computeGraderManifestDigest(observedFiles);
    if (observedDigest !== verification.lock_sha256) {
      throw new GraderLockError(
        "materialized grader snapshot digest " +
          observedDigest +
          " does not match verified digest " +
          verification.lock_sha256,
      );
    }
  };

  verifyBeforeGrade();

  const boundArgv = [...grader.argv];
  boundArgv[scriptIndex] = materializedScript;
  return {
    grader: { ...grader, argv: boundArgv },
    scriptRelPosix,
    materializedScript,
    expectedSha256,
    lockSha256: verification.lock_sha256,
    verifyBeforeGrade,
  };
}

export interface GuardedHillclimbStepInput {
  budgetPath: string;
  stepId: string;
  stepBudget: StepBudgetRequest;
  templatePolicy: HillclimbTemplatePolicy;
  usedUnitIds: readonly string[];
  holdoutLock: HoldoutSplitLock | HoldoutSplitResult;
  requireKnownDevUnits?: boolean;
  diffSummary: DiffSummary;
  /** Optional unified diff text screened pre-eval against forbiddenLiterals before spending. */
  diffText?: string;
  /** Optional dev or held-out task literals forbidden from appearing in diffText. */
  forbiddenLiterals?: readonly string[];
  best: HillclimbMetrics;
  /** Optional immutable grader lock configuration (merges fail-closed with templatePolicy.grader_lock). */
  graderLock?: GraderLockConfig;
  /** Optional verifier runner override for keyless tests (defaults to spawning gstack-eval-plan). */
  graderLockExec?: GraderLockExec;
  /** Optional working directory for resolving relative grader lock paths (defaults to process.cwd()). */
  graderLockCwd?: string;
  /** Optional hook run immediately after verifyGraderLock succeeds and before budget reservation (e.g. bind materialized grader). */
  onGraderLockVerified?: (verified: VerifiedGraderLock) => void;
  /** Execution target; when "ubicloud" or budget >= $100, the pre-fleet gate runs before reservation/execution. */
  execution?: "docker" | "ubicloud";
  /** Optional explicit budget cap in USD (combined with templatePolicy.overnight_cap_usd and stepBudget). */
  budgetCapUsd?: number;
  /** Required providers for Check B (inferred from models when omitted; fails closed if both are absent). */
  providers?: readonly PreflightProvider[];
  /** Optional model ids used to infer providers, probe models, and pins. */
  models?: readonly (string | { id: string; host?: string })[];
  /** Optional explicit per-provider probe model overrides. */
  probeModels?: Partial<Record<PreflightProvider, string>>;
  /** Optional explicit per-provider OpenRouter pin overrides. */
  providerPins?: Partial<Record<PreflightProvider, string>>;
  /** Optional paired per-route probe targets (preserves multi-model/pin combinations per provider). */
  preflightTargets?: readonly PreflightTarget[];
  /** Optional environment map for provider key lookup (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Injectable fetch for deterministic keyless tests (never a bypass). */
  preflightFetch?: FetchLike;
  /** Injectable selftest runner for deterministic keyless tests (never a bypass). */
  preflightSelftest?: SelftestRunner;
  /** In-process proof minted by an outer runPreflightGate() call to prevent duplicate live probes. */
  preflightProof?: PreflightGateProof | null;
  /** Optional Stage-0 transcript audit receipt validated before spending when provided or required. */
  transcriptAudit?: unknown;
  /** Optional flag requiring a valid Stage-0 transcript audit receipt before spending. */
  requireTranscriptAudit?: boolean;
  /** Optional callback invoked immediately after the pre-fleet gate passes. */
  onPreflightGatePassed?: (report: PreflightGateReport) => void;
  execute: () =>
    | Promise<{ candidate: HillclimbMetrics; actualUsd: number; trajectoryCheckpoints?: readonly TrajectoryCheckpoint[] }>
    | { candidate: HillclimbMetrics; actualUsd: number; trajectoryCheckpoints?: readonly TrajectoryCheckpoint[] };
}

export interface GuardedHillclimbStepResult {
  budget: OvernightBudgetState;
  diff: SingleKnobDiffResult;
  decision: HillclimbDecision;
  trajectory?: TrajectoryScore;
  graderLock?: VerifiedGraderLock;
  preflightGate?: PreflightGateReport;
}

/**
 * Executes one hill-climbing step under full persistent enforcement of a validated HillclimbTemplatePolicy:
 * checks holdout lock, single-knob diff, and optional immutable grader lock (verify-grader --check-source),
 * reserves reserve-inclusive worst-case spend on disk under an exclusive lockfile BEFORE calling execute(),
 * re-loads and settles metered spend on disk under the lockfile after execution (persisting actual spend even
 * on overrun before throwing E_HILLCLIMB_GUARD), and applies multi-metric auto-revert. If execute() throws,
 * the reservation stays persisted fail-closed until reconciled.
 */
export async function runGuardedHillclimbStep(input: GuardedHillclimbStepInput): Promise<GuardedHillclimbStepResult> {
  const lock: HoldoutSplitLock = "lock" in input.holdoutLock ? input.holdoutLock.lock : input.holdoutLock;
  assertHoldoutUntouched(input.usedUnitIds, lock, {
    requireKnownDevUnits: input.requireKnownDevUnits ?? true,
  });
  const expectedSeedSha = sha256Hex(input.templatePolicy.split_seed);
  if (lock.seed_sha256 !== expectedSeedSha) {
    throw new HillclimbGuardError("holdout lock seed_sha256 does not match templatePolicy.split_seed");
  }
  if (Math.abs(lock.holdout_fraction - input.templatePolicy.holdout_fraction) > EPS) {
    throw new HillclimbGuardError(
      "holdout lock fraction (" +
        lock.holdout_fraction +
        ") does not match templatePolicy.holdout_fraction (" +
        input.templatePolicy.holdout_fraction +
        ")",
    );
  }
  const diff = checkSingleKnobDiff(input.diffSummary, toSingleKnobOptions(input.templatePolicy));
  if (input.forbiddenLiterals && input.forbiddenLiterals.length > 0) {
    if (typeof input.diffText !== "string") {
      throw new HillclimbGuardError(
        "forbiddenLiterals requires diffText to run the pre-eval literal leakage screen (fail-closed)",
      );
    }
    if (input.diffText.trim().length === 0 && diff.changedLines > 0) {
      throw new HillclimbGuardError(
        "diffText is empty while diffSummary reports " +
          diff.changedLines +
          " changed line(s); refusing to skip literal leakage screen",
      );
    }
    assertNoTaskLiteralLeakage(input.diffText, input.forbiddenLiterals);
  }

  const graderLockCwd = input.graderLockCwd ?? process.cwd();
  const effectiveGraderLock = mergeGraderLockConfig(input.templatePolicy.grader_lock, input.graderLock, graderLockCwd);
  const verifiedGraderLock = effectiveGraderLock
    ? verifyGraderLock(effectiveGraderLock, { exec: input.graderLockExec, cwd: graderLockCwd })
    : undefined;
  if (verifiedGraderLock) {
    input.onGraderLockVerified?.(verifiedGraderLock);
  }

  const effectiveBudgetCapUsd = Math.max(
    input.templatePolicy.overnight_cap_usd,
    input.budgetCapUsd ?? 0,
    input.stepBudget.worstCaseUsd + (input.stepBudget.reserveUsd ?? 0),
  );
  if (input.transcriptAudit !== undefined || input.requireTranscriptAudit === true) {
    const auditCheck =
      input.requireTranscriptAudit === true
        ? checkTranscriptAuditReceipt(input.transcriptAudit)
        : checkTranscriptAuditReceipt(input.transcriptAudit, {
            plannedSpendUsd: effectiveBudgetCapUsd,
          });
    if (!auditCheck.ok) {
      const reason = "Stage-0 transcript audit failed: " + auditCheck.reasons.join("; ");
      throw new PreflightGateError("E_PREFLIGHT_GATE", reason, {
        ok: false,
        code: "E_PREFLIGHT_GATE",
        reason,
        selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
        providers: null,
        proof: null,
        transcriptAudit: auditCheck,
        durationMs: 0,
      });
    }
  }
  let preflightGate: PreflightGateReport | undefined;
  if (shouldEnforcePreflightGate({ execution: input.execution, budgetCapUsd: effectiveBudgetCapUsd })) {
    const inferred =
      input.models && input.models.length > 0 ? resolvePreflightTargets(input.models) : null;
    const providers =
      input.providers && input.providers.length > 0
        ? [...input.providers]
        : inferred && inferred.providers.length > 0
          ? inferred.providers
          : null;
    if (!providers || providers.length === 0) {
      const reason =
        "runGuardedHillclimbStep requires explicit providers or models when pre-fleet gate applies (fail-closed; no default provider)";
      throw new PreflightGateError("E_PREFLIGHT_GATE", reason, {
        ok: false,
        code: "E_PREFLIGHT_GATE",
        reason,
        selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
        providers: null,
        proof: null,
        durationMs: 0,
      });
    }
    const targets = input.preflightTargets
      ? [...input.preflightTargets]
      : inferred?.targets.map((t) => {
          const modelOver = input.probeModels?.[t.provider]?.trim();
          const pinOver = input.providerPins?.[t.provider]?.trim();
          if (!modelOver && !pinOver) return t;
          const nextModel = modelOver || t.model;
          const modelChanged = Boolean(modelOver && modelOver !== t.model);
          const nextPin = pinOver ?? (modelChanged ? undefined : t.providerPin);
          return {
            ...t,
            model: nextModel,
            providerPin: nextPin,
            ...(modelChanged ? { providerRouting: undefined } : {}),
          };
        });
    preflightGate = await assertPreflightGate({
      providers,
      ...(targets && targets.length > 0 ? { targets } : {}),
      models: { ...(inferred?.models ?? {}), ...(input.probeModels ?? {}) },
      providerPins: { ...(inferred?.providerPins ?? {}), ...(input.providerPins ?? {}) },
      env: input.env,
      fetchImpl: input.preflightFetch,
      selftest: input.preflightSelftest,
      proof: input.preflightProof,
    });
    input.onPreflightGatePassed?.(preflightGate);
  }

  withBudgetLock(input.budgetPath, () => {
    const loaded = loadOvernightBudget(input.budgetPath, input.templatePolicy.overnight_cap_usd);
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
    const reserved = reserveOvernightStep(pinned, input.stepId, input.stepBudget);
    saveOvernightBudget(input.budgetPath, reserved);
  });

  const outcome = await input.execute();

  let overrunMessage: string | null = null;
  const settled = withBudgetLock(input.budgetPath, () => {
    const current = loadOvernightBudget(input.budgetPath, input.templatePolicy.overnight_cap_usd);
    const next = settleOvernightStep(current, input.stepId, outcome.actualUsd, { allowOverrun: true });
    saveOvernightBudget(input.budgetPath, next);
    const capMicros = toMicros(next.capUsd, "capUsd");
    const totalMicros =
      toMicros(next.spentUsd, "spentUsd") + toMicros(next.activeReservedUsd, "activeReservedUsd");
    if (totalMicros > capMicros) {
      overrunMessage =
        "settled overnight spend plus remaining reservations ($" +
        fromMicros(totalMicros).toFixed(2) +
        ") exceeded the $" +
        fromMicros(capMicros).toFixed(2) +
        " overnight cap (recorded on disk; further steps blocked)";
    }
    return next;
  });

  if (overrunMessage) {
    throw new HillclimbGuardError(overrunMessage);
  }

  const trajectory =
    outcome.trajectoryCheckpoints !== undefined
      ? scoreTrajectory(outcome.trajectoryCheckpoints)
      : outcome.candidate.trajectory;
  const candidateWithTrajectory =
    trajectory !== undefined ? { ...outcome.candidate, trajectory } : outcome.candidate;
  const decision = decideHillclimbStep(candidateWithTrajectory, input.best, toDecisionPolicy(input.templatePolicy));
  return {
    budget: settled,
    diff,
    decision,
    ...(trajectory ? { trajectory } : {}),
    ...(verifiedGraderLock ? { graderLock: verifiedGraderLock } : {}),
    ...(preflightGate ? { preflightGate } : {}),
  };
}
