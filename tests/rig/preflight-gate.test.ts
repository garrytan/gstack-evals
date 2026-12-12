import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROBE_MODELS,
  PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS,
  PREFLIGHT_GATE_BUDGET_THRESHOLD_USD,
  PREFLIGHT_PROVIDERS,
  PROVIDER_KEY_ENV,
  PreflightGateError,
  assertPreflightGate,
  benchmarkModelFamily,
  buildProviderProbeRequest,
  classifyProviderResponse,
  inferProviderForModel,
  inferProvidersFromModels,
  isValidPreflightGateProof,
  preflightGateCli,
  resolveModelRoute,
  resolvePreflightTargets,
  runPreflightGate,
  runPreflightSelftest,
  runProviderPreflight,
  scrubProviderDetail,
  shouldEnforcePreflightGate,
  validateBenchmarkJudgeConfig,
  type FetchLike,
  type PreflightGateProof,
  type PreflightProvider,
  type SelftestReport,
} from "../../src/rig/preflight-gate.ts";
import * as preflightModule from "../../src/skill-eval/cli/preflight.ts";
import { checkReviewLedgerAdmissions, main as reviewUnitsMain, sumCellItemsCapMicros } from "../../src/trial/review/cli.ts";
import { l1Main, L1_PROFILE, sha256 as l1Sha256 } from "../../quick/laneb/l1/l1.ts";
import { Ledger as L1Ledger } from "../../quick/laneb/runner/ledger.ts";
import * as skillEvalModule from "../../src/skill-eval/cli/skill-eval.ts";
import * as proxyPreflightModule from "../../src/trial/review/proxy-preflight.ts";
import { resolveCall } from "../../src/skill-eval/cli/call.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { preflight, preflightProviders, preflightTargets, runLivePreflightGate } from "../../src/skill-eval/cli/preflight.ts";
import { failClosedClassifierPreflight } from "../../src/trial/review/proxy-preflight.ts";
import {
  lockHoldoutSplit,
  runGuardedHillclimbStep,
  type HillclimbMetrics,
  type HillclimbTemplatePolicy,
} from "../../src/workbench/hillclimb.ts";
import type { ArmRequest, ArmRunner } from "../../src/workbench/arms.ts";
import { readLog } from "../../src/workbench/log.ts";
import { loopPaths, openLoop, runHillclimbTry, runTry, type LoopDeps } from "../../src/workbench/ops.ts";
import { machineId, openLease, reconcileLease, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { fingerprintSha, hostFingerprint, REQUIRED_PROBES, writeAdmission } from "../../src/rig/admission.ts";
import { checkout } from "../../src/rig/checkout.ts";
import { recipeHash, recipeInputs } from "../../src/rig/recipe.ts";
import { LedgerError, readItem } from "../../src/runner/ledger/record.ts";
import { enforceWeeklyPreflightGate, runWeeklyCli, weeklyPreflightSpec } from "../../lanes/weekly-stable/cli.ts";
import { openLocalLedger } from "../../src/runner/ledger/local.ts";
import { verifyWeeklyPreparePreflight, weeklyProvidersForModel } from "../../lanes/weekly-stable/prepare-run.ts";
import { STUB_PREFLIGHT_ENV, hex, loopConfig, mockOkPreflightFetch, mockOkPreflightSelftest } from "../workbench/helpers.ts";

const dirs: string[] = [];
const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const stubEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  ...STUB_PREFLIGHT_ENV,
  ...overrides,
});

const captureCli = async (
  argv: string[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
    selftest?: () => Promise<SelftestReport>;
    timeoutMs?: number;
  } = {},
) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await preflightGateCli(
    opts.timeoutMs !== undefined ? [...argv, "--timeout-ms", String(opts.timeoutMs)] : argv,
    {
      out: (s) => out.push(s + "\n"),
      err: (s) => err.push(s + "\n"),
    },
    {
      env: opts.env ?? stubEnv(),
      fetchImpl: opts.fetchImpl ?? mockOkPreflightFetch,
      selftest: opts.selftest,
    },
  );
  return { code, stdout: out.join(""), stderr: err.join("") };
};

describe("Check A: keyless planted-bug selftest ($0 API)", () => {
  test("passes all 5 core failure modes with clean controls passing and planted mutations caught", async () => {
    const report = await runPreflightSelftest();
    expect(report.ok).toBe(true);
    expect(report.code).toBeNull();
    expect(report.checks.map((c) => c.id)).toEqual([
      "grader-mutation",
      "proxy-metering-usage",
      "cap-stop-reserve",
      "sandbox-containment-egress",
      "judge-config-format",
    ]);
    for (const check of report.checks) {
      expect(check.ok).toBe(true);
      expect(check.controlPassed).toBe(true);
      expect(check.mutationCaught).toBe(true);
      expect(check.caughtCodes.length).toBeGreaterThan(0);
    }

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("grader-mutation")!.caughtCodes).toContain("E_GRADER_LOCK");
    expect(byId.get("grader-mutation")!.caughtCodes).toContain("VACUOUS_CHECK");
    expect(byId.get("proxy-metering-usage")!.caughtCodes).toContain("E_PROVIDER_PREFLIGHT");
    expect(byId.get("cap-stop-reserve")!.caughtCodes).toContain("E_ALLOWANCE");
    expect(byId.get("cap-stop-reserve")!.caughtCodes).toContain("E_HILLCLIMB_GUARD");
    expect(byId.get("sandbox-containment-egress")!.caughtCodes).toContain("E_SANDBOX_HYGIENE");
    expect(byId.get("judge-config-format")!.caughtCodes).toContain("E_MODEL_POLICY");
  });

  test("validateBenchmarkJudgeConfig rejects Google-on-Google benchmark judge and accepts cross-family judge", () => {
    const sameFamily = validateBenchmarkJudgeConfig({
      subject: "google/gemini-4-neon",
      judge: "google/gemini-4-carbon",
    });
    expect(sameFamily.ok).toBe(false);
    if (!sameFamily.ok) expect(sameFamily.code).toBe("E_MODEL_POLICY");

    const crossOpus = validateBenchmarkJudgeConfig({
      subject: "google/gemini-4-neon",
      judge: "claude-opus-5-5",
    });
    expect(crossOpus.ok).toBe(true);
    const crossAstra63 = validateBenchmarkJudgeConfig({
      subject: "google/gemini-4-neon",
      judge: "gpt-6.3-astra",
    });
    expect(crossAstra63.ok).toBe(true);
    const crossAstraAlias = validateBenchmarkJudgeConfig({
      subject: "google/gemini-4-neon",
      judge: "astra",
    });
    expect(crossAstraAlias.ok).toBe(true);
    const sameOpenAiAstra = validateBenchmarkJudgeConfig({
      subject: "openai/gpt-6.2-sol",
      judge: "astra",
    });
    expect(sameOpenAiAstra.ok).toBe(false);
    const crossAstra = validateBenchmarkJudgeConfig({
      subject: "google/gemini-4-neon",
      judge: "gpt-6.2-astra",
    });
    expect(crossAstra.ok).toBe(true);

    expect(benchmarkModelFamily("google/gemini-4-neon")).toBe("google");
    expect(benchmarkModelFamily("openrouter/google/gemini-4-carbon")).toBe("google");
    expect(benchmarkModelFamily("claude-opus-5-5")).toBe("anthropic");
    expect(benchmarkModelFamily("astra")).toBe("openai");
    expect(benchmarkModelFamily("gpt-6.3-astra")).toBe("openai");
    expect(benchmarkModelFamily("openai/gpt-6.3-astra")).toBe("openai");
    expect(benchmarkModelFamily("gpt-6.2-astra")).toBe("openai");
  });

  test("runPreflightGate fails closed with E_PREFLIGHT_SELFTEST and makes 0 provider calls when Check A fails", async () => {
    let fetchCalls = 0;
    const gate = await runPreflightGate({
      providers: ["openrouter", "anthropic"],
      env: stubEnv(),
      selftest: async () => ({
        ok: false,
        code: "E_PREFLIGHT_SELFTEST",
        checks: [
          {
            id: "grader-mutation",
            ok: false,
            code: "E_PREFLIGHT_SELFTEST",
            controlPassed: true,
            mutationCaught: false,
            caughtCodes: [],
            detail: "planted digest tamper was not caught",
            durationMs: 1,
          },
        ],
        durationMs: 1,
      }),
      fetchImpl: async () => {
        fetchCalls += 1;
        return mockOkPreflightFetch("https://api.anthropic.com/v1/messages");
      },
    });
    expect(gate.ok).toBe(false);
    expect(gate.code).toBe("E_PREFLIGHT_SELFTEST");
    expect(gate.proof).toBeNull();
    expect(gate.providers).toBeNull();
    expect(fetchCalls).toBe(0);
  });
});

describe("Check B: 1-call live provider API key/quota preflight and fail-closed classifier", () => {
  test("buildProviderProbeRequest never puts keys in URLs, forbids redirects, and pins OpenRouter Neon to google-vertex without GEMINI_API_KEY", () => {
    const sentinel = ["probe", "secret", "value", "123456"].join("-");
    for (const provider of PREFLIGHT_PROVIDERS) {
      const req = buildProviderProbeRequest(provider, sentinel);
      expect(req.url).not.toContain(sentinel);
      expect(req.url).not.toContain("key=");
      expect(req.init.method).toBe("POST");
      expect(req.init.redirect).toBe("error");
    }

    const openrouter = buildProviderProbeRequest("openrouter", sentinel);
    expect(openrouter.model).toBe("google/gemini-4-neon");
    expect(openrouter.vertexPinned).toBe(true);
    const orBody = JSON.parse(String(openrouter.init.body));
    expect(orBody.provider.only).toEqual(["google-vertex"]);
    expect(orBody.provider.allow_fallbacks).toBe(false);
    expect(orBody.provider.data_collection).toBe("deny");
    expect(orBody.reasoning).toEqual({ effort: "low" });
    expect(orBody.max_tokens).toBe(128);
    expect(orBody.usage).toEqual({ include: true });

    // Explicit providerPin (e.g. weekly Neon google-vertex/global) + messages format hits /api/v1/messages with zdr: true
    const pinnedWeekly = buildProviderProbeRequest(
      "openrouter",
      sentinel,
      "google/gemini-4-neon-20261118",
      "google-vertex/global",
      { apiFormat: "messages" },
    );
    expect(pinnedWeekly.url).toBe("https://openrouter.ai/api/v1/messages");
    expect(pinnedWeekly.model).toBe("google/gemini-4-neon-20261118");
    expect(pinnedWeekly.vertexPinned).toBe(true);
    expect(pinnedWeekly.providerPin).toBe("google-vertex/global");
    const weeklyOrBody = JSON.parse(String(pinnedWeekly.init.body));
    expect(weeklyOrBody.provider.only).toEqual(["google-vertex/global"]);
    expect(weeklyOrBody.provider.allow_fallbacks).toBe(false);
    expect(weeklyOrBody.provider.data_collection).toBe("deny");
    expect(weeklyOrBody.provider.zdr).toBe(true);
    expect(weeklyOrBody.max_tokens).toBe(128);

    // Explicit non-vertex pin (e.g. Lane B deepseek) does NOT inherit unrelated inference-net fp8/max_price/data_collection constraints
    const lanebProxy = join(process.cwd(), "quick/laneb/config/proxy.json");
    const dsRoute = resolveModelRoute("deepseek-v4.1-flash-1017", { proxyConfigPath: lanebProxy });
    expect(dsRoute?.provider).toBe("openrouter");
    expect(dsRoute?.providerPin).toBe("deepseek");
    const dsReq = buildProviderProbeRequest("openrouter", sentinel, dsRoute!.probeModel, dsRoute!.providerPin, {
      apiFormat: dsRoute!.apiFormat,
      providerRouting: dsRoute!.providerRouting,
    });
    const dsBody = JSON.parse(String(dsReq.init.body));
    expect(dsBody.provider).toEqual({ only: ["deepseek"], allow_fallbacks: false });
    expect(dsBody.provider.quantizations).toBeUndefined();
    expect(dsBody.provider.max_price).toBeUndefined();
    expect(dsBody.provider.data_collection).toBeUndefined();

    const openai = buildProviderProbeRequest("openai", sentinel);
    expect(openai.model).toBe("gpt-6.3-astra");
    expect(openai.url).toBe("https://api.openai.com/v1/responses");
    const oaiBody = JSON.parse(String(openai.init.body));
    expect(oaiBody.reasoning).toEqual({ effort: "low" });
    expect(oaiBody.max_output_tokens).toBe(128);
    expect(oaiBody.store).toBe(false);

    const anthropic = buildProviderProbeRequest("anthropic", sentinel);
    expect(anthropic.model).toBe("claude-opus-5-5");
    expect(anthropic.url).toBe("https://api.anthropic.com/v1/messages");
    const antBody = JSON.parse(String(anthropic.init.body));
    expect(antBody.max_tokens).toBe(16);
  });

  test("resolveModelRoute / inferProviderForModel route proxy-mapped models accurately and fail closed on unknown models", () => {
    expect(inferProviderForModel("google/gemini-4-neon")).toBe("openrouter");
    expect(inferProviderForModel("google/gemini-4-neon-20261118", "claude")).toBe("openrouter");
    expect(inferProviderForModel("openrouter/google/gemini-4-carbon")).toBe("openrouter");
    expect(inferProviderForModel("particle-ai/particle-1")).toBe("openrouter");
    expect(inferProviderForModel("particle-1")).toBe("openrouter");
    expect(inferProviderForModel("claude-opus-5-5")).toBe("anthropic");
    expect(resolveModelRoute("astra")).toEqual({ provider: "openai", probeModel: "gpt-6.3-astra" });
    expect(resolveModelRoute("openai/gpt-6.3-astra")).toEqual({ provider: "openai", probeModel: "gpt-6.3-astra" });
    expect(resolveModelRoute("openai/gpt-6.2-astra")).toEqual({ provider: "openai", probeModel: "gpt-6.2-astra" });
    expect(inferProviderForModel("gpt-6.3-astra")).toBe("openai");
    expect(inferProviderForModel("gpt-6.2-astra")).toBe("openai");
    expect(inferProviderForModel("gpt-6.2-sol", "codex")).toBe("openai");
    expect(inferProviderForModel("unknown-custom-model-xyz")).toBeNull();
    expect(() => inferProvidersFromModels(["unknown-custom-model-xyz"])).toThrow(PreflightGateError);

    // Runner proxy config takes precedence for Lane B aliases (e.g. gpt-6.1-sol -> openrouter, particle-1 -> openrouter)
    const lanebProxy = join(process.cwd(), "quick/laneb/config/proxy.json");
    expect(resolveModelRoute("particle-1", { proxyConfigPath: lanebProxy })).toEqual({
      provider: "openrouter",
      probeModel: "particle-ai/particle-1",
      providerPin: "particle-ai",
      apiFormat: "messages",
      providerRouting: { only: ["particle-ai"], allow_fallbacks: false },
    });
    expect(resolveModelRoute("gpt-6.1-sol", { proxyConfigPath: lanebProxy })).toEqual({
      provider: "openrouter",
      probeModel: "openai/gpt-6.1-sol",
      providerPin: "openai",
      apiFormat: "messages",
      providerRouting: { only: ["openai"], allow_fallbacks: false },
    });
    const targets = resolvePreflightTargets(["particle-1", "gpt-6.1-sol"], { proxyConfigPath: lanebProxy });
    expect(targets.providers).toEqual(["openrouter"]);
    expect(targets.models.openrouter).toBe("particle-ai/particle-1");
    expect(targets.providerPins.openrouter).toBe("particle-ai");
    expect(targets.targets).toHaveLength(2);

    // Multi-model OpenRouter mix (Opus + Neon + particle-1) never mixes Neon's model with particle-1's pin
    const roster = resolvePreflightTargets(["claude-opus-5-5", "google/gemini-4-neon", "particle-1"]);
    expect(roster.providers).toEqual(["anthropic", "openrouter"]);
    expect(roster.models.openrouter).toBe("google/gemini-4-neon");
    expect(roster.providerPins.openrouter).toBeUndefined();
    expect(roster.targets).toEqual([
      { provider: "anthropic", model: "claude-opus-5-5" },
      { provider: "openrouter", model: "google/gemini-4-neon" },
      { provider: "openrouter", model: "particle-ai/particle-1", providerPin: "particle-ai" },
    ]);

    // codexVoice resolves actual cell voices via cellFor (Opus -> gpt-6.1-sol, Neon -> none)
    const opusVoice = resolvePreflightTargets(["claude-opus-5-5"], { codexVoice: true });
    expect(opusVoice.providers).toEqual(["anthropic", "openai"]);
    expect(opusVoice.models.openai).toBe("gpt-6.1-sol");
    const neonNoVoice = resolvePreflightTargets(["google/gemini-4-neon"], { codexVoice: true });
    expect(neonNoVoice.providers).toEqual(["openrouter"]);

    // Malformed proxyConfigPath fails closed with E_PREFLIGHT_GATE rather than falling back to heuristics
    const badProxyDir = tmp("bad-proxy-");
    const badProxyPath = join(badProxyDir, "proxy.json");
    writeFileSync(badProxyPath, "{not-json");
    expect(() => resolveModelRoute("gpt-6.1-sol", { proxyConfigPath: badProxyPath })).toThrow(PreflightGateError);

    expect(
      inferProvidersFromModels(["claude-opus-5-5", "google/gemini-4-neon", "gpt-6.3-astra", "particle-ai/particle-1"]),
    ).toEqual(["anthropic", "openrouter", "openai"]);
  });

  test("classifyProviderResponse fails closed on 401/402/403/429/5xx, non-2xx, and every empty HTTP 200 shape", () => {
    expect(classifyProviderResponse("openrouter", 401, '{"error":"bad key"}').kind).toBe("auth_rejected");
    expect(classifyProviderResponse("openrouter", 402, '{"error":"insufficient credits"}').kind).toBe("prepayment_depleted");
    expect(classifyProviderResponse("anthropic", 403, '{"error":"forbidden"}').kind).toBe("auth_rejected");
    expect(classifyProviderResponse("openai", 429, '{"error":"quota exhausted"}').kind).toBe("rate_limited");
    expect(classifyProviderResponse("openai", 500, "internal").kind).toBe("upstream_5xx");
    expect(classifyProviderResponse("openai", 503, "unavailable").kind).toBe("upstream_5xx");
    expect(classifyProviderResponse("openai", 400, '{"error":"bad request"}').kind).toBe("http_error");

    // Empty / malformed / error-in-200 / zero-token HTTP 200 envelopes across all 4 providers
    for (const provider of PREFLIGHT_PROVIDERS) {
      expect(classifyProviderResponse(provider, 200, "").kind).toBe("empty_200");
      expect(classifyProviderResponse(provider, 200, "{not-json").kind).toBe("empty_200");
      expect(classifyProviderResponse(provider, 200, JSON.stringify({ error: { message: "quota" } })).kind).toBe("empty_200");
    }

    // OpenRouter empty content (e.g. reasoning-only 200) and zero/missing usage
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "", reasoning: "thought" } }],
          usage: { prompt_tokens: 10, completion_tokens: 16, total_tokens: 26 },
        }),
      ).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
      ).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }),
      ).kind,
    ).toBe("empty_200");

    // Anthropic empty content / missing usage
    expect(
      classifyProviderResponse("anthropic", 200, JSON.stringify({ content: [], usage: { input_tokens: 5, output_tokens: 1 } })).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse("anthropic", 200, JSON.stringify({ content: [{ type: "text", text: "   " }], usage: { input_tokens: 5, output_tokens: 1 } })).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse("anthropic", 200, JSON.stringify({ content: [{ type: "text", text: "OK" }] })).kind,
    ).toBe("empty_200");

    // OpenAI empty output / failed status / missing usage
    expect(
      classifyProviderResponse("openai", 200, JSON.stringify({ status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } })).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse("openai", 200, JSON.stringify({ status: "failed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } })).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse("openai", 200, JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] })).kind,
    ).toBe("empty_200");

    // Gemini empty candidates / missing usageMetadata
    expect(
      classifyProviderResponse("gemini", 200, JSON.stringify({ candidates: [], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } })).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse("gemini", 200, JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] } }] })).kind,
    ).toBe("empty_200");

    // Explicit zero, negative, or inconsistent total_tokens / totalTokenCount fail closed (never silently fallback)
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 0 },
        }),
      ).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse(
        "openai",
        200,
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 2 },
        }),
      ).kind,
    ).toBe("empty_200");
    expect(
      classifyProviderResponse(
        "gemini",
        200,
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 0 },
        }),
      ).kind,
    ).toBe("empty_200");

    // OpenRouter Anthropic Messages adapter (/api/v1/messages) accepts redacted_thinking + text + usage, rejects thinking-only
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          id: "msg_or",
          type: "message",
          content: [{ type: "redacted_thinking", data: "abc" }, { type: "text", text: "OK." }],
          usage: { input_tokens: 38, output_tokens: 32 },
        }),
      ).ok,
    ).toBe(true);
    expect(
      classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          id: "msg_or_empty",
          type: "message",
          content: [{ type: "redacted_thinking", data: "abc" }],
          usage: { input_tokens: 38, output_tokens: 32 },
        }),
      ).kind,
    ).toBe("empty_200");

    // Clean 200 across all 4 providers
    expect(
      classifyProviderResponse("openrouter", 200, JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } })).ok,
    ).toBe(true);
    expect(
      classifyProviderResponse("anthropic", 200, JSON.stringify({ content: [{ type: "text", text: "OK" }], usage: { input_tokens: 8, output_tokens: 3 } })).ok,
    ).toBe(true);
    expect(
      classifyProviderResponse("openai", 200, JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } })).ok,
    ).toBe(true);
    expect(
      classifyProviderResponse("gemini", 200, JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 } })).ok,
    ).toBe(true);
  });

  test("runProviderPreflight fails closed on missing key (0 fetches), network error, and timeout", async () => {
    let called = 0;
    const missing = await runProviderPreflight({
      providers: ["openrouter"],
      env: { OPENROUTER_API_KEY: "   " },
      fetchImpl: async () => {
        called += 1;
        return Response.json({});
      },
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("E_PROVIDER_PREFLIGHT");
    expect(missing.results[0]!.kind).toBe("missing_key");
    expect(missing.results[0]!.envVar).toBe("OPENROUTER_API_KEY");
    expect(called).toBe(0);

    const netErr = await runProviderPreflight({
      providers: ["anthropic"],
      env: stubEnv(),
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED upstream");
      },
    });
    expect(netErr.ok).toBe(false);
    expect(netErr.results[0]!.kind).toBe("network_error");

    const timedOut = await runProviderPreflight({
      providers: ["openai"],
      env: stubEnv(),
      timeoutMs: 25,
      fetchImpl: async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.results[0]!.kind).toBe("timeout");
  });

  test("OpenRouter probe succeeds without GEMINI_API_KEY present in env", async () => {
    const envOnlyOr: Record<string, string | undefined> = { OPENROUTER_API_KEY: "stub-not-a-key" };
    const report = await runProviderPreflight({
      providers: ["openrouter"],
      env: envOnlyOr,
      fetchImpl: mockOkPreflightFetch,
    });
    expect(report.ok).toBe(true);
    expect(report.results[0]!.provider).toBe("openrouter");
    expect(report.results[0]!.model).toBe(DEFAULT_PROBE_MODELS.openrouter);
    expect(report.results[0]!.vertexPinned).toBe(true);
  });

  test("never leaks API keys, Authorization headers, or secret tokens in details, errors, or CLI output", async () => {
    const fakeOrKey = ["sk", "or", "v1", "testredactionvalue9876543210abcdef"].join("-");
    const fakeAntKey = ["sk", "ant", "api03", "testredactionvalue1122334455667788"].join("-");
    const env = { OPENROUTER_API_KEY: fakeOrKey, ANTHROPIC_API_KEY: fakeAntKey };

    const scrubbed = scrubProviderDetail(
      "auth failed for " + ["Bear", "er "].join("") + fakeOrKey + " and key " + fakeAntKey,
      [fakeOrKey, fakeAntKey],
    );
    expect(scrubbed).not.toContain(fakeOrKey);
    expect(scrubbed).not.toContain(fakeAntKey);
    expect(scrubbed).not.toContain("testredactionvalue");

    // Secret appearing across or beyond char 180 truncation boundary must still be fully redacted
    const longPrefix = "x".repeat(170) + " prefix ";
    const boundaryClass = classifyProviderResponse(
      "openrouter",
      401,
      longPrefix + fakeOrKey + " tail " + fakeAntKey,
      { secretValues: [fakeOrKey, fakeAntKey], env },
    );
    expect(boundaryClass.ok).toBe(false);
    expect(boundaryClass.detail).not.toContain(fakeOrKey);
    expect(boundaryClass.detail).not.toContain(fakeOrKey.slice(0, 12));
    expect(boundaryClass.detail).not.toContain("testredactionvalue");

    const echoFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "rejected " + ["Bear", "er "].join("") + fakeOrKey + " / " + fakeAntKey,
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );

    const cli = await captureCli(["--providers", "openrouter"], {
      env,
      fetchImpl: echoFetch,
      selftest: mockOkPreflightSelftest,
    });
    expect(cli.code).toBe(2);
    expect(cli.stderr).toContain("E_PROVIDER_PREFLIGHT");
    expect(cli.stdout + cli.stderr).not.toContain(fakeOrKey);
    expect(cli.stdout + cli.stderr).not.toContain(fakeAntKey);
    expect(cli.stdout + cli.stderr).not.toContain("testredactionvalue");

    await expect(
      assertPreflightGate({
        providers: ["openrouter"],
        env,
        fetchImpl: echoFetch,
        selftest: mockOkPreflightSelftest,
      }),
    ).rejects.toThrow(PreflightGateError);
  });
});

describe("Unforgeable PreflightGateProof, threshold policy, and CLI", () => {
  test("rejects forged plain objects and under-scoped proofs, accepts minted proof covering required providers", async () => {
    const forged: PreflightGateProof = {
      kind: "preflight-gate-proof",
      providers: ["anthropic", "openrouter"],
      models: {},
      providerPins: {},
      issuedAt: new Date().toISOString(),
    };
    expect(isValidPreflightGateProof(forged, ["anthropic"])).toBe(false);

    const passed = await runPreflightGate({
      providers: ["anthropic", "openrouter"],
      models: { anthropic: "claude-opus-5-5", openrouter: "google/gemini-4-neon-20261118" },
      providerPins: { openrouter: "google-vertex/global" },
      env: stubEnv(),
      fetchImpl: mockOkPreflightFetch,
      selftest: mockOkPreflightSelftest,
    });
    expect(passed.ok).toBe(true);
    expect(passed.proof).not.toBeNull();
    expect(
      isValidPreflightGateProof(passed.proof, ["anthropic"], { anthropic: "claude-opus-5-5" }),
    ).toBe(true);
    expect(
      isValidPreflightGateProof(
        passed.proof,
        ["anthropic", "openrouter"],
        { anthropic: "claude-opus-5-5", openrouter: "google/gemini-4-neon-20261118" },
        { openrouter: "google-vertex/global" },
      ),
    ).toBe(true);
    // Proof bound to one model/pin cannot authorize a different model or OpenRouter pin
    expect(
      isValidPreflightGateProof(passed.proof, ["anthropic"], { anthropic: "claude-fable-5-2" }),
    ).toBe(false);
    expect(
      isValidPreflightGateProof(
        passed.proof,
        ["openrouter"],
        { openrouter: "google/gemini-4-neon-20261118" },
        { openrouter: "particle-ai" },
      ),
    ).toBe(false);
    expect(isValidPreflightGateProof(passed.proof, ["anthropic", "openai"])).toBe(false);

    // Passing a valid proof avoids duplicate live probes for the same provider set
    let extraCalls = 0;
    const reused = await runPreflightGate({
      providers: ["anthropic"],
      env: stubEnv(),
      proof: passed.proof,
      selftest: async () => {
        extraCalls += 1;
        return mockOkPreflightSelftest();
      },
      fetchImpl: async () => {
        extraCalls += 1;
        return mockOkPreflightFetch("https://api.anthropic.com/v1/messages");
      },
    });
    expect(reused.ok).toBe(true);
    expect(extraCalls).toBe(0);

    // Forged proof is ignored and forces live gate execution (fails closed on 402)
    const forgedCheck = await runPreflightGate({
      providers: ["anthropic"],
      env: stubEnv(),
      proof: forged,
      selftest: mockOkPreflightSelftest,
      fetchImpl: async () => new Response("credits depleted", { status: 402 }),
    });
    expect(forgedCheck.ok).toBe(false);
    expect(forgedCheck.code).toBe("E_PROVIDER_PREFLIGHT");
  });

  test("shouldEnforcePreflightGate enforces on Ubicloud boot at any budget and on any wave >= $100", () => {
    expect(PREFLIGHT_GATE_BUDGET_THRESHOLD_USD).toBe(100);
    expect(PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS).toBe(100_000_000);
    expect(shouldEnforcePreflightGate({ execution: "ubicloud", budgetCapUsd: 0 })).toBe(true);
    expect(shouldEnforcePreflightGate({ execution: "ubicloud", budgetCapUsd: 5 })).toBe(true);
    expect(shouldEnforcePreflightGate({ execution: "docker", budgetCapUsd: 100 })).toBe(true);
    expect(shouldEnforcePreflightGate({ budgetCapMicros: 100_000_000 })).toBe(true);
    expect(shouldEnforcePreflightGate({ execution: "docker", budgetCapUsd: 99.99 })).toBe(false);
    expect(shouldEnforcePreflightGate({ alwaysLive: true, budgetCapUsd: 10 })).toBe(true);
  });

  test("CLI supports --selftest-only, --json, --providers, and rejects every bypass flag with E_USAGE", async () => {
    let fetchCalls = 0;
    const st = await captureCli(["--selftest-only", "--json"], {
      env: {},
      fetchImpl: async () => {
        fetchCalls += 1;
        return Response.json({});
      },
    });
    expect(st.code).toBe(0);
    expect(fetchCalls).toBe(0);
    const parsed = JSON.parse(st.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.code).toBeNull();
    expect(parsed.checks).toHaveLength(5);

    const live = await captureCli(["--providers", "openrouter,anthropic,openai"], {
      env: stubEnv(),
      fetchImpl: mockOkPreflightFetch,
      selftest: mockOkPreflightSelftest,
    });
    expect(live.code).toBe(0);
    expect(live.stdout).toContain("PREFLIGHT_GATE: PASS");
    expect(live.stdout).toContain("google-vertex");

    const depleted = await captureCli(["--providers", "openrouter"], {
      env: stubEnv(),
      fetchImpl: async () => new Response('{"error":"out of credits"}', { status: 402 }),
      selftest: mockOkPreflightSelftest,
    });
    expect(depleted.code).toBe(2);
    expect(depleted.stderr).toContain("E_PROVIDER_PREFLIGHT");
    expect(depleted.stderr).toContain("prepayment_depleted");

    // No bypass flags exist
    for (const flag of ["--skip-preflight", "--no-preflight", "--bypass-preflight", "--skip-selftest", "--force"]) {
      const res = await captureCli([flag]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("E_USAGE");
    }

    // No env var bypasses Check B
    const envBypassAttempt = await captureCli(["--providers", "openrouter"], {
      env: { GSTACK_SKIP_PREFLIGHT: "1", SKIP_PREFLIGHT_GATE: "true" },
      selftest: mockOkPreflightSelftest,
    });
    expect(envBypassAttempt.code).toBe(2);
    expect(envBypassAttempt.stderr).toContain("E_PROVIDER_PREFLIGHT");
  });
});

describe("Non-bypassable enforcement wiring across fleet and >=$100 entrypoints", () => {
  test("proxy-preflight failClosedClassifierPreflight passes all fail-closed checks", async () => {
    const report = await failClosedClassifierPreflight();
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(8);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  test("workbench runTry and runHillclimbTry refuse before reservation or runner execution on failed Check B", async () => {
    const root = tmp("preflight-wb-");
    const record = join(root, "record");
    const ledgerPath = join(root, "ledger.sqlite");

    const cfg = loopConfig({
      models: [{ id: "google/gemini-4-neon", host: "claude" }],
      per_try_cap_usd: 100,
    });
    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 500_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });
    const cfgPath = join(root, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const loopsRoot = join(root, "loops");
    const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);

    let runnerCalls = 0;
    const runner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (dir) => ({ kind: "l1-ledger", ledger: join(dir, "l1.jsonl") }),
      plan: (req) => [["fake-run", req.dir, ...req.arms.map((a) => a.role)]],
      async run(_req: ArmRequest) {
        runnerCalls += 1;
        throw new Error("runner must not be called when preflight fails");
      },
    };

    const errs: string[] = [];
    const baseDeps: LoopDeps = {
      root,
      record,
      ledger: ledgerPath,
      local: () => null,
      runner: () => runner,
      out: () => {},
      err: (s) => errs.push(s),
      env: stubEnv({ OPENROUTER_API_KEY: "" }),
      preflightSelftest: mockOkPreflightSelftest,
      preflightFetch: async () => new Response("credits depleted", { status: 402 }),
    };

    expect(openLoop(cfgPath, loopsRoot, baseDeps)).toBe(0);
    const rows = () => readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive);

    // Dry run stays keyless and does not invoke Check B
    const plan = "does the edit help|keep as best|keep if delta > noise";
    expect(await runTry(loopDir, { skill_sha: hex(1, 40), plan, dry_run: true }, baseDeps)).toBe(0);
    expect(runnerCalls).toBe(0);
    expect(rows()).toHaveLength(1);

    // Live >=$100 try fails closed with E_PROVIDER_PREFLIGHT before any plan row or runner call
    errs.length = 0;
    expect(await runTry(loopDir, { skill_sha: hex(1, 40), plan }, baseDeps)).toBe(2);
    expect(errs.join("")).toContain("E_PROVIDER_PREFLIGHT");
    expect(runnerCalls).toBe(0);
    expect(rows()).toHaveLength(1);

    // Even with OPENROUTER_API_KEY present, HTTP 402 blocks before runner execution
    errs.length = 0;
    const deps402: LoopDeps = { ...baseDeps, env: stubEnv() };
    expect(await runTry(loopDir, { skill_sha: hex(1, 40), plan }, deps402)).toBe(2);
    expect(errs.join("")).toContain("E_PROVIDER_PREFLIGHT");
    expect(runnerCalls).toBe(0);
    expect(rows()).toHaveLength(1);

    // runHillclimbTry fails closed before executing smoke/grid too
    const split = lockHoldoutSplit(cfg.dev_slice.tasks, { seed: "seed-preflight", holdoutFraction: 0.3 });
    const policy: HillclimbTemplatePolicy = {
      target: "review-false-blocker",
      overnight_cap_usd: 150,
      holdout_fraction: 0.3,
      split_seed: "seed-preflight",
      single_knob: { max_files: 1, max_changed_lines: 40, allowed_paths: ["review/SKILL.md"] },
      revert_policy: {
        primary_direction: "higher",
        min_primary_improvement: 0.01,
        max_recall_drop: 0,
        require_false_blocker_drop: true,
        min_false_blocker_drop: 0,
        max_cost_spike_ratio: 0.2,
        max_p95_latency_spike_ratio: 0.2,
      },
    };
    const hcCfg = loopConfig({
      loop_id: "hc-preflight",
      models: [{ id: "claude-opus-5-5", host: "claude" }],
      dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
      heldout_slice: { tasks: split.holdoutUnitIds.length, task_digests: split.lock.holdout_unit_digests },
      per_try_cap_usd: 100,
      ledger: { item: "loop-hc-preflight" },
    });
    (hcCfg as unknown as Record<string, unknown>).hillclimb = policy;
    const hcCfgPath = join(root, "hc-loop.json");
    writeFileSync(hcCfgPath, JSON.stringify(hcCfg, null, 2));
    recordApproval(record, {
      action: "init",
      item: hcCfg.ledger.item,
      cap_micros: 200_000_000,
      quotes: [hcCfg.approval],
      admission: "warn",
    });
    const hcLoopDir = join(loopsRoot, hcCfg.skill.name, hcCfg.loop_id);
    expect(openLoop(hcCfgPath, loopsRoot, deps402)).toBe(0);

    errs.length = 0;
    const hcRes = await runHillclimbTry(
      hcLoopDir,
      {
        tryArgs: { skill_sha: hex(1, 40), plan },
        holdoutLock: split,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 3, deleted: 1 }] },
        best: { primaryScore: 0.5, recall: 0.8, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 1, p95LatencyMs: 1000 },
        extractMetrics: () => ({ primaryScore: 0.6, recall: 0.8, falseBlockersPerPr: 0.2, meanCostPerPrUsd: 1, p95LatencyMs: 1000 }),
      },
      deps402,
    );
    expect(hcRes.exit).toBe(2);
    expect(errs.join("")).toContain("E_PROVIDER_PREFLIGHT");
    expect(runnerCalls).toBe(0);

    // Ubicloud execution (l1) enforces Check A + Check B even when per_try_cap_usd < $100
    const ubiCfg = loopConfig({
      loop_id: "ubi-under-100",
      models: [{ id: "claude-opus-5-5", host: "claude" }],
      runner: {
        kind: "l1",
        task_set: "dev-12",
        timeout_s: 1800,
        evals_sha: hex(2, 40),
        prepare_argv: ["bun", "prepare.ts"],
        table_config: "table.json",
        vm_usd_per_hour: 0.5,
        vm_reserve_hours: 0.5,
        arm_map: { candidate: "candidate", best: "stable", none: "none" },
      },
      exposure: { kind: "harness", min_rate: 0.5 },
      per_try_cap_usd: 50,
      session_allowance_usd: 1,
      smoke_session_usd: 0.5,
      try_hours: 2,
      ledger: { item: "loop-ubi-under-100" },
    });
    const ubiCfgPath = join(root, "ubi-loop.json");
    writeFileSync(ubiCfgPath, JSON.stringify(ubiCfg, null, 2));
    recordApproval(record, {
      action: "init",
      item: ubiCfg.ledger.item,
      cap_micros: 100_000_000,
      quotes: [ubiCfg.approval],
      admission: "warn",
    });
    const ubiLoopDir = join(loopsRoot, ubiCfg.skill.name, ubiCfg.loop_id);
    expect(openLoop(ubiCfgPath, loopsRoot, deps402)).toBe(0);
    errs.length = 0;
    expect(await runTry(ubiLoopDir, { skill_sha: hex(1, 40), plan }, deps402)).toBe(2);
    expect(errs.join("")).toContain("E_PROVIDER_PREFLIGHT");
    expect(runnerCalls).toBe(0);
  });

  test("runGuardedHillclimbStep refuses before persisting overnight budget reservation when preflight fails", async () => {
    const root = tmp("preflight-hc-step-");
    const budgetPath = join(root, "overnight-budget.json");
    const unitIds = Array.from({ length: 20 }, (_, i) => "u-" + i);
    const split = lockHoldoutSplit(unitIds, { seed: "hc-step-seed", holdoutFraction: 0.3 });
    const policy: HillclimbTemplatePolicy = {
      target: "review-false-blocker",
      overnight_cap_usd: 150,
      holdout_fraction: 0.3,
      split_seed: "hc-step-seed",
      single_knob: { max_files: 1, max_changed_lines: 40, allowed_paths: ["review/SKILL.md"] },
      revert_policy: {
        primary_direction: "higher",
        min_primary_improvement: 0.01,
        max_recall_drop: 0,
        require_false_blocker_drop: true,
        min_false_blocker_drop: 0,
        max_cost_spike_ratio: 0.2,
        max_p95_latency_spike_ratio: 0.2,
      },
    };
    const best: HillclimbMetrics = { primaryScore: 0.5, recall: 0.8, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 1, p95LatencyMs: 1000 };
    let executed = 0;

    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "step-1",
        stepBudget: { worstCaseUsd: 20, reserveUsd: 5 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }] },
        best,
        execution: "ubicloud",
        models: ["google/gemini-4-neon"],
        env: stubEnv(),
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => new Response("billing depleted", { status: 402 }),
        execute: async () => {
          executed += 1;
          return { candidate: best, actualUsd: 10 };
        },
      }),
    ).rejects.toThrow(/E_PROVIDER_PREFLIGHT/);

    expect(executed).toBe(0);
    expect(existsSync(budgetPath)).toBe(false);

    // Calling runGuardedHillclimbStep on an enforced path without models or providers fails closed (never guesses Anthropic)
    await expect(
      runGuardedHillclimbStep({
        budgetPath,
        stepId: "step-missing-models",
        stepBudget: { worstCaseUsd: 20, reserveUsd: 5 },
        templatePolicy: policy,
        usedUnitIds: split.devUnitIds,
        holdoutLock: split,
        diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }] },
        best,
        execution: "ubicloud",
        env: stubEnv(),
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: mockOkPreflightFetch,
        execute: async () => {
          executed += 1;
          return { candidate: best, actualUsd: 10 };
        },
      }),
    ).rejects.toThrow(/E_PREFLIGHT_GATE/);
    expect(executed).toBe(0);
  });

  test("weekly-stable maps wings cleanly (Neon -> openrouter, never gemini) and blocks VM boot commands before l1Main", async () => {
    expect(weeklyProvidersForModel("opus")).toEqual(["anthropic"]);
    expect(weeklyProvidersForModel("neon")).toEqual(["openrouter"]);
    expect(weeklyProvidersForModel("sol")).toEqual(["openai"]);

    // verifyWeeklyPreparePreflight runs Check A and fails closed when selftest fails
    await expect(
      verifyWeeklyPreparePreflight("neon", {
        selftest: async () => ({
          ok: false,
          code: "E_PREFLIGHT_SELFTEST",
          checks: [
            {
              id: "sandbox-containment-egress",
              ok: false,
              code: "E_PREFLIGHT_SELFTEST",
              controlPassed: true,
              mutationCaught: false,
              caughtCodes: [],
              detail: "planted leak missed",
              durationMs: 1,
            },
          ],
          durationMs: 1,
        }),
      }),
    ).rejects.toThrow(/E_PREFLIGHT_SELFTEST/);

    // weeklyPreflightSpec targets the exact wing model + OpenRouter provider pin
    const neonSpec = weeklyPreflightSpec("weekly-pilot-neon");
    expect(neonSpec.providers).toEqual(["openrouter"]);
    expect(neonSpec.models.openrouter).toBe("google/gemini-4-neon-20261118");
    expect(neonSpec.providerPins.openrouter).toBe("google-vertex/global");
    expect(weeklyPreflightSpec("weekly-pilot-sol").models.openai).toBe("gpt-6.2-sol");
    expect(weeklyPreflightSpec("weekly-pilot-opus").models.anthropic).toBe("claude-opus-5-5");

    // enforceWeeklyPreflightGate probes OpenRouter /api/v1/messages for Neon wing's exact pinned model + google-vertex/global ZDR without GEMINI_API_KEY
    const capturedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const neonGate = await enforceWeeklyPreflightGate("weekly-pilot-neon", {
      env: { OPENROUTER_API_KEY: "stub-not-a-key" },
      preflightSelftest: mockOkPreflightSelftest,
      preflightFetch: async (input, init) => {
        const url = String(input);
        capturedCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        if (url.endsWith("/api/v1/messages")) {
          return Response.json({
            id: "msg_neon",
            type: "message",
            content: [{ type: "redacted_thinking", data: "x" }, { type: "text", text: "OK." }],
            usage: { input_tokens: 30, output_tokens: 18 },
          });
        }
        return mockOkPreflightFetch(input, init);
      },
    });
    expect(neonGate.ok).toBe(true);
    expect(neonGate.providers!.providers).toEqual(["openrouter"]);
    expect(capturedCalls[0]?.url).toBe("https://openrouter.ai/api/v1/messages");
    expect(capturedCalls[0]?.body?.model).toBe("google/gemini-4-neon-20261118");
    expect((capturedCalls[0]?.body?.provider as Record<string, unknown>)?.only).toEqual(["google-vertex/global"]);
    expect((capturedCalls[0]?.body?.provider as Record<string, unknown>)?.zdr).toBe(true);

    // runWeeklyCli blocks host-up BEFORE calling l1Main when Check B fails
    const workDir = tmp("preflight-weekly-");
    writeFileSync(
      join(workDir, "plan.json"),
      JSON.stringify({
        item: "weekly-pilot-neon",
        parts: [{ name: "neon-pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }],
      }),
    );

    const origErr = console.error;
    {
      let l1Calls = 0;
      const capturedErr: string[] = [];
      console.error = (...args: unknown[]) => capturedErr.push(args.map(String).join(" "));
      let exit: number;
      try {
        exit = await runWeeklyCli(["host-up", workDir], {
          env: { OPENROUTER_API_KEY: "stub-not-a-key" },
          preflightSelftest: mockOkPreflightSelftest,
          preflightFetch: async () => new Response("payment required", { status: 402 }),
          l1: () => {
            l1Calls += 1;
          },
        });
      } finally {
        console.error = origErr;
      }
      expect(exit).toBe(2);
      expect(capturedErr.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
      expect(l1Calls).toBe(0);
    }

    // rerun prepares attempt-2 locally with 0 VMs and is NOT blocked by Check B
    let rerunL1Calls = 0;
    let rerunHadBeforeBoot = false;
    const rerunExit = await runWeeklyCli(["rerun", workDir, "--part", "neon-pilot"], {
      env: { OPENROUTER_API_KEY: "" },
      preflightSelftest: mockOkPreflightSelftest,
      preflightFetch: async () => new Response("payment required", { status: 402 }),
      l1: (_argv, profile) => {
        rerunL1Calls += 1;
        rerunHadBeforeBoot = typeof profile?.beforeBoot === "function";
      },
    });
    expect(rerunExit).toBe(0);
    expect(rerunL1Calls).toBe(1);
    expect(rerunHadBeforeBoot).toBe(false);

    // launch and relaunch let l1Main run salvage first, then enforce profile.beforeBoot before any part VM starts
    for (const cmd of ["launch", "relaunch"] as const) {
      let salvagedFirst = false;
      const capturedErr: string[] = [];
      console.error = (...args: unknown[]) => capturedErr.push(args.map(String).join(" "));
      let exit: number;
      try {
        const argv = [cmd, workDir, "--part", "neon-pilot"];
        exit = await runWeeklyCli(argv, {
          env: { OPENROUTER_API_KEY: "" },
          l1: (_argv, profile) => {
            salvagedFirst = true;
            expect(typeof profile?.beforeBoot).toBe("function");
            profile!.beforeBoot!(
              {
                item: "weekly-pilot-neon",
                run_id: "r1",
                cap_usd: 10,
                model: "google/gemini-4-neon-20261118",
                task_set: "swerebench-multilang",
                cells: "1",
                seed: 1,
                concurrent: 1,
                parts: [],
                inputs: {},
                git_head: "HEAD",
                host_ttl_hours: 1,
              },
              "launch",
            );
          },
        });
      } finally {
        console.error = origErr;
      }
      expect(salvagedFirst).toBe(true);
      expect(exit).toBe(2);
      expect(capturedErr.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    }

    // When preflight passes, host-up proceeds to l1Main
    let l1Passed = 0;
    const okExit = await runWeeklyCli(["host-up", workDir], {
      env: { OPENROUTER_API_KEY: "stub-not-a-key" },
      preflightSelftest: mockOkPreflightSelftest,
      preflightFetch: mockOkPreflightFetch,
      l1: () => {
        l1Passed += 1;
      },
    });
    expect(okExit).toBe(0);
    expect(l1Passed).toBe(1);
  });

  test("skill-eval runLivePreflightGate enforces Check A + Check B at >= $100 and on live preflight, preserving all compat exports", async () => {
    const taskDir = tmp("preflight-se-");
    const skillDir = join(taskDir, "skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "# skill\n");
    const contractPath = join(taskDir, "tasks.json");
    writeFileSync(
      contractPath,
      JSON.stringify([
        {
          id: "t1",
          prompt: "Reply with OK.",
          must: ["OK"],
        },
      ]),
    );
    const parsedFlags = parseFlags(
      [
        "--arms",
        "before=" + skillDir + ",after=" + skillDir + ",none",
        "--tasks",
        contractPath,
        "--host",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--spend-cap",
        "100",
        "--item",
        "preflight-gate-test",
        "--ledger",
        join(taskDir, "ledger.sqlite"),
        "--ledger-record",
        join(taskDir, "record"),
        "--out",
        join(taskDir, "out"),
      ],
      SKILL_EVAL_FLAGS,
    );
    expect(typeof parsedFlags).not.toBe("string");
    if (typeof parsedFlags === "string") return;
    const res = resolveCall(parsedFlags, stubEnv());
    expect("code" in res).toBe(false);
    if ("code" in res) return;

    const report = preflight(res, {
      env: stubEnv(),
      disk: [
        { what: "state", path: taskDir, free: 50e9, need: 10e9 },
        { what: "docker", path: taskDir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    expect(preflightProviders(res, report)).toEqual(["anthropic"]);

    const failed = await runLivePreflightGate(res, report, {
      env: stubEnv(),
      selftest: mockOkPreflightSelftest,
      fetchImpl: async () => new Response("quota depleted", { status: 402 }),
    });
    expect(failed?.ok).toBe(false);
    expect(report.stops.some((s) => s.code === "E_PROVIDER_PREFLIGHT")).toBe(true);

    // Passing case mints an unforgeable proof onto report.gateProof
    const report2 = preflight(res, {
      env: stubEnv(),
      disk: [
        { what: "state", path: taskDir, free: 50e9, need: 10e9 },
        { what: "docker", path: taskDir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    const passed = await runLivePreflightGate(res, report2, {
      env: stubEnv(),
      selftest: mockOkPreflightSelftest,
      fetchImpl: mockOkPreflightFetch,
    });
    expect(passed?.ok).toBe(true);
    expect(isValidPreflightGateProof(report2.gateProof, ["anthropic"])).toBe(true);

    // Direct runOnRealHost call refuses with E_LEDGER_MISSING (0 probes) without an approved ledger item, then enforces metered Check A + Check B before makeRig() is ever invoked
    recordApproval(join(taskDir, "record"), {
      action: "init",
      item: "preflight-gate-test",
      cap_micros: 200_000_000,
      quotes: [{ by: "test", source: "test", words: "approved for preflight gate test" }],
      admission: "warn",
    });
    const report3 = preflight(res, {
      env: stubEnv(),
      disk: [
        { what: "state", path: taskDir, free: 50e9, need: 10e9 },
        { what: "docker", path: taskDir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    let rigCalls = 0;
    const realHostErrs: string[] = [];
    const realHostExit = await skillEvalModule.runOnRealHost(
      res,
      report3,
      { out: () => {}, err: (s) => realHostErrs.push(s) },
      stubEnv(),
      false,
      (() => {
        rigCalls += 1;
        throw new Error("makeRig must not run when preflight gate fails");
      }) as unknown as Parameters<typeof skillEvalModule.runOnRealHost>[5],
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => new Response("billing exhausted", { status: 402 }),
      },
    );
    expect(realHostExit).toBe(2);
    expect(realHostErrs.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(rigCalls).toBe(0);

    // --resume runs crash recovery (settling crashed lease + dead proxy container) BEFORE Check B refuses on 402
    const resumeOutDir = join(taskDir, "resume-out");
    mkdirSync(resumeOutDir, { recursive: true });
    const resumeRecord = join(taskDir, "resume-record");
    const resumeLedgerPath = join(taskDir, "resume-ledger.sqlite");
    recordApproval(resumeRecord, {
      action: "init",
      item: "preflight-resume-test",
      cap_micros: 200_000_000,
      quotes: [{ by: "test", source: "test", words: "approved for resume recovery test" }],
      admission: "warn",
    });
    const resumeFlags = parseFlags(
      [
        "--arms",
        "before=" + skillDir + ",after=" + skillDir + ",none",
        "--tasks",
        contractPath,
        "--host",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--spend-cap",
        "100",
        "--item",
        "preflight-resume-test",
        "--ledger",
        resumeLedgerPath,
        "--ledger-record",
        resumeRecord,
        "--resume",
        resumeOutDir,
      ],
      SKILL_EVAL_FLAGS,
    );
    expect(typeof resumeFlags).not.toBe("string");
    if (typeof resumeFlags === "string") return;
    const resumeCall = resolveCall(resumeFlags, stubEnv());
    expect("code" in resumeCall).toBe(false);
    if ("code" in resumeCall) return;
    const localLedger = openLocalLedger(resumeCall.ledger);
    const crashedLease = openLease(resumeRecord, localLedger, {
      item: "preflight-resume-test",
      run_id: "run-crash-1",
      amount_micros: 10_000_000,
    });
    localLedger.close();
    const journalPath = join(resumeOutDir, "proxy.journal.jsonl");
    writeFileSync(journalPath, "");
    writeFileSync(
      join(resumeOutDir, "run.json"),
      JSON.stringify({
        schema: 1,
        run_id: "run-crash-1",
        verdict_id: "verdict-crash-1",
        item: "preflight-resume-test",
        committed_before: 0,
        recovery: {
          lease_id: crashedLease.lease_id,
          journal: journalPath,
          proxy_container: "dead-proxy-container",
        },
        ended: null,
      }),
    );
    const resumeReport = preflight(resumeCall, {
      env: stubEnv(),
      disk: [
        { what: "state", path: taskDir, free: 50e9, need: 10e9 },
        { what: "docker", path: taskDir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    const resumeOut: string[] = [];
    const resumeErrs: string[] = [];
    const resumeExit = await skillEvalModule.runOnRealHost(
      resumeCall,
      resumeReport,
      { out: (s) => resumeOut.push(s), err: (s) => resumeErrs.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "true" },
      true,
      (() => {
        rigCalls += 1;
        throw new Error("makeRig must not run when Check B fails after recovery");
      }) as unknown as Parameters<typeof skillEvalModule.runOnRealHost>[5],
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => new Response("billing exhausted", { status: 402 }),
      },
    );
    expect(resumeExit).toBe(2);
    expect(resumeErrs.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(rigCalls).toBe(0);
    // Crash recovery settled the open lease, atomically persisted run.json, AND emitted structured error.json in --json mode
    const recoveredRun = JSON.parse(await Bun.file(join(resumeOutDir, "run.json")).text());
    expect(recoveredRun.ended).not.toBeNull();
    expect(recoveredRun.recovery).toBeNull();
    const itemAfterRecovery = readItem(resumeRecord, "preflight-resume-test");
    expect(itemAfterRecovery.leases.every((l) => l.close !== null)).toBe(true);
    expect(existsSync(join(resumeOutDir, "error.json"))).toBe(true);
    const resumeErrRec = JSON.parse(await Bun.file(join(resumeOutDir, "error.json")).text());
    expect(resumeErrRec.code).toBe("E_PROVIDER_PREFLIGHT");

    // skill-eval preflight: under $100 stays strictly $0 (Check A only, 0 live fetches)
    let under100Fetches = 0;
    const under100Out: string[] = [];
    const under100Err: string[] = [];
    const under100Exit = await skillEvalModule.skillEvalCommand(
      [
        "--arms",
        "before=" + skillDir + ",after=" + skillDir + ",none",
        "--tasks",
        contractPath,
        "--host",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--spend-cap",
        "25",
        "--item",
        "preflight-resume-test",
        "--ledger",
        resumeLedgerPath,
        "--ledger-record",
        resumeRecord,
        "--out",
        join(taskDir, "out-under-100"),
      ],
      { out: (s) => under100Out.push(s), err: (s) => under100Err.push(s) },
      stubEnv(),
      "preflight",
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input, init) => {
          under100Fetches += 1;
          return mockOkPreflightFetch(input, init);
        },
      },
    );
    expect(under100Fetches).toBe(0);
    if (under100Exit === 0) {
      expect(under100Out.join("\n")).toContain("nothing was spent");
    }

    // Exact export + arity compatibility check for external runner consumers
    expect(typeof preflightModule.preflight).toBe("function");
    expect(preflightModule.preflight.length).toBe(2);
    expect(typeof preflightModule.diskReadings).toBe("function");
    expect(preflightModule.diskReadings.length).toBe(1);
    expect(typeof preflightModule.lockSteps).toBe("function");
    expect(preflightModule.lockSteps.length).toBe(2);
    expect(typeof preflightModule.main).toBe("function");
    expect(preflightModule.main.length).toBe(1);
    expect(preflightModule.PROVIDER_KEYS).toEqual({
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
    });

    expect(typeof skillEvalModule.skillEvalCommand).toBe("function");
    expect(skillEvalModule.skillEvalCommand.length).toBe(1);
    expect(typeof skillEvalModule.runOnRealHost).toBe("function");
    expect(skillEvalModule.runOnRealHost.length).toBe(5);
    expect(typeof skillEvalModule.version).toBe("function");
    expect(typeof skillEvalModule.isFakeHost).toBe("function");
    expect(typeof skillEvalModule.errorContext).toBe("function");
    expect(typeof skillEvalModule.main).toBe("function");

    expect(typeof proxyPreflightModule.voiceWebSearchPreflight).toBe("function");
    expect(typeof proxyPreflightModule.carbonRoutePreflight).toBe("function");
    expect(typeof proxyPreflightModule.failClosedClassifierPreflight).toBe("function");
    expect(typeof proxyPreflightModule.classifyProviderResponse).toBe("function");
    expect(typeof proxyPreflightModule.recordedVoiceRequest).toBe("function");
    expect(typeof proxyPreflightModule.plantTools).toBe("function");
    expect(typeof proxyPreflightModule.carbonJudgeRequest).toBe("function");
    expect(PROVIDER_KEY_ENV.openrouter).toBe("OPENROUTER_API_KEY");
  });

  test("direct review-units CLI enforces Check A + Check B at >= $100 before image pin or unit builds", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".preflight-ru-"));
    dirs.push(dir);
    const ruRecord = join(tmp("preflight-ru-rec-"), "record");
    const ruQuote = { words: "Approve keyless review-units test", by: "test", source: "tests/rig/preflight-gate.test.ts" };
    for (const itemName of ["ru-preflight-item", "ru-preflight-stack", "ru-preflight-or"]) {
      recordApproval(ruRecord, { action: "init", item: itemName, cap_micros: 150_000_000, quotes: [ruQuote], admission: "warn" });
    }
    const outDir = join(dir, "out-ru");
    const probedUrls: string[] = [];
    const ruErr: string[] = [];
    const code = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        ruRecord,
        "--item",
        "ru-preflight-item",
        "--spend-cap",
        "100",
        "--out",
        outDir,
      ],
      { out: () => {}, err: (s) => ruErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input) => {
          probedUrls.push(String(input));
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(code).toBe(2);
    expect(ruErr.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    // Bare --arms none runs no Codex voice, so it probes Anthropic only (not OpenAI)
    expect(probedUrls.some((u) => u.includes("anthropic.com"))).toBe(true);
    expect(probedUrls.some((u) => u.includes("openai.com"))).toBe(false);
    expect(existsSync(outDir)).toBe(false);

    // Stack arm without --no-voice probes both the subject model and its cell voice (OpenAI)
    const stackUrls: string[] = [];
    const stackErr: string[] = [];
    const stackCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--arms",
        "gstack=garrytan/gstack@0000000000000000000000000000000000000000",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        ruRecord,
        "--item",
        "ru-preflight-stack",
        "--spend-cap",
        "100",
        "--out",
        outDir,
      ],
      { out: () => {}, err: (s) => stackErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input) => {
          stackUrls.push(String(input));
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(stackCode).toBe(2);
    expect(stackErr.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(stackUrls.some((u) => u.includes("anthropic.com"))).toBe(true);
    expect(stackUrls.some((u) => u.includes("openai.com"))).toBe(true);

    // Claude-hosted OpenRouter subject with --arm-models probes /api/v1/messages for the active model only
    const orUrls: string[] = [];
    const orCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "gstack=garrytan/gstack@0000000000000000000000000000000000000000",
        "--models",
        "claude-opus-5-5",
        "--models",
        "google/gemini-4-neon",
        "--arm-models",
        "gstack=google/gemini-4-neon",
        "--no-voice",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        ruRecord,
        "--item",
        "ru-preflight-or",
        "--spend-cap",
        "100",
        "--out",
        outDir,
      ],
      { out: () => {}, err: () => {} },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input) => {
          orUrls.push(String(input));
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(orCode).toBe(2);
    expect(orUrls).toEqual(["https://openrouter.ai/api/v1/messages"]);
  });

  test("l1.ts hostUp enforces Profile.beforeBoot strictly before writing host/pointer or reserving host hours", () => {
    const dir = tmp("preflight-l1-order-");
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    const item = "pilot-opus";
    const capUsd = L1_PROFILE.items[item]!.capUsd;
    const ledgerPath = join(dir, item + ".jsonl");
    const ledger = new L1Ledger(ledgerPath, item);
    ledger.approve(capUsd, { quotes: ["test approval"] });
    writeFileSync(
      join(work, "plan.json"),
      JSON.stringify({
        item,
        run_id: "run-l1-order",
        cap_usd: capUsd,
        model: "claude-opus-5-5",
        task_set: "tb2-split",
        cells: "cells",
        seed: 1,
        concurrent: 1,
        parts: [],
        inputs: {},
        git_head: "HEAD",
        host_ttl_hours: 1,
      }),
    );
    const fakeRunner = join(dir, "ubi-fake.sh");
    writeFileSync(fakeRunner, "#!/bin/sh\necho SHOULD_NOT_BOOT >&2\nexit 99\n");
    const runnerSha = l1Sha256(Bun.file(fakeRunner).name ? require("node:fs").readFileSync(fakeRunner) : "");

    const prevEnv: Record<string, string | undefined> = {};
    const setEnv = (k: string, v: string | undefined) => {
      prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    setEnv("LEDGER", ledgerPath);
    setEnv("UBICLOUD_API_KEY", "test-not-a-key");
    setEnv("ANTHROPIC_API_KEY", "test-not-a-key");
    const recoveryDir = join(dir, "recovery");
    mkdirSync(recoveryDir, { recursive: true });
    setEnv("UBI_RUNNER", fakeRunner);
    setEnv("UBI_RUNNER_SHA256", runnerSha);
    setEnv("UBI_OWNER", "test-l1-order");
    setEnv("UBI_RECOVERY_DIR", recoveryDir);
    setEnv("UBI_RECOVERY_KEY", undefined);

    let beforeBootCalls = 0;
    let capturedExit: number | null = null;
    const origExit = process.exit;
    const origErr = console.error;
    const errLines: string[] = [];
    process.exit = ((code?: number) => {
      capturedExit = code ?? 0;
      throw new Error("PROCESS_EXIT:" + String(code ?? 0));
    }) as typeof process.exit;
    console.error = (...args: unknown[]) => errLines.push(args.map(String).join(" "));
    try {
      expect(() =>
        l1Main(["host-up", work], {
          ...L1_PROFILE,
          beforeBoot: (_plan, op) => {
            beforeBootCalls += 1;
            expect(op).toBe("host-up");
            throw new Error("E_PROVIDER_PREFLIGHT blocked before host reserve");
          },
        }),
      ).toThrow(/PROCESS_EXIT:2|E_PROVIDER_PREFLIGHT/);
    } finally {
      process.exit = origExit;
      console.error = origErr;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(beforeBootCalls).toBe(1);
    expect(capturedExit === null || capturedExit === 2).toBe(true);
    expect(errLines.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(existsSync(join(work, "host/pointer"))).toBe(false);
    expect(existsSync(join(work, "host"))).toBe(false);
    // Ledger holds only the initial approval row; zero host reserve was written
    const ledgerRows = require("node:fs").readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(ledgerRows).toHaveLength(1);
  });

  test("classifyProviderResponse enforces strict OpenRouter apiFormat schema and rejects mismatched envelopes", () => {
    const chatBody = JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    const msgBody = JSON.stringify({ content: [{ type: "text", text: "OK" }], usage: { input_tokens: 4, output_tokens: 2 } });

    expect(classifyProviderResponse("openrouter", 200, msgBody, { apiFormat: "messages" }).ok).toBe(true);
    expect(classifyProviderResponse("openrouter", 200, chatBody, { apiFormat: "chat" }).ok).toBe(true);

    const wrongForMessages = classifyProviderResponse("openrouter", 200, chatBody, { apiFormat: "messages" });
    expect(wrongForMessages.ok).toBe(false);
    expect(wrongForMessages.kind).toBe("empty_200");

    const wrongForChat = classifyProviderResponse("openrouter", 200, msgBody, { apiFormat: "chat" });
    expect(wrongForChat.ok).toBe(false);
    expect(wrongForChat.kind).toBe("empty_200");
  });

  test("resolvePreflightTargets routes Claude OpenRouter subjects to /api/v1/messages, Codex subjects/voices to /api/v1/responses, and OpenRouter judges to chat", () => {
    const res = resolvePreflightTargets([{ id: "google/gemini-4-neon", host: "claude" }], {
      codexVoice: true,
      voiceModels: ["openrouter:deepseek/deepseek-v4.1-flash-1017"],
      judgeModel: "openrouter:google/gemini-4-carbon",
    });
    const neonTarget = res.targets.find((t) => t.provider === "openrouter" && t.model === "google/gemini-4-neon");
    const voiceTarget = res.targets.find((t) => t.provider === "openrouter" && t.model === "deepseek/deepseek-v4.1-flash-1017");
    const judgeTarget = res.targets.find((t) => t.provider === "openrouter" && t.model === "google/gemini-4-carbon");
    expect(neonTarget?.apiFormat).toBe("messages");
    expect(voiceTarget?.apiFormat).toBe("responses");
    expect(judgeTarget?.apiFormat).toBeUndefined();

    // Same model as Claude subject and Codex voice produces two distinct targets (/messages + /responses)
    const dual = resolvePreflightTargets([{ id: "google/gemini-4-neon", host: "claude" }], {
      voiceModels: ["google/gemini-4-neon"],
    });
    expect(dual.targets.filter((t) => t.provider === "openrouter" && t.model === "google/gemini-4-neon").map((t) => t.apiFormat).sort()).toEqual([
      "messages",
      "responses",
    ]);

    // Codex-hosted OpenRouter subject routes directly to /api/v1/responses
    const codexSubj = resolvePreflightTargets(["particle-ai/particle-1", "google/gemini-4-neon"], { host: "codex" });
    expect(codexSubj.targets.every((t) => t.provider === "openrouter" && t.apiFormat === "responses")).toBe(true);
  });

  test("preflight-gate CLI validates --api-format and forwards messages format on openrouter", async () => {
    const bad = await captureCli(["--providers", "openrouter", "--api-format", "openrouter=invalid"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("E_USAGE");

    const seenUrls: string[] = [];
    const ok = await captureCli(
      ["--providers", "openrouter", "--model", "openrouter=google/gemini-4-neon", "--api-format", "openrouter=messages", "--json"],
      {
        selftest: mockOkPreflightSelftest,
        fetchImpl: async (input) => {
          seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          return new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }], usage: { input_tokens: 4, output_tokens: 2 } }), { status: 200 });
        },
      },
    );
    expect(ok.code).toBe(0);
    expect(seenUrls).toEqual(["https://openrouter.ai/api/v1/messages"]);
  });

  test("runGuardedHillclimbStep lets explicit probeModels and providerPins override inferred targets", async () => {
    const dir = tmp("gse-hc-override-");
    const budgetPath = join(dir, "budget.json");
    const split = lockHoldoutSplit(["u1", "u2", "u3", "u4"], { holdoutFraction: 0.25, seed: "hc-ov-seed" });
    const policy: HillclimbTemplatePolicy = {
      target: "review-false-blocker",
      overnight_cap_usd: 150,
      holdout_fraction: 0.25,
      split_seed: "hc-ov-seed",
      single_knob: { max_files: 1, max_changed_lines: 40, allowed_paths: ["review/SKILL.md"] },
      revert_policy: {
        primary_direction: "higher",
        min_primary_improvement: 0.01,
        max_recall_drop: 0,
        require_false_blocker_drop: true,
        min_false_blocker_drop: 0,
        max_cost_spike_ratio: 0.2,
        max_p95_latency_spike_ratio: 0.2,
      },
    };
    const best: HillclimbMetrics = { primaryScore: 0.5, recall: 0.8, falseBlockersPerPr: 0.4, meanCostPerPrUsd: 1, p95LatencyMs: 1000 };
    const seenBodies: Array<Record<string, unknown>> = [];

    const out = await runGuardedHillclimbStep({
      budgetPath,
      stepId: "step-override",
      stepBudget: { worstCaseUsd: 20, reserveUsd: 5 },
      templatePolicy: policy,
      usedUnitIds: split.devUnitIds,
      holdoutLock: split,
      diffSummary: { files: [{ path: "review/SKILL.md", added: 2, deleted: 1 }] },
      best,
      execution: "ubicloud",
      models: ["google/gemini-4-neon"],
      probeModels: { openrouter: "particle-ai/particle-1" },
      providerPins: { openrouter: "particle-ai" },
      env: stubEnv(),
      preflightSelftest: mockOkPreflightSelftest,
      preflightFetch: async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }), { status: 200 });
      },
      execute: async () => ({ candidate: best, actualUsd: 5 }),
    });
    expect(out.preflightGate?.ok).toBe(true);
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0]?.model).toBe("particle-ai/particle-1");
    expect((seenBodies[0]?.provider as { only?: string[] } | undefined)?.only).toEqual(["particle-ai"]);
  });

  test("OpenRouter /api/v1/responses probe request builder, proxy config routing, and response classifier (both directions)", async () => {
    const p1Req = buildProviderProbeRequest("openrouter", "sk-or-secret-responses", "particle-ai/particle-1", undefined, {
      apiFormat: "responses",
    });
    expect(p1Req.url).toBe("https://openrouter.ai/api/v1/responses");
    expect(p1Req.apiFormat).toBe("responses");
    expect(p1Req.init.redirect).toBe("error");
    const p1Body = JSON.parse(String(p1Req.init.body)) as Record<string, unknown>;
    expect(p1Body.model).toBe("particle-ai/particle-1");
    expect(p1Body.max_output_tokens).toBe(128);
    expect(p1Body.store).toBe(false);
    expect(p1Body.reasoning).toBeUndefined();
    expect(p1Body.input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }]);
    expect(p1Body.provider).toBeTruthy();

    const neonReq = buildProviderProbeRequest("openrouter", "sk-or-secret-responses", "google/gemini-4-neon", undefined, {
      apiFormat: "responses",
    });
    expect(neonReq.url).toBe("https://openrouter.ai/api/v1/responses");
    expect(neonReq.vertexPinned).toBe(true);
    const neonBody = JSON.parse(String(neonReq.init.body)) as Record<string, unknown>;
    expect(neonBody.reasoning).toEqual({ effort: "low" });

    // Proxy config declaring api: "responses" selects responses format; default proxy config keeps messages
    const dir = tmp("preflight-or-resp-proxy-");
    const respProxyPath = join(dir, "proxy-responses.json");
    writeFileSync(
      respProxyPath,
      JSON.stringify({
        routes: { openrouter: { api: "responses", key_env: "OPENROUTER_API_KEY" } },
        models: {
          "particle-1": {
            route: "openrouter",
            upstream_model: "particle-ai/particle-1",
            body_overrides: { provider: { only: ["particle-ai"], allow_fallbacks: false } },
          },
        },
      }),
    );
    const resolvedProxy = resolveModelRoute("particle-1", { proxyConfigPath: respProxyPath });
    expect(resolvedProxy?.provider).toBe("openrouter");
    expect(resolvedProxy?.probeModel).toBe("particle-ai/particle-1");
    expect(resolvedProxy?.apiFormat).toBe("responses");
    expect(resolvedProxy?.providerPin).toBe("particle-ai");

    // Classifier positive direction: clean 200 output array (without and with total_tokens) and output_text
    const cleanOutput = JSON.stringify({
      id: "resp_1",
      status: "completed",
      output: [{ type: "message", status: "completed", content: [{ type: "output_text", text: "OK" }] }],
      usage: { input_tokens: 12, output_tokens: 4 },
    });
    const okOut = classifyProviderResponse("openrouter", 200, cleanOutput, { apiFormat: "responses" });
    expect(okOut.ok).toBe(true);
    expect(okOut.outputTokens).toBe(4);
    expect(okOut.totalTokens).toBe(16);

    const cleanOutputText = JSON.stringify({
      id: "resp_2",
      status: "completed",
      output_text: "OK",
      usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
    });
    expect(classifyProviderResponse("openrouter", 200, cleanOutputText, { apiFormat: "responses" }).ok).toBe(true);

    // Classifier negative directions: distinct status classes 401/403, 402, 429, 404, 5xx
    expect(classifyProviderResponse("openrouter", 401, '{"error":{"message":"invalid key"}}', { apiFormat: "responses" }).kind).toBe("auth_rejected");
    expect(classifyProviderResponse("openrouter", 403, '{"error":{"message":"forbidden"}}', { apiFormat: "responses" }).kind).toBe("auth_rejected");
    expect(classifyProviderResponse("openrouter", 402, '{"error":{"message":"insufficient credits"}}', { apiFormat: "responses" }).kind).toBe("prepayment_depleted");
    expect(classifyProviderResponse("openrouter", 429, '{"error":{"message":"rate limit"}}', { apiFormat: "responses" }).kind).toBe("rate_limited");
    const notFound = classifyProviderResponse("openrouter", 404, '{"error":{"message":"No endpoints found for model sk-or-secret-responses"}}', {
      apiFormat: "responses",
      secretValues: ["sk-or-secret-responses"],
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.kind).toBe("not_found");
    expect(notFound.detail).toContain("HTTP 404 unsupported endpoint or model");
    expect(notFound.detail).not.toContain("sk-or-secret-responses");
    expect(classifyProviderResponse("openrouter", 500, '{"error":{"message":"boom"}}', { apiFormat: "responses" }).kind).toBe("upstream_5xx");
    expect(classifyProviderResponse("openrouter", 503, "service unavailable", { apiFormat: "responses" }).kind).toBe("upstream_5xx");

    // Classifier negative directions: HTTP 200 failed/incomplete/in_progress/queued/empty/mismatched-format envelopes
    for (const badStatus of ["failed", "cancelled", "incomplete", "in_progress", "queued"] as const) {
      const r = classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({ status: badStatus, output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 4, output_tokens: 2 } }),
        { apiFormat: "responses" },
      );
      expect(r.ok).toBe(false);
      expect(r.kind).toBe("empty_200");
      expect(r.detail).toContain("status=" + badStatus);
    }
    for (const badItemStatus of ["failed", "incomplete", "in_progress"] as const) {
      const itemError = classifyProviderResponse(
        "openrouter",
        200,
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", status: badItemStatus, content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
        { apiFormat: "responses" },
      );
      expect(itemError.ok).toBe(false);
      expect(itemError.kind).toBe("empty_200");
      expect(itemError.detail).toContain("status=" + badItemStatus);
    }

    const reasoningOnly = classifyProviderResponse(
      "openrouter",
      200,
      JSON.stringify({ status: "completed", output: [{ type: "reasoning", summary: [] }], usage: { input_tokens: 4, output_tokens: 2 } }),
      { apiFormat: "responses" },
    );
    expect(reasoningOnly.ok).toBe(false);
    expect(reasoningOnly.kind).toBe("empty_200");

    // Strict schema mismatch: chat body rejected when responses expected, and responses body rejected when chat/messages expected
    const chatBody = JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
    expect(classifyProviderResponse("openrouter", 200, chatBody, { apiFormat: "responses" }).ok).toBe(false);
    expect(classifyProviderResponse("openrouter", 200, cleanOutput, { apiFormat: "chat" }).ok).toBe(false);
    expect(classifyProviderResponse("openrouter", 200, cleanOutput, { apiFormat: "messages" }).ok).toBe(false);

    // Proof scoping: a chat proof cannot satisfy a responses target; a responses proof satisfies it
    const chatGate = await runPreflightGate({
      providers: ["openrouter"],
      targets: [{ provider: "openrouter", model: "particle-ai/particle-1", apiFormat: "chat" }],
      env: stubEnv(),
      selftest: mockOkPreflightSelftest,
      fetchImpl: async () => new Response(chatBody, { status: 200 }),
    });
    expect(chatGate.ok).toBe(true);
    expect(
      isValidPreflightGateProof(
        chatGate.proof,
        ["openrouter"],
        undefined,
        undefined,
        [{ provider: "openrouter", model: "particle-ai/particle-1", apiFormat: "responses" }],
      ),
    ).toBe(false);

    const respGate = await runPreflightGate({
      providers: ["openrouter"],
      targets: [{ provider: "openrouter", model: "particle-ai/particle-1", apiFormat: "responses" }],
      env: stubEnv(),
      selftest: mockOkPreflightSelftest,
      fetchImpl: async (input) => {
        expect(String(input)).toBe("https://openrouter.ai/api/v1/responses");
        return new Response(cleanOutput, { status: 200 });
      },
    });
    expect(respGate.ok).toBe(true);
    expect(
      isValidPreflightGateProof(
        respGate.proof,
        ["openrouter"],
        undefined,
        undefined,
        [{ provider: "openrouter", model: "particle-ai/particle-1", apiFormat: "responses" }],
      ),
    ).toBe(true);

    // CLI --api-format openrouter=responses end-to-end
    const cliUrls: string[] = [];
    const cliOk = await captureCli(
      ["--providers", "openrouter", "--model", "openrouter=particle-ai/particle-1", "--api-format", "openrouter=responses", "--json"],
      {
        selftest: mockOkPreflightSelftest,
        fetchImpl: async (input) => {
          cliUrls.push(String(input));
          return new Response(cleanOutput, { status: 200 });
        },
      },
    );
    expect(cliOk.code).toBe(0);
    expect(cliUrls).toEqual(["https://openrouter.ai/api/v1/responses"]);

    // review-units --host codex on OpenRouter subject and --host claude with OpenRouter --arm-voice both probe /api/v1/responses
    const codexArmsFile = join(dir, "codex-arms.json");
    writeFileSync(
      codexArmsFile,
      JSON.stringify({
        schema_version: 1,
        bin: null,
        arms: {
          none: {
            effort: "low",
            hook_trust: false,
            settings: {},
            gstack_config: {},
            switches: [],
            install: null,
            told_prefix: null,
          },
        },
      }),
    );
    const ruDir = mkdtempSync(join(process.cwd(), ".preflight-ru-codex-"));
    dirs.push(ruDir);
    const ruCodexRec = join(dir, "ru-codex-record");
    const ruCodexQuote = { words: "Approve codex responses probe test", by: "test", source: "tests/rig/preflight-gate.test.ts" };
    recordApproval(ruCodexRec, { action: "init", item: "ru-codex-or", cap_micros: 150_000_000, quotes: [ruCodexQuote], admission: "warn" });
    recordApproval(ruCodexRec, { action: "init", item: "ru-or-voice", cap_micros: 150_000_000, quotes: [ruCodexQuote], admission: "warn" });
    const outDir = join(ruDir, "out-ru-codex");
    const codexUrls: string[] = [];
    const codexCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--host",
        "codex",
        "--codex-arms",
        codexArmsFile,
        "--arms",
        "none",
        "--models",
        "google/gemini-4-neon",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        ruCodexRec,
        "--item",
        "ru-codex-or",
        "--spend-cap",
        "100",
        "--out",
        outDir,
      ],
      { out: () => {}, err: () => {} },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input) => {
          codexUrls.push(String(input));
          return new Response('{"error":{"message":"not supported"}}', { status: 404 });
        },
      },
    );
    expect(codexCode).toBe(2);
    expect(codexUrls).toEqual(["https://openrouter.ai/api/v1/responses"]);

    const voiceUrls: string[] = [];
    const voiceCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--host",
        "claude",
        "--arms",
        "gstack=garrytan/gstack@0000000000000000000000000000000000000000",
        "--models",
        "claude-opus-5-5",
        "--arm-voice",
        "gstack=google/gemini-4-neon",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        ruCodexRec,
        "--item",
        "ru-or-voice",
        "--spend-cap",
        "100",
        "--out",
        join(ruDir, "out-ru-voice"),
      ],
      { out: () => {}, err: () => {} },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: "/nonexistent-docker-must-not-run" },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async (input) => {
          voiceUrls.push(String(input));
          return new Response("quota exceeded", { status: 429 });
        },
      },
    );
    expect(voiceCode).toBe(2);
    expect(voiceUrls).toContain("https://api.anthropic.com/v1/messages");
    expect(voiceUrls).toContain("https://openrouter.ai/api/v1/responses");

    // skill-eval preflightTargets routes --host codex OpenRouter subjects to /api/v1/responses (and --host claude to /api/v1/messages)
    const seSkillDir = join(dir, "se-skill");
    mkdirSync(seSkillDir, { recursive: true });
    writeFileSync(join(seSkillDir, "SKILL.md"), "# test skill\n");
    const tasksFile = join(dir, "tasks.json");
    writeFileSync(tasksFile, JSON.stringify([{ id: "t1", prompt: "do x", check: "true" }]));
    const seFlags = parseFlags(
      [
        "--arms",
        "before=" + seSkillDir + ",after=" + seSkillDir + ",none",
        "--tasks",
        tasksFile,
        "--host",
        "codex",
        "--model",
        "google/gemini-4-neon",
        "--trials",
        "1",
        "--spend-cap",
        "100",
        "--item",
        "se-codex-or",
        "--ledger",
        join(ruDir, "se-ledger.sqlite"),
        "--ledger-record",
        ruCodexRec,
        "--out",
        join(ruDir, "se-codex"),
      ],
      SKILL_EVAL_FLAGS,
    );
    expect(typeof seFlags).not.toBe("string");
    if (typeof seFlags === "string") return;
    const codexCall = resolveCall(seFlags, stubEnv());
    expect("code" in codexCall).toBe(false);
    if ("code" in codexCall) return;
    const codexTargets = preflightTargets(codexCall, { contract: null, tasks: [{ id: "t1", prompt: "do x", check: "true", safety: false }] });
    expect(codexTargets.targets.find((t) => t.provider === "openrouter" && t.model === "google/gemini-4-neon")?.apiFormat).toBe("responses");

    const seUrls: string[] = [];
    const seReport = { ok: true, stops: [] as Array<{ code: string; message: string }>, contract: null, tasks: [{ id: "t1", prompt: "do x", check: "true", safety: false }] };
    const seGate = await runLivePreflightGate(
      codexCall,
      seReport as unknown as Parameters<typeof runLivePreflightGate>[1],
      {
        env: stubEnv(),
        selftest: mockOkPreflightSelftest,
        fetchImpl: async (input) => {
          seUrls.push(String(input));
          return new Response('{"error":{"message":"not found"}}', { status: 404 });
        },
      },
    );
    expect(seGate?.ok).toBe(false);
    expect(seGate?.code).toBe("E_PROVIDER_PREFLIGHT");
    expect(seReport.stops.some((s) => s.code === "E_PROVIDER_PREFLIGHT")).toBe(true);
    expect(seUrls).toEqual(["https://openrouter.ai/api/v1/responses"]);
  });

  test("classifyProviderResponse and runProviderPreflight reject HTTP 200 OpenRouter finish_reason=error without top-level error (both directions)", async () => {
    const finishErrorBody = JSON.stringify({
      id: "gen-finish-err",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "OK" },
          finish_reason: "error",
          native_finish_reason: "UPSTREAM_ERROR sk-or-v1-secret-value",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
    const rejected = classifyProviderResponse("openrouter", 200, finishErrorBody, {
      apiFormat: "chat",
      secretValues: ["sk-or-v1-secret-value"],
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("E_PROVIDER_PREFLIGHT");
    expect(rejected.kind).toBe("empty_200");
    expect(rejected.detail).toContain("finish_reason=error");
    expect(rejected.detail).toContain("native_finish_reason=");
    expect(rejected.detail).not.toContain("sk-or-v1-secret-value");

    // Bare finish_reason="error" with no native_finish_reason and no top-level/choice error still fails closed
    const bareFinishError = JSON.stringify({
      id: "gen-finish-err-bare",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "error" }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    });
    const probeReport = await runProviderPreflight({
      providers: ["openrouter"],
      env: stubEnv(),
      fetchImpl: async () => new Response(bareFinishError, { status: 200 }),
    });
    expect(probeReport.ok).toBe(false);
    expect(probeReport.code).toBe("E_PROVIDER_PREFLIGHT");
    expect(probeReport.results[0]?.detail).toContain("finish_reason=error");

    // Positive direction: identical envelope with finish_reason="stop" passes
    const cleanBody = JSON.stringify({
      id: "gen-finish-stop",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    });
    const cleanReport = await runProviderPreflight({
      providers: ["openrouter"],
      env: stubEnv(),
      fetchImpl: async () => new Response(cleanBody, { status: 200 }),
    });
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.results[0]?.ok).toBe(true);
  });

  test("l1.ts launch refuses when a required non-provider host secret is absent locally and refreshes ~/.l1-secrets when all are present (both directions)", () => {
    const setupL1Launch = (name: string) => {
      const dir = tmp("preflight-l1-launch-" + name + "-");
      const work = join(dir, "work");
      const item = "pilot-opus";
      const capUsd = L1_PROFILE.items[item]!.capUsd;
      mkdirSync(join(work, "host"), { recursive: true });
      mkdirSync(join(work, "p1"), { recursive: true });
      const ledgerFile = join(dir, item + ".jsonl");
      const ledger = new L1Ledger(ledgerFile, item);
      ledger.approve(capUsd, { quotes: ["test approval"] });
      const ledgerContent = readFileSync(ledgerFile, "utf8");
      writeFileSync(join(work, "host", "ledger.jsonl"), ledgerContent);
      writeFileSync(
        join(work, "host", "hosts.jsonl"),
        JSON.stringify({ event: "up", n: 1, name: "ubi-host-1", up_at: Math.floor(Date.now() / 1000), ttl_hours: 24 }) + "\n",
      );
      writeFileSync(
        join(work, "plan.json"),
        JSON.stringify({
          item,
          run_id: "run-l1-launch-" + name,
          cap_usd: capUsd,
          model: "claude-opus-5-5",
          task_set: "tb2-split",
          cells: "cells",
          seed: 1,
          concurrent: 1,
          parts: [{ name: "p1", prefix: item + "-p1-", rects: [] }],
          inputs: {},
          git_head: "HEAD",
          host_ttl_hours: 24,
        }),
      );
      const logFile = join(dir, "ubi-calls.log");
      const secretsCapture = join(dir, "captured-secrets.txt");
      const ledgerSource = join(dir, "remote-ledger.jsonl");
      writeFileSync(ledgerSource, ledgerContent);
      const fakeRunner = join(dir, "ubi-fake.sh");
      writeFileSync(
        fakeRunner,
        [
          "#!/bin/sh",
          "set -eu",
          'printf "%s\\n" "$*" >> ' + JSON.stringify(logFile),
          'if [ "$1" = "pull" ]; then',
          '  mkdir -p "$4/ledger"',
          '  cp ' + JSON.stringify(ledgerSource) + ' "$4/ledger/' + item + '.jsonl"',
          "  exit 0",
          "fi",
          'if [ "$1" = "ssh" ]; then',
          '  case "$3" in',
          '    *host-status*)',
          '      printf \'{"now":%s,"item":"' + item + '","ledger":{"path":"l","sha256":"x","bytes":1},"bound":{"run_id":"run-l1-launch-' + name + '"},"parts":{},"port_open":false}\\n\' "$(date +%s)"',
          "      exit 0",
          "      ;;",
          '    *.l1-secrets*)',
          '      cat > ' + JSON.stringify(secretsCapture),
          "      exit 0",
          "      ;;",
          "  esac",
          "  exit 0",
          "fi",
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(fakeRunner, 0o755);
      const runnerSha = l1Sha256(readFileSync(fakeRunner));
      return { dir, work, fakeRunner, runnerSha, logFile, secretsCapture };
    };

    const runWithEnv = (
      envPatch: Record<string, string | undefined>,
      fn: () => void,
    ): { exitCode: number | null; errLines: string[]; threw: unknown } => {
      const prevEnv: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(envPatch)) {
        prevEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      const origExit = process.exit;
      const origErr = console.error;
      const origLog = console.log;
      let exitCode: number | null = null;
      const errLines: string[] = [];
      let threw: unknown = null;
      process.exit = ((code?: number) => {
        exitCode = code ?? 0;
        throw new Error("PROCESS_EXIT:" + String(code ?? 0));
      }) as typeof process.exit;
      console.error = (...args: unknown[]) => errLines.push(args.map(String).join(" "));
      console.log = () => {};
      try {
        fn();
      } catch (e) {
        threw = e;
      } finally {
        process.exit = origExit;
        console.error = origErr;
        console.log = origLog;
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      return { exitCode, errLines, threw };
    };

    // Negative direction: provider key set, required non-provider host secrets (TYPESAFE_API_KEY and UBICLOUD_API_KEY) absent
    const neg = setupL1Launch("missing");
    let negBeforeBootCalls = 0;
    const negAnt = "stub-" + "local";
    const negRes = runWithEnv(
      {
        ANTHROPIC_API_KEY: negAnt,
        TYPESAFE_API_KEY: "   ",
        UBICLOUD_API_KEY: undefined,
        UBICLOUD_API_TOKEN: undefined,
        UBI_RUNNER: neg.fakeRunner,
        UBI_RUNNER_SHA256: neg.runnerSha,
        UBI_OWNER: "test-l1-launch",
        UBI_RECOVERY_DIR: neg.dir,
        L1_BUNDLE_WAIT_SEC: "0",
      },
      () => {
        l1Main(["launch", neg.work, "--part", "p1"], {
          ...L1_PROFILE,
          proxyKeys: () => ["TYPESAFE_API_KEY"],
          beforeBoot: () => {
            negBeforeBootCalls += 1;
          },
        });
      },
    );
    expect(negRes.exitCode).toBe(3);
    const negErr = negRes.errLines.join("\n");
    expect(negErr).toContain("missing required local host secret(s): TYPESAFE_API_KEY, UBICLOUD_API_KEY");
    expect(negErr).not.toContain(negAnt);
    expect(negBeforeBootCalls).toBe(0);
    expect(existsSync(neg.secretsCapture)).toBe(false);
    expect(existsSync(join(neg.work, "p1.launch.json"))).toBe(false);
    const negCalls = readFileSync(neg.logFile, "utf8");
    expect(negCalls).not.toContain(".l1-secrets");
    expect(negCalls).not.toContain("sync ");
    expect(negCalls).not.toContain("host.sh run");

    // Positive direction: all required secrets present locally (with UBICLOUD_API_TOKEN fallback when UBICLOUD_API_KEY is blank)
    const pos = setupL1Launch("present");
    let posBeforeBootCalls = 0;
    const antStub = "stub-" + "ant";
    const tsStub = "stub-" + "ts";
    const ubiStub = "stub-" + "ubi";
    const posRes = runWithEnv(
      {
        ANTHROPIC_API_KEY: antStub,
        TYPESAFE_API_KEY: tsStub,
        UBICLOUD_API_KEY: "",
        UBICLOUD_API_TOKEN: ubiStub,
        UBI_RUNNER: pos.fakeRunner,
        UBI_RUNNER_SHA256: pos.runnerSha,
        UBI_OWNER: "test-l1-launch",
        UBI_RECOVERY_DIR: pos.dir,
        L1_BUNDLE_WAIT_SEC: "0",
      },
      () => {
        l1Main(["launch", pos.work, "--part", "p1"], {
          ...L1_PROFILE,
          proxyKeys: () => ["TYPESAFE_API_KEY"],
          beforeBoot: () => {
            posBeforeBootCalls += 1;
          },
        });
      },
    );
    expect(posRes.exitCode).toBeNull();
    expect(posRes.threw).toBeNull();
    expect(posBeforeBootCalls).toBe(1);
    expect(existsSync(pos.secretsCapture)).toBe(true);
    expect(readFileSync(pos.secretsCapture, "utf8")).toBe(
      "ANTHROPIC_API_KEY=" + antStub + "\nTYPESAFE_API_KEY=" + tsStub + "\nUBICLOUD_API_KEY=" + ubiStub + "\n",
    );
    expect(existsSync(join(pos.work, "p1.launch.json"))).toBe(true);
    const posCalls = readFileSync(pos.logFile, "utf8");
    expect(posCalls).toContain("mv -f ~/.l1-secrets.tmp ~/.l1-secrets");
    expect(posCalls).toContain("sync ubi-host-1");

    // Negative direction for relaunch: missing UBICLOUD_API_KEY refuses BEFORE beforeBoot, preparePart, or writing p1.relaunch.json
    const rel = setupL1Launch("relaunch");
    const relPlan = JSON.parse(readFileSync(join(rel.work, "plan.json"), "utf8"));
    relPlan.parts = [{ name: "p1", prefix: "pilot-opus-p1-", rects: [{ tasks: ["task-1"], arms: ["none"], attempts: 1 }] }];
    writeFileSync(join(rel.work, "plan.json"), JSON.stringify(relPlan));
    writeFileSync(join(rel.work, "p1.launch.json"), JSON.stringify({ part: "p1", prefix: "pilot-opus-p1-", host: "ubi-host-1", at: new Date().toISOString() }));
    writeFileSync(join(rel.work, "p1.result.json"), JSON.stringify({ loss: ["vm_death"], cap_stop: [], at: new Date().toISOString() }));
    let relBeforeBootCalls = 0;
    const relAnt = "stub-" + "relaunch";
    const relRes = runWithEnv(
      {
        ANTHROPIC_API_KEY: relAnt,
        UBICLOUD_API_KEY: undefined,
        UBICLOUD_API_TOKEN: undefined,
        UBI_RUNNER: rel.fakeRunner,
        UBI_RUNNER_SHA256: rel.runnerSha,
        UBI_OWNER: "test-l1-relaunch",
        UBI_RECOVERY_DIR: rel.dir,
        L1_BUNDLE_WAIT_SEC: "0",
      },
      () => {
        l1Main(["relaunch", rel.work, "--part", "p1"], {
          ...L1_PROFILE,
          beforeBoot: () => {
            relBeforeBootCalls += 1;
          },
        });
      },
    );
    expect(relRes.exitCode).toBe(3);
    const relErr = relRes.errLines.join("\n");
    expect(relErr).toContain("missing required local host secret(s): UBICLOUD_API_KEY");
    expect(relErr).not.toContain(relAnt);
    expect(relBeforeBootCalls).toBe(0);
    expect(existsSync(join(rel.work, "p1.relaunch.json"))).toBe(false);
    expect(existsSync(join(rel.work, "evidence.jsonl"))).toBe(false);
  });

  test("sumCellItemsCapMicros sums cellItems caps in integer micro-dollars without float drift (both directions)", () => {
    // At/above $100 in rounded integer micros (33_333_334 + 33_333_333 + 33_333_333 = 100_000_000)
    // even though the raw float dollar sum 33.3333336 + 33.3333332 + 33.333333 = 99.9999998 < 100.
    expect(33.3333336 + 33.3333332 + 33.333333).toBeLessThan(100);
    const atMicros = sumCellItemsCapMicros({
      schema: "rm-cell-items.v1",
      cells: {
        "none-opus": { item: "cell-none-at100", cap_usd: 33.3333336, allowance_usd: 5 },
        "gstack-opus": { item: "cell-gstack-at100", cap_usd: 33.3333332, allowance_usd: 5 },
      },
      retry: { item: "cell-retry-at100", run_id: "retry-run-1", cap_usd: 33.333333 },
    });
    expect(atMicros).toBe(100_000_000);
    expect(shouldEnforcePreflightGate({ budgetCapMicros: atMicros })).toBe(true);

    // Without retry, exact $100.00 across two cells triggers enforcement
    const noRetryAt100 = sumCellItemsCapMicros({
      schema: "rm-cell-items.v1",
      cells: {
        "none-opus": { item: "cell-none-50", cap_usd: 50, allowance_usd: 5 },
        "gstack-opus": { item: "cell-gstack-50", cap_usd: 50, allowance_usd: 5 },
      },
      retry: null,
    });
    expect(noRetryAt100).toBe(100_000_000);
    expect(shouldEnforcePreflightGate({ budgetCapMicros: noRetryAt100 })).toBe(true);

    // Negative direction: 1 micro-dollar under $100 (99_999_999 micros) stays below threshold
    const belowMicros = sumCellItemsCapMicros({
      schema: "rm-cell-items.v1",
      cells: {
        "none-opus": { item: "cell-none-below", cap_usd: 49.999999, allowance_usd: 5 },
        "gstack-opus": { item: "cell-gstack-below", cap_usd: 40, allowance_usd: 5 },
      },
      retry: { item: "cell-retry-below", run_id: "retry-run-2", cap_usd: 10 },
    });
    expect(belowMicros).toBe(99_999_999);
    expect(shouldEnforcePreflightGate({ budgetCapMicros: belowMicros })).toBe(false);
  });

  test("review-units checks ledger item admission before running Check B on --item and --cell-items (both directions)", async () => {
    // Keep record and fake docker outside the git working tree so writeAdmission does not alter checkout().tree.
    const extDir = tmp("preflight-ru-admit-ext-");
    const dir = mkdtempSync(join(process.cwd(), ".preflight-ru-admit-"));
    dirs.push(dir);
    const record = join(extDir, "record");
    const quote = { words: "Approve keyless test item", by: "test", source: "tests/rig/preflight-gate.test.ts" };
    const fakeDocker = join(extDir, "fake-docker.sh");
    writeFileSync(
      fakeDocker,
      [
        "#!/bin/sh",
        'if [ "$1" = "info" ]; then',
        '  echo \'{"ServerVersion":"27.0.0","KernelVersion":"6.8","OSType":"linux","Architecture":"x86_64","SecurityOptions":[],"CgroupDriver":"systemd","CgroupVersion":"2","Driver":"overlay2"}\'',
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n") + "\n",
    );
    chmodSync(fakeDocker, 0o755);

    const writeValidTrialAdmission = (itemName: string, runId: string | null = null) => {
      const co = checkout();
      const host = hostFingerprint("trial", fakeDocker);
      const now = Date.now();
      writeAdmission(record, {
        schema: 1,
        kind: "admission",
        item: itemName,
        seq: 1,
        attempt: 1,
        run_id: runId,
        machine_id: machineId(),
        proof: "trial",
        prereg: { path: "prereg.md", sha256: "0".repeat(64) },
        repo: "garrytan/gstack-evals",
        commit: co.commit,
        tree: co.tree,
        recipe_sha256: recipeHash(recipeInputs()),
        checks: [
          {
            workflow: "rig.yml",
            run_id: 1,
            url: "https://github.com/garrytan/gstack-evals/actions/runs/1",
            event: "push",
            head_sha: co.commit,
            tree: co.tree,
            conclusion: "success",
            tier: null,
            problems: [],
          },
        ],
        probes: REQUIRED_PROBES.trial.map((id) => ({ id, requirement: "R6", pass: true, detail: "ok" })),
        host,
        host_sha256: fingerprintSha(host),
        verdict: "green",
        problems: [],
        admitted_at: new Date(now).toISOString(),
        expires_at: new Date(now + 3600_000).toISOString(),
      });
    };

    // 0a. --item missing/unapproved on a >=$100 launch -> E_LEDGER_MISSING before Check A/B (0 probes)
    let missingFetchCalls = 0;
    const missingErr: string[] = [];
    const missingCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "unrecorded-item",
        "--spend-cap",
        "100",
        "--out",
        join(dir, "out-missing-item"),
      ],
      { out: () => {}, err: (s) => missingErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => {
          missingFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(missingCode).toBe(2);
    expect(missingErr.join("\n")).toMatch(/^E_LEDGER_MISSING review-units: /);
    expect(missingFetchCalls).toBe(0);

    // 0b. <$100 launch with unapproved item skips the early pre-Check-B gate so unit prep + openLease still own startup
    let smallFetchCalls = 0;
    const smallErr: string[] = [];
    const smallCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "unrecorded-item",
        "--spend-cap",
        "1",
        "--out",
        join(dir, "out-small-unapproved"),
      ],
      { out: () => {}, err: (s) => smallErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker, XDG_STATE_HOME: join(dir, "empty-state") },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => {
          smallFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(smallCode).toBe(2);
    expect(smallErr.join("\n")).not.toContain("E_LEDGER_MISSING");
    expect(smallFetchCalls).toBe(0);

    // 0c. Exhausted $100 cap (admission=warn, $0 left) fails closed with CAP_STOP before Check B (0 probes)
    const reconcileSrc = join(dir, "usage-export.json");
    writeFileSync(reconcileSrc, "{}\n");
    const afterExpiry = new Date(Date.now() + 8 * 86_400_000);
    recordApproval(record, { action: "init", item: "exhausted-item", cap_micros: 100_000_000, quotes: [quote], admission: "warn" });
    const exhaustedLease = openLease(record, null, { item: "exhausted-item", run_id: "prior-run-exhausted", amount_micros: 100_000_000 });
    reconcileLease(record, { lease_id: exhaustedLease.lease_id, spent_micros: 100_000_000, quotes: [quote], source: reconcileSrc, now: afterExpiry });
    // Also verify bound-to-other-run item with room left fails with E_ITEM_BOUND before Check B (0 probes)
    recordApproval(record, { action: "init", item: "bound-other-run", cap_micros: 200_000_000, quotes: [quote], admission: "warn" });
    const boundLease = openLease(record, null, { item: "bound-other-run", run_id: "other-run-id", amount_micros: 10_000_000 });
    reconcileLease(record, { lease_id: boundLease.lease_id, spent_micros: 10_000_000, quotes: [quote], source: reconcileSrc, now: afterExpiry });

    // Resuming the same run_id on an exhausted item hits CAP_STOP directly via reviewUnitsMain (0 probes)
    const exhaustedOut = join(dir, "out-exhausted");
    mkdirSync(exhaustedOut, { recursive: true });
    writeFileSync(join(exhaustedOut, "run.json"), JSON.stringify({ run_id: "prior-run-exhausted" }) + "\n");
    let capStopFetchCalls = 0;
    const capStopErr: string[] = [];
    const capStopCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "exhausted-item",
        "--spend-cap",
        "100",
        "--resume",
        "--out",
        exhaustedOut,
      ],
      { out: () => {}, err: (s) => capStopErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => {
          capStopFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(capStopCode).toBe(2);
    expect(capStopErr.join("\n")).toMatch(/^CAP_STOP review-units: /);
    expect(capStopFetchCalls).toBe(0);

    let boundFetchCalls = 0;
    const boundErr: string[] = [];
    const boundCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "bound-other-run",
        "--spend-cap",
        "100",
        "--out",
        join(dir, "out-bound-other"),
      ],
      { out: () => {}, err: (s) => boundErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      {
        preflightSelftest: mockOkPreflightSelftest,
        preflightFetch: async () => {
          boundFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(boundCode).toBe(2);
    expect(boundErr.join("\n")).toMatch(/^E_ITEM_BOUND review-units: /);
    expect(boundFetchCalls).toBe(0);

    // 1. --item negative direction: required admission missing -> E_RIG_UNPROVEN before Check A/B (0 probes)
    recordApproval(record, { action: "init", item: "admit-single", cap_micros: 150_000_000, quotes: [quote], admission: "required" });
    let singleSelftestCalls = 0;
    let singleFetchCalls = 0;
    const singleErr: string[] = [];
    const singleFailCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "admit-single",
        "--spend-cap",
        "100",
        "--out",
        join(dir, "out-single-fail"),
      ],
      { out: () => {}, err: (s) => singleErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      {
        preflightSelftest: async () => {
          singleSelftestCalls += 1;
          return mockOkPreflightSelftest();
        },
        preflightFetch: async () => {
          singleFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(singleFailCode).toBe(2);
    expect(singleErr.join("\n")).toMatch(/^E_RIG_UNPROVEN review-units: /);
    expect(singleSelftestCalls).toBe(0);
    expect(singleFetchCalls).toBe(0);

    // 2. --item positive direction: valid trial admission present -> passes admission and reaches Check B
    writeValidTrialAdmission("admit-single");
    const singlePassErr: string[] = [];
    const singlePassCode = await reviewUnitsMain(
      [
        "--suite",
        "gsta167-14pr",
        "--units",
        "3593",
        "--arms",
        "none",
        "--models",
        "claude-opus-5-5",
        "--source",
        "garrytan/gstack=/nowhere",
        "--record",
        record,
        "--item",
        "admit-single",
        "--spend-cap",
        "100",
        "--out",
        join(dir, "out-single-pass"),
      ],
      { out: () => {}, err: (s) => singlePassErr.push(s) },
      { ...stubEnv(), GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      {
        preflightSelftest: async () => {
          singleSelftestCalls += 1;
          return mockOkPreflightSelftest();
        },
        preflightFetch: async () => {
          singleFetchCalls += 1;
          return new Response("payment required", { status: 402 });
        },
      },
    );
    expect(singlePassCode).toBe(2);
    expect(singlePassErr.join("\n")).toContain("E_PROVIDER_PREFLIGHT");
    expect(singleSelftestCalls).toBe(1);
    expect(singleFetchCalls).toBe(1);

    // 3. --cell-items negative direction: cell admitted, retry unproven -> E_RIG_UNPROVEN
    recordApproval(record, { action: "init", item: "admit-cell-none", cap_micros: 80_000_000, quotes: [quote], admission: "required" });
    recordApproval(record, { action: "init", item: "admit-cell-retry", cap_micros: 40_000_000, quotes: [quote], admission: "required" });
    writeValidTrialAdmission("admit-cell-none");
    const cellEntries = [
      { item: "admit-cell-none", runId: "ru-run-1-none-opus", capMicros: 70_000_000 },
      { item: "admit-cell-retry", runId: "fixed-retry-1", capMicros: 35_000_000 },
    ];
    let retryUnproven: unknown = null;
    try {
      checkReviewLedgerAdmissions(record, cellEntries, fakeDocker);
    } catch (e) {
      retryUnproven = e;
    }
    expect(retryUnproven).toBeInstanceOf(LedgerError);
    expect((retryUnproven as LedgerError).code).toBe("E_RIG_UNPROVEN");
    expect((retryUnproven as LedgerError).message).toContain("admit-cell-retry");

    // 4. --cell-items positive direction: retry item also admitted for its fixed run_id -> passes cleanly
    writeValidTrialAdmission("admit-cell-retry", "fixed-retry-1");
    expect(() => checkReviewLedgerAdmissions(record, cellEntries, fakeDocker)).not.toThrow();

    // Wrong run_id on retry admission still fails closed
    let retryWrongRun: unknown = null;
    try {
      checkReviewLedgerAdmissions(
        record,
        [
          { item: "admit-cell-none", runId: "ru-run-1-none-opus", capMicros: 70_000_000 },
          { item: "admit-cell-retry", runId: "wrong-retry-run", capMicros: 35_000_000 },
        ],
        fakeDocker,
      );
    } catch (e) {
      retryWrongRun = e;
    }
    expect(retryWrongRun).toBeInstanceOf(LedgerError);
    expect((retryWrongRun as LedgerError).code).toBe("E_RIG_UNPROVEN");
    expect((retryWrongRun as LedgerError).message).toContain("admit-cell-retry");
  });
});
