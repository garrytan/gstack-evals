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
import { existsSync, readFileSync } from "node:fs";
import type { ReasonCode } from "../errors/codes.ts";
import type { TokenUsage } from "../types.ts";
import { importSettlement, openLease, reconcileLease, settleLease, type RequireAdmission } from "./ledger/ledger.ts";
import type { LocalLedger } from "./ledger/local.ts";
import { isMicros, usd } from "./ledger/money.ts";
import { LedgerError, type CloseFile, type Quote } from "./ledger/record.ts";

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

/** One batch journal line. The batch client writes submit before it sends, and download or ended once the provider says the batch is done. */
export interface BatchLine {
  lease_id: string;
  batch_id: string;
  event: "submit" | "download" | "ended";
  at: string;
  /** download: the result file's metered spend and usage, priced by the batch client at the batch price. */
  spent_micros?: number;
  usage?: TokenUsage;
  result_sha256?: string;
  /** ended: the provider's terminal state for a batch that returned no result file (expired, failed, cancelled). */
  state?: string;
}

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

function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l) as T;
    } catch {
      throw new LedgerError("E_SPEND_JOURNAL", path + " line " + (i + 1) + " is not JSON");
    }
  });
}

/** What a batch journal says about one lease: every batch it submitted, and the spend of the ones that are done. */
export function batchFigures(journal: string, lease_id: string): { batches: number; pending: string[]; spent_micros: number; usage: TokenUsage; no_result: string[] } {
  const lines = readLines<BatchLine>(journal).filter((l) => l.lease_id === lease_id);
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
    } else if (lines.some((l) => l.event === "ended" && l.batch_id === id)) {
      noResult.push(id);
      done.add(id);
    }
  }
  if (lines.some((l) => l.event !== "submit" && !submitted.includes(l.batch_id))) throw new LedgerError("E_SPEND_JOURNAL", "lease " + lease_id + " has a download or ended line for a batch it never submitted in " + journal);
  return { batches: submitted.length, pending: submitted.filter((id) => !done.has(id)), spent_micros: spent, usage, no_result: noResult };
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

export function createSpend(ctx: SpendContext) {
  const now = () => (ctx.now ? ctx.now() : new Date());

  /** Leases item for the run at worstMicros. A refusal never leases: CAP_STOP exits 10, anything else exits 2. */
  function admit(item: string, worstMicros: number, route: MeterRoute = { kind: "proxy" }): Admitted {
    if (!isMicros(worstMicros) || worstMicros === 0) return { ok: false, code: "E_USAGE", exit: 2, message: "a worst case must be a positive whole number of micro-dollars, not " + String(worstMicros) };
    if (route.kind === "proxy" && ctx.local === null) return { ok: false, code: "E_USAGE", exit: 2, message: "a proxy lease needs this machine's local ledger, which the metering proxy settles calls into" };
    try {
      const lease = openLease(ctx.record, route.kind === "proxy" ? ctx.local : null, {
        item,
        run_id: ctx.run_id,
        amount_micros: worstMicros,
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

  /**
   * Closes a lease from its metered journal. There is no usage argument: what was spent is what the proxy, the batch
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
        const b = batchFigures(lease.route.journal, lease.lease_id);
        if (b.batches === 0) return { ok: false, code: "E_SPEND_PENDING", message: "lease " + lease.lease_id + " has no submitted batch in " + lease.route.journal + "; it stays open at " + usd(lease.reserved_micros) };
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
   * reserve in full. Unknown spend is charged at its reservation, never at zero.
   */
  function reconcileLate(lease: SpendLease, quotes: Quote[]): Settled {
    if (lease.route.kind === "proxy") return { ok: false, code: "E_USAGE", message: "a proxy lease settles from the local ledger on its machine; only batch and L1 leases close late from their journals" };
    try {
      let spent: number;
      if (lease.route.kind === "batch") {
        const b = batchFigures(lease.route.journal, lease.lease_id);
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

  return { admit, settle, reconcileLate };
}

export type Spend = ReturnType<typeof createSpend>;
