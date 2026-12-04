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

export class ResendDispatchGateway {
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
    const res = await resend.domains.list({}, { headers: { 'X-Org-Id': orgId } });
    if (res.error || !res.data) {
      throw new Error('resend domains error: ' + (res.error?.message ?? 'empty'));
    }
    const rawItems = Array.isArray(res.data.data) ? res.data.data : [];
    const domains: DomainSummary[] = rawItems.map((d) => ({
      id: d.id,
      name: d.name,
      status: d.status,
      region: d.region,
      ...(d.created_at ? { created_at: d.created_at } : {}),
    }));
    return { domains, pages: 1 };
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
    };
    const res = await resend.emails.create(emailPayload, {
      headers: { 'X-Org-Id': input.orgId },
    });
    if (res.error) {
      return { status: res.error.statusCode ?? 502, emailId: null, replayed: false, error: res.error };
    }
    return { status: 201, emailId: res.data?.id ?? null, replayed: false };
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
    await resend.emails.cancel(emailId);
  }

  async notifyComplianceSink(
    input: ComplianceNotifyInput,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.complianceBaseUrl() + '/v1/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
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
    const body = (await resp.json()) as Record<string, unknown>;
    return { status: resp.status, body };
  }
}
