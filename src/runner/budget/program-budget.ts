// Bounded research program budgets: one authoritative SQLite ledger (and optional HTTP coordinator)
// enforcing a single cumulative pre-dispatch ceiling across runs, workers, retries, preflights,
// crashes, resumes, and unresolved unknown charges. A restart cannot create spending authority.
import { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CODES, type ReasonCode } from "../../errors/codes.ts";
import { isMicros, usd } from "../ledger/money.ts";
import { readMounts, remoteMount, type Mount } from "../ledger/paths.ts";
import { LedgerError } from "../ledger/record.ts";

const FORMAT = "gstack-evals-program-budget/1";
const REQUIRED_TABLES = ["meta", "program_auth", "program_leases", "program_reservations", "program_preflights", "program_stops"] as const;
const ADMIN_ROUTES = new Set(["/bind", "/amend", "/reconcile-unknown", "/trip-stop"]);
const SHA256_HEX = /^[0-9a-f]{64}$/, ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/, VOLATILE_MOUNT = /^(tmpfs|ramfs|devtmpfs)$/i;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS program_auth (program_id TEXT NOT NULL, auth_version INTEGER NOT NULL CHECK (auth_version >= 1), approved_scope_hash TEXT NOT NULL, ceiling_micros INTEGER NOT NULL CHECK (ceiling_micros > 0), expires_at_utc TEXT NOT NULL, stop_conditions_json TEXT NOT NULL, owner_approval_ref TEXT NOT NULL, created_at_utc TEXT NOT NULL, PRIMARY KEY (program_id, auth_version), UNIQUE (program_id, owner_approval_ref));
CREATE TABLE IF NOT EXISTS program_leases (lease_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, worker_id TEXT NOT NULL, approved_scope_hash TEXT NOT NULL, lease_micros INTEGER NOT NULL CHECK (lease_micros > 0), state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'crashed')), created_at_utc TEXT NOT NULL, closed_at_utc TEXT);
CREATE TABLE IF NOT EXISTS program_reservations (reservation_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, program_id TEXT NOT NULL, lease_id TEXT NOT NULL REFERENCES program_leases (lease_id), call_ref TEXT NOT NULL, max_micros INTEGER NOT NULL CHECK (max_micros > 0), state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'unknown')), actual_micros INTEGER CHECK (actual_micros IS NULL OR actual_micros >= 0), provider_receipt_ref TEXT, created_at_utc TEXT NOT NULL, settled_at_utc TEXT);
CREATE TABLE IF NOT EXISTS program_preflights (preflight_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, micros INTEGER NOT NULL CHECK (micros >= 0), note TEXT NOT NULL, recorded_at_utc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS program_stops (stop_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT NOT NULL, tripped_at_utc TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS program_leases_program ON program_leases (program_id, state); CREATE INDEX IF NOT EXISTS program_reservations_program ON program_reservations (program_id, state); CREATE INDEX IF NOT EXISTS program_reservations_lease ON program_reservations (lease_id, state);
CREATE INDEX IF NOT EXISTS program_preflights_program ON program_preflights (program_id); CREATE INDEX IF NOT EXISTS program_stops_program ON program_stops (program_id);`;

export interface ProgramBudgetAuth {
  program_id: string; approved_scope_hash: string; ceiling_micros: number; expires_at_utc: string;
  stop_conditions: string[]; owner_approval_ref: string; auth_version: number;
}
export interface ProgramLease {
  lease_id: string; program_id: string; worker_id: string; approved_scope_hash: string; lease_micros: number;
  used_micros: number; headroom_micros: number; state: "open" | "closed" | "crashed";
  created_at_utc: string; closed_at_utc: string | null;
}
export interface ProgramReservation {
  reservation_id: string; idempotency_key: string; program_id: string; lease_id: string; call_ref: string;
  max_micros: number; state: "reserved" | "settled" | "unknown"; actual_micros: number | null;
  provider_receipt_ref: string | null; created_at_utc: string; settled_at_utc: string | null;
}
export interface ProgramBudgetStatus {
  authority_id: string; program_id: string; auth_version: number; approved_scope_hash: string;
  expires_at_utc: string; owner_approval_ref: string; ceiling_micros: number;
  settled_micros: number; active_reserved_micros: number; unknown_micros: number; preflight_micros: number;
  open_lease_headroom_micros: number; remaining_micros: number; open_leases: ProgramLease[];
  stopped_reasons: string[]; expired: boolean; status: "active" | "exhausted" | "stopped" | "expired";
}
export interface OpenProgramBudgetOptions { now?: () => Date; mounts?: Mount[]; requireRemoteCoordinator?: boolean; }
export interface OpenLeaseRequest { program_id: string; lease_id: string; worker_id: string; approved_scope_hash: string; requested_micros: number; }
export interface ReserveCallRequest { program_id: string; lease_id: string; idempotency_key: string; call_ref: string; max_micros: number; approved_scope_hash?: string; }
export interface ProgramBudgetServer { url: string; authority_id: string; port: number; stop: () => void; }
interface Snap { auth: ProgramBudgetAuth; expires_ms: number; unspent_micros: number; status: ProgramBudgetStatus; leases: Map<string, ProgramLease>; }

const isPosInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const corruptErr = (msg: string) => new LedgerError("E_LEDGER_RECORD", `DENIED: CORRUPT_OR_AMBIGUOUS_STATE: ${msg}`);
const checkCorrupt = (cond: unknown, msg: string): void => { if (!cond) throw corruptErr(msg); };
const safeAdd = (a: number, b: number): number => { const s = a + b; checkCorrupt(Number.isSafeInteger(s), "integer overflow"); return s; };
const assertId = (v: unknown, label: string): string => { if (typeof v !== "string" || !ID_RE.test(v)) throw new LedgerError("E_USAGE", `invalid ${label}: ${JSON.stringify(v)}`); return v; };
const assertNonEmpty = (v: unknown, label: string): string => { if (typeof v !== "string" || !v.trim() || v !== v.trim()) throw new LedgerError("E_USAGE", `${label} must be a non-empty trimmed string`); return v; };

const mapSqliteErr = (err: unknown): LedgerError => err instanceof LedgerError ? err : typeof (err as { code?: unknown })?.code === "string" && /^SQLITE_(?:BUSY|LOCKED)/.test((err as { code: string }).code) ? new LedgerError("E_LEDGER_UNAVAILABLE", `DENIED: LEDGER_BUSY: ${(err as Error).message}`) : corruptErr((err as Error).message);
function volatileMount(path: string, mounts: Mount[]): string | null {
  let dir = resolve(path);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const real = realpathSync(dir), m = mounts.filter((x) => real === x.point || real.startsWith(x.point.endsWith("/") ? x.point : x.point + "/")).sort((a, b) => b.point.length - a.point.length)[0];
  return m && VOLATILE_MOUNT.test(m.type) ? m.type : null;
}
function checkExistingStat(path: string, requireExists = false): boolean {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(path); } catch (e) { if (!requireExists && (e as NodeJS.ErrnoException)?.code === "ENOENT") return false; throw new LedgerError("E_LEDGER_PATH", `cannot stat ledger path: ${(e as Error).message}`); }
  if (st.isSymbolicLink()) throw new LedgerError("E_LEDGER_PATH", `DENIED: SYMLINK_LEDGER_FORBIDDEN: symbolic link ledger path not allowed: ${path}`);
  if (!st.isFile()) throw corruptErr(`ledger path is not a regular file: ${path}`);
  if (st.size === 0) throw corruptErr(`existing ledger file is empty (0 bytes): ${path}`);
  return true;
}
export function parseStrictIsoUtc(text: unknown): number | null {
  const m = typeof text === "string" ? ISO_UTC.exec(text) : null;
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s, Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"))));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && dt.getUTCHours() === h && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === s ? dt.getTime() : null;
}

function validateAuth(auth: ProgramBudgetAuth, corrupt = false): { norm: ProgramBudgetAuth; expires_ms: number } {
  const fail = (msg: string): never => { throw corrupt ? corruptErr(msg) : new LedgerError("E_USAGE", msg); };
  if (!auth || typeof auth !== "object") fail("auth must be an object");
  if (typeof auth.program_id !== "string" || !ID_RE.test(auth.program_id)) fail("invalid program_id");
  if (typeof auth.approved_scope_hash !== "string" || !SHA256_HEX.test(auth.approved_scope_hash)) fail("approved_scope_hash must be 64-hex sha256");
  if (!isPosInt(auth.ceiling_micros)) fail("ceiling_micros must be a positive safe integer");
  const expires_ms = parseStrictIsoUtc(auth.expires_at_utc);
  if (expires_ms === null) fail("expires_at_utc must be strict ISO-8601 UTC");
  if (!Array.isArray(auth.stop_conditions)) fail("stop_conditions must be an array");
  const seen = new Set<string>(), stop_conditions: string[] = [];
  for (const s of auth.stop_conditions as unknown[]) {
    if (typeof s !== "string" || !s.trim() || s !== s.trim()) fail("stop_conditions entries must be non-empty trimmed strings");
    if (seen.has(s as string)) fail(`duplicate stop_condition: ${s}`);
    seen.add(s as string); stop_conditions.push(s as string);
  }
  stop_conditions.sort();
  if (typeof auth.owner_approval_ref !== "string" || !auth.owner_approval_ref.trim() || auth.owner_approval_ref !== auth.owner_approval_ref.trim()) fail("owner_approval_ref must be a non-empty trimmed string");
  if (!isPosInt(auth.auth_version)) fail("auth_version must be a positive safe integer");
  return { norm: { ...auth, stop_conditions }, expires_ms: expires_ms! };
}

function sameAuth(a: ProgramBudgetAuth, aMs: number, b: ProgramBudgetAuth, bMs: number): boolean {
  return a.program_id === b.program_id && a.approved_scope_hash === b.approved_scope_hash && a.ceiling_micros === b.ceiling_micros && aMs === bMs && a.owner_approval_ref === b.owner_approval_ref && a.auth_version === b.auth_version && a.stop_conditions.length === b.stop_conditions.length && a.stop_conditions.every((s, i) => s === b.stop_conditions[i]);
}

export class ProgramBudgetLedger {
  private constructor(readonly path: string, readonly authority_id: string, private readonly db: Database, private readonly now: () => Date) {}

  static open(path: string, opts: OpenProgramBudgetOptions = {}): ProgramBudgetLedger {
    if (opts.requireRemoteCoordinator) throw new LedgerError("E_LEDGER_PATH", "DENIED: E_INDEPENDENT_LOCAL_LEDGER_FORBIDDEN: remote coordinator required; independent local SQLite ledgers cannot enforce a program-wide ceiling");
    if (typeof path !== "string" || !path.trim() || path !== path.trim() || path.includes("\0") || /^:(memory|temp):$/i.test(path) || /^file:/i.test(path)) throw new LedgerError("E_LEDGER_PATH", `DENIED: EPHEMERAL_LEDGER_FORBIDDEN: durable local filesystem path required, got ${JSON.stringify(path)}`);
    const existed = checkExistingStat(path), mounts = opts.mounts ?? readMounts();
    let remote: string | null = null, vol: string | null = null;
    try { remote = remoteMount(path, mounts); vol = volatileMount(path, mounts); } catch (e) { throw new LedgerError("E_LEDGER_PATH", `cannot inspect mount for ${path}: ${(e as Error).message}`); }
    if (remote) throw new LedgerError("E_LEDGER_PATH", `program budget ledger ${path} is on a ${remote} mount where SQLite locking does not hold`);
    if (vol) throw new LedgerError("E_LEDGER_PATH", `DENIED: EPHEMERAL_LEDGER_FORBIDDEN: program budget ledger ${path} is on a volatile ${vol} mount`);
    if (!existed) {
      try { mkdirSync(dirname(path), { recursive: true }); } catch (e) { throw new LedgerError("E_LEDGER_PATH", `cannot create ledger dir: ${(e as Error).message}`); }
      const tmp = `${path}.init.${randomUUID()}`; let initDb: Database | null = null;
      try {
        initDb = new Database(tmp, { create: true, strict: true });
        initDb.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;"); initDb.exec(SCHEMA);
        initDb.run("INSERT INTO meta (key, value) VALUES ('format', ?), ('authority_id', ?)", [FORMAT, "pba_" + randomUUID()]);
        // The file is linked already in WAL mode: switching a shared file fails at once with SQLITE_BUSY, whatever busy_timeout says, when another process opens it at the same moment.
        initDb.exec("PRAGMA journal_mode = WAL;");
        initDb.close(); initDb = null;
        try { linkSync(tmp, path); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw new LedgerError("E_LEDGER_PATH", `cannot link ledger file: ${(e as Error).message}`); }
      } catch (e) { throw mapSqliteErr(e); } finally { initDb?.close(false); for (const f of ["", "-journal", "-wal", "-shm"]) rmSync(tmp + f, { force: true }); }
      checkExistingStat(path, true);
    }
    let db: Database;
    try { db = new Database(path, { create: false, strict: true }); } catch (err) { throw mapSqliteErr(err); }
    try {
      db.exec("PRAGMA busy_timeout = 20000; PRAGMA foreign_keys = ON;");
      checkCorrupt((db.query("PRAGMA quick_check").get() as { quick_check?: string } | null)?.quick_check === "ok", "sqlite quick_check failed");
      const authorityId = db.transaction(() => {
        const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
        const metaVal = (k: string) => (tables.has("meta") ? (db.query("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | null)?.value : undefined);
        const fmt = metaVal("format"), missing = REQUIRED_TABLES.filter((t) => !tables.has(t)), aid = metaVal("authority_id");
        checkCorrupt(fmt === FORMAT, `unexpected sqlite format ${JSON.stringify(fmt)}`);
        checkCorrupt(missing.length === 0, `missing required tables: ${missing.join(", ")}`);
        checkCorrupt(typeof aid === "string" && Boolean(aid.trim()) && aid === aid.trim(), "missing or corrupt authority_id");
        return aid!;
      }).deferred();
      const jm = (db.query("PRAGMA journal_mode = WAL").get() as { journal_mode?: string } | null)?.journal_mode;
      checkCorrupt(typeof jm === "string" && jm.toLowerCase() === "wal", `expected WAL journal_mode, got ${JSON.stringify(jm)}`);
      db.exec("PRAGMA synchronous = FULL;");
      return new ProgramBudgetLedger(path, authorityId, db, opts.now ?? (() => new Date()));
    } catch (err) { db.close(false); throw mapSqliteErr(err); }
  }

  close(): void { this.db.close(); }
  private tx<T>(fn: () => T, readOnly = false): T { try { return readOnly ? this.db.transaction(fn).deferred() : this.db.transaction(fn).immediate(); } catch (err) { throw mapSqliteErr(err); } }
  private verifyMeta(): void {
    const q = (k: string) => (this.db.query("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | null)?.value;
    checkCorrupt(q("format") === FORMAT && q("authority_id") === this.authority_id, "ledger metadata mismatch");
  }

  private inspect(program_id: string): Snap {
    this.verifyMeta();
    const authRows = this.db.query("SELECT program_id, auth_version, approved_scope_hash, ceiling_micros, expires_at_utc, stop_conditions_json, owner_approval_ref FROM program_auth WHERE program_id = ? ORDER BY auth_version ASC").all(program_id) as { program_id: string; auth_version: number; approved_scope_hash: string; ceiling_micros: number; expires_at_utc: string; stop_conditions_json: string; owner_approval_ref: string }[];
    if (authRows.length === 0) throw new LedgerError("E_LEDGER_MISSING", `DENIED: PROGRAM_NOT_FOUND: ${program_id}`);
    let prevVersion = 0; const seenRefs = new Set<string>(); let latest!: { norm: ProgramBudgetAuth; expires_ms: number };
    for (const r of authRows) {
      let stops: unknown;
      try { stops = JSON.parse(r.stop_conditions_json); } catch { throw corruptErr("invalid stop_conditions_json"); }
      latest = validateAuth({ program_id: r.program_id, auth_version: r.auth_version, approved_scope_hash: r.approved_scope_hash, ceiling_micros: r.ceiling_micros, expires_at_utc: r.expires_at_utc, stop_conditions: stops as string[], owner_approval_ref: r.owner_approval_ref }, true);
      checkCorrupt(r.auth_version > prevVersion && !seenRefs.has(r.owner_approval_ref), "non-monotonic auth history");
      prevVersion = r.auth_version; seenRefs.add(r.owner_approval_ref);
    }
    const leaseRows = this.db.query("SELECT lease_id, program_id, worker_id, approved_scope_hash, lease_micros, state, created_at_utc, closed_at_utc FROM program_leases WHERE program_id = ? ORDER BY rowid ASC").all(program_id) as Omit<ProgramLease, "used_micros" | "headroom_micros">[];
    const leaseState = new Map<string, Omit<ProgramLease, "used_micros" | "headroom_micros">>();
    for (const l of leaseRows) {
      checkCorrupt(l.lease_id && l.worker_id && SHA256_HEX.test(l.approved_scope_hash) && isPosInt(l.lease_micros) && ["open", "closed", "crashed"].includes(l.state) && (l.state === "open") === (l.closed_at_utc === null), `corrupt lease ${l.lease_id}`);
      leaseState.set(l.lease_id, l);
    }
    const cross = (this.db.query("SELECT COUNT(*) AS n FROM program_reservations r JOIN program_leases l ON l.lease_id = r.lease_id WHERE l.program_id = ? AND r.program_id != ?").get(program_id, program_id) as { n: number }).n;
    checkCorrupt(cross === 0, "cross-program reservation mismatch");
    const resRows = this.db.query("SELECT reservation_id, idempotency_key, program_id, lease_id, call_ref, max_micros, state, actual_micros, provider_receipt_ref, created_at_utc, settled_at_utc FROM program_reservations WHERE program_id = ?").all(program_id) as ProgramReservation[];
    let settled = 0, active = 0, unknown = 0; const leaseUsed = new Map<string, number>();
    for (const r of resRows) {
      const lease = leaseState.get(r.lease_id);
      checkCorrupt(lease && r.idempotency_key && r.call_ref && isPosInt(r.max_micros) && ["reserved", "settled", "unknown"].includes(r.state), `corrupt reservation ${r.reservation_id}`);
      let charge: number;
      if (r.state === "settled") {
        checkCorrupt(r.actual_micros !== null && isMicros(r.actual_micros), `settled reservation missing actual_micros ${r.reservation_id}`);
        settled = safeAdd(settled, r.actual_micros!); charge = r.actual_micros!;
      } else {
        checkCorrupt(r.actual_micros === null, `unsettled reservation carries actual_micros ${r.reservation_id}`);
        if (r.state === "reserved") { checkCorrupt(lease!.state === "open", `active reservation on non-open lease ${r.lease_id}`); active = safeAdd(active, r.max_micros); }
        else unknown = safeAdd(unknown, r.max_micros);
        charge = r.max_micros;
      }
      leaseUsed.set(r.lease_id, safeAdd(leaseUsed.get(r.lease_id) ?? 0, charge));
    }
    let preflight = 0;
    for (const p of this.db.query("SELECT preflight_id, micros FROM program_preflights WHERE program_id = ?").all(program_id) as { preflight_id: string; micros: number }[]) {
      checkCorrupt(isMicros(p.micros), `corrupt preflight ${p.preflight_id}`); preflight = safeAdd(preflight, p.micros);
    }
    const stopped_reasons = (this.db.query("SELECT reason FROM program_stops WHERE program_id = ? ORDER BY rowid ASC").all(program_id) as { reason: string }[]).map((s) => { checkCorrupt(Boolean(s.reason && s.reason.trim()), "empty stop reason"); return s.reason; });
    const leases = new Map<string, ProgramLease>(), open_leases: ProgramLease[] = []; let openHeadroom = 0;
    for (const l of leaseRows) {
      const used = leaseUsed.get(l.lease_id) ?? 0, headroom = l.state === "open" ? Math.max(0, l.lease_micros - used) : 0;
      const item: ProgramLease = { ...l, used_micros: used, headroom_micros: headroom }; leases.set(l.lease_id, item);
      if (l.state === "open") { open_leases.push(item); openHeadroom = safeAdd(openHeadroom, headroom); }
    }
    const committed = safeAdd(safeAdd(settled, active), safeAdd(unknown, preflight)), unspent_micros = latest.norm.ceiling_micros - committed;
    const remaining_micros = latest.norm.ceiling_micros - safeAdd(committed, openHeadroom), expired = this.now().getTime() >= latest.expires_ms;
    const status: ProgramBudgetStatus["status"] = stopped_reasons.length > 0 ? "stopped" : expired ? "expired" : remaining_micros <= 0 ? "exhausted" : "active";
    return {
      auth: latest.norm, expires_ms: latest.expires_ms, unspent_micros, leases,
      status: { authority_id: this.authority_id, program_id, auth_version: latest.norm.auth_version, approved_scope_hash: latest.norm.approved_scope_hash, expires_at_utc: latest.norm.expires_at_utc, owner_approval_ref: latest.norm.owner_approval_ref, ceiling_micros: latest.norm.ceiling_micros, settled_micros: settled, active_reserved_micros: active, unknown_micros: unknown, preflight_micros: preflight, open_lease_headroom_micros: openHeadroom, remaining_micros, open_leases, stopped_reasons, expired, status },
    };
  }

  private insertAuth(norm: ProgramBudgetAuth): void {
    this.db.run("INSERT INTO program_auth (program_id, auth_version, approved_scope_hash, ceiling_micros, expires_at_utc, stop_conditions_json, owner_approval_ref, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [norm.program_id, norm.auth_version, norm.approved_scope_hash, norm.ceiling_micros, norm.expires_at_utc, JSON.stringify(norm.stop_conditions), norm.owner_approval_ref, this.now().toISOString()]);
  }
  private assertDispatchable(snap: Snap, scopeHash?: string): void {
    if (scopeHash !== undefined && snap.auth.approved_scope_hash !== scopeHash) throw new LedgerError("E_ITEM_BOUND", `DENIED: SCOPE_OR_CEILING_CHANGED: scope hash mismatch for ${snap.auth.program_id}`);
    if (snap.status.stopped_reasons.length > 0) throw new LedgerError("CAP_STOP", `DENIED: STOP_CONDITION_TRIPPED: ${snap.status.stopped_reasons.join(", ")}`);
    if (snap.status.expired) throw new LedgerError("E_LEASE_CLOSED", `DENIED: PROGRAM_EXPIRED: expired at ${snap.auth.expires_at_utc}`);
  }
  private recordStopRow(program_id: string, reason: string, detail: string): { stop_id: string; reason: string } {
    const prior = this.db.query("SELECT stop_id FROM program_stops WHERE program_id = ? AND reason = ? AND detail = ?").get(program_id, reason, detail) as { stop_id: string } | null;
    if (prior) return { stop_id: prior.stop_id, reason };
    const stop_id = "stp_" + randomUUID();
    this.db.run("INSERT INTO program_stops (stop_id, program_id, reason, detail, tripped_at_utc) VALUES (?, ?, ?, ?, ?)", [stop_id, program_id, reason, detail, this.now().toISOString()]);
    return { stop_id, reason };
  }
  private lookupReservation(by: "idempotency_key" | "reservation_id", key: string): ProgramReservation {
    const row = this.db.query(`SELECT * FROM program_reservations WHERE ${by} = ?`).get(key) as ProgramReservation | null;
    if (!row) throw new LedgerError("E_LEDGER_MISSING", `DENIED: RESERVATION_NOT_FOUND: ${key}`);
    return row;
  }
  private applySettlement(row: ProgramReservation, expected: "reserved" | "unknown", actual_micros: number, ref: string | null): { reservation: ProgramReservation; status: ProgramBudgetStatus } {
    const before = this.inspect(row.program_id);
    if (row.state === "settled") {
      if (row.actual_micros === actual_micros && row.provider_receipt_ref === ref) return { reservation: row, status: before.status };
      throw new LedgerError("E_SETTLE_CONFLICT", `DENIED: ${expected === "unknown" ? "RECONCILE" : "SETTLE"}_CONFLICT: ${row.reservation_id} already settled at ${usd(row.actual_micros ?? 0)}`);
    }
    if (row.state !== expected) throw new LedgerError("E_SETTLE_CONFLICT", expected === "reserved" ? `DENIED: RESERVATION_UNKNOWN_USE_RECONCILE: ${row.reservation_id}` : `DENIED: RESERVATION_STILL_ACTIVE: ${row.reservation_id}`);
    const settled_at_utc = this.now().toISOString();
    this.db.run("UPDATE program_reservations SET state = 'settled', actual_micros = ?, provider_receipt_ref = ?, settled_at_utc = ? WHERE reservation_id = ?", [actual_micros, ref, settled_at_utc, row.reservation_id]);
    let after = this.inspect(row.program_id);
    if (actual_micros > row.max_micros && (after.unspent_micros <= 0 || (after.status.remaining_micros < 0 && after.status.remaining_micros < before.status.remaining_micros))) {
      this.recordStopRow(row.program_id, "overrun_ceiling_exhausted", `reservation ${row.reservation_id} settled ${actual_micros} > max ${row.max_micros}`);
      after = this.inspect(row.program_id);
    }
    return { reservation: { ...row, state: "settled", actual_micros, provider_receipt_ref: ref, settled_at_utc }, status: after.status };
  }

  bindProgramBudget(auth: ProgramBudgetAuth): ProgramBudgetAuth {
    const { norm, expires_ms } = validateAuth(auth);
    return this.tx(() => {
      this.verifyMeta();
      if (!this.db.query("SELECT 1 FROM program_auth WHERE program_id = ? LIMIT 1").get(norm.program_id)) { this.insertAuth(norm); return norm; }
      const snap = this.inspect(norm.program_id);
      if (!sameAuth(snap.auth, snap.expires_ms, norm, expires_ms)) throw new LedgerError("E_ITEM_BOUND", `DENIED: SCOPE_OR_CEILING_CHANGED: program ${norm.program_id} bound at v${snap.auth.auth_version} (${usd(snap.auth.ceiling_micros)}); use amendProgramBudget with a strictly newer owner_approval_ref`);
      return snap.auth;
    });
  }
  amendProgramBudget(next: ProgramBudgetAuth): ProgramBudgetAuth {
    const { norm, expires_ms } = validateAuth(next);
    return this.tx(() => {
      const snap = this.inspect(norm.program_id);
      if (sameAuth(snap.auth, snap.expires_ms, norm, expires_ms)) return snap.auth;
      if (norm.auth_version <= snap.auth.auth_version) throw new LedgerError("E_ITEM_BOUND", `DENIED: SCOPE_OR_CEILING_CHANGED: auth_version ${norm.auth_version} must exceed ${snap.auth.auth_version}`);
      if (this.db.query("SELECT 1 FROM program_auth WHERE program_id = ? AND owner_approval_ref = ?").get(norm.program_id, norm.owner_approval_ref)) throw new LedgerError("E_ITEM_BOUND", `DENIED: SCOPE_OR_CEILING_CHANGED: owner_approval_ref ${norm.owner_approval_ref} already used`);
      const committed = snap.auth.ceiling_micros - snap.unspent_micros;
      if (norm.ceiling_micros < snap.auth.ceiling_micros && norm.ceiling_micros < committed) throw new LedgerError("E_CAP_TOO_LOW", `DENIED: CEILING_BELOW_COMMITTED: ${usd(norm.ceiling_micros)} < ${usd(committed)}`);
      this.insertAuth(norm); return norm;
    });
  }
  openLease(req: OpenLeaseRequest): ProgramLease {
    const program_id = assertId(req?.program_id, "program_id"), lease_id = assertId(req?.lease_id, "lease_id"), worker_id = assertId(req?.worker_id, "worker_id");
    if (typeof req.approved_scope_hash !== "string" || !SHA256_HEX.test(req.approved_scope_hash)) throw new LedgerError("E_USAGE", "approved_scope_hash must be 64-hex sha256");
    if (!isPosInt(req.requested_micros)) throw new LedgerError("E_USAGE", "requested_micros must be a positive safe integer");
    return this.tx(() => {
      const snap = this.inspect(program_id);
      this.assertDispatchable(snap, req.approved_scope_hash);
      const prior = this.db.query("SELECT program_id, worker_id, approved_scope_hash, lease_micros, state FROM program_leases WHERE lease_id = ?").get(lease_id) as { program_id: string; worker_id: string; approved_scope_hash: string; lease_micros: number; state: ProgramLease["state"] } | null;
      if (prior) {
        if (prior.program_id !== program_id || prior.worker_id !== worker_id || prior.approved_scope_hash !== req.approved_scope_hash || prior.lease_micros !== req.requested_micros) throw new LedgerError("E_RESERVE_CONFLICT", `DENIED: LEASE_ALREADY_EXISTS: ${lease_id}`);
        if (prior.state !== "open") throw new LedgerError("E_LEASE_CLOSED", `DENIED: LEASE_CLOSED: lease ${lease_id} is ${prior.state}`);
        const cur = snap.leases.get(lease_id)!;
        if (cur.used_micros > cur.lease_micros || snap.unspent_micros < 0 || snap.status.remaining_micros < 0) throw new LedgerError("CAP_STOP", "DENIED: CEILING_EXCEEDED: active ceiling breached");
        return cur;
      }
      if (req.requested_micros > snap.status.remaining_micros) throw new LedgerError("CAP_STOP", `DENIED: CEILING_EXCEEDED: requested ${usd(req.requested_micros)} > remaining ${usd(Math.max(0, snap.status.remaining_micros))} of ${usd(snap.auth.ceiling_micros)}`);
      const created_at_utc = this.now().toISOString();
      this.db.run("INSERT INTO program_leases (lease_id, program_id, worker_id, approved_scope_hash, lease_micros, state, created_at_utc, closed_at_utc) VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)", [lease_id, program_id, worker_id, req.approved_scope_hash, req.requested_micros, created_at_utc]);
      return { lease_id, program_id, worker_id, approved_scope_hash: req.approved_scope_hash, lease_micros: req.requested_micros, used_micros: 0, headroom_micros: req.requested_micros, state: "open", created_at_utc, closed_at_utc: null };
    });
  }
  closeLease(lease_id: string, mode: "closed" | "crashed" = "closed"): { lease: ProgramLease; unknown_transitioned: number } {
    assertId(lease_id, "lease_id");
    if (mode !== "closed" && mode !== "crashed") throw new LedgerError("E_USAGE", `invalid close mode: ${mode}`);
    return this.tx(() => {
      const row = this.db.query("SELECT program_id, state FROM program_leases WHERE lease_id = ?").get(lease_id) as { program_id: string; state: ProgramLease["state"] } | null;
      if (!row) throw new LedgerError("E_LEDGER_MISSING", `DENIED: LEASE_NOT_FOUND: ${lease_id}`);
      const before = this.inspect(row.program_id);
      if (row.state !== "open") {
        if (row.state === mode) return { lease: before.leases.get(lease_id)!, unknown_transitioned: 0 };
        throw new LedgerError("E_SETTLE_CONFLICT", `DENIED: LEASE_STATE_CONFLICT: lease ${lease_id} is already ${row.state}`);
      }
      const changed = this.db.run("UPDATE program_reservations SET state = 'unknown' WHERE lease_id = ? AND state = 'reserved'", [lease_id]).changes;
      this.db.run("UPDATE program_leases SET state = ?, closed_at_utc = ? WHERE lease_id = ?", [mode, this.now().toISOString(), lease_id]);
      return { lease: this.inspect(row.program_id).leases.get(lease_id)!, unknown_transitioned: changed };
    });
  }
  crashLease(lease_id: string): { lease: ProgramLease; unknown_transitioned: number } { return this.closeLease(lease_id, "crashed"); }
  reserveCall(req: ReserveCallRequest): ProgramReservation {
    const program_id = assertId(req?.program_id, "program_id"), lease_id = assertId(req?.lease_id, "lease_id");
    const idempotency_key = assertNonEmpty(req?.idempotency_key, "idempotency_key"), call_ref = assertNonEmpty(req?.call_ref, "call_ref");
    if (!isPosInt(req.max_micros)) throw new LedgerError("E_USAGE", "max_micros must be a positive safe integer");
    if (req.approved_scope_hash !== undefined && (typeof req.approved_scope_hash !== "string" || !SHA256_HEX.test(req.approved_scope_hash))) throw new LedgerError("E_USAGE", "approved_scope_hash must be 64-hex sha256");
    return this.tx(() => {
      const snap = this.inspect(program_id);
      this.assertDispatchable(snap, req.approved_scope_hash);
      const lease = snap.leases.get(lease_id);
      if (!lease) throw new LedgerError("E_LEDGER_MISSING", `DENIED: LEASE_NOT_FOUND: ${lease_id}`);
      if (lease.approved_scope_hash !== snap.auth.approved_scope_hash) throw new LedgerError("E_ITEM_BOUND", `DENIED: SCOPE_OR_CEILING_CHANGED: lease ${lease_id} scope superseded`);
      if (lease.state !== "open") throw new LedgerError("E_LEASE_CLOSED", `DENIED: LEASE_CLOSED: lease ${lease_id} is ${lease.state}`);
      const prior = this.db.query("SELECT * FROM program_reservations WHERE idempotency_key = ?").get(idempotency_key) as ProgramReservation | null;
      if (prior) {
        if (prior.program_id !== program_id || prior.lease_id !== lease_id || prior.call_ref !== call_ref || prior.max_micros !== req.max_micros) throw new LedgerError("E_RESERVE_CONFLICT", `DENIED: RESERVE_CONFLICT: idempotency_key ${idempotency_key} bound with different payload`);
        if (prior.state !== "reserved") throw new LedgerError("E_RESERVE_CONFLICT", `DENIED: RESERVATION_NOT_ACTIVE: idempotency_key ${idempotency_key} is already ${prior.state}`);
        if (lease.used_micros > lease.lease_micros || snap.unspent_micros < 0) throw new LedgerError("CAP_STOP", "DENIED: CEILING_EXCEEDED: active ceiling breached");
        return prior;
      }
      if (safeAdd(lease.used_micros, req.max_micros) > lease.lease_micros) throw new LedgerError("CAP_STOP", `DENIED: LEASE_CEILING_EXCEEDED: ${usd(lease.used_micros)} + ${usd(req.max_micros)} > ${usd(lease.lease_micros)}`);
      if (req.max_micros > snap.unspent_micros) throw new LedgerError("CAP_STOP", `DENIED: CEILING_EXCEEDED: call ${usd(req.max_micros)} > unspent ${usd(Math.max(0, snap.unspent_micros))}`);
      const row: ProgramReservation = { reservation_id: "prsv_" + randomUUID(), idempotency_key, program_id, lease_id, call_ref, max_micros: req.max_micros, state: "reserved", actual_micros: null, provider_receipt_ref: null, created_at_utc: this.now().toISOString(), settled_at_utc: null };
      this.db.run("INSERT INTO program_reservations (reservation_id, idempotency_key, program_id, lease_id, call_ref, max_micros, state, actual_micros, provider_receipt_ref, created_at_utc, settled_at_utc) VALUES (?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL, ?, NULL)", [row.reservation_id, row.idempotency_key, row.program_id, row.lease_id, row.call_ref, row.max_micros, row.created_at_utc]);
      return row;
    });
  }
  settleReservation(idempotency_key: string, actual_micros: number, provider_receipt_ref?: string): ProgramReservation {
    assertNonEmpty(idempotency_key, "idempotency_key");
    if (!isMicros(actual_micros)) throw new LedgerError("E_USAGE", "actual_micros must be a non-negative safe integer");
    const ref = provider_receipt_ref === undefined ? null : assertNonEmpty(provider_receipt_ref, "provider_receipt_ref");
    return this.tx(() => this.applySettlement(this.lookupReservation("idempotency_key", idempotency_key), "reserved", actual_micros, ref).reservation);
  }
  markReservationUnknown(idempotency_key: string): ProgramReservation {
    assertNonEmpty(idempotency_key, "idempotency_key");
    return this.tx(() => {
      const row = this.lookupReservation("idempotency_key", idempotency_key);
      this.inspect(row.program_id);
      if (row.state === "unknown") return row;
      if (row.state === "settled") throw new LedgerError("E_SETTLE_CONFLICT", `DENIED: SETTLE_CONFLICT: ${idempotency_key} already settled`);
      this.db.run("UPDATE program_reservations SET state = 'unknown' WHERE reservation_id = ?", [row.reservation_id]);
      return { ...row, state: "unknown" };
    });
  }
  reconcileUnknownReservation(reservation_id: string, actual_micros: number, provider_receipt_ref: string): { reservation: ProgramReservation; status: ProgramBudgetStatus } {
    assertNonEmpty(reservation_id, "reservation_id");
    if (!isMicros(actual_micros)) throw new LedgerError("E_USAGE", "actual_micros must be a non-negative safe integer");
    const ref = assertNonEmpty(provider_receipt_ref, "provider_receipt_ref");
    return this.tx(() => this.applySettlement(this.lookupReservation("reservation_id", reservation_id), "unknown", actual_micros, ref));
  }
  recordPreflight(program_id: string, preflight_id: string, micros: number, note = ""): { preflight_id: string; program_id: string; micros: number; idempotent_replay: boolean } {
    assertId(program_id, "program_id"); assertNonEmpty(preflight_id, "preflight_id");
    if (!isMicros(micros) || typeof note !== "string") throw new LedgerError("E_USAGE", "preflight micros must be a non-negative safe integer and note must be a string");
    return this.tx(() => {
      this.inspect(program_id);
      const prior = this.db.query("SELECT program_id, micros, note FROM program_preflights WHERE preflight_id = ?").get(preflight_id) as { program_id: string; micros: number; note: string } | null;
      if (prior) {
        if (prior.program_id === program_id && prior.micros === micros && prior.note === note) return { preflight_id, program_id, micros, idempotent_replay: true };
        throw new LedgerError("E_SETTLE_CONFLICT", `DENIED: PREFLIGHT_CONFLICT: ${preflight_id} already recorded with different payload`);
      }
      this.db.run("INSERT INTO program_preflights (preflight_id, program_id, micros, note, recorded_at_utc) VALUES (?, ?, ?, ?, ?)", [preflight_id, program_id, micros, note, this.now().toISOString()]);
      if (this.inspect(program_id).unspent_micros < 0) this.recordStopRow(program_id, "preflight_ceiling_exceeded", `preflight ${preflight_id} pushed spend over ceiling`);
      return { preflight_id, program_id, micros, idempotent_replay: false };
    });
  }
  tripStopCondition(program_id: string, reason: string, detail = ""): { stop_id: string; reason: string } {
    assertId(program_id, "program_id"); assertNonEmpty(reason, "reason");
    if (typeof detail !== "string") throw new LedgerError("E_USAGE", "detail must be a string");
    return this.tx(() => { this.inspect(program_id); return this.recordStopRow(program_id, reason, detail); });
  }
  getProgramBudgetStatus(program_id: string): ProgramBudgetStatus { assertId(program_id, "program_id"); return this.tx(() => this.inspect(program_id).status, true); }
}

export function startProgramBudgetServer(opts: { ledger: ProgramBudgetLedger; authToken: string; adminToken?: string; hostname?: string; port?: number }): ProgramBudgetServer {
  const workerTok = assertNonEmpty(opts.authToken, "authToken"), adminTok = opts.adminToken === undefined ? null : assertNonEmpty(opts.adminToken, "adminToken");
  if (adminTok !== null && adminTok === workerTok) throw new LedgerError("E_USAGE", "adminToken must differ from worker authToken");
  const workerHash = sha256("Bearer " + workerTok), adminHash = adminTok ? sha256("Bearer " + adminTok) : null, { ledger } = opts;
  const routes: Record<string, (b: Record<string, unknown>) => unknown> = {
    "/bind": (b) => ledger.bindProgramBudget(b as unknown as ProgramBudgetAuth),
    "/amend": (b) => ledger.amendProgramBudget(b as unknown as ProgramBudgetAuth),
    "/authorize-lease": (b) => ledger.openLease(b as unknown as OpenLeaseRequest),
    "/close-lease": (b) => ledger.closeLease(b.lease_id as string, b.mode as "closed" | "crashed" | undefined),
    "/reserve": (b) => ledger.reserveCall(b as unknown as ReserveCallRequest),
    "/settle": (b) => ledger.settleReservation(b.idempotency_key as string, b.actual_micros as number, b.provider_receipt_ref as string | undefined),
    "/mark-unknown": (b) => ledger.markReservationUnknown(b.idempotency_key as string),
    "/preflight": (b) => ledger.recordPreflight(b.program_id as string, b.preflight_id as string, b.micros as number, b.note as string | undefined),
    "/reconcile-unknown": (b) => ledger.reconcileUnknownReservation(b.reservation_id as string, b.actual_micros as number, b.provider_receipt_ref as string),
    "/trip-stop": (b) => ledger.tripStopCondition(b.program_id as string, b.reason as string, b.detail as string | undefined),
    "/status": (b) => ledger.getProgramBudgetStatus(b.program_id as string),
  };
  const server = Bun.serve({
    hostname: opts.hostname ?? "127.0.0.1", port: opts.port ?? 0, maxRequestBodySize: 65_536, idleTimeout: 30,
    async fetch(req) {
      const json = (status: number, body: object, withId = true) => new Response(JSON.stringify(withId ? { authority_id: ledger.authority_id, ...body } : body), { status, headers: { "content-type": "application/json" } });
      if (req.method !== "POST") return json(405, { ok: false, code: "E_USAGE", message: "DENIED: METHOD_NOT_ALLOWED" }, false);
      const gotHash = sha256(req.headers.get("authorization") ?? ""), route = new URL(req.url).pathname;
      const isAdmin = adminHash !== null && timingSafeEqual(gotHash, adminHash), isWorker = timingSafeEqual(gotHash, workerHash);
      if (ADMIN_ROUTES.has(route) ? !isAdmin : !(isWorker || isAdmin)) return json(401, { ok: false, code: "E_APPROVAL_BYPASS", message: "DENIED: UNAUTHORIZED" }, false);
      const handler = Object.hasOwn(routes, route) ? routes[route] : undefined;
      if (!handler) return json(404, { ok: false, code: "E_USAGE", message: "DENIED: UNKNOWN_ROUTE" });
      let b: Record<string, unknown>;
      try { const parsed = await req.json(); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be JSON object"); b = parsed as Record<string, unknown>; }
      catch (err) { return json(400, { ok: false, code: "E_USAGE", message: `DENIED: BAD_JSON: ${(err as Error).message}` }); }
      try { return json(200, { ok: true, result: handler(b) }); } catch (err) {
        const code: ReasonCode = err instanceof LedgerError ? err.code : "E_LEDGER_RECORD";
        return json(code === "E_USAGE" ? 400 : code === "E_LEDGER_MISSING" ? 404 : code === "E_LEDGER_UNAVAILABLE" ? 503 : 409, { ok: false, code, message: (err as Error).message });
      }
    },
  });
  return { url: server.url.origin, authority_id: ledger.authority_id, port: server.port!, stop: () => server.stop(true) };
}

function parseCoordinatorUrl(baseUrl: string, timeoutMs = 25_000): { url: string; timeoutMs: number } {
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { throw new LedgerError("E_USAGE", "invalid coordinator baseUrl"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new LedgerError("E_USAGE", "coordinator baseUrl must use http or https");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new LedgerError("E_USAGE", "coordinator baseUrl must not include credentials, query, or hash");
  if (!isPosInt(timeoutMs)) throw new LedgerError("E_USAGE", "timeoutMs must be a positive safe integer");
  return { url: baseUrl.replace(/\/+$/, ""), timeoutMs };
}

async function postCoordinator<T>(baseUrl: string, bearerHeader: string, timeoutMs: number, route: string, body: object, expectedAuthorityId: string | null): Promise<{ authority_id: string; result: T }> {
  let res: Response, text = "", raw: unknown;
  try {
    res = await fetch(baseUrl + route, { method: "POST", headers: { "content-type": "application/json", authorization: bearerHeader }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    const cl = Number(res.headers.get("content-length"));
    if (Number.isFinite(cl) && cl > 1_048_576) { await res.body?.cancel(); throw new Error(`oversized response (HTTP ${res.status})`); }
    if (res.body) { const rd = res.body.getReader(), dec = new TextDecoder(); let n = 0; try { for (;;) { const { done, value } = await rd.read(); if (done) break; if ((n += value.byteLength) > 1_048_576) { await rd.cancel(); throw new Error(`oversized response (HTTP ${res.status})`); } text += dec.decode(value, { stream: true }); } text += dec.decode(); } finally { rd.releaseLock(); } }
  } catch (err) { throw new LedgerError("E_LEDGER_UNAVAILABLE", `DENIED: COORDINATOR_UNREACHABLE: ${(err as Error).message}`); }
  try { raw = JSON.parse(text); } catch { throw new LedgerError("E_LEDGER_UNAVAILABLE", `DENIED: COORDINATOR_UNREACHABLE: invalid JSON (HTTP ${res.status})`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LedgerError("E_LEDGER_UNAVAILABLE", `DENIED: COORDINATOR_UNREACHABLE: non-object JSON (HTTP ${res.status})`);
  const payload = raw as { ok?: unknown; authority_id?: unknown; result?: T; code?: unknown; message?: unknown };
  if (res.status === 401) throw new LedgerError("E_APPROVAL_BYPASS", typeof payload.message === "string" ? payload.message : "DENIED: UNAUTHORIZED");
  if (typeof payload.authority_id !== "string" || !payload.authority_id.trim() || payload.authority_id !== payload.authority_id.trim()) throw corruptErr("missing authority_id");
  if (expectedAuthorityId !== null && payload.authority_id !== expectedAuthorityId) throw new LedgerError("E_LEDGER_RECORD", `DENIED: AUTHORITY_MISMATCH: expected ${expectedAuthorityId}, got ${payload.authority_id}`);
  if (!res.ok || payload.ok !== true) throw new LedgerError(typeof payload.code === "string" && Object.hasOwn(CODES, payload.code) ? (payload.code as ReasonCode) : "E_LEDGER_UNAVAILABLE", typeof payload.message === "string" ? payload.message : `DENIED: COORDINATOR_REFUSED (HTTP ${res.status})`);
  if (!Object.hasOwn(payload, "result") || payload.result === null || typeof payload.result !== "object" || Array.isArray(payload.result)) throw corruptErr("missing or invalid result");
  return { authority_id: payload.authority_id, result: payload.result as T };
}

export class ProgramBudgetRemoteClient {
  private readonly baseUrl: string; private readonly bearerHeader: string; private readonly timeoutMs: number; readonly authority_id: string;
  constructor(opts: { baseUrl: string; authToken: string; expectedAuthorityId: string; timeoutMs?: number }) {
    const cfg = parseCoordinatorUrl(opts.baseUrl, opts.timeoutMs);
    this.baseUrl = cfg.url; this.timeoutMs = cfg.timeoutMs; this.bearerHeader = "Bearer " + assertNonEmpty(opts.authToken, "authToken"); this.authority_id = assertNonEmpty(opts.expectedAuthorityId, "expectedAuthorityId");
  }
  static async bootstrap(opts: { baseUrl: string; adminToken: string; auth: ProgramBudgetAuth; timeoutMs?: number }): Promise<{ auth: ProgramBudgetAuth; authority_id: string }> {
    const cfg = parseCoordinatorUrl(opts.baseUrl, opts.timeoutMs), { authority_id, result } = await postCoordinator<ProgramBudgetAuth>(cfg.url, "Bearer " + assertNonEmpty(opts.adminToken, "adminToken"), cfg.timeoutMs, "/bind", opts.auth, null);
    return { auth: result, authority_id };
  }
  private rpc<T>(route: string, body: object): Promise<T> { return postCoordinator<T>(this.baseUrl, this.bearerHeader, this.timeoutMs, route, body, this.authority_id).then((r) => r.result); }
  bindProgramBudget(auth: ProgramBudgetAuth): Promise<ProgramBudgetAuth> { return this.rpc("/bind", auth); }
  amendProgramBudget(next: ProgramBudgetAuth): Promise<ProgramBudgetAuth> { return this.rpc("/amend", next); }
  authorizeLease(req: OpenLeaseRequest): Promise<ProgramLease> { return this.rpc("/authorize-lease", req); }
  openLease(req: OpenLeaseRequest): Promise<ProgramLease> { return this.rpc("/authorize-lease", req); }
  closeLease(lease_id: string, mode: "closed" | "crashed" = "closed"): Promise<{ lease: ProgramLease; unknown_transitioned: number }> { return this.rpc("/close-lease", { lease_id, mode }); }
  crashLease(lease_id: string): Promise<{ lease: ProgramLease; unknown_transitioned: number }> { return this.rpc("/close-lease", { lease_id, mode: "crashed" }); }
  reserveCall(req: ReserveCallRequest): Promise<ProgramReservation> { return this.rpc("/reserve", req); }
  settleReservation(idempotency_key: string, actual_micros: number, provider_receipt_ref?: string): Promise<ProgramReservation> { return this.rpc("/settle", { idempotency_key, actual_micros, ...(provider_receipt_ref !== undefined ? { provider_receipt_ref } : {}) }); }
  markReservationUnknown(idempotency_key: string): Promise<ProgramReservation> { return this.rpc("/mark-unknown", { idempotency_key }); }
  reconcileUnknownReservation(reservation_id: string, actual_micros: number, provider_receipt_ref: string): Promise<{ reservation: ProgramReservation; status: ProgramBudgetStatus }> { return this.rpc("/reconcile-unknown", { reservation_id, actual_micros, provider_receipt_ref }); }
  recordPreflight(program_id: string, preflight_id: string, micros: number, note = ""): Promise<{ preflight_id: string; program_id: string; micros: number; idempotent_replay: boolean }> { return this.rpc("/preflight", { program_id, preflight_id, micros, note }); }
  tripStopCondition(program_id: string, reason: string, detail = ""): Promise<{ stop_id: string; reason: string }> { return this.rpc("/trip-stop", { program_id, reason, detail }); }
  getProgramBudgetStatus(program_id: string): Promise<ProgramBudgetStatus> { return this.rpc("/status", { program_id }); }
}
