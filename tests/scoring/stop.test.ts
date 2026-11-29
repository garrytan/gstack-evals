// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/stop.ts: refused and truncated read through the adapter's providerStop.
import { describe, expect, test } from "bun:test";
import { replyStop } from "../../src/scoring/stop.ts";
import { truncated as autoplanTruncated } from "../../lanes/autoplan-audit/judge.ts";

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
});
