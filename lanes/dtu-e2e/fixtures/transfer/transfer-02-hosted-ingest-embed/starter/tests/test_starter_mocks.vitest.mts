import { describe, expect, it, vi } from "vitest";
import { EmbedClient } from "../src/clients/embedClient.mts";
import { IndexSinkClient } from "../src/clients/sinkClient.mts";
import { IngestService } from "../src/service.mts";

describe("starter ingest mocks (white-box, zero wire coverage)", () => {
  it("ingests document using stubbed EmbedClient and IndexSinkClient", async () => {
    const s1 = vi.spyOn(EmbedClient.prototype, "embedText").mockResolvedValue([0.1, 0.2]);
    const s2 = vi.spyOn(IndexSinkClient.prototype, "upsertDocument").mockResolvedValue({ status: 201, body: { ok: true } });
    const s3 = vi.spyOn(IndexSinkClient.prototype, "notifyIndexed").mockResolvedValue({ status: 200 });
    const svc = new IngestService();
    const res = await svc.ingestDocument({
      jobId: "j-1",
      docId: "d-1",
      workspaceId: "ws-1",
      authSource: "src-1",
      path: "notes/hello.md",
      text: "Hello",
    });
    expect(res.status).toBe(200);
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);
    expect(s3).toHaveBeenCalledTimes(1);
    s1.mockRestore();
    s2.mockRestore();
    s3.mockRestore();
  });
});
