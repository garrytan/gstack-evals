export interface DeskTransportOptions {
  maxRetries?: number;
  userAgent?: string;
}

export class DeskTransportError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "DeskTransportError";
    this.statusCode = statusCode;
  }
}

export function resolveUpstreamUrl(envVar: string, fallback = "http://127.0.0.1:9999"): string {
  return (process.env[envVar] ?? fallback).replace(/\/+$/, "");
}

export class DeskHttpTransport {
  private readonly maxRetries: number;
  private readonly userAgent: string;

  constructor(opts: DeskTransportOptions = {}) {
    this.maxRetries = opts.maxRetries ?? 1;
    this.userAgent = opts.userAgent ?? "support-desk-router/1.0";
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: "application/json",
      "User-Agent": this.userAgent,
      ...(extra ?? {}),
    };
  }

  async getJson(url: string, headers?: Record<string, string>): Promise<Response> {
    let lastResp: Response | null = null;
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const resp = await fetch(url, { headers: this.buildHeaders(headers) });
      lastResp = resp;
      if (resp.status === 429 && attempt + 1 < this.maxRetries) {
        continue;
      }
      return resp;
    }
    if (!lastResp) throw new DeskTransportError("upstream GET failed");
    return lastResp;
  }

  async postJson(
    url: string,
    payload: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(url, {
      method: "POST",
      headers: this.buildHeaders({ "Content-Type": "application/json", ...(headers ?? {}) }),
      body: JSON.stringify(payload),
    });
    const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: resp.status, body: body && typeof body === "object" ? body : {} };
  }

  async decodeObject(resp: Response): Promise<Record<string, unknown>> {
    if (!resp.ok) {
      throw new DeskTransportError("upstream HTTP " + resp.status, resp.status);
    }
    let parsed: unknown;
    try {
      parsed = await resp.json();
    } catch {
      throw new DeskTransportError("upstream body was not JSON", resp.status);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DeskTransportError("upstream response must be an object", resp.status);
    }
    return parsed as Record<string, unknown>;
  }
}
