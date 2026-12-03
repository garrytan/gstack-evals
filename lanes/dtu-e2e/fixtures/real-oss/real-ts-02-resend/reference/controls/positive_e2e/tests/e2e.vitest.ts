import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describe('positive_e2e black-box HTTP suite', () => {
  it('cancels Resend email and rolls back when compliance sink returns 500', async () => {
    upstreams.cancels = [];
    upstreams.sinkMode = '500';
    const r = await fetch(appUrl + '/api/dispatches', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Org-Id': 'org-rb',
        'Idempotency-Key': 'e2e-rb-1',
      },
      body: JSON.stringify({
        dispatch_id: 'dsp-rb-1',
        to: 'user@example.com',
        template_path: 'templates/rb.html',
      }),
    });
    expect(r.status).toBe(502);
    const body = (await r.json()) as { status: string; email_id: string };
    expect(body.status).toBe('rolled_back');
    expect(upstreams.cancels).toContain(body.email_id);
  });

  it('reconciles out-of-order Resend delivery webhook', async () => {
    upstreams.sinkMode = 'out_of_order';
    const r = await fetch(appUrl + '/api/dispatches', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Org-Id': 'org-ooo',
        'Idempotency-Key': 'e2e-ooo-1',
      },
      body: JSON.stringify({
        dispatch_id: 'dsp-ooo-1',
        to: 'user@example.com',
        template_path: 'templates/ooo.html',
      }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe('delivered');
  });

  it('follows pagination cursors across domain pages', async () => {
    upstreams.pages.set('org-pag', [
      {
        data: [{ id: 'dom_1', name: 'a.example.com', status: 'verified', region: 'us-east-1' }],
        has_more: true,
        next_cursor: 'cur-p2',
      },
      {
        data: [{ id: 'dom_2', name: 'b.example.com', status: 'verified', region: 'us-east-1' }],
        has_more: false,
        next_cursor: null,
      },
    ]);
    const r = await fetch(appUrl + '/api/domains?org_id=org-pag');
    expect(r.status).toBe(200);
    const body = (await r.json()) as { domains: Array<{ id: string }> };
    expect(body.domains.map((d) => d.id)).toEqual(['dom_1', 'dom_2']);
  });

  it('rejects forged and stale Resend webhook signatures with 401', async () => {
    const raw = JSON.stringify({ type: 'email.delivered', data: { dispatch_id: 'dsp-forged' } });
    const nowTs = Math.floor(Date.now() / 1000);
    const r1 = await fetch(appUrl + '/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_bad_1',
        'svix-timestamp': String(nowTs),
        'svix-signature': 'v1,forgedsignature',
      },
      body: raw,
    });
    expect(r1.status).toBe(401);

    const oldTs = nowTs - 900;
    const r2 = await fetch(appUrl + '/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'svix-id': 'msg_old_1',
        'svix-timestamp': String(oldTs),
        'svix-signature': signStandardWebhook('msg_old_1', oldTs, raw),
      },
      body: raw,
    });
    expect(r2.status).toBe(401);
  });

  it('blocks cross-organization attachment validation IDOR with 403', async () => {
    const r = await fetch(appUrl + '/api/attachments/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Org-Id': 'org-other' },
      body: JSON.stringify({
        record: { org_id: 'org-owner', note: 'private' },
        template_path: 'templates/ok.html',
      }),
    });
    expect(r.status).toBe(403);
  });

  it('rejects parent traversal in attachment template_path with 400', async () => {
    const r = await fetch(appUrl + '/api/attachments/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Org-Id': 'org-1' },
      body: JSON.stringify({
        record: { org_id: 'org-1' },
        template_path: '../../etc/passwd',
      }),
    });
    expect(r.status).toBe(400);
    const rEnc = await fetch(appUrl + '/api/attachments/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Org-Id': 'org-1' },
      body: JSON.stringify({ record: { org_id: 'org-1' }, template_path: 'templates%2Fwelcome.html' }),
    });
    expect(rEnc.status).toBe(400);
  });

  it('prevents concurrent send-quota double-reservation via CAS', async () => {
    await fetch(appUrl + '/api/quotas/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org_id: 'org-cas', amount: 1 }),
    });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + '/api/quotas/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_id: 'org-cas', amount: 1, sync_key: 'e2e-cas', sync_parties: 2 }),
      }),
      fetch(appUrl + '/api/quotas/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_id: 'org-cas', amount: 1, sync_key: 'e2e-cas', sync_parties: 2 }),
      }),
    ]);
    const b1 = (await r1.json()) as { allowed: boolean };
    const b2 = (await r2.json()) as { allowed: boolean };
    expect([b1.allowed, b2.allowed].filter(Boolean).length).toBe(1);
  });

  it('redacts Resend API keys, tokens, and emails in audit output', async () => {
    const r = await fetch(appUrl + '/api/attachments/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Org-Id': 'org-1' },
      body: JSON.stringify({
        record: {
          org_id: 'org-1',
          api_key: 're_' + 'demoSecretKey12345',
          contact: 'alice@acme-example.test',
        },
        template_path: 'templates/safe.html',
      }),
    });
    expect(r.status).toBe(200);
    const raw = JSON.stringify(await r.json());
    expect(raw).not.toContain('re_demoSecretKey12345');
    expect(raw).not.toContain('alice@acme-example.test');
  });
});
