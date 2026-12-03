#!/usr/bin/env node
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
const freePort = () => new Promise((res, rej) => { const s = createNetServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const startFallback = () => new Promise((res, rej) => {
  const srv = createServer((req, r) => {
    r.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET") r.end(JSON.stringify({ items: [{ ticket_id: "tk-smoke", org_id: "o-smoke", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: null }));
    else r.end(JSON.stringify({ accepted: true, status: "opened" }));
  });
  srv.once("error", rej);
  srv.listen(0, "127.0.0.1", () => res({ url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});
async function main() {
  const fallbacks = [];
  let tkUrl = process.env.DTU_TICKETS_BASE_URL; let pgUrl = process.env.DTU_PAGER_BASE_URL;
  if (!tkUrl) { const fb = await startFallback(); fallbacks.push(fb); tkUrl = fb.url; }
  if (!pgUrl) { const fb = await startFallback(); fallbacks.push(fb); pgUrl = fb.url; }
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], { env: { ...process.env, DTU_TICKETS_BASE_URL: tkUrl, DTU_PAGER_BASE_URL: pgUrl }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  const base = "http://127.0.0.1:" + port;
  try {
    let ok = false;
    for (let i = 0; i < 120; i++) { try { if ((await fetch(base + "/health")).status === 200) { ok = true; break; } } catch {} await new Promise((r) => setTimeout(r, 50)); }
    if (!ok) { console.error("AssertionError: /health failed"); process.exitCode = 1; return; }
    const resp = await fetch(base + "/api/tickets?org_id=o-smoke");
    if (resp.status !== 200) { console.error("AssertionError: expected 200, got " + resp.status); process.exitCode = 1; return; }
    const data = await resp.json();
    if (!Array.isArray(data.items)) { console.error("AssertionError: missing items array"); process.exitCode = 1; return; }
  } finally { try { process.kill(-proc.pid, "SIGKILL"); } catch {} for (const fb of fallbacks) await fb.close(); }
}
await main();
