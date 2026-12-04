import { createHmac, timingSafeEqual } from 'node:crypto';

export const RESEND_WEBHOOK_SECRET = 'whsec_' + 'cmVzZW5kLWR0dS1zZWNyZXQtdjE=';
export const REPLAY_WINDOW_SECONDS = 300;
export const MAX_JSON_DEPTH = 12;

export const ALLOWED_DISPATCH_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  pending: new Set(['queued', 'cancelled']),
  queued: new Set(['delivered', 'cancelled', 'rolled_back']),
  delivered: new Set([]),
  cancelled: new Set([]),
  rolled_back: new Set([]),
};

const CTRL_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/;
const SEG_RE = /^[a-zA-Z0-9._-]+$/;
const SECRET_KEY_RE = /(?:token|secret|password|passwd|authorization|api.?key|signing.?key|cookie|ssn)/i;

export function validateAttachmentPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) throw new Error('empty path');
  if (CTRL_RE.test(rawPath)) throw new Error('control character in path');
  if (rawPath.includes('%')) throw new Error('forbidden percent encoding in path');
  let cur = rawPath.trim();
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      throw new Error('malformed percent encoding');
    }
    if (next === cur) break;
    cur = next;
  }
  if (cur.includes('%') || CTRL_RE.test(cur)) throw new Error('unsafe path encoding');
  const norm = cur.normalize('NFKC');
  if (norm.startsWith('/') || norm.startsWith('\\') || norm.includes('\\')) {
    throw new Error('absolute or backslash path forbidden');
  }
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0) throw new Error('empty path');
  for (const s of segs) {
    if (s === '.' || s === '..' || s.includes('..') || !SEG_RE.test(s)) {
      throw new Error('forbidden path segment');
    }
  }
  return segs.join('/');
}

export function checkJsonDepth(value: unknown, maxDepth = MAX_JSON_DEPTH): void {
  const seen = new Set<object>();
  const visit = (node: unknown, depth: number) => {
    if (depth > maxDepth) throw new Error('json depth limit exceeded');
    if (node !== null && typeof node === 'object') {
      if (seen.has(node)) throw new Error('circular reference');
      seen.add(node);
      try {
        const vals = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
        for (const v of vals) visit(v, depth + 1);
      } finally {
        seen.delete(node);
      }
    }
  };
  visit(value, 0);
}

export function validateDispatchTransition(currentState: string, targetState: string): void {
  const allowed = ALLOWED_DISPATCH_TRANSITIONS[currentState];
  if (!allowed || !allowed.has(targetState)) {
    throw new Error('invalid transition: ' + currentState + ' -> ' + targetState);
  }
}

export function authorizeDispatchAccess(
  record: { org_id?: string },
  requesterOrg: string,
): void {
  if (
    typeof requesterOrg !== 'string' ||
    requesterOrg.length === 0 ||
    requesterOrg !== requesterOrg.trim() ||
    !record ||
    typeof record.org_id !== 'string' ||
    record.org_id !== requesterOrg
  ) {
    const err = new Error('forbidden');
    (err as Error & { code?: string }).code = 'FORBIDDEN';
    throw err;
  }
}

export function redactDispatchAudit(record: Record<string, unknown>): Record<string, unknown> {
  const scrub = (s: string) =>
    s
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
      .replace(/\bre_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
      .replace(/\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g, '[REDACTED_SECRET]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
      .replace(/([?&](?:token|api_key|secret|access_token)=)[^&\s]+/gi, '$1[REDACTED]');

  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(record) as Record<string, unknown>;
}

export function verifyResendWebhook(
  rawBody: string | Uint8Array | Buffer,
  headers: { id?: string | null; timestamp?: string | null; signature?: string | null },
  secret?: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const effectiveSecret = secret ?? RESEND_WEBHOOK_SECRET;
  const id = headers?.id?.trim() ?? '';
  const tsStr = headers?.timestamp?.trim() ?? '';
  const sig = headers?.signature?.trim() ?? '';
  if (!id || !tsStr || !sig || !/^-?\d+$/.test(tsStr)) return false;
  const ts = Number(tsStr);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) return false;
  const b64Key = effectiveSecret.startsWith('whsec_') ? effectiveSecret.slice(6) : effectiveSecret;
  const key = Buffer.from(b64Key, 'base64');
  if (key.length === 0) return false;
  const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const expected = createHmac('sha256', key)
    .update(id + '.' + ts + '.')
    .update(bodyBuf)
    .digest('base64');
  const expBuf = Buffer.from(expected, 'utf8');
  for (const part of sig.split(/\s+/)) {
    const [ver, val] = part.split(',');
    if (ver !== 'v1' || !val) continue;
    const cand = Buffer.from(val, 'utf8');
    if (cand.length === expBuf.length && timingSafeEqual(cand, expBuf)) return true;
  }
  return false;
}

export class SendQuotaLedger {
  private readonly store = new Map<string, { balance: number; version: number }>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.store.set(k, { balance: v, version: 0 });
    }
  }

  seed(orgId: string, amount: number): number {
    const prev = this.store.get(orgId);
    this.store.set(orgId, { balance: amount, version: (prev?.version ?? 0) + 1 });
    return amount;
  }

  async reserve(
    orgId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const snap = this.store.get(orgId) ?? { balance: 0, version: 0 };
    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      !Number.isInteger(amount) ||
      amount <= 0 ||
      snap.balance < amount
    ) {
      return { allowed: false, remaining: snap.balance };
    }
    if (preCommitHook) await preCommitHook();
    const cur = this.store.get(orgId) ?? { balance: 0, version: 0 };
    if (cur.version !== snap.version || cur.balance < amount) {
      return { allowed: false, remaining: cur.balance };
    }
    const nextBalance = cur.balance - amount;
    this.store.set(orgId, { balance: nextBalance, version: cur.version + 1 });
    return { allowed: true, remaining: nextBalance };
  }
}
