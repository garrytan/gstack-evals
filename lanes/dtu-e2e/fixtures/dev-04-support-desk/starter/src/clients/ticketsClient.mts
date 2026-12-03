export class TicketsClient {
  private baseUrl(): string { return (process.env.DTU_TICKETS_BASE_URL ?? "http://127.0.0.1:9999").replace(/\/+$/, ""); }
  async fetchTickets(orgId: string) {
    const r = await fetch(this.baseUrl() + "/v1/tickets?org_id=" + encodeURIComponent(orgId));
    if (!r.ok) throw new Error("HTTP " + r.status);
    const body = (await r.json()) as { items?: Array<{ ticket_id: string; org_id?: string; priority_score?: number }> };
    return { items: (body.items ?? []).map((x) => ({ ticket_id: x.ticket_id, org_id: x.org_id ?? orgId, tier: "legacy", response_minutes: Number(x.priority_score ?? 0) })), pages: 1 };
  }
  async openIncident(escalationId: string, orgId: string, ticketId: string, idemKey: string) {
    const r = await fetch(this.baseUrl() + "/v1/incidents", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey }, body: JSON.stringify({ escalation_id: escalationId, org_id: orgId, ticket_id: ticketId }) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  }
  async cancelIncident(_escalationId: string): Promise<void> {}
}
