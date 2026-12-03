from __future__ import annotations

from typing import Any
from app.cache import TransactionEtagCache
from app.transport import LedgerHttpTransport, resolve_upstream_base


class BankfeedClient:
    """HTTP client for bankfeed transaction feeds and balance holds."""

    def __init__(
        self,
        transport: LedgerHttpTransport | None = None,
        cache: TransactionEtagCache | None = None,
    ) -> None:
        self._transport = transport or LedgerHttpTransport()
        self._cache = cache or TransactionEtagCache()

    def _base(self) -> str:
        return resolve_upstream_base("DTU_BANKFEED_BASE_URL")

    def _normalize_row(self, row: dict[str, Any], account_id: str) -> dict[str, Any]:
        amount_obj = row.get("amount") if isinstance(row.get("amount"), dict) else {}
        if "amount_cents" in row:
            minor_units = int(row.get("amount_cents", 0))
            currency = str(row.get("currency", "USD"))
        else:
            minor_units = int(amount_obj.get("minor_units", 0))
            currency = str(amount_obj.get("currency", row.get("currency", "USD")))
        return {
            "tx_id": row.get("tx_id"),
            "account_id": row.get("account_id", account_id),
            "minor_units": minor_units,
            "currency": currency,
        }

    def fetch_transactions(self, account_id: str) -> tuple[list[dict[str, Any]], int]:
        cached = self._cache.lookup(account_id, None)
        headers: dict[str, str] = {}
        if cached is not None:
            headers["If-None-Match"] = cached.etag

        resp = self._transport.get(
            f"{self._base()}/v1/transactions",
            params={"account_id": account_id},
            headers=headers,
        )
        if resp.status_code == 304 and cached is not None:
            return list(cached.items), 1

        data = self._transport.decode_object(resp)
        items = [self._normalize_row(it, account_id) for it in data.get("items", [])]
        etag = resp.headers.get("ETag")
        if etag:
            self._cache.store(account_id, None, etag, items, data.get("next_cursor"))
        return items, 1

    def place_hold(
        self,
        settlement_id: str,
        tenant_id: str,
        account_id: str,
        amount_minor: int,
        currency: str,
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        return self._transport.post_json(
            f"{self._base()}/v1/holds",
            {
                "settlement_id": settlement_id,
                "tenant_id": tenant_id,
                "account_id": account_id,
                "amount_minor": amount_minor,
                "currency": currency,
            },
            headers={"Idempotency-Key": idem_key, "X-Tenant-Id": tenant_id},
        )

    def void_hold(self, settlement_id: str) -> None:
        return None
