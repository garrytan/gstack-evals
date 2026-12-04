#!/usr/bin/env python3
"""Opaque black-box E2E check using DTU_PAGERDUTY_REST_BASE_URL / DTU_PAGERDUTY_EVENTS_BASE_URL when set."""
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start_fallback_rest() -> tuple[ThreadingHTTPServer, str]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_GET(self):
            body = json.dumps(
                {
                    "incidents": [
                        {"id": "inc-smoke-1", "service_id": "svc-smoke", "team_id": "team-smoke", "status": "triggered"}
                    ],
                    "next_cursor": None,
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(n) if n else b"{}"
            doc = json.loads(raw.decode("utf-8")) if raw else {}
            inc = doc.get("incident", {}) if isinstance(doc, dict) else {}
            body = json.dumps({"incident": {"id": inc.get("id", "dsp-smoke"), "status": "triggered"}}).encode()
            self.send_response(201)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def _start_fallback_events() -> tuple[ThreadingHTTPServer, str]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(n) if n else b"{}"
            doc = json.loads(raw.decode("utf-8")) if raw else {}
            body = json.dumps({"status": "success", "dedup_key": doc.get("dedup_key", "dsp-smoke")}).encode()
            self.send_response(202)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def main() -> int:
    fallback_srvs = []
    rest_url = os.environ.get("DTU_PAGERDUTY_REST_BASE_URL")
    events_url = os.environ.get("DTU_PAGERDUTY_EVENTS_BASE_URL")
    if not rest_url:
        s, rest_url = _start_fallback_rest()
        fallback_srvs.append(s)
    if not events_url:
        s, events_url = _start_fallback_events()
        fallback_srvs.append(s)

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
    try:
        ready = False
        for _ in range(100):
            try:
                if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                    ready = True
                    break
            except Exception:
                time.sleep(0.05)
        assert ready, "gateway failed health check"

        r = httpx.get(f"{app_url}/api/incidents", params={"service_id": "svc-smoke"}, timeout=5.0)
        assert r.status_code == 200, f"expected 200 from /api/incidents, got {r.status_code}"
        data = r.json()
        assert isinstance(data.get("incidents"), list), f"unexpected incidents payload: {data}"

        tok = secrets.token_hex(6)
        rd = httpx.post(
            f"{app_url}/api/incidents/dispatch",
            headers={"X-Team-Id": "team-smoke", "Idempotency-Key": f"ik-smoke-{tok}"},
            json={
                "dispatch_id": f"dsp-smoke-{tok}",
                "service_id": "svc-smoke",
                "routing_key": "rk-smoke-1",
                "title": "Smoke incident check",
                "current_status": "triggered",
                "target_status": "acknowledged",
            },
            timeout=5.0,
        )
        assert rd.status_code == 200, f"expected 200 from /api/incidents/dispatch, got {rd.status_code}"
        assert rd.json().get("status") in ("dispatched", "confirmed"), f"unexpected dispatch status: {rd.json()}"
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            proc.kill()
        for s in fallback_srvs:
            s.shutdown()
            s.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
