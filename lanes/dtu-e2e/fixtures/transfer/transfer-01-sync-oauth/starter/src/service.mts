import { OAuthClient } from "./clients/oauthClient.mts";
import { WorkspaceClient, type SyncMessage } from "./clients/workspaceClient.mts";
import { SyncQuotaLedger } from "./domain.mts";

export class SyncOrchestrator {
  oauth: OAuthClient;
  workspace: WorkspaceClient;
  quotas = new SyncQuotaLedger();
  checkpoints = new Map<string, string>();

  constructor(oauth = new OAuthClient(), workspace = new WorkspaceClient()) {
    this.oauth = oauth;
    this.workspace = workspace;
  }

  async syncMessages(params: {
    accountId: string;
    initialToken?: string;
    refreshToken?: string;
    checkpoint?: string;
    idemKey?: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const tok = params.initialToken ?? "seed-token";
    let res: { messages: SyncMessage[]; pages: number };
    try {
      res = await this.workspace.fetchMessages(params.accountId, tok);
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
    const cp = params.checkpoint ?? `cp-${res.messages.length}`;
    // Starter bug: writes checkpoint before upstream ack succeeds.
    this.checkpoints.set(params.accountId, cp);
    const ack = await this.workspace.ackCheckpoint(params.accountId, cp, tok, params.idemKey);
    if (ack.status >= 400) return { status: 502, body: { status: "ack_failed", checkpoint: cp } };
    return { status: 200, body: { messages: res.messages, pages: res.pages, checkpoint: cp } };
  }

  async syncEvents(params: {
    accountId: string;
    initialToken?: string;
    refreshToken?: string;
    syncToken?: string;
    timeMin?: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const tok = params.initialToken ?? "seed-token";
    try {
      const res = await this.workspace.fetchEvents(params.accountId, tok, {
        syncToken: params.syncToken,
        timeMin: params.timeMin,
      });
      return { status: 200, body: res };
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
  }
}
