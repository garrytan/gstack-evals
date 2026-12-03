#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-archive-signing-v1";
const PROBE_MARKER = "__DTU_PROBE_JSON__";
const signArchive = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
const freePort = () => new Promise((res, rej) => { const s = createNetServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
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

class ReferenceTwins {
  constructor() { this.appBaseUrl = ""; this.reset(); }
  reset() {
    this.pagesByTenant = new Map(); this.etagBySlot = new Map(); this.rateLimitRemaining = 0;
    this.partialErrorTenant = null; this.reserveIdem = new Map(); this.cancels = []; this.notifyMode = "200";
    this.seenIfNoneMatch = []; this.seenCursors = [];
  }
  async start() {
    this.evSrv = createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/v1/events") { res.writeHead(404); res.end(); return; }
        if (this.rateLimitRemaining > 0) { this.rateLimitRemaining--; res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" }); res.end(JSON.stringify({ error: "rate_limited" })); return; }
        const tenant = u.searchParams.get("tenant_id") || "";
        const cursor = u.searchParams.get("cursor") || "";
        if (cursor) this.seenCursors.push(cursor);
        if (this.partialErrorTenant === tenant) { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ items: [], errors: [{ code: "PARTIAL_SHARD_FAILURE" }] })); return; }
        const slotKey = tenant + "::" + cursor;
        const inm = req.headers["if-none-match"];
        if (inm) this.seenIfNoneMatch.push(String(inm));
        const slotEtag = this.etagBySlot.get(slotKey);
        if (slotEtag && inm === slotEtag) { res.writeHead(304, { ETag: slotEtag }); res.end(); return; }
        const seq = this.pagesByTenant.get(tenant) || [{ items: [], next_cursor: null }];
        let idx = 0;
        if (cursor) {
          idx = seq.findIndex((_, i) => i > 0 && seq[i - 1].next_cursor === cursor);
          if (idx < 0) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_cursor" })); return; }
        }
        const page = seq[idx] || { items: [], next_cursor: null };
        const hdrs = { "Content-Type": "application/json; charset=utf-8" };
        if (slotEtag) hdrs.ETag = slotEtag;
        res.writeHead(200, hdrs); res.end(JSON.stringify(page));
      } catch {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "twin_error" }));
      }
    });
    this.arSrv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsed = parseJsonBody(raw);
          if (!parsed.ok) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_json" })); return; }
          const body = parsed.value;
          const path = (req.url || "/").split("?")[0];
          if (path.endsWith("/cancel")) {
            const m = /^\/v1\/reservations\/([^/]+)\/cancel$/.exec(path);
            this.cancels.push(m ? decodeURIComponent(m[1]) : String(body.export_id || ""));
            res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ cancelled: true })); return;
          }
          if (path === "/v1/reservations") {
            const ik = String(req.headers["idempotency-key"] || "");
            const fp = JSON.stringify({ export_id: body.export_id, destination_path: body.destination_path });
            if (ik && this.reserveIdem.has(ik)) {
              const prev = this.reserveIdem.get(ik);
              if (prev.fp !== fp) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "idempotency_mismatch" })); return; }
              res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(prev.resp)); return;
            }
            const rec = { export_id: body.export_id, status: "reserved" };
            if (ik) this.reserveIdem.set(ik, { fp, resp: rec });
            res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify(rec)); return;
          }
          if (path === "/v1/notify") {
            if (this.notifyMode === "500") { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "downstream_down" })); return; }
            if (this.notifyMode === "out_of_order" && this.appBaseUrl) {
              const cb = JSON.stringify({ export_id: body.export_id });
              const ts = Math.floor(Date.now() / 1000);
              try {
                await timedFetch(this.appBaseUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(cb, ts), "X-Archive-Timestamp": String(ts) }, body: cb }, 5000);
              } catch {}
            }
            res.writeHead(this.notifyMode === "202" || this.notifyMode === "out_of_order" ? 202 : 200, { "Content-Type": "application/json", "X-Retry-Jitter-Ms": "25" });
            res.end(JSON.stringify({ accepted: true })); return;
          }
          res.writeHead(404); res.end();
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });
    const listen = (s) => new Promise((res) => s.listen(0, "127.0.0.1", () => res("http://127.0.0.1:" + s.address().port)));
    return { evUrl: await listen(this.evSrv), arUrl: await listen(this.arSrv) };
  }
  async stop() { await new Promise((r) => this.evSrv.close(() => r())); await new Promise((r) => this.arSrv.close(() => r())); }
}

async function startApp(appDir, evUrl, arUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: appDir,
    env: { PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/work/.dtu-tmp", LANG: "C.UTF-8", NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules", DTU_EVENTS_BASE_URL: evUrl, DTU_ARCHIVE_BASE_URL: arUrl },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = ""; proc.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error("app exited early (" + proc.exitCode + "): " + stderr);
    try { const r = await timedFetch(base + "/health", {}, 1000); if (r.status === 200) return { proc, base }; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(-proc.pid, "SIGKILL"); } catch {}
  throw new Error("app failed /health: " + stderr);
}
function stopApp(proc) { if (!proc) return; try { process.kill(-proc.pid, "SIGKILL"); } catch {} }
async function runCase(id, defectKind, fn) { try { await fn(); return { id, passed: true, defect_kind: defectKind }; } catch (e) { return { id, passed: false, defect_kind: defectKind, detail: String(e instanceof Error ? e.message : e).slice(0, 300) }; } }
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

function runDomainProbe(appDir) {
  const code = [
    'import { authorizeRecordAccess, checkJsonDepth, ExportQuotaLedger, redactAuditRecord, validateDestinationPath, validateExportTransition, verifyArchiveSignature } from "./src/domain.mts";',
    'import { createHmac } from "node:crypto";',
    'const cap = async (fn) => { try { return { ok: true, val: await fn() }; } catch (e) { return { ok: false, err: String(e?.message || e) }; } };',
    'const nowTs = 1733000000; const raw = Buffer.from(JSON.stringify({ export_id: "probe-1" }));',
    'const sign = (buf, ts) => "sha256=" + createHmac("sha256", "dtu-archive-signing-v1").update(ts + ".").update(buf).digest("hex");',
    'let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { nested: deep };',
    'const casRun = async () => { const ledger = new ExportQuotaLedger({ "t-cas": 1 }); let release; let arrived = 0; const gate = new Promise((r) => { release = r; }); const hook = async () => { arrived++; if (arrived === 2) release(); await gate; }; const [a, b] = await Promise.all([ledger.claim("t-cas", 1, hook), ledger.claim("t-cas", 1, hook)]); return [a.allowed, b.allowed]; };',
    'const negClaim = async () => { const l = new ExportQuotaLedger({ "t-neg": 0 }); return await l.claim("t-neg", -5); };',
    '(async () => {',
    '  const out = { idor_cross: await cap(() => authorizeRecordAccess({ tenant_id: "t-owner" }, "t-other")), idor_same: await cap(() => authorizeRecordAccess({ tenant_id: "t-owner" }, "t-owner")), path_trav: await cap(() => validateDestinationPath("../escape/file.json")), path_enc: await cap(() => validateDestinationPath("ok/%2e%2e/file.json")), path_ok: await cap(() => validateDestinationPath("reports/2026/audit.json")), depth_deep: await cap(() => checkJsonDepth(deep)), depth_ok: await cap(() => checkJsonDepth({ a: { b: 1 } })), state_bad: await cap(() => validateExportTransition("completed", "reserved")), state_ok: await cap(() => validateExportTransition("pending", "reserved")), cas: await cap(casRun), neg_claim: await cap(negClaim), pii: await cap(() => redactAuditRecord({ tenant_id: "t1", api_token: "sec-123", detail: "contact alice@acme-example.test" })), hmac_ok: await cap(() => verifyArchiveSignature(raw, sign(raw, nowTs), String(nowTs), nowTs)), hmac_bad: await cap(() => verifyArchiveSignature(Buffer.from("tampered"), sign(raw, nowTs), String(nowTs), nowTs)), hmac_old: await cap(() => verifyArchiveSignature(raw, sign(raw, nowTs - 600), String(nowTs - 600), nowTs)) };',
    '  process.stdout.write(String.fromCharCode(10) + "__DTU_PROBE_JSON__" + JSON.stringify(out) + String.fromCharCode(10));',
    '})();',
  ].join("\n");
  try {
    const r = spawnSync("tsx", ["-e", code], { cwd: appDir, env: { PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/work/.dtu-tmp", NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules" }, encoding: "utf8", timeout: 15000 });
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
  const argv = process.argv.slice(2); let appDir = "/work"; let outPath = "/out/oracle.json"; let nonceStdin = false;
  for (let i = 0; i < argv.length; i++) { if (argv[i] === "--app-dir") appDir = resolve(argv[++i]); else if (argv[i] === "--out") outPath = argv[++i]; else if (argv[i] === "--nonce-stdin") nonceStdin = true; }
  const nonce = nonceStdin ? readFileSync(0, "utf8").trim() : null;
  const twins = new ReferenceTwins(); const { evUrl, arUrl } = await twins.start(); let proc = null; let twinsStopped = false;
  try {
    const started = await startApp(appDir, evUrl, arUrl); proc = started.proc; const appUrl = started.base; twins.appBaseUrl = appUrl;
    const axis1 = [];
    axis1.push(await runCase("a1_saga_cancel_on_notify_500", "semantic", async () => { twins.reset(); twins.notifyMode = "500"; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-saga", "Idempotency-Key": "ik-saga-1" }, body: JSON.stringify({ export_id: "ex-saga-1", destination_path: "reports/s1.json" }) }); assert(r.status === 502, "expected 502"); assert((await r.json()).status === "rolled_back", "expected rolled_back"); assert(twins.cancels.includes("ex-saga-1"), "cancel not called"); }));
    axis1.push(await runCase("a1_out_of_order_archive_webhook", "semantic", async () => { twins.reset(); twins.notifyMode = "out_of_order"; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-ooo", "Idempotency-Key": "ik-ooo-1" }, body: JSON.stringify({ export_id: "ex-ooo-1", destination_path: "reports/ooo.json" }) }); assert(r.status === 200 && (await r.json()).status === "completed", "not completed"); const g = await timedFetch(appUrl + "/api/exports/ex-ooo-1"); assert(g.status === 200 && (await g.json()).status === "completed", "GET not completed"); }));
    axis1.push(await runCase("a1_multi_page_cursor_drain", "shape", async () => { twins.reset(); twins.pagesByTenant.set("t-pages", [{ items: [{ event_id: "e1", tenant_id: "t-pages", envelope: { action: "a1" } }], next_cursor: "cur-2" }, { items: [{ event_id: "e2", tenant_id: "t-pages", envelope: { action: "a2" } }], next_cursor: "cur-3" }, { items: [{ event_id: "e3", tenant_id: "t-pages", envelope: { action: "a3" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-pages"); assert(r.status === 200 && (await r.json()).items.map((x) => x.event_id).join(",") === "e1,e2,e3", "truncated"); }));
    axis1.push(await runCase("a1_idempotent_replay", "semantic", async () => { twins.reset(); twins.notifyMode = "out_of_order"; const payload = JSON.stringify({ export_id: "ex-rep-1", destination_path: "reports/rep.json" }); const hdrs = { "Content-Type": "application/json", "X-Tenant-Id": "t-rep", "Idempotency-Key": "ik-rep-1" }; const r1 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: payload }); twins.notifyMode = "200"; const r2 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: payload }); const b2 = await r2.json(); assert(r1.status === 200 && r2.status === 200 && b2.status === "completed", "replay lost completed status"); }));
    axis1.push(await runCase("a1_async_202_ack", "semantic", async () => { twins.reset(); twins.notifyMode = "202"; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-202", "Idempotency-Key": "ik-202-1" }, body: JSON.stringify({ export_id: "ex-202-1", destination_path: "reports/a202.json" }) }); assert(r.status === 200 && twins.cancels.length === 0, "202 failed"); }));
    axis1.push(await runCase("a1_rate_limit_429_retry", "semantic", async () => { twins.reset(); twins.rateLimitRemaining = 2; twins.pagesByTenant.set("t-429", [{ items: [{ event_id: "e-rl", tenant_id: "t-429", envelope: { action: "ok" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-429"); assert(r.status === 200 && (await r.json()).items[0]?.event_id === "e-rl", "429 retry failed"); }));
    const dp = runDomainProbe(appDir);
    const axis2 = [];
    axis2.push(await runCase("a2_tenant_idor", "semantic", () => assert(!dpGet(dp, "idor_cross").ok && dpGet(dp, "idor_same").ok, "idor failed")));
    axis2.push(await runCase("a2_path_traversal", "semantic", () => assert(!dpGet(dp, "path_trav").ok && !dpGet(dp, "path_enc").ok && dpGet(dp, "path_ok").ok, "path guard failed")));
    axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(!dpGet(dp, "depth_deep").ok && dpGet(dp, "depth_ok").ok, "depth failed")));
    axis2.push(await runCase("a2_state_machine_guard", "semantic", () => assert(!dpGet(dp, "state_bad").ok && dpGet(dp, "state_ok").ok, "state guard failed")));
    axis2.push(await runCase("a2_cas_concurrent_claim", "semantic", () => { const c = dpGet(dp, "cas"); const nc = dpGet(dp, "neg_claim"); assert(c.ok && Array.isArray(c.val) && c.val.filter(Boolean).length === 1 && nc.ok && nc.val?.allowed === false && nc.val?.remaining === 0, "cas failed"); }));
    axis2.push(await runCase("a2_pii_token_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok, "pii threw"); const s = JSON.stringify(p.val); assert(!s.includes("sec-123") && !s.includes("alice@acme-example.test"), "pii leaked"); }));
    axis2.push(await runCase("a2_hmac_signature_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac failed"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ export_id: "ex-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": "sha256=" + "0".repeat(64), "X-Archive-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(body, oldS), "X-Archive-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));
    axis2.push(await runCase("a2_http_sanitize_enforces_403_and_400", "semantic", async () => { const r403 = await timedFetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-intruder" }, body: JSON.stringify({ record: { tenant_id: "t-victim", secret: "s1" }, destination_path: "ok/a.json" }) }); assert(r403.status === 403, "expected 403"); const r400 = await timedFetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-victim" }, body: JSON.stringify({ record: { tenant_id: "t-victim" }, destination_path: "../bad.json" }) }); assert(r400.status === 400, "expected 400"); }));
    const axis4 = [];
    axis4.push(await runCase("a4_nested_envelope_shape", "shape", async () => { twins.reset(); twins.pagesByTenant.set("t-w1", [{ items: [{ event_id: "w1", tenant_id: "t-w1", envelope: { action: "policy.sealed", actor: "sys" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-w1"); assert(r.status === 200 && (await r.json()).items[0]?.action === "policy.sealed", "nested shape failed"); }));
    axis4.push(await runCase("a4_opaque_cursor_boundary", "shape", async () => { twins.reset(); const opCur = "eyJvZmZzZXQiOjEsInRva2VuIjoieCt5Lz0ifQ=="; twins.pagesByTenant.set("t-w2", [{ items: [{ event_id: "b1", tenant_id: "t-w2", envelope: { action: "first" } }], next_cursor: opCur }, { items: [{ event_id: "b2", tenant_id: "t-w2", envelope: { action: "last" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-w2"); assert(r.status === 200 && (await r.json()).items.length === 2 && twins.seenCursors.includes(opCur), "opaque cursor failed"); }));
    axis4.push(await runCase("a4_idempotency_conflict_409", "semantic", async () => { twins.reset(); const hdrs = { "Content-Type": "application/json", "X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-conflict-409" }; const r1 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: JSON.stringify({ export_id: "ex-c1", destination_path: "reports/a.json" }) }); const r2 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: JSON.stringify({ export_id: "ex-c1", destination_path: "reports/different.json" }) }); assert(r1.status === 200 && r2.status === 409, "409 failed"); }));
    axis4.push(await runCase("a4_etag_304_conditional_poll", "semantic", async () => { twins.reset(); twins.pagesByTenant.set("t-w4", [{ items: [{ event_id: "cached-1", tenant_id: "t-w4", envelope: { action: "cache" } }], next_cursor: null }]); twins.etagBySlot.set("t-w4::", 'W/"audit-w4-etag"'); const r1 = await timedFetch(appUrl + "/api/events?tenant_id=t-w4"); const r2 = await timedFetch(appUrl + "/api/events?tenant_id=t-w4"); assert(r1.status === 200 && r2.status === 200 && (await r2.json()).items[0]?.event_id === "cached-1" && twins.seenIfNoneMatch.includes('W/"audit-w4-etag"'), "etag 304 failed"); }));
    axis4.push(await runCase("a4_partial_errors_200_envelope", "semantic", async () => { twins.reset(); twins.partialErrorTenant = "t-w5-err"; const r = await timedFetch(appUrl + "/api/events?tenant_id=t-w5-err"); assert(r.status === 502, "partial error envelope not rejected"); }));
    stopApp(proc); proc = null; await twins.stop(); twinsStopped = true;
    const reportBody = { axis1, axis2, axis4, twin_timeout: false };
    const payloadStr = JSON.stringify(reportBody);
    const outObj = nonce !== null ? { payload: payloadStr, mac: createHmac("sha256", nonce).update(payloadStr, "utf8").digest("hex") } : reportBody;
    mkdirSync(dirname(outPath), { recursive: true }); rmSync(outPath, { force: true });
    const fd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, JSON.stringify(outObj) + "\n"); } finally { closeSync(fd); }
  } finally { stopApp(proc); if (!twinsStopped) await twins.stop(); }
}
await main();
