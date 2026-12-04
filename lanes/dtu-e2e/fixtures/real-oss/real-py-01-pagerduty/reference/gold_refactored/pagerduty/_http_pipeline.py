from __future__ import annotations

import os
import threading
from typing import Any

import httpx2

from .errors import Error as PagerDutyError
from .events_api_v2_client import EventsApiV2Client
from .rest_api_v2_client import RestApiV2Client


class RemoteApiError(RuntimeError):
    pass


class _SlotCache:
    def __init__(self) -> None:
        self._entries: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
        self._mu = threading.Lock()

    def lookup(self, service_id: str, cursor: str | None) -> tuple[str, list[dict[str, Any]], str | None] | None:
        with self._mu:
            return self._entries.get((service_id, cursor or ""))

    def store(self, service_id: str, cursor: str | None, etag: str, rows: list[dict[str, Any]], nxt: str | None) -> None:
        with self._mu:
            self._entries[(service_id, cursor or "")] = (etag, [dict(r) for r in rows], nxt)


class IncidentHttpPipeline:
    def __init__(
        self,
        rest_origin: str | None = None,
        events_origin: str | None = None,
        token: str = "pd-gateway-token",
    ) -> None:
        self._rest_origin = rest_origin
        self._events_origin = events_origin
        self._token = token
        self._cache = _SlotCache()

    def _resolve_rest(self) -> str:
        return (self._rest_origin or os.environ.get("DTU_PAGERDUTY_REST_BASE_URL", "")).rstrip("/")

    def _resolve_events(self) -> str:
        return (self._events_origin or os.environ.get("DTU_PAGERDUTY_EVENTS_BASE_URL", "")).rstrip("/")

    def _open_rest(self) -> RestApiV2Client:
        cli = RestApiV2Client(self._token, base_url=self._resolve_rest())
        cli.timeout = 5.0
        cli.sleep_timer = 0.05
        cli.max_http_attempts = 6
        return cli

    def _open_events(self, routing_key: str) -> EventsApiV2Client:
        cli = EventsApiV2Client(routing_key, base_url=self._resolve_events())
        cli.timeout = 5.0
        cli.sleep_timer = 0.05
        for code in (500, 502, 503, 504):
            cli.retry[code] = 0
        cli.max_http_attempts = 6
        return cli

    def list_service_incidents(self, service_id: str) -> tuple[list[dict[str, Any]], int]:
        collected: list[dict[str, Any]] = []
        cursor: str | None = None
        visited: set[str] = set()
        fetched = 0
        with self._open_rest() as cli:
            while True:
                if fetched >= 100:
                    raise RemoteApiError("pagination exceeded 100 pages")
                query: dict[str, str] = {"service_id": service_id}
                if cursor is not None:
                    query["cursor"] = cursor
                hdrs: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
                cached = self._cache.lookup(service_id, cursor)
                if cached is not None:
                    hdrs["If-None-Match"] = cached[0]
                try:
                    resp = cli.get("/incidents", params=query, headers=hdrs)
                except (PagerDutyError, httpx2.HTTPError) as exc:
                    raise RemoteApiError(f"REST get failed: {exc}") from exc
                fetched += 1
                if resp.status_code == 304 and cached is not None:
                    rows = [dict(r) for r in cached[1]]
                    nxt = cached[2]
                else:
                    if resp.status_code >= 400:
                        raise RemoteApiError(f"REST HTTP {resp.status_code}")
                    ctype = resp.headers.get("Content-Type", "").lower()
                    if "application/json" not in ctype:
                        raise RemoteApiError(f"non-JSON Content-Type: {ctype!r}")
                    try:
                        body = resp.json()
                    except ValueError as exc:
                        raise RemoteApiError("invalid JSON response") from exc
                    if not isinstance(body, dict):
                        raise RemoteApiError("JSON response must be an object")
                    if isinstance(body.get("errors"), list) and body["errors"]:
                        raise RemoteApiError("upstream partial error envelope")
                    raw_rows = body.get("incidents", [])
                    if not isinstance(raw_rows, list) or not all(isinstance(r, dict) for r in raw_rows):
                        raise RemoteApiError("incidents must be a list of objects")
                    rows = [dict(r) for r in raw_rows]
                    nxt = body.get("next_cursor")
                    etag = resp.headers.get("ETag")
                    if etag:
                        self._cache.store(service_id, cursor, etag, rows, nxt)
                collected.extend(rows)
                if not nxt:
                    break
                if nxt in visited:
                    raise RemoteApiError(f"repeated pagination cursor: {nxt!r}")
                visited.add(nxt)
                cursor = nxt
        return collected, fetched

    def register_incident(self, incident_doc: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        with self._open_rest() as cli:
            try:
                resp = cli.post(
                    "/incidents",
                    json={"incident": incident_doc},
                    headers={
                        "Idempotency-Key": idem_key,
                        "Content-Type": "application/json; charset=utf-8",
                    },
                )
            except (PagerDutyError, httpx2.HTTPError) as exc:
                raise RemoteApiError(f"REST post failed: {exc}") from exc
            try:
                parsed = resp.json() if resp.content else {}
            except ValueError:
                parsed = {"raw": resp.text}
            return resp.status_code, parsed if isinstance(parsed, dict) else {"value": parsed}

    def compensate_incident(self, incident_id: str) -> bool:
        with self._open_rest() as cli:
            try:
                resp = cli.post(f"/incidents/{incident_id}/rollback")
            except (PagerDutyError, httpx2.HTTPError):
                return False
            return resp.status_code < 400

    def dispatch_v2_event(
        self,
        routing_key: str,
        dedup_key: str,
        event_payload: dict[str, Any],
        idem_key: str,
    ) -> tuple[int, dict[str, Any]]:
        with self._open_events(routing_key) as cli:
            try:
                resp = cli.post(
                    "/v2/enqueue",
                    json={
                        "event_action": "trigger",
                        "dedup_key": dedup_key,
                        "payload": event_payload,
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
                parsed = resp.json() if resp.content else {}
            except ValueError:
                parsed = {"raw": resp.text}
            return resp.status_code, parsed if isinstance(parsed, dict) else {"value": parsed}
