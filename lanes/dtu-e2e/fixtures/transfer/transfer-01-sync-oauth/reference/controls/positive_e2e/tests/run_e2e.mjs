#!/usr/bin/env node
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

const startOAuthFallback = () => new Promise((res, rej) => {
  const srv = createServer((req, r) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      if (!ct.includes("application/x-www-form-urlencoded")) {
        r.writeHead(400, { "Content-Type": "application/json" });
        r.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      r.writeHead(200, { "Content-Type": "application/json" });
      r.end(JSON.stringify({ access_token: "fresh-smoke-tok", token_type: "Bearer", expires_in: 3600 }));
    });
  });
  srv.once("error", rej);
  srv.listen(0, "127.0.0.1", () => res({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});

const startWsFallback = () => new Promise((res, rej) => {
  const srv = createServer((req, r) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/v1/messages") {
      if (req.headers.authorization !== "Bearer fresh-smoke-tok") {
        r.writeHead(401, { "Content-Type": "application/json" });
        r.end(JSON.stringify({ error: "expired_token" }));
        return;
      }
      r.writeHead(200, { "Content-Type": "application/json" });
      r.end(JSON.stringify({ messages: [{ id: "m-smoke", account_id: "acct-smoke", subject: "Smoke" }], next_page_token: null }));
      return;
    }
    r.writeHead(200, { "Content-Type": "application/json" });
    r.end(JSON.stringify({ ok: true }));
  });
  srv.once("error", rej);
  srv.listen(0, "127.0.0.1", () => res({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});

async function main() {
  const fallbacks = [];
  let oaUrl = process.env.DTU_IDP_BASE_URL;
  let wsUrl = process.env.DTU_WORKSPACE_BASE_URL;
  if (!oaUrl) { const fb = await startOAuthFallback(); fallbacks.push(fb); oaUrl = fb.url; }
  if (!wsUrl) { const fb = await startWsFallback(); fallbacks.push(fb); wsUrl = fb.url; }
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_IDP_BASE_URL: oaUrl, DTU_WORKSPACE_BASE_URL: wsUrl },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const base = "http://127.0.0.1:" + port;
  try {
    let ok = false;
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch(base + "/health")).status === 200) { ok = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!ok) { console.error("AssertionError: /health failed"); process.exitCode = 1; return; }
    const resp = await fetch(base + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "acct-smoke" },
      body: JSON.stringify({ account_id: "acct-smoke", initial_token: "expired-tok", refresh_token: "rt-smoke" }),
    });
    if (resp.status !== 200) { console.error("AssertionError: expected 200, got " + resp.status); process.exitCode = 1; return; }
    const data = await resp.json();
    if (!Array.isArray(data.messages)) { console.error("AssertionError: missing messages array"); process.exitCode = 1; return; }
  } finally {
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
    for (const fb of fallbacks) await fb.close();
  }
}
await main();
