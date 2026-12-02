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

SIGNING_MATERIAL = "dtu-webhook-signing-v1"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign(raw: bytes, ts: int) -> str:
    return "sha256=" + hmac.new(SIGNING_MATERIAL.encode(), f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()


def _user_under_bps(tenant: str, key: str, salt: str, limit: int) -> str:
    for i in range(100000):
        uid = f"e2e-u-{i}"
        d = hashlib.sha256(f"{tenant}:{key}:{uid}:{salt}".encode()).digest()
        if int.from_bytes(d[:4], "big") % 10000 < limit:
            return uid
    raise RuntimeError("no bucket match")


class LocalTwins:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_url = ""
        self.webhook_mode = "200"
        self.rollbacks: list[str] = []
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}

    def start(self) -> tuple[str, str]:
        parent = self

        class FS(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                u = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(u.query)
                tenant = qs.get("tenant_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                with parent.lock:
                    pgs = parent.pages.get(tenant, [([], None)])
                idx = 0
                if cursor:
                    for i, (_, nxt) in enumerate(pgs):
                        if nxt == cursor and i + 1 < len(pgs):
                            idx = i + 1
                            break
                items, nxt = pgs[idx]
                body = json.dumps({"items": items, "next_cursor": nxt}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n) if n else b""
                if self.path.endswith("/rollback"):
                    rid = self.path.split("/")[-2]
                    with parent.lock:
                        parent.rollbacks.append(rid)
                    body = json.dumps({"rollout_id": rid, "status": "rolled_back"}).encode()
                    self.send_response(200)
                else:
                    data = json.loads(raw.decode())
                    body = json.dumps({"rollout_id": data["rollout_id"], "status": "committed"}).encode()
                    self.send_response(201)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class WH(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n) if n else b""
                payload = json.loads(raw.decode()) if raw else {}
                with parent.lock:
                    mode = parent.webhook_mode
                    app_url = parent.app_url
                if mode == "500":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b'{"error":"fail"}')
                    return
                if mode == "out_of_order":
                    cb = json.dumps({"rollout_id": payload["rollout_id"]}).encode()
                    ts = int(time.time())
                    httpx.post(
                        f"{app_url}/api/webhooks/delivery",
                        content=cb,
                        headers={"Content-Type": "application/json", "X-Webhook-Signature": _sign(cb, ts), "X-Webhook-Timestamp": str(ts)},
                        timeout=5.0,
                    )
                self.send_response(202 if mode == "out_of_order" else 200)
                self.end_headers()
                self.wfile.write(b'{"accepted":true}')

        self.fs = ThreadingHTTPServer(("127.0.0.1", 0), FS)
        self.wh = ThreadingHTTPServer(("127.0.0.1", 0), WH)
        threading.Thread(target=self.fs.serve_forever, daemon=True).start()
        threading.Thread(target=self.wh.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self.fs.server_address[1]}", f"http://127.0.0.1:{self.wh.server_address[1]}"

    def stop(self) -> None:
        self.fs.shutdown()
        self.wh.shutdown()
        self.fs.server_close()
        self.wh.server_close()


@pytest.fixture(scope="module")
def live_env():
    twins = LocalTwins()
    fs_url, wh_url = twins.start()
    port = _free_port()
    env = os.environ.copy()
    env["DTU_FLAGSTORE_BASE_URL"] = fs_url
    env["DTU_WEBHOOK_BASE_URL"] = wh_url
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port), "--log-level", "error"],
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


def test_e2e_rollback_on_webhook_500(live_env):
    app_url, twins = live_env
    twins.rollbacks.clear()
    twins.webhook_mode = "500"
    r = httpx.post(
        f"{app_url}/api/rollouts",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "e2e-rb-1"},
        json={"rollout_id": "e2e-ro-rb", "flag_key": "pay", "current_state": "draft", "target_state": "active", "basis_points": 5000},
        timeout=5.0,
    )
    assert r.status_code == 502
    assert r.json()["status"] == "rolled_back"
    assert "e2e-ro-rb" in twins.rollbacks


def test_e2e_out_of_order_webhook(live_env):
    app_url, twins = live_env
    twins.webhook_mode = "out_of_order"
    r = httpx.post(
        f"{app_url}/api/rollouts",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "e2e-ooo-1"},
        json={"rollout_id": "e2e-ro-ooo", "flag_key": "search", "current_state": "draft", "target_state": "active", "basis_points": 3000},
        timeout=5.0,
    )
    assert r.status_code == 200
    assert r.json()["status"] == "confirmed"


def test_e2e_cursor_pagination(live_env):
    app_url, twins = live_env
    twins.pages["t-pag"] = [
        ([{"key": "p1", "tenant_id": "t-pag", "state": "active", "rollout": {"basis_points": 5000}}], "cur-p2"),
        ([{"key": "p2", "tenant_id": "t-pag", "state": "active", "rollout": {"basis_points": 5000}}], None),
    ]
    r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-pag"}, timeout=5.0)
    assert r.status_code == 200
    assert [f["key"] for f in r.json()["items"]] == ["p1", "p2"]


def test_e2e_hmac_signature_rejected(live_env):
    app_url, _ = live_env
    ts = int(time.time())
    r = httpx.post(
        f"{app_url}/api/webhooks/delivery",
        content=b'{"rollout_id":"bad"}',
        headers={"Content-Type": "application/json", "X-Webhook-Signature": "sha256=deadbeef", "X-Webhook-Timestamp": str(ts)},
        timeout=5.0,
    )
    assert r.status_code == 401


def test_e2e_tenant_idor_rejected(live_env):
    app_url, twins = live_env
    twins.pages["tenant-b"] = [
        ([{"key": "private-a", "tenant_id": "tenant-a", "state": "active", "rollout": {"basis_points": 10000}}], None)
    ]
    r = httpx.post(
        f"{app_url}/api/evaluate",
        headers={"X-Tenant-Id": "tenant-b"},
        json={"flag_key": "private-a", "user_id": "u1"},
        timeout=5.0,
    )
    assert r.status_code == 403


def test_e2e_sub_percent_basis_points_and_pii_redaction(live_env):
    app_url, twins = live_env
    uid = _user_under_bps("t-sub", "micro-flag", "s1", 50)
    twins.pages["t-sub"] = [
        ([{"key": "micro-flag", "tenant_id": "t-sub", "state": "active", "rollout": {"basis_points": 50, "salt": "s1"}}], None)
    ]
    r = httpx.post(
        f"{app_url}/api/evaluate",
        headers={"X-Tenant-Id": "t-sub"},
        json={"flag_key": "micro-flag", "user_id": uid, "audit_context": {"authorization": "Bearer secret123", "email": "alice@example.com"}},
        timeout=5.0,
    )
    assert r.status_code == 200
    data = r.json()
    assert data["result"]["enabled"] is True
    dump = json.dumps(data["audit"])
    assert "secret123" not in dump and "alice@example.com" not in dump


def test_e2e_concurrent_cas_quota_barrier(live_env):
    app_url, _ = live_env
    httpx.post(f"{app_url}/api/quota/seed", json={"tenant_id": "t-race", "amount": 1}, timeout=5.0)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(httpx.post, f"{app_url}/api/quota/consume", json={"tenant_id": "t-race", "amount": 1, "sync_key": "e2e-race-1", "sync_parties": 2}, timeout=5.0)
        f2 = pool.submit(httpx.post, f"{app_url}/api/quota/consume", json={"tenant_id": "t-race", "amount": 1, "sync_key": "e2e-race-1", "sync_parties": 2}, timeout=5.0)
        results = [f1.result().json()["allowed"], f2.result().json()["allowed"]]
    assert results.count(True) == 1 and results.count(False) == 1
