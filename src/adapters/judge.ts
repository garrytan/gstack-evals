// The judge's session (U10): one model request that declares no tools. The persona's free-form answers use the same
// request (src/usersim/persona.ts), with a smaller output cap. No host CLI runs, so the judge cannot run a
// command, read a file or open a skill: it can only answer from the prompt it is sent. The request leaves from the
// judge's own container on the trial network, which holds no skill and no copy of the agent's work, through its own
// proxy slot; the proxy writes the cell's output cap into it and meters it like any session.
import { createHash } from "node:crypto";
import { chatPrice, openRouterRouting, type Provider } from "../runner/pricing/prices.ts";
import type { AgentDriver, AgentOutcome } from "../trial/trial.ts";
import type { ProviderStop, Termination } from "../types.ts";
import { refusalIn, refusalTermination } from "./claude-code/driver.ts";

/** The route a judge model's one request takes on its provider. */
export const JUDGE_ROUTE: Record<Provider, string> = { anthropic: "/v1/messages", openai: "/v1/responses", openrouter: "/v1/chat/completions" };

/**
 * The judge's reasoning effort on the OpenAI and OpenRouter routes, pinned so a preregistration names it rather than the
 * provider's default. The Anthropic route sends no thinking or reasoning field on judgeRequest, so those models answer
 * without extended thinking unless panelRequest sets output_config.effort.
 */
export const JUDGE_REASONING_EFFORT = "medium";

/**
 * The request body: the model and one user message, and no tools, tool choice or system prompt; with maxOutputTokens, the
 * output cap a smaller request asks for; with effort, reasoning.effort on OpenAI and OpenRouter requests (omitted when
 * undefined so callers that pass no effort keep the same request bytes). With cachePrefix, the start of a prompt that
 * other requests share, the message is two text blocks that join to the same prompt: on Anthropic the first carries a
 * 5-minute cache_control marker, and on OpenAI, which caches on its own, the request names the prefix's hash as its
 * prompt_cache_key. OpenRouter's message stays one string.
 */
export function judgeRequest(provider: Provider, model: string, prompt: string, maxOutputTokens?: number, effort?: string, cachePrefix?: string): Record<string, unknown> {
  const split = cachePrefix && provider !== "openrouter" && prompt.length > cachePrefix.length && prompt.startsWith(cachePrefix);
  const blocks = (type: string) => [{ type, text: cachePrefix!, ...(provider === "anthropic" ? { cache_control: { type: "ephemeral" } } : {}) }, { type, text: prompt.slice(cachePrefix!.length) }];
  const messages = [{ role: "user", content: split ? blocks(provider === "openai" ? "input_text" : "text") : prompt }];
  const cap = maxOutputTokens === undefined ? {} : { [provider === "openai" ? "max_output_tokens" : "max_tokens"]: maxOutputTokens };
  if (provider === "anthropic") return { model, messages, ...cap };
  if (provider === "openrouter") return { model, messages, ...cap, ...(effort === undefined ? {} : { reasoning: { effort } }) };
  return { model, input: messages, store: false, ...cap, ...(effort === undefined ? {} : { reasoning: { effort } }), ...(split ? { prompt_cache_key: createHash("sha256").update(cachePrefix!).digest("hex").slice(0, 32) } : {}) };
}

/**
 * The R131/R138 panel's models (core four plus independent-family backups) and the route each takes. OpenRouter models
 * carry pinned zero-retention providers in src/runner/pricing/prices.ts; Astra and Opus go to their own providers. price is
 * the price-table id the request is reserved and settled at.
 */
export const PANEL_ROUTES: Record<string, { provider: Provider; api: string; price: string }> = {
  "google/gemini-4-neon": { provider: "openrouter", api: "google/gemini-4-neon", price: "openrouter:google/gemini-4-neon" },
  "google/gemini-4-carbon": { provider: "openrouter", api: "google/gemini-4-carbon", price: "openrouter:google/gemini-4-carbon" },
  "openai/gpt-6.2-astra": { provider: "openai", api: "gpt-6.2-astra", price: "openai:gpt-6.2-astra" },
  "anthropic/claude-opus-5-5": { provider: "anthropic", api: "claude-opus-5-5", price: "anthropic:claude-opus-5-5" },
  "x-ai/grok-4.7": { provider: "openrouter", api: "x-ai/grok-4.7", price: "openrouter:x-ai/grok-4.7" },
  "deepseek/deepseek-v4-pro": { provider: "openrouter", api: "deepseek/deepseek-v4-pro", price: "openrouter:deepseek/deepseek-v4-pro" },
  "meta/muse-spark-1.3": { provider: "openrouter", api: "meta/muse-spark-1.3", price: "openrouter:meta/muse-spark-1.3" },
};

/**
 * One panel voter's request: judgeRequest's body for the model's route, with the reasoning effort every route names
 * (output_config.effort on Anthropic, reasoning.effort on OpenAI and OpenRouter). An OpenRouter request also carries the
 * price row's provider routing (pinned providers, max prices, no data collection), so the call cannot fall back to a
 * provider off the pin.
 */
export function panelRequest(model: string, prompt: string, maxOutputTokens: number, effort: string, cachePrefix?: string): { provider: Provider; route: string; body: Record<string, unknown> } {
  const m = PANEL_ROUTES[model];
  if (!m) throw new Error(model + " is not an R131/R138 panel model");
  const body = judgeRequest(m.provider, m.api, prompt, maxOutputTokens, m.provider === "anthropic" ? undefined : effort, cachePrefix);
  if (m.provider === "anthropic") return { provider: m.provider, route: JUDGE_ROUTE.anthropic, body: { ...body, output_config: { effort } } };
  if (m.provider === "openai") return { provider: m.provider, route: JUDGE_ROUTE.openai, body };
  const price = chatPrice(m.price);
  if (!price?.providers?.length) throw new Error(m.api + " has no pinned OpenRouter provider in prices.ts");
  return { provider: m.provider, route: JUDGE_ROUTE.openrouter, body: { ...body, provider: openRouterRouting(price) } };
}

export interface JudgeCacheInput {
  /** sha256 of the archived output the judge read, so a judge result points at the archive by digest. */
  output_digest: string;
  judge_model: string;
  rubric_sha256: string;
  effort: string;
  max_tokens: number;
}

/** The judge cache key: sha256 over the five parts that decide a judge's answer, in a fixed order. A new judge, rubric, effort or cap is a new key, so it re-scores from the archive instead of reusing an answer. */
export function judgeCacheKey(k: JudgeCacheInput): string {
  for (const [name, v] of [["output_digest", k.output_digest], ["rubric_sha256", k.rubric_sha256]] as const) if (!/^[0-9a-f]{64}$/.test(v)) throw new Error(name + " must be a lowercase sha256 hex digest");
  if (!k.judge_model || !k.effort) throw new Error("a judge cache key needs the judge model and its effort");
  if (!Number.isSafeInteger(k.max_tokens) || k.max_tokens <= 0) throw new Error("max_tokens must be a positive whole number");
  return createHash("sha256").update(JSON.stringify(["judge-cache-v1", k.output_digest, k.judge_model, k.rubric_sha256, k.effort, k.max_tokens])).digest("hex");
}

/** The text of the model's answer in the provider's response shape. */
export function judgeAnswer(provider: Provider, body: any): string {
  if (provider === "anthropic") return (body?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
  if (provider === "openai") return (body?.output ?? []).filter((i: any) => i?.type === "message").flatMap((i: any) => i.content ?? []).filter((c: any) => c?.type === "output_text").map((c: any) => c.text).join("");
  return body?.choices?.[0]?.message?.content ?? "";
}

const ANTHROPIC_STOPS: Record<string, ProviderStop["class"]> = { end_turn: "natural", stop_sequence: "natural", max_tokens: "truncated", model_context_window_exceeded: "truncated", refusal: "refusal", pause_turn: "other", tool_use: "other" };
const OPENAI_STATUSES: Record<string, ProviderStop["class"]> = { completed: "natural", incomplete: "other", failed: "other", cancelled: "other", in_progress: "other", queued: "other" };
const OPENAI_INCOMPLETE: Record<string, ProviderStop["class"]> = { max_output_tokens: "truncated", content_filter: "filtered" };
const OPENROUTER_FINISHES: Record<string, ProviderStop["class"]> = { stop: "natural", length: "truncated", content_filter: "filtered", tool_calls: "other", error: "other" };

/** The stop of a request whose response could not be read: no status, no body, or a timeout. */
export const STOP_UNAVAILABLE: ProviderStop = { class: "unavailable", signal: null, refusal_part: false };

/**
 * How the provider said a 200 response ended, from its allowlisted stop fields only: Anthropic's stop_reason, OpenAI's
 * status and incomplete_details.reason, and OpenRouter's finish_reason. A structured refusal part (OpenAI's refusal
 * content, OpenRouter's message.refusal) makes the class refusal whatever the stop field says. An error object in the body
 * (top level, or on OpenRouter's choice) makes the class other with signal "error", whatever the stop field says. A
 * missing stop field is unavailable, never natural; a value off the allowlist is kept as "unlisted" with class other.
 */
export function providerStop(provider: Provider, body: any): ProviderStop {
  const pick = (table: Record<string, ProviderStop["class"]>, value: unknown) => (typeof value !== "string" ? null : Object.hasOwn(table, value) ? { signal: value, class: table[value]! } : { signal: "unlisted", class: "other" as const });
  let refusal_part = false;
  let read: { signal: string; class: ProviderStop["class"] } | null;
  if (provider === "anthropic") read = pick(ANTHROPIC_STOPS, body?.stop_reason);
  else if (provider === "openai") {
    refusal_part = (Array.isArray(body?.output) ? body.output : []).some((i: any) => Array.isArray(i?.content) && i.content.some((c: any) => c?.type === "refusal"));
    read = pick(OPENAI_STATUSES, body?.status);
    if (read?.signal === "incomplete") {
      const reason = pick(OPENAI_INCOMPLETE, body?.incomplete_details?.reason);
      if (reason) read = { signal: "incomplete:" + reason.signal, class: reason.class };
    }
  } else {
    const choice = Array.isArray(body?.choices) ? body.choices[0] : undefined;
    refusal_part = typeof choice?.message?.refusal === "string" && choice.message.refusal.length > 0;
    read = pick(OPENROUTER_FINISHES, choice?.finish_reason);
  }
  const failed = (o: any) => o?.error !== undefined && o?.error !== null;
  if (failed(body) || (provider === "openrouter" && Array.isArray(body?.choices) && failed(body.choices[0]))) return { class: "other", signal: "error", refusal_part };
  if (refusal_part) return { class: "refusal", signal: read?.signal ?? null, refusal_part };
  return read ? { ...read, refusal_part } : { ...STOP_UNAVAILABLE };
}

/** The script that sends the request on stdin to the slot's route and prints the status and body; the slot's base URL and bearer come from the session env names the proxy's other clients use. */
const send = (route: string): string =>
  "const r = await fetch((process.env.ANTHROPIC_BASE_URL ?? process.env.OPENAI_BASE_URL) + " + JSON.stringify(route) + ", { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', authorization: 'Bearer ' + (process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.OPENAI_API_KEY) }, body: await Bun.stdin.text() }); process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() }));";

export function judgeDriver(o: { provider: Provider; model: string; proxy: { baseUrl: string; slot: string; token: string }; maxOutputTokens?: number; effort?: string; cachePrefix?: string }): AgentDriver {
  const base = o.proxy.baseUrl.replace(/\/+$/, "") + "/" + o.proxy.slot + "/" + o.provider;
  return {
    env: o.provider === "anthropic" ? { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: o.proxy.token } : { OPENAI_BASE_URL: base, OPENAI_API_KEY: o.proxy.token },
    run: async (session, task, timeoutMs) => {
      const child = session.spawn(["bun", "-e", send(JUDGE_ROUTE[o.provider])]);
      let out = "";
      child.stdout?.on("data", (d) => (out += d));
      const closed = new Promise<boolean>((resolve) => {
        child.on("close", () => resolve(true));
        child.on("error", () => resolve(true));
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
      child.stdin?.end(JSON.stringify(judgeRequest(o.provider, o.model, task.prompt, o.maxOutputTokens, o.effort, o.cachePrefix)));
      const done = await Promise.race([closed, timedOut]);
      clearTimeout(timer);
      if (!done) child.kill("SIGKILL");
      const end = (termination: Termination, turns: string[] = [], provider_stop: ProviderStop = STOP_UNAVAILABLE): AgentOutcome => ({ turns, termination, provider_stop: { ...provider_stop }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: turns.length, loaded_bytes: null });
      if (!done) return end({ kind: "timeout" });
      let reply: { status: number; body: string };
      try {
        reply = JSON.parse(out);
      } catch {
        return end({ kind: "missing", code: "UPSTREAM" });
      }
      if (reply.status !== 200) {
        const refusal = refusalIn(reply.body);
        return end(refusal ? refusalTermination(refusal) : { kind: "missing", code: "UPSTREAM" });
      }
      try {
        const body = JSON.parse(reply.body);
        return end({ kind: "completed" }, [judgeAnswer(o.provider, body)], providerStop(o.provider, body));
      } catch {
        return end({ kind: "missing", code: "UPSTREAM" });
      }
    },
  };
}
