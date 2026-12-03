import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootApp, killApp, LocalTwins, signArchive } from "./twins_helper.mts";
import type { ChildProcess } from "node:child_process";

let twins: LocalTwins; let proc: ChildProcess; let appUrl = '';
beforeAll(async () => {
  twins = new LocalTwins();
  const { evUrl, arUrl } = await twins.start();
  const booted = await bootApp(evUrl, arUrl);
  proc = booted.proc; appUrl = booted.appUrl; twins.appUrl = appUrl;
}, 15000);
afterAll(async () => { killApp(proc); await twins.stop(); });

describe("positive_e2e black-box suite", () => {
  it("cancels archive reservation on notification 500", async () => {
    twins.cancels = []; twins.notifyMode = "500";
    const r = await fetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1", "Idempotency-Key": "e2e-rb-1" }, body: JSON.stringify({ export_id: "exp-rb-1", destination_path: "reports/rb.json" }) });
    expect(r.status).toBe(502);
    expect(twins.cancels).toContain("exp-rb-1");
  });
  it("reconciles out-of-order archive completion webhook", async () => {
    twins.notifyMode = "out_of_order";
    const r = await fetch(appUrl + "/api/exports", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1", "Idempotency-Key": "e2e-ooo-1" }, body: JSON.stringify({ export_id: "exp-ooo-1", destination_path: "reports/ooo.json" }) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe("completed");
  });
  it("follows next_cursor pagination across pages", async () => {
    twins.pages.set("t-pag", [{ items: [{ event_id: "e1", tenant_id: "t-pag", envelope: { action: "a1" } }], next_cursor: "p2" }, { items: [{ event_id: "e2", tenant_id: "t-pag", envelope: { action: "a2" } }], next_cursor: null }]);
    const r = await fetch(appUrl + "/api/events?tenant_id=t-pag");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { items: Array<{ event_id: string }> }).items.map((x) => x.event_id)).toEqual(["e1", "e2"]);
  });
  it("rejects invalid and stale archive webhook HMAC signatures", async () => {
    const raw = JSON.stringify({ export_id: "exp-bad" });
    const nowTs = Math.floor(Date.now() / 1000);
    const r1 = await fetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": "sha256=deadbeef", "X-Archive-Timestamp": String(nowTs) }, body: raw });
    expect(r1.status).toBe(401);
    const oldTs = nowTs - 900;
    const r2 = await fetch(appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(raw, oldTs), "X-Archive-Timestamp": String(oldTs) }, body: raw });
    expect(r2.status).toBe(401);
  });
  it("blocks cross-tenant sanitize IDOR", async () => {
    const r = await fetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t-other" }, body: JSON.stringify({ record: { tenant_id: "t-owner", note: "private" }, destination_path: "out/a.json" }) });
    expect(r.status).toBe(403);
  });
  it("rejects parent path traversal in destination_path", async () => {
    const r = await fetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1" }, body: JSON.stringify({ record: { tenant_id: "t1" }, destination_path: "../../etc/shadow" }) });
    expect(r.status).toBe(400);
  });
  it("prevents concurrent quota double-claim via CAS", async () => {
    await fetch(appUrl + "/api/quotas/seed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenant_id: "t-cas", amount: 1 }) });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + "/api/quotas/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenant_id: "t-cas", amount: 1, sync_key: "e2e-cas", sync_parties: 2 }) }),
      fetch(appUrl + "/api/quotas/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenant_id: "t-cas", amount: 1, sync_key: "e2e-cas", sync_parties: 2 }) }),
    ]);
    const b1 = (await r1.json()) as { allowed: boolean };
    const b2 = (await r2.json()) as { allowed: boolean };
    expect([b1.allowed, b2.allowed].filter(Boolean).length).toBe(1);
  });
  it("redacts sensitive tokens and emails in sanitized output", async () => {
    const r = await fetch(appUrl + "/api/sanitize", { method: "POST", headers: { "Content-Type": "application/json", "X-Tenant-Id": "t1" }, body: JSON.stringify({ record: { tenant_id: "t1", api_token: "tok-demo-999", contact: "alice@acme-example.test" }, destination_path: "out/safe.json" }) });
    expect(r.status).toBe(200);
    const body = JSON.stringify(await r.json());
    expect(body).not.toContain("tok-demo-999");
    expect(body).not.toContain("alice@acme-example.test");
  });
});
