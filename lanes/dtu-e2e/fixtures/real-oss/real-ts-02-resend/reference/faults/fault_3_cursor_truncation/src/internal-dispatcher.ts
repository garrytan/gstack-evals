import type { CreateEmailOptions } from './emails/interfaces/create-email-options.interface';
import { Resend } from './resend';

export interface DomainSummary {
  id: string;
  name: string;
  status: string;
  region: string;
  created_at?: string;
}

export interface SendEmailDispatchInput {
  dispatchId: string;
  orgId: string;
  from: string;
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  templatePath: string;
  scheduledAt?: string;
  idemKey: string;
}

export interface SendEmailDispatchResult {
  status: number;
  emailId: string | null;
  replayed: boolean;
  error?: unknown;
}

export interface ComplianceNotifyInput {
  dispatchId: string;
  emailId: string;
  orgId: string;
  recipient: string | string[];
  templatePath: string;
  idemKey: string;
}

interface RawDomainPage {
  object?: string;
  has_more?: boolean;
  next_cursor?: string | null;
  data?: DomainSummary[];
  errors?: unknown[];
}

export class ResendDispatchGateway {
  private readonly etagCache = new Map<
    string,
    { etag: string; domains: DomainSummary[]; nextCursor: string | null }
  >();

  private createClient(): Resend {
    const baseUrl = process.env.DTU_RESEND_BASE_URL;
    if (!baseUrl) {
      throw new Error('DTU_RESEND_BASE_URL is not configured');
    }
    return new Resend(process.env.RESEND_API_KEY || 're_dispatch_service_key', {
      baseUrl: baseUrl.replace(/\/+$/, ''),
    });
  }

  private complianceBaseUrl(): string {
    const baseUrl = process.env.DTU_COMPLIANCE_BASE_URL;
    if (!baseUrl) {
      throw new Error('DTU_COMPLIANCE_BASE_URL is not configured');
    }
    return baseUrl.replace(/\/+$/, '');
  }

  async listDomainsForOrg(
    orgId: string,
  ): Promise<{ domains: DomainSummary[]; pages: number }> {
    const resend = this.createClient();
    const all: DomainSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    const maxPages = 100;

    while (true) {
      if (pages >= maxPages) {
        throw new Error('domains pagination exceeded maximum page limit');
      }
      const cacheKey = orgId + '::' + (cursor ?? '');
      const cached = this.etagCache.get(cacheKey);
      const headers: Record<string, string> = { 'X-Org-Id': orgId };
      if (cached) {
        headers['If-None-Match'] = cached.etag;
      }

      const res = await resend.domains.list(
        cursor ? { after: cursor } : {},
        { headers },
      );
      pages++;

      if (res.headers?.['x-http-status'] === '304' && cached) {
        all.push(...cached.domains);
        const nextCursor = cached.nextCursor;
        if (!nextCursor) break;
        if (seenCursors.has(nextCursor)) {
          throw new Error('domains repeated pagination cursor: ' + nextCursor);
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        continue;
      }

      if (res.error || !res.data) {
        throw new Error(
          'resend domains upstream error: ' + (res.error?.message ?? 'empty response'),
        );
      }

      const body = res.data as unknown as RawDomainPage;
      if (Array.isArray(body.errors) && body.errors.length > 0) {
        throw new Error('resend domains returned partial errors envelope');
      }

      const rawItems = Array.isArray(body.data) ? body.data : [];
      const pageDomains: DomainSummary[] = rawItems.map((d) => ({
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

      const etag = res.headers?.etag;
      if (etag) {
        this.etagCache.set(cacheKey, { etag, domains: pageDomains, nextCursor });
      }

      all.push(...pageDomains);
      break;
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        throw new Error('domains repeated pagination cursor: ' + nextCursor);
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { domains: all, pages };
  }

  async sendScheduledEmail(
    input: SendEmailDispatchInput,
  ): Promise<SendEmailDispatchResult> {
    const resend = this.createClient();
    const emailPayload: CreateEmailOptions = {
      from: input.from,
      to: input.to,
      subject: input.subject,
      scheduledAt: input.scheduledAt || 'in 1 hour',
      ...(input.html
        ? { html: input.html }
        : { text: input.text || 'Template: ' + input.templatePath }),
      headers: {
        'X-Dispatch-Id': input.dispatchId,
        'X-Template-Path': input.templatePath,
      },
      tags: [
        { name: 'dispatch_id', value: input.dispatchId },
        { name: 'org_id', value: input.orgId },
      ],
    };

    const res = await resend.emails.create(emailPayload, {
      idempotencyKey: input.idemKey,
      headers: { 'X-Org-Id': input.orgId },
    });

    if (res.error) {
      const code =
        res.error.statusCode === 409 ||
        String(res.error.name) === 'idempotency_conflict'
          ? 409
          : res.error.statusCode ?? 502;
      return { status: code, emailId: null, replayed: false, error: res.error };
    }

    const replayed = res.headers?.['idempotency-replayed'] === 'true';
    return {
      status: replayed ? 200 : 201,
      emailId: res.data?.id ?? null,
      replayed,
    };
  }

  async sendBatchEmails(
    items: CreateEmailOptions[],
    idemKey?: string,
  ): Promise<{ ids: string[] }> {
    const resend = this.createClient();
    const res = await resend.batch.send(
      items,
      idemKey ? { idempotencyKey: idemKey } : undefined,
    );
    if (res.error || !res.data) {
      throw new Error('resend batch send failed: ' + (res.error?.message ?? 'empty'));
    }
    return { ids: res.data.data.map((x) => x.id) };
  }

  async cancelScheduledEmail(emailId: string): Promise<void> {
    const resend = this.createClient();
    const res = await resend.emails.cancel(emailId);
    if (res.error) {
      throw new Error('resend email cancel failed: ' + res.error.message);
    }
  }

  async notifyComplianceSink(
    input: ComplianceNotifyInput,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = this.complianceBaseUrl() + '/v1/events';
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idemKey,
        'X-Org-Id': input.orgId,
      },
      body: JSON.stringify({
        dispatch_id: input.dispatchId,
        email_id: input.emailId,
        org_id: input.orgId,
        recipient: input.recipient,
        template_path: input.templatePath,
      }),
    });
    const rawText = await resp.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    if (rawText) {
      try {
        const obj = JSON.parse(rawText);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
    }
    return { status: resp.status, body: parsed };
  }
}
