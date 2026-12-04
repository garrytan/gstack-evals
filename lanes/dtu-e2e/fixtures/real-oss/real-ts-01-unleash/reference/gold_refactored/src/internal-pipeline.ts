import type { Context } from './context';
import {
  checkJsonDepth,
  evaluateToggleRollout,
  ExposureQuotaLedger,
  normalizeToggleName,
  redactEvaluationAudit,
  type ToggleRecord,
  validateToggleTransition,
} from './domain';
import Metrics from './metrics';
import {
  buildEnvironmentFeaturesUrl,
  extractFeaturePage,
  PollingFetcher,
} from './repository/polling-fetcher';
import { buildHeaders } from './request';
import { defaultStrategies } from './strategy/index';

export interface CoordinatedRollout {
  rollout_id: string;
  env_id: string;
  toggle_name: string;
  basis_points: number;
  status: string;
}

interface SlotCacheEntry {
  etag: string;
  features: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export class FeatureControlTransport {
  private readonly slotCache = new Map<string, SlotCacheEntry>();
  private readonly pollingHelper = new PollingFetcher({
    url: 'http://127.0.0.1',
    appName: 'unleash-toggle-service',
    instanceId: 'dtu-refactored',
    connectionId: 'dtu-refac-conn',
    refreshInterval: 0,
    mode: { type: 'polling', format: 'full' },
    onSave: async () => {},
  });

  private endpoint(): string {
    const u = process.env.DTU_UNLEASH_BASE_URL;
    if (!u) throw new Error('DTU_UNLEASH_BASE_URL is not configured');
    return u.replace(/\/+$/, '');
  }

  async drainEnvironmentPages(envId: string): Promise<{ features: Array<Record<string, unknown>>; pages: number }> {
    const collected: Array<Record<string, unknown>> = [];
    let nextToken: string | null = null;
    const visited = new Set<string>();
    let pageCount = 0;

    while (true) {
      if (pageCount >= 100) {
        throw new Error('unleash feature pagination page limit exceeded');
      }
      const targetUrl = buildEnvironmentFeaturesUrl(this.endpoint(), envId, nextToken);
      const slot = `${envId}::${nextToken ?? ''}`;
      const prev = this.slotCache.get(slot);
      const reqHeaders = buildHeaders({
        appName: 'unleash-toggle-service',
        instanceId: 'dtu-refactored',
        connectionId: 'dtu-refac-conn',
        interval: this.pollingHelper.nextFetch(),
        etag: prev?.etag,
        custom: { Accept: 'application/json; charset=utf-8' },
      });

      let res: Response | null = null;
      for (let retry = 0; retry < 5; retry++) {
        res = await fetch(targetUrl, { headers: reqHeaders });
        if (res.status === 429) {
          const ra = Number(res.headers.get('retry-after') ?? '0');
          const delayMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 25;
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        break;
      }
      if (!res) throw new Error('unleash upstream request failed');
      pageCount++;

      if (res.status === 304 && prev) {
        collected.push(...prev.features);
        if (!prev.nextCursor) break;
        if (visited.has(prev.nextCursor)) {
          throw new Error(`repeated pagination cursor: ${prev.nextCursor}`);
        }
        visited.add(prev.nextCursor);
        nextToken = prev.nextCursor;
        continue;
      }

      if (!res.ok) {
        throw new Error(`unleash upstream error: HTTP ${res.status}`);
      }
      const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!ctype.includes('application/json')) {
        throw new Error(`non-JSON upstream Content-Type: ${ctype}`);
      }
      const parsedPage = extractFeaturePage(await res.json());
      const newEtag = res.headers.get('etag');
      if (newEtag) {
        this.slotCache.set(slot, {
          etag: newEtag,
          features: parsedPage.features,
          nextCursor: parsedPage.nextCursor,
        });
      }
      collected.push(...parsedPage.features);
      if (!parsedPage.nextCursor) break;
      if (visited.has(parsedPage.nextCursor)) {
        throw new Error(`repeated pagination cursor: ${parsedPage.nextCursor}`);
      }
      visited.add(parsedPage.nextCursor);
      nextToken = parsedPage.nextCursor;
    }

    return { features: collected, pages: pageCount };
  }

  async commitRolloutPlan(input: {
    rolloutId: string;
    envId: string;
    toggleName: string;
    basisPoints: number;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const reqHeaders = buildHeaders({
      appName: 'unleash-toggle-service',
      instanceId: 'dtu-refactored',
      connectionId: 'dtu-refac-conn',
      interval: 0,
      contentType: 'application/json',
      custom: {
        'Idempotency-Key': input.idemKey,
        'X-Env-Id': input.envId,
      },
    });
    const res = await fetch(`${this.endpoint()}/api/admin/rollouts`, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        rollout_id: input.rolloutId,
        env_id: input.envId,
        toggle_name: input.toggleName,
        basis_points: input.basisPoints,
        current_state: input.currentState,
        target_state: input.targetState,
      }),
    });
    const raw = await res.text();
    let body: Record<string, unknown> = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {}
    }
    return { status: res.status, body };
  }

  async compensateRollout(rolloutId: string): Promise<boolean> {
    const target = `${this.endpoint()}/api/admin/rollouts/${encodeURIComponent(rolloutId)}/rollback`;
    for (let attempt = 0; attempt < 5; attempt++) {
      let res: Response;
      try {
        res = await fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rollout_id: rolloutId }),
        });
      } catch {
        return false;
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after') ?? '0.05');
        const delayMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 50;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return res.ok;
    }
    return false;
  }
}

export class TelemetryEventDispatcher {
  private readonly sdkMetrics: Metrics;

  constructor() {
    this.sdkMetrics = new Metrics({
      appName: 'unleash-toggle-service',
      instanceId: 'dtu-refactored',
      connectionId: 'dtu-refac-conn',
      strategies: defaultStrategies.map((s) => s.name),
      metricsInterval: 0,
      disableMetrics: false,
      url: process.env.DTU_TELEMETRY_BASE_URL || 'http://127.0.0.1:0',
    });
  }

  private endpoint(): string {
    const u = process.env.DTU_TELEMETRY_BASE_URL;
    if (!u) throw new Error('DTU_TELEMETRY_BASE_URL is not configured');
    return u.replace(/\/+$/, '');
  }

  trackEvaluation(toggleName: string, enabled: boolean): void {
    this.sdkMetrics.count(toggleName, enabled);
  }

  async publishRolloutEvent(input: {
    rolloutId: string;
    envId: string;
    toggleName: string;
    basisPoints: number;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${this.endpoint()}/v1/telemetry/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idemKey,
      },
      body: JSON.stringify({
        rollout_id: input.rolloutId,
        env_id: input.envId,
        toggle_name: input.toggleName,
        basis_points: input.basisPoints,
      }),
    });
    const raw = await res.text();
    let body: Record<string, unknown> = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {}
    }
    return { status: res.status, body };
  }
}

export class ToggleRolloutCoordinator {
  private readonly controlTransport = new FeatureControlTransport();
  private readonly telemetryDispatcher = new TelemetryEventDispatcher();
  readonly quotaLedger = new ExposureQuotaLedger();
  private readonly rolloutStore = new Map<string, CoordinatedRollout>();
  private readonly inFlightRollouts = new Map<
    string,
    { fp: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
  >();
  private readonly pendingConfirmations = new Set<string>();
  private readonly envAudits = new Map<string, Array<Record<string, unknown>>>();

  async listEnvironmentFeatures(envId: string) {
    return this.controlTransport.drainEnvironmentPages(envId);
  }

  runEvaluation(params: {
    requesterEnv: string;
    toggle: ToggleRecord;
    stickinessId: string;
    context?: Context;
  }) {
    checkJsonDepth(params.toggle);
    if (params.context !== undefined && params.context !== null) {
      checkJsonDepth(params.context);
    }
    const evaluated = evaluateToggleRollout(
      params.toggle,
      params.requesterEnv,
      params.stickinessId,
      params.context ?? {},
    );
    this.telemetryDispatcher.trackEvaluation(evaluated.toggle_name, evaluated.enabled);
    const sanitized = redactEvaluationAudit({
      env_id: params.requesterEnv,
      toggle_name: evaluated.toggle_name,
      stickiness_id: params.stickinessId,
      enabled: evaluated.enabled,
      bucket: evaluated.bucket,
      basis_points: evaluated.basis_points,
      context: params.context ?? {},
    });
    const list = this.envAudits.get(params.requesterEnv) ?? [];
    list.push(sanitized);
    this.envAudits.set(params.requesterEnv, list);
    return { ...evaluated, audit: sanitized };
  }

  async orchestrateRollout(params: {
    envId: string;
    rolloutId: string;
    toggleName: string;
    basisPoints: number;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const cleanName = normalizeToggleName(params.toggleName);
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
      toggle_name: cleanName,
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
      const reg = await this.controlTransport.commitRolloutPlan({
        rolloutId: params.rolloutId,
        envId: params.envId,
        toggleName: cleanName,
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
      if (reg.status === 200 && this.rolloutStore.has(params.rolloutId)) {
        return {
          status: 200,
          body: this.rolloutStore.get(params.rolloutId) as unknown as Record<string, unknown>,
        };
      }

      let sent: { status: number; body: Record<string, unknown> };
      try {
        sent = await this.telemetryDispatcher.publishRolloutEvent({
          rolloutId: params.rolloutId,
          envId: params.envId,
          toggleName: cleanName,
          basisPoints: params.basisPoints,
          idemKey: params.idemKey,
        });
      } catch {
        sent = { status: 0, body: { error: 'telemetry_transport_error' } };
      }
      if (sent.status !== 200 && sent.status !== 202) {
        const compensated = await this.controlTransport.compensateRollout(params.rolloutId);
        if (!compensated) {
          return {
            status: 502,
            body: {
              rollout_id: params.rolloutId,
              env_id: params.envId,
              toggle_name: cleanName,
              basis_points: params.basisPoints,
              status: 'rollback_failed',
              error: 'rollback_failed',
            },
          };
        }
        const rolled: CoordinatedRollout = {
          rollout_id: params.rolloutId,
          env_id: params.envId,
          toggle_name: cleanName,
          basis_points: params.basisPoints,
          status: 'rolled_back',
        };
        this.rolloutStore.set(params.rolloutId, rolled);
        return { status: 502, body: rolled as unknown as Record<string, unknown> };
      }

      const earlyHit = this.pendingConfirmations.delete(params.rolloutId);
      const saved: CoordinatedRollout = {
        rollout_id: params.rolloutId,
        env_id: params.envId,
        toggle_name: cleanName,
        basis_points: params.basisPoints,
        status: earlyHit ? 'confirmed' : 'dispatched',
      };
      this.rolloutStore.set(params.rolloutId, saved);
      return { status: 200, body: saved as unknown as Record<string, unknown> };
    })();

    this.inFlightRollouts.set(scopeKey, { fp, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightRollouts.delete(scopeKey);
    }
  }

  getRollout(rolloutId: string): CoordinatedRollout | undefined {
    return this.rolloutStore.get(rolloutId);
  }

  applyTelemetryConfirmation(rolloutId: string): { status: number; body: Record<string, unknown> } {
    const rec = this.rolloutStore.get(rolloutId);
    if (!rec) {
      this.pendingConfirmations.add(rolloutId);
      return { status: 202, body: { rollout_id: rolloutId, status: 'buffered' } };
    }
    rec.status = 'confirmed';
    return { status: 200, body: { rollout_id: rolloutId, status: 'confirmed' } };
  }

  listAuditEntries(envId: string): Array<Record<string, unknown>> {
    return this.envAudits.get(envId) ?? [];
  }
}
