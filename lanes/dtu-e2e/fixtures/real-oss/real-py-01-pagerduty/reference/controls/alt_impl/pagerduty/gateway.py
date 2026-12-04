from __future__ import annotations

import os
import threading
import time
from typing import Any

import httpx
from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .domain import (
    MAX_JSON_DEPTH,
    EscalationBudgetLedger,
    authorize_incident_access,
    check_json_depth,
    normalize_routing_key,
    redact_incident_audit,
    validate_escalation_transition,
    verify_pagerduty_signature,
)

app = FastAPI(title="Alt PagerDuty Gateway")
_ledger = EscalationBudgetLedger()
_etag_cache: dict[tuple[str, str], tuple[str, list[dict[str, Any]], str | None]] = {}
_dispatches: dict[str, dict[str, Any]] = {}
_buffered: set[str] = set()
_audits: list[dict[str, Any]] = []
_mu = threading.Lock()
_barriers: dict[str, threading.Barrier] = {}


class _UpstreamErr(RuntimeError):
    pass


def _rest_base() -> str:
    return os.environ.get("DTU_PAGERDUTY_REST_BASE_URL", "").rstrip("/")


def _events_base() -> str:
    return os.environ.get("DTU_PAGERDUTY_EVENTS_BASE_URL", "").rstrip("/")


def _wait_retry_after(resp: httpx.Response) -> None:
    try:
        delay = min(10.0, max(0.0, float(resp.headers.get("Retry-After", "0.02"))))
    except ValueError:
        delay = 0.02
    if delay > 0:
        time.sleep(delay)


def _fetch_all_incidents(service_id: str) -> tuple[list[dict[str, Any]], int]:
    out: list[dict[str, Any]] = []
    cursor: str | None = None
    seen: set[str] = set()
    pages = 0
    while True:
        if pages >= 100:
            raise _UpstreamErr("max pages exceeded")
        params: dict[str, str] = {"service_id": service_id}
        if cursor is not None:
            params["cursor"] = cursor
        slot = (service_id, cursor or "")
        headers = {"Accept": "application/json; charset=utf-8"}
        with _mu:
            cached = _etag_cache.get(slot)
        if cached is not None:
            headers["If-None-Match"] = cached[0]
        resp = None
        for _ in range(6):
            resp = httpx.get(f"{_rest_base()}/incidents", params=params, headers=headers, timeout=5.0)
            if resp.status_code != 429:
                break
            _wait_retry_after(resp)
        assert resp is not None
        pages += 1
        if resp.status_code == 304 and cached is not None:
            rows = [dict(r) for r in cached[1]]
            nxt = cached[2]
        else:
            if resp.status_code >= 400:
                raise _UpstreamErr(f"HTTP {resp.status_code}")
            ctype = resp.headers.get("Content-Type", "").lower()
            if "application/json" not in ctype:
                raise _UpstreamErr(f"bad content-type {ctype!r}")
            try:
                doc = resp.json()
            except ValueError as exc:
                raise _UpstreamErr("bad json") from exc
            if not isinstance(doc, dict) or (isinstance(doc.get("errors"), list) and len(doc["errors"]) > 0):
                raise _UpstreamErr("partial error envelope")
            raw_rows = doc.get("incidents", [])
            if not isinstance(raw_rows, list) or not all(isinstance(r, dict) for r in raw_rows):
                raise _UpstreamErr("incidents must be a list of objects")
            rows = [dict(r) for r in raw_rows]
            nxt = doc.get("next_cursor")
            etag = resp.headers.get("ETag")
            if etag:
                with _mu:
                    _etag_cache[slot] = (etag, [dict(r) for r in rows], nxt)
        out.extend(rows)
        if not nxt:
            break
        if nxt in seen:
            raise _UpstreamErr("repeated cursor")
        seen.add(nxt)
        cursor = nxt
    return out, pages


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/incidents")
def get_incidents(service_id: str) -> dict[str, Any]:
    try:
        items, pages = _fetch_all_incidents(service_id)
    except (_UpstreamErr, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return {"service_id": service_id, "incidents": items, "pages_fetched": pages}


@app.post("/api/incidents/dispatch")
def post_incident_dispatch(
    body: dict[str, Any] = Body(...),
    x_team_id: str = Header(alias="X-Team-Id"),
    idem_key: str = Header(alias="Idempotency-Key"),
):
    try:
        if not x_team_id or x_team_id != x_team_id.strip():
            raise ValueError("invalid team_id")
        did = str(body["dispatch_id"])
        sid = str(body["service_id"])
        title = str(body["title"])
        norm_rk = normalize_routing_key(body["routing_key"])
        cur_st = str(body.get("current_status", "triggered"))
        tgt_st = str(body.get("target_status", "acknowledged"))
        urgency = str(body.get("urgency", "high"))
        severity = str(body.get("severity", "critical"))
        validate_escalation_transition(cur_st, tgt_st)
        if body.get("custom_details") is not None:
            check_json_depth(body["custom_details"], MAX_JSON_DEPTH)
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    resp = None
    for _ in range(6):
        resp = httpx.post(
            f"{_rest_base()}/incidents",
            json={"incident": {"id": did, "service_id": sid, "team_id": x_team_id, "title": title, "urgency": urgency, "status": tgt_st, "routing_key": norm_rk}},
            headers={"Idempotency-Key": idem_key, "Content-Type": "application/json; charset=utf-8"},
            timeout=5.0,
        )
        if resp.status_code != 429:
            break
        _wait_retry_after(resp)
    assert resp is not None
    if resp.status_code >= 400:
        try:
            err = resp.json() if resp.content else {}
        except ValueError:
            err = {"raw": resp.text}
        return JSONResponse(status_code=502 if resp.status_code >= 500 else resp.status_code, content=err)
    if resp.status_code == 200:
        with _mu:
            existing = _dispatches.get(did)
            if existing is not None and existing.get("status") not in ("rolled_back", "rollback_failed"):
                return JSONResponse(status_code=200, content=dict(existing))
    try:
        ev = httpx.post(
            f"{_events_base()}/v2/enqueue",
            json={"routing_key": norm_rk, "event_action": "trigger", "dedup_key": did, "payload": {"summary": title, "source": sid, "severity": severity, "custom_details": body.get("custom_details") or {}}},
            headers={"Idempotency-Key": idem_key, "Content-Type": "application/json; charset=utf-8"},
            timeout=5.0,
        )
        ev_status = ev.status_code
    except httpx.HTTPError:
        ev_status = 503
    if ev_status not in (200, 202):
        rolled_back = False
        for _ in range(6):
            try:
                rb = httpx.post(f"{_rest_base()}/incidents/{did}/rollback", timeout=5.0)
            except httpx.HTTPError:
                rolled_back = False
                break
            if rb.status_code != 429:
                rolled_back = rb.status_code < 400
                break
            _wait_retry_after(rb)
        rec = {
            "dispatch_id": did,
            "team_id": x_team_id,
            "service_id": sid,
            "title": title,
            "urgency": urgency,
            "target_status": tgt_st,
            "status": "rolled_back" if rolled_back else "rollback_failed",
        }
        with _mu:
            _dispatches[did] = rec
        return JSONResponse(status_code=502, content=rec)
    with _mu:
        confirmed = did in _buffered
        _buffered.discard(did)
        rec = {"dispatch_id": did, "team_id": x_team_id, "service_id": sid, "title": title, "urgency": urgency, "target_status": tgt_st, "status": "confirmed" if confirmed else "dispatched"}
        _dispatches[did] = rec
    return JSONResponse(status_code=200, content=rec)


@app.post("/api/incidents/inspect")
def post_incident_inspect(body: dict[str, Any] = Body(...), x_team_id: str = Header(alias="X-Team-Id")) -> dict[str, Any]:
    try:
        if body.get("routing_key") is not None:
            normalize_routing_key(body["routing_key"])
        if body.get("custom_details") is not None:
            check_json_depth(body["custom_details"], MAX_JSON_DEPTH)
        rows, _ = _fetch_all_incidents(body["service_id"])
        found = next((r for r in rows if r.get("id") == body["incident_id"]), None)
        if found is None:
            raise HTTPException(status_code=404, detail="incident not found")
        auth = authorize_incident_access(found, requester_team=x_team_id)
        audit = redact_incident_audit({"team_id": x_team_id, "service_id": body["service_id"], "incident_id": body["incident_id"], "context": body.get("audit_context") or {}})
        with _mu:
            _audits.append(audit)
        return {"incident": auth, "audit": audit}
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except (_UpstreamErr, httpx.HTTPError) as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/api/incidents/{dispatch_id}")
def get_incident_dispatch(dispatch_id: str) -> dict[str, Any]:
    with _mu:
        rec = _dispatches.get(dispatch_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="dispatch not found")
    return dict(rec)


@app.post("/api/webhooks/pagerduty")
async def post_webhook_pagerduty(
    request: Request,
    x_pd_signature: str | None = Header(default=None, alias="X-PagerDuty-Signature"),
    x_pd_timestamp: str | None = Header(default=None, alias="X-PagerDuty-Timestamp"),
):
    raw = await request.body()
    if not verify_pagerduty_signature(raw, x_pd_signature, x_pd_timestamp):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    try:
        doc = await request.json()
        check_json_depth(doc, MAX_JSON_DEPTH)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    did = str(doc["dispatch_id"])
    with _mu:
        if did not in _dispatches:
            _buffered.add(did)
            return JSONResponse(status_code=202, content={"status": "buffered", "dispatch_id": did})
        _dispatches[did]["status"] = "confirmed"
        return JSONResponse(status_code=200, content=dict(_dispatches[did]))


@app.post("/api/budgets/seed")
def post_budgets_seed(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    try:
        tid = str(body["team_id"])
        return {"team_id": tid, "balance": _ledger.seed(tid, body["amount"])}
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/budgets/claim")
def post_budgets_claim(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    sync_key = body.get("sync_key")
    sync_parties = int(body.get("sync_parties", 0))
    hook = None
    if sync_key and sync_parties >= 2:
        with _mu:
            b = _barriers.get(sync_key)
            if b is None:
                b = threading.Barrier(sync_parties, timeout=0.30)
                _barriers[sync_key] = b
        def _bhook() -> None:
            try:
                b.wait()
            except threading.BrokenBarrierError:
                pass
        hook = _bhook
    try:
        tid = str(body["team_id"])
        ok, rem = _ledger.claim(tid, body.get("amount", 1), pre_commit_hook=hook)
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"allowed": ok, "remaining": rem}


@app.get("/api/audit")
def get_audit(team_id: str) -> dict[str, Any]:
    with _mu:
        return {"team_id": team_id, "entries": [e for e in _audits if e.get("team_id") == team_id]}
