import { createServer } from "node:http";
import {
  authorizeAccountAccess,
  checkJsonDepth,
  extractShareLinkTokens,
  isPathContained,
  normalizeAlias,
  OAUTH_CLIENT_CREDENTIAL,
  OAUTH_CLIENT_ID,
  redactSyncLog,
  SyncQuotaLedger,
  verifySyncWebhookSignature,
} from "./domain.mts";

const oauthBase = () => (process.env.DTU_IDP_BASE_URL ?? "http://127.0.0.1:9201").replace(/\/+$/, "");
const wsBase = () => (process.env.DTU_WORKSPACE_BASE_URL ?? "http://127.0.0.1:9202").replace(/\/+$/, "");

const checkpoints = new Map<string, string>();
const tokens = new Map<string, string>();
const etags = new Map<string, { etag: string; body: { messages: Array<Record<string, unknown>>; next_page_token: string | null } }>();
const quotas = new SyncQuotaLedger();
const syncGates = new Map<string, { n: number; t: number; go: () => void; p: Promise<void> }>();

async function joinGate(k?: string, t?: number) {
  if (!k || !t || t <= 1) return;
  let g = syncGates.get(k);
  if (!g) { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); g = { n: 0, t, go, p }; syncGates.set(k, g); }
  g.n++; if (g.n >= g.t) { g.go(); syncGates.delete(k); } await g.p;
}

function parseMethod(parts?: Array<{ mimeType?: string; headers?: Array<{ name?: string; value?: string }> }>): string | null {
  for (const p of parts ?? []) {
    if ((p.mimeType ?? "").toLowerCase().includes("text/calendar")) {
      for (const h of p.headers ?? []) {
        if ((h.name ?? "").toLowerCase() === "content-type") {
          const hit = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(h.value ?? "");
          if (hit) return hit[1].toUpperCase();
        }
      }
    }
    const inline = /method\s*=\s*"?([A-Za-z]+)"?/i.exec(p.mimeType ?? "");
    if (inline) return inline[1].toUpperCase();
  }
  return null;
}

async function doRefresh(rt: string): Promise<string> {
  const r = await fetch(`${oauthBase()}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: OAUTH_CLIENT_ID, client_secret: OAUTH_CLIENT_CREDENTIAL }).toString(),
  });
  if (r.status !== 200) throw new Error(`oauth ${r.status}`);
  return ((await r.json()) as { access_token: string }).access_token;
}

async function fetchAuthed(u: URL, init: { method?: string; headers?: Record<string, string>; body?: string }, acct: string, tok: { v: string }, rt: string): Promise<Response> {
  let refreshed = false; let r429 = 0;
  while (true) {
    const resp = await fetch(u, { method: init.method ?? "GET", headers: { ...(init.headers ?? {}), Authorization: `Bearer ${tok.v}` }, body: init.body });
    if (resp.status === 401 && !refreshed) { refreshed = true; tok.v = await doRefresh(rt); tokens.set(acct, tok.v); continue; }
    if (resp.status === 429 && r429 < 6) {
      r429++;
      const ra = resp.headers.get("retry-after");
      const n = ra ? Number(ra.trim()) : 0;
      const ms = Number.isFinite(n) ? Math.min(Math.max(0, n * 1000), 200) : 10;
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      continue;
    }
    return resp;
  }
}

let host = "127.0.0.1"; let port = 8000;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
  if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
}

const send = (res: import("node:http").ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/health") return send(res, 200, { status: "ok" });
    if (req.method === "GET" && u.pathname === "/api/sync/checkpoint") {
      const a = u.searchParams.get("account_id") ?? "";
      return send(res, 200, { account_id: a, checkpoint: checkpoints.get(a) ?? null });
    }
    if (req.method === "POST" && u.pathname === "/api/webhooks/sync") {
      const ok = verifySyncWebhookSignature(raw, req.headers["x-sync-signature"] as string | undefined, req.headers["x-sync-timestamp"] as string | undefined);
      return send(res, ok ? 200 : 401, ok ? { accepted: true } : { error: "invalid_signature" });
    }
    const b = JSON.parse(raw.toString("utf8") || "{}");
    if (req.method === "POST" && u.pathname === "/api/quotas/seed") { quotas.seed(b.account_id, b.units); return send(res, 200, { balance: quotas.balance(b.account_id) }); }
    if (req.method === "POST" && u.pathname === "/api/quotas/consume") {
      const out = await quotas.consume(b.account_id, b.units, async () => { await joinGate(b.sync_key, b.sync_parties); });
      return send(res, 200, out);
    }
    if (req.method === "POST" && u.pathname === "/api/guard/check") {
      try { authorizeAccountAccess({ account_id: b.account_id }, req.headers["x-account-id"] as string | undefined); } catch (e) { return send(res, 403, { error: String(e) }); }
      try { if (b.payload !== undefined) checkJsonDepth(b.payload); } catch (e) { return send(res, 400, { error: String(e) }); }
      if (b.root_dir && b.candidate_path && !isPathContained(b.root_dir, b.candidate_path)) return send(res, 400, { error: "path escape" });
      return send(res, 200, { ok: true, alias: b.alias !== undefined ? normalizeAlias(b.alias) : undefined, share_tokens: b.share_url !== undefined ? extractShareLinkTokens(b.share_url) : undefined, audit: b.audit_entry ? redactSyncLog(b.audit_entry) : undefined });
    }
    if (req.method === "POST" && u.pathname === "/api/sync/messages") {
      try { authorizeAccountAccess({ account_id: b.account_id }, (req.headers["x-account-id"] as string | undefined) ?? b.account_id); } catch (e) { return send(res, 403, { error: String(e) }); }
      const tok = { v: b.initial_token ?? tokens.get(b.account_id) ?? "seed-token" };
      const rt = b.refresh_token ?? "rt-default";
      const all: Array<Record<string, unknown>> = [];
      let cur: string | null = null; let pages = 0;
      try {
        while (true) {
          const w = new URL(`${wsBase()}/v1/messages`);
          w.searchParams.set("account_id", b.account_id);
          if (cur) w.searchParams.set("page_token", cur);
          const ck = `${b.account_id}::${cur ?? ""}`;
          const hit = etags.get(ck);
          const r = await fetchAuthed(w, { headers: hit ? { "If-None-Match": hit.etag } : {} }, b.account_id, tok, rt);
          if (r.status === 304 && hit) { all.push(...hit.body.messages); pages++; cur = hit.body.next_page_token; if (!cur) break; continue; }
          if (r.status !== 200) return send(res, 502, { error: `upstream ${r.status}` });
          const d = (await r.json()) as { messages?: Array<{ id: string; account_id: string; subject: string; parts?: Array<{ mimeType?: string; headers?: Array<{ name?: string; value?: string }> }> }>; next_page_token?: string | null };
          const items = (d.messages ?? []).map((m) => ({ id: m.id, account_id: m.account_id, subject: m.subject, invite_method: parseMethod(m.parts) }));
          const nt = d.next_page_token ?? null;
          const et = r.headers.get("etag");
          if (et) etags.set(ck, { etag: et, body: { messages: items, next_page_token: nt } });
          all.push(...items); pages++; if (!nt) break; cur = nt;
        }
      } catch (e) { return send(res, 502, { error: String(e) }); }
      const prev = checkpoints.get(b.account_id);
      const cp = b.checkpoint ?? `cp-${all.length}`;
      const ah: Record<string, string> = { "Content-Type": "application/json" };
      if (req.headers["idempotency-key"]) ah["Idempotency-Key"] = String(req.headers["idempotency-key"]);
      const ack = await fetchAuthed(new URL(`${wsBase()}/v1/sync/ack`), { method: "POST", headers: ah, body: JSON.stringify({ account_id: b.account_id, checkpoint: cp }) }, b.account_id, tok, rt);
      if (ack.status === 409) return send(res, 409, { error: "idempotency_conflict" });
      if (ack.status >= 400) { if (prev === undefined) checkpoints.delete(b.account_id); else checkpoints.set(b.account_id, prev); return send(res, 502, { status: "rolled_back", checkpoint: prev ?? null }); }
      checkpoints.set(b.account_id, cp);
      return send(res, 200, { messages: all, pages, checkpoint: cp });
    }
    if (req.method === "POST" && u.pathname === "/api/sync/events") {
      try { authorizeAccountAccess({ account_id: b.account_id }, (req.headers["x-account-id"] as string | undefined) ?? b.account_id); } catch (e) { return send(res, 403, { error: String(e) }); }
      const tok = { v: b.initial_token ?? tokens.get(b.account_id) ?? "seed-token" };
      const rt = b.refresh_token ?? "rt-default";
      const events: Array<Record<string, unknown>> = [];
      let cur: string | null = null; let nst: string | null = null;
      try {
        while (true) {
          const w = new URL(`${wsBase()}/v1/events`);
          w.searchParams.set("account_id", b.account_id);
          if (b.sync_token) w.searchParams.set("sync_token", b.sync_token);
          else if (b.time_min) w.searchParams.set("time_min", b.time_min);
          if (cur) w.searchParams.set("page_token", cur);
          const r = await fetchAuthed(w, {}, b.account_id, tok, rt);
          if (r.status !== 200) return send(res, 502, { error: `events ${r.status}` });
          const d = (await r.json()) as { events?: Array<Record<string, unknown>>; next_page_token?: string | null; next_sync_token?: string | null };
          events.push(...(d.events ?? []));
          if (d.next_sync_token) nst = d.next_sync_token;
          if (!d.next_page_token) break;
          cur = d.next_page_token;
        }
        return send(res, 200, { events, next_sync_token: nst });
      } catch (e) { return send(res, 502, { error: String(e) }); }
    }
    return send(res, 404, { error: "not_found" });
  });
}).listen(port, host);
