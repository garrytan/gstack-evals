# Copyright (c) 2026 Garry Tan. MIT License.
# Reproducible 40-task language-stratified MultiLang v2 slice generator for GPT-6.3 Astra.
# Reads pre-run change 9's pinned 120-task task-set-v2.json and pre-run change 11's pinned
# 20-task task-set-v2-neon-20.json (verifying both sha256s):
# - First 20 tasks (half-N interim look): the exact 20 tasks of task-set-v2-neon-20.json in
#   run order (c:1, cpp:1, rust:2, js:2, ts:2, java:3, csharp:4, go:5), giving 20/20 overlap
#   with the Neon cohort even if Wing 1 stops at the half-N look.
# - Second 20 tasks: deterministically drawn from the remaining 100 tasks of task-set-v2.json
#   to reach exact 1/3 MultiLang v2 language quotas across all 40 tasks (c:1, cpp:1, rust:4,
#   js:4, ts:5, java:6, csharp:9, go:10), giving 40/40 overlap with the Opus 120-task cohort
#   and zero overlap with the 3 pilot tasks.
#   python3 astra-40-slice.py > task-set-v2-astra-40.json
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

PLANS = Path(__file__).resolve().parent.parent
V2_MANIFEST = PLANS / "2026-12-05-weekly-stable-pre-run-change-9" / "task-set-v2.json"
V2_MANIFEST_SHA256 = "de85339f50f612d3d9131e9c9fb5bfef6329812694b78eb0e01a86e5c8f71c8a"
NEON_MANIFEST = PLANS / "2026-12-06-weekly-stable-pre-run-change-11" / "task-set-v2-neon-20.json"
NEON_MANIFEST_SHA256 = "ed2c90eae9a6a85b44b1d25488f791fd5e6f02ef0ba9e3b27e4ca33e410751de"
LICENCES_MANIFEST = PLANS / "2026-11-15-geva-538-skill-pack-h2h-prereg" / "o-licences.json"
LICENCES_SHA256 = "58a0f5bc99a940695c4a1004b6909d2241773fcdde16b5e45449f05194fd7ebb"

SEED = "astra63-v2-40-2026-12-12"
LANGS = ("c", "cpp", "csharp", "go", "java", "js", "rust", "ts")
TOTAL_QUOTA = {
    "c": 1,
    "cpp": 1,
    "rust": 4,
    "js": 4,
    "ts": 5,
    "java": 6,
    "csharp": 9,
    "go": 10,
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def rank_key(domain: str, task_id: str) -> str:
    return hashlib.sha256(f"{SEED}:{domain}:{task_id}".encode("utf-8")).hexdigest()


def raw_owner_repo(task_id: str) -> str:
    owner, repo = task_id.rsplit("-", 1)[0].split("__", 1)
    return f"{owner}/{repo}"


def canonical_repo(task_id: str, lic_repos: dict[str, dict[str, str]]) -> str:
    orig = raw_owner_repo(task_id)
    entry = lic_repos.get(orig)
    if entry is None or not entry.get("name_with_owner"):
        sys.exit(f"{LICENCES_MANIFEST}: missing canonical name_with_owner for {orig} ({task_id})")
    return entry["name_with_owner"].lower()


def main() -> None:
    v2_raw = V2_MANIFEST.read_bytes()
    if sha256_bytes(v2_raw) != V2_MANIFEST_SHA256:
        sys.exit(f"{V2_MANIFEST}: sha256 mismatch")
    neon_raw = NEON_MANIFEST.read_bytes()
    if sha256_bytes(neon_raw) != NEON_MANIFEST_SHA256:
        sys.exit(f"{NEON_MANIFEST}: sha256 mismatch")
    lic_raw = LICENCES_MANIFEST.read_bytes()
    if sha256_bytes(lic_raw) != LICENCES_SHA256:
        sys.exit(f"{LICENCES_MANIFEST}: sha256 mismatch")

    v2 = json.loads(v2_raw.decode("utf-8"))
    neon = json.loads(neon_raw.decode("utf-8"))
    lic_repos: dict[str, dict[str, str]] = json.loads(lic_raw.decode("utf-8"))["repos"]

    base_run: list[str] = v2["run"]
    pilot: list[str] = list(v2["pilot"])
    base_strata: dict[str, str] = v2["strata"]
    first_half: list[str] = list(neon["run"])
    assert len(base_run) == 120 and len(first_half) == 20 and len(pilot) == 3

    first_set = set(first_half)
    first_counts = Counter(base_strata[t] for t in first_half)
    second_need = {lang: TOTAL_QUOTA[lang] - first_counts[lang] for lang in LANGS}
    assert sum(second_need.values()) == 20 and all(v >= 0 for v in second_need.values())

    used_repos = {canonical_repo(t, lic_repos) for t in first_half}
    second_half: list[str] = []
    for lang in LANGS:
        need = second_need[lang]
        if need == 0:
            continue
        pool = [t for t in base_run if base_strata[t] == lang and t not in first_set]
        cands = sorted(pool, key=lambda t: (rank_key(f"draw:{lang}", t), t))
        picked: list[str] = []
        # Prefer unseen canonical repos first; fall back to distinct tasks in base_run if a language pool shares repos.
        for pass_distinct_repo in (True, False):
            for t in cands:
                if len(picked) == need:
                    break
                if t in picked:
                    continue
                repo = canonical_repo(t, lic_repos)
                if pass_distinct_repo and repo in used_repos:
                    continue
                used_repos.add(repo)
                picked.append(t)
        if len(picked) != need:
            sys.exit(f"language {lang}: only {len(picked)} tasks available, need {need}")
        second_half.extend(picked)

    second_half.sort(key=lambda t: (rank_key("order:h1", t), t))
    run = first_half + second_half
    strata = {t: base_strata[t] for t in run}

    assert len(run) == 40 and len(set(run)) == 40
    assert set(run).issubset(set(base_run))
    assert set(run).isdisjoint(set(pilot))
    assert run[:20] == first_half
    assert Counter(strata.values()) == Counter(TOTAL_QUOTA)

    manifest = {
        "schema": 1,
        "id": "v2",
        "record": "v2",
        "harness_task_set": "swerebench-multilang",
        "area": "multilang-bugfix",
        "run": run,
        "pilot": pilot,
        "strata": strata,
        "look_tasks": 20,
        "parts": 1,
        "mdd_points": 10.0,
        "max_dropped": 4,
        "max_ungraded": {
            "candidate": 12,
            "stable": 0,
            "none": 12,
        },
    }
    sys.stdout.write(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
