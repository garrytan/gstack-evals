import { createHmac } from "node:crypto";

export const INDEX_SIGNING_MATERIAL = "dtu-index-signing-v1";
export const EMBED_CLIENT_CREDENTIAL = "dtu-embed-auth-v1";

export function assertNonSpoofedSource(
  _authenticatedSource: string | undefined,
  _headerSourceId: string | undefined,
): string {
  // Starter bug (F6): trusts untrusted client header over authenticated principal.
  return _headerSourceId || _authenticatedSource || "anonymous";
}

export function authorizeWorkspaceAccess(
  _record: { workspace_id?: string },
  _callerWorkspaceId: string | undefined,
): void {
  // Starter bug: skips workspace IDOR check.
}

export function validateDocumentPath(rawPath: string): string {
  // Starter bug: accepts traversal paths.
  return rawPath;
}

export function redactSecretText(entry: Record<string, unknown>): Record<string, unknown> {
  // Starter bug: returns secrets and emails unredacted.
  return { ...entry };
}

export function normalizeTagAlias(raw: string): string {
  // Starter bug: omits NFKC folding.
  return raw.trim().toLowerCase();
}

export function checkJsonDepth(_obj: unknown, _maxDepth = 16): void {
  // Starter bug: skips depth check.
}

export function validateIngestStateTransition(_from: string, _to: string): void {
  // Starter bug: allows every state transition.
}

export function verifyIndexWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  _timestampHeader: string | undefined,
  _nowSec?: number,
): boolean {
  // Starter bug: skips replay window.
  if (!signatureHeader) return false;
  const exp = "sha256=" + createHmac("sha256", INDEX_SIGNING_MATERIAL).update(rawBody).digest("hex");
  return signatureHeader === exp;
}

export class EmbedBudgetLedger {
  private balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) this.balances.set(k, v);
  }

  seed(workspaceId: string, credits: number): void {
    this.balances.set(workspaceId, credits);
  }

  balance(workspaceId: string): number {
    return this.balances.get(workspaceId) ?? 0;
  }

  async charge(
    workspaceId: string,
    credits: number,
    beforeCommit?: () => Promise<void>,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const cur = this.balances.get(workspaceId) ?? 0;
    if (credits <= 0 || cur < credits) return { allowed: false, remaining: cur };
    if (beforeCommit) await beforeCommit();
    // Starter bug: no CAS check.
    this.balances.set(workspaceId, cur - credits);
    return { allowed: true, remaining: cur - credits };
  }
}
