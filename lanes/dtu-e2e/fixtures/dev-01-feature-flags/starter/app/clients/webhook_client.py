from __future__ import annotations

from typing import Any
from app.transport import HttpUpstreamTransport, resolve_service_url


class WebhookClient:
    def __init__(
        self,
        base_url: str | None = None,
        transport: HttpUpstreamTransport | None = None,
    ) -> None:
        self.base_url = (base_url or "").rstrip("/")
        self.transport = transport or HttpUpstreamTransport()

    def _base(self) -> str:
        return resolve_service_url("DTU_WEBHOOK_BASE_URL", self.base_url or None)

    def dispatch_delivery(self, payload: dict[str, Any], idempotency_key: str) -> tuple[int, dict[str, Any]]:
        base = self._base()
        return self.transport.post_json(
            f"{base}/v1/deliveries",
            payload=payload,
            headers={"Idempotency-Key": idempotency_key, "X-Origin-Service": "feature-flags"},
        )
