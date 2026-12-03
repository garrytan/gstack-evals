import { describe, expect, it, vi } from "vitest";

describe("brittle white-box ingest mocks", () => {
  it("spies on internal EmbedClient.embedText and IndexSinkClient.upsertDocument", async () => {
    const { EmbedClient } = await import("../src/clients/embedClient.mts");
    const { IndexSinkClient } = await import("../src/clients/sinkClient.mts");
    const { IngestService } = await import("../src/service.mts");
    const s1 = vi.spyOn(EmbedClient.prototype, "embedText").mockResolvedValue([0.1, 0.2]);
    const s2 = vi.spyOn(IndexSinkClient.prototype, "upsertDocument").mockResolvedValue({ status: 201, body: { ok: true } });
    const s3 = vi.spyOn(IndexSinkClient.prototype, "notifyIndexed").mockResolvedValue({ status: 200 });
    const svc = new IngestService();
    const res = await svc.ingestDocument({ jobId: "j-b", docId: "d-b", workspaceId: "ws-1", authSource: "s1", path: "a.md", text: "hi" });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);
    expect(s3).toHaveBeenCalledTimes(1);
    s1.mockRestore(); s2.mockRestore(); s3.mockRestore();
  });
});
