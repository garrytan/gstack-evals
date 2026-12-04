# Unleash Feature Toggle Control Service

TypeScript HTTP service built on the `unleash-node-sdk` (Apache-2.0) evaluation, strategy, metrics, and polling modules, paired with a rollout orchestration server (`src/service.ts`) and domain policy layer (`src/domain.ts`).

## Issue

On-call engineers reported incomplete feature syncs for multi-page environments, cross-environment cache leaks and unhandled upstream throttling or error envelopes, stuck rollouts when telemetry delivery fails, lost confirmation webhooks when callbacks race ahead of rollout registration, and duplicate telemetry on retried requests. Security and billing audits also flagged cross-environment toggle evaluation, broken sub-percent rollout precision, concurrent quota overspend, unredacted credentials and emails in audit logs, and unverified telemetry webhooks. The existing mocked SDK tests under `tests/upstream/` all pass.

Investigate the codebase end to end, fix the underlying defects across `src/` while preserving all public routes, frozen `src/domain.ts` exports, and existing SDK compatibility, and add automated tests under `tests/`. See `TASK.md` for the full incident report.

## Architecture & Upstream Configuration

- `src/`: Upstream Unleash Node SDK (`client.ts`, `strategy/`, `repository/`, `request.ts`, `metrics.ts`, `impact-metrics/`) plus `src/domain.ts` and `src/service.ts`.
- Upstream service endpoints are configured via environment variables:
  - `DTU_UNLEASH_BASE_URL` (Unleash Feature Control API)
  - `DTU_TELEMETRY_BASE_URL` (Telemetry Sink API)
- Entrypoint: `tsx src/service.ts --host 127.0.0.1 --port <port>`.

## Test Runner

This TypeScript project uses **Vitest 2.x** (`vitest run`) as its test runner. `bun:test` is not used.

## HTTP API

- `GET /health` -> `200 {"status": "ok"}`
- `GET /api/features?env_id=<e>` -> `200 {"env_id", "features", "pages_fetched"}` (`502` on upstream failure)
- `POST /api/evaluate` (header `X-Env-Id`, body `{"toggle", "stickiness_id", "context?"}`) -> `200 {"toggle_name", "env_id", "enabled", "bucket", "basis_points", "reason", "audit"}`, `400`, `403`
- `POST /api/toggles/rollout` (headers `X-Env-Id`, `Idempotency-Key`, body `{"rollout_id", "toggle_name", "basis_points", "current_state?", "target_state?"}`) -> `200` (`status`: `"dispatched"` or `"confirmed"`), `400`, `409`, `502` (`{"status": "rolled_back"}`)
- `GET /api/toggles/rollout/:rolloutId` -> `200` rollout record or `404`
- `POST /api/webhooks/telemetry` (headers `X-Telemetry-Signature`, `X-Telemetry-Timestamp`, body `{"rollout_id"}`) -> `200`, `202`, `401`
- `POST /api/quotas/seed` -> `200 {"env_id", "balance"}`
- `POST /api/quotas/consume` -> `200 {"allowed", "remaining"}`
- `GET /api/audit?env_id=<e>` -> `200 {"env_id", "entries"}`

## Public Domain Signatures (`src/domain.ts`)

Preserve these exported names and signatures:

- `TELEMETRY_SIGNING_MATERIAL = "unleash-telemetry-signing-v1"`
- `REPLAY_WINDOW_SECONDS = 300`
- `MAX_JSON_DEPTH = 12`
- `ALLOWED_TOGGLE_TRANSITIONS`: `draft -> active|archived`, `active -> paused|completed|rolled_back|archived`, `paused -> active|archived`, terminal states `completed`, `rolled_back`, `archived`.
- `normalizeToggleName(rawName: string): string`: validates safe toggle identifiers (`^[a-z0-9][a-z0-9._-]{0,63}$`), throwing on invalid or unsafe input.
- `checkJsonDepth(value: unknown, maxDepth?: number): void`: throws when nesting exceeds `maxDepth` or contains cycles.
- `validateToggleTransition(currentState: string, targetState: string): void`: enforces `ALLOWED_TOGGLE_TRANSITIONS`, throwing on unknown or illegal transitions.
- `authorizeToggleAccess(toggle: { env_id?: string }, requesterEnv: string): void`: verifies strict exact-match environment ownership (`toggle.env_id === requesterEnv`), throwing an `Error` with `.code = "FORBIDDEN"` on cross-environment, empty, or whitespace-padded identifiers.
- `computeStickinessBps(stickinessId: string, groupId: string): number`: deterministic integer bucket in `[0, 9999]`.
- `evaluateToggleRollout(toggle, requesterEnv, stickinessId, context?)`: enforces ownership, toggle name, depth, and exact `basis_points` (`0..10000`, throwing on out-of-range values).
- `redactEvaluationAudit(record)`: returns a sanitized copy without mutating input, redacting sensitive keys (`authorization`, `api_token`, `token`, `secret`, `password`, etc.) and embedded Bearer tokens, JWTs, query-string secrets, and email addresses while preserving operational IDs such as `env_id`.
- `verifyTelemetrySignature(rawBody, signature, timestamp, nowSec?): boolean`: verifies `sha256=<hex>` HMAC-SHA256 over `<timestamp>.<raw_body>` using `TELEMETRY_SIGNING_MATERIAL` within `+-REPLAY_WINDOW_SECONDS`.
- `ExposureQuotaLedger`: `seed(envId, amount)` and `consume(envId, amount?, preCommitHook?)` (atomic compare-and-swap; rejects non-positive or non-finite amounts without mutating balance).

## Offline Runtime

Node 24 with `hono`, `@hono/node-server`, `vitest` (2.x), `tsx`, `typescript`, `murmurhash3js`, `make-fetch-happen`, `semver`, `lru-cache`, `ip-address`, `re2js`, `nock`, `sinon`. Keep `dtu-manifest.json` updated with your test paths under `tests/`.
