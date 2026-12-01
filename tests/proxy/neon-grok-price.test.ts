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

test("Grok 4.7 has xAI's listed rates, its long-prompt rates past 200,000 tokens, and is pinned to xai with zdr: true", () => {
  const row = chatPrice("openrouter:x-ai/grok-4.7")!;
  expect(row).toEqual({ input: 2, output: 6, cache_read: 0.5, long: { above_input_tokens: 200_000, input: 4, output: 12, cache_read: 1 }, providers: ["xai"], zdr: true });
  expect(openRouterRouting(row)).toEqual({ only: ["xai"], allow_fallbacks: false, zdr: true, data_collection: "deny", max_price: { prompt: 4, completion: 12, request: 0, image: 0 } });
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

test("DeepSeek V4 Pro and Muse Spark 1.3 backup panel rows pin exact ZDR endpoints with zdr: true and exact listed rates", () => {
  const ds = chatPrice("openrouter:deepseek/deepseek-v4-pro")!;
  expect(ds).toEqual({ input: 1.3, output: 2.6, cache_read: 0.1, providers: ["deepinfra/fp8"], quantizations: ["fp8"], zdr: true });
  expect(openRouterRouting(ds)).toEqual({ only: ["deepinfra/fp8"], allow_fallbacks: false, quantizations: ["fp8"], zdr: true, data_collection: "deny", max_price: { prompt: 1.3, completion: 2.6, request: 0, image: 0 } });
  expect(routable("openrouter", "deepseek/deepseek-v4-pro")).toBe(true);
  const dsUsage = { prompt_tokens: 100_000, completion_tokens: 2_000, prompt_tokens_details: { cached_tokens: 20_000 } };
  expect(usageCost(priceRequest("openrouter", { model: "deepseek/deepseek-v4-pro", messages: [{ role: "user", content: "Label this." }] }, 4_000, "/v1/chat/completions"), dsUsage)!.micros).toBe(80_000 * 1.3 + 20_000 * 0.1 + 2_000 * 2.6);

  const muse = chatPrice("openrouter:meta/muse-spark-1.3")!;
  expect(muse).toEqual({ input: 1.25, output: 4.25, cache_read: 0.15, providers: ["google-vertex/global"], zdr: true });
  expect(openRouterRouting(muse)).toEqual({ only: ["google-vertex/global"], allow_fallbacks: false, zdr: true, data_collection: "deny", max_price: { prompt: 1.25, completion: 4.25, request: 0, image: 0 } });
  expect(routable("openrouter", "meta/muse-spark-1.3")).toBe(true);
  expect(usageCost(priceRequest("openrouter", { model: "meta/muse-spark-1.3", messages: [{ role: "user", content: "Label this." }] }, 4_000, "/v1/chat/completions"), dsUsage)!.micros).toBe(80_000 * 1.25 + 20_000 * 0.15 + 2_000 * 4.25);
});

test("usageCost records thinking_tokens under reasoning for Gemini 4 Neon Messages and Chat usage without changing billed micros", () => {
  const msgPrice = priceRequest("openrouter", { model: "google/gemini-4-neon", max_tokens: 4_000, messages: [{ role: "user", content: "Review this diff." }] }, 4_000, "/v1/messages");
  const msgUsage = {
    input_tokens: 10_000,
    cache_read_input_tokens: 40_000,
    cache_creation_input_tokens: 0,
    output_tokens: 3_500,
    output_tokens_details: { thinking_tokens: 2_800 },
  };
  const msgCost = usageCost(msgPrice, msgUsage)!;
  expect(msgCost.usage).toEqual({ input: 10_000, output: 700, reasoning: 2_800, cache_read: 40_000, cache_write: 0 });
  expect(msgCost.micros).toBe(10_000 * 3 + 40_000 * 0.15 + 3_500 * 15);

  const chatPriceReq = priceRequest("openrouter", { model: "google/gemini-4-neon", messages: [{ role: "user", content: "Review this diff." }] }, 4_000, "/v1/chat/completions");
  const chatUsage = {
    prompt_tokens: 50_000,
    completion_tokens: 2_000,
    prompt_tokens_details: { cached_tokens: 20_000 },
    completion_tokens_details: { thinking_tokens: 1_400 },
  };
  const chatCost = usageCost(chatPriceReq, chatUsage)!;
  expect(chatCost.usage).toEqual({ input: 30_000, output: 600, reasoning: 1_400, cache_read: 20_000, cache_write: 0 });
  expect(chatCost.micros).toBe(30_000 * 3 + 20_000 * 0.15 + 2_000 * 15);

  const clamped = usageCost(msgPrice, { input_tokens: 1_000, output_tokens: 500, output_tokens_details: { thinking_tokens: 900 } })!;
  expect(clamped.usage.reasoning).toBe(500);
  expect(clamped.usage.output).toBe(0);
});
