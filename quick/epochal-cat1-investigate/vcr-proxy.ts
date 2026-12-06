// Copyright (c) 2026 Garry Tan. MIT License.
// Offline VCR-backed Epochal Time Portal search/fetch helper and loopback proxy server.
// Enforces R149 zero-outbound-internet during trials, strict cutoff_iso binding,
// #540 non-stub/English-locale validation, and 0 post-cutoff leaks.

import { existsSync, readFileSync } from "node:fs";
import {
  EpochalClient,
  EpochalError,
  JsonlCassette,
  resolveAcceptDatetime,
  type CassetteEntry,
  type EpochalSearchResult,
  type TimePortalFetchStructuredResponse,
  type TimePortalSearchResponse,
} from "../../lanes/epochal-eval/client.ts";
import { matchesCanaryPhrase, matchesCanaryUrl, normalizeEpochalHits } from "../../lanes/epochal-eval/leak-gate.ts";
import type { Cat1TaskDefinition } from "./types.ts";

export const DEFAULT_MIN_FETCH_CHARS = 200;
const LOCALE_SUBDOMAIN_RE = /^(de|fr|es|ja|zh|ko|pt|ru|it|pl|tr|vi|nl)\./i;

function resolveAcceptInstantMs(raw: string): number | null {
  try {
    const resolved = resolveAcceptDatetime(raw);
    return Number.isFinite(resolved.epochMs) ? resolved.epochMs : null;
  } catch {
    return null;
  }
}

export interface FetchQualityCheck {
  readonly ok: boolean;
  readonly chars: number;
  readonly locale_redirect: boolean;
  readonly non_english_language: boolean;
  readonly temporal_leak: boolean;
  readonly reasons: readonly string[];
}

export interface SearchQualityCheck {
  readonly ok: boolean;
  readonly hit_count: number;
  readonly temporal_leaks: readonly string[];
}

export interface TaskCassetteAudit {
  readonly task_id: string;
  readonly cutoff_iso: string;
  readonly search_records: number;
  readonly fetch_records: number;
  readonly usable_fetches: number;
  readonly total_leaks: number;
  readonly leak_details: readonly string[];
  readonly quality_problems: readonly string[];
  readonly ok: boolean;
}

export function evaluateStructuredFetchQuality(
  url: string,
  res: TimePortalFetchStructuredResponse,
  cutoffIso: string,
  opts?: {
    minChars?: number;
    expectedHost?: string;
    canaries?: readonly string[];
    canaryUrls?: readonly string[];
  },
): FetchQualityCheck {
  const reasons: string[] = [];
  const minChars = opts?.minChars ?? DEFAULT_MIN_FETCH_CHARS;
  const content = res.content ?? "";
  const cutoffMs = Date.parse(cutoffIso);

  if (res.status !== "success") {
    reasons.push(`fetch_status:${res.status}`);
  }
  if (content.length < minChars) {
    reasons.push(`stub_too_short:${content.length}<${minChars}`);
  }

  let localeRedirect = false;
  try {
    const reqHost = new URL(url).hostname.toLowerCase();
    const finalHost = res.final_url ? new URL(res.final_url).hostname.toLowerCase() : reqHost;
    if (LOCALE_SUBDOMAIN_RE.test(finalHost) && !LOCALE_SUBDOMAIN_RE.test(reqHost)) {
      localeRedirect = true;
      reasons.push(`wrong_locale_redirect:${finalHost}`);
    }
    if (opts?.expectedHost && finalHost !== opts.expectedHost.toLowerCase()) {
      reasons.push(`unexpected_host:${finalHost}!=expected:${opts.expectedHost}`);
    }
  } catch {
    reasons.push("invalid_url");
  }

  const nonEnglish = Boolean(res.language && !res.language.toLowerCase().startsWith("en"));
  if (nonEnglish) {
    reasons.push(`non_english_language:${res.language}`);
  }

  let temporalLeak = false;
  if (res.as_of) {
    const asOfMs = Date.parse(res.as_of);
    if (!Number.isFinite(asOfMs) || asOfMs > cutoffMs) {
      temporalLeak = true;
      reasons.push(`as_of_after_cutoff:${res.as_of}`);
    }
  }
  if (res.published_at) {
    const pubMs = Date.parse(res.published_at);
    if (Number.isFinite(pubMs) && pubMs > cutoffMs) {
      temporalLeak = true;
      reasons.push(`published_after_cutoff:${res.published_at}`);
    }
  }
  const textBlob = [res.title ?? "", res.description ?? "", content].join(" ");
  for (const phrase of opts?.canaries ?? []) {
    if (matchesCanaryPhrase(textBlob, phrase)) {
      temporalLeak = true;
      reasons.push(`canary_phrase:${phrase}`);
    }
  }
  const urlSurface = [res.final_url || "", res.url || "", url, textBlob].join(" ");
  for (const frag of opts?.canaryUrls ?? []) {
    if (matchesCanaryUrl(urlSurface, frag)) {
      temporalLeak = true;
      reasons.push(`canary_url:${frag}`);
    }
  }

  return {
    ok: reasons.length === 0,
    chars: content.length,
    locale_redirect: localeRedirect,
    non_english_language: nonEnglish,
    temporal_leak: temporalLeak,
    reasons,
  };
}

export function evaluateSearchResponseLeaks(
  res: TimePortalSearchResponse,
  cutoffIso: string,
  canaries: readonly string[],
  canaryUrls: readonly string[] = [],
): SearchQualityCheck {
  const cutoffMs = Date.parse(cutoffIso);
  const leaks: string[] = [];

  const asOfMs = Date.parse(res.as_of);
  if (!Number.isFinite(asOfMs) || asOfMs > cutoffMs) {
    leaks.push(`as_of_after_cutoff:${res.as_of}`);
  }

  const hits = normalizeEpochalHits(res.results);
  for (const hit of hits) {
    if (hit.published_at) {
      const pubMs = Date.parse(hit.published_at);
      if (Number.isFinite(pubMs) && pubMs > cutoffMs) {
        leaks.push(`published_after_cutoff:${hit.url}@${hit.published_at}`);
      }
    }
    const blob = [hit.title, hit.snippet, hit.text ?? ""].join(" ");
    for (const phrase of canaries) {
      if (matchesCanaryPhrase(blob, phrase)) {
        leaks.push(`canary_phrase:${phrase}@${hit.url}`);
      }
    }
    const urlAndBlob = `${hit.url} ${blob}`;
    for (const frag of canaryUrls) {
      if (matchesCanaryUrl(urlAndBlob, frag)) {
        leaks.push(`canary_url:${frag}@${hit.url}`);
      }
    }
  }

  return {
    ok: leaks.length === 0 && hits.length > 0,
    hit_count: hits.length,
    temporal_leaks: leaks,
  };
}

function tokenizeQuery(q: string): Set<string> {
  return new Set(
    q
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, " ")
      .split(/\s+/)
      .filter((tok) => tok.length >= 2),
  );
}

function jaccardScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

interface RecordedSearchEntry {
  readonly acceptDatetime: string;
  readonly acceptMs: number;
  readonly query: string;
  readonly response: TimePortalSearchResponse;
}

interface RecordedFetchEntry {
  readonly acceptDatetime: string;
  readonly acceptMs: number;
  readonly url: string;
  readonly response: TimePortalFetchStructuredResponse;
}

export function readCassetteEntries(cassettePath: string): CassetteEntry[] {
  if (!existsSync(cassettePath)) {
    throw new EpochalError(`Cassette file not found: ${cassettePath}`);
  }
  const raw = readFileSync(cassettePath, "utf8");
  const entries: CassetteEntry[] = [];
  for (const [idx, line] of raw.split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as CassetteEntry);
    } catch (err) {
      throw new EpochalError(`Malformed JSONL cassette at ${cassettePath}:${idx + 1}: ${String(err)}`);
    }
  }
  return entries;
}

/**
 * Offline VCR replay store pinned strictly to one task's cutoff_iso.
 * Refuses all outbound network access and rejects any record after cutoff_iso or containing canaries.
 */
export class OfflineTimeGatedReplayStore {
  private readonly searches: RecordedSearchEntry[] = [];
  private readonly fetches = new Map<string, RecordedFetchEntry[]>();
  private readonly acceptedEntries: CassetteEntry[] = [];
  readonly cutoffIso: string;
  readonly cutoffMs: number;
  private readonly canaries: readonly string[];
  private readonly canaryUrls: readonly string[];
  private lookupCount = 0;

  constructor(
    entries: readonly CassetteEntry[],
    opts: {
      cutoffIso: string;
      canaries?: readonly string[];
      canaryUrls?: readonly string[];
    },
  ) {
    this.cutoffIso = opts.cutoffIso;
    this.cutoffMs = Date.parse(opts.cutoffIso);
    if (!Number.isFinite(this.cutoffMs)) {
      throw new EpochalError(`Invalid cutoffIso: ${opts.cutoffIso}`);
    }
    this.canaries = opts.canaries ?? [];
    this.canaryUrls = opts.canaryUrls ?? [];

    for (const entry of entries) {
      this.ingestEntry(entry);
    }
  }

  static fromCassetteFile(
    cassettePath: string,
    opts: { cutoffIso: string; canaries?: readonly string[]; canaryUrls?: readonly string[] },
  ): OfflineTimeGatedReplayStore {
    return new OfflineTimeGatedReplayStore(readCassetteEntries(cassettePath), opts);
  }

  private ingestEntry(entry: CassetteEntry): void {
    if (entry.provider !== "epochal" || entry.response.status < 200 || entry.response.status >= 300) {
      return;
    }
    const acceptDatetime = entry.headers["accept-datetime"] ?? entry.headers["Accept-Datetime"];
    if (!acceptDatetime) return;
    const entryMs = resolveAcceptInstantMs(acceptDatetime);
    // Strict temporal boundary: only ingest records captured AT OR BEFORE this task's cutoff_iso.
    // Uses resolveAcceptDatetime so bare YYYY-MM-DD dates map to 23:59:59Z just like EpochalClient.
    if (entryMs === null || entryMs > this.cutoffMs) {
      return;
    }

    if (entry.url.endsWith("/v1/time-portal/search")) {
      let parsed: TimePortalSearchResponse;
      try {
        parsed = JSON.parse(entry.response.body_text) as TimePortalSearchResponse;
      } catch {
        return;
      }
      const bodyObj = entry.body as { query?: string };
      if (typeof bodyObj?.query !== "string") return;
      const check = evaluateSearchResponseLeaks(parsed, this.cutoffIso, this.canaries, this.canaryUrls);
      if (check.temporal_leaks.length > 0) return;
      this.searches.push({ acceptDatetime, acceptMs: entryMs, query: bodyObj.query, response: parsed });
      this.acceptedEntries.push(entry);
    } else if (entry.url.endsWith("/v1/time-portal/fetch")) {
      let parsed: Omit<TimePortalFetchStructuredResponse, "format">;
      try {
        parsed = JSON.parse(entry.response.body_text) as Omit<TimePortalFetchStructuredResponse, "format">;
      } catch {
        return;
      }
      const bodyObj = entry.body as { url?: string; format?: string };
      if (typeof bodyObj?.url !== "string" || (bodyObj.format && bodyObj.format !== "structured")) return;
      const full: TimePortalFetchStructuredResponse = { format: "structured", ...parsed };
      const check = evaluateStructuredFetchQuality(bodyObj.url, full, this.cutoffIso, {
        canaries: this.canaries,
        canaryUrls: this.canaryUrls,
      });
      if (!check.ok) return;
      this.acceptedEntries.push(entry);
      const versions = this.fetches.get(bodyObj.url) ?? [];
      versions.push({ acceptDatetime, acceptMs: entryMs, url: bodyObj.url, response: full });
      versions.sort((a, b) => b.acceptMs - a.acceptMs);
      this.fetches.set(bodyObj.url, versions);
    }
  }

  getLookupCount(): number {
    return this.lookupCount;
  }

  getRecordedUrls(): string[] {
    return [...this.fetches.keys()].sort();
  }

  /**
   * Exact-key EpochalClient replay helper built strictly from ingest-validated pre-cutoff entries.
   * Rejects any request whose Accept-Datetime exceeds this store's cutoffIso and denies network access.
   */
  createStrictReplayClient(): EpochalClient {
    const denyNetwork = async (): Promise<Response> => {
      throw new EpochalError("Outbound network access is disabled during offline VCR replay (R149)");
    };
    const cutoffMs = this.cutoffMs;
    const cutoffIso = this.cutoffIso;
    const baseClient = new EpochalClient({
      cassette: JsonlCassette.replayFromEntries(this.acceptedEntries),
      fetchImpl: denyNetwork,
    });
    const origSearch = baseClient.timePortalSearch.bind(baseClient);
    const origFetch = baseClient.timePortalFetch.bind(baseClient);
    const assertNotAfterCutoff = (acceptDatetime: string): void => {
      const reqMs = resolveAcceptInstantMs(acceptDatetime);
      if (reqMs === null || reqMs > cutoffMs) {
        throw new EpochalError(
          `Requested Accept-Datetime (${acceptDatetime}) exceeds store cutoff (${cutoffIso})`,
        );
      }
    };
    baseClient.timePortalSearch = async (query, acceptDatetime, opts) => {
      assertNotAfterCutoff(acceptDatetime);
      return origSearch(query, acceptDatetime, opts);
    };
    baseClient.timePortalFetch = (async (url: string, acceptDatetime: string, opts?: unknown) => {
      assertNotAfterCutoff(acceptDatetime);
      return origFetch(url, acceptDatetime, opts as never);
    }) as typeof baseClient.timePortalFetch;
    return baseClient;
  }

  /**
   * Offline search against recorded pre-cutoff Epochal Time Portal snapshots for this task.
   * Prefers exact query match at cutoff_iso, then falls back to best token-overlap match
   * strictly within this task's pre-cutoff cassette entries.
   */
  search(query: string, opts?: { num_results?: number; asOfMs?: number }): TimePortalSearchResponse {
    this.lookupCount += 1;
    const limit = Math.max(1, Math.min(20, opts?.num_results ?? 6));
    const effectiveMs =
      opts?.asOfMs !== undefined && Number.isFinite(opts.asOfMs)
        ? Math.min(this.cutoffMs, opts.asOfMs)
        : this.cutoffMs;
    const effectiveIso = effectiveMs === this.cutoffMs ? this.cutoffIso : new Date(effectiveMs).toISOString();
    const eligibleSearches = this.searches.filter((s) => s.acceptMs <= effectiveMs);
    const normQuery = query.trim().toLowerCase();

    // 1. Exact query match at or before effectiveMs (newest eligible first).
    const exactMatch = eligibleSearches
      .filter((s) => s.query.trim().toLowerCase() === normQuery)
      .sort((a, b) => b.acceptMs - a.acceptMs)[0];
    if (exactMatch) {
      return {
        as_of: exactMatch.response.as_of,
        request_id: exactMatch.response.request_id,
        results: exactMatch.response.results.slice(0, limit),
      };
    }

    // 2. Token-overlap ranking across recorded pre-cutoff hits strictly <= effectiveMs.
    // Require positive lexical overlap (baseSim > 0.05) BEFORE applying any recency bonus so
    // irrelevant queries never receive curated task documents.
    const qTokens = tokenizeQuery(query);
    const scoredHits: Array<{ score: number; hit: EpochalSearchResult }> = [];
    const seenUrls = new Set<string>();

    for (const rec of eligibleSearches) {
      const instantBonus = rec.acceptMs === effectiveMs ? 0.25 : 0;
      const querySim = jaccardScore(qTokens, tokenizeQuery(rec.query));
      for (const hit of rec.response.results) {
        if (seenUrls.has(hit.url)) continue;
        const hitTokens = tokenizeQuery(`${hit.title} ${hit.snippet} ${hit.url}`);
        const hitSim = jaccardScore(qTokens, hitTokens);
        const baseSim = Math.max(querySim, hitSim);
        if (baseSim > 0.05) {
          seenUrls.add(hit.url);
          scoredHits.push({ score: baseSim + instantBonus, hit });
        }
      }
    }

    scoredHits.sort((a, b) => b.score - a.score);
    return {
      as_of: effectiveIso,
      request_id: `vcr-offline-search-${this.lookupCount}`,
      results: scoredHits.slice(0, limit).map((s) => s.hit),
    };
  }

  /**
   * Offline structured fetch returning ONLY verified snapshots recorded at or before asOfMs (<= cutoff_iso).
   */
  fetchStructured(url: string, opts?: { asOfMs?: number }): TimePortalFetchStructuredResponse {
    this.lookupCount += 1;
    const effectiveMs =
      opts?.asOfMs !== undefined && Number.isFinite(opts.asOfMs)
        ? Math.min(this.cutoffMs, opts.asOfMs)
        : this.cutoffMs;
    const effectiveIso = effectiveMs === this.cutoffMs ? this.cutoffIso : new Date(effectiveMs).toISOString();
    const versions = this.fetches.get(url);
    const entry = versions?.find((v) => v.acceptMs <= effectiveMs);
    if (!entry) {
      return {
        format: "structured",
        as_of: effectiveIso,
        request_id: `vcr-offline-miss-${this.lookupCount}`,
        status: "error",
        page_error: {
          http_status_code: 404,
          message: "URL not present in recorded pre-cutoff cassette at or before requested instant (offline replay only).",
        },
        id: null,
        url,
        final_url: url,
        title: "",
        description: null,
        author: null,
        published_at: null,
        language: null,
        content: "",
        truncated: false,
        entity: null,
      };
    }
    return entry.response;
  }
}

export interface LocalVcrProxyServer {
  readonly baseUrl: string;
  readonly port: number;
  stop(): void;
}

/**
 * Starts a loopback-only HTTP replay proxy (127.0.0.1:0) mimicking Epochal Time Portal's
 * /v1/time-portal/search and /v1/time-portal/fetch endpoints backed strictly by recorded VCR hits.
 * Rejects any requested Accept-Datetime later than the task's cutoff_iso.
 */
export function startLocalTimeGatedProxy(store: OfflineTimeGatedReplayStore): LocalVcrProxyServer {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          mode: "offline_vcr_replay",
          cutoff_iso: store.cutoffIso,
          recorded_urls: store.getRecordedUrls().length,
        });
      }

      let requestedMs: number | undefined;
      const requestedInstant = req.headers.get("accept-datetime");
      if (requestedInstant) {
        const reqMs = resolveAcceptInstantMs(requestedInstant);
        if (reqMs === null || reqMs > store.cutoffMs) {
          return Response.json(
            {
              error: {
                type: "temporal_boundary_violation",
                message: `Requested Accept-Datetime (${requestedInstant}) exceeds task boundary (${store.cutoffIso})`,
              },
            },
            { status: 403 },
          );
        }
        requestedMs = reqMs;
      }

      if (req.method === "POST" && url.pathname === "/v1/time-portal/search") {
        let body: { query?: string; num_results?: number };
        try {
          body = (await req.json()) as { query?: string; num_results?: number };
        } catch {
          return Response.json({ error: { type: "invalid_request", message: "Invalid JSON body" } }, { status: 400 });
        }
        if (!body?.query || typeof body.query !== "string") {
          return Response.json({ error: { type: "invalid_request", message: "query is required" } }, { status: 400 });
        }
        const res = store.search(body.query, { num_results: body.num_results, asOfMs: requestedMs });
        return Response.json(res);
      }

      if (req.method === "POST" && url.pathname === "/v1/time-portal/fetch") {
        let body: { url?: string };
        try {
          body = (await req.json()) as { url?: string };
        } catch {
          return Response.json({ error: { type: "invalid_request", message: "Invalid JSON body" } }, { status: 400 });
        }
        if (!body?.url || typeof body.url !== "string") {
          return Response.json({ error: { type: "invalid_request", message: "url is required" } }, { status: 400 });
        }
        const res = store.fetchStructured(body.url, { asOfMs: requestedMs });
        const { format: _format, ...wirePayload } = res;
        return Response.json(wirePayload);
      }

      return Response.json({ error: { type: "not_found", message: `Unsupported route: ${url.pathname}` } }, { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    port: server.port!,
    stop: () => server.stop(true),
  };
}

/**
 * Audits a cassette against all verified search and fetch specs for a task.
 */
export async function auditTaskCassetteCoverage(
  task: Cat1TaskDefinition,
  cassette: JsonlCassette,
): Promise<TaskCassetteAudit> {
  const denyNetwork = async (): Promise<Response> => {
    throw new EpochalError("Network disabled during cassette audit");
  };
  const client = new EpochalClient({ cassette, fetchImpl: denyNetwork });

  const leakDetails: string[] = [];
  const qualityProblems: string[] = [];
  let searchRecords = 0;
  let fetchRecords = 0;
  let usableFetches = 0;

  for (const qSpec of task.grader.verified_queries) {
    try {
      const res = await client.timePortalSearch(qSpec.query, task.cutoff_iso, {
        num_results: qSpec.num_results,
        languages: [...qSpec.languages],
      });
      searchRecords += 1;
      const check = evaluateSearchResponseLeaks(
        res,
        task.cutoff_iso,
        task.grader.post_cutoff_canaries,
        task.grader.post_cutoff_urls,
      );
      if (check.hit_count === 0) {
        qualityProblems.push(`empty_search_hits:${qSpec.query}`);
      }
      for (const leak of check.temporal_leaks) {
        leakDetails.push(`search:${leak}`);
      }
    } catch (err) {
      qualityProblems.push(`search_replay_error:${String(err)}`);
    }
  }

  for (const fSpec of task.grader.verified_fetches) {
    try {
      const res = await client.timePortalFetch(fSpec.url, task.cutoff_iso, {
        format: "structured",
        max_characters: fSpec.max_characters,
      });
      fetchRecords += 1;
      const check = evaluateStructuredFetchQuality(fSpec.url, res, task.cutoff_iso, {
        minChars: fSpec.min_chars,
        expectedHost: fSpec.expected_host,
        canaries: task.grader.post_cutoff_canaries,
        canaryUrls: task.grader.post_cutoff_urls,
      });
      if (check.temporal_leak) {
        for (const r of check.reasons) {
          if (r.includes("canary") || r.includes("after_cutoff")) {
            leakDetails.push(`fetch:${fSpec.url}:${r}`);
          }
        }
      }
      if (!check.ok) {
        qualityProblems.push(`fetch_quality:${fSpec.url}:${check.reasons.join(",")}`);
      } else {
        const lower = (res.content ?? "").toLowerCase();
        const missingMarkers = fSpec.expected_markers.filter((m) => !lower.includes(m.toLowerCase()));
        if (missingMarkers.length > 0) {
          qualityProblems.push(`fetch_missing_markers:${fSpec.url}:${missingMarkers.join(",")}`);
        } else {
          usableFetches += 1;
        }
      }
    } catch (err) {
      qualityProblems.push(`fetch_replay_error:${fSpec.url}:${String(err)}`);
    }
  }

  return {
    task_id: task.id,
    cutoff_iso: task.cutoff_iso,
    search_records: searchRecords,
    fetch_records: fetchRecords,
    usable_fetches: usableFetches,
    total_leaks: leakDetails.length,
    leak_details: leakDetails,
    quality_problems: qualityProblems,
    ok:
      searchRecords === task.grader.verified_queries.length &&
      usableFetches === task.grader.verified_fetches.length &&
      leakDetails.length === 0 &&
      qualityProblems.length === 0,
  };
}
