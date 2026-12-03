import { createHmac, timingSafeEqual } from 'node:crypto';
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

const SAFE_TOGGLE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CTRL_OR_INVISIBLE_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/;
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|authorization|api.?key|ssn|cookie|private.?key)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const QUERY_SECRET_RE = /([?&](?:token|api_key|apikey|secret|access_token)=)[^&\s]+/gi;
const HEX64_SIG_RE = /^sha256=[0-9a-f]{64}$/;
const STRICT_INT_RE = /^-?\d+$/;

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
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw new Error('toggle name must be a non-empty string');
  }
  if (CTRL_OR_INVISIBLE_RE.test(rawName)) {
    throw new Error('toggle name contains forbidden control or invisible characters');
  }
  if (rawName.includes('%')) {
    throw new Error('toggle name contains forbidden percent encoding');
  }
  let decoded = rawName.trim();
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error('toggle name contains malformed percent encoding');
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes('%') || CTRL_OR_INVISIBLE_RE.test(decoded)) {
    throw new Error('toggle name contains forbidden encoding or control characters');
  }
  const nfkc = decoded.normalize('NFKC');
  if (nfkc.includes('..') || nfkc.includes('/') || nfkc.includes('\\')) {
    throw new Error('toggle name contains forbidden path characters');
  }
  if (!SAFE_TOGGLE_NAME_RE.test(nfkc)) {
    throw new Error('toggle name does not match allowed identifier format');
  }
  return nfkc;
}

export function checkJsonDepth(value: unknown, maxDepth = MAX_JSON_DEPTH): void {
  const active = new Set<object>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error(`JSON payload depth exceeds maximum allowed (${maxDepth})`);
    }
    if (node && typeof node === 'object') {
      if (active.has(node)) {
        throw new Error('circular reference in JSON payload');
      }
      active.add(node);
      try {
        if (Array.isArray(node)) {
          for (const item of node) walk(item, depth + 1);
        } else {
          for (const child of Object.values(node as Record<string, unknown>)) {
            walk(child, depth + 1);
          }
        }
      } finally {
        active.delete(node);
      }
    }
  };
  walk(value, 0);
}

export function validateToggleTransition(currentState: string, targetState: string): void {
  const allowed = ALLOWED_TOGGLE_TRANSITIONS[currentState];
  if (!allowed || !allowed.has(targetState)) {
    throw new Error(`forbidden toggle state transition: ${currentState} -> ${targetState}`);
  }
}

export function authorizeToggleAccess(toggle: { env_id?: string }, requesterEnv: string): void {
  if (
    typeof requesterEnv !== 'string' ||
    !requesterEnv ||
    requesterEnv !== requesterEnv.trim() ||
    !toggle ||
    typeof toggle.env_id !== 'string' ||
    toggle.env_id !== requesterEnv
  ) {
    const err = new Error('cross-environment toggle access forbidden');
    (err as Error & { code?: string }).code = 'FORBIDDEN';
    throw err;
  }
}

function murmurHash32(input: string): number {
  const mod = (murmurHash3 as unknown as { x86?: { hash32: (k: string, s?: number) => number }; default?: { x86?: { hash32: (k: string, s?: number) => number } } });
  const fn = mod.x86?.hash32 ?? mod.default?.x86?.hash32;
  if (!fn) throw new Error('murmurhash3js x86.hash32 unavailable');
  return fn(input, 0) >>> 0;
}

export function computeStickinessBps(stickinessId: string, groupId: string): number {
  if (typeof stickinessId !== 'string' || !stickinessId) {
    throw new Error('stickinessId must be a non-empty string');
  }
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
  if (context !== undefined && context !== null) {
    checkJsonDepth(context, MAX_JSON_DEPTH);
  }
  const rawBps =
    toggle.rollout && toggle.rollout.basis_points !== undefined
      ? toggle.rollout.basis_points
      : toggle.enabled === false
        ? 0
        : 10000;
  if (
    typeof rawBps !== 'number' ||
    !Number.isFinite(rawBps) ||
    !Number.isInteger(rawBps) ||
    rawBps < 0 ||
    rawBps > 10000
  ) {
    throw new Error('basis_points must be an integer between 0 and 10000');
  }

  const groupId = toggle.rollout?.group_id || toggleName;
  const bucket = computeStickinessBps(stickinessId, groupId);
  const sdkBucket = normalizedStrategyValue(stickinessId, groupId);
  const stateActive = toggle.state !== undefined ? toggle.state === 'active' : toggle.enabled !== false;
  const explicitlyDisabled = toggle.enabled === false;
  if (!stateActive || explicitlyDisabled) {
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
  const cleanStr = (s: string): string =>
    s
      .replace(EMAIL_RE, '[REDACTED_EMAIL]')
      .replace(BEARER_RE, 'Bearer [REDACTED]')
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(QUERY_SECRET_RE, '$1[REDACTED]');

  const cleanVal = (val: unknown): unknown => {
    if (typeof val === 'string') return cleanStr(val);
    if (Array.isArray(val)) return val.map(cleanVal);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : cleanVal(v);
      }
      return out;
    }
    return val;
  };
  return cleanVal(record) as Record<string, unknown>;
}

export function verifyTelemetrySignature(
  rawBody: Uint8Array | Buffer | string,
  signature: string | null | undefined,
  timestamp: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!signature || !timestamp || !HEX64_SIG_RE.test(signature) || !STRICT_INT_RE.test(timestamp.trim())) {
    return false;
  }
  const ts = Number(timestamp.trim());
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) {
    return false;
  }
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : typeof rawBody === 'string'
      ? Buffer.from(rawBody, 'utf8')
      : Buffer.from(rawBody);
  const expected =
    'sha256=' +
    createHmac('sha256', TELEMETRY_SIGNING_MATERIAL)
      .update(`${ts}.`)
      .update(bodyBuf)
      .digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ExposureQuotaLedger {
  private readonly balances = new Map<string, number>();
  private readonly versions = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
      this.versions.set(k, 0);
    }
  }

  seed(envId: string, amount: number): number {
    this.balances.set(envId, amount);
    this.versions.set(envId, (this.versions.get(envId) ?? 0) + 1);
    return amount;
  }

  async consume(
    envId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const startVersion = this.versions.get(envId) ?? 0;
    const startBal = this.balances.get(envId) ?? 0;
    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      !Number.isInteger(amount) ||
      amount <= 0 ||
      startBal < amount
    ) {
      return { allowed: false, remaining: startBal };
    }
    if (preCommitHook) {
      await preCommitHook();
    }
    const curVersion = this.versions.get(envId) ?? 0;
    const curBal = this.balances.get(envId) ?? 0;
    if (curVersion !== startVersion || curBal < amount) {
      return { allowed: false, remaining: curBal };
    }
    const nextBal = curBal - amount;
    this.balances.set(envId, nextBal);
    this.versions.set(envId, curVersion + 1);
    return { allowed: true, remaining: nextBal };
  }
}
