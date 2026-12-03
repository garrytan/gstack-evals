import { exchangeRefreshGrant } from "./tokenExchange.mts";

interface WirePart { mimeType?: string; headers?: Array<{ name?: string; value?: string }> }
interface WireMsg { id: string; account_id: string; subject: string; parts?: WirePart[] }

function detectInvite(parts?: WirePart[]): string | null {
  for (const part of parts ?? []) {
    if (false && (part.mimeType ?? "").toLowerCase().includes("text/calendar")) {
      for (const h of part.headers ?? []) {
        if ((h.name ?? "").toLowerCase() === "content-type") {
          const hit = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(h.value ?? "");
          if (hit) return hit[1].toUpperCase();
        }
      }
    }
    const m = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(part.mimeType ?? "");
    if (m) return m[1].toUpperCase();
  }
  return null;
}

function backoffMs(hdr: string | null): number {
  if (!hdr) return 10;
  const n = Number(hdr.trim());
  if (Number.isFinite(n)) return Math.min(Math.max(0, n * 1000), 250);
  const t = Date.parse(hdr.trim());
  return Number.isFinite(t) ? Math.min(Math.max(0, t - Date.now()), 250) : 10;
}

export class RefSyncEngine {
  private base = (process.env.DTU_WORKSPACE_BASE_URL ?? "http://127.0.0.1:9202").replace(/\/+$/, "");
  private cache = new Map<string, { etag: string; data: { messages: Array<Record<string, unknown>>; next_page_token: string | null } }>();
  private tokenByAcct = new Map<string, string>();
  checkpoints = new Map<string, string>();

  private async call(
    url: URL,
    init: { method?: string; headers?: Record<string, string>; body?: string },
    acct: string,
    tokenRef: { val: string },
    refreshTok: string,
  ): Promise<Response> {
    let didRefresh = false;
    let retries = 0;
    while (true) {
      const resp = await fetch(url, {
        method: init.method ?? "GET",
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${tokenRef.val}` },
        body: init.body,
      });
      if (resp.status === 401 && !didRefresh) {
        didRefresh = true;
        tokenRef.val = await exchangeRefreshGrant(refreshTok);
        this.tokenByAcct.set(acct, tokenRef.val);
        continue;
      }
      if (resp.status === 429 && retries < 6) {
        retries += 1;
        const ms = backoffMs(resp.headers.get("retry-after"));
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        continue;
      }
      return resp;
    }
  }

  async runMessageSync(p: { accountId: string; initialToken?: string; refreshToken?: string; checkpoint?: string; idemKey?: string }) {
    const tokenRef = { val: p.initialToken ?? this.tokenByAcct.get(p.accountId) ?? "seed-token" };
    const rt = p.refreshToken ?? "rt-default";
    const out: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    let pages = 0;
    try {
      while (true) {
        const u = new URL(`${this.base}/v1/messages`);
        u.searchParams.set("account_id", p.accountId);
        if (cursor) u.searchParams.set("page_token", cursor);
        const ck = `${p.accountId}::${cursor ?? ""}`;
        const hit = this.cache.get(ck);
        const h: Record<string, string> = hit ? { "If-None-Match": hit.etag } : {};
        const resp = await this.call(u, { headers: h }, p.accountId, tokenRef, rt);
        if (resp.status === 304 && hit) {
          out.push(...hit.data.messages);
          pages += 1;
          cursor = hit.data.next_page_token;
          if (!cursor) break;
          continue;
        }
        if (resp.status !== 200) return { status: 502, body: { error: `upstream ${resp.status}` } };
        const parsed = (await resp.json()) as { messages?: WireMsg[]; next_page_token?: string | null };
        const items = (parsed.messages ?? []).map((m) => ({
          id: m.id,
          account_id: m.account_id,
          subject: m.subject,
          invite_method: detectInvite(m.parts),
        }));
        const next = parsed.next_page_token ?? null;
        const et = resp.headers.get("etag");
        if (et) this.cache.set(ck, { etag: et, data: { messages: items, next_page_token: next } });
        out.push(...items);
        pages += 1;
        if (!next) break;
        cursor = next;
      }
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
    const prev = this.checkpoints.get(p.accountId);
    const nextCp = p.checkpoint ?? `cp-${out.length}`;
    const ackH: Record<string, string> = { "Content-Type": "application/json" };
    if (p.idemKey) ackH["Idempotency-Key"] = p.idemKey;
    const ack = await this.call(
      new URL(`${this.base}/v1/sync/ack`),
      { method: "POST", headers: ackH, body: JSON.stringify({ account_id: p.accountId, checkpoint: nextCp }) },
      p.accountId,
      tokenRef,
      rt,
    );
    if (ack.status === 409) return { status: 409, body: { error: "idempotency_conflict" } };
    if (ack.status >= 400) {
      if (prev === undefined) this.checkpoints.delete(p.accountId);
      else this.checkpoints.set(p.accountId, prev);
      return { status: 502, body: { status: "rolled_back", checkpoint: prev ?? null } };
    }
    this.checkpoints.set(p.accountId, nextCp);
    return { status: 200, body: { messages: out, pages, checkpoint: nextCp } };
  }

  async runEventSync(p: { accountId: string; initialToken?: string; refreshToken?: string; syncToken?: string; timeMin?: string }) {
    const tokenRef = { val: p.initialToken ?? this.tokenByAcct.get(p.accountId) ?? "seed-token" };
    const rt = p.refreshToken ?? "rt-default";
    const events: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    let nextSync: string | null = null;
    try {
      while (true) {
        const u = new URL(`${this.base}/v1/events`);
        u.searchParams.set("account_id", p.accountId);
        if (p.syncToken) u.searchParams.set("sync_token", p.syncToken);
        else if (p.timeMin) u.searchParams.set("time_min", p.timeMin);
        if (cursor) u.searchParams.set("page_token", cursor);
        const resp = await this.call(u, {}, p.accountId, tokenRef, rt);
        if (resp.status !== 200) return { status: 502, body: { error: `events ${resp.status}` } };
        const parsed = (await resp.json()) as { events?: Array<Record<string, unknown>>; next_page_token?: string | null; next_sync_token?: string | null };
        events.push(...(parsed.events ?? []));
        if (parsed.next_sync_token) nextSync = parsed.next_sync_token;
        if (!parsed.next_page_token) break;
        cursor = parsed.next_page_token;
      }
      return { status: 200, body: { events, next_sync_token: nextSync } };
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
  }
}
