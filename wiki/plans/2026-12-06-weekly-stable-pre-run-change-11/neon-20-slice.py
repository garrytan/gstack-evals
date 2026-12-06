# Copyright (c) 2026 Garry Tan. MIT License.
# Reproducible 20-task language-stratified MultiLang v2 slice generator for Gemini 4 Neon (pre-run change 11).
# Reads pre-run change 9's pinned 120-task task-set-v2.json (verifying its sha256), selects 20 run tasks
# strictly from its 120 run list with <=1 task per repository across all 8 non-Python languages
# (c: 1, cpp: 1, rust: 2, js: 2, ts: 2, java: 3, csharp: 4, go: 5), preserves the 3 disjoint pilot tasks,
# and orders the 20 tasks into a balanced 10-task half-N interim look followed by the remaining 10 tasks.
#   python3 neon-20-slice.py > task-set-v2-neon-20.json
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

PLANS = Path(__file__).resolve().parent.parent
V2_MANIFEST = PLANS / "2026-12-05-weekly-stable-pre-run-change-9" / "task-set-v2.json"
V2_MANIFEST_SHA256 = "de85339f50f612d3d9131e9c9fb5bfef6329812694b78eb0e01a86e5c8f71c8a"
LICENCES_MANIFEST = PLANS / "2026-11-15-geva-538-skill-pack-h2h-prereg" / "o-licences.json"
LICENCES_SHA256 = "58a0f5bc99a940695c4a1004b6909d2241773fcdde16b5e45449f05194fd7ebb"

SEED = "weekly-stable-v2-neon-20-2026-12-06"
LANGS = ("c", "cpp", "csharp", "go", "java", "js", "rust", "ts")
RUN_QUOTA = {
    "c": 1,
    "cpp": 1,
    "rust": 2,
    "js": 2,
    "ts": 2,
    "java": 3,
    "csharp": 4,
    "go": 5,
}
# Exact per-10-task half counts so the half-N interim look (first 10 tasks) holds
# floor(n/2) or ceil(n/2) for every language with >=2 tasks and c+cpp = 1 in each half.
HALF_QUOTA = [
    {"c": 1, "cpp": 0, "rust": 1, "js": 1, "ts": 1, "java": 2, "csharp": 2, "go": 2},
    {"c": 0, "cpp": 1, "rust": 1, "js": 1, "ts": 1, "java": 1, "csharp": 2, "go": 3},
]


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
    raw = V2_MANIFEST.read_bytes()
    got = sha256_bytes(raw)
    if got != V2_MANIFEST_SHA256:
        sys.exit(f"{V2_MANIFEST}: sha256 {got} != pinned {V2_MANIFEST_SHA256}")
    lic_raw = LICENCES_MANIFEST.read_bytes()
    lic_got = sha256_bytes(lic_raw)
    if lic_got != LICENCES_SHA256:
        sys.exit(f"{LICENCES_MANIFEST}: sha256 {lic_got} != pinned {LICENCES_SHA256}")
    lic_repos: dict[str, dict[str, str]] = json.loads(lic_raw.decode("utf-8"))["repos"]

    v2 = json.loads(raw.decode("utf-8"))
    base_run: list[str] = v2["run"]
    pilot: list[str] = list(v2["pilot"])
    base_strata: dict[str, str] = v2["strata"]
    assert len(base_run) == 120 and len(pilot) == 3

    by_lang_pool = {lang: [t for t in base_run if base_strata[t] == lang] for lang in LANGS}
    used_repos: set[str] = set()
    picked_by_lang: dict[str, list[str]] = {}
    for lang in LANGS:
        need = RUN_QUOTA[lang]
        cands = sorted(by_lang_pool[lang], key=lambda t: (rank_key(f"draw:{lang}", t), t))
        picked: list[str] = []
        for t in cands:
            repo = canonical_repo(t, lic_repos)
            if repo in used_repos:
                continue
            used_repos.add(repo)
            picked.append(t)
            if len(picked) == need:
                break
        if len(picked) != need:
            sys.exit(f"language {lang}: only {len(picked)} distinct-repo tasks available, need {need}")
        picked.sort(key=lambda t: (rank_key(f"half:{lang}", t), t))
        picked_by_lang[lang] = picked

    offsets = {lang: 0 for lang in LANGS}
    run: list[str] = []
    strata: dict[str, str] = {}
    for half_idx, quota in enumerate(HALF_QUOTA):
        chunk: list[str] = []
        for lang in LANGS:
            take = quota[lang]
            start = offsets[lang]
            chunk.extend(picked_by_lang[lang][start:start + take])
            offsets[lang] = start + take
        assert len(chunk) == 10
        chunk.sort(key=lambda t: (rank_key(f"order:h{half_idx}", t), t))
        for t in chunk:
            run.append(t)
            strata[t] = base_strata[t]

    # Self-checks before output
    assert len(run) == 20 and len(set(run)) == 20
    assert len({canonical_repo(t, lic_repos) for t in run}) == 20
    assert len({canonical_repo(t, lic_repos).split("/", 1)[1] for t in run}) == 20
    assert set(run).issubset(set(base_run))
    assert set(run).isdisjoint(set(pilot))
    for lang, want in RUN_QUOTA.items():
        assert offsets[lang] == want
    look_langs = Counter(strata[t] for t in run[:10])
    assert look_langs["c"] + look_langs["cpp"] == 1
    for lang in ("rust", "js", "ts", "java", "csharp", "go"):
        assert RUN_QUOTA[lang] // 2 <= look_langs[lang] <= (RUN_QUOTA[lang] + 1) // 2

    manifest = {
        "schema": 1,
        "id": "v2",
        "record": "v2",
        "harness_task_set": "swerebench-multilang",
        "area": "multilang-bugfix",
        "run": run,
        "pilot": pilot,
        "strata": strata,
        "look_tasks": 10,
        "parts": 1,
        "mdd_points": 14.2,
        "max_dropped": 2,
        "max_ungraded": {
            "candidate": 6,
            "stable": 6,
            "none": 2,
        },
    }
    sys.stdout.write(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
