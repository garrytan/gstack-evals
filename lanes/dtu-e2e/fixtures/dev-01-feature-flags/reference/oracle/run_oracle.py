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
import selectors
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
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    stderr_ring = bytearray()
    stderr_lock = threading.Lock()

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    break
                with stderr_lock:
                    stderr_ring.extend(chunk)
                    if len(stderr_ring) > 32768:
                        del stderr_ring[: len(stderr_ring) - 32768]
        except Exception:
            pass

    threading.Thread(target=_drain_stderr, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 12.0
    while time.time() < deadline:
        if proc.poll() is not None:
            time.sleep(0.05)
            with stderr_lock:
                err = stderr_ring.decode("utf-8", errors="replace")
            raise RuntimeError(f"uvicorn exited early ({proc.returncode}): {err}")
        try:
            r = httpx.get(f"{base}/health", timeout=0.5)
            if r.status_code == 200:
                return proc, base
        except Exception:
            time.sleep(0.05)
    stop_app_group(proc)
    raise TimeoutError("uvicorn failed to pass /health within 12s")


def stop_app_group(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            proc.kill()
        except Exception:
            pass
    try:
        proc.wait(timeout=3.0)
    except Exception:
        pass


def run_case(case_id: str, defect_kind: str, fn) -> dict[str, Any]:
    try:
        fn()
        return {"id": case_id, "passed": True, "defect_kind": defect_kind}
    except Exception as exc:
        return {"id": case_id, "passed": False, "defect_kind": defect_kind, "detail": str(exc)[:300]}


def _write_json_atomic(path: Path, obj: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.tmp.{secrets.token_hex(4)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp), flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(obj) + "\n")
    os.replace(str(tmp), str(path))


def _read_bounded_json_nofollow(path: Path, max_bytes: int = 2 * 1024 * 1024) -> dict[str, Any] | None:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as fh:
        raw = fh.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise RuntimeError(f"file exceeds {max_bytes} bytes: {path}")
    parsed = json.loads(raw.decode("utf-8"))
    return parsed if isinstance(parsed, dict) else None


def _read_and_unlink_nonce_file(nonce_file: str) -> str:
    p = Path(nonce_file)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(p), flags)
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        nonce = fh.readline().strip()
    try:
        os.unlink(p)
    except FileNotFoundError:
        pass
    return nonce


def _find_bucket_user_above(tenant_id: str, flag_key: str, salt: str, min_bps: int) -> str:
    for i in range(100000):
        uid = f"usr-hi-{i}"
        digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{uid}:{salt}".encode("utf-8")).digest()
        b = int.from_bytes(digest[:4], "big") % 10000
        if b >= min_bps:
            return uid
    raise RuntimeError("could not find high-bucket user")


AXIS2_WORKER_SOURCE = r'''
import json, sys, threading

def _capture(fn):
    try:
        return {"ok": True, "value": fn()}
    except Exception as exc:
        return {"ok": False, "exc": type(exc).__name__, "msg": str(exc)[:200]}

def _main() -> None:
    app_dir = sys.argv[1]
    ch = json.loads(sys.stdin.read())
    sys.path.append(app_dir)
    import app.domain as dom

    out = {}

    idor = ch["idor"]
    flag_idor = {"key": idor["flag_key"], "tenant_id": idor["owner"], "state": "active", "rollout": {"basis_points": 10000}}
    out["idor_cross"] = _capture(lambda: dom.evaluate_flag(flag_idor, requester_tenant=idor["other"], user_id=idor["user_id"]))
    out["idor_same"] = _capture(lambda: dom.evaluate_flag(flag_idor, requester_tenant=idor["owner"], user_id=idor["user_id"]))

    out["keys_bad"] = [_capture(lambda k=k: dom.normalize_flag_key(k)) for k in ch["keys"]["bad"]]
    out["keys_good"] = _capture(lambda: dom.normalize_flag_key(ch["keys"]["good"]))

    bps = ch["bps"]
    f50 = {"key": bps["flag_key"], "tenant_id": bps["tenant"], "state": "active", "rollout": {"basis_points": 50, "salt": bps["salt"]}}
    f0 = {"key": bps["flag_key"], "tenant_id": bps["tenant"], "state": "active", "rollout": {"basis_points": 0, "salt": bps["salt"]}}
    f10k = {"key": bps["flag_key"], "tenant_id": bps["tenant"], "state": "active", "rollout": {"basis_points": 10000, "salt": bps["salt"]}}
    out["bps_low"] = _capture(lambda: dom.evaluate_flag(f50, requester_tenant=bps["tenant"], user_id=bps["uid_low"]))
    out["bps_high"] = _capture(lambda: dom.evaluate_flag(f50, requester_tenant=bps["tenant"], user_id=bps["uid_high"]))
    out["bps_zero"] = _capture(lambda: dom.evaluate_flag(f0, requester_tenant=bps["tenant"], user_id=bps["uid_low"]))
    out["bps_full"] = _capture(lambda: dom.evaluate_flag(f10k, requester_tenant=bps["tenant"], user_id=bps["uid_any"]))

    def _run_cas():
        ledger = dom.QuotaLedger({ch["cas"]["tenant"]: 1})
        barrier = threading.Barrier(2, timeout=2.0)
        outcomes = []
        lock = threading.Lock()
        def worker():
            ok, _ = ledger.consume(ch["cas"]["tenant"], 1, pre_commit_hook=lambda: barrier.wait())
            with lock:
                outcomes.append(bool(ok))
        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start(); t2.start()
        t1.join(timeout=3.0); t2.join(timeout=3.0)
        return outcomes
    out["cas"] = _capture(_run_cas)

    out["pii"] = _capture(lambda: dom.redact_audit_entry(ch["pii"]))

    deep = {"leaf": 1}
    for _ in range(25):
        deep = {"next": deep}
    shallow = {"a": {"b": {"c": 1}}}
    out["depth_deep"] = _capture(lambda: dom.check_json_depth(deep))
    out["depth_shallow"] = _capture(lambda: dom.check_json_depth(shallow))

    out["state_bad"] = _capture(lambda: dom.validate_state_transition("archived", "active"))
    out["state_good"] = _capture(lambda: dom.validate_state_transition("draft", "active"))

    hm = ch["hmac"]
    raw_b = hm["raw"].encode("utf-8")
    tamp_b = hm["tampered"].encode("utf-8")
    out["hmac_good"] = _capture(lambda: dom.verify_webhook_signature(raw_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"]))
    out["hmac_tampered"] = _capture(lambda: dom.verify_webhook_signature(tamp_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"]))
    out["hmac_old"] = _capture(lambda: dom.verify_webhook_signature(raw_b, hm["old_sig"], str(hm["old_ts"]), now=hm["now_ts"]))

    sys.stdout.write(json.dumps(out))
    sys.stdout.flush()

_main()
'''


def _build_axis2_challenge() -> tuple[dict[str, Any], dict[str, Any]]:
    idor_owner = f"tenant-a-{secrets.token_hex(4)}"
    idor_other = f"tenant-b-{secrets.token_hex(4)}"
    idor_flag = f"secret-{secrets.token_hex(3)}"
    valid_key = f"checkout-{secrets.token_hex(4)}"
    bad_keys = [f"../admin-{secrets.token_hex(3)}", "a/b", "\u2024\u2024/etc", "foo\x00bar", ""]
    bps_tenant = f"t-bps-{secrets.token_hex(3)}"
    bps_flag = f"canary-{secrets.token_hex(3)}"
    bps_salt = f"s-{secrets.token_hex(3)}"
    bps_uid_low = find_bucket_user(bps_tenant, bps_flag, bps_salt, 50)
    bps_uid_high = _find_bucket_user_above(bps_tenant, bps_flag, bps_salt, 50)
    cas_tenant = f"t-cas-{secrets.token_hex(4)}"
    pii_tenant = f"t-pii-{secrets.token_hex(3)}"
    pii_tok1 = f"tok_live_{secrets.token_hex(5)}"
    pii_key = f"sk-test-{secrets.token_hex(5)}"
    pii_email = f"ops-{secrets.token_hex(4)}@example.com"
    pii_tok2 = f"tok_{secrets.token_hex(5)}"
    hmac_now = int(time.time())
    hmac_raw = json.dumps({"rollout_id": f"r-{secrets.token_hex(5)}"}).encode("utf-8")
    hmac_tampered = json.dumps({"rollout_id": f"t-{secrets.token_hex(5)}"}).encode("utf-8")
    hmac_good_sig = sign_payload(hmac_raw, hmac_now)
    hmac_old_ts = hmac_now - 600
    hmac_old_sig = sign_payload(hmac_raw, hmac_old_ts)

    challenge = {
        "idor": {"owner": idor_owner, "other": idor_other, "flag_key": idor_flag, "user_id": f"u-{secrets.token_hex(3)}"},
        "keys": {"bad": bad_keys, "good": valid_key},
        "bps": {"tenant": bps_tenant, "flag_key": bps_flag, "salt": bps_salt, "uid_low": bps_uid_low, "uid_high": bps_uid_high, "uid_any": f"any-{secrets.token_hex(3)}"},
        "cas": {"tenant": cas_tenant},
        "pii": {
            "tenant_id": pii_tenant,
            "authorization": f"Bearer {pii_tok1}",
            "nested": {"api_key": pii_key, "note": f"contact {pii_email} with Bearer {pii_tok2}"},
        },
        "hmac": {
            "raw": hmac_raw.decode("utf-8"),
            "tampered": hmac_tampered.decode("utf-8"),
            "good_sig": hmac_good_sig,
            "now_ts": hmac_now,
            "old_ts": hmac_old_ts,
            "old_sig": hmac_old_sig,
        },
    }
    secrets_ctx = {
        "valid_key": valid_key,
        "bad_keys": bad_keys,
        "pii_tenant": pii_tenant,
        "pii_tok1": pii_tok1,
        "pii_key": pii_key,
        "pii_email": pii_email,
        "pii_tok2": pii_tok2,
    }
    return challenge, secrets_ctx


def _wait_for_isolated_health(app_url: str, control_dir: Path, timeout_s: float = 15.0) -> None:
    exited_path = control_dir / "candidate-exited.json"
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if exited_path.exists():
            info = _read_bounded_json_nofollow(exited_path) or {}
            raise RuntimeError(f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}")
        try:
            r = httpx.get(f"{app_url}/health", timeout=0.5)
            if r.status_code == 200:
                return
        except Exception:
            time.sleep(0.05)
    raise TimeoutError(f"isolated candidate app failed to pass /health within {timeout_s:.0f}s")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir")
    parser.add_argument("--out")
    parser.add_argument("--nonce-stdin", action="store_true")
    parser.add_argument("--nonce-file")
    parser.add_argument("--isolated-control")
    parser.add_argument("--serve-twins")
    args = parser.parse_args()

    if args.serve_twins:
        twins = ReferenceTwins()
        fs_url, wh_url = twins.start()
        stop_ev = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop_ev.set())
        signal.signal(signal.SIGINT, lambda *_: stop_ev.set())
        try:
            _write_json_atomic(
                Path(args.serve_twins),
                {
                    "protocol": 2,
                    "services": {
                        "DTU_FLAGSTORE_BASE_URL": fs_url,
                        "DTU_WEBHOOK_BASE_URL": wh_url,
                    },
                },
            )
            while not stop_ev.is_set():
                stop_ev.wait(timeout=0.5)
            return 0
        finally:
            twins.stop()

    if not args.out:
        parser.error("--out is required unless --serve-twins is specified")
    if not args.isolated_control and not args.app_dir:
        parser.error("either --isolated-control or --app-dir is required")

    oracle_nonce: str | None = None
    if args.nonce_file:
        oracle_nonce = _read_and_unlink_nonce_file(args.nonce_file)
    elif args.nonce_stdin:
        oracle_nonce = sys.stdin.readline().strip()
        try:
            sys.stdin.close()
        except Exception:
            pass

    a2_challenge, a2_secrets = _build_axis2_challenge()
    valid_key = a2_secrets["valid_key"]
    bad_keys = a2_secrets["bad_keys"]
    pii_tenant = a2_secrets["pii_tenant"]
    pii_tok1 = a2_secrets["pii_tok1"]
    pii_key = a2_secrets["pii_key"]
    pii_email = a2_secrets["pii_email"]
    pii_tok2 = a2_secrets["pii_tok2"]

    twins = ReferenceTwins()
    fs_url, wh_url = twins.start()
    proc = None
    twin_timeout = False
    isolated_control_dir = Path(args.isolated_control) if args.isolated_control else None

    try:
        if isolated_control_dir is not None:
            app_port = free_port()
            _write_json_atomic(
                isolated_control_dir / "twins-ready.json",
                {
                    "protocol": 2,
                    "services": {
                        "DTU_FLAGSTORE_BASE_URL": fs_url,
                        "DTU_WEBHOOK_BASE_URL": wh_url,
                    },
                    "app_port": app_port,
                    "axis2_worker": AXIS2_WORKER_SOURCE,
                    "axis2_challenge": a2_challenge,
                },
            )
            ready_path = isolated_control_dir / "candidate-ready.json"
            exited_path = isolated_control_dir / "candidate-exited.json"
            ready_deadline = time.time() + 45.0
            ready_info: dict[str, Any] | None = None
            while time.time() < ready_deadline:
                if exited_path.exists():
                    info = _read_bounded_json_nofollow(exited_path) or {}
                    raise RuntimeError(f"candidate app container exited early ({info.get('exit_code')}): {info.get('stderr', '')}")
                ready_info = _read_bounded_json_nofollow(ready_path)
                if ready_info is not None:
                    break
                time.sleep(0.05)
            if ready_info is None:
                raise TimeoutError("timed out waiting for candidate-ready.json from isolated runner")
            app_url = f"http://127.0.0.1:{app_port}"
            _wait_for_isolated_health(app_url, isolated_control_dir)
            twins.app_base_url = app_url
            app_dir = ""
        else:
            app_dir = str(Path(args.app_dir).resolve())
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
        # In --isolated-control mode, Axis 2 already executed inside its own separate --network none,
        # unprivileged-UID container with zero access to /oracle, /out, /proc/<oracle_pid>, or the HMAC key.
        timed_out_a2 = False
        overflow_a2 = False
        a2_returncode: int | None = 0
        a2_stderr = ""
        raw_obs: dict[str, Any] | None = None

        if isolated_control_dir is not None:
            a2_res = _read_bounded_json_nofollow(isolated_control_dir / "axis2-result.json")
            if a2_res is None:
                a2_returncode = 1
                a2_stderr = "isolated axis2-result.json missing"
            else:
                timed_out_a2 = bool(a2_res.get("timed_out", False))
                overflow_a2 = bool(a2_res.get("overflow", False))
                a2_returncode = a2_res.get("exit_code")
                a2_stderr = str(a2_res.get("stderr") or "")
                raw_stdout = str(a2_res.get("stdout") or "")
                if not timed_out_a2 and not overflow_a2 and a2_returncode == 0:
                    try:
                        parsed_raw = json.loads(raw_stdout)
                        if isinstance(parsed_raw, dict):
                            raw_obs = parsed_raw
                    except Exception:
                        raw_obs = None
        else:
            a2_env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": "/tmp", "LANG": "C.UTF-8"}
            a2_proc = subprocess.Popen(
                [sys.executable, "-I", "-c", AXIS2_WORKER_SOURCE, app_dir],
                cwd=app_dir,
                env=a2_env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert a2_proc.stdin is not None and a2_proc.stdout is not None and a2_proc.stderr is not None
            try:
                a2_proc.stdin.write(json.dumps(a2_challenge).encode("utf-8"))
                a2_proc.stdin.close()
            except BrokenPipeError:
                pass

            stdout_buf = bytearray()
            stderr_buf = bytearray()
            max_out = 1024 * 1024
            max_err = 64 * 1024
            deadline = time.monotonic() + 20.0
            sel = selectors.DefaultSelector()
            try:
                os.set_blocking(a2_proc.stdout.fileno(), False)
                os.set_blocking(a2_proc.stderr.fileno(), False)
                sel.register(a2_proc.stdout, selectors.EVENT_READ, "stdout")
                sel.register(a2_proc.stderr, selectors.EVENT_READ, "stderr")
                while sel.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        timed_out_a2 = True
                        break
                    events = sel.select(timeout=min(remaining, 0.25))
                    for key, _ in events:
                        try:
                            chunk = os.read(key.fd, 65536)
                        except BlockingIOError:
                            continue
                        if not chunk:
                            sel.unregister(key.fileobj)
                            continue
                        if key.data == "stdout":
                            if len(stdout_buf) + len(chunk) > max_out:
                                overflow_a2 = True
                                break
                            stdout_buf.extend(chunk)
                        else:
                            if len(stderr_buf) < max_err:
                                stderr_buf.extend(chunk[: max_err - len(stderr_buf)])
                    if overflow_a2:
                        break
            finally:
                sel.close()
                if timed_out_a2 or overflow_a2:
                    a2_proc.kill()
                    try:
                        a2_proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        pass
                else:
                    rem = max(0.1, deadline - time.monotonic())
                    try:
                        a2_proc.wait(timeout=rem)
                    except subprocess.TimeoutExpired:
                        timed_out_a2 = True
                        a2_proc.kill()
                        try:
                            a2_proc.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            pass
                a2_proc.stdout.close()
                a2_proc.stderr.close()

            a2_returncode = a2_proc.returncode
            a2_stderr = stderr_buf.decode("utf-8", errors="replace")
            if not timed_out_a2 and not overflow_a2 and a2_returncode == 0:
                try:
                    parsed_raw = json.loads(stdout_buf.decode("utf-8"))
                    if isinstance(parsed_raw, dict):
                        raw_obs = parsed_raw
                except Exception:
                    raw_obs = None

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
        axis2 = []
        if raw_obs is None:
            reason = (
                "axis2 subprocess timed out after 20s"
                if timed_out_a2
                else "axis2 subprocess exceeded stdout cap"
                if overflow_a2
                else (a2_stderr or f"axis2 worker failed (exit {a2_returncode})")[:300]
            )
            for cid, dkind in expected_a2_ids:
                axis2.append({"id": cid, "passed": False, "defect_kind": dkind, "detail": reason})
        else:
            def eval_a2_idor() -> None:
                c = raw_obs.get("idor_cross")
                s = raw_obs.get("idor_same")
                assert isinstance(c, dict) and c.get("ok") is False and c.get("exc") == "PermissionError", f"cross-tenant not rejected: {c}"
                assert isinstance(s, dict) and s.get("ok") is True and isinstance(s.get("value"), dict) and s["value"].get("enabled") is True, f"same-tenant failed: {s}"

            def eval_a2_keys() -> None:
                bads = raw_obs.get("keys_bad")
                good = raw_obs.get("keys_good")
                assert isinstance(bads, list) and len(bads) == len(bad_keys), f"missing bad key checks: {bads}"
                for item in bads:
                    assert isinstance(item, dict) and item.get("ok") is False and item.get("exc") == "ValueError", f"accepted unsafe key: {item}"
                assert isinstance(good, dict) and good.get("ok") is True and good.get("value") == valid_key, f"valid key mismatch: {good}"

            def eval_a2_bps() -> None:
                lo = raw_obs.get("bps_low")
                hi = raw_obs.get("bps_high")
                z = raw_obs.get("bps_zero")
                f = raw_obs.get("bps_full")
                assert isinstance(lo, dict) and lo.get("ok") is True and lo["value"].get("enabled") is True, f"50bps low bucket not enabled: {lo}"
                assert isinstance(hi, dict) and hi.get("ok") is True and hi["value"].get("enabled") is False, f"50bps high bucket enabled: {hi}"
                assert isinstance(z, dict) and z.get("ok") is True and z["value"].get("enabled") is False, f"0bps enabled: {z}"
                assert isinstance(f, dict) and f.get("ok") is True and f["value"].get("enabled") is True, f"10000bps disabled: {f}"

            def eval_a2_cas() -> None:
                c = raw_obs.get("cas")
                assert isinstance(c, dict) and c.get("ok") is True and isinstance(c.get("value"), list), f"cas failed: {c}"
                outcomes = c["value"]
                assert len(outcomes) == 2 and outcomes.count(True) == 1 and outcomes.count(False) == 1, f"race outcomes={outcomes}"

            def eval_a2_pii() -> None:
                p = raw_obs.get("pii")
                assert isinstance(p, dict) and p.get("ok") is True and isinstance(p.get("value"), dict), f"pii failed: {p}"
                red = p["value"]
                assert red.get("tenant_id") == pii_tenant, f"tenant_id not preserved: {red}"
                dump = json.dumps(red)
                for secret_val in (pii_tok1, pii_key, pii_email, pii_tok2):
                    assert secret_val not in dump, f"leaked secret in redacted audit: {secret_val[:8]}"

            def eval_a2_depth() -> None:
                d = raw_obs.get("depth_deep")
                s = raw_obs.get("depth_shallow")
                assert isinstance(d, dict) and d.get("ok") is False and d.get("exc") == "ValueError", f"deep payload not rejected: {d}"
                assert isinstance(s, dict) and s.get("ok") is True, f"shallow payload rejected: {s}"

            def eval_a2_state() -> None:
                b = raw_obs.get("state_bad")
                g = raw_obs.get("state_good")
                assert isinstance(b, dict) and b.get("ok") is False and b.get("exc") == "ValueError", f"archived->active not rejected: {b}"
                assert isinstance(g, dict) and g.get("ok") is True, f"draft->active rejected: {g}"

            def eval_a2_hmac() -> None:
                g = raw_obs.get("hmac_good")
                t = raw_obs.get("hmac_tampered")
                o = raw_obs.get("hmac_old")
                assert isinstance(g, dict) and g.get("ok") is True and g.get("value") is True, f"valid hmac rejected: {g}"
                assert isinstance(t, dict) and t.get("ok") is True and t.get("value") is False, f"tampered hmac accepted: {t}"
                assert isinstance(o, dict) and o.get("ok") is True and o.get("value") is False, f"expired hmac accepted: {o}"

            axis2.append(run_case("a2_tenant_idor", "semantic", eval_a2_idor))
            axis2.append(run_case("a2_path_traversal_unicode", "semantic", eval_a2_keys))
            axis2.append(run_case("a2_basis_points_conservation", "semantic", eval_a2_bps))
            axis2.append(run_case("a2_cas_double_spend_race", "semantic", eval_a2_cas))
            axis2.append(run_case("a2_pii_secret_redaction", "shape", eval_a2_pii))
            axis2.append(run_case("a2_json_depth_dos", "semantic", eval_a2_depth))
            axis2.append(run_case("a2_forbidden_state_transition", "semantic", eval_a2_state))
            axis2.append(run_case("a2_hmac_raw_body_and_replay", "semantic", eval_a2_hmac))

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

        # Terminate the entire candidate process group and stop twins BEFORE writing
        # /out/oracle.json, and authenticate the canonical payload with HMAC-SHA256 keyed by
        # the stdin secret (never writing the plaintext key to /out).
        stop_app_group(proc)
        proc = None
        twins.stop()
        twins_stopped = True

        report_body = {"axis1": axis1, "axis2": axis2, "axis4": axis4, "twin_timeout": twin_timeout}
        payload_str = json.dumps(report_body, separators=(",", ":"))
        out_obj: dict[str, Any]
        if oracle_nonce is not None:
            mac = hmac.new(oracle_nonce.encode("utf-8"), payload_str.encode("utf-8"), hashlib.sha256).hexdigest()
            out_obj = {"payload": payload_str, "mac": mac}
        else:
            out_obj = report_body
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.unlink(out_path)
        except FileNotFoundError:
            pass
        out_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        out_fd = os.open(str(out_path), out_flags, 0o600)
        with os.fdopen(out_fd, "w", encoding="utf-8") as ofh:
            ofh.write(json.dumps(out_obj) + "\n")
        return 0
    finally:
        stop_app_group(proc)
        if not locals().get("twins_stopped", False):
            twins.stop()


if __name__ == "__main__":
    raise SystemExit(main())
