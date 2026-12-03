import os
import httpx


class WebhookClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_WEBHOOK_BASE_URL", "")).rstrip("/")

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_WEBHOOK_BASE_URL", "")).rstrip("/")

    def dispatch_delivery(self, payload: dict, idempotency_key: str) -> tuple[int, dict]:
        base = self._base()
        try:
            resp = httpx.post(
                f"{base}/v1/deliveries",
                json=payload,
                headers={"Idempotency-Key": idempotency_key, "Content-Type": "application/json; charset=utf-8"},
                timeout=5.0,
            )
            if not resp.content:
                return resp.status_code, {}
            try:
                data = resp.json()
                return resp.status_code, data if isinstance(data, dict) else {"value": data}
            except ValueError:
                return resp.status_code, {"raw": resp.text}
        except httpx.HTTPError:
            return 503, {"error": "webhook_unreachable"}
