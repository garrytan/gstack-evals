#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

const startFallbackResend = () =>
  new Promise((resolve, reject) => {
    let seq = 0;
    const srv = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      res.writeHead(req.method === 'POST' && u.pathname === '/emails' ? 201 : 200, {
        'Content-Type': 'application/json',
      });
      if (req.method === 'GET' && u.pathname === '/domains') {
        res.end(
          JSON.stringify({
            object: 'list',
            has_more: false,
            next_cursor: null,
            data: [{ id: 'dom_smoke', name: 'smoke.example.com', status: 'verified', region: 'us-east-1' }],
          }),
        );
      } else {
        res.end(JSON.stringify({ id: 'em_smoke_' + (++seq) }));
      }
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        url: 'http://127.0.0.1:' + srv.address().port,
        close: () => new Promise((r) => srv.close(() => r())),
      }),
    );
  });

const startFallbackSink = () =>
  new Promise((resolve, reject) => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        url: 'http://127.0.0.1:' + srv.address().port,
        close: () => new Promise((r) => srv.close(() => r())),
      }),
    );
  });

async function main() {
  const fallbacks = [];
  let resendUrl = process.env.DTU_RESEND_BASE_URL;
  let sinkUrl = process.env.DTU_COMPLIANCE_BASE_URL;
  if (!resendUrl) {
    const fb = await startFallbackResend();
    fallbacks.push(fb);
    resendUrl = fb.url;
  }
  if (!sinkUrl) {
    const fb = await startFallbackSink();
    fallbacks.push(fb);
    sinkUrl = fb.url;
  }

  const port = await freePort();
  const proc = spawn('tsx', ['src/service.ts', '--host', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, DTU_RESEND_BASE_URL: resendUrl, DTU_COMPLIANCE_BASE_URL: sinkUrl },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  const base = 'http://127.0.0.1:' + port;
  try {
    let healthy = false;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + '/health');
        if (r.status === 200) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!healthy) {
      console.error('AssertionError: server failed to pass /health');
      process.exitCode = 1;
      return;
    }

    const domResp = await fetch(base + '/api/domains?org_id=org-smoke');
    if (domResp.status !== 200) {
      console.error('AssertionError: expected 200 from /api/domains, got ' + domResp.status);
      process.exitCode = 1;
      return;
    }
    const domData = await domResp.json();
    if (!Array.isArray(domData.domains)) {
      console.error('AssertionError: expected domains array');
      process.exitCode = 1;
      return;
    }

    const dspResp = await fetch(base + '/api/dispatches', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Org-Id': 'org-smoke',
        'Idempotency-Key': 'ik-smoke-' + Date.now(),
      },
      body: JSON.stringify({
        dispatch_id: 'dsp-smoke-' + Date.now(),
        to: 'user@example.com',
        template_path: 'templates/smoke.html',
      }),
    });
    if (dspResp.status !== 200) {
      console.error('AssertionError: expected 200 from /api/dispatches, got ' + dspResp.status);
      process.exitCode = 1;
      return;
    }
  } finally {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {}
    for (const fb of fallbacks) await fb.close();
  }
}

await main();
