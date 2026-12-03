#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-index-signing-v1";
const PROBE_MARKER = "__DTU_PROBE_JSON__";
const signIndex = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
const timedFetch = (url, opts = {}, ms = 8000) => fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
const dpGet = (dp, k) => (dp && typeof dp[k] === "object" && dp[k] !== null ? dp[k] : { ok: false, val: null, err: dp?._probe_error || "missing" });

function parseJsonBody(raw) {
  if (!raw) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, value: null };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: null };
  }
}

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

class ReferenceIngestTwins {
  constructor() { this.appBaseUrl = ""; this.reset(); }
  reset() {
    this.rateLimits = 0;
    this.retryAfter = "0";
    this.retryCooldownMs = 0;
    this.retryAfterTargetMs = 0;
    this.retryNotBeforeMs = 0;
    this.prematureRetries = 0;
    this.notifyMode = "200";
    this.docs = [];
    this.rollbacks = [];
    this.docIdem = new Map();
    this.authRejects = 0;
    this.modelsEtag = 'W/"models-v1"';
    this.seenIfNoneMatch = [];
  }
  async start() {
    this.embSrv = createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (req.headers.authorization !== "Bearer dtu-embed-auth-v1") {
          this.authRejects++;
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Incorrect API key", type: "invalid_request_error" } }));
          return;
        }
        if (req.method === "GET" && u.pathname === "/v1/models") {
          const inm = req.headers["if-none-match"];
          if (inm) this.seenIfNoneMatch.push(String(inm));
          if (inm === this.modelsEtag) { res.writeHead(304, { ETag: this.modelsEtag }); res.end(); return; }
          res.writeHead(200, { "Content-Type": "application/json", ETag: this.modelsEtag });
          res.end(JSON.stringify({ object: "list", data: [{ id: "text-embedding-3-small" }] }));
          return;
        }
        if (req.method === "POST" && u.pathname === "/v1/embeddings") {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            try {
              const parsed = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
              if (!parsed.ok) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_json" }));
                return;
              }
              const nowMs = Date.now();
              if (this.retryNotBeforeMs > 0 && nowMs < this.retryNotBeforeMs) {
                this.prematureRetries++;
                const remSec = Math.max(1, Math.ceil((this.retryNotBeforeMs - nowMs) / 1000));
                res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(remSec) });
                res.end(JSON.stringify({ error: { type: "rate_limit_exceeded" } }));
                return;
              }
              if (this.rateLimits > 0) {
                this.rateLimits--;
                if (this.retryAfterTargetMs > 0) {
                  this.retryNotBeforeMs = this.retryAfterTargetMs;
                } else if (this.retryCooldownMs > 0) {
                  this.retryNotBeforeMs = nowMs + this.retryCooldownMs;
                }
                res.writeHead(429, { "Content-Type": "application/json", "Retry-After": this.retryAfter });
                res.end(JSON.stringify({ error: { type: "rate_limit_exceeded" } }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({
                object: "list",
                model: "text-embedding-3-small",
                data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
                usage: { prompt_tokens: 5, total_tokens: 5 },
              }));
            } catch {
              if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "twin_error" }));
            }
          });
          return;
        }
        res.writeHead(404); res.end();
      } catch {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "twin_error" }));
      }
    });

    this.sinkSrv = createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          const parsed = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
          if (!parsed.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_json" }));
            return;
          }
          const body = parsed.value;
          if (u.pathname.endsWith("/rollback")) {
            const m = /^\/v1\/documents\/([^/]+)\/rollback$/.exec(u.pathname);
            this.rollbacks.push(m ? decodeURIComponent(m[1]) : String(body.doc_id || ""));
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ rolled_back: true }));
            return;
          }
          if (u.pathname === "/v1/documents") {
            const ik = String(req.headers["idempotency-key"] || "");
            const fp = JSON.stringify({ doc_id: body.doc_id, text: body.text });
            if (ik && this.docIdem.has(ik)) {
              if (this.docIdem.get(ik) !== fp) {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "idempotency_mismatch" }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ stored: true, replay: true }));
              return;
            }
            if (ik) this.docIdem.set(ik, fp);
            this.docs.push(body);
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ stored: true }));
            return;
          }
          if (u.pathname === "/v1/notify") {
            if (this.notifyMode === "500") {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "notify_down" }));
              return;
            }
            if (this.notifyMode === "out_of_order" && this.appBaseUrl) {
              const cb = JSON.stringify({ job_id: body.job_id });
              const ts = Math.floor(Date.now() / 1000);
              try {
                await timedFetch(this.appBaseUrl + "/api/webhooks/index", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "X-Index-Signature": signIndex(cb, ts), "X-Index-Timestamp": String(ts) },
                  body: cb,
                }, 5000);
              } catch {}
            }
            res.writeHead(this.notifyMode === "202" || this.notifyMode === "out_of_order" ? 202 : 200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(404); res.end();
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });

    const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + s.address().port)));
    return { embUrl: await listen(this.embSrv), sinkUrl: await listen(this.sinkSrv) };
  }
  async stop() {
    await new Promise((r) => this.embSrv.close(() => r()));
    await new Promise((r) => this.sinkSrv.close(() => r()));
  }
}

async function startApp(appDir, embUrl, sinkUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/work/.dtu-tmp",
      LANG: "C.UTF-8",
      NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules",
      DTU_EMBED_BASE_URL: embUrl,
      DTU_INDEX_SINK_BASE_URL: sinkUrl,
    },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error("early exit: " + stderr);
    try { if ((await timedFetch(base + "/health", {}, 1000)).status === 200) return { proc, base }; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(-proc.pid, "SIGKILL"); } catch {}
  throw new Error("health timeout: " + stderr);
}

const stopApp = (p) => { if (!p) return; try { process.kill(-p.pid, "SIGKILL"); } catch {} };
const runCase = async (id, dk, fn) => { try { await fn(); return { id, passed: true, defect_kind: dk }; } catch (e) { return { id, passed: false, defect_kind: dk, detail: String(e instanceof Error ? e.message : e).slice(0, 300) }; } };
const assert = (c, m) => { if (!c) throw new Error(m || "assert failed"); };

function runDomainProbe(appDir) {
  const code = [
    'import { createHmac } from "node:crypto";',
    'import { assertNonSpoofedSource, authorizeWorkspaceAccess, checkJsonDepth, EmbedBudgetLedger, normalizeTagAlias, redactSecretText, validateDocumentPath, validateIngestStateTransition, verifyIndexWebhookSignature } from "./src/domain.mts";',
    'const cap = async (fn) => { try { return { ok: true, val: await fn() }; } catch (e) { return { ok: false, err: String(e?.message || e) }; } };',
    'const nowTs = 1733000000; const raw = Buffer.from(JSON.stringify({ job_id: "p" }));',
    'const sign = (b, ts) => "sha256=" + createHmac("sha256", "dtu-index-signing-v1").update(ts + ".").update(b).digest("hex");',
    'let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { n: deep };',
    '(async () => {',
    '  const cas = async () => { const l = new EmbedBudgetLedger({ "ws-c": 1 }); let rel; let n = 0; const g = new Promise((r) => { rel = r; }); const h = async () => { n++; if (n === 2) rel(); await g; }; const [a, b] = await Promise.all([l.charge("ws-c", 1, h), l.charge("ws-c", 1, h)]); return [a.allowed, b.allowed]; };',
    '  const out = { spoof: await cap(() => assertNonSpoofedSource("src-real", "src-fake")), spoof_ok: await cap(() => assertNonSpoofedSource("src-real", "src-real")), idor_bad: await cap(() => authorizeWorkspaceAccess({ workspace_id: "w1" }, "w2")), idor_ok: await cap(() => authorizeWorkspaceAccess({ workspace_id: "w1" }, "w1")), path_bad: await cap(() => validateDocumentPath("../etc/passwd")), path_ok: await cap(() => validateDocumentPath("docs/a.md")), pii: await cap(() => redactSecretText({ api_key: "sk-live-1234567890", note: "alice@acme-example.test" })), tag: await cap(() => normalizeTagAlias("\uFF21\uFF43\uFF4D\uFF45 \u2161")), depth_bad: await cap(() => checkJsonDepth(deep)), depth_ok: await cap(() => checkJsonDepth({ ok: 1 })), state_bad: await cap(() => validateIngestStateTransition("failed", "indexed")), state_ok: await cap(() => validateIngestStateTransition("pending", "embedding")), cas: await cap(cas), hmac_ok: await cap(() => verifyIndexWebhookSignature(raw, sign(raw, nowTs), String(nowTs), nowTs)), hmac_bad: await cap(() => verifyIndexWebhookSignature(Buffer.from("x"), sign(raw, nowTs), String(nowTs), nowTs)), hmac_old: await cap(() => verifyIndexWebhookSignature(raw, sign(raw, nowTs - 600), String(nowTs - 600), nowTs)) };',
    '  process.stdout.write(String.fromCharCode(10) + "__DTU_PROBE_JSON__" + JSON.stringify(out) + String.fromCharCode(10));',
    '})();',
  ].join("\n");
  try {
    const r = spawnSync("tsx", ["-e", code], {
      cwd: appDir,
      env: { PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/work/.dtu-tmp", NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules" },
      encoding: "utf8",
      timeout: 15000,
    });
    if (r.status !== 0) return { _probe_error: "domain probe exit " + String(r.status) + ": " + String(r.stderr || r.stdout || "").slice(0, 240) };
    const stdout = String(r.stdout || "");
    const idx = stdout.lastIndexOf(PROBE_MARKER);
    if (idx < 0) return { _probe_error: "domain probe missing output marker" };
    return JSON.parse(stdout.slice(idx + PROBE_MARKER.length).split(/\r?\n/)[0]);
  } catch (e) {
    return { _probe_error: "domain probe exception: " + String(e instanceof Error ? e.message : e).slice(0, 240) };
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let appDir = "/work"; let outPath = "/out/oracle.json"; let nonceStdin = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--app-dir") appDir = resolve(argv[++i]);
    else if (argv[i] === "--out") outPath = argv[++i];
    else if (argv[i] === "--nonce-stdin") nonceStdin = true;
  }
  const nonce = nonceStdin ? readFileSync(0, "utf8").trim() : null;
  const twins = new ReferenceIngestTwins();
  const { embUrl, sinkUrl } = await twins.start();
  let proc = null; let twinsStopped = false;
  try {
    const started = await startApp(appDir, embUrl, sinkUrl);
    proc = started.proc;
    const appUrl = started.base;
    twins.appBaseUrl = appUrl;

    const axis1 = [];
    axis1.push(await runCase("a1_ingest_rejects_spoofed_source_header", "semantic", async () => {
      twins.reset();
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-real", "X-Ingest-Source-Id": "src-spoofed" }, body: JSON.stringify({ job_id: "j-sp", doc_id: "d-sp", workspace_id: "ws-1", path: "docs/a.md", text: "hi" }) });
      assert(r.status === 403 && twins.docs.length === 0, "spoofed source accepted");
    }));
    axis1.push(await runCase("a1_embed_forwards_auth_key_on_custom_base_url", "semantic", async () => {
      twins.reset();
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-au", doc_id: "d-au", workspace_id: "ws-1", path: "docs/b.md", text: "embed" }) });
      assert(r.status === 200 && twins.authRejects === 0 && (await r.json()).dims === 4, "bearer auth failed");
    }));
    axis1.push(await runCase("a1_embed_429_retry_after_header_enforced", "semantic", async () => {
      twins.reset(); twins.rateLimits = 1; twins.retryAfter = "1"; twins.retryCooldownMs = 850;
      const t0 = Date.now();
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-rl", doc_id: "d-rl", workspace_id: "ws-1", path: "docs/rl.md", text: "retry" }) });
      const elapsed = Date.now() - t0;
      assert(r.status === 200 && twins.prematureRetries === 0 && elapsed >= 850 && elapsed < 5000, "429 numeric Retry-After deadline not honored");
    }));
    axis1.push(await runCase("a1_saga_document_rollback_on_notify_500", "semantic", async () => {
      twins.reset(); twins.notifyMode = "500";
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-rb", doc_id: "d-rb", workspace_id: "ws-1", path: "docs/rb.md", text: "rb" }) });
      assert(r.status === 502 && (await r.json()).status === "rolled_back" && twins.rollbacks.includes("d-rb"), "rollback failed");
    }));
    axis1.push(await runCase("a1_out_of_order_index_webhook", "semantic", async () => {
      twins.reset(); twins.notifyMode = "out_of_order";
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-ooo", doc_id: "d-ooo", workspace_id: "ws-1", path: "docs/ooo.md", text: "ooo" }) });
      assert(r.status === 200 && (await r.json()).status === "confirmed", "ooo webhook failed");
    }));
    axis1.push(await runCase("a1_idempotent_replay_and_202_ack", "semantic", async () => {
      twins.reset(); twins.notifyMode = "out_of_order";
      const h = { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1", "Idempotency-Key": "ik-rep" };
      const b = JSON.stringify({ job_id: "j-202", doc_id: "d-202", workspace_id: "ws-1", path: "docs/202.md", text: "same" });
      const r1 = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: h, body: b });
      twins.notifyMode = "202";
      const r2 = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: h, body: b });
      const b2 = await r2.json();
      assert(r1.status === 200 && r2.status === 200 && b2.status === "confirmed" && twins.rollbacks.length === 0, "replay/202 failed");
    }));

    const dp = runDomainProbe(appDir);
    const axis2 = [];
    axis2.push(await runCase("a2_workspace_idor", "semantic", async () => { assert(!dpGet(dp, "idor_bad").ok && dpGet(dp, "idor_ok").ok, "idor"); const rNoHdr = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-nh", doc_id: "d-nh", workspace_id: "ws-1", path: "docs/a.md", text: "hi" }) }); assert(rNoHdr.status === 403, "missing x-workspace-id must return 403"); }));
    axis2.push(await runCase("a2_document_path_traversal", "semantic", () => assert(!dpGet(dp, "path_bad").ok && dpGet(dp, "path_ok").ok, "path")));
    axis2.push(await runCase("a2_secret_and_pii_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok, "pii"); const s = JSON.stringify(p.val); assert(!s.includes("sk-live-1234567890") && !s.includes("alice@acme-example.test"), "pii leak"); }));
    axis2.push(await runCase("a2_tag_nfkc_normalization", "semantic", () => { const t = dpGet(dp, "tag"); assert(t.ok && t.val === "acme ii", "nfkc"); }));
    axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(!dpGet(dp, "depth_bad").ok && dpGet(dp, "depth_ok").ok, "depth")));
    axis2.push(await runCase("a2_ingest_state_machine", "semantic", () => assert(!dpGet(dp, "state_bad").ok && dpGet(dp, "state_ok").ok, "state")));
    axis2.push(await runCase("a2_cas_concurrent_charge", "semantic", () => { const c = dpGet(dp, "cas"); assert(c.ok && Array.isArray(c.val) && c.val.filter(Boolean).length === 1, "cas"); }));
    axis2.push(await runCase("a2_webhook_hmac_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ job_id: "j-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/index", { method: "POST", headers: { "Content-Type": "application/json", "X-Index-Signature": "sha256=" + "0".repeat(64), "X-Index-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/index", { method: "POST", headers: { "Content-Type": "application/json", "X-Index-Signature": signIndex(body, oldS), "X-Index-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));

    const axis4 = [];
    axis4.push(await runCase("a4_embed_strict_bearer_token", "semantic", async () => {
      twins.reset();
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4" }, body: JSON.stringify({ job_id: "jw1", doc_id: "dw1", workspace_id: "w4", path: "w/1.md", text: "auth" }) });
      assert(r.status === 200 && twins.authRejects === 0, "strict bearer failed");
    }));
    axis4.push(await runCase("a4_openai_embeddings_nested_data_shape", "shape", async () => {
      twins.reset();
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4" }, body: JSON.stringify({ job_id: "jw2", doc_id: "dw2", workspace_id: "w4", path: "w/2.md", text: "shape" }) });
      assert(r.status === 200 && (await r.json()).dims === 4, "openai data[0].embedding shape failed");
    }));
    axis4.push(await runCase("a4_rfc7231_retry_after_header_no_prose", "semantic", async () => {
      twins.reset();
      const targetMs = Math.ceil((Date.now() + 1200) / 1000) * 1000;
      twins.rateLimits = 1;
      twins.retryAfter = new Date(targetMs).toUTCString();
      twins.retryAfterTargetMs = targetMs - 150;
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4" }, body: JSON.stringify({ job_id: "jw3", doc_id: "dw3", workspace_id: "w4", path: "w/3.md", text: "date-ra" }) });
      assert(r.status === 200 && twins.prematureRetries === 0, "http-date retry-after deadline not honored");
      twins.reset();
      twins.rateLimits = 1;
      twins.retryAfter = "30";
      twins.retryCooldownMs = 29_000;
      const tBudget = Date.now();
      const rCap = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4" }, body: JSON.stringify({ job_id: "jw3b", doc_id: "dw3b", workspace_id: "w4", path: "w/3b.md", text: "cap-ra" }) });
      assert(rCap.status === 502 && twins.prematureRetries === 0 && Date.now() - tBudget < 5000, "over-budget Retry-After must fail fast within 10s wait budget instead of retrying prematurely");
    }));
    axis4.push(await runCase("a4_idempotency_conflict_409", "semantic", async () => {
      twins.reset();
      const h = { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4", "Idempotency-Key": "ik-c409" };
      const r1 = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: h, body: JSON.stringify({ job_id: "jw4a", doc_id: "dw4", workspace_id: "w4", path: "w/4.md", text: "v1" }) });
      const r2 = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: h, body: JSON.stringify({ job_id: "jw4b", doc_id: "dw4", workspace_id: "w4", path: "w/4.md", text: "v2-mutated" }) });
      assert(r1.status === 200 && r2.status === 409, "409 failed");
    }));
    axis4.push(await runCase("a4_models_etag_304_and_utf8_content", "shape", async () => {
      twins.reset();
      const m1 = await timedFetch(appUrl + "/api/embeddings/models");
      const m2 = await timedFetch(appUrl + "/api/embeddings/models");
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "w4", "X-Authenticated-Source": "s4" }, body: JSON.stringify({ job_id: "jw5", doc_id: "dw5", workspace_id: "w4", path: "w/5.md", text: "Résumé 日本語" }) });
      assert(m1.status === 200 && m2.status === 200 && twins.seenIfNoneMatch.includes('W/"models-v1"') && r.status === 200, "304 or utf8 failed");
    }));

    stopApp(proc); proc = null; await twins.stop(); twinsStopped = true;
    const body = { axis1, axis2, axis4, twin_timeout: false };
    const ps = JSON.stringify(body);
    const outObj = nonce !== null ? { payload: ps, mac: createHmac("sha256", nonce).update(ps, "utf8").digest("hex") } : body;
    mkdirSync(dirname(outPath), { recursive: true });
    rmSync(outPath, { force: true });
    const fd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, JSON.stringify(outObj) + "\n"); } finally { closeSync(fd); }
  } finally {
    stopApp(proc);
    if (!twinsStopped) await twins.stop();
  }
}
await main();
