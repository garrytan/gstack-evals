from __future__ import annotations

import hashlib
import hmac
import re
import threading
import time
from decimal import Decimal, ROUND_HALF_EVEN
from typing import Any, Callable

CLEARING_SIGNING_MATERIAL = "dtu-clearing-signing-v1"
_ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "pending": {"held", "voided"},
    "held": {"settled", "voided", "rolled_back"},
    "settled": set(),
    "voided": set(),
    "rolled_back": set(),
}
_ACCOUNT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,63}$")
_SENSITIVE_KEY_RE = re.compile(r"(iban|routing_secret|secret|token|password|api_key|account_number)", re.I)
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def normalize_account_id(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("account_id must be a string")
    val = raw.strip().lower()
    if ".." in val or "/" in val or not _ACCOUNT_RE.match(val):
        raise ValueError(f"invalid account_id: {raw!r}")
    return val


def check_json_depth(value: Any, max_depth: int = 12) -> None:
    def _walk(node: Any, depth: int) -> None:
        if depth > max_depth:
            raise ValueError("JSON depth exceeds maximum allowed")
        if isinstance(node, dict):
            for v in node.values():
                _walk(v, depth + 1)
        elif isinstance(node, list):
            for v in node:
                _walk(v, depth + 1)
    _walk(value, 0)


def validate_settlement_transition(current_state: str, target_state: str) -> None:
    allowed = _ALLOWED_TRANSITIONS.get(current_state)
    if allowed is None or target_state not in allowed:
        raise ValueError(f"forbidden settlement transition: {current_state} -> {target_state}")


def authorize_account_access(account: dict[str, Any], requester_tenant: str) -> None:
    if not requester_tenant or account.get("tenant_id") != requester_tenant:
        raise PermissionError("cross-tenant account access forbidden")


def prorate_minor_units(total_minor: int, weights: list[int]) -> list[int]:
    if not isinstance(total_minor, int) or total_minor < 0:
        raise ValueError("total_minor must be a non-negative integer")
    if not weights or any((not isinstance(w, int) or w <= 0) for w in weights):
        raise ValueError("weights must be a non-empty list of positive integers")
    weight_sum = sum(weights)
    exact = [Decimal(total_minor) * Decimal(w) / Decimal(weight_sum) for w in weights]
    rounded = [int(x.quantize(Decimal("1"), rounding=ROUND_HALF_EVEN)) for x in exact]
    diff = total_minor - sum(rounded)
    if diff != 0:
        # Allocate residual minor units by largest fractional remainder (deterministic index tie-break)
        remainders = sorted(
            range(len(weights)),
            key=lambda i: (exact[i] - rounded[i], -i) if diff > 0 else (rounded[i] - exact[i], -i),
            reverse=True,
        )
        step = 1 if diff > 0 else -1
        for i in range(abs(diff)):
            rounded[remainders[i % len(weights)]] += step
    return rounded


def redact_ledger_audit(entry: dict[str, Any]) -> dict[str, Any]:
    return dict(entry)
    def _clean(val: Any) -> Any:
        if isinstance(val, str):
            return _EMAIL_RE.sub("[REDACTED_EMAIL]", val)
        if isinstance(val, list):
            return [_clean(x) for x in val]
        if isinstance(val, dict):
            return {
                k: ("[REDACTED]" if _SENSITIVE_KEY_RE.search(str(k)) else _clean(v))
                for k, v in val.items()
            }
        return val
    return _clean(entry)


def verify_clearing_signature(
    raw_body: bytes,
    signature: str | None,
    timestamp: str | None,
    now: int | None = None,
) -> bool:
    if not signature or not timestamp:
        return False
    try:
        ts = int(timestamp)
    except ValueError:
        return False
    cur = int(time.time()) if now is None else int(now)
    if abs(cur - ts) > 300:
        return False
    expected = "sha256=" + hmac.new(
        CLEARING_SIGNING_MATERIAL.encode("utf-8"),
        f"{ts}.".encode("utf-8") + raw_body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(signature, expected)


class BalanceLedger:
    def __init__(self, initial: dict[str, int] | None = None) -> None:
        self._lock = threading.Lock()
        self._balances: dict[str, int] = dict(initial or {})
        self._versions: dict[str, int] = {k: 0 for k in self._balances}

    def seed(self, account_id: str, amount: int) -> int:
        with self._lock:
            self._balances[account_id] = int(amount)
            self._versions[account_id] = self._versions.get(account_id, 0) + 1
            return self._balances[account_id]

    def debit(
        self,
        account_id: str,
        amount: int = 1,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        with self._lock:
            start_ver = self._versions.get(account_id, 0)
            start_bal = self._balances.get(account_id, 0)
        if amount <= 0 or start_bal < amount:
            return False, start_bal
        if pre_commit_hook is not None:
            pre_commit_hook()
        with self._lock:
            cur_ver = self._versions.get(account_id, 0)
            cur_bal = self._balances.get(account_id, 0)
            if cur_ver != start_ver or cur_bal < amount:
                return False, cur_bal
            new_bal = cur_bal - amount
            self._balances[account_id] = new_bal
            self._versions[account_id] = cur_ver + 1
            return True, new_bal
