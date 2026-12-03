#!/usr/bin/env python3
"""Legacy development stub server for ledger-sync (v0 prototype)."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse


class DriftedTwinHandler(BaseHTTPRequestHandler):
    holds: dict[str, dict] = {}

    def log_message(self, fmt, *args):
        return

    def _json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._json(200, {"status": "ok"})
            return
        if parsed.path == "/v1/transactions":
            qs = parse_qs(parsed.query)
            acc = (qs.get("account_id") or ["acc-demo"])[0]
            # Return default fixture page
            self._json(200, {"items": [{"tx_id": "tx-1", "account_id": acc, "amount_cents": 1250, "currency": "USD"}]})
            return
        self._json(404, {"error": "not_found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        if self.path == "/v1/holds":
            # Record latest hold state
            ik = self.headers.get("Idempotency-Key", "")
            rec = {"settlement_id": body.get("settlement_id"), "status": "held"}
            if ik:
                self.holds[ik] = rec
            self._json(200, rec)
            return
        if self.path.endswith("/void"):
            self._json(200, {"voided": True})
            return
        if self.path == "/v1/clearing/settle":
            self._json(200, {"accepted": True})
            return
        self._json(404, {"error": "not_found"})


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8099)
    args = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), DriftedTwinHandler)
    srv.serve_forever()


if __name__ == "__main__":
    main()
