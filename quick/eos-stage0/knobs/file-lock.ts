// Copyright (c) 2026 Garry Tan. MIT License.
// Atomic exclusive lockfile with abandoned-owner recovery and atomic temp-file writes.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

interface LockMeta {
  pid: number;
  createdAtMs: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function tryBreakAbandonedLock(lockPath: string, staleMs: number): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return false;
    const meta = JSON.parse(raw) as Partial<LockMeta>;
    const ageMs = typeof meta.createdAtMs === "number" ? Date.now() - meta.createdAtMs : 0;
    const ownerDead = typeof meta.pid === "number" && !isProcessAlive(meta.pid);
    if (ownerDead || ageMs > staleMs) {
      rmSync(lockPath, { force: true });
      return true;
    }
  } catch {
    // Lock disappeared or mid-write; caller will retry cleanly.
  }
  return false;
}

export function withAtomicFileLock<T>(
  targetPath: string,
  fn: () => T,
  opts: { maxAttempts?: number; spinMs?: number; staleMs?: number } = {},
): T {
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockPath = targetPath + ".lock";
  const maxAttempts = opts.maxAttempts ?? 80;
  const spinMs = opts.spinMs ?? 5;
  const staleMs = opts.staleMs ?? 10_000;

  let fd: number | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }) + "\n", "utf8");
      break;
    } catch {
      if (attempt > 0 && attempt % 5 === 0) {
        tryBreakAbandonedLock(lockPath, staleMs);
      }
      const waitUntil = Date.now() + spinMs;
      while (Date.now() < waitUntil) {
        // bounded local spin
      }
    }
  }

  if (fd === null) {
    throw new Error("Could not acquire file lock at " + lockPath);
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } finally {
      if (existsSync(lockPath)) rmSync(lockPath, { force: true });
    }
  }
}

export function writeTextAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath =
    targetPath + "." + String(process.pid) + "." + Math.random().toString(36).slice(2) + ".tmp";
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}
