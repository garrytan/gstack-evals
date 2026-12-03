from __future__ import annotations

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
from app.store import RolloutStore


class RolloutService:
    def __init__(
        self,
        flagstore: FlagstoreClient | None = None,
        webhook: WebhookClient | None = None,
        ledger: QuotaLedger | None = None,
        store: RolloutStore | None = None,
    ) -> None:
        self.flagstore = flagstore or FlagstoreClient()
        self.webhook = webhook or WebhookClient()
        self.ledger = ledger or QuotaLedger()
        self.store = store or RolloutStore()
        self.rollouts = self.store.rollouts
        self.audit_log = self.store.audit_log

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
        self.store.append_audit(audit)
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
        status, body = self.flagstore.commit_rollout(
            {"tenant_id": tenant_id, "flag_key": norm_key, "basis_points": basis_points, "rollout_id": rollout_id},
            idem_id,
        )
        if status >= 400:
            return status, body

        wh_status, _ = self.webhook.dispatch_delivery(
            {
                "rollout_id": rollout_id,
                "tenant_id": tenant_id,
                "flag_key": norm_key,
                "basis_points": basis_points,
                "event": "rollout.updated",
            },
            idem_id,
        )
        if wh_status >= 500:
            self.flagstore.rollback_rollout(rollout_id)
            return 502, {"rollout_id": rollout_id, "status": "rolled_back"}

        record = {
            "rollout_id": rollout_id,
            "tenant_id": tenant_id,
            "flag_key": norm_key,
            "basis_points": basis_points,
            "status": "dispatched" if wh_status == 200 else "pending",
        }
        self.store.put_rollout(rollout_id, record)
        return 200, record

    def record_delivery_callback(self, rollout_id: str) -> tuple[int, dict[str, Any]]:
        updated = self.store.mark_confirmed(rollout_id)
        if updated is None:
            return 404, {"error": "unknown rollout"}
        return 200, updated
