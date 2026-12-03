import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  authorizeAccountAccess,
  checkJsonDepth,
  extractShareLinkTokens,
  isPathContained,
  normalizeAlias,
  redactSyncLog,
  SyncQuotaLedger,
  verifySyncWebhookSignature,
} from "./domain.mts";
import { RefSyncEngine } from "./adapters/syncGateway.mts";

const gates = new Map<string, { n: number; want: number; open: () => void; p: Promise<void> }>();
async function waitGate(key?: string, parties?: number) {
  if (!key || !parties || parties <= 1) return;
  let g = gates.get(key);
  if (!g) {
    let open!: () => void;
    const p = new Promise<void>((r) => { open = r; });
    g = { n: 0, want: parties, open, p };
    gates.set(key, g);
  }
  g.n += 1;
  if (g.n >= g.want) { g.open(); gates.delete(key); }
  await g.p;
}

export function buildRefApp() {
  const app = new Hono();
  const eng = new RefSyncEngine();
  const quotas = new SyncQuotaLedger();

  app.get("/health", (c) => c.json({ status: "ok" }));
  app.post("/api/sync/messages", async (c) => {
    const b = (await c.req.json()) as { account_id: string; initial_token?: string; refresh_token?: string; checkpoint?: string };
    try { authorizeAccountAccess({ account_id: b.account_id }, c.req.header("x-account-id") ?? b.account_id); } catch (e) { return c.json({ error: String(e) }, 403); }
    const out = await eng.runMessageSync({ accountId: b.account_id, initialToken: b.initial_token, refreshToken: b.refresh_token, checkpoint: b.checkpoint, idemKey: c.req.header("idempotency-key") });
    return c.json(out.body, out.status as 200 | 409 | 502);
  });
  app.post("/api/sync/events", async (c) => {
    const b = (await c.req.json()) as { account_id: string; initial_token?: string; refresh_token?: string; sync_token?: string; time_min?: string };
    try { authorizeAccountAccess({ account_id: b.account_id }, c.req.header("x-account-id") ?? b.account_id); } catch (e) { return c.json({ error: String(e) }, 403); }
    const out = await eng.runEventSync({ accountId: b.account_id, initialToken: b.initial_token, refreshToken: b.refresh_token, syncToken: b.sync_token, timeMin: b.time_min });
    return c.json(out.body, out.status as 200 | 502);
  });
  app.get("/api/sync/checkpoint", (c) => {
    const a = c.req.query("account_id") ?? "";
    return c.json({ account_id: a, checkpoint: eng.checkpoints.get(a) ?? null });
  });
  app.post("/api/guard/check", async (c) => {
    const b = (await c.req.json()) as { account_id: string; root_dir?: string; candidate_path?: string; alias?: string; share_url?: string; payload?: unknown; audit_entry?: Record<string, unknown> };
    try { authorizeAccountAccess({ account_id: b.account_id }, c.req.header("x-account-id")); } catch (e) { return c.json({ error: String(e) }, 403); }
    try { if (b.payload !== undefined) checkJsonDepth(b.payload); } catch (e) { return c.json({ error: String(e) }, 400); }
    if (b.root_dir && b.candidate_path && !isPathContained(b.root_dir, b.candidate_path)) return c.json({ error: "path escapes root directory" }, 400);
    return c.json({ ok: true, alias: b.alias !== undefined ? normalizeAlias(b.alias) : undefined, share_tokens: b.share_url !== undefined ? extractShareLinkTokens(b.share_url) : undefined, audit: b.audit_entry ? redactSyncLog(b.audit_entry) : undefined });
  });
  app.post("/api/webhooks/sync", async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!verifySyncWebhookSignature(raw, c.req.header("x-sync-signature"), c.req.header("x-sync-timestamp"))) return c.json({ error: "invalid_signature" }, 401);
    return c.json({ accepted: true });
  });
  app.post("/api/quotas/seed", async (c) => {
    const b = (await c.req.json()) as { account_id: string; units: number };
    quotas.seed(b.account_id, b.units);
    return c.json({ balance: quotas.balance(b.account_id) });
  });
  app.post("/api/quotas/consume", async (c) => {
    const b = (await c.req.json()) as { account_id: string; units: number; sync_key?: string; sync_parties?: number };
    const r = await quotas.consume(b.account_id, b.units, async () => { await waitGate(b.sync_key, b.sync_parties); });
    return c.json(r);
  });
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
