import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REASONING_MAX_OUTPUT_TOKENS,
  DEFAULT_STANDARD_MAX_OUTPUT_TOKENS,
  DEFAULT_STANDARD_TIMEOUT_MS,
  GEMINI_REASONING_MAX_OUTPUT_TOKENS,
  isGeminiReasoningModel,
  isReasoningModel,
  MIN_REASONING_MAX_OUTPUT_TOKENS,
  MIN_REASONING_TIMEOUT_MS,
  ReasoningBoundsError,
  resolveReasoningBounds,
} from "../../src/runner/reasoning-bounds.ts";

describe("reasoning-model bounds constants and classification", () => {
  test("exports canonical >=300s timeout and 24,576 Gemini reasoning output cap", () => {
    expect(MIN_REASONING_TIMEOUT_MS).toBe(300_000);
    expect(GEMINI_REASONING_MAX_OUTPUT_TOKENS).toBe(24_576);
    expect(MIN_REASONING_MAX_OUTPUT_TOKENS).toBe(1_025);
  });

  test("distinguishes Gemini 4 reasoning models, other reasoning models, and standard models", () => {
    for (const m of ["google/gemini-4-neon", "google/gemini-4-carbon", "gemini-4-neon-preview", "openrouter/google/gemini-4-carbon:high"]) {
      expect(isGeminiReasoningModel(m)).toBe(true);
      expect(isReasoningModel(m)).toBe(true);
    }
    for (const m of ["anthropic/claude-opus-5-5", "openai/gpt-6.3-astra", "gpt-6.3-astra:high", "openai/gpt-6.3-astra-2026-12-11", "openai/gpt-6.2-astra", "openai/gpt-6-astra", "openai/gpt-6.2-sol", "x-ai/grok-4.7", "deepseek/deepseek-v4-pro"]) {
      expect(isGeminiReasoningModel(m)).toBe(false);
      expect(isReasoningModel(m)).toBe(true);
    }
    for (const m of ["claude-haiku-5-5", "gpt-6-luna", "google/gemini-4-argon", "particle-ai/particle-1", "deepseek/deepseek-v4.1-flash-1017"]) {
      expect(isGeminiReasoningModel(m)).toBe(false);
      expect(isReasoningModel(m)).toBe(false);
    }
  });
});

describe("resolveReasoningBounds", () => {
  test("Gemini 4 Neon and Carbon default to 24K cap, flag 16K truncation risk, and clamp 65K runaway caps to 24K", () => {
    for (const model of ["google/gemini-4-neon", "google/gemini-4-carbon"]) {
      const def = resolveReasoningBounds(model);
      expect(def).toEqual({
        model,
        isReasoningModel: true,
        isGeminiReasoning: true,
        timeoutMs: 300_000,
        maxOutputTokens: 24_576,
        maxOutputTokensCeiling: 24_576,
        thinkingBudget: null,
        clamped: false,
        truncationRisk: false,
        testOverrideApplied: false,
      });

      const cap16k = resolveReasoningBounds(model, { maxOutputTokens: 16_384 });
      expect(cap16k.maxOutputTokens).toBe(16_384);
      expect(cap16k.clamped).toBe(false);
      expect(cap16k.truncationRisk).toBe(true);

      const cap24k = resolveReasoningBounds(model, { maxOutputTokens: 24_576 });
      expect(cap24k.maxOutputTokens).toBe(24_576);
      expect(cap24k.clamped).toBe(false);
      expect(cap24k.truncationRisk).toBe(false);

      const cap65k = resolveReasoningBounds(model, { maxOutputTokens: 65_536 });
      expect(cap65k.maxOutputTokens).toBe(24_576);
      expect(cap65k.clamped).toBe(true);
      expect(cap65k.truncationRisk).toBe(false);
    }
  });

  test("other reasoning models default to >=300s timeout and 16,384 output tokens without Gemini 24K clamp", () => {
    const opus = resolveReasoningBounds("anthropic/claude-opus-5-5");
    expect(opus.timeoutMs).toBe(300_000);
    expect(opus.maxOutputTokens).toBe(DEFAULT_REASONING_MAX_OUTPUT_TOKENS);
    expect(opus.maxOutputTokensCeiling).toBeNull();

    const highCap = resolveReasoningBounds("anthropic/claude-opus-5-5", { maxOutputTokens: 32_768, timeoutMs: 420_000 });
    expect(highCap.maxOutputTokens).toBe(32_768);
    expect(highCap.timeoutMs).toBe(420_000);
    expect(highCap.clamped).toBe(false);
  });

  test("rejects undersized token caps (<1025), <300s timeouts, and impossible thinkingBudgets for reasoning models", () => {
    expect(() => resolveReasoningBounds("google/gemini-4-neon", { maxOutputTokens: 1024 })).toThrow(ReasoningBoundsError);
    expect(() => resolveReasoningBounds("anthropic/claude-opus-5-5", { maxOutputTokens: 512 })).toThrow(ReasoningBoundsError);
    expect(resolveReasoningBounds("anthropic/claude-opus-5-5", { maxOutputTokens: 1025 }).maxOutputTokens).toBe(1025);

    expect(() => resolveReasoningBounds("google/gemini-4-carbon", { timeoutMs: 120_000 })).toThrow(ReasoningBoundsError);
    expect(() => resolveReasoningBounds("openai/gpt-6.3-astra", { timeoutMs: 299_999 })).toThrow(ReasoningBoundsError);
    expect(() => resolveReasoningBounds("openai/gpt-6.3-astra", { maxOutputTokens: 1024 })).toThrow(ReasoningBoundsError);
    expect(resolveReasoningBounds("openai/gpt-6.3-astra")).toMatchObject({ isReasoningModel: true, isGeminiReasoning: false, timeoutMs: 300_000, maxOutputTokens: DEFAULT_REASONING_MAX_OUTPUT_TOKENS, maxOutputTokensCeiling: null });
    expect(() => resolveReasoningBounds("openai/gpt-6.2-astra", { timeoutMs: 299_999 })).toThrow(ReasoningBoundsError);
    expect(resolveReasoningBounds("openai/gpt-6.2-astra", { timeoutMs: 300_000 }).timeoutMs).toBe(300_000);

    expect(() =>
      resolveReasoningBounds("google/gemini-4-neon", { maxOutputTokens: 24_576, thinkingBudget: 24_576 }),
    ).toThrow(ReasoningBoundsError);
    expect(
      resolveReasoningBounds("google/gemini-4-neon", { maxOutputTokens: 24_576, thinkingBudget: 16_000 }).thinkingBudget,
    ).toBe(16_000);

    expect(() => resolveReasoningBounds("")).toThrow(ReasoningBoundsError);
    expect(() => resolveReasoningBounds("google/gemini-4-neon", { timeoutMs: 0, allowUnsafeTestOverride: true })).toThrow(ReasoningBoundsError);
    expect(() => resolveReasoningBounds("google/gemini-4-neon", { maxOutputTokens: 0, allowUnsafeTestOverride: true })).toThrow(ReasoningBoundsError);
  });

  test("allows explicit allowUnsafeTestOverride for unit tests and leaves standard non-reasoning models unconstrained", () => {
    const overridden = resolveReasoningBounds("google/gemini-4-carbon", {
      timeoutMs: 5_000,
      maxOutputTokens: 256,
      allowUnsafeTestOverride: true,
    });
    expect(overridden.timeoutMs).toBe(5_000);
    expect(overridden.maxOutputTokens).toBe(256);
    expect(overridden.testOverrideApplied).toBe(true);

    const standard = resolveReasoningBounds("gpt-6-luna");
    expect(standard.isReasoningModel).toBe(false);
    expect(standard.timeoutMs).toBe(DEFAULT_STANDARD_TIMEOUT_MS);
    expect(standard.maxOutputTokens).toBe(DEFAULT_STANDARD_MAX_OUTPUT_TOKENS);

    const smallStandard = resolveReasoningBounds("claude-haiku-5-5", { timeoutMs: 30_000, maxOutputTokens: 512 });
    expect(smallStandard.timeoutMs).toBe(30_000);
    expect(smallStandard.maxOutputTokens).toBe(512);
    expect(smallStandard.testOverrideApplied).toBe(false);
  });
});
