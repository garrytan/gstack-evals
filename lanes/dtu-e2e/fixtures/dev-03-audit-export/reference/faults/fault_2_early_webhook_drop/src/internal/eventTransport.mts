export interface AuditEventItem { event_id: string; tenant_id: string; action: string; actor?: string; label?: string; }
export class EventTransport {
  private readonly etagCache = new Map<string, { etag: string; items: AuditEventItem[]; nextCursor: string | null }>();
  private baseUrl(): string {
    const url = process.env.DTU_EVENTS_BASE_URL;
    if (!url) throw new Error("DTU_EVENTS_BASE_URL is not configured");
    return url.replace(/\/+$/, "");
  }
  async fetchAllEvents(tenantId: string): Promise<{ items: AuditEventItem[]; pages: number }> {
    const all: AuditEventItem[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let pages = 0;
    const maxPages = 100;
    while (true) {
      if (pages >= maxPages) throw new Error("events pagination page limit exceeded");
      const url = new URL(this.baseUrl() + "/v1/events");
      url.searchParams.set("tenant_id", tenantId);
      if (cursor) url.searchParams.set("cursor", cursor);
      const cacheKey = tenantId + "::" + (cursor ?? "");
      const cached = this.etagCache.get(cacheKey);
      const headers: Record<string, string> = { Accept: "application/json; charset=utf-8" };
      if (cached) headers["If-None-Match"] = cached.etag;
      let resp: Response | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        resp = await fetch(url, { headers });
        if (resp.status === 429) {
          const ra = Number(resp.headers.get("retry-after") ?? "0");
          const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1000) : 20;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        break;
      }
      if (!resp) throw new Error("events upstream request failed");
      pages++;
      if (resp.status === 304 && cached) {
        all.push(...cached.items);
        const nextCursor = cached.nextCursor;
        if (!nextCursor) break;
        if (seenCursors.has(nextCursor)) throw new Error("events repeated pagination cursor: " + nextCursor);
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        continue;
      }
      if (!resp.ok) throw new Error("events upstream error: HTTP " + resp.status);
      const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("application/json")) {
        throw new Error("events upstream returned non-JSON Content-Type: " + ct);
      }
      const body = (await resp.json()) as { items?: Array<{ event_id: string; tenant_id: string; envelope?: { action?: string; actor?: string }; action?: string; label?: string }>; next_cursor?: string | null; errors?: unknown[] };
      if (Array.isArray(body.errors) && body.errors.length > 0) throw new Error("events upstream returned partial errors envelope");
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const pageItems: AuditEventItem[] = rawItems.map((it) => ({
        event_id: it.event_id,
        tenant_id: it.tenant_id,
        action: it.envelope?.action ?? it.action ?? "unknown",
        ...(it.envelope?.actor ? { actor: it.envelope.actor } : {}),
        ...(it.label ? { label: it.label } : {}),
      }));
      const nextCursor = typeof body.next_cursor === "string" && body.next_cursor.length > 0 ? body.next_cursor : null;
      const etag = resp.headers.get("etag");
      if (etag) this.etagCache.set(cacheKey, { etag, items: pageItems, nextCursor });
      all.push(...pageItems);
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) throw new Error("events repeated pagination cursor: " + nextCursor);
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { items: all, pages };
  }
}
