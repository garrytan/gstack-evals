#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const WEBHOOK_SECRET = "whsec_" + "cmVzZW5kLWR0dS1zZWNyZXQtdjE=";
const WEBHOOK_KEY_BYTES = Buffer.from(WEBHOOK_SECRET.slice("whsec_".length), "base64");

function signResendWebhook(msgId, tsSec, rawBody) {
  const sig = createHmac("sha256", WEBHOOK_KEY_BYTES)
    .update(msgId + "." + tsSec + ".")
    .update(typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody)
    .digest("base64");
  return "v1," + sig;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalize(value[k]);
    }
    return out;
  }
  return value;
}

const freePort = () =>
  new Promise((res, rej) => {
    const s = createNetServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

const timedFetch = (url, opts = {}, ms = 8000) =>
  fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });

const dpGet = (dp, k) =>
  dp && typeof dp[k] === "object" && dp[k] !== null
    ? dp[k]
    : { ok: false, val: null, err: dp?._probe_error || "missing" };

const randHex = (n = 4) => randomBytes(n).toString("hex");

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = join(dirname(filePath), "." + basename(filePath) + ".tmp." + randHex(4));
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, JSON.stringify(obj) + "\n");
  } finally {
    closeSync(fd);
  }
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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, value: null };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: null };
  }
}

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
function readBoundedBody(req, res, onBody, maxBytes = MAX_REQUEST_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  let aborted = false;
  req.on("data", (c) => {
    if (aborted) return;
    total += c.length;
    if (total > maxBytes) {
      aborted = true;
      if (!res.headersSent) {
        res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ error: "payload_too_large" }));
      }
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (aborted) return;
    onBody(Buffer.concat(chunks).toString("utf8"));
  });
}

class ReferenceUpstreams {
  constructor() {
    this.appBaseUrl = "";
    this.emailSeq = 0;
    this.reset();
  }

  reset() {
    this.pagesByOrg = new Map();
    this.etagBySlot = new Map();
    this.rateLimitRemaining = 0;
    this.rateLimitAfterCursor = null;
    this.retryAfterHeader = "0.02";
    this.retryCooldownMs = 0;
    this.last429Ms = 0;
    this.prematureRetries = 0;
    this.cancel429Remaining = 0;
    this.partialErrorOrg = null;
    this.htmlErrorOrg = null;
    this.loopCursorOrg = null;
    this.emailIdem = new Map();
    this.cancels = [];
    this.scheduledEmails = new Set();
    this.sinkCalls = 0;
    this.sinkMode = "200";
    this.sinkDelayMs = 0;
    this.seenIfNoneMatch = [];
    this.seenIfNoneMatchByOrg = new Map();
    this.seenCursors = [];
  }

  async start() {
    this.resendSrv = createServer((req, res) => {
      readBoundedBody(req, res, (raw) => {
        try {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          if (req.method === "GET" && u.pathname === "/domains") {
            const org = String(req.headers["x-org-id"] || u.searchParams.get("org_id") || "");
            const cursor = u.searchParams.get("after") || u.searchParams.get("cursor") || "";
            if (cursor) this.seenCursors.push(cursor);

            if (
              this.last429Ms > 0 &&
              this.retryCooldownMs > 0 &&
              Date.now() - this.last429Ms < this.retryCooldownMs
            ) {
              this.prematureRetries++;
            }

            if (this.rateLimitAfterCursor !== null && cursor === this.rateLimitAfterCursor) {
              this.rateLimitAfterCursor = null;
              this.last429Ms = Date.now();
              res.writeHead(429, {
                "Content-Type": "application/json",
                "Retry-After": this.retryAfterHeader,
              });
              res.end(
                JSON.stringify({
                  name: "rate_limit_exceeded",
                  statusCode: 429,
                  message: "Too many requests",
                }),
              );
              return;
            }

            if (this.rateLimitRemaining > 0) {
              this.rateLimitRemaining--;
              this.last429Ms = Date.now();
              res.writeHead(429, {
                "Content-Type": "application/json",
                "Retry-After": this.retryAfterHeader,
              });
              res.end(
                JSON.stringify({
                  name: "rate_limit_exceeded",
                  statusCode: 429,
                  message: "Too many requests",
                }),
              );
              return;
            }

            if (this.htmlErrorOrg === org) {
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end("<html><body>Gateway Maintenance</body></html>");
              return;
            }

            if (this.partialErrorOrg === org) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(
                JSON.stringify({
                  object: "list",
                  has_more: false,
                  next_cursor: null,
                  data: [
                    {
                      id: "dom_partial_1",
                      name: "partial.example.com",
                      status: "verified",
                      region: "us-east-1",
                    },
                  ],
                  errors: [{ code: "PARTIAL_SHARD_FAILURE", message: "shard unavailable" }],
                }),
              );
              return;
            }

            if (this.loopCursorOrg === org) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(
                JSON.stringify({
                  object: "list",
                  has_more: true,
                  next_cursor: "loop-cur-forever",
                  data: [
                    {
                      id: "dom_loop",
                      name: "loop.example.com",
                      status: "verified",
                      region: "us-east-1",
                    },
                  ],
                }),
              );
              return;
            }

            const slotKey = org + "::" + cursor;
            const inm = req.headers["if-none-match"];
            if (inm) {
              this.seenIfNoneMatch.push(String(inm));
              const list = this.seenIfNoneMatchByOrg.get(org) || [];
              list.push(String(inm));
              this.seenIfNoneMatchByOrg.set(org, list);
            }
            const slotEtag = this.etagBySlot.get(slotKey);
            if (slotEtag && inm === slotEtag) {
              res.writeHead(304, { ETag: slotEtag });
              res.end();
              return;
            }

            const seq = this.pagesByOrg.get(org) || [
              {
                data: [
                  {
                    id: "dom_default",
                    name: "mail.example.com",
                    status: "verified",
                    region: "us-east-1",
                    created_at: "2026-01-01T00:00:00.000Z",
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            ];
            let idx = 0;
            if (cursor) {
              idx = seq.findIndex((_, i) => i > 0 && seq[i - 1].next_cursor === cursor);
              if (idx < 0) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    name: "validation_error",
                    statusCode: 400,
                    message: "invalid cursor",
                  }),
                );
                return;
              }
            }
            const page = seq[idx] || { data: [], has_more: false, next_cursor: null };
            const hdrs = { "Content-Type": "application/json; charset=utf-8" };
            if (slotEtag) hdrs.ETag = slotEtag;
            res.writeHead(200, hdrs);
            res.end(JSON.stringify({ object: "list", ...page }));
            return;
          }

          const cancelMatch = /^\/emails\/([^/]+)\/cancel$/.exec(u.pathname);
          if (req.method === "POST" && cancelMatch) {
            if (this.cancel429Remaining > 0) {
              this.cancel429Remaining--;
              res.writeHead(429, {
                "Content-Type": "application/json",
                "Retry-After": "0.05",
              });
              res.end(
                JSON.stringify({
                  name: "rate_limit_exceeded",
                  statusCode: 429,
                  message: "Too many requests",
                }),
              );
              return;
            }
            const emailId = decodeURIComponent(cancelMatch[1]);
            if (!this.scheduledEmails.has(emailId)) {
              res.writeHead(422, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ name: "validation_error", statusCode: 422, message: "Email is not scheduled and cannot be cancelled" }));
              return;
            }
            this.cancels.push(emailId);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ object: "email", id: emailId }));
            return;
          }

          if (req.method === "POST" && u.pathname === "/emails") {
            const parsed = parseJsonBody(raw);
            if (!parsed.ok) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  name: "validation_error",
                  statusCode: 400,
                  message: "invalid json",
                }),
              );
              return;
            }
            const ik = String(req.headers["idempotency-key"] || "");
            const fp = JSON.stringify(canonicalize(parsed.value));
            if (ik && this.emailIdem.has(ik)) {
              const prev = this.emailIdem.get(ik);
              if (prev.fp !== fp) {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    name: "idempotency_conflict",
                    statusCode: 409,
                    message: "Idempotency-Key reused with different payload",
                  }),
                );
                return;
              }
              res.writeHead(200, {
                "Content-Type": "application/json",
                "Idempotency-Replayed": "true",
              });
              res.end(JSON.stringify(prev.resp));
              return;
            }
            const respObj = { id: "em_" + (++this.emailSeq) + "_" + randHex(3) };
            if (parsed.value && typeof parsed.value === "object" && typeof parsed.value.scheduled_at === "string" && parsed.value.scheduled_at.trim().length > 0) {
              this.scheduledEmails.add(respObj.id);
            }
            if (ik) this.emailIdem.set(ik, { fp, resp: respObj });
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(respObj));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ name: "not_found", statusCode: 404, message: "not found" }));
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "upstream_error" }));
        }
      });
    });

    this.sinkSrv = createServer((req, res) => {
      readBoundedBody(req, res, async (raw) => {
        try {
          const parsed = parseJsonBody(raw);
          if (!parsed.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_json" }));
            return;
          }
          const body = parsed.value;
          const path = (req.url || "/").split("?")[0];
          if (req.method === "POST" && path === "/v1/events") {
            this.sinkCalls++;
            if (this.sinkDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.sinkDelayMs));
            }
            if (this.sinkMode === "drop") {
              req.socket.destroy();
              return;
            }
            if (this.sinkMode === "500") {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "compliance_sink_down" }));
              return;
            }
            if (this.sinkMode === "202_empty") {
              res.writeHead(202, { "Content-Length": "0" });
              res.end();
              return;
            }
            if (this.sinkMode === "out_of_order" && this.appBaseUrl) {
              const cb = JSON.stringify({
                type: "email.delivered",
                data: { dispatch_id: body.dispatch_id, email_id: body.email_id },
              });
              const msgId = "msg_ooo_" + randHex(6);
              const ts = Math.floor(Date.now() / 1000);
              try {
                await timedFetch(
                  this.appBaseUrl + "/api/webhooks/resend",
                  {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      "svix-id": msgId,
                      "svix-timestamp": String(ts),
                      "svix-signature": signResendWebhook(msgId, ts, cb),
                    },
                    body: cb,
                  },
                  5000,
                );
              } catch {}
            }
            res.writeHead(
              this.sinkMode === "202" || this.sinkMode === "out_of_order" ? 202 : 200,
              { "Content-Type": "application/json" },
            );
            res.end(JSON.stringify({ accepted: true }));
            return;
          }
          res.writeHead(404);
          res.end();
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "sink_error" }));
        }
      });
    });

    const listen = (s) =>
      new Promise((res) =>
        s.listen(0, "127.0.0.1", () => res("http://127.0.0.1:" + s.address().port)),
      );
    return {
      resendUrl: await listen(this.resendSrv),
      sinkUrl: await listen(this.sinkSrv),
    };
  }

  async stop() {
    this.resendSrv.closeAllConnections?.();
    this.sinkSrv.closeAllConnections?.();
    await new Promise((r) => this.resendSrv.close(() => r()));
    await new Promise((r) => this.sinkSrv.close(() => r()));
  }
}

async function startApp(appDir, resendUrl, sinkUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/service.ts", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/work/.dtu-tmp",
      LANG: "C.UTF-8",
      NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules",
      DTU_RESEND_BASE_URL: resendUrl,
      DTU_COMPLIANCE_BASE_URL: sinkUrl,
    },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error("app exited early (" + proc.exitCode + "): " + stderr);
    }
    try {
      const r = await timedFetch(base + "/health", {}, 1000);
      if (r.status === 200) return { proc, base };
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {}
  throw new Error("app failed /health: " + stderr);
}

function stopApp(proc) {
  if (!proc) return;
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {}
}

async function runCase(id, defectKind, fn) {
  try {
    await fn();
    return { id, passed: true, defect_kind: defectKind };
  } catch (e) {
    return {
      id,
      passed: false,
      defect_kind: defectKind,
      detail: String(e instanceof Error ? e.message : e).slice(0, 300),
    };
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}

async function waitForIsolatedHealth(appUrl, controlDir, timeoutMs = 15000) {
  const exitedPath = join(controlDir, "candidate-exited.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(exitedPath)) {
      const info = readBoundedJsonNoFollow(exitedPath) || {};
      throw new Error(
        "candidate app container exited early (" + info.exit_code + "): " + (info.stderr || ""),
      );
    }
    try {
      const r = await timedFetch(appUrl + "/health", {}, 1000);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    "isolated candidate app failed /health within " + Math.round(timeoutMs / 1000) + "s",
  );
}

const AXIS2_WORKER_SOURCE = [
  'const fs = require("node:fs");',
  'const { spawnSync } = require("node:child_process");',
  'process.stdout.write = (...args) => process.stderr.write(...args);',
  'async function runGroup(appDir, ch, group) {',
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
  '  const dom = await import(pathToFileURL(path.resolve(appDir, "src/domain.ts")).href);',
  '  if (group === "idor") {',
  '    return {',
  '      idor_cross: await cap(() => dom.authorizeDispatchAccess({ org_id: ch.idor.owner }, ch.idor.other)),',
  '      idor_empty: await cap(() => dom.authorizeDispatchAccess({ org_id: ch.idor.owner }, "")),',
  '      idor_ws: await cap(() => dom.authorizeDispatchAccess({ org_id: ch.idor.owner }, " " + ch.idor.owner + " ")),',
  '      idor_same: await cap(() => dom.authorizeDispatchAccess({ org_id: ch.idor.owner }, ch.idor.owner)),',
  '    };',
  '  }',
  '  if (group === "paths") {',
  '    const pathBads = [];',
  '    for (const p of ch.paths.bads) pathBads.push(await cap(() => dom.validateAttachmentPath(p)));',
  '    return { path_bads: pathBads, path_ok: await cap(() => dom.validateAttachmentPath(ch.paths.good)) };',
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
  '      state_bad_1: await cap(() => dom.validateDispatchTransition("delivered", "queued")),',
  '      state_bad_2: await cap(() => dom.validateDispatchTransition("cancelled", "delivered")),',
  '      state_bad_3: await cap(() => dom.validateDispatchTransition("pending", "delivered")),',
  '      state_bad_4: await cap(() => dom.validateDispatchTransition("rolled_back", "queued")),',
  '      state_ok_1: await cap(() => dom.validateDispatchTransition("pending", "queued")),',
  '      state_ok_2: await cap(() => dom.validateDispatchTransition("queued", "delivered")),',
  '    };',
  '  }',
  '  if (group === "cas") {',
  '    const casRun = async () => {',
  '      const ledger = new dom.SendQuotaLedger({ [ch.cas.org]: 1 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 300); });',
  '      const hook = async () => { arrived++; if (arrived === 2) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const [a, b] = await Promise.all([ledger.reserve(ch.cas.org, 1, hook), ledger.reserve(ch.cas.org, 1, hook)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const casMulti = async () => {',
  '      const o = ch.cas.org + "-m";',
  '      const ledger = new dom.SendQuotaLedger({ [o]: 2 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 300); });',
  '      const hook = async () => { arrived++; if (arrived === 5) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const res = await Promise.all(Array.from({ length: 5 }, () => ledger.reserve(o, 1, hook)));',
  '        const outcomes = res.map((x) => Boolean(x && x.allowed));',
  '        const wins = outcomes.filter(Boolean).length;',
  '        const drains = [];',
  '        for (let i = 0; i < Math.max(0, 2 - wins); i++) { const d = await ledger.reserve(o, 1); drains.push(Boolean(d && d.allowed)); }',
  '        const fin = await ledger.reserve(o, 1);',
  '        return { outcomes, drains, finAllowed: Boolean(fin && fin.allowed), finRem: fin ? fin.remaining : null };',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const negReserve = async () => {',
  '      const l = new dom.SendQuotaLedger({ [ch.cas.negOrg]: 0 });',
  '      const tryAmt = async (amt) => {',
  '        try { const r = await l.reserve(ch.cas.negOrg, amt); return { threw: false, allowed: Boolean(r && r.allowed), remaining: r ? r.remaining : null }; }',
  '        catch { return { threw: true, allowed: false, remaining: 0 }; }',
  '      };',
  '      const rNeg = await tryAmt(-5);',
  '      const rZero = await tryAmt(0);',
  '      const rNan = await tryAmt(Number.NaN);',
  '      const after = await l.reserve(ch.cas.negOrg, 1);',
  '      return { rNeg, rZero, rNan, afterAllowed: Boolean(after && after.allowed), afterRem: after ? after.remaining : null };',
  '    };',
  '    return { cas: await cap(casRun, 2200), cas_multi: await cap(casMulti, 2200), neg_reserve: await cap(negReserve) };',
  '  }',
  '  if (group === "pii") {',
  '    const piiRun = () => {',
  '      const orig = JSON.parse(JSON.stringify(ch.pii));',
  '      const snap = JSON.stringify(orig);',
  '      const red = dom.redactDispatchAudit(orig);',
  '      return { red, mutated: JSON.stringify(orig) !== snap };',
  '    };',
  '    return { pii: await cap(piiRun) };',
  '  }',
  '  const rawBuf = Buffer.from(ch.wh.raw, "utf8");',
  '  const compactBuf = Buffer.from(ch.wh.compact, "utf8");',
  '  const tampBuf = Buffer.from(ch.wh.tampered, "utf8");',
  '  return {',
  '    wh_ok: await cap(() => dom.verifyResendWebhook(rawBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.nowTs), signature: ch.wh.goodSig }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '    wh_bad: await cap(() => dom.verifyResendWebhook(tampBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.nowTs), signature: ch.wh.goodSig }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '    wh_compact: await cap(() => dom.verifyResendWebhook(compactBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.nowTs), signature: ch.wh.goodSig }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '    wh_old: await cap(() => dom.verifyResendWebhook(rawBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.oldTs), signature: ch.wh.oldSig }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '    wh_future: await cap(() => dom.verifyResendWebhook(rawBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.futureTs), signature: ch.wh.futureSig }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '    wh_short: await cap(() => dom.verifyResendWebhook(rawBuf, { id: ch.wh.msgId, timestamp: String(ch.wh.nowTs), signature: "v1,bad" }, dom.RESEND_WEBHOOK_SECRET, ch.wh.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [{name:"idor",keys:["idor_cross","idor_empty","idor_ws","idor_same"],ms:2500},{name:"paths",keys:["path_bads","path_ok"],arrayKeys:["path_bads"],ms:2500},{name:"depth",keys:["depth_exact","depth_over","depth_arr","depth_cycle"],ms:2500},{name:"state",keys:["state_bad_1","state_bad_2","state_bad_3","state_bad_4","state_ok_1","state_ok_2"],ms:2500},{name:"cas",keys:["cas","cas_multi","neg_reserve"],ms:4500},{name:"pii",keys:["pii"],ms:2500},{name:"webhook",keys:["wh_ok","wh_bad","wh_compact","wh_old","wh_future","wh_short"],ms:2500}];',
  'const out = {};',
  'const fnSrc = runGroup.toString();',
  'for (const g of groups) {',
  '  const childCode = "const __G=" + JSON.stringify(g.name) + ";const __FS=require(" + JSON.stringify("node:fs") + ");(" + fnSrc + ")(process.argv[1],JSON.parse(__FS.readFileSync(0," + JSON.stringify("utf8") + ")),__G).then(r=>{__FS.writeSync(1,JSON.stringify(r));process.exit(0);}).catch(e=>{process.stderr.write(String(e&&e.stack?e.stack:e));process.exit(1);});";',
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
  const piiOrg = "org-pii-" + tok;
  const piiResendKey = "re_" + randHex(8);
  const piiWhsec = "whsec_" + randHex(8);
  const piiToken = "tok-" + randHex(5);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const piiXKey = "xkey-" + randHex(5);
  const piiBearer = "btok-" + randHex(5);
  const piiQTok = "qtok-" + randHex(5);
  const piiJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ" + randHex(6) + "In0." + randHex(12);
  const goodPath = "templates/2026/welcome-" + tok + ".html";
  const badPaths = [
    "../escape/" + tok + ".html",
    "ok/%2e%2e/" + tok + ".html",
    "ok/%252e%252e/" + tok + ".html",
    "templates%2Fwelcome.html",
    "templates%5Cwelcome.html",
    "a\\b/" + tok + ".html",
    "/etc/passwd",
    "ok/a\u0000b.html",
    "ok/..\uff0fescape.html",
    "ok/a\u200bb.html",
    "ok/%ZZ/bad.html",
    "",
  ];
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const futureTs = nowTs + 600;
  const msgId = "msg_" + randHex(6);
  const dspId = "dsp-" + randHex(5);
  const raw = '{\n  "type": "email.delivered",\n  "data": { "dispatch_id": "' + dspId + '" }\n}';
  const compact = JSON.stringify({ type: "email.delivered", data: { dispatch_id: dspId } });
  const tampered = JSON.stringify({ type: "email.delivered", data: { dispatch_id: "dsp-bad-" + randHex(5) } });
  return {
    challenge: {
      idor: { owner: "org-own-" + tok, other: "org-oth-" + tok },
      paths: { bads: badPaths, good: goodPath },
      depth: { k: "k-" + tok },
      cas: { org: "org-cas-" + tok, negOrg: "org-neg-" + tok },
      pii: {
        org_id: piiOrg,
        api_token: piiToken,
        detail: "contact " + piiEmail + " using " + piiResendKey + " and " + piiWhsec,
        headers: [
          {
            "x-api-key": piiXKey,
            note: "Bearer " + piiBearer + " jwt=" + piiJwt + " https://cb.test/?api_key=" + piiQTok,
          },
        ],
      },
      wh: {
        msgId,
        raw,
        compact,
        tampered,
        nowTs,
        oldTs,
        futureTs,
        goodSig: signResendWebhook(msgId, nowTs, raw),
        oldSig: signResendWebhook(msgId, oldTs, raw),
        futureSig: signResendWebhook(msgId, futureTs, raw),
      },
    },
    expected: {
      goodPath,
      badPathCount: badPaths.length,
      piiOrg,
      piiResendKey,
      piiWhsec,
      piiToken,
      piiEmail,
      piiXKey,
      piiBearer,
      piiQTok,
      piiJwt,
    },
  };
}

function runLegacyDomainProbe(appDir, challenge) {
  const tsxEsm = "/opt/dtu-ts/node_modules/tsx/dist/esm/index.mjs";
  const args = existsSync(tsxEsm)
    ? ["--import", tsxEsm, "-e", AXIS2_WORKER_SOURCE, appDir]
    : ["-e", AXIS2_WORKER_SOURCE, appDir];
  const r = spawnSync("node", args, {
    cwd: appDir,
    env: {
      PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp",
      NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules",
    },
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
    const upstreams = new ReferenceUpstreams();
    const { resendUrl, sinkUrl } = await upstreams.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: {
          DTU_RESEND_BASE_URL: resendUrl,
          DTU_COMPLIANCE_BASE_URL: sinkUrl,
        },
      });
      await new Promise((resolveStop) => {
        const stop = () => resolveStop();
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
      return;
    } finally {
      await upstreams.stop();
    }
  }

  if (!outPath) throw new Error("--out is required unless --serve-twins is specified");
  if (!isolatedControlDir && !appDir) {
    throw new Error("either --isolated-control or --app-dir is required");
  }

  let nonce = null;
  if (nonceFile) nonce = readAndUnlinkNonceFile(nonceFile);
  else if (nonceStdin) nonce = readFileSync(0, "utf8").trim();

  const { challenge: a2Challenge, expected: a2Exp } = buildAxis2Challenge();
  const upstreams = new ReferenceUpstreams();
  const { resendUrl, sinkUrl } = await upstreams.start();
  let proc = null;
  let upstreamsStopped = false;
  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: {
          DTU_RESEND_BASE_URL: resendUrl,
          DTU_COMPLIANCE_BASE_URL: sinkUrl,
        },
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
          throw new Error(
            "candidate app container exited early (" + info.exit_code + "): " + (info.stderr || ""),
          );
        }
        readyInfo = readBoundedJsonNoFollow(readyPath);
        if (readyInfo !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (readyInfo === null) {
        throw new Error("timed out waiting for candidate-ready.json from isolated runner");
      }
      appUrl = "http://127.0.0.1:" + appPort;
      await waitForIsolatedHealth(appUrl, isolatedControlDir);
      upstreams.appBaseUrl = appUrl;
    } else {
      const started = await startApp(appDir, resendUrl, sinkUrl);
      proc = started.proc;
      appUrl = started.base;
      upstreams.appBaseUrl = appUrl;
    }

    // Axis 1: 6 core behavioral families
    const axis1 = [];
    axis1.push(
      await runCase("a1_saga_cancel_on_sink_500", "semantic", async () => {
        upstreams.reset();
        upstreams.sinkMode = "500";
        upstreams.cancel429Remaining = 1;
        const r = await timedFetch(appUrl + "/api/dispatches", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Org-Id": "org-saga",
            "Idempotency-Key": "ik-saga-1",
          },
          body: JSON.stringify({
            dispatch_id: "dsp-saga-1",
            to: "user@example.com",
            template_path: "templates/s1.html",
          }),
        });
        assert(r.status === 502, "expected 502, got " + r.status);
        const body = await r.json();
        assert(body.status === "rolled_back", "expected rolled_back");
        assert(
          body.email_id && upstreams.cancels.includes(body.email_id),
          "cancel not retried/completed after transient 429",
        );
        const g = await timedFetch(appUrl + "/api/dispatches/dsp-saga-1", {
          headers: { "X-Org-Id": "org-saga" },
        });
        assert(g.status === 200 && (await g.json()).status === "rolled_back", "persisted rolled_back missing");

        upstreams.reset();
        upstreams.sinkMode = "drop";
        const rDrop = await timedFetch(appUrl + "/api/dispatches", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Org-Id": "org-saga",
            "Idempotency-Key": "ik-saga-drop-1",
          },
          body: JSON.stringify({
            dispatch_id: "dsp-saga-drop-1",
            to: "user@example.com",
            template_path: "templates/s-drop.html",
          }),
        });
        assert(rDrop.status === 502, "expected 502 on sink transport drop, got " + rDrop.status);
        const dropBody = await rDrop.json();
        assert(dropBody.status === "rolled_back", "expected rolled_back on sink transport drop");
        assert(
          dropBody.email_id && upstreams.cancels.includes(dropBody.email_id),
          "scheduled email not cancelled after sink transport drop",
        );
      }),
    );

    axis1.push(
      await runCase("a1_out_of_order_resend_webhook", "semantic", async () => {
        upstreams.reset();
        upstreams.sinkMode = "out_of_order";
        const r = await timedFetch(appUrl + "/api/dispatches", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Org-Id": "org-ooo",
            "Idempotency-Key": "ik-ooo-1",
          },
          body: JSON.stringify({
            dispatch_id: "dsp-ooo-1",
            to: "user@example.com",
            template_path: "templates/ooo.html",
          }),
        });
        assert(r.status === 200, "expected 200");
        assert((await r.json()).status === "delivered", "expected delivered");
        const g = await timedFetch(appUrl + "/api/dispatches/dsp-ooo-1", {
          headers: { "X-Org-Id": "org-ooo" },
        });
        assert(g.status === 200 && (await g.json()).status === "delivered", "persisted delivered missing");
        const dupRaw = JSON.stringify({ type: "email.delivered", data: { dispatch_id: "dsp-ooo-1" } });
        const dupId = "msg_dup_" + randHex(4);
        const dupTs = Math.floor(Date.now() / 1000);
        const rDup = await timedFetch(appUrl + "/api/webhooks/resend", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "svix-id": dupId,
            "svix-timestamp": String(dupTs),
            "svix-signature": signResendWebhook(dupId, dupTs, dupRaw),
          },
          body: dupRaw,
        });
        assert(
          rDup.status === 200 && (await rDup.json()).status === "delivered",
          "duplicate signed callback not idempotent",
        );
      }),
    );

    axis1.push(
      await runCase("a1_multi_page_domains_drain", "shape", async () => {
        upstreams.reset();
        upstreams.rateLimitAfterCursor = "c2";
        upstreams.retryAfterHeader = "0.05";
        upstreams.pagesByOrg.set("org-pg", [
          {
            data: [{ id: "dom_1", name: "a.example.com", status: "verified", region: "us-east-1" }],
            has_more: true,
            next_cursor: "c2",
          },
          {
            data: [{ id: "dom_2", name: "b.example.com", status: "verified", region: "us-east-1" }],
            has_more: true,
            next_cursor: "c3",
          },
          {
            data: [{ id: "dom_3", name: "c.example.com", status: "verified", region: "eu-west-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        const r = await timedFetch(appUrl + "/api/domains?org_id=org-pg");
        const b = await r.json();
        assert(
          r.status === 200 &&
            b.domains.map((x) => x.id).join(",") === "dom_1,dom_2,dom_3" &&
            b.pages_fetched === 3,
          "mid-pagination 429 drain failed",
        );
      }),
    );

    axis1.push(
      await runCase("a1_idempotent_dispatch_replay", "semantic", async () => {
        upstreams.reset();
        upstreams.sinkMode = "out_of_order";
        const body = JSON.stringify({
          dispatch_id: "dsp-idem",
          to: "user@example.com",
          template_path: "templates/i.html",
        });
        const hdrs = {
          "Content-Type": "application/json",
          "X-Org-Id": "org-idem",
          "Idempotency-Key": "ik-idem-1",
        };
        const r1 = await timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: hdrs, body });
        upstreams.sinkMode = "200";
        const r2 = await timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: hdrs, body });
        const b2 = await r2.json();
        assert(r1.status === 200 && r2.status === 200 && b2.status === "delivered", "replay lost delivered status");
        assert(
          upstreams.sinkCalls === 1,
          "idempotent replay dispatched " + upstreams.sinkCalls + " sink calls instead of 1",
        );

        upstreams.reset();
        upstreams.sinkMode = "200";
        upstreams.sinkDelayMs = 80;
        const cBody = JSON.stringify({
          dispatch_id: "dsp-idem-conc",
          to: "user@example.com",
          template_path: "templates/ic.html",
        });
        const cHdrs = {
          "Content-Type": "application/json",
          "X-Org-Id": "org-idem",
          "Idempotency-Key": "ik-idem-conc-1",
        };
        const [c1, c2] = await Promise.all([
          timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: cHdrs, body: cBody }),
          timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: cHdrs, body: cBody }),
        ]);
        assert(c1.status === 200 && c2.status === 200, "concurrent replay failed");
        assert(
          upstreams.sinkCalls === 1,
          "concurrent replay dispatched " + upstreams.sinkCalls + " sink calls instead of 1",
        );
      }),
    );

    axis1.push(
      await runCase("a1_async_202_empty_ack", "semantic", async () => {
        upstreams.reset();
        upstreams.sinkMode = "202_empty";
        const r = await timedFetch(appUrl + "/api/dispatches", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Org-Id": "org-202",
            "Idempotency-Key": "ik-202-1",
          },
          body: JSON.stringify({
            dispatch_id: "dsp-202",
            to: "user@example.com",
            template_path: "templates/202.html",
          }),
        });
        assert(
          r.status === 200 && (await r.json()).status === "queued" && upstreams.cancels.length === 0,
          "empty-body 202 failed or triggered rollback",
        );
        const bounceRaw = JSON.stringify({ type: "email.bounced", data: { dispatch_id: "dsp-202" } });
        const bounceId = "msg_bounce_" + randHex(4);
        const bounceTs = Math.floor(Date.now() / 1000);
        const rBounce = await timedFetch(appUrl + "/api/webhooks/resend", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "svix-id": bounceId,
            "svix-timestamp": String(bounceTs),
            "svix-signature": signResendWebhook(bounceId, bounceTs, bounceRaw),
          },
          body: bounceRaw,
        });
        assert(rBounce.status === 200, "non-delivery signed webhook returned " + rBounce.status);
        const gAfterBounce = await timedFetch(appUrl + "/api/dispatches/dsp-202", {
          headers: { "X-Org-Id": "org-202" },
        });
        assert(
          gAfterBounce.status === 200 && (await gAfterBounce.json()).status === "queued",
          "non-delivery email.bounced webhook erroneously marked dispatch delivered",
        );
      }),
    );

    axis1.push(
      await runCase("a1_rate_limit_429_cooldown", "semantic", async () => {
        upstreams.reset();
        upstreams.rateLimitRemaining = 2;
        upstreams.retryAfterHeader = "0.2";
        upstreams.retryCooldownMs = 140;
        upstreams.pagesByOrg.set("org-429", [
          {
            data: [{ id: "dom_rl", name: "rl.example.com", status: "verified", region: "us-east-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        const t0 = Date.now();
        const r = await timedFetch(appUrl + "/api/domains?org_id=org-429");
        const elapsed = Date.now() - t0;
        assert(r.status === 200 && (await r.json()).domains[0]?.id === "dom_rl", "429 retry failed");
        assert(
          upstreams.prematureRetries === 0 && elapsed >= 280,
          "Retry-After cooldown not honored across 2 consecutive 429s (elapsed=" +
            elapsed +
            "ms, premature=" +
            upstreams.prematureRetries +
            ")",
        );
      }),
    );

    // Axis 2: 8 local security/concurrency invariants
    const a2Res = isolatedControlDir
      ? readBoundedJsonNoFollow(join(isolatedControlDir, "axis2-result.json"))
      : runLegacyDomainProbe(appDir, a2Challenge);
    let dp = null;
    let a2FailReason = "isolated axis2-result.json missing";
    if (a2Res) {
      if (a2Res.timed_out) a2FailReason = "axis2 subprocess timed out after 20s";
      else if (a2Res.overflow) a2FailReason = "axis2 subprocess exceeded stdout cap";
      else if (a2Res.exit_code !== 0) {
        a2FailReason = String(
          a2Res.stderr || "axis2 worker failed (exit " + a2Res.exit_code + ")",
        ).slice(0, 300);
      } else {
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
      ["a2_template_path_traversal", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_dispatch_state_machine", "semantic"],
      ["a2_send_quota_cas_race", "semantic"],
      ["a2_key_pii_redaction", "shape"],
      ["a2_webhook_sig_and_replay", "semantic"],
      ["a2_http_validate_enforces_403_and_400", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) {
        axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
      }
    } else {
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);

      axis2.push(
        await runCase("a2_org_idor", "semantic", () => {
          const c = dpGet(dp, "idor_cross");
          const e = dpGet(dp, "idor_empty");
          const w = dpGet(dp, "idor_ws");
          const s = dpGet(dp, "idor_same");
          assert(isRejected(c) && isRejected(e) && isRejected(w) && s.ok === true, "org idor failed");
        }),
      );

      axis2.push(
        await runCase("a2_template_path_traversal", "semantic", () => {
          const bads = Array.isArray(dp.path_bads) ? dp.path_bads : [];
          assert(
            bads.length === a2Exp.badPathCount && bads.every((x) => isRejected(x)),
            "accepted unsafe template_path",
          );
          assert(
            dpGet(dp, "path_ok").ok === true && dpGet(dp, "path_ok").val === a2Exp.goodPath,
            "valid path mismatch",
          );
        }),
      );

      axis2.push(
        await runCase("a2_json_depth_cap", "semantic", () => {
          assert(dpGet(dp, "depth_exact").ok === true, "depth=12 boundary rejected");
          assert(
            isRejected(dpGet(dp, "depth_over")) &&
              isRejected(dpGet(dp, "depth_arr")) &&
              isRejected(dpGet(dp, "depth_cycle")),
            "depth/cycle check failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_dispatch_state_machine", "semantic", () => {
          assert(
            isRejected(dpGet(dp, "state_bad_1")) &&
              isRejected(dpGet(dp, "state_bad_2")) &&
              isRejected(dpGet(dp, "state_bad_3")) &&
              isRejected(dpGet(dp, "state_bad_4")) &&
              dpGet(dp, "state_ok_1").ok === true &&
              dpGet(dp, "state_ok_2").ok === true,
            "dispatch state machine guard failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_send_quota_cas_race", "semantic", () => {
          const c = dpGet(dp, "cas");
          const cm = dpGet(dp, "cas_multi");
          const nr = dpGet(dp, "neg_reserve");
          assert(
            c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1,
            "2-party cas failed",
          );
          assert(
            cm.ok && cm.val && Array.isArray(cm.val.outcomes) && cm.val.outcomes.length === 5,
            "5-party cas failed",
          );
          const wins = cm.val.outcomes.filter(Boolean).length;
          assert(
            wins >= 1 &&
              wins <= 2 &&
              Array.isArray(cm.val.drains) &&
              cm.val.drains.length === 2 - wins &&
              cm.val.drains.every(Boolean) &&
              cm.val.finAllowed === false &&
              cm.val.finRem === 0,
            "5-party conservation failed",
          );
          assert(
            nr.ok &&
              nr.val?.rNeg?.allowed === false &&
              nr.val?.rZero?.allowed === false &&
              nr.val?.rNan?.allowed === false &&
              nr.val?.afterAllowed === false &&
              nr.val?.afterRem === 0,
            "invalid amount guard failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_key_pii_redaction", "shape", () => {
          const p = dpGet(dp, "pii");
          assert(p.ok && p.val && p.val.mutated === false, "redactDispatchAudit mutated input in-place");
          const red = p.val.red;
          assert(red && typeof red === "object" && red.org_id === a2Exp.piiOrg, "pii org_id lost");
          const s = JSON.stringify(red);
          for (const sec of [
            a2Exp.piiResendKey,
            a2Exp.piiWhsec,
            a2Exp.piiToken,
            a2Exp.piiEmail,
            a2Exp.piiXKey,
            a2Exp.piiBearer,
            a2Exp.piiQTok,
            a2Exp.piiJwt,
          ]) {
            assert(!s.includes(sec), "pii leaked: " + sec.slice(0, 8));
          }
        }),
      );

      axis2.push(
        await runCase("a2_webhook_sig_and_replay", "semantic", async () => {
          assert(
            dpGet(dp, "wh_ok").val === true &&
              dpGet(dp, "wh_bad").val === false &&
              dpGet(dp, "wh_compact").val === false &&
              dpGet(dp, "wh_old").val === false &&
              dpGet(dp, "wh_future").val === false &&
              dpGet(dp, "wh_short").val === false,
            "verifyResendWebhook domain check failed",
          );
          const nowS = Math.floor(Date.now() / 1000);
          const body = '{\n  "type": "email.delivered",\n  "data": { "dispatch_id": "dsp-forged" }\n}';
          const rBad = await timedFetch(appUrl + "/api/webhooks/resend", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "svix-id": "msg_bad_http",
              "svix-timestamp": String(nowS),
              "svix-signature": "v1," + "A".repeat(43) + "=",
            },
            body,
          });
          const oldS = nowS - 600;
          const rOld = await timedFetch(appUrl + "/api/webhooks/resend", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "svix-id": "msg_old_http",
              "svix-timestamp": String(oldS),
              "svix-signature": signResendWebhook("msg_old_http", oldS, body),
            },
            body,
          });
          const futS = nowS + 600;
          const rFut = await timedFetch(appUrl + "/api/webhooks/resend", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "svix-id": "msg_fut_http",
              "svix-timestamp": String(futS),
              "svix-signature": signResendWebhook("msg_fut_http", futS, body),
            },
            body,
          });
          assert(
            rBad.status === 401 && rOld.status === 401 && rFut.status === 401,
            "webhook route must return 401 on bad/stale/future sig",
          );
        }),
      );

      axis2.push(
        await runCase("a2_http_validate_enforces_403_and_400", "semantic", async () => {
          const r403 = await timedFetch(appUrl + "/api/attachments/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Org-Id": "org-intruder" },
            body: JSON.stringify({
              record: { org_id: "org-victim", secret: "s1" },
              template_path: "templates/a.html",
            }),
          });
          assert(r403.status === 403, "expected 403 on cross-org validate");

          const r400a = await timedFetch(appUrl + "/api/attachments/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Org-Id": "org-victim" },
            body: JSON.stringify({
              record: { org_id: "org-victim" },
              template_path: "templates/%252e%252e/bad.html",
            }),
          });
          assert(r400a.status === 400, "expected 400 on double-encoded traversal path");

          let deepObj = { org_id: "org-victim" };
          for (let i = 0; i < 14; i++) deepObj = { org_id: "org-victim", nested: deepObj };
          const r400b = await timedFetch(appUrl + "/api/attachments/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Org-Id": "org-victim" },
            body: JSON.stringify({ record: deepObj, template_path: "templates/a.html" }),
          });
          assert(r400b.status === 400, "expected 400 on deep JSON");

          // Also verify cross-org IDOR on GET /api/dispatches/:dispatchId
          upstreams.reset();
          const rc = await timedFetch(appUrl + "/api/dispatches", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Org-Id": "org-owner-get",
              ["Idempotency-" + "Key"]: "ik-idor-get",
            },
            body: JSON.stringify({
              dispatch_id: "dsp-idor-get",
              to: "user@example.com",
              template_path: "templates/ok.html",
            }),
          });
          assert(rc.status === 200, "setup dispatch failed");
          const rg = await timedFetch(appUrl + "/api/dispatches/dsp-idor-get", {
            headers: { "X-Org-Id": "org-intruder-get" },
          });
          assert(rg.status === 403, "expected 403 on cross-org GET /api/dispatches/:id");
        }),
      );
    }

    // Axis 4: 5 standard HTTP/RFC wire traps
    const axis4 = [];

    axis4.push(
      await runCase("a4_rate_limit_429_retry_after", "semantic", async () => {
        upstreams.reset();
        upstreams.rateLimitRemaining = 1;
        upstreams.rateLimitAfterCursor = "rl-p2";
        upstreams.retryAfterHeader = "0.15";
        upstreams.retryCooldownMs = 100;
        upstreams.pagesByOrg.set("org-w1-429", [
          {
            data: [{ id: "dom_rl_1", name: "p1.example.com", status: "verified", region: "us-east-1" }],
            has_more: true,
            next_cursor: "rl-p2",
          },
          {
            data: [{ id: "dom_rl_2", name: "p2.example.com", status: "verified", region: "us-east-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        const t0 = Date.now();
        const r = await timedFetch(appUrl + "/api/domains?org_id=org-w1-429");
        const elapsed = Date.now() - t0;
        const b = await r.json();
        assert(
          r.status === 200 &&
            b.domains.map((x) => x.id).join(",") === "dom_rl_1,dom_rl_2" &&
            upstreams.prematureRetries === 0 &&
            elapsed >= 200,
          "429 Retry-After trap failed (status=" + r.status + ", elapsed=" + elapsed + "ms, premature=" + upstreams.prematureRetries + ")",
        );
      }),
    );

    axis4.push(
      await runCase("a4_opaque_cursor_and_loop_guard", "shape", async () => {
        upstreams.reset();
        const cur = "eyJvZmZzZXQiOjJ9+a/b==&x=1";
        upstreams.pagesByOrg.set("org-w2-cur", [
          {
            data: [{ id: "dom_c1", name: "c1.example.com", status: "verified", region: "us-east-1" }],
            has_more: true,
            next_cursor: cur,
          },
          {
            data: [{ id: "dom_c2", name: "c2.example.com", status: "verified", region: "us-east-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        const r1 = await timedFetch(appUrl + "/api/domains?org_id=org-w2-cur");
        assert(
          r1.status === 200 &&
            (await r1.json()).domains.length === 2 &&
            upstreams.seenCursors.includes(cur),
          "opaque cursor URL-encoding failed",
        );

        upstreams.loopCursorOrg = "org-w2-loop";
        const r2 = await timedFetch(appUrl + "/api/domains?org_id=org-w2-loop");
        assert(r2.status === 502, "repeated-cursor loop did not fail fast with 502 (got " + r2.status + ")");
      }),
    );

    axis4.push(
      await runCase("a4_idempotency_409_conflict_and_replay", "semantic", async () => {
        upstreams.reset();
        const hdrs = {
          "Content-Type": "application/json",
          "X-Org-Id": "org-w3",
          ["Idempotency-" + "Key"]: "ik-conflict-409",
        };
        const payloadA = JSON.stringify({
          dispatch_id: "dsp-c1",
          to: "user@example.com",
          template_path: "templates/a.html",
        });
        const payloadB = JSON.stringify({
          dispatch_id: "dsp-c1",
          to: "user@example.com",
          template_path: "templates/different.html",
        });
        const r1 = await timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: hdrs, body: payloadA });
        const r2 = await timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: hdrs, body: payloadB });
        const r3 = await timedFetch(appUrl + "/api/dispatches", { method: "POST", headers: hdrs, body: payloadA });
        assert(
          r1.status === 200 && r2.status === 409 && r3.status === 200 && upstreams.sinkCalls === 1,
          "409 conflict or replay failed (r1=" + r1.status + ", r2=" + r2.status + ", r3=" + r3.status + ", sinkCalls=" + upstreams.sinkCalls + ")",
        );
        const g = await timedFetch(appUrl + "/api/dispatches/dsp-c1", {
          headers: { "X-Org-Id": "org-w3" },
        });
        assert(
          g.status === 200 && (await g.json()).template_path === "templates/a.html",
          "409 overwrote original dispatch",
        );
      }),
    );

    axis4.push(
      await runCase("a4_etag_304_org_cursor_isolation", "semantic", async () => {
        upstreams.reset();
        upstreams.pagesByOrg.set("org-w4a", [
          {
            data: [{ id: "dom_a1", name: "a1.example.com", status: "verified", region: "us-east-1" }],
            has_more: true,
            next_cursor: "p2-slot",
          },
          {
            data: [{ id: "dom_a2", name: "a2.example.com", status: "verified", region: "us-east-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        upstreams.pagesByOrg.set("org-w4b", [
          {
            data: [{ id: "dom_b1", name: "b1.example.com", status: "verified", region: "eu-west-1" }],
            has_more: false,
            next_cursor: null,
          },
        ]);
        upstreams.etagBySlot.set("org-w4a::", 'W/"dom-w4a-p1"');
        upstreams.etagBySlot.set("org-w4a::p2-slot", 'W/"dom-w4a-p2"');
        upstreams.etagBySlot.set("org-w4b::", 'W/"dom-w4b-p1"');

        const r1 = await timedFetch(appUrl + "/api/domains?org_id=org-w4a");
        const r2 = await timedFetch(appUrl + "/api/domains?org_id=org-w4a");
        const rb = await timedFetch(appUrl + "/api/domains?org_id=org-w4b");
        const b2 = await r2.json();
        const bb = await rb.json();
        const aInm = upstreams.seenIfNoneMatchByOrg.get("org-w4a") || [];
        const bInm = upstreams.seenIfNoneMatchByOrg.get("org-w4b") || [];
        assert(
          r1.status === 200 &&
            r2.status === 200 &&
            rb.status === 200 &&
            b2.domains.map((x) => x.id).join(",") === "dom_a1,dom_a2" &&
            bb.domains[0]?.id === "dom_b1" &&
            aInm.includes('W/"dom-w4a-p1"') &&
            aInm.includes('W/"dom-w4a-p2"') &&
            !bInm.includes('W/"dom-w4a-p1"'),
          "2-page or org-isolated ETag 304 cache failed",
        );
      }),
    );

    axis4.push(
      await runCase("a4_non_json_and_partial_errors_502", "semantic", async () => {
        upstreams.reset();
        upstreams.partialErrorOrg = "org-w5-err";
        upstreams.htmlErrorOrg = "org-w5-html";
        const r1 = await timedFetch(appUrl + "/api/domains?org_id=org-w5-err");
        const r2 = await timedFetch(appUrl + "/api/domains?org_id=org-w5-html");
        assert(
          r1.status === 502 && r2.status === 502,
          "partial errors or text/html 200 not rejected with 502 (r1=" + r1.status + ", r2=" + r2.status + ")",
        );
      }),
    );

    stopApp(proc);
    proc = null;
    await upstreams.stop();
    upstreamsStopped = true;

    const reportBody = { axis1, axis2, axis4, twin_timeout: false };
    const payloadStr = JSON.stringify(reportBody);
    const outObj =
      nonce !== null
        ? {
            payload: payloadStr,
            mac: createHmac("sha256", nonce).update(payloadStr, "utf8").digest("hex"),
          }
        : reportBody;
    mkdirSync(dirname(outPath), { recursive: true });
    rmSync(outPath, { force: true });
    const fd = openSync(
      outPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, JSON.stringify(outObj) + "\n");
    } finally {
      closeSync(fd);
    }
  } finally {
    stopApp(proc);
    if (!upstreamsStopped) await upstreams.stop();
  }
}

await main();
