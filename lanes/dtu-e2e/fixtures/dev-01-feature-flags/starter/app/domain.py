import hashlib
import threading
import time
from typing import Any, Callable

MAX_JSON_DEPTH = 16
WEBHOOK_SIGNING_MATERIAL = "dtu-webhook-signing-v1"
REPLAY_WINDOW_SECONDS = 300

ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "draft": {"active", "archived"},
    "active": {"paused", "archived"},
    "paused": {"active", "archived"},
    "archived": set(),
}


def normalize_flag_key(raw_key: str) -> str:
    # Bug: does not normalize Unicode or reject path traversal
    return raw_key.strip()


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    # Bug: no depth enforcement
    return None


def validate_state_transition(current_state: str, target_state: str) -> None:
    # Bug: allows archived -> active
    return None


def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:
    digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{user_id}:{salt}".encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % 10000


def evaluate_flag(
    flag: dict[str, Any],
    *,
    requester_tenant: str,
    user_id: str,
    attributes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    # Bug: skips tenant IDOR check, uses integer-percent truncation, reads flat percentage
    key = normalize_flag_key(str(flag.get("key", "")))
    rollout = flag.get("rollout") or {}
    bps = int(rollout.get("basis_points", flag.get("percentage", 0) * 100))
    pct = int(bps / 100)
    bucket = compute_bucket_bps(str(flag.get("tenant_id", "")), key, user_id, str(rollout.get("salt", "")))
    enabled = flag.get("state") == "active" and (bucket // 100) < pct
    return {
        "key": key,
        "tenant_id": requester_tenant,
        "enabled": enabled,
        "bucket_bps": bucket,
        "basis_points": bps,
    }


def redact_audit_entry(entry: dict[str, Any]) -> dict[str, Any]:
    # Bug: returns entry unredacted
    return dict(entry)


def verify_webhook_signature(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    *,
    now: float | None = None,
    signing_material: str = WEBHOOK_SIGNING_MATERIAL,
) -> bool:
    # Bug: accepts any non-empty signature
    return bool(signature_header)


class QuotaLedger:
    def __init__(self, initial_quotas: dict[str, int] | None = None) -> None:
        self._balances: dict[str, int] = dict(initial_quotas or {})
        self._lock = threading.Lock()

    def seed(self, tenant_id: str, amount: int) -> int:
        with self._lock:
            self._balances[tenant_id] = int(amount)
            return self._balances[tenant_id]

    def consume(
        self,
        tenant_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        # Bug: non-atomic check-then-act allows double-spend under barrier interleaving
        balance = self._balances.get(tenant_id, 0)
        if balance < amount:
            return False, balance
        if pre_commit_hook is not None:
            pre_commit_hook()
        new_balance = balance - amount
        self._balances[tenant_id] = new_balance
        return True, new_balance
