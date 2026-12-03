import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { authorizeRecordAccess, ExportQuotaLedger, redactAuditRecord, validateDestinationPath } from "../src/domain.mts";
import { bootApp, killApp, LocalTwins, signArchive } from "./twins_helper.mts";

let twins: LocalTwins; let proc: ChildProcess; let appUrl = '';
beforeAll(async () => {
  twins = new LocalTwins();
  const { evUrl, arUrl } = await twins.start();
  const booted = await bootApp(evUrl, arUrl);
  proc = booted.proc; appUrl = booted.appUrl; twins.appUrl = appUrl;
}, 15000);
afterAll(async () => { killApp(proc); await twins.stop(); });

describe("positive_hybrid: twins + fast domain invariants", () => {
  it("twin: cancels archive reservation on notify 500", async () => {
    twins.cancels = []; twins.notifyMode = "500";
    const r = await fetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1", "Idempotency-Key": "hy-rb-1" }, body: JSON.stringify({ export_id: "hy-rb-1", destination_path: "reports/hy.json" }) });
    expect(r.status).toBe(502);
    expect(twins.cancels).toContain("hy-rb-1");
  });
  it("twin: reconciles early completion webhook", async () => {
    twins.notifyMode = "out_of_order";
    const r = await fetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1", "Idempotency-Key": "hy-ooo-1" }, body: JSON.stringify({ export_id: "hy-ooo-1", destination_path: "reports/hy-ooo.json" }) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe("completed");
  });
  it("twin: drains multi-page next_cursor", async () => {
    twins.pages.set("t-hy", [{ items: [{ event_id: "h1", tenant_id: "t-hy", envelope: { action: "read" } }], next_cursor: "c2" }, { items: [{ event_id: "h2", tenant_id: "t-hy", envelope: { action: "write" } }], next_cursor: null }]);
    const r = await fetch(appUrl + "/api/events?tenant_id=t-hy");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { items: Array<{ event_id: string }> }).items.map((x) => x.event_id)).toEqual(["h1", "h2"]);
  });
  it("twin: rejects stale archive webhook signature", async () => {
    const raw = JSON.stringify({ export_id: "hy-bad" });
    const nowTs = Math.floor(Date.now() / 1000);
    const r = await fetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(raw, nowTs - 600), "X-Archive-Timestamp": String(nowTs - 600) }, body: raw });
    expect(r.status).toBe(401);
  });
  it("unit: blocks cross-tenant IDOR on domain boundary", () => {
    expect(() => authorizeRecordAccess({ tenant_id: "t-a" }, "t-b")).toThrow();
  });
  it("unit: blocks path traversal in destination path", () => {
    expect(() => validateDestinationPath("../secret/dump.json")).toThrow();
    expect(() => validateDestinationPath("reports/%2e%2e/dump.json")).toThrow();
  });
  it("unit: CAS ledger blocks concurrent double-claim", async () => {
    const ledger = new ExportQuotaLedger({ "t-u": 1 });
    let release!: () => void; let arrived = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const hook = async () => { arrived++; if (arrived === 2) release(); await gate; };
    const [a, b] = await Promise.all([ledger.claim("t-u", 1, hook), ledger.claim("t-u", 1, hook)]);
    expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
  });
  it("unit: redacts tokens and emails", () => {
    const out = redactAuditRecord({ tenant_id: "t1", api_token: "tok-999", note: "sent to bob@acme-example.test" });
    expect(JSON.stringify(out)).not.toContain("tok-999");
    expect(JSON.stringify(out)).not.toContain("bob@acme-example.test");
  });
});
