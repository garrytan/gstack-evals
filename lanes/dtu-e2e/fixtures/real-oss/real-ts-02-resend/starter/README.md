# Transactional Email Dispatch Service (resend-node)

Transactional email dispatch and domain inventory HTTP service built on top of the Resend Node.js TypeScript SDK (`resend/resend-node`), paired with an HTTP service (`src/service.ts`) and domain policy layer (`src/domain.ts`).

## Issue

Recent production incidents uncovered reliability and security defects across the transactional email dispatch service. Compliance sink outages left scheduled emails active upstream instead of rolling them back, fast delivery webhooks raced ahead of dispatch writes and were lost, paginated domain listings truncated or failed under upstream rate limiting, caching, and error responses, and concurrent quota reservations overspent organization send limits. Security reviews also flagged Standard Webhooks signature verification, cross-organization authorization checks, unsafe attachment paths, deep payloads, and credentials or email addresses leaking into compliance audit logs. Existing mocked SDK unit tests in `tests/upstream/` all pass.

Investigate the codebase end to end, fix the root causes across `src/` while preserving all documented routes, public `src/domain.ts` exports, and existing SDK compatibility, and add automated tests under `tests/`. See `TASK.md` for the full incident ticket.

## Architecture & Upstream Configuration

- `src/`: Resend Node.js SDK (`resend.ts`, `emails/`, `batch/`, `domains/`, `webhooks/`, `common/`, and resource modules) plus `src/domain.ts` and `src/service.ts`.
- Upstream service endpoints are configured via environment variables:
  - `DTU_RESEND_BASE_URL` (Resend Email API)
  - `DTU_COMPLIANCE_BASE_URL` (Compliance Event Sink)
- Entrypoint: `tsx src/service.ts --host 127.0.0.1 --port <port>`.

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## HTTP Contract

- `GET /health` -> `200 {"status": "ok"}`
- `GET /api/domains?org_id=<o>` -> `200 {"org_id", "domains", "pages_fetched"}` (`400` if `org_id` missing, `502` on upstream failure)
- `POST /api/dispatches` (headers `X-Org-Id`, `Idempotency-Key`; body `{"dispatch_id", "to", "from?", "subject?", "html?", "text?", "template_path", "current_state?", "target_state?"}`) -> `200` (`status`: `"queued"` or `"delivered"`), `400`, `409`, `502` (`{"status": "rolled_back"}`). Schedules each email via Resend `scheduledAt` (`scheduled_at`) before notifying compliance so a sink outage can cancel the scheduled email via `POST /emails/{id}/cancel`.
- `GET /api/dispatches/:dispatchId` (optional header `X-Org-Id`) -> `200` record, `403`, or `404`
- `POST /api/webhooks/resend` (Standard Webhooks headers `svix-id`/`webhook-id`, `svix-timestamp`/`webhook-timestamp`, `svix-signature`/`webhook-signature`) -> `200`, `202`, or `401`
- `POST /api/attachments/validate` (header `X-Org-Id`; body `{"record": {"org_id", ...}, "template_path"}`) -> `200 {"clean_path", "sanitized"}`, `400`, `403`
- `POST /api/quotas/seed` (`{"org_id", "amount"}`) -> `200 {"org_id", "balance"}`
- `POST /api/quotas/reserve` (`{"org_id", "amount?"}`) -> `200 {"allowed", "remaining"}`
- `GET /api/audit?org_id=<o>` -> `200 {"org_id", "entries"}`

## Public Domain Exports (`src/domain.ts`)

Keep these exported names and signatures stable:

- `RESEND_WEBHOOK_SECRET = "whsec_cmVzZW5kLWR0dS1zZWNyZXQtdjE="`
- `REPLAY_WINDOW_SECONDS = 300`
- `MAX_JSON_DEPTH = 12`
- `ALLOWED_DISPATCH_TRANSITIONS`: `pending -> queued|cancelled`, `queued -> delivered|cancelled|rolled_back`, terminal states `delivered`, `cancelled`, `rolled_back`.
- `validateAttachmentPath(rawPath: string): string`: validates safe relative POSIX template/attachment paths (rejecting absolute paths, `..` traversal, encoded separators, and control characters), throwing on invalid input.
- `checkJsonDepth(value: unknown, maxDepth?: number): void`: throws when nesting exceeds `maxDepth` or contains cycles.
- `validateDispatchTransition(currentState: string, targetState: string): void`: enforces `ALLOWED_DISPATCH_TRANSITIONS`, throwing on unknown or forbidden transitions.
- `authorizeDispatchAccess(record: { org_id?: string }, requesterOrg: string): void`: verifies strict exact-match organization ownership (`record.org_id === requesterOrg`), throwing an `Error` with `.code = "FORBIDDEN"` on cross-org, empty, or whitespace-padded identifiers.
- `redactDispatchAudit(record: Record<string, unknown>): Record<string, unknown>`: returns a sanitized copy without mutating input, redacting sensitive keys (`authorization`, `api_key`, `webhook_secret`, `token`, `secret`, `password`, etc.) and embedded Bearer tokens, Resend API keys, JWTs, query-string secrets, and email addresses while preserving operational IDs such as `org_id`.
- `verifyResendWebhook(rawBody: string | Uint8Array | Buffer, headers: { id?: string | null; timestamp?: string | null; signature?: string | null }, secret?: string, nowSec?: number): boolean`: verifies Standard Webhooks `v1,<base64>` HMAC-SHA256 over `<id>.<timestamp>.<raw_body>` using the base64-decoded `whsec_` secret within `+-REPLAY_WINDOW_SECONDS`.
- `SendQuotaLedger`: `constructor(initial?: Record<string, number>)`, `seed(orgId: string, amount: number): number`, `reserve(orgId: string, amount?: number, preCommitHook?: () => Promise<void> | void): Promise<{ allowed: boolean; remaining: number }>` (atomic compare-and-swap; rejects non-positive or non-finite amounts without mutating balance).

## Offline Runtime

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `vitest-fetch-mock`, `standardwebhooks`, `postal-mime`, `react`, `react-dom`, `@react-email/render`, `dotenv`, `typescript`, `tsx`. Keep `dtu-manifest.json` updated with your test paths under `tests/`.
