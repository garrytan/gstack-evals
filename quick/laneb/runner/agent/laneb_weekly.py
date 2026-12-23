"""Unpinned weekly-stable Harbor agents enforcing eval-subject immunity (GSTACK_EVAL_SUBJECT=1, auto_escalate=off).

quick/laneb/runner/agent/laneb_agent.py is SHA256-pinned by tests/real-outcome/arms.test.ts and remains untouched.
lanes/weekly-stable/prepare-run.ts rewrites weekly job.json entries to:
  - laneb_weekly:LanebWeeklyClaudeAgent (Opus 5.6 on Anthropic and Gemini 4 Neon on OpenRouter)
  - laneb_weekly:LanebWeeklyCodexAgent (GPT-6.2 Sol in Codex CLI)

Every gstack arm enforces auto_escalate: off in /root/.gstack/config.yaml right after arm extraction, and every arm
(gstack and none) injects GSTACK_EVAL_SUBJECT=1 and strips GSTACK_AUTO_ESCALATE inside the container.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

import laneb_agent
import laneb_codex
from laneb_agent import LanebInfraError
from laneb_b2_codex import LanebB2CodexAgent
from laneb_hooks import STRIP_SNAPSHOT, LanebHooksAgent
from laneb_weekly_immunity import (
    ASTRA_CATALOG_PATH,
    ASTRA_CATALOG_SHA256,
    AUTO_ESCALATE_ENV,
    AUTO_ESCALATE_SETTING,
    AUTO_ESCALATE_VALUE,
    EVAL_SUBJECT_ENV,
    WEEKLY_CLAUDE_AGENT_NAME,
    WEEKLY_CODEX_AGENT_NAME,
    WeeklyPatchExportError,
    auto_escalate_off_script,
    astra_catalog_problem,
    codex_catalog_path_from_argv,
    codex_catalog_verify_script,
    context_window_env,
    enforce_eval_subject_env,
    is_gstack_arm,
    patch_export_failure,
    run_weekly_strip_snapshot,
    weekly_capture_base_commit_script,
    weekly_claude_forwarded_env,
    weekly_claude_wrapper_script,
    weekly_codex_plain_env,
    weekly_export_patch_script,
)

CLAUDE_GSTACK_CONFIG = "/root/.claude/skills/gstack/bin/gstack-config"
CODEX_GSTACK_CONFIG = "/root/gstack/bin/gstack-config"


def _enforce_container_auto_escalate_off(agent, container: str, gstack_config: str) -> None:
    res = agent._exec(container, auto_escalate_off_script(gstack_config), timeout=laneb_agent.PROBE_TIMEOUT_S)
    if res.returncode != 0:
        err = (res.stderr or b"").decode(errors="replace").strip()[:300]
        raise LanebInfraError(f"arm {agent.options.arm}: failed to enforce {AUTO_ESCALATE_SETTING}={AUTO_ESCALATE_VALUE}: {err}")


def _capture_base_commit_weekly(agent, container: str) -> str | None:
    repo = agent.options.repo_dir
    if not repo:
        agent._base_commit = ""
        return None
    res = agent._exec(container, weekly_capture_base_commit_script(repo), timeout=laneb_agent.PROBE_TIMEOUT_S)
    sha = (res.stdout or b"").decode(errors="replace").strip()
    if res.returncode != 0 or len(sha) != 40 or any(c not in "0123456789abcdef" for c in sha):
        err = (res.stderr or b"").decode(errors="replace").strip()[:300]
        raise LanebInfraError(f"failed to capture starting base commit for repo_dir={repo!r}: rc={res.returncode} sha={sha!r} {err}")
    agent._base_commit = sha
    return sha


def _strip_snapshot_weekly(agent, container: str) -> list[str]:
    root = agent.options.workdir or "."

    def _exec_probe(probe: str, target_root: str, payload: bytes) -> tuple[int, str, str]:
        res = subprocess.run(
            ["docker", "exec", "-i", container, "sh", "-c", probe, "_", target_root],
            input=payload,
            capture_output=True,
            timeout=300,
        )
        return (
            res.returncode,
            (res.stdout or b"").decode("utf-8", errors="replace"),
            (res.stderr or b"").decode("utf-8", errors="replace"),
        )

    try:
        return run_weekly_strip_snapshot(_exec_probe, root, STRIP_SNAPSHOT)
    except Exception as e:
        raise LanebInfraError(str(e)) from None


def _export_patch_weekly(agent, container: str) -> dict:
    repo = agent.options.repo_dir
    if not repo:
        return {"event": "patch", "skipped": "task is graded on container state"}
    base_commit = getattr(agent, "_base_commit", "") or ""
    res = agent._exec(container, weekly_export_patch_script(repo, base_commit=base_commit), timeout=120)
    return {
        "event": "patch",
        "base_commit": base_commit or None,
        "rc": res.returncode,
        "bytes": res.stdout.decode(errors="replace").strip(),
        "stderr": res.stderr.decode(errors="replace")[-300:],
    }


class LanebWeeklyClaudeAgent(LanebHooksAgent):
    """Unpinned weekly-stable Claude Code agent (Opus and OpenRouter Neon) with eval-subject immunity."""

    @staticmethod
    def name() -> str:
        return WEEKLY_CLAUDE_AGENT_NAME

    def _strip_snapshot(self, container: str) -> list[str]:
        return _strip_snapshot_weekly(self, container)

    def _inject_arm(self, container: str) -> dict:
        info = super()._inject_arm(container)
        info["eval_subject"] = "1"
        if is_gstack_arm(self.options.arm):
            _enforce_container_auto_escalate_off(self, container, CLAUDE_GSTACK_CONFIG)
            info[AUTO_ESCALATE_SETTING] = AUTO_ESCALATE_VALUE
        base_sha = _capture_base_commit_weekly(self, container)
        if base_sha:
            info["base_commit"] = base_sha
        return info

    def _export_patch(self, container: str) -> dict:
        return _export_patch_weekly(self, container)

    async def run(self, instruction: str, environment, context) -> None:
        if self.options.system_prompt not in laneb_agent.SYSTEM_PROMPTS:
            raise ValueError(f"system_prompt {self.options.system_prompt!r} is not one of {sorted(laneb_agent.SYSTEM_PROMPTS)}")
        if self.options.session_kind not in laneb_agent.SESSION_KINDS:
            raise ValueError(f"session_kind {self.options.session_kind!r} is not one of {list(laneb_agent.SESSION_KINDS)}")
        if self.options.procedure_line and (self.options.procedure_line not in laneb_agent.PROCEDURE_LINES or not self.options.told_skill):
            raise ValueError(f"procedure_line {self.options.procedure_line!r} is not one of {sorted(laneb_agent.PROCEDURE_LINES)} on a told arm")
        if self.options.closing_line and self.options.closing_line not in laneb_agent.CLOSING_LINES:
            raise ValueError(f"closing_line {self.options.closing_line!r} is not one of {sorted(laneb_agent.CLOSING_LINES)}")

        agent_options = {
            "system_prompt": self.options.system_prompt,
            "session_kind": self.options.session_kind,
            **({"told_skill": self.options.told_skill} if self.options.told_skill else {}),
            **({"procedure_line": self.options.procedure_line} if self.options.procedure_line else {}),
            **({"closing_line": self.options.closing_line} if self.options.closing_line else {}),
            "eval_subject": "1",
            **({AUTO_ESCALATE_SETTING: AUTO_ESCALATE_VALUE} if is_gstack_arm(self.options.arm) else {}),
        }
        evdir = self._evaluator_dir()
        evdir.mkdir(parents=True, exist_ok=True)
        persona = json.loads(Path(self.options.persona_path).read_text())
        sim = laneb_agent.Simulator(persona, evdir / "usersim-events.jsonl")
        log = sim.log

        container = await asyncio.to_thread(self._container_id, environment)
        arm_info = self._arm_info
        log(arm_info)
        log({
            "event": "eval_subject",
            EVAL_SUBJECT_ENV: "1",
            AUTO_ESCALATE_SETTING: AUTO_ESCALATE_VALUE if is_gstack_arm(self.options.arm) else "none",
        })

        auth = self._resolve_auth_env()
        base_url = auth.get("ANTHROPIC_BASE_URL")
        if not base_url:
            raise RuntimeError("laneb weekly agent needs --base-url pointing at the metering proxy")

        open_body = {
            "trial": environment.session_id,
            "model": self.options.upstream_model,
            "cap_usd": self.options.session_cap_usd,
            "meta": {"arm": self.options.arm, "arm_tar_sha256": arm_info["tar_sha256"], **agent_options},
            "open_key": uuid.uuid4().hex,
        }
        for attempt in range(1, laneb_agent.OPEN_ATTEMPTS + 1):
            try:
                session = await asyncio.to_thread(laneb_agent.post_json, self.options.control_url + "/sessions", open_body)
                break
            except laneb_agent.HttpStatusError as e:
                if e.code == 409:
                    log({"event": "ledger_cap_stop", "message": str(e)[:300]})
                    raise laneb_agent.LedgerCapStop(str(e)) from None
                if e.code < 500 or attempt == laneb_agent.OPEN_ATTEMPTS:
                    raise LanebInfraError(f"session open failed: {e}") from None
                log({"event": "session_open_retry", "attempt": attempt, "message": str(e)[:300]})
                await asyncio.sleep(laneb_agent.OPEN_RETRY_S)
            except Exception as e:
                if attempt == laneb_agent.OPEN_ATTEMPTS:
                    raise LanebInfraError(f"session open failed after {attempt} attempts: {type(e).__name__}: {e}") from None
                log({"event": "session_open_retry", "attempt": attempt, "message": f"{type(e).__name__}: {e}"[:300]})
                await asyncio.sleep(laneb_agent.OPEN_RETRY_S)
        log({"event": "session_open", "session": session["id"], "model": self.options.upstream_model, "cap_usd": self.options.session_cap_usd})

        started = time.time()
        result = {}
        error = None
        summary = None
        try:
            model = self.options.upstream_model or self._resolved_model_name()
            raw_env = {
                "ANTHROPIC_API_KEY": session["token"],
                "ANTHROPIC_BASE_URL": base_url,
                "ANTHROPIC_MODEL": model,
                **{k: model for k in laneb_agent.ALIAS_ENV},
                "CLAUDE_CONFIG_DIR": "/root/.claude",
                "HOME": "/root",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS": "1",
                "CLAUDE_CODE_MAX_OUTPUT_TOKENS": str(self.options.max_output_tokens),
                "DISABLE_AUTOUPDATER": "1",
                "DISABLE_TELEMETRY": "1",
                "DISABLE_ERROR_REPORTING": "1",
                "IS_SANDBOX": "1",
                **context_window_env(model),
            }
            if self.options.session_kind:
                raw_env["GSTACK_SESSION_KIND"] = self.options.session_kind
            env = enforce_eval_subject_env(raw_env)
            forwarded = weekly_claude_forwarded_env(laneb_agent.FORWARDED_ENV, self.options.session_kind)

            wrapper_text = Path(self.options.wrapper_path).read_text()
            told = self.options.told_skill
            line = self.options.procedure_line
            closing = self.options.closing_line
            prompt_text = laneb_agent.build_prompt(wrapper_text, instruction, bool(told), told, procedure_line=line, closing_line=closing)
            log({
                "event": "prompt",
                "wrapper_sha256": hashlib.sha256(wrapper_text.encode()).hexdigest(),
                "instruction_sha256": hashlib.sha256(instruction.encode()).hexdigest(),
                "told_skill": told,
                **({"procedure_line": line, "procedure_line_sha256": hashlib.sha256(laneb_agent.PROCEDURE_LINES[line].encode()).hexdigest()} if line else {}),
                **({"closing_line": closing, "closing_line_sha256": hashlib.sha256(laneb_agent.CLOSING_LINES[closing].encode()).hexdigest()} if closing else {}),
            })

            host_dir = Path(tempfile.mkdtemp(prefix="laneb-weekly-agent-"))
            wrapper = host_dir / "claude-in-container"
            wrapper.write_text(weekly_claude_wrapper_script(container, forwarded, self.options.workdir))
            wrapper.chmod(0o755)

            async def can_use_tool(tool_name, tool_input, ctx):
                if tool_name == "AskUserQuestion":
                    answers = sim.answer(tool_input.get("questions", []))
                    return laneb_agent.PermissionResultAllow(updated_input={**tool_input, "answers": answers})
                return laneb_agent.PermissionResultAllow(updated_input=tool_input)

            async def keep_open(input_data, tool_use_id, ctx):
                return {"continue_": True}

            async def prompt():
                yield {"type": "user", "message": {"role": "user", "content": prompt_text}}

            disallowed = ["WebSearch", "WebFetch"]
            options = laneb_agent.ClaudeAgentOptions(
                cli_path=str(wrapper),
                cwd=str(host_dir),
                env=env,
                can_use_tool=can_use_tool,
                hooks={"PreToolUse": [laneb_agent.HookMatcher(matcher=None, hooks=[keep_open])]},
                permission_mode="default",
                model=model,
                setting_sources=["user", "project"],
                max_turns=self.options.sdk_max_turns,
                disallowed_tools=disallowed,
                **laneb_agent.SYSTEM_PROMPTS[self.options.system_prompt],
            )
            log({"event": "disallowed_tools", "tools": disallowed})
            with (evdir / "sdk-messages.jsonl").open("a") as out:
                async for message in laneb_agent.query(prompt=prompt(), options=options):
                    record = {"type": type(message).__name__, "t": round(time.time() - started, 2)}
                    data = getattr(message, "data", None)
                    if isinstance(data, dict) and data.get("subtype") == "init":
                        record["init"] = {k: data.get(k) for k in ("tools", "skills", "slash_commands", "model", "permissionMode", "cwd", "claude_code_version", "apiKeySource")} | agent_options
                    for attr in ("content", "parent_tool_use_id", "subtype", "result", "usage", "total_cost_usd", "num_turns", "is_error", "stop_reason"):
                        if hasattr(message, attr):
                            record[attr] = getattr(message, attr)
                    if type(message).__name__ == "ResultMessage":
                        result = {k: record.get(k) for k in ("subtype", "num_turns", "is_error", "total_cost_usd", "stop_reason")}
                    out.write(json.dumps(record, default=lambda o: getattr(o, "__dict__", str(o))) + "\n")
        except Exception as e:
            error = e
            log({"event": "agent_error", "type": type(e).__name__, "message": str(e)[:500]})
        finally:
            base = {"result": result, "error": None if error is None else {"type": type(error).__name__, "message": str(error)[:500]}, "arm": arm_info, **agent_options, "wall_s": round(time.time() - started, 1)}
            teardown = asyncio.ensure_future(asyncio.to_thread(self._teardown, container, session["id"], log, base))
            cancelled = None
            while not teardown.done():
                try:
                    await asyncio.shield(teardown)
                except asyncio.CancelledError as e:
                    cancelled = e
            summary = teardown.result()
            closed = summary["session"] or {}
            usage = closed.get("usage", {})
            cached = usage.get("cache_read_input_tokens", 0)
            context.n_input_tokens = usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0) + usage.get("cache_creation_1h_input_tokens", 0) + cached
            context.n_cache_tokens = cached
            context.n_output_tokens = usage.get("output_tokens", 0)
            context.cost_usd = closed["spent_micros"] / 1_000_000 if "spent_micros" in closed else None
            context.metadata = {"laneb": {"arm": self.options.arm, "session": session["id"], "refused": closed.get("refused"), "requests": closed.get("requests"), "ok_responses": closed.get("ok_responses"), "close_error": summary["close_error"], "result": result, "eval_subject": "1"}}
            if cancelled is not None:
                raise cancelled
        if summary["session"] is not None and not summary["session"].get("ok_responses"):
            raise LanebInfraError(f"no model response reached the agent, so this is an infrastructure failure: {error or result}") from error
        patch_err = patch_export_failure(summary)
        if patch_err is not None:
            raise WeeklyPatchExportError(f"patch export failed: {patch_err}") from error


class LanebWeeklyCodexAgent(LanebB2CodexAgent):
    """Unpinned weekly-stable Codex CLI agent (GPT-6.2 Sol) with eval-subject immunity."""

    @staticmethod
    def name() -> str:
        return WEEKLY_CODEX_AGENT_NAME

    def _strip_snapshot(self, container: str) -> list[str]:
        return _strip_snapshot_weekly(self, container)

    def _inject_arm(self, container: str) -> dict:
        info = super()._inject_arm(container)
        info["eval_subject"] = "1"
        if is_gstack_arm(self.options.arm):
            _enforce_container_auto_escalate_off(self, container, self.options.gstack_config or CODEX_GSTACK_CONFIG)
            info[AUTO_ESCALATE_SETTING] = AUTO_ESCALATE_VALUE
        base_sha = _capture_base_commit_weekly(self, container)
        if base_sha:
            info["base_commit"] = base_sha
        return info

    def _init_record(self, container: str) -> dict:
        rec = super()._init_record(container)
        rec["eval_subject"] = "1"
        if self.options.gstack_config:
            try:
                res = self._exec(container, f"HOME=/root {self.options.gstack_config} get {AUTO_ESCALATE_SETTING}", timeout=laneb_agent.PROBE_TIMEOUT_S)
                val = res.stdout.decode(errors="replace").strip() if res.returncode == 0 else None
            except Exception:
                val = None
            rec.setdefault("switches", {})[AUTO_ESCALATE_SETTING] = val
        return rec

    def _codex_exec(self, container: str, argv: list[str], secret: dict, plain: dict, stdin: str, n: int, evdir: Path) -> dict | None:
        safe_plain = enforce_eval_subject_env(plain)
        safe_secret = {k: v for k, v in secret.items() if k != AUTO_ESCALATE_ENV}
        workdir = ["-w", self.options.workdir] if self.options.workdir else []
        forward = [x for k in safe_secret for x in ("-e", k)] + [x for k, v in safe_plain.items() for x in ("-e", f"{k}={v}")]
        cmd = ["docker", "exec", "-i", *workdir, *forward, container, "env", "-u", AUTO_ESCALATE_ENV, self.options.codex_bin, *argv]
        host = {k: v for k, v in os.environ.items() if k in laneb_codex.DOCKER_ENV}
        events = []
        with self._lock:
            if self._stop.is_set():
                return None
            err = (evdir / "codex-stderr.log").open("ab")
            proc = self._proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err, env={**host, **safe_secret})
        with err, (evdir / "codex-events.jsonl").open("a") as out:
            try:
                stdout, _ = proc.communicate(stdin.encode())
            except (OSError, ValueError):
                stdout = b""
                proc.wait()
            for line in stdout.decode(errors="replace").splitlines():
                if not line.strip():
                    continue
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                events.append(ev)
                out.write(json.dumps({"exec": n, **ev}) + "\n")
        return {**laneb_codex.exec_result(events), "exit": proc.returncode, "stopped": self._stop.is_set(), "exec": n}

    def _export_patch(self, container: str) -> dict:
        return _export_patch_weekly(self, container)

    def _teardown(self, container: str, session_id: str, log, base: dict) -> dict:
        summary = super()._teardown(container, session_id, log, base)
        self._last_summary = summary
        return summary

    async def run(self, instruction: str, environment, context) -> None:
        self._last_summary = None
        await super().run(instruction, environment, context)
        patch_err = patch_export_failure(self._last_summary)
        if patch_err is not None:
            raise WeeklyPatchExportError(f"patch export failed: {patch_err}")

    def _run_codex(self, container: str, prompt: str, token: str, evdir: Path, log) -> dict:
        # Validate codex_env and any model_catalog_json override before any exec runs so missing/tampered files fail closed.
        weekly_codex_plain_env(self.options.codex_env, "__SESSION_TOKEN__", self.options.codex_home)
        try:
            catalog_path = codex_catalog_path_from_argv(self.options.codex_argv)
            astra_problem = astra_catalog_problem(self.options.upstream_model, self.options.codex_argv, self.options.codex_resume_argv)
        except ValueError as e:
            raise LanebInfraError(f"arm {self.options.arm}: {e}") from e
        if astra_problem is not None:
            raise LanebInfraError(f"arm {self.options.arm}: {astra_problem}")
        if catalog_path is not None:
            want_sha = ASTRA_CATALOG_SHA256 if catalog_path == ASTRA_CATALOG_PATH else None
            res = self._exec(container, codex_catalog_verify_script(catalog_path, want_sha), timeout=laneb_agent.PROBE_TIMEOUT_S)
            if res.returncode != 0:
                err = (res.stderr or b"").decode(errors="replace").strip()[:300]
                raise LanebInfraError(f"arm {self.options.arm}: model_catalog_json verification failed for {catalog_path}: {err}")
        log({
            "event": "eval_subject",
            EVAL_SUBJECT_ENV: "1",
            AUTO_ESCALATE_SETTING: AUTO_ESCALATE_VALUE if is_gstack_arm(self.options.arm) else "none",
            **({"model_catalog_json": catalog_path} if catalog_path else {}),
        })
        return super()._run_codex(container, prompt, token, evdir, log)
