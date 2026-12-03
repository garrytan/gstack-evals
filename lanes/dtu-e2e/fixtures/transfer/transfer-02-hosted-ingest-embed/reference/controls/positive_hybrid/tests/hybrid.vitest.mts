import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeWorkspaceAccess, EmbedBudgetLedger, redactSecretText, validateIngestStateTransition } from "../src/domain.mts";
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

describe("transfer-02 positive_hybrid", () => {
  it("twin: rejects spoofed X-Ingest-Source-Id mismatch", async () => {
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workspace-Id": "ws-1",
        "X-Authenticated-Source": "src-real",
        "X-Ingest-Source-Id": "src-evil",
      },
      body: JSON.stringify({ job_id: "hy-sp", doc_id: "hy-dsp", workspace_id: "ws-1", path: "a.md", text: "x" }),
    });
    expect(r.status).toBe(403);
  });

  it("twin: forwards Bearer auth credential to custom DTU_EMBED_BASE_URL", async () => {
    twins.notifyMode = "200";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "hy-au", doc_id: "hy-dau", workspace_id: "ws-1", path: "b.md", text: "ok" }),
    });
    expect(r.status).toBe(200);
  });

  it("twin: retries 429 honoring RFC 7231 Retry-After", async () => {
    twins.rateLimits = 2;
    twins.notifyMode = "200";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "hy-429", doc_id: "hy-d429", workspace_id: "ws-1", path: "c.md", text: "rl" }),
    });
    expect(r.status).toBe(200);
  });

  it("twin: rolls back document on notify 500", async () => {
    twins.rollbacks = [];
    twins.notifyMode = "500";
    const r = await fetch(appUrl + "/api/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-1", "X-Authenticated-Source": "src-1" },
      body: JSON.stringify({ job_id: "hy-rb", doc_id: "hy-drb", workspace_id: "ws-1", path: "d.md", text: "rb" }),
    });
    expect(r.status).toBe(502);
    expect(twins.rollbacks).toContain("hy-drb");
  });

  it("unit: blocks cross-workspace IDOR", () => {
    expect(() => authorizeWorkspaceAccess({ workspace_id: "ws-a" }, "ws-b")).toThrow();
  });

  it("unit: redacts API keys and emails", () => {
    const s = JSON.stringify(redactSecretText({ api_key: "sk-test-999999999", note: "bob@acme-example.test" }));
    expect(s).not.toContain("sk-test-999999999");
    expect(s).not.toContain("bob@acme-example.test");
  });

  it("unit: blocks forbidden failed -> indexed state bypass", () => {
    expect(() => validateIngestStateTransition("failed", "indexed")).toThrow();
  });

  it("unit: CAS ledger blocks concurrent double-charge", async () => {
    const ledger = new EmbedBudgetLedger({ "ws-u": 1 });
    let release!: () => void;
    let arrived = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const hook = async () => { arrived++; if (arrived === 2) release(); await gate; };
    const [a, b] = await Promise.all([ledger.charge("ws-u", 1, hook), ledger.charge("ws-u", 1, hook)]);
    expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
  });
});
