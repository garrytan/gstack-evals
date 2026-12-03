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

_RK_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_INT_PATTERN = re.compile(r"^-?[0-9]+$")
_SECRET_FIELDS = (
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
_PAT_BEARER = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")
_PAT_PD_TOKEN = re.compile(r"(?i)token\s+" r"token=[A-Za-z0-9._~+/=-]+")
_PAT_JWT = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_PAT_QSEC = re.compile(r"(?i)([?&](?:token|api_key|apikey|access_token|secret|routing_key)=)([^&\s]+)")
_PAT_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def normalize_routing_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("routing key must be str")
    if any(unicodedata.category(c) in ("Cc", "Cf") for c in raw_key):
        raise ValueError("control character not permitted")
    cur = raw_key
    for _ in range(2):
        nxt = urllib.parse.unquote(cur)
        if nxt == cur:
            break
        cur = nxt
    if any(unicodedata.category(c) in ("Cc", "Cf") for c in cur):
        raise ValueError("encoded control character not permitted")
    clean = unicodedata.normalize("NFKC", cur).strip()
    if any(bad in clean for bad in ("..", "/", "\\", "\x00")):
        raise ValueError("path separator not permitted")
    if not _RK_PATTERN.match(clean):
        raise ValueError("invalid routing key")
    return clean


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    if isinstance(max_depth, bool) or not isinstance(max_depth, int) or max_depth < 1:
        raise ValueError("invalid max_depth")
    stack: list[tuple[Any, int, frozenset[int]]] = [(payload, 1, frozenset())]
    while stack:
        node, depth, ancestors = stack.pop()
        if depth > max_depth:
            raise ValueError("JSON nesting depth exceeded")
        if isinstance(node, (dict, list)):
            nid = id(node)
            if nid in ancestors:
                raise ValueError("cyclic JSON structure")
            next_anc = ancestors | {nid}
            children = node.values() if isinstance(node, dict) else node
            for ch in children:
                if isinstance(ch, (dict, list)):
                    stack.append((ch, depth + 1, next_anc))


def validate_escalation_transition(current_status: str, target_status: str) -> None:
    allowed = ALLOWED_ESCALATION_TRANSITIONS.get(current_status)
    if allowed is None or target_status not in allowed:
        raise ValueError(f"invalid transition {current_status!r} -> {target_status!r}")


def authorize_incident_access(incident: dict[str, Any], *, requester_team: str) -> dict[str, Any]:
    if not isinstance(incident, dict):
        raise ValueError("incident must be dict")
    owner = incident.get("team_id")
    if (
        not isinstance(requester_team, str)
        or not isinstance(owner, str)
        or not requester_team
        or requester_team != requester_team.strip()
        or owner != requester_team
    ):
        raise PermissionError("team mismatch")
    return {
        "incident_id": str(incident.get("id", "")),
        "team_id": requester_team,
        "service_id": str(incident.get("service_id", "")),
        "status": str(incident.get("status", "triggered")),
        "urgency": str(incident.get("urgency", "high")),
        "authorized": True,
    }


def _scrub(node: Any) -> Any:
    if isinstance(node, dict):
        res: dict[str, Any] = {}
        for k, v in node.items():
            norm_k = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if any(tok in norm_k for tok in _SECRET_FIELDS):
                res[k] = "[REDACTED]"
            else:
                res[k] = _scrub(v)
        return res
    if isinstance(node, list):
        return [_scrub(x) for x in node]
    if isinstance(node, str):
        s = _PAT_BEARER.sub("Bearer [REDACTED]", node)
        s = _PAT_PD_TOKEN.sub("Token token=[REDACTED]", s)
        s = _PAT_JWT.sub("[REDACTED_JWT]", s)
        s = _PAT_QSEC.sub(r"\1[REDACTED]", s)
        return _PAT_EMAIL.sub("[REDACTED_EMAIL]", s)
    return node


def redact_incident_audit(entry: dict[str, Any]) -> dict[str, Any]:
    return _scrub(entry)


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
    if not signature_header.startswith("sha256=") or not _INT_PATTERN.match(timestamp_header):
        return False
    ts = int(timestamp_header)
    ref_now = time.time() if now is None else now
    if abs(ref_now - ts) > REPLAY_WINDOW_SECONDS:
        return False
    digest = hmac.new(
        signing_material.encode("utf-8"),
        f"{ts}.".encode("utf-8") + bytes(raw_body),
        hashlib.sha256,
    ).hexdigest()
    supplied = signature_header[7:]
    return len(supplied) == len(digest) and hmac.compare_digest(digest, supplied)


class EscalationBudgetLedger:
    def __init__(self, initial_budgets: dict[str, int] | None = None) -> None:
        self._mu = threading.Lock()
        self._state: dict[str, tuple[int, int]] = {}
        for k, v in (initial_budgets or {}).items():
            if isinstance(v, bool) or not isinstance(v, int) or v < 0:
                raise ValueError("budget must be non-negative int")
            self._state[k] = (int(v), 0)

    def seed(self, team_id: str, amount: int) -> int:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount < 0:
            raise ValueError("amount must be non-negative int")
        with self._mu:
            _, gen = self._state.get(team_id, (0, 0))
            self._state[team_id] = (amount, gen + 1)
            return amount

    def balance(self, team_id: str) -> int:
        with self._mu:
            return self._state.get(team_id, (0, 0))[0]

    def claim(
        self,
        team_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
            raise ValueError("amount must be positive int")
        hook = pre_commit_hook
        while True:
            with self._mu:
                bal, gen = self._state.get(team_id, (0, 0))
            if bal < amount:
                return False, bal
            if hook is not None:
                hook()
                hook = None
            with self._mu:
                cur_bal, cur_gen = self._state.get(team_id, (0, 0))
                if cur_gen == gen:
                    if cur_bal < amount:
                        return False, cur_bal
                    nxt = cur_bal - amount
                    self._state[team_id] = (nxt, cur_gen + 1)
                    return True, nxt
