import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportLease, importSettlement, ledgerStatus, openLease, recordApproval, recordedStop, settleLease, sharedHere, stageRoom } from "../../src/runner/ledger/ledger.ts";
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
  // Value: protects=a cap stop is not retried under another stage's name; fails_when=a new stage is admitted while the stopped stage is still open, or after it and the budget closed; why_new=only a stage already closed on a cap stop used to block, and the stop never reached the record; seam=LocalLedger.reserve refusing a stage's call, then openLease and settleLease; no_claim=the stage's own later calls, which the stage's plan still decides
  test("a call refused for the stage's plan stops new stages at once, and the stage's settle writes the stop to the record", async () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 1 * DOLLAR });
    const pilot = openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 2 * DOLLAR });
    const budget = budgetOf(smoke.lease_id);
    expect(local.stagedStop(smoke.lease_id)).toBeUndefined();
    expect(refusal(await local.reserve({ idempotency_key: "k1", lease_id: smoke.lease_id, cell: cell("run-smoke", 0), max_micros: 1 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(local.stagedStop(smoke.lease_id)).toBe(STAGE_STOP_SCOPE);
    expect(local.stagedStop(pilot.lease_id)).toBeUndefined();
    const wave = refused(() => openLease(record, local, { item, run_id: "run-wave", stage: "wave", amount_micros: 1 }));
    expect(wave.code).toBe("CAP_STOP");
    expect(wave.message).toContain("stage " + smoke.lease_id + " of shared budget " + budget + " hit a cap stop");
    expect(refused(() => stageRoom(record, local, item)).code).toBe("CAP_STOP");
    expect(refusal(await local.reserve({ idempotency_key: "k2", lease_id: pilot.lease_id, cell: cell("run-pilot", 0), max_micros: 1 * DOLLAR }))).toBe("ok");

    expect(recordedStop(record, budget)).toBeUndefined();
    expect(settleLease(record, local, smoke.lease_id).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(recordedStop(record, budget)).toBe(STAGE_STOP_SCOPE);
    expect(local.getLease(pilot.lease_id)!.state).toBe("open");
    expect(refused(() => stageRoom(record, local, item)).code).toBe("CAP_STOP");
    settleLease(record, local, pilot.lease_id);
    expect(settleLease(record, local, budget).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(refused(() => openLease(record, local, { item, run_id: "run-wave", stage: "wave", amount_micros: 1 })).code).toBe("CAP_STOP");
    expect(refused(() => openLease(record, local, { item, run_id: "run-plain", amount_micros: 1 })).code).toBe("E_ITEM_BOUND");
  });

  // Value: protects=a run that stopped because its next round did not fit leaves the same stop as a refused call; fails_when=a stop kept with stageStop is lost when the stage settles with no stop argument; why_new=a real-host run stops on a round's worst case before any call is refused; seam=LocalLedger.stageStop then settleLease; no_claim=which runs call stageStop, which tests/cli covers
  test("a stop kept on a stage before it settles is carried by its close and the record", () => {
    const { record, local, item } = setup();
    const smoke = openLease(record, local, { item, run_id: "run-smoke", stage: "smoke", amount_micros: 1 * DOLLAR });
    local.stageStop(smoke.lease_id, STAGE_STOP_SCOPE);
    expect(refused(() => openLease(record, local, { item, run_id: "run-pilot", stage: "pilot", amount_micros: 1 })).code).toBe("CAP_STOP");
    expect(settleLease(record, local, smoke.lease_id).cap_stop).toBe(STAGE_STOP_SCOPE);
    expect(recordedStop(record, budgetOf(smoke.lease_id))).toBe(STAGE_STOP_SCOPE);
  });

  // Value: protects=an ordinary lease's refused call leaves no stage stop behind; fails_when=the stage bookkeeping touches a lease that is no stage; why_new=reserve now keeps a stop when it refuses a stage's call; seam=LocalLedger.reserve on a plain lease; no_claim=the plain lease's own cap stop handling, unchanged
  test("a plain lease's refused call keeps no stage stop", async () => {
    const { record, local } = setup(10 * DOLLAR, "plain-b");
    const lease = openLease(record, local, { item: "plain-b", run_id: "run-plain", amount_micros: 1 * DOLLAR });
    expect(refusal(await local.reserve({ idempotency_key: "k1", lease_id: lease.lease_id, cell: cell("run-plain", 0), max_micros: 1 * DOLLAR + 1 }))).toBe("CAP_STOP");
    expect(local.stagedStop(lease.lease_id)).toBeUndefined();
    expect(local.stageBudget(lease.lease_id)).toBeNull();
  });
});

function readdirLease(record: string, item: string): string {
  const names = [...new Bun.Glob("lease-*.json").scanSync(join(record, "items", item))];
  if (names.length !== 1) throw new Error("expected one lease file, found " + names.join(", "));
  return names[0]!;
}
