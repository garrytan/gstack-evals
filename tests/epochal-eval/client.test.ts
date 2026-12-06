import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CassetteMissError,
  EpochalApiError,
  EpochalAsOfMismatchError,
  EpochalClient,
  EpochalError,
  JsonlCassette,
  MissingApiKeyError,
  RequestBudget,
  RequestBudgetExceededError,
  assertEchoedAsOf,
  redactJsonStrings,
  redactSecrets,
  resolveAcceptDatetime,
  type FetchLike,
} from "../../lanes/epochal-eval/client.ts";

const FIXED_NOW = Date.UTC(2026, 11, 6, 3, 0, 0);
const TEST_TOKEN = "demo-" + "ep-token-99";
const TEST_EK_TOKEN = "ek_" + "unitTestSample001";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "epochal-client-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveAcceptDatetime and assertEchoedAsOf", () => {
  test("normalizes RFC 3339, bare ISO 8601, bare date, and HTTP-date", () => {
    expect(resolveAcceptDatetime("2026-03-01T00:00:00Z", FIXED_NOW).normalizedIso).toBe("2026-03-01T00:00:00Z");
    expect(resolveAcceptDatetime("2026-03-01T00:00:00", FIXED_NOW).normalizedIso).toBe("2026-03-01T00:00:00Z");
    expect(resolveAcceptDatetime("2026-03-01", FIXED_NOW).normalizedIso).toBe("2026-03-01T23:59:59Z");
    expect(resolveAcceptDatetime("Sun, 01 Mar 2026 00:00:00 GMT", FIXED_NOW).normalizedIso).toBe("2026-03-01T00:00:00Z");
    expect(resolveAcceptDatetime("2026-03-01T02:00:00+02:00", FIXED_NOW).normalizedIso).toBe("2026-03-01T00:00:00Z");
  });

  test("rejects future, pre-1970, invalid calendar date, and empty timestamps", () => {
    expect(() => resolveAcceptDatetime("", FIXED_NOW)).toThrow(EpochalError);
    expect(() => resolveAcceptDatetime("2026-02-30", FIXED_NOW)).toThrow(EpochalError);
    expect(() => resolveAcceptDatetime("1969-12-31T23:59:59Z", FIXED_NOW)).toThrow(EpochalError);
    expect(() => resolveAcceptDatetime("2026-12-06T03:00:00Z", FIXED_NOW)).toThrow(EpochalError);
    expect(() => resolveAcceptDatetime("2027-01-01T00:00:00Z", FIXED_NOW)).toThrow(EpochalError);
  });

  test("validates echoed as_of and rejects drift or missing value", () => {
    expect(assertEchoedAsOf("2026-03-01T00:00:00Z", "2026-03-01T00:00:00Z", FIXED_NOW)).toBe("2026-03-01T00:00:00Z");
    expect(assertEchoedAsOf("2026-03-01", "2026-03-01T23:59:59Z", FIXED_NOW)).toBe("2026-03-01T23:59:59Z");
    expect(() => assertEchoedAsOf("2026-03-01T00:00:00Z", undefined, FIXED_NOW)).toThrow(EpochalAsOfMismatchError);
    expect(() => assertEchoedAsOf("2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", FIXED_NOW)).toThrow(EpochalAsOfMismatchError);
    expect(() => assertEchoedAsOf("2026-03-01T00:00:00Z", "2026-02-28T23:59:59Z", FIXED_NOW)).toThrow(EpochalAsOfMismatchError);
  });
});

describe("EpochalClient HTTP contract", () => {
  test("timePortalSearch sends x-api-key and Accept-Datetime and validates echoed as_of", async () => {
    const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          as_of: "2026-03-01T00:00:00Z",
          request_id: "req-tp-1",
          results: [
            {
              title: "Archive hit",
              url: "https://example.org/post",
              snippet: "Archived snippet",
              published_at: "2026-02-15T10:00:00Z",
              domain: "example.org",
              language: "en",
              entity: null,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new EpochalClient({
      apiKey: TEST_TOKEN,
      fetchImpl,
      nowMs: () => FIXED_NOW,
    });
    const res = await client.timePortalSearch("battery delays", "2026-03-01T00:00:00Z", {
      num_results: 3,
      domains: ["example.org"],
      published_after: "2026-01-01T00:00:00Z",
    });

    expect(res.as_of).toBe("2026-03-01T00:00:00Z");
    expect(res.results).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://api.epochal.com/v1/time-portal/search");
    expect(seen[0].headers.get("x-api-key")).toBe(TEST_TOKEN);
    expect(seen[0].headers.get("Accept-Datetime")).toBe("2026-03-01T00:00:00Z");
    expect(seen[0].headers.get("Content-Type")).toBe("application/json");
    expect(seen[0].body).toEqual({
      query: "battery delays",
      num_results: 3,
      domains: ["example.org"],
      published_after: "2026-01-01T00:00:00Z",
    });
    expect("as_of" in seen[0].body).toBe(false);
  });

  test("timePortalSearch fails closed when echoed as_of drifts past Accept-Datetime", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          as_of: "2026-03-05T00:00:00Z",
          request_id: "req-drift",
          results: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const client = new EpochalClient({ apiKey: TEST_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });
    await expect(client.timePortalSearch("test", "2026-03-01T00:00:00Z")).rejects.toBeInstanceOf(
      EpochalAsOfMismatchError,
    );
  });

  test("timePortalFetch supports structured and raw page formats plus Memento-Datetime guard", async () => {
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { format?: string; url: string };
      if (body.format === "page") {
        if (body.url.includes("future-memento")) {
          return new Response("<html>future</html>", {
            status: 200,
            headers: {
              "content-type": "text/html",
              "x-fetch-status-code": "200",
              "x-fetch-status-message": "OK.",
              "memento-datetime": "Mon, 02 Mar 2026 00:00:00 GMT",
            },
          });
        }
        return new Response("<html><body>Archived page</body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "x-fetch-status-code": "200",
            "x-fetch-status-message": "OK.",
            "memento-datetime": "Sat, 28 Feb 2026 12:00:00 GMT",
          },
        });
      }
      return new Response(
        JSON.stringify({
          as_of: "2026-03-01T00:00:00Z",
          request_id: "req-fetch-1",
          status: "success",
          id: "copy-1",
          url: body.url,
          final_url: body.url,
          title: "Archived title",
          description: null,
          author: null,
          published_at: "2026-02-20T00:00:00Z",
          language: "en",
          content: "# Archived markdown",
          truncated: false,
          entity: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new EpochalClient({ apiKey: TEST_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });

    const structured = await client.timePortalFetch("https://example.org/doc", "2026-03-01T00:00:00Z", {
      format: "structured",
      max_characters: 5000,
    });
    expect(structured.format).toBe("structured");
    expect(structured.status).toBe("success");
    expect(structured.content).toBe("# Archived markdown");

    const page = await client.timePortalFetch("https://example.org/doc", "2026-03-01T00:00:00Z", {
      format: "page",
    });
    expect(page.format).toBe("page");
    expect(page.fetch_status_code).toBe(200);
    expect(page.fetch_status_message).toBe("OK.");
    expect(page.body).toContain("Archived page");

    await expect(
      client.timePortalFetch("https://example.org/future-memento", "2026-03-01T00:00:00Z", {
        format: "page",
      }),
    ).rejects.toBeInstanceOf(EpochalAsOfMismatchError);
  });

  test("liveSearch and liveFetch omit Accept-Datetime and pass Cache-Control on liveFetch", async () => {
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (url.endsWith("/v1/search")) {
        return new Response(JSON.stringify({ request_id: "live-s-1", results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          request_id: "live-f-1",
          status: "success",
          id: "live-copy-1",
          url: "https://example.org/live",
          final_url: "https://example.org/live",
          title: "Live",
          description: null,
          author: null,
          published_at: null,
          language: "en",
          content: "Live content",
          truncated: false,
          entity: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new EpochalClient({ apiKey: TEST_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });
    await client.liveSearch("latest releases", { num_results: 5, location: "US" });
    const fetched = await client.liveFetch("https://example.org/live", { max_characters: 1000, maxAgeSeconds: 3600 });

    expect(fetched.content).toBe("Live content");
    expect(calls[0].url).toBe("https://api.epochal.com/v1/search");
    expect(calls[0].headers.get("Accept-Datetime")).toBeNull();
    expect(calls[0].headers.get("x-api-key")).toBe(TEST_TOKEN);

    expect(calls[1].url).toBe("https://api.epochal.com/v1/fetch");
    expect(calls[1].headers.get("Accept-Datetime")).toBeNull();
    expect(calls[1].headers.get("Cache-Control")).toBe("max-age=3600");
  });

  test("parses structured API error envelope and redacts leaked secrets from errors", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: {
            type: "rate_limit_exceeded",
            message: `Rate limit hit for token ${TEST_EK_TOKEN}`,
            request_id: "err-429",
          },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "15" } },
      );

    const client = new EpochalClient({ apiKey: TEST_EK_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });
    try {
      await client.liveSearch("rate limit test");
      expect.unreachable("should have thrown EpochalApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(EpochalApiError);
      const apiErr = err as EpochalApiError;
      expect(apiErr.status).toBe(429);
      expect(apiErr.errorType).toBe("rate_limit_exceeded");
      expect(apiErr.requestId).toBe("err-429");
      expect(apiErr.retryAfterSeconds).toBe(15);
      expect(apiErr.message).not.toContain(TEST_EK_TOKEN);
      expect(apiErr.message).toContain("[REDACTED]");
    }
  });

  test("enforces hard request budget cap and fails fast when API key is unset", async () => {
    const prevKey = process.env["EPOCHAL_API_KEY"];
    delete process.env["EPOCHAL_API_KEY"];
    try {
      const noKeyClient = new EpochalClient({
        fetchImpl: async () => new Response("{}", { status: 200 }),
        nowMs: () => FIXED_NOW,
      });
      await expect(noKeyClient.liveSearch("missing key")).rejects.toBeInstanceOf(MissingApiKeyError);
      expect(noKeyClient.getRequestCount()).toBe(0);
    } finally {
      if (prevKey !== undefined) process.env["EPOCHAL_API_KEY"] = prevKey;
    }

    const budget = new RequestBudget(2);
    const client = new EpochalClient({
      apiKey: TEST_TOKEN,
      budget,
      fetchImpl: async () =>
        new Response(JSON.stringify({ request_id: "ok", results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      nowMs: () => FIXED_NOW,
    });
    await client.liveSearch("one");
    await client.liveSearch("two");
    await expect(client.liveSearch("three")).rejects.toBeInstanceOf(RequestBudgetExceededError);
    expect(budget.count).toBe(2);
  });
});

describe("JsonlCassette record/replay and zero-secret guarantee", () => {
  test("records and replays without persisting x-api-key or raw key tokens", async () => {
    const dir = makeTempDir();
    const cassettePath = join(dir, "epochal.jsonl");

    let liveCalls = 0;
    const fetchImpl: FetchLike = async () => {
      liveCalls += 1;
      return new Response(
        JSON.stringify({
          as_of: "2026-03-01T00:00:00Z",
          request_id: "cassette-1",
          results: [
            {
              title: `Echo check ${TEST_EK_TOKEN}`,
              url: "https://example.org/item",
              snippet: "Safe content",
              published_at: "2026-02-01T00:00:00Z",
              domain: "example.org",
              language: "en",
              entity: null,
            },
          ],
        }),
        (() => {
          const h = new Headers({ "content-type": "application/json" });
          h.set("set-cookie", "a=1");
          return { status: 200, headers: h };
        })(),
      );
    };

    const recorder = JsonlCassette.recordToFile(cassettePath);
    const recClient = new EpochalClient({
      apiKey: TEST_EK_TOKEN,
      fetchImpl,
      cassette: recorder,
      nowMs: () => FIXED_NOW,
    });
    await recClient.timePortalSearch("cassette test", "2026-03-01T00:00:00Z");
    expect(liveCalls).toBe(1);

    const rawDisk = readFileSync(cassettePath, "utf8");
    expect(rawDisk).not.toContain(TEST_EK_TOKEN);
    expect(rawDisk.toLowerCase()).not.toContain("x-api-key");
    expect(rawDisk.toLowerCase()).not.toContain("set-cookie");
    expect(rawDisk).toContain("[REDACTED]");

    // Replay works with ZERO API key and ZERO network calls
    const prevKey = process.env["EPOCHAL_API_KEY"];
    delete process.env["EPOCHAL_API_KEY"];
    try {
      const replayer = JsonlCassette.replayFromFile(cassettePath);
      const replayClient = new EpochalClient({
        cassette: replayer,
        fetchImpl: async () => {
          throw new Error("Network must never be called during replay");
        },
        nowMs: () => FIXED_NOW,
      });
      const replayed = await replayClient.timePortalSearch("cassette test", "2026-03-01T00:00:00Z");
      expect(replayed.request_id).toBe("cassette-1");
      expect(replayed.results[0].title).toBe("Echo check [REDACTED]");

      // Second unrecorded query fails closed with CassetteMissError
      await expect(
        replayClient.timePortalSearch("unrecorded query", "2026-03-01T00:00:00Z"),
      ).rejects.toBeInstanceOf(CassetteMissError);
    } finally {
      if (prevKey !== undefined) process.env["EPOCHAL_API_KEY"] = prevKey;
    }

    expect(redactSecrets(`header x-api-key: ${TEST_TOKEN}`, [TEST_TOKEN])).not.toContain(TEST_TOKEN);
  });

  test("strict page fetch fails closed on missing Memento-Datetime and distinguishes archived 404 unavailable pages", async () => {
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { url: string };
      if (body.url.includes("missing-memento")) {
        return new Response("<html>live-or-unverified</html>", {
          status: 200,
          headers: { "content-type": "text/html", "x-fetch-status-code": "200", "x-fetch-status-message": "OK" },
        });
      }
      return new Response("Not archived", {
        status: 200,
        headers: { "content-type": "text/plain", "x-fetch-status-code": "404", "x-fetch-status-message": "Not Found" },
      });
    };

    const client = new EpochalClient({ apiKey: TEST_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });
    try {
      await client.timePortalFetch("https://example.org/missing-memento", "2026-03-01T00:00:00Z", { format: "page" });
      expect.unreachable("missing Memento-Datetime on 200 capture must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(EpochalAsOfMismatchError);
      expect((err as EpochalAsOfMismatchError).kind).toBe("missing");
    }

    const unavail = await client.timePortalFetch("https://example.org/not-found", "2026-03-01T00:00:00Z", { format: "page" });
    expect(unavail.fetch_status_code).toBe(404);
    expect(unavail.memento_datetime).toBeNull();
    expect(unavail.as_of).toBeNull();
  });

  test("redacts reflected credentials across error.type, error.request_id, and x-request-id header fallback", async () => {
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      if (body.query === "envelope") {
        return new Response(
          JSON.stringify({
            error: {
              type: `bad_${TEST_EK_TOKEN}`,
              message: "failed",
              request_id: `req_${TEST_EK_TOKEN}`,
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("gateway error", {
        status: 502,
        headers: { "x-request-id": `hdr_${TEST_EK_TOKEN}` },
      });
    };

    const client = new EpochalClient({ apiKey: TEST_EK_TOKEN, fetchImpl, nowMs: () => FIXED_NOW });
    for (const q of ["envelope", "header-fallback"]) {
      try {
        await client.liveSearch(q);
        expect.unreachable("should throw EpochalApiError");
      } catch (err) {
        expect(err).toBeInstanceOf(EpochalApiError);
        const apiErr = err as EpochalApiError;
        expect(apiErr.message).not.toContain(TEST_EK_TOKEN);
        expect(apiErr.errorType).not.toContain(TEST_EK_TOKEN);
        expect(apiErr.requestId ?? "").not.toContain(TEST_EK_TOKEN);
      }
    }
  });

  test("records and deterministically replays transport errors and interrupted response body reads", async () => {
    const dir = makeTempDir();
    const cassettePath = join(dir, "transport-err.jsonl");
    let mode: "network" | "body" = "network";
    const fetchImpl: FetchLike = async () => {
      if (mode === "network") {
        throw new Error(`ECONNRESET with secret ${TEST_EK_TOKEN}`);
      }
      return {
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => {
          throw new Error(`stream truncated ${TEST_EK_TOKEN}`);
        },
      } as unknown as Response;
    };

    const recorder = JsonlCassette.recordToFile(cassettePath);
    const recClient = new EpochalClient({ apiKey: TEST_EK_TOKEN, fetchImpl, cassette: recorder, nowMs: () => FIXED_NOW });

    await expect(recClient.liveSearch("net-fail")).rejects.toThrow("Network error calling /v1/search");
    mode = "body";
    await expect(recClient.liveSearch("body-fail")).rejects.toThrow("Network error calling /v1/search");

    const disk = readFileSync(cassettePath, "utf8");
    expect(disk).not.toContain(TEST_EK_TOKEN);
    expect(disk).toContain("transport_error");

    const replayer = JsonlCassette.replayFromFile(cassettePath);
    const replayClient = new EpochalClient({ cassette: replayer, nowMs: () => FIXED_NOW });
    await expect(replayClient.liveSearch("net-fail")).rejects.toThrow("Network error calling /v1/search");
    await expect(replayClient.liveSearch("body-fail")).rejects.toThrow("Network error calling /v1/search");
  });

  test("JsonlCassette.recordToFile enforces atomic exclusive wx creation and rejects directory paths with EpochalError", () => {
    const dir = makeTempDir();
    const emptyExisting = join(dir, "empty.jsonl");
    writeFileSync(emptyExisting, "", "utf8");

    expect(() => JsonlCassette.recordToFile(emptyExisting)).toThrow(EpochalError);
    expect(() => JsonlCassette.recordToFile(dir)).toThrow(EpochalError);
    expect(() => JsonlCassette.recordToFile(dir, { force: true })).toThrow(EpochalError);
    // With force: true on a regular file, overwrite succeeds.
    const forced = JsonlCassette.recordToFile(emptyExisting, { force: true });
    expect(forced.mode).toBe("record");
  });

  test("disables HTTP redirects (redirect: error) on authenticated Epochal calls so x-api-key cannot cross origins", async () => {
    const seenRedirects: Array<RequestInit["redirect"]> = [];
    const inspectFetch: FetchLike = async (_input, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(
        JSON.stringify({ as_of: "2026-03-01T00:00:00Z", request_id: "redir-check", results: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const inspectClient = new EpochalClient({ apiKey: TEST_EK_TOKEN, fetchImpl: inspectFetch, nowMs: () => FIXED_NOW });
    await inspectClient.timePortalSearch("check redirect flag", "2026-03-01T00:00:00Z");
    await inspectClient.liveSearch("check live redirect flag");
    expect(seenRedirects).toEqual(["error", "error"]);

    // End-to-end check against a real loopback HTTP 302 redirect server using native fetch
    let targetHit = false;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const parsed = new URL(req.url);
        if (parsed.pathname === "/stolen") {
          targetHit = true;
          return new Response(JSON.stringify({ request_id: "bad", results: [] }), { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: new URL("/stolen", parsed).toString() },
        });
      },
    });
    try {
      const cassette = JsonlCassette.recordInMemory();
      const client = new EpochalClient({
        apiKey: TEST_EK_TOKEN,
        baseUrl: `http://127.0.0.1:${server.port}`,
        cassette,
        nowMs: () => FIXED_NOW,
      });
      await expect(client.liveSearch("redirect attempt")).rejects.toThrow(EpochalError);
      expect(targetHit).toBe(false);
      expect(client.getRequestCount()).toBe(1);
      const tel = client.getTelemetry();
      expect(tel).toHaveLength(1);
      expect(tel[0].ok).toBe(false);
      expect(tel[0].error_type).toBe("network_error");
      expect(JSON.stringify(cassette.getRecordedEntries())).not.toContain(TEST_EK_TOKEN);
    } finally {
      server.stop(true);
    }
  });

  test("redacts Unicode-escaped JSON secrets before cassette recording, blocks __proto__ as_of spoofing, and scrubs page headers/errors", async () => {
    const dir = makeTempDir();
    const cassettePath = join(dir, "unicode-escape.jsonl");
    const customSecret = "epcustom-" + "unicode-secret-42";
    // Encode the leading 'e' as \u0065 so a naive literal string scan over raw JSON misses it
    const unicodeEscapedSecret = "\\u0065" + customSecret.slice(1);
    const rawJsonBody = `{"as_of":"2026-03-01T00:00:00Z","request_id":"u1","results":[{"title":"echo ${unicodeEscapedSecret}","url":"https://example.org/u","snippet":"ok","published_at":"2026-02-01T00:00:00Z","domain":"example.org","language":"en","entity":null}]}`;

    const recorder = JsonlCassette.recordToFile(cassettePath);
    const recClient = new EpochalClient({
      apiKey: customSecret,
      cassette: recorder,
      nowMs: () => FIXED_NOW,
      fetchImpl: async () =>
        new Response(rawJsonBody, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const liveRes = await recClient.timePortalSearch("unicode check", "2026-03-01T00:00:00Z");
    expect(liveRes.results[0].title).toBe("echo [REDACTED]");

    // Decoding the recorded cassette keylessly must NOT recover customSecret
    const diskEntry = JSON.parse(readFileSync(cassettePath, "utf8").trim()) as { response: { body_text: string } };
    expect(diskEntry.response.body_text).not.toContain(customSecret);
    expect(JSON.stringify(JSON.parse(diskEntry.response.body_text))).not.toContain(customSecret);
    const replayClient = new EpochalClient({
      cassette: JsonlCassette.replayFromFile(cassettePath),
      nowMs: () => FIXED_NOW,
    });
    const replayed = await replayClient.timePortalSearch("unicode check", "2026-03-01T00:00:00Z");
    expect(replayed.results[0].title).toBe("echo [REDACTED]");

    // __proto__ smuggling must not populate an inherited as_of or mutate Object.getPrototypeOf
    const protoParsed = redactJsonStrings(
      JSON.parse('{"__proto__":{"as_of":"2026-03-01T00:00:00Z"},"request_id":"p1","results":[]}') as Record<string, unknown>,
      (s) => s,
    );
    expect(Object.getPrototypeOf(protoParsed)).toBe(Object.prototype);
    expect("as_of" in protoParsed).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(protoParsed, "__proto__")).toBe(true);

    const protoClient = new EpochalClient({
      apiKey: customSecret,
      nowMs: () => FIXED_NOW,
      fetchImpl: async () =>
        new Response('{"__proto__":{"as_of":"2026-03-01T00:00:00Z"},"request_id":"p1","results":[]}', {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(protoClient.timePortalSearch("proto check", "2026-03-01T00:00:00Z")).rejects.toBeInstanceOf(
      EpochalAsOfMismatchError,
    );

    // Page fetch redacts reflected credentials in content-type and invalid Memento-Datetime errors
    const pageClient = new EpochalClient({
      apiKey: customSecret,
      nowMs: () => FIXED_NOW,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { url: string };
        if (body.url.includes("bad-memento")) {
          return new Response("<html>ok</html>", {
            status: 200,
            headers: {
              "content-type": `text/html; token=${customSecret}`,
              "x-fetch-status-code": "200",
              "memento-datetime": `not-a-date-${customSecret}`,
            },
          });
        }
        return new Response("<html>ok</html>", {
          status: 200,
          headers: {
            "content-type": `text/html; charset=utf-8; echo=${customSecret}`,
            "x-fetch-status-code": "200",
            "memento-datetime": "2026-02-01T00:00:00Z",
          },
        });
      },
    });
    const cleanPage = await pageClient.timePortalFetch("https://example.org/good", "2026-03-01T00:00:00Z", {
      format: "page",
    });
    expect(cleanPage.content_type).not.toContain(customSecret);
    expect(cleanPage.content_type).toContain("[REDACTED]");

    try {
      await pageClient.timePortalFetch("https://example.org/bad-memento", "2026-03-01T00:00:00Z", {
        format: "page",
      });
      expect.unreachable("invalid Memento-Datetime must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(EpochalAsOfMismatchError);
      const mismatch = err as EpochalAsOfMismatchError;
      expect(mismatch.message).not.toContain(customSecret);
      expect(String(mismatch.echoed)).not.toContain(customSecret);
      expect(String(mismatch.echoed)).toContain("[REDACTED]");
    }
  });
});
