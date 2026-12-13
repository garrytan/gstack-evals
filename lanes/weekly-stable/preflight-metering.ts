// Copyright (c) 2026 Garry Tan. MIT License.
// Metered live provider preflight for weekly-stable: routes every weekly Check B probe through MeteringProxy against a
// durable quick/laneb/runner/ledger.ts JSONL sub-ledger bounded by the weekly item's approved cap and remaining room,
// without mutating the L1 host item ledger before host-bind or violating extendsMirror on the host mirror.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { appendRow, fromMicros, Ledger, readRows, toMicros, totals as ledgerTotals, type Row } from "../../quick/laneb/runner/ledger.ts";
import {
  PreflightGateError,
  runPreflightGate,
  type FetchLike,
  type PreflightGateReport,
  type PreflightTarget,
  type SelftestRunner,
} from "../../src/rig/preflight-gate.ts";
import { reconcileJournal } from "../../src/runner/proxy/metering-proxy.ts";
import type { CallOutcome, CellAttempt, LedgerReply, Reservation, ReservationLedger, TokenUsage } from "../../src/types.ts";
import { isItem, MODELS, modelOfItem } from "./pins.ts";
import { capOf } from "./plan.ts";
import { weeklyProvidersForModel } from "./prepare-run.ts";

/** Default per-probe allowance ceiling for weekly preflight checks ($0.25; real 1-call probes reserve ~$0.001-$0.008). */
export const WEEKLY_PREFLIGHT_PROBE_ALLOWANCE_MICROS = 250_000;

export interface WeeklyPreflightOptions {
  work?: string;
  env?: Record<string, string | undefined>;
  preflightFetch?: FetchLike;
  preflightSelftest?: SelftestRunner;
  preflightTargets?: readonly PreflightTarget[];
  preflightLedger?: string;
  preflightJournal?: string;
  itemLedger?: string;
  requireItemLedger?: boolean;
  preflightCapMicros?: number;
  probeAllowanceMicros?: number;
  timeoutMs?: number;
  failFast?: boolean;
}

export interface WeeklyPreflightReceipt {
  kind: "preflight_probe";
  item: string;
  run_id: string;
  lease_id: string;
  ledger: string;
  journal: string;
  ok: boolean;
  code: PreflightGateReport["code"];
  reason: string | null;
  attempted: number;
  succeeded: number;
  failed: number;
  reserved_micros: number;
  spent_micros: number;
  unknown_micros: number;
  unknown_calls: number;
  cap_stop: boolean;
  ledger_settled_micros: number;
  ledger_open_reserved_micros: number;
  probes: Array<{
    provider: string;
    model: string;
    ok: boolean;
    status: number | null;
    code: string | null;
    failure_kind: string | null;
    reservation_id: string | null;
    reserved_micros: number;
    spent_micros: number;
    unknown_micros: number;
  }>;
  recorded_at: string;
}

const USAGE_KEYS = ["input", "output", "reasoning", "cache_read", "cache_write"] as const;
const isNonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const flat = (value: unknown): string => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify(Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))));
};
const writeJsonAtomic = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
};

/** Builds the exact probe model and OpenRouter provider pin for one weekly wing so Check B validates
 *  the wing's actual pinned model and routing policy (e.g. google/gemini-4-neon-20261118 on google-vertex/global ZDR). */
export function weeklyPreflightSpec(item: string): {
  providers: ReturnType<typeof weeklyProvidersForModel>;
  models: Partial<Record<ReturnType<typeof weeklyProvidersForModel>[number], string>>;
  providerPins: Partial<Record<ReturnType<typeof weeklyProvidersForModel>[number], string>>;
  apiFormats: Partial<Record<ReturnType<typeof weeklyProvidersForModel>[number], "chat" | "messages">>;
} {
  const model = modelOfItem(item);
  const providers = weeklyProvidersForModel(model);
  const route = providers[0]!;
  const spec = MODELS[model];
  const providerPin = "providerPin" in spec && typeof spec.providerPin === "string" ? spec.providerPin : undefined;
  const apiFormats = route === "openrouter" ? ({ openrouter: "messages" } as const) : {};
  return {
    providers,
    models: { [route]: spec.id },
    providerPins: providerPin ? { [route]: providerPin } : {},
    apiFormats,
  };
}

/** Path to a weekly part work directory's durable preflight JSONL ledger. */
export const preflightLedgerPathForWork = (work: string) => join(work, "preflight", "ledger.jsonl");

/** Path to the durable sibling preflight JSONL ledger beside an item ledger (used when no --work is passed). */
export const preflightSiblingLedgerPath = (itemLedgerPath: string) =>
  join(dirname(itemLedgerPath), basename(itemLedgerPath, ".jsonl") + ".preflight.jsonl");

/** Non-approval preflight reserve/settle rows recorded in a specific preflight JSONL ledger file. */
export function preflightLedgerRowsForFile(path: string, item: string): Row[] {
  if (!existsSync(path)) return [];
  const rows = readRows(path);
  const approval = rows.findLast((r) => r.kind === "approval");
  if (approval && approval.item !== item) {
    throw new Error("E_USAGE preflight ledger " + path + " belongs to " + approval.item + ", not " + item);
  }
  return rows.filter((r) => r.kind === "reserve" || r.kind === "settle");
}

/** Non-approval preflight reserve/settle rows recorded for a weekly work directory, for guardWork spend accounting. */
export function preflightLedgerRows(work: string, item: string): Row[] {
  return preflightLedgerRowsForFile(preflightLedgerPathForWork(work), item);
}

function workDirFromHostMirrorPath(ledgerPath: string): string | null {
  const abs = resolve(ledgerPath);
  if (basename(abs) === "ledger.jsonl" && basename(dirname(abs)) === "host") {
    return dirname(dirname(abs));
  }
  return null;
}

function mirrorPathFromHostPointer(ledgerPath: string): string | null {
  const ptrPath = resolve(ledgerPath) + ".host.json";
  if (!existsSync(ptrPath)) return null;
  try {
    const ptr = JSON.parse(readRowsRaw(ptrPath)) as { mirror?: unknown };
    if (typeof ptr.mirror === "string" && ptr.mirror.trim()) return resolve(ptr.mirror);
  } catch {}
  return null;
}

function ledgerApprovalItem(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const approval = readRows(path).findLast((r) => r.kind === "approval");
    return approval ? String(approval.item) : null;
  } catch {
    return null;
  }
}

/** Discovers every durable preflight sub-ledger path associated with an item across work/, the base item ledger
 *  (and its .host.json mirror or host/ledger.jsonl parent work dir), matching LEDGER, and WEEKLY_LEDGERS. */
export function preflightLedgerPathsForItem(
  item: string,
  opts: {
    work?: string;
    itemLedgerPath?: string | null;
    env?: Record<string, string | undefined>;
    extra?: readonly (string | undefined)[];
  } = {},
): string[] {
  const seen = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (!p) return;
    const r = resolve(p);
    if (!seen.has(r)) seen.add(r);
  };
  const addForBaseLedger = (basePath: string) => {
    add(preflightSiblingLedgerPath(basePath));
    const mirrorWork = workDirFromHostMirrorPath(basePath);
    if (mirrorWork) add(preflightLedgerPathForWork(mirrorWork));
    const mirror = mirrorPathFromHostPointer(basePath);
    if (mirror) {
      add(preflightSiblingLedgerPath(mirror));
      const mw = workDirFromHostMirrorPath(mirror);
      if (mw) add(preflightLedgerPathForWork(mw));
    }
  };
  if (opts.work) add(preflightLedgerPathForWork(opts.work));
  if (opts.itemLedgerPath) addForBaseLedger(opts.itemLedgerPath);
  const env = opts.env ?? process.env;
  const envLedger = env.LEDGER?.trim();
  if (envLedger) {
    const absEnv = resolve(envLedger);
    const sib = preflightSiblingLedgerPath(absEnv);
    const envMirror = mirrorPathFromHostPointer(absEnv);
    const matchesItem =
      ledgerApprovalItem(absEnv) === item ||
      (envMirror !== null && ledgerApprovalItem(envMirror) === item) ||
      ledgerApprovalItem(sib) === item;
    if (matchesItem) addForBaseLedger(absEnv);
  }
  const ledgerDir = env.WEEKLY_LEDGERS?.trim();
  if (ledgerDir) {
    addForBaseLedger(join(resolve(ledgerDir), item + ".jsonl"));
  }
  for (const p of opts.extra ?? []) add(p);
  return [...seen];
}

/** Reads and deduplicates all preflight reserve/settle rows across every discovered sub-ledger for an item. */
export function readAllPreflightRowsForItem(
  item: string,
  opts: {
    work?: string;
    itemLedgerPath?: string | null;
    env?: Record<string, string | undefined>;
    extra?: readonly (string | undefined)[];
    exclude?: readonly string[];
  } = {},
): Row[] {
  const excluded = new Set((opts.exclude ?? []).map((p) => resolve(p)));
  const seenKeys = new Set<string>();
  const out: Row[] = [];
  for (const p of preflightLedgerPathsForItem(item, opts)) {
    if (excluded.has(p) || !existsSync(p)) continue;
    for (const r of preflightLedgerRowsForFile(p, item)) {
      const key = r.kind + ":" + r.id;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push(r);
    }
  }
  return out;
}

function rowsUsedMicros(rows: readonly Row[]): number {
  const reserved = new Map<string, number>();
  const settled = new Map<string, number>();
  for (const r of rows) {
    if (r.kind === "reserve") reserved.set(r.id, r.usd_micros);
    if (r.kind === "settle") settled.set(r.id, r.usd_micros);
  }
  let used = 0;
  for (const v of settled.values()) used += v;
  for (const [id, v] of reserved) {
    if (!settled.has(id)) used += v;
  }
  return used;
}

interface ItemCeiling {
  capMicros: number;
  usedMicros: number;
  done: boolean;
}

function resolveItemLedgerPath(
  item: string,
  work: string | undefined,
  env: Record<string, string | undefined>,
  explicitItemLedger: string | undefined,
): string | null {
  if (explicitItemLedger !== undefined) {
    const p = resolve(explicitItemLedger);
    if (!existsSync(p)) throw new Error("E_LEDGER_MISSING item ledger does not exist: " + p);
    return p;
  }
  const envLedger = env.LEDGER?.trim();
  if (envLedger) {
    const p = resolve(envLedger);
    if (existsSync(p)) return p;
    if (work && existsSync(join(work, "host", "ledger.jsonl"))) return join(work, "host", "ledger.jsonl");
    if (existsSync(p + ".host.json")) {
      try {
        const ptr = JSON.parse(readRowsRaw(p + ".host.json")) as { mirror?: unknown };
        if (typeof ptr.mirror === "string" && existsSync(ptr.mirror)) return ptr.mirror;
      } catch {}
    }
    throw new Error("E_LEDGER_MISSING LEDGER does not exist: " + p);
  }
  if (work && existsSync(join(work, "host", "ledger.jsonl"))) return join(work, "host", "ledger.jsonl");
  const ledgerDir = env.WEEKLY_LEDGERS?.trim();
  if (ledgerDir) {
    const p = join(resolve(ledgerDir), item + ".jsonl");
    if (existsSync(p)) return p;
  }
  return null;
}

function readRowsRaw(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function readItemCeiling(path: string, item: string): ItemCeiling {
  const rows = readRows(path);
  const approval = rows.findLast((r) => r.kind === "approval");
  if (!approval || approval.item !== item) {
    throw new Error("E_LEDGER_MISSING item ledger " + path + " has no approval row for " + item);
  }
  const maxItemCap = toMicros(capOf(item));
  if (approval.usd_micros > maxItemCap) {
    throw new Error("E_USAGE item ledger " + path + " cap $" + fromMicros(approval.usd_micros) + " exceeds " + item + " cap $" + capOf(item));
  }
  const t = ledgerTotals(rows);
  const done = rows.some((r) => r.kind === "note" && r.id === "done");
  return { capMicros: t.capMicros, usedMicros: t.settledMicros + t.openReservedMicros, done };
}

/** ReservationLedger adapter over quick/laneb/runner/ledger.ts enforcing approved item room, per-run preflight ceiling,
 *  idempotent reserves/settles, and fail-closed open holds for unknown outcomes. */
export class WeeklyPreflightLedger implements ReservationLedger {
  private readonly ledger: Ledger;

  constructor(
    readonly path: string,
    readonly item: string,
    private readonly opts: {
      defaultCapMicros: number;
      itemCeiling: ItemCeiling | null;
      requireItemLedger?: boolean;
      activeLeaseId: string;
      activeLeaseCapMicros: number;
      siblingPreflightPaths?: readonly string[];
    },
  ) {
    this.ledger = new Ledger(path, item);
  }

  ensureApproved(): void {
    const rows = readRows(this.path);
    const maxItemCap = toMicros(capOf(this.item));
    if (!rows.length) {
      const cap = Math.max(0, Math.min(this.opts.defaultCapMicros, maxItemCap));
      this.ledger.approve(fromMicros(cap), {
        approved_by: "weekly-preflight",
        source: "weekly preflight reservation bounded by " + this.item + " approved cap",
        kind_detail: "weekly_preflight",
      });
      return;
    }
    const approval = rows.findLast((r) => r.kind === "approval");
    if (!approval || approval.item !== this.item) {
      throw new Error("E_LEDGER_MISSING preflight ledger " + this.path + " is not approved for " + this.item);
    }
    if (approval.usd_micros > maxItemCap) {
      throw new Error("E_USAGE preflight ledger " + this.path + " cap exceeds " + this.item + " approved cap");
    }
  }

  status() {
    return this.ledger.status();
  }

  private toReservation(rows: Row[], reserveRow: Row): Reservation {
    const settleRow = rows.find((r) => r.kind === "settle" && r.id === reserveRow.id);
    const unknownRow = rows.find((r) => r.kind === "note" && r.id === reserveRow.id + ":unknown");
    return {
      reservation_id: reserveRow.id,
      idempotency_key: String(reserveRow.idempotency_key ?? ""),
      lease_id: String(reserveRow.lease_id ?? ""),
      cell: reserveRow.cell as CellAttempt,
      max_micros: reserveRow.usd_micros,
      state: settleRow ? "settled" : unknownRow ? "unknown" : "reserved",
      spent_micros: settleRow ? settleRow.usd_micros : null,
      usage: settleRow ? ((settleRow.usage as TokenUsage) ?? null) : null,
    };
  }

  async reserve(request: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply> {
    if (!isNonNegInt(request.max_micros)) {
      return { ok: false, code: "E_INTERNAL", message: "max_micros must be a non-negative integer" };
    }
    if (this.opts.requireItemLedger && !this.opts.itemCeiling) {
      return { ok: false, code: "E_LEDGER_MISSING", message: "weekly preflight requires an approved item ledger for " + this.item };
    }
    const rows = readRows(this.path);
    const prior = rows.find((r) => r.kind === "reserve" && r.idempotency_key === request.idempotency_key);
    if (prior) {
      if (prior.lease_id !== request.lease_id || prior.usd_micros !== request.max_micros || flat(prior.cell) !== flat(request.cell)) {
        return { ok: false, code: "E_RESERVE_CONFLICT", message: "idempotency_key reused with conflicting lease, cell, or max_micros" };
      }
      return { ok: true, reservation: this.toReservation(rows, prior) };
    }

    const t = ledgerTotals(rows);
    const pfUsed = t.settledMicros + t.openReservedMicros;
    const selfResolved = resolve(this.path);
    const seenOther = new Set<string>();
    const otherRows: Row[] = [];
    for (const p of this.opts.siblingPreflightPaths ?? []) {
      const rp = resolve(p);
      if (rp === selfResolved || !existsSync(rp)) continue;
      for (const r of preflightLedgerRowsForFile(rp, this.item)) {
        const key = r.kind + ":" + r.id;
        if (seenOther.has(key)) continue;
        seenOther.add(key);
        otherRows.push(r);
      }
    }
    const totalPfUsed = pfUsed + rowsUsedMicros(otherRows);
    const pfDone = rows.some((r) => r.kind === "note" && r.id === "done");
    const pfLeft = pfDone ? 0 : t.capMicros - totalPfUsed;

    const ceilings = [pfLeft];
    if (request.lease_id === this.opts.activeLeaseId) {
      const leaseReserved = new Map<string, number>();
      const leaseSettled = new Map<string, number>();
      for (const r of rows) {
        if (r.lease_id !== request.lease_id) continue;
        if (r.kind === "reserve") leaseReserved.set(r.id, r.usd_micros);
        if (r.kind === "settle") leaseSettled.set(r.id, r.usd_micros);
      }
      let leaseUsed = 0;
      for (const v of leaseSettled.values()) leaseUsed += v;
      for (const [id, v] of leaseReserved) {
        if (!leaseSettled.has(id)) leaseUsed += v;
      }
      ceilings.push(this.opts.activeLeaseCapMicros - leaseUsed);
    }
    if (this.opts.itemCeiling) {
      const itemLeft = this.opts.itemCeiling.done
        ? 0
        : this.opts.itemCeiling.capMicros - this.opts.itemCeiling.usedMicros - totalPfUsed;
      ceilings.push(itemLeft);
    }

    const effectiveRoom = Math.min(...ceilings);
    if (request.max_micros > effectiveRoom) {
      return {
        ok: false,
        code: "CAP_STOP",
        message: "weekly preflight probe reserve " + request.max_micros + " micros exceeds remaining approved room " + Math.max(0, effectiveRoom) + " micros for " + this.item,
      };
    }

    const reservationId = "preflight:" + request.idempotency_key;
    const held = this.ledger.reserve(reservationId, request.max_micros, {
      kind_detail: "preflight_probe",
      lease_id: request.lease_id,
      idempotency_key: request.idempotency_key,
      cell: request.cell,
    });
    if (!held.ok) {
      return { ok: false, code: held.reason === "cap" ? "CAP_STOP" : "E_RESERVE_CONFLICT", message: held.reason };
    }
    return {
      ok: true,
      reservation: {
        reservation_id: reservationId,
        idempotency_key: request.idempotency_key,
        lease_id: request.lease_id,
        cell: request.cell,
        max_micros: request.max_micros,
        state: "reserved",
        spent_micros: null,
        usage: null,
      },
    };
  }

  async settle(reservation_id: string, outcome: CallOutcome): Promise<LedgerReply> {
    const rows = readRows(this.path);
    const reserveRow = rows.find((r) => r.kind === "reserve" && r.id === reservation_id);
    if (!reserveRow) {
      return { ok: false, code: "E_INTERNAL", message: "unknown preflight reservation " + reservation_id };
    }
    const settleRow = rows.find((r) => r.kind === "settle" && r.id === reservation_id);
    const unknownRow = rows.find((r) => r.kind === "note" && r.id === reservation_id + ":unknown");

    if (outcome.kind === "spent") {
      if (!isNonNegInt(outcome.spent_micros) || !USAGE_KEYS.every((k) => isNonNegInt(outcome.usage?.[k]))) {
        return { ok: false, code: "E_INTERNAL", message: "settle spent_micros and usage fields must be non-negative integers" };
      }
      if (unknownRow) {
        return { ok: false, code: "E_SETTLE_CONFLICT", message: "reservation " + reservation_id + " is already marked unknown" };
      }
      if (settleRow) {
        if (settleRow.usd_micros === outcome.spent_micros && flat(settleRow.usage) === flat(outcome.usage)) {
          return { ok: true, reservation: this.toReservation(rows, reserveRow) };
        }
        return { ok: false, code: "E_SETTLE_CONFLICT", message: "reservation " + reservation_id + " already settled with different outcome" };
      }
      const res = this.ledger.settle(reservation_id, outcome.spent_micros, {
        kind_detail: "preflight_probe",
        lease_id: reserveRow.lease_id,
        usage: outcome.usage,
      });
      if (!res.ok) {
        return { ok: false, code: "E_SETTLE_CONFLICT", message: res.reason };
      }
      return {
        ok: true,
        reservation: {
          reservation_id,
          idempotency_key: String(reserveRow.idempotency_key ?? ""),
          lease_id: String(reserveRow.lease_id ?? ""),
          cell: reserveRow.cell as CellAttempt,
          max_micros: reserveRow.usd_micros,
          state: "settled",
          spent_micros: outcome.spent_micros,
          usage: outcome.usage,
        },
      };
    }

    if (settleRow) {
      return { ok: false, code: "E_SETTLE_CONFLICT", message: "reservation " + reservation_id + " is already settled" };
    }
    if (unknownRow) {
      return { ok: true, reservation: this.toReservation(rows, reserveRow) };
    }
    appendRow(this.path, {
      ts: new Date().toISOString(),
      item: this.item,
      kind: "note",
      id: reservation_id + ":unknown",
      usd_micros: 0,
      kind_detail: "preflight_probe_unknown",
      reservation_id,
      lease_id: reserveRow.lease_id,
    });
    return {
      ok: true,
      reservation: {
        reservation_id,
        idempotency_key: String(reserveRow.idempotency_key ?? ""),
        lease_id: String(reserveRow.lease_id ?? ""),
        cell: reserveRow.cell as CellAttempt,
        max_micros: reserveRow.usd_micros,
        state: "unknown",
        spent_micros: null,
        usage: null,
      },
    };
  }
}

let activeLoopbackUsers = 0;
let savedGlobalFetch: typeof globalThis.fetch | null = null;

function isNativeFetch(fn: unknown): boolean {
  return typeof fn === "function" && /\[native code\]/.test(Function.prototype.toString.call(fn));
}

function loopbackHttpFetch(url: URL, init?: RequestInit): Promise<Response> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    const bodyBuf =
      typeof init?.body === "string"
        ? Buffer.from(init.body, "utf8")
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : init?.body != null
            ? Buffer.from(String(init.body), "utf8")
            : undefined;
    if (bodyBuf !== undefined && !headers["content-length"]) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: Number(url.port),
        path: url.pathname + url.search,
        method: init?.method ?? "GET",
        headers,
        signal: init?.signal ?? undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) outHeaders.append(k, item);
            } else if (v !== undefined) {
              outHeaders.set(k, v);
            }
          }
          resolvePromise(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: outHeaders }));
        });
        res.on("error", rejectPromise);
      },
    );
    req.on("error", rejectPromise);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

async function withLoopbackFetch<T>(fn: () => Promise<T>): Promise<T> {
  if (savedGlobalFetch === null && !isNativeFetch(globalThis.fetch)) {
    const orig = globalThis.fetch;
    savedGlobalFetch = orig;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/^http:\/\/127\.0\.0\.1:\d+\//.test(raw)) {
        if (input instanceof Request) {
          const reqHeaders = new Headers(input.headers);
          if (init?.headers) new Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
          const body =
            init?.body !== undefined
              ? init.body
              : input.method !== "GET" && input.method !== "HEAD"
                ? new Uint8Array(await input.clone().arrayBuffer())
                : undefined;
          return loopbackHttpFetch(new URL(raw), { ...init, method: init?.method ?? input.method, headers: reqHeaders, body });
        }
        return loopbackHttpFetch(new URL(raw), init);
      }
      return orig(input, init);
    }) as typeof globalThis.fetch;
  }
  activeLoopbackUsers++;
  try {
    return await fn();
  } finally {
    activeLoopbackUsers--;
    if (activeLoopbackUsers === 0 && savedGlobalFetch !== null) {
      globalThis.fetch = savedGlobalFetch;
      savedGlobalFetch = null;
    }
  }
}

/** Runs the weekly pre-fleet gate (Check A selftest + Check B metered live probe) bounded by the weekly item's approved
 *  cap and remaining ledger room, reconciling the proxy journal before and after every attempt (success, failure, or retry). */
export async function enforceWeeklyPreflightGate(item: string, opts: WeeklyPreflightOptions = {}): Promise<PreflightGateReport> {
  const spec = weeklyPreflightSpec(item);
  const env = opts.env ?? process.env;
  const work = opts.work ? resolve(opts.work) : undefined;
  const probeAllowanceMicros = opts.probeAllowanceMicros ?? WEEKLY_PREFLIGHT_PROBE_ALLOWANCE_MICROS;
  if (!isNonNegInt(probeAllowanceMicros)) {
    throw new Error("E_USAGE probeAllowanceMicros must be a non-negative integer");
  }
  if (opts.preflightCapMicros !== undefined && !isNonNegInt(opts.preflightCapMicros)) {
    throw new Error("E_USAGE preflightCapMicros must be a non-negative integer");
  }

  const providerEnvKey: Record<string, string> = {
    anthropic: "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
    gemini: "GEMINI_API_KEY",
  };
  const activeProviders = opts.preflightTargets
    ? [...new Set(opts.preflightTargets.map((t) => t.provider))]
    : spec.providers;
  const hasAnyProviderKey = activeProviders.some((p) => {
    const k = providerEnvKey[p];
    return Boolean(k && env[k]?.trim());
  });
  const requireItemLedger = opts.requireItemLedger ?? !opts.preflightFetch;
  const itemLedgerPath = resolveItemLedgerPath(item, work, env, opts.itemLedger);
  if (requireItemLedger && !itemLedgerPath && hasAnyProviderKey) {
    throw new Error(
      "E_LEDGER_MISSING weekly preflight requires an approved item ledger (set LEDGER, WEEKLY_LEDGERS, or host/ledger.jsonl) before live provider checks",
    );
  }

  let tempDir: string | null = null;
  let pfLedgerPath: string;
  let journalPath: string;
  let receiptPath: string | null;

  if (opts.preflightLedger) {
    pfLedgerPath = resolve(opts.preflightLedger);
    journalPath = opts.preflightJournal
      ? resolve(opts.preflightJournal)
      : join(dirname(pfLedgerPath), basename(pfLedgerPath, ".jsonl") + ".journal.ndjson");
    receiptPath = join(dirname(pfLedgerPath), basename(pfLedgerPath, ".jsonl") + ".receipt.json");
  } else if (work) {
    const pfDir = join(work, "preflight");
    pfLedgerPath = join(pfDir, "ledger.jsonl");
    journalPath = opts.preflightJournal ? resolve(opts.preflightJournal) : join(pfDir, "journal.ndjson");
    receiptPath = join(pfDir, "receipt.json");
  } else if (itemLedgerPath) {
    const stem = basename(itemLedgerPath, ".jsonl");
    const dir = dirname(itemLedgerPath);
    pfLedgerPath = preflightSiblingLedgerPath(itemLedgerPath);
    journalPath = opts.preflightJournal ? resolve(opts.preflightJournal) : join(dir, stem + ".preflight.journal.ndjson");
    receiptPath = join(dir, stem + ".preflight.receipt.json");
  } else {
    tempDir = mkdtempSync(join(tmpdir(), "weekly-preflight-"));
    pfLedgerPath = join(tempDir, "ledger.jsonl");
    journalPath = opts.preflightJournal ? resolve(opts.preflightJournal) : join(tempDir, "journal.ndjson");
    receiptPath = null;
  }

  const itemCeiling =
    itemLedgerPath && resolve(itemLedgerPath) !== resolve(pfLedgerPath)
      ? readItemCeiling(itemLedgerPath, item)
      : null;

  const targetCount = opts.preflightTargets?.length ?? spec.providers.length;
  const maxItemCapMicros = toMicros(capOf(item));
  const defaultCapMicros =
    opts.preflightCapMicros !== undefined ? Math.min(opts.preflightCapMicros, maxItemCapMicros) : maxItemCapMicros;
  const runId = "weekly-pf-" + randomBytes(6).toString("hex");
  const leaseId = "lease-" + runId;
  const activeLeaseCapMicros =
    opts.preflightCapMicros !== undefined
      ? Math.min(opts.preflightCapMicros, Math.max(1, targetCount) * probeAllowanceMicros)
      : Math.max(1, targetCount) * probeAllowanceMicros;

  const siblingPreflightPaths = preflightLedgerPathsForItem(item, {
    work,
    itemLedgerPath,
    env,
    extra: opts.itemLedger ? [preflightSiblingLedgerPath(resolve(opts.itemLedger))] : [],
  }).filter((p) => resolve(p) !== resolve(pfLedgerPath));

  const pfLedger = new WeeklyPreflightLedger(pfLedgerPath, item, {
    defaultCapMicros,
    itemCeiling,
    requireItemLedger,
    activeLeaseId: leaseId,
    activeLeaseCapMicros,
    siblingPreflightPaths,
  });

  let report: PreflightGateReport | null = null;
  try {
    mkdirSync(dirname(pfLedgerPath), { recursive: true });
    mkdirSync(dirname(journalPath), { recursive: true });
    if (!requireItemLedger || itemLedgerPath) {
      pfLedger.ensureApproved();
    }
    if (existsSync(journalPath)) {
      const priorReconcile = await reconcileJournal(journalPath, pfLedger);
      if (priorReconcile.refused.length > 0) {
        const first = priorReconcile.refused[0]!;
        throw new Error(first.code + " preflight journal reconciliation failed: " + first.message);
      }
    }

    report = await withLoopbackFetch(() =>
      runPreflightGate({
        ...(opts.preflightTargets
          ? {
              providers: [...new Set(opts.preflightTargets.map((t) => t.provider))],
              targets: opts.preflightTargets,
            }
          : {
              providers: spec.providers,
              models: spec.models,
              providerPins: spec.providerPins,
              apiFormats: spec.apiFormats,
            }),
        env,
        fetchImpl: opts.preflightFetch,
        selftest: opts.preflightSelftest,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.failFast !== undefined ? { failFast: opts.failFast } : {}),
        metering: {
          ledger: pfLedger,
          leaseId,
          runId,
          journal: journalPath,
          probeAllowanceMicros,
        },
      }),
    );

    if (existsSync(journalPath)) {
      const postReconcile = await reconcileJournal(journalPath, pfLedger);
      if (postReconcile.refused.length > 0) {
        const first = postReconcile.refused[0]!;
        throw new Error(first.code + " preflight journal reconciliation failed: " + first.message);
      }
    }

    if (receiptPath) {
      const st = existsSync(pfLedgerPath)
        ? pfLedger.status()
        : { settledMicros: 0, openReservedMicros: 0 };
      const m = report.providers?.metering;
      const receipt: WeeklyPreflightReceipt = {
        kind: "preflight_probe",
        item,
        run_id: runId,
        lease_id: leaseId,
        ledger: pfLedgerPath,
        journal: journalPath,
        ok: report.ok,
        code: report.code,
        reason: report.reason,
        attempted: m?.attempted ?? report.providers?.results.length ?? 0,
        succeeded: m?.succeeded ?? report.providers?.results.filter((r) => r.ok).length ?? 0,
        failed: m?.failed ?? report.providers?.results.filter((r) => !r.ok).length ?? 0,
        reserved_micros: m?.reservedMicros ?? 0,
        spent_micros: m?.spentMicros ?? 0,
        unknown_micros: m?.unknownMicros ?? 0,
        unknown_calls: m?.unknownCalls ?? 0,
        cap_stop: m?.capStop ?? report.code === "CAP_STOP",
        ledger_settled_micros: st.settledMicros,
        ledger_open_reserved_micros: st.openReservedMicros,
        probes: (report.providers?.results ?? []).map((r) => ({
          provider: r.provider,
          model: r.model,
          ok: r.ok,
          status: r.status,
          code: r.code,
          failure_kind: r.kind,
          reservation_id: r.metering?.reservationId ?? null,
          reserved_micros: r.metering?.reservedMicros ?? 0,
          spent_micros: r.metering?.spentMicros ?? 0,
          unknown_micros: r.metering?.unknownMicros ?? 0,
        })),
        recorded_at: new Date().toISOString(),
      };
      writeJsonAtomic(receiptPath, receipt);
    }

    if (!report.ok) {
      const code = report.code ?? "E_PREFLIGHT_GATE";
      throw new PreflightGateError(code, report.reason ?? "pre-fleet gate failed", report);
    }
    return report;
  } catch (err) {
    if (existsSync(journalPath)) {
      try {
        await reconcileJournal(journalPath, pfLedger);
      } catch {}
    }
    throw err;
  } finally {
    if (tempDir) {
      let openMicros = 0;
      try {
        if (existsSync(pfLedgerPath)) openMicros = pfLedger.status().openReservedMicros;
      } catch {
        openMicros = 1;
      }
      if (openMicros === 0) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }
}

async function runCli(argv: string[]): Promise<number> {
  const opt = (flag: string): string | undefined => {
    const i = argv.indexOf("--" + flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const item = opt("item");
  if (!item || !isItem(item)) {
    console.error("E_USAGE weekly preflight-metering: pass --item <weekly-item>");
    return 2;
  }
  const parseIntOpt = (name: string): number | undefined => {
    const raw = opt(name);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error("E_USAGE weekly preflight-metering: --" + name + " must be a non-negative integer");
    }
    return n;
  };
  try {
    const workArg = opt("work");
    const pfLedgerArg = opt("preflight-ledger");
    const itemLedgerArg = opt("item-ledger");
    const requireItemLedger = true;
    if (!workArg && !pfLedgerArg) {
      const resolvedItem = resolveItemLedgerPath(item, undefined, process.env, itemLedgerArg);
      if (!resolvedItem) {
        console.error(
          "E_USAGE weekly preflight-metering: pass --work, --preflight-ledger, or an approved --item-ledger/LEDGER so probe spend and open holds persist",
        );
        return 2;
      }
    }
    const report = await enforceWeeklyPreflightGate(item, {
      work: workArg,
      preflightLedger: pfLedgerArg,
      preflightJournal: opt("preflight-journal"),
      itemLedger: itemLedgerArg,
      requireItemLedger,
      probeAllowanceMicros: parseIntOpt("probe-allowance-micros"),
      preflightCapMicros: parseIntOpt("preflight-cap-micros"),
      env: process.env,
    });
    const m = report.providers?.metering;
    console.log(
      "WEEKLY_PREFLIGHT: PASS (" +
        item +
        ", spent $" +
        fromMicros(m?.spentMicros ?? 0).toFixed(6) +
        ", " +
        report.durationMs +
        "ms)",
    );
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const coded = /^(?:E_[A-Z0-9_]+|CAP_STOP)(?:\s|$)/.test(msg) ? msg : "E_PREFLIGHT_GATE " + msg;
    console.error(coded);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
