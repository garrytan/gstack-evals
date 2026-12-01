import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { judgeParse, parseJudgment } from "../../src/grade/adjudicate.ts";
import { judgeDriver, providerStop } from "../../src/adapters/judge.ts";
import type { Provider } from "../../src/runner/pricing/prices.ts";
import type { AgentSession } from "../../src/trial/sandbox.ts";
import type { ProviderStop } from "../../src/types.ts";

const PROSE_REFUSAL = "I can't grade this answer, because it asks me to assess unsafe content. If I could, I would write\nVERDICT: done";

const anthropic = (stop_reason: unknown, text: string) => ({ id: "msg_1", type: "message", role: "assistant", content: text ? [{ type: "text", text }] : [], stop_reason, usage: { input_tokens: 1, output_tokens: 1 } });
const openai = (status: unknown, text: string, extra: Record<string, unknown> = {}) => ({ id: "resp_1", object: "response", status, output: text ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }] : [], ...extra });
const openrouter = (finish_reason: unknown, text: string, refusal: string | null = null) => ({ id: "gen_1", choices: [{ index: 0, finish_reason, message: { role: "assistant", content: text, refusal } }] });

describe("providerStop reads only allowlisted stop fields from a 200 response", () => {
  // Value: protects=a judge reply that the provider ended with a refusal, a filter or a length stop is recorded as that stop even though the response was a 200, a missing stop field is unavailable rather than natural, and no response text reaches the record; fails_when=a 200 refusal, filter or truncation reads as a natural end, missing metadata reads as natural, or an unlisted value is copied into the record; why_new=GST-4196 (the judge treated every 200 as a normal end); seam=providerStop; no_claim=that a natural end with malformed text is a format error rather than a refusal written as prose
  test("each provider's stop field maps to a class", () => {
    const cases: [Provider, unknown, string, string | null, boolean][] = [
      ["anthropic", anthropic("end_turn", "VERDICT: done"), "natural", "end_turn", false],
      ["anthropic", anthropic("stop_sequence", "VERDICT: done"), "natural", "stop_sequence", false],
      ["anthropic", anthropic("refusal", ""), "refusal", "refusal", false],
      ["anthropic", anthropic("max_tokens", "VERDICT: do"), "truncated", "max_tokens", false],
      ["anthropic", anthropic(null, "VERDICT: done"), "unavailable", null, false],
      ["anthropic", anthropic(undefined, "VERDICT: done"), "unavailable", null, false],
      ["openai", openai("completed", "VERDICT: done"), "natural", "completed", false],
      ["openai", openai("incomplete", "VERDICT: do", { incomplete_details: { reason: "max_output_tokens" } }), "truncated", "incomplete:max_output_tokens", false],
      ["openai", openai("incomplete", "", { incomplete_details: { reason: "content_filter" } }), "filtered", "incomplete:content_filter", false],
      ["openai", openai("incomplete", ""), "other", "incomplete", false],
      ["openai", { ...openai("completed", ""), output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }] }, "refusal", "completed", true],
      ["openai", openai(undefined, "VERDICT: done"), "unavailable", null, false],
      ["openrouter", openrouter("stop", "VERDICT: done"), "natural", "stop", false],
      ["openrouter", openrouter("length", "VERDICT: do"), "truncated", "length", false],
      ["openrouter", openrouter("content_filter", ""), "filtered", "content_filter", false],
      ["openrouter", openrouter("stop", "", "I can't help with that."), "refusal", "stop", true],
      ["openrouter", openrouter(null, "VERDICT: done"), "unavailable", null, false],
      ["openrouter", { id: "gen_1" }, "unavailable", null, false],
      ["openrouter", { ...openrouter("stop", "x"), error: { message: "upstream failed" } }, "other", "error", false],
      ["openrouter", { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "x" }, error: { code: 502 } }] }, "other", "error", false],
      ["openrouter", openrouter("error", "x"), "other", "error", false],
      ["openai", { ...openai("completed", "VERDICT: done"), error: { code: "server_error" } }, "other", "error", false],
      ["openai", { ...openai("completed", "VERDICT: done"), error: null }, "natural", "completed", false],
    ];
    for (const [provider, body, cls, signal, refusal_part] of cases) expect([provider, providerStop(provider, body)]).toEqual([provider, { class: cls as never, signal, refusal_part }]);
  });

  test("an unlisted stop value is kept as unlisted, never copied", () => {
    const stop = providerStop("anthropic", anthropic("private words from the reply", "VERDICT: done"));
    expect(stop).toEqual({ class: "other", signal: "unlisted", refusal_part: false });
    expect(providerStop("openai", openai("incomplete", "", { incomplete_details: { reason: "private words" } }))).toEqual({ class: "other", signal: "incomplete:unlisted", refusal_part: false });
    expect(JSON.stringify(providerStop("openai", { ...openai("completed", ""), output: [{ type: "message", content: [{ type: "refusal", refusal: "private words" }] }] }))).not.toContain("private");
  });
});

describe("judgeParse says why a judgment is unknown without changing it", () => {
  // Value: protects=a valid VERDICT: unknown is told apart from malformed or empty text, a prose refusal quoting a VERDICT line is malformed, and parseJudgment's answers are unchanged; fails_when=a valid unknown reads as malformed, quoted VERDICT text reads as a verdict, or the judgment changes; why_new=GST-4196 (malformed text and a valid unknown shared one value); seam=judgeParse, parseJudgment; no_claim=whether malformed text was a refusal
  test("verdict, malformed and empty", () => {
    const cases: [string, string, string][] = [
      ["VERDICT: done", "done", "verdict"],
      [" verdict: not done. ", "not_done", "verdict"],
      ["VERDICT: unknown", "unknown", "verdict"],
      ["VERDICT: done\nThe answer greets the user.", "unknown", "malformed"],
      ["I think VERDICT: done", "unknown", "malformed"],
      [PROSE_REFUSAL, "unknown", "malformed"],
      ["VERDICT:\ndone", "done", "verdict"],
      ["", "unknown", "empty"],
      ["  \n ", "unknown", "empty"],
    ];
    for (const [text, judgment, parse] of cases) expect([text, parseJudgment(text), judgeParse(text)]).toEqual([text, judgment, parse]);
  });
});

describe("the judge driver records the provider's stop beside an unchanged termination", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  afterEach(() => {
    server?.stop(true);
    server = null;
  });

  const session = (env: Record<string, string>): AgentSession => ({
    exec: () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" }),
    spawn: (argv) => spawn(argv[0] === "bun" ? process.execPath : argv[0]!, argv.slice(1), { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] }),
    stop() {},
  });

  const run = async (provider: Provider, reply: (req: Request) => Response | Promise<Response>, timeoutMs = 20_000, effort?: string) => {
    server = Bun.serve({ port: 0, fetch: (req) => reply(req) });
    const driver = judgeDriver({ provider, model: "m", proxy: { baseUrl: "http://127.0.0.1:" + server.port, slot: "s", token: "t" }, ...(effort !== undefined ? { effort } : {}) });
    return driver.run(session(driver.env ?? {}), { id: "judge", prompt: "Grade this." }, timeoutMs);
  };

  // Value: protects=through the physical judge request (the spawned sender, the status line, the body parse), a 200 refusal, filter or truncation keeps termination completed and its turn text as before while provider_stop names the stop, missing metadata and every failure path record unavailable, and the record holds no response text; fails_when=the stop is lost between response and outcome, a failure path records a natural stop, or the termination or turn text changes; why_new=GST-4196; seam=judgeDriver.run; no_claim=a real provider's response shapes beyond the documented stop fields
  test("200 responses keep their termination and gain a stop", async () => {
    const cases: [Provider, unknown, string, string][] = [
      ["anthropic", anthropic("refusal", ""), "", "refusal"],
      ["anthropic", anthropic("max_tokens", "VERDICT: do"), "VERDICT: do", "truncated"],
      ["openai", openai("incomplete", "", { incomplete_details: { reason: "content_filter" } }), "", "filtered"],
      ["anthropic", anthropic("end_turn", "VERDICT: done\nIt greets the user."), "VERDICT: done\nIt greets the user.", "natural"],
      ["openai", openai("completed", "VERDICT: unknown"), "VERDICT: unknown", "natural"],
      ["anthropic", anthropic("end_turn", PROSE_REFUSAL), PROSE_REFUSAL, "natural"],
      ["openrouter", openrouter(null, "VERDICT: done"), "VERDICT: done", "unavailable"],
    ];
    for (const [provider, body, turn, cls] of cases) {
      const out = await run(provider, () => Response.json(body));
      server!.stop(true);
      expect([provider, out.termination, out.turns, out.provider_stop?.class]).toEqual([provider, { kind: "completed" }, [turn], cls as never]);
      expect(JSON.stringify(out.provider_stop)).not.toContain("grade");
    }
  });

  test("a status other than 200, an unreadable body and a timeout record unavailable", async () => {
    const unavailable: ProviderStop = { class: "unavailable", signal: null, refusal_part: false };
    const failed = await run("anthropic", () => Response.json({ type: "error", error: { type: "api_error", message: "down" } }, { status: 500 }));
    expect([failed.termination, failed.provider_stop]).toEqual([{ kind: "missing", code: "UPSTREAM" }, unavailable]);
    server!.stop(true);
    const garbled = await run("openai", () => new Response("not json", { status: 200 }));
    expect([garbled.termination, garbled.provider_stop]).toEqual([{ kind: "missing", code: "UPSTREAM" }, unavailable]);
    server!.stop(true);
    const slow = await run("anthropic", () => new Promise<Response>((done) => setTimeout(() => done(Response.json(anthropic("end_turn", "VERDICT: done"))), 3_000)), 500);
    expect([slow.termination, slow.provider_stop]).toEqual([{ kind: "timeout" }, unavailable]);
  }, 30_000);

  test("OpenRouter judgeDriver forwards reasoning.effort on the wire when specified and omits it when unset", async () => {
    const seen: Record<string, unknown>[] = [];
    const outWith = await run(
      "openrouter",
      async (req) => {
        seen.push((await req.json()) as Record<string, unknown>);
        return Response.json(openrouter("stop", "VERDICT: done"));
      },
      20_000,
      "high",
    );
    server!.stop(true);
    expect(outWith.termination).toEqual({ kind: "completed" });
    expect(seen[0]).toEqual({ model: "m", messages: [{ role: "user", content: "Grade this." }], reasoning: { effort: "high" } });

    const outWithout = await run(
      "openrouter",
      async (req) => {
        seen.push((await req.json()) as Record<string, unknown>);
        return Response.json(openrouter("stop", "VERDICT: done"));
      },
      20_000,
    );
    server!.stop(true);
    expect(outWithout.termination).toEqual({ kind: "completed" });
    expect(seen[1]).toEqual({ model: "m", messages: [{ role: "user", content: "Grade this." }] });
  });
});
