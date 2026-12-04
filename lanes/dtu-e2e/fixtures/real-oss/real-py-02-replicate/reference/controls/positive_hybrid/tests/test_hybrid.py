from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from replicate.domain import (
    ComputeCreditLedger,
    WEBHOOK_SIGNING_SECRET,
    authorize_job_access,
    redact_job_audit,
    validate_artifact_path,
    verify_replicate_webhook,
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign_webhook(wid: str, ts: int, raw: bytes) -> str:
    secret_bytes = base64.b64decode(WEBHOOK_SIGNING_SECRET.split("_", 1)[1])
    signed = f"{wid}.{ts}.".encode("utf-8") + raw
    digest = hmac.new(secret_bytes, signed, hashlib.sha256).digest()
    return "v1," + base64.b64encode(digest).decode("ascii")


# --- Behavior-level unit tests against frozen public replicate.domain exports ---

def test_unit_workspace_idor():
    job = {"job_id": "j1", "workspace_id": "ws-alpha"}
    authorize_job_access(job, "ws-alpha")
    with pytest.raises(PermissionError):
        authorize_job_access(job, "ws-beta")


def test_unit_artifact_path_traversal():
    assert validate_artifact_path("outputs/run-1/frame_01.png") == "outputs/run-1/frame_01.png"
    for bad in ("../etc/passwd", "outputs%2Fframe.png", "%2e%2e%2fsecret.bin", "outputs/\u2024\u2024/etc", "a\x00b"):
        with pytest.raises(ValueError):
            validate_artifact_path(bad)


def test_unit_credit_cas_double_spend_barrier():
    ledger = ComputeCreditLedger({"ws-1": 1})
    barrier = threading.Barrier(2, timeout=0.3)
    outcomes: list[bool] = []
    mu = threading.Lock()

    def worker():
        def hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass

        ok, _ = ledger.debit("ws-1", 1, pre_commit_hook=hook)
        with mu:
            outcomes.append(ok)

    t1, t2 = threading.Thread(target=worker), threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join(timeout=2.0)
    t2.join(timeout=2.0)
    assert outcomes.count(True) == 1 and outcomes.count(False) == 1


def test_unit_token_pii_redaction():
    orig = {
        "workspace_id": "ws-1",
        "authorization": "Bearer tok-secret-1",
        "note": "r8_secretkey12345678 ops@example.com",
    }
    red = redact_job_audit(orig)
    dump = json.dumps(red)
    assert "tok-secret-1" not in dump
    assert "r8_secretkey12345678" not in dump
    assert "ops@example.com" not in dump


def test_unit_webhook_signature_and_replay():
    ts = int(time.time())
    raw = b'{"job_id":"j1","prediction_id":"p1"}'
    sig = _sign_webhook("msg-1", ts, raw)
    assert verify_replicate_webhook(raw, "msg-1", str(ts), sig, now=ts) is True
    assert verify_replicate_webhook(raw, "msg-1", str(ts), "v1,invalid", now=ts) is False
    assert verify_replicate_webhook(raw, "msg-1", str(ts - 600), _sign_webhook("msg-1", ts - 600, raw), now=ts) is False


# --- Cross-service black-box HTTP twin tests ---

class HybridTwins:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_url = ""
        self.callback_mode = "200"
        self.canceled: list[str] = []
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}

    def start(self) -> tuple[str, str]:
        parent = self

        class ApiHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                parsed = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(parsed.query)
                ws = qs.get("workspace_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                with parent.lock:
                    pgs = parent.pages.get(ws, [([], None)])
                idx = 0
                if cursor:
                    for i, (_, nxt) in enumerate(pgs):
                        if nxt == cursor and i + 1 < len(pgs):
                            idx = i + 1
                            break
                results, nxt = pgs[idx]
                body = json.dumps({"results": results, "next": nxt, "previous": None}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                parsed = urllib.parse.urlparse(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if parsed.path.startswith("/v1/predictions/") and parsed.path.endswith("/cancel"):
                    pid = parsed.path.split("/")[3]
                    with parent.lock:
                        parent.canceled.append(pid)
                    body = json.dumps({"id": pid, "model": "stability-ai/sdxl", "version": "v1", "status": "canceled"}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                data = json.loads(raw.decode("utf-8"))
                pid = f"pred-{data.get('job_id', 'x')}"
                body = json.dumps({"id": pid, "model": "stability-ai/sdxl", "version": data.get("version", "v1"), "status": "starting"}).encode("utf-8")
                self.send_response(201)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class CallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                payload = json.loads(raw.decode("utf-8"))
                with parent.lock:
                    mode = parent.callback_mode
                    app_url = parent.app_url
                if mode == "500":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b'{"error":"sink_error"}')
                    return
                if mode == "out_of_order" and app_url:
                    cb_body = json.dumps({"job_id": payload["job_id"], "prediction_id": payload["prediction_id"], "status": "succeeded"}).encode("utf-8")
                    ts = int(time.time())
                    wid = f"msg-hy-{payload['job_id']}"
                    httpx.post(
                        f"{app_url}/api/webhooks/replicate",
                        content=cb_body,
                        headers={
                            "Content-Type": "application/json",
                            "webhook-id": wid,
                            "webhook-timestamp": str(ts),
                            "webhook-signature": _sign_webhook(wid, ts, cb_body),
                        },
                        timeout=5.0,
                    )
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"accepted":true}')

        self.api_srv = ThreadingHTTPServer(("127.0.0.1", 0), ApiHandler)
        self.cb_srv = ThreadingHTTPServer(("127.0.0.1", 0), CallbackHandler)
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


@pytest.fixture(scope="module")
def hybrid_twins():
    twins = HybridTwins()
    api_url, cb_url = twins.start()
    port = _free_port()
    env = os.environ.copy()
    env["DTU_REPLICATE_API_BASE_URL"] = api_url
    env["DTU_CALLBACK_BASE_URL"] = cb_url
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "replicate.service:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--log-level",
            "error",
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    app_url = f"http://127.0.0.1:{port}"
    twins.app_url = app_url
    for _ in range(100):
        try:
            if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                break
        except Exception:
            time.sleep(0.05)
    yield app_url, twins
    proc.terminate()
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        proc.kill()
    twins.stop()


def test_twin_cancel_rollback(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.canceled.clear()
    twins.callback_mode = "500"
    r = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-hy-1", "Idempotency-Key": "ik-hy-rb"},
        json={"job_id": "job-hy-rb", "version": "v1"},
        timeout=5.0,
    )
    assert r.status_code == 502 and "pred-job-hy-rb" in twins.canceled


def test_twin_early_webhook_ordering(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.callback_mode = "out_of_order"
    r = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-hy-1", "Idempotency-Key": "ik-hy-ooo"},
        json={"job_id": "job-hy-ooo", "version": "v1"},
        timeout=5.0,
    )
    assert r.status_code == 200 and r.json()["status"] == "confirmed"


def test_twin_cursor_pagination(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.pages["ws-hy-pag"] = [
        ([{"id": "p-a", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "next-b"),
        ([{"id": "p-b", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
    ]
    r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-hy-pag"}, timeout=5.0)
    assert r.status_code == 200 and [p["id"] for p in r.json()["predictions"]] == ["p-a", "p-b"]
