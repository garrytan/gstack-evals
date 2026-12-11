// Unified reasoning-model timeout and maxOutputTokens safety bounds.
//
// Long-tail reasoning models (such as google/gemini-4-neon and google/gemini-4-carbon) exhibit p99 latencies above
// 180s and can suffer either silent empty-200 truncations at 16K output caps or runaway thinking loops when uncapped
// at 65K. This module defines canonical bounds and enforces fail-closed minimums (>=300s timeout, >=1025 tokens) for
// reasoning models unless an explicit unit-test override flag is passed.

export const MIN_REASONING_TIMEOUT_MS = 300_000;
export const MIN_REASONING_MAX_OUTPUT_TOKENS = 1_025;
export const GEMINI_REASONING_MAX_OUTPUT_TOKENS = 24_576;
export const GEMINI_REASONING_TRUNCATION_FLOOR_TOKENS = 16_384;
export const DEFAULT_REASONING_MAX_OUTPUT_TOKENS = 16_384;
export const DEFAULT_STANDARD_TIMEOUT_MS = 120_000;
export const DEFAULT_STANDARD_MAX_OUTPUT_TOKENS = 8_192;

export class ReasoningBoundsError extends Error {}

export interface ReasoningBoundsOverrides {
  /** Requested per-call timeout in milliseconds. */
  timeoutMs?: number;
  /** Requested max output tokens cap. */
  maxOutputTokens?: number;
  /** Optional explicit thinking/reasoning token budget. */
  thinkingBudget?: number;
  /** Explicit test-only escape hatch allowing <300s timeouts, <1025 token caps, or uncapped overrides. */
  allowUnsafeTestOverride?: boolean;
}

export interface ResolvedReasoningBounds {
  model: string;
  isReasoningModel: boolean;
  isGeminiReasoning: boolean;
  timeoutMs: number;
  maxOutputTokens: number;
  /** Upper output-token ceiling enforced for this model (24,576 for Gemini 4 Neon/Carbon), or null when none. */
  maxOutputTokensCeiling: number | null;
  thinkingBudget: number | null;
  /** True when requested maxOutputTokens exceeded the model ceiling and was clamped down. */
  clamped: boolean;
  /** True when a Gemini 4 reasoning call sits at or below the 16K silent-truncation floor. */
  truncationRisk: boolean;
  /** True when allowUnsafeTestOverride bypassed a reasoning-model safety bound. */
  testOverrideApplied: boolean;
}

/** Normalizes a model identifier to its lowercased bare model name without provider prefix or :effort/@version suffix. */
function bareNormalizedModel(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const tail = trimmed.split("/").pop() ?? "";
  return tail.replace(/[:@].*$/, "").replaceAll(".", "-");
}

const GEMINI_REASONING_PATTERNS: readonly RegExp[] = [
  /^gemini-4-(?:neon|carbon)(?:$|[-_])/,
  /^gemini-2-5-pro(?:$|[-_])/,
  /^gemini-3-pro(?:$|[-_])/,
  /^gemini-.*-thinking(?:$|[-_])/,
];

const OTHER_REASONING_PATTERNS: readonly RegExp[] = [
  /^claude-(?:opus|sonnet|fable)-(?:4|5)(?:$|[-_])/,
  /^gpt-6(?:-[123])?-(?:astra|sol)(?:$|[-_])/,
  /^o[134](?:$|[-_])/,
  /^grok-4-7(?:$|[-_])/,
  /^deepseek-(?:v4-pro|r1)(?:$|[-_])/,
  /^muse-spark-1-3(?:$|[-_])/,
];

export function isGeminiReasoningModel(model: string): boolean {
  if (typeof model !== "string" || !model.trim()) return false;
  const bare = bareNormalizedModel(model);
  return GEMINI_REASONING_PATTERNS.some((re) => re.test(bare));
}

export function isReasoningModel(model: string): boolean {
  if (typeof model !== "string" || !model.trim()) return false;
  if (isGeminiReasoningModel(model)) return true;
  const bare = bareNormalizedModel(model);
  return OTHER_REASONING_PATTERNS.some((re) => re.test(bare));
}

/**
 * Resolves and validates timeoutMs and maxOutputTokens for a model call.
 *
 * For reasoning models:
 * - Default timeoutMs is MIN_REASONING_TIMEOUT_MS (300,000ms).
 * - Default maxOutputTokens is 24,576 for Gemini 4 Neon/Carbon and 16,384 for other reasoning models.
 * - Rejects timeoutMs < 300,000ms and maxOutputTokens < 1,025 unless allowUnsafeTestOverride is true.
 * - Clamps Gemini 4 Neon/Carbon maxOutputTokens > 24,576 down to 24,576 unless allowUnsafeTestOverride is true.
 */
export function resolveReasoningBounds(model: string, overrides: ReasoningBoundsOverrides = {}): ResolvedReasoningBounds {
  if (typeof model !== "string" || !model.trim()) {
    throw new ReasoningBoundsError("model identifier must be a non-empty string");
  }
  const allowOverride = overrides.allowUnsafeTestOverride === true;
  const geminiReasoning = isGeminiReasoningModel(model);
  const reasoning = isReasoningModel(model);

  const defaultTimeout = reasoning ? MIN_REASONING_TIMEOUT_MS : DEFAULT_STANDARD_TIMEOUT_MS;
  const defaultMaxTokens = geminiReasoning
    ? GEMINI_REASONING_MAX_OUTPUT_TOKENS
    : reasoning
      ? DEFAULT_REASONING_MAX_OUTPUT_TOKENS
      : DEFAULT_STANDARD_MAX_OUTPUT_TOKENS;

  const requestedTimeout = overrides.timeoutMs ?? defaultTimeout;
  if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
    throw new ReasoningBoundsError("timeoutMs must be a finite positive number (got " + String(requestedTimeout) + ")");
  }

  let testOverrideApplied = false;
  if (reasoning && requestedTimeout < MIN_REASONING_TIMEOUT_MS) {
    if (!allowOverride) {
      throw new ReasoningBoundsError(
        "reasoning model " +
          model +
          " requires timeoutMs >= " +
          MIN_REASONING_TIMEOUT_MS +
          "ms (got " +
          requestedTimeout +
          "ms); pass allowUnsafeTestOverride: true only in tests",
      );
    }
    testOverrideApplied = true;
  }

  const requestedMaxTokens = overrides.maxOutputTokens ?? defaultMaxTokens;
  if (!Number.isSafeInteger(requestedMaxTokens) || requestedMaxTokens <= 0) {
    throw new ReasoningBoundsError(
      "maxOutputTokens must be a positive safe integer (got " + String(requestedMaxTokens) + ")",
    );
  }

  if (reasoning && requestedMaxTokens < MIN_REASONING_MAX_OUTPUT_TOKENS) {
    if (!allowOverride) {
      throw new ReasoningBoundsError(
        "reasoning model " +
          model +
          " requires maxOutputTokens >= " +
          MIN_REASONING_MAX_OUTPUT_TOKENS +
          " (got " +
          requestedMaxTokens +
          "); pass allowUnsafeTestOverride: true only in tests",
      );
    }
    testOverrideApplied = true;
  }

  let maxOutputTokens = requestedMaxTokens;
  let clamped = false;
  const ceiling = geminiReasoning ? GEMINI_REASONING_MAX_OUTPUT_TOKENS : null;
  if (ceiling !== null && requestedMaxTokens > ceiling) {
    if (allowOverride) {
      testOverrideApplied = true;
    } else {
      maxOutputTokens = ceiling;
      clamped = true;
    }
  }

  let thinkingBudget: number | null = null;
  if (overrides.thinkingBudget !== undefined) {
    if (!Number.isSafeInteger(overrides.thinkingBudget) || overrides.thinkingBudget <= 0) {
      throw new ReasoningBoundsError(
        "thinkingBudget must be a positive safe integer (got " + String(overrides.thinkingBudget) + ")",
      );
    }
    if (reasoning && overrides.thinkingBudget >= maxOutputTokens) {
      if (!allowOverride) {
        throw new ReasoningBoundsError(
          "thinkingBudget (" +
            overrides.thinkingBudget +
            ") must be smaller than maxOutputTokens (" +
            maxOutputTokens +
            ") for reasoning model " +
            model,
        );
      }
      testOverrideApplied = true;
    }
    thinkingBudget = overrides.thinkingBudget;
  }

  return {
    model,
    isReasoningModel: reasoning,
    isGeminiReasoning: geminiReasoning,
    timeoutMs: requestedTimeout,
    maxOutputTokens,
    maxOutputTokensCeiling: ceiling,
    thinkingBudget,
    clamped,
    truncationRisk: geminiReasoning && maxOutputTokens <= GEMINI_REASONING_TRUNCATION_FLOOR_TOKENS,
    testOverrideApplied,
  };
}
