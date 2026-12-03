from __future__ import annotations

import threading
from typing import Any


class RolloutStore:
    """Thread-safe in-memory state store for rollouts and audit entries."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.rollouts: dict[str, dict[str, Any]] = {}
        self.audit_log: list[dict[str, Any]] = []

    def put_rollout(self, rollout_id: str, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.rollouts[rollout_id] = dict(record)
            return self.rollouts[rollout_id]

    def get_rollout(self, rollout_id: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self.rollouts.get(rollout_id)
            return dict(rec) if rec is not None else None

    def mark_confirmed(self, rollout_id: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self.rollouts.get(rollout_id)
            if rec is None:
                return None
            rec["status"] = "confirmed"
            return dict(rec)

    def append_audit(self, entry: dict[str, Any]) -> None:
        with self._lock:
            self.audit_log.append(entry)

    def list_audit(self, tenant_id: str) -> list[dict[str, Any]]:
        with self._lock:
            return [e for e in self.audit_log if e.get("tenant_id") == tenant_id]
