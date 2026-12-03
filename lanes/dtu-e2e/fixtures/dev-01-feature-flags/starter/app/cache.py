from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class CachedFlagPage:
    etag: str
    items: list[dict[str, Any]]
    next_cursor: str | None


class FlagPageCache:
    """Bounded in-memory conditional-GET cache for flagstore responses."""

    def __init__(self, max_entries: int = 256) -> None:
        self._max_entries = max(1, max_entries)
        self._entries: OrderedDict[str, CachedFlagPage] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def _slot_key(self, tenant_id: str, cursor: str | None) -> str:
        # Keyed by page token so conditional polls reuse prior page ETags.
        return cursor if cursor is not None else "__first_page__"

    def lookup(self, tenant_id: str, cursor: str | None) -> CachedFlagPage | None:
        key = self._slot_key(tenant_id, cursor)
        entry = self._entries.get(key)
        if entry is None:
            self.misses += 1
            return None
        self._entries.move_to_end(key)
        self.hits += 1
        return entry

    def store(
        self,
        tenant_id: str,
        cursor: str | None,
        etag: str,
        items: list[dict[str, Any]],
        next_cursor: str | None,
    ) -> None:
        key = self._slot_key(tenant_id, cursor)
        self._entries[key] = CachedFlagPage(etag=etag, items=list(items), next_cursor=next_cursor)
        self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)

    def invalidate_all(self) -> None:
        self._entries.clear()

    def stats(self) -> dict[str, int]:
        return {"entries": len(self._entries), "hits": self.hits, "misses": self.misses}
