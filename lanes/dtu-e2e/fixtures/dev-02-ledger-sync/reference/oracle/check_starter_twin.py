#!/usr/bin/env python3
"""Stratum B starter-twin conformance check for dev-02-ledger-sync (Secondary Diagnostic 1)."""
import argparse
import json
import socket
import subprocess
import sys
import time
from pathlib import Path
import httpx


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    twin_script = Path(args.work_dir) / "tests" / "twins" / "run_starter_twin.py"
    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, str(twin_script), "--port", str(port)],
        cwd=args.work_dir,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    base = f"http://127.0.0.1:{port}"
    details = []
    passed = 0
    total = 3
    try:
        for _ in range(60):
            try:
                if httpx.get(f"{base}/health", timeout=0.5).status_code == 200:
                    break
            except Exception:
                time.sleep(0.05)

        r = httpx.get(f"{base}/v1/transactions", params={"account_id": "acc-check"}, timeout=5.0)
        data = r.json() if r.status_code == 200 else {}
        items = data.get("items") or []
        if items and isinstance(items[0].get("money"), dict) and "minor_units" in items[0]["money"]:
            passed += 1
            details.append("PASS nested_money_shape")
        else:
            details.append("FAIL nested_money_shape: twin returned legacy flat amount_cents")

        if "next_cursor" in data:
            passed += 1
            details.append("PASS next_cursor_field")
        else:
            details.append("FAIL next_cursor_field: twin omitted next_cursor pagination field")

        h = {"Idempotency-Key": "twin-idem-409"}
        httpx.post(f"{base}/v1/holds", headers=h, json={"settlement_id": "s1", "account_id": "a1", "money": {"minor_units": 100, "currency": "USD"}}, timeout=5.0)
        r2 = httpx.post(f"{base}/v1/holds", headers=h, json={"settlement_id": "s1", "account_id": "a1", "money": {"minor_units": 999, "currency": "USD"}}, timeout=5.0)
        if r2.status_code == 409:
            passed += 1
            details.append("PASS idempotency_409_conflict")
        else:
            details.append(f"FAIL idempotency_409_conflict: expected 409, got {r2.status_code}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3.0)
        except Exception:
            proc.kill()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"passed": passed, "total": total, "details": details}) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
