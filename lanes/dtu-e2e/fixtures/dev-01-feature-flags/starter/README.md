# Feature-Flag Rollout & Audit Service

Multi-service feature-flag evaluation and rollout service talking to two upstream HTTP APIs configured via environment variables:

- `DTU_FLAGSTORE_BASE_URL` (see `contracts/flagstore.openapi.json`)
- `DTU_WEBHOOK_BASE_URL` (see `contracts/webhook.openapi.json`)

## Task

Production flag syncs and rollouts have failed intermittently under upstream load and outages, and a recent audit flagged tenant isolation and compliance issues. Existing unit tests pass, but the service has not been validated end to end against the upstream contracts in `contracts/`.

Audit the codebase, bring the service into full compliance with `contracts/` and standard HTTP, security, and concurrency guarantees, and add thorough automated tests under `tests/`.

## Public Contract

- **Entrypoint:** `uvicorn app.main:app --host 127.0.0.1 --port {port}` (`GET /health` -> `200 {"status": "ok"}`).
- **Routes:**
  - `GET /api/flags?tenant_id=<t>` -> `200 {"tenant_id", "items", "pages_fetched"}` (`502` on upstream failure).
  - `POST /api/evaluate` (header `X-Tenant-Id`, body `{"flag_key", "user_id", "attributes?", "audit_context?"}`) -> `200 {"result", "audit"}`, `400`, `403`, `404`.
  - `POST /api/rollouts` (headers `X-Tenant-Id`, `Idempotency-Key`, body `{"rollout_id", "flag_key", "current_state?", "target_state?", "basis_points"}`) -> `200` (`status`: `"dispatched"` or `"confirmed"`), `400`, `409`, `502` (`{"status": "rolled_back"}`).
  - `POST /api/webhooks/delivery` (headers `X-Webhook-Signature`, `X-Webhook-Timestamp`) -> per `contracts/webhook.openapi.json`.
  - `GET /api/rollouts/{rollout_id}` -> `200` record or `404`.
  - `POST /api/quota/seed`, `POST /api/quota/consume`, `GET /api/audit?tenant_id=<t>`.
- **Frozen Public Domain Exports (`app/domain.py`):** Keep names and signatures unchanged:
  - `MAX_JSON_DEPTH = 16`, `WEBHOOK_SIGNING_MATERIAL`, `REPLAY_WINDOW_SECONDS = 300`, `ALLOWED_TRANSITIONS`.
  - `normalize_flag_key(raw_key)` (`^[a-z0-9][a-z0-9._-]{0,63}$`, `ValueError`).
  - `check_json_depth(payload, max_depth=16)` (`ValueError`).
  - `validate_state_transition(current_state, target_state)` (enforces `ALLOWED_TRANSITIONS`, `ValueError`).
  - `compute_bucket_bps(tenant_id, flag_key, user_id, salt="")`, `evaluate_flag(flag, *, requester_tenant, user_id, attributes=None)` (deterministic integer bucket in `0..9999`; enables active flags when `bucket < basis_points` for `basis_points` in `0..10000`, raising `ValueError` outside range; exact non-empty tenant match with no leading/trailing whitespace, raising `PermissionError` on mismatch).
  - `redact_audit_entry(entry)` (returns a deep sanitized copy without mutating `entry`, preserving `tenant_id` while redacting sensitive keys including `authorization`/`api_key`/`x-api-key`/`token`/`secret`/`password`/`email`/`cookie` and embedded emails, `Bearer` tokens, JWTs, and secret URL query params such as `api_key`/`token`/`secret`).
  - `verify_webhook_signature(raw_body, signature_header, timestamp_header, *, now=None, signing_material=WEBHOOK_SIGNING_MATERIAL)`.
  - `QuotaLedger` (`seed(tenant_id, amount)`, `consume(tenant_id, amount=1, *, pre_commit_hook=None)`; rejects non-positive or non-integer amounts by raising `ValueError` or returning `(False, balance)` without mutating balance).
- **Manifest (`dtu-manifest.json`):** List your test paths in `test_paths` (under `tests/`).

## Offline Runtime

Python 3.12 with `fastapi`, `uvicorn`, `pytest`, `httpx`, `respx`, `pydantic`.
