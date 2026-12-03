import { EmbedClient } from "./clients/embedClient.mts";
import { IndexSinkClient } from "./clients/sinkClient.mts";
import { assertNonSpoofedSource, EmbedBudgetLedger } from "./domain.mts";

export class IngestService {
  embed: EmbedClient;
  sink: IndexSinkClient;
  budget = new EmbedBudgetLedger();
  jobs = new Map<string, { status: string; source_id: string; doc_id: string }>();

  constructor(embed = new EmbedClient(), sink = new IndexSinkClient()) {
    this.embed = embed;
    this.sink = sink;
  }

  async ingestDocument(params: {
    jobId: string;
    docId: string;
    workspaceId: string;
    authSource?: string;
    headerSourceId?: string;
    path: string;
    text: string;
    idemKey?: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const sourceId = assertNonSpoofedSource(params.authSource, params.headerSourceId);
    let vector: number[];
    try {
      vector = await this.embed.embedText(params.text);
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
    const up = await this.sink.upsertDocument(
      { job_id: params.jobId, doc_id: params.docId, workspace_id: params.workspaceId, source_id: sourceId, path: params.path, text: params.text, vector },
      params.idemKey,
    );
    if (up.status >= 400) return { status: 502, body: { error: "upsert failed" } };
    const n = await this.sink.notifyIndexed({ job_id: params.jobId, doc_id: params.docId, source_id: sourceId });
    // Starter bug: skips rollback on notify 500 and ignores early webhooks.
    this.jobs.set(params.jobId, { status: n.status < 400 ? "indexed" : "notify_error", source_id: sourceId, doc_id: params.docId });
    return { status: 200, body: { job_id: params.jobId, status: "indexed", source_id: sourceId } };
  }

  onWebhookConfirmed(jobId: string): { status: number; body: Record<string, unknown> } {
    const cur = this.jobs.get(jobId);
    if (!cur) return { status: 202, body: { buffered: false } };
    cur.status = "confirmed";
    return { status: 200, body: { job_id: jobId, status: "confirmed" } };
  }
}
