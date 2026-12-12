// Copyright (c) 2026 Garry Tan. MIT License.
// Builds the Lane B metering proxy config for weekly-stable parts directly from the single canonical price table
// (src/runner/pricing/prices.ts) so no per-token rates are duplicated outside prices.ts. Supports Claude Opus 5.5
// (Anthropic), GPT-6.2 Sol (OpenAI Responses), and Gemini 4 Neon (OpenRouter google-vertex/global ZDR).
import type { ModelCfg, Price, ProxyConfig, RouteCfg } from "../../quick/laneb/runner/proxy.ts";
import { ANTHROPIC_CACHE_WRITE_1H_MULT, openRouterRouting, priceAt, type ChatPrice, type TokenPrices } from "../../src/runner/pricing/prices.ts";
import { MODELS, type ModelKey } from "./pins.ts";

export const WEEKLY_PROXY_ROUTES_CONFIG: Record<string, RouteCfg> = {
  anthropic: { base_url: "https://api.anthropic.com", key_env: "ANTHROPIC_API_KEY", auth: "x-api-key", count_tokens: "forward" },
  openai: { base_url: "https://api.openai.com", key_env: "OPENAI_API_KEY", auth: "bearer", count_tokens: "estimate" },
  openrouter: { base_url: "https://openrouter.ai/api", key_env: "OPENROUTER_API_KEY", auth: "bearer", count_tokens: "estimate" },
};

const toProxyPrice = (row: TokenPrices, anthropic1h: boolean): Price => {
  const write5m = row.cache_write ?? row.input;
  const write1h = anthropic1h ? row.input * ANTHROPIC_CACHE_WRITE_1H_MULT : write5m;
  return {
    input: row.input,
    output: row.output,
    cache_write_5m: write5m,
    cache_write_1h: write1h,
    cache_read: row.cache_read ?? row.input,
  };
};

function requirePrice(id: string, atIso: string): ChatPrice {
  const row = priceAt(id, atIso);
  if (!row) throw new Error("E_WEEKLY_PIN missing price row in src/runner/pricing/prices.ts for " + id);
  return row;
}

/** Metering proxy config for weekly-stable runs, with every rate derived from src/runner/pricing/prices.ts.
 *  When model is given, emits only that model's route and entry so launch.sh ships only the API key that wing uses. */
export function weeklyProxyConfig(model?: ModelKey, atIso: string = new Date().toISOString()): ProxyConfig {
  const opus = requirePrice("anthropic:" + MODELS.opus.id, atIso);
  const sol = requirePrice("openai:" + MODELS.sol.id, atIso);
  const neon = requirePrice("openrouter:" + MODELS.neon.id, atIso);
  const astra = requirePrice("openai:" + MODELS.astra.id, atIso);

  const allModels: Record<ModelKey, [string, ModelCfg]> = {
    opus: [MODELS.opus.id, {
      route: "anthropic",
      upstream_model: MODELS.opus.id,
      price_per_mtok: toProxyPrice(opus, true),
      ...(opus.long ? { long_prompt: { over_tokens: opus.long.above_input_tokens, price_per_mtok: toProxyPrice(opus.long, true) } } : {}),
    }],
    sol: [MODELS.sol.id, {
      route: "openai",
      upstream_model: MODELS.sol.id,
      bound_bytes_per_token: 3,
      output_cap_tokens: 32000,
      price_per_mtok: toProxyPrice(sol, false),
      ...(sol.long ? { long_prompt: { over_tokens: sol.long.above_input_tokens, price_per_mtok: toProxyPrice(sol.long, false) } } : {}),
    }],
    neon: [MODELS.neon.id, {
      route: "openrouter",
      upstream_model: MODELS.neon.id,
      bound_bytes_per_token: 3,
      output_cap_tokens: 32000,
      price_per_mtok: toProxyPrice(neon, false),
      ...(neon.long ? { long_prompt: { over_tokens: neon.long.above_input_tokens, price_per_mtok: toProxyPrice(neon.long, false) } } : {}),
      body_overrides: {
        provider: openRouterRouting(neon),
      },
    }],
    astra: [MODELS.astra.id, {
      route: "openai",
      upstream_model: MODELS.astra.id,
      bound_bytes_per_token: 3,
      output_cap_tokens: 32000,
      price_per_mtok: toProxyPrice(astra, false),
      ...(astra.long ? { long_prompt: { over_tokens: astra.long.above_input_tokens, price_per_mtok: toProxyPrice(astra.long, false) } } : {}),
    }],
  };

  const keys: ModelKey[] = model ? [model] : ["opus", "sol", "neon", "astra"];
  const models: Record<string, ModelCfg> = {};
  const routes: Record<string, RouteCfg> = {};
  for (const k of keys) {
    const [id, cfg] = allModels[k];
    models[id] = cfg;
    routes[cfg.route] = structuredClone(WEEKLY_PROXY_ROUTES_CONFIG[cfg.route]!);
  }
  return { routes, models };
}
