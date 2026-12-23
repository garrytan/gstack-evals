"""Stdlib-only eval-subject immunity helpers for the weekly-stable runner.

Kept separate from laneb_weekly.py (which imports Harbor and the Agent SDK) so keyless unit tests can verify
GSTACK_EVAL_SUBJECT=1 injection, GSTACK_AUTO_ESCALATE stripping, container wrapper generation, and auto_escalate=off
enforcement with plain python3.
"""

from __future__ import annotations

import json
import re
import shlex

_COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")

EVAL_SUBJECT_ENV = "GSTACK_EVAL_SUBJECT"
AUTO_ESCALATE_ENV = "GSTACK_AUTO_ESCALATE"
AUTO_ESCALATE_SETTING = "auto_escalate"
AUTO_ESCALATE_VALUE = "off"

WEEKLY_CLAUDE_AGENT_NAME = "laneb-weekly-claude"
WEEKLY_CODEX_AGENT_NAME = "laneb-weekly-codex"

# Claude Code gives a model it doesn't know a 200K window, compacts sessions there and lists skills by name only once their
# descriptions pass 1% of it. OpenRouter lists 1,048,576 tokens for Gemini 4 Neon on google-vertex/global (2026-12-23).
CONTEXT_WINDOW_ENV = "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
CONTEXT_WINDOWS = {"google/gemini-4-neon-20261118": 1048576}

NONE_ARMS = frozenset({"none", "cx-none", "neon-none", "astra-none"})
ASTRA_CATALOG_PATH = "/opt/laneb/codex/model_catalog_gpt63.json"
ASTRA_CATALOG_SHA256 = "a64e3645672373de2b318cabd492e605465144df07086d5a1a305e5c1d187c79"


def is_gstack_arm(arm: str) -> bool:
    """True for every weekly gstack arm (candidate/stable across Opus, Sol, Neon, and Astra); False for plain none arms."""
    return arm not in NONE_ARMS


def codex_catalog_path_from_argv(argv: list[str]) -> str | None:
    """Extracts the decoded model_catalog_json path from a Codex CLI -c argv list, or None if absent."""
    for i, tok in enumerate(argv):
        if tok == "-c" and i + 1 < len(argv):
            kv = argv[i + 1]
            if kv.startswith("model_catalog_json="):
                raw = kv.split("=", 1)[1]
                try:
                    val = json.loads(raw)
                except ValueError as e:
                    raise ValueError(f"invalid model_catalog_json value in codex_argv: {raw!r}") from e
                if not isinstance(val, str) or not val.startswith("/") or len(val) < 2:
                    raise ValueError(f"model_catalog_json must be an absolute path, got {val!r}")
                return val
    return None


def astra_catalog_problem(model: str | None, argv: list[str], resume_argv: list[str]) -> str | None:
    """For gpt-6.3-astra, why the first or resume argv lacks exactly the pinned model_catalog_json override; None when both carry it or the model is another."""
    if (model or "").rsplit("/", 1)[-1] != "gpt-6.3-astra":
        return None
    for name, a in (("codex_argv", argv), ("codex_resume_argv", resume_argv)):
        if name == "codex_resume_argv" and not a:
            continue
        if codex_catalog_path_from_argv(a) != ASTRA_CATALOG_PATH:
            return f"gpt-6.3-astra requires -c model_catalog_json={ASTRA_CATALOG_PATH} in {name}"
    return None


def codex_catalog_verify_script(path: str, expected_sha256: str | None = None) -> str:
    """Container shell command that fail-closed verifies model_catalog_json exists as a regular file and matches expected_sha256 when pinned."""
    q_path = shlex.quote(path)
    check_sha = ""
    if expected_sha256 is not None:
        q_sum = shlex.quote(f"{expected_sha256}  {path}")
        check_sha = f"printf '%s\\n' {q_sum} | sha256sum -c - >/dev/null; "
    return (
        "set -eu; "
        f"if [ ! -f {q_path} ] || [ -h {q_path} ]; then echo 'missing regular model_catalog_json' >&2; exit 2; fi; "
        f"{check_sha}"
        f"test -s {q_path}"
    )


def enforce_eval_subject_env(env: dict[str, str]) -> dict[str, str]:
    """Guarantee GSTACK_EVAL_SUBJECT=1 and strip GSTACK_AUTO_ESCALATE so subject arms never auto-escalate."""
    out = dict(env)
    if EVAL_SUBJECT_ENV in out and out[EVAL_SUBJECT_ENV] != "1":
        raise ValueError(f"{EVAL_SUBJECT_ENV} in a weekly eval subject env must be '1', not {out[EVAL_SUBJECT_ENV]!r}")
    out.pop(AUTO_ESCALATE_ENV, None)
    out[EVAL_SUBJECT_ENV] = "1"
    return out


def context_window_env(model: str | None) -> dict[str, str]:
    """The context window setting for a model Claude Code doesn't know, on every arm alike; empty for one it knows."""
    return {CONTEXT_WINDOW_ENV: str(CONTEXT_WINDOWS[model])} if model in CONTEXT_WINDOWS else {}


def weekly_claude_forwarded_env(base_forwarded: tuple[str, ...], session_kind: str = "") -> tuple[str, ...]:
    """Container docker exec -e forward list for weekly Claude Code arms (Opus and Neon)."""
    items = list(base_forwarded)
    if session_kind and "GSTACK_SESSION_KIND" not in items:
        items.append("GSTACK_SESSION_KIND")
    items += [EVAL_SUBJECT_ENV, CONTEXT_WINDOW_ENV]
    return tuple(dict.fromkeys(items))


def weekly_claude_wrapper_script(container: str, forwarded: tuple[str, ...], workdir: str = "") -> str:
    """Wrapper script invoking claude inside the trial container with GSTACK_EVAL_SUBJECT forwarded and GSTACK_AUTO_ESCALATE unset."""
    if EVAL_SUBJECT_ENV not in forwarded:
        raise ValueError(f"weekly wrapper must forward {EVAL_SUBJECT_ENV}")
    forward = " ".join(f"-e {shlex.quote(name)}" for name in forwarded)
    wd = f"-w {shlex.quote(workdir)} " if workdir else ""
    return (
        "#!/bin/sh\n"
        f"exec docker exec -i {wd}{forward} {shlex.quote(container)} "
        f'env -u {AUTO_ESCALATE_ENV} claude "$@"\n'
    )


def auto_escalate_off_script(gstack_config_path: str, home: str = "/root") -> str:
    """Container shell command that enforces auto_escalate: off in <home>/.gstack/config.yaml on gstack arms.

    Runs gstack-config set auto_escalate off when present (gstack >= 9a95ca34 and older), then normalizes
    config.yaml directly and verifies auto_escalate: off is recorded and auto_escalate: on is absent.
    """
    q_home = shlex.quote(home)
    q_cfg = shlex.quote(gstack_config_path)
    q_state = shlex.quote(f"{home}/.gstack")
    q_yaml = shlex.quote(f"{home}/.gstack/config.yaml")
    return (
        "set -eu; "
        f"if [ ! -d {q_state} ] && [ ! -x {q_cfg} ]; then exit 0; fi; "
        f"mkdir -p {q_state}; "
        f"if [ -x {q_cfg} ]; then "
        f"HOME={q_home} GSTACK_HOME={q_state} {q_cfg} set {AUTO_ESCALATE_SETTING} {AUTO_ESCALATE_VALUE} >/dev/null 2>&1 || true; "
        "fi; "
        f"if [ -f {q_yaml} ]; then "
        f"awk '!/^[[:space:]]*{AUTO_ESCALATE_SETTING}[[:space:]]*:/' {q_yaml} > {q_yaml}.tmp && mv {q_yaml}.tmp {q_yaml}; "
        "fi; "
        f"printf '%s: %s\\n' {AUTO_ESCALATE_SETTING} {AUTO_ESCALATE_VALUE} >> {q_yaml}; "
        f"grep -qx '{AUTO_ESCALATE_SETTING}: {AUTO_ESCALATE_VALUE}' {q_yaml}; "
        f"! grep -qE '^[[:space:]]*{AUTO_ESCALATE_SETTING}[[:space:]]*:[[:space:]]*on([[:space:]]|$)' {q_yaml}"
    )


def weekly_codex_plain_env(codex_env: dict[str, str], token_placeholder: str, codex_home: str, home: str = "/root") -> dict[str, str]:
    """Non-secret env dict forwarded into Codex trial containers, with eval-subject immunity enforced."""
    plain = {k: v for k, v in codex_env.items() if v != token_placeholder}
    plain["HOME"] = home
    plain["CODEX_HOME"] = codex_home
    return enforce_eval_subject_env(plain)


def _resolve_repo_dir_clause(repo_dir: str, marker_file: str = "/etc/laneb-repo-dir") -> str:
    q_mark = shlex.quote(marker_file)
    if repo_dir == "auto":
        return (
            'REPO_DIR=""; '
            f'if [ -f {q_mark} ]; then cand="$(cat {q_mark})"; '
            'if [ -n "$cand" ] && [ -d "$cand/.git" ]; then REPO_DIR="$cand"; fi; fi; '
            'if [ -z "$REPO_DIR" ]; then '
            'for d in "$(pwd)" /testbed /testbed/repo; do '
            'if [ -d "$d/.git" ]; then REPO_DIR="$d"; break; fi; done; fi; '
            'if [ -z "$REPO_DIR" ]; then echo "laneb: no git repo found for patch export" >&2; exit 2; fi'
        )
    q = shlex.quote(repo_dir)
    return (
        f"REPO_DIR={q}; "
        f'if [ ! -d "$REPO_DIR/.git" ] && [ -f {q_mark} ]; then cand="$(cat {q_mark})"; '
        'if [ -n "$cand" ] && [ -d "$cand/.git" ]; then REPO_DIR="$cand"; fi; fi; '
        'if [ ! -d "$REPO_DIR/.git" ]; then echo "laneb: repo_dir $REPO_DIR has no .git directory" >&2; exit 2; fi'
    )


def weekly_capture_base_commit_script(repo_dir: str, marker_file: str = "/etc/laneb-repo-dir") -> str:
    """Container shell command that captures the task's starting HEAD SHA before the agent runs."""
    return "set -e; " + _resolve_repo_dir_clause(repo_dir, marker_file) + '; cd "$REPO_DIR"; git rev-parse --verify HEAD'


def weekly_export_patch_script(
    repo_dir: str,
    artifacts_dir: str = "/logs/artifacts",
    marker_file: str = "/etc/laneb-repo-dir",
    base_commit: str = "",
    base_commit_file: str = "/etc/laneb-base-commit",
) -> str:
    """Builds the container patch-export script: resolves per-task marker_file (including /testbed/repo), diffs the
    final staged tree against the starting base commit (so committed fixes are never lost), and fails non-zero when
    no git repository is found or git diff fails instead of silently writing an empty patch."""
    if base_commit and not _COMMIT_SHA_RE.fullmatch(base_commit):
        raise ValueError(f"base_commit must be a 40-hex SHA, got {base_commit!r}")
    q_art = shlex.quote(artifacts_dir)
    if base_commit:
        base_clause = f"BASE_REF={shlex.quote(base_commit)}"
    else:
        q_base_file = shlex.quote(base_commit_file)
        base_clause = (
            'BASE_REF="HEAD"; '
            f'if [ -f {q_base_file} ]; then bc="$(cat {q_base_file})"; '
            'if [ -n "$bc" ]; then BASE_REF="$bc"; fi; fi'
        )
    return (
        f"set -e; mkdir -p {q_art}; "
        + _resolve_repo_dir_clause(repo_dir, marker_file)
        + "; "
        + base_clause
        + '; cd "$REPO_DIR"; '
        "git add -A >/dev/null; "
        f'git -c core.fileMode=false diff --cached --binary "$BASE_REF" > {q_art}/model.patch; '
        f"wc -c < {q_art}/model.patch"
    )


class WeeklyPatchExportError(RuntimeError):
    """Non-retriable post-response patch-export failure (not in Harbor grid.ts RETRY_ON).

    Raising this instead of LanebInfraError after paid model responses preserves the trial directory,
    transcript, and laneb-summary.json without triggering Harbor retries while read.ts records the row as infra.
    """


def patch_export_failure(summary: dict | None) -> str | None:
    """Returns a non-empty failure reason when teardown's patch export failed, or None when clean or skipped."""
    patch = summary.get("patch") if isinstance(summary, dict) else None
    if not isinstance(patch, dict) or patch.get("skipped"):
        return None
    if patch.get("error"):
        return str(patch["error"])
    rc = patch.get("rc")
    if isinstance(rc, int) and rc != 0:
        stderr = str(patch.get("stderr") or "").strip()
        return f"rc={rc}" + (f": {stderr}" if stderr else "")
    return None


STRIP_SNAPSHOT_JS = r"""
const fs = require("node:fs");
const path = require("node:path");
const root = fs.realpathSync(path.resolve(process.argv[2] || "."));
const INSTR = /^(?:CLAUDE\.md|CLAUDE\.local\.md|AGENTS\.md)$/;
const IMP = /(?:^|\s)@((?:~|\.{0,2}\/|[\w.-]+\/)?[\w./-]+)/g;
const removed = new Set();
const imports = [];
const prefix = root.endsWith("/") ? root : root + "/";
const insideRoot = (p) => p === root || p.startsWith(prefix);
function visit(d) {
  for (const name of fs.readdirSync(d)) {
    const p = path.join(d, name);
    if (name === ".git") continue;
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (name === ".claude") {
      removed.add(path.relative(root, p) + (st.isDirectory() ? "/" : ""));
      continue;
    }
    if (st.isDirectory()) {
      visit(p);
    } else if (INSTR.test(name)) {
      removed.add(path.relative(root, p));
      if (name.startsWith("CLAUDE") && st.isFile()) {
        const text = fs.readFileSync(p, "utf8");
        for (const m of text.matchAll(IMP)) {
          imports.push(path.resolve(path.dirname(p), m[1]));
        }
      }
    }
  }
}
visit(root);
for (const f of imports) {
  if (!f.startsWith(prefix)) continue;
  try {
    const realParent = fs.realpathSync(path.dirname(f));
    if (!insideRoot(realParent)) continue;
    const candidate = path.join(realParent, path.basename(f));
    const st = fs.lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const realFile = fs.realpathSync(candidate);
    if (!realFile.startsWith(prefix)) continue;
    removed.add(path.relative(root, realFile));
  } catch {}
}
for (const r of removed) {
  if (!r) continue;
  const q = path.join(root, r.replace(/\/+$/, ""));
  let st;
  let target;
  try {
    const realParent = fs.realpathSync(path.dirname(q));
    if (!insideRoot(realParent)) continue;
    target = path.join(realParent, path.basename(q));
    if (target === root) continue;
    st = fs.lstatSync(target);
  } catch {
    continue;
  }
  if (st.isDirectory()) fs.rmSync(target, { recursive: true });
  else fs.unlinkSync(target);
  if (fs.existsSync(target)) throw new Error("failed to remove instruction path: " + target);
}
console.log(JSON.stringify([...removed].sort()));
""".lstrip()

STRIP_SNAPSHOT_PY_PROBE = 'command -v python3 >/dev/null 2>&1 || exit 127; exec python3 - "$1"'
STRIP_SNAPSHOT_JS_PROBE = (
    'for b in /opt/laneb/bin/bun /opt/laneb/bin/node; do '
    '[ -f "$b" ] && [ -x "$b" ] && "$b" --version >/dev/null 2>&1 && exec "$b" - "$1"; done; '
    'for b in bun node; do '
    'command -v "$b" >/dev/null 2>&1 && "$b" --version >/dev/null 2>&1 && exec "$b" - "$1"; done; '
    'echo "laneb: no python3, node, or bun available for snapshot strip" >&2; exit 127'
)


def run_weekly_strip_snapshot(exec_probe, root: str, python_script: str) -> list[str]:
    """Runs snapshot stripping inside a container using python3 when present, falling back to bundled node/bun
    (/opt/laneb/bin/node, /opt/laneb/bin/bun, node, bun) so Python-free MultiLang images work identically."""
    rc, stdout, stderr = exec_probe(STRIP_SNAPSHOT_PY_PROBE, root, python_script.encode("utf-8"))
    if rc == 127:
        rc, stdout, stderr = exec_probe(STRIP_SNAPSHOT_JS_PROBE, root, STRIP_SNAPSHOT_JS.encode("utf-8"))
    if rc != 0:
        raise RuntimeError(f"snapshot strip failed (rc={rc}): {stderr[-500:]!r}")
    lines = [line for line in stdout.strip().splitlines() if line.strip()]
    if not lines:
        raise RuntimeError("snapshot strip produced no output")
    parsed = json.loads(lines[-1])
    if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
        raise RuntimeError(f"snapshot strip returned unexpected payload: {parsed!r}")
    return parsed
