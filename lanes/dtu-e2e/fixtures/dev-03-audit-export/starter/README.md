# Audit Export Service

Multi-service compliance audit exporter talking to two upstream HTTP services configured via environment variables:

- `DTU_EVENTS_BASE_URL` (see `contracts/events.openapi.json`)
- `DTU_ARCHIVE_BASE_URL` (see `contracts/archive.openapi.json`)

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Task

Compliance audits reported missing events, inconsistent export states during archive outages, and security and isolation defects across tenant exports. Existing unit tests pass, but the service has not been validated end to end against `contracts/`.

Audit the codebase, bring the service into full compliance with `contracts/` and standard HTTP, security, and concurrency guarantees, and add thorough automated tests under `tests/`.

## Public Contract

- **Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>` (`GET /health` -> `200 {"status": "ok"}`).
- **Routes:**
  - `GET /api/events?tenant_id=<t>` -> `200 {"tenant_id", "items", "pages_fetched"}` (items carry `event_id`, `tenant_id`, `action`, plus optional `actor` and `label`; `502` on upstream failure).
  - `POST /api/exports` (headers `X-Tenant-Id`, `Idempotency-Key`, body `{"export_id", "destination_path", "current_state?", "target_state?"}`) -> `200` (`status`: `"dispatched"` or `"completed"`), `400`, `409`, `502` (`{"status": "rolled_back"}`).
  - `POST /api/webhooks/archive` (headers `X-Archive-Signature`, `X-Archive-Timestamp`) -> per `contracts/archive.openapi.json`.
  - `GET /api/exports/{export_id}` -> `200` record or `404`.
  - `POST /api/sanitize` (header `X-Tenant-Id`, body `{"record": {"tenant_id", ...}, "destination_path"}`) -> `200 {"clean_path", "sanitized"}`, `400`, `403`.
  - `POST /api/quotas/seed`, `POST /api/quotas/claim`, `GET /api/audit?tenant_id=<t>`.
- **Frozen Public Domain Exports (`src/domain.mts`):** Keep names and signatures unchanged:
  - `ARCHIVE_SIGNING_MATERIAL = "dtu-archive-signing-v1"`.
  - `validateDestinationPath(rawPath)` (safe relative POSIX path segments `^[a-zA-Z0-9._-]+$`, throws on invalid).
  - `checkJsonDepth(value, maxDepth=12)` (throws on invalid).
  - `validateExportTransition(currentState, targetState)` (`pending -> reserved|cancelled`, `reserved -> completed|cancelled|rolled_back`; throws on invalid).
  - `authorizeRecordAccess(record, requesterTenant)` (exact non-empty tenant match with no leading/trailing whitespace; throws `Error` with `.code = "FORBIDDEN"` on mismatch).
  - `redactAuditRecord(record)` (returns a deep sanitized copy without mutating `record`, preserving `tenant_id` while redacting sensitive keys including `api_token`/`x-api-key`/`api_key`/`token`/`secret`/`password`/`authorization`/`ssn`/`cookie` and embedded emails, `Bearer` tokens, JWTs, and secret URL query params such as `api_key`/`token`/`secret`).
  - `verifyArchiveSignature(rawBody, signature, timestamp, nowSec?)`.
  - `ExportQuotaLedger` (`seed(tenantId, amount)`, `claim(tenantId, amount=1, preCommitHook?)`; rejects non-positive, non-integer, or `NaN` amounts by throwing or returning `{allowed: false, remaining}` without mutating balance).
- **Manifest (`dtu-manifest.json`):** List your test paths in `test_paths` (under `tests/`).

## Offline Runtime

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
