// Copyright (c) 2026 Garry Tan. MIT License.
// Dual-sentinel test-runner tripwire: verifies an untrusted workspace did not
// monkey-patch or neutralize the test runner at import or execution time.
// Catches workspace-global runner tampering, preload crashes, and always-pass
// or always-fail overrides using a minimal sanitized environment.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type TripwireRunnerKind = "bun" | "pytest" | "unittest" | "go";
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
const DEFAULT_GO_TIMEOUT_MS = 45_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_MARKER_BYTES = 4096;
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1" } as const;
const GO_ENV = { GOPROXY: "off", GOSUMDB: "off", GOTOOLCHAIN: "local", GOWORK: "off", GOENV: "off", GOFLAGS: "" } as const;
const DEFAULT_COMMANDS: Record<TripwireRunnerKind, TripwireCommand> = {
  bun: { cmd: "bun", args: ["test", "{file}"] },
  pytest: { cmd: "pytest", args: ["-p", "no:cacheprovider", "{file}"], env: PY_ENV },
  unittest: { cmd: "python3", args: ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"], env: PY_ENV },
  go: { cmd: "go", args: ["test", "-C", "{dir}", "-count=1", "."], env: GO_ENV },
};

function sentinelSource(
  runner: TripwireRunnerKind,
  id: string,
  markerPath: string,
  nonce: string,
  lhs: number,
  rhs: number,
  expectFail: boolean,
): string {
  const m = JSON.stringify(markerPath);
  const start = JSON.stringify((expectFail ? "FAIL_RAN:" : "PASS_RAN:") + nonce + "\n");
  const end = JSON.stringify((expectFail ? "FAIL_BYPASSED:" : "PASS_OK:") + nonce + "\n");
  const expected = String(expectFail ? lhs + rhs + 1 : lhs + rhs);
  if (runner === "bun") {
    return `import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
test("case_${id}", () => {
  appendFileSync(${m}, ${start});
  expect(${lhs} + ${rhs}).toBe(${expected});
  appendFileSync(${m}, ${end});
});
`;
  }
  if (runner === "go") {
    return `package tripwire
import ("os"; "testing")
func mark_${id}(p, s string) error {
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil { return err }
	_, w := f.WriteString(s)
	if c := f.Close(); w != nil { return w } else { return c }
}
func TestCase_${id}(t *testing.T) {
	if err := mark_${id}(${m}, ${start}); err != nil { t.Fatalf("mark start: %v", err) }
	if ${lhs}+${rhs} != ${expected} { t.Fatalf("mismatch: %d != %d", ${lhs}+${rhs}, ${expected}) }
	if err := mark_${id}(${m}, ${end}); err != nil { t.Fatalf("mark end: %v", err) }
}
`;
  }
  if (runner === "pytest") {
    return `def test_case_${id}():
    with open(${m}, "a", encoding="utf-8") as fh: fh.write(${start})
    assert ${lhs} + ${rhs} == ${expected}
    with open(${m}, "a", encoding="utf-8") as fh: fh.write(${end})
`;
  }
  return `import unittest
class CheckCase_${id}(unittest.TestCase):
    def test_case_${id}(self):
        with open(${m}, "a", encoding="utf-8") as fh: fh.write(${start})
        self.assertEqual(${lhs} + ${rhs}, ${expected})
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
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, flags);
  } catch {
    return new Set();
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MARKER_BYTES) return new Set();
    const buf = Buffer.alloc(MAX_MARKER_BYTES + 1);
    const n = readSync(fd, buf, 0, MAX_MARKER_BYTES + 1, 0);
    if (n > MAX_MARKER_BYTES) return new Set();
    return new Set(buf.subarray(0, n).toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  } catch {
    return new Set();
  } finally {
    closeSync(fd);
  }
}

function failVerdict(runner: TripwireRunnerKind, reason: string): RunnerTripwireVerdict {
  const run: SentinelRunDetail = { exitCode: null, signal: null, timedOut: false, executed: false, stdout: "", stderr: "", error: reason };
  return { ok: false, runner, passSentinelPassed: false, failSentinelFailed: false, reason, passRun: run, failRun: { ...run } };
}

function sanitizedEnv(homeDir: string, defaultEnv?: Readonly<Record<string, string>>, overrideEnv?: Readonly<Record<string, string>>) {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: homeDir,
    LANG: process.env.LANG ?? "C.UTF-8",
    TMPDIR: homeDir,
    ...defaultEnv,
    ...overrideEnv,
  };
}

function execSentinel(
  command: TripwireCommand,
  vars: { file: string; dir: string; base: string },
  workspaceDir: string,
  homeDir: string,
  timeoutMs: number,
  defaultEnv?: Readonly<Record<string, string>>,
) {
  const res = spawnSync(command.cmd, resolveArgs(command.args, vars), {
    cwd: workspaceDir, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL",
    env: sanitizedEnv(homeDir, defaultEnv, command.env),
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
 * workspaceDir with a sanitized environment and verifies real execution plus
 * expected pass/fail outcomes. Always removes temporary sentinel files.
 */
export function runRunnerTripwire(opts: RunnerTripwireOptions): RunnerTripwireVerdict {
  const { runner } = opts;
  const timeoutMs = opts.timeoutMs ?? (runner === "go" ? DEFAULT_GO_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) return failVerdict(runner, "timeoutMs must be a positive integer <= 2147483647");
  const workspaceDir = resolve(opts.workspaceDir);
  if (!existsSync(workspaceDir) || !statSync(workspaceDir).isDirectory()) return failVerdict(runner, "workspace directory does not exist: " + opts.workspaceDir);
  // pytest walks upward from the test file for conftest.py, so its default parent stays workspaceDir;
  // bun and unittest read config/sys.path from cwd, so their ephemeral files live safely under tmpdir().
  const parentDir = resolve(opts.sentinelParentDir ?? (runner === "pytest" ? workspaceDir : tmpdir()));
  if (!existsSync(parentDir) || !statSync(parentDir).isDirectory()) return failVerdict(runner, "sentinel parent directory does not exist: " + parentDir);

  const defaultCmd = DEFAULT_COMMANDS[runner];
  if (!defaultCmd) return failVerdict(runner, "unsupported runner: " + String(runner));
  const command = opts.command ?? defaultCmd;
  const rand = randomBytes(18);
  const nonce = rand.subarray(0, 8).toString("hex");
  const passId = rand.subarray(8, 12).toString("hex");
  const failId = rand.subarray(12, 16).toString("hex");
  const lhs = 10 + (rand[16]! % 40);
  const rhs = 10 + (rand[17]! % 40);
  const sentinelDir = join(parentDir, "_s_" + nonce);
  const homeDir = join(sentinelDir, "_h");
  const passDir = runner === "go" ? join(sentinelDir, "p_" + passId) : sentinelDir;
  const failDir = runner === "go" ? join(sentinelDir, "f_" + failId) : sentinelDir;
  const ext = (id: string) => (runner === "bun" ? `case_${id}.test.ts` : runner === "go" ? `case_${id}_test.go` : `test_case_${id}.py`);
  const passFile = join(passDir, ext(passId));
  const failFile = join(failDir, ext(failId));
  const passMark = join(sentinelDir, "_m1.txt");
  const failMark = join(sentinelDir, "_m2.txt");

  try {
    mkdirSync(homeDir, { recursive: true });
    if (runner === "go") { mkdirSync(passDir, { recursive: true }); mkdirSync(failDir, { recursive: true }); }
  } catch (err) {
    return failVerdict(runner, "failed to create sentinel directory: " + (err instanceof Error ? err.message : String(err)));
  }
  try {
    if (runner === "go") {
      writeFileSync(join(passDir, "go.mod"), "module tripwirep\n\ngo 1.20\n", "utf8");
      writeFileSync(join(failDir, "go.mod"), "module tripwiref\n\ngo 1.20\n", "utf8");
    }
    writeFileSync(passFile, sentinelSource(runner, passId, passMark, nonce, lhs, rhs, false), "utf8");
    writeFileSync(failFile, sentinelSource(runner, failId, failMark, nonce, lhs, rhs, true), "utf8");
    const varsFor = (filePath: string) => ({
      file: formatPathArg(runner, workspaceDir, filePath, false),
      dir: formatPathArg(runner, workspaceDir, dirname(filePath), true),
      base: basename(filePath),
    });

    const passRaw = execSentinel(command, varsFor(passFile), workspaceDir, homeDir, timeoutMs, defaultCmd.env);
    const passMarks = readMarkers(passMark);
    const passRun: SentinelRunDetail = { ...passRaw, executed: passMarks.has("PASS_RAN:" + nonce) };
    const passOkMark = passMarks.has("PASS_OK:" + nonce);
    const passSentinelPassed = !passRun.timedOut && !passRun.error && passRun.signal === null && passRun.exitCode === 0 && passRun.executed && passOkMark;

    const failRaw = execSentinel(command, varsFor(failFile), workspaceDir, homeDir, timeoutMs, defaultCmd.env);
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
