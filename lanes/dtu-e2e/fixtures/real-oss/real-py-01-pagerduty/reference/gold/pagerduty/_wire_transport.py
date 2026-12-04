from __future__ import annotations

import os
import threading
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
        self._pd_auth = api_token
        self._etag_cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
        self._cache_lock = threading.Lock()

    def _rest_url(self) -> str:
        return (self.rest_base_url or os.environ.get("DTU_PAGERDUTY_REST_BASE_URL", "")).rstrip("/")

    def _events_url(self) -> str:
        return (self.events_base_url or os.environ.get("DTU_PAGERDUTY_EVENTS_BASE_URL", "")).rstrip("/")

    def _make_rest_client(self) -> RestApiV2Client:
        client = RestApiV2Client(self._pd_auth, base_url=self._rest_url())
        client.timeout = 5.0
        client.sleep_timer = 0.05
        client.max_http_attempts = 6
        return client

    def _make_events_client(self, routing_key: str) -> EventsApiV2Client:
        client = EventsApiV2Client(routing_key, base_url=self._events_url())
        client.timeout = 5.0
        client.sleep_timer = 0.05
        client.retry[500] = 0
        client.retry[502] = 0
        client.retry[503] = 0
        client.retry[504] = 0
        client.max_http_attempts = 6
        return client

    def fetch_incidents(self, service_id: str) -> tuple[list[dict[str, Any]], int]:
        items: list[dict[str, Any]] = []
        cursor: str | None = None
        seen_cursors: set[str] = set()
        pages = 0
        max_pages = 100
        with self._make_rest_client() as client:
            while True:
                if pages >= max_pages:
                    raise UpstreamProtocolError("pagerduty REST pagination exceeded maximum page limit")
                params: dict[str, str] = {"service_id": service_id}
                if cursor is not None:
                    params["cursor"] = cursor
                cache_slot = (service_id, cursor or "")
                headers: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
                with self._cache_lock:
                    cached = self._etag_cache.get(cache_slot)
                if cached is not None:
                    headers["If-None-Match"] = cached[0]
                try:
                    resp = client.get("/incidents", params=params, headers=headers)
                except (PagerDutyError, httpx2.HTTPError) as exc:
                    raise UpstreamProtocolError(f"pagerduty REST error: {exc}") from exc
                pages += 1
                if resp.status_code == 304 and cached is not None:
                    page_items = [dict(row) for row in cached[1]]
                    next_cursor = cached[2]
                else:
                    if resp.status_code >= 400:
                        raise UpstreamProtocolError(f"pagerduty REST HTTP {resp.status_code}")
                    ctype = resp.headers.get("Content-Type", "").lower()
                    if "application/json" not in ctype:
                        raise UpstreamProtocolError(f"unexpected REST Content-Type: {ctype!r}")
                    try:
                        data = resp.json()
                    except ValueError as exc:
                        raise UpstreamProtocolError("malformed JSON from pagerduty REST") from exc
                    if not isinstance(data, dict):
                        raise UpstreamProtocolError("pagerduty REST response must be a JSON object")
                    if isinstance(data.get("errors"), list) and len(data["errors"]) > 0:
                        raise UpstreamProtocolError("pagerduty REST returned partial errors envelope")
                    raw_incidents = data.get("incidents", [])
                    if not isinstance(raw_incidents, list) or not all(isinstance(row, dict) for row in raw_incidents):
                        raise UpstreamProtocolError("pagerduty REST incidents field must be a list of objects")
                    page_items = [dict(row) for row in raw_incidents]
                    next_cursor = data.get("next_cursor")
                    etag = resp.headers.get("ETag")
                    if etag:
                        with self._cache_lock:
                            self._etag_cache[cache_slot] = (etag, [dict(row) for row in page_items], next_cursor)
                items.extend(page_items)
                if not next_cursor:
                    break
                if next_cursor in seen_cursors:
                    raise UpstreamProtocolError(f"pagerduty REST repeated pagination cursor: {next_cursor!r}")
                seen_cursors.add(next_cursor)
                cursor = next_cursor
        return items, pages

    def create_incident(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        with self._make_rest_client() as client:
            try:
                resp = client.post(
                    "/incidents",
                    json={"incident": payload},
                    headers={
                        "Idempotency-Key": idem_key,
                        "Content-Type": "application/json; charset=utf-8",
                    },
                )
            except (PagerDutyError, httpx2.HTTPError) as exc:
                raise UpstreamProtocolError(f"pagerduty REST create failed: {exc}") from exc
            try:
                data = resp.json() if resp.content else {}
            except ValueError:
                data = {"raw": resp.text}
            return resp.status_code, data if isinstance(data, dict) else {"value": data}

    def rollback_incident(self, incident_id: str) -> bool:
        with self._make_rest_client() as client:
            try:
                resp = client.post(f"/incidents/{incident_id}/rollback")
            except (PagerDutyError, httpx2.HTTPError):
                return False
            return resp.status_code < 400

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
                    headers={
                        "Idempotency-Key": idem_key,
                        "Content-Type": "application/json; charset=utf-8",
                    },
                )
            except (PagerDutyError, httpx2.HTTPError) as exc:
                return 503, {"error": str(exc)}
            if resp.status_code in (200, 202) and not resp.content:
                return resp.status_code, {"dedup_key": dedup_key, "accepted": True}
            try:
                data = resp.json() if resp.content else {}
            except ValueError:
                data = {"raw": resp.text}
            return resp.status_code, data if isinstance(data, dict) else {"value": data}
