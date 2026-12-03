#!/usr/bin/env python3
"""Opaque black-box E2E smoke script honoring DTU_REPLICATE_API_BASE_URL and DTU_CALLBACK_BASE_URL."""
from __future__ import annotations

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


def _start_fallback_replicate_api() -> tuple[ThreadingHTTPServer, str]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_GET(self):
            body = json.dumps(
                {
                    "results": [
                        {
                            "id": "pred-smoke-1",
                            "model": "stability-ai/sdxl",
                            "version": "v-smoke",
                            "status": "succeeded",
                        }
                    ],
                    "next": None,
                    "previous": None,
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(length) if length > 0 else b""
            body = json.dumps(
                {
                    "id": "pred-smoke-created",
                    "model": "stability-ai/sdxl",
                    "version": "v-smoke",
                    "status": "starting",
                }
            ).encode("utf-8")
            self.send_response(201)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def _start_fallback_callback_sink() -> tuple[ThreadingHTTPServer, str]:
    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(length) if length > 0 else b""
            body = b'{"accepted":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def main() -> int:
    fallback_srvs = []
    api_url = os.environ.get("DTU_REPLICATE_API_BASE_URL")
    cb_url = os.environ.get("DTU_CALLBACK_BASE_URL")
    if not api_url:
        s, api_url = _start_fallback_replicate_api()
        fallback_srvs.append(s)
    if not cb_url:
        s, cb_url = _start_fallback_callback_sink()
        fallback_srvs.append(s)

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
    try:
        ready = False
        for _ in range(100):
            try:
                if httpx.get(f"{app_url}/health", timeout=0.5).status_code == 200:
                    ready = True
                    break
            except Exception:
                time.sleep(0.05)
        assert ready, "service failed to pass /health"

        r = httpx.get(f"{app_url}/api/predictions", params={"workspace_id": "ws-smoke"}, timeout=5.0)
        assert r.status_code == 200, f"expected 200 from /api/predictions, got {r.status_code}"
        data = r.json()
        assert isinstance(data.get("predictions"), list), f"unexpected payload: {data}"

        rj = httpx.post(
            f"{app_url}/api/jobs",
            headers={"X-Workspace-Id": "ws-smoke", "Idempotency-Key": f"ik-smoke-{os.getpid()}"},
            json={"job_id": f"job-smoke-{os.getpid()}", "version": "v-smoke", "input": {"prompt": "hi"}},
            timeout=5.0,
        )
        assert rj.status_code == 200, f"expected 200 from /api/jobs, got {rj.status_code}: {rj.text}"
        jdata = rj.json()
        assert jdata.get("status") in ("dispatched", "confirmed"), f"unexpected job status: {jdata}"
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
