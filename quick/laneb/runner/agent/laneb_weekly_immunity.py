"""Stdlib-only eval-subject immunity helpers for the weekly-stable runner.

Kept separate from laneb_weekly.py (which imports Harbor and the Agent SDK) so keyless unit tests can verify
GSTACK_EVAL_SUBJECT=1 injection, GSTACK_AUTO_ESCALATE stripping, container wrapper generation, and auto_escalate=off
enforcement with plain python3.
"""

from __future__ import annotations

import shlex

EVAL_SUBJECT_ENV = "GSTACK_EVAL_SUBJECT"
AUTO_ESCALATE_ENV = "GSTACK_AUTO_ESCALATE"
AUTO_ESCALATE_SETTING = "auto_escalate"
AUTO_ESCALATE_VALUE = "off"

WEEKLY_CLAUDE_AGENT_NAME = "laneb-weekly-claude"
WEEKLY_CODEX_AGENT_NAME = "laneb-weekly-codex"

NONE_ARMS = frozenset({"none", "cx-none", "neon-none"})


def is_gstack_arm(arm: str) -> bool:
    """True for every weekly gstack arm (candidate/stable across Opus, Sol, and Neon); False for plain none arms."""
    return arm not in NONE_ARMS


def enforce_eval_subject_env(env: dict[str, str]) -> dict[str, str]:
    """Guarantee GSTACK_EVAL_SUBJECT=1 and strip GSTACK_AUTO_ESCALATE so subject arms never auto-escalate."""
    out = dict(env)
    if EVAL_SUBJECT_ENV in out and out[EVAL_SUBJECT_ENV] != "1":
        raise ValueError(f"{EVAL_SUBJECT_ENV} in a weekly eval subject env must be '1', not {out[EVAL_SUBJECT_ENV]!r}")
    out.pop(AUTO_ESCALATE_ENV, None)
    out[EVAL_SUBJECT_ENV] = "1"
    return out


def weekly_claude_forwarded_env(base_forwarded: tuple[str, ...], session_kind: str = "") -> tuple[str, ...]:
    """Container docker exec -e forward list for weekly Claude Code arms (Opus and Neon)."""
    items = list(base_forwarded)
    if session_kind and "GSTACK_SESSION_KIND" not in items:
        items.append("GSTACK_SESSION_KIND")
    if EVAL_SUBJECT_ENV not in items:
        items.append(EVAL_SUBJECT_ENV)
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
