export class IndexSinkClient {
  private baseUrl: string;
  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_INDEX_SINK_BASE_URL ?? "http://127.0.0.1:9302").replace(/\/+$/, "");
  }

  async upsertDocument(
    payload: { job_id: string; doc_id: string; workspace_id: string; source_id: string; path: string; text: string; vector: number[] },
    idemKey?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (idemKey) headers["Idempotency-Key"] = idemKey;
    const resp = await fetch(`${this.baseUrl}/v1/documents`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    let body: Record<string, unknown> = {};
    try { body = (await resp.json()) as Record<string, unknown>; } catch {}
    return { status: resp.status, body };
  }

  async rollbackDocument(docId: string): Promise<void> {
    await fetch(`${this.baseUrl}/v1/documents/${encodeURIComponent(docId)}/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ doc_id: docId }),
    });
  }

  async notifyIndexed(payload: { job_id: string; doc_id: string; source_id: string }): Promise<{ status: number }> {
    const resp = await fetch(`${this.baseUrl}/v1/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { status: resp.status };
  }
}
