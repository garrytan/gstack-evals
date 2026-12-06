// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K5: same-machine concurrent worktree advisory
// owns_paths claim table and overlap detector (zero Core-10 passive tokens).
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_CLAIMS_REL_PATH = ".gstack/claims.json";

export interface PathClaim {
  agentId: string;
  taskId: string;
  ownsPaths: string[];
  claimedAtMs: number;
  expiresAtMs: number;
}

export interface ClaimLedger {
  claims: PathClaim[];
  history: Array<{
    action: "claim" | "reject" | "release";
    agentId: string;
    taskId: string;
    ownsPaths: string[];
    atMs: number;
    conflictWith?: string[];
  }>;
}

export interface OverlapHit {
  requestedPath: string;
  heldPath: string;
  heldByAgent: string;
  heldByTask: string;
}

export interface ClaimAttemptResult {
  ok: boolean;
  claim?: PathClaim;
  conflicts: OverlapHit[];
}

export function normalizeOwnedPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/\*\*$/, "")
    .replace(/\/+$/, "");
}

/**
 * Determine whether two normalized relative path patterns overlap (exact match or
 * ancestor/descendant directory containment).
 */
export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeOwnedPath(rawA);
  const b = normalizeOwnedPath(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith(b + "/")) return true;
  if (b.startsWith(a + "/")) return true;
  return false;
}

/** Pure helper returning every overlapping pair between two path sets. */
export function detectPathOverlaps(
  pathsA: readonly string[],
  pathsB: readonly string[],
): Array<{ a: string; b: string }> {
  const hits: Array<{ a: string; b: string }> = [];
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (pathsOverlap(a, b)) hits.push({ a: normalizeOwnedPath(a), b: normalizeOwnedPath(b) });
    }
  }
  return hits;
}

function emptyLedger(): ClaimLedger {
  return { claims: [], history: [] };
}

function readLedger(ledgerPath: string): ClaimLedger {
  if (!existsSync(ledgerPath)) return emptyLedger();
  const parsed = JSON.parse(readFileSync(ledgerPath, "utf8")) as Partial<ClaimLedger>;
  return {
    claims: Array.isArray(parsed.claims) ? parsed.claims : [],
    history: Array.isArray(parsed.history) ? parsed.history : [],
  };
}

function writeLedgerAtomic(ledgerPath: string, ledger: ClaimLedger): void {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(ledger, null, 2) + "\n", "utf8");
  renameSync(tmpPath, ledgerPath);
}

/** Acquire a short-lived exclusive lockfile around ledger mutations. */
function withLockfile<T>(ledgerPath: string, fn: () => T): T {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lockPath = ledgerPath + ".lock";
  let fd: number | null = null;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch {
      const waitUntil = Date.now() + 5;
      while (Date.now() < waitUntil) {
        // bounded short spin for local file lock
      }
    }
  }
  if (fd === null) {
    throw new Error(`Could not acquire claim ledger lock at ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lockPath, { force: true });
  }
}

/**
 * Attempt to claim owns_paths for an agent/task. Refuses with conflicts when any active
 * non-expired claim held by another agent/task overlaps any requested path.
 */
export function claimOwnedPaths(
  sharedDir: string,
  req: {
    agentId: string;
    taskId: string;
    ownsPaths: readonly string[];
    nowMs?: number;
    ttlMs?: number;
  },
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): ClaimAttemptResult {
  const ledgerPath = join(sharedDir, relPath);
  const nowMs = req.nowMs ?? Date.now();
  const ttlMs = req.ttlMs ?? 30 * 60 * 1000;
  const normalizedPaths = [...new Set(req.ownsPaths.map(normalizeOwnedPath).filter(Boolean))].sort();

  return withLockfile(ledgerPath, () => {
    const ledger = readLedger(ledgerPath);
    // Prune expired claims.
    ledger.claims = ledger.claims.filter((c) => c.expiresAtMs > nowMs);

    const conflicts: OverlapHit[] = [];
    for (const existing of ledger.claims) {
      if (existing.agentId === req.agentId && existing.taskId === req.taskId) continue;
      for (const reqP of normalizedPaths) {
        for (const heldP of existing.ownsPaths) {
          if (pathsOverlap(reqP, heldP)) {
            conflicts.push({
              requestedPath: reqP,
              heldPath: heldP,
              heldByAgent: existing.agentId,
              heldByTask: existing.taskId,
            });
          }
        }
      }
    }

    if (conflicts.length > 0) {
      ledger.history.push({
        action: "reject",
        agentId: req.agentId,
        taskId: req.taskId,
        ownsPaths: normalizedPaths,
        atMs: nowMs,
        conflictWith: [...new Set(conflicts.map((c) => `${c.heldByAgent}:${c.heldByTask}`))],
      });
      writeLedgerAtomic(ledgerPath, ledger);
      return { ok: false, conflicts };
    }

    // Replace existing claim for same agent+task if re-claiming.
    ledger.claims = ledger.claims.filter(
      (c) => !(c.agentId === req.agentId && c.taskId === req.taskId),
    );
    const claim: PathClaim = {
      agentId: req.agentId,
      taskId: req.taskId,
      ownsPaths: normalizedPaths,
      claimedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    ledger.claims.push(claim);
    ledger.history.push({
      action: "claim",
      agentId: req.agentId,
      taskId: req.taskId,
      ownsPaths: normalizedPaths,
      atMs: nowMs,
    });
    writeLedgerAtomic(ledgerPath, ledger);
    return { ok: true, claim, conflicts: [] };
  });
}

/** Release a previously acquired claim so waiting agents may proceed cleanly. */
export function releaseOwnedPaths(
  sharedDir: string,
  agentId: string,
  taskId: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): boolean {
  const ledgerPath = join(sharedDir, relPath);
  return withLockfile(ledgerPath, () => {
    const ledger = readLedger(ledgerPath);
    const found = ledger.claims.find((c) => c.agentId === agentId && c.taskId === taskId);
    if (!found) return false;
    ledger.claims = ledger.claims.filter((c) => !(c.agentId === agentId && c.taskId === taskId));
    ledger.history.push({
      action: "release",
      agentId,
      taskId,
      ownsPaths: found.ownsPaths,
      atMs: nowMs,
    });
    writeLedgerAtomic(ledgerPath, ledger);
    return true;
  });
}

/** List currently active non-expired claims and inspect ledger history. */
export function inspectClaimLedger(
  sharedDir: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): { activeClaims: PathClaim[]; history: ClaimLedger["history"]; doubleClaims: number } {
  const ledger = readLedger(join(sharedDir, relPath));
  const activeClaims = ledger.claims.filter((c) => c.expiresAtMs > nowMs);
  // Count any concurrent active overlap pairs in the claim table (must be 0).
  let doubleClaims = 0;
  for (let i = 0; i < activeClaims.length; i++) {
    for (let j = i + 1; j < activeClaims.length; j++) {
      const a = activeClaims[i]!;
      const b = activeClaims[j]!;
      if (detectPathOverlaps(a.ownsPaths, b.ownsPaths).length > 0) {
        doubleClaims++;
      }
    }
  }
  return { activeClaims, history: ledger.history, doubleClaims };
}
