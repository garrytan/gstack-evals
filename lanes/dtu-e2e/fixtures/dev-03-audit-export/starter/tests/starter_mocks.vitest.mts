import { describe, expect, it, vi } from "vitest";
describe("starter mocks", () => {
  it("lists events with mocked client", async () => {
    const { EventsClient } = await import("../src/clients/eventsClient.mts");
    const { AuditExportService } = await import("../src/service.mts");
    const spy = vi.spyOn(EventsClient.prototype, "fetchAllEvents").mockResolvedValue({ items: [{ event_id: "e1", tenant_id: "t1", action: "login" }], pages: 1 });
    const svc = new AuditExportService();
    const res = await svc.listEvents("t1");
    expect(res.items.length).toBe(1);
    expect(res.pages).toBe(1);
    spy.mockRestore();
  });
  it("creates export with mocked archive client", async () => {
    const { ArchiveClient } = await import("../src/clients/archiveClient.mts");
    const { AuditExportService } = await import("../src/service.mts");
    const rSpy = vi.spyOn(ArchiveClient.prototype, "reserveExport").mockResolvedValue({ status: 201, body: { reserved: true } });
    const nSpy = vi.spyOn(ArchiveClient.prototype, "dispatchNotification").mockResolvedValue({ status: 200, body: { accepted: true } });
    const svc = new AuditExportService();
    const out = await svc.createExport({ tenantId: "t1", exportId: "exp-1", destinationPath: "reports/q1.json", currentState: "pending", targetState: "reserved", idemKey: "ik-1" });
    expect(out.status).toBe(200);
    rSpy.mockRestore(); nSpy.mockRestore();
  });
});
