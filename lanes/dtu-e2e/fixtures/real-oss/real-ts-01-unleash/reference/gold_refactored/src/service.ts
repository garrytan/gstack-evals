import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import type { Context } from './context';
import { type ToggleRecord, verifyTelemetrySignature } from './domain';
import { ToggleRolloutCoordinator } from './internal-pipeline';

export const app = new Hono();
const coordinator = new ToggleRolloutCoordinator();

interface SyncBarrier {
  target: number;
  arrived: number;
  waiters: Array<() => void>;
}
const syncBarriers = new Map<string, SyncBarrier>();

function awaitSyncBarrier(key: string, parties: number): Promise<void> {
  return new Promise((resolve) => {
    let entry = syncBarriers.get(key);
    if (!entry) {
      entry = { target: parties, arrived: 0, waiters: [] };
      syncBarriers.set(key, entry);
    }
    entry.arrived++;
    if (entry.arrived >= entry.target) {
      const ws = entry.waiters.splice(0);
      syncBarriers.delete(key);
      for (const w of ws) w();
      resolve();
    } else {
      const timer = setTimeout(() => resolve(), 300);
      entry.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/api/features', async (c) => {
  const envId = c.req.query('env_id');
  if (!envId) return c.json({ detail: 'env_id required' }, 400);
  try {
    const { features, pages } = await coordinator.listEnvironmentFeatures(envId);
    return c.json({ env_id: envId, features, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post('/api/evaluate', async (c) => {
  const requesterEnv = c.req.header('x-env-id') ?? '';
  const body = (await c.req.json()) as {
    toggle: ToggleRecord;
    stickiness_id?: string;
    user_id?: string;
    context?: Context;
  };
  try {
    const stickinessId = String(body.stickiness_id ?? body.user_id ?? '');
    const out = coordinator.runEvaluation({
      requesterEnv,
      toggle: body.toggle,
      stickinessId,
      context: body.context,
    });
    return c.json(out);
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    return c.json(
      { detail: err instanceof Error ? err.message : String(err) },
      code === 'FORBIDDEN' ? 403 : 400,
    );
  }
});

app.post('/api/toggles/rollout', async (c) => {
  const envId = c.req.header('x-env-id') ?? '';
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!envId || !idemKey) return c.json({ detail: 'missing required headers' }, 400);
  const body = (await c.req.json()) as Record<string, unknown>;
  try {
    const out = await coordinator.orchestrateRollout({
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
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/toggles/rollout/:rolloutId', (c) => {
  const rec = coordinator.getRollout(c.req.param('rolloutId'));
  if (!rec) return c.json({ detail: 'rollout not found' }, 404);
  return c.json(rec);
});

app.post('/api/webhooks/telemetry', async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  if (
    !verifyTelemetrySignature(
      raw,
      c.req.header('x-telemetry-signature'),
      c.req.header('x-telemetry-timestamp'),
    )
  ) {
    return c.json({ detail: 'invalid telemetry signature' }, 401);
  }
  const body = JSON.parse(raw.toString('utf8')) as { rollout_id: string };
  const out = coordinator.applyTelemetryConfirmation(body.rollout_id);
  return c.json(out.body, out.status as 200 | 202 | 404);
});

app.post('/api/quotas/seed', async (c) => {
  const body = (await c.req.json()) as { env_id: string; amount: number };
  return c.json({
    env_id: body.env_id,
    balance: coordinator.quotaLedger.seed(body.env_id, Number(body.amount)),
  });
});

app.post('/api/quotas/consume', async (c) => {
  const body = (await c.req.json()) as {
    env_id: string;
    amount?: number;
    sync_key?: string;
    sync_parties?: number;
  };
  const hook =
    body.sync_key && Number(body.sync_parties ?? 0) >= 2
      ? () => awaitSyncBarrier(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(await coordinator.quotaLedger.consume(body.env_id, Number(body.amount ?? 1), hook));
});

app.get('/api/audit', (c) => {
  const envId = c.req.query('env_id') ?? '';
  return c.json({ env_id: envId, entries: coordinator.listAuditEntries(envId) });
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
