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
import { createHash } from "node:crypto";
import { canonical } from "../trial/cache.ts";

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
  return { capUsd, spentUsd: 0, activeReservedUsd: 0, reservations: {} };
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
  if (Object.hasOwn(existing, stepId)) {
    throw new HillclimbGuardError("duplicate active reservation for step " + JSON.stringify(stepId));
  }
  assertOvernightBudget(budget, nextStep);
  const reserveMicros = toMicros(nextStep.worstCaseUsd, "worstCaseUsd") + toMicros(nextStep.reserveUsd ?? 0, "reserveUsd");
  const newActiveMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd") + reserveMicros;
  return {
    capUsd: budget.capUsd,
    spentUsd: budget.spentUsd,
    activeReservedUsd: fromMicros(newActiveMicros),
    reservations: { ...existing, [stepId]: fromMicros(reserveMicros) },
  };
}

/** Settles a previously reserved step with its actual metered USD spend, releasing its reservation. */
export function settleOvernightStep(
  budget: OvernightBudgetState,
  stepId: string,
  actualUsd: number,
): OvernightBudgetState {
  const existing = budget.reservations ?? {};
  if (!Object.hasOwn(existing, stepId)) {
    throw new HillclimbGuardError("cannot settle unknown step reservation " + JSON.stringify(stepId));
  }
  const actualMicros = toMicros(actualUsd, "actualUsd");
  const reservedMicros = toMicros(existing[stepId]!, "step reservation");
  const activeMicros = toMicros(budget.activeReservedUsd, "activeReservedUsd");
  const spentMicros = toMicros(budget.spentUsd, "spentUsd");
  const capMicros = toMicros(budget.capUsd, "capUsd");
  const nextSpentMicros = spentMicros + actualMicros;
  const nextActiveMicros = Math.max(0, activeMicros - reservedMicros);
  if (nextSpentMicros + nextActiveMicros > capMicros) {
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
    if (opts.requireKnownDevUnits && !devDigests.has(trimmedDigest) && !devDigests.has(trimmed)) {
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
}

function validatePolicy(policy: HillclimbDecisionPolicy): Required<HillclimbDecisionPolicy> {
  const primaryDirection = policy.primaryDirection ?? "higher";
  const minPrimaryImprovement = policy.minPrimaryImprovement ?? 0;
  const maxRecallDrop = policy.maxRecallDrop ?? DEFAULT_MAX_RECALL_DROP;
  const requireFalseBlockerDrop = policy.requireFalseBlockerDrop ?? true;
  const minFalseBlockerDrop = policy.minFalseBlockerDrop ?? 0;
  const maxCostSpikeRatio = policy.maxCostSpikeRatio ?? DEFAULT_MAX_COST_SPIKE_RATIO;
  const maxP95LatencySpikeRatio = policy.maxP95LatencySpikeRatio ?? DEFAULT_MAX_P95_LATENCY_SPIKE_RATIO;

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
  return {
    primaryDirection,
    minPrimaryImprovement,
    maxRecallDrop,
    requireFalseBlockerDrop,
    minFalseBlockerDrop,
    maxCostSpikeRatio,
    maxP95LatencySpikeRatio,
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

  const deltas = {
    primaryImprovement,
    recallDelta,
    falseBlockersDelta,
    costSpikeRatio,
    p95LatencySpikeRatio,
  };

  if (reasons.length > 0) {
    return { action: "revert", reasons, deltas };
  }
  return {
    action: "keep",
    reasons: ["all guardrails cleared: primary improved, recall held, false blockers reduced, cost and p95 latency within bounds"],
    deltas,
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
  candidate: HillclimbMetrics;
  best: HillclimbMetrics;
  decisionPolicy?: HillclimbDecisionPolicy;
}

export interface EvaluatedHillclimbStepResult {
  budgetProjection: OvernightBudgetProjection;
  diff: SingleKnobDiffResult;
  decision: HillclimbDecision;
}

/** Runs all four R149 hill-climber gates in sequence: overnight cap, holdout lock, single-knob diff, and auto-revert decision. */
export function evaluateHillclimbStep(input: EvaluatedHillclimbStepInput): EvaluatedHillclimbStepResult {
  const budgetProjection = assertOvernightBudget(input.budget, input.stepBudget);
  assertHoldoutUntouched(input.usedUnitIds, input.holdoutLock, {
    requireKnownDevUnits: input.requireKnownDevUnits,
  });
  const diff = checkSingleKnobDiff(input.diffSummary, input.diffPolicy);
  const decision = decideHillclimbStep(input.candidate, input.best, input.decisionPolicy);
  return { budgetProjection, diff, decision };
}
