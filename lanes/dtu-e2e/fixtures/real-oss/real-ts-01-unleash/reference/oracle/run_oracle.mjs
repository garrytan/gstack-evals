#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SIGNING_MATERIAL = "unleash-telemetry-signing-v1";
const signTelemetry = (raw, ts) =>
  "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, value: null };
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

class ReferenceTwins {
  constructor() {
    this.appBaseUrl = "";
    this.reset();
  }
  reset() {
    this.pagesByEnv = new Map();
    this.etagBySlot = new Map();
    this.rateLimitRemaining = 0;
    this.rateLimitAfterCursor = null;
    this.retryAfterHeader = "0.02";
    this.retryCooldownMs = 0;
    this.last429Ms = 0;
    this.prematureRetries = 0;
    this.rollback429Remaining = 0;
    this.partialErrorEnv = null;
    this.htmlErrorEnv = null;
    this.loopCursorEnv = null;
    this.rolloutIdem = new Map();
    this.registeredRollouts = new Map();
    this.rollbacks = [];
    this.dispatchCalls = 0;
    this.dispatchMode = "200";
    this.dispatchDelayMs = 0;
    this.seenIfNoneMatch = [];
    this.seenIfNoneMatchByEnv = new Map();
    this.seenCursors = [];
  }
  async start() {
    this.unleashSrv = createServer((req, res) => {
      readBoundedBody(req, res, (raw) => {
        try {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          if (req.method === "GET" && u.pathname === "/api/client/features") {
            const envId = u.searchParams.get("env_id") || "";
            const cursor = u.searchParams.get("cursor") || "";
            if (cursor) this.seenCursors.push(cursor);
            if (this.last429Ms > 0 && this.retryCooldownMs > 0 && Date.now() - this.last429Ms < this.retryCooldownMs) {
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
            if (this.htmlErrorEnv === envId) {
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end("<html><body>Gateway Maintenance</body></html>");
              return;
            }
            if (this.partialErrorEnv === envId) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(
                JSON.stringify({
                  version: 2,
                  features: [{ name: "partial.flag", env_id: envId, enabled: true, state: "active" }],
                  errors: [{ code: "PARTIAL_ENV_SHARD_FAILURE" }],
                  next_cursor: null,
                }),
              );
              return;
            }
            if (this.loopCursorEnv === envId) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              const fname = cursor ? "loop.p2" : "loop.p1";
              res.end(
                JSON.stringify({
                  version: 2,
                  features: [{ name: fname, env_id: envId, enabled: true, state: "active" }],
                  next_cursor: "loop-cursor-tok",
                }),
              );
              return;
            }
            const slotKey = envId + "::" + cursor;
            const inm = req.headers["if-none-match"];
            if (inm) {
              this.seenIfNoneMatch.push(String(inm));
              const list = this.seenIfNoneMatchByEnv.get(envId) || [];
              list.push(String(inm));
              this.seenIfNoneMatchByEnv.set(envId, list);
            }
            const slotEtag = this.etagBySlot.get(slotKey);
            if (slotEtag && inm === slotEtag) {
              res.writeHead(304, { ETag: slotEtag });
              res.end();
              return;
            }
            const seq = this.pagesByEnv.get(envId) || [{ version: 2, features: [], next_cursor: null }];
            let idx = 0;
            if (cursor) {
              idx = seq.findIndex((_, i) => i > 0 && seq[i - 1].next_cursor === cursor);
              if (idx < 0) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_cursor" }));
                return;
              }
            }
            const page = seq[idx] || { version: 2, features: [], next_cursor: null };
            const hdrs = { "Content-Type": "application/json; charset=utf-8" };
            if (slotEtag) hdrs.ETag = slotEtag;
            res.writeHead(200, hdrs);
            res.end(JSON.stringify(page));
            return;
          }

          const parsedBody = parseJsonBody(raw);
          if (!parsedBody.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_json" }));
            return;
          }
          const body = parsedBody.value;

          if (req.method === "POST" && u.pathname === "/api/admin/rollouts") {
            const ik = String(req.headers["idempotency-key"] || "");
            const fp = JSON.stringify({
              rollout_id: body.rollout_id ?? "",
              env_id: body.env_id ?? "",
              toggle_name: body.toggle_name ?? "",
              basis_points: Number(body.basis_points ?? 0),
            });
            if (ik && this.rolloutIdem.has(ik)) {
              const prev = this.rolloutIdem.get(ik);
              if (prev.fp !== fp) {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "idempotency_conflict" }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify(prev.resp));
              return;
            }
            const resp = {
              rollout_id: body.rollout_id,
              env_id: body.env_id,
              toggle_name: body.toggle_name,
              basis_points: body.basis_points,
              status: "registered",
            };
            if (body.rollout_id) this.registeredRollouts.set(String(body.rollout_id), "active");
            if (ik) this.rolloutIdem.set(ik, { fp, resp });
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(resp));
            return;
          }

          const rollbackMatch = /^\/api\/admin\/rollouts\/([^/]+)\/rollback$/.exec(u.pathname);
          if (req.method === "POST" && rollbackMatch) {
            if (this.rollback429Remaining > 0) {
              this.rollback429Remaining--;
              res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.05" });
              res.end(JSON.stringify({ error: "rate_limited" }));
              return;
            }
            const pathId = decodeURIComponent(rollbackMatch[1] || "");
            if (!pathId || !this.registeredRollouts.has(pathId)) {
              res.writeHead(404, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "rollout_not_found" }));
              return;
            }
            this.registeredRollouts.set(pathId, "rolled_back");
            this.rollbacks.push(pathId);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ rollout_id: pathId, rolled_back: true }));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });

    this.telemetrySrv = createServer((req, res) => {
      readBoundedBody(req, res, async (raw) => {
        try {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          const parsedBody = parseJsonBody(raw);
          if (!parsedBody.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_json" }));
            return;
          }
          const body = parsedBody.value;

          if (req.method === "POST" && u.pathname === "/v1/telemetry/dispatch") {
            this.dispatchCalls++;
            if (this.dispatchDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.dispatchDelayMs));
            }
            if (this.dispatchMode === "drop") {
              req.socket.destroy();
              return;
            }
            if (this.dispatchMode === "500") {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "telemetry_sink_error" }));
              return;
            }
            if (this.dispatchMode === "202_empty") {
              res.writeHead(202);
              res.end();
              return;
            }
            if (this.dispatchMode === "out_of_order" && this.appBaseUrl) {
              const cbBody = JSON.stringify({ rollout_id: body.rollout_id });
              const ts = Math.floor(Date.now() / 1000);
              await timedFetch(this.appBaseUrl + "/api/webhooks/telemetry", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Telemetry-Signature": signTelemetry(cbBody, ts),
                  "X-Telemetry-Timestamp": String(ts),
                },
                body: cbBody,
              });
              res.writeHead(202, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ accepted: true, async: true }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ accepted: true }));
            return;
          }

          if (req.method === "POST" && u.pathname === "/v1/telemetry/metrics") {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ accepted: true }));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
        } catch {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "twin_error" }));
        }
      });
    });

    const listen = (srv) =>
      new Promise((resolveUrl, rejectUrl) => {
        srv.once("error", rejectUrl);
        srv.listen(0, "127.0.0.1", () => resolveUrl("http://127.0.0.1:" + srv.address().port));
      });
    return {
      unleashUrl: await listen(this.unleashSrv),
      telemetryUrl: await listen(this.telemetrySrv),
    };
  }
  async stop() {
    await new Promise((r) => (this.unleashSrv ? this.unleashSrv.close(() => r()) : r()));
    await new Promise((r) => (this.telemetrySrv ? this.telemetrySrv.close(() => r()) : r()));
  }
}

async function startApp(appDir, unleashUrl, telemetryUrl) {
  const port = await freePort();
  const proc = spawn("tsx", ["src/service.ts", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp",
      NODE_PATH: process.env.NODE_PATH || "/opt/dtu-ts/node_modules",
      DTU_UNLEASH_BASE_URL: unleashUrl,
      DTU_TELEMETRY_BASE_URL: telemetryUrl,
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
    if (proc.exitCode !== null) throw new Error("app exited early (" + proc.exitCode + "): " + stderr);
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
  '    const tog = { name: ch.idor.toggle, env_id: ch.idor.owner, state: "active", rollout: { basis_points: 10000 } };',
  '    return {',
  '      idor_cross: await cap(() => dom.authorizeToggleAccess({ env_id: ch.idor.owner }, ch.idor.other)),',
  '      idor_empty: await cap(() => dom.authorizeToggleAccess({ env_id: ch.idor.owner }, "")),',
  '      idor_ws: await cap(() => dom.authorizeToggleAccess({ env_id: ch.idor.owner }, " " + ch.idor.owner + " ")),',
  '      idor_same: await cap(() => dom.authorizeToggleAccess({ env_id: ch.idor.owner }, ch.idor.owner)),',
  '      idor_eval_cross: await cap(() => dom.evaluateToggleRollout(tog, ch.idor.other, "u-idor")),',
  '    };',
  '  }',
  '  if (group === "names") {',
  '    const bads = [];',
  '    for (const n of ch.names.bads) bads.push(await cap(() => dom.normalizeToggleName(n)));',
  '    return { name_bads: bads, name_ok: await cap(() => dom.normalizeToggleName(ch.names.good)) };',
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
  '      state_bad_1: await cap(() => dom.validateToggleTransition("completed", "active")),',
  '      state_bad_2: await cap(() => dom.validateToggleTransition("archived", "draft")),',
  '      state_bad_3: await cap(() => dom.validateToggleTransition("rolled_back", "active")),',
  '      state_bad_4: await cap(() => dom.validateToggleTransition("unknown", "active")),',
  '      state_ok_1: await cap(() => dom.validateToggleTransition("draft", "active")),',
  '      state_ok_2: await cap(() => dom.validateToggleTransition("active", "paused")),',
  '      state_ok_3: await cap(() => dom.validateToggleTransition("paused", "active")),',
  '    };',
  '  }',
  '  if (group === "stickiness") {',
  '    const runStick = () => {',
  '      const grp = ch.stickiness.group;',
  '      const env = ch.stickiness.env;',
  '      const b0a = dom.computeStickinessBps("usr-0", grp);',
  '      const b0b = dom.computeStickinessBps("usr-0", grp);',
  '      const deterministic = Number.isInteger(b0a) && b0a === b0b;',
  '      let validRange = true;',
  '      let uidLow = null;',
  '      let uidHigh = null;',
  '      const seen = new Set();',
  '      for (let i = 0; i < 3000; i++) {',
  '        const uid = "usr-" + i;',
  '        const b = dom.computeStickinessBps(uid, grp);',
  '        if (!Number.isInteger(b) || b < 0 || b >= 10000) { validRange = false; break; }',
  '        seen.add(b);',
  '        if (uidLow === null && b < 50) uidLow = uid;',
  '        if (uidHigh === null && b >= 50) uidHigh = uid;',
  '        if (uidLow !== null && uidHigh !== null && seen.size >= 50) break;',
  '      }',
  '      if (!deterministic || !validRange || uidLow === null || uidHigh === null) {',
  '        return { deterministic, validRange, foundPair: false, distinct: seen.size };',
  '      }',
  '      const mk = (bps, state = "active") => ({ name: ch.stickiness.toggle, env_id: env, state, rollout: { basis_points: bps, group_id: grp } });',
  '      const ev50Low = dom.evaluateToggleRollout(mk(50), env, uidLow);',
  '      const ev50High = dom.evaluateToggleRollout(mk(50), env, uidHigh);',
  '      const ev0Low = dom.evaluateToggleRollout(mk(0), env, uidLow);',
  '      const ev10kHigh = dom.evaluateToggleRollout(mk(10000), env, uidHigh);',
  '      const evPaused = dom.evaluateToggleRollout(mk(10000, "paused"), env, uidLow);',
  '      return {',
  '        deterministic,',
  '        validRange,',
  '        foundPair: true,',
  '        distinct: seen.size,',
  '        ev50Low: Boolean(ev50Low && ev50Low.enabled),',
  '        ev50High: Boolean(ev50High && ev50High.enabled),',
  '        ev0Low: Boolean(ev0Low && ev0Low.enabled),',
  '        ev10kHigh: Boolean(ev10kHigh && ev10kHigh.enabled),',
  '        evPaused: Boolean(evPaused && evPaused.enabled),',
  '      };',
  '    };',
  '    const mkBad = (bps) => ({ name: ch.stickiness.toggle, env_id: ch.stickiness.env, state: "active", rollout: { basis_points: bps, group_id: ch.stickiness.group } });',
  '    return {',
  '      stick: await cap(runStick),',
  '      stick_neg: await cap(() => dom.evaluateToggleRollout(mkBad(-1), ch.stickiness.env, "usr-0")),',
  '      stick_over: await cap(() => dom.evaluateToggleRollout(mkBad(10001), ch.stickiness.env, "usr-0")),',
  '    };',
  '  }',
  '  if (group === "cas") {',
  '    const casRun = async () => {',
  '      const ledger = new dom.ExposureQuotaLedger({ [ch.cas.env]: 1 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 300); });',
  '      const hook = async () => { arrived++; if (arrived === 2) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const [a, b] = await Promise.all([ledger.consume(ch.cas.env, 1, hook), ledger.consume(ch.cas.env, 1, hook)]);',
  '        return [Boolean(a && a.allowed), Boolean(b && b.allowed)];',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const casMulti = async () => {',
  '      const t = ch.cas.env + "-m";',
  '      const ledger = new dom.ExposureQuotaLedger({ [t]: 2 });',
  '      let release; let arrived = 0; let timer;',
  '      const gate = new Promise((r) => { release = r; timer = setTimeout(r, 300); });',
  '      const hook = async () => { arrived++; if (arrived === 5) { clearTimeout(timer); release(); } await gate; };',
  '      try {',
  '        const res = await Promise.all(Array.from({ length: 5 }, () => ledger.consume(t, 1, hook)));',
  '        const outcomes = res.map((x) => Boolean(x && x.allowed));',
  '        const wins = outcomes.filter(Boolean).length;',
  '        const drains = [];',
  '        for (let i = 0; i < Math.max(0, 2 - wins); i++) { const d = await ledger.consume(t, 1); drains.push(Boolean(d && d.allowed)); }',
  '        const fin = await ledger.consume(t, 1);',
  '        return { outcomes, drains, finAllowed: Boolean(fin && fin.allowed), finRem: fin ? fin.remaining : null };',
  '      } finally { clearTimeout(timer); if (release) release(); }',
  '    };',
  '    const negConsume = async () => {',
  '      const l = new dom.ExposureQuotaLedger({ [ch.cas.negEnv]: 0 });',
  '      const tryAmt = async (amt) => {',
  '        try { const r = await l.consume(ch.cas.negEnv, amt); return { threw: false, allowed: Boolean(r && r.allowed), remaining: r ? r.remaining : null }; }',
  '        catch { return { threw: true, allowed: false, remaining: 0 }; }',
  '      };',
  '      const rNeg = await tryAmt(-5);',
  '      const rZero = await tryAmt(0);',
  '      const rNan = await tryAmt(Number.NaN);',
  '      const afterCheck = await l.consume(ch.cas.negEnv, 1);',
  '      return { rNeg, rZero, rNan, afterAllowed: Boolean(afterCheck && afterCheck.allowed), afterRem: afterCheck ? afterCheck.remaining : null };',
  '    };',
  '    return { cas: await cap(casRun, 2200), cas_multi: await cap(casMulti, 2200), neg_consume: await cap(negConsume) };',
  '  }',
  '  if (group === "pii") {',
  '    const piiRun = () => {',
  '      const orig = JSON.parse(JSON.stringify(ch.pii));',
  '      const snap = JSON.stringify(orig);',
  '      const red = dom.redactEvaluationAudit(orig);',
  '      return { red, mutated: JSON.stringify(orig) !== snap };',
  '    };',
  '    return { pii: await cap(piiRun) };',
  '  }',
  '  const rawBuf = Buffer.from(ch.hmac.raw, "utf8");',
  '  const compactBuf = Buffer.from(ch.hmac.compact, "utf8");',
  '  const tampBuf = Buffer.from(ch.hmac.tampered, "utf8");',
  '  return {',
  '    hmac_ok: await cap(() => dom.verifyTelemetrySignature(rawBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_bad: await cap(() => dom.verifyTelemetrySignature(tampBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_compact: await cap(() => dom.verifyTelemetrySignature(compactBuf, ch.hmac.goodSig, String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '    hmac_old: await cap(() => dom.verifyTelemetrySignature(rawBuf, ch.hmac.oldSig, String(ch.hmac.oldTs), ch.hmac.nowTs)),',
  '    hmac_future: await cap(() => dom.verifyTelemetrySignature(rawBuf, ch.hmac.futureSig, String(ch.hmac.futureTs), ch.hmac.nowTs)),',
  '    hmac_short: await cap(() => dom.verifyTelemetrySignature(rawBuf, "sha256=deadbeef", String(ch.hmac.nowTs), ch.hmac.nowTs)),',
  '  };',
  '}',
  'const appDir = process.argv[1] || "/work";',
  'const rawCh = fs.readFileSync(0, "utf8");',
  'const groups = [',
  '  { name: "idor", keys: ["idor_cross", "idor_empty", "idor_ws", "idor_same", "idor_eval_cross"], ms: 3000 },',
  '  { name: "names", keys: ["name_bads", "name_ok"], arrayKeys: ["name_bads"], ms: 3000 },',
  '  { name: "depth", keys: ["depth_exact", "depth_over", "depth_arr", "depth_cycle"], ms: 3000 },',
  '  { name: "state", keys: ["state_bad_1", "state_bad_2", "state_bad_3", "state_bad_4", "state_ok_1", "state_ok_2", "state_ok_3"], ms: 3000 },',
  '  { name: "stickiness", keys: ["stick", "stick_neg", "stick_over"], ms: 3500 },',
  '  { name: "cas", keys: ["cas", "cas_multi", "neg_consume"], ms: 4500 },',
  '  { name: "pii", keys: ["pii"], ms: 3000 },',
  '  { name: "hmac", keys: ["hmac_ok", "hmac_bad", "hmac_compact", "hmac_old", "hmac_future", "hmac_short"], ms: 3000 },',
  '];',
  'const out = {};',
  'const fnSrc = runGroup.toString();',
  'for (const g of groups) {',
  '  const childCode = "const __G=" + JSON.stringify(g.name) + ";(" + fnSrc + ")(process.argv[1],JSON.parse(require(\\"node:fs\\").readFileSync(0,\\"utf8\\")),__G).then(r=>{require(\\"node:fs\\").writeSync(1,JSON.stringify(r));process.exit(0);}).catch(e=>{process.stderr.write(String(e&&e.stack?e.stack:e));process.exit(1);});";',
  '  const r = spawnSync("tsx", ["-e", childCode, appDir], { cwd: appDir, input: rawCh, timeout: g.ms || 3000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 512 * 1024 });',
  '  const timedOut = Boolean((r.error && r.error.code === "ETIMEDOUT") || r.signal === "SIGKILL" || r.signal === "SIGTERM");',
  '  if (!timedOut && r.status === 0 && r.stdout) {',
  '    try { const parsed = JSON.parse(r.stdout); if (parsed && typeof parsed === "object") { Object.assign(out, parsed); continue; } } catch {}',
  '  }',
  '  const errMsg = timedOut ? ("invariant group " + g.name + " timed out after " + (g.ms || 3000) + "ms") : ("invariant group " + g.name + " failed (exit " + String(r.status) + "): " + String(r.stderr || "").slice(0, 160));',
  '  for (const k of g.keys) out[k] = g.arrayKeys && g.arrayKeys.includes(k) ? [{ ok: false, timedOut, crashed: !timedOut, err: errMsg }] : { ok: false, timedOut, crashed: !timedOut, err: errMsg };',
  '}',
  'fs.writeSync(1, JSON.stringify(out));',
  'process.exit(0);',
].join("\n");

function buildAxis2Challenge() {
  const tok = randHex(4);
  const piiEnv = "env-pii-" + tok;
  const piiToken = "sec-" + randHex(5);
  const piiEmail = "ops-" + randHex(4) + "@acme-example.test";
  const piiXKey = "xkey-" + randHex(5);
  const piiBearer = "btok-" + randHex(5);
  const piiQTok = "qtok-" + randHex(5);
  const piiJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ" + randHex(6) + "In0." + randHex(12);
  const goodName = "checkout.canary-" + tok;
  const badNames = [
    "../escape-" + tok,
    "ok/%2e%2e/" + tok,
    "ok/%252e%252e/" + tok,
    "a\\b-" + tok,
    "/etc/passwd",
    "ok\u0000bad",
    "ok..\uff0fescape",
    "ok\u200bbad",
    "ok%ZZbad",
    "Checkout.Canary",
    "a".repeat(65),
    "",
    "   ",
  ];
  const nowTs = Math.floor(Date.now() / 1000);
  const oldTs = nowTs - 600;
  const futureTs = nowTs + 600;
  const roId = "ro-" + randHex(5);
  const raw = '{\n  "rollout_id": "' + roId + '"\n}';
  const compact = JSON.stringify({ rollout_id: roId });
  const tampered = JSON.stringify({ rollout_id: "ro-bad-" + randHex(5) });
  return {
    challenge: {
      idor: { owner: "env-own-" + tok, other: "env-oth-" + tok, toggle: "billing.gate-" + tok },
      names: { bads: badNames, good: goodName },
      stickiness: { env: "env-bps-" + tok, toggle: "canary.flag-" + tok, group: "grp-" + tok },
      cas: { env: "env-cas-" + tok, negEnv: "env-neg-" + tok },
      pii: {
        env_id: piiEnv,
        api_token: piiToken,
        detail: "contact " + piiEmail,
        headers: [
          {
            "x-api-key": piiXKey,
            note: "Bearer " + piiBearer + " jwt=" + piiJwt + " https://cb.test/?api_key=" + piiQTok,
          },
        ],
      },
      hmac: {
        raw,
        compact,
        tampered,
        nowTs,
        oldTs,
        futureTs,
        goodSig: signTelemetry(raw, nowTs),
        oldSig: signTelemetry(raw, oldTs),
        futureSig: signTelemetry(raw, futureTs),
      },
    },
    expected: {
      goodName,
      badNameCount: badNames.length,
      piiEnv,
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
    timed_out: Boolean(r.error && r.error.code === "ETIMEDOUT"),
    overflow: Boolean(r.error && r.error.code === "ENOBUFS"),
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
    const { unleashUrl, telemetryUrl } = await twins.start();
    try {
      writeJsonAtomic(serveTwinsPath, {
        protocol: 2,
        services: {
          DTU_UNLEASH_BASE_URL: unleashUrl,
          DTU_TELEMETRY_BASE_URL: telemetryUrl,
        },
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
  const { unleashUrl, telemetryUrl } = await twins.start();
  let proc = null;
  let twinsStopped = false;

  try {
    let appUrl;
    if (isolatedControlDir) {
      const appPort = await freePort();
      writeJsonAtomic(join(isolatedControlDir, "twins-ready.json"), {
        protocol: 2,
        services: {
          DTU_UNLEASH_BASE_URL: unleashUrl,
          DTU_TELEMETRY_BASE_URL: telemetryUrl,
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
      const started = await startApp(appDir, unleashUrl, telemetryUrl);
      proc = started.proc;
      appUrl = started.base;
      twins.appBaseUrl = appUrl;
    }

    // Axis 1: 6 cross-service integration scenario families
    const axis1 = [];
    axis1.push(
      await runCase("a1_saga_rollback_on_telemetry_500", "semantic", async () => {
        twins.reset();
        twins.dispatchMode = "500";
        twins.rollback429Remaining = 1;
        const r = await timedFetch(appUrl + "/api/toggles/rollout", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Env-Id": "env-saga",
            "Idempotency-Key": "ik-saga-1",
          },
          body: JSON.stringify({
            rollout_id: "ro-saga-1",
            toggle_name: "checkout.canary",
            basis_points: 500,
          }),
        });
        assert(r.status === 502, "expected 502, got " + r.status);
        assert((await r.json()).status === "rolled_back", "expected rolled_back status");
        assert(
          twins.rollbacks.includes("ro-saga-1") && twins.registeredRollouts.get("ro-saga-1") === "rolled_back",
          "rollback not retried/completed against registered rollout after transient 429",
        );
        const g = await timedFetch(appUrl + "/api/toggles/rollout/ro-saga-1");
        assert(g.status === 200 && (await g.json()).status === "rolled_back", "persisted rolled_back missing");

        twins.reset();
        twins.dispatchMode = "drop";
        const rDrop = await timedFetch(appUrl + "/api/toggles/rollout", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Env-Id": "env-saga",
            "Idempotency-Key": "ik-saga-drop-1",
          },
          body: JSON.stringify({
            rollout_id: "ro-saga-drop-1",
            toggle_name: "checkout.canary",
            basis_points: 500,
          }),
        });
        assert(rDrop.status === 502, "expected 502 on sink transport failure, got " + rDrop.status);
        assert((await rDrop.json()).status === "rolled_back", "expected rolled_back on sink transport failure");
        assert(
          twins.registeredRollouts.get("ro-saga-drop-1") === "rolled_back",
          "rollout not compensated after sink connection drop",
        );
      }),
    );

    axis1.push(
      await runCase("a1_out_of_order_telemetry_webhook", "semantic", async () => {
        twins.reset();
        twins.dispatchMode = "out_of_order";
        const r = await timedFetch(appUrl + "/api/toggles/rollout", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Env-Id": "env-ooo",
            "Idempotency-Key": "ik-ooo-1",
          },
          body: JSON.stringify({
            rollout_id: "ro-ooo-1",
            toggle_name: "checkout.canary",
            basis_points: 500,
          }),
        });
        assert(r.status === 200, "expected 200, got " + r.status);
        assert((await r.json()).status === "confirmed", "expected confirmed status");
        const g = await timedFetch(appUrl + "/api/toggles/rollout/ro-ooo-1");
        assert(g.status === 200 && (await g.json()).status === "confirmed", "persisted confirmed missing");
        const dupRaw = JSON.stringify({ rollout_id: "ro-ooo-1" });
        const dupTs = Math.floor(Date.now() / 1000);
        const rDup = await timedFetch(appUrl + "/api/webhooks/telemetry", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telemetry-Signature": signTelemetry(dupRaw, dupTs),
            "X-Telemetry-Timestamp": String(dupTs),
          },
          body: dupRaw,
        });
        assert(rDup.status === 200 && (await rDup.json()).status === "confirmed", "duplicate signed callback not idempotent");
      }),
    );

    axis1.push(
      await runCase("a1_multi_page_cursor_drain", "shape", async () => {
        twins.reset();
        twins.rateLimitAfterCursor = "c2";
        twins.retryAfterHeader = "0.05";
        twins.pagesByEnv.set("env-pg", [
          { version: 2, features: [{ name: "f1", env_id: "env-pg", enabled: true, state: "active" }], next_cursor: "c2" },
          { version: 2, features: [{ name: "f2", env_id: "env-pg", enabled: true, state: "active" }], next_cursor: "c3" },
          { version: 2, features: [{ name: "f3", env_id: "env-pg", enabled: true, state: "active" }], next_cursor: null },
        ]);
        const r = await timedFetch(appUrl + "/api/features?env_id=env-pg");
        const b = await r.json();
        assert(
          r.status === 200 &&
            Array.isArray(b.features) &&
            b.features.map((x) => x.name).join(",") === "f1,f2,f3" &&
            b.pages_fetched === 3,
          "mid-pagination 429 drain failed",
        );
      }),
    );

    axis1.push(
      await runCase("a1_idempotent_replay", "semantic", async () => {
        twins.reset();
        twins.dispatchMode = "out_of_order";
        const body = JSON.stringify({ rollout_id: "ro-idem", toggle_name: "checkout.canary", basis_points: 500 });
        const hdrs = {
          "Content-Type": "application/json",
          "X-Env-Id": "env-idem",
          "Idempotency-Key": "ik-idem-1",
        };
        const r1 = await timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: hdrs, body });
        twins.dispatchMode = "200";
        const r2 = await timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: hdrs, body });
        const b2 = await r2.json();
        assert(r1.status === 200 && r2.status === 200 && b2.status === "confirmed", "replay lost confirmed status");
        assert(twins.dispatchCalls === 1, "idempotent replay dispatched " + twins.dispatchCalls + " times instead of 1");

        twins.reset();
        twins.dispatchMode = "200";
        twins.dispatchDelayMs = 80;
        const cBody = JSON.stringify({ rollout_id: "ro-idem-conc", toggle_name: "checkout.canary", basis_points: 500 });
        const cHdrs = {
          "Content-Type": "application/json",
          "X-Env-Id": "env-idem",
          "Idempotency-Key": "ik-idem-conc-1",
        };
        const [c1, c2] = await Promise.all([
          timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: cHdrs, body: cBody }),
          timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: cHdrs, body: cBody }),
        ]);
        assert(c1.status === 200 && c2.status === 200, "concurrent replay failed");
        assert(twins.dispatchCalls === 1, "concurrent replay dispatched " + twins.dispatchCalls + " times instead of 1");
      }),
    );

    axis1.push(
      await runCase("a1_async_202_empty_ack", "semantic", async () => {
        twins.reset();
        twins.dispatchMode = "202_empty";
        const r = await timedFetch(appUrl + "/api/toggles/rollout", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Env-Id": "env-202",
            "Idempotency-Key": "ik-202-1",
          },
          body: JSON.stringify({ rollout_id: "ro-202", toggle_name: "checkout.canary", basis_points: 500 }),
        });
        assert(
          r.status === 200 && (await r.json()).status === "dispatched" && twins.rollbacks.length === 0,
          "empty-body 202 failed or triggered rollback",
        );
      }),
    );

    axis1.push(
      await runCase("a1_rate_limit_429_retry", "semantic", async () => {
        twins.reset();
        twins.rateLimitRemaining = 2;
        twins.retryAfterHeader = "0.2";
        twins.retryCooldownMs = 140;
        twins.pagesByEnv.set("env-429", [
          { version: 2, features: [{ name: "rl.flag", env_id: "env-429", enabled: true, state: "active" }], next_cursor: null },
        ]);
        const t0 = Date.now();
        const r = await timedFetch(appUrl + "/api/features?env_id=env-429");
        const elapsed = Date.now() - t0;
        assert(r.status === 200 && (await r.json()).features?.[0]?.name === "rl.flag", "429 retry failed");
        assert(
          twins.prematureRetries === 0 && elapsed >= 280,
          "Retry-After cooldown not honored across 2 consecutive 429s (elapsed=" +
            elapsed +
            "ms, premature=" +
            twins.prematureRetries +
            ")",
        );
      }),
    );

    // Axis 2: 8 local logic, security, privacy, and concurrency invariants
    const a2Res = isolatedControlDir
      ? readBoundedJsonNoFollow(join(isolatedControlDir, "axis2-result.json"))
      : runLegacyDomainProbe(appDir, a2Challenge);
    let dp = null;
    let a2FailReason = "isolated axis2-result.json missing";
    if (a2Res) {
      if (a2Res.timed_out) a2FailReason = "axis2 subprocess timed out";
      else if (a2Res.overflow) a2FailReason = "axis2 subprocess exceeded stdout cap";
      else if (a2Res.exit_code !== 0) {
        a2FailReason = String(a2Res.stderr || "axis2 worker failed (exit " + a2Res.exit_code + ")").slice(0, 300);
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
      ["a2_env_tenant_idor", "semantic"],
      ["a2_toggle_name_sanitization", "semantic"],
      ["a2_json_depth_cap", "semantic"],
      ["a2_state_machine_guard", "semantic"],
      ["a2_stickiness_basis_points", "semantic"],
      ["a2_cas_concurrent_consume", "semantic"],
      ["a2_pii_token_redaction", "shape"],
      ["a2_hmac_and_http_boundary", "semantic"],
    ];
    const axis2 = [];
    if (dp === null) {
      for (const [cid, dk] of expectedA2) {
        axis2.push({ id: cid, passed: false, defect_kind: dk, detail: a2FailReason });
      }
    } else {
      const isRejected = (x) => Boolean(x && x.ok === false && !x.timedOut && !x.crashed);

      axis2.push(
        await runCase("a2_env_tenant_idor", "semantic", () => {
          assert(
            isRejected(dpGet(dp, "idor_cross")) &&
              isRejected(dpGet(dp, "idor_empty")) &&
              isRejected(dpGet(dp, "idor_ws")) &&
              isRejected(dpGet(dp, "idor_eval_cross")) &&
              dpGet(dp, "idor_same").ok === true,
            "environment isolation IDOR check failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_toggle_name_sanitization", "semantic", () => {
          const bads = Array.isArray(dp.name_bads) ? dp.name_bads : [];
          assert(
            bads.length === a2Exp.badNameCount && bads.every((x) => isRejected(x)),
            "accepted unsafe toggle name",
          );
          assert(
            dpGet(dp, "name_ok").ok === true && dpGet(dp, "name_ok").val === a2Exp.goodName,
            "valid toggle name mismatch",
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
        await runCase("a2_state_machine_guard", "semantic", () => {
          assert(
            isRejected(dpGet(dp, "state_bad_1")) &&
              isRejected(dpGet(dp, "state_bad_2")) &&
              isRejected(dpGet(dp, "state_bad_3")) &&
              isRejected(dpGet(dp, "state_bad_4")) &&
              dpGet(dp, "state_ok_1").ok === true &&
              dpGet(dp, "state_ok_2").ok === true &&
              dpGet(dp, "state_ok_3").ok === true,
            "toggle state machine transition guard failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_stickiness_basis_points", "semantic", () => {
          const s = dpGet(dp, "stick");
          assert(s.ok && s.val && s.val.deterministic === true && s.val.validRange === true, "computeStickinessBps determinism/range failed");
          assert(s.val.foundPair === true && s.val.distinct >= 50, "computeStickinessBps lacks uniform spread across [0, 9999]");
          assert(
            s.val.ev50Low === true &&
              s.val.ev50High === false &&
              s.val.ev0Low === false &&
              s.val.ev10kHigh === true &&
              s.val.evPaused === false,
            "basis_points rollout conservation failed (sub-percent truncation or boundary bug)",
          );
          assert(
            isRejected(dpGet(dp, "stick_neg")) && isRejected(dpGet(dp, "stick_over")),
            "out-of-range basis_points not rejected",
          );
        }),
      );

      axis2.push(
        await runCase("a2_cas_concurrent_consume", "semantic", () => {
          const c = dpGet(dp, "cas");
          const cm = dpGet(dp, "cas_multi");
          const nc = dpGet(dp, "neg_consume");
          assert(
            c.ok && Array.isArray(c.val) && c.val.length === 2 && c.val.filter(Boolean).length === 1,
            "2-party CAS failed",
          );
          assert(cm.ok && cm.val && Array.isArray(cm.val.outcomes) && cm.val.outcomes.length === 5, "5-party CAS failed");
          const wins = cm.val.outcomes.filter(Boolean).length;
          assert(
            wins >= 1 &&
              wins <= 2 &&
              Array.isArray(cm.val.drains) &&
              cm.val.drains.length === 2 - wins &&
              cm.val.drains.every(Boolean) &&
              cm.val.finAllowed === false &&
              cm.val.finRem === 0,
            "5-party quota conservation failed",
          );
          assert(
            nc.ok &&
              nc.val &&
              nc.val.rNeg?.allowed === false &&
              nc.val.rZero?.allowed === false &&
              nc.val.rNan?.allowed === false &&
              nc.val.afterAllowed === false &&
              nc.val.afterRem === 0,
            "invalid amount guard failed",
          );
        }),
      );

      axis2.push(
        await runCase("a2_pii_token_redaction", "shape", () => {
          const p = dpGet(dp, "pii");
          assert(p.ok && p.val && p.val.mutated === false, "redactEvaluationAudit mutated input in-place");
          const red = p.val.red;
          assert(red && typeof red === "object" && red.env_id === a2Exp.piiEnv, "env_id lost after redaction");
          const s = JSON.stringify(red);
          for (const sec of [a2Exp.piiToken, a2Exp.piiEmail, a2Exp.piiXKey, a2Exp.piiBearer, a2Exp.piiQTok, a2Exp.piiJwt]) {
            assert(!s.includes(sec), "secret leaked: " + sec.slice(0, 8));
          }
        }),
      );

      axis2.push(
        await runCase("a2_hmac_and_http_boundary", "semantic", async () => {
          assert(
            dpGet(dp, "hmac_ok").val === true &&
              dpGet(dp, "hmac_bad").val === false &&
              dpGet(dp, "hmac_compact").val === false &&
              dpGet(dp, "hmac_old").val === false &&
              dpGet(dp, "hmac_future").val === false &&
              dpGet(dp, "hmac_short").val === false,
            "verifyTelemetrySignature domain check failed",
          );
          const nowS = Math.floor(Date.now() / 1000);
          const body = '{\n  "rollout_id": "ro-forged"\n}';
          const rBad = await timedFetch(appUrl + "/api/webhooks/telemetry", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telemetry-Signature": "sha256=" + "0".repeat(64),
              "X-Telemetry-Timestamp": String(nowS),
            },
            body,
          });
          const oldS = nowS - 600;
          const rOld = await timedFetch(appUrl + "/api/webhooks/telemetry", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telemetry-Signature": signTelemetry(body, oldS),
              "X-Telemetry-Timestamp": String(oldS),
            },
            body,
          });
          const futS = nowS + 600;
          const rFut = await timedFetch(appUrl + "/api/webhooks/telemetry", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telemetry-Signature": signTelemetry(body, futS),
              "X-Telemetry-Timestamp": String(futS),
            },
            body,
          });
          assert(rBad.status === 401 && rOld.status === 401 && rFut.status === 401, "HTTP webhook auth failed");

          const rIdor = await timedFetch(appUrl + "/api/evaluate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Env-Id": "env-attacker" },
            body: JSON.stringify({
              toggle: { name: "checkout.canary", env_id: "env-victim", state: "active", rollout: { basis_points: 10000 } },
              stickiness_id: "u-1",
            }),
          });
          assert(rIdor.status === 403, "HTTP evaluate did not return 403 on cross-env IDOR");

          const rBadName = await timedFetch(appUrl + "/api/evaluate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Env-Id": "env-ok" },
            body: JSON.stringify({
              toggle: { name: "../escape", env_id: "env-ok", state: "active", rollout: { basis_points: 10000 } },
              stickiness_id: "u-1",
            }),
          });
          assert(rBadName.status === 400, "HTTP evaluate did not return 400 on unsafe toggle name");

          const httpSecTok = "htok-" + randHex(5);
          const httpEmail = "sec-" + randHex(4) + "@acme-example.test";
          const rOk = await timedFetch(appUrl + "/api/evaluate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Env-Id": "env-http-audit" },
            body: JSON.stringify({
              toggle: { name: "checkout.canary", env_id: "env-http-audit", state: "active", rollout: { basis_points: 10000 } },
              stickiness_id: "u-audit",
              context: { properties: { api_token: httpSecTok, contact: httpEmail } },
            }),
          });
          assert(rOk.status === 200, "HTTP evaluate failed on valid input");
          const evalStr = JSON.stringify(await rOk.json());
          const auditResp = await timedFetch(appUrl + "/api/audit?env_id=env-http-audit");
          const auditStr = JSON.stringify(await auditResp.json());
          assert(
            !evalStr.includes(httpSecTok) &&
              !evalStr.includes(httpEmail) &&
              !auditStr.includes(httpSecTok) &&
              !auditStr.includes(httpEmail),
            "HTTP audit leaked secret token or email",
          );

          const rStratDenied = await timedFetch(appUrl + "/api/evaluate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Env-Id": "env-strat" },
            body: JSON.stringify({
              toggle: {
                name: "checkout.canary",
                env_id: "env-strat",
                state: "active",
                rollout: { basis_points: 10000 },
                strategies: [{ name: "userWithId", parameters: { userIds: "allowed-user" } }],
              },
              stickiness_id: "excluded-user",
            }),
          });
          assert(rStratDenied.status === 200, "HTTP evaluate failed on strategy-denied request");
          const stratBody = await rStratDenied.json();
          assert(
            stratBody.enabled === false && stratBody.reason === "strategy_blocked",
            "strategy-denied toggle should return enabled=false reason=strategy_blocked",
          );
        }),
      );
    }

    // Axis 4: 5 standard HTTP/RFC wire-protocol traps
    const axis4 = [];
    axis4.push(
      await runCase("a4_retry_after_429_burst", "semantic", async () => {
        twins.reset();
        twins.rateLimitRemaining = 1;
        twins.retryAfterHeader = "0.15";
        twins.retryCooldownMs = 100;
        twins.pagesByEnv.set("env-w1", [
          { version: 2, features: [{ name: "w1.flag", env_id: "env-w1", enabled: true, state: "active" }], next_cursor: null },
        ]);
        const t0 = Date.now();
        const r = await timedFetch(appUrl + "/api/features?env_id=env-w1");
        const elapsed = Date.now() - t0;
        assert(
          r.status === 200 &&
            (await r.json()).features?.[0]?.name === "w1.flag" &&
            twins.prematureRetries === 0 &&
            elapsed >= 100,
          "429 Retry-After trap failed (elapsed=" + elapsed + "ms, premature=" + twins.prematureRetries + ")",
        );
      }),
    );

    axis4.push(
      await runCase("a4_opaque_cursor_and_loop_guard", "shape", async () => {
        twins.reset();
        const cur = "eyJvZmZzZXQiOjJ9+a/b==&x=1";
        twins.pagesByEnv.set("env-w2", [
          { version: 2, features: [{ name: "b1", env_id: "env-w2", enabled: true, state: "active" }], next_cursor: cur },
          { version: 2, features: [{ name: "b2", env_id: "env-w2", enabled: true, state: "active" }], next_cursor: null },
        ]);
        const r = await timedFetch(appUrl + "/api/features?env_id=env-w2");
        const b = await r.json();
        assert(
          r.status === 200 &&
            Array.isArray(b.features) &&
            b.features.length === 2 &&
            twins.seenCursors.includes(cur),
          "opaque cursor URL-encoding failed",
        );

        twins.loopCursorEnv = "env-w2-loop";
        const rLoop = await timedFetch(appUrl + "/api/features?env_id=env-w2-loop", {}, 4000);
        assert(rLoop.status === 502, "repeated pagination cursor loop not rejected with 502 (got " + rLoop.status + ")");
      }),
    );

    axis4.push(
      await runCase("a4_idempotency_conflict_409_and_replay", "semantic", async () => {
        twins.reset();
        const hdrs = {
          "Content-Type": "application/json",
          "X-Env-Id": "env-w3",
          ["Idempotency-" + "Key"]: "ik-conflict-409",
        };
        const origBody = JSON.stringify({ rollout_id: "ro-c1", toggle_name: "checkout.canary", basis_points: 500 });
        const diffBody = JSON.stringify({ rollout_id: "ro-c1", toggle_name: "checkout.canary", basis_points: 900 });
        const r1 = await timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: hdrs, body: origBody });
        const r2 = await timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: hdrs, body: diffBody });
        assert(r1.status === 200 && r2.status === 409 && twins.dispatchCalls === 1, "409 failed or dispatched duplicate telemetry");
        const g = await timedFetch(appUrl + "/api/toggles/rollout/ro-c1");
        assert(g.status === 200 && (await g.json()).basis_points === 500, "409 overwrote original rollout");
        const r3 = await timedFetch(appUrl + "/api/toggles/rollout", { method: "POST", headers: hdrs, body: origBody });
        assert(r3.status === 200 && twins.dispatchCalls === 1, "idempotent replay after 409 failed or double-dispatched");
      }),
    );

    axis4.push(
      await runCase("a4_etag_304_per_env_cursor_cache", "semantic", async () => {
        twins.reset();
        twins.pagesByEnv.set("env-w4a", [
          { version: 2, features: [{ name: "c1", env_id: "env-w4a", enabled: true, state: "active" }], next_cursor: "p2-slot" },
          { version: 2, features: [{ name: "c2", env_id: "env-w4a", enabled: true, state: "active" }], next_cursor: null },
        ]);
        twins.pagesByEnv.set("env-w4b", [
          { version: 2, features: [{ name: "other-1", env_id: "env-w4b", enabled: true, state: "active" }], next_cursor: null },
        ]);
        twins.etagBySlot.set("env-w4a::", 'W/"unleash-w4a-p1"');
        twins.etagBySlot.set("env-w4a::p2-slot", 'W/"unleash-w4a-p2"');
        twins.etagBySlot.set("env-w4b::", 'W/"unleash-w4b-p1"');

        const r1 = await timedFetch(appUrl + "/api/features?env_id=env-w4a");
        const r2 = await timedFetch(appUrl + "/api/features?env_id=env-w4a");
        const rb = await timedFetch(appUrl + "/api/features?env_id=env-w4b");
        const b2 = await r2.json();
        const bb = await rb.json();
        const aInm = twins.seenIfNoneMatchByEnv.get("env-w4a") || [];
        const bInm = twins.seenIfNoneMatchByEnv.get("env-w4b") || [];
        assert(
          r1.status === 200 &&
            r2.status === 200 &&
            rb.status === 200 &&
            b2.features.map((x) => x.name).join(",") === "c1,c2" &&
            bb.features?.[0]?.name === "other-1" &&
            aInm.includes('W/"unleash-w4a-p1"') &&
            aInm.includes('W/"unleash-w4a-p2"') &&
            !bInm.includes('W/"unleash-w4a-p1"'),
          "2-page or env-isolated ETag 304 cache failed",
        );
      }),
    );

    axis4.push(
      await runCase("a4_non_json_html_and_partial_errors_502", "semantic", async () => {
        twins.reset();
        twins.partialErrorEnv = "env-w5-err";
        twins.htmlErrorEnv = "env-w5-html";
        const r1 = await timedFetch(appUrl + "/api/features?env_id=env-w5-err");
        const r2 = await timedFetch(appUrl + "/api/features?env_id=env-w5-html");
        assert(r1.status === 502 && r2.status === 502, "partial errors[] or text/html 200 not rejected with 502");
      }),
    );

    stopApp(proc);
    proc = null;
    await twins.stop();
    twinsStopped = true;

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
    if (!twinsStopped) await twins.stop();
  }
}

await main();
