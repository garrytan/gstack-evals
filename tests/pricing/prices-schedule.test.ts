// Keyless tests for dated price rows and batch rates in src/runner/pricing/prices.ts (workbench plan v2, section 3.1):
// settlement at the row in force when a call was made, reservation at the highest row in force inside a lease's life,
// and no change ever applied backwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CHAT_PRICES, chatPrice, maxPriceOverWindow, OPENROUTER_MODELS, PriceError, priceAt, type ChatPrice } from "../../src/runner/pricing/prices.ts";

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
    for (const id of ["openai:gpt-6.2-astra", "openai:gpt-6.2-sol", "openai:gpt-6-astra"]) {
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
    expect(priceAt("openrouter:google/gemini-4-carbon", FROM)).toEqual(OPENROUTER_MODELS["google/gemini-4-carbon"]!);
  });
});
