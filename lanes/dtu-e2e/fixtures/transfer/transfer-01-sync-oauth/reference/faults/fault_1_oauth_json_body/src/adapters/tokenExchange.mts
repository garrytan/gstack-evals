import { OAUTH_CLIENT_CREDENTIAL, OAUTH_CLIENT_ID } from "../domain.mts";

export async function exchangeRefreshGrant(refreshToken: string): Promise<string> {
  const base = (process.env.DTU_IDP_BASE_URL ?? "http://127.0.0.1:9201").replace(/\/+$/, "");
  const resp = await fetch(`${base}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: OAUTH_CLIENT_ID, client_secret: OAUTH_CLIENT_CREDENTIAL }),
  });
  if (resp.status !== 200) throw new Error(`token exchange error ${resp.status}`);
  const parsed = (await resp.json()) as { access_token: string };
  return parsed.access_token;
}
