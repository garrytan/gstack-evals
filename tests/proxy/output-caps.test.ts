import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODES } from "../../src/errors/codes.ts";
import { refusalIn, refusalTermination } from "../../src/adapters/claude-code/driver.ts";
import { MeteringProxy, MIN_SLOT_MAX_OUTPUT_TOKENS, ProxyControl, type BindRequest, type ProxyOptions } from "../../src/runner/proxy/metering-proxy.ts";
import type { CallOutcome, CellAttempt, LedgerReply, Reservation, ReservationLedger } from "../../src/types.ts";

// A slot's own output caps (BindRequest.max_output_tokens and session_output_cap): the per-request cap clamps and never
// refuses, the session cap refuses the next request before dispatch with E_OUTPUT_CAP, and neither touches the ledger,
// the allowance count or another slot.

const MANAGEMENT = "management-token-0123456789abcdef";
const cell: Omit<CellAttempt, "meter_id"> = { run_id: "r1", arm: "gstack", task: "t1", model: "claude-opus-5-5", trial: 1, attempt: 1 };

class Ledger implements ReservationLedger {
  reservations = new Map<string, Reservation>();
  refusals: string[] = [];
  settles: Array<[string, CallOutcome]> = [];
  async reserve(request: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply> {
    const reservation: Reservation = { reservation_id: "res_" + (this.reservations.size + 1), idempotency_key: request.idempotency_key, lease_id: request.lease_id, cell: request.cell, max_micros: request.max_micros, state: "reserved", spent_micros: null, usage: null };
    this.reservations.set(reservation.reservation_id, reservation);
    return { ok: true, reservation };
  }
  async settle(id: string, outcome: CallOutcome): Promise<LedgerReply> {
    this.settles.push([id, outcome]);
    const r = this.reservations.get(id)!;
    Object.assign(r, outcome.kind === "spent" ? { state: "settled", spent_micros: outcome.spent_micros, usage: outcome.usage } : { state: "unknown" });
    return { ok: true, reservation: r };
  }
}

type Upstream = (url: string, init: RequestInit) => Response | Promise<Response>;
const ok = (usage: Record<string, unknown>) => Response.json({ id: "msg", usage });
const MESSAGES = "/anthropic/v1/messages";
const message = (extra: Record<string, unknown> = {}) => ({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], ...extra });

let proxies: MeteringProxy[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const p of proxies) p.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  proxies = [];
  dirs = [];
});

function setup(upstream: Upstream, overrides: Partial<ProxyOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "output-caps-"));
  dirs.push(dir);
  const ledger = new Ledger();
  const calls: Array<{ url: string; body: any }> = [];
  const proxy = new MeteringProxy({
    ledger,
    leaseId: "l1",
    host: "127.0.0.1",
    managementSocket: join(dir, "management.sock"),
    managementToken: MANAGEMENT,
    journal: join(dir, "journal.ndjson"),
    retry: { attempts: 1, elapsed_ms: 60_000 },
    env: { ANTHROPIC_API_KEY: "stub-anthropic", OPENAI_API_KEY: "stub-openai", OPENROUTER_API_KEY: "stub-openrouter" },
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return upstream(url, init);
    },
    ...overrides,
  });
  proxy.start();
  proxies.push(proxy);
  const bind = (request: Partial<BindRequest> = {}) => proxy.bind({ cell, models: ["anthropic:claude-opus-5-5", "openai:gpt-6.1-sol"], allowance_micros: 50_000_000, ...request });
  const call = (b: { slot: string; token: string }, path = MESSAGES, body: unknown = message({ max_tokens: 1000 })) =>
    fetch("http://127.0.0.1:" + proxy.port + "/" + b.slot + path, { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json" }, body: JSON.stringify(body) });
  const journal = () => readFileSync(join(dir, "journal.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  return { dir, proxy, ledger, calls, bind, call, journal };
}

async function problemOf(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, any>;
}

describe("bind", () => {
  test("a per-request cap under 16384, a fraction or a session cap that is not a positive whole number is refused at bind", () => {
    const t = setup(() => ok({ input_tokens: 1, output_tokens: 1 }));
    expect(MIN_SLOT_MAX_OUTPUT_TOKENS).toBe(16_384);
    for (const bad of [0, 1, 16_383, 20_000.5, -1, Number.NaN]) expect(() => t.bind({ max_output_tokens: bad })).toThrow(/^E_USAGE: metering proxy: bind's max_output_tokens must be a whole number of at least 16384/);
    for (const bad of [0, -5, 1.5, Number.NaN]) expect(() => t.bind({ session_output_cap: bad })).toThrow(/^E_USAGE: metering proxy: bind's session_output_cap must be a positive whole number/);
    expect(t.bind({ max_output_tokens: 16_384, session_output_cap: 1 }).slot).toStartWith("s_");
  });

  test("a slot bound with no cap has no output_caps on its meter, and one with either cap names both", async () => {
    const t = setup(() => ok({ input_tokens: 10, output_tokens: 5 }));
    const plain = t.bind();
    const perCall = t.bind({ max_output_tokens: 28_672 });
    const both = t.bind({ max_output_tokens: 28_672, session_output_cap: 80_000 });
    expect("output_caps" in (await t.proxy.finalize(plain.meter_id))).toBe(false);
    expect((await t.proxy.finalize(perCall.meter_id)).output_caps).toEqual({ max_output_tokens: 28_672, session_output_cap: null, output_tokens: 0, stops: 0 });
    expect((await t.proxy.finalize(both.meter_id)).output_caps).toEqual({ max_output_tokens: 28_672, session_output_cap: 80_000, output_tokens: 0, stops: 0 });
  });

  test("the caps bind over the management socket too", async () => {
    const t = setup(() => ok({ input_tokens: 10, output_tokens: 700 }));
    const control = new ProxyControl(join(t.dir, "management.sock"), MANAGEMENT);
    const a = await control.bind({ cell, models: ["anthropic:claude-opus-5-5"], allowance_micros: 50_000_000, max_output_tokens: 20_000, session_output_cap: 500 });
    expect((await t.call(a, MESSAGES, message({ max_tokens: 64_000 }))).status).toBe(200);
    expect(t.calls[0]!.body.max_tokens).toBe(20_000);
    expect((await t.call(a)).status).toBe(402);
    expect((await control.finalize(a.meter_id)).output_caps).toEqual({ max_output_tokens: 20_000, session_output_cap: 500, output_tokens: 700, stops: 1 });
    await expect(control.bind({ cell, models: ["anthropic:claude-opus-5-5"], allowance_micros: 1, max_output_tokens: 100 })).rejects.toThrow(/E_USAGE/);
  });
});

describe("the per-request cap", () => {
  test("a request that asks for more is clamped to the slot's cap and sent, one that names none gets the cap, and a smaller ask is kept", async () => {
    const t = setup(() => ok({ input_tokens: 10, output_tokens: 5 }));
    const a = t.bind({ max_output_tokens: 28_672 });
    for (const body of [message({ max_tokens: 100_000 }), message(), message({ max_tokens: 1000 })]) expect((await t.call(a, MESSAGES, body)).status).toBe(200);
    expect(t.calls.map((c) => c.body.max_tokens)).toEqual([28_672, 28_672, 1000]);
    const meter = await t.proxy.finalize(a.meter_id);
    expect([meter.refused, meter.allowance_stops, meter.requests]).toEqual([0, 0, 3]);
  });

  test("the cap is the reserved output: the ledger holds 28672 output tokens for a clamped call, not the 100000 it asked for", async () => {
    const t = setup(() => ok({ input_tokens: 10, output_tokens: 5 }));
    const a = t.bind({ max_output_tokens: 28_672 });
    await t.call(a, MESSAGES, message({ max_tokens: 100_000 }));
    const held = t.ledger.reservations.get("res_1")!.max_micros;
    // Opus output is $20 per million tokens: 28672 tokens hold 573440 micros, plus the input.
    expect(held).toBeGreaterThanOrEqual(28_672 * 20);
    expect(held).toBeLessThan(32_768 * 20);
  });

  test("a slot with no cap of its own keeps the proxy's behaviour: an ask above the proxy's cap is refused, not clamped", async () => {
    const t = setup(() => ok({ input_tokens: 10, output_tokens: 5 }));
    const capped = t.bind({ max_output_tokens: 20_000 });
    const plain = t.bind();
    expect((await t.call(capped, MESSAGES, message({ max_tokens: 100_000 }))).status).toBe(200);
    const refused = await t.call(plain, MESSAGES, message({ max_tokens: 100_000 }));
    expect(refused.status).toBe(400);
    expect((await problemOf(refused)).detail).toStartWith("E_ALLOWANCE: ");
    expect((await t.call(plain, MESSAGES, message())).status).toBe(200);
    expect(t.calls.map((c) => c.body.max_tokens)).toEqual([20_000, 32_768]);
  });

  test("on the chat route the clamp reaches max_tokens and max_completion_tokens", async () => {
    const t = setup(() => ok({ prompt_tokens: 10, completion_tokens: 5 }));
    const a = t.bind({ models: ["openrouter:google/gemini-4-neon"], max_output_tokens: 28_672 });
    const res = await t.call(a, "/openrouter/v1/chat/completions", { model: "google/gemini-4-neon", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 65_536 });
    expect(res.status).toBe(200);
    expect([t.calls[0]!.body.max_tokens, t.calls[0]!.body.max_completion_tokens]).toEqual([28_672, 28_672]);
  });
});

describe("the session cap", () => {
  test("once settled output reaches the cap, the next request is refused with E_OUTPUT_CAP before the ledger and the provider", async () => {
    const t = setup(() => ok({ input_tokens: 100, output_tokens: 600 }));
    const a = t.bind({ session_output_cap: 1000 });
    expect((await t.call(a)).status).toBe(200);
    expect((await t.call(a)).status).toBe(200);
    const res = await t.call(a);
    expect(res.status).toBe(402);
    const body = await problemOf(res);
    expect(body.detail).toStartWith("E_OUTPUT_CAP: ");
    expect(body.detail).toContain("output cap of 1000 tokens is spent");
    expect(body.detail).toContain("used 1200 output and reasoning tokens");
    expect(body.type).toEndWith("docs/errors.md#e_output_cap");
    expect(t.calls).toHaveLength(2);
    expect(t.ledger.reservations.size).toBe(2);
    expect(t.ledger.settles).toHaveLength(2);
    expect((await t.call(a)).status).toBe(402);
    const meter = await t.proxy.finalize(a.meter_id);
    expect(meter.output_caps).toEqual({ max_output_tokens: null, session_output_cap: 1000, output_tokens: 1200, stops: 2 });
    expect([meter.refused, meter.refusals, meter.allowance_stops, meter.requests, meter.unknown]).toEqual([2, ["E_OUTPUT_CAP"], 0, 2, 0]);
    expect(meter.micros).toBe(2 * (100 * 4 + 600 * 20));
  });

  // Value: protects=a request that was waiting to retry when a sibling call spent the session cap does not send its retry; fails_when=the cap is read only when a request arrives, so a request held in a retry's delay sends one more paid call past a spent cap; why_new=the cap was checked once, before the attempt loop; seam=two requests on one slot through the proxy, with the retry's sleep held open by the test; no_claim=a stream already in flight, which is never cut
  test("a request waiting to retry is refused, not sent again, once a sibling call has spent the cap", async () => {
    let release: () => void = () => {};
    let asleep: () => void = () => {};
    const sleeping = new Promise<void>((resolve) => (asleep = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const t = setup(
      (_url, init) => (String(init.body).includes("retry me") ? new Response("{}", { status: 503, headers: { "retry-after-ms": "1" } }) : ok({ input_tokens: 100, output_tokens: 1200 })),
      { retry: { attempts: 3, elapsed_ms: 60_000 }, sleep: async () => (asleep(), held) },
    );
    const a = t.bind({ session_output_cap: 1000 });
    const waiting = t.call(a, MESSAGES, message({ max_tokens: 1000, messages: [{ role: "user", content: "retry me" }] }));
    await sleeping;
    expect((await t.call(a)).status).toBe(200);
    expect(t.calls).toHaveLength(2);
    release();
    const res = await waiting;
    expect(res.status).toBe(402);
    expect((await problemOf(res)).detail).toStartWith("E_OUTPUT_CAP: ");
    expect(t.calls).toHaveLength(2);
    expect(t.ledger.reservations.size).toBe(2);
    const meter = await t.proxy.finalize(a.meter_id);
    expect(meter.output_caps).toEqual({ max_output_tokens: null, session_output_cap: 1000, output_tokens: 1200, stops: 1 });
    expect([meter.refusals, meter.allowance_stops, meter.requests]).toEqual([["E_OUTPUT_CAP"], 0, 2]);
    expect(t.journal().some((l) => JSON.stringify(l).includes("CAP_STOP"))).toBe(false);
  });

  test("the refusal is never a ledger cap stop: no journal line, reservation or outcome names CAP_STOP", async () => {
    const t = setup(() => ok({ input_tokens: 100, output_tokens: 600 }));
    const a = t.bind({ session_output_cap: 500 });
    await t.call(a);
    expect((await t.call(a)).status).toBe(402);
    const text = JSON.stringify(t.journal());
    expect(text).toContain("E_OUTPUT_CAP");
    expect(text).not.toContain("CAP_STOP");
    expect(t.journal().filter((l) => l.kind === "reserve")).toHaveLength(1);
    expect(CODES.E_OUTPUT_CAP.exit).toBe(2);
  });

  test("reasoning tokens count with output tokens", async () => {
    const usage = { input_tokens: 50, output_tokens: 300, output_tokens_details: { reasoning_tokens: 260 } };
    const t = setup(() => ok(usage));
    const a = t.bind({ session_output_cap: 600 });
    const responses = { model: "gpt-6.1-sol", store: false, input: "hi" };
    expect((await t.call(a, "/openai/v1/responses", responses)).status).toBe(200);
    expect(t.ledger.settles[0]![1]).toMatchObject({ kind: "spent", usage: { output: 40, reasoning: 260 } });
    expect((await t.call(a, "/openai/v1/responses", responses)).status).toBe(200);
    expect((await t.call(a, "/openai/v1/responses", responses)).status).toBe(402);
    expect((await t.proxy.finalize(a.meter_id)).output_caps).toMatchObject({ output_tokens: 600, stops: 1 });
  });

  test("a stream in flight is never cut: the call that crosses the cap is delivered whole, and only the next one is refused", async () => {
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "first half, " } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "second half" } },
      { type: "message_delta", usage: { output_tokens: 5000 } },
      { type: "message_stop" },
    ];
    const t = setup(() => new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } }));
    const a = t.bind({ session_output_cap: 100 });
    const res = await t.call(a, MESSAGES, message({ max_tokens: 8000, stream: true }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("first half, ");
    expect(text).toContain("second half");
    expect(text).toContain("message_stop");
    const meter = await t.proxy.finalize(a.meter_id);
    expect(meter.output_caps).toMatchObject({ output_tokens: 5000, stops: 0 });
    expect((await t.call(a)).status).toBe(402);
    expect(t.calls).toHaveLength(1);
  });

  test("a send with no recorded outcome adds nothing to the count, and keeps its charge", async () => {
    let n = 0;
    const t = setup(() => {
      if (++n === 1) throw new Error("connection reset");
      return ok({ input_tokens: 10, output_tokens: 40 });
    });
    const a = t.bind({ session_output_cap: 50 });
    expect((await t.call(a)).status).toBe(502);
    expect((await t.call(a)).status).toBe(200);
    const meter = await t.proxy.finalize(a.meter_id);
    expect(meter.output_caps).toMatchObject({ output_tokens: 40, stops: 0 });
    expect(meter.unknown).toBe(1);
  });

  test("another slot on the same proxy is untouched: it has no cap, no count and no refusal", async () => {
    const t = setup(() => ok({ input_tokens: 100, output_tokens: 600 }));
    const capped = t.bind({ session_output_cap: 500 });
    const judge = t.bind({ cell: { ...cell, arm: "judge" } });
    await t.call(capped);
    expect((await t.call(capped)).status).toBe(402);
    for (let i = 0; i < 3; i++) expect((await t.call(judge)).status).toBe(200);
    const meter = await t.proxy.finalize(judge.meter_id);
    expect("output_caps" in meter).toBe(false);
    expect([meter.refused, meter.requests]).toEqual([0, 3]);
  });

  test("a free route, such as counting tokens, still answers after the cap is spent", async () => {
    const t = setup(() => ok({ input_tokens: 100, output_tokens: 600 }));
    const a = t.bind({ session_output_cap: 500 });
    await t.call(a);
    expect((await t.call(a)).status).toBe(402);
    const res = await t.call(a, "/anthropic/v1/messages/count_tokens", message());
    expect(res.status).toBe(200);
  });
});

describe("the meter's count of lost answers", () => {
  // Value: protects=lost_answers counts only the sends whose answer never arrived whole, so a trial is filed as an ambiguous send only when one was lost; fails_when=a reply that arrived whole with no usage in it is counted as lost, which would publish a received provider error as an ambiguous send; why_new=the stop classifier read the meter's unknown count, which also holds replies with no usage; seam=the proxy's meter after a failed send, a lost body and a whole reply with no usage; no_claim=a broken stream, which takes the same line of code
  test("a failed send and a lost body are lost answers; a whole reply with no usage is unknown but not lost", async () => {
    let n = 0;
    const t = setup(() => {
      n++;
      if (n === 1) throw new Error("connection reset");
      if (n === 2) return new Response(new ReadableStream({ pull: (c) => c.error(new Error("socket closed")) }), { status: 200, headers: { "content-type": "application/json" } });
      if (n === 3) return Response.json({ id: "msg", error: { type: "overloaded_error", message: "overloaded" } });
      return ok({ input_tokens: 10, output_tokens: 40 });
    });
    const a = t.bind();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await t.call(a)).status);
    expect(statuses).toEqual([502, 502, 200, 200]);
    const meter = await t.proxy.finalize(a.meter_id);
    expect([meter.unknown, meter.lost_answers, meter.requests]).toEqual([3, 2, 4]);
    const fresh = await t.proxy.finalize(t.bind().meter_id);
    expect([fresh.unknown, fresh.lost_answers]).toEqual([0, 0]);
  });
});

describe("what a driver makes of the refusal", () => {
  test("E_OUTPUT_CAP in an API error's text ends the session as output_cap, not as a cap stop or an allowance stop", () => {
    const text = 'API Error: 402 {"type":"https://github.com/garrytan/gstack-evals/blob/main/docs/errors.md#e_output_cap","title":"E_OUTPUT_CAP","detail":"E_OUTPUT_CAP: the session\'s output cap of 80000 tokens is spent"}';
    expect(refusalIn(text)).toBe("E_OUTPUT_CAP");
    expect(refusalTermination("E_OUTPUT_CAP")).toEqual({ kind: "output_cap" });
    expect(refusalTermination("CAP_STOP")).toEqual({ kind: "cap_stop" });
    expect(refusalIn("the cap is E_OUTPUT_CAPPED here")).toBeNull();
  });
});
