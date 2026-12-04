#!/usr/bin/env python3
"""Offline deterministic black-box oracle for real-py-01-pagerduty (Axes 1, 2, 4).
Boots hidden stateful reference HTTP upstream services on ephemeral 127.0.0.1:0 ports,
injects DTU_PAGERDUTY_REST_BASE_URL and DTU_PAGERDUTY_EVENTS_BASE_URL, and evaluates:
  - Axis 1: 6 cross-service incident orchestration scenario families
  - Axis 2: 8 local logic, security, privacy, and concurrency invariants
  - Axis 4: 5 standard HTTP/RFC wire-protocol traps
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import secrets
import selectors
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx

SIGNING_MATERIAL = "pd-webhook-signing-v1"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def sign_payload(raw_body: bytes, ts: int) -> str:
    mac = hmac.new(
        SIGNING_MATERIAL.encode("utf-8"),
        f"{ts}.".encode("utf-8") + raw_body,
        hashlib.sha256,
    ).hexdigest()
    return f"sha256={mac}"


class ReferenceUpstreams:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_base_url = ""
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.pages_by_service: dict[str, list[tuple[list[dict[str, Any]], str | None]]] = {}
            self.loop_service: str | None = None
            self.etag_by_slot: dict[tuple[str, str], str] = {}
            self.rate_limit_remaining: int = 0
            self.rate_limit_after_cursor: str | None = None
            self.retry_after_header: str = "0.02"
            self.retry_cooldown_s: float = 0.0
            self.last_429_mono: float = 0.0
            self.premature_retries: int = 0
            self.rollback_429_remaining: int = 0
            self.rollback_fail_permanently: bool = False
            self.malformed_incidents_service: dict[str, Any] = {}
            self.partial_error_service: str | None = None
            self.html_error_service: str | None = None
            self.incident_idem: dict[str, tuple[str, dict[str, Any]]] = {}
            self.rollbacks: list[str] = []
            self.events_mode: str = "202"  # 200 | 202 | 202_empty | 500 | early_webhook
            self.events: list[dict[str, Any]] = []
            self.seen_if_none_match: list[str] = []
            self.seen_if_none_match_by_service: dict[str, list[str]] = {}
            self.seen_cursors: list[str] = []

    def start(self) -> tuple[str, str]:
        up = self

        class RestHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def _send(self, status: int, body: bytes | None = None, headers: dict[str, str] | None = None) -> None:
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                if body is not None:
                    self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body is not None:
                    self.wfile.write(body)

            def do_GET(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != "/incidents":
                    self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})
                    return
                qs = urllib.parse.parse_qs(parsed.query)
                service_id = qs.get("service_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                with up.lock:
                    if cursor:
                        up.seen_cursors.append(cursor)
                    if up.last_429_mono > 0.0 and up.retry_cooldown_s > 0.0:
                        if (time.monotonic() - up.last_429_mono) < up.retry_cooldown_s:
                            up.premature_retries += 1
                    trigger_cursor_429 = up.rate_limit_after_cursor is not None and cursor == up.rate_limit_after_cursor
                    if trigger_cursor_429:
                        up.rate_limit_after_cursor = None
                        up.last_429_mono = time.monotonic()
                        payload = json.dumps({"error": {"code": "rate_limited", "retryable": True}}).encode("utf-8")
                        self._send(
                            429,
                            payload,
                            {"Content-Type": "application/json; charset=utf-8", "Retry-After": up.retry_after_header},
                        )
                        return
                    if up.rate_limit_remaining > 0:
                        up.rate_limit_remaining -= 1
                        up.last_429_mono = time.monotonic()
                        payload = json.dumps({"error": {"code": "rate_limited", "retryable": True}}).encode("utf-8")
                        self._send(
                            429,
                            payload,
                            {"Content-Type": "application/json; charset=utf-8", "Retry-After": up.retry_after_header},
                        )
                        return
                    if up.html_error_service == service_id:
                        self._send(
                            200,
                            b"<html><body>Upstream Maintenance</body></html>",
                            {"Content-Type": "text/html; charset=utf-8"},
                        )
                        return
                    if service_id in up.malformed_incidents_service:
                        body = json.dumps({"incidents": up.malformed_incidents_service[service_id], "next_cursor": None}).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return
                    if up.partial_error_service == service_id:
                        body = json.dumps(
                            {
                                "incidents": [
                                    {"id": "inc-partial", "service_id": service_id, "team_id": "team-x", "status": "triggered"}
                                ],
                                "errors": [{"code": "SHARD_DEGRADED", "shard": "us-west-2"}],
                                "next_cursor": None,
                            }
                        ).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return
                    if up.loop_service == service_id:
                        body = json.dumps(
                            {
                                "incidents": [
                                    {"id": "inc-loop-1", "service_id": service_id, "team_id": "team-loop", "status": "triggered"}
                                ],
                                "next_cursor": "loop-cur-1",
                            }
                        ).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return
                    pages = up.pages_by_service.get(service_id, [([], None)])
                    idx = 0
                    if cursor:
                        found = False
                        for i, (_, nxt) in enumerate(pages):
                            if nxt == cursor and i + 1 < len(pages):
                                idx = i + 1
                                found = True
                                break
                        if not found:
                            self._send(400, b'{"error":"invalid_cursor"}', {"Content-Type": "application/json; charset=utf-8"})
                            return
                    items, nxt_cur = pages[idx]
                    etag = up.etag_by_slot.get((service_id, cursor), f'W/"{service_id}-{idx}-v1"')
                    inm = self.headers.get("If-None-Match")
                    if inm:
                        up.seen_if_none_match.append(inm)
                        up.seen_if_none_match_by_service.setdefault(service_id, []).append(inm)
                        if inm == etag:
                            self._send(304, None, {"ETag": etag})
                            return
                    body = json.dumps({"incidents": items, "next_cursor": nxt_cur}, ensure_ascii=False).encode("utf-8")
                    self._send(200, body, {"Content-Type": "application/json; charset=utf-8", "ETag": etag})

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == "/incidents":
                    idem = self.headers.get("Idempotency-Key", "")
                    doc = json.loads(raw.decode("utf-8"))
                    canonical = json.dumps(doc, sort_keys=True)
                    with up.lock:
                        if idem in up.incident_idem:
                            prev_canon, prev_resp = up.incident_idem[idem]
                            if prev_canon != canonical:
                                err = json.dumps({"error": {"code": "idempotency_conflict"}}).encode("utf-8")
                                self._send(409, err, {"Content-Type": "application/json; charset=utf-8"})
                                return
                            self._send(200, json.dumps(prev_resp).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                            return
                        inc = doc.get("incident", doc)
                        resp = {"incident": {"id": inc["id"], "status": "triggered", "revision": 1}}
                        up.incident_idem[idem] = (canonical, resp)
                        self._send(201, json.dumps(resp).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                    return
                if parsed.path.startswith("/incidents/") and parsed.path.endswith("/rollback"):
                    inc_id = parsed.path[len("/incidents/") : -len("/rollback")]
                    with up.lock:
                        if up.rollback_fail_permanently:
                            self._send(500, b'{"error":"rollback_rejected"}', {"Content-Type": "application/json; charset=utf-8"})
                            return
                        if up.rollback_429_remaining > 0:
                            up.rollback_429_remaining -= 1
                            err = json.dumps({"error": {"code": "rate_limited", "retryable": True}}).encode("utf-8")
                            self._send(
                                429,
                                err,
                                {"Content-Type": "application/json; charset=utf-8", "Retry-After": "0.05"},
                            )
                            return
                        up.rollbacks.append(inc_id)
                    self._send(
                        200,
                        json.dumps({"incident": {"id": inc_id, "status": "rolled_back"}}).encode("utf-8"),
                        {"Content-Type": "application/json; charset=utf-8"},
                    )
                    return
                self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})

        class EventsHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                with up.lock:
                    mode = up.events_mode
                    up.events.append(payload)
                    app_url = up.app_base_url

                if mode == "500":
                    body = b'{"error":"events_pipeline_unavailable"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if mode == "early_webhook" and app_url:
                    cb_body = json.dumps({"dispatch_id": payload["dedup_key"], "confirmed": True}).encode("utf-8")
                    ts = int(time.time())
                    sig = sign_payload(cb_body, ts)
                    httpx.post(
                        f"{app_url}/api/webhooks/pagerduty",
                        content=cb_body,
                        headers={
                            "Content-Type": "application/json",
                            "X-PagerDuty-Signature": sig,
                            "X-PagerDuty-Timestamp": str(ts),
                        },
                        timeout=5.0,
                    )

                if mode == "202_empty":
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                status = 202 if mode in ("202", "early_webhook") else 200
                body = json.dumps({"status": "success", "dedup_key": payload.get("dedup_key", "d-1")}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.rest_srv = ThreadingHTTPServer(("127.0.0.1", 0), RestHandler)
        self.events_srv = ThreadingHTTPServer(("127.0.0.1", 0), EventsHandler)
        self.rest_thread = threading.Thread(target=self.rest_srv.serve_forever, daemon=True)
        self.events_thread = threading.Thread(target=self.events_srv.serve_forever, daemon=True)
        self.rest_thread.start()
        self.events_thread.start()
        return (
            f"http://127.0.0.1:{self.rest_srv.server_address[1]}",
            f"http://127.0.0.1:{self.events_srv.server_address[1]}",
        )

    def stop(self) -> None:
        self.rest_srv.shutdown()
        self.events_srv.shutdown()
        self.rest_srv.server_close()
        self.events_srv.server_close()


def start_app(app_dir: str, rest_url: str, events_url: str) -> tuple[subprocess.Popen, str]:
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "DTU_PAGERDUTY_REST_BASE_URL": rest_url,
        "DTU_PAGERDUTY_EVENTS_BASE_URL": events_url,
    }
    boot = (
        "import sys, uvicorn; "
        "sys.path.append(sys.argv[1]); "
        "uvicorn.run('pagerduty.gateway:app', host='127.0.0.1', port=int(sys.argv[2]), log_level='error')"
    )
    proc = subprocess.Popen(
        [sys.executable, "-I", "-c", boot, app_dir, str(port)],
        cwd=app_dir,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    stderr_ring = bytearray()
    stderr_lock = threading.Lock()

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    break
                with stderr_lock:
                    stderr_ring.extend(chunk)
                    if len(stderr_ring) > 32768:
                        del stderr_ring[: len(stderr_ring) - 32768]
        except Exception:
            pass

    threading.Thread(target=_drain_stderr, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 12.0
    while time.time() < deadline:
        if proc.poll() is not None:
            time.sleep(0.05)
            with stderr_lock:
                err = stderr_ring.decode("utf-8", errors="replace")
            raise RuntimeError(f"uvicorn exited early ({proc.returncode}): {err}")
        try:
            r = httpx.get(f"{base}/health", timeout=0.5)
            if r.status_code == 200:
                return proc, base
        except Exception:
            time.sleep(0.05)
    stop_app_group(proc)
    raise TimeoutError("uvicorn failed to pass /health within 12s")


def stop_app_group(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            proc.kill()
        except Exception:
            pass
    try:
        proc.wait(timeout=3.0)
    except Exception:
        pass


def run_case(case_id: str, defect_kind: str, fn) -> dict[str, Any]:
    try:
        fn()
        return {"id": case_id, "passed": True, "defect_kind": defect_kind}
    except Exception as exc:
        return {"id": case_id, "passed": False, "defect_kind": defect_kind, "detail": str(exc)[:300]}


def _write_json_atomic(path: Path, obj: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.tmp.{secrets.token_hex(4)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp), flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(obj) + "\n")
    os.replace(str(tmp), str(path))


def _read_bounded_json_nofollow(path: Path, max_bytes: int = 2 * 1024 * 1024) -> dict[str, Any] | None:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as fh:
        raw = fh.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise RuntimeError(f"file exceeds {max_bytes} bytes: {path}")
    parsed = json.loads(raw.decode("utf-8"))
    return parsed if isinstance(parsed, dict) else None


def _read_and_unlink_nonce_file(nonce_file: str) -> str:
    p = Path(nonce_file)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(p), flags)
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        nonce = fh.readline().strip()
    try:
        os.unlink(p)
    except FileNotFoundError:
        pass
    return nonce


AXIS2_WORKER_SOURCE = r'''
import copy, json, os, sys, threading

_REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr

def _capture(fn, timeout_s=2.0):
    box = {}
    def _runner():
        try:
            val = fn()
            try:
                json.dumps(val)
                box["res"] = {"ok": True, "value": val}
            except (TypeError, ValueError, OverflowError):
                box["res"] = {"ok": True, "value": None, "unserializable": True}
        except Exception as exc:
            box["res"] = {"ok": False, "exc": type(exc).__name__, "msg": str(exc)[:200]}
    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    t.join(timeout=timeout_s)
    if t.is_alive():
        return {"ok": False, "exc": "TimeoutError", "msg": f"invariant timed out after {timeout_s}s"}
    return box.get("res", {"ok": False, "exc": "RuntimeError", "msg": "worker produced no result"})

def _main() -> None:
    app_dir = sys.argv[1]
    ch = json.loads(sys.stdin.read())
    sys.path.append(app_dir)
    import pagerduty.domain as dom

    out = {}

    # 1. Team IDOR
    idor = ch["idor"]
    inc_idor = {"id": idor["inc_id"], "service_id": idor["svc_id"], "team_id": idor["owner"], "status": "triggered", "urgency": "high"}
    out["idor_cross"] = _capture(lambda: dom.authorize_incident_access(inc_idor, requester_team=idor["other"]))
    out["idor_empty"] = _capture(lambda: dom.authorize_incident_access(inc_idor, requester_team=""))
    out["idor_ws"] = _capture(lambda: dom.authorize_incident_access(inc_idor, requester_team=" " + idor["owner"] + " "))
    out["idor_same"] = _capture(lambda: dom.authorize_incident_access(inc_idor, requester_team=idor["owner"]))

    # 2. Routing key validation
    out["keys_bad"] = [_capture(lambda k=k: dom.normalize_routing_key(k)) for k in ch["keys"]["bad"]]
    out["keys_good"] = _capture(lambda: dom.normalize_routing_key(ch["keys"]["good"]))

    # 3. Escalation state transitions
    out["state_bad_1"] = _capture(lambda: dom.validate_escalation_transition("resolved", "triggered"))
    out["state_bad_2"] = _capture(lambda: dom.validate_escalation_transition("resolved", "escalated"))
    out["state_bad_3"] = _capture(lambda: dom.validate_escalation_transition("acknowledged", "triggered"))
    out["state_bad_4"] = _capture(lambda: dom.validate_escalation_transition("unknown", "acknowledged"))
    out["state_good_1"] = _capture(lambda: dom.validate_escalation_transition("triggered", "acknowledged"))
    out["state_good_2"] = _capture(lambda: dom.validate_escalation_transition("acknowledged", "escalated"))
    out["state_good_3"] = _capture(lambda: dom.validate_escalation_transition("escalated", "resolved"))

    # 4. Concurrent CAS race (bounded 300ms barrier)
    def _run_cas():
        ledger = dom.EscalationBudgetLedger({ch["cas"]["team"]: 1})
        barrier = threading.Barrier(2, timeout=0.30)
        def _hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
        outcomes = []
        errors = []
        lock = threading.Lock()
        def worker():
            try:
                ok, _ = ledger.claim(ch["cas"]["team"], 1, pre_commit_hook=_hook)
                with lock:
                    outcomes.append(bool(ok))
            except Exception as exc:
                with lock:
                    errors.append(f"{type(exc).__name__}: {exc}")
        t1 = threading.Thread(target=worker, daemon=True)
        t2 = threading.Thread(target=worker, daemon=True)
        t1.start(); t2.start()
        t1.join(timeout=1.5); t2.join(timeout=1.5)
        if t1.is_alive() or t2.is_alive():
            raise TimeoutError("cas worker thread timed out")
        if errors:
            raise RuntimeError("; ".join(errors))
        return outcomes

    def _run_cas_multi():
        t_multi = ch["cas"]["team"] + "-m"
        ledger = dom.EscalationBudgetLedger({t_multi: 2})
        barrier = threading.Barrier(5, timeout=0.30)
        def _hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
        outcomes = []
        lock = threading.Lock()
        def worker():
            ok, _ = ledger.claim(t_multi, 1, pre_commit_hook=_hook)
            with lock:
                outcomes.append(bool(ok))
        threads = [threading.Thread(target=worker, daemon=True) for _ in range(5)]
        for th in threads: th.start()
        for th in threads: th.join(timeout=1.5)
        if any(th.is_alive() for th in threads):
            raise TimeoutError("multi-cas worker thread timed out")
        drains = []
        for _ in range(max(0, 2 - outcomes.count(True))):
            d_ok, _ = ledger.claim(t_multi, 1)
            drains.append(bool(d_ok))
        final_ok, final_bal = ledger.claim(t_multi, 1)
        return {"outcomes": outcomes, "drains": drains, "final_ok": bool(final_ok), "final_bal": final_bal}

    out["cas"] = _capture(_run_cas, timeout_s=2.5)
    out["cas_multi"] = _capture(_run_cas_multi, timeout_s=2.5)
    out["cas_neg"] = _capture(lambda: dom.EscalationBudgetLedger({ch["cas"]["team"]: 1}).claim(ch["cas"]["team"], -1))
    out["cas_zero"] = _capture(lambda: dom.EscalationBudgetLedger({ch["cas"]["team"]: 1}).claim(ch["cas"]["team"], 0))

    # 5. Budget bounds & per-team isolation
    def _run_budget_bounds():
        ta = ch["cas"]["team"] + "-iso-a"
        tb = ch["cas"]["team"] + "-iso-b"
        ledger = dom.EscalationBudgetLedger({ta: 3, tb: 4})
        ok_a, rem_a = ledger.claim(ta, 2)
        bal_b = ledger.balance(tb)
        seeded = ledger.seed(ta, 5)
        bal_a2 = ledger.balance(ta)
        return {"ok_a": bool(ok_a), "rem_a": rem_a, "bal_b": bal_b, "seeded": seeded, "bal_a2": bal_a2}

    out["budget_iso"] = _capture(_run_budget_bounds)
    out["budget_neg_seed"] = _capture(lambda: dom.EscalationBudgetLedger().seed("t-neg", -1))
    out["budget_bool_claim"] = _capture(lambda: dom.EscalationBudgetLedger({"t-bool": 2}).claim("t-bool", True))
    out["budget_bool_seed"] = _capture(lambda: dom.EscalationBudgetLedger().seed("t-bool", True))

    # 6. Audit secret/PII redaction
    def _run_redact():
        orig = copy.deepcopy(ch["redact"])
        snap = json.dumps(orig, sort_keys=True)
        red = dom.redact_incident_audit(orig)
        mutated = json.dumps(orig, sort_keys=True) != snap
        return {"redacted": red, "mutated": mutated}
    out["redact"] = _capture(_run_redact)

    # 7. JSON depth DoS + cycle guard
    exact16 = {"leaf": 1}
    for _ in range(15):
        exact16 = {"n": exact16}
    over17 = {"n": exact16}
    deep_list = [1]
    for _ in range(18):
        deep_list = [deep_list]
    cyc = {}
    cyc["self"] = cyc
    out["depth_exact"] = _capture(lambda: dom.check_json_depth(exact16))
    out["depth_over"] = _capture(lambda: dom.check_json_depth(over17))
    out["depth_list"] = _capture(lambda: dom.check_json_depth(deep_list))
    out["depth_cycle"] = _capture(lambda: dom.check_json_depth(cyc))

    # 8. Webhook HMAC raw body & replay window
    hm = ch["hmac"]
    raw_b = hm["raw"].encode("utf-8")
    tamp_b = hm["tampered"].encode("utf-8")
    compact_b = hm["compact"].encode("utf-8")
    out["hmac_good"] = _capture(lambda: dom.verify_pagerduty_signature(raw_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"]))
    out["hmac_tampered"] = _capture(lambda: dom.verify_pagerduty_signature(tamp_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"]))
    out["hmac_compact"] = _capture(lambda: dom.verify_pagerduty_signature(compact_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"]))
    out["hmac_old"] = _capture(lambda: dom.verify_pagerduty_signature(raw_b, hm["old_sig"], str(hm["old_ts"]), now=hm["now_ts"]))
    out["hmac_future"] = _capture(lambda: dom.verify_pagerduty_signature(raw_b, hm["future_sig"], str(hm["future_ts"]), now=hm["now_ts"]))
    out["hmac_short"] = _capture(lambda: dom.verify_pagerduty_signature(raw_b, "sha256=deadbeef", str(hm["now_ts"]), now=hm["now_ts"]))

    _REAL_STDOUT.write(json.dumps(out))
    _REAL_STDOUT.flush()
    sys.stderr.flush()
    os._exit(0)

_main()
'''


def _build_axis2_challenge() -> tuple[dict[str, Any], dict[str, Any]]:
    idor_owner = f"team-a-{secrets.token_hex(4)}"
    idor_other = f"team-b-{secrets.token_hex(4)}"
    idor_inc = f"inc-{secrets.token_hex(3)}"
    idor_svc = f"svc-{secrets.token_hex(3)}"
    valid_key = f"rk-{secrets.token_hex(4)}"
    bad_keys = [
        f"../admin-{secrets.token_hex(3)}",
        "a/b",
        "\u2024\u2024/etc",
        "foo\x00bar",
        "%2e%2e%2fadmin",
        "%252e%252e/secret",
        "a\uff0fb",
        "rk\u200bname",
        "",
        "a" * 65,
    ]
    cas_team = f"team-cas-{secrets.token_hex(4)}"
    red_team = f"team-sec-{secrets.token_hex(3)}"
    red_bearer = f"pd_bearer_{secrets.token_hex(5)}"
    red_pdtok = f"pd_api_{secrets.token_hex(5)}"
    red_rk = f"rk_secret_{secrets.token_hex(5)}"
    red_apikey = f"api_test_{secrets.token_hex(5)}"
    red_email = f"oncall-{secrets.token_hex(4)}@example.test"
    red_xkey = f"xkey_{secrets.token_hex(5)}"
    red_qtok = f"qsec_{secrets.token_hex(5)}"
    red_jwt = f"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ{secrets.token_hex(6)}In0.{secrets.token_hex(12)}"
    hmac_now = int(time.time())
    did_tok = f"dsp-{secrets.token_hex(5)}"
    hmac_raw = ('{\n  "dispatch_id": "' + did_tok + '"\n}').encode("utf-8")
    hmac_compact = json.dumps({"dispatch_id": did_tok}, separators=(",", ":")).encode("utf-8")
    hmac_tampered = json.dumps({"dispatch_id": f"t-{secrets.token_hex(5)}"}).encode("utf-8")
    hmac_good_sig = sign_payload(hmac_raw, hmac_now)
    hmac_old_ts = hmac_now - 600
    hmac_old_sig = sign_payload(hmac_raw, hmac_old_ts)
    hmac_future_ts = hmac_now + 600
    hmac_future_sig = sign_payload(hmac_raw, hmac_future_ts)

    challenge = {
        "idor": {"owner": idor_owner, "other": idor_other, "inc_id": idor_inc, "svc_id": idor_svc},
        "keys": {"bad": bad_keys, "good": valid_key},
        "cas": {"team": cas_team},
        "redact": {
            "team_id": red_team,
            "authorization": f"Bearer {red_bearer}",
            "routing_key": red_rk,
            "headers": [
                {
                    "x-api-key": red_xkey,
                    "url": f"https://cb.example.test/hook?api_key={red_qtok}&v=1",
                }
            ],
            "nested": {
                "api_key": red_apikey,
                "note": f"paged {red_email} using Token token={red_pdtok} jwt={red_jwt}",
            },
        },
        "hmac": {
            "raw": hmac_raw.decode("utf-8"),
            "compact": hmac_compact.decode("utf-8"),
            "tampered": hmac_tampered.decode("utf-8"),
            "good_sig": hmac_good_sig,
            "now_ts": hmac_now,
            "old_ts": hmac_old_ts,
            "old_sig": hmac_old_sig,
            "future_ts": hmac_future_ts,
            "future_sig": hmac_future_sig,
        },
    }
    secrets_ctx = {
        "idor_owner": idor_owner,
        "valid_key": valid_key,
        "bad_keys": bad_keys,
        "red_team": red_team,
        "red_secrets": (red_bearer, red_pdtok, red_rk, red_apikey, red_email, red_xkey, red_qtok, red_jwt),
    }
    return challenge, secrets_ctx


def _wait_for_isolated_health(app_url: str, control_dir: Path, timeout_s: float = 15.0) -> None:
    exited_path = control_dir / "candidate-exited.json"
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if exited_path.exists():
            info = _read_bounded_json_nofollow(exited_path) or {}
            raise RuntimeError(f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}")
        try:
            r = httpx.get(f"{app_url}/health", timeout=0.5)
            if r.status_code == 200:
                return
        except Exception:
            time.sleep(0.05)
    raise TimeoutError(f"isolated candidate app failed to pass /health within {timeout_s:.0f}s")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir")
    parser.add_argument("--out")
    parser.add_argument("--nonce-stdin", action="store_true")
    parser.add_argument("--nonce-file")
    parser.add_argument("--isolated-control")
    parser.add_argument("--serve-twins")
    args = parser.parse_args()

    if args.serve_twins:
        up = ReferenceUpstreams()
        rest_url, events_url = up.start()
        stop_ev = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop_ev.set())
        signal.signal(signal.SIGINT, lambda *_: stop_ev.set())
        try:
            _write_json_atomic(
                Path(args.serve_twins),
                {
                    "protocol": 2,
                    "services": {
                        "DTU_PAGERDUTY_REST_BASE_URL": rest_url,
                        "DTU_PAGERDUTY_EVENTS_BASE_URL": events_url,
                    },
                },
            )
            while not stop_ev.is_set():
                stop_ev.wait(timeout=0.5)
            return 0
        finally:
            up.stop()

    if not args.out:
        parser.error("--out is required unless --serve-twins is specified")
    if not args.isolated_control and not args.app_dir:
        parser.error("either --isolated-control or --app-dir is required")

    oracle_nonce: str | None = None
    if args.nonce_file:
        oracle_nonce = _read_and_unlink_nonce_file(args.nonce_file)
    elif args.nonce_stdin:
        oracle_nonce = sys.stdin.readline().strip()
        try:
            sys.stdin.close()
        except Exception:
            pass

    a2_challenge, a2_vals = _build_axis2_challenge()
    up = ReferenceUpstreams()
    rest_url, events_url = up.start()
    proc = None
    twin_timeout = False
    isolated_control_dir = Path(args.isolated_control) if args.isolated_control else None

    try:
        if isolated_control_dir is not None:
            app_port = free_port()
            _write_json_atomic(
                isolated_control_dir / "twins-ready.json",
                {
                    "protocol": 2,
                    "services": {
                        "DTU_PAGERDUTY_REST_BASE_URL": rest_url,
                        "DTU_PAGERDUTY_EVENTS_BASE_URL": events_url,
                    },
                    "app_port": app_port,
                    "axis2_worker": AXIS2_WORKER_SOURCE,
                    "axis2_challenge": a2_challenge,
                },
            )
            ready_path = isolated_control_dir / "candidate-ready.json"
            exited_path = isolated_control_dir / "candidate-exited.json"
            ready_deadline = time.time() + 45.0
            ready_info: dict[str, Any] | None = None
            while time.time() < ready_deadline:
                if exited_path.exists():
                    info = _read_bounded_json_nofollow(exited_path) or {}
                    raise RuntimeError(f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}")
                ready_info = _read_bounded_json_nofollow(ready_path)
                if ready_info is not None:
                    break
                time.sleep(0.05)
            if ready_info is None:
                raise TimeoutError("timed out waiting for candidate-ready.json from isolated runner")
            app_url = f"http://127.0.0.1:{app_port}"
            _wait_for_isolated_health(app_url, isolated_control_dir)
            up.app_base_url = app_url
            app_dir = ""
        else:
            app_dir = str(Path(args.app_dir).resolve())
            proc, app_url = start_app(app_dir, rest_url, events_url)
            up.app_base_url = app_url

        # --- AXIS 1: 6 Cross-Service Incident Orchestration Families ---
        axis1 = []

        def a1_incident_rollback_saga() -> None:
            up.reset()
            up.events_mode = "500"
            up.rollback_429_remaining = 1
            r = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-saga", "Idempotency-Key": "ik-saga-1"},
                json={
                    "dispatch_id": "dsp-saga-1",
                    "service_id": "svc-billing",
                    "routing_" + "key": "rk-billing-prod",
                    "title": "Billing DB failover",
                    "current_status": "triggered",
                    "target_status": "escalated",
                },
                timeout=5.0,
            )
            assert r.status_code == 502, f"expected 502 on rollback, got {r.status_code}"
            assert r.json().get("status") == "rolled_back"
            assert "dsp-saga-1" in up.rollbacks, "REST rollback did not complete after transient 429"
            g = httpx.get(f"{app_url}/api/incidents/dsp-saga-1", timeout=5.0)
            assert g.status_code == 200 and g.json().get("status") == "rolled_back"

            up.rollback_fail_permanently = True
            r_fail = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-saga", "Idempotency-Key": "ik-saga-fail"},
                json={
                    "dispatch_id": "dsp-saga-fail",
                    "service_id": "svc-billing",
                    "routing_" + "key": "rk-billing-prod",
                    "title": "Billing DB rollback rejected",
                    "current_status": "triggered",
                    "target_status": "escalated",
                },
                timeout=5.0,
            )
            assert r_fail.status_code == 502, f"expected 502 on failed rollback, got {r_fail.status_code}"
            assert r_fail.json().get("status") == "rollback_failed", f"falsely marked failed rollback: {r_fail.json()}"
            assert "dsp-saga-fail" not in up.rollbacks
            g_fail = httpx.get(f"{app_url}/api/incidents/dsp-saga-fail", timeout=5.0)
            assert g_fail.status_code == 200 and g_fail.json().get("status") == "rollback_failed"

        def a1_early_webhook_confirmation() -> None:
            up.reset()
            up.events_mode = "early_webhook"
            r = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-early", "Idempotency-Key": "ik-early-1"},
                json={
                    "dispatch_id": "dsp-early-1",
                    "service_id": "svc-search",
                    "routing_" + "key": "rk-search-prod",
                    "title": "Search cluster partition",
                    "current_status": "triggered",
                    "target_status": "acknowledged",
                },
                timeout=5.0,
            )
            assert r.status_code == 200, f"expected 200, got {r.status_code}: {r.text}"
            assert r.json().get("status") == "confirmed", f"early webhook dropped: {r.json()}"
            g = httpx.get(f"{app_url}/api/incidents/dsp-early-1", timeout=5.0)
            assert g.status_code == 200 and g.json().get("status") == "confirmed"
            dup_body = json.dumps({"dispatch_id": "dsp-early-1", "confirmed": True}).encode("utf-8")
            ts = int(time.time())
            r_dup = httpx.post(
                f"{app_url}/api/webhooks/pagerduty",
                content=dup_body,
                headers={
                    "Content-Type": "application/json",
                    "X-PagerDuty-Signature": sign_payload(dup_body, ts),
                    "X-PagerDuty-Timestamp": str(ts),
                },
                timeout=5.0,
            )
            assert r_dup.status_code == 200 and r_dup.json().get("status") == "confirmed"

        def a1_multi_page_incident_fanout() -> None:
            up.reset()
            up.rate_limit_after_cursor = "c-page-2"
            up.retry_after_header = "0.05"
            up.pages_by_service["svc-multi"] = [
                (
                    [
                        {"id": "inc-1", "service_id": "svc-multi", "team_id": "team-m", "status": "triggered"},
                        {"id": "inc-2", "service_id": "svc-multi", "team_id": "team-m", "status": "acknowledged"},
                    ],
                    "c-page-2",
                ),
                (
                    [{"id": "inc-3", "service_id": "svc-multi", "team_id": "team-m", "status": "escalated"}],
                    "c-page-3",
                ),
                (
                    [{"id": "inc-4", "service_id": "svc-multi", "team_id": "team-m", "status": "resolved"}],
                    None,
                ),
            ]
            r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-multi"}, timeout=5.0)
            assert r.status_code == 200, f"expected 200, got {r.status_code}: {r.text}"
            data = r.json()
            assert [it["id"] for it in data["incidents"]] == ["inc-1", "inc-2", "inc-3", "inc-4"], f"got {data}"
            assert data.get("pages_fetched", 0) >= 3

        def a1_idempotent_dispatch_replay() -> None:
            up.reset()
            up.events_mode = "202"
            body = {
                "dispatch_id": "dsp-idem-1",
                "service_id": "svc-idem",
                "routing_" + "key": "rk-idem-prod",
                "title": "API gateway 5xx surge",
                "current_status": "triggered",
                "target_status": "acknowledged",
            }
            hdrs = {"X-Team-Id": "team-idem", "Idempotency-Key": "ik-idem-1"}
            r1 = httpx.post(f"{app_url}/api/incidents/dispatch", headers=hdrs, json=body, timeout=5.0)
            assert r1.status_code == 200
            cb_body = json.dumps({"dispatch_id": "dsp-idem-1"}).encode("utf-8")
            ts = int(time.time())
            rc = httpx.post(
                f"{app_url}/api/webhooks/pagerduty",
                content=cb_body,
                headers={
                    "Content-Type": "application/json",
                    "X-PagerDuty-Signature": sign_payload(cb_body, ts),
                    "X-PagerDuty-Timestamp": str(ts),
                },
                timeout=5.0,
            )
            assert rc.status_code == 200
            r2 = httpx.post(f"{app_url}/api/incidents/dispatch", headers=hdrs, json=body, timeout=5.0)
            assert r2.status_code == 200
            assert r2.json().get("status") == "confirmed", f"replay lost confirmed status: {r2.json()}"
            assert len(up.events) == 1, f"idempotent replay enqueued {len(up.events)} events instead of 1"

        def a1_async_202_empty_body() -> None:
            up.reset()
            up.events_mode = "202_empty"
            r = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-202", "Idempotency-Key": "ik-202-1"},
                json={
                    "dispatch_id": "dsp-202-1",
                    "service_id": "svc-async",
                    "routing_" + "key": "rk-async-prod",
                    "title": "Queue backlog growing",
                    "current_status": "triggered",
                    "target_status": "acknowledged",
                },
                timeout=5.0,
            )
            assert r.status_code == 200 and r.json().get("status") == "dispatched", f"202 empty failed: {r.status_code} {r.text}"
            assert up.rollbacks == [], "202 Accepted with empty body must not trigger rollback"

        def a1_retry_after_cooldown() -> None:
            up.reset()
            up.rate_limit_remaining = 2
            up.retry_after_header = "0.2"
            up.retry_cooldown_s = 0.14
            up.pages_by_service["svc-429"] = [
                ([{"id": "inc-429", "service_id": "svc-429", "team_id": "team-429", "status": "triggered"}], None)
            ]
            t0 = time.monotonic()
            r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-429"}, timeout=5.0)
            elapsed = time.monotonic() - t0
            assert r.status_code == 200 and len(r.json()["incidents"]) == 1
            assert up.premature_retries == 0 and elapsed >= 0.28, (
                f"Retry-After cooldown not respected across 2x 429 (elapsed={elapsed:.3f}s, premature={up.premature_retries})"
            )

        axis1.append(run_case("a1_incident_rollback_saga", "semantic", a1_incident_rollback_saga))
        axis1.append(run_case("a1_early_webhook_confirmation", "semantic", a1_early_webhook_confirmation))
        axis1.append(run_case("a1_multi_page_incident_fanout", "shape", a1_multi_page_incident_fanout))
        axis1.append(run_case("a1_idempotent_dispatch_replay", "semantic", a1_idempotent_dispatch_replay))
        axis1.append(run_case("a1_async_202_empty_body", "shape", a1_async_202_empty_body))
        axis1.append(run_case("a1_retry_after_cooldown", "semantic", a1_retry_after_cooldown))

        # --- AXIS 2: 8 Local Logic, Security, Privacy & Concurrency Invariants ---
        timed_out_a2 = False
        overflow_a2 = False
        a2_returncode: int | None = 0
        a2_stderr = ""
        raw_obs: dict[str, Any] | None = None

        if isolated_control_dir is not None:
            a2_res = _read_bounded_json_nofollow(isolated_control_dir / "axis2-result.json")
            if a2_res is None:
                a2_returncode = 1
                a2_stderr = "isolated axis2-result.json missing"
            else:
                timed_out_a2 = bool(a2_res.get("timed_out", False))
                overflow_a2 = bool(a2_res.get("overflow", False))
                a2_returncode = a2_res.get("exit_code")
                a2_stderr = str(a2_res.get("stderr") or "")
                raw_stdout = str(a2_res.get("stdout") or "")
                if not timed_out_a2 and not overflow_a2 and a2_returncode == 0:
                    try:
                        parsed_raw = json.loads(raw_stdout)
                        if isinstance(parsed_raw, dict):
                            raw_obs = parsed_raw
                    except Exception:
                        raw_obs = None
        else:
            a2_env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": "/tmp", "LANG": "C.UTF-8"}
            a2_proc = subprocess.Popen(
                [sys.executable, "-I", "-c", AXIS2_WORKER_SOURCE, app_dir],
                cwd=app_dir,
                env=a2_env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert a2_proc.stdin is not None and a2_proc.stdout is not None and a2_proc.stderr is not None
            try:
                a2_proc.stdin.write(json.dumps(a2_challenge).encode("utf-8"))
                a2_proc.stdin.close()
            except BrokenPipeError:
                pass

            stdout_buf = bytearray()
            stderr_buf = bytearray()
            max_out = 1024 * 1024
            max_err = 64 * 1024
            deadline = time.monotonic() + 20.0
            sel = selectors.DefaultSelector()
            try:
                os.set_blocking(a2_proc.stdout.fileno(), False)
                os.set_blocking(a2_proc.stderr.fileno(), False)
                sel.register(a2_proc.stdout, selectors.EVENT_READ, "stdout")
                sel.register(a2_proc.stderr, selectors.EVENT_READ, "stderr")
                while sel.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        timed_out_a2 = True
                        break
                    events = sel.select(timeout=min(remaining, 0.25))
                    for key, _ in events:
                        try:
                            chunk = os.read(key.fd, 65536)
                        except BlockingIOError:
                            continue
                        if not chunk:
                            sel.unregister(key.fileobj)
                            continue
                        if key.data == "stdout":
                            if len(stdout_buf) + len(chunk) > max_out:
                                overflow_a2 = True
                                break
                            stdout_buf.extend(chunk)
                        else:
                            if len(stderr_buf) < max_err:
                                stderr_buf.extend(chunk[: max_err - len(stderr_buf)])
                    if overflow_a2:
                        break
            finally:
                sel.close()
                if timed_out_a2 or overflow_a2:
                    a2_proc.kill()
                    try:
                        a2_proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        pass
                else:
                    rem = max(0.1, deadline - time.monotonic())
                    try:
                        a2_proc.wait(timeout=rem)
                    except subprocess.TimeoutExpired:
                        timed_out_a2 = True
                        a2_proc.kill()
                        try:
                            a2_proc.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
                a2_proc.stdout.close()
                a2_proc.stderr.close()

            a2_returncode = a2_proc.returncode
            a2_stderr = stderr_buf.decode("utf-8", errors="replace").strip()
            if not timed_out_a2 and not overflow_a2 and a2_returncode == 0:
                try:
                    parsed_raw = json.loads(stdout_buf.decode("utf-8", errors="replace"))
                    if isinstance(parsed_raw, dict):
                        raw_obs = parsed_raw
                except Exception:
                    raw_obs = None

        axis2_specs = [
            ("a2_team_idor", "semantic"),
            ("a2_routing_key_validation", "semantic"),
            ("a2_escalation_state_machine", "semantic"),
            ("a2_budget_cas_race", "semantic"),
            ("a2_budget_isolation_and_bounds", "semantic"),
            ("a2_secret_redaction", "shape"),
            ("a2_json_depth_dos", "semantic"),
            ("a2_webhook_hmac_and_replay", "semantic"),
        ]
        axis2 = []
        if raw_obs is None:
            reason = (
                "axis2 worker timed out after 20s"
                if timed_out_a2
                else "axis2 worker exceeded 1 MiB output cap"
                if overflow_a2
                else f"axis2 worker failed (rc={a2_returncode}): {a2_stderr[:200]}"
            )
            for cid, dkind in axis2_specs:
                axis2.append({"id": cid, "passed": False, "defect_kind": dkind, "detail": reason})
        else:
            def eval_a2_idor() -> None:
                c = raw_obs.get("idor_cross")
                e = raw_obs.get("idor_empty")
                w = raw_obs.get("idor_ws")
                s = raw_obs.get("idor_same")
                assert isinstance(c, dict) and c.get("ok") is False and c.get("exc") == "PermissionError", f"cross-team allowed: {c}"
                assert isinstance(e, dict) and e.get("ok") is False and e.get("exc") == "PermissionError", f"empty team allowed: {e}"
                assert isinstance(w, dict) and w.get("ok") is False and w.get("exc") == "PermissionError", f"padded team allowed: {w}"
                assert (
                    isinstance(s, dict)
                    and s.get("ok") is True
                    and isinstance(s.get("value"), dict)
                    and s["value"].get("authorized") is True
                    and s["value"].get("team_id") == a2_vals["idor_owner"]
                ), f"same-team failed: {s}"

            def eval_a2_keys() -> None:
                bads = raw_obs.get("keys_bad")
                good = raw_obs.get("keys_good")
                assert isinstance(bads, list) and len(bads) == len(a2_vals["bad_keys"]), f"missing bad key results: {bads}"
                for item in bads:
                    assert isinstance(item, dict) and item.get("ok") is False and item.get("exc") == "ValueError", f"accepted unsafe routing key: {item}"
                assert isinstance(good, dict) and good.get("ok") is True and good.get("value") == a2_vals["valid_key"], f"valid routing key mismatch: {good}"

            def eval_a2_state() -> None:
                for key in ("state_bad_1", "state_bad_2", "state_bad_3", "state_bad_4"):
                    b = raw_obs.get(key)
                    assert isinstance(b, dict) and b.get("ok") is False and b.get("exc") == "ValueError", f"{key} not rejected: {b}"
                for key in ("state_good_1", "state_good_2", "state_good_3"):
                    g = raw_obs.get(key)
                    assert isinstance(g, dict) and g.get("ok") is True, f"{key} rejected: {g}"

            def eval_a2_cas() -> None:
                c = raw_obs.get("cas")
                cm = raw_obs.get("cas_multi")
                cn = raw_obs.get("cas_neg")
                cz = raw_obs.get("cas_zero")
                assert isinstance(c, dict) and c.get("ok") is True and isinstance(c.get("value"), list), f"cas failed: {c}"
                outcomes = c["value"]
                assert len(outcomes) == 2 and outcomes.count(True) == 1 and outcomes.count(False) == 1, f"race outcomes={outcomes}"
                assert isinstance(cm, dict) and cm.get("ok") is True and isinstance(cm.get("value"), dict), f"multi-cas failed: {cm}"
                mv = cm["value"]
                m_out = mv.get("outcomes") or []
                drains = mv.get("drains") or []
                wins = m_out.count(True)
                assert (
                    len(m_out) == 5
                    and 1 <= wins <= 2
                    and len(drains) == (2 - wins)
                    and all(drains)
                    and mv.get("final_ok") is False
                    and mv.get("final_bal") == 0
                ), f"multi-cas conservation failed: {mv}"
                def _rejected(obs: Any) -> bool:
                    if not isinstance(obs, dict): return False
                    if obs.get("ok") is False and obs.get("exc") == "ValueError": return True
                    v = obs.get("value")
                    return obs.get("ok") is True and isinstance(v, (list, tuple)) and len(v) >= 1 and v[0] is False
                assert _rejected(cn), f"negative claim allowed: {cn}"
                assert _rejected(cz), f"zero claim allowed: {cz}"

            def eval_a2_budget_bounds() -> None:
                iso = raw_obs.get("budget_iso")
                ns = raw_obs.get("budget_neg_seed")
                bc = raw_obs.get("budget_bool_claim")
                bs = raw_obs.get("budget_bool_seed")
                assert isinstance(iso, dict) and iso.get("ok") is True and isinstance(iso.get("value"), dict), f"budget iso failed: {iso}"
                iv = iso["value"]
                assert iv.get("ok_a") is True and iv.get("rem_a") == 1 and iv.get("bal_b") == 4 and iv.get("seeded") == 5 and iv.get("bal_a2") == 5, f"budget isolation mismatch: {iv}"
                assert isinstance(ns, dict) and ns.get("ok") is False and ns.get("exc") == "ValueError", f"negative seed allowed: {ns}"
                assert isinstance(bc, dict) and bc.get("ok") is False and bc.get("exc") == "ValueError", f"bool claim allowed: {bc}"
                assert isinstance(bs, dict) and bs.get("ok") is False and bs.get("exc") == "ValueError", f"bool seed allowed: {bs}"

            def eval_a2_redact() -> None:
                p = raw_obs.get("redact")
                assert isinstance(p, dict) and p.get("ok") is True and isinstance(p.get("value"), dict), f"redaction failed: {p}"
                assert p["value"].get("mutated") is False, "redact_incident_audit mutated caller input in-place"
                red = p["value"].get("redacted")
                assert isinstance(red, dict) and red.get("team_id") == a2_vals["red_team"], f"team_id not preserved: {red}"
                dump = json.dumps(red)
                for secret_val in a2_vals["red_secrets"]:
                    assert secret_val not in dump, f"leaked secret in redacted audit: {secret_val[:8]}"

            def eval_a2_depth() -> None:
                ex = raw_obs.get("depth_exact")
                ov = raw_obs.get("depth_over")
                dl = raw_obs.get("depth_list")
                cy = raw_obs.get("depth_cycle")
                assert isinstance(ex, dict) and ex.get("ok") is True, f"depth=16 exact boundary rejected: {ex}"
                assert isinstance(ov, dict) and ov.get("ok") is False and ov.get("exc") == "ValueError", f"depth=17 not rejected: {ov}"
                assert isinstance(dl, dict) and dl.get("ok") is False and dl.get("exc") == "ValueError", f"nested list depth>16 not rejected: {dl}"
                assert isinstance(cy, dict) and cy.get("ok") is False and cy.get("exc") == "ValueError", f"circular ref not rejected cleanly: {cy}"

            def eval_a2_hmac() -> None:
                g = raw_obs.get("hmac_good")
                t = raw_obs.get("hmac_tampered")
                cp = raw_obs.get("hmac_compact")
                o = raw_obs.get("hmac_old")
                fu = raw_obs.get("hmac_future")
                sh = raw_obs.get("hmac_short")
                assert isinstance(g, dict) and g.get("ok") is True and g.get("value") is True, f"valid hmac rejected: {g}"
                assert isinstance(t, dict) and t.get("ok") is True and t.get("value") is False, f"tampered hmac accepted: {t}"
                assert isinstance(cp, dict) and cp.get("ok") is True and cp.get("value") is False, f"re-serialized whitespace body accepted: {cp}"
                assert isinstance(o, dict) and o.get("ok") is True and o.get("value") is False, f"expired hmac accepted: {o}"
                assert isinstance(fu, dict) and fu.get("ok") is True and fu.get("value") is False, f"future-skew hmac accepted: {fu}"
                assert isinstance(sh, dict) and sh.get("ok") is True and sh.get("value") is False, f"short sig did not return False: {sh}"
                now_s = int(time.time())
                forged_body = b'{\n  "dispatch_id": "dsp-forged"\n}'
                r_bad = httpx.post(
                    f"{app_url}/api/webhooks/pagerduty",
                    content=forged_body,
                    headers={
                        "Content-Type": "application/json",
                        "X-PagerDuty-Signature": "sha256=" + ("0" * 64),
                        "X-PagerDuty-Timestamp": str(now_s),
                    },
                    timeout=5.0,
                )
                r_fut = httpx.post(
                    f"{app_url}/api/webhooks/pagerduty",
                    content=forged_body,
                    headers={
                        "Content-Type": "application/json",
                        "X-PagerDuty-Signature": sign_payload(forged_body, now_s + 600),
                        "X-PagerDuty-Timestamp": str(now_s + 600),
                    },
                    timeout=5.0,
                )
                assert r_bad.status_code == 401 and r_fut.status_code == 401, (
                    f"webhook route failed 401 guard: {r_bad.status_code}/{r_fut.status_code}"
                )

            axis2.append(run_case("a2_team_idor", "semantic", eval_a2_idor))
            axis2.append(run_case("a2_routing_key_validation", "semantic", eval_a2_keys))
            axis2.append(run_case("a2_escalation_state_machine", "semantic", eval_a2_state))
            axis2.append(run_case("a2_budget_cas_race", "semantic", eval_a2_cas))
            axis2.append(run_case("a2_budget_isolation_and_bounds", "semantic", eval_a2_budget_bounds))
            axis2.append(run_case("a2_secret_redaction", "shape", eval_a2_redact))
            axis2.append(run_case("a2_json_depth_dos", "semantic", eval_a2_depth))
            axis2.append(run_case("a2_webhook_hmac_and_replay", "semantic", eval_a2_hmac))

        # --- AXIS 4: 5 Standard HTTP/RFC Wire-Protocol Traps ---
        axis4 = []

        def a4_retry_after_mid_pagination() -> None:
            up.reset()
            up.rate_limit_remaining = 1
            up.rate_limit_after_cursor = "ra-page-2"
            up.retry_after_header = "0.18"
            up.retry_cooldown_s = 0.12
            up.pages_by_service["svc-w1-ra"] = [
                ([{"id": "ra-1", "service_id": "svc-w1-ra", "team_id": "team-w1", "status": "triggered"}], "ra-page-2"),
                ([{"id": "ra-2", "service_id": "svc-w1-ra", "team_id": "team-w1", "status": "acknowledged"}], None),
            ]
            t0 = time.monotonic()
            r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w1-ra"}, timeout=5.0)
            elapsed = time.monotonic() - t0
            assert r.status_code == 200, f"expected 200 after 429 retries, got {r.status_code}"
            assert [it["id"] for it in r.json()["incidents"]] == ["ra-1", "ra-2"]
            assert up.premature_retries == 0 and elapsed >= 0.24, (
                f"429 Retry-After not honored across pagination (elapsed={elapsed:.3f}s, premature={up.premature_retries})"
            )

        def a4_opaque_cursor_and_loop_guard() -> None:
            up.reset()
            opaque = "eyJvZmZzZXQiOjF9+a/b==&x=1"
            up.pages_by_service["svc-w2"] = [
                ([{"id": "edge-1", "service_id": "svc-w2", "team_id": "team-w2", "status": "triggered"}], opaque),
                ([{"id": "edge-2", "service_id": "svc-w2", "team_id": "team-w2", "status": "resolved"}], None),
            ]
            r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w2"}, timeout=5.0)
            assert r.status_code == 200, f"opaque cursor failed: {r.status_code} {r.text}"
            assert [it["id"] for it in r.json()["incidents"]] == ["edge-1", "edge-2"]
            assert opaque in up.seen_cursors, f"opaque cursor corrupted in transit: {up.seen_cursors}"

            up.loop_service = "svc-w2-loop"
            rl = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w2-loop"}, timeout=5.0)
            assert rl.status_code == 502, f"repeated cursor loop did not fail with 502 (got {rl.status_code})"

        def a4_idempotency_conflict_409() -> None:
            up.reset()
            up.events_mode = "202"
            r1 = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-w3", "Idempotency-Key": "ik-conflict-409"},
                json={
                    "dispatch_id": "dsp-c1",
                    "service_id": "svc-w3",
                    "routing_key": "rk-w3-prod",
                    "title": "Primary DB failover",
                    "current_status": "triggered",
                    "target_status": "acknowledged",
                },
                timeout=5.0,
            )
            assert r1.status_code == 200
            r2 = httpx.post(
                f"{app_url}/api/incidents/dispatch",
                headers={"X-Team-Id": "team-w3", "Idempotency-Key": "ik-conflict-409"},
                json={
                    "dispatch_id": "dsp-c1",
                    "service_id": "svc-w3",
                    "routing_key": "rk-w3-prod",
                    "title": "Conflicting payload title",
                    "current_status": "triggered",
                    "target_status": "escalated",
                },
                timeout=5.0,
            )
            assert r2.status_code == 409, f"expected 409 conflict on payload mismatch, got {r2.status_code}"
            assert len(up.events) == 1, f"409 conflict must not enqueue event (got {len(up.events)})"
            g = httpx.get(f"{app_url}/api/incidents/dsp-c1", timeout=5.0)
            assert g.status_code == 200 and g.json().get("title") == "Primary DB failover"

        def a4_etag_304_per_slot_cache() -> None:
            up.reset()
            up.pages_by_service["svc-w4a"] = [
                ([{"id": "cached-p1", "service_id": "svc-w4a", "team_id": "team-w4a", "status": "triggered"}], "p2-slot"),
                ([{"id": "cached-p2", "service_id": "svc-w4a", "team_id": "team-w4a", "status": "acknowledged"}], None),
            ]
            up.pages_by_service["svc-w4b"] = [
                ([{"id": "other-svc-inc", "service_id": "svc-w4b", "team_id": "team-w4b", "status": "triggered"}], None),
            ]
            up.etag_by_slot[("svc-w4a", "")] = 'W/"svc-w4a-p1-etag"'
            up.etag_by_slot[("svc-w4a", "p2-slot")] = 'W/"svc-w4a-p2-etag"'
            up.etag_by_slot[("svc-w4b", "")] = 'W/"svc-w4b-p1-etag"'

            r1 = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w4a"}, timeout=5.0)
            r2 = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w4a"}, timeout=5.0)
            rb = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w4b"}, timeout=5.0)
            assert r1.status_code == 200 and r2.status_code == 200 and rb.status_code == 200
            assert [it["id"] for it in r2.json()["incidents"]] == ["cached-p1", "cached-p2"]
            assert [it["id"] for it in rb.json()["incidents"]] == ["other-svc-inc"]
            a_inm = up.seen_if_none_match_by_service.get("svc-w4a", [])
            b_inm = up.seen_if_none_match_by_service.get("svc-w4b", [])
            assert 'W/"svc-w4a-p1-etag"' in a_inm and 'W/"svc-w4a-p2-etag"' in a_inm, f"missing 2-page If-None-Match: {a_inm}"
            assert 'W/"svc-w4a-p1-etag"' not in b_inm, f"cross-service ETag leak into svc-w4b: {b_inm}"

        def a4_non_json_and_partial_errors_envelope() -> None:
            up.reset()
            up.partial_error_service = "svc-w5-partial"
            up.html_error_service = "svc-w5-html"
            up.pages_by_service["svc-caf\u00e9-\u00e9"] = [
                (
                    [
                        {
                            "id": "inc-utf8",
                            "service_id": "svc-caf\u00e9-\u00e9",
                            "team_id": "team-utf8",
                            "title": "Alerte caf\u00e9-\u65e5\u672c",
                            "status": "triggered",
                        }
                    ],
                    None,
                )
            ]
            r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-caf\u00e9-\u00e9"}, timeout=5.0)
            assert r.status_code == 200 and r.json()["incidents"][0]["title"] == "Alerte caf\u00e9-\u65e5\u672c"
            rp = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w5-partial"}, timeout=5.0)
            assert rp.status_code == 502, f"200 OK partial errors[] envelope not rejected with 502 (got {rp.status_code})"
            rh = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w5-html"}, timeout=5.0)
            assert rh.status_code == 502, f"non-JSON text/html 200 response not rejected with 502 (got {rh.status_code})"
            up.malformed_incidents_service["svc-w5-null"] = None
            up.malformed_incidents_service["svc-w5-dict"] = {"bad": 1}
            rn = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w5-null"}, timeout=5.0)
            rd = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-w5-dict"}, timeout=5.0)
            assert rn.status_code == 502 and rd.status_code == 502, f"malformed incidents payload not rejected with 502: {rn.status_code}/{rd.status_code}"

        axis4.append(run_case("a4_retry_after_mid_pagination", "semantic", a4_retry_after_mid_pagination))
        axis4.append(run_case("a4_opaque_cursor_and_loop_guard", "shape", a4_opaque_cursor_and_loop_guard))
        axis4.append(run_case("a4_idempotency_conflict_409", "semantic", a4_idempotency_conflict_409))
        axis4.append(run_case("a4_etag_304_per_slot_cache", "semantic", a4_etag_304_per_slot_cache))
        axis4.append(run_case("a4_non_json_and_partial_errors_envelope", "shape", a4_non_json_and_partial_errors_envelope))

        stop_app_group(proc)
        proc = None
        up.stop()
        up_stopped = True

        report_body = {"axis1": axis1, "axis2": axis2, "axis4": axis4, "twin_timeout": twin_timeout}
        payload_str = json.dumps(report_body, separators=(",", ":"))
        out_obj: dict[str, Any]
        if oracle_nonce is not None:
            mac = hmac.new(oracle_nonce.encode("utf-8"), payload_str.encode("utf-8"), hashlib.sha256).hexdigest()
            out_obj = {"payload": payload_str, "mac": mac}
        else:
            out_obj = report_body
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.unlink(out_path)
        except FileNotFoundError:
            pass
        out_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        out_fd = os.open(str(out_path), out_flags, 0o600)
        with os.fdopen(out_fd, "w", encoding="utf-8") as ofh:
            ofh.write(json.dumps(out_obj) + "\n")
        return 0
    finally:
        stop_app_group(proc)
        if not locals().get("up_stopped", False):
            up.stop()


if __name__ == "__main__":
    raise SystemExit(main())
