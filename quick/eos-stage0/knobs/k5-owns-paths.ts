// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K5: same-machine concurrent worktree advisory
// owns_paths claim table with canonical path normalization, abandoned-lock recovery,
// and full chronological double-claim history verification.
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

export interface ClaimHistoryEvent {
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
  history: ClaimHistoryEvent[];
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
  const raw = p.trim().replace(/\\/g, "/");
  if (!raw) return "";
  if (raw.startsWith("/")) {
    throw new Error("owns_paths must be repo-relative, got absolute path: " + p);
  }
  const strippedGlob = raw.replace(/\/\*\*$/, "");
  const norm = posix.normalize(strippedGlob).replace(/\/+$/, "");
  if (!norm || norm === ".") return "";
  if (norm === ".." || norm.startsWith("../")) {
    throw new Error("owns_paths escapes repository root: " + p);
  }
  return norm;
}

export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeOwnedPath(rawA);
  const b = normalizeOwnedPath(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith(b + "/")) return true;
  if (b.startsWith(a + "/")) return true;
  return false;
}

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

  return withAtomicFileLock(ledgerPath, () => {
    const ledger = readLedger(ledgerPath);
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
        conflictWith: [...new Set(conflicts.map((c) => c.heldByAgent + ":" + c.heldByTask))],
      });
      writeTextAtomic(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
      return { ok: false, conflicts };
    }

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
      expiresAtMs: claim.expiresAtMs,
    });
    writeTextAtomic(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
    return { ok: true, claim, conflicts: [] };
  });
}

export function releaseOwnedPaths(
  sharedDir: string,
  agentId: string,
  taskId: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): boolean {
  const ledgerPath = join(sharedDir, relPath);
  return withAtomicFileLock(ledgerPath, () => {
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
    writeTextAtomic(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
    return true;
  });
}

export function inspectClaimLedger(
  sharedDir: string,
  nowMs: number = Date.now(),
  relPath: string = DEFAULT_CLAIMS_REL_PATH,
): { activeClaims: PathClaim[]; history: ClaimHistoryEvent[]; doubleClaims: number } {
  const ledger = readLedger(join(sharedDir, relPath));
  const activeClaims = ledger.claims.filter((c) => c.expiresAtMs > nowMs);

  const events = [...ledger.history].sort((a, b) => a.atMs - b.atMs);
  const held = new Map<string, { agentId: string; taskId: string; ownsPaths: string[]; expiresAtMs: number }>();
  let doubleClaims = 0;

  for (const ev of events) {
    for (const [key, item] of held.entries()) {
      if (item.expiresAtMs <= ev.atMs) held.delete(key);
    }

    const key = ev.agentId + "::" + ev.taskId;
    if (ev.action === "claim") {
      for (const [otherKey, other] of held.entries()) {
        if (otherKey === key) continue;
        if (detectPathOverlaps(ev.ownsPaths, other.ownsPaths).length > 0) {
          doubleClaims++;
        }
      }
      held.set(key, {
        agentId: ev.agentId,
        taskId: ev.taskId,
        ownsPaths: ev.ownsPaths,
        expiresAtMs: ev.expiresAtMs ?? ev.atMs + 30 * 60 * 1000,
      });
    } else if (ev.action === "release") {
      held.delete(key);
    }
  }

  for (let i = 0; i < activeClaims.length; i++) {
    for (let j = i + 1; j < activeClaims.length; j++) {
      if (detectPathOverlaps(activeClaims[i]!.ownsPaths, activeClaims[j]!.ownsPaths).length > 0) {
        doubleClaims++;
      }
    }
  }

  return { activeClaims, history: ledger.history, doubleClaims };
}
