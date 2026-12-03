import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { verifyArchiveSignature } from "./domain.mts";
import { AuditExportService } from "./service.mts";

export const app = new Hono();
const service = new AuditExportService();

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

app.get("/api/events", async (c) => {
  const tenantId = c.req.query("tenant_id");
  if (!tenantId) return c.json({ detail: "tenant_id required" }, 400);
  try {
    const { items, pages } = await service.listEvents(tenantId);
    return c.json({ tenant_id: tenantId, items, pages_fetched: pages });
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 502);
  }
});

app.post("/api/exports", async (c) => {
  const tenantId = c.req.header("x-tenant-id") ?? "";
  const idemKey = c.req.header("idempotency-key") ?? "";
  if (!tenantId || !idemKey) return c.json({ detail: "missing required headers" }, 400);
  const body = (await c.req.json()) as Record<string, unknown>;
  try {
    const out = await service.createExport({
      tenantId,
      exportId: String(body.export_id ?? ""),
      destinationPath: String(body.destination_path ?? ""),
      currentState: String(body.current_state ?? "pending"),
      targetState: String(body.target_state ?? "reserved"),
      idemKey,
    });
    return c.json(out.body, out.status as 200 | 400 | 409 | 502);
  } catch (err) {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post("/api/webhooks/archive", async (c) => {
  const raw = Buffer.from(await c.req.arrayBuffer());
  if (!verifyArchiveSignature(raw, c.req.header("x-archive-signature"), c.req.header("x-archive-timestamp"))) {
    return c.json({ detail: "invalid webhook signature" }, 401);
  }
  const body = JSON.parse(raw.toString("utf8")) as { export_id: string };
  const out = service.recordArchiveCallback(body.export_id);
  return c.json(out.body, out.status as 200 | 202 | 404);
});

app.get("/api/exports/:export_id", (c) => {
  const rec = service.store.getExport(c.req.param("export_id"));
  if (!rec) return c.json({ detail: "export not found" }, 404);
  return c.json(rec);
});

app.post("/api/sanitize", async (c) => {
  const tenantId = c.req.header("x-tenant-id") ?? "";
  const body = (await c.req.json()) as { record: Record<string, unknown>; destination_path: string };
  try {
    return c.json(service.sanitizeRecord(tenantId, body.record, body.destination_path));
  } catch (err) {
    return c.json(
      { detail: err instanceof Error ? err.message : String(err) },
      (err as Error & { code?: string }).code === "FORBIDDEN" ? 403 : 400,
    );
  }
});

app.post("/api/quotas/seed", async (c) => {
  const body = (await c.req.json()) as { tenant_id: string; amount: number };
  return c.json({ tenant_id: body.tenant_id, balance: service.ledger.seed(body.tenant_id, Number(body.amount)) });
});

app.post("/api/quotas/claim", async (c) => {
  const body = (await c.req.json()) as { tenant_id: string; amount?: number; sync_key?: string; sync_parties?: number };
  const hook =
    body.sync_key && Number(body.sync_parties ?? 0) >= 2
      ? () => waitBarrier(body.sync_key!, Number(body.sync_parties))
      : undefined;
  return c.json(await service.ledger.claim(body.tenant_id, Number(body.amount ?? 1), hook));
});

app.get("/api/audit", (c) => {
  const tenantId = c.req.query("tenant_id") ?? "";
  return c.json({ tenant_id: tenantId, entries: service.getAudit(tenantId) });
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
