# Copyright (c) 2026 Garry Tan. MIT License.
# Reproducible 120-task oracle-verified SWE-bench-Live/MultiLang v2 manifest generator (pre-run change 9).
# Reads the audited o-frame.json pool (SWE-bench-Live/MultiLang @ eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3),
# restricts strictly to the union of the repo's two committed offline-oracle-kept, containment-checked
# MultiLang bug pools (su-units.json O-frame bugs + core10-h124 scores.jsonl MultiLang bugs), excludes
# 8 statically flagged hard-online / standalone package-manager rebuild tasks, verifies all pinned input
# digests, selects 120 run tasks across all 8 non-Python languages plus 3 disjoint offline-clean pilot
# tasks from su-units.json with <=3 tasks/repo and 0 overlap with v1 (s390-tasks.txt, tasks.txt) or
# excluded.txt, and orders the 120 tasks into 3 balanced 40-task parts and a balanced 60-task half-N look.
#   python3 multilang-v2.py > task-set-v2.json
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

WIKI = Path(__file__).resolve().parent.parent.parent
PLANS = WIKI / "plans"
BOARD = WIKI / "board"

O_FRAME = PLANS / "2026-11-15-geva-538-skill-pack-h2h-prereg" / "o-frame.json"
O_FRAME_SHA256 = "0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca"
SU_UNITS = PLANS / "2026-11-21-geva-568-skill-pack-h2h-sol-particle-prereg" / "su-units.json"
SU_UNITS_SHA256 = "a06a4ac09b102c2b659e04a9d95b8f6924f23ee2a6e3007637fce22e3a82b2c6"
CORE10_SCORES = BOARD / "2026-12-02-core10-h124-bugfix-confirmation-results" / "scores.jsonl"
CORE10_SCORES_SHA256 = "a0145053d59cd91239a4d525f1e3f0902687e449ac8cacb136c2a3bea99f5874"
S390_TASKS = PLANS / "2026-11-22-geva-573-weekly-stable-pre-run-change-1" / "s390-tasks.txt"
S390_SHA256 = "09e92ddec3ac05c92414cc66b8bf88271e9f820ab55db811b17ceeeeb4abd79e"
V1_TASKS = PLANS / "2026-11-22-geva-573-weekly-stable-prereg" / "tasks.txt"
V1_TASKS_SHA256 = "ea4f2f65f90a1f06f18c3c4c6d5a98d0313c7f9f733ac1ac1c7ea70e88ec4e86"
EXCLUDED = PLANS / "2026-11-22-geva-573-weekly-stable-prereg" / "excluded.txt"
EXCLUDED_SHA256 = "7f29de150b2b416732958535c3d90614bcb47b5a30ede2d85d3d74242e4ced55"

SEED = "weekly-stable-v2-multilang-oracle-2026-12-05"
LANGS = ("c", "cpp", "csharp", "go", "java", "js", "rust", "ts")
RUN_QUOTA = {
    "c": 2,
    "cpp": 4,
    "rust": 12,
    "js": 12,
    "ts": 15,
    "java": 18,
    "csharp": 27,
    "go": 30,
}
# Exact per-20-task half-part counts (6 half-parts = 3 parts of 40 = 120 run tasks):
# Every 40-task part has identical language counts (c+cpp=2, rust=4, js=4, ts=5, java=6, csharp=9, go=10),
# and the first 60 tasks (half-parts 0, 1, 2) hold floor(n/2) or ceil(n/2) for every language.
HALF_PART_QUOTA = [
    {"c": 1, "cpp": 0, "rust": 2, "js": 2, "ts": 3, "java": 3, "csharp": 4, "go": 5},  # part 1 first 20
    {"c": 0, "cpp": 1, "rust": 2, "js": 2, "ts": 2, "java": 3, "csharp": 5, "go": 5},  # part 1 second 20
    {"c": 0, "cpp": 1, "rust": 2, "js": 2, "ts": 3, "java": 3, "csharp": 4, "go": 5},  # part 2 first 20 (ends half-N 60)
    {"c": 1, "cpp": 0, "rust": 2, "js": 2, "ts": 2, "java": 3, "csharp": 5, "go": 5},  # part 2 second 20
    {"c": 0, "cpp": 1, "rust": 2, "js": 2, "ts": 3, "java": 3, "csharp": 4, "go": 5},  # part 3 first 20
    {"c": 0, "cpp": 1, "rust": 2, "js": 2, "ts": 2, "java": 3, "csharp": 5, "go": 5},  # part 3 second 20
]
# 3 distinct-language offline-verified pilot tasks drawn from su-units.json O-frame bugs:
PILOT_IDS = (
    "pelletier__go-toml-996",
    "rust-lang__rustfmt-6840",
    "openai__openai-agents-js-318",
)
# Statically excluded tasks from the 160 committed oracle-kept bugs whose rebuild_cmds invoke
# hard-online installers (apt-get, curl, npm install -g) or standalone npm/yarn install:
STATIC_OFFLINE_EXCLUDE = frozenset({
    "openai__codex-plugin-cc-83",
    "cc65__cc65-2941",
    "ninja-build__ninja-2749",
    "apache__kvrocks-3084",
    "cc65__cc65-2791",
    "prometheus__alertmanager-4478",
    "thlorenz__doctoc-328",
    "RocketChat__Rocket.Chat.ReactNative-6382",
})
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
    su_units = json.loads(verify(SU_UNITS, SU_UNITS_SHA256).decode("utf-8"))
    core10_lines = verify(CORE10_SCORES, CORE10_SCORES_SHA256).decode("utf-8").splitlines()
    s390 = set(l.strip() for l in verify(S390_TASKS, S390_SHA256).decode("utf-8").splitlines() if l.strip())
    v1_all = set(l.split()[1] for l in verify(V1_TASKS, V1_TASKS_SHA256).decode("utf-8").splitlines() if l.strip())
    excluded = set(l.strip() for l in verify(EXCLUDED, EXCLUDED_SHA256).decode("utf-8").splitlines() if l.strip())
    forbidden = s390 | v1_all | excluded | STATIC_OFFLINE_EXCLUDE

    su_o_bugs = {
        u["id"]
        for u in su_units["units"]
        if u.get("kind") == "O"
        and u.get("entry") == "bug"
        and u.get("recipe", {}).get("kind") == "sm-multilang"
    }
    core10_ml_bugs = {
        row["unit"]
        for line in core10_lines
        if line.strip()
        for row in (json.loads(line),)
        if row.get("stratum") == "multilang" and row.get("language") in LANGS
    }
    assert len(su_o_bugs) == 100, f"expected 100 su-units O bugs, got {len(su_o_bugs)}"
    assert len(core10_ml_bugs) == 60, f"expected 60 core10 multilang bugs, got {len(core10_ml_bugs)}"
    assert su_o_bugs.isdisjoint(core10_ml_bugs), "unexpected overlap between su-units and core10"
    oracle_kept = su_o_bugs | core10_ml_bugs

    o_by_id = {u["id"]: u for u in o_frame["units"]}
    eligible = [
        o_by_id[uid]
        for uid in sorted(oracle_kept)
        if uid in o_by_id
        and o_by_id[uid].get("entry") == "bug"
        and o_by_id[uid].get("language") in LANGS
        and uid not in forbidden
    ]
    eligible_by_id = {u["id"]: u for u in eligible}

    repo_counts: Counter[str] = Counter()
    selected_ids: set[str] = set()
    pilot: list[str] = []
    for pid in PILOT_IDS:
        if pid not in su_o_bugs or pid not in eligible_by_id:
            sys.exit(f"pilot {pid} is not an eligible su-units.json O-frame bug")
        repo_slug = eligible_by_id[pid]["repo"].lower()
        repo_counts[repo_slug] += 1
        selected_ids.add(pid)
        pilot.append(pid)

    # Select run tasks per language, preferring su-units.json O-frame bugs first, then core10-h124
    # MultiLang bugs, deterministic within each tier under <=3 tasks/repo.
    by_lang: dict[str, list[dict]] = {}
    for lang in LANGS:
        need = RUN_QUOTA[lang]
        cands = [u for u in eligible if u["language"] == lang and u["id"] not in selected_ids]
        cands.sort(key=lambda u: (0 if u["id"] in su_o_bugs else 1, rank_key(f"draw:{lang}", u["id"]), u["id"]))
        picked: list[dict] = []
        for u in cands:
            repo_slug = u["repo"].lower()
            if repo_counts[repo_slug] >= MAX_PER_REPO:
                continue
            repo_counts[repo_slug] += 1
            picked.append(u)
            selected_ids.add(u["id"])
            if len(picked) == need:
                break
        if len(picked) != need:
            sys.exit(f"language {lang}: only {len(picked)} eligible tasks under <={MAX_PER_REPO}/repo, need {need}")
        # Deterministic shuffle across su-units + core10 before slicing into half-parts so both sources
        # distribute evenly across all 3 parts and the 60-task half-N interim look.
        picked.sort(key=lambda u: (rank_key(f"part:{lang}", u["id"]), u["id"]))
        by_lang[lang] = picked

    offsets = {lang: 0 for lang in LANGS}
    run: list[str] = []
    strata: dict[str, str] = {}
    for hp_idx, quota in enumerate(HALF_PART_QUOTA):
        chunk: list[dict] = []
        for lang in LANGS:
            take = quota[lang]
            start = offsets[lang]
            chunk.extend(by_lang[lang][start:start + take])
            offsets[lang] = start + take
        assert len(chunk) == 20
        chunk.sort(key=lambda u: (rank_key(f"order:hp{hp_idx}", u["id"]), u["id"]))
        for u in chunk:
            run.append(u["id"])
            strata[u["id"]] = u["language"]

    # Self-checks before output
    assert len(run) == 120 and len(set(run)) == 120
    assert len(pilot) == 3 and len(set(pilot)) == 3
    assert len({eligible_by_id[p]["language"] for p in pilot}) == 3
    assert set(run).isdisjoint(pilot)
    assert set(run).isdisjoint(forbidden) and set(pilot).isdisjoint(forbidden)
    assert set(run).issubset(oracle_kept) and set(pilot).issubset(su_o_bugs)
    assert max(repo_counts.values()) <= MAX_PER_REPO
    for lang, want in RUN_QUOTA.items():
        assert offsets[lang] == want
    for part_idx in range(3):
        part_langs = Counter(strata[t] for t in run[part_idx * 40:(part_idx + 1) * 40])
        assert part_langs["c"] + part_langs["cpp"] == 2
        for lang in ("rust", "js", "ts", "java", "csharp", "go"):
            assert part_langs[lang] == RUN_QUOTA[lang] // 3
    look_langs = Counter(strata[t] for t in run[:60])
    assert look_langs["c"] == 1 and look_langs["cpp"] == 2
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
