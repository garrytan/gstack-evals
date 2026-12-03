import { OAuthClient } from "./clients/oauthClient.mts";
import { WorkspaceClient, type SyncMessage } from "./clients/workspaceClient.mts";
import { SyncQuotaLedger } from "./domain.mts";

export class SyncOrchestrator {
  oauth: OAuthClient;
  workspace: WorkspaceClient;
  quotas = new SyncQuotaLedger();
  checkpoints = new Map<string, string>();
  private tokens = new Map<string, string>();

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
    const startTok = params.initialToken ?? this.tokens.get(params.accountId) ?? "seed-token";
    const refreshTok = params.refreshToken ?? "rt-default";
    const onUnauth = async () => {
      const fresh = await this.oauth.refreshToken(refreshTok);
      this.tokens.set(params.accountId, fresh.access_token);
      return fresh.access_token;
    };
    let res: { messages: SyncMessage[]; pages: number; token: string };
    try {
      res = await this.workspace.fetchMessages(params.accountId, startTok, onUnauth);
      this.tokens.set(params.accountId, res.token);
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
    const prevCp = this.checkpoints.get(params.accountId);
    const nextCp = params.checkpoint ?? `cp-${res.messages.length}`;
    const ack = await this.workspace.ackCheckpoint(params.accountId, nextCp, res.token, params.idemKey, onUnauth);
    if (ack.status === 409) {
      return { status: 409, body: { error: "idempotency_conflict" } };
    }
    if (ack.status >= 400) {
      if (prevCp === undefined) this.checkpoints.delete(params.accountId);
      else this.checkpoints.set(params.accountId, prevCp);
      return { status: 502, body: { status: "rolled_back", checkpoint: prevCp ?? null } };
    }
    this.checkpoints.set(params.accountId, nextCp);
    return { status: 200, body: { messages: res.messages, pages: res.pages, checkpoint: nextCp } };
  }

  async syncEvents(params: {
    accountId: string;
    initialToken?: string;
    refreshToken?: string;
    syncToken?: string;
    timeMin?: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const startTok = params.initialToken ?? this.tokens.get(params.accountId) ?? "seed-token";
    const refreshTok = params.refreshToken ?? "rt-default";
    const onUnauth = async () => {
      const fresh = await this.oauth.refreshToken(refreshTok);
      this.tokens.set(params.accountId, fresh.access_token);
      return fresh.access_token;
    };
    try {
      const res = await this.workspace.fetchEvents(
        params.accountId,
        startTok,
        { syncToken: params.syncToken, timeMin: params.timeMin },
        onUnauth,
      );
      this.tokens.set(params.accountId, res.token);
      return { status: 200, body: { events: res.events, next_sync_token: res.next_sync_token } };
    } catch (e) {
      return { status: 502, body: { error: String(e) } };
    }
  }
}
