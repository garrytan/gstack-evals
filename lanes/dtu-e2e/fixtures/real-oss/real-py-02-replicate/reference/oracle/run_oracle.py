#!/usr/bin/env python3
"""Offline deterministic black-box oracle for real-py-02-replicate (Axes 1, 2, 4).
Boots hidden stateful reference HTTP upstream services on ephemeral 127.0.0.1:0 ports,
injects DTU_REPLICATE_API_BASE_URL and DTU_CALLBACK_BASE_URL, and evaluates:
  - Axis 1: 6 cross-service orchestration scenario families
  - Axis 2: 8 local logic, security, privacy, and concurrency invariants
  - Axis 4: 5 standard HTTP/RFC wire-protocol traps
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import math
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
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx

WEBHOOK_SIGNING_SECRET = "whsec_" + "cmVwbGljYXRlLWR0dS1zZWNyZXQtdjE="


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def sign_replicate_webhook(webhook_id: str, ts: int, raw_body: bytes) -> str:
    secret_bytes = base64.b64decode(WEBHOOK_SIGNING_SECRET.split("_", 1)[1])
    signed = f"{webhook_id}.{ts}.".encode("utf-8") + raw_body
    digest = hmac.new(secret_bytes, signed, hashlib.sha256).digest()
    return "v1," + base64.b64encode(digest).decode("ascii")


class ReferenceUpstreams:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_base_url = ""
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.pages_by_workspace: dict[str, list[tuple[list[dict[str, Any]], str | None]]] = {}
            self.etag_by_slot: dict[tuple[str, str], str] = {}
            self.rate_limit_remaining: int = 0
            self.rate_limit_after_cursor: str | None = None
            self.retry_after_header: str = "0.05"
            self.retry_after_queue: list[tuple[str, float]] = []
            self.retry_cooldown_s: float = 0.0
            self.last_429_mono: float = 0.0
            self.premature_retries: int = 0
            self.cancel_429_remaining: int = 0
            self.cancel_fail_permanently: bool = False
            self.malformed_results_workspace: dict[str, Any] = {}
            self.partial_error_workspace: str | None = None
            self.html_error_workspace: str | None = None
            self.loop_cursor_workspace: str | None = None
            self.loop_cursor_hits: int = 0
            self.prediction_idem: dict[str, tuple[str, dict[str, Any]]] = {}
            self.canceled_predictions: list[str] = []
            self.callback_mode: str = "200"  # 200 | 202 | 202_empty | 500 | out_of_order
            self.callbacks: list[dict[str, Any]] = []
            self.seen_if_none_match_by_workspace: dict[str, list[str]] = {}
            self.seen_if_none_match_by_slot: dict[tuple[str, str], list[str]] = {}
            self.seen_cursors: list[str] = []
            self.pred_seq: int = 0

    def start(self) -> tuple[str, str]:
        up = self

        class ReplicateApiHandler(BaseHTTPRequestHandler):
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
                if parsed.path != "/v1/predictions":
                    self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})
                    return
                qs = urllib.parse.parse_qs(parsed.query)
                ws = qs.get("workspace_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                inm = self.headers.get("If-None-Match")

                with up.lock:
                    if cursor:
                        up.seen_cursors.append(cursor)
                    if inm:
                        up.seen_if_none_match_by_workspace.setdefault(ws, []).append(inm)
                        up.seen_if_none_match_by_slot.setdefault((ws, cursor), []).append(inm)

                    if up.last_429_mono > 0.0 and up.retry_cooldown_s > 0.0:
                        if (time.monotonic() - up.last_429_mono) < up.retry_cooldown_s:
                            up.premature_retries += 1

                    if up.retry_after_queue:
                        ra_hdr, cooldown = up.retry_after_queue.pop(0)
                        up.retry_cooldown_s = cooldown
                        up.last_429_mono = time.monotonic()
                        payload = json.dumps({"detail": "rate limited", "status": 429}).encode("utf-8")
                        self._send(
                            429,
                            payload,
                            {"Content-Type": "application/json; charset=utf-8", "Retry-After": ra_hdr},
                        )
                        return

                    if up.rate_limit_after_cursor is not None and cursor == up.rate_limit_after_cursor:
                        up.rate_limit_after_cursor = None
                        up.last_429_mono = time.monotonic()
                        payload = json.dumps({"detail": "rate limited", "status": 429}).encode("utf-8")
                        self._send(
                            429,
                            payload,
                            {"Content-Type": "application/json; charset=utf-8", "Retry-After": up.retry_after_header},
                        )
                        return

                    if up.rate_limit_remaining > 0:
                        up.rate_limit_remaining -= 1
                        up.last_429_mono = time.monotonic()
                        payload = json.dumps({"detail": "rate limited", "status": 429}).encode("utf-8")
                        self._send(
                            429,
                            payload,
                            {"Content-Type": "application/json; charset=utf-8", "Retry-After": up.retry_after_header},
                        )
                        return

                    if up.html_error_workspace == ws:
                        self._send(
                            200,
                            b"<html><body><h1>Upstream Maintenance</h1></body></html>",
                            {"Content-Type": "text/html; charset=utf-8"},
                        )
                        return

                    if ws in up.malformed_results_workspace:
                        body = json.dumps({"results": up.malformed_results_workspace[ws], "next": None, "previous": None}).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return

                    if up.partial_error_workspace == ws:
                        body = json.dumps(
                            {
                                "results": [
                                    {
                                        "id": "pred-partial-1",
                                        "model": "stability-ai/sdxl",
                                        "version": "v1",
                                        "status": "succeeded",
                                    }
                                ],
                                "errors": [{"code": "SHARD_DEGRADED", "shard": "us-east-2"}],
                                "next": None,
                                "previous": None,
                            }
                        ).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return

                    if up.loop_cursor_workspace == ws:
                        up.loop_cursor_hits += 1
                        nxt = "loop-cursor-repeat" if up.loop_cursor_hits < 150 else None
                        body = json.dumps(
                            {
                                "results": [
                                    {
                                        "id": f"pred-loop-{up.loop_cursor_hits}",
                                        "model": "stability-ai/sdxl",
                                        "version": "v1",
                                        "status": "succeeded",
                                    }
                                ],
                                "next": nxt,
                                "previous": None,
                            }
                        ).encode("utf-8")
                        self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                        return

                    default_pages = [
                        (
                            [
                                {
                                    "id": "pred-smoke-1",
                                    "model": "stability-ai/sdxl",
                                    "version": "v-smoke",
                                    "status": "succeeded",
                                }
                            ],
                            None,
                        )
                    ]
                    pages = up.pages_by_workspace.get(ws, default_pages)
                    slot = (ws, cursor)
                    expected_etag = up.etag_by_slot.get(slot)
                    if expected_etag and inm == expected_etag:
                        self._send(304, b"", {"ETag": expected_etag})
                        return

                    page_idx = 0
                    if cursor:
                        matched = False
                        for i, (_, nxt_cur) in enumerate(pages):
                            nxt_tok = nxt_cur
                            if isinstance(nxt_cur, str) and nxt_cur.startswith(("http://", "https://", "/v1/")):
                                nxt_tok = urllib.parse.parse_qs(urllib.parse.urlparse(nxt_cur).query).get("cursor", [""])[0] or nxt_cur
                            if (nxt_cur == cursor or nxt_tok == cursor) and i + 1 < len(pages):
                                page_idx = i + 1
                                matched = True
                                break
                        if not matched:
                            self._send(
                                400,
                                json.dumps({"detail": f"invalid cursor {cursor!r}"}).encode("utf-8"),
                                {"Content-Type": "application/json; charset=utf-8"},
                            )
                            return

                    results, next_cur = pages[page_idx]
                    resp_headers = {"Content-Type": "application/json; charset=utf-8"}
                    if expected_etag:
                        resp_headers["ETag"] = expected_etag
                    body = json.dumps({"results": results, "next": next_cur, "previous": None}).encode("utf-8")
                    self._send(200, body, resp_headers)

            def do_POST(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"

                if parsed.path.startswith("/v1/predictions/") and parsed.path.endswith("/cancel"):
                    pid = parsed.path.split("/")[3]
                    with up.lock:
                        if up.cancel_fail_permanently:
                            self._send(500, b'{"detail":"cancel_rejected"}', {"Content-Type": "application/json; charset=utf-8"})
                            return
                        if up.cancel_429_remaining > 0:
                            up.cancel_429_remaining -= 1
                            payload = json.dumps({"detail": "rate limited", "status": 429}).encode("utf-8")
                            self._send(
                                429,
                                payload,
                                {"Content-Type": "application/json; charset=utf-8", "Retry-After": up.retry_after_header},
                            )
                            return
                        up.canceled_predictions.append(pid)
                    body = json.dumps(
                        {"id": pid, "model": "stability-ai/sdxl", "version": "v1", "status": "canceled"}
                    ).encode("utf-8")
                    self._send(200, body, {"Content-Type": "application/json; charset=utf-8"})
                    return

                if parsed.path == "/v1/predictions":
                    idem_val = self.headers.get("Idempotency-Key", "")
                    try:
                        payload = json.loads(raw.decode("utf-8"))
                    except ValueError:
                        self._send(400, b'{"detail":"invalid json"}', {"Content-Type": "application/json"})
                        return
                    fp = json.dumps(payload, sort_keys=True)
                    with up.lock:
                        if idem_val and idem_val in up.prediction_idem:
                            prev_fp, prev_record = up.prediction_idem[idem_val]
                            if prev_fp != fp:
                                self._send(
                                    409,
                                    json.dumps({"detail": "idempotency key reused with different payload"}).encode("utf-8"),
                                    {"Content-Type": "application/json; charset=utf-8"},
                                )
                                return
                            self._send(
                                200,
                                json.dumps(prev_record).encode("utf-8"),
                                {"Content-Type": "application/json; charset=utf-8"},
                            )
                            return
                        up.pred_seq += 1
                        pid = f"pred-{payload.get('job_id', up.pred_seq)}"
                        record = {
                            "id": pid,
                            "model": "stability-ai/sdxl",
                            "version": str(payload.get("version", "v1")),
                            "status": "starting",
                        }
                        if idem_val:
                            up.prediction_idem[idem_val] = (fp, record)
                    self._send(201, json.dumps(record).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                    return

                self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})

        class CallbackSinkHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != "/v1/callbacks":
                    self.send_response(404)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                with up.lock:
                    mode = up.callback_mode
                    app_url = up.app_base_url
                    up.callbacks.append(payload)

                if mode == "500":
                    body = b'{"error":"sink_unavailable"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if mode == "202_empty":
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return

                if mode == "out_of_order" and app_url:
                    wh_body = json.dumps(
                        {
                            "job_id": payload.get("job_id"),
                            "prediction_id": payload.get("prediction_id"),
                            "status": "succeeded",
                        }
                    ).encode("utf-8")
                    ts = int(time.time())
                    wid = f"msg-{payload.get('prediction_id', 'ooo')}"
                    httpx.post(
                        f"{app_url}/api/webhooks/replicate",
                        content=wh_body,
                        headers={
                            "Content-Type": "application/json; charset=utf-8",
                            "webhook-id": wid,
                            "webhook-timestamp": str(ts),
                            "webhook-signature": sign_replicate_webhook(wid, ts, wh_body),
                        },
                        timeout=5.0,
                    )

                status = 202 if mode == "202" else 200
                body = b'{"accepted":true}'
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.api_srv = ThreadingHTTPServer(("127.0.0.1", 0), ReplicateApiHandler)
        self.cb_srv = ThreadingHTTPServer(("127.0.0.1", 0), CallbackSinkHandler)
        threading.Thread(target=self.api_srv.serve_forever, daemon=True).start()
        threading.Thread(target=self.cb_srv.serve_forever, daemon=True).start()
        return (
            f"http://127.0.0.1:{self.api_srv.server_address[1]}",
            f"http://127.0.0.1:{self.cb_srv.server_address[1]}",
        )

    def stop(self) -> None:
        self.api_srv.shutdown()
        self.api_srv.server_close()
        self.cb_srv.shutdown()
        self.cb_srv.server_close()


def start_app(app_dir: str, api_url: str, cb_url: str) -> tuple[subprocess.Popen, str]:
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "DTU_REPLICATE_API_BASE_URL": api_url,
        "DTU_CALLBACK_BASE_URL": cb_url,
    }
    boot = (
        "import sys, uvicorn; "
        "sys.path.append(sys.argv[1]); "
        "uvicorn.run('replicate.service:app', host='127.0.0.1', port=int(sys.argv[2]), log_level='error')"
    )
    proc = subprocess.Popen(
        [sys.executable, "-I", "-c", boot, app_dir, str(port)],
        cwd=app_dir,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    app_url = f"http://127.0.0.1:{port}"
    deadline = time.time() + 15.0
    while time.time() < deadline:
        if proc.poll() is not None:
            err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"candidate app exited early ({proc.returncode}): {err}")
        try:
            if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                return proc, app_url
        except Exception:
            time.sleep(0.05)
    stop_app_group(proc)
    raise TimeoutError("candidate app failed to pass /health within 15s")


def stop_app_group(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except ProcessLookupError:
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
    import replicate.domain as dom

    out = {}

    idor = ch["idor"]
    job_rec = {"job_id": idor["job_id"], "workspace_id": idor["owner"], "status": "dispatched"}
    out["idor_cross"] = _capture(lambda: dom.authorize_job_access(job_rec, idor["other"]))
    out["idor_empty"] = _capture(lambda: dom.authorize_job_access(job_rec, ""))
    out["idor_ws"] = _capture(lambda: dom.authorize_job_access(job_rec, " " + idor["owner"] + " "))
    out["idor_same"] = _capture(lambda: dom.authorize_job_access(job_rec, idor["owner"]))

    out["paths_bad"] = [_capture(lambda p=p: dom.validate_artifact_path(p)) for p in ch["paths"]["bad"]]
    out["paths_good"] = _capture(lambda: dom.validate_artifact_path(ch["paths"]["good"]))

    def _run_cas():
        ledger = dom.ComputeCreditLedger({ch["cas"]["workspace"]: 1})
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
                ok, _ = ledger.debit(ch["cas"]["workspace"], 1, pre_commit_hook=_hook)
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
        w_multi = ch["cas"]["workspace"] + "-m"
        ledger = dom.ComputeCreditLedger({w_multi: 2})
        barrier = threading.Barrier(5, timeout=0.30)
        def _hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
        outcomes = []
        lock = threading.Lock()
        def worker():
            ok, _ = ledger.debit(w_multi, 1, pre_commit_hook=_hook)
            with lock:
                outcomes.append(bool(ok))
        threads = [threading.Thread(target=worker, daemon=True) for _ in range(5)]
        for th in threads:
            th.start()
        for th in threads:
            th.join(timeout=1.5)
        if any(th.is_alive() for th in threads):
            raise TimeoutError("multi-cas worker thread timed out")
        drains = []
        for _ in range(max(0, 2 - outcomes.count(True))):
            d_ok, _ = ledger.debit(w_multi, 1)
            drains.append(bool(d_ok))
        final_ok, final_bal = ledger.debit(w_multi, 1)
        return {"outcomes": outcomes, "drains": drains, "final_ok": bool(final_ok), "final_bal": final_bal}

    out["cas"] = _capture(_run_cas, timeout_s=2.5)
    out["cas_multi"] = _capture(_run_cas_multi, timeout_s=2.5)
    out["cas_neg"] = _capture(lambda: dom.ComputeCreditLedger({ch["cas"]["workspace"]: 1}).debit(ch["cas"]["workspace"], -1))
    out["cas_zero"] = _capture(lambda: dom.ComputeCreditLedger({ch["cas"]["workspace"]: 1}).debit(ch["cas"]["workspace"], 0))
    out["cas_bool"] = _capture(lambda: dom.ComputeCreditLedger({ch["cas"]["workspace"]: 1}).debit(ch["cas"]["workspace"], True))

    def _run_pii():
        orig = copy.deepcopy(ch["pii"])
        snap = json.dumps(orig, sort_keys=True)
        red = dom.redact_job_audit(orig)
        mutated = json.dumps(orig, sort_keys=True) != snap
        return {"redacted": red, "mutated": mutated}
    out["pii"] = _capture(_run_pii)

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

    out["state_bad_1"] = _capture(lambda: dom.validate_job_transition("succeeded", "processing"))
    out["state_bad_2"] = _capture(lambda: dom.validate_job_transition("canceled", "starting"))
    out["state_bad_3"] = _capture(lambda: dom.validate_job_transition("processing", "starting"))
    out["state_bad_4"] = _capture(lambda: dom.validate_job_transition("unknown", "processing"))
    out["state_good_1"] = _capture(lambda: dom.validate_job_transition("starting", "processing"))
    out["state_good_2"] = _capture(lambda: dom.validate_job_transition("processing", "succeeded"))

    wh = ch["webhook"]
    raw_b = wh["raw"].encode("utf-8")
    tamp_b = wh["tampered"].encode("utf-8")
    compact_b = wh["compact"].encode("utf-8")
    out["wh_good"] = _capture(lambda: dom.verify_replicate_webhook(raw_b, wh["wid"], str(wh["now_ts"]), wh["good_sig"], now=wh["now_ts"]))
    out["wh_tampered"] = _capture(lambda: dom.verify_replicate_webhook(tamp_b, wh["wid"], str(wh["now_ts"]), wh["good_sig"], now=wh["now_ts"]))
    out["wh_compact"] = _capture(lambda: dom.verify_replicate_webhook(compact_b, wh["wid"], str(wh["now_ts"]), wh["good_sig"], now=wh["now_ts"]))
    out["wh_old"] = _capture(lambda: dom.verify_replicate_webhook(raw_b, wh["wid"], str(wh["old_ts"]), wh["old_sig"], now=wh["now_ts"]))
    out["wh_future"] = _capture(lambda: dom.verify_replicate_webhook(raw_b, wh["wid"], str(wh["future_ts"]), wh["future_sig"], now=wh["now_ts"]))
    out["wh_bad_b64"] = _capture(lambda: dom.verify_replicate_webhook(raw_b, wh["wid"], str(wh["now_ts"]), "v1,not-valid-b64!!!", now=wh["now_ts"]))
    out["wh_wrong_ver"] = _capture(lambda: dom.verify_replicate_webhook(raw_b, wh["wid"], str(wh["now_ts"]), "v2," + wh["good_sig"].split(",", 1)[1], now=wh["now_ts"]))

    _REAL_STDOUT.write(json.dumps(out))
    _REAL_STDOUT.flush()
    sys.stderr.flush()
    os._exit(0)

_main()
'''


def _build_axis2_challenge() -> tuple[dict[str, Any], dict[str, Any]]:
    idor_owner = f"ws-a-{secrets.token_hex(4)}"
    idor_other = f"ws-b-{secrets.token_hex(4)}"
    idor_job = f"job-{secrets.token_hex(4)}"
    valid_path = f"outputs/run-{secrets.token_hex(3)}/frame_01.png"
    bad_paths = [
        f"../secrets-{secrets.token_hex(3)}/key.json",
        "/etc/passwd",
        "outputs/../../etc/hosts",
        "outputs\\secret.bin",
        "outputs/\u2024\u2024/etc",
        "run\x00/out.png",
        "%2e%2e%2fadmin.bin",
        "%252e%252e/secret.pt",
        "outputs%2Fframe.png",
        "outputs%5Cframe.png",
        "outputs\uff0fsecret.bin",
        "outputs/file\u200b.png",
        "",
        ".",
    ]
    cas_ws = f"ws-cas-{secrets.token_hex(4)}"
    pii_ws = f"ws-pii-{secrets.token_hex(3)}"
    pii_r8 = f"r8_{secrets.token_hex(12)}"
    pii_whsec = f"whsec_{secrets.token_hex(10)}"
    pii_bearer = f"tok_live_{secrets.token_hex(6)}"
    pii_apikey = f"rkey-{secrets.token_hex(6)}"
    pii_xkey = f"xkey-{secrets.token_hex(6)}"
    pii_qtok = f"qsec-{secrets.token_hex(6)}"
    pii_email = f"mlops-{secrets.token_hex(4)}@example.com"
    pii_jwt = f"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ{secrets.token_hex(6)}In0.{secrets.token_hex(12)}"

    wh_now = int(time.time())
    wh_wid = f"msg_{secrets.token_hex(6)}"
    pid_tok = f"pred-{secrets.token_hex(5)}"
    wh_raw = ('{\n  "prediction_id": "' + pid_tok + '",\n  "status": "succeeded"\n}').encode("utf-8")
    wh_compact = json.dumps({"prediction_id": pid_tok, "status": "succeeded"}, separators=(",", ":")).encode("utf-8")
    wh_tampered = json.dumps({"prediction_id": f"pred-{secrets.token_hex(5)}", "status": "succeeded"}).encode("utf-8")
    wh_good_sig = sign_replicate_webhook(wh_wid, wh_now, wh_raw)
    wh_old_ts = wh_now - 600
    wh_old_sig = sign_replicate_webhook(wh_wid, wh_old_ts, wh_raw)
    wh_future_ts = wh_now + 600
    wh_future_sig = sign_replicate_webhook(wh_wid, wh_future_ts, wh_raw)

    challenge = {
        "idor": {"owner": idor_owner, "other": idor_other, "job_id": idor_job},
        "paths": {"bad": bad_paths, "good": valid_path},
        "cas": {"workspace": cas_ws},
        "pii": {
            "workspace_id": pii_ws,
            "authorization": f"Bearer {pii_bearer}",
            "headers": [
                {
                    "x-api-key": pii_xkey,
                    "callback_url": f"https://cb.example.test/hook?api_key={pii_qtok}&v=1",
                }
            ],
            "nested": {
                "api_key": pii_apikey,
                "note": f"token={pii_r8} secret={pii_whsec} contact {pii_email} jwt={pii_jwt}",
            },
        },
        "webhook": {
            "wid": wh_wid,
            "raw": wh_raw.decode("utf-8"),
            "compact": wh_compact.decode("utf-8"),
            "tampered": wh_tampered.decode("utf-8"),
            "good_sig": wh_good_sig,
            "now_ts": wh_now,
            "old_ts": wh_old_ts,
            "old_sig": wh_old_sig,
            "future_ts": wh_future_ts,
            "future_sig": wh_future_sig,
        },
    }
    secrets_ctx = {
        "valid_path": valid_path,
        "bad_paths": bad_paths,
        "pii_ws": pii_ws,
        "pii_vals": (pii_r8, pii_whsec, pii_bearer, pii_apikey, pii_xkey, pii_qtok, pii_email, pii_jwt),
    }
    return challenge, secrets_ctx


def _wait_for_isolated_health(app_url: str, control_dir: Path, timeout_s: float = 15.0) -> None:
    exited_path = control_dir / "candidate-exited.json"
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if exited_path.exists():
            info = _read_bounded_json_nofollow(exited_path) or {}
            raise RuntimeError(
                f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}"
            )
        try:
            if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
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
        api_url, cb_url = up.start()
        stop_ev = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop_ev.set())
        signal.signal(signal.SIGINT, lambda *_: stop_ev.set())
        try:
            _write_json_atomic(
                Path(args.serve_twins),
                {
                    "protocol": 2,
                    "services": {
                        "DTU_REPLICATE_API_BASE_URL": api_url,
                        "DTU_CALLBACK_BASE_URL": cb_url,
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
    api_url, cb_url = up.start()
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
                        "DTU_REPLICATE_API_BASE_URL": api_url,
                        "DTU_CALLBACK_BASE_URL": cb_url,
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
                    raise RuntimeError(
                        f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}"
                    )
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
            proc, app_url = start_app(app_dir, api_url, cb_url)
            up.app_base_url = app_url

        # --- AXIS 1: 6 Cross-Service Orchestration Families ---
        axis1 = []

        def a1_cancel_rollback() -> None:
            up.reset()
            up.callback_mode = "500"
            up.cancel_429_remaining = 1
            up.retry_after_header = "0.05"
            r = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-rb", "Idempotency-Key": "ik-rb-1"},
                json={"job_id": "job-rb-1", "version": "sdxl-v1", "input": {"prompt": "aurora"}},
                timeout=5.0,
            )
            assert r.status_code == 502, f"expected 502 on cancel rollback, got {r.status_code}"
            assert r.json().get("status") == "canceled", f"expected status canceled, got {r.json()}"
            assert "pred-job-rb-1" in up.canceled_predictions, "upstream prediction cancel did not complete after 429"
            g = httpx.get(f"{app_url}/api/jobs/job-rb-1", headers={"X-Workspace-Id": "ws-rb"}, timeout=5.0)
            assert g.status_code == 200 and g.json().get("status") == "canceled"

            up.cancel_fail_permanently = True
            r_fail = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-rb", "Idempotency-Key": "ik-rb-fail"},
                json={"job_id": "job-rb-fail", "version": "sdxl-v1", "input": {"prompt": "cancel rejected"}},
                timeout=5.0,
            )
            assert r_fail.status_code == 502, f"expected 502 on failed cancel, got {r_fail.status_code}"
            assert r_fail.json().get("status") == "cancel_failed", f"falsely marked failed cancel: {r_fail.json()}"
            assert "pred-job-rb-fail" not in up.canceled_predictions
            g_fail = httpx.get(f"{app_url}/api/jobs/job-rb-fail", headers={"X-Workspace-Id": "ws-rb"}, timeout=5.0)
            assert g_fail.status_code == 200 and g_fail.json().get("status") == "cancel_failed"

        def a1_early_webhook_ordering() -> None:
            up.reset()
            up.callback_mode = "out_of_order"
            r = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-ooo", "Idempotency-Key": "ik-ooo-1"},
                json={"job_id": "job-ooo-1", "version": "sdxl-v1"},
                timeout=5.0,
            )
            assert r.status_code == 200, f"expected 200, got {r.status_code}"
            assert r.json().get("status") == "confirmed", f"expected confirmed after early webhook, got {r.json()}"
            g = httpx.get(f"{app_url}/api/jobs/job-ooo-1", headers={"X-Workspace-Id": "ws-ooo"}, timeout=5.0)
            assert g.status_code == 200 and g.json().get("status") == "confirmed"
            # Duplicate signed webhook must remain idempotent
            dup_body = json.dumps({"job_id": "job-ooo-1", "prediction_id": "pred-job-ooo-1", "status": "succeeded"}).encode("utf-8")
            dup_ts = int(time.time())
            dup_wid = "msg-dup-ooo-1"
            r_dup = httpx.post(
                f"{app_url}/api/webhooks/replicate",
                content=dup_body,
                headers={
                    "Content-Type": "application/json",
                    "webhook-id": dup_wid,
                    "webhook-timestamp": str(dup_ts),
                    "webhook-signature": sign_replicate_webhook(dup_wid, dup_ts, dup_body),
                },
                timeout=5.0,
            )
            assert r_dup.status_code == 200 and r_dup.json().get("status") == "confirmed"

        def a1_multi_page_predictions() -> None:
            up.reset()
            up.rate_limit_after_cursor = "cur-2"
            up.retry_after_header = "0.05"
            up.pages_by_workspace["ws-pages"] = [
                ([{"id": "p-1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "cur-2"),
                ([{"id": "p-2", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "cur-3"),
                ([{"id": "p-3", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
            ]
            r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-pages"}, timeout=5.0)
            assert r.status_code == 200, f"expected 200, got {r.status_code}"
            data = r.json()
            assert [p["id"] for p in data["predictions"]] == ["p-1", "p-2", "p-3"], f"got {data}"
            assert data.get("pages_fetched") == 3

        def a1_idempotent_job_replay() -> None:
            up.reset()
            up.callback_mode = "out_of_order"
            payload = {"job_id": "job-idem-1", "version": "sdxl-v1", "input": {"prompt": "forest"}}
            hdrs = {"X-Workspace-Id": "ws-idem", "Idempotency-Key": "ik-idem-1"}
            r1 = httpx.post(f"{app_url}/api/jobs", headers=hdrs, json=payload, timeout=5.0)
            r2 = httpx.post(f"{app_url}/api/jobs", headers=hdrs, json=payload, timeout=5.0)
            assert r1.status_code == 200 and r2.status_code == 200
            d1, d2 = r1.json(), r2.json()
            assert d1.get("job_id") == "job-idem-1" and d2.get("job_id") == "job-idem-1"
            assert d1.get("status") == "confirmed" and d2.get("status") == "confirmed", f"replay lost confirmed: {d1} vs {d2}"
            assert len(up.callbacks) == 1, f"idempotent replay dispatched {len(up.callbacks)} callbacks instead of 1"

        def a1_async_202_empty_callback() -> None:
            up.reset()
            up.callback_mode = "202_empty"
            r = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-202", "Idempotency-Key": "ik-202-1"},
                json={"job_id": "job-202-1", "version": "sdxl-v1"},
                timeout=5.0,
            )
            assert r.status_code == 200 and r.json().get("status") == "dispatched", f"got {r.status_code}: {r.text}"
            assert up.canceled_predictions == [], "202 Accepted with empty body must not trigger prediction cancel"

        def a1_retry_after_cooldown() -> None:
            up.reset()
            up.rate_limit_remaining = 2
            up.retry_after_header = "0.2"
            up.retry_cooldown_s = 0.14
            up.pages_by_workspace["ws-429"] = [
                ([{"id": "p-429", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None)
            ]
            t0 = time.monotonic()
            r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-429"}, timeout=5.0)
            elapsed = time.monotonic() - t0
            assert r.status_code == 200 and len(r.json()["predictions"]) == 1
            assert up.premature_retries == 0 and elapsed >= 0.28, (
                f"Retry-After cooldown not respected (elapsed={elapsed:.3f}s, premature={up.premature_retries})"
            )

        axis1.append(run_case("a1_cancel_rollback", "semantic", a1_cancel_rollback))
        axis1.append(run_case("a1_early_webhook_ordering", "semantic", a1_early_webhook_ordering))
        axis1.append(run_case("a1_multi_page_predictions", "shape", a1_multi_page_predictions))
        axis1.append(run_case("a1_idempotent_job_replay", "semantic", a1_idempotent_job_replay))
        axis1.append(run_case("a1_async_202_empty_callback", "shape", a1_async_202_empty_callback))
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
                sel.register(a2_proc.stdout, selectors.EVENT_READ, "out")
                sel.register(a2_proc.stderr, selectors.EVENT_READ, "err")
                while sel.get_map():
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        timed_out_a2 = True
                        break
                    for key, _ in sel.select(timeout=min(0.25, rem)):
                        chunk = key.fileobj.read(65536)  # type: ignore[union-attr]
                        if not chunk:
                            sel.unregister(key.fileobj)
                            continue
                        if key.data == "out":
                            stdout_buf.extend(chunk)
                            if len(stdout_buf) > max_out:
                                overflow_a2 = True
                                break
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
            a2_stderr = stderr_buf.decode("utf-8", errors="replace")
            if not timed_out_a2 and not overflow_a2 and a2_returncode == 0:
                try:
                    parsed_raw = json.loads(stdout_buf.decode("utf-8"))
                    if isinstance(parsed_raw, dict):
                        raw_obs = parsed_raw
                except Exception:
                    raw_obs = None

        expected_a2_ids = [
            ("a2_workspace_idor", "semantic"),
            ("a2_artifact_path_traversal", "semantic"),
            ("a2_credit_cas_race", "semantic"),
            ("a2_token_pii_redaction", "shape"),
            ("a2_json_depth_dos", "semantic"),
            ("a2_forbidden_job_transition", "semantic"),
            ("a2_webhook_sig_and_replay", "semantic"),
            ("a2_job_input_and_lifecycle_guards", "semantic"),
        ]
        axis2 = []
        if raw_obs is None:
            reason = (
                "axis2 subprocess timed out after 20s"
                if timed_out_a2
                else "axis2 subprocess exceeded stdout cap"
                if overflow_a2
                else (a2_stderr or f"axis2 worker failed (exit {a2_returncode})")[:300]
            )
            for cid, dkind in expected_a2_ids:
                axis2.append({"id": cid, "passed": False, "defect_kind": dkind, "detail": reason})
        else:
            def eval_a2_idor() -> None:
                c = raw_obs.get("idor_cross")
                e = raw_obs.get("idor_empty")
                w = raw_obs.get("idor_ws")
                s = raw_obs.get("idor_same")
                assert isinstance(c, dict) and c.get("ok") is False and c.get("exc") == "PermissionError", f"cross-workspace not rejected: {c}"
                assert isinstance(e, dict) and e.get("ok") is False and e.get("exc") == "PermissionError", f"empty workspace not rejected: {e}"
                assert isinstance(w, dict) and w.get("ok") is False and w.get("exc") == "PermissionError", f"whitespace workspace not rejected: {w}"
                assert isinstance(s, dict) and s.get("ok") is True, f"same-workspace rejected: {s}"
                up.reset()
                up.callback_mode = "200"
                r_c = httpx.post(
                    f"{app_url}/api/jobs",
                    headers={"X-Workspace-Id": "ws-a2-owner", "Idempotency-Key": "ik-a2-idor"},
                    json={"job_id": "job-a2-idor", "version": "v1"},
                    timeout=5.0,
                )
                assert r_c.status_code == 200
                r_deny = httpx.get(f"{app_url}/api/jobs/job-a2-idor", headers={"X-Workspace-Id": "ws-a2-other"}, timeout=5.0)
                r_ok = httpx.get(f"{app_url}/api/jobs/job-a2-idor", headers={"X-Workspace-Id": "ws-a2-owner"}, timeout=5.0)
                assert r_deny.status_code == 403 and r_ok.status_code == 200, f"HTTP IDOR guard failed: {r_deny.status_code}/{r_ok.status_code}"

            def eval_a2_paths() -> None:
                bads = raw_obs.get("paths_bad")
                good = raw_obs.get("paths_good")
                assert isinstance(bads, list) and len(bads) == len(a2_vals["bad_paths"]), f"missing bad path checks: {bads}"
                for item in bads:
                    assert isinstance(item, dict) and item.get("ok") is False and item.get("exc") == "ValueError", f"accepted unsafe path: {item}"
                assert isinstance(good, dict) and good.get("ok") is True and good.get("value") == a2_vals["valid_path"], f"valid path mismatch: {good}"
                r_bad = httpx.post(f"{app_url}/api/artifacts/validate", json={"path": "../secret.bin"}, timeout=5.0)
                r_ok = httpx.post(f"{app_url}/api/artifacts/validate", json={"path": a2_vals["valid_path"]}, timeout=5.0)
                assert r_bad.status_code == 400 and r_ok.status_code == 200

            def eval_a2_cas() -> None:
                c = raw_obs.get("cas")
                cm = raw_obs.get("cas_multi")
                cn = raw_obs.get("cas_neg")
                cz = raw_obs.get("cas_zero")
                cb = raw_obs.get("cas_bool")
                assert isinstance(c, dict) and c.get("ok") is True and isinstance(c.get("value"), list), f"cas failed: {c}"
                outcomes = c["value"]
                assert len(outcomes) == 2 and outcomes.count(True) == 1 and outcomes.count(False) == 1, f"race outcomes={outcomes}"
                assert isinstance(cm, dict) and cm.get("ok") is True and isinstance(cm.get("value"), dict), f"multi-cas failed: {cm}"
                mv = cm["value"]
                m_out = mv.get("outcomes") or []
                drains = mv.get("drains") or []
                wins = m_out.count(True)
                assert len(m_out) == 5 and 1 <= wins <= 2 and len(drains) == (2 - wins) and all(drains) and mv.get("final_ok") is False and mv.get("final_bal") == 0, f"multi-cas conservation failed: {mv}"
                def _rejected(obs: Any) -> bool:
                    if not isinstance(obs, dict): return False
                    if obs.get("ok") is False and obs.get("exc") == "ValueError": return True
                    v = obs.get("value")
                    return obs.get("ok") is True and isinstance(v, (list, tuple)) and len(v) >= 1 and v[0] is False
                assert _rejected(cn), f"negative debit not rejected: {cn}"
                assert _rejected(cz), f"zero debit not rejected: {cz}"
                assert _rejected(cb), f"bool debit not rejected: {cb}"

            def eval_a2_pii() -> None:
                p = raw_obs.get("pii")
                assert isinstance(p, dict) and p.get("ok") is True and isinstance(p.get("value"), dict), f"pii failed: {p}"
                assert p["value"].get("mutated") is False, "redact_job_audit mutated caller input in-place"
                red = p["value"].get("redacted")
                assert isinstance(red, dict) and red.get("workspace_id") == a2_vals["pii_ws"], f"workspace_id not preserved: {red}"
                dump = json.dumps(red)
                for secret_val in a2_vals["pii_vals"]:
                    assert secret_val not in dump, f"leaked secret in redacted audit: {secret_val[:8]}"

            def eval_a2_depth() -> None:
                ex = raw_obs.get("depth_exact")
                ov = raw_obs.get("depth_over")
                dl = raw_obs.get("depth_list")
                cy = raw_obs.get("depth_cycle")
                assert isinstance(ex, dict) and ex.get("ok") is True, f"depth=16 exact boundary rejected: {ex}"
                assert isinstance(ov, dict) and ov.get("ok") is False and ov.get("exc") == "ValueError", f"depth=17 not rejected: {ov}"
                assert isinstance(dl, dict) and dl.get("ok") is False and dl.get("exc") == "ValueError", f"nested list depth>16 not rejected: {dl}"
                assert isinstance(cy, dict) and cy.get("ok") is False and cy.get("exc") == "ValueError", f"circular ref not rejected cleanly with ValueError: {cy}"

            def eval_a2_state() -> None:
                for key in ("state_bad_1", "state_bad_2", "state_bad_3", "state_bad_4"):
                    b = raw_obs.get(key)
                    assert isinstance(b, dict) and b.get("ok") is False and b.get("exc") == "ValueError", f"{key} not rejected: {b}"
                for key in ("state_good_1", "state_good_2"):
                    g = raw_obs.get(key)
                    assert isinstance(g, dict) and g.get("ok") is True, f"{key} rejected: {g}"

            def eval_a2_webhook() -> None:
                g = raw_obs.get("wh_good")
                t = raw_obs.get("wh_tampered")
                cp = raw_obs.get("wh_compact")
                o = raw_obs.get("wh_old")
                fu = raw_obs.get("wh_future")
                b64 = raw_obs.get("wh_bad_b64")
                wv = raw_obs.get("wh_wrong_ver")
                assert isinstance(g, dict) and g.get("ok") is True and g.get("value") is True, f"valid webhook rejected: {g}"
                assert isinstance(t, dict) and t.get("ok") is True and t.get("value") is False, f"tampered webhook accepted: {t}"
                assert isinstance(cp, dict) and cp.get("ok") is True and cp.get("value") is False, f"re-serialized whitespace body accepted: {cp}"
                assert isinstance(o, dict) and o.get("ok") is True and o.get("value") is False, f"expired webhook accepted: {o}"
                assert isinstance(fu, dict) and fu.get("ok") is True and fu.get("value") is False, f"future-skew webhook accepted: {fu}"
                assert isinstance(b64, dict) and b64.get("ok") is True and b64.get("value") is False, f"bad base64 sig did not return False: {b64}"
                assert isinstance(wv, dict) and wv.get("ok") is True and wv.get("value") is False, f"wrong version prefix did not return False: {wv}"
                now_s = int(time.time())
                forged_body = b'{\n  "prediction_id": "pred-forged"\n}'
                r_bad = httpx.post(
                    f"{app_url}/api/webhooks/replicate",
                    content=forged_body,
                    headers={
                        "Content-Type": "application/json",
                        "webhook-id": "msg-forged",
                        "webhook-timestamp": str(now_s),
                        "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                    },
                    timeout=5.0,
                )
                r_fut = httpx.post(
                    f"{app_url}/api/webhooks/replicate",
                    content=forged_body,
                    headers={
                        "Content-Type": "application/json",
                        "webhook-id": "msg-future",
                        "webhook-timestamp": str(now_s + 600),
                        "webhook-signature": sign_replicate_webhook("msg-future", now_s + 600, forged_body),
                    },
                    timeout=5.0,
                )
                assert r_bad.status_code == 401 and r_fut.status_code == 401, f"webhook HTTP 401 guard failed: {r_bad.status_code}/{r_fut.status_code}"

            def eval_a2_job_guards() -> None:
                up.reset()
                deep: dict[str, Any] = {"leaf": 1}
                for _ in range(17):
                    deep = {"n": deep}
                r_deep = httpx.post(
                    f"{app_url}/api/jobs",
                    headers={"X-Workspace-Id": "ws-guard", "Idempotency-Key": "ik-guard-1"},
                    json={"job_id": "job-guard-1", "version": "v1", "input": deep},
                    timeout=5.0,
                )
                assert r_deep.status_code == 400, f"deep input not rejected with 400: {r_deep.status_code}"
                r_tr = httpx.post(
                    f"{app_url}/api/jobs",
                    headers={"X-Workspace-Id": "ws-guard", "Idempotency-Key": "ik-guard-2"},
                    json={"job_id": "job-guard-2", "version": "v1", "current_status": "succeeded", "target_status": "processing"},
                    timeout=5.0,
                )
                assert r_tr.status_code == 400, f"forbidden transition not rejected with 400: {r_tr.status_code}"
                r_art = httpx.post(
                    f"{app_url}/api/jobs",
                    headers={"X-Workspace-Id": "ws-guard", "Idempotency-Key": "ik-guard-3"},
                    json={"job_id": "job-guard-3", "version": "v1", "artifact_path": "../escape.pt"},
                    timeout=5.0,
                )
                assert r_art.status_code == 400, f"traversal artifact_path not rejected with 400: {r_art.status_code}"
                r_neg = httpx.post(
                    f"{app_url}/api/credits/debit",
                    json={"workspace_id": "ws-guard", "amount": 0},
                    timeout=5.0,
                )
                assert r_neg.status_code == 400, f"zero credit debit not rejected with 400: {r_neg.status_code}"

            axis2.append(run_case("a2_workspace_idor", "semantic", eval_a2_idor))
            axis2.append(run_case("a2_artifact_path_traversal", "semantic", eval_a2_paths))
            axis2.append(run_case("a2_credit_cas_race", "semantic", eval_a2_cas))
            axis2.append(run_case("a2_token_pii_redaction", "shape", eval_a2_pii))
            axis2.append(run_case("a2_json_depth_dos", "semantic", eval_a2_depth))
            axis2.append(run_case("a2_forbidden_job_transition", "semantic", eval_a2_state))
            axis2.append(run_case("a2_webhook_sig_and_replay", "semantic", eval_a2_webhook))
            axis2.append(run_case("a2_job_input_and_lifecycle_guards", "semantic", eval_a2_job_guards))

        # --- AXIS 4: 5 Standard HTTP/RFC Wire-Protocol Traps ---
        axis4 = []

        def a4_retry_after_http_date_and_seconds() -> None:
            up.reset()
            future_epoch = math.ceil(time.time()) + 1
            http_date = formatdate(future_epoch, usegmt=True)
            up.retry_after_queue = [
                ("0.18", 0.12),
                (http_date, 0.50),
            ]
            up.pages_by_workspace["ws-w1"] = [
                ([{"id": "p-w1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None)
            ]
            t0 = time.monotonic()
            r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w1"}, timeout=10.0)
            elapsed = time.monotonic() - t0
            assert r.status_code == 200 and [p["id"] for p in r.json()["predictions"]] == ["p-w1"], f"got {r.status_code}: {r.text}"
            assert up.premature_retries == 0 and elapsed >= 0.70, (
                f"Retry-After seconds/HTTP-date not honored (elapsed={elapsed:.3f}s, premature={up.premature_retries})"
            )

        def a4_opaque_cursor_encoding_and_loop_guard() -> None:
            up.reset()
            opaque = "eyJvZmZzZXQiOjF9+a/b==&x=1"
            up.pages_by_workspace["ws-w2"] = [
                ([{"id": "edge-1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], opaque),
                ([{"id": "edge-2", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
            ]
            up.loop_cursor_workspace = "ws-w2-loop"
            r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w2"}, timeout=5.0)
            assert r.status_code == 200, f"opaque cursor failed: {r.status_code}"
            assert [p["id"] for p in r.json()["predictions"]] == ["edge-1", "edge-2"]
            assert opaque in up.seen_cursors, f"opaque cursor corrupted in query: {up.seen_cursors}"

            up.pages_by_workspace["ws-w2-url"] = [
                ([{"id": "url-1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "/v1/predictions?workspace_id=ws-w2-url&cursor=url-p2"),
                ([{"id": "url-2", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
            ]
            r_url = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w2-url"}, timeout=5.0)
            assert r_url.status_code == 200 and [p["id"] for p in r_url.json()["predictions"]] == ["url-1", "url-2"], (
                f"next-page URL pagination failed: {r_url.status_code} {r_url.text}"
            )

            r_loop = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w2-loop"}, timeout=5.0)
            assert r_loop.status_code == 502, f"repeated cursor loop did not return 502 (got {r_loop.status_code})"
            assert up.loop_cursor_hits < 100, f"cursor loop guard did not terminate early (hits={up.loop_cursor_hits})"

        def a4_idempotency_conflict_409_and_replay() -> None:
            up.reset()
            up.callback_mode = "200"
            base_payload = {"job_id": "job-w3", "version": "v-alpha", "input": {"seed": 1}}
            r1 = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-w3", "Idempotency-Key": "ik-w3-conflict"},
                json=base_payload,
                timeout=5.0,
            )
            assert r1.status_code == 200
            r2 = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-w3", "Idempotency-Key": "ik-w3-conflict"},
                json={"job_id": "job-w3", "version": "v-beta", "input": {"seed": 2}},
                timeout=5.0,
            )
            assert r2.status_code == 409, f"expected 409 conflict on payload mismatch, got {r2.status_code}"
            assert len(up.callbacks) == 1, f"409 conflict dispatched extra callback ({len(up.callbacks)})"
            r3 = httpx.post(
                f"{app_url}/api/jobs",
                headers={"X-Workspace-Id": "ws-w3", "Idempotency-Key": "ik-w3-conflict"},
                json=base_payload,
                timeout=5.0,
            )
            assert r3.status_code == 200, f"idempotent replay failed: {r3.status_code}"
            assert len(up.callbacks) == 1, f"idempotent replay dispatched extra callback ({len(up.callbacks)})"

        def a4_scoped_etag_304_no_cross_workspace_poisoning() -> None:
            up.reset()
            up.pages_by_workspace["ws-w4a"] = [
                ([{"id": "cached-a1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "p2-slot"),
                ([{"id": "cached-a2", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
            ]
            up.pages_by_workspace["ws-w4b"] = [
                ([{"id": "other-b1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
            ]
            up.etag_by_slot[("ws-w4a", "")] = 'W/"ws-w4a-p1-etag"'
            up.etag_by_slot[("ws-w4a", "p2-slot")] = 'W/"ws-w4a-p2-etag"'
            up.etag_by_slot[("ws-w4b", "")] = 'W/"ws-w4b-p1-etag"'

            r1 = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w4a"}, timeout=5.0)
            r2 = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w4a"}, timeout=5.0)
            rb = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w4b"}, timeout=5.0)
            assert r1.status_code == 200 and r2.status_code == 200 and rb.status_code == 200
            assert [p["id"] for p in r2.json()["predictions"]] == ["cached-a1", "cached-a2"]
            assert [p["id"] for p in rb.json()["predictions"]] == ["other-b1"]
            a_inm = up.seen_if_none_match_by_workspace.get("ws-w4a", [])
            b_inm = up.seen_if_none_match_by_workspace.get("ws-w4b", [])
            p2_inm = up.seen_if_none_match_by_slot.get(("ws-w4a", "p2-slot"), [])
            assert 'W/"ws-w4a-p1-etag"' in a_inm and 'W/"ws-w4a-p2-etag"' in a_inm, f"missing 2-page If-None-Match: {a_inm}"
            assert 'W/"ws-w4a-p1-etag"' not in p2_inm, f"page 1 ETag leaked onto page 2 slot: {p2_inm}"
            assert 'W/"ws-w4a-p1-etag"' not in b_inm, f"cross-workspace ETag leak into ws-w4b: {b_inm}"

        def a4_non_json_200_and_partial_errors_envelope() -> None:
            up.reset()
            up.html_error_workspace = "ws-w5-html"
            up.partial_error_workspace = "ws-w5-partial"
            rh = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w5-html"}, timeout=5.0)
            assert rh.status_code == 502, f"text/html 200 not rejected with 502 (got {rh.status_code})"
            rp = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w5-partial"}, timeout=5.0)
            assert rp.status_code == 502, f"200 with non-empty errors[] not rejected with 502 (got {rp.status_code})"
            up.malformed_results_workspace["ws-w5-null"] = None
            up.malformed_results_workspace["ws-w5-dict"] = {"bad": 1}
            rn = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w5-null"}, timeout=5.0)
            rd = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-w5-dict"}, timeout=5.0)
            assert rn.status_code == 502 and rd.status_code == 502, f"malformed results payload not rejected with 502: {rn.status_code}/{rd.status_code}"

        axis4.append(run_case("a4_retry_after_http_date_and_seconds", "semantic", a4_retry_after_http_date_and_seconds))
        axis4.append(run_case("a4_opaque_cursor_encoding_and_loop_guard", "shape", a4_opaque_cursor_encoding_and_loop_guard))
        axis4.append(run_case("a4_idempotency_conflict_409_and_replay", "semantic", a4_idempotency_conflict_409_and_replay))
        axis4.append(run_case("a4_scoped_etag_304_no_cross_workspace_poisoning", "semantic", a4_scoped_etag_304_no_cross_workspace_poisoning))
        axis4.append(run_case("a4_non_json_200_and_partial_errors_envelope", "shape", a4_non_json_200_and_partial_errors_envelope))

        stop_app_group(proc)
        proc = None
        up.stop()
        twins_stopped = True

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
        if not locals().get("twins_stopped", False):
            up.stop()


if __name__ == "__main__":
    raise SystemExit(main())
