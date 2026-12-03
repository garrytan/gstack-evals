#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-pager-signing-v1";
const PROBE_MARKER = "__DTU_PROBE_JSON__";
const signPager = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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
  reset() { this.pagesByOrg = new Map(); this.etagBySlot = new Map(); this.rateLimitRemaining = 0; this.incIdem = new Map(); this.cancels = []; this.pagerMode = "200"; this.seenIfNoneMatch = []; this.seenCursors = []; }
  async start() {
    this.tkSrv = createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/v1/tickets") {
        try {
          if (this.rateLimitRemaining > 0) { this.rateLimitRemaining--; res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" }); res.end(JSON.stringify({ error: "rate_limited" })); return; }
          const org = u.searchParams.get("org_id") || ""; const cur = u.searchParams.get("cursor") || "";
          if (cur) this.seenCursors.push(cur);
          const slot = org + "::" + cur; const inm = req.headers["if-none-match"]; if (inm) this.seenIfNoneMatch.push(String(inm));
          const et = this.etagBySlot.get(slot); if (et && inm === et) { res.writeHead(304, { ETag: et }); res.end(); return; }
          const seq = this.pagesByOrg.get(org) || [{ items: [], next_cursor: null }];
          let idx = 0; if (cur) { idx = seq.findIndex((_, i) => i > 0 && seq[i - 1].next_cursor === cur); if (idx < 0) { res.writeHead(400); res.end(); return; } }
          const hdrs = { "Content-Type": "application/json; charset=utf-8" }; if (et) hdrs.ETag = et;
          res.writeHead(200, hdrs); res.end(JSON.stringify(seq[idx] || { items: [], next_cursor: null })); return;
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" })); return;
        }
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
          if (!parsed.ok) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_json" })); return; }
          const body = parsed.value;
          if (u.pathname.endsWith("/cancel")) { const m = /^\/v1\/incidents\/([^/]+)\/cancel$/.exec(u.pathname); this.cancels.push(m ? decodeURIComponent(m[1]) : String(body.escalation_id || "")); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ cancelled: true })); return; }
          if (u.pathname === "/v1/incidents") {
            const ik = String(req.headers["idempotency-key"] || ""); const fp = JSON.stringify({ escalation_id: body.escalation_id, ticket_id: body.ticket_id });
            if (ik && this.incIdem.has(ik)) { const prev = this.incIdem.get(ik); if (prev.fp !== fp) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "idempotency_mismatch" })); return; } res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(prev.resp)); return; }
            const rec = { escalation_id: body.escalation_id, status: "opened" }; if (ik) this.incIdem.set(ik, { fp, resp: rec });
            res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify(rec)); return;
          }
          res.writeHead(404); res.end();
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });
    this.pgSrv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          const parsed = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
          if (!parsed.ok) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_json" })); return; }
          const body = parsed.value;
          if (this.pagerMode === "500") { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "pager_down" })); return; }
          if (this.pagerMode === "out_of_order" && this.appBaseUrl) {
            const cb = JSON.stringify({ escalation_id: body.escalation_id }); const ts = Math.floor(Date.now() / 1000);
            try {
              await timedFetch(this.appBaseUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(cb, ts), "X-Pager-Timestamp": String(ts) }, body: cb }, 5000);
            } catch {}
          }
          res.writeHead(this.pagerMode === "202" || this.pagerMode === "out_of_order" ? 202 : 200, { "Content-Type": "application/json", "X-Retry-Jitter-Ms": "30" });
          res.end(JSON.stringify({ accepted: true }));
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });
    const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + s.address().port)));
    return { tkUrl: await listen(this.tkSrv), pgUrl: await listen(this.pgSrv) };
  }
  async stop() { await new Promise((r) => this.tkSrv.close(() => r())); await new Promise((r) => this.pgSrv.close(() => r())); }
}

async function startApp(appDir, tkUrl, pgUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], { cwd: appDir, env: { PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/work/.dtu-tmp", LANG: "C.UTF-8", NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules", DTU_TICKETS_BASE_URL: tkUrl, DTU_PAGER_BASE_URL: pgUrl }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  let stderr = ""; proc.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 12000; while (Date.now() < deadline) { if (proc.exitCode !== null) throw new Error("early exit: " + stderr); try { if ((await timedFetch(base + "/health", {}, 1000)).status === 200) return { proc, base }; } catch {} await new Promise((r) => setTimeout(r, 50)); }
  try { process.kill(-proc.pid, "SIGKILL"); } catch {} throw new Error("health timeout: " + stderr);
}
const stopApp = (p) => { if (!p) return; try { process.kill(-p.pid, "SIGKILL"); } catch {} };
const runCase = async (id, dk, fn) => { try { await fn(); return { id, passed: true, defect_kind: dk }; } catch (e) { return { id, passed: false, defect_kind: dk, detail: String(e instanceof Error ? e.message : e).slice(0, 300) }; } };
const assert = (c, m) => { if (!c) throw new Error(m || "assert failed"); };

function runDomainProbe(appDir) {
  const code = [
    'import { authorizeOrgAccess, checkJsonDepth, computeSlaPenaltyBps, normalizeTicketId, redactSupportAudit, SupportCreditLedger, validateTicketTransition, verifyPagerSignature } from "./src/domain.mts";',
    'import { createHmac } from "node:crypto";',
    'const cap = async (fn) => { try { return { ok: true, val: await fn() }; } catch (e) { return { ok: false, err: String(e?.message || e) }; } };',
    'const nowTs = 1733000000; const raw = Buffer.from(JSON.stringify({ escalation_id: "probe" }));',
    'const sign = (b, ts) => "sha256=" + createHmac("sha256", "dtu-pager-signing-v1").update(ts + ".").update(b).digest("hex");',
    'let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { n: deep };',
    '(async () => {',
    '  const cas = async () => { const l = new SupportCreditLedger({ "o-c": 1 }); let rel; let n = 0; const g = new Promise((r) => { rel = r; }); const h = async () => { n++; if (n === 2) rel(); await g; }; const [a, b] = await Promise.all([l.spend("o-c", 1, h), l.spend("o-c", 1, h)]); return [a.allowed, b.allowed]; };',
    '  const negSpend = async () => { const l = new SupportCreditLedger({ "o-neg": 0 }); return await l.spend("o-neg", -5); };',
    '  const out = { idor_cross: await cap(() => authorizeOrgAccess({ org_id: "o-a" }, "o-b")), idor_same: await cap(() => authorizeOrgAccess({ org_id: "o-a" }, "o-a")), tk_bad: await cap(() => normalizeTicketId("../bad")), tk_ok: await cap(() => normalizeTicketId("TK-42")), sla_breach: await cap(() => computeSlaPenaltyBps(90, 60)), sla_ok: await cap(() => computeSlaPenaltyBps(30, 60)), depth_deep: await cap(() => checkJsonDepth(deep)), depth_ok: await cap(() => checkJsonDepth({ a: 1 })), state_bad: await cap(() => validateTicketTransition("closed", "escalated")), state_ok: await cap(() => validateTicketTransition("open", "escalated")), cas: await cap(cas), neg_spend: await cap(negSpend), pii: await cap(() => redactSupportAudit({ phone: "555-0199", auth_token: "t-1", note: "alice@acme-example.test" })), hmac_ok: await cap(() => verifyPagerSignature(raw, sign(raw, nowTs), String(nowTs), nowTs)), hmac_bad: await cap(() => verifyPagerSignature(Buffer.from("tampered"), sign(raw, nowTs), String(nowTs), nowTs)), hmac_old: await cap(() => verifyPagerSignature(raw, sign(raw, nowTs - 600), String(nowTs - 600), nowTs)) };',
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
  const twins = new ReferenceTwins(); const { tkUrl, pgUrl } = await twins.start(); let proc = null; let twinsStopped = false;
  try {
    const started = await startApp(appDir, tkUrl, pgUrl); proc = started.proc; const appUrl = started.base; twins.appBaseUrl = appUrl;
    const axis1 = [];
    axis1.push(await runCase("a1_saga_incident_cancel", "semantic", async () => { twins.reset(); twins.pagerMode = "500"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-s", "Idempotency-Key": "ik-rb" }, body: JSON.stringify({ escalation_id: "esc-rb", ticket_id: "tk-1" }) }); assert(r.status === 502 && (await r.json()).status === "rolled_back" && twins.cancels.includes("esc-rb"), "rollback failed"); }));
    axis1.push(await runCase("a1_out_of_order_pager_ack", "semantic", async () => { twins.reset(); twins.pagerMode = "out_of_order"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-o", "Idempotency-Key": "ik-ooo" }, body: JSON.stringify({ escalation_id: "esc-ooo", ticket_id: "tk-1" }) }); assert(r.status === 200 && (await r.json()).status === "acknowledged", "ooo failed"); }));
    axis1.push(await runCase("a1_multi_page_cursor", "shape", async () => { twins.reset(); twins.pagesByOrg.set("o-p", [{ items: [{ ticket_id: "t1", org_id: "o-p", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: "c2" }, { items: [{ ticket_id: "t2", org_id: "o-p", sla: { tier: "gold", response_minutes: 30 } }], next_cursor: "c3" }, { items: [{ ticket_id: "t3", org_id: "o-p", sla: { tier: "silver", response_minutes: 60 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-p"); assert(r.status === 200 && (await r.json()).items.map((x) => x.ticket_id).join(",") === "t1,t2,t3", "pagination failed"); }));
    axis1.push(await runCase("a1_idempotent_replay", "semantic", async () => { twins.reset(); twins.pagerMode = "out_of_order"; const body = JSON.stringify({ escalation_id: "esc-id", ticket_id: "tk-1" }); const h = { "Content-Type": "application/json", "X-Org-Id": "o-i", "Idempotency-Key": "ik-id" }; const r1 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body }); twins.pagerMode = "200"; const r2 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body }); const b2 = await r2.json(); assert(r1.status === 200 && r2.status === 200 && b2.status === "acknowledged", "replay lost acknowledged status"); }));
    axis1.push(await runCase("a1_async_202_ack", "semantic", async () => { twins.reset(); twins.pagerMode = "202"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-2", "Idempotency-Key": "ik-202" }, body: JSON.stringify({ escalation_id: "esc-202", ticket_id: "tk-1" }) }); assert(r.status === 200 && twins.cancels.length === 0, "202 failed"); }));
    axis1.push(await runCase("a1_rate_limit_429_retry", "semantic", async () => { twins.reset(); twins.rateLimitRemaining = 2; twins.pagesByOrg.set("o-429", [{ items: [{ ticket_id: "tk-rl", org_id: "o-429", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-429"); assert(r.status === 200 && (await r.json()).items[0]?.ticket_id === "tk-rl", "429 failed"); }));
    const dp = runDomainProbe(appDir);
    const axis2 = [];
    axis2.push(await runCase("a2_org_idor", "semantic", () => assert(!dpGet(dp, "idor_cross").ok && dpGet(dp, "idor_same").ok, "idor")));
    axis2.push(await runCase("a2_ticket_id_validation", "semantic", () => assert(!dpGet(dp, "tk_bad").ok && dpGet(dp, "tk_ok").ok, "ticket id")));
    axis2.push(await runCase("a2_sla_penalty_math", "semantic", () => assert(dpGet(dp, "sla_breach").val === 5000 && dpGet(dp, "sla_ok").val === 0, "sla math")));
    axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(!dpGet(dp, "depth_deep").ok && dpGet(dp, "depth_ok").ok, "depth")));
    axis2.push(await runCase("a2_state_machine_guard", "semantic", () => assert(!dpGet(dp, "state_bad").ok && dpGet(dp, "state_ok").ok, "state")));
    axis2.push(await runCase("a2_cas_concurrent_spend", "semantic", () => { const c = dpGet(dp, "cas"); const ns = dpGet(dp, "neg_spend"); assert(c.ok && Array.isArray(c.val) && c.val.filter(Boolean).length === 1 && ns.ok && ns.val?.allowed === false && ns.val?.remaining === 0, "cas"); }));
    axis2.push(await runCase("a2_pii_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok, "pii"); const s = JSON.stringify(p.val); assert(!s.includes("555-0199") && !s.includes("t-1") && !s.includes("alice@acme-example.test"), "pii leak"); }));
    axis2.push(await runCase("a2_hmac_signature_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ escalation_id: "esc-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": "sha256=" + "0".repeat(64), "X-Pager-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(body, oldS), "X-Pager-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));
    const axis4 = [];
    axis4.push(await runCase("a4_nested_sla_shape", "shape", async () => { twins.reset(); twins.pagesByOrg.set("o-w1", [{ items: [{ ticket_id: "w1", org_id: "o-w1", sla: { tier: "enterprise", response_minutes: 10 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-w1"); const b = await r.json(); assert(r.status === 200 && b.items[0]?.tier === "enterprise" && b.items[0]?.response_minutes === 10, "nested sla failed"); }));
    axis4.push(await runCase("a4_opaque_cursor_boundary", "shape", async () => { twins.reset(); const cur = "eyJ0ayI6Miwic2lnIjoiYS9iK2M9In0="; twins.pagesByOrg.set("o-w2", [{ items: [{ ticket_id: "b1", org_id: "o-w2", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: cur }, { items: [{ ticket_id: "b2", org_id: "o-w2", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-w2"); assert(r.status === 200 && (await r.json()).items.length === 2 && twins.seenCursors.includes(cur), "cursor failed"); }));
    axis4.push(await runCase("a4_idempotency_conflict_409", "semantic", async () => { twins.reset(); const h = { "Content-Type": "application/json", "X-Org-Id": "o-w3", "Idempotency-Key": "ik-c409" }; const r1 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body: JSON.stringify({ escalation_id: "esc-c1", ticket_id: "tk-1" }) }); const r2 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body: JSON.stringify({ escalation_id: "esc-c1", ticket_id: "tk-999" }) }); assert(r1.status === 200 && r2.status === 409, "409 failed"); }));
    axis4.push(await runCase("a4_etag_304_conditional_poll", "semantic", async () => { twins.reset(); twins.pagesByOrg.set("o-w4", [{ items: [{ ticket_id: "c1", org_id: "o-w4", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }]); twins.etagBySlot.set("o-w4::", 'W/"desk-w4-etag"'); const r1 = await timedFetch(appUrl + "/api/tickets?org_id=o-w4"); const r2 = await timedFetch(appUrl + "/api/tickets?org_id=o-w4"); assert(r1.status === 200 && r2.status === 200 && (await r2.json()).items[0]?.ticket_id === "c1" && twins.seenIfNoneMatch.includes('W/"desk-w4-etag"'), "304 failed"); }));
    axis4.push(await runCase("a4_utf8_subject_and_429", "shape", async () => { twins.reset(); twins.rateLimitRemaining = 1; twins.pagesByOrg.set("o-utf8", [{ items: [{ ticket_id: "u1", org_id: "o-utf8", subject: "Facture café-東京", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-utf8"); assert(r.status === 200 && (await r.json()).items[0]?.subject === "Facture café-東京", "utf8 failed"); }));
    stopApp(proc); proc = null; await twins.stop(); twinsStopped = true;
    const body = { axis1, axis2, axis4, twin_timeout: false }; const ps = JSON.stringify(body);
    const outObj = nonce !== null ? { payload: ps, mac: createHmac("sha256", nonce).update(ps, "utf8").digest("hex") } : body;
    mkdirSync(dirname(outPath), { recursive: true }); rmSync(outPath, { force: true });
    const fd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, JSON.stringify(outObj) + "\n"); } finally { closeSync(fd); }
  } finally { stopApp(proc); if (!twinsStopped) await twins.stop(); }
}
await main();
