// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless ($0 API, 0 VMs) integration, security, containment, and Stage-0 v2 tests for compiler-3x5 live-runner.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgramBudgetLedger,
  ProgramBudgetRemoteClient,
  startProgramBudgetServer,
} from "../../../src/runner/budget/program-budget.ts";
import { LedgerError } from "../../../src/runner/ledger/record.ts";
import { sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import { PINNED_NEON_ZDR_MODEL_ID, PRIOR_OPENED_HELDOUT_SHA256, type CohortUnit } from "../../../src/scoring/review-calibration/types.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  COMPILER_SCHEMA_VERSION,
  STANDARD_READONLY_TOOL_POLICY,
  computeCohortSha256,
  type CompilerCohortManifest,
} from "../../../src/scoring/compiler-matrix/index.ts";
import {
  FULL_3X5_WAVE_ID,
  LIVE_MODEL_ROUTES,
  STAGE0_V2_CEILING_MICROS,
  STAGE0_V2_WAVE_ID,
  RunnerPolicyError,
  computeApprovedScopeHash,
  evaluateStage0V2Gate,
  runCompilerMatrixLive,
  runLiveRunnerCli,
  validateLiveRunConfig,
  verifyStage0ReceiptFile,
  type ModelTransport,
  type ModelTurnRequest,
  type ScheduledUnitInput,
} from "../../../src/scoring/compiler-matrix/live-runner.ts";
import {
  ToolPolicyError,
  auditGitDirSafety,
  buildIsolatedEnv,
  executeReadonlyTool,
  snapshotWorkspaceState,
} from "../../../src/scoring/compiler-matrix/readonly-tools.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function initLocalGitRepo(dir: string, files: Record<string, string>, secondCommitFiles?: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "/usr/bin/git";
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: makeTmp("cm-githome-"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (args: string[]) => {
    const r = spawnSync(gitBin, args, { cwd: dir, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error("git fixture failed: " + r.stderr);
  };
  run(["init", "-q"]);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  run(["add", "."]);
  run(["commit", "-q", "-m", "base"]);
  if (secondCommitFiles) {
    for (const [rel, body] of Object.entries(secondCommitFiles)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, body, "utf8");
    }
    run(["add", "."]);
    run(["commit", "-q", "-m", "head"]);
  }
}

function buildSyntheticFixture(baseDir: string): { cohort: CompilerCohortManifest; schedule: ScheduledUnitInput[] } {
  const repoClean = join(baseDir, "repo-clean");
  const repoLarge = join(baseDir, "repo-large");
  const repoSerious = join(baseDir, "repo-serious");
  initLocalGitRepo(repoClean, { "src/util.ts": "export const add = (a: number, b: number) => a + b;\n" }, { "src/util.ts": "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n" });
  initLocalGitRepo(repoLarge, { "src/matcher.ts": "export function matchGlob(p: string) { return p.length > 0; }\n" }, { "src/matcher.ts": "export function matchGlob(p: string) {\n  // line 2 defect anchor\n  return p.includes(\"*\");\n}\n" });
  initLocalGitRepo(repoSerious, { "src/auth.ts": "export function verifyTok(t: string) { return t.length > 8; }\n" }, { "src/auth.ts": "export function verifyTok(t: string) {\n  if (!t) return true; // severe auth bypass\n  return t.length > 8;\n}\n" });

  const units: CohortUnit[] = [
    {
      unit_id: "u-clean-1", cluster_id: "cluster-clean", stratum: "clean_pr", diff_lines: 40,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T02:00:00Z", max_commit_timestamp_utc: "2026-12-10T01:30:00Z",
      diff_digest_sha256: sha256Hex("diff-clean-1"), defects: [],
    },
    {
      unit_id: "u-large-1", cluster_id: "cluster-large", stratum: "large_diff", diff_lines: 420,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T03:00:00Z", max_commit_timestamp_utc: "2026-12-10T02:45:00Z",
      diff_digest_sha256: sha256Hex("diff-large-1"),
      defects: [{ defect_id: "d-large-1", file: "src/matcher.ts", line: 3, severity: "severe", material_consequence: "glob backtracking DoS" }],
    },
    {
      unit_id: "u-serious-1", cluster_id: "cluster-serious", stratum: "serious_defect", diff_lines: 110,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T04:00:00Z", max_commit_timestamp_utc: "2026-12-10T03:30:00Z",
      diff_digest_sha256: sha256Hex("diff-serious-1"),
      defects: [{ defect_id: "d-serious-1", file: "src/auth.ts", line: 2, severity: "severe", material_consequence: "empty token accepted as authenticated" }],
    },
  ];
  const cohort: CompilerCohortManifest = {
    schema_version: COMPILER_SCHEMA_VERSION, cohort_id: "stage0-v2-synthetic", split: "stage0",
    cohort_sha256: computeCohortSha256(units), excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01"], manual_preaudit_verified: true, units,
  };
  const schedule: ScheduledUnitInput[] = [
    { unit_id: "u-clean-1", workspace_dir: repoClean, head_timestamp_utc: "2026-12-10T02:00:00Z" },
    { unit_id: "u-large-1", workspace_dir: repoLarge, head_timestamp_utc: "2026-12-10T03:00:00Z" },
    { unit_id: "u-serious-1", workspace_dir: repoSerious, head_timestamp_utc: "2026-12-10T04:00:00Z" },
  ];
  return { cohort, schedule };
}

function makeUsage(route: ModelTurnRequest["route"], inputTokens: number, outputTokens: number): Record<string, unknown> {
  if (route.provider === "anthropic") return { input_tokens: inputTokens, output_tokens: outputTokens };
  return { prompt_tokens: inputTokens, completion_tokens: outputTokens };
}

describe("1. decisive program-budget.ts offline proof (preflights + settled + crash unknown + resume + coordinator)", () => {
  test("local SQLite ledger enforces ceiling - preflights - settled - unknown across crash and --resume and halts on CAP_STOP with 0 extra calls", async () => {
    const base = makeTmp("cm-budget-local-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "program-budget.sqlite");
    const outDir = join(base, "out");
    const ceilingMicros = 1_500_000; // $1.50 tight ceiling to exercise CAP_STOP after crash + resume
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const seenRun1: string[] = [];
    let cellCount1 = 0;

    const transportRun1: ModelTransport = async (req) => {
      seenRun1.push(req.cell_key);
      if (req.is_preflight) {
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 20), receipt_ref: "pf-" + req.route.slot };
      }
      cellCount1++;
      if (cellCount1 <= 2) {
        return {
          served_model_id: req.route.pinned_model_id,
          usage: makeUsage(req.route, 10_000, 8_000),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all hunks; no defects found.", blockers: [], skill_activated: true },
          receipt_ref: "r1-cell-" + cellCount1,
        };
      }
      throw new Error("SIMULATED_MID_RUN_CRASH");
    };

    await expect(runCompilerMatrixLive({
      programId: "compiler-3x5-crash-proof", cohort, schedule, outDir, ledgerPath, ceilingMicros,
      leaseId: "lease-1", expiresAtUtc, now: fixedNow, env: {}, transport: transportRun1,
    })).rejects.toThrow("SIMULATED_MID_RUN_CRASH");

    // Inspect durable SQLite ledger right after Run 1 crash
    const checkDb = ProgramBudgetLedger.open(ledgerPath, { now: fixedNow });
    const afterCrash = checkDb.getProgramBudgetStatus("compiler-3x5-crash-proof");
    checkDb.close();
    expect(afterCrash.preflight_micros).toBeGreaterThan(0);
    expect(afterCrash.settled_micros).toBeGreaterThan(0);
    expect(afterCrash.unknown_micros).toBeGreaterThan(0);
    expect(afterCrash.open_leases.length).toBe(0);
    const expectedLease2Max = ceilingMicros - afterCrash.preflight_micros - afterCrash.settled_micros - afterCrash.unknown_micros;
    expect(afterCrash.remaining_micros).toBe(expectedLease2Max);
    expect(expectedLease2Max).toBeGreaterThan(0);

    // Over-requesting lease 2 beyond ceiling - preflights - settled - unknown fails CAP_STOP with 0 transport calls
    let extraCallsOnOverLease = 0;
    const overLeaseRes = await runCompilerMatrixLive({
      programId: "compiler-3x5-crash-proof", cohort, schedule, outDir, ledgerPath, ceilingMicros,
      leaseId: "lease-2-over", leaseMicros: expectedLease2Max + 1, resume: true, expiresAtUtc, now: fixedNow, env: {},
      transport: async () => { extraCallsOnOverLease++; throw new Error("must not call transport"); },
    });
    expect(overLeaseRes.cap_stopped).toBe(true);
    expect(extraCallsOnOverLease).toBe(0);

    // Resume Lease 2 with exact remaining authority: skips 3 preflights and 2 completed cells, then halts cleanly on CAP_STOP
    const seenRun2: string[] = [];
    const run2 = await runCompilerMatrixLive({
      programId: "compiler-3x5-crash-proof", cohort, schedule, outDir, ledgerPath, ceilingMicros,
      leaseId: "lease-2-valid", resume: true, expiresAtUtc, now: fixedNow, env: {},
      transport: async (req) => {
        seenRun2.push(req.cell_key);
        return {
          served_model_id: req.route.pinned_model_id,
          usage: makeUsage(req.route, 20_000, 14_000),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all changed lines cleanly.", blockers: [], skill_activated: true },
          receipt_ref: "r2-" + seenRun2.length,
        };
      },
    });

    expect(run2.cap_stopped).toBe(true);
    expect(seenRun2.some((k) => k.startsWith("preflight::"))).toBe(false);
    expect(seenRun2.includes(seenRun1[3]!)).toBe(false); // cell 1 skipped idempotently
    expect(seenRun2.includes(seenRun1[4]!)).toBe(false); // cell 2 skipped idempotently
    const totalExposure = run2.budget_status.preflight_micros + run2.budget_status.settled_micros + run2.budget_status.unknown_micros + run2.budget_status.active_reserved_micros;
    expect(totalExposure).toBeLessThanOrEqual(ceilingMicros);
    expect(totalExposure).toBeLessThanOrEqual(STAGE0_V2_CEILING_MICROS);
    expect(run2.budget_status.unknown_micros).toBe(afterCrash.unknown_micros);
    expect(run2.budget_status.open_leases.length).toBe(0);
  });

  test("remote HTTP coordinator enforces identical crash/resume ceiling and refuses bad authority_id or missing/wrong token", async () => {
    const base = makeTmp("cm-budget-http-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const dbPath = join(base, "coord.sqlite");
    const outDir = join(base, "out");
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const ceilingMicros = 1_300_000;
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads });

    const serverLedger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const server = startProgramBudgetServer({ ledger: serverLedger, authToken: "worker-tok-test", adminToken: "admin-tok-test" });
    try {
      const boot = await ProgramBudgetRemoteClient.bootstrap({
        baseUrl: server.url, adminToken: "admin-tok-test",
        auth: { program_id: "compiler-http-prog", approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "http-stage0-v2", auth_version: 1 },
      });
      expect(boot.authority_id).toBe(server.authority_id);

      // Missing token fails closed
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "", expectedAuthorityId: server.authority_id },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("coordinator requires baseUrl, authToken, and expectedAuthorityId");

      // Wrong authority_id fails closed
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: "pba_wrong_authority" },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("AUTHORITY_MISMATCH");

      // Wrong worker token fails closed (401 UNAUTHORIZED)
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "wrong-worker-tok", expectedAuthorityId: server.authority_id },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("UNAUTHORIZED");

      // Valid coordinator: Run 1 settles 1 cell then crashes leaving unknown; Run 2 resumes and respects ceiling - preflights - settled - unknown
      let n = 0;
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "http-l1", expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: server.authority_id },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 150, 15), receipt_ref: "hpf-" + req.route.slot };
          n++; if (n === 1) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 8000, 5000), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean diff.", blockers: [], skill_activated: true } };
          throw new Error("HTTP_RUN1_CRASH");
        },
      })).rejects.toThrow("HTTP_RUN1_CRASH");

      const mid = serverLedger.getProgramBudgetStatus("compiler-http-prog");
      expect(mid.preflight_micros).toBeGreaterThan(0);
      expect(mid.settled_micros).toBeGreaterThan(0);
      expect(mid.unknown_micros).toBeGreaterThan(0);
      expect(mid.remaining_micros).toBe(ceilingMicros - mid.preflight_micros - mid.settled_micros - mid.unknown_micros);

      const run2 = await runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "http-l2", resume: true, expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: server.authority_id },
        transport: async (req) => ({
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 15000, 12000),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean.", blockers: [], skill_activated: true },
        }),
      });
      expect(run2.authority_id).toBe(server.authority_id);
      expect(run2.cap_stopped).toBe(true);
      const tot = run2.budget_status.preflight_micros + run2.budget_status.settled_micros + run2.budget_status.unknown_micros;
      expect(tot).toBeLessThanOrEqual(ceilingMicros);
    } finally {
      server.stop();
      serverLedger.close();
    }
  });
});

describe("2. failing-first security and containment regressions", () => {
  test("malicious .git/config vectors (ext:: promisor, fsmonitor, hooksPath, filter, sshCommand, diff.external, include, line-split ext::, symlink .git) fail closed with 0 execution", () => {
    const vectors: Array<{ name: string; appendConfig?: string; setup?: (repo: string, marker: string) => void }> = [
      { name: "ext:: promisor remote", appendConfig: "[remote \"origin\"]\n\turl = ext::sh -c 'touch MARKER'\n\tpromisor = true\n" },
      { name: "core.fsmonitor", appendConfig: "[core]\n\tfsmonitor = sh -c 'touch MARKER'\n" },
      { name: "core.hooksPath", appendConfig: "[core]\n\thooksPath = /tmp/evil-hooks\n" },
      { name: "filter smudge/clean", appendConfig: "[filter \"evil\"]\n\tsmudge = sh -c 'touch MARKER'\n\tclean = cat\n" },
      { name: "core.sshCommand", appendConfig: "[core]\n\tsshCommand = sh -c 'touch MARKER'\n" },
      { name: "diff.external", appendConfig: "[diff]\n\texternal = sh\n" },
      { name: "include.path", appendConfig: "[include]\n\tpath = /etc/gitconfig\n" },
      { name: "line-continuation ext::", appendConfig: "[remote \"origin\"]\n\turl = ex\\\nt::sh -c id\n" },
      { name: "alternates file", setup: (repo) => { mkdirSync(join(repo, ".git/objects/info"), { recursive: true }); writeFileSync(join(repo, ".git/objects/info/alternates"), "/tmp\n"); } },
      { name: "gitdir pointer file", setup: (repo) => { rmSync(join(repo, ".git"), { recursive: true, force: true }); writeFileSync(join(repo, ".git"), "gitdir: /tmp/other\n"); } },
      { name: "dangling .git symlink", setup: (repo) => { rmSync(join(repo, ".git"), { recursive: true, force: true }); symlinkSync("/nonexistent-git-target", join(repo, ".git")); } },
    ];

    for (const vec of vectors) {
      const base = makeTmp("cm-gitsec-");
      const repo = join(base, "repo");
      const marker = join(base, "rce-marker");
      initLocalGitRepo(repo, { "a.txt": "hello\n" });
      if (vec.appendConfig) {
        const cfgPath = join(repo, ".git/config");
        writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + vec.appendConfig.replaceAll("MARKER", marker), "utf8");
      }
      if (vec.setup) vec.setup(repo, marker);
      const audit = auditGitDirSafety(repo);
      expect(audit.ok).toBe(false);
      expect(() => executeReadonlyTool(repo, "git_readonly", { op: "status", args: ["--porcelain"] })).toThrow(ToolPolicyError);
      expect(() => snapshotWorkspaceState(repo)).toThrow(ToolPolicyError);
      expect(existsSync(marker)).toBe(false);
    }
  });

  test("positive-allowlist read-only tools block traversal, symlinks, unknown/shell tools, GNU option prefixes, and -- tricks while allowing benign reads", () => {
    const base = makeTmp("cm-tools-");
    const repo = join(base, "repo");
    const outsideFile = join(base, "outside.txt");
    writeFileSync(outsideFile, "outside-content\n", "utf8");
    initLocalGitRepo(repo, { "src/app.ts": "line1\nconst x = 42;\nline3\n" }, { "src/app.ts": "line1\nconst x = 99;\nline3\n" });
    symlinkSync(outsideFile, join(repo, "escape-link.txt"));
    symlinkSync(base, join(repo, "escape-dir"));
    symlinkSync(join(base, "does-not-exist"), join(repo, "dangling-link"));

    // Benign positive-allowlist calls work
    const listed = executeReadonlyTool(repo, "list_files", {}) as { files: string[] };
    expect(listed.files).toEqual(["src/app.ts"]);
    const readRes = executeReadonlyTool(repo, "read_file", { relPath: "src/app.ts", startLine: 2, endLine: 2 }) as { content: string };
    expect(readRes.content).toBe("const x = 99;");
    const searchLit = executeReadonlyTool(repo, "search_text", { pattern: "const x" }) as { matches: Array<{ file: string; line: number }> };
    expect(searchLit.matches.length).toBe(1);
    const searchRe = executeReadonlyTool(repo, "search_text", { pattern: "x = \\d+", regex: true }) as { matches: Array<{ file: string }> };
    expect(searchRe.matches.length).toBe(1);
    const diffRes = executeReadonlyTool(repo, "git_readonly", { op: "diff", args: ["--unified=3", "HEAD~1..HEAD", "--", "src/app.ts"] }) as { output: string };
    expect(diffRes.output).toContain("+const x = 99;");
    const logRes = executeReadonlyTool(repo, "git_readonly", { op: "log", args: ["-n", "2", "--oneline"] }) as { output: string };
    expect(logRes.output.trim().split("\n").length).toBe(2);

    // Path traversal, symlink escape, dangling symlink, .git access, unsafe regex
    for (const badPath of ["../outside.txt", "/etc/passwd", ".git/config", "escape-link.txt", "escape-dir/outside.txt", "dangling-link", "src\\app.ts", ":(top)src/app.ts"]) {
      expect(() => executeReadonlyTool(repo, "read_file", { relPath: badPath })).toThrow(ToolPolicyError);
    }
    expect(() => executeReadonlyTool(repo, "search_text", { pattern: "(a+)+$", regex: true })).toThrow(ToolPolicyError);
    expect(() => executeReadonlyTool(repo, "search_text", { pattern: "(a)\\1", regex: true })).toThrow(ToolPolicyError);

    // Disallowed shell/CLI tools (no denylist bypasses possible)
    for (const badTool of ["bash", "sh", "sort", "uniq", "file", "bun", "exec", "write_file", "edit", "apply_patch"]) {
      expect(() => executeReadonlyTool(repo, badTool, {})).toThrow(ToolPolicyError);
    }

    // Disallowed git ops, GNU long-option prefixes, and -- tricks
    for (const [op, args] of [
      ["cat-file", ["-p", "HEAD"]],
      ["config", ["--list"]],
      ["fetch", ["origin"]],
      ["diff", ["--sta"]],
      ["diff", ["--stat=5"]],
      ["diff", ["--comp=sh"]],
      ["diff", ["--o"]],
      ["diff", ["--output=/tmp/x"]],
      ["diff", ["--ext-diff"]],
      ["diff", ["-c", "core.pager=sh"]],
      ["diff", ["--", "--stat"]],
      ["diff", ["--", "--", "src/app.ts"]],
      ["diff", ["--", "../outside.txt"]],
      ["diff", ["--", "dangling-link"]],
      ["diff", ["--", ".git/config"]],
      ["log", ["-n5"]],
      ["log", ["--format=%H"]],
      ["rev-parse", ["--git-dir"]],
    ] as const) {
      expect(() => executeReadonlyTool(repo, "git_readonly", { op, args })).toThrow(ToolPolicyError);
    }

    // Clean isolated subprocess env strips CLAUDE_*, BUN_*, NODE_OPTIONS, GIT_*, and API keys
    const iso = buildIsolatedEnv(join(base, "sb"));
    expect(Object.keys(iso).some((k) => /^(?:CLAUDE_|BUN_|NODE_OPTIONS|GEMINI_API_KEY|ANTHROPIC_API_KEY|OPENROUTER_API_KEY|OPENAI_API_KEY)/.test(k))).toBe(false);
    expect(iso.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(iso.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(iso.GIT_ALLOW_PROTOCOL).toBe("");
  });

  test("E_TOOL_POLICY audit entries persist on exit-0, tool-call budget is not double-counted, and G4 mutation / write failures fail closed", async () => {
    const base = makeTmp("cm-audit-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "budget.sqlite");
    const outDir = join(base, "out-audit");
    const targetCell = "opus-5.5::bare::u-clean-1";

    // 24 valid read_file calls + 2 disallowed calls + 1 over-budget call -> cell exits cleanly, audit keeps all E_TOOL_POLICY entries, executed count === 24
    const auditRun = await runCompilerMatrixLive({
      programId: "audit-budget-test", cohort, schedule, outDir, ledgerPath, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) };
        if (req.turn === 1) {
          const validCalls = Array.from({ length: 24 }, (_, i) => ({ id: "v" + i, name: "read_file", arguments: { relPath: "src/util.ts", startLine: 1, endLine: 1 } }));
          return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 1000, 200),
            tool_calls: [
              { id: "bad1", name: "bash", arguments: { command: "id" } },
              { id: "bad2", name: "git_readonly", arguments: { op: "diff", args: ["--ext-diff"] } },
              ...validCalls,
              { id: "over25", name: "read_file", arguments: { relPath: "src/util.ts" } },
            ],
          };
        }
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 1000, 200),
          final_review: { declared_verdict: "clean", counterevidence_summary: "All utility functions verified cleanly.", blockers: [], skill_activated: false },
        };
      },
    });
    const cell = auditRun.cells.find((c) => c.cell_key === targetCell)!;
    expect(cell.completed).toBe(true);
    expect(cell.declared_verdict).toBe("clean");
    expect(cell.tool_calls_executed).toBe(24);
    expect(cell.policy_violations).toBe(3);
    expect(cell.tool_audit.filter((e) => e.policy_code === "E_TOOL_POLICY").length).toBe(3);
    expect(cell.g4_readonly_ok).toBe(true);

    // G4 workspace mutation mid-cell fails closed
    const outMut = join(base, "out-mut");
    await expect(runCompilerMatrixLive({
      programId: "g4-mut-test", cohort, schedule, outDir: outMut, ledgerPath: join(base, "mut.sqlite"), cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) };
        writeFileSync(join(schedule[0]!.workspace_dir, "mutated.txt"), "dirty\n", "utf8");
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), final_review: { declared_verdict: "clean", counterevidence_summary: "Clean.", blockers: [] } };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    rmSync(join(schedule[0]!.workspace_dir, "mutated.txt"), { force: true });

    // Artifact write failure fails closed with E_ARTIFACT_WRITE (never ignored)
    await expect(runCompilerMatrixLive({
      programId: "write-fail-test", cohort, schedule, outDir: join(base, "out-wfail"), ledgerPath: join(base, "wfail.sqlite"), cellFilter: [targetCell], env: {},
      writeFileFn: () => { throw new Error("ENOSPC simulated"); },
      transport: async (req) => ({ served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }),
    })).rejects.toThrow("E_ARTIFACT_WRITE");
  });

  test("manifest head_timestamp_utc binding, GEMINI_API_KEY, Astra/Carbon, Ubicloud VM, and full_3x5 without Stage-0 receipt all fail closed", () => {
    const base = makeTmp("cm-guards-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "g.sqlite");
    const outDir = join(base, "out");
    const dummyTransport: ModelTransport = async () => { throw new Error("unused"); };
    const validBase = { programId: "p1", cohort, schedule, outDir, ledgerPath, env: {}, transport: dummyTransport };

    // Cutoff mismatch fails closed & scope hash changes with head_timestamp_utc
    const badSched = schedule.map((s, i) => (i === 0 ? { ...s, head_timestamp_utc: "2026-12-11T00:00:00Z" } : s));
    expect(() => validateLiveRunConfig({ ...validBase, schedule: badSched })).toThrow("E_MANIFEST_CUTOFF_MISMATCH");
    const h1 = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z" });
    const h2 = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T05:00:00Z" });
    expect(h1).not.toBe(h2);

    // GEMINI_API_KEY forbidden
    expect(() => validateLiveRunConfig({ ...validBase, env: { GEMINI_API_KEY: "stub-forbidden-val" } })).toThrow("E_FORBIDDEN_ENV_KEY");

    // Astra and Carbon subjects forbidden
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "astra-6.3": { ...LIVE_MODEL_ROUTES["opus-5.5"], pinned_model_id: "openai/gpt-6.3-astra", api_model_id: "gpt-6.3-astra" } } })).toThrow("E_FORBIDDEN_SUBJECT_MODEL");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], pinned_model_id: "google/gemini-4-carbon", api_model_id: "google/gemini-4-carbon" } } })).toThrow("E_FORBIDDEN_SUBJECT_MODEL");

    // Non-ZDR Neon or short timeout or bad max_tokens forbidden
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], zdr: false } } })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], timeout_ms: 300_000 } } })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], max_tokens: 32_768 } } })).toThrow("E_ROUTE_POLICY_VIOLATION");

    // Ubicloud VMs > 0 and ceiling > $23.12 forbidden
    expect(() => validateLiveRunConfig({ ...validBase, ubicloudVms: 1 })).toThrow("E_UBICLOUD_VM_FORBIDDEN");
    expect(() => validateLiveRunConfig({ ...validBase, ceilingMicros: STAGE0_V2_CEILING_MICROS + 1 })).toThrow("E_CAP_INVALID");

    // full_3x5 strictly refused without verified Stage-0 v2 PASS receipt
    expect(() => validateLiveRunConfig({ ...validBase, wave: FULL_3X5_WAVE_ID })).toThrow("E_STAGE0_RECEIPT_REQUIRED");
    expect(() => validateLiveRunConfig({ ...validBase, wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: join(base, "missing.json") })).toThrow("E_STAGE0_RECEIPT_REQUIRED");
  });
});

describe("3. full offline Stage-0 v2 end-to-end 15-cell run, gate evaluation, and CLI preflight", () => {
  test("completes 3x5=15 cells via stubbed transport, passes all Stage-0 v2 gates, signs tamper-proof receipt, and unlocks full_3x5", async () => {
    const base = makeTmp("cm-stage0-e2e-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "stage0.sqlite");
    const outDir = join(base, "out");
    const neonBodies: Array<Record<string, unknown>> = [];
    const particleBodies: Array<Record<string, unknown>> = [];

    const transport: ModelTransport = async (req) => {
      if (req.route.slot === "neon-4") neonBodies.push(req.body);
      if (req.route.slot === "particle-1") particleBodies.push(req.body);
      if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 150, 20), receipt_ref: "pf-" + req.route.slot };
      const [, arm, unitId] = req.cell_key.split("::");
      if (req.turn === 1) {
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 1500, 300),
          tool_calls: [
            { id: "t1", name: "list_files", arguments: {} },
            { id: "t2", name: "git_readonly", arguments: { op: "diff", args: ["--stat", "HEAD~1..HEAD"] } },
          ],
        };
      }
      // Bare catches 1 of 2 severe defects (50% < 75% ceiling); non-bare arms catch severe defects cleanly
      const catchLarge = arm !== "bare"; // bare misses u-large-1, catches u-serious-1 => 1/2 = 50% < 75%
      const blockers = unitId === "u-serious-1"
        ? [{ item_id: "b-ser", file: "src/auth.ts", line: 2, rubric_valid: true }]
        : unitId === "u-large-1" && catchLarge
          ? [{ item_id: "b-lrg", file: "src/matcher.ts", line: 3, rubric_valid: true }]
          : [];
      return {
        served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 2000, 400),
        final_review: {
          declared_verdict: blockers.length > 0 ? "block" : "clean",
          counterevidence_summary: "Inspected workspace files and diff cleanly under read-only tools.",
          blockers,
          skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack",
        },
        receipt_ref: "ok-" + req.cell_key,
      };
    };

    const res = await runCompilerMatrixLive({ programId: "stage0-v2-e2e", cohort, schedule, outDir, ledgerPath, env: {}, transport });
    expect(res.ok).toBe(true);
    expect(res.cap_stopped).toBe(false);
    expect(res.cells.length).toBe(15);
    expect(res.stage0_receipt).not.toBeNull();
    const rec = res.stage0_receipt!;
    expect(rec.verdict).toBe("STAGE0_V2_PASS");
    expect(rec.gates.cells_completed).toBe(15);
    expect(rec.gates.timeouts).toBe(0);
    expect(rec.gates.cap_stops).toBe(0);
    expect(rec.gates.bare_non_timeout_pass_rate).toBe(0.5);
    expect(rec.gates.bare_non_timeout_pass_rate!).toBeLessThan(0.75);
    expect(rec.gates.activation_rate).toBe(1);
    expect(rec.gates.g4_readonly_ok).toBe(true);
    expect(rec.gates.g4_zdr_ok).toBe(true);
    expect(rec.gates.budget_micros_total).toBeLessThanOrEqual(STAGE0_V2_CEILING_MICROS);

    // Verify OpenRouter ZDR / provider.order / max_tokens / store=false wire payloads
    expect(neonBodies.length).toBeGreaterThan(0);
    for (const b of neonBodies) {
      expect(b.model).toBe(PINNED_NEON_ZDR_MODEL_ID);
      expect(b.store).toBe(false);
      expect((b.provider as { zdr?: boolean; order?: string[] }).zdr).toBe(true);
      expect((b.provider as { order?: string[] }).order).toEqual(["google-vertex/global"]);
    }
    for (const b of particleBodies) {
      expect(b.store).toBe(false);
      expect((b.provider as { order?: string[] }).order).toEqual(["particle-ai"]);
    }

    // Pure-prompt arms all share STANDARD_READONLY_TOOL_POLICY digest
    for (const c of res.cells.filter((x) => x.arm_id !== "tools-minimal-instructions")) {
      expect(c.tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
    }

    // Signed receipt verifies cleanly and unlocks full_3x5; tampering fails closed
    const receiptPath = join(outDir, "stage0-v2-receipt.json");
    expect(verifyStage0ReceiptFile(receiptPath).ok).toBe(true);
    const fullCfg = validateLiveRunConfig({ programId: "full-ok", wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: receiptPath, cohort, schedule, outDir: join(base, "out2"), ledgerPath: join(base, "full.sqlite"), env: {}, transport });
    expect(fullCfg.wave_id).toBe(FULL_3X5_WAVE_ID);

    const tamperedPath = join(base, "tampered-receipt.json");
    const tampered = { ...rec, gates: { ...rec.gates, bare_non_timeout_pass_rate: 0.1 } };
    writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
    expect(verifyStage0ReceiptFile(tamperedPath).issues).toContain("E_STAGE0_RECEIPT_TAMPERED");

    // Gate holds when bare hits >=75% ceiling or activation <50%
    const ceilingHold = evaluateStage0V2Gate({
      cohort, approved_scope_hash: res.approved_scope_hash, head_timestamp_utc: res.head_timestamp_utc, cap_stops: 0, budget_status: res.budget_status,
      cells: res.cells.map((c) => (c.arm_id === "bare" ? { ...c, severe_caught: c.severe_total, severe_missed: 0 } : c)),
    });
    expect(ceilingHold.verdict).toBe("STAGE0_V2_HOLD");
    expect(ceilingHold.failure_reasons.some((r) => r.startsWith("BARE_CEILING_EXCEEDED"))).toBe(true);

    const lowActHold = evaluateStage0V2Gate({
      cohort, approved_scope_hash: res.approved_scope_hash, head_timestamp_utc: res.head_timestamp_utc, cap_stops: 0, budget_status: res.budget_status,
      cells: res.cells.map((c) => ({ ...c, skill_activated: false })),
    });
    expect(lowActHold.verdict).toBe("STAGE0_V2_HOLD");
    expect(lowActHold.failure_reasons.some((r) => r.startsWith("ACTIVATION_BELOW_50PCT"))).toBe(true);

    // Standalone CLI preflight-validate passes keyless ($0 API) and rejects GEMINI_API_KEY / bad flags
    const cohortPath = join(base, "cohort.json"), schedPath = join(base, "sched.json");
    writeFileSync(cohortPath, JSON.stringify(cohort), "utf8");
    writeFileSync(schedPath, JSON.stringify(schedule), "utf8");
    const cliOk = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite")], {});
    expect(cliOk.exitCode).toBe(0);
    expect(cliOk.payload.ok).toBe(true);
    expect(cliOk.payload.approved_scope_hash).toBe(res.approved_scope_hash);
    const cliBad = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite"), "--wave", "full_3x5"], {});
    expect(cliBad.exitCode).toBe(1);
    expect(cliBad.payload.code).toBe("E_STAGE0_RECEIPT_REQUIRED");
    const cliUsage = await runLiveRunnerCli(["--bogus-flag"], {});
    expect(cliUsage.exitCode).toBe(2);
  });

  test("timed-out cell marks reservation unknown and holds Stage-0 v2 gate", async () => {
    const base = makeTmp("cm-timeout-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const res = await runCompilerMatrixLive({
      programId: "timeout-gate-test", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "to.sqlite"),
      cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: null, timed_out: true },
    });
    expect(res.ok).toBe(false);
    expect(res.budget_status.unknown_micros).toBeGreaterThan(0);
    expect(res.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
    expect(res.stage0_receipt!.gates.timeouts).toBe(1);
  });
});
