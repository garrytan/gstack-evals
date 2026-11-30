// The attempt log: loops/<skill>/<loop-id>/attempts.jsonl, one JSON row per event, hash-chained (F14). Each row carries
// the previous row's sha256 and its own, over its canonical JSON without that field, and a copy of every row goes into
// the loop's archive as it is written. Every read verifies the chain and the copies, so an edit to an earlier row, a
// dropped row or a reordered row is refused (E_LOG_CHAIN) before anything else happens. A correction is a new row that
// names the row it supersedes.
//
// Every command that writes the log holds the loop's lock file, <loop>/lock, from the moment it reads the loop's state
// until its last row is written, a paid try included, so two compare commands cannot both append a row with the same seq
// or pick the same try number. A second command fails fast with E_LOOP_LOCKED and writes nothing. The lock is released
// when the command returns or throws, and on exit or SIGINT, SIGTERM or SIGHUP. A signal that arrives while a harness
// command runs goes to that command instead (arms.ts execLogged), so it stops and the try ends with its incomplete row
// before the lock is released. A lock whose holder was killed outright stays, and the error names its pid and host so a
// person can check before removing it.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { canonical } from "../trial/cache.ts";
import { archiveHas, archivePut } from "./archive.ts";

export type RowKind = "open" | "plan" | "result" | "incomplete" | "override" | "correction" | "graduate" | "close";

export interface LogRow {
  seq: number;
  kind: RowKind;
  at: string;
  prev_sha256: string | null;
  row_sha256: string;
  [field: string]: unknown;
}

export class LogError extends Error {
  readonly code = "E_LOG_CHAIN";
}

export class LockError extends Error {
  readonly code = "E_LOOP_LOCKED";
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Takes <dir>/lock with O_EXCL and returns its release; another holder is E_LOOP_LOCKED, never a wait. */
export function lockLoop(dir: string): () => void {
  const path = join(dir, "lock");
  const body = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }) + "\n";
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let holder: { pid?: number; host?: string; at?: string } = {};
    try {
      holder = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
    const gone = holder.host === hostname() && typeof holder.pid === "number" && !alive(holder.pid);
    throw new LockError("loop " + dir + " is locked by another compare command (pid " + String(holder.pid ?? "unknown") + " on " + String(holder.host ?? "an unknown host") + " since " + String(holder.at ?? "an unknown time") + "); one command at a time writes a loop's attempt log" + (gone ? ". That process is no longer running: check that no compare runs on this loop, then remove " + path : ", so wait for it to finish"));
  }
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const onSignal = (signal: NodeJS.Signals) => {
    if (process.listeners(signal).some((l) => l !== onSignal)) return;
    release();
    process.kill(process.pid, signal);
  };
  const release = () => {
    process.off("exit", release);
    for (const sig of SIGNALS) process.off(sig, onSignal);
    if (existsSync(path) && readFileSync(path, "utf8") === body) unlinkSync(path);
  };
  process.once("exit", release);
  for (const sig of SIGNALS) process.on(sig, onSignal);
  return release;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hashOf = (row: Omit<LogRow, "row_sha256">) => sha(canonical(row));

/** Reads and verifies the whole log; an empty or missing file is an empty log. */
export function readLog(path: string, archive: string): LogRow[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  if (text && !text.endsWith("\n")) throw new LogError(path + " ends in a partial row; the log is append-only, so a cut write is not repaired in place");
  const rows: LogRow[] = [];
  let prev: string | null = null;
  for (const [i, line] of text.split("\n").filter(Boolean).entries()) {
    let row: LogRow;
    try {
      row = JSON.parse(line) as LogRow;
    } catch {
      throw new LogError(path + " row " + (i + 1) + " is not JSON");
    }
    const { row_sha256, ...body } = row;
    if (row.seq !== i + 1 || row.prev_sha256 !== prev || hashOf(body) !== row_sha256) throw new LogError(path + " row " + (i + 1) + " does not chain: it was edited, dropped or reordered after it was written");
    if (!archiveHas(archive, row_sha256, line)) throw new LogError(path + " row " + (i + 1) + " has no matching copy in the archive " + archive);
    rows.push(row);
    prev = row_sha256;
  }
  return rows;
}

/** Appends one row after verifying the chain, fsyncs it, and archives its copy; returns the row as written. */
export function appendLog(path: string, archive: string, kind: RowKind, fields: Record<string, unknown>, now: Date = new Date()): LogRow {
  const rows = readLog(path, archive);
  const body = { ...fields, seq: rows.length + 1, kind, at: now.toISOString(), prev_sha256: rows.at(-1)?.row_sha256 ?? null };
  const row = { ...body, row_sha256: hashOf(body) } as LogRow;
  const line = JSON.stringify(row);
  archivePut(archive, line, row.row_sha256);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  try {
    writeSync(fd, line + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return row;
}
