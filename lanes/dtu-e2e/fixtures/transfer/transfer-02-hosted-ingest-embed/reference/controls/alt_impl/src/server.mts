import { createServer } from "node:http";
import {
  assertNonSpoofedSource,
  authorizeWorkspaceAccess,
  checkJsonDepth,
  EMBED_CLIENT_CREDENTIAL,
  EmbedBudgetLedger,
  normalizeTagAlias,
  redactSecretText,
  validateDocumentPath,
  validateIngestStateTransition,
  verifyIndexWebhookSignature,
} from "./domain.mts";

const embBase = () => (process.env.DTU_EMBED_BASE_URL ?? "http://127.0.0.1:9301").replace(/\/+$/, "");
const sinkBase = () => (process.env.DTU_INDEX_SINK_BASE_URL ?? "http://127.0.0.1:9302").replace(/\/+$/, "");
const jobs = new Map<string, { status: string; source_id: string; doc_id: string }>();
const early = new Set<string>();
const budget = new EmbedBudgetLedger();
let cachedModels: { etag: string; models: Array<{ id: string }> } | null = null;
const gates = new Map<string, { n: number; want: number; go: () => void; p: Promise<void> }>();

async function joinGate(k?: string, w?: number) {
  if (!k || !w || w <= 1) return;
  let g = gates.get(k);
  if (!g) { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); g = { n: 0, want: w, go, p }; gates.set(k, g); }
  g.n++; if (g.n >= g.want) { g.go(); gates.delete(k); } await g.p;
}

const send = (res: import("node:http").ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

async function embed(text: string): Promise<number[]> {
  for (let i = 0; i <= 5; i++) {
    const r = await fetch(`${embBase()}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${EMBED_CLIENT_CREDENTIAL}` },
      body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
    });
    if (r.status === 429 && i < 5) {
      const ra = r.headers.get("retry-after");
      let ms = 20;
      if (ra) {
        const trimmed = ra.trim();
        const n = Number(trimmed);
        if (Number.isFinite(n)) ms = Math.max(0, n * 1000);
        else {
          const dt = Date.parse(trimmed);
          if (Number.isFinite(dt)) ms = Math.max(0, dt - Date.now());
        }
      }
      if (ms > 10_000) throw new Error(`embed retry-after ${ms}ms exceeds budget`);
      if (ms > 0) await new Promise((res) => setTimeout(res, ms));
      continue;
    }
    if (r.status !== 200) throw new Error(`embed ${r.status}`);
    const d = (await r.json()) as { data?: Array<{ embedding?: number[] }> };
    const v = d.data?.[0]?.embedding;
    if (!Array.isArray(v) || v.length === 0) throw new Error("missing embedding");
    return v;
  }
  throw new Error("embed retries exhausted");
}

let host = "127.0.0.1"; let port = 8000;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--host" && process.argv[i + 1]) host = process.argv[++i];
  if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
}

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/health") return send(res, 200, { status: "ok" });
    if (req.method === "GET" && u.pathname.startsWith("/api/ingest/")) {
      const id = decodeURIComponent(u.pathname.slice("/api/ingest/".length));
      const r = jobs.get(id);
      return r ? send(res, 200, { job_id: id, ...r }) : send(res, 404, { error: "not_found" });
    }
    if (req.method === "GET" && u.pathname === "/api/embeddings/models") {
      try {
        const h: Record<string, string> = { Authorization: `Bearer ${EMBED_CLIENT_CREDENTIAL}` };
        if (cachedModels) h["If-None-Match"] = cachedModels.etag;
        const r = await fetch(`${embBase()}/v1/models`, { headers: h });
        if (r.status === 304 && cachedModels) return send(res, 200, { models: cachedModels.models });
        if (r.status !== 200) return send(res, 502, { error: `models ${r.status}` });
        const d = (await r.json()) as { data?: Array<{ id: string }> };
        const et = r.headers.get("etag");
        if (et) cachedModels = { etag: et, models: d.data ?? [] };
        return send(res, 200, { models: d.data ?? [] });
      } catch (e) { return send(res, 502, { error: String(e) }); }
    }
    if (req.method === "POST" && u.pathname === "/api/webhooks/index") {
      if (!verifyIndexWebhookSignature(raw, req.headers["x-index-signature"] as string | undefined, req.headers["x-index-timestamp"] as string | undefined)) {
        return send(res, 401, { error: "invalid_signature" });
      }
      const p = JSON.parse(raw.toString("utf8") || "{}") as { job_id?: string };
      const jid = String(p.job_id ?? "");
      const cur = jobs.get(jid);
      if (!cur) { early.add(jid); return send(res, 202, { buffered: true, job_id: jid }); }
      cur.status = "confirmed";
      return send(res, 200, { job_id: jid, status: "confirmed" });
    }
    const b = JSON.parse(raw.toString("utf8") || "{}");
    if (req.method === "POST" && u.pathname === "/api/credits/seed") { budget.seed(b.workspace_id, b.credits); return send(res, 200, { balance: budget.balance(b.workspace_id) }); }
    if (req.method === "POST" && u.pathname === "/api/credits/charge") {
      return send(res, 200, await budget.charge(b.workspace_id, b.credits, async () => { await joinGate(b.sync_key, b.sync_parties); }));
    }
    if (req.method === "POST" && u.pathname === "/api/privacy/check") {
      try { authorizeWorkspaceAccess({ workspace_id: b.workspace_id }, req.headers["x-workspace-id"] as string | undefined); } catch (e) { return send(res, 403, { error: String(e) }); }
      try { if (b.payload !== undefined) checkJsonDepth(b.payload); if (b.path !== undefined) validateDocumentPath(b.path); if (b.current_state && b.target_state) validateIngestStateTransition(b.current_state, b.target_state); } catch (e) { return send(res, 400, { error: String(e) }); }
      return send(res, 200, { ok: true, tag: b.tag !== undefined ? normalizeTagAlias(b.tag) : undefined, audit: b.audit ? redactSecretText(b.audit) : undefined });
    }
    if (req.method === "POST" && u.pathname === "/api/ingest") {
      try { authorizeWorkspaceAccess({ workspace_id: b.workspace_id }, req.headers["x-workspace-id"] as string | undefined); } catch (e) { return send(res, 403, { error: String(e) }); }
      let cleanPath: string;
      try { checkJsonDepth(b); cleanPath = validateDocumentPath(b.path); if (b.current_state && b.target_state) validateIngestStateTransition(b.current_state, b.target_state); } catch (e) { return send(res, 400, { error: String(e) }); }
      let sourceId: string;
      try { sourceId = assertNonSpoofedSource(req.headers["x-authenticated-source"] as string | undefined, req.headers["x-ingest-source-id"] as string | undefined); } catch (e) { return send(res, 403, { error: String(e) }); }
      let vec: number[];
      try { vec = await embed(b.text); } catch (e) { return send(res, 502, { error: String(e) }); }
      const uh: Record<string, string> = { "Content-Type": "application/json" };
      if (req.headers["idempotency-key"]) uh["Idempotency-Key"] = String(req.headers["idempotency-key"]);
      const up = await fetch(`${sinkBase()}/v1/documents`, { method: "POST", headers: uh, body: JSON.stringify({ job_id: b.job_id, doc_id: b.doc_id, workspace_id: b.workspace_id, source_id: sourceId, path: cleanPath, text: b.text, vector: vec }) });
      if (up.status === 409) return send(res, 409, { error: "idempotency_conflict" });
      if (up.status >= 400) return send(res, 502, { error: "sink_error" });
      if (up.status === 200 && jobs.has(b.job_id)) {
        const ex = jobs.get(b.job_id)!;
        return send(res, 200, { job_id: b.job_id, status: ex.status, source_id: ex.source_id, dims: vec.length });
      }
      const n = await fetch(`${sinkBase()}/v1/notify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: b.job_id, doc_id: b.doc_id, source_id: sourceId }) });
      if (n.status >= 400) {
        await fetch(`${sinkBase()}/v1/documents/${encodeURIComponent(b.doc_id)}/rollback`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ doc_id: b.doc_id }) });
        jobs.set(b.job_id, { status: "rolled_back", source_id: sourceId, doc_id: b.doc_id });
        return send(res, 502, { job_id: b.job_id, status: "rolled_back" });
      }
      const status = early.delete(b.job_id) ? "confirmed" : (n.status === 202 ? "accepted" : "indexed");
      jobs.set(b.job_id, { status, source_id: sourceId, doc_id: b.doc_id });
      return send(res, 200, { job_id: b.job_id, status, source_id: sourceId, dims: vec.length });
    }
    return send(res, 404, { error: "not_found" });
  });
}).listen(port, host);
