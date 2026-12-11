// Keyless tests for dated price rows and batch rates in src/runner/pricing/prices.ts (workbench plan v2, section 3.1):
// settlement at the row in force when a call was made, reservation at the highest row in force inside a lease's life,
// and no change ever applied backwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CHAT_PRICES, chatPrice, maxPriceOverWindow, OPENROUTER_MODELS, openRouterRouting, PriceError, priceAt, priceRequest, reservationMicros, usageCost, type ChatPrice } from "../../src/runner/pricing/prices.ts";

const ID = "anthropic:test-dated-row";
const FROM = "2026-12-01T08:00:00Z";
const ROW: ChatPrice = {
  input: 1,
  output: 5,
  cache_read: 0.1,
  long: { above_input_tokens: 200_000, input: 2, output: 7.5 },
  batch: { input: 0.5, output: 2.5, cache_read: 0.05 },
  schedule: [
    { from: FROM, price: { input: 1.5, output: 6, cache_read: 0.15, cache_write: 2, batch: { input: 0.75, output: 3, cache_read: 0.075 } } },
    { from: "2026-12-10T00:00:00Z", price: { input: 0.8, output: 4, batch: { input: 0.4, output: 2 } } },
    { from: "2026-12-20T00:00:00Z", price: { input: 0.8, output: 4 } },
  ],
};

beforeAll(() => {
  CHAT_PRICES[ID] = ROW;
});
afterAll(() => {
  delete CHAT_PRICES[ID];
});

describe("priceAt: the row in force when the call was made", () => {
  test("before the first from, the row's own rates; at from and after, the entry's; the boundary instant takes the new rate", () => {
    expect(priceAt(ID, "2026-12-01T07:59:59.999Z")).toEqual({ input: 1, output: 5, cache_read: 0.1, long: { above_input_tokens: 200_000, input: 2, output: 7.5 } });
    expect(priceAt(ID, FROM)).toEqual({ input: 1.5, output: 6, cache_read: 0.15, cache_write: 2 });
    expect(priceAt(ID, "2026-12-05T00:00:00Z")).toMatchObject({ input: 1.5, output: 6 });
    expect(priceAt(ID, "2026-12-10T00:00:00Z")).toEqual({ input: 0.8, output: 4 });
  });

  test("batch mode reads the batch rates in force, and is null when the entry in force has none", () => {
    expect(priceAt(ID, "2026-11-30T00:00:00Z", "batch")).toEqual({ input: 0.5, output: 2.5, cache_read: 0.05 });
    expect(priceAt(ID, FROM, "batch")).toEqual({ input: 0.75, output: 3, cache_read: 0.075 });
    expect(priceAt(ID, "2026-12-21T00:00:00Z", "batch")).toBeNull();
  });

  test("never retroactive: a call made before a change is priced at the old row, whenever it is settled", () => {
    const callAt = "2026-12-01T07:00:00Z";
    const before = priceAt(ID, callAt, "batch");
    expect(before).toEqual(priceAt(ID, callAt, "batch"));
    expect(before!.input).toBe(0.5);
    expect(priceAt(ID, "2026-12-02T00:00:00Z", "batch")!.input).toBe(0.75);
  });

  test("a model with no row is null; a time that is not ISO-8601 UTC is refused", () => {
    expect(priceAt("anthropic:no-such-model", FROM)).toBeNull();
    for (const bad of ["2026-12-01", "2026-12-01T08:00:00+01:00", "tomorrow", ""]) expect(() => priceAt(ID, bad)).toThrow(PriceError);
  });

  test("a dated snapshot id reads its family's row, as chatPrice always has", () => {
    expect(priceAt("openai:gpt-6.2-astra-2026-11-01", FROM, "batch")).toEqual(priceAt("openai:gpt-6.2-astra", FROM, "batch"));
  });

  test("chatPrice is priceAt at the given moment, standard rates", () => {
    expect(chatPrice(ID, new Date(FROM))).toEqual(priceAt(ID, FROM)!);
    expect(chatPrice(ID, new Date("2026-11-01T00:00:00Z"))!.input).toBe(1);
  });

  test("a schedule out of order or with a non-UTC from is refused, not read", () => {
    CHAT_PRICES["anthropic:test-bad-order"] = { input: 1, output: 1, schedule: [{ from: "2026-12-02T00:00:00Z", price: { input: 2, output: 2 } }, { from: "2026-12-01T00:00:00Z", price: { input: 3, output: 3 } }] };
    CHAT_PRICES["anthropic:test-bad-zone"] = { input: 1, output: 1, schedule: [{ from: "2026-12-02 00:00", price: { input: 2, output: 2 } }] };
    try {
      expect(() => priceAt("anthropic:test-bad-order", FROM)).toThrow(/ascending/);
      expect(() => priceAt("anthropic:test-bad-zone", FROM)).toThrow(PriceError);
    } finally {
      delete CHAT_PRICES["anthropic:test-bad-order"];
      delete CHAT_PRICES["anthropic:test-bad-zone"];
    }
  });
});

describe("maxPriceOverWindow: the reservation never under-reserves", () => {
  test("a step-up inside the lease's life reserves at the higher rate; a window that ends before it does not", () => {
    expect(maxPriceOverWindow(ID, "2026-11-30T12:00:00Z", "2026-12-01T18:00:00Z", "batch")).toEqual({ input: 0.75, output: 3, cache_read: 0.075 });
    expect(maxPriceOverWindow(ID, "2026-11-30T12:00:00Z", "2026-12-01T07:59:59Z", "batch")).toEqual({ input: 0.5, output: 2.5, cache_read: 0.05 });
    expect(maxPriceOverWindow(ID, "2026-11-30T12:00:00Z", FROM, "batch")!.input).toBe(0.75);
  });

  test("a step-down inside the window keeps the higher rate in force at the start; a set with no cache-read rate counts its reads at its input rate", () => {
    expect(maxPriceOverWindow(ID, "2026-12-09T12:00:00Z", "2026-12-11T00:00:00Z", "batch")).toEqual({ input: 0.75, output: 3, cache_read: 0.4 });
  });

  test("per token kind: a cache rate a set leaves out counts at that set's input rate, and long rates cover every set at that length", () => {
    const w = maxPriceOverWindow(ID, "2026-11-30T12:00:00Z", "2026-12-01T18:00:00Z")!;
    expect(w).toEqual({ input: 1.5, output: 6, cache_read: 0.15, cache_write: 2, long: { above_input_tokens: 200_000, input: 2, output: 7.5, cache_read: 2, cache_write: 2 } });
  });

  test("batch mode is null when any set in the window has no batch rates, so a batch over that window is refused", () => {
    expect(maxPriceOverWindow(ID, "2026-12-19T00:00:00Z", "2026-12-21T00:00:00Z", "batch")).toBeNull();
    expect(maxPriceOverWindow(ID, "2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z", "batch")).toEqual({ input: 0.4, output: 2 });
  });

  test("a window that ends before it starts is refused; a zero-length window is the row in force then", () => {
    expect(() => maxPriceOverWindow(ID, FROM, "2026-11-30T00:00:00Z")).toThrow(PriceError);
    expect(maxPriceOverWindow(ID, FROM, FROM)).toEqual(priceAt(ID, FROM)!);
  });
});

describe("the table's own rows", () => {
  test("Anthropic batch rates are half of every standard rate, long-prompt rates included", () => {
    for (const [id, row] of Object.entries(CHAT_PRICES).filter(([id]) => id.startsWith("anthropic:") && id !== ID)) {
      expect([id, row.batch]).toEqual([id, { input: row.input / 2, output: row.output / 2, cache_read: row.cache_read! / 2, cache_write: row.cache_write! / 2, ...(row.long ? { long: { above_input_tokens: row.long.above_input_tokens, input: row.long.input / 2, output: row.long.output / 2, cache_read: row.long.cache_read! / 2, cache_write: row.long.cache_write! / 2 } } : {}) }]);
    }
  });

  test("OpenAI batch rows are half the standard short rates and keep the standard long rates; OpenRouter rows have no batch rates", () => {
    for (const id of ["openai:gpt-6.3-astra", "openai:gpt-6.2-astra", "openai:gpt-6.2-sol", "openai:gpt-6-astra"]) {
      const row = CHAT_PRICES[id]!;
      expect([id, row.batch]).toEqual([id, { input: row.input / 2, output: row.output / 2, cache_read: row.cache_read! / 2, cache_write: row.cache_write! / 2, long: row.long }]);
    }
    expect(CHAT_PRICES["openai:gpt-5.5"]!.batch).toBeUndefined();
    for (const [id, row] of Object.entries(CHAT_PRICES).filter(([id]) => id.startsWith("openrouter:"))) expect([id, row.batch]).toEqual([id, undefined]);
  });

  test("every schedule in the table reads, and the Neon and Grok 4.7 rows are unchanged", () => {
    for (const id of Object.keys(CHAT_PRICES)) expect(() => maxPriceOverWindow(id, "2026-11-01T00:00:00Z", "2027-12-31T00:00:00Z")).not.toThrow();
    expect(OPENROUTER_MODELS["google/gemini-4-neon"]).toEqual({ input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex"], image: 0.000003 });
    expect(OPENROUTER_MODELS["x-ai/grok-4.7"]).toEqual({ input: 2, output: 6, cache_read: 0.5, long: { above_input_tokens: 200_000, input: 4, output: 12, cache_read: 1 }, providers: ["xai"], zdr: true });
  });

  test("a row's routing survives a lookup, so OpenRouter's pin and max price still come from the row", () => {
    const { schedule: _dated, ...own } = OPENROUTER_MODELS["google/gemini-4-carbon"]!;
    expect(priceAt("openrouter:google/gemini-4-carbon", FROM)).toEqual(own);
    expect(own).toEqual({ input: 2, output: 10, cache_read: 0.1, cache_write: 0.1875, providers: ["google-vertex"], image: 0.000002 });
  });
});

// The two rows whose OpenRouter price changed on 2026-12-08: particle-1 fell, Carbon doubled. Every instant here is
// pinned, so these hold whatever the wall clock says.
describe("the rows dated 2026-12-08: particle-1 and Carbon", () => {
  const CHANGE = "2026-12-08T00:00:00Z";
  const BEFORE = "2026-12-07T23:59:59.999Z";
  const AFTER = "2026-12-20T12:00:00Z";
  const PARTICLE = "openrouter:particle-ai/particle-1";
  const CARBON = "openrouter:google/gemini-4-carbon";
  const OLD_PARTICLE = { input: 0.1, output: 1, cache_read: 0.003, providers: ["particle-ai"] };
  const NEW_PARTICLE = { input: 0.07, output: 0.5, cache_read: 0.03, providers: ["particle-ai"] };
  const OLD_CARBON = { input: 2, output: 10, cache_read: 0.1, cache_write: 0.1875, providers: ["google-vertex"], image: 0.000002 };
  const NEW_CARBON = { input: 4, output: 20, cache_read: 0.2, cache_write: 0.375, providers: ["google-vertex"], image: 0.000004 };

  test("before the change each row pays its old rates; at the instant of the change and after, its new ones", () => {
    expect([priceAt(PARTICLE, "2026-10-30T00:00:00Z"), priceAt(PARTICLE, BEFORE)]).toEqual([OLD_PARTICLE, OLD_PARTICLE]);
    expect([priceAt(PARTICLE, CHANGE), priceAt(PARTICLE, AFTER)]).toEqual([NEW_PARTICLE, NEW_PARTICLE]);
    expect([priceAt(CARBON, "2026-11-15T03:37:00Z"), priceAt(CARBON, BEFORE)]).toEqual([OLD_CARBON, OLD_CARBON]);
    expect([priceAt(CARBON, CHANGE), priceAt(CARBON, AFTER)]).toEqual([NEW_CARBON, NEW_CARBON]);
  });

  test("a live lookup takes the row in force at its clock, and the base rows are the old rates, untouched", () => {
    expect(chatPrice(PARTICLE, new Date(BEFORE))).toEqual(OLD_PARTICLE);
    expect(chatPrice(PARTICLE, new Date(CHANGE))).toEqual(NEW_PARTICLE);
    expect(chatPrice(CARBON, new Date(BEFORE))).toEqual(OLD_CARBON);
    expect(chatPrice(CARBON, new Date(AFTER))).toEqual(NEW_CARBON);
    const { schedule: particleDated, ...particle } = OPENROUTER_MODELS["particle-ai/particle-1"]!;
    const { schedule: carbonDated, ...carbon } = OPENROUTER_MODELS["google/gemini-4-carbon"]!;
    expect([particle, carbon]).toEqual([OLD_PARTICLE, OLD_CARBON]);
    expect(particleDated).toEqual([{ from: CHANGE, price: { input: 0.07, output: 0.5, cache_read: 0.03 } }]);
    expect(carbonDated).toEqual([{ from: CHANGE, price: { input: 4, output: 20, cache_read: 0.2, cache_write: 0.375, image: 0.000004 } }]);
  });

  test("the routing a call sends follows the row in force: max_price moves with the rates, and Carbon's image price never drops to 0", () => {
    expect(openRouterRouting(priceAt(PARTICLE, BEFORE)!)).toEqual({ only: ["particle-ai"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 0.1, completion: 1, request: 0, image: 0 } });
    expect(openRouterRouting(priceAt(PARTICLE, CHANGE)!)).toEqual({ only: ["particle-ai"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 0.07, completion: 0.5, request: 0, image: 0 } });
    expect(JSON.stringify(openRouterRouting(priceAt(CARBON, BEFORE)!))).toBe('{"only":["google-vertex"],"allow_fallbacks":false,"data_collection":"deny","max_price":{"prompt":2,"completion":10,"request":0,"image":0.000002}}');
    expect(JSON.stringify(openRouterRouting(priceAt(CARBON, CHANGE)!))).toBe('{"only":["google-vertex"],"allow_fallbacks":false,"data_collection":"deny","max_price":{"prompt":4,"completion":20,"request":0,"image":0.000004}}');
    expect(openRouterRouting(priceAt(CARBON, AFTER)!).max_price.image).toBeGreaterThan(0);
  });

  test("a call settles at the rates in force when it was made, on either side of the change", () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } };
    const cost = (id: string, at: string) => usageCost({ provider: "openrouter", model: id, format: "openai", cacheWrite: "none", inputTokens: 0, maxOutputTokens: 0, ...priceAt(id, at)! }, usage)!.micros;
    // 600 fresh input, 400 cache read, 200 output.
    expect(cost(PARTICLE, BEFORE)).toBe(Math.ceil(600 * 0.1 + 400 * 0.003 + 200 * 1));
    expect(cost(PARTICLE, CHANGE)).toBe(Math.ceil(600 * 0.07 + 400 * 0.03 + 200 * 0.5));
    expect(cost(CARBON, BEFORE)).toBe(600 * 2 + 400 * 0.1 + 200 * 10);
    expect(cost(CARBON, AFTER)).toBe(600 * 4 + 400 * 0.2 + 200 * 20);
  });

  test("a window that straddles the change reserves at the higher rate of each kind, and one on a single side at that side's", () => {
    expect(maxPriceOverWindow(PARTICLE, "2026-12-07T12:00:00Z", "2026-12-08T12:00:00Z")).toEqual({ input: 0.1, output: 1, cache_read: 0.03, providers: ["particle-ai"] });
    expect(maxPriceOverWindow(CARBON, "2026-12-07T12:00:00Z", "2026-12-08T12:00:00Z")).toEqual(NEW_CARBON);
    expect(maxPriceOverWindow(PARTICLE, "2026-12-01T00:00:00Z", BEFORE)).toEqual(OLD_PARTICLE);
    expect(maxPriceOverWindow(CARBON, "2026-12-01T00:00:00Z", BEFORE)).toEqual(OLD_CARBON);
    expect(maxPriceOverWindow(PARTICLE, CHANGE, AFTER)).toEqual(NEW_PARTICLE);
    expect(maxPriceOverWindow(CARBON, CHANGE, AFTER)).toEqual(NEW_CARBON);
    // A window that ends exactly on the change takes it in, since a call at that instant pays the new rates.
    expect(maxPriceOverWindow(CARBON, "2026-12-07T00:00:00Z", CHANGE)).toEqual(NEW_CARBON);
  });

  test("a request priced now reserves at the row in force now", () => {
    const now = chatPrice(CARBON)!;
    const price = priceRequest("openrouter", { model: "google/gemini-4-carbon", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }, 1000, "/v1/chat/completions");
    expect([price.input, price.output]).toEqual([now.input, now.output]);
    expect(reservationMicros(price)).toBe(Math.ceil(price.inputTokens * Math.max(now.input, now.cache_write ?? 0) + 1000 * now.output));
  });
});

describe("GPT-6.3 Astra pricing and historical Astra preservation", () => {
  test("openai:gpt-6.3-astra prices at $8/$40/$0.40 per MTok (standard, 272K long, 50% batch, dated snapshot) while preserving gpt-6.2-astra and gpt-6-astra", () => {
    const at = "2026-12-11T00:00:00Z";
    expect(priceAt("openai:gpt-6.3-astra", at)).toEqual({
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 10,
      long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 },
    });
    expect(priceAt("openai:gpt-6.3-astra", at, "batch")).toEqual({
      input: 4,
      output: 20,
      cache_read: 0.2,
      cache_write: 5,
      long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 },
    });
    expect(priceAt("openai:gpt-6.3-astra-2026-12-11", at)).toEqual(priceAt("openai:gpt-6.3-astra", at));

    // 1M fresh input + 1M cached input + 1M output: $8 + $0.40 + $40 = $48.40 (48,400,000 micros)
    // Using small counts under 272K long threshold: 1000 input (400 cached, 600 fresh) + 200 output
    const req = priceRequest("openai", { model: "gpt-6.3-astra", max_output_tokens: 2000, input: [{ role: "user", content: "hi" }] }, 2000, "/v1/responses");
    expect([req.input, req.output, req.cache_read, req.cache_write]).toEqual([8, 40, 0.4, 10]);
    const settled = usageCost(req, { input_tokens: 1000, output_tokens: 200, input_tokens_details: { cached_tokens: 400 } })!;
    expect(settled.micros).toBe(Math.ceil(600 * 8 + 400 * 0.4 + 200 * 40));

    // Historical Astra rows remain intact so historical logs and frozen replays continue to price cleanly.
    expect(priceAt("openai:gpt-6.2-astra", at)).toEqual({
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 10,
      long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 },
    });
    expect(priceAt("openai:gpt-6-astra", at)).toEqual({
      input: 10,
      output: 50,
      cache_read: 1,
      cache_write: 12.5,
      long: { above_input_tokens: 272_000, input: 20, output: 75, cache_read: 2, cache_write: 25 },
    });
  });
});
