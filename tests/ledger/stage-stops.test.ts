import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportLease, importSettlement, journaledStop, ledgerStatus, openLease, recordApproval, recordedStop, settleLease, sharedHere, stageRoom } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger, STAGE_STOP_SCOPE } from "../../src/runner/ledger/local.ts";
import { LedgerError } from "../../src/runner/ledger/record.ts";
import type { CellAttempt, LedgerReply } from "../../src/types.ts";

// A shared budget's edges: the one local ledger that holds it, the refusals that keep it on its machine, and what a
// cap stop on one stage does to the stages after it.

const ROOT = join(import.meta.dir, "../..");
const BIN = join(ROOT, "bin/gstack-evals");
const DOLLAR = 1_000_000;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const quote = { words: "(paraphrase) approved the cap", by: "the owner", source: "a test gate" };
const cell = (run: string, trial: number): CellAttempt => ({ run_id: run, arm: "after", task: "t1", model: "claude-opus-5-5", trial, attempt: 1, meter_id: "m-" + run });

function setup(cap = 10 * DOLLAR, item = "shared-b") {
  const dir = mkdtempSync(join(tmpdir(), "ledger-stage-stops-"));
  dirs.push(dir);
  const record = join(dir, "record");
  recordApproval(record, { action: "init", item, cap_micros: cap, quotes: [quote], admission: "warn" });
  const path = join(dir, "machine.sqlite");
  return { dir, record, path, item, local: LocalLedger.open(path) };
}

function refused(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof LedgerError) return { code: error.code, message: error.message };
    throw error;
  }
  return { code: "ok", message: "" };
}
const refusal = (r: LedgerReply) => (r.ok ? "ok" : r.code);
const budgetOf = (stage_id: string) => stage_id.slice(0, stage_id.lastIndexOf("+"));

describe("the one local ledger that holds a shared budget", () => {
  // Value: protects=every stage of a budget is counted in one ledger, so two stages cannot each plan the whole budget; fails_when=a second ledger file that never held the budget admits a stage against its own empty count; why_new=a stage opened with another --ledger used to create the budget there a second time; seam=openLease with a stage against a second LocalLedger file; no_claim=two machines, which the machine id already refuses
  test("a stage asked of a second ledger file is refused, and that file gains no copy of the budget", () => {
    const { dir, record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 6 * DOLLAR });
    const other = LocalLedger.open(join(dir, "other.sqlite"));
    const second = refused(() => openLease(record, other, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 6 * DOLLAR }));
    expect(second.code).toBe("E_LEASE_UNSETTLED");
    expect(second.message).toContain("is not in the local ledger " + other.path);
    expect(other.getLease(budgetOf(smoke.lease_id))).toBeNull();
    expect(other.stages(budgetOf(smoke.lease_id))).toEqual([]);
    expect(refused(() => openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 6 * DOLLAR })).code).toBe("CAP_STOP");
    expect(openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 4 * DOLLAR }).reserved_micros).toBe(4 * DOLLAR);
    other.close();
  });

  // Value: protects=a preflight tells a stage what it may plan without leasing anything; fails_when=the room ignores the other stages, reads a ledger that does not hold the budget, or allows a stage after a cap stop; why_new=preflight used to check a stage against the item's whole remainder, which the budget already leases; seam=stageRoom; no_claim=that the room is still there when the stage leases, which the lease's own transaction decides
  test("stageRoom is what a new stage could plan: the item's remainder before a budget, then the budget less its stages", async () => {
    const { dir, record, local, item } = setup();
    expect(stageRoom(record, null, item)).toEqual({ budget: null, room_micros: 10 * DOLLAR });
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 3 * DOLLAR });
    const budget = budgetOf(smoke.lease_id);
    expect(ledgerStatus(record, item)[0]!.left_micros).toBe(0);
    expect(stageRoom(record, local, item)).toEqual({ budget, room_micros: 7 * DOLLAR });
    const call = await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell: cell("run-smoke", 0), max_micros: 500_000 });
    if (!call.ok) throw new Error(call.code);
    await local.settle(call.reservation.reservation_id, { kind: "spent", spent_micros: 400_000, usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 } });
    settleLease(record, local, smoke.lease_id);
    expect(stageRoom(record, local, item)).toEqual({ budget, room_micros: 9_600_000 });
    expect(refused(() => stageRoom(record, null, item)).code).toBe("E_LEASE_UNSETTLED");
    const other = LocalLedger.open(join(dir, "other.sqlite"));
    expect(refused(() => stageRoom(record, other, item)).code).toBe("E_LEASE_UNSETTLED");
    other.close();
  });
});

describe("a shared budget stays on its machine", () => {
  // Value: protects=a shared budget is never closed by a worker that cannot see its stages; fails_when=the budget's lease exports, is held from an export, or closes from a settle artifact; why_new=an exported budget could be settled at $0 while its stages were open; seam=exportLease, importSettlement and the ledger CLI's lease --export, lease --from and settle --artifact; no_claim=an ordinary lease, whose export path is unchanged
  test("the budget's lease is not exported, held from an export or closed from a settle artifact", async () => {
    const { dir, record, path, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 2 * DOLLAR });
    const budget = budgetOf(smoke.lease_id);
    const lease = JSON.parse(readFileSync(join(record, "items", item, readdirLease(record, item)), "utf8"));
    expect(lease.shared).toBe(true);
    const exported = refused(() => exportLease(record, budget));
    expect(exported.code).toBe("E_USAGE");
    expect(exported.message).toContain("cannot be exported");
    expect(sharedHere(lease, "exported").message).toBe(exported.message);
    const forged = { schema: 1, kind: "close", item, seq: lease.seq, lease_id: budget, run_id: lease.run_id, how: "settled", spent_micros: 0, unknown_micros: 0, calls: 0, at: new Date().toISOString() };
    expect(refused(() => importSettlement(record, forged)).code).toBe("E_USAGE");
    expect(ledgerStatus(record, item)[0]!.open_lease!.lease_id).toBe(budget);
    local.close();

    const env = { PATH: process.env.PATH ?? "", HOME: dir, GSTACK_EVALS_LEDGER: path, GSTACK_EVALS_LEDGER_RECORD: record };
    const cli = async (...argv: string[]) => {
      const p = Bun.spawn([process.execPath, "--no-env-file", BIN, "ledger", ...argv], { env, stdout: "pipe", stderr: "pipe" });
      return { out: (await new Response(p.stdout).text()).trim(), err: (await new Response(p.stderr).text()).trim(), code: await p.exited };
    };
    const out = join(dir, "export.json");
    const again = await cli("lease", "--lease", budget, "--export", out);
    expect([again.code, existsSync(out)]).toEqual([2, false]);
    expect(again.err).toStartWith("E_USAGE ");
    const file = join(dir, "budget.json");
    writeFileSync(file, JSON.stringify(lease));
    const held = await cli("lease", "--from", file);
    expect(held.code).toBe(2);
    expect(held.err).toContain("cannot be held from an export");
    for (const id of [smoke.lease_id, budget]) {
      const artifact = join(dir, "settle-" + (id === budget ? "budget" : "stage") + ".json");
      const settled = await cli("settle", "--lease", id, "--artifact", artifact);
      expect([settled.code, existsSync(artifact)]).toEqual([2, false]);
      expect(settled.err).toContain("take no --artifact");
    }
    const after = LocalLedger.open(path);
    expect(after.stages(budget).map((s) => s.state)).toEqual(["open"]);
    after.close();
  });
});

describe("a cap stop on a stage", () => {
  // Value: protects=a cap stop is not retried under another stage's name: the stage's settle carries the stop its run gives it, the record gets it, and no later stage is admitted, before and after the budget closes; fails_when=a stop given with a stage's settle is lost, or a new stage is admitted after it; why_new=only a stage already closed on a cap stop used to block, and the stop never reached the record; seam=settleLease on a stage with a cap stop, then openLease; no_claim=which runs give the stop, which tests/adapters covers
  test("a stage settled with a cap stop writes the stop to the record, and no later stage is admitted", async () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 1 * DOLLAR });
    const pilot = openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 2 * DOLLAR });
    const budget = budgetOf(smoke.lease_id);
    expect(recordedStop(record, budget)).toBeUndefined();
    expect(settleLease(record, local, smoke.lease_id, undefined, STAGE_STOP_SCOPE).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(recordedStop(record, budget)).toBe(STAGE_STOP_SCOPE);
    expect(local.getLease(pilot.lease_id)!.state).toBe("open");
    expect(refusal(await local.reserve({ idempotency_key: "k2", lease_id: pilot.lease_id, cell: cell("run-pilot", 0), max_micros: 1 * DOLLAR }))).toBe("ok");
    const wave = refused(() => openLease(record, local, { item, run_id: "run-wave", stage: "wave", amount_micros: 1 }));
    expect(wave.code).toBe("CAP_STOP");
    expect(refused(() => stageRoom(record, local, item)).code).toBe("CAP_STOP");
    settleLease(record, local, pilot.lease_id);
    expect(settleLease(record, local, budget).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(refused(() => openLease(record, local, { item, run_id: "run-wave", stage: "wave", amount_micros: 1 })).code).toBe("CAP_STOP");
    expect(refused(() => openLease(record, local, { item, run_id: "run-plain", amount_micros: 1 })).code).toBe("E_ITEM_BOUND");
  });

  // Value: protects=recovery gives a stop only to a stage the live proxy journaled a cap stop for; fails_when=a plain lease, another lease's journaled stop or a journal with none settles a stage as stopped; why_new=recovery now reads the stop from the journal; seam=journaledStop over a real local ledger; no_claim=how the journal's refusal lines are read, which the resume tests cover
  test("only a stage named among the journal's cap stops is recovered as stopped", () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: DOLLAR });
    const plain = setup(10 * DOLLAR, "plain-b");
    const lease = openLease(plain.record, plain.local, { item: "plain-b", run_id: "run-plain", amount_micros: DOLLAR });
    expect(journaledStop(local, smoke.lease_id, { cap_stops: [smoke.lease_id] })).toBe(STAGE_STOP_SCOPE);
    expect(journaledStop(local, smoke.lease_id, { cap_stops: [budgetOf(smoke.lease_id), "other.0001.abc123+smoke.1"] })).toBeUndefined();
    expect(journaledStop(local, smoke.lease_id, {})).toBeUndefined();
    expect(journaledStop(plain.local, lease.lease_id, { cap_stops: [lease.lease_id] })).toBeUndefined();
    local.close();
    plain.local.close();
  });

  // Value: protects=a refused reserve alone never stops a budget: recovery probes a journaled reserve by asking the ledger for it again, and that probe is refused with CAP_STOP on a stage that finished cleanly near its plan; fails_when=the refusal records a stage stop, so settling a healthy stage cap-stops the whole line item; why_new=the ledger briefly kept a stop whenever it refused a stage's call; seam=LocalLedger.reserve refusing a call past the stage's plan, then settleLease and a new stage; no_claim=the proxy's journal reconcile itself, which tests/proxy covers
  test("a reserve refused for the stage's plan, as a recovery probe is, records no stop: the stage settles clean and the next stage is admitted", async () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 1 * DOLLAR });
    const spent = await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell: cell("run-smoke", 0), max_micros: 900_000 });
    if (!spent.ok) throw new Error(spent.code);
    await local.settle(spent.reservation.reservation_id, { kind: "spent", spent_micros: 900_000, usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 } });
    expect(refusal(await local.reserve({ idempotency_key: "probe", lease_id: smoke.lease_id, cell: cell("run-smoke", 1), max_micros: 200_000 }))).toBe("CAP_STOP");
    expect(local.stagedStop(smoke.lease_id)).toBeUndefined();
    const close = settleLease(record, local, smoke.lease_id);
    expect([close.cap_stop, close.spent_micros]).toEqual([undefined, 900_000]);
    expect(recordedStop(record, budgetOf(smoke.lease_id))).toBeUndefined();
    expect(openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 9 * DOLLAR }).reserved_micros).toBe(9 * DOLLAR);
  });

  // Value: protects=a stop kept on a stage ahead of its settle blocks new stages at once and is carried by the close; fails_when=a stop kept with stageStop is lost when the stage settles with no stop argument, or a stage is admitted while the stopped one is still open; why_new=only a closed stage's stop used to block; seam=LocalLedger.stageStop then openLease and settleLease; no_claim=which callers keep a stop ahead of the settle
  test("a stop kept on a stage before it settles is carried by its close and the record", () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 1 * DOLLAR });
    local.stageStop(smoke.lease_id, STAGE_STOP_SCOPE);
    expect(refused(() => openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 1 })).code).toBe("CAP_STOP");
    expect(settleLease(record, local, smoke.lease_id).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(recordedStop(record, budgetOf(smoke.lease_id))).toBe(STAGE_STOP_SCOPE);
  });
});

function readdirLease(record: string, item: string): string {
  const names = [...new Bun.Glob("lease-*.json").scanSync(join(record, "items", item))];
  if (names.length !== 1) throw new Error("expected one lease file, found " + names.join(", "));
  return names[0]!;
}
