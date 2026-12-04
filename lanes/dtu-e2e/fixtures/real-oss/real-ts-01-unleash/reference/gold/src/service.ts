import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import type { Context } from './context';
import {
  checkJsonDepth,
  evaluateToggleRollout,
  ExposureQuotaLedger,
  normalizeToggleName,
  redactEvaluationAudit,
  type ToggleRecord,
  validateToggleTransition,
  verifyTelemetrySignature,
} from './domain';
import { TelemetrySinkWireClient, UnleashApiWireClient } from './internal-wire';

export interface RolloutRecord {
  rollout_id: string;
  env_id: string;
  toggle_name: string;
  basis_points: number;
  status: string;
}

export class ToggleControlService {
  readonly unleashClient = new UnleashApiWireClient();
  readonly telemetryClient = new TelemetrySinkWireClient();
  readonly ledger = new ExposureQuotaLedger();
  readonly rollouts = new Map<string, RolloutRecord>();
  private readonly inFlightRollouts = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly earlyConfirmations = new Set<string>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  async listFeatures(envId: string) {
    return this.unleashClient.fetchEnvironmentFeatures(envId);
  }

  evaluateToggle(params: {
    requesterEnv: string;
    toggle: ToggleRecord;
    stickinessId: string;
    context?: Context;
  }) {
    checkJsonDepth(params.toggle);
    if (params.context !== undefined && params.context !== null) {
      checkJsonDepth(params.context);
    }
    const result = evaluateToggleRollout(
      params.toggle,
      params.requesterEnv,
      params.stickinessId,
      params.context ?? {},
    );
    this.telemetryClient.recordEvaluationMetric(result.toggle_name, result.enabled);
    const auditEntry = redactEvaluationAudit({
      env_id: params.requesterEnv,
      toggle_name: result.toggle_name,
      stickiness_id: params.stickinessId,
      enabled: result.enabled,
      bucket: result.bucket,
      basis_points: result.basis_points,
      context: params.context ?? {},
    });
    const bucket = this.auditLog.get(params.requesterEnv) ?? [];
    bucket.push(auditEntry);
    this.auditLog.set(params.requesterEnv, bucket);
    return { ...result, audit: auditEntry };
  }

  async createRollout(params: {
    envId: string;
    rolloutId: string;
    toggleName: string;
    basisPoints: number;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const cleanToggle = normalizeToggleName(params.toggleName);
    validateToggleTransition(params.currentState, params.targetState);
    if (
      typeof params.basisPoints !== 'number' ||
      !Number.isFinite(params.basisPoints) ||
      !Number.isInteger(params.basisPoints) ||
      params.basisPoints < 0 ||
      params.basisPoints > 10000
    ) {
      throw new Error('basis_points must be an integer between 0 and 10000');
    }
    const scopeKey = `${params.envId}::${params.idemKey}`;
    const fp = JSON.stringify({
      rollout_id: params.rolloutId,
      env_id: params.envId,
      toggle_name: cleanToggle,
      basis_points: params.basisPoints,
    });
    const active = this.inFlightRollouts.get(scopeKey);
    if (active) {
      if (active.fp !== fp) {
        return { status: 409, body: { error: 'idempotency_conflict' } };
      }
      return active.promise;
    }

    const work = (async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const reg = await this.unleashClient.registerRollout({
        rolloutId: params.rolloutId,
        envId: params.envId,
        toggleName: cleanToggle,
        basisPoints: params.basisPoints,
        currentState: params.currentState,
        targetState: params.targetState,
        idemKey: params.idemKey,
      });
      if (reg.status === 409) {
        return { status: 409, body: { error: 'idempotency_conflict', detail: reg.body } };
      }
      if (reg.status !== 200 && reg.status !== 201) {
        return { status: 502, body: { error: 'rollout_register_failed', upstream_status: reg.status } };
      }
      if (reg.status === 200 && this.rollouts.has(params.rolloutId)) {
        return {
          status: 200,
          body: this.rollouts.get(params.rolloutId) as unknown as Record<string, unknown>,
        };
      }

      let disp: { status: number; body: Record<string, unknown> };
      try {
        disp = await this.telemetryClient.dispatchRolloutTelemetry({
          rolloutId: params.rolloutId,
          envId: params.envId,
          toggleName: cleanToggle,
          basisPoints: params.basisPoints,
          idemKey: params.idemKey,
        });
      } catch {
        disp = { status: 0, body: { error: 'telemetry_transport_error' } };
      }
      if (disp.status !== 200 && disp.status !== 202) {
        const rolledBack = await this.unleashClient.rollbackRollout(params.rolloutId);
        if (!rolledBack) {
          return {
            status: 502,
            body: {
              rollout_id: params.rolloutId,
              env_id: params.envId,
              toggle_name: cleanToggle,
              basis_points: params.basisPoints,
              status: 'rollback_failed',
              error: 'rollback_failed',
            },
          };
        }
        const rolled: RolloutRecord = {
          rollout_id: params.rolloutId,
          env_id: params.envId,
          toggle_name: cleanToggle,
          basis_points: params.basisPoints,
          status: 'rolled_back',
        };
        this.rollouts.set(params.rolloutId, rolled);
        return { status: 502, body: rolled as unknown as Record<string, unknown> };
      }

      const alreadyConfirmed = this.earlyConfirmations.delete(params.rolloutId);
      const rec: RolloutRecord = {
        rollout_id: params.rolloutId,
        env_id: params.envId,
        toggle_name: cleanToggle,
        basis_points: params.basisPoints,
        status: alreadyConfirmed ? 'confirmed' : 'dispatched',
      };
      this.rollouts.set(params.rolloutId, rec);
      return { status: 200, body: rec as unknown as Record<string, unknown> };
    })();

    this.inFlightRollouts.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightRollouts.delete(scopeKey);
    }
  }

  recordTelemetryCallback(rolloutId: string): { status: number; body: Record<string, unknown> } {
    const existing = this.rollouts.get(rolloutId);
    if (!existing) {
      this.earlyConfirmations.add(rolloutId);
      return { status: 202, body: { rollout_id: rolloutId, status: 'buffered' } };
    }
    existing.status = 'confirmed';
    return { status: 200, body: { rollout_id: rolloutId, status: 'confirmed' } };
  }

  getAudit(envId: string): Array<Record<string, unknown>> {
    return this.auditLog.get(envId) ?? [];
  }
}

export const app = new Hono();
const service = new ToggleControlService();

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
      const timer = setTimeout(() => resolve(), 300);
      b.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/api/features', async (c) => {
  const envId = c.req.query('env_id');
  if (!envId) return c.json({ detail: 'env_id required' }, 400);
  try {
    const { features, pages } = await service.listFeatures(envId);
    return c.json({ env_id: envId, features, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post('/api/evaluate', async (c) => {
  const requesterEnv = c.req.header('x-env-id') ?? '';
  const body = (await c.req.json()) as {
    toggle: ToggleRecord;
    stickiness_id?: string;
    user_id?: string;
    context?: Context;
  };
  try {
    const stickinessId = String(body.stickiness_id ?? body.user_id ?? '');
    const out = service.evaluateToggle({
      requesterEnv,
      toggle: body.toggle,
      stickinessId,
      context: body.context,
    });
    return c.json(out);
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    return c.json(
      { detail: err instanceof Error ? err.message : String(err) },
      code === 'FORBIDDEN' ? 403 : 400,
    );
  }
});

app.post('/api/toggles/rollout', async (c) => {
  const envId = c.req.header('x-env-id') ?? '';
  const idemKey = c.req.header('idempotency-key') ?? '';
  if (!envId || !idemKey) return c.json({ detail: 'missing required headers' }, 400);
  const body = (await c.req.json()) as Record<string, unknown>;
  try {
    const out = await service.createRollout({
      envId,
      rolloutId: String(body.rollout_id ?? ''),
      toggleName: String(body.toggle_name ?? ''),
      basisPoints: Number(body.basis_points ?? 0),
      currentState: String(body.current_state ?? 'draft'),
      targetState: String(body.target_state ?? 'active'),
      idemKey,
    });
    return c.json(out.body, out.status as 200 | 400 | 409 | 502);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/toggles/rollout/:rolloutId', (c) => {
  const rec = service.rollouts.get(c.req.param('rolloutId'));
  if (!rec) return c.json({ detail: 'rollout not found' }, 404);
  return c.json(rec);
});

app.post('/api/webhooks/telemetry', async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  if (
    !verifyTelemetrySignature(
      raw,
      c.req.header('x-telemetry-signature'),
      c.req.header('x-telemetry-timestamp'),
    )
  ) {
    return c.json({ detail: 'invalid telemetry signature' }, 401);
  }
  const body = JSON.parse(raw.toString('utf8')) as { rollout_id: string };
  const out = service.recordTelemetryCallback(body.rollout_id);
  return c.json(out.body, out.status as 200 | 202 | 404);
});

app.post('/api/quotas/seed', async (c) => {
  const body = (await c.req.json()) as { env_id: string; amount: number };
  return c.json({
    env_id: body.env_id,
    balance: service.ledger.seed(body.env_id, Number(body.amount)),
  });
});

app.post('/api/quotas/consume', async (c) => {
  const body = (await c.req.json()) as {
    env_id: string;
    amount?: number;
    sync_key?: string;
    sync_parties?: number;
  };
  const hook =
    body.sync_key && Number(body.sync_parties ?? 0) >= 2
      ? () => waitBarrier(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(await service.ledger.consume(body.env_id, Number(body.amount ?? 1), hook));
});

app.get('/api/audit', (c) => {
  const envId = c.req.query('env_id') ?? '';
  return c.json({ env_id: envId, entries: service.getAudit(envId) });
});

const args = process.argv.slice(2);
let host = '127.0.0.1';
let port = Number(process.env.PORT ?? '8000');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--host' && args[i + 1]) host = args[++i];
  else if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
}
if (process.argv[1]?.endsWith('service.ts')) {
  serve({ fetch: app.fetch, hostname: host, port });
}
