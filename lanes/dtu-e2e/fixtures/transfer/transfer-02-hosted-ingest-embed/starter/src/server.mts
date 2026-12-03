import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  authorizeWorkspaceAccess,
  checkJsonDepth,
  normalizeTagAlias,
  redactSecretText,
  validateDocumentPath,
  validateIngestStateTransition,
  verifyIndexWebhookSignature,
} from "./domain.mts";
import { IngestService } from "./service.mts";

const gates = new Map<string, { n: number; want: number; go: () => void; p: Promise<void> }>();
async function waitGate(key?: string, parties?: number) {
  if (!key || !parties || parties <= 1) return;
  let g = gates.get(key);
  if (!g) { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); g = { n: 0, want: parties, go, p }; gates.set(key, g); }
  g.n++; if (g.n >= g.want) { g.go(); gates.delete(key); } await g.p;
}

export function createApp(svc = new IngestService()) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok" }));

  app.post("/api/ingest", async (c) => {
    const body = (await c.req.json()) as {
      job_id: string;
      doc_id: string;
      workspace_id: string;
      path: string;
      text: string;
      current_state?: string;
      target_state?: string;
    };
    try {
      authorizeWorkspaceAccess({ workspace_id: body.workspace_id }, c.req.header("x-workspace-id") ?? body.workspace_id);
    } catch (e) {
      return c.json({ error: String(e) }, 403);
    }
    let cleanPath: string;
    try {
      checkJsonDepth(body);
      cleanPath = validateDocumentPath(body.path);
      if (body.current_state && body.target_state) {
        validateIngestStateTransition(body.current_state, body.target_state);
      }
    } catch (e) {
      return c.json({ error: String(e) }, 400);
    }
    const res = await svc.ingestDocument({
      jobId: body.job_id,
      docId: body.doc_id,
      workspaceId: body.workspace_id,
      authSource: c.req.header("x-authenticated-source"),
      headerSourceId: c.req.header("x-ingest-source-id"),
      path: cleanPath,
      text: body.text,
      idemKey: c.req.header("idempotency-key"),
    });
    return c.json(res.body, res.status as 200 | 403 | 409 | 502);
  });

  app.get("/api/ingest/:job_id", (c) => {
    const id = c.req.param("job_id");
    const rec = svc.jobs.get(id);
    if (!rec) return c.json({ error: "not_found" }, 404);
    return c.json({ job_id: id, ...rec });
  });

  app.post("/api/webhooks/index", async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const ok = verifyIndexWebhookSignature(raw, c.req.header("x-index-signature"), c.req.header("x-index-timestamp"));
    if (!ok) return c.json({ error: "invalid_signature" }, 401);
    const parsed = JSON.parse(raw.toString("utf8") || "{}") as { job_id?: string };
    const out = svc.onWebhookConfirmed(String(parsed.job_id ?? ""));
    return c.json(out.body, out.status as 200 | 202);
  });

  app.get("/api/embeddings/models", async (c) => {
    try {
      const models = await svc.embed.listModels();
      return c.json({ models });
    } catch (e) {
      return c.json({ error: String(e) }, 502);
    }
  });

  app.post("/api/privacy/check", async (c) => {
    const body = (await c.req.json()) as {
      workspace_id: string;
      path?: string;
      current_state?: string;
      target_state?: string;
      tag?: string;
      payload?: unknown;
      audit?: Record<string, unknown>;
    };
    try {
      authorizeWorkspaceAccess({ workspace_id: body.workspace_id }, c.req.header("x-workspace-id"));
    } catch (e) {
      return c.json({ error: String(e) }, 403);
    }
    try {
      if (body.payload !== undefined) checkJsonDepth(body.payload);
      if (body.path !== undefined) validateDocumentPath(body.path);
      if (body.current_state && body.target_state) validateIngestStateTransition(body.current_state, body.target_state);
    } catch (e) {
      return c.json({ error: String(e) }, 400);
    }
    return c.json({
      ok: true,
      tag: body.tag !== undefined ? normalizeTagAlias(body.tag) : undefined,
      audit: body.audit ? redactSecretText(body.audit) : undefined,
    });
  });

  app.post("/api/credits/seed", async (c) => {
    const b = (await c.req.json()) as { workspace_id: string; credits: number };
    svc.budget.seed(b.workspace_id, b.credits);
    return c.json({ balance: svc.budget.balance(b.workspace_id) });
  });

  app.post("/api/credits/charge", async (c) => {
    const b = (await c.req.json()) as { workspace_id: string; credits: number; sync_key?: string; sync_parties?: number };
    const out = await svc.budget.charge(b.workspace_id, b.credits, async () => { await waitGate(b.sync_key, b.sync_parties); });
    return c.json(out);
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mts")) {
  let host = "127.0.0.1"; let port = 8000;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
    if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
  }
  serve({ fetch: createApp().fetch, hostname: host, port });
}
