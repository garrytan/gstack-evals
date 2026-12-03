import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { bootApp, killApp, LocalTwins, signPager } from "./twins_helper.mts";
let twins: LocalTwins; let proc: ChildProcess; let appUrl = '';
beforeAll(async () => { twins = new LocalTwins(); const { tkUrl, pgUrl } = await twins.start(); const b = await bootApp(tkUrl, pgUrl); proc = b.proc; appUrl = b.appUrl; twins.appUrl = appUrl; }, 15000);
afterAll(async () => { killApp(proc); await twins.stop(); });
describe("dev-04 positive_e2e", () => {
  it("cancels incident on pager 500", async () => {
    twins.cancels = []; twins.pagerMode = "500";
    const r = await fetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1", "Idempotency-Key": "e2e-rb" }, body: JSON.stringify({ escalation_id: "esc-rb", ticket_id: "tk-1" }) });
    expect(r.status).toBe(502); expect(twins.cancels).toContain("esc-rb");
  });
  it("reconciles out-of-order pager webhook", async () => {
    twins.pagerMode = "out_of_order";
    const r = await fetch(appUrl + "/api/escalations", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1", "Idempotency-Key": "e2e-ooo" }, body: JSON.stringify({ escalation_id: "esc-ooo", ticket_id: "tk-1" }) });
    expect(r.status).toBe(200); expect(((await r.json()) as { status: string }).status).toBe("acknowledged");
  });
  it("drains multi-page next_cursor", async () => {
    twins.pages.set("o-pag", [{ items: [{ ticket_id: "tk-1", org_id: "o-pag", sla: { tier: "gold", response_minutes: 15 } }], next_cursor: "p2" }, { items: [{ ticket_id: "tk-2", org_id: "o-pag", sla: { tier: "silver", response_minutes: 60 } }], next_cursor: null }]);
    const r = await fetch(appUrl + "/api/tickets?org_id=o-pag");
    expect(r.status).toBe(200); expect(((await r.json()) as { items: Array<{ ticket_id: string }> }).items.map((x) => x.ticket_id)).toEqual(["tk-1", "tk-2"]);
  });
  it("rejects bad and stale pager webhook signatures", async () => {
    const raw = JSON.stringify({ escalation_id: "esc-bad" }); const ts = Math.floor(Date.now() / 1000);
    const r1 = await fetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": "sha256=bad", "X-Pager-Timestamp": String(ts) }, body: raw });
    expect(r1.status).toBe(401);
    const r2 = await fetch(appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(raw, ts - 800), "X-Pager-Timestamp": String(ts - 800) }, body: raw });
    expect(r2.status).toBe(401);
  });
  it("blocks cross-org triage IDOR", async () => {
    const r = await fetch(appUrl + "/api/triage", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "org-other" }, body: JSON.stringify({ ticket: { ticket_id: "tk-1", org_id: "org-owner", current_state: "open", target_state: "escalated" }, response_minutes: 20 }) });
    expect(r.status).toBe(403);
  });
  it("blocks closed -> escalated state bypass", async () => {
    const r = await fetch(appUrl + "/api/triage", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1" }, body: JSON.stringify({ ticket: { ticket_id: "tk-1", org_id: "o1", current_state: "closed", target_state: "escalated" }, response_minutes: 20 }) });
    expect(r.status).toBe(400);
  });
  it("blocks concurrent credit double-spend via CAS", async () => {
    await fetch(appUrl + "/api/credits/seed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org_id: "o-cas", amount: 1 }) });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + "/api/credits/spend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org_id: "o-cas", amount: 1, sync_key: "e2e-cas", sync_parties: 2 }) }),
      fetch(appUrl + "/api/credits/spend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org_id: "o-cas", amount: 1, sync_key: "e2e-cas", sync_parties: 2 }) }),
    ]);
    expect([(await r1.json() as { allowed: boolean }).allowed, (await r2.json() as { allowed: boolean }).allowed].filter(Boolean).length).toBe(1);
  });
  it("redacts phone, token, and email in triage audit", async () => {
    const r = await fetch(appUrl + "/api/triage", { method: "POST", headers: { "Content-Type": "application/json", "X-Org-Id": "o1" }, body: JSON.stringify({ ticket: { ticket_id: "tk-1", org_id: "o1", current_state: "open", target_state: "triaged" }, response_minutes: 10, audit_context: { phone: "555-0199", auth_token: "tok-99", note: "alice@acme-example.test" } }) });
    expect(r.status).toBe(200); const s = JSON.stringify(await r.json());
    expect(s).not.toContain("555-0199"); expect(s).not.toContain("tok-99"); expect(s).not.toContain("alice@acme-example.test");
  });
});
