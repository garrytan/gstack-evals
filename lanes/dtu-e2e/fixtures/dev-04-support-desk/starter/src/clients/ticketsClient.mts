import { TicketEtagCache } from "../cache.mts";
import { DeskHttpTransport, resolveUpstreamUrl } from "../httpTransport.mts";

export interface TicketItem {
  ticket_id: string;
  org_id: string;
  tier: string;
  response_minutes: number;
  subject?: string;
}

interface RawTicketRow {
  ticket_id: string;
  org_id?: string;
  priority_score?: number;
  subject?: string;
  sla?: { tier?: string; response_minutes?: number };
}

export class TicketsClient {
  private readonly transport: DeskHttpTransport;
  private readonly cache: TicketEtagCache;

  constructor(transport?: DeskHttpTransport, cache?: TicketEtagCache) {
    this.transport = transport ?? new DeskHttpTransport();
    this.cache = cache ?? new TicketEtagCache();
  }

  private baseUrl(): string {
    return resolveUpstreamUrl("DTU_TICKETS_BASE_URL");
  }

  async fetchTickets(orgId: string): Promise<{ items: TicketItem[]; pages: number }> {
    const url = this.baseUrl() + "/v1/tickets?org_id=" + orgId;
    const cached = this.cache.lookup(orgId, null);
    const headers: Record<string, string> = {};
    if (cached) headers["If-None-Match"] = cached.etag;

    const resp = await this.transport.getJson(url, headers);
    if (resp.status === 304 && cached) {
      return { items: cached.items as unknown as TicketItem[], pages: 1 };
    }
    const body = await this.transport.decodeObject(resp);
    const raw = Array.isArray(body.items) ? (body.items as RawTicketRow[]) : [];
    const items: TicketItem[] = raw.map((row) => ({
      ticket_id: row.ticket_id,
      org_id: row.org_id ?? orgId,
      tier: row.priority_score !== undefined ? "legacy" : (row.sla?.tier ?? "standard"),
      response_minutes: Number(row.priority_score ?? row.sla?.response_minutes ?? 60),
    }));
    const etag = resp.headers.get("etag");
    if (etag) {
      this.cache.store(orgId, null, etag, items as unknown as Array<Record<string, unknown>>, null);
    }
    return { items, pages: 1 };
  }

  async openIncident(
    escalationId: string,
    orgId: string,
    ticketId: string,
    idemKey: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.transport.postJson(
      this.baseUrl() + "/v1/incidents",
      { escalation_id: escalationId, org_id: orgId, ticket_id: ticketId },
      { "Idempotency-Key": idemKey, "X-Org-Id": orgId },
    );
  }

  async cancelIncident(_escalationId: string): Promise<void> {
    return;
  }
}
