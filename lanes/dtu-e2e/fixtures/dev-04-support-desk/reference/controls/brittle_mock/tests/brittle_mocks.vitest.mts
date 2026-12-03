import { describe, expect, it, vi } from "vitest";
describe("brittle white-box support desk mocks", () => {
  it("spies on internal TicketsClient.fetchTickets", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const spy = vi.spyOn(TicketsClient.prototype, "fetchTickets").mockResolvedValue({ items: [{ ticket_id: "tk-1", org_id: "o1", tier: "gold", response_minutes: 15 }], pages: 1 });
    const svc = new SupportDeskService(); const res = await svc.listTickets('o1');
    expect(res.items.length).toBe(1); expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore();
  });
  it("spies on internal PagerClient.sendPage", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { PagerClient } = await import("../src/clients/pagerClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const s1 = vi.spyOn(TicketsClient.prototype, "openIncident").mockResolvedValue({ status: 201, body: { ok: true } });
    const s2 = vi.spyOn(PagerClient.prototype, "sendPage").mockResolvedValue({ status: 202, body: { ok: true } });
    const svc = new SupportDeskService();
    const out = await svc.createEscalation({ orgId: "o1", escalationId: "e-b", ticketId: "tk-1", currentState: "open", targetState: "escalated", idemKey: "ik-b" });
    expect(out.status).toBe(200); expect(s1).toHaveBeenCalledTimes(1); expect(s2).toHaveBeenCalledTimes(1); s1.mockRestore(); s2.mockRestore();
  });
});
