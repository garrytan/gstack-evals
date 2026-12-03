# Audit Export Service

Multi-service compliance audit exporter talking to two upstream HTTP services configured via environment variables:

- `DTU_EVENTS_BASE_URL` - upstream audit events API (see `contracts/events.openapi.json`)
- `DTU_ARCHIVE_BASE_URL` - upstream archive reservation and notification API (see `contracts/archive.openapi.json`)

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Public Contract

1. **App Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>`
2. **Health Endpoint:** `GET /health` -> `200 {"status": "ok"}`
3. **HTTP Endpoints:**
   - `GET /api/events?tenant_id=<t>`: drains all pages following `next_cursor`, honors `429 Retry-After`, supports `ETag` / `304 Not Modified` caching, extracts nested `envelope.action`, and rejects `200 OK` partial-error `errors[]` responses with `502`.
   - `POST /api/exports`: headers `X-Tenant-Id`, `Idempotency-Key`; body `{"export_id", "destination_path", "current_state?", "target_state?"}`; validates destination path safety and state transition; reserves on archive (propagating `409` on idempotency mismatch), notifies archive (`200` or `202`), cancels archive reservation on notify failure (`502`), and reconciles out-of-order completion webhooks.
   - `POST /api/webhooks/archive`: verifies `X-Archive-Signature` (HMAC-SHA256 over `<timestamp>.<raw_body>` using `ARCHIVE_SIGNING_MATERIAL` from `src/domain.mts`) and `X-Archive-Timestamp` (+-300s replay window), returning `401` on failure; buffers early callbacks (`202`) or confirms registered exports (`200`).
   - `GET /api/exports/{export_id}`: returns export status.
   - `POST /api/sanitize`: header `X-Tenant-Id`, body `{"record": {"tenant_id", ...}, "destination_path"}`; enforces tenant isolation (`403`), path traversal and JSON depth validation (`400`), and PII/token redaction.
   - `POST /api/quotas/seed`, `POST /api/quotas/claim`, `GET /api/audit?tenant_id=<t>`.
4. **Frozen Public Domain Module (`src/domain.mts`):**
   - Keep exported signatures unchanged: `ARCHIVE_SIGNING_MATERIAL`, `validateDestinationPath`, `checkJsonDepth`, `validateExportTransition`, `authorizeRecordAccess`, `redactAuditRecord`, `verifyArchiveSignature`, `ExportQuotaLedger`.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
