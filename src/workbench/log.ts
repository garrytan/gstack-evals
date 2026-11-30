// The attempt log: loops/<skill>/<loop-id>/attempts.jsonl, one JSON row per event, hash-chained (F14). Each row carries
// the previous row's sha256 and its own, over its canonical JSON without that field, and a copy of every row goes into
// the loop's archive as it is written. Every read verifies the chain and the copies, so an edit to an earlier row, a
// dropped row or a reordered row is refused (E_LOG_CHAIN) before anything else happens. A correction is a new row that
// names the row it supersedes.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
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
