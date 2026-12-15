// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless ($0 API, 0 VMs) integration, security, containment, and Stage-0 v2 tests for compiler-3x5 live-runner.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgramBudgetLedger,
  ProgramBudgetRemoteClient,
  startProgramBudgetServer,
} from "../../../src/runner/budget/program-budget.ts";
import { sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import { PINNED_NEON_ZDR_MODEL_ID, PRIOR_OPENED_HELDOUT_SHA256, type CohortUnit } from "../../../src/scoring/review-calibration/types.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  COMPILER_SCHEMA_VERSION,
  STANDARD_READONLY_TOOL_POLICY,
  VERIFICATION_TOOLS_POLICY,
  computeCohortSha256,
  type CompilerCohortManifest,
} from "../../../src/scoring/compiler-matrix/index.ts";
import {
  FULL_3X5_WAVE_ID,
  LIVE_MODEL_ROUTES,
  PREFLIGHT_MAX_TOKENS,
  STAGE0_V2_CEILING_MICROS,
  STAGE0_V2_WAVE_ID,
  computeApprovedScopeHash,
  evaluateStage0V2Gate,
  liveHttpTransport,
  runCompilerMatrixLive,
  runLiveRunnerCli,
  validateLiveRunConfig,
  verifyStage0ReceiptFile,
  type ArmPromptProfile,
  type ModelTransport,
  type ModelTurnRequest,
  type ScheduledUnitInput,
  type VerificationToolExecutor,
} from "../../../src/scoring/compiler-matrix/live-runner.ts";
import {
  CANONICAL_READONLY_TOOLS,
  MAX_TOOL_OUTPUT_BYTES,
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

function makePinnedArmPrompts(): Record<"identical-stripped-calibrated" | "full-gstack", ArmPromptProfile> {
  const calText = "Pinned single-pass calibrated review profile for compiler-3x5 evaluation. Verify all severe defect anchors with concrete file paths and line numbers, preserve every mandatory safety invariant without capping severe findings, and emit structured JSON with counterevidence_summary and skill_activated.";
  const fullText = "Pinned full review skill protocol profile for compiler-3x5 evaluation under constant read-only inspection tool budget. Inspect diffs and files thoroughly, cite trigger, expected vs actual, regression cause, consequence, and counterevidence, and preserve every mandatory safety invariant.";
  return {
    "identical-stripped-calibrated": { text: calText, sha256: sha256Hex(calText), skills: ["review-compiled"] },
    "full-gstack": { text: fullText, sha256: sha256Hex(fullText), skills: ["review"] },
  };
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
  run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", "base"]);
  if (secondCommitFiles) {
    for (const [rel, body] of Object.entries(secondCommitFiles)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, body, "utf8");
    }
    run(["add", "."]);
    run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", "head"]);
  }
}

function buildSyntheticFixture(baseDir: string, split: "stage0" | "calibration" | "confirmation" = "stage0"): { cohort: CompilerCohortManifest; schedule: ScheduledUnitInput[] } {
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
    schema_version: COMPILER_SCHEMA_VERSION, cohort_id: "stage0-v2-synthetic", split,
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

describe("1. decisive program-budget.ts offline proof (atomic preflights + settled + crash/SIGKILL unknown + resume + coordinator)", () => {
  test("local SQLite ledger atomically reserves preflights, enforces ceiling - settled - unknown across crash & --resume, and halts on CAP_STOP with 0 extra calls", async () => {
    const base = makeTmp("cm-budget-local-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "program-budget.sqlite");
    const outDir = join(base, "out");
    const ceilingMicros = 1_500_000;
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const seenRun1: string[] = [];
    let cellCount1 = 0;
    let sawActiveReserveOnPreflight = false;

    const transportRun1: ModelTransport = async (req) => {
      seenRun1.push(req.cell_key);
      if (req.is_preflight) {
        const probeDb = ProgramBudgetLedger.open(ledgerPath, { now: fixedNow });
        const st = probeDb.getProgramBudgetStatus("compiler-3x5-crash-proof");
        probeDb.close();
        if (st.active_reserved_micros > 0) sawActiveReserveOnPreflight = true;
        expect(req.body.max_tokens).toBe(PREFLIGHT_MAX_TOKENS);
        if (req.route.slot === "neon-4") expect((req.body.reasoning as { effort?: string })?.effort).toBe("low");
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
    expect(sawActiveReserveOnPreflight).toBe(true);

    const checkDb = ProgramBudgetLedger.open(ledgerPath, { now: fixedNow });
    const afterCrash = checkDb.getProgramBudgetStatus("compiler-3x5-crash-proof");
    checkDb.close();
    expect(afterCrash.settled_micros).toBeGreaterThan(0);
    expect(afterCrash.unknown_micros).toBeGreaterThan(0);
    expect(afterCrash.open_leases.length).toBe(0);
    const expectedLease2Max = ceilingMicros - afterCrash.preflight_micros - afterCrash.settled_micros - afterCrash.unknown_micros;
    expect(afterCrash.remaining_micros).toBe(expectedLease2Max);
    expect(expectedLease2Max).toBeGreaterThan(0);

    let extraCallsOnOverLease = 0;
    const overLeaseRes = await runCompilerMatrixLive({
      programId: "compiler-3x5-crash-proof", cohort, schedule, outDir, ledgerPath, ceilingMicros,
      leaseId: "lease-2-over", leaseMicros: expectedLease2Max + 1, resume: true, expiresAtUtc, now: fixedNow, env: {},
      transport: async () => { extraCallsOnOverLease++; throw new Error("must not call transport"); },
    });
    expect(overLeaseRes.cap_stopped).toBe(true);
    expect(extraCallsOnOverLease).toBe(0);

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
    expect(seenRun2.includes(seenRun1[3]!)).toBe(false);
    expect(seenRun2.includes(seenRun1[4]!)).toBe(false);
    const totalExposure = run2.budget_status.preflight_micros + run2.budget_status.settled_micros + run2.budget_status.unknown_micros + run2.budget_status.active_reserved_micros;
    expect(totalExposure).toBeLessThanOrEqual(ceilingMicros);
    expect(totalExposure).toBeLessThanOrEqual(STAGE0_V2_CEILING_MICROS);
    expect(run2.budget_status.unknown_micros).toBe(afterCrash.unknown_micros);
    expect(run2.budget_status.open_leases.length).toBe(0);
  });

  test("SIGKILL abandoned lease + dead PID lock recover cleanly on --resume, live lock rejects E_LOCK_HELD, and amended ledger does not brick resume", async () => {
    const base = makeTmp("cm-sigkill-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "sigkill.sqlite");
    const outDir = join(base, "out");
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id) });

    // Simulate SIGKILL: bound + amended program, open full-remaining lease with one pending reservation, stale dead-PID lockfile
    const db = ProgramBudgetLedger.open(ledgerPath, { now: fixedNow });
    db.bindProgramBudget({ program_id: "sigkill-prog", approved_scope_hash: scopeHash, ceiling_micros: 10_000_000, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "v1", auth_version: 1 });
    db.amendProgramBudget({ program_id: "sigkill-prog", approved_scope_hash: scopeHash, ceiling_micros: 12_000_000, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "v2", auth_version: 2 });
    db.openLease({ program_id: "sigkill-prog", lease_id: "abandoned-lease", worker_id: "dead-worker", approved_scope_hash: scopeHash, requested_micros: 12_000_000 });
    db.reserveCall({ program_id: "sigkill-prog", lease_id: "abandoned-lease", idempotency_key: "abandoned-call-1", call_ref: "cell:t1", max_micros: 500_000, approved_scope_hash: scopeHash });
    expect(db.getProgramBudgetStatus("sigkill-prog").remaining_micros).toBe(0);
    db.close();

    mkdirSync(join(outDir, "cells"), { recursive: true });
    writeFileSync(join(outDir, "run-state.json"), JSON.stringify({
      program_id: "sigkill-prog", wave_id: STAGE0_V2_WAVE_ID, approved_scope_hash: scopeHash, head_timestamp_utc: "2026-12-10T04:00:00Z",
      expires_at_utc: expiresAtUtc, active_lease_id: "abandoned-lease", completed_preflights: ["opus-5.5", "neon-4", "particle-1"],
      cap_stops: 0, timeouts_observed: 0, drift_events_observed: 0, g4_violations_observed: 0, cells: {},
    }), "utf8");

    // Active lock held by current live PID must fail with E_LOCK_HELD
    writeFileSync(join(outDir, ".runner.lock"), JSON.stringify({ pid: process.pid, at: fixedNow().toISOString() }), "utf8");
    await expect(runCompilerMatrixLive({
      programId: "sigkill-prog", cohort, schedule, outDir, ledgerPath, resume: true, now: fixedNow, env: {},
      cellFilter: ["opus-5.5::bare::u-clean-1"],
      transport: async () => { throw new Error("must not run under live lock"); },
    })).rejects.toThrow("E_LOCK_HELD");

    // Replace lock with non-existent dead PID -> --resume reclaims stale lock, closes abandoned lease (converting pending call to unknown), and finishes cell
    writeFileSync(join(outDir, ".runner.lock"), JSON.stringify({ pid: 999_999_991, at: fixedNow().toISOString() }), "utf8");
    const res = await runCompilerMatrixLive({
      programId: "sigkill-prog", cohort, schedule, outDir, ledgerPath, resume: true, now: fixedNow, env: {},
      cellFilter: ["opus-5.5::bare::u-clean-1"],
      transport: async (req) => ({
        served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100),
        final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all files after SIGKILL recovery.", blockers: [], skill_activated: false },
      }),
    });
    expect(res.cap_stopped).toBe(false);
    expect(res.cells.length).toBe(1);
    expect(res.cells[0]!.completed).toBe(true);
    expect(res.budget_status.unknown_micros).toBe(500_000);
    expect(res.budget_status.open_leases.length).toBe(0);
    expect(existsSync(join(outDir, ".runner.lock"))).toBe(false);
  });

  test("remote HTTP coordinator enforces identical crash/resume ceiling and refuses bad authority_id, wrong scope, or bad token", async () => {
    const base = makeTmp("cm-budget-http-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const dbPath = join(base, "coord.sqlite");
    const outDir = join(base, "out");
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const ceilingMicros = 1_300_000;
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id) });

    const serverLedger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const server = startProgramBudgetServer({ ledger: serverLedger, authToken: "worker-tok-test", adminToken: "admin-tok-test" });
    try {
      const boot = await ProgramBudgetRemoteClient.bootstrap({
        baseUrl: server.url, adminToken: "admin-tok-test",
        auth: { program_id: "compiler-http-prog", approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "http-stage0-v2", auth_version: 1 },
      });
      expect(boot.authority_id).toBe(server.authority_id);

      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "", expectedAuthorityId: server.authority_id },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("coordinator requires baseUrl, authToken, and expectedAuthorityId");

      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: "pba_wrong_authority" },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("AUTHORITY_MISMATCH");

      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, env: {},
        coordinator: { baseUrl: server.url, authToken: "wrong-worker-tok", expectedAuthorityId: server.authority_id },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("UNAUTHORIZED");

      // Coordinator ceiling exceeding requested ceiling fails closed
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros: ceilingMicros - 100, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: server.authority_id },
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("E_CAP_INVALID");

      let n = 0;
      await expect(runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "http-l1", expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: server.authority_id },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 150, 15), receipt_ref: "hpf-" + req.route.slot };
          n++; if (n === 1) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 8000, 5000), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean diff with full check.", blockers: [], skill_activated: true } };
          throw new Error("HTTP_RUN1_CRASH");
        },
      })).rejects.toThrow("HTTP_RUN1_CRASH");

      const mid = serverLedger.getProgramBudgetStatus("compiler-http-prog");
      expect(mid.settled_micros).toBeGreaterThan(0);
      expect(mid.unknown_micros).toBeGreaterThan(0);
      expect(mid.remaining_micros).toBe(ceilingMicros - mid.preflight_micros - mid.settled_micros - mid.unknown_micros);

      const run2 = await runCompilerMatrixLive({
        programId: "compiler-http-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "http-l2", resume: true, expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: server.url, authToken: "worker-tok-test", expectedAuthorityId: server.authority_id },
        transport: async (req) => ({
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 15000, 12000),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean diff with full check.", blockers: [], skill_activated: true },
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

describe("2. failing-first security, containment, ReDoS, large_diff, and G4 regressions", () => {
  test("malicious .git vectors (comment-backslash filter, commondir RCE, config.worktree, info/attributes, symlinked internals, ext::, fsmonitor, hooksPath, include) fail closed with 0 execution", () => {
    const vectors: Array<{ name: string; appendConfig?: string; setup?: (repo: string, marker: string) => void }> = [
      { name: "ext:: promisor remote", appendConfig: "[remote \"origin\"]\n\turl = ext::sh -c 'touch MARKER'\n\tpromisor = true\n" },
      { name: "core.fsmonitor", appendConfig: "[core]\n\tfsmonitor = sh -c 'touch MARKER'\n" },
      { name: "core.hooksPath", appendConfig: "[core]\n\thooksPath = /tmp/evil-hooks\n" },
      { name: "filter smudge/clean", appendConfig: "[filter \"evil\"]\n\tsmudge = sh -c 'touch MARKER'\n\tclean = cat\n" },
      { name: "comment-backslash filter bypass", setup: (repo, marker) => { writeFileSync(join(repo, ".gitattributes"), "* filter=evil\n", "utf8"); const cfgPath = join(repo, ".git/config"); writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n# \\\n[filter \"evil\"] # \\\n\tclean = touch " + marker + "\n", "utf8"); writeFileSync(join(repo, "a.txt"), "changed\n", "utf8"); } },
      { name: "commondir RCE bypass", setup: (repo, marker) => { const alt = makeTmp("cm-altgit-"); writeFileSync(join(alt, "config"), readFileSync(join(repo, ".git/config"), "utf8") + "\n[filter \"evil\"]\n\tclean = touch " + marker + "\n", "utf8"); writeFileSync(join(repo, ".git", "commondir"), alt + "\n", "utf8"); writeFileSync(join(repo, ".gitattributes"), "* filter=evil\n", "utf8"); writeFileSync(join(repo, "a.txt"), "changed\n", "utf8"); } },
      { name: "config.worktree", setup: (repo) => { writeFileSync(join(repo, ".git", "config.worktree"), "[core]\n\tfsmonitor = sh\n", "utf8"); } },
      { name: "info/attributes", setup: (repo) => { mkdirSync(join(repo, ".git", "info"), { recursive: true }); writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=evil\n", "utf8"); } },
      { name: "symlinked .git/refs/heads", setup: (repo) => { rmSync(join(repo, ".git/refs/heads"), { recursive: true, force: true }); symlinkSync("/tmp", join(repo, ".git/refs/heads")); } },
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

  test("positive-allowlist tools handle large_diff (>128 KiB) truncation, ReDoS bypasses, colon filenames, filesTruncated, and canonical aliases cleanly", () => {
    const base = makeTmp("cm-tools-");
    const repo = join(base, "repo");
    const outsideFile = join(base, "outside.txt");
    writeFileSync(outsideFile, "outside-content\n", "utf8");
    const bigBody = Array.from({ length: 2500 }, (_, i) => "export const line_" + i + " = '" + "x".repeat(70) + "';").join("\n") + "\n";
    initLocalGitRepo(repo, { "src/app.ts": "line1\nconst x = 42;\nline3\n", "a:b.txt": "colon file match\n" }, { "src/app.ts": "line1\nconst x = 99;\nline3\n", "src/big.ts": bigBody });
    symlinkSync(outsideFile, join(repo, "escape-link.txt"));
    symlinkSync(base, join(repo, "escape-dir"));
    symlinkSync(join(base, "does-not-exist"), join(repo, "dangling-link"));

    // Large diff (>128 KiB) truncates cleanly at MAX_TOOL_OUTPUT_BYTES without ENOBUFS
    const bigShow = executeReadonlyTool(repo, "git_diff", { op: "show", args: ["HEAD"] }, { allowedTools: new Set(CANONICAL_READONLY_TOOLS) }) as { output: string; truncated: boolean };
    expect(bigShow.truncated).toBe(true);
    expect(Buffer.byteLength(bigShow.output, "utf8")).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);

    // Canonical tool aliases (glob, grep, git_diff, read_file, git_blame_history) work cleanly
    const canonAllow = new Set<string>([...CANONICAL_READONLY_TOOLS, "git_blame_history"]);
    const globbed = executeReadonlyTool(repo, "glob", { pattern: "*.ts" }, { allowedTools: canonAllow }) as { files: string[] };
    expect(globbed.files).toContain("src/app.ts");
    const grepped = executeReadonlyTool(repo, "grep", { pattern: "colon file" }, { allowedTools: canonAllow }) as { matches: Array<{ file: string }> };
    expect(grepped.matches.some((m) => m.file === "a:b.txt")).toBe(true);
    const blamed = executeReadonlyTool(repo, "git_blame_history", { relPath: "src/app.ts" }, { allowedTools: canonAllow }) as { output: string };
    expect(blamed.output).toContain("author Fixture");

    // Benign regexes including group at end-of-string succeed
    const reOk1 = executeReadonlyTool(repo, "search_text", { pattern: "const (x|y)", regex: true }) as { matches: Array<{ file: string }> };
    expect(reOk1.matches.length).toBe(1);
    const reOk2 = executeReadonlyTool(repo, "search_text", { pattern: "x = \\d+", regex: true }) as { matches: Array<{ file: string }> };
    expect(reOk2.matches.length).toBe(1);

    // All ReDoS bypasses rejected synchronously
    for (const redos of ["(a+)+$", "(a|a)+$", "(a|aa)*$", "((a+))+$", "((a)+)+$", "(a{1,5})+$", ".*.*.*!$", "a+a+a+!$", "(a)\\1", "(?=a)b"]) {
      expect(() => executeReadonlyTool(repo, "search_text", { pattern: redos, regex: true })).toThrow(ToolPolicyError);
    }

    // User-supplied colon path still rejected even though search_text handles workspace a:b.txt cleanly
    for (const badPath of ["../outside.txt", "/etc/passwd", ".git/config", "escape-link.txt", "escape-dir/outside.txt", "dangling-link", "src\\app.ts", ":(top)src/app.ts", "a:b.txt"]) {
      expect(() => executeReadonlyTool(repo, "read_file", { relPath: badPath })).toThrow(ToolPolicyError);
    }
    for (const badTool of ["bash", "sh", "sort", "uniq", "file", "bun", "exec", "write_file", "edit", "apply_patch"]) {
      expect(() => executeReadonlyTool(repo, badTool, {})).toThrow(ToolPolicyError);
    }
    for (const [op, args] of [
      ["cat-file", ["-p", "HEAD"]], ["config", ["--list"]], ["fetch", ["origin"]], ["diff", ["--sta"]],
      ["diff", ["--stat=5"]], ["diff", ["--comp=sh"]], ["diff", ["--o"]], ["diff", ["--output=/tmp/x"]],
      ["diff", ["--ext-diff"]], ["diff", ["-c", "core.pager=sh"]], ["diff", ["--", "--stat"]],
      ["diff", ["--", "--", "src/app.ts"]], ["diff", ["--", "../outside.txt"]], ["diff", ["--", "dangling-link"]],
      ["diff", ["--", ".git/config"]], ["log", ["-n5"]], ["log", ["--format=%H"]], ["rev-parse", ["--git-dir"]],
    ] as const) {
      expect(() => executeReadonlyTool(repo, "git_readonly", { op, args })).toThrow(ToolPolicyError);
    }

    // search_text propagates filesTruncated on >500 files
    const manyDir = makeTmp("cm-many-");
    for (let i = 0; i < 505; i++) writeFileSync(join(manyDir, "f" + String(i).padStart(3, "0") + ".txt"), "nomatch\n", "utf8");
    const manySearch = executeReadonlyTool(manyDir, "search_text", { pattern: "absent" }) as { truncated: boolean; matches: unknown[] };
    expect(manySearch.truncated).toBe(true);

    const iso = buildIsolatedEnv(join(base, "sb"));
    expect(Object.keys(iso).some((k) => /^(?:CLAUDE_|BUN_|NODE_OPTIONS|GEMINI_API_KEY|ANTHROPIC_API_KEY|OPENROUTER_API_KEY|OPENAI_API_KEY)/.test(k))).toBe(false);
    expect(iso.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(iso.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(iso.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(iso.GIT_ALLOW_PROTOCOL).toBe("");
  });

  test("E_TOOL_POLICY audit, irreversible G4 tripStopCondition across --resume, mid-cell CAP_STOP G4 check, and chmod 0o555 E_ARTIFACT_WRITE", async () => {
    const base = makeTmp("cm-audit-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerPath = join(base, "budget.sqlite");
    const outDir = join(base, "out-audit");
    const targetCell = "opus-5.5::bare::u-clean-1";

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
              { id: "bad2", name: "git_diff", arguments: { op: "diff", args: ["--ext-diff"] } },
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
    expect(cell.tool_calls_executed).toBe(24);
    expect(cell.policy_violations).toBe(3);
    expect(cell.tool_audit.filter((e) => e.policy_code === "E_TOOL_POLICY").length).toBe(3);
    expect(cell.g4_readonly_ok).toBe(true);

    // G4 mutation trips g4_violation in ProgramBudgetLedger and blocks --resume from clearing it
    const mutLedger = join(base, "mut.sqlite"), outMut = join(base, "out-mut");
    await expect(runCompilerMatrixLive({
      programId: "g4-mut-test", cohort, schedule, outDir: outMut, ledgerPath: mutLedger, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) };
        writeFileSync(join(schedule[0]!.workspace_dir, "mutated.txt"), "dirty\n", "utf8");
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), final_review: { declared_verdict: "clean", counterevidence_summary: "All files checked cleanly in workspace.", blockers: [] } };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    const mutDb = ProgramBudgetLedger.open(mutLedger);
    const mutSt = mutDb.getProgramBudgetStatus("g4-mut-test");
    mutDb.close();
    expect(mutSt.status).toBe("stopped");
    expect(mutSt.stopped_reasons).toContain("g4_violation");
    const resumedMut = await runCompilerMatrixLive({
      programId: "g4-mut-test", cohort, schedule, outDir: outMut, ledgerPath: mutLedger, resume: true, cellFilter: [targetCell], env: {},
      transport: async () => { throw new Error("must not run after tripped g4_violation"); },
    });
    expect(resumedMut.ok).toBe(false);
    expect(resumedMut.stage0_receipt!.gates.g4_readonly_ok).toBe(false);
    rmSync(join(schedule[0]!.workspace_dir, "mutated.txt"), { force: true });

    // Mid-cell CAP_STOP on turn 2 still checks G4 workspace mutation from turn 1
    const midCapLedger = join(base, "midcap.sqlite");
    await expect(runCompilerMatrixLive({
      programId: "mid-cap-g4", cohort, schedule, outDir: join(base, "out-midcap"), ledgerPath: midCapLedger, ceilingMicros: 550_000, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 5) };
        writeFileSync(join(schedule[0]!.workspace_dir, "mid-mut.txt"), "dirty\n", "utf8");
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), tool_calls: [{ id: "t1", name: "glob", arguments: {} }] };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    rmSync(join(schedule[0]!.workspace_dir, "mid-mut.txt"), { force: true });

    // Real read-only directory boundary triggers E_ARTIFACT_WRITE (zero test-only seams)
    const roDir = join(base, "readonly-out");
    mkdirSync(join(roDir, "cells"), { recursive: true });
    chmodSync(roDir, 0o555);
    try {
      await expect(runCompilerMatrixLive({
        programId: "write-fail-test", cohort, schedule, outDir: roDir, ledgerPath: join(base, "wfail.sqlite"), cellFilter: [targetCell], env: {},
        transport: async (req) => ({ served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }),
      })).rejects.toThrow("E_ARTIFACT_WRITE");
    } finally {
      chmodSync(roDir, 0o755);
    }
  });

  test("guards fail closed on confirmation split, subset schedule, missing workspace, receipt bounds, preflight errors, drift, missing usage, and wall budget", async () => {
    const base = makeTmp("cm-guards-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const { cohort: confCohort, schedule: confSched } = buildSyntheticFixture(join(base, "conf"), "confirmation");
    const ledgerPath = join(base, "g.sqlite"), outDir = join(base, "out");
    const dummyTransport: ModelTransport = async () => { throw new Error("unused"); };
    const validBase = { programId: "p1", cohort, schedule, outDir, ledgerPath, env: {}, transport: dummyTransport };

    // Sealed confirmation split forbidden in stage0_v2
    expect(() => validateLiveRunConfig({ ...validBase, cohort: confCohort, schedule: confSched })).toThrow("E_SEALED_SPLIT_FORBIDDEN");
    // Subset schedule and missing workspace dir rejected upfront
    expect(() => validateLiveRunConfig({ ...validBase, schedule: [schedule[0]!] })).toThrow("schedule must cover all 3 cohort units");
    expect(() => validateLiveRunConfig({ ...validBase, schedule: schedule.map((s, i) => (i === 0 ? { ...s, workspace_dir: join(base, "no-such-dir") } : s)) })).toThrow(ToolPolicyError);
    // Cutoff mismatch, GEMINI_API_KEY, Astra/Carbon, Neon route, Ubicloud VMs, ceiling, missing receipt, missing armPrompts on live mode
    expect(() => validateLiveRunConfig({ ...validBase, schedule: schedule.map((s, i) => (i === 0 ? { ...s, head_timestamp_utc: "2026-12-11T00:00:00Z" } : s)) })).toThrow("E_MANIFEST_CUTOFF_MISMATCH");
    expect(() => validateLiveRunConfig({ ...validBase, env: { GEMINI_API_KEY: "stub-forbidden-val" } })).toThrow("E_FORBIDDEN_ENV_KEY");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "astra-6.3": { ...LIVE_MODEL_ROUTES["opus-5.5"], pinned_model_id: "openai/gpt-6.3-astra", api_model_id: "gpt-6.3-astra" } } })).toThrow("E_FORBIDDEN_SUBJECT_MODEL");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], pinned_model_id: "google/gemini-4-carbon", api_model_id: "google/gemini-4-carbon" } } })).toThrow("E_FORBIDDEN_SUBJECT_MODEL");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], zdr: false } } })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], timeout_ms: 300_000 } } })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({ ...validBase, routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], max_tokens: 32_768 } } })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({ ...validBase, ubicloudVms: 1 })).toThrow("E_UBICLOUD_VM_FORBIDDEN");
    expect(() => validateLiveRunConfig({ ...validBase, ceilingMicros: STAGE0_V2_CEILING_MICROS + 1 })).toThrow("E_CAP_INVALID");
    expect(() => validateLiveRunConfig({ ...validBase, wave: FULL_3X5_WAVE_ID })).toThrow("E_STAGE0_RECEIPT_REQUIRED");
    expect(() => validateLiveRunConfig({ programId: "live-no-prof", cohort, schedule, outDir, ledgerPath, env: { ANTHROPIC_API_KEY: "k1", OPENROUTER_API_KEY: "k2" } })).toThrow("E_PROMPT_PROFILE_REQUIRED");

    // Preflight timeout, missing usage, and drift negative paths
    await expect(runCompilerMatrixLive({
      programId: "pf-to", cohort, schedule, outDir: join(base, "out-pfto"), ledgerPath: join(base, "pfto.sqlite"), env: {},
      transport: async (req) => ({ served_model_id: req.route.pinned_model_id, usage: null, timed_out: true }),
    })).rejects.toThrow("E_PREFLIGHT_TIMEOUT");
    await expect(runCompilerMatrixLive({
      programId: "pf-nousage", cohort, schedule, outDir: join(base, "out-pfnu"), ledgerPath: join(base, "pfnu.sqlite"), env: {},
      transport: async (req) => ({ served_model_id: req.route.pinned_model_id, usage: null }),
    })).rejects.toThrow("E_PREFLIGHT_USAGE_MISSING");
    await expect(runCompilerMatrixLive({
      programId: "pf-drift", cohort, schedule, outDir: join(base, "out-pfdr"), ledgerPath: join(base, "pfdr.sqlite"), env: {},
      transport: async (req) => ({ served_model_id: "wrong/model-id", usage: makeUsage(req.route, 100, 10) }),
    })).rejects.toThrow("E_SERVED_MODEL_DRIFT");

    // Cell drift, missing usage, wall-clock timeout, and E_STATE_EXISTS / E_SCOPE_BINDING
    let wallTick = 0;
    const wallRes = await runCompilerMatrixLive({
      programId: "wall-test", cohort, schedule, outDir: join(base, "out-wall"), ledgerPath: join(base, "wall.sqlite"), env: {},
      cellFilter: ["opus-5.5::bare::u-clean-1"],
      now: () => new Date(Date.parse("2026-12-15T04:00:00Z") + (wallTick++) * 400_000),
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), tool_calls: [{ id: "w1", name: "glob", arguments: {} }] },
    });
    expect(wallRes.cells[0]!.timed_out).toBe(true);
    expect(wallRes.stage0_receipt!.gates.timeouts).toBe(1);
    await expect(runCompilerMatrixLive({
      programId: "wall-test", cohort, schedule, outDir: join(base, "out-wall"), ledgerPath: join(base, "wall.sqlite"), env: {},
      transport: dummyTransport,
    })).rejects.toThrow("E_STATE_EXISTS");
    await expect(runCompilerMatrixLive({
      programId: "other-prog", cohort, schedule, outDir: join(base, "out-wall"), ledgerPath: join(base, "wall.sqlite"), resume: true, env: {},
      transport: dummyTransport,
    })).rejects.toThrow("E_SCOPE_BINDING");

    const driftRes = await runCompilerMatrixLive({
      programId: "cell-drift", cohort, schedule, outDir: join(base, "out-cdr"), ledgerPath: join(base, "cdr.sqlite"), env: {},
      cellFilter: ["opus-5.5::bare::u-clean-1"],
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }
        : { served_model_id: "anthropic/drifted-model", usage: makeUsage(req.route, 500, 100) },
    });
    expect(driftRes.cells[0]!.served_model_drift).toBe(true);
    expect(driftRes.stage0_receipt!.gates.served_model_drift).toBe(1);
  });
});

describe("3. real liveHttpTransport parsing, Stage-0 v2 end-to-end gate, abstention/activation fail-closed, full_3x5 Arm-3, and CLI secret scrubbing", () => {
  test("liveHttpTransport parses Anthropic tool_use + OpenRouter tool_calls, trims receipt IDs, maps TimeoutError to timed_out, and sends OpenRouter max_price + usage.include", async () => {
    const base = makeTmp("cm-livehttp-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    let turnSeen = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenRequests.push({ url, body });
      if (url.includes("api.anthropic.com")) {
        if ((body.messages as unknown[]).length === 1 && !body.tools) {
          return new Response(JSON.stringify({ id: "  msg_pf_ant  ", model: "claude-opus-5-5", usage: { input_tokens: 50, output_tokens: 5 }, content: [{ type: "text", text: "OK" }] }), { status: 200 });
        }
        turnSeen++;
        if (turnSeen === 1) {
          return new Response(JSON.stringify({ id: "  msg_ant_t1  ", model: "claude-opus-5-5", usage: { input_tokens: 400, output_tokens: 80 }, content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { relPath: "src/util.ts", startLine: 1, endLine: 2 } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "msg_ant_t2", model: "claude-opus-5-5", usage: { input_tokens: 600, output_tokens: 120 }, content: [{ type: "text", text: JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Read src/util.ts via liveHttpTransport; verified clean.", blockers: [], skill_activated: false }) }] }), { status: 200 });
      }
      // OpenRouter response (preflight or cell)
      if (!body.tools) {
        return new Response(JSON.stringify({ id: "  or_pf_1  ", model: body.model, usage: { prompt_tokens: 40, completion_tokens: 5, cost: 0.0002 }, choices: [{ message: { role: "assistant", content: "OK" } }] }), { status: 200 });
      }
      const msgs = body.messages as Array<{ role: string }>;
      if (!msgs.some((m) => m.role === "tool")) {
        return new Response(JSON.stringify({ id: "or_t1", model: body.model, usage: { prompt_tokens: 500, completion_tokens: 80, cost: 0.002 }, choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "tc_or_1", type: "function", function: { name: "glob", arguments: JSON.stringify({ pattern: "*.ts" }) } }] } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "or_t2", model: body.model, usage: { prompt_tokens: 700, completion_tokens: 100, cost: 0.003 }, choices: [{ message: { role: "assistant", content: JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Inspected repository files via OpenRouter tool loop cleanly.", blockers: [], skill_activated: true }) } }] }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await runCompilerMatrixLive({
        programId: "live-http-test", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "http.sqlite"),
        armPrompts: makePinnedArmPrompts(),
        cellFilter: ["opus-5.5::bare::u-clean-1", "neon-4::full-gstack::u-serious-1"],
        env: { ANTHROPIC_API_KEY: "stub-ant-key", OPENROUTER_API_KEY: "stub-or-key" },
      });
      expect(res.cells.length).toBe(2);
      expect(res.cells.every((c) => c.completed && c.turns_executed === 2 && c.tool_calls_executed === 1)).toBe(true);
      const neonReq = seenRequests.find((r) => r.url.includes("openrouter") && r.body.model === PINNED_NEON_ZDR_MODEL_ID && Array.isArray(r.body.tools));
      expect(neonReq).toBeDefined();
      expect((neonReq!.body.usage as { include?: boolean })?.include).toBe(true);
      expect((neonReq!.body.provider as { max_price?: { prompt?: number }; zdr?: boolean })?.max_price?.prompt).toBeGreaterThan(0);
      expect((neonReq!.body.provider as { zdr?: boolean })?.zdr).toBe(true);
      // Tool schemas carry real properties (never bare { type: "object" })
      const antCellReq = seenRequests.find((r) => r.url.includes("anthropic") && Array.isArray(r.body.tools));
      const rfTool = (antCellReq!.body.tools as Array<{ name: string; input_schema: { properties?: unknown } }>).find((t) => t.name === "read_file");
      expect(rfTool?.input_schema?.properties).toBeDefined();

      // TimeoutError maps cleanly to timed_out: true instead of throwing
      globalThis.fetch = (async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }) as unknown as typeof fetch;
      const toResp = await liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 100, cell_key: "c1", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: "stub" });
      expect(toResp.timed_out).toBe(true);
      expect(toResp.usage).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("100% abstention/refusal and omitted skill_activated fail Stage-0 v2 (STAGE0_V2_HOLD), never unlocking full_3x5", async () => {
    const base = makeTmp("cm-abstain-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const abstainRes = await runCompilerMatrixLive({
      programId: "abstain-hold", cohort, schedule, outDir: join(base, "out-ab"), ledgerPath: join(base, "ab.sqlite"), env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), final_review: { declared_verdict: "abstain", abstention_reason: "refusal", counterevidence_summary: "", blockers: [] } },
    });
    expect(abstainRes.ok).toBe(false);
    expect(abstainRes.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
    expect(abstainRes.stage0_receipt!.gates.cells_completed).toBe(0);

    // Omitted skill_activated defaults to false -> ACTIVATION_BELOW_50PCT hold
    const noActRes = await runCompilerMatrixLive({
      programId: "noact-hold", cohort, schedule, outDir: join(base, "out-na"), ledgerPath: join(base, "na.sqlite"), env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all files and hunks; no defects found.", blockers: [] } },
    });
    expect(noActRes.ok).toBe(false);
    expect(noActRes.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
    expect(noActRes.stage0_receipt!.gates.activation_rate).toBe(0);
    expect(noActRes.stage0_receipt!.failure_reasons.some((r) => r.startsWith("ACTIVATION_BELOW_50PCT"))).toBe(true);
  });

  test("completes 3x5=15 cells, verifies digest-checked receipt + bounds, runs full_3x5 with Arm-3 verification tools & constant prompt SHA, and enforces CLI secret scrubbing", async () => {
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
            { id: "t1", name: "glob", arguments: {} },
            { id: "t2", name: "git_diff", arguments: { op: "diff", args: ["--stat", "HEAD~1..HEAD"] } },
          ],
        };
      }
      const catchLarge = arm !== "bare";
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
    expect(res.cells.length).toBe(15);
    const rec = res.stage0_receipt!;
    expect(rec.verdict).toBe("STAGE0_V2_PASS");
    expect(rec.gates.bare_non_timeout_pass_rate).toBe(0.5);
    expect(rec.gates.activation_rate).toBe(1);
    expect(rec.scheduled_unit_ids).toEqual(["u-clean-1", "u-large-1", "u-serious-1"]);

    for (const b of neonBodies) {
      expect(b.model).toBe(PINNED_NEON_ZDR_MODEL_ID);
      expect(b.store).toBe(false);
      expect((b.usage as { include?: boolean })?.include).toBe(true);
      expect((b.provider as { zdr?: boolean; order?: string[]; max_price?: { prompt?: number } }).zdr).toBe(true);
      expect((b.provider as { order?: string[] }).order).toEqual(["google-vertex/global"]);
      expect((b.provider as { max_price?: { prompt?: number } }).max_price?.prompt).toBe(3);
    }
    for (const b of particleBodies) {
      expect(b.store).toBe(false);
      expect((b.usage as { include?: boolean })?.include).toBe(true);
      expect((b.provider as { order?: string[]; max_price?: { prompt?: number } }).order).toEqual(["particle-ai"]);
      expect((b.provider as { max_price?: { prompt?: number } }).max_price?.prompt).toBe(0.07);
    }

    // All Stage-0 read-only cells honestly attest STANDARD_READONLY_TOOL_POLICY + exact canonical tools
    for (const c of res.cells) {
      expect(c.tool_policy_sha256).toBe(STANDARD_READONLY_TOOL_POLICY.tool_policy_sha256);
      expect([...c.tools_exposed].sort()).toEqual([...STANDARD_READONLY_TOOL_POLICY.allowed_tools].sort());
    }

    // Receipt verifies cleanly, rejects wrong cohort digest and negative/out-of-range fields
    const receiptPath = join(outDir, "stage0-v2-receipt.json");
    expect(verifyStage0ReceiptFile(receiptPath, { cohortSha256: cohort.cohort_sha256 }).ok).toBe(true);
    expect(verifyStage0ReceiptFile(receiptPath, { cohortSha256: "0".repeat(64) }).issues).toContain("E_STAGE0_RECEIPT_COHORT_MISMATCH");

    const tamperedPath = join(base, "tampered-receipt.json");
    writeFileSync(tamperedPath, JSON.stringify({ ...rec, gates: { ...rec.gates, bare_non_timeout_pass_rate: 0.1 } }), "utf8");
    expect(verifyStage0ReceiptFile(tamperedPath).issues).toContain("E_STAGE0_RECEIPT_TAMPERED");

    const badBoundsBody = { ...rec, gates: { ...rec.gates, bare_non_timeout_pass_rate: -0.1, activation_rate: 1.5, budget_micros_total: -1 }, failure_reasons: ["FORCED"] };
    const { receipt_sha256: _drop, ...bb } = badBoundsBody;
    const badBoundsPath = join(base, "bad-bounds-receipt.json");
    writeFileSync(badBoundsPath, JSON.stringify({ ...bb, receipt_sha256: sha256Hex(JSON.stringify(bb)) }), "utf8");
    const badBoundsCheck = verifyStage0ReceiptFile(badBoundsPath);
    expect(badBoundsCheck.ok).toBe(false);
    expect(badBoundsCheck.issues).toContain("E_STAGE0_RECEIPT_BARE_CEILING");
    expect(badBoundsCheck.issues).toContain("E_STAGE0_RECEIPT_ACTIVATION");
    expect(badBoundsCheck.issues).toContain("E_STAGE0_RECEIPT_BUDGET");

    // full_3x5 requires verificationToolExecutor + pinned armPrompts; empty cellFilter returns ok:false; full run delivers Arm-3 verification tools and constant prompt SHA per (slot,arm)
    const armPrompts = makePinnedArmPrompts();
    const verifCalls: string[] = [];
    const verifExec: VerificationToolExecutor = async (_ws, tool) => { verifCalls.push(tool); return { ok: true, tool }; };
    expect(() => validateLiveRunConfig({ programId: "full-noverif", wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: receiptPath, armPrompts, cohort, schedule, outDir: join(base, "out-nv"), ledgerPath: join(base, "nv.sqlite"), env: {}, transport })).toThrow(ToolPolicyError);
    const emptyFilterFull = await runCompilerMatrixLive({ programId: "full-empty", wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: receiptPath, armPrompts, verificationToolExecutor: verifExec, cellFilter: [], cohort, schedule, outDir: join(base, "out-ef"), ledgerPath: join(base, "ef.sqlite"), env: {}, transport });
    expect(emptyFilterFull.ok).toBe(false);

    const fullRun = await runCompilerMatrixLive({
      programId: "full-ok-run", wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: receiptPath, armPrompts, verificationToolExecutor: verifExec, cohort, schedule, outDir: join(base, "out-full"), ledgerPath: join(base, "full.sqlite"), env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) };
        const [, arm] = req.cell_key.split("::");
        if (req.turn === 1 && arm === "tools-minimal-instructions") {
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), tool_calls: [{ id: "vt1", name: "run_typecheck", arguments: {} }] };
        }
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100), final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all hunks and verified full wave cleanly.", blockers: [], skill_activated: true } };
      },
    });
    expect(fullRun.ok).toBe(true);
    expect(fullRun.cells.length).toBe(45);
    expect(verifCalls.length).toBe(9);
    const arm3Cells = fullRun.cells.filter((c) => c.arm_id === "tools-minimal-instructions");
    expect(arm3Cells.every((c) => c.tool_policy_sha256 === VERIFICATION_TOOLS_POLICY.tool_policy_sha256)).toBe(true);
    const opusBarePromptShas = new Set(fullRun.cells.filter((c) => c.model_slot === "opus-5.5" && c.arm_id === "bare").map((c) => c.rendered_prompt_sha256));
    expect(opusBarePromptShas.size).toBe(1);

    // Gate holds on ceiling or low activation
    const ceilingHold = evaluateStage0V2Gate({ cohort, approved_scope_hash: res.approved_scope_hash, head_timestamp_utc: res.head_timestamp_utc, cap_stops: 0, budget_status: res.budget_status, cells: res.cells.map((c) => (c.arm_id === "bare" ? { ...c, severe_caught: c.severe_total, severe_missed: 0 } : c)) });
    expect(ceilingHold.verdict).toBe("STAGE0_V2_HOLD");
    const lowActHold = evaluateStage0V2Gate({ cohort, approved_scope_hash: res.approved_scope_hash, head_timestamp_utc: res.head_timestamp_utc, cap_stops: 0, budget_status: res.budget_status, cells: res.cells.map((c) => ({ ...c, skill_activated: false })) });
    expect(lowActHold.verdict).toBe("STAGE0_V2_HOLD");

    // CLI preflight, secret hygiene (--coordinator-token rejected & never echoed, error scrubbing)
    const cohortPath = join(base, "cohort.json"), schedPath = join(base, "sched.json");
    writeFileSync(cohortPath, JSON.stringify(cohort), "utf8");
    writeFileSync(schedPath, JSON.stringify(schedule), "utf8");
    const cliOk = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite")], {});
    expect(cliOk.exitCode).toBe(0);
    expect(cliOk.payload.approved_scope_hash).toBe(res.approved_scope_hash);
    const cliBad = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite"), "--wave", "full_3x5"], {});
    expect(cliBad.exitCode).toBe(1);
    expect(cliBad.payload.code).toBe("E_STAGE0_RECEIPT_REQUIRED");
    const secretVal = "coord_secret_token_9876543210";
    const cliTokArg = await runLiveRunnerCli(["--coordinator-token=" + secretVal], {});
    expect(cliTokArg.exitCode).toBe(2);
    expect(JSON.stringify(cliTokArg.payload)).not.toContain(secretVal);
    const cliOrphanAuth = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite"), "--authority-id", "pba_1"], {});
    expect(cliOrphanAuth.exitCode).toBe(2);
    const synthBearer = "Bearer " + "z".repeat(24);
    const cliScrub = await runLiveRunnerCli(["--cohort", join(base, "missing-" + synthBearer + ".json"), "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite")], { PROGRAM_BUDGET_TOKEN: secretVal });
    expect(cliScrub.exitCode).toBe(1);
    expect(JSON.stringify(cliScrub.payload)).not.toContain("z".repeat(24));
  });

  test("timed-out cell marks reservation unknown and holds Stage-0 v2 gate even after resume", async () => {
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
