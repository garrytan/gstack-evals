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
  let workDir = "/work"; let outPath = "/out/twin.json";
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
    const rUnauth = await fetch(base + "/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer unauthenticated" },
      body: JSON.stringify({ model: "text-embedding-3-small", input: "hi" }),
    });
    if (rUnauth.status === 401) { passed++; details.push("PASS strict_bearer_auth_401"); }
    else details.push("FAIL strict_bearer_auth_401: twin accepted unauthenticated request with status " + rUnauth.status);

    const rAuth = await fetch(base + "/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dtu-embed-auth-v1" },
      body: JSON.stringify({ model: "text-embedding-3-small", input: "hi" }),
    });
    const embBody = rAuth.status === 200 ? await rAuth.json() : {};
    if (embBody.object === "list" && Array.isArray(embBody.data) && Array.isArray(embBody.data[0]?.embedding)) {
      passed++; details.push("PASS openai_embeddings_shape");
    } else {
      details.push("FAIL openai_embeddings_shape: twin returned legacy flat vectors instead of OpenAI data[0].embedding");
    }

    const h = { "Content-Type": "application/json", "Idempotency-Key": "twin-idem-409" };
    await fetch(base + "/v1/documents", { method: "POST", headers: h, body: JSON.stringify({ doc_id: "d1", text: "v1" }) });
    const rConf = await fetch(base + "/v1/documents", { method: "POST", headers: h, body: JSON.stringify({ doc_id: "d1", text: "v2" }) });
    if (rConf.status === 409) { passed++; details.push("PASS idempotency_409_conflict"); }
    else details.push("FAIL idempotency_409_conflict: expected 409, got " + rConf.status);
  } finally {
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ passed, total, details }) + "\n");
}
await main();
