import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { authorizeOrgAccess, redactSupportAudit, SupportCreditLedger, validateTicketTransition } from "../src/domain.mts";
import { bootApp, killApp, LocalTwins, signPager } from "./twins_helper.mts";
let twins: LocalTwins; let proc: ChildProcess; let appUrl = '';
beforeAll(async () => { twins = new LocalTwins(); const { tkUrl, pgUrl } = await twins.start(); const b = await bootApp(tkUrl, pgUrl); proc = b.proc; appUrl = b.appUrl; twins.appUrl = appUrl; }, 15000);
afterAll(async () => { killApp(proc); await twins.stop(); });
describe("dev-04 positive_hybrid", () => {
  it("twin: cancels incident on pager 500", async () => {
    twins.cancels = []; twins.pagerMode = "500";
    const r = await fetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1", "Idempotency-Key": "hy-rb" }, body: JSON.stringify({ escalation_id: "hy-esc-rb", ticket_id: "tk-1" }) });
    expect(r.status).toBe(502); expect(twins.cancels).toContain("hy-esc-rb");
  });
  it("twin: reconciles early pager ack", async () => {
    twins.pagerMode = "out_of_order";
    const r = await fetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1", "Idempotency-Key": "hy-ooo" }, body: JSON.stringify({ escalation_id: "hy-esc-ooo", ticket_id: "tk-1" }) });
    expect(r.status).toBe(200); expect(((await r.json()) as { status: string }).status).toBe("acknowledged");
  });
  it("twin: drains multi-page next_cursor", async () => {
    twins.pages.set("o-hy", [{ items: [{ ticket_id: "h1", org_id: "o-hy", sla: { tier: "gold", response_minutes: 10 } }], next_cursor: "c2" }, { items: [{ ticket_id: "h2", org_id: "o-hy", sla: { tier: "gold", response_minutes: 20 } }], next_cursor: null }]);
    const r = await fetch(appUrl + "/api/tickets?org_id=o-hy");
    expect(r.status).toBe(200); expect(((await r.json()) as { items: Array<{ ticket_id: string }> }).items.map((x) => x.ticket_id)).toEqual(["h1", "h2"]);
  });
  it("twin: rejects stale pager HMAC", async () => {
    const raw = JSON.stringify({ escalation_id: "hy-bad" }); const ts = Math.floor(Date.now() / 1000) - 700;
    const r = await fetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(raw, ts), "X-Pager-Timestamp": String(ts) }, body: raw });
    expect(r.status).toBe(401);
  });
  it("unit: blocks cross-org IDOR", () => { expect(() => authorizeOrgAccess({ org_id: "o-a" }, "o-b")).toThrow(); });
  it("unit: blocks closed -> escalated bypass", () => { expect(() => validateTicketTransition("closed", "escalated")).toThrow(); });
  it("unit: CAS ledger blocks concurrent double-spend", async () => {
    const ledger = new SupportCreditLedger({ "o-u": 1 });
    let release!: () => void; let arrived = 0; const gate = new Promise<void>((r) => { release = r; });
    const hook = async () => { arrived++; if (arrived === 2) release(); await gate; };
    const [a, b] = await Promise.all([ledger.spend("o-u", 1, hook), ledger.spend("o-u", 1, hook)]);
    expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
  });
  it("unit: redacts phone, token, and email", () => {
    const s = JSON.stringify(redactSupportAudit({ phone: "555-0100", auth_token: "tok-1", note: "bob@acme-example.test" }));
    expect(s).not.toContain("555-0100"); expect(s).not.toContain("tok-1"); expect(s).not.toContain("bob@acme-example.test");
  });
});
