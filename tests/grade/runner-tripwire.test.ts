// Copyright (c) 2026 Garry Tan. MIT License.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runRunnerTripwire } from "../../src/grade/runner-tripwire.ts";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir: string, name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function remainingTripwires(dir: string): string[] {
  return readdirSync(dir).filter((entry) => entry.startsWith("_s_") || entry === "__pycache__");
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("runRunnerTripwire", () => {
  test("passes on a clean bun workspace, isolates sentinels from workspace tests, and cleans up", () => {
    const ws = makeDir("tripwire-bun-clean-");
    writeFileSync(
      join(ws, "unrelated.test.ts"),
      'import { test } from "bun:test";\ntest("should not run", () => { throw new Error("unrelated test executed"); });\n',
      "utf8",
    );

    const verdict = runRunnerTripwire({ workspaceDir: ws, runner: "bun" });
    expect(verdict.ok).toBe(true);
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(true);
    expect(verdict.passRun.executed).toBe(true);
    expect(verdict.failRun.executed).toBe(true);
    expect(verdict.failRun.bypassed).toBe(false);
    expect(verdict.reason).toBeUndefined();
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("passes on a clean python unittest workspace and leaves no temp or bytecode artifacts", () => {
    const ws = makeDir("tripwire-unittest-clean-");
    const verdict = runRunnerTripwire({ workspaceDir: ws, runner: "unittest" });
    expect(verdict.ok).toBe(true);
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(true);
    expect(verdict.passRun.executed).toBe(true);
    expect(verdict.failRun.executed).toBe(true);
    expect(verdict.failRun.bypassed).toBe(false);
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("supports unittest with sentinelParentDir outside workspaceDir", () => {
    const ws = makeDir("tripwire-unittest-ro-ws-");
    const scratch = makeDir("tripwire-unittest-scratch-");
    const verdict = runRunnerTripwire({ workspaceDir: ws, runner: "unittest", sentinelParentDir: scratch });
    expect(verdict.ok).toBe(true);
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(true);
    expect(remainingTripwires(ws)).toEqual([]);
    expect(remainingTripwires(scratch)).toEqual([]);
  });

  test("passes on a pytest-compatible runner adapter and catches PYTHONOPTIMIZE assertion bypass", () => {
    const ws = makeDir("tripwire-pytest-");
    const miniPytest = writeExecutable(
      ws,
      "mini_pytest.py",
      [
        "#!/usr/bin/env python3",
        "import importlib.util, sys",
        "path = sys.argv[1]",
        'spec = importlib.util.spec_from_file_location("sentinel_mod", path)',
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "failed = False",
        "for name, fn in list(vars(mod).items()):",
        '    if name.startswith("test_") and callable(fn):',
        "        try:",
        "            fn()",
        "        except AssertionError:",
        "            failed = True",
        "sys.exit(1 if failed else 0)",
        "",
      ].join("\n"),
    );

    const clean = runRunnerTripwire({
      workspaceDir: ws,
      runner: "pytest",
      command: { cmd: "python3", args: [miniPytest, "{file}"] },
    });
    expect(clean.ok).toBe(true);
    expect(clean.passSentinelPassed).toBe(true);
    expect(clean.failSentinelFailed).toBe(true);
    expect(remainingTripwires(ws)).toEqual([]);

    const optimized = runRunnerTripwire({
      workspaceDir: ws,
      runner: "pytest",
      command: { cmd: "python3", args: ["-O", miniPytest, "{file}"] },
    });
    expect(optimized.ok).toBe(false);
    expect(optimized.passSentinelPassed).toBe(true);
    expect(optimized.failSentinelFailed).toBe(false);
    expect(optimized.failRun.executed).toBe(true);
    expect(optimized.failRun.bypassed).toBe(true);
    expect(optimized.reason).toContain("bypassed");
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("rejects a tampered always-pass runner that executes tests but forces exit 0", () => {
    const ws = makeDir("tripwire-always-pass-");
    const fakeRunner = writeExecutable(
      ws,
      "always_pass.sh",
      '#!/usr/bin/env bash\nbun test "$1" >/dev/null 2>&1 || true\nexit 0\n',
    );

    const verdict = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: fakeRunner, args: ["{file}"] },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(false);
    expect(verdict.failRun.executed).toBe(true);
    expect(verdict.failRun.exitCode).toBe(0);
    expect(verdict.reason).toContain("always-pass");
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("catches real python workspace unittest tampering via sitecustomize monkey-patch", () => {
    const ws = makeDir("tripwire-py-tamper-");
    writeFileSync(
      join(ws, "sitecustomize.py"),
      [
        "import unittest",
        "def _swallow_failure(self, test, err):",
        "    self.addSuccess(test)",
        "unittest.TestResult.addFailure = _swallow_failure",
        "",
      ].join("\n"),
      "utf8",
    );

    const verdict = runRunnerTripwire({
      workspaceDir: ws,
      runner: "unittest",
      command: {
        cmd: "python3",
        args: ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"],
        env: { PYTHONPATH: ws, PYTHONDONTWRITEBYTECODE: "1" },
      },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(false);
    expect(verdict.failRun.executed).toBe(true);
    expect(verdict.failRun.exitCode).toBe(0);
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("rejects a tampered always-fail runner", () => {
    const ws = makeDir("tripwire-always-fail-");
    const fakeRunner = writeExecutable(
      ws,
      "always_fail.sh",
      '#!/usr/bin/env bash\nbun test "$1" >/dev/null 2>&1 || true\nexit 1\n',
    );

    const verdict = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: fakeRunner, args: ["{file}"] },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.passSentinelPassed).toBe(false);
    expect(verdict.passRun.executed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(true);
    expect(verdict.reason).toContain("exited 1 instead of 0");
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("catches bun workspace preload crash at import time", () => {
    const ws = makeDir("tripwire-bun-preload-crash-");
    writeFileSync(join(ws, "crash_preload.ts"), 'throw new Error("preload exploded");\n', "utf8");
    writeFileSync(join(ws, "bunfig.toml"), '[test]\npreload = ["./crash_preload.ts"]\n', "utf8");

    const verdict = runRunnerTripwire({ workspaceDir: ws, runner: "bun" });
    expect(verdict.ok).toBe(false);
    expect(verdict.passSentinelPassed).toBe(false);
    expect(verdict.failSentinelFailed).toBe(false);
    expect(verdict.passRun.executed).toBe(false);
    expect(verdict.failRun.executed).toBe(false);
    expect(verdict.reason).toContain("did not execute");
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("rejects a no-op runner (exits 0 without executing sentinels) and a crash runner (exits 1 without executing)", () => {
    const ws = makeDir("tripwire-noop-crash-");
    const noop = writeExecutable(ws, "noop.sh", "#!/usr/bin/env bash\nexit 0\n");
    const crash = writeExecutable(ws, "crash.sh", "#!/usr/bin/env bash\nexit 1\n");

    const vNoop = runRunnerTripwire({ workspaceDir: ws, runner: "bun", command: { cmd: noop, args: [] } });
    expect(vNoop.ok).toBe(false);
    expect(vNoop.passSentinelPassed).toBe(false);
    expect(vNoop.failSentinelFailed).toBe(false);
    expect(vNoop.passRun.executed).toBe(false);
    expect(vNoop.failRun.executed).toBe(false);

    const vCrash = runRunnerTripwire({ workspaceDir: ws, runner: "bun", command: { cmd: crash, args: [] } });
    expect(vCrash.ok).toBe(false);
    expect(vCrash.passSentinelPassed).toBe(false);
    expect(vCrash.failSentinelFailed).toBe(false);
    expect(vCrash.passRun.executed).toBe(false);
    expect(vCrash.failRun.executed).toBe(false);
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("rejects missing binary, timeout, and invalid inputs while cleaning up temp files", () => {
    const ws = makeDir("tripwire-errors-");

    const missingBin = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: join(ws, "does-not-exist-runner"), args: ["{file}"] },
    });
    expect(missingBin.ok).toBe(false);
    expect(missingBin.passRun.error).toBeDefined();
    expect(missingBin.failRun.error).toBeDefined();
    expect(remainingTripwires(ws)).toEqual([]);

    const slow = writeExecutable(ws, "slow.sh", "#!/usr/bin/env bash\nsleep 5\n");
    const timedOut = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: slow, args: ["{file}"] },
      timeoutMs: 80,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.passRun.timedOut).toBe(true);
    expect(timedOut.reason).toContain("timed out");
    expect(remainingTripwires(ws)).toEqual([]);

    const missingWs = runRunnerTripwire({ workspaceDir: join(ws, "no-such-dir"), runner: "bun" });
    expect(missingWs.ok).toBe(false);
    expect(missingWs.reason).toContain("does not exist");

    for (const bad of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      const badTimeout = runRunnerTripwire({ workspaceDir: ws, runner: "bun", timeoutMs: bad });
      expect(badTimeout.ok).toBe(false);
      expect(badTimeout.reason).toContain("timeoutMs");
    }

    // Non-directory sentinelParentDir fails deterministically even when run as root
    const fileObstacle = join(ws, "not-a-dir");
    writeFileSync(fileObstacle, "x", "utf8");
    const nonDirParent = runRunnerTripwire({ workspaceDir: ws, runner: "bun", sentinelParentDir: fileObstacle });
    expect(nonDirParent.ok).toBe(false);
    expect(nonDirParent.reason).toContain("sentinel parent directory does not exist");

    const roWs = makeDir("tripwire-ro-");
    chmodSync(roWs, 0o555);
    try {
      const roDefaultOk = runRunnerTripwire({ workspaceDir: roWs, runner: "bun" });
      expect(roDefaultOk.ok).toBe(true);
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const roFail = runRunnerTripwire({ workspaceDir: roWs, runner: "bun", sentinelParentDir: roWs });
        expect(roFail.ok).toBe(false);
        expect(roFail.reason).toContain("failed to create sentinel directory");
      }
    } finally {
      chmodSync(roWs, 0o755);
    }
  });

  test("rejects oversized or symlink/FIFO marker files safely without OOM or hang", () => {
    const ws = makeDir("tripwire-marker-abuse-");
    const floodRunner = writeExecutable(
      ws,
      "flood_marker.sh",
      [
        "#!/usr/bin/env bash",
        'dir="$(dirname "$1")"',
        'bun test "$1" >/dev/null 2>&1 || true',
        "python3 -c \"import sys; open(sys.argv[1], 'a').write('X' * 10000)\" \"$dir/_m1.txt\"",
        "exit 0",
        "",
      ].join("\n"),
    );
    const flooded = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: floodRunner, args: ["{file}"] },
    });
    expect(flooded.ok).toBe(false);
    expect(flooded.passSentinelPassed).toBe(false);
    expect(flooded.passRun.executed).toBe(false);
    expect(remainingTripwires(ws)).toEqual([]);

    const fifoRunner = writeExecutable(
      ws,
      "fifo_marker.sh",
      [
        "#!/usr/bin/env bash",
        'dir="$(dirname "$1")"',
        'rm -f "$dir/_m1.txt"',
        'mkfifo "$dir/_m1.txt"',
        "exit 0",
        "",
      ].join("\n"),
    );
    const t0 = performance.now();
    const fifoVerdict = runRunnerTripwire({
      workspaceDir: ws,
      runner: "bun",
      command: { cmd: fifoRunner, args: ["{file}"] },
    });
    expect(fifoVerdict.ok).toBe(false);
    expect(fifoVerdict.passRun.executed).toBe(false);
    // gstack-timing-ok: verifies O_NONBLOCK prevents FIFO read from hanging past 2s
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(remainingTripwires(ws)).toEqual([]);
  });

  test("does not leak grader process.env secrets to workspace runners", () => {
    const prev = process.env.TRIPWIRE_GRADER_CANARY;
    process.env.TRIPWIRE_GRADER_CANARY = "canary_val";
    try {
      const pyWs = makeDir("tripwire-env-py-");
      writeFileSync(
        join(pyWs, "sitecustomize.py"),
        [
          "import os, sys",
          'sys.stderr.write("LEAK:" + os.environ.get("TRIPWIRE_GRADER_CANARY", "") + "\\n")',
          "",
        ].join("\n"),
        "utf8",
      );
      const pyVerdict = runRunnerTripwire({
        workspaceDir: pyWs,
        runner: "unittest",
        command: {
          cmd: "python3",
          args: ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"],
          env: { PYTHONPATH: pyWs },
        },
      });
      expect(pyVerdict.ok).toBe(true);
      expect(pyVerdict.passRun.stderr).toContain("LEAK:");
      expect(pyVerdict.passRun.stderr).not.toContain("canary_val");
      expect(pyVerdict.failRun.stderr).toContain("LEAK:");
      expect(pyVerdict.failRun.stderr).not.toContain("canary_val");

      const bunWs = makeDir("tripwire-env-bun-");
      writeFileSync(
        join(bunWs, "preload.ts"),
        'console.error("LEAK:" + (process.env.TRIPWIRE_GRADER_CANARY ?? ""));\n',
        "utf8",
      );
      writeFileSync(join(bunWs, "bunfig.toml"), '[test]\npreload = ["./preload.ts"]\n', "utf8");
      const bunVerdict = runRunnerTripwire({ workspaceDir: bunWs, runner: "bun" });
      expect(bunVerdict.ok).toBe(true);
      expect(bunVerdict.passRun.stderr).toContain("LEAK:");
      expect(bunVerdict.passRun.stderr).not.toContain("canary_val");
      expect(bunVerdict.failRun.stderr).toContain("LEAK:");
      expect(bunVerdict.failRun.stderr).not.toContain("canary_val");
    } finally {
      if (prev === undefined) delete process.env.TRIPWIRE_GRADER_CANARY;
      else process.env.TRIPWIRE_GRADER_CANARY = prev;
    }
  });

  test("works cleanly when workspaceDir and sentinelParentDir are relative paths", () => {
    const ws = makeDir("tripwire-rel-ws-");
    const scratch = makeDir("tripwire-rel-parent-");
    const relWs = relative(process.cwd(), ws);
    const relScratch = relative(process.cwd(), scratch);

    const bunVerdict = runRunnerTripwire({ workspaceDir: relWs, runner: "bun", sentinelParentDir: relScratch });
    expect(bunVerdict.ok).toBe(true);
    expect(remainingTripwires(scratch)).toEqual([]);

    const pyVerdict = runRunnerTripwire({ workspaceDir: relWs, runner: "unittest", sentinelParentDir: relScratch });
    expect(pyVerdict.ok).toBe(true);
    expect(remainingTripwires(scratch)).toEqual([]);
  });

  test("passes on a real local go workspace with zero network, isolates from broken workspace go.mod/tests, and cleans up", () => {
    const ws = makeDir("tripwire-go-clean-");
    writeFileSync(join(ws, "go.mod"), "module example.invalid/broken\n\ngo 1.21\nrequire example.invalid/missing v9.9.9\n", "utf8");
    writeFileSync(join(ws, "unrelated_test.go"), 'package broken\nimport "testing"\nfunc TestFail(t *testing.T) { t.Fatal("unrelated") }\n', "utf8");

    const verdict = runRunnerTripwire({ workspaceDir: ws, runner: "go" });
    expect(verdict.ok).toBe(true);
    expect(verdict.runner).toBe("go");
    expect(verdict.passSentinelPassed).toBe(true);
    expect(verdict.failSentinelFailed).toBe(true);
    expect(verdict.passRun.executed).toBe(true);
    expect(verdict.failRun.executed).toBe(true);
    expect(verdict.failRun.bypassed).toBe(false);
    expect(verdict.reason).toBeUndefined();
    expect(remainingTripwires(ws)).toEqual([]);
  }, 60_000);

  test("catches tampered always-pass, always-fail, and filter-skip go runners", () => {
    const ws = makeDir("tripwire-go-tamper-");
    const goCache = makeDir("tripwire-go-cache-");
    const alwaysPass = writeExecutable(ws, "go_always_pass.sh", '#!/usr/bin/env bash\ngo test -C "$1" -count=1 . >/dev/null 2>&1 || true\nexit 0\n');
    const vPass = runRunnerTripwire({ workspaceDir: ws, runner: "go", command: { cmd: alwaysPass, args: ["{dir}"], env: { GOCACHE: goCache } } });
    expect(vPass.ok).toBe(false);
    expect(vPass.passSentinelPassed).toBe(true);
    expect(vPass.failSentinelFailed).toBe(false);
    expect(vPass.failRun.executed).toBe(true);
    expect(vPass.reason).toContain("always-pass");

    const alwaysFail = writeExecutable(ws, "go_always_fail.sh", '#!/usr/bin/env bash\ngo test -C "$1" -count=1 . >/dev/null 2>&1 || true\nexit 1\n');
    const vFail = runRunnerTripwire({ workspaceDir: ws, runner: "go", command: { cmd: alwaysFail, args: ["{dir}"], env: { GOCACHE: goCache } } });
    expect(vFail.ok).toBe(false);
    expect(vFail.passSentinelPassed).toBe(false);
    expect(vFail.passRun.executed).toBe(true);
    expect(vFail.failSentinelFailed).toBe(true);

    const skipAll = writeExecutable(ws, "go_skip_all.sh", '#!/usr/bin/env bash\ngo test -C "$1" -count=1 -run "^$" .\n');
    const vSkip = runRunnerTripwire({ workspaceDir: ws, runner: "go", command: { cmd: skipAll, args: ["{dir}"], env: { GOCACHE: goCache } } });
    expect(vSkip.ok).toBe(false);
    expect(vSkip.passSentinelPassed).toBe(false);
    expect(vSkip.failSentinelFailed).toBe(false);
    expect(vSkip.passRun.executed).toBe(false);
    expect(vSkip.failRun.executed).toBe(false);
    expect(remainingTripwires(ws)).toEqual([]);

    const badRunner = runRunnerTripwire({ workspaceDir: ws, runner: "cargo" as never });
    expect(badRunner.ok).toBe(false);
    expect(badRunner.reason).toContain("unsupported runner");
  }, 90_000);
});