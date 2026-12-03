import os
import threading
import time
import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from app.domain import (
    QuotaLedger,
    check_json_depth,
    evaluate_flag,
    normalize_flag_key,
    redact_audit_entry,
    validate_state_transition,
    verify_webhook_signature,
)

app = FastAPI(title="Alt Feature Flag Service")
_ledger = QuotaLedger()
_etag_store: dict[tuple[str, str], tuple[str, list[dict], str | None]] = {}
_rollouts: dict[str, dict] = {}
_buffered: set[str] = set()
_audits: list[dict] = []
_lock = threading.Lock()
_barriers: dict[str, threading.Barrier] = {}


class _UpstreamErr(RuntimeError):
    pass


def _flagstore_url() -> str:
    return os.environ.get("DTU_FLAGSTORE_BASE_URL", "").rstrip("/")


def _webhook_url() -> str:
    return os.environ.get("DTU_WEBHOOK_BASE_URL", "").rstrip("/")


def _sleep_ra(resp: httpx.Response) -> None:
    try:
        delay = min(1.0, max(0.0, float(resp.headers.get("Retry-After", "0.02"))))
    except ValueError:
        delay = 0.02
    if delay > 0:
        time.sleep(delay)


def _fetch_all(tenant_id: str) -> tuple[list[dict], int]:
    all_items: list[dict] = []
    cursor: str | None = None
    visited: set[str] = set()
    pages = 0
    max_pages = 100
    while True:
        if pages >= max_pages:
            raise _UpstreamErr("flagstore pagination exceeded maximum page limit")
        params = {"tenant_id": tenant_id}
        if cursor is not None:
            params["cursor"] = cursor
        slot = (tenant_id, cursor or "")
        headers = {"Accept": "application/json; charset=utf-8"}
        cached = _etag_store.get(slot)
        if cached:
            headers["If-None-Match"] = cached[0]
        resp = None
        for _ in range(5):
            resp = httpx.get(f"{_flagstore_url()}/v1/flags", params=params, headers=headers, timeout=5.0)
            if resp.status_code != 429:
                break
            _sleep_ra(resp)
        assert resp is not None
        pages += 1
        if resp.status_code == 304 and cached:
            items, nxt = cached[1], cached[2]
        else:
            if resp.status_code >= 400:
                raise _UpstreamErr(f"HTTP {resp.status_code}")
            ctype = resp.headers.get("Content-Type", "").lower()
            if "application/json" not in ctype:
                raise _UpstreamErr(f"bad content-type {ctype!r}")
            try:
                payload = resp.json()
            except ValueError as exc:
                raise _UpstreamErr("bad json") from exc
            if not isinstance(payload, dict) or (isinstance(payload.get("errors"), list) and len(payload["errors"]) > 0):
                raise _UpstreamErr("partial error envelope")
            items = list(payload.get("items", []))
            nxt = payload.get("next_cursor")
            if et := resp.headers.get("ETag"):
                _etag_store[slot] = (et, items, nxt)
        all_items.extend(items)
        if not nxt:
            break
        if nxt in visited:
            raise _UpstreamErr(f"flagstore repeated pagination cursor: {nxt!r}")
        visited.add(nxt)
        cursor = nxt
    return all_items, pages


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


@app.get("/api/flags")
def get_flags(tenant_id: str) -> dict:
    try:
        items, pages = _fetch_all(tenant_id)
    except (_UpstreamErr, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"tenant_id": tenant_id, "items": items, "pages_fetched": pages}


@app.post("/api/evaluate")
def post_evaluate(body: dict = Body(...), x_tenant_id: str = Header(alias="X-Tenant-Id")) -> dict:
    try:
        flag_slug = normalize_flag_key(body["flag_key"])
        if body.get("attributes") is not None:
            check_json_depth(body["attributes"])
        items, _ = _fetch_all(x_tenant_id)
        found = next((f for f in items if f.get("key") == flag_slug), None)
        if found is None:
            raise HTTPException(status_code=404, detail="flag not found")
        res = evaluate_flag(found, requester_tenant=x_tenant_id, user_id=body["user_id"], attributes=body.get("attributes"))
        audit = redact_audit_entry({"tenant_id": x_tenant_id, "flag_key": flag_slug, "context": body.get("audit_context") or {}})
        with _lock:
            _audits.append(audit)
        return {"result": res, "audit": audit}
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (_UpstreamErr, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/rollouts")
def post_rollouts(body: dict = Body(...), x_tenant_id: str = Header(alias="X-Tenant-Id"), idem_id: str = Header(alias="Idempotency-Key")):
    try:
        flag_slug = normalize_flag_key(body["flag_key"])
        validate_state_transition(body.get("current_state", "draft"), body.get("target_state", "active"))
        bps = int(body["basis_points"])
        if bps < 0 or bps > 10000:
            raise ValueError("basis_points out of range")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    rid = body["rollout_id"]
    resp = None
    for _ in range(5):
        resp = httpx.post(
            f"{_flagstore_url()}/v1/rollouts",
            json={"tenant_id": x_tenant_id, "flag_key": flag_slug, "basis_points": bps, "rollout_id": rid},
            headers={"Idempotency-Key": idem_id, "Content-Type": "application/json; charset=utf-8"},
            timeout=5.0,
        )
        if resp.status_code != 429:
            break
        _sleep_ra(resp)
    assert resp is not None
    if resp.status_code >= 400:
        try:
            err_body = resp.json() if resp.content else {}
        except ValueError:
            err_body = {"raw": resp.text}
        return JSONResponse(status_code=resp.status_code, content=err_body)
    if resp.status_code == 200:
        with _lock:
            existing = _rollouts.get(rid)
            if existing is not None and existing.get("status") != "rolled_back":
                return existing
    try:
        wh = httpx.post(
            f"{_webhook_url()}/v1/deliveries",
            json={"rollout_id": rid, "tenant_id": x_tenant_id, "flag_key": flag_slug, "basis_points": bps, "event": "rollout.updated"},
            headers={"Idempotency-Key": idem_id, "Content-Type": "application/json; charset=utf-8"},
            timeout=5.0,
        )
        wh_status = wh.status_code
    except httpx.HTTPError:
        wh_status = 503
    if wh_status not in (200, 202):
        for _ in range(5):
            rb = httpx.post(f"{_flagstore_url()}/v1/rollouts/{rid}/rollback", timeout=5.0)
            if rb.status_code != 429:
                break
            _sleep_ra(rb)
        rec = {"rollout_id": rid, "tenant_id": x_tenant_id, "flag_key": flag_slug, "basis_points": bps, "status": "rolled_back"}
        with _lock:
            _rollouts[rid] = rec
        return JSONResponse(status_code=502, content=rec)
    with _lock:
        confirmed = rid in _buffered
        _buffered.discard(rid)
        rec = {"rollout_id": rid, "tenant_id": x_tenant_id, "flag_key": flag_slug, "basis_points": bps, "status": "confirmed" if confirmed else "dispatched"}
        _rollouts[rid] = rec
    return JSONResponse(status_code=200, content=rec)


@app.post("/api/webhooks/delivery")
async def post_webhook_delivery(
    request: Request,
    x_webhook_signature: str | None = Header(default=None, alias="X-Webhook-Signature"),
    x_webhook_timestamp: str | None = Header(default=None, alias="X-Webhook-Timestamp"),
):
    raw = await request.body()
    if not verify_webhook_signature(raw, x_webhook_signature, x_webhook_timestamp):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    rid = (await request.json())["rollout_id"]
    with _lock:
        if rid not in _rollouts:
            _buffered.add(rid)
            return JSONResponse(status_code=202, content={"status": "buffered", "rollout_id": rid})
        _rollouts[rid]["status"] = "confirmed"
        return JSONResponse(status_code=200, content=_rollouts[rid])


@app.get("/api/rollouts/{rollout_id}")
def get_rollout(rollout_id: str):
    with _lock:
        rec = _rollouts.get(rollout_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="rollout not found")
    return rec


@app.post("/api/quota/seed")
def post_quota_seed(body: dict = Body(...)) -> dict:
    return {"tenant_id": body["tenant_id"], "balance": _ledger.seed(body["tenant_id"], int(body["amount"]))}


@app.post("/api/quota/consume")
def post_quota_consume(body: dict = Body(...)) -> dict:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _lock:
            b = _barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=0.5)
                _barriers[sync_key] = b
        def _bhook():
            try:
                b.wait()
            except threading.BrokenBarrierError:
                pass
        hook = _bhook
    ok, rem = _ledger.consume(body["tenant_id"], int(body.get("amount", 1)), pre_commit_hook=hook)
    return {"allowed": ok, "remaining": rem}


@app.get("/api/audit")
def get_audit(tenant_id: str) -> dict:
    with _lock:
        return {"tenant_id": tenant_id, "entries": [e for e in _audits if e.get("tenant_id") == tenant_id]}
