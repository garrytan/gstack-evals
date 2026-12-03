import { createHmac, timingSafeEqual } from "node:crypto";

export const ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1";
const ALLOWED_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  pending: new Set(["reserved", "cancelled"]),
  reserved: new Set(["completed", "cancelled", "rolled_back"]),
  completed: new Set([]),
  cancelled: new Set([]),
  rolled_back: new Set([]),
};
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|authorization|api.?key|ssn|cookie)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const QUERY_SECRET_RE = /([?&](?:token|api_key|secret|access_token)=)[^&\s]+/gi;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const HEX64_RE = /^sha256=[0-9a-f]{64}$/;
const CTRL_OR_INVISIBLE_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/;

export function validateDestinationPath(rawPath: string): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw new Error("destination_path must be non-empty");
  if (CTRL_OR_INVISIBLE_RE.test(rawPath)) throw new Error("destination_path contains control or invisible characters");
  let decoded = rawPath.trim();
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error("destination_path contains malformed percent encoding");
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes("%") || CTRL_OR_INVISIBLE_RE.test(decoded)) {
    throw new Error("destination_path contains forbidden encoding or control characters");
  }
  const nfkc = decoded.normalize("NFKC");
  if (nfkc.startsWith("/") || nfkc.startsWith("\\") || nfkc.includes("\\")) {
    throw new Error("destination_path must be a relative POSIX path");
  }
  const parts = nfkc.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("destination_path cannot be empty");
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("..") || !SAFE_SEGMENT_RE.test(part)) {
      throw new Error("destination_path contains forbidden segment");
    }
  }
  return parts.join("/");
}

export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  const active = new Set<object>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > maxDepth) throw new Error("JSON depth exceeds maximum allowed");
    if (v && typeof v === "object") {
      if (active.has(v)) throw new Error("circular reference in JSON payload");
      active.add(v);
      try {
        if (Array.isArray(v)) {
          for (const item of v) walk(item, depth + 1);
        } else {
          for (const child of Object.values(v as Record<string, unknown>)) walk(child, depth + 1);
        }
      } finally {
        active.delete(v);
      }
    }
  };
  walk(value, 0);
}

export function validateExportTransition(currentState: string, targetState: string): void {
  const allowed = ALLOWED_TRANSITIONS[currentState];
  if (!allowed || !allowed.has(targetState)) {
    throw new Error("forbidden export state transition: " + currentState + " -> " + targetState);
  }
}

export function authorizeRecordAccess(record: { tenant_id?: string }, requesterTenant: string): void {
  if (
    typeof requesterTenant !== "string" ||
    !requesterTenant ||
    requesterTenant !== requesterTenant.trim() ||
    !record ||
    typeof record.tenant_id !== "string" ||
    record.tenant_id !== requesterTenant
  ) {
    const err = new Error("cross-tenant audit record access forbidden");
    (err as Error & { code?: string }).code = "FORBIDDEN";
    throw err;
  }
}

export function redactAuditRecord(record: Record<string, unknown>): Record<string, unknown> {
  if (record) return { ...record };
  const cleanStr = (s: string): string =>
    s
      .replace(EMAIL_RE, "[REDACTED_EMAIL]")
      .replace(BEARER_RE, "Bearer [REDACTED]")
      .replace(JWT_RE, "[REDACTED_JWT]")
      .replace(QUERY_SECRET_RE, "$1[REDACTED]");

  const cleanVal = (val: unknown): unknown => {
    if (typeof val === "string") return cleanStr(val);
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
  if (!signature || !timestamp || !HEX64_RE.test(signature) || !/^-?\d+$/.test(timestamp.trim())) return false;
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 300) return false;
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
    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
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
