from __future__ import annotations

from typing import Any
from app.cache import FlagPageCache
from app.transport import HttpUpstreamTransport, UpstreamTransportError, resolve_service_url


class FlagstoreClient:
    def __init__(
        self,
        base_url: str | None = None,
        transport: HttpUpstreamTransport | None = None,
        cache: FlagPageCache | None = None,
    ) -> None:
        self.base_url = (base_url or "").rstrip("/")
        self.transport = transport or HttpUpstreamTransport()
        self.cache = cache or FlagPageCache()

    def _base(self) -> str:
        return resolve_service_url("DTU_FLAGSTORE_BASE_URL", self.base_url or None)

    def fetch_flags(self, tenant_id: str) -> tuple[list[dict[str, Any]], int]:
        base = self._base()
        items: list[dict[str, Any]] = []
        cursor: str | None = None
        pages = 0

        for _ in range(2):
            query = f"tenant_id={tenant_id}"
            if cursor is not None:
                query = f"{query}&cursor={cursor}"
            headers: dict[str, str] = {}
            cached = self.cache.lookup(tenant_id, cursor)
            if cached is not None:
                headers["If-None-Match"] = cached.etag

            resp = self.transport.get_with_retry(f"{base}/v1/flags?{query}", headers=headers)
            pages += 1

            if resp.status_code == 304 and cached is not None:
                page_items = cached.items
                next_cursor = cached.next_cursor
            else:
                data = self.transport.decode_json_object(resp)
                page_items = list(data.get("items", []))
                next_cursor = data.get("next_cursor")
                etag = resp.headers.get("ETag")
                if etag:
                    self.cache.store(tenant_id, cursor, etag, page_items, next_cursor)

            items.extend(page_items)
            if not next_cursor:
                break
            cursor = str(next_cursor)

        return items, pages

    def commit_rollout(self, payload: dict[str, Any], idem_id: str) -> tuple[int, dict[str, Any]]:
        base = self._base()
        return self.transport.post_json(
            f"{base}/v1/rollouts",
            payload=payload,
            headers={"Idempotency-Key": idem_id},
        )

    def rollback_rollout(self, rollout_id: str) -> bool:
        base = self._base()
        try:
            status, _ = self.transport.post_json(f"{base}/v1/rollouts/{rollout_id}/rollback")
        except UpstreamTransportError:
            return False
        return status < 400
