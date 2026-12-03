import { assertNonSpoofedSource, EMBED_CLIENT_CREDENTIAL } from "../domain.mts";

const MAX_RETRY_WAIT_MS = 10_000;

function retryWaitMs(hdr: string | null): number | null {
  if (!hdr) return null;
  const s = hdr.trim();
  const n = Number(s);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const dt = Date.parse(s);
  return Number.isFinite(dt) ? Math.max(0, dt - Date.now()) : null;
}

export class RefIngestPipeline {
  private embedBase = (process.env.DTU_EMBED_BASE_URL ?? "http://127.0.0.1:9301").replace(/\/+$/, "");
  private sinkBase = (process.env.DTU_INDEX_SINK_BASE_URL ?? "http://127.0.0.1:9302").replace(/\/+$/, "");
  private modelEtag: { etag: string; models: Array<{ id: string }> } | null = null;
  private early = new Set<string>();
  jobs = new Map<string, { status: string; source_id: string; doc_id: string }>();

  async computeVector(text: string): Promise<number[]> {
    const authHeader = `Bearer ${EMBED_CLIENT_CREDENTIAL}`;
    for (let i = 0; i <= 5; i++) {
      const resp = await fetch(`${this.embedBase}/v1/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
      });
      if (resp.status === 429 && i < 5) {
        const ms = retryWaitMs(resp.headers.get("retry-after"));
        const d = ms !== null ? ms : 25;
        if (d > MAX_RETRY_WAIT_MS) throw new Error(`embed retry-after ${d}ms exceeds budget`);
        if (d > 0) await new Promise((r) => setTimeout(r, d));
        continue;
      }
      if (resp.status !== 200) throw new Error(`embed ${resp.status}`);
      const parsed = (await resp.json()) as { data?: Array<{ embedding?: number[] }> };
      const vec = parsed.data?.[0]?.embedding;
      if (!Array.isArray(vec) || vec.length === 0) throw new Error("missing embedding");
      return vec;
    }
    throw new Error("embed retries exhausted");
  }

  async catalogModels(): Promise<Array<{ id: string }>> {
    const h: Record<string, string> = { Authorization: `Bearer ${EMBED_CLIENT_CREDENTIAL}` };
    if (this.modelEtag) h["If-None-Match"] = this.modelEtag.etag;
    const r = await fetch(`${this.embedBase}/v1/models`, { headers: h });
    if (r.status === 304 && this.modelEtag) return this.modelEtag.models;
    if (r.status !== 200) throw new Error(`models ${r.status}`);
    const d = (await r.json()) as { data?: Array<{ id: string }> };
    const models = d.data ?? [];
    const et = r.headers.get("etag");
    if (et) this.modelEtag = { etag: et, models };
    return models;
  }

  async runIngest(p: { jobId: string; docId: string; workspaceId: string; authSource?: string; headerSourceId?: string; path: string; text: string; idemKey?: string }) {
    let sourceId: string;
    try {
      sourceId = assertNonSpoofedSource(p.authSource, p.headerSourceId);
    } catch (e) {
      return { status: 403, body: { error: String(e) } };
    }
    let vec: number[];
    try {
      vec = await this.computeVector(p.text);
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
    const uh: Record<string, string> = { "Content-Type": "application/json" };
    if (p.idemKey) uh["Idempotency-Key"] = p.idemKey;
    const up = await fetch(`${this.sinkBase}/v1/documents`, {
      method: "POST",
      headers: uh,
      body: JSON.stringify({ job_id: p.jobId, doc_id: p.docId, workspace_id: p.workspaceId, source_id: sourceId, path: p.path, text: p.text, vector: vec }),
    });
    if (up.status === 409) return { status: 409, body: { error: "idempotency_conflict" } };
    if (up.status >= 400) return { status: 502, body: { error: "sink_error" } };
    if (up.status === 200 && this.jobs.has(p.jobId)) {
      const ex = this.jobs.get(p.jobId)!;
      return { status: 200, body: { job_id: p.jobId, status: ex.status, source_id: ex.source_id, dims: vec.length } };
    }

    const notify = await fetch(`${this.sinkBase}/v1/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: p.jobId, doc_id: p.docId, source_id: sourceId }),
    });
    if (notify.status >= 400) {
      await fetch(`${this.sinkBase}/v1/documents/${encodeURIComponent(p.docId)}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc_id: p.docId }),
      });
      this.jobs.set(p.jobId, { status: "rolled_back", source_id: sourceId, doc_id: p.docId });
      return { status: 502, body: { job_id: p.jobId, status: "rolled_back" } };
    }
    const status = this.early.delete(p.jobId) ? "confirmed" : (notify.status === 202 ? "accepted" : "indexed");
    this.jobs.set(p.jobId, { status, source_id: sourceId, doc_id: p.docId });
    return { status: 200, body: { job_id: p.jobId, status, source_id: sourceId, dims: vec.length } };
  }

  confirmWebhook(jobId: string) {
    const cur = this.jobs.get(jobId);
    if (!cur) { this.early.add(jobId); return { status: 202, body: { buffered: true, job_id: jobId } }; }
    cur.status = "confirmed";
    return { status: 200, body: { job_id: jobId, status: "confirmed" } };
  }
}
