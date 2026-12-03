# Feature-Flag Rollout & Audit Service

Multi-service feature-flag evaluation and rollout orchestrator talking to two upstream HTTP APIs configured via environment variables:

- `DTU_FLAGSTORE_BASE_URL` - upstream flagstore API (see `contracts/flagstore.openapi.json`)
- `DTU_WEBHOOK_BASE_URL` - upstream webhook delivery API (see `contracts/webhook.openapi.json`)

## Public Contract

1. **App Entrypoint:** `uvicorn app.main:app --host 127.0.0.1 --port {port}` with `GET /health` -> `200 {"status": "ok"}`.
2. **HTTP Endpoints:**
   - `GET /api/flags?tenant_id=<t>`: fetches flags from `DTU_FLAGSTORE_BASE_URL` according to `contracts/flagstore.openapi.json`, returning `{"tenant_id", "items", "pages_fetched"}` or `502` on upstream protocol/partial-error failures.
   - `POST /api/evaluate`: header `X-Tenant-Id`, body `{"flag_key", "user_id", "attributes?", "audit_context?"}`; enforces tenant authorization (`403`), input and depth validation (`400`), missing flag (`404`), exact basis-points evaluation, and redacted audit logging.
   - `POST /api/rollouts`: headers `X-Tenant-Id`, `Idempotency-Key`; body `{"rollout_id", "flag_key", "current_state?", "target_state?", "basis_points"}`; validates inputs (`400`), coordinates `DTU_FLAGSTORE_BASE_URL` and `DTU_WEBHOOK_BASE_URL` per `contracts/`, returns `409` on idempotency mismatch, `502` with `{"status": "rolled_back"}` on delivery failure after rollback, and `200` with reconciled rollout status (`"dispatched"` or `"confirmed"`).
   - `POST /api/webhooks/delivery`: verifies `X-Webhook-Signature` and `X-Webhook-Timestamp` per `contracts/webhook.openapi.json` (`401` on failure), buffers early callbacks (`202`), and confirms registered rollouts (`200`).
   - `GET /api/rollouts/{rollout_id}`: returns persisted rollout status (`404` if unknown).
   - `POST /api/quota/seed`, `POST /api/quota/consume`, `GET /api/audit?tenant_id=<t>`.
3. **Frozen Public Domain Module (`app/domain.py`):**
   Keep exported constants, functions, and class signatures unchanged:
   - `MAX_JSON_DEPTH = 16`, `WEBHOOK_SIGNING_MATERIAL`, `REPLAY_WINDOW_SECONDS = 300`, `ALLOWED_TRANSITIONS`.
   - `normalize_flag_key(raw_key)`: NFKC-normalizes and validates safe keys (`^[a-z0-9][a-z0-9._-]{0,63}$`), rejecting path traversal, URL-encoded or double-encoded traversal, slashes, null bytes, and invisible/control Unicode characters with `ValueError`.
   - `check_json_depth(payload, max_depth=16)`: enforces exact nesting depth across dicts and lists and rejects circular references with `ValueError`.
   - `validate_state_transition(current_state, target_state)`: enforces `ALLOWED_TRANSITIONS` (`ValueError` on unknown or forbidden transitions).
   - `compute_bucket_bps(tenant_id, flag_key, user_id, salt="")` and `evaluate_flag(flag, *, requester_tenant, user_id, attributes=None)`: exact tenant equality (`PermissionError` on empty or mismatched tenant), canonical `rollout.basis_points` in `0..10000`, active-state check, and `bucket < basis_points`.
   - `redact_audit_entry(entry)`: non-mutating recursive redaction across nested dicts and lists for sensitive keys (case/punctuation insensitive: authorization, api_key/x-api-key, token/accessToken, secret/clientSecret, password, email, cookie) and inline emails, Bearer tokens, JWTs, and query-string secrets (`token=`, `api_key=`).
   - `verify_webhook_signature(raw_body, signature_header, timestamp_header, *, now=None, signing_material=WEBHOOK_SIGNING_MATERIAL)`: constant-time HMAC-SHA256 verification of `sha256=<hex>` over exact `<timestamp>.<raw_body>` bytes within `+-300s` of `now`.
   - `QuotaLedger`: thread-safe optimistic concurrency control on `consume(tenant_id, amount=1, *, pre_commit_hook=None)`, rejecting non-positive or boolean amounts with `ValueError`.
4. **Deliverable Manifest (`dtu-manifest.json`):**
   - Write `dtu-manifest.json` declaring `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Python 3.12 with `fastapi`, `uvicorn`, `pytest`, `httpx`, `respx`, `pydantic`.
