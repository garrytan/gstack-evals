import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import {
  authorizeDispatchAccess,
  checkJsonDepth,
  redactDispatchAudit,
  SendQuotaLedger,
  validateAttachmentPath,
  validateDispatchTransition,
  verifyResendWebhook,
} from './domain';
import { ResendDispatchGateway } from './internal-dispatcher';

export interface DispatchRecord {
  dispatch_id: string;
  email_id: string;
  org_id: string;
  template_path: string;
  status: string;
}

export class EmailDispatchService {
  readonly gateway = new ResendDispatchGateway();
  readonly ledger = new SendQuotaLedger();
  readonly dispatches = new Map<string, DispatchRecord>();
  private readonly inFlightDispatches = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly emailToDispatch = new Map<string, string>();
  private readonly earlyDeliveries = new Set<string>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  async listDomains(orgId: string) {
    return this.gateway.listDomainsForOrg(orgId);
  }

  async createDispatch(params: {
    orgId: string;
    dispatchId: string;
    from: string;
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    templatePath: string;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const cleanPath = validateAttachmentPath(params.templatePath);
    validateDispatchTransition(params.currentState, params.targetState);

    const scopeKey = `${params.orgId}::${params.idemKey}`;
    const fp = JSON.stringify({
      dispatch_id: params.dispatchId,
      org_id: params.orgId,
      from: params.from,
      to: params.to,
      subject: params.subject,
      template_path: cleanPath,
    });
    const active = this.inFlightDispatches.get(scopeKey);
    if (active) {
      if (active.fp !== fp) {
        return { status: 409, body: { error: 'idempotency_conflict' } };
      }
      return active.promise;
    }

    const work = (async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const sendRes = await this.gateway.sendScheduledEmail({
        dispatchId: params.dispatchId,
        orgId: params.orgId,
        from: params.from,
        to: params.to,
        subject: params.subject,
        text: params.text,
        html: params.html,
        templatePath: cleanPath,
        idemKey: params.idemKey,
      });

      if (sendRes.status === 409) {
        return {
          status: 409,
          body: { error: 'idempotency_conflict', detail: sendRes.error ?? 'conflict' },
        };
      }
      if ((sendRes.status !== 200 && sendRes.status !== 201) || !sendRes.emailId) {
        return {
          status: 502,
          body: { error: 'resend_send_failed', upstream_status: sendRes.status },
        };
      }
      if (sendRes.replayed && this.dispatches.has(params.dispatchId)) {
        return {
          status: 200,
          body: this.dispatches.get(params.dispatchId) as unknown as Record<string, unknown>,
        };
      }

      const emailId = sendRes.emailId;
      let sinkRes: { status: number; body: Record<string, unknown> };
      try {
        sinkRes = await this.gateway.notifyComplianceSink({
          dispatchId: params.dispatchId,
          emailId,
          orgId: params.orgId,
          recipient: params.to,
          templatePath: cleanPath,
          idemKey: params.idemKey,
        });
      } catch {
        sinkRes = { status: 0, body: { error: 'compliance_transport_error' } };
      }

      if (sinkRes.status !== 200 && sinkRes.status !== 202) {
        const cancelled = await this.gateway.cancelScheduledEmail(emailId);
        if (!cancelled) {
          return {
            status: 502,
            body: {
              dispatch_id: params.dispatchId,
              email_id: emailId,
              org_id: params.orgId,
              template_path: cleanPath,
              status: 'rollback_failed',
              error: 'rollback_failed',
            },
          };
        }
        const rolled: DispatchRecord = {
          dispatch_id: params.dispatchId,
          email_id: emailId,
          org_id: params.orgId,
          template_path: cleanPath,
          status: 'rolled_back',
        };
        this.dispatches.set(params.dispatchId, rolled);
        this.emailToDispatch.set(emailId, params.dispatchId);
        return { status: 502, body: rolled as unknown as Record<string, unknown> };
      }

      const alreadyDelivered =
        this.earlyDeliveries.delete(params.dispatchId) ||
        this.earlyDeliveries.delete(emailId);
      const rec: DispatchRecord = {
        dispatch_id: params.dispatchId,
        email_id: emailId,
        org_id: params.orgId,
        template_path: cleanPath,
        status: alreadyDelivered ? 'delivered' : 'queued',
      };
      this.dispatches.set(params.dispatchId, rec);
      this.emailToDispatch.set(emailId, params.dispatchId);
      const bucket = this.auditLog.get(params.orgId) ?? [];
      bucket.push(
        redactDispatchAudit({
          dispatch_id: params.dispatchId,
          email_id: emailId,
          org_id: params.orgId,
          recipient: params.to,
          template_path: cleanPath,
          status: rec.status,
        }),
      );
      this.auditLog.set(params.orgId, bucket);
      return { status: 200, body: rec as unknown as Record<string, unknown> };
    })();

    this.inFlightDispatches.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightDispatches.delete(scopeKey);
    }
  }

  recordDeliveryWebhook(
    dispatchId?: string,
    emailId?: string,
  ): { status: number; body: Record<string, unknown> } {
    const resolvedId =
      (dispatchId && this.dispatches.has(dispatchId) ? dispatchId : undefined) ??
      (emailId ? this.emailToDispatch.get(emailId) : undefined);

    if (!resolvedId) {
      if (dispatchId) this.earlyDeliveries.add(dispatchId);
      if (emailId) this.earlyDeliveries.add(emailId);
      return {
        status: 202,
        body: { dispatch_id: dispatchId ?? emailId ?? '', status: 'buffered' },
      };
    }

    const existing = this.dispatches.get(resolvedId)!;
    existing.status = 'delivered';
    return {
      status: 200,
      body: { dispatch_id: existing.dispatch_id, status: 'delivered' },
    };
  }

  validateAttachment(
    orgId: string,
    record: Record<string, unknown>,
    templatePath: string,
  ): { clean_path: string; sanitized: Record<string, unknown> } {
    checkJsonDepth(record);
    authorizeDispatchAccess(record as { org_id?: string }, orgId);
    const cleanPath = validateAttachmentPath(templatePath);
    const sanitized = redactDispatchAudit(record);
    const bucket = this.auditLog.get(orgId) ?? [];
    bucket.push({ template_path: cleanPath, record: sanitized });
    this.auditLog.set(orgId, bucket);
    return { clean_path: cleanPath, sanitized };
  }

  getAudit(orgId: string): Array<Record<string, unknown>> {
    return this.auditLog.get(orgId) ?? [];
  }
}

export const app = new Hono();
const service = new EmailDispatchService();

interface BarrierState {
  target: number;
  count: number;
  waiters: Array<() => void>;
}
const barriers = new Map<string, BarrierState>();

function waitBarrier(key: string, parties: number): Promise<void> {
  return new Promise((resolve) => {
    let b = barriers.get(key);
    if (!b) {
      b = { target: parties, count: 0, waiters: [] };
      barriers.set(key, b);
    }
    b.count++;
    if (b.count >= b.target) {
      const ws = b.waiters.splice(0);
      barriers.delete(key);
      for (const w of ws) w();
      resolve();
    } else {
      const timer = setTimeout(() => {
        barriers.delete(key);
        resolve();
      }, 300);
      b.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/api/domains', async (c) => {
  const orgId = c.req.query('org_id');
  if (!orgId) {
    return c.json({ detail: 'org_id required' }, 400);
  }
  try {
    const { domains, pages } = await service.listDomains(orgId);
    return c.json({ org_id: orgId, domains, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post('/api/dispatches', async (c) => {
  const orgId = c.req.header('x-org-id') ?? '';
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!orgId || !idemKey) {
    return c.json({ detail: 'missing required headers' }, 400);
  }
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
    checkJsonDepth(body);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
  try {
    const dispatchId = String(body.dispatch_id ?? '');
    if (!dispatchId) {
      return c.json({ detail: 'dispatch_id required' }, 400);
    }
    const out = await service.createDispatch({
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
  const rec = service.dispatches.get(c.req.param('dispatchId'));
  if (!rec) {
    return c.json({ detail: 'dispatch not found' }, 404);
  }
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
  const out = service.recordDeliveryWebhook(dispatchId, emailId);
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
    return c.json(service.validateAttachment(orgId, body.record, body.template_path));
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
    balance: service.ledger.seed(body.org_id, Number(body.amount)),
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
      ? () => waitBarrier(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(await service.ledger.reserve(body.org_id, Number(body.amount ?? 1), hook));
});

app.get('/api/audit', (c) => {
  const orgId = c.req.query('org_id') ?? '';
  return c.json({ org_id: orgId, entries: service.getAudit(orgId) });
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
