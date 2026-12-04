from __future__ import annotations

import os
import threading
import urllib.parse
from typing import Any, Union

import httpx

from replicate.client import Client
from replicate.pagination import Page, paginate
from replicate.prediction import Prediction


class AdapterProtocolError(RuntimeError):
    pass


class ReplicateHttpAdapter:
    def __init__(self, endpoint: str | None = None, token: str = "replicate-adapter-token") -> None:
        self._endpoint = (endpoint or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")
        self._token = token
        self._cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
        self._mu = threading.Lock()

    def _url(self) -> str:
        return (self._endpoint or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")

    def _new_client(self) -> Client:
        return Client(api_token=self._token, base_url=self._url())

    def fetch_workspace_predictions(self, workspace_id: str) -> tuple[list[dict[str, Any]], int]:
        sdk = self._new_client()
        collected: list[dict[str, Any]] = []
        page_count = 0

        def _load(cursor: Union[str, "ellipsis", None]) -> Page[Prediction]:  # noqa: F821
            nonlocal page_count
            query: dict[str, str] = {"workspace_id": workspace_id}
            cursor_slot = ""
            if cursor is not ... and cursor is not None:
                cur_str = str(cursor)
                if cur_str.startswith(("http://", "https://", "/v1/")):
                    parsed_next = urllib.parse.urlparse(cur_str)
                    extracted = urllib.parse.parse_qs(parsed_next.query).get("cursor", [""])[0]
                    cursor_slot = extracted or cur_str
                else:
                    cursor_slot = cur_str
                query["cursor"] = cursor_slot

            slot_pair = (workspace_id, cursor_slot)
            hdrs: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
            with self._mu:
                hit = self._cache.get(slot_pair)
            if hit is not None:
                hdrs["If-None-Match"] = hit[0]

            resp = sdk._client.get("/v1/predictions", params=query, headers=hdrs)
            page_count += 1

            if resp.status_code == 304 and hit is not None:
                rows, nxt = list(hit[1]), hit[2]
            else:
                if resp.status_code >= 400:
                    raise AdapterProtocolError(f"upstream status {resp.status_code}")
                ct = resp.headers.get("Content-Type", "").lower()
                if "application/json" not in ct:
                    raise AdapterProtocolError(f"non-JSON content-type: {ct!r}")
                try:
                    body = resp.json()
                except ValueError as exc:
                    raise AdapterProtocolError("invalid JSON payload") from exc
                if not isinstance(body, dict):
                    raise AdapterProtocolError("expected JSON object envelope")
                if isinstance(body.get("errors"), list) and body["errors"]:
                    raise AdapterProtocolError("partial shard errors in upstream response")
                raw_rows = body.get("results", [])
                if not isinstance(raw_rows, list) or not all(isinstance(r, dict) for r in raw_rows):
                    raise AdapterProtocolError("upstream results must be a JSON array of objects")
                rows = [dict(r) for r in raw_rows]
                nxt = body.get("next")
                if nxt is not None and not isinstance(nxt, str):
                    raise AdapterProtocolError("invalid pagination cursor")
                if etag := resp.headers.get("ETag"):
                    with self._mu:
                        self._cache[slot_pair] = (etag, rows, nxt)

            collected.extend(rows)
            models = [
                Prediction(**r)
                for r in rows
                if isinstance(r, dict) and {"id", "model", "version", "status"}.issubset(r.keys())
            ]
            return Page[Prediction](results=models, next=nxt, previous=None)

        try:
            for _ in paginate(_load):
                pass
        except ValueError as exc:
            raise AdapterProtocolError(str(exc)) from exc
        finally:
            sdk._client.close()

        return collected, page_count

    def submit_prediction(self, body: dict[str, Any], idempotency_key: str) -> tuple[int, dict[str, Any]]:
        sdk = self._new_client()
        try:
            resp = sdk._client.post(
                "/v1/predictions",
                json=body,
                headers={
                    "Idempotency-Key": idempotency_key,
                    "Content-Type": "application/json; charset=utf-8",
                },
            )
            try:
                parsed = resp.json() if resp.content else {}
            except ValueError:
                parsed = {"raw": resp.text}
            return resp.status_code, parsed if isinstance(parsed, dict) else {"value": parsed}
        finally:
            sdk._client.close()

    def abort_prediction(self, prediction_id: str) -> bool:
        sdk = self._new_client()
        try:
            resp = sdk._client.post(f"/v1/predictions/{prediction_id}/cancel")
            return resp.status_code < 400
        except httpx.HTTPError:
            return False
        finally:
            sdk._client.close()


class CallbackDispatcher:
    def __init__(self, endpoint: str | None = None) -> None:
        self._endpoint = (endpoint or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def _url(self) -> str:
        return (self._endpoint or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def emit_callback(self, event_body: dict[str, Any], idempotency_key: str) -> tuple[int, dict[str, Any]]:
        try:
            resp = httpx.post(
                f"{self._url()}/v1/callbacks",
                json=event_body,
                headers={
                    "Idempotency-Key": idempotency_key,
                    "Content-Type": "application/json; charset=utf-8",
                },
                timeout=5.0,
            )
        except httpx.HTTPError:
            return 503, {"error": "callback_unreachable"}
        try:
            parsed = resp.json() if resp.content else {}
        except ValueError:
            parsed = {}
        return resp.status_code, parsed if isinstance(parsed, dict) else {}
