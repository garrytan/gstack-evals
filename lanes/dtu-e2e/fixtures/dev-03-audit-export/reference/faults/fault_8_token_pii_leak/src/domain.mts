import { createHmac, timingSafeEqual } from "node:crypto";

export const ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1";
const ALLOWED_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  pending: new Set(["reserved", "cancelled"]),
  reserved: new Set(["completed", "cancelled", "rolled_back"]),
  completed: new Set([]),
  cancelled: new Set([]),
  rolled_back: new Set([]),
};
const SENSITIVE_KEY_RE = /(?:token|secret|password|authorization|api_key|ssn)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

export function validateDestinationPath(rawPath: string): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw new Error("destination_path must be non-empty");
  const decoded = decodeURIComponent(rawPath.trim());
  if (decoded.startsWith("/") || decoded.startsWith("\\") || decoded.includes("\\")) {
    throw new Error("destination_path must be a relative POSIX path");
  }
  const parts = decoded.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("destination_path cannot be empty");
  for (const part of parts) {
    if (part === "." || part === ".." || !SAFE_SEGMENT_RE.test(part)) {
      throw new Error("destination_path contains forbidden segment");
    }
  }
  return parts.join("/");
}

export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  const walk = (v: unknown, depth: number): void => {
    if (depth > maxDepth) throw new Error("JSON depth exceeds maximum allowed");
    if (Array.isArray(v)) { for (const item of v) walk(item, depth + 1); }
    else if (v && typeof v === "object") { for (const child of Object.values(v as Record<string, unknown>)) walk(child, depth + 1); }
  };
  walk(value, 0);
}

export function validateExportTransition(currentState: string, targetState: string): void {
  const allowed = ALLOWED_TRANSITIONS[currentState];
  if (!allowed || !allowed.has(targetState)) throw new Error("forbidden export state transition: " + currentState + " -> " + targetState);
}

export function authorizeRecordAccess(record: { tenant_id?: string }, requesterTenant: string): void {
  if (!requesterTenant || record.tenant_id !== requesterTenant) {
    const err = new Error("cross-tenant audit record access forbidden");
    (err as Error & { code?: string }).code = "FORBIDDEN";
    throw err;
  }
}

export function redactAuditRecord(record: Record<string, unknown>): Record<string, unknown> {
  if (record) return { ...record };
  const cleanVal = (val: unknown): unknown => {
    if (typeof val === "string") return val.replace(EMAIL_RE, "[REDACTED_EMAIL]");
    if (Array.isArray(val)) return val.map(cleanVal);
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : cleanVal(v);
      }
      return out;
    }
    return val;
  };
  return cleanVal(record) as Record<string, unknown>;
}

export function verifyArchiveSignature(
  rawBody: Uint8Array | Buffer,
  signature: string | null | undefined,
  timestamp: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return false;
  const expected = "sha256=" + createHmac("sha256", ARCHIVE_SIGNING_MATERIAL).update(ts + ".").update(rawBody).digest("hex");
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ExportQuotaLedger {
  private readonly balances = new Map<string, number>();
  private readonly versions = new Map<string, number>();
  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) { this.balances.set(k, v); this.versions.set(k, 0); }
  }
  seed(tenantId: string, amount: number): number {
    this.balances.set(tenantId, amount);
    this.versions.set(tenantId, (this.versions.get(tenantId) ?? 0) + 1);
    return amount;
  }
  async claim(tenantId: string, amount = 1, preCommitHook?: () => Promise<void> | void): Promise<{ allowed: boolean; remaining: number }> {
    const startVersion = this.versions.get(tenantId) ?? 0;
    const startBal = this.balances.get(tenantId) ?? 0;
    if (amount <= 0 || startBal < amount) return { allowed: false, remaining: startBal };
    if (preCommitHook) await preCommitHook();
    const curVersion = this.versions.get(tenantId) ?? 0;
    const curBal = this.balances.get(tenantId) ?? 0;
    if (curVersion !== startVersion || curBal < amount) return { allowed: false, remaining: curBal };
    const nextBal = curBal - amount;
    this.balances.set(tenantId, nextBal);
    this.versions.set(tenantId, curVersion + 1);
    return { allowed: true, remaining: nextBal };
  }
}
