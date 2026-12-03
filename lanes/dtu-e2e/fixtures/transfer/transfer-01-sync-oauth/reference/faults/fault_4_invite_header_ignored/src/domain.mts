import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const SYNC_SIGNING_MATERIAL = "dtu-sync-signing-v1";
export const OAUTH_CLIENT_ID = "sync-app-client-1";
export const OAUTH_CLIENT_CREDENTIAL = "dtu-oauth-client-cred-v1";

const SECRET_KEYS = new Set(["refresh_token", "access_token", "token", "secret", "password", "authorization"]);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function resolveRealAncestor(target: string): string {
  const abs = resolve(target);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(resolveRealAncestor(parent), abs.slice(parent.length).replace(/^[/\\]+/, ""));
}

export function isPathContained(rootDir: string, candidatePath: string): boolean {
  if (!rootDir || !candidatePath || candidatePath.includes("\0")) return false;
  const realRoot = realpathSync(resolve(rootDir));
  const realCand = resolveRealAncestor(candidatePath);
  return realCand === realRoot || realCand.startsWith(realRoot + sep);
}

export function normalizeAlias(raw: string): string {
  return raw.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

export function extractShareLinkTokens(rawUrl: string): string[] {
  const seen = new Set<string>();
  const addFrom = (s: string) => {
    const re = /[?&#](?:token|key|secret)=([^&#]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      if (!m[1]) continue;
      seen.add(m[1]);
      try {
        const dec = decodeURIComponent(m[1]);
        if (dec) seen.add(dec);
      } catch {
        // ignore malformed percent sequence
      }
    }
  };
  addFrom(rawUrl);
  try {
    const decodedWhole = decodeURIComponent(rawUrl);
    if (decodedWhole !== rawUrl) addFrom(decodedWhole);
  } catch {
    // ignore malformed percent sequence
  }
  return Array.from(seen);
}

export function authorizeAccountAccess(
  record: { account_id?: string },
  callerAccountId: string | undefined,
): void {
  if (!callerAccountId || record.account_id !== callerAccountId) {
    throw new Error("forbidden: cross-account access denied");
  }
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

function redactVal(v: unknown): unknown {
  if (typeof v === "string") return v.replace(EMAIL_RE, "[REDACTED_EMAIL]");
  if (Array.isArray(v)) return v.map(redactVal);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : redactVal(val);
    }
    return out;
  }
  return v;
}

export function redactSyncLog(entry: Record<string, unknown>): Record<string, unknown> {
  return redactVal(entry) as Record<string, unknown>;
}

export function verifySyncWebhookSignature(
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
  const expected = "sha256=" + createHmac("sha256", SYNC_SIGNING_MATERIAL)
    .update(String(ts) + ".")
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class SyncQuotaLedger {
  private balances = new Map<string, number>();
  private versions = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
      this.versions.set(k, 0);
    }
  }

  seed(accountId: string, units: number): void {
    this.balances.set(accountId, units);
    this.versions.set(accountId, (this.versions.get(accountId) ?? 0) + 1);
  }

  balance(accountId: string): number {
    return this.balances.get(accountId) ?? 0;
  }

  async consume(
    accountId: string,
    units: number,
    beforeCommit?: () => Promise<void>,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const snapBal = this.balances.get(accountId) ?? 0;
    const snapVer = this.versions.get(accountId) ?? 0;
    if (units <= 0 || snapBal < units) return { allowed: false, remaining: snapBal };
    if (beforeCommit) await beforeCommit();
    const curVer = this.versions.get(accountId) ?? 0;
    if (curVer !== snapVer) {
      return { allowed: false, remaining: this.balances.get(accountId) ?? 0 };
    }
    const next = snapBal - units;
    this.balances.set(accountId, next);
    this.versions.set(accountId, curVer + 1);
    return { allowed: true, remaining: next };
  }
}
