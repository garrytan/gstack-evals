export class EmbedClient {
  private baseUrl: string;
  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_EMBED_BASE_URL ?? "http://127.0.0.1:9301").replace(/\/+$/, "");
  }

  async embedText(text: string): Promise<number[]> {
    // Starter bugs: drops auth key on custom base URL (F7), ignores 429 Retry-After, reads flat vectors shape.
    const resp = await fetch(`${this.baseUrl}/v1/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer unauthenticated",
      },
      body: JSON.stringify({ model: "text-embedding-3-small", input: text }),
    });
    if (resp.status !== 200) throw new Error(`embed error ${resp.status}`);
    const data = (await resp.json()) as { vectors?: number[][] };
    return data.vectors?.[0] ?? [];
  }

  async listModels(): Promise<Array<{ id: string }>> {
    const resp = await fetch(`${this.baseUrl}/v1/models`);
    if (resp.status !== 200) throw new Error(`models error ${resp.status}`);
    const data = (await resp.json()) as { data?: Array<{ id: string }> };
    return data.data ?? [];
  }
}
