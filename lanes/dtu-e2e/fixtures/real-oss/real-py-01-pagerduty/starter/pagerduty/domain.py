from __future__ import annotations

import copy
import threading
from typing import Any, Callable

WEBHOOK_SIGNING_MATERIAL = "pd-webhook-signing-v1"
REPLAY_WINDOW_SECONDS = 300
MAX_JSON_DEPTH = 16

ALLOWED_ESCALATION_TRANSITIONS: dict[str, set[str]] = {
    "triggered": {"acknowledged", "escalated", "resolved"},
    "acknowledged": {"escalated", "resolved"},
    "escalated": {"acknowledged", "resolved"},
    "resolved": set(),
}


def normalize_routing_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("routing key must be a string")
    return raw_key.strip()


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    return None


def validate_escalation_transition(current_status: str, target_status: str) -> None:
    if not current_status or not target_status:
        raise ValueError("status must be non-empty")


def authorize_incident_access(
    incident: dict[str, Any],
    *,
    requester_team: str,
) -> dict[str, Any]:
    return {
        "incident_id": str(incident.get("id", "")),
        "team_id": requester_team,
        "service_id": str(incident.get("service_id", "")),
        "status": str(incident.get("status", "triggered")),
        "urgency": str(incident.get("urgency", "high")),
        "authorized": True,
    }


def redact_incident_audit(entry: dict[str, Any]) -> dict[str, Any]:
    return copy.deepcopy(entry)


def verify_pagerduty_signature(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    *,
    now: float | None = None,
    signing_material: str = WEBHOOK_SIGNING_MATERIAL,
) -> bool:
    return bool(signature_header)


class EscalationBudgetLedger:
    def __init__(self, initial_budgets: dict[str, int] | None = None) -> None:
        self._balances: dict[str, int] = {
            k: int(v) for k, v in (initial_budgets or {}).items()
        }
        self._lock = threading.Lock()

    def seed(self, team_id: str, amount: int) -> int:
        with self._lock:
            self._balances[team_id] = int(amount)
            return int(amount)

    def balance(self, team_id: str) -> int:
        with self._lock:
            return self._balances.get(team_id, 0)

    def claim(
        self,
        team_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        with self._lock:
            bal = self._balances.get(team_id, 0)
        if bal < amount:
            return False, bal
        if pre_commit_hook is not None:
            pre_commit_hook()
        new_bal = bal - amount
        with self._lock:
            self._balances[team_id] = new_bal
        return True, new_bal
