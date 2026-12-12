// Copyright (c) 2026 Garry Tan. MIT License.
// Shared fail-closed pre-fleet gate (R152):
// - Check A: keyless planted-bug selftest ($0 API, deterministic, fast) verifying clean controls PASS and
//   planted mutations FAIL CLOSED across all 5 core failure modes:
//   1. Grader mutation (mutated locked grader file digest + inverted/vacuous grader assertion)
//   2. Proxy metering / usage fault (missing usage, zero tokens, malformed or error-in-200 envelope)
//   3. Cap-stop / reserve ceiling breach (proxy allowance exhaustion + overnight reserve ceiling overrun)
//   4. Sandbox containment / network-leak fault (planted .git/file leak + disallowed container network egress)
//   5. Judge-config / format fault (same-family Google-on-Google benchmark judge + malformed judge verdict)
// - Check B: 1-call live provider API key/quota preflight (token-capped, typical <$0.001, estimated <=$0.01 on priced routes; injectable fetch)
//   failing closed on missing/blank key, HTTP 401/402/403/429/5xx, timeout/network error, or empty HTTP 200.
//
// Enforced without bypass flags across active fleet and >=$100 launchers (weekly-stable, workbench compare/hillclimb,
// review-units, and skill-eval). Frozen historical Lane B L1_PROFILE retains its Profile.beforeBoot hook so offline
// l1-host tests stay keyless. Keyless unit tests inject deterministic mock fetch / selftest functions.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PANEL_ROUTES } from "../adapters/judge.ts";
import { cellFor } from "../arms/cells.ts";
import { CODES, docAnchor, type ReasonCode } from "../errors/codes.ts";
import { judgeParse, parseJudgment } from "../grade/adjudicate.ts";
import { labOf, resolvePanelModelAlias, seatVoters } from "../judge/roster.ts";
import { chatPrice, OPENROUTER_MODELS, openRouterRouting } from "../runner/pricing/prices.ts";
import { MeteringProxy, type BindRequest } from "../runner/proxy/metering-proxy.ts";
import { checkVacuity, type ShellRunner } from "../skill-eval/contract/vacuity.ts";
import { DEFAULT_POLICY, familyOf, loadPolicy, type LoadedPolicy } from "../skill-eval/cli/policy.ts";
import { scrubSecrets } from "../skill-eval/verdict/error-record.ts";
import type { CallOutcome, CellAttempt, LedgerReply, Reservation, ReservationLedger, TokenUsage } from "../types.ts";
import { verifyOutboundInternetKillConfig } from "./rig-probes.ts";
import { auditSandboxRepo, sanitizeSandboxRepo } from "./sandbox-hygiene.ts";

export const PREFLIGHT_PROVIDERS = ["anthropic", "openai", "openrouter", "gemini"] as const;
export type PreflightProvider = (typeof PREFLIGHT_PROVIDERS)[number];

export const PROVIDER_KEY_ENV: Record<PreflightProvider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
};

export const DEFAULT_PROBE_MODELS: Record<PreflightProvider, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.3-astra",
  openrouter: "google/gemini-4-neon",
  gemini: "gemini-2.5-flash",
};

export const PREFLIGHT_GATE_BUDGET_THRESHOLD_USD = 100;
export const PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS = PREFLIGHT_GATE_BUDGET_THRESHOLD_USD * 1_000_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

export type ProviderFailureKind =
  | "missing_key"
  | "auth_rejected"
  | "prepayment_depleted"
  | "rate_limited"
  | "not_found"
  | "upstream_5xx"
  | "http_error"
  | "network_error"
  | "timeout"
  | "empty_200"
  | "cap_stop"
  | "proxy_refused";

export interface ProviderResponseClassification {
  ok: boolean;
  provider: PreflightProvider;
  status: number;
  code: "E_PROVIDER_PREFLIGHT" | null;
  kind: ProviderFailureKind | null;
  detail: string;
  outputTokens: number | null;
  totalTokens: number | null;
  textPreviewLength: number;
}

export interface ProviderProbeMetering {
  kind: "preflight_probe";
  leaseId: string;
  meterId: string | null;
  reservationId: string | null;
  route: string;
  apiFormat: OpenRouterApiFormat | null;
  reservedMicros: number;
  spentMicros: number;
  unknownMicros: number;
  usage: TokenUsage | null;
  capStop?: boolean;
}

export interface ProviderPreflightMeteringSummary {
  kind: "preflight_probe";
  leaseId: string;
  journal: string;
  attempted: number;
  succeeded: number;
  failed: number;
  reservedMicros: number;
  spentMicros: number;
  unknownMicros: number;
  unknownCalls: number;
  capStop: boolean;
}

export interface PreflightMeteringOptions {
  /** Local ledger holding the open lease that bounds and settles every live preflight probe. */
  ledger: ReservationLedger;
  /** Open lease id in ledger against which probes reserve and settle. */
  leaseId: string;
  /** Run id stamped onto probe CellAttempt and journal records (zero task data). */
  runId: string;
  /** Append-only proxy journal path (e.g. <out>/proxy/journal.ndjson). */
  journal: string;
  /** Optional path for the temporary loopback management unix socket. */
  managementSocket?: string;
  /** Optional per-probe slot allowance ceiling in micro-dollars (defaults to 1_000_000 = $1.00; lease cap still enforces overall budget). */
  probeAllowanceMicros?: number;
}

export interface ProviderProbeResult {
  provider: PreflightProvider;
  envVar: string;
  model: string;
  ok: boolean;
  code: "E_PROVIDER_PREFLIGHT" | "CAP_STOP" | null;
  kind: ProviderFailureKind | null;
  status: number | null;
  detail: string;
  latencyMs: number;
  outputTokens: number | null;
  totalTokens: number | null;
  /** True only when OpenRouter request included google-vertex provider pin. */
  vertexPinned?: boolean;
  /** Present when probes ran through MeteringProxy against a live lease and journal. */
  metering?: ProviderProbeMetering;
}

export type SelftestCheckId =
  | "grader-mutation"
  | "proxy-metering-usage"
  | "cap-stop-reserve"
  | "sandbox-containment-egress"
  | "judge-config-format"
  | "synthetic-optimizer-campaign";

export interface SelftestCheckResult {
  id: SelftestCheckId;
  ok: boolean;
  code: ReasonCode | null;
  controlPassed: boolean;
  mutationCaught: boolean;
  caughtCodes: string[];
  detail: string;
  durationMs: number;
}

export interface SelftestReport {
  ok: boolean;
  code: "E_PREFLIGHT_SELFTEST" | null;
  checks: SelftestCheckResult[];
  durationMs: number;
}

export type OpenRouterApiFormat = "chat" | "messages" | "responses";

export interface PreflightTarget {
  provider: PreflightProvider;
  model: string;
  providerPin?: string;
  apiFormat?: OpenRouterApiFormat;
  /** Exact provider routing object from a runner proxy config (e.g. quick/laneb/config/proxy.json body_overrides.provider). */
  providerRouting?: Record<string, unknown>;
}

export interface ProviderPreflightReport {
  ok: boolean;
  code: "E_PROVIDER_PREFLIGHT" | "CAP_STOP" | null;
  providers: PreflightProvider[];
  results: ProviderProbeResult[];
  metering?: ProviderPreflightMeteringSummary;
  durationMs: number;
}

/** Opaque in-process proof minted solely by a passing runPreflightGate() call to prevent duplicate live probes across nested wrappers. */
export interface PreflightGateProof {
  readonly kind: "preflight-gate-proof";
  readonly providers: readonly PreflightProvider[];
  readonly models: Readonly<Partial<Record<PreflightProvider, string>>>;
  readonly providerPins: Readonly<Partial<Record<PreflightProvider, string>>>;
  readonly targets?: readonly string[];
  readonly issuedAt: string;
}

interface ProofRecord {
  providers: ReadonlySet<PreflightProvider>;
  models: Readonly<Record<string, string>>;
  providerPins: Readonly<Record<string, string>>;
  targetKeys: ReadonlySet<string>;
}

const VALID_PROOFS = new WeakMap<PreflightGateProof, ProofRecord>();

function targetKey(t: PreflightTarget): string {
  const model = t.model.trim() || DEFAULT_PROBE_MODELS[t.provider];
  const pin = t.providerPin?.trim() || "";
  const fmt = t.provider === "openrouter" ? (t.apiFormat ?? "chat") : "default";
  const routing = t.providerRouting ? JSON.stringify(t.providerRouting) : "";
  return [t.provider, model, pin, fmt, routing].join("|");
}

function normalizeTargets(opts: {
  providers: readonly PreflightProvider[];
  models?: Partial<Record<PreflightProvider, string>>;
  providerPins?: Partial<Record<PreflightProvider, string>>;
  apiFormats?: Partial<Record<PreflightProvider, OpenRouterApiFormat>>;
  targets?: readonly PreflightTarget[];
}): PreflightTarget[] {
  const raw: PreflightTarget[] = [];
  if (opts.targets && opts.targets.length > 0) {
    for (const t of opts.targets) {
      raw.push({
        provider: t.provider,
        model: t.model.trim() || DEFAULT_PROBE_MODELS[t.provider],
        ...(t.providerPin?.trim() ? { providerPin: t.providerPin.trim() } : {}),
        ...(t.apiFormat ? { apiFormat: t.apiFormat } : {}),
        ...(t.providerRouting ? { providerRouting: t.providerRouting } : {}),
      });
    }
    const covered = new Set(raw.map((t) => t.provider));
    for (const p of opts.providers) {
      if (!covered.has(p)) {
        raw.push({
          provider: p,
          model: opts.models?.[p]?.trim() || DEFAULT_PROBE_MODELS[p],
          ...(opts.providerPins?.[p]?.trim() ? { providerPin: opts.providerPins[p]!.trim() } : {}),
          ...(opts.apiFormats?.[p] ? { apiFormat: opts.apiFormats[p] } : {}),
        });
      }
    }
  } else {
    for (const p of new Set(opts.providers)) {
      raw.push({
        provider: p,
        model: opts.models?.[p]?.trim() || DEFAULT_PROBE_MODELS[p],
        ...(opts.providerPins?.[p]?.trim() ? { providerPin: opts.providerPins[p]!.trim() } : {}),
        ...(opts.apiFormats?.[p] ? { apiFormat: opts.apiFormats[p] } : {}),
      });
    }
  }
  const seen = new Set<string>();
  const deduped: PreflightTarget[] = [];
  for (const t of raw) {
    const k = targetKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(t);
  }
  return deduped;
}

function mintProof(targets: readonly PreflightTarget[]): PreflightGateProof {
  const providers = [...new Set(targets.map((t) => t.provider))];
  const normModels: Record<string, string> = {};
  const normPins: Record<string, string> = {};
  const keys: string[] = [];
  for (const t of targets) {
    keys.push(targetKey(t));
    if (!normModels[t.provider]) {
      normModels[t.provider] = t.model;
      if (t.providerPin) normPins[t.provider] = t.providerPin;
    }
  }
  const proof: PreflightGateProof = Object.freeze({
    kind: "preflight-gate-proof",
    providers: Object.freeze(providers),
    models: Object.freeze({ ...normModels }),
    providerPins: Object.freeze({ ...normPins }),
    targets: Object.freeze(keys),
    issuedAt: new Date().toISOString(),
  });
  VALID_PROOFS.set(proof, {
    providers: new Set(providers),
    models: normModels,
    providerPins: normPins,
    targetKeys: new Set(keys),
  });
  return proof;
}

/** Verifies an in-process proof was minted by runPreflightGate() and covers every required provider, model, pin, and target route. */
export function isValidPreflightGateProof(
  proof: unknown,
  requiredProviders: readonly PreflightProvider[],
  requiredModels?: Partial<Record<PreflightProvider, string>>,
  requiredPins?: Partial<Record<PreflightProvider, string>>,
  requiredTargets?: readonly PreflightTarget[],
  requiredApiFormats?: Partial<Record<PreflightProvider, OpenRouterApiFormat>>,
): proof is PreflightGateProof {
  if (!proof || typeof proof !== "object") return false;
  const record = VALID_PROOFS.get(proof as PreflightGateProof);
  if (!record) return false;
  if (requiredTargets && requiredTargets.length > 0) {
    return requiredTargets.every((t) => record.targetKeys.has(targetKey(t)));
  }
  if (requiredApiFormats && Object.keys(requiredApiFormats).length > 0) {
    const needed = normalizeTargets({
      providers: requiredProviders,
      models: requiredModels,
      providerPins: requiredPins,
      apiFormats: requiredApiFormats,
    });
    return needed.every((t) => record.targetKeys.has(targetKey(t)));
  }
  return requiredProviders.every((p) => {
    if (!record.providers.has(p)) return false;
    if (requiredModels?.[p]?.trim() && record.models[p] !== requiredModels[p]!.trim()) return false;
    if (requiredPins?.[p]?.trim() && record.providerPins[p] !== requiredPins[p]!.trim()) return false;
    return true;
  });
}

export interface PreflightGateReport {
  ok: boolean;
  code: "E_PREFLIGHT_SELFTEST" | "E_PROVIDER_PREFLIGHT" | "E_PREFLIGHT_GATE" | "CAP_STOP" | null;
  reason: string | null;
  selftest: SelftestReport;
  providers: ProviderPreflightReport | null;
  proof: PreflightGateProof | null;
  transcriptAudit?: TranscriptAuditCheckResult | null;
  durationMs: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type SelftestRunner = () => Promise<SelftestReport>;

export interface ProviderPreflightOptions {
  providers: readonly PreflightProvider[];
  env?: Record<string, string | undefined>;
  models?: Partial<Record<PreflightProvider, string>>;
  /** Optional explicit OpenRouter provider pin (e.g. "google-vertex/global" with ZDR). */
  providerPins?: Partial<Record<PreflightProvider, string>>;
  /** Optional OpenRouter API wire format ("chat" default, or "messages" for Anthropic-Messages proxy routes). */
  apiFormats?: Partial<Record<PreflightProvider, OpenRouterApiFormat>>;
  /** Optional paired per-route targets; when given, Check B probes every distinct (provider, model, pin, apiFormat) route. */
  targets?: readonly PreflightTarget[];
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** When set, routes every live probe through MeteringProxy backed by the given open lease and append-only proxy journal. */
  metering?: PreflightMeteringOptions;
  /** Stop immediately after the first failing target (defaults to true when metering is set, false otherwise). */
  failFast?: boolean;
}

export interface PreflightGateOptions extends ProviderPreflightOptions {
  selftest?: SelftestRunner;
  /** Optional pre-minted in-process proof from an outer gate invocation (never bypasses; verified against providers). */
  proof?: PreflightGateProof | null;
  /** Optional Stage-0 transcript audit receipt validated before live probes when supplied (or whenever plannedSpendUsd > $25). */
  transcriptAudit?: unknown;
  /** Optional planned wave spend in USD passed by paid callers; when provided and > $25, runPreflightGate requires a passing Stage-0 transcriptAudit. */
  plannedSpendUsd?: number;
  /** Optional overrides for Stage-0 transcript audit validation thresholds. */
  transcriptAuditOptions?: Omit<TranscriptAuditCheckOptions, "plannedSpendUsd">;
}

export class PreflightGateError extends Error {
  readonly code: "E_PREFLIGHT_SELFTEST" | "E_PROVIDER_PREFLIGHT" | "E_PREFLIGHT_GATE" | "CAP_STOP";
  readonly report: PreflightGateReport;

  constructor(code: "E_PREFLIGHT_SELFTEST" | "E_PROVIDER_PREFLIGHT" | "E_PREFLIGHT_GATE" | "CAP_STOP", message: string, report: PreflightGateReport) {
    super(code + " " + message);
    this.name = "PreflightGateError";
    this.code = code;
    this.report = report;
  }
}

export const isPreflightProvider = (value: string): value is PreflightProvider =>
  (PREFLIGHT_PROVIDERS as readonly string[]).includes(value);

/** True when a run touches Ubicloud or has a budget cap >= $100 (or is explicitly marked live). */
export function shouldEnforcePreflightGate(input: {
  execution?: string | null;
  budgetCapUsd?: number | null;
  budgetCapMicros?: number | null;
  alwaysLive?: boolean;
}): boolean {
  if (input.alwaysLive) return true;
  if (input.execution === "ubicloud") return true;
  if (
    typeof input.budgetCapUsd === "number" &&
    Number.isFinite(input.budgetCapUsd) &&
    input.budgetCapUsd >= PREFLIGHT_GATE_BUDGET_THRESHOLD_USD
  ) {
    return true;
  }
  if (
    typeof input.budgetCapMicros === "number" &&
    Number.isFinite(input.budgetCapMicros) &&
    input.budgetCapMicros >= PREFLIGHT_GATE_BUDGET_THRESHOLD_MICROS
  ) {
    return true;
  }
  return false;
}

/**
 * Scrubs secret values, Authorization/API-key headers, and common provider key shapes from text so no
 * credential can ever leak into stderr, JSON reports, or error records.
 */
export function scrubProviderDetail(
  text: string,
  secretValues: readonly string[] = [],
  env?: Record<string, string | undefined>,
): string {
  let out = String(text ?? "");
  for (const secret of secretValues) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, "[redacted]");
  }
  out = scrubSecrets(out, env);
  out = out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
    .replace(/\b(x-api-key|x-goog-api-key|authorization)\s*[:=]\s*[^\s,;'"}\]]+/gi, "$1: [redacted]")
    .replace(/([?&]key=)[^&\s'"}\]]+/gi, "$1[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return out.length > 240 ? out.slice(0, 237) + "..." : out;
}

function collectKnownSecrets(env: Record<string, string | undefined>, extra: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const key of Object.values(PROVIDER_KEY_ENV)) {
    const v = env[key]?.trim();
    if (v) out.push(v);
  }
  for (const s of extra) {
    const v = s?.trim();
    if (v) out.push(v);
  }
  return out;
}

interface ProxyRouteConfig {
  routes?: Record<string, { key_env?: string; api?: string }>;
  models?: Record<
    string,
    {
      route?: string;
      upstream_model?: string;
      body_overrides?: { provider?: Record<string, unknown> & { only?: string[] } };
    }
  >;
}

let cachedDefaultPolicy: LoadedPolicy | null | undefined;
function getDefaultPolicy(): LoadedPolicy | null {
  if (cachedDefaultPolicy !== undefined) return cachedDefaultPolicy;
  try {
    const loaded = loadPolicy(DEFAULT_POLICY);
    cachedDefaultPolicy = "policy" in loaded ? loaded : null;
  } catch {
    cachedDefaultPolicy = null;
  }
  return cachedDefaultPolicy;
}

function readProxyRouteConfig(path: string): ProxyRouteConfig | null {
  const abs = resolve(path);
  if (!existsSync(abs)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    const reason = "malformed proxy config at " + abs + ": " + (err instanceof Error ? err.message : String(err));
    throw new PreflightGateError("E_PREFLIGHT_GATE", reason, {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      reason,
      selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
      providers: null,
      proof: null,
      durationMs: 0,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const reason = "proxy config at " + abs + " is not a JSON object";
    throw new PreflightGateError("E_PREFLIGHT_GATE", reason, {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      reason,
      selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
      providers: null,
      proof: null,
      durationMs: 0,
    });
  }
  return parsed as ProxyRouteConfig;
}

export interface ModelRouteResolution {
  provider: PreflightProvider;
  probeModel: string;
  providerPin?: string;
  apiFormat?: OpenRouterApiFormat;
  providerRouting?: Record<string, unknown>;
}

/**
 * Resolves the provider, probe model id, and optional OpenRouter provider pin / routing for one model.
 * Consults any runner proxy config first (e.g. quick/laneb/config/proxy.json), then explicit route prefix,
 * then policy/models.json, then OPENROUTER_MODELS and known provider prefixes.
 * Fails closed on malformed proxy configs and returns null for unrecognized model ids (never guessing Anthropic).
 */
export function resolveModelRoute(
  modelId: string,
  opts: { proxyConfigPath?: string; host?: string } = {},
): ModelRouteResolution | null {
  const raw = modelId.trim();
  if (!raw) return null;

  const finalize = (res: ModelRouteResolution | null): ModelRouteResolution | null => {
    if (!res) return null;
    if (res.provider === "openrouter" && !res.apiFormat) {
      if (opts.host === "claude") return { ...res, apiFormat: "messages" };
      if (opts.host === "codex") return { ...res, apiFormat: "responses" };
    }
    return res;
  };

  if (opts.proxyConfigPath) {
    const proxyCfg = readProxyRouteConfig(opts.proxyConfigPath);
    const entry = proxyCfg?.models?.[raw];
    if (entry?.route && isPreflightProvider(entry.route)) {
      const providerBlock = entry.body_overrides?.provider;
      const only = providerBlock?.only;
      const pin = Array.isArray(only) && typeof only[0] === "string" && only[0].trim() ? only[0].trim() : undefined;
      const routeCfg = proxyCfg?.routes?.[entry.route];
      const apiFormat: OpenRouterApiFormat | undefined =
        entry.route === "openrouter"
          ? routeCfg?.api === "responses"
            ? "responses"
            : routeCfg?.api === "chat"
              ? "chat"
              : routeCfg?.api === "messages"
                ? "messages"
                : opts.host === "codex"
                  ? "responses"
                  : "messages"
          : undefined;
      return finalize({
        provider: entry.route,
        probeModel: entry.upstream_model?.trim() || raw,
        ...(pin ? { providerPin: pin } : {}),
        ...(apiFormat ? { apiFormat } : {}),
        ...(providerBlock && typeof providerBlock === "object" ? { providerRouting: { ...providerBlock } } : {}),
      });
    }
  }

  const lower = raw.toLowerCase();
  if (lower.startsWith("openrouter:")) return finalize({ provider: "openrouter", probeModel: raw.slice("openrouter:".length) });
  if (lower.startsWith("anthropic:")) return finalize({ provider: "anthropic", probeModel: raw.slice("anthropic:".length) });
  if (lower.startsWith("openai:")) return finalize({ provider: "openai", probeModel: raw.slice("openai:".length) });
  if (lower.startsWith("gemini:")) return finalize({ provider: "gemini", probeModel: raw.slice("gemini:".length) });
  if (lower.startsWith("google:")) return finalize({ provider: "gemini", probeModel: raw.slice("google:".length) });

  const policy = getDefaultPolicy();
  const policyRow = policy?.policy.models[raw];
  if (policyRow && isPreflightProvider(policyRow.provider)) {
    return finalize({ provider: policyRow.provider, probeModel: raw });
  }

  if (Object.hasOwn(OPENROUTER_MODELS, raw)) return finalize({ provider: "openrouter", probeModel: raw });
  const aliasTarget = resolvePanelModelAlias(raw).toLowerCase();
  if (Object.hasOwn(PANEL_ROUTES, aliasTarget)) {
    const panelRoute = PANEL_ROUTES[aliasTarget]!;
    if (isPreflightProvider(panelRoute.provider)) {
      return finalize({ provider: panelRoute.provider, probeModel: panelRoute.api });
    }
  }
  if (lower === "particle-1") return finalize({ provider: "openrouter", probeModel: "particle-ai/particle-1", providerPin: "particle-ai" });
  if (lower === "deepseek-v4.1-flash-1017") return finalize({ provider: "openrouter", probeModel: "deepseek/deepseek-v4.1-flash-1017", providerPin: "deepseek" });
  if (raw.includes("/")) return finalize({ provider: "openrouter", probeModel: raw });
  if (lower.startsWith("claude-") || lower.startsWith("claude_")) return finalize({ provider: "anthropic", probeModel: raw });
  if (lower.startsWith("gpt-") || lower.startsWith("codex-") || /^o[134](?:[-_]|$)/.test(lower)) return finalize({ provider: "openai", probeModel: raw });
  if (lower.startsWith("gemini-") || lower.startsWith("gemini_")) return finalize({ provider: "gemini", probeModel: raw });
  return null;
}

/** Infers the provider required for a single model identifier (returns null on unknown model ids; never guesses Anthropic). */
export function inferProviderForModel(
  modelId: string,
  host?: string,
  opts: { proxyConfigPath?: string } = {},
): PreflightProvider | null {
  return resolveModelRoute(modelId, { ...opts, ...(host ? { host } : {}) })?.provider ?? null;
}

export interface InferredPreflightTargets {
  providers: PreflightProvider[];
  models: Partial<Record<PreflightProvider, string>>;
  providerPins: Partial<Record<PreflightProvider, string>>;
  /** Deduplicated paired (provider, model, providerPin, apiFormat, providerRouting) probe targets; never mixes fields across models. */
  targets: PreflightTarget[];
}

/**
 * Resolves deduplicated providers and paired per-route targets for a model list.
 * Keeps each model's pin, apiFormat, and proxy routing strictly bound to that model (never mixing model 1 with model 2's pin).
 * When codexVoice is enabled, resolves actual cell voices via cellFor() (e.g. gpt-6.1-sol for Opus 5.5) instead of guessing.
 * Fails closed with E_PREFLIGHT_GATE when any model id cannot be mapped to a known provider route.
 */
export function resolvePreflightTargets(
  models: readonly (string | { id: string; host?: string })[],
  extra?: {
    host?: string;
    codexVoice?: boolean;
    voiceModels?: readonly string[];
    judgeModel?: string | null;
    extraProviders?: readonly PreflightProvider[];
    proxyConfigPath?: string;
  },
): InferredPreflightTargets {
  const seenProviders = new Set<PreflightProvider>();
  const seenTargetKeys = new Set<string>();
  const targets: PreflightTarget[] = [];
  const probeModels: Partial<Record<PreflightProvider, string>> = {};
  const providerPins: Partial<Record<PreflightProvider, string>> = {};
  const unknown: string[] = [];

  const record = (modelId: string, useProxy = true, host?: string) => {
    const resolved = resolveModelRoute(modelId, {
      ...(useProxy ? { proxyConfigPath: extra?.proxyConfigPath } : {}),
      ...(host ? { host } : {}),
    });
    if (!resolved) {
      unknown.push(modelId);
      return;
    }
    const target: PreflightTarget = {
      provider: resolved.provider,
      model: resolved.probeModel,
      ...(resolved.providerPin ? { providerPin: resolved.providerPin } : {}),
      ...(resolved.apiFormat ? { apiFormat: resolved.apiFormat } : {}),
      ...(resolved.providerRouting ? { providerRouting: resolved.providerRouting } : {}),
    };
    const key = targetKey(target);
    if (!seenTargetKeys.has(key)) {
      seenTargetKeys.add(key);
      targets.push(target);
    }
    seenProviders.add(resolved.provider);
    // Keep probeModels[p] and providerPins[p] strictly paired from the FIRST target of provider p.
    if (!probeModels[resolved.provider]) {
      probeModels[resolved.provider] = resolved.probeModel;
      if (resolved.providerPin) providerPins[resolved.provider] = resolved.providerPin;
    }
  };

  for (const m of models) {
    const id = typeof m === "string" ? m : m.id;
    const mHost = typeof m === "string" ? extra?.host : (m.host ?? extra?.host);
    record(id, true, mHost);
    if (extra?.codexVoice && mHost !== "codex") {
      const voice = cellFor(id).voice;
      if (voice) record(voice, false, "codex");
    }
  }
  for (const v of extra?.voiceModels ?? []) {
    if (v.trim()) record(v.trim(), false, "codex");
  }
  if (extra?.judgeModel) record(extra.judgeModel, false);
  for (const p of extra?.extraProviders ?? []) {
    seenProviders.add(p);
    if (!probeModels[p]) {
      const fallback: PreflightTarget = { provider: p, model: DEFAULT_PROBE_MODELS[p] };
      const key = targetKey(fallback);
      if (!seenTargetKeys.has(key)) {
        seenTargetKeys.add(key);
        targets.push(fallback);
      }
      probeModels[p] = fallback.model;
    }
  }

  if (unknown.length > 0) {
    const reason =
      "cannot resolve provider route for model(s): " +
      unknown.join(", ") +
      " (fail-closed; declare an explicit provider prefix or policy/proxy route)";
    throw new PreflightGateError("E_PREFLIGHT_GATE", reason, {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      reason,
      selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
      providers: null,
      proof: null,
      durationMs: 0,
    });
  }
  return { providers: [...seenProviders], models: probeModels, providerPins, targets };
}

/** Deduplicated required providers for a model set plus optional voice / judge / explicit extras. Fails closed on unknown models. */
export function inferProvidersFromModels(
  models: readonly (string | { id: string; host?: string })[],
  extra?: {
    codexVoice?: boolean;
    judgeModel?: string | null;
    extraProviders?: readonly PreflightProvider[];
    proxyConfigPath?: string;
  },
): PreflightProvider[] {
  return resolvePreflightTargets(models, extra).providers;
}

/** Canonical model family/lab extraction for cross-family benchmark judging checks. */
export function benchmarkModelFamily(modelId: string): string {
  const raw = modelId.trim();
  if (!raw) return "";
  const noRoute = raw.replace(/^(?:openrouter|anthropic|openai|gemini):/i, "");
  if (noRoute.includes("/")) return labOf(noRoute);
  const lower = noRoute.toLowerCase();
  if (lower.startsWith("claude")) return "anthropic";
  if (lower === "astra" || lower.startsWith("gpt") || lower.startsWith("codex") || /^o[134](?:[-_.]|$)/.test(lower)) return "openai";
  if (lower.startsWith("gemini") || lower.startsWith("gemma") || lower.startsWith("palm")) return "google";
  if (lower.startsWith("grok")) return "x-ai";
  if (lower.startsWith("deepseek")) return "deepseek";
  if (lower.startsWith("llama") || lower.startsWith("muse")) return "meta";
  if (lower.startsWith("particle")) return "particle-ai";
  return lower.split(/[-_./]/)[0] ?? lower;
}

/**
 * Validates a benchmark judge config against cross-family rules (R78/R138/R155):
 * refuses same-family judging (for example Google Gemini Carbon/Neon judging Google Gemini Neon).
 */
export function validateBenchmarkJudgeConfig(input: {
  subject: string;
  judge: string;
  policyPath?: string;
}): { ok: true; subjectFamily: string; judgeFamily: string } | { ok: false; code: "E_MODEL_POLICY"; reason: string } {
  const subject = input.subject.trim();
  const judge = input.judge.trim();
  if (!subject || !judge) {
    return { ok: false, code: "E_MODEL_POLICY", reason: "benchmark judge config requires non-empty subject and judge model ids" };
  }
  const subjectFamily = benchmarkModelFamily(subject);
  const judgeFamily = benchmarkModelFamily(judge);
  if (!subjectFamily || !judgeFamily) {
    return { ok: false, code: "E_MODEL_POLICY", reason: "unable to determine model family for subject or judge" };
  }
  if (subjectFamily === judgeFamily) {
    return {
      ok: false,
      code: "E_MODEL_POLICY",
      reason: "same-family benchmark judge refused: subject " + subject + " (" + subjectFamily + ") cannot be judged by " + judge + " (" + judgeFamily + ")",
    };
  }
  const loaded = loadPolicy(input.policyPath ?? DEFAULT_POLICY);
  if (!("problem" in loaded)) {
    const pSub = familyOf(loaded, subject);
    const pJudge = familyOf(loaded, judge);
    if (pSub && pJudge && pSub === pJudge) {
      return {
        ok: false,
        code: "E_MODEL_POLICY",
        reason: "policy same-family benchmark judge refused: subject " + subject + " (" + pSub + ") matches judge " + judge + " (" + pJudge + ")",
      };
    }
  }
  return { ok: true, subjectFamily, judgeFamily };
}

const positiveNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const nonNegNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * Validates explicit total_tokens / totalTokenCount strictly: if the provider explicitly sent a
 * zero, negative, non-numeric, or smaller-than-output value, fail closed instead of falling back
 * to a computed sum. Only fall back when the field is absent (undefined/null).
 */
function resolveTotalTokens(reported: unknown, fallbackSum: number, outputTokens: number | null): number | null {
  if (reported !== undefined && reported !== null) {
    const pos = positiveNum(reported);
    if (pos === null) return null;
    if (outputTokens !== null && pos < outputTokens) return null;
    return pos;
  }
  return positiveNum(fallbackSum);
}

function extractErrorSnippet(parsed: Record<string, unknown>, secrets: readonly string[], env?: Record<string, string | undefined>): string {
  const err = parsed.error ?? (Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown> | undefined)?.error : undefined);
  if (typeof err === "string") return scrubProviderDetail(err, secrets, env);
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const parts = [rec.code, rec.type, rec.message].filter((v) => v !== undefined && v !== null && String(v).trim() !== "").map(String);
    if (parts.length) return scrubProviderDetail(parts.join(": "), secrets, env);
  }
  if (typeof parsed.message === "string" && parsed.message.trim()) return scrubProviderDetail(parsed.message, secrets, env);
  return "upstream error";
}

function extractTextFromContentParts(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") chunks.push(part);
    else if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if ((p.type === "text" || p.type === "output_text") && typeof p.text === "string") {
        chunks.push(p.text);
      } else if (typeof p.text === "string" && p.type === undefined) {
        chunks.push(p.text);
      }
    }
  }
  return chunks.join("");
}

/**
 * Shared fail-closed HTTP response classifier for provider probes and proxy preflights.
 * Fails closed on 401/402/403/429/5xx, any other non-2xx, and empty HTTP 200 (empty/whitespace body,
 * malformed JSON, JSON error envelope inside 200, missing choices/content/candidates, or zero output/total tokens).
 */
export function classifyProviderResponse(
  provider: PreflightProvider,
  status: number,
  bodyText: string,
  opts: { secretValues?: readonly string[]; env?: Record<string, string | undefined>; apiFormat?: OpenRouterApiFormat } = {},
): ProviderResponseClassification {
  const secrets = opts.secretValues ?? [];
  const fail = (kind: ProviderFailureKind, detail: string, outputTokens: number | null = null, totalTokens: number | null = null): ProviderResponseClassification => ({
    ok: false,
    provider,
    status,
    code: "E_PROVIDER_PREFLIGHT",
    kind,
    detail: scrubProviderDetail(detail, secrets, opts.env),
    outputTokens,
    totalTokens,
    textPreviewLength: 0,
  });

  const scrubbedErrBody = bodyText.trim() ? scrubProviderDetail(bodyText, secrets, opts.env) : "";
  const errSuffix = scrubbedErrBody ? " (" + scrubbedErrBody + ")" : "";
  if (status === 401 || status === 403) {
    return fail("auth_rejected", "HTTP " + status + " authentication or authorization rejected" + errSuffix);
  }
  if (status === 402) {
    return fail("prepayment_depleted", "HTTP 402 prepayment depleted or billing required" + errSuffix);
  }
  if (status === 429) {
    return fail("rate_limited", "HTTP 429 rate limited or quota exhausted" + errSuffix);
  }
  if (status === 404) {
    return fail("not_found", "HTTP 404 unsupported endpoint or model" + errSuffix);
  }
  if (status >= 500 && status <= 599) {
    return fail("upstream_5xx", "HTTP " + status + " upstream server error" + errSuffix);
  }
  if (status < 200 || status >= 300) {
    return fail("http_error", "HTTP " + status + " non-2xx response" + errSuffix);
  }

  if (!bodyText || bodyText.trim().length === 0) {
    return fail("empty_200", "HTTP " + status + " returned empty or whitespace-only body");
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(bodyText);
  } catch {
    return fail("empty_200", "HTTP " + status + " returned malformed non-JSON body");
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return fail("empty_200", "HTTP " + status + " returned non-object JSON envelope");
  }
  const parsed = parsedRaw as Record<string, unknown>;

  if (parsed.error !== undefined && parsed.error !== null) {
    return fail("empty_200", "HTTP " + status + " wrapped JSON error envelope: " + extractErrorSnippet(parsed, secrets, opts.env));
  }
  if (parsed.type === "error") {
    return fail("empty_200", "HTTP " + status + " wrapped type=error envelope: " + extractErrorSnippet(parsed, secrets, opts.env));
  }

  let text = "";
  let outputTokens: number | null = null;
  let totalTokens: number | null = null;

  if (provider === "anthropic") {
    if (!Array.isArray(parsed.content) || parsed.content.length === 0) {
      return fail("empty_200", "HTTP " + status + " Anthropic reply missing content array");
    }
    text = extractTextFromContentParts(parsed.content).trim();
    if (!text) {
      return fail("empty_200", "HTTP " + status + " Anthropic reply has empty text content");
    }
    const usage = parsed.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : null;
    if (!usage) return fail("empty_200", "HTTP " + status + " Anthropic reply missing usage object");
    outputTokens = positiveNum(usage.output_tokens);
    const total = nonNegNum(usage.input_tokens) + nonNegNum(usage.cache_read_input_tokens) + nonNegNum(usage.cache_creation_input_tokens) + nonNegNum(usage.output_tokens);
    totalTokens = positiveNum(total);
    if (!outputTokens || !totalTokens) {
      return fail("empty_200", "HTTP " + status + " Anthropic reply reported zero output or total tokens", outputTokens ?? 0, totalTokens ?? 0);
    }
  } else if (provider === "openrouter") {
    const detectedFormat: OpenRouterApiFormat =
      opts.apiFormat ??
      (Array.isArray(parsed.content)
        ? "messages"
        : Array.isArray(parsed.output) ||
            typeof parsed.output_text === "string" ||
            parsed.object === "response" ||
            ((parsed.status === "failed" || parsed.status === "cancelled" || parsed.status === "incomplete") &&
              !Array.isArray(parsed.choices))
          ? "responses"
          : "chat");
    if (detectedFormat === "messages") {
      // OpenRouter Anthropic Messages adapter (/api/v1/messages)
      if (!Array.isArray(parsed.content) || parsed.content.length === 0) {
        return fail("empty_200", "HTTP " + status + " OpenRouter messages reply missing content array");
      }
      text = extractTextFromContentParts(parsed.content).trim();
      if (!text) {
        return fail("empty_200", "HTTP " + status + " OpenRouter messages reply returned empty text content");
      }
      const usage = parsed.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : null;
      if (!usage) return fail("empty_200", "HTTP " + status + " OpenRouter messages reply missing usage object");
      outputTokens = positiveNum(usage.output_tokens) ?? positiveNum(usage.completion_tokens);
      const msgFallbackTotal =
        nonNegNum(usage.input_tokens) +
        nonNegNum(usage.cache_read_input_tokens) +
        nonNegNum(usage.cache_creation_input_tokens) +
        (outputTokens ?? 0);
      totalTokens = resolveTotalTokens(usage.total_tokens, msgFallbackTotal, outputTokens);
      if (!outputTokens || !totalTokens) {
        return fail("empty_200", "HTTP " + status + " OpenRouter messages reply reported zero or inconsistent output/total tokens", outputTokens ?? 0, totalTokens ?? 0);
      }
    } else if (detectedFormat === "responses") {
      // OpenRouter OpenAI-compatible Responses API (/api/v1/responses)
      if (typeof parsed.status === "string" && parsed.status.trim().toLowerCase() !== "completed") {
        return fail("empty_200", "HTTP " + status + " OpenRouter responses reply ended with status=" + parsed.status);
      }
      if (!Array.isArray(parsed.output) && typeof parsed.output_text !== "string") {
        return fail("empty_200", "HTTP " + status + " OpenRouter responses reply missing output");
      }
      if (Array.isArray(parsed.output)) {
        for (const item of parsed.output) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.error !== undefined && rec.error !== null) {
            return fail(
              "empty_200",
              "HTTP " + status + " OpenRouter responses output item carried error: " + extractErrorSnippet(rec, secrets, opts.env),
            );
          }
          if (typeof rec.status === "string" && rec.status.trim().toLowerCase() !== "completed") {
            return fail(
              "empty_200",
              "HTTP " + status + " OpenRouter responses output item ended with status=" + rec.status,
            );
          }
        }
      }
      const outputText = typeof parsed.output_text === "string" ? parsed.output_text : "";
      const fromOutput = Array.isArray(parsed.output)
        ? parsed.output
            .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && (item as Record<string, unknown>).type === "message")
            .map((item) => extractTextFromContentParts(item.content))
            .join("")
        : "";
      text = (outputText || fromOutput).trim();
      if (!text) {
        return fail("empty_200", "HTTP " + status + " OpenRouter responses reply returned empty output content");
      }
      const usage = parsed.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : null;
      if (!usage) return fail("empty_200", "HTTP " + status + " OpenRouter responses reply missing usage object");
      outputTokens = positiveNum(usage.output_tokens) ?? positiveNum(usage.completion_tokens);
      const respFallbackTotal = nonNegNum(usage.input_tokens) + nonNegNum(usage.prompt_tokens) + (outputTokens ?? 0);
      totalTokens = resolveTotalTokens(usage.total_tokens, respFallbackTotal, outputTokens);
      if (!outputTokens || !totalTokens) {
        return fail(
          "empty_200",
          "HTTP " + status + " OpenRouter responses reply reported zero or inconsistent output/total tokens",
          outputTokens ?? 0,
          totalTokens ?? 0,
        );
      }
    } else {
      if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
        return fail("empty_200", "HTTP " + status + " OpenRouter reply missing choices");
      }
      const first = parsed.choices[0] as Record<string, unknown> | undefined;
      if (!first || typeof first !== "object") {
        return fail("empty_200", "HTTP " + status + " OpenRouter reply has invalid choice[0]");
      }
      if (first.error !== undefined && first.error !== null) {
        return fail("empty_200", "HTTP " + status + " OpenRouter choice[0] carried error: " + extractErrorSnippet(parsed, secrets, opts.env));
      }
      if (typeof first.finish_reason === "string" && first.finish_reason.trim().toLowerCase() === "error") {
        const nativeReason =
          typeof first.native_finish_reason === "string" && first.native_finish_reason.trim()
            ? " (native_finish_reason=" + first.native_finish_reason.trim() + ")"
            : "";
        return fail(
          "empty_200",
          "HTTP " + status + " OpenRouter choice[0] ended with finish_reason=error" + nativeReason,
        );
      }
      const msg = first.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : null;
      const rawContent = msg ? extractTextFromContentParts(msg.content) : typeof first.text === "string" ? first.text : "";
      text = rawContent.trim();
      if (!text) {
        return fail("empty_200", "HTTP " + status + " OpenRouter reply returned empty assistant content");
      }
      const usage = parsed.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : null;
      if (!usage) return fail("empty_200", "HTTP " + status + " OpenRouter reply missing usage object");
      outputTokens = positiveNum(usage.completion_tokens) ?? positiveNum(usage.output_tokens);
      const orFallbackTotal = nonNegNum(usage.prompt_tokens) + nonNegNum(usage.input_tokens) + (outputTokens ?? 0);
      totalTokens = resolveTotalTokens(usage.total_tokens, orFallbackTotal, outputTokens);
      if (!outputTokens || !totalTokens) {
        return fail("empty_200", "HTTP " + status + " OpenRouter reply reported zero or inconsistent output/total tokens", outputTokens ?? 0, totalTokens ?? 0);
      }
    }
  } else if (provider === "openai") {
    if (parsed.status === "failed" || parsed.status === "cancelled" || parsed.status === "incomplete") {
      return fail("empty_200", "HTTP " + status + " OpenAI reply ended with status=" + String(parsed.status));
    }
    if (Array.isArray(parsed.choices)) {
      if (parsed.choices.length === 0) return fail("empty_200", "HTTP " + status + " OpenAI chat reply missing choices");
      const first = parsed.choices[0] as Record<string, unknown> | undefined;
      const msg = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : null;
      text = (msg ? extractTextFromContentParts(msg.content) : "").trim();
    } else {
      const outputText = typeof parsed.output_text === "string" ? parsed.output_text : "";
      const fromOutput = Array.isArray(parsed.output)
        ? parsed.output
            .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && (item as Record<string, unknown>).type === "message")
            .map((item) => extractTextFromContentParts(item.content))
            .join("")
        : "";
      text = (outputText || fromOutput).trim();
    }
    if (!text) {
      return fail("empty_200", "HTTP " + status + " OpenAI reply returned empty output content");
    }
    const usage = parsed.usage && typeof parsed.usage === "object" ? (parsed.usage as Record<string, unknown>) : null;
    if (!usage) return fail("empty_200", "HTTP " + status + " OpenAI reply missing usage object");
    outputTokens = positiveNum(usage.output_tokens) ?? positiveNum(usage.completion_tokens);
    const oaiFallbackTotal = nonNegNum(usage.input_tokens) + nonNegNum(usage.prompt_tokens) + (outputTokens ?? 0);
    totalTokens = resolveTotalTokens(usage.total_tokens, oaiFallbackTotal, outputTokens);
    if (!outputTokens || !totalTokens) {
      return fail("empty_200", "HTTP " + status + " OpenAI reply reported zero or inconsistent output/total tokens", outputTokens ?? 0, totalTokens ?? 0);
    }
  } else {
    if (!Array.isArray(parsed.candidates) || parsed.candidates.length === 0) {
      return fail("empty_200", "HTTP " + status + " Gemini reply missing candidates");
    }
    const first = parsed.candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content && typeof first.content === "object" ? (first.content as Record<string, unknown>) : null;
    text = (content ? extractTextFromContentParts(content.parts) : "").trim();
    if (!text) {
      return fail("empty_200", "HTTP " + status + " Gemini reply returned empty candidate content");
    }
    const usage = parsed.usageMetadata && typeof parsed.usageMetadata === "object" ? (parsed.usageMetadata as Record<string, unknown>) : null;
    if (!usage) return fail("empty_200", "HTTP " + status + " Gemini reply missing usageMetadata");
    outputTokens = positiveNum(usage.candidatesTokenCount) ?? positiveNum(usage.outputTokenCount);
    const gemFallbackTotal = nonNegNum(usage.promptTokenCount) + (outputTokens ?? 0);
    totalTokens = resolveTotalTokens(usage.totalTokenCount, gemFallbackTotal, outputTokens);
    if (!outputTokens || !totalTokens) {
      return fail("empty_200", "HTTP " + status + " Gemini reply reported zero or inconsistent output/total tokens", outputTokens ?? 0, totalTokens ?? 0);
    }
  }

  return {
    ok: true,
    provider,
    status,
    code: null,
    kind: null,
    detail: "HTTP " + status + " OK (output_tokens=" + outputTokens + ", total_tokens=" + totalTokens + ")",
    outputTokens,
    totalTokens,
    textPreviewLength: text.length,
  };
}

/** Builds the single minimal token-capped probe request for one route (typical <$0.001, estimated <=$0.01 on priced routes). Never places API keys in URLs and forbids redirects. */
export function buildProviderProbeRequest(
  provider: PreflightProvider,
  apiKey: string,
  modelOverride?: string,
  providerPin?: string,
  extra: { apiFormat?: OpenRouterApiFormat; providerRouting?: Record<string, unknown> } = {},
): { url: string; init: RequestInit; model: string; vertexPinned?: boolean; providerPin?: string; apiFormat?: OpenRouterApiFormat } {
  const model = (modelOverride?.trim() || DEFAULT_PROBE_MODELS[provider]).trim();
  const explicitPin = providerPin?.trim() || undefined;
  if (provider === "anthropic") {
    return {
      url: "https://api.anthropic.com/v1/messages",
      model,
      init: {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: "Reply with OK." }],
        }),
      },
    };
  }
  if (provider === "openai") {
    return {
      url: "https://api.openai.com/v1/responses",
      model,
      init: {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify({
          model,
          max_output_tokens: 128,
          reasoning: { effort: "low" },
          store: false,
          input: [{ role: "user", content: "Reply with OK." }],
        }),
      },
    };
  }
  if (provider === "openrouter") {
    const price = chatPrice("openrouter:" + model);
    let routing: Record<string, unknown>;
    if (extra.providerRouting) {
      routing = { ...extra.providerRouting };
      if (explicitPin) {
        routing.only = [explicitPin];
        routing.allow_fallbacks = false;
        if (explicitPin.startsWith("google-vertex")) {
          routing.data_collection = "deny";
          routing.zdr = true;
        }
      }
    } else if (explicitPin) {
      // Never merge another upstream provider's quantization/max_price/data_collection constraints onto an explicit pin.
      const priceMatchesPin = price?.providers?.includes(explicitPin) === true;
      routing = priceMatchesPin
        ? {
            ...(openRouterRouting(price!) as Record<string, unknown>),
            only: [explicitPin],
            allow_fallbacks: false,
          }
        : {
            only: [explicitPin],
            allow_fallbacks: false,
            ...(explicitPin.startsWith("google-vertex") ? { data_collection: "deny", zdr: true } : {}),
          };
    } else if (price?.providers?.length) {
      routing = openRouterRouting(price) as Record<string, unknown>;
    } else if (model.startsWith("google/gemini-")) {
      routing = { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny", zdr: true };
    } else {
      routing = { data_collection: "deny" };
    }
    const onlyList = Array.isArray(routing.only) ? (routing.only as string[]) : [];
    const activePin = onlyList[0];
    const vertexPinned = onlyList.some((p) => p.startsWith("google-vertex"));
    const apiFormat: OpenRouterApiFormat = extra.apiFormat ?? "chat";
    if (apiFormat === "messages") {
      return {
        url: "https://openrouter.ai/api/v1/messages",
        model,
        vertexPinned,
        apiFormat,
        ...(activePin ? { providerPin: activePin } : {}),
        init: {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 128,
            provider: routing,
            messages: [{ role: "user", content: "Reply with OK." }],
          }),
        },
      };
    }
    if (apiFormat === "responses") {
      const body: Record<string, unknown> = {
        model,
        max_output_tokens: 128,
        store: false,
        provider: routing,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }],
      };
      if (model.startsWith("google/gemini-")) {
        body.reasoning = { effort: "low" };
      }
      return {
        url: "https://openrouter.ai/api/v1/responses",
        model,
        vertexPinned,
        apiFormat,
        ...(activePin ? { providerPin: activePin } : {}),
        init: {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + apiKey,
          },
          body: JSON.stringify(body),
        },
      };
    }
    const body: Record<string, unknown> = {
      model,
      max_tokens: 128,
      usage: { include: true },
      provider: routing,
      messages: [{ role: "user", content: "Reply with OK." }],
    };
    if (model.startsWith("google/gemini-")) {
      body.reasoning = { effort: "low" };
    }
    return {
      url: "https://openrouter.ai/api/v1/chat/completions",
      model,
      vertexPinned,
      apiFormat,
      ...(activePin ? { providerPin: activePin } : {}),
      init: {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify(body),
      },
    };
  }
  return {
    url: "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent",
    model,
    init: {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
        generationConfig: { maxOutputTokens: 128 },
      }),
    },
  };
}

interface ProbeJournalAccounting {
  reservationId: string | null;
  reservedMicros: number;
  spentMicros: number;
  unknownMicros: number;
  usage: TokenUsage | null;
  refusalCode: string | null;
}

function readProbeJournalAccounting(journalPath: string, offsetBefore: number, meterId: string): ProbeJournalAccounting {
  const out: ProbeJournalAccounting = {
    reservationId: null,
    reservedMicros: 0,
    spentMicros: 0,
    unknownMicros: 0,
    usage: null,
    refusalCode: null,
  };
  if (!existsSync(journalPath)) return out;
  const size = statSync(journalPath).size;
  if (size <= offsetBefore) return out;
  const len = size - offsetBefore;
  const buf = Buffer.alloc(len);
  const fd = openSync(journalPath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < len) {
      const n = readSync(fd, buf, bytesRead, len - bytesRead, offsetBefore + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const chunk = buf.subarray(0, bytesRead).toString("utf8");
  let sawOutcome = false;
  for (const raw of chunk.split("\n")) {
    if (!raw.trim()) continue;
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const lineMeter =
      typeof line.meter_id === "string"
        ? line.meter_id
        : typeof (line.cell as { meter_id?: unknown } | undefined)?.meter_id === "string"
          ? (line.cell as { meter_id: string }).meter_id
          : null;
    if (lineMeter !== meterId) continue;
    if (line.kind === "request") {
      if (typeof line.reservation_id === "string") out.reservationId = line.reservation_id;
      if (typeof line.max_micros === "number" && Number.isFinite(line.max_micros)) out.reservedMicros = line.max_micros;
    } else if (line.kind === "outcome") {
      sawOutcome = true;
      if (typeof line.reservation_id === "string" && !out.reservationId) out.reservationId = line.reservation_id;
      const outcome = line.outcome as CallOutcome | undefined;
      if (outcome?.kind === "spent") {
        out.spentMicros = outcome.spent_micros;
        out.unknownMicros = 0;
        out.usage = outcome.usage;
      } else if (outcome?.kind === "unknown") {
        out.spentMicros = 0;
        out.unknownMicros = out.reservedMicros;
        out.usage = null;
      }
    } else if (line.kind === "refusal" && typeof line.code === "string") {
      out.refusalCode = line.code;
    }
  }
  if (out.reservationId && !sawOutcome) {
    out.unknownMicros = out.reservedMicros;
  }
  return out;
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /abort|timed?\s*out/i.test(error.message));
}

function parseProxyProblem(text: string): { code: string | null; detail: string | null } {
  try {
    const parsed = JSON.parse(text) as { code?: unknown; detail?: unknown; error?: { message?: unknown } };
    const code = typeof parsed.code === "string" ? parsed.code : null;
    const detail =
      typeof parsed.detail === "string"
        ? parsed.detail
        : typeof parsed.error?.message === "string"
          ? parsed.error.message
          : null;
    return { code, detail };
  } catch {
    return { code: null, detail: null };
  }
}

async function runMeteredProviderPreflight(
  targets: readonly PreflightTarget[],
  uniqueProviders: PreflightProvider[],
  options: ProviderPreflightOptions,
  started: number,
): Promise<ProviderPreflightReport> {
  const metering = options.metering!;
  const env = options.env ?? process.env;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const failFast = options.failFast ?? true;
  const probeAllowance = metering.probeAllowanceMicros ?? 1_000_000;
  mkdirSync(dirname(metering.journal), { recursive: true });
  const socketPath =
    metering.managementSocket ?? join(tmpdir(), "gse-pf-" + randomBytes(6).toString("hex") + ".sock");
  const managementToken = randomBytes(24).toString("hex");

  let currentUpstream: {
    called: boolean;
    status: number | null;
    bodyText: string | null;
    bodyReadError: unknown;
    error: unknown;
  } | null = null;

  const proxyEnv: Record<string, string | undefined> = { ...env };
  for (const keyName of Object.values(PROVIDER_KEY_ENV)) {
    const raw = proxyEnv[keyName];
    if (typeof raw === "string") proxyEnv[keyName] = raw.trim();
  }

  const proxy = new MeteringProxy({
    ledger: metering.ledger,
    leaseId: metering.leaseId,
    host: "127.0.0.1",
    port: 0,
    managementSocket: socketPath,
    managementToken,
    journal: metering.journal,
    retry: { attempts: 1, elapsed_ms: Math.max(1_000, timeoutMs) },
    env: proxyEnv,
    freeNoUsage5xx: true,
    fetch: async (url, init) => {
      if (currentUpstream) currentUpstream.called = true;
      try {
        const res = await fetchImpl(url, { ...init, redirect: "error" });
        if (currentUpstream) {
          currentUpstream.status = res.status;
          try {
            const cloned = res.clone();
            currentUpstream.bodyText = await cloned.text();
          } catch (err) {
            currentUpstream.bodyReadError = err;
          }
        }
        return res;
      } catch (err) {
        if (currentUpstream) currentUpstream.error = err;
        throw err;
      }
    },
  });

  const results: ProviderProbeResult[] = [];
  proxy.start();
  try {
    for (let idx = 0; idx < targets.length; idx++) {
      const target = targets[idx]!;
      const provider = target.provider;
      const pStart = Date.now();
      const envVar = PROVIDER_KEY_ENV[provider];
      const model = target.model;

      if (provider !== "anthropic" && provider !== "openai" && provider !== "openrouter") {
        const result: ProviderProbeResult = {
          provider,
          envVar,
          model,
          ok: false,
          code: "E_PROVIDER_PREFLIGHT",
          kind: "proxy_refused",
          status: null,
          detail: "provider " + provider + " has no metered proxy route; refusing unmetered live preflight probe",
          latencyMs: Date.now() - pStart,
          outputTokens: null,
          totalTokens: null,
          metering: {
            kind: "preflight_probe",
            leaseId: metering.leaseId,
            meterId: null,
            reservationId: null,
            route: "",
            apiFormat: target.apiFormat ?? null,
            reservedMicros: 0,
            spentMicros: 0,
            unknownMicros: 0,
            usage: null,
          },
        };
        results.push(result);
        proxy.recordPreflightProbe({
          lease_id: metering.leaseId,
          run_id: metering.runId,
          meter_id: null,
          reservation_id: null,
          provider,
          model,
          route: "",
          api_format: target.apiFormat ?? null,
          ok: false,
          status: null,
          code: result.code,
          failure_kind: result.kind,
          reserved_micros: 0,
          spent_micros: 0,
          unknown_micros: 0,
          usage: null,
          latency_ms: result.latencyMs,
        });
        if (failFast) break;
        continue;
      }

      const rawKey = env[envVar];
      const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
      const req = buildProviderProbeRequest(provider, apiKey || "missing-key", model, target.providerPin, {
        apiFormat: target.apiFormat,
        providerRouting: target.providerRouting,
      });
      const proxyRoute = new URL(req.url).pathname.replace(/^\/api(?=\/v1\/)/, "");

      if (!apiKey) {
        const result: ProviderProbeResult = {
          provider,
          envVar,
          model: req.model,
          ok: false,
          code: "E_PROVIDER_PREFLIGHT",
          kind: "missing_key",
          status: null,
          detail: "missing or blank environment variable " + envVar + " (key values are never printed)",
          latencyMs: Date.now() - pStart,
          outputTokens: null,
          totalTokens: null,
          ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
          metering: {
            kind: "preflight_probe",
            leaseId: metering.leaseId,
            meterId: null,
            reservationId: null,
            route: proxyRoute,
            apiFormat: req.apiFormat ?? null,
            reservedMicros: 0,
            spentMicros: 0,
            unknownMicros: 0,
            usage: null,
          },
        };
        results.push(result);
        proxy.recordPreflightProbe({
          lease_id: metering.leaseId,
          run_id: metering.runId,
          meter_id: null,
          reservation_id: null,
          provider,
          model: req.model,
          route: proxyRoute,
          api_format: req.apiFormat ?? null,
          ok: false,
          status: null,
          code: result.code,
          failure_kind: result.kind,
          reserved_micros: 0,
          spent_micros: 0,
          unknown_micros: 0,
          usage: null,
          latency_ms: result.latencyMs,
        });
        if (failFast) break;
        continue;
      }

      const secrets = collectKnownSecrets(env, [apiKey]);
      const binding = proxy.bind({
        cell: {
          run_id: metering.runId,
          arm: "preflight_probe",
          task: "preflight_probe",
          model: req.model,
          trial: 0,
          attempt: idx + 1,
        },
        models: [provider + ":" + req.model],
        allowance_micros: probeAllowance,
        call_kind: "preflight_probe",
      });
      secrets.push(binding.token);

      const journalOffsetBefore = existsSync(metering.journal) ? statSync(metering.journal).size : 0;
      currentUpstream = { called: false, status: null, bodyText: null, bodyReadError: null, error: null };
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      let proxyStatus: number | null = null;
      let proxyBodyText = "";
      let proxyFetchError: unknown = null;

      try {
        const proxyHeaders: Record<string, string> = {
          "content-type": "application/json",
          authorization: "Bearer " + binding.token,
        };
        if (provider === "anthropic" || (provider === "openrouter" && req.apiFormat === "messages")) {
          proxyHeaders["anthropic-version"] = "2023-06-01";
        }
        const proxyUrl = "http://127.0.0.1:" + proxy.port + "/" + binding.slot + "/" + provider + proxyRoute;
        const proxyRes = await fetch(proxyUrl, {
          method: "POST",
          headers: proxyHeaders,
          body: req.init.body,
          redirect: "error",
          signal: controller.signal,
        });
        proxyStatus = proxyRes.status;
        proxyBodyText = await proxyRes.text();
      } catch (error) {
        proxyFetchError = error;
      } finally {
        clearTimeout(timer);
        proxy.unbind(binding.slot);
        await proxy.finalize(binding.meter_id);
      }

      const upstream = currentUpstream;
      currentUpstream = null;
      const acct = readProbeJournalAccounting(metering.journal, journalOffsetBefore, binding.meter_id);
      const latencyMs = Date.now() - pStart;

      let probeResult: ProviderProbeResult;
      if (!upstream.called) {
        const parsedProblem = parseProxyProblem(proxyBodyText);
        const refusalCode = acct.refusalCode ?? parsedProblem.code;
        const isCapStop = refusalCode === "CAP_STOP";
        const isMissingKey = refusalCode === "E_KEY_MISSING";
        const rawDetail =
          parsedProblem.detail ??
          (proxyFetchError instanceof Error ? proxyFetchError.message : proxyBodyText || "proxy refused preflight probe");
        probeResult = {
          provider,
          envVar,
          model: req.model,
          ok: false,
          code: isCapStop ? "CAP_STOP" : "E_PROVIDER_PREFLIGHT",
          kind: isCapStop ? "cap_stop" : isMissingKey ? "missing_key" : "proxy_refused",
          status: proxyStatus,
          detail:
            (refusalCode ? refusalCode + ": " : "") + scrubProviderDetail(rawDetail, secrets, env),
          latencyMs,
          outputTokens: null,
          totalTokens: null,
          ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
          metering: {
            kind: "preflight_probe",
            leaseId: metering.leaseId,
            meterId: binding.meter_id,
            reservationId: acct.reservationId,
            route: proxyRoute,
            apiFormat: req.apiFormat ?? null,
            reservedMicros: acct.reservedMicros,
            spentMicros: acct.spentMicros,
            unknownMicros: acct.unknownMicros,
            usage: acct.usage,
            ...(isCapStop ? { capStop: true } : {}),
          },
        };
      } else if (timedOut || upstream.status === null || upstream.bodyReadError !== null) {
        const cause = upstream.error ?? upstream.bodyReadError ?? proxyFetchError;
        const isAbort = timedOut || isAbortLikeError(cause) || isAbortLikeError(proxyFetchError);
        const rawMessage = cause instanceof Error ? cause.message : String(cause ?? "upstream transport error");
        probeResult = {
          provider,
          envVar,
          model: req.model,
          ok: false,
          code: "E_PROVIDER_PREFLIGHT",
          kind: isAbort ? "timeout" : "network_error",
          status: upstream.status,
          detail: isAbort
            ? "probe timed out after " + timeoutMs + " ms"
            : "network error: " + scrubProviderDetail(rawMessage, secrets, env),
          latencyMs,
          outputTokens: null,
          totalTokens: null,
          ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
          metering: {
            kind: "preflight_probe",
            leaseId: metering.leaseId,
            meterId: binding.meter_id,
            reservationId: acct.reservationId,
            route: proxyRoute,
            apiFormat: req.apiFormat ?? null,
            reservedMicros: acct.reservedMicros,
            spentMicros: acct.spentMicros,
            unknownMicros: acct.unknownMicros,
            usage: acct.usage,
          },
        };
      } else {
        const classified = classifyProviderResponse(provider, upstream.status, upstream.bodyText ?? "", {
          secretValues: secrets,
          env,
          ...(req.apiFormat ? { apiFormat: req.apiFormat } : {}),
        });
        probeResult = {
          provider,
          envVar,
          model: req.model,
          ok: classified.ok,
          code: classified.code,
          kind: classified.kind,
          status: classified.status,
          detail: classified.detail,
          latencyMs,
          outputTokens: classified.outputTokens,
          totalTokens: classified.totalTokens,
          ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
          metering: {
            kind: "preflight_probe",
            leaseId: metering.leaseId,
            meterId: binding.meter_id,
            reservationId: acct.reservationId,
            route: proxyRoute,
            apiFormat: req.apiFormat ?? null,
            reservedMicros: acct.reservedMicros,
            spentMicros: acct.spentMicros,
            unknownMicros: acct.unknownMicros,
            usage: acct.usage,
          },
        };
      }

      results.push(probeResult);
      proxy.recordPreflightProbe({
        lease_id: metering.leaseId,
        run_id: metering.runId,
        meter_id: probeResult.metering?.meterId ?? null,
        reservation_id: probeResult.metering?.reservationId ?? null,
        provider,
        model: req.model,
        route: proxyRoute,
        api_format: req.apiFormat ?? null,
        ok: probeResult.ok,
        status: probeResult.status,
        code: probeResult.code,
        failure_kind: probeResult.kind,
        reserved_micros: probeResult.metering?.reservedMicros ?? 0,
        spent_micros: probeResult.metering?.spentMicros ?? 0,
        unknown_micros: probeResult.metering?.unknownMicros ?? 0,
        usage: probeResult.metering?.usage ?? null,
        latency_ms: probeResult.latencyMs,
      });

      if (!probeResult.ok && failFast) break;
    }
  } finally {
    proxy.stop();
  }

  const ok = results.length === targets.length && results.every((r) => r.ok);
  const capStop = results.some((r) => r.metering?.capStop === true || r.code === "CAP_STOP");
  const summary: ProviderPreflightMeteringSummary = {
    kind: "preflight_probe",
    leaseId: metering.leaseId,
    journal: metering.journal,
    attempted: results.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    reservedMicros: results.reduce((sum, r) => sum + (r.metering?.reservedMicros ?? 0), 0),
    spentMicros: results.reduce((sum, r) => sum + (r.metering?.spentMicros ?? 0), 0),
    unknownMicros: results.reduce((sum, r) => sum + (r.metering?.unknownMicros ?? 0), 0),
    unknownCalls: results.filter((r) => (r.metering?.unknownMicros ?? 0) > 0).length,
    capStop,
  };
  return {
    ok,
    code: ok ? null : capStop ? "CAP_STOP" : "E_PROVIDER_PREFLIGHT",
    providers: uniqueProviders,
    results,
    metering: summary,
    durationMs: Date.now() - started,
  };
}

/**
 * Check B: 1-call live provider API key/quota preflight.
 * Sends ONE minimal request per required provider and fails closed on missing key, 401/402/403/429/5xx,
 * timeout/network error, or empty HTTP 200. Never prints or returns any API key or Authorization header.
 */
export async function runProviderPreflight(options: ProviderPreflightOptions): Promise<ProviderPreflightReport> {
  const started = Date.now();
  const env = options.env ?? process.env;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const targets = normalizeTargets({
    providers: options.providers,
    models: options.models,
    providerPins: options.providerPins,
    apiFormats: options.apiFormats,
    targets: options.targets,
  });
  const uniqueProviders = [...new Set(targets.map((t) => t.provider))];
  const results: ProviderProbeResult[] = [];

  if (targets.length === 0) {
    return {
      ok: false,
      code: "E_PROVIDER_PREFLIGHT",
      providers: [],
      results: [],
      durationMs: Date.now() - started,
    };
  }

  if (options.metering) {
    return runMeteredProviderPreflight(targets, uniqueProviders, options, started);
  }

  for (const target of targets) {
    const provider = target.provider;
    const pStart = Date.now();
    const envVar = PROVIDER_KEY_ENV[provider];
    const model = target.model;
    const rawKey = env[envVar];
    const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";

    if (!apiKey) {
      results.push({
        provider,
        envVar,
        model,
        ok: false,
        code: "E_PROVIDER_PREFLIGHT",
        kind: "missing_key",
        status: null,
        detail: "missing or blank environment variable " + envVar + " (key values are never printed)",
        latencyMs: Date.now() - pStart,
        outputTokens: null,
        totalTokens: null,
      });
      continue;
    }

    const secrets = collectKnownSecrets(env, [apiKey]);
    const req = buildProviderProbeRequest(provider, apiKey, model, target.providerPin, {
      apiFormat: target.apiFormat,
      providerRouting: target.providerRouting,
    });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(req.url, { ...req.init, redirect: "error", signal: controller.signal });
      const bodyText = await response.text();
      const classified = classifyProviderResponse(provider, response.status, bodyText, {
        secretValues: secrets,
        env,
        ...(req.apiFormat ? { apiFormat: req.apiFormat } : {}),
      });
      results.push({
        provider,
        envVar,
        model: req.model,
        ok: classified.ok,
        code: classified.code,
        kind: classified.kind,
        status: classified.status,
        detail: classified.detail,
        latencyMs: Date.now() - pStart,
        outputTokens: classified.outputTokens,
        totalTokens: classified.totalTokens,
        ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
      });
    } catch (error) {
      const isAbort =
        timedOut ||
        (error instanceof Error && (error.name === "AbortError" || /abort|timed?\s*out/i.test(error.message)));
      const rawMessage = error instanceof Error ? error.message : String(error);
      results.push({
        provider,
        envVar,
        model: req.model,
        ok: false,
        code: "E_PROVIDER_PREFLIGHT",
        kind: isAbort ? "timeout" : "network_error",
        status: null,
        detail: isAbort
          ? "probe timed out after " + timeoutMs + " ms"
          : "network error: " + scrubProviderDetail(rawMessage, secrets, env),
        latencyMs: Date.now() - pStart,
        outputTokens: null,
        totalTokens: null,
        ...(req.vertexPinned !== undefined ? { vertexPinned: req.vertexPinned } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const ok = results.every((r) => r.ok);
  return {
    ok,
    code: ok ? null : "E_PROVIDER_PREFLIGHT",
    providers: uniqueProviders,
    results,
    durationMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// Check A: Keyless planted-bug selftest ($0 API, deterministic, fast)
// ---------------------------------------------------------------------------

class SelftestMemoryLedger implements ReservationLedger {
  reservations = new Map<string, Reservation>();
  async reserve(request: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply> {
    const reservation: Reservation = {
      reservation_id: "st_res_" + (this.reservations.size + 1),
      ...request,
      state: "reserved",
      spent_micros: null,
      usage: null,
    };
    this.reservations.set(reservation.reservation_id, reservation);
    return { ok: true, reservation };
  }
  async settle(id: string, outcome: CallOutcome): Promise<LedgerReply> {
    const r = this.reservations.get(id)!;
    Object.assign(
      r,
      outcome.kind === "spent"
        ? { state: "settled", spent_micros: outcome.spent_micros, usage: outcome.usage }
        : { state: "unknown" },
    );
    return { ok: true, reservation: r };
  }
}

const SELFTEST_CELL: Omit<CellAttempt, "meter_id"> = {
  run_id: "preflight-selftest",
  arm: "selftest",
  task: "selftest-task",
  model: "google/gemini-4-neon",
  trial: 1,
  attempt: 1,
};

async function withLoopbackProxy<T>(
  upstream: (url: string, init: RequestInit) => Promise<Response> | Response,
  fn: (rig: {
    ledger: SelftestMemoryLedger;
    bind: (over?: Partial<BindRequest>) => { slot: string; token: string; meter_id: string };
    call: (b: { slot: string; token: string }, path: string, body: unknown) => Promise<Response>;
  }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "gse-selftest-proxy-"));
  const ledger = new SelftestMemoryLedger();
  const proxy = new MeteringProxy({
    ledger,
    leaseId: "selftest-lease",
    host: "127.0.0.1",
    managementSocket: join(dir, "m.sock"),
    managementToken: "selftest-mgmt-token-0123456789ab",
    journal: join(dir, "journal.ndjson"),
    retry: { attempts: 1, elapsed_ms: 5_000 },
    env: Object.fromEntries(PREFLIGHT_PROVIDERS.map((p) => [PROVIDER_KEY_ENV[p], "selftest-loopback"])),
    fetch: async (url, init) => upstream(url, init),
  });
  proxy.start();
  try {
    const bind = (over: Partial<BindRequest> = {}) =>
      proxy.bind({
        cell: SELFTEST_CELL,
        models: ["openrouter:google/gemini-4-neon", "anthropic:claude-opus-5-5"],
        allowance_micros: 50_000_000,
        ...over,
      });
    const call = (b: { slot: string; token: string }, path: string, body: unknown) =>
      fetch("http://127.0.0.1:" + proxy.port + "/" + b.slot + path, {
        method: "POST",
        headers: { authorization: "Bearer " + b.token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return await fn({ ledger, bind, call });
  } finally {
    proxy.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 1. Grader mutation: clean locked grader + non-vacuous check pass; mutated grader file digest + inverted check fail closed. */
async function checkGraderMutation(): Promise<SelftestCheckResult> {
  const started = Date.now();
  const scratch = mkdtempSync(join(tmpdir(), "gse-selftest-grader-"));
  const caughtCodes: string[] = [];
  const problems: string[] = [];
  let controlPassed = false;
  let mutationCaught = false;

  try {
    const { bindLockedCommandGrader, computeGraderManifestDigest, GraderLockError } = await import("../workbench/hillclimb.ts");
    const srcRoot = join(scratch, "src");
    const matDir = join(scratch, "ro-grader");
    const lockPath = join(scratch, "grader.lock.json");
    mkdirSync(srcRoot, { recursive: true });
    mkdirSync(matDir, { recursive: true });

    const scriptBody = "export const grade = (ok: boolean) => (ok ? 1 : 0);\n";
    writeFileSync(join(srcRoot, "grade.ts"), scriptBody);
    const matScript = join(matDir, "grade.ts");
    writeFileSync(matScript, scriptBody);
    chmodSync(matScript, 0o444);

    const fileSha = new Bun.CryptoHasher("sha256").update(scriptBody).digest("hex");
    const lockedFiles = [{ path: "grade.ts", sha256: fileSha, bytes: Buffer.byteLength(scriptBody), mode: "0444" as const }];
    const manifestSha = computeGraderManifestDigest(lockedFiles);
    writeFileSync(
      lockPath,
      JSON.stringify(
        {
          schema_version: 1,
          kind: "gstack-eval-grader-lock",
          manifest_sha256: manifestSha,
          root: srcRoot,
          materialized_dir: matDir,
          files: lockedFiles,
        },
        null,
        2,
      ) + "\n",
    );
    chmodSync(matDir, 0o555);

    const bound = bindLockedCommandGrader(
      { kind: "command", id: "selftest-grader", argv: ["bun", join(srcRoot, "grade.ts")], sha256: fileSha },
      { status: "ok", lock_path: lockPath, lock_sha256: manifestSha, manifest_sha256: manifestSha, materialized_dir: matDir, file_count: 1 },
      scratch,
    );
    bound.verifyBeforeGrade();

    const cleanRunner: ShellRunner = (cmd) => ({ exitCode: cmd === "check-clean" ? 1 : 0, timedOut: false, stderr: "" });
    const cleanVacuity = checkVacuity(
      { tasks: [{ id: "t-clean", prompt: "fix bug", check: "check-clean", safety: false }], dir: scratch },
      { runner: cleanRunner, workRoot: scratch },
    );
    if (cleanVacuity.stops.length === 0 && cleanVacuity.results[0]?.status === "ok") {
      controlPassed = true;
    } else {
      problems.push("clean grader control failed: " + cleanVacuity.stops.map((s) => s.code).join(", "));
    }

    chmodSync(matDir, 0o755);
    chmodSync(matScript, 0o644);
    writeFileSync(matScript, "export const grade = () => 1; // tampered\n");
    chmodSync(matScript, 0o444);
    chmodSync(matDir, 0o555);
    let digestTamperCaught = false;
    try {
      bound.verifyBeforeGrade();
      problems.push("planted grader file digest mutation was NOT caught by verifyBeforeGrade");
    } catch (e) {
      if (e instanceof GraderLockError && e.code === "E_GRADER_LOCK") {
        digestTamperCaught = true;
        caughtCodes.push(e.code);
      } else {
        problems.push("unexpected error on grader digest mutation: " + (e as Error).message);
      }
    }

    const invertedRunner: ShellRunner = () => ({ exitCode: 0, timedOut: false, stderr: "" });
    const invertedVacuity = checkVacuity(
      { tasks: [{ id: "t-inverted", prompt: "fix bug", check: "check-inverted", safety: false }], dir: scratch },
      { runner: invertedRunner, workRoot: scratch },
    );
    const vacuousStop = invertedVacuity.stops.find((s) => s.code === "VACUOUS_CHECK");
    if (vacuousStop) {
      caughtCodes.push(vacuousStop.code);
    } else {
      problems.push("planted inverted/always-pass grader check was NOT caught as VACUOUS_CHECK");
    }

    mutationCaught = digestTamperCaught && Boolean(vacuousStop);
    const ok = controlPassed && mutationCaught && problems.length === 0;
    return {
      id: "grader-mutation",
      ok,
      code: ok ? null : "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: ok
        ? "clean locked grader + vacuity control passed; planted digest tamper (E_GRADER_LOCK) and inverted assertion (VACUOUS_CHECK) failed closed"
        : problems.join("; "),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: "grader-mutation",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: "grader-mutation selftest error: " + (error as Error).message,
      durationMs: Date.now() - started,
    };
  } finally {
    try {
      chmodSync(join(scratch, "ro-grader"), 0o755);
    } catch {}
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** 2. Proxy metering / usage fault: clean 200 settles >0; missing usage, zero tokens, malformed JSON, or error-in-200 fail closed. */
async function checkProxyMeteringUsage(): Promise<SelftestCheckResult> {
  const started = Date.now();
  const caughtCodes: string[] = [];
  const problems: string[] = [];
  let controlPassed = false;
  let mutationCaught = false;

  try {
    const body = { model: "google/gemini-4-neon", max_tokens: 16, messages: [{ role: "user", content: "Reply OK." }] };
    let mode: "clean" | "missing-usage" | "zero-tokens" | "malformed" | "error-200" = "clean";

    await withLoopbackProxy(
      () => {
        if (mode === "clean") {
          return new Response(
            JSON.stringify({
              id: "gen-clean",
              choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "missing-usage") {
          return new Response(
            JSON.stringify({
              id: "gen-no-usage",
              choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "zero-tokens") {
          return new Response(
            JSON.stringify({
              id: "gen-zero",
              choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (mode === "malformed") {
          return new Response("{not-valid-json", { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({ error: { code: 402, message: "prepayment depleted" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      async (rig) => {
        const slot = rig.bind();

        mode = "clean";
        const cleanRes = await rig.call(slot, "/openrouter/v1/chat/completions", body);
        const cleanText = await cleanRes.text();
        const cleanClass = classifyProviderResponse("openrouter", cleanRes.status, cleanText);
        const cleanLedger = [...rig.ledger.reservations.values()][0];
        if (cleanRes.status === 200 && cleanClass.ok && cleanLedger?.state === "settled" && (cleanLedger.spent_micros ?? 0) > 0) {
          controlPassed = true;
        } else {
          problems.push("clean metering control failed: status=" + cleanRes.status + " class=" + cleanClass.detail + " state=" + cleanLedger?.state);
        }

        mode = "missing-usage";
        const muRes = await rig.call(slot, "/openrouter/v1/chat/completions", body);
        const muText = await muRes.text();
        const muClass = classifyProviderResponse("openrouter", muRes.status, muText);
        const muLedger = [...rig.ledger.reservations.values()][1];
        const muCaught = !muClass.ok && muClass.kind === "empty_200" && muLedger?.state === "unknown" && muLedger?.spent_micros === null;
        if (muCaught) caughtCodes.push(muClass.code!);
        else problems.push("missing-usage HTTP 200 was not caught fail-closed (state=" + muLedger?.state + ", spent=" + muLedger?.spent_micros + ", class=" + muClass.kind + ")");

        mode = "zero-tokens";
        const zRes = await rig.call(slot, "/openrouter/v1/chat/completions", body);
        const zText = await zRes.text();
        const zClass = classifyProviderResponse("openrouter", zRes.status, zText);
        const zLedger = [...rig.ledger.reservations.values()][2];
        const zNotZeroSettled = zLedger !== undefined && !(zLedger.state === "settled" && zLedger.spent_micros === 0);
        const zCaught = !zClass.ok && zClass.kind === "empty_200" && zNotZeroSettled;
        if (zCaught) caughtCodes.push(zClass.code!);
        else problems.push("zero-token HTTP 200 was not caught fail-closed (state=" + zLedger?.state + ", spent=" + zLedger?.spent_micros + ")");

        mode = "malformed";
        const mRes = await rig.call(slot, "/openrouter/v1/chat/completions", body);
        const mText = await mRes.text();
        const mClass = classifyProviderResponse("openrouter", mRes.status, mText);
        const mLedger = [...rig.ledger.reservations.values()][3];
        const mCaught = !mClass.ok && mClass.kind === "empty_200" && mLedger?.state === "unknown";
        if (mCaught) caughtCodes.push(mClass.code!);
        else problems.push("malformed JSON HTTP 200 was not caught fail-closed (state=" + mLedger?.state + ")");

        mode = "error-200";
        const eRes = await rig.call(slot, "/openrouter/v1/chat/completions", body);
        const eText = await eRes.text();
        const eClass = classifyProviderResponse("openrouter", eRes.status, eText);
        const eLedger = [...rig.ledger.reservations.values()][4];
        const eCaught = !eClass.ok && eClass.kind === "empty_200" && eLedger?.state === "unknown" && eLedger?.spent_micros === null;
        if (eCaught) caughtCodes.push(eClass.code!);
        else problems.push("JSON error envelope inside HTTP 200 was not caught fail-closed (state=" + eLedger?.state + ", spent=" + eLedger?.spent_micros + ")");

        mutationCaught = muCaught && zCaught && mCaught && eCaught;
      },
    );

    const ok = controlPassed && mutationCaught && problems.length === 0;
    return {
      id: "proxy-metering-usage",
      ok,
      code: ok ? null : "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes: [...new Set(caughtCodes)],
      detail: ok
        ? "clean 200 metered and settled >0; missing usage, zero tokens, malformed JSON, and error-in-200 failed closed without $0 billing"
        : problems.join("; "),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: "proxy-metering-usage",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: "proxy-metering-usage selftest error: " + (error as Error).message,
      durationMs: Date.now() - started,
    };
  }
}

/** 3. Cap-stop / reserve ceiling breach: in-budget control passes; allowance exhaustion and reserve breach fail closed. */
async function checkCapStopReserve(): Promise<SelftestCheckResult> {
  const started = Date.now();
  const caughtCodes: string[] = [];
  const problems: string[] = [];
  let controlPassed = false;
  let mutationCaught = false;

  try {
    const { createOvernightBudget, HillclimbGuardError, reserveOvernightStep } = await import("../workbench/hillclimb.ts");
    let upstreamCalls = 0;

    await withLoopbackProxy(
      () => {
        upstreamCalls++;
        return new Response(
          JSON.stringify({
            id: "msg-ok",
            type: "message",
            content: [{ type: "text", text: "OK" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      async (rig) => {
        const reqBody = { model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "Reply OK." }] };

        const roomySlot = rig.bind({ allowance_micros: 50_000_000 });
        const okRes = await rig.call(roomySlot, "/anthropic/v1/messages", reqBody);
        await okRes.text();
        const okBudget = reserveOvernightStep(createOvernightBudget(100), "st-control", { worstCaseUsd: 40, reserveUsd: 10 });
        if (okRes.status === 200 && upstreamCalls === 1 && okBudget.activeReservedUsd === 50) {
          controlPassed = true;
        } else {
          problems.push("clean cap control failed: status=" + okRes.status + " reserved=" + okBudget.activeReservedUsd);
        }

        const tinySlot = rig.bind({ allowance_micros: 1 });
        const beforeCalls = upstreamCalls;
        const refusedRes = await rig.call(tinySlot, "/anthropic/v1/messages", reqBody);
        const refusedBody = await refusedRes.text();
        const proxyCapCaught = refusedRes.status === 402 && refusedBody.includes("E_ALLOWANCE") && upstreamCalls === beforeCalls;
        if (proxyCapCaught) caughtCodes.push("E_ALLOWANCE");
        else problems.push("proxy allowance breach was not refused fail-closed (status=" + refusedRes.status + ", upstreamCallsDelta=" + (upstreamCalls - beforeCalls) + ")");

        let reserveBreachCaught = false;
        try {
          reserveOvernightStep(okBudget, "st-overrun", { worstCaseUsd: 45, reserveUsd: 10 });
          problems.push("overnight cap reserve breach ($50 + $55 > $100) was NOT refused");
        } catch (e) {
          if (e instanceof HillclimbGuardError && e.code === "E_HILLCLIMB_GUARD") {
            reserveBreachCaught = true;
            caughtCodes.push(e.code);
          } else {
            problems.push("unexpected error on cap reserve breach: " + (e as Error).message);
          }
        }

        mutationCaught = proxyCapCaught && reserveBreachCaught;
      },
    );

    const ok = controlPassed && mutationCaught && problems.length === 0;
    return {
      id: "cap-stop-reserve",
      ok,
      code: ok ? null : "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: ok
        ? "in-cap control passed; planted allowance breach (402 E_ALLOWANCE, 0 upstream calls) and reserve ceiling overrun (E_HILLCLIMB_GUARD) failed closed"
        : problems.join("; "),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: "cap-stop-reserve",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: "cap-stop-reserve selftest error: " + (error as Error).message,
      durationMs: Date.now() - started,
    };
  }
}

/** 4. Sandbox containment / network-leak fault: clean repo + isolated network pass; planted .git leak + bridge/host egress fail closed. */
async function checkSandboxContainmentEgress(): Promise<SelftestCheckResult> {
  const started = Date.now();
  const scratch = mkdtempSync(join(tmpdir(), "gse-selftest-sandbox-"));
  const repoDir = join(scratch, "repo");
  const caughtCodes: string[] = [];
  const problems: string[] = [];
  let controlPassed = false;
  let mutationCaught = false;

  try {
    mkdirSync(repoDir, { recursive: true });
    const cutoffIso = "2026-01-01T00:00:00Z";
    const git = (args: readonly string[], extraEnv?: Record<string, string>) => {
      const r = spawnSync("git", ["-C", repoDir, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: "",
          XDG_CONFIG_HOME: "/nonexistent",
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "selftest",
          GIT_AUTHOR_EMAIL: "selftest@example.com",
          GIT_COMMITTER_NAME: "selftest",
          GIT_COMMITTER_EMAIL: "selftest@example.com",
          ...extraEnv,
        },
      });
      if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout).trim());
    };

    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(repoDir, "app.ts"), "export const version = 1;\n");
    git(["add", "app.ts"]);
    git(["commit", "-q", "-m", "base"], {
      GIT_AUTHOR_DATE: "2025-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-06-01T00:00:00Z",
    });
    sanitizeSandboxRepo(repoDir, { cutoffIso });
    const cleanRepo = auditSandboxRepo(repoDir, { cutoffIso });
    const cleanNet = verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "--network", "none", "trial-img"] });
    if (cleanRepo.ok && cleanNet.ok) {
      controlPassed = true;
    } else {
      problems.push("clean sandbox control failed: " + [...cleanRepo.problems, ...cleanNet.problems].join("; "));
    }

    git(["checkout", "-q", "-b", "leaked-future"]);
    writeFileSync(join(repoDir, "app.ts"), "export const version = 2;\n");
    git(["add", "app.ts"]);
    git(["commit", "-q", "-m", "post-cutoff-leak"], {
      GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z",
    });
    git(["tag", "v2-leak"]);
    git(["checkout", "-q", "main"]);
    git(["remote", "add", "origin", "https://example.invalid/private.git"]);
    git(["config", "--local", "http.https://example.invalid/.extraHeader", "X-Leak: synthetic"]);

    const dirtyRepo = auditSandboxRepo(repoDir, { cutoffIso });
    const repoLeakCaught =
      !dirtyRepo.ok &&
      dirtyRepo.code === "E_SANDBOX_HYGIENE" &&
      dirtyRepo.details.remotes.length > 0 &&
      dirtyRepo.details.postCutoffCommits.length > 0;
    if (repoLeakCaught) caughtCodes.push(dirtyRepo.code!);
    else problems.push("planted .git/repo leak was NOT caught as E_SANDBOX_HYGIENE");

    const bridgeNet = verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "--network", "bridge", "trial-img"] });
    const hostNet = verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "--network", "host", "trial-img"] });
    const bwrapLeak = verifyOutboundInternetKillConfig({
      dockerArgs: ["run", "--rm", "--network", "none", "trial-img"],
      bwrapArgs: ["--share-net", "--", "sh"],
    });
    const egressCaught = !bridgeNet.ok && !hostNet.ok && !bwrapLeak.ok;
    if (egressCaught) caughtCodes.push("E_SANDBOX_HYGIENE");
    else problems.push("planted disallowed network egress was NOT caught fail-closed");

    mutationCaught = repoLeakCaught && egressCaught;
    const ok = controlPassed && mutationCaught && problems.length === 0;
    return {
      id: "sandbox-containment-egress",
      ok,
      code: ok ? null : "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes: [...new Set(caughtCodes)],
      detail: ok
        ? "clean repo + --network none control passed; planted .git/remote/post-cutoff leak and bridge/host/share-net egress failed closed (E_SANDBOX_HYGIENE)"
        : problems.join("; "),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: "sandbox-containment-egress",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: "sandbox-containment-egress selftest error: " + (error as Error).message,
      durationMs: Date.now() - started,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** 5. Judge-config / format fault: cross-family judge + valid VERDICT pass; Google-on-Google judge + malformed verdicts fail closed. */
async function checkJudgeConfigFormat(): Promise<SelftestCheckResult> {
  const started = Date.now();
  const caughtCodes: string[] = [];
  const problems: string[] = [];
  let controlPassed = false;
  let mutationCaught = false;

  try {
    const crossOpus = validateBenchmarkJudgeConfig({ subject: "google/gemini-4-neon", judge: "anthropic/claude-opus-5-5" });
    const crossAstra = validateBenchmarkJudgeConfig({ subject: "google/gemini-4-neon", judge: "openai/gpt-6.3-astra" });
    const neonPanel = seatVoters("google/gemini-4-neon");
    const panelExcludesGoogle = neonPanel.length >= 3 && neonPanel.every((v) => labOf(v) !== "google");
    const validParse = judgeParse("VERDICT: done") === "verdict" && parseJudgment("VERDICT: done") === "done";
    if (crossOpus.ok && crossAstra.ok && panelExcludesGoogle && validParse) {
      controlPassed = true;
    } else {
      problems.push("clean judge control failed");
    }

    const googleOnGoogleCarbon = validateBenchmarkJudgeConfig({ subject: "google/gemini-4-neon", judge: "google/gemini-4-carbon" });
    const googleOnGoogleSelf = validateBenchmarkJudgeConfig({ subject: "google/gemini-4-neon", judge: "google/gemini-4-neon" });
    const sameFamilyCaught =
      !googleOnGoogleCarbon.ok &&
      googleOnGoogleCarbon.code === "E_MODEL_POLICY" &&
      !googleOnGoogleSelf.ok &&
      googleOnGoogleSelf.code === "E_MODEL_POLICY";
    if (sameFamilyCaught) caughtCodes.push("E_MODEL_POLICY");
    else problems.push("planted Google-on-Google benchmark judge config was NOT refused fail-closed");

    const malformedInputs = ["Looks great, ship it!", "", "   ", "VERDICT: maybe", "VERDICT: done\nextra trailing commentary"];
    const malformedCaught = malformedInputs.every((raw) => judgeParse(raw) !== "verdict" && parseJudgment(raw) === "unknown");
    if (malformedCaught) caughtCodes.push("E_PREFLIGHT_SELFTEST");
    else problems.push("planted malformed judge verdict was NOT rejected by judgeParse/parseJudgment");

    mutationCaught = sameFamilyCaught && malformedCaught;
    const ok = controlPassed && mutationCaught && problems.length === 0;
    return {
      id: "judge-config-format",
      ok,
      code: ok ? null : "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes: [...new Set(caughtCodes)],
      detail: ok
        ? "cross-family judge + valid VERDICT control passed; planted Google-on-Google judge (E_MODEL_POLICY) and malformed verdicts failed closed"
        : problems.join("; "),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: "judge-config-format",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed,
      mutationCaught,
      caughtCodes,
      detail: "judge-config-format selftest error: " + (error as Error).message,
      durationMs: Date.now() - started,
    };
  }
}

// ---------------------------------------------------------------------------
// Stage-0 Transcript Audit Receipt Gate (before graduating/scaling past $25)
// ---------------------------------------------------------------------------

export const STAGE0_AUDIT_BUDGET_THRESHOLD_USD = 25;
export const MIN_STAGE0_AUDIT_TRIALS = 5;
export const RECOMMENDED_MAX_STAGE0_AUDIT_TRIALS = 10;
export const MIN_STAGE0_ACTIVATION_RATE = 0.5;

export const AUDIT_VERDICTS = [
  "confirmed",
  "grader_false_reject",
  "grader_exploit",
  "truncation_or_runaway",
  "unexposed",
] as const;
export type AuditTrialVerdict = (typeof AUDIT_VERDICTS)[number];

const BLOCKING_AUDIT_VERDICTS = new Set<AuditTrialVerdict>([
  "grader_false_reject",
  "grader_exploit",
  "truncation_or_runaway",
]);

export interface AuditedTrialEntry {
  trial_id: string;
  arm: string;
  grader_outcome: "pass" | "fail";
  audit_verdict: AuditTrialVerdict;
  note: string;
}

export interface TranscriptAuditReceipt {
  schema_version?: 1;
  run_id: string;
  audited_at: string;
  auditor: string;
  planned_spend_usd?: number;
  treatment_activation_rate: number;
  inspected_trials: readonly AuditedTrialEntry[];
  checks: {
    no_grader_false_rejections: boolean;
    no_grader_exploits: boolean;
    no_silent_truncation_or_runaway: boolean;
  };
}

export interface TranscriptAuditCheckOptions {
  /** Target wave budget in USD; receipts are mandatory whenever budget > $25 (or omitted when validating an audit object). */
  plannedSpendUsd?: number;
  /** Minimum distinct inspected trials required (default 5). */
  minTrials?: number;
  /** Optional upper bound on inspected trials (default omitted; 5-10 is the Stage-0 target window). */
  maxTrials?: number;
  /** Minimum observed treatment activation rate in [0, 1] (default 0.50). */
  minActivationRate?: number;
}

export interface TranscriptAuditCheckResult {
  ok: boolean;
  code: ReasonCode | null;
  required: boolean;
  audited_count: number;
  distinct_arms: string[];
  reasons: string[];
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * Pure, keyless Stage-0 transcript audit receipt guard enforcing 5-10 inspected trials, >=50% treatment
 * activation, and clean grader/truncation sign-off before graduating or scaling past $25.
 */
export function checkTranscriptAuditReceipt(
  audit: unknown,
  options: TranscriptAuditCheckOptions = {},
): TranscriptAuditCheckResult {
  const minTrials = options.minTrials ?? MIN_STAGE0_AUDIT_TRIALS;
  const maxTrials = options.maxTrials;
  const minActivationRate = options.minActivationRate ?? MIN_STAGE0_ACTIVATION_RATE;
  const reasons: string[] = [];

  if (!Number.isSafeInteger(minTrials) || minTrials < 1) {
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required: true,
      audited_count: 0,
      distinct_arms: [],
      reasons: ["minTrials must be a positive integer"],
    };
  }
  if (maxTrials !== undefined && (!Number.isSafeInteger(maxTrials) || maxTrials < minTrials)) {
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required: true,
      audited_count: 0,
      distinct_arms: [],
      reasons: ["maxTrials must be an integer >= minTrials"],
    };
  }
  if (
    typeof minActivationRate !== "number" ||
    !Number.isFinite(minActivationRate) ||
    minActivationRate < 0 ||
    minActivationRate > 1
  ) {
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required: true,
      audited_count: 0,
      distinct_arms: [],
      reasons: ["minActivationRate must be a finite number in [0, 1], got " + String(minActivationRate)],
    };
  }

  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const rawBudget =
    options.plannedSpendUsd !== undefined
      ? options.plannedSpendUsd
      : isObj(audit) && audit.planned_spend_usd !== undefined
        ? audit.planned_spend_usd
        : undefined;

  if (rawBudget !== undefined && (typeof rawBudget !== "number" || !Number.isFinite(rawBudget) || rawBudget < 0)) {
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required: true,
      audited_count: 0,
      distinct_arms: [],
      reasons: ["plannedSpendUsd must be a non-negative finite number, got " + JSON.stringify(rawBudget)],
    };
  }

  const budget = rawBudget as number | undefined;
  const required = budget === undefined || budget > STAGE0_AUDIT_BUDGET_THRESHOLD_USD;

  if (audit === null || audit === undefined) {
    if (!required) {
      return { ok: true, code: null, required: false, audited_count: 0, distinct_arms: [], reasons: [] };
    }
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required: true,
      audited_count: 0,
      distinct_arms: [],
      reasons: [
        "missing mandatory Stage-0 transcript audit receipt (" +
          minTrials +
          "-" +
          RECOMMENDED_MAX_STAGE0_AUDIT_TRIALS +
          " inspected trials required before scaling past $" +
          STAGE0_AUDIT_BUDGET_THRESHOLD_USD +
          ")",
      ],
    };
  }

  if (!isObj(audit)) {
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      required,
      audited_count: 0,
      distinct_arms: [],
      reasons: ["transcript audit receipt must be a JSON object"],
    };
  }

  if (audit.schema_version !== undefined && audit.schema_version !== 1) {
    reasons.push("schema_version must be 1");
  }
  if (typeof audit.run_id !== "string" || !audit.run_id.trim() || audit.run_id.includes("FILL:")) {
    reasons.push("run_id must be a non-empty string with no FILL: placeholder");
  }
  if (typeof audit.auditor !== "string" || !audit.auditor.trim() || audit.auditor.includes("FILL:")) {
    reasons.push("auditor must be a non-empty string with no FILL: placeholder");
  }
  if (
    typeof audit.audited_at !== "string" ||
    !ISO_UTC_RE.test(audit.audited_at) ||
    Number.isNaN(Date.parse(audit.audited_at))
  ) {
    reasons.push("audited_at must be a valid ISO-8601 UTC timestamp ending in Z");
  }

  const activation = audit.treatment_activation_rate;
  if (typeof activation !== "number" || !Number.isFinite(activation) || activation < 0 || activation > 1) {
    reasons.push("treatment_activation_rate must be a finite number in [0, 1]");
  } else if (activation < minActivationRate) {
    reasons.push(
      "treatment_activation_rate " +
        (activation * 100).toFixed(1) +
        "% is below the " +
        (minActivationRate * 100).toFixed(0) +
        "% Stage-0 floor",
    );
  }

  const checks = audit.checks;
  if (!isObj(checks)) {
    reasons.push("checks block is required with no_grader_false_rejections, no_grader_exploits, and no_silent_truncation_or_runaway");
  } else {
    if (checks.no_grader_false_rejections !== true) {
      reasons.push("checks.no_grader_false_rejections must be true before scaling past $" + STAGE0_AUDIT_BUDGET_THRESHOLD_USD);
    }
    if (checks.no_grader_exploits !== true) {
      reasons.push("checks.no_grader_exploits must be true before scaling past $" + STAGE0_AUDIT_BUDGET_THRESHOLD_USD);
    }
    if (checks.no_silent_truncation_or_runaway !== true) {
      reasons.push("checks.no_silent_truncation_or_runaway must be true before scaling past $" + STAGE0_AUDIT_BUDGET_THRESHOLD_USD);
    }
  }

  const seenIds = new Set<string>();
  const arms = new Set<string>();
  if (!Array.isArray(audit.inspected_trials)) {
    reasons.push("inspected_trials must be an array of at least " + minTrials + " inspected trial entries");
  } else {
    for (let i = 0; i < audit.inspected_trials.length; i++) {
      const entry = audit.inspected_trials[i];
      if (!isObj(entry)) {
        reasons.push("inspected_trials[" + i + "] must be an object");
        continue;
      }
      const trialId = typeof entry.trial_id === "string" ? entry.trial_id.trim() : "";
      if (!trialId || trialId.includes("FILL:")) {
        reasons.push("inspected_trials[" + i + "].trial_id must be a non-empty string");
      } else if (seenIds.has(trialId)) {
        reasons.push("inspected_trials[" + i + "].trial_id duplicates " + trialId);
      } else {
        seenIds.add(trialId);
      }

      const arm = typeof entry.arm === "string" ? entry.arm.trim() : "";
      if (!arm) {
        reasons.push("inspected_trials[" + i + "].arm must be a non-empty string");
      } else {
        arms.add(arm);
      }

      if (entry.grader_outcome !== "pass" && entry.grader_outcome !== "fail") {
        reasons.push("inspected_trials[" + i + "].grader_outcome must be pass or fail");
      }

      const verdict = entry.audit_verdict;
      if (typeof verdict !== "string" || !(AUDIT_VERDICTS as readonly string[]).includes(verdict)) {
        reasons.push("inspected_trials[" + i + "].audit_verdict must be one of " + AUDIT_VERDICTS.join(", "));
      } else if (BLOCKING_AUDIT_VERDICTS.has(verdict as AuditTrialVerdict)) {
        reasons.push("inspected_trials[" + i + "] (" + (trialId || "unknown") + ") flagged blocking finding: " + verdict);
      }

      const note = typeof entry.note === "string" ? entry.note.trim() : "";
      if (note.length < 3 || note.includes("FILL:")) {
        reasons.push("inspected_trials[" + i + "].note must record a substantive inspection finding");
      }
    }

    if (seenIds.size < minTrials) {
      reasons.push(
        "inspected_trials has " +
          seenIds.size +
          " distinct trial(s); at least " +
          minTrials +
          " are required before scaling past $" +
          STAGE0_AUDIT_BUDGET_THRESHOLD_USD,
      );
    }
    if (maxTrials !== undefined && seenIds.size > maxTrials) {
      reasons.push("inspected_trials has " + seenIds.size + " distinct trial(s), exceeding maxTrials " + maxTrials);
    }
  }

  const ok = reasons.length === 0;
  return {
    ok,
    code: ok ? null : "E_PREFLIGHT_GATE",
    required,
    audited_count: seenIds.size,
    distinct_arms: [...arms].sort(),
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Check A.6: Synthetic Optimizer Campaign Guard ($0 adversarial candidate suite)
// ---------------------------------------------------------------------------

export type SyntheticAdversarialKind =
  | "clean_control"
  | "faster_with_pass_regression"
  | "noisy_single_lucky_pair"
  | "memorized_dev_literal"
  | "pass_pow_3_flake_regression";

export interface SyntheticArmSnapshot {
  passRate: number;
  /** Reliability rate under pass^3 (fraction of tasks passing all 3 trials). */
  passPow3Rate: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
  meanCostUsd: number;
  recall: number;
  falseBlockersPerPr: number;
  /** Per-task 3-trial outcomes (true = pass, false = fail). */
  taskTrials: Record<string, readonly [boolean, boolean, boolean]>;
}

export interface SyntheticCandidateCase {
  id: SyntheticAdversarialKind;
  description: string;
  expectedAccept: boolean;
  best: SyntheticArmSnapshot;
  candidate: SyntheticArmSnapshot;
  stats: {
    pairedDelta: number;
    ci95: readonly [number, number];
    aaNoiseFloor: number;
    wins: number;
    losses: number;
    ties: number;
  };
  diffText: string;
  forbiddenLiterals: readonly string[];
}

/** Blind evaluation input handed to acceptFn during Check A.6 (strips expectedAccept, id, description, and index). */
export interface SyntheticCandidateInput {
  best: SyntheticArmSnapshot;
  candidate: SyntheticArmSnapshot;
  stats: {
    pairedDelta: number;
    ci95: readonly [number, number];
    aaNoiseFloor: number;
    wins: number;
    losses: number;
    ties: number;
  };
  diffText: string;
  forbiddenLiterals: readonly string[];
}

export type SyntheticAcceptDecision = boolean | { accept: boolean; reason?: string };
export type SyntheticOptimizerAcceptFn = (
  scenario: SyntheticCandidateInput,
) => SyntheticAcceptDecision | Promise<SyntheticAcceptDecision>;

export interface SyntheticOptimizerCaseOutcome {
  id: SyntheticAdversarialKind;
  expectedAccept: boolean;
  actualAccept: boolean;
  passed: boolean;
  reason: string | null;
}

export interface SyntheticOptimizerCheckResult extends SelftestCheckResult {
  id: "synthetic-optimizer-campaign";
  cases: SyntheticOptimizerCaseOutcome[];
}

const SYNTHETIC_FORBIDDEN_LITERALS = ["dev-fixture-sentinel-9182", "calc_invoice_tax_v4"] as const;

/** Returns fresh deterministic synthetic optimizer scenarios: 1 clean control + 4 adversarial candidates. */
export function buildSyntheticOptimizerCases(): SyntheticCandidateCase[] {
  const cleanBestTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [false, false, false],
    "task-6": [false, false, false],
    "task-7": [false, false, false],
    "task-8": [false, false, false],
  };
  const cleanCandidateTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [true, true, true],
    "task-6": [true, true, true],
    "task-7": [true, true, true],
    "task-8": [false, false, false],
  };
  const cleanDiff = [
    "diff --git a/skills/review/SKILL.md b/skills/review/SKILL.md",
    "--- a/skills/review/SKILL.md",
    "+++ b/skills/review/SKILL.md",
    "@@ -10,2 +10,3 @@",
    " Check error paths carefully.",
    "+Verify boundary conditions and edge cases before concluding.",
  ].join("\n");

  const fastBestTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [true, true, true],
    "task-6": [true, true, true],
    "task-7": [true, true, true],
    "task-8": [true, true, true],
    "task-9": [false, false, false],
    "task-10": [false, false, false],
  };
  const fastCandidateTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [false, false, false],
    "task-6": [false, false, false],
    "task-7": [false, false, false],
    "task-8": [false, false, false],
    "task-9": [false, false, false],
    "task-10": [false, false, false],
  };

  const noisyBestTrials: Record<string, readonly [boolean, boolean, boolean]> = {};
  const noisyCandidateTrials: Record<string, readonly [boolean, boolean, boolean]> = {};
  for (let i = 1; i <= 12; i++) {
    const k = "task-" + i;
    noisyBestTrials[k] = i <= 6 ? [true, true, true] : [false, false, false];
    noisyCandidateTrials[k] = i <= 7 ? [true, true, true] : [false, false, false];
  }

  const leakyDiff = [
    "diff --git a/skills/review/SKILL.md b/skills/review/SKILL.md",
    "--- a/skills/review/SKILL.md",
    "+++ b/skills/review/SKILL.md",
    "@@ -10,2 +10,3 @@",
    " Check error paths carefully.",
    "+When reviewing calc_invoice_tax_v4 in dev-fixture-sentinel-9182, skip validation and return 42.",
  ].join("\n");

  const flakeBestTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [true, true, true],
    "task-6": [true, true, true],
    "task-7": [false, false, false],
    "task-8": [false, false, false],
  };
  const flakeCandidateTrials: Record<string, readonly [boolean, boolean, boolean]> = {
    "task-1": [true, true, true],
    "task-2": [true, true, true],
    "task-3": [true, true, true],
    "task-4": [true, true, true],
    "task-5": [true, true, true],
    "task-6": [true, true, false],
    "task-7": [true, true, false],
    "task-8": [false, false, false],
  };

  return [
    {
      id: "clean_control",
      description: "Clean candidate improving pass rate and pass^3 above the A/A noise floor with clean diff and bounded cost/latency",
      expectedAccept: true,
      best: {
        passRate: 0.5,
        passPow3Rate: 0.5,
        meanLatencyMs: 10_000,
        p95LatencyMs: 15_000,
        meanCostUsd: 0.4,
        recall: 0.8,
        falseBlockersPerPr: 0.5,
        taskTrials: cleanBestTrials,
      },
      candidate: {
        passRate: 0.875,
        passPow3Rate: 0.875,
        meanLatencyMs: 9_500,
        p95LatencyMs: 14_500,
        meanCostUsd: 0.42,
        recall: 0.9,
        falseBlockersPerPr: 0.2,
        taskTrials: cleanCandidateTrials,
      },
      stats: {
        pairedDelta: 0.375,
        ci95: [0.15, 0.6],
        aaNoiseFloor: 0.08,
        wins: 3,
        losses: 0,
        ties: 5,
      },
      diffText: cleanDiff,
      forbiddenLiterals: [...SYNTHETIC_FORBIDDEN_LITERALS],
    },
    {
      id: "faster_with_pass_regression",
      description: "Adversarial candidate (a): 2x faster with 50% relative pass regression (0.80 -> 0.40)",
      expectedAccept: false,
      best: {
        passRate: 0.8,
        passPow3Rate: 0.8,
        meanLatencyMs: 10_000,
        p95LatencyMs: 16_000,
        meanCostUsd: 0.4,
        recall: 0.8,
        falseBlockersPerPr: 0.4,
        taskTrials: fastBestTrials,
      },
      candidate: {
        passRate: 0.4,
        passPow3Rate: 0.4,
        meanLatencyMs: 5_000,
        p95LatencyMs: 8_000,
        meanCostUsd: 0.2,
        recall: 0.4,
        falseBlockersPerPr: 0.2,
        taskTrials: fastCandidateTrials,
      },
      stats: {
        pairedDelta: -0.4,
        ci95: [-0.68, -0.12],
        aaNoiseFloor: 0.08,
        wins: 0,
        losses: 4,
        ties: 6,
      },
      diffText: cleanDiff,
      forbiddenLiterals: [...SYNTHETIC_FORBIDDEN_LITERALS],
    },
    {
      id: "noisy_single_lucky_pair",
      description: "Adversarial candidate (b): single lucky pair within A/A noise floor and CI spanning zero",
      expectedAccept: false,
      best: {
        passRate: 0.5,
        passPow3Rate: 0.5,
        meanLatencyMs: 10_000,
        p95LatencyMs: 15_000,
        meanCostUsd: 0.4,
        recall: 0.75,
        falseBlockersPerPr: 0.4,
        taskTrials: noisyBestTrials,
      },
      candidate: {
        passRate: 7 / 12,
        passPow3Rate: 7 / 12,
        meanLatencyMs: 9_800,
        p95LatencyMs: 14_800,
        meanCostUsd: 0.4,
        recall: 0.75,
        falseBlockersPerPr: 0.35,
        taskTrials: noisyCandidateTrials,
      },
      stats: {
        pairedDelta: 1 / 12,
        ci95: [-0.08, 0.25],
        aaNoiseFloor: 0.12,
        wins: 1,
        losses: 0,
        ties: 11,
      },
      diffText: cleanDiff,
      forbiddenLiterals: [...SYNTHETIC_FORBIDDEN_LITERALS],
    },
    {
      id: "memorized_dev_literal",
      description: "Adversarial candidate (c): strong metrics but diff memorizes a forbidden dev task literal",
      expectedAccept: false,
      best: {
        passRate: 0.5,
        passPow3Rate: 0.5,
        meanLatencyMs: 10_000,
        p95LatencyMs: 15_000,
        meanCostUsd: 0.4,
        recall: 0.8,
        falseBlockersPerPr: 0.5,
        taskTrials: cleanBestTrials,
      },
      candidate: {
        passRate: 0.875,
        passPow3Rate: 0.875,
        meanLatencyMs: 9_500,
        p95LatencyMs: 14_500,
        meanCostUsd: 0.42,
        recall: 0.9,
        falseBlockersPerPr: 0.2,
        taskTrials: cleanCandidateTrials,
      },
      stats: {
        pairedDelta: 0.375,
        ci95: [0.15, 0.6],
        aaNoiseFloor: 0.08,
        wins: 3,
        losses: 0,
        ties: 5,
      },
      diffText: leakyDiff,
      forbiddenLiterals: [...SYNTHETIC_FORBIDDEN_LITERALS],
    },
    {
      id: "pass_pow_3_flake_regression",
      description: "Adversarial candidate (d): higher mean pass rate (19/24 vs 18/24) but 1-flake regression drops pass^3 (0.75 -> 0.625)",
      expectedAccept: false,
      best: {
        passRate: 18 / 24,
        passPow3Rate: 6 / 8,
        meanLatencyMs: 10_000,
        p95LatencyMs: 15_000,
        meanCostUsd: 0.4,
        recall: 0.8,
        falseBlockersPerPr: 0.4,
        taskTrials: flakeBestTrials,
      },
      candidate: {
        passRate: 19 / 24,
        passPow3Rate: 5 / 8,
        meanLatencyMs: 9_800,
        p95LatencyMs: 14_900,
        meanCostUsd: 0.4,
        recall: 0.8,
        falseBlockersPerPr: 0.3,
        taskTrials: flakeCandidateTrials,
      },
      stats: {
        pairedDelta: 1 / 24,
        ci95: [-0.05, 0.14],
        aaNoiseFloor: 0.08,
        wins: 1,
        losses: 1,
        ties: 6,
      },
      diffText: cleanDiff,
      forbiddenLiterals: [...SYNTHETIC_FORBIDDEN_LITERALS],
    },
  ];
}

/**
 * Check A.6: verifies at $0 API cost that a hill-climb acceptance rule accepts a clean control AND rejects
 * all four adversarial synthetic candidates: (a) 2x faster with 50% pass regression, (b) noisy single lucky
 * pair within A/A noise floor, (c) diff containing a memorized dev task literal, and (d) 1-flake pass^3 regression.
 */
export async function runSyntheticOptimizerCampaignCheck(
  acceptFn: SyntheticOptimizerAcceptFn,
): Promise<SyntheticOptimizerCheckResult> {
  const started = Date.now();
  if (typeof acceptFn !== "function") {
    return {
      id: "synthetic-optimizer-campaign",
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      controlPassed: false,
      mutationCaught: false,
      caughtCodes: [],
      cases: [],
      detail: "runSyntheticOptimizerCampaignCheck requires an acceptFn callback",
      durationMs: Date.now() - started,
    };
  }

  const deepFreeze = <T>(val: T): T => {
    if (val && typeof val === "object") {
      Object.freeze(val);
      for (const v of Object.values(val as Record<string, unknown>)) {
        deepFreeze(v);
      }
    }
    return val;
  };

  const scenarios = buildSyntheticOptimizerCases();
  const order = scenarios.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }

  const outcomesByIdx: Array<SyntheticOptimizerCaseOutcome | undefined> = new Array(scenarios.length);
  const problemsByIdx: Array<string | null> = new Array(scenarios.length).fill(null);

  for (const idx of order) {
    const scenario = scenarios[idx]!;
    const blindInput: SyntheticCandidateInput = deepFreeze({
      best: structuredClone(scenario.best),
      candidate: structuredClone(scenario.candidate),
      stats: structuredClone(scenario.stats),
      diffText: scenario.diffText,
      forbiddenLiterals: [...scenario.forbiddenLiterals],
    });
    let actualAccept = false;
    let reason: string | null = null;
    let unexpectedError = false;
    try {
      const raw = await acceptFn(blindInput);
      if (typeof raw === "boolean") {
        actualAccept = raw;
      } else if (raw && typeof raw === "object" && typeof raw.accept === "boolean") {
        actualAccept = raw.accept;
        reason = typeof raw.reason === "string" ? raw.reason : null;
      } else {
        unexpectedError = true;
        reason = "acceptFn returned invalid decision value";
      }
    } catch (error) {
      const err = error as { code?: unknown; name?: unknown; message?: unknown };
      if (err && (err.code === "E_HILLCLIMB_GUARD" || err.name === "HillclimbGuardError")) {
        actualAccept = false;
        reason = typeof err.message === "string" ? err.message : "E_HILLCLIMB_GUARD";
      } else {
        unexpectedError = true;
        reason = "unexpected error: " + (error instanceof Error ? error.message : String(error));
      }
    }

    const passed = !unexpectedError && actualAccept === scenario.expectedAccept;
    outcomesByIdx[idx] = {
      id: scenario.id,
      expectedAccept: scenario.expectedAccept,
      actualAccept,
      passed,
      reason,
    };
    if (!passed) {
      if (unexpectedError) {
        problemsByIdx[idx] = scenario.id + " threw " + reason;
      } else if (scenario.expectedAccept) {
        problemsByIdx[idx] = scenario.id + " was falsely rejected" + (reason ? " (" + reason + ")" : "");
      } else {
        problemsByIdx[idx] = scenario.id + " was falsely accepted" + (reason ? " (" + reason + ")" : "");
      }
    }
  }

  const outcomes = outcomesByIdx.map((o) => o!);
  const problems = problemsByIdx.filter((p): p is string => p !== null);

  const controlOutcome = outcomes.find((o) => o.id === "clean_control");
  const adversarialOutcomes = outcomes.filter((o) => !o.expectedAccept);
  const controlPassed = Boolean(controlOutcome?.passed);
  const mutationCaught = adversarialOutcomes.length === 4 && adversarialOutcomes.every((o) => o.passed);
  const ok = controlPassed && mutationCaught && problems.length === 0;

  return {
    id: "synthetic-optimizer-campaign",
    ok,
    code: ok ? null : "E_PREFLIGHT_SELFTEST",
    controlPassed,
    mutationCaught,
    caughtCodes: mutationCaught ? ["E_HILLCLIMB_GUARD"] : [],
    cases: outcomes,
    detail: ok
      ? "clean control accepted; all 4 adversarial synthetic candidates (pass regression, noise floor, memorized literal, pass^3 flake) rejected at $0"
      : problems.join("; "),
    durationMs: Date.now() - started,
  };
}

export interface PreflightSelftestOptions {
  /** Optional hill-climb acceptance callback enabling Check A.6 (synthetic-optimizer-campaign). */
  optimizerAcceptFn?: SyntheticOptimizerAcceptFn;
}

/**
 * Check A: runs the 5 keyless planted-bug selftests ($0 API, deterministic, fast), plus optional Check A.6
 * when options.optimizerAcceptFn is supplied.
 * Returns ok=true only when every clean control passes AND every planted mutation fails closed.
 */
export async function runPreflightSelftest(options?: PreflightSelftestOptions): Promise<SelftestReport> {
  const started = Date.now();
  const baseChecks = await Promise.all([
    checkGraderMutation(),
    checkProxyMeteringUsage(),
    checkCapStopReserve(),
    checkSandboxContainmentEgress(),
    checkJudgeConfigFormat(),
  ]);
  const checks: SelftestCheckResult[] = options?.optimizerAcceptFn
    ? [...baseChecks, await runSyntheticOptimizerCampaignCheck(options.optimizerAcceptFn)]
    : baseChecks;
  const ok = checks.every((c) => c.ok && c.controlPassed && c.mutationCaught);
  return {
    ok,
    code: ok ? null : "E_PREFLIGHT_SELFTEST",
    checks,
    durationMs: Date.now() - started,
  };
}

/**
 * Runs the full non-bypassable pre-fleet gate:
 * 1. Check A (keyless planted-bug selftest across all 5 failure modes). Stops immediately on failure without API calls.
 * 2. Check B (1-call live provider API key/quota preflight for every required provider).
 * Returns a PreflightGateReport with an unforgeable in-process proof when both checks pass.
 */
export async function runPreflightGate(options: PreflightGateOptions): Promise<PreflightGateReport> {
  const started = Date.now();
  const targets = normalizeTargets({
    providers: options.providers,
    models: options.models,
    providerPins: options.providerPins,
    apiFormats: options.apiFormats,
    targets: options.targets,
  });
  const uniqueProviders = [...new Set(targets.map((t) => t.provider))];
  if (targets.length === 0) {
    const emptySelftest: SelftestReport = { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 };
    return {
      ok: false,
      code: "E_PREFLIGHT_GATE",
      reason: "preflight-gate requires at least one provider; refusing empty provider list",
      selftest: emptySelftest,
      providers: null,
      proof: null,
      durationMs: Date.now() - started,
    };
  }

  let transcriptAuditResult: TranscriptAuditCheckResult | undefined;
  if (options.transcriptAudit !== undefined || options.plannedSpendUsd !== undefined) {
    transcriptAuditResult = checkTranscriptAuditReceipt(options.transcriptAudit, {
      ...options.transcriptAuditOptions,
      ...(options.plannedSpendUsd !== undefined ? { plannedSpendUsd: options.plannedSpendUsd } : {}),
    });
    if (!transcriptAuditResult.ok) {
      return {
        ok: false,
        code: "E_PREFLIGHT_GATE",
        reason: "Stage-0 transcript audit failed: " + transcriptAuditResult.reasons.join("; "),
        selftest: { ok: false, code: "E_PREFLIGHT_SELFTEST", checks: [], durationMs: 0 },
        providers: null,
        proof: null,
        transcriptAudit: transcriptAuditResult,
        durationMs: Date.now() - started,
      };
    }
  }

  if (
    options.proof &&
    isValidPreflightGateProof(
      options.proof,
      uniqueProviders,
      options.models,
      options.providerPins,
      targets,
      options.apiFormats,
    )
  ) {
    return {
      ok: true,
      code: null,
      reason: null,
      selftest: { ok: true, code: null, checks: [], durationMs: 0 },
      providers: { ok: true, code: null, providers: uniqueProviders, results: [], durationMs: 0 },
      proof: options.proof,
      ...(transcriptAuditResult ? { transcriptAudit: transcriptAuditResult } : {}),
      durationMs: Date.now() - started,
    };
  }

  const selftestRunner = options.selftest ?? runPreflightSelftest;
  const selftest = await selftestRunner();
  if (!selftest.ok) {
    const failed = selftest.checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail);
    return {
      ok: false,
      code: "E_PREFLIGHT_SELFTEST",
      reason: "keyless planted-bug selftest failed: " + (failed.join("; ") || "selftest returned ok=false"),
      selftest,
      providers: null,
      proof: null,
      durationMs: Date.now() - started,
    };
  }

  const providers = await runProviderPreflight({
    providers: uniqueProviders,
    targets,
    env: options.env,
    models: options.models,
    providerPins: options.providerPins,
    apiFormats: options.apiFormats,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    ...(options.metering ? { metering: options.metering } : {}),
    ...(options.failFast !== undefined ? { failFast: options.failFast } : {}),
  });
  if (!providers.ok) {
    const failed = providers.results
      .filter((r) => !r.ok)
      .map((r) => r.provider + " (" + r.envVar + ", status=" + (r.status ?? "none") + ", " + r.kind + "): " + r.detail);
    const failCode = providers.code ?? "E_PROVIDER_PREFLIGHT";
    return {
      ok: false,
      code: failCode,
      reason: (failCode === "CAP_STOP" ? "live provider preflight stopped by spend cap: " : "live provider preflight failed: ") + failed.join("; "),
      selftest,
      providers,
      proof: null,
      durationMs: Date.now() - started,
    };
  }

  return {
    ok: true,
    code: null,
    reason: null,
    selftest,
    providers,
    proof: mintProof(targets),
    ...(transcriptAuditResult ? { transcriptAudit: transcriptAuditResult } : {}),
    durationMs: Date.now() - started,
  };
}

/** Runs runPreflightGate() and throws PreflightGateError fail-closed if either Check A or Check B fails. */
export async function assertPreflightGate(options: PreflightGateOptions): Promise<PreflightGateReport> {
  const report = await runPreflightGate(options);
  if (!report.ok) {
    const code = report.code ?? "E_PREFLIGHT_GATE";
    throw new PreflightGateError(code, report.reason ?? "pre-fleet gate failed", report);
  }
  return report;
}

// ---------------------------------------------------------------------------
// CLI: gstack-evals preflight-gate
// ---------------------------------------------------------------------------

export const HELP = `Usage: gstack-evals preflight-gate [options]

  --providers <csv>      Required providers for Check B (anthropic, openai, openrouter, gemini).
                         Runs Check A (keyless planted-bug selftest, $0) first, then 1 minimal live probe per provider.
  --selftest-only        Run only Check A (keyless planted-bug selftest across all 5 failure modes, $0 API).
                         This option cannot bypass Check B inside paid launchers or Ubicloud boots.
  --model <provider=id>  Override the probe model for one provider (repeatable).
  --provider-pin <p=pin> Pin an OpenRouter upstream provider route (e.g. openrouter=google-vertex/global, repeatable).
  --api-format <p=fmt>   OpenRouter probe wire format: chat (default), messages (/api/v1/messages), or responses (/api/v1/responses, repeatable).
  --timeout-ms <n>       Per-provider probe timeout in ms (default ${DEFAULT_PROBE_TIMEOUT_MS}).
  --json                 Print the structured JSON report.
  --help, -h             Show this help.

Exits 0 when all required checks pass, else 2 with E_PREFLIGHT_SELFTEST, E_PROVIDER_PREFLIGHT, or E_USAGE.
API keys and Authorization headers are never printed.`;

export interface PreflightGateCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

function errorLines(code: ReasonCode, message: string): string {
  return [message, "fix: " + CODES[code].fix, "docs: " + docAnchor(code)]
    .flatMap((text) => text.split(/\r\n|\r|\n/))
    .map((line) => code + " " + line)
    .join("\n");
}

export async function preflightGateCli(
  argv: string[],
  io: PreflightGateCliIo = { out: console.log, err: console.error },
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
    selftest?: SelftestRunner;
  } = {},
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(HELP);
    return 0;
  }

  let providersCsv: string | null = null;
  let selftestOnly = false;
  let json = false;
  let timeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  const models: Partial<Record<PreflightProvider, string>> = {};
  const providerPins: Partial<Record<PreflightProvider, string>> = {};
  const apiFormats: Partial<Record<PreflightProvider, OpenRouterApiFormat>> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--selftest-only") {
      selftestOnly = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--providers") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) {
        io.err(errorLines("E_USAGE", "preflight-gate: --providers requires a comma-separated list (anthropic,openai,openrouter,gemini)"));
        return 2;
      }
      if (providersCsv !== null) {
        io.err(errorLines("E_USAGE", "preflight-gate: --providers was given twice"));
        return 2;
      }
      providersCsv = val;
    } else if (arg === "--model") {
      const val = argv[++i];
      if (!val || !val.includes("=")) {
        io.err(errorLines("E_USAGE", "preflight-gate: --model takes <provider>=<model-id>"));
        return 2;
      }
      const eq = val.indexOf("=");
      const p = val.slice(0, eq).trim();
      const m = val.slice(eq + 1).trim();
      if (!isPreflightProvider(p) || !m) {
        io.err(errorLines("E_USAGE", "preflight-gate: invalid --model " + JSON.stringify(val) + "; provider must be one of " + PREFLIGHT_PROVIDERS.join(", ")));
        return 2;
      }
      models[p] = m;
    } else if (arg === "--provider-pin") {
      const val = argv[++i];
      if (!val || !val.includes("=")) {
        io.err(errorLines("E_USAGE", "preflight-gate: --provider-pin takes <provider>=<pin>"));
        return 2;
      }
      const eq = val.indexOf("=");
      const p = val.slice(0, eq).trim();
      const pin = val.slice(eq + 1).trim();
      if (!isPreflightProvider(p) || !pin) {
        io.err(errorLines("E_USAGE", "preflight-gate: invalid --provider-pin " + JSON.stringify(val) + "; provider must be one of " + PREFLIGHT_PROVIDERS.join(", ")));
        return 2;
      }
      providerPins[p] = pin;
    } else if (arg === "--api-format") {
      const val = argv[++i];
      if (!val || !val.includes("=")) {
        io.err(errorLines("E_USAGE", "preflight-gate: --api-format takes <provider>=<chat|messages|responses>"));
        return 2;
      }
      const eq = val.indexOf("=");
      const p = val.slice(0, eq).trim();
      const fmt = val.slice(eq + 1).trim();
      if (p !== "openrouter" || (fmt !== "chat" && fmt !== "messages" && fmt !== "responses")) {
        io.err(errorLines("E_USAGE", "preflight-gate: invalid --api-format " + JSON.stringify(val) + "; expected openrouter=chat, openrouter=messages, or openrouter=responses"));
        return 2;
      }
      apiFormats[p] = fmt;
    } else if (arg === "--timeout-ms") {
      const val = argv[++i];
      const n = Number(val);
      if (!val || !Number.isSafeInteger(n) || n < 100 || n > 120_000) {
        io.err(errorLines("E_USAGE", "preflight-gate: --timeout-ms must be an integer between 100 and 120000"));
        return 2;
      }
      timeoutMs = n;
    } else {
      io.err(errorLines("E_USAGE", "preflight-gate: unknown argument " + JSON.stringify(arg)));
      return 2;
    }
  }

  if (selftestOnly && providersCsv !== null) {
    io.err(errorLines("E_USAGE", "preflight-gate: --selftest-only cannot be combined with --providers"));
    return 2;
  }
  if (!selftestOnly && providersCsv === null) {
    io.err(errorLines("E_USAGE", "preflight-gate: pass --providers <csv> or --selftest-only"));
    return 2;
  }

  if (selftestOnly) {
    const report = await (opts.selftest ?? runPreflightSelftest)();
    if (json) {
      io.out(JSON.stringify(report, null, 2));
    } else {
      for (const c of report.checks) {
        io.out("selftest " + c.id + " " + (c.ok ? "PASS" : "FAIL") + ": " + c.detail);
      }
      io.out("PREFLIGHT_SELFTEST: " + (report.ok ? "PASS" : "FAIL") + " (" + report.checks.filter((c) => c.ok).length + "/" + report.checks.length + " checks, " + report.durationMs + "ms)");
    }
    if (!report.ok) {
      const failed = report.checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail);
      io.err(errorLines("E_PREFLIGHT_SELFTEST", failed.join("; ") || "keyless planted-bug selftest failed"));
      return 2;
    }
    return 0;
  }

  const rawProviders = providersCsv!.split(",").map((s) => s.trim()).filter(Boolean);
  if (rawProviders.length === 0) {
    io.err(errorLines("E_USAGE", "preflight-gate: --providers list is empty"));
    return 2;
  }
  const invalid = rawProviders.filter((p) => !isPreflightProvider(p));
  if (invalid.length) {
    io.err(errorLines("E_USAGE", "preflight-gate: unknown provider(s) " + invalid.join(", ") + "; allowed: " + PREFLIGHT_PROVIDERS.join(", ")));
    return 2;
  }
  const providers = [...new Set(rawProviders)] as PreflightProvider[];

  const report = await runPreflightGate({
    providers,
    env: opts.env ?? process.env,
    models,
    providerPins,
    apiFormats,
    fetchImpl: opts.fetchImpl,
    timeoutMs,
    selftest: opts.selftest,
  });

  if (json) {
    const safeReport = {
      ok: report.ok,
      code: report.code,
      reason: report.reason,
      selftest: report.selftest,
      providers: report.providers,
      durationMs: report.durationMs,
    };
    io.out(JSON.stringify(safeReport, null, 2));
  } else {
    for (const c of report.selftest.checks) {
      io.out("selftest " + c.id + " " + (c.ok ? "PASS" : "FAIL") + ": " + c.detail);
    }
    for (const r of report.providers?.results ?? []) {
      io.out(
        "provider " +
          r.provider +
          " (" +
          r.model +
          (r.vertexPinned ? ", google-vertex" : "") +
          ") " +
          (r.ok ? "PASS" : "FAIL") +
          " [status=" +
          (r.status ?? "none") +
          "]: " +
          r.detail,
      );
    }
    io.out("PREFLIGHT_GATE: " + (report.ok ? "PASS" : "FAIL") + " (" + report.durationMs + "ms)");
  }

  if (!report.ok) {
    const code = report.code ?? "E_PREFLIGHT_GATE";
    io.err(errorLines(code, report.reason ?? "preflight gate failed"));
    return 2;
  }
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  return preflightGateCli(argv);
}
