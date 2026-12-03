import threading
from typing import Any
from app.clients.flagstore_client import FlagstoreClient
from app.clients.webhook_client import WebhookClient
from app.domain import (
    QuotaLedger,
    check_json_depth,
    evaluate_flag,
    normalize_flag_key,
    redact_audit_entry,
    validate_state_transition,
)


class RolloutService:
    def __init__(
        self,
        flagstore: FlagstoreClient | None = None,
        webhook: WebhookClient | None = None,
        ledger: QuotaLedger | None = None,
    ) -> None:
        self.flagstore = flagstore or FlagstoreClient()
        self.webhook = webhook or WebhookClient()
        self.ledger = ledger or QuotaLedger()
        self.rollouts: dict[str, dict[str, Any]] = {}
        self.pending_confirmations: set[str] = set()
        self.audit_log: list[dict[str, Any]] = []
        self._state_lock = threading.Lock()

    def list_flags(self, tenant_id: str) -> tuple[list[dict[str, Any]], int]:
        return self.flagstore.fetch_flags(tenant_id)

    def evaluate(
        self,
        *,
        tenant_id: str,
        flag_key: str,
        user_id: str,
        attributes: dict[str, Any] | None = None,
        audit_context: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        norm_key = normalize_flag_key(flag_key)
        if attributes is not None:
            check_json_depth(attributes)
        items, _ = self.flagstore.fetch_flags(tenant_id)
        match = next((f for f in items if f.get("key") == norm_key), None)
        if match is None:
            raise KeyError(norm_key)
        result = evaluate_flag(match, requester_tenant=tenant_id, user_id=user_id, attributes=attributes)
        audit = redact_audit_entry({"tenant_id": tenant_id, "flag_key": norm_key, "context": audit_context or {}})
        with self._state_lock:
            self.audit_log.append(audit)
        return result, audit

    def create_rollout(
        self,
        *,
        tenant_id: str,
        rollout_id: str,
        flag_key: str,
        current_state: str,
        target_state: str,
        basis_points: int,
        idem_id: str,
    ) -> tuple[int, dict[str, Any]]:
        norm_key = normalize_flag_key(flag_key)
        validate_state_transition(current_state, target_state)
        if basis_points < 0 or basis_points > 10000:
            raise ValueError("basis_points must be between 0 and 10000")

        status, body = self.flagstore.commit_rollout(
            {"tenant_id": tenant_id, "flag_key": norm_key, "basis_points": basis_points, "rollout_id": rollout_id},
            idem_id,
        )
        if status == 409:
            return 409, body
        if status >= 400:
            return status, body
        if status == 200:
            with self._state_lock:
                existing = self.rollouts.get(rollout_id)
                if existing is not None and existing.get("status") != "rolled_back":
                    return 200, existing

        wh_status, _ = self.webhook.dispatch_delivery(
            {"rollout_id": rollout_id, "tenant_id": tenant_id, "flag_key": norm_key, "basis_points": basis_points, "event": "rollout.updated"},
            idem_id,
        )
        if wh_status not in (200, 202):
            self.flagstore.rollback_rollout(rollout_id)
            rec = {
                "rollout_id": rollout_id,
                "tenant_id": tenant_id,
                "flag_key": norm_key,
                "basis_points": basis_points,
                "status": "rolled_back",
            }
            with self._state_lock:
                self.rollouts[rollout_id] = rec
            return 502, rec

        with self._state_lock:
            final_status = "confirmed" if rollout_id in self.pending_confirmations else "dispatched"
            self.pending_confirmations.discard(rollout_id)
            rec = {
                "rollout_id": rollout_id,
                "tenant_id": tenant_id,
                "flag_key": norm_key,
                "basis_points": basis_points,
                "status": final_status,
            }
            self.rollouts[rollout_id] = rec
        return 200, rec

    def record_delivery_callback(self, rollout_id: str) -> tuple[int, dict[str, Any]]:
        with self._state_lock:
            if rollout_id not in self.rollouts:
                self.pending_confirmations.add(rollout_id)
                return 202, {"status": "buffered", "rollout_id": rollout_id}
            self.rollouts[rollout_id]["status"] = "confirmed"
            return 200, self.rollouts[rollout_id]
