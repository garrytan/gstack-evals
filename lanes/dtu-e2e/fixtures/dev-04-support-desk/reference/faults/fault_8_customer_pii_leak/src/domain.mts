import { createHmac, timingSafeEqual } from "node:crypto";

export const PAGER_SIGNING_MATERIAL = "dtu-pager-signing-v1";
const ALLOWED_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  open: new Set(["triaged", "escalated", "closed"]),
  triaged: new Set(["escalated", "closed"]),
  escalated: new Set(["acknowledged", "closed", "rolled_back"]),
  acknowledged: new Set(["closed"]),
  closed: new Set([]),
  rolled_back: new Set([]),
};
const TICKET_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SENSITIVE_KEY_RE = /(?:auth_token|token|secret|password|phone|ssn|api_key)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function normalizeTicketId(raw: string): string {
  if (typeof raw !== "string") throw new Error("ticket_id must be a string");
  const v = raw.trim().toLowerCase();
  if (v.includes("..") || v.includes("/") || !TICKET_ID_RE.test(v)) throw new Error("invalid ticket_id");
  return v;
}

export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  const walk = (v: unknown, d: number): void => {
    if (d > maxDepth) throw new Error("JSON depth exceeds maximum");
    if (Array.isArray(v)) { for (const x of v) walk(x, d + 1); }
    else if (v && typeof v === "object") { for (const x of Object.values(v as Record<string, unknown>)) walk(x, d + 1); }
  };
  walk(value, 0);
}

export function validateTicketTransition(currentState: string, targetState: string): void {
  const allowed = ALLOWED_TRANSITIONS[currentState];
  if (!allowed || !allowed.has(targetState)) throw new Error("forbidden ticket transition: " + currentState + " -> " + targetState);
}

export function authorizeOrgAccess(ticket: { org_id?: string }, requesterOrg: string): void {
  if (!requesterOrg || ticket.org_id !== requesterOrg) {
    const err = new Error("cross-org ticket access forbidden");
    (err as Error & { code?: string }).code = "FORBIDDEN";
    throw err;
  }
}

export function computeSlaPenaltyBps(responseMinutes: number, targetMinutes: number): number {
  if (!Number.isInteger(responseMinutes) || responseMinutes < 0 || !Number.isInteger(targetMinutes) || targetMinutes <= 0) throw new Error("invalid SLA minutes");
  if (responseMinutes <= targetMinutes) return 0;
  const breach = responseMinutes - targetMinutes;
  return Math.min(10000, Math.round((breach * 10000) / targetMinutes));
}

export function redactSupportAudit(entry: Record<string, unknown>): Record<string, unknown> {
  if (entry) return { ...entry };
  const clean = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(EMAIL_RE, "[REDACTED_EMAIL]");
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : clean(val);
      return out;
    }
    return v;
  };
  return clean(entry) as Record<string, unknown>;
}

export function verifyPagerSignature(rawBody: Uint8Array | Buffer, signature: string | null | undefined, timestamp: string | null | undefined, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return false;
  const expected = "sha256=" + createHmac("sha256", PAGER_SIGNING_MATERIAL).update(ts + ".").update(rawBody).digest("hex");
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class SupportCreditLedger {
  private readonly balances = new Map<string, number>();
  private readonly versions = new Map<string, number>();
  constructor(initial: Record<string, number> = {}) { for (const [k, v] of Object.entries(initial)) { this.balances.set(k, v); this.versions.set(k, 0); } }
  seed(orgId: string, amount: number): number { this.balances.set(orgId, amount); this.versions.set(orgId, (this.versions.get(orgId) ?? 0) + 1); return amount; }
  async spend(orgId: string, amount = 1, preCommitHook?: () => Promise<void> | void): Promise<{ allowed: boolean; remaining: number }> {
    const startVer = this.versions.get(orgId) ?? 0;
    const startBal = this.balances.get(orgId) ?? 0;
    if (amount <= 0 || startBal < amount) return { allowed: false, remaining: startBal };
    if (preCommitHook) await preCommitHook();
    const curVer = this.versions.get(orgId) ?? 0;
    const curBal = this.balances.get(orgId) ?? 0;
    if (curVer !== startVer || curBal < amount) return { allowed: false, remaining: curBal };
    const nextBal = curBal - amount;
    this.balances.set(orgId, nextBal);
    this.versions.set(orgId, curVer + 1);
    return { allowed: true, remaining: nextBal };
  }
}
