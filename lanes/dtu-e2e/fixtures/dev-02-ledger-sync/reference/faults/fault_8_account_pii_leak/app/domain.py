from __future__ import annotations

import hashlib
import hmac
import re
import threading
import time
import unicodedata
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
_HEX64_RE = re.compile(r"^sha256=[0-9a-f]{64}$")
_SENSITIVE_KEY_RE = re.compile(
    r"(iban|routing.?secret|secret|token|password|passwd|api.?key|account.?number|authorization|cookie)",
    re.I,
)
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]+", re.I)
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
_QUERY_SECRET_RE = re.compile(r"([?&](?:token|api_key|secret|access_token)=)[^&\s]+", re.I)


def normalize_account_id(raw: str) -> str:
    if not isinstance(raw, str) or not raw:
        raise ValueError("account_id must be a non-empty string")
    if any(ch in raw for ch in ("\x00", "/", "\\", "%")):
        raise ValueError(f"invalid account_id: {raw!r}")
    for ch in raw:
        if unicodedata.category(ch) in ("Cc", "Cf", "Cs"):
            raise ValueError(f"control/invisible character in account_id: {raw!r}")
    norm = unicodedata.normalize("NFKC", raw).strip().lower()
    if ".." in norm or "/" in norm or "\\" in norm or not _ACCOUNT_RE.match(norm):
        raise ValueError(f"invalid account_id: {raw!r}")
    return norm


def check_json_depth(value: Any, max_depth: int = 12) -> None:
    seen: set[int] = set()

    def _walk(node: Any, depth: int) -> None:
        if depth > max_depth:
            raise ValueError("JSON depth exceeds maximum allowed")
        if isinstance(node, (dict, list)):
            oid = id(node)
            if oid in seen:
                raise ValueError("circular reference in JSON payload")
            seen.add(oid)
            try:
                if isinstance(node, dict):
                    for v in node.values():
                        _walk(v, depth + 1)
                else:
                    for v in node:
                        _walk(v, depth + 1)
            finally:
                seen.remove(oid)

    _walk(value, 0)


def validate_settlement_transition(current_state: str, target_state: str) -> None:
    allowed = _ALLOWED_TRANSITIONS.get(current_state)
    if allowed is None or target_state not in allowed:
        raise ValueError(f"forbidden settlement transition: {current_state} -> {target_state}")


def authorize_account_access(account: dict[str, Any], requester_tenant: str) -> None:
    if (
        not isinstance(requester_tenant, str)
        or not requester_tenant
        or requester_tenant != requester_tenant.strip()
    ):
        raise PermissionError("invalid requester tenant")
    owner = account.get("tenant_id") if isinstance(account, dict) else None
    if not isinstance(owner, str) or owner != requester_tenant:
        raise PermissionError("cross-tenant account access forbidden")


def prorate_minor_units(total_minor: int, weights: list[int]) -> list[int]:
    if isinstance(total_minor, bool) or not isinstance(total_minor, int) or total_minor < 0:
        raise ValueError("total_minor must be a non-negative integer")
    if not weights or any((isinstance(w, bool) or not isinstance(w, int) or w <= 0) for w in weights):
        raise ValueError("weights must be a non-empty list of positive integers")
    weight_sum = sum(weights)
    exact = [Decimal(total_minor) * Decimal(w) / Decimal(weight_sum) for w in weights]
    rounded = [int(x.quantize(Decimal("1"), rounding=ROUND_HALF_EVEN)) for x in exact]
    diff = total_minor - sum(rounded)
    if diff != 0:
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
    def _clean_str(text: str) -> str:
        s = _EMAIL_RE.sub("[REDACTED_EMAIL]", text)
        s = _BEARER_RE.sub("Bearer [REDACTED]", s)
        s = _JWT_RE.sub("[REDACTED_JWT]", s)
        s = _QUERY_SECRET_RE.sub(r"\1[REDACTED]", s)
        return s

    def _clean(val: Any) -> Any:
        if isinstance(val, str):
            return _clean_str(val)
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
    if not isinstance(raw_body, (bytes, bytearray)) or not isinstance(signature, str) or not isinstance(timestamp, str):
        return False
    if not _HEX64_RE.match(signature) or not timestamp.strip().lstrip("-").isdigit():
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
        f"{ts}.".encode("utf-8") + bytes(raw_body),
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
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0 or start_bal < amount:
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
