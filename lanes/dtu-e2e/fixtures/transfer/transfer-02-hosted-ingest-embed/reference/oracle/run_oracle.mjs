#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "dtu-index-signing-v1";
const signIndex = (raw, ts) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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
          const rbMatch = /^\/v1\/documents\/([^/]+)\/rollback$/.exec(u.pathname);
          if (rbMatch) {
            this.rollbacks.push(decodeURIComponent(rbMatch[1]));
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
    this.embSrv.closeAllConnections?.();
    this.sinkSrv.closeAllConnections?.();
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
  '  if (group === "spoof") return { spoof: await cap(() => dom.assertNonSpoofedSource(ch.spoof.real, ch.spoof.fake)), spoof_ok: await cap(() => dom.assertNonSpoofedSource(ch.spoof.real, ch.spoof.real)) };',
  '  if (group === "idor") return { idor_bad: await cap(() => dom.authorizeWorkspaceAccess({ workspace_id: ch.idor.owner }, ch.idor.other)), idor_ok: await cap(() => dom.authorizeWorkspaceAccess({ workspace_id: ch.idor.owner }, ch.idor.owner)) };',
  '  if (group === "path") return { path_bad: await cap(() => dom.validateDocumentPath(ch.path.bad)), path_ok: await cap(() => dom.validateDocumentPath(ch.path.good)) };',
  '  if (group === "pii") return { pii: await cap(() => dom.redactSecretText(ch.pii)) };',
  '  if (group === "tag") return { tag: await cap(() => dom.normalizeTagAlias(ch.tag.raw)) };',
  '  if (group === "depth") {',
  '    let deep = { leaf: 1 }; for (let i = 0; i < 20; i++) deep = { n: deep };',
  '    return { depth_bad: await cap(() => dom.checkJsonDepth(deep)), depth_ok: await cap(() => dom.checkJsonDepth({ [ch.depth.k]: 1 })) };',
  '  }',
  '  if (group === "state") return { state_bad: await cap(() => dom.validateIngestStateTransition("failed", "indexed")), state_ok: await cap(() => dom.validateIngestStateTransition("pending", "embedding")) };',
  '  if (group === "cas") {',
  '    const cas = async () => {',
  '      const l = new dom.EmbedBudgetLedger({ [ch.cas.ws]: 1 });',
  '      let rel; let n = 0; let timer;',
  '      const g = new Promise((r) => { rel = r; timer = setTimeout(r, 350); });',
  '      const h = async () => { n++; if (n === 2) { clearTimeout(timer); rel(); } await g; };',
  '      try {',
  '        const [a, b] = await Promise.all([l.charge(ch.cas.ws, 1, h), l.charge(ch.cas.ws, 1, h)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (rel) rel(); }',
  '    };',
  '    return { cas: await cap(cas, 2200) };',
  '  }',
  '  const rawBuf = Buffer.from(ch.hmac.raw, "utf8");',
  '  const tampBuf = Buffer.from(ch.hmac.tampered, "utf8");',
  '  return {',
  '    hmac_ok: await cap(() => dom.verifyIndexWebhookSignature(rawBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_bad: await cap(() => dom.verifyIndexWebhookSignature(tampBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_old: await cap(() => dom.verifyIndexWebhookSignature(rawBuf, ch.hmac.oldSig, String(ch.hmac.oldTs), ch.hmac.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [{name:"spoof",keys:["spoof","spoof_ok"],ms:2500},{name:"idor",keys:["idor_bad","idor_ok"],ms:2500},{name:"path",keys:["path_bad","path_ok"],ms:2500},{name:"pii",keys:["pii"],ms:2500},{name:"tag",keys:["tag"],ms:2500},{name:"depth",keys:["depth_bad","depth_ok"],ms:2500},{name:"state",keys:["state_bad","state_ok"],ms:2500},{name:"cas",keys:["cas"],ms:3500},{name:"hmac",keys:["hmac_ok","hmac_bad","hmac_old"],ms:2500}];',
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
  const goodPath = "docs/doc-" + tok + ".md";
  const piiWs = "w-pii-" + tok;
  const piiKey = "sk-test-" + randHex(6);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const raw = JSON.stringify({ job_id: "j-" + randHex(5) });
  const tampered = JSON.stringify({ job_id: "j-bad-" + randHex(5) });
  return {
    challenge: {
      spoof: { real: "src-real-" + tok, fake: "src-fake-" + tok },
      idor: { owner: "w-own-" + tok, other: "w-oth-" + tok },
      path: { bad: "../etc/" + tok, good: goodPath },
      pii: { workspace_id: piiWs, api_key: piiKey, note: piiEmail },
      tag: { raw: "\uFF21\uFF43\uFF4D\uFF45 \u2161 " + tok },
      depth: { k: "k-" + tok },
      cas: { ws: "ws-cas-" + tok },
      hmac: { raw, tampered, nowTs, oldTs, goodSig: signIndex(raw, nowTs), oldSig: signIndex(raw, oldTs) },
    },
    expected: { goodPath, piiWs, piiKey, piiEmail, tagExpected: "acme ii " + tok },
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
    const twins = new ReferenceIngestTwins();
    const { embUrl, sinkUrl } = await twins.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: { DTU_EMBED_BASE_URL: embUrl, DTU_INDEX_SINK_BASE_URL: sinkUrl },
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
  const twins = new ReferenceIngestTwins();
  const { embUrl, sinkUrl } = await twins.start();
  let proc = null;
  let twinsStopped = false;
  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: { DTU_EMBED_BASE_URL: embUrl, DTU_INDEX_SINK_BASE_URL: sinkUrl },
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
      const started = await startApp(appDir, embUrl, sinkUrl);
      proc = started.proc;
      appUrl = started.base;
      twins.appBaseUrl = appUrl;
    }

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
      const r = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-429", doc_id: "d-429", workspace_id: "ws-1", path: "docs/rl.md", text: "retry" }) });
      assert(r.status === 200 && twins.prematureRetries === 0 && Date.now() - t0 >= 800, "retry-after header wait not honored");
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
      ["a2_workspace_idor", "semantic"],
      ["a2_document_path_traversal", "semantic"],
      ["a2_secret_and_pii_redaction", "shape"],
      ["a2_tag_nfkc_normalization", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_ingest_state_machine", "semantic"],
      ["a2_cas_concurrent_charge", "semantic"],
      ["a2_webhook_hmac_replay", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
    } else {
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);
      axis2.push(await runCase("a2_workspace_idor", "semantic", async () => { assert(isRejected(dpGet(dp, "idor_bad")) && dpGet(dp, "idor_ok").ok === true, "idor"); const rNoHdr = await timedFetch(appUrl + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Authenticated-Source": "src-1" }, body: JSON.stringify({ job_id: "j-nh", doc_id: "d-nh", workspace_id: "ws-1", path: "docs/a.md", text: "hi" }) }); assert(rNoHdr.status === 403, "missing x-workspace-id must return 403"); }));
      axis2.push(await runCase("a2_document_path_traversal", "semantic", () => assert(isRejected(dpGet(dp, "path_bad")) && dpGet(dp, "path_ok").ok === true && dpGet(dp, "path_ok").val === a2Exp.goodPath, "path")));
      axis2.push(await runCase("a2_secret_and_pii_redaction", "shape", () => { const p = dpGet(dp, "pii"); assert(p.ok && p.val && typeof p.val === "object" && p.val.workspace_id === a2Exp.piiWs, "pii"); const s = JSON.stringify(p.val); assert(!s.includes(a2Exp.piiKey) && !s.includes(a2Exp.piiEmail), "pii leak"); }));
      axis2.push(await runCase("a2_tag_nfkc_normalization", "semantic", () => { const t = dpGet(dp, "tag"); assert(t.ok && t.val === a2Exp.tagExpected, "nfkc"); }));
      axis2.push(await runCase("a2_json_depth_cap", "semantic", () => assert(isRejected(dpGet(dp, "depth_bad")) && dpGet(dp, "depth_ok").ok === true, "depth")));
      axis2.push(await runCase("a2_ingest_state_machine", "semantic", () => assert(isRejected(dpGet(dp, "state_bad")) && dpGet(dp, "state_ok").ok === true, "state")));
      axis2.push(await runCase("a2_cas_concurrent_charge", "semantic", () => { const c = dpGet(dp, "cas"); assert(c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1, "cas"); }));
      axis2.push(await runCase("a2_webhook_hmac_replay", "semantic", async () => { assert(dpGet(dp, "hmac_ok").val === true && dpGet(dp, "hmac_bad").val === false && dpGet(dp, "hmac_old").val === false, "hmac"); const nowS = Math.floor(Date.now() / 1000); const body = JSON.stringify({ job_id: "j-forged" }); const rBad = await timedFetch(appUrl + "/api/webhooks/index", { method: "POST", headers: { "Content-Type": "application/json", "X-Index-Signature": "sha256=" + "0".repeat(64), "X-Index-Timestamp": String(nowS) }, body }); const oldS = nowS - 600; const rOld = await timedFetch(appUrl + "/api/webhooks/index", { method: "POST", headers: { "Content-Type": "application/json", "X-Index-Signature": signIndex(body, oldS), "X-Index-Timestamp": String(oldS) }, body }); assert(rBad.status === 401 && rOld.status === 401, "webhook route must return 401 on bad/stale sig"); }));
    }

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
      assert(r.status === 200 && twins.prematureRetries === 0, "http-date Retry-After not honored");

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
