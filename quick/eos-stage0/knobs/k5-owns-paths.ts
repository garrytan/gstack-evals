// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K5: advisory owns_paths claim ledger across worktrees.
// Fails closed on malformed ledgers, normalizes POSIX paths and glob patterns, enforces
// atomic locking, and counts overlapping acquisitions once chronologically.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { withAtomicFileLock, writeTextAtomic } from "./file-lock.ts";

export const DEFAULT_CLAIMS_REL_PATH = ".gstack/claims.json";

export interface PathClaim {
  agentId: string;
  taskId: string;
  ownsPaths: string[];
  claimedAtMs: number;
  expiresAtMs: number;
}

export interface ClaimHistoryEntry {
  action: "claim" | "reject" | "release";
  agentId: string;
  taskId: string;
  ownsPaths: string[];
  atMs: number;
  expiresAtMs?: number;
  conflictWith?: string[];
}

export interface ClaimLedger {
  claims: PathClaim[];
  history: ClaimHistoryEntry[];
}

export interface ClaimConflict {
  requestedPath: string;
  heldPath: string;
  heldByAgent: string;
  heldByTask: string;
}

export interface ClaimAttemptResult {
  ok: boolean;
  conflicts: ClaimConflict[];
  activeClaims: PathClaim[];
}

export function normalizeOwnedPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/")) {
    throw new Error("Invalid owns_paths entry (must be relative POSIX path): " + JSON.stringify(raw));
  }
  const normalized = posix.normalize(trimmed).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("Invalid owns_paths entry (escapes repo root): " + JSON.stringify(raw));
  }
  return normalized;
}

function globToRegExp(glob: string): RegExp {
  let pattern = "^";
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**/", i)) {
      pattern += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      pattern += ".*";
      i += 2;
    } else if (glob[i] === "*") {
      pattern += "[^/]*";
      i += 1;
    } else if (glob[i] === "?") {
      pattern += "[^/]";
      i += 1;
    } else {
      pattern += glob[i]!.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
      i += 1;
    }
  }
  pattern += "$";
  return new RegExp(pattern);
}

export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeOwnedPath(rawA);
  const b = normalizeOwnedPath(rawB);
  if (a === b) return true;
  if (a === "**" || b === "**") return true;

  const stripTailGlob = (p: string) => p.replace(/\/\*\*$/, "");
  const aDir = a.endsWith("/**") ? stripTailGlob(a) : null;
  const bDir = b.endsWith("/**") ? stripTailGlob(b) : null;

  if (aDir !== null && (b === aDir || b.startsWith(aDir + "/"))) return true;
  if (bDir !== null && (a === bDir || a.startsWith(bDir + "/"))) return true;
  if (aDir !== null && bDir !== null && (aDir.startsWith(bDir + "/") || bDir.startsWith(aDir + "/"))) return true;

  const aIsGlob = /[*?]/.test(a);
  const bIsGlob = /[*?]/.test(b);
  if (aIsGlob && !bIsGlob) return globToRegExp(a).test(b);
  if (bIsGlob && !aIsGlob) return globToRegExp(b).test(a);
  if (aIsGlob && bIsGlob) {
    const aPrefix = a.slice(0, a.search(/[*?]/));
    const bPrefix = b.slice(0, b.search(/[*?]/));
    return aPrefix.startsWith(bPrefix) || bPrefix.startsWith(aPrefix);
  }

  return a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function detectPathOverlaps(
  pathsA: readonly string[],
  pathsB: readonly string[],
): Array<{ a: string; b: string }> {
  const overlaps: Array<{ a: string; b: string }> = [];
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (pathsOverlap(a, b)) overlaps.push({ a, b });
    }
  }
  return overlaps;
}

function validateOwnsPathsArray(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw)) {
    throw new Error("Malformed " + label + ": 'ownsPaths' must be an array");
  }
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new Error("Malformed " + label + ": each ownsPaths entry must be a string");
    }
    normalized.push(normalizeOwnedPath(entry));
  }
  return normalized;
}

function validatePathClaim(raw: unknown, idx: number): PathClaim {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Malformed claims[" + idx + "]: expected object");
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.agentId !== "string" || !rec.agentId.trim()) {
    throw new Error("Malformed claims[" + idx + "]: 'agentId' must be a non-empty string");
  }
  if (typeof rec.taskId !== "string" || !rec.taskId.trim()) {
    throw new Error("Malformed claims[" + idx + "]: 'taskId' must be a non-empty string");
  }
  if (typeof rec.claimedAtMs !== "number" || !Number.isFinite(rec.claimedAtMs)) {
    throw new Error("Malformed claims[" + idx + "]: 'claimedAtMs' must be a finite number");
  }
  if (typeof rec.expiresAtMs !== "number" || !Number.isFinite(rec.expiresAtMs)) {
    throw new Error("Malformed claims[" + idx + "]: 'expiresAtMs' must be a finite number");
  }
  return {
    agentId: rec.agentId,
    taskId: rec.taskId,
    ownsPaths: validateOwnsPathsArray(rec.ownsPaths, "claims[" + idx + "]"),
    claimedAtMs: rec.claimedAtMs,
    expiresAtMs: rec.expiresAtMs,
  };
}

function validateHistoryEntry(raw: unknown, idx: number): ClaimHistoryEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Malformed history[" + idx + "]: expected object");
  }
  const rec = raw as Record<string, unknown>;
  if (rec.action !== "claim" && rec.action !== "reject" && rec.action !== "release") {
    throw new Error("Malformed history[" + idx + "]: invalid action " + JSON.stringify(rec.action));
  }
  if (typeof rec.agentId !== "string" || !rec.agentId.trim()) {
    throw new Error("Malformed history[" + idx + "]: 'agentId' must be a non-empty string");
  }
  if (typeof rec.taskId !== "string" || !rec.taskId.trim()) {
    throw new Error("Malformed history[" + idx + "]: 'taskId' must be a non-empty string");
  }
  if (typeof rec.atMs !== "number" || !Number.isFinite(rec.atMs)) {
    throw new Error("Malformed history[" + idx + "]: 'atMs' must be a finite number");
  }
  if (rec.expiresAtMs !== undefined && (typeof rec.expiresAtMs !== "number" || !Number.isFinite(rec.expiresAtMs))) {
    throw new Error("Malformed history[" + idx + "]: 'expiresAtMs' must be a finite number when present");
  }
  if (rec.conflictWith !== undefined && (!Array.isArray(rec.conflictWith) || !rec.conflictWith.every((v) => typeof v === "string"))) {
    throw new Error("Malformed history[" + idx + "]: 'conflictWith' must be a string array when present");
  }
  return {
    action: rec.action,
    agentId: rec.agentId,
    taskId: rec.taskId,
    ownsPaths: validateOwnsPathsArray(rec.ownsPaths, "history[" + idx + "]"),
    atMs: rec.atMs,
    ...(rec.expiresAtMs !== undefined ? { expiresAtMs: rec.expiresAtMs } : {}),
    ...(rec.conflictWith !== undefined ? { conflictWith: rec.conflictWith as string[] } : {}),
  };
}

export function readClaimLedger(
  stateRoot: string,
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): ClaimLedger {
  const full = join(stateRoot, relPath);
  if (!existsSync(full)) return { claims: [], history: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
  } catch (err) {
    throw new Error("Malformed claims ledger JSON at " + relPath + ": " + String(err));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Claims ledger at " + relPath + " must be a JSON object");
  }
  const obj = parsed as { claims?: unknown; history?: unknown };
  if (!Array.isArray(obj.claims) || !Array.isArray(obj.history)) {
    throw new Error("Claims ledger at " + relPath + " must contain 'claims' and 'history' arrays");
  }
  return {
    claims: obj.claims.map((c, idx) => validatePathClaim(c, idx)),
    history: obj.history.map((h, idx) => validateHistoryEntry(h, idx)),
  };
}

function writeClaimLedgerUnlocked(
  stateRoot: string,
  ledger: ClaimLedger,
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): void {
  const full = join(stateRoot, relPath);
  writeTextAtomic(full, JSON.stringify(ledger, null, 2) + "\n");
}

export function claimOwnedPaths(
  stateRoot: string,
  input: {
    agentId: string;
    taskId: string;
    ownsPaths: readonly string[];
    nowMs?: number;
    ttlMs?: number;
  },
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): ClaimAttemptResult {
  const full = join(stateRoot, relPath);
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? 30 * 60 * 1000;
  const normalizedPaths = [...new Set(input.ownsPaths.map(normalizeOwnedPath))];

  return withAtomicFileLock(full, () => {
    const ledger = readClaimLedger(stateRoot, relPath);
    const active = ledger.claims.filter((c) => c.expiresAtMs > nowMs);
    const conflicts: ClaimConflict[] = [];

    for (const existing of active) {
      if (existing.agentId === input.agentId && existing.taskId === input.taskId) continue;
      for (const reqPath of normalizedPaths) {
        for (const heldPath of existing.ownsPaths) {
          if (pathsOverlap(reqPath, heldPath)) {
            conflicts.push({
              requestedPath: reqPath,
              heldPath,
              heldByAgent: existing.agentId,
              heldByTask: existing.taskId,
            });
          }
        }
      }
    }

    if (conflicts.length > 0) {
      ledger.claims = active;
      ledger.history.push({
        action: "reject",
        agentId: input.agentId,
        taskId: input.taskId,
        ownsPaths: normalizedPaths,
        atMs: nowMs,
        conflictWith: [...new Set(conflicts.map((c) => c.heldByAgent + ":" + c.heldByTask))],
      });
      writeClaimLedgerUnlocked(stateRoot, ledger, relPath);
      return { ok: false, conflicts, activeClaims: active };
    }

    const updated = active.filter(
      (c) => !(c.agentId === input.agentId && c.taskId === input.taskId),
    );
    const expiresAtMs = nowMs + ttlMs;
    updated.push({
      agentId: input.agentId,
      taskId: input.taskId,
      ownsPaths: normalizedPaths,
      claimedAtMs: nowMs,
      expiresAtMs,
    });
    ledger.claims = updated;
    ledger.history.push({
      action: "claim",
      agentId: input.agentId,
      taskId: input.taskId,
      ownsPaths: normalizedPaths,
      atMs: nowMs,
      expiresAtMs,
    });
    writeClaimLedgerUnlocked(stateRoot, ledger, relPath);
    return { ok: true, conflicts: [], activeClaims: updated };
  });
}

export function releaseOwnedPaths(
  stateRoot: string,
  agentId: string,
  taskId: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): boolean {
  const full = join(stateRoot, relPath);
  return withAtomicFileLock(full, () => {
    const ledger = readClaimLedger(stateRoot, relPath);
    const before = ledger.claims.length;
    const released = ledger.claims.find((c) => c.agentId === agentId && c.taskId === taskId);
    ledger.claims = ledger.claims.filter((c) => !(c.agentId === agentId && c.taskId === taskId));
    if (released) {
      ledger.history.push({
        action: "release",
        agentId,
        taskId,
        ownsPaths: released.ownsPaths,
        atMs: nowMs,
      });
      writeClaimLedgerUnlocked(stateRoot, ledger, relPath);
    }
    return ledger.claims.length < before;
  });
}

export function inspectClaimLedger(
  stateRoot: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): { activeClaims: PathClaim[]; doubleClaims: number; history: ClaimHistoryEntry[] } {
  const ledger = readClaimLedger(stateRoot, relPath);
  const activeClaims = ledger.claims.filter((c) => c.expiresAtMs > nowMs);

  let doubleClaims = 0;
  const recordedOverlapPairs = new Set<string>();
  const makePairKey = (a: string, b: string) => (a < b ? a + "||" + b : b + "||" + a);

  if (ledger.history.length > 0) {
    const live = new Map<string, { agentId: string; taskId: string; ownsPaths: string[]; expiresAtMs: number }>();
    const ordered = [...ledger.history].sort((a, b) => a.atMs - b.atMs);
    for (const ev of ordered) {
      for (const [k, v] of live.entries()) {
        if (v.expiresAtMs <= ev.atMs) live.delete(k);
      }
      const key = ev.agentId + "::" + ev.taskId;
      if (ev.action === "release") {
        live.delete(key);
      } else if (ev.action === "claim") {
        for (const [otherKey, other] of live.entries()) {
          if (otherKey === key) continue;
          if (detectPathOverlaps(ev.ownsPaths, other.ownsPaths).length > 0) {
            doubleClaims++;
            recordedOverlapPairs.add(makePairKey(key, otherKey));
          }
        }
        live.set(key, {
          agentId: ev.agentId,
          taskId: ev.taskId,
          ownsPaths: ev.ownsPaths,
          expiresAtMs: ev.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
        });
      }
    }
  }

  // Always audit active claims as well so forged/unlogged active overlaps are caught even when history is non-empty.
  for (let i = 0; i < activeClaims.length; i++) {
    const keyI = activeClaims[i]!.agentId + "::" + activeClaims[i]!.taskId;
    for (let j = i + 1; j < activeClaims.length; j++) {
      const keyJ = activeClaims[j]!.agentId + "::" + activeClaims[j]!.taskId;
      if (keyI === keyJ) continue;
      if (detectPathOverlaps(activeClaims[i]!.ownsPaths, activeClaims[j]!.ownsPaths).length > 0) {
        const pairKey = makePairKey(keyI, keyJ);
        if (!recordedOverlapPairs.has(pairKey)) {
          doubleClaims++;
          recordedOverlapPairs.add(pairKey);
        }
      }
    }
  }

  return { activeClaims, doubleClaims, history: ledger.history };
}
