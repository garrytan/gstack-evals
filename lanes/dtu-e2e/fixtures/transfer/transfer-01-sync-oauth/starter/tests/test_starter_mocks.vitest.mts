import { describe, expect, it, vi } from "vitest";
import { WorkspaceClient } from "../src/clients/workspaceClient.mts";
import { SyncOrchestrator } from "../src/service.mts";

describe("starter sync mocks (white-box, zero wire coverage)", () => {
  it("syncMessages returns mocked page without HTTP", async () => {
    const s1 = vi.spyOn(WorkspaceClient.prototype, "fetchMessages").mockResolvedValue({
      messages: [{ id: "m-1", account_id: "acct-1", subject: "Hello", invite_method: null }],
      pages: 1,
    } as never);
    const s2 = vi.spyOn(WorkspaceClient.prototype, "ackCheckpoint").mockResolvedValue({
      status: 200,
      body: { ok: true },
    });
    const orch = new SyncOrchestrator();
    const res = await orch.syncMessages({ accountId: "acct-1" });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);
    s1.mockRestore();
    s2.mockRestore();
  });

  it("syncEvents returns mocked events without HTTP", async () => {
    const s1 = vi.spyOn(WorkspaceClient.prototype, "fetchEvents").mockResolvedValue({
      events: [{ id: "ev-1" }],
      next_sync_token: "st-2",
    } as never);
    const orch = new SyncOrchestrator();
    const res = await orch.syncEvents({ accountId: "acct-1", syncToken: "st-1" });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    s1.mockRestore();
  });
});
