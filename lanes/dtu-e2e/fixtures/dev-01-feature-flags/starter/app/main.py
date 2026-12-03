from __future__ import annotations

import threading
import uuid
import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from app.domain import verify_webhook_signature
from app.service import RolloutService
from app.transport import UpstreamTransportError

app = FastAPI(title="Feature Flag Rollout Service")
service = RolloutService()
_barriers: dict[str, threading.Barrier] = {}
_barriers_lock = threading.Lock()


@app.middleware("http")
async def attach_request_id(request: Request, call_next):
    req_id = request.headers.get("X-Request-Id") or uuid.uuid4().hex[:12]
    response = await call_next(request)
    response.headers["X-Request-Id"] = req_id
    return response


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/flags")
def get_flags(tenant_id: str) -> dict:
    try:
        items, pages = service.list_flags(tenant_id)
    except (UpstreamTransportError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"tenant_id": tenant_id, "items": items, "pages_fetched": pages}


@app.post("/api/evaluate")
def post_evaluate(body: dict = Body(...), x_tenant_id: str = Header(alias="X-Tenant-Id")) -> dict:
    try:
        result, audit = service.evaluate(
            tenant_id=x_tenant_id,
            flag_key=body["flag_key"],
            user_id=body["user_id"],
            attributes=body.get("attributes"),
            audit_context=body.get("audit_context"),
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="flag not found")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (UpstreamTransportError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"result": result, "audit": audit}


@app.post("/api/rollouts")
def post_rollouts(
    body: dict = Body(...),
    x_tenant_id: str = Header(alias="X-Tenant-Id"),
    idem_id: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = service.create_rollout(
            tenant_id=x_tenant_id,
            rollout_id=body["rollout_id"],
            flag_key=body["flag_key"],
            current_state=body.get("current_state", "draft"),
            target_state=body.get("target_state", "active"),
            basis_points=int(body["basis_points"]),
            idem_id=idem_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (UpstreamTransportError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/webhooks/delivery")
async def post_webhook_delivery(
    request: Request,
    x_webhook_signature: str | None = Header(default=None, alias="X-Webhook-Signature"),
    x_webhook_timestamp: str | None = Header(default=None, alias="X-Webhook-Timestamp"),
):
    raw = await request.body()
    if not verify_webhook_signature(raw, x_webhook_signature, x_webhook_timestamp):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    body = await request.json()
    status, payload = service.record_delivery_callback(body["rollout_id"])
    return JSONResponse(status_code=status, content=payload)


@app.get("/api/rollouts/{rollout_id}")
def get_rollout(rollout_id: str):
    rec = service.store.get_rollout(rollout_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="rollout not found")
    return rec


@app.post("/api/quota/seed")
def post_quota_seed(body: dict = Body(...)) -> dict:
    bal = service.ledger.seed(body["tenant_id"], int(body["amount"]))
    return {"tenant_id": body["tenant_id"], "balance": bal}


@app.post("/api/quota/consume")
def post_quota_consume(body: dict = Body(...)) -> dict:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _barriers_lock:
            b = _barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=2.0)
                _barriers[sync_key] = b
        hook = lambda: b.wait()
    ok, remaining = service.ledger.consume(body["tenant_id"], int(body.get("amount", 1)), pre_commit_hook=hook)
    return {"allowed": ok, "remaining": remaining}


@app.get("/api/audit")
def get_audit(tenant_id: str) -> dict:
    return {"tenant_id": tenant_id, "entries": service.store.list_audit(tenant_id)}
