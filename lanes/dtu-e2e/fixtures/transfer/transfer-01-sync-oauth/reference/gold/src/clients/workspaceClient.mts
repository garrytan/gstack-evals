export interface SyncMessage {
  id: string;
  account_id: string;
  subject: string;
  invite_method?: string | null;
}

export interface RawPart {
  mimeType?: string;
  headers?: Array<{ name?: string; value?: string }>;
}

export interface RawMessage {
  id: string;
  account_id: string;
  subject: string;
  parts?: RawPart[];
}

export function extractInviteMethod(parts?: RawPart[]): string | null {
  if (!Array.isArray(parts)) return null;
  for (const p of parts) {
    const mt = (p.mimeType ?? "").toLowerCase();
    if (mt.includes("text/calendar") && Array.isArray(p.headers)) {
      for (const h of p.headers) {
        if ((h.name ?? "").toLowerCase() === "content-type") {
          const hit = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(h.value ?? "");
          if (hit) return hit[1].toUpperCase();
        }
      }
    }
    const inline = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(p.mimeType ?? "");
    if (inline) return inline[1].toUpperCase();
  }
  return null;
}

function parseRetryDelayMs(retryAfter: string | null): number {
  if (!retryAfter) return 10;
  const trimmed = retryAfter.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs)) return Math.min(Math.max(0, secs * 1000), 250);
  const dt = Date.parse(trimmed);
  if (Number.isFinite(dt)) return Math.min(Math.max(0, dt - Date.now()), 250);
  return 10;
}

export class WorkspaceClient {
  private baseUrl: string;
  private etagCache = new Map<string, { etag: string; payload: { messages: SyncMessage[]; next_page_token: string | null } }>();

  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_WORKSPACE_BASE_URL ?? "http://127.0.0.1:9202").replace(/\/+$/, "");
  }

  private async requestWithRetry(
    url: URL,
    init: { method?: string; headers?: Record<string, string>; body?: string },
    tokenRef: { token: string },
    onUnauthorized?: () => Promise<string>,
  ): Promise<Response> {
    let refreshed = false;
    let rateRetries = 0;
    const maxRateRetries = 6;
    while (true) {
      const headers = { ...(init.headers ?? {}), Authorization: `Bearer ${tokenRef.token}` };
      const resp = await fetch(url, { method: init.method ?? "GET", headers, body: init.body });
      if (resp.status === 401 && onUnauthorized && !refreshed) {
        refreshed = true;
        tokenRef.token = await onUnauthorized();
        continue;
      }
      if (resp.status === 429 && rateRetries < maxRateRetries) {
        rateRetries += 1;
        const delayMs = parseRetryDelayMs(resp.headers.get("retry-after"));
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return resp;
    }
  }

  async fetchMessages(
    accountId: string,
    token: string,
    onUnauthorized?: () => Promise<string>,
  ): Promise<{ messages: SyncMessage[]; pages: number; token: string }> {
    const tokenRef = { token };
    const all: SyncMessage[] = [];
    let pageToken: string | null = null;
    let pages = 0;
    while (true) {
      const u = new URL(`${this.baseUrl}/v1/messages`);
      u.searchParams.set("account_id", accountId);
      if (pageToken) u.searchParams.set("page_token", pageToken);
      const cacheKey = `${accountId}::${pageToken ?? ""}`;
      const cached = this.etagCache.get(cacheKey);
      const reqHeaders: Record<string, string> = {};
      if (cached) reqHeaders["If-None-Match"] = cached.etag;
      const resp = await this.requestWithRetry(u, { headers: reqHeaders }, tokenRef, onUnauthorized);
      if (resp.status === 304 && cached) {
        all.push(...cached.payload.messages);
        pages += 1;
        pageToken = cached.payload.next_page_token;
        if (!pageToken) break;
        continue;
      }
      if (resp.status !== 200) throw new Error(`workspace messages error ${resp.status}`);
      const data = (await resp.json()) as { messages?: RawMessage[]; next_page_token?: string | null };
      const mapped = (data.messages ?? []).map((m) => ({
        id: m.id,
        account_id: m.account_id,
        subject: m.subject,
        invite_method: extractInviteMethod(m.parts),
      }));
      const nextTok = data.next_page_token ?? null;
      const etag = resp.headers.get("etag");
      if (etag) this.etagCache.set(cacheKey, { etag, payload: { messages: mapped, next_page_token: nextTok } });
      all.push(...mapped);
      pages += 1;
      if (!nextTok) break;
      pageToken = nextTok;
    }
    return { messages: all, pages, token: tokenRef.token };
  }

  async fetchEvents(
    accountId: string,
    token: string,
    opts: { syncToken?: string; timeMin?: string },
    onUnauthorized?: () => Promise<string>,
  ): Promise<{ events: Array<Record<string, unknown>>; next_sync_token: string | null; token: string }> {
    const tokenRef = { token };
    const all: Array<Record<string, unknown>> = [];
    let pageToken: string | null = null;
    let nextSyncToken: string | null = null;
    while (true) {
      const u = new URL(`${this.baseUrl}/v1/events`);
      u.searchParams.set("account_id", accountId);
      if (opts.syncToken) {
        u.searchParams.set("sync_token", opts.syncToken);
      } else if (opts.timeMin) {
        u.searchParams.set("time_min", opts.timeMin);
      }
      if (pageToken) u.searchParams.set("page_token", pageToken);
      const resp = await this.requestWithRetry(u, {}, tokenRef, onUnauthorized);
      if (resp.status !== 200) throw new Error(`workspace events error ${resp.status}`);
      const data = (await resp.json()) as {
        events?: Array<Record<string, unknown>>;
        next_page_token?: string | null;
        next_sync_token?: string | null;
      };
      all.push(...(data.events ?? []));
      if (data.next_sync_token) nextSyncToken = data.next_sync_token;
      if (!data.next_page_token) break;
      pageToken = data.next_page_token;
    }
    return { events: all, next_sync_token: nextSyncToken, token: tokenRef.token };
  }

  async ackCheckpoint(
    accountId: string,
    checkpoint: string,
    token: string,
    idemKey?: string,
    onUnauthorized?: () => Promise<string>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const tokenRef = { token };
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (idemKey) headers["Idempotency-Key"] = idemKey;
    const resp = await this.requestWithRetry(
      new URL(`${this.baseUrl}/v1/sync/ack`),
      { method: "POST", headers, body: JSON.stringify({ account_id: accountId, checkpoint }) },
      tokenRef,
      onUnauthorized,
    );
    let body: Record<string, unknown> = {};
    try { body = (await resp.json()) as Record<string, unknown>; } catch {}
    return { status: resp.status, body };
  }
}
