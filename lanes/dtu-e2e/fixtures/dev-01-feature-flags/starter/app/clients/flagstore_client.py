import os
import httpx


class FlagstoreClient:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DTU_FLAGSTORE_BASE_URL", "")).rstrip("/")

    def fetch_flags(self, tenant_id: str) -> tuple[list[dict], int]:
        # Bug: ignores next_cursor, ETag/304, and 429 Retry-After
        resp = httpx.get(f"{self.base_url}/v1/flags", params={"tenant_id": tenant_id}, timeout=5.0)
        resp.raise_for_status()
        data = resp.json()
        return list(data.get("items", [])), 1

    def commit_rollout(self, payload: dict, idem_id: str) -> tuple[int, dict]:
        resp = httpx.post(
            f"{self.base_url}/v1/rollouts",
            json=payload,
            headers={"Idempotency-Key": idem_id},
            timeout=5.0,
        )
        return resp.status_code, resp.json() if resp.content else {}

    def rollback_rollout(self, rollout_id: str) -> bool:
        resp = httpx.post(f"{self.base_url}/v1/rollouts/{rollout_id}/rollback", timeout=5.0)
        return resp.status_code < 400
