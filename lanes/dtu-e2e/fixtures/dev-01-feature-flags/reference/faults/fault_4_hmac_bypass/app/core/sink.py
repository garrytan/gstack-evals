import os
import httpx


class NotificationDispatchSink:
    def _endpoint(self) -> str:
        return os.environ.get("DTU_WEBHOOK_BASE_URL", "").rstrip("/")

    def send_event(self, payload: dict, idem_key: str) -> tuple[int, dict]:
        try:
            resp = httpx.post(
                f"{self._endpoint()}/v1/deliveries",
                json=payload,
                headers={"Idempotency-Key": idem_key, "Content-Type": "application/json; charset=utf-8"},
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
            return 503, {"error": "sink_unreachable"}
