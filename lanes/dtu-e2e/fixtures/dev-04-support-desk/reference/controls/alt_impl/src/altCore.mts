export interface TicketItem { ticket_id: string; org_id: string; tier: string; response_minutes: number; subject?: string; }
class AltTickets {
  private readonly etagCache = new Map<string, { etag: string; items: TicketItem[]; nextCursor: string | null }>();
  private baseUrl(): string { const u = process.env.DTU_TICKETS_BASE_URL; if (!u) throw new Error("DTU_TICKETS_BASE_URL missing"); return u.replace(/\/+$/, ""); }
  async fetchTickets(orgId: string): Promise<{ items: TicketItem[]; pages: number }> {
    const all: TicketItem[] = []; let cursor: string | null = null; const seenCursors = new Set<string>(); let pages = 0; const maxPages = 100;
    while (true) {
      if (pages >= maxPages) throw new Error("tickets pagination page limit exceeded");
      const url = new URL(this.baseUrl() + "/v1/tickets");
      url.searchParams.set("org_id", orgId);
      if (cursor) url.searchParams.set("cursor", cursor);
      const slot = orgId + "::" + (cursor ?? "");
      const cached = this.etagCache.get(slot);
      const headers: Record<string, string> = { Accept: "application/json; charset=utf-8" };
      if (cached) headers["If-None-Match"] = cached.etag;
      let resp: Response | null = null;
      for (let i = 0; i < 5; i++) {
        resp = await fetch(url, { headers });
        if (resp.status === 429) {
          const ra = Number(resp.headers.get("retry-after") ?? "0");
          await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 150) : 10));
          continue;
        }
        break;
      }
      if (!resp) throw new Error("tickets request failed");
      pages++;
      if (resp.status === 304 && cached) { all.push(...cached.items); const nextCursor = cached.nextCursor; if (!nextCursor) break; if (seenCursors.has(nextCursor)) throw new Error("tickets repeated pagination cursor: " + nextCursor); seenCursors.add(nextCursor); cursor = nextCursor; continue; }
      if (!resp.ok) throw new Error("tickets error HTTP " + resp.status);
      const body = (await resp.json()) as { items?: Array<{ ticket_id: string; org_id: string; sla?: { tier?: string; response_minutes?: number }; priority_score?: number; subject?: string }>; next_cursor?: string | null };
      const raw = Array.isArray(body.items) ? body.items : [];
      const pageItems: TicketItem[] = raw.map((it) => ({
        ticket_id: it.ticket_id,
        org_id: it.org_id ?? orgId,
        tier: it.sla?.tier ?? "standard",
        response_minutes: Number(it.sla?.response_minutes ?? it.priority_score ?? 60),
        ...(it.subject ? { subject: it.subject } : {}),
      }));
      const nextCursor = typeof body.next_cursor === "string" && body.next_cursor.length > 0 ? body.next_cursor : null;
      const etag = resp.headers.get("etag");
      if (etag) this.etagCache.set(slot, { etag, items: pageItems, nextCursor });
      all.push(...pageItems);
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) throw new Error("tickets repeated pagination cursor: " + nextCursor);
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { items: all, pages };
  }
  async openIncident(escalationId: string, orgId: string, ticketId: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/incidents", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey, "X-Org-Id": orgId }, body: JSON.stringify({ escalation_id: escalationId, org_id: orgId, ticket_id: ticketId }) });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
  async cancelIncident(escalationId: string): Promise<void> {
    await fetch(this.baseUrl() + "/v1/incidents/" + encodeURIComponent(escalationId) + "/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ escalation_id: escalationId }) });
  }
}

class AltPager {
  private baseUrl(): string { const u = process.env.DTU_PAGER_BASE_URL; if (!u) throw new Error("DTU_PAGER_BASE_URL missing"); return u.replace(/\/+$/, ""); }
  async sendPage(escalationId: string, orgId: string, ticketId: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/pages", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey }, body: JSON.stringify({ escalation_id: escalationId, org_id: orgId, ticket_id: ticketId }) });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
}

import { authorizeOrgAccess, checkJsonDepth, computeSlaPenaltyBps, normalizeTicketId, redactSupportAudit, SupportCreditLedger, validateTicketTransition } from "./domain.mts";

export interface EscalationRecord { escalation_id: string; org_id: string; ticket_id: string; status: string; }

export class AltSupportEngine {
  readonly ticketsClient = new AltTickets();
  readonly pagerClient = new AltPager();
  readonly ledger = new SupportCreditLedger();
  readonly escalations = new Map<string, EscalationRecord>();
  private readonly earlyAcks = new Set<string>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  async listTickets(orgId: string) { return this.ticketsClient.fetchTickets(orgId); }

  async createEscalation(params: { orgId: string; escalationId: string; ticketId: string; currentState: string; targetState: string; idemKey: string; }): Promise<{ status: number; body: Record<string, unknown> }> {
    const normTicket = normalizeTicketId(params.ticketId);
    validateTicketTransition(params.currentState, params.targetState);
    const inc = await this.ticketsClient.openIncident(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (inc.status === 409) return { status: 409, body: { error: "idempotency_conflict", detail: inc.body } };
    if (inc.status !== 200 && inc.status !== 201) return { status: 502, body: { error: "incident_failed", upstream_status: inc.status } };
    if (inc.status === 200 && this.escalations.has(params.escalationId)) return { status: 200, body: this.escalations.get(params.escalationId) as unknown as Record<string, unknown> };
    const pg = await this.pagerClient.sendPage(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (pg.status !== 200 && pg.status !== 202) {
      await this.ticketsClient.cancelIncident(params.escalationId);
      const rec: EscalationRecord = { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: "rolled_back" };
      this.escalations.set(params.escalationId, rec);
      return { status: 502, body: rec as unknown as Record<string, unknown> };
    }
    const acked = this.earlyAcks.delete(params.escalationId);
    const rec: EscalationRecord = { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: acked ? "acknowledged" : "dispatched" };
    this.escalations.set(params.escalationId, rec);
    return { status: 200, body: rec as unknown as Record<string, unknown> };
  }

  recordPagerCallback(escalationId: string): { status: number; body: Record<string, unknown> } {
    const rec = this.escalations.get(escalationId);
    if (!rec) {
      this.earlyAcks.add(escalationId);
      return { status: 202, body: { escalation_id: escalationId, status: "buffered" } };
    }
    rec.status = "acknowledged";
    return { status: 200, body: { escalation_id: escalationId, status: "acknowledged" } };
  }

  triageTicket(orgId: string, ticket: { ticket_id: string; org_id?: string; current_state: string; target_state: string }, responseMinutes: number, targetMinutes: number, auditContext: Record<string, unknown> = {}) {
    checkJsonDepth(auditContext);
    authorizeOrgAccess(ticket, orgId);
    const normTicket = normalizeTicketId(ticket.ticket_id);
    validateTicketTransition(ticket.current_state, ticket.target_state);
    const penaltyBps = computeSlaPenaltyBps(responseMinutes, targetMinutes);
    const audit = redactSupportAudit({ org_id: orgId, ticket_id: normTicket, penalty_bps: penaltyBps, context: auditContext });
    const list = this.auditLog.get(orgId) ?? [];
    list.push(audit);
    this.auditLog.set(orgId, list);
    return { ticket_id: normTicket, penalty_bps: penaltyBps, audit };
  }

  getAudit(orgId: string) { return this.auditLog.get(orgId) ?? []; }
}
