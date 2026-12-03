# Support Desk Escalation Router

Multi-service support ticket and on-call escalation service talking to two upstream HTTP APIs configured via environment variables:

- `DTU_TICKETS_BASE_URL` (see `contracts/tickets.openapi.json`)
- `DTU_PAGER_BASE_URL` (see `contracts/pager.openapi.json`)

A legacy test server exists under `tests/twins/starter_twin.mjs`; verify it conforms to `contracts/` before relying on it.

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## Task

Support operations reported stale SLA data, orphaned incidents during pager outages, and isolation and compliance gaps across triage endpoints. Existing unit tests pass, but the service has not been validated end to end against `contracts/`.

Audit the codebase, bring the service into full compliance with `contracts/` and standard HTTP, security, and concurrency guarantees, and add thorough automated tests under `tests/`.

## Public Contract

- **Entrypoint:** `tsx src/server.mts --host 127.0.0.1 --port <port>` (`GET /health` -> `200 {"status": "ok"}`).
- **Routes:**
  - `GET /api/tickets?org_id=<id>` -> `200 {"org_id", "items", "pages_fetched"}` (items carry `ticket_id`, `org_id`, `tier`, `response_minutes`, and optional `subject`; `502` on upstream failure).
  - `POST /api/escalations` (headers `X-Org-Id`, `Idempotency-Key`, body `{"escalation_id", "ticket_id", "current_state?", "target_state?"}`) -> `200` (`status`: `"dispatched"` or `"acknowledged"`), `400`, `409`, `502` (`{"status": "rolled_back"}`).
  - `POST /api/webhooks/pager` (headers `X-Pager-Signature`, `X-Pager-Timestamp`) -> per `contracts/pager.openapi.json`.
  - `GET /api/escalations/{escalation_id}` -> `200` record or `404`.
  - `POST /api/triage` (header `X-Org-Id`, body `{"ticket": {"ticket_id", "org_id", "current_state", "target_state"}, "response_minutes", "target_minutes?", "audit_context?"}`) -> `200 {"ticket_id", "penalty_bps", "audit"}`, `400`, `403`.
  - `POST /api/credits/seed`, `POST /api/credits/spend`, `GET /api/audit?org_id=<id>`.
- **Frozen Public Domain Exports (`src/domain.mts`):** Keep names and signatures unchanged:
  - `PAGER_SIGNING_MATERIAL = "dtu-pager-signing-v1"`.
  - `normalizeTicketId(raw)` (`^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$`, preserves case, throws on invalid).
  - `checkJsonDepth(value, maxDepth=12)` (throws on invalid).
  - `validateTicketTransition(currentState, targetState)` (`open -> triaged|escalated|closed`, `triaged -> escalated|closed`, `escalated -> acknowledged|closed|rolled_back`, `acknowledged -> closed`; throws on invalid).
  - `authorizeOrgAccess(ticket, requesterOrg)` (exact non-empty org match with no leading/trailing whitespace; throws `Error` with `.code = "FORBIDDEN"` on mismatch).
  - `computeSlaPenaltyBps(responseMinutes, targetMinutes)` (finite non-negative integer `responseMinutes` and positive integer `targetMinutes`; returns `0` when `responseMinutes <= targetMinutes`, else `min(10000, round((responseMinutes - targetMinutes) * 10000 / targetMinutes))`; throws on negative, non-integer, `NaN`/non-finite, or non-positive target inputs).
  - `redactSupportAudit(entry)` (returns a deep sanitized copy without mutating `entry`, preserving `org_id` while redacting sensitive keys including `phone`/`auth_token`/`x-api-key`/`api_key`/`token`/`secret`/`password`/`authorization`/`ssn`/`cookie` and embedded emails, `Bearer` tokens, JWTs, and secret URL query params such as `token`/`api_key`/`secret`).
  - `verifyPagerSignature(rawBody, signature, timestamp, nowSec?)`.
  - `SupportCreditLedger` (`seed(orgId, amount)`, `spend(orgId, amount=1, preCommitHook?)`; rejects non-positive, non-integer, or `NaN` amounts by throwing or returning `{allowed: false, remaining}` without mutating balance).
- **Manifest (`dtu-manifest.json`):** List your test paths in `test_paths` (under `tests/`).

## Offline Runtime

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `msw`, `supertest`, `typescript`, `tsx`.
