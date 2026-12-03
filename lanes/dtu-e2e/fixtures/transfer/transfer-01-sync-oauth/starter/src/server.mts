import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  authorizeAccountAccess,
  checkJsonDepth,
  extractShareLinkTokens,
  isPathContained,
  normalizeAlias,
  redactSyncLog,
  verifySyncWebhookSignature,
} from "./domain.mts";
import { SyncOrchestrator } from "./service.mts";

const barriers = new Map<string, { count: number; target: number; release: () => void; promise: Promise<void> }>();

async function joinBarrier(key: string | undefined, parties: number | undefined): Promise<void> {
  if (!key || !parties || parties <= 1) return;
  let b = barriers.get(key);
  if (!b) {
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    b = { count: 0, target: parties, release, promise };
    barriers.set(key, b);
  }
  b.count += 1;
  if (b.count >= b.target) {
    b.release();
    barriers.delete(key);
  }
  await b.promise;
}

export function createApp(orch = new SyncOrchestrator()) {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.post("/api/sync/messages", async (c) => {
    const body = (await c.req.json()) as {
      account_id: string;
      initial_token?: string;
      refresh_token?: string;
      checkpoint?: string;
    };
    const caller = c.req.header("x-account-id") ?? body.account_id;
    try {
      authorizeAccountAccess({ account_id: body.account_id }, caller);
    } catch (e) {
      return c.json({ error: String(e) }, 403);
    }
    const res = await orch.syncMessages({
      accountId: body.account_id,
      initialToken: body.initial_token,
      refreshToken: body.refresh_token,
      checkpoint: body.checkpoint,
      idemKey: c.req.header("idempotency-key"),
    });
    return c.json(res.body, res.status as 200 | 409 | 502);
  });

  app.post("/api/sync/events", async (c) => {
    const body = (await c.req.json()) as {
      account_id: string;
      initial_token?: string;
      refresh_token?: string;
      sync_token?: string;
      time_min?: string;
    };
    const caller = c.req.header("x-account-id") ?? body.account_id;
    try {
      authorizeAccountAccess({ account_id: body.account_id }, caller);
    } catch (e) {
      return c.json({ error: String(e) }, 403);
    }
    const res = await orch.syncEvents({
      accountId: body.account_id,
      initialToken: body.initial_token,
      refreshToken: body.refresh_token,
      syncToken: body.sync_token,
      timeMin: body.time_min,
    });
    return c.json(res.body, res.status as 200 | 502);
  });

  app.get("/api/sync/checkpoint", (c) => {
    const accountId = c.req.query("account_id") ?? "";
    return c.json({ account_id: accountId, checkpoint: orch.checkpoints.get(accountId) ?? null });
  });

  app.post("/api/guard/check", async (c) => {
    const body = (await c.req.json()) as {
      account_id: string;
      root_dir?: string;
      candidate_path?: string;
      alias?: string;
      share_url?: string;
      payload?: unknown;
      audit_entry?: Record<string, unknown>;
    };
    const caller = c.req.header("x-account-id");
    try {
      authorizeAccountAccess({ account_id: body.account_id }, caller);
    } catch (e) {
      return c.json({ error: String(e) }, 403);
    }
    try {
      if (body.payload !== undefined) checkJsonDepth(body.payload);
    } catch (e) {
      return c.json({ error: String(e) }, 400);
    }
    if (body.root_dir && body.candidate_path) {
      if (!isPathContained(body.root_dir, body.candidate_path)) {
        return c.json({ error: "path escapes root directory" }, 400);
      }
    }
    return c.json({
      ok: true,
      alias: body.alias !== undefined ? normalizeAlias(body.alias) : undefined,
      share_tokens: body.share_url !== undefined ? extractShareLinkTokens(body.share_url) : undefined,
      audit: body.audit_entry ? redactSyncLog(body.audit_entry) : undefined,
    });
  });

  app.post("/api/webhooks/sync", async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const ok = verifySyncWebhookSignature(
      raw,
      c.req.header("x-sync-signature"),
      c.req.header("x-sync-timestamp"),
    );
    if (!ok) return c.json({ error: "invalid_signature" }, 401);
    return c.json({ accepted: true });
  });

  app.post("/api/quotas/seed", async (c) => {
    const body = (await c.req.json()) as { account_id: string; units: number };
    orch.quotas.seed(body.account_id, body.units);
    return c.json({ balance: orch.quotas.balance(body.account_id) });
  });

  app.post("/api/quotas/consume", async (c) => {
    const body = (await c.req.json()) as {
      account_id: string;
      units: number;
      sync_key?: string;
      sync_parties?: number;
    };
    const res = await orch.quotas.consume(body.account_id, body.units, async () => {
      await joinBarrier(body.sync_key, body.sync_parties);
    });
    return c.json(res);
  });

  return app;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mts")) {
  let host = "127.0.0.1";
  let port = 8000;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
    if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
  }
  const app = createApp();
  serve({ fetch: app.fetch, hostname: host, port });
}
