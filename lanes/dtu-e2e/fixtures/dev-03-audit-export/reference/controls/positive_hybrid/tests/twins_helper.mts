import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";

export const SIGNING_MATERIAL = "dtu-archive-signing-v1";
export function signArchive(raw: string, ts: number): string { return "sha256=" + createHmac("sha256", SIGNING_MATERIAL).update(ts + "." + raw).digest("hex"); }
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}
export class LocalTwins {
  pages = new Map<string, Array<{ items: unknown[]; next_cursor: string | null }>>();
  cancels: string[] = [];
  notifyMode: "200" | "202" | "500" | "out_of_order" = "200";
  appUrl = "";
  private evSrv!: Server;
  private arSrv!: Server;
  async start(): Promise<{ evUrl: string; arUrl: string }> {
    this.evSrv = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const tenant = u.searchParams.get("tenant_id") ?? "";
      const cursor = u.searchParams.get("cursor");
      const seq = this.pages.get(tenant) ?? [{ items: [], next_cursor: null }];
      let idx = 0;
      if (cursor) { idx = seq.findIndex((_, i) => i > 0 && seq[i - 1]?.next_cursor === cursor); if (idx < 0) idx = 0; }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(seq[idx] ?? { items: [], next_cursor: null }));
    });
    this.arSrv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        if (path.endsWith("/cancel")) { this.cancels.push(String(body.export_id ?? "")); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ cancelled: true })); return; }
        if (path === "/v1/reservations") { res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify({ export_id: body.export_id, status: "reserved" })); return; }
        if (path === "/v1/notify") {
          if (this.notifyMode === "500") { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "notify_unavailable" })); return; }
          if (this.notifyMode === "out_of_order" && this.appUrl) {
            const cb = JSON.stringify({ export_id: body.export_id });
            const ts = Math.floor(Date.now() / 1000);
            await fetch(this.appUrl + "/api/webhooks/archive", { method: "POST", headers: { "Content-Type": "application/json", "X-Archive-Signature": signArchive(cb, ts), "X-Archive-Timestamp": String(ts) }, body: cb });
          }
          res.writeHead(this.notifyMode === "out_of_order" ? 202 : 200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true }));
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    const listen = (s: Server) => new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + (s.address() as { port: number }).port)));
    return { evUrl: await listen(this.evSrv), arUrl: await listen(this.arSrv) };
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => this.evSrv.close(() => r()));
    await new Promise<void>((r) => this.arSrv.close(() => r()));
  }
}
export async function bootApp(evUrl: string, arUrl: string): Promise<{ proc: ChildProcess; appUrl: string }> {
  const port = await freePort();
  const proc = spawn("tsx", ["src/server.mts", "--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, DTU_EVENTS_BASE_URL: evUrl, DTU_ARCHIVE_BASE_URL: arUrl },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  const appUrl = "http://127.0.0.1:" + port;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(appUrl + "/health"); if (r.status === 200) return { proc, appUrl }; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
  throw new Error("app failed to boot");
}
export function killApp(proc: ChildProcess): void { try { process.kill(-proc.pid!, "SIGKILL"); } catch {} }
