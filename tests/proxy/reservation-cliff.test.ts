// Copyright (c) 2026 Garry Tan. MIT License.
// Two-way unit tests for metering-proxy reservation cliff fixes:
// 1. Client-supplied output caps honored by priceRequest, plus configurable maxOutputTokens clamping.
// 2. Opt-in warm-slot cache-aware input reservation with strict TTL, model/miss invalidation, and permanent fallback on upstream cache eviction overrun.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import {
  DEFAULT_CACHE_RESERVE_MARGIN,
  priceRequest,
  reservationMicros,
  warmReservationMicros,
} from "../../src/runner/pricing/prices.ts";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MeteringProxy,
  WARM_CACHE_TTL_1H_MS,
  WARM_CACHE_TTL_5M_MS,
  type ProxyOptions,
} from "../../src/runner/proxy/metering-proxy.ts";

const dirs: string[] = [];
const proxies: MeteringProxy[] = [];
const ledgers: LocalLedger[] = [];

afterEach(() => {
  while (proxies.length) proxies.pop()!.stop();
  while (ledgers.length) ledgers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const okAnthropic = (usage: Record<string, unknown>, id = "msg_1") =>
  Response.json({ id, type: "message", usage });

const sseAnthropic = (usage: Record<string, unknown>, id = "msg_sse_1") =>
  new Response(
    [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id, usage: { input_tokens: usage.input_tokens ?? 0, output_tokens: 1, cache_read_input_tokens: usage.cache_read_input_tokens ?? 0, cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0 } } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage })}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ].join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

function setup(
  upstream: (url: string, body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>,
  opts: Partial<ProxyOptions> & { leaseCapMicros?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "gse-cliff-"));
  dirs.push(dir);
  const ledger = LocalLedger.open(join(dir, "ledger.sqlite"));
  ledgers.push(ledger);
  const cap = opts.leaseCapMicros ?? 50_000_000;
  const nowIso = new Date().toISOString();
  const lease = {
    schema: 1 as const,
    seq: 1,
    kind: "lease" as const,
    item: "r1",
    lease_id: "lease-1",
    run_id: "r1",
    machine_id: "host-1",
    reserved_micros: cap,
    created_at: nowIso,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  };
  ledger.addLease(lease);
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const journal = join(dir, "journal.ndjson");
  const { leaseCapMicros: _ignored, ...proxyOpts } = opts;
  const proxy = new MeteringProxy({
    ledger,
    leaseId: lease.lease_id,
    host: "127.0.0.1",
    managementSocket: join(dir, "mgmt.sock"),
    managementToken: "secret-management-token-0123456789",
    journal,
    retry: { attempts: 1, elapsed_ms: 10_000 },
    env: { ANTHROPIC_API_KEY: "sk-ant-test", OPENAI_API_KEY: "sk-oai-test", OPENROUTER_API_KEY: "sk-or-test" },
    fetch: async (url, init) => {
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sent.push({ url, body });
      return upstream(url, body, init);
    },
    ...proxyOpts,
  });
  proxy.start();
  proxies.push(proxy);
  const cell = { run_id: "r1", arm: "gstack", task: "t1", model: "anthropic:claude-opus-5-5", trial: 1, attempt: 1 };
  const bind = (allowance_micros: number, models = ["anthropic:claude-opus-5-5"]) =>
    proxy.bind({ cell, models, allowance_micros });
  const call = (slot: string, token: string, path: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${proxy.port}/${slot}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify(body),
    });
  const journalLines = () =>
    readFileSync(journal, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>);
  return { proxy, ledger, lease, sent, bind, call, journalLines };
}

describe("output cap pricing and clamping", () => {
  test("priceRequest honors lower client-supplied max_tokens / max_output_tokens instead of reserving DEFAULT_MAX_OUTPUT_TOKENS", () => {
    const lowAnthropic = priceRequest("anthropic", { model: "claude-opus-5-5", max_tokens: 8_192, messages: [{ role: "user", content: "hi" }] }, DEFAULT_MAX_OUTPUT_TOKENS, "/v1/messages");
    expect(lowAnthropic.maxOutputTokens).toBe(8_192);

    const omittedAnthropic = priceRequest("anthropic", { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }, DEFAULT_MAX_OUTPUT_TOKENS, "/v1/messages");
    expect(omittedAnthropic.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);

    const lowOpenAI = priceRequest("openai", { model: "gpt-6.2-sol", max_output_tokens: 4_096, input: "hi" }, DEFAULT_MAX_OUTPUT_TOKENS, "/v1/responses");
    expect(lowOpenAI.maxOutputTokens).toBe(4_096);

    const highStated = priceRequest("anthropic", { model: "claude-opus-5-5", max_tokens: 16_384, messages: [{ role: "user", content: "hi" }] }, 8_192, "/v1/messages");
    expect(highStated.maxOutputTokens).toBe(16_384);
  });

  test("clampMaxOutputTokens clamps outgoing body and thinking.budget_tokens upstream and reserves at the clamped cap, while default refuses", async () => {
    const clamped = setup(() => okAnthropic({ input_tokens: 100, output_tokens: 50 }), {
      maxOutputTokens: 8_192,
      clampMaxOutputTokens: true,
    });
    const b1 = clamped.bind(5_000_000, ["anthropic:claude-opus-5-5", "openai:gpt-6.2-sol"]);

    const r1 = await clamped.call(b1.slot, b1.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 32_000,
      thinking: { type: "enabled", budget_tokens: 16_000 },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(r1.status).toBe(200);
    expect(clamped.sent[0]!.body.max_tokens).toBe(8_192);
    expect((clamped.sent[0]!.body.thinking as Record<string, unknown>).budget_tokens).toBe(7_168);

    const r2 = await clamped.call(b1.slot, b1.token, "/openai/v1/responses", {
      model: "gpt-6.2-sol",
      max_output_tokens: 24_000,
      input: "hi",
    });
    expect(r2.status).toBe(200);
    expect(clamped.sent[1]!.body.max_output_tokens).toBe(8_192);

    const reserves = clamped.journalLines().filter(l => l.kind === "reserve");
    expect(reserves[0]!.max_micros).toBe(reservationMicros(priceRequest("anthropic", clamped.sent[0]!.body, 8_192, "/v1/messages")));
    expect(reserves[1]!.max_micros).toBe(reservationMicros(priceRequest("openai", clamped.sent[1]!.body, 8_192, "/v1/responses")));

    const strict = setup(() => okAnthropic({ input_tokens: 100, output_tokens: 50 }), {
      maxOutputTokens: 8_192,
      clampMaxOutputTokens: false,
    });
    const b2 = strict.bind(5_000_000);
    const refused = await strict.call(b2.slot, b2.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 32_000,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { code: string }).code).toBe("E_ALLOWANCE");

    // Anthropic extended thinking requires budget_tokens >= 1024 and budget_tokens < max_tokens; refuse locally when cap < 1025.
    const tinyCap = setup(() => okAnthropic({ input_tokens: 100, output_tokens: 50 }), {
      maxOutputTokens: 1_024,
      clampMaxOutputTokens: true,
    });
    const b3 = tinyCap.bind(5_000_000);
    const badThinking = await tinyCap.call(b3.slot, b3.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 4_096,
      thinking: { type: "enabled", budget_tokens: 2_048 },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(badThinking.status).toBe(400);
    expect((await badThinking.json() as { code: string }).code).toBe("E_ALLOWANCE");
    expect(tinyCap.sent).toHaveLength(0);
  });
});

describe("warm-slot cache-aware input reservation", () => {
  const cachedTurn = (chars: number, ttl: "5m" | "1h" = "5m", maxTokens = 8_192, model = "claude-opus-5-5") => ({
    model,
    max_tokens: maxTokens,
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ...(ttl === "1h" ? { ttl: "1h" } : {}) } }],
    messages: [{ role: "user", content: "x".repeat(chars) }],
  });

  test("warmReservationMicros discounts confirmed cached prefix with safety margin and falls back when uncached", () => {
    const body = cachedTurn(120_000, "5m", 8_192);
    const price = { ...priceRequest("anthropic", body, 8_192, "/v1/messages"), inputTokens: 120_000 };
    const cold = reservationMicros(price);
    const warm = warmReservationMicros(price, 100_000, DEFAULT_CACHE_RESERVE_MARGIN);

    // Cold: 120k * $5/M (5m cache_write) + 8,192 * $20/M = 600,000 + 163,840 = 763,840 micros ($0.76384)
    expect(cold).toBe(Math.ceil(120_000 * 5 + 8_192 * 20));
    // Warm (10% margin): 90k at $0.20/M + 30k at $5/M + 8,192 * $20/M = 18,000 + 150,000 + 163,840 = 331,840 micros ($0.33184)
    expect(warm).toBe(Math.ceil(90_000 * 0.2 + 30_000 * 5 + 8_192 * 20));
    expect(warm).toBeLessThan(cold * 0.5);
    expect(warmReservationMicros(price, 0)).toBe(cold);
    expect(warmReservationMicros(price, 100_000, 1)).toBe(cold);
  });

  test("cold turn 1 reserves full worst case, warm turn 2 drops below allowance cliff, and model switch or TTL expiry reverts to cold", async () => {
    let clock = 1_000_000;
    const countTokens = 100_000;
    const t = setup(
      (_url, body) =>
        okAnthropic({
          input_tokens: 5_000,
          cache_read_input_tokens: 80_000,
          cache_creation_input_tokens: 15_000,
          output_tokens: 500,
        }, `msg_${String(body.model)}`),
      {
        maxOutputTokens: 8_192,
        cacheAwareReserve: true,
        cacheReserveMargin: 0.1,
        now: () => clock,
        count: async () => Response.json({ input_tokens: countTokens }),
      },
    );

    // Opus 5.5 100k counted input -> countPlan reserves 102,064 tokens (2% + 64 allowance) + 8,192 output:
    // - Cold 5m reserve: 102,064 * $5 + 8,192 * $20 = 674,160 micros (~$0.674)
    // - Turn 1 settled actual: 5k * $4 + 80k * $0.20 + 15k * $5 + 500 * $20 = 121,000 micros ($0.121)
    // - Warm turn 2 (confirmed cached = 95,000; 10% margin -> 85,500 at $0.20 + 16,564 at $5 + 8,192 * $20) = 263,760 micros (~$0.264)
    // With $0.70 slot allowance:
    // - Turn 1 cold fits ($0.674 <= $0.70), settles to $0.121.
    // - Turn 2 cold WOULD FAIL ($0.121 + $0.674 = $0.795 > $0.70), but warm succeeds ($0.121 + $0.264 = $0.385 <= $0.70)!
    const b = t.bind(700_000, ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"]);
    const r1 = await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(r1.status).toBe(200);

    clock += 30_000; // 30s < 4m TTL: warm!
    const r2 = await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(r2.status).toBe(200);

    const reserves = t.journalLines().filter(l => l.kind === "reserve");
    // Hard lease reserve always stays at cold worst case; warm_reserve_micros records the slot allowance discount.
    expect(reserves[0]!.max_micros).toBe(674_160);
    expect(reserves[0]!.warm_reserve_micros).toBeUndefined();
    expect(reserves[1]!.max_micros).toBe(674_160);
    expect(reserves[1]!.warm_reserve_micros).toBe(263_760);

    // After 4m TTL expires, turn 3 reverts to cold ($0.242 settled + $0.674 cold = $0.916 > $0.70 -> 402 E_ALLOWANCE).
    clock += WARM_CACHE_TTL_5M_MS;
    const r3 = await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(r3.status).toBe(402);

    // Separate slot: verify 1h cache TTL stays warm at 45m and expires at 50m, and model change reverts to cold.
    const b2 = t.bind(5_000_000, ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"]);
    expect((await t.call(b2.slot, b2.token, "/anthropic/v1/messages", cachedTurn(120_000, "1h", 8_192))).status).toBe(200);
    clock += 45 * 60 * 1000; // 45m < 50m
    expect((await t.call(b2.slot, b2.token, "/anthropic/v1/messages", cachedTurn(120_000, "1h", 8_192))).status).toBe(200);
    clock += WARM_CACHE_TTL_1H_MS; // 50m expired
    expect((await t.call(b2.slot, b2.token, "/anthropic/v1/messages", cachedTurn(120_000, "1h", 8_192))).status).toBe(200);
    // Warm again right after turn 3; switching to sonnet must reserve cold on sonnet.
    clock += 5_000;
    expect((await t.call(b2.slot, b2.token, "/anthropic/v1/messages", cachedTurn(120_000, "1h", 8_192, "claude-sonnet-5-5"))).status).toBe(200);

    const b2Reserves = t.journalLines().filter(l => l.kind === "reserve" && (l.cell as { meter_id: string }).meter_id === b2.meter_id);
    // 1h cold: 102,064 * $8 + 8,192 * $20 = 980,352
    // 1h warm (95k confirmed, 10% margin): 85,500 * $0.20 + 16,564 * $8 + 8,192 * $20 = 313,452
    expect(b2Reserves[0]!.max_micros).toBe(980_352);
    expect(b2Reserves[0]!.warm_reserve_micros).toBeUndefined();
    expect(b2Reserves[1]!.max_micros).toBe(980_352);
    expect(b2Reserves[1]!.warm_reserve_micros).toBe(313_452);
    expect(b2Reserves[2]!.max_micros).toBe(980_352);
    expect(b2Reserves[2]!.warm_reserve_micros).toBeUndefined();
    // Sonnet 1h cold: 102,064 * ($2 * 2 = $4) + 8,192 * $10 = 490,176
    expect(b2Reserves[3]!.max_micros).toBe(Math.ceil(102_064 * 4 + 8_192 * 10));
    expect(b2Reserves[3]!.warm_reserve_micros).toBeUndefined();
  });

  test("uncached Anthropic side-call does not discount or falsely evict, and cache miss reverts next turn to cold", async () => {
    let clock = 1_000_000;
    let turn = 0;
    const t = setup(
      () => {
        turn++;
        if (turn === 1) return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 95_000, output_tokens: 100 });
        if (turn === 2) return okAnthropic({ input_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 5_000, output_tokens: 100 });
      },
      {
        maxOutputTokens: 8_192,
        cacheAwareReserve: true,
        now: () => clock,
        count: async () => Response.json({ input_tokens: 100_000 }),
      },
    );
    const b = t.bind(5_000_000);
    // Turn 1: warms cache
    expect((await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    // Turn 2: uncached side-call (no cache_control) -> must reserve cold (input rate $4/M), not warm, so no false eviction
    const sideCallBody = { model: "claude-opus-5-5", max_tokens: 1_000, messages: [{ role: "user", content: "x".repeat(120_000) }] };
    expect((await t.call(b.slot, b.token, "/anthropic/v1/messages", sideCallBody)).status).toBe(200);
    clock += 10_000;
    // Turn 3: prior turn had 0 cached tokens, so turn 3 starts cold again, still with 0 cache_evictions
    expect((await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);

    const meter = await t.proxy.finalize(b.meter_id, 5_000);
    expect(meter.cache_evictions).toBeUndefined();
    const reserves = t.journalLines().filter(l => l.kind === "reserve");
    expect(reserves[0]!.max_micros).toBe(674_160);
    expect(reserves[1]!.max_micros).toBe(Math.ceil(102_064 * 4 + 1_000 * 20));
    expect(reserves[2]!.max_micros).toBe(674_160);
  });

  test("upstream cache eviction mid-turn settles exact actual spend on LocalLedger + slot, journals cache_eviction, and permanently reverts slot to worst-case reserve", async () => {
    for (const streamed of [false, true]) {
      let clock = 2_000_000;
      let turn = 0;
      const t = setup(
        () => {
          turn++;
          const usage =
            turn === 1
              ? { input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 95_000, output_tokens: 200 }
              : turn === 2
                // Upstream evicted the cache mid-turn: 0 cache_read, 100k fresh cache_write + 2,000 output!
                // Actual spend: 100k * $5 + 2,000 * $20 = 540,000 micros > warm reserve 253,440 micros!
                ? { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 2_000 }
                : { input_tokens: 5_000, cache_read_input_tokens: 95_000, cache_creation_input_tokens: 0, output_tokens: 200 };
          return streamed ? sseAnthropic(usage, `msg_${turn}`) : okAnthropic(usage, `msg_${turn}`);
        },
        {
          maxOutputTokens: 8_192,
          cacheAwareReserve: true,
          cacheReserveMargin: 0.1,
          now: () => clock,
          count: async () => Response.json({ input_tokens: 100_000 }),
        },
      );
      const b = t.bind(5_000_000);
      const body = { ...cachedTurn(120_000, "5m", 8_192), ...(streamed ? { stream: true } : {}) };

      const r1 = await t.call(b.slot, b.token, "/anthropic/v1/messages", body);
      expect(r1.status).toBe(200);
      await r1.text();

      clock += 15_000;
      const r2 = await t.call(b.slot, b.token, "/anthropic/v1/messages", body);
      expect(r2.status).toBe(200);
      await r2.text();

      clock += 15_000;
      const r3 = await t.call(b.slot, b.token, "/anthropic/v1/messages", body);
      expect(r3.status).toBe(200);
      await r3.text();

      clock += 15_000;
      const r4 = await t.call(b.slot, b.token, "/anthropic/v1/messages", body);
      expect(r4.status).toBe(200);
      await r4.text();

      const meter = await t.proxy.finalize(b.meter_id, 5_000);
      expect(meter.cache_evictions).toBe(1);

      // Exact spend across 4 turns:
      // T1: 5k*$4 + 95k*$5 + 200*$20 = 499,000
      // T2 (eviction overrun): 100k*$5 + 2k*$20 = 540,000
      // T3: 5k*$4 + 95k*$0.20 + 200*$20 = 43,000
      // T4: 5k*$4 + 95k*$0.20 + 200*$20 = 43,000
      const expectedTotal = 499_000 + 540_000 + 43_000 + 43_000;
      expect(meter.micros).toBe(expectedTotal);
      expect(t.ledger.held(t.lease.lease_id)).toBe(expectedTotal);

      const lines = t.journalLines();
      const evictions = lines.filter(l => l.kind === "cache_eviction");
      expect(evictions).toHaveLength(1);
      expect(evictions[0]).toMatchObject({
        reserved_micros: 263_760,
        spent_micros: 540_000,
        overrun_micros: 540_000 - 263_760,
        warm_cached_tokens: 95_000,
      });

      // Ledger reserves always stay at cold worst-case 674,160; only Turn 2 had warm_reserve_micros = 263,760.
      const reserves = lines.filter(l => l.kind === "reserve");
      expect(reserves.map(r => r.max_micros)).toEqual([674_160, 674_160, 674_160, 674_160]);
      expect(reserves.map(r => r.warm_reserve_micros ?? null)).toEqual([null, 263_760, null, null]);
    }
  });

  test("post-eviction overrun enforces remaining slot allowance, and tight lease cap keeps cold liability inside CAP_STOP", async () => {
    let clock = 3_000_000;
    let turn = 0;
    const t = setup(
      () => {
        turn++;
        return okAnthropic(
          turn === 1
            ? { input_tokens: 5_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 5_000, output_tokens: 200 }
            : { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 2_000 },
        );
      },
      {
        maxOutputTokens: 8_192,
        cacheAwareReserve: true,
        now: () => clock,
        count: async () => Response.json({ input_tokens: 100_000 }),
        leaseCapMicros: 5_000_000,
      },
    );
    const b = t.bind(700_000);
    expect((await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    expect((await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    const r3 = await t.call(b.slot, b.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(r3.status).toBe(402);
    expect((await r3.json() as { code: string }).code).toBe("E_ALLOWANCE");
    expect(t.ledger.held(t.lease.lease_id)).toBe(67_000 + 540_000);

    // Tight lease ($0.70): T1 settles $0.067, T2's cold liability ($0.674) would breach the $0.70 lease -> refused with CAP_STOP.
    const tight = setup(
      () => okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 5_000, output_tokens: 200 }),
      {
        maxOutputTokens: 8_192,
        cacheAwareReserve: true,
        now: () => clock,
        count: async () => Response.json({ input_tokens: 100_000 }),
        leaseCapMicros: 700_000,
      },
    );
    const bt = tight.bind(700_000);
    expect((await tight.call(bt.slot, bt.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    const capped = await tight.call(bt.slot, bt.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(capped.status).toBe(402);
    expect((await capped.json() as { code: string }).code).toBe("CAP_STOP");
  });

  test("warm-cache safety guards: prefix mismatch, concurrent calls, send-time TTL drift, and unknown settlement cold liability", async () => {
    // 1. Prefix mismatch: changing the cached system block invalidates the warm discount.
    let clock = 4_000_000;
    const tPrefix = setup(
      () => okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 95_000, output_tokens: 100 }),
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => clock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bp = tPrefix.bind(5_000_000);
    expect((await tPrefix.call(bp.slot, bp.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    const differentSystem = {
      ...cachedTurn(120_000, "5m", 8_192),
      system: [{ type: "text", text: "different-system-prompt", cache_control: { type: "ephemeral" } }],
    };
    expect((await tPrefix.call(bp.slot, bp.token, "/anthropic/v1/messages", differentSystem)).status).toBe(200);
    const pReserves = tPrefix.journalLines().filter(l => l.kind === "reserve");
    expect(pReserves[1]!.warm_reserve_micros).toBeUndefined();

    // 2. Send-time TTL drift: a 3-minute upstream call plus 2-minute idle gap exceeds the 4-minute 5m TTL.
    let ttlClock = 5_000_000;
    const tTtl = setup(
      async () => {
        ttlClock += 3 * 60_000;
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 95_000, output_tokens: 100 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => ttlClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bt = tTtl.bind(5_000_000);
    expect((await tTtl.call(bt.slot, bt.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    ttlClock += 2 * 60_000;
    expect((await tTtl.call(bt.slot, bt.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    expect(tTtl.journalLines().filter(l => l.kind === "reserve")[1]!.warm_reserve_micros).toBeUndefined();

    // 3. Concurrent calls: only the first in-flight call on a warm slot gets warm discount; a concurrent call reserves cold.
    let releaseSecond!: () => void;
    let callNum = 0;
    const tConc = setup(
      async () => {
        callNum++;
        if (callNum === 2) await new Promise<void>((r) => { releaseSecond = r; });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 95_000, cache_creation_input_tokens: 0, output_tokens: 100 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => clock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bc = tConc.bind(5_000_000);
    expect((await tConc.call(bc.slot, bc.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    const p2 = tConc.call(bc.slot, bc.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    while (!releaseSecond) await Bun.sleep(5);
    const p3 = tConc.call(bc.slot, bc.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect((await p3).status).toBe(200);
    releaseSecond();
    expect((await p2).status).toBe(200);
    const cReserves = tConc.journalLines().filter(l => l.kind === "reserve");
    expect(cReserves[1]!.warm_reserve_micros).toBe(263_760);
    expect(cReserves[2]!.warm_reserve_micros).toBeUndefined();

    // 4. Unknown settlement on a warm-reserved call retains full cold worst-case liability in ledger + meter and disables future warm discounts.
    let unkTurn = 0;
    const tUnk = setup(
      async () => {
        unkTurn++;
        if (unkTurn === 2) throw new Error("connection reset mid-flight");
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 95_000, cache_creation_input_tokens: 0, output_tokens: 100 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => clock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bu = tUnk.bind(5_000_000);
    expect((await tUnk.call(bu.slot, bu.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    expect((await tUnk.call(bu.slot, bu.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(502);
    clock += 10_000;
    expect((await tUnk.call(bu.slot, bu.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    const uMeter = await tUnk.proxy.finalize(bu.meter_id, 5_000);
    const t1Spend = 5_000 * 4 + 95_000 * 0.2 + 100 * 20; // 41,000
    expect(uMeter.unknown).toBe(1);
    expect(uMeter.micros).toBe(t1Spend + 674_160 + t1Spend);
    expect(tUnk.ledger.held(tUnk.lease.lease_id)).toBe(t1Spend + 674_160 + t1Spend);
    const uReserves = tUnk.journalLines().filter(l => l.kind === "reserve");
    expect(uReserves[1]!.warm_reserve_micros).toBe(263_760);
    expect(uReserves[2]!.warm_reserve_micros).toBeUndefined();

    // 5. Mixed 5m + 1h breakpoints stay on conservative 5m TTL (expired at 10m), and top-level cache_control covers messages too.
    let mixClock = 6_000_000;
    const tMix = setup(
      () => okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 95_000, output_tokens: 100 }),
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => mixClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bm = tMix.bind(5_000_000);
    const mixedReq = {
      model: "claude-opus-5-5",
      max_tokens: 8_192,
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [{ role: "user", content: "first-turn" }],
    };
    expect((await tMix.call(bm.slot, bm.token, "/anthropic/v1/messages", mixedReq)).status).toBe(200);
    mixClock += 10_000;
    // Different conversation under top-level cache_control must NOT get warm discount.
    expect((await tMix.call(bm.slot, bm.token, "/anthropic/v1/messages", { ...mixedReq, messages: [{ role: "user", content: "replaced-turn" }] })).status).toBe(200);
    // Same prompt after 10 minutes (> 4m 5m-TTL, < 50m 1h-TTL) must revert to cold because mixed TTL uses 5m.
    mixClock += 10 * 60_000;
    expect((await tMix.call(bm.slot, bm.token, "/anthropic/v1/messages", { ...mixedReq, messages: [{ role: "user", content: "replaced-turn" }] })).status).toBe(200);
    const mReserves = tMix.journalLines().filter(l => l.kind === "reserve");
    expect(mReserves[1]!.warm_reserve_micros).toBeUndefined();
    expect(mReserves[2]!.warm_reserve_micros).toBeUndefined();

    // 6. OpenAI Responses prefix continuity and opaque previous_response_id exclusion.
    let oaiClock = 7_000_000;
    const tOai = setup(
      () => Response.json({ id: "resp_1", usage: { input_tokens: 100_000, input_tokens_details: { cached_tokens: 90_000 }, output_tokens: 100 } }),
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => oaiClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bo = tOai.bind(50_000_000, ["openai:gpt-6.2-sol"]);
    expect((await tOai.call(bo.slot, bo.token, "/openai/v1/responses", { model: "gpt-6.2-sol", max_output_tokens: 8_192, instructions: "sys", input: [{ role: "user", content: "u1" }] })).status).toBe(200);
    oaiClock += 10_000;
    // Extending input array preserves prefix -> warm reserve applied.
    expect((await tOai.call(bo.slot, bo.token, "/openai/v1/responses", { model: "gpt-6.2-sol", max_output_tokens: 8_192, instructions: "sys", input: [{ role: "user", content: "u1" }, { role: "assistant", content: "a1" }] })).status).toBe(200);
    oaiClock += 10_000;
    // Opaque previous_response_id disables warm discount.
    expect((await tOai.call(bo.slot, bo.token, "/openai/v1/responses", { model: "gpt-6.2-sol", max_output_tokens: 8_192, instructions: "sys", previous_response_id: "resp_other", input: [{ role: "user", content: "u1" }, { role: "assistant", content: "a1" }] })).status).toBe(200);
    const oReserves = tOai.journalLines().filter(l => l.kind === "reserve");
    expect(oReserves[1]!.warm_reserve_micros).toBeDefined();
    expect(oReserves[2]!.warm_reserve_micros).toBeUndefined();

    // 7. Usage-less 5xx on a warm-reserved call disables future warm caching without logging a false cache_eviction.
    let errTurn = 0;
    const t5xx = setup(
      () => {
        errTurn++;
        if (errTurn === 2) return new Response(JSON.stringify({ error: { type: "server_error", message: "boom" } }), { status: 503, headers: { "content-type": "application/json" } });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 95_000, cache_creation_input_tokens: 0, output_tokens: 100 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => clock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const b5 = t5xx.bind(5_000_000);
    expect((await t5xx.call(b5.slot, b5.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    expect((await t5xx.call(b5.slot, b5.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(502);
    const m5 = await t5xx.proxy.finalize(b5.meter_id, 5_000);
    expect(m5.cache_evictions).toBeUndefined();
    expect(t5xx.journalLines().filter(l => l.kind === "cache_eviction")).toHaveLength(0);

    // 8. Reservation queue waits for an in-flight warm call to settle and recomputes warm discount instead of returning 402 prematurely.
    let releaseWarm!: () => void;
    let qCall = 0;
    const tQueue = setup(
      async () => {
        qCall++;
        if (qCall === 2) await new Promise<void>((r) => { releaseWarm = r; });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 15_000, output_tokens: 500 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, cacheReserveMargin: 0.1, reservationWaitMs: 5_000, now: () => clock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bq = tQueue.bind(700_000);
    expect((await tQueue.call(bq.slot, bq.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    clock += 10_000;
    const qp2 = tQueue.call(bq.slot, bq.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    while (!releaseWarm) await Bun.sleep(5);
    const qp3 = tQueue.call(bq.slot, bq.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    await Bun.sleep(30);
    releaseWarm();
    expect((await qp2).status).toBe(200);
    expect((await qp3).status).toBe(200);

    // 9. Anthropic block-level breakpoint movement: moving cache_control earlier within one multi-block message
    // invalidates the warm discount, while moving it later across unchanged prefix blocks preserves the warm hit.
    let bpClock = 9_000_000;
    const tBp = setup(
      () => okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0, output_tokens: 100 }),
      { maxOutputTokens: 8_192, cacheAwareReserve: true, now: () => bpClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bbp = tBp.bind(50_000_000);
    const blkA = { type: "text", text: "prefix-block-0" };
    const blkB = { type: "text", text: "prefix-block-1" };
    const blkC = { type: "text", text: "prefix-block-2" };
    // Call 1: breakpoint on last block (index 2).
    expect((await tBp.call(bbp.slot, bbp.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [blkA, blkB, { ...blkC, cache_control: { type: "ephemeral" } }] }],
    })).status).toBe(200);
    bpClock += 10_000;
    // Call 2: breakpoint moved EARLIER to block 0 in the same message -> shorter cached prefix -> MUST revert to cold.
    expect((await tBp.call(bbp.slot, bbp.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [{ ...blkA, cache_control: { type: "ephemeral" } }, blkB, blkC] }],
    })).status).toBe(200);
    bpClock += 10_000;
    // Call 3: breakpoint moved LATER from block 0 to block 2 while block 0 is unchanged -> covers call 2's cached prefix -> warm hit.
    expect((await tBp.call(bbp.slot, bbp.token, "/anthropic/v1/messages", {
      model: "claude-opus-5-5",
      max_tokens: 8_192,
      messages: [{ role: "user", content: [blkA, blkB, { ...blkC, cache_control: { type: "ephemeral" } }] }],
    })).status).toBe(200);
    const bpReserves = tBp.journalLines().filter(l => l.kind === "reserve");
    expect(bpReserves[1]!.warm_reserve_micros).toBeUndefined();
    expect(bpReserves[2]!.warm_reserve_micros).toBeDefined();

    // 10. Retry-mode refusal & queue timeout classify using warmIfIdle (not cold slotReserve) when only warm fits beside settled spend.
    let retryClock = 11_000_000;
    let releaseRetry!: () => void;
    let rCall = 0;
    const tRetry = setup(
      async () => {
        rCall++;
        if (rCall === 2) await new Promise<void>((r) => { releaseRetry = r; });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 15_000, output_tokens: 500 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, cacheReserveMargin: 0.1, reservationBoundRetry: true, now: () => retryClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    // Allowance $0.70: call 1 settles ~$0.15; cold worst case ~$0.67 (> $0.55 remaining), warmIfIdle ~$0.27 (<= $0.55 remaining).
    const br = tRetry.bind(700_000);
    expect((await tRetry.call(br.slot, br.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    retryClock += 10_000;
    const rp2 = tRetry.call(br.slot, br.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    while (!releaseRetry) await Bun.sleep(5);
    const rp3 = await tRetry.call(br.slot, br.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(rp3.status).toBe(429);
    expect(await rp3.text()).toContain("E_H2H_RESERVATION_BOUND");
    releaseRetry();
    expect((await rp2).status).toBe(200);
    // Queue timeout case: allowance $0.70 with waitMs 40ms (no reservationBoundRetry) times out with 504 UPSTREAM instead of terminal 402 E_ALLOWANCE.
    let releaseTimeout!: () => void;
    let tCall = 0;
    const tTimeout = setup(
      async () => {
        tCall++;
        if (tCall === 2) await new Promise<void>((r) => { releaseTimeout = r; });
        return okAnthropic({ input_tokens: 5_000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 15_000, output_tokens: 500 });
      },
      { maxOutputTokens: 8_192, cacheAwareReserve: true, cacheReserveMargin: 0.1, reservationWaitMs: 40, now: () => retryClock, count: async () => Response.json({ input_tokens: 100_000 }) },
    );
    const bto = tTimeout.bind(700_000);
    expect((await tTimeout.call(bto.slot, bto.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(200);
    retryClock += 10_000;
    const tp2 = tTimeout.call(bto.slot, bto.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    while (!releaseTimeout) await Bun.sleep(5);
    const tp3 = await tTimeout.call(bto.slot, bto.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192));
    expect(tp3.status).toBe(504);
    expect(await tp3.text()).toContain("UPSTREAM");
    releaseTimeout();
    expect((await tp2).status).toBe(200);
    // Negative case: when allowance ($0.20) cannot hold even warmIfIdle beside settled spend, retry mode returns terminal 402 E_ALLOWANCE.
    const brTight = tRetry.bind(200_000);
    expect((await tRetry.call(brTight.slot, brTight.token, "/anthropic/v1/messages", cachedTurn(120_000, "5m", 8_192))).status).toBe(402);
  });
});
