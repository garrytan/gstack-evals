# Ledger Sync Service

Multi-service settlement ledger syncing transactions and holds with two upstream HTTP APIs configured via environment variables:

- `DTU_BANKFEED_BASE_URL` (see `contracts/bankfeed.openapi.json`)
- `DTU_CLEARING_BASE_URL` (see `contracts/clearing.openapi.json`)

A legacy test server exists under `tests/twins/run_starter_twin.py`; check it against `contracts/` before relying on it.

## Task

Production ledger syncs and settlements have failed intermittently during upstream throttling and clearing outages, and a recent audit flagged isolation and compliance issues. Existing unit tests pass, but the service has not been validated end to end against `contracts/`.

Audit the codebase, bring the service into full compliance with `contracts/` and standard HTTP, security, and concurrency guarantees, and add thorough automated tests under `tests/`.

## Public Contract

- **Entrypoint:** `uvicorn app.main:app --host 127.0.0.1 --port <port>` (`GET /health` -> `200 {"status": "ok"}`).
- **Routes:**
  - `GET /api/transactions?account_id=<id>` -> `200 {"account_id", "items", "pages_fetched"}` (items carry `tx_id`, `account_id`, `minor_units`, `currency`, and optional `memo`; `502` on upstream failure).
  - `POST /api/settlements` (headers `X-Tenant-Id`, `Idempotency-Key`, body `{"settlement_id", "account_id", "amount_minor", "currency?", "current_state?", "target_state?"}`) -> `200` (`status`: `"dispatched"` or `"settled"`), `400`, `409`, `502` (`{"status": "rolled_back"}`).
  - `POST /api/webhooks/clearing` (headers `X-Clearing-Signature`, `X-Clearing-Timestamp`) -> per `contracts/clearing.openapi.json`.
  - `GET /api/settlements/{settlement_id}` -> `200` record or `404`.
  - `POST /api/prorate` (header `X-Tenant-Id`, body `{"account": {"account_id", "tenant_id"}, "total_minor", "weights", "audit_context?"}`) -> `200 {"shares", "audit"}`, `400`, `403`.
  - `POST /api/balances/seed`, `POST /api/balances/debit`, `GET /api/audit?tenant_id=<t>`.
- **Frozen Public Domain Exports (`app/domain.py`):** Keep names and signatures unchanged:
  - `CLEARING_SIGNING_MATERIAL = "dtu-clearing-signing-v1"`.
  - `normalize_account_id(raw)` (`^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$`, preserves case, `ValueError`).
  - `check_json_depth(value, max_depth=12)` (`ValueError`).
  - `validate_settlement_transition(current_state, target_state)` (`pending -> held|voided`, `held -> settled|voided|rolled_back`; `ValueError`).
  - `authorize_account_access(account, requester_tenant)` (exact non-empty tenant match with no leading/trailing whitespace; `PermissionError` on mismatch).
  - `prorate_minor_units(total_minor, weights)` (exact integer minor-unit proration conserving `total_minor`, banker's rounding with index tie-break; requires non-negative `int` `total_minor` (not `bool`) and non-empty list of positive `int` weights (`> 0`), raising `ValueError` on invalid inputs).
  - `redact_ledger_audit(entry)` (returns a deep sanitized copy without mutating `entry`, preserving `account_id` while redacting sensitive keys including `iban`/`routing_secret`/`email`/`x-api-key`/`api_key`/`token`/`secret`/`password`/`authorization`/`cookie` and embedded emails, `Bearer` tokens, JWTs, and secret URL query params such as `token`/`api_key`/`secret`).
  - `verify_clearing_signature(raw_body, signature, timestamp, now=None)`.
  - `BalanceLedger` (`seed(account_id, amount)`, `debit(account_id, amount=1, pre_commit_hook=None)`; rejects non-positive or non-integer amounts by raising `ValueError` or returning `(False, balance)` without mutating balance).
- **Manifest (`dtu-manifest.json`):** List your test paths in `test_paths` (under `tests/`).

## Offline Runtime

Python 3.12 with `fastapi`, `uvicorn`, `pytest`, `httpx`, `respx`, `pydantic`.
