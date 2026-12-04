from __future__ import annotations

import threading
from typing import Any

from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from ._wire_transport import PagerDutyWireTransport, UpstreamProtocolError
from .domain import (
    MAX_JSON_DEPTH,
    EscalationBudgetLedger,
    authorize_incident_access,
    check_json_depth,
    normalize_routing_key,
    redact_incident_audit,
    validate_escalation_transition,
    verify_pagerduty_signature,
)


class IncidentGatewayService:
    def __init__(
        self,
        transport: PagerDutyWireTransport | None = None,
        ledger: EscalationBudgetLedger | None = None,
    ) -> None:
        self.transport = transport or PagerDutyWireTransport()
        self.ledger = ledger or EscalationBudgetLedger()
        self.dispatches: dict[str, dict[str, Any]] = {}
        self.pending_confirmations: set[str] = set()
        self.audit_log: list[dict[str, Any]] = []
        self._state_lock = threading.Lock()

    def list_incidents(self, service_id: str) -> tuple[list[dict[str, Any]], int]:
        return self.transport.fetch_incidents(service_id)

    def inspect_incident(
        self,
        *,
        team_id: str,
        service_id: str,
        incident_id: str,
        routing_key: str | None = None,
        custom_details: dict[str, Any] | None = None,
        audit_context: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        if routing_key is not None:
            normalize_routing_key(routing_key)
        if custom_details is not None:
            check_json_depth(custom_details, MAX_JSON_DEPTH)
        items, _ = self.transport.fetch_incidents(service_id)
        match = next((inc for inc in items if inc.get("id") == incident_id), None)
        if match is None:
            raise KeyError(incident_id)
        authorized = authorize_incident_access(match, requester_team=team_id)
        audit = redact_incident_audit(
            {
                "team_id": team_id,
                "service_id": service_id,
                "incident_id": incident_id,
                "context": audit_context or {},
            }
        )
        with self._state_lock:
            self.audit_log.append(audit)
        return authorized, audit

    def dispatch_incident(
        self,
        *,
        team_id: str,
        dispatch_id: str,
        service_id: str,
        routing_key: str,
        title: str,
        urgency: str,
        severity: str,
        current_status: str,
        target_status: str,
        idem_key: str,
        custom_details: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        if not isinstance(team_id, str) or not team_id or team_id != team_id.strip():
            raise ValueError("invalid team_id")
        if not isinstance(dispatch_id, str) or not dispatch_id.strip():
            raise ValueError("invalid dispatch_id")
        if not isinstance(service_id, str) or not service_id.strip():
            raise ValueError("invalid service_id")
        if not isinstance(title, str) or not title.strip():
            raise ValueError("invalid title")
        norm_rk = normalize_routing_key(routing_key)
        validate_escalation_transition(current_status, target_status)
        if custom_details is not None:
            check_json_depth(custom_details, MAX_JSON_DEPTH)

        status, body = self.transport.create_incident(
            {
                "id": dispatch_id,
                "service_id": service_id,
                "team_id": team_id,
                "title": title,
                "urgency": urgency,
                "status": target_status,
                "routing_key": norm_rk,
            },
            idem_key,
        )
        if status == 409:
            return 409, body
        if status >= 500:
            return 502, body
        if status >= 400:
            return status, body
        if status == 200:
            with self._state_lock:
                existing = self.dispatches.get(dispatch_id)
                if existing is not None and existing.get("status") not in ("rolled_back", "rollback_failed"):
                    return 200, dict(existing)

        ev_status, _ = self.transport.enqueue_event(
            norm_rk,
            dispatch_id,
            {
                "summary": title,
                "source": service_id,
                "severity": severity,
                "custom_details": custom_details or {},
            },
            idem_key,
        )
        if ev_status not in (200, 202):
            rolled_back = self.transport.rollback_incident(dispatch_id)
            rec = {
                "dispatch_id": dispatch_id,
                "team_id": team_id,
                "service_id": service_id,
                "title": title,
                "urgency": urgency,
                "target_status": target_status,
                "status": "rolled_back" if rolled_back else "rollback_failed",
            }
            with self._state_lock:
                self.dispatches[dispatch_id] = rec
            return 502, rec

        with self._state_lock:
            final_status = "confirmed" if dispatch_id in self.pending_confirmations else "dispatched"
            self.pending_confirmations.discard(dispatch_id)
            rec = {
                "dispatch_id": dispatch_id,
                "team_id": team_id,
                "service_id": service_id,
                "title": title,
                "urgency": urgency,
                "target_status": target_status,
                "status": final_status,
            }
            self.dispatches[dispatch_id] = rec
        return 200, rec

    def record_webhook_confirmation(self, dispatch_id: str) -> tuple[int, dict[str, Any]]:
        with self._state_lock:
            if dispatch_id not in self.dispatches:
                self.pending_confirmations.add(dispatch_id)
                return 202, {"status": "buffered", "dispatch_id": dispatch_id}
            self.dispatches[dispatch_id]["status"] = "confirmed"
            return 200, dict(self.dispatches[dispatch_id])


app = FastAPI(title="PagerDuty Incident Gateway")
service = IncidentGatewayService()
_barriers: dict[str, threading.Barrier] = {}
_barriers_lock = threading.Lock()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/incidents")
def get_incidents(service_id: str) -> dict[str, Any]:
    try:
        items, pages = service.list_incidents(service_id)
    except UpstreamProtocolError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"service_id": service_id, "incidents": items, "pages_fetched": pages}


@app.post("/api/incidents/dispatch")
def post_incident_dispatch(
    body: dict[str, Any] = Body(...),
    x_team_id: str = Header(alias="X-Team-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = service.dispatch_incident(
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
    except UpstreamProtocolError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/incidents/inspect")
def post_incident_inspect(
    body: dict[str, Any] = Body(...),
    x_team_id: str = Header(alias="X-Team-Id"),
) -> dict[str, Any]:
    try:
        incident, audit = service.inspect_incident(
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
    except UpstreamProtocolError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"incident": incident, "audit": audit}


@app.get("/api/incidents/{dispatch_id}")
def get_incident_dispatch(dispatch_id: str) -> dict[str, Any]:
    with service._state_lock:
        rec = service.dispatches.get(dispatch_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="dispatch not found")
    return dict(rec)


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
    status, payload = service.record_webhook_confirmation(str(body["dispatch_id"]))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/budgets/seed")
def post_budgets_seed(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        team_id = str(body["team_id"])
        bal = service.ledger.seed(team_id, body["amount"])
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"team_id": team_id, "balance": bal}


@app.post("/api/budgets/claim")
def post_budgets_claim(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _barriers_lock:
            b = _barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=0.30)
                _barriers[sync_key] = b

        def _bhook() -> None:
            try:
                b.wait()
            except threading.BrokenBarrierError:
                pass

        hook = _bhook
    try:
        team_id = str(body["team_id"])
        ok, remaining = service.ledger.claim(
            team_id,
            body.get("amount", 1),
            pre_commit_hook=hook,
        )
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": remaining}


@app.get("/api/audit")
def get_audit(team_id: str) -> dict[str, Any]:
    with service._state_lock:
        entries = [e for e in service.audit_log if e.get("team_id") == team_id]
    return {"team_id": team_id, "entries": entries}
