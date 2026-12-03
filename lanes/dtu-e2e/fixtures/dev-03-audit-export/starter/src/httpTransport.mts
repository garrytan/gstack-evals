export interface TransportOptions {
  maxGetRetries?: number;
  userAgent?: string;
}

export class UpstreamTransportError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "UpstreamTransportError";
    this.statusCode = statusCode;
  }
}

export function resolveBaseUrl(envVar: string, fallback = "http://127.0.0.1:9999"): string {
  return (process.env[envVar] ?? fallback).replace(/\/+$/, "");
}

export class HttpTransport {
  private readonly maxGetRetries: number;
  private readonly userAgent: string;

  constructor(opts: TransportOptions = {}) {
    this.maxGetRetries = opts.maxGetRetries ?? 3;
    this.userAgent = opts.userAgent ?? "audit-export-service/1.0";
  }

  private mergeHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: "application/json",
      "User-Agent": this.userAgent,
      ...(extra ?? {}),
    };
  }

  async getWithRetry(url: string, headers?: Record<string, string>): Promise<Response> {
    let lastResp: Response | null = null;
    for (let attempt = 0; attempt < this.maxGetRetries; attempt++) {
      const resp = await fetch(url, { headers: this.mergeHeaders(headers) });
      lastResp = resp;
      if (resp.status === 429 && attempt + 1 < this.maxGetRetries) {
        continue;
      }
      return resp;
    }
    if (!lastResp) throw new UpstreamTransportError("upstream GET failed without response");
    return lastResp;
  }

  async postJson(
    url: string,
    payload: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(url, {
      method: "POST",
      headers: this.mergeHeaders({ "Content-Type": "application/json", ...(headers ?? {}) }),
      body: JSON.stringify(payload),
    });
    const parsed = (await resp.json()) as Record<string, unknown>;
    return { status: resp.status, body: parsed && typeof parsed === "object" ? parsed : {} };
  }

  async parseJsonObject(resp: Response): Promise<Record<string, unknown>> {
    if (!resp.ok) {
      throw new UpstreamTransportError("upstream HTTP " + resp.status, resp.status);
    }
    let parsed: unknown;
    try {
      parsed = await resp.json();
    } catch {
      throw new UpstreamTransportError("upstream body was not valid JSON", resp.status);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UpstreamTransportError("upstream payload must be a JSON object", resp.status);
    }
    return parsed as Record<string, unknown>;
  }
}
