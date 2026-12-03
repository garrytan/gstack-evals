import { EMBED_CLIENT_CREDENTIAL } from "../domain.mts";

const MAX_RETRY_WAIT_MS = 10_000;

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const dt = Date.parse(trimmed);
  if (Number.isFinite(dt)) return Math.max(0, dt - Date.now());
  return null;
}

export class EmbedClient {
  private baseUrl: string;
  private modelsCache: { etag: string; models: Array<{ id: string }> } | null = null;

  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_EMBED_BASE_URL ?? "http://127.0.0.1:9301").replace(/\/+$/, "");
  }

  async embedText(text: string): Promise<number[]> {
    const maxRetries = 5;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const resp = await fetch(`${this.baseUrl}/v1/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${EMBED_CLIENT_CREDENTIAL}`,
        },
        body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
      });
      if (resp.status === 429 && attempt < maxRetries) {
        const raMs = parseRetryAfterMs(resp.headers.get("retry-after"));
        const delayMs = raMs !== null ? raMs : 25;
        if (delayMs > MAX_RETRY_WAIT_MS) {
          throw new Error(`embed retry-after ${delayMs}ms exceeds ${MAX_RETRY_WAIT_MS}ms budget`);
        }
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      if (resp.status !== 200) throw new Error(`embed error ${resp.status}`);
      const body = (await resp.json()) as {
        object?: string;
        data?: Array<{ object?: string; index?: number; embedding?: number[] }>;
      };
      const vec = body.data?.[0]?.embedding;
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error("embed response missing OpenAI data[0].embedding");
      }
      return vec;
    }
    throw new Error("embed retries exhausted");
  }

  async listModels(): Promise<Array<{ id: string }>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${EMBED_CLIENT_CREDENTIAL}`,
    };
    if (this.modelsCache) headers["If-None-Match"] = this.modelsCache.etag;
    const resp = await fetch(`${this.baseUrl}/v1/models`, { headers });
    if (resp.status === 304 && this.modelsCache) return this.modelsCache.models;
    if (resp.status !== 200) throw new Error(`models error ${resp.status}`);
    const body = (await resp.json()) as { data?: Array<{ id: string }> };
    const models = body.data ?? [];
    const etag = resp.headers.get("etag");
    if (etag) this.modelsCache = { etag, models };
    return models;
  }
}
