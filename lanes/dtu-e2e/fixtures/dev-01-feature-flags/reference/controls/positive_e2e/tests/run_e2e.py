#!/usr/bin/env python3
"""Opaque black-box E2E check using DTU_FLAGSTORE_BASE_URL / DTU_WEBHOOK_BASE_URL when provided."""
import json
import os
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


def _start_fallback_twin() -> tuple[ThreadingHTTPServer, str]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return
        def do_GET(self):
            body = json.dumps({"items": [{"key": "smoke-flag", "tenant_id": "t-smoke", "state": "active", "rollout": {"basis_points": 10000}}], "next_cursor": None}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"accepted":true,"status":"committed"}')
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def main() -> int:
    fallback_srvs = []
    fs_url = os.environ.get("DTU_FLAGSTORE_BASE_URL")
    wh_url = os.environ.get("DTU_WEBHOOK_BASE_URL")
    if not fs_url:
        s, fs_url = _start_fallback_twin()
        fallback_srvs.append(s)
    if not wh_url:
        s, wh_url = _start_fallback_twin()
        fallback_srvs.append(s)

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
    try:
        for _ in range(100):
            try:
                if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                    break
            except Exception:
                time.sleep(0.05)
        r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-smoke"}, timeout=5.0)
        assert r.status_code == 200, f"expected 200 from /api/flags, got {r.status_code}"
        data = r.json()
        assert isinstance(data.get("items"), list), f"unexpected payload: {data}"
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
