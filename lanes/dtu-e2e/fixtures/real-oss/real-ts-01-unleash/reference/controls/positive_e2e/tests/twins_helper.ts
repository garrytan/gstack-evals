import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';

export const SIGNING_MATERIAL = 'unleash-telemetry-signing-v1';

export function signTelemetry(raw: string, ts: number): string {
  return 'sha256=' + createHmac('sha256', SIGNING_MATERIAL).update(`${ts}.${raw}`).digest('hex');
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

export class LocalBackends {
  pages = new Map<string, Array<{ version: number; features: unknown[]; next_cursor: string | null }>>();
  rollbacks: string[] = [];
  dispatchMode: '200' | '202' | '500' | 'out_of_order' = '200';
  appUrl = '';
  private unleashSrv!: Server;
  private telemetrySrv!: Server;

  async start(): Promise<{ unleashUrl: string; telemetryUrl: string }> {
    this.unleashSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/api/client/features') {
          const envId = u.searchParams.get('env_id') ?? '';
          const cursor = u.searchParams.get('cursor');
          const seq = this.pages.get(envId) ?? [{ version: 2, features: [], next_cursor: null }];
          let idx = 0;
          if (cursor) {
            idx = seq.findIndex((_, i) => i > 0 && seq[i - 1]?.next_cursor === cursor);
            if (idx < 0) idx = 0;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(seq[idx] ?? { version: 2, features: [], next_cursor: null }));
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        if (req.method === 'POST' && u.pathname === '/api/admin/rollouts') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ rollout_id: body.rollout_id, status: 'registered' }));
          return;
        }
        if (req.method === 'POST' && u.pathname.endsWith('/rollback')) {
          this.rollbacks.push(String(body.rollout_id ?? ''));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ rolled_back: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    this.telemetrySrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        const path = (req.url ?? '/').split('?')[0] ?? '/';
        if (req.method === 'POST' && path === '/v1/telemetry/dispatch') {
          if (this.dispatchMode === '500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'telemetry_unavailable' }));
            return;
          }
          if (this.dispatchMode === 'out_of_order' && this.appUrl) {
            const cb = JSON.stringify({ rollout_id: body.rollout_id });
            const ts = Math.floor(Date.now() / 1000);
            await fetch(`${this.appUrl}/api/webhooks/telemetry`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Telemetry-Signature': signTelemetry(cb, ts),
                'X-Telemetry-Timestamp': String(ts),
              },
              body: cb,
            });
          }
          res.writeHead(this.dispatchMode === 'out_of_order' ? 202 : 200, {
            'Content-Type': 'application/json',
          });
          res.end(JSON.stringify({ accepted: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const listen = (s: Server) =>
      new Promise<string>((resolve) =>
        s.listen(0, '127.0.0.1', () =>
          resolve('http://127.0.0.1:' + (s.address() as { port: number }).port),
        ),
      );
    return {
      unleashUrl: await listen(this.unleashSrv),
      telemetryUrl: await listen(this.telemetrySrv),
    };
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.unleashSrv.close(() => r()));
    await new Promise<void>((r) => this.telemetrySrv.close(() => r()));
  }
}

export async function bootApp(
  unleashUrl: string,
  telemetryUrl: string,
): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn('tsx', ['src/service.ts', '--host', '127.0.0.1', '--port', String(port)], {
    env: {
      ...process.env,
      DTU_UNLEASH_BASE_URL: unleashUrl,
      DTU_TELEMETRY_BASE_URL: telemetryUrl,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  const appUrl = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(appUrl + '/health');
      if (r.status === 200) return { proc, appUrl };
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    process.kill(-proc.pid!, 'SIGKILL');
  } catch {}
  throw new Error('app failed to boot');
}

export function killApp(proc: ChildProcess): void {
  try {
    process.kill(-proc.pid!, 'SIGKILL');
  } catch {}
}
