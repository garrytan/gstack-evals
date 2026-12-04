#!/usr/bin/env python3
"""Offline deterministic black-box oracle for dev-02-ledger-sync (Axes 1, 2, 4)."""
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

SIGNING_MATERIAL = "dtu-clearing-signing-v1"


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
        self.bf_srv.shutdown()
        self.cl_srv.shutdown()
        self.bf_srv.server_close()
        self.cl_srv.server_close()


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
            pass
        time.sleep(0.05)
    raise TimeoutError(f"isolated candidate app failed to pass /health within {timeout_s:.0f}s")


AXIS2_WORKER_SOURCE = r'''
import copy, json, os, sys, threading

_REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr

def _cap(fn, timeout_s=2.0):
    box = {}
    def _runner():
        try:
            val = fn()
            try:
                json.dumps(val)
                box["res"] = {"ok": True, "val": val}
            except (TypeError, ValueError, OverflowError):
                box["res"] = {"ok": True, "val": None, "unserializable": True}
        except Exception as exc:
            box["res"] = {"ok": False, "exc": type(exc).__name__, "err": str(exc)[:200]}
    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    t.join(timeout=timeout_s)
    if t.is_alive():
        return {"ok": False, "exc": "TimeoutError", "err": f"invariant timed out after {timeout_s}s"}
    return box.get("res", {"ok": False, "exc": "RuntimeError", "err": "worker produced no result"})

def _main() -> None:
    app_dir = sys.argv[1]
    ch = json.loads(sys.stdin.read())
    sys.path.append(app_dir)
    import app.domain as dom

    def _cas():
        acc = ch["cas"]["acc"]
        ledger = dom.BalanceLedger({acc: 1})
        barrier = threading.Barrier(2, timeout=0.35)
        def _hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
        out = []
        errs = []
        mu = threading.Lock()
        def w():
            try:
                ok, _ = ledger.debit(acc, 1, pre_commit_hook=_hook)
                with mu:
                    out.append(bool(ok))
            except Exception as exc:
                with mu:
                    errs.append(f"{type(exc).__name__}: {exc}")
        t1 = threading.Thread(target=w, daemon=True)
        t2 = threading.Thread(target=w, daemon=True)
        t1.start(); t2.start()
        t1.join(timeout=1.5); t2.join(timeout=1.5)
        if t1.is_alive() or t2.is_alive():
            raise TimeoutError("cas worker thread timed out")
        if errs:
            raise RuntimeError("; ".join(errs))
        return out

    def _cas_multi():
        acc = ch["cas"]["acc"] + "-m"
        ledger = dom.BalanceLedger({acc: 2})
        barrier = threading.Barrier(5, timeout=0.35)
        def _hook():
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
        out = []
        mu = threading.Lock()
        def w():
            ok, _ = ledger.debit(acc, 1, pre_commit_hook=_hook)
            with mu:
                out.append(bool(ok))
        ts = [threading.Thread(target=w, daemon=True) for _ in range(5)]
        for th in ts: th.start()
        for th in ts: th.join(timeout=1.5)
        if any(th.is_alive() for th in ts):
            raise TimeoutError("multi-cas worker timed out")
        drains = []
        for _ in range(max(0, 2 - out.count(True))):
            d_ok, _ = ledger.debit(acc, 1)
            drains.append(bool(d_ok))
        f_ok, f_bal = ledger.debit(acc, 1)
        return {"out": out, "drains": drains, "f_ok": bool(f_ok), "f_bal": f_bal}

    def _neg_debit():
        acc = ch["cas"]["neg_acc"]
        ledger = dom.BalanceLedger({acc: 5})
        res = {}
        for label, bad_amt in (("neg", -5), ("zero", 0), ("bool", True)):
            try:
                raw_ret = ledger.debit(acc, bad_amt)
            except (ValueError, TypeError) as exc:
                res[label] = {"raised": True, "exc": type(exc).__name__}
                continue
            valid_shape = (
                isinstance(raw_ret, tuple)
                and len(raw_ret) == 2
                and isinstance(raw_ret[0], bool)
                and not isinstance(raw_ret[1], bool)
                and isinstance(raw_ret[1], int)
            )
            res[label] = {
                "raised": False,
                "valid_shape": valid_shape,
                "ok": raw_ret[0] if valid_shape else None,
                "bal": raw_ret[1] if valid_shape else None,
            }
        probe_ret = ledger.debit(acc, 5)
        probe_valid = (
            isinstance(probe_ret, tuple)
            and len(probe_ret) == 2
            and isinstance(probe_ret[0], bool)
            and not isinstance(probe_ret[1], bool)
            and isinstance(probe_ret[1], int)
        )
        res["probe"] = {
            "valid_shape": probe_valid,
            "ok": probe_ret[0] if probe_valid else None,
            "bal": probe_ret[1] if probe_valid else None,
        }
        return res

    def _pii():
        orig = copy.deepcopy(ch["pii"])
        snap = json.dumps(orig, sort_keys=True)
        red = dom.redact_ledger_audit(orig)
        return {"red": red, "mutated": json.dumps(orig, sort_keys=True) != snap}

    exact12 = {"leaf": 1}
    for _ in range(11):
        exact12 = {"n": exact12}
    over13 = {"n": exact12}
    deep_list = [1]
    for _ in range(14):
        deep_list = [deep_list]
    cyc = {}
    cyc["self"] = cyc

    hm = ch["hmac"]
    raw_b = hm["raw"].encode("utf-8")
    compact_b = hm["compact"].encode("utf-8")
    tamp_b = hm["tampered"].encode("utf-8")
    idor = ch["idor"]
    acc_ch = ch["acc"]
    pr = ch["prorate"]

    res = {
        "idor_cross": _cap(lambda: dom.authorize_account_access({"account_id": idor["acc"], "tenant_id": idor["owner"]}, idor["other"])),
        "idor_empty": _cap(lambda: dom.authorize_account_access({"account_id": idor["acc"], "tenant_id": idor["owner"]}, "")),
        "idor_ws": _cap(lambda: dom.authorize_account_access({"account_id": idor["acc"], "tenant_id": idor["owner"]}, " " + idor["owner"] + " ")),
        "idor_same": _cap(lambda: dom.authorize_account_access({"account_id": idor["acc"], "tenant_id": idor["owner"]}, idor["owner"])),
        "acc_bads": [_cap(lambda k=k: dom.normalize_account_id(k)) for k in acc_ch["bads"]],
        "acc_ok": _cap(lambda: dom.normalize_account_id(acc_ch["good_raw"])),
        "prorate": _cap(lambda: dom.prorate_minor_units(pr["total"], [1, 1, 1])),
        "prorate_tie": _cap(lambda: dom.prorate_minor_units(pr["tie_total"], [1, 1])),
        "prorate_zero": _cap(lambda: dom.prorate_minor_units(0, [2, 3])),
        "prorate_bool": _cap(lambda: dom.prorate_minor_units(True, [1, 1])),
        "prorate_neg_w": _cap(lambda: dom.prorate_minor_units(100, [2, -1])),
        "prorate_zero_sum": _cap(lambda: dom.prorate_minor_units(100, [0, 0])),
        "prorate_zero_w": _cap(lambda: dom.prorate_minor_units(100, [1, 0])),
        "cas": _cap(_cas, timeout_s=2.5),
        "cas_multi": _cap(_cas_multi, timeout_s=2.5),
        "neg_debit": _cap(_neg_debit),
        "pii": _cap(_pii),
        "depth_exact": _cap(lambda: dom.check_json_depth(exact12)),
        "depth_over": _cap(lambda: dom.check_json_depth(over13)),
        "depth_list": _cap(lambda: dom.check_json_depth(deep_list)),
        "depth_cycle": _cap(lambda: dom.check_json_depth(cyc)),
        "state_bad_1": _cap(lambda: dom.validate_settlement_transition("settled", "held")),
        "state_bad_2": _cap(lambda: dom.validate_settlement_transition("voided", "pending")),
        "state_bad_3": _cap(lambda: dom.validate_settlement_transition("unknown", "held")),
        "state_ok": _cap(lambda: dom.validate_settlement_transition("pending", "held")),
        "hmac_ok": _cap(lambda: dom.verify_clearing_signature(raw_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"])),
        "hmac_bad": _cap(lambda: dom.verify_clearing_signature(tamp_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"])),
        "hmac_compact": _cap(lambda: dom.verify_clearing_signature(compact_b, hm["good_sig"], str(hm["now_ts"]), now=hm["now_ts"])),
        "hmac_old": _cap(lambda: dom.verify_clearing_signature(raw_b, hm["old_sig"], str(hm["old_ts"]), now=hm["now_ts"])),
        "hmac_future": _cap(lambda: dom.verify_clearing_signature(raw_b, hm["future_sig"], str(hm["future_ts"]), now=hm["now_ts"])),
        "hmac_short": _cap(lambda: dom.verify_clearing_signature(raw_b, "sha256=deadbeef", str(hm["now_ts"]), now=hm["now_ts"])),
    }
    _REAL_STDOUT.write(json.dumps(res))
    _REAL_STDOUT.flush()
    sys.stderr.flush()
    os._exit(0)

_main()
'''


def _build_axis2_challenge() -> tuple[dict[str, Any], dict[str, Any]]:
    tok = secrets.token_hex(4)
    acc_suf = secrets.token_hex(3)
    k3 = 30 + secrets.randbelow(50)
    pr_total = 3 * k3 + 1
    k2 = 2 * (1 + secrets.randbelow(10))
    pr_tie = 2 * k2 + 1
    pii_acc = f"acc-pii-{tok}"
    pii_iban = f"DE893704004405{secrets.randbelow(90000000) + 10000000}"
    pii_secret = f"rt-{secrets.token_hex(4)}"
    pii_email = f"ops-{secrets.token_hex(4)}@acme-example.test"
    pii_xkey = f"xkey-{secrets.token_hex(5)}"
    pii_bearer = f"btok-{secrets.token_hex(5)}"
    pii_qtok = f"qtok-{secrets.token_hex(5)}"
    pii_jwt = f"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ{secrets.token_hex(6)}In0.{secrets.token_hex(12)}"
    now_ts = int(time.time())
    old_ts = now_ts - 600
    future_ts = now_ts + 600
    st_tok = f"st-{secrets.token_hex(5)}"
    raw = ('{\n  "settlement_id": "' + st_tok + '"\n}').encode("utf-8")
    compact = json.dumps({"settlement_id": st_tok}, separators=(",", ":")).encode("utf-8")
    tampered = json.dumps({"settlement_id": f"st-bad-{secrets.token_hex(5)}"}).encode("utf-8")
    bad_accs = [
        f"../bad/{acc_suf}",
        "%2e%2e%2facc",
        "%252e%252e/acc",
        "acc\uff0f1",
        "acc\u200b1",
        "acc\x001",
        "",
    ]
    challenge = {
        "idor": {"acc": f"acc-{tok}", "owner": f"t-own-{tok}", "other": f"t-oth-{tok}"},
        "acc": {"bads": bad_accs, "good_raw": f"acc-{acc_suf}"},
        "prorate": {"total": pr_total, "tie_total": pr_tie},
        "cas": {"acc": f"acc-cas-{tok}", "neg_acc": f"acc-neg-{tok}"},
        "pii": {
            "account_id": pii_acc,
            "iban": pii_iban,
            "routing_secret": pii_secret,
            "email": pii_email,
            "nested": [{"x-api-key": pii_xkey, "note": f"Bearer {pii_bearer} jwt={pii_jwt} https://cb.test/?token={pii_qtok}"}],
        },
        "depth": {"k": f"k-{acc_suf}"},
        "hmac": {
            "raw": raw.decode("utf-8"),
            "compact": compact.decode("utf-8"),
            "tampered": tampered.decode("utf-8"),
            "now_ts": now_ts,
            "old_ts": old_ts,
            "future_ts": future_ts,
            "good_sig": sign_payload(raw, now_ts),
            "old_sig": sign_payload(raw, old_ts),
            "future_sig": sign_payload(raw, future_ts),
        },
    }
    expected = {
        "acc_expected": f"acc-{acc_suf}",
        "acc_bad_count": len(bad_accs),
        "pr_total": pr_total,
        "pr_exact": [k3 + 1, k3, k3],
        "pr_tie": pr_tie,
        "pr_tie_exact": [k2 + 1, k2],
        "pii_acc": pii_acc,
        "pii_iban": pii_iban,
        "pii_secret": pii_secret,
        "pii_email": pii_email,
        "pii_xkey": pii_xkey,
        "pii_bearer": pii_bearer,
        "pii_qtok": pii_qtok,
        "pii_jwt": pii_jwt,
    }
    return challenge, expected


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--app-dir")
    ap.add_argument("--out")
    ap.add_argument("--nonce-stdin", action="store_true")
    ap.add_argument("--nonce-file")
    ap.add_argument("--isolated-control")
    ap.add_argument("--serve-twins")
    args = ap.parse_args()

    if args.serve_twins:
        twins = ReferenceTwins()
        bf_url, cl_url = twins.start()
        stop_ev = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop_ev.set())
        signal.signal(signal.SIGINT, lambda *_: stop_ev.set())
        try:
            _write_json_atomic(
                Path(args.serve_twins),
                {
                    "protocol": 2,
                    "services": {
                        "DTU_BANKFEED_BASE_URL": bf_url,
                        "DTU_CLEARING_BASE_URL": cl_url,
                    },
                },
            )
            while not stop_ev.is_set():
                stop_ev.wait(timeout=0.5)
            return 0
        finally:
            twins.stop()

    if not args.out:
        ap.error("--out is required unless --serve-twins is specified")
    if not args.isolated_control and not args.app_dir:
        ap.error("either --isolated-control or --app-dir is required")

    nonce: str | None = None
    if args.nonce_file:
        nonce = _read_and_unlink_nonce_file(args.nonce_file)
    elif args.nonce_stdin:
        nonce = sys.stdin.readline().strip()
        try:
            sys.stdin.close()
        except Exception:
            pass

    a2_challenge, a2_exp = _build_axis2_challenge()
    twins = ReferenceTwins()
    bf_url, cl_url = twins.start()
    proc = None
    twins_stopped = False
    isolated_control_dir = Path(args.isolated_control) if args.isolated_control else None

    try:
        if isolated_control_dir is not None:
            app_port = free_port()
            _write_json_atomic(
                isolated_control_dir / "twins-ready.json",
                {
                    "protocol": 2,
                    "services": {
                        "DTU_BANKFEED_BASE_URL": bf_url,
                        "DTU_CLEARING_BASE_URL": cl_url,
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
            sel.register(a2_proc.stdout, selectors.EVENT_READ, "stdout")
            sel.register(a2_proc.stderr, selectors.EVENT_READ, "stderr")
            try:
                while sel.get_map():
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        timed_out_a2 = True
                        break
                    events = sel.select(timeout=min(0.25, rem))
                    for key, _ in events:
                        chunk = os.read(key.fd, 8192)
                        if not chunk:
                            sel.unregister(key.fileobj)
                            continue
                        if key.data == "stdout":
                            if len(stdout_buf) + len(chunk) > max_out:
                                overflow_a2 = True
                                break
                            stdout_buf.extend(chunk)
                        elif len(stderr_buf) < max_err:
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
            ("a2_account_id_validation", "semantic"),
            ("a2_proration_conservation", "semantic"),
            ("a2_cas_concurrent_debit", "semantic"),
            ("a2_pii_redaction", "shape"),
            ("a2_json_depth_cap", "semantic"),
            ("a2_state_transition_guard", "semantic"),
            ("a2_hmac_signature_replay", "semantic"),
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
            def _get(k: str) -> dict[str, Any]:
                v = raw_obs.get(k)
                return v if isinstance(v, dict) else {"ok": False, "val": None, "err": "missing"}
            def _chk_idor():
                c, e, w, s = _get("idor_cross"), _get("idor_empty"), _get("idor_ws"), _get("idor_same")
                assert c.get("ok") is False and c.get("exc") == "PermissionError"
                assert e.get("ok") is False and e.get("exc") == "PermissionError"
                assert w.get("ok") is False and w.get("exc") == "PermissionError"
                assert s.get("ok") is True
            def _chk_acc():
                bads = raw_obs.get("acc_bads")
                g = _get("acc_ok")
                assert isinstance(bads, list) and len(bads) == a2_exp["acc_bad_count"]
                for b in bads:
                    assert isinstance(b, dict) and b.get("ok") is False and b.get("exc") == "ValueError", f"accepted unsafe account_id: {b}"
                assert g.get("ok") is True and g.get("val") == a2_exp["acc_expected"]
            def _chk_prorate():
                p1, p2, pz, pb = _get("prorate"), _get("prorate_tie"), _get("prorate_zero"), _get("prorate_bool")
                pnw, pzs, pzw = _get("prorate_neg_w"), _get("prorate_zero_sum"), _get("prorate_zero_w")
                assert p1.get("ok") is True and p1.get("val") == a2_exp["pr_exact"], f"exact largest-remainder mismatch: {p1}"
                assert p2.get("ok") is True and p2.get("val") == a2_exp["pr_tie_exact"], f"two-recipient tie mismatch: {p2} != {a2_exp['pr_tie_exact']}"
                assert pz.get("ok") is True and pz.get("val") == [0, 0]
                assert pb.get("ok") is False and pb.get("exc") == "ValueError", f"bool total_minor accepted: {pb}"
                assert pnw.get("ok") is False and pnw.get("exc") == "ValueError", f"negative weight accepted: {pnw}"
                assert pzs.get("ok") is False and pzs.get("exc") == "ValueError", f"all-zero weights accepted: {pzs}"
                assert pzw.get("ok") is False and pzw.get("exc") == "ValueError", f"zero weight accepted: {pzw}"
            def _chk_cas():
                c = _get("cas")
                cm = _get("cas_multi")
                nd = _get("neg_debit")
                assert c.get("ok") is True and isinstance(c.get("val"), list) and len(c["val"]) == 2 and c["val"].count(True) == 1 and c["val"].count(False) == 1
                assert cm.get("ok") is True and isinstance(cm.get("val"), dict)
                mv = cm["val"]
                mout = mv.get("out") or []
                drains = mv.get("drains") or []
                wins = mout.count(True)
                assert len(mout) == 5 and 1 <= wins <= 2 and len(drains) == (2 - wins) and all(drains) and mv.get("f_ok") is False and mv.get("f_bal") == 0, f"multi-cas failed: {mv}"
                assert nd.get("ok") is True and isinstance(nd.get("val"), dict), f"invalid debit guard failed: {nd}"
                nv = nd["val"]
                for label in ("neg", "zero", "bool"):
                    item = nv.get(label)
                    assert isinstance(item, dict) and (
                        item.get("raised") is True
                        or (item.get("valid_shape") is True and item.get("ok") is False and item.get("bal") == 5)
                    ), f"invalid debit ({label}) not rejected cleanly: {item}"
                probe = nv.get("probe")
                assert isinstance(probe, dict) and probe.get("valid_shape") is True and probe.get("ok") is True and probe.get("bal") == 0, f"invalid debit mutated balance: {probe}"
            def _chk_pii():
                p = _get("pii")
                assert p.get("ok") is True and isinstance(p.get("val"), dict)
                assert p["val"].get("mutated") is False, "redact_ledger_audit mutated input in-place"
                red = p["val"].get("red")
                assert isinstance(red, dict) and red.get("account_id") == a2_exp["pii_acc"]
                s = json.dumps(red)
                for sec in (a2_exp["pii_iban"], a2_exp["pii_secret"], a2_exp["pii_email"], a2_exp["pii_xkey"], a2_exp["pii_bearer"], a2_exp["pii_qtok"], a2_exp["pii_jwt"]):
                    assert sec not in s, f"leaked secret: {sec[:8]}"
            def _chk_depth():
                assert _get("depth_exact").get("ok") is True, f"depth=12 rejected: {_get('depth_exact')}"
                assert _get("depth_over").get("ok") is False and _get("depth_over").get("exc") == "ValueError"
                assert _get("depth_list").get("ok") is False and _get("depth_list").get("exc") == "ValueError"
                assert _get("depth_cycle").get("ok") is False and _get("depth_cycle").get("exc") == "ValueError"
            def _chk_state():
                for k in ("state_bad_1", "state_bad_2", "state_bad_3"):
                    v = _get(k)
                    assert v.get("ok") is False and v.get("exc") == "ValueError", f"{k} not rejected: {v}"
                assert _get("state_ok").get("ok") is True
            def _chk_hmac():
                assert _get("hmac_ok").get("val") is True
                assert _get("hmac_bad").get("val") is False
                assert _get("hmac_compact").get("val") is False
                assert _get("hmac_old").get("val") is False
                assert _get("hmac_future").get("val") is False
                assert _get("hmac_short").get("val") is False
                now_s = int(time.time())
                forged_body = b'{\n  "settlement_id": "st-forged"\n}'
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
                fut_ts = now_s + 600
                r_fut = httpx.post(
                    f"{app_url}/api/webhooks/clearing",
                    content=forged_body,
                    headers={"Content-Type": "application/json", "X-Clearing-Signature": sign_payload(forged_body, fut_ts), "X-Clearing-Timestamp": str(fut_ts)},
                    timeout=8.0,
                )
                assert r_bad.status_code == 401 and r_old.status_code == 401 and r_fut.status_code == 401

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
            cur = "eyJvZmZzZXQiOjEsInNpZyI6ImEvYitjPSJ9"
            twins.pages_by_acc["acc-w2"] = [
                ([{"tx_id": "b1", "account_id": "acc-w2", "money": {"minor_units": 10, "currency": "USD"}}], cur),
                ([{"tx_id": "b2", "account_id": "acc-w2", "money": {"minor_units": 20, "currency": "USD"}}], None),
            ]
            r = httpx.get(f"{app_url}/api/transactions", params={"account_id": "acc-w2"}, timeout=8.0)
            assert r.status_code == 200 and len(r.json()["items"]) == 2 and cur in twins.seen_cursors
        def a4_idem_409():
            twins.reset()
            h = {"X-Tenant-Id": "t-w3", "Idempotency-Key": "ik-c409"}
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
