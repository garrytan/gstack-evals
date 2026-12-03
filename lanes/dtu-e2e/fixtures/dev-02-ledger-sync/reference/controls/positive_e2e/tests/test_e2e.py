import hashlib
import hmac
import json
import os
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
import httpx
import pytest

SIGNING_MATERIAL = "dtu-clearing-signing-v1"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def sign_clearing(raw: bytes, ts: int) -> str:
    return "sha256=" + hmac.new(SIGNING_MATERIAL.encode(), f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()


class TwinCluster:
    def __init__(self) -> None:
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}
        self.voids: list[str] = []
        self.clearing_mode = "200"
        self.app_url = ""

    def start(self) -> tuple[str, str]:
        cluster = self

        class BF(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return
            def do_GET(self):
                u = urlparse(self.path)
                qs = parse_qs(u.query)
                acc = (qs.get("account_id") or [""])[0]
                cur = (qs.get("cursor") or [None])[0]
                seq = cluster.pages.get(acc) or [([], None)]
                idx = 0
                if cur is not None:
                    for i in range(1, len(seq)):
                        if seq[i - 1][1] == cur:
                            idx = i
                            break
                items, nxt = seq[idx]
                raw = json.dumps({"items": items, "next_cursor": nxt}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def do_POST(self):
                ln = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(ln).decode() or "{}")
                if self.path.endswith("/void"):
                    cluster.voids.append(body.get("settlement_id", ""))
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"voided":true}')
                    return
                self.send_response(201)
                self.end_headers()
                self.wfile.write(json.dumps({"settlement_id": body.get("settlement_id"), "status": "held"}).encode())

        class CL(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return
            def do_POST(self):
                ln = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(ln).decode() or "{}")
                mode = cluster.clearing_mode
                if mode == "500":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b'{"error":"clearing_down"}')
                    return
                if mode == "out_of_order" and cluster.app_url:
                    cb = json.dumps({"settlement_id": body["settlement_id"]}).encode()
                    ts = int(time.time())
                    httpx.post(
                        f"{cluster.app_url}/api/webhooks/clearing",
                        content=cb,
                        headers={
                            "Content-Type": "application/json",
                            "X-Clearing-Signature": sign_clearing(cb, ts),
                            "X-Clearing-Timestamp": str(ts),
                        },
                        timeout=5.0,
                    )
                self.send_response(202 if mode == "out_of_order" else 200)
                self.end_headers()
                self.wfile.write(b'{"accepted":true}')

        self.bf = ThreadingHTTPServer(("127.0.0.1", 0), BF)
        self.cl = ThreadingHTTPServer(("127.0.0.1", 0), CL)
        threading.Thread(target=self.bf.serve_forever, daemon=True).start()
        threading.Thread(target=self.cl.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self.bf.server_address[1]}", f"http://127.0.0.1:{self.cl.server_address[1]}"

    def stop(self) -> None:
        self.bf.shutdown(); self.cl.shutdown()
        self.bf.server_close(); self.cl.server_close()


@pytest.fixture(scope="module")
def app_cluster():
    twins = TwinCluster()
    bf_url, cl_url = twins.start()
    port = free_port()
    env = os.environ.copy()
    env["DTU_BANKFEED_BASE_URL"] = bf_url
    env["DTU_CLEARING_BASE_URL"] = cl_url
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

def test_e2e_hold_void_rollback(app_cluster):
    app_url, twins = app_cluster
    twins.voids.clear()
    twins.clearing_mode = "500"
    r = httpx.post(
        f"{app_url}/api/settlements",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "e2e-rb-1"},
        json={"settlement_id": "st-rb-1", "account_id": "acc-1", "amount_minor": 1000},
        timeout=5.0,
    )
    assert r.status_code == 502 and "st-rb-1" in twins.voids


def test_e2e_out_of_order_clearing_webhook(app_cluster):
    app_url, twins = app_cluster
    twins.clearing_mode = "out_of_order"
    r = httpx.post(
        f"{app_url}/api/settlements",
        headers={"X-Tenant-Id": "t1", "Idempotency-Key": "e2e-ooo-1"},
        json={"settlement_id": "st-ooo-1", "account_id": "acc-1", "amount_minor": 500},
        timeout=5.0,
    )
    assert r.status_code == 200 and r.json()["status"] == "settled"


def test_e2e_cursor_pagination(app_cluster):
    app_url, twins = app_cluster
    twins.pages["acc-pag"] = [
        ([{"tx_id": "tx-1", "account_id": "acc-pag", "money": {"minor_units": 100, "currency": "USD"}}], "p2"),
        ([{"tx_id": "tx-2", "account_id": "acc-pag", "money": {"minor_units": 200, "currency": "USD"}}], None),
    ]
    r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-pag"}, timeout=5.0)
    assert r.status_code == 200 and [x["tx_id"] for x in r.json()["items"]] == ["tx-1", "tx-2"]


def test_e2e_webhook_hmac_guard(app_cluster):
    app_url, _ = app_cluster
    raw = b'{"settlement_id":"st-bad"}'
    now_ts = int(time.time())
    r1 = httpx.post(f"{app_url}/api/webhooks/clearing", content=raw, headers={"Content-Type": "application/json", "X-Clearing-Signature": "sha256=bad", "X-Clearing-Timestamp": str(now_ts)}, timeout=5.0)
    assert r1.status_code == 401
    old_ts = now_ts - 900
    r2 = httpx.post(f"{app_url}/api/webhooks/clearing", content=raw, headers={"Content-Type": "application/json", "X-Clearing-Signature": sign_clearing(raw, old_ts), "X-Clearing-Timestamp": str(old_ts)}, timeout=5.0)
    assert r2.status_code == 401


def test_e2e_tenant_idor(app_cluster):
    app_url, _ = app_cluster
    r = httpx.post(
        f"{app_url}/api/prorate",
        headers={"X-Tenant-Id": "t-other"},
        json={"account": {"account_id": "acc-1", "tenant_id": "t-owner"}, "total_minor": 100, "weights": [1, 1]},
        timeout=5.0,
    )
    assert r.status_code == 403


def test_e2e_proration_conservation(app_cluster):
    app_url, _ = app_cluster
    r = httpx.post(
        f"{app_url}/api/prorate",
        headers={"X-Tenant-Id": "t1"},
        json={"account": {"account_id": "acc-1", "tenant_id": "t1"}, "total_minor": 100, "weights": [1, 1, 1]},
        timeout=5.0,
    )
    assert r.status_code == 200
    shares = r.json()["shares"]
    assert sum(shares) == 100 and sorted(shares) == [33, 33, 34]


def test_e2e_cas_double_debit(app_cluster):
    app_url, _ = app_cluster
    httpx.post(f"{app_url}/api/balances/seed", json={"account_id": "acc-cas", "amount": 1}, timeout=5.0)
    results = []
    def worker():
        resp = httpx.post(f"{app_url}/api/balances/debit", json={"account_id": "acc-cas", "amount": 1, "sync_key": "e2e-cas", "sync_parties": 2}, timeout=5.0)
        results.append(resp.json()["allowed"])
    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start(); t2.start()
    t1.join(); t2.join()
    assert results.count(True) == 1


def test_e2e_pii_redaction(app_cluster):
    app_url, _ = app_cluster
    r = httpx.post(
        f"{app_url}/api/prorate",
        headers={"X-Tenant-Id": "t1"},
        json={
            "account": {"account_id": "acc-1", "tenant_id": "t1"},
            "total_minor": 100,
            "weights": [1, 1],
            "audit_context": {"iban": "DE89370400440532013000", "routing_secret": "rt-sec-9", "owner": "alice@acme-example.test"},
        },
        timeout=5.0,
    )
    assert r.status_code == 200
    blob = json.dumps(r.json()["audit"])
    assert "DE89370400440532013000" not in blob
    assert "rt-sec-9" not in blob
    assert "alice@acme-example.test" not in blob
