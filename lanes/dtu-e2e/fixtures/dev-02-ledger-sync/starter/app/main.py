from __future__ import annotations

import threading
import uuid
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from app.domain import verify_clearing_signature
from app.service import LedgerSyncService

app = FastAPI(title="Ledger Sync Service")
service = LedgerSyncService()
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


@app.get("/api/transactions")
def get_transactions(account_id: str) -> dict:
    try:
        items, pages = service.list_transactions(account_id)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"account_id": account_id, "items": items, "pages_fetched": pages}


@app.post("/api/settlements")
def post_settlements(
    body: dict = Body(...),
    x_tenant_id: str = Header(alias="X-Tenant-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = service.create_settlement(
            tenant_id=x_tenant_id,
            settlement_id=body["settlement_id"],
            account_id=body["account_id"],
            amount_minor=int(body["amount_minor"]),
            currency=str(body.get("currency", "USD")),
            current_state=body.get("current_state", "pending"),
            target_state=body.get("target_state", "held"),
            idem_key=idem_key,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/webhooks/clearing")
async def post_webhook_clearing(
    request: Request,
    x_clearing_signature: str | None = Header(default=None, alias="X-Clearing-Signature"),
    x_clearing_timestamp: str | None = Header(default=None, alias="X-Clearing-Timestamp"),
):
    raw = await request.body()
    if not verify_clearing_signature(raw, x_clearing_signature, x_clearing_timestamp):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    body = await request.json()
    status, payload = service.record_clearing_callback(body["settlement_id"])
    return JSONResponse(status_code=status, content=payload)


@app.get("/api/settlements/{settlement_id}")
def get_settlement(settlement_id: str):
    rec = service.store.get_settlement(settlement_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="settlement not found")
    return rec


@app.post("/api/prorate")
def post_prorate(body: dict = Body(...), x_tenant_id: str = Header(alias="X-Tenant-Id")) -> dict:
    try:
        shares, audit = service.prorate_account(
            tenant_id=x_tenant_id,
            account=body["account"],
            total_minor=int(body["total_minor"]),
            weights=[int(w) for w in body["weights"]],
            audit_context=body.get("audit_context"),
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"shares": shares, "audit": audit}


@app.post("/api/balances/seed")
def post_balances_seed(body: dict = Body(...)) -> dict:
    bal = service.ledger.seed(body["account_id"], int(body["amount"]))
    return {"account_id": body["account_id"], "balance": bal}


@app.post("/api/balances/debit")
def post_balances_debit(body: dict = Body(...)) -> dict:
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
    ok, remaining = service.ledger.debit(
        body["account_id"], int(body.get("amount", 1)), pre_commit_hook=hook
    )
    return {"allowed": ok, "remaining": remaining}


@app.get("/api/audit")
def get_audit(tenant_id: str) -> dict:
    return {"tenant_id": tenant_id, "entries": service.get_audit(tenant_id)}
