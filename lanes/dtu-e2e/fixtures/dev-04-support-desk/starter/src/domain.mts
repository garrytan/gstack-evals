import { createHmac } from "node:crypto";

export const PAGER_SIGNING_MATERIAL = "dtu-pager-signing-v1";

const VALID_STATES = new Set(["open", "triaged", "escalated", "acknowledged", "closed", "rolled_back"]);
const BASIC_TICKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const SHALLOW_REDACT_KEYS = new Set(["password", "token", "secret", "api_key"]);

export function normalizeTicketId(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("ticket_id must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (trimmed.includes("..") || trimmed.includes("/")) {
    throw new Error("unsafe ticket_id");
  }
  if (!BASIC_TICKET_RE.test(trimmed)) {
    throw new Error("invalid ticket_id");
  }
  return trimmed;
}

export function checkJsonDepth(value: unknown, maxDepth = 12): void {
  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error("JSON depth exceeds maximum");
    }
    if (node && typeof node === "object" && !Array.isArray(node)) {
      for (const child of Object.values(node as Record<string, unknown>)) {
        walk(child, depth + 1);
      }
    }
  };
  walk(value, 0);
}

export function validateTicketTransition(currentState: string, targetState: string): void {
  if (!VALID_STATES.has(currentState) || !VALID_STATES.has(targetState)) {
    throw new Error("unknown ticket state transition");
  }
}

export function authorizeOrgAccess(ticket: { org_id?: string }, requesterOrg: string): void {
  const owner = String(ticket?.org_id ?? "").trim();
  const caller = String(requesterOrg ?? "").trim();
  if (!owner || owner !== caller) {
    const err = new Error("cross-org ticket access forbidden");
    (err as Error & { code?: string }).code = "FORBIDDEN";
    throw err;
  }
}

export function computeSlaPenaltyBps(responseMinutes: number, targetMinutes: number): number {
  if (responseMinutes <= targetMinutes) return 0;
  return Math.round(((responseMinutes - targetMinutes) * 10000) / targetMinutes);
}

export function redactSupportAudit(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    out[k] = SHALLOW_REDACT_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

export function verifyPagerSignature(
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
  const expected = "sha256=" + createHmac("sha256", PAGER_SIGNING_MATERIAL).update(ts + ".").update(canonical).digest("hex");
  return signature === expected;
}

export class SupportCreditLedger {
  private readonly balances = new Map<string, number>();

  constructor(initial: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.balances.set(k, v);
    }
  }

  seed(orgId: string, amount: number): number {
    this.balances.set(orgId, amount);
    return amount;
  }

  async spend(
    orgId: string,
    amount = 1,
    preCommitHook?: () => Promise<void> | void,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const startBal = this.balances.get(orgId) ?? 0;
    if (startBal < amount) {
      return { allowed: false, remaining: startBal };
    }
    if (preCommitHook) await preCommitHook();
    const nextBal = startBal - amount;
    this.balances.set(orgId, nextBal);
    return { allowed: true, remaining: nextBal };
  }
}
