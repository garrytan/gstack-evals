// Keyless tests for src/runner/spend.ts: admit and its cap stop, settle only from a metered journal, the 30-hour batch
// lease and the late reconcile path.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordApproval, recordStop, ledgerStatus } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { appendBatchLine, batchFigures, CAP_STOP_EXIT, createSpend, LONG_LEASE_TTL_MS, withJournalLock, type SpendLease } from "../../src/runner/spend.ts";
import type { LedgerReply } from "../../src/types.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const DOLLAR = 1_000_000;
const quote = { words: "(paraphrase) approve the loop at $2,000", by: "Captain", source: "test" };
const T0 = new Date("2026-11-29T12:00:00Z");

function setup(cap = 10 * DOLLAR) {
  const dir = mkdtempSync(join(tmpdir(), "spend-"));
  dirs.push(dir);
  const record = join(dir, "record");
  recordApproval(record, { action: "init", item: "loop-a", cap_micros: cap, quotes: [quote], admission: "warn" });
  let now = T0;
  const local = LocalLedger.open(join(dir, "machine.sqlite"), () => now);
  const spend = createSpend({ record, local, run_id: "loop-a", requireAdmission: () => null, now: () => now });
  return { dir, record, local, spend, at: (d: Date) => (now = d) };
}

const ok = (r: LedgerReply) => {
  if (!r.ok) throw new Error(r.code + " " + r.message);
  return r.reservation;
};
const admitted = (r: ReturnType<ReturnType<typeof createSpend>["admit"]>): SpendLease => {
  if (!r.ok) throw new Error(r.code + " " + r.message);
  return r.lease;
};
const usage = { input: 100, output: 20, reasoning: 0, cache_read: 5, cache_write: 0 };

describe("spend admit", () => {
  test("admit leases the item at the worst case; a worst case past what is left is a cap stop that exits 10 and leases nothing", () => {
    const { spend, record } = setup(5 * DOLLAR);
    const lease = admitted(spend.admit("loop-a", 2 * DOLLAR));
    expect(lease).toMatchObject({ item: "loop-a", run_id: "loop-a", reserved_micros: 2 * DOLLAR, route: { kind: "proxy" } });
    expect(spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 0, unknown_micros: 0 } });
    const refused = spend.admit("loop-a", 6 * DOLLAR);
    expect(refused).toMatchObject({ ok: false, code: "CAP_STOP", exit: CAP_STOP_EXIT });
    expect(ledgerStatus(record, "loop-a")[0]!.leases).toBe(1);
  });

  test("an item with no approval refuses with exit 2, and a worst case that is not whole positive micro-dollars is a usage refusal", () => {
    const { spend } = setup();
    expect(spend.admit("other-item", DOLLAR)).toMatchObject({ ok: false, code: "E_LEDGER_MISSING", exit: 2 });
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(spend.admit("loop-a", bad)).toMatchObject({ ok: false, code: "E_USAGE", exit: 2 });
  });

  test("after a cap stop is recorded on the item, every later admit is a cap stop: a stop is never retried to change a verdict", () => {
    const { spend, record } = setup();
    const lease = admitted(spend.admit("loop-a", DOLLAR));
    recordStop(record, lease.lease_id, "session");
    expect(spend.settle(lease)).toMatchObject({ ok: true, close: { cap_stop: "session" } });
    expect(spend.admit("loop-a", DOLLAR)).toMatchObject({ ok: false, code: "CAP_STOP", exit: 10 });
  });

  test("a proxy lease needs the local ledger; batch and L1 leases live 30 hours", () => {
    const { record } = setup();
    expect(createSpend({ record, local: null, run_id: "loop-a" }).admit("loop-a", DOLLAR)).toMatchObject({ ok: false, code: "E_USAGE" });
    const s = setup();
    const lease = admitted(s.spend.admit("loop-a", DOLLAR, { kind: "batch", journal: join(s.dir, "batch.jsonl") }));
    expect(Date.parse(lease.expires_at) - T0.getTime()).toBe(LONG_LEASE_TTL_MS);
    expect(LONG_LEASE_TTL_MS).toBe(30 * 3600 * 1000);
  });
});

describe("spend settle reads only metered journals", () => {
  test("a proxy lease settles from the calls the local ledger metered, and settle has no usage argument", async () => {
    const { spend, local } = setup();
    const lease = admitted(spend.admit("loop-a", 2 * DOLLAR));
    const r = ok(await local.reserve({ idempotency_key: "k1", lease_id: lease.lease_id, cell: { run_id: "loop-a", arm: "candidate", task: "t1", model: "m", trial: 1, attempt: 1, meter_id: "m-1" }, max_micros: DOLLAR }));
    ok(await local.settle(r.reservation_id, { kind: "spent", spent_micros: 300_000, usage }));
    expect(spend.settle.length).toBe(1);
    const lied = (spend.settle as (l: SpendLease, u: unknown) => ReturnType<typeof spend.settle>)(lease, { spent_micros: 1 });
    expect(lied).toMatchObject({ ok: true, close: { spent_micros: 300_000, usage } });
  });

  test("a batch lease stays open at its full reservation while a batch runs or after one ended with no result", () => {
    const { spend, dir, record } = setup();
    const journal = join(dir, "batch.jsonl");
    const lease = admitted(spend.admit("loop-a", 3 * DOLLAR, { kind: "batch", journal }));
    expect(spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    const line = (o: object) => appendFileSync(journal, JSON.stringify({ lease_id: lease.lease_id, at: T0.toISOString(), ...o }) + "\n");
    line({ batch_id: "b1", event: "submit" });
    line({ batch_id: "b2", event: "submit" });
    expect(spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    line({ batch_id: "b1", event: "download", spent_micros: 400_000, usage });
    line({ batch_id: "b2", event: "ended", state: "expired" });
    expect(spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    expect(ledgerStatus(record, "loop-a")[0]!.committed_micros).toBe(3 * DOLLAR);
  });

  test("a batch with every result downloaded settles at the journal's spend and usage", () => {
    const { spend, dir } = setup();
    const journal = join(dir, "batch.jsonl");
    const lease = admitted(spend.admit("loop-a", 3 * DOLLAR, { kind: "batch", journal }));
    writeFileSync(journal, [{ batch_id: "b1", event: "submit" }, { batch_id: "b1", event: "download", spent_micros: 250_000, usage }].map((o) => JSON.stringify({ lease_id: lease.lease_id, at: T0.toISOString(), ...o })).join("\n") + "\n");
    expect(spend.settle(lease)).toMatchObject({ ok: true, close: { how: "settled", spent_micros: 250_000, unknown_micros: 0, usage } });
  });

  test("a download line without metered figures is a journal error and closes nothing", () => {
    const { spend, dir } = setup();
    const journal = join(dir, "batch.jsonl");
    const lease = admitted(spend.admit("loop-a", DOLLAR, { kind: "batch", journal }));
    writeFileSync(journal, [{ batch_id: "b1", event: "submit" }, { batch_id: "b1", event: "download" }].map((o) => JSON.stringify({ lease_id: lease.lease_id, at: T0.toISOString(), ...o })).join("\n") + "\n");
    expect(spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_JOURNAL" });
  });

  test("an L1 lease settles from its L1 ledger: settled rows as spent, open reserves in full as unknown", () => {
    const { spend, dir } = setup();
    const ledger = join(dir, "l1.jsonl");
    const lease = admitted(spend.admit("loop-a", 5 * DOLLAR, { kind: "l1-ledger", ledger }));
    writeFileSync(ledger, [
      { kind: "approval", id: "approval", usd_micros: 5 * DOLLAR },
      { kind: "reserve", id: "s1", usd_micros: 2 * DOLLAR },
      { kind: "settle", id: "s1", usd_micros: 1_500_000, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 3 } },
      { kind: "reserve", id: "s2", usd_micros: 2 * DOLLAR },
    ].map((r) => JSON.stringify({ ts: T0.toISOString(), item: "loop-a", ...r })).join("\n") + "\n");
    expect(spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 1_500_000, unknown_micros: 2 * DOLLAR, unknown_calls: 1, usage: { input: 10, output: 2, cache_read: 1, cache_write: 3, reasoning: 0 } } });
  });
});

describe("late batch settlement", () => {
  test("after the 30-hour life, settle refuses and reconcileLate closes from the journal with the owner's words", () => {
    const s = setup();
    const journal = join(s.dir, "batch.jsonl");
    const lease = admitted(s.spend.admit("loop-a", 3 * DOLLAR, { kind: "batch", journal }));
    writeFileSync(journal, [{ batch_id: "b1", event: "submit" }, { batch_id: "b1", event: "download", spent_micros: 700_000, usage }].map((o) => JSON.stringify({ lease_id: lease.lease_id, at: T0.toISOString(), ...o })).join("\n") + "\n");
    s.at(new Date(T0.getTime() + 29 * 3600 * 1000));
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: false, code: "E_LEASE_UNSETTLED" });
    s.at(new Date(T0.getTime() + LONG_LEASE_TTL_MS + 1000));
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_LATE" });
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: 700_000, source: journal } });
  });

  test("a batch that ended with no result reconciles at its full reservation, never at zero", () => {
    const s = setup();
    const journal = join(s.dir, "batch.jsonl");
    const lease = admitted(s.spend.admit("loop-a", 3 * DOLLAR, { kind: "batch", journal }));
    writeFileSync(journal, [{ batch_id: "b1", event: "submit" }, { batch_id: "b1", event: "ended", state: "failed" }].map((o) => JSON.stringify({ lease_id: lease.lease_id, at: T0.toISOString(), ...o })).join("\n") + "\n");
    s.at(new Date(T0.getTime() + LONG_LEASE_TTL_MS + 1000));
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { spent_micros: 3 * DOLLAR } });
    expect(readdirSync(join(s.record, "items", "loop-a")).sort()).toEqual(["approval-0001.json", "close-0001.json", "lease-0001.json"]);
  });

  test("an expired L1 lease reconciles at its settled spend plus every open reserve in full", () => {
    const s = setup();
    const ledger = join(s.dir, "l1.jsonl");
    const lease = admitted(s.spend.admit("loop-a", 5 * DOLLAR, { kind: "l1-ledger", ledger }));
    writeFileSync(ledger, [
      { kind: "approval", id: "approval", usd_micros: 5 * DOLLAR },
      { kind: "reserve", id: "s1", usd_micros: 2 * DOLLAR },
      { kind: "settle", id: "s1", usd_micros: 1_500_000 },
      { kind: "reserve", id: "s2", usd_micros: 2 * DOLLAR },
    ].map((r) => JSON.stringify({ ts: T0.toISOString(), item: "loop-a", ...r })).join("\n") + "\n");
    s.at(new Date(T0.getTime() + LONG_LEASE_TTL_MS + 1000));
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_LATE" });
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: 3_500_000 } });
  });

  test("a proxy lease never closes through reconcileLate", () => {
    const s = setup();
    const lease = admitted(s.spend.admit("loop-a", DOLLAR));
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: false, code: "E_USAGE" });
  });
});

describe("batch lease guards before production callers (GST-4328)", () => {
  /** A batch lease with one batch the provider took and is still running. */
  function running(s: ReturnType<typeof setup>) {
    const journal = join(s.dir, "batch.jsonl");
    const held = admitted(s.spend.admit("loop-a", DOLLAR, { kind: "batch", journal }));
    appendBatchLine(journal, { lease_id: held.lease_id, batch_id: "lb_1", event: "submit", at: T0.toISOString(), provider: "anthropic", reserved_micros: DOLLAR / 2, requests: [] });
    appendBatchLine(journal, { lease_id: held.lease_id, batch_id: "lb_1", event: "sent", at: T0.toISOString(), provider_batch_id: "msgbatch_1" });
    return { journal, held };
  }

  test("a live retry waits while a batch whose cancel landed before its sent line has no cancel after it, and refuses beside a send_unknown batch", () => {
    const s = setup();
    const journal = join(s.dir, "batch.jsonl");
    const held = admitted(s.spend.admit("loop-a", DOLLAR, { kind: "batch", journal }));
    const line = (batch_id: string, event: "submit" | "sent" | "cancel" | "ended", extra: object = {}) => appendBatchLine(journal, { lease_id: held.lease_id, batch_id, event, at: T0.toISOString(), ...extra });
    line("lb_1", "submit", { provider: "anthropic", reserved_micros: DOLLAR / 4, requests: [] });
    line("*", "cancel");
    line("lb_1", "cancel");
    line("lb_1", "sent", { provider_batch_id: "msgbatch_1" });
    expect(s.spend.admitBeside(held, DOLLAR / 4)).toMatchObject({ ok: false, code: "E_BATCH_FALLBACK", message: expect.stringContaining("not yet cancelled it at the provider") });
    line("lb_1", "cancel");
    expect(s.spend.admitBeside(held, DOLLAR / 4)).toMatchObject({ ok: true });
    const s2 = setup();
    const j2 = join(s2.dir, "batch.jsonl");
    const h2 = admitted(s2.spend.admit("loop-a", DOLLAR, { kind: "batch", journal: j2 }));
    appendBatchLine(j2, { lease_id: h2.lease_id, batch_id: "lb_2", event: "submit", at: T0.toISOString(), provider: "anthropic", reserved_micros: DOLLAR / 4, requests: [] });
    appendBatchLine(j2, { lease_id: h2.lease_id, batch_id: "lb_2", event: "ended", at: T0.toISOString(), state: "send_unknown" });
    appendBatchLine(j2, { lease_id: h2.lease_id, batch_id: "*", event: "cancel", at: T0.toISOString() });
    expect(s2.spend.admitBeside(h2, DOLLAR / 4)).toMatchObject({ ok: false, code: "E_BATCH_FALLBACK", message: expect.stringContaining("send_unknown") });
  });

  test("admit takes no beside lease: a live lease beside a batch opens only through admitBeside's cancel-first checks", () => {
    const s = setup();
    const { held } = running(s);
    const anyAdmit = s.spend.admit as (...args: unknown[]) => ReturnType<typeof s.spend.admit>;
    expect(anyAdmit("loop-a", DOLLAR, { kind: "proxy" }, held.lease_id)).toMatchObject({ ok: false, code: "E_LEASE_UNSETTLED" });
    expect(s.spend.admitBeside(held, DOLLAR)).toMatchObject({ ok: false, code: "E_BATCH_FALLBACK" });
    expect(ledgerStatus(s.record, "loop-a")[0]!.committed_micros).toBe(DOLLAR);
  });

  test("a batch journal on a network or FUSE mount, or one whose lock cannot be taken, is E_SPEND_JOURNAL before any line", () => {
    const s = setup();
    const journal = join(s.dir, "batch.jsonl");
    const line = { lease_id: "l", batch_id: "b", event: "submit" as const, at: T0.toISOString() };
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
        return "ok";
      } catch (error) {
        return (error as { code?: string }).code + " " + (error as Error).message;
      }
    };
    expect(codeOf(() => withJournalLock(journal, () => appendBatchLine(journal, line), [{ point: realpathSync(s.dir), type: "fuse.sshfs" }]))).toMatch(/^E_SPEND_JOURNAL .*fuse\.sshfs mount/);
    mkdirSync(journal + ".lock");
    expect(codeOf(() => withJournalLock(journal, () => appendBatchLine(journal, line)))).toMatch(/^E_SPEND_JOURNAL .*could not take/);
    expect(existsSync(journal)).toBe(false);
    const { held } = running(s);
    expect(s.spend.settle(held)).toMatchObject({ ok: false, code: "E_SPEND_JOURNAL" });
  });

  test("reconcileLate on a live lease is refused before it stops the lease's submits; after expiry it closes the lease", () => {
    const s = setup();
    const { journal, held } = running(s);
    expect(s.spend.reconcileLate(held, [quote])).toMatchObject({ ok: false, code: "E_LEASE_UNSETTLED" });
    expect(batchFigures(journal, held.lease_id).submits_stopped).toBe(false);
    appendBatchLine(journal, { lease_id: held.lease_id, batch_id: "lb_1", event: "download", at: T0.toISOString(), spent_micros: 1234, usage, result_sha256: "x" });
    s.at(new Date(T0.getTime() + LONG_LEASE_TTL_MS + 1000));
    expect(s.spend.reconcileLate(held, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: 1234 } });
    expect(batchFigures(journal, held.lease_id).submits_stopped).toBe(true);
  });
});

