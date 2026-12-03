from __future__ import annotations

import os
from typing import Any

import httpx

from replicate.client import Client


class UpstreamWireError(RuntimeError):
    pass


class ReplicateWireClient:
    def __init__(self, base_url: str | None = None, api_token: str = "replicate-service-token") -> None:
        self.base_url = (base_url or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")
        self._rep_auth = api_token

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_REPLICATE_API_BASE_URL", "")).rstrip("/")

    def _sdk_client(self) -> Client:
        return Client(api_token=self._rep_auth, base_url=self._base())

    def fetch_predictions(self, workspace_id: str) -> tuple[list[dict[str, Any]], int]:
        client = self._sdk_client()
        resp = client._client.get(f"/v1/predictions?workspace_id={workspace_id}")
        if resp.status_code >= 400:
            raise UpstreamWireError(f"upstream HTTP {resp.status_code}")
        data = resp.json()
        results = list(data.get("results", []))
        return results, 1

    def create_prediction(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        client = self._sdk_client()
        resp = client._client.post(
            "/v1/predictions",
            json=payload,
            headers={"Idempotency-Key": idem_key},
        )
        data = resp.json() if resp.content else {}
        return resp.status_code, data if isinstance(data, dict) else {"value": data}

    def cancel_prediction(self, prediction_id: str) -> bool:
        client = self._sdk_client()
        resp = client._client.post(f"/v1/predictions/{prediction_id}/cancel")
        return resp.status_code < 400


class CallbackSinkClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_CALLBACK_BASE_URL", "")).rstrip("/")

    def send_callback(self, payload: dict[str, Any], idem_key: str) -> tuple[int, dict[str, Any]]:
        resp = httpx.post(
            f"{self._base()}/v1/callbacks",
            json=payload,
            headers={"Idempotency-Key": idem_key},
            timeout=5.0,
        )
        data = resp.json()
        return resp.status_code, data if isinstance(data, dict) else {}
