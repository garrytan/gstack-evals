// Copyright (c) 2026 Garry Tan. MIT License.
// Verifies the offline VCR-backed search/fetch helper, loopback proxy, #540 stub/locale gates,
// temporal cutoff enforcement, secret hygiene, and zero outbound network access.

import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EPOCHAL_DEFAULT_BASE_URL,
  computeCassetteKey,
  sanitizeHeadersForCassette,
  type CassetteEntry,
  type TimePortalFetchStructuredResponse,
} from "../../../lanes/epochal-eval/client.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseCaptureArgs, runLiveVcrCapture, runVcrReplayAudit, verifyCassetteSecretHygiene } from "../capture-vcr.ts";
import { ALL_CAT1_TASKS } from "../tasks/index.ts";
import {
  evaluateStructuredFetchQuality,
  OfflineTimeGatedReplayStore,
  readCassetteEntries,
  startLocalTimeGatedProxy,
} from "../vcr-proxy.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_CASSETTE = join(HERE, "fixtures", "synthetic-cassette.jsonl");

describe("Local offline VCR replay helper and #540 quality gates", () => {
  test("audits synthetic cassette 100% keylessly with 6/6 usable tasks, 0/6 leaks, and clean secret hygiene", async () => {
    const manifest = await runVcrReplayAudit(SYNTHETIC_CASSETTE);
    expect(manifest.mode).toBe("replay");
    expect(manifest.requests_used).toBe(0);
    expect(manifest.estimated_api_spend_usd).toBe(0);
    expect(manifest.tasks_total).toBe(6);
    expect(manifest.tasks_usable).toBe(6);
    expect(manifest.tasks_with_leaks).toBe(0);
    expect(manifest.secret_hygiene_clean).toBe(true);
    for (const a of manifest.audits) {
      expect(a.ok).toBe(true);
      expect(a.total_leaks).toBe(0);
      expect(a.quality_problems).toEqual([]);
    }
  });

  test("loopback proxy serves recorded pre-cutoff hits and rejects future Accept-Datetime with HTTP 403", async () => {
    const task = ALL_CAT1_TASKS[3]!; // nginx-http2-window-underflow (2026-11-19)
    const entries = readCassetteEntries(SYNTHETIC_CASSETTE);
    const store = new OfflineTimeGatedReplayStore(entries, {
      cutoffIso: task.cutoff_iso,
      canaries: task.grader.post_cutoff_canaries,
      canaryUrls: task.grader.post_cutoff_urls,
    });
    const proxy = startLocalTimeGatedProxy(store);

    try {
      const health = await fetch(proxy.baseUrl + "/health");
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as { ok: boolean; cutoff_iso: string };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.cutoff_iso).toBe(task.cutoff_iso);

      // Exact pre-cutoff search succeeds offline.
      const searchRes = await fetch(proxy.baseUrl + "/v1/time-portal/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Datetime": task.cutoff_iso,
        },
        body: JSON.stringify({ query: "CVE-2026-123007 NGINX HTTP/2 flow control" }),
      });
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as { as_of: string; results: Array<{ url: string }> };
      expect(searchJson.results.length).toBeGreaterThan(0);

      // Exact pre-cutoff structured fetch succeeds offline.
      const targetUrl = task.grader.verified_fetches[0]!.url;
      const fetchRes = await fetch(proxy.baseUrl + "/v1/time-portal/fetch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Datetime": task.cutoff_iso,
        },
        body: JSON.stringify({ url: targetUrl }),
      });
      expect(fetchRes.status).toBe(200);
      const fetchJson = (await fetchRes.json()) as { status: string; content: string };
      expect(fetchJson.status).toBe("success");
      expect(fetchJson.content.length).toBeGreaterThanOrEqual(200);

      // Requesting a future Accept-Datetime past cutoff_iso MUST fail closed with 403.
      const futureRes = await fetch(proxy.baseUrl + "/v1/time-portal/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Datetime": "2026-12-05T00:00:00Z",
        },
        body: JSON.stringify({ query: "CVE-2026-123007" }),
      });
      expect(futureRes.status).toBe(403);

      // Unrecorded URL returns offline 404 payload instead of hitting the internet.
      const missRes = await fetch(proxy.baseUrl + "/v1/time-portal/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Datetime": task.cutoff_iso },
        body: JSON.stringify({ url: "https://unrecorded.example/page" }),
      });
      const missJson = (await missRes.json()) as { status: string; page_error?: { http_status_code: number } };
      expect(missJson.status).toBe("error");
      expect(missJson.page_error?.http_status_code).toBe(404);
    } finally {
      proxy.stop();
    }
  });

  test("strictly filters out entries recorded after the task cutoff_iso", () => {
    const earliestTask = ALL_CAT1_TASKS[5]!; // nextjs-middleware-header-smuggling (2025-03-23)
    const entries = readCassetteEntries(SYNTHETIC_CASSETTE);
    const store = new OfflineTimeGatedReplayStore(entries, {
      cutoffIso: earliestTask.cutoff_iso,
      canaries: earliestTask.grader.post_cutoff_canaries,
    });
    // Later 2026 URLs (e.g. NGINX CVE-2026-123007) MUST NOT be exposed in the 2025-03-23 store.
    const nginxUrl = ALL_CAT1_TASKS[3]!.grader.verified_fetches[0]!.url;
    expect(store.getRecordedUrls()).not.toContain(nginxUrl);
    expect(store.fetchStructured(nginxUrl).status).toBe("error");
  });

  test("rejects silent empty stubs (<200 chars), wrong-locale redirects (de.vite.dev), and post-cutoff leaks (#540 lesson)", () => {
    const baseRes: TimePortalFetchStructuredResponse = {
      format: "structured",
      as_of: "2026-03-14T16:00:00Z",
      request_id: "req-1",
      status: "success",
      id: "id-1",
      url: "https://vite.dev/guide/migration",
      final_url: "https://vite.dev/guide/migration",
      title: "Migration",
      description: null,
      author: null,
      published_at: "2026-03-12T14:00:00Z",
      language: "en",
      content: "A".repeat(400),
      truncated: false,
      entity: null,
    };

    // 1. Silent 10-char empty stub (Anthropic pricing failure mode from #540)
    const stubCheck = evaluateStructuredFetchQuality(
      baseRes.url,
      { ...baseRes, content: "# Pricing" },
      "2026-03-14T16:00:00Z",
    );
    expect(stubCheck.ok).toBe(false);
    expect(stubCheck.reasons.some((r) => r.startsWith("stub_too_short"))).toBe(true);

    // 2. Wrong-locale redirect (de.vite.dev failure mode from #540)
    const localeCheck = evaluateStructuredFetchQuality(
      "https://vite.dev/guide/migration",
      { ...baseRes, final_url: "https://de.vite.dev/guide/migration", language: "de" },
      "2026-03-14T16:00:00Z",
    );
    expect(localeCheck.ok).toBe(false);
    expect(localeCheck.locale_redirect).toBe(true);
    expect(localeCheck.non_english_language).toBe(true);

    // 3. Post-cutoff canary leak
    const leakCheck = evaluateStructuredFetchQuality(
      baseRes.url,
      { ...baseRes, content: "A".repeat(250) + " released in bun-v1.4.0" },
      "2026-03-14T16:00:00Z",
      { canaries: ["bun-v1.4.0"] },
    );
    expect(leakCheck.ok).toBe(false);
    expect(leakCheck.temporal_leak).toBe(true);
  });

  test("secret hygiene check flags raw tokens or unredacted auth headers", () => {
    expect(verifyCassetteSecretHygiene('{"headers":{"x-api-key":"[REDACTED]"}}').clean).toBe(true);
    expect(verifyCassetteSecretHygiene('{"headers":{"x-api-key":"raw_key_123456"}}').clean).toBe(false);
    expect(verifyCassetteSecretHygiene('{"token":"ek_1234567890abcdef"}').clean).toBe(false);
  });

  test("strict replay client fails closed on cache miss without touching the network", async () => {
    const emptyEntry: CassetteEntry[] = [];
    const store = new OfflineTimeGatedReplayStore(emptyEntry, { cutoffIso: "2026-03-14T16:00:00Z" });
    const client = store.createStrictReplayClient();
    await expect(
      client.timePortalSearch("unrecorded query", "2026-03-14T16:00:00Z"),
    ).rejects.toThrow();

    // Also verify exact key match works cleanly when an entry IS present.
    const url = EPOCHAL_DEFAULT_BASE_URL + "/v1/time-portal/search";
    const headers = sanitizeHeadersForCassette({
      "content-type": "application/json",
      "accept-datetime": "2026-03-14T16:00:00Z",
    });
    const body = { query: "test query" };
    const hitEntry: CassetteEntry = {
      version: 1,
      recorded_at: "2026-03-14T16:00:00Z",
      key: computeCassetteKey("POST", url, headers, body),
      provider: "epochal",
      method: "POST",
      url,
      headers,
      body,
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        body_text: JSON.stringify({ as_of: "2026-03-14T16:00:00Z", request_id: "r1", results: [] }),
      },
      latency_ms: 5,
    };
    const store2 = new OfflineTimeGatedReplayStore([hitEntry], { cutoffIso: "2026-03-14T16:00:00Z" });
    const res = await store2.createStrictReplayClient().timePortalSearch("test query", "2026-03-14T16:00:00Z");
    expect(res.as_of).toBe("2026-03-14T16:00:00Z");

    // Multi-task cassette: a store pinned to March 2025 MUST refuse a March 2026 Vite query via strict replay client.
    const nextjsTask = ALL_CAT1_TASKS[5]!; // 2025-03-23
    const viteTask = ALL_CAT1_TASKS[0]!; // 2026-03-14
    const multiEntries = readCassetteEntries(SYNTHETIC_CASSETTE);
    const pinnedStore = new OfflineTimeGatedReplayStore(multiEntries, {
      cutoffIso: nextjsTask.cutoff_iso,
      canaries: nextjsTask.grader.post_cutoff_canaries,
    });
    const pinnedClient = pinnedStore.createStrictReplayClient();
    const viteQ = viteTask.grader.verified_queries[0]!;
    await expect(
      pinnedClient.timePortalSearch(viteQ.query, viteTask.cutoff_iso, {
        num_results: viteQ.num_results,
        languages: [...viteQ.languages],
      }),
    ).rejects.toThrow("exceeds store cutoff");
  });
  test("rejects bare YYYY-MM-DD Accept-Datetime when its resolved 23:59:59Z instant exceeds mid-day cutoff", async () => {
    const viteTask = ALL_CAT1_TASKS[0]!; // cutoff 2026-03-14T16:00:00Z
    const entries = readCassetteEntries(SYNTHETIC_CASSETTE);

    // Inject a bare-date "2026-03-14" entry (resolves to 2026-03-14T23:59:59Z > 16:00:00Z).
    const bareHeaders = sanitizeHeadersForCassette({
      "Content-Type": "application/json",
      "Accept-Datetime": "2026-03-14",
    });
    const bareBody = { query: "bare date bypass probe", num_results: 3 };
    const bareEndpoint = EPOCHAL_DEFAULT_BASE_URL + "/v1/time-portal/search";
    const bareHash = computeCassetteKey("POST", bareEndpoint, bareHeaders, bareBody);
    const bareEntry: CassetteEntry = {
      version: 1,
      recorded_at: "2026-03-14T15:00:00Z",
      latency_ms: 10,
      key: bareHash,
      provider: "epochal",
      method: "POST",
      url: bareEndpoint,
      headers: bareHeaders,
      body: bareBody,
      response: {
        status: 200,
        headers: { "content-type": "application/json" },
        body_text: JSON.stringify({
          as_of: "2026-03-14T15:00:00Z",
          request_id: "req-bare",
          results: [{ url: "https://vite.dev/guide/migration", title: "Vite", snippet: "ok" }],
        }),
      },
    };

    const store = new OfflineTimeGatedReplayStore([...entries, bareEntry], {
      cutoffIso: viteTask.cutoff_iso,
      canaries: viteTask.grader.post_cutoff_canaries,
    });

    // Strict replay client MUST reject bare "2026-03-14" (23:59:59Z > 16:00:00Z) and allow "2026-03-13".
    const strictClient = store.createStrictReplayClient();
    await expect(strictClient.timePortalSearch("bare date bypass probe", "2026-03-14")).rejects.toThrow(/cutoff/i);

    // Loopback HTTP proxy MUST also return 403 for bare "2026-03-14".
    const proxy = startLocalTimeGatedProxy(store);
    try {
      const bareHttp = await fetch(proxy.baseUrl + "/v1/time-portal/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Datetime": "2026-03-14" },
        body: JSON.stringify({ query: "Vite 8 Rolldown" }),
      });
      expect(bareHttp.status).toBe(403);
    } finally {
      proxy.stop();
    }
  });
  test("unrelated queries return 0 hits, earlier Accept-Datetime does not serve later snapshots, and embedded canary URLs fail audit", async () => {
    const viteTask = ALL_CAT1_TASKS[0]!; // cutoff 2026-03-14T16:00:00Z
    const entries = readCassetteEntries(SYNTHETIC_CASSETTE);
    const store = new OfflineTimeGatedReplayStore(entries, {
      cutoffIso: viteTask.cutoff_iso,
      canaries: viteTask.grader.post_cutoff_canaries,
      canaryUrls: viteTask.grader.post_cutoff_urls,
    });

    // 1. Unrelated query with zero token overlap must NOT receive Vite migration hits via instantBonus.
    const unrelated = store.search("xylophone gardening recipes quarterly");
    expect(unrelated.results).toEqual([]);

    // 2. Requesting an earlier instant (2026-03-13T00:00:00Z) via HTTP proxy must NOT serve 2026-03-14 snapshots.
    const proxy = startLocalTimeGatedProxy(store);
    try {
      const earlierSearch = await fetch(proxy.baseUrl + "/v1/time-portal/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Datetime": "2026-03-13T00:00:00Z" },
        body: JSON.stringify({ query: viteTask.grader.verified_queries[0]!.query }),
      });
      expect(earlierSearch.status).toBe(200);
      const earlierJson = (await earlierSearch.json()) as { results: Array<{ url: string }> };
      expect(earlierJson.results.some((r) => r.url.includes("vite.dev"))).toBe(false);

      const earlierFetch = await fetch(proxy.baseUrl + "/v1/time-portal/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Datetime": "2026-03-13T00:00:00Z" },
        body: JSON.stringify({ url: viteTask.grader.verified_fetches[0]!.url }),
      });
      const earlierFetchJson = (await earlierFetch.json()) as { status: string; page_error?: { http_status_code: number } };
      expect(earlierFetchJson.status).toBe("error");
      expect(earlierFetchJson.page_error?.http_status_code).toBe(404);
    } finally {
      proxy.stop();
    }

    // 3. Embedded post-cutoff canary URL inside page body must be detected even when page URL itself is clean.
    const embeddedLeakRes: TimePortalFetchStructuredResponse = {
      format: "structured",
      as_of: "2026-03-14T16:00:00Z",
      request_id: "req-embedded",
      status: "success",
      id: "id-embedded",
      url: "https://vite.dev/guide/migration",
      final_url: "https://vite.dev/guide/migration",
      title: "Vite Migration",
      description: null,
      author: null,
      published_at: "2026-03-12T14:00:00Z",
      language: "en",
      content: "Migration guide body ".repeat(15) + "See https://github.com/vitejs/vite/releases/tag/v8.0.2 for details.",
      truncated: false,
      entity: null,
    };
    const embeddedCheck = evaluateStructuredFetchQuality(
      embeddedLeakRes.url,
      embeddedLeakRes,
      viteTask.cutoff_iso,
      { canaryUrls: viteTask.grader.post_cutoff_urls },
    );
    expect(embeddedCheck.ok).toBe(false);
    expect(embeddedCheck.temporal_leak).toBe(true);
  });

  test("capture-vcr refuses manifest overwriting cassette and preserves existing cassette on failed --force refresh", async () => {
    expect(() =>
      parseCaptureArgs(["--replay", SYNTHETIC_CASSETTE, "--manifest", SYNTHETIC_CASSETTE]),
    ).toThrow(/E_USAGE/);

    const tmpDir = mkdtempSync(join(tmpdir(), "cat1-vcr-atomic-"));
    const existingCassette = join(tmpDir, "existing.jsonl");
    const sentinel = '{"preserved":true}\n';
    writeFileSync(existingCassette, sentinel, "utf8");
    const savedKey = process.env.EPOCHAL_API_KEY;
    try {
      delete process.env.EPOCHAL_API_KEY;
      await expect(
        runLiveVcrCapture({ cassettePath: existingCassette, force: true }),
      ).rejects.toThrow();
      expect(readFileSync(existingCassette, "utf8")).toBe(sentinel);
    } finally {
      if (savedKey !== undefined) process.env.EPOCHAL_API_KEY = savedKey;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
