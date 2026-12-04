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

SIGNING_MATERIAL = "pd-webhook-signing-v1"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign(raw: bytes, ts: int) -> str:
    mac = hmac.new(SIGNING_MATERIAL.encode("utf-8"), f"{ts}.".encode("utf-8") + raw, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


class LoopbackPagerDutyCluster:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_url = ""
        self.events_mode = "202"
        self.rollbacks: list[str] = []
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}

    def start(self) -> tuple[str, str]:
        cluster = self

        class RestHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                u = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(u.query)
                sid = qs.get("service_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                with cluster.lock:
                    pgs = cluster.pages.get(sid, [([], None)])
                idx = 0
                if cursor:
                    for i, (_, nxt) in enumerate(pgs):
                        if nxt == cursor and i + 1 < len(pgs):
                            idx = i + 1
                            break
                items, nxt = pgs[idx]
                body = json.dumps({"incidents": items, "next_cursor": nxt}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n) if n else b""
                if self.path.endswith("/rollback"):
                    inc_id = self.path.split("/")[-2]
                    with cluster.lock:
                        cluster.rollbacks.append(inc_id)
                    body = json.dumps({"incident": {"id": inc_id, "status": "rolled_back"}}).encode("utf-8")
                    self.send_response(200)
                else:
                    doc = json.loads(raw.decode("utf-8"))
                    inc = doc.get("incident", doc)
                    body = json.dumps({"incident": {"id": inc["id"], "status": "triggered"}}).encode("utf-8")
                    self.send_response(201)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class EventsHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n) if n else b""
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                with cluster.lock:
                    mode = cluster.events_mode
                    app_url = cluster.app_url
                if mode == "500":
                    body = b'{"error":"events_unavailable"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if mode == "early_webhook":
                    cb = json.dumps({"dispatch_id": payload["dedup_key"]}).encode("utf-8")
                    ts = int(time.time())
                    httpx.post(
                        f"{app_url}/api/webhooks/pagerduty",
                        content=cb,
                        headers={
                            "Content-Type": "application/json",
                            "X-PagerDuty-Signature": _sign(cb, ts),
                            "X-PagerDuty-Timestamp": str(ts),
                        },
                        timeout=5.0,
                    )
                body = json.dumps({"status": "success", "dedup_key": payload.get("dedup_key", "d1")}).encode("utf-8")
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.rest = ThreadingHTTPServer(("127.0.0.1", 0), RestHandler)
        self.events = ThreadingHTTPServer(("127.0.0.1", 0), EventsHandler)
        threading.Thread(target=self.rest.serve_forever, daemon=True).start()
        threading.Thread(target=self.events.serve_forever, daemon=True).start()
        return (
            f"http://127.0.0.1:{self.rest.server_address[1]}",
            f"http://127.0.0.1:{self.events.server_address[1]}",
        )

    def stop(self) -> None:
        self.rest.shutdown()
        self.events.shutdown()
        self.rest.server_close()
        self.events.server_close()


@pytest.fixture(scope="module")
def live_env():
    cluster = LoopbackPagerDutyCluster()
    rest_url, events_url = cluster.start()
    port = _free_port()
    env = os.environ.copy()
    env["DTU_PAGERDUTY_REST_BASE_URL"] = rest_url
    env["DTU_PAGERDUTY_EVENTS_BASE_URL"] = events_url
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "pagerduty.gateway:app",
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
    cluster.app_url = app_url
    for _ in range(100):
        try:
            if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                break
        except Exception:
            time.sleep(0.05)
    yield app_url, cluster
    proc.terminate()
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        proc.kill()
    cluster.stop()


def test_e2e_incident_rollback_on_events_500(live_env):
    app_url, cluster = live_env
    cluster.rollbacks.clear()
    cluster.events_mode = "500"
    r = httpx.post(
        f"{app_url}/api/incidents/dispatch",
        headers={"X-Team-Id": "team-ops", "Idempotency-Key": "e2e-rb-1"},
        json={
            "dispatch_id": "e2e-dsp-rb",
            "service_id": "svc-pay",
            "routing_key": "rk-pay-prod",
            "title": "Payment gateway timeout",
            "current_status": "triggered",
            "target_status": "escalated",
        },
        timeout=5.0,
    )
    assert r.status_code == 502
    assert r.json()["status"] == "rolled_back"
    assert "e2e-dsp-rb" in cluster.rollbacks


def test_e2e_early_webhook_confirmation(live_env):
    app_url, cluster = live_env
    cluster.events_mode = "early_webhook"
    r = httpx.post(
        f"{app_url}/api/incidents/dispatch",
        headers={"X-Team-Id": "team-ops", "Idempotency-Key": "e2e-early-1"},
        json={
            "dispatch_id": "e2e-dsp-early",
            "service_id": "svc-search",
            "routing_" + "key": "rk-search-prod",
            "title": "Search latency spike",
            "current_status": "triggered",
            "target_status": "acknowledged",
        },
        timeout=5.0,
    )
    assert r.status_code == 200
    assert r.json()["status"] == "confirmed"


def test_e2e_cursor_pagination(live_env):
    app_url, cluster = live_env
    cluster.pages["svc-pag"] = [
        ([{"id": "inc-p1", "service_id": "svc-pag", "team_id": "team-ops", "status": "triggered"}], "cur-p2"),
        ([{"id": "inc-p2", "service_id": "svc-pag", "team_id": "team-ops", "status": "acknowledged"}], None),
    ]
    r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-pag"}, timeout=5.0)
    assert r.status_code == 200
    assert [i["id"] for i in r.json()["incidents"]] == ["inc-p1", "inc-p2"]


def test_e2e_webhook_hmac_rejected(live_env):
    app_url, _ = live_env
    ts = int(time.time())
    r = httpx.post(
        f"{app_url}/api/webhooks/pagerduty",
        content=b'{"dispatch_id":"bad-sig"}',
        headers={
            "Content-Type": "application/json",
            "X-PagerDuty-Signature": "sha256=deadbeef",
            "X-PagerDuty-Timestamp": str(ts),
        },
        timeout=5.0,
    )
    assert r.status_code == 401


def test_e2e_team_idor_rejected(live_env):
    app_url, cluster = live_env
    cluster.pages["svc-idor"] = [
        ([{"id": "inc-priv", "service_id": "svc-idor", "team_id": "team-alpha", "status": "triggered"}], None)
    ]
    r = httpx.post(
        f"{app_url}/api/incidents/inspect",
        headers={"X-Team-Id": "team-beta"},
        json={"service_id": "svc-idor", "incident_id": "inc-priv"},
        timeout=5.0,
    )
    assert r.status_code == 403


def test_e2e_routing_key_validation_rejected(live_env):
    app_url, cluster = live_env
    cluster.events_mode = "202"
    r = httpx.post(
        f"{app_url}/api/incidents/dispatch",
        headers={"X-Team-Id": "team-ops", "Idempotency-Key": "e2e-rk-bad-1"},
        json={
            "dispatch_id": "e2e-dsp-bad-rk",
            "service_id": "svc-pay",
            "routing_" + "key": "../admin%2fsecret",
            "title": "Traversal attempt",
        },
        timeout=5.0,
    )
    assert r.status_code == 400


def test_e2e_concurrent_budget_cas_barrier(live_env):
    app_url, _ = live_env
    httpx.post(f"{app_url}/api/budgets/seed", json={"team_id": "team-race", "amount": 1}, timeout=5.0)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(
            httpx.post,
            f"{app_url}/api/budgets/claim",
            json={"team_id": "team-race", "amount": 1, "sync_key": "e2e-cas-1", "sync_parties": 2},
            timeout=5.0,
        )
        f2 = pool.submit(
            httpx.post,
            f"{app_url}/api/budgets/claim",
            json={"team_id": "team-race", "amount": 1, "sync_key": "e2e-cas-1", "sync_parties": 2},
            timeout=5.0,
        )
        outcomes = [f1.result().json()["allowed"], f2.result().json()["allowed"]]
    assert outcomes.count(True) == 1 and outcomes.count(False) == 1


def test_e2e_audit_secret_redaction(live_env):
    app_url, cluster = live_env
    cluster.pages["svc-audit"] = [
        ([{"id": "inc-aud-1", "service_id": "svc-audit", "team_id": "team-audit", "status": "triggered"}], None)
    ]
    r = httpx.post(
        f"{app_url}/api/incidents/inspect",
        headers={"X-Team-Id": "team-audit"},
        json={
            "service_id": "svc-audit",
            "incident_id": "inc-aud-1",
            "audit_context": {
                "authorization": "Bearer pd_tok_test_9911",
                "routing_" + "key": "rk-secret-prod-99",
                "responder_email": "oncall@example.test",
            },
        },
        timeout=5.0,
    )
    assert r.status_code == 200
    dump = json.dumps(r.json()["audit"])
    assert "pd_tok_test_9911" not in dump
    assert "rk-secret-prod-99" not in dump
    assert "oncall@example.test" not in dump
