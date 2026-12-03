from __future__ import annotations

import os
import time
from typing import Any
import httpx


class BankfeedClient:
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
