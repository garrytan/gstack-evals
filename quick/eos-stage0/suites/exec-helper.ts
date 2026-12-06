// Copyright (c) 2026 Garry Tan. MIT License.
// Isolated Bun subprocess helper for deterministic code-contract grading.
import { spawnSync } from "node:child_process";

export interface ContractExecOutcome {
  ok: boolean;
  checks: Record<string, boolean>;
  details: string[];
}

const BUN_BIN = process.execPath || "bun";

/**
 * Run an isolated Bun contract-verification script inside repoDir.
 * The script must print a single JSON line: { "checks": { ... }, "details": [...] }.
 */
export function runIsolatedContractCheck(
  repoDir: string,
  script: string,
  timeoutMs: number = 15000,
): ContractExecOutcome {
  const res = spawnSync(BUN_BIN, ["-e", script], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: timeoutMs,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      LANG: "C",
    },
  });

  if (res.error) {
    return {
      ok: false,
      checks: { runtime_exec: false },
      details: ["Contract runner error: " + res.error.message],
    };
  }

  const lines = (res.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1];

  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as {
        checks?: Record<string, boolean>;
        details?: string[];
      };
      if (parsed && parsed.checks && typeof parsed.checks === "object") {
        const allPass = Object.values(parsed.checks).every(Boolean) && res.status === 0;
        return {
          ok: allPass,
          checks: parsed.checks,
          details: Array.isArray(parsed.details) ? parsed.details : [],
        };
      }
    } catch {
      // Fall through to structured error reporting below.
    }
  }

  return {
    ok: false,
    checks: { runtime_exec: false },
    details: [
      "Contract check exited with status " + String(res.status),
      (res.stderr || res.stdout || "no output").trim().slice(0, 500),
    ],
  };
}

/** Run bun test inside repoDir for specific test path(s). */
export function runRepoBunTests(
  repoDir: string,
  testPaths: readonly string[] = [],
  timeoutMs: number = 20000,
): { passed: boolean; output: string } {
  const res = spawnSync(BUN_BIN, ["test", ...testPaths], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: timeoutMs,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      LANG: "C",
    },
  });
  return {
    passed: res.status === 0,
    output: ((res.stdout ?? "") + "\n" + (res.stderr ?? "")).trim(),
  };
}
