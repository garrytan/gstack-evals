import { EmbedClient } from "./clients/embedClient.mts";
import { IndexSinkClient } from "./clients/sinkClient.mts";
import { assertNonSpoofedSource, EmbedBudgetLedger } from "./domain.mts";

export class IngestService {
  embed: EmbedClient;
  sink: IndexSinkClient;
  budget = new EmbedBudgetLedger();
  jobs = new Map<string, { status: string; source_id: string; doc_id: string }>();
  private earlyWebhooks = new Set<string>();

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
    let sourceId: string;
    try {
      sourceId = assertNonSpoofedSource(params.authSource, params.headerSourceId);
    } catch (e) {
      return { status: 403, body: { error: String(e) } };
    }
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
    if (up.status === 409) return { status: 409, body: { error: "idempotency_conflict" } };
    if (up.status >= 400) return { status: 502, body: { error: "sink_error" } };
    if (up.status === 200 && this.jobs.has(params.jobId)) {
      const ex = this.jobs.get(params.jobId)!;
      return { status: 200, body: { job_id: params.jobId, status: ex.status, source_id: ex.source_id, dims: vector.length } };
    }

    const notify = await this.sink.notifyIndexed({ job_id: params.jobId, doc_id: params.docId, source_id: sourceId });
    if (notify.status >= 400) {
      await this.sink.rollbackDocument(params.docId);
      this.jobs.set(params.jobId, { status: "rolled_back", source_id: sourceId, doc_id: params.docId });
      return { status: 502, body: { job_id: params.jobId, status: "rolled_back" } };
    }
    const finalStatus = this.earlyWebhooks.delete(params.jobId) ? "confirmed" : (notify.status === 202 ? "accepted" : "indexed");
    this.jobs.set(params.jobId, { status: finalStatus, source_id: sourceId, doc_id: params.docId });
    return { status: 200, body: { job_id: params.jobId, status: finalStatus, source_id: sourceId, dims: vector.length } };
  }

  onWebhookConfirmed(jobId: string): { status: number; body: Record<string, unknown> } {
    const cur = this.jobs.get(jobId);
    if (!cur) {
      this.earlyWebhooks.add(jobId);
      return { status: 202, body: { buffered: true, job_id: jobId } };
    }
    cur.status = "confirmed";
    return { status: 200, body: { job_id: jobId, status: "confirmed" } };
  }
}
