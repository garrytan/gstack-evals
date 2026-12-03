# Hosted Ingest & Embedding Service

Multi-service hosted document ingestion gateway talking to two upstream HTTP services configured via environment variables:

- `DTU_EMBED_BASE_URL` - OpenAI-compatible embeddings and models service (see `contracts/embed.openapi.json`)
- `DTU_INDEX_SINK_BASE_URL` - downstream document index sink and notification service (see `contracts/index_sink.openapi.json`)

A local starter twin exists under `tests/twins/starter_twin.mjs`; verify it conforms to `contracts/` before relying on it.

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Public Contract

1. **App Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>`
2. **Health Endpoint:** `GET /health` -> `200 {"status": "ok"}`
3. **HTTP Endpoints:**
   - `POST /api/ingest`: headers `X-Workspace-Id`, `X-Authenticated-Source`, optional untrusted `X-Ingest-Source-Id`, `Idempotency-Key?`; body `{"job_id", "doc_id", "workspace_id", "path", "text", "current_state?", "target_state?"}`. Rejects spoofed `X-Ingest-Source-Id` mismatches with `403`, enforces workspace isolation (`403`), path/state/depth validation (`400`), calls `DTU_EMBED_BASE_URL/v1/embeddings` forwarding `Authorization: Bearer <EMBED_CLIENT_CREDENTIAL>` and honoring RFC 7231 `429 Retry-After` headers (delta-seconds or HTTP-date) without requiring English retry prose and failing fast with `502` if `Retry-After` exceeds a 10s wait budget rather than retrying early, publishes to `DTU_INDEX_SINK_BASE_URL/v1/documents` (propagating `409` on idempotency conflict), notifies `/v1/notify` (`200` or `202`), rolls back `/v1/documents/{doc_id}/rollback` on notify failure (`502`), and reconciles out-of-order completion webhooks.
   - `POST /api/webhooks/index`: verifies `X-Index-Signature` (HMAC-SHA256 over `<ts>.<raw_body>` using `INDEX_SIGNING_MATERIAL`) and `X-Index-Timestamp` (+-300s replay window), returning `401` on failure; buffers early callbacks (`202`) or confirms registered jobs (`200`).
   - `GET /api/ingest/{job_id}`: returns ingest job status.
   - `GET /api/embeddings/models`: fetches `DTU_EMBED_BASE_URL/v1/models` with `ETag` / `304 Not Modified` caching and Bearer authentication.
   - `POST /api/privacy/check`: validates workspace access, document path, JSON depth, state transition, Unicode NFKC tag normalization, and secret/PII redaction.
   - `POST /api/credits/seed`, `POST /api/credits/charge`.
4. **Frozen Public Domain Module (`src/domain.mts`):**
   - Keep exported signatures unchanged: `INDEX_SIGNING_MATERIAL`, `EMBED_CLIENT_CREDENTIAL`, `assertNonSpoofedSource`, `authorizeWorkspaceAccess`, `validateDocumentPath`, `redactSecretText`, `normalizeTagAlias`, `checkJsonDepth`, `validateIngestStateTransition`, `verifyIndexWebhookSignature`, `EmbedBudgetLedger`.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
