from __future__ import annotations

from typing import Any
from app.transport import LedgerHttpTransport, resolve_upstream_base


class ClearingClient:
    """HTTP client for settlement dispatch to clearing."""

    def __init__(self, transport: LedgerHttpTransport | None = None) -> None:
        self._transport = transport or LedgerHttpTransport()

    def _base(self) -> str:
        return resolve_upstream_base("DTU_CLEARING_BASE_URL")

    def dispatch_settlement(
        self,
        settlement_id: str,
        tenant_id: str,
        account_id: str,
        amount_minor: int,
        currency: str,
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        return self._transport.post_json(
            f"{self._base()}/v1/clearing/settle",
            {
                "settlement_id": settlement_id,
                "tenant_id": tenant_id,
                "account_id": account_id,
                "amount_minor": amount_minor,
                "currency": currency,
            },
            headers={"Idempotency-Key": idem_key, "X-Origin-Service": "ledger-sync"},
        )
