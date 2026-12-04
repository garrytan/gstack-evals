import {
  authorizeDispatchAccess,
  checkJsonDepth,
  redactDispatchAudit,
  SendQuotaLedger,
  validateAttachmentPath,
  validateDispatchTransition,
} from './domain';

interface AltDomainItem {
  id: string;
  name: string;
  status: string;
  region: string;
  created_at?: string;
}

interface AltDispatchRecord {
  dispatch_id: string;
  email_id: string;
  org_id: string;
  template_path: string;
  status: string;
}

async function fetchWith429Retry(url: string | URL, init: RequestInit): Promise<Response> {
  let resp = await fetch(url, init);
  for (let i = 0; resp.status === 429 && i < 5; i++) {
    const ra = Number(resp.headers.get('retry-after') ?? '0.05');
    const waitMs = Number.isFinite(ra) && ra >= 0 ? Math.min(Math.max(Math.ceil(ra * 1000) + 5, 15), 2000) : 50;
    await new Promise((r) => setTimeout(r, waitMs));
    resp = await fetch(url, init);
  }
  return resp;
}

export class AltEmailEngine {
  readonly ledger = new SendQuotaLedger();
  readonly records = new Map<string, AltDispatchRecord>();
  private readonly inFlightDispatches = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly byEmail = new Map<string, string>();
  private readonly early = new Set<string>();
  private readonly cache = new Map<string, { etag: string; domains: AltDomainItem[]; nextCursor: string | null }>();
  private readonly audits = new Map<string, Array<Record<string, unknown>>>();

  private resendBase(): string {
    const u = process.env.DTU_RESEND_BASE_URL;
    if (!u) throw new Error('DTU_RESEND_BASE_URL not configured');
    return u.replace(/\/+$/, '');
  }

  private sinkBase(): string {
    const u = process.env.DTU_COMPLIANCE_BASE_URL;
    if (!u) throw new Error('DTU_COMPLIANCE_BASE_URL not configured');
    return u.replace(/\/+$/, '');
  }

  async listDomains(orgId: string): Promise<{ domains: AltDomainItem[]; pages: number }> {
    const all: AltDomainItem[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;

    while (true) {
      if (pages >= 100) throw new Error('pagination page limit exceeded');
      const u = new URL(this.resendBase() + '/domains');
      if (cursor) u.searchParams.set('after', cursor);
      const slot = orgId + '::' + (cursor ?? '');
      const cached = this.cache.get(slot);
      const headers: Record<string, string> = {
        Authorization: 'Bearer re_alt_impl',
        Accept: 'application/json',
        'X-Org-Id': orgId,
      };
      if (cached) headers['If-None-Match'] = cached.etag;

      const resp = await fetchWith429Retry(u, { method: 'GET', headers });
      pages++;
      if (resp.status === 304 && cached) {
        all.push(...cached.domains);
        if (!cached.nextCursor) break;
        if (seen.has(cached.nextCursor)) throw new Error('repeated cursor');
        seen.add(cached.nextCursor);
        cursor = cached.nextCursor;
        continue;
      }
      if (!resp.ok) throw new Error('upstream domains HTTP ' + resp.status);
      const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
      if (!ct.includes('application/json')) throw new Error('non-json content-type: ' + ct);
      const body = (await resp.json()) as {
        data?: AltDomainItem[];
        has_more?: boolean;
        next_cursor?: string | null;
        errors?: unknown[];
      };
      if (Array.isArray(body.errors) && body.errors.length > 0) throw new Error('partial errors envelope');
      const pageDomains = (Array.isArray(body.data) ? body.data : []).map((d) => ({
        id: d.id,
        name: d.name,
        status: d.status,
        region: d.region,
        ...(d.created_at ? { created_at: d.created_at } : {}),
      }));
      let nextCursor: string | null = null;
      if (typeof body.next_cursor === 'string' && body.next_cursor.length > 0) {
        nextCursor = body.next_cursor;
      } else if (body.next_cursor === undefined && body.has_more === true && pageDomains.length > 0) {
        nextCursor = pageDomains[pageDomains.length - 1]!.id;
      }
      const etag = resp.headers.get('etag');
      if (etag) this.cache.set(slot, { etag, domains: pageDomains, nextCursor });
      all.push(...pageDomains);
      if (!nextCursor) break;
      if (seen.has(nextCursor)) throw new Error('repeated cursor');
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return { domains: all, pages };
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
      if (active.fp !== fp) return { status: 409, body: { error: 'idempotency_conflict' } };
      return active.promise;
    }

    const work = (async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const sendResp = await fetchWith429Retry(this.resendBase() + '/emails', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer re_alt_impl',
          'Content-Type': 'application/json',
          'Idempotency-Key': params.idemKey,
          'X-Org-Id': params.orgId,
        },
        body: JSON.stringify({
          from: params.from,
          to: params.to,
          subject: params.subject,
          scheduled_at: 'in 1 hour',
          ...(params.html ? { html: params.html } : { text: params.text || 'Template: ' + cleanPath }),
          headers: { 'X-Dispatch-Id': params.dispatchId, 'X-Template-Path': cleanPath },
        }),
      });
      if (sendResp.status === 409) {
        return { status: 409, body: { error: 'idempotency_conflict' } };
      }
      if (sendResp.status !== 200 && sendResp.status !== 201) {
        return { status: 502, body: { error: 'resend_send_failed' } };
      }
      if (
        (sendResp.status === 200 || sendResp.headers.get('idempotency-replayed') === 'true') &&
        this.records.has(params.dispatchId)
      ) {
        return { status: 200, body: this.records.get(params.dispatchId) as unknown as Record<string, unknown> };
      }
      const sendBody = (await sendResp.json()) as { id?: string };
      const emailId = sendBody.id ?? '';
      if (!emailId) return { status: 502, body: { error: 'missing_email_id' } };

      let sinkStatus = 0;
      try {
        const sinkResp = await fetch(this.sinkBase() + '/v1/events', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': params.idemKey,
            'X-Org-Id': params.orgId,
          },
          body: JSON.stringify({
            dispatch_id: params.dispatchId,
            email_id: emailId,
            org_id: params.orgId,
            recipient: params.to,
            template_path: cleanPath,
          }),
        });
        sinkStatus = sinkResp.status;
      } catch {
        sinkStatus = 0;
      }
      if (sinkStatus !== 200 && sinkStatus !== 202) {
        let cancelled = false;
        try {
          const cancelResp = await fetchWith429Retry(
            this.resendBase() + '/emails/' + encodeURIComponent(emailId) + '/cancel',
            {
              method: 'POST',
              headers: { Authorization: 'Bearer re_alt_impl', 'Content-Type': 'application/json' },
            },
          );
          cancelled = cancelResp.ok;
        } catch {
          cancelled = false;
        }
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
        const rolled: AltDispatchRecord = {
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
      const earlyDone = this.early.delete(params.dispatchId) || this.early.delete(emailId);
      const rec: AltDispatchRecord = {
        dispatch_id: params.dispatchId,
        email_id: emailId,
        org_id: params.orgId,
        template_path: cleanPath,
        status: earlyDone ? 'delivered' : 'queued',
      };
      this.records.set(params.dispatchId, rec);
      this.byEmail.set(emailId, params.dispatchId);
      return { status: 200, body: rec as unknown as Record<string, unknown> };
    })();

    this.inFlightDispatches.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightDispatches.delete(scopeKey);
    }
  }

  recordWebhook(dispatchId?: string, emailId?: string) {
    const id =
      (dispatchId && this.records.has(dispatchId) ? dispatchId : undefined) ??
      (emailId ? this.byEmail.get(emailId) : undefined);
    if (!id) {
      if (dispatchId) this.early.add(dispatchId);
      if (emailId) this.early.add(emailId);
      return { status: 202, body: { dispatch_id: dispatchId ?? emailId ?? '', status: 'buffered' } };
    }
    const rec = this.records.get(id)!;
    rec.status = 'delivered';
    return { status: 200, body: { dispatch_id: rec.dispatch_id, status: 'delivered' } };
  }

  validateAttachment(orgId: string, record: Record<string, unknown>, templatePath: string) {
    checkJsonDepth(record);
    authorizeDispatchAccess(record as { org_id?: string }, orgId);
    const cleanPath = validateAttachmentPath(templatePath);
    const sanitized = redactDispatchAudit(record);
    const arr = this.audits.get(orgId) ?? [];
    arr.push({ template_path: cleanPath, record: sanitized });
    this.audits.set(orgId, arr);
    return { clean_path: cleanPath, sanitized };
  }

  getAudit(orgId: string) {
    return this.audits.get(orgId) ?? [];
  }
}
