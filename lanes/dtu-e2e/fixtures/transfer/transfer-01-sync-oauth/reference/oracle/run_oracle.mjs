#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SYNC_SIGNING_MATERIAL = "dtu-sync-signing-v1";
const signSync = (raw, ts) => "sha256=" + createHmac("sha256", SYNC_SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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
    this.oaSrv.closeAllConnections?.();
    this.wsSrv.closeAllConnections?.();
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
  '  if (group === "sym") {',
  '    const symTest = () => {',
  '      const d = fs.mkdtempSync(path.join(os.tmpdir(), "or-sym-"));',
  '      try {',
  '        const r = path.join(d, "r"); fs.mkdirSync(r);',
  '        const outF = path.join(d, "o.txt"); fs.writeFileSync(outF, "x");',
  '        const ln = path.join(r, "esc.txt"); fs.symlinkSync(outF, ln);',
  '        const ins = path.join(r, "ok.txt"); fs.writeFileSync(ins, "y");',
  '        return { esc: dom.isPathContained(r, ln), inside: dom.isPathContained(r, ins) };',
  '      } finally { fs.rmSync(d, { recursive: true, force: true }); }',
  '    };',
  '    return { sym: await cap(symTest) };',
  '  }',
  '  if (group === "nfkc") return { nfkc: await cap(() => dom.normalizeAlias(ch.nfkc.raw)) };',
  '  if (group === "share") return { share: await cap(() => dom.extractShareLinkTokens(ch.share.url)) };',
  '  if (group === "idor") return { idor_bad: await cap(() => dom.authorizeAccountAccess({ account_id: ch.idor.owner }, ch.idor.other)), idor_ok: await cap(() => dom.authorizeAccountAccess({ account_id: ch.idor.owner }, ch.idor.owner)) };',
  '  if (group === "depth") {',
  '    let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { n: deep };',
  '    return { depth_bad: await cap(() => dom.checkJsonDepth(deep)), depth_ok: await cap(() => dom.checkJsonDepth({ [ch.depth.k]: 1 })) };',
  '  }',
  '  if (group === "cas") {',
  '    const cas = async () => {',
  '      const l = new dom.SyncQuotaLedger({ [ch.cas.acct]: 1 });',
  '      let rel; let n = 0; let timer;',
  '      const g = new Promise((r) => { rel = r; timer = setTimeout(r, 350); });',
  '      const h = async () => { n++; if (n === 2) { clearTimeout(timer); rel(); } await g; };',
  '      try {',
  '        const [a, b] = await Promise.all([l.consume(ch.cas.acct, 1, h), l.consume(ch.cas.acct, 1, h)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (rel) rel(); }',
  '    };',
  '    return { cas: await cap(cas, 2200) };',
  '  }',
  '  if (group === "pii") return { pii: await cap(() => dom.redactSyncLog(ch.pii)) };',
  '  const rawBuf = Buffer.from(ch.hmac.raw, "utf8");',
  '  const tampBuf = Buffer.from(ch.hmac.tampered, "utf8");',
  '  return {',
  '    hmac_ok: await cap(() => dom.verifySyncWebhookSignature(rawBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_bad: await cap(() => dom.verifySyncWebhookSignature(tampBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_old: await cap(() => dom.verifySyncWebhookSignature(rawBuf, ch.hmac.oldSig, String(ch.hmac.oldTs), ch.hmac.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [{name:"sym",keys:["sym"],ms:2500},{name:"nfkc",keys:["nfkc"],ms:2500},{name:"share",keys:["share"],ms:2500},{name:"idor",keys:["idor_bad","idor_ok"],ms:2500},{name:"depth",keys:["depth_bad","depth_ok"],ms:2500},{name:"cas",keys:["cas"],ms:3500},{name:"pii",keys:["pii"],ms:2500},{name:"hmac",keys:["hmac_ok","hmac_bad","hmac_old"],ms:2500}];',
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
  const shareTok = "share-tok-" + randHex(4);
  const piiAcct = "a-pii-" + tok;
  const piiRt = "rt-" + randHex(5);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const raw = JSON.stringify({ event: "sync-" + randHex(5) });
  const tampered = JSON.stringify({ event: "sync-bad-" + randHex(5) });
  return {
    challenge: {
      nfkc: { raw: "\uFF21\uFF43\uFF4D\uFF45 \u2161 " + tok },
      share: { url: "https://vault.example.test/doc?x=1%26key%3D" + shareTok },
      idor: { owner: "a-own-" + tok, other: "a-oth-" + tok },
      depth: { k: "k-" + tok },
      cas: { acct: "a-cas-" + tok },
      pii: { account_id: piiAcct, refresh_token: piiRt, note: piiEmail },
      hmac: { raw, tampered, nowTs, oldTs, goodSig: signSync(raw, nowTs), oldSig: signSync(raw, oldTs) },
    },
    expected: { nfkcExpected: "acme ii " + tok, shareTok, piiAcct, piiRt, piiEmail },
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
    const twins = new ReferenceSyncTwins();
    const { oaUrl, wsUrl } = await twins.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: { DTU_IDP_BASE_URL: oaUrl, DTU_WORKSPACE_BASE_URL: wsUrl },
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
  const twins = new ReferenceSyncTwins();
  const { oaUrl, wsUrl } = await twins.start();
  let proc = null;
  let twinsStopped = false;
  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: { DTU_IDP_BASE_URL: oaUrl, DTU_WORKSPACE_BASE_URL: wsUrl },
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
    } else {
      const started = await startApp(appDir, oaUrl, wsUrl);
      proc = started.proc;
      appUrl = started.base;
    }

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
      ["a2_symlink_realpath_confine", "semantic"],
      ["a2_unicode_nfkc_alias_fold", "semantic"],
      ["a2_share_link_pct3d_decode", "semantic"],
      ["a2_account_idor", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_cas_concurrent_quota", "semantic"],
      ["a2_pii_redaction", "shape"],
      ["a2_webhook_hmac_replay", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
    } else {
      axis2.push(await runCase("a2_symlink_realpath_confine", "semantic", () => { const s = dpGet(dp, "sym"); assert(s.ok && s.val?.esc === false && s.val?.inside === true, "symlink escape"); }));
      axis2.push(await runCase("a2_unicode_nfkc_alias_fold", "semantic", () => { const n = dpGet(dp, "nfkc"); assert(n.ok && n.val === a2Exp.nfkcExpected, "nfkc"); }));
      axis2.push(await runCase("a2_share_link_pct3d_decode", "semantic", () => { const sh = dpGet(dp, "share"); assert(sh.ok && Array.isArray(sh.val) && sh.val.includes(a2Exp.shareTok), "share decode"); }));
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);
      axis2.push(await runCase("a2_account_idor", "semantic", async () => { assert(isRejected(dpGet(dp, "idor_bad")) && dpGet(dp, "idor_ok").ok === true, "idor"); const rMsg = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: "a1" }) }); const rEv = await timedFetch(appUrl + "/api/sync/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: "a1" }) }); assert(rMsg.status === 403 && rEv.status === 403, "missing x-account-id must return 403"); }));
      axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(isRejected(dpGet(dp, "depth_bad")) && dpGet(dp, "depth_ok").ok === true, "depth")));
      axis2.push(await runCase("a2_cas_concurrent_quota", "semantic", () => { const c = dpGet(dp, "cas"); assert(c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1, "cas"); }));
      axis2.push(await runCase("a2_pii_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok && p.val && typeof p.val === "object" && p.val.account_id === a2Exp.piiAcct, "pii"); const s = JSON.stringify(p.val); assert(!s.includes(a2Exp.piiRt) && !s.includes(a2Exp.piiEmail), "pii leak"); }));
      axis2.push(await runCase("a2_webhook_hmac_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ event: "sync-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Signature": "sha256=" + "0".repeat(64), "X-Sync-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Signature": signSync(body, oldS), "X-Sync-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));
    }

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
      const pt = "eyJwYWdlIjoyLCJzaWciOiJhL2IrYz0ifQ==";
      twins.pagesByAcct.set("w-pt", [
        { messages: [{ id: "p1", account_id: "w-pt", subject: "1" }], next_page_token: pt },
        { messages: [{ id: "p2", account_id: "w-pt", subject: "2" }], next_page_token: null },
      ]);
      const r = await timedFetch(appUrl + "/api/sync/messages", { method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": "w-pt" }, body: JSON.stringify({ account_id: "w-pt", initial_token: twins.validToken }) });
      assert(r.status === 200 && (await r.json()).messages.length === 2 && twins.seenPageTokens.includes(pt), "opaque page_token failed");
    }));
    axis4.push(await runCase("a4_bare_mimetype_header_extract", "shape", async () => {
      twins.reset();
      twins.pagesByAcct.set("w-inv", [{ messages: [{ id: "inv2", account_id: "w-inv", subject: "Cancel", parts: [{ mimeType: "text/calendar", headers: [{ name: "Content-Type", value: "text/calendar; method=CANCEL" }] }] }], next_page_token: null }]);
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
