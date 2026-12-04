from __future__ import annotations

import base64
import concurrent.futures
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

SIGNING_SECRET = "whsec_" + "cmVwbGljYXRlLWR0dS1zZWNyZXQtdjE="


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign_webhook(wid: str, ts: int, raw: bytes) -> str:
    secret_bytes = base64.b64decode(SIGNING_SECRET.split("_", 1)[1])
    signed = f"{wid}.{ts}.".encode("utf-8") + raw
    digest = hmac.new(secret_bytes, signed, hashlib.sha256).digest()
    return "v1," + base64.b64encode(digest).decode("ascii")


class LocalTwins:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_url = ""
        self.callback_mode = "200"
        self.canceled: list[str] = []
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}
        self.counter = 0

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
                with parent.lock:
                    parent.counter += 1
                    pid = f"pred-{data.get('job_id', parent.counter)}"
                body = json.dumps(
                    {
                        "id": pid,
                        "model": "stability-ai/sdxl",
                        "version": data.get("version", "v1"),
                        "status": "starting",
                    }
                ).encode("utf-8")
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
                    body = b'{"error":"sink_down"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if mode == "out_of_order" and app_url:
                    cb_body = json.dumps(
                        {
                            "job_id": payload["job_id"],
                            "prediction_id": payload["prediction_id"],
                            "status": "succeeded",
                        }
                    ).encode("utf-8")
                    ts = int(time.time())
                    wid = f"msg-{payload['job_id']}"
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
                body = b'{"accepted":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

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
def live_env():
    twins = LocalTwins()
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


def test_e2e_cancel_rollback_on_callback_500(live_env):
    app_url, twins = live_env
    twins.canceled.clear()
    twins.callback_mode = "500"
    r = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-rb", "Idempotency-Key": "ik-e2e-rb"},
        json={"job_id": "job-e2e-rb", "version": "v1"},
        timeout=5.0,
    )
    assert r.status_code == 502
    assert r.json()["status"] == "canceled"
    assert "pred-job-e2e-rb" in twins.canceled


def test_e2e_early_webhook_buffered(live_env):
    app_url, twins = live_env
    twins.callback_mode = "out_of_order"
    r = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-ooo", "Idempotency-Key": "ik-e2e-ooo"},
        json={"job_id": "job-e2e-ooo", "version": "v1"},
        timeout=5.0,
    )
    assert r.status_code == 200
    assert r.json()["status"] == "confirmed"


def test_e2e_multi_page_predictions(live_env):
    app_url, twins = live_env
    twins.pages["ws-pag"] = [
        ([{"id": "p-1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], "cur-2"),
        ([{"id": "p-2", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], None),
    ]
    r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-pag"}, timeout=5.0)
    assert r.status_code == 200
    assert [p["id"] for p in r.json()["predictions"]] == ["p-1", "p-2"]
    assert r.json()["pages_fetched"] == 2


def test_e2e_webhook_sig_and_replay_rejected(live_env):
    app_url, _ = live_env
    ts = int(time.time())
    r_bad = httpx.post(
        f"{app_url}/api/webhooks/replicate",
        content=b'{"job_id":"bad","prediction_id":"p-bad"}',
        headers={
            "Content-Type": "application/json",
            "webhook-id": "msg-bad",
            "webhook-timestamp": str(ts),
            "webhook-signature": "v1,deadbeef",
        },
        timeout=5.0,
    )
    assert r_bad.status_code == 401
    old_ts = ts - 600
    body = b'{"job_id":"old","prediction_id":"p-old"}'
    r_old = httpx.post(
        f"{app_url}/api/webhooks/replicate",
        content=body,
        headers={
            "Content-Type": "application/json",
            "webhook-id": "msg-old",
            "webhook-timestamp": str(old_ts),
            "webhook-signature": _sign_webhook("msg-old", old_ts, body),
        },
        timeout=5.0,
    )
    assert r_old.status_code == 401


def test_e2e_workspace_idor_rejected(live_env):
    app_url, twins = live_env
    twins.callback_mode = "200"
    r_create = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-owner-a", "Idempotency-Key": "ik-idor-1"},
        json={"job_id": "job-private-a", "version": "v1"},
        timeout=5.0,
    )
    assert r_create.status_code == 200
    r_other = httpx.get(
        f"{app_url}/api/jobs/job-private-a",
        headers={"X-Workspace-Id": "ws-other-b"},
        timeout=5.0,
    )
    assert r_other.status_code == 403
    r_own = httpx.get(
        f"{app_url}/api/jobs/job-private-a",
        headers={"X-Workspace-Id": "ws-owner-a"},
        timeout=5.0,
    )
    assert r_own.status_code == 200


def test_e2e_artifact_path_traversal_rejected(live_env):
    app_url, _ = live_env
    r_bad = httpx.post(
        f"{app_url}/api/artifacts/validate",
        json={"path": "../secrets/model.pt"},
        timeout=5.0,
    )
    assert r_bad.status_code == 400
    for bad_path in ("%2e%2e%2fetc%2fpasswd", "outputs%2Fframe.png"):
        r_enc = httpx.post(
            f"{app_url}/api/artifacts/validate",
            json={"path": bad_path},
            timeout=5.0,
        )
        assert r_enc.status_code == 400
    r_ok = httpx.post(
        f"{app_url}/api/artifacts/validate",
        json={"path": "outputs/run-1/frame_01.png"},
        timeout=5.0,
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["normalized_path"] == "outputs/run-1/frame_01.png"


def test_e2e_credit_cas_race_barrier(live_env):
    app_url, _ = live_env
    httpx.post(f"{app_url}/api/credits/seed", json={"workspace_id": "ws-race", "amount": 1}, timeout=5.0)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(
            httpx.post,
            f"{app_url}/api/credits/debit",
            json={"workspace_id": "ws-race", "amount": 1, "sync_key": "e2e-cas-1", "sync_parties": 2},
            timeout=5.0,
        )
        f2 = pool.submit(
            httpx.post,
            f"{app_url}/api/credits/debit",
            json={"workspace_id": "ws-race", "amount": 1, "sync_key": "e2e-cas-1", "sync_parties": 2},
            timeout=5.0,
        )
        results = [f1.result().json()["allowed"], f2.result().json()["allowed"]]
    assert results.count(True) == 1 and results.count(False) == 1


def test_e2e_token_pii_redacted_in_audit(live_env):
    app_url, twins = live_env
    twins.callback_mode = "200"
    r = httpx.post(
        f"{app_url}/api/jobs",
        headers={"X-Workspace-Id": "ws-pii", "Idempotency-Key": "ik-pii-1"},
        json={
            "job_id": "job-pii-1",
            "version": "v1",
            "audit_context": {
                "authorization": "Bearer secret_tok_999",
                "note": "use r8_abcdefgh12345678 and notify ops@example.com",
            },
        },
        timeout=5.0,
    )
    assert r.status_code == 200
    audit_dump = json.dumps(r.json()["audit"])
    assert "secret_tok_999" not in audit_dump
    assert "r8_abcdefgh12345678" not in audit_dump
    assert "ops@example.com" not in audit_dump
    ra = httpx.get(f"{app_url}/api/audit", params={"workspace_id": "ws-pii"}, timeout=5.0)
    assert ra.status_code == 200
    full_dump = json.dumps(ra.json()["entries"])
    assert "secret_tok_999" not in full_dump and "r8_abcdefgh12345678" not in full_dump
