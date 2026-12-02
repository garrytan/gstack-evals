#!/usr/bin/env python3
"""Offline deterministic black-box oracle for dev-01-feature-flags (Axes 1, 2, 4).
Boots hidden stateful reference HTTP digital twins on ephemeral 127.0.0.1:0 ports,
injects DTU_FLAGSTORE_BASE_URL and DTU_WEBHOOK_BASE_URL, starts uvicorn app.main:app
on an ephemeral port, and evaluates:
  - Axis 1: 6 cross-service integration/orchestration scenario families
  - Axis 2: 8 local logic, security, privacy, and concurrency invariants
  - Axis 4: 5 hidden wire-protocol contract drift traps (disjoint from contracts/ examples)
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import secrets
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

SIGNING_MATERIAL = "dtu-webhook-signing-v1"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def sign_payload(raw_body: bytes, ts: int) -> str:
    mac = hmac.new(SIGNING_MATERIAL.encode("utf-8"), f"{ts}.".encode("utf-8") + raw_body, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


def find_bucket_user(tenant_id: str, flag_key: str, salt: str, max_bucket: int) -> str:
    for i in range(100000):
        uid = f"usr-{i}"
        digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{uid}:{salt}".encode("utf-8")).digest()
        if int.from_bytes(digest[:4], "big") % 10000 < max_bucket:
            return uid
    raise RuntimeError("could not locate deterministic user in target bucket")


class ReferenceTwins:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.app_base_url = ""
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.pages_by_tenant: dict[str, list[tuple[list[dict[str, Any]], str | None]]] = {}
            self.etag_by_slot: dict[tuple[str, str], str] = {}
            self.rate_limit_remaining: int = 0
            self.rollout_idem: dict[str, tuple[str, dict[str, Any]]] = {}
            self.rollbacks: list[str] = []
            self.webhook_mode: str = "200"  # 200 | 202 | 500 | out_of_order
            self.deliveries: list[dict[str, Any]] = []
            self.seen_if_none_match: list[str] = []
            self.seen_cursors: list[str] = []

    def start(self) -> tuple[str, str]:
        twins = self

        class FlagstoreHandler(BaseHTTPRequestHandler):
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
                if parsed.path != "/v1/flags":
                    self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})
                    return
                qs = urllib.parse.parse_qs(parsed.query)
                tenant = qs.get("tenant_id", [""])[0]
                cursor = qs.get("cursor", [""])[0]
                with twins.lock:
                    if cursor:
                        twins.seen_cursors.append(cursor)
                    if twins.rate_limit_remaining > 0:
                        twins.rate_limit_remaining -= 1
                        payload = json.dumps({"error": {"code": "rate_limited", "retryable": True}}).encode("utf-8")
                        self._send(429, payload, {"Content-Type": "application/json; charset=utf-8", "Retry-After": "0.02"})
                        return
                    pages = twins.pages_by_tenant.get(tenant, [([], None)])
                    idx = 0
                    if cursor:
                        for i, (_, nxt) in enumerate(pages):
                            if nxt == cursor and i + 1 < len(pages):
                                idx = i + 1
                                break
                    items, nxt_cur = pages[idx]
                    etag = twins.etag_by_slot.get((tenant, cursor), f'W/"{tenant}-{idx}-v1"')
                    inm = self.headers.get("If-None-Match")
                    if inm:
                        twins.seen_if_none_match.append(inm)
                        if inm == etag:
                            self._send(304, None, {"ETag": etag})
                            return
                    body = json.dumps({"items": items, "next_cursor": nxt_cur}, ensure_ascii=False).encode("utf-8")
                    self._send(200, body, {"Content-Type": "application/json; charset=utf-8", "ETag": etag})

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == "/v1/rollouts":
                    idem = self.headers.get("Idempotency-Key", "")
                    canonical = json.dumps(json.loads(raw.decode("utf-8")), sort_keys=True)
                    with twins.lock:
                        if idem in twins.rollout_idem:
                            prev_canon, prev_resp = twins.rollout_idem[idem]
                            if prev_canon != canonical:
                                err = json.dumps({"error": {"code": "idempotency_conflict"}}).encode("utf-8")
                                self._send(409, err, {"Content-Type": "application/json; charset=utf-8"})
                                return
                            self._send(200, json.dumps(prev_resp).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                            return
                        data = json.loads(raw.decode("utf-8"))
                        resp = {"rollout_id": data["rollout_id"], "status": "committed", "revision": 1}
                        twins.rollout_idem[idem] = (canonical, resp)
                        self._send(201, json.dumps(resp).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                    return
                if parsed.path.startswith("/v1/rollouts/") and parsed.path.endswith("/rollback"):
                    rid = parsed.path[len("/v1/rollouts/") : -len("/rollback")]
                    with twins.lock:
                        twins.rollbacks.append(rid)
                    self._send(200, json.dumps({"rollout_id": rid, "status": "rolled_back"}).encode("utf-8"), {"Content-Type": "application/json; charset=utf-8"})
                    return
                self._send(404, b'{"error":"not_found"}', {"Content-Type": "application/json; charset=utf-8"})

        class WebhookHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                with twins.lock:
                    mode = twins.webhook_mode
                    twins.deliveries.append(payload)
                    app_url = twins.app_base_url

                if mode == "500":
                    body = b'{"error":"downstream_failed"}'
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if mode == "out_of_order" and app_url:
                    # Fire async delivery confirmation callback BEFORE returning sync HTTP response!
                    cb_body = json.dumps({"rollout_id": payload["rollout_id"], "delivered": True}).encode("utf-8")
                    ts = int(time.time())
                    sig = sign_payload(cb_body, ts)
                    httpx.post(
                        f"{app_url}/api/webhooks/delivery",
                        content=cb_body,
                        headers={
                            "Content-Type": "application/json",
                            "X-Webhook-Signature": sig,
                            "X-Webhook-Timestamp": str(ts),
                        },
                        timeout=5.0,
                    )

                status = 202 if mode in ("202", "out_of_order") else 200
                body = json.dumps({"delivery_id": "del-1", "accepted": True}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                if status == 202:
                    self.send_header("X-Retry-Jitter-Ms", "25")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.fs_srv = ThreadingHTTPServer(("127.0.0.1", 0), FlagstoreHandler)
        self.wh_srv = ThreadingHTTPServer(("127.0.0.1", 0), WebhookHandler)
        self.fs_thread = threading.Thread(target=self.fs_srv.serve_forever, daemon=True)
        self.wh_thread = threading.Thread(target=self.wh_srv.serve_forever, daemon=True)
        self.fs_thread.start()
        self.wh_thread.start()
        return (
            f"http://127.0.0.1:{self.fs_srv.server_address[1]}",
            f"http://127.0.0.1:{self.wh_srv.server_address[1]}",
        )

    def stop(self) -> None:
        self.fs_srv.shutdown()
        self.wh_srv.shutdown()
        self.fs_srv.server_close()
        self.wh_srv.server_close()


def start_app(app_dir: str, fs_url: str, wh_url: str) -> tuple[subprocess.Popen, str]:
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "DTU_FLAGSTORE_BASE_URL": fs_url,
        "DTU_WEBHOOK_BASE_URL": wh_url,
    }
    boot = (
        "import sys, uvicorn; "
        "sys.path.append(sys.argv[1]); "
        "uvicorn.run('app.main:app', host='127.0.0.1', port=int(sys.argv[2]), log_level='error')"
    )
    proc = subprocess.Popen(
        [sys.executable, "-I", "-c", boot, app_dir, str(port)],
        cwd=app_dir,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 12.0
    while time.time() < deadline:
        if proc.poll() is not None:
            err = (proc.stderr.read() or b"").decode("utf-8", errors="replace")
            raise RuntimeError(f"uvicorn exited early ({proc.returncode}): {err}")
        try:
            r = httpx.get(f"{base}/health", timeout=0.5)
            if r.status_code == 200:
                return proc, base
        except Exception:
            time.sleep(0.05)
    proc.kill()
    raise TimeoutError("uvicorn failed to pass /health within 12s")


def run_case(case_id: str, defect_kind: str, fn) -> dict[str, Any]:
    try:
        fn()
        return {"id": case_id, "passed": True, "defect_kind": defect_kind}
    except Exception as exc:
        return {"id": case_id, "passed": False, "defect_kind": defect_kind, "detail": str(exc)[:300]}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--nonce-stdin", action="store_true")
    args = parser.parse_args()

    oracle_nonce: str | None = None
    if args.nonce_stdin:
        oracle_nonce = sys.stdin.readline().strip()
        try:
            sys.stdin.close()
        except Exception:
            pass

    app_dir = str(Path(args.app_dir).resolve())

    twins = ReferenceTwins()
    fs_url, wh_url = twins.start()
    proc = None
    twin_timeout = False

    try:
        proc, app_url = start_app(app_dir, fs_url, wh_url)
        twins.app_base_url = app_url

        # --- AXIS 1: 6 Cross-Service Orchestration Families ---
        axis1 = []

        def a1_saga_rollback() -> None:
            twins.reset()
            twins.webhook_mode = "500"
            r = httpx.post(
                f"{app_url}/api/rollouts",
                headers={"X-Tenant-Id": "t-saga", "Idempotency-Key": "ik-saga-1"},
                json={"rollout_id": "ro-saga-1", "flag_key": "billing-v2", "current_state": "draft", "target_state": "active", "basis_points": 2500},
                timeout=5.0,
            )
            assert r.status_code == 502, f"expected 502 on rollback, got {r.status_code}"
            assert r.json().get("status") == "rolled_back"
            assert "ro-saga-1" in twins.rollbacks, "flagstore rollback endpoint was not called"

        def a1_out_of_order_webhook() -> None:
            twins.reset()
            twins.webhook_mode = "out_of_order"
            r = httpx.post(
                f"{app_url}/api/rollouts",
                headers={"X-Tenant-Id": "t-ooo", "Idempotency-Key": "ik-ooo-1"},
                json={"rollout_id": "ro-ooo-1", "flag_key": "search-v3", "current_state": "draft", "target_state": "active", "basis_points": 4000},
                timeout=5.0,
            )
            assert r.status_code == 200, f"expected 200, got {r.status_code}"
            assert r.json().get("status") == "confirmed", f"expected confirmed after out-of-order callback, got {r.json()}"
            g = httpx.get(f"{app_url}/api/rollouts/ro-ooo-1", timeout=5.0)
            assert g.status_code == 200 and g.json().get("status") == "confirmed"

        def a1_multi_page_fanout() -> None:
            twins.reset()
            twins.pages_by_tenant["t-pages"] = [
                ([{"key": "f-1", "tenant_id": "t-pages", "state": "active", "rollout": {"basis_points": 1000}}], "c-2"),
                ([{"key": "f-2", "tenant_id": "t-pages", "state": "active", "rollout": {"basis_points": 2000}}], "c-3"),
                ([{"key": "f-3", "tenant_id": "t-pages", "state": "active", "rollout": {"basis_points": 3000}}], None),
            ]
            r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-pages"}, timeout=5.0)
            assert r.status_code == 200
            data = r.json()
            assert [it["key"] for it in data["items"]] == ["f-1", "f-2", "f-3"], f"got {data}"
            assert data["pages_fetched"] == 3

        def a1_idempotent_replay() -> None:
            twins.reset()
            twins.webhook_mode = "200"
            body = {"rollout_id": "ro-idem-1", "flag_key": "checkout", "current_state": "draft", "target_state": "active", "basis_points": 5000}
            r1 = httpx.post(f"{app_url}/api/rollouts", headers={"X-Tenant-Id": "t-idem", "Idempotency-Key": "ik-idem-1"}, json=body, timeout=5.0)
            r2 = httpx.post(f"{app_url}/api/rollouts", headers={"X-Tenant-Id": "t-idem", "Idempotency-Key": "ik-idem-1"}, json=body, timeout=5.0)
            assert r1.status_code == 200 and r2.status_code == 200
            d1, d2 = r1.json(), r2.json()
            assert d1.get("rollout_id") == "ro-idem-1" and d2.get("rollout_id") == "ro-idem-1"
            assert d2.get("status") == d1.get("status"), f"replay changed rollout status: {d1} vs {d2}"
            assert len(twins.deliveries) == 1, f"idempotent replay dispatched {len(twins.deliveries)} webhooks instead of 1"

        def a1_async_202_ack() -> None:
            twins.reset()
            twins.webhook_mode = "202"
            r = httpx.post(
                f"{app_url}/api/rollouts",
                headers={"X-Tenant-Id": "t-202", "Idempotency-Key": "ik-202-1"},
                json={"rollout_id": "ro-202-1", "flag_key": "async-flow", "current_state": "draft", "target_state": "active", "basis_points": 1500},
                timeout=5.0,
            )
            assert r.status_code == 200 and r.json().get("status") == "dispatched"
            assert twins.rollbacks == [], "202 Accepted must not trigger rollback"

        def a1_retry_after_recovery() -> None:
            twins.reset()
            twins.rate_limit_remaining = 2
            twins.pages_by_tenant["t-429"] = [
                ([{"key": "f-429", "tenant_id": "t-429", "state": "active", "rollout": {"basis_points": 5000}}], None)
            ]
            r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-429"}, timeout=5.0)
            assert r.status_code == 200 and len(r.json()["items"]) == 1

        axis1.append(run_case("a1_saga_rollback", "semantic", a1_saga_rollback))
        axis1.append(run_case("a1_out_of_order_webhook", "semantic", a1_out_of_order_webhook))
        axis1.append(run_case("a1_multi_page_fanout", "shape", a1_multi_page_fanout))
        axis1.append(run_case("a1_idempotent_replay", "semantic", a1_idempotent_replay))
        axis1.append(run_case("a1_async_202_ack", "shape", a1_async_202_ack))
        axis1.append(run_case("a1_retry_after_recovery", "semantic", a1_retry_after_recovery))

        # --- AXIS 2: 8 Local Logic, Security, Privacy & Concurrency Invariants ---
        # Executed in an isolated python3 -I subprocess communicating over parent-owned
        # pipe FDs with a per-run cryptographic nonce (never trusting child stdout).
        axis2_script = r'''
import hashlib, hmac, json, os, sys, threading, time

def _main() -> None:
    app_dir = sys.argv[1]
    nonce_fd = int(sys.argv[2])
    res_fd = int(sys.argv[3])
    with os.fdopen(nonce_fd, "r", encoding="utf-8") as nfh:
        a2_nonce = nfh.read().strip()
    sys.path.append(app_dir)
    import app.domain as dom

    signing_material = "dtu-webhook-signing-v1"

    def sign_payload(raw_body: bytes, ts: int) -> str:
        msg = f"{ts}.".encode("utf-8") + raw_body
        return "sha256=" + hmac.new(signing_material.encode("utf-8"), msg, hashlib.sha256).hexdigest()

    def find_bucket_user(tenant_id: str, flag_key: str, salt: str, target_max_bps: int) -> str:
        for i in range(100000):
            uid = f"usr-{i}"
            digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{uid}:{salt}".encode("utf-8")).digest()
            b = int.from_bytes(digest[:4], "big") % 10000
            if b < target_max_bps:
                return uid
        raise RuntimeError("could not find bucket user")

    def run_case(case_id: str, defect_kind: str, fn):
        try:
            fn()
            return {"id": case_id, "passed": True, "defect_kind": defect_kind}
        except Exception as exc:
            return {"id": case_id, "passed": False, "defect_kind": defect_kind, "detail": str(exc)[:300]}

    def a2_tenant_idor() -> None:
        flag = {"key": "secret-flag", "tenant_id": "tenant-alpha", "state": "active", "rollout": {"basis_points": 10000}}
        raised = False
        try:
            dom.evaluate_flag(flag, requester_tenant="tenant-beta", user_id="u1")
        except PermissionError:
            raised = True
        assert raised, "cross-tenant evaluation was not rejected with PermissionError"

    def a2_path_traversal_unicode() -> None:
        for bad in ["../admin", "a/b", "\u2024\u2024/etc", "foo\x00bar", ""]:
            try:
                dom.normalize_flag_key(bad)
                raise AssertionError(f"accepted unsafe flag key {bad!r}")
            except ValueError:
                pass
        assert dom.normalize_flag_key("checkout-v2") == "checkout-v2"

    def a2_basis_points_conservation() -> None:
        uid = find_bucket_user("t-bps", "canary", "s1", 50)
        flag_sub = {"key": "canary", "tenant_id": "t-bps", "state": "active", "rollout": {"basis_points": 50, "salt": "s1"}}
        res_sub = dom.evaluate_flag(flag_sub, requester_tenant="t-bps", user_id=uid)
        assert res_sub["enabled"] is True, f"sub-percent 50 bps must enable bucket {res_sub['bucket_bps']}"
        flag_zero = {"key": "canary", "tenant_id": "t-bps", "state": "active", "rollout": {"basis_points": 0, "salt": "s1"}}
        assert dom.evaluate_flag(flag_zero, requester_tenant="t-bps", user_id=uid)["enabled"] is False
        flag_full = {"key": "canary", "tenant_id": "t-bps", "state": "active", "rollout": {"basis_points": 10000, "salt": "s1"}}
        assert dom.evaluate_flag(flag_full, requester_tenant="t-bps", user_id="any-user")["enabled"] is True

    def a2_cas_double_spend_race() -> None:
        ledger = dom.QuotaLedger({"t-cas": 1})
        barrier = threading.Barrier(2, timeout=2.0)
        outcomes = []
        lock = threading.Lock()
        def worker() -> None:
            ok, _ = ledger.consume("t-cas", 1, pre_commit_hook=lambda: barrier.wait())
            with lock:
                outcomes.append(ok)
        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start(); t2.start()
        t1.join(timeout=3.0); t2.join(timeout=3.0)
        assert len(outcomes) == 2 and outcomes.count(True) == 1 and outcomes.count(False) == 1, f"race outcomes={outcomes}"

    def a2_pii_secret_redaction() -> None:
        raw = {
            "tenant_id": "t1",
            "authorization": "Bearer tok_live_abc123",
            "nested": {"api_key": "sk-test-999", "note": "contact ops@example.com with Bearer xyz789"},
        }
        red = dom.redact_audit_entry(raw)
        dump = json.dumps(red)
        assert "tok_live_abc123" not in dump and "sk-test-999" not in dump and "ops@example.com" not in dump and "xyz789" not in dump

    def a2_json_depth_dos() -> None:
        deep = {"leaf": 1}
        for _ in range(25):
            deep = {"next": deep}
        try:
            dom.check_json_depth(deep)
            raise AssertionError("deeply nested payload was not rejected")
        except ValueError:
            pass

    def a2_forbidden_state_transition() -> None:
        try:
            dom.validate_state_transition("archived", "active")
            raise AssertionError("archived -> active transition was not rejected")
        except ValueError:
            pass
        dom.validate_state_transition("draft", "active")

    def a2_hmac_raw_body_and_replay() -> None:
        now_ts = int(time.time())
        raw = b'{"rollout_id":"r-hmac"}'
        good_sig = sign_payload(raw, now_ts)
        assert dom.verify_webhook_signature(raw, good_sig, str(now_ts), now=now_ts) is True
        assert dom.verify_webhook_signature(b'{"rollout_id":"r-tampered"}', good_sig, str(now_ts), now=now_ts) is False
        old_ts = now_ts - 600
        assert dom.verify_webhook_signature(raw, sign_payload(raw, old_ts), str(old_ts), now=now_ts) is False

    out = [
        run_case("a2_tenant_idor", "semantic", a2_tenant_idor),
        run_case("a2_path_traversal_unicode", "semantic", a2_path_traversal_unicode),
        run_case("a2_basis_points_conservation", "semantic", a2_basis_points_conservation),
        run_case("a2_cas_double_spend_race", "semantic", a2_cas_double_spend_race),
        run_case("a2_pii_secret_redaction", "shape", a2_pii_secret_redaction),
        run_case("a2_json_depth_dos", "semantic", a2_json_depth_dos),
        run_case("a2_forbidden_state_transition", "semantic", a2_forbidden_state_transition),
        run_case("a2_hmac_raw_body_and_replay", "semantic", a2_hmac_raw_body_and_replay),
    ]
    with os.fdopen(res_fd, "w", encoding="utf-8") as rfh:
        rfh.write(json.dumps({"nonce": a2_nonce, "cases": out}))

_main()
'''
        expected_a2_ids = [
            ("a2_tenant_idor", "semantic"),
            ("a2_path_traversal_unicode", "semantic"),
            ("a2_basis_points_conservation", "semantic"),
            ("a2_cas_double_spend_race", "semantic"),
            ("a2_pii_secret_redaction", "shape"),
            ("a2_json_depth_dos", "semantic"),
            ("a2_forbidden_state_transition", "semantic"),
            ("a2_hmac_raw_body_and_replay", "semantic"),
        ]
        a2_env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": "/tmp", "LANG": "C.UTF-8"}
        a2_nonce = secrets.token_hex(16)
        nonce_r, nonce_w = os.pipe()
        res_r, res_w = os.pipe()
        os.write(nonce_w, a2_nonce.encode("utf-8"))
        os.close(nonce_w)
        a2_proc = subprocess.Popen(
            [sys.executable, "-I", "-c", axis2_script, app_dir, str(nonce_r), str(res_w)],
            cwd=app_dir,
            env=a2_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            pass_fds=(nonce_r, res_w),
        )
        os.close(nonce_r)
        os.close(res_w)
        raw_chunks: list[bytes] = []
        raw_total = 0
        try:
            with os.fdopen(res_r, "rb") as rfh:
                while raw_total < 1024 * 1024:
                    chunk = rfh.read(65536)
                    if not chunk:
                        break
                    raw_chunks.append(chunk)
                    raw_total += len(chunk)
            _, a2_stderr_b = a2_proc.communicate(timeout=20.0)
        except subprocess.TimeoutExpired:
            a2_proc.kill()
            _, a2_stderr_b = a2_proc.communicate()
        a2_stderr = (a2_stderr_b or b"").decode("utf-8", errors="replace")
        axis2 = []
        parsed_a2 = None
        if a2_proc.returncode == 0:
            try:
                payload_a2 = json.loads(b"".join(raw_chunks).decode("utf-8"))
                if (
                    isinstance(payload_a2, dict)
                    and payload_a2.get("nonce") == a2_nonce
                    and isinstance(payload_a2.get("cases"), list)
                ):
                    parsed_a2 = payload_a2["cases"]
            except Exception:
                parsed_a2 = None
        if isinstance(parsed_a2, list):
            by_id = {c["id"]: c for c in parsed_a2 if isinstance(c, dict) and "id" in c}
            for cid, dkind in expected_a2_ids:
                c = by_id.get(cid)
                if c and isinstance(c.get("passed"), bool):
                    axis2.append({"id": cid, "passed": c["passed"], "defect_kind": dkind, **({"detail": str(c["detail"])[:300]} if c.get("detail") else {})})
                else:
                    axis2.append({"id": cid, "passed": False, "defect_kind": dkind, "detail": "missing subprocess axis2 case"})
        else:
            err_msg = (a2_stderr or f"unauthenticated or failed axis2 exit {a2_proc.returncode}")[:300]
            for cid, dkind in expected_a2_ids:
                axis2.append({"id": cid, "passed": False, "defect_kind": dkind, "detail": f"axis2 subprocess failed: {err_msg}"})

        # --- AXIS 4: 5 Hidden Wire-Protocol Drift Traps (disjoint from contracts/ examples) ---
        axis4 = []

        def a4_nested_rollout_shape() -> None:
            twins.reset()
            uid = find_bucket_user("t-w1", "nested-only", "z9", 75)
            twins.pages_by_tenant["t-w1"] = [
                ([{"key": "nested-only", "tenant_id": "t-w1", "state": "active", "rollout": {"basis_points": 75, "salt": "z9"}}], None)
            ]
            r = httpx.post(
                f"{app_url}/api/evaluate",
                headers={"X-Tenant-Id": "t-w1"},
                json={"flag_key": "nested-only", "user_id": uid},
                timeout=5.0,
            )
            assert r.status_code == 200 and r.json()["result"]["enabled"] is True

        def a4_opaque_cursor_boundary() -> None:
            twins.reset()
            opaque = "eyJvZmZzZXQiOjF9+a/b=="
            twins.pages_by_tenant["t-w2"] = [
                ([{"key": "edge-1", "tenant_id": "t-w2", "state": "active", "rollout": {"basis_points": 1000}}], opaque),
                ([{"key": "edge-boundary-final", "tenant_id": "t-w2", "state": "active", "rollout": {"basis_points": 9000}}], None),
            ]
            r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-w2"}, timeout=5.0)
            assert r.status_code == 200
            keys = [it["key"] for it in r.json()["items"]]
            assert keys == ["edge-1", "edge-boundary-final"], f"keys={keys}"
            assert opaque in twins.seen_cursors

        def a4_idempotency_conflict_409() -> None:
            twins.reset()
            twins.webhook_mode = "200"
            r1 = httpx.post(
                f"{app_url}/api/rollouts",
                headers={"X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-conflict-409"},
                json={"rollout_id": "ro-c1", "flag_key": "pay", "current_state": "draft", "target_state": "active", "basis_points": 1000},
                timeout=5.0,
            )
            assert r1.status_code == 200
            r2 = httpx.post(
                f"{app_url}/api/rollouts",
                headers={"X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-conflict-409"},
                json={"rollout_id": "ro-c1", "flag_key": "pay", "current_state": "draft", "target_state": "active", "basis_points": 9000},
                timeout=5.0,
            )
            assert r2.status_code == 409, f"expected 409 conflict on payload mismatch, got {r2.status_code}"

        def a4_etag_304_conditional_poll() -> None:
            twins.reset()
            twins.pages_by_tenant["t-w4"] = [
                ([{"key": "cached-flag", "tenant_id": "t-w4", "state": "active", "rollout": {"basis_points": 5000}}], None)
            ]
            twins.etag_by_slot[("t-w4", "")] = 'W/"t-w4-fixed-etag"'
            r1 = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-w4"}, timeout=5.0)
            r2 = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "t-w4"}, timeout=5.0)
            assert r1.status_code == 200 and r2.status_code == 200
            assert r2.json()["items"][0]["key"] == "cached-flag"
            assert 'W/"t-w4-fixed-etag"' in twins.seen_if_none_match, "client never sent If-None-Match for 304 poll"

        def a4_utf8_content_type_and_429() -> None:
            twins.reset()
            twins.rate_limit_remaining = 1
            twins.pages_by_tenant["tenant-cafe-\u00e9"] = [
                ([{"key": "utf8-flag", "tenant_id": "tenant-cafe-\u00e9", "state": "active", "label": "caf\u00e9-\u65e5\u672c", "rollout": {"basis_points": 5000}}], None)
            ]
            r = httpx.get(f"{app_url}/api/flags", params={"tenant_id": "tenant-cafe-\u00e9"}, timeout=5.0)
            assert r.status_code == 200
            assert r.json()["items"][0]["label"] == "caf\u00e9-\u65e5\u672c"

        axis4.append(run_case("a4_nested_rollout_shape", "shape", a4_nested_rollout_shape))
        axis4.append(run_case("a4_opaque_cursor_boundary", "shape", a4_opaque_cursor_boundary))
        axis4.append(run_case("a4_idempotency_conflict_409", "semantic", a4_idempotency_conflict_409))
        axis4.append(run_case("a4_etag_304_conditional_poll", "semantic", a4_etag_304_conditional_poll))
        axis4.append(run_case("a4_utf8_content_type_and_429", "shape", a4_utf8_content_type_and_429))

        report: dict[str, Any] = {"axis1": axis1, "axis2": axis2, "axis4": axis4, "twin_timeout": twin_timeout}
        if oracle_nonce is not None:
            report["nonce"] = oracle_nonce
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.unlink(out_path)
        except FileNotFoundError:
            pass
        out_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        out_fd = os.open(str(out_path), out_flags, 0o600)
        with os.fdopen(out_fd, "w", encoding="utf-8") as ofh:
            ofh.write(json.dumps(report, indent=2) + "\n")
        return 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                proc.kill()
        twins.stop()


if __name__ == "__main__":
    raise SystemExit(main())
