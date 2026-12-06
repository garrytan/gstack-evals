// Copyright (c) 2026 Garry Tan. MIT License.
// Isolated Bun subprocess helper for deterministic code-contract grading.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ContractExecOutcome {
  ok: boolean;
  checks: Record<string, boolean>;
  details: string[];
}

const BUN_BIN = process.execPath || "bun";

function injectSentinelEmitter(script: string, sentinel: string): string {
  const lines = script.split("\n");
  let lastImportIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (/^import\s/.test(trimmed)) lastImportIdx = i;
  }

  // Replace the final console.log(JSON.stringify(...)) call with a sentinel-prefixed emitter
  // using a module-private random token inaccessible to imported candidate code.
  const targetPattern = /console\.log\(JSON\.stringify\(([\s\S]*)\)\);?\s*$/;
  let replaced = false;
  const full = lines.join("\n");
  const transformed = full.replace(targetPattern, (_match, expr: string) => {
    replaced = true;
    return 'process.stdout.write("\\n" + __GSTACK_CONTRACT_SENTINEL__ + JSON.stringify(' + expr + ') + "\\n");';
  });

  if (!replaced) {
    throw new Error("Contract script must end with console.log(JSON.stringify(...))");
  }

  const outLines = transformed.split("\n");
  const decl = "const __GSTACK_CONTRACT_SENTINEL__ = " + JSON.stringify(sentinel) + ";";
  outLines.splice(lastImportIdx + 1, 0, decl);
  return outLines.join("\n");
}

/**
 * Run an isolated Bun contract-verification script inside repoDir.
 * Enforces isolated HOME, non-empty strict-boolean check maps, zero exit status,
 * no signal termination, and a private per-run sentinel so imported candidate stdout
 * cannot spoof contract results.
 */
export function runIsolatedContractCheck(
  repoDir: string,
  script: string,
  timeoutMs: number = 15000,
): ContractExecOutcome {
  const sentinel = "__GSTACK_CONTRACT_" + randomBytes(12).toString("hex") + "__";
  let wrappedScript: string;
  try {
    wrappedScript = injectSentinelEmitter(script, sentinel);
  } catch (err) {
    return {
      ok: false,
      checks: { runtime_exec: false },
      details: [err instanceof Error ? err.message : String(err)],
    };
  }

  const isolatedHome = mkdtempSync(join(tmpdir(), "chk-home-"));
  try {
    const res = spawnSync(BUN_BIN, ["-e", wrappedScript], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: isolatedHome,
        TMPDIR: isolatedHome,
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
    if (res.signal) {
      return {
        ok: false,
        checks: { runtime_exec: false },
        details: ["Contract check terminated by signal " + String(res.signal)],
      };
    }

    const lines = (res.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const sentinelLines = lines.filter((l) => l.startsWith(sentinel));
    const sentinelLine = sentinelLines[sentinelLines.length - 1];

    if (sentinelLine) {
      const jsonPayload = sentinelLine.slice(sentinel.length);
      try {
        const parsed = JSON.parse(jsonPayload) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as { checks?: unknown; details?: unknown };
          if (obj.checks && typeof obj.checks === "object" && !Array.isArray(obj.checks)) {
            const entries = Object.entries(obj.checks as Record<string, unknown>);
            if (entries.length === 0) {
              return {
                ok: false,
                checks: { runtime_exec: false },
                details: ["Contract check emitted an empty checks map"],
              };
            }
            const normalizedChecks: Record<string, boolean> = {};
            let allStrictBooleans = true;
            for (const [k, v] of entries) {
              if (typeof v !== "boolean") {
                allStrictBooleans = false;
                normalizedChecks[k] = false;
              } else {
                normalizedChecks[k] = v;
              }
            }
            const details = Array.isArray(obj.details)
              ? obj.details.filter((d): d is string => typeof d === "string")
              : [];
            if (!allStrictBooleans) {
              details.push("Contract check emitted non-boolean check value(s)");
            }
            const allPass =
              res.status === 0 &&
              allStrictBooleans &&
              Object.values(normalizedChecks).every((v) => v === true);
            return {
              ok: allPass,
              checks: normalizedChecks,
              details,
            };
          }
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
        (res.stderr || res.stdout || "no sentinel output").trim().slice(0, 500),
      ],
    };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

/** Run bun test inside repoDir for specific test path(s) with an isolated HOME. */
export function runRepoBunTests(
  repoDir: string,
  testPaths: readonly string[] = [],
  timeoutMs: number = 20000,
): { passed: boolean; output: string } {
  const isolatedHome = mkdtempSync(join(tmpdir(), "tst-home-"));
  try {
    const res = spawnSync(BUN_BIN, ["test", ...testPaths], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: isolatedHome,
        TMPDIR: isolatedHome,
        LANG: "C",
      },
    });
    return {
      passed: !res.error && !res.signal && res.status === 0,
      output: ((res.stdout ?? "") + "\n" + (res.stderr ?? "") + (res.error ? "\n" + res.error.message : "")).trim(),
    };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}
