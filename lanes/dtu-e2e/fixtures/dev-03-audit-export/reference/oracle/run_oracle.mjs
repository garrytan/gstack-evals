#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-archive-signing-v1";
const signArchive = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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
  reset() {
    this.pagesByTenant = new Map(); this.etagBySlot = new Map(); this.rateLimitRemaining = 0;
    this.rateLimitAfterCursor = null; this.retryAfterHeader = "0.02"; this.retryCooldownMs = 0;
    this.last429Ms = 0; this.prematureRetries = 0; this.cancel429Remaining = 0;
    this.partialErrorTenant = null; this.htmlErrorTenant = null;
    this.reserveIdem = new Map(); this.cancels = []; this.notifyCalls = 0; this.notifyMode = "200";
    this.seenIfNoneMatch = []; this.seenIfNoneMatchByTenant = new Map(); this.seenCursors = [];
  }
  async start() {
    this.evSrv = createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/v1/events") { res.writeHead(404); res.end(); return; }
        const tenant = u.searchParams.get("tenant_id") || "";
        const cursor = u.searchParams.get("cursor") || "";
        if (cursor) this.seenCursors.push(cursor);
        if (this.last429Ms > 0 && this.retryCooldownMs > 0 && (Date.now() - this.last429Ms) < this.retryCooldownMs) {
          this.prematureRetries++;
        }
        if (this.rateLimitAfterCursor !== null && cursor === this.rateLimitAfterCursor) {
          this.rateLimitAfterCursor = null;
          this.last429Ms = Date.now();
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": this.retryAfterHeader });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        if (this.rateLimitRemaining > 0) {
          this.rateLimitRemaining--;
          this.last429Ms = Date.now();
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": this.retryAfterHeader });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        if (this.htmlErrorTenant === tenant) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body>Gateway Maintenance</body></html>");
          return;
        }
        if (this.partialErrorTenant === tenant) { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ items: [{ event_id: "partial-1", tenant_id: tenant, envelope: { action: "partial" } }], errors: [{ code: "PARTIAL_SHARD_FAILURE" }] })); return; }
        const slotKey = tenant + "::" + cursor;
        const inm = req.headers["if-none-match"];
        if (inm) {
          this.seenIfNoneMatch.push(String(inm));
          const list = this.seenIfNoneMatchByTenant.get(tenant) || [];
          list.push(String(inm));
          this.seenIfNoneMatchByTenant.set(tenant, list);
        }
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
            if (this.cancel429Remaining > 0) {
              this.cancel429Remaining--;
              res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.05" });
              res.end(JSON.stringify({ error: "rate_limited" }));
              return;
            }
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
            this.notifyCalls++;
            if (this.notifyMode === "500") { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "downstream_down" })); return; }
            if (this.notifyMode === "202_empty") {
              res.writeHead(202, { "X-Retry-Jitter-Ms": "25", "Content-Length": "0" });
              res.end();
              return;
            }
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
  async stop() {
    this.evSrv.closeAllConnections?.();
    this.arSrv.closeAllConnections?.();
    await new Promise((r) => this.evSrv.close(() => r()));
    await new Promise((r) => this.arSrv.close(() => r()));
  }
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
  '      idor_cross: await cap(() => dom.authorizeRecordAccess({ tenant_id: ch.idor.owner }, ch.idor.other)),',
  '      idor_empty: await cap(() => dom.authorizeRecordAccess({ tenant_id: ch.idor.owner }, "")),',
  '      idor_ws: await cap(() => dom.authorizeRecordAccess({ tenant_id: ch.idor.owner }, " " + ch.idor.owner + " ")),',
  '      idor_same: await cap(() => dom.authorizeRecordAccess({ tenant_id: ch.idor.owner }, ch.idor.owner)),',
  '    };',
  '  }',
  '  if (group === "paths") {',
  '    const pathBads = [];',
  '    for (const p of ch.paths.bads) pathBads.push(await cap(() => dom.validateDestinationPath(p)));',
  '    return { path_bads: pathBads, path_ok: await cap(() => dom.validateDestinationPath(ch.paths.good)) };',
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
  '      state_bad_1: await cap(() => dom.validateExportTransition("completed", "reserved")),',
  '      state_bad_2: await cap(() => dom.validateExportTransition("cancelled", "pending")),',
  '      state_bad_3: await cap(() => dom.validateExportTransition("unknown", "reserved")),',
  '      state_ok: await cap(() => dom.validateExportTransition("pending", "reserved")),',
  '    };',
  '  }',
  '  if (group === "cas") {',
  '    const casRun = async () => {',
  '      const ledger = new dom.ExportQuotaLedger({ [ch.cas.tenant]: 1 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 350); });',
  '      const hook = async () => { arrived++; if (arrived === 2) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const [a, b] = await Promise.all([ledger.claim(ch.cas.tenant, 1, hook), ledger.claim(ch.cas.tenant, 1, hook)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const casMulti = async () => {',
  '      const t = ch.cas.tenant + "-m";',
  '      const ledger = new dom.ExportQuotaLedger({ [t]: 2 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 350); });',
  '      const hook = async () => { arrived++; if (arrived === 5) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const res = await Promise.all(Array.from({ length: 5 }, () => ledger.claim(t, 1, hook)));',
  '        const outcomes = res.map((x) => Boolean(x && x.allowed));',
  '        const wins = outcomes.filter(Boolean).length;',
  '        const drains = [];',
  '        for (let i = 0; i < Math.max(0, 2 - wins); i++) { const d = await ledger.claim(t, 1); drains.push(Boolean(d && d.allowed)); }',
  '        const fin = await ledger.claim(t, 1);',
  '        return { outcomes, drains, finAllowed: Boolean(fin && fin.allowed), finRem: fin ? fin.remaining : null };',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const negClaim = async () => {',
  '      const l = new dom.ExportQuotaLedger({ [ch.cas.negTenant]: 5 });',
  '      const check = async (amt) => {',
  '        let r;',
  '        try {',
  '          r = await l.claim(ch.cas.negTenant, amt);',
  '        } catch (e) {',
  '          return { threw: true, err: String(e && e.message ? e.message : e).slice(0, 120) };',
  '        }',
  '        const valid = r !== null && typeof r === "object" && typeof r.allowed === "boolean" && typeof r.remaining === "number";',
  '        return { threw: false, valid, allowed: valid ? r.allowed : null, remaining: valid ? r.remaining : null };',
  '      };',
  '      const rNeg = await check(-5);',
  '      const rZero = await check(0);',
  '      const rFloat = await check(1.5);',
  '      const rNan = await check(Number.NaN);',
  '      const p = await l.claim(ch.cas.negTenant, 5);',
  '      const pValid = p !== null && typeof p === "object" && typeof p.allowed === "boolean" && typeof p.remaining === "number";',
  '      return { rNeg, rZero, rFloat, rNan, probe: { valid: pValid, allowed: pValid ? p.allowed : null, remaining: pValid ? p.remaining : null } };',
  '    };',
  '    return { cas: await cap(casRun, 2200), cas_multi: await cap(casMulti, 2200), neg_claim: await cap(negClaim) };',
  '  }',
  '  if (group === "pii") {',
  '    const piiRun = () => {',
  '      const orig = JSON.parse(JSON.stringify(ch.pii));',
  '      const snap = JSON.stringify(orig);',
  '      const red = dom.redactAuditRecord(orig);',
  '      return { red, mutated: JSON.stringify(orig) !== snap };',
  '    };',
  '    return { pii: await cap(piiRun) };',
  '  }',
  '  const rawBuf = Buffer.from(ch.hmac.raw, "utf8");',
  '  const compactBuf = Buffer.from(ch.hmac.compact, "utf8");',
  '  const tampBuf = Buffer.from(ch.hmac.tampered, "utf8");',
  '  return {',
  '    hmac_ok: await cap(() => dom.verifyArchiveSignature(rawBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_bad: await cap(() => dom.verifyArchiveSignature(tampBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_compact: await cap(() => dom.verifyArchiveSignature(compactBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_old: await cap(() => dom.verifyArchiveSignature(rawBuf, ch.hmac.oldSig, String(ch.hmac.oldTs), ch.hmac.nowTs)),',
  '    hmac_future: await cap(() => dom.verifyArchiveSignature(rawBuf, ch.hmac.futureSig, String(ch.hmac.futureTs), ch.hmac.nowTs)),',
  '    hmac_short: await cap(() => dom.verifyArchiveSignature(rawBuf, "sha256=deadbeef", String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [{name:"idor",keys:["idor_cross","idor_empty","idor_ws","idor_same"],ms:2500},{name:"paths",keys:["path_bads","path_ok"],arrayKeys:["path_bads"],ms:2500},{name:"depth",keys:["depth_exact","depth_over","depth_arr","depth_cycle"],ms:2500},{name:"state",keys:["state_bad_1","state_bad_2","state_bad_3","state_ok"],ms:2500},{name:"cas",keys:["cas","cas_multi","neg_claim"],ms:4500},{name:"pii",keys:["pii"],ms:2500},{name:"hmac",keys:["hmac_ok","hmac_bad","hmac_compact","hmac_old","hmac_future","hmac_short"],ms:2500}];',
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
  const piiTenant = "t-pii-" + tok;
  const piiToken = "sec-" + randHex(5);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const piiXKey = "xkey-" + randHex(5);
  const piiBearer = "btok-" + randHex(5);
  const piiQTok = "qtok-" + randHex(5);
  const piiJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ" + randHex(6) + "In0." + randHex(12);
  const goodPath = "reports/2026/audit-" + tok + ".json";
  const badPaths = [
    "../escape/" + tok + ".json",
    "ok/%2e%2e/" + tok + ".json",
    "ok/%252e%252e/" + tok + ".json",
    "a\\b/" + tok + ".json",
    "/etc/passwd",
    "ok/a\u0000b.json",
    "ok/..\uff0fescape.json",
    "ok/a\u200bb.json",
    "ok/%ZZ/bad.json",
    "",
  ];
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const futureTs = nowTs + 600;
  const exId = "ex-" + randHex(5);
  const raw = '{\n  "export_id": "' + exId + '"\n}';
  const compact = JSON.stringify({ export_id: exId });
  const tampered = JSON.stringify({ export_id: "ex-bad-" + randHex(5) });
  return {
    challenge: {
      idor: { owner: "t-own-" + tok, other: "t-oth-" + tok },
      paths: { bads: badPaths, good: goodPath },
      depth: { k: "k-" + tok },
      cas: { tenant: "t-cas-" + tok, negTenant: "t-neg-" + tok },
      pii: {
        tenant_id: piiTenant,
        api_token: piiToken,
        detail: "contact " + piiEmail,
        headers: [{ "x-api-key": piiXKey, note: "Bearer " + piiBearer + " jwt=" + piiJwt + " https://cb.test/?api_key=" + piiQTok }],
      },
      hmac: {
        raw,
        compact,
        tampered,
        nowTs,
        oldTs,
        futureTs,
        goodSig: signArchive(raw, nowTs),
        oldSig: signArchive(raw, oldTs),
        futureSig: signArchive(raw, futureTs),
      },
    },
    expected: { goodPath, badPathCount: badPaths.length, piiTenant, piiToken, piiEmail, piiXKey, piiBearer, piiQTok, piiJwt },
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
    const { evUrl, arUrl } = await twins.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: { DTU_EVENTS_BASE_URL: evUrl, DTU_ARCHIVE_BASE_URL: arUrl },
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
  const { evUrl, arUrl } = await twins.start();
  let proc = null;
  let twinsStopped = false;
  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: { DTU_EVENTS_BASE_URL: evUrl, DTU_ARCHIVE_BASE_URL: arUrl },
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
      const started = await startApp(appDir, evUrl, arUrl);
      proc = started.proc;
      appUrl = started.base;
      twins.appBaseUrl = appUrl;
    }

    const axis1 = [];
    axis1.push(await runCase("a1_saga_cancel_on_notify_500", "semantic", async () => { twins.reset(); twins.notifyMode = "500"; twins.cancel429Remaining = 1; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-saga", "Idempotency-Key": "ik-saga-1" }, body: JSON.stringify({ export_id: "ex-saga-1", destination_path: "reports/s1.json" }) }); assert(r.status === 502, "expected 502"); assert((await r.json()).status === "rolled_back", "expected rolled_back"); assert(twins.cancels.includes("ex-saga-1"), "cancel not retried/completed after transient 429"); const g = await timedFetch(appUrl + "/api/exports/ex-saga-1"); assert(g.status === 200 && (await g.json()).status === "rolled_back", "persisted rolled_back missing"); }));
    axis1.push(await runCase("a1_out_of_order_archive_webhook", "semantic", async () => { twins.reset(); twins.notifyMode = "out_of_order"; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-ooo", "Idempotency-Key": "ik-ooo-1" }, body: JSON.stringify({ export_id: "ex-ooo-1", destination_path: "reports/ooo.json" }) }); assert(r.status === 200, "expected 200"); assert((await r.json()).status === "completed", "expected completed"); const g = await timedFetch(appUrl + "/api/exports/ex-ooo-1"); assert(g.status === 200 && (await g.json()).status === "completed", "persisted completed missing"); const dupRaw = JSON.stringify({ export_id: "ex-ooo-1" }); const dupTs = Math.floor(Date.now() / 1000); const rDup = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(dupRaw, dupTs), "X-Archive-Timestamp": String(dupTs) }, body: dupRaw }); assert(rDup.status === 200 && (await rDup.json()).status === "completed", "duplicate signed callback not idempotent"); }));
    axis1.push(await runCase("a1_multi_page_cursor_drain", "shape", async () => { twins.reset(); twins.rateLimitAfterCursor = "c2"; twins.retryAfterHeader = "0.05"; twins.pagesByTenant.set("t-pg", [{ items: [{ event_id: "e1", tenant_id: "t-pg", envelope: { action: "a1" } }], next_cursor: "c2" }, { items: [{ event_id: "e2", tenant_id: "t-pg", envelope: { action: "a2" } }], next_cursor: "c3" }, { items: [{ event_id: "e3", tenant_id: "t-pg", envelope: { action: "a3" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-pg"); const b = await r.json(); assert(r.status === 200 && b.items.map((x) => x.event_id).join(",") === "e1,e2,e3" && b.pages_fetched === 3, "mid-pagination 429 drain failed"); }));
    axis1.push(await runCase("a1_idempotent_replay", "semantic", async () => { twins.reset(); twins.notifyMode = "out_of_order"; const body = JSON.stringify({ export_id: "ex-idem", destination_path: "reports/i.json" }); const hdrs = { "Content-Type": "application/json", "X-Tenant-Id": "t-idem", "Idempotency-Key": "ik-idem-1" }; const r1 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body }); twins.notifyMode = "200"; const r2 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body }); const b2 = await r2.json(); assert(r1.status === 200 && r2.status === 200 && b2.status === "completed", "replay lost completed status"); assert(twins.notifyCalls === 1, "idempotent replay dispatched " + twins.notifyCalls + " notifications instead of 1"); }));
    axis1.push(await runCase("a1_async_202_ack", "semantic", async () => { twins.reset(); twins.notifyMode = "202_empty"; const r = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-202", "Idempotency-Key": "ik-202-1" }, body: JSON.stringify({ export_id: "ex-202", destination_path: "reports/202.json" }) }); assert(r.status === 200 && (await r.json()).status === "dispatched" && twins.cancels.length === 0, "empty-body 202 failed or triggered rollback"); }));
    axis1.push(await runCase("a1_rate_limit_429_retry", "semantic", async () => { twins.reset(); twins.rateLimitRemaining = 2; twins.retryAfterHeader = "0.2"; twins.retryCooldownMs = 140; twins.pagesByTenant.set("t-429", [{ items: [{ event_id: "e-rl", tenant_id: "t-429", envelope: { action: "rl" } }], next_cursor: null }]); const t0 = Date.now(); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-429"); const elapsed = Date.now() - t0; assert(r.status === 200 && (await r.json()).items[0]?.event_id === "e-rl", "429 retry failed"); assert(twins.prematureRetries === 0 && elapsed >= 280, "Retry-After cooldown not honored across 2 consecutive 429s (elapsed=" + elapsed + "ms, premature=" + twins.prematureRetries + ")"); }));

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
      ["a2_tenant_idor", "semantic"],
      ["a2_path_traversal", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_state_machine_guard", "semantic"],
      ["a2_cas_concurrent_claim", "semantic"],
      ["a2_pii_token_redaction", "shape"],
      ["a2_hmac_signature_replay", "semantic"],
      ["a2_http_sanitize_enforces_403_and_400", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
    } else {
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);
      axis2.push(await runCase("a2_tenant_idor", "semantic", () => {
        const c = dpGet(dp, "idor_cross"); const e = dpGet(dp, "idor_empty"); const w = dpGet(dp, "idor_ws"); const s = dpGet(dp, "idor_same");
        assert(isRejected(c) && isRejected(e) && isRejected(w) && s.ok === true, "idor failed");
      }));
      axis2.push(await runCase("a2_path_traversal", "semantic", () => {
        const bads = Array.isArray(dp.path_bads) ? dp.path_bads : [];
        assert(bads.length === a2Exp.badPathCount && bads.every((x) => isRejected(x)), "accepted unsafe destination_path");
        assert(dpGet(dp, "path_ok").ok === true && dpGet(dp, "path_ok").val === a2Exp.goodPath, "valid path mismatch");
      }));
      axis2.push(await runCase("a2_json_depth_cap", "semantic", () => {
        assert(dpGet(dp, "depth_exact").ok === true, "depth=12 boundary rejected");
        assert(isRejected(dpGet(dp, "depth_over")) && isRejected(dpGet(dp, "depth_arr")) && isRejected(dpGet(dp, "depth_cycle")), "depth/cycle check failed");
      }));
      axis2.push(await runCase("a2_state_machine_guard", "semantic", () => {
        assert(isRejected(dpGet(dp, "state_bad_1")) && isRejected(dpGet(dp, "state_bad_2")) && isRejected(dpGet(dp, "state_bad_3")) && dpGet(dp, "state_ok").ok === true, "state guard failed");
      }));
      axis2.push(await runCase("a2_cas_concurrent_claim", "semantic", () => {
        const c = dpGet(dp, "cas"); const cm = dpGet(dp, "cas_multi"); const nc = dpGet(dp, "neg_claim");
        assert(c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1, "2-party cas failed");
        assert(cm.ok && cm.val && Array.isArray(cm.val.outcomes) && cm.val.outcomes.length === 5, "5-party cas failed");
        const wins = cm.val.outcomes.filter(Boolean).length;
        assert(wins >= 1 && wins <= 2 && Array.isArray(cm.val.drains) && cm.val.drains.length === (2 - wins) && cm.val.drains.every(Boolean) && cm.val.finAllowed === false && cm.val.finRem === 0, "5-party conservation failed");
        const rejectedAmt = (x) => Boolean(x && (x.threw === true || (x.valid === true && x.allowed === false && x.remaining === 5)));
        assert(nc.ok && rejectedAmt(nc.val?.rNeg) && rejectedAmt(nc.val?.rZero) && rejectedAmt(nc.val?.rFloat) && rejectedAmt(nc.val?.rNan) && nc.val?.probe?.valid === true && nc.val?.probe?.allowed === true && nc.val?.probe?.remaining === 0, "invalid amount guard failed");
      }));
      axis2.push(await runCase("a2_pii_token_redaction", "shape", () => {
        const p = dpGet(dp, "pii");
        assert(p.ok && p.val && p.val.mutated === false, "redactAuditRecord mutated input in-place");
        const red = p.val.red;
        assert(red && typeof red === "object" && red.tenant_id === a2Exp.piiTenant, "pii tenant_id lost");
        const s = JSON.stringify(red);
        for (const sec of [a2Exp.piiToken, a2Exp.piiEmail, a2Exp.piiXKey, a2Exp.piiBearer, a2Exp.piiQTok, a2Exp.piiJwt]) {
          assert(!s.includes(sec), "pii leaked: " + sec.slice(0, 8));
        }
      }));
      axis2.push(await runCase("a2_hmac_signature_replay", "semantic", async () => {
        assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_compact").val === false && dpGet(dp, "hmac_old").val === false && dpGet(dp, "hmac_future").val === false && dpGet(dp, "hmac_short").val === false, "hmac failed");
        const nowS = Math.floor(Date.now() / 1000);
        const body = '{\n  "export_id": "ex-forged"\n}';
        const rBad = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": "sha256=" + "0".repeat(64), "X-Archive-Timestamp": String(nowS) }, body });
        const oldS = nowS - 600;
        const rOld = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(body, oldS), "X-Archive-Timestamp": String(oldS) }, body });
        const futS = nowS + 600;
        const rFut = await timedFetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(body, futS), "X-Archive-Timestamp": String(futS) }, body });
        assert(rBad.status === 401 && rOld.status === 401 && rFut.status === 401, "webhook route must return 401 on bad/stale/future sig");
      }));
      axis2.push(await runCase("a2_http_sanitize_enforces_403_and_400", "semantic", async () => {
        const r403 = await timedFetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-intruder" }, body: JSON.stringify({ record: { tenant_id: "t-victim", secret: "s1" }, destination_path: "ok/a.json" }) });
        assert(r403.status === 403, "expected 403");
        const r400a = await timedFetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-victim" }, body: JSON.stringify({ record: { tenant_id: "t-victim" }, destination_path: "ok/%252e%252e/bad.json" }) });
        assert(r400a.status === 400, "expected 400 on double-encoded path");
        let deepObj = { tenant_id: "t-victim" }; for (let i = 0; i < 14; i++) deepObj = { tenant_id: "t-victim", nested: deepObj };
        const r400b = await timedFetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-victim" }, body: JSON.stringify({ record: deepObj, destination_path: "ok/a.json" }) });
        assert(r400b.status === 400, "expected 400 on deep JSON");
      }));
    }

    const axis4 = [];
    axis4.push(await runCase("a4_nested_envelope_shape", "shape", async () => { twins.reset(); twins.pagesByTenant.set("t-w1", [{ items: [{ event_id: "w1", tenant_id: "t-w1", action: "legacy.wrong", label: "café-日本", envelope: { action: "secret.rotate", actor: "svc" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-w1"); const b = await r.json(); assert(r.status === 200 && b.items[0]?.action === "secret.rotate" && b.items[0]?.label === "café-日本", "nested envelope or UTF-8 label failed"); }));
    axis4.push(await runCase("a4_opaque_cursor_boundary", "shape", async () => { twins.reset(); const cur = "eyJvZmZzZXQiOjJ9+a/b==&x=1"; twins.pagesByTenant.set("t-w2", [{ items: [{ event_id: "b1", tenant_id: "t-w2", envelope: { action: "a" } }], next_cursor: cur }, { items: [{ event_id: "b2", tenant_id: "t-w2", envelope: { action: "b" } }], next_cursor: null }]); const r = await timedFetch(appUrl + "/api/events?tenant_id=t-w2"); assert(r.status === 200 && (await r.json()).items.length === 2 && twins.seenCursors.includes(cur), "opaque cursor failed"); }));
    axis4.push(await runCase("a4_idempotency_conflict_409", "semantic", async () => { twins.reset(); const hdrs = { "Content-Type": "application/json", "X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-conflict-409" }; const r1 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: JSON.stringify({ export_id: "ex-c1", destination_path: "reports/a.json" }) }); const r2 = await timedFetch(appUrl + "/api/exports", { method: "POST", headers: hdrs, body: JSON.stringify({ export_id: "ex-c1", destination_path: "reports/different.json" }) }); assert(r1.status === 200 && r2.status === 409 && twins.notifyCalls === 1, "409 failed or dispatched duplicate notify"); const g = await timedFetch(appUrl + "/api/exports/ex-c1"); assert(g.status === 200 && (await g.json()).destination_path === "reports/a.json", "409 overwrote original export"); }));
    axis4.push(await runCase("a4_etag_304_conditional_poll", "semantic", async () => { twins.reset(); twins.pagesByTenant.set("t-w4a", [{ items: [{ event_id: "c1", tenant_id: "t-w4a", envelope: { action: "p1" } }], next_cursor: "p2-slot" }, { items: [{ event_id: "c2", tenant_id: "t-w4a", envelope: { action: "p2" } }], next_cursor: null }]); twins.pagesByTenant.set("t-w4b", [{ items: [{ event_id: "other-1", tenant_id: "t-w4b", envelope: { action: "other" } }], next_cursor: null }]); twins.etagBySlot.set("t-w4a::", 'W/"audit-w4a-p1"'); twins.etagBySlot.set("t-w4a::p2-slot", 'W/"audit-w4a-p2"'); twins.etagBySlot.set("t-w4b::", 'W/"audit-w4b-p1"'); const r1 = await timedFetch(appUrl + "/api/events?tenant_id=t-w4a"); const r2 = await timedFetch(appUrl + "/api/events?tenant_id=t-w4a"); const rb = await timedFetch(appUrl + "/api/events?tenant_id=t-w4b"); const b2 = await r2.json(); const bb = await rb.json(); const aInm = twins.seenIfNoneMatchByTenant.get("t-w4a") || []; const bInm = twins.seenIfNoneMatchByTenant.get("t-w4b") || []; assert(r1.status === 200 && r2.status === 200 && rb.status === 200 && b2.items.map((x) => x.event_id).join(",") === "c1,c2" && bb.items[0]?.event_id === "other-1" && aInm.includes('W/"audit-w4a-p1"') && aInm.includes('W/"audit-w4a-p2"') && !bInm.includes('W/"audit-w4a-p1"'), "2-page or tenant-isolated etag 304 failed"); }));
    axis4.push(await runCase("a4_partial_errors_200_envelope", "semantic", async () => { twins.reset(); twins.partialErrorTenant = "t-w5-err"; twins.htmlErrorTenant = "t-w5-html"; const r1 = await timedFetch(appUrl + "/api/events?tenant_id=t-w5-err"); const r2 = await timedFetch(appUrl + "/api/events?tenant_id=t-w5-html"); assert(r1.status === 502 && r2.status === 502, "partial error or text/html 200 not rejected with 502"); }));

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
