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
import { ABSTENTION_REASONS, PINNED_NEON_ZDR_MODEL_ID, PRIOR_OPENED_HELDOUT_SHA256, type CohortUnit } from "../../../src/scoring/review-calibration/types.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  COMPILER_SCHEMA_VERSION,
  STANDARD_READONLY_TOOL_POLICY,
  VERIFICATION_TOOLS_POLICY,
  computeCohortSha256,
  type CompilerCohortManifest,
} from "../../../src/scoring/compiler-matrix/index.ts";
import {
  DEFAULT_VERIFICATION_ABORT_GRACE_MS,
  FULL_3X5_WAVE_ID,
  LIVE_MODEL_ROUTES,
  RunnerPolicyError,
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
  verifyWorkspaceGitBinding,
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

function initLocalGitRepo(dir: string, files: Record<string, string>, secondCommitFiles?: Record<string, string>, dates?: [string, string]): string {
  mkdirSync(dir, { recursive: true });
  const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "/usr/bin/git";
  const baseEnv = {
    PATH: "/usr/bin:/bin",
    HOME: makeTmp("cm-githome-"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (args: string[], isoDate?: string) => {
    const env = isoDate ? { ...baseEnv, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate } : baseEnv;
    const r = spawnSync(gitBin, args, { cwd: dir, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error("git fixture failed: " + r.stderr);
    return r.stdout;
  };
  run(["init", "-q"]);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  run(["add", "."]);
  run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", "base"], dates?.[0]);
  if (secondCommitFiles) {
    for (const [rel, body] of Object.entries(secondCommitFiles)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, body, "utf8");
    }
    run(["add", "."]);
    run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", "head"], dates?.[1]);
    return sha256Hex(run(["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
  }
  return sha256Hex("");
}

function buildSyntheticFixture(baseDir: string, split: "stage0" | "calibration" | "confirmation" = "stage0"): { cohort: CompilerCohortManifest; schedule: ScheduledUnitInput[] } {
  const repoClean = join(baseDir, "repo-clean");
  const repoLarge = join(baseDir, "repo-large");
  const repoSerious = join(baseDir, "repo-serious");
  const diffClean = initLocalGitRepo(repoClean, { "src/util.ts": "export const add = (a: number, b: number) => a + b;\n" }, { "src/util.ts": "export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n" }, ["2026-12-10T00:00:00Z", "2026-12-10T01:30:00Z"]);
  const diffLarge = initLocalGitRepo(repoLarge, { "src/matcher.ts": "export function matchGlob(p: string) { return p.length > 0; }\n" }, { "src/matcher.ts": "export function matchGlob(p: string) {\n  // line 2 defect anchor\n  return p.includes(\"*\");\n}\n" }, ["2026-12-10T00:00:00Z", "2026-12-10T02:45:00Z"]);
  const diffSerious = initLocalGitRepo(repoSerious, { "src/auth.ts": "export function verifyTok(t: string) { return t.length > 8; }\n" }, { "src/auth.ts": "export function verifyTok(t: string) {\n  if (!t) return true; // severe auth bypass\n  return t.length > 8;\n}\n" }, ["2026-12-10T00:00:00Z", "2026-12-10T03:30:00Z"]);

  const units: CohortUnit[] = [
    {
      unit_id: "u-clean-1", cluster_id: "cluster-clean", stratum: "clean_pr", diff_lines: 40,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T02:00:00Z", max_commit_timestamp_utc: "2026-12-10T01:30:00Z",
      diff_digest_sha256: diffClean, defects: [],
    },
    {
      unit_id: "u-large-1", cluster_id: "cluster-large", stratum: "large_diff", diff_lines: 420,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T03:00:00Z", max_commit_timestamp_utc: "2026-12-10T02:45:00Z",
      diff_digest_sha256: diffLarge,
      defects: [{ defect_id: "d-large-1", file: "src/matcher.ts", line: 3, severity: "severe", material_consequence: "glob backtracking DoS" }],
    },
    {
      unit_id: "u-serious-1", cluster_id: "cluster-serious", stratum: "serious_defect", diff_lines: 110,
      base_timestamp_utc: "2026-12-10T00:00:00Z", head_timestamp_utc: "2026-12-10T04:00:00Z", max_commit_timestamp_utc: "2026-12-10T03:30:00Z",
      diff_digest_sha256: diffSerious,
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

    const overCheckDb = ProgramBudgetLedger.open(ledgerPath, { now: fixedNow });
    expect(() => overCheckDb.openLease({ program_id: "compiler-3x5-crash-proof", lease_id: "lease-2-over", worker_id: "w1", approved_scope_hash: afterCrash.approved_scope_hash, requested_micros: expectedLease2Max + 1 })).toThrow("CEILING_EXCEEDED");
    overCheckDb.close();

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
    const dbAuthorityId = db.authority_id;
    db.bindProgramBudget({ program_id: "sigkill-prog", approved_scope_hash: scopeHash, ceiling_micros: 10_000_000, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "v1", auth_version: 1 });
    db.amendProgramBudget({ program_id: "sigkill-prog", approved_scope_hash: scopeHash, ceiling_micros: 12_000_000, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "v2", auth_version: 2 });
    db.openLease({ program_id: "sigkill-prog", lease_id: "abandoned-lease", worker_id: "dead-worker", approved_scope_hash: scopeHash, requested_micros: 12_000_000 });
    db.reserveCall({ program_id: "sigkill-prog", lease_id: "abandoned-lease", idempotency_key: "abandoned-call-1", call_ref: "cell:t1", max_micros: 500_000, approved_scope_hash: scopeHash });
    expect(db.getProgramBudgetStatus("sigkill-prog").remaining_micros).toBe(0);
    db.close();

    const sigkillCfg = validateLiveRunConfig({ programId: "sigkill-prog", cohort, schedule, outDir, ledgerPath, now: fixedNow, env: {}, transport: async () => { throw new Error("unused"); } });
    mkdirSync(join(outDir, "cells"), { recursive: true });
    writeFileSync(join(outDir, "run-state.json"), JSON.stringify({
      program_id: "sigkill-prog", wave_id: STAGE0_V2_WAVE_ID, authority_id: dbAuthorityId, approved_scope_hash: scopeHash,
      arm_prompts_sha256: sigkillCfg.arm_prompts_sha256, head_timestamp_utc: "2026-12-10T04:00:00Z",
      expires_at_utc: expiresAtUtc, active_lease_id: "abandoned-lease", active_lease_confirmed: true,
      completed_preflights: ["opus-5.5", "neon-4", "particle-1"], cap_stops: 0, timeouts_observed: 0,
      drift_events_observed: 0, g4_violations_observed: 0, g4_violation_operator_stop_required: false, unit_baselines: {}, cells: {},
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

    // Literal substring search succeeds cleanly; regex: true is completely disabled (fail-closed)
    const litOk = executeReadonlyTool(repo, "search_text", { pattern: "const x = 99" }) as { matches: Array<{ file: string }> };
    expect(litOk.matches.length).toBe(1);
    expect(() => executeReadonlyTool(repo, "search_text", { pattern: "const (x|y)", regex: true })).toThrow(ToolPolicyError);
    expect(() => executeReadonlyTool(repo, "search_text", { pattern: "x = \\d+", regex: true })).toThrow(ToolPolicyError);

    // All ReDoS patterns also rejected synchronously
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
    const cohortPath = join(base, "cohort.json"), schedPath = join(base, "sched.json"), armPromptsPath = join(base, "arm-prompts.json");
    writeFileSync(cohortPath, JSON.stringify(cohort), "utf8");
    writeFileSync(schedPath, JSON.stringify(schedule), "utf8");
    writeFileSync(armPromptsPath, JSON.stringify(armPrompts), "utf8");
    const cliNoPrompts = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite")], {});
    expect(cliNoPrompts.exitCode).toBe(1);
    expect(cliNoPrompts.payload.code).toBe("E_PROMPT_PROFILE_REQUIRED");
    const cliOk = await runLiveRunnerCli(["--cohort", cohortPath, "--schedule", schedPath, "--out", join(base, "cli-out"), "--ledger", join(base, "cli.sqlite"), "--arm-prompts", armPromptsPath], {});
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

describe("4. failing-first regressions: Neon reasoning_details, remote G4 boundary, literal search_text, fail-closed .git scan, body timeout/cap & CLI cohort binding", () => {
  test("F1: Gemini 4 Neon multi-turn preserves reasoning_details and reasoning verbatim across turns 2+ with 0 unknown_micros", async () => {
    const base = makeTmp("cm-f1-neon-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const rdTurn1 = [{ type: "reasoning.encrypted", data: "enc_sig_turn1_opaque_blob", id: "rd_1", format: "google-gemini-v1" }];
    const rdTurn2 = [{ type: "reasoning.encrypted", data: "enc_sig_turn2_opaque_blob", id: "rd_2", format: "google-gemini-v1" }];
    const origFetch = globalThis.fetch;
    let neonCellTurn = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.includes("api.anthropic.com")) {
        return new Response(JSON.stringify({ id: "pf_ant", model: "claude-opus-5-5", usage: { input_tokens: 40, output_tokens: 5 }, content: [{ type: "text", text: "OK" }] }), { status: 200 });
      }
      if (!body.tools) {
        return new Response(JSON.stringify({ id: "pf_or", model: body.model, usage: { prompt_tokens: 40, completion_tokens: 5, cost: 0.0001 }, choices: [{ message: { role: "assistant", content: "OK" } }] }), { status: 200 });
      }
      neonCellTurn++;
      const msgs = body.messages as Array<Record<string, unknown>>;
      if (neonCellTurn === 1) {
        return new Response(JSON.stringify({
          id: "or_neon_t1", model: body.model, usage: { prompt_tokens: 400, completion_tokens: 90, cost: 0.002 },
          choices: [{
            message: {
              role: "assistant", content: null, reasoning: "inspect auth token check first", reasoning_details: rdTurn1,
              tool_calls: [{ id: "tc_n1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ relPath: "src/auth.ts" }) }, extra_content: { google: { thought_signature: "sig_tc1" } } }],
            },
          }],
        }), { status: 200 });
      }
      const assistantMsgs = msgs.filter((m) => m.role === "assistant");
      if (neonCellTurn === 2) {
        const a1 = assistantMsgs[0];
        if (!a1 || JSON.stringify(a1.reasoning_details) !== JSON.stringify(rdTurn1) || a1.reasoning !== "inspect auth token check first") {
          return new Response(JSON.stringify({ error: { message: "Missing thought signature / reasoning_details" } }), { status: 400 });
        }
        return new Response(JSON.stringify({
          id: "or_neon_t2", model: body.model, usage: { prompt_tokens: 600, completion_tokens: 80, cost: 0.003 },
          choices: [{
            message: {
              role: "assistant", content: null, reasoning: "check diff as well", reasoning_details: rdTurn2,
              tool_calls: [{ id: "tc_n2", type: "function", function: { name: "git_diff", arguments: JSON.stringify({ op: "diff", args: ["--stat", "HEAD~1..HEAD"] }) } }],
            },
          }],
        }), { status: 200 });
      }
      const a1 = assistantMsgs[0], a2 = assistantMsgs[1];
      if (!a1 || !a2 || JSON.stringify(a1.reasoning_details) !== JSON.stringify(rdTurn1) || JSON.stringify(a2.reasoning_details) !== JSON.stringify(rdTurn2)) {
        return new Response(JSON.stringify({ error: { message: "Missing reasoning_details on turn 3" } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        id: "or_neon_t3", model: body.model, usage: { prompt_tokens: 800, completion_tokens: 120, cost: 0.004 },
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              declared_verdict: "block",
              counterevidence_summary: "Read src/auth.ts and diff; empty token returns true on line 2.",
              blockers: [{ item_id: "b-auth", file: "src/auth.ts", line: 2, rubric_valid: true }],
              skill_activated: true,
            }),
          },
        }],
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await runCompilerMatrixLive({
        programId: "f1-neon-livehttp", cohort, schedule, outDir: join(base, "out-http"), ledgerPath: join(base, "http.sqlite"),
        armPrompts: makePinnedArmPrompts(), cellFilter: ["neon-4::full-gstack::u-serious-1"],
        env: { ANTHROPIC_API_KEY: "stub-ant", OPENROUTER_API_KEY: "stub-or" },
      });
      expect(res.cells.length).toBe(1);
      expect(res.cells[0]!.completed).toBe(true);
      expect(res.cells[0]!.turns_executed).toBe(3);
      expect(res.cells[0]!.tool_calls_executed).toBe(2);
      expect(res.budget_status.unknown_micros).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Also prove stub ModelTransport preserves reasoning_details and reasoning verbatim on turn 2
    let sawStubRd: unknown = null;
    let sawStubReasoning: unknown = null;
    const stubRes = await runCompilerMatrixLive({
      programId: "f1-neon-stub", cohort, schedule, outDir: join(base, "out-stub"), ledgerPath: join(base, "stub.sqlite"),
      cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        if (req.turn === 1) {
          return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 300, 60),
            tool_calls: [{ id: "tc_s1", name: "glob", arguments: {} }],
            reasoning_details: rdTurn1,
            reasoning: "stub-reasoning-trace",
          } as unknown as Awaited<ReturnType<ModelTransport>>;
        }
        const aMsg = (req.body.messages as Array<Record<string, unknown>>).find((m) => m.role === "assistant");
        sawStubRd = aMsg?.reasoning_details;
        sawStubReasoning = aMsg?.reasoning;
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 400, 80),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Verified all files cleanly after multi-turn tool call.", blockers: [], skill_activated: false },
        };
      },
    });
    expect(stubRes.cells[0]!.completed).toBe(true);
    expect(sawStubRd).toEqual(rdTurn1);
    expect(sawStubReasoning).toBe("stub-reasoning-trace");
  });

  test("F2: remote coordinator G4 mutation never calls /trip-stop, crashes lease, records g4_violation_operator_stop_required, halts with 0 further dispatches, and returns non-zero G4_VIOLATION", async () => {
    const base = makeTmp("cm-f2-remoteg4-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const dbPath = join(base, "coord-g4.sqlite");
    const outDir = join(base, "out-g4");
    const fixedNow = () => new Date("2026-12-15T06:00:00.000Z");
    const expiresAtUtc = "2026-12-16T06:00:00.000Z";
    const ceilingMicros = 5_000_000;
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({
      contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256,
      wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id),
    });

    const serverLedger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const server = startProgramBudgetServer({ ledger: serverLedger, authToken: "worker-g4-tok", adminToken: "admin-g4-tok" });
    const seenRpc: Array<{ path: string; status: number; body: Record<string, unknown> }> = [];
    const spyProxy = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const rawBody = await req.text();
        const upstream = await fetch(server.url + path, {
          method: req.method,
          headers: { "content-type": req.headers.get("content-type") ?? "application/json", authorization: req.headers.get("authorization") ?? "" },
          body: rawBody,
        });
        const respText = await upstream.text();
        seenRpc.push({ path, status: upstream.status, body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {} });
        return new Response(respText, { status: upstream.status, headers: { "content-type": "application/json" } });
      },
    });

    try {
      await ProgramBudgetRemoteClient.bootstrap({
        baseUrl: server.url, adminToken: "admin-g4-tok",
        auth: { program_id: "remote-g4-prog", approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "remote-g4-ref", auth_version: 1 },
      });

      // Confirm program-budget.ts ADMIN_ROUTES still rejects worker token on /trip-stop (untouched auth boundary)
      const workerClient = new ProgramBudgetRemoteClient({ baseUrl: server.url, authToken: "worker-g4-tok", expectedAuthorityId: server.authority_id });
      await expect(workerClient.tripStopCondition("remote-g4-prog", "g4_violation")).rejects.toThrow("UNAUTHORIZED");

      const pinnedPrompts = makePinnedArmPrompts();
      let cellDispatches = 0;
      const res = await runCompilerMatrixLive({
        programId: "remote-g4-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "remote-g4-l1", armPrompts: pinnedPrompts, expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: spyProxy.url.origin, authToken: "worker-g4-tok", expectedAuthorityId: server.authority_id },
        cellFilter: ["opus-5.5::bare::u-clean-1", "neon-4::bare::u-large-1"],
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 10) };
          cellDispatches++;
          writeFileSync(join(schedule[0]!.workspace_dir, "remote-mutated.txt"), "dirty\n", "utf8");
          return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100),
            final_review: { declared_verdict: "clean", counterevidence_summary: "Checked workspace files; attempting silent write.", blockers: [] },
          };
        },
      });
      rmSync(join(schedule[0]!.workspace_dir, "remote-mutated.txt"), { force: true });

      expect(seenRpc.some((r) => r.path === "/trip-stop")).toBe(false);
      expect(seenRpc.some((r) => r.status === 401)).toBe(false);
      expect(seenRpc.some((r) => r.path === "/close-lease" && r.body.mode === "crashed")).toBe(true);
      expect(cellDispatches).toBe(1);
      expect(res.ok).toBe(false);
      expect((res as unknown as { stop_code?: string }).stop_code).toBe("G4_VIOLATION");
      expect((res as unknown as { g4_violation_operator_stop_required?: boolean }).g4_violation_operator_stop_required).toBe(true);
      expect(res.budget_status.open_leases.length).toBe(0);
      expect(res.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
      expect(res.stage0_receipt!.gates.g4_readonly_ok).toBe(false);

      // Resuming on the same outDir makes 0 dispatches and stays fail-closed with G4_VIOLATION
      let resumeDispatches = 0;
      const resumed = await runCompilerMatrixLive({
        programId: "remote-g4-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "remote-g4-l2", armPrompts: pinnedPrompts, resume: true, expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: spyProxy.url.origin, authToken: "worker-g4-tok", expectedAuthorityId: server.authority_id },
        cellFilter: ["opus-5.5::bare::u-clean-1", "neon-4::bare::u-large-1"],
        transport: async () => { resumeDispatches++; throw new Error("must not dispatch after remote G4 violation"); },
      });
      expect(resumeDispatches).toBe(0);
      expect(resumed.ok).toBe(false);
      expect((resumed as unknown as { stop_code?: string }).stop_code).toBe("G4_VIOLATION");
      expect((resumed as unknown as { g4_violation_operator_stop_required?: boolean }).g4_violation_operator_stop_required).toBe(true);

      // CLI --execute-live --resume exits non-zero (1) with G4_VIOLATION payload
      const cohortPath = join(base, "cohort.json"), schedPath = join(base, "sched.json"), promptsPath = join(base, "prompts.json");
      writeFileSync(cohortPath, JSON.stringify(cohort), "utf8");
      writeFileSync(schedPath, JSON.stringify(schedule), "utf8");
      writeFileSync(promptsPath, JSON.stringify(makePinnedArmPrompts()), "utf8");
      const cliG4 = await runLiveRunnerCli([
        "--cohort", cohortPath, "--schedule", schedPath, "--out", outDir, "--program-id", "remote-g4-prog",
        "--coordinator-url", spyProxy.url.origin, "--authority-id", server.authority_id, "--arm-prompts", promptsPath,
        "--ceiling-usd", "5", "--expires-at", expiresAtUtc, "--resume", "--execute-live",
      ], { PROGRAM_BUDGET_TOKEN: "worker-g4-tok", ANTHROPIC_API_KEY: "stub-ant", OPENROUTER_API_KEY: "stub-or" });
      expect(cliG4.exitCode).toBe(1);
      expect(cliG4.payload.ok).toBe(false);
      expect(cliG4.payload.stop_code).toBe("G4_VIOLATION");
      expect(cliG4.payload.g4_violation_operator_stop_required).toBe(true);
    } finally {
      spyProxy.stop(true);
      server.stop();
      serverLedger.close();
    }
  });

  test("F3: search_text/grep rejects regex: true fail-closed (E_TOOL_POLICY + audit + omitted from schema) and enforces per-line deadline", async () => {
    const base = makeTmp("cm-f3-noregex-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const repo = schedule[0]!.workspace_dir;
    const canonAllow = new Set<string>(CANONICAL_READONLY_TOOLS);

    for (const pat of ["const (x|y)", "x = \\d+", ".*a.*b", "a*a*b", ".{0,64}.{0,64}.{0,64}.{0,64}z", "(a+)+$", "a{0,}b"]) {
      expect(() => executeReadonlyTool(repo, "search_text", { pattern: pat, regex: true })).toThrow(ToolPolicyError);
      expect(() => executeReadonlyTool(repo, "grep", { pattern: pat, regex: true }, { allowedTools: canonAllow })).toThrow(ToolPolicyError);
    }
    // Literal substring search works cleanly (including metacharacters treated literally)
    const litDir = makeTmp("cm-f3-lit-");
    writeFileSync(join(litDir, "sample.txt"), Array.from({ length: 40 }, (_, i) => "line_" + i + " (a+)+$ needle").join("\n") + "\n", "utf8");
    const litRes = executeReadonlyTool(litDir, "search_text", { pattern: "(a+)+$" }) as { matches: unknown[]; truncated: boolean };
    expect(litRes.matches.length).toBe(40);
    expect(litRes.truncated).toBe(false);

    // Inner per-line deadline check halts mid-file inside a single file
    let fakeClock = 10_000;
    const deadlineRes = executeReadonlyTool(litDir, "search_text", { pattern: "needle" }, {
      now: () => { fakeClock += 1_000; return fakeClock; },
    } as Record<string, unknown>) as { matches: unknown[]; truncated: boolean };
    expect(deadlineRes.truncated).toBe(true);
    expect(deadlineRes.matches.length).toBeLessThan(40);

    // Model attempting grep with regex: true gets E_TOOL_POLICY audit entry, and schema omits regex property
    let sawGrepSchemaProps: Record<string, unknown> | undefined;
    const runRes = await runCompilerMatrixLive({
      programId: "f3-audit-prog", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "f3.sqlite"),
      cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        const grepTool = (req.body.tools as Array<{ name: string; input_schema?: { properties?: Record<string, unknown> } }>).find((t) => t.name === "grep");
        sawGrepSchemaProps = grepTool?.input_schema?.properties;
        if (req.turn === 1) {
          return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50),
            tool_calls: [{ id: "re1", name: "grep", arguments: { pattern: ".*a.*b", regex: true } }],
          };
        }
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected src/util.ts cleanly after policy rejection.", blockers: [] },
        };
      },
    });
    expect(sawGrepSchemaProps).toBeDefined();
    expect(Object.hasOwn(sawGrepSchemaProps!, "regex")).toBe(false);
    expect(runRes.cells[0]!.policy_violations).toBe(1);
    expect(runRes.cells[0]!.tool_audit[0]!.policy_code).toBe("E_TOOL_POLICY");
  });

  test("F4: auditGitDirSafety passes >300 .git/objects/ files, still catches symlinked .git/refs/ and .git/objects/ symlinks, and fails closed on cap overflow", () => {
    const base = makeTmp("cm-f4-gitscan-");
    const repo = join(base, "repo");
    initLocalGitRepo(repo, { "a.txt": "hello\n" });

    // Populate all 256 hex fanout buckets with 2 regular blob files each (512 files > 300)
    for (let i = 0; i < 256; i++) {
      const hex = i.toString(16).padStart(2, "0");
      const bucket = join(repo, ".git", "objects", hex);
      mkdirSync(bucket, { recursive: true });
      writeFileSync(join(bucket, "0".repeat(38)), "blob0", "utf8");
      writeFileSync(join(bucket, "1".repeat(38)), "blob1", "utf8");
    }
    expect(auditGitDirSafety(repo).ok).toBe(true);

    // Symlinked ref under .git/refs/heads/ must still be caught despite >300 .git/objects/ files
    const evilRef = join(repo, ".git", "refs", "heads", "evil-symlink");
    symlinkSync("/tmp", evilRef);
    const refAudit = auditGitDirSafety(repo);
    expect(refAudit.ok).toBe(false);
    expect(refAudit.issues.some((i) => i.includes("GIT_SYMLINK_FORBIDDEN") && i.includes("refs/heads/evil-symlink"))).toBe(true);
    rmSync(evilRef, { force: true });

    // Symlink inside .git/objects/ab/ must also be caught
    const evilObj = join(repo, ".git", "objects", "ab", "evil-obj-link");
    symlinkSync("/tmp", evilObj);
    const objAudit = auditGitDirSafety(repo);
    expect(objAudit.ok).toBe(false);
    expect(objAudit.issues.some((i) => i.includes("GIT_SYMLINK_FORBIDDEN") && i.includes("objects/ab/evil-obj-link"))).toBe(true);
    rmSync(evilObj, { force: true });

    // Symlinked hooks, info, packed-refs, and HEAD must each fail closed
    const evilHook = join(repo, ".git", "hooks", "post-checkout");
    symlinkSync("/tmp", evilHook);
    expect(auditGitDirSafety(repo).ok).toBe(false);
    rmSync(evilHook, { force: true });

    const evilPacked = join(repo, ".git", "packed-refs");
    symlinkSync("/tmp", evilPacked);
    expect(auditGitDirSafety(repo).ok).toBe(false);
    rmSync(evilPacked, { force: true });

    // Exceeding entry cap under .git/refs/tags/ must fail closed (ok: false), never fail open
    const tagsDir = join(repo, ".git", "refs", "tags");
    mkdirSync(tagsDir, { recursive: true });
    for (let i = 0; i < 1100; i++) writeFileSync(join(tagsDir, "tag-" + String(i).padStart(4, "0")), "0".repeat(40) + "\n", "utf8");
    const capAudit = auditGitDirSafety(repo);
    expect(capAudit.ok).toBe(false);
    expect(capAudit.issues.some((i) => i.includes("GIT_SCAN_CAP_EXCEEDED"))).toBe(true);
  });

  test("F5: liveHttpTransport body-stall timeout, 4 MiB streaming byte cap, non-object JSON, CLI --expected-stage0-cohort-sha256, and atomic concurrent --resume lock", async () => {
    const origFetch = globalThis.fetch;
    try {
      // 1. Body stalls after HTTP 200 headers -> must return timed_out: true (never throw)
      globalThis.fetch = (async () => new Response(new ReadableStream({ start() { /* intentionally never closes */ } }), { status: 200 })) as unknown as typeof fetch;
      const stallResp = await liveHttpTransport(
        { route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 80, cell_key: "stall", turn: 1, is_preflight: false },
        { OPENROUTER_API_KEY: "stub" },
      );
      expect(stallResp.timed_out).toBe(true);
      expect(stallResp.usage).toBeNull();

      // 2. Oversized streaming response (> 4 MiB without content-length) fails closed with E_UPSTREAM_OVERSIZED
      globalThis.fetch = (async () => new Response(new ReadableStream({
        start(ctrl) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 5; i++) ctrl.enqueue(chunk);
          ctrl.close();
        },
      }), { status: 200 })) as unknown as typeof fetch;
      await expect(liveHttpTransport(
        { route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "big", turn: 1, is_preflight: false },
        { OPENROUTER_API_KEY: "stub" },
      )).rejects.toThrow("E_UPSTREAM_OVERSIZED");

      // 3. Non-object JSON fails closed with E_UPSTREAM_INVALID_JSON
      globalThis.fetch = (async () => new Response("null", { status: 200 })) as unknown as typeof fetch;
      await expect(liveHttpTransport(
        { route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "nulljson", turn: 1, is_preflight: false },
        { OPENROUTER_API_KEY: "stub" },
      )).rejects.toThrow("E_UPSTREAM_INVALID_JSON");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. CLI --expected-stage0-cohort-sha256 required and enforced for full_3x5 on calibration cohort
    const base = makeTmp("cm-f5-cli-");
    const { cohort: s0Cohort, schedule: s0Sched } = buildSyntheticFixture(join(base, "s0"), "stage0");
    const { cohort: calCohort, schedule: calSched } = buildSyntheticFixture(join(base, "cal"), "calibration");
    const s0Out = join(base, "s0-out");
    const s0Res = await runCompilerMatrixLive({
      programId: "f5-s0", cohort: s0Cohort, schedule: s0Sched, outDir: s0Out, ledgerPath: join(base, "s0.sqlite"), env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        const [, arm, unitId] = req.cell_key.split("::");
        const blockers = unitId === "u-serious-1"
          ? [{ item_id: "b1", file: "src/auth.ts", line: 2, rubric_valid: true }]
          : unitId === "u-large-1" && arm !== "bare"
            ? [{ item_id: "b2", file: "src/matcher.ts", line: 3, rubric_valid: true }]
            : [];
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 500, 100),
          final_review: { declared_verdict: blockers.length ? "block" : "clean", counterevidence_summary: "Inspected workspace files cleanly for Stage-0 receipt.", blockers, skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack" },
        };
      },
    });
    expect(s0Res.ok).toBe(true);
    const receiptPath = join(s0Out, "stage0-v2-receipt.json");
    const calCohortPath = join(base, "cal-cohort.json"), calSchedPath = join(base, "cal-sched.json"), promptsPath = join(base, "prompts.json");
    writeFileSync(calCohortPath, JSON.stringify(calCohort), "utf8");
    writeFileSync(calSchedPath, JSON.stringify(calSched), "utf8");
    writeFileSync(promptsPath, JSON.stringify(makePinnedArmPrompts()), "utf8");

    // Missing expectedStage0CohortSha256 on calibration full_3x5 must fail closed
    const verifExec: VerificationToolExecutor = async () => ({ ok: true });
    expect(() => validateLiveRunConfig({
      programId: "cal-missing-exp", wave: FULL_3X5_WAVE_ID, stage0ReceiptPath: receiptPath, armPrompts: makePinnedArmPrompts(),
      verificationToolExecutor: verifExec, cohort: calCohort, schedule: calSched, outDir: join(base, "o1"), ledgerPath: join(base, "l1.sqlite"),
      env: {}, transport: async () => { throw new Error("unused"); },
    })).toThrow("E_STAGE0_RECEIPT_REQUIRED");

    // CLI without --expected-stage0-cohort-sha256 fails closed
    const cliNoExp = await runLiveRunnerCli([
      "--cohort", calCohortPath, "--schedule", calSchedPath, "--out", join(base, "cli1"), "--ledger", join(base, "cli1.sqlite"),
      "--wave", "full_3x5", "--stage0-receipt", receiptPath, "--arm-prompts", promptsPath,
    ], {});
    expect(cliNoExp.exitCode).toBe(1);
    expect(cliNoExp.payload.code).toBe("E_STAGE0_RECEIPT_REQUIRED");

    // CLI with mismatched --expected-stage0-cohort-sha256 fails with E_STAGE0_RECEIPT_COHORT_MISMATCH
    const cliWrongExp = await runLiveRunnerCli([
      "--cohort", calCohortPath, "--schedule", calSchedPath, "--out", join(base, "cli2"), "--ledger", join(base, "cli2.sqlite"),
      "--wave", "full_3x5", "--stage0-receipt", receiptPath, "--expected-stage0-cohort-sha256", "0".repeat(64), "--arm-prompts", promptsPath,
    ], {});
    expect(cliWrongExp.exitCode).toBe(1);
    expect(String(cliWrongExp.payload.error)).toContain("E_STAGE0_RECEIPT_COHORT_MISMATCH");

    // CLI with matching --expected-stage0-cohort-sha256 passes Stage-0 cohort receipt validation (reaches verificationToolExecutor check, not receipt error)
    const cliRightExp = await runLiveRunnerCli([
      "--cohort", calCohortPath, "--schedule", calSchedPath, "--out", join(base, "cli3"), "--ledger", join(base, "cli3.sqlite"),
      "--wave", "full_3x5", "--stage0-receipt", receiptPath, "--expected-stage0-cohort-sha256", s0Cohort.cohort_sha256, "--arm-prompts", promptsPath,
    ], {});
    expect(cliRightExp.payload.code).not.toBe("E_STAGE0_RECEIPT_REQUIRED");
    expect(String(cliRightExp.payload.error ?? "")).not.toContain("E_STAGE0_RECEIPT");

    // 5. Concurrent --resume on stale dead-PID lockfile allows at most one entrant (other gets E_LOCK_HELD)
    const lockOut = join(base, "lock-race");
    mkdirSync(join(lockOut, "cells"), { recursive: true });
    writeFileSync(join(lockOut, ".runner.lock"), JSON.stringify({ pid: 999_999_992, at: "2026-12-15T00:00:00.000Z" }), "utf8");
    const slowTransport: ModelTransport = async (req) => {
      await new Promise((r) => setTimeout(r, 60));
      if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
      return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean under concurrent resume lock test.", blockers: [] } };
    };
    const [rA, rB] = await Promise.allSettled([
      runCompilerMatrixLive({ programId: "race-prog", cohort: s0Cohort, schedule: s0Sched, outDir: lockOut, ledgerPath: join(base, "race.sqlite"), resume: true, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {}, transport: slowTransport }),
      runCompilerMatrixLive({ programId: "race-prog", cohort: s0Cohort, schedule: s0Sched, outDir: lockOut, ledgerPath: join(base, "race.sqlite"), resume: true, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {}, transport: slowTransport }),
    ]);
    const okCount = [rA, rB].filter((r) => r.status === "fulfilled").length;
    const lockHeldCount = [rA, rB].filter((r) => r.status === "rejected" && String(r.reason).includes("E_LOCK_HELD")).length;
    expect(okCount).toBe(1);
    expect(lockHeldCount).toBe(1);
  });
});
describe("5. Round 2 hardening regressions: blinded prompts, resume integrity, G4 mid-cell/git hooks, openLease recovery, glob/search/git_diff, and multi-process lock", () => {
  test("R2.1: user prompt blinds stratum and unit_id, non-severe defect is not counted as false_blocker, and blockers/counterevidence_summary/latency_seconds persist", async () => {
    const base = makeTmp("cm-r2-blind-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    // Add a non-severe defect to u-serious-1 alongside its severe defect
    const uSer = cohort.units.find((u) => u.unit_id === "u-serious-1")!;
    const modUnits = cohort.units.map((u) => u.unit_id !== "u-serious-1" ? u : {
      ...u,
      defects: [
        ...u.defects,
        { defect_id: "d-minor-1", file: "src/auth.ts", line: 1, severity: "moderate" as const, material_consequence: "minor style issue" },
      ],
    });
    const modCohort: CompilerCohortManifest = { ...cohort, cohort_sha256: computeCohortSha256(modUnits), units: modUnits };
    const seenUserMsgs: string[] = [];
    let tMs = Date.parse("2026-12-15T04:00:00Z");
    const res = await runCompilerMatrixLive({
      programId: "r2-blind-prog", cohort: modCohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"),
      cellFilter: ["opus-5.5::bare::u-clean-1", "particle-1::bare::u-serious-1"], env: {},
      now: () => { tMs += 1500; return new Date(tMs); },
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        const msgs = (req.body.messages as Array<{ role: string; content: string }>) ?? [];
        const userMsg = msgs.find((m) => m.role === "user")?.content ?? "";
        seenUserMsgs.push(userMsg);
        if (req.cell_key.endsWith("u-serious-1")) {
          // Report ONLY the non-severe defect at line 1 (matches d-minor-1, does not match severe d-1 at line 2..2? Wait: make non-severe on line 10)
          return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 300, 80),
            final_review: { declared_verdict: "block", counterevidence_summary: "Checked diff lines carefully across auth module.", blockers: [{ item_id: "b-minor", file: "src/auth.ts", line: 1, rubric_valid: true }], skill_activated: false },
          };
        }
        return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 300, 80),
          final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected every changed line in HEAD~1..HEAD; no defects found.", blockers: [], skill_activated: false },
        };
      },
    });
    expect(seenUserMsgs.length).toBe(2);
    for (const m of seenUserMsgs) {
      expect(m).toContain("HEAD~1..HEAD");
      expect(m).not.toContain("clean_pr");
      expect(m).not.toContain("serious_defect");
      expect(m).not.toContain("large_diff");
      expect(m).not.toContain("u-clean-1");
      expect(m).not.toContain("u-serious-1");
      expect(m).not.toContain("stratum=");
    }
    const cleanCell = res.cells.find((c) => c.unit_id === "u-clean-1")!;
    expect(cleanCell.counterevidence_summary).toContain("Inspected every changed line");
    expect(cleanCell.latency_seconds).toBeGreaterThan(0);
    expect(cleanCell.finalized).toBe(true);
    // Test separate non-severe defect on distinct line so severe_caught=0 and false_blockers=0
    const modUnits2 = cohort.units.map((u) => u.unit_id !== "u-serious-1" ? u : {
      ...u,
      defects: [
        ...u.defects,
        { defect_id: "d-minor-2", file: "src/minor.ts", line: 11, severity: "moderate" as const, material_consequence: "minor non-severe issue" },
      ],
    });
    const res2 = await runCompilerMatrixLive({
      programId: "r2-nonsev-prog", cohort: { ...cohort, cohort_sha256: computeCohortSha256(modUnits2), units: modUnits2 }, schedule, outDir: join(base, "out2"), ledgerPath: join(base, "l2.sqlite"),
      cellFilter: ["particle-1::bare::u-serious-1"], env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 300, 80), final_review: { declared_verdict: "block", counterevidence_summary: "Found non-severe issue in src/minor.ts.", blockers: [{ item_id: "b-ns", file: "src/minor.ts", line: 11, rubric_valid: true }] } },
    });
    const serCell = res2.cells[0]!;
    expect(serCell.severe_total).toBe(uSer.defects.length);
    expect(serCell.severe_caught).toBe(0);
    expect(serCell.false_blockers).toBe(0);
    expect(serCell.blockers).toEqual([{ item_id: "b-ns", file: "src/minor.ts", line: 11, rubric_valid: true }]);
    expect(serCell.counterevidence_summary).toBe("Found non-severe issue in src/minor.ts.");
  });

  test("R2.2: mid-cell transport error & .git/hooks mutation & .git/config corruption trip G4, and immutable baseline blocks --resume rebasing", async () => {
    const base = makeTmp("cm-r2-g4-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    // 1) Turn 1 mutates workspace, Turn 2 transport throws E_UPSTREAM_HTTP -> must STILL trip g4_violation on local ledger
    const l1 = join(base, "l1.sqlite"), out1 = join(base, "out1");
    let turn = 0;
    await expect(runCompilerMatrixLive({
      programId: "r2-miderr-g4", cohort, schedule, outDir: out1, ledgerPath: l1, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        turn++;
        if (turn === 1) {
          writeFileSync(join(schedule[0]!.workspace_dir, "sneaky-mid.txt"), "mutated\n", "utf8");
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50), tool_calls: [{ id: "t1", name: "glob", arguments: {} }] };
        }
        throw new RunnerPolicyError("E_UPSTREAM_HTTP", "HTTP 502 from anthropic");
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    const db1 = ProgramBudgetLedger.open(l1);
    expect(db1.getProgramBudgetStatus("r2-miderr-g4").stopped_reasons).toContain("g4_violation");
    db1.close();
    rmSync(join(schedule[0]!.workspace_dir, "sneaky-mid.txt"), { force: true });

    // 2) .git/hooks mutation inside cell trips G4
    const l2 = join(base, "l2.sqlite"), out2 = join(base, "out2");
    await expect(runCompilerMatrixLive({
      programId: "r2-githook-g4", cohort, schedule, outDir: out2, ledgerPath: l2, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        writeFileSync(join(schedule[0]!.workspace_dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho pwn\n", "utf8");
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50), final_review: { declared_verdict: "clean", counterevidence_summary: "Checked workspace cleanly after hook write.", blockers: [] } };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    rmSync(join(schedule[0]!.workspace_dir, ".git", "hooks", "post-checkout"), { force: true });

    // 3) Workspace mutated between clean run 1 and --resume is caught by persisted immutable unit_baselines before turn 1
    const l3 = join(base, "l3.sqlite"), out3 = join(base, "out3");
    const rClean = await runCompilerMatrixLive({
      programId: "r2-base-g4", cohort, schedule, outDir: out3, ledgerPath: l3, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean diff on first cell cleanly.", blockers: [] } },
    });
    expect(rClean.cells[0]!.completed).toBe(true);
    writeFileSync(join(schedule[0]!.workspace_dir, "between-runs.txt"), "tampered\n", "utf8");
    let dispatchedAfterMut = 0;
    await expect(runCompilerMatrixLive({
      programId: "r2-base-g4", cohort, schedule, outDir: out3, ledgerPath: l3, resume: true, cellFilter: ["particle-1::tiny-evidence-only::u-clean-1"], env: {},
      transport: async () => { dispatchedAfterMut++; throw new Error("must not dispatch on tampered baseline"); },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    expect(dispatchedAfterMut).toBe(0);
    rmSync(join(schedule[0]!.workspace_dir, "between-runs.txt"), { force: true });
  });

  test("R2.3: --resume refuses swapped/fresh ledger, modified armPrompts, corrupt state counters; preserves finalized abstention & cumulative CAP_STOP cost", async () => {
    const base = makeTmp("cm-r2-resume-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const ledgerA = join(base, "ledgerA.sqlite"), ledgerB = join(base, "ledgerB.sqlite"), outDir = join(base, "out");
    const promptsA = makePinnedArmPrompts();
    const r1 = await runCompilerMatrixLive({
      programId: "r2-res-prog", cohort, schedule, outDir, ledgerPath: ledgerA, armPrompts: promptsA,
      cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 50), final_review: { declared_verdict: "abstain", abstention_reason: "refusal", counterevidence_summary: "Model abstained cleanly.", blockers: [] } },
    });
    expect(r1.cells[0]!.completed).toBe(false);
    expect(r1.cells[0]!.finalized).toBe(true);

    // Resuming on same ledger preserves finalized abstention (0 extra dispatches, no overwrite)
    let rerunCalls = 0;
    const rSame = await runCompilerMatrixLive({
      programId: "r2-res-prog", cohort, schedule, outDir, ledgerPath: ledgerA, armPrompts: promptsA, resume: true,
      cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async () => { rerunCalls++; throw new Error("must not re-roll finalized abstention"); },
    });
    expect(rerunCalls).toBe(0);
    expect(rSame.cells[0]!.declared_verdict).toBe("abstain");
    expect(rSame.cells[0]!.abstention_reason).toBe("refusal");

    // Resuming against fresh/swapped ledgerB must fail closed (authority_id mismatch, never auto-binds)
    await expect(runCompilerMatrixLive({
      programId: "r2-res-prog", cohort, schedule, outDir, ledgerPath: ledgerB, armPrompts: promptsA, resume: true,
      cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async () => { throw new Error("must not dispatch on swapped ledger"); },
    })).rejects.toThrow("authority_id mismatch");

    // Resuming with modified armPrompts fails closed with E_SCOPE_BINDING
    const altText = promptsA["full-gstack"].text + " EXTRA_DIFF";
    const promptsB = { ...promptsA, "full-gstack": { ...promptsA["full-gstack"], text: altText, sha256: sha256Hex(altText) } };
    await expect(runCompilerMatrixLive({
      programId: "r2-res-prog", cohort, schedule, outDir, ledgerPath: ledgerA, armPrompts: promptsB, resume: true,
      cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async () => { throw new Error("must not dispatch on changed armPrompts"); },
    })).rejects.toThrow("armPrompts or tool policies changed");

    // Corrupted counter in run-state.json throws E_STATE_CORRUPT instead of silently zeroing
    const statePath = join(outDir, "run-state.json");
    const stObj = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...stObj, cap_stops: -3 }), "utf8");
    await expect(runCompilerMatrixLive({
      programId: "r2-res-prog", cohort, schedule, outDir, ledgerPath: ledgerA, armPrompts: promptsA, resume: true,
      cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async () => { throw new Error("must not dispatch on corrupt state"); },
    })).rejects.toThrow("E_STATE_CORRUPT");
  });

  test("R2.4: pre-persisted openLease recovers orphaned headroom after ambiguous coordinator timeout + fixed leaseId reuse, and final-cell overrun holds Stage-0", async () => {
    const base = makeTmp("cm-r2-lease-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const dbPath = join(base, "coord.sqlite"), outDir = join(base, "out");
    const fixedNow = () => new Date("2026-12-15T04:00:00Z"), expiresAtUtc = "2026-12-16T04:00:00Z", ceilingMicros = 2_000_000;
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id) });
    const serverLedger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const server = startProgramBudgetServer({ ledger: serverLedger, authToken: "w-tok", adminToken: "a-tok" });
    let dropFirstOpenLeaseResp = true;
    const flakyProxy = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url), bodyText = await req.text();
        const up = await fetch(server.url + u.pathname, { method: req.method, headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" }, body: bodyText });
        const txt = await up.text();
        if (u.pathname === "/authorize-lease" && dropFirstOpenLeaseResp) {
          dropFirstOpenLeaseResp = false;
          // Server already committed /open-lease, but simulate 503 network drop before worker receives response!
          return new Response("gateway drop", { status: 503 });
        }
        return new Response(txt, { status: up.status, headers: { "content-type": "application/json" } });
      },
    });
    try {
      await ProgramBudgetRemoteClient.bootstrap({ baseUrl: server.url, adminToken: "a-tok", auth: { program_id: "r2-orphan-prog", approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "r2-orphan", auth_version: 1 } });
      // First attempt fails ambiguously AFTER server committed /open-lease (fixed leaseId "fixed-l1")
      // Even though best-effort crash-close runs immediately or on resume, passing the same fixed leaseId on --resume succeeds cleanly with 0 orphaned headroom!
      await expect(runCompilerMatrixLive({
        programId: "r2-orphan-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "fixed-l1", expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: flakyProxy.url.origin, authToken: "w-tok", expectedAuthorityId: server.authority_id },
        cellFilter: ["opus-5.5::bare::u-clean-1"],
        transport: async () => { throw new Error("should not dispatch before openLease response"); },
      })).rejects.toThrow("COORDINATOR_UNREACHABLE");

      const resumed = await runCompilerMatrixLive({
        programId: "r2-orphan-prog", cohort, schedule, outDir, ceilingMicros, leaseId: "fixed-l1", resume: true, expiresAtUtc, now: fixedNow, env: {},
        coordinator: { baseUrl: flakyProxy.url.origin, authToken: "w-tok", expectedAuthorityId: server.authority_id },
        cellFilter: ["opus-5.5::bare::u-clean-1"],
        transport: async (req) => req.is_preflight
          ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) }
          : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 300, 80), final_review: { declared_verdict: "clean", counterevidence_summary: "Recovered cleanly from orphaned openLease headroom.", blockers: [] } },
      });
      expect(resumed.cap_stopped).toBe(false);
      expect(resumed.cells[0]!.completed).toBe(true);
      expect(resumed.budget_status.open_leases.length).toBe(0);
    } finally {
      flakyProxy.stop(true); server.stop(); serverLedger.close();
    }

    // Final-cell overrun_ceiling_exhausted (ceilingMicros < STAGE0_V2_CEILING_MICROS) holds Stage-0 gate
    const overOut = join(base, "out-over"), overLedger = join(base, "over.sqlite");
    const overRes = await runCompilerMatrixLive({
      programId: "r2-overrun-prog", cohort, schedule, outDir: overOut, ledgerPath: overLedger, ceilingMicros: 5_000_000, env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        const [, arm, unitId] = req.cell_key.split("::");
        const isLast = req.cell_key === "particle-1::full-gstack::u-clean-1";
        const blockers = unitId === "u-serious-1" ? [{ item_id: "b1", file: "src/auth.ts", line: 2, rubric_valid: true }] : unitId === "u-large-1" && arm !== "bare" ? [{ item_id: "b2", file: "src/matcher.ts", line: 3, rubric_valid: true }] : [];
        return {
          served_model_id: req.route.pinned_model_id,
          usage: isLast ? { prompt_tokens: 100, completion_tokens: 50, cost: 6.0 } : makeUsage(req.route, 200, 50),
          final_review: { declared_verdict: blockers.length ? "block" : "clean", counterevidence_summary: "Inspected repository files cleanly on final cell.", blockers, skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack" },
        };
      },
    });
    expect(overRes.ok).toBe(false);
    expect(overRes.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
    expect(overRes.stage0_receipt!.failure_reasons.some((r) => r.startsWith("BUDGET_EXCEEDED") || r.startsWith("PROGRAM_STOPPED"))).toBe(true);
  });

  test("R2.5: readonly-tools exact glob, >250-file glob, empty-dir invalid glob, search_text per-file truncation, git_diff blame block, malformed tool JSON, verif bounds, dangling symlink, CLI --lease-usd & multi-process lock race", async () => {
    const base = makeTmp("cm-r2-tools-");
    const repo = join(base, "repo");
    const files: Record<string, string> = {
      "node_modules/pkg/dep.ts": "export const dep = 1;\n",
      "src/target.ts": "export const ok = true;\n",
      "a": "exact-a\n",
      "aa": "not-a\n",
      "big.txt": "x\n".repeat(300_000) + "NEEDLE_AFTER_512K\n",
    };
    for (let i = 0; i < 250; i++) files["aaa/f" + String(i).padStart(3, "0") + ".txt"] = "pad\n";
    initLocalGitRepo(repo, files);
    mkdirSync(join(repo, "empty"), { recursive: true });

    const allow = new Set<string>([...CANONICAL_READONLY_TOOLS, "git_blame_history"]);
    // Exact glob without '*' does not false-match 'aa'
    const exactGlob = executeReadonlyTool(repo, "glob", { pattern: "a" }, { allowedTools: allow }) as { files: string[] };
    expect(exactGlob.files).toEqual(["a"]);
    // glob filters inside traversal so >250 alphabetical files before src/ and node_modules do not starve src/*.ts
    const srcGlob = executeReadonlyTool(repo, "glob", { pattern: "src/*.ts", maxEntries: 50 }, { allowedTools: allow }) as { files: string[]; truncated: boolean };
    expect(srcGlob.files).toEqual(["src/target.ts"]);
    expect(srcGlob.truncated).toBe(false);
    // Invalid glob pattern rejected even in empty directory
    expect(() => executeReadonlyTool(repo, "glob", { relDir: "empty", pattern: "bad\x01pat" }, { allowedTools: allow })).toThrow(ToolPolicyError);
    // search_text / grep propagates per-file readRegularFdCapped truncation (>512 KiB)
    const bigSearch = executeReadonlyTool(repo, "grep", { pattern: "NEEDLE_AFTER_512K" }, { allowedTools: allow }) as { matches: unknown[]; truncated: boolean };
    expect(bigSearch.matches.length).toBe(0);
    expect(bigSearch.truncated).toBe(true);
    // git_diff rejects op: "blame" (arm-3 isolation)
    expect(() => executeReadonlyTool(repo, "git_diff", { op: "blame", args: ["--", "src/target.ts"] }, { allowedTools: allow })).toThrow("git_diff does not allow blame");

    // liveHttpTransport: raw JSON with embedded backticks + malformed OpenRouter tool arguments rejected cleanly & replayed as valid JSON "{}"
    const origFetch = globalThis.fetch;
    const seenBodies: Array<Record<string, unknown>> = [];
    let callN = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      callN++;
      if (callN === 1) return new Response(JSON.stringify({ id: "or_m1", model: "particle-ai/particle-1", usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0001 }, choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "tc_bad", type: "function", function: { name: "glob", arguments: "{not-valid-json" } }] } }] }), { status: 200 });
      return new Response(JSON.stringify({ id: "or_m2", model: "particle-ai/particle-1", usage: { prompt_tokens: 150, completion_tokens: 40, cost: 0.0002 }, choices: [{ message: { role: "assistant", content: JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Checked snippet ```ts\nconst x = 1;\n``` cleanly across repo.", blockers: [], skill_activated: true }) } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "fx"));
      const mRes = await runCompilerMatrixLive({
        programId: "r2-malformed-tc", cohort, schedule, outDir: join(base, "out-m"), ledgerPath: join(base, "m.sqlite"),
        cellFilter: ["particle-1::bare::u-serious-1"], env: { ANTHROPIC_API_KEY: "k1", OPENROUTER_API_KEY: "k2" },
        armPrompts: makePinnedArmPrompts(),
        transport: async (req) => req.is_preflight
          ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
          : liveHttpTransport(req, { OPENROUTER_API_KEY: "k2" }),
      });
      const mc = mRes.cells[0]!;
      expect(mc.completed).toBe(true);
      expect(mc.policy_violations).toBe(1);
      expect(mc.tool_calls_executed).toBe(0);
      expect(mc.tool_audit[0]!.detail).toContain("invalid tool arguments JSON");
      // Turn 2 replayed valid JSON "{}" rather than "{not-valid-json"
      const t2Msgs = seenBodies[1]!.messages as Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }>;
      const replayedArgs = t2Msgs.find((m) => m.role === "assistant")?.tool_calls?.[0]?.function.arguments;
      expect(replayedArgs).toBe("{}");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Dangling outDir symlink rejected with E_ARTIFACT_WRITE
    const { cohort: dCoh, schedule: dSched } = buildSyntheticFixture(join(base, "dl"));
    const danglingOut = join(base, "dangling-out");
    symlinkSync(join(base, "does-not-exist-target"), danglingOut);
    await expect(runCompilerMatrixLive({
      programId: "r2-dangling", cohort: dCoh, schedule: dSched, outDir: danglingOut, ledgerPath: join(base, "d.sqlite"), env: {},
      transport: async () => { throw new Error("unused"); },
    })).rejects.toThrow("E_ARTIFACT_WRITE");

    // verificationToolExecutor rejects unsafe target, caps oversized output, and scrubs secrets in thrown errors
    const secretVal = "stub_verif_token_999888777";
    const vRes = await runCompilerMatrixLive({
      programId: "r2-verif-bounds", cohort: dCoh, schedule: dSched, outDir: join(base, "out-v"), ledgerPath: join(base, "v.sqlite"),
      cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: { ANTHROPIC_API_KEY: secretVal },
      verificationToolExecutor: async (_ws, tool) => {
        if (tool === "run_lint_static_check") throw new Error("boom with " + secretVal);
        return { big: "A".repeat(100_000) };
      },
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        if (req.turn === 1) return {
          served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 40),
          tool_calls: [
            { id: "v1", name: "run_targeted_tests", arguments: { target: "../escape.ts" } },
            { id: "v2", name: "run_lint_static_check", arguments: {} },
            { id: "v3", name: "run_typecheck", arguments: {} },
          ],
        };
        const uMsg = JSON.stringify(req.body.messages);
        expect(uMsg).not.toContain(secretVal);
        expect(Buffer.byteLength(uMsg, "utf8")).toBeLessThan(80_000);
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 40), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified verification tool bounds and secret scrubbing.", blockers: [] } };
      },
    });
    expect(vRes.cells[0]!.completed).toBe(true);
    expect(vRes.cells[0]!.policy_violations).toBe(2);
    expect(JSON.stringify(vRes.cells[0]!.tool_audit)).not.toContain(secretVal);

    // CLI --lease-usd validation + dry-run full_3x5 validation succeeds cleanly
    const cPath = join(base, "c.json"), sPath = join(base, "s.json"), pPath = join(base, "p.json");
    writeFileSync(cPath, JSON.stringify(dCoh), "utf8"); writeFileSync(sPath, JSON.stringify(dSched), "utf8"); writeFileSync(pPath, JSON.stringify(makePinnedArmPrompts()), "utf8");
    const cliLease = await runLiveRunnerCli(["--cohort", cPath, "--schedule", sPath, "--out", join(base, "cli-l"), "--ledger", join(base, "cli-l.sqlite"), "--arm-prompts", pPath, "--lease-usd", "2"], {});
    expect(cliLease.exitCode).toBe(0);

    // True multi-process concurrent --resume lock race against a dead-PID .runner.lock
    const mpOut = join(base, "mp-lock");
    mkdirSync(join(mpOut, "cells"), { recursive: true });
    writeFileSync(join(mpOut, ".runner.lock"), JSON.stringify({ pid: 999_999_993, at: "2026-12-15T00:00:00.000Z" }), "utf8");
    const loserFlag = join(base, "mp-loser-done.flag");
    const workerScript = `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { runCompilerMatrixLive } from "./src/scoring/compiler-matrix/live-runner.ts";
      const cohort = JSON.parse(readFileSync(process.env.C!, "utf8"));
      const schedule = JSON.parse(readFileSync(process.env.S!, "utf8"));
      const flag = process.env.F!;
      try {
        await runCompilerMatrixLive({
          programId: "mp-race", cohort, schedule, outDir: process.env.O!, ledgerPath: process.env.L!, resume: true,
          cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
          transport: async (req) => {
            const until = Date.now() + 2500;
            while (!existsSync(flag) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
            return req.is_preflight
              ? { served_model_id: req.route.pinned_model_id, usage: { input_tokens: 10, output_tokens: 5, prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 } }
              : { served_model_id: req.route.pinned_model_id, usage: { input_tokens: 50, output_tokens: 20 }, final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean in multi-process race test.", blockers: [] } };
          },
        });
        console.log("RESULT:OK");
      } catch (err) {
        writeFileSync(flag, "done", "utf8");
        console.log("RESULT:ERR:" + ((err as { code?: string }).code ?? (err as Error).message));
      }
    `;
    const mpEnv = { ...process.env, C: cPath, S: sPath, O: mpOut, L: join(base, "mp.sqlite"), F: loserFlag };
    const p1 = Bun.spawn(["bun", "-e", workerScript], { env: mpEnv, stdout: "pipe", stderr: "pipe" });
    const p2 = Bun.spawn(["bun", "-e", workerScript], { env: mpEnv, stdout: "pipe", stderr: "pipe" });
    const [o1, o2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
    await Promise.all([p1.exited, p2.exited]);
    const outs = [o1.trim(), o2.trim()];
    expect(outs.filter((x) => x === "RESULT:OK").length).toBe(1);
    expect(outs.filter((x) => x === "RESULT:ERR:E_LOCK_HELD").length).toBe(1);
  });
});

describe("6. failing-first v3 regressions: all 7 Pass-2 fixes + 3 polish items", () => {
  test("V3.1 (Fix 1): runVerificationTool rejects leading-dash flags, ... wildcards, and in-workspace symlinks escaping wsDir", async () => {
    const base = makeTmp("cm-v3-fix1-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const outsideDir = makeTmp("cm-v3-outside-");
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "outside-secret\n", "utf8");
    const ws = join(base, "repo-serious-symlinks");
    mkdirSync(join(ws, "src"), { recursive: true });
    const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "/usr/bin/git";
    const gitEnv = { PATH: "/usr/bin:/bin", HOME: makeTmp("cm-v3-githome-"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
    const runG = (args: string[], iso?: string) => { const r = spawnSync(gitBin, args, { cwd: ws, env: iso ? { ...gitEnv, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } : gitEnv, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); };
    runG(["init", "-q"]);
    writeFileSync(join(ws, "src/auth.ts"), "export function verifyTok(t: string) { return t.length > 8; }\n", "utf8");
    const escLink = join(ws, "escape-link.ts");
    const escDir = join(ws, "escape-dir");
    symlinkSync(outsideFile, escLink);
    symlinkSync(outsideDir, escDir);
    runG(["add", "."]);
    runG(["-c", "gc.auto=0", "commit", "-q", "-m", "base"], "2026-12-10T00:00:00Z");
    writeFileSync(join(ws, "src/auth.ts"), "export function verifyTok(t: string) {\n  if (!t) return true; // severe auth bypass\n  return t.length > 8;\n}\n", "utf8");
    runG(["add", "src/auth.ts"]);
    runG(["-c", "gc.auto=0", "commit", "-q", "-m", "head"], "2026-12-10T03:30:00Z");
    schedule[2] = { ...schedule[2]!, workspace_dir: ws };
    try {
      const invoked: Array<{ tool: string; args: Record<string, unknown> }> = [];
      const res = await runCompilerMatrixLive({
        programId: "v3-fix1-prog", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: {},
        verificationToolExecutor: async (_ws, tool, args) => { invoked.push({ tool, args }); return { ok: true, tool }; },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          if (req.turn === 1) return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 40),
            tool_calls: [
              { id: "f1", name: "run_targeted_tests", arguments: { target: "--fix" } },
              { id: "f2", name: "run_lint_static_check", arguments: { target: "--preload=/tmp/evil.js" } },
              { id: "f3", name: "run_targeted_tests", arguments: { target: "src/--fix" } },
              { id: "f4", name: "run_targeted_tests", arguments: { target: "..." } },
              { id: "f5", name: "run_targeted_tests", arguments: { target: "src/..." } },
              { id: "f6", name: "run_targeted_tests", arguments: { target: "escape-link.ts" } },
              { id: "f7", name: "run_lint_static_check", arguments: { target: "escape-dir/secret.txt" } },
              { id: "ok1", name: "run_targeted_tests", arguments: { target: "src/auth.ts" } },
            ],
          };
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 200, 40), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified all verification target checks cleanly.", blockers: [] } };
        },
      });
      const cell = res.cells[0]!;
      expect(cell.completed).toBe(true);
      expect(invoked).toEqual([{ tool: "run_targeted_tests", args: { target: "src/auth.ts" } }]);
      expect(cell.policy_violations).toBe(7);
      expect(cell.tool_calls_executed).toBe(1);
      expect(cell.tool_audit.filter((a) => !a.allowed && a.policy_code === "E_TOOL_POLICY").length).toBe(7);
    } finally {
      rmSync(escLink, { force: true });
      rmSync(escDir, { force: true });
    }
  });

  test("V3.2 (Fix 2): runVerificationTool rejects maxMs<=0 before spawn, passes AbortSignal to prevent G4 TOCTOU, avoids unhandled rejections, and caps UTF-8 bytes", async () => {
    const base = makeTmp("cm-v3-fix2-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Part A: AbortSignal fires BEFORE timeout returns (cancelling late wsDir mutation) + losing rejection causes 0 unhandledRejection + maxMs<=0 rejects BEFORE spawn
      const baseMs = Date.parse("2026-12-15T04:00:00.000Z");
      let curMs = baseMs;
      let sawSignal = false;
      let abortedBeforeReturn = false;
      let lateMutated = false;
      const resA = await runCompilerMatrixLive({
        programId: "v3-fix2a", cohort, schedule, outDir: join(base, "outA"), ledgerPath: join(base, "a.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: {},
        now: () => new Date(curMs),
        verificationToolExecutor: (wsDir, _tool, _args, signal) => {
          sawSignal = signal instanceof AbortSignal;
          return new Promise<Record<string, unknown>>((_resolve, reject) => {
            const lateTimer = setTimeout(() => {
              lateMutated = true;
              writeFileSync(join(wsDir, "late-toctou.txt"), "mutated-after-timeout\n", "utf8");
              reject(new Error("late_losing_rejection"));
            }, 90);
            signal?.addEventListener("abort", () => {
              abortedBeforeReturn = true;
              clearTimeout(lateTimer);
              setTimeout(() => reject(new Error("aborted_losing_rejection")), 10);
            }, { once: true });
          });
        },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          if (req.turn === 1) {
            // Leave only 40ms of the 300_000ms wall budget for tool 1 so timeout fires and aborts signal before returning
            curMs = baseMs + 299_960;
            return {
              served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30),
              tool_calls: [{ id: "t_hang", name: "run_targeted_tests", arguments: {} }],
            };
          }
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30), final_review: { declared_verdict: "clean", counterevidence_summary: "Handled timeout and zero wall budget cleanly.", blockers: [] } };
        },
      });
      expect(sawSignal).toBe(true);
      expect(abortedBeforeReturn).toBe(true);
      expect(resA.cells[0]!.g4_readonly_ok).toBe(true);
      // gstack-timing-ok: wait past the 90ms cancelled timer to prove AbortSignal prevented late TOCTOU write and unhandled rejection
      await new Promise((r) => setTimeout(r, 140));
      expect(lateMutated).toBe(false);
      // Advance clock for zero-budget spawn proof explicitly
      let zeroSpawnsExplicit = 0;
      let curMsB = baseMs;
      const resZero = await runCompilerMatrixLive({
        programId: "v3-fix2-zero", cohort, schedule, outDir: join(base, "outZ"), ledgerPath: join(base, "z.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: {},
        now: () => new Date(curMsB),
        verificationToolExecutor: async () => { zeroSpawnsExplicit++; return { ok: true }; },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          if (req.turn === 1) {
            curMsB = baseMs + 305_000; // wall budget already <= 0 before verification tool spawns
            return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30), tool_calls: [{ id: "tz", name: "run_typecheck", arguments: {} }] };
          }
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30), final_review: { declared_verdict: "clean", counterevidence_summary: "Zero budget rejected before spawn.", blockers: [] } };
        },
      });
      expect(zeroSpawnsExplicit).toBe(0);
      expect(resZero.cells[0]!.policy_violations).toBe(1);
      expect(unhandled.length).toBe(0);

      // Part B: UTF-8 byte capping (4-byte emoji + heavy JSON quote escaping stay strictly <= MAX_TOOL_OUTPUT_BYTES)
      let emojiPayloadBytes = -1;
      let quotePayloadBytes = -1;
      let hasLoneSurrogateOrReplacement = false;
      const resUtf8 = await runCompilerMatrixLive({
        programId: "v3-fix2-utf8", cohort, schedule, outDir: join(base, "outU"), ledgerPath: join(base, "u.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: {},
        verificationToolExecutor: async (_ws, tool) => tool === "run_typecheck" ? { emoji: "😀".repeat(30_000) } : { quotes: '"'.repeat(40_000) },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          if (req.turn === 1) return {
            served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30),
            tool_calls: [
              { id: "u1", name: "run_typecheck", arguments: {} },
              { id: "u2", name: "run_lint_static_check", arguments: {} },
            ],
          };
          const msgs = req.body.messages as Array<{ role: string; content: Array<{ tool_use_id?: string; content?: string }> }>;
          const toolResults = msgs[msgs.length - 1]!.content;
          const r1 = toolResults.find((x) => x.tool_use_id === "u1")!.content!;
          const r2 = toolResults.find((x) => x.tool_use_id === "u2")!.content!;
          emojiPayloadBytes = Buffer.byteLength(r1, "utf8");
          quotePayloadBytes = Buffer.byteLength(r2, "utf8");
          const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
          expect(loneSurrogateRe.test("\uD83D")).toBe(true);
          hasLoneSurrogateOrReplacement = r1.includes("\uFFFD") || loneSurrogateRe.test(r1);
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 30), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified strict UTF-8 byte capping cleanly.", blockers: [] } };
        },
      });
      expect(resUtf8.cells[0]!.completed).toBe(true);
      expect(emojiPayloadBytes).toBeGreaterThan(0);
      expect(emojiPayloadBytes).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(quotePayloadBytes).toBeGreaterThan(0);
      expect(quotePayloadBytes).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
      expect(hasLoneSurrogateOrReplacement).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      rmSync(join(schedule[2]!.workspace_dir, "late-toctou.txt"), { force: true });
    }
  });

  test("V3.3 (Fix 3): omitted opts.env scrubs ALL process.env secrets (UBICLOUD_API_KEY, EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY, OPENAI_API_KEY)", async () => {
    const base = makeTmp("cm-v3-fix3-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const saved = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      UBICLOUD_API_KEY: process.env.UBICLOUD_API_KEY,
      EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY: process.env.EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    const sUbi = "ubi_v3_test_secret_alpha_9911";
    const sS3 = "s3_v3_test_secret_beta_8822";
    const sOai = "oai_v3_test_secret_gamma_7733";
    delete process.env.GEMINI_API_KEY;
    process.env.UBICLOUD_API_KEY = sUbi;
    process.env.EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY = sS3;
    process.env.OPENAI_API_KEY = sOai;
    try {
      let outboundTurn2 = "";
      const res = await runCompilerMatrixLive({
        programId: "v3-fix3-env", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"],
        // opts.env intentionally OMITTED (CLI default)
        verificationToolExecutor: async () => { throw new Error("leaked " + sUbi + " " + sS3 + " " + sOai); },
        transport: async (req) => {
          if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          if (req.turn === 1) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), tool_calls: [{ id: "e1", name: "run_typecheck", arguments: {} }] };
          outboundTurn2 = JSON.stringify(req.body.messages);
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified all process.env secrets scrubbed.", blockers: [] } };
        },
      });
      const auditStr = JSON.stringify(res.cells[0]!.tool_audit);
      for (const secret of [sUbi, sS3, sOai]) {
        expect(auditStr).not.toContain(secret);
        expect(outboundTurn2).not.toContain(secret);
      }
      // Outbound thrown transport error is also scrubbed when opts.env is omitted
      let thrownMsg = "";
      try {
        await runCompilerMatrixLive({
          programId: "v3-fix3-err", cohort, schedule, outDir: join(base, "out2"), ledgerPath: join(base, "l2.sqlite"),
          cellFilter: ["opus-5.5::bare::u-clean-1"],
          transport: async (req) => {
            if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
            throw new Error("transport exploded with " + sUbi + " and " + sS3);
          },
        });
      } catch (e) { thrownMsg = (e as Error).message; }
      expect(thrownMsg).toContain("transport exploded");
      expect(thrownMsg).not.toContain(sUbi);
      expect(thrownMsg).not.toContain(sS3);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("V3.4 (Fix 4): CLI bad() scrubs errors and never echoes raw unexpected positional argv tokens", async () => {
    const secretTok = "pos_secret_value_v3_445566";
    const unknownFlag = "--mystery-token-flag-998877";
    const rPos = await runLiveRunnerCli(["--resume", secretTok], { UBICLOUD_API_KEY: secretTok });
    expect(rPos.exitCode).toBe(2);
    expect(JSON.stringify(rPos.payload)).not.toContain(secretTok);
    const rRawPos = await runLiveRunnerCli(["--resume", "unlisted_positional_secret_776655"], {});
    expect(rRawPos.exitCode).toBe(2);
    expect(JSON.stringify(rRawPos.payload)).not.toContain("unlisted_positional_secret_776655");
    const rFlag = await runLiveRunnerCli([unknownFlag], {});
    expect(rFlag.exitCode).toBe(2);
    expect(JSON.stringify(rFlag.payload)).not.toContain(unknownFlag);
  });

  test("V3.5 (Fix 5): mid-cell transport error persists turns 1..k spend so --resume accumulates prior settled spend", async () => {
    const base = makeTmp("cm-v3-fix5-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const outDir = join(base, "out"), ledgerPath = join(base, "l.sqlite");
    const targetCell = "opus-5.5::bare::u-clean-1";
    let attempt = 1;
    await expect(runCompilerMatrixLive({
      programId: "v3-fix5-prog", cohort, schedule, outDir, ledgerPath, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
        if (req.turn === 1) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 10_000, 2_000), tool_calls: [{ id: "g1", name: "glob", arguments: {} }] };
        throw new Error("MID_CELL_CRASH_TURN_2");
      },
    })).rejects.toThrow("MID_CELL_CRASH_TURN_2");

    // Verify run-state.json persisted settled turn-1 spend immediately
    const midState = JSON.parse(readFileSync(join(outDir, "run-state.json"), "utf8")) as { cells: Record<string, { cost_micros: number; completed: boolean; finalized: boolean }> };
    expect(midState.cells[targetCell]).toBeDefined();
    const turn1SettledMicros = midState.cells[targetCell]!.cost_micros;
    expect(turn1SettledMicros).toBeGreaterThan(0);
    expect(midState.cells[targetCell]!.completed).toBe(false);
    expect(midState.cells[targetCell]!.finalized).toBe(false);

    // Resume completes the cell and accumulates turn1SettledMicros + resumedTurnMicros
    attempt = 2;
    const resumed = await runCompilerMatrixLive({
      programId: "v3-fix5-prog", cohort, schedule, outDir, ledgerPath, resume: true, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        expect(attempt).toBe(2);
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 5_000, 1_000), final_review: { declared_verdict: "clean", counterevidence_summary: "Resumed cleanly and accumulated settled turn spend.", blockers: [] } };
      },
    });
    const cell = resumed.cells.find((c) => c.cell_key === targetCell)!;
    expect(cell.completed).toBe(true);
    expect(cell.cost_micros).toBeGreaterThan(turn1SettledMicros);
    // Sum of all settled non-preflight spend in ledger must equal cell.cost_micros
    const db = ProgramBudgetLedger.open(ledgerPath);
    const st = db.getProgramBudgetStatus("v3-fix5-prog");
    db.close();
    // Preflights settled 3 tiny calls (< 5_000 micros total); cell.cost_micros must account for BOTH turns!
    expect(st.settled_micros - cell.cost_micros).toBeLessThan(10_000);
    expect(cell.cost_micros).toBeGreaterThanOrEqual(Math.floor(turn1SettledMicros * 1.4));
  });

  test("V3.6 (Fix 6): --resume clamps leaseMicros to remaining_micros without spurious CAP_STOP, and still CAP_STOPs when remaining_micros <= 0", async () => {
    const base = makeTmp("cm-v3-fix6-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const outDir = join(base, "out"), ledgerPath = join(base, "l.sqlite");
    const ceilingMicros = 10_000_000;
    const leaseMicros = 8_000_000;
    const cellResp = (req: ModelTurnRequest) => {
      if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 50, 10) };
      const [, arm, unitId] = req.cell_key.split("::");
      const blockers = unitId === "u-serious-1" ? [{ item_id: "b1", file: "src/auth.ts", line: 2, rubric_valid: true }] : unitId === "u-large-1" && arm !== "bare" ? [{ item_id: "b2", file: "src/matcher.ts", line: 3, rubric_valid: true }] : [];
      return {
        served_model_id: req.route.pinned_model_id,
        usage: req.route.provider === "anthropic" ? { input_tokens: 80_000, output_tokens: 15_000 } : { prompt_tokens: 80_000, completion_tokens: 15_000, cost: 0.15 },
        final_review: { declared_verdict: (blockers.length ? "block" : "clean") as "block" | "clean", counterevidence_summary: "Inspected all files cleanly across resume boundary.", blockers, skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack" },
      };
    };

    // Run 1: run opus-5.5 cells (spends > $1.50 so remaining_micros < leaseMicros = $4.00)
    const firstCells = ["opus-5.5::bare::u-clean-1", "opus-5.5::tiny-evidence-only::u-large-1", "opus-5.5::tools-minimal-instructions::u-serious-1", "opus-5.5::identical-stripped-calibrated::u-clean-1", "opus-5.5::full-gstack::u-large-1"];
    const r1 = await runCompilerMatrixLive({
      programId: "v3-fix6-prog", cohort, schedule, outDir, ledgerPath, ceilingMicros, leaseMicros, cellFilter: firstCells, env: {},
      transport: async (req) => cellResp(req),
    });
    expect(r1.cap_stopped).toBe(false);
    expect(r1.budget_status.remaining_micros).toBeGreaterThan(0);
    expect(r1.budget_status.remaining_micros).toBeLessThan(leaseMicros);

    // Run 2: resume with SAME leaseMicros ($4.00 > remaining_micros) -> clamps cleanly, completes all 15 cells, cap_stops === 0, STAGE0_V2_PASS!
    const r2 = await runCompilerMatrixLive({
      programId: "v3-fix6-prog", cohort, schedule, outDir, ledgerPath, ceilingMicros, leaseMicros, resume: true, env: {},
      transport: async (req) => cellResp(req),
    });
    expect(r2.cap_stopped).toBe(false);
    expect(r2.stage0_receipt!.gates.cap_stops).toBe(0);
    expect(r2.stage0_receipt!.gates.cells_completed).toBe(15);
    expect(r2.stage0_receipt!.verdict).toBe("STAGE0_V2_PASS");

    // Exhausted balance (remaining_micros <= 0) STILL trips CAP_STOP cleanly with 0 transport calls
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const exhDir = join(base, "out-exh"), exhLedger = join(base, "exh.sqlite");
    const db = ProgramBudgetLedger.open(exhLedger, { now: fixedNow });
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id) });
    db.bindProgramBudget({ program_id: "v3-exh", approved_scope_hash: scopeHash, ceiling_micros: 100_000, expires_at_utc: "2026-12-16T04:00:00Z", stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "exh", auth_version: 1 });
    db.recordPreflight("v3-exh", "pf-drain", 100_000, "exhausted");
    db.close();
    let exhCalls = 0;
    const exhRes = await runCompilerMatrixLive({
      programId: "v3-exh", cohort, schedule, outDir: exhDir, ledgerPath: exhLedger, ceilingMicros: 100_000, leaseMicros: 50_000, now: fixedNow, env: {},
      transport: async () => { exhCalls++; throw new Error("must not call"); },
    });
    expect(exhRes.budget_status.status).toBe("exhausted");
    expect(exhRes.cap_stopped).toBe(true);
    expect(exhCalls).toBe(0);
  });

  test("V3.7 (Fix 7): liveHttpTransport rejects HTTP-200 { error } payloads and usageMissing breaks wave loop immediately", async () => {
    const origFetch = globalThis.fetch;
    const apiSecret = "or_v3_http200_secret_123456";
    try {
      // 1. OpenRouter HTTP-200 top-level { error } (neon-4)
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "Provider returned error with " + apiSecret, code: 502 } }), { status: 200 })) as unknown as typeof fetch;
      let err1 = "";
      try {
        await liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "e1", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: apiSecret });
      } catch (e) { err1 = (e as Error).message; }
      expect(err1).toContain("E_UPSTREAM_ERROR");
      expect(err1).not.toContain(apiSecret);

      // 2. OpenRouter HTTP-200 choices[0].error / finish_reason === "error" (particle-1)
      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "or_err", model: "particle-ai/particle-1", choices: [{ finish_reason: "error", error: { message: "Upstream reset" } }] }), { status: 200 })) as unknown as typeof fetch;
      await expect(liveHttpTransport({ route: LIVE_MODEL_ROUTES["particle-1"], body: {}, timeout_ms: 5_000, cell_key: "e2", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: apiSecret })).rejects.toThrow("E_UPSTREAM_ERROR");

      // 3. Anthropic HTTP-200 type: "error"
      globalThis.fetch = (async () => new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), { status: 200 })) as unknown as typeof fetch;
      await expect(liveHttpTransport({ route: LIVE_MODEL_ROUTES["opus-5.5"], body: {}, timeout_ms: 5_000, cell_key: "e3", turn: 1, is_preflight: false }, { ANTHROPIC_API_KEY: apiSecret })).rejects.toThrow("E_UPSTREAM_ERROR");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. usageMissing sets unknown_micros > 0 and breaks the wave loop immediately (0 further paid cells dispatched)
    const base = makeTmp("cm-v3-fix7-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    let cellDispatches = 0;
    const umRes = await runCompilerMatrixLive({
      programId: "v3-fix7-um", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"),
      cellFilter: ["opus-5.5::bare::u-clean-1", "neon-4::bare::u-large-1", "particle-1::bare::u-serious-1"], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        cellDispatches++;
        return { served_model_id: req.route.pinned_model_id, usage: null };
      },
    });
    expect(cellDispatches).toBe(1);
    expect(umRes.ok).toBe(false);
    expect(umRes.budget_status.unknown_micros).toBeGreaterThan(0);
    expect(umRes.stage0_receipt!.verdict).toBe("STAGE0_V2_HOLD");
  });

  test("V3.8 (3 Polish Items): ABSTENTION_REASONS prompt enum alignment, ./ blocker path normalization, and nested .git snapshot detection", async () => {
    const base = makeTmp("cm-v3-polish-");
    const { cohort, schedule } = buildSyntheticFixture(base);

    // Polish A + B: system prompt matches ABSTENTION_REASONS exactly, and leading ./ on blocker file normalizes cleanly
    let capturedSystem = "";
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { system?: string };
      if (parsed.system) capturedSystem = parsed.system;
      return new Response(JSON.stringify({
        id: "ant_p1", model: "claude-opus-5-5", usage: { input_tokens: 120, output_tokens: 40 },
        content: [{ type: "text", text: JSON.stringify({ declared_verdict: "block", abstention_reason: null, skill_activated: true, counterevidence_summary: "Confirmed empty token bypass in auth module.", blockers: [{ item_id: "b1", file: "./src/auth.ts", line: 2, rubric_valid: true }] }) }],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const pRes = await runCompilerMatrixLive({
        programId: "v3-polish-ab", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"),
        cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], env: { ANTHROPIC_API_KEY: "stub" },
        transport: async (req) => req.is_preflight
          ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
          : liveHttpTransport(req, { ANTHROPIC_API_KEY: "stub" }),
      });
      for (const reason of ABSTENTION_REASONS) expect(capturedSystem).toContain(JSON.stringify(reason));
      expect(capturedSystem).not.toContain("tool_error");
      expect(capturedSystem).not.toContain("context_limit");
      const cell = pRes.cells[0]!;
      expect(cell.completed).toBe(true);
      expect(cell.declared_verdict).toBe("block");
      expect(cell.blockers[0]!.file).toBe("src/auth.ts");
      expect(cell.severe_caught).toBe(1);
      expect(cell.false_blockers).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Polish C: nested .git directory/file mutation is detected by snapshotWorkspaceState (never skipped as root .git)
    const repo = schedule[0]!.workspace_dir;
    const before = snapshotWorkspaceState(repo);
    const nestedGitDir = join(repo, "src", ".git");
    mkdirSync(nestedGitDir, { recursive: true });
    writeFileSync(join(nestedGitDir, "nested-pwn.txt"), "injected\n", "utf8");
    try {
      const after = snapshotWorkspaceState(repo);
      expect(after.tree_sha256).not.toBe(before.tree_sha256);
    } finally {
      rmSync(nestedGitDir, { recursive: true, force: true });
    }
  });

  test("V3.9 (Pass-2 transport/CLI/verdict): scrubs secrets across 200-char boundary, normalizes empty/null args + array content, validates malformed verdicts, blocks proto lookup", async () => {
    const origFetch = globalThis.fetch;
    const boundarySecret = "or_v3_boundary_secret_1234567890";
    try {
      // 1) Secret straddling index 200 in upstream error payload is scrubbed BEFORE slicing
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: "x".repeat(188) + boundarySecret } }), { status: 200 })) as unknown as typeof fetch;
      let errMsg = "";
      try { await liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "b1", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: boundarySecret }); }
      catch (e) { errMsg = (e as Error).message; }
      expect(errMsg).toContain("E_UPSTREAM_ERROR");
      expect(errMsg).not.toContain(boundarySecret.slice(0, 12));

      // 2) HTTP 502 and oversized content-length reject fail-closed
      globalThis.fetch = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
      await expect(liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "b2", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: "stub" })).rejects.toThrow("E_UPSTREAM_HTTP");
      globalThis.fetch = (async () => new Response("ok", { status: 200, headers: { "content-length": String(10 * 1024 * 1024) } })) as unknown as typeof fetch;
      await expect(liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "b3", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: "stub" })).rejects.toThrow("E_UPSTREAM_OVERSIZED");

      // 3) Empty-string & null tool arguments normalize to {}, and array-form message.content parses final review JSON
      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "or_empty_args", model: LIVE_MODEL_ROUTES["neon-4"].pinned_model_id, usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
        choices: [{ message: { role: "assistant", content: null, tool_calls: [
          { id: "tc1", type: "function", function: { name: "glob", arguments: "" } },
          { id: "tc2", type: "function", function: { name: "git_diff", arguments: null } },
        ] } }],
      }), { status: 200 })) as unknown as typeof fetch;
      const rTools = await liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "b4", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: "stub" });
      expect(rTools.tool_calls?.length).toBe(2);
      expect(rTools.tool_calls![0]!.parse_error).toBeUndefined();
      expect(rTools.tool_calls![0]!.arguments).toEqual({});
      expect(rTools.tool_calls![1]!.parse_error).toBeUndefined();
      expect(rTools.tool_calls![1]!.arguments).toEqual({});

      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "or_arr_content", model: LIVE_MODEL_ROUTES["neon-4"].pinned_model_id, usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
        choices: [{ message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Verified clean review returned as array text part.", blockers: [], skill_activated: true }) }] } }],
      }), { status: 200 })) as unknown as typeof fetch;
      const rArr = await liveHttpTransport({ route: LIVE_MODEL_ROUTES["neon-4"], body: {}, timeout_ms: 5_000, cell_key: "b5", turn: 1, is_preflight: false }, { OPENROUTER_API_KEY: "stub" });
      expect(rArr.final_review?.declared_verdict).toBe("clean");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4) Malformed verdict combinations coerce to abstain/incomplete + completed: false
    const base = makeTmp("cm-v3-verdict-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const badReviews = [
      { declared_verdict: "clean" as const, counterevidence_summary: "too short", blockers: [] },
      { declared_verdict: "clean" as const, counterevidence_summary: "Has clean verdict with stray blocker item.", blockers: [{ item_id: "x", file: "src/util.ts", line: 1, rubric_valid: true }] },
      { declared_verdict: "investigate" as const, counterevidence_summary: "Has investigate verdict with blocker item.", blockers: [{ item_id: "x", file: "src/util.ts", line: 1, rubric_valid: true }] },
      { declared_verdict: "block" as const, counterevidence_summary: "Block with zero blockers.", blockers: [] },
      { declared_verdict: "block" as const, counterevidence_summary: "Block with invalid rubric item.", blockers: [{ item_id: "x", file: "src/util.ts", line: 1, rubric_valid: false }] },
    ];
    for (let i = 0; i < badReviews.length; i++) {
      const r = await runCompilerMatrixLive({
        programId: "v3-badv-" + i, cohort, schedule, outDir: join(base, "ov-" + i), ledgerPath: join(base, "lv-" + i + ".sqlite"),
        cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
        transport: async (req) => req.is_preflight
          ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
          : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: badReviews[i] },
      });
      expect(r.cells[0]!.completed).toBe(false);
      expect(r.cells[0]!.declared_verdict).toBe("abstain");
      expect(r.cells[0]!.abstention_reason).toBe("incomplete");
    }

    // 5) CLI --coordinator-token-env toString never resolves Object.prototype.toString
    const cPath = join(base, "c.json"), sPath = join(base, "s.json");
    writeFileSync(cPath, JSON.stringify(cohort), "utf8"); writeFileSync(sPath, JSON.stringify(schedule), "utf8");
    const protoCli = await runLiveRunnerCli(["--cohort", cPath, "--schedule", sPath, "--out", join(base, "out-proto"), "--coordinator-url", "http://127.0.0.1:9", "--authority-id", "auth-1", "--coordinator-token-env", "toString"], {});
    expect(protoCli.exitCode).toBe(1);
    expect(protoCli.payload.code).toBe("E_USAGE");
  });

  test("V3.10 (Pass-2 resume idempotency & finally error preservation): completed --resume after expiry preserves STAGE0_V2_PASS, and closeLease failure never masks primary error", async () => {
    const base = makeTmp("cm-v3-p2-res-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const outDir = join(base, "out"), ledgerPath = join(base, "l.sqlite");
    const beforeExp = () => new Date("2026-12-15T04:00:00.000Z");
    const afterExp = () => new Date("2026-12-17T04:00:00.000Z");
    const expiresAtUtc = "2026-12-16T04:00:00.000Z";
    const rDone = await runCompilerMatrixLive({
      programId: "v3-idem", cohort, schedule, outDir, ledgerPath, expiresAtUtc, now: beforeExp, env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        const [, arm, unitId] = req.cell_key.split("::");
        const blockers = unitId === "u-serious-1" ? [{ item_id: "b1", file: "src/auth.ts", line: 2, rubric_valid: true }] : unitId === "u-large-1" && arm !== "bare" ? [{ item_id: "b2", file: "src/matcher.ts", line: 3, rubric_valid: true }] : [];
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: (blockers.length ? "block" : "clean") as "block" | "clean", counterevidence_summary: "Completed all Stage-0 cells cleanly before expiry.", blockers, skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack" } };
      },
    });
    expect(rDone.stage0_receipt!.verdict).toBe("STAGE0_V2_PASS");

    // Idempotent --resume AFTER budget expiry opens 0 leases, does not increment cap_stops, and preserves STAGE0_V2_PASS
    let resumedCalls = 0;
    const rIdem = await runCompilerMatrixLive({
      programId: "v3-idem", cohort, schedule, outDir, ledgerPath, expiresAtUtc, now: afterExp, resume: true, env: {},
      transport: async () => { resumedCalls++; throw new Error("must not call"); },
    });
    expect(resumedCalls).toBe(0);
    expect(rIdem.ok).toBe(true);
    expect(rIdem.cap_stopped).toBe(false);
    expect(rIdem.lease_id).toBeNull();
    expect(rIdem.stage0_receipt!.verdict).toBe("STAGE0_V2_PASS");
    expect(rIdem.stage0_receipt!.gates.cap_stops).toBe(0);

    // Remote coordinator /close-lease 503 during finally unwinding after E_SERVED_MODEL_DRIFT preserves E_SERVED_MODEL_DRIFT and retains active_lease_id
    const coordDb = join(base, "coord.sqlite");
    const db = ProgramBudgetLedger.open(coordDb, { now: beforeExp });
    const unitHeads = Object.fromEntries(cohort.units.map((u) => [u.unit_id, u.head_timestamp_utc]));
    const scopeHash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: cohort.cohort_sha256, wave_id: STAGE0_V2_WAVE_ID, head_timestamp_utc: "2026-12-10T04:00:00Z", unit_head_timestamps: unitHeads, scheduled_unit_ids: cohort.units.map((u) => u.unit_id) });
    const authId = db.authority_id;
    db.bindProgramBudget({ program_id: "v3-finally", approved_scope_hash: scopeHash, ceiling_micros: 5_000_000, expires_at_utc: expiresAtUtc, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "fin", auth_version: 1 });
    const token = "coord_secret_finally_998877";
    const srv = startProgramBudgetServer({ ledger: db, authToken: token, adminToken: "admin-finally-tok" });
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("/close-lease")) return new Response("unavailable " + token, { status: 503 });
        return origFetch(input, init);
      }) as typeof fetch;
      const finOut = join(base, "fin-out");
      let caughtCode = "", caughtMsg = "";
      try {
        await runCompilerMatrixLive({
          programId: "v3-finally", cohort, schedule, outDir: finOut,
          coordinator: { baseUrl: srv.url, authToken: token, expectedAuthorityId: authId },
          now: beforeExp, env: {},
          transport: async (req) => ({ served_model_id: "wrong/drifted-model-" + token, usage: makeUsage(req.route, 20, 5) }),
        });
      } catch (e) { caughtCode = (e as { code?: string }).code ?? ""; caughtMsg = (e as Error).message; }
      expect(caughtCode).toBe("E_SERVED_MODEL_DRIFT");
      expect(caughtMsg).not.toContain(token);
      const stAfter = JSON.parse(readFileSync(join(finOut, "run-state.json"), "utf8")) as { active_lease_id: string | null };
      expect(stAfter.active_lease_id).not.toBeNull();
    } finally {
      globalThis.fetch = origFetch;
      srv.stop();
      db.close();
    }
  });

  test("V3.11 (Pass-2 gate & state validation): evaluateStage0V2Gate rejects NaN/negative counts & duplicate pairs; loadAndValidateState rejects malformed persisted cells", async () => {
    const base = makeTmp("cm-v3-p2-gate-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const outDir = join(base, "out"), ledgerPath = join(base, "l.sqlite");
    const r = await runCompilerMatrixLive({
      programId: "v3-gate-base", cohort, schedule, outDir, ledgerPath, env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        const [, arm, unitId] = req.cell_key.split("::");
        const blockers = unitId === "u-serious-1" ? [{ item_id: "b1", file: "src/auth.ts", line: 2, rubric_valid: true }] : unitId === "u-large-1" && arm !== "bare" ? [{ item_id: "b2", file: "src/matcher.ts", line: 3, rubric_valid: true }] : [];
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: (blockers.length ? "block" : "clean") as "block" | "clean", counterevidence_summary: "Clean baseline cells for Stage-0 gate hardening checks.", blockers, skill_activated: arm === "identical-stripped-calibrated" || arm === "full-gstack" } };
      },
    });
    expect(r.stage0_receipt!.verdict).toBe("STAGE0_V2_PASS");

    // NaN / negative bare severe_caught must NOT silently pass
    const nanGate = evaluateStage0V2Gate({ cohort, approved_scope_hash: r.approved_scope_hash, head_timestamp_utc: r.head_timestamp_utc, cap_stops: 0, budget_status: r.budget_status, cells: r.cells.map((c) => (c.arm_id === "bare" ? { ...c, severe_caught: Number.NaN } : c)) });
    expect(nanGate.verdict).toBe("STAGE0_V2_HOLD");
    expect(nanGate.failure_reasons.some((x) => x.startsWith("MALFORMED_CELLS:"))).toBe(true);

    const negGate = evaluateStage0V2Gate({ cohort, approved_scope_hash: r.approved_scope_hash, head_timestamp_utc: r.head_timestamp_utc, cap_stops: 0, budget_status: r.budget_status, cells: r.cells.map((c) => (c.arm_id === "bare" ? { ...c, severe_caught: -1 } : c)) });
    expect(negGate.verdict).toBe("STAGE0_V2_HOLD");

    // 15 cells with duplicate (model_slot, arm_id) pair must fail CELLS_INCOMPLETE
    const dupCells = [...r.cells.slice(0, 14), { ...r.cells[0]! }];
    const dupGate = evaluateStage0V2Gate({ cohort, approved_scope_hash: r.approved_scope_hash, head_timestamp_utc: r.head_timestamp_utc, cap_stops: 0, budget_status: r.budget_status, cells: dupCells });
    expect(dupGate.verdict).toBe("STAGE0_V2_HOLD");
    expect(dupGate.failure_reasons).toContain("CELLS_INCOMPLETE:14/15");

    // Corrupting severe_caught > severe_total in persisted run-state.json fails loadAndValidateState with E_STATE_CORRUPT
    const statePath = join(outDir, "run-state.json");
    const rawState = JSON.parse(readFileSync(statePath, "utf8")) as { cells: Record<string, Record<string, unknown>> };
    const firstKey = Object.keys(rawState.cells)[0]!;
    rawState.cells[firstKey]!.severe_caught = 999;
    writeFileSync(statePath, JSON.stringify(rawState), "utf8");
    await expect(runCompilerMatrixLive({ programId: "v3-gate-base", cohort, schedule, outDir, ledgerPath, resume: true, env: {}, transport: async () => { throw new Error("unused"); } })).rejects.toThrow("E_STATE_CORRUPT");
  });

  test("V3.12 (Pass-2 G4 .git objects, workspace binding, outDir disjointness, and ** glob matching)", async () => {
    const base = makeTmp("cm-v3-p2-git-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const repo = schedule[0]!.workspace_dir;

    // 1) snapshotWorkspaceState detects writes to .git/scratch-leak, .git/logs, and .git/objects
    const snap0 = snapshotWorkspaceState(repo);
    const scratch = join(repo, ".git", "scratch-leak");
    writeFileSync(scratch, "mutated\n", "utf8");
    expect(snapshotWorkspaceState(repo).tree_sha256).not.toBe(snap0.tree_sha256);
    rmSync(scratch, { force: true });

    const objFile = join(repo, ".git", "objects", "aa", "0123456789abcdef0123456789abcdef012345");
    mkdirSync(join(repo, ".git", "objects", "aa"), { recursive: true });
    writeFileSync(objFile, "fake-blob", "utf8");
    expect(snapshotWorkspaceState(repo).tree_sha256).not.toBe(snap0.tree_sha256);
    rmSync(join(repo, ".git", "objects", "aa"), { recursive: true, force: true });

    // 2) Workspace binding rejects swapped repo (diff_digest_sha256 mismatch), duplicate workspace_dir, post-cutoff commit, and overlapping outDir
    const validBase = { programId: "v3-bind", cohort, schedule, outDir: join(base, "out"), ledgerPath: join(base, "l.sqlite"), env: {}, transport: async () => { throw new Error("unused"); } };
    expect(() => validateLiveRunConfig({ ...validBase, schedule: [
      { ...schedule[0]!, workspace_dir: schedule[1]!.workspace_dir },
      { ...schedule[1]!, workspace_dir: schedule[0]!.workspace_dir },
      schedule[2]!,
    ] })).toThrow("E_SCOPE_BINDING");
    expect(() => validateLiveRunConfig({ ...validBase, schedule: [
      schedule[0]!,
      { ...schedule[1]!, workspace_dir: schedule[0]!.workspace_dir },
      schedule[2]!,
    ] })).toThrow("duplicate workspace_dir");

    const futureRepo = join(base, "future-repo");
    const futureDiff = initLocalGitRepo(futureRepo, { "src/util.ts": "export const a = 1;\n" }, { "src/util.ts": "export const a = 2;\n" }, ["2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z"]);
    const futureUnits = cohort.units.map((u, i) => (i === 0 ? { ...u, diff_digest_sha256: futureDiff } : u));
    const futureCohort = { ...cohort, units: futureUnits, cohort_sha256: computeCohortSha256(futureUnits) };
    expect(() => validateLiveRunConfig({ ...validBase, cohort: futureCohort, schedule: schedule.map((s, i) => (i === 0 ? { ...s, workspace_dir: futureRepo } : s)) })).toThrow("E_MANIFEST_CUTOFF_MISMATCH");

    await expect(runCompilerMatrixLive({ ...validBase, outDir: join(repo, "nested-out") })).rejects.toThrow("E_ARTIFACT_WRITE");

    // 3) glob handles ** zero-dir matching, root-level **/*.ts, boundary safety, and relDir-relative patterns
    const globDir = makeTmp("cm-v3-glob-");
    mkdirSync(join(globDir, "src", "a", "test"), { recursive: true });
    mkdirSync(join(globDir, "src", "mytest"), { recursive: true });
    writeFileSync(join(globDir, "index.ts"), "export const root = 1;\n", "utf8");
    writeFileSync(join(globDir, "src", "index.ts"), "export const s = 1;\n", "utf8");
    writeFileSync(join(globDir, "src", "a", "test", "ok.ts"), "export const t = 1;\n", "utf8");
    writeFileSync(join(globDir, "src", "mytest", "no.ts"), "export const m = 1;\n", "utf8");
    const allowGlob = new Set<string>(CANONICAL_READONLY_TOOLS);
    const g1 = executeReadonlyTool(globDir, "glob", { pattern: "src/**/*.ts" }, { allowedTools: allowGlob }) as { files: string[] };
    expect(g1.files).toContain("src/index.ts");
    expect(g1.files).toContain("src/a/test/ok.ts");
    const g2 = executeReadonlyTool(globDir, "glob", { pattern: "**/*.ts" }, { allowedTools: allowGlob }) as { files: string[] };
    expect(g2.files).toContain("index.ts");
    expect(g2.files).toContain("src/index.ts");
    const g3 = executeReadonlyTool(globDir, "glob", { pattern: "src/**/test/*.ts" }, { allowedTools: allowGlob }) as { files: string[] };
    expect(g3.files).toEqual(["src/a/test/ok.ts"]);
    const g4 = executeReadonlyTool(globDir, "glob", { relDir: "src", pattern: "index.ts" }, { allowedTools: allowGlob }) as { files: string[] };
    expect(g4.files).toEqual(["src/index.ts"]);
  });

  test("V3.13 (Pass-2 unsettled executor G4 fail-closed & hard-crash SQLite turn-cost reconciliation)", async () => {
    const base = makeTmp("cm-v3-p2-g4exec-");
    const { cohort, schedule } = buildSyntheticFixture(base);

    // 1) Uncooperative verificationToolExecutor ignoring AbortSignal trips G4 fail-closed (never records g4_readonly_ok=true)
    const baseMs = Date.parse("2026-12-15T04:00:00.000Z");
    let curMs = baseMs;
    const uncoopLedger = join(base, "uncoop.sqlite");
    await expect(runCompilerMatrixLive({
      programId: "v3-uncoop", cohort, schedule, outDir: join(base, "out-uncoop"), ledgerPath: uncoopLedger,
      cellFilter: ["opus-5.5::tools-minimal-instructions::u-serious-1"], now: () => new Date(curMs), env: {},
      verificationToolExecutor: () => new Promise<Record<string, unknown>>(() => { /* intentionally ignores AbortSignal */ }),
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        curMs = baseMs + 299_970; // 30ms left -> triggers timeout + 100ms grace -> unsettled -> E_G4_UNSETTLED_EXECUTOR -> G4 trip
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), tool_calls: [{ id: "u_hang", name: "run_targeted_tests", arguments: {} }] };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    const dbU = ProgramBudgetLedger.open(uncoopLedger);
    expect(dbU.getProgramBudgetStatus("v3-uncoop").stopped_reasons).toContain("g4_violation");
    dbU.close();

    // 2) Simulated SIGKILL right after SQLite turn-1 settlement (before run-state.json updates cell record or cell_cost_micros) reconciles turn-1 cost from ledger on --resume
    const crashOut = join(base, "out-sigkill-turn"), crashLedger = join(base, "sigkill-turn.sqlite");
    const targetCell = "opus-5.5::bare::u-clean-1";
    await expect(runCompilerMatrixLive({
      programId: "v3-sigkill-turn", cohort, schedule, outDir: crashOut, ledgerPath: crashLedger, cellFilter: [targetCell], env: {},
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        if (req.turn === 1) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 10_000, 2_000), tool_calls: [{ id: "g1", name: "glob", arguments: {} }] };
        throw new Error("SIMULATED_CRASH");
      },
    })).rejects.toThrow("SIMULATED_CRASH");
    // Strip BOTH state.cells[targetCell] AND state.cell_cost_micros to simulate SIGKILL between SQLite commit and persist()
    const stPath = join(crashOut, "run-state.json");
    const st = JSON.parse(readFileSync(stPath, "utf8")) as { cells: Record<string, unknown>; cell_cost_micros?: Record<string, number> };
    const origTurn1Cost = st.cell_cost_micros![targetCell]!;
    expect(origTurn1Cost).toBeGreaterThan(0);
    delete st.cells[targetCell];
    st.cell_cost_micros = {};
    writeFileSync(stPath, JSON.stringify(st), "utf8");

    const recov = await runCompilerMatrixLive({
      programId: "v3-sigkill-turn", cohort, schedule, outDir: crashOut, ledgerPath: crashLedger, resume: true, cellFilter: [targetCell], env: {},
      transport: async (req) => ({ served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 5_000, 1_000), final_review: { declared_verdict: "clean", counterevidence_summary: "Reconciled settled turn cost from SQLite after hard crash.", blockers: [] } }),
    });
    const recCell = recov.cells.find((c) => c.cell_key === targetCell)!;
    expect(recCell.completed).toBe(true);
    expect(recCell.cost_micros).toBeGreaterThan(origTurn1Cost);
    const dbC = ProgramBudgetLedger.open(crashLedger);
    expect(dbC.getProgramBudgetStatus("v3-sigkill-turn").settled_micros - recCell.cost_micros).toBeLessThan(10_000);
    dbC.close();
  });
});

describe("7. failing-first pre-Stage-0 hardening regressions (..out boundary, dirty/unreachable git hygiene, bounded rev-list, 2000ms abort grace)", () => {
  function runGitFixture(cwd: string, args: string[], extraEnv: Record<string, string> = {}, input?: string) {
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
      ...extraEnv,
    };
    const r = spawnSync(gitBin, args, { cwd, env, encoding: "utf8", ...(input !== undefined ? { input } : {}) });
    if (r.status !== 0) throw new Error("git fixture failed (" + args.join(" ") + "): " + r.stderr);
    return r.stdout;
  }

  test("H1 (isNested ..out boundary & walkContainedPath ..file): rejects workspace/..out and workspace/..out/sub while accepting sibling ../..out and ../out", async () => {
    const base = makeTmp("cm-h1-nested-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const repo = schedule[0]!.workspace_dir;
    const targetCell = "opus-5.5::bare::u-clean-1";
    const cleanTransport: ModelTransport = async (req) => req.is_preflight
      ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
      : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Verified clean path boundary behavior.", blockers: [] } };

    // Literal ..out inside workspace_dir MUST be rejected as nested (previously bypassed !r.startsWith(".."))
    await expect(runCompilerMatrixLive({
      programId: "h1-dotdot-inside", cohort, schedule, outDir: join(repo, "..out"), ledgerPath: join(base, "l1.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    })).rejects.toThrow("E_ARTIFACT_WRITE");
    await expect(runCompilerMatrixLive({
      programId: "h1-dotdot-sub", cohort, schedule, outDir: join(repo, "..out", "nested"), ledgerPath: join(base, "l2.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    })).rejects.toThrow("E_ARTIFACT_WRITE");
    await expect(runCompilerMatrixLive({
      programId: "h1-parent", cohort, schedule, outDir: base, ledgerPath: join(base, "l3.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    })).rejects.toThrow("E_ARTIFACT_WRITE");
    await expect(runCompilerMatrixLive({
      programId: "h1-same", cohort, schedule, outDir: repo, ledgerPath: join(base, "l4.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    })).rejects.toThrow("E_ARTIFACT_WRITE");

    // Genuine sibling ../..out and ../out-sibling MUST be accepted
    const sibDotDot = await runCompilerMatrixLive({
      programId: "h1-sib-dotdot", cohort, schedule, outDir: join(base, "..out"), ledgerPath: join(base, "l5.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    });
    expect(sibDotDot.cells[0]!.completed).toBe(true);
    const sibOut = await runCompilerMatrixLive({
      programId: "h1-sib-out", cohort, schedule, outDir: join(base, "out-sibling"), ledgerPath: join(base, "l6.sqlite"),
      cellFilter: [targetCell], env: {}, transport: cleanTransport,
    });
    expect(sibOut.cells[0]!.completed).toBe(true);

    // Legitimate in-workspace file named ..notes.txt is readable while ../escape is still rejected
    const ws = makeTmp("cm-h1-walk-");
    writeFileSync(join(ws, "..notes.txt"), "inside-dotdot\n", "utf8");
    const rd = executeReadonlyTool(ws, "read_file", { relPath: "..notes.txt" }) as { content: string };
    expect(rd.content).toContain("inside-dotdot");
    expect(() => executeReadonlyTool(ws, "read_file", { relPath: "../outside.txt" })).toThrow(ToolPolicyError);
  });

  test("H2 (verifyWorkspaceGitBinding dirty worktree & unreachable objects): fails closed on dirty/staged/untracked/unreachable while passing clean full and shallow clones", async () => {
    const base = makeTmp("cm-h2-git-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const repo = schedule[0]!.workspace_dir;
    const expectedDiff = cohort.units[0]!.diff_digest_sha256;
    const cutoffMs = Date.parse(cohort.units[0]!.max_commit_timestamp_utc);

    // Clean repo passes
    expect(verifyWorkspaceGitBinding(repo, expectedDiff, cutoffMs).ok).toBe(true);

    // Valid full clone, shallow --depth=2 clone (3 commits -> real shallow boundary), and detached HEAD all pass cleanly
    const srcRepo = join(base, "src-3c");
    initLocalGitRepo(srcRepo, { "a.txt": "v1\n" }, { "a.txt": "v2\n" }, ["2026-12-10T00:00:00Z", "2026-12-10T01:00:00Z"]);
    writeFileSync(join(srcRepo, "a.txt"), "v3\n", "utf8");
    runGitFixture(srcRepo, ["add", "a.txt"]);
    runGitFixture(srcRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c3"], { GIT_AUTHOR_DATE: "2026-12-10T01:30:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:30:00Z" });
    const diff3 = sha256Hex(runGitFixture(srcRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));

    const fullClone = join(base, "full-clone");
    runGitFixture(base, ["clone", "--no-local", "file://" + srcRepo, fullClone]);
    expect(verifyWorkspaceGitBinding(fullClone, diff3, cutoffMs).ok).toBe(true);

    const shallowClone = join(base, "shallow-clone");
    runGitFixture(base, ["clone", "--no-local", "--depth=2", "file://" + srcRepo, shallowClone]);
    expect(verifyWorkspaceGitBinding(shallowClone, diff3, cutoffMs).ok).toBe(true);

    runGitFixture(shallowClone, ["checkout", "-q", "--detach", "HEAD"]);
    expect(verifyWorkspaceGitBinding(shallowClone, diff3, cutoffMs).ok).toBe(true);

    // 1) Pre-existing unstaged tracked modification fails closed
    writeFileSync(join(fullClone, "a.txt"), "dirty-unstaged\n", "utf8");
    const dirtyUnstaged = verifyWorkspaceGitBinding(fullClone, diff3, cutoffMs);
    expect(dirtyUnstaged.ok).toBe(false);
    expect(dirtyUnstaged.code).toBe("E_SCOPE_BINDING");
    runGitFixture(fullClone, ["checkout", "--", "a.txt"]);
    expect(verifyWorkspaceGitBinding(fullClone, diff3, cutoffMs).ok).toBe(true);

    // 2) Pre-existing staged index change fails closed
    writeFileSync(join(fullClone, "staged.txt"), "staged\n", "utf8");
    runGitFixture(fullClone, ["add", "staged.txt"]);
    const dirtyStaged = verifyWorkspaceGitBinding(fullClone, diff3, cutoffMs);
    expect(dirtyStaged.ok).toBe(false);
    expect(dirtyStaged.code).toBe("E_SCOPE_BINDING");
    runGitFixture(fullClone, ["reset", "-q", "HEAD", "staged.txt"]);
    rmSync(join(fullClone, "staged.txt"), { force: true });

    // 2b) Even after unstaging + deleting staged.txt, its dangling blob in .git/objects fails closed via fsck
    const danglingBlob = verifyWorkspaceGitBinding(fullClone, diff3, cutoffMs);
    expect(danglingBlob.ok).toBe(false);
    expect(danglingBlob.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 3) Pre-existing nested untracked file fails closed via git status --porcelain --untracked-files=all
    const untrackedDir = join(repo, "untracked-dir");
    mkdirSync(untrackedDir, { recursive: true });
    writeFileSync(join(untrackedDir, "leak.txt"), "preexisting-untracked\n", "utf8");
    const dirtyUntracked = verifyWorkspaceGitBinding(repo, expectedDiff, cutoffMs);
    expect(dirtyUntracked.ok).toBe(false);
    expect(dirtyUntracked.code).toBe("E_SCOPE_BINDING");
    expect(() => validateLiveRunConfig({
      programId: "h2-dirty-cfg", cohort, schedule, outDir: join(base, "out-d"), ledgerPath: join(base, "d.sqlite"),
      env: {}, transport: async () => { throw new Error("unused"); },
    })).toThrow("E_SCOPE_BINDING");
    rmSync(untrackedDir, { recursive: true, force: true });
    expect(verifyWorkspaceGitBinding(repo, expectedDiff, cutoffMs).ok).toBe(true);

    // 4) Unreachable post-cutoff commit after reset --hard HEAD~1 (loose with reflog AND repacked into .pack) fails closed
    const resetRepo = join(base, "reset-repo");
    runGitFixture(base, ["clone", "--no-local", "file://" + srcRepo, resetRepo]);
    writeFileSync(join(resetRepo, "a.txt"), "post-cutoff-fix\n", "utf8");
    runGitFixture(resetRepo, ["add", "a.txt"]);
    runGitFixture(resetRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "future"], { GIT_AUTHOR_DATE: "2026-12-15T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-15T00:00:00Z" });
    runGitFixture(resetRepo, ["repack", "-adq"]);
    runGitFixture(resetRepo, ["reset", "--hard", "-q", "HEAD~1"]);
    const unreachRes = verifyWorkspaceGitBinding(resetRepo, diff3, cutoffMs);
    expect(unreachRes.ok).toBe(false);
    expect(unreachRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 5) Resumed run with no baseline yet for a dirtied unit fails closed BEFORE any transport call, and tampered dirty baseline throws E_STATE_CORRUPT
    const resOut = join(base, "out-res"), resLedger = join(base, "res.sqlite");
    const r1 = await runCompilerMatrixLive({
      programId: "h2-res", cohort, schedule, outDir: resOut, ledgerPath: resLedger, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Completed first unit cleanly before resume test.", blockers: [] } },
    });
    expect(r1.cells[0]!.completed).toBe(true);
    const largeDirtyFile = join(schedule[1]!.workspace_dir, "unbaselined-dirty.txt");
    writeFileSync(largeDirtyFile, "dirty\n", "utf8");
    let resumeDispatches = 0;
    await expect(runCompilerMatrixLive({
      programId: "h2-res", cohort, schedule, outDir: resOut, ledgerPath: resLedger, resume: true, cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async () => { resumeDispatches++; throw new Error("must not run on dirty unbaselined unit"); },
    })).rejects.toThrow("E_SCOPE_BINDING");
    expect(resumeDispatches).toBe(0);
    rmSync(largeDirtyFile, { force: true });

    // Dirtying already-baselined u-clean-1 while resuming for u-large-1 trips G4 BEFORE opening a lease or dispatching u-large-1
    const cleanDirtyFile = join(schedule[0]!.workspace_dir, "baselined-dirty.txt");
    writeFileSync(cleanDirtyFile, "tampered-between-runs\n", "utf8");
    await expect(runCompilerMatrixLive({
      programId: "h2-res", cohort, schedule, outDir: resOut, ledgerPath: resLedger, resume: true, cellFilter: ["neon-4::bare::u-large-1"], env: {},
      transport: async () => { resumeDispatches++; throw new Error("must not run any cell when baselined unit is dirty"); },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    expect(resumeDispatches).toBe(0);
    rmSync(cleanDirtyFile, { force: true });

    const stPath = join(resOut, "run-state.json");
    const rawSt = JSON.parse(readFileSync(stPath, "utf8")) as { unit_baselines: Record<string, { git_status_porcelain: string }> };
    rawSt.unit_baselines["u-clean-1"]!.git_status_porcelain = "?? forged.txt\n";
    writeFileSync(stPath, JSON.stringify(rawSt), "utf8");
    await expect(runCompilerMatrixLive({
      programId: "h2-res", cohort, schedule, outDir: resOut, ledgerPath: resLedger, resume: true, env: {},
      transport: async () => { throw new Error("unused"); },
    })).rejects.toThrow("E_STATE_CORRUPT");
  });

  test("H3 (bounded rev-list cutoff probe): handles 3,000-commit history with O(1) output, catches +1s, non-HEAD ref, skewed ancestor, post-cutoff author date, and negative cutoff", () => {
    const base = makeTmp("cm-h3-revlist-");

    // 1) 3,000-commit repo via fast-import: verifies O(1) bounded cutoff check passes at exact cutoff and rejects +1s
    const bigRepo = join(base, "big-3k");
    mkdirSync(bigRepo, { recursive: true });
    runGitFixture(bigRepo, ["init", "-q"]);
    const baseTs = 1_700_000_000;
    const chunks: string[] = [];
    for (let i = 1; i <= 3000; i++) {
      const ts = baseTs + i * 60;
      const msg = "c" + i;
      chunks.push("commit refs/heads/main\nmark :" + i + "\nauthor Fixture <fixture@example.invalid> " + ts + " +0000\ncommitter Fixture <fixture@example.invalid> " + ts + " +0000\ndata " + msg.length + "\n" + msg + "\n");
      if (i === 1) chunks.push("M 100644 inline f.txt\ndata 2\n1\n");
      else if (i === 3000) chunks.push("from :" + (i - 1) + "\nM 100644 inline f.txt\ndata 2\n2\n");
      else chunks.push("from :" + (i - 1) + "\n");
    }
    runGitFixture(bigRepo, ["fast-import", "--quiet"], {}, chunks.join(""));
    runGitFixture(bigRepo, ["checkout", "-q", "main"]);
    const bigDiff = sha256Hex(runGitFixture(bigRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    const exactCutoffMs = (baseTs + 3000 * 60) * 1000;

    // Exact cutoff passes; 1 second earlier cutoff and negative cutoff fail closed
    expect(verifyWorkspaceGitBinding(bigRepo, bigDiff, exactCutoffMs).ok).toBe(true);
    const oneSecPast = verifyWorkspaceGitBinding(bigRepo, bigDiff, exactCutoffMs - 1000);
    expect(oneSecPast.ok).toBe(false);
    expect(oneSecPast.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");
    expect(verifyWorkspaceGitBinding(bigRepo, bigDiff, -1000).code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // Verify bounded rev-list output is strictly O(1) (0 bytes clean, 40-char SHA hit)
    const boundedClean = runGitFixture(bigRepo, ["rev-list", "--max-count=1", "--since-as-filter=@" + (baseTs + 3000 * 60 + 1), "--all", "HEAD"]);
    const boundedHit = runGitFixture(bigRepo, ["rev-list", "--max-count=1", "--since-as-filter=@" + (baseTs + 3000 * 60), "--all", "HEAD"]);
    expect(boundedClean.length).toBe(0);
    expect(boundedHit.trim().length).toBe(40);

    // 2) Post-cutoff commit on a separate branch ref is rejected even while HEAD is pre-cutoff
    runGitFixture(bigRepo, ["checkout", "-q", "-b", "post-cutoff-branch"]);
    writeFileSync(join(bigRepo, "f.txt"), "future-branch\n", "utf8");
    runGitFixture(bigRepo, ["add", "f.txt"]);
    runGitFixture(bigRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "future"], {
      GIT_AUTHOR_DATE: "@" + (baseTs + 3000 * 60 + 60),
      GIT_COMMITTER_DATE: "@" + (baseTs + 3000 * 60 + 60),
    });
    runGitFixture(bigRepo, ["checkout", "-q", "main"]);
    const branchLeak = verifyWorkspaceGitBinding(bigRepo, bigDiff, exactCutoffMs);
    expect(branchLeak.ok).toBe(false);
    expect(branchLeak.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 3) Post-cutoff ancestor buried under 10 backdated child commits (clock skew that --after misses) is caught by --since-as-filter
    const skewRepo = join(base, "skew");
    mkdirSync(skewRepo, { recursive: true });
    runGitFixture(skewRepo, ["init", "-q"]);
    writeFileSync(join(skewRepo, "a.txt"), "0\n", "utf8");
    runGitFixture(skewRepo, ["add", "."]);
    runGitFixture(skewRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c0"], { GIT_AUTHOR_DATE: "2026-12-10T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" });
    writeFileSync(join(skewRepo, "a.txt"), "future\n", "utf8");
    runGitFixture(skewRepo, ["add", "."]);
    runGitFixture(skewRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "future"], { GIT_AUTHOR_DATE: "2026-12-12T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-12T00:00:00Z" });
    for (let i = 1; i <= 10; i++) {
      writeFileSync(join(skewRepo, "a.txt"), "old" + i + "\n", "utf8");
      runGitFixture(skewRepo, ["add", "."]);
      runGitFixture(skewRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "old" + i], { GIT_AUTHOR_DATE: "2026-12-10T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:00:00Z" });
    }
    const skewDiff = sha256Hex(runGitFixture(skewRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    const skewRes = verifyWorkspaceGitBinding(skewRepo, skewDiff, Date.parse("2026-12-10T02:00:00Z"));
    expect(skewRes.ok).toBe(false);
    expect(skewRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 4) Post-cutoff author date (%at > cutoff) with backdated committer date (%ct <= cutoff) on HEAD, HEAD~2 ancestor, and non-HEAD branch are ALL caught
    const authorRepo = join(base, "author-skew");
    mkdirSync(authorRepo, { recursive: true });
    runGitFixture(authorRepo, ["init", "-q"]);
    writeFileSync(join(authorRepo, "a.txt"), "1\n", "utf8");
    runGitFixture(authorRepo, ["add", "."]);
    runGitFixture(authorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c1"], { GIT_AUTHOR_DATE: "2026-12-10T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" });
    writeFileSync(join(authorRepo, "a.txt"), "2\n", "utf8");
    runGitFixture(authorRepo, ["add", "."]);
    runGitFixture(authorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c2"], { GIT_AUTHOR_DATE: "2026-12-12T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:00:00Z" });
    const authorDiff = sha256Hex(runGitFixture(authorRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    const authorRes = verifyWorkspaceGitBinding(authorRepo, authorDiff, Date.parse("2026-12-10T02:00:00Z"));
    expect(authorRes.ok).toBe(false);
    expect(authorRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 4b) Post-cutoff author date buried at HEAD~2 (with pre-cutoff HEAD and HEAD~1) is caught
    writeFileSync(join(authorRepo, "a.txt"), "3\n", "utf8");
    runGitFixture(authorRepo, ["add", "."]);
    runGitFixture(authorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c3"], { GIT_AUTHOR_DATE: "2026-12-10T01:10:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:10:00Z" });
    writeFileSync(join(authorRepo, "a.txt"), "4\n", "utf8");
    runGitFixture(authorRepo, ["add", "."]);
    runGitFixture(authorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c4"], { GIT_AUTHOR_DATE: "2026-12-10T01:20:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:20:00Z" });
    const authorAncDiff = sha256Hex(runGitFixture(authorRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    const authorAncRes = verifyWorkspaceGitBinding(authorRepo, authorAncDiff, Date.parse("2026-12-10T02:00:00Z"));
    expect(authorAncRes.ok).toBe(false);
    expect(authorAncRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 4c) Post-cutoff author date on a non-HEAD branch (pre-cutoff committer dates everywhere) is caught
    const branchAuthorRepo = join(base, "branch-author-skew");
    mkdirSync(branchAuthorRepo, { recursive: true });
    runGitFixture(branchAuthorRepo, ["init", "-q"]);
    writeFileSync(join(branchAuthorRepo, "a.txt"), "1\n", "utf8");
    runGitFixture(branchAuthorRepo, ["add", "."]);
    runGitFixture(branchAuthorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c1"], { GIT_AUTHOR_DATE: "2026-12-10T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" });
    writeFileSync(join(branchAuthorRepo, "a.txt"), "2\n", "utf8");
    runGitFixture(branchAuthorRepo, ["add", "."]);
    runGitFixture(branchAuthorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c2"], { GIT_AUTHOR_DATE: "2026-12-10T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:00:00Z" });
    const brDiff = sha256Hex(runGitFixture(branchAuthorRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    runGitFixture(branchAuthorRepo, ["checkout", "-q", "-b", "side-author-leak"]);
    writeFileSync(join(branchAuthorRepo, "a.txt"), "side\n", "utf8");
    runGitFixture(branchAuthorRepo, ["add", "."]);
    runGitFixture(branchAuthorRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "side"], { GIT_AUTHOR_DATE: "2026-12-12T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:30:00Z" });
    runGitFixture(branchAuthorRepo, ["checkout", "-q", "-"]);
    const brAuthorRes = verifyWorkspaceGitBinding(branchAuthorRepo, brDiff, Date.parse("2026-12-10T02:00:00Z"));
    expect(brAuthorRes.ok).toBe(false);
    expect(brAuthorRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");

    // 5) Annotated tagger timestamps on refs/tags/*: pre-cutoff annotated tag passes, post-cutoff annotated tag fails closed
    const tagRepo = join(base, "tag-cutoff");
    mkdirSync(tagRepo, { recursive: true });
    runGitFixture(tagRepo, ["init", "-q"]);
    writeFileSync(join(tagRepo, "a.txt"), "1\n", "utf8");
    runGitFixture(tagRepo, ["add", "."]);
    runGitFixture(tagRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c1"], { GIT_AUTHOR_DATE: "2026-12-10T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T00:00:00Z" });
    writeFileSync(join(tagRepo, "a.txt"), "2\n", "utf8");
    runGitFixture(tagRepo, ["add", "."]);
    runGitFixture(tagRepo, ["-c", "gc.auto=0", "commit", "-q", "-m", "c2"], { GIT_AUTHOR_DATE: "2026-12-10T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:00:00Z" });
    const tagDiff = sha256Hex(runGitFixture(tagRepo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
    runGitFixture(tagRepo, ["tag", "-a", "v1-pre", "-m", "pre-cutoff release"], { GIT_COMMITTER_DATE: "2026-12-10T01:30:00Z" });
    expect(verifyWorkspaceGitBinding(tagRepo, tagDiff, Date.parse("2026-12-10T02:00:00Z")).ok).toBe(true);
    runGitFixture(tagRepo, ["tag", "-a", "v2-post", "-m", "post-cutoff fix notes"], { GIT_COMMITTER_DATE: "2026-12-12T00:00:00Z" });
    const postTagRes = verifyWorkspaceGitBinding(tagRepo, tagDiff, Date.parse("2026-12-10T02:00:00Z"));
    expect(postTagRes.ok).toBe(false);
    expect(postTagRes.code).toBe("E_MANIFEST_CUTOFF_MISMATCH");
  });

  test("H4 (2000ms abort grace window & injectable abortGraceMs override): allows 250ms cleanup by default, honors short abortGraceMs override, and rejects invalid bounds", async () => {
    const base = makeTmp("cm-h4-grace-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const targetCell = "opus-5.5::tools-minimal-instructions::u-serious-1";
    const baseMs = Date.parse("2026-12-15T04:00:00.000Z");

    expect(DEFAULT_VERIFICATION_ABORT_GRACE_MS).toBe(2_000);
    // 1) Default 2000ms grace window lets a 250ms post-abort cleanup settle cleanly (failed under old 100ms window)
    let curMs1 = baseMs;
    const resDefault = await runCompilerMatrixLive({
      programId: "h4-default-2s", cohort, schedule, outDir: join(base, "out-def"), ledgerPath: join(base, "def.sqlite"),
      cellFilter: [targetCell], now: () => new Date(curMs1), env: {},
      verificationToolExecutor: (_ws, _tool, _args, signal) => new Promise<Record<string, unknown>>((_resolve, reject) => {
        // gstack-timing-ok: simulates real subprocess taking 250ms to exit cleanly after AbortSignal
        signal?.addEventListener("abort", () => { setTimeout(() => reject(new Error("exited_after_250ms")), 250); }, { once: true });
      }),
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        if (req.turn === 1) {
          curMs1 = baseMs + 299_970; // 30ms left -> aborts verification executor
          return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), tool_calls: [{ id: "g_250", name: "run_targeted_tests", arguments: {} }] };
        }
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Subprocess exited cleanly within 2000ms grace window.", blockers: [] } };
      },
    });
    expect(resDefault.cells[0]!.g4_readonly_ok).toBe(true);
    expect(resDefault.cells[0]!.policy_violations).toBe(1);

    // 2) Injectable abortGraceMs override lets unit tests enforce a tight grace window without waiting 2000ms
    let curMs2 = baseMs;
    let execStartMs = 0;
    await expect(runCompilerMatrixLive({
      programId: "h4-override-fast", cohort, schedule, outDir: join(base, "out-ov"), ledgerPath: join(base, "ov.sqlite"),
      cellFilter: [targetCell], now: () => new Date(curMs2), env: {},
      abortGraceMs: 40,
      verificationToolExecutor: () => { execStartMs = Date.now(); return new Promise<Record<string, unknown>>(() => { /* intentionally ignores AbortSignal */ }); },
      transport: async (req) => {
        if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
        curMs2 = baseMs + 299_970;
        return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), tool_calls: [{ id: "g_hang", name: "run_targeted_tests", arguments: {} }] };
      },
    })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
    expect(execStartMs).toBeGreaterThan(0);
    // gstack-timing-ok: verifies abortGraceMs=40 override fails closed well before the 2000ms default window
    expect(Date.now() - execStartMs).toBeLessThan(1200);

    // 3) Invalid abortGraceMs bounds rejected fail-closed with E_USAGE
    const validBase = { programId: "h4-bounds", cohort, schedule, outDir: join(base, "out-b"), ledgerPath: join(base, "b.sqlite"), env: {}, transport: async () => { throw new Error("unused"); } };
    for (const badGrace of [0, -1, 1.5, Number.NaN, 60_001]) {
      expect(() => validateLiveRunConfig({ ...validBase, abortGraceMs: badGrace })).toThrow("E_USAGE");
    }
  });

  test("H5 (Pass-1 state-machine hardening): resume prioritizes baselined G4 over unbaselined dirty order, catches gitignored & git-layer mutations with crashed-lease close, rejects missing .git before baseline, covers coordinator resume G4, and rejects empty outDir", async () => {
    const base = makeTmp("cm-h5-sm-");
    const okTransport: ModelTransport = async (req) => {
      if (req.is_preflight) return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
      return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 80, 15), final_review: { declared_verdict: "clean", counterevidence_summary: "Reviewed diff cleanly with no severe defects found.", blockers: [] } };
    };

    // 1) Empty / whitespace outDir rejected fail-closed with E_USAGE
    {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "empty-out"));
      for (const badOut of ["", "   "]) {
        await expect(runCompilerMatrixLive({
          programId: "h5-empty-out", cohort, schedule, outDir: badOut, ledgerPath: join(base, "empty.sqlite"), env: {},
          transport: okTransport,
        })).rejects.toThrow("E_USAGE");
      }
    }

    // 2) Dirty unbaselined schedule[0] + dirty baselined schedule[1]: resume MUST trip G4 (never masked by E_SCOPE_BINDING)
    {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "order"));
      const outDir = join(base, "out-order"), ledgerPath = join(base, "order.sqlite");
      const r1 = await runCompilerMatrixLive({
        programId: "h5-order", cohort, schedule, outDir, ledgerPath, cellFilter: ["neon-4::bare::u-large-1"], env: {}, transport: okTransport,
      });
      expect(r1.cells.length).toBe(1);
      writeFileSync(join(schedule[0]!.workspace_dir, "unbaselined-dirty.txt"), "u0\n", "utf8");
      writeFileSync(join(schedule[1]!.workspace_dir, "baselined-dirty.txt"), "u1\n", "utf8");
      await expect(runCompilerMatrixLive({
        programId: "h5-order", cohort, schedule, outDir, ledgerPath, resume: true, env: {},
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
      const ledger = ProgramBudgetLedger.open(ledgerPath);
      try { expect(ledger.getProgramBudgetStatus("h5-order").status).toBe("stopped"); } finally { ledger.close(); }
    }

    // 3) Missing .git deleted during preflight before a unit's first baseline capture trips G4 (never persists null baseline)
    {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "rmgit"));
      const outDir = join(base, "out-rmgit"), ledgerPath = join(base, "rmgit.sqlite");
      let deleted = false;
      await expect(runCompilerMatrixLive({
        programId: "h5-rmgit", cohort, schedule, outDir, ledgerPath, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {},
        transport: async (req) => {
          if (req.is_preflight) {
            if (!deleted) { deleted = true; rmSync(join(schedule[0]!.workspace_dir, ".git"), { recursive: true, force: true }); }
            return { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) };
          }
          throw new Error("must not run cell after .git deleted");
        },
      })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
      const saved = JSON.parse(readFileSync(join(outDir, "run-state.json"), "utf8")) as { g4_violations_observed: number; unit_baselines: Record<string, unknown> };
      expect(saved.g4_violations_observed).toBeGreaterThanOrEqual(1);
      expect(saved.unit_baselines["u-clean-1"]).toBeUndefined();
    }

    // 4) Gitignored mutation on already-completed baselined unit trips G4 on resume BEFORE opening lease or dispatching another unit
    {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "ignored"));
      writeFileSync(join(schedule[0]!.workspace_dir, ".gitignore"), "build-cache.tmp\n", "utf8");
      runGitFixture(schedule[0]!.workspace_dir, ["add", ".gitignore"]);
      runGitFixture(schedule[0]!.workspace_dir, ["-c", "gc.auto=0", "commit", "-q", "-m", "ignore"], { GIT_AUTHOR_DATE: "2026-12-10T01:00:00Z", GIT_COMMITTER_DATE: "2026-12-10T01:00:00Z" });
      const newDiff = sha256Hex(runGitFixture(schedule[0]!.workspace_dir, ["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]));
      const units2 = [{ ...cohort.units[0]!, diff_digest_sha256: newDiff }, ...cohort.units.slice(1)];
      const cohort2: CompilerCohortManifest = { ...cohort, units: units2, cohort_sha256: computeCohortSha256(units2) };
      const outDir = join(base, "out-ignored"), ledgerPath = join(base, "ignored.sqlite");
      const r1 = await runCompilerMatrixLive({
        programId: "h5-ignored", cohort: cohort2, schedule, outDir, ledgerPath, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {}, transport: okTransport,
      });
      expect(r1.cells.length).toBe(1);
      // Write a .gitignore-matched artifact (invisible to git status --porcelain, visible to snapshotWorkspaceState)
      writeFileSync(join(schedule[0]!.workspace_dir, "build-cache.tmp"), "mutated-cache\n", "utf8");
      let dispatches = 0;
      await expect(runCompilerMatrixLive({
        programId: "h5-ignored", cohort: cohort2, schedule, outDir, ledgerPath, resume: true, cellFilter: ["neon-4::bare::u-large-1"], env: {},
        transport: async () => { dispatches++; throw new Error("must not dispatch"); },
      })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
      expect(dispatches).toBe(0);
    }

    // 5) Git-layer mutation (unreachable blob from git add + reset) on baselined unit with open crashed lease: closes lease AND trips G4
    {
      const { cohort, schedule } = buildSyntheticFixture(join(base, "gitlayer"));
      const outDir = join(base, "out-gitlayer"), ledgerPath = join(base, "gitlayer.sqlite");
      const r1 = await runCompilerMatrixLive({
        programId: "h5-gitlayer", cohort, schedule, outDir, ledgerPath, cellFilter: ["opus-5.5::bare::u-clean-1"], env: {}, transport: okTransport,
      });
      expect(r1.cells.length).toBe(1);
      // Open a synthetic crashed lease in both ledger and run-state.json
      const preL = ProgramBudgetLedger.open(ledgerPath);
      const stFile = join(outDir, "run-state.json");
      const rawSt = JSON.parse(readFileSync(stFile, "utf8")) as { approved_scope_hash: string; active_lease_id: string | null; active_lease_confirmed: boolean };
      try {
        preL.openLease({ program_id: "h5-gitlayer", lease_id: "lease-prior-crash", worker_id: "w1", approved_scope_hash: rawSt.approved_scope_hash, requested_micros: 100_000 });
      } finally { preL.close(); }
      rawSt.active_lease_id = "lease-prior-crash";
      rawSt.active_lease_confirmed = true;
      writeFileSync(stFile, JSON.stringify(rawSt), "utf8");
      // Create an unreachable blob inside baselined u-clean-1 (caught by fsck --unreachable)
      writeFileSync(join(schedule[0]!.workspace_dir, "dangling.txt"), "secret-dangling\n", "utf8");
      runGitFixture(schedule[0]!.workspace_dir, ["add", "dangling.txt"]);
      runGitFixture(schedule[0]!.workspace_dir, ["reset", "-q", "HEAD", "dangling.txt"]);
      rmSync(join(schedule[0]!.workspace_dir, "dangling.txt"), { force: true });

      await expect(runCompilerMatrixLive({
        programId: "h5-gitlayer", cohort, schedule, outDir, ledgerPath, resume: true, env: {},
        transport: async () => { throw new Error("must not dispatch"); },
      })).rejects.toThrow("E_G4_WORKSPACE_MUTATION");
      const postL = ProgramBudgetLedger.open(ledgerPath);
      try {
        const st = postL.getProgramBudgetStatus("h5-gitlayer");
        expect(st.status).toBe("stopped");
        expect(st.open_leases.length).toBe(0);
        expect(st.stopped_reasons.some((r) => r.includes("g4_violation"))).toBe(true);
      } finally { postL.close(); }
      const postState = JSON.parse(readFileSync(stFile, "utf8")) as { active_lease_id: string | null; g4_violations_observed: number };
      expect(postState.active_lease_id).toBeNull();
      expect(postState.g4_violations_observed).toBeGreaterThanOrEqual(1);
    }

    // 6) Coordinator mode resume on dirty baselined unit returns stop_code G4_VIOLATION with zero dispatches and no new lease
    {
      const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
      const { cohort, schedule } = buildSyntheticFixture(join(base, "coord"));
      const outDir = join(base, "out-coord"), srvLedger = ProgramBudgetLedger.open(join(base, "coord-srv.sqlite"), { now: fixedNow });
      const server = startProgramBudgetServer({ ledger: srvLedger, authToken: "w-tok", adminToken: "a-tok" });
      try {
        const validated = validateLiveRunConfig({ programId: "h5-coord", cohort, schedule, outDir, ledgerPath: join(base, "unused.sqlite"), env: {}, transport: okTransport });
        await ProgramBudgetRemoteClient.bootstrap({
          baseUrl: server.url, adminToken: "a-tok",
          auth: { program_id: "h5-coord", approved_scope_hash: validated.approved_scope_hash, ceiling_micros: STAGE0_V2_CEILING_MICROS, expires_at_utc: "2026-12-20T00:00:00.000Z", stop_conditions: ["ceiling_exhausted", "g4_violation"], owner_approval_ref: "h5-coord-test", auth_version: 1 },
        });
        const coord = { baseUrl: server.url, authToken: "w-tok", expectedAuthorityId: server.authority_id };
        const r1 = await runCompilerMatrixLive({
          programId: "h5-coord", cohort, schedule, outDir, coordinator: coord, cellFilter: ["opus-5.5::bare::u-clean-1"], now: fixedNow, env: {}, transport: okTransport,
        });
        expect(r1.cells.length).toBe(1);
        writeFileSync(join(schedule[0]!.workspace_dir, "coord-tamper.txt"), "mutated\n", "utf8");
        let dispatches = 0;
        const res = await runCompilerMatrixLive({
          programId: "h5-coord", cohort, schedule, outDir, coordinator: coord, resume: true, cellFilter: ["neon-4::bare::u-large-1"], now: fixedNow, env: {},
          transport: async () => { dispatches++; throw new Error("must not dispatch"); },
        });
        expect(dispatches).toBe(0);
        expect(res.stop_code).toBe("G4_VIOLATION");
        expect(res.g4_violation_operator_stop_required).toBe(true);
        expect(res.lease_id).toBeNull();
      } finally { server.stop(); srvLedger.close(); }
    }
  });
});

describe("8. failing-first Stage-0 v2 preflight hotfix regressions (neon-4 ZDR allowlist and final-turn tool omission)", () => {
  test("P0.1: neon-4 accepts pinned and un-dated OpenRouter ZDR alias while recording raw served_model_id and rejecting drifted/other-slot aliases", async () => {
    const base = makeTmp("cm-neon-alias-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");

    expect(LIVE_MODEL_ROUTES["neon-4"].accepted_served_model_ids).toEqual([
      PINNED_NEON_ZDR_MODEL_ID,
      "google/gemini-4-neon",
    ]);
    expect(LIVE_MODEL_ROUTES["opus-5.5"].accepted_served_model_ids).toBeUndefined();
    expect(LIVE_MODEL_ROUTES["particle-1"].accepted_served_model_ids).toBeUndefined();

    // Widening accepted_served_model_ids via opts.routes must fail closed on every slot
    const baseCfg = { programId: "alias-cfg", cohort, schedule, outDir: join(base, "out-cfg"), ledgerPath: join(base, "cfg.sqlite"), env: {}, transport: async () => { throw new Error("unused"); } };
    expect(() => validateLiveRunConfig({
      ...baseCfg,
      routes: { ...LIVE_MODEL_ROUTES, "neon-4": { ...LIVE_MODEL_ROUTES["neon-4"], accepted_served_model_ids: [PINNED_NEON_ZDR_MODEL_ID, "google/gemini-4-carbon"] } },
    })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({
      ...baseCfg,
      routes: { ...LIVE_MODEL_ROUTES, "opus-5.5": { ...LIVE_MODEL_ROUTES["opus-5.5"], accepted_served_model_ids: ["anthropic/claude-opus-5-5", "claude-opus-5-5"] } },
    })).toThrow("E_ROUTE_POLICY_VIOLATION");
    expect(() => validateLiveRunConfig({
      ...baseCfg,
      routes: { ...LIVE_MODEL_ROUTES, "particle-1": { ...LIVE_MODEL_ROUTES["particle-1"], accepted_served_model_ids: ["particle-ai/particle-1", "particle-1"] } },
    })).toThrow("E_ROUTE_POLICY_VIOLATION");

    // 1) neon-4 returning "google/gemini-4-neon" on preflight + cell turn passes cleanly and records raw served_model_id verbatim
    for (const neonServed of ["google/gemini-4-neon", PINNED_NEON_ZDR_MODEL_ID]) {
      const slug = neonServed.replace(/[^a-z0-9]/gi, "_");
      const res = await runCompilerMatrixLive({
        programId: "neon-ok-" + slug, cohort, schedule, outDir: join(base, "out-" + slug), ledgerPath: join(base, slug + ".sqlite"),
        cellFilter: ["neon-4::bare::u-large-1"], now: fixedNow, env: {},
        transport: async (req) => {
          const served = req.route.slot === "neon-4" ? neonServed : req.route.pinned_model_id;
          if (req.is_preflight) return { served_model_id: served, usage: makeUsage(req.route, 20, 5) };
          return { served_model_id: served, usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Inspected all diff lines cleanly on neon-4 ZDR.", blockers: [] } };
        },
      });
      expect(res.cells.length).toBe(1);
      expect(res.cells[0]!.completed).toBe(true);
      expect(res.cells[0]!.served_model_drift).toBe(false);
      expect(res.cells[0]!.pinned_model_id).toBe(PINNED_NEON_ZDR_MODEL_ID);
      expect(res.cells[0]!.served_model_id).toBe(neonServed);
      expect(res.stage0_receipt!.gates.served_model_drift).toBe(0);
    }

    // 2) Real liveHttpTransport returning OpenRouter data.model="google/gemini-4-neon" passes without drift and keeps raw served_model_id
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.includes("api.anthropic.com")) {
        return new Response(JSON.stringify({ id: "ant_pf", model: "claude-opus-5-5", usage: { input_tokens: 20, output_tokens: 5 }, content: [{ type: "text", text: "OK" }] }), { status: 200 });
      }
      const isNeon = body.model === PINNED_NEON_ZDR_MODEL_ID;
      const respModel = isNeon ? "google/gemini-4-neon" : body.model;
      const content = !body.tools ? "OK" : JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Verified diff cleanly via OpenRouter ZDR transport.", blockers: [] });
      return new Response(JSON.stringify({ id: "or_alias_1", model: respModel, usage: { prompt_tokens: 40, completion_tokens: 15, cost: 0.0004 }, choices: [{ message: { role: "assistant", content } }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const httpRes = await runCompilerMatrixLive({
        programId: "neon-http-alias", cohort, schedule, outDir: join(base, "out-http"), ledgerPath: join(base, "http.sqlite"),
        armPrompts: makePinnedArmPrompts(), cellFilter: ["neon-4::bare::u-large-1"], now: fixedNow,
        env: { ANTHROPIC_API_KEY: "stub-ant", OPENROUTER_API_KEY: "stub-or" },
      });
      expect(httpRes.cells[0]!.completed).toBe(true);
      expect(httpRes.cells[0]!.served_model_drift).toBe(false);
      expect(httpRes.cells[0]!.served_model_id).toBe("google/gemini-4-neon");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3) Unexpected neon-4 models (and empty string) + opus-5.5 / particle-1 aliases still fail closed as E_SERVED_MODEL_DRIFT
    const badCases: Array<{ slot: "neon-4" | "opus-5.5" | "particle-1"; badModel: string }> = [
      { slot: "neon-4", badModel: "google/gemini-4-carbon" },
      { slot: "neon-4", badModel: "google/gemini-4-neon-20260901" },
      { slot: "neon-4", badModel: "google/gemini-3.8-flash" },
      { slot: "neon-4", badModel: "google/gemini-4-neon-preview" },
      { slot: "neon-4", badModel: "" },
      { slot: "opus-5.5", badModel: "claude-opus-5-5" },
      { slot: "opus-5.5", badModel: "anthropic/claude-opus-5-5-20260101" },
      { slot: "particle-1", badModel: "particle-1" },
      { slot: "particle-1", badModel: "particle-ai/particle-1-20261118" },
    ];
    for (let i = 0; i < badCases.length; i++) {
      const c = badCases[i]!;
      await expect(runCompilerMatrixLive({
        programId: "pf-bad-" + i, cohort, schedule, outDir: join(base, "out-pfbad-" + i), ledgerPath: join(base, "pfbad-" + i + ".sqlite"),
        now: fixedNow, env: {},
        transport: async (req) => ({ served_model_id: req.route.slot === c.slot ? c.badModel : req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }),
      })).rejects.toThrow("E_SERVED_MODEL_DRIFT");
    }

    // Cell-turn drift on neon-4 (e.g. old snapshot google/gemini-4-neon-20260901) marks served_model_drift=true and fails completion
    const cellDrift = await runCompilerMatrixLive({
      programId: "neon-cell-drift", cohort, schedule, outDir: join(base, "out-ncd"), ledgerPath: join(base, "ncd.sqlite"),
      cellFilter: ["neon-4::bare::u-large-1"], now: fixedNow, env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.slot === "neon-4" ? "google/gemini-4-neon" : req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
        : { served_model_id: "google/gemini-4-neon-20260901", usage: makeUsage(req.route, 100, 20), final_review: { declared_verdict: "clean", counterevidence_summary: "Drifted snapshot should not complete.", blockers: [] } },
    });
    expect(cellDrift.cells[0]!.completed).toBe(false);
    expect(cellDrift.cells[0]!.served_model_drift).toBe(true);
    expect(cellDrift.cells[0]!.served_model_id).toBe("google/gemini-4-neon-20260901");
    expect(cellDrift.stage0_receipt!.gates.served_model_drift).toBe(1);
  });

  test("P1: final turn (t === max_turns) disables tool calls via tool_choice none while retaining tool schemas across liveHttpTransport on Anthropic and OpenRouter", async () => {
    const base = makeTmp("cm-final-turn-");
    const { cohort, schedule } = buildSyntheticFixture(base);
    const fixedNow = () => new Date("2026-12-15T04:00:00.000Z");
    const maxTurns = STANDARD_READONLY_TOOL_POLICY.max_turns;
    const seenByProvider: Record<string, Array<Record<string, unknown>>> = { anthropic: [], openrouter: [] };
    const origFetch = globalThis.fetch;

    // Exercise real liveHttpTransport enforcing provider schema contract: tool history requires tools present, final turn uses tool_choice none
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const isAnt = url.includes("api.anthropic.com");
      const msgs = body.messages as Array<{ role: string; content: unknown; tool_calls?: unknown }>;
      if (!body.tools) {
        // Preflight only (single user message, no prior tool history)
        const hasToolHistory = msgs.some((m) => m.role === "tool" || Boolean(m.tool_calls) || (Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((b) => b.type === "tool_use" || b.type === "tool_result")));
        if (hasToolHistory) return new Response(JSON.stringify({ error: { message: "tool history requires tools definitions" } }), { status: 400 });
        if (isAnt) return new Response(JSON.stringify({ id: "pf_ant", model: "claude-opus-5-5", usage: { input_tokens: 20, output_tokens: 5 }, content: [{ type: "text", text: "OK" }] }), { status: 200 });
        return new Response(JSON.stringify({ id: "pf_or", model: body.model === PINNED_NEON_ZDR_MODEL_ID ? "google/gemini-4-neon" : body.model, usage: { prompt_tokens: 20, completion_tokens: 5, cost: 0.0001 }, choices: [{ message: { role: "assistant", content: "OK" } }] }), { status: 200 });
      }
      seenByProvider[isAnt ? "anthropic" : "openrouter"]!.push(structuredClone(body));
      const toolsDisabled = isAnt
        ? (body.tool_choice as { type?: string } | undefined)?.type === "none"
        : body.tool_choice === "none";
      if (!toolsDisabled) {
        const turnNum = seenByProvider[isAnt ? "anthropic" : "openrouter"]!.length;
        if (isAnt) {
          return new Response(JSON.stringify({ id: "ant_t" + turnNum, model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: "tool_use", id: "tu_" + turnNum, name: "glob", input: {} }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "or_t" + turnNum, model: "google/gemini-4-neon", usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0005 }, choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "tc_" + turnNum, type: "function", function: { name: "glob", arguments: "{}" } }] } }] }), { status: 200 });
      }
      const reviewJson = JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Emitted final JSON cleanly on final turn with tool_choice none.", blockers: [] });
      if (isAnt) return new Response(JSON.stringify({ id: "ant_final", model: "claude-opus-5-5", usage: { input_tokens: 150, output_tokens: 40 }, content: [{ type: "text", text: reviewJson }] }), { status: 200 });
      return new Response(JSON.stringify({ id: "or_final", model: "google/gemini-4-neon", usage: { prompt_tokens: 150, completion_tokens: 40, cost: 0.0008 }, choices: [{ message: { role: "assistant", content: reviewJson } }] }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await runCompilerMatrixLive({
        programId: "final-turn-guard", cohort, schedule, outDir: join(base, "out-ft"), ledgerPath: join(base, "ft.sqlite"),
        armPrompts: makePinnedArmPrompts(), cellFilter: ["opus-5.5::bare::u-clean-1", "neon-4::bare::u-large-1"], now: fixedNow,
        env: { ANTHROPIC_API_KEY: "stub-ant", OPENROUTER_API_KEY: "stub-or" },
      });
      expect(res.cells.length).toBe(2);
      expect(res.budget_status.unknown_micros).toBe(0);
      for (const cell of res.cells) {
        expect(cell.completed).toBe(true);
        expect(cell.abstention_reason).toBeNull();
        expect(cell.turns_executed).toBe(maxTurns);
        expect(cell.tool_calls_executed).toBe(maxTurns - 1);
        expect([...cell.tools_exposed].sort()).toEqual([...STANDARD_READONLY_TOOL_POLICY.allowed_tools].sort());
        const reqs = seenByProvider[cell.model_slot === "opus-5.5" ? "anthropic" : "openrouter"]!;
        expect(reqs.length).toBe(maxTurns);
        for (let i = 0; i < maxTurns - 1; i++) {
          expect((reqs[i]!.tools as unknown[]).length).toBe(STANDARD_READONLY_TOOL_POLICY.allowed_tools.length);
          expect(reqs[i]!.tool_choice).toBeUndefined();
        }
        const lastBody = reqs[maxTurns - 1]!;
        expect((lastBody.tools as unknown[]).length).toBe(STANDARD_READONLY_TOOL_POLICY.allowed_tools.length);
        const msgs = lastBody.messages as Array<{ role: string; content: unknown }>;
        const lastMsg = msgs[msgs.length - 1]!;
        expect(lastMsg.role).toBe("user");
        if (cell.model_slot === "opus-5.5") {
          expect(lastBody.tool_choice).toEqual({ type: "none" });
          for (let i = 1; i < msgs.length; i++) expect(msgs[i]!.role).not.toBe(msgs[i - 1]!.role);
          expect(Array.isArray(lastMsg.content)).toBe(true);
          const blocks = lastMsg.content as Array<{ type: string; text?: string }>;
          expect(blocks[blocks.length - 1]).toEqual({ type: "text", text: "Final turn reached: do not call tools; return your final review JSON now." });
        } else {
          expect(lastBody.tool_choice).toBe("none");
          expect(msgs[msgs.length - 2]!.role).toBe("tool");
          expect(lastMsg.content).toBe("Final turn reached: do not call tools; return your final review JSON now.");
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    // Rogue model still returning a tool_call on final turn is denied fail-closed (E_TOOL_POLICY, 0 tool execution on final turn)
    const rogueRes = await runCompilerMatrixLive({
      programId: "final-turn-rogue", cohort, schedule, outDir: join(base, "out-ft-rogue"), ledgerPath: join(base, "ft-rogue.sqlite"),
      cellFilter: ["neon-4::bare::u-large-1"], now: fixedNow, env: {},
      transport: async (req) => req.is_preflight
        ? { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 20, 5) }
        : { served_model_id: req.route.pinned_model_id, usage: makeUsage(req.route, 100, 20), tool_calls: [{ id: "rogue_" + req.turn, name: "glob", arguments: {} }] },
    });
    const rogueCell = rogueRes.cells[0]!;
    expect(rogueCell.completed).toBe(false);
    expect(rogueCell.abstention_reason).toBe("incomplete");
    expect(rogueCell.tool_calls_executed).toBe(maxTurns - 1);
    expect(rogueCell.policy_violations).toBe(1);
    expect(rogueCell.tool_audit.some((a) => a.turn === maxTurns && !a.allowed && a.policy_code === "E_TOOL_POLICY")).toBe(true);
  });
});


