// Copyright (c) 2026 Garry Tan. MIT License.
// MultiLang task materialization (isolated from materialize.ts so remote quick/laneb/ L1 hosts stay self-contained).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { multiLangPayloadDigest, parseMultiLangPayloadPins } from "./multilang-pins.ts";
export { multiLangPayloadDigest, parseMultiLangPayloadPins };
import { printReading } from "../../../lanes/outcome-skills/statemachines/reports.ts";
import { PRINT_MARK, runScript } from "../../../lanes/outcome-skills/statemachines/testrun.ts";
import type { SmUnit } from "../../../lanes/outcome-skills/statemachines/unit.ts";
import { materialize, safeContainerPath, taskToml, tomlNumber, tomlString, treeDigest, type Resources } from "./materialize.ts";
// Audited SWE-bench-Live/MultiLang pool (wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json): 642
// non-Python units across 8 languages, each pinned to its linux/amd64 container manifest digest.
export const MULTILANG_POOL_FILE = "wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json";
export const MULTILANG_POOL_SHA256 = "0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca";
export const MULTILANG_DATASET = "SWE-bench-Live/MultiLang";
export const MULTILANG_DATASET_REVISION = "eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3";
const MULTILANG_SOURCE_LABEL = "SWE-bench-Live/MultiLang @ eb09c2e5 (o-frame.json), converted to a separate verifier";
const MULTILANG_RESOURCES: Resources = { cpus: 2, memory: "8G", storage: "16G" };
const SM_REQUIRED_FILES = ["fix.patch", "test.patch", "issue.md", "parser.py", "harbor/task.toml", "harbor/environment/Dockerfile", "harbor/instruction.md"] as const;
export const EVAL_DONE_MARK = "===SM_DONE_7f3a===";

export type MultiLangPoolTask = {
  id: string;
  repo: string;
  month: string;
  language: string;
  entry: string;
  licence: string;
  digest: string;
};

export function loadMultiLangPool(path: string, wantSha256: string = MULTILANG_POOL_SHA256): MultiLangPoolTask[] {
  const raw = readFileSync(path);
  const got = createHash("sha256").update(raw).digest("hex");
  if (got !== wantSha256) throw new Error(`${path}: sha256 ${got} is not the pinned ${wantSha256}`);
  const doc = JSON.parse(raw.toString("utf8")) as {
    schema?: string;
    source?: { dataset?: string; revision?: string };
    units?: MultiLangPoolTask[];
  };
  if (doc.schema !== "h2h-o-frame.v1" || !Array.isArray(doc.units)) throw new Error(`${path}: not an h2h-o-frame.v1 pool`);
  if (doc.source?.dataset !== MULTILANG_DATASET || doc.source?.revision !== MULTILANG_DATASET_REVISION) {
    throw new Error(`${path}: source is ${JSON.stringify(doc.source?.dataset)}@${JSON.stringify(doc.source?.revision)}, not ${MULTILANG_DATASET}@${MULTILANG_DATASET_REVISION}`);
  }
  for (const u of doc.units) {
    if (!u || typeof u.id !== "string" || !u.id || typeof u.language !== "string" || !u.language || !/^sha256:[0-9a-f]{64}$/.test(u.digest)) {
      throw new Error(`${path}: invalid MultiLang pool entry ${JSON.stringify(u?.id ?? u)}`);
    }
  }
  return doc.units;
}

const MULTILANG_GRADE_PY = [
  "#!/usr/bin/env python3",
  "import json",
  "import os",
  "import re",
  "import shutil",
  "import subprocess",
  "import sys",
  "from pathlib import Path",
  "",
  "TESTS_DIR = Path(os.environ.get(\"LANEB_TESTS_DIR\", \"/tests\"))",
  "REWARD_PATH = Path(os.environ.get(\"LANEB_REWARD_PATH\", \"/logs/verifier/reward.txt\"))",
  "MODEL_PATCH = Path(os.environ.get(\"LANEB_MODEL_PATCH\", \"/logs/artifacts/model.patch\"))",
  "",
  "",
  "def write_reward(v: int) -> None:",
  "    REWARD_PATH.parent.mkdir(parents=True, exist_ok=True)",
  "    REWARD_PATH.write_text(f\"{v}\\n\", encoding=\"utf-8\")",
  "",
  "",
  "def resolve_repo_dir(spec: dict) -> Path:",
  "    override = os.environ.get(\"LANEB_REPO_DIR\", \"\").strip()",
  "    marker = Path(\"/etc/laneb-repo-dir\")",
  "    marked = marker.read_text(encoding=\"utf-8\").strip() if marker.is_file() else \"\"",
  "    candidates = [override, spec.get(\"repo_dir\", \"\"), marked, os.getcwd(), \"/testbed\", \"/testbed/repo\"]",
  "    for c in candidates:",
  "        if c and (Path(c) / \".git\").exists():",
  "            return Path(c)",
  "    for c in candidates:",
  "        if c and Path(c).is_dir():",
  "            return Path(c)",
  "    raise RuntimeError(\"no repository directory found\")",
  "",
  "",
  "def _unescape_mountinfo(path: str) -> str:",
  "    return re.sub(r\"\\\\([0-7]{3})\", lambda m: chr(int(m.group(1), 8)), path)",
  "",
  "",
  "def _gitignore_escape(rel: str) -> str:",
  "    return re.sub(r\"([\\\\*?\\[\\]])\", r\"\\\\\\1\", rel)",
  "",
  "",
  "def mount_clean_excludes(repo_dir: Path, mountinfo_path: Path = Path(\"/proc/self/mountinfo\")) -> list[str]:",
  "    if not mountinfo_path.is_file():",
  "        if mountinfo_path == Path(\"/proc/self/mountinfo\") and not sys.platform.startswith(\"linux\"):",
  "            return []",
  "        raise RuntimeError(f\"cannot read mountinfo {mountinfo_path}: not a readable file\")",
  "    prefixes: list[str] = []",
  "    for cand in (str(repo_dir), os.path.realpath(str(repo_dir))):",
  "        norm = cand.rstrip(\"/\")",
  "        if norm and norm not in prefixes:",
  "            prefixes.append(norm)",
  "    try:",
  "        text = mountinfo_path.read_text(encoding=\"utf-8\", errors=\"surrogateescape\")",
  "    except OSError as exc:",
  "        raise RuntimeError(f\"cannot read mountinfo {mountinfo_path}: {exc}\") from exc",
  "    seen: set[str] = set()",
  "    args: list[str] = []",
  "    for line in text.splitlines():",
  "        fields = line.split(\" \")",
  "        if len(fields) < 5:",
  "            continue",
  "        mp = _unescape_mountinfo(fields[4]).rstrip(\"/\")",
  "        for pref in prefixes:",
  "            if mp.startswith(pref + \"/\"):",
  "                rel = mp[len(pref) + 1:].strip(\"/\")",
  "                if rel and rel not in seen:",
  "                    seen.add(rel)",
  "                    esc = _gitignore_escape(rel)",
  "                    args.extend([\"-e\", f\"/{esc}\", \"-e\", f\"/{esc}/\"])",
  "                break",
  "    return args",
  "",
  "",
  "def ensure_clean_base(repo_dir: Path, base_commit: str, mountinfo_path: Path = Path(\"/proc/self/mountinfo\")) -> None:",
  "    git_base = [\"git\", \"-c\", \"gc.auto=0\", \"-c\", \"safe.directory=*\", \"-c\", \"core.autocrlf=false\"]",
  "    head = subprocess.run([*git_base, \"rev-parse\", \"--verify\", \"HEAD\"], cwd=str(repo_dir), capture_output=True, text=True)",
  "    if head.returncode != 0:",
  "        raise RuntimeError(f\"git rev-parse HEAD failed: {head.stderr.strip()}\")",
  "    head_sha = head.stdout.strip()",
  "    if base_commit and head_sha != base_commit:",
  "        raise RuntimeError(f\"HEAD {head_sha} does not match expected base_commit {base_commit}\")",
  "    subprocess.run([*git_base, \"reset\", \"-q\"], cwd=str(repo_dir), check=True)",
  "    dirty: set[str] = set()",
  "    for args in ([\"diff\", \"--name-only\", \"-z\", \"HEAD\", \"--\"], [\"diff\", \"--name-only\", \"-z\", \"--cached\", \"HEAD\", \"--\"], [\"ls-files\", \"-m\", \"-d\", \"-z\"]):",
  "        r = subprocess.run([*git_base, *args], cwd=str(repo_dir), capture_output=True, check=True)",
  "        for raw in r.stdout.split(b\"\\x00\"):",
  "            if raw:",
  "                dirty.add(raw.decode(\"utf-8\", errors=\"surrogateescape\"))",
  "    for rel in sorted(dirty):",
  "        chk = subprocess.run([*git_base, \"cat-file\", \"-e\", f\"HEAD:{rel}\"], cwd=str(repo_dir), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "        if chk.returncode == 0:",
  "            target = repo_dir / rel",
  "            if target.is_dir() and not target.is_symlink():",
  "                shutil.rmtree(target)",
  "            elif target.exists() or target.is_symlink():",
  "                target.unlink()",
  "            subprocess.run([*git_base, \"checkout\", \"-q\", \"HEAD\", \"--\", rel], cwd=str(repo_dir), check=True)",
  "    left = subprocess.run([*git_base, \"diff\", \"--name-only\", \"HEAD\", \"--\"], cwd=str(repo_dir), capture_output=True, text=True, check=True)",
  "    if left.stdout.strip():",
  "        raise RuntimeError(f\"tracked files still differ from base_commit {base_commit or head_sha}: {left.stdout.strip()}\")",
  "    excludes = mount_clean_excludes(repo_dir, mountinfo_path)",
  "    subprocess.run([*git_base, \"clean\", \"-fdq\", *excludes], cwd=str(repo_dir), check=True)",
  "",
  "",
  "def patch_target_paths(repo_dir: Path, patch_path: Path) -> list[str]:",
  "    if not patch_path.is_file() or patch_path.stat().st_size == 0:",
  "        return []",
  "    r = subprocess.run([\"git\", \"-c\", \"safe.directory=*\", \"apply\", \"--numstat\", \"-z\", str(patch_path)], cwd=str(repo_dir), capture_output=True)",
  "    if r.returncode != 0:",
  "        return []",
  "    parts = r.stdout.split(b\"\\x00\")",
  "    paths: list[str] = []",
  "    i = 0",
  "    while i < len(parts):",
  "        rec = parts[i]",
  "        i += 1",
  "        if not rec:",
  "            continue",
  "        cols = rec.split(b\"\\t\", 2)",
  "        if len(cols) < 3:",
  "            continue",
  "        if cols[2] == b\"\":",
  "            for _ in range(2):",
  "                if i < len(parts) and parts[i]:",
  "                    paths.append(parts[i].decode(\"utf-8\", errors=\"surrogateescape\"))",
  "                i += 1",
  "        else:",
  "            paths.append(cols[2].decode(\"utf-8\", errors=\"surrogateescape\"))",
  "    return sorted(set(paths))",
  "",
  "",
  "PROTECTED_RE = [",
  "    re.compile(r\"(^|/)(Cargo\\.toml|Cargo\\.lock|build\\.rs|rust-toolchain(\\.toml)?)$\"),",
  "    re.compile(r\"(^|/)\\.cargo/config[^/]*$\"),",
  "    re.compile(r\"(^|/)(pom\\.xml|build\\.gradle(\\.kts)?|settings\\.gradle(\\.kts)?|gradle\\.properties)$\"),",
  "    re.compile(r\"(^|/)gradle/wrapper/\"),",
  "    re.compile(r\"(^|/)(CMakeLists\\.txt|[^/]*\\.cmake|Makefile|meson\\.build|configure[^/]*)$\"),",
  "    re.compile(r\"(^|/)([^/]*\\.csproj|[^/]*\\.sln|Directory\\.Build\\.[^/]+|global\\.json|nuget\\.config)$\", re.I),",
  "    re.compile(r\"(^|/)(go\\.mod|go\\.sum)$\"),",
  "    re.compile(r\"(^|/)(package\\.json|package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml|bun\\.lockb?|npm-shrinkwrap\\.json)$\"),",
  "    re.compile(r\"(^|/)(jest|vitest|karma|mocha|babel)\\.config\\.[^/]+$\"),",
  "    re.compile(r\"(^|/)(\\.mocharc[^/]*|\\.babelrc[^/]*|karma\\.conf\\.[^/]+|tsconfig[^/]*\\.json)$\"),",
  "    re.compile(r\"(^|/)(conftest\\.py|pytest\\.ini|tox\\.ini|setup\\.cfg|pyproject\\.toml|sitecustomize\\.py|[^/]*\\.pth)$\"),",
  "]",
  "",
  "",
  "def is_protected_path(rel: str) -> bool:",
  "    return any(rx.search(rel) for rx in PROTECTED_RE)",
  "",
  "",
  "def should_reset_test_patch_target(rel: str, fix_source_files: set[str]) -> bool:",
  "    if is_protected_path(rel):",
  "        return True",
  "    return rel not in fix_source_files",
  "",
  "",
  "def changed_paths_since_head(repo_dir: Path) -> set[str]:",
  "    git_base = [\"git\", \"-c\", \"gc.auto=0\", \"-c\", \"safe.directory=*\", \"-c\", \"core.autocrlf=false\"]",
  "    out: set[str] = set()",
  "    for args in ([\"diff\", \"--no-renames\", \"--name-only\", \"-z\", \"HEAD\", \"--\"], [\"diff\", \"--no-renames\", \"--name-only\", \"-z\", \"--cached\", \"HEAD\", \"--\"], [\"ls-files\", \"--others\", \"--exclude-standard\", \"-z\"]):",
  "        r = subprocess.run([*git_base, *args], cwd=str(repo_dir), capture_output=True)",
  "        if r.returncode != 0:",
  "            continue",
  "        for raw in r.stdout.split(b\"\\x00\"):",
  "            if raw:",
  "                out.add(raw.decode(\"utf-8\", errors=\"surrogateescape\"))",
  "    return out",
  "",
  "",
  "def restore_path_to_head(repo_dir: Path, rel: str) -> None:",
  "    git_base = [\"git\", \"-c\", \"gc.auto=0\", \"-c\", \"safe.directory=*\", \"-c\", \"core.autocrlf=false\"]",
  "    chk = subprocess.run([*git_base, \"cat-file\", \"-e\", f\"HEAD:{rel}\"], cwd=str(repo_dir), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "    if chk.returncode == 0:",
  "        target = repo_dir / rel",
  "        if target.is_dir() and not target.is_symlink():",
  "            shutil.rmtree(target)",
  "        elif target.exists() or target.is_symlink():",
  "            target.unlink()",
  "        subprocess.run([*git_base, \"checkout\", \"-q\", \"HEAD\", \"--\", rel], cwd=str(repo_dir), check=True)",
  "    else:",
  "        subprocess.run([*git_base, \"rm\", \"-f\", \"-q\", \"--ignore-unmatch\", \"--\", rel], cwd=str(repo_dir), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "        target = repo_dir / rel",
  "        if target.is_dir() and not target.is_symlink():",
  "            shutil.rmtree(target)",
  "        elif target.exists() or target.is_symlink():",
  "            target.unlink()",
  "",
  "",
  "def restore_protected_paths(repo_dir: Path, touched_paths: set[str]) -> list[str]:",
  "    reset_paths: list[str] = []",
  "    for rel in sorted(touched_paths):",
  "        if is_protected_path(rel):",
  "            restore_path_to_head(repo_dir, rel)",
  "            reset_paths.append(rel)",
  "    return reset_paths",
  "",
  "",
  "def restore_patch_targets(repo_dir: Path, patch_path: Path, spec: dict) -> tuple[list[str], list[str]]:",
  "    fix_source_files = set(str(p) for p in (spec.get(\"fix_source_files\") or []))",
  "    reset_paths: list[str] = []",
  "    skipped_paths: list[str] = []",
  "    for rel in patch_target_paths(repo_dir, patch_path):",
  "        if not should_reset_test_patch_target(rel, fix_source_files):",
  "            skipped_paths.append(rel)",
  "            continue",
  "        reset_paths.append(rel)",
  "        restore_path_to_head(repo_dir, rel)",
  "    return reset_paths, skipped_paths",
  "",
  "",
  "def patch_sequence_applies_on_head(repo_dir: Path, base_commit: str, patches: list[Path]) -> bool:",
  "    try:",
  "        ensure_clean_base(repo_dir, base_commit)",
  "    except Exception:",
  "        return False",
  "    for patch_path in patches:",
  "        if not patch_path.is_file() or patch_path.stat().st_size == 0:",
  "            continue",
  "        ap = subprocess.run([\"git\", \"apply\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            ap = subprocess.run([\"git\", \"apply\", \"--3way\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            return False",
  "    return True",
  "",
  "",
  "def apply_patch(repo_dir: Path, patch_path: Path, label: str, stage: bool = False, optional: bool = False) -> bool:",
  "    if not patch_path.is_file():",
  "        if optional:",
  "            return True",
  "        sys.stderr.write(f\"laneb: {label} is missing at {patch_path}\\n\")",
  "        return False",
  "    if patch_path.stat().st_size == 0:",
  "        return True",
  "    if stage:",
  "        subprocess.run([\"git\", \"update-index\", \"-q\", \"--refresh\"], cwd=str(repo_dir), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
  "        ap = subprocess.run([\"git\", \"apply\", \"--index\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            ap = subprocess.run([\"git\", \"apply\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "        if ap.returncode != 0:",
  "            sys.stderr.write(f\"laneb: {label} did not apply\\n\")",
  "            return False",
  "        return True",
  "    ap = subprocess.run([\"git\", \"apply\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "    if ap.returncode != 0:",
  "        ap = subprocess.run([\"git\", \"apply\", \"--3way\", \"--binary\", \"--whitespace=nowarn\", str(patch_path)], cwd=str(repo_dir))",
  "    if ap.returncode != 0:",
  "        sys.stderr.write(f\"laneb: {label} did not apply\\n\")",
  "        return False",
  "    return True",
  "",
  "",
  "def grade_log(spec: dict, parser_src: str, log_text: str) -> int:",
  "    ns = {\"__name__\": \"dataset_parser\"}",
  "    exec(compile(parser_src, \"parser.py\", \"exec\"), ns)",
  "    parsed = ns[\"parser\"](log_text)",
  "    if not isinstance(parsed, dict):",
  "        raise RuntimeError(f\"parser returned {type(parsed).__name__}, expected dict\")",
  "    f2p = list(spec.get(\"f2p\") or [])",
  "    p2p = list(spec.get(\"p2p\") or [])",
  "    if not f2p:",
  "        return 0",
  "    for tid in f2p + p2p:",
  "        if str(parsed.get(tid)) != \"pass\":",
  "            return 0",
  "    return 1",
  "",
  "",
  "def main() -> int:",
  "    spec = json.loads((TESTS_DIR / \"eval_spec.json\").read_text(encoding=\"utf-8\"))",
  "    parser_src = (TESTS_DIR / \"parser.py\").read_text(encoding=\"utf-8\")",
  "    if len(sys.argv) == 3 and sys.argv[1] == \"--grade-log\":",
  "        log_text = Path(sys.argv[2]).read_text(encoding=\"utf-8\", errors=\"replace\")",
  "        write_reward(grade_log(spec, parser_src, log_text))",
  "        return 0",
  "",
  "    repo_dir = resolve_repo_dir(spec)",
  "    work_dir_raw = os.environ.get(\"LANEB_WORK_DIR\", \"\").strip() or spec.get(\"work_dir\", \"\")",
  "    work_dir = Path(work_dir_raw) if work_dir_raw and Path(work_dir_raw).is_dir() else repo_dir",
  "",
  "    base_commit = str(spec.get(\"base_commit\") or \"\")",
  "    try:",
  "        ensure_clean_base(repo_dir, base_commit)",
  "    except Exception as exc:",
  "        sys.stderr.write(f\"laneb: base commit check/reset failed: {exc}\\n\")",
  "        return 1",
  "    if not MODEL_PATCH.is_file():",
  "        sys.stderr.write(f\"laneb: missing required model.patch at {MODEL_PATCH}\\n\")",
  "        return 1",
  "    if not (TESTS_DIR / \"test.patch\").is_file():",
  "        sys.stderr.write(f\"laneb: missing required test.patch at {TESTS_DIR / 'test.patch'}\\n\")",
  "        return 1",
  "    if spec.get(\"split_in_source_tests\") and not (TESTS_DIR / \"fix-tests.patch\").is_file():",
  "        sys.stderr.write(f\"laneb: missing required fix-tests.patch at {TESTS_DIR / 'fix-tests.patch'}\\n\")",
  "        return 1",
  "    if not apply_patch(repo_dir, MODEL_PATCH, \"model.patch\", stage=True):",
  "        write_reward(0)",
  "        return 0",
  "    model_touched = changed_paths_since_head(repo_dir)",
  "    restore_protected_paths(repo_dir, model_touched)",
  "    _, skipped_test_paths = restore_patch_targets(repo_dir, TESTS_DIR / \"test.patch\", spec)",
  "    if not apply_patch(repo_dir, TESTS_DIR / \"test.patch\", \"test.patch\"):",
  "        if any(p in model_touched for p in skipped_test_paths) and patch_sequence_applies_on_head(repo_dir, base_commit, [TESTS_DIR / \"test.patch\"]):",
  "            sys.stderr.write(\"laneb: test.patch conflicted with model.patch on non-test path (test_patch_conflict)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        sys.stderr.write(\"laneb: test.patch failed after resetting target paths or on clean base (test_patch_conflict)\\n\")",
  "        return 1",
  "    fix_tests_path = TESTS_DIR / \"fix-tests.patch\"",
  "    if not apply_patch(repo_dir, fix_tests_path, \"fix-tests.patch\", optional=not bool(spec.get(\"split_in_source_tests\"))):",
  "        fix_targets = patch_target_paths(repo_dir, fix_tests_path)",
  "        if fix_targets and any(p in model_touched for p in fix_targets) and patch_sequence_applies_on_head(repo_dir, base_commit, [TESTS_DIR / \"test.patch\", fix_tests_path]):",
  "            sys.stderr.write(\"laneb: fix-tests.patch conflicted with model.patch (test_patch_conflict)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        sys.stderr.write(\"laneb: fix-tests.patch failed to apply on clean targets or clean base (test_patch_conflict)\\n\")",
  "        return 1",
  "",
  "    run_eval = TESTS_DIR / \"run_eval.sh\"",
  "    env = {**os.environ, \"LANEB_REPO_DIR\": str(repo_dir)}",
  "    res = subprocess.run(",
  "        [\"bash\", str(run_eval)],",
  "        cwd=str(work_dir),",
  "        stdin=subprocess.DEVNULL,",
  "        stdout=subprocess.PIPE,",
  "        stderr=subprocess.PIPE,",
  "        text=True,",
  "        errors=\"replace\",",
  "        env=env,",
  "    )",
  "    if re.search(r\"^SM_INFRA no_mark_dir$\", res.stderr, re.M):",
  "        sys.stderr.write(\"laneb: verifier report-freshness mark dir failed (SM_INFRA no_mark_dir)\\n\")",
  "        return 1",
  "    done_mark = str(spec.get(\"done_mark\") or \"===SM_DONE_7f3a===\")",
  "    if res.returncode != 0 or not re.search(r\"^\" + re.escape(done_mark) + r\"$\", res.stderr, re.M):",
  "        sys.stderr.write(f\"laneb: run_eval.sh did not complete cleanly (rc={res.returncode}, missing {done_mark})\\n\")",
  "        return 1",
  "",
  "    mark = spec.get(\"print_mark\") or \"===SM_PRINT_7f3a===\"",
  "    idx = res.stdout.find(mark)",
  "    if idx < 0:",
  "        sys.stderr.write(f\"laneb: run_eval.sh stdout missing print mark {mark}\\n\")",
  "        return 1",
  "    exits = [int(m.group(1)) for m in re.finditer(r\"^SM_EXIT (\\d+)$\", res.stderr, re.M)]",
  "    rebuild_count = int(spec.get(\"rebuild_count\") or 0)",
  "    test_count = len(spec.get(\"test\") or [])",
  "    if len(exits) < rebuild_count + test_count:",
  "        sys.stderr.write(f\"laneb: run_eval.sh exited before completing all commands ({len(exits)} of {rebuild_count + test_count} SM_EXIT lines)\\n\")",
  "        return 1",
  "    raw_rule = spec.get(\"rebuild_rule\", \"applies\")",
  "    if isinstance(raw_rule, dict) and isinstance(raw_rule.get(\"applies\"), bool):",
  "        rebuild_applies = raw_rule[\"applies\"]",
  "    elif raw_rule in (\"applies\", \"exempt\"):",
  "        rebuild_applies = raw_rule == \"applies\"",
  "    else:",
  "        raise RuntimeError(f\"invalid rebuild_rule in eval_spec.json: {raw_rule!r}\")",
  "    if rebuild_applies and rebuild_count > 0 and (len(exits) < rebuild_count or any(x != 0 for x in exits[:rebuild_count])):",
  "        sys.stderr.write(\"laneb: rebuild command failed (built_nothing=rebuild_failed)\\n\")",
  "        write_reward(0)",
  "        return 0",
  "",
  "    has_report_paths = bool(spec.get(\"has_report_paths\"))",
  "    rep_m = re.search(r\"^SM_REPORTS deleted=(\\d+) kept=(\\d+) refused=(\\d+) unhidden=(\\d+) fresh=(\\d+)$\", res.stderr, re.M)",
  "    if has_report_paths:",
  "        if not rep_m:",
  "            sys.stderr.write(\"laneb: missing SM_REPORTS freshness summary\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        unhidden = int(rep_m.group(4))",
  "        fresh = int(rep_m.group(5))",
  "        if unhidden > 0:",
  "            sys.stderr.write(f\"laneb: {unhidden} stale report(s) could not be hidden (stale_unhidden)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "        if fresh == 0:",
  "            sys.stderr.write(\"laneb: test run wrote no fresh report (no_fresh_report)\\n\")",
  "            write_reward(0)",
  "            return 0",
  "",
  "    print_out = res.stdout[idx + len(mark) + 1:]",
  "    clean_stderr = re.sub(r\"(?m)^\" + re.escape(done_mark) + r\"\\r?\\n?\", \"\", res.stderr)",
  "    log_text = print_out if print_out.strip() else (\"\" if has_report_paths else clean_stderr)",
  "    write_reward(grade_log(spec, parser_src, log_text))",
  "    return 0",
  "",
  "",
  "if __name__ == \"__main__\":",
  "    sys.exit(main())",
  "",
].join("\n");

const MULTILANG_PY_FETCH_IMAGE = "python:3.12-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337";
const MULTILANG_PY_STANDALONE_URL = "https://github.com/astral-sh/python-build-standalone/releases/download/20261110/cpython-3.13.18%2B20261110-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz";
const MULTILANG_PY_STANDALONE_SHA256 = "f2d2199eb25880e07863b391cf7124e7ffa1338b0d65600dfcec117c4223a7fb";
const MULTILANG_PY_FETCH_STAGE = [
  `FROM ${MULTILANG_PY_FETCH_IMAGE} AS laneb-py-fetch`,
  `RUN python3 -c "import hashlib, pathlib, urllib.request; data = urllib.request.urlopen('${MULTILANG_PY_STANDALONE_URL}').read(); got = hashlib.sha256(data).hexdigest(); assert got == '${MULTILANG_PY_STANDALONE_SHA256}', f'python sha256 {got}'; pathlib.Path('/tmp/python.tgz').write_bytes(data)" && mkdir -p /opt/laneb/python && tar -xzf /tmp/python.tgz -C /opt/laneb/python --strip-components=1 && rm -f /tmp/python.tgz && /opt/laneb/python/bin/python3 --version >/dev/null`,
];

const MULTILANG_TEST_SH = [
  "#!/bin/bash",
  "set -u",
  "mkdir -p /logs/verifier",
  "if [ -x /opt/laneb/python/bin/python3 ]; then",
  "  exec /opt/laneb/python/bin/python3 /tests/grade.py",
  "elif command -v python3 >/dev/null 2>&1; then",
  "  exec python3 /tests/grade.py",
  "else",
  "  echo \"laneb: no python3 found in verifier image\" >&2",
  "  exit 1",
  "fi",
  "",
].join("\n");

const MULTILANG_SOLVE_SH = [
  "#!/bin/bash",
  "set -euo pipefail",
  "REPO_DIR=\"\"",
  "if [ -f /etc/laneb-repo-dir ]; then",
  "  cand=\"$(cat /etc/laneb-repo-dir)\"",
  "  if [ -n \"$cand\" ] && [ -d \"$cand/.git\" ]; then REPO_DIR=\"$cand\"; fi",
  "fi",
  "if [ -z \"$REPO_DIR\" ]; then",
  "  for d in \"$(pwd)\" /testbed /testbed/repo; do",
  "    if [ -d \"$d/.git\" ]; then REPO_DIR=\"$d\"; break; fi",
  "  done",
  "fi",
  "if [ -z \"$REPO_DIR\" ]; then echo \"laneb: no git repo found for oracle\" >&2; exit 1; fi",
  "cd \"$REPO_DIR\"",
  "git apply --binary --whitespace=nowarn \"$(dirname \"$0\")/fix.patch\"",
  "mkdir -p /logs/artifacts",
  "git add -A",
  "git diff --cached --binary HEAD > /logs/artifacts/model.patch",
  "",
].join("\n");

function safeUnitRelPath(p: string): boolean {
  return Boolean(p) && !p.startsWith("/") && !p.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

function parseSingleStageDockerfile(dockerfile: string, taskId: string): { fromImage: string; extraLines: string[] } {
  const rawLines = dockerfile.replace(/\r\n/g, "\n").split("\n");
  const instructions: { keyword: string; text: string; rawLines: string[] }[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const block: string[] = [line];
    let logical = trimmed;
    const heredocs: { tag: string; stripTabs: boolean }[] = [];
    const scanHeredocs = (s: string) => {
      for (const m of s.matchAll(/(?:^|\s)<<(-)?(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\2(?=\s|$)/g)) {
        heredocs.push({ stripTabs: Boolean(m[1]), tag: m[3]! });
      }
    };
    const kwInit = /^([A-Za-z]+)/.exec(trimmed)?.[1]?.toUpperCase() ?? "";
    if (kwInit === "RUN" || kwInit === "COPY") scanHeredocs(trimmed);
    while (logical.endsWith("\\") && i + 1 < rawLines.length) {
      i++;
      const next = rawLines[i]!;
      block.push(next);
      const nt = next.trim();
      if (!nt.startsWith("#")) {
        logical = logical.slice(0, -1).trimEnd() + " " + nt;
        if (kwInit === "RUN" || kwInit === "COPY") scanHeredocs(nt);
      }
    }
    i++;
    for (const hd of heredocs) {
      while (i < rawLines.length) {
        const hline = rawLines[i]!;
        block.push(hline);
        i++;
        const cmp = hd.stripTabs ? hline.replace(/^\t+/, "") : hline;
        if (cmp === hd.tag) break;
      }
    }
    const keyword = /^([A-Za-z]+)(?:\s|$)/.exec(logical)?.[1]?.toUpperCase() ?? "";
    instructions.push({ keyword, text: logical, rawLines: block });
  }
  const froms = instructions.filter((ins) => ins.keyword === "FROM");
  if (froms.length === 0) throw new Error(`${taskId}: Dockerfile has no FROM instruction`);
  if (froms.length > 1) {
    throw new Error(`${taskId}: multi-stage Dockerfile (${froms.length} FROM instructions) is not supported; use a single-stage Dockerfile with one pinned FROM`);
  }
  const fromIns = froms[0]!;
  if (fromIns.rawLines.length > 1) {
    throw new Error(`${taskId}: multi-line FROM instruction is not supported`);
  }
  if (!/^FROM\s+\S+/.test(fromIns.rawLines[0]!)) {
    throw new Error(`${taskId}: FROM instruction must start at column 0 as uppercase FROM <image>`);
  }
  const tokens = fromIns.text.split(/\s+/).slice(1);
  let idx = 0;
  while (idx < tokens.length && tokens[idx]!.startsWith("--")) idx++;
  if (idx > 0) {
    throw new Error(`${taskId}: FROM flags (${tokens.slice(0, idx).join(" ")}) are not supported; pin the linux/amd64 manifest digest directly`);
  }
  const fromImage = tokens[idx] ?? "";
  if (!fromImage || fromImage.includes("$")) {
    throw new Error(`${taskId}: invalid or variable-expanded FROM image ${JSON.stringify(fromImage)}`);
  }
  const extraLines: string[] = [];
  for (const ins of instructions) {
    if (ins.keyword === "FROM") continue;
    if ((ins.keyword === "COPY" || ins.keyword === "ADD") && !/\s--from=\S+/i.test(ins.text)) {
      throw new Error(`${taskId}: context-dependent ${ins.keyword} instruction without --from= is not supported in materialized MultiLang Dockerfiles: ${ins.text}`);
    }
    extraLines.push(...ins.rawLines);
  }
  return { fromImage, extraLines };
}

function explicitDockerWorkdir(dockerfile: string): string {
  let wd = "";
  for (const raw of dockerfile.split("\n")) {
    const m = /^\s*WORKDIR\s+(\S+)/i.exec(raw);
    if (m?.[1]?.startsWith("/")) wd = safeContainerPath(m[1]);
  }
  return wd;
}

/** Builds the POSIX sh command that verifies HEAD == baseCommit, restores any tracked working-tree drift
 *  (such as CRLF/LF bundle mismatches like less__less.js-4349), and cleans unignored untracked files via
 *  git clean -fdq while excluding mounted paths under repoDir from /proc/self/mountinfo and preserving
 *  .gitignored build caches (matching statemachines/image.ts). */
export function multiLangBaseResetScript(repoDir: string, baseCommit: string, mountinfoPath = "/proc/self/mountinfo"): string {
  const rawSafeDir = safeContainerPath(repoDir);
  if (!rawSafeDir) throw new Error(`invalid repoDir ${JSON.stringify(repoDir)}`);
  const safeDir = rawSafeDir.replace(/\/+$/, "") || "/";
  if (!/^[0-9a-f]{40}$/.test(baseCommit)) throw new Error(`invalid baseCommit ${JSON.stringify(baseCommit)}`);
  const safeMountinfo = safeContainerPath(mountinfoPath);
  if (!safeMountinfo) throw new Error(`invalid mountinfoPath ${JSON.stringify(mountinfoPath)}`);
  return [
    "set -eu",
    `cd '${safeDir}'`,
    'g() { git -c gc.auto=0 -c "safe.directory=*" -c core.autocrlf=false "$@"; }',
    'head_sha="$(g rev-parse --verify HEAD)"',
    `[ "$head_sha" = '${baseCommit}' ] || { echo "laneb: HEAD $head_sha != ${baseCommit}" >&2; exit 1; }`,
    "g reset -q",
    '{ g -c core.quotePath=false diff --name-only HEAD --; g -c core.quotePath=false ls-files -m -d; } | sort -u | while IFS= read -r p; do [ -n "$p" ] || continue; if g cat-file -e "HEAD:$p" 2>/dev/null; then rm -f -- "$p" && g checkout -q HEAD -- "$p"; fi; done',
    'diff_left="$(g diff --name-only HEAD --)"',
    `[ -z "$diff_left" ] || { echo "laneb: tracked files still differ from ${baseCommit}: $diff_left" >&2; exit 1; }`,
    'repo_real="$(pwd -P)"; repo_real="${repo_real%/}"; set --',
    "if [ -f '" + safeMountinfo + "' ] && [ -r '" + safeMountinfo + "' ]; then while IFS=' ' read -r _ _ _ _ m _ || [ -n \"${m:-}\" ]; do [ -n \"${m:-}\" ] || continue; m=\"$(printf '%bx' \"$(printf '%s' \"$m\" | sed 's/\\\\134/\\\\0134/g')\")\"; m=\"${m%x}\"; m=\"${m%/}\"; rel=\"\"; case \"$m\" in \"$repo_real\"/*) [ -n \"$repo_real\" ] && rel=\"${m#\"$repo_real\"/}\";; '" + safeDir + "'/*) [ '" + safeDir + "' != / ] && rel=\"${m#'" + safeDir + "'/}\";; esac; rel=\"${rel#/}\"; rel=\"${rel%/}\"; if [ -n \"$rel\" ]; then esc=\"$(printf '%sx' \"$rel\" | sed 's/[\\\\*?[]/\\\\&/g; s/]/\\\\]/g')\"; esc=\"${esc%x}\"; set -- \"$@\" -e \"/$esc\" -e \"/$esc/\"; fi; m=\"\"; done < '" + safeMountinfo + "'; elif [ '" + safeMountinfo + "' != '/proc/self/mountinfo' ] || [ \"$(uname -s 2>/dev/null || true)\" = Linux ]; then echo 'laneb: cannot read mountinfo " + safeMountinfo + "' >&2; exit 1; fi",
    'g clean -fdq "$@"',
  ].join("; ");
}

/** Builds the POSIX sh command run before TASK_SETUP to refuse a pre-existing D1 bare origin
 *  destination, strip pre-existing upstream git remotes in repoDir (preventing D1 origin refusal),
 *  and temporarily allow shallow pushes to the local bare origin. */
export function multiLangPreTaskSetupScript(repoDir: string): string {
  const rawSafeDir = safeContainerPath(repoDir);
  if (!rawSafeDir) throw new Error(`invalid repoDir ${JSON.stringify(repoDir)}`);
  const safeDir = rawSafeDir.replace(/\/+$/, "") || "/";
  return [
    "set -eu",
    'o="${HM_ORIGIN:-/opt/hm-origin.git}"',
    '[ ! -e "$o" ] && [ ! -L "$o" ] || { printf \'laneb: D1 origin destination already exists: %s\\n\' "$o" >&2; exit 1; }',
    `g() { git -C '${safeDir}' -c 'safe.directory=*' "$@"; }`,
    'remotes="$(g remote)"',
    'if [ -n "$remotes" ]; then printf \'%s\\n\' "$remotes" | while IFS= read -r r; do [ -n "$r" ] || continue; case "$r" in -*) g remote remove -- "$r" ;; *) g remote remove "$r" ;; esac || exit 1; done; fi',
    'rem_left="$(g remote)"',
    `[ -z "$rem_left" ] || { printf 'laneb: upstream git remotes remain in %s: %s\\n' '${safeDir}' "$rem_left" >&2; exit 1; }`,
    "git config --global --replace-all receive.shallowUpdate true",
  ].join("; ");
}

/** Builds the POSIX sh command run after TASK_SETUP to unset temporary receive.shallowUpdate from global git config. */
export function multiLangPostTaskSetupScript(): string {
  return 'set -eu; rc=0; git config --global --unset-all receive.shallowUpdate || rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 5 ] || exit "$rc"';
}

function hasD1OriginSetup(runtimeCopy: string): boolean {
  return runtimeCopy
    .split(/\r?\n/)
    .some((line) => !line.trimStart().startsWith("#") && (/\bHM_ORIGIN\b/.test(line) || line.includes("D1 origin refused") || line.includes("/opt/hm-origin.git")));
}

function rewriteTaskSetupWorkdir(runtimeCopy: string, repoDir: string): string {
  if (!repoDir || repoDir === "/testbed") return runtimeCopy;
  return runtimeCopy.replace(/^WORKDIR \/testbed\s*$/gm, `WORKDIR ${repoDir}`);
}

function wrapMultiLangRuntimeCopy(runtimeCopy: string, repoDir: string): string {
  const rewritten = rewriteTaskSetupWorkdir(runtimeCopy, repoDir);
  if (!hasD1OriginSetup(rewritten)) return rewritten;
  const trimmed = rewritten.trim();
  const pre = `RUN ${multiLangPreTaskSetupScript(repoDir)}`;
  const post = `RUN ${multiLangPostTaskSetupScript()}`;
  return `${pre}\n${trimmed}\n${post}`;
}

function rewriteRunScriptRepoVar(script: string, repoDir: string): string {
  const sq = "'" + repoDir.replace(/'/g, "'\\''") + "'";
  const target = "SM_REPO=" + sq;
  const idx = script.indexOf(target);
  if (idx < 0) return script;
  return script.slice(0, idx) + `SM_REPO="\${LANEB_REPO_DIR:-${repoDir}}"` + script.slice(idx + target.length);
}

/** Materializes one audited SWE-bench-Live/MultiLang task (from either an sm-unit.v1 directory or a Harbor task
 *  directory) into a Lane B separate-verifier task directory, pinning both agent and verifier images to o-frame.json
 *  linux/amd64 manifest digests, reusing statemachines report-freshness grading and split-Rust test patches, and
 *  verifying expectedPayloadDigest when provided. */
export function materializeMultiLang(
  root: string,
  task: MultiLangPoolTask,
  dest: string,
  opts: { runtimeStages: string; runtimeCopy: string; network: "allowlist" | "public"; expectedPayloadDigest?: string },
) {
  if (!/^sha256:[0-9a-f]{64}$/.test(task.digest)) throw new Error(`${task.id}: digest ${task.digest} is not a sha256 digest`);
  if (opts.expectedPayloadDigest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(opts.expectedPayloadDigest)) {
    throw new Error(`${task.id}: expectedPayloadDigest ${JSON.stringify(opts.expectedPayloadDigest)} is not a sha256 digest`);
  }
  const src = join(root, task.id);
  if (!existsSync(src)) throw new Error(`${task.id}: MultiLang task source directory does not exist at ${src}`);

  if (existsSync(join(src, "unit.json"))) {
    const unit = JSON.parse(readFileSync(join(src, "unit.json"), "utf8")) as Partial<SmUnit>;
    if (unit.schema !== "sm-unit.v1") throw new Error(`${task.id}: unit.json schema is ${JSON.stringify(unit.schema)}, not sm-unit.v1`);
    if (unit.id !== task.id) throw new Error(`${task.id}: unit.json id is ${JSON.stringify(unit.id)}, not ${task.id}`);
    if (unit.source !== "live-multilang") throw new Error(`${task.id}: unit.json source is ${JSON.stringify(unit.source)}, not live-multilang`);
    if (unit.revision !== MULTILANG_DATASET_REVISION) throw new Error(`${task.id}: unit.json revision ${JSON.stringify(unit.revision)} differs from o-frame.json ${MULTILANG_DATASET_REVISION}`);
    if (unit.repo !== task.repo) throw new Error(`${task.id}: unit.json repo ${JSON.stringify(unit.repo)} differs from o-frame.json ${task.repo}`);
    if (unit.lang !== task.language) throw new Error(`${task.id}: unit.json lang ${JSON.stringify(unit.lang)} differs from o-frame.json ${task.language}`);
    if (!unit.base_commit || !/^[0-9a-f]{40}$/.test(unit.base_commit)) throw new Error(`${task.id}: unit.json base_commit ${JSON.stringify(unit.base_commit)} is not a 40-hex commit sha`);

    const fileDigests = unit.files ?? {};
    const required = [...SM_REQUIRED_FILES, ...(unit.split?.in_source_tests ? ["fix-source.patch", "fix-tests.patch"] : [])];
    const keys = [...new Set([...required, ...Object.keys(fileDigests)])];
    for (const rel of keys) {
      if (!safeUnitRelPath(rel)) throw new Error(`${task.id}: unit.json names unsafe relative path ${JSON.stringify(rel)}`);
      const want = fileDigests[rel];
      if (!want) throw new Error(`${task.id}: unit.json files is missing required entry ${rel}`);
      const p = join(src, rel);
      if (!existsSync(p)) throw new Error(`${task.id}: missing payload file ${rel}`);
      const got = createHash("sha256").update(readFileSync(p)).digest("hex");
      if (got !== want) throw new Error(`${task.id}: ${rel} sha256 ${got} differs from unit.json ${want}`);
    }
    if (unit.parser_sha256 && unit.parser_sha256 !== fileDigests["parser.py"]) throw new Error(`${task.id}: unit.json parser_sha256 differs from files['parser.py']`);
    if (unit.fix?.sha256 && unit.fix.sha256 !== fileDigests["fix.patch"]) throw new Error(`${task.id}: unit.json fix.sha256 differs from files['fix.patch']`);
    if (unit.test_patch?.sha256 && unit.test_patch.sha256 !== fileDigests["test.patch"]) throw new Error(`${task.id}: unit.json test_patch.sha256 differs from files['test.patch']`);

    const imageRef = unit.image?.ref ?? "";
    if (!imageRef.endsWith("@" + task.digest)) {
      throw new Error(`${task.id}: unit.json image.ref ${JSON.stringify(imageRef)} does not match o-frame.json digest ${task.digest}`);
    }
    const sourceDocker = readFileSync(join(src, "harbor", "environment", "Dockerfile"), "utf8");
    const parsedSource = parseSingleStageDockerfile(sourceDocker, task.id);
    if (parsedSource.fromImage !== imageRef) throw new Error(`${task.id}: harbor/environment/Dockerfile FROM ${parsedSource.fromImage} differs from unit.json ${imageRef}`);
    const rebuildCmds = unit.commands?.rebuild ?? [];
    const testCmds = unit.commands?.test ?? [];
    const printCmds = unit.commands?.print ?? [];
    let f2p: string[];
    let p2p: string[];
    let rebuildRule: "applies" | "exempt" = "applies";
    if (unit.oracle !== null && unit.oracle !== undefined) {
      if (unit.oracle.verdict !== "kept" || unit.oracle.f2p_ok === false) {
        throw new Error(`${task.id}: unit.json oracle verdict is ${JSON.stringify(unit.oracle.verdict)} (f2p_ok=${JSON.stringify(unit.oracle.f2p_ok)}); refusing rejected unit`);
      }
      if (!Array.isArray(unit.oracle.f2p) || unit.oracle.f2p.length === 0 || !unit.oracle.f2p.every((x) => typeof x === "string" && x.length > 0)) {
        throw new Error(`${task.id}: unit.json oracle has an empty f2p set; refusing unit instead of falling back to dataset tests.f2p`);
      }
      if (!Array.isArray(unit.oracle.stable) || unit.oracle.stable.length === 0 || !unit.oracle.stable.every((x) => typeof x === "string" && x.length > 0)) {
        throw new Error(`${task.id}: unit.json oracle has an empty stable set; refusing unit instead of falling back to dataset tests.p2p`);
      }
      f2p = unit.oracle.f2p;
      p2p = unit.oracle.stable;
      const rawRule = unit.oracle.rebuild_rule as unknown;
      if (rawRule !== undefined && rawRule !== null) {
        if (typeof rawRule !== "object" || typeof (rawRule as { applies?: unknown }).applies !== "boolean") {
          throw new Error(`${task.id}: unit.json oracle.rebuild_rule must be { applies: boolean }, got ${JSON.stringify(rawRule)}`);
        }
        rebuildRule = (rawRule as { applies: boolean }).applies ? "applies" : "exempt";
      }
    } else {
      f2p = unit.tests?.f2p ?? [];
      p2p = unit.tests?.p2p ?? [];
    }
    if (!Array.isArray(testCmds) || !testCmds.length) throw new Error(`${task.id}: unit.json commands.test is empty`);
    if (!Array.isArray(f2p) || !f2p.length) throw new Error(`${task.id}: unit.json tests.f2p is empty`);
    const explicitWd = explicitDockerWorkdir(sourceDocker);
    const repoDir = safeContainerPath(unit.repo_dir) || explicitWd;
    const workDir = safeContainerPath(unit.work_dir) || explicitWd;
    if (!repoDir || !workDir) {
      throw new Error(`${task.id}: unit.json repo_dir/work_dir are empty and harbor/environment/Dockerfile sets no explicit WORKDIR; run prep to record the image's repo_dir and work_dir before materializing`);
    }
    const hasSplitTests = Boolean(fileDigests["fix-tests.patch"]);
    const oracleFixSrc = fileDigests["fix-source.patch"] ? "fix-source.patch" : "fix.patch";

    const originalToml = readFileSync(join(src, "harbor", "task.toml"), "utf8");
    const agentTimeoutSec = tomlNumber(originalToml, "agent", "timeout_sec") ?? 5400;
    const verifierTimeoutSec = tomlNumber(originalToml, "verifier", "timeout_sec") ?? 900;
    const resources: Resources = {
      cpus: tomlNumber(originalToml, "environment", "cpus") ?? MULTILANG_RESOURCES.cpus,
      memory: tomlString(originalToml, "environment", "memory") ?? MULTILANG_RESOURCES.memory,
      storage: tomlString(originalToml, "environment", "storage") ?? MULTILANG_RESOURCES.storage,
    };
    const extraDockerLines = parsedSource.extraLines;
    const agentRuntimeCopy = wrapMultiLangRuntimeCopy(opts.runtimeCopy, repoDir);
    const baseResetLine = `RUN ${multiLangBaseResetScript(repoDir, unit.base_commit)}`;
    const repoMarkerLines = `WORKDIR ${repoDir}\nENV LANEB_REPO_DIR=${repoDir}\nRUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir && printf '%s\\n' '${unit.base_commit}' > /etc/laneb-base-commit\n${baseResetLine}\n`;

    const cmds = { rebuild: rebuildCmds, test: testCmds, print: printCmds };
    const reportReading = printReading(cmds);
    const evalScript = rewriteRunScriptRepoVar(runScript(cmds, repoDir, workDir), repoDir).replace(/^echo "SM_EXIT \$\?" >&2$/gm, 'printf "\\nSM_EXIT %s\\n" "$?" >&2').trimEnd() + `\nprintf '\\n%s\\n' "${EVAL_DONE_MARK}" >&2\n`;

    if (existsSync(dest)) rmSync(dest, { recursive: true });
    mkdirSync(join(dest, "environment"), { recursive: true });
    mkdirSync(join(dest, "tests"), { recursive: true });
    mkdirSync(join(dest, "solution"), { recursive: true });
    cpSync(join(src, "harbor", "instruction.md"), join(dest, "instruction.md"));
    cpSync(join(src, oracleFixSrc), join(dest, "solution", "fix.patch"));
    writeFileSync(join(dest, "solution", "solve.sh"), MULTILANG_SOLVE_SH, { mode: 0o755 });
    writeFileSync(
      join(dest, "environment", "Dockerfile"),
      opts.runtimeStages + "\n" + sourceDocker.trimEnd() + "\n\n" + agentRuntimeCopy.trimEnd() + "\n" + repoMarkerLines,
    );
    cpSync(join(src, "test.patch"), join(dest, "tests", "test.patch"));
    if (hasSplitTests) cpSync(join(src, "fix-tests.patch"), join(dest, "tests", "fix-tests.patch"));
    cpSync(join(src, "parser.py"), join(dest, "tests", "parser.py"));
    writeFileSync(join(dest, "tests", "run_eval.sh"), evalScript, { mode: 0o755 });
    writeFileSync(
      join(dest, "tests", "eval_spec.json"),
      JSON.stringify({
        id: task.id,
        dataset: MULTILANG_DATASET,
        revision: MULTILANG_DATASET_REVISION,
        language: task.language,
        repo: task.repo,
        base_commit: unit.base_commit,
        repo_dir: repoDir,
        work_dir: workDir,
        rebuild_count: rebuildCmds.length,
        rebuild_rule: rebuildRule,
        has_report_paths: reportReading.paths.length > 0,
        print_mark: PRINT_MARK,
        done_mark: EVAL_DONE_MARK,
        split_in_source_tests: hasSplitTests,
        fix_source_files: [...new Set([...(unit.split?.source_files ?? []), ...(unit.fix?.files ?? [])])].sort(),
        rebuild: rebuildCmds,
        test: testCmds,
        print: printCmds,
        f2p,
        p2p,
      }, null, 2) + "\n",
    );
    writeFileSync(join(dest, "tests", "grade.py"), MULTILANG_GRADE_PY, { mode: 0o755 });
    writeFileSync(join(dest, "tests", "test.sh"), MULTILANG_TEST_SH, { mode: 0o755 });
    const copyList = ["test.sh", "run_eval.sh", "eval_spec.json", "grade.py", "parser.py", "test.patch", ...(hasSplitTests ? ["fix-tests.patch"] : [])].join(" ");
    writeFileSync(
      join(dest, "tests", "Dockerfile"),
      [
        ...MULTILANG_PY_FETCH_STAGE,
        `FROM ${imageRef}`,
        ...extraDockerLines,
        "COPY --from=laneb-py-fetch /opt/laneb/python /opt/laneb/python",
        `WORKDIR ${repoDir}`,
        `ENV LANEB_REPO_DIR=${repoDir}`,
        `RUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir && printf '%s\\n' '${unit.base_commit}' > /etc/laneb-base-commit`,
        baseResetLine,
        "RUN mkdir -p /logs /tests",
        `COPY ${copyList} /tests/`,
        "RUN chmod +x /tests/test.sh /tests/run_eval.sh",
        "",
      ].join("\n"),
    );
    writeFileSync(join(dest, "task.toml"), taskToml(agentTimeoutSec, verifierTimeoutSec, opts.network, originalToml, { label: MULTILANG_SOURCE_LABEL, resources }, opts.network === "allowlist" ? "no-network" : "public"));
    const payloadDigest = multiLangPayloadDigest(dest);
    if (opts.expectedPayloadDigest && payloadDigest !== opts.expectedPayloadDigest) {
      throw new Error(`${task.id}: canonical payload digest ${payloadDigest} differs from pinned ${opts.expectedPayloadDigest}`);
    }
    return { image: imageRef, language: task.language, repoDir, payloadDigest, sourceDigest: treeDigest(src), digest: treeDigest(dest) };
  }

  if (existsSync(join(src, "task.toml")) && existsSync(join(src, "tests", "test.sh")) && existsSync(join(src, "environment", "Dockerfile"))) {
    const originalToml = readFileSync(join(src, "task.toml"), "utf8");
    const agentTimeoutSec = tomlNumber(originalToml, "agent", "timeout_sec") ?? 5400;
    const verifierTimeoutSec = tomlNumber(originalToml, "verifier", "timeout_sec") ?? 900;
    const resources: Resources = {
      cpus: tomlNumber(originalToml, "environment", "cpus") ?? MULTILANG_RESOURCES.cpus,
      memory: tomlString(originalToml, "environment", "memory") ?? MULTILANG_RESOURCES.memory,
      storage: tomlString(originalToml, "environment", "storage") ?? MULTILANG_RESOURCES.storage,
    };
    const docker = readFileSync(join(src, "environment", "Dockerfile"), "utf8");
    const parsedDocker = parseSingleStageDockerfile(docker, task.id);
    const repoDir = explicitDockerWorkdir(docker);
    if (!repoDir) {
      throw new Error(`${task.id}: Harbor environment/Dockerfile sets no explicit WORKDIR; declare WORKDIR (e.g. /testbed or /testbed/repo) before materializing`);
    }
    const fromImg = parsedDocker.fromImage;
    let pinnedImage: string;
    if (fromImg.includes("@")) {
      if (!fromImg.endsWith("@" + task.digest)) {
        throw new Error(`${task.id}: environment/Dockerfile FROM ${fromImg} does not match o-frame.json digest ${task.digest}`);
      }
      pinnedImage = fromImg;
    } else {
      pinnedImage = `${fromImg.replace(/:[^:/]+$/, "")}@${task.digest}`;
    }
    const verifierSetup = [
      ...parsedDocker.extraLines,
      `ENV LANEB_REPO_DIR=${repoDir}`,
      `RUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir`,
    ];
    const agentRuntimeCopy = wrapMultiLangRuntimeCopy(opts.runtimeCopy, repoDir)
      + `\nENV LANEB_REPO_DIR=${repoDir}\nRUN printf '%s\\n' '${repoDir}' > /etc/laneb-repo-dir\n`;
    const res = materialize(src, dest, {
      ...opts,
      verifierNetwork: opts.network === "allowlist" ? "no-network" : "public",
      runtimeCopy: agentRuntimeCopy,
      agentTimeoutSec,
      verifierTimeoutSec,
      image: pinnedImage,
      source: { label: MULTILANG_SOURCE_LABEL, resources },
      verifierSetup,
      repoDir,
    });
    const harborTestShPath = join(dest, "tests", "test.sh");
    const harborTestSh = readFileSync(harborTestShPath, "utf8");
    const requirePatchGuard = 'if [ ! -f /logs/artifacts/model.patch ]; then echo "laneb: missing /logs/artifacts/model.patch" >&2; exit 1; fi\n';
    if (!harborTestSh.includes("if [ -s /logs/artifacts/model.patch ]; then")) {
      throw new Error(`${task.id}: generated Harbor tests/test.sh missing model.patch apply block`);
    }
    writeFileSync(
      harborTestShPath,
      harborTestSh.replace("if [ -s /logs/artifacts/model.patch ]; then", requirePatchGuard + "if [ -s /logs/artifacts/model.patch ]; then"),
      { mode: 0o755 },
    );
    const payloadDigest = multiLangPayloadDigest(dest);
    if (opts.expectedPayloadDigest && payloadDigest !== opts.expectedPayloadDigest) {
      throw new Error(`${task.id}: canonical payload digest ${payloadDigest} differs from pinned ${opts.expectedPayloadDigest}`);
    }
    return { ...res, digest: treeDigest(dest), language: task.language, repoDir, payloadDigest };
  }

  throw new Error(`${task.id}: ${src} is neither an sm-unit.v1 directory (unit.json) nor a Harbor task directory (task.toml + environment/Dockerfile + tests/test.sh)`);
}
