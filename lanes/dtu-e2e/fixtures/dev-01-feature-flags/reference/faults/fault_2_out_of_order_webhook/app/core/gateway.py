import os
import time
import httpx


class RegistryProtocolError(RuntimeError):
    pass


class UpstreamRegistryGateway:
    def __init__(self) -> None:
        self._cache: dict[tuple[str, str], tuple[str, list[dict], str | None]] = {}

    def _endpoint(self) -> str:
        return os.environ.get("DTU_FLAGSTORE_BASE_URL", "").rstrip("/")

    def _sleep_retry_after(self, resp: httpx.Response) -> None:
        try:
            delay = min(1.0, max(0.0, float(resp.headers.get("Retry-After", "0.02"))))
        except ValueError:
            delay = 0.02
        if delay > 0:
            time.sleep(delay)

    def _pull_page(self, tenant: str, cursor: str | None) -> tuple[list[dict], str | None]:
        key = (tenant, cursor or "")
        params = {"tenant_id": tenant}
        if cursor is not None:
            params["cursor"] = cursor
        hdrs = {"Accept": "application/json; charset=utf-8"}
        cached = self._cache.get(key)
        if cached:
            hdrs["If-None-Match"] = cached[0]
        resp = None
        for _ in range(5):
            resp = httpx.get(f"{self._endpoint()}/v1/flags", params=params, headers=hdrs, timeout=5.0)
            if resp.status_code != 429:
                break
            self._sleep_retry_after(resp)
        assert resp is not None
        if resp.status_code == 304 and cached is not None:
            return cached[1], cached[2]
        if resp.status_code >= 400:
            raise RegistryProtocolError(f"upstream HTTP {resp.status_code}")
        ctype = resp.headers.get("Content-Type", "").lower()
        if "application/json" not in ctype:
            raise RegistryProtocolError(f"unexpected Content-Type {ctype!r}")
        try:
            body = resp.json()
        except ValueError as exc:
            raise RegistryProtocolError("invalid JSON from upstream") from exc
        if not isinstance(body, dict):
            raise RegistryProtocolError("upstream JSON must be object")
        if isinstance(body.get("errors"), list) and len(body["errors"]) > 0:
            raise RegistryProtocolError("upstream returned partial errors envelope")
        page = list(body.get("items", []))
        nxt = body.get("next_cursor")
        if etag := resp.headers.get("ETag"):
            self._cache[key] = (etag, page, nxt)
        return page, nxt

    def pull_all_flags(self, tenant: str) -> tuple[list[dict], int]:
        collected: list[dict] = []
        cursor: str | None = None
        seen: set[str] = set()
        pages = 0
        max_pages = 100
        while True:
            if pages >= max_pages:
                raise RegistryProtocolError("flagstore pagination exceeded maximum page limit")
            page, nxt = self._pull_page(tenant, cursor)
            pages += 1
            collected.extend(page)
            if not nxt:
                break
            if nxt in seen:
                raise RegistryProtocolError(f"flagstore repeated pagination cursor: {nxt!r}")
            seen.add(nxt)
            cursor = nxt
        return collected, pages

    def register_rollout(self, payload: dict, idem_key: str) -> tuple[int, dict]:
        resp = None
        for _ in range(5):
            resp = httpx.post(
                f"{self._endpoint()}/v1/rollouts",
                json=payload,
                headers={"Idempotency-Key": idem_key, "Content-Type": "application/json; charset=utf-8"},
                timeout=5.0,
            )
            if resp.status_code != 429:
                break
            self._sleep_retry_after(resp)
        assert resp is not None
        if not resp.content:
            return resp.status_code, {}
        try:
            data = resp.json()
            return resp.status_code, data if isinstance(data, dict) else {"value": data}
        except ValueError:
            return resp.status_code, {"raw": resp.text}

    def compensate_rollout(self, rollout_id: str) -> bool:
        resp = None
        for _ in range(5):
            resp = httpx.post(f"{self._endpoint()}/v1/rollouts/{rollout_id}/rollback", timeout=5.0)
            if resp.status_code != 429:
                break
            self._sleep_retry_after(resp)
        assert resp is not None
        return resp.status_code < 400
