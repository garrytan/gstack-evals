import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineId, openLease, recordApproval, settleLease } from "../../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../../src/runner/ledger/local.ts";
import { capStopRefusal, readItem, type Quote } from "../../../src/runner/ledger/record.ts";
import { MeteringProxy } from "../../../src/runner/proxy/metering-proxy.ts";
import { CAP_STOP_EXIT } from "../../../src/runner/spend.ts";
import { REPO_ROOT } from "../../../src/cli.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import { cellRunId } from "../../../src/trial/review/cell-rigs.ts";
import { main as reviewUnitsMain, pendingRunMarkerPath, preflightStateDir, recoverFreshPreflightRunId } from "../../../src/trial/review/cli.ts";

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(REPO_ROOT, "." + prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
});

const QUOTE: Quote = {
  words: "approved for keyless review-units preflight metering test",
  by: "test",
  source: "tests/trial/review/preflight-metering.test.ts",
};

const mockOkSelftest = async () => ({ ok: true, code: null, checks: [], durationMs: 0 });

const stubEnv = (stateDir: string, overrides: Record<string, string | undefined> = {}) => ({
  ANTHROPIC_API_KEY: "test-anthropic-key",
  OPENAI_API_KEY: "test-openai-key",
  OPENROUTER_API_KEY: "test-openrouter-key",
  XDG_STATE_HOME: stateDir,
  GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run",
  ...overrides,
});

const okAnthropic = (inputTokens = 101, outputTokens = 2) =>
  new Response(
    JSON.stringify({
      id: "msg_pf",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const okOpenAiResponses = (inputTokens = 50, outputTokens = 3) =>
  new Response(
    JSON.stringify({
      id: "resp_pf",
      status: "completed",
      output_text: "OK",
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

function stackArgs(opts: {
  record: string;
  ledger: string;
  out: string;
  item?: string;
  spendCap?: string;
  lease?: string;
  cellItems?: string;
  extra?: string[];
}) {
  return [
    "--suite",
    "gsta167-14pr",
    "--units",
    "3593",
    "--arms",
    "gstack=garrytan/gstack@0000000000000000000000000000000000000000",
    "--models",
    "claude-opus-5-5",
    "--source",
    "garrytan/gstack=/nowhere",
    "--record",
    opts.record,
    "--ledger",
    opts.ledger,
    "--out",
    opts.out,
    ...(opts.item ? ["--item", opts.item] : []),
    ...(opts.spendCap ? ["--spend-cap", opts.spendCap] : []),
    ...(opts.lease ? ["--lease", opts.lease] : []),
    ...(opts.cellItems ? ["--cell-items", opts.cellItems] : []),
    ...(opts.extra ?? []),
  ];
}

describe("review-units metered live preflight probes", () => {
  test("live probe usage is metered on the run ledger and settled cleanly when startup stops after preflight", async () => {
    const dir = tmp("gse-ru-pf-ok-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    recordApproval(record, { action: "init", item: "ru-pf-ok", cap_micros: 150_000_000, quotes: [QUOTE], admission: "warn" });

    const seen: string[] = [];
    const errs: string[] = [];
    const code = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-pf-ok", spendCap: "100" }),
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          const url = String(input);
          seen.push(url);
          if (url.includes("anthropic.com")) return okAnthropic(101, 2);
          if (url.includes("openai.com")) return okOpenAiResponses(50, 3);
          throw new Error("unexpected url " + url);
        },
      },
    );

    // Preflight passed and moved on to checkImagePin (which fails cleanly in keyless env without leaking the lease)
    expect(code).toBe(2);
    expect(errs.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    expect(seen.some((u) => u.includes("anthropic.com"))).toBe(true);
    expect(seen.some((u) => u.includes("openai.com"))).toBe(true);

    // Opus 5.5 ($4/M in, $20/M out): 101*4 + 2*20 = 444 micros
    // GPT-6.2 Sol ($2/M in, $10/M out): 50*2 + 3*10 = 130 micros
    const expectedMicros = 444 + 130;
    const itemState = readItem(record, "ru-pf-ok");
    expect(itemState.leases.length).toBe(1);
    expect(itemState.open).toBeNull();
    expect(itemState.committed_micros).toBe(expectedMicros);

    const local = LocalLedger.open(ledger);
    try {
      const l = local.getLease(itemState.leases[0]!.lease.lease_id);
      expect(l?.state).toBe("settled");
      expect(l?.close?.spent_micros).toBe(expectedMicros);
      expect(l?.close?.unknown_micros).toBe(0);
    } finally {
      local.close();
    }
  });

  test("failed second target on fresh --item preserves first target charge without creating --out, and retrying the same --out (with or without --resume) recovers run_id while a rival --out still fails E_ITEM_BOUND", async () => {
    for (const failStatus of [402, 401, 500] as const) {
      const dir = tmp("gse-ru-pf-partial-" + failStatus + "-");
      const record = join(dir, "record");
      const ledger = join(dir, "ledger.sqlite");
      const out = join(dir, "out");
      const item = "ru-pf-partial-" + failStatus;
      recordApproval(record, { action: "init", item, cap_micros: 150_000_000, quotes: [QUOTE], admission: "warn" });

      let calls = 0;
      const errs: string[] = [];
      const code = await reviewUnitsMain(
        stackArgs({ record, ledger, out, item, spendCap: "100" }),
        { out: () => {}, err: (s) => errs.push(s) },
        stubEnv(join(dir, "state")),
        {
          preflightSelftest: mockOkSelftest,
          preflightFetch: async (input) => {
            calls += 1;
            const url = String(input);
            if (url.includes("anthropic.com")) return okAnthropic(101, 2);
            return new Response(JSON.stringify({ error: { message: "failed " + failStatus } }), {
              status: failStatus,
              headers: { "content-type": "application/json" },
            });
          },
        },
      );

      expect(code).toBe(2);
      expect(calls).toBe(2);
      expect(existsSync(out)).toBe(false);
      expect(errs.join("\n")).toMatch(/^E_PROVIDER_PREFLIGHT /);
      expect(errs.join("\n")).toContain("spent $0.000444");
      expect(errs.join("\n")).toContain("settled lease");

      const itemState = readItem(record, item);
      expect(itemState.leases.length).toBe(1);
      expect(itemState.open).toBeNull();
      expect(itemState.committed_micros).toBe(444);
      expect(itemState.leases[0]!.lease.holder?.dir).toBe(out);

      // A rival --out directory must still be refused with E_ITEM_BOUND (0 upstream sends).
      let rivalCalls = 0;
      const rivalErrs: string[] = [];
      const rivalCode = await reviewUnitsMain(
        stackArgs({ record, ledger, out: join(dir, "rival-out"), item, spendCap: "100" }),
        { out: () => {}, err: (s) => rivalErrs.push(s) },
        stubEnv(join(dir, "state")),
        {
          preflightSelftest: mockOkSelftest,
          preflightFetch: async () => {
            rivalCalls += 1;
            return okAnthropic();
          },
        },
      );
      expect(rivalCode).toBe(2);
      expect(rivalCalls).toBe(0);
      expect(rivalErrs.join("\n")).toMatch(/^E_ITEM_BOUND /);

      // Retrying the same --out without a pre-created run.json (both plain fresh retry and --resume)
      // recovers the bound run_id, deducts prior 444 micros, and passes preflight without E_ITEM_BOUND.
      const extra = failStatus === 402 ? [] : ["--resume"];
      const retryErrs: string[] = [];
      const retryCode = await reviewUnitsMain(
        stackArgs({ record, ledger, out, item, spendCap: "100", extra }),
        { out: () => {}, err: (s) => retryErrs.push(s) },
        stubEnv(join(dir, "state")),
        {
          preflightSelftest: mockOkSelftest,
          preflightFetch: async (input) =>
            String(input).includes("anthropic.com") ? okAnthropic(101, 2) : okOpenAiResponses(50, 3),
        },
      );
      expect(retryCode).toBe(2);
      expect(retryErrs.join("\n")).not.toContain("E_ITEM_BOUND");
      expect(retryErrs.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
      const afterRetry = readItem(record, item);
      expect(afterRetry.leases.length).toBe(2);
      expect(afterRetry.open).toBeNull();
      expect(afterRetry.leases[1]!.lease.run_id).toBe(itemState.run_id!);
      expect(afterRetry.leases[1]!.lease.reserved_micros).toBe(100_000_000 - 444);
      expect(afterRetry.committed_micros).toBe(444 + 574);
    }
  });

  test("a prior CAP_STOP entry in preflight-journal.ndjson for an earlier lease does not mark a later lease's non-cap failure as CAP_STOP", async () => {
    const dir = tmp("gse-ru-pf-stale-capstop-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    const item = "ru-pf-stale-cap";
    mkdirSync(join(out, "proxy"), { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-stale-cap-1", max_turns: 60, session_kind: null }) + "\n");
    // Seed preflight-journal.ndjson with an older lease's CAP_STOP refusal line
    writeFileSync(
      join(out, "proxy", "preflight-journal.ndjson"),
      [
        JSON.stringify({ kind: "reserve", idempotency_key: "old-k1", lease_id: "other-item.0001.deadbe", cell: {}, max_micros: 1000 }),
        JSON.stringify({ kind: "refusal", idempotency_key: "old-k1", code: "CAP_STOP" }),
      ].join("\n") + "\n",
    );
    recordApproval(record, { action: "init", item, cap_micros: 150_000_000, quotes: [QUOTE], admission: "warn" });

    const errs: string[] = [];
    const code = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item, spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) =>
          String(input).includes("anthropic.com")
            ? okAnthropic(101, 2)
            : new Response(JSON.stringify({ error: { message: "server error" } }), { status: 500 }),
      },
    );
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/^E_PROVIDER_PREFLIGHT /);
    const st = readItem(record, item);
    expect(st.leases.length).toBe(1);
    expect(st.open).toBeNull();
    expect(capStopRefusal(st)).toBeNull();
    expect(st.committed_micros).toBe(444);
  });

  test("retry on --resume carries prior preflight spend forward, deducts it from the retry lease, and recovers an interrupted preflight lease", async () => {
    const dir = tmp("gse-ru-pf-retry-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-retry-1", max_turns: 60, session_kind: null }) + "\n");
    recordApproval(record, { action: "init", item: "ru-pf-retry", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });

    // Attempt 1: Target 1 bills 444 micros, Target 2 fails 402 -> settles lease-0001 at 444 micros
    const err1: string[] = [];
    const code1 = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-pf-retry", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => err1.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          if (String(input).includes("anthropic.com")) return okAnthropic(101, 2);
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(code1).toBe(2);
    expect(err1.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(existsSync(join(out, "preflight-recovery.json"))).toBe(false);
    expect(existsSync(join(out, "proxy", "preflight-journal.ndjson"))).toBe(true);
    const after1 = readItem(record, "ru-pf-retry");
    expect(after1.leases.length).toBe(1);
    expect(after1.open).toBeNull();
    expect(after1.committed_micros).toBe(444);

    // Attempt 2 (--resume): succeeds on both targets (444 + 130 = 574 micros), opens lease-0002 for cap - 444
    const err2: string[] = [];
    const code2 = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-pf-retry", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => err2.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          if (String(input).includes("anthropic.com")) return okAnthropic(101, 2);
          return okOpenAiResponses(50, 3);
        },
      },
    );
    expect(code2).toBe(2);
    expect(err2.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    const after2 = readItem(record, "ru-pf-retry");
    expect(after2.leases.length).toBe(2);
    expect(after2.open).toBeNull();
    expect(after2.leases[1]!.lease.reserved_micros).toBe(100_000_000 - 444);
    expect(after2.committed_micros).toBe(444 + 574);

    // Attempt 3: simulate crash mid-preflight (open lease + journal + preflight-recovery.json) and recover on --resume
    const crashDir = tmp("gse-ru-pf-crash-");
    const cRecord = join(crashDir, "record");
    const cLedger = join(crashDir, "ledger.sqlite");
    const cOut = join(crashDir, "out");
    mkdirSync(join(cOut, "proxy"), { recursive: true });
    writeFileSync(join(cOut, "run.json"), JSON.stringify({ run_id: "ru-crash-1", max_turns: 60, session_kind: null }) + "\n");
    recordApproval(cRecord, { action: "init", item: "ru-pf-crash", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });

    const local = LocalLedger.open(cLedger);
    const crashedLease = openLease(cRecord, local, { item: "ru-pf-crash", run_id: "ru-crash-1", amount_micros: 100_000_000 });
    const cJournal = join(cOut, "proxy", "preflight-journal.ndjson");
    const sock = join(tmpdir(), "gse-ru-crash-" + Math.random().toString(16).slice(2) + ".sock");
    const proxy = new MeteringProxy({
      ledger: local,
      leaseId: crashedLease.lease_id,
      host: "127.0.0.1",
      port: 0,
      managementSocket: sock,
      managementToken: "0123456789abcdef0123456789abcdef",
      journal: cJournal,
      retry: { attempts: 1, elapsed_ms: 5_000 },
      env: { ANTHROPIC_API_KEY: "test-key" },
      fetch: async () => okAnthropic(101, 2),
    });
    proxy.start();
    try {
      const bound = proxy.bind({
        cell: { run_id: "ru-crash-1", model: "claude-opus-5-5", arm: "preflight", task: "anthropic", trial: 1, attempt: 1 },
        models: ["anthropic:claude-opus-5-5"],
        allowance_micros: 1_000_000,
        call_kind: "preflight_probe",
      });
      await fetch("http://127.0.0.1:" + proxy.port + "/" + bound.slot + "/anthropic/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": bound.token, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      });
      await proxy.finalize(bound.meter_id);
    } finally {
      proxy.stop();
      local.close();
    }
    // Leave crashedLease open with preflight-recovery.json on disk (simulating SIGKILL before settle)
    writeFileSync(
      join(cOut, "preflight-recovery.json"),
      JSON.stringify({ schema: 1, lease_id: crashedLease.lease_id, journal: cJournal, owned_lease: true, created_at: new Date().toISOString() }) + "\n",
    );
    expect(readItem(cRecord, "ru-pf-crash").open?.lease_id).toBe(crashedLease.lease_id);

    const crashErr: string[] = [];
    const crashCode = await reviewUnitsMain(
      stackArgs({ record: cRecord, ledger: cLedger, out: cOut, item: "ru-pf-crash", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => crashErr.push(s) },
      stubEnv(join(crashDir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => (String(input).includes("anthropic.com") ? okAnthropic(101, 2) : okOpenAiResponses(50, 3)),
      },
    );
    expect(crashCode).toBe(2);
    expect(crashErr.join("\n")).not.toContain("E_LEASE_UNSETTLED");
    expect(crashErr.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    expect(existsSync(join(cOut, "preflight-recovery.json"))).toBe(false);
    const recovered = readItem(cRecord, "ru-pf-crash");
    expect(recovered.leases.length).toBe(2);
    expect(recovered.open).toBeNull();
    expect(recovered.committed_micros).toBe(444 + 574);
  });

  test("exhausted budget room causes zero upstream sends (both $0 remaining and tiny room below one probe worst case)", async () => {
    // 1. --item with tiny remaining room (10 micros left on a $100 resumed run): opens 10-micro lease, MeteringProxy refuses CAP_STOP with 0 sends
    const dir = tmp("gse-ru-pf-exhausted-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-tiny-1", max_turns: 60, session_kind: null }) + "\n");
    recordApproval(record, { action: "init", item: "ru-pf-tiny", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });
    const local = LocalLedger.open(ledger);
    const seedLease = openLease(record, local, { item: "ru-pf-tiny", run_id: "ru-tiny-1", amount_micros: 99_999_990 });
    const r = await local.reserve({
      idempotency_key: "seed:1",
      lease_id: seedLease.lease_id,
      cell: { run_id: "ru-tiny-1", model: "claude-opus-5-5", arm: "seed", task: "seed", trial: 1, attempt: 1, meter_id: "seed-1" },
      max_micros: 99_999_990,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      await local.settle(r.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 99_999_990,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    settleLease(record, local, seedLease.lease_id);
    local.close();

    let tinyCalls = 0;
    const tinyErr: string[] = [];
    const tinyCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-pf-tiny", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => tinyErr.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          tinyCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(tinyCode).toBe(2);
    expect(tinyCalls).toBe(0);
    expect(tinyErr.join("\n")).toMatch(/^CAP_STOP /);
    const tinyState = readItem(record, "ru-pf-tiny");
    expect(tinyState.open).toBeNull();
    expect(capStopRefusal(tinyState)).not.toBeNull();
    expect(tinyState.committed_micros).toBe(99_999_990);

    // 2. --lease with tiny remaining room (10 micros left on an open $100 lease): 0 sends, exits CAP_STOP_EXIT (10), lease stays open for caller
    const leaseDir = tmp("gse-ru-pf-lease-exhausted-");
    const lRecord = join(leaseDir, "record");
    const lLedger = join(leaseDir, "ledger.sqlite");
    const lOut = join(leaseDir, "out");
    recordApproval(lRecord, { action: "init", item: "ru-lease-tiny", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });
    const lLocal = LocalLedger.open(lLedger);
    const heldLease = openLease(lRecord, lLocal, { item: "ru-lease-tiny", run_id: "compare-loop-1", amount_micros: 100_000_000 });
    const lr = await lLocal.reserve({
      idempotency_key: "held:1",
      lease_id: heldLease.lease_id,
      cell: { run_id: "compare-loop-1", model: "claude-opus-5-5", arm: "prior", task: "prior", trial: 1, attempt: 1, meter_id: "prior-1" },
      max_micros: 99_999_990,
    });
    expect(lr.ok).toBe(true);
    if (lr.ok) {
      await lLocal.settle(lr.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 99_999_990,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    lLocal.close();

    let leaseCalls = 0;
    const leaseErr: string[] = [];
    const leaseCode = await reviewUnitsMain(
      stackArgs({ record: lRecord, ledger: lLedger, out: lOut, lease: heldLease.lease_id }),
      { out: () => {}, err: (s) => leaseErr.push(s) },
      stubEnv(join(leaseDir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          leaseCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(leaseCode).toBe(CAP_STOP_EXIT);
    expect(leaseCalls).toBe(0);
    expect(leaseErr.join("\n")).toMatch(/^CAP_STOP /);
    expect(existsSync(lOut)).toBe(false);
    // Caller (compare) owns settling the --lease, and stageStop ensures the later settle preserves cap_stop
    expect(readItem(lRecord, "ru-lease-tiny").open?.lease_id).toBe(heldLease.lease_id);
    const lLocal2 = LocalLedger.open(lLedger);
    try {
      const closed = settleLease(lRecord, lLocal2, heldLease.lease_id);
      expect(closed.cap_stop).toBe("cap");
    } finally {
      lLocal2.close();
    }
    expect(capStopRefusal(readItem(lRecord, "ru-lease-tiny"))).not.toBeNull();
  });

  test("--lease mode records metered probe spend in the local ledger without settling the caller lease", async () => {
    const dir = tmp("gse-ru-pf-lease-partial-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    recordApproval(record, { action: "init", item: "ru-lease-item", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });
    const local = LocalLedger.open(ledger);
    const heldLease = openLease(record, local, { item: "ru-lease-item", run_id: "compare-loop-2", amount_micros: 100_000_000 });
    local.close();

    const errs: string[] = [];
    const code = await reviewUnitsMain(
      stackArgs({ record, ledger, out, lease: heldLease.lease_id }),
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          if (String(input).includes("anthropic.com")) return okAnthropic(101, 2);
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/^E_PROVIDER_PREFLIGHT /);
    expect(readItem(record, "ru-lease-item").open?.lease_id).toBe(heldLease.lease_id);

    // When compare settles the lease afterwards, Target 1's metered spend is settled cleanly
    const settleLocal = LocalLedger.open(ledger);
    try {
      const closed = settleLease(record, settleLocal, heldLease.lease_id);
      expect(closed.spent_micros).toBe(444);
      expect(closed.unknown_micros).toBe(0);
    } finally {
      settleLocal.close();
    }
    expect(readItem(record, "ru-lease-item").committed_micros).toBe(444);
  });

  test("--lease refuses a different or empty --ledger instead of duplicating the caller lease budget", async () => {
    const dir = tmp("gse-ru-pf-lease-wrong-ledger-");
    const record = join(dir, "record");
    const originalLedger = join(dir, "original-ledger.sqlite");
    const otherLedger = join(dir, "other-ledger.sqlite");
    const out = join(dir, "out");
    recordApproval(record, { action: "init", item: "ru-lease-dup", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });

    // Open the lease in originalLedger and spend $80 of its $100 budget there.
    const orig = LocalLedger.open(originalLedger);
    const heldLease = openLease(record, orig, { item: "ru-lease-dup", run_id: "compare-dup-1", amount_micros: 100_000_000 });
    const spent = await orig.reserve({
      idempotency_key: "orig-prior:1",
      lease_id: heldLease.lease_id,
      cell: { run_id: "compare-dup-1", model: "claude-opus-5-5", arm: "prior", task: "prior", trial: 1, attempt: 1, meter_id: "orig-1" },
      max_micros: 80_000_000,
    });
    expect(spent.ok).toBe(true);
    if (spent.ok) {
      await orig.settle(spent.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 80_000_000,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    orig.close();

    // Pointing --ledger at a different/empty ledger must refuse E_LEASE_UNSETTLED, send 0 probes, and never import the lease.
    let calls = 0;
    const errs: string[] = [];
    const code = await reviewUnitsMain(
      stackArgs({ record, ledger: otherLedger, out, lease: heldLease.lease_id }),
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          calls += 1;
          return okAnthropic();
        },
      },
    );
    expect(code).toBe(2);
    expect(calls).toBe(0);
    expect(errs.join("\n")).toMatch(/^E_LEASE_UNSETTLED /);
    expect(existsSync(out)).toBe(false);

    const other = LocalLedger.open(otherLedger);
    try {
      expect(other.getLease(heldLease.lease_id)).toBeNull();
    } finally {
      other.close();
    }

    // A lease already settled/closed locally (while record still looks open) is also refused with E_LEASE_CLOSED and 0 sends.
    const orig2 = LocalLedger.open(originalLedger);
    orig2.markClosed(heldLease.lease_id, "settled");
    orig2.close();
    const closedErrs: string[] = [];
    const closedCode = await reviewUnitsMain(
      stackArgs({ record, ledger: originalLedger, out, lease: heldLease.lease_id }),
      { out: () => {}, err: (s) => closedErrs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          calls += 1;
          return okAnthropic();
        },
      },
    );
    expect(closedCode).toBe(2);
    expect(calls).toBe(0);
    expect(closedErrs.join("\n")).toMatch(/^E_LEASE_CLOSED /);
  });

  test("partial remaining room lets probe 1 bill and stops probe 2 with CAP_STOP (zero upstream send for probe 2) while preserving probe 1 charge", async () => {
    const dir = tmp("gse-ru-pf-partial-cap-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-partial-cap-1", max_turns: 60, session_kind: null }) + "\n");
    recordApproval(record, { action: "init", item: "ru-partial-cap", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });

    // Probe 1 (Anthropic Opus 5.5) reserves 972 micros and settles at 444 micros; probe 2 (OpenAI Sol Responses)
    // reserves 1_798 micros. Leaving 1_500 micros lets probe 1 succeed (leaving 1_056 micros) and stops probe 2 with CAP_STOP before fetch.
    const local = LocalLedger.open(ledger);
    const seedLease = openLease(record, local, { item: "ru-partial-cap", run_id: "ru-partial-cap-1", amount_micros: 99_998_500 });
    const r = await local.reserve({
      idempotency_key: "seed-partial:1",
      lease_id: seedLease.lease_id,
      cell: { run_id: "ru-partial-cap-1", model: "claude-opus-5-5", arm: "seed", task: "seed", trial: 1, attempt: 1, meter_id: "seed-p1" },
      max_micros: 99_998_500,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      await local.settle(r.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 99_998_500,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    settleLease(record, local, seedLease.lease_id);
    local.close();

    const seenUrls: string[] = [];
    const errs: string[] = [];
    const code = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-partial-cap", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          const url = String(input);
          seenUrls.push(url);
          if (url.includes("anthropic.com")) return okAnthropic(101, 2);
          return okOpenAiResponses(50, 3);
        },
      },
    );
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/^CAP_STOP /);
    expect(seenUrls.some((u) => u.includes("anthropic.com"))).toBe(true);
    expect(seenUrls.some((u) => u.includes("openai.com"))).toBe(false);
    const st = readItem(record, "ru-partial-cap");
    expect(st.open).toBeNull();
    expect(capStopRefusal(st)).not.toBeNull();
    expect(st.committed_micros).toBe(99_998_500 + 444);
  });

  test("keyless (--upstream), no-key, <$100, and --dry-run flows stay clean with zero leases opened and zero probes sent", async () => {
    const dir = tmp("gse-ru-pf-clean-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    recordApproval(record, { action: "init", item: "ru-clean", cap_micros: 200_000_000, quotes: [QUOTE], admission: "warn" });

    // 1. Missing API keys (no-key flow): fails E_PROVIDER_PREFLIGHT without opening any lease or sending any request
    let noKeyCalls = 0;
    const noKeyErr: string[] = [];
    const noKeyCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out: join(dir, "out-nokey"), item: "ru-clean", spendCap: "100" }),
      { out: () => {}, err: (s) => noKeyErr.push(s) },
      { XDG_STATE_HOME: join(dir, "state"), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          noKeyCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(noKeyCode).toBe(2);
    expect(noKeyCalls).toBe(0);
    expect(noKeyErr.join("\n")).toMatch(/^E_PROVIDER_PREFLIGHT /);
    expect(readItem(record, "ru-clean").leases.length).toBe(0);
    expect(readItem(record, "ru-clean").run_id).toBeNull();

    // 2. --upstream (keyless flow): skips live preflight gate (0 calls, 0 leases)
    let upstreamCalls = 0;
    const upstreamCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out: join(dir, "out-upstream"), item: "ru-clean", spendCap: "100", extra: ["--upstream", "http://127.0.0.1:9"] }),
      { out: () => {}, err: () => {} },
      { XDG_STATE_HOME: join(dir, "state"), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          upstreamCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(upstreamCode).toBe(2);
    expect(upstreamCalls).toBe(0);
    expect(readItem(record, "ru-clean").leases.length).toBe(0);

    // 3. <$100 cap: skips live preflight gate (0 calls, 0 leases)
    let smallCalls = 0;
    const smallCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out: join(dir, "out-small"), item: "ru-clean", spendCap: "99" }),
      { out: () => {}, err: () => {} },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          smallCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(smallCode).toBe(2);
    expect(smallCalls).toBe(0);
    expect(readItem(record, "ru-clean").leases.length).toBe(0);

    // 4. --dry-run at >= $100: skips live preflight gate (0 calls, 0 leases, exit 0)
    let dryCalls = 0;
    const dryCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out: join(dir, "out-dry"), item: "ru-clean", spendCap: "200", extra: ["--dry-run"] }),
      { out: () => {}, err: () => {} },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          dryCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(dryCode).toBe(0);
    expect(dryCalls).toBe(0);
    expect(readItem(record, "ru-clean").leases.length).toBe(0);
  });

  test("overlapping --resume is refused with E_LEASE_UNSETTLED by the startup flock without settling the active owner's lease", async () => {
    const dir = tmp("gse-ru-pf-overlap-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    const state = join(dir, "state");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-overlap-1", max_turns: 60, session_kind: null }) + "\n");
    recordApproval(record, { action: "init", item: "ru-overlap", cap_micros: 150_000_000, quotes: [QUOTE], admission: "warn" });

    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((res) => {
      releaseFirst = res;
    });
    let allowFirstDone!: () => void;
    const gateFirst = new Promise<void>((res) => {
      allowFirstDone = res;
    });

    const firstErrs: string[] = [];
    const firstRun = reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-overlap", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => firstErrs.push(s) },
      stubEnv(state),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => {
          if (String(input).includes("anthropic.com")) {
            releaseFirst();
            await gateFirst;
            return okAnthropic(101, 2);
          }
          return okOpenAiResponses(50, 3);
        },
      },
    );

    await firstEntered;
    const openBefore = readItem(record, "ru-overlap").open?.lease_id;
    expect(openBefore).toBeTruthy();

    // Concurrent second --resume while first is mid-preflight must fail E_LEASE_UNSETTLED without touching the active lease
    let secondCalls = 0;
    const secondErrs: string[] = [];
    const secondCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-overlap", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => secondErrs.push(s) },
      stubEnv(state),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          secondCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(secondCode).toBe(2);
    expect(secondCalls).toBe(0);
    expect(secondErrs.join("\n")).toMatch(/^E_LEASE_UNSETTLED .*already running preflight or startup/);
    expect(readItem(record, "ru-overlap").open?.lease_id).toBe(openBefore);

    allowFirstDone();
    const firstCode = await firstRun;
    expect(firstCode).toBe(2);
    expect(firstErrs.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    const finalState = readItem(record, "ru-overlap");
    expect(finalState.leases.length).toBe(1);
    expect(finalState.open).toBeNull();
    expect(finalState.committed_micros).toBe(574);
  });

  test("fresh mid-probe crash outside --out auto-recovers on retry, and post-preflight unit failure leaving --out/units stays resumable while deleted --out of a finished run still fails E_ITEM_BOUND", async () => {
    // 1. Fresh mid-probe crash (no --out dir exists, recovery + pending-run + journal live under stateRoot)
    const dir = tmp("gse-ru-pf-fresh-crash-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    const state = join(dir, "state");
    const env = stubEnv(state);
    recordApproval(record, { action: "init", item: "ru-fresh-crash", cap_micros: 150_000_000, quotes: [QUOTE], admission: "warn" });

    const local = LocalLedger.open(ledger);
    const crashedLease = openLease(record, local, {
      item: "ru-fresh-crash",
      run_id: "ru-fresh-crash-1",
      amount_micros: 100_000_000,
      holder: { dir: out, nonce: "crash-nonce" },
    });
    const stDir = preflightStateDir(env, out);
    mkdirSync(stDir, { recursive: true });
    const stJournal = join(stDir, "preflight-journal.ndjson");
    const sock = join(tmpdir(), "gse-ru-fcrash-" + Math.random().toString(16).slice(2) + ".sock");
    const proxy = new MeteringProxy({
      ledger: local,
      leaseId: crashedLease.lease_id,
      host: "127.0.0.1",
      port: 0,
      managementSocket: sock,
      managementToken: "0123456789abcdef0123456789abcdef",
      journal: stJournal,
      retry: { attempts: 1, elapsed_ms: 5_000 },
      env: { ANTHROPIC_API_KEY: "test-key" },
      fetch: async () => okAnthropic(101, 2),
    });
    proxy.start();
    try {
      const bound = proxy.bind({
        cell: { run_id: "ru-fresh-crash-1", model: "claude-opus-5-5", arm: "preflight_probe", task: "preflight_probe", trial: 0, attempt: 1 },
        models: ["anthropic:claude-opus-5-5"],
        allowance_micros: 1_000_000,
        call_kind: "preflight_probe",
      });
      await fetch("http://127.0.0.1:" + proxy.port + "/" + bound.slot + "/anthropic/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": bound.token, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      });
      await proxy.finalize(bound.meter_id);
    } finally {
      proxy.stop();
      local.close();
    }
    writeFileSync(
      pendingRunMarkerPath(env, out, "ru-fresh-crash", null),
      JSON.stringify({ schema: 1, run_id: "ru-fresh-crash-1", out, item: "ru-fresh-crash", cell_id: null, machine_id: machineId(), created_at: new Date().toISOString() }) + "\n",
    );
    writeFileSync(
      join(stDir, "preflight-recovery.json"),
      JSON.stringify({ schema: 1, lease_id: crashedLease.lease_id, journal: stJournal, owned_lease: true, created_at: new Date().toISOString() }) + "\n",
    );
    expect(existsSync(out)).toBe(false);

    // Retry on fresh --out automatically reconciles and settles the orphaned lease, recovers run_id, and passes preflight
    const crashErrs: string[] = [];
    const crashCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-fresh-crash", spendCap: "100" }),
      { out: () => {}, err: (s) => crashErrs.push(s) },
      env,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => (String(input).includes("anthropic.com") ? okAnthropic(101, 2) : okOpenAiResponses(50, 3)),
      },
    );
    expect(crashCode).toBe(2);
    expect(crashErrs.join("\n")).not.toContain("E_LEASE_UNSETTLED");
    expect(crashErrs.join("\n")).not.toContain("E_ITEM_BOUND");
    expect(crashErrs.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    const afterCrash = readItem(record, "ru-fresh-crash");
    expect(afterCrash.leases.length).toBe(2);
    expect(afterCrash.open).toBeNull();
    expect(afterCrash.committed_micros).toBe(444 + 574);

    // 2. Unit-build failure after passing preflight leaves --out/units without run.json: --resume still recovers run_id
    mkdirSync(join(out, "units"), { recursive: true });
    expect(existsSync(join(out, "run.json"))).toBe(false);
    const unitErrs: string[] = [];
    const unitCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-fresh-crash", spendCap: "100", extra: ["--resume"] }),
      { out: () => {}, err: (s) => unitErrs.push(s) },
      env,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async (input) => (String(input).includes("anthropic.com") ? okAnthropic(101, 2) : okOpenAiResponses(50, 3)),
      },
    );
    expect(unitCode).toBe(2);
    expect(unitErrs.join("\n")).not.toContain("E_ITEM_BOUND");
    expect(unitErrs.join("\n")).not.toContain("E_PROVIDER_PREFLIGHT");
    expect(readItem(record, "ru-fresh-crash").leases.length).toBe(3);

    // 3. Once dockerRig starts (deleting pending-run.json), deleting --out and launching fresh at the same path MUST fail E_ITEM_BOUND
    removeTree(out);
    removeTree(pendingRunMarkerPath(env, out, "ru-fresh-crash", null));
    let hijackCalls = 0;
    const hijackErrs: string[] = [];
    const hijackCode = await reviewUnitsMain(
      stackArgs({ record, ledger, out, item: "ru-fresh-crash", spendCap: "100" }),
      { out: () => {}, err: (s) => hijackErrs.push(s) },
      env,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          hijackCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(hijackCode).toBe(2);
    expect(hijackCalls).toBe(0);
    expect(hijackErrs.join("\n")).toMatch(/^E_ITEM_BOUND /);
  });

  test("CAP_STOP on target 1 stops the metered probe loop immediately without sending a cheaper second target", async () => {
    const dir = tmp("gse-ru-pf-cap-failfast-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "ru-cap-ff-1", max_turns: 60, session_kind: null, voice: false }) + "\n");
    recordApproval(record, { action: "init", item: "ru-cap-ff", cap_micros: 100_000_000, quotes: [QUOTE], admission: "warn" });

    // Leave exactly 700 micros: claude-opus-5-5 reserves 972 (> 700 -> CAP_STOP), while particle-1 reserves < 100 (< 700).
    // failFast=true must stop on CAP_STOP and never send particle-1.
    const local = LocalLedger.open(ledger);
    const seed = openLease(record, local, { item: "ru-cap-ff", run_id: "ru-cap-ff-1", amount_micros: 99_999_300 });
    const r = await local.reserve({
      idempotency_key: "seed-ff:1",
      lease_id: seed.lease_id,
      cell: { run_id: "ru-cap-ff-1", model: "claude-opus-5-5", arm: "seed", task: "seed", trial: 1, attempt: 1, meter_id: "seed-ff" },
      max_micros: 99_999_300,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      await local.settle(r.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 99_999_300,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    settleLease(record, local, seed.lease_id);
    local.close();

    let calls = 0;
    const errs: string[] = [];
    const code = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "particle-ai/particle-1",
        "--no-voice",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--ledger",
        ledger,
        "--item",
        "ru-cap-ff",
        "--spend-cap",
        "100",
        "--out",
        out,
        "--resume",
      ],
      { out: () => {}, err: (s) => errs.push(s) },
      stubEnv(join(dir, "state")),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          calls += 1;
          return okAnthropic();
        },
      },
    );
    expect(code).toBe(2);
    expect(calls).toBe(0);
    expect(errs.join("\n")).toMatch(/^CAP_STOP /);
    expect(readItem(record, "ru-cap-ff").committed_micros).toBe(99_999_300);
  });

  test("recoverFreshPreflightRunId matches cellRunId's dash separator for --cell-items and refuses mismatched cells or rival --out", () => {
    const dir = tmp("gse-ru-pf-cell-recover-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    const env = stubEnv(join(dir, "state"));
    const parentRunId = "review-units-20261213-cell01";
    const cellId = "gstack-opus";
    recordApproval(record, { action: "init", item: "cell-a", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });
    const local = LocalLedger.open(ledger);
    const opened = openLease(record, local, {
      item: "cell-a",
      run_id: cellRunId(parentRunId, cellId),
      amount_micros: 120_000_000,
      holder: { dir: out, nonce: "cell-nonce" },
    });
    settleLease(record, local, opened.lease_id);
    local.close();

    const stDir = preflightStateDir(env, out);
    mkdirSync(stDir, { recursive: true });
    writeFileSync(
      pendingRunMarkerPath(env, out, "cell-a", cellId),
      JSON.stringify({ schema: 1, run_id: parentRunId, out, item: "cell-a", cell_id: cellId, machine_id: machineId(), created_at: new Date().toISOString() }) + "\n",
    );

    expect(recoverFreshPreflightRunId(record, "cell-a", out, env, cellId)).toBe(parentRunId);
    expect(recoverFreshPreflightRunId(record, "cell-a", out, env, "none-opus")).toBeNull();
    expect(recoverFreshPreflightRunId(record, "cell-a", join(dir, "rival-out"), env, cellId)).toBeNull();
  });

  test("retrying a caller --lease after a preflight CAP_STOP returns CAP_STOP_EXIT (10) with zero upstream sends", async () => {
    const dir = tmp("gse-ru-pf-lease-stop-retry-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    recordApproval(record, { action: "init", item: "ru-held-stop", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });
    const local = LocalLedger.open(ledger);
    const held = openLease(record, local, { item: "ru-held-stop", run_id: "caller-stop-1", amount_micros: 120_000_000 });
    const seed = await local.reserve({
      idempotency_key: "seed-held:1",
      lease_id: held.lease_id,
      cell: { run_id: "caller-stop-1", model: "claude-opus-5-5", arm: "seed", task: "seed", trial: 1, attempt: 1, meter_id: "seed-held" },
      max_micros: 119_998_500,
    });
    expect(seed.ok).toBe(true);
    if (seed.ok) {
      await local.settle(seed.reservation.reservation_id, {
        kind: "spent",
        spent_micros: 119_998_500,
        usage: { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
    }
    local.close();

    const env = stubEnv(join(dir, "state"));
    const leaseArgs = [
      "--suite",
      "gsta167-14pr",
      "--units",
      "3593",
      "--arms",
      "none",
      "gstack=garrytan/gstack@" + "a".repeat(40),
      "--models",
      "claude-opus-5-5",
      "--source",
      "garrytan/gstack=/nowhere",
      "--record",
      record,
      "--ledger",
      ledger,
      "--lease",
      held.lease_id,
      "--out",
      out,
    ];
    let firstCalls = 0;
    const errs1: string[] = [];
    const code1 = await reviewUnitsMain(
      leaseArgs,
      { out: () => {}, err: (s) => errs1.push(s) },
      env,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          firstCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(code1).toBe(10);
    expect(firstCalls).toBe(1);
    expect(errs1.join("\n")).toMatch(/^CAP_STOP /);

    let retryCalls = 0;
    const errs2: string[] = [];
    const code2 = await reviewUnitsMain(
      leaseArgs,
      { out: () => {}, err: (s) => errs2.push(s) },
      env,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          retryCalls += 1;
          return okAnthropic();
        },
      },
    );
    expect(code2).toBe(10);
    expect(retryCalls).toBe(0);
    expect(errs2.join("\n")).toMatch(/^CAP_STOP /);
  });

  test("wrong --ledger during crash recovery preserves preflight-recovery.json so retry with the real ledger still settles", async () => {
    const dir = tmp("gse-ru-pf-wrong-ledger-");
    const record = join(dir, "record");
    const realLedger = join(dir, "real.sqlite");
    const wrongLedger = join(dir, "wrong.sqlite");
    const out = join(dir, "out");
    mkdirSync(join(out, "proxy"), { recursive: true });
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: "wl-run-1", max_turns: 60, session_kind: null, voice: false }) + "\n");
    recordApproval(record, { action: "init", item: "ru-wl", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });

    const local = LocalLedger.open(realLedger);
    const opened = openLease(record, local, { item: "ru-wl", run_id: "wl-run-1", amount_micros: 120_000_000, holder: { dir: out, nonce: "wl" } });
    local.close();

    const recoveryFile = join(out, "preflight-recovery.json");
    writeFileSync(
      recoveryFile,
      JSON.stringify({ schema: 1, lease_id: opened.lease_id, journal: join(out, "proxy", "preflight-journal.ndjson"), owned_lease: true, created_at: new Date().toISOString() }) + "\n",
    );

    const env = stubEnv(join(dir, "state"));
    const wrongErrs: string[] = [];
    const wrongCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--no-voice",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--ledger",
        wrongLedger,
        "--item",
        "ru-wl",
        "--spend-cap",
        "120",
        "--out",
        out,
        "--resume",
      ],
      { out: () => {}, err: (s) => wrongErrs.push(s) },
      env,
      { preflightSelftest: mockOkSelftest, preflightFetch: async () => okAnthropic() },
    );
    expect(wrongCode).toBe(2);
    expect(existsSync(recoveryFile)).toBe(true);

    const okCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--no-voice",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--ledger",
        realLedger,
        "--item",
        "ru-wl",
        "--spend-cap",
        "120",
        "--out",
        out,
        "--resume",
      ],
      { out: () => {}, err: () => {} },
      env,
      { preflightSelftest: mockOkSelftest, preflightFetch: async () => okAnthropic() },
    );
    expect(okCode).toBe(2);
    expect(existsSync(recoveryFile)).toBe(false);
    expect(readItem(record, "ru-wl").open).toBeNull();
  });

  test("failed fresh preflight on item A then item B at the same absent --out recovers item B cleanly without E_ITEM_BOUND", async () => {
    const dir = tmp("gse-ru-pf-multi-item-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const out = join(dir, "out");
    recordApproval(record, { action: "init", item: "item-a", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });
    recordApproval(record, { action: "init", item: "item-b", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });
    const env = stubEnv(join(dir, "state"));

    const failOnSecond = async (input: string | URL | Request) => {
      if (String(input).includes("anthropic.com")) return okAnthropic();
      return new Response(JSON.stringify({ error: { message: "quota" } }), { status: 402, headers: { "content-type": "application/json" } });
    };
    const base = (itemName: string) => stackArgs({ record, ledger, out, item: itemName, spendCap: "120" });

    expect(await reviewUnitsMain(base("item-a"), { out: () => {}, err: () => {} }, env, { preflightSelftest: mockOkSelftest, preflightFetch: failOnSecond })).toBe(2);
    expect(existsSync(out)).toBe(false);

    expect(await reviewUnitsMain(base("item-b"), { out: () => {}, err: () => {} }, env, { preflightSelftest: mockOkSelftest, preflightFetch: failOnSecond })).toBe(2);
    expect(existsSync(out)).toBe(false);
    const bRunId = readItem(record, "item-b").run_id;
    expect(bRunId).toBeTruthy();

    const errsRetry: string[] = [];
    const retryCode = await reviewUnitsMain(base("item-b"), { out: () => {}, err: (s) => errsRetry.push(s) }, env, {
      preflightSelftest: mockOkSelftest,
      preflightFetch: async (input: string | URL | Request) => (String(input).includes("anthropic.com") ? okAnthropic() : okOpenAiResponses()),
    });
    expect(retryCode).toBe(2);
    expect(errsRetry.join("\n")).not.toContain("E_ITEM_BOUND");
    expect(readItem(record, "item-b").run_id).toBe(bRunId);
  });

  test("symlinked --out and different XDG_STATE_HOME still share the physical startup flock and refuse overlap with E_LEASE_UNSETTLED", async () => {
    const dir = tmp("gse-ru-pf-sym-lock-");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const realOut = join(dir, "real-out");
    const linkOut = join(dir, "link-out");
    mkdirSync(realOut, { recursive: true });
    symlinkSync(realOut, linkOut);
    writeFileSync(join(realOut, "run.json"), JSON.stringify({ run_id: "sym-run-1", max_turns: 60, session_kind: null, voice: false }) + "\n");
    recordApproval(record, { action: "init", item: "ru-sym", cap_micros: 120_000_000, quotes: [QUOTE], admission: "warn" });

    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let enteredFirst!: () => void;
    const atFirst = new Promise<void>((r) => {
      enteredFirst = r;
    });

    const argsFor = (targetOut: string) => [
      "--suite",
      "gsta167-14pr",
      "--units",
      "3593",
      "--arms",
      "none",
      "--models",
      "claude-opus-5-5",
      "--no-voice",
      "--source",
      "garrytan/gstack=/nowhere",
      "--record",
      record,
      "--ledger",
      ledger,
      "--item",
      "ru-sym",
      "--spend-cap",
      "120",
      "--out",
      targetOut,
      "--resume",
    ];

    const p1 = reviewUnitsMain(argsFor(realOut), { out: () => {}, err: () => {} }, stubEnv(join(dir, "state-1")), {
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => {
        enteredFirst();
        await holdFirst;
        return okAnthropic();
      },
    });
    await atFirst;

    const errs2: string[] = [];
    const code2 = await reviewUnitsMain(argsFor(linkOut), { out: () => {}, err: (s) => errs2.push(s) }, stubEnv(join(dir, "state-2")), {
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => okAnthropic(),
    });
    releaseFirst();
    await p1;

    expect(code2).toBe(2);
    expect(errs2.join("\n")).toMatch(/^E_LEASE_UNSETTLED /);
  });
});
