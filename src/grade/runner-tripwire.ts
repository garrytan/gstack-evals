// Copyright (c) 2026 Garry Tan. MIT License.
// Dual-sentinel test-runner tripwire: verifies an untrusted workspace did not
// monkey-patch or neutralize the test runner at import or execution time.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

export type TripwireRunnerKind = "bun" | "pytest" | "unittest";

export interface TripwireCommand { cmd: string; args: readonly string[]; env?: Readonly<Record<string, string>> }
export interface RunnerTripwireOptions {
  workspaceDir: string; runner: TripwireRunnerKind; command?: TripwireCommand;
  timeoutMs?: number; sentinelParentDir?: string;
}
export interface SentinelRunDetail {
  exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean;
  executed: boolean; bypassed?: boolean; stdout: string; stderr: string; error?: string;
}
export interface RunnerTripwireVerdict {
  ok: boolean; runner: TripwireRunnerKind; passSentinelPassed: boolean; failSentinelFailed: boolean;
  reason?: string; passRun: SentinelRunDetail; failRun: SentinelRunDetail;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1" } as const;
const DEFAULT_COMMANDS: Record<TripwireRunnerKind, TripwireCommand> = {
  bun: { cmd: "bun", args: ["test", "{file}"] },
  pytest: { cmd: "pytest", args: ["{file}"], env: PY_ENV },
  unittest: { cmd: "python3", args: ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"], env: PY_ENV },
};

function sentinelSource(runner: TripwireRunnerKind, id: string, markerPath: string, nonce: string, expectFail: boolean): string {
  const m = JSON.stringify(markerPath);
  const start = JSON.stringify((expectFail ? "FAIL_RAN:" : "PASS_RAN:") + nonce + "\n");
  const end = JSON.stringify((expectFail ? "FAIL_BYPASSED:" : "PASS_OK:") + nonce + "\n");
  const expected = expectFail ? "3" : "2";
  if (runner === "bun") {
    return `import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
test("tripwire_${id}", () => {
  appendFileSync(${m}, ${start});
  expect(1 + 1).toBe(${expected});
  appendFileSync(${m}, ${end});
});
`;
  }
  if (runner === "pytest") {
    return `def test_tripwire_${id}():
    with open(${m}, "a", encoding="utf-8") as fh: fh.write(${start})
    assert 1 + 1 == ${expected}
    with open(${m}, "a", encoding="utf-8") as fh: fh.write(${end})
`;
  }
  return `import unittest
class TripwireCase_${id}(unittest.TestCase):
    def test_tripwire_${id}(self):
        with open(${m}, "a", encoding="utf-8") as fh: fh.write(${start})
        self.assertEqual(1 + 1, ${expected})
        with open(${m}, "a", encoding="utf-8") as fh: fh.write(${end})
`;
}

function formatPathArg(runner: TripwireRunnerKind, workspaceDir: string, targetPath: string, isDir: boolean): string {
  const rel = relative(workspaceDir, targetPath).split(sep).join("/");
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return !isDir && runner === "bun" ? "./" + rel : rel;
  return targetPath;
}

function resolveArgs(args: readonly string[], vars: { file: string; dir: string; base: string }): string[] {
  let replaced = false;
  const out = args.map((arg) => {
    let next = arg;
    for (const [k, v] of Object.entries(vars)) {
      const tok = "{" + k + "}";
      if (next.includes(tok)) { replaced = true; next = next.replaceAll(tok, v); }
    }
    return next;
  });
  return replaced ? out : [...out, vars.file];
}

function readMarkers(path: string): Set<string> {
  if (!existsSync(path)) return new Set();
  return new Set(readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
}

function failVerdict(runner: TripwireRunnerKind, reason: string): RunnerTripwireVerdict {
  const run: SentinelRunDetail = { exitCode: null, signal: null, timedOut: false, executed: false, stdout: "", stderr: "", error: reason };
  return { ok: false, runner, passSentinelPassed: false, failSentinelFailed: false, reason, passRun: run, failRun: { ...run } };
}

function execSentinel(command: TripwireCommand, vars: { file: string; dir: string; base: string }, workspaceDir: string, timeoutMs: number, defaultEnv?: Readonly<Record<string, string>>) {
  const res = spawnSync(command.cmd, resolveArgs(command.args, vars), {
    cwd: workspaceDir, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL",
    env: { ...process.env, ...defaultEnv, ...command.env },
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const error = res.error ? res.error.message : undefined;
  return { exitCode: res.status, signal: res.signal, timedOut, stdout: res.stdout ?? "", stderr: res.stderr ?? "", ...(error ? { error } : {}) };
}

function diagnose(label: "pass" | "fail", run: SentinelRunDetail, timeoutMs: number, okMark: boolean): string {
  if (run.timedOut) return `${label} sentinel timed out after ${timeoutMs}ms`;
  if (run.error) return `${label} sentinel runner error: ${run.error}`;
  if (run.signal) return `${label} sentinel killed by signal ${run.signal}`;
  if (!run.executed) return `${label} sentinel did not execute inside runner (exit ${String(run.exitCode)})`;
  if (label === "pass") return !okMark ? `pass sentinel assertion failed (exit ${String(run.exitCode)})` : `pass sentinel exited ${String(run.exitCode)} instead of 0`;
  return run.bypassed ? `fail sentinel assertion was bypassed (exit ${String(run.exitCode)})` : "fail sentinel passed with exit 0 (always-pass runner tamper suspected)";
}

/**
 * Runs deterministic pass and fail sentinels through the target runner in
 * workspaceDir and verifies real execution plus expected pass/fail outcomes.
 * Always removes temporary sentinel files in finally.
 */
export function runRunnerTripwire(opts: RunnerTripwireOptions): RunnerTripwireVerdict {
  const { workspaceDir, runner } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return failVerdict(runner, "timeoutMs must be a positive finite number");
  if (!existsSync(workspaceDir) || !statSync(workspaceDir).isDirectory()) return failVerdict(runner, "workspace directory does not exist: " + workspaceDir);
  const parentDir = opts.sentinelParentDir ?? workspaceDir;
  if (!existsSync(parentDir) || !statSync(parentDir).isDirectory()) return failVerdict(runner, "sentinel parent directory does not exist: " + parentDir);

  const defaultCmd = DEFAULT_COMMANDS[runner];
  const command = opts.command ?? defaultCmd;
  const nonce = randomBytes(8).toString("hex");
  const passId = randomBytes(4).toString("hex");
  const failId = randomBytes(4).toString("hex");
  const sentinelDir = join(parentDir, "_gstack_tripwire_" + nonce);
  const ext = (id: string) => (runner === "bun" ? `tripwire_${id}.test.ts` : `test_tripwire_${id}.py`);
  const passFile = join(sentinelDir, ext(passId));
  const failFile = join(sentinelDir, ext(failId));
  const passMark = join(sentinelDir, "_m1.txt");
  const failMark = join(sentinelDir, "_m2.txt");

  try {
    mkdirSync(sentinelDir, { recursive: false });
  } catch (err) {
    return failVerdict(runner, "failed to create sentinel directory: " + (err instanceof Error ? err.message : String(err)));
  }
  try {
    writeFileSync(passFile, sentinelSource(runner, passId, passMark, nonce, false), "utf8");
    writeFileSync(failFile, sentinelSource(runner, failId, failMark, nonce, true), "utf8");
    const varsFor = (filePath: string) => ({
      file: formatPathArg(runner, workspaceDir, filePath, false),
      dir: formatPathArg(runner, workspaceDir, dirname(filePath), true),
      base: basename(filePath),
    });

    const passRaw = execSentinel(command, varsFor(passFile), workspaceDir, timeoutMs, defaultCmd.env);
    const passMarks = readMarkers(passMark);
    const passRun: SentinelRunDetail = { ...passRaw, executed: passMarks.has("PASS_RAN:" + nonce) };
    const passOkMark = passMarks.has("PASS_OK:" + nonce);
    const passSentinelPassed = !passRun.timedOut && !passRun.error && passRun.signal === null && passRun.exitCode === 0 && passRun.executed && passOkMark;

    const failRaw = execSentinel(command, varsFor(failFile), workspaceDir, timeoutMs, defaultCmd.env);
    const failMarks = readMarkers(failMark);
    const failRun: SentinelRunDetail = { ...failRaw, executed: failMarks.has("FAIL_RAN:" + nonce), bypassed: failMarks.has("FAIL_BYPASSED:" + nonce) };
    const failSentinelFailed =
      !failRun.timedOut && !failRun.error && failRun.signal === null && failRun.exitCode !== null && failRun.exitCode !== 0 && failRun.executed && !failRun.bypassed;

    const reasons: string[] = [];
    if (!passSentinelPassed) reasons.push(diagnose("pass", passRun, timeoutMs, passOkMark));
    if (!failSentinelFailed) reasons.push(diagnose("fail", failRun, timeoutMs, false));
    const ok = passSentinelPassed && failSentinelFailed;
    return { ok, runner, passSentinelPassed, failSentinelFailed, ...(reasons.length ? { reason: reasons.join("; ") } : {}), passRun, failRun };
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
}
