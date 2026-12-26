// Copyright (c) 2026 Garry Tan. MIT License.
// Vendored from harness-evals (https://github.com/garrytan/harness-evals) runner/ledger/budget-ledger.ts at 70cb3d019,
// the pricing section only: CHAT_PRICE_OVERRIDES, chatPrice, priceRequest, reservationUsd, usageCost and sseUsage.
// Changes from upstream (U3):
// - Anthropic Messages, OpenAI and OpenRouter chat and Responses, and OpenRouter's Anthropic-compatible Messages, only. Embeddings, rerank, Gemini, Groq
//   and TypeSafe pricing are dropped, and so is the fallback to gbrain's canonical table: a model missing here is refused,
//   never priced from another table.
// - Rows kept for the current generation of each family plus the ids the plan names; Sonnet rows stay so a caller's own
//   policy can allow it, and the model allowlist, not this table, enforces the no-Sonnet default.
// - Money is integer micro-dollars: reservationMicros and usageCost round up. usageCost returns TokenUsage
//   (src/types.ts), with reasoning tokens split out of output tokens.
// - priceRequest throws PriceError instead of BudgetExceededError, takes the provider, not a URL, and bounds input at one
//   token per byte of the outgoing body (upstream's proxy applied the same floor on top of a 3-bytes-per-token estimate).
// - Inputs the provider bills beyond their bytes (remote media, stored files, hosted tools) are refused, and Anthropic's
//   one-hour cache writes are priced at twice input, in the reservation and the settlement.
// - The request-shape refusals are refuseRequestShape, which the metering proxy also runs on its free POST routes;
//   mcp_servers, an mcp_toolset tool and OpenAI's web_search_options are refused by name. A reason quotes a client value
//   only as a short token of letters, digits and _.-, so an unusual value never reaches the 402 or the journal.
// - TypeSafe's System One (decision routing, B3) is priced again, for the pinned Jev versions only: input tokens at the row,
//   output free, and a reservation that bounds every question reading the whole request at one token per byte.
// - removeWebSearchTools takes the hosted web_search tool alone out of a request's tools lists, wherever the hosted-tool
//   rule would find it, and names what it took. The metering proxy runs it only on a cell voice's requests, and only when
//   its run turns that on (the review-models eval, prereg 2026-11-24-geva-590 section 3); every other hosted tool, and
//   web_search from any other caller, is still refused.

import type { TokenUsage } from "../../types.ts";

export type Provider = "anthropic" | "openai" | "openrouter";
/** Every provider the metering proxy meters: the chat providers and TypeSafe's System One. */
export type MeteredProvider = Provider | "typesafe";

export interface TokenPrices {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

/** The rates a Message Batches (Anthropic) or Batch API (OpenAI) call pays, with their own long-prompt rates where the row has them. */
export interface BatchPrices extends TokenPrices {
  long?: TokenPrices & { above_input_tokens: number };
}

/** The rates a schedule entry sets. A row's providers, quantizations and route stay the row's own. */
export interface DatedPrices extends TokenPrices {
  long?: TokenPrices & { above_input_tokens: number };
  image?: number;
  batch?: BatchPrices;
}

/**
 * A dated price change: from `from` (ISO-8601 UTC, ending in Z) until the next entry's `from`, the row's rates are `price`.
 * Before the first entry the row's own rates apply. A change merges as an entry before its date and is never retroactive.
 */
export interface ScheduledPrice {
  from: string;
  price: DatedPrices;
}

/** A model whose prompts over above_input_tokens (cache reads and writes included) are billed at other rates for the whole request. */
export interface ChatPrice extends TokenPrices {
  long?: TokenPrices & { above_input_tokens: number };
  /** Anthropic and OpenAI only: the batch rates. A row without them has no batch price, and a batch call to it is refused. OpenRouter has no batch API. */
  batch?: BatchPrices;
  /** Dated changes to the row's rates, in ascending order of from (priceAt, maxPriceOverWindow). */
  schedule?: ScheduledPrice[];
  /** OpenRouter only: the providers OpenRouter may route the model to, with no fallback to others. */
  providers?: string[];
  /** OpenRouter only: the quantizations OpenRouter may route the model to. */
  quantizations?: string[];
  /** OpenRouter only: require Zero Data Retention (provider.zdr: true) so Safety Retention endpoints are excluded. */
  zdr?: boolean;
  /** OpenRouter only: the image price the pinned endpoint lists on OpenRouter's endpoints API, in its units, sent as max_price.image. OpenRouter's max-price filter drops an endpoint whose listed image price is above max_price.image, so a row whose endpoint lists one carries it; a row without one sends 0. */
  image?: number;
}

/**
 * OpenRouter models by OpenRouter id, at list prices in USD per 1M tokens. To add an open-weight ladder slot, add one row
 * with the prices on its OpenRouter model page, and providers to pin the route when one provider sets the row's price.
 * The proxy sends the row's input and output prices as OpenRouter's max_price, or its long-prompt prices where those are
 * higher, so OpenRouter never routes the call to a provider that bills above the row at any prompt length.
 */
export const OPENROUTER_MODELS: Record<string, ChatPrice> = {
  // OpenRouter's models API (https://openrouter.ai/api/v1/models), read 2026-10-30: $0.10 input, $1 output, $0.003 cache read.
  // The row's own rates stand for every call before 2026-12-08T00:00:00Z. OpenRouter's endpoints API
  // (https://openrouter.ai/api/v1/models/particle-ai/particle-1/endpoints), read 2026-12-08T00:11Z, lists its one endpoint
  // (particle-ai/us) at $0.07 input, $0.50 output and $0.03 cache read, with no cache-write or image price, so the schedule
  // entry carries those three rates from that date on.
  "particle-ai/particle-1": { input: 0.1, output: 1, cache_read: 0.003, providers: ["particle-ai"], schedule: [{ from: "2026-12-08T00:00:00Z", price: { input: 0.07, output: 0.5, cache_read: 0.03 } }] },
  // inference.net, a zero-retention host that serves it at fp8, at its price on OpenRouter's endpoints list for this model, read
  // 2026-10-31: $0.08 input, $0.55 output, $0.008 cache read. DeepSeek's own endpoint may train on prompts, so data_collection deny
  // leaves it no route; the rung runs on a third-party fp8 host instead (GST-575, the Captain's option B).
  "deepseek/deepseek-v4.1-flash-1017": { input: 0.08, output: 0.55, cache_read: 0.008, providers: ["inference-net"], quantizations: ["fp8"] },
  // GPT-6.1 Sol as a model under test on the Claude Code host (R54, GST-1019). OpenRouter's models API
  // (https://openrouter.ai/api/v1/models), read 2026-11-02T16:38:39Z: $2 input, $10 output, $0.10 cache read and $2.50 cache
  // write, and $4, $15, $0.20 and $5 past 272,000 prompt tokens (its min_prompt_tokens override). Its endpoints API, read at the
  // same time, lists the openai endpoint at those prices, as does OpenRouter's record of 2026-11-02
  // (wiki/plans/2026-11-02-geva-177-r3-amendment-3/openrouter-gpt-6.1-sol.json); they match the openai:gpt-6.1-sol row.
  // Pinned to the openai provider, as Lane B's R3 row pins it (quick/laneb/config/proxy.json). The proxy refuses a service_tier
  // on OpenRouter, so OpenRouter serves the standard tier, and max_price, at the long rates of $4 and $15, still leaves out
  // openai/fast ($4 and $20) and openai/ultrafast ($12 and $60).
  "openai/gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 }, providers: ["openai"] },
  // Gemini 4 Argon, the tbv key writer (prereg 2026-11-05-geva-313). OpenRouter's models API (https://openrouter.ai/api/v1/models),
  // read 2026-11-05T23:51:01Z: $2 input, $10 output, $0.10 cache read and $0.1875 cache write, with no long-prompt rates listed.
  // Its endpoints API (https://openrouter.ai/api/v1/models/google/gemini-4-argon/endpoints), read at the same time, lists Google
  // Vertex (google-vertex/global) at those prices. Pinned to google-vertex, Google's Cloud endpoint, rather than Google AI
  // Studio. The endpoints API lists no data policy, so data_collection deny is what keeps out an endpoint that may train on or
  // keep prompts; max_price at $2 and $10 leaves out the dearer google-vertex/us and priority endpoints. Every Argon endpoint also
  // lists an image price; google-vertex/global's is 0.000002 (endpoints API, read 2026-11-07T07:27Z). With max_price.image at 0,
  // OpenRouter answered 404 "No endpoints found that satisfy the max price for this request" (failed_routing_step "Filter by
  // Max Price"); at 0.000002 the same request reached Google (probe of 2026-11-07, two calls at max_tokens 1). So the row
  // carries that image price. The tbv key writer sends text only.
  "google/gemini-4-argon": { input: 2, output: 10, cache_read: 0.1, cache_write: 0.1875, providers: ["google-vertex"], image: 0.000002 },
  // Gemini 4 Carbon, the planted-unit read's foreseeability rater and second gold labeller (prereg 2026-11-15-geva-537).
  // OpenRouter's endpoints API (https://openrouter.ai/api/v1/models/google/gemini-4-carbon/endpoints), read
  // 2026-11-15T03:37Z, lists Google Vertex (google-vertex/global) at $2 input, $10 output, $0.10 cache read, $0.1875 cache
  // write and an image price of 0.000002, the same as Argon's row. Pinned to google-vertex like Argon; max_price at $2 and
  // $10 leaves out the dearer google-vertex/us, eu and priority endpoints ($2.20 and $3.60 input), and the image price is
  // carried for the reason Argon's comment gives.
  // The row's own rates stand for every call before 2026-12-08T00:00:00Z. The same endpoints API, read 2026-12-08T00:11Z,
  // lists google-vertex/global at $4 input, $20 output, $0.20 cache read, $0.375 cache write and an image price of
  // 0.000004. A schedule entry replaces the whole rate set, so it names the cache-write rate and the image price too: an
  // entry without the image price would send max_price.image at 0, which OpenRouter's max-price filter answers with a 404
  // (Argon's comment above). max_price at $4 and $20 still leaves out the priority endpoints ($7.20 and $36).
  "google/gemini-4-carbon": { input: 2, output: 10, cache_read: 0.1, cache_write: 0.1875, providers: ["google-vertex"], image: 0.000002, schedule: [{ from: "2026-12-08T00:00:00Z", price: { input: 4, output: 20, cache_read: 0.2, cache_write: 0.375, image: 0.000004 } }] },
  // Gemini 4 Neon, a member of the R131 judge-check panel (wiki/README.md, Eval plans and results). OpenRouter's endpoints API
  // (https://openrouter.ai/api/v1/models/google/gemini-4-neon/endpoints), read 2026-11-29T22:14Z, lists Google Vertex
  // (google-vertex/global) at $3 input, $15 output, $0.15 cache read, $0.0833 cache write (rounded up here to $0.0834) and an
  // image price of 0.000003, the rates Capy lists for it. Pinned to google-vertex like Argon and Carbon; max_price at $3 and $15
  // leaves out the priority endpoints ($5.40 and $27), and the image price is carried for the reason Argon's comment gives.
  "google/gemini-4-neon": { input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex"], image: 0.000003 },
  // Gemini 4 Neon dated snapshot (2026-11-18) pinned to OpenRouter's google-vertex/global ZDR endpoint at the same rates
  // ($3 input, $15 output, $0.15 cache read, $0.0834 cache write, $0.000003 image), verified against the OpenRouter endpoints
  // API and live /api/v1/messages probes on 2026-12-01.
  "google/gemini-4-neon-20261118": { input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex/global"], zdr: true, image: 0.000003 },
  // Grok 4.7. OpenRouter's endpoints API (https://openrouter.ai/api/v1/models/x-ai/grok-4.7/endpoints), read
  // 2026-11-29T22:14Z, and ZDR endpoints API (https://openrouter.ai/api/v1/endpoints/zdr), verified 2026-12-01, list xAI's
  // own zero-retention endpoint (xai/zdr, safety_retention false) at $2 input, $6 output and $0.50 cache read, the rates Capy
  // lists for it, and $4, $12 and $1 past 200,000 prompt tokens (its min_prompt_tokens override); it lists no cache-write
  // price. Pinned to the xai provider with zdr: true. The proxy refuses a service_tier on OpenRouter, so OpenRouter serves
  // the standard tier, as for 6.1 Sol.
  "x-ai/grok-4.7": { input: 2, output: 6, cache_read: 0.5, long: { above_input_tokens: 200_000, input: 4, output: 12, cache_read: 1 }, providers: ["xai"], zdr: true },
  // DeepSeek V4 Pro, an amended R138 backup judge-panel family. OpenRouter's endpoints API
  // (https://openrouter.ai/api/v1/models/deepseek/deepseek-v4-pro/endpoints) and ZDR endpoints API
  // (https://openrouter.ai/api/v1/endpoints/zdr), read 2026-12-01, list DeepInfra's standard zero-retention fp8 endpoint
  // (deepinfra/fp8) at $1.30 input, $2.60 output and $0.10 cache read. Pinned to the exact deepinfra/fp8 endpoint slug
  // with zdr: true (leaving out deepinfra/fp8/flex and deepinfra/fp8/priority, and refusing service_tier in the proxy).
  "deepseek/deepseek-v4-pro": { input: 1.3, output: 2.6, cache_read: 0.1, providers: ["deepinfra/fp8"], quantizations: ["fp8"], zdr: true },
  // Meta Muse Spark 1.3, an amended R138 backup judge-panel family. OpenRouter's endpoints API
  // (https://openrouter.ai/api/v1/models/meta/muse-spark-1.3/endpoints) and ZDR endpoints API
  // (https://openrouter.ai/api/v1/endpoints/zdr), read 2026-12-01, list Google Vertex (google-vertex/global) as the
  // zero-retention endpoint at $1.25 input, $4.25 output and $0.15 cache read, with no image fee. Pinned to the exact
  // google-vertex/global endpoint slug with zdr: true so Safety Retention endpoints are excluded.
  "meta/muse-spark-1.3": { input: 1.25, output: 4.25, cache_read: 0.15, providers: ["google-vertex/global"], zdr: true },
  // Moonshot Kimi K3.1 Pro, the same check's fallback labeller for a review Grok can't label (change 9 item 3). The same
  // endpoints API (https://openrouter.ai/api/v1/models/moonshotai/kimi-k3.1-pro/endpoints), read 2026-11-25, lists 34
  // endpoints; two state a quantisation of fp8 or better: Morph (morph/fp8, about $1.31 to $1.38 input and $8.55 to $9
  // output across two reads that day) and DeepInfra (deepinfra/bf16, $1.90 input, $9.50 output, $0.19 cache read, with
  // 99.7% uptime over the day against Morph's 94.5% to 97.7%). Pinned to deepinfra and bf16 alone; the others state
  // fp4, mxfp4 or no quantisation.
  "moonshotai/kimi-k3.1-pro": { input: 1.9, output: 9.5, cache_read: 0.19, providers: ["deepinfra"], quantizations: ["bf16"] },
};

/**
 * TypeSafe models by model id, USD per 1M tokens. TypeSafe's models page (https://typesafe.ai/pricing), read
 * 2026-11-09T05:04Z: jev-1.14.0 and jev-1.13.0 at $42 per billion input tokens ($0.042 per million); output tokens are free.
 */
export const TYPESAFE_MODELS: Record<string, ChatPrice> = {
  "jev-1.13.0": { input: 0.042, output: 0 },
  "jev-1.14.0": { input: 0.042, output: 0 },
};

/**
 * List prices, USD per 1M tokens, as harness-evals checked them on 2026-10-02 to 2026-10-08. Read a row through chatPrice
 * (a live call now), priceAt (settlement at a call's time) or maxPriceOverWindow (a reservation over a lease's life): a
 * direct read gets the row's own rates and misses its schedule.
 */
export const CHAT_PRICES: Record<string, ChatPrice> = {
  // Batch rates on the Anthropic rows (workbench plan v2, section 2.3): Anthropic's Message Batches page
  // (https://platform.claude.com/docs/en/build-with-claude/batch-processing), read 2026-11-30T03:05Z: "All usage is charged at
  // 50 percent of the standard API prices", so every rate, cache and long-prompt rates included, is half the row's.
  "anthropic:claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, long: { above_input_tokens: 100_000, input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 }, batch: { input: 0.05, output: 0.25, cache_read: 0.005, cache_write: 0.0625, long: { above_input_tokens: 100_000, input: 0.25, output: 1.25, cache_read: 0.025, cache_write: 0.3125 } } },
  "anthropic:claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5, batch: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } },
  "anthropic:claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5, batch: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } },
  // Claude Sonnet 4.6 and Claude Haiku 4.5, the default graders of Senior SWE-Bench v2026.06: Anthropic's pricing page
  // (https://platform.claude.com/docs/en/about-claude/pricing), read 2026-12-26.
  "anthropic:claude-sonnet-4-6": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75, batch: { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 1.875 } },
  "anthropic:claude-haiku-4-5-20251001": { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25, batch: { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 } },
  // Claude Opus 5.6: Anthropic's pricing page (https://platform.claude.com/docs/en/about-claude/pricing), read
  // 2026-12-23T04:23Z, lists Opus 5.5's rates: $4 input, $20 output, $5 a five-minute cache write, $0.20 a cache hit, and
  // $2 and $10 in batch. It lists no long-prompt rate.
  "anthropic:claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5, batch: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } },
  // Claude Sonnet 5.6: the same page, read 2026-12-23T04:57Z: $2 input, $10 output, $2.50 a five-minute cache write, $0.10 a
  // cache hit, and $1 and $5 in batch. It lists no long-prompt rate.
  "anthropic:claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, batch: { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 } },
  "anthropic:claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5, batch: { input: 5, output: 25, cache_read: 0.125, cache_write: 6.25 } },
  // Claude Fable 5.2 (the review-models eval's main reviewer, prereg 2026-11-24-geva-590). Anthropic's pricing page
  // (https://platform.claude.com/docs/en/about-claude/pricing), read 2026-11-24: $8 input, $40 output, $10 a five-minute
  // cache write and $0.20 a cache hit; the page lists no long-prompt rate for it.
  "anthropic:claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10, batch: { input: 4, output: 20, cache_read: 0.1, cache_write: 5 } },
  // Batch rates on the OpenAI rows: OpenAI's pricing page (https://developers.openai.com/api/docs/pricing), read
  // 2026-11-30T03:05Z, Batch tab, lists gpt-6.2-astra at $4 input, $20 output, $0.20 cached input and $5 a 30-minute write,
  // gpt-6-astra at $5, $25, $0.50 and $6.25, and gpt-6.2-sol at $1, $5, $0.05 and $1.25: half the Standard tab. The Batch
  // tab shows no long-prompt rates, so past 272K input tokens a batch row keeps the Standard long rates, which can record
  // more than was billed but never less. Rows the Batch tab does not list (gpt-5.5, gpt-6-luna) have no batch rates, and
  // gpt-6.1-sol, which the tab lists, keeps none: no batch judge uses it, and its row stays the same rates as its OpenRouter row.
  "openai:gpt-5.5": { input: 5, output: 30, cache_read: 0.5 },
  "openai:gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 } },
  "openai:gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, long: { above_input_tokens: 272_000, input: 0.2, output: 0.75, cache_read: 0.02, cache_write: 0.25 } },
  "openai:gpt-6-astra": { input: 10, output: 50, cache_read: 1, cache_write: 12.5, long: { above_input_tokens: 272_000, input: 20, output: 75, cache_read: 2, cache_write: 25 }, batch: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25, long: { above_input_tokens: 272_000, input: 20, output: 75, cache_read: 2, cache_write: 25 } } },
  // GPT-6.2 Astra (the office-hours rewrite eval's judge, gold pass, unanimous key and simulator auditor). OpenAI's model
  // page (https://developers.openai.com/api/docs/models/gpt-6.2-astra) and pricing page
  // (https://developers.openai.com/api/docs/pricing), read 2026-11-18T01:05Z, Standard tier: $8 input, $40 output, $0.40
  // cached input and $10 a 30-minute cache write; past 272K input tokens, input and cache rates double and output is 1.5
  // times, for the whole request ($16, $60, $0.80 and $20).
  "openai:gpt-6.2-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 }, batch: { input: 4, output: 20, cache_read: 0.2, cache_write: 5, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 } } },
  // GPT-6.3 Astra (active frontier OpenAI judge and panel seat, native OpenAI Responses API). OpenAI's model page
  // (https://developers.openai.com/api/docs/models/gpt-6.3-astra) and pricing page
  // (https://developers.openai.com/api/docs/pricing), verified 2026-12-11, Standard tier: $8 input, $40 output,
  // $0.40 cached input and $10 cache write; past 272K input tokens, $16, $60, $0.80 and $20; 50% batch short rates.
  "openai:gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 }, batch: { input: 4, output: 20, cache_read: 0.2, cache_write: 5, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 } } },
  // GPT-6.2 Sol (the skill-pack head-to-head's Sol arms in Codex CLI). OpenAI's model page
  // (https://developers.openai.com/api/docs/models/gpt-6.2-sol), read 2026-11-21T07:30Z, Standard tier: $2 input, $10
  // output, $0.10 cached input and $2.50 a 30-minute cache write; past 272K input tokens, input and cache rates double and
  // output is 1.5 times, for the whole request ($4, $15, $0.20 and $5). The same rates as GPT-6.1 Sol.
  "openai:gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 }, batch: { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 } } },
  ...Object.fromEntries(Object.entries(OPENROUTER_MODELS).map(([id, price]) => [`openrouter:${id}`, price])),
  ...Object.fromEntries(Object.entries(TYPESAFE_MODELS).map(([id, price]) => [`typesafe:${id}`, price])),
};

/** The provider object the proxy sends with every OpenRouter call: the row's pinned providers, quantizations and ZDR flag, if any, no provider that may train on or keep the data (data_collection deny), and its prices as the most OpenRouter may route to, at the long-prompt rates where those are higher (a prompt past the row's threshold is billed at them), with no per-request charge and no per-image charge above the row's listed image price (0 for a row that lists none). */
export const openRouterRouting = (price: ChatPrice) => ({ ...(price.providers ? { only: price.providers, allow_fallbacks: false } : {}), ...(price.quantizations ? { quantizations: price.quantizations } : {}), ...(price.zdr ? { zdr: true as const } : {}), data_collection: "deny" as const, max_price: { prompt: Math.max(price.input, price.long?.input ?? 0), completion: Math.max(price.output, price.long?.output ?? 0), request: 0, image: price.image ?? 0 } });

/** A file part: OpenRouter fetches a URL in it, and parses a PDF it cannot pass to the model with a paid OCR engine. */
const filePart = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(filePart) : !!value && typeof value === "object" && ((value as { type?: unknown }).type === "file" || (value as { type?: unknown }).type === "input_file" || Object.values(value).some(filePart));

/** The table's row for a price id. A dated API snapshot (gpt-5.5-2026-08-06) is billed at its family's list price. */
const tableRow = (id: string): ChatPrice | undefined => CHAT_PRICES[id] ?? CHAT_PRICES[id.replace(/-\d{4}-?\d{2}-?\d{2}$/, "")];

/** The standard rates a call made at `at` pays (priceAt), for the metering proxy and every live call; undefined for a model with no row. */
export const chatPrice = (id: string, at: Date = new Date()): ChatPrice | undefined => priceAt(id, at.toISOString()) ?? undefined;

export type PriceMode = "standard" | "batch";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

function instant(iso: string, what: string): number {
  const t = ISO_UTC.test(iso) ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) throw new PriceError(what + " must be an ISO-8601 UTC time like 2026-12-01T08:00:00Z, not " + JSON.stringify(iso));
  return t;
}

/** A row's schedule as instants, checked: every from an ISO-8601 UTC time, strictly ascending, and every entry with input and output rates. */
function scheduleOf(id: string, row: ChatPrice): { at: number; price: DatedPrices }[] {
  const entries = (row.schedule ?? []).map((e) => ({ at: instant(e.from, id + "'s schedule entry"), price: e.price }));
  entries.forEach((e, i) => {
    if (i > 0 && e.at <= entries[i - 1]!.at) throw new PriceError(id + "'s schedule is not in strictly ascending order of from");
    if (!Number.isFinite(e.price?.input) || !Number.isFinite(e.price?.output)) throw new PriceError(id + "'s schedule entry from " + row.schedule![i]!.from + " has no input and output rates");
  });
  return entries;
}

/** The rates in force at an instant: the last entry whose from is at or before it, else the row's own. */
function ratesAt(row: ChatPrice, schedule: { at: number; price: DatedPrices }[], at: number): DatedPrices {
  const entry = schedule.filter((e) => e.at <= at).at(-1);
  if (entry) return entry.price;
  const { providers: _p, quantizations: _q, zdr: _z, schedule: _s, ...own } = row;
  return own;
}

/** A dated rate set as a price row for one mode: the batch rates in batch mode (null when it has none), with the row's routing. */
function asRow(row: ChatPrice, rates: DatedPrices, mode: PriceMode): ChatPrice | null {
  const routing = { ...(row.providers ? { providers: row.providers } : {}), ...(row.quantizations ? { quantizations: row.quantizations } : {}), ...(row.zdr ? { zdr: true } : {}), ...(rates.image === undefined ? {} : { image: rates.image }) };
  const { long, batch, image: _i, ...base } = rates;
  if (mode === "standard") return { ...base, ...(long ? { long } : {}), ...routing };
  return batch ? { ...batch, ...routing } : null;
}

/**
 * Settlement lookup: the rates a call made at `atIso` pays, from the schedule entry in force then (at or after its from),
 * else the row's own rates. A later entry never reprices an earlier call. Null when the model has no row, or in batch mode
 * when the rates in force have no batch rates.
 */
export function priceAt(model: string, atIso: string, mode: PriceMode = "standard"): ChatPrice | null {
  const row = tableRow(model);
  const at = instant(atIso, "a price time");
  if (!row) return null;
  return asRow(row, ratesAt(row, scheduleOf(model, row), at), mode);
}

const RATE_KEYS = ["input", "output", "cache_read", "cache_write"] as const;

/**
 * Reservation lookup: the highest rate per token kind across every rate set in force at any moment of [startIso, endIso],
 * so a scheduled change inside a lease's life never under-reserves. A cache rate a set leaves out bills at its input rate
 * there. Long-prompt rates start at the lowest threshold of any set and are at least each set's rate at that length. Null
 * when the model has no row, or in batch mode when any set in the window has no batch rates.
 */
export function maxPriceOverWindow(model: string, startIso: string, endIso: string, mode: PriceMode = "standard"): ChatPrice | null {
  const row = tableRow(model);
  const start = instant(startIso, "a window's start");
  const end = instant(endIso, "a window's end");
  if (end < start) throw new PriceError("a price window ends at " + endIso + ", before it starts at " + startIso);
  if (!row) return null;
  const schedule = scheduleOf(model, row);
  const sets = [ratesAt(row, schedule, start), ...schedule.filter((e) => e.at > start && e.at <= end).map((e) => e.price)].map((r) => asRow(row, r, mode));
  if (sets.some((s) => s === null)) return null;
  const rows = sets as ChatPrice[];
  const rate = (r: TokenPrices, k: (typeof RATE_KEYS)[number]) => r[k] ?? r.input;
  const top = (pick: (r: ChatPrice) => number) => Math.max(...rows.map(pick));
  const out: ChatPrice = { ...rows[0]!, input: top((r) => r.input), output: top((r) => r.output) };
  for (const k of ["cache_read", "cache_write"] as const) {
    if (rows.some((r) => r[k] !== undefined)) out[k] = top((r) => rate(r, k));
    else delete out[k];
  }
  const longs = rows.filter((r) => r.long);
  if (longs.length) {
    const atLength = (r: ChatPrice, k: (typeof RATE_KEYS)[number]) => (r.long ? rate(r.long, k) : rate(r, k));
    const long: TokenPrices & { above_input_tokens: number } = { above_input_tokens: Math.min(...longs.map((r) => r.long!.above_input_tokens)), input: top((r) => atLength(r, "input")), output: top((r) => atLength(r, "output")) };
    for (const k of ["cache_read", "cache_write"] as const) if (rows.some((r) => r[k] !== undefined || r.long?.[k] !== undefined)) long[k] = top((r) => atLength(r, k));
    out.long = long;
  } else delete out.long;
  const images = rows.filter((r) => r.image !== undefined);
  if (images.length) out.image = Math.max(...images.map((r) => r.image!));
  return out;
}

/** Input reserved for an OpenAI previous_response_id: the largest priced OpenAI context window. */
export const UNKNOWN_CHAIN_CONTEXT_TOKENS = 1_050_000;

/** Framing tokens a provider adds around any request (roles, turn markers) that the body's bytes do not show. */
export const REQUEST_OVERHEAD_TOKENS = 64;

/** Bound on the system prompt a provider adds when a request carries tools (Anthropic documents about 350 tokens). */
export const TOOL_USE_SYSTEM_TOKENS = 1_000;

export class PriceError extends Error {}

export interface RequestPrice extends TokenPrices {
  provider: MeteredProvider;
  model: string;
  /** The usage shape the route reports: Anthropic Messages (cache reads and writes beside input_tokens) or OpenAI (inside it). */
  format: "anthropic" | "openai";
  /** The prompt-cache write the request may pay for: none, a cache_write-rate write, or Anthropic's one-hour write. */
  cacheWrite: "none" | "5m" | "1h";
  long?: ChatPrice["long"];
  /** Input-token bound: one token per byte of the outgoing body, plus framing, the tool-use system prompt, and the stored context a previous_response_id, conversation or item reference pulls in. The metering proxy lowers it to a provider's free count where countPlan (input-count.ts) finds one. */
  inputTokens: number;
  maxOutputTokens: number;
}

/** Anthropic bills one-hour cache writes at twice the base input rate (5-minute writes are cache_write). */
export const ANTHROPIC_CACHE_WRITE_1H_MULT = 2;

const HOSTED_TOOL = /web_search|web_fetch|file_search|code_interpreter|code_execution|image_generation|computer_use_preview|^mcp$/;
/** OpenAI's hosted web search tool type, under its current and preview names and dated versions: the one hosted tool removeWebSearchTools takes out. */
export const WEB_SEARCH_TOOL = /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/;

const CLIENT_TOKEN = /^[A-Za-z0-9_.-]{1,40}$/;
const CLIENT_MODEL = /^[A-Za-z0-9_.-]{1,40}(\/[A-Za-z0-9_.-]{1,40}){0,2}(:[A-Za-z0-9_.-]{1,40})?$/;
const CLIENT_PATH = /^(\/[A-Za-z0-9_.-]{0,64}){1,8}$/;
export const UNQUOTED = "<unquoted>";

/**
 * Replaces every occurrence of each marker in text with UNQUOTED, in one pass over the text. Occurrences that nest (one
 * marker a prefix or part of another) or overlap become a single UNQUOTED, so no piece of a longer marker stays, and an
 * UNQUOTED already in the text is kept as written.
 */
export function maskMarkers(text: string, markers: readonly string[] = []): string {
  return text
    .split(UNQUOTED)
    .map(part => {
      const hidden = new Uint8Array(part.length);
      for (const m of markers) for (let i = m ? part.indexOf(m) : -1; i !== -1; i = part.indexOf(m, i + 1)) hidden.fill(1, i, i + m.length);
      let out = "";
      for (let i = 0; i < part.length; i++) out += !hidden[i] ? part[i] : hidden[i - 1] ? "" : UNQUOTED;
      return out;
    })
    .join(UNQUOTED);
}

/**
 * The text a refusal may quote from a client value: a string of 1 to 40 letters, digits and _.- (for n, also a number,
 * boolean or null whose JSON is one), JSON-quoted unless it is a tool type, which keeps a literal openrouter: prefix, or a
 * model id, which may be 1 to 3 such tokens joined by /, the last with one :suffix token (particle-ai/particle-1:online),
 * or a URL path, 1 to 8 segments that each start with / and hold up to 64 such characters (room for a provider's ids).
 * Anything else is UNQUOTED, so a long string, a newline or a marker never reaches a refusal's answer or the journal. Each
 * of markers found in the quoted text is masked there (maskMarkers). The metering proxy quotes its own refusals with it too.
 */
export function quoteClientValue(value: unknown, form: "json" | "n" | "type" | "model" | "path", markers: readonly string[] = []): string {
  if (form === "model" || form === "path") return typeof value === "string" && (form === "model" ? CLIENT_MODEL : CLIENT_PATH).test(value) ? maskMarkers(value, markers) : UNQUOTED;
  const prefix = form === "type" && typeof value === "string" && value.startsWith("openrouter:") ? "openrouter:" : "";
  const scalar = form === "n" && (typeof value === "number" || typeof value === "boolean" || value === null);
  const token = typeof value === "string" ? value.slice(prefix.length) : scalar ? JSON.stringify(value) : "";
  if (!CLIENT_TOKEN.test(token)) return UNQUOTED;
  const shown = maskMarkers(prefix + token, markers);
  return form === "type" || scalar ? shown : JSON.stringify(shown);
}

/**
 * The first part of a request that the provider bills beyond its bytes: a remote or stored file or image (fetched and
 * tokenized by the provider), or a hosted tool enabled under tools (billed per call). Inline base64 media, a replayed client
 * tool call's input (a tool_use block in a content list: the model's own arguments, such as a browser tool's url, which the
 * provider never fetches), and replayed hosted-tool calls and results, are counted by their bytes.
 */
function unboundedInput(value: unknown, key = "", markers: readonly string[] = []): string | null {
  if (typeof value === "string") {
    if ((key === "image_url" || key === "url" || key === "file_url") && !value.startsWith("data:")) return `a remote ${key}`;
    if (key === "file_id") return "a stored file_id";
    return null;
  }
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = unboundedInput(v, key, markers);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (key === "tools" && typeof v.type === "string" && HOSTED_TOOL.test(v.type)) return `the hosted tool ${quoteClientValue(v.type, "type", markers)}`;
  if (key === "source" && (v.type === "url" || v.type === "file")) return `a ${v.type} source`;
  for (const [k, child] of Object.entries(v)) {
    if (k === "input" && key === "content" && v.type === "tool_use") continue;
    const found = unboundedInput(child, k, markers);
    if (found) return found;
  }
  return null;
}

/**
 * Throw PriceError for a request shape the proxy never sends on: input or a tool the provider fetches, runs or bills beyond
 * the request's bytes, several completions, a dearer tier, stored input, an OpenRouter field that reroutes the call or
 * requests upstream prompt storage (store other than false), MCP servers or an MCP toolset, or OpenAI's web search option.
 * priceRequest runs it on every paid call, and the metering proxy on every free POST route before the request leaves. Newer
 * checks (MCP, OpenAI's web search option, and OpenRouter's store) run after earlier ones, so a request refused before they
 * existed keeps its message. TypeSafe's System One takes questions, not chat fields, so it stops after the first two. A
 * reason masks markers in the client values it quotes, and nowhere else.
 */
export function refuseRequestShape(provider: MeteredProvider, body: Record<string, unknown>, markers: readonly string[] = []): void {
  const unbounded = unboundedInput(body, "", markers);
  if (unbounded) throw new PriceError(`the request uses ${unbounded}, whose cost the proxy cannot bound from the request`);
  if (body.n !== undefined && body.n !== 1) throw new PriceError(`n=${quoteClientValue(body.n, "n", markers)} asks for several completions, each billed in full`);
  if (provider === "typesafe") return;
  if (provider === "openai" && body.service_tier !== undefined && body.service_tier !== "default") throw new PriceError(`service_tier ${quoteClientValue(body.service_tier, "json", markers)} may bill above the standard rates in the price table`);
  if (provider === "anthropic" && body.speed !== undefined && body.speed !== "standard") throw new PriceError(`speed ${quoteClientValue(body.speed, "json", markers)} bills above the standard rates in the price table`);
  if (provider === "anthropic" && body.inference_geo !== undefined && body.inference_geo !== "global") throw new PriceError(`inference_geo ${quoteClientValue(body.inference_geo, "json", markers)} may bill above the standard rates in the price table`);
  if (provider === "openai" && body.prompt !== undefined) throw new PriceError("a stored prompt adds input, and may enable hosted tools, that the request does not show");
  const tools = Array.isArray(body.tools) ? (body.tools as Array<{ type?: unknown }>) : [];
  if (provider === "openrouter") {
    const rerouted = ["models", "route", "preset", "plugins", "web_search_options", "service_tier", "prompt", "background", "modalities", "image_config", "max_price"].find(k => body[k] !== undefined);
    if (rerouted) throw new PriceError(`OpenRouter's ${rerouted} field can reach other models, tiers, stored input or paid tools that the price row does not cover`);
    const server = tools.find(t => typeof t?.type === "string" && t.type.startsWith("openrouter:"));
    if (server) throw new PriceError(`the OpenRouter server tool ${quoteClientValue(server.type, "type", markers)} runs and bills outside the model's tokens`);
    if (filePart(body.messages) || filePart(body.input)) throw new PriceError("a file part can be fetched from a URL or parsed by paid OCR, which the request's bytes do not bound");
  }
  if (body.mcp_servers !== undefined) throw new PriceError("mcp_servers has the provider call remote MCP servers, which run outside the sandbox and the request's bytes");
  const toolset = tools.find(t => typeof t?.type === "string" && t.type.startsWith("mcp_toolset"));
  if (toolset) throw new PriceError(`the MCP toolset ${quoteClientValue(toolset.type, "type", markers)} has the provider run a remote MCP server's tools, outside the sandbox and the request's bytes`);
  if (provider === "openai" && body.web_search_options !== undefined) throw new PriceError("OpenAI's web_search_options field turns on a web search that runs and bills outside the model's tokens");
  if (provider === "openrouter" && body.store !== undefined && body.store !== false) throw new PriceError("OpenRouter's store field enables upstream prompt retention outside custody and must be false or omitted");
}

/**
 * Removes every web_search tool (WEB_SEARCH_TOOL) from every tools list in the body, in place, at any depth the hosted-tool
 * rule reads (a top-level tools list, a Codex additional_tools input item, a namespace's tools), and returns each removal's
 * JSON path in the body as sent and its type, in body order. Every other tool, and a replayed client tool call's input,
 * is left as it was, so refuseRequestShape still refuses any other hosted tool.
 */
export function removeWebSearchTools(body: Record<string, unknown>): Array<{ path: string; type: string }> {
  const removed: Array<{ path: string; type: string }> = [];
  const walk = (value: unknown, key: string, path: string): void => {
    if (Array.isArray(value)) {
      const kept: unknown[] = [];
      value.forEach((v, i) => {
        const type = (v as { type?: unknown } | null)?.type;
        if (key === "tools" && typeof type === "string" && WEB_SEARCH_TOOL.test(type)) return void removed.push({ path: `${path}[${i}]`, type });
        walk(v, key, `${path}[${i}]`);
        kept.push(v);
      });
      if (kept.length !== value.length) value.splice(0, value.length, ...kept);
      return;
    }
    if (!value || typeof value !== "object") return;
    const v = value as Record<string, unknown>;
    for (const [k, child] of Object.entries(v)) {
      if (k === "input" && key === "content" && v.type === "tool_use") continue;
      walk(child, k, path ? `${path}.${k}` : k);
    }
  };
  walk(body, "", "");
  return removed;
}

/** True when a request pulls in stored context its body does not hold: a previous_response_id, a conversation, an item reference, or a stored item or reasoning id. */
export function storedContext(body: Record<string, unknown>, json = JSON.stringify(body)): boolean {
  const stored = (i: Record<string, unknown>) => typeof i.id === "string" && ((i.type == null && i.role === undefined) || (i.type === "reasoning" && typeof i.encrypted_content !== "string"));
  return typeof body.previous_response_id === "string" || body.conversation !== undefined || json.includes('"item_reference"') || (Array.isArray(body.input) && body.input.some(i => i && typeof i === "object" && stored(i)));
}

/** The output-cap fields the provider reads on this route; the first is where the proxy writes a default cap. */
export function outputCapFields(provider: MeteredProvider, route = ""): string[] {
  if (provider === "typesafe") return [];
  if (provider === "anthropic" || route === "/v1/messages") return ["max_tokens"];
  if (route === "/v1/responses") return ["max_output_tokens"];
  if (route === "") return provider === "openrouter" ? ["max_tokens", "max_completion_tokens", "max_output_tokens"] : ["max_completion_tokens", "max_tokens", "max_output_tokens"];
  return provider === "openrouter" ? ["max_tokens", "max_completion_tokens"] : ["max_completion_tokens", "max_tokens"];
}

/** Default safety margin fraction reserved at full worst-case input rate even on a warm cache hit. */
export const DEFAULT_CACHE_RESERVE_MARGIN = 0.1;

/** Price a chat request from its outgoing JSON body, or throw PriceError: a request the table cannot price is never forwarded. A reason masks markers in the client values it quotes. */
export function priceRequest(provider: MeteredProvider, body: Record<string, unknown>, maxOutputTokens: number, route = "", markers: readonly string[] = []): RequestPrice {
  const model = typeof body.model === "string" ? body.model : "";
  if (!model) throw new PriceError("the request names no model, so its cost cannot be reserved");
  const price = chatPrice(`${provider}:${model}`);
  if (!price) throw new PriceError(`no price for ${provider}:${maskMarkers(model, markers)}, so its cost cannot be reserved`);
  refuseRequestShape(provider, body, markers);
  if (provider === "typesafe") {
    const questions = body.questions && typeof body.questions === "object" && !Array.isArray(body.questions) ? Object.keys(body.questions).length : 0;
    if (questions === 0) throw new PriceError("a System One request with no questions cannot be priced");
    return { provider, model, format: "openai", ...price, cacheWrite: "none", inputTokens: (Buffer.byteLength(JSON.stringify(body)) + REQUEST_OVERHEAD_TOKENS) * questions, maxOutputTokens: 0 };
  }
  const json = JSON.stringify(body);
  const chained = storedContext(body, json) ? UNKNOWN_CHAIN_CONTEXT_TOKENS : 0;
  const toolUse = Array.isArray(body.tools) && body.tools.length > 0 ? TOOL_USE_SYSTEM_TOKENS : 0;
  // OpenAI caches automatically; Anthropic writes its cache only where a request sets cache_control.
  const cacheWrite = provider === "openai" ? "5m" : !json.includes('"cache_control"') ? "none" : /"ttl"\s*:\s*"1h"/.test(json) ? "1h" : "5m";
  const format = provider === "anthropic" || route === "/v1/messages" ? "anthropic" : "openai";
  const fields = outputCapFields(provider, route);
  const stated = fields.map(f => body[f]).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const effectiveOutput = stated.length ? Math.max(...stated) : maxOutputTokens;
  return { provider, model, format, ...price, cacheWrite, inputTokens: Buffer.byteLength(json) + REQUEST_OVERHEAD_TOKENS + toolUse + chained, maxOutputTokens: effectiveOutput };
}

/**
 * Worst case in integer micro-dollars: every input token at the highest input rate the request may pay, plus the full
 * output allowance, at long-prompt rates past the threshold. Prices are USD per million tokens, so tokens times price is
 * micro-dollars; the result is rounded up.
 */
export function reservationMicros(price: RequestPrice): number {
  const rates = price.long && price.inputTokens > price.long.above_input_tokens ? price.long : price;
  const write = price.cacheWrite === "none" ? 0 : Math.max(rates.cache_write ?? 0, price.cacheWrite === "1h" ? rates.input * ANTHROPIC_CACHE_WRITE_1H_MULT : 0);
  return Math.ceil(price.inputTokens * Math.max(rates.input, write) + price.maxOutputTokens * rates.output);
}

/**
 * Warm-slot cache-aware reservation in integer micro-dollars: reserves up to min(inputTokens, confirmedCachedTokens)
 * reduced by marginFraction at cache_read rate, and the remaining uncached tokens (safety margin plus new delta) at the
 * full worst-case input/cache_write rate, plus maxOutputTokens at the output rate. Falls back to reservationMicros when
 * confirmedCachedTokens <= 0 or the row offers no cache_read discount.
 */
export function warmReservationMicros(price: RequestPrice, confirmedCachedTokens: number, marginFraction = DEFAULT_CACHE_RESERVE_MARGIN): number {
  const rates = price.long && price.inputTokens > price.long.above_input_tokens ? price.long : price;
  const write = price.cacheWrite === "none" ? 0 : Math.max(rates.cache_write ?? 0, price.cacheWrite === "1h" ? rates.input * ANTHROPIC_CACHE_WRITE_1H_MULT : 0);
  const worstInputRate = Math.max(rates.input, write);
  const readRate = rates.cache_read ?? rates.input;
  if (!Number.isFinite(confirmedCachedTokens) || confirmedCachedTokens <= 0 || readRate >= worstInputRate) return reservationMicros(price);
  const margin = Number.isFinite(marginFraction) ? Math.min(1, Math.max(0, marginFraction)) : DEFAULT_CACHE_RESERVE_MARGIN;
  const discountedCached = Math.floor(Math.min(price.inputTokens, confirmedCachedTokens) * (1 - margin));
  const uncached = price.inputTokens - discountedCached;
  return Math.ceil(discountedCached * readRate + uncached * worstInputRate + price.maxOutputTokens * rates.output);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export type SseWireFormat = "anthropic_messages" | "openai_responses" | "openai_chat";

const RESPONSES_TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

const copyUsage = (dst: Record<string, unknown>, src: Record<string, unknown>, skipOutput: boolean): void => {
  for (const [k, v] of Object.entries(src)) {
    if (skipOutput && (k === "output_tokens" || k === "output_tokens_details")) continue;
    if (v !== undefined && v !== null) dst[k] = v;
  }
};

const isTerminalChatChunk = (event: Record<string, unknown>): boolean => {
  if (!Array.isArray(event.choices)) return false;
  if (event.choices.length === 0) return true;
  return event.choices.every(c => isRecord(c) && typeof c.finish_reason === "string" && c.finish_reason.length > 0);
};

const sameOrSingle = (a: number | null | undefined, b: number | null | undefined): number | null | undefined => {
  if (a === null || b === null) return null;
  if (a !== undefined && b !== undefined) return a === b ? a : null;
  return a ?? b;
};

interface ParsedUsage {
  allInput: number;
  allOutput: number;
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
  write1h: number;
  reasoning: number;
  hasNonZeroDetail: boolean;
}

function parseUsage(price: RequestPrice, usage: unknown): ParsedUsage | null {
  if (!isRecord(usage)) return null;
  const u = usage;
  if (u.speed === "fast") return null;
  const optPresent = (v: unknown): number | null | undefined => (v === undefined || v === null ? undefined : isTokenCount(v) ? v : null);
  const subPresent = (key: string, field: string): number | null | undefined => {
    const obj = u[key];
    if (obj === undefined || obj === null) return undefined;
    if (!isRecord(obj)) return null;
    return optPresent(obj[field]);
  };
  const inA = optPresent(u.input_tokens);
  const outA = optPresent(u.output_tokens);
  const inC = optPresent(u.prompt_tokens);
  const outC = optPresent(u.completion_tokens);
  if (inA === null || outA === null || inC === null || outC === null) return null;
  const hasAnthropicPair = inA !== undefined && outA !== undefined;
  const hasOpenAiChatPair = inC !== undefined && outC !== undefined;
  if (price.format === "anthropic" ? !hasAnthropicPair : !hasAnthropicPair && !hasOpenAiChatPair) return null;
  const baseIn = price.format === "anthropic" ? inA : sameOrSingle(inA, inC);
  const baseOut = price.format === "anthropic" ? outA : sameOrSingle(outA, outC);
  if (baseIn === null || baseOut === null || baseIn === undefined || baseOut === undefined) return null;
  const cacheReadOpenAi = sameOrSingle(subPresent("input_tokens_details", "cached_tokens"), subPresent("prompt_tokens_details", "cached_tokens"));
  const cacheWriteOpenAi = sameOrSingle(subPresent("input_tokens_details", "cache_write_tokens"), subPresent("prompt_tokens_details", "cache_write_tokens"));
  const cacheReadMaybe = sameOrSingle(optPresent(u.cache_read_input_tokens), cacheReadOpenAi);
  const cacheWriteMaybe = sameOrSingle(optPresent(u.cache_creation_input_tokens), cacheWriteOpenAi);
  const write1hRaw = subPresent("cache_creation", "ephemeral_1h_input_tokens");
  const write5mRaw = subPresent("cache_creation", "ephemeral_5m_input_tokens");
  const rReason = sameOrSingle(subPresent("output_tokens_details", "reasoning_tokens"), subPresent("completion_tokens_details", "reasoning_tokens"));
  const rThink = sameOrSingle(subPresent("output_tokens_details", "thinking_tokens"), subPresent("completion_tokens_details", "thinking_tokens"));
  if (cacheReadMaybe === null || cacheWriteMaybe === null || write1hRaw === null || write5mRaw === null || rReason === null || rThink === null) return null;
  // Anthropic reports cache reads and writes beside input_tokens; OpenAI counts them inside input_tokens or prompt_tokens.
  const cacheRead = cacheReadMaybe ?? 0;
  const cacheWrite = cacheWriteMaybe ?? 0;
  const write1h = Math.min(write1hRaw ?? 0, cacheWrite);
  const allInput = price.format === "anthropic" ? baseIn + cacheRead + cacheWrite : baseIn;
  const allOutput = baseOut;
  const fresh = allInput - cacheRead - cacheWrite;
  if (fresh < 0) return null;
  const reasoning = Math.min(allOutput, (rReason ?? 0) + (rThink ?? 0));
  const hasNonZeroDetail = (write1hRaw ?? 0) > 0 || (write5mRaw ?? 0) > 0 || (rReason ?? 0) > 0 || (rThink ?? 0) > 0;
  return { allInput, allOutput, fresh, cacheRead, cacheWrite, write1h, reasoning, hasNonZeroDetail };
}

/** True when usage is a complete, well-formed all-zero token payload with no nonzero detail counts or positive provider bill. */
export function isZeroUsage(price: RequestPrice, usage: unknown): boolean {
  const parsed = parseUsage(price, usage);
  if (!parsed || parsed.allInput !== 0 || parsed.allOutput !== 0 || parsed.hasNonZeroDetail) return false;
  return (openRouterBilledMicros(usage) ?? 0) <= 0;
}

/**
 * Cost in integer micro-dollars (rounded up) and tokens from provider-reported usage, or null when it reports none,
 * misses required input/output counts for the wire format, or reports fast mode, which the table does not price. An
 * explicit 0 token count is distinct from a missing field. An OpenRouter call costs the larger of its tokens at the row
 * and the usage.cost OpenRouter billed, so a fee outside the tokens is never under-recorded.
 */
export function usageCost(price: RequestPrice, usage: unknown): { micros: number; usage: TokenUsage } | null {
  const parsed = parseUsage(price, usage);
  if (!parsed || (parsed.allInput === 0 && parsed.allOutput === 0)) return null;
  const { allInput, allOutput, fresh, cacheRead, cacheWrite, write1h, reasoning } = parsed;
  const rates = price.long && allInput > price.long.above_input_tokens ? price.long : price;
  const micros =
    fresh * rates.input +
    cacheRead * (rates.cache_read ?? rates.input) +
    (cacheWrite - write1h) * (rates.cache_write ?? rates.input) +
    write1h * rates.input * ANTHROPIC_CACHE_WRITE_1H_MULT +
    allOutput * rates.output;
  const billed = price.provider === "openrouter" ? (openRouterBilledMicros(usage) ?? 0) : 0;
  return { micros: Math.max(Math.ceil(micros), billed), usage: { input: fresh, output: allOutput - reasoning, reasoning, cache_read: cacheRead, cache_write: cacheWrite } };
}

/** OpenRouter's reported usage.cost in micro-dollars, rounded up, or null when the usage carries no cost. */
export function openRouterBilledMicros(usage: unknown): number | null {
  const cost = (usage as Record<string, unknown> | null)?.cost;
  return typeof cost === "number" && Number.isFinite(cost) ? Math.ceil(Number((cost * 1e6).toFixed(3))) : null;
}

/** Last OpenRouter usage.cost in micro-dollars carried anywhere in an SSE body, independent of token completeness. */
export function sseBilledMicros(text: string): number | null {
  let billed: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(data);
      if (!isRecord(parsed)) continue;
      event = parsed;
    } catch {
      continue;
    }
    for (const candidate of [
      isRecord(event.message) ? event.message.usage : undefined,
      isRecord(event.response) ? event.response.usage : undefined,
      event.usage,
    ]) {
      const b = openRouterBilledMicros(candidate);
      if (b !== null) billed = b;
    }
  }
  return billed;
}

/**
 * Final usage from a server-sent-events body. Anthropic splits it between message_start (input counts only; its
 * output_tokens is a placeholder and ignored) and the cumulative message_delta (which must carry a valid numeric
 * output_tokens, explicit 0 included). OpenAI Responses sends complete input_tokens and output_tokens in
 * response.completed, response.incomplete or response.failed, and an OpenAI chat stream sends complete prompt_tokens
 * and completion_tokens in a terminal chunk (empty choices or finished choices) when include_usage is set. A stream
 * that never sent complete terminal usage for its wire format returns null, so it keeps its reservation as unknown.
 */
export function sseUsage(text: string, wire?: SseWireFormat): Record<string, unknown> | null {
  const merged: Record<string, unknown> = {};
  let sawAnthropicDeltaOutput = false;
  let sawResponsesTerminal = false;
  let sawChatFinal = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(data);
      if (!isRecord(parsed)) continue;
      event = parsed;
    } catch {
      continue;
    }
    const type = typeof event.type === "string" ? event.type : undefined;
    if (wire === undefined || wire === "anthropic_messages") {
      if (type === "message_start" && isRecord(event.message) && isRecord(event.message.usage)) {
        copyUsage(merged, event.message.usage, true);
        continue;
      }
      if (type === "message_delta") {
        if (isRecord(event.usage)) {
          copyUsage(merged, event.usage, false);
          if (isTokenCount(event.usage.output_tokens)) {
            sawAnthropicDeltaOutput = true;
          } else {
            delete merged.output_tokens;
            sawAnthropicDeltaOutput = false;
          }
        } else {
          delete merged.output_tokens;
          sawAnthropicDeltaOutput = false;
        }
        continue;
      }
    }
    if (wire === undefined || wire === "openai_responses") {
      if (type !== undefined && RESPONSES_TERMINAL_EVENTS.has(type)) {
        const respUsage = isRecord(event.response) && isRecord(event.response.usage) ? event.response.usage : null;
        if (respUsage && isTokenCount(respUsage.input_tokens) && isTokenCount(respUsage.output_tokens)) {
          copyUsage(merged, respUsage, false);
          sawResponsesTerminal = true;
        } else {
          sawResponsesTerminal = false;
        }
        continue;
      }
    }
    if (wire === undefined || wire === "openai_chat") {
      if (type === undefined) {
        if (!isTerminalChatChunk(event)) {
          sawChatFinal = false;
          continue;
        }
        if (event.usage !== undefined && event.usage !== null) {
          if (isRecord(event.usage) && isTokenCount(event.usage.prompt_tokens) && isTokenCount(event.usage.completion_tokens)) {
            copyUsage(merged, event.usage, false);
            sawChatFinal = true;
          } else {
            sawChatFinal = false;
          }
        }
        continue;
      }
    }
  }
  if (wire === "anthropic_messages") return sawAnthropicDeltaOutput && isTokenCount(merged.input_tokens) && isTokenCount(merged.output_tokens) ? merged : null;
  if (wire === "openai_responses") return sawResponsesTerminal && isTokenCount(merged.input_tokens) && isTokenCount(merged.output_tokens) ? merged : null;
  if (wire === "openai_chat") return sawChatFinal && isTokenCount(merged.prompt_tokens) && isTokenCount(merged.completion_tokens) ? merged : null;
  if (sawAnthropicDeltaOutput && isTokenCount(merged.input_tokens) && isTokenCount(merged.output_tokens)) return merged;
  if (sawResponsesTerminal && isTokenCount(merged.input_tokens) && isTokenCount(merged.output_tokens)) return merged;
  if (sawChatFinal && isTokenCount(merged.prompt_tokens) && isTokenCount(merged.completion_tokens)) return merged;
  return null;
}
