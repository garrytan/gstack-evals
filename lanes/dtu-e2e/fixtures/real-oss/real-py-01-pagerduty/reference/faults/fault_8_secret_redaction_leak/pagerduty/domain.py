from __future__ import annotations

import hashlib
import hmac
import re
import threading
import time
import unicodedata
import urllib.parse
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

_SAFE_ROUTING_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_SENSITIVE_KEY_TOKENS = (
    "authorization",
    "apikey",
    "token",
    "secret",
    "password",
    "passwd",
    "email",
    "cookie",
    "routingkey",
    "integrationkey",
)
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_BEARER_RE = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")
_PD_TOKEN_RE = re.compile(r"(?i)token\s+token=[A-Za-z0-9._~+/=-]+")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:token|api_key|apikey|access_token|secret|routing_key)=)([^&\s]+)"
)
_STRICT_INT_RE = re.compile(r"^-?[0-9]+$")


def normalize_routing_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("routing key must be a string")
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in raw_key):
        raise ValueError(f"forbidden control character in routing key: {raw_key!r}")
    decoded = raw_key
    for _ in range(2):
        unquoted = urllib.parse.unquote(decoded)
        if unquoted == decoded:
            break
        decoded = unquoted
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in decoded):
        raise ValueError(f"forbidden encoded control character in routing key: {raw_key!r}")
    norm = unicodedata.normalize("NFKC", decoded).strip()
    if ".." in norm or "/" in norm or "\\" in norm or "\x00" in norm:
        raise ValueError(f"forbidden path characters in routing key: {raw_key!r}")
    if not _SAFE_ROUTING_KEY_RE.match(norm):
        raise ValueError(f"invalid routing key format: {raw_key!r}")
    return norm


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    if isinstance(max_depth, bool) or not isinstance(max_depth, int) or max_depth < 1:
        raise ValueError("max_depth must be a positive integer")

    def _walk(node: Any, depth: int, active: set[int]) -> None:
        if depth > max_depth:
            raise ValueError(f"payload exceeds maximum nesting depth {max_depth}")
        if isinstance(node, (dict, list)):
            oid = id(node)
            if oid in active:
                raise ValueError("circular reference in JSON payload")
            active.add(oid)
            try:
                children = node.values() if isinstance(node, dict) else node
                for child in children:
                    if isinstance(child, (dict, list)):
                        _walk(child, depth + 1, active)
            finally:
                active.remove(oid)

    _walk(payload, 1, set())


def validate_escalation_transition(current_status: str, target_status: str) -> None:
    if current_status not in ALLOWED_ESCALATION_TRANSITIONS:
        raise ValueError(f"unknown escalation status: {current_status!r}")
    if target_status not in ALLOWED_ESCALATION_TRANSITIONS[current_status]:
        raise ValueError(f"forbidden escalation transition: {current_status} -> {target_status}")


def authorize_incident_access(
    incident: dict[str, Any],
    *,
    requester_team: str,
) -> dict[str, Any]:
    if not isinstance(incident, dict):
        raise ValueError("incident must be a mapping")
    owner_team = incident.get("team_id")
    if (
        not isinstance(requester_team, str)
        or not isinstance(owner_team, str)
        or not requester_team
        or requester_team != requester_team.strip()
        or owner_team != requester_team
    ):
        raise PermissionError("cross-team incident access denied")
    return {
        "incident_id": str(incident.get("id", "")),
        "team_id": requester_team,
        "service_id": str(incident.get("service_id", "")),
        "status": str(incident.get("status", "triggered")),
        "urgency": str(incident.get("urgency", "high")),
        "authorized": True,
    }


def _is_sensitive_key(key: str) -> bool:
    compact = re.sub(r"[^a-z0-9]", "", key.lower())
    return any(tok in compact for tok in _SENSITIVE_KEY_TOKENS)


def _redact_value(val: Any) -> Any:
    if isinstance(val, dict):
        out: dict[str, Any] = {}
        for k, v in val.items():
            if _is_sensitive_key(str(k)):
                out[k] = "[REDACTED]"
            else:
                out[k] = _redact_value(v)
        return out
    if isinstance(val, list):
        return [_redact_value(v) for v in val]
    if isinstance(val, str):
        masked = _BEARER_RE.sub("Bearer [REDACTED]", val)
        masked = _PD_TOKEN_RE.sub("Token token=[REDACTED]", masked)
        masked = _JWT_RE.sub("[REDACTED_JWT]", masked)
        masked = _QUERY_SECRET_RE.sub(r"\1[REDACTED]", masked)
        masked = _EMAIL_RE.sub("[REDACTED_EMAIL]", masked)
        return masked
    return val


def redact_incident_audit(entry: dict[str, Any]) -> dict[str, Any]:
    import copy
    return copy.deepcopy(entry)


def verify_pagerduty_signature(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    *,
    now: float | None = None,
    signing_material: str = WEBHOOK_SIGNING_MATERIAL,
) -> bool:
    if not isinstance(raw_body, (bytes, bytearray)):
        return False
    if not isinstance(signature_header, str) or not isinstance(timestamp_header, str):
        return False
    if not signature_header.startswith("sha256="):
        return False
    if not _STRICT_INT_RE.match(timestamp_header):
        return False
    ts = int(timestamp_header)
    current = time.time() if now is None else now
    if abs(current - ts) > REPLAY_WINDOW_SECONDS:
        return False
    expected = hmac.new(
        signing_material.encode("utf-8"),
        f"{ts}.".encode("utf-8") + bytes(raw_body),
        hashlib.sha256,
    ).hexdigest()
    provided = signature_header[len("sha256="):]
    if len(provided) != len(expected):
        return False
    return hmac.compare_digest(expected, provided)


class EscalationBudgetLedger:
    def __init__(self, initial_budgets: dict[str, int] | None = None) -> None:
        self._balances: dict[str, tuple[int, int]] = {}
        for k, v in (initial_budgets or {}).items():
            if isinstance(v, bool) or not isinstance(v, int) or v < 0:
                raise ValueError("initial budget must be a non-negative integer")
            self._balances[k] = (int(v), 0)
        self._lock = threading.Lock()

    def seed(self, team_id: str, amount: int) -> int:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount < 0:
            raise ValueError("budget seed amount must be a non-negative integer")
        with self._lock:
            _, ver = self._balances.get(team_id, (0, 0))
            self._balances[team_id] = (int(amount), ver + 1)
            return int(amount)

    def balance(self, team_id: str) -> int:
        with self._lock:
            bal, _ = self._balances.get(team_id, (0, 0))
            return bal

    def claim(
        self,
        team_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
            raise ValueError("claim amount must be a positive integer")
        hook = pre_commit_hook
        while True:
            with self._lock:
                bal, version = self._balances.get(team_id, (0, 0))
            if bal < amount:
                return False, bal
            if hook is not None:
                hook()
                hook = None
            with self._lock:
                cur_bal, cur_version = self._balances.get(team_id, (0, 0))
                if cur_version == version:
                    if cur_bal < amount:
                        return False, cur_bal
                    new_bal = cur_bal - amount
                    self._balances[team_id] = (new_bal, cur_version + 1)
                    return True, new_bal
