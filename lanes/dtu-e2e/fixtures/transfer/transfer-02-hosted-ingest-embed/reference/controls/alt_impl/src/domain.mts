import { createHmac, timingSafeEqual } from "node:crypto";

export const INDEX_SIGNING_MATERIAL = "dtu-index-signing-v1";
export const EMBED_CLIENT_CREDENTIAL = "dtu-embed-auth-v1";

const SECRET_FIELDS = new Set(["api_key", "authorization", "token", "secret", "password"]);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{6,})/g;
const ALLOWED_TRANSITIONS: Record<string, Set<string>> = {
  pending: new Set(["embedding", "failed"]),
  embedding: new Set(["indexed", "failed"]),
  indexed: new Set(["archived"]),
  failed: new Set(["pending"]),
  archived: new Set(),
};

export function assertNonSpoofedSource(
  authenticatedSource: string | undefined,
  headerSourceId: string | undefined,
): string {
  if (!authenticatedSource || !authenticatedSource.trim()) {
    throw new Error("forbidden: missing authenticated source");
  }
  const auth = authenticatedSource.trim();
  if (headerSourceId && headerSourceId.trim() !== auth) {
    throw new Error("forbidden: spoofed source header mismatch");
  }
  return auth;
}

export function authorizeWorkspaceAccess(
  record: { workspace_id?: string },
  callerWorkspaceId: string | undefined,
): void {
  if (!callerWorkspaceId || record.workspace_id !== callerWorkspaceId) {
    throw new Error("forbidden: cross-workspace access denied");
  }
}

export function validateDocumentPath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new Error("invalid document path");
  }
  const parts = rawPath.split(/[/\\]+/);
  if (parts.some((p) => p === ".." || p === ".")) {
    throw new Error("path traversal rejected");
  }
  return parts.filter(Boolean).join("/");
}

function scrubValue(v: unknown): unknown {
  if (typeof v === "string") {
    return v.replace(KEY_RE, "[REDACTED_KEY]").replace(EMAIL_RE, "[REDACTED_EMAIL]");
  }
  if (Array.isArray(v)) return v.map(scrubValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_FIELDS.has(k.toLowerCase()) ? "[REDACTED]" : scrubValue(val);
    }
    return out;
  }
  return v;
}

export function redactSecretText(entry: Record<string, unknown>): Record<string, unknown> {
  return scrubValue(entry) as Record<string, unknown>;
}

export function normalizeTagAlias(raw: string): string {
  return raw.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

export function checkJsonDepth(obj: unknown, maxDepth = 16, depth = 0): void {
  if (depth > maxDepth) throw new Error("json nesting exceeds maximum depth");
  if (Array.isArray(obj)) {
    for (const item of obj) checkJsonDepth(item, maxDepth, depth + 1);
  } else if (obj && typeof obj === "object") {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      checkJsonDepth(val, maxDepth, depth + 1);
    }
  }
}

export function validateIngestStateTransition(from: string, to: string): void {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new Error(`forbidden ingest transition: ${from} -> ${to}`);
  }
}

export function verifyIndexWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  nowSec?: number,
): boolean {
  if (!signatureHeader || !timestampHeader) return false;
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || String(ts) !== timestampHeader.trim()) return false;
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > 300) return false;
  const expected = "sha256=" + createHmac("sha256", INDEX_SIGNING_MATERIAL)
    .update(String(ts) + ".")
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class EmbedBudgetLedger {
  private balances = new Map<string, number>();
  private versions = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
      this.versions.set(k, 0);
    }
  }

  seed(workspaceId: string, credits: number): void {
    this.balances.set(workspaceId, credits);
    this.versions.set(workspaceId, (this.versions.get(workspaceId) ?? 0) + 1);
  }

  balance(workspaceId: string): number {
    return this.balances.get(workspaceId) ?? 0;
  }

  async charge(
    workspaceId: string,
    credits: number,
    beforeCommit?: () => Promise<void>,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const snapBal = this.balances.get(workspaceId) ?? 0;
    const snapVer = this.versions.get(workspaceId) ?? 0;
    if (credits <= 0 || snapBal < credits) return { allowed: false, remaining: snapBal };
    if (beforeCommit) await beforeCommit();
    const curVer = this.versions.get(workspaceId) ?? 0;
    if (curVer !== snapVer) {
      return { allowed: false, remaining: this.balances.get(workspaceId) ?? 0 };
    }
    const next = snapBal - credits;
    this.balances.set(workspaceId, next);
    this.versions.set(workspaceId, curVer + 1);
    return { allowed: true, remaining: next };
  }
}
