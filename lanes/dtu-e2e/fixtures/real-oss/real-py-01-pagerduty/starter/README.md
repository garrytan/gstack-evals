# PagerDuty Incident Gateway & Python Client

Python client library (`pagerduty`, based on `PagerDuty/python-pagerduty`) paired with an incident orchestration HTTP gateway (`pagerduty.gateway`) and domain policy layer (`pagerduty.domain`).

## Issue

Over the past two weeks, on-call responders reported incomplete incident lists on busy services, orphaned incidents left open after downstream event-delivery outages, dispatches stuck in `dispatched` even after webhooks fired, and occasional escalation-budget overruns during alert bursts. A recent security review also flagged webhook signature verification, cross-team authorization boundaries, input validation, and sensitive values appearing in audit logs. All existing unit tests in `tests/` pass, but the end-to-end integration with the upstream PagerDuty REST and Events endpoints has not held up under production traffic.

Investigate the codebase end to end, fix the root causes across the upstream client layer, gateway, and domain boundary while preserving the documented public contract and existing SDK compatibility, and add automated tests under `tests/`. See `TASK.md` for the full incident ticket.

## Architecture & Upstream Configuration

- `pagerduty/`: PagerDuty REST API v2 and Events API v2 Python SDK (`ApiClient`, `RestApiV2BaseClient`, `RestApiV2Client`, `EventsApiV2Client`, auth methods, and helpers) plus the HTTP gateway (`pagerduty/gateway.py`) and domain policy module (`pagerduty/domain.py`).
- Upstream service endpoints are configured via environment variables:
  - `DTU_PAGERDUTY_REST_BASE_URL` (PagerDuty REST API v2)
  - `DTU_PAGERDUTY_EVENTS_BASE_URL` (PagerDuty Events API v2)
- Entrypoint: `uvicorn pagerduty.gateway:app --host 127.0.0.1 --port {port}`.

## Documented HTTP Routes

- `GET /health` -> `200 {"status": "ok"}`
- `GET /api/incidents?service_id=<s_id>` -> `200 {"service_id", "incidents", "pages_fetched"}` (`502` on upstream failure)
- `POST /api/incidents/dispatch` (headers `X-Team-Id`, `Idempotency-Key`; JSON body `{"dispatch_id", "service_id", "routing_key", "title", "urgency?", "severity?", "current_status?", "target_status?", "custom_details?"}`) -> `200` (`status`: `"dispatched"` or `"confirmed"`), `400`, `409`, `502` (`{"status": "rolled_back", ...}` when upstream rollback succeeds, or `{"status": "rollback_failed", ...}` when upstream rollback fails)
- `GET /api/incidents/{dispatch_id}` -> `200` dispatch record or `404`
- `POST /api/webhooks/pagerduty` (headers `X-PagerDuty-Signature`, `X-PagerDuty-Timestamp`; JSON body `{"dispatch_id", ...}`) -> `200` (confirmed), `202` (buffered), or `401`
- `POST /api/incidents/inspect` (header `X-Team-Id`; JSON body `{"service_id", "incident_id", "routing_key?", "custom_details?", "audit_context?"}`) -> `200 {"incident", "audit"}`, `400`, `403`, `404`, `502`
- `POST /api/budgets/seed` (JSON body `{"team_id", "amount"}`) -> `200 {"team_id", "balance"}`, `400`
- `POST /api/budgets/claim` (JSON body `{"team_id", "amount?"}`) -> `200 {"allowed", "remaining"}`, `400`
- `GET /api/audit?team_id=<t>` -> `200 {"team_id", "entries"}`

## Frozen Public Domain Exports (`pagerduty/domain.py`)

Preserve these exact names and signatures:

- `WEBHOOK_SIGNING_MATERIAL = "pd-webhook-signing-v1"`
- `REPLAY_WINDOW_SECONDS = 300`
- `MAX_JSON_DEPTH = 16`
- `ALLOWED_ESCALATION_TRANSITIONS`:
  - `"triggered"` -> `{"acknowledged", "escalated", "resolved"}`
  - `"acknowledged"` -> `{"escalated", "resolved"}`
  - `"escalated"` -> `{"acknowledged", "resolved"}`
  - `"resolved"` -> `set()`
- `normalize_routing_key(raw_key: str) -> str`: validates routing keys matching `^[a-z0-9][a-z0-9._-]{0,63}$`, raising `ValueError` on invalid or unsafe input.
- `check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None`: raises `ValueError` when container nesting exceeds `max_depth` or contains circular references.
- `validate_escalation_transition(current_status: str, target_status: str) -> None`: enforces `ALLOWED_ESCALATION_TRANSITIONS`, raising `ValueError` on unknown states or forbidden transitions.
- `authorize_incident_access(incident: dict[str, Any], *, requester_team: str) -> dict[str, Any]`: verifies strict exact-match team ownership (`incident["team_id"] == requester_team`), raising `PermissionError` on cross-team, empty, or whitespace-padded team identifiers.
- `redact_incident_audit(entry: dict[str, Any]) -> dict[str, Any]`: returns a sanitized copy without mutating `entry`, redacting sensitive keys (`authorization`, `api_key`, `token`, `secret`, `password`, `routing_key`, etc.) and embedded Bearer tokens, JWTs, query-string secret parameters, and email addresses while preserving operational IDs (`team_id`, `service_id`, `incident_id`).
- `verify_pagerduty_signature(raw_body: bytes, signature_header: str | None, timestamp_header: str | None, *, now: float | None = None, signing_material: str = WEBHOOK_SIGNING_MATERIAL) -> bool`: verifies `sha256=<hex>` HMAC-SHA256 over `f"{ts}.".encode("utf-8") + raw_body` within `+-REPLAY_WINDOW_SECONDS`.
- `EscalationBudgetLedger(initial_budgets: dict[str, int] | None = None)`:
  - `seed(team_id: str, amount: int) -> int` (non-negative non-bool int; raises `ValueError` otherwise)
  - `balance(team_id: str) -> int`
  - `claim(team_id: str, amount: int = 1, *, pre_commit_hook: Callable[[], None] | None = None) -> tuple[bool, int]` (positive non-bool int, atomic compare-and-swap)

## Running Tests

Run unit tests with `pytest`. The offline Python 3.12 runtime includes `fastapi`, `uvicorn`, `pytest`, `httpx`, `httpx2`, `respx`, `pydantic`, `packaging`, and `pytest-asyncio`. Keep `dtu-manifest.json` updated with your test paths under `tests/`.
