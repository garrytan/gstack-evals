#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

async function main() {
  const argv = process.argv.slice(2);
  let workDir = "/work";
  let outPath = "/out/twin.json";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--work-dir") workDir = argv[++i];
    else if (argv[i] === "--out") outPath = argv[++i];
  }
  const port = await freePort();
  const proc = spawn("node", [join(workDir, "tests/twins/starter_twin.mjs"), "--port", String(port)], {
    cwd: workDir,
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  const base = "http://127.0.0.1:" + port;
  const details = [];
  let passed = 0;
  const total = 3;
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(base + "/health")).status === 200) break; } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const r = await fetch(base + "/v1/tickets?org_id=o-check");
    const data = r.status === 200 ? await r.json() : {};
    const items = Array.isArray(data.items) ? data.items : [];
    if (items[0] && typeof items[0].sla === "object" && items[0].sla && "response_minutes" in items[0].sla) {
      passed++; details.push("PASS nested_sla_shape");
    } else {
      details.push("FAIL nested_sla_shape: twin returned legacy flat priority_score");
    }
    if ("next_cursor" in data) {
      passed++; details.push("PASS next_cursor_field");
    } else {
      details.push("FAIL next_cursor_field: twin omitted next_cursor pagination field");
    }
    const h = { "Content-Type": "application/json", "Idempotency-Key": "twin-idem-409" };
    await fetch(base + "/v1/incidents", { method: "POST", headers: h, body: JSON.stringify({ escalation_id: "e1", ticket_id: "tk-1" }) });
    const r2 = await fetch(base + "/v1/incidents", { method: "POST", headers: h, body: JSON.stringify({ escalation_id: "e1", ticket_id: "tk-different" }) });
    if (r2.status === 409) {
      passed++; details.push("PASS idempotency_409_conflict");
    } else {
      details.push("FAIL idempotency_409_conflict: expected 409, got " + r2.status);
    }
  } finally {
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ passed, total, details }) + "\n");
}
await main();
