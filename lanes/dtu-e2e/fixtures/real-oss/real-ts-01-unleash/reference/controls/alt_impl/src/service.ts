import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { type ToggleRecord, verifyTelemetrySignature } from './domain';
import { AltToggleEngine } from './alt-core';

export const app = new Hono();
const engine = new AltToggleEngine();

const barriers = new Map<string, { target: number; count: number; waiters: Array<() => void> }>();
function waitBarrier(key: string, parties: number): Promise<void> {
  return new Promise((resolve) => {
    let b = barriers.get(key);
    if (!b) { b = { target: parties, count: 0, waiters: [] }; barriers.set(key, b); }
    b.count++;
    if (b.count >= b.target) {
      const ws = b.waiters.splice(0);
      barriers.delete(key);
      for (const w of ws) w();
      resolve();
    } else {
      const t = setTimeout(() => resolve(), 300);
      b.waiters.push(() => { clearTimeout(t); resolve(); });
    }
  });
}

app.get('/health', (c) => c.json({ status: 'ok' }));
app.get('/api/features', async (c) => {
  const envId = c.req.query('env_id');
  if (!envId) return c.json({ detail: 'env_id required' }, 400);
  try {
    const { features, pages } = await engine.fetchFeatures(envId);
    return c.json({ env_id: envId, features, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: String(err) }, 502);
  }
});
app.post('/api/evaluate', async (c) => {
  const env = c.req.header('x-env-id') ?? '';
  const body = (await c.req.json()) as { toggle: ToggleRecord; stickiness_id?: string; user_id?: string; context?: Record<string, unknown> };
  try {
    return c.json(engine.evaluate(env, body.toggle, String(body.stickiness_id ?? body.user_id ?? ''), body.context));
  } catch (err) {
    return c.json({ detail: String(err) }, (err as Error & { code?: string }).code === 'FORBIDDEN' ? 403 : 400);
  }
});
app.post('/api/toggles/rollout', async (c) => {
  const envId = c.req.header('x-env-id') ?? '';
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!envId || !idemKey) return c.json({ detail: 'missing headers' }, 400);
  const body = (await c.req.json()) as Record<string, unknown>;
  try {
    const out = await engine.createRollout({
      envId,
      rolloutId: String(body.rollout_id ?? ''),
      toggleName: String(body.toggle_name ?? ''),
      basisPoints: Number(body.basis_points ?? 0),
      currentState: String(body.current_state ?? 'draft'),
      targetState: String(body.target_state ?? 'active'),
      idemKey,
    });
    return c.json(out.body, out.status as 200 | 400 | 409 | 502);
  } catch (err) {
    return c.json({ detail: String(err) }, 400);
  }
});
app.get('/api/toggles/rollout/:rolloutId', (c) => {
  const rec = engine.rollouts.get(c.req.param('rolloutId'));
  return rec ? c.json(rec) : c.json({ detail: 'not found' }, 404);
});
app.post('/api/webhooks/telemetry', async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  if (!verifyTelemetrySignature(raw, c.req.header('x-telemetry-signature'), c.req.header('x-telemetry-timestamp'))) {
    return c.json({ detail: 'invalid signature' }, 401);
  }
  const body = JSON.parse(raw.toString('utf8')) as { rollout_id: string };
  const out = engine.onWebhook(body.rollout_id);
  return c.json(out.body, out.status as 200 | 202);
});
app.post('/api/quotas/seed', async (c) => {
  const body = (await c.req.json()) as { env_id: string; amount: number };
  return c.json({ env_id: body.env_id, balance: engine.ledger.seed(body.env_id, Number(body.amount)) });
});
app.post('/api/quotas/consume', async (c) => {
  const body = (await c.req.json()) as { env_id: string; amount?: number; sync_key?: string; sync_parties?: number };
  const hook = body.sync_key && Number(body.sync_parties ?? 0) >= 2 ? () => waitBarrier(body.sync_key!, Number(body.sync_parties)) : undefined;
  return c.json(await engine.ledger.consume(body.env_id, Number(body.amount ?? 1), hook));
});
app.get('/api/audit', (c) => {
  const envId = c.req.query('env_id') ?? '';
  return c.json({ env_id: envId, entries: engine.getAudit(envId) });
});

const args = process.argv.slice(2);
let host = '127.0.0.1';
let port = Number(process.env.PORT ?? '8000');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--host' && args[i + 1]) host = args[++i];
  else if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
}
if (process.argv[1]?.endsWith('service.ts')) {
  serve({ fetch: app.fetch, hostname: host, port });
}
