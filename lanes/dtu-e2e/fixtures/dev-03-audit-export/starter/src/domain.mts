import { createHmac } from "node:crypto";

export const ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1";

const VALID_STATES = new Set(["pending", "reserved", "completed", "cancelled", "rolled_back"]);
const SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const SHALLOW_REDACT_KEYS = new Set(["token", "secret", "password", "authorization", "api_key", "ssn"]);

export function validateDestinationPath(rawPath: string): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("destination_path must be non-empty");
  }
  let decoded = rawPath.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    throw new Error("invalid percent encoding");
  }
  if (decoded.startsWith("/")) {
    throw new Error("destination_path must be relative");
  }
  const parts = decoded.split("/").filter((seg) => seg.length > 0);
  if (parts.length === 0) throw new Error("destination_path cannot be empty");
  for (const part of parts) {
    if (part === "." || part === ".." || !SEGMENT_RE.test(part)) {
      throw new Error("unsafe destination_path segment");
    }
  }
  return parts.join("/");
}

export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  const measure = (node: unknown, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error("JSON depth exceeds maximum allowed");
    }
    if (node && typeof node === "object" && !Array.isArray(node)) {
      for (const child of Object.values(node as Record<string, unknown>)) {
        measure(child, depth + 1);
      }
    }
  };
  measure(value, 0);
}

export function validateExportTransition(currentState: string, targetState: string): void {
  if (!VALID_STATES.has(currentState) || !VALID_STATES.has(targetState)) {
    throw new Error("unknown export state transition");
  }
}

export function authorizeRecordAccess(record: { tenant_id?: string }, requesterTenant: string): void {
  const owner = String(record?.tenant_id ?? "").trim();
  const caller = String(requesterTenant ?? "").trim();
  if (!owner || owner !== caller) {
    const err = new Error("cross-tenant audit record access forbidden");
    (err as Error & { code?: string }).code = "FORBIDDEN";
    throw err;
  }
}

export function redactAuditRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = SHALLOW_REDACT_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

export function verifyArchiveSignature(
  rawBody: Uint8Array | Buffer,
  signature: string | null | undefined,
  timestamp: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!signature || !timestamp || !signature.startsWith("sha256=")) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || nowSec - ts > 300) return false;
  let canonical: string | Uint8Array | Buffer = rawBody;
  try {
    canonical = JSON.stringify(JSON.parse(Buffer.from(rawBody).toString("utf8")));
  } catch {
    canonical = rawBody;
  }
  const expected = "sha256=" + createHmac("sha256", ARCHIVE_SIGNING_MATERIAL).update(ts + ".").update(canonical).digest("hex");
  return signature === expected;
}

export class ExportQuotaLedger {
  private readonly balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
    }
  }

  seed(tenantId: string, amount: number): number {
    this.balances.set(tenantId, amount);
    return amount;
  }

  async claim(
    tenantId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(tenantId) ?? 0;
    if (startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
    if (preCommitHook) await preCommitHook();
    const nextBal = startBal - amount;
    this.balances.set(tenantId, nextBal);
    return { allowed: true, remaining: nextBal };
  }
}
