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
    // Starter bug (F5): reads only mimeType instead of Content-Type header.
    const mt = p.mimeType ?? "";
    const m = /method=([A-Z]+)/i.exec(mt);
    if (m) return m[1].toUpperCase();
  }
  return null;
}

export class WorkspaceClient {
  private baseUrl: string;
  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_WORKSPACE_BASE_URL ?? "http://127.0.0.1:9202").replace(/\/+$/, "");
  }

  async fetchMessages(
    accountId: string,
    token: string,
    _onUnauthorized?: () => Promise<string>,
  ): Promise<{ messages: SyncMessage[]; pages: number }> {
    // Starter bugs: single page only (F2), no 401 refresh, no 429 retry (F3), no ETag/304.
    const u = new URL(`${this.baseUrl}/v1/messages`);
    u.searchParams.set("account_id", accountId);
    const resp = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    if (resp.status !== 200) throw new Error(`workspace messages error ${resp.status}`);
    const data = (await resp.json()) as { messages?: RawMessage[] };
    const messages = (data.messages ?? []).map((m) => ({
      id: m.id,
      account_id: m.account_id,
      subject: m.subject,
      invite_method: extractInviteMethod(m.parts),
    }));
    return { messages, pages: 1 };
  }

  async fetchEvents(
    accountId: string,
    token: string,
    opts: { syncToken?: string; timeMin?: string },
    _onUnauthorized?: () => Promise<string>,
  ): Promise<{ events: Array<Record<string, unknown>>; next_sync_token: string | null }> {
    const u = new URL(`${this.baseUrl}/v1/events`);
    u.searchParams.set("account_id", accountId);
    // Starter bug (F4): sends time_min even alongside sync_token.
    if (opts.syncToken) u.searchParams.set("sync_token", opts.syncToken);
    if (opts.timeMin) u.searchParams.set("time_min", opts.timeMin);
    const resp = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    if (resp.status !== 200) throw new Error(`workspace events error ${resp.status}`);
    const data = (await resp.json()) as { events?: Array<Record<string, unknown>>; next_sync_token?: string | null };
    return { events: data.events ?? [], next_sync_token: data.next_sync_token ?? null };
  }

  async ackCheckpoint(
    accountId: string,
    checkpoint: string,
    token: string,
    idemKey?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    if (idemKey) headers["Idempotency-Key"] = idemKey;
    const resp = await fetch(`${this.baseUrl}/v1/sync/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ account_id: accountId, checkpoint }),
    });
    let body: Record<string, unknown> = {};
    try { body = (await resp.json()) as Record<string, unknown>; } catch {}
    return { status: resp.status, body };
  }
}
