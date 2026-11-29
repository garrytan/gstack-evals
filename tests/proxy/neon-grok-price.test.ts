// Copyright (c) 2026 Garry Tan. MIT License.
// Gemini 4 Neon's and Grok 4.7's OpenRouter price rows: the rates the endpoints API listed on 2026-11-29, the routing each
// row sends, and a call to each priced from its own usage.
import { expect, test } from "bun:test";
import { chatPrice, openRouterRouting, priceRequest, usageCost } from "../../src/runner/pricing/prices.ts";
import { routable } from "../../src/runner/proxy/metering-proxy.ts";

test("Gemini 4 Neon has Google Vertex's listed rates and is pinned to google-vertex", () => {
  const row = chatPrice("openrouter:google/gemini-4-neon")!;
  expect(row).toEqual({ input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex"], image: 0.000003 });
  expect(openRouterRouting(row)).toEqual({ only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 3, completion: 15, request: 0, image: 0.000003 } });
  expect(routable("openrouter", "google/gemini-4-neon")).toBe(true);
});

test("Grok 4.7 has xAI's listed rates, its long-prompt rates past 200,000 tokens, and is pinned to xai", () => {
  const row = chatPrice("openrouter:x-ai/grok-4.7")!;
  expect(row).toEqual({ input: 2, output: 6, cache_read: 0.5, long: { above_input_tokens: 200_000, input: 4, output: 12, cache_read: 1 }, providers: ["xai"] });
  expect(openRouterRouting(row)).toEqual({ only: ["xai"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 4, completion: 12, request: 0, image: 0 } });
  expect(routable("openrouter", "x-ai/grok-4.7")).toBe(true);
});

test("a Neon chat call is priced from its reported usage", () => {
  const body = { model: "google/gemini-4-neon", messages: [{ role: "user", content: "Label this diff." }] };
  const usage = { prompt_tokens: 100_000, completion_tokens: 2_000, prompt_tokens_details: { cached_tokens: 20_000 } };
  expect(usageCost(priceRequest("openrouter", body, 4_000, "/v1/chat/completions"), usage)!.micros).toBe(80_000 * 3 + 20_000 * 0.15 + 2_000 * 15);
});

test("a Grok 4.7 call past 200,000 prompt tokens is billed at the long rates for the whole request", () => {
  const body = { model: "x-ai/grok-4.7", messages: [{ role: "user", content: "Label this diff." }] };
  const short = { prompt_tokens: 100_000, completion_tokens: 1_000, prompt_tokens_details: { cached_tokens: 0 } };
  const long = { prompt_tokens: 250_000, completion_tokens: 1_000, prompt_tokens_details: { cached_tokens: 50_000 } };
  const price = priceRequest("openrouter", body, 4_000, "/v1/chat/completions");
  expect(usageCost(price, short)!.micros).toBe(100_000 * 2 + 1_000 * 6);
  expect(usageCost(price, long)!.micros).toBe(200_000 * 4 + 50_000 * 1 + 1_000 * 12);
});
