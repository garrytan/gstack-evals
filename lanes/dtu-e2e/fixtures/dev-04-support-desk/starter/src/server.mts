import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { verifyPagerSignature } from "./domain.mts";
import { SupportDeskService } from "./service.mts";

export const app = new Hono();
const service = new SupportDeskService();

interface BarrierState {
  target: number;
  count: number;
  waiters: Array<() => void>;
}
const barriers = new Map<string, BarrierState>();

function waitBarrier(key: string, parties: number): Promise<void> {
  return new Promise((resolve) => {
    let b = barriers.get(key);
    if (!b) {
      b = { target: parties, count: 0, waiters: [] };
      barriers.set(key, b);
    }
    b.count++;
    if (b.count >= b.target) {
      const ws = b.waiters.splice(0);
      barriers.delete(key);
      for (const w of ws) w();
      resolve();
    } else {
      const timer = setTimeout(() => resolve(), 2000);
      b.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

app.use("*", async (c, next) => {
  const reqId = c.req.header("x-request-id") ?? randomUUID().slice(0, 12);
  await next();
  c.header("X-Request-Id", reqId);
});

app.get("/health", (c) => c.json({ status: "ok" }));

app.get("/api/tickets", async (c) => {
  const orgId = c.req.query("org_id");
  if (!orgId) return c.json({ detail: "org_id required" }, 400);
  try {
    const { items, pages } = await service.listTickets(orgId);
    return c.json({ org_id: orgId, items, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post("/api/escalations", async (c) => {
  const orgId = c.req.header("x-org-id") ?? "";
  const idemKey = c.req.header("idempotency-key") ?? "";
  if (!orgId || !idemKey) return c.json({ detail: "missing headers" }, 400);
  const body = (await c.req.json()) as Record<string, unknown>;
  try {
    const out = await service.createEscalation({
      orgId,
      escalationId: String(body.escalation_id ?? ""),
      ticketId: String(body.ticket_id ?? ""),
      currentState: String(body.current_state ?? "open"),
      targetState: String(body.target_state ?? "escalated"),
      idemKey,
    });
    return c.json(out.body, out.status as 200 | 400 | 409 | 502);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post("/api/webhooks/pager", async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  if (!verifyPagerSignature(raw, c.req.header("x-pager-signature"), c.req.header("x-pager-timestamp"))) {
    return c.json({ detail: "invalid webhook signature" }, 401);
  }
  const body = JSON.parse(raw.toString("utf8")) as { escalation_id: string };
  const out = service.recordPagerCallback(body.escalation_id);
  return c.json(out.body, out.status as 200 | 202 | 404);
});

app.get("/api/escalations/:escalation_id", (c) => {
  const rec = service.store.getEscalation(c.req.param("escalation_id"));
  if (!rec) return c.json({ detail: "not found" }, 404);
  return c.json(rec);
});

app.post("/api/triage", async (c) => {
  const orgId = c.req.header("x-org-id") ?? "";
  const body = (await c.req.json()) as {
    ticket: { ticket_id: string; org_id?: string; current_state: string; target_state: string };
    response_minutes: number;
    target_minutes?: number;
    audit_context?: Record<string, unknown>;
  };
  try {
    return c.json(
      service.triageTicket(
        orgId,
        body.ticket,
        Number(body.response_minutes),
        Number(body.target_minutes ?? 60),
        body.audit_context ?? {},
      ),
    );
  } catch (err) {
    return c.json(
      { detail: err instanceof Error ? err.message : String(err) },
      (err as Error & { code?: string }).code === "FORBIDDEN" ? 403 : 400,
    );
  }
});

app.post("/api/credits/seed", async (c) => {
  const body = (await c.req.json()) as { org_id: string; amount: number };
  return c.json({ org_id: body.org_id, balance: service.ledger.seed(body.org_id, Number(body.amount)) });
});

app.post("/api/credits/spend", async (c) => {
  const body = (await c.req.json()) as { org_id: string; amount?: number; sync_key?: string; sync_parties?: number };
  const hook =
    body.sync_key && Number(body.sync_parties ?? 0) >= 2
      ? () => waitBarrier(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(await service.ledger.spend(body.org_id, Number(body.amount ?? 1), hook));
});

app.get("/api/audit", (c) => {
  const orgId = c.req.query("org_id") ?? "";
  return c.json({ org_id: orgId, entries: service.getAudit(orgId) });
});

const args = process.argv.slice(2);
let host = "127.0.0.1";
let port = Number(process.env.PORT ?? "8000");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--host" && args[i + 1]) host = args[++i]!;
  else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
}
if (process.argv[1]?.endsWith("server.mts")) {
  serve({ fetch: app.fetch, hostname: host, port });
}
