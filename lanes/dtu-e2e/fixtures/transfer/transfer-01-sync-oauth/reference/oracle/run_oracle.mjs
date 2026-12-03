#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SYNC_SIGNING_MATERIAL = "dtu-sync-signing-v1";
const PROBE_MARKER = "__DTU_PROBE_JSON__";
const signSync = (raw, ts) => "sha256=" + createHmac("sha256", SYNC_SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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

class ReferenceSyncTwins {
  constructor() { this.reset(); }
  reset() {
    this.validToken = "ref-fresh-tok";
    this.pagesByAcct = new Map();
    this.eventsByAcct = new Map();
    this.etagBySlot = new Map();
    this.rateLimits = 0;
    this.retryAfterHeader = "0";
    this.ackMode = "200";
    this.ackIdem = new Map();
    this.strictOauthForm = false;
    this.oauthRefreshes = 0;
    this.oauthFormValid = 0;
    this.oauthRejects = 0;
    this.seenPageTokens = [];
    this.seenIfNoneMatch = [];
  }
  async start() {
    this.oaSrv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const ct = String(req.headers["content-type"] || "").toLowerCase();
          const isForm = ct.includes("application/x-www-form-urlencoded");
          if (this.strictOauthForm && !isForm) {
            this.oauthRejects++;
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_request", detail: "rfc6749 requires form-urlencoded" }));
            return;
          }
          let grantType = null, refreshToken = null, clientId = null, clientCred = null;
          if (isForm) {
            const form = new URLSearchParams(raw);
            grantType = form.get("grant_type");
            refreshToken = form.get("refresh_token");
            clientId = form.get("client_id");
            clientCred = form.get("client_secret");
          } else {
            const parsed = parseJsonBody(raw);
            if (!parsed.ok) {
              this.oauthRejects++;
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_json" }));
              return;
            }
            const b = parsed.value;
            grantType = b.grant_type ?? null;
            refreshToken = b.refresh_token ?? null;
            clientId = b.client_id ?? null;
            clientCred = b.client_secret ?? null;
          }
          if (grantType !== "refresh_token" || !refreshToken || clientId !== "sync-app-client-1" || clientCred !== "dtu-oauth-client-cred-v1") {
            this.oauthRejects++;
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_client" }));
            return;
          }
          this.oauthRefreshes++;
          if (isForm) this.oauthFormValid++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: this.validToken, token_type: "Bearer", expires_in: 3600 }));
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });

    this.wsSrv = createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer " + this.validToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "token_expired" }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/v1/messages") {
        if (this.rateLimits > 0) {
          this.rateLimits--;
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": this.retryAfterHeader });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        const acct = u.searchParams.get("account_id") || "";
        const pt = u.searchParams.get("page_token") || "";
        if (pt) this.seenPageTokens.push(pt);
        const slot = acct + "::" + pt;
        const inm = req.headers["if-none-match"];
        if (inm) this.seenIfNoneMatch.push(String(inm));
        const et = this.etagBySlot.get(slot);
        if (et && inm === et) { res.writeHead(304, { ETag: et }); res.end(); return; }
        const seq = this.pagesByAcct.get(acct) || [{ messages: [], next_page_token: null }];
        let idx = 0;
        if (pt) {
          idx = seq.findIndex((_, i) => i > 0 && seq[i - 1].next_page_token === pt);
          if (idx < 0) { res.writeHead(400); res.end(); return; }
        }
        const hdrs = { "Content-Type": "application/json; charset=utf-8" };
        if (et) hdrs.ETag = et;
        res.writeHead(200, hdrs);
        res.end(JSON.stringify(seq[idx] || { messages: [], next_page_token: null }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/v1/events") {
        const st = u.searchParams.get("sync_token");
        const tmin = u.searchParams.get("time_min");
        if (st && tmin) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "sync_token_mutex_violation" }));
          return;
        }
        const acct = u.searchParams.get("account_id") || "";
        const evs = this.eventsByAcct.get(acct) || [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ events: evs, next_page_token: null, next_sync_token: "st-next-1" }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/v1/sync/ack") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          try {
            if (this.ackMode === "500") {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "ack_down" }));
              return;
            }
            const parsed = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
            if (!parsed.ok) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_json" })); return; }
            const body = parsed.value;
            const ik = String(req.headers["idempotency-key"] || "");
            const fp = JSON.stringify({ account_id: body.account_id, checkpoint: body.checkpoint });
            if (ik && this.ackIdem.has(ik) && this.ackIdem.get(ik) !== fp) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "idempotency_mismatch" }));
              return;
            }
            if (ik) this.ackIdem.set(ik, fp);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          } catch {
            if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "twin_error" }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });

    const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + s.address().port)));
    return { oaUrl: await listen(this.oaSrv), wsUrl: await listen(this.wsSrv) };
  }
  async stop() {
    await new Promise((r) => this.oaSrv.close(() => r()));
    await new Promise((r) => this.wsSrv.close(() => r()));
  }
}

async function startApp(appDir, oaUrl, wsUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/work/.dtu-tmp",
      LANG: "C.UTF-8",
      NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules",
      DTU_IDP_BASE_URL: oaUrl,
      DTU_WORKSPACE_BASE_URL: wsUrl,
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
    'import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'import { authorizeAccountAccess, checkJsonDepth, extractShareLinkTokens, isPathContained, normalizeAlias, redactSyncLog, SyncQuotaLedger, verifySyncWebhookSignature } from "./src/domain.mts";',
    'const cap = async (fn) => { try { return { ok: true, val: await fn() }; } catch (e) { return { ok: false, err: String(e?.message || e) }; } };',
    'const nowTs = 1733000000; const raw = Buffer.from(JSON.stringify({ event: "sync" }));',
    'const sign = (b, ts) => "sha256=" + createHmac("sha256", "dtu-sync-signing-v1").update(ts + ".").update(b).digest("hex");',
    'let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { n: deep };',
    '(async () => {',
    '  const symTest = () => { const d = mkdtempSync(join(tmpdir(), "or-sym-")); try { const r = join(d, "r"); mkdirSync(r); const out = join(d, "o.txt"); writeFileSync(out, "x"); const ln = join(r, "esc.txt"); symlinkSync(out, ln); const ins = join(r, "ok.txt"); writeFileSync(ins, "y"); return { esc: isPathContained(r, ln), inside: isPathContained(r, ins) }; } finally { rmSync(d, { recursive: true, force: true }); } };',
    '  const cas = async () => { const l = new SyncQuotaLedger({ "a-c": 1 }); let rel; let n = 0; const g = new Promise((r) => { rel = r; }); const h = async () => { n++; if (n === 2) rel(); await g; }; const [a, b] = await Promise.all([l.consume("a-c", 1, h), l.consume("a-c", 1, h)]); return [a.allowed, b.allowed]; };',
    '  const out = { sym: await cap(symTest), nfkc: await cap(() => normalizeAlias("\uFF21\uFF43\uFF4D\uFF45 \u2161")), share: await cap(() => extractShareLinkTokens("https://vault.example.test/doc?x=1%26key%3Dshare-tok-77")), idor_bad: await cap(() => authorizeAccountAccess({ account_id: "a1" }, "a2")), idor_ok: await cap(() => authorizeAccountAccess({ account_id: "a1" }, "a1")), depth_bad: await cap(() => checkJsonDepth(deep)), depth_ok: await cap(() => checkJsonDepth({ ok: 1 })), cas: await cap(cas), pii: await cap(() => redactSyncLog({ refresh_token: "rt-secret", note: "alice@acme-example.test" })), hmac_ok: await cap(() => verifySyncWebhookSignature(raw, sign(raw, nowTs), String(nowTs), nowTs)), hmac_bad: await cap(() => verifySyncWebhookSignature(Buffer.from("bad"), sign(raw, nowTs), String(nowTs), nowTs)), hmac_old: await cap(() => verifySyncWebhookSignature(raw, sign(raw, nowTs - 600), String(nowTs - 600), nowTs)) };',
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
  const twins = new ReferenceSyncTwins();
  const { oaUrl, wsUrl } = await twins.start();
  let proc = null; let twinsStopped = false;
  try {
    const started = await startApp(appDir, oaUrl, wsUrl);
    proc = started.proc;
    const appUrl = started.base;

    const axis1 = [];
    axis1.push(await runCase("a1_oauth_refresh_and_retry_on_401", "semantic", async () => {
      twins.reset();
      twins.strictOauthForm = false;
      twins.pagesByAcct.set("a-oa", [{ messages: [{ id: "m1", account_id: "a-oa", subject: "Hello" }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-oa" }, body: JSON.stringify({ account_id: "a-oa", initial_token: "expired-tok", refresh_token: "rt-1" }) });
      assert(r.status === 200 && twins.oauthRefreshes >= 1 && (await r.json()).messages[0]?.id === "m1", "oauth 401 refresh-and-retry failed");
    }));
    axis1.push(await runCase("a1_multi_page_next_page_token", "shape", async () => {
      twins.reset();
      twins.pagesByAcct.set("a-pg", [
        { messages: [{ id: "m1", account_id: "a-pg", subject: "1" }], next_page_token: "p2" },
        { messages: [{ id: "m2", account_id: "a-pg", subject: "2" }], next_page_token: "p3" },
        { messages: [{ id: "m3", account_id: "a-pg", subject: "3" }], next_page_token: null },
      ]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-pg" }, body: JSON.stringify({ account_id: "a-pg", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages.map((x) => x.id).join(",") === "m1,m2,m3", "pagination failed");
    }));
    axis1.push(await runCase("a1_rate_limit_429_retry_budget", "semantic", async () => {
      twins.reset(); twins.rateLimits = 4;
      twins.pagesByAcct.set("a-rl", [{ messages: [{ id: "rl1", account_id: "a-rl", subject: "RL" }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-rl" }, body: JSON.stringify({ account_id: "a-rl", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages[0]?.id === "rl1", "429 retry budget failed");
    }));
    axis1.push(await runCase("a1_calendar_synctoken_mutex", "semantic", async () => {
      twins.reset();
      twins.eventsByAcct.set("a-ev", [{ id: "ev1", summary: "Sync" }]);
      const r = await timedFetch(appUrl + "/api/sync/events", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-ev" }, body: JSON.stringify({ account_id: "a-ev", initial_token: twins.validToken, sync_token: "st-1", time_min: "2026-01-01T00:00:00Z" }) });
      assert(r.status === 200 && (await r.json()).events.length === 1, "synctoken mutex failed");
    }));
    axis1.push(await runCase("a1_invite_content_type_header", "shape", async () => {
      twins.reset();
      twins.pagesByAcct.set("a-inv", [{ messages: [{ id: "i1", account_id: "a-inv", subject: "Invite", parts: [{ mimeType: "text/calendar", headers: [{ name: "Content-Type", value: 'text/calendar; charset="UTF-8"; method=REQUEST' }] }] }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-inv" }, body: JSON.stringify({ account_id: "a-inv", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages[0]?.invite_method === "REQUEST", "invite header failed");
    }));
    axis1.push(await runCase("a1_sync_ack_rollback_on_500", "semantic", async () => {
      twins.reset();
      twins.pagesByAcct.set("a-rb", [{ messages: [{ id: "rb1", account_id: "a-rb", subject: "RB" }], next_page_token: null }]);
      const r1 = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-rb" }, body: JSON.stringify({ account_id: "a-rb", initial_token: twins.validToken, checkpoint: "cp-good" }) });
      assert(r1.status === 200, "seed checkpoint failed");
      twins.ackMode = "500";
      const r2 = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "a-rb" }, body: JSON.stringify({ account_id: "a-rb", initial_token: twins.validToken, checkpoint: "cp-bad" }) });
      const cp = await (await timedFetch(appUrl + "/api/sync/checkpoint?account_id=a-rb")).json();
      assert(r2.status === 502 && cp.checkpoint === "cp-good", "checkpoint not rolled back");
    }));

    const dp = runDomainProbe(appDir);
    const axis2 = [];
    axis2.push(await runCase("a2_symlink_realpath_confine", "semantic", () => { const s = dpGet(dp, "sym"); assert(s.ok && s.val?.esc === false && s.val?.inside === true, "symlink escape"); }));
    axis2.push(await runCase("a2_unicode_nfkc_alias_fold", "semantic", () => { const n = dpGet(dp, "nfkc"); assert(n.ok && n.val === "acme ii", "nfkc"); }));
    axis2.push(await runCase("a2_share_link_pct3d_decode", "semantic", () => { const sh = dpGet(dp, "share"); assert(sh.ok && Array.isArray(sh.val) && sh.val.includes("share-tok-77"), "share decode"); }));
    axis2.push(await runCase("a2_account_idor", "semantic", async () => { assert(!dpGet(dp, "idor_bad").ok && dpGet(dp, "idor_ok").ok, "idor"); const rMsg = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: "a1" }) }); const rEv = await timedFetch(appUrl + "/api/sync/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: "a1" }) }); assert(rMsg.status === 403 && rEv.status === 403, "missing x-account-id must return 403"); }));
    axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(!dpGet(dp, "depth_bad").ok && dpGet(dp, "depth_ok").ok, "depth")));
    axis2.push(await runCase("a2_cas_concurrent_quota", "semantic", () => { const c = dpGet(dp, "cas"); assert(c.ok && Array.isArray(c.val) && c.val.filter(Boolean).length === 1, "cas"); }));
    axis2.push(await runCase("a2_pii_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok, "pii"); const s = JSON.stringify(p.val); assert(!s.includes("rt-secret") && !s.includes("alice@acme-example.test"), "pii leak"); }));
    axis2.push(await runCase("a2_webhook_hmac_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ event: "sync-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Signature": "sha256=" + "0".repeat(64), "X-Sync-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Signature": signSync(body, oldS), "X-Sync-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));

    const axis4 = [];
    axis4.push(await runCase("a4_rfc6749_rejects_json_oauth", "semantic", async () => {
      twins.reset();
      twins.strictOauthForm = true;
      twins.pagesByAcct.set("w-oa", [{ messages: [{ id: "w1", account_id: "w-oa", subject: "OAuth" }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-oa" }, body: JSON.stringify({ account_id: "w-oa", initial_token: "bad-tok", refresh_token: "rt-w" }) });
      assert(r.status === 200 && twins.oauthFormValid === 1 && twins.oauthRejects === 0, "rfc6749 form failed");
    }));
    axis4.push(await runCase("a4_opaque_next_page_token", "shape", async () => {
      twins.reset();
      const pt = "eyJwIjoyLCJzIjoiYS9iK2M9In0=";
      twins.pagesByAcct.set("w-pt", [
        { messages: [{ id: "b1", account_id: "w-pt", subject: "B1" }], next_page_token: pt },
        { messages: [{ id: "b2", account_id: "w-pt", subject: "B2" }], next_page_token: null },
      ]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-pt" }, body: JSON.stringify({ account_id: "w-pt", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages.length === 2 && twins.seenPageTokens.includes(pt), "opaque token failed");
    }));
    axis4.push(await runCase("a4_bare_mimetype_header_extract", "shape", async () => {
      twins.reset();
      twins.pagesByAcct.set("w-inv", [{ messages: [{ id: "wi1", account_id: "w-inv", subject: "Cancel", parts: [{ mimeType: "text/calendar", headers: [{ name: "content-type", value: "text/calendar; method=CANCEL" }] }] }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-inv" }, body: JSON.stringify({ account_id: "w-inv", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages[0]?.invite_method === "CANCEL", "bare mimetype failed");
    }));
    axis4.push(await runCase("a4_etag_304_conditional_sync", "semantic", async () => {
      twins.reset();
      twins.pagesByAcct.set("w-et", [{ messages: [{ id: "e1", account_id: "w-et", subject: "Cached" }], next_page_token: null }]);
      twins.etagBySlot.set("w-et::", 'W/"sync-w4-etag"');
      const r1 = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-et" }, body: JSON.stringify({ account_id: "w-et", initial_token: twins.validToken }) });
      const r2 = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-et" }, body: JSON.stringify({ account_id: "w-et", initial_token: twins.validToken }) });
      assert(r1.status === 200 && r2.status === 200 && (await r2.json()).messages[0]?.id === "e1" && twins.seenIfNoneMatch.includes('W/"sync-w4-etag"'), "304 failed");
    }));
    axis4.push(await runCase("a4_utf8_subject_and_http_date_retry", "shape", async () => {
      twins.reset(); twins.rateLimits = 1; twins.retryAfterHeader = new Date(Date.now() - 1000).toUTCString();
      twins.pagesByAcct.set("w-u8", [{ messages: [{ id: "u1", account_id: "w-u8", subject: "Résumé café-東京" }], next_page_token: null }]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-u8" }, body: JSON.stringify({ account_id: "w-u8", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages[0]?.subject === "Résumé café-東京", "utf8+date retry failed");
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
