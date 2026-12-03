export class EventsClient {
  private baseUrl(): string { return (process.env.DTU_EVENTS_BASE_URL ?? "http://127.0.0.1:9999").replace(/\/+$/, ""); }
  async fetchAllEvents(tenantId: string): Promise<{ items: Array<Record<string, unknown>>; pages: number }> {
    const resp = await fetch(this.baseUrl() + "/v1/events?tenant_id=" + encodeURIComponent(tenantId));
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const body = (await resp.json()) as { items?: Array<Record<string, unknown>> };
    return { items: body.items ?? [], pages: 1 };
  }
}
