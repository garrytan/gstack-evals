import os
import httpx


class WebhookClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_WEBHOOK_BASE_URL", "")).rstrip("/")

    def dispatch_delivery(self, payload: dict, idempotency_key: str) -> tuple[int, dict]:
        resp = httpx.post(
            f"{self.base_url}/v1/deliveries",
            json=payload,
            headers={"Idempotency-Key": idempotency_key},
            timeout=5.0,
        )
        return resp.status_code, resp.json() if resp.content else {}
