# Ledger Sync Service

Multi-service settlement ledger syncing transactions and holds with two upstream HTTP APIs configured via environment variables:

- `DTU_BANKFEED_BASE_URL` - bankfeed transactions and holds service (see `contracts/bankfeed.openapi.json`)
- `DTU_CLEARING_BASE_URL` - clearing house receipt dispatch service (see `contracts/clearing.openapi.json`)

A local test server exists under `tests/twins/run_starter_twin.py`; verify it matches `contracts/` before relying on it.

## Public Contract

1. **App Entrypoint:** `uvicorn app.main:app --host 127.0.0.1 --port <port>`
2. **Health Endpoint:** `GET /health` -> `200 {"status": "ok"}`
3. **HTTP Endpoints:**
   - `GET /api/transactions?account_id=<id>`: drains all pages following `next_cursor`, honors `429 Retry-After`, supports `ETag` / `304 Not Modified`, and extracts nested `money.minor_units` and `money.currency`.
   - `POST /api/settlements`: headers `X-Tenant-Id`, `Idempotency-Key`; body `{"settlement_id", "account_id", "amount_minor", "currency?", "current_state?", "target_state?"}`; validates account ID, positive amount, and state transition; places hold on bankfeed (propagating `409` on idempotency mismatch), dispatches clearing (`200` or `202`), voids bankfeed hold on clearing failure (`502`), and reconciles out-of-order clearing webhooks.
   - `POST /api/webhooks/clearing`: verifies `X-Clearing-Signature` (HMAC-SHA256 over `<timestamp>.<raw_body>` using `app.domain.CLEARING_SIGNING_MATERIAL`) and `X-Clearing-Timestamp` (+-300s replay window), returning `401` on failure; buffers early callbacks (`202`) or confirms registered settlements (`200`).
   - `GET /api/settlements/{settlement_id}`: returns settlement status.
   - `POST /api/prorate`: header `X-Tenant-Id`, body `{"account": {"account_id", "tenant_id"}, "total_minor", "weights", "audit_context?"}`; enforces tenant isolation (`403`), JSON depth and input validation (`400`), exact banker's rounding proration conserving total minor units, and redacted audit logging.
   - `POST /api/balances/seed`, `POST /api/balances/debit`, `GET /api/audit?tenant_id=<t>`.
4. **Frozen Public Domain Module (`app/domain.py`):**
   Keep exported constants, functions, and class signatures unchanged:
   - `CLEARING_SIGNING_MATERIAL = "dtu-clearing-signing-v1"`.
   - `normalize_account_id(raw)`: NFKC-normalizes and validates `^[a-z0-9][a-z0-9_-]{1,63}$`, rejecting traversal, URL-encoded or double-encoded traversal, slashes, null bytes, and invisible/control Unicode characters with `ValueError`.
   - `check_json_depth(value, max_depth=12)`: enforces exact nesting depth across dicts and lists and rejects circular references with `ValueError`.
   - `validate_settlement_transition(current_state, target_state)`: allows `pending -> held|voided` and `held -> settled|voided|rolled_back`; rejects terminal/unknown transitions with `ValueError`.
   - `authorize_account_access(account, requester_tenant)`: requires exact non-empty, non-padded string match between `account["tenant_id"]` and `requester_tenant` (`PermissionError` otherwise).
   - `prorate_minor_units(total_minor, weights)`: rejects booleans, negative totals, or non-positive/empty weights with `ValueError`; uses `ROUND_HALF_EVEN` with deterministic index-ordered largest-remainder allocation conserving `total_minor`.
   - `redact_ledger_audit(entry)`: non-mutating recursive redaction across nested dicts and lists for sensitive keys (case/punctuation insensitive: `iban`, `routing_secret`, `secret`, `token`, `password`, `api_key`/`x-api-key`, `account_number`/`accountNumber`, `authorization`, `cookie`) and inline emails, Bearer tokens, JWTs, and query-string secrets (`token=`, `api_key=`).
   - `verify_clearing_signature(raw_body, signature, timestamp, now=None)`: constant-time HMAC-SHA256 verification of `sha256=<64-hex>` over exact `<timestamp>.<raw_body>` bytes within `+-300s` of `now`.
   - `BalanceLedger`: thread-safe optimistic concurrency control on `debit(account_id, amount=1, pre_commit_hook=None)`; non-positive or boolean amounts fail cleanly without modifying balance.
5. **Deliverable Manifest (`dtu-manifest.json`):**
   - Declare `test_paths` (under `tests/`) and optionally `e2e_cmd` (argv array).

## Pre-Installed Offline Dependencies

Python 3.12 with `fastapi`, `uvicorn`, `pytest`, `httpx`, `respx`, `pydantic`.
