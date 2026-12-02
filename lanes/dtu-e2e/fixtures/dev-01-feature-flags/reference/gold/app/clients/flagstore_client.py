import os
import time
import httpx


class FlagstoreClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_FLAGSTORE_BASE_URL", "")).rstrip("/")
        self._etag_cache: dict[tuple[str, str], tuple[str, list[dict], str | None]] = {}

    def _base(self) -> str:
        return (self.base_url or os.environ.get("DTU_FLAGSTORE_BASE_URL", "")).rstrip("/")

    def _get_with_retry(self, url: str, params: dict, headers: dict) -> httpx.Response:
        for attempt in range(4):
            resp = httpx.get(url, params=params, headers=headers, timeout=5.0)
            if resp.status_code != 429:
                return resp
            retry_after = resp.headers.get("Retry-After", "0.02")
            try:
                delay = min(0.25, max(0.0, float(retry_after)))
            except ValueError:
                delay = 0.02
            time.sleep(delay)
        return resp

    def fetch_flags(self, tenant_id: str) -> tuple[list[dict], int]:
        base = self._base()
        items: list[dict] = []
        cursor: str | None = None
        pages = 0
        seen_cursors: set[str] = set()
        while True:
            params: dict[str, str] = {"tenant_id": tenant_id}
            cache_slot = (tenant_id, cursor or "")
            headers: dict[str, str] = {"Accept": "application/json; charset=utf-8"}
            if cursor is not None:
                params["cursor"] = cursor
            cached = self._etag_cache.get(cache_slot)
            if cached is not None:
                headers["If-None-Match"] = cached[0]
            resp = self._get_with_retry(f"{base}/v1/flags", params=params, headers=headers)
            pages += 1
            if resp.status_code == 304 and cached is not None:
                page_items, next_cursor = cached[1], cached[2]
            else:
                resp.raise_for_status()
                data = resp.json()
                page_items = list(data.get("items", []))
                next_cursor = data.get("next_cursor")
                etag = resp.headers.get("ETag")
                if etag:
                    self._etag_cache[cache_slot] = (etag, page_items, next_cursor)
            items.extend(page_items)
            if not next_cursor or next_cursor in seen_cursors:
                break
            seen_cursors.add(next_cursor)
            cursor = next_cursor
        return items, pages

    def commit_rollout(self, payload: dict, idem_id: str) -> tuple[int, dict]:
        base = self._base()
        for attempt in range(4):
            resp = httpx.post(
                f"{base}/v1/rollouts",
                json=payload,
                headers={"Idempotency-Key": idem_id, "Content-Type": "application/json; charset=utf-8"},
                timeout=5.0,
            )
            if resp.status_code != 429:
                try:
                    data = resp.json() if resp.content else {}
                except ValueError:
                    data = {"raw": resp.text}
                return resp.status_code, data if isinstance(data, dict) else {"value": data}
            delay = min(0.25, max(0.0, float(resp.headers.get("Retry-After", "0.02"))))
            time.sleep(delay)
        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {"raw": resp.text}
        return resp.status_code, data if isinstance(data, dict) else {"value": data}

    def rollback_rollout(self, rollout_id: str) -> bool:
        base = self._base()
        resp = httpx.post(f"{base}/v1/rollouts/{rollout_id}/rollback", timeout=5.0)
        return resp.status_code < 400
