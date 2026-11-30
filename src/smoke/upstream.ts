// Copyright (c) 2026 Garry Tan. MIT License.
// The smoke tier's fake upstream (workbench plan v2, section 3.4): Anthropic Messages, OpenAI Responses and OpenRouter chat
// completions, with response and usage shapes copied from quick/replay/fake-upstream.ts. quick/replay's upstream answers only
// review findings and verdicts; this one answers each call with the reply the smoke scripted for it, named by the
// x-smoke-call header, so a lane's own grader and judge readers see the reply shapes they read in a real run. It records the
// text of every request it answers. It never sees a key and calls nothing outside this process.
import { JUDGE_ROUTE, judgeAnswer, judgeRequest, providerStop } from "../adapters/judge.ts";
import type { Provider } from "../runner/pricing/prices.ts";
import type { ProviderStop } from "../types.ts";

export interface UpstreamCall {
  id: string;
  route: string;
  model: string;
  /** The request's text, every message block joined. */
  text: string;
}

export interface Upstream {
  base: string;
  calls: UpstreamCall[];
  /** Sends one request through the judge adapter's request builder and reads the answer with its reader. */
  send(id: string, provider: Provider, model: string, prompt: string, reply: string): Promise<{ status: number; text: string; stop: ProviderStop }>;
  stop(): void;
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("") : "";

export function startUpstream(): Upstream {
  const calls: UpstreamCall[] = [];
  const replies = new Map<string, string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      const body = (await req.json()) as { model?: string; messages?: { content: unknown }[]; input?: { content: unknown }[] };
      const id = req.headers.get("x-smoke-call") ?? "";
      const text = (route === "/v1/responses" ? body.input : body.messages)?.map((m) => textOf(m.content)).join("\n") ?? "";
      calls.push({ id, route, model: String(body.model ?? ""), text });
      const reply = replies.get(id);
      if (reply === undefined) return Response.json({ error: { message: "no scripted reply for call " + JSON.stringify(id) } }, { status: 400 });
      const usage = { input: Math.ceil(text.length / 3), output: Math.ceil(reply.length / 3) };
      if (route === "/v1/messages") return Response.json({ model: body.model, content: [{ type: "text", text: reply }], usage: { input_tokens: usage.input, output_tokens: usage.output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, stop_reason: "end_turn" });
      if (route === "/v1/responses") return Response.json({ model: body.model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: reply }] }], usage: { input_tokens: usage.input, output_tokens: usage.output } });
      if (route === "/v1/chat/completions") return Response.json({ model: body.model, choices: [{ message: { content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, cost: 0 } });
      return new Response("not found", { status: 404 });
    },
  });
  const base = "http://127.0.0.1:" + server.port;
  return {
    base,
    calls,
    async send(id, provider, model, prompt, reply) {
      replies.set(id, reply);
      const r = await fetch(base + JUDGE_ROUTE[provider], { method: "POST", headers: { "content-type": "application/json", "x-smoke-call": id }, body: JSON.stringify(judgeRequest(provider, model, prompt, 2000)) });
      const raw = await r.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      return { status: r.status, text: r.status === 200 ? judgeAnswer(provider, parsed) : "", stop: providerStop(provider, parsed) };
    },
    stop: () => server.stop(true),
  };
}
