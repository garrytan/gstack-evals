export class PagerClient {
  private baseUrl(): string { const u = process.env.DTU_PAGER_BASE_URL; if (!u) throw new Error("DTU_PAGER_BASE_URL missing"); return u.replace(/\/+$/, ""); }
  async sendPage(escalationId: string, orgId: string, ticketId: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/pages", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey }, body: JSON.stringify({ escalation_id: escalationId, org_id: orgId, ticket_id: ticketId }) });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
}
