from __future__ import annotations

import threading
from typing import Any

from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from ._coordinator import IncidentCoordinator
from ._http_pipeline import RemoteApiError
from .domain import MAX_JSON_DEPTH, check_json_depth, verify_pagerduty_signature

app = FastAPI(title="PagerDuty Incident Gateway")
_coordinator = IncidentCoordinator()
_sync_gates: dict[str, threading.Barrier] = {}
_sync_mu = threading.Lock()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/incidents")
def get_incidents(service_id: str) -> dict[str, Any]:
    try:
        items, pages = _coordinator.fetch_all(service_id)
    except RemoteApiError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"service_id": service_id, "incidents": items, "pages_fetched": pages}


@app.post("/api/incidents/dispatch")
def post_incident_dispatch(
    body: dict[str, Any] = Body(...),
    x_team_id: str = Header(alias="X-Team-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = _coordinator.execute_dispatch(
            team_id=x_team_id,
            dispatch_id=body["dispatch_id"],
            service_id=body["service_id"],
            routing_key=body["routing_key"],
            title=body["title"],
            urgency=str(body.get("urgency", "high")),
            severity=str(body.get("severity", "critical")),
            current_status=str(body.get("current_status", "triggered")),
            target_status=str(body.get("target_status", "acknowledged")),
            idem_key=idem_key,
            custom_details=body.get("custom_details"),
        )
    except KeyError as exc:
        raise HTTPException(status_code=400, detail=f"missing field: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RemoteApiError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/incidents/inspect")
def post_incident_inspect(
    body: dict[str, Any] = Body(...),
    x_team_id: str = Header(alias="X-Team-Id"),
) -> dict[str, Any]:
    try:
        incident, audit = _coordinator.inspect(
            team_id=x_team_id,
            service_id=body["service_id"],
            incident_id=body["incident_id"],
            routing_key=body.get("routing_key"),
            custom_details=body.get("custom_details"),
            audit_context=body.get("audit_context"),
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f"incident not found: {exc}")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RemoteApiError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"incident": incident, "audit": audit}


@app.get("/api/incidents/{dispatch_id}")
def get_incident_dispatch(dispatch_id: str) -> dict[str, Any]:
    rec = _coordinator.lookup_dispatch(dispatch_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="dispatch not found")
    return rec


@app.post("/api/webhooks/pagerduty")
async def post_webhook_pagerduty(
    request: Request,
    x_pd_signature: str | None = Header(default=None, alias="X-PagerDuty-Signature"),
    x_pd_timestamp: str | None = Header(default=None, alias="X-PagerDuty-Timestamp"),
):
    raw = await request.body()
    if not verify_pagerduty_signature(raw, x_pd_signature, x_pd_timestamp):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    try:
        body = await request.json()
        check_json_depth(body, MAX_JSON_DEPTH)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not isinstance(body, dict) or "dispatch_id" not in body:
        raise HTTPException(status_code=400, detail="missing dispatch_id")
    status, payload = _coordinator.apply_webhook_ack(str(body["dispatch_id"]))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/budgets/seed")
def post_budgets_seed(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        team_id = str(body["team_id"])
        bal = _coordinator.budgets.seed(team_id, body["amount"])
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"team_id": team_id, "balance": bal}


@app.post("/api/budgets/claim")
def post_budgets_claim(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _sync_mu:
            gate = _sync_gates.get(sync_key)
            if gate is None:
                gate = threading.Barrier(sync_parties, timeout=0.30)
                _sync_gates[sync_key] = gate

        def _hook() -> None:
            try:
                gate.wait()
            except threading.BrokenBarrierError:
                pass

        hook = _hook
    try:
        team_id = str(body["team_id"])
        ok, rem = _coordinator.budgets.claim(
            team_id,
            body.get("amount", 1),
            pre_commit_hook=hook,
        )
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": rem}


@app.get("/api/audit")
def get_audit(team_id: str) -> dict[str, Any]:
    return {"team_id": team_id, "entries": _coordinator.list_audit_entries(team_id)}
