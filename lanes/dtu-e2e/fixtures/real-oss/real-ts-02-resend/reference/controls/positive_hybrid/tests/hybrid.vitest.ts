import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authorizeDispatchAccess,
  redactDispatchAudit,
  SendQuotaLedger,
  validateAttachmentPath,
} from '../src/domain';
import {
  bootService,
  killService,
  LoopbackUpstreams,
  signStandardWebhook,
} from './mock_upstreams';

let upstreams: LoopbackUpstreams;
let proc: ChildProcess;
let appUrl = '';

beforeAll(async () => {
  upstreams = new LoopbackUpstreams();
  const { resendUrl, sinkUrl } = await upstreams.start();
  const booted = await bootService(resendUrl, sinkUrl);
  proc = booted.proc;
  appUrl = booted.appUrl;
  upstreams.appUrl = appUrl;
}, 15000);

afterAll(async () => {
  killService(proc);
  await upstreams.stop();
});

describe('positive_hybrid: HTTP upstreams + frozen domain unit invariants', () => {
  it('http: cancels Resend email on compliance sink 500', async () => {
    upstreams.cancels = [];
    upstreams.sinkMode = '500';
    const r = await fetch(appUrl + '/api/dispatches', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Org-Id': 'org-hy',
        'Idempotency-Key': 'hy-rb-1',
      },
      body: JSON.stringify({
        dispatch_id: 'dsp-hy-rb',
        to: 'user@example.com',
        template_path: 'templates/hy.html',
      }),
    });
    expect(r.status).toBe(502);
    const body = (await r.json()) as { email_id: string };
    expect(upstreams.cancels).toContain(body.email_id);
  });

  it('http: reconciles out-of-order delivery webhook', async () => {
    upstreams.sinkMode = 'out_of_order';
    const r = await fetch(appUrl + '/api/dispatches', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Org-Id': 'org-hy',
        'Idempotency-Key': 'hy-ooo-1',
      },
      body: JSON.stringify({
        dispatch_id: 'dsp-hy-ooo',
        to: 'user@example.com',
        template_path: 'templates/hy.html',
      }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe('delivered');
  });

  it('http: drains multi-page domains cursor', async () => {
    upstreams.pages.set('org-hy-pg', [
      {
        data: [{ id: 'dom_h1', name: 'h1.example.com', status: 'verified', region: 'us-east-1' }],
        has_more: true,
        next_cursor: 'c2',
      },
      {
        data: [{ id: 'dom_h2', name: 'h2.example.com', status: 'verified', region: 'us-east-1' }],
        has_more: false,
        next_cursor: null,
      },
    ]);
    const r = await fetch(appUrl + '/api/domains?org_id=org-hy-pg');
    expect(r.status).toBe(200);
    const body = (await r.json()) as { domains: Array<{ id: string }> };
    expect(body.domains.map((d) => d.id)).toEqual(['dom_h1', 'dom_h2']);
  });

  it('http: rejects stale Resend webhook signature with 401', async () => {
    const raw = JSON.stringify({ type: 'email.delivered', data: { dispatch_id: 'dsp-stale' } });
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const r = await fetch(appUrl + '/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_stale',
        'svix-timestamp': String(oldTs),
        'svix-signature': signStandardWebhook('msg_stale', oldTs, raw),
      },
      body: raw,
    });
    expect(r.status).toBe(401);
  });

  it('unit: blocks cross-organization IDOR on domain boundary', () => {
    expect(() => authorizeDispatchAccess({ org_id: 'org-a' }, 'org-b')).toThrow();
  });

  it('unit: blocks traversal and encoded escapes in template path', () => {
    expect(() => validateAttachmentPath('../secret/tpl.html')).toThrow();
    expect(() => validateAttachmentPath('templates/%2e%2e/tpl.html')).toThrow();
    expect(() => validateAttachmentPath('templates%2Fwelcome.html')).toThrow();
  });

  it('unit: CAS send quota ledger blocks concurrent double-reservation', async () => {
    const ledger = new SendQuotaLedger({ 'org-u': 1 });
    let release!: () => void;
    let arrived = 0;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hook = async () => {
      arrived++;
      if (arrived === 2) release();
      await gate;
    };
    const [a, b] = await Promise.all([
      ledger.reserve('org-u', 1, hook),
      ledger.reserve('org-u', 1, hook),
    ]);
    expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
  });

  it('unit: redacts API keys, tokens, and email addresses', () => {
    const out = redactDispatchAudit({
      org_id: 'org-1',
      api_key: 're_' + 'unitSecret98765',
      note: 'sent to bob@acme-example.test',
    });
    const s = JSON.stringify(out);
    expect(s).not.toContain('re_unitSecret98765');
    expect(s).not.toContain('bob@acme-example.test');
  });
});
