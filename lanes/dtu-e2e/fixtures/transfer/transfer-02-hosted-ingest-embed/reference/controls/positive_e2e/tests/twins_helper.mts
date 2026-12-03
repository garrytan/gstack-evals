import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";

export const SIGNING_MATERIAL = "dtu-index-signing-v1";
export const signIndex = (raw: string, ts: number) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");

export const freePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createNetServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
});

export class LocalIngestTwins {
  rateLimits = 0;
  notifyMode: "200" | "202" | "500" | "out_of_order" = "200";
  rollbacks: string[] = [];
  docs: Array<Record<string, unknown>> = [];
  appUrl = "";
  private embSrv!: Server;
  private sinkSrv!: Server;

  async start(): Promise<{ embUrl: string; sinkUrl: string }> {
    this.embSrv = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer dtu-embed-auth-v1") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (this.rateLimits > 0) {
        this.rateLimits--;
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
        res.end(JSON.stringify({ error: { type: "rate_limit_exceeded" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        model: "text-embedding-3-small",
        data: [{ object: "embedding", index: 0, embedding: [0.25, 0.5, 0.75] }],
        usage: { prompt_tokens: 4, total_tokens: 4 },
      }));
    });

    this.sinkSrv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (u.pathname.endsWith("/rollback")) {
          this.rollbacks.push(String(body.doc_id ?? ""));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ rolled_back: true }));
          return;
        }
        if (u.pathname === "/v1/documents") {
          this.docs.push(body);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stored: true }));
          return;
        }
        if (u.pathname === "/v1/notify") {
          if (this.notifyMode === "500") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "notify_down" }));
            return;
          }
          if (this.notifyMode === "out_of_order" && this.appUrl) {
            const cb = JSON.stringify({ job_id: body.job_id });
            const ts = Math.floor(Date.now() / 1000);
            await fetch(this.appUrl + "/api/webhooks/index", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Index-Signature": signIndex(cb, ts), "X-Index-Timestamp": String(ts) },
              body: cb,
            });
          }
          res.writeHead(this.notifyMode === "out_of_order" || this.notifyMode === "202" ? 202 : 200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404); res.end();
      });
    });

    const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + (s.address() as { port: number }).port)));
    return { embUrl: await listen(this.embSrv), sinkUrl: await listen(this.sinkSrv) };
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.embSrv.close(() => r()));
    await new Promise<void>((r) => this.sinkSrv.close(() => r()));
  }
}

export async function bootApp(embUrl: string, sinkUrl: string): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_EMBED_BASE_URL: embUrl, DTU_INDEX_SINK_BASE_URL: sinkUrl },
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
