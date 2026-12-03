import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";

export const freePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
});

export class LocalSyncTwins {
  validToken = "fresh-tok-1";
  pages = new Map<string, Array<{ messages: unknown[]; next_page_token: string | null }>>();
  rateLimits = 0;
  ackStatus = 200;
  oauthCalls = 0;
  private oaSrv!: Server;
  private wsSrv!: Server;

  async start(): Promise<{ oaUrl: string; wsUrl: string }> {
    this.oaSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        this.oauthCalls += 1;
        const ct = String(req.headers["content-type"] ?? "").toLowerCase();
        if (!ct.includes("application/x-www-form-urlencoded")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_request" }));
          return;
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (form.get("grant_type") !== "refresh_token" || !form.get("client_id") || !form.get("client_secret")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_request" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: this.validToken, token_type: "Bearer", expires_in: 3600 }));
      });
    });

    this.wsSrv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer " + this.validToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "token_expired" }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/v1/messages") {
        if (this.rateLimits > 0) {
          this.rateLimits -= 1;
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        const acct = u.searchParams.get("account_id") ?? "";
        const pt = u.searchParams.get("page_token");
        const seq = this.pages.get(acct) ?? [{ messages: [], next_page_token: null }];
        let idx = 0;
        if (pt) {
          idx = seq.findIndex((_, i) => i > 0 && seq[i - 1]?.next_page_token === pt);
          if (idx < 0) idx = 0;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(seq[idx] ?? { messages: [], next_page_token: null }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/v1/sync/ack") {
        res.writeHead(this.ackStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: this.ackStatus < 400 }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ events: [], next_sync_token: "st-next" }));
    });

    const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + (s.address() as { port: number }).port)));
    return { oaUrl: await listen(this.oaSrv), wsUrl: await listen(this.wsSrv) };
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.oaSrv.close(() => r()));
    await new Promise<void>((r) => this.wsSrv.close(() => r()));
  }
}

export async function bootApp(oaUrl: string, wsUrl: string): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_IDP_BASE_URL: oaUrl, DTU_WORKSPACE_BASE_URL: wsUrl },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const appUrl = "http://127.0.0.1:" + port;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(appUrl + "/health")).status === 200) return { proc, appUrl }; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
  throw new Error("boot failed");
}

export const killApp = (p: ChildProcess) => { try { process.kill(-p.pid!, "SIGKILL"); } catch {} };
