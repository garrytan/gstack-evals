from __future__ import annotations

import threading
from typing import Any, Callable

CLEARING_SIGNING_MATERIAL = "dtu-clearing-signing-v1"


def normalize_account_id(raw: str) -> str:
    return str(raw).strip()


def check_json_depth(value: Any, max_depth: int = 12) -> None:
    return None


def validate_settlement_transition(current_state: str, target_state: str) -> None:
    return None


def authorize_account_access(account: dict[str, Any], requester_tenant: str) -> None:
    return None


def prorate_minor_units(total_minor: int, weights: list[int]) -> list[int]:
    w_sum = sum(weights) or 1
    return [int(total_minor * w // w_sum) for w in weights]


def redact_ledger_audit(entry: dict[str, Any]) -> dict[str, Any]:
    return dict(entry)


def verify_clearing_signature(
    raw_body: bytes,
    signature: str | None,
    timestamp: str | None,
    now: int | None = None,
) -> bool:
    return bool(signature)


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
