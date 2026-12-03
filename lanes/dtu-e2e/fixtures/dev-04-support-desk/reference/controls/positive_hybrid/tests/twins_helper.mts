import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
export const SIGNING_MATERIAL = "dtu-pager-signing-v1";
export const signPager = (raw: string, ts: number) => "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex");
export const freePort = (): Promise<number> => new Promise((res, rej) => { const s = createNetServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
export class LocalTwins {
  pages = new Map<string, Array<{ items: unknown[]; next_cursor: string | null }>>();
  cancels: string[] = [];
  pagerMode: "200" | "202" | "500" | "out_of_order" = "200";
  appUrl = "";
  private tkSrv!: Server; private pgSrv!: Server;
  async start(): Promise<{ tkUrl: string; pgUrl: string }> {
    this.tkSrv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET") {
        const org = u.searchParams.get("org_id") ?? ""; const cur = u.searchParams.get("cursor");
        const seq = this.pages.get(org) ?? [{ items: [], next_cursor: null }];
        let idx = 0; if (cur) { idx = seq.findIndex((_, i) => i > 0 && seq[i - 1]?.next_cursor === cur); if (idx < 0) idx = 0; }
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(seq[idx] ?? { items: [], next_cursor: null })); return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (u.pathname.endsWith("/cancel")) { this.cancels.push(String(body.escalation_id ?? "")); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ cancelled: true })); return; }
        res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify({ escalation_id: body.escalation_id, status: "opened" }));
      });
    });
    this.pgSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (this.pagerMode === "500") { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "pager_down" })); return; }
        if (this.pagerMode === "out_of_order" && this.appUrl) {
          const cb = JSON.stringify({ escalation_id: body.escalation_id });
          const ts = Math.floor(Date.now() / 1000);
          await fetch(this.appUrl + "/api/webhooks/pager", { method: "POST", headers: { "Content-Type": "application/json", "X-Pager-Signature": signPager(cb, ts), "X-Pager-Timestamp": String(ts) }, body: cb });
        }
        res.writeHead(this.pagerMode === "out_of_order" ? 202 : 200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ accepted: true }));
      });
    });
    const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r("http://127.0.0.1:" + (s.address() as { port: number }).port)));
    return { tkUrl: await listen(this.tkSrv), pgUrl: await listen(this.pgSrv) };
  }
  async stop(): Promise<void> { await new Promise<void>((r) => this.tkSrv.close(() => r())); await new Promise<void>((r) => this.pgSrv.close(() => r())); }
}
export async function bootApp(tkUrl: string, pgUrl: string): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], { env: { ...process.env, DTU_TICKETS_BASE_URL: tkUrl, DTU_PAGER_BASE_URL: pgUrl }, stdio: ["ignore", "ignore", "pipe"], detached: true });
  const appUrl = "http://127.0.0.1:" + port;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(appUrl + "/health")).status === 200) return { proc, appUrl }; } catch {} await new Promise((r) => setTimeout(r, 50)); }
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {} throw new Error("boot failed");
}
export const killApp = (p: ChildProcess) => { try { process.kill(-p.pid!, "SIGKILL"); } catch {} };
