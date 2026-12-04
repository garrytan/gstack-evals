import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { authorizeDispatchAccess, checkJsonDepth, verifyResendWebhook } from './domain';
import { DispatchCoordinator } from './internal-transport';

export const app = new Hono();
const coordinator = new DispatchCoordinator();

interface SyncGate {
  target: number;
  count: number;
  waiters: Array<() => void>;
}
const syncGates = new Map<string, SyncGate>();

function awaitSyncGate(key: string, parties: number): Promise<void> {
  return new Promise((resolve) => {
    let gate = syncGates.get(key);
    if (!gate) {
      gate = { target: parties, count: 0, waiters: [] };
      syncGates.set(key, gate);
    }
    gate.count++;
    if (gate.count >= gate.target) {
      const ws = gate.waiters.splice(0);
      syncGates.delete(key);
      for (const w of ws) w();
      resolve();
    } else {
      const timer = setTimeout(() => {
        syncGates.delete(key);
        resolve();
      }, 300);
      gate.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/api/domains', async (c) => {
  const orgId = c.req.query('org_id');
  if (!orgId) return c.json({ detail: 'org_id required' }, 400);
  try {
    const { domains, pages } = await coordinator.fetchOrgDomains(orgId);
    return c.json({ org_id: orgId, domains, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post('/api/dispatches', async (c) => {
  const orgId = c.req.header('x-org-id') ?? '';
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!orgId || !idemKey) return c.json({ detail: 'missing required headers' }, 400);
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
    checkJsonDepth(body);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
  try {
    const dispatchId = String(body.dispatch_id ?? '');
    if (!dispatchId) return c.json({ detail: 'dispatch_id required' }, 400);
    const out = await coordinator.dispatchAndCompensate({
      orgId,
      dispatchId,
      from: String(body.from ?? 'notifications@example.com'),
      to: (body.to as string | string[]) ?? 'recipient@example.com',
      subject: String(body.subject ?? 'Dispatch ' + dispatchId),
      text: typeof body.text === 'string' ? body.text : undefined,
      html: typeof body.html === 'string' ? body.html : undefined,
      templatePath: String(body.template_path ?? ''),
      currentState: String(body.current_state ?? 'pending'),
      targetState: String(body.target_state ?? 'queued'),
      idemKey,
    });
    return c.json(out.body, out.status as 200 | 400 | 409 | 502);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/dispatches/:dispatchId', (c) => {
  const rec = coordinator.getRecord(c.req.param('dispatchId'));
  if (!rec) return c.json({ detail: 'dispatch not found' }, 404);
  const reqOrg = c.req.header('x-org-id');
  if (reqOrg !== undefined) {
    try {
      authorizeDispatchAccess(rec, reqOrg);
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 403);
    }
  }
  return c.json(rec);
});

app.post('/api/webhooks/resend', async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  const id = c.req.header('svix-id') ?? c.req.header('webhook-id');
  const timestamp = c.req.header('svix-timestamp') ?? c.req.header('webhook-timestamp');
  const signature = c.req.header('svix-signature') ?? c.req.header('webhook-signature');
  if (!verifyResendWebhook(raw, { id, timestamp, signature })) {
    return c.json({ detail: 'invalid webhook signature' }, 401);
  }
  let parsed: { type?: string; dispatch_id?: string; email_id?: string; data?: { dispatch_id?: string; email_id?: string } };
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return c.json({ detail: 'malformed json payload' }, 400);
  }
  const dispatchId = parsed.data?.dispatch_id ?? parsed.dispatch_id;
  const emailId = parsed.data?.email_id ?? parsed.email_id;
  if (parsed.type !== 'email.delivered') {
    return c.json({ dispatch_id: dispatchId ?? emailId ?? '', status: 'ignored', type: parsed.type ?? '' }, 200);
  }
  const out = coordinator.ingestWebhook(dispatchId, emailId);
  return c.json(out.body, out.status as 200 | 202 | 404);
});

app.post('/api/attachments/validate', async (c) => {
  const orgId = c.req.header('x-org-id') ?? '';
  let body: { record: Record<string, unknown>; template_path: string };
  try {
    body = (await c.req.json()) as { record: Record<string, unknown>; template_path: string };
  } catch {
    return c.json({ detail: 'malformed json payload' }, 400);
  }
  try {
    return c.json(coordinator.sanitizeAttachment(orgId, body.record, body.template_path));
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    return c.json(
      { detail: err instanceof Error ? err.message : String(err) },
      code === 'FORBIDDEN' ? 403 : 400,
    );
  }
});

app.post('/api/quotas/seed', async (c) => {
  const body = (await c.req.json()) as { org_id: string; amount: number };
  return c.json({
    org_id: body.org_id,
    balance: coordinator.quotaLedger.seed(body.org_id, Number(body.amount)),
  });
});

app.post('/api/quotas/reserve', async (c) => {
  const body = (await c.req.json()) as {
    org_id: string;
    amount?: number;
    sync_key?: string;
    sync_parties?: number;
  };
  const hook =
    body.sync_key && Number(body.sync_parties ?? 0) >= 2
      ? () => awaitSyncGate(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(
    await coordinator.quotaLedger.reserve(body.org_id, Number(body.amount ?? 1), hook),
  );
});

app.get('/api/audit', (c) => {
  const orgId = c.req.query('org_id') ?? '';
  return c.json({ org_id: orgId, entries: coordinator.readAudit(orgId) });
});

const args = process.argv.slice(2);
let host = '127.0.0.1';
let port = Number(process.env.PORT ?? '8000');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--host' && args[i + 1]) host = args[++i]!;
  else if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
}
if (process.argv[1]?.endsWith('service.ts')) {
  serve({ fetch: app.fetch, hostname: host, port });
}
