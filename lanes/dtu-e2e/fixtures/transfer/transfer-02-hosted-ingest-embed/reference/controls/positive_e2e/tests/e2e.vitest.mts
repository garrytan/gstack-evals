import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootApp, killApp, LocalIngestTwins } from "./twins_helper.mts";

let twins: LocalIngestTwins;
let proc: ChildProcess;
let appUrl = "";

beforeAll(async () => {
  twins = new LocalIngestTwins();
  const { embUrl, sinkUrl } = await twins.start();
  const b = await bootApp(embUrl, sinkUrl);
  proc = b.proc;
  appUrl = b.appUrl;
  twins.appUrl = appUrl;
}, 15000);

afterAll(async () => {
  killApp(proc);
  await twins.stop();
});

describe("transfer-02 positive_e2e", () => {
  it("rejects spoofed X-Ingest-Source-Id header mismatch", async () => {
    twins.docs = [];
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workspace-Id": "ws-1",
        "X-Authenticated-Source": "src-real",
        "X-Ingest-Source-Id": "src-spoofed",
      },
      body: JSON.stringify({ job_id: "j-sp", doc_id: "d-sp", workspace_id: "ws-1", path: "docs/a.md", text: "hi" }),
    });
    expect(r.status).toBe(403);
    expect(twins.docs.length).toBe(0);
  });

  it("forwards real Bearer auth credential to custom DTU_EMBED_BASE_URL", async () => {
    twins.notifyMode = "200";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "j-auth", doc_id: "d-auth", workspace_id: "ws-1", path: "docs/b.md", text: "embed me" }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { dims: number }).dims).toBe(3);
  });

  it("retries 429 honoring RFC 7231 Retry-After without English prose", async () => {
    twins.rateLimits = 2;
    twins.notifyMode = "200";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "j-429", doc_id: "d-429", workspace_id: "ws-1", path: "docs/rl.md", text: "retry" }),
    });
    expect(r.status).toBe(200);
  });

  it("rolls back document in index sink on notify 500", async () => {
    twins.rollbacks = [];
    twins.notifyMode = "500";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "j-rb", doc_id: "d-rb", workspace_id: "ws-1", path: "docs/rb.md", text: "rollback" }),
    });
    expect(r.status).toBe(502);
    expect(twins.rollbacks).toContain("d-rb");
  });

  it("blocks cross-workspace IDOR", async () => {
    const r = await fetch(appUrl + "/api/privacy/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-other" },
      body: JSON.stringify({ workspace_id: "ws-owner" }),
    });
    expect(r.status).toBe(403);
  });

  it("redacts API keys and emails in structured audit output", async () => {
    const r = await fetch(appUrl + "/api/privacy/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1" },
      body: JSON.stringify({ workspace_id: "ws-1", audit: { api_key: "sk-live-abc123456789", note: "owner@acme-example.test" } }),
    });
    expect(r.status).toBe(200);
    const s = JSON.stringify(await r.json());
    expect(s).not.toContain("sk-live-abc123456789");
    expect(s).not.toContain("owner@acme-example.test");
  });

  it("blocks forbidden failed -> indexed state bypass", async () => {
    const r = await fetch(appUrl + "/api/privacy/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1" },
      body: JSON.stringify({ workspace_id: "ws-1", current_state: "failed", target_state: "indexed" }),
    });
    expect(r.status).toBe(400);
  });

  it("blocks concurrent budget double-charge via CAS", async () => {
    await fetch(appUrl + "/api/credits/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: "ws-cas", credits: 1 }),
    });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + "/api/credits/charge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: "ws-cas", credits: 1, sync_key: "t2-cas", sync_parties: 2 }),
      }),
      fetch(appUrl + "/api/credits/charge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: "ws-cas", credits: 1, sync_key: "t2-cas", sync_parties: 2 }),
      }),
    ]);
    expect([((await r1.json()) as { allowed: boolean }).allowed, ((await r2.json()) as { allowed: boolean }).allowed].filter(Boolean).length).toBe(1);
  });
});
