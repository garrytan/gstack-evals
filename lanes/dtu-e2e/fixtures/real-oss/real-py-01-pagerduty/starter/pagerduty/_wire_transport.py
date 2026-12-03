from __future__ import annotations

import os
from typing import Any

import httpx2

from .errors import Error as PagerDutyError
from .events_api_v2_client import EventsApiV2Client
from .rest_api_v2_client import RestApiV2Client


class UpstreamProtocolError(RuntimeError):
    pass


class PagerDutyWireTransport:
    def __init__(
        self,
        rest_base_url: str | None = None,
        events_base_url: str | None = None,
        api_token: str = "pd-gateway-token",
    ) -> None:
        self.rest_base_url = rest_base_url
        self.events_base_url = events_base_url
        self.api_token = api_token

    def _rest_url(self) -> str:
        return (self.rest_base_url or os.environ.get("DTU_PAGERDUTY_REST_BASE_URL", "")).rstrip("/")

    def _events_url(self) -> str:
        return (self.events_base_url or os.environ.get("DTU_PAGERDUTY_EVENTS_BASE_URL", "")).rstrip("/")

    def _make_rest_client(self) -> RestApiV2Client:
        client = RestApiV2Client(self.api_token, base_url=self._rest_url())
        client.timeout = 5.0
        client.sleep_timer = 0.01
        client.sleep_timer_base = 1
        client.max_http_attempts = 4
        return client

    def _make_events_client(self, routing_key: str) -> EventsApiV2Client:
        client = EventsApiV2Client(routing_key, base_url=self._events_url())
        client.timeout = 5.0
        client.sleep_timer = 0.01
        client.retry[500] = 0
        client.retry[502] = 0
        client.retry[503] = 0
        client.retry[504] = 0
        client.max_http_attempts = 4
        return client

    def fetch_incidents(self, service_id: str) -> tuple[list[dict[str, Any]], int]:
        with self._make_rest_client() as client:
            try:
                resp = client.get("/incidents", params={"service_id": service_id})
            except (PagerDutyError, httpx2.HTTPError) as exc:
                raise UpstreamProtocolError(f"pagerduty REST error: {exc}") from exc
            if resp.status_code >= 400:
                raise UpstreamProtocolError(f"pagerduty REST HTTP {resp.status_code}")
            try:
                data = resp.json()
            except ValueError:
                return [], 1
            items = list(data.get("incidents", [])) if isinstance(data, dict) else []
            return items, 1

    def create_incident(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        with self._make_rest_client() as client:
            try:
                resp = client.post(
                    "/incidents",
                    json={"incident": payload},
                    headers={"Idempotency-Key": idem_key},
                )
            except (PagerDutyError, httpx2.HTTPError) as exc:
                raise UpstreamProtocolError(f"pagerduty REST create failed: {exc}") from exc
            try:
                data = resp.json() if resp.content else {}
            except ValueError:
                data = {"raw": resp.text}
            return resp.status_code, data if isinstance(data, dict) else {"value": data}

    def rollback_incident(self, incident_id: str) -> bool:
        return True

    def enqueue_event(
        self,
        routing_key: str,
        dedup_key: str,
        payload: dict[str, Any],
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        with self._make_events_client(routing_key) as client:
            try:
                resp = client.post(
                    "/v2/enqueue",
                    json={
                        "event_action": "trigger",
                        "dedup_key": dedup_key,
                        "payload": payload,
                    },
                    headers={"Idempotency-Key": idem_key},
                )
            except (PagerDutyError, httpx2.HTTPError) as exc:
                return 503, {"error": str(exc)}
            try:
                data = resp.json()
            except ValueError:
                return 502, {"error": "empty or non-json events response"}
            return resp.status_code, data if isinstance(data, dict) else {"value": data}
