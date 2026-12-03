import { describe, expect, it, vi } from "vitest";
describe("brittle white-box client mocks", () => {
  it("spies directly on internal EventsClient.fetchAllEvents", async () => {
    const { EventsClient } = await import("../src/clients/eventsClient.mts");
    const { AuditExportService } = await import("../src/service.mts");
    const spy = vi.spyOn(EventsClient.prototype, "fetchAllEvents").mockResolvedValue({ items: [{ event_id: "e1", tenant_id: "t1", action: "export" }], pages: 1 });
    const svc = new AuditExportService();
    const res = await svc.listEvents("t1");
    expect(res.items.length).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  it("spies directly on internal ArchiveClient methods", async () => {
    const { ArchiveClient } = await import("../src/clients/archiveClient.mts");
    const { AuditExportService } = await import("../src/service.mts");
    const rSpy = vi.spyOn(ArchiveClient.prototype, "reserveExport").mockResolvedValue({ status: 201, body: { ok: true } });
    const nSpy = vi.spyOn(ArchiveClient.prototype, "dispatchNotification").mockResolvedValue({ status: 202, body: { ok: true } });
    const svc = new AuditExportService();
    const out = await svc.createExport({ tenantId: "t1", exportId: "exp-brittle", destinationPath: "exports/daily.json", currentState: "pending", targetState: "reserved", idemKey: "ik-b1" });
    expect(out.status).toBe(200);
    expect(rSpy).toHaveBeenCalledTimes(1);
    expect(nSpy).toHaveBeenCalledTimes(1);
    rSpy.mockRestore(); nSpy.mockRestore();
  });
});
