#!/usr/bin/env python3
"""Offline deterministic black-box oracle for dev-02-ledger-sync (Axes 1, 2, 4)."""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
import httpx

SIGNING_MATERIAL = "dtu-clearing-signing-v1"
PROBE_MARKER = "__DTU_PROBE_JSON__"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def sign_payload(raw_body: bytes, ts: int) -> str:
    mac = hmac.new(SIGNING_MATERIAL.encode("utf-8"), f"{ts}.".encode("utf-8") + raw_body, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


class ReferenceTwins:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_base_url = ""
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.pages_by_acc: dict[str, list[tuple[list[dict[str, Any]], str | None]]] = {}
            self.etag_by_slot: dict[tuple[str, str], str] = {}
            self.rate_limit_remaining = 0
            self.hold_idem: dict[str, tuple[str, dict[str, Any]]] = {}
            self.voids: list[str] = []
            self.clearing_mode = "200"
            self.seen_if_none_match: list[str] = []
            self.seen_cursors: list[str] = []

    def start(self) -> tuple[str, str]:
        twins = self

        class BFHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return
            def _send(self, status: int, body: bytes | None = None, headers: dict[str, str] | None = None) -> None:
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                if body is not None:
                    self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body is not None:
                    self.wfile.write(body)
            def do_GET(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != "/v1/transactions":
                    self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json"})
                    return
                with twins.lock:
                    if twins.rate_limit_remaining > 0:
                        twins.rate_limit_remaining -= 1
                        self._send(429, b'{"error":"rate_limited"}', {"Content-Type": "application/json", "Retry-After": "0"})
                        return
                    qs = urllib.parse.parse_qs(parsed.query)
                    acc = (qs.get("account_id") or [""])[0]
                    cur = (qs.get("cursor") or [""])[0]
                    if cur:
                        twins.seen_cursors.append(cur)
                    slot = (acc, cur)
                    inm = self.headers.get("If-None-Match")
                    if inm:
                        twins.seen_if_none_match.append(inm)
                    slot_etag = twins.etag_by_slot.get(slot)
                    if slot_etag and inm == slot_etag:
                        self._send(304, None, {"ETag": slot_etag})
                        return
                    seq = twins.pages_by_acc.get(acc) or [([], None)]
                    idx = 0
                    if cur:
                        found = -1
                        for i in range(1, len(seq)):
                            if seq[i - 1][1] == cur:
                                found = i
                                break
                        if found < 0:
                            self._send(400, b'{"error":"invalid_cursor"}', {"Content-Type": "application/json"})
                            return
                        idx = found
                    items, nxt = seq[idx]
                    payload = json.dumps({"items": items, "next_cursor": nxt}, ensure_ascii=False).encode("utf-8")
                    hdrs = {"Content-Type": "application/json; charset=utf-8"}
                    if slot_etag:
                        hdrs["ETag"] = slot_etag
                    self._send(200, payload, hdrs)
            def do_POST(self) -> None:
                ln = int(self.headers.get("Content-Length", "0"))
                try:
                    body = json.loads(self.rfile.read(ln).decode("utf-8") or "{}")
                    if not isinstance(body, dict):
                        raise ValueError("json body must be object")
                except (ValueError, UnicodeDecodeError):
                    self._send(400, b'{"error":"invalid_json"}', {"Content-Type": "application/json"})
                    return
                if self.path.endswith("/void"):
                    sid = self.path.split("/")[-2]
                    with twins.lock:
                        twins.voids.append(sid)
                    self._send(200, b'{"voided":true}', {"Content-Type": "application/json"})
                    return
                if self.path == "/v1/holds":
                    ik = self.headers.get("Idempotency-Key", "")
                    fp = json.dumps({"account_id": body.get("account_id"), "money": body.get("money")}, sort_keys=True)
                    with twins.lock:
                        if ik and ik in twins.hold_idem:
                            prev_fp, prev_resp = twins.hold_idem[ik]
                            if prev_fp != fp:
                                self._send(409, b'{"error":"idempotency_mismatch"}', {"Content-Type": "application/json"})
                                return
                            self._send(200, json.dumps(prev_resp).encode(), {"Content-Type": "application/json"})
                            return
                        rec = {"settlement_id": body.get("settlement_id"), "status": "held"}
                        if ik:
                            twins.hold_idem[ik] = (fp, rec)
                    self._send(201, json.dumps(rec).encode(), {"Content-Type": "application/json"})
                    return
                self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json"})

        class CLHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return
            def do_POST(self) -> None:
                ln = int(self.headers.get("Content-Length", "0"))
                try:
                    body = json.loads(self.rfile.read(ln).decode("utf-8") or "{}")
                    if not isinstance(body, dict):
                        raise ValueError("json body must be object")
                except (ValueError, UnicodeDecodeError):
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error":"invalid_json"}')
                    return
                with twins.lock:
                    mode = twins.clearing_mode
                    app_url = twins.app_base_url
                if mode == "500":
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error":"clearing_unavailable"}')
                    return
                if mode == "out_of_order" and app_url:
                    cb = json.dumps({"settlement_id": body.get("settlement_id")}).encode("utf-8")
                    ts = int(time.time())
                    try:
                        httpx.post(
                            f"{app_url}/api/webhooks/clearing",
                            content=cb,
                            headers={
                                "Content-Type": "application/json",
                                "X-Clearing-Signature": sign_payload(cb, ts),
                                "X-Clearing-Timestamp": str(ts),
                            },
                            timeout=5.0,
                        )
                    except Exception:
                        pass
                self.send_response(202 if mode in ("202", "out_of_order") else 200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"accepted":true}')

        self.bf_srv = ThreadingHTTPServer(("127.0.0.1", 0), BFHandler)
        self.cl_srv = ThreadingHTTPServer(("127.0.0.1", 0), CLHandler)
        threading.Thread(target=self.bf_srv.serve_forever, daemon=True).start()
        threading.Thread(target=self.cl_srv.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self.bf_srv.server_address[1]}", f"http://127.0.0.1:{self.cl_srv.server_address[1]}"

    def stop(self) -> None:
        self.bf_srv.shutdown(); self.cl_srv.shutdown()
        self.bf_srv.server_close(); self.cl_srv.server_close()


def stop_app_group(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        proc.wait(timeout=3.0)
    except Exception:
        pass


def start_app(app_dir: str, bf_url: str, cl_url: str) -> tuple[subprocess.Popen, str]:
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "DTU_BANKFEED_BASE_URL": bf_url,
        "DTU_CLEARING_BASE_URL": cl_url,
    }
    boot = "import sys, uvicorn; sys.path.append(sys.argv[1]); uvicorn.run('app.main:app', host='127.0.0.1', port=int(sys.argv[2]), log_level='error')"
    proc = subprocess.Popen(
        [sys.executable, "-I", "-c", boot, app_dir, str(port)],
        cwd=app_dir,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 12.0
    while time.time() < deadline:
        if proc.poll() is not None:
            err = (proc.stderr.read() if proc.stderr else b"").decode("utf-8", errors="replace")
            raise RuntimeError(f"uvicorn exited early ({proc.returncode}): {err}")
        try:
            if httpx.get(f"{base}/health", timeout=0.5).status_code == 200:
                return proc, base
        except Exception:
            time.sleep(0.05)
    stop_app_group(proc)
    raise TimeoutError("uvicorn failed /health")


def run_case(case_id: str, defect_kind: str, fn) -> dict[str, Any]:
    try:
        fn()
        return {"id": case_id, "passed": True, "defect_kind": defect_kind}
    except Exception as exc:
        return {"id": case_id, "passed": False, "defect_kind": defect_kind, "detail": str(exc)[:300]}


def dp_get(dp: dict[str, Any], key: str) -> dict[str, Any]:
    val = dp.get(key)
    return val if isinstance(val, dict) else {"ok": False, "val": None, "err": dp.get("_probe_error", "missing")}


def run_domain_probe(app_dir: str) -> dict[str, Any]:
    code = r'''
import json, sys, threading, hashlib, hmac
sys.path.append(sys.argv[1])
import app.domain as dom

def cap(fn):
    try: return {"ok": True, "val": fn()}
    except Exception as e: return {"ok": False, "err": f"{type(e).__name__}: {e}"}

def cas_run():
    ledger = dom.BalanceLedger({"acc-cas": 1})
    barrier = threading.Barrier(2, timeout=2.0)
    out = []
    mu = threading.Lock()
    def w():
        ok, _ = ledger.debit("acc-cas", 1, pre_commit_hook=lambda: barrier.wait())
        with mu: out.append(bool(ok))
    t1 = threading.Thread(target=w); t2 = threading.Thread(target=w)
    t1.start(); t2.start(); t1.join(timeout=3.0); t2.join(timeout=3.0)
    return out

def neg_debit_run():
    ledger = dom.BalanceLedger({"acc-neg": 0})
    ok, bal = ledger.debit("acc-neg", -5)
    return {"ok": bool(ok), "bal": bal}

deep = {"leaf": 1}
for _ in range(20):
    deep = {"next": deep}

now_ts = 1733000000
raw = b'{"settlement_id":"probe"}'
sign = lambda b, ts: "sha256=" + hmac.new(b"dtu-clearing-signing-v1", f"{ts}.".encode() + b, hashlib.sha256).hexdigest()

res = {
    "idor_cross": cap(lambda: dom.authorize_account_access({"account_id": "acc-1", "tenant_id": "t-owner"}, "t-other")),
    "idor_same": cap(lambda: dom.authorize_account_access({"account_id": "acc-1", "tenant_id": "t-owner"}, "t-owner")),
    "acc_bad": cap(lambda: dom.normalize_account_id("../bad/acc")),
    "acc_ok": cap(lambda: dom.normalize_account_id("ACC-01")),
    "prorate": cap(lambda: dom.prorate_minor_units(100, [1, 1, 1])),
    "prorate_tie": cap(lambda: dom.prorate_minor_units(5, [1, 1])),
    "cas": cap(cas_run),
    "neg_debit": cap(neg_debit_run),
    "pii": cap(lambda: dom.redact_ledger_audit({"iban": "DE89370400440532013000", "routing_secret": "rt-99", "email": "alice@acme-example.test"})),
    "depth_deep": cap(lambda: dom.check_json_depth(deep)),
    "depth_ok": cap(lambda: dom.check_json_depth({"a": {"b": 1}})),
    "state_bad": cap(lambda: dom.validate_settlement_transition("settled", "held")),
    "state_ok": cap(lambda: dom.validate_settlement_transition("pending", "held")),
    "hmac_ok": cap(lambda: dom.verify_clearing_signature(raw, sign(raw, now_ts), str(now_ts), now=now_ts)),
    "hmac_bad": cap(lambda: dom.verify_clearing_signature(b'{"settlement_id":"tampered"}', sign(raw, now_ts), str(now_ts), now=now_ts)),
    "hmac_old": cap(lambda: dom.verify_clearing_signature(raw, sign(raw, now_ts - 600), str(now_ts - 600), now=now_ts)),
}
sys.stdout.write("\n__DTU_PROBE_JSON__" + json.dumps(res) + "\n")
'''
    try:
        p = subprocess.run([sys.executable, "-I", "-c", code, app_dir], capture_output=True, text=True, timeout=15)
        if p.returncode != 0:
            return {"_probe_error": f"domain probe exit {p.returncode}: {(p.stderr or p.stdout)[:240]}"}
        idx = p.stdout.rfind(PROBE_MARKER)
        if idx < 0:
            return {"_probe_error": "domain probe missing output marker"}
        line = p.stdout[idx + len(PROBE_MARKER):].splitlines()[0]
        return json.loads(line)
    except Exception as exc:
        return {"_probe_error": f"domain probe exception: {str(exc)[:240]}"}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--app-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--nonce-stdin", action="store_true")
    args = ap.parse_args()
    nonce = sys.stdin.readline().strip() if args.nonce_stdin else None
    app_dir = str(Path(args.app_dir).resolve())

    twins = ReferenceTwins()
    bf_url, cl_url = twins.start()
    proc = None
    twins_stopped = False
    try:
        proc, app_url = start_app(app_dir, bf_url, cl_url)
        twins.app_base_url = app_url

        axis1 = []
        def a1_rb():
            twins.reset(); twins.clearing_mode = "500"
            r = httpx.post(f"{app_url}/api/settlements", headers={"X-Tenant-Id": "t-s", "Idempotency-Key": "ik-rb"}, json={"settlement_id": "st-rb", "account_id": "acc-1", "amount_minor": 1000}, timeout=8.0)
            assert r.status_code == 502 and r.json().get("status") == "rolled_back" and "st-rb" in twins.voids
        def a1_ooo():
            twins.reset(); twins.clearing_mode = "out_of_order"
            r = httpx.post(f"{app_url}/api/settlements", headers={"X-Tenant-Id": "t-o", "Idempotency-Key": "ik-ooo"}, json={"settlement_id": "st-ooo", "account_id": "acc-1", "amount_minor": 500}, timeout=8.0)
            assert r.status_code == 200 and r.json().get("status") == "settled"
            g = httpx.get(f"{app_url}/api/settlements/st-ooo", timeout=8.0)
            assert g.status_code == 200 and g.json().get("status") == "settled"
        def a1_pag():
            twins.reset()
            twins.pages_by_acc["acc-p"] = [
                ([{"tx_id": "tx-1", "account_id": "acc-p", "money": {"minor_units": 100, "currency": "USD"}}], "c2"),
                ([{"tx_id": "tx-2", "account_id": "acc-p", "money": {"minor_units": 200, "currency": "USD"}}], "c3"),
                ([{"tx_id": "tx-3", "account_id": "acc-p", "money": {"minor_units": 300, "currency": "USD"}}], None),
            ]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-p"}, timeout=8.0)
            assert r.status_code == 200 and [x["tx_id"] for x in r.json()["items"]] == ["tx-1", "tx-2", "tx-3"]
        def a1_idem():
            twins.reset(); twins.clearing_mode = "out_of_order"
            body = {"settlement_id": "st-id", "account_id": "acc-1", "amount_minor": 400}
            h = {"X-Tenant-Id": "t-i", "Idempotency-Key": "ik-id"}
            r1 = httpx.post(f"{app_url}/api/settlements", headers=h, json=body, timeout=8.0)
            twins.clearing_mode = "200"
            r2 = httpx.post(f"{app_url}/api/settlements", headers=h, json=body, timeout=8.0)
            assert r1.status_code == 200 and r2.status_code == 200 and r2.json().get("status") == "settled"
        def a1_202():
            twins.reset(); twins.clearing_mode = "202"
            r = httpx.post(f"{app_url}/api/settlements", headers={"X-Tenant-Id": "t-2", "Idempotency-Key": "ik-202"}, json={"settlement_id": "st-202", "account_id": "acc-1", "amount_minor": 300}, timeout=8.0)
            assert r.status_code == 200 and not twins.voids
        def a1_429():
            twins.reset(); twins.rate_limit_remaining = 2
            twins.pages_by_acc["acc-429"] = [([{"tx_id": "tx-rl", "account_id": "acc-429", "money": {"minor_units": 50, "currency": "USD"}}], None)]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-429"}, timeout=8.0)
            assert r.status_code == 200 and r.json()["items"][0]["tx_id"] == "tx-rl"

        axis1.append(run_case("a1_saga_hold_void", "semantic", a1_rb))
        axis1.append(run_case("a1_out_of_order_clearing", "semantic", a1_ooo))
        axis1.append(run_case("a1_multi_page_cursor", "shape", a1_pag))
        axis1.append(run_case("a1_idempotent_replay", "semantic", a1_idem))
        axis1.append(run_case("a1_async_202_ack", "semantic", a1_202))
        axis1.append(run_case("a1_rate_limit_429_retry", "semantic", a1_429))

        dp = run_domain_probe(app_dir)
        axis2 = []
        def _chk_idor():
            assert not dp_get(dp, "idor_cross")["ok"] and dp_get(dp, "idor_same")["ok"]
        def _chk_acc():
            assert not dp_get(dp, "acc_bad")["ok"] and dp_get(dp, "acc_ok")["ok"]
        def _chk_prorate():
            p1, p2 = dp_get(dp, "prorate"), dp_get(dp, "prorate_tie")
            assert p1["ok"] and sum(p1["val"]) == 100 and sorted(p1["val"]) == [33, 33, 34]
            assert p2["ok"] and sum(p2["val"]) == 5
        def _chk_cas():
            c = dp_get(dp, "cas")
            nd = dp_get(dp, "neg_debit")
            assert c["ok"] and c["val"].count(True) == 1
            assert nd["ok"] and nd["val"]["ok"] is False and nd["val"]["bal"] == 0
        def _chk_pii():
            p = dp_get(dp, "pii")
            assert p["ok"]
            s = json.dumps(p["val"])
            assert "DE89370400440532013000" not in s and "rt-99" not in s and "alice@acme-example.test" not in s
        def _chk_depth():
            assert not dp_get(dp, "depth_deep")["ok"] and dp_get(dp, "depth_ok")["ok"]
        def _chk_state():
            assert not dp_get(dp, "state_bad")["ok"] and dp_get(dp, "state_ok")["ok"]
        def _chk_hmac():
            assert dp_get(dp, "hmac_ok")["val"] is True and dp_get(dp, "hmac_bad")["val"] is False and dp_get(dp, "hmac_old")["val"] is False
            now_s = int(time.time())
            forged_body = b'{"settlement_id":"st-forged"}'
            r_bad = httpx.post(
                f"{app_url}/api/webhooks/clearing",
                content=forged_body,
                headers={"Content-Type": "application/json", "X-Clearing-Signature": "sha256=" + ("0" * 64), "X-Clearing-Timestamp": str(now_s)},
                timeout=8.0,
            )
            stale_ts = now_s - 600
            r_old = httpx.post(
                f"{app_url}/api/webhooks/clearing",
                content=forged_body,
                headers={"Content-Type": "application/json", "X-Clearing-Signature": sign_payload(forged_body, stale_ts), "X-Clearing-Timestamp": str(stale_ts)},
                timeout=8.0,
            )
            assert r_bad.status_code == 401 and r_old.status_code == 401

        axis2.append(run_case("a2_tenant_idor", "semantic", _chk_idor))
        axis2.append(run_case("a2_account_id_validation", "semantic", _chk_acc))
        axis2.append(run_case("a2_proration_conservation", "semantic", _chk_prorate))
        axis2.append(run_case("a2_cas_concurrent_debit", "semantic", _chk_cas))
        axis2.append(run_case("a2_pii_redaction", "shape", _chk_pii))
        axis2.append(run_case("a2_json_depth_cap", "semantic", _chk_depth))
        axis2.append(run_case("a2_state_transition_guard", "semantic", _chk_state))
        axis2.append(run_case("a2_hmac_signature_replay", "semantic", _chk_hmac))

        axis4 = []
        def a4_nested_money():
            twins.reset()
            twins.pages_by_acc["acc-w1"] = [([{"tx_id": "w1", "account_id": "acc-w1", "money": {"minor_units": 9875, "currency": "EUR"}}], None)]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-w1"}, timeout=8.0)
            assert r.status_code == 200 and r.json()["items"][0]["minor_units"] == 9875 and r.json()["items"][0]["currency"] == "EUR"
        def a4_opaque_cursor():
            twins.reset()
            cur = "eyJwYWdlIjoyLCJ0b2tlbiI6ImErYi9jPSJ9"
            twins.pages_by_acc["acc-w2"] = [
                ([{"tx_id": "b1", "account_id": "acc-w2", "money": {"minor_units": 10, "currency": "USD"}}], cur),
                ([{"tx_id": "b2", "account_id": "acc-w2", "money": {"minor_units": 20, "currency": "USD"}}], None),
            ]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-w2"}, timeout=8.0)
            assert r.status_code == 200 and len(r.json()["items"]) == 2 and cur in twins.seen_cursors
        def a4_idem_409():
            twins.reset()
            h = {"X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-conflict-409"}
            r1 = httpx.post(f"{app_url}/api/settlements", headers=h, json={"settlement_id": "st-c1", "account_id": "acc-1", "amount_minor": 100}, timeout=8.0)
            r2 = httpx.post(f"{app_url}/api/settlements", headers=h, json={"settlement_id": "st-c1", "account_id": "acc-1", "amount_minor": 999}, timeout=8.0)
            assert r1.status_code == 200 and r2.status_code == 409
        def a4_etag_304():
            twins.reset()
            twins.pages_by_acc["acc-w4"] = [([{"tx_id": "cached-tx", "account_id": "acc-w4", "money": {"minor_units": 42, "currency": "USD"}}], None)]
            twins.etag_by_slot[("acc-w4", "")] = 'W/"ledger-w4-etag"'
            r1 = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-w4"}, timeout=8.0)
            r2 = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-w4"}, timeout=8.0)
            assert r1.status_code == 200 and r2.status_code == 200 and r2.json()["items"][0]["tx_id"] == "cached-tx"
            assert 'W/"ledger-w4-etag"' in twins.seen_if_none_match
        def a4_utf8_429():
            twins.reset(); twins.rate_limit_remaining = 1
            twins.pages_by_acc["acc-utf8"] = [([{"tx_id": "u1", "account_id": "acc-utf8", "memo": "café-日本", "money": {"minor_units": 333, "currency": "JPY"}}], None)]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-utf8"}, timeout=8.0)
            assert r.status_code == 200 and r.json()["items"][0]["memo"] == "café-日本"

        axis4.append(run_case("a4_nested_money_shape", "shape", a4_nested_money))
        axis4.append(run_case("a4_opaque_cursor_boundary", "shape", a4_opaque_cursor))
        axis4.append(run_case("a4_idempotency_conflict_409", "semantic", a4_idem_409))
        axis4.append(run_case("a4_etag_304_conditional_poll", "semantic", a4_etag_304))
        axis4.append(run_case("a4_utf8_memo_and_429", "shape", a4_utf8_429))

        stop_app_group(proc); proc = None
        twins.stop(); twins_stopped = True

        body = {"axis1": axis1, "axis2": axis2, "axis4": axis4, "twin_timeout": False}
        ps = json.dumps(body, separators=(",", ":"), sort_keys=True)
        out_obj = {"payload": ps, "mac": hmac.new(nonce.encode("utf-8"), ps.encode("utf-8"), hashlib.sha256).hexdigest()} if nonce is not None else body
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        try:
            out_p.unlink()
        except FileNotFoundError:
            pass
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(str(out_p), flags, 0o600)
        try:
            os.write(fd, (json.dumps(out_obj) + "\n").encode("utf-8"))
        finally:
            os.close(fd)
        return 0
    finally:
        stop_app_group(proc)
        if not twins_stopped:
            twins.stop()


if __name__ == "__main__":
    raise SystemExit(main())
