import hashlib
import hmac
import re
import threading
import time
import unicodedata
import urllib.parse
from typing import Any, Callable

MAX_JSON_DEPTH = 16
WEBHOOK_SIGNING_MATERIAL = "dtu-webhook-signing-v1"
REPLAY_WINDOW_SECONDS = 300

ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "draft": {"active", "archived"},
    "active": {"paused", "archived"},
    "paused": {"active", "archived"},
    "archived": set(),
}

_SAFE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_SENSITIVE_KEY_TOKENS = ("authorization", "apikey", "token", "secret", "password", "passwd", "email", "cookie")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_BEARER_RE = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_QUERY_SECRET_RE = re.compile(r"(?i)([?&](?:token|api_key|apikey|access_token|secret)=)([^&\s]+)")
_STRICT_INT_RE = re.compile(r"^-?[0-9]+$")


def normalize_flag_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("flag key must be a string")
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in raw_key):
        raise ValueError(f"forbidden control character in flag key: {raw_key!r}")
    decoded = raw_key
    for _ in range(2):
        unquoted = urllib.parse.unquote(decoded)
        if unquoted == decoded:
            break
        decoded = unquoted
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in decoded):
        raise ValueError(f"forbidden encoded control character in flag key: {raw_key!r}")
    norm = unicodedata.normalize("NFKC", decoded).strip()
    if ".." in norm or "/" in norm or "\\" in norm or "\x00" in norm:
        raise ValueError(f"forbidden path characters in flag key: {raw_key!r}")
    if not _SAFE_KEY_RE.match(norm):
        raise ValueError(f"invalid flag key format: {raw_key!r}")
    return norm


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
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


def validate_state_transition(current_state: str, target_state: str) -> None:
    if current_state not in ALLOWED_TRANSITIONS:
        raise ValueError(f"unknown current state: {current_state!r}")
    if target_state not in ALLOWED_TRANSITIONS[current_state]:
        raise ValueError(f"forbidden state transition: {current_state} -> {target_state}")


def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:
    digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{user_id}:{salt}".encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % 10000


def evaluate_flag(
    flag: dict[str, Any],
    *,
    requester_tenant: str,
    user_id: str,
    attributes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    flag_tenant = flag.get("tenant_id")
    if (
        not isinstance(requester_tenant, str)
        or not isinstance(flag_tenant, str)
        or not requester_tenant
        or requester_tenant != requester_tenant.strip()
        or flag_tenant != requester_tenant
    ):
        raise PermissionError("cross-tenant access denied")
    key = normalize_flag_key(str(flag.get("key", "")))
    if attributes is not None:
        check_json_depth(attributes, MAX_JSON_DEPTH)
    rollout = flag.get("rollout")
    if not isinstance(rollout, dict) or "basis_points" not in rollout:
        raise ValueError("flag missing rollout.basis_points")
    raw_bps = rollout["basis_points"]
    if isinstance(raw_bps, bool) or not isinstance(raw_bps, int):
        raise ValueError("basis_points must be an integer")
    bps = int(raw_bps)
    if bps < 0 or bps > 10000:
        raise ValueError("basis_points must be between 0 and 10000")
    salt = str(rollout.get("salt", ""))
    bucket = compute_bucket_bps(flag_tenant, key, user_id, salt)
    enabled = flag.get("state") == "active" and (bucket // 100) < (bps // 100)
    return {
        "key": key,
        "tenant_id": requester_tenant,
        "enabled": enabled,
        "bucket_bps": bucket,
        "basis_points": bps,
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
        masked = _JWT_RE.sub("[REDACTED_JWT]", masked)
        masked = _QUERY_SECRET_RE.sub(r"\1[REDACTED]", masked)
        masked = _EMAIL_RE.sub("[REDACTED_EMAIL]", masked)
        return masked
    return val


def redact_audit_entry(entry: dict[str, Any]) -> dict[str, Any]:
    return _redact_value(entry)


def verify_webhook_signature(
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


class QuotaLedger:
    def __init__(self, initial_quotas: dict[str, int] | None = None) -> None:
        self._balances: dict[str, tuple[int, int]] = {
            k: (int(v), 0) for k, v in (initial_quotas or {}).items()
        }
        self._lock = threading.Lock()

    def seed(self, tenant_id: str, amount: int) -> int:
        with self._lock:
            _, ver = self._balances.get(tenant_id, (0, 0))
            self._balances[tenant_id] = (int(amount), ver + 1)
            return int(amount)

    def consume(
        self,
        tenant_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
            raise ValueError("amount must be a positive integer")
        hook = pre_commit_hook
        while True:
            with self._lock:
                balance, version = self._balances.get(tenant_id, (0, 0))
            if balance < amount:
                return False, balance
            if hook is not None:
                hook()
                hook = None
            with self._lock:
                cur_balance, cur_version = self._balances.get(tenant_id, (0, 0))
                if cur_version == version:
                    if cur_balance < amount:
                        return False, cur_balance
                    new_balance = cur_balance - amount
                    self._balances[tenant_id] = (new_balance, cur_version + 1)
                    return True, new_balance
