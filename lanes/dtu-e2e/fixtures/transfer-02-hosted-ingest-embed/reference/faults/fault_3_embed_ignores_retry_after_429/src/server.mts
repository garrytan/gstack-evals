import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  authorizeWorkspaceAccess,
  checkJsonDepth,
  EmbedBudgetLedger,
  normalizeTagAlias,
  redactSecretText,
  validateDocumentPath,
  validateIngestStateTransition,
  verifyIndexWebhookSignature,
} from "./domain.mts";
import { RefIngestPipeline } from "./internal/pipeline.mts";

const gates = new Map<string, { n: number; want: number; go: () => void; p: Promise<void> }>();
async function joinGate(key?: string, parties?: number) {
  if (!key || !parties || parties <= 1) return;
  let g = gates.get(key);
  if (!g) { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); g = { n: 0, want: parties, go, p }; gates.set(key, g); }
  g.n++; if (g.n >= g.want) { g.go(); gates.delete(key); } await g.p;
}

export function buildRefApp() {
  const app = new Hono();
  const pipe = new RefIngestPipeline();
  const budget = new EmbedBudgetLedger();
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.post("/api/ingest", async (c) => {
    const b = (await c.req.json()) as { job_id: string; doc_id: string; workspace_id: string; path: string; text: string; current_state?: string; target_state?: string };
    try { authorizeWorkspaceAccess({ workspace_id: b.workspace_id }, c.req.header("x-workspace-id") ?? b.workspace_id); } catch (e) { return c.json({ error: String(e) }, 403); }
    let cleanPath: string;
    try { checkJsonDepth(b); cleanPath = validateDocumentPath(b.path); if (b.current_state && b.target_state) validateIngestStateTransition(b.current_state, b.target_state); } catch (e) { return c.json({ error: String(e) }, 400); }
    const out = await pipe.runIngest({ jobId: b.job_id, docId: b.doc_id, workspaceId: b.workspace_id, authSource: c.req.header("x-authenticated-source"), headerSourceId: c.req.header("x-ingest-source-id"), path: cleanPath, text: b.text, idemKey: c.req.header("idempotency-key") });
    return c.json(out.body, out.status as 200 | 403 | 409 | 502);
  });
  app.get("/api/ingest/:job_id", (c) => { const r = pipe.jobs.get(c.req.param("job_id")); return r ? c.json({ job_id: c.req.param("job_id"), ...r }) : c.json({ error: "not_found" }, 404); });
  app.post("/api/webhooks/index", async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!verifyIndexWebhookSignature(raw, c.req.header("x-index-signature"), c.req.header("x-index-timestamp"))) return c.json({ error: "invalid_signature" }, 401);
    const p = JSON.parse(raw.toString("utf8") || "{}") as { job_id?: string };
    const out = pipe.confirmWebhook(String(p.job_id ?? ""));
    return c.json(out.body, out.status as 200 | 202);
  });
  app.get("/api/embeddings/models", async (c) => { try { return c.json({ models: await pipe.catalogModels() }); } catch (e) { return c.json({ error: String(e) }, 502); } });
  app.post("/api/privacy/check", async (c) => {
    const b = (await c.req.json()) as { workspace_id: string; path?: string; current_state?: string; target_state?: string; tag?: string; payload?: unknown; audit?: Record<string, unknown> };
    try { authorizeWorkspaceAccess({ workspace_id: b.workspace_id }, c.req.header("x-workspace-id")); } catch (e) { return c.json({ error: String(e) }, 403); }
    try { if (b.payload !== undefined) checkJsonDepth(b.payload); if (b.path !== undefined) validateDocumentPath(b.path); if (b.current_state && b.target_state) validateIngestStateTransition(b.current_state, b.target_state); } catch (e) { return c.json({ error: String(e) }, 400); }
    return c.json({ ok: true, tag: b.tag !== undefined ? normalizeTagAlias(b.tag) : undefined, audit: b.audit ? redactSecretText(b.audit) : undefined });
  });
  app.post("/api/credits/seed", async (c) => { const b = (await c.req.json()) as { workspace_id: string; credits: number }; budget.seed(b.workspace_id, b.credits); return c.json({ balance: budget.balance(b.workspace_id) }); });
  app.post("/api/credits/charge", async (c) => { const b = (await c.req.json()) as { workspace_id: string; credits: number; sync_key?: string; sync_parties?: number }; return c.json(await budget.charge(b.workspace_id, b.credits, async () => { await joinGate(b.sync_key, b.sync_parties); })); });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mts")) {
  let host = "127.0.0.1"; let port = 8000;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
    if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
  }
  serve({ fetch: buildRefApp().fetch, hostname: host, port });
}
