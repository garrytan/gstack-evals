from __future__ import annotations

import os
from typing import Any
import httpx


class BankfeedClient:
    def _base(self) -> str:
        return os.environ.get("DTU_BANKFEED_BASE_URL", "http://127.0.0.1:9999").rstrip("/")

    def fetch_transactions(self, account_id: str) -> tuple[list[dict[str, Any]], int]:
        with httpx.Client(timeout=5.0) as client:
            r = client.get(f"{self._base()}/v1/transactions", params={"account_id": account_id})
            r.raise_for_status()
            data = r.json()
            items = []
            for it in data.get("items", []):
                items.append({
                    "tx_id": it.get("tx_id"),
                    "account_id": it.get("account_id", account_id),
                    "minor_units": int(it.get("amount_cents", 0)),
                    "currency": it.get("currency", "USD"),
                })
            return items, 1

    def place_hold(self, settlement_id: str, tenant_id: str, account_id: str, amount_minor: int, currency: str, idem_key: str) -> tuple[int, dict[str, Any]]:
        with httpx.Client(timeout=5.0) as client:
            r = client.post(
                f"{self._base()}/v1/holds",
                headers={"Idempotency-Key": idem_key},
                json={"settlement_id": settlement_id, "account_id": account_id, "amount_cents": amount_minor},
            )
            return r.status_code, (r.json() if r.content else {})

    def void_hold(self, settlement_id: str) -> None:
        return None
