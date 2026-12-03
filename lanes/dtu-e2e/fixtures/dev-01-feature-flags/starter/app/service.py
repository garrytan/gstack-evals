from typing import Any
from app.clients.flagstore_client import FlagstoreClient
from app.clients.webhook_client import WebhookClient
from app.domain import QuotaLedger, evaluate_flag, redact_audit_entry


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
        self.audit_log: list[dict[str, Any]] = []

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
        items, _ = self.flagstore.fetch_flags(tenant_id)
        match = next((f for f in items if f.get("key") == flag_key), None)
        if match is None:
            raise KeyError(flag_key)
        result = evaluate_flag(match, requester_tenant=tenant_id, user_id=user_id, attributes=attributes)
        audit = redact_audit_entry({"tenant_id": tenant_id, "flag_key": flag_key, "context": audit_context or {}})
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
        # Bug: does not rollback on webhook failure, drops out-of-order callbacks, ignores 409
        status, body = self.flagstore.commit_rollout(
            {"tenant_id": tenant_id, "flag_key": flag_key, "basis_points": basis_points, "rollout_id": rollout_id},
            idem_id,
        )
        if status >= 400:
            return status, body
        wh_status, _ = self.webhook.dispatch_delivery(
            {"rollout_id": rollout_id, "tenant_id": tenant_id, "flag_key": flag_key, "basis_points": basis_points, "event": "rollout.updated"},
            idem_id,
        )
        record = {"rollout_id": rollout_id, "tenant_id": tenant_id, "flag_key": flag_key, "basis_points": basis_points, "status": "dispatched" if wh_status == 200 else "failed"}
        self.rollouts[rollout_id] = record
        return 200, record

    def record_delivery_callback(self, rollout_id: str) -> tuple[int, dict[str, Any]]:
        if rollout_id not in self.rollouts:
            return 404, {"error": "unknown rollout"}
        self.rollouts[rollout_id]["status"] = "confirmed"
        return 200, self.rollouts[rollout_id]
