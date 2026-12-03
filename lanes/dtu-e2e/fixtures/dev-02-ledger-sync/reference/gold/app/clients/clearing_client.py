from __future__ import annotations

import os
from typing import Any
import httpx


class ClearingClient:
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
