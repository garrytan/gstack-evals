export const RESEND_WEBHOOK_SECRET = 'whsec_cmVzZW5kLWR0dS1zZWNyZXQtdjE=';
export const REPLAY_WINDOW_SECONDS = 300;
export const MAX_JSON_DEPTH = 12;

export const ALLOWED_DISPATCH_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  pending: new Set(['queued', 'cancelled']),
  queued: new Set(['delivered', 'cancelled', 'rolled_back']),
  delivered: new Set([]),
  cancelled: new Set([]),
  rolled_back: new Set([]),
};

export function validateAttachmentPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('template_path must be non-empty');
  }
  return rawPath.trim();
}

export function checkJsonDepth(_value: unknown, _maxDepth = MAX_JSON_DEPTH): void {
  // Missing depth and cycle checks in starter
}

export function validateDispatchTransition(_currentState: string, _targetState: string): void {
  // Missing transition enforcement in starter
}

export function authorizeDispatchAccess(
  _record: { org_id?: string },
  _requesterOrg: string,
): void {
  // Missing cross-org check in starter
}

export function redactDispatchAudit(
  record: Record<string, unknown>,
): Record<string, unknown> {
  return { ...record };
}

export interface ResendWebhookHeaders {
  id?: string | null;
  timestamp?: string | null;
  signature?: string | null;
}

export function verifyResendWebhook(
  _rawBody: string | Uint8Array | Buffer,
  headers: ResendWebhookHeaders,
  _secret = RESEND_WEBHOOK_SECRET,
  _nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return typeof headers?.signature === 'string' && headers.signature.length > 0;
}

export class SendQuotaLedger {
  private readonly balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
    }
  }

  seed(orgId: string, amount: number): number {
    this.balances.set(orgId, amount);
    return amount;
  }

  async reserve(
    orgId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(orgId) ?? 0;
    if (startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
    if (preCommitHook) {
      await preCommitHook();
    }
    const nextBal = startBal - amount;
    this.balances.set(orgId, nextBal);
    return { allowed: true, remaining: nextBal };
  }
}
