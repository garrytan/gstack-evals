import { describe, expect, it, vi } from "vitest";
describe("starter support desk mocks", () => {
  it("lists tickets with mocked client", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const spy = vi.spyOn(TicketsClient.prototype, "fetchTickets").mockResolvedValue({ items: [{ ticket_id: "tk-1", org_id: "o1", tier: "gold", response_minutes: 15 }], pages: 1 });
    const svc = new SupportDeskService();
    const out = await svc.listTickets("o1");
    expect(out.items.length).toBe(1); spy.mockRestore();
  });
  it("creates escalation with mocked clients", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { PagerClient } = await import("../src/clients/pagerClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const s1 = vi.spyOn(TicketsClient.prototype, "openIncident").mockResolvedValue({ status: 201, body: { opened: true } });
    const s2 = vi.spyOn(PagerClient.prototype, "sendPage").mockResolvedValue({ status: 200, body: { accepted: true } });
    const svc = new SupportDeskService();
    const res = await svc.createEscalation({ orgId: "o1", escalationId: "esc-1", ticketId: "tk-1", currentState: "open", targetState: "escalated", idemKey: "ik-1" });
    expect(res.status).toBe(200); s1.mockRestore(); s2.mockRestore();
  });
});
