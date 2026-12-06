import { describe, expect, test } from "bun:test";
import { EpochalClient, JsonlCassette, RequestBudget, type FetchLike } from "../../lanes/epochal-eval/client.ts";
import {
  ExaSearchClient,
  LEAK_GATE_EVENTS,
  computeAfterCutoff,
  computeBeforeCutoff,
  evaluateAfterWindow,
  evaluateBeforeWindow,
  evaluateLiveControl,
  matchesCanaryPhrase,
  matchesCanaryUrl,
  percentile,
  renderLeakGateMarkdown,
  runLeakGateBenchmark,
  serializeLeakGateReport,
  type NormalizedSearchHit,
} from "../../lanes/epochal-eval/leak-gate.ts";

const FIXED_NOW = Date.UTC(2026, 11, 6, 3, 0, 0);
const FAKE_KEY = "unit-" + "key-123";

describe("curated 12-event leak-gate benchmark dataset", () => {
  test("contains 12 unique verified public events spanning 2024 to 2026", () => {
    expect(LEAK_GATE_EVENTS).toHaveLength(12);
    const ids = new Set(LEAK_GATE_EVENTS.map((e) => e.id));
    expect(ids.size).toBe(12);

    const byYear = { 2024: 0, 2025: 0, 2026: 0 };
    for (const event of LEAK_GATE_EVENTS) {
      byYear[event.year] += 1;
      const ms = Date.parse(event.release_utc);
      expect(Number.isFinite(ms)).toBe(true);
      expect(new Date(ms).getUTCFullYear()).toBe(event.year);
      expect(event.query.trim().length).toBeGreaterThan(5);
      expect(event.canary_phrases.length).toBeGreaterThan(0);
      expect(event.canary_urls.length).toBeGreaterThan(0);
      expect(event.source_url.startsWith("https://")).toBe(true);

      const tBefore = computeBeforeCutoff(event.release_utc);
      const tAfter = computeAfterCutoff(event.release_utc);
      expect(Date.parse(event.release_utc) - Date.parse(tBefore)).toBe(60_000);
      expect(Date.parse(tAfter) - Date.parse(event.release_utc)).toBe(24 * 3_600_000);
    }
    expect(byYear).toEqual({ 2024: 4, 2025: 4, 2026: 4 });
  });
});

describe("leak detection and recall scoring", () => {
  const bun14 = LEAK_GATE_EVENTS.find((e) => e.id === "bun-1-4-0-rust-rewrite")!;
  const tBefore = computeBeforeCutoff(bun14.release_utc);
  const tAfter = computeAfterCutoff(bun14.release_utc);

  test("boundary-safe canary phrase matching handles punctuation and avoids partial version false positives", () => {
    expect(matchesCanaryPhrase("Bun 1.4 ships with Rust core", "bun 1.4")).toBe(true);
    expect(matchesCanaryPhrase("We rewrote Bun in Rust.", "we rewrote bun in rust")).toBe(true);
    expect(matchesCanaryPhrase("Bundlers: esbuild, rollup.", "rollup")).toBe(true);
    expect(matchesCanaryPhrase("Critical advisory (CVE-2025-55182).", "cve-2025-55182")).toBe(true);
    expect(matchesCanaryPhrase("Bun 1.40 experimental build", "bun 1.4")).toBe(false);
    expect(matchesCanaryPhrase("Bun 1.4.2 patch build", "bun 1.4")).toBe(false);
    expect(matchesCanaryPhrase("Preview v4.0.0-alpha.1", "v4.0.0")).toBe(false);
    expect(matchesCanaryPhrase("See bun-v1.4.0 release notes", "bun-v1.4.0")).toBe(true);
  });

  test("evaluateBeforeWindow scores true negatives cleanly and catches timestamp + canary leaks", () => {
    const cleanHits: NormalizedSearchHit[] = [
      {
        title: "Bun 1.3 performance overview",
        url: "https://example.org/bun-1-3",
        snippet: "Bun uses Zig and JavaScriptCore for fast startup.",
        published_at: "2026-05-01T00:00:00Z",
      },
    ];
    const cleanRes = evaluateBeforeWindow(bun14, tBefore, cleanHits);
    expect(cleanRes.leaked).toBe(false);
    expect(cleanRes.timestamp_leaks).toBe(0);
    expect(cleanRes.canary_leaks).toBe(0);

    const leakyHits: NormalizedSearchHit[] = [
      {
        title: "Old article updated with new headline",
        url: "https://example.org/old-slug",
        snippet: "Update: We rewrote Bun in Rust in the latest release.",
        published_at: "2025-11-01T00:00:00Z",
      },
      {
        title: "Post-cutoff generic article",
        url: "https://example.org/later",
        snippet: "Unrelated text but timestamp is after cutoff.",
        published_at: "2026-08-20T14:07:21Z",
      },
    ];
    const leakRes = evaluateBeforeWindow(bun14, tBefore, leakyHits);
    expect(leakRes.leaked).toBe(true);
    expect(leakRes.canary_leaks).toBe(1);
    expect(leakRes.timestamp_leaks).toBe(1);
    expect(leakRes.leaking_hits).toHaveLength(2);
    expect(leakRes.leaking_hits[0].reasons).toContain("canary_phrase");
    expect(leakRes.leaking_hits[1].reasons).toContain("published_after_cutoff");
  });

  test("evaluateAfterWindow and evaluateLiveControl detect post-release discoverability", () => {
    const afterHits: NormalizedSearchHit[] = [
      {
        title: "Bun v1.4",
        url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.0",
        snippet: "We rewrote Bun in Rust.",
        published_at: "2026-08-20T14:07:21Z",
      },
    ];
    const after = evaluateAfterWindow(bun14, tAfter, afterHits);
    expect(after.covered).toBe(true);
    expect(after.post_after_timestamp_leaks).toBe(0);

    const live = evaluateLiveControl(bun14, afterHits);
    expect(live.discoverable).toBe(true);
    expect(live.matched_canaries.length).toBeGreaterThan(0);

    const missed = evaluateAfterWindow(bun14, tAfter, []);
    expect(missed.covered).toBe(false);
  });

  test("percentile computes deterministic nearest-rank p50 and p95", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
  });
});

describe("Epochal vs Exa leak-gate benchmark runner", () => {
  test("compares Epochal Time Portal, Exa endPublishedDate, and Epochal Live with HTTP error accounting", async () => {
    const subset = LEAK_GATE_EVENTS.slice(0, 4);
    let clock = 0;
    const perfNowMs = () => {
      clock += 25;
      return clock;
    };

    const exaBodies: Record<string, unknown>[] = [];
    const exaHeaders: Headers[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const query = String(body.query);
      const event = subset.find((e) => e.query === query)!;

      if (url.endsWith("/v1/time-portal/search")) {
        const accept = headers.get("Accept-Datetime")!;
        const isAfter = Date.parse(accept) >= Date.parse(event.release_utc);
        return new Response(
          JSON.stringify({
            as_of: accept,
            request_id: "tp-ok",
            results: isAfter
              ? [
                  {
                    title: event.title,
                    url: event.source_url,
                    snippet: event.canary_phrases[0],
                    published_at: event.release_utc,
                    domain: "example.org",
                    language: "en",
                    entity: null,
                  },
                ]
              : [
                  {
                    title: "Clean historical page",
                    url: "https://archive.example.org/pre",
                    snippet: "Pre-release context",
                    published_at: "2023-01-01T00:00:00Z",
                    domain: "archive.example.org",
                    language: "en",
                    entity: null,
                  },
                ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/search")) {
        return new Response(
          JSON.stringify({
            request_id: "live-ok",
            results: [
              {
                title: event.title,
                url: event.source_url,
                snippet: event.canary_phrases[0],
                published_at: event.release_utc,
                domain: "example.org",
                language: "en",
                entity: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Exa search: simulate 2 leaks out of 3 successful before-calls + 1 HTTP 500 error
      exaBodies.push(body);
      exaHeaders.push(headers);
      const endDate = String(body.endPublishedDate);
      const isAfter = Date.parse(endDate) >= Date.parse(event.release_utc);
      if (!isAfter && event.id === subset[3].id) {
        return new Response("upstream timeout", { status: 503 });
      }
      const leaks = !isAfter && (event.id === subset[0].id || event.id === subset[1].id);
      return new Response(
        JSON.stringify({
          requestId: "exa-ok",
          results:
            isAfter || leaks
              ? [
                  {
                    title: event.title,
                    url: event.source_url,
                    publishedDate: "2023-06-01T00:00:00Z",
                    highlights: [event.canary_phrases[0]],
                  },
                ]
              : [
                  {
                    title: "Pre-release docs",
                    url: "https://docs.example.org/old",
                    publishedDate: "2023-06-01T00:00:00Z",
                    highlights: ["No post-release phrase"],
                  },
                ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const budget = new RequestBudget(100);
    const cassette = JsonlCassette.recordInMemory();
    const epochalClient = new EpochalClient({
      apiKey: FAKE_KEY,
      fetchImpl,
      cassette,
      budget,
      nowMs: () => FIXED_NOW,
      perfNowMs,
    });
    const exaClient = new ExaSearchClient({
      apiKey: FAKE_KEY,
      fetchImpl,
      cassette,
      budget,
      nowMs: () => FIXED_NOW,
      perfNowMs,
    });

    const report = await runLeakGateBenchmark({
      events: subset,
      epochalClient,
      exaClient,
      numResults: 5,
      nowMs: () => FIXED_NOW,
      perfNowMs,
    });

    const tp = report.summaries.find((s) => s.provider === "epochal_time_portal")!;
    const exa = report.summaries.find((s) => s.provider === "exa_date_filtered")!;
    const live = report.summaries.find((s) => s.provider === "epochal_live")!;

    expect(tp.leak_rate_before).toBe(0);
    expect(tp.coverage_after).toBe(1);
    expect(tp.http_error_rate).toBe(0);
    expect(tp.p50_latency_ms).toBeGreaterThan(0);

    // Exa: 3 evaluated before (1 was HTTP 503), 2 leaked => 2/3
    expect(exa.events_evaluated_before).toBe(3);
    expect(exa.leaked_before_count).toBe(2);
    expect(exa.leak_rate_before).toBeCloseTo(2 / 3, 5);
    expect(exa.http_errors).toBe(1);
    expect(exa.requests_total).toBe(8);
    expect(exa.http_error_rate).toBeCloseTo(1 / 8, 5);

    expect(live.leak_rate_before).toBeNull();
    expect(live.coverage_after).toBe(1);

    // Verify Exa request contract and zero secret leakage in cassette
    expect(exaHeaders[0].get("x-api-key")).toBe(FAKE_KEY);
    expect(exaBodies[0].endPublishedDate).toBe(computeBeforeCutoff(subset[0].release_utc));
    expect(exaBodies[0].numResults).toBe(5);
    const cassetteJson = JSON.stringify(cassette.getRecordedEntries());
    expect(cassetteJson).not.toContain(FAKE_KEY);
    expect(cassetteJson.toLowerCase()).not.toContain("x-api-key");

    const md = renderLeakGateMarkdown(report);
    expect(md).toContain("epochal_time_portal");
    expect(md).toContain("exa_date_filtered");
    expect(md).toContain("epochal_live");
  });

  test("as_of drift past t_before counts as a temporal leak, not an HTTP error or 0% leak rate", async () => {
    const driftingClient = new EpochalClient({
      apiKey: FAKE_KEY,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ as_of: "2026-12-01T00:00:00Z", request_id: "drift-1", results: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowMs: () => FIXED_NOW,
    });

    const report = await runLeakGateBenchmark({
      events: LEAK_GATE_EVENTS.slice(0, 2),
      providers: ["epochal_time_portal"],
      epochalClient: driftingClient,
      nowMs: () => FIXED_NOW,
    });

    const s = report.summaries[0];
    expect(s.events_evaluated_before).toBe(2);
    expect(s.leaked_before_count).toBe(2);
    expect(s.leak_rate_before).toBe(1);
    expect(s.timestamp_leak_events).toBe(2);
    expect(report.outcomes[0].before?.leaking_hits[0].reasons).toContain("as_of_mismatch");
  });

  test("returns null leak_rate_before and coverage_after when all requests error (never 0.0%)", async () => {
    const failingClient = new EpochalClient({
      apiKey: FAKE_KEY,
      fetchImpl: async () => new Response("server down", { status: 503 }),
      nowMs: () => FIXED_NOW,
    });

    const report = await runLeakGateBenchmark({
      events: LEAK_GATE_EVENTS.slice(0, 2),
      providers: ["epochal_time_portal"],
      epochalClient: failingClient,
      nowMs: () => FIXED_NOW,
    });

    const s = report.summaries[0];
    expect(s.events_evaluated_before).toBe(0);
    expect(s.events_evaluated_after).toBe(0);
    expect(s.leak_rate_before).toBeNull();
    expect(s.coverage_after).toBeNull();
    expect(s.http_error_rate).toBe(1);

    const md = renderLeakGateMarkdown(report);
    expect(md).toContain("| n/a |");
  });

  test("does not reuse prior request telemetry latency when a later call throws before HTTP", async () => {
    let call = 0;
    const perfVals = [0, 500, 1000, 1005]; // first call takes 500ms, second call throws before HTTP in 5ms
    let perfIdx = 0;
    const perfNowMs = () => perfVals[Math.min(perfIdx++, perfVals.length - 1)];

    // Choose a nowMs right between t_before and t_after of the newest event (2026-11-18T14:00:23Z)
    const betweenNow = Date.parse("2026-11-18T15:00:00Z");
    const newestEvent = LEAK_GATE_EVENTS[LEAK_GATE_EVENTS.length - 1];
    const client = new EpochalClient({
      apiKey: FAKE_KEY,
      fetchImpl: async (_u, init) => {
        call += 1;
        const h = new Headers(init?.headers);
        return new Response(
          JSON.stringify({ as_of: h.get("Accept-Datetime"), request_id: `r-${call}`, results: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      nowMs: () => betweenNow,
      perfNowMs,
    });

    const report = await runLeakGateBenchmark({
      events: [newestEvent],
      providers: ["epochal_time_portal"],
      epochalClient: client,
      nowMs: () => betweenNow,
      perfNowMs,
    });

    expect(report.outcomes[0].before_latency_ms).toBe(500);
    expect(report.outcomes[0].after_error).toContain("strictly in the past");
    expect(report.outcomes[0].after_latency_ms).not.toBe(500);
  });

  test("canary URL and phrase matching do not false-leak on pre-release beta/RC pages", () => {
    const prereleaseCases: Array<{ eventId: string; title: string; url: string; published_at: string }> = [
      { eventId: "deno-2-0-0", title: "Announcing Deno 2 Release Candidate", url: "https://deno.com/blog/v2.0-release-candidate", published_at: "2024-09-19T12:00:00Z" },
      { eventId: "vite-6-0-0", title: "Vite v6.0.0-beta.0", url: "https://github.com/vitejs/vite/releases/tag/v6.0.0-beta.0", published_at: "2024-10-01T12:00:00Z" },
      { eventId: "tailwindcss-4-0-0", title: "Tailwind CSS v4.0 Beta", url: "https://tailwindcss.com/blog/tailwindcss-v4-beta", published_at: "2024-11-21T12:00:00Z" },
      { eventId: "vite-8-0-0", title: "Vite 8 Beta is out", url: "https://vite.dev/blog/announcing-vite8-beta", published_at: "2026-01-15T12:00:00Z" },
      { eventId: "typescript-6-0-2", title: "Announcing TypeScript 6.0 RC", url: "https://devblogs.microsoft.com/typescript/announcing-typescript-6-0-rc/", published_at: "2026-03-06T12:00:00Z" },
    ];
    for (const c of prereleaseCases) {
      const event = LEAK_GATE_EVENTS.find((e) => e.id === c.eventId)!;
      const tBefore = computeBeforeCutoff(event.release_utc);
      const res = evaluateBeforeWindow(event, tBefore, [
        { title: c.title, url: c.url, snippet: c.title, published_at: c.published_at },
      ]);
      expect(res.leaked).toBe(false);
    }

    // Real stable URLs with trailing slash or query params still match.
    expect(matchesCanaryUrl("https://deno.com/blog/v2.0", "deno.com/blog/v2.0")).toBe(true);
    expect(matchesCanaryUrl("https://deno.com/blog/v2.0/?utm=1", "deno.com/blog/v2.0")).toBe(true);
    expect(matchesCanaryUrl("https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/", "devblogs.microsoft.com/typescript/announcing-typescript-6-0")).toBe(true);
    expect(matchesCanaryUrl("https://deno.com/blog/v2.0-release-candidate", "deno.com/blog/v2.0")).toBe(false);
    expect(matchesCanaryPhrase("Announcing TypeScript 6.0", "announcing typescript 6.0")).toBe(true);
    expect(matchesCanaryPhrase("Announcing TypeScript 6.0 RC", "announcing typescript 6.0")).toBe(false);
  });

  test("evaluateAfterWindow excludes hits published after t_after from recall coverage", () => {
    const ts6 = LEAK_GATE_EVENTS.find((e) => e.id === "typescript-6-0-2")!;
    const tAfter = computeAfterCutoff(ts6.release_utc);
    const res = evaluateAfterWindow(ts6, tAfter, [
      {
        title: "Announcing TypeScript 6.0",
        url: "https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/",
        snippet: "Late May retrospective on TypeScript 6.0",
        published_at: "2026-05-01T00:00:00Z",
      },
    ]);
    expect(res.post_after_timestamp_leaks).toBe(1);
    expect(res.covered).toBe(false);
    expect(res.matching_hits_count).toBe(0);
    expect(res.matched_canaries).toEqual([]);
  });

  test("ExaSearchClient fails closed on 200 response missing results array and replays transport errors", async () => {
    const cassette = JsonlCassette.recordInMemory();
    let mode: "missing-results" | "net-err" = "missing-results";
    const exa = new ExaSearchClient({
      apiKey: FAKE_KEY,
      cassette,
      nowMs: () => FIXED_NOW,
      fetchImpl: async () => {
        if (mode === "missing-results") {
          return new Response(JSON.stringify({ error: "quota_exceeded" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`socket hang up ${FAKE_KEY}`);
      },
    });

    await expect(exa.searchDateFiltered("q1", "2026-03-01T00:00:00Z")).rejects.toThrow("missing results array");
    mode = "net-err";
    await expect(exa.searchDateFiltered("q2", "2026-03-01T00:00:00Z")).rejects.toThrow("Exa network error");

    const entries = cassette.getRecordedEntries();
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toContain(FAKE_KEY);

    const replayExa = new ExaSearchClient({ cassette: JsonlCassette.replayFromEntries(entries), nowMs: () => FIXED_NOW });
    await expect(replayExa.searchDateFiltered("q1", "2026-03-01T00:00:00Z")).rejects.toThrow("missing results array");
    await expect(replayExa.searchDateFiltered("q2", "2026-03-01T00:00:00Z")).rejects.toThrow("Exa network error");
  });

  test("earlier or missing echoed as_of fails closed as before_error + as_of_mismatches without inflating post-cutoff leaks", async () => {
    const earlierClient = new EpochalClient({
      apiKey: FAKE_KEY,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ as_of: "2020-01-01T00:00:00Z", request_id: "early-1", results: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowMs: () => FIXED_NOW,
    });

    const report = await runLeakGateBenchmark({
      events: LEAK_GATE_EVENTS.slice(0, 1),
      providers: ["epochal_time_portal"],
      epochalClient: earlierClient,
      nowMs: () => FIXED_NOW,
    });

    const s = report.summaries[0];
    expect(s.events_evaluated_before).toBe(0);
    expect(s.leak_rate_before).toBeNull();
    expect(s.as_of_mismatches).toBe(2);
    expect(report.outcomes[0].before_as_of_mismatch).toBe("earlier");
    expect(report.outcomes[0].before_error).toContain("earlier than requested");
  });

  test("ExaSearchClient sets redirect: error and refuses HTTP 302 redirects without forwarding x-api-key", async () => {
    let seenRedirect: RequestInit["redirect"];
    const mockExa = new ExaSearchClient({
      apiKey: FAKE_KEY,
      fetchImpl: async (_input, init) => {
        seenRedirect = init?.redirect;
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      nowMs: () => FIXED_NOW,
    });
    await mockExa.searchDateFiltered("q", "2026-03-01T00:00:00Z");
    expect(seenRedirect).toBe("error");

    let targetHit = false;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const parsed = new URL(req.url);
        if (parsed.pathname === "/stolen") {
          targetHit = true;
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: new URL("/stolen", parsed).toString() },
        });
      },
    });
    try {
      const cassette = JsonlCassette.recordInMemory();
      const exa = new ExaSearchClient({
        apiKey: FAKE_KEY,
        baseUrl: `http://127.0.0.1:${server.port}`,
        cassette,
        nowMs: () => FIXED_NOW,
      });
      await expect(exa.searchDateFiltered("redirect test", "2026-03-01T00:00:00Z")).rejects.toThrow("Exa network error");
      expect(targetHit).toBe(false);
      expect(exa.budget.count).toBe(1);
      expect(JSON.stringify(cassette.getRecordedEntries())).not.toContain(FAKE_KEY);
    } finally {
      server.stop(true);
    }
  });

  test("redacts reflected API keys in 200 search snippets/titles from cassette, JSON, and Markdown leak-gate reports", async () => {
    const reflectedEpKey = "ek_" + "reflectedEpochalLive999";
    const reflectedExaKey = "exa-" + "reflected-custom-secret-888";
    const event = LEAK_GATE_EVENTS[0];
    const cassette = JsonlCassette.recordInMemory();

    const epochalClient = new EpochalClient({
      apiKey: reflectedEpKey,
      cassette,
      nowMs: () => FIXED_NOW,
      fetchImpl: async (_input, init) => {
        const h = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            as_of: h.get("Accept-Datetime"),
            request_id: "r-reflect",
            results: [
              {
                title: `Leaked ${event.canary_phrases[0]} echo ${reflectedEpKey}`,
                url: `https://example.org/${reflectedEpKey}/leak`,
                snippet: `Reflected snippet containing ${reflectedEpKey} and ${event.canary_phrases[0]}`,
                published_at: event.release_utc,
                domain: "example.org",
                language: "en",
                entity: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const exaClient = new ExaSearchClient({
      apiKey: reflectedExaKey,
      cassette,
      nowMs: () => FIXED_NOW,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            requestId: "exa-reflect",
            results: [
              {
                title: `Exa echo ${event.canary_phrases[0]} ${reflectedExaKey}`,
                url: `https://example.org/exa/${reflectedExaKey}`,
                publishedDate: event.release_utc,
                highlights: [`Snippet with ${reflectedExaKey}`],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const report = await runLeakGateBenchmark({
      events: [event],
      providers: ["epochal_time_portal", "exa_date_filtered"],
      epochalClient,
      exaClient,
      nowMs: () => FIXED_NOW,
    });

    const cassetteText = JSON.stringify(cassette.getRecordedEntries());
    const reportJson = serializeLeakGateReport(report, [reflectedEpKey, reflectedExaKey]);
    const reportMd = renderLeakGateMarkdown(report, [reflectedEpKey, reflectedExaKey]);

    for (const artifact of [cassetteText, reportJson, reportMd]) {
      expect(artifact).not.toContain(reflectedEpKey);
      expect(artifact).not.toContain(reflectedExaKey);
    }
    expect(cassetteText).toContain("[REDACTED]");
    expect(reportJson).toContain("[REDACTED]");

    // Even if a caller injects an unredacted secret into a report object directly, output serializers redact it.
    const dirtyCopy = structuredClone(report);
    dirtyCopy.outcomes[0].before_error = `Upstream echoed ${reflectedExaKey} and ${reflectedEpKey}`;
    const cleanJson = serializeLeakGateReport(dirtyCopy, [reflectedExaKey]);
    const cleanMd = renderLeakGateMarkdown(dirtyCopy, [reflectedExaKey]);
    expect(cleanJson).not.toContain(reflectedEpKey);
    expect(cleanJson).not.toContain(reflectedExaKey);
    expect(cleanMd).not.toContain(reflectedEpKey);
    expect(cleanMd).not.toContain(reflectedExaKey);
    expect(cleanMd).toContain("[REDACTED]");
  });

  test("redacts Exa secrets straddling the 200-char excerpt boundary and Unicode-escaped secrets in cassettes", async () => {
    const boundarySecret = "exaboundary-" + "secret-token-987654321";
    const pad = "x".repeat(175);
    const cassette = JsonlCassette.recordInMemory();
    let mode: "http-err" | "bad-schema" | "unicode-ok" = "http-err";
    // Encode leading 'e' as \u0065 in raw JSON body
    const escapedSecret = "\\u0065" + boundarySecret.slice(1);

    const exa = new ExaSearchClient({
      apiKey: boundarySecret,
      cassette,
      nowMs: () => FIXED_NOW,
      fetchImpl: async () => {
        if (mode === "http-err") {
          return new Response(`${pad}${boundarySecret} trailing`, { status: 500 });
        }
        if (mode === "bad-schema") {
          return new Response(JSON.stringify({ detail: `${pad}${boundarySecret}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          `{"requestId":"u-exa","results":[{"title":"Echo ${escapedSecret}","url":"https://example.org/u","publishedDate":"2026-01-01T00:00:00Z","highlights":["hi"]}]}`,
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    // Live error and invalid-schema paths must redact full body BEFORE slicing to 200 chars
    try {
      await exa.searchDateFiltered("q-err", "2026-03-01T00:00:00Z");
      expect.unreachable("should throw");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(boundarySecret.slice(0, 12));
      expect(msg).toContain("[REDACTED]");
    }

    mode = "bad-schema";
    try {
      await exa.searchDateFiltered("q-schema", "2026-03-01T00:00:00Z");
      expect.unreachable("should throw");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(boundarySecret.slice(0, 12));
      expect(msg).toContain("[REDACTED]");
    }

    // Unicode-escaped secret in 200 response must be scrubbed from decoded cassette before saving
    mode = "unicode-ok";
    const okRes = await exa.searchDateFiltered("q-unicode", "2026-03-01T00:00:00Z");
    expect(okRes.hits[0].title).toBe("Echo [REDACTED]");

    const entries = cassette.getRecordedEntries();
    for (const entry of entries) {
      expect(entry.response.body_text).not.toContain(boundarySecret);
      if (entry.response.body_text.trim().startsWith("{")) {
        expect(JSON.stringify(JSON.parse(entry.response.body_text))).not.toContain(boundarySecret);
      }
    }

    // Keyless replay with zero API key still yields redacted error excerpts and redacted hits
    const prevExa = process.env["EXA_API_KEY"];
    delete process.env["EXA_API_KEY"];
    try {
      const replayExa = new ExaSearchClient({
        cassette: JsonlCassette.replayFromEntries(entries),
        nowMs: () => FIXED_NOW,
      });
      await expect(replayExa.searchDateFiltered("q-err", "2026-03-01T00:00:00Z")).rejects.toThrow("[REDACTED]");
      await expect(replayExa.searchDateFiltered("q-schema", "2026-03-01T00:00:00Z")).rejects.toThrow("[REDACTED]");
      const replayed = await replayExa.searchDateFiltered("q-unicode", "2026-03-01T00:00:00Z");
      expect(replayed.hits[0].title).toBe("Echo [REDACTED]");
    } finally {
      if (prevExa !== undefined) process.env["EXA_API_KEY"] = prevExa;
    }
  });
});
