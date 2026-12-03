from __future__ import annotations

import threading
from typing import Any


class LedgerStateStore:
    """Thread-safe in-memory store for settlement records and audit entries."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.settlements: dict[str, dict[str, Any]] = {}
        self._audit: dict[str, list[dict[str, Any]]] = {}

    def save_settlement(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.settlements[record["settlement_id"]] = record
            return record

    def get_settlement(self, settlement_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self.settlements.get(settlement_id)

    def mark_settled(self, settlement_id: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self.settlements.get(settlement_id)
            if rec is None:
                return None
            rec["status"] = "settled"
            return rec

    def append_audit(self, tenant_id: str, entry: dict[str, Any]) -> None:
        with self._lock:
            self._audit.setdefault(tenant_id, []).append(entry)

    def list_audit(self, tenant_id: str) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._audit.get(tenant_id, []))
