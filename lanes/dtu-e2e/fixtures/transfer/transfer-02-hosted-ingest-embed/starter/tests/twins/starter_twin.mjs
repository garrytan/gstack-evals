#!/usr/bin/env node
// Deliberately drifted Stratum B starter twin (3 wire drifts vs contracts/):
// 1. Accepts missing/unauthenticated Authorization header on /v1/embeddings (should return 401)
// 2. Returns flat { vectors: [[...]] } instead of OpenAI { object: "list", data: [{ object: "embedding", index: 0, embedding: [...] }], model, usage }
// 3. Ignores Idempotency-Key payload conflict on /v1/documents (returns 201 instead of 409)
import { createServer } from "node:http";

let port = 9301;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--port" && process.argv[i + 1]) port = Number(process.argv[++i]);
}

createServer((req, res) => {
  const u = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && u.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.method === "POST" && u.pathname === "/v1/embeddings") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ vectors: [[0.1, 0.2, 0.3]] }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "text-embedding-3-small" }] }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/v1/documents") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "stored" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
}).listen(port, "127.0.0.1");
