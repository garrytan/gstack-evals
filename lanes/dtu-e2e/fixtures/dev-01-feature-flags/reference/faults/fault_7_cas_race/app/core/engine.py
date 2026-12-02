import threading
from typing import Any
from app.domain import (
    QuotaLedger,
    check_json_depth,
    evaluate_flag,
    normalize_flag_key,
    redact_audit_entry,
    validate_state_transition,
)
from app.core.gateway import UpstreamRegistryGateway
from app.core.sink import NotificationDispatchSink


class FeatureRolloutEngine:
    def __init__(self) -> None:
        self._gw = UpstreamRegistryGateway()
        self._sink = NotificationDispatchSink()
        self.quota = QuotaLedger()
        self._rollouts: dict[str, dict[str, Any]] = {}
        self._early_acks: set[str] = set()
        self._audits: list[dict[str, Any]] = []
        self._mu = threading.Lock()

    def fetch_tenant_flags(self, tenant_id: str) -> tuple[list[dict[str, Any]], int]:
        return self._gw.pull_all_flags(tenant_id)

    def run_evaluation(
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
        items, _ = self._gw.pull_all_flags(tenant_id)
        target = next((f for f in items if f.get("key") == norm_key), None)
        if target is None:
            raise KeyError(norm_key)
        res = evaluate_flag(target, requester_tenant=tenant_id, user_id=user_id, attributes=attributes)
        entry = redact_audit_entry({"tenant_id": tenant_id, "flag_key": norm_key, "context": audit_context or {}})
        with self._mu:
            self._audits.append(entry)
        return res, entry

    def execute_rollout(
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

        st, body = self._gw.register_rollout(
            {"tenant_id": tenant_id, "flag_key": norm_key, "basis_points": basis_points, "rollout_id": rollout_id},
            idem_id,
        )
        if st >= 400:
            return st, body
        if st == 200:
            with self._mu:
                existing = self._rollouts.get(rollout_id)
                if existing is not None and existing.get("status") != "rolled_back":
                    return 200, existing

        wh_st, _ = self._sink.send_event(
            {"rollout_id": rollout_id, "tenant_id": tenant_id, "flag_key": norm_key, "basis_points": basis_points, "event": "rollout.updated"},
            idem_id,
        )
        if wh_st not in (200, 202):
            self._gw.compensate_rollout(rollout_id)
            rec = {
                "rollout_id": rollout_id,
                "tenant_id": tenant_id,
                "flag_key": norm_key,
                "basis_points": basis_points,
                "status": "rolled_back",
            }
            with self._mu:
                self._rollouts[rollout_id] = rec
            return 502, rec

        with self._mu:
            confirmed = rollout_id in self._early_acks
            self._early_acks.discard(rollout_id)
            rec = {
                "rollout_id": rollout_id,
                "tenant_id": tenant_id,
                "flag_key": norm_key,
                "basis_points": basis_points,
                "status": "confirmed" if confirmed else "dispatched",
            }
            self._rollouts[rollout_id] = rec
        return 200, rec

    def ingest_delivery_ack(self, rollout_id: str) -> tuple[int, dict[str, Any]]:
        with self._mu:
            if rollout_id not in self._rollouts:
                self._early_acks.add(rollout_id)
                return 202, {"status": "buffered", "rollout_id": rollout_id}
            self._rollouts[rollout_id]["status"] = "confirmed"
            return 200, self._rollouts[rollout_id]

    def get_rollout(self, rollout_id: str) -> dict[str, Any] | None:
        with self._mu:
            return self._rollouts.get(rollout_id)

    def get_audit(self, tenant_id: str) -> list[dict[str, Any]]:
        with self._mu:
            return [e for e in self._audits if e.get("tenant_id") == tenant_id]
