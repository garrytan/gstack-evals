from __future__ import annotations

import os
import time
from typing import Any
import httpx


class _AltBank:
    def __init__(self) -> None:
        self._etag_cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}

    def _base(self) -> str:
        url = os.environ.get("DTU_BANKFEED_BASE_URL", "")
        if not url:
            raise RuntimeError("DTU_BANKFEED_BASE_URL not configured")
        return url.rstrip("/")

    def fetch_transactions(self, account_id: str) -> tuple[list[dict[str, Any]], int]:
        items: list[dict[str, Any]] = []
        cursor: str | None = None
        seen_cursors: set[str] = set()
        pages = 0
        max_pages = 100
        with httpx.Client(timeout=5.0) as client:
            while True:
                if pages >= max_pages:
                    raise RuntimeError("bankfeed pagination page limit exceeded")
                params: dict[str, str] = {"account_id": account_id}
                if cursor is not None:
                    params["cursor"] = cursor
                slot = (account_id, cursor or "")
                cached = self._etag_cache.get(slot)
                headers: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
                if cached is not None:
                    headers["If-None-Match"] = cached[0]

                resp: httpx.Response | None = None
                for _ in range(5):
                    resp = client.get(f"{self._base()}/v1/transactions", params=params, headers=headers)
                    if resp.status_code == 429:
                        ra = resp.headers.get("retry-after", "0")
                        try:
                            delay = min(float(ra), 0.15)
                        except ValueError:
                            delay = 0.01
                        time.sleep(max(0.005, delay))
                        continue
                    break
                assert resp is not None
                pages += 1
                if resp.status_code == 304 and cached is not None:
                    items.extend(cached[1])
                    next_cursor = cached[2]
                    if not next_cursor:
                        break
                    if next_cursor in seen_cursors:
                        raise RuntimeError(f"bankfeed repeated pagination cursor: {next_cursor!r}")
                    seen_cursors.add(next_cursor)
                    cursor = next_cursor
                    continue
                if resp.status_code >= 400:
                    raise RuntimeError(f"bankfeed upstream error: HTTP {resp.status_code}")
                data = resp.json()
                raw_items = data.get("items") if isinstance(data.get("items"), list) else []
                page_items: list[dict[str, Any]] = []
                for it in raw_items:
                    money = it.get("money") if isinstance(it.get("money"), dict) else {}
                    minor = money.get("minor_units", it.get("amount_cents", 0))
                    currency = money.get("currency", it.get("currency", "USD"))
                    norm = {
                        "tx_id": it.get("tx_id"),
                        "account_id": it.get("account_id", account_id),
                        "minor_units": int(minor),
                        "currency": str(currency),
                    }
                    if "memo" in it:
                        norm["memo"] = it["memo"]
                    page_items.append(norm)
                next_cursor = data.get("next_cursor") if isinstance(data.get("next_cursor"), str) and data.get("next_cursor") else None
                etag = resp.headers.get("etag")
                if etag:
                    self._etag_cache[slot] = (etag, page_items, next_cursor)
                items.extend(page_items)
                if not next_cursor:
                    break
                if next_cursor in seen_cursors:
                    raise RuntimeError(f"bankfeed repeated pagination cursor: {next_cursor!r}")
                seen_cursors.add(next_cursor)
                cursor = next_cursor
        return items, pages

    def place_hold(
        self,
        settlement_id: str,
        tenant_id: str,
        account_id: str,
        amount_minor: int,
        currency: str,
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        with httpx.Client(timeout=5.0) as client:
            r = client.post(
                f"{self._base()}/v1/holds",
                headers={"Idempotency-Key": idem_key, "X-Tenant-Id": tenant_id},
                json={
                    "settlement_id": settlement_id,
                    "tenant_id": tenant_id,
                    "account_id": account_id,
                    "money": {"minor_units": amount_minor, "currency": currency},
                },
            )
            try:
                body = r.json()
            except Exception:
                body = {}
            return r.status_code, body

    def void_hold(self, settlement_id: str) -> None:
        with httpx.Client(timeout=5.0) as client:
            client.post(f"{self._base()}/v1/holds/{settlement_id}/void", json={"settlement_id": settlement_id})


import os
from typing import Any
import httpx


class _AltClear:
    def _base(self) -> str:
        url = os.environ.get("DTU_CLEARING_BASE_URL", "")
        if not url:
            raise RuntimeError("DTU_CLEARING_BASE_URL not configured")
        return url.rstrip("/")

    def dispatch_settlement(
        self,
        settlement_id: str,
        tenant_id: str,
        account_id: str,
        amount_minor: int,
        currency: str,
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        with httpx.Client(timeout=5.0) as client:
            r = client.post(
                f"{self._base()}/v1/clearing/settle",
                headers={"Idempotency-Key": idem_key, "X-Tenant-Id": tenant_id},
                json={
                    "settlement_id": settlement_id,
                    "tenant_id": tenant_id,
                    "account_id": account_id,
                    "money": {"minor_units": amount_minor, "currency": currency},
                },
            )
            try:
                body = r.json()
            except Exception:
                body = {}
            return r.status_code, body


import threading
from typing import Any
from app.domain import (
    BalanceLedger,
    authorize_account_access,
    check_json_depth,
    normalize_account_id,
    prorate_minor_units,
    redact_ledger_audit,
    validate_settlement_transition,
)


class AltLedgerEngine:
    def __init__(self) -> None:
        self.bankfeed = _AltBank()
        self.clearing = _AltClear()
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
