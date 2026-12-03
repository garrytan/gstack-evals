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
   - `GET /api/events?tenant_id=<t>`: fetches all pages from `DTU_EVENTS_BASE_URL` per `contracts/events.openapi.json`, returning `{"tenant_id", "items", "pages_fetched"}` or `502` on upstream protocol, non-JSON `Content-Type`, or partial `errors[]` failures.
   - `POST /api/exports`: headers `X-Tenant-Id`, `Idempotency-Key`; body `{"export_id", "destination_path", "current_state?", "target_state?"}`; validates destination path safety and state transition (`400`), coordinates `DTU_ARCHIVE_BASE_URL` per `contracts/archive.openapi.json`, returns `409` on idempotency mismatch without dispatching notifications, cancels the reservation (retrying transient `429`) and returns `502 {"status": "rolled_back"}` on notification failure, and reconciles out-of-order completion callbacks.
   - `POST /api/webhooks/archive`: verifies `X-Archive-Signature` (HMAC-SHA256 over `<timestamp>.<raw_body>` using `ARCHIVE_SIGNING_MATERIAL` from `src/domain.mts`) and `X-Archive-Timestamp` (+-300s replay window), returning `401` on failure; buffers early callbacks (`202`) or confirms registered exports (`200`).
   - `GET /api/exports/{export_id}`: returns persisted export status (`404` if unknown).
   - `POST /api/sanitize`: header `X-Tenant-Id`, body `{"record": {"tenant_id", ...}, "destination_path"}`; enforces tenant isolation (`403`), path traversal and JSON depth validation (`400`), and PII/token redaction.
   - `POST /api/quotas/seed`, `POST /api/quotas/claim`, `GET /api/audit?tenant_id=<t>`.
4. **Frozen Public Domain Module (`src/domain.mts`):**
   Keep exported signatures unchanged:
   - `ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1"`.
   - `validateDestinationPath(rawPath)`: decodes percent-encoding (including double encoding), NFKC-normalizes, and validates safe relative POSIX path segments (`^[a-zA-Z0-9._-]+$`), rejecting traversal (`.`, `..`), absolute paths, backslashes, malformed percent-encoding, null bytes, and invisible/control characters.
   - `checkJsonDepth(value, maxDepth=12)`: enforces exact nesting depth across objects and arrays and rejects circular references.
   - `validateExportTransition(currentState, targetState)`: allows `pending -> reserved|cancelled` and `reserved -> completed|cancelled|rolled_back`; rejects terminal/unknown transitions.
   - `authorizeRecordAccess(record, requesterTenant)`: exact non-empty, non-padded string match on `record.tenant_id === requesterTenant`; throws an `Error` with `.code = "FORBIDDEN"` otherwise.
   - `redactAuditRecord(record)`: non-mutating recursive redaction across nested objects and arrays for sensitive keys (case/punctuation insensitive: `token`/`apiToken`, `secret`/`clientSecret`, `password`, `authorization`, `api_key`/`x-api-key`, `ssn`, `cookie`) and inline emails, Bearer tokens, JWTs, and query-string secrets (`token=`, `api_key=`).
   - `verifyArchiveSignature(rawBody, signature, timestamp, nowSec?)`: constant-time HMAC-SHA256 verification of `sha256=<64-hex>` over exact `<timestamp>.<rawBody>` bytes within `+-300s` of `nowSec`.
   - `ExportQuotaLedger`: optimistic concurrency control on `claim(tenantId, amount=1, preCommitHook?)`; non-positive or non-integer amounts return `{ allowed: false, remaining }` cleanly.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
