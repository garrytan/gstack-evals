from __future__ import annotations

import hashlib
import hmac
import json
import re
import threading
import time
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

_FLAG_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_SHALLOW_SECRET_KEYS = frozenset({"password", "secret", "token", "api_key", "authorization", "email"})


def normalize_flag_key(raw_key: str) -> str:
    if not isinstance(raw_key, str):
        raise ValueError("flag key must be a string")
    candidate = urllib.parse.unquote(raw_key).strip()
    if ".." in candidate or "/" in candidate:
        raise ValueError(f"unsafe flag key: {raw_key!r}")
    if not _FLAG_KEY_RE.match(candidate):
        raise ValueError(f"invalid flag key: {raw_key!r}")
    return candidate


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    def _measure(node: Any, depth: int) -> None:
        if depth > max_depth:
            raise ValueError(f"JSON payload exceeds max depth {max_depth}")
        if isinstance(node, dict):
            for child in node.values():
                if isinstance(child, dict):
                    _measure(child, depth + 1)

    _measure(payload, 1)


def validate_state_transition(current_state: str, target_state: str) -> None:
    if current_state not in ALLOWED_TRANSITIONS:
        raise ValueError(f"unknown rollout state: {current_state!r}")
    if target_state not in ALLOWED_TRANSITIONS:
        raise ValueError(f"unknown target rollout state: {target_state!r}")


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
    if requester_tenant.strip() != flag_tenant.strip():
        raise PermissionError("tenant mismatch")
    key = normalize_flag_key(str(flag.get("key", "")))
    if attributes is not None:
        check_json_depth(attributes)
    rollout = flag.get("rollout") or {}
    if "percentage" in flag:
        bps = int(flag["percentage"]) * 100
    else:
        bps = int(rollout.get("basis_points", 0))
    pct = int(bps / 100)
    bucket = compute_bucket_bps(flag_tenant, key, user_id, str(rollout.get("salt", "")))
    enabled = flag.get("state") == "active" and (bucket // 100) < pct
    return {
        "key": key,
        "tenant_id": requester_tenant,
        "enabled": enabled,
        "bucket_bps": bucket,
        "basis_points": bps,
    }


def redact_audit_entry(entry: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in entry.items():
        if str(k).lower() in _SHALLOW_SECRET_KEYS:
            out[k] = "[REDACTED]"
        else:
            out[k] = v
    return out


def verify_webhook_signature(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    *,
    now: float | None = None,
    signing_material: str = WEBHOOK_SIGNING_MATERIAL,
) -> bool:
    if not isinstance(raw_body, (bytes, bytearray)) or not signature_header or not timestamp_header:
        return False
    if not signature_header.startswith("sha256="):
        return False
    try:
        ts = int(timestamp_header)
    except ValueError:
        return False
    current = time.time() if now is None else now
    if current - ts > REPLAY_WINDOW_SECONDS:
        return False
    try:
        canonical = json.dumps(json.loads(raw_body.decode("utf-8")), separators=(",", ":")).encode("utf-8")
    except (ValueError, UnicodeDecodeError):
        canonical = bytes(raw_body)
    expected = hmac.new(
        signing_material.encode("utf-8"),
        f"{ts}.".encode("utf-8") + canonical,
        hashlib.sha256,
    ).hexdigest()
    return signature_header[len("sha256="):] == expected


class QuotaLedger:
    def __init__(self, initial_quotas: dict[str, int] | None = None) -> None:
        self._balances: dict[str, int] = dict(initial_quotas or {})
        self._lock = threading.Lock()

    def seed(self, tenant_id: str, amount: int) -> int:
        with self._lock:
            self._balances[tenant_id] = int(amount)
            return self._balances[tenant_id]

    def consume(
        self,
        tenant_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        with self._lock:
            balance = self._balances.get(tenant_id, 0)
        if balance < amount:
            return False, balance
        if pre_commit_hook is not None:
            pre_commit_hook()
        with self._lock:
            new_balance = balance - amount
            self._balances[tenant_id] = new_balance
            return True, new_balance
