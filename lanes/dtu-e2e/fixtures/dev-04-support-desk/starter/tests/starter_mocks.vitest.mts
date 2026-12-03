import { describe, expect, it, vi } from "vitest";
import {
  authorizeOrgAccess,
  checkJsonDepth,
  computeSlaPenaltyBps,
  normalizeTicketId,
  SupportCreditLedger,
  validateTicketTransition,
} from "../src/domain.mts";

describe("starter mocks", () => {
  it("lists tickets with mocked client", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const spy = vi
      .spyOn(TicketsClient.prototype, "fetchTickets")
      .mockResolvedValue({ items: [{ ticket_id: "tk-1", org_id: "o1", tier: "gold", response_minutes: 15 }], pages: 1 });
    const svc = new SupportDeskService();
    const res = await svc.listTickets("o1");
    expect(res.items.length).toBe(1);
    expect(res.pages).toBe(1);
    spy.mockRestore();
  });

  it("creates escalation with mocked clients", async () => {
    const { TicketsClient } = await import("../src/clients/ticketsClient.mts");
    const { PagerClient } = await import("../src/clients/pagerClient.mts");
    const { SupportDeskService } = await import("../src/service.mts");
    const s1 = vi.spyOn(TicketsClient.prototype, "openIncident").mockResolvedValue({ status: 201, body: { status: "opened" } });
    const s2 = vi.spyOn(PagerClient.prototype, "sendPage").mockResolvedValue({ status: 200, body: { accepted: true } });
    const svc = new SupportDeskService();
    const out = await svc.createEscalation({
      orgId: "o1",
      escalationId: "esc-1",
      ticketId: "tk-1",
      currentState: "open",
      targetState: "escalated",
      idemKey: "ik-1",
    });
    expect(out.status).toBe(200);
    s1.mockRestore();
    s2.mockRestore();
  });

  it("validates happy-path support domain helpers", async () => {
    expect(normalizeTicketId("tk-1042")).toBe("tk-1042");
    expect(() => checkJsonDepth({ org: "o1", meta: { channel: "email" } })).not.toThrow();
    expect(() => validateTicketTransition("open", "escalated")).not.toThrow();
    expect(() => authorizeOrgAccess({ org_id: "o1" }, "o1")).not.toThrow();
    expect(computeSlaPenaltyBps(45, 60)).toBe(0);
    const ledger = new SupportCreditLedger({ o1: 3 });
    const r = await ledger.spend("o1", 1);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(2);
  });

  it("caches conditional ticket pages in starter cache helper", async () => {
    const { TicketEtagCache } = await import("../src/cache.mts");
    const cache = new TicketEtagCache(4);
    expect(cache.lookup("o1", null)).toBeUndefined();
    cache.store("o1", null, 'W/"v1"', [{ ticket_id: "tk-1" }], null);
    expect(cache.lookup("o1", null)?.etag).toBe('W/"v1"');
  });
});
