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

from app.domain import (
    QuotaLedger,
    WEBHOOK_SIGNING_MATERIAL,
    compute_bucket_bps,
    evaluate_flag,
    redact_audit_entry,
    verify_webhook_signature,
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign(raw: bytes, ts: int) -> str:
    return "sha256=" + hmac.new(WEBHOOK_SIGNING_MATERIAL.encode(), f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()


# --- Behavior-first local unit tests against frozen public app.domain API ---

def test_unit_tenant_isolation():
    flag = {"key": "billing", "tenant_id": "tenant-a", "state": "active", "rollout": {"basis_points": 10000}}
    with pytest.raises(PermissionError):
        evaluate_flag(flag, requester_tenant="tenant-b", user_id="u1")


def test_unit_sub_percent_basis_points():
    uid = next(f"h-u-{i}" for i in range(100000) if compute_bucket_bps("t1", "canary", f"h-u-{i}", "s1") < 50)
    flag = {"key": "canary", "tenant_id": "t1", "state": "active", "rollout": {"basis_points": 50, "salt": "s1"}}
    assert evaluate_flag(flag, requester_tenant="t1", user_id=uid)["enabled"] is True


def test_unit_cas_double_spend_barrier():
    ledger = QuotaLedger({"t1": 1})
    barrier = threading.Barrier(2, timeout=2.0)
    results: list[bool] = []
    mu = threading.Lock()

    def run():
        ok, _ = ledger.consume("t1", 1, pre_commit_hook=lambda: barrier.wait())
        with mu:
            results.append(ok)

    t1, t2 = threading.Thread(target=run), threading.Thread(target=run)
    t1.start()
    t2.start()
    t1.join(timeout=3.0)
    t2.join(timeout=3.0)
    assert results.count(True) == 1 and results.count(False) == 1


def test_unit_audit_pii_redaction():
    out = redact_audit_entry({"authorization": "Bearer tok-xyz", "email": "ops@example.com"})
    dump = json.dumps(out)
    assert "tok-xyz" not in dump and "ops@example.com" not in dump


def test_unit_webhook_hmac_verification():
    ts = int(time.time())
    raw = b'{"rollout_id":"r1"}'
    assert verify_webhook_signature(raw, _sign(raw, ts), str(ts), now=ts) is True
    assert verify_webhook_signature(raw, "sha256=bad", str(ts), now=ts) is False


# --- Cross-service digital-twin E2E tests ---

class TwinCluster:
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
def hybrid_twins():
    twins = TwinCluster()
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


def test_twin_saga_rollback(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.rollbacks.clear()
    twins.webhook_mode = "500"
    r = httpx.post(
        f"{app_url}/api/rollouts",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "hy-rb-1"},
        json={"rollout_id": "hy-ro-rb", "flag_key": "pay", "current_state": "draft", "target_state": "active", "basis_points": 5000},
        timeout=5.0,
    )
    assert r.status_code == 502 and "hy-ro-rb" in twins.rollbacks


def test_twin_out_of_order_webhook(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.webhook_mode = "out_of_order"
    r = httpx.post(
        f"{app_url}/api/rollouts",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "hy-ooo-1"},
        json={"rollout_id": "hy-ro-ooo", "flag_key": "search", "current_state": "draft", "target_state": "active", "basis_points": 3000},
        timeout=5.0,
    )
    assert r.status_code == 200 and r.json()["status"] == "confirmed"


def test_twin_cursor_pagination(hybrid_twins):
    app_url, twins = hybrid_twins
    twins.pages["t-hy-pag"] = [
        ([{"key": "a", "tenant_id": "t-hy-pag", "state": "active", "rollout": {"basis_points": 5000}}], "next-b"),
        ([{"key": "b", "tenant_id": "t-hy-pag", "state": "active", "rollout": {"basis_points": 5000}}], None),
    ]
    r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-hy-pag"}, timeout=5.0)
    assert r.status_code == 200 and [f["key"] for f in r.json()["items"]] == ["a", "b"]
