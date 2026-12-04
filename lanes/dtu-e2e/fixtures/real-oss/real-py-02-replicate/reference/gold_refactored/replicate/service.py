from __future__ import annotations

import threading
from typing import Any

import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from replicate._http_adapter import (
    AdapterProtocolError,
    CallbackDispatcher,
    ReplicateHttpAdapter,
)
from replicate.domain import (
    ComputeCreditLedger,
    authorize_job_access,
    check_json_depth,
    redact_job_audit,
    validate_artifact_path,
    validate_job_transition,
    verify_replicate_webhook,
)


class _JobOrchestrator:
    def __init__(self) -> None:
        self._adapter = ReplicateHttpAdapter()
        self._callbacks = CallbackDispatcher()
        self.credits = ComputeCreditLedger()
        self._records: dict[str, dict[str, Any]] = {}
        self._pred_index: dict[str, str] = {}
        self._early_acks: set[str] = set()
        self._audits: list[dict[str, Any]] = []
        self._mu = threading.Lock()

    def enumerate_predictions(self, workspace_id: str) -> tuple[list[dict[str, Any]], int]:
        return self._adapter.fetch_workspace_predictions(workspace_id)

    def create_and_dispatch(
        self,
        *,
        workspace_id: str,
        job_id: str,
        version: str,
        idempotency_key: str,
        input_payload: dict[str, Any] | None = None,
        current_status: str = "starting",
        target_status: str = "processing",
        artifact_path: str | None = None,
        audit_context: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        clean_artifact = validate_artifact_path(artifact_path) if artifact_path is not None else None
        if input_payload is not None:
            check_json_depth(input_payload)
        validate_job_transition(current_status, target_status)

        code, body = self._adapter.submit_prediction(
            {
                "workspace_id": workspace_id,
                "job_id": job_id,
                "version": version,
                "input": input_payload or {},
            },
            idempotency_key,
        )
        if code == 409:
            return 409, body
        if code >= 400:
            return (502 if code >= 500 else code), body
        if code == 200:
            with self._mu:
                prior = self._records.get(job_id)
                if prior is not None and prior.get("status") not in ("canceled", "cancel_failed"):
                    return 200, dict(prior)

        pred_id = str(body.get("id") or f"pred-{job_id}")
        sanitized_audit = redact_job_audit(
            {
                "workspace_id": workspace_id,
                "job_id": job_id,
                "prediction_id": pred_id,
                "version": version,
                "context": audit_context or {},
            }
        )

        cb_code, _ = self._callbacks.emit_callback(
            {
                "job_id": job_id,
                "prediction_id": pred_id,
                "workspace_id": workspace_id,
                "version": version,
                "event": "prediction.dispatched",
            },
            idempotency_key,
        )
        if cb_code not in (200, 202):
            aborted = self._adapter.abort_prediction(pred_id)
            canceled: dict[str, Any] = {
                "job_id": job_id,
                "prediction_id": pred_id,
                "workspace_id": workspace_id,
                "version": version,
                "status": "canceled" if aborted else "cancel_failed",
                "audit": sanitized_audit,
            }
            if clean_artifact is not None:
                canceled["artifact_path"] = clean_artifact
            with self._mu:
                self._records[job_id] = canceled
                self._pred_index[pred_id] = job_id
                self._audits.append(sanitized_audit)
            return 502, canceled

        with self._mu:
            confirmed = job_id in self._early_acks or pred_id in self._early_acks
            self._early_acks.discard(job_id)
            self._early_acks.discard(pred_id)
            record: dict[str, Any] = {
                "job_id": job_id,
                "prediction_id": pred_id,
                "workspace_id": workspace_id,
                "version": version,
                "status": "confirmed" if confirmed else "dispatched",
                "audit": sanitized_audit,
            }
            if clean_artifact is not None:
                record["artifact_path"] = clean_artifact
            self._records[job_id] = record
            self._pred_index[pred_id] = job_id
            self._audits.append(sanitized_audit)
        return 200, record

    def read_job(self, job_id: str, requester_workspace: str) -> dict[str, Any]:
        with self._mu:
            rec = self._records.get(job_id)
        if rec is None:
            raise KeyError(job_id)
        authorize_job_access(rec, requester_workspace)
        return dict(rec)

    def ingest_webhook(
        self,
        *,
        job_id: str | None = None,
        prediction_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        with self._mu:
            target = job_id if (job_id and job_id in self._records) else None
            if target is None and prediction_id:
                mapped = self._pred_index.get(prediction_id)
                if mapped and mapped in self._records:
                    target = mapped
            if target is None:
                if job_id:
                    self._early_acks.add(job_id)
                if prediction_id:
                    self._early_acks.add(prediction_id)
                return 202, {
                    "status": "buffered",
                    "job_id": job_id,
                    "prediction_id": prediction_id,
                }
            self._records[target]["status"] = "confirmed"
            return 200, dict(self._records[target])

    def list_audits(self, workspace_id: str) -> list[dict[str, Any]]:
        with self._mu:
            return [a for a in self._audits if a.get("workspace_id") == workspace_id]


app = FastAPI(title="Replicate Prediction Orchestration Service")
_orchestrator = _JobOrchestrator()
_sync_barriers: dict[str, threading.Barrier] = {}
_sync_lock = threading.Lock()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/predictions")
def get_predictions(workspace_id: str) -> dict[str, Any]:
    try:
        items, pages = _orchestrator.enumerate_predictions(workspace_id)
    except (AdapterProtocolError, httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"workspace_id": workspace_id, "predictions": items, "pages_fetched": pages}


@app.post("/api/jobs")
def post_jobs(
    body: dict[str, Any] = Body(...),
    x_workspace_id: str = Header(alias="X-Workspace-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = _orchestrator.create_and_dispatch(
            workspace_id=x_workspace_id,
            job_id=body["job_id"],
            version=body["version"],
            idempotency_key=idem_key,
            input_payload=body.get("input"),
            current_status=body.get("current_status", "starting"),
            target_status=body.get("target_status", "processing"),
            artifact_path=body.get("artifact_path"),
            audit_context=body.get("audit_context"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (AdapterProtocolError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.get("/api/jobs/{job_id}")
def get_job(
    job_id: str,
    x_workspace_id: str | None = Header(default=None, alias="X-Workspace-Id"),
):
    try:
        return _orchestrator.read_job(job_id, x_workspace_id or "")
    except KeyError:
        raise HTTPException(status_code=404, detail="job not found")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))


@app.post("/api/webhooks/replicate")
async def post_webhook_replicate(
    request: Request,
    webhook_id: str | None = Header(default=None, alias="webhook-id"),
    webhook_timestamp: str | None = Header(default=None, alias="webhook-timestamp"),
    webhook_signature: str | None = Header(default=None, alias="webhook-signature"),
):
    raw = await request.body()
    if not verify_replicate_webhook(raw, webhook_id, webhook_timestamp, webhook_signature):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    body = await request.json()
    status, payload = _orchestrator.ingest_webhook(
        job_id=body.get("job_id"),
        prediction_id=body.get("prediction_id") or body.get("id"),
    )
    return JSONResponse(status_code=status, content=payload)


@app.post("/api/artifacts/validate")
def post_artifacts_validate(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        norm = validate_artifact_path(body.get("path", ""))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"valid": True, "normalized_path": norm}


@app.post("/api/credits/seed")
def post_credits_seed(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        bal = _orchestrator.credits.seed(body["workspace_id"], int(body["amount"]))
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"workspace_id": body["workspace_id"], "balance": bal}


@app.post("/api/credits/debit")
def post_credits_debit(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _sync_lock:
            b = _sync_barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=0.3)
                _sync_barriers[sync_key] = b

        def _bhook() -> None:
            try:
                b.wait()
            except threading.BrokenBarrierError:
                pass

        hook = _bhook
    try:
        ok, rem = _orchestrator.credits.debit(
            body["workspace_id"],
            body.get("amount", 1),
            pre_commit_hook=hook,
        )
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": rem}


@app.get("/api/audit")
def get_audit(workspace_id: str) -> dict[str, Any]:
    return {"workspace_id": workspace_id, "entries": _orchestrator.list_audits(workspace_id)}
