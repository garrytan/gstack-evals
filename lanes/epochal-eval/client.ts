import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";

export const EPOCHAL_DEFAULT_BASE_URL = "https://api.epochal.com";
export const EPOCHAL_MIN_INSTANT_MS = Date.UTC(1970, 0, 1, 0, 0, 0);
export const DEFAULT_MAX_REQUESTS = 100;

export type EpochalCategory =
  | "news"
  | "finance"
  | "legal"
  | "publications"
  | "companies"
  | "people"
  | "maps";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface EpochalSearchResult {
  title: string;
  url: string;
  snippet: string;
  text?: string;
  published_at: string | null;
  domain: string | null;
  language: string | null;
  entity: Record<string, unknown> | null;
}

export interface TimePortalSearchOptions {
  num_results?: number;
  domains?: string[];
  exclude_domains?: string[];
  languages?: string[];
  published_after?: string;
  categories?: EpochalCategory[];
  include_text?: boolean;
}

export interface TimePortalSearchResponse {
  as_of: string;
  request_id: string;
  results: EpochalSearchResult[];
}

export type LiveSearchLocation =
  | string
  | {
      country?: string;
      latitude: number;
      longitude: number;
    };

export interface LiveSearchOptions {
  num_results?: number;
  domains?: string[];
  exclude_domains?: string[];
  languages?: string[];
  location?: LiveSearchLocation;
  published_after?: string;
  published_before?: string;
  categories?: EpochalCategory[];
  include_text?: boolean;
}

export interface LiveSearchResponse {
  request_id: string;
  results: EpochalSearchResult[];
}

export interface EpochalPageError {
  http_status_code: number | null;
  message: string;
}

export interface TimePortalFetchStructuredOptions {
  format?: "structured";
  max_characters?: number;
}

export interface TimePortalFetchPageOptions {
  format: "page";
}

export type TimePortalFetchOptions =
  | TimePortalFetchStructuredOptions
  | TimePortalFetchPageOptions;

export interface TimePortalFetchStructuredResponse {
  format: "structured";
  as_of: string;
  request_id: string;
  status: "success" | "error";
  page_error?: EpochalPageError;
  id: string | null;
  url: string;
  final_url: string;
  title: string;
  description: string | null;
  author: string | null;
  published_at: string | null;
  language: string | null;
  content: string;
  truncated: boolean;
  entity: Record<string, unknown> | null;
}

export interface TimePortalFetchPageResponse {
  format: "page";
  as_of: string | null;
  request_id: string | null;
  url: string;
  fetch_status_code: number;
  fetch_status_message: string;
  content_type: string | null;
  memento_datetime: string | null;
  body: string;
}

export type TimePortalFetchResponse =
  | TimePortalFetchStructuredResponse
  | TimePortalFetchPageResponse;

export interface LiveFetchOptions {
  max_characters?: number;
  cacheControl?: string;
  maxAgeSeconds?: number;
}

export interface LiveFetchResponse {
  request_id: string;
  status: "success" | "error";
  page_error?: EpochalPageError;
  id: string | null;
  url: string;
  final_url: string;
  title: string;
  description: string | null;
  author: string | null;
  published_at: string | null;
  language: string | null;
  content: string;
  truncated: boolean;
  entity: Record<string, unknown> | null;
}

export interface RequestTelemetry {
  provider: "epochal" | "exa";
  endpoint: string;
  status: number;
  ok: boolean;
  latency_ms: number;
  from_cassette: boolean;
  error_type?: string;
}

export type CassetteSource = "live" | "dry_run";

export interface CassetteEntry {
  version: 1;
  source?: CassetteSource;
  recorded_at: string;
  key: string;
  provider: "epochal" | "exa";
  method: "POST";
  url: string;
  headers: Record<string, string>;
  body: unknown;
  response: {
    status: number;
    headers: Record<string, string>;
    body_text: string;
  };
  transport_error?: string;
  latency_ms: number;
}

export class EpochalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochalError";
  }
}

export class EpochalApiError extends EpochalError {
  readonly status: number;
  readonly errorType: string;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(params: {
    status: number;
    errorType: string;
    message: string;
    requestId: string | null;
    retryAfterSeconds: number | null;
  }) {
    super(
      `Epochal API error (${params.status} ${params.errorType}): ${params.message}` +
        (params.requestId ? ` [request_id=${params.requestId}]` : ""),
    );
    this.name = "EpochalApiError";
    this.status = params.status;
    this.errorType = params.errorType;
    this.requestId = params.requestId;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export type AsOfMismatchKind = "missing" | "unparseable" | "later" | "earlier";

export class EpochalAsOfMismatchError extends EpochalError {
  readonly requested: string;
  readonly echoed: unknown;
  readonly kind: AsOfMismatchKind;

  constructor(requested: string, echoed: unknown, detail: string, kind: AsOfMismatchKind = "earlier") {
    super(`Epochal as_of validation failed (${detail}): requested=${requested}, echoed=${String(echoed)}`);
    this.name = "EpochalAsOfMismatchError";
    this.requested = requested;
    this.echoed = echoed;
    this.kind = kind;
  }
}

export class RequestBudgetExceededError extends EpochalError {
  readonly limit: number;
  readonly attempted: number;

  constructor(limit: number, attempted: number) {
    super(`Request budget exceeded: attempted request ${attempted} exceeds cap of ${limit}`);
    this.name = "RequestBudgetExceededError";
    this.limit = limit;
    this.attempted = attempted;
  }
}

export class MissingApiKeyError extends EpochalError {
  readonly envVar: string;

  constructor(envVar: string, hint: string) {
    super(`${envVar} is not configured. ${hint}`);
    this.name = "MissingApiKeyError";
    this.envVar = envVar;
  }
}

export class CassetteMissError extends EpochalError {
  readonly key: string;
  readonly url: string;

  constructor(key: string, url: string) {
    super(`Cassette replay miss for POST ${url} (key=${key.slice(0, 12)})`);
    this.name = "CassetteMissError";
    this.key = key;
    this.url = url;
  }
}

export class RequestBudget {
  readonly limit: number;
  private used = 0;

  constructor(limit = DEFAULT_MAX_REQUESTS) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new EpochalError(`maxRequests must be a positive integer, got ${limit}`);
    }
    this.limit = limit;
  }

  consume(): number {
    const next = this.used + 1;
    if (next > this.limit) {
      throw new RequestBudgetExceededError(this.limit, next);
    }
    this.used = next;
    return this.used;
  }

  get count(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
}

const SENSITIVE_HEADER_RE = /(?:^|-)(?:api[-_]?key|key|token|secret|auth|authorization|cookie|password)(?:$|-)/i;
const REDACT_PATTERNS: readonly RegExp[] = [
  /\bek_[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:x-api-key|authorization)\s*[:=]\s*[^\s,"'\}]+/gi,
];

export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function getConfiguredEnvSecrets(): string[] {
  const secrets: string[] = [];
  for (const name of ["EPOCHAL_API_KEY", "EXA_API_KEY"] as const) {
    const val = process.env[name];
    if (val) {
      secrets.push(val);
      const trimmed = val.trim();
      if (trimmed && trimmed !== val) secrets.push(trimmed);
    }
  }
  return secrets;
}

export function redactJsonStrings<T>(value: T, redactor: (s: string) => string): T {
  if (typeof value === "string") {
    return redactor(value) as unknown as T;
  }
  if (value instanceof Date) {
    return redactor(value.toISOString()) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonStrings(item, redactor)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        Object.defineProperty(out, redactor(k), {
          value: redactJsonStrings(v, redactor),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out as T;
  }
  return value;
}

function redactResponseBodyForCassette(bodyText: string, secrets: readonly string[]): string {
  const redactor = (s: string): string => redactSecrets(s, secrets);
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(bodyText) as unknown;
      return redactSecrets(JSON.stringify(redactJsonStrings(parsed, redactor)), secrets);
    } catch {
      // Non-JSON or truncated JSON falls back to raw string redaction.
    }
  }
  return redactSecrets(bodyText, secrets);
}

export function serializeRedactedJson(value: unknown, redactor: (s: string) => string): string {
  return JSON.stringify(redactJsonStrings(value, redactor), null, 2) + "\n";
}

export function sanitizeHeadersForCassette(
  headers: Record<string, string>,
  secrets: readonly string[] = [],
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of Object.keys(headers).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    const lower = key.toLowerCase();
    if (SENSITIVE_HEADER_RE.test(lower)) continue;
    clean[lower] = redactSecrets(headers[key], secrets);
  }
  return clean;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalizeJson(record[k])).join(",") + "}";
}

export function computeCassetteKey(
  method: string,
  url: string,
  sanitizedHeaders: Record<string, string>,
  body: unknown,
): string {
  const payload = canonicalizeJson({
    method: method.toUpperCase(),
    url,
    headers: sanitizedHeaders,
    body,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export class JsonlCassette {
  readonly mode: "record" | "replay";
  readonly filePath: string | null;
  readonly source: CassetteSource;
  private readonly recorded: CassetteEntry[] = [];
  private readonly replayBuckets = new Map<string, CassetteEntry[]>();
  private readonly replayHasDryRun: boolean;

  private constructor(
    mode: "record" | "replay",
    filePath: string | null,
    initialEntries: CassetteEntry[] = [],
    source: CassetteSource = "live",
  ) {
    this.mode = mode;
    this.filePath = filePath;
    this.source = source;
    this.replayHasDryRun = initialEntries.some((entry) => entry.source === "dry_run");
    if (mode === "replay") {
      for (const entry of initialEntries) {
        const list = this.replayBuckets.get(entry.key) ?? [];
        list.push(entry);
        this.replayBuckets.set(entry.key, list);
      }
    }
  }

  static recordToFile(
    filePath: string,
    opts?: { force?: boolean; source?: CassetteSource },
  ): JsonlCassette {
    mkdirSync(dirname(filePath), { recursive: true });
    const flags = opts?.force ? "w" : "wx";
    try {
      const fd = openSync(filePath, flags, 0o600);
      closeSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        let isDir = false;
        try {
          isDir = statSync(filePath).isDirectory();
        } catch {
          // ignore stat race
        }
        if (isDir) {
          throw new EpochalError(`Cassette path is a directory: ${filePath}`);
        }
        throw new EpochalError(
          `Refusing to overwrite existing cassette at ${filePath}. Pass --force to overwrite.`,
        );
      }
      if (code === "EISDIR") {
        throw new EpochalError(`Cassette path is a directory: ${filePath}`);
      }
      throw new EpochalError(`Failed to open cassette for recording at ${filePath}: ${String(err)}`);
    }
    return new JsonlCassette("record", filePath, [], opts?.source ?? "live");
  }

  static recordInMemory(opts?: { source?: CassetteSource }): JsonlCassette {
    return new JsonlCassette("record", null, [], opts?.source ?? "live");
  }

  isDryRun(): boolean {
    return this.mode === "replay" ? this.replayHasDryRun : this.source === "dry_run";
  }

  static replayFromFile(filePath: string): JsonlCassette {
    if (!existsSync(filePath)) {
      throw new EpochalError(`Cassette file not found: ${filePath}`);
    }
    const raw = readFileSync(filePath, "utf8");
    const entries: CassetteEntry[] = [];
    for (const [idx, line] of raw.split("\n").entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new EpochalError(`Malformed JSONL cassette at ${filePath}:${idx + 1}: ${String(err)}`);
      }
      entries.push(parsed as CassetteEntry);
    }
    return new JsonlCassette("replay", filePath, entries);
  }

  static replayFromEntries(entries: readonly CassetteEntry[]): JsonlCassette {
    return new JsonlCassette("replay", null, [...entries]);
  }

  append(entry: CassetteEntry, secrets: readonly string[] = []): void {
    if (this.mode !== "record") {
      throw new EpochalError("Cannot append to a replay-mode cassette");
    }
    const redactor = (s: string): string => redactSecrets(s, secrets);
    const cleanEntry: CassetteEntry = {
      ...entry,
      source: entry.source ?? this.source,
      url: redactSecrets(entry.url, secrets),
      headers: sanitizeHeadersForCassette(entry.headers, secrets),
      body: redactJsonStrings(entry.body, redactor),
      response: {
        status: entry.response.status,
        headers: sanitizeHeadersForCassette(entry.response.headers, secrets),
        body_text: redactResponseBodyForCassette(entry.response.body_text, secrets),
      },
      ...(entry.transport_error !== undefined
        ? { transport_error: redactSecrets(entry.transport_error, secrets) }
        : {}),
    };
    const serialized = redactSecrets(JSON.stringify(cleanEntry), secrets);
    const parsedClean = JSON.parse(serialized) as CassetteEntry;
    this.recorded.push(parsedClean);
    if (this.filePath) {
      appendFileSync(this.filePath, serialized + "\n", "utf8");
    }
  }

  nextReplay(key: string, url: string): CassetteEntry {
    if (this.mode !== "replay") {
      throw new EpochalError("Cannot replay from a record-mode cassette");
    }
    const bucket = this.replayBuckets.get(key);
    if (!bucket || bucket.length === 0) {
      throw new CassetteMissError(key, url);
    }
    return bucket.shift()!;
  }

  getRecordedEntries(): readonly CassetteEntry[] {
    return this.recorded;
  }
}

const BARE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_NO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function resolveAcceptDatetime(
  acceptDatetime: string,
  nowMs: number = Date.now(),
): { raw: string; normalizedIso: string; epochMs: number } {
  const trimmed = acceptDatetime.trim();
  if (!trimmed) {
    throw new EpochalError("Accept-Datetime must be a non-empty timestamp string");
  }

  let epochMs: number;
  const bareMatch = trimmed.match(BARE_DATE_RE);
  if (bareMatch) {
    const year = Number(bareMatch[1]);
    const month = Number(bareMatch[2]);
    const day = Number(bareMatch[3]);
    const check = new Date(Date.UTC(year, month - 1, day, 23, 59, 59));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      throw new EpochalError(`Accept-Datetime is not a valid calendar date: ${acceptDatetime}`);
    }
    epochMs = check.getTime();
  } else if (ISO_NO_TZ_RE.test(trimmed)) {
    epochMs = Date.parse(trimmed + "Z");
  } else {
    epochMs = Date.parse(trimmed);
  }

  if (!Number.isFinite(epochMs)) {
    throw new EpochalError(`Accept-Datetime could not be parsed: ${acceptDatetime}`);
  }
  if (epochMs < EPOCHAL_MIN_INSTANT_MS) {
    throw new EpochalError(`Accept-Datetime must be on or after 1970-01-01T00:00:00Z, got ${acceptDatetime}`);
  }
  if (epochMs >= nowMs) {
    throw new EpochalError(`Accept-Datetime must be strictly in the past, got ${acceptDatetime}`);
  }

  const normalizedIso = new Date(epochMs).toISOString().replace(/\.000Z$/, "Z");
  return { raw: trimmed, normalizedIso, epochMs };
}

export function assertEchoedAsOf(
  requestedAcceptDatetime: string,
  echoedAsOf: unknown,
  nowMs: number = Date.now(),
): string {
  const requested = resolveAcceptDatetime(requestedAcceptDatetime, nowMs);
  if (typeof echoedAsOf !== "string" || !echoedAsOf.trim()) {
    throw new EpochalAsOfMismatchError(requested.normalizedIso, echoedAsOf, "missing echoed as_of", "missing");
  }
  const echoedMs = Date.parse(echoedAsOf);
  if (!Number.isFinite(echoedMs)) {
    throw new EpochalAsOfMismatchError(requested.normalizedIso, echoedAsOf, "unparseable echoed as_of", "unparseable");
  }
  if (echoedMs > requested.epochMs) {
    throw new EpochalAsOfMismatchError(
      requested.normalizedIso,
      echoedAsOf,
      "echoed as_of is later than requested Accept-Datetime",
      "later",
    );
  }
  if (echoedMs !== requested.epochMs) {
    throw new EpochalAsOfMismatchError(
      requested.normalizedIso,
      echoedAsOf,
      "echoed as_of is earlier than requested Accept-Datetime",
      "earlier",
    );
  }
  return echoedAsOf;
}

export interface EpochalClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  cassette?: JsonlCassette;
  budget?: RequestBudget;
  maxRequests?: number;
  nowMs?: () => number;
  perfNowMs?: () => number;
  strictAsOf?: boolean;
}

function collectResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function parseRetryAfter(value: string | undefined): number | null {
  if (!value) return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parseErrorEnvelope(
  status: number,
  bodyText: string,
  headers: Record<string, string>,
  secrets: readonly string[],
): EpochalApiError {
  let errorType = "http_error";
  let message = bodyText.trim() || `HTTP ${status}`;
  let requestId: string | null = headers["x-request-id"] ?? null;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { type?: unknown; message?: unknown; request_id?: unknown };
    };
    if (parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object") {
      if (typeof parsed.error.type === "string") errorType = parsed.error.type;
      if (typeof parsed.error.message === "string") message = parsed.error.message;
      if (typeof parsed.error.request_id === "string") requestId = parsed.error.request_id;
    }
  } catch {
    // Non-JSON error body; keep redacted text.
  }
  return new EpochalApiError({
    status,
    errorType: redactSecrets(errorType, secrets),
    message: redactSecrets(message, secrets),
    requestId: requestId !== null ? redactSecrets(requestId, secrets) : null,
    retryAfterSeconds: parseRetryAfter(headers["retry-after"]),
  });
}

export class EpochalClient {
  private readonly providedCredential?: string;
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly cassette?: JsonlCassette;
  readonly budget: RequestBudget;
  private readonly nowMs: () => number;
  private readonly perfNowMs: () => number;
  private readonly strictAsOf: boolean;
  private readonly telemetry: RequestTelemetry[] = [];

  constructor(options: EpochalClientOptions = {}) {
    const { apiKey } = options;
    this.providedCredential = apiKey;
    this.baseUrl = (options.baseUrl ?? EPOCHAL_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.cassette = options.cassette;
    this.budget = options.budget ?? new RequestBudget(options.maxRequests ?? DEFAULT_MAX_REQUESTS);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.perfNowMs = options.perfNowMs ?? (() => performance.now());
    this.strictAsOf = options.strictAsOf ?? true;
  }

  private resolveApiKeyForLiveCall(): string {
    // Read EPOCHAL_API_KEY by name only; never enumerate or log environment variables.
    const key = this.providedCredential ?? process.env["EPOCHAL_API_KEY"];
    if (!key || !key.trim()) {
      throw new MissingApiKeyError(
        "EPOCHAL_API_KEY",
        "Provide apiKey, set EPOCHAL_API_KEY, or use --replay / --mode dry-run.",
      );
    }
    return key.trim();
  }

  private knownSecrets(): string[] {
    const secrets: string[] = [];
    if (this.providedCredential) {
      secrets.push(this.providedCredential);
      const trimmed = this.providedCredential.trim();
      if (trimmed && trimmed !== this.providedCredential) secrets.push(trimmed);
    }
    const envKey = process.env["EPOCHAL_API_KEY"];
    if (envKey) {
      secrets.push(envKey);
      const trimmed = envKey.trim();
      if (trimmed && trimmed !== envKey) secrets.push(trimmed);
    }
    return secrets;
  }

  redact(text: string): string {
    return redactSecrets(text, this.knownSecrets());
  }

  getTelemetry(): readonly RequestTelemetry[] {
    return this.telemetry;
  }

  validateApiKey(): void {
    if (this.cassette?.mode === "replay") return;
    this.resolveApiKeyForLiveCall();
  }

  getRequestCount(): number {
    return this.budget.count;
  }

  private async postRaw(
    endpoint: string,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; headers: Record<string, string>; bodyText: string; latencyMs: number; fromCassette: boolean }> {
    const url = this.baseUrl + endpoint;
    const nonSecretHeaders: Record<string, string> = {
      "content-type": "application/json",
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      nonSecretHeaders[k.toLowerCase()] = v;
    }
    const secrets = this.knownSecrets();
    const sanitizedForKey = sanitizeHeadersForCassette(nonSecretHeaders, secrets);
    const cassetteKey = computeCassetteKey("POST", url, sanitizedForKey, body);

    if (this.cassette?.mode === "replay") {
      this.budget.consume();
      const entry = this.cassette.nextReplay(cassetteKey, url);
      if (entry.transport_error !== undefined || entry.response.status === 0) {
        const sanitizedErr = redactSecrets(entry.transport_error ?? "recorded transport failure", secrets);
        this.telemetry.push({
          provider: "epochal",
          endpoint,
          status: 0,
          ok: false,
          latency_ms: entry.latency_ms,
          from_cassette: true,
          error_type: "network_error",
        });
        throw new EpochalError(`Network error calling ${endpoint}: ${sanitizedErr}`);
      }
      const ok = entry.response.status >= 200 && entry.response.status < 300;
      const errType = ok ? undefined : parseErrorEnvelope(entry.response.status, entry.response.body_text, entry.response.headers, secrets).errorType;
      this.telemetry.push({
        provider: "epochal",
        endpoint,
        status: entry.response.status,
        ok,
        latency_ms: entry.latency_ms,
        from_cassette: true,
        error_type: errType,
      });
      if (!ok) {
        throw parseErrorEnvelope(entry.response.status, entry.response.body_text, entry.response.headers, secrets);
      }
      return {
        status: entry.response.status,
        headers: entry.response.headers,
        bodyText: entry.response.body_text,
        latencyMs: entry.latency_ms,
        fromCassette: true,
      };
    }

    const apiKey = this.resolveApiKeyForLiveCall();
    this.budget.consume();
    const activeSecrets = [...new Set([...secrets, apiKey])];
    const wireHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      ...extraHeaders,
    };

    const start = this.perfNowMs();
    let res: Response;
    let bodyText: string;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: wireHeaders,
        body: JSON.stringify(body),
        redirect: "error",
      });
      bodyText = await res.text();
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(this.perfNowMs() - start));
      const sanitizedErr = redactSecrets(String(err), activeSecrets);
      if (this.cassette?.mode === "record") {
        this.cassette.append(
          {
            version: 1,
            recorded_at: new Date(this.nowMs()).toISOString(),
            key: cassetteKey,
            provider: "epochal",
            method: "POST",
            url,
            headers: sanitizedForKey,
            body,
            response: { status: 0, headers: {}, body_text: "" },
            transport_error: sanitizedErr,
            latency_ms: latencyMs,
          },
          activeSecrets,
        );
      }
      this.telemetry.push({
        provider: "epochal",
        endpoint,
        status: 0,
        ok: false,
        latency_ms: latencyMs,
        from_cassette: false,
        error_type: "network_error",
      });
      throw new EpochalError(`Network error calling ${endpoint}: ${sanitizedErr}`);
    }

    const latencyMs = Math.max(0, Math.round(this.perfNowMs() - start));
    const responseHeaders = collectResponseHeaders(res.headers);

    if (this.cassette?.mode === "record") {
      this.cassette.append(
        {
          version: 1,
          recorded_at: new Date(this.nowMs()).toISOString(),
          key: cassetteKey,
          provider: "epochal",
          method: "POST",
          url,
          headers: sanitizedForKey,
          body,
          response: {
            status: res.status,
            headers: responseHeaders,
            body_text: bodyText,
          },
          latency_ms: latencyMs,
        },
        activeSecrets,
      );
    }

    const ok = res.status >= 200 && res.status < 300;
    if (!ok) {
      const apiErr = parseErrorEnvelope(res.status, bodyText, responseHeaders, activeSecrets);
      this.telemetry.push({
        provider: "epochal",
        endpoint,
        status: res.status,
        ok: false,
        latency_ms: latencyMs,
        from_cassette: false,
        error_type: apiErr.errorType,
      });
      throw apiErr;
    }

    this.telemetry.push({
      provider: "epochal",
      endpoint,
      status: res.status,
      ok: true,
      latency_ms: latencyMs,
      from_cassette: false,
    });

    return { status: res.status, headers: responseHeaders, bodyText, latencyMs, fromCassette: false };
  }

  async timePortalSearch(
    query: string,
    acceptDatetime: string,
    opts: TimePortalSearchOptions = {},
  ): Promise<TimePortalSearchResponse> {
    if (!query || query.length > 1000) {
      throw new EpochalError("query must be between 1 and 1,000 characters");
    }
    const instant = resolveAcceptDatetime(acceptDatetime, this.nowMs());
    if (opts.num_results !== undefined && (!Number.isInteger(opts.num_results) || opts.num_results < 1 || opts.num_results > 20)) {
      throw new EpochalError("num_results must be an integer between 1 and 20");
    }
    if (opts.published_after !== undefined) {
      const afterMs = Date.parse(opts.published_after);
      if (!Number.isFinite(afterMs) || afterMs >= instant.epochMs) {
        throw new EpochalError("published_after must be a valid timestamp strictly earlier than Accept-Datetime");
      }
    }

    const body: Record<string, unknown> = { query };
    if (opts.num_results !== undefined) body.num_results = opts.num_results;
    if (opts.domains !== undefined) body.domains = opts.domains;
    if (opts.exclude_domains !== undefined) body.exclude_domains = opts.exclude_domains;
    if (opts.languages !== undefined) body.languages = opts.languages;
    if (opts.published_after !== undefined) body.published_after = opts.published_after;
    if (opts.categories !== undefined) body.categories = opts.categories;
    if (opts.include_text !== undefined) body.include_text = opts.include_text;

    const raw = await this.postRaw("/v1/time-portal/search", body, {
      "Accept-Datetime": instant.raw,
    });
    const parsed = redactJsonStrings(
      JSON.parse(raw.bodyText) as TimePortalSearchResponse,
      (s) => this.redact(s),
    );
    if (this.strictAsOf) {
      const ownAsOf =
        parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "as_of")
          ? parsed.as_of
          : undefined;
      assertEchoedAsOf(instant.raw, ownAsOf, this.nowMs());
    }
    return parsed;
  }

  async timePortalFetch(
    url: string,
    acceptDatetime: string,
    opts: TimePortalFetchPageOptions,
  ): Promise<TimePortalFetchPageResponse>;
  async timePortalFetch(
    url: string,
    acceptDatetime: string,
    opts?: TimePortalFetchStructuredOptions,
  ): Promise<TimePortalFetchStructuredResponse>;
  async timePortalFetch(
    url: string,
    acceptDatetime: string,
    opts: TimePortalFetchOptions = {},
  ): Promise<TimePortalFetchResponse> {
    if (!/^https?:\/\//i.test(url)) {
      throw new EpochalError(`url must be a full http or https URL, got ${url}`);
    }
    const instant = resolveAcceptDatetime(acceptDatetime, this.nowMs());
    const format = opts.format ?? "structured";
    const body: Record<string, unknown> = { url, format };
    if (format === "structured" && "max_characters" in opts && opts.max_characters !== undefined) {
      if (!Number.isInteger(opts.max_characters) || opts.max_characters < 1 || opts.max_characters > 1_000_000) {
        throw new EpochalError("max_characters must be an integer between 1 and 1,000,000");
      }
      body.max_characters = opts.max_characters;
    }

    const raw = await this.postRaw("/v1/time-portal/fetch", body, {
      "Accept-Datetime": instant.raw,
    });

    if (format === "page") {
      const statusHeader = raw.headers["x-fetch-status-code"];
      const parsedCode = statusHeader !== undefined ? Number.parseInt(statusHeader, 10) : 0;
      const fetchStatusCode = Number.isFinite(parsedCode) ? parsedCode : 0;
      const secrets = this.knownSecrets();
      const fetchStatusMessage = redactSecrets(raw.headers["x-fetch-status-message"] ?? "", secrets);
      const rawRequestId = raw.headers["x-request-id"] ?? null;
      const requestId = rawRequestId !== null ? redactSecrets(rawRequestId, secrets) : null;
      const rawContentType = raw.headers["content-type"] ?? null;
      const contentType = rawContentType !== null ? redactSecrets(rawContentType, secrets) : null;
      const mementoDatetime = raw.headers["memento-datetime"]?.trim() || null;
      const safeMemento = mementoDatetime !== null ? redactSecrets(mementoDatetime, secrets) : null;
      const isSuccessfulCapture = statusHeader === undefined || (fetchStatusCode >= 200 && fetchStatusCode < 300);

      if (this.strictAsOf) {
        if (mementoDatetime) {
          const mementoMs = Date.parse(mementoDatetime);
          if (!Number.isFinite(mementoMs)) {
            throw new EpochalAsOfMismatchError(
              instant.normalizedIso,
              safeMemento,
              "unparseable Memento-Datetime header",
              "unparseable",
            );
          }
          if (mementoMs > instant.epochMs) {
            throw new EpochalAsOfMismatchError(
              instant.normalizedIso,
              safeMemento,
              "Memento-Datetime header exceeds requested Accept-Datetime",
              "later",
            );
          }
        } else if (isSuccessfulCapture) {
          throw new EpochalAsOfMismatchError(
            instant.normalizedIso,
            null,
            "missing Memento-Datetime header on page capture",
            "missing",
          );
        }
      }
      return {
        format: "page",
        as_of: mementoDatetime ? instant.normalizedIso : null,
        request_id: requestId,
        url: this.redact(url),
        fetch_status_code: fetchStatusCode,
        fetch_status_message: fetchStatusMessage,
        content_type: contentType,
        memento_datetime: safeMemento,
        body: this.redact(raw.bodyText),
      };
    }

    const parsed = redactJsonStrings(
      JSON.parse(raw.bodyText) as Omit<TimePortalFetchStructuredResponse, "format">,
      (s) => this.redact(s),
    );
    if (this.strictAsOf) {
      const ownAsOf =
        parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "as_of")
          ? parsed.as_of
          : undefined;
      assertEchoedAsOf(instant.raw, ownAsOf, this.nowMs());
    }
    return { format: "structured", ...parsed };
  }

  async liveSearch(query: string, opts: LiveSearchOptions = {}): Promise<LiveSearchResponse> {
    if (!query || query.length > 1000) {
      throw new EpochalError("query must be between 1 and 1,000 characters");
    }
    if (opts.num_results !== undefined && (!Number.isInteger(opts.num_results) || opts.num_results < 1 || opts.num_results > 20)) {
      throw new EpochalError("num_results must be an integer between 1 and 20");
    }

    const body: Record<string, unknown> = { query };
    if (opts.num_results !== undefined) body.num_results = opts.num_results;
    if (opts.domains !== undefined) body.domains = opts.domains;
    if (opts.exclude_domains !== undefined) body.exclude_domains = opts.exclude_domains;
    if (opts.languages !== undefined) body.languages = opts.languages;
    if (opts.location !== undefined) body.location = opts.location;
    if (opts.published_after !== undefined) body.published_after = opts.published_after;
    if (opts.published_before !== undefined) body.published_before = opts.published_before;
    if (opts.categories !== undefined) body.categories = opts.categories;
    if (opts.include_text !== undefined) body.include_text = opts.include_text;

    const raw = await this.postRaw("/v1/search", body);
    return redactJsonStrings(
      JSON.parse(raw.bodyText) as LiveSearchResponse,
      (s) => this.redact(s),
    );
  }

  async liveFetch(url: string, opts: LiveFetchOptions = {}): Promise<LiveFetchResponse> {
    if (!/^https?:\/\//i.test(url)) {
      throw new EpochalError(`url must be a full http or https URL, got ${url}`);
    }
    const body: Record<string, unknown> = { url };
    if (opts.max_characters !== undefined) {
      if (!Number.isInteger(opts.max_characters) || opts.max_characters < 1 || opts.max_characters > 1_000_000) {
        throw new EpochalError("max_characters must be an integer between 1 and 1,000,000");
      }
      body.max_characters = opts.max_characters;
    }

    const extraHeaders: Record<string, string> = {};
    if (opts.cacheControl) {
      extraHeaders["Cache-Control"] = opts.cacheControl;
    } else if (opts.maxAgeSeconds !== undefined) {
      if (!Number.isInteger(opts.maxAgeSeconds) || opts.maxAgeSeconds < 0) {
        throw new EpochalError("maxAgeSeconds must be a non-negative integer");
      }
      extraHeaders["Cache-Control"] = `max-age=${opts.maxAgeSeconds}`;
    }

    const raw = await this.postRaw("/v1/fetch", body, extraHeaders);
    return redactJsonStrings(
      JSON.parse(raw.bodyText) as LiveFetchResponse,
      (s) => this.redact(s),
    );
  }
}
