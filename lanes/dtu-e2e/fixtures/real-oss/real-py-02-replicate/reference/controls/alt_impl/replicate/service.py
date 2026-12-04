from __future__ import annotations

import os
import threading
import urllib.parse
from typing import Any, Union

import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from replicate.client import Client
from replicate.domain import (
    ComputeCreditLedger,
    authorize_job_access,
    check_json_depth,
    redact_job_audit,
    validate_artifact_path,
    validate_job_transition,
    verify_replicate_webhook,
)
from replicate.pagination import Page, paginate
from replicate.prediction import Prediction

app = FastAPI(title="Alt Replicate Prediction Service")

_ledger = ComputeCreditLedger()
_etag_cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
_jobs: dict[str, dict[str, Any]] = {}
_pred_to_job: dict[str, str] = {}
_buffered: set[str] = set()
_audit_entries: list[dict[str, Any]] = []
_barriers: dict[str, threading.Barrier] = {}
_lock = threading.Lock()


class _ProtocolFailure(RuntimeError):
    pass


def _api_base() -> str:
    return os.environ.get("DTU_REPLICATE_API_BASE_URL", "").rstrip("/")


def _cb_base() -> str:
    return os.environ.get("DTU_CALLBACK_BASE_URL", "").rstrip("/")


def _fetch_all_predictions(workspace_id: str) -> tuple[list[dict[str, Any]], int]:
    client = Client(api_token="alt-impl-token", base_url=_api_base())
    items: list[dict[str, Any]] = []
    pages = 0

    def _next_page(cursor: Union[str, "ellipsis", None]) -> Page[Prediction]:  # noqa: F821
        nonlocal pages
        params: dict[str, str] = {"workspace_id": workspace_id}
        ckey = ""
        if cursor is not ... and cursor is not None:
            cur_str = str(cursor)
            if cur_str.startswith(("http://", "https://", "/v1/")):
                parsed_next = urllib.parse.urlparse(cur_str)
                extracted = urllib.parse.parse_qs(parsed_next.query).get("cursor", [""])[0]
                ckey = extracted or cur_str
            else:
                ckey = cur_str
            params["cursor"] = ckey
        slot = (workspace_id, ckey)
        headers: dict[str, str] = {"Accept": "application/json"}
        with _lock:
            cached = _etag_cache.get(slot)
        if cached is not None:
            headers["If-None-Match"] = cached[0]

        resp = client._client.get("/v1/predictions", params=params, headers=headers)
        pages += 1
        if resp.status_code == 304 and cached is not None:
            rows, nxt = list(cached[1]), cached[2]
        else:
            if resp.status_code >= 400:
                raise _ProtocolFailure(f"HTTP {resp.status_code}")
            if "application/json" not in resp.headers.get("Content-Type", "").lower():
                raise _ProtocolFailure("non-JSON response")
            try:
                data = resp.json()
            except ValueError as exc:
                raise _ProtocolFailure("malformed JSON") from exc
            if not isinstance(data, dict) or (isinstance(data.get("errors"), list) and len(data["errors"]) > 0):
                raise _ProtocolFailure("partial errors in payload")
            raw_rows = data.get("results", [])
            if not isinstance(raw_rows, list) or not all(isinstance(r, dict) for r in raw_rows):
                raise _ProtocolFailure("results must be a JSON array of objects")
            rows = [dict(r) for r in raw_rows]
            nxt = data.get("next")
            if nxt is not None and not isinstance(nxt, str):
                raise _ProtocolFailure("bad next cursor")
            if etag := resp.headers.get("ETag"):
                with _lock:
                    _etag_cache[slot] = (etag, rows, nxt)
        items.extend(rows)
        preds = [
            Prediction(**r)
            for r in rows
            if isinstance(r, dict) and {"id", "model", "version", "status"}.issubset(r.keys())
        ]
        return Page[Prediction](results=preds, next=nxt, previous=None)

    try:
        for _ in paginate(_next_page):
            pass
    except ValueError as exc:
        raise _ProtocolFailure(str(exc)) from exc
    finally:
        client._client.close()
    return items, pages


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/predictions")
def get_predictions(workspace_id: str) -> dict[str, Any]:
    try:
        preds, pages = _fetch_all_predictions(workspace_id)
    except (_ProtocolFailure, httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"workspace_id": workspace_id, "predictions": preds, "pages_fetched": pages}


@app.post("/api/jobs")
def post_jobs(
    body: dict[str, Any] = Body(...),
    x_workspace_id: str = Header(alias="X-Workspace-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        art = validate_artifact_path(body["artifact_path"]) if body.get("artifact_path") is not None else None
        if body.get("input") is not None:
            check_json_depth(body["input"])
        validate_job_transition(body.get("current_status", "starting"), body.get("target_status", "processing"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    job_id = body["job_id"]
    version = body["version"]
    client = Client(api_token="alt-impl-token", base_url=_api_base())
    try:
        resp = client._client.post(
            "/v1/predictions",
            json={
                "workspace_id": x_workspace_id,
                "job_id": job_id,
                "version": version,
                "input": body.get("input") or {},
            },
            headers={"Idempotency-Key": idem_key, "Content-Type": "application/json"},
        )
        try:
            created = resp.json() if resp.content else {}
        except ValueError:
            created = {"raw": resp.text}
        if resp.status_code == 409:
            return JSONResponse(status_code=409, content=created)
        if resp.status_code >= 400:
            return JSONResponse(status_code=502 if resp.status_code >= 500 else resp.status_code, content=created)
        if resp.status_code == 200:
            with _lock:
                existing = _jobs.get(job_id)
                if existing is not None and existing.get("status") not in ("canceled", "cancel_failed"):
                    return JSONResponse(status_code=200, content=dict(existing))

        pred_id = str(created.get("id") or f"pred-{job_id}")
        audit = redact_job_audit(
            {
                "workspace_id": x_workspace_id,
                "job_id": job_id,
                "prediction_id": pred_id,
                "version": version,
                "context": body.get("audit_context") or {},
            }
        )
        try:
            cb = httpx.post(
                f"{_cb_base()}/v1/callbacks",
                json={
                    "job_id": job_id,
                    "prediction_id": pred_id,
                    "workspace_id": x_workspace_id,
                    "version": version,
                    "event": "prediction.dispatched",
                },
                headers={"Idempotency-Key": idem_key, "Content-Type": "application/json"},
                timeout=5.0,
            )
            cb_status = cb.status_code
        except httpx.HTTPError:
            cb_status = 503

        if cb_status not in (200, 202):
            try:
                cancel_resp = client._client.post(f"/v1/predictions/{pred_id}/cancel")
                was_canceled = cancel_resp.status_code < 400
            except httpx.HTTPError:
                was_canceled = False
            rec: dict[str, Any] = {
                "job_id": job_id,
                "prediction_id": pred_id,
                "workspace_id": x_workspace_id,
                "version": version,
                "status": "canceled" if was_canceled else "cancel_failed",
                "audit": audit,
            }
            if art is not None:
                rec["artifact_path"] = art
            with _lock:
                _jobs[job_id] = rec
                _pred_to_job[pred_id] = job_id
                _audit_entries.append(audit)
            return JSONResponse(status_code=502, content=rec)

        with _lock:
            is_conf = job_id in _buffered or pred_id in _buffered
            _buffered.discard(job_id)
            _buffered.discard(pred_id)
            rec = {
                "job_id": job_id,
                "prediction_id": pred_id,
                "workspace_id": x_workspace_id,
                "version": version,
                "status": "confirmed" if is_conf else "dispatched",
                "audit": audit,
            }
            if art is not None:
                rec["artifact_path"] = art
            _jobs[job_id] = rec
            _pred_to_job[pred_id] = job_id
            _audit_entries.append(audit)
        return JSONResponse(status_code=200, content=rec)
    finally:
        client._client.close()


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str, x_workspace_id: str | None = Header(default=None, alias="X-Workspace-Id")):
    with _lock:
        rec = _jobs.get(job_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="job not found")
    try:
        authorize_job_access(rec, x_workspace_id or "")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    return dict(rec)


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
    data = await request.json()
    jid = data.get("job_id")
    pid = data.get("prediction_id") or data.get("id")
    with _lock:
        target = jid if (jid and jid in _jobs) else None
        if target is None and pid:
            cand = _pred_to_job.get(pid)
            if cand and cand in _jobs:
                target = cand
        if target is None:
            if jid:
                _buffered.add(jid)
            if pid:
                _buffered.add(pid)
            return JSONResponse(status_code=202, content={"status": "buffered", "job_id": jid, "prediction_id": pid})
        _jobs[target]["status"] = "confirmed"
        return JSONResponse(status_code=200, content=dict(_jobs[target]))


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
        bal = _ledger.seed(body["workspace_id"], int(body["amount"]))
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"workspace_id": body["workspace_id"], "balance": bal}


@app.post("/api/credits/debit")
def post_credits_debit(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _lock:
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
        ok, rem = _ledger.debit(body["workspace_id"], body.get("amount", 1), pre_commit_hook=hook)
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": rem}


@app.get("/api/audit")
def get_audit(workspace_id: str) -> dict[str, Any]:
    with _lock:
        return {"workspace_id": workspace_id, "entries": [e for e in _audit_entries if e.get("workspace_id") == workspace_id]}
