import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgramBudgetLedger,
  ProgramBudgetRemoteClient,
  parseStrictIsoUtc,
  startProgramBudgetServer,
  type ProgramBudgetAuth,
} from "../../../src/runner/budget/program-budget.ts";
import type { ReasonCode } from "../../../src/errors/codes.ts";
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

    // Run 1 opens lease 1, settles $10.398529, leaves 2 unresolved calls ($1.527080 + $1.437810 = $2.964890),
    // records $0.002568 external preflights, then crashes.
    const lease1 = ledger.openLease({
      program_id: auth.program_id,
      lease_id: "lease-run-1",
      worker_id: "worker-run-1",
      approved_scope_hash: SCOPE_A,
      requested_micros: 24_390_000,
    });
    expect(lease1.lease_micros).toBe(24_390_000);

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

    // Now race two parallel processes reserving $5.00 each on the winning $8.00 lease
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

    // Crash 1: settle 1_500_000, leave 1_000_000 unknown
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-1", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 4_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "c1-ok", call_ref: "arm-1/t1", max_micros: 2_000_000 });
    ledger.settleReservation("c1-ok", 1_500_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-1", idempotency_key: "c1-unk", call_ref: "arm-1/t2", max_micros: 1_000_000 });
    expect(ledger.crashLease("l-1").unknown_transitioned).toBe(1);

    // Crash 2: settle 2_000_000, leave 1_200_000 unknown
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-2", worker_id: "w-2", approved_scope_hash: SCOPE_A, requested_micros: 5_000_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-2", idempotency_key: "c2-ok", call_ref: "arm-2/t1", max_micros: 2_500_000 });
    ledger.settleReservation("c2-ok", 2_000_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-2", idempotency_key: "c2-unk", call_ref: "arm-2/t2", max_micros: 1_200_000 });
    expect(ledger.crashLease("l-2").unknown_transitioned).toBe(1);

    // Crash 3: extra arm joins; settle 1_800_000, leave 900_000 unknown
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-3-extra-arm", worker_id: "w-3", approved_scope_hash: SCOPE_A, requested_micros: 3_500_000 });
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-3-extra-arm", idempotency_key: "c3-ok", call_ref: "arm-extra/t1", max_micros: 2_000_000 });
    ledger.settleReservation("c3-ok", 1_800_000);
    ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-3-extra-arm", idempotency_key: "c3-unk", call_ref: "arm-extra/t2", max_micros: 900_000 });
    expect(ledger.crashLease("l-3-extra-arm").unknown_transitioned).toBe(1);

    // Remaining: 10_000_000 - (5_300_000 settled + 3_100_000 unknown + 100_000 preflight) = 1_500_000
    const s3 = ledger.getProgramBudgetStatus(auth.program_id);
    expect(s3.settled_micros).toBe(5_300_000);
    expect(s3.unknown_micros).toBe(3_100_000);
    expect(s3.preflight_micros).toBe(100_000);
    expect(s3.remaining_micros).toBe(1_500_000);

    // Replacement worker 4 cannot exceed 1_500_000 even by 1 microdollar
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

describe("4. duplicate settlement and preflight idempotency", () => {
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
    const snapAfter = JSON.stringify(ledger.getProgramBudgetStatus(auth.program_id));
    expect(settled2).toEqual(settled1);
    expect(snapAfter).toBe(snapBefore);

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
    // Normal settleReservation refuses unknown rows; must use reconcileUnknownReservation with receipt
    expectDenied(() => ledger.settleReservation("k-unk", 1_250_000), /DENIED: RESERVATION_UNKNOWN_USE_RECONCILE/, "E_SETTLE_CONFLICT");

    const rec = ledger.reconcileUnknownReservation(unk.reservation_id, 1_250_000, "provider-receipt-101");
    expect(rec.reservation.state).toBe("settled");
    expect(rec.status.settled_micros).toBe(2_050_000);
    expect(rec.status.unknown_micros).toBe(0);
    expect(rec.status.remaining_micros).toBe(2_950_000);
    // Idempotent replay of exact reconcile succeeds; conflicting amount fails closed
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

    // Advance clock past expiry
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

    // Settles at 1_500_000 (> max 1_000_000): absorbs 500_000 overrun, remaining becomes -300_000, trips halt immediately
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

    // Also test overrun breaching an active sibling lease allocation: halts sibling call dispatch immediately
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

describe("6. expiry, scope drift, stop-condition trip, and ambiguous/corrupt state fail closed", () => {
  test("strict ISO validation, expiry, scope drift, stop conditions, and corrupt SQLite states grant 0 leases or calls", () => {
    expect(parseStrictIsoUtc("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIsoUtc("2026-12-15")).toBeNull();
    expect(parseStrictIsoUtc("2026-12-15T01:00:00.000Z")).not.toBeNull();

    const dir = makeDir("pbudget-t6-");
    // Remote/FUSE mount refused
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

    // Scope drift / stop_condition removal / expiry extension without amendProgramBudget fail closed
    expectDenied(() => ledger.bindProgramBudget({ ...auth, approved_scope_hash: SCOPE_B }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(() => ledger.bindProgramBudget({ ...auth, expires_at_utc: "2026-12-17T02:00:00.000Z" }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(() => ledger.bindProgramBudget({ ...auth, stop_conditions: ["ceiling_exhausted"] }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-drift", worker_id: "w-1", approved_scope_hash: SCOPE_B, requested_micros: 1_000_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    // Explicit amendProgramBudget with strictly newer owner_approval_ref + auth_version works
    const amended = ledger.amendProgramBudget({ ...auth, approved_scope_hash: SCOPE_B, ceiling_micros: 6_000_000, auth_version: 2, owner_approval_ref: "approval-ref-v2" });
    expect(amended.ceiling_micros).toBe(6_000_000);
    // Old scope hash now rejected
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-old-scope", worker_id: "w-1", approved_scope_hash: SCOPE_A, requested_micros: 1_000_000 }),
      /DENIED: SCOPE_OR_CEILING_CHANGED/,
      "E_ITEM_BOUND",
    );

    // Open lease with valid amended scope, then advance past expiry -> reserveCall and new openLease both fail closed
    ledger.openLease({ program_id: auth.program_id, lease_id: "l-ok", worker_id: "w-1", approved_scope_hash: SCOPE_B, requested_micros: 2_000_000 });
    now = new Date("2026-12-15T02:00:00.000Z"); // exact boundary is expired
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-ok", idempotency_key: "k-exp", call_ref: "c1", max_micros: 100_000, approved_scope_hash: SCOPE_B }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );
    expectDenied(
      () => ledger.openLease({ program_id: auth.program_id, lease_id: "l-exp", worker_id: "w-2", approved_scope_hash: SCOPE_B, requested_micros: 100_000 }),
      /DENIED: PROGRAM_EXPIRED/,
      "E_LEASE_CLOSED",
    );

    // Reset clock before expiry and trip stop condition -> fails closed
    now = new Date(BASE_NOW);
    ledger.tripStopCondition(auth.program_id, "stage0_hold", "manual halt");
    expectDenied(
      () => ledger.reserveCall({ program_id: auth.program_id, lease_id: "l-ok", idempotency_key: "k-stop", call_ref: "c2", max_micros: 100_000 }),
      /DENIED: STOP_CONDITION_TRIPPED/,
      "CAP_STOP",
    );
    ledger.close();

    // Ambiguous/corrupt state checks:
    // (1) Binary-corrupted SQLite file
    const badBytesPath = join(dir, "corrupt-bytes.sqlite");
    writeFileSync(badBytesPath, "not-a-sqlite-database-at-all");
    expectDenied(() => ProgramBudgetLedger.open(badBytesPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");

    // (2) Tampered active reservation on crashed lease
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

    // (3) Dropped required table (e.g. program_stops tampered out) refuses to open instead of recreating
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
    // Opening an existing LocalLedger DB as a ProgramBudgetLedger fails closed and leaves bytes untouched
    expectDenied(() => ProgramBudgetLedger.open(localPath), /DENIED: CORRUPT_OR_AMBIGUOUS_STATE/, "E_LEDGER_RECORD");
    const hashAfter = createHash("sha256").update(readFileSync(localPath)).digest("hex");
    expect(hashAfter).toBe(hashBefore);

    // Existing runner ledger files have zero dependency on program-budget.ts (clean single-module rollback)
    const ledgerDir = join(ROOT, "src/runner/ledger");
    for (const file of readdirSync(ledgerDir)) {
      if (!file.endsWith(".ts")) continue;
      const body = readFileSync(join(ledgerDir, file), "utf8");
      expect(body).not.toContain("program-budget");
    }
    expect(readFileSync(join(ROOT, "src/runner/spend.ts"), "utf8")).not.toContain("program-budget");
  });
});

describe("8. multi-environment authoritative HTTP coordinator, concurrent race, and split-brain refusal", () => {
  test("enforces $24.39 -> $11.024013 across isolated worker dirs, concurrent HTTP race, and fails closed on local fallback or authority mismatch", async () => {
    const dirA = makeDir("pbudget-coord-A-");
    const dirB = makeDir("pbudget-worker-B-");
    const dirC = makeDir("pbudget-worker-C-");
    const dirD = makeDir("pbudget-worker-D-");
    const coordPass = "coord-test-pass-01";

    const ledgerA = ProgramBudgetLedger.open(join(dirA, "authoritative.sqlite"), { now: () => new Date(BASE_NOW) });
    const serverA = startProgramBudgetServer({ ledger: ledgerA, authToken: coordPass });

    try {
      const auth = makeAuth();

      // Worker 1 in isolated dirB connects ONLY to authoritative coordinator A
      const workerB = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: coordPass, expectedAuthorityId: serverA.authority_id });
      await workerB.bindProgramBudget(auth);
      await workerB.authorizeLease({ program_id: auth.program_id, lease_id: "http-l1", worker_id: "worker-dirB", approved_scope_hash: SCOPE_A, requested_micros: 24_390_000 });
      await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-settled", call_ref: "dirB/batch", max_micros: 12_000_000, approved_scope_hash: SCOPE_A });
      await workerB.settleReservation("hb-settled", 10_398_529, "rcpt-dirB");
      await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-u1", call_ref: "dirB/u1", max_micros: 1_527_080 });
      await workerB.reserveCall({ program_id: auth.program_id, lease_id: "http-l1", idempotency_key: "hb-u2", call_ref: "dirB/u2", max_micros: 1_437_810 });
      await workerB.recordPreflight(auth.program_id, "hb-pf", 2_568, "dirB preflight");
      const crashedB = await workerB.crashLease("http-l1");
      expect(crashedB.unknown_transitioned).toBe(2);
      expect(existsSync(join(dirB, "program.sqlite"))).toBe(false);

      // Worker 2 restarts in brand-new isolated dirC pointing to SAME coordinator A
      const workerC = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: coordPass, expectedAuthorityId: serverA.authority_id });
      await expectDeniedAsync(() => workerC.bindProgramBudget({ ...auth, ceiling_micros: 26_000_000 }), /DENIED: SCOPE_OR_CEILING_CHANGED/, "E_ITEM_BOUND");
      await expectDeniedAsync(
        () => workerC.authorizeLease({ program_id: auth.program_id, lease_id: "http-l2-over1", worker_id: "worker-dirC", approved_scope_hash: SCOPE_A, requested_micros: 11_024_014 }),
        /DENIED: CEILING_EXCEEDED/,
        "CAP_STOP",
      );

      // Worker 2 (dirC) and Worker 3 (dirD) race concurrently over HTTP for $8.00 each against $11.024013 remaining
      const workerD = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: coordPass, expectedAuthorityId: serverA.authority_id });
      const [resC, resD] = await Promise.allSettled([
        workerC.authorizeLease({ program_id: auth.program_id, lease_id: "http-race-C", worker_id: "worker-dirC", approved_scope_hash: SCOPE_A, requested_micros: 8_000_000 }),
        workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-race-D", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 8_000_000 }),
      ]);
      const wins = [resC, resD].filter((r) => r.status === "fulfilled");
      const losses = [resC, resD].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(wins).toHaveLength(1);
      expect(losses).toHaveLength(1);
      expect((losses[0]!.reason as LedgerError).code).toBe("CAP_STOP");

      // Exact remainder $3.024013 can be claimed; $3.024014 refused -> combined across dirB + dirC + dirD == $24.390000
      await expectDeniedAsync(
        () => workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-rem-over", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 3_024_014 }),
        /DENIED: CEILING_EXCEEDED/,
        "CAP_STOP",
      );
      await workerD.authorizeLease({ program_id: auth.program_id, lease_id: "http-rem-exact", worker_id: "worker-dirD", approved_scope_hash: SCOPE_A, requested_micros: 3_024_013 });
      const finalStatus = await workerC.getProgramBudgetStatus(auth.program_id);
      expect(finalStatus.remaining_micros).toBe(0);
      expect(finalStatus.settled_micros + finalStatus.active_reserved_micros + finalStatus.unknown_micros + finalStatus.preflight_micros + finalStatus.open_lease_headroom_micros).toBe(24_390_000);

      // Wrong bearer token refused with 401
      const badAuthClient = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: "wrong-pass" });
      await expectDeniedAsync(() => badAuthClient.getProgramBudgetStatus(auth.program_id), /DENIED: UNAUTHORIZED/, "E_APPROVAL_BYPASS");

      // Local SQLite fallback in dirC forbidden when requireRemoteCoordinator is true (creates NO local DB)
      const forbiddenLocalPath = join(dirC, "independent-local.sqlite");
      expectDenied(
        () => ProgramBudgetLedger.open(forbiddenLocalPath, { requireRemoteCoordinator: true }),
        /DENIED: E_INDEPENDENT_LOCAL_LEDGER_FORBIDDEN/,
        "E_LEDGER_PATH",
      );
      expect(existsSync(forbiddenLocalPath)).toBe(false);

      // Split-brain secondary coordinator with different SQLite DB fails closed on authority_id mismatch
      const ledgerRogue = ProgramBudgetLedger.open(join(dirC, "rogue.sqlite"), { now: () => new Date(BASE_NOW) });
      const serverRogue = startProgramBudgetServer({ ledger: ledgerRogue, authToken: coordPass });
      try {
        const pinnedClient = new ProgramBudgetRemoteClient({ baseUrl: serverRogue.url, authToken: coordPass, expectedAuthorityId: serverA.authority_id });
        await expectDeniedAsync(() => pinnedClient.bindProgramBudget(auth), /DENIED: AUTHORITY_MISMATCH/, "E_LEDGER_RECORD");
      } finally {
        serverRogue.stop();
        ledgerRogue.close();
      }
    } finally {
      serverA.stop();
      ledgerA.close();
    }

    // Unreachable coordinator after stop fails closed with $0 spent
    const deadClient = new ProgramBudgetRemoteClient({ baseUrl: serverA.url, authToken: coordPass, expectedAuthorityId: serverA.authority_id, timeoutMs: 2000 });
    await expectDeniedAsync(
      () => deadClient.authorizeLease({ program_id: "wave0-restart-authorization-regression", lease_id: "l-dead", worker_id: "w-dead", approved_scope_hash: SCOPE_A, requested_micros: 100_000 }),
      /DENIED: COORDINATOR_UNREACHABLE/,
      "E_LEDGER_UNAVAILABLE",
    );
  });
});
