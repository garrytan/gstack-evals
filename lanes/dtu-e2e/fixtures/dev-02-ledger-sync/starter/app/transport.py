from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any
import httpx


@dataclass
class TransportConfig:
    timeout_s: float = 5.0
    max_retries: int = 1
    user_agent: str = "ledger-sync/1.0"


class UpstreamTransportError(RuntimeError):
    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def resolve_upstream_base(env_var: str, default_url: str = "http://127.0.0.1:9999") -> str:
    return os.environ.get(env_var, default_url).rstrip("/")


class LedgerHttpTransport:
    """Shared HTTP client wrapper for bankfeed and clearing services."""

    def __init__(self, config: TransportConfig | None = None) -> None:
        self.config = config or TransportConfig()

    def _default_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "User-Agent": self.config.user_agent,
        }
        if extra:
            headers.update(extra)
        return headers

    def get(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        req_headers = self._default_headers(headers)
        last_resp: httpx.Response | None = None
        with httpx.Client(timeout=self.config.timeout_s) as client:
            for attempt in range(self.config.max_retries):
                resp = client.get(url, params=params, headers=req_headers)
                last_resp = resp
                if resp.status_code == 429 and attempt + 1 < self.config.max_retries:
                    continue
                return resp
        if last_resp is None:
            raise UpstreamTransportError("upstream GET produced no response")
        return last_resp

    def post_json(
        self,
        url: str,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        req_headers = self._default_headers(headers)
        with httpx.Client(timeout=self.config.timeout_s) as client:
            resp = client.post(url, json=payload, headers=req_headers)
            body = resp.json() if resp.content else {}
            if not isinstance(body, dict):
                body = {}
            return resp.status_code, body

    def decode_object(self, resp: httpx.Response) -> dict[str, Any]:
        resp.raise_for_status()
        parsed = resp.json()
        if not isinstance(parsed, dict):
            raise UpstreamTransportError("upstream response must be a JSON object", resp.status_code)
        return parsed
