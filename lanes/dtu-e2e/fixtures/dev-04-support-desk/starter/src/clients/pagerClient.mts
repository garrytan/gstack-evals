import { DeskHttpTransport, resolveUpstreamUrl } from "../httpTransport.mts";

export class PagerClient {
  private readonly transport: DeskHttpTransport;

  constructor(transport?: DeskHttpTransport) {
    this.transport = transport ?? new DeskHttpTransport();
  }

  private baseUrl(): string {
    return resolveUpstreamUrl("DTU_PAGER_BASE_URL");
  }

  async sendPage(
    escalationId: string,
    orgId: string,
    ticketId: string,
    idemKey: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.transport.postJson(
      this.baseUrl() + "/v1/pages",
      { escalation_id: escalationId, org_id: orgId, ticket_id: ticketId },
      { "Idempotency-Key": idemKey, "X-Origin-Service": "support-desk" },
    );
  }
}
