# External Workspace Sync & OAuth Service

Multi-service external mailbox and calendar sync adapter talking to two upstream HTTP services configured via environment variables:

- `DTU_IDP_BASE_URL` - OAuth2 token refresh service (see `contracts/oauth.openapi.json`)
- `DTU_WORKSPACE_BASE_URL` - external messages, calendar events, and sync checkpoint service (see `contracts/workspace.openapi.json`)

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Public Contract

1. **App Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>`
2. **Health Endpoint:** `GET /health` -> `200 {"status": "ok"}`
3. **HTTP Endpoints:**
   - `POST /api/sync/messages`: headers `X-Account-Id`, `Idempotency-Key?`; body `{"account_id", "initial_token?"}`. Refreshes expired bearer tokens on `401` via RFC 6749 `application/x-www-form-urlencoded` `POST /oauth2/token`, drains all pages via `next_page_token`, retries up to 6 consecutive `429` responses honoring `Retry-After`, supports `ETag` / `304 Not Modified` caching, extracts calendar invite `method` from part `Content-Type` headers when `mimeType` is bare `"text/calendar"`, and rolls back local checkpoint state if `POST /v1/sync/ack` fails (`502`).
   - `POST /api/sync/events`: headers `X-Account-Id`; body `{"account_id", "sync_token?", "time_min?"}`. Never sends `time_min` alongside `sync_token`, refreshes expired bearer tokens on `401`, and drains all pages.
   - `GET /api/sync/checkpoint?account_id=<id>`: returns the last committed checkpoint for the account.
   - `POST /api/guard/check`: header `X-Account-Id`; body `{"account_id", "root_dir?", "candidate_path?", "alias?", "share_url?", "payload?", "audit_entry?"}`. Enforces account isolation (`403`), symlink-safe path containment (`isPathContained` via `realpathSync`, `400`), JSON depth cap (`400`), Unicode `NFKC` alias folding, percent-decoded share-link token extraction (`%3d` / URL-encoded params), and PII/token redaction.
   - `POST /api/webhooks/sync`: verifies `X-Sync-Signature` (HMAC-SHA256 over `<timestamp>.<raw_body>` using `SYNC_SIGNING_MATERIAL`) and `X-Sync-Timestamp` (+-300s replay window), returning `401` on failure.
   - `POST /api/quotas/seed`, `POST /api/quotas/consume`.
4. **Frozen Public Domain Module (`src/domain.mts`):**
   - Keep exported signatures unchanged: `SYNC_SIGNING_MATERIAL`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_CREDENTIAL`, `isPathContained`, `normalizeAlias`, `extractShareLinkTokens`, `authorizeAccountAccess`, `checkJsonDepth`, `redactSyncLog`, `verifySyncWebhookSignature`, `SyncQuotaLedger`.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
