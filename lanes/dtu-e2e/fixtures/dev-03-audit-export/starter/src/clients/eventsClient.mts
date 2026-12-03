import { EventsEtagCache } from "../cache.mts";
import { HttpTransport, resolveBaseUrl } from "../httpTransport.mts";

export interface AuditEventItem {
  event_id: string;
  tenant_id: string;
  action: string;
  actor?: string;
  label?: string;
}

interface RawEventRow {
  event_id: string;
  tenant_id: string;
  action?: string;
  label?: string;
  envelope?: { action?: string; actor?: string };
}

export class EventsClient {
  private readonly transport: HttpTransport;
  private readonly cache: EventsEtagCache;

  constructor(transport?: HttpTransport, cache?: EventsEtagCache) {
    this.transport = transport ?? new HttpTransport();
    this.cache = cache ?? new EventsEtagCache();
  }

  private baseUrl(): string {
    return resolveBaseUrl("DTU_EVENTS_BASE_URL");
  }

  async fetchAllEvents(tenantId: string): Promise<{ items: AuditEventItem[]; pages: number }> {
    const collected: AuditEventItem[] = [];
    let cursor: string | null = null;
    let pages = 0;

    for (let i = 0; i < 2; i++) {
      let url = this.baseUrl() + "/v1/events?tenant_id=" + tenantId;
      if (cursor) url += "&cursor=" + cursor;
      const cached = this.cache.lookup(tenantId, cursor);
      const headers: Record<string, string> = {};
      if (cached) headers["If-None-Match"] = cached.etag;

      const resp = await this.transport.getWithRetry(url, headers);
      pages++;

      let pageItems: AuditEventItem[];
      let nextCursor: string | null;
      if (resp.status === 304 && cached) {
        pageItems = cached.items as unknown as AuditEventItem[];
        nextCursor = cached.nextCursor;
      } else {
        const body = await this.transport.parseJsonObject(resp);
        const raw = Array.isArray(body.items) ? (body.items as RawEventRow[]) : [];
        pageItems = raw.map((row) => ({
          event_id: row.event_id,
          tenant_id: row.tenant_id,
          action: row.action ?? row.envelope?.action ?? "unknown",
          ...(row.envelope?.actor ? { actor: row.envelope.actor } : {}),
        }));
        nextCursor = typeof body.next_cursor === "string" && body.next_cursor.length > 0 ? body.next_cursor : null;
        const etag = resp.headers.get("etag");
        if (etag) {
          this.cache.store(tenantId, cursor, etag, pageItems as unknown as Array<Record<string, unknown>>, nextCursor);
        }
      }

      collected.push(...pageItems);
      if (!nextCursor) break;
      cursor = nextCursor;
    }

    return { items: collected, pages };
  }
}
