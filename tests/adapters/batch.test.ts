// Keyless tests for the batch judge path (src/adapters/batch.ts) and its ledger leases (src/runner/spend.ts) against fake
// Anthropic Message Batches and OpenAI Batch API servers on localhost: the worst-case reservation over the lease's 30-hour
// life, journal lines at submit and download, settlement from the result file's usage at the batch price, late results
// through reconcileLate, an unfinished batch at its whole reservation (never zero), and the batch-to-live fallback that
// cancels first and fits the live retry inside the same cap.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchError, batchJudgeRequest, batchWorstMicros, createBatchClient, type BatchProvider, type BatchRequest } from "../../src/adapters/batch.ts";
import { ledgerStatus, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { CHAT_PRICES } from "../../src/runner/pricing/prices.ts";
import { appendBatchLine, batchFigures, batchLines, CAP_STOP_EXIT, createSpend, LONG_LEASE_TTL_MS, type SpendLease } from "../../src/runner/spend.ts";

const KEY = "test-only-" + crypto.randomUUID();
const DOLLAR = 1_000_000;
const HOUR = 3600 * 1000;
const T0 = new Date("2026-11-29T12:00:00Z");
const quote = { words: "(paraphrase) approve the judge batch at $5", by: "Captain", source: "test" };
const dirs: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];
afterAll(() => {
  servers.forEach((s) => s.stop(true));
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

interface FakeBatch {
  status: string;
  requests: unknown[];
  results?: string;
  errors?: string;
  counts?: { total: number; completed: number; failed: number };
}

/** A fake provider batch API: it records each call and its auth, and the test ends batches with result lines. */
function fakeProvider(provider: BatchProvider) {
  const batches = new Map<string, FakeBatch>();
  const files = new Map<string, string>();
  const calls: { method: string; path: string; auth: string | null }[] = [];
  const state: { createStatus: number; uploadStatus: number; hold: Promise<unknown> | null; uploadHold: Promise<unknown> | null } = { createStatus: 0, uploadStatus: 0, hold: null, uploadHold: null };
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      calls.push({ method: req.method, path, auth: provider === "anthropic" ? req.headers.get("x-api-key") : req.headers.get("authorization") });
      if (state.hold && req.method === "POST" && (path === "/v1/messages/batches" || path === "/v1/batches")) await state.hold;
      if (state.createStatus && req.method === "POST" && (path === "/v1/messages/batches" || path === "/v1/batches")) return Response.json({ error: { type: "invalid_request_error", message: "contains " + KEY } }, { status: state.createStatus });
      if (provider === "anthropic") {
        if (req.method === "POST" && path === "/v1/messages/batches") {
          const id = "msgbatch_" + ++n;
          batches.set(id, { status: "in_progress", requests: ((await req.json()) as { requests: unknown[] }).requests });
          return Response.json({ id, processing_status: "in_progress" });
        }
        const m = /^\/v1\/messages\/batches\/([^/]+)(\/cancel|\/results)?$/.exec(path);
        const b = m && batches.get(m[1]!);
        if (!b) return Response.json({ error: { type: "not_found_error" } }, { status: 404 });
        if (m![2] === "/cancel") {
          b.status = "canceling";
          return Response.json({ id: m![1], processing_status: "canceling" });
        }
        if (m![2] === "/results") return new Response(b.results ?? "");
        return Response.json({ id: m![1], processing_status: b.status === "ended" ? "ended" : b.status, results_url: b.status === "ended" && b.results !== undefined ? url.origin + path + "/results" : null });
      }
      if (state.uploadHold && req.method === "POST" && path === "/v1/files") await state.uploadHold;
      if (state.uploadStatus && req.method === "POST" && path === "/v1/files") return Response.json({ error: { type: "server_error" } }, { status: state.uploadStatus });
      if (req.method === "POST" && path === "/v1/files") {
        const form = await req.formData();
        const id = "file-" + ++n;
        files.set(id, await (form.get("file") as Blob).text());
        return Response.json({ id, purpose: form.get("purpose") });
      }
      if (req.method === "POST" && path === "/v1/batches") {
        const body = (await req.json()) as { input_file_id: string; endpoint: string; completion_window: string };
        const id = "batch_" + ++n;
        batches.set(id, { status: "validating", requests: (files.get(body.input_file_id) ?? "").trim().split("\n").map((l) => JSON.parse(l)) });
        return Response.json({ id, status: "validating", endpoint: body.endpoint, completion_window: body.completion_window });
      }
      const fm = /^\/v1\/files\/([^/]+)\/content$/.exec(path);
      if (fm) return files.has(fm[1]!) ? new Response(files.get(fm[1]!)) : Response.json({}, { status: 404 });
      const bm = /^\/v1\/batches\/([^/]+)(\/cancel)?$/.exec(path);
      const b = bm && batches.get(bm[1]!);
      if (!b) return Response.json({ error: { type: "not_found" } }, { status: 404 });
      if (bm![2]) {
        b.status = "cancelling";
        return Response.json({ id: bm![1], status: "cancelling" });
      }
      let output_file_id: string | null = null;
      let error_file_id: string | null = null;
      if (b.results !== undefined) files.set((output_file_id = "file-out-" + bm![1]), b.results);
      if (b.errors !== undefined) files.set((error_file_id = "file-err-" + bm![1]), b.errors);
      return Response.json({ id: bm![1], status: b.status, output_file_id, error_file_id, ...(b.counts ? { request_counts: b.counts } : {}) });
    },
  });
  servers.push(server);
  const only = () => [...batches.values()].at(-1)!;
  return {
    url: server.url.origin,
    calls,
    state,
    batches,
    /** Ends the latest batch with these result lines (and error lines), or with no result file when results is undefined. */
    end(status: string, results?: string[], errors?: string[]) {
      const b = only();
      b.status = status;
      if (results) b.results = results.map((l) => l + "\n").join("");
      if (errors) b.errors = errors.map((l) => l + "\n").join("");
    },
    latest: only,
  };
}

function setup(cap = 5 * DOLLAR) {
  const dir = mkdtempSync(join(tmpdir(), "batch-"));
  dirs.push(dir);
  const record = join(dir, "record");
  recordApproval(record, { action: "init", item: "judge-a", cap_micros: cap, quotes: [quote], admission: "warn" });
  const local = LocalLedger.open(join(dir, "machine.sqlite"));
  const clock = { now: T0 };
  const spend = createSpend({ record, local, run_id: "judge-a", requireAdmission: () => null, now: () => clock.now });
  const journal = join(dir, "batch.jsonl");
  const at = (ms: number) => (clock.now = new Date(T0.getTime() + ms));
  return { dir, record, local, spend, journal, clock, at };
}

const admitted = (r: ReturnType<ReturnType<typeof createSpend>["admit"]>): SpendLease => {
  if (!r.ok) throw new Error(r.code + " " + r.message);
  return r.lease;
};

/** A caller's deliver that keeps nothing, for tests that read the answers download returns. */
const keep = () => {};

const PROMPT = "Rubric: label the output PASS or FAIL.\n\nOutput: the patch adds a null check.";
const opus = (id: string) => batchJudgeRequest("anthropic/claude-opus-5-5", id, PROMPT, 512, "medium").request;
const astra = (id: string) => batchJudgeRequest("openai/gpt-6.2-astra", id, PROMPT, 512, "medium").request;
const anthropicLine = (id: string, text: string, usage: object) => JSON.stringify({ custom_id: id, result: { type: "succeeded", message: { id: "msg_" + id, type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage } } });
const openaiLine = (id: string, text: string, usage: object) => JSON.stringify({ id: "r_" + id, custom_id: id, response: { status_code: 200, body: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage } }, error: null });

/** Admits a batch lease sized for these requests over the 30-hour life from now. */
function batchLease(s: ReturnType<typeof setup>, provider: BatchProvider, requests: BatchRequest[], extra = 0): SpendLease {
  const worst = batchWorstMicros(provider, requests, s.clock.now.toISOString(), new Date(s.clock.now.getTime() + LONG_LEASE_TTL_MS).toISOString());
  return admitted(s.spend.admit("judge-a", worst.total + extra, { kind: "batch", journal: s.journal }));
}

describe("batch requests and their worst case", () => {
  test("a panel model's judge request: Anthropic and OpenAI batch, OpenRouter models are refused (no batch API)", () => {
    expect(batchJudgeRequest("anthropic/claude-opus-5-5", "a", PROMPT, 512, "medium")).toMatchObject({ provider: "anthropic", request: { custom_id: "a", body: { model: "claude-opus-5-5", max_tokens: 512 } } });
    expect(batchJudgeRequest("openai/gpt-6.2-astra", "a", PROMPT, 512, "medium")).toMatchObject({ provider: "openai", request: { body: { model: "gpt-6.2-astra", max_output_tokens: 512 } } });
    expect(() => batchJudgeRequest("google/gemini-4-carbon", "a", PROMPT, 512, "medium")).toThrow(/E_BATCH_REQUEST.*no batch API/);
  });

  test("the worst case is every request at its input bound and full output cap at the batch rate, half the live one", () => {
    const w = batchWorstMicros("anthropic", [opus("a"), opus("b")], T0.toISOString(), new Date(T0.getTime() + 30 * HOUR).toISOString());
    const inputTokens = Buffer.byteLength(JSON.stringify(opus("a").body)) + 64;
    expect(w.requests[0]).toEqual({ custom_id: "a", model: "anthropic:claude-opus-5-5", worst_micros: inputTokens * 2 + 512 * 10 });
    expect(w.total).toBe(2 * (inputTokens * 2 + 512 * 10));
  });

  test("refused before anything is sent: no output cap, streaming, a repeated or malformed id, an empty batch, a model with no batch row", () => {
    const end = new Date(T0.getTime() + 30 * HOUR).toISOString();
    const go = (reqs: BatchRequest[], p: BatchProvider = "anthropic") => () => batchWorstMicros(p, reqs, T0.toISOString(), end);
    const { max_tokens: _m, ...noCap } = opus("a").body;
    expect(go([{ custom_id: "a", body: noCap }])).toThrow(/E_BATCH_REQUEST.*max_tokens/);
    expect(go([{ custom_id: "a", body: { ...opus("a").body, stream: true } }])).toThrow(/stream/);
    expect(go([opus("a"), opus("a")])).toThrow(/custom_id/);
    expect(go([{ ...opus("x"), custom_id: "has space" }])).toThrow(/custom_id/);
    expect(go([])).toThrow(/1 to 100000/);
    expect(go([{ custom_id: "a", body: { model: "gpt-5.5", input: "x", max_output_tokens: 10 } }], "openai")).toThrow(/no batch rate/);
  });

  test("a price step-up scheduled inside the lease's life is reserved at the higher rate; settlement stays at the rate in force at submit", () => {
    CHAT_PRICES["anthropic:test-batch-dated"] = { input: 2, output: 10, batch: { input: 1, output: 5 }, schedule: [{ from: "2026-11-30T00:00:00Z", price: { input: 6, output: 30, batch: { input: 3, output: 15 } } }] };
    try {
      const req = { custom_id: "a", body: { model: "test-batch-dated", max_tokens: 100, messages: [{ role: "user", content: "x" }] } };
      const bound = Buffer.byteLength(JSON.stringify(req.body)) + 64;
      const across = batchWorstMicros("anthropic", [req], T0.toISOString(), new Date(T0.getTime() + 30 * HOUR).toISOString());
      const before = batchWorstMicros("anthropic", [req], T0.toISOString(), new Date(T0.getTime() + 11 * HOUR).toISOString());
      expect(across.total).toBe(bound * 3 + 100 * 15);
      expect(before.total).toBe(bound * 1 + 100 * 5);
    } finally {
      delete CHAT_PRICES["anthropic:test-batch-dated"];
    }
  });
});

describe("Anthropic Message Batches", () => {
  test("submit journals before it sends, the lease lives 30 hours, and download settles at the result file's usage at the batch price", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const reqs = [opus("item-1"), opus("item-2"), opus("item-3")];
    const lease = batchLease(s, "anthropic", reqs);
    expect(Date.parse(lease.expires_at) - T0.getTime()).toBe(30 * HOUR);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const sent = await client.submit(lease, reqs);
    expect(sent.provider_batch_id).toBe("msgbatch_1");
    expect(fake.latest().requests).toEqual(reqs.map((r) => ({ custom_id: r.custom_id, params: r.body })));
    expect(batchFigures(s.journal, lease.lease_id)).toMatchObject({ batches: 1, pending: [sent.batch_id] });
    s.at(2 * HOUR);
    expect(await client.download(lease, sent.batch_id, keep)).toEqual({ state: "running" });
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    fake.end("ended", [anthropicLine("item-1", "PASS", { input_tokens: 1000, output_tokens: 200 }), JSON.stringify({ custom_id: "item-2", result: { type: "errored", error: { type: "invalid_request" } } }), anthropicLine("item-3", "FAIL", { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 50 })]);
    s.at(6 * HOUR);
    const d = await client.download(lease, sent.batch_id, keep);
    if (d.state !== "ended") throw new Error("not ended");
    expect(d.answers.map((a) => [a.custom_id, a.status, a.text, a.charged_micros])).toEqual([
      ["item-1", "succeeded", "PASS", 1000 * 2 + 200 * 10],
      ["item-2", "errored", "", 0],
      ["item-3", "succeeded", "FAIL", 400 * 2 + 600 * 0.1 + 50 * 10],
    ]);
    expect(d.answers[0]!.stop).toMatchObject({ class: "natural" });
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { how: "settled", spent_micros: 4000 + 1360, unknown_micros: 0, usage: { input: 1400, output: 250, cache_read: 600 } } });
    const lines = readFileSync(s.journal, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.event + ":" + (l.batch_id === "*" ? "*" : "b"))).toEqual(["submit:b", "sent:b", "cancel:*", "download:b"]);
    expect(lines[0]).toMatchObject({ provider: "anthropic", reserved_micros: lease.reserved_micros, at: T0.toISOString() });
    expect(readFileSync(s.journal, "utf8")).not.toContain(KEY);
    expect(fake.calls.every((c) => c.auth === KEY)).toBe(true);
  });

  test("a request the results leave out counts at its worst case; a request the results did not send is refused", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const reqs = [opus("a"), opus("b")];
    const lease = batchLease(s, "anthropic", reqs);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, reqs);
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    const d = await client.download(lease, batch_id, keep);
    const submitted = JSON.parse(readFileSync(s.journal, "utf8").split("\n")[0]!);
    expect(d.state === "ended" && d.answers[1]).toMatchObject({ custom_id: "b", status: "missing", charged_micros: submitted.requests[1].worst_micros });
    const s2 = setup();
    const lease2 = batchLease(s2, "anthropic", reqs);
    const client2 = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s2.journal, now: () => s2.clock.now });
    const two = await client2.submit(lease2, reqs);
    fake.end("ended", [anthropicLine("zzz", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    await expect(client2.download(lease2, two.batch_id, keep)).rejects.toThrow(/E_BATCH_RESULT/);
    expect(batchFigures(s2.journal, lease2.lease_id).pending).toEqual([two.batch_id]);
  });

  test("a settled lease takes no new batch, even with reservation and time left: settle stops its submits first", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a"), opus("b")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    await client.download(lease, batch_id, keep);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 30 } });
    const calls = fake.calls.length;
    await expect(client.submit(lease, [opus("b")])).rejects.toThrow(/E_BATCH_LEASE.*cancel line/);
    expect(fake.calls.length).toBe(calls);
  });

  test("a settle before any submit stops nothing: the lease stays open and can still take its batch", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING", message: expect.stringContaining("can still submit") });
    expect(await client.submit(lease, [opus("a")])).toMatchObject({ provider_batch_id: "msgbatch_1" });
  });

  test("a batch whose client died between its submit and sent lines is ended as send_unknown once the lease expires, at its whole reservation", () => {
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    appendBatchLine(s.journal, { lease_id: lease.lease_id, batch_id: "lb_dead", event: "submit", at: T0.toISOString(), provider: "anthropic", reserved_micros: lease.reserved_micros, requests: [] });
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    s.at(LONG_LEASE_TTL_MS + 1);
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: lease.reserved_micros } });
    expect(batchLines(s.journal, lease.lease_id).filter((l) => l.event === "ended")).toEqual([expect.objectContaining({ batch_id: "lb_dead", state: "send_unknown" })]);
  });

  test("two overlapping downloads of one batch write one line, and the lease still reads and settles", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    const both = await Promise.allSettled([client.download(lease, batch_id, keep), client.download(lease, batch_id, keep)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toContain("E_BATCH_LEASE");
    expect(batchLines(s.journal, lease.lease_id).filter((l) => l.event === "download")).toHaveLength(1);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 30 } });
  });

  test("a torn last journal line recorded no act: readers skip it, and a submit that runs into it fails closed before sending", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    appendFileSync(s.journal, JSON.stringify({ lease_id: lease.lease_id, batch_id: "lb_torn", event: "submit" }).slice(0, 30));
    expect(batchFigures(s.journal, lease.lease_id).batches).toBe(0);
    await expect(client.submit(lease, [opus("a")])).rejects.toMatchObject({ code: "E_SPEND_JOURNAL" });
    expect(fake.calls).toEqual([]);
  });

  test("two processes appending to one journal at once lose no complete line", async () => {
    const s = setup();
    const spend = join(import.meta.dir, "../../src/runner/spend.ts");
    const writer = (lease: string, n: number, size: number) =>
      Bun.spawn(["bun", "-e", "const { appendBatchLine } = await import(" + JSON.stringify(spend) + "); for (let i = 0; i < " + n + "; i++) appendBatchLine(" + JSON.stringify(s.journal) + ", { lease_id: " + JSON.stringify(lease) + ", batch_id: 'b' + i, event: 'submit', at: new Date().toISOString(), requests: Array.from({ length: " + size + " }, (_, k) => ({ custom_id: 'c' + k, model: 'm', worst_micros: 1 })) });"]);
    const both = [writer("big", 100, 2000), writer("small", 1000, 0)];
    expect(await Promise.all(both.map((p) => p.exited))).toEqual([0, 0]);
    expect([batchLines(s.journal, "big").length, batchLines(s.journal, "small").length]).toEqual([100, 1000]);
  }, 60_000);

  test("a settle that lands between a submit's checks stops the batch before it is sent, and the batch closes at zero", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    let reads = 0;
    const client = createBatchClient({
      provider: "anthropic",
      baseUrl: fake.url,
      apiKey: KEY,
      journal: s.journal,
      now: () => {
        if (++reads === 2) appendFileSync(s.journal, JSON.stringify({ lease_id: lease.lease_id, batch_id: "*", event: "cancel", at: T0.toISOString() }) + "\n");
        return s.clock.now;
      },
    });
    await expect(client.submit(lease, [opus("a")])).rejects.toThrow(/E_BATCH_LEASE.*nothing was sent/);
    expect(fake.calls).toEqual([]);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 0 } });
  });

  test("a batch beyond what the lease's reservation has left after its earlier batches is refused before any line", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    await client.submit(lease, [opus("a")]);
    await expect(client.submit(lease, [opus("b")])).rejects.toThrow(/E_BATCH_RESERVE/);
    expect(batchFigures(s.journal, lease.lease_id).batches).toBe(1);
  });

  test("a lease with under 24 hours left takes no batch, and a proxy lease is never a batch lease", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    s.at(6 * HOUR + 1);
    await expect(client.submit(lease, [opus("a")])).rejects.toThrow(/E_BATCH_LEASE.*24-hour/);
    await expect(client.submit({ ...lease, route: { kind: "proxy" } }, [opus("a")])).rejects.toThrow(/E_BATCH_LEASE/);
    expect(fake.calls).toEqual([]);
  });

  test("a create the provider refuses with a 4xx ends at $0; any other failed create holds the whole reservation until reconciled", async () => {
    const fake = fakeProvider("anthropic");
    fake.state.createStatus = 400;
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const err = (await client.submit(lease, [opus("a")]).then(() => null, (e: unknown) => e)) as BatchError;
    expect(err).toBeInstanceOf(BatchError);
    expect([err.code, err.message.includes(KEY)]).toEqual(["E_BATCH_HTTP", false]);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 0 } });
    fake.state.createStatus = 503;
    const s2 = setup();
    const lease2 = batchLease(s2, "anthropic", [opus("a")]);
    const client2 = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s2.journal, now: () => s2.clock.now });
    await expect(client2.submit(lease2, [opus("a")])).rejects.toThrow(/stays held/);
    expect(s2.spend.settle(lease2)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    s2.at(LONG_LEASE_TTL_MS + 1000);
    expect(s2.spend.reconcileLate(lease2, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: lease2.reserved_micros } });
  });

  test("a results URL on another host is refused, so the key never leaves for it", async () => {
    const elsewhere = fakeProvider("anthropic");
    const api = Bun.serve({ port: 0, fetch: (req) => Response.json(req.method === "POST" ? { id: "msgbatch_9", processing_status: "in_progress" } : { id: "msgbatch_9", processing_status: "ended", results_url: elsewhere.url + "/v1/messages/batches/msgbatch_9/results" }) });
    servers.push(api);
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: api.url.origin, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    await expect(client.download(lease, batch_id, keep)).rejects.toThrow(/E_BATCH_RESULT.*API host/);
    expect(elsewhere.calls).toEqual([]);
  });
});

describe("OpenAI Batch API", () => {
  test("submit uploads a JSONL file and creates a 24h batch on /v1/responses; download reads the output and error files", async () => {
    const fake = fakeProvider("openai");
    const s = setup();
    const reqs = [astra("x1"), astra("x2")];
    const lease = batchLease(s, "openai", reqs);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const sent = await client.submit(lease, reqs);
    expect(fake.latest().requests).toEqual(reqs.map((r) => ({ custom_id: r.custom_id, method: "POST", url: "/v1/responses", body: r.body })));
    expect(fake.calls.map((c) => c.method + " " + c.path)).toEqual(["POST /v1/files", "POST /v1/batches"]);
    expect(fake.calls.every((c) => c.auth === "Bearer " + KEY)).toBe(true);
    fake.end("completed", [openaiLine("x1", "PASS", { input_tokens: 1000, output_tokens: 300, input_tokens_details: { cached_tokens: 200 }, output_tokens_details: { reasoning_tokens: 100 } })], [JSON.stringify({ id: "r_x2", custom_id: "x2", response: null, error: { code: "server_error" } })]);
    const d = await client.download(lease, sent.batch_id, keep);
    expect(d.state === "ended" && d.answers.map((a) => [a.custom_id, a.status, a.text, a.charged_micros])).toEqual([
      ["x1", "succeeded", "PASS", 800 * 4 + 200 * 0.2 + 300 * 20],
      ["x2", "errored", "", 0],
    ]);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 9240, usage: { input: 800, output: 200, reasoning: 100, cache_read: 200 } } });
  });

  test("a failed file upload creates no batch: it ends at $0 and frees its share of the reservation for a retry", async () => {
    const fake = fakeProvider("openai");
    fake.state.uploadStatus = 503;
    const s = setup();
    const lease = batchLease(s, "openai", [astra("x1")]);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    await expect(client.submit(lease, [astra("x1")])).rejects.toThrow(/E_BATCH_HTTP.*no batch was created/);
    expect(fake.calls.map((c) => c.path)).toEqual(["/v1/files"]);
    fake.state.uploadStatus = 0;
    expect(await client.submit(lease, [astra("x1")])).toMatchObject({ provider_batch_id: expect.stringMatching(/^batch_/) });
    expect(batchFigures(s.journal, lease.lease_id)).toMatchObject({ batches: 2, no_result: [] });
  });

  test("a batch that expired with no output file settles at its whole reservation as unknown, never zero", async () => {
    const fake = fakeProvider("openai");
    const s = setup();
    const lease = batchLease(s, "openai", [astra("x1")]);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [astra("x1")]);
    fake.end("expired");
    s.at(25 * HOUR);
    expect(await client.download(lease, batch_id, keep)).toMatchObject({ state: "ended", provider_status: "expired", answers: [] });
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    expect(ledgerStatus(s.record, "judge-a")[0]!.committed_micros).toBe(lease.reserved_micros);
    s.at(LONG_LEASE_TTL_MS + 1);
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: lease.reserved_micros } });
  });

  test("results that arrive after the lease closed for settle are recorded the same way and close through reconcileLate at their real spend", async () => {
    const fake = fakeProvider("openai");
    const s = setup();
    const lease = batchLease(s, "openai", [astra("x1")]);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [astra("x1")]);
    s.at(LONG_LEASE_TTL_MS + HOUR);
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
    fake.end("completed", [openaiLine("x1", "PASS", { input_tokens: 100, output_tokens: 10 })]);
    await client.download(lease, batch_id, keep);
    expect(s.spend.settle(lease)).toMatchObject({ ok: false, code: "E_SPEND_LATE" });
    expect(s.spend.reconcileLate(lease, [quote])).toMatchObject({ ok: true, close: { how: "reconciled", spent_micros: 100 * 4 + 10 * 20, source: s.journal } });
    await expect(client.download(lease, batch_id, keep)).rejects.toThrow(/already has a download/);
  });
});

describe("batch-to-live fallback (decision E1)", () => {
  test("a live retry is refused until every batch is cancelled; then it fits beside the held batch inside the same cap, or is a cap stop", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup(DOLLAR);
    const reqs = [opus("a"), opus("b")];
    const lease = batchLease(s, "anthropic", reqs, 600_000 - batchWorstMicros("anthropic", reqs, T0.toISOString(), new Date(T0.getTime() + 30 * HOUR).toISOString()).total);
    expect(lease.reserved_micros).toBe(600_000);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, reqs);
    expect(s.spend.admitBeside(lease, 100_000)).toMatchObject({ ok: false, code: "E_BATCH_FALLBACK", exit: 2 });
    expect(s.spend.admit("judge-a", 100_000)).toMatchObject({ ok: false, code: "E_LEASE_UNSETTLED" });
    s.at(6 * HOUR);
    expect(await client.cancelAll(lease)).toEqual([batch_id]);
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/messages/batches/msgbatch_1/cancel" });
    await expect(client.submit(lease, [opus("c")])).rejects.toThrow(/E_BATCH_LEASE.*cancel line/);
    expect(s.spend.admitBeside(lease, 400_001)).toMatchObject({ ok: false, code: "CAP_STOP", exit: CAP_STOP_EXIT });
    const live = s.spend.admitBeside(lease, 400_000);
    if (!live.ok) throw new Error(live.message);
    expect(live.lease.route).toEqual({ kind: "proxy" });
    expect(ledgerStatus(s.record, "judge-a")[0]).toMatchObject({ committed_micros: DOLLAR, left_micros: 0 });
    expect(s.spend.admitBeside(lease, 1)).toMatchObject({ ok: false, code: "E_LEASE_UNSETTLED" });
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 100, output_tokens: 10 }), JSON.stringify({ custom_id: "b", result: { type: "canceled" } })]);
    await client.download(lease, batch_id, keep);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 100 * 2 + 10 * 10 } });
    expect(s.spend.settle(live.lease)).toMatchObject({ ok: true, close: { spent_micros: 0 } });
    expect(ledgerStatus(s.record, "judge-a")[0]!.committed_micros).toBe(300);
  });

  test("only a batch lease falls back, and only beside the item's one open lease", () => {
    const s = setup();
    const proxy = admitted(s.spend.admit("judge-a", DOLLAR));
    expect(s.spend.admitBeside(proxy, DOLLAR)).toMatchObject({ ok: false, code: "E_USAGE" });
  });

  test("a cancel the provider fails still stops new submits, and the held reservation still bounds the retry", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup(DOLLAR);
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    await client.submit(lease, [opus("a")]);
    fake.batches.clear();
    await expect(client.cancelAll(lease)).rejects.toThrow(/E_BATCH_HTTP.*cancel line stands/);
    await expect(client.submit(lease, [opus("b")])).rejects.toThrow(/E_BATCH_LEASE/);
    expect(s.spend.admitBeside(lease, DOLLAR - lease.reserved_micros + 1)).toMatchObject({ ok: false, code: "CAP_STOP" });
    expect(s.spend.admitBeside(lease, DOLLAR - lease.reserved_micros)).toMatchObject({ ok: true });
  });
});

/** A second process that holds the journal's lock, appends line while it holds it, then lets go; resolves once it holds the lock. */
async function lockHolder(journal: string, line: object, ms = 1500) {
  const spend = join(import.meta.dir, "../../src/runner/spend.ts");
  const p = Bun.spawn(["bun", "-e", "const { Database } = await import('bun:sqlite'); const { appendBatchLine } = await import(" + JSON.stringify(spend) + "); const db = new Database(" + JSON.stringify(journal + ".lock") + ", { create: true }); db.exec('BEGIN IMMEDIATE'); console.log('locked'); Bun.sleepSync(" + ms + "); appendBatchLine(" + JSON.stringify(journal) + ", " + JSON.stringify(line) + "); db.exec('ROLLBACK'); db.close();"], { stdout: "pipe" });
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("locked")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the lock holder exited before it held the lock");
    out += new TextDecoder().decode(value);
  }
  return p;
}

describe("hardening before production callers (GST-4328)", () => {
  test("every call refuses an HTTP redirect, so the API key never follows one to another host", async () => {
    const elsewhere = fakeProvider("anthropic");
    const api = Bun.serve({
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/results")) return Response.redirect(elsewhere.url + "/v1/messages/batches/msgbatch_9/results", 302);
        return Response.json(req.method === "POST" ? { id: "msgbatch_9", processing_status: "in_progress" } : { id: "msgbatch_9", processing_status: "ended", results_url: url.origin + "/v1/messages/batches/msgbatch_9/results" });
      },
    });
    servers.push(api);
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: api.url.origin, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    await expect(client.download(lease, batch_id, keep)).rejects.toThrow(/E_BATCH_HTTP.*downloading results/);
    expect(elsewhere.calls).toEqual([]);
    expect(batchFigures(s.journal, lease.lease_id).pending).toEqual([batch_id]);
  });

  test("a second process's submit holding the journal's lock is seen before the reservation check, so the lease never sends past its reservation", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const other = await lockHolder(s.journal, { lease_id: lease.lease_id, batch_id: "lb_other", event: "submit", at: T0.toISOString(), provider: "anthropic", reserved_micros: lease.reserved_micros, requests: [] });
    await expect(client.submit(lease, [opus("a")])).rejects.toThrow(/E_BATCH_RESERVE/);
    expect(await other.exited).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(batchFigures(s.journal, lease.lease_id).batches).toBe(1);
  }, 30_000);

  test("a journal reached through a symlink takes its target's lock, so a second process on the target path still serialises with it", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const target = join(s.dir, "real.jsonl");
    writeFileSync(target, "");
    const link = join(s.dir, "link.jsonl");
    symlinkSync(target, link);
    const worst = batchWorstMicros("anthropic", [opus("a")], s.clock.now.toISOString(), new Date(s.clock.now.getTime() + LONG_LEASE_TTL_MS).toISOString());
    const lease = admitted(s.spend.admit("judge-a", worst.total, { kind: "batch", journal: link }));
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: link, now: () => s.clock.now });
    const other = await lockHolder(target, { lease_id: lease.lease_id, batch_id: "lb_other", event: "submit", at: T0.toISOString(), provider: "anthropic", reserved_micros: lease.reserved_micros, requests: [] });
    await expect(client.submit(lease, [opus("a")])).rejects.toThrow(/E_BATCH_RESERVE/);
    expect(await other.exited).toBe(0);
    expect(fake.calls).toEqual([]);
  }, 30_000);

  test("a second process's download holding the journal's lock wins, and this one writes no duplicate line, so the lease still settles", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    const other = await lockHolder(s.journal, { lease_id: lease.lease_id, batch_id, event: "download", at: T0.toISOString(), spent_micros: 30, usage: { input: 10, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 }, result_sha256: "x" });
    await expect(client.download(lease, batch_id, keep)).rejects.toThrow(/E_BATCH_LEASE.*another call/);
    expect(await other.exited).toBe(0);
    expect(batchLines(s.journal, lease.lease_id).filter((l) => l.event === "download")).toHaveLength(1);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 30 } });
  }, 30_000);

  test("a cancel that lands while the create call is out holds back the live retry, and submit cancels the batch at the provider once its id arrives", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup(DOLLAR);
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    let release = () => {};
    fake.state.hold = new Promise<void>((r) => (release = r));
    const sending = client.submit(lease, [opus("a")]);
    while (!fake.calls.some((c) => c.method === "POST")) await Bun.sleep(5);
    expect(await client.cancelAll(lease)).toHaveLength(1);
    expect(s.spend.admitBeside(lease, 1000)).toMatchObject({ ok: false, code: "E_BATCH_FALLBACK", message: expect.stringContaining("still being submitted") });
    release();
    expect(await sending).toMatchObject({ provider_batch_id: "msgbatch_1", cancelled: true });
    expect(batchLines(s.journal, lease.lease_id).map((l) => l.event + (l.batch_id === "*" ? "*" : ""))).toEqual(["submit", "cancel*", "cancel", "sent", "cancel"]);
    expect(fake.latest().status).toBe("canceling");
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/messages/batches/msgbatch_1/cancel" });
    expect(s.spend.admitBeside(lease, 1000)).toMatchObject({ ok: true });
  });

  test("a cancel that lands while an OpenAI batch file is uploading ends the batch at $0 before any batch is created, and the live retry opens", async () => {
    const fake = fakeProvider("openai");
    const s = setup(DOLLAR);
    const lease = batchLease(s, "openai", [astra("a")]);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    let release = () => {};
    fake.state.uploadHold = new Promise<void>((r) => (release = r));
    const sending = client.submit(lease, [astra("a")]);
    while (!fake.calls.some((c) => c.path === "/v1/files")) await Bun.sleep(5);
    expect(await client.cancelAll(lease)).toHaveLength(1);
    release();
    await expect(sending).rejects.toThrow(/E_BATCH_LEASE.*while the batch file was uploading, so no batch was created/);
    expect(fake.calls.some((c) => c.path === "/v1/batches")).toBe(false);
    expect(batchLines(s.journal, lease.lease_id).map((l) => l.event + (l.batch_id === "*" ? "*" : "") + (l.state ? ":" + l.state : ""))).toEqual(["submit", "cancel*", "cancel", "ended:not_sent"]);
    expect(batchFigures(s.journal, lease.lease_id)).toMatchObject({ pending: [], no_result: [] });
    expect(s.spend.admitBeside(lease, 1000)).toMatchObject({ ok: true });
  });

  test("a journal lock that cannot be taken once the provider created the batch still records its id, and the batch is cancelled, since a cancel may hold the lock with no id", async () => {
    for (const cancelFirst of [false, true]) {
      const fake = fakeProvider("anthropic");
      const s = setup(DOLLAR);
      const lease = batchLease(s, "anthropic", [opus("a")]);
      const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
      let release = () => {};
      fake.state.hold = new Promise<void>((r) => (release = r));
      const sending = client.submit(lease, [opus("a")]);
      while (!fake.calls.some((c) => c.method === "POST")) await Bun.sleep(5);
      if (cancelFirst) expect(await client.cancelAll(lease)).toHaveLength(1);
      rmSync(s.journal + ".lock", { force: true });
      mkdirSync(s.journal + ".lock");
      release();
      expect(await sending).toMatchObject({ provider_batch_id: "msgbatch_1", cancelled: true });
      const lines = batchLines(s.journal, lease.lease_id);
      expect(lines.find((l) => l.event === "sent")).toMatchObject({ provider_batch_id: "msgbatch_1" });
      expect(lines.map((l) => l.event + (l.batch_id === "*" ? "*" : ""))).toEqual(cancelFirst ? ["submit", "cancel*", "cancel", "sent", "cancel"] : ["submit", "sent", "cancel"]);
      expect(fake.latest().status).toBe("canceling");
      expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/messages/batches/msgbatch_1/cancel" });
    }
  });

  test.skipIf(process.getuid?.() === 0)("a sent line that cannot be written at all fails with E_SPEND_JOURNAL naming the provider's batch id", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup(DOLLAR);
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    let release = () => {};
    fake.state.hold = new Promise<void>((r) => (release = r));
    const sending = client.submit(lease, [opus("a")]);
    while (!fake.calls.some((c) => c.method === "POST")) await Bun.sleep(5);
    chmodSync(s.journal, 0o444);
    release();
    try {
      await expect(sending).rejects.toThrow(/E_SPEND_JOURNAL.*created batch lb_[0-9a-f]+ as msgbatch_1, but its sent line could not be written/);
    } finally {
      chmodSync(s.journal, 0o644);
    }
  });

  test("an OpenAI batch that ended with only an error file, which the provider says completed nothing, settles at zero; without that count it stays unknown", async () => {
    const fake = fakeProvider("openai");
    const s = setup();
    const reqs = [astra("x1"), astra("x2")];
    const lease = batchLease(s, "openai", reqs);
    const client = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, reqs);
    const failed = (id: string) => JSON.stringify({ id: "r_" + id, custom_id: id, response: null, error: { code: "server_error" } });
    fake.end("completed", undefined, [failed("x1"), failed("x2")]);
    fake.latest().counts = { total: 2, completed: 0, failed: 2 };
    const files: string[] = [];
    const d = await client.download(lease, batch_id, (_answers, raw, errors) => void files.push(raw, errors));
    expect(files[1]).toContain('"custom_id":"x2"');
    expect(batchLines(s.journal, lease.lease_id).find((l) => l.event === "download")!.result_sha256).toBe(createHash("sha256").update(files[0]!).update(files[1]!).digest("hex"));
    expect(d).toMatchObject({ state: "ended", spent_micros: 0, answers: [{ custom_id: "x1", status: "errored", charged_micros: 0 }, { custom_id: "x2", status: "errored", charged_micros: 0 }] });
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 0, unknown_micros: 0 } });
    const s2 = setup();
    const lease2 = batchLease(s2, "openai", reqs);
    const client2 = createBatchClient({ provider: "openai", baseUrl: fake.url, apiKey: KEY, journal: s2.journal, now: () => s2.clock.now });
    const two = await client2.submit(lease2, reqs);
    fake.end("completed", undefined, [failed("x1"), failed("x2")]);
    expect(await client2.download(lease2, two.batch_id, keep)).toMatchObject({ state: "ended", answers: [] });
    expect(s2.spend.settle(lease2)).toMatchObject({ ok: false, code: "E_SPEND_PENDING" });
  });

  test("download hands the answers to deliver before its download line, and a deliver that fails leaves the batch pending to download again", async () => {
    const fake = fakeProvider("anthropic");
    const s = setup();
    const lease = batchLease(s, "anthropic", [opus("a")]);
    const client = createBatchClient({ provider: "anthropic", baseUrl: fake.url, apiKey: KEY, journal: s.journal, now: () => s.clock.now });
    const { batch_id } = await client.submit(lease, [opus("a")]);
    fake.end("ended", [anthropicLine("a", "PASS", { input_tokens: 10, output_tokens: 1 })]);
    const downloaded = () => batchLines(s.journal, lease.lease_id).some((l) => l.event === "download");
    await expect(
      client.download(lease, batch_id, () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(batchFigures(s.journal, lease.lease_id).pending).toEqual([batch_id]);
    const kept: string[] = [];
    await client.download(lease, batch_id, async (answers) => {
      await Bun.sleep(10);
      expect(downloaded()).toBe(false);
      kept.push(...answers.map((a) => a.text));
    });
    expect([kept, downloaded()]).toEqual([["PASS"], true]);
    expect(s.spend.settle(lease)).toMatchObject({ ok: true, close: { spent_micros: 30 } });
  });
});

