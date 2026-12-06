// Copyright (c) 2026 Garry Tan. MIT License.
// Atomic owner-verified advisory lock helper for K3, K4, and K5 file updates.
// Uses temp-file + POSIX linkSync so lock metadata is published atomically (zero empty-file
// window and zero fd leak), never evicts a live PID, coordinates stale dead-PID recovery
// through an atomic .reclaim guard, and only unlinks a lock matching its own random token.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

interface LockMeta {
  pid: number;
  token: string;
  createdAtMs: number;
}

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function readLockMeta(lockPath: string): { status: "missing" } | { status: "corrupt"; mtimeMs: number } | { status: "valid"; meta: LockMeta } {
  if (!existsSync(lockPath)) return { status: "missing" };
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return { status: "missing" };
  }
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return { status: "corrupt", mtimeMs };
    const parsed = JSON.parse(raw) as Partial<LockMeta>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.createdAtMs === "number"
    ) {
      return { status: "valid", meta: parsed as LockMeta };
    }
    return { status: "corrupt", mtimeMs };
  } catch {
    return { status: "corrupt", mtimeMs };
  }
}

function tryLinkAcquire(lockPath: string, payload: string, ownerToken: string): boolean {
  const tmpPath = lockPath + ".tmp." + String(process.pid) + "." + ownerToken;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function tryBreakAbandonedLock(lockPath: string, staleMs: number): boolean {
  const initial = readLockMeta(lockPath);
  if (initial.status === "missing") return true;
  if (initial.status === "valid") {
    if (isPidAlive(initial.meta.pid)) return false;
  } else {
    if (Date.now() - initial.mtimeMs < staleMs) return false;
  }

  const reclaimToken = randomBytes(12).toString("hex");
  const reclaimPath = lockPath + ".reclaim";
  const reclaimPayload = JSON.stringify({ pid: process.pid, token: reclaimToken, createdAtMs: Date.now() }) + "\n";

  const existingReclaim = readLockMeta(reclaimPath);
  if (existingReclaim.status === "valid" && !isPidAlive(existingReclaim.meta.pid)) {
    rmSync(reclaimPath, { force: true });
  } else if (existingReclaim.status === "corrupt" && Date.now() - existingReclaim.mtimeMs >= staleMs) {
    rmSync(reclaimPath, { force: true });
  }

  if (!tryLinkAcquire(reclaimPath, reclaimPayload, reclaimToken)) {
    return false;
  }

  try {
    const current = readLockMeta(lockPath);
    if (current.status === "missing") return true;
    if (initial.status === "valid") {
      if (
        current.status === "valid" &&
        current.meta.token === initial.meta.token &&
        !isPidAlive(current.meta.pid)
      ) {
        rmSync(lockPath, { force: true });
        return true;
      }
      return false;
    }
    if (current.status === "corrupt" && Date.now() - current.mtimeMs >= staleMs) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    const check = readLockMeta(reclaimPath);
    if (check.status === "valid" && check.meta.token === reclaimToken) {
      rmSync(reclaimPath, { force: true });
    }
  }
}

/** Atomically write UTF-8 text via a temporary sibling file + POSIX renameSync. */
export function writeTextAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = filePath + ".tmp." + String(process.pid) + "." + randomBytes(6).toString("hex");
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

export function withAtomicFileLock<T>(
  targetPath: string,
  fn: () => T,
  options: { maxAttempts?: number; retryDelayMs?: number; staleMs?: number } = {},
): T {
  const maxAttempts = options.maxAttempts ?? 80;
  const retryDelayMs = options.retryDelayMs ?? 15;
  const staleMs = options.staleMs ?? 10_000;

  mkdirSync(dirname(targetPath), { recursive: true });
  const lockPath = targetPath + ".lock";
  const ownerToken = randomBytes(16).toString("hex");
  let acquired = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const payload = JSON.stringify({ pid: process.pid, token: ownerToken, createdAtMs: Date.now() }) + "\n";
    if (tryLinkAcquire(lockPath, payload, ownerToken)) {
      acquired = true;
      break;
    }
    if (tryBreakAbandonedLock(lockPath, staleMs)) {
      continue;
    }
    sleepSync(retryDelayMs);
  }

  if (!acquired) {
    throw new Error("Could not acquire advisory file lock at " + lockPath + " after " + String(maxAttempts) + " attempts");
  }

  try {
    return fn();
  } finally {
    const current = readLockMeta(lockPath);
    if (current.status === "valid" && current.meta.token === ownerToken) {
      rmSync(lockPath, { force: true });
    }
  }
}
