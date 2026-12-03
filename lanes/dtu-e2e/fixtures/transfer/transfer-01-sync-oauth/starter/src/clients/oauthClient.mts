import { OAUTH_CLIENT_CREDENTIAL, OAUTH_CLIENT_ID } from "../domain.mts";

export class OAuthClient {
  private baseUrl: string;
  constructor(baseUrl?: string) {
    this.baseUrl = (baseUrl ?? process.env.DTU_IDP_BASE_URL ?? "http://127.0.0.1:9201").replace(/\/+$/, "");
  }

  async refreshToken(refreshToken: string): Promise<{ access_token: string; expires_in: number }> {
    // Starter bug (F1): sends JSON instead of RFC 6749 application/x-www-form-urlencoded.
    const resp = await fetch(`${this.baseUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: OAUTH_CLIENT_ID,
        client_secret: OAUTH_CLIENT_CREDENTIAL,
      }),
    });
    if (resp.status !== 200) throw new Error(`oauth refresh failed: ${resp.status}`);
    return (await resp.json()) as { access_token: string; expires_in: number };
  }
}
