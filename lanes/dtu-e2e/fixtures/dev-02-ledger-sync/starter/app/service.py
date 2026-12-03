from __future__ import annotations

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
from app.store import LedgerStateStore


class LedgerSyncService:
    """Coordinates transaction reads, holds, clearing dispatch, and proration."""

    def __init__(
        self,
        bankfeed: BankfeedClient | None = None,
        clearing: ClearingClient | None = None,
        ledger: BalanceLedger | None = None,
        store: LedgerStateStore | None = None,
    ) -> None:
        self.bankfeed = bankfeed or BankfeedClient()
        self.clearing = clearing or ClearingClient()
        self.ledger = ledger or BalanceLedger()
        self.store = store or LedgerStateStore()
        self.settlements = self.store.settlements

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
        validate_settlement_transition(current_state, target_state)

        hold_status, _ = self.bankfeed.place_hold(
            settlement_id, tenant_id, norm_acc, amount_minor, currency, idem_key
        )
        if hold_status >= 500:
            return 502, {"error": "hold_failed", "upstream_status": hold_status}

        clr_status, _ = self.clearing.dispatch_settlement(
            settlement_id, tenant_id, norm_acc, amount_minor, currency, idem_key
        )
        if clr_status != 200:
            return 502, {
                "settlement_id": settlement_id,
                "tenant_id": tenant_id,
                "account_id": norm_acc,
                "status": "failed",
            }

        rec = {
            "settlement_id": settlement_id,
            "tenant_id": tenant_id,
            "account_id": norm_acc,
            "amount_minor": amount_minor,
            "currency": currency,
            "status": "dispatched",
        }
        self.store.save_settlement(rec)
        return 200, rec

    def record_clearing_callback(self, settlement_id: str) -> tuple[int, dict[str, Any]]:
        rec = self.store.mark_settled(settlement_id)
        if rec is None:
            return 404, {"error": "not_found"}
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
        shares = prorate_minor_units(total_minor, weights)
        audit = redact_ledger_audit(
            {"tenant_id": tenant_id, "shares": shares, "context": audit_context or {}}
        )
        self.store.append_audit(tenant_id, audit)
        return shares, audit

    def get_audit(self, tenant_id: str) -> list[dict[str, Any]]:
        return self.store.list_audit(tenant_id)
