// Keyless tests for a lease opened beside another on one line item (src/runner/ledger/ledger.ts): the batch-to-live
// fallback's ledger rule. The item's cap bounds both leases while both are open, and beside never stacks.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerStatus, openLease, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LedgerError, readItem } from "../../src/runner/ledger/record.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const quote = { words: "(paraphrase) approve $10", by: "Captain", source: "test" };

function record(): string {
  const dir = mkdtempSync(join(tmpdir(), "beside-"));
  dirs.push(dir);
  const r = join(dir, "record");
  recordApproval(r, { action: "init", item: "item-a", cap_micros: 10_000_000, quotes: [quote] , admission: "warn" });
  return r;
}
const lease = (r: string, amount: number, beside?: string) => openLease(r, null, { item: "item-a", run_id: "run-1", amount_micros: amount, requireAdmission: () => null, ...(beside ? { beside } : {}) });
const code = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return (e as LedgerError).code;
  }
};

describe("a lease beside another", () => {
  test("opens beside the item's one open lease, is recorded with it, and both count in full against the cap", () => {
    const r = record();
    const held = lease(r, 6_000_000);
    expect(code(() => lease(r, 4_000_001, held.lease_id))).toBe("CAP_STOP");
    const live = lease(r, 4_000_000, held.lease_id);
    expect(readItem(r, "item-a").leases[1]!.lease).toMatchObject({ lease_id: live.lease_id, beside: held.lease_id });
    expect(ledgerStatus(r, "item-a")[0]).toMatchObject({ committed_micros: 10_000_000, left_micros: 0 });
  });

  test("is refused beside a lease that is not open, not the one open lease, or itself beside another", () => {
    const r = record();
    expect(code(() => lease(r, 1, "item-a.0001.abcdef"))).toBe("E_LEASE_UNSETTLED");
    const held = lease(r, 1_000_000);
    const live = lease(r, 1_000_000, held.lease_id);
    expect(code(() => lease(r, 1, live.lease_id))).toBe("E_LEASE_UNSETTLED");
    expect(code(() => lease(r, 1, held.lease_id))).toBe("E_LEASE_UNSETTLED");
    expect(code(() => lease(r, 1))).toBe("E_LEASE_UNSETTLED");
  });

  test("keeps the item bound to its run", () => {
    const r = record();
    const held = lease(r, 1_000_000);
    expect(code(() => openLease(r, null, { item: "item-a", run_id: "run-2", amount_micros: 1, beside: held.lease_id, requireAdmission: () => null }))).toBe("E_ITEM_BOUND");
  });
});
