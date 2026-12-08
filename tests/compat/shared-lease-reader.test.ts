import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLease, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { isRecordFile, LedgerError, readItem } from "../../src/runner/ledger/record.ts";
import { baseIsRecordFile } from "../fixtures/compat/base-record-reader.ts";

// A shared budget is a lease file that holds no call itself. A ledger reader from before stages has no such idea: it
// would read the budget as an ordinary open lease of its first run. So the budget is written at schema 2, which that
// reader refuses, and every other lease stays at schema 1, which it still reads.

const DOLLAR = 1_000_000;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const quote = { words: "(paraphrase) approved the cap", by: "the owner", source: "a test gate" };

function setup(item: string) {
  const dir = mkdtempSync(join(tmpdir(), "compat-shared-lease-"));
  dirs.push(dir);
  const record = join(dir, "record");
  recordApproval(record, { action: "init", item, cap_micros: 10 * DOLLAR, quotes: [quote], admission: "warn" });
  return { record, local: LocalLedger.open(join(dir, "machine.sqlite")), path: join(record, "items", item, "lease-0001.json") };
}
const leaseOf = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("a shared budget and a ledger reader from before stages", () => {
  // Value: protects=a runner on the older ledger code never spends against, settles or reads a shared budget as a lease that holds calls; fails_when=a shared budget's lease file is written at schema 1, or the current reader takes a shared lease at schema 1; why_new=the older reader ignores the shared field, so only the schema number can make it refuse the item.
  test("the older reader refuses a shared budget's lease file and the current reader takes it", () => {
    const { record, local, path } = setup("shared-b");
    const stage = openLease(record, local, { item: "shared-b", run_id: "run-smoke", stage: "smoke", amount_micros: 2 * DOLLAR });
    local.close();
    const file = leaseOf(path);
    expect(file).toMatchObject({ schema: 2, kind: "lease", shared: true });
    expect(stage.lease_id.startsWith(file.lease_id + "+smoke.")).toBe(true);
    expect(baseIsRecordFile(file)).toBe(false);
    expect(isRecordFile(file)).toBe(true);
    expect(readItem(record, "shared-b").open?.shared).toBe(true);
    expect(readdirSync(join(record, "items", "shared-b")).filter((n) => n.startsWith("lease-"))).toEqual(["lease-0001.json"]);
  });

  // Value: protects=a plain lease stays readable by a runner on the older ledger code; fails_when=every lease moves to schema 2; why_new=the schema bump must reach only the files the older reader would misread.
  test("a plain lease stays at schema 1 and both readers take it", () => {
    const { record, local, path } = setup("plain-b");
    openLease(record, local, { item: "plain-b", run_id: "run-plain", amount_micros: 2 * DOLLAR });
    local.close();
    const file = leaseOf(path);
    expect(file.schema).toBe(1);
    expect(file.shared).toBeUndefined();
    expect(baseIsRecordFile(file)).toBe(true);
    expect(isRecordFile(file)).toBe(true);
  });

  // Value: protects=the schema number and the shared field never disagree in a record the current reader takes; fails_when=a shared lease at schema 1 or a plain lease at schema 2 parses; why_new=a file the two readers disagree on is the misread this schema number closes.
  test("the current reader refuses a lease whose schema and shared field disagree", () => {
    const { record, local, path } = setup("mixed-b");
    openLease(record, local, { item: "mixed-b", run_id: "run-smoke", stage: "smoke", amount_micros: 2 * DOLLAR });
    local.close();
    const file = leaseOf(path);
    expect(isRecordFile({ ...file, schema: 1 })).toBe(false);
    const { shared: _shared, ...plain } = file;
    expect(isRecordFile(plain)).toBe(false);
    expect(isRecordFile({ ...plain, schema: 1 })).toBe(true);
    writeFileSync(path, JSON.stringify({ ...file, schema: 1 }));
    let code = "ok";
    try {
      readItem(record, "mixed-b");
    } catch (error) {
      code = error instanceof LedgerError ? error.code : String(error);
    }
    expect(code).toBe("E_LEDGER_RECORD");
  });
});
