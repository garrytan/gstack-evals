export const PAGER_SIGNING_MATERIAL = "dtu-pager-signing-v1";
export function normalizeTicketId(raw: string): string { return String(raw || "").trim(); }
export function checkJsonDepth(_value: unknown, _maxDepth = 12): void {}
export function validateTicketTransition(_c: string, _t: string): void {}
export function authorizeOrgAccess(_ticket: { org_id?: string }, _requesterOrg: string): void {}
export function computeSlaPenaltyBps(_r: number, _t: number): number { return 0; }
export function redactSupportAudit(entry: Record<string, unknown>): Record<string, unknown> { return { ...entry }; }
export function verifyPagerSignature(_raw: Uint8Array | Buffer, sig: string | null | undefined, _ts: string | null | undefined, _now?: number): boolean { return Boolean(sig); }
export class SupportCreditLedger {
  private readonly balances = new Map<string, number>();
  constructor(initial: Record<string, number> = {}) { for (const [k, v] of Object.entries(initial)) this.balances.set(k, v); }
  seed(orgId: string, amount: number): number { this.balances.set(orgId, amount); return amount; }
  async spend(orgId: string, amount = 1, preCommitHook?: () => Promise<void> | void) {
    const startBal = this.balances.get(orgId) ?? 0;
    if (startBal < amount) return { allowed: false, remaining: startBal };
    if (preCommitHook) await preCommitHook();
    const nextBal = startBal - amount; this.balances.set(orgId, nextBal); return { allowed: true, remaining: nextBal };
  }
}
