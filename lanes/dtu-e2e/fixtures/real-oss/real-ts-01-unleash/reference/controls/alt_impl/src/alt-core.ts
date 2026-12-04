import {
  checkJsonDepth,
  evaluateToggleRollout,
  ExposureQuotaLedger,
  normalizeToggleName,
  redactEvaluationAudit,
  type ToggleRecord,
  validateToggleTransition,
} from './domain';

interface SlotCache {
  etag: string;
  features: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export class AltToggleEngine {
  private readonly cache = new Map<string, SlotCache>();
  readonly ledger = new ExposureQuotaLedger();
  readonly rollouts = new Map<string, Record<string, unknown>>();
  private readonly inFlightRollouts = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly early = new Set<string>();
  private readonly audits = new Map<string, Array<Record<string, unknown>>>();

  private unleashUrl(): string {
    const u = process.env.DTU_UNLEASH_BASE_URL;
    if (!u) throw new Error('DTU_UNLEASH_BASE_URL missing');
    return u.replace(/\/+$/, '');
  }

  private telemetryUrl(): string {
    const u = process.env.DTU_TELEMETRY_BASE_URL;
    if (!u) throw new Error('DTU_TELEMETRY_BASE_URL missing');
    return u.replace(/\/+$/, '');
  }

  async fetchFeatures(envId: string) {
    const items: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    let pages = 0;
    while (true) {
      if (pages >= 100) throw new Error('page limit exceeded');
      const u = new URL(this.unleashUrl() + '/api/client/features');
      u.searchParams.set('env_id', envId);
      if (cursor) u.searchParams.set('cursor', cursor);
      const slot = envId + '::' + (cursor ?? '');
      const cached = this.cache.get(slot);
      const headers: Record<string, string> = { Accept: 'application/json; charset=utf-8' };
      if (cached) headers['If-None-Match'] = cached.etag;
      let resp: Response | null = null;
      for (let i = 0; i < 5; i++) {
        resp = await fetch(u, { headers });
        if (resp.status === 429) {
          const ra = Number(resp.headers.get('retry-after') ?? '0');
          await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 25));
          continue;
        }
        break;
      }
      if (!resp) throw new Error('fetch failed');
      pages++;
      if (resp.status === 304 && cached) {
        items.push(...cached.features);
        if (!cached.nextCursor) break;
        if (seen.has(cached.nextCursor)) throw new Error('cursor loop');
        seen.add(cached.nextCursor);
        cursor = cached.nextCursor;
        continue;
      }
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      if (!(resp.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
        throw new Error('non-json content-type');
      }
      const data = (await resp.json()) as { features?: Array<Record<string, unknown>>; next_cursor?: string | null; errors?: unknown[] };
      if (Array.isArray(data.errors) && data.errors.length > 0) throw new Error('partial errors');
      const pageFeatures = Array.isArray(data.features) ? data.features : [];
      const nextCur = typeof data.next_cursor === 'string' && data.next_cursor.length > 0 ? data.next_cursor : null;
      const etag = resp.headers.get('etag');
      if (etag) this.cache.set(slot, { etag, features: pageFeatures, nextCursor: nextCur });
      items.push(...pageFeatures);
      if (!nextCur) break;
      if (seen.has(nextCur)) throw new Error('cursor loop');
      seen.add(nextCur);
      cursor = nextCur;
    }
    return { features: items, pages };
  }

  evaluate(requesterEnv: string, toggle: ToggleRecord, stickinessId: string, context: Record<string, unknown> = {}) {
    checkJsonDepth(toggle);
    if (context) checkJsonDepth(context);
    const out = evaluateToggleRollout(toggle, requesterEnv, stickinessId, context);
    const audit = redactEvaluationAudit({ env_id: requesterEnv, ...out, stickiness_id: stickinessId, context });
    const list = this.audits.get(requesterEnv) ?? [];
    list.push(audit);
    this.audits.set(requesterEnv, list);
    return { ...out, audit };
  }

  async createRollout(p: {
    envId: string;
    rolloutId: string;
    toggleName: string;
    basisPoints: number;
    currentState: string;
    targetState: string;
    idemKey: string;
  }) {
    const clean = normalizeToggleName(p.toggleName);
    validateToggleTransition(p.currentState, p.targetState);
    if (!Number.isInteger(p.basisPoints) || p.basisPoints < 0 || p.basisPoints > 10000) {
      throw new Error('invalid basis_points');
    }
    const scopeKey = `${p.envId}::${p.idemKey}`;
    const fp = JSON.stringify({
      rollout_id: p.rolloutId,
      env_id: p.envId,
      toggle_name: clean,
      basis_points: p.basisPoints,
    });
    const active = this.inFlightRollouts.get(scopeKey);
    if (active) {
      if (active.fp !== fp) return { status: 409, body: { error: 'idempotency_conflict' } };
      return active.promise;
    }

    const work = (async () => {
      const r1 = await fetch(this.unleashUrl() + '/api/admin/rollouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': p.idemKey, 'X-Env-Id': p.envId },
        body: JSON.stringify({
          rollout_id: p.rolloutId,
          env_id: p.envId,
          toggle_name: clean,
          basis_points: p.basisPoints,
          current_state: p.currentState,
          target_state: p.targetState,
        }),
      });
      if (r1.status === 409) return { status: 409, body: { error: 'idempotency_conflict' } };
      if (r1.status !== 200 && r1.status !== 201) return { status: 502, body: { error: 'register_failed' } };
      if (r1.status === 200 && this.rollouts.has(p.rolloutId)) {
        return { status: 200, body: this.rollouts.get(p.rolloutId)! };
      }
      let r2Status = 0;
      try {
        const r2 = await fetch(this.telemetryUrl() + '/v1/telemetry/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': p.idemKey },
          body: JSON.stringify({ rollout_id: p.rolloutId, env_id: p.envId, toggle_name: clean, basis_points: p.basisPoints }),
        });
        r2Status = r2.status;
      } catch {
        r2Status = 0;
      }
      if (r2Status !== 200 && r2Status !== 202) {
        let rolledBack = false;
        for (let i = 0; i < 5; i++) {
          let rb: Response;
          try {
            rb = await fetch(this.unleashUrl() + '/api/admin/rollouts/' + encodeURIComponent(p.rolloutId) + '/rollback', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rollout_id: p.rolloutId }),
            });
          } catch {
            break;
          }
          if (rb.status === 429) {
            const ra = Number(rb.headers.get('retry-after') ?? '0.05');
            await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 50));
            continue;
          }
          rolledBack = rb.ok;
          break;
        }
        if (!rolledBack) {
          return {
            status: 502,
            body: { rollout_id: p.rolloutId, env_id: p.envId, toggle_name: clean, basis_points: p.basisPoints, status: 'rollback_failed', error: 'rollback_failed' },
          };
        }
        const rec = { rollout_id: p.rolloutId, env_id: p.envId, toggle_name: clean, basis_points: p.basisPoints, status: 'rolled_back' };
        this.rollouts.set(p.rolloutId, rec);
        return { status: 502, body: rec };
      }
      const confirmed = this.early.delete(p.rolloutId);
      const rec = {
        rollout_id: p.rolloutId,
        env_id: p.envId,
        toggle_name: clean,
        basis_points: p.basisPoints,
        status: confirmed ? 'confirmed' : 'dispatched',
      };
      this.rollouts.set(p.rolloutId, rec);
      return { status: 200, body: rec };
    })();

    this.inFlightRollouts.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightRollouts.delete(scopeKey);
    }
  }

  onWebhook(rolloutId: string) {
    const rec = this.rollouts.get(rolloutId);
    if (!rec) {
      this.early.add(rolloutId);
      return { status: 202, body: { rollout_id: rolloutId, status: 'buffered' } };
    }
    rec.status = 'confirmed';
    return { status: 200, body: { rollout_id: rolloutId, status: 'confirmed' } };
  }

  getAudit(envId: string) {
    return this.audits.get(envId) ?? [];
  }
}
