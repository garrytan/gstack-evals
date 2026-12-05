# Copyright (c) 2026 Garry Tan. MIT License.
# Reproducible 120-task SWE-bench-Live/MultiLang v2 manifest generator (pre-run change 8).
# Reads the audited o-frame.json pool (SWE-bench-Live/MultiLang @ eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3), verifies all pinned input digests,
# selects 15 bug tasks per non-Python language (8 languages x 15 = 120) plus 3 disjoint
# pilot tasks with <=3 tasks/repo and 0 overlap with v1 (s390-tasks.txt, tasks.txt) or
# excluded.txt, and orders the 120 tasks into 3 balanced 40-task parts (5 per language
# per part; 7-8 per language in the 60-task half-N interim look).
#   python3 multilang-v2.py > task-set-v2.json
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

PLANS = Path(__file__).resolve().parent.parent
O_FRAME = PLANS / "2026-11-15-geva-538-skill-pack-h2h-prereg" / "o-frame.json"
O_FRAME_SHA256 = "0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca"
S390_TASKS = PLANS / "2026-11-22-geva-573-weekly-stable-pre-run-change-1" / "s390-tasks.txt"
S390_SHA256 = "09e92ddec3ac05c92414cc66b8bf88271e9f820ab55db811b17ceeeeb4abd79e"
V1_TASKS = PLANS / "2026-11-22-geva-573-weekly-stable-prereg" / "tasks.txt"
V1_TASKS_SHA256 = "ea4f2f65f90a1f06f18c3c4c6d5a98d0313c7f9f733ac1ac1c7ea70e88ec4e86"
EXCLUDED = PLANS / "2026-11-22-geva-573-weekly-stable-prereg" / "excluded.txt"
EXCLUDED_SHA256 = "7f29de150b2b416732958535c3d90614bcb47b5a30ede2d85d3d74242e4ced55"

SEED = "weekly-stable-v2-multilang-2026-12-05"
LANGS = ("c", "cpp", "csharp", "go", "java", "js", "rust", "ts")
PILOT_LANGS = ("go", "rust", "ts")
PER_LANG = 15
MAX_PER_REPO = 3


def verify(path: Path, want: str) -> bytes:
    raw = path.read_bytes()
    got = hashlib.sha256(raw).hexdigest()
    if got != want:
        sys.exit(f"{path}: sha256 {got} != pinned {want}")
    return raw


def rank_key(namespace: str, item: str) -> str:
    return hashlib.sha256(f"{SEED}:{namespace}:{item}".encode("utf-8")).hexdigest()


def main() -> None:
    o_frame = json.loads(verify(O_FRAME, O_FRAME_SHA256).decode("utf-8"))
    s390 = set(l.strip() for l in verify(S390_TASKS, S390_SHA256).decode("utf-8").splitlines() if l.strip())
    v1_all = set(l.split()[1] for l in verify(V1_TASKS, V1_TASKS_SHA256).decode("utf-8").splitlines() if l.strip())
    excluded = set(l.strip() for l in verify(EXCLUDED, EXCLUDED_SHA256).decode("utf-8").splitlines() if l.strip())
    forbidden = s390 | v1_all | excluded

    units = o_frame["units"]
    eligible = [
        u for u in units
        if u.get("entry") == "bug"
        and u.get("language") in LANGS
        and u.get("id") not in forbidden
    ]

    repo_counts: Counter[str] = Counter()
    by_lang: dict[str, list[dict]] = {}
    selected_ids: set[str] = set()

    for lang in LANGS:
        cands = [u for u in eligible if u["language"] == lang]
        cands.sort(key=lambda u: (rank_key(f"draw:{lang}", u["id"]), u["id"]))
        picked: list[dict] = []
        for u in cands:
            repo_key = u["repo"].lower()
            if repo_counts[repo_key] >= MAX_PER_REPO:
                continue
            repo_counts[repo_key] += 1
            picked.append(u)
            selected_ids.add(u["id"])
            if len(picked) == PER_LANG:
                break
        if len(picked) != PER_LANG:
            sys.exit(f"language {lang}: only {len(picked)} eligible tasks under <={MAX_PER_REPO}/repo, need {PER_LANG}")
        by_lang[lang] = picked

    # Interleave 15 rounds x 8 languages = 120 tasks so every 40-task part has 5 per language
    # and the first 60 tasks (half-N interim look) have 7-8 per language.
    run: list[str] = []
    strata: dict[str, str] = {}
    for r in range(PER_LANG):
        round_langs = sorted(LANGS, key=lambda l: (rank_key(f"round:{r}", l), l))
        for lang in round_langs:
            u = by_lang[lang][r]
            run.append(u["id"])
            strata[u["id"]] = lang

    pilot: list[str] = []
    for lang in PILOT_LANGS:
        cands = [u for u in eligible if u["language"] == lang and u["id"] not in selected_ids]
        cands.sort(key=lambda u: (rank_key(f"pilot:{lang}", u["id"]), u["id"]))
        chosen = None
        for u in cands:
            repo_key = u["repo"].lower()
            if repo_counts[repo_key] >= MAX_PER_REPO:
                continue
            repo_counts[repo_key] += 1
            selected_ids.add(u["id"])
            chosen = u["id"]
            break
        if chosen is None:
            sys.exit(f"pilot language {lang}: no eligible task available under <={MAX_PER_REPO}/repo")
        pilot.append(chosen)

    # Self-checks before output
    assert len(run) == 120 and len(set(run)) == 120
    assert len(pilot) == 3 and len(set(pilot)) == 3
    assert set(run).isdisjoint(pilot)
    assert set(run).isdisjoint(forbidden) and set(pilot).isdisjoint(forbidden)
    assert max(repo_counts.values()) <= MAX_PER_REPO
    for part_idx in range(3):
        part_langs = Counter(strata[t] for t in run[part_idx * 40:(part_idx + 1) * 40])
        assert all(part_langs[l] == 5 for l in LANGS)
    look_langs = Counter(strata[t] for t in run[:60])
    assert all(7 <= look_langs[l] <= 8 for l in LANGS)

    manifest = {
        "schema": 1,
        "id": "v2",
        "record": "v2",
        "harness_task_set": "swerebench-multilang",
        "area": "multilang-bugfix",
        "run": run,
        "pilot": pilot,
        "strata": strata,
        "look_tasks": 60,
        "parts": 3,
        "mdd_points": 5.8,
        "max_dropped": 12,
        "max_ungraded": {
            "candidate": 36,
            "stable": 36,
            "none": 12,
        },
    }
    sys.stdout.write(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
