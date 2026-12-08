// The budget ledger's operations across its two tiers (plan v3.2, "Admission without a shared lock"). An approval
// records a line item's cap with the owner's words. A run leases the item: the first lease binds the item to that run,
// and a new lease waits until the previous one is settled or reconciled. The local ledger holds a lease's calls against
// its amount, and the lease closes into the approval record. Nothing here releases an allowance whose spend is unknown.
//
// Several invocations can spend from one item as named stages of a shared budget (LeaseRequest.stage). The first stage
// leases everything the item has left as the shared budget, in the record, under the run id sharedRun(item). Every stage
// after it, in the same process or another, attaches to that lease. A stage's plan is admitted and its calls are held in
// this machine's local ledger, which is the tier with a lock. A stage settles alone and writes nothing to the record;
// the budget's lease closes into the record once, when it is settled with no stage open.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { ReasonCode } from "../../errors/codes.ts";
import { rigAdmission } from "../../rig/admission.ts";
import type { Lease } from "../../types.ts";
import { admitLease, programSkills } from "./envelope.ts";
import { STAGE_STOP_SCOPE, type LocalLedger } from "./local.ts";
import { isMicros, usd } from "./money.ts";
import { capStopRefusal, checkQuotes, holderBound, isHolder, isRecordFile, isSkillList, isTime, ITEM_NAME, LedgerError, listItems, readItem, writeOnce, type Admission, type ApprovalFile, type CloseFile, type Holder, type ItemState, type LeaseFile, type Quote, type RecordFile, type StopFile } from "./record.ts";

export const DEFAULT_LEASE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_LEASE_TTL_MS = 7 * DEFAULT_LEASE_TTL_MS;
const ESCALATE = "a human must approve a cap and record it with their exact words (docs/budget-ledger.md); on Capy, ask your Captain through a needs-you report";

/** A stable id for this machine that does not publish /etc/machine-id itself. */
export function machineId(): string {
  try {
    return "m-" + createHash("sha256").update(readFileSync("/etc/machine-id", "utf8").trim()).digest("hex").slice(0, 16);
  } catch {
    return "host-" + hostname();
  }
}

function read(record: string, item: string): ItemState {
  try {
    return readItem(record, item);
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError("E_LEDGER_RECORD", "reading line item " + item + " in the approval record " + record + " failed: " + (error as Error).message);
  }
}

function write(record: string, file: RecordFile, code: ReasonCode = "E_LEDGER_RECORD"): ReturnType<typeof writeOnce> {
  try {
    return writeOnce(record, file);
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(code, "writing " + file.kind + " " + file.seq + " of line item " + file.item + " to the approval record " + record + " failed: " + (error as Error).message);
  }
}

const sameQuotes = (a: Quote[] | undefined, b: Quote[]) => JSON.stringify(a) === JSON.stringify(b);
/** The refusal for a shared budget asked to leave the machine whose local ledger holds its stages. */
export const sharedHere = (lease: LeaseFile, what: string): LedgerError =>
  new LedgerError("E_USAGE", "lease " + lease.lease_id + " is the shared budget of line item " + lease.item + ": its stages are held in one machine's local ledger, so it cannot be " + what + "; settle its stages and the budget on machine " + lease.machine_id);

const closeText = (c: CloseFile) => c.how + " at " + usd(c.spent_micros) + " spent and " + usd(c.unknown_micros) + " unknown";

/**
 * Records a line item's first cap (init) or a higher one (raise). Retrying the same approval returns the recorded one.
 * An init may join the item to a program's envelope and name the skills that share its spend; that never changes.
 * mirror runs after every check and before the write, so no approval is recorded until the mirror succeeds.
 */
export function recordApproval(record: string, a: { action: "init" | "raise"; item: string; cap_micros: number; quotes: Quote[]; admission?: Admission; program?: string; skills?: string[]; now?: Date }, mirror?: () => void): ApprovalFile {
  if (!isMicros(a.cap_micros) || a.cap_micros === 0) throw new LedgerError("E_USAGE", "a cap must be a positive amount of dollars");
  if (a.action === "init" && a.admission !== "required" && a.admission !== "warn") throw new LedgerError("E_USAGE", "init needs --admission required or --admission warn");
  if (a.action === "raise" && a.admission !== undefined) throw new LedgerError("E_USAGE", "a line item's admission is fixed at init; raise cannot change it");
  if (a.action === "raise" && (a.program !== undefined || a.skills !== undefined)) throw new LedgerError("E_USAGE", "a line item's program and skills are fixed at init; raise cannot change them");
  if ((a.program === undefined) !== (a.skills === undefined)) throw new LedgerError("E_USAGE", "an item joins a program with both --program and --skills");
  if (a.skills !== undefined && !isSkillList(a.skills)) throw new LedgerError("E_USAGE", "--skills names one or more distinct skills of the program");
  checkQuotes(a.quotes);
  if (a.program !== undefined) {
    const skills = programSkills(record, a.program);
    const missing = a.skills!.find((s) => !skills.includes(s));
    if (missing) throw new LedgerError("E_USAGE", "program " + a.program + " has no skill " + missing + "; its skills are " + skills.join(", "));
  }
  const state = read(record, a.item);
  const last = state.approvals.at(-1);
  const sameMembership = last?.program === a.program && JSON.stringify(last?.skills) === JSON.stringify(a.skills);
  if (last && last.action === a.action && last.cap_micros === a.cap_micros && last.admission === a.admission && sameMembership && sameQuotes(last.quotes, a.quotes)) return last;
  if (a.action === "init" && last) throw new LedgerError("E_USAGE", "line item " + a.item + " already has an approved cap of " + usd(last.cap_micros) + "; record a higher one with gstack-evals ledger raise");
  if (a.action === "raise" && !last) throw new LedgerError("E_LEDGER_MISSING", "line item " + a.item + " has no approved cap to raise in " + record + "; " + ESCALATE);
  if (last && a.cap_micros <= last.cap_micros) throw new LedgerError("E_USAGE", "raise records a higher cap; line item " + a.item + " is already at " + usd(last.cap_micros));
  const file: ApprovalFile = { schema: a.program ? 2 : 1, kind: "approval", item: a.item, seq: state.approvals.length + 1, action: a.action, cap_micros: a.cap_micros, quotes: a.quotes, ...(a.admission ? { admission: a.admission } : {}), ...(a.program ? { program: a.program, skills: a.skills } : {}), recorded_at: (a.now ?? new Date()).toISOString() };
  mirror?.();
  if (typeof write(record, file) === "object") throw new LedgerError("E_LEDGER_RECORD", "another approval for line item " + a.item + " was recorded at the same moment; read gstack-evals ledger status, then record again if it is still needed");
  return file;
}

/**
 * Refuses a lease the item cannot take. Leases on an item are one at a time, with one exception: a lease beside another
 * names the item's one open lease, of the same run, which is not itself beside a third. Both count in full until each
 * closes, so the cap bounds the two together.
 */
function admit(record: string, state: ItemState, run_id: string, beside?: string): void {
  if (state.cap_micros === null) throw new LedgerError("E_LEDGER_MISSING", "no approved cap is on record for line item " + state.item + " in " + record + "; " + ESCALATE);
  if (state.run_id !== null && state.run_id !== run_id) throw new LedgerError("E_ITEM_BOUND", "line item " + state.item + " is bound to run " + state.run_id + ", so run " + run_id + " cannot spend from it");
  const stop = capStopRefusal(state);
  if (stop) throw stop;
  if (beside !== undefined) {
    const open = state.leases.filter((l) => l.close === null).map((l) => l.lease);
    if (open.length === 1 && open[0]!.lease_id === beside && open[0]!.beside === undefined) return;
    throw new LedgerError("E_LEASE_UNSETTLED", "a lease beside " + beside + " needs it to be the one open lease on line item " + state.item + ", not itself beside another; the item's open leases are " + (open.map((l) => l.lease_id).join(", ") || "none"));
  }
  const open = state.open;
  if (open) {
    throw new LedgerError(
      "E_LEASE_UNSETTLED",
      "lease " + open.lease_id + " on line item " + state.item + " (machine " + open.machine_id + ", " + usd(open.reserved_micros) + ") is still open; settle it with gstack-evals ledger settle --lease " + open.lease_id + " on that machine, or, if the machine or its local ledger is gone, the owner reconciles it with gstack-evals ledger reconcile --lease " + open.lease_id,
    );
  }
}

/** A lease of the run, on any line item, that names a holder in another run directory than dir. */
export function rivalHolder(record: string, run_id: string, dir: string): LeaseFile | null {
  for (const item of listItems(record)) {
    const rival = read(record, item).leases.find(({ lease }) => lease.run_id === run_id && lease.holder !== undefined && lease.holder.dir !== dir);
    if (rival) return rival.lease;
  }
  return null;
}

const toLease = (f: LeaseFile, state: Lease["state"]): Lease => ({ lease_id: f.lease_id, line_item: f.item, run_id: f.run_id, machine_id: f.machine_id, reserved_micros: f.reserved_micros, expires_at: f.expires_at, state });

export interface LeaseRequest {
  item: string;
  run_id: string;
  /** The holder: this machine by default, or the sealed workflow a lease is exported to. */
  machine_id?: string;
  /** The driver launch that holds the lease; its run directory binds the run (holderBound). */
  holder?: Holder;
  /** Defaults to everything the line item has left. */
  amount_micros?: number;
  /** The one open lease of the run this lease opens beside (a cancelled batch's fallback); see admit. */
  beside?: string;
  ttl_ms?: number;
  now?: Date;
  /** Checks the lease's admission record on an item initialized with an admission mode; defaults to U20's rigAdmission(). */
  requireAdmission?: RequireAdmission;
  /** Receives a warning, such as RIG_UNPROVEN on a warn item, without stopping the lease. */
  warn?: (code: ReasonCode, message: string) => void;
  /**
   * Names this lease as one stage of the item's shared budget, such as smoke or pilot. amount_micros is then the
   * stage's plan, by default everything the budget has left, and the returned lease's id is the stage's. Needs a local
   * ledger, and takes no holder, beside or machine_id: a shared budget lives on one machine.
   */
  stage?: string;
}

/** The run id a line item's shared budget is leased under in the record. */
export const sharedRun = (item: string): string => "shared:" + item;

/**
 * The seam U20 fills (GSTA-8, decision 3): runs before a lease is written and returns why the lease is not admitted,
 * or null. The admission record for a lease sits in its slot, <record>/items/<item>/admission-<slot>.json, so it can
 * be written before the lease whose id it shares up to the id's random suffix.
 */
export type RequireAdmission = (record: string, lease: LeaseFile) => string | null;

/**
 * Leases a line item for a run, in the record and, when given, in this machine's local ledger. A lease on a program's
 * item is admitted against the program's envelope first (envelope.ts), so it is refused before anything is written
 * when it would take the program or one of the item's skills past its ceiling. Its admission counts only until the
 * lease's expiry, so a lease whose expiry passes before it is written is refused with E_ENVELOPE_LATE.
 */
export function openLease(record: string, local: LocalLedger | null, req: LeaseRequest): Lease {
  return toLease(req.stage === undefined ? leaseItem(record, local, req, false) : openStage(record, local, req), "open");
}

/**
 * Opens one stage of the item's shared budget. It attaches to the item's open shared lease, or leases the budget first
 * when the item has none: two first stages at the same moment race for the lease's slot in the record, and the one that
 * loses attaches to the winner's. On an item with an admission mode, the budget's admission record is checked at every
 * stage. The stage's own admission against the budget is LocalLedger.openStage's one transaction.
 */
function openStage(record: string, local: LocalLedger | null, req: LeaseRequest): LeaseFile {
  const stage = req.stage!;
  if (local === null) throw new LedgerError("E_USAGE", "a stage of a shared budget is held in this machine's local ledger, so it cannot be exported; lease it with --ledger");
  if (req.holder !== undefined || req.beside !== undefined) throw new LedgerError("E_USAGE", "a stage of a shared budget takes no holder and opens beside no lease");
  if (req.machine_id !== undefined && req.machine_id !== machineId()) throw new LedgerError("E_USAGE", "a shared budget lives on one machine, so a stage cannot be leased for machine " + req.machine_id);
  if (!ITEM_NAME.test(stage)) throw new LedgerError("E_USAGE", "a stage name is lowercase letters, digits, dots, hyphens and underscores, such as smoke or pilot, not " + JSON.stringify(stage));
  if (req.amount_micros !== undefined && (!isMicros(req.amount_micros) || req.amount_micros === 0)) throw new LedgerError("CAP_STOP", "stage " + stage + " of line item " + req.item + " asks for " + String(req.amount_micros) + ", which is not a positive amount of dollars");
  const run = sharedRun(req.item);
  for (let attempt = 0; ; attempt++) {
    const state = read(record, req.item);
    const open = state.leases.filter((l) => l.close === null).map((l) => l.lease);
    let budget = open.length === 1 && open[0]!.shared ? open[0]! : null;
    if (budget) {
      const stop = capStopRefusal(state);
      if (stop) throw stop;
      if (budget.machine_id !== machineId()) throw new LedgerError("E_LEASE_UNSETTLED", "the shared budget " + budget.lease_id + " of line item " + req.item + " is held on machine " + budget.machine_id + "; run its stages there, or settle it there before leasing here");
      const unproven = state.admission && (req.requireAdmission ?? rigAdmission())(record, budget);
      if (unproven && state.admission === "required") throw new LedgerError("E_RIG_UNPROVEN", "line item " + req.item + " requires admission: " + unproven);
      if (unproven) req.warn?.("RIG_UNPROVEN", "line item " + req.item + " leased without admission: " + unproven);
      awaitHeld(local, budget.lease_id);
    } else {
      const left = (state.cap_micros ?? 0) - state.committed_micros;
      if (state.cap_micros !== null && req.amount_micros !== undefined && req.amount_micros > left) {
        throw new LedgerError("CAP_STOP", "line item " + req.item + " has " + usd(Math.max(left, 0)) + " left of its " + usd(state.cap_micros) + " cap (" + usd(state.committed_micros) + " committed); stage " + stage + " asks for " + usd(req.amount_micros));
      }
      try {
        budget = leaseItem(record, local, { item: req.item, run_id: run, ...(req.ttl_ms !== undefined ? { ttl_ms: req.ttl_ms } : {}), ...(req.now ? { now: req.now } : {}), ...(req.requireAdmission ? { requireAdmission: req.requireAdmission } : {}), ...(req.warn ? { warn: req.warn } : {}) }, true);
      } catch (error) {
        const raced = error instanceof LedgerError && error.code === "E_LEASE_UNSETTLED" && attempt < 2 && read(record, req.item).leases.some((l) => l.close === null && l.lease.shared);
        if (raced) continue;
        throw error;
      }
    }
    return local.openStage(budget, { stage, run_id: req.run_id, ...(req.amount_micros !== undefined ? { plan_micros: req.amount_micros } : {}) });
  }
}

/**
 * Waits a moment for the local ledger to hold a shared budget the record already shows: the stage that leased it
 * writes the record first and its local ledger right after, so a second stage at the same moment can read the record
 * between the two. A ledger that still does not hold it is another ledger, and LocalLedger.openStage refuses it.
 */
function awaitHeld(local: LocalLedger, lease_id: string): void {
  for (let i = 0; i < 40 && local.getLease(lease_id) === null; i++) Bun.sleepSync(50);
}

/**
 * What a new stage of the item's shared budget could plan, for a preflight that leases nothing: with an open shared
 * budget, its amount less what its stages hold in the local ledger (E_LEASE_UNSETTLED when this ledger does not hold
 * the budget, CAP_STOP after a cap stop on it); with none, what the item has left in the record. With `run_id`, a
 * stage that run left open is not counted: a resumed run settles it before its next stage leases. Its closed stages
 * count like any other, so the caller compares the room with what the run's cap has left after their spend.
 */
export function stageRoom(record: string, local: LocalLedger | null, item: string, run_id?: string): { budget: string | null; room_micros: number } {
  const state = read(record, item);
  const stop = capStopRefusal(state);
  if (stop) throw stop;
  const open = state.leases.filter((l) => l.close === null).map((l) => l.lease);
  const budget = open.find((l) => l.shared);
  if (!budget) return { budget: null, room_micros: Math.max(0, (state.cap_micros ?? 0) - state.committed_micros) };
  if (budget.machine_id !== machineId()) throw new LedgerError("E_LEASE_UNSETTLED", "the shared budget " + budget.lease_id + " of line item " + item + " is held on machine " + budget.machine_id + "; run its stages there, or settle it there before leasing here");
  if (local === null || local.getLease(budget.lease_id) === null) throw new LedgerError("E_LEASE_UNSETTLED", "shared budget " + budget.lease_id + " of line item " + item + " is not in the local ledger" + (local ? " " + local.path : "") + "; its stages and their spend are in the local ledger that leased it, so run this stage with that --ledger");
  const stages = local.stages(budget.lease_id);
  const stopped = [budget.lease_id, ...stages.map((s) => s.stage_id)].find((id) => local.stagedStop(id) !== undefined);
  if (stopped) throw new LedgerError("CAP_STOP", "shared budget " + budget.lease_id + " of line item " + item + " hit a cap stop on " + stopped + "; a cap stop is not retried, so no new stage is admitted on it");
  return { budget: budget.lease_id, room_micros: Math.max(0, budget.reserved_micros - stages.reduce((sum, s) => sum + (s.run_id === run_id && s.state === "open" ? 0 : s.committed_micros), 0)) };
}

/**
 * The cap stop a recovered lease settles with. A stage whose proxy journaled a live CAP_STOP refusal (journalCapStops)
 * stopped on its cap even when the run died before it could say so, so its close carries the stop and no later
 * stage of the budget is admitted. A probe that recovery itself makes is never journaled, so it gives no stop.
 */
export function journaledStop(local: LocalLedger, lease_id: string, journaled: { cap_stops?: readonly string[] }): string | undefined {
  return local.stageBudget(lease_id) !== null && (journaled.cap_stops ?? []).includes(lease_id) ? STAGE_STOP_SCOPE : undefined;
}

/** Leases a line item in the record and the local ledger: a run's own lease, or with shared the item's shared budget. */
function leaseItem(record: string, local: LocalLedger | null, req: LeaseRequest, shared: boolean): LeaseFile {
  if (req.holder !== undefined && !isHolder(req.holder)) throw new LedgerError("E_USAGE", "a lease's holder names its run directory's absolute path and a launch nonce");
  const state = read(record, req.item);
  admit(record, state, req.run_id, req.beside);
  const rival = req.holder && rivalHolder(record, req.run_id, req.holder.dir);
  if (rival) throw holderBound(rival, req.holder!);
  const cap = state.cap_micros!;
  const left = cap - state.committed_micros;
  const amount = req.amount_micros ?? left;
  if (!isMicros(amount) || amount === 0 || amount > left) {
    throw new LedgerError("CAP_STOP", "line item " + req.item + " has " + usd(Math.max(left, 0)) + " left of its " + usd(cap) + " cap (" + usd(state.committed_micros) + " committed); this lease asks for " + (isMicros(amount) ? usd(amount) : String(amount)));
  }
  const ttl = req.ttl_ms ?? DEFAULT_LEASE_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_LEASE_TTL_MS) throw new LedgerError("E_USAGE", "a lease's time to live must be a whole number of milliseconds from 1 to " + MAX_LEASE_TTL_MS + " (7 days), not " + ttl);
  const now = req.now ?? new Date();
  const seq = state.leases.length + 1;
  const file: LeaseFile = {
    schema: shared ? 2 : 1,
    kind: "lease",
    item: req.item,
    seq,
    lease_id: req.item + "." + String(seq).padStart(4, "0") + "." + randomBytes(3).toString("hex"),
    run_id: req.run_id,
    machine_id: req.machine_id ?? machineId(),
    ...(req.holder ? { holder: req.holder } : {}),
    ...(req.beside !== undefined ? { beside: req.beside } : {}),
    ...(shared ? { shared: true as const } : {}),
    reserved_micros: amount,
    expires_at: new Date(now.getTime() + ttl).toISOString(),
    created_at: now.toISOString(),
  };
  const unproven = state.admission && (req.requireAdmission ?? rigAdmission())(record, file);
  if (unproven && state.admission === "required") throw new LedgerError("E_RIG_UNPROVEN", "line item " + req.item + " requires admission: " + unproven);
  if (unproven) req.warn?.("RIG_UNPROVEN", "line item " + req.item + " leased without admission: " + unproven);
  if (state.program !== null) {
    admitLease(record, state, file, { now });
    if (Date.now() >= Date.parse(file.expires_at)) throw new LedgerError("E_ENVELOPE_LATE", "lease " + file.lease_id + " on line item " + req.item + " was admitted, but its expiry at " + file.expires_at + " passed before it was written, so it is not written and no call can spend against it; lease again");
  }
  if (typeof write(record, file) === "object") {
    admit(record, read(record, req.item), req.run_id, req.beside);
    throw new LedgerError("E_LEASE_UNSETTLED", "another lease on line item " + req.item + " was written at the same moment; read gstack-evals ledger status");
  }
  try {
    local?.addLease(file);
  } catch (error) {
    let held: ReturnType<LocalLedger["getLease"]> | undefined;
    try {
      held = local!.getLease(file.lease_id);
    } catch {}
    if (held === null) {
      const zero: CloseFile = { schema: 1, kind: "close", item: file.item, seq: file.seq, lease_id: file.lease_id, how: "settled", spent_micros: 0, unknown_micros: 0, unknown_calls: 0, usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 }, closed_at: now.toISOString() };
      if (typeof write(record, zero, "E_LEASE_UNSETTLED") !== "object") {
        throw new LedgerError("E_LEDGER_PATH", "lease " + file.lease_id + " was recorded, but the local ledger " + local!.path + " could not hold it (" + (error as Error).message + "); no call can spend against it, so it is closed at $0. Fix the local ledger and lease again. The new lease takes slot " + (file.seq + 1) + ", so on an item with --admission required it needs an admission record for that slot.");
      }
    }
    if (!held || JSON.stringify(held.file) !== JSON.stringify(file)) {
      throw new LedgerError("E_LEASE_UNSETTLED", "lease " + file.lease_id + " is in the approval record, but the local ledger " + local!.path + " failed while adding it (" + (error as Error).message + "); settle it on this machine once its ledger works, or the owner reconciles it after it expires at " + file.expires_at);
    }
  }
  return file;
}

const itemOf = (lease_id: string) => lease_id.replace(/\.\d{4}\.[0-9a-f]{6}$/, "");
const stopOn = (state: ItemState, lease_id: string) => state.stops.find((s) => s.lease_id === lease_id)?.scope;

/** Finds a lease in the record by id: the id is <item>.<slot>.<suffix>. */
function findLease(record: string, lease_id: string): { state: ItemState; lease: LeaseFile; close: CloseFile | null } {
  const item = itemOf(lease_id);
  const state = ITEM_NAME.test(item) && item !== lease_id ? read(record, item) : null;
  const entry = state?.leases.find((l) => l.lease.lease_id === lease_id);
  if (!state || !entry) throw new LedgerError("E_LEASE_UNSETTLED", "no lease " + lease_id + " in the approval record " + record + "; check --ledger-record");
  return { state, ...entry };
}

/**
 * Records a cap stop on a lease's item in the record, written and fsynced in the lease's slot before the caller answers
 * the session it refuses. The first stop on a lease stands: a later call returns it unchanged.
 */
export function recordStop(record: string, lease_id: string, scope: string, at: Date = new Date()): StopFile {
  const { lease } = findLease(record, lease_id);
  const stop: StopFile = { schema: 1, kind: "stop", item: lease.item, seq: lease.seq, lease_id, run_id: lease.run_id, scope, at: at.toISOString() };
  const result = write(record, stop);
  return typeof result === "object" ? (result.conflict as StopFile) : stop;
}

/**
 * The lease export for a sealed workflow that cannot reach the record: the open lease's file, passed as a dispatch
 * input. A shared budget is never exported: its stages live in the local ledger that leased it, so a worker holding
 * an export would see none of them and could close the budget at $0 while they are open.
 */
export function exportLease(record: string, lease_id: string): LeaseFile {
  const { lease, close } = findLease(record, lease_id);
  if (close) throw new LedgerError("E_LEASE_CLOSED", "lease " + lease_id + " is already " + closeText(close));
  if (lease.shared) throw sharedHere(lease, "exported");
  return lease;
}

/** Warns with LEASE_OVERSPENT when a close holds more than its lease reserved, which a call billed above its reservation causes. */
function warnOverspent(lease: LeaseFile, close: CloseFile, warn?: (code: ReasonCode, message: string) => void): void {
  const held = close.spent_micros + close.unknown_micros;
  if (held > lease.reserved_micros) warn?.("LEASE_OVERSPENT", "lease " + lease.lease_id + " closes at " + usd(held) + ", above the " + usd(lease.reserved_micros) + " it reserved: a provider billed a call above its reservation, and the close records the real spend");
}

/**
 * The scope of the stop the record holds on a lease, or undefined when it holds none or does not hold the lease, as on
 * a worker that cannot reach the envelope host's record.
 */
export function recordedStop(record: string, lease_id: string): string | undefined {
  const item = itemOf(lease_id);
  if (item === lease_id || !ITEM_NAME.test(item) || !listItems(record).includes(item)) return undefined;
  return stopOn(read(record, item), lease_id);
}

/**
 * Closes a lease from this machine's local ledger into the record. Idempotent by lease id: a retry writes the same
 * bytes. With record null, for a workflow that cannot reach the record, it only returns the close as the settle artifact.
 * A close above the lease's amount is recorded as it is, with a LEASE_OVERSPENT warning. cap_stop, the scope of a cap
 * stop the lease closed on, goes into the close, and so does the scope of a stop record on the lease, so no new lease on
 * the item is admitted after it. The local ledger keeps the first stop it is given, by stageStop or with the staged
 * close, so a retry writes it even when the record holds no stop record, as after a stop that could not be written. A
 * stop written after the close is in the record leaves the close as written, so a retry answers it. When the record
 * already holds the close this ledger staged, give or take cap_stop, as after a settle cut between the record write and
 * markClosed, the settle answers the record's close and marks the local lease closed. A stop the record does not hold
 * yet, given here or kept in this ledger, is then written as the lease's stop record, which refuses every new lease.
 */
export function settleLease(record: string | null, local: LocalLedger, lease_id: string, warn?: (code: ReasonCode, message: string) => void, cap_stop?: string): CloseFile {
  const budget = local.stageBudget(lease_id);
  if (budget !== null) {
    const close = local.stageClose(lease_id, cap_stop);
    const scope = close.cap_stop ?? cap_stop ?? local.stagedStop(lease_id);
    if (scope && record !== null) recordStop(record, budget, scope);
    warnOverspent(local.getLease(lease_id)!.file, close, warn);
    local.markClosed(lease_id, "settled");
    return close;
  }
  let scope = cap_stop;
  if (record !== null) {
    const { state, lease, close: prior } = findLease(record, lease_id);
    const held = local.getLease(lease_id);
    if (prior && !held) return prior;
    const recorded = stopOn(state, lease_id);
    scope ??= recorded;
    if (prior && held?.close && sameClose(prior, held.close)) {
      const stop = scope ?? local.stagedStop(lease_id);
      if (stop && !prior.cap_stop && !recorded) recordStop(record, lease_id, stop);
      if (held.state === "closing") local.markClosed(lease_id, "settled");
      warnOverspent(lease, prior, warn);
      return prior;
    }
  }
  const close = local.stageClose(lease_id, scope);
  warnOverspent(local.getLease(lease_id)!.file, close, warn);
  if (record === null) return close;
  const result = write(record, close, "E_LEASE_UNSETTLED");
  if (typeof result === "object") throw new LedgerError("E_SETTLE_CONFLICT", "lease " + lease_id + " is already " + closeText(result.conflict as CloseFile) + " in the approval record; this settle says " + closeText(close));
  local.markClosed(lease_id, "settled");
  return close;
}

/** Two closes of one lease that differ at most in cap_stop. */
function sameClose(a: CloseFile, b: CloseFile): boolean {
  const { cap_stop: _a, ...x } = a;
  const { cap_stop: _b, ...y } = b;
  return JSON.stringify(x) === JSON.stringify(y);
}

const SETTLED_KEYS = "closed_at,how,item,kind,lease_id,schema,seq,spent_micros,unknown_calls,unknown_micros,usage";
const USAGE_KEYS = "cache_read,cache_write,input,output,reasoning";
const keysOf = (o: object | null) => (o === null || typeof o !== "object" ? "" : Object.keys(o).sort().join());

/**
 * Copies a sealed workflow's settle artifact into the record. Idempotent: the same artifact again is present. The record
 * is write-once, so only the exact shape a local ledger stages is accepted, holding no more unknown charge than the lease
 * reserved. Spend above the lease, from a call billed above its reservation, is recorded with a LEASE_OVERSPENT warning.
 * The scope of a stop record on the lease goes into the close as cap_stop, or else the artifact's own cap_stop. A stop
 * written after a close with no cap_stop was imported leaves that close as written, so the same artifact is present.
 */
export function importSettlement(record: string, artifact: unknown, warn?: (code: ReasonCode, message: string) => void): CloseFile {
  if (!isRecordFile(artifact) || artifact.kind !== "close") throw new LedgerError("E_USAGE", "the settle artifact is not a lease close");
  const { state, lease, close: prior } = findLease(record, artifact.lease_id);
  if (lease.shared) throw sharedHere(lease, "closed from a settle artifact");
  const { cap_stop, ...settled } = artifact;
  const usage = settled.usage as Record<string, unknown> | null;
  const shaped = keysOf(settled) === SETTLED_KEYS && isTime(settled.closed_at) && keysOf(usage) === USAGE_KEYS && Object.values(usage!).every(isMicros);
  if (!shaped || settled.how !== "settled" || settled.item !== lease.item || settled.seq !== lease.seq || settled.unknown_micros > lease.reserved_micros) {
    throw new LedgerError("E_USAGE", "the settle artifact for " + settled.lease_id + " is not a settled close of the lease in the approval record " + record + " with at most its " + usd(lease.reserved_micros) + " held for unknown calls");
  }
  const scope = prior && !prior.cap_stop && !cap_stop ? undefined : stopOn(state, settled.lease_id) ?? cap_stop;
  const close: CloseFile = scope ? { ...settled, cap_stop: scope } : settled;
  if (prior && JSON.stringify(prior) !== JSON.stringify(close)) throw new LedgerError("E_SETTLE_CONFLICT", "lease " + close.lease_id + " is already " + closeText(prior) + "; the artifact says " + closeText(close));
  const result = write(record, close, "E_LEASE_UNSETTLED");
  if (typeof result === "object") throw new LedgerError("E_SETTLE_CONFLICT", "lease " + close.lease_id + " is already " + closeText(result.conflict as CloseFile) + "; the artifact says " + closeText(close));
  warnOverspent(lease, close, warn);
  return close;
}

/**
 * The owner's settlement of a lease whose machine or local ledger is gone: their figure, their words and the provider
 * usage export it came from, with its sha256. Until it is recorded the lease's whole amount stays committed. It waits
 * until the lease has expired, so a machine that comes back cannot spend beside a replacement worker. The scope of a stop
 * record on the lease goes into the close as cap_stop.
 */
export function reconcileLease(record: string, r: { lease_id: string; spent_micros: number; quotes: Quote[]; source: string; now?: Date }): CloseFile {
  checkQuotes(r.quotes);
  if (!isMicros(r.spent_micros)) throw new LedgerError("E_USAGE", "--spent must be an amount of dollars");
  let source_sha256: string;
  try {
    source_sha256 = createHash("sha256").update(readFileSync(r.source)).digest("hex");
  } catch (error) {
    throw new LedgerError("E_USAGE", "--source must be the provider usage export file the owner settled from: " + (error as Error).message);
  }
  const { state, lease, close: prior } = findLease(record, r.lease_id);
  if (prior?.how === "reconciled" && prior.spent_micros === r.spent_micros && prior.source_sha256 === source_sha256 && sameQuotes(prior.quotes, r.quotes)) return prior;
  const now = r.now ?? new Date();
  const scope = stopOn(state, r.lease_id);
  if (!prior && now < new Date(lease.expires_at)) {
    throw new LedgerError("E_LEASE_UNSETTLED", "lease " + r.lease_id + " can still admit calls on machine " + lease.machine_id + " until " + lease.expires_at + "; settle it there, or reconcile it after it expires");
  }
  const close: CloseFile = {
    schema: 1,
    kind: "close",
    item: lease.item,
    seq: lease.seq,
    lease_id: r.lease_id,
    how: "reconciled",
    spent_micros: r.spent_micros,
    unknown_micros: 0,
    unknown_calls: 0,
    usage: null,
    closed_at: now.toISOString(),
    quotes: r.quotes,
    source: r.source,
    source_sha256,
    ...(scope ? { cap_stop: scope } : {}),
  };
  const result = prior ? { conflict: prior } : write(record, close);
  if (typeof result === "object") throw new LedgerError("E_SETTLE_CONFLICT", "lease " + r.lease_id + " is already " + closeText(result.conflict as CloseFile) + "; this reconcile says " + closeText(close));
  return close;
}

export interface ItemStatus {
  item: string;
  cap_micros: number | null;
  admission: Admission | null;
  committed_micros: number;
  left_micros: number;
  run_id: string | null;
  open_lease: Lease | null;
  leases: number;
  approval: ApprovalFile | null;
}

/** Every line item in the record, or only the one named, so a damaged item elsewhere does not hide it. */
export function ledgerStatus(record: string, only?: string): ItemStatus[] {
  return listItems(record).filter((item) => only === undefined || item === only).map((item) => {
    const s = read(record, item);
    return {
      item,
      cap_micros: s.cap_micros,
      admission: s.admission,
      committed_micros: s.committed_micros,
      left_micros: (s.cap_micros ?? 0) - s.committed_micros,
      run_id: s.run_id,
      open_lease: s.open && toLease(s.open, "open"),
      leases: s.leases.length,
      approval: s.approvals.at(-1) ?? null,
    };
  });
}
