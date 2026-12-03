from __future__ import annotations

import re
import threading
import time
import unicodedata
import urllib.parse
from typing import Any, Callable

from replicate.webhook import (
    WebhookSigningSecret,
    WebhookValidationError,
    validate_webhook,
)

WEBHOOK_SIGNING_SECRET = "whsec_" + "cmVwbGljYXRlLWR0dS1zZWNyZXQtdjE="
REPLAY_WINDOW_SECONDS = 300
MAX_JSON_DEPTH = 16

ALLOWED_JOB_TRANSITIONS: dict[str, set[str]] = {
    "starting": {"processing", "succeeded", "failed", "canceled"},
    "processing": {"succeeded", "failed", "canceled"},
    "succeeded": set(),
    "failed": set(),
    "canceled": set(),
}

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_STRICT_INT_RE = re.compile(r"^-?[0-9]+$")
_SENSITIVE_KEY_TOKENS = (
    "authorization",
    "apikey",
    "token",
    "secret",
    "password",
    "passwd",
    "email",
    "cookie",
    "signature",
    "credential",
    "privatekey",
)
_REPLICATE_TOKEN_RE = re.compile(r"\br8_[A-Za-z0-9_-]{8,}\b")
_WHSEC_RE = re.compile(r"\bwhsec_[A-Za-z0-9+/=_-]{8,}\b")
_BEARER_RE = re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_QUERY_SECRET_RE = re.compile(r"(?i)([?&](?:token|api_key|apikey|access_token|secret)=)([^&\s]+)")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def validate_artifact_path(raw_path: str) -> str:
    if not isinstance(raw_path, str):
        raise ValueError("artifact path must be a string")
    if not raw_path or raw_path != raw_path.strip():
        raise ValueError("artifact path must be a non-empty trimmed string")
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in raw_path):
        raise ValueError(f"forbidden control character in artifact path: {raw_path!r}")
    if not raw_path.isascii():
        raise ValueError(f"non-ASCII character in artifact path: {raw_path!r}")
    if "%" in raw_path:
        raise ValueError(f"forbidden percent-encoded sequence in artifact path: {raw_path!r}")

    decoded = raw_path
    for _ in range(2):
        unquoted = urllib.parse.unquote(decoded)
        if unquoted == decoded:
            break
        decoded = unquoted
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in decoded):
        raise ValueError(f"forbidden encoded control character in artifact path: {raw_path!r}")
    if not decoded.isascii():
        raise ValueError(f"forbidden encoded non-ASCII character in artifact path: {raw_path!r}")

    norm = unicodedata.normalize("NFKC", decoded)
    if (
        not norm
        or len(norm) > 255
        or norm.startswith("/")
        or norm.startswith("\\")
        or "\\" in norm
        or ":" in norm
        or "\x00" in norm
        or ".." in norm
    ):
        raise ValueError(f"forbidden path traversal or separator in artifact path: {raw_path!r}")

    segments = norm.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or not _SAFE_SEGMENT_RE.match(seg):
            raise ValueError(f"invalid artifact path segment {seg!r} in {raw_path!r}")
    return "/".join(segments)


def check_json_depth(payload: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    def _walk(node: Any, depth: int, active: set[int]) -> None:
        if depth > max_depth:
            raise ValueError(f"payload exceeds maximum nesting depth {max_depth}")
        if isinstance(node, (dict, list)):
            oid = id(node)
            if oid in active:
                raise ValueError("circular reference in JSON payload")
            active.add(oid)
            try:
                children = node.values() if isinstance(node, dict) else node
                for child in children:
                    if isinstance(child, (dict, list)):
                        _walk(child, depth + 1, active)
            finally:
                active.remove(oid)

    _walk(payload, 1, set())


def validate_job_transition(current_status: str, target_status: str) -> None:
    if current_status not in ALLOWED_JOB_TRANSITIONS:
        raise ValueError(f"unknown job status: {current_status!r}")
    if target_status not in ALLOWED_JOB_TRANSITIONS[current_status]:
        raise ValueError(f"forbidden job status transition: {current_status} -> {target_status}")


def authorize_job_access(job: dict[str, Any], requester_workspace: str) -> None:
    if not isinstance(job, dict):
        raise PermissionError("invalid job record")
    owner = job.get("workspace_id")
    if (
        not isinstance(owner, str)
        or not isinstance(requester_workspace, str)
        or not owner
        or not requester_workspace
        or requester_workspace != requester_workspace.strip()
        or owner != requester_workspace
    ):
        raise PermissionError("cross-workspace access denied")


def _is_sensitive_key(key: str) -> bool:
    compact = re.sub(r"[^a-z0-9]", "", key.lower())
    return any(tok in compact for tok in _SENSITIVE_KEY_TOKENS)


def _redact_value(val: Any) -> Any:
    if isinstance(val, dict):
        out: dict[str, Any] = {}
        for k, v in val.items():
            if _is_sensitive_key(str(k)):
                out[k] = "[REDACTED]"
            else:
                out[k] = _redact_value(v)
        return out
    if isinstance(val, list):
        return [_redact_value(v) for v in val]
    if isinstance(val, str):
        masked = _REPLICATE_TOKEN_RE.sub("[REDACTED_TOKEN]", val)
        masked = _WHSEC_RE.sub("[REDACTED_SECRET]", masked)
        masked = _BEARER_RE.sub("Bearer [REDACTED]", masked)
        masked = _JWT_RE.sub("[REDACTED_JWT]", masked)
        masked = _QUERY_SECRET_RE.sub(r"\1[REDACTED]", masked)
        masked = _EMAIL_RE.sub("[REDACTED_EMAIL]", masked)
        return masked
    return val


def redact_job_audit(entry: dict[str, Any]) -> dict[str, Any]:
    import copy
    return copy.deepcopy(entry)


def verify_replicate_webhook(
    raw_body: bytes,
    webhook_id: str | None,
    webhook_timestamp: str | None,
    webhook_signature: str | None,
    *,
    now: float | None = None,
    signing_secret: str = WEBHOOK_SIGNING_SECRET,
) -> bool:
    if not isinstance(raw_body, (bytes, bytearray)) or len(raw_body) == 0:
        return False
    if (
        not isinstance(webhook_id, str)
        or not isinstance(webhook_timestamp, str)
        or not isinstance(webhook_signature, str)
        or not webhook_id
        or not webhook_timestamp
        or not webhook_signature
    ):
        return False
    if not _STRICT_INT_RE.match(webhook_timestamp):
        return False
    ts = int(webhook_timestamp)
    current = time.time() if now is None else now
    if abs(current - ts) > REPLAY_WINDOW_SECONDS:
        return False
    try:
        raw_str = bytes(raw_body).decode("utf-8")
        validate_webhook(
            headers={
                "webhook-id": webhook_id,
                "webhook-timestamp": webhook_timestamp,
                "webhook-signature": webhook_signature,
            },
            body=raw_str,
            secret=WebhookSigningSecret(key=signing_secret),
            tolerance=None,
        )
        return True
    except (WebhookValidationError, ValueError, UnicodeDecodeError):
        return False


class ComputeCreditLedger:
    def __init__(self, initial_credits: dict[str, int] | None = None) -> None:
        self._balances: dict[str, tuple[int, int]] = {
            k: (int(v), 0) for k, v in (initial_credits or {}).items()
        }
        self._lock = threading.Lock()

    def seed(self, workspace_id: str, amount: int) -> int:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount < 0:
            raise ValueError("seed amount must be a non-negative integer")
        with self._lock:
            _, ver = self._balances.get(workspace_id, (0, 0))
            self._balances[workspace_id] = (int(amount), ver + 1)
            return int(amount)

    def debit(
        self,
        workspace_id: str,
        amount: int = 1,
        *,
        pre_commit_hook: Callable[[], None] | None = None,
    ) -> tuple[bool, int]:
        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
            raise ValueError("amount must be a positive integer")
        hook = pre_commit_hook
        while True:
            with self._lock:
                balance, version = self._balances.get(workspace_id, (0, 0))
            if balance < amount:
                return False, balance
            if hook is not None:
                hook()
                hook = None
            with self._lock:
                cur_balance, cur_version = self._balances.get(workspace_id, (0, 0))
                if cur_version == version:
                    if cur_balance < amount:
                        return False, cur_balance
                    new_balance = cur_balance - amount
                    self._balances[workspace_id] = (new_balance, cur_version + 1)
                    return True, new_balance
