#!/usr/bin/env node
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";

const freePort = () => new Promise((resolve, reject) => {
  const s = createNetServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const startFallback = () => new Promise((resolve, reject) => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET") res.end(JSON.stringify({ items: [{ event_id: "ev-smoke", tenant_id: "t-smoke", envelope: { action: "audit.read" } }], next_cursor: null }));
    else res.end(JSON.stringify({ accepted: true, status: "reserved" }));
  });
  srv.once("error", reject);
  srv.listen(0, "127.0.0.1", () => resolve({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});
async function main() {
  const fallbacks = [];
  let evUrl = process.env.DTU_EVENTS_BASE_URL;
  let arUrl = process.env.DTU_ARCHIVE_BASE_URL;
  if (!evUrl) { const fb = await startFallback(); fallbacks.push(fb); evUrl = fb.url; }
  if (!arUrl) { const fb = await startFallback(); fallbacks.push(fb); arUrl = fb.url; }
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_EVENTS_BASE_URL: evUrl, DTU_ARCHIVE_BASE_URL: arUrl },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const base = "http://127.0.0.1:" + port;
  try {
    let healthy = false;
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(base + "/health"); if (r.status === 200) { healthy = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!healthy) { console.error("AssertionError: server failed to pass /health"); process.exitCode = 1; return; }
    const resp = await fetch(base + "/api/events?tenant_id=t-smoke");
    if (resp.status !== 200) { console.error("AssertionError: expected 200 from /api/events, got " + resp.status); process.exitCode = 1; return; }
    const data = await resp.json();
    if (!Array.isArray(data.items)) { console.error("AssertionError: expected items array"); process.exitCode = 1; return; }
  } finally {
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
    for (const fb of fallbacks) await fb.close();
  }
}
await main();
