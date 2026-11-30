// gstack-evals spend: the one spend call new code uses (workbench plan v2, section 3.2), over the ledger in
// src/runner/ledger/. admit leases a line item at a worst case and returns the lease, or a refusal: a cap stop exits 10
// and is never retried to change a verdict. settle closes a lease only from a metered journal, never from figures its
// caller reports: the local ledger the metering proxy fills (proxy), a batch journal the batch client writes at submit
// and at download (batch), or the quick/laneb ledger file L1's proxy and VM blocks settle into (l1-ledger).
//
// A batch or L1 lease lives 30 hours, past a provider's 24-hour batch window or a one-day try, plus a margin. A batch with results is settled
// from its journal before the lease expires. One that is not done yet stays open, so the item keeps its whole
// reservation committed. Once the lease has expired, the late results, or a batch that ended with none, close through
// reconcileLate, which records the journal's figure (the full reservation when no result came) with the owner's words.
//
// Batch-to-live fallback (workbench plan v2, decision E1): the batch client (src/adapters/batch.ts) cancels the lease's
// batches and stops its submits in the journal first; admitBeside then opens the live retry's lease beside the batch
// lease, on the same line item. The batch lease stays open at its whole reservation until its batches end and it closes,
// so the item's cap bounds the held batch and the live retry together, and a retry that does not fit is a cap stop.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ReasonCode } from "../errors/codes.ts";
import type { TokenUsage } from "../types.ts";
import { importSettlement, openLease, reconcileLease, settleLease, type RequireAdmission } from "./ledger/ledger.ts";
import type { LocalLedger } from "./ledger/local.ts";
import { isMicros, usd } from "./ledger/money.ts";
import { readMounts, remoteMount, type Mount } from "./ledger/paths.ts";
import { LedgerError, syncDir, type CloseFile, type Quote } from "./ledger/record.ts";

export const CAP_STOP_EXIT = 10;
/** A batch or L1 lease's life: a provider's 24-hour batch window, or a try of up to a day, plus a margin; under the ledger's 7-day maximum. */
export const LONG_LEASE_TTL_MS = 30 * 60 * 60 * 1000;

/** Where a lease's spend is metered. The route is fixed at admit; settle reads only that journal. */
export type MeterRoute = { kind: "proxy" } | { kind: "batch"; journal: string } | { kind: "l1-ledger"; ledger: string };

export interface SpendLease {
  lease_id: string;
  item: string;
  run_id: string;
  reserved_micros: number;
  expires_at: string;
  route: MeterRoute;
}

export type Admitted = { ok: true; lease: SpendLease } | { ok: false; code: ReasonCode; exit: 2 | 10; message: string };

export type Settled = { ok: true; close: CloseFile } | { ok: false; code: ReasonCode; message: string };

export interface SpendContext {
  /** The approval record. */
  record: string;
  /** This machine's local ledger, which the metering proxy fills; needed only for proxy leases. */
  local: LocalLedger | null;
  /** The run the item is bound to; a workbench loop's id. */
  run_id: string;
  requireAdmission?: RequireAdmission;
  warn?: (code: ReasonCode, message: string) => void;
  now?: () => Date;
}

/**
 * One batch journal line. The batch client writes submit (with a batch id it mints) before it sends, sent with the
 * provider's id once the provider accepts the batch, cancel before it asks the provider to cancel, and download or ended
 * once the provider says the batch is done. A cancel line with batch_id "*" stops the lease's submits for a live fallback.
 */
export interface BatchLine {
  lease_id: string;
  batch_id: string;
  event: "submit" | "sent" | "cancel" | "download" | "ended";
  at: string;
  /** submit: the provider, the batch's worst case at the batch price over the lease's life, and each request's model and worst case. */
  provider?: string;
  reserved_micros?: number;
  requests?: { custom_id: string; model: string; worst_micros: number }[];
  /** sent: the provider's batch id. */
  provider_batch_id?: string;
  /** download: the result file's metered spend and usage, priced by the batch client at the batch price. */
  spent_micros?: number;
  usage?: TokenUsage;
  result_sha256?: string;
  /**
   * ended: the provider's terminal state for a batch that returned no result file (expired, failed, cancelled), or
   * send_unknown when the send failed in a way that may have created it. refused, written only when the provider answered
   * the create call with a 4xx and so created no batch, is the one ending that spends nothing.
   */
  state?: string;
  /** ended refused: the provider's HTTP status. */
  http_status?: number;
}

/** The ended state of a batch the provider refused to create. */
export const BATCH_REFUSED = "refused";
/** The ended state of a batch the client stopped before sending, because the lease's submits were stopped after its submit line. */
export const BATCH_NOT_SENT = "not_sent";
/** The two batch endings that close at zero, and only for a batch with no sent line: nothing reached the provider, or it made nothing. */
const ZERO_ENDINGS = new Set([BATCH_REFUSED, BATCH_NOT_SENT]);
/** The cancel line's batch id that stops a lease's submits. */
export const STOP_SUBMITS = "*";

const ZERO: TokenUsage = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };
const addUsage = (a: TokenUsage, b: Partial<TokenUsage> | undefined): TokenUsage => {
  const out = { ...a };
  for (const k of Object.keys(ZERO) as (keyof TokenUsage)[]) {
    const v = b?.[k];
    if (v !== undefined && !isMicros(v)) throw new LedgerError("E_SPEND_JOURNAL", "a usage count in the journal is not a whole number: " + k + "=" + String(v));
    out[k] += v ?? 0;
  }
  return out;
};

function readLines<T>(path: string, skipTorn = false): T[] {
  if (!existsSync(path)) return [];
  const all = readFileSync(path, "utf8").split("\n");
  return (skipTorn ? all.slice(0, -1) : all).filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l) as T;
    } catch {
      throw new LedgerError("E_SPEND_JOURNAL", path + " line " + (i + 1) + " is not JSON");
    }
  });
}

/**
 * Appends one journal line and fsyncs it, and its directory when the file is new, so the line is on disk before the act it
 * records. Readers skip a last line with no newline: it is still being written, or a crash or a full disk tore it, and
 * either way it recorded no act yet. A torn line that a later append runs into makes the journal unreadable, so its
 * leases fail closed; an append never cuts the file, because another process may be finishing that line.
 */
export function appendBatchLine(journal: string, line: BatchLine): void {
  const fresh = !existsSync(journal);
  if (fresh) mkdirSync(dirname(journal), { recursive: true });
  const fd = openSync(journal, "a");
  try {
    const bytes = Buffer.from(JSON.stringify(line) + "\n");
    for (let off = 0; off < bytes.length; ) {
      const n = writeSync(fd, bytes, off, bytes.length - off);
      if (n <= 0) throw new LedgerError("E_SPEND_JOURNAL", "wrote " + off + " of the " + bytes.length + " bytes of a line to " + journal);
      off += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (fresh) syncDir(dirname(journal));
}

/** How long a journal lock waits for another process to finish its check and append. */
const JOURNAL_LOCK_WAIT_MS = 30_000;

/**
 * Runs fn while this process holds the journal's lock, a SQLite write lock on <journal>.lock beside it. Every check that
 * decides a journal line (submit's stop and reservation checks with its submit line, sent with its cancel check, cancel,
 * a stop-submits line, and download's done check with its download or ended line) runs inside it, so two processes
 * sharing a lease cannot both pass a check before either writes. The operating system drops the lock when its holder
 * dies, so a crash never strands it. fn must be synchronous and must not take the lock again. The lock file sits beside
 * the journal's real path (its directory's, before the journal exists), so a journal reached through a symlink takes the
 * same lock. A journal on a network or FUSE
 * mount is refused, because the lock does not hold there, and a lock that cannot be taken (still held after the wait,
 * or a lock file SQLite cannot use) is E_SPEND_JOURNAL.
 */
export function withJournalLock<T>(journal: string, fn: () => T, mounts: Mount[] = readMounts()): T {
  const type = remoteMount(journal, mounts);
  if (type) throw new LedgerError("E_SPEND_JOURNAL", "the batch journal " + journal + " is on a " + type + " mount, where its lock does not hold; keep it on a local disk");
  mkdirSync(dirname(journal), { recursive: true });
  const lock = (existsSync(journal) ? realpathSync(journal) : join(realpathSync(dirname(journal)), basename(journal))) + ".lock";
  let db: Database | undefined;
  try {
    db = new Database(lock, { create: true });
    db.exec("PRAGMA busy_timeout = " + JOURNAL_LOCK_WAIT_MS);
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db?.close();
    throw new LedgerError("E_SPEND_JOURNAL", "could not take the batch journal's lock " + lock + " within " + JOURNAL_LOCK_WAIT_MS / 1000 + "s: " + (error as Error).message);
  }
  try {
    return fn();
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/** Every journal line of one lease, in order. */
export const batchLines = (journal: string, lease_id: string): BatchLine[] => readLines<BatchLine>(journal, true).filter((l) => l.lease_id === lease_id);

/**
 * What a batch journal says about one lease: every batch it submitted, the spend of the ones that are done, the ones with a
 * cancel line, and whether its submits are stopped. A batch the provider refused to create, or one the client stopped
 * before sending, is done at zero; such a line after a sent line is not believed, and counts as no result.
 */
export function batchFigures(journal: string, lease_id: string): { batches: number; pending: string[]; spent_micros: number; usage: TokenUsage; no_result: string[]; cancelled: string[]; submits_stopped: boolean } {
  const lines = batchLines(journal, lease_id);
  const submitted = [...new Set(lines.filter((l) => l.event === "submit").map((l) => l.batch_id))];
  let spent = 0;
  let usage = ZERO;
  const done = new Set<string>();
  const noResult: string[] = [];
  for (const id of submitted) {
    const download = lines.filter((l) => l.event === "download" && l.batch_id === id);
    if (download.length > 1) throw new LedgerError("E_SPEND_JOURNAL", "batch " + id + " of lease " + lease_id + " has " + download.length + " download lines in " + journal + "; a batch is downloaded once");
    if (download.length === 1) {
      const d = download[0]!;
      if (!isMicros(d.spent_micros) || !d.usage) throw new LedgerError("E_SPEND_JOURNAL", "batch " + id + " of lease " + lease_id + " has a download line without its metered spent_micros and usage");
      spent += d.spent_micros;
      usage = addUsage(usage, d.usage);
      done.add(id);
    } else {
      const ended = lines.filter((l) => l.event === "ended" && l.batch_id === id);
      if (!ended.length) continue;
      const sent = lines.some((l) => l.event === "sent" && l.batch_id === id);
      if (sent || ended.some((l) => !ZERO_ENDINGS.has(l.state ?? ""))) noResult.push(id);
      done.add(id);
    }
  }
  if (lines.some((l) => l.event !== "submit" && !submitted.includes(l.batch_id) && !(l.event === "cancel" && l.batch_id === STOP_SUBMITS))) throw new LedgerError("E_SPEND_JOURNAL", "lease " + lease_id + " has a sent, cancel, download or ended line for a batch it never submitted in " + journal);
  const cancelled = [...new Set(lines.filter((l) => l.event === "cancel" && l.batch_id !== STOP_SUBMITS).map((l) => l.batch_id))];
  return { batches: submitted.length, pending: submitted.filter((id) => !done.has(id)), spent_micros: spent, usage, no_result: noResult, cancelled, submits_stopped: lines.some((l) => l.event === "cancel" && l.batch_id === STOP_SUBMITS) };
}

interface L1Row {
  kind: string;
  id: string;
  usd_micros: number;
  usage?: Record<string, number>;
}

/** What an L1 ledger file holds: settled spend, and every reserve still open, counted at its full amount as unknown. */
export function l1Figures(path: string): { spent_micros: number; unknown_micros: number; unknown_calls: number; usage: TokenUsage } {
  const rows = readLines<L1Row>(path);
  if (!rows.some((r) => r.kind === "approval")) throw new LedgerError("E_SPEND_JOURNAL", "the L1 ledger " + path + " has no approval row, so nothing ran against it");
  const reserves = new Map(rows.filter((r) => r.kind === "reserve").map((r) => [r.id, r.usd_micros]));
  const settles = rows.filter((r) => r.kind === "settle");
  let usage = ZERO;
  for (const r of settles) {
    const u = r.usage ?? {};
    usage = addUsage(usage, { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cache_read: u.cache_read_input_tokens ?? 0, cache_write: (u.cache_creation_input_tokens ?? 0) + (u.cache_creation_1h_input_tokens ?? 0) });
  }
  const settled = new Set(settles.map((r) => r.id));
  const open = [...reserves].filter(([id]) => !settled.has(id));
  for (const r of [...settles, ...rows.filter((x) => x.kind === "reserve")]) if (!isMicros(r.usd_micros)) throw new LedgerError("E_SPEND_JOURNAL", "the L1 ledger " + path + " has a row whose usd_micros is not whole micro-dollars");
  return { spent_micros: settles.reduce((s, r) => s + r.usd_micros, 0), unknown_micros: open.reduce((s, [, v]) => s + v, 0), unknown_calls: open.length, usage };
}

const refusal = (error: unknown): { ok: false; code: ReasonCode; exit: 2 | 10; message: string } => {
  if (!(error instanceof LedgerError)) throw error;
  return { ok: false, code: error.code, exit: error.code === "CAP_STOP" ? CAP_STOP_EXIT : 2, message: error.message };
};

/**
 * Writes the lease's stop-submits line before settle or reconcileLate reads its journal. The batch client writes a batch's
 * submit line and then reads the journal for this line before it sends, so of a settle and a submit that race, at least
 * one sees the other: the settle finds the batch pending, or the submit stops before anything is sent. A settled lease
 * never takes another batch.
 */
function stopSubmits(journal: string, lease_id: string): void {
  withJournalLock(journal, () => {
    if (!batchFigures(journal, lease_id).submits_stopped) appendBatchLine(journal, { lease_id, batch_id: STOP_SUBMITS, event: "cancel", at: new Date().toISOString() });
  });
}

export function createSpend(ctx: SpendContext) {
  const now = () => (ctx.now ? ctx.now() : new Date());

  /** Opens the lease admit and admitBeside hand out; only admitBeside passes beside, after its cancel-first checks. */
  function open(item: string, worstMicros: number, route: MeterRoute, beside?: string): Admitted {
    if (!isMicros(worstMicros) || worstMicros === 0) return { ok: false, code: "E_USAGE", exit: 2, message: "a worst case must be a positive whole number of micro-dollars, not " + String(worstMicros) };
    if (route.kind === "proxy" && ctx.local === null) return { ok: false, code: "E_USAGE", exit: 2, message: "a proxy lease needs this machine's local ledger, which the metering proxy settles calls into" };
    try {
      const lease = openLease(ctx.record, route.kind === "proxy" ? ctx.local : null, {
        item,
        run_id: ctx.run_id,
        amount_micros: worstMicros,
        ...(beside !== undefined ? { beside } : {}),
        ...(route.kind !== "proxy" ? { ttl_ms: LONG_LEASE_TTL_MS } : {}),
        now: now(),
        ...(ctx.requireAdmission ? { requireAdmission: ctx.requireAdmission } : {}),
        ...(ctx.warn ? { warn: ctx.warn } : {}),
      });
      return { ok: true, lease: { lease_id: lease.lease_id, item, run_id: ctx.run_id, reserved_micros: lease.reserved_micros, expires_at: lease.expires_at, route } };
    } catch (error) {
      return refusal(error);
    }
  }

  /** Leases item for the run at worstMicros. A refusal never leases: CAP_STOP exits 10, anything else exits 2. A lease beside another opens only through admitBeside. */
  function admit(item: string, worstMicros: number, route: MeterRoute = { kind: "proxy" }): Admitted {
    return open(item, worstMicros, route);
  }

  /**
   * The live retry of a batch lease's work (decision E1): a lease on the same item, opened beside the batch lease while it
   * stays open at its whole reservation. Refused unless the batch journal has stopped the lease's submits, has a cancel
   * line for every batch not yet done, and holds no batch that could still run with no cancel sent to the provider: one
   * still being submitted (no sent or ended line), one whose cancel landed before its sent line and whose submit has not
   * yet recorded cancelling it at the provider (no cancel line after its sent line), or one whose create call failed in a
   * way that may have made it (ended send_unknown), which has no id to cancel. So nothing new can start on the batch
   * side. Such a batch holds the fallback until the lease expires and reconcileLate closes it. The item's cap bounds the held batch
   * reservation and worstMicros together: a retry that does not fit is CAP_STOP (exit 10), and leases nothing.
   */
  function admitBeside(held: SpendLease, worstMicros: number, route: MeterRoute = { kind: "proxy" }): Admitted {
    if (held.route.kind !== "batch") return { ok: false, code: "E_USAGE", exit: 2, message: "only a batch lease's work falls back to live calls; lease " + held.lease_id + " is metered by " + held.route.kind };
    try {
      const b = batchFigures(held.route.journal, held.lease_id);
      const running = b.pending.filter((id) => !b.cancelled.includes(id));
      if (!b.submits_stopped || running.length) return { ok: false, code: "E_BATCH_FALLBACK", exit: 2, message: "lease " + held.lease_id + (b.submits_stopped ? " still has batch " + running.join(", ") + " running with no cancel line" : " has not stopped its submits") + " in " + held.route.journal + "; cancel every batch with the batch client's cancelAll before a live retry" };
      const lines = batchLines(held.route.journal, held.lease_id);
      const sentAt = (id: string) => lines.findIndex((l) => l.batch_id === id && l.event === "sent");
      const sending = b.pending.filter((id) => sentAt(id) === -1 || !lines.some((l, i) => i > sentAt(id) && l.batch_id === id && l.event === "cancel"));
      if (sending.length) return { ok: false, code: "E_BATCH_FALLBACK", exit: 2, message: "batch " + sending.join(", ") + " of lease " + held.lease_id + " is still being submitted, or its submit has not yet cancelled it at the provider, so it could run behind a live retry; wait for that submit to finish, then admit the retry again (if its process died, the lease closes through reconcileLate after it expires)" };
      const unknown = [...new Set(lines.filter((l) => l.event === "ended" && l.state === "send_unknown").map((l) => l.batch_id))];
      if (unknown.length) return { ok: false, code: "E_BATCH_FALLBACK", exit: 2, message: "batch " + unknown.join(", ") + " of lease " + held.lease_id + " ended send_unknown: the provider may have made it, and with no id it cannot be cancelled, so a live retry could pay for the same work twice; the lease closes through reconcileLate after it expires" };
    } catch (error) {
      return refusal(error);
    }
    return open(held.item, worstMicros, route, held.lease_id);
  }

  /**
   * Closes a lease from its metered journal; on a batch lease it first stops the lease's submits (stopSubmits). There is no usage argument: what was spent is what the proxy, the batch
   * journal or the L1 ledger metered. A batch that is not done is E_SPEND_PENDING and stays open at its reservation.
   */
  function settle(lease: SpendLease): Settled {
    try {
      if (lease.route.kind === "proxy") {
        if (ctx.local === null) return { ok: false, code: "E_USAGE", message: "a proxy lease settles from this machine's local ledger" };
        return { ok: true, close: settleLease(ctx.record, ctx.local, lease.lease_id, ctx.warn) };
      }
      if (now() >= new Date(lease.expires_at)) return { ok: false, code: "E_SPEND_LATE", message: "lease " + lease.lease_id + " expired at " + lease.expires_at + "; its spend closes through reconcileLate with the owner's words, never through settle" };
      let figures: { spent_micros: number; unknown_micros: number; unknown_calls: number; usage: TokenUsage };
      if (lease.route.kind === "batch") {
        if (batchFigures(lease.route.journal, lease.lease_id).batches === 0) return { ok: false, code: "E_SPEND_PENDING", message: "lease " + lease.lease_id + " has no submitted batch in " + lease.route.journal + "; it stays open at " + usd(lease.reserved_micros) + " and can still submit" };
        stopSubmits(lease.route.journal, lease.lease_id);
        const b = batchFigures(lease.route.journal, lease.lease_id);
        if (b.pending.length) return { ok: false, code: "E_SPEND_PENDING", message: "lease " + lease.lease_id + " waits on batch " + b.pending.join(", ") + "; it stays open at its full " + usd(lease.reserved_micros) + " until every batch is done" };
        if (b.no_result.length) return { ok: false, code: "E_SPEND_PENDING", message: "batch " + b.no_result.join(", ") + " of lease " + lease.lease_id + " ended with no result file, so its spend is unknown; the lease stays open at " + usd(lease.reserved_micros) + " and closes at that reservation through reconcileLate after it expires" };
        figures = { spent_micros: b.spent_micros, unknown_micros: 0, unknown_calls: 0, usage: b.usage };
      } else figures = l1Figures(lease.route.ledger);
      const item = lease.lease_id.replace(/\.\d{4}\.[0-9a-f]{6}$/, "");
      const seq = Number(/\.(\d{4})\.[0-9a-f]{6}$/.exec(lease.lease_id)?.[1]);
      const close: CloseFile = { schema: 1, kind: "close", item, seq, lease_id: lease.lease_id, how: "settled", ...figures, closed_at: now().toISOString() };
      return { ok: true, close: importSettlement(ctx.record, close, ctx.warn) };
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return { ok: false, code: error.code, message: error.message };
    }
  }

  /**
   * Closes an expired batch or L1 lease from its journal, with the owner's words. A batch closes at its downloaded spend,
   * or at the whole reservation when a batch ended with no result file; an L1 lease at its settled spend plus every open
   * reserve in full. Unknown spend is charged at its reservation, never at zero. A batch with a submit line and no sent
   * line on an expired lease (its client died between the two) is ended here as send_unknown.
   */
  function reconcileLate(lease: SpendLease, quotes: Quote[]): Settled {
    if (lease.route.kind === "proxy") return { ok: false, code: "E_USAGE", message: "a proxy lease settles from the local ledger on its machine; only batch and L1 leases close late from their journals" };
    if (now() < new Date(lease.expires_at)) return { ok: false, code: "E_LEASE_UNSETTLED", message: "lease " + lease.lease_id + " is live until " + lease.expires_at + ", so reconcileLate leaves it and its submits alone; settle it, or reconcile it after it expires" };
    try {
      let spent: number;
      if (lease.route.kind === "batch") {
        const journal = lease.route.journal;
        stopSubmits(journal, lease.lease_id);
        withJournalLock(journal, () => {
          const lines = batchLines(journal, lease.lease_id);
          for (const id of batchFigures(journal, lease.lease_id).pending) if (!lines.some((l) => l.batch_id === id && l.event === "sent")) appendBatchLine(journal, { lease_id: lease.lease_id, batch_id: id, event: "ended", state: "send_unknown", at: now().toISOString() });
        });
        const b = batchFigures(journal, lease.lease_id);
        if (b.pending.length) return { ok: false, code: "E_SPEND_PENDING", message: "lease " + lease.lease_id + " still waits on batch " + b.pending.join(", ") + "; it stays committed at " + usd(lease.reserved_micros) };
        spent = b.batches === 0 || b.no_result.length ? Math.max(lease.reserved_micros, b.spent_micros) : b.spent_micros;
      } else {
        const f = l1Figures(lease.route.ledger);
        spent = f.spent_micros + f.unknown_micros;
      }
      const source = lease.route.kind === "batch" ? lease.route.journal : lease.route.ledger;
      return { ok: true, close: reconcileLease(ctx.record, { lease_id: lease.lease_id, spent_micros: spent, quotes, source, now: now() }) };
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return { ok: false, code: error.code, message: error.message };
    }
  }

  return { admit, admitBeside, settle, reconcileLate };
}

export type Spend = ReturnType<typeof createSpend>;
