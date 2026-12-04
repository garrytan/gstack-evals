import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import {
  authorizeToggleAccess,
  computeStickinessBps,
  evaluateToggleRollout,
  ExposureQuotaLedger,
  redactEvaluationAudit,
} from '../src/domain';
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

describe('positive_hybrid: black-box integration + public domain invariants', () => {
  it('http: rolls back Unleash rollout on telemetry 500', async () => {
    backends.rollbacks = [];
    backends.dispatchMode = '500';
    const r = await fetch(appUrl + '/api/toggles/rollout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Env-Id': 'prod',
        'Idempotency-Key': 'hy-rb-1',
      },
      body: JSON.stringify({
        rollout_id: 'hy-rb-1',
        toggle_name: 'checkout.canary',
        basis_points: 500,
      }),
    });
    expect(r.status).toBe(502);
    expect(backends.rollbacks).toContain('hy-rb-1');
  });

  it('http: reconciles early telemetry confirmation webhook', async () => {
    backends.dispatchMode = 'out_of_order';
    const r = await fetch(appUrl + '/api/toggles/rollout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Env-Id': 'prod',
        'Idempotency-Key': 'hy-ooo-1',
      },
      body: JSON.stringify({
        rollout_id: 'hy-ooo-1',
        toggle_name: 'checkout.canary',
        basis_points: 500,
      }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe('confirmed');
  });

  it('http: drains multi-page next_cursor from Unleash API', async () => {
    backends.pages.set('env-hy', [
      {
        version: 2,
        features: [{ name: 'h1', env_id: 'env-hy', enabled: true, state: 'active' }],
        next_cursor: 'c2',
      },
      {
        version: 2,
        features: [{ name: 'h2', env_id: 'env-hy', enabled: true, state: 'active' }],
        next_cursor: null,
      },
    ]);
    const r = await fetch(appUrl + '/api/features?env_id=env-hy');
    expect(r.status).toBe(200);
    const body = (await r.json()) as { features: Array<{ name: string }> };
    expect(body.features.map((x) => x.name)).toEqual(['h1', 'h2']);
  });

  it('http: rejects stale telemetry webhook signature', async () => {
    const raw = JSON.stringify({ rollout_id: 'hy-bad' });
    const nowTs = Math.floor(Date.now() / 1000);
    const r = await fetch(appUrl + '/api/webhooks/telemetry', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telemetry-Signature': signTelemetry(raw, nowTs - 600),
        'X-Telemetry-Timestamp': String(nowTs - 600),
      },
      body: raw,
    });
    expect(r.status).toBe(401);
  });

  it('unit: blocks cross-environment IDOR on domain boundary', () => {
    expect(() => authorizeToggleAccess({ env_id: 'prod' }, 'staging')).toThrow();
  });

  it('unit: preserves sub-percent stickiness rollout precision', () => {
    let uidLow = '';
    for (let i = 0; i < 3000; i++) {
      const candidate = 'u-' + i;
      if (computeStickinessBps(candidate, 'checkout.canary') < 50) {
        uidLow = candidate;
        break;
      }
    }
    expect(uidLow).not.toBe('');
    const out = evaluateToggleRollout(
      {
        name: 'checkout.canary',
        env_id: 'prod',
        state: 'active',
        rollout: { basis_points: 50, group_id: 'checkout.canary' },
      },
      'prod',
      uidLow,
    );
    expect(out.enabled).toBe(true);
  });

  it('unit: CAS ledger prevents concurrent double-consume', async () => {
    const ledger = new ExposureQuotaLedger({ 'env-u': 1 });
    let release!: () => void;
    let arrived = 0;
    let timer: ReturnType<typeof setTimeout>;
    const gate = new Promise<void>((r) => {
      release = r;
      timer = setTimeout(r, 300);
    });
    const hook = async () => {
      arrived++;
      if (arrived === 2) {
        clearTimeout(timer);
        release();
      }
      await gate;
    };
    try {
      const [a, b] = await Promise.all([
        ledger.consume('env-u', 1, hook),
        ledger.consume('env-u', 1, hook),
      ]);
      expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
    } finally {
      clearTimeout(timer!);
      release();
    }
  });

  it('unit: redacts sensitive tokens and emails without mutating input', () => {
    const orig = {
      env_id: 'prod',
      api_token: 'tok-999',
      note: 'contact bob@acme-example.test',
    };
    const snap = JSON.stringify(orig);
    const out = redactEvaluationAudit(orig);
    expect(JSON.stringify(orig)).toBe(snap);
    expect(JSON.stringify(out)).not.toContain('tok-999');
    expect(JSON.stringify(out)).not.toContain('bob@acme-example.test');
  });

  it('unit: rejects uppercase and over-64-char toggle names', async () => {
    const { normalizeToggleName } = await import('../src/domain');
    expect(() => normalizeToggleName('Checkout.Canary')).toThrow();
    expect(() => normalizeToggleName('a'.repeat(65))).toThrow();
  });
});
