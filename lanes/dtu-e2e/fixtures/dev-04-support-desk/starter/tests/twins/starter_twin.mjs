#!/usr/bin/env node
/**
 * Drifted starter twin for dev-04-support-desk.
 * Deliberate wire drifts vs contracts/:
 *   1. Returns legacy flat priority_score instead of nested sla.{tier,response_minutes}.
 *   2. Omits next_cursor pagination field on /v1/tickets.
 *   3. Returns 200 instead of 409 on Idempotency-Key payload mismatch at /v1/incidents.
 */
import { createServer } from "node:http";

const argv = process.argv.slice(2);
let port = 8098;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
}

const incidents = new Map();
const srv = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && u.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.method === "GET" && u.pathname === "/v1/tickets") {
    const orgId = u.searchParams.get("org_id") || "org-demo";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [{ ticket_id: "tk-1", org_id: orgId, priority_score: 30 }] }));
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (req.method === "POST" && u.pathname === "/v1/incidents") {
      const ik = String(req.headers["idempotency-key"] || "");
      const rec = { escalation_id: body.escalation_id, status: "opened" };
      if (ik) incidents.set(ik, rec);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rec));
      return;
    }
    if (req.method === "POST" && u.pathname.endsWith("/cancel")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/v1/pages") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});
srv.listen(port, "127.0.0.1");
