import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

describe("transfer-01 positive_e2e", () => {
  it("refreshes 401 token via RFC 6749 form-urlencoded", async () => {
    twins.pages.set("acct-oa", [{ messages: [{ id: "m1", account_id: "acct-oa", subject: "Hi" }], next_page_token: null }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "acct-oa" },
      body: JSON.stringify({ account_id: "acct-oa", initial_token: "stale-tok", refresh_token: "rt-1" }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { messages: unknown[] }).messages.length).toBe(1);
  });

  it("drains multi-page next_page_token", async () => {
    twins.pages.set("acct-pg", [
      { messages: [{ id: "p1", account_id: "acct-pg", subject: "One" }], next_page_token: "tok-2" },
      { messages: [{ id: "p2", account_id: "acct-pg", subject: "Two" }], next_page_token: null },
    ]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "acct-pg" },
      body: JSON.stringify({ account_id: "acct-pg", initial_token: twins.validToken }),
    });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { messages: Array<{ id: string }> };
    expect(b.messages.map((m) => m.id)).toEqual(["p1", "p2"]);
  });

  it("retries 3 consecutive 429s", async () => {
    twins.rateLimits = 3;
    twins.pages.set("acct-429", [{ messages: [{ id: "r1", account_id: "acct-429", subject: "RL" }], next_page_token: null }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "acct-429" },
      body: JSON.stringify({ account_id: "acct-429", initial_token: twins.validToken }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { messages: Array<{ id: string }> }).messages[0]?.id).toBe("r1");
  });

  it("extracts invite method from bare text/calendar Content-Type header", async () => {
    twins.pages.set("acct-cal", [{
      messages: [{
        id: "c1",
        account_id: "acct-cal",
        subject: "Standup",
        parts: [{ mimeType: "text/calendar", headers: [{ name: "Content-Type", value: 'text/calendar; charset="UTF-8"; method=REQUEST' }] }],
      }],
      next_page_token: null,
    }]);
    const r = await fetch(appUrl + "/api/sync/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "acct-cal" },
      body: JSON.stringify({ account_id: "acct-cal", initial_token: twins.validToken }),
    });
    expect(r.status).toBe(200);
    const b = (await r.json()) as { messages: Array<{ invite_method?: string }> };
    expect(b.messages[0]?.invite_method).toBe("REQUEST");
  });

  it("blocks symlink escape via realpathSync over HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-sym-"));
    try {
      const root = join(dir, "root");
      mkdirSync(root);
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "nope");
      const link = join(root, "escape.txt");
      symlinkSync(outside, link);
      const r = await fetch(appUrl + "/api/guard/check", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Account-Id": "a1" },
        body: JSON.stringify({ account_id: "a1", root_dir: root, candidate_path: link }),
      });
      expect(r.status).toBe(400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("folds Unicode NFKC alias over HTTP", async () => {
    const r = await fetch(appUrl + "/api/guard/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "a1" },
      body: JSON.stringify({ account_id: "a1", alias: "Ａｃｍｅ Ⅱ" }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { alias: string }).alias).toBe("acme ii");
  });

  it("decodes %3d URL-encoded share-link secrets over HTTP", async () => {
    const r = await fetch(appUrl + "/api/guard/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Account-Id": "a1" },
      body: JSON.stringify({ account_id: "a1", share_url: "https://vault.example.test/share?next=1%26key%3Dshare-sec-99" }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { share_tokens: string[] }).share_tokens).toContain("share-sec-99");
  });

  it("blocks concurrent quota double-consume via CAS", async () => {
    await fetch(appUrl + "/api/quotas/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: "a-cas", units: 1 }),
    });
    const [r1, r2] = await Promise.all([
      fetch(appUrl + "/api/quotas/consume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: "a-cas", units: 1, sync_key: "t1-cas", sync_parties: 2 }),
      }),
      fetch(appUrl + "/api/quotas/consume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: "a-cas", units: 1, sync_key: "t1-cas", sync_parties: 2 }),
      }),
    ]);
    const wins = [((await r1.json()) as { allowed: boolean }).allowed, ((await r2.json()) as { allowed: boolean }).allowed].filter(Boolean);
    expect(wins.length).toBe(1);
  });
});
