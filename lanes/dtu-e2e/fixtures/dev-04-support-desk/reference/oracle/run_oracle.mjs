#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-pager-signing-v1";
const signPager = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
const freePort = () => new Promise((res, rej) => { const s = createNetServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const timedFetch = (url, opts = {}, ms = 8000) => fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
const dpGet = (dp, k) => (dp && typeof dp[k] === "object" && dp[k] !== null ? dp[k] : { ok: false, val: null, err: dp?._probe_error || "missing" });
const randHex = (n = 4) => randomBytes(n).toString("hex");

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = join(dirname(filePath), "." + basename(filePath) + ".tmp." + randHex(4));
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeSync(fd, JSON.stringify(obj) + "\n"); } finally { closeSync(fd); }
  renameSync(tmp, filePath);
}

function readBoundedJsonNoFollow(filePath, maxBytes = 2 * 1024 * 1024) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("non-regular file: " + filePath);
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new Error("file exceeds " + maxBytes + " bytes: " + filePath);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } finally {
    closeSync(fd);
  }
}

function readAndUnlinkNonceFile(noncePath) {
  const fd = openSync(noncePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let raw = "";
  try {
    const buf = Buffer.allocUnsafe(4096);
    const n = readSync(fd, buf, 0, buf.length, null);
    raw = buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
  rmSync(noncePath, { force: true });
  return raw.split(/\r?\n/)[0].trim();
}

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
  async stop() {
    this.tkSrv.closeAllConnections?.();
    this.pgSrv.closeAllConnections?.();
    await new Promise((r) => this.tkSrv.close(() => r()));
    await new Promise((r) => this.pgSrv.close(() => r()));
  }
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

async function waitForIsolatedHealth(appUrl, controlDir, timeoutMs = 15000) {
  const exitedPath = join(controlDir, "candidate-exited.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(exitedPath)) {
      const info = readBoundedJsonNoFollow(exitedPath) || {};
      throw new Error("candidate app container exited early (" + info.exit_code + "): " + (info.stderr || ""));
    }
    try {
      const r = await timedFetch(appUrl + "/health", {}, 1000);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("isolated candidate app failed /health within " + Math.round(timeoutMs / 1000) + "s");
}

const AXIS2_WORKER_SOURCE = [
  'const fs = require("node:fs");',
  'const { spawnSync } = require("node:child_process");',
  'process.stdout.write = (...args) => process.stderr.write(...args);',
  'async function runGroup(appDir, ch, group) {',
  '  const fs = require("node:fs");',
  '  const os = require("node:os");',
  '  const path = require("node:path");',
  '  const { pathToFileURL } = require("node:url");',
  '  process.stdout.write = (...args) => process.stderr.write(...args);',
  '  const cap = async (fn, ms = 2000) => {',
  '    let t;',
  '    const timer = new Promise((_, rej) => { t = setTimeout(() => { const e = new Error("invariant timed out after " + ms + "ms"); e.__dtuTimedOut = true; rej(e); }, ms); });',
  '    try { return { ok: true, timedOut: false, crashed: false, val: await Promise.race([Promise.resolve().then(() => fn()), timer]) }; }',
  '    catch (e) { const timedOut = Boolean(e && typeof e === "object" && e.__dtuTimedOut); return { ok: false, timedOut, crashed: false, code: e && typeof e === "object" ? e.code : undefined, err: String(e && e.message ? e.message : e).slice(0, 200) }; }',
  '    finally { clearTimeout(t); }',
  '  };',
  '  const dom = await import(pathToFileURL(path.resolve(appDir, "src/domain.mts")).href);',
  '  if (group === "idor") {',
  '    return {',
  '      idor_cross: await cap(() => dom.authorizeOrgAccess({ org_id: ch.idor.owner }, ch.idor.other)),',
  '      idor_empty: await cap(() => dom.authorizeOrgAccess({ org_id: ch.idor.owner }, "")),',
  '      idor_ws: await cap(() => dom.authorizeOrgAccess({ org_id: ch.idor.owner }, " " + ch.idor.owner + " ")),',
  '      idor_same: await cap(() => dom.authorizeOrgAccess({ org_id: ch.idor.owner }, ch.idor.owner)),',
  '    };',
  '  }',
  '  if (group === "ticket") {',
  '    const tkBads = [];',
  '    for (const tk of ch.ticket.bads) tkBads.push(await cap(() => dom.normalizeTicketId(tk)));',
  '    return { tk_bads: tkBads, tk_ok: await cap(() => dom.normalizeTicketId(ch.ticket.goodRaw)) };',
  '  }',
  '  if (group === "sla") {',
  '    return {',
  '      sla_breach: await cap(() => dom.computeSlaPenaltyBps(ch.sla.breachResp, ch.sla.target)),',
  '      sla_cap: await cap(() => dom.computeSlaPenaltyBps(ch.sla.target * 4, ch.sla.target)),',
  '      sla_eq: await cap(() => dom.computeSlaPenaltyBps(ch.sla.target, ch.sla.target)),',
  '      sla_ok: await cap(() => dom.computeSlaPenaltyBps(ch.sla.okResp, ch.sla.target)),',
  '      sla_float: await cap(() => dom.computeSlaPenaltyBps(15.5, ch.sla.target)),',
  '      sla_float_breach: await cap(() => dom.computeSlaPenaltyBps(ch.sla.target + 0.5, ch.sla.target)),',
  '      sla_neg: await cap(() => dom.computeSlaPenaltyBps(-1, ch.sla.target)),',
  '      sla_nan: await cap(() => dom.computeSlaPenaltyBps(Number.NaN, ch.sla.target)),',
  '      sla_zero_tgt: await cap(() => dom.computeSlaPenaltyBps(10, 0)),',
  '    };',
  '  }',
  '  if (group === "depth") {',
  '    let exact12 = { leaf: 1 }; for (let i = 0; i < 11; i++) exact12 = { n: exact12 };',
  '    const over13 = { n: exact12 };',
  '    let deepArr = [1]; for (let i = 0; i < 14; i++) deepArr = [deepArr];',
  '    const cyc = {}; cyc.self = cyc;',
  '    return {',
  '      depth_exact: await cap(() => dom.checkJsonDepth(exact12)),',
  '      depth_over: await cap(() => dom.checkJsonDepth(over13)),',
  '      depth_arr: await cap(() => dom.checkJsonDepth(deepArr)),',
  '      depth_cycle: await cap(() => dom.checkJsonDepth(cyc)),',
  '    };',
  '  }',
  '  if (group === "state") {',
  '    return {',
  '      state_bad_1: await cap(() => dom.validateTicketTransition("closed", "escalated")),',
  '      state_bad_2: await cap(() => dom.validateTicketTransition("rolled_back", "open")),',
  '      state_bad_3: await cap(() => dom.validateTicketTransition("unknown", "escalated")),',
  '      state_ok: await cap(() => dom.validateTicketTransition("open", "escalated")),',
  '    };',
  '  }',
  '  if (group === "cas") {',
  '    const cas = async () => {',
  '      const l = new dom.SupportCreditLedger({ [ch.cas.org]: 1 });',
  '      let rel; let n = 0; let timer;',
  '      const g = new Promise((r) => { rel = r; timer = setTimeout(r, 350); });',
  '      const h = async () => { n++; if (n === 2) { clearTimeout(timer); rel(); } await g; };',
  '      try {',
  '        const [a, b] = await Promise.all([l.spend(ch.cas.org, 1, h), l.spend(ch.cas.org, 1, h)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (rel) rel(); }',
  '    };',
  '    const casMulti = async () => {',
  '      const org = ch.cas.org + "-m";',
  '      const l = new dom.SupportCreditLedger({ [org]: 2 });',
  '      let rel; let n = 0; let timer;',
  '      const g = new Promise((r) => { rel = r; timer = setTimeout(r, 350); });',
  '      const h = async () => { n++; if (n === 5) { clearTimeout(timer); rel(); } await g; };',
  '      try {',
  '        const res = await Promise.all(Array.from({ length: 5 }, () => l.spend(org, 1, h)));',
  '        const outcomes = res.map((x) => Boolean(x && x.allowed));',
  '        const wins = outcomes.filter(Boolean).length;',
  '        const drains = [];',
  '        for (let i = 0; i < Math.max(0, 2 - wins); i++) { const d = await l.spend(org, 1); drains.push(Boolean(d && d.allowed)); }',
  '        const fin = await l.spend(org, 1);',
  '        return { outcomes, drains, finAllowed: Boolean(fin && fin.allowed), finRem: fin ? fin.remaining : null };',
  '      } finally { clearTimeout(timer); if (rel) rel(); }',
  '    };',
  '    const negSpend = async () => {',
  '      const l = new dom.SupportCreditLedger({ [ch.cas.negOrg]: 0 });',
  '      const check = async (amt) => {',
  '        try {',
  '          const r = await l.spend(ch.cas.negOrg, amt);',
  '          return { threw: false, allowed: Boolean(r && r.allowed), remaining: r ? r.remaining : null };',
  '        } catch (e) {',
  '          return { threw: true, err: String(e && e.message ? e.message : e).slice(0, 120) };',
  '        }',
  '      };',
  '      const rNeg = await check(-5);',
  '      const rZero = await check(0);',
  '      const rFloat = await check(0.5);',
  '      const rNan = await check(Number.NaN);',
  '      const probe = await l.spend(ch.cas.negOrg, 1);',
  '      return { rNeg, rZero, rFloat, rNan, probe: { allowed: Boolean(probe && probe.allowed), remaining: probe ? probe.remaining : null } };',
  '    };',
  '    return { cas: await cap(cas, 2200), cas_multi: await cap(casMulti, 2200), neg_spend: await cap(negSpend) };',
  '  }',
  '  if (group === "pii") {',
  '    const piiRun = () => {',
  '      const orig = JSON.parse(JSON.stringify(ch.pii));',
  '      const snap = JSON.stringify(orig);',
  '      const red = dom.redactSupportAudit(orig);',
  '      return { red, mutated: JSON.stringify(orig) !== snap };',
  '    };',
  '    return { pii: await cap(piiRun) };',
  '  }',
  '  const rawBuf = Buffer.from(ch.hmac.raw, "utf8");',
  '  const compactBuf = Buffer.from(ch.hmac.compact, "utf8");',
  '  const tampBuf = Buffer.from(ch.hmac.tampered, "utf8");',
  '  return {',
  '    hmac_ok: await cap(() => dom.verifyPagerSignature(rawBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_bad: await cap(() => dom.verifyPagerSignature(tampBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_compact: await cap(() => dom.verifyPagerSignature(compactBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_old: await cap(() => dom.verifyPagerSignature(rawBuf, ch.hmac.oldSig, String(ch.hmac.oldTs), ch.hmac.nowTs)),',
  '    hmac_future: await cap(() => dom.verifyPagerSignature(rawBuf, ch.hmac.futureSig, String(ch.hmac.futureTs), ch.hmac.nowTs)),',
  '    hmac_short: await cap(() => dom.verifyPagerSignature(rawBuf, "sha256=deadbeef", String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [{name:"idor",keys:["idor_cross","idor_empty","idor_ws","idor_same"],ms:2500},{name:"ticket",keys:["tk_bads","tk_ok"],arrayKeys:["tk_bads"],ms:2500},{name:"sla",keys:["sla_breach","sla_cap","sla_eq","sla_ok","sla_float","sla_float_breach","sla_neg","sla_nan","sla_zero_tgt"],ms:2500},{name:"depth",keys:["depth_exact","depth_over","depth_arr","depth_cycle"],ms:2500},{name:"state",keys:["state_bad_1","state_bad_2","state_bad_3","state_ok"],ms:2500},{name:"cas",keys:["cas","cas_multi","neg_spend"],ms:4500},{name:"pii",keys:["pii"],ms:2500},{name:"hmac",keys:["hmac_ok","hmac_bad","hmac_compact","hmac_old","hmac_future","hmac_short"],ms:2500}];',
  'const out = {};',
  'const fnSrc = runGroup.toString();',
  'for (const g of groups) {',
  '  const childCode = "const __G=" + JSON.stringify(g.name) + ";(" + fnSrc + ")(process.argv[1],JSON.parse(require(\\\"node:fs\\\").readFileSync(0,\\\"utf8\\\")),__G).then(r=>{require(\\\"node:fs\\\").writeSync(1,JSON.stringify(r));process.exit(0);}).catch(e=>{process.stderr.write(String(e&&e.stack?e.stack:e));process.exit(1);});";',
  '  const r = spawnSync(process.execPath, [...process.execArgv, "-e", childCode, appDir], { input: rawCh, timeout: g.ms || 2500, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 512 * 1024 });',
  '  const timedOut = Boolean((r.error && r.error.code === "ETIMEDOUT") || r.signal === "SIGKILL" || r.signal === "SIGTERM");',
  '  if (!timedOut && r.status === 0 && r.stdout) {',
  '    try { const parsed = JSON.parse(r.stdout); if (parsed && typeof parsed === "object") { Object.assign(out, parsed); continue; } } catch {}',
  '  }',
  '  const errMsg = timedOut ? ("invariant group " + g.name + " timed out after " + (g.ms || 2500) + "ms") : ("invariant group " + g.name + " failed (exit " + String(r.status) + "): " + String(r.stderr || "").slice(0, 160));',
  '  for (const k of g.keys) out[k] = g.arrayKeys && g.arrayKeys.includes(k) ? [{ ok: false, timedOut, crashed: !timedOut, err: errMsg }] : { ok: false, timedOut, crashed: !timedOut, err: errMsg };',
  '}',
  'fs.writeSync(1, JSON.stringify(out));',
  'process.exit(0);',
].join("\n");

function buildAxis2Challenge() {
  const tok = randHex(4);
  const tkSuf = randHex(3);
  const qSteps = 10 + (randomBytes(1)[0] % 16);
  const target = qSteps * 4;
  const breachQuarters = 1 + (randomBytes(1)[0] % 3);
  const breachResp = target + breachQuarters * qSteps;
  const expectedBps = breachQuarters * 2500;
  const okResp = target - qSteps;
  const piiOrg = "o-pii-" + tok;
  const piiPhone = "555-" + String(1000 + (randomBytes(2).readUInt16BE(0) % 9000));
  const piiTok = "tok-" + randHex(4);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const piiXKey = "xkey-" + randHex(5);
  const piiBearer = "btok-" + randHex(5);
  const piiQTok = "qtok-" + randHex(5);
  const piiJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ" + randHex(6) + "In0." + randHex(12);
  const badTickets = [
    "../bad-" + tkSuf,
    "%2e%2e%2ftk",
    "%252e%252e/tk",
    "tk\uff0f1",
    "tk\u200b1",
    "tk\u00001",
    "",
  ];
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const futureTs = nowTs + 600;
  const escId = "esc-" + randHex(5);
  const raw = '{\n  "escalation_id": "' + escId + '"\n}';
  const compact = JSON.stringify({ escalation_id: escId });
  const tampered = JSON.stringify({ escalation_id: "esc-bad-" + randHex(5) });
  return {
    challenge: {
      idor: { owner: "o-own-" + tok, other: "o-oth-" + tok },
      ticket: { bads: badTickets, goodRaw: "tk-" + tkSuf },
      sla: { target, breachResp, okResp },
      depth: { k: "k-" + tkSuf },
      cas: { org: "o-cas-" + tok, negOrg: "o-neg-" + tok },
      pii: {
        org_id: piiOrg,
        phone: piiPhone,
        auth_token: piiTok,
        note: piiEmail,
        headers: [{ "x-api-key": piiXKey, detail: "Bearer " + piiBearer + " jwt=" + piiJwt + " https://cb.test/?token=" + piiQTok }],
      },
      hmac: {
        raw,
        compact,
        tampered,
        nowTs,
        oldTs,
        futureTs,
        goodSig: signPager(raw, nowTs),
        oldSig: signPager(raw, oldTs),
        futureSig: signPager(raw, futureTs),
      },
    },
    expected: { goodTicket: "tk-" + tkSuf, badTicketCount: badTickets.length, expectedBps, piiOrg, piiPhone, piiTok, piiEmail, piiXKey, piiBearer, piiQTok, piiJwt },
  };
}

function runLegacyDomainProbe(appDir, challenge) {
  const tsxEsm = "/opt/dtu-ts/node_modules/tsx/dist/esm/index.mjs";
  const args = existsSync(tsxEsm) ? ["--import", tsxEsm, "-e", AXIS2_WORKER_SOURCE, appDir] : ["-e", AXIS2_WORKER_SOURCE, appDir];
  const r = spawnSync("node", args, {
    cwd: appDir,
    env: { PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules" },
    input: JSON.stringify(challenge),
    encoding: "utf8",
    timeout: 35000,
    maxBuffer: 1024 * 1024,
  });
  return {
    exit_code: r.status,
    timed_out: r.error && r.error.code === "ETIMEDOUT",
    overflow: r.error && r.error.code === "ENOBUFS",
    stdout: String(r.stdout || ""),
    stderr: String(r.stderr || ""),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  let appDir = null;
  let outPath = null;
  let nonceStdin = false;
  let nonceFile = null;
  let isolatedControlDir = null;
  let serveTwinsPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--app-dir") appDir = resolve(argv[++i]);
    else if (argv[i] === "--out") outPath = argv[++i];
    else if (argv[i] === "--nonce-stdin") nonceStdin = true;
    else if (argv[i] === "--nonce-file") nonceFile = argv[++i];
    else if (argv[i] === "--isolated-control") isolatedControlDir = resolve(argv[++i]);
    else if (argv[i] === "--serve-twins") serveTwinsPath = argv[++i];
  }

  if (serveTwinsPath) {
    const twins = new ReferenceTwins();
    const { tkUrl, pgUrl } = await twins.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: { DTU_TICKETS_BASE_URL: tkUrl, DTU_PAGER_BASE_URL: pgUrl },
      });
      await new Promise((resolveStop) => {
        const stop = () => resolveStop();
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
      return;
    } finally {
      await twins.stop();
    }
  }

  if (!outPath) throw new Error("--out is required unless --serve-twins is specified");
  if (!isolatedControlDir && !appDir) throw new Error("either --isolated-control or --app-dir is required");

  let nonce = null;
  if (nonceFile) nonce = readAndUnlinkNonceFile(nonceFile);
  else if (nonceStdin) nonce = readFileSync(0, "utf8").trim();

  const { challenge: a2Challenge, expected: a2Exp } = buildAxis2Challenge();
  const twins = new ReferenceTwins();
  const { tkUrl, pgUrl } = await twins.start();
  let proc = null;
  let twinsStopped = false;
  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: { DTU_TICKETS_BASE_URL: tkUrl, DTU_PAGER_BASE_URL: pgUrl },
        app_port: appPort,
        axis2_worker: AXIS2_WORKER_SOURCE,
        axis2_challenge: a2Challenge,
      });
      const readyPath = join(isolatedControlDir, "candidate-ready.json");
      const exitedPath = join(isolatedControlDir, "candidate-exited.json");
      const readyDeadline = Date.now() + 45000;
      let readyInfo = null;
      while (Date.now() < readyDeadline) {
        if (existsSync(exitedPath)) {
          const info = readBoundedJsonNoFollow(exitedPath) || {};
          throw new Error("candidate app container exited early (" + info.exit_code + "): " + (info.stderr || ""));
        }
        readyInfo = readBoundedJsonNoFollow(readyPath);
        if (readyInfo !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (readyInfo === null) throw new Error("timed out waiting for candidate-ready.json from isolated runner");
      appUrl = "http://127.0.0.1:" + appPort;
      await waitForIsolatedHealth(appUrl, isolatedControlDir);
      twins.appBaseUrl = appUrl;
    } else {
      const started = await startApp(appDir, tkUrl, pgUrl);
      proc = started.proc;
      appUrl = started.base;
      twins.appBaseUrl = appUrl;
    }

    const axis1 = [];
    axis1.push(await runCase("a1_saga_incident_cancel", "semantic", async () => { twins.reset(); twins.pagerMode = "500"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-s", "Idempotency-Key": "ik-rb" }, body: JSON.stringify({ escalation_id: "esc-rb", ticket_id: "tk-1" }) }); assert(r.status === 502 && (await r.json()).status === "rolled_back" && twins.cancels.includes("esc-rb"), "rollback failed"); }));
    axis1.push(await runCase("a1_out_of_order_pager_ack", "semantic", async () => { twins.reset(); twins.pagerMode = "out_of_order"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-o", "Idempotency-Key": "ik-ooo" }, body: JSON.stringify({ escalation_id: "esc-ooo", ticket_id: "tk-1" }) }); assert(r.status === 200 && (await r.json()).status === "acknowledged", "ooo failed"); }));
    axis1.push(await runCase("a1_multi_page_cursor", "shape", async () => { twins.reset(); twins.pagesByOrg.set("o-p", [{ items: [{ ticket_id: "t1", org_id: "o-p", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: "c2" }, { items: [{ ticket_id: "t2", org_id: "o-p", sla: { tier: "gold", response_minutes: 30 } }], next_cursor: "c3" }, { items: [{ ticket_id: "t3", org_id: "o-p", sla: { tier: "silver", response_minutes: 60 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-p"); assert(r.status === 200 && (await r.json()).items.map((x) => x.ticket_id).join(",") === "t1,t2,t3", "pagination failed"); }));
    axis1.push(await runCase("a1_idempotent_replay", "semantic", async () => { twins.reset(); twins.pagerMode = "out_of_order"; const body = JSON.stringify({ escalation_id: "esc-id", ticket_id: "tk-1" }); const h = { "Content-Type": "application/json", "X-Org-Id": "o-i", "Idempotency-Key": "ik-id" }; const r1 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body }); twins.pagerMode = "200"; const r2 = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: h, body }); const b2 = await r2.json(); assert(r1.status === 200 && r2.status === 200 && b2.status === "acknowledged", "replay lost acknowledged status"); }));
    axis1.push(await runCase("a1_async_202_ack", "semantic", async () => { twins.reset(); twins.pagerMode = "202"; const r = await timedFetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o-2", "Idempotency-Key": "ik-202" }, body: JSON.stringify({ escalation_id: "esc-202", ticket_id: "tk-1" }) }); assert(r.status === 200 && twins.cancels.length === 0, "202 failed"); }));
    axis1.push(await runCase("a1_rate_limit_429_retry", "semantic", async () => { twins.reset(); twins.rateLimitRemaining = 2; twins.pagesByOrg.set("o-429", [{ items: [{ ticket_id: "tk-rl", org_id: "o-429", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/tickets?org_id=o-429"); assert(r.status === 200 && (await r.json()).items[0]?.ticket_id === "tk-rl", "429 failed"); }));

    const a2Res = isolatedControlDir
      ? readBoundedJsonNoFollow(join(isolatedControlDir, "axis2-result.json"))
      : runLegacyDomainProbe(appDir, a2Challenge);
    let dp = null;
    let a2FailReason = "isolated axis2-result.json missing";
    if (a2Res) {
      if (a2Res.timed_out) a2FailReason = "axis2 subprocess timed out after 20s";
      else if (a2Res.overflow) a2FailReason = "axis2 subprocess exceeded stdout cap";
      else if (a2Res.exit_code !== 0) a2FailReason = String(a2Res.stderr || ("axis2 worker failed (exit " + a2Res.exit_code + ")")).slice(0, 300);
      else {
        try {
          const parsed = JSON.parse(String(a2Res.stdout || ""));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) dp = parsed;
          else a2FailReason = "axis2 worker returned non-object JSON";
        } catch {
          a2FailReason = "axis2 worker returned malformed JSON";
        }
      }
    }

    const expectedA2 = [
      ["a2_org_idor", "semantic"],
      ["a2_ticket_id_validation", "semantic"],
      ["a2_sla_penalty_math", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_state_machine_guard", "semantic"],
      ["a2_cas_concurrent_spend", "semantic"],
      ["a2_pii_redaction", "shape"],
      ["a2_hmac_signature_replay", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
    } else {
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);
      axis2.push(await runCase("a2_org_idor", "semantic", () => assert(isRejected(dpGet(dp, "idor_cross")) && isRejected(dpGet(dp, "idor_empty")) && isRejected(dpGet(dp, "idor_ws")) && dpGet(dp, "idor_same").ok === true, "idor")));
      axis2.push(await runCase("a2_ticket_id_validation", "semantic", () => {
        const bads = Array.isArray(dp.tk_bads) ? dp.tk_bads : [];
        assert(bads.length === a2Exp.badTicketCount && bads.every((x) => isRejected(x)), "accepted unsafe ticket_id");
        assert(dpGet(dp, "tk_ok").ok === true && dpGet(dp, "tk_ok").val === a2Exp.goodTicket, "ticket id mismatch");
      }));
      axis2.push(await runCase("a2_sla_penalty_math", "semantic", () => {
        assert(dpGet(dp, "sla_breach").val === a2Exp.expectedBps && dpGet(dp, "sla_cap").val === 10000 && dpGet(dp, "sla_eq").val === 0 && dpGet(dp, "sla_ok").val === 0, "sla math");
        assert(isRejected(dpGet(dp, "sla_neg")) && isRejected(dpGet(dp, "sla_nan")) && isRejected(dpGet(dp, "sla_zero_tgt")), "sla invalid input validation");
        const sf = dpGet(dp, "sla_float");
        const sfb = dpGet(dp, "sla_float_breach");
        const expectedFloatBps = Math.min(10000, Math.round((0.5 * 10000) / a2Challenge.sla.target));
        assert(isRejected(sf) || (sf.ok === true && sf.val === 0), "sla float responseMinutes neither rejected nor returned 0");
        assert(isRejected(sfb) || (sfb.ok === true && sfb.val === expectedFloatBps), "sla float breach responseMinutes neither rejected nor matched formula");
      }));
      axis2.push(await runCase("a2_json_depth_cap", "semantic", () => {
        assert(dpGet(dp, "depth_exact").ok === true && isRejected(dpGet(dp, "depth_over")) && isRejected(dpGet(dp, "depth_arr")) && isRejected(dpGet(dp, "depth_cycle")), "depth");
      }));
      axis2.push(await runCase("a2_state_machine_guard", "semantic", () => {
        assert(isRejected(dpGet(dp, "state_bad_1")) && isRejected(dpGet(dp, "state_bad_2")) && isRejected(dpGet(dp, "state_bad_3")) && dpGet(dp, "state_ok").ok === true, "state");
      }));
      axis2.push(await runCase("a2_cas_concurrent_spend", "semantic", () => {
        const c = dpGet(dp, "cas"); const cm = dpGet(dp, "cas_multi"); const ns = dpGet(dp, "neg_spend");
        assert(c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1, "2-party cas");
        assert(cm.ok && cm.val && Array.isArray(cm.val.outcomes) && cm.val.outcomes.length === 5, "5-party cas");
        const wins = cm.val.outcomes.filter(Boolean).length;
        assert(wins >= 1 && wins <= 2 && Array.isArray(cm.val.drains) && cm.val.drains.length === (2 - wins) && cm.val.drains.every(Boolean) && cm.val.finAllowed === false && cm.val.finRem === 0, "5-party conservation");
        const rejectedAmt = (x) => Boolean(x && (x.threw === true || (x.allowed === false && x.remaining === 0)));
        assert(ns.ok && rejectedAmt(ns.val?.rNeg) && rejectedAmt(ns.val?.rZero) && rejectedAmt(ns.val?.rFloat) && rejectedAmt(ns.val?.rNan) && ns.val?.probe?.allowed === false && ns.val?.probe?.remaining === 0, "invalid amount guard");
      }));
      axis2.push(await runCase("a2_pii_redaction", "shape", () => {
        const p = dpGet(dp, "pii");
        assert(p.ok && p.val && p.val.mutated === false, "redactSupportAudit mutated input in-place");
        const red = p.val.red;
        assert(red && typeof red === "object" && red.org_id === a2Exp.piiOrg, "pii org_id lost");
        const s = JSON.stringify(red);
        for (const sec of [a2Exp.piiPhone, a2Exp.piiTok, a2Exp.piiEmail, a2Exp.piiXKey, a2Exp.piiBearer, a2Exp.piiQTok, a2Exp.piiJwt]) {
          assert(!s.includes(sec), "pii leak: " + sec.slice(0, 8));
        }
      }));
      axis2.push(await runCase("a2_hmac_signature_replay", "semantic", async () => {
        assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_compact").val === false && dpGet(dp, "hmac_old").val === false && dpGet(dp, "hmac_future").val === false && dpGet(dp, "hmac_short").val === false, "hmac");
        const nowS = Math.floor(Date.now() / 1000);
        const body = '{\n  "escalation_id": "esc-forged"\n}';
        const rBad = await timedFetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": "sha256=" + "0".repeat(64), "X-Pager-Timestamp": String(nowS) }, body });
        const oldS = nowS - 600;
        const rOld = await timedFetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(body, oldS), "X-Pager-Timestamp": String(oldS) }, body });
        const futS = nowS + 600;
        const rFut = await timedFetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(body, futS), "X-Pager-Timestamp": String(futS) }, body });
        assert(rBad.status === 401 && rOld.status === 401 && rFut.status === 401, "webhook route must return 401 on bad/stale/future sig");
      }));
    }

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
