from __future__ import annotations

import hashlib
import hmac
import json
import re
import threading
import time
from typing import Any, Callable

CLEARING_SIGNING_MATERIAL = "dtu-clearing-signing-v1"

_VALID_STATES = {"pending", "held", "settled", "voided", "rolled_back"}
_BASIC_ACCOUNT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$")
_SHALLOW_REDACT_KEYS = {"password", "secret", "token", "api_key"}


def normalize_account_id(raw: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("account_id must be a non-empty string")
    trimmed = raw.strip()
    if ".." in trimmed or "/" in trimmed:
        raise ValueError(f"unsafe account_id: {raw!r}")
    if not _BASIC_ACCOUNT_RE.match(trimmed):
        raise ValueError(f"invalid account_id: {raw!r}")
    return trimmed


def check_json_depth(value: Any, max_depth: int = 12) -> None:
    def _walk(node: Any, depth: int) -> None:
        if depth > max_depth:
            raise ValueError("JSON depth exceeds maximum allowed")
        if isinstance(node, dict):
            for child in node.values():
                _walk(child, depth + 1)

    _walk(value, 0)


def validate_settlement_transition(current_state: str, target_state: str) -> None:
    if current_state not in _VALID_STATES or target_state not in _VALID_STATES:
        raise ValueError(f"unknown settlement transition: {current_state} -> {target_state}")


def authorize_account_access(account: dict[str, Any], requester_tenant: str) -> None:
    owner = str(account.get("tenant_id", "")).strip() if isinstance(account, dict) else ""
    caller = str(requester_tenant or "").strip()
    if not owner or owner != caller:
        raise PermissionError("cross-tenant account access forbidden")


def prorate_minor_units(total_minor: int, weights: list[int]) -> list[int]:
    if total_minor < 0 or not weights:
        raise ValueError("invalid proration inputs")
    w_sum = sum(weights)
    if w_sum <= 0:
        raise ValueError("weight sum must be positive")
    return [int(total_minor * w // w_sum) for w in weights]


def redact_ledger_audit(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        k: ("[REDACTED]" if str(k).lower() in _SHALLOW_REDACT_KEYS else v)
        for k, v in entry.items()
    }


def verify_clearing_signature(
    raw_body: bytes,
    signature: str | None,
    timestamp: str | None,
    now: int | None = None,
) -> bool:
    if not signature or not timestamp or not signature.startswith("sha256="):
        return False
    try:
        ts = int(timestamp)
    except (TypeError, ValueError):
        return False
    cur = int(time.time()) if now is None else int(now)
    if cur - ts > 300:
        return False
    try:
        parsed = json.loads(raw_body.decode("utf-8"))
        canonical = json.dumps(parsed, separators=(",", ":")).encode("utf-8")
    except Exception:
        canonical = bytes(raw_body)
    expected = "sha256=" + hmac.new(
        CLEARING_SIGNING_MATERIAL.encode("utf-8"),
        f"{ts}.".encode("utf-8") + canonical,
        hashlib.sha256,
    ).hexdigest()
    return signature == expected


class BalanceLedger:
    def __init__(self, initial: dict[str, int] | None = None) -> None:
        self._lock = threading.Lock()
        self._balances: dict[str, int] = dict(initial or {})

    def seed(self, account_id: str, amount: int) -> int:
        with self._lock:
            self._balances[account_id] = int(amount)
            return self._balances[account_id]

    def debit(
        self,
        account_id: str,
        amount: int = 1,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        with self._lock:
            start_bal = self._balances.get(account_id, 0)
        if start_bal < amount:
            return False, start_bal
        if pre_commit_hook is not None:
            pre_commit_hook()
        with self._lock:
            new_bal = start_bal - amount
            self._balances[account_id] = new_bal
            return True, new_bal
