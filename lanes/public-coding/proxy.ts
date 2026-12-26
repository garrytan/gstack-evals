// Two small proxies, each in its own container. Task containers sit on networks without a route out, so these are the only way out.
//   ROLE=model     holds the Anthropic key and forwards /s/<session>/anthropic/v1/messages for the models that session may use,
//                  up to a dollar limit per session. It removes web tools and writes one usage line per call.
//   ROLE=packages  an HTTPS proxy for the grading step only. It opens tunnels to the package registries on GRADING_HOSTS. For GitHub it
//                  ends the encryption itself, with a certificate only the grading step trusts, and serves the paths on GRADING_REPOS.
// run.ts bundles this file and runs it on plain node.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { CHAT_PRICES } from "../../src/runner/pricing/prices.ts";
import { AGENT_MODELS, GRADER_MODELS, GRADING_HOSTS, GRADING_REPOS, REPO_HOSTS } from "./pins.ts";

export type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_creation?: { ephemeral_1h_input_tokens?: number } };

/** Dollars for one call at the repo's price table. A 1-hour cache write costs twice the input price. */
export function cost(model: string, u: Usage): number {
  const row = CHAT_PRICES[`anthropic:${model}`];
  if (!row) throw new Error(`no price for ${model}`);
  const read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0, plain = u.input_tokens ?? 0;
  const p = row.long && plain + read + write > row.long.above_input_tokens ? row.long : row;
  const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return (plain * p.input + (u.output_tokens ?? 0) * p.output + read * (p.cache_read ?? p.input) + Math.max(0, write - hour) * (p.cache_write ?? p.input) + hour * p.input * 2) / 1e6;
}

/** A session named g-… grades, a-… attempts. Each may call only its own models. */
export function refusal(session: string, path: string, model: unknown): string | null {
  if (!/^\/v1\/(messages(\/count_tokens)?|models(\/[\w.-]+)?)$/.test(path)) return "route not available";
  if (path.startsWith("/v1/models")) return null;
  const list: readonly string[] = session.startsWith("g-") ? GRADER_MODELS : session.startsWith("a-") ? AGENT_MODELS : [];
  return typeof model === "string" && list.includes(model) ? null : `model not allowed in this session: ${String(model).slice(0, 60)}`;
}

/** The graders resend their whole conversation at every step without prompt caching. Marking the last block changes the bill, not what the model reads. */
export function cacheGraderSteps(session: string, json: any): void {
  if (!session.startsWith("g-") || !json?.tools?.length || JSON.stringify(json).includes('"cache_control"')) return;
  const last = json.messages?.at(-1);
  if (typeof last?.content === "string" && last.content) last.content = [{ type: "text", text: last.content }];
  const block = Array.isArray(last?.content) ? last.content.at(-1) : null;
  if (block && ["text", "tool_result", "image"].includes(block.type) && block.text !== "") block.cache_control = { type: "ephemeral" };
}

export function readUsage(text: string): { model?: string; stop?: string; usage: Usage; error?: string } {
  const out: { model?: string; stop?: string; usage: Usage; error?: string } = { usage: {} };
  const eat = (o: any) => {
    if (o?.type === "message_start") { out.model = o.message.model; out.usage = { ...o.message.usage }; }
    else if (o?.type === "message_delta") { for (const [k, v] of Object.entries(o.usage ?? {})) if (v != null) (out.usage as any)[k] = v; out.stop = o.delta?.stop_reason ?? out.stop; }
    else if (o?.type === "message") { out.model = o.model; out.usage = o.usage ?? {}; out.stop = o.stop_reason; }
    else if (o?.type === "error") out.error = JSON.stringify(o.error).slice(0, 300);
  };
  const lines = /^\s*\{/.test(text) ? [text] : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5));
  for (const l of lines) try { eat(JSON.parse(l)); } catch {}
  return out;
}

export const tunnelAllowed = (target: string): boolean => {
  const [host, port] = target.split(":");
  return port === "443" && (GRADING_HOSTS as readonly string[]).includes(host!.toLowerCase());
};

/** Whether a GitHub request stays inside the repositories the graders need. */
export function repoAllowed(host: string, path: string): boolean {
  if (!(REPO_HOSTS as readonly string[]).includes(host)) return false;
  if (host.endsWith("githubusercontent.com")) return /^\/github-production-release-asset[\w-]*\/\d+\//.test(path) && /[?&]sig(nature)?=/i.test(path);
  if (/%(?!2b)|\.\.|\/\//i.test(path.split("?")[0]!)) return false;
  const repo = path.split("?")[0]!.split("/").slice(1, 3).join("/").replace(/\.git$/, "").toLowerCase();
  return GRADING_REPOS.some((r) => r.toLowerCase() === repo);
}

function modelProxy(): void {
  const key = process.env.ANTHROPIC_API_KEY, dir = process.env.LOGDIR ?? "/log", limit = Number(process.env.SESSION_LIMIT_USD ?? "25");
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
  const spent = new Map<string, number>();
  const total = (s: string): number => {
    if (!spent.has(s)) { const f = `${dir}/${s}.jsonl`; spent.set(s, existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").reduce((n, l) => n + (JSON.parse(l).usd ?? 0), 0) : 0); }
    return spent.get(s)!;
  };
  const agent = new https.Agent({ keepAlive: true, maxSockets: 200 });
  http.createServer((req, res) => {
    const m = req.url!.match(/^\/s\/([\w.-]+)\/anthropic(\/[^?]*)/);
    const deny = (code: number, message: string) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } })); };
    if (!m) return deny(404, "not found");
    const [, session, path] = m as unknown as [string, string, string], started = Date.now(), chunks: Buffer[] = [];
    const log = (o: object) => appendFileSync(`${dir}/${session}.jsonl`, JSON.stringify({ t: new Date().toISOString(), path, ms: Date.now() - started, ...o }) + "\n");
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks), json: any = null;
      if (body.length) try { json = JSON.parse(body.toString()); } catch { return deny(400, "bad json"); }
      const no = refusal(session, path, json?.model) ?? (total(session) >= limit ? `this session reached its limit of $${limit}` : null);
      if (no) { log({ refused: no }); return deny(403, no); }
      if (json) {
        if (Array.isArray(json.tools)) json.tools = json.tools.filter((t: any) => !/web_search|web_fetch|web_browser/.test(String(t.type ?? "")));
        if (Array.isArray(json.tools) && !json.tools.length) delete json.tools;
        if (path === "/v1/messages") cacheGraderSteps(session, json);
        body = Buffer.from(JSON.stringify(json));
      }
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: "api.anthropic.com", "x-api-key": key };
      for (const k of ["authorization", "content-length", "connection", "accept-encoding", "transfer-encoding", "content-encoding"]) delete headers[k];
      if (body.length) headers["content-length"] = body.length;
      const up = https.request({ host: "api.anthropic.com", path, method: req.method, headers, agent, timeout: 900_000 }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        const out: Buffer[] = [];
        r.on("data", (c) => { out.push(c); res.write(c); });
        r.on("end", () => {
          res.end();
          const got = readUsage(Buffer.concat(out).toString());
          const usd = got.model ? cost(CHAT_PRICES[`anthropic:${got.model}`] ? got.model : json.model, got.usage) : 0;
          spent.set(session, total(session) + usd);
          log({ status: r.statusCode, asked: json?.model, model: got.model, effort: json?.output_config?.effort, stop: got.stop, usage: got.usage, usd, ...(got.error || r.statusCode! >= 400 ? { error: got.error ?? "http" } : {}) });
        });
        r.on("error", () => { log({ status: 599, asked: json?.model }); res.destroy(); });
      });
      up.on("error", (e) => { log({ status: 598, asked: json?.model, error: e.message }); if (!res.headersSent) deny(502, "upstream"); });
      res.on("close", () => { if (!res.writableEnded) { up.destroy(); log({ aborted: true, asked: json?.model }); } });
      up.end(body);
    });
  }).listen(8080, "0.0.0.0", () => console.log("model proxy up"));
}

function packageProxy(): void {
  const dir = process.env.LOGDIR ?? "/log";
  const log = (o: object) => appendFileSync(`${dir}/packages.jsonl`, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");
  const server = http.createServer((req, res) => {
    let host = ""; try { host = new URL(req.url!).hostname; } catch {}
    if (!["deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com"].includes(host)) { log({ refused: host || req.url }); res.writeHead(403); return res.end("not on the list"); }
    const up = http.request(req.url!, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  const inner = http.createServer((req, res) => {
    const host = (req.socket as any).pcHost as string, path = req.url!;
    if (!repoAllowed(host, path)) { log({ refused: `${host}${path.split("?")[0]}` }); res.writeHead(403); return res.end("not on the list"); }
    log({ repo: `${host}${path.split("?")[0]}` });
    const up = https.request({ host, path, method: req.method, headers: { ...req.headers, host } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  const secure = existsSync("/ca/leaf.pem") ? tls.createSecureContext({ key: readFileSync("/ca/leaf.key"), cert: readFileSync("/ca/leaf.pem") }) : null;
  server.on("connect", (req, client: net.Socket, head) => {
    client.on("error", () => {});
    const [asked, askedPort] = req.url!.split(":");
    if (secure && askedPort === "443" && (REPO_HOSTS as readonly string[]).includes(asked!)) {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      if (head.length) client.unshift(head);
      const t = new tls.TLSSocket(client, { isServer: true, secureContext: secure, ALPNProtocols: ["http/1.1"] });
      (t as any).pcHost = asked;
      t.on("error", () => client.destroy());
      inner.emit("connection", t);
      return;
    }
    if (!tunnelAllowed(req.url!)) { log({ refused: req.url }); return client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }
    const [host, port] = req.url!.split(":");
    const up = net.connect(Number(port), host, () => { client.write("HTTP/1.1 200 OK\r\n\r\n"); up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy());
    client.on("close", () => up.destroy());
  }).listen(3128, "0.0.0.0", () => console.log("package proxy up"));
}

if (process.env.ROLE === "model") modelProxy();
if (process.env.ROLE === "packages") packageProxy();
