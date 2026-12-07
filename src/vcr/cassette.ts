// Deterministic saved-tool-response VCR cassette recorder and replayer (R149).
//
// Stores tool interactions in JSONL keyed by (tool, canonical normalized request SHA-256,
// optional accept_datetime cutoff). Supports mode: "off" | "record" | "replay".
// - replay mode is strictly fail-closed: missing entries throw VcrMissError (E_VCR_MISS)
//   and the live callback is never invoked ($0 deterministic debugging).
// - Secret headers and fields (x-api-key, authorization, api_key, token, cookie, set-cookie,
//   and related credential names) are stripped recursively before hashing and before writing
//   to disk so secrets never enter cassettes and keyless replay matches keyed recordings.
// - Response headers pass through an explicit allowlist (with secret headers always denied),
//   preserving status, allowlisted headers, body, latency_ms, and optional cost_usd.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type VcrMode = "off" | "record" | "replay";

export const VCR_MODES: readonly VcrMode[] = ["off", "record", "replay"];

export const DEFAULT_ALLOWED_RESPONSE_HEADERS: readonly string[] = [
  "cache-control",
  "content-encoding",
  "content-length",
  "content-type",
  "date",
  "etag",
  "last-modified",
  "retry-after",
  "vary",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-request-id",
];

const SENSITIVE_KEY_EXACT = new Set([
  "x-api-key",
  "x_api_key",
  "authorization",
  "proxy-authorization",
  "proxy_authorization",
  "api_key",
  "api-key",
  "apikey",
  "token",
  "cookie",
  "set-cookie",
  "set_cookie",
  "secret",
  "password",
  "passwd",
  "bearer",
  "private_key",
  "private-key",
  "signature",
  "sig",
  "x-amz-signature",
  "x_amz_signature",
  "x-amz-credential",
  "x_amz_credential",
  "x-amz-security-token",
  "x_amz_security_token",
]);

const NON_SECRET_KEYS = new Set([
  "page_token",
  "page-token",
  "next_token",
  "next-token",
  "next_page_token",
  "next-page-token",
  "prev_token",
  "prev-token",
  "prev_page_token",
  "prev-page-token",
  "continuation_token",
  "continuation-token",
  "cursor_token",
  "cursor-token",
  "sync_token",
  "sync-token",
  "pagination_token",
  "pagination-token",
  "auth_required",
  "auth-required",
  "auth_type",
  "auth-type",
  "auth_mode",
  "auth-mode",
  "auth_method",
  "auth-method",
  "auth_scheme",
  "auth-scheme",
  "auth_provider",
  "auth-provider",
]);

const SENSITIVE_KEY_PATTERN =
  /(?:(?:^|[_-])(?:api[_-]?key|auth(?:orization)?|cookie|secret|password|passwd|private[_-]?key|bearer)(?:$|[_-])|(?:^|[_-])token$)/i;

const RAW_SECRET_HEADER_LINE =
  /(^|[\r\n])([ \t]*(?:authorization|proxy-authorization|x-api-key|cookie|set-cookie)[ \t]*:[ \t]*)[^\r\n]*/gi;

const ISO_WITH_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const INTEGER_LEXEME = /^-?(?:0|[1-9]\d*)$/;

export interface VcrMissDetails {
  tool: string;
  requestSha256: string;
  acceptDatetime: string | null;
  cassettePath: string;
}

export class VcrMissError extends Error {
  readonly code = "E_VCR_MISS" as const;

  constructor(readonly details: VcrMissDetails, message?: string) {
    super(
      message ??
        "E_VCR_MISS: no recorded entry for tool=" +
          details.tool +
          " request_sha256=" +
          details.requestSha256 +
          " accept_datetime=" +
          (details.acceptDatetime ?? "none") +
          " in " +
          details.cassettePath,
    );
    this.name = "VcrMissError";
  }
}

export interface VcrRequest {
  tool: string;
  input: unknown;
  /** Optional temporal cutoff isolating cassette entries across time cutoffs. */
  accept_datetime?: string | null;
}

export interface VcrHarHeader {
  readonly name: string;
  readonly value: string;
  readonly comment?: string;
}

export type VcrHeadersInput =
  | Record<string, string>
  | Headers
  | readonly (readonly [string, string])[]
  | readonly VcrHarHeader[]
  | readonly string[];

export interface VcrResponse {
  status: number;
  headers?: VcrHeadersInput;
  body: unknown;
  latency_ms?: number;
  cost_usd?: number;
}

export interface VcrRecordedResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  latency_ms: number;
  cost_usd?: number;
}

export interface VcrKey {
  key: string;
  tool: string;
  request_sha256: string;
  accept_datetime: string | null;
  normalized_request: unknown;
}

export interface VcrCassetteEntry {
  schema: 1;
  key: string;
  tool: string;
  request_sha256: string;
  accept_datetime: string | null;
  request: unknown;
  response: VcrRecordedResponse;
  recorded_at: string;
}

export interface VcrCassetteOptions {
  path: string;
  mode: VcrMode;
  /** Optional override for allowlisted response headers (secret headers remain denied unconditionally). */
  allowedResponseHeaders?: readonly string[];
  /** Optional clock for deterministic recorded_at timestamps in tests. */
  now?: () => Date;
}

export interface VcrStats {
  hits: number;
  misses: number;
  recorded: number;
  passthrough: number;
}

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

/** Returns true when a header, query parameter, or object field name can carry a credential or session secret. */
export function isSensitiveKey(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const lower = trimmed.toLowerCase();
  if (NON_SECRET_KEYS.has(lower) || NON_SECRET_KEYS.has(snake)) return false;
  if (SENSITIVE_KEY_EXACT.has(lower) || SENSITIVE_KEY_EXACT.has(snake)) return true;
  return SENSITIVE_KEY_PATTERN.test(lower) || SENSITIVE_KEY_PATTERN.test(snake);
}

/** Returns true when a URL/form/URLSearchParams query parameter name carries a credential (including bare `key`). */
export function isSensitiveQueryParam(name: string): boolean {
  return name.trim().toLowerCase() === "key" || isSensitiveKey(name);
}

class RawJsonNumber {
  constructor(readonly raw: string) {}
}

/** Normalizes a finite RFC-8259 numeric lexeme to canonical (sign, significant digits, base-10 exponent). */
function normalizeDecimalLexeme(raw: string): { sign: string; sig: string; exp: number } | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!m) return null;
  const sign = m[1]!;
  const intPart = m[2]!;
  const fracPart = m[3] ?? "";
  const expPart = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (!Number.isFinite(expPart)) return null;
  const combined = intPart + fracPart;
  const strippedLeading = combined.replace(/^0+/, "");
  if (!strippedLeading) {
    return { sign: "", sig: "0", exp: 0 };
  }
  const strippedTrailing = strippedLeading.replace(/0+$/, "");
  const trailingZeros = strippedLeading.length - strippedTrailing.length;
  return {
    sign,
    sig: strippedTrailing,
    exp: expPart - fracPart.length + trailingZeros,
  };
}

function canRoundTripExactNumber(raw: string, num: number): boolean {
  if (!Number.isFinite(num)) return false;
  if (raw === "-0") return false;
  if (INTEGER_LEXEME.test(raw)) {
    return Number.isSafeInteger(num) && String(num) === raw;
  }
  const a = normalizeDecimalLexeme(raw);
  const b = normalizeDecimalLexeme(num.toString());
  if (!a || !b) return false;
  return a.sign === b.sign && a.sig === b.sig && a.exp === b.exp;
}

/**
 * RFC-8259 JSON parser that preserves exact numeric lexemes for integers outside IEEE-754 safe
 * integer precision (> 2^53 - 1 or < -(2^53 - 1)) and non-finite magnitudes so scrubbing or
 * canonicalizing JSON-string payloads never corrupts large numeric IDs.
 */
function parseJsonPreservingLargeInts(text: string): unknown {
  let pos = 0;
  const len = text.length;

  const skipWs = (): void => {
    while (pos < len) {
      const code = text.charCodeAt(pos);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) pos++;
      else break;
    }
  };

  const parseString = (): string => {
    const start = pos;
    if (text.charCodeAt(pos) !== 0x22) throw new SyntaxError("expected string");
    pos++;
    while (pos < len) {
      const code = text.charCodeAt(pos);
      if (code === 0x22) {
        pos++;
        return JSON.parse(text.slice(start, pos)) as string;
      }
      if (code === 0x5c) {
        pos += 2;
        continue;
      }
      if (code < 0x20) throw new SyntaxError("unescaped control character in JSON string");
      pos++;
    }
    throw new SyntaxError("unterminated JSON string");
  };

  const parseNumber = (): number | RawJsonNumber => {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new SyntaxError("unexpected end of JSON number");
    if (text.charCodeAt(pos) === 0x30) {
      pos++;
    } else if (text.charCodeAt(pos) >= 0x31 && text.charCodeAt(pos) <= 0x39) {
      pos++;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    } else {
      throw new SyntaxError("invalid JSON number");
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
        throw new SyntaxError("invalid JSON fraction");
      }
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || text.charCodeAt(pos) < 0x30 || text.charCodeAt(pos) > 0x39) {
        throw new SyntaxError("invalid JSON exponent");
      }
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    }
    const raw = text.slice(start, pos);
    const num = Number(raw);
    if (!canRoundTripExactNumber(raw, num)) {
      return new RawJsonNumber(raw);
    }
    return num;
  };

  type Frame =
    | { kind: "object"; container: Record<string, unknown>; key: string }
    | { kind: "array"; container: unknown[] };

  const stack: Frame[] = [];
  let hasRoot = false;
  let root: unknown = undefined;

  const attach = (value: unknown): void => {
    if (stack.length === 0) {
      root = value;
      hasRoot = true;
      return;
    }
    const top = stack[stack.length - 1]!;
    if (top.kind === "object") {
      top.container[top.key] = value;
    } else {
      top.container.push(value);
    }
  };

  outer: while (true) {
    skipWs();
    if (pos >= len) throw new SyntaxError("unexpected end of JSON");
    const ch = text.charCodeAt(pos);
    let completed = false;

    if (ch === 0x7b) {
      pos++;
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        attach(obj);
        completed = true;
      } else {
        const key = parseString();
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) throw new SyntaxError("expected ':'");
        pos++;
        stack.push({ kind: "object", container: obj, key });
      }
    } else if (ch === 0x5b) {
      pos++;
      const arr: unknown[] = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        attach(arr);
        completed = true;
      } else {
        stack.push({ kind: "array", container: arr });
      }
    } else if (ch === 0x22) {
      attach(parseString());
      completed = true;
    } else if (ch === 0x74 && text.startsWith("true", pos)) {
      pos += 4;
      attach(true);
      completed = true;
    } else if (ch === 0x66 && text.startsWith("false", pos)) {
      pos += 5;
      attach(false);
      completed = true;
    } else if (ch === 0x6e && text.startsWith("null", pos)) {
      pos += 4;
      attach(null);
      completed = true;
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      attach(parseNumber());
      completed = true;
    } else {
      throw new SyntaxError("unexpected JSON token at " + pos);
    }

    if (!completed) continue;

    while (stack.length > 0) {
      skipWs();
      if (pos >= len) {
        throw new SyntaxError(
          stack[stack.length - 1]!.kind === "object" ? "unterminated JSON object" : "unterminated JSON array",
        );
      }
      const next = text.charCodeAt(pos);
      const top = stack[stack.length - 1]!;
      if (top.kind === "object") {
        if (next === 0x7d) {
          pos++;
          stack.pop();
          attach(top.container);
          continue;
        }
        if (next !== 0x2c) throw new SyntaxError("expected ',' or '}'");
        pos++;
        skipWs();
        const key = parseString();
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) throw new SyntaxError("expected ':'");
        pos++;
        top.key = key;
        continue outer;
      } else {
        if (next === 0x5d) {
          pos++;
          stack.pop();
          attach(top.container);
          continue;
        }
        if (next !== 0x2c) throw new SyntaxError("expected ',' or ']'");
        pos++;
        continue outer;
      }
    }

    break;
  }

  skipWs();
  if (!hasRoot || pos !== len) throw new SyntaxError("trailing data after JSON value");
  return root;
}

function stringifyPreservingRawNumbers(value: unknown): string {
  if (value instanceof RawJsonNumber) return value.raw;
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stringifyPreservingRawNumbers).join(",") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + stringifyPreservingRawNumbers(obj[k])).join(",") + "}";
  }
  return JSON.stringify(String(value));
}

/** Deterministic canonical JSON string with sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value instanceof RawJsonNumber) return value.raw;
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
  }
  return JSON.stringify(String(value));
}

type HeaderContext = "none" | "headers_suffix" | "http" | "raw";

interface ScrubOptions {
  headerContext: HeaderContext;
  /** True during normalizeVcrRequest (canonicalize HTTP header bags and sort query params); false during scrubSecrets (scrub in place without reshaping response bodies). */
  canonicalize: boolean;
  sortQueryParams: boolean;
}

const HTTP_HEADER_BAG_KEY =
  /^(?:headers|(?:raw[_-]?)?(?:request|response|req|res|http|fetch|init|extra|default|custom|proxy|client|server|upstream|downstream|incoming|outgoing|forwarded|common)[_-]?headers|raw[_-]?headers)$/;
const RAW_HEADERS_KEY = /^raw[_-]?(?:(?:request|response|req|res|http)[_-]?)?headers$/;

function normalizeContainerKey(key: string): string {
  return key.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function headerContextForKey(key: string): HeaderContext {
  const norm = normalizeContainerKey(key);
  if (!norm) return "none";
  if (RAW_HEADERS_KEY.test(norm)) return "raw";
  if (HTTP_HEADER_BAG_KEY.test(norm)) return "http";
  if (norm.endsWith("headers")) return "headers_suffix";
  return "none";
}

function isHeaderTupleArray(value: readonly unknown[]): value is ReadonlyArray<readonly [string, unknown]> {
  return value.length > 0 && value.every((item) => Array.isArray(item) && item.length === 2 && typeof item[0] === "string");
}

function hasHarHeaderNameValue(value: unknown): value is Record<string, unknown> & { name: string; value: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.name === "string" && Object.hasOwn(obj, "value");
}

function isPureHarHeaderArray(
  value: readonly unknown[],
): value is ReadonlyArray<Record<string, unknown> & { name: string; value: unknown }> {
  return (
    value.length > 0 &&
    value.every((item) => hasHarHeaderNameValue(item) && Object.keys(item).every((k) => k === "name" || k === "value"))
  );
}

const HTTP_HEADER_FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isValidHeaderFieldName(value: unknown): value is string {
  return typeof value === "string" && HTTP_HEADER_FIELD_NAME.test(value.trim());
}

function isFlatHeaderPairNames(arr: readonly string[]): boolean {
  if (arr.length < 2) return false;
  for (let i = 0; i + 1 < arr.length; i += 2) {
    if (!isValidHeaderFieldName(arr[i])) return false;
  }
  return true;
}

function isRawHeaderPairArray(value: readonly unknown[]): value is readonly string[] {
  return (
    value.length >= 2 &&
    value.length % 2 === 0 &&
    value.every((item) => typeof item === "string") &&
    isFlatHeaderPairNames(value as readonly string[])
  );
}

function normalizeHeaderEntries(
  entries: Iterable<readonly [string, unknown]>,
  sortQueryParams: boolean,
  canonicalize: boolean,
): { value: Record<string, unknown>; changed: boolean } {
  const acc = new Map<string, unknown>();
  let changed = false;
  for (const [rawKey, rawVal] of entries) {
    if (rawVal === undefined) continue;
    const key = rawKey.trim().toLowerCase();
    if (!key || isSensitiveKey(rawKey) || isSensitiveKey(key)) {
      changed = true;
      continue;
    }
    const child =
      typeof rawVal === "string"
        ? scrubStringValue(rawVal, sortQueryParams)
        : scrubValueTracked(rawVal, { headerContext: "none", canonicalize, sortQueryParams });
    if (child.changed) changed = true;
    if (acc.has(key)) {
      const prev = acc.get(key);
      if (typeof prev === "string" && typeof child.value === "string") {
        acc.set(key, prev + ", " + child.value);
      } else {
        acc.set(key, child.value);
      }
    } else {
      acc.set(key, child.value);
    }
  }
  const sortedKeys = [...acc.keys()].sort();
  const out: Record<string, unknown> = {};
  for (const k of sortedKeys) out[k] = acc.get(k);
  return { value: out, changed };
}

function scrubStringValue(value: string, sortQueryParams: boolean): { value: string; changed: boolean } {
  let out = value;
  let secretChanged = false;
  if (/^https?:\/\//i.test(out)) {
    try {
      const url = new URL(out);
      const kept: Array<[string, string]> = [];
      let urlSecretRemoved = false;
      if (url.username || url.password) {
        url.username = "";
        url.password = "";
        urlSecretRemoved = true;
      }
      for (const [k, v] of url.searchParams.entries()) {
        if (isSensitiveQueryParam(k)) {
          urlSecretRemoved = true;
          continue;
        }
        kept.push([k, v]);
      }
      if (urlSecretRemoved) secretChanged = true;
      if (urlSecretRemoved || (sortQueryParams && kept.length > 1)) {
        if (sortQueryParams) {
          // Stable sort by key only so distinct keys canonicalize while repeated keys keep priority order.
          kept.sort((a, b) => a[0].localeCompare(b[0]));
        }
        url.search = "";
        for (const [k, v] of kept) url.searchParams.append(k, v);
        out = url.toString();
      }
    } catch {
      // Leave unparseable URL-like strings for structured/header scrubbing below.
    }
  } else if (/^\/\/[^\s/"']+/.test(out) && !/\s/.test(out)) {
    try {
      const url = new URL("https:" + out);
      const kept: Array<[string, string]> = [];
      let urlSecretRemoved = false;
      if (url.username || url.password) {
        url.username = "";
        url.password = "";
        urlSecretRemoved = true;
      }
      for (const [k, v] of url.searchParams.entries()) {
        if (isSensitiveQueryParam(k)) {
          urlSecretRemoved = true;
          continue;
        }
        kept.push([k, v]);
      }
      if (urlSecretRemoved) secretChanged = true;
      if (urlSecretRemoved || (sortQueryParams && kept.length > 1)) {
        if (sortQueryParams) {
          kept.sort((a, b) => a[0].localeCompare(b[0]));
        }
        url.search = "";
        for (const [k, v] of kept) url.searchParams.append(k, v);
        out = "//" + url.toString().slice("https://".length);
      }
    } catch {
      // Leave unparseable network-path strings for fallback scrubbing below.
    }
  } else if (/^[^\s?#"'{[\]]+\?[^\s#"']*(?:#[^\s"']*)?$/.test(out)) {
    const qIdx = out.indexOf("?");
    const hashIdx = out.indexOf("#", qIdx + 1);
    const basePart = out.slice(0, qIdx);
    const queryPart = hashIdx === -1 ? out.slice(qIdx + 1) : out.slice(qIdx + 1, hashIdx);
    const hashPart = hashIdx === -1 ? "" : out.slice(hashIdx);
    const params = new URLSearchParams(queryPart);
    const kept: Array<[string, string]> = [];
    let relSecretRemoved = false;
    for (const [k, v] of params.entries()) {
      if (isSensitiveQueryParam(k)) {
        relSecretRemoved = true;
        continue;
      }
      kept.push([k, v]);
    }
    if (relSecretRemoved) secretChanged = true;
    if (relSecretRemoved || (sortQueryParams && kept.length > 1)) {
      if (sortQueryParams) {
        kept.sort((a, b) => a[0].localeCompare(b[0]));
      }
      const rebuilt = new URLSearchParams();
      for (const [k, v] of kept) rebuilt.append(k, v);
      const qStr = rebuilt.toString();
      out = basePart + (qStr ? "?" + qStr : "") + hashPart;
    }
  }
  const trimmed = out.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = parseJsonPreservingLargeInts(trimmed);
      if (parsed && typeof parsed === "object") {
        const scrubbed = scrubValueTracked(parsed, {
          headerContext: "none",
          canonicalize: sortQueryParams,
          sortQueryParams,
        });
        if (scrubbed.changed || sortQueryParams) {
          return {
            value: stringifyPreservingRawNumbers(scrubbed.value),
            changed: scrubbed.changed || secretChanged,
          };
        }
        return { value: out, changed: secretChanged };
      }
    } catch (err) {
      // Only fall through for ordinary non-JSON strings; fail closed on RangeError/stack-overflow
      // so deeply nested valid JSON can never bypass structured credential scrubbing.
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  if (/^&*[^=&\s]+=[^&\r\n]*(?:&+[^=&\s]+=[^&\r\n]*)*&*$/.test(trimmed)) {
    const params = new URLSearchParams(trimmed);
    const kept: Array<[string, string]> = [];
    let removed = false;
    for (const [k, v] of params.entries()) {
      if (isSensitiveQueryParam(k)) {
        removed = true;
        continue;
      }
      kept.push([k, v]);
    }
    if (removed) {
      const rebuilt = new URLSearchParams();
      for (const [k, v] of kept) rebuilt.append(k, v);
      return { value: rebuilt.toString(), changed: true };
    }
  }
  const redacted = out.replace(RAW_SECRET_HEADER_LINE, "$1$2[REDACTED]");
  if (redacted !== out) {
    return { value: redacted, changed: true };
  }
  return { value: out, changed: secretChanged };
}

function scrubValueTracked(
  value: unknown,
  opts: ScrubOptions,
): { value: unknown; changed: boolean } {
  if (value instanceof RawJsonNumber) return { value, changed: false };
  if (value === null || value === undefined) return { value: null, changed: false };
  if (typeof value === "string") return scrubStringValue(value, opts.sortQueryParams);
  if (typeof value === "bigint") return { value: value.toString(), changed: false };
  if (typeof value === "number") return { value: Number.isFinite(value) ? value : null, changed: false };
  if (typeof value === "boolean") return { value, changed: false };
  if (value instanceof URL) {
    return scrubStringValue(value.toString(), opts.sortQueryParams);
  }
  if (value instanceof Headers) {
    return normalizeHeaderEntries(value.entries(), opts.sortQueryParams, opts.canonicalize);
  }
  if (value instanceof URLSearchParams) {
    const kept: Array<[string, string]> = [];
    let changed = false;
    for (const [k, v] of value.entries()) {
      if (isSensitiveQueryParam(k)) {
        changed = true;
        continue;
      }
      const scrubbedVal = scrubStringValue(v, false);
      if (scrubbedVal.changed) changed = true;
      kept.push([k, scrubbedVal.value]);
    }
    if (opts.sortQueryParams && kept.length > 1) {
      kept.sort((a, b) => a[0].localeCompare(b[0]));
    }
    const rebuilt = new URLSearchParams();
    for (const [k, v] of kept) rebuilt.append(k, v);
    return { value: rebuilt.toString(), changed };
  }
  if (Array.isArray(value)) {
    const arr: readonly unknown[] = value;
    const isHttpBag = opts.headerContext === "http" || opts.headerContext === "raw";
    const scrubHeaderItems = opts.headerContext !== "none";
    if (isHttpBag && opts.canonicalize && isRawHeaderPairArray(arr)) {
      const pairs: Array<[string, string]> = [];
      for (let i = 0; i < arr.length; i += 2) {
        pairs.push([arr[i]!, arr[i + 1]!]);
      }
      return normalizeHeaderEntries(pairs, opts.sortQueryParams, opts.canonicalize);
    }
    if (opts.headerContext === "http" && arr.length >= 2 && arr.every((item) => typeof item === "string") && isFlatHeaderPairNames(arr as readonly string[])) {
      let changed = false;
      const out: unknown[] = [];
      let i = 0;
      while (i < arr.length) {
        if (i + 1 < arr.length && isValidHeaderFieldName(arr[i])) {
          const name = arr[i] as string;
          const rawVal = arr[i + 1];
          if (isSensitiveKey(name)) {
            changed = true;
            i += 2;
            continue;
          }
          const scrubbedVal = scrubValueTracked(rawVal, {
            headerContext: "none",
            canonicalize: opts.canonicalize,
            sortQueryParams: opts.sortQueryParams,
          });
          if (scrubbedVal.changed) changed = true;
          out.push(name, scrubbedVal.value);
          i += 2;
          continue;
        }
        const trailing = scrubValueTracked(arr[i], {
          headerContext: "none",
          canonicalize: opts.canonicalize,
          sortQueryParams: opts.sortQueryParams,
        });
        if (trailing.changed) changed = true;
        out.push(trailing.value);
        i += 1;
      }
      return { value: out, changed };
    }
    if (opts.headerContext === "raw") {
      if (opts.canonicalize) {
        if (isHeaderTupleArray(arr)) {
          return normalizeHeaderEntries(arr, opts.sortQueryParams, opts.canonicalize);
        }
        if (isPureHarHeaderArray(arr)) {
          return normalizeHeaderEntries(
            arr.map((h) => [h.name, h.value] as const),
            opts.sortQueryParams,
            opts.canonicalize,
          );
        }
      }
      let changed = false;
      const out: unknown[] = [];
      let i = 0;
      while (i < arr.length) {
        const cur = arr[i];
        if (Array.isArray(cur) && cur.length === 2 && typeof cur[0] === "string" && isSensitiveKey(cur[0])) {
          changed = true;
          i += 1;
          continue;
        }
        if (hasHarHeaderNameValue(cur) && isSensitiveKey(cur.name)) {
          changed = true;
          i += 1;
          continue;
        }
        if (i + 1 < arr.length && isValidHeaderFieldName(cur)) {
          const next = arr[i + 1];
          if (isSensitiveKey(cur)) {
            changed = true;
            i += 2;
            continue;
          }
          const nextIsStructured = next !== null && typeof next === "object";
          if (!nextIsStructured) {
            const scrubbedVal = scrubValueTracked(next, {
              headerContext: "none",
              canonicalize: opts.canonicalize,
              sortQueryParams: opts.sortQueryParams,
            });
            if (scrubbedVal.changed) changed = true;
            out.push(cur, scrubbedVal.value);
            i += 2;
            continue;
          }
        }
        const child = scrubValueTracked(cur, {
          headerContext: "none",
          canonicalize: opts.canonicalize,
          sortQueryParams: opts.sortQueryParams,
        });
        if (child.changed) changed = true;
        out.push(child.value);
        i += 1;
      }
      return { value: out, changed };
    }
    if (isHttpBag && opts.canonicalize) {
      if (isHeaderTupleArray(arr)) {
        return normalizeHeaderEntries(arr, opts.sortQueryParams, opts.canonicalize);
      }
      if (isPureHarHeaderArray(arr)) {
        return normalizeHeaderEntries(
          arr.map((h) => [h.name, h.value] as const),
          opts.sortQueryParams,
          opts.canonicalize,
        );
      }
    }
    let changed = false;
    const items: unknown[] = [];
    for (const item of arr) {
      if (
        scrubHeaderItems &&
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        isSensitiveKey(item[0])
      ) {
        changed = true;
        continue;
      }
      if (scrubHeaderItems && hasHarHeaderNameValue(item) && isSensitiveKey(item.name)) {
        changed = true;
        continue;
      }
      const child = scrubValueTracked(item, {
        headerContext: "none",
        canonicalize: opts.canonicalize,
        sortQueryParams: opts.sortQueryParams,
      });
      if (child.changed) changed = true;
      items.push(child.value);
    }
    return { value: items, changed };
  }
  if (typeof value === "object") {
    const src = value as Record<string, unknown>;
    if (opts.canonicalize && (opts.headerContext === "http" || opts.headerContext === "raw")) {
      return normalizeHeaderEntries(Object.entries(src), opts.sortQueryParams, opts.canonicalize);
    }
    const pairs: Array<[string, unknown]> = [];
    let changed = false;
    for (const rawKey of Object.keys(src)) {
      const v = src[rawKey];
      if (v === undefined) continue;
      if (isSensitiveKey(rawKey)) {
        changed = true;
        continue;
      }
      const key = rawKey;
      const childHeaderContext = headerContextForKey(key);
      const child = scrubValueTracked(v, {
        headerContext: childHeaderContext,
        canonicalize: opts.canonicalize,
        sortQueryParams: opts.sortQueryParams,
      });
      if (child.changed) changed = true;
      pairs.push([key, child.value]);
    }
    pairs.sort((a, b) => a[0].localeCompare(b[0]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of pairs) out[k] = v;
    return { value: out, changed };
  }
  return { value: String(value), changed: false };
}

function scrubValue(value: unknown, opts: ScrubOptions): unknown {
  return scrubValueTracked(value, opts).value;
}

/** Recursively strips sensitive keys and secret URL query parameters from any structured value. */
export function scrubSecrets<T = unknown>(value: T): T {
  return scrubValue(value, { headerContext: "none", canonicalize: false, sortQueryParams: false }) as T;
}

/** Normalizes and scrubs a tool request payload so equivalent requests hash identically without secrets. */
export function normalizeVcrRequest(input: unknown): unknown {
  return scrubValue(input, { headerContext: "none", canonicalize: true, sortQueryParams: true });
}

function iterHeaderPairs(headers: VcrHeadersInput | undefined): Array<[string, string]> {
  if (!headers) return [];
  if (headers instanceof Headers) {
    return [...headers.entries()];
  }
  if (Array.isArray(headers)) {
    const out: Array<[string, string]> = [];
    if (headers.length >= 2 && headers.every((x) => typeof x === "string") && isFlatHeaderPairNames(headers)) {
      for (let i = 0; i + 1 < headers.length; i += 2) {
        out.push([headers[i]!, headers[i + 1]!]);
      }
      return out;
    }
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out.push([String(pair[0]), String(pair[1])]);
      } else if (hasHarHeaderNameValue(pair)) {
        out.push([pair.name, String(pair.value)]);
      }
    }
    return out;
  }
  return Object.entries(headers).map(([k, v]) => [k, String(v)]);
}

/** Filters response headers through the allowlist while unconditionally denying all secret headers. */
export function filterAllowedHeaders(
  headers: VcrHeadersInput | undefined,
  allowlist: readonly string[] = DEFAULT_ALLOWED_RESPONSE_HEADERS,
): Record<string, string> {
  if (!headers) return {};
  const allowed = new Set(allowlist.map((h) => h.trim().toLowerCase()).filter((h) => h && !isSensitiveKey(h)));
  const acc = new Map<string, string>();
  for (const [rawKey, rawValue] of iterHeaderPairs(headers)) {
    const key = rawKey.trim().toLowerCase();
    if (!key || isSensitiveKey(rawKey) || isSensitiveKey(key) || !allowed.has(key)) continue;
    const val = scrubStringValue(String(rawValue), false).value;
    acc.set(key, acc.has(key) ? acc.get(key)! + ", " + val : val);
  }
  const out: Record<string, string> = {};
  for (const k of [...acc.keys()].sort()) out[k] = acc.get(k)!;
  return out;
}

/** Validates and normalizes an optional accept_datetime cutoff string. */
export function normalizeAcceptDatetime(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (DATE_ONLY.test(trimmed)) {
    const ms = Date.parse(trimmed + "T00:00:00Z");
    if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(trimmed + "T")) {
      throw new Error("invalid accept_datetime date: " + JSON.stringify(value));
    }
    return trimmed;
  }
  const m = ISO_WITH_TZ.exec(trimmed);
  if (!m) {
    throw new Error("invalid accept_datetime " + JSON.stringify(value) + " (expected YYYY-MM-DD or ISO-8601 with Z/offset)");
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7];
  const tz = m[8]!;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error("invalid accept_datetime date or time: " + JSON.stringify(value));
  }
  let tzOffsetMs = 0;
  if (tz !== "Z") {
    const sign = m[9] === "+" ? 1 : -1;
    const tzHour = Number(m[10]);
    const tzMin = Number(m[11]);
    if (tzHour > 23 || tzMin > 59) {
      throw new Error("invalid accept_datetime timezone offset: " + JSON.stringify(value));
    }
    tzOffsetMs = sign * (tzHour * 60 + tzMin) * 60_000;
  }
  const fracMs = fracRaw ? Number(fracRaw.padEnd(3, "0").slice(0, 3)) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, fracMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new Error("invalid accept_datetime calendar date: " + JSON.stringify(value));
  }
  const ms = d.getTime() - tzOffsetMs;
  if (!Number.isFinite(ms)) throw new Error("unparseable accept_datetime: " + JSON.stringify(value));
  return new Date(ms).toISOString();
}

/** Computes the deterministic cassette lookup key for a tool request and optional accept_datetime cutoff. */
export function computeVcrKey(req: VcrRequest): VcrKey {
  if (typeof req.tool !== "string" || !req.tool.trim()) {
    throw new Error("VCR request tool must be a non-empty string");
  }
  const tool = req.tool.trim();
  const normalized_request = normalizeVcrRequest(req.input);
  const request_sha256 = sha256Hex(canonicalJson(normalized_request));
  const accept_datetime = normalizeAcceptDatetime(req.accept_datetime);
  const key = sha256Hex(canonicalJson({ tool, request_sha256, accept_datetime }));
  return { key, tool, request_sha256, accept_datetime, normalized_request };
}

function validateRecordedResponse(resp: VcrResponse, measuredLatencyMs: number, allowlist: readonly string[]): VcrRecordedResponse {
  if (!Number.isInteger(resp.status) || resp.status < 0) {
    throw new Error("VCR response status must be a non-negative integer, got " + JSON.stringify(resp.status));
  }
  const latency_ms = resp.latency_ms !== undefined ? resp.latency_ms : measuredLatencyMs;
  if (typeof latency_ms !== "number" || !Number.isFinite(latency_ms) || latency_ms < 0) {
    throw new Error("VCR response latency_ms must be a non-negative finite number, got " + JSON.stringify(latency_ms));
  }
  if (resp.cost_usd !== undefined && (typeof resp.cost_usd !== "number" || !Number.isFinite(resp.cost_usd) || resp.cost_usd < 0)) {
    throw new Error("VCR response cost_usd must be a non-negative finite number, got " + JSON.stringify(resp.cost_usd));
  }
  const headers = filterAllowedHeaders(resp.headers, allowlist);
  const body = scrubSecrets(resp.body);
  return {
    status: resp.status,
    headers,
    body,
    latency_ms: Math.round(latency_ms * 1000) / 1000,
    ...(resp.cost_usd !== undefined ? { cost_usd: resp.cost_usd } : {}),
  };
}

function parseEntryLine(line: string, lineNo: number, filePath: string): VcrCassetteEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new Error("malformed JSON in cassette " + filePath + " at line " + lineNo + ": " + (error as Error).message);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid cassette entry object in " + filePath + " at line " + lineNo);
  }
  const e = parsed as Record<string, unknown>;
  if (e.schema !== 1 || typeof e.key !== "string" || typeof e.tool !== "string" || typeof e.request_sha256 !== "string") {
    throw new Error("missing required VCR entry fields in " + filePath + " at line " + lineNo);
  }
  if (e.accept_datetime !== null && typeof e.accept_datetime !== "string") {
    throw new Error("invalid accept_datetime in cassette " + filePath + " at line " + lineNo);
  }
  const expectedKey = sha256Hex(
    canonicalJson({ tool: e.tool, request_sha256: e.request_sha256, accept_datetime: e.accept_datetime }),
  );
  if (e.key !== expectedKey) {
    throw new Error("cassette key mismatch in " + filePath + " at line " + lineNo);
  }
  const resp = e.response as Record<string, unknown> | undefined;
  if (
    !resp ||
    typeof resp !== "object" ||
    Array.isArray(resp) ||
    typeof resp.status !== "number" ||
    !Number.isInteger(resp.status) ||
    typeof resp.latency_ms !== "number" ||
    !Number.isFinite(resp.latency_ms) ||
    resp.latency_ms < 0 ||
    !resp.headers ||
    typeof resp.headers !== "object" ||
    Array.isArray(resp.headers)
  ) {
    throw new Error("invalid response payload in cassette " + filePath + " at line " + lineNo);
  }
  for (const h of Object.keys(resp.headers as Record<string, unknown>)) {
    if (isSensitiveKey(h)) {
      throw new Error("forbidden secret header " + JSON.stringify(h) + " in cassette " + filePath + " at line " + lineNo);
    }
  }
  if (resp.cost_usd !== undefined && (typeof resp.cost_usd !== "number" || !Number.isFinite(resp.cost_usd) || resp.cost_usd < 0)) {
    throw new Error("invalid response cost_usd in cassette " + filePath + " at line " + lineNo);
  }
  return parsed as VcrCassetteEntry;
}

/** Reads and validates all entries from a JSONL cassette file. Returns [] when the file does not exist. */
export function readCassetteFile(filePath: string): VcrCassetteEntry[] {
  const full = resolve(filePath);
  if (!existsSync(full)) return [];
  const raw = readFileSync(full, "utf8");
  const entries: VcrCassetteEntry[] = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    entries.push(parseEntryLine(line, i + 1, full));
  }
  return entries;
}

/** Atomically writes cassette entries as newline-delimited JSON. */
export function writeCassetteFile(filePath: string, entries: readonly VcrCassetteEntry[]): void {
  const full = resolve(filePath);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = full + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, full);
}

const VCR_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function vcrSleepSync(ms: number): void {
  Atomics.wait(VCR_SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

interface LockHandle {
  lockPath: string;
  token: string;
  dev: number;
  ino: number;
}

function isDeadVcrLockPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown };
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return true;
    try {
      process.kill(parsed.pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return true;
  }
}

function tryCreateLockFile(lockPath: string, token: string): LockHandle | null {
  const payload = JSON.stringify({ pid: process.pid, token, created_at: Date.now() }) + "\n";
  const tmp = lockPath + ".init." + process.pid + "." + token;
  let dev = -1;
  let ino = -1;
  try {
    const fd = openSync(tmp, "wx");
    try {
      writeFileSync(fd, payload, "utf8");
      const st = fstatSync(fd);
      dev = st.dev;
      ino = st.ino;
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, lockPath);
      return { lockPath, token, dev, ino };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return null;
      if (code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV") {
        // Fallback for filesystems without hard links.
        try {
          const fd2 = openSync(lockPath, "wx");
          try {
            writeFileSync(fd2, payload, "utf8");
            const st2 = fstatSync(fd2);
            return { lockPath, token, dev: st2.dev, ino: st2.ino };
          } finally {
            closeSync(fd2);
          }
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw err2;
        }
      }
      throw err;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file already cleaned up.
    }
  }
}

function releaseLockHandle(handle: LockHandle): void {
  try {
    const st = lstatSync(handle.lockPath);
    if (st.dev !== handle.dev || st.ino !== handle.ino) return;
    const raw = readFileSync(handle.lockPath, "utf8").trim();
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed.token !== handle.token) return;
    unlinkSync(handle.lockPath);
  } catch {
    // Lock file already removed or no longer owned by us.
  }
}

function tryReclaimStaleVcrLock(lockPath: string, staleMs: number): boolean {
  try {
    const st1 = lstatSync(lockPath);
    if (Date.now() - st1.mtimeMs < staleMs) return false;
    const raw1 = readFileSync(lockPath, "utf8");
    if (!isDeadVcrLockPayload(raw1)) return false;

    const reclaimPath = lockPath + ".reclaim";
    const reclaimToken = randomBytes(12).toString("hex");
    let reclaimHandle = tryCreateLockFile(reclaimPath, reclaimToken);
    if (!reclaimHandle) {
      // Reclaim a stale .reclaim mutex only if its owner is also dead and past staleMs.
      try {
        const rst = lstatSync(reclaimPath);
        if (Date.now() - rst.mtimeMs >= staleMs && isDeadVcrLockPayload(readFileSync(reclaimPath, "utf8"))) {
          const rst2 = lstatSync(reclaimPath);
          if (rst2.dev === rst.dev && rst2.ino === rst.ino) {
            try {
              unlinkSync(reclaimPath);
            } catch {
              // Raced with another cleanup.
            }
          }
          reclaimHandle = tryCreateLockFile(reclaimPath, reclaimToken);
        }
      } catch {
        // Reclaim mutex vanished; caller will retry.
      }
      if (!reclaimHandle) return false;
    }

    try {
      const st2 = lstatSync(lockPath);
      if (st2.dev !== st1.dev || st2.ino !== st1.ino) return false;
      if (Date.now() - st2.mtimeMs < staleMs) return false;
      const raw2 = readFileSync(lockPath, "utf8");
      if (raw2 !== raw1 || !isDeadVcrLockPayload(raw2)) return false;
      unlinkSync(lockPath);
      return true;
    } finally {
      releaseLockHandle(reclaimHandle);
    }
  } catch {
    return false;
  }
}

function withCassetteLock<T>(filePath: string, fn: () => T): T {
  const full = resolve(filePath);
  const lockPath = full + ".lock";
  mkdirSync(dirname(full), { recursive: true });
  const deadline = Date.now() + 5000;
  let handle: LockHandle | null = null;
  while (!handle) {
    try {
      handle = tryCreateLockFile(lockPath, randomBytes(12).toString("hex"));
    } catch (error) {
      throw new Error("failed acquiring VCR cassette lock " + lockPath + ": " + (error as Error).message);
    }
    if (handle) break;
    if (tryReclaimStaleVcrLock(lockPath, 30_000)) continue;
    if (Date.now() >= deadline) {
      throw new Error("timed out acquiring VCR cassette lock " + lockPath);
    }
    vcrSleepSync(10);
  }
  try {
    return fn();
  } finally {
    releaseLockHandle(handle);
  }
}

export class VcrCassette {
  readonly path: string;
  readonly mode: VcrMode;
  private readonly allowlist: readonly string[];
  private readonly now: () => Date;
  private readonly entries = new Map<string, VcrCassetteEntry>();
  private readonly statsCounter: VcrStats = { hits: 0, misses: 0, recorded: 0, passthrough: 0 };

  constructor(opts: VcrCassetteOptions) {
    if (!VCR_MODES.includes(opts.mode)) {
      throw new Error("invalid VCR mode " + JSON.stringify(opts.mode) + " (expected off, record, or replay)");
    }
    if (typeof opts.path !== "string" || !opts.path.trim()) {
      throw new Error("VCR cassette path must be a non-empty string");
    }
    this.path = resolve(opts.path);
    this.mode = opts.mode;
    this.allowlist = opts.allowedResponseHeaders ?? DEFAULT_ALLOWED_RESPONSE_HEADERS;
    this.now = opts.now ?? (() => new Date());

    if (this.mode !== "off") {
      for (const entry of readCassetteFile(this.path)) {
        this.entries.set(entry.key, entry);
      }
    }
  }

  get size(): number {
    return this.entries.size;
  }

  stats(): VcrStats {
    return { ...this.statsCounter };
  }

  has(req: VcrRequest): boolean {
    const k = computeVcrKey(req);
    return this.entries.has(k.key);
  }

  /**
   * Executes or replays a tool call according to mode:
   * - off: invokes live directly without touching the cassette.
   * - replay: returns the recorded response deterministically or throws VcrMissError (E_VCR_MISS); never calls live.
   * - record: invokes live, scrubs secrets, persists the entry atomically to JSONL, and returns the scrubbed response.
   */
  async execute(req: VcrRequest, live?: () => Promise<VcrResponse> | VcrResponse): Promise<VcrRecordedResponse> {
    if (this.mode === "off") {
      if (!live) throw new Error("VCR mode off requires a live tool executor");
      const start = performance.now();
      const raw = await live();
      const elapsed = Math.max(0, performance.now() - start);
      this.statsCounter.passthrough++;
      const passthroughHeaders: Record<string, string> = {};
      for (const [k, v] of iterHeaderPairs(raw.headers)) {
        passthroughHeaders[k] = Object.hasOwn(passthroughHeaders, k) ? passthroughHeaders[k] + ", " + v : v;
      }
      return {
        status: raw.status,
        headers: passthroughHeaders,
        body: raw.body,
        latency_ms: raw.latency_ms ?? Math.round(elapsed * 1000) / 1000,
        ...(raw.cost_usd !== undefined ? { cost_usd: raw.cost_usd } : {}),
      };
    }

    const computed = computeVcrKey(req);

    if (this.mode === "replay") {
      const hit = this.entries.get(computed.key);
      if (!hit) {
        this.statsCounter.misses++;
        throw new VcrMissError({
          tool: computed.tool,
          requestSha256: computed.request_sha256,
          acceptDatetime: computed.accept_datetime,
          cassettePath: this.path,
        });
      }
      this.statsCounter.hits++;
      return structuredClone(hit.response);
    }

    // mode === "record"
    if (!live) throw new Error("VCR mode record requires a live tool executor");
    const start = performance.now();
    const raw = await live();
    const elapsed = Math.max(0, performance.now() - start);
    const response = validateRecordedResponse(raw, elapsed, this.allowlist);
    const entry: VcrCassetteEntry = {
      schema: 1,
      key: computed.key,
      tool: computed.tool,
      request_sha256: computed.request_sha256,
      accept_datetime: computed.accept_datetime,
      request: computed.normalized_request,
      response,
      recorded_at: this.now().toISOString(),
    };
    withCassetteLock(this.path, () => {
      const merged = new Map<string, VcrCassetteEntry>();
      if (existsSync(this.path)) {
        for (const diskEntry of readCassetteFile(this.path)) {
          merged.set(diskEntry.key, diskEntry);
        }
      }
      merged.set(entry.key, entry);
      writeCassetteFile(this.path, [...merged.values()]);
      this.entries.clear();
      for (const [k, v] of merged) {
        this.entries.set(k, v);
      }
    });
    this.statsCounter.recorded++;
    return structuredClone(response);
  }
}

export const createVcrCassette = (opts: VcrCassetteOptions): VcrCassette => new VcrCassette(opts);
