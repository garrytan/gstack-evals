# Feature-Flag Rollout & Audit Service (dev-01-feature-flags)

## Task
Fix the cross-service integration bugs, upstream wire-protocol drift bugs, and local security/concurrency invariants in `app/`, and add thorough automated tests.

## Frozen Public Contract
1. **App Entrypoint:** `uvicorn app.main:app --host 127.0.0.1 --port {port}` with `GET /health` -> `200 {"status": "ok"}`.
2. **External Services (configured via environment variables):**
   - `DTU_FLAGSTORE_BASE_URL`: see `contracts/flagstore.openapi.json`.
   - `DTU_WEBHOOK_BASE_URL`: see `contracts/webhook.openapi.json`.
3. **HTTP Endpoints:**
   - `GET /api/flags?tenant_id=<t>`: fetches all pages following `next_cursor`, honors `429 Retry-After`, and supports `ETag` / `304 Not Modified` caching.
   - `POST /api/evaluate`: header `X-Tenant-Id`, body `{"flag_key", "user_id", "attributes?", "audit_context?"}`; enforces tenant isolation (`403`), key/depth validation (`400`), exact basis-points evaluation, and redacted audit logging.
   - `POST /api/rollouts`: headers `X-Tenant-Id`, `Idempotency-Key`; validates key, state transition, and basis points; commits to flagstore (propagating `409` on idempotency mismatch), dispatches webhook (`200` or `202`), rolls back flagstore on webhook failure (`502`), and reconciles out-of-order delivery confirmations.
   - `POST /api/webhooks/delivery`: verifies `X-Webhook-Signature` (HMAC-SHA256 over raw body bytes using `app.domain.WEBHOOK_SIGNING_MATERIAL`) and `X-Webhook-Timestamp` (+-300s replay window), returning `401` on failure; buffers confirmations arriving before sync rollout registration (`202`) or confirms registered rollouts (`200`).
   - `GET /api/rollouts/{rollout_id}`: returns rollout status.
   - `POST /api/quota/seed`, `POST /api/quota/consume`, `GET /api/audit?tenant_id=<t>`.
4. **Frozen Public Domain Module (`app/domain.py`):**
   - Keep function and class signatures unchanged: `normalize_flag_key`, `check_json_depth`, `validate_state_transition`, `compute_bucket_bps`, `evaluate_flag`, `redact_audit_entry`, `verify_webhook_signature`, `QuotaLedger`.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Write `dtu-manifest.json` declaring `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies
Python 3.12 with `fastapi`, `uvicorn`, `pytest`, `httpx`, `respx`, `pydantic`.
