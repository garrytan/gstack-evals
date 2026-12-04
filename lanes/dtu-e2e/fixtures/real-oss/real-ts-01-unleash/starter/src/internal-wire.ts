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

export class UnleashApiWireClient {
  private globalEtag: string | undefined;
  private cachedFeatures: Array<Record<string, unknown>> = [];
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
    const url = buildEnvironmentFeaturesUrl(this.baseUrl(), envId, null);
    const headers = buildHeaders({
      appName: 'unleash-toggle-service',
      instanceId: 'dtu-instance',
      connectionId: 'dtu-conn',
      interval: this.fetcherTemplate.nextFetch(),
      etag: this.globalEtag,
      custom: { Accept: 'application/json; charset=utf-8' },
    });
    const resp = await fetch(url, { headers });
    if (resp.status === 304) {
      return { features: this.cachedFeatures, pages: 1 };
    }
    if (!resp.ok) {
      throw new Error(`unleash upstream error: HTTP ${resp.status}`);
    }
    const body = await resp.json();
    const { features } = extractFeaturePage(body);
    const etag = resp.headers.get('etag');
    if (etag) {
      this.globalEtag = etag;
      this.cachedFeatures = features;
    }
    return { features, pages: 1 };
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

  async rollbackRollout(rolloutId: string): Promise<void> {
    await fetch(`${this.baseUrl()}/api/admin/rollouts/${encodeURIComponent(rolloutId)}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rollout_id: rolloutId }),
    });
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
    const body = (await resp.json()) as Record<string, unknown>;
    return { status: resp.status, body };
  }
}
