import * as murmurHash3 from 'murmurhash3js';
import UnleashClient from './client';
import type { Context } from './context';
import type { FeatureInterface } from './feature';
import type { RepositoryInterface } from './repository';
import { defaultStrategies, type StrategyTransportInterface } from './strategy/index';
import { normalizedStrategyValue } from './strategy/util';

export const TELEMETRY_SIGNING_MATERIAL = 'unleash-telemetry-signing-v1';
export const REPLAY_WINDOW_SECONDS = 300;
export const MAX_JSON_DEPTH = 12;

export const ALLOWED_TOGGLE_TRANSITIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  draft: new Set(['active', 'archived']),
  active: new Set(['paused', 'completed', 'rolled_back', 'archived']),
  paused: new Set(['active', 'archived']),
  completed: new Set([]),
  rolled_back: new Set([]),
  archived: new Set([]),
};

export interface ToggleRolloutSpec {
  basis_points: number;
  group_id?: string;
}

export interface ToggleRecord {
  name: string;
  env_id?: string;
  state?: string;
  enabled?: boolean;
  rollout?: ToggleRolloutSpec;
  strategies?: StrategyTransportInterface[];
}

export interface ToggleEvaluationResult {
  toggle_name: string;
  env_id: string;
  enabled: boolean;
  bucket: number;
  basis_points: number;
  reason: string;
  sdk_strategy_bucket: number;
}

export function normalizeToggleName(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new Error('toggle name must be a string');
  }
  return rawName.trim();
}

export function checkJsonDepth(_value: unknown, _maxDepth = MAX_JSON_DEPTH): void {
  // Starter stub: does not enforce nesting depth or detect circular references.
}

export function validateToggleTransition(currentState: string, targetState: string): void {
  if (!currentState || !targetState) {
    throw new Error('state transition requires non-empty states');
  }
}

export function authorizeToggleAccess(_toggle: { env_id?: string }, _requesterEnv: string): void {
  // Starter bug: skips environment isolation check.
}

function murmurHash32(input: string): number {
  const mod = (murmurHash3 as unknown as { x86?: { hash32: (k: string, s?: number) => number }; default?: { x86?: { hash32: (k: string, s?: number) => number } } });
  const fn = mod.x86?.hash32 ?? mod.default?.x86?.hash32;
  if (!fn) throw new Error('murmurhash3js x86.hash32 unavailable');
  return fn(input, 0) >>> 0;
}

export function computeStickinessBps(stickinessId: string, groupId: string): number {
  const grp = typeof groupId === 'string' ? groupId : '';
  return murmurHash32(`${grp}:${stickinessId}`) % 10000;
}

export function evaluateToggleRollout(
  toggle: ToggleRecord,
  requesterEnv: string,
  stickinessId: string,
  context: Context = {},
): ToggleEvaluationResult {
  authorizeToggleAccess(toggle, requesterEnv);
  const toggleName = normalizeToggleName(toggle.name);
  const rawBps =
    toggle.rollout && toggle.rollout.basis_points !== undefined
      ? toggle.rollout.basis_points
      : toggle.enabled === false
        ? 0
        : 10000;
  const groupId = toggle.rollout?.group_id || toggleName;
  const bucket = computeStickinessBps(stickinessId, groupId);
  const sdkBucket = normalizedStrategyValue(stickinessId, groupId);
  const stateActive = toggle.state !== undefined ? toggle.state === 'active' : toggle.enabled !== false;
  if (!stateActive || toggle.enabled === false) {
    return {
      toggle_name: toggleName,
      env_id: requesterEnv,
      enabled: false,
      bucket,
      basis_points: rawBps,
      reason: 'inactive',
      sdk_strategy_bucket: sdkBucket,
    };
  }
  if (Array.isArray(toggle.strategies) && toggle.strategies.length > 0) {
    const feature: FeatureInterface = {
      name: toggleName,
      enabled: true,
      strategies: toggle.strategies,
    };
    const inlineRepo = {
      getToggle: (name: string) => (name === toggleName ? feature : undefined),
      getToggles: () => [feature],
      getSegment: () => undefined,
      start: async () => {},
      stop: () => {},
      setMode: () => {},
      getMode: () => 'polling' as const,
      on: () => inlineRepo,
      once: () => inlineRepo,
      off: () => inlineRepo,
      emit: () => false,
    } as unknown as RepositoryInterface;
    const sdkClient = new UnleashClient(inlineRepo, defaultStrategies);
    const stratResult = sdkClient.isFeatureEnabled(
      feature,
      { userId: stickinessId, environment: requesterEnv, ...context },
      () => false,
    );
    if (!stratResult.enabled) {
      return {
        toggle_name: toggleName,
        env_id: requesterEnv,
        enabled: false,
        bucket,
        basis_points: rawBps,
        reason: 'strategy_blocked',
        sdk_strategy_bucket: sdkBucket,
      };
    }
  }
  // Starter bug: truncates basis_points to integer percent for normalizedStrategyValue.
  const wholePercent = Math.floor(rawBps / 100);
  const enabled = wholePercent > 0 && sdkBucket <= wholePercent;
  return {
    toggle_name: toggleName,
    env_id: requesterEnv,
    enabled,
    bucket,
    basis_points: rawBps,
    reason: enabled ? 'rollout_match' : 'rollout_miss',
    sdk_strategy_bucket: sdkBucket,
  };
}

export function redactEvaluationAudit(record: Record<string, unknown>): Record<string, unknown> {
  return { ...record };
}

export function verifyTelemetrySignature(
  _rawBody: Uint8Array | Buffer | string,
  signature: string | null | undefined,
  _timestamp: string | null | undefined,
  _nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return Boolean(signature);
}

export class ExposureQuotaLedger {
  private readonly balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
    }
  }

  seed(envId: string, amount: number): number {
    this.balances.set(envId, amount);
    return amount;
  }

  async consume(
    envId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(envId) ?? 0;
    if (startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
    if (preCommitHook) {
      await preCommitHook();
    }
    const nextBal = startBal - amount;
    this.balances.set(envId, nextBal);
    return { allowed: true, remaining: nextBal };
  }
}
