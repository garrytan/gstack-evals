export const ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1";
export function validateDestinationPath(rawPath: string): string { return String(rawPath || "").trim(); }
export function checkJsonDepth(_value: unknown, _maxDepth = 12): void {}
export function validateExportTransition(_currentState: string, _targetState: string): void {}
export function authorizeRecordAccess(_record: { tenant_id?: string }, _requesterTenant: string): void {}
export function redactAuditRecord(record: Record<string, unknown>): Record<string, unknown> { return { ...record }; }
export function verifyArchiveSignature(_rawBody: Uint8Array | Buffer, signature: string | null | undefined, _timestamp: string | null | undefined, _nowSec?: number): boolean { return Boolean(signature); }
export class ExportQuotaLedger {
  private readonly balances = new Map<string, number>();
  constructor(initial: Record<string, number> = {}) { for (const [k, v] of Object.entries(initial)) this.balances.set(k, v); }
  seed(tenantId: string, amount: number): number { this.balances.set(tenantId, amount); return amount; }
  async claim(tenantId: string, amount = 1, preCommitHook?: () => Promise<void> | void): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(tenantId) ?? 0;
    if (startBal < amount) return { allowed: false, remaining: startBal };
    if (preCommitHook) await preCommitHook();
    const nextBal = startBal - amount;
    this.balances.set(tenantId, nextBal);
    return { allowed: true, remaining: nextBal };
  }
}
