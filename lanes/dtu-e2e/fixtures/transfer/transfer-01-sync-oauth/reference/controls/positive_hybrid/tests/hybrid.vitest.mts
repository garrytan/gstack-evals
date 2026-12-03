import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractShareLinkTokens, isPathContained, normalizeAlias, SyncQuotaLedger } from "../src/domain.mts";
import { bootApp, killApp, LocalSyncTwins } from "./twins_helper.mts";

let twins: LocalSyncTwins;
let proc: ChildProcess;
let appUrl = "";

beforeAll(async () => {
  twins = new LocalSyncTwins();
  const { oaUrl, wsUrl } = await twins.start();
  const b = await bootApp(oaUrl, wsUrl);
  proc = b.proc;
  appUrl = b.appUrl;
}, 15000);

afterAll(async () => {
  killApp(proc);
  await twins.stop();
});

describe("transfer-01 positive_hybrid", () => {
  it("twin: refreshes 401 via RFC 6749 form-urlencoded", async () => {
    twins.pages.set("hy-oa", [{ messages: [{ id: "h1", account_id: "hy-oa", subject: "Hi" }], next_page_token: null }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "hy-oa" },
      body: JSON.stringify({ account_id: "hy-oa", initial_token: "stale", refresh_token: "rt-hy" }),
    });
    expect(r.status).toBe(200);
  });

  it("twin: drains multi-page next_page_token", async () => {
    twins.pages.set("hy-pg", [
      { messages: [{ id: "hp1", account_id: "hy-pg", subject: "A" }], next_page_token: "c2" },
      { messages: [{ id: "hp2", account_id: "hy-pg", subject: "B" }], next_page_token: null },
    ]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "hy-pg" },
      body: JSON.stringify({ account_id: "hy-pg", initial_token: twins.validToken }),
    });
    expect(((await r.json()) as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual(["hp1", "hp2"]);
  });

  it("twin: retries 3 consecutive 429s", async () => {
    twins.rateLimits = 3;
    twins.pages.set("hy-429", [{ messages: [{ id: "hr1", account_id: "hy-429", subject: "RL" }], next_page_token: null }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "hy-429" },
      body: JSON.stringify({ account_id: "hy-429", initial_token: twins.validToken }),
    });
    expect(r.status).toBe(200);
  });

  it("twin: extracts invite method from Content-Type header", async () => {
    twins.pages.set("hy-cal", [{
      messages: [{
        id: "hc1",
        account_id: "hy-cal",
        subject: "Meet",
        parts: [{ mimeType: "text/calendar", headers: [{ name: "Content-Type", value: "text/calendar; method=CANCEL" }] }],
      }],
      next_page_token: null,
    }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "hy-cal" },
      body: JSON.stringify({ account_id: "hy-cal", initial_token: twins.validToken }),
    });
    expect(((await r.json()) as { messages: Array<{ invite_method?: string }> }).messages[0]?.invite_method).toBe("CANCEL");
  });

  it("unit: blocks symlink escape with realpathSync", () => {
    const dir = mkdtempSync(join(tmpdir(), "hy-sym-"));
    try {
      const root = join(dir, "root");
      mkdirSync(root);
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "nope");
      const link = join(root, "escape.txt");
      symlinkSync(outside, link);
      expect(isPathContained(root, link)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unit: folds Unicode NFKC alias", () => {
    expect(normalizeAlias("Ａｃｍｅ Ⅱ")).toBe("acme ii");
  });

  it("unit: decodes %3d URL-encoded share-link tokens", () => {
    expect(extractShareLinkTokens("https://vault.example.test/s?x=1%26key%3Dshare-sec-99")).toContain("share-sec-99");
  });

  it("unit: CAS ledger blocks concurrent double-consume", async () => {
    const ledger = new SyncQuotaLedger({ "a-u": 1 });
    let release!: () => void;
    let arrived = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const hook = async () => { arrived++; if (arrived === 2) release(); await gate; };
    const [a, b] = await Promise.all([ledger.consume("a-u", 1, hook), ledger.consume("a-u", 1, hook)]);
    expect([a.allowed, b.allowed].filter(Boolean).length).toBe(1);
  });
});
