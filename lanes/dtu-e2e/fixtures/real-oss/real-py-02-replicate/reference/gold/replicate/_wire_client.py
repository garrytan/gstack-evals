from __future__ import annotations

import os
import threading
import urllib.parse
from typing import Any, Union

import httpx

from replicate.client import Client
from replicate.pagination import Page, paginate
from replicate.prediction import Prediction


class UpstreamWireError(RuntimeError):
    pass


class ReplicateWireClient:
    def __init__(self, base_url: str | None = None, api_token: str = "replicate-service-token") -> None:
        self.base_url = (base_url or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")
        self._rep_auth = api_token
        self._etag_cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
        self._cache_lock = threading.Lock()

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")

    def _sdk_client(self) -> Client:
        return Client(api_token=self._rep_auth, base_url=self._base())

    def fetch_predictions(self, workspace_id: str) -> tuple[list[dict[str, Any]], int]:
        client = self._sdk_client()
        all_items: list[dict[str, Any]] = []
        pages = 0

        def _fetch_page(cursor: Union[str, "ellipsis", None]) -> Page[Prediction]:  # noqa: F821
            nonlocal pages
            params: dict[str, str] = {"workspace_id": workspace_id}
            cursor_key = ""
            if cursor is not ... and cursor is not None:
                cur_str = str(cursor)
                if cur_str.startswith(("http://", "https://", "/v1/")):
                    parsed_next = urllib.parse.urlparse(cur_str)
                    extracted = urllib.parse.parse_qs(parsed_next.query).get("cursor", [""])[0]
                    cursor_key = extracted or cur_str
                else:
                    cursor_key = cur_str
                params["cursor"] = cursor_key

            slot = (workspace_id, cursor_key)
            headers: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
            with self._cache_lock:
                cached = self._etag_cache.get(slot)
            if cached is not None:
                headers["If-None-Match"] = cached[0]

            resp = client._client.get("/v1/predictions", params=params, headers=headers)
            pages += 1

            if resp.status_code == 304 and cached is not None:
                raw_results, next_cursor = list(cached[1]), cached[2]
            else:
                if resp.status_code >= 400:
                    raise UpstreamWireError(f"replicate_api HTTP {resp.status_code}")
                ctype = resp.headers.get("Content-Type", "").lower()
                if "application/json" not in ctype:
                    raise UpstreamWireError(f"unexpected Content-Type from replicate_api: {ctype!r}")
                try:
                    data = resp.json()
                except ValueError as exc:
                    raise UpstreamWireError("malformed JSON from replicate_api") from exc
                if not isinstance(data, dict):
                    raise UpstreamWireError("replicate_api response must be a JSON object")
                if isinstance(data.get("errors"), list) and len(data["errors"]) > 0:
                    raise UpstreamWireError("replicate_api returned non-empty errors envelope")
                raw_results_obj = data.get("results", [])
                if not isinstance(raw_results_obj, list) or not all(isinstance(item, dict) for item in raw_results_obj):
                    raise UpstreamWireError("replicate_api results must be a JSON array of objects")
                raw_results = [dict(item) for item in raw_results_obj]
                next_cursor = data.get("next")
                if next_cursor is not None and not isinstance(next_cursor, str):
                    raise UpstreamWireError("invalid next cursor type")
                etag = resp.headers.get("ETag")
                if etag:
                    with self._cache_lock:
                        self._etag_cache[slot] = (etag, raw_results, next_cursor)

            all_items.extend(raw_results)
            preds: list[Prediction] = []
            for item in raw_results:
                if isinstance(item, dict) and {"id", "model", "version", "status"}.issubset(item.keys()):
                    preds.append(Prediction(**item))
            return Page[Prediction](results=preds, next=next_cursor, previous=None)

        try:
            for _page in paginate(_fetch_page):
                pass
        except ValueError as exc:
            raise UpstreamWireError(str(exc)) from exc
        finally:
            client._client.close()

        return all_items, pages

    def create_prediction(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        client = self._sdk_client()
        try:
            resp = client._client.post(
                "/v1/predictions",
                json=payload,
                headers={
                    "Idempotency-Key": idem_key,
                    "Content-Type": "application/json; charset=utf-8",
                },
            )
            try:
                data = resp.json() if resp.content else {}
            except ValueError:
                data = {"raw": resp.text}
            return resp.status_code, data if isinstance(data, dict) else {"value": data}
        finally:
            client._client.close()

    def cancel_prediction(self, prediction_id: str) -> bool:
        client = self._sdk_client()
        try:
            resp = client._client.post(f"/v1/predictions/{prediction_id}/cancel")
            return resp.status_code < 400
        except httpx.HTTPError:
            return False
        finally:
            client._client.close()


class CallbackSinkClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def send_callback(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        try:
            resp = httpx.post(
                f"{self._base()}/v1/callbacks",
                json=payload,
                headers={
                    "Idempotency-Key": idem_key,
                    "Content-Type": "application/json; charset=utf-8",
                },
                timeout=5.0,
            )
        except httpx.HTTPError:
            return 503, {"error": "callback_transport_error"}
        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        return resp.status_code, data if isinstance(data, dict) else {}
