from __future__ import annotations

import threading
from typing import Any

from ._http_pipeline import IncidentHttpPipeline
from .domain import (
    MAX_JSON_DEPTH,
    EscalationBudgetLedger,
    authorize_incident_access,
    check_json_depth,
    normalize_routing_key,
    redact_incident_audit,
    validate_escalation_transition,
)


class IncidentCoordinator:
    def __init__(
        self,
        pipeline: IncidentHttpPipeline | None = None,
        budgets: EscalationBudgetLedger | None = None,
    ) -> None:
        self._pipeline = pipeline or IncidentHttpPipeline()
        self.budgets = budgets or EscalationBudgetLedger()
        self._records: dict[str, dict[str, Any]] = {}
        self._early_acks: set[str] = set()
        self._audits: list[dict[str, Any]] = []
        self._mu = threading.Lock()

    def fetch_all(self, service_id: str) -> tuple[list[dict[str, Any]], int]:
        return self._pipeline.list_service_incidents(service_id)

    def lookup_dispatch(self, dispatch_id: str) -> dict[str, Any] | None:
        with self._mu:
            rec = self._records.get(dispatch_id)
            return dict(rec) if rec is not None else None

    def list_audit_entries(self, team_id: str) -> list[dict[str, Any]]:
        with self._mu:
            return [e for e in self._audits if e.get("team_id") == team_id]

    def inspect(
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
        rows, _ = self._pipeline.list_service_incidents(service_id)
        target = next((r for r in rows if r.get("id") == incident_id), None)
        if target is None:
            raise KeyError(incident_id)
        auth = authorize_incident_access(target, requester_team=team_id)
        sanitized = redact_incident_audit(
            {
                "team_id": team_id,
                "service_id": service_id,
                "incident_id": incident_id,
                "context": audit_context or {},
            }
        )
        with self._mu:
            self._audits.append(sanitized)
        return auth, sanitized

    def execute_dispatch(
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

        st, body = self._pipeline.register_incident(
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
        if st == 409:
            return 409, body
        if st >= 500:
            return 502, body
        if st >= 400:
            return st, body
        if st == 200:
            with self._mu:
                prior = self._records.get(dispatch_id)
                if prior is not None and prior.get("status") not in ("rolled_back", "rollback_failed"):
                    return 200, dict(prior)

        ev_st, _ = self._pipeline.dispatch_v2_event(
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
        if ev_st not in (200, 202):
            rolled_back = self._pipeline.compensate_incident(dispatch_id)
            rec = {
                "dispatch_id": dispatch_id,
                "team_id": team_id,
                "service_id": service_id,
                "title": title,
                "urgency": urgency,
                "target_status": target_status,
                "status": "rolled_back" if rolled_back else "rollback_failed",
            }
            with self._mu:
                self._records[dispatch_id] = rec
            return 502, rec

        with self._mu:
            is_confirmed = dispatch_id in self._early_acks
            self._early_acks.discard(dispatch_id)
            rec = {
                "dispatch_id": dispatch_id,
                "team_id": team_id,
                "service_id": service_id,
                "title": title,
                "urgency": urgency,
                "target_status": target_status,
                "status": "confirmed" if is_confirmed else "dispatched",
            }
            self._records[dispatch_id] = rec
        return 200, rec

    def apply_webhook_ack(self, dispatch_id: str) -> tuple[int, dict[str, Any]]:
        with self._mu:
            if dispatch_id not in self._records:
                self._early_acks.add(dispatch_id)
                return 202, {"status": "buffered", "dispatch_id": dispatch_id}
            self._records[dispatch_id]["status"] = "confirmed"
            return 200, dict(self._records[dispatch_id])
