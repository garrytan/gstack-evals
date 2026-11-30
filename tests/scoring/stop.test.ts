// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/stop.ts: refused and truncated read through the adapter's providerStop.
import { describe, expect, test } from "bun:test";
import { replyStop } from "../../src/scoring/stop.ts";
import { truncated as autoplanTruncated } from "../../lanes/autoplan-audit/judge.ts";
import { judgeClient, type Transport } from "../../lanes/outcome-skills/cso/judge/client.ts";

const pick = (r: ReturnType<typeof replyStop>) => ({ class: r.stop.class, refused: r.refused, truncated: r.truncated });

describe("reply stop", () => {
  test("Anthropic: max_tokens and a full context window are truncated, refusal is refused, end_turn is neither", () => {
    expect(pick(replyStop("anthropic", { stop_reason: "max_tokens" }))).toEqual({ class: "truncated", refused: false, truncated: true });
    expect(pick(replyStop("anthropic", { stop_reason: "model_context_window_exceeded" }))).toEqual({ class: "truncated", refused: false, truncated: true });
    expect(pick(replyStop("anthropic", { stop_reason: "refusal" }))).toEqual({ class: "refusal", refused: true, truncated: false });
    expect(pick(replyStop("anthropic", { stop_reason: "end_turn" }))).toEqual({ class: "natural", refused: false, truncated: false });
  });
  test("OpenAI: an output-cap incompletion is truncated, a content filter or a refusal part is refused", () => {
    expect(pick(replyStop("openai", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }))).toEqual({ class: "truncated", refused: false, truncated: true });
    expect(pick(replyStop("openai", { status: "incomplete", incomplete_details: { reason: "content_filter" } }))).toEqual({ class: "filtered", refused: true, truncated: false });
    expect(pick(replyStop("openai", { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }))).toEqual({ class: "refusal", refused: true, truncated: false });
    expect(pick(replyStop("openai", { status: "completed", output: [] }))).toEqual({ class: "natural", refused: false, truncated: false });
  });
  test("OpenRouter: length is truncated, content_filter and a message refusal are refused", () => {
    expect(pick(replyStop("openrouter", { choices: [{ finish_reason: "length", message: { content: "x" } }] }))).toEqual({ class: "truncated", refused: false, truncated: true });
    expect(pick(replyStop("openrouter", { choices: [{ finish_reason: "content_filter", message: { content: "" } }] }))).toEqual({ class: "filtered", refused: true, truncated: false });
    expect(pick(replyStop("openrouter", { choices: [{ finish_reason: "stop", message: { content: "", refusal: "no" } }] }))).toEqual({ class: "refusal", refused: true, truncated: false });
  });
  test("an error body, a missing stop field or an unlisted value is neither refused nor truncated", () => {
    expect(pick(replyStop("anthropic", { stop_reason: "max_tokens", error: { type: "overloaded" } }))).toEqual({ class: "other", refused: false, truncated: false });
    expect(pick(replyStop("openai", {}))).toEqual({ class: "unavailable", refused: false, truncated: false });
    expect(pick(replyStop("openrouter", { choices: [{ finish_reason: "weird" }] }))).toEqual({ class: "other", refused: false, truncated: false });
  });
  test("it differs from the frozen autoplan-audit copy only where that copy counts every OpenAI incompletion as truncated", () => {
    const filtered = { status: "incomplete", incomplete_details: { reason: "content_filter" } };
    expect(autoplanTruncated("openai", filtered)).toBe(true);
    expect(replyStop("openai", filtered).truncated).toBe(false);
    for (const [p, b] of [["anthropic", { stop_reason: "max_tokens" }], ["anthropic", { stop_reason: "end_turn" }], ["openai", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }], ["openrouter", { choices: [{ finish_reason: "length" }] }], ["openrouter", { choices: [{ finish_reason: "stop" }] }]] as const)
      expect(replyStop(p, b).truncated).toBe(autoplanTruncated(p, b));
  });
  test("it reads refusal, filter, cap and natural bodies as the /cso lane's own client does, on every provider", async () => {
    const bodies = {
      openai: [{ status: "completed", output: [] }, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, { status: "incomplete", incomplete_details: { reason: "content_filter" } }, { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }],
      anthropic: [{ stop_reason: "end_turn" }, { stop_reason: "max_tokens" }, { stop_reason: "refusal" }],
      openrouter: [{ choices: [{ finish_reason: "stop", message: { content: "x" } }] }, { choices: [{ finish_reason: "length", message: { content: "x" } }] }, { choices: [{ finish_reason: "content_filter", message: { content: "" } }] }, { choices: [{ finish_reason: "stop", message: { content: "", refusal: "no" } }] }],
    } as const;
    const models = { openai: "openai/gpt-6.2-astra", anthropic: "anthropic:claude-opus-5-5", openrouter: "google/gemini-4-carbon" } as const;
    for (const provider of ["openai", "anthropic", "openrouter"] as const)
      for (const body of bodies[provider]) {
        const transport: Transport = async () => ({ status: 200, body });
        const lane = await judgeClient(models[provider], "judge", transport, { maxOutputTokens: 100, effort: "medium" }).ask("p");
        const shared = replyStop(provider, body);
        expect({ refused: shared.refused, truncated: shared.truncated }).toEqual({ refused: lane.refused, truncated: lane.truncated });
      }
  });
});
