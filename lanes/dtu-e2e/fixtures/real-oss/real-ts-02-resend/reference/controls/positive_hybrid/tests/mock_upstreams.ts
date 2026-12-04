import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Webhook } from 'standardwebhooks';

export const WEBHOOK_SECRET = 'whsec_' + 'cmVzZW5kLWR0dS1zZWNyZXQtdjE=';

export function signStandardWebhook(id: string, tsSec: number, rawBody: string): string {
  return new Webhook(WEBHOOK_SECRET).sign(id, new Date(tsSec * 1000), rawBody);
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

export class LoopbackUpstreams {
  pages = new Map<string, Array<{ data: unknown[]; has_more: boolean; next_cursor: string | null }>>();
  cancels: string[] = [];
  scheduledEmails = new Set<string>();
  sinkMode: '200' | '202' | '500' | 'out_of_order' = '200';
  appUrl = '';
  private emailSeq = 0;
  private resendSrv!: Server;
  private sinkSrv!: Server;

  async start(): Promise<{ resendUrl: string; sinkUrl: string }> {
    this.resendSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/domains') {
          const org = String(req.headers['x-org-id'] ?? u.searchParams.get('org_id') ?? '');
          const cursor = u.searchParams.get('after') ?? u.searchParams.get('cursor');
          const seq = this.pages.get(org) ?? [{ data: [], has_more: false, next_cursor: null }];
          let idx = 0;
          if (cursor) {
            idx = seq.findIndex((_, i) => i > 0 && seq[i - 1]?.next_cursor === cursor);
            if (idx < 0) idx = 0;
          }
          const page = seq[idx] ?? { data: [], has_more: false, next_cursor: null };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ object: 'list', ...page }));
          return;
        }
        const cancelMatch = /^\/emails\/([^/]+)\/cancel$/.exec(u.pathname);
        if (req.method === 'POST' && cancelMatch) {
          const id = decodeURIComponent(cancelMatch[1]!);
          if (!this.scheduledEmails.has(id)) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ name: 'validation_error', statusCode: 422, message: 'Email is not scheduled' }));
            return;
          }
          this.cancels.push(id);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'email', id }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/emails') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { scheduled_at?: unknown };
          const id = 'em_' + (++this.emailSeq);
          if (typeof parsed.scheduled_at === 'string' && parsed.scheduled_at.trim().length > 0) {
            this.scheduledEmails.add(id);
          }
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    this.sinkSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          dispatch_id?: string;
          email_id?: string;
        };
        const path = (req.url ?? '/').split('?')[0];
        if (req.method === 'POST' && path === '/v1/events') {
          if (this.sinkMode === '500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'sink_unavailable' }));
            return;
          }
          if (this.sinkMode === 'out_of_order' && this.appUrl) {
            const payload = JSON.stringify({
              type: 'email.delivered',
              data: { dispatch_id: body.dispatch_id, email_id: body.email_id },
            });
            const msgId = 'msg_ooo_' + Date.now();
            const ts = Math.floor(Date.now() / 1000);
            await fetch(this.appUrl + '/api/webhooks/resend', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'svix-id': msgId,
                'svix-timestamp': String(ts),
                'svix-signature': signStandardWebhook(msgId, ts, payload),
              },
              body: payload,
            });
          }
          res.writeHead(this.sinkMode === 'out_of_order' || this.sinkMode === '202' ? 202 : 200, {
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
    return { resendUrl: await listen(this.resendSrv), sinkUrl: await listen(this.sinkSrv) };
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.resendSrv.close(() => r()));
    await new Promise<void>((r) => this.sinkSrv.close(() => r()));
  }
}

export async function bootService(
  resendUrl: string,
  sinkUrl: string,
): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn('tsx', ['src/service.ts', '--host', '127.0.0.1', '--port', String(port)], {
    env: {
      ...process.env,
      DTU_RESEND_BASE_URL: resendUrl,
      DTU_COMPLIANCE_BASE_URL: sinkUrl,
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
  throw new Error('service failed to pass /health');
}

export function killService(proc: ChildProcess): void {
  try {
    process.kill(-proc.pid!, 'SIGKILL');
  } catch {}
}
