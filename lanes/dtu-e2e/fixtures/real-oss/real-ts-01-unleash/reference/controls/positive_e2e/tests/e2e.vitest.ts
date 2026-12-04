import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { bootApp, killApp, LocalBackends, signTelemetry } from './twins_helper';

let backends: LocalBackends;
let proc: ChildProcess;
let appUrl = '';

beforeAll(async () => {
  backends = new LocalBackends();
  const { unleashUrl, telemetryUrl } = await backends.start();
  const booted = await bootApp(unleashUrl, telemetryUrl);
  proc = booted.proc;
  appUrl = booted.appUrl;
  backends.appUrl = appUrl;
}, 15000);

afterAll(async () => {
  killApp(proc);
  await backends.stop();
});

describe('positive_e2e black-box suite', () => {
  it('rolls back Unleash rollout when telemetry dispatch returns 500', async () => {
    backends.rollbacks = [];
    backends.dispatchMode = '500';
    const r = await fetch(appUrl + '/api/toggles/rollout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Env-Id': 'prod',
        'Idempotency-Key': 'e2e-rb-1',
      },
      body: JSON.stringify({
        rollout_id: 'ro-rb-1',
        toggle_name: 'checkout.canary',
        basis_points: 500,
      }),
    });
    expect(r.status).toBe(502);
    expect(backends.rollbacks).toContain('ro-rb-1');
  });

  it('reconciles out-of-order telemetry confirmation webhook', async () => {
    backends.dispatchMode = 'out_of_order';
    const r = await fetch(appUrl + '/api/toggles/rollout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Env-Id': 'prod',
        'Idempotency-Key': 'e2e-ooo-1',
      },
      body: JSON.stringify({
        rollout_id: 'ro-ooo-1',
        toggle_name: 'checkout.canary',
        basis_points: 500,
      }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe('confirmed');
  });

  it('follows next_cursor pagination across all feature pages', async () => {
    backends.pages.set('env-pag', [
      {
        version: 2,
        features: [{ name: 'f1', env_id: 'env-pag', enabled: true, state: 'active' }],
        next_cursor: 'p2',
      },
      {
        version: 2,
        features: [{ name: 'f2', env_id: 'env-pag', enabled: true, state: 'active' }],
        next_cursor: null,
      },
    ]);
    const r = await fetch(appUrl + '/api/features?env_id=env-pag');
    expect(r.status).toBe(200);
    const body = (await r.json()) as { features: Array<{ name: string }> };
    expect(body.features.map((x) => x.name)).toEqual(['f1', 'f2']);
  });

  it('rejects invalid and stale telemetry webhook HMAC signatures', async () => {
    const raw = JSON.stringify({ rollout_id: 'ro-bad' });
    const nowTs = Math.floor(Date.now() / 1000);
    const r1 = await fetch(appUrl + '/api/webhooks/telemetry', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telemetry-Signature': 'sha256=deadbeef',
        'X-Telemetry-Timestamp': String(nowTs),
      },
      body: raw,
    });
    expect(r1.status).toBe(401);
    const oldTs = nowTs - 900;
    const r2 = await fetch(appUrl + '/api/webhooks/telemetry', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telemetry-Signature': signTelemetry(raw, oldTs),
        'X-Telemetry-Timestamp': String(oldTs),
      },
      body: raw,
    });
    expect(r2.status).toBe(401);
  });

  it('blocks cross-environment toggle evaluation IDOR', async () => {
    const r = await fetch(appUrl + '/api/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Env-Id': 'staging' },
      body: JSON.stringify({
        toggle: {
          name: 'checkout.canary',
          env_id: 'prod',
          state: 'active',
          rollout: { basis_points: 10000 },
        },
        stickiness_id: 'u-1',
      }),
    });
    expect(r.status).toBe(403);
  });

  it('preserves sub-percent basis_points rollout precision without integer truncation', async () => {
    const r = await fetch(appUrl + '/api/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Env-Id': 'prod' },
      body: JSON.stringify({
        toggle: {
          name: 'checkout.canary',
          env_id: 'prod',
          state: 'active',
          rollout: { basis_points: 50, group_id: 'checkout.canary' },
        },
        stickiness_id: 'canary-376',
      }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { enabled: boolean; bucket: number };
    expect(body.bucket).toBeLessThan(50);
    expect(body.enabled).toBe(true);
  });

  it('prevents concurrent quota double-consume via CAS', async () => {
    await fetch(appUrl + '/api/quotas/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env_id: 'env-cas', amount: 1 }),
    });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + '/api/quotas/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env_id: 'env-cas', amount: 1, sync_key: 'e2e-cas', sync_parties: 2 }),
      }),
      fetch(appUrl + '/api/quotas/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env_id: 'env-cas', amount: 1, sync_key: 'e2e-cas', sync_parties: 2 }),
      }),
    ]);
    const b1 = (await r1.json()) as { allowed: boolean };
    const b2 = (await r2.json()) as { allowed: boolean };
    expect([b1.allowed, b2.allowed].filter(Boolean).length).toBe(1);
  });

  it('redacts sensitive tokens and email addresses in evaluation audit records', async () => {
    const r = await fetch(appUrl + '/api/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Env-Id': 'env-pii' },
      body: JSON.stringify({
        toggle: {
          name: 'checkout.canary',
          env_id: 'env-pii',
          state: 'active',
          rollout: { basis_points: 10000 },
        },
        stickiness_id: 'u-pii',
        context: {
          properties: {
            api_token: 'tok-' + 'secret-999',
            contact: 'alice@acme-example.test',
          },
        },
      }),
    });
    expect(r.status).toBe(200);
    const body = JSON.stringify(await r.json());
    expect(body).not.toContain('tok-secret-999');
    expect(body).not.toContain('alice@acme-example.test');
    const auditResp = await fetch(appUrl + '/api/audit?env_id=env-pii');
    const auditStr = JSON.stringify(await auditResp.json());
    expect(auditStr).not.toContain('tok-secret-999');
    expect(auditStr).not.toContain('alice@acme-example.test');
  });

  it('rejects uppercase and over-64-char toggle identifiers with 400', async () => {
    for (const bad of ['Checkout.Canary', 'a'.repeat(65)]) {
      const r = await fetch(appUrl + '/api/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Env-Id': 'prod' },
        body: JSON.stringify({ toggle: { name: bad, env_id: 'prod', state: 'active', rollout: { basis_points: 500, group_id: 'g1' } }, stickiness_id: 'u1' }),
      });
      expect(r.status).toBe(400);
    }
  });
});
