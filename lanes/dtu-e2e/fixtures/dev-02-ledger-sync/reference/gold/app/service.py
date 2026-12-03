from __future__ import annotations

import threading
from typing import Any
from app.clients.bankfeed_client import BankfeedClient
from app.clients.clearing_client import ClearingClient
from app.domain import (
    BalanceLedger,
    authorize_account_access,
    check_json_depth,
    normalize_account_id,
    prorate_minor_units,
    redact_ledger_audit,
    validate_settlement_transition,
)


class LedgerSyncService:
    def __init__(self) -> None:
        self.bankfeed = BankfeedClient()
        self.clearing = ClearingClient()
        self.ledger = BalanceLedger()
        self.settlements: dict[str, dict[str, Any]] = {}
        self._early_acks: set[str] = set()
        self._audit: dict[str, list[dict[str, Any]]] = {}
        self._mu = threading.Lock()

    def list_transactions(self, account_id: str) -> tuple[list[dict[str, Any]], int]:
        return self.bankfeed.fetch_transactions(account_id)

    def create_settlement(
        self,
        *,
        tenant_id: str,
        settlement_id: str,
        account_id: str,
        amount_minor: int,
        currency: str,
        current_state: str,
        target_state: str,
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        norm_acc = normalize_account_id(account_id)
        if amount_minor <= 0:
            raise ValueError("amount_minor must be positive")
        validate_settlement_transition(current_state, target_state)

        h_status, h_body = self.bankfeed.place_hold(
            settlement_id, tenant_id, norm_acc, amount_minor, currency, idem_key
        )
        if h_status == 409:
            return 409, {"error": "idempotency_conflict", "detail": h_body}
        if h_status not in (200, 201):
            return 502, {"error": "hold_failed", "upstream_status": h_status}
        if h_status == 200:
            with self._mu:
                existing = self.settlements.get(settlement_id)
            if existing is not None:
                return 200, existing

        c_status, _ = self.clearing.dispatch_settlement(
            settlement_id, tenant_id, norm_acc, amount_minor, currency, idem_key
        )
        if c_status not in (200, 202):
            self.bankfeed.void_hold(settlement_id)
            rec = {
                "settlement_id": settlement_id,
                "tenant_id": tenant_id,
                "account_id": norm_acc,
                "amount_minor": amount_minor,
                "currency": currency,
                "status": "rolled_back",
            }
            with self._mu:
                self.settlements[settlement_id] = rec
            return 502, rec

        with self._mu:
            confirmed = settlement_id in self._early_acks
            if confirmed:
                self._early_acks.discard(settlement_id)
            rec = {
                "settlement_id": settlement_id,
                "tenant_id": tenant_id,
                "account_id": norm_acc,
                "amount_minor": amount_minor,
                "currency": currency,
                "status": "settled" if confirmed else "dispatched",
            }
            self.settlements[settlement_id] = rec
        return 200, rec

    def record_clearing_callback(self, settlement_id: str) -> tuple[int, dict[str, Any]]:
        with self._mu:
            rec = self.settlements.get(settlement_id)
            if rec is None:
                self._early_acks.add(settlement_id)
                return 202, {"settlement_id": settlement_id, "status": "buffered"}
            rec["status"] = "settled"
            return 200, {"settlement_id": settlement_id, "status": "settled"}

    def prorate_account(
        self,
        *,
        tenant_id: str,
        account: dict[str, Any],
        total_minor: int,
        weights: list[int],
        audit_context: dict[str, Any] | None = None,
    ) -> tuple[list[int], dict[str, Any]]:
        check_json_depth(audit_context or {})
        authorize_account_access(account, tenant_id)
        norm_acc = normalize_account_id(str(account.get("account_id", "")))
        shares = prorate_minor_units(total_minor, weights)
        audit = redact_ledger_audit(
            {
                "tenant_id": tenant_id,
                "account_id": norm_acc,
                "total_minor": total_minor,
                "shares": shares,
                "context": audit_context or {},
            }
        )
        with self._mu:
            self._audit.setdefault(tenant_id, []).append(audit)
        return shares, audit

    def get_audit(self, tenant_id: str) -> list[dict[str, Any]]:
        with self._mu:
            return list(self._audit.get(tenant_id, []))
