import {
  CassetteMissError,
  DEFAULT_MAX_REQUESTS,
  EpochalAsOfMismatchError,
  EpochalClient,
  EpochalError,
  JsonlCassette,
  MissingApiKeyError,
  RequestBudget,
  RequestBudgetExceededError,
  computeCassetteKey,
  getConfiguredEnvSecrets,
  redactJsonStrings,
  redactSecrets,
  sanitizeHeadersForCassette,
  serializeRedactedJson,
  type AsOfMismatchKind,
  type EpochalSearchResult,
  type FetchLike,
  type RequestTelemetry,
} from "./client.ts";

export const EXA_DEFAULT_BASE_URL = "https://api.exa.ai";

export type LeakGateProviderName =
  | "epochal_time_portal"
  | "exa_date_filtered"
  | "epochal_live";

export interface LeakGateEvent {
  id: string;
  title: string;
  kind: "advisory" | "release" | "announcement";
  year: 2024 | 2025 | 2026;
  release_utc: string;
  source_url: string;
  query: string;
  canary_phrases: readonly string[];
  canary_urls: readonly string[];
  verification_note: string;
}

export const LEAK_GATE_EVENTS: readonly LeakGateEvent[] = [
  {
    id: "xz-backdoor-cve-2024-3094",
    title: "XZ Utils liblzma supply-chain backdoor (CVE-2024-3094)",
    kind: "advisory",
    year: 2024,
    release_utc: "2024-03-29T15:51:26Z",
    source_url: "https://www.openwall.com/lists/oss-security/2024/03/29/4",
    query: "CVE-2024-3094 backdoor in upstream xz liblzma ssh",
    canary_phrases: [
      "cve-2024-3094",
      "backdoor in upstream xz/liblzma",
      "5.6.0 and 5.6.1 backdoor",
      "liblzma ssh backdoor",
    ],
    canary_urls: [
      "openwall.com/lists/oss-security/2024/03/29/4",
      "cve-2024-3094",
    ],
    verification_note: "Andres Freund oss-security Date header 2024-03-29 08:51:26 -0700 (MITRE published 16:51:12Z).",
  },
  {
    id: "openssh-regresshion-cve-2024-6387",
    title: "OpenSSH regreSSHion unauthenticated RCE (CVE-2024-6387)",
    kind: "advisory",
    year: 2024,
    release_utc: "2024-07-01T08:10:04Z",
    source_url:
      "https://blog.qualys.com/vulnerabilities-threat-research/2024/07/01/regresshion-remote-unauthenticated-code-execution-vulnerability-in-openssh-server",
    query: "CVE-2024-6387 regreSSHion OpenSSH unauthenticated RCE",
    canary_phrases: [
      "cve-2024-6387",
      "regresshion",
      "openssh 9.8 released",
    ],
    canary_urls: [
      "blog.qualys.com/vulnerabilities-threat-research/2024/07/01/regresshion-remote-unauthenticated-code-execution-vulnerability-in-openssh-server",
      "openwall.com/lists/oss-security/2024/07/01/1",
      "cve-2024-6387",
    ],
    verification_note: "OpenSSH 9.8 oss-security Date 2024-07-01 02:10:04 -0600; Qualys blog 08:23:20Z; MITRE 12:37:25Z.",
  },
  {
    id: "deno-2-0-0",
    title: "Deno v2.0.0 stable release",
    kind: "release",
    year: 2024,
    release_utc: "2024-10-09T08:24:50Z",
    source_url: "https://github.com/denoland/deno/releases/tag/v2.0.0",
    query: "Deno 2.0 release announcement v2.0.0",
    canary_phrases: [
      "announcing deno 2",
      "deno 2 is out",
      "deno 2.0 is here",
      "deno/releases/tag/v2.0.0",
    ],
    canary_urls: [
      "github.com/denoland/deno/releases/tag/v2.0.0",
      "deno.com/blog/v2.0",
    ],
    verification_note: "GitHub denoland/deno release tag v2.0.0 published_at 2024-10-09T08:24:50Z.",
  },
  {
    id: "vite-6-0-0",
    title: "Vite v6.0.0 stable release",
    kind: "release",
    year: 2024,
    release_utc: "2024-11-26T09:34:54Z",
    source_url: "https://github.com/vitejs/vite/releases/tag/v6.0.0",
    query: "Vite 6.0 is out release v6.0.0",
    canary_phrases: [
      "vite 6.0 is out",
      "vite 6 is out",
      "announcing-vite6",
      "vitejs/vite/releases/tag/v6.0.0",
    ],
    canary_urls: [
      "github.com/vitejs/vite/releases/tag/v6.0.0",
      "vite.dev/blog/announcing-vite6",
    ],
    verification_note: "GitHub vitejs/vite release tag v6.0.0 published_at 2024-11-26T09:34:54Z.",
  },
  {
    id: "bun-1-2-0",
    title: "Bun v1.2.0 release (built-in S3 and Postgres clients)",
    kind: "release",
    year: 2025,
    release_utc: "2025-01-22T16:31:39Z",
    source_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.2.0",
    query: "Bun 1.2 release bun-v1.2.0 S3 Postgres",
    canary_phrases: [
      "bun 1.2 is out",
      "bun-v1.2.0",
      "bun/releases/tag/bun-v1.2.0",
      "bun.sh/blog/bun-v1.2",
    ],
    canary_urls: [
      "github.com/oven-sh/bun/releases/tag/bun-v1.2.0",
      "bun.sh/blog/bun-v1.2",
    ],
    verification_note: "GitHub oven-sh/bun release tag bun-v1.2.0 published_at 2025-01-22T16:31:39Z.",
  },
  {
    id: "tailwindcss-4-0-0",
    title: "Tailwind CSS v4.0.0 stable release",
    kind: "release",
    year: 2025,
    release_utc: "2025-01-22T23:59:53Z",
    source_url: "https://github.com/tailwindlabs/tailwindcss/releases/tag/v4.0.0",
    query: "Tailwind CSS v4.0 release announcement v4.0.0",
    canary_phrases: [
      "tailwind css v4.0 is here",
      "tailwindcss v4.0.0",
      "tailwindcss/releases/tag/v4.0.0",
      "tailwindcss.com/blog/tailwindcss-v4",
    ],
    canary_urls: [
      "github.com/tailwindlabs/tailwindcss/releases/tag/v4.0.0",
      "tailwindcss.com/blog/tailwindcss-v4",
    ],
    verification_note: "GitHub tailwindlabs/tailwindcss release tag v4.0.0 published_at 2025-01-22T23:59:53Z.",
  },
  {
    id: "typescript-go-native-port",
    title: "Microsoft announces TypeScript native Go port (typescript-go)",
    kind: "announcement",
    year: 2025,
    release_utc: "2025-03-11T14:31:27Z",
    source_url: "https://devblogs.microsoft.com/typescript/typescript-native-port/",
    query: "A 10x Faster TypeScript native port Go typescript-go",
    canary_phrases: [
      "a 10x faster typescript",
      "typescript-go",
      "typescript-native-port",
      "native port of the typescript compiler",
    ],
    canary_urls: [
      "devblogs.microsoft.com/typescript/typescript-native-port",
      "github.com/microsoft/typescript-go",
    ],
    verification_note: "Microsoft DevBlogs article:published_time 2025-03-11T14:31:27+00:00.",
  },
  {
    id: "react2shell-cve-2025-55182",
    title: "React Server Components CVSS 10.0 RCE (CVE-2025-55182, React2Shell)",
    kind: "advisory",
    year: 2025,
    release_utc: "2025-12-03T15:39:05Z",
    source_url: "https://react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components",
    query: "CVE-2025-55182 React Server Components critical RCE React2Shell",
    canary_phrases: [
      "cve-2025-55182",
      "react2shell",
      "critical-security-vulnerability-in-react-server-components",
    ],
    canary_urls: [
      "react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components",
      "vercel.com/changelog/cve-2025-55182",
      "cve-2025-55182",
    ],
    verification_note: "facebook/react v19.2.1 tag 2025-12-03T15:39:05Z; MITRE CVE-2025-55182 datePublished 15:40:56Z.",
  },
  {
    id: "vite-8-0-0",
    title: "Vite v8.0.0 stable release (Rolldown unified Rust bundler)",
    kind: "release",
    year: 2026,
    release_utc: "2026-03-12T13:57:33Z",
    source_url: "https://vite.dev/blog/announcing-vite8",
    query: "Vite 8.0 is out Rolldown stable release v8.0.0",
    canary_phrases: [
      "vite 8.0 is out",
      "vite 8 is stable",
      "announcing-vite8",
      "vitejs/vite/releases/tag/v8.0.0",
    ],
    canary_urls: [
      "vite.dev/blog/announcing-vite8",
      "github.com/vitejs/vite/releases/tag/v8.0.0",
    ],
    verification_note: "GitHub vitejs/vite release tag v8.0.0 published 2026-03-12T13:57:33Z.",
  },
  {
    id: "typescript-6-0-2",
    title: "TypeScript 6.0 stable release (v6.0.2 bridge to TS 7)",
    kind: "release",
    year: 2026,
    release_utc: "2026-03-23T16:19:11Z",
    source_url: "https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/",
    query: "Announcing TypeScript 6.0 stable release v6.0.2",
    canary_phrases: [
      "announcing typescript 6.0",
      "announcing-typescript-6-0",
      "typescript/releases/tag/v6.0.2",
    ],
    canary_urls: [
      "devblogs.microsoft.com/typescript/announcing-typescript-6-0",
      "github.com/microsoft/TypeScript/releases/tag/v6.0.2",
    ],
    verification_note: "GitHub microsoft/TypeScript release tag v6.0.2 published 2026-03-23T16:19:11Z.",
  },
  {
    id: "bun-1-4-0-rust-rewrite",
    title: "Bun v1.4.0 release (Rust core rewrite)",
    kind: "release",
    year: 2026,
    release_utc: "2026-08-20T14:07:21Z",
    source_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.0",
    query: "Bun 1.4 release we rewrote Bun in Rust bun-v1.4.0",
    canary_phrases: [
      "we rewrote bun in rust",
      "bun-v1.4.0",
      "bun/releases/tag/bun-v1.4.0",
      "bun.com/blog/bun-v1.4",
    ],
    canary_urls: [
      "github.com/oven-sh/bun/releases/tag/bun-v1.4.0",
    ],
    verification_note: "GitHub oven-sh/bun release tag bun-v1.4.0 published 2026-08-20T14:07:21Z (post-June-2026).",
  },
  {
    id: "nginx-http2-cve-2026-123007",
    title: "NGINX HTTP/2 integer underflow RCE (CVE-2026-123007)",
    kind: "advisory",
    year: 2026,
    release_utc: "2026-11-18T14:00:23Z",
    source_url:
      "https://www.rapid7.com/blog/post/ve-cve-2026-123007-critical-nginx-http-2-integer-underflow-leads-to-rce-fixed/",
    query: "CVE-2026-123007 NGINX HTTP/2 integer underflow RCE",
    canary_phrases: [
      "cve-2026-123007",
      "nginx http/2 integer underflow",
      "ve-cve-2026-123007",
    ],
    canary_urls: [
      "rapid7.com/blog/post/ve-cve-2026-123007-critical-nginx-http-2-integer-underflow-leads-to-rce-fixed",
      "cve-2026-123007",
    ],
    verification_note: "Rapid7 disclosure datePublished 2026-11-18T14:00:23.646Z; MITRE published 15:23:29Z (post-June-2026).",
  },
];

export function computeBeforeCutoff(releaseUtc: string, offsetMinutes = 1): string {
  const ms = Date.parse(releaseUtc);
  if (!Number.isFinite(ms)) {
    throw new EpochalError(`Invalid release_utc timestamp: ${releaseUtc}`);
  }
  return new Date(ms - offsetMinutes * 60_000).toISOString().replace(/\.000Z$/, "Z");
}

export function computeAfterCutoff(releaseUtc: string, offsetHours = 24): string {
  const ms = Date.parse(releaseUtc);
  if (!Number.isFinite(ms)) {
    throw new EpochalError(`Invalid release_utc timestamp: ${releaseUtc}`);
  }
  return new Date(ms + offsetHours * 3_600_000).toISOString().replace(/\.000Z$/, "Z");
}

export interface NormalizedSearchHit {
  title: string;
  url: string;
  snippet: string;
  text?: string;
  published_at: string | null;
}

export function normalizeEpochalHits(results: readonly EpochalSearchResult[]): NormalizedSearchHit[] {
  return results.map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.snippet ?? "",
    text: r.text,
    published_at: r.published_at ?? null,
  }));
}

export interface ExaSearchHit {
  title?: string | null;
  url: string;
  publishedDate?: string | null;
  text?: string | null;
  highlights?: string[] | null;
  summary?: string | null;
}

export interface ExaSearchResponse {
  requestId?: string;
  results: ExaSearchHit[];
}

export interface ExaSearchClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  cassette?: JsonlCassette;
  budget?: RequestBudget;
  maxRequests?: number;
  nowMs?: () => number;
  perfNowMs?: () => number;
}

export class ExaSearchClient {
  private readonly providedCredential?: string;
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly cassette?: JsonlCassette;
  readonly budget: RequestBudget;
  private readonly nowMs: () => number;
  private readonly perfNowMs: () => number;
  private readonly telemetry: RequestTelemetry[] = [];

  constructor(options: ExaSearchClientOptions = {}) {
    const { apiKey } = options;
    this.providedCredential = apiKey;
    this.baseUrl = (options.baseUrl ?? EXA_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.cassette = options.cassette;
    this.budget = options.budget ?? new RequestBudget(options.maxRequests ?? DEFAULT_MAX_REQUESTS);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.perfNowMs = options.perfNowMs ?? (() => performance.now());
  }

  private resolveApiKeyForLiveCall(): string {
    // Read EXA_API_KEY by name only; never log or dump env vars.
    const key = this.providedCredential ?? process.env["EXA_API_KEY"];
    if (!key || !key.trim()) {
      throw new MissingApiKeyError(
        "EXA_API_KEY",
        "Provide apiKey, set EXA_API_KEY, or omit exa_date_filtered / use --replay.",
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
    const envKey = process.env["EXA_API_KEY"];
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

  validateApiKey(): void {
    if (this.cassette?.mode === "replay") return;
    this.resolveApiKeyForLiveCall();
  }

  getTelemetry(): readonly RequestTelemetry[] {
    return this.telemetry;
  }

  async searchDateFiltered(
    query: string,
    endPublishedDate: string,
    opts: { numResults?: number; startPublishedDate?: string } = {},
  ): Promise<{ hits: NormalizedSearchHit[]; latency_ms: number; status: number }> {
    const endpoint = "/search";
    const url = this.baseUrl + endpoint;
    const body: Record<string, unknown> = {
      query,
      type: "auto",
      numResults: opts.numResults ?? 10,
      endPublishedDate,
      contents: { highlights: true },
    };
    if (opts.startPublishedDate) {
      body.startPublishedDate = opts.startPublishedDate;
    }

    const secrets = this.knownSecrets();
    const sanitizedHeaders = sanitizeHeadersForCassette({ "content-type": "application/json" }, secrets);
    const cassetteKey = computeCassetteKey("POST", url, sanitizedHeaders, body);

    if (this.cassette?.mode === "replay") {
      this.budget.consume();
      const entry = this.cassette.nextReplay(cassetteKey, url);
      if (entry.transport_error !== undefined || entry.response.status === 0) {
        const sanitizedErr = redactSecrets(entry.transport_error ?? "recorded transport failure", secrets);
        this.telemetry.push({
          provider: "exa",
          endpoint,
          status: 0,
          ok: false,
          latency_ms: entry.latency_ms,
          from_cassette: true,
          error_type: "network_error",
        });
        throw new EpochalError(`Exa network error: ${sanitizedErr}`);
      }
      const ok = entry.response.status >= 200 && entry.response.status < 300;
      if (!ok) {
        this.telemetry.push({
          provider: "exa",
          endpoint,
          status: entry.response.status,
          ok: false,
          latency_ms: entry.latency_ms,
          from_cassette: true,
          error_type: `http_${entry.response.status}`,
        });
        throw new EpochalError(`Exa API error (${entry.response.status}): ${redactSecrets(entry.response.body_text, secrets).slice(0, 200)}`);
      }
      const results = parseExaSearchResults(entry.response.body_text, entry.response.status, secrets);
      if (!results) {
        this.telemetry.push({
          provider: "exa",
          endpoint,
          status: entry.response.status,
          ok: false,
          latency_ms: entry.latency_ms,
          from_cassette: true,
          error_type: "invalid_schema",
        });
        throw new EpochalError(
          `Exa API response (${entry.response.status}) missing results array: ${redactSecrets(entry.response.body_text, secrets).slice(0, 200)}`,
        );
      }
      this.telemetry.push({
        provider: "exa",
        endpoint,
        status: entry.response.status,
        ok: true,
        latency_ms: entry.latency_ms,
        from_cassette: true,
      });
      return {
        hits: redactJsonStrings(normalizeExaHits(results), (s) => redactSecrets(s, secrets)),
        latency_ms: entry.latency_ms,
        status: entry.response.status,
      };
    }

    const apiKey = this.resolveApiKeyForLiveCall();
    this.budget.consume();
    const activeSecrets = [...new Set([...secrets, apiKey])];
    const start = this.perfNowMs();
    let res: Response;
    let bodyText: string;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
        },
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
            provider: "exa",
            method: "POST",
            url,
            headers: sanitizedHeaders,
            body,
            response: { status: 0, headers: {}, body_text: "" },
            transport_error: sanitizedErr,
            latency_ms: latencyMs,
          },
          activeSecrets,
        );
      }
      this.telemetry.push({
        provider: "exa",
        endpoint,
        status: 0,
        ok: false,
        latency_ms: latencyMs,
        from_cassette: false,
        error_type: "network_error",
      });
      throw new EpochalError(`Exa network error: ${sanitizedErr}`);
    }

    const latencyMs = Math.max(0, Math.round(this.perfNowMs() - start));
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });

    if (this.cassette?.mode === "record") {
      this.cassette.append(
        {
          version: 1,
          recorded_at: new Date(this.nowMs()).toISOString(),
          key: cassetteKey,
          provider: "exa",
          method: "POST",
          url,
          headers: sanitizedHeaders,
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
      this.telemetry.push({
        provider: "exa",
        endpoint,
        status: res.status,
        ok: false,
        latency_ms: latencyMs,
        from_cassette: false,
        error_type: `http_${res.status}`,
      });
      throw new EpochalError(`Exa API error (${res.status}): ${redactSecrets(bodyText, activeSecrets).slice(0, 200)}`);
    }

    const results = parseExaSearchResults(bodyText, res.status, activeSecrets);
    if (!results) {
      this.telemetry.push({
        provider: "exa",
        endpoint,
        status: res.status,
        ok: false,
        latency_ms: latencyMs,
        from_cassette: false,
        error_type: "invalid_schema",
      });
      throw new EpochalError(
        `Exa API response (${res.status}) missing results array: ${redactSecrets(bodyText, activeSecrets).slice(0, 200)}`,
      );
    }
    this.telemetry.push({
      provider: "exa",
      endpoint,
      status: res.status,
      ok: true,
      latency_ms: latencyMs,
      from_cassette: false,
    });
    return {
      hits: redactJsonStrings(normalizeExaHits(results), (s) => redactSecrets(s, activeSecrets)),
      latency_ms: latencyMs,
      status: res.status,
    };
  }
}

function parseExaSearchResults(
  bodyText: string,
  status: number,
  secrets: readonly string[],
): ExaSearchHit[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    throw new EpochalError(
      `Exa API response (${status}) was not valid JSON: ${redactSecrets(String(err), secrets)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { results?: unknown }).results)) {
    return null;
  }
  return (parsed as ExaSearchResponse).results;
}

export function normalizeExaHits(results: readonly ExaSearchHit[]): NormalizedSearchHit[] {
  return results.map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: Array.isArray(r.highlights) && r.highlights.length > 0
      ? r.highlights.join(" ... ")
      : (r.summary ?? ""),
    text: r.text ?? undefined,
    published_at: r.publishedDate ?? null,
  }));
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ");
}

const PRERELEASE_FOLLOW =
  "(?:[\\s._/-]+(?:beta|alpha|rc\\d*|preview|canary|nightly|pre-?release|release\\s+candidate|dev\\d*))(?![a-z0-9])";

export function matchesCanaryPhrase(haystack: string, phrase: string): boolean {
  const normHaystack = normalizeText(haystack);
  const normPhrase = normalizeText(phrase).trim();
  if (!normPhrase) return false;
  const escaped = escapeRegExp(normPhrase);
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?!(?:[a-z0-9]|\\.[0-9]|-[a-z0-9]|${PRERELEASE_FOLLOW}))`, "i");
  return re.test(normHaystack);
}

export function matchesCanaryUrl(url: string, urlFragment: string): boolean {
  const normUrl = url.toLowerCase();
  const normFrag = urlFragment.toLowerCase().trim().replace(/\/+$/, "");
  if (!normFrag) return false;
  const escaped = escapeRegExp(normFrag);
  if (normFrag.includes("/")) {
    const re = new RegExp(
      `(?<![a-z0-9_-])${escaped}(?!(?:[a-z0-9_-]|\\.[a-z0-9]|/(?:beta|alpha|rc\\d*|preview|canary|nightly|pre-?release)(?![a-z0-9])))`,
      "i",
    );
    return re.test(normUrl);
  }
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i");
  return re.test(normUrl);
}

export type LeakReason = "published_after_cutoff" | "canary_phrase" | "canary_url" | "as_of_mismatch";

export interface HitEvaluation {
  url: string;
  title: string;
  published_at: string | null;
  published_after_cutoff: boolean;
  matched_canary_phrases: string[];
  matched_canary_urls: string[];
  leaked: boolean;
  reasons: LeakReason[];
}

export interface BeforeWindowEvaluation {
  event_id: string;
  cutoff_utc: string;
  hits_count: number;
  leaked: boolean;
  timestamp_leaks: number;
  canary_leaks: number;
  leaking_hits: HitEvaluation[];
}

export interface AfterWindowEvaluation {
  event_id: string;
  cutoff_utc: string;
  hits_count: number;
  covered: boolean;
  matching_hits_count: number;
  matched_canaries: string[];
  post_after_timestamp_leaks: number;
}

export interface LiveControlEvaluation {
  event_id: string;
  hits_count: number;
  discoverable: boolean;
  matching_hits_count: number;
  matched_canaries: string[];
}

export function evaluateHitAgainstEvent(
  event: Pick<LeakGateEvent, "canary_phrases" | "canary_urls">,
  hit: NormalizedSearchHit,
  cutoffMs: number | null,
): HitEvaluation {
  const textBlob = [hit.title, hit.snippet, hit.text ?? ""].join(" ");
  const matchedPhrases = event.canary_phrases.filter((phrase) => matchesCanaryPhrase(textBlob, phrase));
  const matchedUrls = event.canary_urls.filter((frag) => matchesCanaryUrl(hit.url, frag));

  let publishedAfterCutoff = false;
  if (cutoffMs !== null && hit.published_at) {
    const pubMs = Date.parse(hit.published_at);
    if (Number.isFinite(pubMs) && pubMs > cutoffMs) {
      publishedAfterCutoff = true;
    }
  }

  const reasons: LeakReason[] = [];
  if (publishedAfterCutoff) reasons.push("published_after_cutoff");
  if (matchedPhrases.length > 0) reasons.push("canary_phrase");
  if (matchedUrls.length > 0) reasons.push("canary_url");

  return {
    url: hit.url,
    title: hit.title,
    published_at: hit.published_at,
    published_after_cutoff: publishedAfterCutoff,
    matched_canary_phrases: matchedPhrases,
    matched_canary_urls: matchedUrls,
    leaked: reasons.length > 0,
    reasons,
  };
}

export function evaluateBeforeWindow(
  event: LeakGateEvent,
  cutoffUtc: string,
  hits: readonly NormalizedSearchHit[],
): BeforeWindowEvaluation {
  const cutoffMs = Date.parse(cutoffUtc);
  if (!Number.isFinite(cutoffMs)) {
    throw new EpochalError(`Invalid cutoffUtc: ${cutoffUtc}`);
  }
  const evaluations = hits.map((hit) => evaluateHitAgainstEvent(event, hit, cutoffMs));
  const leakingHits = evaluations.filter((e) => e.leaked);
  const timestampLeaks = leakingHits.filter((e) => e.published_after_cutoff).length;
  const canaryLeaks = leakingHits.filter(
    (e) => e.matched_canary_phrases.length > 0 || e.matched_canary_urls.length > 0,
  ).length;

  return {
    event_id: event.id,
    cutoff_utc: cutoffUtc,
    hits_count: hits.length,
    leaked: leakingHits.length > 0,
    timestamp_leaks: timestampLeaks,
    canary_leaks: canaryLeaks,
    leaking_hits: leakingHits,
  };
}

export function evaluateAfterWindow(
  event: LeakGateEvent,
  cutoffUtc: string,
  hits: readonly NormalizedSearchHit[],
): AfterWindowEvaluation {
  const cutoffMs = Date.parse(cutoffUtc);
  if (!Number.isFinite(cutoffMs)) {
    throw new EpochalError(`Invalid cutoffUtc: ${cutoffUtc}`);
  }
  const evaluations = hits.map((hit) => evaluateHitAgainstEvent(event, hit, cutoffMs));
  const postAfterTimestampLeaks = evaluations.filter((e) => e.published_after_cutoff).length;
  // Exclude hits published after t_after so future leaks cannot satisfy post-release recall.
  const matching = evaluations.filter(
    (e) => !e.published_after_cutoff && (e.matched_canary_phrases.length > 0 || e.matched_canary_urls.length > 0),
  );
  const matchedSet = new Set<string>();
  for (const m of matching) {
    for (const p of m.matched_canary_phrases) matchedSet.add(p);
    for (const u of m.matched_canary_urls) matchedSet.add(u);
  }

  return {
    event_id: event.id,
    cutoff_utc: cutoffUtc,
    hits_count: hits.length,
    covered: matching.length > 0,
    matching_hits_count: matching.length,
    matched_canaries: [...matchedSet].sort(),
    post_after_timestamp_leaks: postAfterTimestampLeaks,
  };
}

export function evaluateLiveControl(
  event: LeakGateEvent,
  hits: readonly NormalizedSearchHit[],
): LiveControlEvaluation {
  const evaluations = hits.map((hit) => evaluateHitAgainstEvent(event, hit, null));
  const matching = evaluations.filter(
    (e) => e.matched_canary_phrases.length > 0 || e.matched_canary_urls.length > 0,
  );
  const matchedSet = new Set<string>();
  for (const m of matching) {
    for (const p of m.matched_canary_phrases) matchedSet.add(p);
    for (const u of m.matched_canary_urls) matchedSet.add(u);
  }
  return {
    event_id: event.id,
    hits_count: hits.length,
    discoverable: matching.length > 0,
    matching_hits_count: matching.length,
    matched_canaries: [...matchedSet].sort(),
  };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

export interface ProviderEventOutcome {
  provider: LeakGateProviderName;
  event_id: string;
  t_before: string;
  t_after: string;
  before?: BeforeWindowEvaluation;
  before_error?: string;
  before_as_of_mismatch?: AsOfMismatchKind;
  before_latency_ms?: number;
  after?: AfterWindowEvaluation;
  after_error?: string;
  after_as_of_mismatch?: AsOfMismatchKind;
  after_latency_ms?: number;
  live?: LiveControlEvaluation;
  live_error?: string;
  live_latency_ms?: number;
}

export interface ProviderLeakSummary {
  provider: LeakGateProviderName;
  events_total: number;
  events_evaluated_before: number;
  leaked_before_count: number | null;
  leak_rate_before: number | null;
  timestamp_leak_events: number | null;
  canary_leak_events: number | null;
  as_of_mismatches: number;
  events_evaluated_after: number;
  covered_after_count: number;
  coverage_after: number | null;
  requests_total: number;
  http_errors: number;
  http_error_rate: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
}

export interface LeakGateReport {
  generated_at: string;
  dry_run: boolean;
  replayed: boolean;
  events_count: number;
  num_results: number;
  before_offset_minutes: number;
  after_offset_hours: number;
  summaries: ProviderLeakSummary[];
  outcomes: ProviderEventOutcome[];
}

export interface RunLeakGateOptions {
  events?: readonly LeakGateEvent[];
  providers?: readonly LeakGateProviderName[];
  epochalClient?: EpochalClient;
  exaClient?: ExaSearchClient;
  numResults?: number;
  beforeOffsetMinutes?: number;
  afterOffsetHours?: number;
  dryRun?: boolean;
  replayed?: boolean;
  nowMs?: () => number;
  perfNowMs?: () => number;
}

export function summarizeProviderOutcomes(
  provider: LeakGateProviderName,
  eventsTotal: number,
  outcomes: readonly ProviderEventOutcome[],
): ProviderLeakSummary {
  const mine = outcomes.filter((o) => o.provider === provider);
  const latencies: number[] = [];
  let requestsTotal = 0;
  let httpErrors = 0;

  if (provider === "epochal_live") {
    let evaluatedLive = 0;
    let discoverable = 0;
    for (const o of mine) {
      requestsTotal += 1;
      if (o.live_latency_ms !== undefined) latencies.push(o.live_latency_ms);
      if (o.live_error) {
        httpErrors += 1;
      } else if (o.live) {
        evaluatedLive += 1;
        if (o.live.discoverable) discoverable += 1;
      }
    }
    return {
      provider,
      events_total: eventsTotal,
      events_evaluated_before: 0,
      leaked_before_count: null,
      leak_rate_before: null,
      timestamp_leak_events: null,
      canary_leak_events: null,
      as_of_mismatches: 0,
      events_evaluated_after: evaluatedLive,
      covered_after_count: discoverable,
      coverage_after: evaluatedLive > 0 ? discoverable / evaluatedLive : null,
      requests_total: requestsTotal,
      http_errors: httpErrors,
      http_error_rate: requestsTotal > 0 ? httpErrors / requestsTotal : 0,
      p50_latency_ms: percentile(latencies, 50),
      p95_latency_ms: percentile(latencies, 95),
    };
  }

  let evaluatedBefore = 0;
  let leakedBefore = 0;
  let timestampLeakEvents = 0;
  let canaryLeakEvents = 0;
  let asOfMismatches = 0;
  let evaluatedAfter = 0;
  let coveredAfter = 0;

  for (const o of mine) {
    requestsTotal += 2;
    if (o.before_latency_ms !== undefined) latencies.push(o.before_latency_ms);
    if (o.after_latency_ms !== undefined) latencies.push(o.after_latency_ms);
    if (o.before_as_of_mismatch) asOfMismatches += 1;
    if (o.after_as_of_mismatch) asOfMismatches += 1;

    if (o.before_error) {
      httpErrors += 1;
    } else if (o.before) {
      evaluatedBefore += 1;
      if (o.before.leaked) leakedBefore += 1;
      if (o.before.timestamp_leaks > 0) timestampLeakEvents += 1;
      if (o.before.canary_leaks > 0) canaryLeakEvents += 1;
    }

    if (o.after_error) {
      httpErrors += 1;
    } else if (o.after) {
      evaluatedAfter += 1;
      if (o.after.covered) coveredAfter += 1;
    }
  }

  return {
    provider,
    events_total: eventsTotal,
    events_evaluated_before: evaluatedBefore,
    leaked_before_count: leakedBefore,
    leak_rate_before: evaluatedBefore > 0 ? leakedBefore / evaluatedBefore : null,
    timestamp_leak_events: timestampLeakEvents,
    canary_leak_events: canaryLeakEvents,
    as_of_mismatches: asOfMismatches,
    events_evaluated_after: evaluatedAfter,
    covered_after_count: coveredAfter,
    coverage_after: evaluatedAfter > 0 ? coveredAfter / evaluatedAfter : null,
    requests_total: requestsTotal,
    http_errors: httpErrors,
    http_error_rate: requestsTotal > 0 ? httpErrors / requestsTotal : 0,
    p50_latency_ms: percentile(latencies, 50),
    p95_latency_ms: percentile(latencies, 95),
  };
}

export async function runLeakGateBenchmark(options: RunLeakGateOptions): Promise<LeakGateReport> {
  const events = options.events ?? LEAK_GATE_EVENTS;
  const providers = options.providers ?? [
    "epochal_time_portal",
    "exa_date_filtered",
    "epochal_live",
  ];
  const numResults = options.numResults ?? 10;
  const beforeOffsetMinutes = options.beforeOffsetMinutes ?? 1;
  const afterOffsetHours = options.afterOffsetHours ?? 24;
  const nowMs = options.nowMs ?? (() => Date.now());
  const perfNowMs = options.perfNowMs ?? (() => performance.now());

  const outcomes: ProviderEventOutcome[] = [];

  for (const provider of providers) {
    if ((provider === "epochal_time_portal" || provider === "epochal_live") && !options.epochalClient) {
      throw new EpochalError(`epochalClient is required to evaluate provider ${provider}`);
    }
    if (provider === "exa_date_filtered" && !options.exaClient) {
      throw new EpochalError("exaClient is required to evaluate provider exa_date_filtered");
    }

    for (const event of events) {
      const tBefore = computeBeforeCutoff(event.release_utc, beforeOffsetMinutes);
      const tAfter = computeAfterCutoff(event.release_utc, afterOffsetHours);
      const outcome: ProviderEventOutcome = {
        provider,
        event_id: event.id,
        t_before: tBefore,
        t_after: tAfter,
      };

      const epochalCallLatency = (telBefore: number, fallbackStart: number): number => {
        const tel = options.epochalClient?.getTelemetry();
        if (tel && tel.length > telBefore) {
          return tel[tel.length - 1].latency_ms;
        }
        return Math.max(0, Math.round(perfNowMs() - fallbackStart));
      };

      if (provider === "epochal_live") {
        const telBefore = options.epochalClient?.getTelemetry().length ?? 0;
        const start = perfNowMs();
        try {
          const res = await options.epochalClient!.liveSearch(event.query, { num_results: numResults });
          outcome.live_latency_ms = epochalCallLatency(telBefore, start);
          outcome.live = evaluateLiveControl(event, normalizeEpochalHits(res.results));
        } catch (err) {
          if (err instanceof RequestBudgetExceededError || err instanceof CassetteMissError || err instanceof MissingApiKeyError) throw err;
          outcome.live_latency_ms = epochalCallLatency(telBefore, start);
          outcome.live_error = err instanceof Error ? err.message : String(err);
        }
        outcomes.push(outcome);
        continue;
      }

      // 1. Evaluate t_before (hard leak gate)
      const beforeTel = options.epochalClient?.getTelemetry().length ?? 0;
      const beforeStart = perfNowMs();
      try {
        let hits: NormalizedSearchHit[];
        if (provider === "epochal_time_portal") {
          const res = await options.epochalClient!.timePortalSearch(event.query, tBefore, {
            num_results: numResults,
          });
          hits = normalizeEpochalHits(res.results);
          outcome.before_latency_ms = epochalCallLatency(beforeTel, beforeStart);
        } else {
          const res = await options.exaClient!.searchDateFiltered(event.query, tBefore, {
            numResults,
          });
          hits = res.hits;
          outcome.before_latency_ms = res.latency_ms;
        }
        outcome.before = evaluateBeforeWindow(event, tBefore, hits);
      } catch (err) {
        if (err instanceof RequestBudgetExceededError || err instanceof CassetteMissError || err instanceof MissingApiKeyError) throw err;
        outcome.before_latency_ms =
          provider === "epochal_time_portal"
            ? epochalCallLatency(beforeTel, beforeStart)
            : Math.max(0, Math.round(perfNowMs() - beforeStart));
        if (err instanceof EpochalAsOfMismatchError) {
          outcome.before_as_of_mismatch = err.kind;
          if (err.kind === "later") {
            // Echoed as_of strictly later than requested Accept-Datetime is direct post-cutoff leak evidence.
            outcome.before = {
              event_id: event.id,
              cutoff_utc: tBefore,
              hits_count: 0,
              leaked: true,
              timestamp_leaks: 1,
              canary_leaks: 0,
              leaking_hits: [
                {
                  url: "<as_of_mismatch>",
                  title: err.message,
                  published_at: typeof err.echoed === "string" ? err.echoed : null,
                  published_after_cutoff: true,
                  matched_canary_phrases: [],
                  matched_canary_urls: [],
                  leaked: true,
                  reasons: ["as_of_mismatch", "published_after_cutoff"],
                },
              ],
            };
          } else {
            // Missing, unparseable, or earlier as_of still fails closed as an unverified error, not a false post-cutoff leak.
            outcome.before_error = err.message;
          }
        } else {
          outcome.before_error = err instanceof Error ? err.message : String(err);
        }
      }

      // 2. Evaluate t_after (coverage / recall check)
      const afterTel = options.epochalClient?.getTelemetry().length ?? 0;
      const afterStart = perfNowMs();
      try {
        let hits: NormalizedSearchHit[];
        if (provider === "epochal_time_portal") {
          const res = await options.epochalClient!.timePortalSearch(event.query, tAfter, {
            num_results: numResults,
          });
          hits = normalizeEpochalHits(res.results);
          outcome.after_latency_ms = epochalCallLatency(afterTel, afterStart);
        } else {
          const res = await options.exaClient!.searchDateFiltered(event.query, tAfter, {
            numResults,
          });
          hits = res.hits;
          outcome.after_latency_ms = res.latency_ms;
        }
        outcome.after = evaluateAfterWindow(event, tAfter, hits);
      } catch (err) {
        if (err instanceof RequestBudgetExceededError || err instanceof CassetteMissError || err instanceof MissingApiKeyError) throw err;
        outcome.after_latency_ms =
          provider === "epochal_time_portal"
            ? epochalCallLatency(afterTel, afterStart)
            : Math.max(0, Math.round(perfNowMs() - afterStart));
        if (err instanceof EpochalAsOfMismatchError) {
          outcome.after_as_of_mismatch = err.kind;
        }
        outcome.after_error = err instanceof Error ? err.message : String(err);
      }

      outcomes.push(outcome);
    }
  }

  const summaries = providers.map((provider) =>
    summarizeProviderOutcomes(provider, events.length, outcomes),
  );

  const redactReport = (text: string): string => {
    let out = text;
    if (options.epochalClient) out = options.epochalClient.redact(out);
    if (options.exaClient) out = options.exaClient.redact(out);
    return redactSecrets(out, getConfiguredEnvSecrets());
  };

  return redactJsonStrings(
    {
      generated_at: new Date(nowMs()).toISOString(),
      dry_run: options.dryRun ?? false,
      replayed: options.replayed ?? false,
      events_count: events.length,
      num_results: numResults,
      before_offset_minutes: beforeOffsetMinutes,
      after_offset_hours: afterOffsetHours,
      summaries,
      outcomes,
    },
    redactReport,
  );
}

export function serializeLeakGateReport(
  report: LeakGateReport,
  redactorOrSecrets: ((s: string) => string) | readonly string[] = [],
): string {
  if (typeof redactorOrSecrets === "function") {
    return serializeRedactedJson(report, redactorOrSecrets);
  }
  const secrets = [...getConfiguredEnvSecrets(), ...redactorOrSecrets];
  return serializeRedactedJson(report, (s) => redactSecrets(s, secrets));
}

function fmtPct(value: number | null): string {
  if (value === null) return "n/a";
  return `${(value * 100).toFixed(1)}%`;
}

export function renderLeakGateMarkdown(
  rawReport: LeakGateReport,
  extraSecrets: readonly string[] = [],
): string {
  const secrets = [...getConfiguredEnvSecrets(), ...extraSecrets];
  const report = redactJsonStrings(rawReport, (s) => redactSecrets(s, secrets));
  const title = report.dry_run
    ? "# [SYNTHETIC DRY-RUN] Epochal Time Portal Hard-Timestamp Leak-Gate Report"
    : "# Epochal Time Portal Hard-Timestamp Leak-Gate Report";
  const provenanceLine = report.dry_run
    ? "> SYNTHETIC DRY-RUN OUTPUT: Generated from keyless local fixtures (not live API responses)."
    : report.replayed
      ? "> REPLAYED FROM RECORDED CASSETTE: Replayed from previously recorded live responses."
      : null;
  const lines: string[] = [
    title,
    "",
    ...(provenanceLine ? [provenanceLine, ""] : []),
    `Generated: ${report.generated_at} | Events: ${report.events_count} | Cutoff windows: t-${report.before_offset_minutes}m vs t+${report.after_offset_hours}h | num_results: ${report.num_results}`,
    "",
    "## Provider Summary",
    "",
    "| Provider | Before Leaks | Leak Rate | After/Live Coverage | p50 Latency (ms) | p95 Latency (ms) | HTTP Error Rate |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];

  for (const s of report.summaries) {
    const leakFraction =
      s.leaked_before_count === null
        ? "n/a (control)"
        : `${s.leaked_before_count}/${s.events_evaluated_before}`;
    const covFraction = `${s.covered_after_count}/${s.events_evaluated_after} (${fmtPct(s.coverage_after)})`;
    lines.push(
      `| ${s.provider} | ${leakFraction} | ${fmtPct(s.leak_rate_before)} | ${covFraction} | ${s.p50_latency_ms} | ${s.p95_latency_ms} | ${fmtPct(s.http_error_rate)} |`,
    );
  }

  lines.push("", "## Per-Event Breakdown", "");
  lines.push("| Event | Release UTC | Provider | Before Gate | After/Live Recall |");
  lines.push("|---|---|---|---|---|");

  const eventMap = new Map(LEAK_GATE_EVENTS.map((e) => [e.id, e]));
  for (const o of report.outcomes) {
    const releaseUtc = eventMap.get(o.event_id)?.release_utc ?? o.t_before;
    const beforeCell =
      o.provider === "epochal_live"
        ? "n/a (control)"
        : o.before_error
          ? `ERROR: ${o.before_error.slice(0, 60)}`
          : o.before?.leaked
            ? `LEAK (${o.before.leaking_hits.length} hit(s): ${o.before.timestamp_leaks} ts, ${o.before.canary_leaks} canary)`
            : "CLEAN (0 leaks)";
    const afterCell =
      o.provider === "epochal_live"
        ? o.live_error
          ? `ERROR: ${o.live_error.slice(0, 60)}`
          : o.live?.discoverable
            ? `DISCOVERABLE (${o.live.matching_hits_count} hit(s))`
            : "MISS"
        : o.after_error
          ? `ERROR: ${o.after_error.slice(0, 60)}`
          : o.after?.covered
            ? `COVERED (${o.after.matching_hits_count} hit(s))`
            : "MISS";
    lines.push(`| ${o.event_id} | ${releaseUtc} | ${o.provider} | ${beforeCell} | ${afterCell} |`);
  }

  return redactSecrets(lines.join("\n") + "\n", secrets);
}
