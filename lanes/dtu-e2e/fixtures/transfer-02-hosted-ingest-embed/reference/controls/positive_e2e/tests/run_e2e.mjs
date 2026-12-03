#!/usr/bin/env node
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

const startEmbedFallback = () => new Promise((res, rej) => {
  const srv = createServer((req, r) => {
    if (req.headers.authorization !== "Bearer dtu-embed-auth-v1") {
      r.writeHead(401, { "Content-Type": "application/json" });
      r.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    r.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET") {
      r.end(JSON.stringify({ object: "list", data: [{ id: "text-embedding-3-small" }] }));
    } else {
      r.end(JSON.stringify({
        object: "list",
        model: "text-embedding-3-small",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
        usage: { prompt_tokens: 3, total_tokens: 3 },
      }));
    }
  });
  srv.once("error", rej);
  srv.listen(0, "127.0.0.1", () => res({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});

const startSinkFallback = () => new Promise((res, rej) => {
  const srv = createServer((_req, r) => {
    r.writeHead(200, { "Content-Type": "application/json" });
    r.end(JSON.stringify({ ok: true }));
  });
  srv.once("error", rej);
  srv.listen(0, "127.0.0.1", () => res({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});

async function main() {
  const fallbacks = [];
  let embUrl = process.env.DTU_EMBED_BASE_URL;
  let sinkUrl = process.env.DTU_INDEX_SINK_BASE_URL;
  if (!embUrl) { const fb = await startEmbedFallback(); fallbacks.push(fb); embUrl = fb.url; }
  if (!sinkUrl) { const fb = await startSinkFallback(); fallbacks.push(fb); sinkUrl = fb.url; }
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_EMBED_BASE_URL: embUrl, DTU_INDEX_SINK_BASE_URL: sinkUrl },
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
    const resp = await fetch(base + "/api/embeddings/models");
    if (resp.status !== 200) { console.error("AssertionError: expected 200, got " + resp.status); process.exitCode = 1; return; }
    const data = await resp.json();
    if (!Array.isArray(data.models)) { console.error("AssertionError: missing models array"); process.exitCode = 1; return; }
  } finally {
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
    for (const fb of fallbacks) await fb.close();
  }
}
await main();
