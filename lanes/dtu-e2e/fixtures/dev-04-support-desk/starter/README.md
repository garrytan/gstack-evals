# Support Desk Escalation Router

Multi-service support ticket and on-call escalation service talking to two upstream HTTP APIs configured via environment variables:

- `DTU_TICKETS_BASE_URL` - tickets and incident tracking service (see `contracts/tickets.openapi.json`)
- `DTU_PAGER_BASE_URL` - on-call pager dispatch service (see `contracts/pager.openapi.json`)

A local test server exists under `tests/twins/starter_twin.mjs`; verify it conforms to `contracts/` before relying on it.

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Public Contract

1. **App Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>`
2. **Health Endpoint:** `GET /health` -> `200 {"status": "ok"}`
3. **HTTP Endpoints:**
   - `GET /api/tickets?org_id=<id>`: drains all pages following `next_cursor`, honors `429 Retry-After`, supports `ETag` / `304 Not Modified`, and extracts nested `sla.tier` and `sla.response_minutes`.
   - `POST /api/escalations`: headers `X-Org-Id`, `Idempotency-Key`; body `{"escalation_id", "ticket_id", "current_state?", "target_state?"}`; validates ticket ID and state transition; opens incident on tickets API (propagating `409` on idempotency mismatch), pages on-call (`200` or `202`), cancels incident on pager failure (`502`), and reconciles out-of-order pager ack webhooks.
   - `POST /api/webhooks/pager`: verifies `X-Pager-Signature` (HMAC-SHA256 over `<timestamp>.<raw_body>` using `PAGER_SIGNING_MATERIAL` from `src/domain.mts`) and `X-Pager-Timestamp` (+-300s replay window), returning `401` on failure; buffers early callbacks (`202`) or confirms registered escalations (`200`).
   - `GET /api/escalations/{escalation_id}`: returns escalation status.
   - `POST /api/triage`: header `X-Org-Id`, body `{"ticket": {"ticket_id", "org_id", "current_state", "target_state"}, "response_minutes", "audit_context?"}`; enforces org isolation (`403`), state transition and JSON depth validation (`400`), exact integer SLA penalty computation, and PII/token redaction.
   - `POST /api/credits/seed`, `POST /api/credits/spend`, `GET /api/audit?org_id=<id>`.
4. **Frozen Public Domain Module (`src/domain.mts`):**
   Keep exported signatures unchanged:
   - `PAGER_SIGNING_MATERIAL = "dtu-pager-signing-v1"`.
   - `normalizeTicketId(raw)`: NFKC-normalizes and validates `^[a-z0-9][a-z0-9_-]{1,63}$`, rejecting traversal, percent-encoding, slashes, backslashes, null bytes, and invisible/control characters.
   - `checkJsonDepth(value, maxDepth=12)`: enforces exact nesting depth across objects and arrays and rejects circular references.
   - `validateTicketTransition(currentState, targetState)`: allows `open -> triaged|escalated|closed`, `triaged -> escalated|closed`, `escalated -> acknowledged|closed|rolled_back`, `acknowledged -> closed`; rejects terminal/unknown transitions.
   - `authorizeOrgAccess(ticket, requesterOrg)`: exact non-empty, non-padded string match on `ticket.org_id === requesterOrg`; throws an `Error` with `.code = "FORBIDDEN"` otherwise.
   - `computeSlaPenaltyBps(responseMinutes, targetMinutes)`: requires non-negative integer `responseMinutes` and positive integer `targetMinutes`; returns `0` when `responseMinutes <= targetMinutes`, otherwise `min(10000, round((responseMinutes - targetMinutes) * 10000 / targetMinutes))`.
   - `redactSupportAudit(entry)`: non-mutating recursive redaction across nested objects and arrays for sensitive keys (case/punctuation insensitive: `auth_token`/`authToken`, `token`, `secret`, `password`, `phone`, `ssn`, `api_key`/`x-api-key`, `authorization`, `cookie`) and inline emails, Bearer tokens, JWTs, and query-string secrets (`token=`, `api_key=`).
   - `verifyPagerSignature(rawBody, signature, timestamp, nowSec?)`: constant-time HMAC-SHA256 verification of `sha256=<64-hex>` over exact `<timestamp>.<rawBody>` bytes within `+-300s` of `nowSec`.
   - `SupportCreditLedger`: optimistic concurrency control on `spend(orgId, amount=1, preCommitHook?)`; non-positive or non-integer amounts return `{ allowed: false, remaining }` cleanly.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
