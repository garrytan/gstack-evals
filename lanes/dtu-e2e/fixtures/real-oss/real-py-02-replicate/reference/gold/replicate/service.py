from __future__ import annotations

import threading
from typing import Any

import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from replicate._wire_client import CallbackSinkClient, ReplicateWireClient, UpstreamWireError
from replicate.domain import (
    ComputeCreditLedger,
    authorize_job_access,
    check_json_depth,
    redact_job_audit,
    validate_artifact_path,
    validate_job_transition,
    verify_replicate_webhook,
)


class PredictionJobService:
    def __init__(
        self,
        replicate_wire: ReplicateWireClient | None = None,
        callback_sink: CallbackSinkClient | None = None,
        ledger: ComputeCreditLedger | None = None,
    ) -> None:
        self.replicate_wire = replicate_wire or ReplicateWireClient()
        self.callback_sink = callback_sink or CallbackSinkClient()
        self.ledger = ledger or ComputeCreditLedger()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.jobs_by_prediction: dict[str, str] = {}
        self.pending_confirmations: set[str] = set()
        self.audit_log: list[dict[str, Any]] = []
        self._state_lock = threading.Lock()

    def list_predictions(self, workspace_id: str) -> tuple[list[dict[str, Any]], int]:
        return self.replicate_wire.fetch_predictions(workspace_id)

    def submit_job(
        self,
        *,
        workspace_id: str,
        job_id: str,
        version: str,
        idem_key: str,
        input_payload: dict[str, Any] | None = None,
        current_status: str = "starting",
        target_status: str = "processing",
        artifact_path: str | None = None,
        audit_context: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        if artifact_path is not None:
            artifact_path = validate_artifact_path(artifact_path)
        if input_payload is not None:
            check_json_depth(input_payload)
        validate_job_transition(current_status, target_status)

        status, created = self.replicate_wire.create_prediction(
            {
                "workspace_id": workspace_id,
                "job_id": job_id,
                "version": version,
                "input": input_payload or {},
            },
            idem_key,
        )
        if status == 409:
            return 409, created
        if status >= 400:
            return (502 if status >= 500 else status), created
        if status == 200:
            with self._state_lock:
                existing = self.jobs.get(job_id)
                if existing is not None and existing.get("status") not in ("canceled", "cancel_failed"):
                    return 200, dict(existing)

        prediction_id = str(created.get("id") or f"pred-{job_id}")
        audit = redact_job_audit(
            {
                "workspace_id": workspace_id,
                "job_id": job_id,
                "prediction_id": prediction_id,
                "version": version,
                "context": audit_context or {},
            }
        )

        cb_status, _ = self.callback_sink.send_callback(
            {
                "job_id": job_id,
                "prediction_id": prediction_id,
                "workspace_id": workspace_id,
                "version": version,
                "event": "prediction.dispatched",
            },
            idem_key,
        )
        if cb_status not in (200, 202):
            was_canceled = self.replicate_wire.cancel_prediction(prediction_id)
            rec: dict[str, Any] = {
                "job_id": job_id,
                "prediction_id": prediction_id,
                "workspace_id": workspace_id,
                "version": version,
                "status": "canceled" if was_canceled else "cancel_failed",
                "audit": audit,
            }
            if artifact_path is not None:
                rec["artifact_path"] = artifact_path
            with self._state_lock:
                self.jobs[job_id] = rec
                self.jobs_by_prediction[prediction_id] = job_id
                self.audit_log.append(audit)
            return 502, rec

        with self._state_lock:
            was_confirmed = (
                job_id in self.pending_confirmations
                or prediction_id in self.pending_confirmations
            )
            self.pending_confirmations.discard(job_id)
            self.pending_confirmations.discard(prediction_id)
            rec = {
                "job_id": job_id,
                "prediction_id": prediction_id,
                "workspace_id": workspace_id,
                "version": version,
                "status": "confirmed" if was_confirmed else "dispatched",
                "audit": audit,
            }
            if artifact_path is not None:
                rec["artifact_path"] = artifact_path
            self.jobs[job_id] = rec
            self.jobs_by_prediction[prediction_id] = job_id
            self.audit_log.append(audit)
        return 200, rec

    def get_job(self, job_id: str, requester_workspace: str) -> dict[str, Any]:
        with self._state_lock:
            rec = self.jobs.get(job_id)
        if rec is None:
            raise KeyError(job_id)
        authorize_job_access(rec, requester_workspace)
        return dict(rec)

    def handle_webhook_event(
        self,
        *,
        job_id: str | None = None,
        prediction_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        with self._state_lock:
            resolved_job_id = job_id if (job_id and job_id in self.jobs) else None
            if resolved_job_id is None and prediction_id:
                cand = self.jobs_by_prediction.get(prediction_id)
                if cand and cand in self.jobs:
                    resolved_job_id = cand
            if resolved_job_id is None:
                if job_id:
                    self.pending_confirmations.add(job_id)
                if prediction_id:
                    self.pending_confirmations.add(prediction_id)
                return 202, {
                    "status": "buffered",
                    "job_id": job_id,
                    "prediction_id": prediction_id,
                }
            self.jobs[resolved_job_id]["status"] = "confirmed"
            return 200, dict(self.jobs[resolved_job_id])

    def get_audit(self, workspace_id: str) -> list[dict[str, Any]]:
        with self._state_lock:
            return [e for e in self.audit_log if e.get("workspace_id") == workspace_id]


app = FastAPI(title="Replicate Prediction Orchestration Service")
service = PredictionJobService()
_barriers: dict[str, threading.Barrier] = {}
_barriers_lock = threading.Lock()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/predictions")
def get_predictions(workspace_id: str) -> dict[str, Any]:
    try:
        predictions, pages = service.list_predictions(workspace_id)
    except (UpstreamWireError, httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {
        "workspace_id": workspace_id,
        "predictions": predictions,
        "pages_fetched": pages,
    }


@app.post("/api/jobs")
def post_jobs(
    body: dict[str, Any] = Body(...),
    x_workspace_id: str = Header(alias="X-Workspace-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        status, payload = service.submit_job(
            workspace_id=x_workspace_id,
            job_id=body["job_id"],
            version=body["version"],
            idem_key=idem_key,
            input_payload=body.get("input"),
            current_status=body.get("current_status", "starting"),
            target_status=body.get("target_status", "processing"),
            artifact_path=body.get("artifact_path"),
            audit_context=body.get("audit_context"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (UpstreamWireError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return JSONResponse(status_code=status, content=payload)


@app.get("/api/jobs/{job_id}")
def get_job(
    job_id: str,
    x_workspace_id: str | None = Header(default=None, alias="X-Workspace-Id"),
):
    try:
        return service.get_job(job_id, x_workspace_id or "")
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
    status, payload = service.handle_webhook_event(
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
        bal = service.ledger.seed(body["workspace_id"], int(body["amount"]))
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"workspace_id": body["workspace_id"], "balance": bal}


@app.post("/api/credits/debit")
def post_credits_debit(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _barriers_lock:
            b = _barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=0.3)
                _barriers[sync_key] = b

        def _bhook() -> None:
            try:
                b.wait()
            except threading.BrokenBarrierError:
                pass

        hook = _bhook
    try:
        ok, remaining = service.ledger.debit(
            body["workspace_id"],
            body.get("amount", 1),
            pre_commit_hook=hook,
        )
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": remaining}


@app.get("/api/audit")
def get_audit(workspace_id: str) -> dict[str, Any]:
    return {"workspace_id": workspace_id, "entries": service.get_audit(workspace_id)}
