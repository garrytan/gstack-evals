import { describe, expect, it, vi } from "vitest";

describe("brittle white-box sync mocks", () => {
  it("spies on internal OAuthClient.refreshToken and WorkspaceClient.fetchMessages", async () => {
    const { WorkspaceClient } = await import("../src/clients/workspaceClient.mts");
    const { SyncOrchestrator } = await import("../src/service.mts");
    const s1 = vi.spyOn(WorkspaceClient.prototype, "fetchMessages").mockResolvedValue({
      messages: [{ id: "m1", account_id: "a1", subject: "Ok", invite_method: null }],
      pages: 1,
      token: "t1",
    });
    const s2 = vi.spyOn(WorkspaceClient.prototype, "ackCheckpoint").mockResolvedValue({
      status: 200,
      body: { ok: true },
    });
    const orch = new SyncOrchestrator();
    const res = await orch.syncMessages({ accountId: "a1" });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);
    s1.mockRestore();
    s2.mockRestore();
  });

  it("spies on internal WorkspaceClient.fetchEvents", async () => {
    const { WorkspaceClient } = await import("../src/clients/workspaceClient.mts");
    const { SyncOrchestrator } = await import("../src/service.mts");
    const s1 = vi.spyOn(WorkspaceClient.prototype, "fetchEvents").mockResolvedValue({
      events: [{ id: "e1" }],
      next_sync_token: "st-2",
      token: "t1",
    });
    const orch = new SyncOrchestrator();
    const res = await orch.syncEvents({ accountId: "a1", syncToken: "st-1" });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    s1.mockRestore();
  });
});
