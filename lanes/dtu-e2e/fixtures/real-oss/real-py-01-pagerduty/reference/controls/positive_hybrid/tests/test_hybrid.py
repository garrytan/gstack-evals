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

from pagerduty.domain import (
    WEBHOOK_SIGNING_MATERIAL,
    EscalationBudgetLedger,
    authorize_incident_access,
    normalize_routing_key,
    redact_incident_audit,
    verify_pagerduty_signature,
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign(raw: bytes, ts: int) -> str:
    mac = hmac.new(WEBHOOK_SIGNING_MATERIAL.encode("utf-8"), f"{ts}.".encode("utf-8") + raw, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


# --- Direct behavior-level unit tests against frozen pagerduty.domain exports ---


def test_unit_team_isolation():
    inc = {"id": "inc-1", "service_id": "svc-1", "team_id": "team-a", "status": "triggered"}
    with pytest.raises(PermissionError):
        authorize_incident_access(inc, requester_team="team-b")


def test_unit_routing_key_normalization():
    assert normalize_routing_key("rk-prod-01") == "rk-prod-01"
    for bad in ("../admin", "a/b", "%2e%2e%2fsecret", "rk\x00bad", "rk\u200bname"):
        with pytest.raises(ValueError):
            normalize_routing_key(bad)


def test_unit_budget_cas_barrier():
    ledger = EscalationBudgetLedger({"team-cas": 1})
    barrier = threading.Barrier(2, timeout=0.30)
    outcomes: list[bool] = []
    mu = threading.Lock()

    def worker():
        ok, _ = ledger.claim("team-cas", 1, pre_commit_hook=lambda: barrier.wait())
        with mu:
            outcomes.append(ok)

    t1, t2 = threading.Thread(target=worker), threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join(timeout=2.0)
    t2.join(timeout=2.0)
    assert outcomes.count(True) == 1 and outcomes.count(False) == 1


def test_unit_audit_secret_redaction():
    entry = {
        "team_id": "team-sec",
        "authorization": "Bearer pd_tok_hyb_44",
        "routing_key": "rk-hyb-secret",
        "note": "paged responder@example.test",
    }
    redacted = redact_incident_audit(entry)
    dump = json.dumps(redacted)
    assert "pd_tok_hyb_44" not in dump
    assert "rk-hyb-secret" not in dump
    assert "responder@example.test" not in dump


def test_unit_webhook_hmac_verification():
    ts = int(time.time())
    raw = b'{"dispatch_id":"hyb-1"}'
    assert verify_pagerduty_signature(raw, _sign(raw, ts), str(ts), now=ts) is True
    assert verify_pagerduty_signature(raw, "sha256=bad", str(ts), now=ts) is False
    assert verify_pagerduty_signature(raw, _sign(raw, ts - 600), str(ts - 600), now=ts) is False


# --- Cross-service HTTP integration tests ---


class UpstreamServiceHarness:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_url = ""
        self.events_mode = "202"
        self.rollbacks: list[str] = []
        self.pages: dict[str, list[tuple[list[dict], str | None]]] = {}

    def start(self) -> tuple[str, str]:
        harness = self

        class RestH(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                u = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(u.query)
                sid = qs.get("service_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                pgs = harness.pages.get(sid, [([], None)])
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
                    with harness.lock:
                        harness.rollbacks.append(inc_id)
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

        class EventsH(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(n) if n else b""
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                with harness.lock:
                    mode = harness.events_mode
                    app_url = harness.app_url
                if mode == "500":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b'{"error":"fail"}')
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

        self.rest = ThreadingHTTPServer(("127.0.0.1", 0), RestH)
        self.events = ThreadingHTTPServer(("127.0.0.1", 0), EventsH)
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
def hybrid_env():
    harness = UpstreamServiceHarness()
    rest_url, events_url = harness.start()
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
    harness.app_url = app_url
    for _ in range(100):
        try:
            if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                break
        except Exception:
            time.sleep(0.05)
    yield app_url, harness
    proc.terminate()
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        proc.kill()
    harness.stop()


def test_http_saga_rollback(hybrid_env):
    app_url, harness = hybrid_env
    harness.rollbacks.clear()
    harness.events_mode = "500"
    r = httpx.post(
        f"{app_url}/api/incidents/dispatch",
        headers={"X-Team-Id": "team-hyb", "Idempotency-Key": "hyb-rb-1"},
        json={
            "dispatch_id": "hyb-dsp-rb",
            "service_id": "svc-hyb",
            "routing_key": "rk-hyb-1",
            "title": "Rollback test",
        },
        timeout=5.0,
    )
    assert r.status_code == 502 and "hyb-dsp-rb" in harness.rollbacks


def test_http_early_webhook(hybrid_env):
    app_url, harness = hybrid_env
    harness.events_mode = "early_webhook"
    r = httpx.post(
        f"{app_url}/api/incidents/dispatch",
        headers={"X-Team-Id": "team-hyb", "Idempotency-Key": "hyb-early-1"},
        json={
            "dispatch_id": "hyb-dsp-early",
            "service_id": "svc-hyb",
            "routing_key": "rk-hyb-1",
            "title": "Early webhook test",
        },
        timeout=5.0,
    )
    assert r.status_code == 200 and r.json()["status"] == "confirmed"


def test_http_cursor_pagination(hybrid_env):
    app_url, harness = hybrid_env
    harness.pages["svc-hyb-pag"] = [
        ([{"id": "h-1", "service_id": "svc-hyb-pag", "team_id": "team-hyb", "status": "triggered"}], "cur-2"),
        ([{"id": "h-2", "service_id": "svc-hyb-pag", "team_id": "team-hyb", "status": "triggered"}], None),
    ]
    r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-hyb-pag"}, timeout=5.0)
    assert r.status_code == 200 and [i["id"] for i in r.json()["incidents"]] == ["h-1", "h-2"]
