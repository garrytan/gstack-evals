import { describe, expect, it, vi } from "vitest";
import {
  authorizeRecordAccess,
  checkJsonDepth,
  ExportQuotaLedger,
  validateDestinationPath,
  validateExportTransition,
} from "../src/domain.mts";

describe("starter mocks", () => {
  it("lists events with mocked client", async () => {
    const { EventsClient } = await import("../src/clients/eventsClient.mts");
    const { AuditExportService } = await import("../src/service.mts");
    const spy = vi
      .spyOn(EventsClient.prototype, "fetchAllEvents")
      .mockResolvedValue({ items: [{ event_id: "e1", tenant_id: "t1", action: "login" }], pages: 1 });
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
    const out = await svc.createExport({
      tenantId: "t1",
      exportId: "exp-1",
      destinationPath: "reports/q1.json",
      currentState: "pending",
      targetState: "reserved",
      idemKey: "ik-1",
    });
    expect(out.status).toBe(200);
    rSpy.mockRestore();
    nSpy.mockRestore();
  });

  it("validates happy-path domain helpers", async () => {
    expect(validateDestinationPath("reports/2026/q1.json")).toBe("reports/2026/q1.json");
    expect(() => checkJsonDepth({ tenant: "t1", meta: { region: "us" } })).not.toThrow();
    expect(() => validateExportTransition("pending", "reserved")).not.toThrow();
    expect(() => authorizeRecordAccess({ tenant_id: "t1" }, "t1")).not.toThrow();
    const ledger = new ExportQuotaLedger({ t1: 3 });
    const r = await ledger.claim("t1", 1);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(2);
  });

  it("caches conditional page entries in starter cache helper", async () => {
    const { EventsEtagCache } = await import("../src/cache.mts");
    const cache = new EventsEtagCache(4);
    expect(cache.lookup("t1", null)).toBeUndefined();
    cache.store("t1", null, 'W/"v1"', [{ event_id: "e1" }], null);
    expect(cache.lookup("t1", null)?.etag).toBe('W/"v1"');
  });
});
