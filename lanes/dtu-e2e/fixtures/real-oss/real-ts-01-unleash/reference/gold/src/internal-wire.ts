import Metrics from './metrics';
import {
  buildEnvironmentFeaturesUrl,
  extractFeaturePage,
  PollingFetcher,
} from './repository/polling-fetcher';
import { buildHeaders } from './request';
import { defaultStrategies } from './strategy/index';

export interface FeatureListResult {
  features: Array<Record<string, unknown>>;
  pages: number;
}

interface EtagSlotCacheEntry {
  etag: string;
  features: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export class UnleashApiWireClient {
  private readonly etagCache = new Map<string, EtagSlotCacheEntry>();
  private readonly fetcherTemplate = new PollingFetcher({
    url: 'http://127.0.0.1',
    appName: 'unleash-toggle-service',
    instanceId: 'dtu-instance',
    connectionId: 'dtu-conn',
    refreshInterval: 0,
    mode: { type: 'polling', format: 'full' },
    onSave: async () => {},
  });

  private baseUrl(): string {
    const url = process.env.DTU_UNLEASH_BASE_URL;
    if (!url) throw new Error('DTU_UNLEASH_BASE_URL is not configured');
    return url.replace(/\/+$/, '');
  }

  async fetchEnvironmentFeatures(envId: string): Promise<FeatureListResult> {
    const all: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let pages = 0;
    const maxPages = 100;

    while (true) {
      if (pages >= maxPages) {
        throw new Error('unleash feature pagination page limit exceeded');
      }
      const url = buildEnvironmentFeaturesUrl(this.baseUrl(), envId, cursor);
      const cacheKey = `${envId}::${cursor ?? ''}`;
      const cached = this.etagCache.get(cacheKey);
      const headers = buildHeaders({
        appName: 'unleash-toggle-service',
        instanceId: 'dtu-instance',
        connectionId: 'dtu-conn',
        interval: this.fetcherTemplate.nextFetch(),
        etag: cached?.etag,
        custom: { Accept: 'application/json; charset=utf-8' },
      });

      let resp: Response | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        resp = await fetch(url, { headers });
        if (resp.status === 429) {
          const ra = Number(resp.headers.get('retry-after') ?? '0');
          const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 25;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        break;
      }
      if (!resp) throw new Error('unleash upstream request failed');
      pages++;

      if (resp.status === 304 && cached) {
        all.push(...cached.features);
        const nextCursor = cached.nextCursor;
        if (!nextCursor) break;
        if (seenCursors.has(nextCursor)) {
          throw new Error(`unleash repeated pagination cursor: ${nextCursor}`);
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        continue;
      }

      if (!resp.ok) {
        throw new Error(`unleash upstream error: HTTP ${resp.status}`);
      }
      const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
      if (!ct.includes('application/json')) {
        throw new Error(`unleash upstream returned non-JSON Content-Type: ${ct}`);
      }
      const body = await resp.json();
      const { features, nextCursor } = extractFeaturePage(body);
      const etag = resp.headers.get('etag');
      if (etag) {
        this.etagCache.set(cacheKey, { etag, features, nextCursor });
      }
      all.push(...features);
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        throw new Error(`unleash repeated pagination cursor: ${nextCursor}`);
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { features: all, pages };
  }

  async registerRollout(params: {
    rolloutId: string;
    envId: string;
    toggleName: string;
    basisPoints: number;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers = buildHeaders({
      appName: 'unleash-toggle-service',
      instanceId: 'dtu-instance',
      connectionId: 'dtu-conn',
      interval: 0,
      contentType: 'application/json',
      custom: {
        'Idempotency-Key': params.idemKey,
        'X-Env-Id': params.envId,
      },
    });
    const resp = await fetch(`${this.baseUrl()}/api/admin/rollouts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        rollout_id: params.rolloutId,
        env_id: params.envId,
        toggle_name: params.toggleName,
        basis_points: params.basisPoints,
        current_state: params.currentState,
        target_state: params.targetState,
      }),
    });
    const text = await resp.text();
    let body: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {}
    }
    return { status: resp.status, body };
  }

  async rollbackRollout(rolloutId: string): Promise<boolean> {
    const url = `${this.baseUrl()}/api/admin/rollouts/${encodeURIComponent(rolloutId)}/rollback`;
    for (let attempt = 0; attempt < 5; attempt++) {
      let resp: Response;
      try {
        resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rollout_id: rolloutId }),
        });
      } catch {
        return false;
      }
      if (resp.status === 429) {
        const ra = Number(resp.headers.get('retry-after') ?? '0.05');
        const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1500) : 50;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return resp.ok;
    }
    return false;
  }
}

export class TelemetrySinkWireClient {
  private readonly metrics: Metrics;

  constructor() {
    this.metrics = new Metrics({
      appName: 'unleash-toggle-service',
      instanceId: 'dtu-instance',
      connectionId: 'dtu-conn',
      strategies: defaultStrategies.map((s) => s.name),
      metricsInterval: 0,
      disableMetrics: false,
      url: process.env.DTU_TELEMETRY_BASE_URL || 'http://127.0.0.1:0',
    });
  }

  private baseUrl(): string {
    const url = process.env.DTU_TELEMETRY_BASE_URL;
    if (!url) throw new Error('DTU_TELEMETRY_BASE_URL is not configured');
    return url.replace(/\/+$/, '');
  }

  recordEvaluationMetric(toggleName: string, enabled: boolean): void {
    this.metrics.count(toggleName, enabled);
  }

  async dispatchRolloutTelemetry(params: {
    rolloutId: string;
    envId: string;
    toggleName: string;
    basisPoints: number;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(`${this.baseUrl()}/v1/telemetry/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': params.idemKey,
      },
      body: JSON.stringify({
        rollout_id: params.rolloutId,
        env_id: params.envId,
        toggle_name: params.toggleName,
        basis_points: params.basisPoints,
      }),
    });
    const text = await resp.text();
    let body: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {}
    }
    return { status: resp.status, body };
  }
}
