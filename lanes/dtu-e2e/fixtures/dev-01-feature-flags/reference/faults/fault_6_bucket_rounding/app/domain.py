import hashlib
import hmac
import re
import threading
import time
import unicodedata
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
_SENSITIVE_KEYS = ("authorization", "api_key", "apikey", "token", "secret", "password", "passwd", "email", "cookie")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_BEARER_RE = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")


def normalize_flag_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("flag key must be a string")
    norm = unicodedata.normalize("NFKC", raw_key).strip()
    if ".." in norm or "/" in norm or "\\" in norm or "\x00" in norm:
        raise ValueError(f"forbidden path characters in flag key: {raw_key!r}")
    if not _SAFE_KEY_RE.match(norm):
        raise ValueError(f"invalid flag key format: {raw_key!r}")
    return norm


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    stack: list[tuple[Any, int]] = [(payload, 1)]
    while stack:
        current, depth = stack.pop()
        if depth > max_depth:
            raise ValueError(f"payload exceeds maximum nesting depth {max_depth}")
        if isinstance(current, dict):
            for v in current.values():
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))
        elif isinstance(current, list):
            for v in current:
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))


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
    flag_tenant = str(flag.get("tenant_id", ""))
    if not requester_tenant or flag_tenant != requester_tenant:
        raise PermissionError("cross-tenant access denied")
    key = normalize_flag_key(str(flag.get("key", "")))
    if attributes is not None:
        check_json_depth(attributes, MAX_JSON_DEPTH)
    rollout = flag.get("rollout")
    if not isinstance(rollout, dict) or "basis_points" not in rollout:
        raise ValueError("flag missing rollout.basis_points")
    bps = int(rollout["basis_points"])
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


def _redact_value(val: Any) -> Any:
    if isinstance(val, dict):
        out: dict[str, Any] = {}
        for k, v in val.items():
            kl = str(k).lower()
            if any(tok in kl for tok in _SENSITIVE_KEYS):
                out[k] = "[REDACTED]"
            else:
                out[k] = _redact_value(v)
        return out
    if isinstance(val, list):
        return [_redact_value(v) for v in val]
    if isinstance(val, str):
        masked = _BEARER_RE.sub("Bearer [REDACTED]", val)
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
    if not signature_header or not timestamp_header:
        return False
    if not signature_header.startswith("sha256="):
        return False
    try:
        ts = int(timestamp_header)
    except (TypeError, ValueError):
        return False
    current = time.time() if now is None else now
    if abs(current - ts) > REPLAY_WINDOW_SECONDS:
        return False
    expected = hmac.new(
        signing_material.encode("utf-8"),
        f"{ts}.".encode("utf-8") + raw_body,
        hashlib.sha256,
    ).hexdigest()
    provided = signature_header[len("sha256="):]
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
        if amount <= 0:
            raise ValueError("amount must be positive")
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
