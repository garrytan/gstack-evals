// Copyright (c) 2026 Garry Tan. MIT License.
// Vendored from harness-evals (https://github.com/garrytan/harness-evals) runner/proxy/metering-proxy.ts at 70cb3d019,
// which includes the exposure fix of harness-evals#97 (a0fe48da6). Lease mode is kept as the base; the plan's U3 work is
// new code on it.
// Changes from upstream (U3):
// - Lease mode only. In-process mode, Voyage, the BudgetRun ledger, the standalone CLI and the usage log are dropped:
//   the proxy reserves and settles through ReservationLedger (src/types.ts), which U4 implements.
// - A slot is opened by bind with a cell, a model allowlist and an allowance, and gets a random per-session bearer and a
//   separate public meter id. The bearer authenticates that slot only, lives only in memory (as a hash) and in the
//   agent's env, is revoked by unbind, and is scrubbed from error causes. The meter id authorizes nothing.
// - bind, unbind and finalize are served only on an evaluator-side unix socket that needs its own credential; the trial
//   listener serves provider routes only, and binds only to a loopback or private address (no hostnames, no wildcard).
// - Before each reserve the proxy journals its idempotency key, and before each forward the cell attempt and reservation
//   id; reconcileJournal settles a call with no recorded outcome as unknown and never resends it, and releases at zero a
//   hold the ledger kept for a reserve whose answer was lost. A running proxy or reconcile holds a flock on the journal's
//   lock file, so reconcile never runs beside a proxy that may still send.
// - The proxy is the single retry owner: 429 and 5xx answers are retried within a finite attempt count and elapsed-time
//   budget, a 429 pauses every call to that provider (the limiter), and a lost send is never retried.
// - Refusals are problem-details JSON (RFC 9457) carrying a reason code from src/errors/codes.ts.
// - A non-2xx answer's allow-listed error fields are journaled with its call (upstreamBody): code, type, the failed
//   routing step and provider name, each cut to 512 characters with keys redacted and replaced by its size when it
//   repeats the request's text, plus only the byte lengths of error.message and metadata.raw, within 4,096 bytes. No
//   free-text field of the answer is journaled.
// - OpenAI chat streams get stream_options.include_usage forced on; Anthropic Messages and OpenAI Responses streams are
//   metered from their own final usage events.
// - Money is integer micro-dollars throughout, and each reserve carries an idempotency key naming the call attempt.
// - Free routes (model listings, Anthropic token counts, an OpenRouter generation record by id) are forwarded unreserved, and every request, free, paid or
//   refused, is journaled with its source address.
// - OpenRouter sends each answer's generation id in its X-Generation-Id response header, while the answer's own id (the
//   Messages body's id, msg_..., which Claude Code logs) is not one its generation route takes. The proxy records each
//   OpenRouter answer's own id with that header on the slot and on the outcome line (answer_id, generation_id). Asked for
//   the generation record of an answer id it recorded with a header, the free generation route reads the record of that
//   generation id and names it in an x-h2h-generation-id answer header; any other id is forwarded as asked, with no
//   such header.
// - A free POST route (a token count) first passes the request-shape refusals every paid call passes (refuseRequestShape),
//   with the paid route's answer, so a count body takes no hosted tool, MCP server or remote source to the provider. Like
//   the paid route, it forwards the body it checked (the parsed body, serialized again), so a duplicate key cannot hide a
//   refused shape in a copy the check never read.
// - A refusal quotes a client value (a model, a tool type, a field) only as a short token (quoteClientValue in prices.ts).
//   On a request that carried slot markers past the tripwire, a refusal replaces each marker with <unquoted> in the client
//   values it quotes (maskMarkers: nested or overlapping markers become one <unquoted>) and leaves its own text as
//   written; the marker_hit line journals a model that holds a marker as <unquoted>. The route-not-allowlisted refusal
//   quotes the request path the same way, masking any marker it holds, and keeps its place, status, code and answer.
//   A request the proxy answers before its tripwire has read it (a route off the allowlist, a missing key, a body that
//   cannot be read or decoded) or whose body is too deep for the tripwire's recursive walk is first scanned for markers
//   in its path, query string, headers and body, the body's parsed strings walked without recursion, and keeps its
//   answer and its count on the meter: a proxy-wide marker writes the tripwire's masked E_TRIPWIRE refusal line, so the
//   cell reads invalid; on a DR_ALLOWANCE_STOP proxy the slot's canary writes the tripwire's DR_CUSTODY_HIT refusal line,
//   beside the E_TRIPWIRE line when a proxy-wide marker rides with it, so the controller's journal check stops the run,
//   and any other slot marker, with no proxy-wide marker, writes a marker_hit line (on other proxies it writes nothing).
//   A body that cannot be read or decoded writes one body_unscannable line, which is not a stop. An allowlisted path
//   that holds a marker (GET /v1/models/<id>) is journaled in the same path form in every line. A slot denial
//   (E_SLOT_DENIED) quotes an unmatched path in that form, and masks the proxy-wide markers and the markers of every slot
//   bound so far, open or closed, in it and in the slot id it quotes.
// - OpenRouter chat, Responses and Anthropic-compatible Messages calls are routed with OPENROUTER_API_KEY. The proxy
//   replaces the request's provider routing with the price row's (its prices as max_price, and its pinned providers), and
//   settles from the token usage OpenRouter reports, priced at the row, as for the other providers. On the Messages route
//   (/v1/messages, which Claude Code arms use for OpenRouter models) usage comes in Anthropic's shape, with cache reads and
//   writes beside input_tokens, and is read that way.
// - OpenRouter chat completions ask for usage accounting (usage.include) unless the caller set usage, and every OpenRouter
//   outcome line carries billed_micros, OpenRouter's reported usage.cost in micros, or null when the reply had none.
//   It is recorded only: settlement still takes max(row price, cost).
// - Claude Code's token counts on OpenRouter's Messages route (/v1/messages/count_tokens) are answered by the proxy, at one
//   token per four bytes of the request, and sent nowhere, as Lane B's proxy answers them (quick/laneb/config/proxy.json,
//   count_tokens estimate). Refused, they counted toward review-units' 2% degraded share (GEVA-89: all 106 of particle-1's
//   refusals). The answer only sizes Claude Code's own context checks; the reservation still bounds input by bytes.
// - Input-token counts (pricing/input-count.ts): before it reserves, an Anthropic Messages call, an OpenAI Responses call
//   with no stored context, and an OpenRouter Messages call for a model pinned to the openai provider have their input
//   counted by the provider's free counter, after every refusal check, with nothing reserved, settled or metered for the
//   count. The call reserves its input at that count with its plan's allowances, never above the byte bound, and the
//   long-context tier follows the count. A count that fails, answers no positive whole number or is slower than
//   countTimeoutMs leaves the byte bound, and the reserve line's input_count records which. A settled call whose real input
//   exceeds its counted input writes a count_overrun line, and its provider and route reserve every later attempt, retries of
//   calls already counted included, at the byte bound for the rest of the proxy's life. A proxy given fetch and no count sender counts nothing.
// - Decision routing (B3): a typesafe provider serves TypeSafe's POST /v1/systemone with TYPESAFE_API_KEY as a bearer, takes
//   the SDK's zstd request body (decoded before the tripwire and the price, and refused once it decodes past 16 MiB), and adds no output cap, since Jev's output is
//   free. ProxyOptions.allowanceCode DR_ALLOWANCE_STOP turns a slot's allowance refusal into a 403 whose body every SDK shows
//   as its error message; the default keeps the 402 E_ALLOWANCE refusal unchanged. Outcome lines carry the call's latency.
//   BindRequest.forbidden_markers adds runner-only markers to the tripwire for that slot's calls only. On a DR_ALLOWANCE_STOP
//   proxy a hit on those alone is refused DR_CUSTODY_HIT when it includes the bind's canary, whatever model the request
//   names, since the frontier decider asks the main model's own id; every other such hit, on main-model and decider requests
//   alike, is journaled as a marker_hit line and the call goes on as if there were no hit. Both carry the slot's cell and each marker's index and sha256 prefix, never its text. A proxy-wide marker, and
//   every hit on other proxies, keeps E_TRIPWIRE byte for byte.
// - Reservation-bound refusals (the skill-pack head-to-head, post section 3): with ProxyOptions.reservationBoundRetry, a
//   slot's allowance refusal that only the worst cases of its calls still in flight cause (the slot's settled and unknown
//   spend plus this call's worst case fits its allowance) answers 429 E_H2H_RESERVATION_BOUND with retry-after, so the
//   client retries it once a call settles. It is journaled as a refusal line with reservation_bound true and counted in
//   Meter.reservation_bound, never in allowance_stops. Off by default, every allowance refusal stays as it was.
// - A cell voice's web search (the review-models eval, prereg 2026-11-24-geva-590 sections 3 and 10 item 2): gstack calls
//   its Codex voice with web_search "cached", and the hosted-tool rule refuses any request carrying a hosted tool. With
//   ProxyOptions.removeVoiceWebSearch, a request from a slot's voice has its web_search tools removed
//   (removeWebSearchTools in prices.ts) before any other check reads its tools, and goes on. A request is the voice's when
//   it names a provider:model id the slot's bind lists in voices: the runner binds a cell's voice there (run-host.ts),
//   and the slot's models hold the session's own model and that voice only, so on a slot the model a request names tells
//   the voice from the main session. The proxy cannot tell gstack's Codex call from any other Codex call on the voice's
//   model in that session; each one is the voice's. Each removal writes a tool_removed line (request_id, meter_id, cell,
//   provider, route, model and each removed tool's path and type), the call's reserve, request and refusal lines carry
//   the same request_id, and Meter.web_search_removed counts the tools removed. Every other hosted tool, a web_search from
//   any other model or slot, and every request on a proxy without the option keep today's refusal.
// - Slot-level in-flight reservation queue: with ProxyOptions.reservationWaitMs > 0 (mutually exclusive with
//   reservationBoundRetry; off by default, enabled by review-units), when a call's worst case fits the slot's remaining
//   settled allowance (and the lease is not capped) but exceeds the slot's allowance only because of other calls still in
//   flight on the same slot, the proxy queues the request until an in-flight call settles (or reservationWaitMs elapses or
//   the client aborts). Real allowance exhaustion still returns 402 E_ALLOWANCE immediately without waiting.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dlopen, FFIType } from "bun:ffi";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, rmSync, writeSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { docAnchor, type ReasonCode } from "../../errors/codes.ts";
import type { CallOutcome, CellAttempt, LedgerReply, ReservationLedger, TokenUsage } from "../../types.ts";
import { countedInputTokens, countPlan } from "../pricing/input-count.ts";
import { chatPrice, DEFAULT_CACHE_RESERVE_MARGIN, isZeroUsage, maskMarkers, openRouterBilledMicros, openRouterRouting, outputCapFields, PriceError, priceRequest, quoteClientValue, refuseRequestShape, removeWebSearchTools, reservationMicros, sseBilledMicros, sseUsage, UNQUOTED, usageCost, warmReservationMicros, type MeteredProvider, type RequestPrice, type SseWireFormat } from "../pricing/prices.ts";
import { findLeaks } from "./sanitize.ts";

export const UPSTREAM: Record<MeteredProvider, string> = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com", openrouter: "https://openrouter.ai/api", typesafe: "https://api.typesafe.ai" };
/**
 * Routes the proxy serves. A free route costs nothing at the provider, so it is forwarded without a reservation. An estimate
 * route is answered by the proxy itself and sent nowhere.
 */
const ROUTES: Record<MeteredProvider, Array<{ method: string; path: RegExp; query?: RegExp; free?: true; estimate?: true }>> = {
  anthropic: [
    { method: "POST", path: /^\/v1\/messages$/ },
    { method: "POST", path: /^\/v1\/messages\/count_tokens$/, free: true },
    { method: "GET", path: /^\/v1\/models(\/[^/]+)?$/, free: true },
  ],
  openai: [
    { method: "POST", path: /^\/v1\/chat\/completions$/ },
    { method: "POST", path: /^\/v1\/responses$/ },
    { method: "GET", path: /^\/v1\/models(\/[^/]+)?$/, free: true },
  ],
  openrouter: [
    { method: "POST", path: /^\/v1\/messages$/ },
    { method: "POST", path: /^\/v1\/messages\/count_tokens$/, free: true, estimate: true },
    { method: "POST", path: /^\/v1\/chat\/completions$/ },
    { method: "POST", path: /^\/v1\/responses$/ },
    { method: "GET", path: /^\/v1\/models$/, free: true },
    // A generation record, read by id only: the tbv driver checks an unsettled send's cost before releasing it.
    { method: "GET", path: /^\/v1\/generation$/, query: /^\?id=[A-Za-z0-9_-]+$/, free: true },
  ],
  typesafe: [
    { method: "POST", path: /^\/v1\/systemone$/ },
    { method: "GET", path: /^\/v1\/models$/, free: true },
  ],
};
const KEY_ENV: Record<MeteredProvider, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY", typesafe: "TYPESAFE_API_KEY" };

/** True when the proxy has a route and a price row for the model, as in routable("openrouter", "particle-ai/particle-1"). Preflight checks each model with it. */
export function routable(provider: string, model: string): boolean {
  return Object.hasOwn(ROUTES, provider) && chatPrice(`${provider}:${model}`) !== undefined;
}

const DROPPED_HEADERS = ["host", "content-length", "accept-encoding", "connection", "authorization", "x-api-key", "api-key", "openai-organization", "openai-project", "cookie", "proxy-authorization"];
const MANAGEMENT_HEADER = "x-gstack-evals-management";
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
/**
 * The least a slot's own per-call output cap (BindRequest.max_output_tokens) may be. Below it some reasoning models
 * answer 200 with no content, having spent the whole cap thinking, so a smaller cap is refused at bind and the proxy
 * never lowers a request's cap toward what is left of a session's output cap.
 */
export const MIN_SLOT_MAX_OUTPUT_TOKENS = 16_384;
/** Conservative warm-cache TTL windows for cache-aware reservation: 4m for 5m ephemeral caches, 50m for 1h ephemeral caches. */
export const WARM_CACHE_TTL_5M_MS = 4 * 60 * 1000;
export const WARM_CACHE_TTL_1H_MS = 50 * 60 * 1000;
/** Under allowanceCode DR_ALLOWANCE_STOP, an upstream 5xx that reports no usage settles at $0, journaled with this reason. */
export const NO_USAGE_5XX_REASON = "a 5xx without usage settles at $0 under DR_ALLOWANCE_STOP; shadow_micros is the reservation it would have charged";
/** How long finalize waits for in-flight calls by default, and the most the management socket lets a caller ask for. */
export const FINALIZE_TIMEOUT_MS = 30_000;
export const FINALIZE_MAX_MS = 120_000;
/** One provider call may run this long, unless its client gives up before the provider answers, which aborts it; long reasoning calls exceed Bun's own 300-second fetch timeout, which is off. */
export const UPSTREAM_DEADLINE_MS = 900_000;
/** How long a free input-token count may take before the call reserves at its byte bound instead. */
export const COUNT_TIMEOUT_MS = 10_000;
/** A zstd request body that decodes past this many bytes is refused, and decoding stops there. */
export const MAX_DECODED_BODY_BYTES = 16 * 1024 * 1024;
const NO_TOKENS: TokenUsage = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };
/** A reserve line's input_count record for a call reserved at its byte bound instead of a count. */
const byteFallback = (counter: "anthropic" | "openai", tokens: number, reason: string) => ({ counter, count: null, tokens, byte_tokens: tokens, fallback: reason });
const shortRoute = (rid: string) => `reservation ${rid} on this route used more input than its count reserved, so the route reserves at its byte bound`;
const usd = (micros: number) => `$${(micros / 1e6).toFixed(6)}`;
/** Reserve refusals that, under ReservationLedger's contract, mean the ledger holds nothing under the idempotency key. */
const NOTHING_HELD = new Set(["CAP_STOP", "E_LEASE_CLOSED", "E_LEDGER_MISSING"]);

/** Claude 4.5 and older answer inference_geo with a 400. A model id this cannot read is pinned, since an unpinned call may bill above the table. */
function acceptsInferenceGeo(model: string): boolean {
  if (/[^a-z0-9.-]/.test(model)) return true;
  const version = /^claude-(?:[a-z]+-)?(\d+)(?:[-.](\d{1,2}))?(?=-|$)/.exec(model);
  return !version || Number(version[1]) * 100 + Number(version[2] ?? 0) > 405;
}

type Send = (input: string, init: RequestInit) => Promise<Response>;

/**
 * flock(2) through libc, non-blocking and exclusive. The kernel drops the lock when its descriptor closes or its process
 * dies, so a lock is never stale and nothing ever takes one over.
 */
let libc: { symbols: { flock: (fd: number, operation: number) => number } } | null = null;
const LOCK_EX_NB = 2 | 4;

/**
 * Holds <journal>.lock with flock on a kept descriptor, so one proxy or one reconcile holds a journal at a time, in this
 * process or another. The file stays on disk and records the holder's pid for the refusal message only. Closing the
 * returned descriptor releases the lock.
 */
function lockJournal(journal: string): number {
  const lock = `${journal}.lock`;
  libc ??= dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  const fd = openSync(lock, "a+", 0o600);
  if (libc.symbols.flock(fd, LOCK_EX_NB) !== 0) {
    const holder = Buffer.alloc(16);
    const read = readSync(fd, holder, 0, holder.length, 0);
    closeSync(fd);
    throw new Error(`E_USAGE: metering proxy: the journal ${journal} is held by another proxy or reconcile (process ${holder.subarray(0, read).toString("utf8").trim() || "unknown"}) through ${lock}; stop that proxy or let its reconcile finish`);
  }
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, String(process.pid));
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** The preregistered retry budget per call: at most attempts sends, and no new attempt after elapsed_ms. */
export interface RetryBudget {
  attempts: number;
  elapsed_ms: number;
}

export interface ProxyOptions {
  ledger: ReservationLedger;
  leaseId: string;
  /** The trial network address: a loopback or private IP literal. */
  host: string;
  port?: number;
  /** The evaluator-side unix socket for bind, unbind and finalize. */
  managementSocket: string;
  managementToken: string;
  /** Append-only ndjson journal of call requests and outcomes. It holds no request body, bearer or key, and of an answer only a non-2xx answer's allow-listed error fields (upstreamBody). */
  journal: string;
  retry: RetryBudget;
  /** Where provider keys come from (defaults to process.env). */
  env?: Record<string, string | undefined>;
  fetch?: Send;
  /** Output-token cap injected when a request names none; a request naming more is refused unless clampMaxOutputTokens is true. */
  maxOutputTokens?: number;
  /** Clamp client-supplied output-token fields above maxOutputTokens down to maxOutputTokens (enforced upstream) instead of refusing with 400 E_ALLOWANCE. Off by default. */
  clampMaxOutputTokens?: boolean;
  /** Opt-in warm-slot cache-aware input reservation: after a slot confirms a cache hit/write on the same provider+model within the cache TTL, reserve confirmed cached tokens (less cacheReserveMargin) at cache_read instead of cache_write. Permanently reverts that slot to worst-case reservation if an upstream cache eviction causes spent_micros > max_micros. Off by default. */
  cacheAwareReserve?: boolean;
  /** Fraction of confirmed cached tokens still reserved at full worst-case input/cache_write rate when cacheAwareReserve is enabled (defaults to DEFAULT_CACHE_RESERVE_MARGIN = 0.1). */
  cacheReserveMargin?: number;
  /** Clock used for warm-cache TTL checks (defaults to Date.now). */
  now?: () => number;
  /** Strings that must never leave the cell (hidden facts, answer keys); a body carrying one is refused. */
  forbiddenMarkers?: string[];
  /** Refuse with E_PROXY_SERVER_TOOL, before pricing, any request whose tools list carries a provider-side tool (a typed tool other than custom, such as web_search). Off by default; the state machines family turns it on for its stages. */
  refuseServerTools?: boolean;
  /** Copy these top-level fields of a slot's first paid request whose tools list is non-empty, as the client sent them (null for a field it left out), into the slot's meter as first_request. Off by default; the pstack-checks family turns it on for its stages to record each session's effort and thinking fields. */
  firstRequestFields?: string[];
  /** Copy these top-level fields of every paid request, as the client sent them (null for a field it left out), into its request line in the journal as fields. Off by default; the Codex hooks eval turns it on for reasoning, to read every request's effort. */
  requestFields?: string[];
  /** Remove the hosted web_search tool from the requests of each slot's voices (BindRequest.voices) instead of refusing them, journaled per request as a tool_removed line. Off by default; the review-models eval turns it on for its gstack cells. */
  removeVoiceWebSearch?: boolean;
  /** Answer an allowance refusal that only in-flight reservations cause with a retryable 429 E_H2H_RESERVATION_BOUND, counted in Meter.reservation_bound and not in allowance_stops. Off by default; the head-to-head turns it on for its stages. */
  reservationBoundRetry?: boolean;
  /** Wait up to this many ms for in-flight reservations on the same slot to settle when settled spend plus this call's worst case fits the slot's allowance (and the lease is not capped), instead of returning 402 E_ALLOWANCE immediately. Off (0) by default; review-units enables it. Mutually exclusive with reservationBoundRetry. */
  reservationWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The code a slot's allowance refusal carries: E_ALLOWANCE (402, the default) or DR_ALLOWANCE_STOP (403, decision routing). */
  allowanceCode?: "E_ALLOWANCE" | "DR_ALLOWANCE_STOP";
  /** When true, an upstream 5xx that reports no usage settles at $0 with shadow_micros instead of charging its reservation (still reserves before send and bills when usage is present). Off by default. */
  freeNoUsage5xx?: boolean;
  /**
   * Sends the free input-token counts that size a paid call's input reservation (countPlan). Defaults to fetch when the
   * proxy sends upstream itself; a proxy given fetch and no count counts nothing and reserves every call at its byte bound,
   * so a stub's or tap's record of upstream sends stays as it was.
   */
  count?: Send;
  /** How long a count may take before the call reserves at its byte bound instead (COUNT_TIMEOUT_MS by default). */
  countTimeoutMs?: number;
}

export interface BindRequest {
  cell: Omit<CellAttempt, "meter_id">;
  /** provider:model ids this slot may call, such as anthropic:claude-opus-5-5. */
  models: string[];
  /** The slot's allowance in integer micro-dollars. */
  allowance_micros: number;
  /** Runner-only strings that this slot's calls must never carry, added to ProxyOptions.forbiddenMarkers for this slot only. */
  forbidden_markers?: string[];
  /** The provider:model ids among models that are this slot's deciders; on a DR_ALLOWANCE_STOP proxy only their requests can stop on the canary. */
  deciders?: string[];
  /** The forbidden_markers entry that is this slot's planted canary; a DR_ALLOWANCE_STOP proxy needs it whenever forbidden_markers is set. */
  canary?: string;
  /** The provider:model ids among models that are this slot's cross-family voice; with ProxyOptions.removeVoiceWebSearch their requests lose a web_search tool instead of being refused. */
  voices?: string[];
  /**
   * This slot's own per-call output cap, in place of ProxyOptions.maxOutputTokens: a request that names none gets it, and
   * one that asks for more is clamped to it, never refused. At least MIN_SLOT_MAX_OUTPUT_TOKENS. Other slots keep the
   * proxy's cap, so a cap for one model under test never reaches a judge's slot or another model's.
   */
  max_output_tokens?: number;
  /**
   * The most output and reasoning tokens this slot's settled calls may total. Once they reach it, the slot's next paid
   * request is refused before dispatch with E_OUTPUT_CAP: nothing is reserved, so the ledger never records a cap stop
   * for it. A call already in flight always finishes, so the total can pass the cap by what the calls in flight at that
   * moment go on to use, each at most its own per-call cap.
   */
  session_output_cap?: number;
  /** Optional call category stamped onto reserve, request, outcome and refusal journal lines to distinguish preflight probes from task sends. */
  call_kind?: "task" | "preflight_probe";
}

export interface Binding {
  slot: string;
  /** The per-session bearer: hand it to the agent's env only, never to a file or a log. */
  token: string;
  meter_id: string;
}

export interface Meter {
  meter_id: string;
  /** Spend in integer micro-dollars, unknown sends at their full reservation. */
  micros: number;
  /** Paid attempts sent upstream, retries included. */
  requests: number;
  /** Sends with no recorded outcome; each keeps its full reservation. */
  unknown: number;
  /** Of those, the sends whose answer never arrived whole: the send failed after it may have reached the provider, the body was lost, or the stream broke. A reply that arrived whole with no usage in it is unknown but not lost. */
  lost_answers?: number;
  /** Requests from this slot's bearer that the proxy refused. */
  refused: number;
  /** The distinct reason codes of those refusals, in the order first met. */
  refusals: string[];
  /** Refusals at the slot's allowance check, the only refusal that is an allowance stop; E_ALLOWANCE also names other refusals (route, model, body, output cap, price). */
  allowance_stops: number;
  /** Outcomes the journal failed to record or the ledger did not acknowledge; reconcileJournal settles them. */
  unsettled: number;
  by_model: Record<string, { micros: number; requests: number }>;
  /** Settled upstream calls whose returned response model differed from the requested model. Absent when 0. */
  model_mismatches?: number;
  /** Settled successful 2xx upstream calls that returned valid usage without any observable response model field. Absent when 0. */
  missing_response_models?: number;
  upstream: { statuses: Record<string, number>; failed: number };
  /** Calls still in flight when finalize timed out. */
  undrained: number;
  /** The most worst-case reservation, in micro-dollars, this meter's calls held in flight at once: each call holds its full worst case until it settles. */
  peak_inflight_micros: number;
  /** The most calls in flight at once. */
  peak_inflight_calls: number;
  /** The most prompt tokens one call's usage reported (input plus cache read plus cache write), or null when no call reported usage. */
  largest_prompt: number | null;
  /** The most request bytes per reported prompt token over the calls that reported usage, or null when none did. */
  bytes_per_token: number | null;
  /** The cache-write modes the priced requests asked for (priceRequest's cacheWrite), distinct, in the order none, 5m, 1h that the scorer's row contract reads. */
  cache_write: string[];
  /** With ProxyOptions.firstRequestFields only: those fields of the slot's first paid request with a non-empty tools list. Absent when it sent none. */
  first_request?: Record<string, unknown>;
  /** With ProxyOptions.reservationBoundRetry only: allowance refusals that only the slot's calls still in flight caused, answered as retryable. Absent before the first. */
  reservation_bound?: number;
  /** With ProxyOptions.removeVoiceWebSearch only: web_search tools removed from the voice's requests. Absent before the first. */
  web_search_removed?: number;
  /** With ProxyOptions.cacheAwareReserve only: settled calls whose upstream cache eviction caused spent_micros > reserved max_micros. Absent before the first. */
  cache_evictions?: number;
  /**
   * On a slot bound with max_output_tokens or session_output_cap only: the two caps (null for the one not set), the
   * output and reasoning tokens the slot's settled calls total, and the requests refused with E_OUTPUT_CAP. Those
   * refusals are in refused and refusals too, and never in allowance_stops.
   */
  output_caps?: { max_output_tokens: number | null; session_output_cap: number | null; output_tokens: number; stops: number };
}

interface WarmCacheState {
  provider: MeteredProvider;
  model: string;
  ttlMode: "5m" | "1h";
  sentAt: number;
  cachedTokens: number;
  prefixHashes: string[];
}

interface Slot {
  id: string;
  tokenHash: Buffer;
  cell: CellAttempt;
  models: Set<string>;
  markers: string[];
  deciders: Set<string>;
  voices: Set<string>;
  canary: string | null;
  allowanceMicros: number;
  /** Spent plus reserved plus unknown, in micro-dollars. */
  committedMicros: number;
  /** Paid calls started on this slot; with the attempt number it makes each reserve's idempotency key. */
  calls: number;
  /** Worst-case micro-dollars and calls reserved and not yet settled. */
  inflightMicros: number;
  inflightCalls: number;
  /** Waiters blocked on transient in-flight reservations releasing on this slot (when reservationWaitMs > 0). */
  slotWaiters: Set<() => void>;
  /** OpenRouter answers this slot was sent, by the answer's own id (the Messages body's id or its stream's message_start id, which Claude Code logs), each with the X-Generation-Id header OpenRouter sent with it, or null when it sent none. */
  answers: Map<string, string | null>;
  /** Most recent confirmed prompt cache state on this slot, cleared on cache miss, unknown outcome, or eviction. */
  warmCache: WarmCacheState | null;
  /** Set permanently once a warm-reserved call on this slot experiences an upstream cache eviction overrun; forces full worst-case reservation for the slot's remaining life. */
  cacheEvicted: boolean;
  /** The slot's own per-call output cap and session output cap (BindRequest), or null. */
  maxOutputTokens: number | null;
  sessionOutputCap: number | null;
  /** Output plus reasoning tokens of the slot's settled calls, the count the session output cap is held against. */
  outputTokens: number;
  /** Optional call category stamped on journal lines for this slot. */
  callKind?: "task" | "preflight_probe";
}

interface CallContext {
  slot: Slot;
  provider: MeteredProvider;
  route: string;
  model: string;
  source: string | null;
  secrets: string[];
  /** The markers a request carried past the tripwire on a DR_ALLOWANCE_STOP proxy, or in a refused route's path: a refusal masks them in the client values it quotes. */
  marked?: string[];
  /** The bytes of the request body sent upstream, once priced. */
  bytes?: number;
  /** When the current attempt was sent, for its outcome line's latency_ms. */
  sentAt?: number;
  /** Injected-clock send timestamp for warm-cache TTL tracking. */
  warmSentAt?: number;
  /** Cacheable prefix hashes for this request, used to validate prefix continuity before granting warm-slot reservation. */
  prefixHashes?: { all: string[]; cached: string[] };
  /** The input tokens a free count reserved for this call, and the counted route (provider and route) a short count stops. */
  counted?: { route: string; counter: "anthropic" | "openai"; tokens: number };
  /** The priced request's cacheWrite mode ("none" | "5m" | "1h"), used to classify warm-cache TTL on settlement. */
  cacheWrite?: RequestPrice["cacheWrite"];
  /** True only when every Anthropic cache_control breakpoint on this request uses ttl "1h" (mixed 5m+1h stays conservative 5m). */
  allCache1h?: boolean;
  /** Set on the current attempt when warm-slot cache-aware reservation discounted the slot allowance check below cold worst case. */
  warmReserve?: { warmCachedTokens: number; worstMicros: number; warmMicros: number };
  /** Set when the proxy removed a web_search tool from this request: the id its tool_removed line and the call's later lines carry. */
  requestId?: string;
}

const hash = (secret: string) => createHash("sha256").update(secret).digest();
const hashHex = (text: string) => createHash("sha256").update(text).digest("hex");

function stripCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      if (k === "cache_control") continue;
      out[k] = stripCacheControl((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function hasCacheControl(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCacheControl);
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "cache_control" && v !== undefined && v !== null) return true;
      if (hasCacheControl(v)) return true;
    }
  }
  return false;
}

function allBreakpointsAre1h(value: unknown): boolean {
  let found = 0;
  let all1h = true;
  const walk = (v: unknown): void => {
    if (!all1h) return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (k === "cache_control" && child !== undefined && child !== null) {
          found++;
          const ttl = typeof child === "object" && !Array.isArray(child) ? (child as Record<string, unknown>).ttl : undefined;
          if (ttl !== "1h") all1h = false;
        } else {
          walk(child);
        }
      }
    }
  };
  walk(value);
  return found > 0 && all1h;
}

function cachePrefixHashes(provider: MeteredProvider, route: string, body: Record<string, unknown>): { all: string[]; cached: string[] } {
  const seg = (label: string, v: unknown) => hashHex(label + ":" + JSON.stringify(stripCacheControl(v ?? null)));
  if (provider === "anthropic" || route === "/v1/messages") {
    const items: Array<{ hash: string; bp: boolean }> = [];
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      for (let i = 0; i < body.tools.length; i++) {
        const edge = i === body.tools.length - 1 ? "last" : "mid";
        items.push({ hash: seg("tool:" + i + ":" + edge, body.tools[i]), bp: hasCacheControl(body.tools[i]) });
      }
    } else {
      items.push({ hash: seg("tools", body.tools), bp: hasCacheControl(body.tools) });
    }
    if (Array.isArray(body.system) && body.system.length > 0) {
      for (let i = 0; i < body.system.length; i++) {
        const edge = i === body.system.length - 1 ? "last" : "mid";
        items.push({ hash: seg("sys:" + i + ":" + edge, body.system[i]), bp: hasCacheControl(body.system[i]) });
      }
    } else {
      items.push({ hash: seg("system", body.system), bp: hasCacheControl(body.system) });
    }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m && typeof m === "object" && !Array.isArray(m) && Array.isArray((m as Record<string, unknown>).content)) {
        const rec = m as Record<string, unknown>;
        const content = rec.content as unknown[];
        const meta: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) if (k !== "content") meta[k] = v;
        if (content.length === 0) {
          items.push({ hash: seg("m" + i + ":empty", meta), bp: hasCacheControl(meta) });
        } else {
          items.push({ hash: seg("m" + i + ":hdr", meta), bp: hasCacheControl(meta) });
          for (let j = 0; j < content.length; j++) {
            const edge = j === content.length - 1 ? "last" : "mid";
            items.push({ hash: seg("m" + i + ":b" + j + ":" + edge, content[j]), bp: hasCacheControl(content[j]) });
          }
        }
      } else {
        items.push({ hash: seg("m" + i, m), bp: hasCacheControl(m) });
      }
    }
    let lastBp = -1;
    for (let i = 0; i < items.length; i++) if (items[i]!.bp) lastBp = i;
    if (body.cache_control !== undefined && body.cache_control !== null) lastBp = items.length - 1;
    const all = items.map((x) => x.hash);
    return { all, cached: lastBp >= 0 ? all.slice(0, lastBp + 1) : [] };
  }
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) return { all: [], cached: [] };
  if (body.conversation !== undefined && body.conversation !== null) return { all: [], cached: [] };
  const items: string[] = [seg("tools", body.tools), seg("instructions", body.instructions)];
  if (Array.isArray(body.messages)) for (let i = 0; i < body.messages.length; i++) items.push(seg("m" + i, body.messages[i]));
  else if (Array.isArray(body.input)) for (let i = 0; i < body.input.length; i++) items.push(seg("in" + i, body.input[i]));
  else if (typeof body.input === "string") items.push(seg("in", body.input));
  return { all: items, cached: items };
}

function prefixMatches(cached: readonly string[], currentAll: readonly string[]): boolean {
  if (!cached.length || currentAll.length < cached.length) return false;
  for (let i = 0; i < cached.length; i++) if (currentAll[i] !== cached[i]) return false;
  return true;
}
/** A marker hit's slot cell and each marker's index and sha256 prefix, never its text. */
const hitFields = (slot: Slot, leaks: string[]) => {
  const { run_id, arm, task, model, trial, attempt } = slot.cell;
  return { cell: { run_id, arm, task, model, trial, attempt }, markers: leaks.map(m => ({ index: slot.markers.indexOf(m), sha256: createHash("sha256").update(m).digest("hex").slice(0, 12) })) };
};
/** The reasons the tripwire's DR_CUSTODY_HIT and E_TRIPWIRE refusal lines give for n markers. */
const custodyReason = (n: number) => `the request carries ${n} runner-only marker(s); custody hit, the run stops`;
const tripwireReason = (n: number) => `the request carries ${n} forbidden marker(s); the cell is invalid`;
const sameSecret = (expected: Buffer, presented: string | null) => presented !== null && timingSafeEqual(expected, hash(presented));
const newMeter = (meter_id: string): Meter => ({ meter_id, micros: 0, requests: 0, unknown: 0, lost_answers: 0, refused: 0, refusals: [], allowance_stops: 0, unsettled: 0, by_model: {}, upstream: { statuses: {}, failed: 0 }, undrained: 0, peak_inflight_micros: 0, peak_inflight_calls: 0, largest_prompt: null, bytes_per_token: null, cache_write: [] });

const GENERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** An answer's own id: the JSON body's id, or in a stream the message_start event's message.id (or a chat chunk's id). */
function answerId(text: string, stream: boolean): string | null {
  const pick = (v: any) => (typeof v === "string" && GENERATION_ID.test(v) ? v : null);
  if (!stream) {
    try {
      return pick((JSON.parse(text) as { id?: unknown })?.id);
    } catch {
      return null;
    }
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    let event: Record<string, any>;
    try {
      event = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    const id = pick(event?.type === "message_start" ? event?.message?.id : event?.type === undefined ? event?.id : undefined);
    if (id) return id;
  }
  return null;
}

const RESPONSE_MODEL_DATE_SUFFIX = /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

/** Extracts the provider-returned model id from a JSON body or SSE stream (null when absent or unparseable). */
export function extractResponseModel(text: string, stream: boolean, wire?: SseWireFormat): string | null {
  const pick = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const trimmed = v.trim();
    return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : null;
  };
  if (!stream) {
    try {
      const parsed = JSON.parse(text) as { model?: unknown; response?: { model?: unknown }; message?: { model?: unknown } } | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return pick(parsed.model) ?? pick(parsed.response?.model) ?? pick(parsed.message?.model);
    } catch {
      return null;
    }
  }
  let terminalResponsesModel: string | null = null;
  let fallbackResponsesModel: string | null = null;
  let anthropicModel: string | null = null;
  let chatModel: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let event: Record<string, any>;
    try {
      const parsed = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      event = parsed;
    } catch {
      continue;
    }
    const type = typeof event.type === "string" ? event.type : undefined;
    if ((wire === undefined || wire === "anthropic_messages") && type === "message_start") {
      const m = pick(event.message?.model);
      if (m) anthropicModel = m;
    }
    if (wire === undefined || wire === "openai_responses") {
      const m = pick(event.response?.model);
      if (m) {
        if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
          terminalResponsesModel = m;
        } else if (!fallbackResponsesModel) {
          fallbackResponsesModel = m;
        }
      }
    }
    if ((wire === undefined || wire === "openai_chat") && type === undefined) {
      const m = pick(event.model);
      if (m) chatModel = m;
    }
  }
  if (wire === "anthropic_messages") return anthropicModel;
  if (wire === "openai_responses") return terminalResponsesModel ?? fallbackResponsesModel;
  if (wire === "openai_chat") return chatModel;
  return terminalResponsesModel ?? fallbackResponsesModel ?? anthropicModel ?? chatModel;
}

/** True when an upstream returned model matches the requested model (exact match or dated snapshot of the exact requested model). */
export function responseModelMatchesRequested(provider: MeteredProvider, requested: string, returned: string): boolean {
  const req = requested.trim();
  const ret = returned.trim();
  if (!req || !ret) return false;
  if (ret === req) return true;
  const reqBase = provider === "openrouter" ? req.split(":")[0]! : req;
  if (ret === reqBase) return true;
  if (ret.startsWith(reqBase + "-") && RESPONSE_MODEL_DATE_SUFFIX.test(ret.slice(reqBase.length + 1))) return true;
  return false;
}

const TRIAL_NETWORKS = new BlockList();
for (const [net, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) TRIAL_NETWORKS.addSubnet(net, bits, "ipv4");
TRIAL_NETWORKS.addAddress("::1", "ipv6");
TRIAL_NETWORKS.addSubnet("fc00::", 7, "ipv6");

/** True for an IP literal on a loopback or private range (127/8, 10/8, 172.16/12, 192.168/16, ::1, fc00::/7). Never a hostname or a wildcard. */
export function isTrialNetworkHost(host: string): boolean {
  const h = host.trim().replace(/^\[(.*)\]$/, "$1");
  const version = isIP(h);
  return version !== 0 && TRIAL_NETWORKS.check(h, version === 4 ? "ipv4" : "ipv6");
}

/**
 * A refusal as problem-details JSON. detail starts with the code, like every gstack-evals error line. With errorType the body
 * also carries an error object in the shape provider SDKs read ({type, code, message}), so the code reaches the caller's
 * exception message.
 */
export function problem(code: ReasonCode, status: number, detail: string, errorType?: string, headers: Record<string, string> = {}): Response {
  const text = `${code}: metering proxy: ${detail}`;
  const body = { type: `https://github.com/garrytan/gstack-evals/blob/main/${docAnchor(code)}`, title: code, status, code, detail: text, ...(errorType ? { error: { type: errorType, code, message: text } } : {}) };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/problem+json", ...headers } });
}

/** The retry-after a reservation-bound refusal names, in seconds: long enough for a call in flight to settle. */
export const RESERVATION_RETRY_AFTER_S = 20;

/** Default bounded wait (ms) for transient same-slot in-flight reservations when slot queueing is enabled. */
export const DEFAULT_RESERVATION_WAIT_MS = 120_000;

/** An error's message with its nested causes, every secret replaced. */
export function scrubbedCause(error: unknown, secrets: readonly string[]): string {
  const parts: string[] = [];
  for (let e: unknown = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) parts.push(e instanceof Error ? e.message : String(e));
  return secrets.reduce((text, s) => (s ? text.split(s).join("[redacted]") : text), parts.join(": ")).slice(0, 500);
}

/** The bytes of a non-2xx answer's error fields the journal keeps. */
export const UPSTREAM_BODY_BYTES = 4096;

/** The characters of each error string the journal keeps. */
const UPSTREAM_FIELD_CHARS = 512;

/** A run this long shared with one of the request's own strings marks an answer that repeats the request. */
const ECHO_CHARS = 24;

/**
 * What the journal keeps of a non-2xx answer: a fixed allow-list of its error fields (error.code, error.type,
 * error.metadata.failed_routing_step and error.metadata.provider_name), plus only the byte lengths of error.message and
 * error.metadata.raw, so no free-text field is journaled. Each kept string has every secret redacted and is cut to UPSTREAM_FIELD_CHARS
 * characters; one that repeats ECHO_CHARS characters of any string in the request other than its model id (a prompt quoted
 * back) is replaced by a note of its size. The whole is cut to UPSTREAM_BODY_BYTES bytes at a whole character. An answer
 * that is not a JSON object (an array included), or that cannot be measured, is kept only as a note of its size.
 */
export function upstreamBody(text: string, request: unknown, secrets: readonly string[]): string {
  const bytes = Buffer.byteLength(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return `[not a JSON object, ${bytes} bytes]`;
  try {
    const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
    const model = (request as { model?: unknown } | null | undefined)?.model;
    const requestTexts = decodedStrings(request).filter(s => s !== model).flatMap(s => [s, JSON.stringify(s).slice(1, -1)]);
    const field = (v: unknown): unknown => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v !== "string") return undefined;
      const cut = secrets.reduce((t, s) => (s ? t.split(s).join("[redacted]") : t), v).slice(0, UPSTREAM_FIELD_CHARS);
      const runs = new Set<string>();
      for (let i = 0; i + ECHO_CHARS <= cut.length; i++) runs.add(cut.slice(i, i + ECHO_CHARS));
      for (const s of requestTexts) for (let i = 0; i + ECHO_CHARS <= s.length; i++) if (runs.has(s.slice(i, i + ECHO_CHARS))) return `[withheld: it repeats the request's text, ${Buffer.byteLength(v)} bytes]`;
      return cut;
    };
    const size = (v: unknown) => (v === undefined ? undefined : Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v)));
    const error = record((parsed as Record<string, unknown>).error);
    const metadata = record(error.metadata);
    const kept = {
      code: field(error.code),
      type: field(error.type),
      message_bytes: size(error.message),
      metadata: {
        failed_routing_step: field(metadata.failed_routing_step),
        provider_name: field(metadata.provider_name),
        raw_bytes: size(metadata.raw),
      },
    };
    if (Object.values(kept.metadata).every(v => v === undefined)) delete (kept as { metadata?: unknown }).metadata;
    const json = Buffer.from(JSON.stringify({ error: kept }));
    let end = Math.min(json.length, UPSTREAM_BODY_BYTES);
    if (end < json.length) while (end > 0 && (json[end]! & 0xc0) === 0x80) end--;
    return json.subarray(0, end).toString("utf8");
  } catch {
    return `[unreadable, ${bytes} bytes]`;
  }
}

/** Every string a parsed JSON value holds, keys included, decoded from its escapes, so the tripwire sees what the provider will read. */
function decodedStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) decodedStrings(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      decodedStrings(v, out);
    }
  }
  return out;
}

/** Everything the tripwire reads in a request: the route, the query string and every header, each raw and percent-decoded, the body as sent, and the strings its parsed JSON holds. */
function tripwireText(req: Request, route: string, raw: string, strings: string[]): string {
  const url = new URL(req.url);
  const headerText = [...req.headers].flat();
  return [route, percentDecoded(route), url.search, percentDecoded(url.search), ...[...url.searchParams].flat(), ...headerText, ...headerText.map(percentDecoded), raw, ...strings].join("\n");
}

/**
 * The strings decodedStrings returns, walked with an explicit stack instead of recursion, so a body nested deeper than the
 * call stack is still read. The tripwire itself keeps decodedStrings, so a body too deep for it keeps its 500 answer.
 */
function walkedStrings(value: unknown): string[] {
  const out: string[] = [];
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) stack.push(x);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        stack.push(x);
      }
    }
  }
  return out;
}

function presentedCredential(req: Request): string | null {
  const apiKey = req.headers.get("x-api-key");
  if (apiKey) return apiKey;
  const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i);
  return bearer ? bearer[1]!.trim() : null;
}

const outputFields = outputCapFields;

/** Decodes each run of percent escapes on its own, so one malformed escape cannot hide the rest of the string. */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

function retryDelayMs(res: Response, attempt: number): number {
  const ms = Number(res.headers.get("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const seconds = Number(res.headers.get("retry-after"));
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return Math.min(1000 * 2 ** (attempt - 1), 30_000);
}

export class MeteringProxy {
  private trial: ReturnType<typeof Bun.serve> | null = null;
  private management: ReturnType<typeof Bun.serve> | null = null;
  private journalFd: number | null = null;
  private journalTorn = false;
  private journalLock: number | null = null;
  private slots = new Map<string, Slot>();
  /** Every marker a slot has been bound with, open or closed: a slot denial masks them all. */
  private slotMarkers = new Set<string>();
  private meters = new Map<string, Meter>();
  private inflight = new Map<string, number>();
  private waiters = new Map<string, Array<() => void>>();
  private pausedUntil: Record<MeteredProvider, number> = { anthropic: 0, openai: 0, openrouter: 0, typesafe: 0 };
  /** Counted routes (provider and route) a call's real input once ran past, with that call's reservation id: they reserve at the byte bound for the proxy's life. */
  private shortCounts = new Map<string, string>();
  private stopped = false;
  private leaseCapped = false;
  private managementHash: Buffer;

  constructor(private options: ProxyOptions) {
    if (!isTrialNetworkHost(options.host)) throw new Error(`E_USAGE: metering proxy: refusing to listen on ${options.host}; it binds only to a loopback or private IP on the trial network`);
    if (!(options.retry.attempts >= 1 && Number.isInteger(options.retry.attempts) && options.retry.elapsed_ms > 0)) throw new Error("E_USAGE: metering proxy: the retry budget needs attempts >= 1 and elapsed_ms > 0");
    if (options.managementToken.length < 16) throw new Error("E_USAGE: metering proxy: the management token must be at least 16 characters");
    if (options.maxOutputTokens !== undefined && (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0)) throw new Error("E_USAGE: metering proxy: maxOutputTokens must be a positive integer");
    if (options.cacheReserveMargin !== undefined && (!Number.isFinite(options.cacheReserveMargin) || options.cacheReserveMargin < 0 || options.cacheReserveMargin > 1)) throw new Error("E_USAGE: metering proxy: cacheReserveMargin must be a finite number in [0, 1]");
    if (options.reservationWaitMs !== undefined && (!Number.isSafeInteger(options.reservationWaitMs) || options.reservationWaitMs < 0)) throw new Error("E_USAGE: metering proxy: reservationWaitMs must be a non-negative integer");
    if (options.reservationWaitMs && options.reservationBoundRetry) throw new Error("E_USAGE: metering proxy: reservationWaitMs and reservationBoundRetry cannot both be set");
    this.managementHash = hash(options.managementToken);
  }

  get port(): number {
    return this.trial!.port as number;
  }

  /** Takes the journal's lock, then opens the journal and both listeners; a failure after the lock releases everything. */
  start(): void {
    this.stopped = false;
    this.leaseCapped = false;
    this.journalLock = lockJournal(this.options.journal);
    try {
      this.journalFd = openSync(this.options.journal, "a+", 0o600);
      const { size } = fstatSync(this.journalFd);
      const last = Buffer.alloc(1);
      this.journalTorn = size > 0 && readSync(this.journalFd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
      if (existsSync(this.options.managementSocket)) rmSync(this.options.managementSocket);
      this.management = Bun.serve({ unix: this.options.managementSocket, fetch: req => this.manage(req) });
      chmodSync(this.options.managementSocket, 0o600);
      this.trial = Bun.serve({ hostname: this.options.host, port: this.options.port ?? 0, idleTimeout: 0, fetch: (req, server) => this.handle(req, server.requestIP(req)?.address ?? null), error: () => problem("E_INTERNAL", 500, "the request failed before its slot was checked") });
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.slots.values()) this.wakeSlot(s);
    this.trial?.stop(true);
    this.management?.stop(true);
    this.trial = this.management = null;
    if (this.journalFd !== null) closeSync(this.journalFd);
    this.journalFd = null;
    rmSync(this.options.managementSocket, { force: true });
    if (this.journalLock !== null) closeSync(this.journalLock);
    this.journalLock = null;
  }

  bind(request: BindRequest): Binding {
    if (!request.models?.length || !Number.isSafeInteger(request.allowance_micros) || request.allowance_micros <= 0) throw new Error("E_USAGE: metering proxy: bind needs a non-empty models list and a positive integer allowance_micros");
    if (request.forbidden_markers !== undefined && (!Array.isArray(request.forbidden_markers) || request.forbidden_markers.some(m => typeof m !== "string" || !m))) throw new Error("E_USAGE: metering proxy: bind's forbidden_markers must be a list of non-empty strings");
    if (request.deciders !== undefined && (!Array.isArray(request.deciders) || request.deciders.some(m => typeof m !== "string" || !request.models.includes(m)))) throw new Error("E_USAGE: metering proxy: bind's deciders must be a list of ids from its models");
    if (request.canary !== undefined && (typeof request.canary !== "string" || !request.forbidden_markers?.includes(request.canary))) throw new Error("E_USAGE: metering proxy: bind's canary must be one of its forbidden_markers");
    if (request.voices !== undefined && (!Array.isArray(request.voices) || request.voices.some(m => typeof m !== "string" || !request.models.includes(m)))) throw new Error("E_USAGE: metering proxy: bind's voices must be a list of ids from its models");
    if (this.options.allowanceCode === "DR_ALLOWANCE_STOP" && request.forbidden_markers?.length && request.canary === undefined) throw new Error("E_USAGE: metering proxy: a decision-routing bind with forbidden_markers must name its canary");
    if (request.max_output_tokens !== undefined && (!Number.isSafeInteger(request.max_output_tokens) || request.max_output_tokens < MIN_SLOT_MAX_OUTPUT_TOKENS)) throw new Error(`E_USAGE: metering proxy: bind's max_output_tokens must be a whole number of at least ${MIN_SLOT_MAX_OUTPUT_TOKENS}`);
    if (request.session_output_cap !== undefined && (!Number.isSafeInteger(request.session_output_cap) || request.session_output_cap <= 0)) throw new Error("E_USAGE: metering proxy: bind's session_output_cap must be a positive whole number");
    for (const m of request.forbidden_markers ?? []) this.slotMarkers.add(m);
    const binding = { slot: `s_${randomBytes(9).toString("base64url")}`, token: `gse_${randomBytes(32).toString("base64url")}`, meter_id: `m_${randomBytes(12).toString("hex")}` };
    this.slots.set(binding.slot, { id: binding.slot, tokenHash: hash(binding.token), cell: { ...request.cell, meter_id: binding.meter_id }, models: new Set(request.models), markers: [...(request.forbidden_markers ?? [])], deciders: new Set(request.deciders ?? []), voices: new Set(request.voices ?? []), canary: request.canary ?? null, allowanceMicros: request.allowance_micros, committedMicros: 0, inflightMicros: 0, inflightCalls: 0, slotWaiters: new Set(), calls: 0, answers: new Map(), warmCache: null, cacheEvicted: false, maxOutputTokens: request.max_output_tokens ?? null, sessionOutputCap: request.session_output_cap ?? null, outputTokens: 0, ...(request.call_kind ? { callKind: request.call_kind } : {}) });
    const meter = newMeter(binding.meter_id);
    if (request.max_output_tokens !== undefined || request.session_output_cap !== undefined) meter.output_caps = { max_output_tokens: request.max_output_tokens ?? null, session_output_cap: request.session_output_cap ?? null, output_tokens: 0, stops: 0 };
    this.meters.set(binding.meter_id, meter);
    return binding;
  }

  /** Appends one fsynced preflight_probe summary record to the proxy journal, distinct from task sends and carrying no task data. */
  recordPreflightProbe(record: Record<string, unknown>): void {
    this.journal({ kind: "preflight_probe", ...record });
  }

  /** Closes the slot and revokes its bearer; calls already in flight finish and are metered. */
  unbind(slot: string): void {
    const existing = this.slots.get(slot);
    this.slots.delete(slot);
    if (existing) this.wakeSlot(existing);
  }

  private wakeSlot(slot: Slot): void {
    if (!slot.slotWaiters.size) return;
    const list = [...slot.slotWaiters];
    slot.slotWaiters.clear();
    for (const wake of list) wake();
  }

  private waitForSlotChange(slot: Slot, timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        slot.slotWaiters.delete(finish);
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      slot.slotWaiters.add(finish);
      timer = setTimeout(finish, timeoutMs);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  /** Waits for the meter's in-flight calls (at most timeoutMs), then removes and returns it. */
  async finalize(meterId: string, timeoutMs = FINALIZE_TIMEOUT_MS): Promise<Meter> {
    if (this.inflight.get(meterId)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([new Promise<void>(r => this.waiters.set(meterId, [...(this.waiters.get(meterId) ?? []), r])), new Promise<void>(r => (timer = setTimeout(r, timeoutMs)))]);
      clearTimeout(timer);
    }
    const meter = this.meters.get(meterId) ?? newMeter(meterId);
    meter.undrained = this.inflight.get(meterId) ?? 0;
    if (!meter.undrained) this.meters.delete(meterId);
    return meter;
  }

  private async manage(req: Request): Promise<Response> {
    if (!sameSecret(this.managementHash, req.headers.get(MANAGEMENT_HEADER))) return problem("E_SLOT_DENIED", 403, "the management socket needs its own credential; a trial bearer is never accepted here");
    let body: Record<string, any>;
    try {
      body = (await req.json()) as Record<string, any>;
    } catch {
      return problem("E_USAGE", 400, "the management body is not JSON");
    }
    const path = new URL(req.url).pathname;
    try {
      if (req.method === "POST" && path === "/bind") return Response.json(this.bind(body as BindRequest));
      if (req.method === "POST" && path === "/unbind" && typeof body.slot === "string") {
        this.unbind(body.slot);
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && path === "/finalize" && typeof body.meter_id === "string") {
        const timeout = body.timeout_ms ?? FINALIZE_TIMEOUT_MS;
        if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error("E_USAGE: metering proxy: finalize needs timeout_ms as a non-negative integer");
        return Response.json(await this.finalize(body.meter_id, Math.min(timeout, FINALIZE_MAX_MS)));
      }
    } catch (e) {
      return problem("E_USAGE", 400, (e as Error).message.replace(/^E_USAGE: metering proxy: /, ""));
    }
    return problem("E_USAGE", 404, `no management route ${req.method} ${path}`);
  }

  /** Appends one line and syncs it. After a failed write, the next line starts on a fresh line, so a torn line stays on its own. */
  private journal(line: Record<string, unknown>): void {
    if (this.journalFd === null) throw new Error("E_INTERNAL: metering proxy: the journal is not open");
    const bytes = Buffer.from(`${this.journalTorn ? "\n" : ""}${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
    try {
      for (let written = 0; written < bytes.length; ) written += writeSync(this.journalFd, bytes, written);
      fsyncSync(this.journalFd);
      this.journalTorn = false;
    } catch (e) {
      this.journalTorn = true;
      throw e;
    }
  }

  private meter(slot: Slot): Meter {
    const id = slot.cell.meter_id;
    let m = this.meters.get(id);
    if (!m) this.meters.set(id, (m = newMeter(id)));
    return m;
  }

  private async handle(req: Request, source: string | null): Promise<Response> {
    const path = new URL(req.url).pathname;
    const match = path.match(/^\/([A-Za-z0-9_-]+)\/(anthropic|openai|openrouter|typesafe)(\/.*)$/);
    const slot = match ? this.slots.get(match[1]!) : undefined;
    const credential = presentedCredential(req);
    if (!match || !slot || !sameSecret(slot.tokenHash, credential)) {
      const markers = [...(this.options.forbiddenMarkers ?? []), ...this.slotMarkers];
      const id = match ? maskMarkers(match[1]!, markers) : null;
      const reason = !match ? `no provider route ${quoteClientValue(path, "path", markers)}` : !slot ? `slot ${id} is not open` : `the credential presented is not slot ${id}'s bearer`;
      this.journal({ kind: "refusal", code: "E_SLOT_DENIED", slot: id, reason, source });
      return problem("E_SLOT_DENIED", 403, reason);
    }
    const meterId = slot.cell.meter_id;
    this.inflight.set(meterId, (this.inflight.get(meterId) ?? 0) + 1);
    let streaming = false;
    const done = () => {
      const n = (this.inflight.get(meterId) ?? 1) - 1;
      if (n > 0) return void this.inflight.set(meterId, n);
      this.inflight.delete(meterId);
      for (const wake of this.waiters.get(meterId) ?? []) wake();
      this.waiters.delete(meterId);
    };
    const ctx: CallContext = { slot, provider: match[2] as MeteredProvider, route: match[3]!, model: "", source, secrets: [credential!] };
    try {
      return await this.forward(req, ctx, () => ((streaming = true), done));
    } catch (e) {
      return problem("E_INTERNAL", 500, scrubbedCause(e, ctx.secrets).replace(/^[A-Z_]+: metering proxy: /, ""));
    } finally {
      if (!streaming) done();
    }
  }

  /** Journals a refusal line as refuse() writes it, with no answer and no count on the meter. */
  private refusalLine(ctx: CallContext, code: ReasonCode, reason: string, extra: Record<string, unknown> = {}): void {
    this.journal({ kind: "refusal", code, meter_id: ctx.slot.cell.meter_id, ...(ctx.slot.callKind ? { call_kind: ctx.slot.callKind } : {}), provider: ctx.provider, route: ctx.route, model: ctx.model || null, reason, source: ctx.source, ...(ctx.requestId ? { request_id: ctx.requestId } : {}), ...extra });
  }

  private refuse(ctx: CallContext, code: ReasonCode, status: number, reason: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
    ctx.model = maskMarkers(ctx.model, ctx.marked);
    const m = this.meter(ctx.slot);
    m.refused++;
    if (!m.refusals.includes(code)) m.refusals.push(code);
    this.refusalLine(ctx, code, reason, extra);
    return problem(code, status, reason, code === "DR_ALLOWANCE_STOP" ? "allowance_stop" : code === "E_H2H_RESERVATION_BOUND" ? "rate_limit_error" : undefined, headers);
  }

  /** Route allowlist, key, tripwire, model allowlist, a free route's request shape, output cap, price, then per attempt: rate-limit pause, allowance, journal, reserve, journal, send, settle. */
  private async forward(req: Request, ctx: CallContext, beginStream: () => () => void): Promise<Response> {
    const o = this.options;
    const { provider, route, slot } = ctx;
    const allowed = ROUTES[provider].find(r => r.method === req.method && r.path.test(route) && (!r.query || r.query.test(new URL(req.url).search)));
    const path = [route, percentDecoded(route)].join("\n");
    const inPath = findLeaks(path, [...(o.forbiddenMarkers ?? []), ...slot.markers]);
    const zstd = provider === "typesafe" && req.headers.get("content-encoding") === "zstd";
    /** The request body, zstd-decoded on the TypeSafe route, or null when it cannot be read or decoded. */
    const readBody = async (): Promise<string | null> => {
      try {
        return req.method === "GET" ? "" : zstd ? new TextDecoder().decode(zstdDecompressSync(new Uint8Array(await req.arrayBuffer()), { maxOutputLength: MAX_DECODED_BODY_BYTES })) : await req.text();
      } catch {
        return null;
      }
    };
    /** Before an answer the tripwire did not decide: journals what the tripwire finds, without an answer or a count on the meter, and a body_unscannable line for a body that cannot be read (raw null). */
    const journalMarkers = (raw: string | null) => {
      if (raw === null) this.journal({ kind: "body_unscannable", meter_id: slot.cell.meter_id, provider, route: ctx.route, reason: `the ${zstd ? "zstd request body cannot be decoded" : "request body cannot be read"}, so only its path, query string and headers were scanned`, source: ctx.source });
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw ?? "");
      } catch {}
      const text = tripwireText(req, route, raw ?? "", walkedStrings(parsed));
      const leaks = findLeaks(text, [...(o.forbiddenMarkers ?? []), ...slot.markers]);
      const wide = findLeaks(text, o.forbiddenMarkers ?? []).length > 0;
      const dr = o.allowanceCode === "DR_ALLOWANCE_STOP";
      if (dr && slot.canary !== null && leaks.includes(slot.canary)) {
        const runnerOnly = leaks.filter(m => slot.markers.includes(m));
        this.refusalLine(ctx, "DR_CUSTODY_HIT", custodyReason(runnerOnly.length), hitFields(slot, runnerOnly));
      } else if (dr && leaks.length && !wide) this.journal({ kind: "marker_hit", meter_id: slot.cell.meter_id, provider, route: ctx.route, model: null, source: ctx.source, decider: false, ...hitFields(slot, leaks) });
      if (wide) this.refusalLine(ctx, "E_TRIPWIRE", tripwireReason(leaks.length));
    };
    if (!allowed) {
      ctx.marked = inPath;
      ctx.route = quoteClientValue(route, "path", inPath);
      journalMarkers(await readBody());
      return this.refuse(ctx, "E_ALLOWANCE", 403, `route ${req.method} /${provider}${ctx.route} is not allowlisted`);
    }
    if (inPath.length) ctx.route = quoteClientValue(route, "path", inPath);
    const key = (o.env ?? process.env)[KEY_ENV[provider]];
    if (!key) {
      journalMarkers(await readBody());
      return this.refuse(ctx, "E_KEY_MISSING", 503, `${KEY_ENV[provider]} is not set in the proxy's environment`);
    }
    ctx.secrets.push(key);
    const target = `${UPSTREAM[provider]}${route}${new URL(req.url).search}`;
    const headers = new Headers(req.headers);
    for (const h of DROPPED_HEADERS) headers.delete(h);
    if (provider === "anthropic") {
      headers.set("x-api-key", key);
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    } else headers.set("authorization", `Bearer ${key}`);
    const send: Send = o.fetch ?? ((input, init) => fetch(input, init));
    const strip = (res: Response) => {
      const out = new Headers(res.headers);
      for (const h of ["content-encoding", "content-length", "transfer-encoding"]) out.delete(h);
      return out;
    };
    const forwardFree = async (body?: string, generation?: string) => {
      const free = { kind: "free", meter_id: slot.cell.meter_id, provider, route: ctx.route, model: ctx.model || null, source: ctx.source, ...(generation ? { generation_id: generation } : {}) };
      let res: Response;
      let text: string;
      try {
        res = await send(generation ? `${UPSTREAM[provider]}${route}?id=${generation}` : target, { method: req.method, headers, body });
        text = await res.text();
      } catch (e) {
        const reason = `the free route failed upstream and is not resent: ${scrubbedCause(e, ctx.secrets)}`;
        this.journal({ ...free, status: null, reason });
        return problem("UPSTREAM", 502, reason);
      }
      this.journal({ ...free, status: res.status, ...(res.ok ? {} : { upstream_body: upstreamBody(text, parsed, ctx.secrets) }) });
      const out = strip(res);
      if (generation) out.set("x-h2h-generation-id", generation);
      return new Response(text, { status: res.status, headers: out });
    };

    const raw = await readBody();
    if (raw === null) {
      journalMarkers(null);
      return this.refuse(ctx, "E_ALLOWANCE", 400, "the zstd request body cannot be decoded, so it cannot be priced");
    }
    if (zstd) headers.delete("content-encoding");
    let parsed: unknown;
    let isJson = true;
    try {
      parsed = JSON.parse(raw);
    } catch {
      isJson = false;
    }
    let strings: string[];
    try {
      strings = decodedStrings(parsed);
    } catch (e) {
      journalMarkers(raw);
      throw e;
    }
    const text = tripwireText(req, route, raw, strings);
    const leaks = findLeaks(text, [...(o.forbiddenMarkers ?? []), ...slot.markers]);
    if (leaks.length && o.allowanceCode === "DR_ALLOWANCE_STOP" && !findLeaks(text, o.forbiddenMarkers ?? []).length) {
      const { cell, markers } = hitFields(slot, leaks);
      const asked = (parsed as Record<string, unknown> | null)?.model;
      const decider = typeof asked === "string" && slot.deciders.has(`${provider}:${asked}`);
      if (slot.canary !== null && leaks.includes(slot.canary)) return this.refuse(ctx, "DR_CUSTODY_HIT", 403, custodyReason(leaks.length), { cell, markers });
      ctx.marked = leaks;
      const shown = typeof asked === "string" ? quoteClientValue(asked, "model") : null;
      this.journal({ kind: "marker_hit", meter_id: slot.cell.meter_id, provider, route: ctx.route, model: shown !== null && leaks.some(m => shown.includes(m)) ? UNQUOTED : shown, source: ctx.source, decider, cell, markers });
    } else if (leaks.length) return this.refuse(ctx, "E_TRIPWIRE", 403, tripwireReason(leaks.length));
    if (req.method === "GET") {
      const asked = provider === "openrouter" && route === "/v1/generation" ? new URL(req.url).searchParams.get("id") : null;
      const generation = asked === null ? null : slot.answers.get(asked);
      return generation ? forwardFree(undefined, generation) : forwardFree();
    }
    if (!isJson) return this.refuse(ctx, "E_ALLOWANCE", 400, "the request body is not JSON, so it cannot be priced");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return this.refuse(ctx, "E_ALLOWANCE", 400, "the request body must be a JSON object");
    const body = parsed as Record<string, any>;
    ctx.model = typeof body.model === "string" ? body.model : "";
    if (!slot.models.has(`${provider}:${ctx.model}`)) {
      ctx.model = ctx.model && quoteClientValue(ctx.model, "model", ctx.marked);
      return this.refuse(ctx, "E_ALLOWANCE", 403, `${provider}:${ctx.model || "(no model)"} is not on this slot's model allowlist`);
    }
    if (o.removeVoiceWebSearch && slot.voices.has(`${provider}:${ctx.model}`)) {
      const removed = removeWebSearchTools(body);
      if (removed.length) {
        ctx.requestId = `rq_${randomBytes(9).toString("base64url")}`;
        const m = this.meter(slot);
        m.web_search_removed = (m.web_search_removed ?? 0) + removed.length;
        this.journal({ kind: "tool_removed", request_id: ctx.requestId, meter_id: slot.cell.meter_id, cell: slot.cell, provider, route: ctx.route, model: ctx.model, source: ctx.source, removed });
      }
    }
    if (o.refuseServerTools) {
      const server = Array.isArray(body.tools) ? body.tools.filter((t: any) => t && typeof t.type === "string" && t.type !== "custom").map((t: any) => quoteClientValue(t.type, "type", ctx.marked)) : [];
      if (server.length) return this.refuse(ctx, "E_PROXY_SERVER_TOOL", 403, `provider-side tools are refused on this lease: ${server.join(", ")}`, { tools: server });
      const asked = ["mcp_servers", "plugins", "web_search_options"].filter((k) => k in body);
      if (asked.length) return this.refuse(ctx, "E_PROXY_SERVER_TOOL", 403, `provider-side capabilities are refused on this lease: ${asked.join(", ")}`, { tools: asked });
    }
    if (allowed.free) {
      try {
        refuseRequestShape(provider, body, ctx.marked);
      } catch (e) {
        if (e instanceof PriceError) return this.refuse(ctx, "E_ALLOWANCE", 402, `unpriced request refused: ${e.message}`);
        throw e;
      }
    }
    if (allowed.estimate) {
      this.journal({ kind: "free", meter_id: slot.cell.meter_id, provider, route, model: ctx.model, source: ctx.source, status: 200, estimated: true });
      return Response.json({ input_tokens: Math.ceil(Buffer.byteLength(raw) / 4) });
    }
    if (allowed.free) return forwardFree(JSON.stringify(body));
    const sentFields = o.requestFields ? structuredClone(Object.fromEntries(o.requestFields.map(k => [k, body[k] ?? null]))) : null;
    if (o.firstRequestFields && Array.isArray(body.tools) && body.tools.length > 0) this.meter(slot).first_request ??= structuredClone(Object.fromEntries(o.firstRequestFields.map(k => [k, body[k] ?? null])));
    if (body.stream === true && route === "/v1/chat/completions") body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
    if (provider === "openai" && body.service_tier === undefined) body.service_tier = "default";
    if (provider === "anthropic" && body.inference_geo === undefined && acceptsInferenceGeo(ctx.model)) body.inference_geo = "global";
    const listed = chatPrice(`${provider}:${ctx.model}`);
    if (provider === "openrouter" && listed) body.provider = openRouterRouting(listed);
    /**
     * The session cap's refusal, or null while the slot's settled calls are under it. Read here and again before each
     * attempt reserves: a call that waited (for a pause, for a sibling call to settle, for a retry's delay) may find
     * the cap spent by a call that settled meanwhile, and must not send.
     */
    const sessionCapSpent = (): Response | null => {
      if (slot.sessionOutputCap === null || slot.outputTokens < slot.sessionOutputCap) return null;
      const m = this.meter(slot);
      if (m.output_caps) m.output_caps.stops++;
      return this.refuse(ctx, "E_OUTPUT_CAP", 402, `the session's output cap of ${slot.sessionOutputCap} tokens is spent: its settled calls used ${slot.outputTokens} output and reasoning tokens, so no further model request is sent`, { session_output_cap: slot.sessionOutputCap, output_tokens: slot.outputTokens });
    };
    const spentAtArrival = sessionCapSpent();
    if (spentAtArrival) return spentAtArrival;
    const cap = slot.maxOutputTokens ?? o.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    /** A slot's own cap always clamps; the proxy's cap clamps only with clampMaxOutputTokens. */
    const clamps = slot.maxOutputTokens !== null || o.clampMaxOutputTokens === true;
    const fields = outputFields(provider, route);
    const stated = fields.map(f => body[f]).filter((v): v is number => typeof v === "number");
    if (stated.some(v => !Number.isFinite(v) || v < 0)) return this.refuse(ctx, "E_ALLOWANCE", 400, "the request asks for an invalid output token cap");
    if (stated.some(v => v > cap)) {
      if (clamps) {
        for (const f of fields) {
          if (typeof body[f] === "number" && (body[f] as number) > cap) body[f] = cap;
        }
      } else {
        return this.refuse(ctx, "E_ALLOWANCE", 400, `the request asks for ${maskMarkers(String(Math.max(...stated)), ctx.marked)} output tokens, above this cell's cap of ${cap}`);
      }
    }
    if (!stated.length && fields.length) body[fields[0]!] = cap;
    if (clamps && (provider === "anthropic" || route === "/v1/messages") && body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
      const thinking = body.thinking as Record<string, unknown>;
      const effectiveMax = typeof body.max_tokens === "number" ? body.max_tokens : cap;
      const thinkingEnabled = thinking.type === "enabled" || typeof thinking.budget_tokens === "number";
      if (thinkingEnabled && effectiveMax < 1025) {
        return this.refuse(ctx, "E_ALLOWANCE", 400, `clamped max_tokens of ${effectiveMax} cannot satisfy Anthropic extended thinking (requires budget_tokens >= 1024 and budget_tokens < max_tokens)`);
      }
      if (typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= effectiveMax) {
        thinking.budget_tokens = effectiveMax > 2048 ? Math.max(1024, effectiveMax - 1024) : 1024;
      }
    }
    if (provider === "openrouter" && route === "/v1/chat/completions") body.max_tokens ??= body.max_completion_tokens;
    if (provider === "openrouter" && route === "/v1/chat/completions" && body.usage === undefined) body.usage = { include: true };
    const effectiveStated = fields.map(f => body[f]).filter((v): v is number => typeof v === "number");
    const effectiveOutput = effectiveStated.length ? Math.max(...effectiveStated) : cap;
    const outBody = JSON.stringify(body);
    let price: ReturnType<typeof priceRequest>;
    try {
      price = priceRequest(provider, body, effectiveOutput, route, ctx.marked);
    } catch (e) {
      if (e instanceof PriceError) return this.refuse(ctx, "E_ALLOWANCE", 402, `unpriced request refused: ${e.message}`);
      throw e;
    }
    ctx.cacheWrite = price.cacheWrite;
    let counted = await this.countInput(ctx, body, price, headers);
    const meter = this.meter(slot);
    if (!meter.cache_write.includes(price.cacheWrite)) meter.cache_write = (["none", "5m", "1h"] as const).filter((m) => m === price.cacheWrite || meter.cache_write.includes(m));
    ctx.bytes = Buffer.byteLength(outBody);
    const call = ++slot.calls;
    const sleep = o.sleep ?? Bun.sleep;
    const now = o.now ?? Date.now;
    const started = Date.now();
    ctx.prefixHashes = o.cacheAwareReserve ? cachePrefixHashes(provider, route, body) : undefined;
    ctx.allCache1h = o.cacheAwareReserve && (provider === "anthropic" || route === "/v1/messages") ? allBreakpointsAre1h(body) : false;

    const waitForPause = async (): Promise<Response | null> => {
      for (let sleptUntil = 0; this.pausedUntil[provider] > Math.max(Date.now(), sleptUntil); ) {
        const until = this.pausedUntil[provider];
        const wait = until - Date.now();
        if (Date.now() - started + wait > o.retry.elapsed_ms) return this.refuse(ctx, "UPSTREAM", 502, `${provider} is rate limited for ${wait} ms more, past this call's retry budget of ${o.retry.elapsed_ms} ms`);
        await sleep(wait);
        sleptUntil = until;
      }
      return null;
    };

    for (let attempt = 1; ; attempt++) {
      ctx.sentAt = undefined;
      ctx.warmSentAt = undefined;
      const paused = await waitForPause();
      if (paused) return paused;
      const recomputeMax = (): { slotReserve: number; ledgerMax: number; warmIfIdle: number } => {
        const short = ctx.counted && this.shortCounts.get(ctx.counted.route);
        if (ctx.counted && short) {
          counted = { tokens: price.inputTokens, line: byteFallback(ctx.counted.counter, price.inputTokens, shortRoute(short)) };
          ctx.counted = undefined;
        }
        const effectivePrice = counted ? { ...price, inputTokens: counted.tokens } : price;
        const worst = reservationMicros(effectivePrice);
        ctx.warmReserve = undefined;
        const canUseWarmCache = !(provider === "anthropic" && effectivePrice.cacheWrite === "none");
        let warmIfIdle = worst;
        if (
          o.cacheAwareReserve
          && canUseWarmCache
          && !slot.cacheEvicted
          && slot.warmCache
          && slot.warmCache.provider === provider
          && slot.warmCache.model === ctx.model
          && slot.warmCache.cachedTokens > 0
          && ctx.prefixHashes
          && prefixMatches(slot.warmCache.prefixHashes, ctx.prefixHashes.cached)
        ) {
          const ttlMs = slot.warmCache.ttlMode === "1h" && ctx.allCache1h ? WARM_CACHE_TTL_1H_MS : WARM_CACHE_TTL_5M_MS;
          const ageMs = now() - slot.warmCache.sentAt;
          if (ageMs >= 0 && ageMs < ttlMs) {
            const warm = warmReservationMicros(effectivePrice, slot.warmCache.cachedTokens, o.cacheReserveMargin ?? DEFAULT_CACHE_RESERVE_MARGIN);
            if (warm < worst) {
              warmIfIdle = warm;
              if (slot.inflightCalls === 0) {
                ctx.warmReserve = { warmCachedTokens: slot.warmCache.cachedTokens, worstMicros: worst, warmMicros: warm };
                return { slotReserve: warm, ledgerMax: worst, warmIfIdle };
              }
            }
          }
        }
        return { slotReserve: worst, ledgerMax: worst, warmIfIdle };
      };
      const waitMs = o.reservationWaitMs ?? 0;
      const waitDeadline = waitMs > 0 ? Date.now() + waitMs : 0;
      let { slotReserve, ledgerMax: maxMicros, warmIfIdle } = recomputeMax();
      let timedOutWaiting = false;
      const closedSlot = (): Response | null => {
        if (this.stopped) return problem("E_SLOT_DENIED", 403, `slot ${slot.id} is not open`);
        if (this.slots.has(slot.id)) return null;
        this.refusalLine(ctx, "E_SLOT_DENIED", `slot ${slot.id} is not open`);
        return problem("E_SLOT_DENIED", 403, `slot ${slot.id} is not open`);
      };
      while (waitMs > 0 && slot.committedMicros + slotReserve > slot.allowanceMicros) {
        const settledMicros = slot.committedMicros - slot.inflightMicros;
        if (this.leaseCapped || slot.inflightCalls <= 0 || settledMicros + Math.min(slotReserve, warmIfIdle) > slot.allowanceMicros) break;
        if (req.signal.aborted) return problem("UPSTREAM", 499, "the client aborted while waiting for an in-flight reservation on this slot to settle");
        const deniedBefore = closedSlot();
        if (deniedBefore) return deniedBefore;
        const remaining = waitDeadline - Date.now();
        if (remaining <= 0) {
          timedOutWaiting = true;
          break;
        }
        await this.waitForSlotChange(slot, remaining, req.signal);
        if (req.signal.aborted) return problem("UPSTREAM", 499, "the client aborted while waiting for an in-flight reservation on this slot to settle");
        const deniedAfter = closedSlot();
        if (deniedAfter) return deniedAfter;
        if (this.pausedUntil[provider] > Date.now()) {
          const pausedAfterWake = await waitForPause();
          if (pausedAfterWake) return pausedAfterWake;
          if (req.signal.aborted) return problem("UPSTREAM", 499, "the client aborted while waiting for an in-flight reservation on this slot to settle");
          const deniedAfterPause = closedSlot();
          if (deniedAfterPause) return deniedAfterPause;
        }
        ({ slotReserve, ledgerMax: maxMicros, warmIfIdle } = recomputeMax());
      }
      ({ slotReserve, ledgerMax: maxMicros, warmIfIdle } = recomputeMax());
      if (slot.committedMicros + slotReserve > slot.allowanceMicros) {
        const idleReserve = Math.min(slotReserve, warmIfIdle);
        if (o.reservationBoundRetry && slot.inflightCalls > 0 && slot.committedMicros - slot.inflightMicros + idleReserve <= slot.allowanceMicros) {
          meter.reservation_bound = (meter.reservation_bound ?? 0) + 1;
          return this.refuse(ctx, "E_H2H_RESERVATION_BOUND", 429, `only calls still in flight fill the slot's allowance of ${usd(slot.allowanceMicros)}: this call's reservation of ${usd(idleReserve)} fits beside the ${usd(slot.committedMicros - slot.inflightMicros)} settled, not beside the ${usd(slot.inflightMicros)} still reserved by ${slot.inflightCalls} call(s) in flight; retry once one settles`, { reservation_bound: true, inflight_micros: slot.inflightMicros, inflight_calls: slot.inflightCalls, max_micros: idleReserve }, { "retry-after": String(RESERVATION_RETRY_AFTER_S), "x-should-retry": "true" });
        }
        if (timedOutWaiting && !this.leaseCapped && slot.inflightCalls > 0 && slot.committedMicros - slot.inflightMicros + idleReserve <= slot.allowanceMicros) {
          return this.refuse(ctx, "UPSTREAM", 504, `waited ${waitMs} ms for ${slot.inflightCalls} in-flight call(s) holding ${usd(slot.inflightMicros)} on this slot to settle, so this call could not reserve ${usd(idleReserve)} inside the slot's allowance of ${usd(slot.allowanceMicros)}`, { reservation_wait_timeout: true, inflight_micros: slot.inflightMicros, inflight_calls: slot.inflightCalls, max_micros: idleReserve });
        }
        const stop = o.allowanceCode === "DR_ALLOWANCE_STOP";
        meter.allowance_stops++;
        return this.refuse(ctx, stop ? "DR_ALLOWANCE_STOP" : "E_ALLOWANCE", stop ? 403 : 402, `the slot's allowance of ${usd(slot.allowanceMicros)} cannot hold this call's worst case of ${usd(slotReserve)} (${usd(slot.committedMicros)} already committed)`);
      }
      const spentBeforeSend = sessionCapSpent();
      if (spentBeforeSend) return spentBeforeSend;
      const idempotencyKey = `${slot.cell.meter_id}:${call}:${attempt}`;
      const reservation = { idempotency_key: idempotencyKey, lease_id: o.leaseId, cell: slot.cell, max_micros: maxMicros };
      this.journal({ kind: "reserve", ...reservation, ...(slot.callKind ? { call_kind: slot.callKind } : {}), ...(ctx.warmReserve ? { warm_reserve_micros: slotReserve } : {}), provider, route, model: ctx.model, try: attempt, source: ctx.source, ...(counted ? { input_count: counted.line } : {}), ...(ctx.requestId ? { request_id: ctx.requestId } : {}) });
      slot.committedMicros += slotReserve;
      slot.inflightMicros += slotReserve;
      slot.inflightCalls++;
      meter.peak_inflight_micros = Math.max(meter.peak_inflight_micros, slot.inflightMicros);
      meter.peak_inflight_calls = Math.max(meter.peak_inflight_calls, slot.inflightCalls);
      let held: LedgerReply;
      try {
        held = await o.ledger.reserve(reservation);
      } catch (e) {
        slot.committedMicros -= slotReserve;
        slot.inflightMicros -= slotReserve;
        slot.inflightCalls--;
        this.wakeSlot(slot);
        return this.refuse(ctx, "E_LEDGER_UNAVAILABLE", 503, `the ledger did not answer reservation ${idempotencyKey}, so nothing was sent; if the ledger recorded it, reconcileJournal releases it at $0: ${scrubbedCause(e, ctx.secrets)}`);
      }
      if (!held.ok) {
        slot.committedMicros -= slotReserve;
        slot.inflightMicros -= slotReserve;
        slot.inflightCalls--;
        if (held.code === "CAP_STOP") {
          this.leaseCapped = true;
          for (const s of this.slots.values()) this.wakeSlot(s);
        } else {
          this.wakeSlot(slot);
        }
        return this.refuse(ctx, held.code, 402, held.message, { idempotency_key: idempotencyKey });
      }
      const rid = held.reservation.reservation_id;
      try {
        this.journal({ kind: "request", reservation_id: rid, idempotency_key: idempotencyKey, lease_id: o.leaseId, cell: slot.cell, ...(slot.callKind ? { call_kind: slot.callKind } : {}), provider, route, model: ctx.model, try: attempt, max_micros: maxMicros, ...(ctx.warmReserve ? { warm_reserve_micros: slotReserve } : {}), source: ctx.source, ...(sentFields ? { fields: sentFields } : {}), ...(ctx.requestId ? { request_id: ctx.requestId } : {}) });
      } catch (e) {
        await this.settle(ctx, rid, maxMicros, { kind: "spent", spent_micros: 0, usage: NO_TOKENS }, null, "not sent: the request line could not be journaled");
        throw e;
      }
      if (attempt > 1 && Date.now() - started > o.retry.elapsed_ms) {
        const reason = `not sent: attempt ${attempt} would start past this call's retry budget of ${o.retry.elapsed_ms} ms`;
        await this.settle(ctx, rid, maxMicros, { kind: "spent", spent_micros: 0, usage: NO_TOKENS }, null, reason);
        return problem("UPSTREAM", 502, reason);
      }
      meter.requests++;
      let res: Response;
      ctx.sentAt = Date.now();
      ctx.warmSentAt = now();
      const upstream = new AbortController();
      const clientGaveUp = () => upstream.abort(req.signal.reason);
      if (req.signal.aborted) clientGaveUp();
      else req.signal.addEventListener("abort", clientGaveUp, { once: true });
      try {
        res = await send(target, { method: "POST", headers, body: outBody, timeout: false, signal: AbortSignal.any([upstream.signal, AbortSignal.timeout(UPSTREAM_DEADLINE_MS)]) } as RequestInit);
      } catch (e) {
        const reason = `the send failed after it may have reached the provider, so it keeps its charge and is not resent: ${scrubbedCause(e, ctx.secrets)}`;
        meter.upstream.failed++;
        meter.lost_answers = (meter.lost_answers ?? 0) + 1;
        await this.settle(ctx, rid, maxMicros, { kind: "unknown" }, null, reason);
        return problem("UPSTREAM", 502, reason);
      } finally {
        req.signal.removeEventListener("abort", clientGaveUp);
      }
      meter.upstream.statuses[String(res.status)] = (meter.upstream.statuses[String(res.status)] ?? 0) + 1;

      const generation = provider === "openrouter" && res.ok ? res.headers.get("x-generation-id") : null;
      const answered = (text: string, stream: boolean) => (provider === "openrouter" && res.ok ? this.answer(slot, answerId(text, stream), generation) : undefined);
      if (res.ok && (res.headers.get("content-type") ?? "").includes("event-stream") && res.body) {
        const finish = beginStream();
        const [client, metered] = res.body.tee();
        const wire: SseWireFormat = price.format === "anthropic" ? "anthropic_messages" : route === "/v1/responses" ? "openai_responses" : "openai_chat";
        void new Response(metered)
          .text()
          .then(
            text => {
              const usage = sseUsage(text, wire);
              const cost = usageCost(price, usage);
              const billed = openRouterBilledMicros(usage) ?? (provider === "openrouter" ? sseBilledMicros(text) : null);
              const billedFloor = provider === "openrouter" && typeof billed === "number" && billed > 0 ? billed : 0;
              const outcome: CallOutcome = cost
                ? { kind: "spent", spent_micros: Math.max(cost.micros, billedFloor), usage: cost.usage }
                : billedFloor > maxMicros
                  ? { kind: "spent", spent_micros: billedFloor, usage: NO_TOKENS }
                  : { kind: "unknown" };
              const reason = cost ? undefined : billedFloor > maxMicros ? "the stream ended without complete usage; charged at OpenRouter billed cost" : "the stream ended without usage";
              const responseModel = extractResponseModel(text, true, wire);
              return this.settle(ctx, rid, maxMicros, outcome, res.status, reason, undefined, undefined, billed, answered(text, true), responseModel);
            },
            e => {
              meter.lost_answers = (meter.lost_answers ?? 0) + 1;
              return this.settle(ctx, rid, maxMicros, { kind: "unknown" }, res.status, `the stream broke: ${scrubbedCause(e, ctx.secrets)}`);
            },
          )
          .finally(finish);
        const reader = client.getReader();
        const scrubbed = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            } catch (e) {
              controller.error(new Error(`UPSTREAM: metering proxy: the stream broke: ${scrubbedCause(e, ctx.secrets)}`));
            }
          },
          cancel: reason => reader.cancel(reason),
        });
        return new Response(scrubbed, { status: res.status, headers: strip(res) });
      }

      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        const reason = `the response body was lost after ${provider} answered ${res.status}, so the call keeps its charge and is not resent: ${scrubbedCause(e, ctx.secrets)}`;
        meter.upstream.failed++;
        if (res.status === 429) this.pausedUntil[provider] = Math.max(this.pausedUntil[provider], Date.now() + retryDelayMs(res, attempt));
        meter.lost_answers = (meter.lost_answers ?? 0) + 1;
        await this.settle(ctx, rid, maxMicros, { kind: "unknown" }, res.status, reason);
        return problem("UPSTREAM", 502, reason);
      }
      let reported: unknown = null;
      try {
        reported = (JSON.parse(text) as { usage?: unknown })?.usage;
      } catch {}
      const cost = usageCost(price, reported);
      const billed = openRouterBilledMicros(reported);
      const explicitFiveXxBill = res.status >= 500 && !cost && provider === "openrouter" && typeof billed === "number" && billed > 0 ? billed : 0;
      const explicitOverReserveBill = !cost && explicitFiveXxBill === 0 && provider === "openrouter" && typeof billed === "number" && billed > maxMicros ? billed : 0;
      const retryable = res.status === 429 || res.status >= 500;
      const delay = retryable ? retryDelayMs(res, attempt) : 0;
      let outcome: CallOutcome;
      const hasIncompleteUsage = !cost && !isZeroUsage(price, reported) && reported !== null && reported !== undefined && typeof reported === "object" && !Array.isArray(reported) && Object.keys(reported).length > 0;
      const freeFiveXx = res.status >= 500 && !cost && !hasIncompleteUsage && explicitFiveXxBill === 0 && (o.allowanceCode === "DR_ALLOWANCE_STOP" || o.freeNoUsage5xx === true);
      if (cost) outcome = { kind: "spent", spent_micros: cost.micros, usage: cost.usage };
      else if (explicitFiveXxBill > 0) outcome = { kind: "spent", spent_micros: explicitFiveXxBill, usage: NO_TOKENS };
      else if (explicitOverReserveBill > 0) outcome = { kind: "spent", spent_micros: explicitOverReserveBill, usage: NO_TOKENS };
      else if (hasIncompleteUsage) outcome = { kind: "unknown" };
      else if (res.status >= 400 && res.status < 500) outcome = { kind: "spent", spent_micros: 0, usage: NO_TOKENS };
      else if (res.status >= 500) outcome = { kind: "spent", spent_micros: freeFiveXx ? 0 : maxMicros, usage: NO_TOKENS };
      else outcome = { kind: "unknown" };
      const reason = freeFiveXx
        ? o.allowanceCode === "DR_ALLOWANCE_STOP"
          ? NO_USAGE_5XX_REASON
          : "a 5xx without usage settles at $0; shadow_micros is the reservation it would have charged"
        : explicitOverReserveBill > 0
          ? "the response carried incomplete usage; charged at OpenRouter billed cost"
          : hasIncompleteUsage
            ? "the response carried incomplete usage"
            : res.status >= 500 && !cost && explicitFiveXxBill === 0
              ? "a 5xx without usage is charged at its reservation"
              : undefined;
      if (res.status === 429) this.pausedUntil[provider] = Math.max(this.pausedUntil[provider], Date.now() + delay);
      const responseModel = extractResponseModel(text, false);
      await this.settle(ctx, rid, maxMicros, outcome, res.status, reason, res.ok ? undefined : upstreamBody(text, body, ctx.secrets), freeFiveXx ? { no_usage_5xx: true, shadow_micros: maxMicros } : undefined, billed, answered(text, false), responseModel);
      if (res.status === 401 || res.status === 403) return problem("E_KEY_REJECTED", 502, `${provider} answered ${res.status} to the proxy's key`);
      if (!retryable) return new Response(text, { status: res.status, headers: strip(res) });
      if (attempt >= o.retry.attempts || Date.now() - started + delay > o.retry.elapsed_ms) {
        return problem("UPSTREAM", 502, `${provider} answered ${res.status} on attempt ${attempt}, and the retry budget (${o.retry.attempts} attempts, ${o.retry.elapsed_ms} ms) is spent`);
      }
      if (res.status !== 429) await sleep(delay);
    }
  }

  /**
   * The input tokens a free provider count bounds this call at (countPlan), with the reserve line's input_count record, or
   * null when the call's route has no counter or the proxy has no count sender. It runs after every refusal check, so a count
   * carries nothing the tripwire or a shape check refuses, and it reserves, settles and meters nothing. A count that fails,
   * answers no positive whole number or takes longer than countTimeoutMs, a missing key, and a route a short count has
   * stopped all give the byte bound, with the reason in the record.
   */
  private async countInput(ctx: CallContext, body: Record<string, unknown>, price: RequestPrice, headers: Headers): Promise<{ tokens: number; line: Record<string, unknown> } | null> {
    const o = this.options;
    const send = o.count ?? (o.fetch ? null : (input: string, init: RequestInit) => fetch(input, init));
    const plan = send && countPlan(ctx.provider, ctx.route, body, price);
    if (!plan) return null;
    const route = `${ctx.provider}${ctx.route}`;
    const fallback = (reason: string) => ({ tokens: price.inputTokens, line: byteFallback(plan.counter, price.inputTokens, reason) });
    const short = this.shortCounts.get(route);
    if (short) return fallback(shortRoute(short));
    let countHeaders = headers;
    if (plan.counter !== ctx.provider) {
      const key = (o.env ?? process.env)[KEY_ENV[plan.counter]];
      if (!key) return fallback(`${KEY_ENV[plan.counter]} is not set in the proxy's environment`);
      ctx.secrets.push(key);
      countHeaders = new Headers({ "content-type": "application/json", authorization: `Bearer ${key}` });
    }
    const ms = o.countTimeoutMs ?? COUNT_TIMEOUT_MS;
    const signal = AbortSignal.timeout(ms);
    const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error(`no answer within ${ms} ms`))));
    late.catch(() => {});
    try {
      const res = await Promise.race([send(`${UPSTREAM[plan.counter]}${plan.path}`, { method: "POST", headers: countHeaders, body: JSON.stringify(plan.body), signal }), late]);
      const text = await Promise.race([res.text(), late]);
      if (!res.ok) return fallback(`the count answered ${res.status}`);
      const count = (JSON.parse(text) as { input_tokens?: unknown } | null)?.input_tokens;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) return fallback("the count answered no positive whole number of input tokens");
      const tokens = countedInputTokens(plan, count, price.inputTokens);
      ctx.counted = { route, counter: plan.counter, tokens };
      return { tokens, line: { counter: plan.counter, count, tokens, byte_tokens: price.inputTokens } };
    } catch (e) {
      return fallback(`the count failed: ${scrubbedCause(e, ctx.secrets).slice(0, 200)}`);
    }
  }

  /** Records an OpenRouter answer's id with its X-Generation-Id header (null when absent or malformed), for the free generation route and the outcome line. */
  private answer(slot: Slot, id: string | null, header: string | null): { answer_id: string | null; generation_id: string | null } {
    const generation = header !== null && GENERATION_ID.test(header) ? header : null;
    if (id !== null) slot.answers.set(id, generation);
    return { answer_id: id, generation_id: generation };
  }

  /**
   * Journal the outcome first, so a lost ledger acknowledgement is repaired by reconcileJournal, then settle and meter.
   * A journal write that fails is reported on stderr and counted as unsettled; the call is still metered and settled.
   */
  private async settle(ctx: CallContext, rid: string, maxMicros: number, outcome: CallOutcome, status: number | null, reason?: string, upstream?: string, mark?: { no_usage_5xx: true; shadow_micros: number }, billed: number | null = null, answer?: { answer_id: string | null; generation_id: string | null }, responseModel: string | null = null): Promise<void> {
    const meter = this.meter(ctx.slot);
    const micros = outcome.kind === "spent" ? outcome.spent_micros : maxMicros;
    const normalizedResponseModel = typeof responseModel === "string" && responseModel.trim().length > 0 ? responseModel.trim() : null;
    const modelMismatch = normalizedResponseModel !== null && !responseModelMatchesRequested(ctx.provider, ctx.model, normalizedResponseModel);
    const missingResponseModel = outcome.kind === "spent" && status !== null && status >= 200 && status < 300 && normalizedResponseModel === null;
    if (modelMismatch) meter.model_mismatches = (meter.model_mismatches ?? 0) + 1;
    if (missingResponseModel) meter.missing_response_models = (meter.missing_response_models ?? 0) + 1;
    let journaled = true;
    try {
      this.journal({ kind: "outcome", reservation_id: rid, meter_id: ctx.slot.cell.meter_id, ...(ctx.slot.callKind ? { call_kind: ctx.slot.callKind } : {}), status, outcome, ...(normalizedResponseModel !== null ? { response_model: normalizedResponseModel } : {}), ...(modelMismatch ? { model_mismatch: true, requested_model: ctx.model } : {}), ...(ctx.provider === "openrouter" ? { billed_micros: billed } : {}), latency_ms: ctx.sentAt === undefined ? null : Date.now() - ctx.sentAt, ...(reason ? { reason } : {}), ...(upstream !== undefined ? { upstream_body: upstream } : {}), ...mark, ...answer });
    } catch (e) {
      journaled = false;
      console.error(`E_INTERNAL: metering proxy: the outcome of reservation ${rid} was not journaled: ${scrubbedCause(e, ctx.secrets)}`);
    }
    const prompt = outcome.kind === "spent" ? outcome.usage.input + outcome.usage.cache_read + outcome.usage.cache_write : 0;
    const counted = ctx.counted;
    if (counted && prompt > counted.tokens) {
      if (!this.shortCounts.has(counted.route)) this.shortCounts.set(counted.route, rid);
      try {
        this.journal({ kind: "count_overrun", reservation_id: rid, meter_id: ctx.slot.cell.meter_id, provider: ctx.provider, route: ctx.route, model: ctx.model, counter: counted.counter, reserved_tokens: counted.tokens, real_tokens: prompt, source: ctx.source });
      } catch (e) {
        console.error(`E_INTERNAL: metering proxy: reservation ${rid} used more input than its count reserved, and its count_overrun line was not journaled: ${scrubbedCause(e, ctx.secrets)}`);
      }
    }
    if (prompt > 0) {
      meter.largest_prompt = Math.max(meter.largest_prompt ?? 0, prompt);
      if (ctx.bytes) meter.bytes_per_token = Math.max(meter.bytes_per_token ?? 0, ctx.bytes / prompt);
    }
    meter.micros += micros;
    if (outcome.kind === "unknown") meter.unknown++;
    if (outcome.kind === "spent") {
      ctx.slot.outputTokens += outcome.usage.output + outcome.usage.reasoning;
      if (meter.output_caps) meter.output_caps.output_tokens = ctx.slot.outputTokens;
    }
    const id = `${ctx.provider}:${normalizedResponseModel ?? ctx.model}`;
    meter.by_model[id] ??= { micros: 0, requests: 0 };
    meter.by_model[id].micros += micros;
    meter.by_model[id].requests++;
    const slotReserve = ctx.warmReserve ? ctx.warmReserve.warmMicros : maxMicros;
    const now = this.options.now ?? Date.now;
    if (outcome.kind === "spent" && status !== null && status >= 200 && status < 300 && ctx.warmReserve && micros > slotReserve) {
      ctx.slot.cacheEvicted = true;
      ctx.slot.warmCache = null;
      meter.cache_evictions = (meter.cache_evictions ?? 0) + 1;
      try {
        this.journal({ kind: "cache_eviction", reservation_id: rid, meter_id: ctx.slot.cell.meter_id, provider: ctx.provider, route: ctx.route, model: ctx.model, reserved_micros: slotReserve, cold_worst_micros: maxMicros, spent_micros: micros, overrun_micros: micros - slotReserve, warm_cached_tokens: ctx.warmReserve.warmCachedTokens, source: ctx.source });
      } catch (e) {
        console.error(`E_INTERNAL: metering proxy: reservation ${rid} overran its warm-cache reserve, and its cache_eviction line was not journaled: ${scrubbedCause(e, ctx.secrets)}`);
      }
    } else if (outcome.kind === "spent" && status !== null && status >= 200 && status < 300) {
      const cachedTokens = outcome.usage.cache_read + outcome.usage.cache_write;
      const prefixHashes = ctx.prefixHashes?.cached ?? [];
      if (cachedTokens > 0 && prefixHashes.length > 0 && !ctx.slot.cacheEvicted) {
        ctx.slot.warmCache = { provider: ctx.provider, model: ctx.model, ttlMode: ctx.allCache1h ? "1h" : "5m", sentAt: ctx.warmSentAt ?? now(), cachedTokens, prefixHashes };
      } else {
        ctx.slot.warmCache = null;
      }
    } else if (outcome.kind === "unknown" || (outcome.kind === "spent" && ctx.warmReserve && micros > slotReserve)) {
      if (ctx.warmReserve) ctx.slot.cacheEvicted = true;
      ctx.slot.warmCache = null;
    }
    let reply: LedgerReply | null = null;
    try {
      reply = await this.options.ledger.settle(rid, outcome);
    } catch {} finally {
      ctx.slot.committedMicros += micros - slotReserve;
      ctx.slot.inflightMicros -= slotReserve;
      ctx.slot.inflightCalls--;
      if (!journaled || !reply?.ok) meter.unsettled++;
      this.wakeSlot(ctx.slot);
    }
  }
}

/**
 * Resume: settle every journaled call through the ledger. A call with a recorded outcome is settled with it again
 * (settle is idempotent by reservation id), whether or not its request line survived; a call with none is settled as
 * unknown, keeps its full charge, and is never resent. A reserve line with no request line and no ledger refusal after it
 * was never sent, but the ledger may hold it if its answer was lost: reconcile reserves again under the same idempotency
 * key, which returns any hold the ledger kept, and settles it at zero (released). A line torn by a crash or a short write
 * is skipped and counted as unreadable. It takes the journal's lock, so it refuses (E_USAGE) while a proxy holds the
 * journal: a call still in flight there would look unanswered. Nothing here can send a provider request.
 */
export async function reconcileJournal(path: string, ledger: ReservationLedger): Promise<{ settled: string[]; unknown: string[]; released: string[]; refused: Array<{ reservation_id: string | null; code: string; message: string }>; unreadable: number }> {
  const lock = lockJournal(path);
  try {
    return await reconcileLocked(path, ledger);
  } finally {
    closeSync(lock);
  }
}

/**
 * The leases a live proxy journaled a CAP_STOP refusal for: the ledger refused one of their calls while the run was
 * going. Each such refusal line carries its reserve's idempotency key, and the reserve line names the lease. The probes
 * reconcileJournal makes are never journaled, so a probe the ledger refuses is not among them. Read it after the proxy
 * stopped; a line torn by a crash is skipped.
 */
export function journalCapStops(path: string): string[] {
  const leases = new Map<string, string>();
  const stopped = new Set<string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: { kind?: string; code?: string; idempotency_key?: string; lease_id?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.kind === "reserve" && entry.idempotency_key && typeof entry.lease_id === "string") leases.set(entry.idempotency_key, entry.lease_id);
    if (entry.kind === "refusal" && entry.code === "CAP_STOP" && entry.idempotency_key && leases.has(entry.idempotency_key)) stopped.add(leases.get(entry.idempotency_key)!);
  }
  return [...stopped];
}

async function reconcileLocked(path: string, ledger: ReservationLedger): Promise<Awaited<ReturnType<typeof reconcileJournal>>> {
  const calls = new Set<string>();
  const outcomes = new Map<string, CallOutcome>();
  const reserves = new Map<string, { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }>();
  const answered = new Set<string>();
  let unreadable = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: { kind: string; reservation_id?: string; idempotency_key?: string; lease_id: string; cell: CellAttempt; max_micros: number; outcome?: CallOutcome };
    try {
      entry = JSON.parse(line);
    } catch {
      unreadable++;
      continue;
    }
    if (entry.kind === "reserve" && entry.idempotency_key) reserves.set(entry.idempotency_key, { idempotency_key: entry.idempotency_key, lease_id: entry.lease_id, cell: entry.cell, max_micros: entry.max_micros });
    if ((entry.kind === "request" || entry.kind === "refusal") && entry.idempotency_key) answered.add(entry.idempotency_key);
    if ((entry.kind === "request" || entry.kind === "outcome") && entry.reservation_id) calls.add(entry.reservation_id);
    if (entry.kind === "outcome" && entry.reservation_id && entry.outcome) outcomes.set(entry.reservation_id, entry.outcome);
  }
  const result = { settled: [] as string[], unknown: [] as string[], released: [] as string[], refused: [] as Array<{ reservation_id: string | null; code: string; message: string }>, unreadable };
  for (const rid of calls) {
    const outcome = outcomes.get(rid) ?? { kind: "unknown" as const };
    const reply = await ledger.settle(rid, outcome);
    if (!reply.ok) result.refused.push({ reservation_id: rid, code: reply.code, message: reply.message });
    else (outcomes.has(rid) ? result.settled : result.unknown).push(rid);
  }
  for (const [key, reservation] of reserves) {
    if (answered.has(key)) continue;
    const held = await ledger.reserve(reservation);
    if (!held.ok) {
      if (!NOTHING_HELD.has(held.code)) result.refused.push({ reservation_id: null, code: held.code, message: held.message });
      continue;
    }
    const rid = held.reservation.reservation_id;
    if (calls.has(rid)) continue;
    const reply = await ledger.settle(rid, { kind: "spent", spent_micros: 0, usage: NO_TOKENS });
    if (!reply.ok) result.refused.push({ reservation_id: rid, code: reply.code, message: reply.message });
    else result.released.push(rid);
  }
  return result;
}

/** The evaluator's client for the management socket. */
export class ProxyControl {
  constructor(
    private socket: string,
    private token: string,
  ) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`http://localhost${path}`, { unix: this.socket, method: "POST", headers: { "content-type": "application/json", [MANAGEMENT_HEADER]: this.token }, body: JSON.stringify(body) });
    const answer = (await res.json()) as T & { detail?: string };
    if (!res.ok) throw new Error(answer.detail ?? `E_INTERNAL: metering proxy ${path}: HTTP ${res.status}`);
    return answer;
  }

  bind(request: BindRequest): Promise<Binding> {
    return this.post("/bind", request);
  }

  unbind(slot: string): Promise<{ ok: true }> {
    return this.post("/unbind", { slot });
  }

  finalize(meterId: string, timeoutMs = FINALIZE_TIMEOUT_MS): Promise<Meter> {
    return this.post("/finalize", { meter_id: meterId, timeout_ms: timeoutMs });
  }
}
