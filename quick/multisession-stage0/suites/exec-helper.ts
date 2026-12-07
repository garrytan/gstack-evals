// Copyright (c) 2026 Garry Tan. MIT License.
// Isolated Bun subprocess helper for deterministic code-contract grading.
// Phase 1 runs inside local Bun subprocesses on trusted dry-run fixtures; Phase 2 live
// model submissions must run inside isolated trial sandboxes/VMs at the outer runner boundary.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface ContractExecOutcome {
  ok: boolean;
  checks: Record<string, boolean>;
  details: string[];
}

const BUN_BIN = process.execPath || "bun";

function rewriteImportsToDynamic(script: string, repoDir: string, outFile: string, nonce: string): string {
  const lines = script.split("\n");
  const importDecls: string[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const mNamed = trimmed.match(/^import\s+\{([^}]+)\}\s+from\s+(['"])([^'"]+)\2\s*;?$/);
    if (mNamed) {
      const specifiers = mNamed[1]!.trim().replace(/\s+as\s+/g, ": ");
      const target = mNamed[3]!.startsWith(".") ? resolve(repoDir, mNamed[3]!) : mNamed[3]!;
      importDecls.push("const { " + specifiers + " } = await import(" + JSON.stringify(target) + ");");
      continue;
    }
    const mDefault = trimmed.match(/^import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2\s*;?$/);
    if (mDefault) {
      const target = mDefault[3]!.startsWith(".") ? resolve(repoDir, mDefault[3]!) : mDefault[3]!;
      importDecls.push("const " + mDefault[1]! + " = (await import(" + JSON.stringify(target) + ")).default;");
      continue;
    }
    bodyLines.push(line);
  }

  const targetPattern = /console\.log\(JSON\.stringify\(([\s\S]*)\)\);?\s*$/;
  let replaced = false;
  const transformedBody = bodyLines.join("\n").replace(targetPattern, (_match, expr: string) => {
    replaced = true;
    return "__emitResult(" + expr + ");";
  });

  if (!replaced) {
    throw new Error("Contract script must end with console.log(JSON.stringify(...))");
  }

  // Capture fs.writeFileSync and JSON.stringify BEFORE importing candidate modules, and write
  // a nonce-sealed envelope with flag "wx" (first write wins) into a separate secret directory.
  return [
    'import { writeFileSync as __origWrite } from "node:fs";',
    "const __origStringify = JSON.stringify.bind(JSON);",
    "const __outPath = " + JSON.stringify(outFile) + ";",
    "const __nonce = " + JSON.stringify(nonce) + ";",
    "let __emitted = false;",
    "function __emitResult(payload: unknown): void {",
    "  if (__emitted) return;",
    "  __emitted = true;",
    '  __origWrite(__outPath, __origStringify({ nonce: __nonce, payload }), { encoding: "utf8", mode: 0o600, flag: "wx" });',
    "}",
    ...importDecls,
    transformedBody,
    "",
  ].join("\n");
}

/**
 * Run an isolated Bun contract-verification script inside repoDir.
 * Places the nonce-sealed result file inside an independent secret temporary directory
 * separate from HOME/TMPDIR/runnerPath, uses first-write-wins wx file output captured
 * before dynamic candidate imports, and requires a non-empty strict-boolean check map
 * with zero exit status and no signal kill.
 */
export function runIsolatedContractCheck(
  repoDir: string,
  script: string,
  timeoutMs: number = 15000,
): ContractExecOutcome {
  const isolatedHome = mkdtempSync(join(tmpdir(), "chk-home-"));
  const resultDir = mkdtempSync(join(tmpdir(), "chk-res-"));
  const runnerToken = randomBytes(12).toString("hex");
  const resultToken = randomBytes(16).toString("hex");
  const resultNonce = randomBytes(16).toString("hex");
  const runnerPath = join(isolatedHome, "runner-" + runnerToken + ".mts");
  const resultPath = join(resultDir, "result-" + resultToken + ".json");

  try {
    let wrappedScript: string;
    try {
      wrappedScript = rewriteImportsToDynamic(script, repoDir, resultPath, resultNonce);
    } catch (err) {
      return {
        ok: false,
        checks: { runtime_exec: false },
        details: [err instanceof Error ? err.message : String(err)],
      };
    }

    writeFileSync(runnerPath, wrappedScript, { encoding: "utf8", mode: 0o600 });

    const res = spawnSync(BUN_BIN, ["run", runnerPath], {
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

    if (existsSync(resultPath)) {
      try {
        const envelope = JSON.parse(readFileSync(resultPath, "utf8")) as unknown;
        if (
          envelope &&
          typeof envelope === "object" &&
          !Array.isArray(envelope) &&
          (envelope as { nonce?: unknown }).nonce === resultNonce &&
          (envelope as { payload?: unknown }).payload &&
          typeof (envelope as { payload?: unknown }).payload === "object" &&
          !Array.isArray((envelope as { payload?: unknown }).payload)
        ) {
          const obj = (envelope as { payload: { checks?: unknown; details?: unknown } }).payload;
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
        (res.stderr || res.stdout || "no contract result written").trim().slice(0, 500),
      ],
    };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
    rmSync(resultDir, { recursive: true, force: true });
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
