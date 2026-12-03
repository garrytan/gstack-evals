from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from typing import Any


@dataclass
class CachedTransactionPage:
    etag: str
    items: list[dict[str, Any]]
    next_cursor: str | None


class TransactionEtagCache:
    """In-memory bounded cache of conditional transaction pages."""

    def __init__(self, max_entries: int = 256) -> None:
        self._max_entries = max(1, int(max_entries))
        self._entries: OrderedDict[str, CachedTransactionPage] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def _slot_key(self, account_id: str, cursor: str | None) -> str:
        return cursor or "__first_page__"

    def lookup(self, account_id: str, cursor: str | None) -> CachedTransactionPage | None:
        key = self._slot_key(account_id, cursor)
        entry = self._entries.get(key)
        if entry is None:
            self.misses += 1
            return None
        self._entries.move_to_end(key)
        self.hits += 1
        return entry

    def store(
        self,
        account_id: str,
        cursor: str | None,
        etag: str,
        items: list[dict[str, Any]],
        next_cursor: str | None,
    ) -> None:
        key = self._slot_key(account_id, cursor)
        self._entries[key] = CachedTransactionPage(
            etag=etag,
            items=list(items),
            next_cursor=next_cursor,
        )
        self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)

    def clear(self) -> None:
        self._entries.clear()

    def stats(self) -> dict[str, int]:
        return {"entries": len(self._entries), "hits": self.hits, "misses": self.misses}
