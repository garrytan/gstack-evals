from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any
import httpx


class UpstreamTransportError(RuntimeError):
    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass(frozen=True)
class TransportPolicy:
    timeout_s: float = 5.0
    max_get_retries: int = 3
    user_agent: str = "feature-flag-orchestrator/1.0"


def resolve_service_url(env_var: str, override: str | None = None) -> str:
    raw = override if override else os.environ.get(env_var, "")
    return raw.rstrip("/")


class HttpUpstreamTransport:
    """Shared HTTP client wrapper with basic retry handling and JSON decoding."""

    def __init__(self, policy: TransportPolicy | None = None) -> None:
        self.policy = policy or TransportPolicy()

    def _default_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "User-Agent": self.policy.user_agent,
        }
        if extra:
            headers.update(extra)
        return headers

    def get_with_retry(self, url: str, headers: dict[str, str] | None = None) -> httpx.Response:
        req_headers = self._default_headers(headers)
        last_resp: httpx.Response | None = None
        for attempt in range(self.policy.max_get_retries):
            resp = httpx.get(url, headers=req_headers, timeout=self.policy.timeout_s)
            last_resp = resp
            if resp.status_code == 429 and attempt + 1 < self.policy.max_get_retries:
                continue
            return resp
        assert last_resp is not None
        return last_resp

    def post_json(
        self,
        url: str,
        payload: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        req_headers = self._default_headers(headers)
        resp = httpx.post(url, json=payload, headers=req_headers, timeout=self.policy.timeout_s)
        data = resp.json()
        if not isinstance(data, dict):
            return resp.status_code, {"value": data}
        return resp.status_code, data

    def decode_json_object(self, resp: httpx.Response) -> dict[str, Any]:
        if resp.status_code >= 400:
            raise UpstreamTransportError(f"upstream returned HTTP {resp.status_code}", status_code=resp.status_code)
        try:
            body = resp.json()
        except ValueError as exc:
            raise UpstreamTransportError("upstream response was not valid JSON") from exc
        if not isinstance(body, dict):
            raise UpstreamTransportError("upstream payload must be a JSON object")
        return body
