import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReasonCode } from "../../../src/errors/codes.ts";
import {
  ProgramBudgetLedger,
  ProgramBudgetRemoteClient,
  parseStrictIsoUtc,
  startProgramBudgetServer,
  type ProgramBudgetAuth,
} from "../../../src/runner/budget/program-budget.ts";
import { LocalLedger } from "../../../src/runner/ledger/local.ts";
import { LedgerError } from "../../../src/runner/ledger/record.ts";

const ROOT = join(import.meta.dir, "../../..");
const MODULE_PATH = join(ROOT, "src/runner/budget/program-budget.ts");
const DOLLAR = 1_000_000;
const SCOPE_A = createHash("sha256").update("program-scope-v1").digest("hex");
const SCOPE_B = createHash("sha256").update("program-scope-v2").digest("hex");
const BASE_NOW = "2026-12-15T01:00:00.000Z";
const EXPIRES_OK = "2026-12-16T01:00:00.000Z";
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeAuth(overrides: Partial<ProgramBudgetAuth> = {}): ProgramBudgetAuth {
  return {
    program_id: "wave0-restart-authorization-regression",
    approved_scope_hash: SCOPE_A,
    ceiling_micros: 24_390_000,
    expires_at_utc: EXPIRES_OK,
    stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"],
    owner_approval_ref: "approval-ref-v1",
    auth_version: 1,
    ...overrides,
  };
}

function expectDenied(fn: () => unknown, pattern: RegExp, code?: ReasonCode): LedgerError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LedgerError);
    const le = err as LedgerError;
    if (code) expect(le.code).toBe(code);
    expect(le.message).toMatch(pattern);
    return le;
  }
  throw new Error("expected denial matching " + pattern);
}

async function expectDeniedAsync(fn: () => Promise<unknown>, pattern: RegExp, code?: ReasonCode): Promise<LedgerError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LedgerError);
    const le = err as LedgerError;
    if (code) expect(le.code).toBe(code);
    expect(le.message).toMatch(pattern);
    return le;
  }
  throw new Error("expected async denial matching " + pattern);
}

describe("1. historical $24.39 restart-authority regression", () => {
  test("reproduces legacy over-authorization math and proves corrected hard cumulative ceiling ($11.024013 max lease 2)", () => {
    const dir = makeDir("pbudget-t1-");
    const dbPath = join(dir, "program.sqlite");
    const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(BASE_NOW) });
    const auth = makeAuth();
    ledger.bindProgramBudget(auth);

    const lease1 = ledger.openLease({
      program_id: auth.program_id,
      lease_id: "lease-run-1",
      worker_id: "worker-run-1",
      approved_scope_hash: SCOPE_A,
      requested_micros: 24_390_000,
    });
    expect(lease1.lease_micros).toBe(24_390_000);
    expect(lease1.approved_scope_hash).toBe(SCOPE_A);

    ledger.reserveCall({
      program_id: auth.program_id,
      lease_id: "lease-run-1",
      idempotency_key: "r1-settled-batch",
      call_ref: "arm-a/batch-1",
      max_micros: 12_000_000,
      approved_scope_hash: SCOPE_A,
    });
    ledger.settleReservation("r1-settled-batch", 10_398_529, "receipt-r1-batch");

    ledger.reserveCall({
      program_id: auth.program_id,
      lease_id: "lease-run-1",
      idempotency_key: "u1",
      call_ref: "arm-b/item-1",
      max_micros: 1_527_080,
      approved_scope_hash: SCOPE_A,
    });
    ledger.reserveCall({
      program_id: auth.program_id,
      lease_id: "lease-run-1",
      idempotency_key: "u2",
      call_ref: "arm-b/item-2",
      max_micros: 1_437_810,
      approved_scope_hash: SCOPE_A,
    });
    ledger.recordPreflight(auth.program_id, "pf-direct-probes", 2_568, "direct probe preflights");

    const crashed = ledger.crashLease("lease-run-1");
    expect(crashed.lease.state).toBe("crashed");
    expect(crashed.unknown_transitioned).toBe(2);

    const afterCrash = ledger.getProgramBudgetStatus(auth.program_id);
    expect(afterCrash.ceiling_micros).toBe(24_390_000);
    expect(afterCrash.settled_micros).toBe(10_398_529);
    expect(afterCrash.active_reserved_micros).toBe(0);
    expect(afterCrash.unknown_micros).toBe(2_964_890);
    expect(afterCrash.preflight_micros).toBe(2_568);
    expect(afterCrash.open_lease_headroom_micros).toBe(0);
    expect(afterCrash.remaining_micros).toBe(11_024_013);

    // Reproduce legacy faulty formula arithmetic:
    const legacyCeiling = 26_000_000;
    const legacyLease2 = legacyCeiling - afterCrash.settled_micros;
    const excessAuthorization = legacyLease2 - afterCrash.remaining_micros;
    const historicalLease2Settled = 14_838_377;
    const legacyTotalSettled = afterCrash.settled_micros + historicalLease2Settled + afterCrash.preflight_micros;
    const legacySettledOverspend = legacyTotalSettled - auth.ceiling_micros;
    const legacyMaxExposureOverspend = legacyTotalSettled + afterCrash.unknown_micros - auth.ceiling_micros;
    expect(legacyLease2).toBe(15_601_471);
    expect(excessAuthorization).toBe(4_577_458);
    expect(legacySettledOverspend).toBe(849_474);
    expect(legacyMaxExposureOverspend).toBe(3_814_364);

    // (a) REFUSES $26.00 ceiling bump without explicit amendProgramBudget + strictly newer owner_approval_ref
    expectDenied(
      () => ledger.bindProgramBudget({ ...auth, ceiling_micros: 26_000_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );
    expectDenied(
      () => ledger.amendProgramBudget({ ...auth, ceiling_micros: 26_000_000, auth_version: 2 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );
    expectDenied(
      () => ledger.amendProgramBudget({ ...auth, ceiling_micros: 26_000_000, owner_approval_ref: "approval-ref-v2", auth_version: 1 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    // (b) REFUSES $15.601471 second lease
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "lease-run-2-legacy", worker_id: "worker-run-2", approved_scope_hash: SCOPE_A, requested_micros: 15_601_471 }),
      /DENIED: CEILING_EXCEEDED/,
      "CAP_STOP",
    );

    // (c) REFUSES $11.024014 (1 microdollar over)
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "lease-run-2-over1", worker_id: "worker-run-2", approved_scope_hash: SCOPE_A, requested_micros: 11_024_014 }),
      /DENIED: CEILING_EXCEEDED/,
      "CAP_STOP",
    );

    // (d) ALLOWS exact max legitimate second lease 11_024_013 micros; remaining_micros becomes 0
    const lease2 = ledger.openLease({
      program_id: auth.program_id,
      lease_id: "lease-run-2-exact",
      worker_id: "worker-run-2",
      approved_scope_hash: SCOPE_A,
      requested_micros: 11_024_013,
    });
    expect(lease2.lease_micros).toBe(11_024_013);
    const afterLease2 = ledger.getProgramBudgetStatus(auth.program_id);
    expect(afterLease2.remaining_micros).toBe(0);
    expect(afterLease2.status).toBe("exhausted");
    expect(afterLease2.open_leases).toHaveLength(1);

    // Even inside lease 2, requesting 1 microdollar beyond 11_024_013 is refused
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "lease-run-2-exact", idempotency_key: "r2-max", call_ref: "arm-a/final", max_micros: 11_024_013 });
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "lease-run-2-exact", idempotency_key: "r2-over", call_ref: "arm-a/overflow", max_micros: 1 }),
      /DENIED: LEASE_CEILING_EXCEEDED/,
      "CAP_STOP",
    );
    ledger.close();
  });
});

describe("2. concurrent multi-worker race across OS processes", () => {
  test("two parallel processes racing for $8 leases against $10 remaining grant strictly 1, and concurrent call reserves serialize cleanly", async () => {
    const dir = makeDir("pbudget-t2-");
    const dbPath = join(dir, "race.sqlite");
    const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "race-program", ceiling_micros: 10 * DOLLAR });
    ledger.bindProgramBudget(auth);
    ledger.close();

    const leaseScript = join(dir, "lease-worker.ts");
    writeFileSync(
      leaseScript,
      `import { ProgramBudgetLedger } from ${JSON.stringify(MODULE_PATH)};
const [dbPath, workerId, leaseId, scopeHash, nowIso] = Bun.argv.slice(2);
const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(nowIso!) });
try {
  const lease = ledger.openLease({ program_id: "race-program", lease_id: leaseId!, worker_id: workerId!, approved_scope_hash: scopeHash!, requested_micros: 8_000_000 });
  console.log(JSON.stringify({ ok: true, lease_id: lease.lease_id, lease_micros: lease.lease_micros }));
} catch (err: any) {
  console.log(JSON.stringify({ ok: false, code: err.code ?? "ERR", message: err.message }));
} finally {
  ledger.close();
}
`,
    );

    const spawnWorker = (script: string, args: string[]) => {
      const p = Bun.spawn([process.execPath, "--no-env-file", script, ...args], { stdout: "pipe", stderr: "pipe" });
      return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ out: out.trim(), err: err.trim(), code }));
    };

    const [w1, w2] = await Promise.all([
      spawnWorker(leaseScript, [dbPath, "proc-1", "lease-proc-1", SCOPE_A, BASE_NOW]),
      spawnWorker(leaseScript, [dbPath, "proc-2", "lease-proc-2", SCOPE_A, BASE_NOW]),
    ]);
    expect(w1.code).toBe(0);
    expect(w2.code).toBe(0);
    const r1 = JSON.parse(w1.out) as { ok: boolean; code?: string; lease_id?: string };
    const r2 = JSON.parse(w2.out) as { ok: boolean; code?: string; lease_id?: string };
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    const loser = r1.ok ? r2 : r1;
    const winner = r1.ok ? r1 : r2;
    expect(loser.code).toBe("CAP_STOP");

    const reserveScript = join(dir, "reserve-worker.ts");
    writeFileSync(
      reserveScript,
      `import { ProgramBudgetLedger } from ${JSON.stringify(MODULE_PATH)};
const [dbPath, leaseId, key, nowIso] = Bun.argv.slice(2);
const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(nowIso!) });
try {
  const res = ledger.reserveCall({ program_id: "race-program", lease_id: leaseId!, idempotency_key: key!, call_ref: "call-" + key!, max_micros: 5_000_000 });
  console.log(JSON.stringify({ ok: true, reservation_id: res.reservation_id }));
} catch (err: any) {
  console.log(JSON.stringify({ ok: false, code: err.code ?? "ERR", message: err.message }));
} finally {
  ledger.close();
}
`,
    );

    const [c1, c2] = await Promise.all([
      spawnWorker(reserveScript, [dbPath, winner.lease_id!, "race-call-1", BASE_NOW]),
      spawnWorker(reserveScript, [dbPath, winner.lease_id!, "race-call-2", BASE_NOW]),
    ]);
    const cr1 = JSON.parse(c1.out) as { ok: boolean; code?: string };
    const cr2 = JSON.parse(c2.out) as { ok: boolean; code?: string };
    expect([cr1.ok, cr2.ok].filter(Boolean)).toHaveLength(1);
    expect((cr1.ok ? cr2 : cr1).code).toBe("CAP_STOP");

    const verify = ProgramBudgetLedger.open(dbPath, { now: () => new Date(BASE_NOW) });
    const snap = verify.getProgramBudgetStatus("race-program");
    expect(snap.open_leases).toHaveLength(1);
    expect(snap.active_reserved_micros).toBe(5_000_000);
    expect(snap.open_lease_headroom_micros).toBe(3_000_000);
    expect(snap.remaining_micros).toBe(2_000_000);
    expect(snap.settled_micros + snap.active_reserved_micros + snap.unknown_micros + snap.preflight_micros + snap.open_lease_headroom_micros).toBe(8_000_000);
    verify.close();
  });
});

describe("3. multi-crash, replacement-worker, and extra-arm chain", () => {
  test("3 consecutive crashes with unknown calls plus extra arm and replacement worker never exceed ceiling", () => {
    const dir = makeDir("pbudget-t3-");
    const ledger = ProgramBudgetLedger.open(join(dir, "chain.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "crash-chain-prog", ceiling_micros: 10_000_000 });
    ledger.bindProgramBudget(auth);
    ledger.recordPreflight(auth.program_id, "pf-chain-0", 100_000, "initial probe");

    ledger.openLease({ program_id: auth.program_id, lease_id: "l-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 4_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "c1-ok", call_ref: "arm-1/t1", max_micros: 2_000_000 });
    ledger.settleReservation("c1-ok", 1_500_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "c1-unk", call_ref: "arm-1/t2", max_micros: 1_000_000 });
    expect(ledger.crashLease("l-1").unknown_transitioned).toBe(1);

    ledger.openLease({ program_id: auth.program_id, lease_id: "l-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 5_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-2", idempotency_key: "c2-ok", call_ref: "arm-2/t1", max_micros: 2_500_000 });
    ledger.settleReservation("c2-ok", 2_000_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-2", idempotency_key: "c2-unk", call_ref: "arm-2/t2", max_micros: 1_200_000 });
    expect(ledger.crashLease("l-2").unknown_transitioned).toBe(1);

    ledger.openLease({ program_id: auth.program_id, lease_id: "l-3-extra-arm", worker_id: "w-3", approved_scope_hash: SCOPE_A, requested_micros: 3_500_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-3-extra-arm", idempotency_key: "c3-ok", call_ref: "arm-extra/t1", max_micros: 2_000_000 });
    ledger.settleReservation("c3-ok", 1_800_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-3-extra-arm", idempotency_key: "c3-unk", call_ref: "arm-extra/t2", max_micros: 900_000 });
    expect(ledger.crashLease("l-3-extra-arm").unknown_transitioned).toBe(1);

    const s3 = ledger.getProgramBudgetStatus(auth.program_id);
    expect(s3.settled_micros).toBe(5_300_000);
    expect(s3.unknown_micros).toBe(3_100_000);
    expect(s3.preflight_micros).toBe(100_000);
    expect(s3.remaining_micros).toBe(1_500_000);

    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-4-over", worker_id: "w-4", approved_scope_hash: SCOPE_A, requested_micros: 1_500_001 }),
      /DENIED: CEILING_EXCEEDED/,
      "CAP_STOP",
    );
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-4-exact", worker_id: "w-4", approved_scope_hash: SCOPE_A, requested_micros: 1_500_000 });
    const s4 = ledger.getProgramBudgetStatus(auth.program_id);
    expect(s4.remaining_micros).toBe(0);
    expect(s4.settled_micros + s4.active_reserved_micros + s4.unknown_micros + s4.preflight_micros + s4.open_lease_headroom_micros).toBe(auth.ceiling_micros);
    ledger.close();
  });
});

describe("4. duplicate settlement, preflight idempotency, and complete state-machine matrices", () => {
  test("exact replays are byte-identical no-ops and conflicting duplicates fail closed", () => {
    const dir = makeDir("pbudget-t4-");
    const ledger = ProgramBudgetLedger.open(join(dir, "idemp.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "idemp-prog", ceiling_micros: 5 * DOLLAR });
    ledger.bindProgramBudget(auth);
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 4 * DOLLAR });

    const r1 = ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "k-1", call_ref: "t1", max_micros: 1_000_000 });
    const r1Dup = ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "k-1", call_ref: "t1", max_micros: 1_000_000 });
    expect(r1Dup).toEqual(r1);
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "k-1", call_ref: "t1", max_micros: 1_000_001 }),
      /DENIED: RESERVE_CONFLICT/,
      "E_RESERVE_CONFLICT",
    );

    const settled1 = ledger.settleReservation("k-1", 650_000, "rcpt-1");
    const snapBefore = JSON.stringify(ledger.getProgramBudgetStatus(auth.program_id));
    const settled2 = ledger.settleReservation("k-1", 650_000, "rcpt-1");
    expect(settled2).toEqual(settled1);
    expect(JSON.stringify(ledger.getProgramBudgetStatus(auth.program_id))).toBe(snapBefore);

    expectDenied(() => ledger.settleReservation("k-1", 650_001, "rcpt-1"), /DENIED: SETTLE_CONFLICT/, "E_SETTLE_CONFLICT");
    expectDenied(() => ledger.settleReservation("k-1", 650_000, "rcpt-2"), /DENIED: SETTLE_CONFLICT/, "E_SETTLE_CONFLICT");

    const pf1 = ledger.recordPreflight(auth.program_id, "pf-1", 12_345, "probe-a");
    expect(pf1.idempotent_replay).toBe(false);
    const pfSnapBefore = JSON.stringify(ledger.getProgramBudgetStatus(auth.program_id));
    const pf2 = ledger.recordPreflight(auth.program_id, "pf-1", 12_345, "probe-a");
    expect(pf2.idempotent_replay).toBe(true);
    expect(JSON.stringify(ledger.getProgramBudgetStatus(auth.program_id))).toBe(pfSnapBefore);

    expectDenied(() => ledger.recordPreflight(auth.program_id, "pf-1", 12_346, "probe-a"), /DENIED: PREFLIGHT_CONFLICT/, "E_SETTLE_CONFLICT");
    expectDenied(() => ledger.recordPreflight(auth.program_id, "pf-1", 12_345, "probe-b"), /DENIED: PREFLIGHT_CONFLICT/, "E_SETTLE_CONFLICT");
    ledger.close();
  });

  test("covers all program_leases (open/closed/crashed x close/crash) and program_reservations (reserved/unknown/settled x settle/mark_unknown/reconcile) state transitions", () => {
    const dir = makeDir("pbudget-matrix-");
    const ledger = ProgramBudgetLedger.open(join(dir, "matrix.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "matrix-prog", ceiling_micros: 10 * DOLLAR });
    ledger.bindProgramBudget(auth);

    // program_leases: open x close, closed x close (idempotent), closed x crash (conflict)
    ledger.openLease({ program_id: auth.program_id, lease_id: "ml-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 4 * DOLLAR });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "ml-1", idempotency_key: "mk-1", call_ref: "c1", max_micros: 1_000_000 });
    const closed1 = ledger.closeLease("ml-1", "closed");
    expect(closed1.lease.state).toBe("closed");
    expect(closed1.lease.closed_at_utc).not.toBeNull();
    expect(closed1.lease.headroom_micros).toBe(0);
    expect(closed1.unknown_transitioned).toBe(1);
    const closedReplay = ledger.closeLease("ml-1", "closed");
    expect(closedReplay.lease.state).toBe("closed");
    expect(closedReplay.unknown_transitioned).toBe(0);
    expectDenied(() => ledger.crashLease("ml-1"), /DENIED: LEASE_STATE_CONFLICT/, "E_SETTLE_CONFLICT");

    // program_leases: open x crash, crashed x crash (idempotent), crashed x close (conflict)
    ledger.openLease({ program_id: auth.program_id, lease_id: "ml-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 2 * DOLLAR });
    const crashed1 = ledger.crashLease("ml-2");
    expect(crashed1.lease.state).toBe("crashed");
    const crashedReplay = ledger.crashLease("ml-2");
    expect(crashedReplay.lease.state).toBe("crashed");
    expect(crashedReplay.unknown_transitioned).toBe(0);
    expectDenied(() => ledger.closeLease("ml-2", "closed"), /DENIED: LEASE_STATE_CONFLICT/, "E_SETTLE_CONFLICT");

    // program_reservations: reserved x reconcile (conflict), reserved x mark_unknown, unknown x mark_unknown (idempotent), settled x mark_unknown (conflict)
    ledger.openLease({ program_id: auth.program_id, lease_id: "ml-3", worker_id: "w-3", approved_scope_hash: SCOPE_A, requested_micros: 4 * DOLLAR });
    const rActive = ledger.reserveCall({ program_id: auth.program_id, lease_id: "ml-3", idempotency_key: "mk-act", call_ref: "c2", max_micros: 1_000_000 });
    expectDenied(() => ledger.reconcileUnknownReservation(rActive.reservation_id, 500_000, "rcpt-early"), /DENIED: RESERVATION_STILL_ACTIVE/, "E_SETTLE_CONFLICT");
    expect(ledger.getProgramBudgetStatus(auth.program_id).active_reserved_micros).toBe(1_000_000);

    const marked1 = ledger.markReservationUnknown("mk-act");
    expect(marked1.state).toBe("unknown");
    expect(marked1.actual_micros).toBeNull();
    const stAfterMark = ledger.getProgramBudgetStatus(auth.program_id);
    expect(stAfterMark.active_reserved_micros).toBe(0);
    expect(stAfterMark.unknown_micros).toBe(2_000_000);
    const marked2 = ledger.markReservationUnknown("mk-act");
    expect(marked2).toEqual(marked1);

    ledger.reserveCall({ program_id: auth.program_id, lease_id: "ml-3", idempotency_key: "mk-set", call_ref: "c3", max_micros: 500_000 });
    ledger.settleReservation("mk-set", 400_000, "rcpt-set");
    expectDenied(() => ledger.markReservationUnknown("mk-set"), /DENIED: SETTLE_CONFLICT/, "E_SETTLE_CONFLICT");
    expect(ledger.getProgramBudgetStatus(auth.program_id).settled_micros).toBe(400_000);
    ledger.close();
  });
});

describe("5. late settlement reconciliation of unknown reservations", () => {
  test("(a) unknown settles under max_micros releasing exact delta while preserving prior settled spend", () => {
    const dir = makeDir("pbudget-t5a-");
    const ledger = ProgramBudgetLedger.open(join(dir, "rec-a.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "rec-a", ceiling_micros: 5_000_000 });
    ledger.bindProgramBudget(auth);
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 5_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "k-settled", call_ref: "c1", max_micros: 1_000_000 });
    ledger.settleReservation("k-settled", 800_000);
    const unk = ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "k-unk", call_ref: "c2", max_micros: 2_000_000 });
    ledger.crashLease("l-1");

    expect(ledger.getProgramBudgetStatus(auth.program_id).remaining_micros).toBe(2_200_000);
    expectDenied(() => ledger.settleReservation("k-unk", 1_250_000), /DENIED: RESERVATION_UNKNOWN_USE_RECONCILE/, "E_SETTLE_CONFLICT");

    const rec = ledger.reconcileUnknownReservation(unk.reservation_id, 1_250_000, "provider-receipt-101");
    expect(rec.reservation.state).toBe("settled");
    expect(rec.status.settled_micros).toBe(2_050_000);
    expect(rec.status.unknown_micros).toBe(0);
    expect(rec.status.remaining_micros).toBe(2_950_000);
    expect(ledger.reconcileUnknownReservation(unk.reservation_id, 1_250_000, "provider-receipt-101").status.remaining_micros).toBe(2_950_000);
    expectDenied(() => ledger.reconcileUnknownReservation(unk.reservation_id, 1_250_001, "provider-receipt-101"), /DENIED: RECONCILE_CONFLICT/, "E_SETTLE_CONFLICT");
    ledger.close();
  });

  test("(b) unknown settles late AFTER expiry or stop updates accounting without resurrecting dispatch", () => {
    const dir = makeDir("pbudget-t5b-");
    let now = new Date(BASE_NOW);
    const ledger = ProgramBudgetLedger.open(join(dir, "rec-b.sqlite"), { now: () => now });
    const authExp = makeAuth({ program_id: "rec-expired", ceiling_micros: 5_000_000, expires_at_utc: "2026-12-15T02:00:00.000Z" });
    const authStop = makeAuth({ program_id: "rec-stopped", ceiling_micros: 5_000_000 });
    ledger.bindProgramBudget(authExp);
    ledger.bindProgramBudget(authStop);

    ledger.openLease({ program_id: authExp.program_id, lease_id: "le-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 3_000_000 });
    const unkExp = ledger.reserveCall({ program_id: authExp.program_id, lease_id: "le-1", idempotency_key: "ke-1", call_ref: "c1", max_micros: 2_000_000 });
    ledger.crashLease("le-1");

    ledger.openLease({ program_id: authStop.program_id, lease_id: "ls-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 3_000_000 });
    const unkStop = ledger.reserveCall({ program_id: authStop.program_id, lease_id: "ls-1", idempotency_key: "ks-1", call_ref: "c1", max_micros: 2_000_000 });
    ledger.crashLease("ls-1");
    ledger.tripStopCondition(authStop.program_id, "stage0_hold", "operator halted");

    now = new Date("2026-12-15T03:00:00.000Z");
    const recExp = ledger.reconcileUnknownReservation(unkExp.reservation_id, 500_000, "rcpt-late-exp");
    expect(recExp.status.settled_micros).toBe(500_000);
    expect(recExp.status.unknown_micros).toBe(0);
    expect(recExp.status.remaining_micros).toBe(4_500_000);
    expect(recExp.status.expired).toBe(true);
    expect(recExp.status.status).toBe("expired");
    expectDenied(
      () => ledger.openLease({ program_id: authExp.program_id, lease_id: "le-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 100_000 }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );

    const recStop = ledger.reconcileUnknownReservation(unkStop.reservation_id, 500_000, "rcpt-late-stop");
    expect(recStop.status.settled_micros).toBe(500_000);
    expect(recStop.status.unknown_micros).toBe(0);
    expect(recStop.status.status).toBe("stopped");
    expect(recStop.status.stopped_reasons).toEqual(["stage0_hold"]);
    expectDenied(
      () => ledger.openLease({ program_id: authStop.program_id, lease_id: "ls-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 100_000 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );
    ledger.close();
  });

  test("(c) unknown settles > max_micros debits overrun and halts further dispatch immediately when ceiling exhausted or breached", () => {
    const dir = makeDir("pbudget-t5c-");
    const ledger = ProgramBudgetLedger.open(join(dir, "rec-c.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "rec-overrun", ceiling_micros: 3_000_000 });
    ledger.bindProgramBudget(auth);
    ledger.openLease({ program_id: auth.program_id, lease_id: "lo-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 2_800_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "lo-1", idempotency_key: "ko-1", call_ref: "c1", max_micros: 1_800_000 });
    ledger.settleReservation("ko-1", 1_800_000);
    const unk = ledger.reserveCall({ program_id: auth.program_id, lease_id: "lo-1", idempotency_key: "ko-unk", call_ref: "c2", max_micros: 1_000_000 });
    ledger.crashLease("lo-1");
    expect(ledger.getProgramBudgetStatus(auth.program_id).remaining_micros).toBe(200_000);

    const rec = ledger.reconcileUnknownReservation(unk.reservation_id, 1_500_000, "rcpt-overrun-1");
    expect(rec.status.settled_micros).toBe(3_300_000);
    expect(rec.status.unknown_micros).toBe(0);
    expect(rec.status.remaining_micros).toBe(-300_000);
    expect(rec.status.status).toBe("stopped");
    expect(rec.status.stopped_reasons).toContain("overrun_ceiling_exhausted");
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "lo-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 1 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );

    const authSib = makeAuth({ program_id: "rec-sibling-overrun", ceiling_micros: 5_000_000 });
    ledger.bindProgramBudget(authSib);
    ledger.openLease({ program_id: authSib.program_id, lease_id: "lsib-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 });
    const unkSib = ledger.reserveCall({ program_id: authSib.program_id, lease_id: "lsib-1", idempotency_key: "ksib-unk", call_ref: "c1", max_micros: 1_000_000 });
    ledger.crashLease("lsib-1");
    ledger.openLease({ program_id: authSib.program_id, lease_id: "lsib-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 4_000_000 });
    const recSib = ledger.reconcileUnknownReservation(unkSib.reservation_id, 1_200_000, "rcpt-sib-overrun");
    expect(recSib.status.remaining_micros).toBe(-200_000);
    expect(recSib.status.status).toBe("stopped");
    expectDenied(
      () => ledger.reserveCall({ program_id: authSib.program_id, lease_id: "lsib-2", idempotency_key: "ksib-call", call_ref: "c2", max_micros: 100_000 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );
    ledger.close();
  });
});

describe("6. expiry, scope drift, stop-condition trip, reserve/amend guards, and corrupt state fail closed", () => {
  test("strict ISO validation, expiry, scope drift (incl. stale open lease revocation), ceiling-reduction/preflight-overrun guards, and corrupt SQLite states grant 0 leases or calls", () => {
    expect(parseStrictIsoUtc("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIsoUtc("2026-12-15")).toBeNull();
    expect(parseStrictIsoUtc("2026-12-15T01:00:00.000Z")).not.toBeNull();

    const dir = makeDir("pbudget-t6-");
    expectDenied(
      () => ProgramBudgetLedger.open(join(dir, "remote.sqlite"), { mounts: [{ point: "/", type: "fuse.drive" }] }),
      /SQLite locking does not hold/,
      "E_LEDGER_PATH",
    );

    let now = new Date(BASE_NOW);
    const dbPath = join(dir, "guards.sqlite");
    const ledger = ProgramBudgetLedger.open(dbPath, { now: () => now });
    const auth = makeAuth({ program_id: "guards-prog", ceiling_micros: 5_000_000, expires_at_utc: "2026-12-15T02:00:00.000Z" });
    ledger.bindProgramBudget(auth);

    // Open a lease under SCOPE_A before amendment
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-scope-a", worker_id: "w-a", approved_scope_hash: SCOPE_A, requested_micros: 2_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-scope-a", idempotency_key: "ka-1", call_ref: "c1", max_micros: 1_000_000 });
    ledger.settleReservation("ka-1", 1_000_000);

    // Scope drift / stop_condition removal / expiry extension without amendProgramBudget fail closed
    expectDenied(() => ledger.bindProgramBudget({ ...auth, approved_scope_hash: SCOPE_B }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(() => ledger.bindProgramBudget({ ...auth, expires_at_utc: "2026-12-17T02:00:00.000Z" }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(() => ledger.bindProgramBudget({ ...auth, stop_conditions: ["ceiling_exhausted"] }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-drift", worker_id: "w-1", approved_scope_hash: SCOPE_B, requested_micros: 1_000_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    // Ceiling reduction below committed (1_000_000) fails closed with E_CAP_TOO_LOW
    expectDenied(
      () => ledger.amendProgramBudget({ ...auth, ceiling_micros: 999_999, auth_version: 2, owner_approval_ref: "approval-ref-low" }),
      /DENIED: CEILING_BELOW_COMMITTED/,
      "E_CAP_TOO_LOW",
    );

    // Explicit amendProgramBudget to SCOPE_B immediately revokes stale open lease l-scope-a even when approved_scope_hash is omitted on reserveCall
    const amended = ledger.amendProgramBudget({ ...auth, approved_scope_hash: SCOPE_B, ceiling_micros: 6_000_000, auth_version: 2, owner_approval_ref: "approval-ref-v2" });
    expect(amended.ceiling_micros).toBe(6_000_000);
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-scope-a", idempotency_key: "ka-stale", call_ref: "c-stale", max_micros: 100_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-old-scope", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );
    ledger.closeLease("l-scope-a", "closed");

    // Reserve negative guards: missing lease, closed lease, and unspent program exhaustion inside open lease
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "no-such-lease", idempotency_key: "k-miss", call_ref: "c", max_micros: 100_000 }),
      /DENIED: LEASE_NOT_FOUND/,
      "E_LEDGER_MISSING",
    );
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-scope-a", idempotency_key: "k-closed", call_ref: "c", max_micros: 100_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    ledger.openLease({ program_id: auth.program_id, lease_id: "l-ok", worker_id: "w-1", approved_scope_hash: SCOPE_B, requested_micros: 5_000_000 });
    ledger.recordPreflight(auth.program_id, "pf-squeeze", 4_500_000, "external probe squeezing unspent");
    // Unspent is now 6M - (1M settled + 4.5M preflight) = 500k; lease headroom is 5M, but call for 600k fails on program ceiling
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-ok", idempotency_key: "k-unspent", call_ref: "c", max_micros: 600_000 }),
      /DENIED: CEILING_EXCEEDED/,
      "CAP_STOP",
    );

    // Closed lease under current scope refuses reserveCall with E_LEASE_CLOSED
    ledger.closeLease("l-ok", "closed");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-ok", idempotency_key: "k-closed-b", call_ref: "c", max_micros: 100_000 }),
      /DENIED: LEASE_CLOSED/,
      "E_LEASE_CLOSED",
    );

    // Expiry exact boundary blocks openLease and reserveCall
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-exp-check", worker_id: "w-1", approved_scope_hash: SCOPE_B, requested_micros: 400_000 });
    now = new Date("2026-12-15T02:00:00.000Z");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-exp-check", idempotency_key: "k-exp", call_ref: "c1", max_micros: 100_000, approved_scope_hash: SCOPE_B }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-exp", worker_id: "w-2", approved_scope_hash: SCOPE_B, requested_micros: 100_000 }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );

    // Preflight pushing spend past ceiling trips preflight_ceiling_exceeded automatically
    now = new Date(BASE_NOW);
    const authPf = makeAuth({ program_id: "pf-over-prog", ceiling_micros: 1_000_000 });
    ledger.bindProgramBudget(authPf);
    ledger.recordPreflight(authPf.program_id, "pf-overrun", 1_000_001, "overrun probe");
    const pfSt = ledger.getProgramBudgetStatus(authPf.program_id);
    expect(pfSt.status).toBe("stopped");
    expect(pfSt.stopped_reasons).toContain("preflight_ceiling_exceeded");
    expectDenied(
      () => ledger.openLease({ program_id: authPf.program_id, lease_id: "l-pf", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );

    // Manual stop condition trip blocks dispatch
    ledger.tripStopCondition(auth.program_id, "stage0_hold", "manual halt");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-exp-check", idempotency_key: "k-stop", call_ref: "c2", max_micros: 100_000 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );
    ledger.close();

    // Corrupt SQLite states fail closed: (1) binary garbage, (2) active reservation on crashed lease, (3) dropped table
    const badBytesPath = join(dir, "corrupt-bytes.sqlite");
    writeFileSync(badBytesPath, "not-a-sqlite-database-at-all");
    expectDenied(() => ProgramBudgetLedger.open(badBytesPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");

    const tamperPath = join(dir, "tamper.sqlite");
    const tl = ProgramBudgetLedger.open(tamperPath, { now: () => new Date(BASE_NOW) });
    tl.bindProgramBudget(makeAuth({ program_id: "tamper-prog" }));
    tl.openLease({ program_id: "tamper-prog", lease_id: "lt-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 5_000_000 });
    tl.reserveCall({ program_id: "tamper-prog", lease_id: "lt-1", idempotency_key: "kt-1", call_ref: "c1", max_micros: 1_000_000 });
    tl.close();
    const rawDb = new Database(tamperPath);
    rawDb.run("UPDATE program_leases SET state = 'crashed', closed_at_utc = ? WHERE lease_id = 'lt-1'", [BASE_NOW]);
    rawDb.close();
    const tl2 = ProgramBudgetLedger.open(tamperPath, { now: () => new Date(BASE_NOW) });
    expectDenied(
      () => tl2.openLease({ program_id: "tamper-prog", lease_id: "lt-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 }),
      /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/,
      "E_LEDGER_RECORD",
    );
    tl2.close();

    const dropPath = join(dir, "dropped.sqlite");
    const dl = ProgramBudgetLedger.open(dropPath, { now: () => new Date(BASE_NOW) });
    dl.bindProgramBudget(makeAuth({ program_id: "drop-prog" }));
    dl.close();
    const rawDrop = new Database(dropPath);
    rawDrop.exec("DROP TABLE program_stops");
    rawDrop.close();
    expectDenied(() => ProgramBudgetLedger.open(dropPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");
  });
});

describe("7. zero-interference and rollback verification", () => {
  test("strictly additive over existing ledger files with zero cross-imports and zero mutation of LocalLedger DBs", async () => {
    const dir = makeDir("pbudget-t7-");
    const localPath = join(dir, "existing-local.sqlite");
    const local = LocalLedger.open(localPath, () => new Date(BASE_NOW));
    local.addLease({
      schema: 1,
      kind: "lease",
      item: "existing-item",
      seq: 1,
      lease_id: "existing-lease-1",
      run_id: "run-1",
      machine_id: "m-1",
      reserved_micros: 5_000_000,
      expires_at: EXPIRES_OK,
      created_at: BASE_NOW,
    });
    const res = await local.reserve({
      idempotency_key: "local-1",
      lease_id: "existing-lease-1",
      cell: { run_id: "run-1", arm: "before", task: "t1", model: "test-model", trial: 0, attempt: 1, meter_id: "m1" },
      max_micros: 500_000,
    });
    expect(res.ok).toBe(true);
    local.close();

    const hashBefore = createHash("sha256").update(readFileSync(localPath)).digest("hex");
    expectDenied(() => ProgramBudgetLedger.open(localPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");
    expect(createHash("sha256").update(readFileSync(localPath)).digest("hex")).toBe(hashBefore);

    const ledgerDir = join(ROOT, "src/runner/ledger");
    for (const file of readdirSync(ledgerDir)) {
      if (!file.endsWith(".ts")) continue;
      expect(readFileSync(join(ledgerDir, file), "utf8")).not.toContain("program-budget");
    }
    expect(readFileSync(join(ROOT, "src/runner/spend.ts"), "utf8")).not.toContain("program-budget");
  });
});

describe("8. multi-environment authoritative HTTP coordinator, role separation, concurrent race, and split-brain refusal", () => {
  test("enforces $24.39 -> $11.024013 across isolated worker dirs, worker/admin token separation, mandatory authority pinning, and protocol fail-closed guards", async () => {
    const dirA = makeDir("pbudget-coord-A-");
    const dirB = makeDir("pbudget-worker-B-");
    const dirC = makeDir("pbudget-worker-C-");
    const dirD = makeDir("pbudget-worker-D-");
    const workerPass = "coord-worker-pass-01";
    const ownerPass = "coord-owner-pass-02";

    const ledgerA = ProgramBudgetLedger.open(join(dirA, "authoritative.sqlite"), { now: () => new Date(BASE_NOW) });
    // Reject identical worker and admin tokens at startup
    expectDenied(() => startProgramBudgetServer({ ledger: ledgerA, authToken: workerPass, adminToken: workerPass }), /adminToken must differ/, "E_USAGE");

    const serverA = startProgramBudgetServer({ ledger: ledgerA, authToken: workerPass, adminToken: ownerPass });

    try {
      const auth = makeAuth();

      // Explicit owner bootstrap returns durable authority_id; direct worker construction requires expectedAuthorityId
      expectDenied(
        () => new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: workerPass, expectedAuthorityId: "" }),
        /expectedAuthorityId must be a non-empty trimmed string/,
        "E_USAGE",
      );
      const boot = await ProgramBudgetRemoteClient.bootstrap({ baseUrl: serverA.url, adminToken: ownerPass, auth });
      expect(boot.authority_id).toBe(serverA.authority_id);
      expect("client" in boot).toBe(false);
      const ownerClient = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: ownerPass, expectedAuthorityId: boot.authority_id });

      // Worker 1 in isolated dirB connects ONLY to authoritative coordinator A with workerPass + durable authority_id
      const workerB = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: workerPass, expectedAuthorityId: boot.authority_id });
      // Worker token cannot call owner-only routes (/bind, /amend, /reconcile-unknown, /trip-stop)
      await expectDeniedAsync(() => workerB.bindProgramBudget({ ...auth, ceiling_micros: 26_000_000 }), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");
      await expectDeniedAsync(() => workerB.amendProgramBudget({ ...auth, ceiling_micros: 26_000_000, auth_version: 2, owner_approval_ref: "self-approve" }), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");
      await expectDeniedAsync(() => workerB.tripStopCondition(auth.program_id, "stage0_hold", "worker attempt"), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");

      await workerB.authorizeLease({ program_id: auth.program_id, lease_id: "http-l1", worker_id: "worker-dirB", approved_scope_hash: SCOPE_A, requested_micros: 24_390_000 });
      await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-settled", call_ref: "dirB/batch", max_micros: 12_000_000, approved_scope_hash: SCOPE_A });
      await workerB.settleReservation("hb-settled", 10_398_529, "rcpt-dirB");
      const hbU1 = await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-u1", call_ref: "dirB/u1", max_micros: 1_527_080 });
      await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-u2", call_ref: "dirB/u2", max_micros: 1_437_810 });
      await workerB.recordPreflight(auth.program_id, "hb-pf", 2_568, "dirB preflight");
      const crashedB = await workerB.crashLease("http-l1");
      expect(crashedB.unknown_transitioned).toBe(2);
      expect(existsSync(join(dirB, "program.sqlite"))).toBe(false);
      await expectDeniedAsync(() => workerB.reconcileUnknownReservation(hbU1.reservation_id, 0, "forged"), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");

      // Worker 2 restarts in brand-new isolated dirC pointing to SAME coordinator A
      const workerC = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: workerPass, expectedAuthorityId: boot.authority_id });
      await expectDeniedAsync(() => ownerClient.bindProgramBudget({ ...auth, ceiling_micros: 26_000_000 }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
      await expectDeniedAsync(
        () => workerC.authorizeLease({ program_id: auth.program_id, lease_id: "http-l2-over1", worker_id: "worker-dirC", approved_scope_hash: SCOPE_A, requested_micros: 11_024_014 }),
        /DENIED: CEILING_EXCEEDED/,
        "CAP_STOP",
      );

      // Worker 2 (dirC) and Worker 3 (dirD) race concurrently over HTTP for $8.00 each against $11.024013 remaining
      const workerD = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: workerPass, expectedAuthorityId: boot.authority_id });
      const [resC, resD] = await Promise.allSettled([
        workerC.authorizeLease({ program_id: auth.program_id, lease_id: "http-race-C", worker_id: "worker-dirC", approved_scope_hash: SCOPE_A, requested_micros: 8_000_000 }),
        workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-race-D", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 8_000_000 }),
      ]);
      const wins = [resC, resD].filter((r) => r.status === "fulfilled");
      const losses = [resC, resD].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(wins).toHaveLength(1);
      expect(losses).toHaveLength(1);
      expect((losses[0]!.reason as LedgerError).code).toBe("CAP_STOP");

      await expectDeniedAsync(
        () => workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-rem-over", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 3_024_014 }),
        /DENIED: CEILING_EXCEEDED/,
        "CAP_STOP",
      );
      await workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-rem-exact", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 3_024_013 });
      const finalStatus = await workerC.getProgramBudgetStatus(auth.program_id);
      expect(finalStatus.remaining_micros).toBe(0);
      expect(finalStatus.settled_micros + finalStatus.active_reserved_micros + finalStatus.unknown_micros + finalStatus.preflight_micros + finalStatus.open_lease_headroom_micros).toBe(24_390_000);

      // Owner client exercises /reconcile-unknown, /amend, /trip-stop; worker exercises /mark-unknown and /close-lease
      const recOwner = await ownerClient.reconcileUnknownReservation(hbU1.reservation_id, 1_500_000, "owner-receipt-1");
      expect(recOwner.status.remaining_micros).toBe(27_080);
      await workerD.reserveCall({ program_id: auth.program_id, lease_id: "http-rem-exact", idempotency_key: "hd-1", call_ref: "dirD/c1", max_micros: 100_000 });
      expect((await workerD.markReservationUnknown("hd-1")).state).toBe("unknown");
      expect((await workerD.closeLease("http-rem-exact", "closed")).lease.state).toBe("closed");
      const amendedHttp = await ownerClient.amendProgramBudget({ ...auth, ceiling_micros: 25_000_000, auth_version: 2, owner_approval_ref: "owner-http-v2" });
      expect(amendedHttp.ceiling_micros).toBe(25_000_000);
      const stoppedHttp = await ownerClient.tripStopCondition(auth.program_id, "stage0_hold", "owner http halt");
      expect(stoppedHttp.reason).toBe("stage0_hold");
      await expectDeniedAsync(
        () => workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-after-stop", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 1 }),
        /DENIED: STOP_CONDITION_TRIPPED/,
        "CAP_STOP",
      );

      // Protocol guards: 405 GET, 401 missing/wrong auth, 404 unknown route, 400 array JSON
      expect((await fetch(serverA.url + "/status", { method: "GET" })).status).toBe(405);
      expect((await fetch(serverA.url + "/status", { method: "POST", body: "{}" })).status).toBe(401);
      expect((await fetch(serverA.url + "/nope", { method: "POST", headers: { authorization: "Bearer " + workerPass }, body: "{}" })).status).toBe(404);
      expect((await fetch(serverA.url + "/status", { method: "POST", headers: { authorization: "Bearer " + workerPass }, body: "[]" })).status).toBe(400);
      const badAuthClient = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: "wrong-pass", expectedAuthorityId: boot.authority_id });
      await expectDeniedAsync(() => badAuthClient.getProgramBudgetStatus(auth.program_id), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");

      // Local SQLite fallback in dirC forbidden when requireRemoteCoordinator is true (creates NO local DB)
      const forbiddenLocalPath = join(dirC, "independent-local.sqlite");
      expectDenied(
        () => ProgramBudgetLedger.open(forbiddenLocalPath, { requireRemoteCoordinator: true }),
        /DENIED: E_INDEPENDENT_LOCAL_LEDGER_FORBIDDEN/,
        "E_LEDGER_PATH",
      );
      expect(existsSync(forbiddenLocalPath)).toBe(false);

      // Server without adminToken default-denies admin routes; replacement DB fails closed on authority_id mismatch
      const ledgerRogue = ProgramBudgetLedger.open(join(dirC, "rogue.sqlite"), { now: () => new Date(BASE_NOW) });
      const serverRogue = startProgramBudgetServer({ ledger: ledgerRogue, authToken: workerPass });
      try {
        expect((await fetch(serverRogue.url + "/bind", { method: "POST", headers: { authorization: "Bearer " + workerPass }, body: JSON.stringify(auth) })).status).toBe(401);
        const pinnedClient = new ProgramBudgetRemoteClient({ baseUrl: serverRogue.url, authToken: workerPass, expectedAuthorityId: boot.authority_id });
        await expectDeniedAsync(() => pinnedClient.getProgramBudgetStatus(auth.program_id), /DENIED: AUTHORITY_MISMATCH/, "E_LEDGER_RECORD");
      } finally {
        serverRogue.stop();
        ledgerRogue.close();
      }

      // Malformed remote responses (JSON null and prototype code name 'toString') fail closed with LedgerError
      const badJsonSrv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname === "/status") return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
          return new Response(JSON.stringify({ ok: false, authority_id: boot.authority_id, code: "toString", message: "bad code" }), { status: 409, headers: { "content-type": "application/json" } });
        },
      });
      try {
        const badClient = new ProgramBudgetRemoteClient({ baseUrl: `http://127.0.0.1:${badJsonSrv.port}`, authToken: workerPass, expectedAuthorityId: boot.authority_id });
        await expectDeniedAsync(() => badClient.getProgramBudgetStatus(auth.program_id), /non-object JSON/, "E_LEDGER_UNAVAILABLE");
        await expectDeniedAsync(() => badClient.closeLease("x"), /bad code/, "E_LEDGER_UNAVAILABLE");
      } finally {
        badJsonSrv.stop(true);
      }
    } finally {
      serverA.stop();
      ledgerA.close();
    }

    // Unreachable coordinator after stop fails closed with $0 spent
    const deadClient = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: workerPass, expectedAuthorityId: serverA.authority_id, timeoutMs: 2000 });
    await expectDeniedAsync(
      () => deadClient.authorizeLease({ program_id: "wave0-restart-authorization-regression", lease_id: "l-dead", worker_id: "w-dead", approved_scope_hash: SCOPE_A, requested_micros: 100_000 }),
      /DENIED: COORDINATOR_UNREACHABLE/,
      "E_LEDGER_UNAVAILABLE",
    );
  });
});

describe("9. money-safety invariants (failing-first against prior revision) and coordinator hardenings", () => {
  test("9a. idempotency never renews spending authority across settled/unknown, stopped, expired, scope-superseded, closed/crashed, or mismatched leases", () => {
    const dir = makeDir("pbudget-t9a-");
    let now = new Date(BASE_NOW);
    const ledger = ProgramBudgetLedger.open(join(dir, "replay.sqlite"), { now: () => now });
    const auth = makeAuth({ program_id: "replay-prog", ceiling_micros: 10 * DOLLAR, expires_at_utc: "2026-12-15T02:00:00.000Z" });
    ledger.bindProgramBudget(auth);
    ledger.openLease({ program_id: auth.program_id, lease_id: "rl-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 5 * DOLLAR });
    ledger.openLease({ program_id: auth.program_id, lease_id: "rl-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 5 * DOLLAR });

    // Active reserved replay on same open lease under active program succeeds
    const rActive = ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-active", call_ref: "c1", max_micros: 500_000, approved_scope_hash: SCOPE_A });
    expect(ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-active", call_ref: "c1", max_micros: 500_000, approved_scope_hash: SCOPE_A })).toEqual(rActive);

    // Mismatched lease_id on exact key fails closed
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-2", idempotency_key: "rk-active", call_ref: "c1", max_micros: 500_000, approved_scope_hash: SCOPE_A }),
      /DENIED: RESERVE_CONFLICT/,
      "E_RESERVE_CONFLICT",
    );

    // Replaying a settled key fails closed even while lease and program remain open
    const rSet = ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-settled", call_ref: "c2", max_micros: 500_000 });
    ledger.settleReservation(rSet.idempotency_key, 400_000, "rcpt-s");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-settled", call_ref: "c2", max_micros: 500_000 }),
      /DENIED: RESERVATION_NOT_ACTIVE/,
      "E_RESERVE_CONFLICT",
    );

    // Replaying an unknown key fails closed even while lease and program remain open
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-unk", call_ref: "c3", max_micros: 500_000 });
    ledger.markReservationUnknown("rk-unk");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-unk", call_ref: "c3", max_micros: 500_000 }),
      /DENIED: RESERVATION_NOT_ACTIVE/,
      "E_RESERVE_CONFLICT",
    );

    // Replaying an active key after program expiry fails closed
    now = new Date("2026-12-15T02:00:00.000Z");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-active", call_ref: "c1", max_micros: 500_000 }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );
    now = new Date(BASE_NOW);

    // Replaying an active key after lease close or crash fails closed
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-2", idempotency_key: "rk-crash", call_ref: "c4", max_micros: 500_000 });
    ledger.crashLease("rl-2");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-2", idempotency_key: "rk-crash", call_ref: "c4", max_micros: 500_000 }),
      /DENIED: LEASE_CLOSED/,
      "E_LEASE_CLOSED",
    );

    // Replaying an active key after scope amendment supersedes lease scope fails closed
    ledger.amendProgramBudget({ ...auth, approved_scope_hash: SCOPE_B, auth_version: 2, owner_approval_ref: "approval-ref-v2" });
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "rl-1", idempotency_key: "rk-active", call_ref: "c1", max_micros: 500_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    // Replaying an active key after stop condition trips fails closed
    const authStop = makeAuth({ program_id: "replay-stop", ceiling_micros: 5 * DOLLAR });
    ledger.bindProgramBudget(authStop);
    ledger.openLease({ program_id: authStop.program_id, lease_id: "rls-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 5 * DOLLAR });
    ledger.reserveCall({ program_id: authStop.program_id, lease_id: "rls-1", idempotency_key: "rk-stop", call_ref: "c5", max_micros: 500_000 });
    ledger.tripStopCondition(authStop.program_id, "stage0_hold", "operator halt");
    expectDenied(
      () => ledger.reserveCall({ program_id: authStop.program_id, lease_id: "rls-1", idempotency_key: "rk-stop", call_ref: "c5", max_micros: 500_000 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );
    ledger.close();
  });

  test("9b. exhausted means exhausted: reserveCall rejects max_micros <= 0 and invalid numbers in TypeScript and SQLite CHECK", () => {
    const dir = makeDir("pbudget-t9b-");
    const dbPath = join(dir, "exhausted.sqlite");
    const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "exhaust-prog", ceiling_micros: 1_000_000 });
    ledger.bindProgramBudget(auth);
    ledger.openLease({ program_id: auth.program_id, lease_id: "ex-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "ex-1", idempotency_key: "ex-full", call_ref: "c1", max_micros: 1_000_000 });
    expect(ledger.getProgramBudgetStatus(auth.program_id).remaining_micros).toBe(0);

    for (const bad of [0, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expectDenied(
        () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "ex-1", idempotency_key: "ex-bad-" + String(bad), call_ref: "c-bad", max_micros: bad }),
        /max_micros must be a positive safe integer/,
        "E_USAGE",
      );
    }
    ledger.close();

    // SQLite CHECK constraint itself rejects max_micros <= 0
    const raw = new Database(dbPath);
    expect(() =>
      raw.run(
        "INSERT INTO program_reservations (reservation_id, idempotency_key, program_id, lease_id, call_ref, max_micros, state, actual_micros, provider_receipt_ref, created_at_utc, settled_at_utc) VALUES ('r0', 'k0', 'exhaust-prog', 'ex-1', 'c0', 0, 'reserved', NULL, NULL, ?, NULL)",
        [BASE_NOW],
      ),
    ).toThrow(/CHECK constraint failed/i);
    raw.close();
  });

  test("9c. durability is mandatory: open() fails closed on empty, whitespace, :memory:, :temp:, and file: ephemeral paths", () => {
    const badPaths = [
      "",
      "   ",
      ":memory:",
      ":MEMORY:",
      ":temp:",
      ":TEMP:",
      "file::memory:",
      "file::memory:?cache=shared",
      "file:",
      "file:?cache=shared",
      "file:ephemeral.sqlite?mode=memory",
      "file:///tmp/ephemeral.sqlite?mode=memory",
    ];
    for (const bad of badPaths) {
      expectDenied(() => ProgramBudgetLedger.open(bad), /DENIED: EPHEMERAL_LEDGER_FORBIDDEN/, "E_LEDGER_PATH");
    }
  });

  test("9d. ambiguity stops execution: existing DB missing or corrupt authority_id (or dropped tables) fails closed without mutating DB file", () => {
    const dir = makeDir("pbudget-t9d-");
    const dbPath = join(dir, "missing-aid.sqlite");
    const ledger = ProgramBudgetLedger.open(dbPath, { now: () => new Date(BASE_NOW) });
    ledger.bindProgramBudget(makeAuth({ program_id: "aid-prog" }));
    ledger.close();

    const raw = new Database(dbPath);
    raw.run("DELETE FROM meta WHERE key = 'authority_id'");
    raw.close();

    const fixedPast = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(dbPath, fixedPast, fixedPast);
    const hashBefore = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    const mtimeBefore = statSync(dbPath).mtimeMs;

    expectDenied(() => ProgramBudgetLedger.open(dbPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");

    expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(hashBefore);
    expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
    const verify = new Database(dbPath, { readonly: true });
    const metaRows = verify.query("SELECT key, value FROM meta").all() as { key: string; value: string }[];
    verify.close();
    expect(metaRows).toHaveLength(1);
    expect(metaRows[0]?.key).toBe("format");

    // Existing DB with whitespace authority_id also fails closed untouched
    const rawWs = new Database(dbPath);
    rawWs.run("INSERT INTO meta (key, value) VALUES ('authority_id', '   ')");
    rawWs.close();
    const wsHashBefore = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    expectDenied(() => ProgramBudgetLedger.open(dbPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");
    expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(wsHashBefore);

    // Existing non-empty SQLite DB with all tables dropped fails closed untouched
    const allDropPath = join(dir, "all-dropped.sqlite");
    const dEmpty = new Database(allDropPath);
    dEmpty.exec("CREATE TABLE temp_only (id INT); DROP TABLE temp_only;");
    dEmpty.close();
    const dropHashBefore = createHash("sha256").update(readFileSync(allDropPath)).digest("hex");
    expectDenied(() => ProgramBudgetLedger.open(allDropPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");
    expect(createHash("sha256").update(readFileSync(allDropPath)).digest("hex")).toBe(dropHashBefore);

    // Existing 0-byte truncated ledger file fails closed without reinitializing or mutating the file
    const truncPath = join(dir, "truncated.sqlite");
    const tl = ProgramBudgetLedger.open(truncPath, { now: () => new Date(BASE_NOW) });
    tl.bindProgramBudget(makeAuth({ program_id: "trunc-prog" }));
    tl.close();
    truncateSync(truncPath, 0);
    utimesSync(truncPath, fixedPast, fixedPast);
    const truncMtime = statSync(truncPath).mtimeMs;
    expectDenied(() => ProgramBudgetLedger.open(truncPath), /existing ledger file is empty/, "E_LEDGER_RECORD");
    expect(statSync(truncPath).size).toBe(0);
    expect(statSync(truncPath).mtimeMs).toBe(truncMtime);

    // Non-regular path (directory), dangling symlink to NFS mount, live symlink, and volatile tmpfs/ramfs mounts fail closed
    expectDenied(() => ProgramBudgetLedger.open(dir), /not a regular file/, "E_LEDGER_RECORD");
    const nfsDir = makeDir("pbudget-fake-nfs-");
    const danglingLink = join(dir, "dangling.sqlite");
    const nfsTarget = join(nfsDir, "budget.sqlite");
    symlinkSync(nfsTarget, danglingLink);
    expectDenied(
      () => ProgramBudgetLedger.open(danglingLink, { mounts: [{ point: "/", type: "ext4" }, { point: nfsDir, type: "nfs4" }] }),
      /DENIED: SYMLINK_LEDGER_FORBIDDEN/,
      "E_LEDGER_PATH",
    );
    expect(existsSync(nfsTarget)).toBe(false);

    const liveLink = join(dir, "live.sqlite");
    symlinkSync(dbPath, liveLink);
    expectDenied(() => ProgramBudgetLedger.open(liveLink), /DENIED: SYMLINK_LEDGER_FORBIDDEN/, "E_LEDGER_PATH");

    const volDir = makeDir("pbudget-vol-");
    const volParentLink = join(dir, "vol-dir-link");
    symlinkSync(volDir, volParentLink);
    expectDenied(
      () => ProgramBudgetLedger.open(join(volDir, "shm.sqlite"), { mounts: [{ point: "/", type: "ext4" }, { point: volDir, type: "tmpfs" }] }),
      /DENIED: EPHEMERAL_LEDGER_FORBIDDEN/,
      "E_LEDGER_PATH",
    );
    expectDenied(
      () => ProgramBudgetLedger.open(join(volParentLink, "shm.sqlite"), { mounts: [{ point: "/", type: "ext4" }, { point: volDir, type: "tmpfs" }] }),
      /DENIED: EPHEMERAL_LEDGER_FORBIDDEN/,
      "E_LEDGER_PATH",
    );
    expect(existsSync(join(volDir, "shm.sqlite"))).toBe(false);
  });

  test("9e. timeout idempotency (openLease, amendProgramBudget), non-string scope validation, overrun guard, and HTTP body/redirect/IPv6 hardenings", async () => {
    const dir = makeDir("pbudget-t9e-");
    const ledger = ProgramBudgetLedger.open(join(dir, "harden.sqlite"), { now: () => new Date(BASE_NOW) });
    const auth = makeAuth({ program_id: "harden-prog", ceiling_micros: 10 * DOLLAR });
    ledger.bindProgramBudget(auth);

    // openLease timeout idempotency while open; rejects payload mismatch or closed/crashed replay
    const l1 = ledger.openLease({ program_id: auth.program_id, lease_id: "hl-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 8 * DOLLAR });
    const l1Retry = ledger.openLease({ program_id: auth.program_id, lease_id: "hl-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 8 * DOLLAR });
    expect(l1Retry).toEqual(l1);
    expect(ledger.getProgramBudgetStatus(auth.program_id).remaining_micros).toBe(2 * DOLLAR);
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "hl-1", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 8 * DOLLAR }),
      /DENIED: LEASE_ALREADY_EXISTS/,
      "E_RESERVE_CONFLICT",
    );

    // reserveCall rejects non-string approved_scope_hash with E_USAGE
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "hl-1", idempotency_key: "hk-bad-scope", call_ref: "c1", max_micros: 100_000, approved_scope_hash: [SCOPE_A] as unknown as string }),
      /approved_scope_hash must be 64-hex sha256/,
      "E_USAGE",
    );

    // Overrun completely absorbed within its own lease headroom does not falsely trip overrun_ceiling_exhausted even when prior preflight made remaining_micros < 0
    ledger.recordPreflight(auth.program_id, "hpf-1", 3 * DOLLAR, "squeezes remaining below 0 while unspent is 7M");
    expect(ledger.getProgramBudgetStatus(auth.program_id).remaining_micros).toBe(-1 * DOLLAR);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "hl-1", idempotency_key: "hk-absorb", call_ref: "c2", max_micros: 500_000 });
    ledger.settleReservation("hk-absorb", 500_001, "rcpt-absorb");
    const stAbsorb = ledger.getProgramBudgetStatus(auth.program_id);
    expect(stAbsorb.stopped_reasons).toEqual([]);
    expect(stAbsorb.remaining_micros).toBe(-1 * DOLLAR);

    // While remaining_micros < 0, openLease idempotent replay fails closed with CAP_STOP
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "hl-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 8 * DOLLAR }),
      /DENIED: CEILING_EXCEEDED/,
      "CAP_STOP",
    );

    // Closing hl-1 makes openLease replay fail closed with E_LEASE_CLOSED
    ledger.closeLease("hl-1", "closed");
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "hl-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 8 * DOLLAR }),
      /DENIED: LEASE_CLOSED/,
      "E_LEASE_CLOSED",
    );

    // Active settleReservation overrun exhausting ceiling trips overrun_ceiling_exhausted
    const authOv = makeAuth({ program_id: "active-overrun", ceiling_micros: 1_000_000 });
    ledger.bindProgramBudget(authOv);
    ledger.openLease({ program_id: authOv.program_id, lease_id: "ov-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 });
    ledger.reserveCall({ program_id: authOv.program_id, lease_id: "ov-1", idempotency_key: "ov-k1", call_ref: "c1", max_micros: 500_000 });
    ledger.settleReservation("ov-k1", 1_100_000, "rcpt-ov");
    expect(ledger.getProgramBudgetStatus(authOv.program_id).stopped_reasons).toContain("overrun_ceiling_exhausted");

    // Negative validation on validateAuth, parseCoordinatorUrl (credentials/query/hash/scheme), and malformed coordinator result
    expectDenied(() => ledger.bindProgramBudget(makeAuth({ program_id: "bad-c", ceiling_micros: 0 })), /ceiling_micros/, "E_USAGE");
    expectDenied(() => ledger.bindProgramBudget(makeAuth({ program_id: "bad-d", stop_conditions: ["dup", "dup"] })), /duplicate stop_condition/, "E_USAGE");
    expectDenied(() => new ProgramBudgetRemoteClient({ baseUrl: "ftp://127.0.0.1:9999", authToken: "tok", expectedAuthorityId: ledger.authority_id }), /http or https/, "E_USAGE");
    expectDenied(() => new ProgramBudgetRemoteClient({ baseUrl: "http://acct" + ":pw" + "@127.0.0.1:8080", authToken: "tok", expectedAuthorityId: ledger.authority_id }), /credentials, query, or hash/, "E_USAGE");
    expectDenied(() => new ProgramBudgetRemoteClient({ baseUrl: "http://127.0.0.1:8080?x=1", authToken: "tok", expectedAuthorityId: ledger.authority_id }), /credentials, query, or hash/, "E_USAGE");
    const noResSrv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch() { return new Response(JSON.stringify({ ok: true, authority_id: ledger.authority_id }), { status: 200, headers: { "content-type": "application/json" } }); },
    });
    try {
      const noResClient = new ProgramBudgetRemoteClient({ baseUrl: noResSrv.url.origin, authToken: "tok", expectedAuthorityId: ledger.authority_id });
      await expectDeniedAsync(() => noResClient.getProgramBudgetStatus(auth.program_id), /missing or invalid result/, "E_LEDGER_RECORD");
    } finally { noResSrv.stop(true); }

    // amendProgramBudget timeout idempotency returns current auth; conflicting replay or stale version fails closed
    const v2 = { ...auth, ceiling_micros: 12 * DOLLAR, auth_version: 2, owner_approval_ref: "approval-ref-v2" };
    expect(ledger.amendProgramBudget(v2)).toEqual(v2);
    expect(ledger.amendProgramBudget(v2)).toEqual(v2);
    expectDenied(() => ledger.amendProgramBudget({ ...v2, ceiling_micros: 13 * DOLLAR }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");

    // Coordinator HTTP server: maxRequestBodySize (64 KiB) returns 413, redirect fails closed without following, IPv6 origin is bracketed
    const workerPass = "harden-worker-pass";
    const srv = startProgramBudgetServer({ ledger, authToken: workerPass });
    try {
      const oversize = await fetch(srv.url + "/status", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + workerPass },
        body: JSON.stringify({ program_id: auth.program_id, pad: "x".repeat(70_000) }),
      });
      expect(oversize.status).toBe(413);
    } finally {
      srv.stop();
    }

    let redirectTargetHit = false;
    const targetSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { redirectTargetHit = true; return new Response("{}"); } });
    const redirSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.redirect(targetSrv.url.origin + "/status", 307); } });
    try {
      const redirClient = new ProgramBudgetRemoteClient({ baseUrl: redirSrv.url.origin, authToken: workerPass, expectedAuthorityId: ledger.authority_id });
      await expectDeniedAsync(() => redirClient.getProgramBudgetStatus(auth.program_id), /DENIED: COORDINATOR_UNREACHABLE/, "E_LEDGER_UNAVAILABLE");
      expect(redirectTargetHit).toBe(false);
    } finally {
      redirSrv.stop(true);
      targetSrv.stop(true);
    }

    // Oversized responses (both Content-Length header and streamed chunks) fail closed before full buffering
    let streamedChunks = 0;
    const bigSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.startsWith("/cl/")) {
          return new Response(new Uint8Array(1_100_000).fill(65), { status: 200 });
        }
        const chunk = new Uint8Array(262_144).fill(65);
        return new Response(new ReadableStream({
          pull(ctrl) {
            streamedChunks += 1;
            if (streamedChunks > 200) { ctrl.close(); return; }
            ctrl.enqueue(chunk);
          },
        }));
      },
    });
    try {
      const clClient = new ProgramBudgetRemoteClient({ baseUrl: bigSrv.url.origin + "/cl", authToken: workerPass, expectedAuthorityId: ledger.authority_id });
      await expectDeniedAsync(() => clClient.getProgramBudgetStatus(auth.program_id), /oversized response/, "E_LEDGER_UNAVAILABLE");
      const streamClient = new ProgramBudgetRemoteClient({ baseUrl: bigSrv.url.origin, authToken: workerPass, expectedAuthorityId: ledger.authority_id });
      await expectDeniedAsync(() => streamClient.getProgramBudgetStatus(auth.program_id), /oversized response/, "E_LEDGER_UNAVAILABLE");
      expect(streamedChunks).toBeLessThan(100);
    } finally {
      bigSrv.stop(true);
    }

    let srv6: ReturnType<typeof startProgramBudgetServer> | null = null;
    try { srv6 = startProgramBudgetServer({ ledger, authToken: workerPass, hostname: "::1" }); } catch { srv6 = null; }
    if (srv6) {
      try {
        expect(srv6.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
        const c6 = new ProgramBudgetRemoteClient({ baseUrl: srv6.url, authToken: workerPass, expectedAuthorityId: srv6.authority_id });
        expect((await c6.getProgramBudgetStatus(auth.program_id)).ceiling_micros).toBe(12 * DOLLAR);
      } finally {
        srv6.stop();
      }
    }
    // Two concurrent OS processes cold-opening the same brand-new ledger path observe the exact same authority_id
    const coldPath = join(dir, "cold-race.sqlite");
    const coldScript = join(dir, "cold-open.ts");
    writeFileSync(
      coldScript,
      `import { ProgramBudgetLedger } from ${JSON.stringify(MODULE_PATH)};
const l = ProgramBudgetLedger.open(Bun.argv[2]!);
console.log(l.authority_id);
l.close();
`,
    );
    const runCold = () => {
      const p = Bun.spawn([process.execPath, "--no-env-file", coldScript, coldPath], { stdout: "pipe", stderr: "pipe" });
      return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    };
    const [[out1, err1, c1], [out2, err2, c2]] = await Promise.all([runCold(), runCold()]);
    expect(c1).toBe(0);
    expect(c2).toBe(0);
    expect(err1.trim()).toBe("");
    expect(err2.trim()).toBe("");
    expect(out1.trim()).toMatch(/^pba_/);
    expect(out1.trim()).toBe(out2.trim());
    ledger.close();
  });
});
