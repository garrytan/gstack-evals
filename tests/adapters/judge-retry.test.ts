// Copyright (c) 2026 Garry Tan. MIT License.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { JSON_MODE_REFUSAL, JUDGE_MAX_OUTPUT_TOKENS, judgeAnswer, judgeDriver, judgeRequest, resetJsonModeRejections, type JudgeFormat } from "../../src/adapters/judge.ts";
import { judgeCorrection, judgeFormatError, judgeJsonSchema } from "../../src/grade/adjudicate.ts";
import { refuseRequestShape, type Provider } from "../../src/runner/pricing/prices.ts";
import type { AgentSession } from "../../src/trial/sandbox.ts";

// The judge driver's retry rules through the physical request: one metered retry for a reply that fails its format, and
// none for anything else; the provider's JSON mode, and the one free resend when a provider refuses it.

const FORMAT: JudgeFormat = { check: (reply) => judgeFormatError(reply, "absolute"), correction: (error) => judgeCorrection(error, "absolute"), schema: { name: "judgment", schema: judgeJsonSchema("absolute") } };
const GOOD = JSON.stringify({ verdict: "pass", reason: "It meets the rubric.", evidence_quotes: [], criteria: [] });
const BAD = "I think it passes.";
const reply: Record<Provider, (text: string) => unknown> = {
  anthropic: (text) => ({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
  openai: (text) => ({ id: "resp_1", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }] }),
  openrouter: (text) => ({ id: "gen_1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text, refusal: null } }] }),
};
const JSON_MODE: Record<Provider, string> = { anthropic: "output_config", openai: "text", openrouter: "response_format" };
const promptOf = (provider: Provider, body: any): string => (provider === "openai" ? body.input[0].content : body.messages[0].content);

describe("the judge driver's format retry and JSON mode", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  beforeEach(() => resetJsonModeRejections());
  afterEach(() => {
    server?.stop(true);
    server = null;
    resetJsonModeRejections();
  });

  const session = (env: Record<string, string>): AgentSession => ({
    exec: () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" }),
    spawn: (argv) => spawn(argv[0] === "bun" ? process.execPath : argv[0]!, argv.slice(1), { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] }),
    stop() {},
  });

  /** Runs one judge session against a server that answers each request in turn, and returns the outcome and what was sent. */
  const run = async (provider: Provider, answers: ((body: any) => Response | Promise<Response>)[], o: { format?: JudgeFormat | null; model?: string; timeoutMs?: number } = {}) => {
    const seen: any[] = [];
    server?.stop(true);
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = await req.json();
        seen.push(body);
        return (answers[seen.length - 1] ?? (() => Response.json({ error: "no more replies" }, { status: 599 })))(body);
      },
    });
    const format = o.format === null ? {} : { format: o.format ?? FORMAT, maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS };
    const driver = judgeDriver({ provider, model: o.model ?? "m", proxy: { baseUrl: "http://127.0.0.1:" + server.port, slot: "s", token: "t" }, ...format });
    const out = await driver.run(session(driver.env ?? {}), { id: "judge", prompt: "Grade this." }, o.timeoutMs ?? 20_000);
    return { out, seen };
  };
  const ok = (provider: Provider, text: string) => () => Response.json(reply[provider](text));

  test("a reply that reads is one request, in the provider's JSON mode, under the judge's output cap", async () => {
    for (const provider of ["anthropic", "openai", "openrouter"] as Provider[]) {
      const { out, seen } = await run(provider, [ok(provider, GOOD)]);
      expect([provider, out.termination, out.turns, seen.length]).toEqual([provider, { kind: "completed" }, [GOOD], 1]);
      expect(seen[0]).toEqual(judgeRequest(provider, "m", "Grade this.", JUDGE_MAX_OUTPUT_TOKENS, undefined, undefined, FORMAT.schema));
      expect(seen[0][JSON_MODE[provider]]).toBeDefined();
      expect(seen[0][provider === "openai" ? "max_output_tokens" : "max_tokens"]).toBe(8192);
    }
  }, 60_000);

  test("a reply that fails its format is asked for once more, with the fault and the contract after the same prompt", async () => {
    for (const provider of ["anthropic", "openai", "openrouter"] as Provider[]) {
      const { out, seen } = await run(provider, [ok(provider, BAD), ok(provider, GOOD)]);
      expect([provider, out.termination, out.turns, seen.length, out.agent_turns]).toEqual([provider, { kind: "completed" }, [BAD, GOOD], 2, 2]);
      const fault = judgeFormatError(BAD, "absolute")!;
      expect(promptOf(provider, seen[1])).toBe("Grade this.\n\n" + judgeCorrection(fault, "absolute"));
      // The retry quotes nothing from the reply it corrects.
      expect(promptOf(provider, seen[1])).not.toContain("I think");
      expect(seen[1][JSON_MODE[provider]]).toEqual(seen[0][JSON_MODE[provider]]);
    }
  }, 60_000);

  test("a second reply that fails its format ends the session: there is no third request", async () => {
    const { out, seen } = await run("anthropic", [ok("anthropic", BAD), ok("anthropic", "Still prose."), ok("anthropic", GOOD)]);
    expect([out.termination, out.turns, seen.length]).toEqual([{ kind: "completed" }, [BAD, "Still prose."], 2]);
  }, 30_000);

  test("a valid cant_tell is a judgment, so it is not asked for again", async () => {
    const cantTell = JSON.stringify({ verdict: "cant_tell", reason: "The evidence does not show it.", evidence_quotes: [], criteria: [] });
    const { out, seen } = await run("openai", [ok("openai", cantTell), ok("openai", GOOD)]);
    expect([out.turns, seen.length]).toEqual([[cantTell], 1]);
  }, 30_000);

  test("a provider error, an unreadable body or a timeout is never retried, on the first request or the retry", async () => {
    const down = () => Response.json({ type: "error", error: { type: "api_error", message: "down" } }, { status: 500 });
    const first = await run("anthropic", [down, ok("anthropic", GOOD)]);
    expect([first.out.termination, first.out.turns, first.seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [], 1]);
    const onRetry = await run("anthropic", [ok("anthropic", BAD), down, ok("anthropic", GOOD)]);
    expect([onRetry.out.termination, onRetry.out.turns, onRetry.seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [BAD], 2]);
    const garbled = await run("openrouter", [() => new Response("not json", { status: 200 }), ok("openrouter", GOOD)]);
    expect([garbled.out.termination, garbled.seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, 1]);
    const slow = await run("anthropic", [() => new Promise<Response>((done) => setTimeout(() => done(Response.json(reply.anthropic(GOOD))), 3_000)), ok("anthropic", GOOD)], { timeoutMs: 500 });
    expect([slow.out.termination, slow.seen.length]).toEqual([{ kind: "timeout" }, 1]);
  }, 60_000);

  test("a proxy refusal ends the session as that stop, with no resend and no retry", async () => {
    const refuse = (code: string, status: number) => () => Response.json({ type: "error", error: { type: "proxy_refusal", message: code + " the proxy refused this call" } }, { status });
    const cases: [string, number, unknown][] = [
      ["CAP_STOP", 402, { kind: "cap_stop" }],
      ["E_OUTPUT_CAP", 402, { kind: "output_cap" }],
      ["E_ALLOWANCE", 400, { kind: "missing", code: "E_ALLOWANCE" }],
    ];
    for (const [code, status, termination] of cases) {
      const { out, seen } = await run("anthropic", [refuse(code, status), ok("anthropic", GOOD)], { model: "refused-" + code });
      expect([code, out.termination, seen.length]).toEqual([code, termination as never, 1]);
      // A 400 that carries a refusal code does not mark the model as one that refuses JSON mode.
      const again = await run("anthropic", [ok("anthropic", GOOD)], { model: "refused-" + code });
      expect([code, again.seen[0].output_config !== undefined]).toEqual([code, true]);
    }
  }, 60_000);

  test("a provider that answers 400 to JSON mode is sent the same prompt once more without it, and never asked for it again", async () => {
    const reject = () => Response.json({ error: { message: "response_format is not supported by this model" } }, { status: 400 });
    const first = await run("openrouter", [reject, ok("openrouter", BAD), ok("openrouter", GOOD)], { model: "plain" });
    // Three requests: the refused one, the same prompt without JSON mode, and the one format retry, which is still owed.
    expect([first.out.termination, first.out.turns, first.seen.length]).toEqual([{ kind: "completed" }, [BAD, GOOD], 3]);
    expect(first.seen.map((b) => b.response_format !== undefined)).toEqual([true, false, false]);
    expect(promptOf("openrouter", first.seen[1])).toBe("Grade this.");
    expect(first.seen[1]).toEqual(judgeRequest("openrouter", "plain", "Grade this.", JUDGE_MAX_OUTPUT_TOKENS));
    const next = await run("openrouter", [ok("openrouter", GOOD)], { model: "plain" });
    expect([next.seen.length, next.seen[0].response_format]).toEqual([1, undefined]);
    // Another model on the same provider is still asked in JSON mode.
    const other = await run("openrouter", [ok("openrouter", GOOD)], { model: "other" });
    expect(other.seen[0].response_format).toBeDefined();
    // A second 400, without JSON mode, is a provider error: no further resend.
    const twice = await run("openrouter", [reject, reject, ok("openrouter", GOOD)], { model: "broken" });
    expect([twice.out.termination, twice.seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, 2]);
  }, 60_000);

  // Value: protects=only a provider's refusal of JSON mode itself drops JSON mode: any other 400 ends the session as the provider's error, at one request, and a model is remembered as refusing JSON mode only once it answers without it; fails_when=a 400 for a long prompt or a bad model id is sent again as a second paid attempt, or one unrelated 400 turns JSON mode off for the model for the rest of the run; why_new=every 400 used to count as a JSON-mode refusal; seam=judgeDriver against a local server answering 400s; no_claim=the exact words of a live provider's JSON-mode 400, which no paid call has shown
  test("a 400 that does not name JSON mode is the provider's error: it is not sent again, and the model keeps JSON mode", async () => {
    const tooLong = () => Response.json({ error: { message: "This model's maximum context length is 200000 tokens. However, your messages resulted in 240000 tokens." } }, { status: 400 });
    const { out, seen } = await run("openrouter", [tooLong, ok("openrouter", GOOD)], { model: "long" });
    expect([out.termination, out.turns, seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [], 1]);
    const next = await run("openrouter", [ok("openrouter", GOOD)], { model: "long" });
    expect([next.out.termination, next.seen.length, next.seen[0].response_format !== undefined]).toEqual([{ kind: "completed" }, 1, true]);

    // A model that refuses JSON mode and then fails the plain request too has not shown it can answer without it.
    const reject = () => Response.json({ error: { message: "response_format is not supported by this model" } }, { status: 400 });
    const twice = await run("openrouter", [reject, tooLong], { model: "unproven" });
    expect([twice.out.termination, twice.seen.map((b) => b.response_format !== undefined)]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [true, false]]);
    const after = await run("openrouter", [ok("openrouter", GOOD)], { model: "unproven" });
    expect(after.seen[0].response_format).toBeDefined();

    // Nor has one whose plain request comes back 200 with the provider's error in the body: that is no answer.
    const errorBody = () => Response.json({ id: "gen_1", error: { code: 502, message: "upstream overloaded" } });
    const failed = await run("openrouter", [reject, errorBody], { model: "erroring" });
    expect([failed.out.termination, failed.seen.map((b) => b.response_format !== undefined)]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [true, false]]);
    expect((await run("openrouter", [ok("openrouter", GOOD)], { model: "erroring" })).seen[0].response_format).toBeDefined();
    const garbled = await run("openrouter", [reject, () => new Response("not json", { status: 200 })], { model: "garbling" });
    expect(garbled.out.termination).toEqual({ kind: "missing", code: "UPSTREAM" });
    expect((await run("openrouter", [ok("openrouter", GOOD)], { model: "garbling" })).seen[0].response_format).toBeDefined();

    for (const [text, named] of [["Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.", true], ["output_config.format: Extra inputs are not permitted", true], ["Unsupported parameter: 'text.format'", true], ["Structured outputs are not available for this model", true], ["model not found", false], ["messages: at least one message is required", false], ["max_tokens is too large: 8192", false]] as const) expect([text, JSON_MODE_REFUSAL.test(text)]).toEqual([text, named]);
  }, 60_000);

  // Value: protects=a provider's error object in a 200 body, and a reply the provider marks refused or filtered, are never read as a format fault: neither gets the metered retry; fails_when=an error body or a refusal is asked for again as if its format were wrong, which bills a second request and can file a refusal as a dropped judgment; why_new=the format retry used to run on any 200 whose text did not read; seam=judgeDriver against a local server; no_claim=which stop signals a live provider sends
  test("an error object in a 200 body ends the session as a provider error, and a refused or filtered reply is not asked for again", async () => {
    const errorBody = () => Response.json({ id: "gen_1", error: { code: 502, message: "upstream overloaded" } });
    const failed = await run("openrouter", [errorBody, ok("openrouter", GOOD)]);
    expect([failed.out.termination, failed.out.turns, failed.seen.length, failed.out.provider_stop]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [], 1, { class: "other", signal: "error", refusal_part: false }]);
    const onRetry = await run("openrouter", [ok("openrouter", BAD), errorBody, ok("openrouter", GOOD)]);
    expect([onRetry.out.termination, onRetry.out.turns, onRetry.seen.length]).toEqual([{ kind: "missing", code: "UPSTREAM" }, [BAD], 2]);

    const refusedBy: [Provider, unknown, string][] = [
      ["anthropic", { id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "I can't grade this." }], stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 1 } }, "refusal"],
      ["openrouter", { id: "gen_1", choices: [{ index: 0, finish_reason: "content_filter", message: { role: "assistant", content: "", refusal: null } }] }, "filtered"],
      ["openrouter", { id: "gen_1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "", refusal: "I can't grade this." } }] }, "refusal"],
    ];
    for (const [provider, body, cls] of refusedBy) {
      const { out, seen } = await run(provider, [() => Response.json(body), ok(provider, GOOD)]);
      expect([provider, cls, out.termination, seen.length, out.provider_stop?.class, out.agent_turns]).toEqual([provider, cls, { kind: "completed" }, 1, cls as never, 1]);
    }
  }, 60_000);

  test("chat content sent as a list of parts is read as its text, and content with no text is a reply that fails its format, not a crash", async () => {
    const parts = (content: unknown) => () => Response.json({ id: "gen_1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null } }] });
    const read = await run("openrouter", [parts([{ type: "text", text: GOOD.slice(0, 10) }, { type: "text", text: GOOD.slice(10) }])]);
    expect([read.out.termination, read.out.turns, read.seen.length]).toEqual([{ kind: "completed" }, [GOOD], 1]);
    const empty = await run("openrouter", [parts([{ type: "image_url", image_url: { url: "data:," } }]), ok("openrouter", GOOD)]);
    expect([empty.out.termination, empty.out.turns, empty.seen.length]).toEqual([{ kind: "completed" }, ["", GOOD], 2]);
    const odd = await run("openrouter", [parts({ text: GOOD }), parts(7)]);
    expect([odd.out.termination, odd.out.turns, odd.seen.length]).toEqual([{ kind: "completed" }, ["", ""], 2]);
    expect([judgeAnswer("openrouter", reply.openrouter(GOOD)), judgeAnswer("openrouter", { choices: [{ message: { content: null } }] }), judgeAnswer("openrouter", {})]).toEqual([GOOD, "", ""]);
  }, 60_000);

  test("without a format the driver is what it was: one request, no JSON mode, no cap, and prose is not asked for again", async () => {
    const { out, seen } = await run("anthropic", [ok("anthropic", BAD), ok("anthropic", GOOD)], { format: null });
    expect([out.termination, out.turns, seen.length]).toEqual([{ kind: "completed" }, [BAD], 1]);
    expect(seen[0]).toEqual({ model: "m", messages: [{ role: "user", content: "Grade this." }] });
  }, 30_000);
});

describe("the JSON-mode request bodies", () => {
  test("pass the request-shape refusals every metered call passes", () => {
    for (const provider of ["anthropic", "openai", "openrouter"] as Provider[]) {
      const body = judgeRequest(provider, "m", "Grade this.", JUDGE_MAX_OUTPUT_TOKENS, "medium", undefined, FORMAT.schema);
      expect(() => refuseRequestShape(provider, body)).not.toThrow();
      expect(body[JSON_MODE[provider]]).toBeDefined();
    }
  });

  test("carry the strict schema and no tools, tool choice or system prompt", () => {
    const schema = judgeJsonSchema("absolute");
    expect(judgeRequest("anthropic", "m", "p", 8192, undefined, undefined, FORMAT.schema)).toEqual({ model: "m", messages: [{ role: "user", content: "p" }], max_tokens: 8192, output_config: { format: { type: "json_schema", schema } } });
    expect(judgeRequest("openrouter", "m", "p", 8192, undefined, undefined, FORMAT.schema)).toEqual({ model: "m", messages: [{ role: "user", content: "p" }], max_tokens: 8192, response_format: { type: "json_schema", json_schema: { name: "judgment", strict: true, schema } } });
    expect(judgeRequest("openai", "m", "p", 8192, "medium", undefined, FORMAT.schema)).toEqual({ model: "m", input: [{ role: "user", content: "p" }], store: false, max_output_tokens: 8192, reasoning: { effort: "medium" }, text: { format: { type: "json_schema", name: "judgment", strict: true, schema } } });
  });
});
