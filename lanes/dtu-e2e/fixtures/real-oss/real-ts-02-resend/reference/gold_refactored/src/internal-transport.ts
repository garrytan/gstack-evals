import {
  authorizeDispatchAccess,
  checkJsonDepth,
  redactDispatchAudit,
  SendQuotaLedger,
  validateAttachmentPath,
  validateDispatchTransition,
} from './domain';
import type { CreateEmailOptions } from './emails/interfaces/create-email-options.interface';
import { Resend } from './resend';

export interface WireDomainItem {
  id: string;
  name: string;
  status: string;
  region: string;
  created_at?: string;
}

export interface PersistedDispatch {
  dispatch_id: string;
  email_id: string;
  org_id: string;
  template_path: string;
  status: string;
}

interface CachedPageSlot {
  etag: string;
  domains: WireDomainItem[];
  nextCursor: string | null;
}

interface UpstreamDomainEnvelope {
  object?: string;
  has_more?: boolean;
  next_cursor?: string | null;
  data?: WireDomainItem[];
  errors?: unknown[];
}

export class ResendWireTransport {
  private readonly slotCache = new Map<string, CachedPageSlot>();

  private buildSdk(): Resend {
    const endpoint = process.env.DTU_RESEND_BASE_URL;
    if (!endpoint) throw new Error('DTU_RESEND_BASE_URL is not configured');
    return new Resend(process.env.RESEND_API_KEY || 're_refactored_transport', {
      baseUrl: endpoint.replace(/\/+$/, ''),
    });
  }

  private sinkEndpoint(): string {
    const endpoint = process.env.DTU_COMPLIANCE_BASE_URL;
    if (!endpoint) throw new Error('DTU_COMPLIANCE_BASE_URL is not configured');
    return endpoint.replace(/\/+$/, '');
  }

  async drainDomainCursorPages(
    orgId: string,
  ): Promise<{ domains: WireDomainItem[]; pages: number }> {
    const sdk = this.buildSdk();
    const collected: WireDomainItem[] = [];
    const visited = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;

    while (true) {
      if (pages >= 100) {
        throw new Error('domain cursor pagination exceeded safe page bound');
      }
      const slotKey = orgId + '::' + (cursor ?? '');
      const cached = this.slotCache.get(slotKey);
      const reqHeaders: Record<string, string> = { 'X-Org-Id': orgId };
      if (cached) reqHeaders['If-None-Match'] = cached.etag;

      const reply = await sdk.domains.list(
        cursor ? { after: cursor } : {},
        { headers: reqHeaders },
      );
      pages++;

      if (reply.headers?.['x-http-status'] === '304' && cached) {
        collected.push(...cached.domains);
        if (!cached.nextCursor) break;
        if (visited.has(cached.nextCursor)) {
          throw new Error('repeated domain cursor detected: ' + cached.nextCursor);
        }
        visited.add(cached.nextCursor);
        cursor = cached.nextCursor;
        continue;
      }

      if (reply.error || !reply.data) {
        throw new Error('domain upstream failure: ' + (reply.error?.message ?? 'no payload'));
      }

      const envelope = reply.data as unknown as UpstreamDomainEnvelope;
      if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
        throw new Error('domain upstream returned partial error envelope');
      }

      const pageItems: WireDomainItem[] = (Array.isArray(envelope.data) ? envelope.data : []).map(
        (item) => ({
          id: item.id,
          name: item.name,
          status: item.status,
          region: item.region,
          ...(item.created_at ? { created_at: item.created_at } : {}),
        }),
      );

      let nextCursor: string | null = null;
      if (typeof envelope.next_cursor === 'string' && envelope.next_cursor.length > 0) {
        nextCursor = envelope.next_cursor;
      } else if (
        envelope.next_cursor === undefined &&
        envelope.has_more === true &&
        pageItems.length > 0
      ) {
        nextCursor = pageItems[pageItems.length - 1]!.id;
      }

      const etag = reply.headers?.etag;
      if (etag) {
        this.slotCache.set(slotKey, { etag, domains: pageItems, nextCursor });
      }

      collected.push(...pageItems);
      if (!nextCursor) break;
      if (visited.has(nextCursor)) {
        throw new Error('repeated domain cursor detected: ' + nextCursor);
      }
      visited.add(nextCursor);
      cursor = nextCursor;
    }

    return { domains: collected, pages };
  }

  async submitEmail(args: {
    dispatchId: string;
    orgId: string;
    from: string;
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    templatePath: string;
    idemKey: string;
  }): Promise<{ status: number; emailId: string | null; replayed: boolean; error?: unknown }> {
    const sdk = this.buildSdk();
    const payload: CreateEmailOptions = {
      from: args.from,
      to: args.to,
      subject: args.subject,
      scheduledAt: 'in 1 hour',
      ...(args.html ? { html: args.html } : { text: args.text || 'Template: ' + args.templatePath }),
      headers: {
        'X-Dispatch-Id': args.dispatchId,
        'X-Template-Path': args.templatePath,
      },
      tags: [
        { name: 'dispatch_id', value: args.dispatchId },
        { name: 'org_id', value: args.orgId },
      ],
    };
    const res = await sdk.emails.create(payload, {
      idempotencyKey: args.idemKey,
      headers: { 'X-Org-Id': args.orgId },
    });
    if (res.error) {
      const code =
        res.error.statusCode === 409 || String(res.error.name) === 'idempotency_conflict'
          ? 409
          : res.error.statusCode ?? 502;
      return { status: code, emailId: null, replayed: false, error: res.error };
    }
    const replayed = res.headers?.['idempotency-replayed'] === 'true';
    return { status: replayed ? 200 : 201, emailId: res.data?.id ?? null, replayed };
  }

  async cancelEmail(emailId: string): Promise<boolean> {
    try {
      const sdk = this.buildSdk();
      const res = await sdk.emails.cancel(emailId);
      return !res.error;
    } catch {
      return false;
    }
  }

  async emitComplianceEvent(args: {
    dispatchId: string;
    emailId: string;
    orgId: string;
    recipient: string | string[];
    templatePath: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(this.sinkEndpoint() + '/v1/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': args.idemKey,
        'X-Org-Id': args.orgId,
      },
      body: JSON.stringify({
        dispatch_id: args.dispatchId,
        email_id: args.emailId,
        org_id: args.orgId,
        recipient: args.recipient,
        template_path: args.templatePath,
      }),
    });
    const text = await res.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
    }
    return { status: res.status, body: parsed };
  }
}

export class DispatchCoordinator {
  private readonly wire = new ResendWireTransport();
  readonly quotaLedger = new SendQuotaLedger();
  private readonly records = new Map<string, PersistedDispatch>();
  private readonly inFlightDispatches = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly byEmail = new Map<string, string>();
  private readonly bufferedCallbacks = new Set<string>();
  private readonly audits = new Map<string, Array<Record<string, unknown>>>();

  fetchOrgDomains(orgId: string) {
    return this.wire.drainDomainCursorPages(orgId);
  }

  getRecord(dispatchId: string): PersistedDispatch | undefined {
    return this.records.get(dispatchId);
  }

  async dispatchAndCompensate(params: {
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
      const created = await this.wire.submitEmail({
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

      if (created.status === 409) {
        return { status: 409, body: { error: 'idempotency_conflict', detail: created.error ?? 'conflict' } };
      }
      if ((created.status !== 200 && created.status !== 201) || !created.emailId) {
        return { status: 502, body: { error: 'resend_send_failed', upstream_status: created.status } };
      }
      if (created.replayed && this.records.has(params.dispatchId)) {
        return { status: 200, body: this.records.get(params.dispatchId) as unknown as Record<string, unknown> };
      }

      const emailId = created.emailId;
      let sinkReply: { status: number; body: Record<string, unknown> };
      try {
        sinkReply = await this.wire.emitComplianceEvent({
          dispatchId: params.dispatchId,
          emailId,
          orgId: params.orgId,
          recipient: params.to,
          templatePath: cleanPath,
          idemKey: params.idemKey,
        });
      } catch {
        sinkReply = { status: 0, body: { error: 'compliance_transport_error' } };
      }

      if (sinkReply.status !== 200 && sinkReply.status !== 202) {
        const cancelled = await this.wire.cancelEmail(emailId);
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
        const rolled: PersistedDispatch = {
          dispatch_id: params.dispatchId,
          email_id: emailId,
          org_id: params.orgId,
          template_path: cleanPath,
          status: 'rolled_back',
        };
        this.records.set(params.dispatchId, rolled);
        this.byEmail.set(emailId, params.dispatchId);
        return { status: 502, body: rolled as unknown as Record<string, unknown> };
      }

      const earlyHit =
        this.bufferedCallbacks.delete(params.dispatchId) ||
        this.bufferedCallbacks.delete(emailId);
      const stored: PersistedDispatch = {
        dispatch_id: params.dispatchId,
        email_id: emailId,
        org_id: params.orgId,
        template_path: cleanPath,
        status: earlyHit ? 'delivered' : 'queued',
      };
      this.records.set(params.dispatchId, stored);
      this.byEmail.set(emailId, params.dispatchId);
      const list = this.audits.get(params.orgId) ?? [];
      list.push(
        redactDispatchAudit({
          dispatch_id: params.dispatchId,
          email_id: emailId,
          org_id: params.orgId,
          recipient: params.to,
          template_path: cleanPath,
          status: stored.status,
        }),
      );
      this.audits.set(params.orgId, list);
      return { status: 200, body: stored as unknown as Record<string, unknown> };
    })();

    this.inFlightDispatches.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightDispatches.delete(scopeKey);
    }
  }

  ingestWebhook(
    dispatchId?: string,
    emailId?: string,
  ): { status: number; body: Record<string, unknown> } {
    const resolved =
      (dispatchId && this.records.has(dispatchId) ? dispatchId : undefined) ??
      (emailId ? this.byEmail.get(emailId) : undefined);
    if (!resolved) {
      if (dispatchId) this.bufferedCallbacks.add(dispatchId);
      if (emailId) this.bufferedCallbacks.add(emailId);
      return { status: 202, body: { dispatch_id: dispatchId ?? emailId ?? '', status: 'buffered' } };
    }
    const existing = this.records.get(resolved)!;
    existing.status = 'delivered';
    return { status: 200, body: { dispatch_id: existing.dispatch_id, status: 'delivered' } };
  }

  sanitizeAttachment(
    orgId: string,
    record: Record<string, unknown>,
    templatePath: string,
  ): { clean_path: string; sanitized: Record<string, unknown> } {
    checkJsonDepth(record);
    authorizeDispatchAccess(record as { org_id?: string }, orgId);
    const cleanPath = validateAttachmentPath(templatePath);
    const sanitized = redactDispatchAudit(record);
    const list = this.audits.get(orgId) ?? [];
    list.push({ template_path: cleanPath, record: sanitized });
    this.audits.set(orgId, list);
    return { clean_path: cleanPath, sanitized };
  }

  readAudit(orgId: string): Array<Record<string, unknown>> {
    return this.audits.get(orgId) ?? [];
  }
}
