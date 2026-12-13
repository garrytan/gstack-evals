import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerStatus, machineId, openLease, recordApproval, settleLease, sharedRun } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { isRecordFile, LedgerError, readItem, slotPath } from "../../src/runner/ledger/record.ts";
import type { CellAttempt, LedgerReply } from "../../src/types.ts";
import { admitThisCheckout } from "../rig/helpers.ts";

// A shared budget: several invocations spend from one line item as named stages. The invariant under test is
//   closed stages' spend and unknown charge + every open stage's plan + the next plan <= the budget,
// held atomically across processes, with a stage closing alone.

const ROOT = join(import.meta.dir, "../..");
const LEDGER = join(ROOT, "src/runner/ledger");
const BIN = join(ROOT, "bin/gstack-evals");
const DOLLAR = 1_000_000;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "ledger-stages-"));
  dirs.push(d);
  return d;
};

const quote = { words: "(paraphrase) approved the cap", by: "the owner", source: "a test gate" };
const usage = { input: 1000, output: 200, reasoning: 50, cache_read: 0, cache_write: 0 };
const cell = (run: string, trial: number): CellAttempt => ({ run_id: run, arm: "after", task: "t1", model: "claude-opus-5-5", trial, attempt: 1, meter_id: "m-" + run });

function setup(cap = 10 * DOLLAR, item = "shared-a") {
  const dir = scratch();
  const record = join(dir, "record");
  recordApproval(record, { action: "init", item, cap_micros: cap, quotes: [quote], admission: "warn" });
  const path = join(dir, "machine.sqlite");
  return { dir, record, path, item, local: LocalLedger.open(path) };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
  return "ok";
}

const reservation = (r: LedgerReply) => {
  if (!r.ok) throw new Error(r.code + " " + r.message);
  return r.reservation;
};
const refusal = (r: LedgerReply) => (r.ok ? "ok" : r.code);
const budgetOf = (stage_id: string) => stage_id.slice(0, stage_id.lastIndexOf("+"));

describe("a shared budget's stages", () => {
  test("the first stage leases all the item has left as the budget, and later stages attach to it", () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 2 * DOLLAR });
    const pilot = openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 5 * DOLLAR });
    expect(smoke).toMatchObject({ line_item: item, run_id: "run-smoke", reserved_micros: 2 * DOLLAR, machine_id: machineId(), state: "open" });
    expect(smoke.lease_id).toMatch(/^shared-a\.0001\.[0-9a-f]{6}\+smoke\.1$/);
    expect(pilot.lease_id).toBe(budgetOf(smoke.lease_id) + "+pilot.2");
    const state = readItem(record, item);
    expect(state.leases.length).toBe(1);
    expect(state.leases[0]!.lease).toMatchObject({ lease_id: budgetOf(smoke.lease_id), run_id: sharedRun(item), shared: true, reserved_micros: 10 * DOLLAR });
    expect(state.run_id).toBe("shared:shared-a");
    expect(state.committed_micros).toBe(10 * DOLLAR);
    expect(local.stages(budgetOf(smoke.lease_id)).map((s) => [s.stage, s.run_id, s.plan_micros, s.state, s.committed_micros])).toEqual([
      ["smoke", "run-smoke", 2 * DOLLAR, "open", 2 * DOLLAR],
      ["pilot", "run-pilot", 5 * DOLLAR, "open", 5 * DOLLAR],
    ]);
    expect(local.stageBudget(smoke.lease_id)).toBe(budgetOf(smoke.lease_id));
    expect(local.stageBudget(budgetOf(smoke.lease_id))).toBeNull();
  });

  test("a stage whose plan would pass the budget is refused with CAP_STOP, and landing exactly on it is admitted", () => {
    const { record, local, item } = setup();
    openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 4 * DOLLAR });
    expect(codeOf(() => openLease(record, local, { item, run_id: "r2", stage: "pilot", amount_micros: 6 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(openLease(record, local, { item, run_id: "r2", stage: "pilot", amount_micros: 6 * DOLLAR }).reserved_micros).toBe(6 * DOLLAR);
    expect(codeOf(() => openLease(record, local, { item, run_id: "r3", stage: "wave", amount_micros: 1 }))).toBe("CAP_STOP");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r3", stage: "wave" }))).toBe("CAP_STOP");
  });

  test("a first stage that asks for more than the item has left is refused before any budget is leased", () => {
    const { record, local, item } = setup(3 * DOLLAR);
    expect(codeOf(() => openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 3 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(readItem(record, item).leases.length).toBe(0);
  });

  test("a stage with no amount takes everything the budget has left", () => {
    const { record, local, item } = setup();
    openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 3 * DOLLAR });
    expect(openLease(record, local, { item, run_id: "r2", stage: "pilot" }).reserved_micros).toBe(7 * DOLLAR);
  });

  test("a call spends from its own stage and never past the stage's plan", async () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 1 * DOLLAR });
    const a = reservation(await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell: cell("r1", 0), max_micros: 600_000 }));
    expect(refusal(await local.reserve({ idempotency_key: "k2", lease_id: smoke.lease_id, cell: cell("r1", 1), max_micros: 400_001 }))).toBe("CAP_STOP");
    expect(reservation(await local.settle(a.reservation_id, { kind: "spent", spent_micros: 250_000, usage })).spent_micros).toBe(250_000);
    expect(refusal(await local.reserve({ idempotency_key: "k3", lease_id: smoke.lease_id, cell: cell("r1", 2), max_micros: 750_000 }))).toBe("ok");
    expect(refusal(await local.reserve({ idempotency_key: "k4", lease_id: budgetOf(smoke.lease_id), cell: cell("r1", 3), max_micros: 1 }))).toBe("E_USAGE");
  });

  test("closing stage A settles only stage A: stage B keeps its calls, and nothing is written to the record", async () => {
    const { record, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 2 * DOLLAR });
    const b = openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 3 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 500_000 }));
    reservation(await local.reserve({ idempotency_key: "a2", lease_id: a.lease_id, cell: cell("ra", 1), max_micros: 300_000 }));
    const b1 = reservation(await local.reserve({ idempotency_key: "b1", lease_id: b.lease_id, cell: cell("rb", 0), max_micros: 700_000 }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 120_000, usage });

    const close = settleLease(record, local, a.lease_id);
    expect(close).toMatchObject({ lease_id: a.lease_id, how: "settled", spent_micros: 120_000, unknown_micros: 300_000, unknown_calls: 1 });
    expect(local.getLease(a.lease_id)!.state).toBe("settled");
    expect(existsSync(slotPath(record, { kind: "close", item, seq: 1 }))).toBe(false);
    expect(readItem(record, item).open?.lease_id).toBe(budgetOf(a.lease_id));

    expect(local.getLease(b.lease_id)!.state).toBe("open");
    expect(reservation(await local.settle(b1.reservation_id, { kind: "spent", spent_micros: 90_000, usage })).state).toBe("settled");
    expect(refusal(await local.reserve({ idempotency_key: "b2", lease_id: b.lease_id, cell: cell("rb", 1), max_micros: 100_000 }))).toBe("ok");
    expect(refusal(await local.reserve({ idempotency_key: "a3", lease_id: a.lease_id, cell: cell("ra", 2), max_micros: 1 }))).toBe("E_LEASE_CLOSED");
    expect(settleLease(record, local, a.lease_id)).toEqual(close);
  });

  test("a settled stage gives back only what it neither spent nor holds as unknown", async () => {
    const { record, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 6 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 2 * DOLLAR }));
    reservation(await local.reserve({ idempotency_key: "a2", lease_id: a.lease_id, cell: cell("ra", 1), max_micros: 1 * DOLLAR }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 500_000, usage });
    expect(codeOf(() => openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 4 * DOLLAR + 1 }))).toBe("CAP_STOP");
    settleLease(record, local, a.lease_id);
    // 10.00 - 0.50 spent - 1.00 unknown = 8.50 left.
    expect(codeOf(() => openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 8_500_001 }))).toBe("CAP_STOP");
    expect(openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 8_500_000 }).reserved_micros).toBe(8_500_000);
  });

  test("a stage a call took past its plan counts what it holds", async () => {
    const { record, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 1 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 1 * DOLLAR }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 1_400_000, usage });
    expect(local.stages(budgetOf(a.lease_id))[0]!.committed_micros).toBe(1_400_000);
    expect(codeOf(() => openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 8_600_001 }))).toBe("CAP_STOP");
    const warned: string[] = [];
    settleLease(record, local, a.lease_id, (code) => warned.push(code));
    expect(warned).toEqual(["LEASE_OVERSPENT"]);
  });

  // Value: protects=a provider overrun on one stage blocks an already-open sibling stage from reserving past the shared budget, both while the overrunning stage stays open and after it closes, while remaining shared-budget room still reserves cleanly; fails_when=reserve checks only the target stage's own plan and admits sibling calls past the stored shared budget; seam=LocalLedger.reserve across sibling stages of a shared budget
  test("an overrun on one stage blocks an already-open sibling past the shared budget while remaining budget room still reserves", async () => {
    const { record, local, item } = setup(10 * DOLLAR);
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 4 * DOLLAR });
    const b = openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 4 * DOLLAR }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 7 * DOLLAR, usage });

    const over = await local.reserve({ idempotency_key: "b-over", lease_id: b.lease_id, cell: cell("rb", 0), max_micros: 5 * DOLLAR });
    expect(over).toMatchObject({ ok: false, code: "CAP_STOP" });
    if (!over.ok) expect(over.message).toContain(budgetOf(a.lease_id));
    expect(refusal(await local.reserve({ idempotency_key: "b-edge", lease_id: b.lease_id, cell: cell("rb", 1), max_micros: 3 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(refusal(await local.reserve({ idempotency_key: "b-exact", lease_id: b.lease_id, cell: cell("rb", 2), max_micros: 3 * DOLLAR }))).toBe("ok");
    expect(refusal(await local.reserve({ idempotency_key: "b-past", lease_id: b.lease_id, cell: cell("rb", 3), max_micros: 1 }))).toBe("CAP_STOP");
    expect(local.held(a.lease_id) + local.held(b.lease_id)).toBe(10 * DOLLAR);

    const closed = setup(10 * DOLLAR, "shared-closed-overrun");
    const c1 = openLease(closed.record, closed.local, { item: closed.item, run_id: "rc1", stage: "smoke", amount_micros: 4 * DOLLAR });
    const c2 = openLease(closed.record, closed.local, { item: closed.item, run_id: "rc2", stage: "pilot", amount_micros: 6 * DOLLAR });
    const r1 = reservation(await closed.local.reserve({ idempotency_key: "c1", lease_id: c1.lease_id, cell: cell("rc1", 0), max_micros: 4 * DOLLAR }));
    await closed.local.settle(r1.reservation_id, { kind: "spent", spent_micros: 7 * DOLLAR, usage });
    settleLease(closed.record, closed.local, c1.lease_id, () => {});
    expect(refusal(await closed.local.reserve({ idempotency_key: "c2-over", lease_id: c2.lease_id, cell: cell("rc2", 0), max_micros: 3 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(refusal(await closed.local.reserve({ idempotency_key: "c2-ok", lease_id: c2.lease_id, cell: cell("rc2", 1), max_micros: 3 * DOLLAR }))).toBe("ok");
    closed.local.close();
  });

  // Value: protects=sibling active reservations combine with sibling settled spend against the shared budget, while within-budget siblings and separate shared budgets in the same local ledger still reserve cleanly; fails_when=active sibling reservations are ignored on reserve, within-budget siblings are falsely blocked, or another budget's overrun leaks across budgets; seam=LocalLedger.reserve with active and settled sibling reservations across budgets
  test("sibling active reservations combine with settled spend against the shared budget, and within-budget or separate-budget siblings reserve cleanly", async () => {
    const { record, local, item } = setup(10 * DOLLAR, "shared-active");
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 4 * DOLLAR });
    const b = openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 2 * DOLLAR }));
    const a2 = reservation(await local.reserve({ idempotency_key: "a2", lease_id: a.lease_id, cell: cell("ra", 1), max_micros: 2 * DOLLAR }));
    // a1 settles at $6 while a2 keeps $2 reserved ($8 held across stage A).
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 6 * DOLLAR, usage });
    expect(refusal(await local.reserve({ idempotency_key: "b1-over", lease_id: b.lease_id, cell: cell("rb", 0), max_micros: 2 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(refusal(await local.reserve({ idempotency_key: "b1-ok", lease_id: b.lease_id, cell: cell("rb", 1), max_micros: 2 * DOLLAR }))).toBe("ok");
    // Settling a2 at $1 releases $1 of shared budget headroom.
    await local.settle(a2.reservation_id, { kind: "spent", spent_micros: 1 * DOLLAR, usage });
    expect(refusal(await local.reserve({ idempotency_key: "b2-ok", lease_id: b.lease_id, cell: cell("rb", 2), max_micros: 1 * DOLLAR }))).toBe("ok");
    expect(refusal(await local.reserve({ idempotency_key: "b3-past", lease_id: b.lease_id, cell: cell("rb", 3), max_micros: 1 }))).toBe("CAP_STOP");

    // An unrelated shared budget in the same LocalLedger is unaffected by the first budget's overrun.
    recordApproval(record, { action: "init", item: "shared-other", cap_micros: 10 * DOLLAR, quotes: [quote], admission: "warn" });
    const otherA = openLease(record, local, { item: "shared-other", run_id: "ro1", stage: "smoke", amount_micros: 4 * DOLLAR });
    const otherB = openLease(record, local, { item: "shared-other", run_id: "ro2", stage: "pilot", amount_micros: 6 * DOLLAR });
    const oa1 = reservation(await local.reserve({ idempotency_key: "oa1", lease_id: otherA.lease_id, cell: cell("ro1", 0), max_micros: 2 * DOLLAR }));
    await local.settle(oa1.reservation_id, { kind: "spent", spent_micros: 1_500_000, usage });
    reservation(await local.reserve({ idempotency_key: "oa2", lease_id: otherA.lease_id, cell: cell("ro1", 1), max_micros: 1 * DOLLAR }));
    expect(refusal(await local.reserve({ idempotency_key: "ob1", lease_id: otherB.lease_id, cell: cell("ro2", 0), max_micros: 6 * DOLLAR }))).toBe("ok");
  });

  test("the budget settles into the record once, after every stage, as the sum of its stages", async () => {
    const { record, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 2 * DOLLAR });
    const b = openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 3 * DOLLAR });
    const budget = budgetOf(a.lease_id);
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 500_000 }));
    const b1 = reservation(await local.reserve({ idempotency_key: "b1", lease_id: b.lease_id, cell: cell("rb", 0), max_micros: 700_000 }));
    reservation(await local.reserve({ idempotency_key: "b2", lease_id: b.lease_id, cell: cell("rb", 1), max_micros: 200_000 }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 120_000, usage });
    await local.settle(b1.reservation_id, { kind: "spent", spent_micros: 90_000, usage });
    settleLease(record, local, a.lease_id);
    expect(codeOf(() => settleLease(record, local, budget))).toBe("E_STAGE_OPEN");
    expect(local.getLease(budget)!.state).toBe("open");
    expect(local.getLease(b.lease_id)!.state).toBe("open");
    settleLease(record, local, b.lease_id);
    const close = settleLease(record, local, budget);
    expect(close).toMatchObject({ lease_id: budget, item, seq: 1, how: "settled", spent_micros: 210_000, unknown_micros: 200_000, unknown_calls: 1, usage: { input: 2000, output: 400, reasoning: 100, cache_read: 0, cache_write: 0 } });
    expect(isRecordFile(close)).toBe(true);
    expect(settleLease(record, local, budget)).toEqual(close);
    const status = ledgerStatus(record, item)[0]!;
    expect(status).toMatchObject({ committed_micros: 410_000, left_micros: 10 * DOLLAR - 410_000, open_lease: null, leases: 1 });
    expect(codeOf(() => local.openStage(readItem(record, item).leases[0]!.lease, { stage: "late", run_id: "rc", plan_micros: 1 }))).toBe("E_LEASE_CLOSED");
    // The next stage opens a new budget from what is left.
    const next = openLease(record, local, { item, run_id: "rc", stage: "wave" });
    expect(next.reserved_micros).toBe(10 * DOLLAR - 410_000);
    expect(next.lease_id).toMatch(/^shared-a\.0002\.[0-9a-f]{6}\+wave\.1$/);
  });

  test("a stage name is open at most once, and is free again once that stage is settled", () => {
    const { record, local, item } = setup();
    const first = openLease(record, local, { item, run_id: "r1", stage: "pilot", amount_micros: 1 * DOLLAR });
    expect(codeOf(() => openLease(record, local, { item, run_id: "r1", stage: "pilot", amount_micros: 1 * DOLLAR }))).toBe("E_STAGE_OPEN");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r2", stage: "pilot", amount_micros: 1 * DOLLAR }))).toBe("E_STAGE_OPEN");
    settleLease(record, local, first.lease_id);
    expect(openLease(record, local, { item, run_id: "r1", stage: "pilot", amount_micros: 1 * DOLLAR }).lease_id).toBe(budgetOf(first.lease_id) + "+pilot.2");
  });

  test("a stage that closed on a cap stop ends the budget for new stages, and the budget's close carries the stop", () => {
    const { record, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 1 * DOLLAR });
    const b = openLease(record, local, { item, run_id: "rb", stage: "pilot", amount_micros: 1 * DOLLAR });
    expect(settleLease(record, local, a.lease_id, undefined, "stage smoke").cap_stop).toBe("stage smoke");
    expect(local.getLease(b.lease_id)!.state).toBe("open");
    expect(codeOf(() => openLease(record, local, { item, run_id: "rc", stage: "wave", amount_micros: 1 }))).toBe("CAP_STOP");
    settleLease(record, local, b.lease_id);
    expect(settleLease(record, local, budgetOf(a.lease_id)).cap_stop).toBe("stage smoke");
    expect(codeOf(() => openLease(record, local, { item, run_id: "rc", stage: "wave", amount_micros: 1 }))).toBe("CAP_STOP");
  });

  test("an item is either one run's or a shared budget's, never both", () => {
    const one = setup();
    openLease(one.record, one.local, { item: one.item, run_id: "run-a", amount_micros: 1 * DOLLAR });
    expect(codeOf(() => openLease(one.record, one.local, { item: one.item, run_id: "run-b", stage: "smoke", amount_micros: 1 }))).toBe("E_ITEM_BOUND");
    const two = setup();
    openLease(two.record, two.local, { item: two.item, run_id: "run-a", stage: "smoke", amount_micros: 1 * DOLLAR });
    expect(codeOf(() => openLease(two.record, two.local, { item: two.item, run_id: "run-b", amount_micros: 1 }))).toBe("E_ITEM_BOUND");
    expect(codeOf(() => openLease(two.record, two.local, { item: two.item, run_id: sharedRun(two.item), amount_micros: 1 }))).toBe("E_LEASE_UNSETTLED");
  });

  test("a stage needs a local ledger, a plain name, and no holder, beside or other machine", () => {
    const { dir, record, local, item } = setup();
    expect(codeOf(() => openLease(record, null, { item, run_id: "r", stage: "smoke" }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "Smoke" }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "a+b" }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "smoke", holder: { dir, nonce: "n" } }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "smoke", beside: "x" }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "smoke", machine_id: "m-other" }))).toBe("E_USAGE");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "smoke", amount_micros: 0 }))).toBe("CAP_STOP");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r", stage: "smoke", amount_micros: 1.5 }))).toBe("CAP_STOP");
    expect(readItem(record, item).leases.length).toBe(0);
  });

  test("on an item that requires admission, the budget's admission record is checked at every stage", () => {
    const dir = scratch();
    const record = join(dir, "record");
    const item = "shared-req";
    recordApproval(record, { action: "init", item, cap_micros: 10 * DOLLAR, quotes: [quote], admission: "required" });
    const local = LocalLedger.open(join(dir, "machine.sqlite"));
    expect(codeOf(() => openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 1 * DOLLAR }))).toBe("E_RIG_UNPROVEN");
    expect(readItem(record, item).leases.length).toBe(0);
    admitThisCheckout(record, { item, proof: "trial", run_id: sharedRun(item) });
    openLease(record, local, { item, run_id: "r1", stage: "smoke", amount_micros: 1 * DOLLAR });
    const seen: string[] = [];
    const stale = (_: string, lease: { lease_id: string; shared?: true }) => (seen.push(lease.lease_id + ":" + lease.shared), "the admission record went stale");
    expect(codeOf(() => openLease(record, local, { item, run_id: "r2", stage: "pilot", amount_micros: 1 * DOLLAR, requireAdmission: stale }))).toBe("E_RIG_UNPROVEN");
    expect(seen).toEqual([readItem(record, item).leases[0]!.lease.lease_id + ":true"]);
    expect(local.stages(readItem(record, item).leases[0]!.lease.lease_id).length).toBe(1);
  });

  test("a ledger file from before stages gains the stages table when it is opened", () => {
    const { record, path, local, item } = setup();
    local.close();
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(path);
    db.exec("DROP TABLE stages");
    db.close();
    const again = LocalLedger.open(path);
    expect(openLease(record, again, { item, run_id: "r1", stage: "smoke", amount_micros: 1 }).reserved_micros).toBe(1);
  });
});

describe("restart and crash", () => {
  test("a restarted caller finds the budget and its stages in the ledger file", async () => {
    const { record, path, local, item } = setup();
    const a = openLease(record, local, { item, run_id: "ra", stage: "smoke", amount_micros: 4 * DOLLAR });
    const a1 = reservation(await local.reserve({ idempotency_key: "a1", lease_id: a.lease_id, cell: cell("ra", 0), max_micros: 1 * DOLLAR }));
    await local.settle(a1.reservation_id, { kind: "spent", spent_micros: 300_000, usage });
    local.close();

    const again = LocalLedger.open(path);
    expect(again.stages(budgetOf(a.lease_id)).map((s) => [s.stage, s.state, s.committed_micros])).toEqual([["smoke", "open", 4 * DOLLAR]]);
    expect(codeOf(() => openLease(record, again, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR + 1 }))).toBe("CAP_STOP");
    const b = openLease(record, again, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR });
    expect(b.lease_id).toBe(budgetOf(a.lease_id) + "+pilot.2");
    // The restarted smoke stage's own calls still spend from it.
    expect(refusal(await again.reserve({ idempotency_key: "a2", lease_id: a.lease_id, cell: cell("ra", 1), max_micros: 3 * DOLLAR }))).toBe("ok");
    expect(refusal(await again.reserve({ idempotency_key: "a3", lease_id: a.lease_id, cell: cell("ra", 2), max_micros: 700_001 }))).toBe("CAP_STOP");
  });

  test("a process killed with a call in flight keeps its stage's whole plan until the stage is settled, and the call's charge after", async () => {
    const { record, path, local, item } = setup();
    local.close();
    const script = join(scratch(), "crash.ts");
    writeFileSync(script, [
      'import { openLease } from "' + LEDGER + '/ledger.ts";',
      'import { LocalLedger } from "' + LEDGER + '/local.ts";',
      "const [record, path, item] = process.argv.slice(2);",
      "const local = LocalLedger.open(path!);",
      'const stage = openLease(record!, local, { item: item!, run_id: "run-crash", stage: "smoke", amount_micros: 4_000_000 });',
      'const done = await local.reserve({ idempotency_key: "c1", lease_id: stage.lease_id, cell: { run_id: "run-crash", arm: "after", task: "t1", model: "m", trial: 0, attempt: 1, meter_id: "m-1" }, max_micros: 500_000 });',
      'if (done.ok) await local.settle(done.reservation.reservation_id, { kind: "spent", spent_micros: 200_000, usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 } });',
      'await local.reserve({ idempotency_key: "c2", lease_id: stage.lease_id, cell: { run_id: "run-crash", arm: "after", task: "t1", model: "m", trial: 1, attempt: 1, meter_id: "m-1" }, max_micros: 1_500_000 });',
      "console.log(stage.lease_id);",
      'process.kill(process.pid, "SIGKILL");',
    ].join("\n"));
    const proc = Bun.spawn([process.execPath, script, record, path, item], { stdout: "pipe", stderr: "inherit" });
    const crashed = (await new Response(proc.stdout).text()).trim();
    expect(await proc.exited).not.toBe(0);
    expect(crashed).toMatch(/\+smoke\.1$/);

    const again = LocalLedger.open(path);
    expect(again.stages(budgetOf(crashed))[0]).toMatchObject({ state: "open", committed_micros: 4 * DOLLAR });
    expect(codeOf(() => openLease(record, again, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(codeOf(() => openLease(record, again, { item, run_id: "run-crash", stage: "smoke", amount_micros: 1 }))).toBe("E_STAGE_OPEN");
    const pilot = openLease(record, again, { item, run_id: "rb", stage: "pilot", amount_micros: 6 * DOLLAR });

    const close = settleLease(record, again, crashed);
    expect(close).toMatchObject({ spent_micros: 200_000, unknown_micros: 1_500_000, unknown_calls: 1 });
    expect(again.getLease(pilot.lease_id)!.state).toBe("open");
    // 10.00 - 6.00 planned by pilot - 0.20 spent - 1.50 unknown = 2.30 left.
    expect(codeOf(() => openLease(record, again, { item, run_id: "run-crash", stage: "smoke", amount_micros: 2_300_001 }))).toBe("CAP_STOP");
    expect(openLease(record, again, { item, run_id: "run-crash", stage: "smoke", amount_micros: 2_300_000 }).lease_id).toBe(budgetOf(crashed) + "+smoke.3");
  });
});

describe("processes racing", () => {
  const RACER = [
    'import { openLease } from "' + LEDGER + '/ledger.ts";',
    'import { LocalLedger } from "' + LEDGER + '/local.ts";',
    'import { LedgerError } from "' + LEDGER + '/record.ts";',
    "const [start, record, path, item, stage, amount] = process.argv.slice(2);",
    "const local = LocalLedger.open(path!);",
    "while (Date.now() < Number(start)) {}",
    "try {",
    '  console.log("ok " + openLease(record!, local, { item: item!, run_id: "run-" + stage, stage: stage!, amount_micros: Number(amount) }).lease_id);',
    "} catch (error) {",
    "  if (!(error instanceof LedgerError)) throw error;",
    "  console.log(error.code);",
    "}",
  ].join("\n");

  async function race(argvs: string[][]): Promise<string[]> {
    const script = join(scratch(), "racer.ts");
    writeFileSync(script, RACER);
    const start = String(Date.now() + 500);
    const procs = argvs.map((argv) => Bun.spawn([process.execPath, script, start, ...argv], { stdout: "pipe", stderr: "inherit" }));
    return Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
  }

  test("first stages that race for an item's budget all attach to one lease", async () => {
    const { record, path, local, item } = setup();
    local.close();
    const out = await race(["a", "b", "c", "d"].map((s) => [record, path, item, s, String(2 * DOLLAR)]));
    expect(out.every((line) => line.startsWith("ok "))).toBe(true);
    expect(new Set(out.map((line) => budgetOf(line.slice(3)))).size).toBe(1);
    expect(readItem(record, item).leases.length).toBe(1);
    const again = LocalLedger.open(path);
    expect(again.stages(readItem(record, item).leases[0]!.lease.lease_id).reduce((sum, s) => sum + s.committed_micros, 0)).toBe(8 * DOLLAR);
  }, 30_000);

  test("six processes asking for 3.00 each of a 10.00 budget: three are admitted, never four", async () => {
    const { record, path, local, item } = setup();
    local.close();
    const out = await race(["a", "b", "c", "d", "e", "f"].map((s) => [record, path, item, s, String(3 * DOLLAR)]));
    expect(out.filter((line) => line.startsWith("ok ")).length).toBe(3);
    expect(out.filter((line) => line === "CAP_STOP").length).toBe(3);
  }, 30_000);

  test("two real CLI processes race for the last allowance: one stage is admitted and the other is refused with CAP_STOP", async () => {
    for (let round = 0; round < 3; round++) {
      const { dir, record, path, local, item } = setup();
      const first = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 4 * DOLLAR });
      local.close();
      const env = { PATH: process.env.PATH ?? "", HOME: dir, GSTACK_EVALS_LEDGER: path, GSTACK_EVALS_LEDGER_RECORD: record };
      const lease = (stage: string) => Bun.spawn([process.execPath, "--no-env-file", BIN, "ledger", "lease", "--item", item, "--run", "run-" + stage, "--stage", stage, "--amount", "4"], { env, stdout: "pipe", stderr: "pipe" });
      const procs = [lease("pilot"), lease("wave")];
      const results = await Promise.all(procs.map(async (p) => ({ out: (await new Response(p.stdout).text()).trim(), err: (await new Response(p.stderr).text()).trim(), code: await p.exited })));
      const won = results.filter((r) => r.code === 0);
      const lost = results.filter((r) => r.code !== 0);
      expect(won.length).toBe(1);
      expect(lost.length).toBe(1);
      expect(won[0]!.out).toMatch(/^LEASE: shared-a\.0001\.[0-9a-f]{6}\+(pilot|wave)\.2 item=shared-a run=run-(pilot|wave) amount=\$4\.00 /);
      expect(won[0]!.out).toContain(" budget=" + budgetOf(first.lease_id));
      expect(lost[0]!.code).toBe(2);
      expect(lost[0]!.err.split("\n").every((line) => line.startsWith("CAP_STOP "))).toBe(true);
      expect(lost[0]!.err).toContain("has $2.00 left of $10.00");
      const again = LocalLedger.open(path);
      expect(again.stages(budgetOf(first.lease_id)).reduce((sum, s) => sum + s.committed_micros, 0)).toBe(8 * DOLLAR);
      again.close();
    }
  }, 60_000);

  test("the real CLI settles a stage alone, lists stages in status, and settles the budget last", async () => {
    const { dir, record, path, local, item } = setup();
    local.close();
    const env = { PATH: process.env.PATH ?? "", HOME: dir, GSTACK_EVALS_LEDGER: path, GSTACK_EVALS_LEDGER_RECORD: record };
    const cli = async (...argv: string[]) => {
      const p = Bun.spawn([process.execPath, "--no-env-file", BIN, "ledger", ...argv], { env, stdout: "pipe", stderr: "pipe" });
      return { out: (await new Response(p.stdout).text()).trim(), err: (await new Response(p.stderr).text()).trim(), code: await p.exited };
    };
    const smoke = await cli("lease", "--item", item, "--run", "run-smoke", "--stage", "smoke", "--amount", "2.5");
    expect(smoke.code).toBe(0);
    const smokeId = /^LEASE: (\S+) /.exec(smoke.out)![1]!;
    const pilot = JSON.parse((await cli("lease", "--item", item, "--run", "run-pilot", "--stage", "pilot", "--json")).out) as { lease_id: string; reserved_micros: number };
    expect(pilot.reserved_micros).toBe(7_500_000);
    const status = await cli("status", "--item", item);
    expect(status.out).toContain("  STAGE: " + smokeId + " stage=smoke run=run-smoke plan=$2.50 counts=$2.50 state=open");
    expect(status.out).toContain("  STAGE: " + pilot.lease_id + " stage=pilot run=run-pilot plan=$7.50 counts=$7.50 state=open");
    const early = await cli("settle", "--lease", budgetOf(smokeId));
    expect(early.code).toBe(2);
    expect(early.err.split("\n").every((line) => line.startsWith("E_STAGE_OPEN "))).toBe(true);
    const closed = await cli("settle", "--lease", smokeId);
    expect(closed).toMatchObject({ code: 0, out: "SETTLED: " + smokeId + " spent=$0.00 unknown=$0.00 (0 calls) budget=" + budgetOf(smokeId) });
    expect((await cli("status", "--item", item)).out).toContain("stage=smoke run=run-smoke plan=$2.50 counts=$0.00 state=closed");
    expect((await cli("settle", "--lease", pilot.lease_id)).code).toBe(0);
    const last = await cli("settle", "--lease", budgetOf(smokeId));
    expect(last).toMatchObject({ code: 0, out: "SETTLED: " + budgetOf(smokeId) + " spent=$0.00 unknown=$0.00 (0 calls) record=" + record });
    expect(readItem(record, item).open).toBeNull();
    const refused = await cli("lease", "--item", item, "--run", "r", "--stage", "smoke", "--export", join(dir, "x.json"));
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("E_USAGE ");
  }, 60_000);
});
