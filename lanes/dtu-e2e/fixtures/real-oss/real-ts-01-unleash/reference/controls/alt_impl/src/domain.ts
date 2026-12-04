import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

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

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CTRL_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/;
const SECRET_KEY_RE = /(?:token|secret|password|passwd|authorization|api.?key|ssn|cookie|private.?key)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const QUERY_RE = /([?&](?:token|api_key|apikey|secret|access_token)=)[^&\s]+/gi;

export interface StrategyConfig {
  name: string;
  parameters?: Record<string, string>;
}

export interface ToggleRecord {
  name: string;
  env_id?: string;
  state?: string;
  enabled?: boolean;
  rollout?: { basis_points: number; group_id?: string };
  strategies?: StrategyConfig[];
}

export function normalizeToggleName(rawName: string): string {
  if (typeof rawName !== 'string' || !rawName.trim()) throw new Error('empty toggle name');
  if (CTRL_RE.test(rawName)) throw new Error('control character in toggle name');
  if (rawName.includes('%')) throw new Error('forbidden percent encoding');
  let cur = rawName.trim();
  for (let i = 0; i < 3; i++) {
    let next: string;
    try { next = decodeURIComponent(cur); } catch { throw new Error('bad percent encoding'); }
    if (next === cur) break;
    cur = next;
  }
  if (cur.includes('%') || CTRL_RE.test(cur)) throw new Error('forbidden encoding');
  const norm = cur.normalize('NFKC');
  if (norm.includes('..') || norm.includes('/') || norm.includes('\\') || !NAME_RE.test(norm)) {
    throw new Error('invalid toggle name');
  }
  return norm;
}

export function checkJsonDepth(value: unknown, maxDepth = MAX_JSON_DEPTH): void {
  const seen = new Set<object>();
  const visit = (v: unknown, d: number): void => {
    if (d > maxDepth) throw new Error('max depth exceeded');
    if (v && typeof v === 'object') {
      if (seen.has(v)) throw new Error('cycle detected');
      seen.add(v);
      try {
        const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
        for (const ch of children) visit(ch, d + 1);
      } finally {
        seen.delete(v);
      }
    }
  };
  visit(value, 0);
}

export function validateToggleTransition(currentState: string, targetState: string): void {
  const set = ALLOWED_TOGGLE_TRANSITIONS[currentState];
  if (!set || !set.has(targetState)) throw new Error('disallowed transition');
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
    const e = new Error('forbidden env access');
    (e as Error & { code?: string }).code = 'FORBIDDEN';
    throw e;
  }
}

export function computeStickinessBps(stickinessId: string, groupId: string): number {
  if (typeof stickinessId !== 'string' || !stickinessId) throw new Error('stickinessId required');
  const digest = createHash('sha256').update(`${groupId ?? ''}:${stickinessId}`).digest();
  return digest.readUInt32BE(0) % 10000;
}

export function evaluateToggleRollout(
  toggle: ToggleRecord,
  requesterEnv: string,
  stickinessId: string,
  context: Record<string, unknown> = {},
) {
  authorizeToggleAccess(toggle, requesterEnv);
  const name = normalizeToggleName(toggle.name);
  if (context !== undefined && context !== null) checkJsonDepth(context, MAX_JSON_DEPTH);
  const bps = toggle.rollout?.basis_points ?? (toggle.enabled === false ? 0 : 10000);
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10000) {
    throw new Error('invalid basis_points');
  }
  const bucket = computeStickinessBps(stickinessId, toggle.rollout?.group_id || name);
  const active = (toggle.state !== undefined ? toggle.state === 'active' : toggle.enabled !== false) && toggle.enabled !== false;
  if (!active) {
    return { toggle_name: name, env_id: requesterEnv, enabled: false, bucket, basis_points: bps, reason: 'inactive' };
  }
  if (Array.isArray(toggle.strategies) && toggle.strategies.length > 0) {
    const userId = String(context.userId ?? stickinessId);
    const stratMatched = toggle.strategies.some((s) => {
      if (!s || typeof s.name !== 'string') return false;
      const p = s.parameters ?? {};
      if (s.name === 'default') return true;
      if (s.name === 'userWithId') {
        const allowed = String(p.userIds ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        return allowed.includes(userId);
      }
      if (s.name === 'remoteAddress') {
        const ip = String(context.remoteAddress ?? '');
        const ips = String(p.IPs ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        return Boolean(ip) && ips.includes(ip);
      }
      if (s.name === 'applicationHostname') {
        const host = String(context.properties && typeof context.properties === 'object' ? (context.properties as Record<string, unknown>).hostName ?? '' : '');
        const hosts = String(p.hostNames ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        return Boolean(host) && hosts.includes(host);
      }
      if (s.name === 'flexibleRollout' || s.name === 'gradualRolloutUserId') {
        const pct = Number(p.rollout ?? p.percentage ?? '100');
        if (!Number.isFinite(pct) || pct <= 0) return false;
        if (pct >= 100) return true;
        return computeStickinessBps(userId, p.groupId || name) < Math.round(pct * 100);
      }
      return false;
    });
    if (!stratMatched) {
      return { toggle_name: name, env_id: requesterEnv, enabled: false, bucket, basis_points: bps, reason: 'strategy_blocked' };
    }
  }
  const enabled = bps > 0 && (bps === 10000 || bucket < bps);
  return {
    toggle_name: name,
    env_id: requesterEnv,
    enabled,
    bucket,
    basis_points: bps,
    reason: enabled ? 'rollout_match' : 'rollout_miss',
  };
}

export function redactEvaluationAudit(record: Record<string, unknown>): Record<string, unknown> {
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v
        .replace(EMAIL_RE, '[REDACTED_EMAIL]')
        .replace(BEARER_RE, 'Bearer [REDACTED]')
        .replace(JWT_RE, '[REDACTED_JWT]')
        .replace(QUERY_RE, '$1[REDACTED]');
    }
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : scrub(val);
      }
      return out;
    }
    return v;
  };
  return scrub(record) as Record<string, unknown>;
}

export function verifyTelemetrySignature(
  rawBody: Uint8Array | Buffer | string,
  signature: string | null | undefined,
  timestamp: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!signature || !timestamp || !/^sha256=[0-9a-f]{64}$/.test(signature) || !/^-?\d+$/.test(timestamp.trim())) {
    return false;
  }
  const ts = Number(timestamp.trim());
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const want = 'sha256=' + createHmac('sha256', TELEMETRY_SIGNING_MATERIAL).update(`${ts}.`).update(buf).digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(want, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ExposureQuotaLedger {
  private readonly bal = new Map<string, number>();
  private readonly ver = new Map<string, number>();
  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.bal.set(k, v);
      this.ver.set(k, 0);
    }
  }
  seed(envId: string, amount: number): number {
    this.bal.set(envId, amount);
    this.ver.set(envId, (this.ver.get(envId) ?? 0) + 1);
    return amount;
  }
  async consume(envId: string, amount = 1, preCommitHook?: () => Promise<void> | void) {
    const v0 = this.ver.get(envId) ?? 0;
    const b0 = this.bal.get(envId) ?? 0;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0 || b0 < amount) {
      return { allowed: false, remaining: b0 };
    }
    if (preCommitHook) await preCommitHook();
    const v1 = this.ver.get(envId) ?? 0;
    const b1 = this.bal.get(envId) ?? 0;
    if (v1 !== v0 || b1 < amount) return { allowed: false, remaining: b1 };
    this.bal.set(envId, b1 - amount);
    this.ver.set(envId, v1 + 1);
    return { allowed: true, remaining: b1 - amount };
  }
}
