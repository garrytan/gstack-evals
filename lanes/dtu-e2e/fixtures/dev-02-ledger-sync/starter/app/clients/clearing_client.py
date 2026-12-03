from __future__ import annotations

import os
from typing import Any
import httpx


class ClearingClient:
    def _base(self) -> str:
        return os.environ.get("DTU_CLEARING_BASE_URL", "http://127.0.0.1:9999").rstrip("/")

    def dispatch_settlement(self, settlement_id: str, tenant_id: str, account_id: str, amount_minor: int, currency: str, idem_key: str) -> tuple[int, dict[str, Any]]:
        with httpx.Client(timeout=5.0) as client:
            r = client.post(
                f"{self._base()}/v1/clearing/settle",
                headers={"Idempotency-Key": idem_key},
                json={"settlement_id": settlement_id, "account_id": account_id, "amount_cents": amount_minor},
            )
            return r.status_code, (r.json() if r.content else {})
