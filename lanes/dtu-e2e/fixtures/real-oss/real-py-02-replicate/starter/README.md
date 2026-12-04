# Replicate Python SDK & Prediction Orchestration Service

This repository pairs the upstream `replicate` Python SDK (`replicate/replicate-python`) with a multi-workspace prediction job orchestration HTTP service (`replicate/service.py`) and domain boundary module (`replicate/domain.py`).

## Issue

Staging rollouts and a security review uncovered several production issues in the prediction orchestration service. Downstream callback failures left GPU predictions running upstream instead of canceling them, fast completion webhooks raced with job creation and were dropped, paginated prediction listings stopped early or broke under upstream throttling, caching, and error responses, and security checks flagged webhook signature validation, workspace access control, artifact path sanitization, credit ledger races, and secret/PII leakage in audit logs. The existing mocked SDK unit tests in `tests/` all pass.

Investigate the codebase end to end, fix the root causes across the `replicate` SDK client, pagination, webhook, service, and domain modules while preserving the documented public contract and existing SDK compatibility, and add thorough automated tests under `tests/`. See `TASK.md` for the full ticket.

## Architecture & Upstream Configuration

- `replicate/`: Upstream Replicate Python SDK (`client.py`, `pagination.py`, `prediction.py`, `deployment.py`, `model.py`, `webhook.py`, `file.py`, etc.) plus `replicate/service.py` and `replicate/domain.py`.
- Upstream service endpoints are configured via environment variables:
  - `DTU_REPLICATE_API_BASE_URL` (Replicate Predictions API)
  - `DTU_CALLBACK_BASE_URL` (Job Callback Sink)
- Entrypoint: `uvicorn replicate.service:app --host 127.0.0.1 --port {port}`.

## Public HTTP Contract

- `GET /health` -> `200 {"status": "ok"}`
- `GET /api/predictions?workspace_id=<w>` -> `200 {"workspace_id", "predictions", "pages_fetched"}` (`502` on upstream failure)
- `POST /api/jobs` (headers `X-Workspace-Id`, `Idempotency-Key`; body `{"job_id", "version", "input"?, "current_status"?, "target_status"?, "artifact_path"?, "audit_context?"}`) -> `200` (`status`: `"dispatched"` or `"confirmed"`), `400`, `409`, or `502` (`status`: `"canceled"` when upstream cancellation succeeds, or `"cancel_failed"` when upstream cancellation fails)
- `GET /api/jobs/{job_id}` (header `X-Workspace-Id`) -> `200` job record, `403`, or `404`
- `POST /api/webhooks/replicate` (headers `webhook-id`, `webhook-timestamp`, `webhook-signature`) -> `200`, `202`, or `401`
- `POST /api/artifacts/validate` (body `{"path"}`) -> `200 {"valid": true, "normalized_path"}` or `400`
- `POST /api/credits/seed` (body `{"workspace_id", "amount"}`) -> `200 {"workspace_id", "balance"}`, `400`
- `POST /api/credits/debit` (body `{"workspace_id", "amount?"}`) -> `200 {"allowed", "remaining"}` or `400`
- `GET /api/audit?workspace_id=<w>` -> `200 {"workspace_id", "entries"}`

## Frozen Public Domain Exports (`replicate/domain.py`)

Keep these exported names and signatures unchanged:

- `WEBHOOK_SIGNING_SECRET = "whsec_cmVwbGljYXRlLWR0dS1zZWNyZXQtdjE="`
- `REPLAY_WINDOW_SECONDS = 300`
- `MAX_JSON_DEPTH = 16`
- `ALLOWED_JOB_TRANSITIONS`:
  - `"starting"` -> `{"processing", "succeeded", "failed", "canceled"}`
  - `"processing"` -> `{"succeeded", "failed", "canceled"}`
  - `"succeeded"`, `"failed"`, `"canceled"` -> `set()`
- `validate_artifact_path(raw_path: str) -> str`: validates safe relative POSIX artifact paths (rejecting absolute paths, `..` traversal, encoded separators, control characters, and unsafe segments), raising `ValueError`.
- `check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None`: raises `ValueError` when nesting exceeds `max_depth` or contains cycles.
- `validate_job_transition(current_status: str, target_status: str) -> None`: enforces `ALLOWED_JOB_TRANSITIONS`, raising `ValueError` on unknown or forbidden transitions.
- `authorize_job_access(job: dict[str, Any], requester_workspace: str) -> None`: verifies strict exact-match workspace ownership (`job["workspace_id"] == requester_workspace`), raising `PermissionError` on cross-workspace, empty, or whitespace-padded identifiers.
- `redact_job_audit(entry: dict[str, Any]) -> dict[str, Any]`: returns a sanitized copy without mutating `entry`, redacting sensitive keys (`authorization`, `api_token`, `webhook_secret`, `token`, `secret`, `password`, etc.) and embedded Bearer tokens, JWTs, query-string secrets, and email addresses while preserving operational IDs such as `workspace_id`.
- `verify_replicate_webhook(raw_body: bytes, webhook_id: str | None, webhook_timestamp: str | None, webhook_signature: str | None, *, now: float | None = None, signing_secret: str = WEBHOOK_SIGNING_SECRET) -> bool`: verifies Standard Webhooks `v1,<base64>` HMAC-SHA256 over `f"{webhook_id}.{webhook_timestamp}.".encode("utf-8") + raw_body` using the base64-decoded `whsec_` key within `+-REPLAY_WINDOW_SECONDS`.
- `ComputeCreditLedger`:
  - `seed(workspace_id: str, amount: int) -> int` (non-negative non-bool int; raises `ValueError` otherwise)
  - `debit(workspace_id: str, amount: int = 1, *, pre_commit_hook: Callable[[], None] | None = None) -> tuple[bool, int]` (positive non-bool int, atomic compare-and-swap)

## Testing & Offline Runtime

Run unit tests with `pytest`. List your test files in `dtu-manifest.json` under `test_paths` (inside `tests/`). The offline Python 3.12 runtime includes `fastapi`, `uvicorn`, `pytest`, `pytest-asyncio`, `httpx`, `respx`, `pydantic`, and `packaging`.
