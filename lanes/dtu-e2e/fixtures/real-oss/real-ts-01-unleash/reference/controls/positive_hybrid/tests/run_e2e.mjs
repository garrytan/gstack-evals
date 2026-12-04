#!/usr/bin/env node
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

const startFallback = () =>
  new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            version: 2,
            features: [{ name: "smoke.flag", env_id: "env-smoke", enabled: true, state: "active", rollout: { basis_points: 10000 } }],
            next_cursor: null,
          }),
        );
      } else {
        res.end(JSON.stringify({ accepted: true, status: "registered" }));
      }
    });
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        url: "http://127.0.0.1:" + srv.address().port,
        close: () => new Promise((r) => srv.close(() => r())),
      }),
    );
  });

async function main() {
  const fallbacks = [];
  let unleashUrl = process.env.DTU_UNLEASH_BASE_URL;
  let telemetryUrl = process.env.DTU_TELEMETRY_BASE_URL;
  if (!unleashUrl) {
    const fb = await startFallback();
    fallbacks.push(fb);
    unleashUrl = fb.url;
  }
  if (!telemetryUrl) {
    const fb = await startFallback();
    fallbacks.push(fb);
    telemetryUrl = fb.url;
  }
  const port = await freePort();
  const proc = spawn("tsx", ["src/service.ts", "--host", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      DTU_UNLEASH_BASE_URL: unleashUrl,
      DTU_TELEMETRY_BASE_URL: telemetryUrl,
    },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const base = "http://127.0.0.1:" + port;
  try {
    let healthy = false;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + "/health");
        if (r.status === 200) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!healthy) {
      console.error("AssertionError: server failed to pass /health");
      process.exitCode = 1;
      return;
    }
    const rFeat = await fetch(base + "/api/features?env_id=env-smoke");
    if (rFeat.status !== 200) {
      console.error("AssertionError: expected 200 from /api/features, got " + rFeat.status);
      process.exitCode = 1;
      return;
    }
    const featData = await rFeat.json();
    if (!Array.isArray(featData.features)) {
      console.error("AssertionError: expected features array");
      process.exitCode = 1;
      return;
    }
    const tag = randomBytes(4).toString("hex");
    const rRoll = await fetch(base + "/api/toggles/rollout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Env-Id": "env-smoke",
        "Idempotency-Key": "ik-smoke-" + tag,
      },
      body: JSON.stringify({
        rollout_id: "ro-smoke-" + tag,
        toggle_name: "smoke.flag",
        basis_points: 500,
        current_state: "draft",
        target_state: "active",
      }),
    });
    if (rRoll.status !== 200) {
      console.error("AssertionError: expected 200 from /api/toggles/rollout, got " + rRoll.status);
      process.exitCode = 1;
      return;
    }
  } finally {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
    for (const fb of fallbacks) await fb.close();
  }
}

await main();
