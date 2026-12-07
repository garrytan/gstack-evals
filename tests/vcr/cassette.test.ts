import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeVcrKey,
  createVcrCassette,
  filterAllowedHeaders,
  isSensitiveKey,
  isSensitiveQueryParam,
  normalizeVcrRequest,
  readCassetteFile,
  scrubSecrets,
  VcrMissError,
} from "../../src/vcr/index.ts";

const roots: string[] = [];
const makeTemp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-vcr-" + label + "-"));
  roots.push(dir);
  return dir;
};

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("deterministic VCR cassette record and replay", () => {
  test("record -> replay returns deterministic status, allowlisted headers, body, latency_ms, and cost_usd with zero live calls", async () => {
    const cassettePath = join(makeTemp("det"), "tools.jsonl");
    const fixedClock = () => new Date("2026-12-06T00:00:00Z");

    const recorder = createVcrCassette({ path: cassettePath, mode: "record", now: fixedClock });
    let liveCalls = 0;

    const req = {
      tool: "web.search",
      input: {
        query: "bun sqlite journal mode",
        limit: 5,
        max_tokens: 1024,
        url: "https://search.example.test/v1?b=2&a=1",
        headers: { "Content-Type": "application/json", "X-API-Key": "synth-header-secret-001" },
      },
      accept_datetime: "2025-10-01T00:00:00Z",
    };

    const recorded = await recorder.execute(req, async () => {
      liveCalls++;
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Request-Id": "req-abc-123",
          "X-Custom-Drop": "unlisted-header",
        },
        body: { hits: [{ title: "WAL mode", score: 0.98 }], token_count: 42 },
        latency_ms: 147.25,
        cost_usd: 0.0025,
      };
    });

    expect(liveCalls).toBe(1);
    expect(recorded).toEqual({
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-request-id": "req-abc-123",
      },
      body: { hits: [{ title: "WAL mode", score: 0.98 }], token_count: 42 },
      latency_ms: 147.25,
      cost_usd: 0.0025,
    });

    // Reload a brand-new cassette in replay mode with reordered keys, reordered URL params,
    // differently cased headers, and NO API key at all: must still hit deterministically with 0 live calls.
    const replayer = createVcrCassette({ path: cassettePath, mode: "replay" });
    const replayed = await replayer.execute(
      {
        tool: "web.search",
        input: {
          headers: { "content-type": "application/json" },
          url: "https://search.example.test/v1?a=1&b=2",
          max_tokens: 1024,
          limit: 5,
          query: "bun sqlite journal mode",
        },
        accept_datetime: "2025-10-01T00:00:00+00:00",
      },
      () => {
        throw new Error("live executor must never run in replay mode");
      },
    );

    expect(replayed).toEqual(recorded);
    expect(replayer.stats()).toEqual({ hits: 1, misses: 0, recorded: 0, passthrough: 0 });

    // Mutating the returned object must not corrupt subsequent replays.
    (replayed.body as { hits: unknown[] }).hits.push({ title: "mutated" });
    const replayedAgain = await replayer.execute(req);
    expect((replayedAgain.body as { hits: unknown[] }).hits).toHaveLength(1);
  });

  test("fails closed with E_VCR_MISS on missing entries or missing cassette file in replay mode", async () => {
    const dir = makeTemp("miss");
    const missingFile = join(dir, "does-not-exist.jsonl");
    const emptyReplayer = createVcrCassette({ path: missingFile, mode: "replay" });
    let called = false;

    let caught: unknown = null;
    try {
      await emptyReplayer.execute({ tool: "fetch", input: { url: "https://example.test/doc" } }, async () => {
        called = true;
        return { status: 200, body: "live", latency_ms: 1 };
      });
    } catch (err) {
      caught = err;
    }
    expect(called).toBe(false);
    expect(caught).toBeInstanceOf(VcrMissError);
    expect((caught as VcrMissError).code).toBe("E_VCR_MISS");
    expect((caught as VcrMissError).message).toContain("E_VCR_MISS");
    expect(emptyReplayer.stats().misses).toBe(1);

    // Record one entry, then ask for a different tool or input in replay mode.
    const cassettePath = join(dir, "single.jsonl");
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    await rec.execute({ tool: "search", input: { q: "alpha" } }, () => ({
      status: 200,
      body: { ok: true },
      latency_ms: 5,
    }));

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    await expect(rep.execute({ tool: "search", input: { q: "beta" } })).rejects.toThrow(VcrMissError);
    await expect(rep.execute({ tool: "other_tool", input: { q: "alpha" } })).rejects.toThrow(VcrMissError);
  });

  test("isolates entries strictly by accept_datetime cutoff", async () => {
    const cassettePath = join(makeTemp("cutoff"), "temporal.jsonl");
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    const baseInput = { query: "latest typescript version" };

    await rec.execute(
      { tool: "web.search", input: baseInput, accept_datetime: "2024-06-01T00:00:00Z" },
      () => ({ status: 200, body: { version: "5.4" }, latency_ms: 12 }),
    );
    await rec.execute(
      { tool: "web.search", input: baseInput, accept_datetime: "2025-06-01T00:00:00Z" },
      () => ({ status: 200, body: { version: "5.8" }, latency_ms: 15 }),
    );

    const k2024 = computeVcrKey({ tool: "web.search", input: baseInput, accept_datetime: "2024-06-01T00:00:00Z" });
    const k2025 = computeVcrKey({ tool: "web.search", input: baseInput, accept_datetime: "2025-06-01T00:00:00Z" });
    const kNone = computeVcrKey({ tool: "web.search", input: baseInput });
    expect(k2024.request_sha256).toBe(k2025.request_sha256);
    expect(k2024.key).not.toBe(k2025.key);
    expect(k2024.key).not.toBe(kNone.key);

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    expect((await rep.execute({ tool: "web.search", input: baseInput, accept_datetime: "2024-06-01T00:00:00Z" })).body).toEqual({
      version: "5.4",
    });
    expect((await rep.execute({ tool: "web.search", input: baseInput, accept_datetime: "2025-06-01T00:00:00Z" })).body).toEqual({
      version: "5.8",
    });

    // Request with no cutoff or an unrecorded cutoff must fail closed with E_VCR_MISS.
    await expect(rep.execute({ tool: "web.search", input: baseInput })).rejects.toThrow(VcrMissError);
    await expect(
      rep.execute({ tool: "web.search", input: baseInput, accept_datetime: "2026-01-01T00:00:00Z" }),
    ).rejects.toThrow(VcrMissError);
  });

  test("mandatory secret scrubbing prevents x-api-key, authorization, api_key, token, cookie, and set-cookie from ever touching disk", async () => {
    const cassettePath = join(makeTemp("scrub"), "scrubbed.jsonl");
    const rec = createVcrCassette({
      path: cassettePath,
      mode: "record",
      // Even if a caller mistakenly tries to allowlist secret response headers, they must stay denied.
      allowedResponseHeaders: ["content-type", "set-cookie", "x-api-key", "authorization", "cookie"],
    });

    const secrets = [
      "vcr-secret-xapikey-val",
      "vcr-secret-bearer-val",
      "vcr-secret-apikey-body",
      "vcr-secret-token-body",
      "vcr-secret-cookie-req",
      "vcr-secret-setcookie-resp",
      "vcr-secret-url-apikey",
      "vcr-secret-url-token",
      "vcr-secret-resp-token",
      "vcr-secret-raw-authline",
    ];

    const reqHeaders = Object.fromEntries([
      ["X-API-Key", secrets[0]!],
      ["Authorization", "Bearer " + secrets[1]],
      ["Cookie", "session=" + secrets[4]],
      ["Accept", "application/json"],
    ]);
    const reqPayload: Record<string, unknown> = {
      query: "safe-query",
      nested: Object.fromEntries([
        ["token", secrets[3]!],
        ["max_tokens", 512],
      ]),
    };
    reqPayload["api_key"] = secrets[2];
    const respHeaders = Object.fromEntries([
      ["Content-Type", "application/json"],
      ["Set-Cookie", "sid=" + secrets[5] + "; HttpOnly"],
      ["X-API-Key", secrets[0]!],
      ["Authorization", "Bearer " + secrets[1]],
      ["Cookie", "session=" + secrets[4]],
    ]);
    const respBody: Record<string, unknown> = {
      items: ["one"],
      rawLog: "Authorization: Bearer " + secrets[9] + "\nok",
    };
    respBody["token"] = secrets[8];

    const res = await rec.execute(
      {
        tool: "http.fetch",
        input: {
          url:
            "https://api.example.test/v2/items?sort=asc&api_key=" +
            secrets[6] +
            "&token=" +
            secrets[7],
          headers: reqHeaders,
          payload: reqPayload,
        },
      },
      () => ({
        status: 200,
        headers: respHeaders,
        body: respBody,
        latency_ms: 21,
      }),
    );

    expect(res.headers).toEqual({ "content-type": "application/json" });
    expect((res.body as Record<string, unknown>).token).toBeUndefined();

    const diskText = readFileSync(cassettePath, "utf8");
    for (const secret of secrets) {
      expect(diskText).not.toContain(secret);
    }
    expect(diskText).toContain("safe-query");
    expect(diskText).toContain("max_tokens");
    expect(diskText).toContain("sort=asc");

    // Verify filterAllowedHeaders also unconditionally strips secret headers.
    const filtered = filterAllowedHeaders(
      { "Content-Type": "text/plain", "Set-Cookie": "a=1", Authorization: "Bearer x", "X-API-Key": "k" },
      ["content-type", "set-cookie", "authorization", "x-api-key"],
    );
    expect(filtered).toEqual({ "content-type": "text/plain" });
  });

  test("scrubs credentials inside string-valued JSON and form-encoded bodies, and preserves repeated query param order", async () => {
    const cassettePath = join(makeTemp("strbody"), "strbody.jsonl");
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });

    const jsonSecret1 = "vcr-strjson-tok-alpha";
    const jsonSecret2 = "vcr-strjson-apikey-beta";
    const formSecret = "vcr-form-tok-gamma";
    const rawJsonBody = JSON.stringify(
      Object.fromEntries([
        ["token", jsonSecret1],
        ["nested", Object.fromEntries([["api_key", jsonSecret2], ["keep", true]])],
        ["safe", "preserved"],
      ]),
    );
    const rawFormBody = "q=hello&" + "api_" + "key=" + formSecret + "&lang=ts";

    const r1 = await rec.execute(
      { tool: "raw.http", input: { url: "https://example.test/list?sort=name&sort=date", body: rawFormBody } },
      () => ({ status: 200, headers: { "Content-Type": "application/json" }, body: rawJsonBody, latency_ms: 8 }),
    );
    const r2 = await rec.execute(
      { tool: "raw.http", input: { url: "https://example.test/list?sort=date&sort=name", body: rawFormBody } },
      () => ({ status: 200, headers: { "Content-Type": "application/json" }, body: '{"order":"date-first"}', latency_ms: 9 }),
    );

    const disk = readFileSync(cassettePath, "utf8");
    expect(disk).not.toContain(jsonSecret1);
    expect(disk).not.toContain(jsonSecret2);
    expect(disk).not.toContain(formSecret);
    expect(disk).toContain("preserved");
    expect(disk).toContain("q=hello");

    // Repeated query parameter order must stay distinct while distinct keys canonicalize.
    const kNameDate = computeVcrKey({ tool: "raw.http", input: { url: "https://example.test/list?sort=name&sort=date" } });
    const kDateName = computeVcrKey({ tool: "raw.http", input: { url: "https://example.test/list?sort=date&sort=name" } });
    expect(kNameDate.request_sha256).not.toBe(kDateName.request_sha256);

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    expect((await rep.execute({ tool: "raw.http", input: { url: "https://example.test/list?sort=name&sort=date", body: rawFormBody } })).body).toBe(r1.body);
    expect((await rep.execute({ tool: "raw.http", input: { url: "https://example.test/list?sort=date&sort=name", body: rawFormBody } })).body).toBe(r2.body);
  });

  test("preserves pagination tokens and non-secret auth metadata, scrubs single-pair forms, and keeps clean JSON strings verbatim", async () => {
    const cassettePath = join(makeTemp("vcr-edge"), "edge.jsonl");
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });

    // Pagination tokens must produce distinct VCR keys and stay intact in responses.
    const kPage1 = computeVcrKey({ tool: "search.pages", input: { q: "eval", page_token: "cursor-1" } });
    const kPage2 = computeVcrKey({ tool: "search.pages", input: { q: "eval", page_token: "cursor-2" } });
    expect(kPage1.request_sha256).not.toBe(kPage2.request_sha256);

    const prettyCleanJson = '{\n  "z_first": 1,\n  "next_page_token": "cursor-2",\n  "auth_required": false,\n  "a_last": 2\n}';
    const singlePairSecret = "vcr-single-pair-secret-999";
    const singlePairForm = "api_" + "key=" + singlePairSecret;
    const singlePairWithSpace = "tok" + "en=Bearer vcr-space-secret-888";

    const recorded = await rec.execute(
      {
        tool: "search.pages",
        input: { q: "eval", page_token: "cursor-1", body: singlePairForm, extra: singlePairWithSpace },
      },
      () => ({
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: prettyCleanJson,
        latency_ms: 11,
      }),
    );

    // Clean JSON string body must remain byte-for-byte identical (whitespace and key order untouched).
    expect(recorded.body).toBe(prettyCleanJson);
    const disk = readFileSync(cassettePath, "utf8");
    expect(disk).not.toContain(singlePairSecret);
    expect(disk).not.toContain("vcr-space-secret-888");
    expect(disk).toContain("next_page_token");
    expect(disk).toContain("auth_required");

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    const replayed = await rep.execute({
      tool: "search.pages",
      input: { q: "eval", page_token: "cursor-1", body: "", extra: "" },
    });
    expect(replayed.body).toBe(prettyCleanJson);
  });

  test("scrubs URL userinfo, camelCase secrets, Google ?key=, trailing-& forms, handles URL instances, canonicalizes JSON request bodies, and merges concurrent recorders", async () => {
    const cassettePath = join(makeTemp("vcr-hard"), "hard.jsonl");
    const recA = createVcrCassette({ path: cassettePath, mode: "record" });
    const recB = createVcrCassette({ path: cassettePath, mode: "record" });

    const userSecret = "vcr-userinfo-pw-777";
    const googleKey = "vcr-google-key-666";
    const camelTok = "vcr-camel-access-555";
    const camelSec = "vcr-camel-client-444";
    const trailingFormSec = "vcr-trailing-amp-333";

    const reqAInput = Object.fromEntries([
      ["url", new URL("https://bot:" + userSecret + "@api.example.test/v1?key=" + googleKey + "&q=alpha")],
      ["params", new URLSearchParams("pageToken=pt-1&q=alpha")],
      ["accessToken", camelTok],
      ["clientSecret", camelSec],
      ["pageToken", "pt-1"],
      ["form", "&api_" + "key=" + trailingFormSec + "&"],
    ]);

    await recA.execute({ tool: "fetch", input: reqAInput }, () => ({
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: Object.fromEntries([["nextPageToken", "pt-2"], ["accessToken", camelTok]]),
      latency_ms: 5,
    }));

    // Second independent recorder instance opened BEFORE recA wrote must merge, not clobber recA's entry.
    await recB.execute(
      { tool: "fetch", input: { url: new URL("https://api.example.test/v1?q=beta") } },
      () => ({ status: 200, headers: {}, body: { ok: "beta" }, latency_ms: 4 }),
    );

    const disk = readFileSync(cassettePath, "utf8");
    expect(disk).not.toContain(userSecret);
    expect(disk).not.toContain(googleKey);
    expect(disk).not.toContain(camelTok);
    expect(disk).not.toContain(camelSec);
    expect(disk).not.toContain(trailingFormSec);
    expect(disk).toContain("pt-1");
    expect(disk).toContain("pt-2");

    // Distinct URL instances must produce distinct keys, and JSON-string request bodies canonicalize key order.
    const kUrl1 = computeVcrKey({ tool: "fetch", input: { url: new URL("https://api.example.test/a") } });
    const kUrl2 = computeVcrKey({ tool: "fetch", input: { url: new URL("https://api.example.test/b") } });
    expect(kUrl1.request_sha256).not.toBe(kUrl2.request_sha256);

    const kJson1 = computeVcrKey({ tool: "rpc", input: { body: '{"b": 1, "a": 2}' } });
    const kJson2 = computeVcrKey({ tool: "rpc", input: { body: '{"a":2,"b":1}' } });
    expect(kJson1.request_sha256).toBe(kJson2.request_sha256);

    // Replay finds BOTH recA's and recB's entries intact on disk.
    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    expect(rep.size).toBe(2);
    const hitA = await rep.execute({
      tool: "fetch",
      input: {
        url: new URL("https://api.example.test/v1?q=alpha"),
        params: new URLSearchParams("pageToken=pt-1&q=alpha"),
        pageToken: "pt-1",
        form: "",
      },
    });
    expect(hitA.body).toEqual({ nextPageToken: "pt-2" });
    const hitB = await rep.execute({ tool: "fetch", input: { url: new URL("https://api.example.test/v1?q=beta") } });
    expect(hitB.body).toEqual({ ok: "beta" });
  });

  test("mode off passes directly to live without reading or creating a cassette, and corrupt cassettes fail closed on load", async () => {
    const dir = makeTemp("off");
    const untouched = join(dir, "never-created.jsonl");
    const offVcr = createVcrCassette({ path: untouched, mode: "off" });
    const out = await offVcr.execute({ tool: "ping", input: { n: 1 } }, () => ({
      status: 204,
      headers: { "X-Custom": "kept-in-off" },
      body: null,
      latency_ms: 3,
    }));
    expect(out.status).toBe(204);
    expect(out.headers["X-Custom"]).toBe("kept-in-off");
    expect(existsSync(untouched)).toBe(false);
    expect(offVcr.stats().passthrough).toBe(1);

    // Corrupt JSONL fails closed.
    const badPath = join(dir, "corrupt.jsonl");
    writeFileSync(badPath, "{not valid json\n");
    expect(() => readCassetteFile(badPath)).toThrow(/malformed JSON/);

    // Tampered key fails closed.
    const tamperedPath = join(dir, "tampered.jsonl");
    writeFileSync(
      tamperedPath,
      JSON.stringify({
        schema: 1,
        key: "0".repeat(64),
        tool: "ping",
        request_sha256: "1".repeat(64),
        accept_datetime: null,
        request: {},
        response: { status: 200, headers: {}, body: null, latency_ms: 1 },
        recorded_at: "2026-12-06T00:00:00.000Z",
      }) + "\n",
    );
    expect(() => createVcrCassette({ path: tamperedPath, mode: "replay" })).toThrow(/cassette key mismatch/);
  });

  test("normalizes Fetch Headers and [name, value] tuple arrays across record/replay/off and strips bare key params", async () => {
    const dir = makeTemp("headers-and-key");
    const cassettePath = join(dir, "shapes.jsonl");
    const authToken = "synthetic-fetch-headers-bearer-secret";
    const apiKey = "synthetic-tuple-x-api-key-secret";
    const bareQueryKey = "synthetic-bare-key-param-secret";
    const cookieVal = "session=synthetic-cookie-secret";

    expect(isSensitiveQueryParam("key")).toBe(true);
    expect(isSensitiveQueryParam("api_key")).toBe(true);
    expect(isSensitiveQueryParam("q")).toBe(false);

    // Headers instance, [name, value] tuple array, and plain record must all strip auth and hash identically.
    const hInst = new Headers([
      ["Content-Type", "application/json"],
      ["Authorization", "Bearer " + authToken],
      ["X-API-Key", apiKey],
      ["Cookie", cookieVal],
    ]);
    const hTuples: Array<[string, string]> = [
      ["content-type", "application/json"],
      ["Authorization", "Bearer " + authToken],
      ["x-api-key", apiKey],
    ];
    const hPlain = { "Content-Type": "application/json" };

    const kInst = computeVcrKey({ tool: "fetch", input: { url: "https://api.example.test/v1", headers: hInst } });
    const kTuples = computeVcrKey({ tool: "fetch", input: { url: "https://api.example.test/v1", headers: hTuples } });
    const kPlain = computeVcrKey({ tool: "fetch", input: { url: "https://api.example.test/v1", headers: hPlain } });
    expect(kInst.request_sha256).toBe(kPlain.request_sha256);
    expect(kTuples.request_sha256).toBe(kPlain.request_sha256);

    // filterAllowedHeaders also accepts Fetch Headers and tuple arrays and strips Set-Cookie/Authorization.
    expect(
      filterAllowedHeaders(
        new Headers([
          ["Content-Type", "application/json"],
          ["Set-Cookie", cookieVal],
          ["Authorization", "Bearer " + authToken],
        ]),
      ),
    ).toEqual({ "content-type": "application/json" });
    expect(
      filterAllowedHeaders([
        ["Content-Type", "text/plain"],
        ["X-API-Key", apiKey],
      ]),
    ).toEqual({ "content-type": "text/plain" });

    // Record using Fetch Headers + URLSearchParams/form with bare key=..., then replay with plain objects/no key.
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    await rec.execute(
      {
        tool: "fetch",
        input: {
          url: "https://api.example.test/search?q=hello&key=" + bareQueryKey,
          init: { headers: hInst },
          params: new URLSearchParams("key=" + bareQueryKey + "&q=hello"),
          form: "key=" + bareQueryKey + "&q=hello",
        },
      },
      () => ({
        status: 200,
        headers: new Headers([
          ["Content-Type", "application/json"],
          ["Set-Cookie", cookieVal],
        ]),
        body: { ok: true },
        latency_ms: 5,
      }),
    );

    const disk = readFileSync(cassettePath, "utf8");
    expect(disk).not.toContain(authToken);
    expect(disk).not.toContain(apiKey);
    expect(disk).not.toContain(bareQueryKey);
    expect(disk).not.toContain(cookieVal);

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    const hit = await rep.execute({
      tool: "fetch",
      input: {
        url: "https://api.example.test/search?q=hello",
        init: { headers: hTuples },
        params: new URLSearchParams("q=hello"),
        form: "q=hello",
      },
    });
    expect(hit.body).toEqual({ ok: true });
    expect(hit.headers).toEqual({ "content-type": "application/json" });

    // Mode off normalizes Fetch Headers response shape without touching disk.
    const off = createVcrCassette({ path: join(dir, "never.jsonl"), mode: "off" });
    const offResp = await off.execute({ tool: "fetch", input: { headers: hInst } }, () => ({
      status: 200,
      headers: [["X-Custom", "kept"]],
      body: "ok",
      latency_ms: 1,
    }));
    expect(offResp.headers).toEqual({ "X-Custom": "kept" });
  });

  test("preserves >2^53 JSON integers and BigInt values losslessly, rejects calendar-overflow accept_datetime, and merges disk-authoritatively under lock", async () => {
    const dir = makeTemp("bigint-and-merge");
    const cassettePath = join(dir, "large-ints.jsonl");

    // Distinct >2^53 integers AND high-precision decimals in JSON string bodies must keep distinct keys and canonicalize key order.
    const kBig1 = computeVcrKey({ tool: "rpc", input: { body: '{"id":9007199254740993,"b":1}' } });
    const kBig2 = computeVcrKey({ tool: "rpc", input: { body: '{"id":9007199254740992,"b":1}' } });
    const kBig1Reordered = computeVcrKey({ tool: "rpc", input: { body: '{"b":1,"id":9007199254740993}' } });
    expect(kBig1.request_sha256).not.toBe(kBig2.request_sha256);
    expect(kBig1.request_sha256).toBe(kBig1Reordered.request_sha256);

    const kDec1 = computeVcrKey({ tool: "rpc", input: { body: '{"amount":1.00000000000000001}' } });
    const kDec2 = computeVcrKey({ tool: "rpc", input: { body: '{"amount":1.00000000000000002}' } });
    expect(kDec1.request_sha256).not.toBe(kDec2.request_sha256);

    // Relative & scheme-relative URLs and custom *Headers tuple containers (extraHeaders/default_headers)
    // must scrub credentials completely while keeping non-header count objects and empty arrays intact.
    const relSecret = "synthetic-relative-url-secret";
    const tupleSecret = "synthetic-extra-headers-tuple-secret";
    const netPathSecret = "synthetic-scheme-relative-userinfo-secret";
    const relPath = join(dir, "rel-url.jsonl");
    const relRec = createVcrCassette({ path: relPath, mode: "record" });
    await relRec.execute(
      {
        tool: "fetch",
        input: {
          next: "/v1/results?api_key=" + relSecret + "&page=2#frag",
          redirect: "//bot:" + netPathSecret + "@cdn.example.test/v1?api_key=" + relSecret + "&page=4",
          extraHeaders: [["Authorization", "Bearer " + tupleSecret], ["Accept", "application/json"]],
          default_headers: [["X-API-Key", tupleSecret]],
          num_headers: { KeepCase: 1 },
          headers: [],
        },
      },
      () => ({
        status: 200,
        headers: {},
        body: {
          next: "/v1/results?key=" + relSecret + "&page=3",
          mirror: "//user:" + netPathSecret + "@cdn.example.test/data",
        },
        latency_ms: 2,
      }),
    );
    const relDisk = readFileSync(relPath, "utf8");
    expect(relDisk).not.toContain(relSecret);
    expect(relDisk).not.toContain(tupleSecret);
    expect(relDisk).not.toContain(netPathSecret);
    expect(relDisk).toContain("/v1/results?page=2#frag");
    expect(relDisk).toContain("/v1/results?page=3");
    expect(relDisk).toContain("//cdn.example.test/v1?page=4");
    expect(relDisk).toContain("//cdn.example.test/data");
    expect(relDisk).toContain('"KeepCase":1');
    expect(relDisk).toContain('"headers":[]');

    // BigInt input values must hash deterministically without throwing JSON.stringify TypeError.
    const kBi1 = computeVcrKey({ tool: "rpc", input: { snowflake: 9007199254740993n } });
    const kBi2 = computeVcrKey({ tool: "rpc", input: { snowflake: 9007199254740992n } });
    expect(kBi1.request_sha256).not.toBe(kBi2.request_sha256);

    // Calendar-overflow accept_datetime must fail closed.
    expect(() => computeVcrKey({ tool: "rpc", input: {}, accept_datetime: "2026-02-31T00:00:00Z" })).toThrow(/invalid accept_datetime/);
    expect(() => computeVcrKey({ tool: "rpc", input: {}, accept_datetime: "2026-02-29T00:00:00Z" })).toThrow(/invalid accept_datetime/);

    // Secret-bearing JSON string response body strips secrets while preserving exact >2^53 integer lexemes verbatim.
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    await rec.execute(
      { tool: "rpc", input: { snowflake: 9007199254740993n, body: '{"id":9007199254740993}' } },
      () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: '{"id":9007199254740993,"neg":-9007199254740993,"access_token":"synthetic-bigint-secret"}',
        latency_ms: 4,
      }),
    );
    const diskText = readFileSync(cassettePath, "utf8");
    expect(diskText).toContain("9007199254740993");
    expect(diskText).toContain("-9007199254740993");
    expect(diskText).not.toContain("synthetic-bigint-secret");

    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    const replayed = await rep.execute({
      tool: "rpc",
      input: { snowflake: 9007199254740993n, body: '{"id":9007199254740993}' },
    });
    expect(replayed.body).toBe('{"id":9007199254740993,"neg":-9007199254740993}');

    // Disk-authoritative merge under lock: stale recorder B writing sibling k2 must NOT clobber recorder A's update to k1.
    const mergePath = join(dir, "merge-auth.jsonl");
    const seed = createVcrCassette({ path: mergePath, mode: "record" });
    await seed.execute({ tool: "kv", input: { k: "k1" } }, () => ({ status: 200, headers: {}, body: "v1", latency_ms: 1 }));

    const recA = createVcrCassette({ path: mergePath, mode: "record" });
    const recB = createVcrCassette({ path: mergePath, mode: "record" });
    // recA updates k1 -> v2 on disk.
    await recA.execute({ tool: "kv", input: { k: "k1" } }, () => ({ status: 200, headers: {}, body: "v2", latency_ms: 1 }));
    // recB still had k1 -> v1 in memory when it records sibling k2 -> v3.
    await recB.execute({ tool: "kv", input: { k: "k2" } }, () => ({ status: 200, headers: {}, body: "v3", latency_ms: 1 }));

    const verify = createVcrCassette({ path: mergePath, mode: "replay" });
    expect((await verify.execute({ tool: "kv", input: { k: "k1" } })).body).toBe("v2");
    expect((await verify.execute({ tool: "kv", input: { k: "k2" } })).body).toBe("v3");

    // Deeply nested (>512 levels) valid JSON strings must still undergo structured credential scrubbing
    // (never silently falling back to raw non-JSON text) and preserve >2^53 integers.
    const deepSecret = "synthetic-deep-json-secret";
    const deepJson =
      '{"id":9007199254740993,"access_token":"' +
      deepSecret +
      '","nest":' +
      "[".repeat(600) +
      "1" +
      "]".repeat(600) +
      "}";
    const deepPath = join(dir, "deep.jsonl");
    const deepRec = createVcrCassette({ path: deepPath, mode: "record" });
    await deepRec.execute(
      { tool: "rpc", input: { body: deepJson } },
      () => ({ status: 200, headers: {}, body: deepJson, latency_ms: 2 }),
    );
    const deepDisk = readFileSync(deepPath, "utf8");
    expect(deepDisk).not.toContain(deepSecret);
    expect(deepDisk).toContain("9007199254740993");

    // Pathologically deep JSON hitting RangeError must fail closed rather than writing an un-scrubbed secret.
    const hugeSecret = "synthetic-stack-overflow-secret";
    const hugeJson =
      '{"access_token":"' + hugeSecret + '","nest":' + "[".repeat(15_000) + "1" + "]".repeat(15_000) + "}";
    const hugePath = join(dir, "huge.jsonl");
    const hugeRec = createVcrCassette({ path: hugePath, mode: "record" });
    await expect(
      hugeRec.execute(
        { tool: "rpc", input: { body: hugeJson } },
        () => ({ status: 200, headers: {}, body: "ok", latency_ms: 1 }),
      ),
    ).rejects.toThrow(RangeError);
    expect(existsSync(hugePath)).toBe(false);
  });

  test("preserves non-HTTP *headers payload fields without lowercasing or reshaping, and scrubs rawHeaders and HAR header arrays", async () => {
    const dir = makeTemp("headers-scope-raw-har");
    const cassettePath = join(dir, "scope-raw-har.jsonl");

    // 1(d): Non-HTTP JSON payload keys ending in headers must NOT be lowercased or converted from tuple arrays to objects.
    const tablePayload = {
      columnHeaders: { DisplayName: "Total", CreatedAt: "Date" },
      table_headers: [
        ["ColumnA", "string"],
        ["ColumnB", "integer"],
      ],
      sectionHeaders: [{ name: "Intro", value: "Overview" }],
      csv_headers: { RowId: 1, SortOrder: "ASC" },
      // Even a response body with a literal "headers" key must preserve object casing and 2-tuple array shape when scrubbed.
      headers: [
        ["ColOne", "text"],
        ["ColTwo", "number"],
      ],
    };
    const scrubbedBody = scrubSecrets(tablePayload) as Record<string, unknown>;
    expect(scrubbedBody.columnHeaders).toEqual({ CreatedAt: "Date", DisplayName: "Total" });
    expect(scrubbedBody.table_headers).toEqual([
      ["ColumnA", "string"],
      ["ColumnB", "integer"],
    ]);
    expect(scrubbedBody.sectionHeaders).toEqual([{ name: "Intro", value: "Overview" }]);
    expect(scrubbedBody.csv_headers).toEqual({ RowId: 1, SortOrder: "ASC" });
    expect(scrubbedBody.headers).toEqual([
      ["ColOne", "text"],
      ["ColTwo", "number"],
    ]);

    // Non-HTTP *headers keys inside a JSON-string response body stay verbatim (unchanged).
    const cleanJsonTable = '{"columnHeaders":{"DisplayName":"Total"},"table_headers":[["ColA","str"]]}';
    expect(scrubSecrets(cleanJsonTable)).toBe(cleanJsonTable);

    // Non-HTTP *headers keys in requests also keep their casing and array shape.
    const normReq = normalizeVcrRequest({
      columnHeaders: { DisplayName: "Total" },
      table_headers: [["ColA", "str"]],
      headers: { "Content-Type": "application/json", Authorization: "Bearer synth-req-hdr-tok" },
    }) as Record<string, unknown>;
    expect(normReq.columnHeaders).toEqual({ DisplayName: "Total" });
    expect(normReq.table_headers).toEqual([["ColA", "str"]]);
    expect(normReq.headers).toEqual({ "content-type": "application/json" });

    // 1(e): rawHeaders (flat alternating string pairs) and HAR { name, value }[] arrays scrub secrets everywhere.
    const rawAuthSecret = "synth-raw-headers-auth-001";
    const rawCookieSecret = "synth-raw-headers-cookie-002";
    const rawUrlSecret = "synth-raw-headers-url-003";
    const harAuthSecret = "synth-har-headers-auth-004";
    const harKeySecret = "synth-har-headers-key-005";
    const harUrlSecret = "synth-har-headers-url-006";

    // Pure HAR { name, value }[] under headers canonicalizes identically to plain object / Fetch Headers / tuples.
    const kHar = computeVcrKey({
      tool: "fetch",
      input: {
        url: "https://api.example.test/v1",
        headers: [
          { name: "Authorization", value: "Bearer " + harAuthSecret },
          { name: "Content-Type", value: "application/json" },
        ],
      },
    });
    const kPlain = computeVcrKey({
      tool: "fetch",
      input: { url: "https://api.example.test/v1", headers: { "content-type": "application/json" } },
    });
    expect(kHar.request_sha256).toBe(kPlain.request_sha256);

    // Node rawHeaders pairs in request canonicalize identically with or without secrets.
    const kRawKeyed = computeVcrKey({
      tool: "node.http",
      input: {
        rawHeaders: [
          "Authorization",
          "Bearer " + rawAuthSecret,
          "Content-Type",
          "application/json",
          "X-API-Key",
          rawCookieSecret,
        ],
      },
    });
    const kRawClean = computeVcrKey({
      tool: "node.http",
      input: { rawHeaders: ["content-type", "application/json"] },
    });
    expect(kRawKeyed.request_sha256).toBe(kRawClean.request_sha256);

    // filterAllowedHeaders handles BOTH rawHeaders string pairs and HAR { name, value }[] arrays.
    expect(
      filterAllowedHeaders([
        "Content-Type",
        "application/json",
        "Set-Cookie",
        "sid=" + rawCookieSecret,
        "Authorization",
        "Bearer " + rawAuthSecret,
        "X-Request-Id",
        "req-raw-1",
      ]),
    ).toEqual({ "content-type": "application/json", "x-request-id": "req-raw-1" });
    expect(
      filterAllowedHeaders([
        { name: "Content-Type", value: "text/plain" },
        { name: "X-API-Key", value: harKeySecret },
        { name: "Set-Cookie", value: "sid=" + rawCookieSecret },
        { name: "ETag", value: '"v1"' },
      ]),
    ).toEqual({ "content-type": "text/plain", etag: '"v1"' });

    // Record & replay with non-HTTP *headers, rawHeaders, HAR headers (with comment), and JSON-string HAR response.
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    const recorded = await rec.execute(
      {
        tool: "http.inspect",
        input: {
          rawHeaders: [
            "Authorization",
            "Bearer " + rawAuthSecret,
            "Host",
            "api.example.test",
            "Set-Cookie",
            "sid=" + rawCookieSecret,
          ],
          requestHeaders: [
            { name: "X-API-Key", value: harKeySecret, comment: "drop me" },
            { name: "Accept", value: "application/json", comment: "keep me" },
          ],
          columnHeaders: { DisplayName: "Amount" },
        },
      },
      () => ({
        status: 200,
        headers: [
          { name: "Content-Type", value: "application/json" },
          { name: "Set-Cookie", value: "sid=" + rawCookieSecret },
        ],
        body: {
          columnHeaders: { DisplayName: "Amount", CreatedAt: "2026-12-07" },
          table_headers: [["ColA", "string"]],
          rawHeaders: [
            "Set-Cookie",
            "sid=" + rawCookieSecret,
            "Content-Type",
            "application/json",
            "Location",
            "https://example.test/next?api_key=" + rawUrlSecret + "&page=2",
          ],
          responseHeaders: [
            { name: "Authorization", value: "Bearer " + harAuthSecret },
            { name: "Referer", value: "https://example.test/ref?token=" + harUrlSecret + "&q=1" },
          ],
          nestedHarString: JSON.stringify({
            headers: [
              { name: "X-API-Key", value: harKeySecret },
              { name: "Content-Type", value: "text/plain" },
            ],
          }),
        },
        latency_ms: 6,
      }),
    );

    const disk = readFileSync(cassettePath, "utf8");
    for (const secret of [rawAuthSecret, rawCookieSecret, rawUrlSecret, harAuthSecret, harKeySecret, harUrlSecret]) {
      expect(disk).not.toContain(secret);
    }
    const recBody = recorded.body as Record<string, unknown>;
    expect(recBody.columnHeaders).toEqual({ CreatedAt: "2026-12-07", DisplayName: "Amount" });
    expect(recBody.table_headers).toEqual([["ColA", "string"]]);
    expect(recBody.rawHeaders).toEqual([
      "Content-Type",
      "application/json",
      "Location",
      "https://example.test/next?page=2",
    ]);
    expect(recBody.responseHeaders).toEqual([
      { name: "Referer", value: "https://example.test/ref?q=1" },
    ]);
    expect(recBody.nestedHarString).toBe('{"headers":[{"name":"Content-Type","value":"text/plain"}]}');

    // Replay without any secrets hits the recorded entry cleanly.
    const rep = createVcrCassette({ path: cassettePath, mode: "replay" });
    const replayed = await rep.execute({
      tool: "http.inspect",
      input: {
        rawHeaders: ["host", "api.example.test"],
        requestHeaders: [{ name: "Accept", value: "application/json", comment: "keep me" }],
        columnHeaders: { DisplayName: "Amount" },
      },
    });
    expect(replayed).toEqual(recorded);
  });

  test("URLSearchParams scrubs bare key via isSensitiveQueryParam while plain object key fields stay intact", () => {
    expect(isSensitiveQueryParam("key")).toBe(true);
    expect(isSensitiveKey("key")).toBe(false);

    const secretQueryKey = "synth-urlsp-key-777";
    const nestedUrlSecret = "synth-urlsp-nested-888";
    const scrubbedParams = scrubSecrets<unknown>(
      new URLSearchParams(
        "key=" +
          secretQueryKey +
          "&q=hello&page_token=pt-42&next=" +
          encodeURIComponent("https://example.test/cb?api_key=" + nestedUrlSecret + "&ok=1"),
      ),
    ) as string;
    expect(scrubbedParams).not.toContain(secretQueryKey);
    expect(scrubbedParams).not.toContain(nestedUrlSecret);
    expect(scrubbedParams).toContain("q=hello");
    expect(scrubbedParams).toContain("page_token=pt-42");
    expect(scrubbedParams).toContain("ok%3D1");

    // Plain JSON object key named "key" is preserved (not stripped by isSensitiveKey).
    const plainObj = scrubSecrets({ key: "benign-cache-key", q: "hello" }) as Record<string, unknown>;
    expect(plainObj).toEqual({ key: "benign-cache-key", q: "hello" });

    // Keyed vs keyless URLSearchParams hash identically in computeVcrKey.
    const kWithKey = computeVcrKey({
      tool: "search",
      input: { params: new URLSearchParams("q=hello&key=" + secretQueryKey), key: "benign-object-key" },
    });
    const kWithoutKey = computeVcrKey({
      tool: "search",
      input: { params: new URLSearchParams("q=hello"), key: "benign-object-key" },
    });
    expect(kWithKey.request_sha256).toBe(kWithoutKey.request_sha256);
    expect((kWithKey.normalized_request as Record<string, unknown>).key).toBe("benign-object-key");
  });

  test("scrubs sensitive tuple/HAR entries under non-allowlisted *Headers keys, flat pairs under ordinary headers, and extended HAR headers", async () => {
    const dir = makeTemp("headers-edge-scrub");
    const cassettePath = join(dir, "edge.jsonl");

    // 1. Non-allowlisted *Headers keys still scrub sensitive tuples & HAR objects without reshaping non-sensitive arrays.
    const sentTok = "synth-sent-auth-901";
    const cachedCookie = "synth-cached-cookie-902";
    const nonAllowPayload = {
      sentHeaders: [
        ["Authorization", "Bearer " + sentTok],
        ["X-Trace", "trace-1"],
      ],
      cachedHeaders: [
        { name: "Cookie", value: "sid=" + cachedCookie, _ext: "keep-no-leak" },
        { name: "ETag", value: '"v2"', _ext: "meta" },
      ],
      table_headers: [
        ["ColA", "str"],
        ["ColB", "int"],
      ],
    };
    const scrubbedNonAllow = scrubSecrets(nonAllowPayload) as Record<string, unknown>;
    expect(JSON.stringify(scrubbedNonAllow)).not.toContain(sentTok);
    expect(JSON.stringify(scrubbedNonAllow)).not.toContain(cachedCookie);
    expect(scrubbedNonAllow.sentHeaders).toEqual([["X-Trace", "trace-1"]]);
    expect(scrubbedNonAllow.cachedHeaders).toEqual([{ _ext: "meta", name: "ETag", value: '"v2"' }]);
    expect(scrubbedNonAllow.table_headers).toEqual([
      ["ColA", "str"],
      ["ColB", "int"],
    ]);

    const normNonAllow = normalizeVcrRequest(nonAllowPayload) as Record<string, unknown>;
    expect(JSON.stringify(normNonAllow)).not.toContain(sentTok);
    expect(JSON.stringify(normNonAllow)).not.toContain(cachedCookie);
    expect(normNonAllow.sentHeaders).toEqual([["X-Trace", "trace-1"]]);
    expect(normNonAllow.cachedHeaders).toEqual([{ _ext: "meta", name: "ETag", value: '"v2"' }]);
    expect(normNonAllow.table_headers).toEqual([
      ["ColA", "str"],
      ["ColB", "int"],
    ]);

    // 2. Flat alternating string arrays under ordinary "headers" key scrub credentials in both requests and responses.
    const flatAuth = "synth-flat-headers-auth-903";
    const flatKey = "synth-flat-headers-key-904";
    const flatReqKey = computeVcrKey({
      tool: "http.flat",
      input: {
        headers: ["Authorization", "Bearer " + flatAuth, "Content-Type", "application/json", "X-API-Key", flatKey],
      },
    });
    const plainReqKey = computeVcrKey({
      tool: "http.flat",
      input: { headers: { "content-type": "application/json" } },
    });
    expect(flatReqKey.request_sha256).toBe(plainReqKey.request_sha256);
    expect(JSON.stringify(flatReqKey.normalized_request)).not.toContain(flatAuth);
    expect(JSON.stringify(flatReqKey.normalized_request)).not.toContain(flatKey);

    const scrubbedFlatBody = scrubSecrets({
      headers: ["Authorization", "Bearer " + flatAuth, "Content-Type", "application/json"],
    }) as Record<string, unknown>;
    expect(JSON.stringify(scrubbedFlatBody)).not.toContain(flatAuth);
    expect(scrubbedFlatBody.headers).toEqual(["Content-Type", "application/json"]);

    // Odd-length flat string arrays under ordinary headers still strip leading sensitive pairs.
    const oddFlatNorm = normalizeVcrRequest({
      headers: ["Authorization", "Bearer " + flatAuth, "dangling"],
    }) as Record<string, unknown>;
    expect(JSON.stringify(oddFlatNorm)).not.toContain(flatAuth);
    expect(oddFlatNorm.headers).toEqual(["dangling"]);

    // 3. Extended HAR header objects with custom extension fields scrub sensitive names while keeping metadata on safe headers.
    const extHarSecret = "synth-ext-har-auth-905";
    const extHarInput = {
      headers: [
        { name: "Authorization", value: "Bearer " + extHarSecret, _source: "client" },
        { name: "Accept", value: "application/json", _source: "client" },
      ],
    };
    const scrubbedExtHar = scrubSecrets(extHarInput) as Record<string, unknown>;
    expect(JSON.stringify(scrubbedExtHar)).not.toContain(extHarSecret);
    expect(scrubbedExtHar.headers).toEqual([{ _source: "client", name: "Accept", value: "application/json" }]);

    const normExtHar = normalizeVcrRequest(extHarInput) as Record<string, unknown>;
    expect(JSON.stringify(normExtHar)).not.toContain(extHarSecret);
    expect(normExtHar.headers).toEqual([{ _source: "client", name: "Accept", value: "application/json" }]);

    expect(
      filterAllowedHeaders([
        { name: "Authorization", value: "Bearer " + extHarSecret, _source: "client" } as unknown as {
          name: string;
          value: string;
        },
        { name: "Content-Type", value: "application/json", _source: "server" } as unknown as {
          name: string;
          value: string;
        },
      ]),
    ).toEqual({ "content-type": "application/json" });

    // End-to-end record verifies none of the secrets reach disk in normalized_request or response.body.
    const rec = createVcrCassette({ path: cassettePath, mode: "record" });
    await rec.execute(
      {
        tool: "http.edge",
        input: {
          headers: ["Authorization", "Bearer " + flatAuth, "Accept", "application/json"],
          sentHeaders: [["Cookie", "sid=" + cachedCookie]],
          requestHeaders: [
            { name: "X-API-Key", value: extHarSecret, _custom: "meta" },
            { name: "Accept", value: "application/json", _custom: "ok" },
          ],
        },
      },
      () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: {
          headers: ["Authorization", "Bearer " + flatAuth, "Content-Type", "application/json"],
          responseHeaders: [
            { name: "Authorization", value: "Bearer " + extHarSecret, _trace: "1" },
            { name: "Content-Type", value: "application/json", _trace: "2" },
          ],
        },
        latency_ms: 2,
      }),
    );
    const disk = readFileSync(cassettePath, "utf8");
    for (const secret of [sentTok, cachedCookie, flatAuth, flatKey, extHarSecret]) {
      expect(disk).not.toContain(secret);
    }

    // 4. Complete HTTP header lines inside headers[] must NOT be misparsed as flat name/value pairs.
    const lineSecret = "synth-header-line-secret-906";
    const lineCookieSecret = "synth-header-line-cookie-907";
    const headerLinesInput = {
      headers: [
        "Authorization: Bearer " + lineSecret,
        "Accept: application/json",
        "Cookie: sid=" + lineCookieSecret,
      ],
    };
    const scrubbedLines = scrubSecrets(headerLinesInput) as Record<string, unknown>;
    expect(JSON.stringify(scrubbedLines)).not.toContain(lineSecret);
    expect(JSON.stringify(scrubbedLines)).not.toContain(lineCookieSecret);
    expect(scrubbedLines.headers).toEqual([
      "Authorization: [REDACTED]",
      "Accept: application/json",
      "Cookie: [REDACTED]",
    ]);
    const normLines = normalizeVcrRequest(headerLinesInput) as Record<string, unknown>;
    expect(JSON.stringify(normLines)).not.toContain(lineSecret);
    expect(JSON.stringify(normLines)).not.toContain(lineCookieSecret);
    expect(normLines.headers).toEqual([
      "Authorization: [REDACTED]",
      "Accept: application/json",
      "Cookie: [REDACTED]",
    ]);

    // 5. A structured item inside rawHeaders must NOT disable pair scrubbing for intact pairs in the same array.
    const rawMixedOpaque = "synth-raw-mixed-opaque-908";
    const rawMixedTuple = "synth-raw-mixed-tuple-909";
    const rawMixedCookie = "synth-raw-mixed-cookie-910";
    const mixedRawInput = {
      rawHeaders: [
        { meta: 1 },
        "Authorization",
        rawMixedOpaque,
        "Content-Type",
        "application/json",
        ["X-API-Key", rawMixedTuple],
        "Cookie",
        "sid=" + rawMixedCookie,
      ],
    };
    const scrubbedMixedRaw = scrubSecrets(mixedRawInput) as Record<string, unknown>;
    expect(JSON.stringify(scrubbedMixedRaw)).not.toContain(rawMixedOpaque);
    expect(JSON.stringify(scrubbedMixedRaw)).not.toContain(rawMixedTuple);
    expect(JSON.stringify(scrubbedMixedRaw)).not.toContain(rawMixedCookie);
    expect(scrubbedMixedRaw.rawHeaders).toEqual([{ meta: 1 }, "Content-Type", "application/json"]);

    const normMixedRaw = normalizeVcrRequest(mixedRawInput) as Record<string, unknown>;
    expect(JSON.stringify(normMixedRaw)).not.toContain(rawMixedOpaque);
    expect(JSON.stringify(normMixedRaw)).not.toContain(rawMixedTuple);
    expect(JSON.stringify(normMixedRaw)).not.toContain(rawMixedCookie);
    expect(normMixedRaw.rawHeaders).toEqual([{ meta: 1 }, "Content-Type", "application/json"]);
  });
});
