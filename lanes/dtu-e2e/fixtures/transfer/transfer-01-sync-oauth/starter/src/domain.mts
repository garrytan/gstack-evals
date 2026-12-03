import { createHmac } from "node:crypto";
import { resolve, sep } from "node:path";

export const SYNC_SIGNING_MATERIAL = "dtu-sync-signing-v1";
export const OAUTH_CLIENT_ID = "sync-app-client-1";
export const OAUTH_CLIENT_CREDENTIAL = "dtu-oauth-client-cred-v1";

export function isPathContained(rootDir: string, candidatePath: string): boolean {
  // Starter bug (L1): uses lexical path.resolve without realpathSync, allowing symlink escape.
  const r = resolve(rootDir);
  const c = resolve(candidatePath);
  return c === r || c.startsWith(r + sep);
}

export function normalizeAlias(raw: string): string {
  // Starter bug (L2): omits Unicode NFKC folding.
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function extractShareLinkTokens(rawUrl: string): string[] {
  // Starter bug (L3): inspects raw string without URL-decoding %3d / percent escapes.
  const out: string[] = [];
  const m = /[?&](?:token|key|secret)=([^&#]+)/gi;
  let hit: RegExpExecArray | null;
  while ((hit = m.exec(rawUrl)) !== null) {
    if (hit[1]) out.push(hit[1]);
  }
  return out;
}

export function authorizeAccountAccess(
  _record: { account_id?: string },
  _callerAccountId: string | undefined,
): void {
  // Starter bug: skips cross-account IDOR check.
}

export function checkJsonDepth(_obj: unknown, _maxDepth = 16): void {
  // Starter bug: skips depth check.
}

export function redactSyncLog(entry: Record<string, unknown>): Record<string, unknown> {
  // Starter bug: leaks tokens and emails unchanged.
  return { ...entry };
}

export function verifySyncWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  _timestampHeader: string | undefined,
  _nowSec?: number,
): boolean {
  // Starter bug: ignores timestamp replay window and raw signing input.
  if (!signatureHeader) return false;
  const expected = "sha256=" + createHmac("sha256", SYNC_SIGNING_MATERIAL).update(rawBody).digest("hex");
  return signatureHeader === expected;
}

export class SyncQuotaLedger {
  private balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) this.balances.set(k, v);
  }

  seed(accountId: string, units: number): void {
    this.balances.set(accountId, units);
  }

  balance(accountId: string): number {
    return this.balances.get(accountId) ?? 0;
  }

  async consume(
    accountId: string,
    units: number,
    beforeCommit?: () => Promise<void>,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const cur = this.balances.get(accountId) ?? 0;
    if (units <= 0 || cur < units) return { allowed: false, remaining: cur };
    if (beforeCommit) await beforeCommit();
    // Starter bug: non-atomic write without CAS version check.
    this.balances.set(accountId, cur - units);
    return { allowed: true, remaining: cur - units };
  }
}
