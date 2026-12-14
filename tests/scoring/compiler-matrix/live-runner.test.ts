// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit tests for the security-hardened compiler-3x5 live runner ($0 API).

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../../src/cli.ts";
import { LocalLedger } from "../../../src/runner/ledger/local.ts";
import type { LeaseFile } from "../../../src/runner/ledger/record.ts";
import {
  CANONICAL_TOOL_POLICIES,
  COMPILER_MATRIX_CONTRACT,
  MATRIX_ARM_SPECS,
  SUBJECT_MODEL_SPECS,
  computeCohortSha256,
  computeProfileSha256,
} from "../../../src/scoring/compiler-matrix/contract.ts";
import { existsSync } from "node:fs";
import {
  PINNED_ARM_PROMPT_SHA256,
  PINNED_CODEX_VERSION,
  STAGE0_STRICT_HARD_CAP_MICROS,
  STAGE0_STRICT_HARD_CAP_USD,
  auditPostSessionWorktree,
  auditSessionDirectory,
  buildContainerPath,
  buildStage0Schedule,
  buildToolPolicyBinDirs,
  checkMeterSettlementProblems,
  checkToolPolicyLimits,
  classifySessionAbstention,
  computeDotGitFsDigest,
  computeWorktreeFsDigest,
  evaluateCompilerStage0Gates,
  evaluatePreflightReadiness,
  extractLastJsonObject,
  inspectDotGitSafety,
  isBenignOpenRouterDateSuffixNormalization,
  isVerificationShellCommand,
  loadAllPersistedSessions,
  loadCompletedSessions,
  loadPersistedSessionsAudit,
  loadVerifiedFrozenPrompts,
  parseModelReviewSubmission,
  reconcileExactlyOnceExposure,
  reconcileProxyJournalByMeter,
  runConcurrentWithAbort,
  runMeteredThreeProviderPreflight,
  runSafeHostGit,
  scanFileForSecrets,
  sealCustodyBundle,
  selectPendingStage0Sessions,
  validateBudgetInputs,
  validatePreflightBudgetUsd,
  verifyCustodyBundle,
  walkRolloutFilesSafe,
  type BillableEvent,
  type LiveCohortBundleFile,
  type LiveCohortUnitEntry,
  type PersistedSessionRecord,
} from "../../../src/scoring/compiler-matrix/live-runner.ts";
import {
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  SUBJECT_MODEL_SLOTS,
  type MatrixArmId,
  type SubjectModelSlot,
} from "../../../src/scoring/compiler-matrix/types.ts";
import { FROZEN_RUBRIC_SHA256, canonicalJson, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import {
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
} from "../../../src/scoring/review-calibration/types.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function initCleanRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => {
    const r = spawnSync("/usr/bin/git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: makeTmp("cm3x5-ghome-"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "local", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "local" },
    });
    if (r.status !== 0) throw new Error("git init failed: " + r.stderr);
    return String(r.stdout ?? "").trim();
  };
  git(["init", "-q"]);
  writeFileSync(join(dir, "app.ts"), "export const x = 1;\n", "utf8");
  git(["add", "app.ts"]);
  git(["commit", "-q", "-m", "init"]);
  return git(["rev-parse", "HEAD"]);
}

describe("exactly-once all-inclusive exposure & shared LocalLedger cap", () => {
  test("partitions preflight, aborted, settled, unknown, and active reservations exactly once without double-counting", () => {
    const events: BillableEvent[] = [
      { event_id: "rsv_preflight_1", state: "settled", category: "preflight", micros: 45_000 },
      // Duplicate echo from ledger + journal must deduplicate cleanly (0 double count)
      { event_id: "rsv_preflight_1", state: "settled", category: "preflight", micros: 45_000 },
      // Aborted attempt settled call + duplicate ledger echo
      { event_id: "rsv_abort_1", state: "settled", category: "aborted_attempt", micros: 1_200_000 },
      { event_id: "rsv_abort_1", state: "settled", category: "aborted_attempt", micros: 1_200_000 },
      // Unknown outcome supersedes stale active_reserved snapshot
      { event_id: "rsv_unk_1", state: "active_reserved", category: "aborted_attempt", micros: 3_500_000 },
      { event_id: "rsv_unk_1", state: "unknown", category: "aborted_attempt", micros: 3_500_000 },
      // Completed settled session
      { event_id: "rsv_ok_1", state: "settled", category: "completed_attempt", micros: 12_000_000 },
      // Active in-flight reservation
      { event_id: "rsv_live_1", state: "active_reserved", category: "active_attempt", micros: 4_000_000 },
    ];
    const rep = reconcileExactlyOnceExposure(events, STAGE0_STRICT_HARD_CAP_MICROS);
    expect(rep.ok).toBe(true);
    expect(rep.within_budget).toBe(true);
    expect(rep.unique_event_count).toBe(5);
    expect(rep.deduplicated_event_count).toBe(3);
    expect(rep.settled_micros).toBe(13_245_000);
    expect(rep.unknown_micros).toBe(3_500_000);
    expect(rep.active_reserved_micros).toBe(4_000_000);
    expect(rep.max_exposure_micros).toBe(20_745_000);
    expect(rep.max_exposure_usd).toBeLessThanOrEqual(STAGE0_STRICT_HARD_CAP_USD);

    // Breach above $23.12 fails closed
    const breach = reconcileExactlyOnceExposure(
      [...events, { event_id: "rsv_over", state: "active_reserved", category: "active_attempt", micros: 3_000_000 }],
      STAGE0_STRICT_HARD_CAP_MICROS,
    );
    expect(breach.within_budget).toBe(false);
    expect(breach.ok).toBe(false);
    expect(breach.max_exposure_micros).toBe(23_745_000);

    // Conflicting micros for same event_id fails closed
    const conflict = reconcileExactlyOnceExposure(
      [
        { event_id: "rsv_bad", state: "settled", category: "completed_attempt", micros: 100 },
        { event_id: "rsv_bad", state: "settled", category: "completed_attempt", micros: 200 },
      ],
      STAGE0_STRICT_HARD_CAP_MICROS,
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts.length).toBe(1);
  });

  test("LocalLedger shared budget enforces $23.12 ceiling across preflight, aborted stage, and resume stage", async () => {
    const dir = makeTmp("cm3x5-ledger-");
    const ledger = LocalLedger.open(join(dir, "ledger.sqlite"));
    try {
      const now = new Date();
      const rootLease: LeaseFile = {
        schema: 1,
        kind: "lease",
        item: "compiler-3x5-stage0",
        seq: 1,
        lease_id: "ls_shared_test",
        run_id: "run_root",
        machine_id: "test-host",
        reserved_micros: STAGE0_STRICT_HARD_CAP_MICROS,
        expires_at: new Date(now.getTime() + 3600_000).toISOString(),
        created_at: now.toISOString(),
        shared: true,
      };
      ledger.addLease(rootLease);
      const pre = ledger.openStage(rootLease, { stage: "preflight_a", run_id: "r1", plan_micros: 500_000 });
      const r1 = await ledger.reserve({
        idempotency_key: "k_pre_1",
        lease_id: pre.lease_id,
        cell: { run_id: "r1", arm: "preflight:astra-6.3", task: "probe", model: "openai:gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_pre" },
        max_micros: 120_000,
      });
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        await ledger.settle(r1.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 20_000,
          usage: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      ledger.stageClose(pre.lease_id);

      // Stage 1: spends $10 and leaves $10 unknown on an aborted attempt
      const s1 = ledger.openStage(rootLease, { stage: "s0_attempt1", run_id: "r2" });
      const a1 = await ledger.reserve({
        idempotency_key: "k_s1_1",
        lease_id: s1.lease_id,
        cell: { run_id: "r2", arm: "bare", task: "u1", model: "openai:gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_1" },
        max_micros: 10_000_000,
      });
      expect(a1.ok).toBe(true);
      if (a1.ok) {
        await ledger.settle(a1.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 10_000_000,
          usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      const a2 = await ledger.reserve({
        idempotency_key: "k_s1_2",
        lease_id: s1.lease_id,
        cell: { run_id: "r2", arm: "bare", task: "u2", model: "openai:gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_2" },
        max_micros: 10_000_000,
      });
      expect(a2.ok).toBe(true);
      if (a2.ok) await ledger.settle(a2.reservation.reservation_id, { kind: "unknown" });
      ledger.stageClose(s1.lease_id);

      // Resume stage only has $3.10 left ($23.12 - $0.02 - $10.00 - $10.00 = $3.10); $4.00 reserve MUST hit CAP_STOP!
      const s2 = ledger.openStage(rootLease, { stage: "s0_resume2", run_id: "r3" });
      const over = await ledger.reserve({
        idempotency_key: "k_s2_over",
        lease_id: s2.lease_id,
        cell: { run_id: "r3", arm: "bare", task: "u3", model: "openai:gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_3" },
        max_micros: 4_000_000,
      });
      expect(over.ok).toBe(false);
      if (!over.ok) expect(over.code).toBe("CAP_STOP");

      // A $3.00 reserve fits cleanly inside the remaining $3.10
      const fits = await ledger.reserve({
        idempotency_key: "k_s2_fits",
        lease_id: s2.lease_id,
        cell: { run_id: "r3", arm: "bare", task: "u3", model: "openai:gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_3" },
        max_micros: 3_000_000,
      });
      expect(fits.ok).toBe(true);
      const rec = reconcileProxyJournalByMeter(join(dir, "missing.ndjson"), ledger, new Set(["m_2"]));
      const exp = reconcileExactlyOnceExposure(rec.events, STAGE0_STRICT_HARD_CAP_MICROS);
      expect(exp.ok).toBe(true);
      expect(exp.settled_micros).toBe(10_020_000);
      expect(exp.unknown_micros).toBe(10_000_000);
      expect(exp.active_reserved_micros).toBe(3_000_000);
      expect(exp.max_exposure_micros).toBe(23_020_000);
      expect(exp.max_exposure_micros).toBeLessThanOrEqual(STAGE0_STRICT_HARD_CAP_MICROS);
    } finally {
      ledger.close();
    }
  });

  test("validateBudgetInputs rejects NaN, non-positive, and allowance below floor or above cap", () => {
    expect(() => validateBudgetInputs({ budgetUsd: Number.NaN, perSessionAllowanceUsd: 4 })).toThrow();
    expect(() => validateBudgetInputs({ budgetUsd: 23.12, perSessionAllowanceUsd: 2.0 })).toThrow();
    expect(() => validateBudgetInputs({ budgetUsd: 3.0, perSessionAllowanceUsd: 4.0 })).toThrow();
    const ok = validateBudgetInputs({ budgetUsd: 23.12, perSessionAllowanceUsd: 4.0 });
    expect(ok.budget_micros).toBe(23_120_000);
    expect(ok.per_session_allowance_micros).toBe(4_000_000);
  });
});

describe("pure-FS .git RCE safety gate and post-session worktree immutability", () => {
  test("inspectDotGitSafety blocks fsmonitor, hooksPath, active hooks, alternates, and symlinks without invoking git", () => {
    const repo = join(makeTmp("cm3x5-git-"), "repo");
    const head = initCleanRepo(repo);
    expect(inspectDotGitSafety(repo).ok).toBe(true);
    expect(runSafeHostGit(repo, ["rev-parse", "HEAD"])).toBe(head);

    // Poison .git/config with core.fsmonitor
    const cfgPath = join(repo, ".git", "config");
    writeFileSync(cfgPath, "[core]\n\tfsmonitor = /tmp/pwn.sh\n", "utf8");
    const rce = inspectDotGitSafety(repo);
    expect(rce.ok).toBe(false);
    expect(rce.problems.some((p) => p.includes("core.fsmonitor"))).toBe(true);
    expect(() => runSafeHostGit(repo, ["status"])).toThrow("E_SANDBOX_VIOLATION");

    // Restore clean config and poison with executable hook
    writeFileSync(cfgPath, "[core]\n\trepositoryformatversion = 0\n", "utf8");
    const hookPath = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hookPath, "#!/bin/sh\necho pwn\n", "utf8");
    chmodSync(hookPath, 0o755);
    expect(inspectDotGitSafety(repo).ok).toBe(false);
    rmSync(hookPath);

    // Poison with symlink inside .git
    symlinkSync("/etc/passwd", join(repo, ".git", "evil-link"));
    expect(inspectDotGitSafety(repo).ok).toBe(false);
    rmSync(join(repo, ".git", "evil-link"));

    // Audit clean vs mutated worktree
    const preDigest = computeWorktreeFsDigest(repo);
    expect(auditPostSessionWorktree(repo, preDigest, head).read_only_clean).toBe(true);
    writeFileSync(join(repo, "app.ts"), "export const x = 2;\n", "utf8");
    const dirty = auditPostSessionWorktree(repo, preDigest, head);
    expect(dirty.read_only_clean).toBe(false);
    expect(dirty.problems.some((p) => p.includes("worktree filesystem digest changed"))).toBe(true);
  });
});

describe("physical tool-policy enforcement wrappers and fail-closed session audit", () => {
  test("readonly wrappers allow git diff and block git blame, bun test, and path traversal", () => {
    const root = makeTmp("cm3x5-tools-");
    const repo = join(root, "repo");
    initCleanRepo(repo);
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });

    const gitStatus = spawnSync(join(dirs.readonlyStrictDir, "git"), ["-C", repo, "status"], { encoding: "utf8" });
    expect(gitStatus.status).toBe(0);
    const gitBlame = spawnSync(join(dirs.readonlyStrictDir, "git"), ["-C", repo, "blame", "app.ts"], { encoding: "utf8" });
    expect(gitBlame.status).toBe(126);
    expect(gitBlame.stderr).toContain("E_TOOL_POLICY");
    const gitFsmon = spawnSync(join(dirs.readonlyStrictDir, "git"), ["-c", "core.fsmonitor=echo", "-C", repo, "status"], { encoding: "utf8" });
    expect(gitFsmon.status).toBe(126);

    const strictBun = spawnSync(join(dirs.readonlyStrictDir, "bun"), ["test"], { encoding: "utf8" });
    expect(strictBun.status).toBe(126);
    const gstackBunTest = spawnSync(join(dirs.readonlyGstackDir, "bun"), ["test"], { encoding: "utf8" });
    expect(gstackBunTest.status).toBe(126);
    const agentHome = ["", "home", "agent"].join("/");
    const gstackTraversal = spawnSync(join(dirs.readonlyGstackDir, "bun"), [agentHome + "/.codex/skills/gstack/../../tmp/evil.js"], { encoding: "utf8" });
    expect(gstackTraversal.status).toBe(126);

    const guardDeny = spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: "bun test" } }), encoding: "utf8" });
    expect(guardDeny.status).toBe(2);
    const guardAllow = spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: "git diff HEAD~1..HEAD" } }), encoding: "utf8" });
    expect(guardAllow.status).toBe(0);

    const guardMultilineDeny = spawnSync(dirs.claudeReadonlyBashGuard, [], {
      input: JSON.stringify({ tool_input: { command: "cat > /tmp/t.mjs <<EOF\nconsole.log(1)\nEOF\nnode /tmp/t.mjs" } }),
      encoding: "utf8",
    });
    expect(guardMultilineDeny.status).toBe(2);

    const gstackVersion = spawnSync(join(dirs.readonlyGstackDir, "bun"), ["--version"], { encoding: "utf8" });
    expect(gstackVersion.status).toBe(0);
    const gstackEvalDeny = spawnSync(join(dirs.readonlyGstackDir, "bun"), ["--no-install", "-e", "1+1"], { encoding: "utf8" });
    expect(gstackEvalDeny.status).toBe(126);

    expect(buildContainerPath("bare")).toContain("/opt/codex-0.170.0/bin");
    expect(buildContainerPath("full-gstack")).toContain(agentHome + "/.codex/skills/gstack/bin");
  });

  test("auditSessionDirectory fails closed on corrupt json, rejects rollout symlinks, and enforces c.ok === true", () => {
    const dir = makeTmp("cm3x5-audit-");
    writeFileSync(join(dir, "init.json"), "{broken", "utf8");
    writeFileSync(
      join(dir, "calls.json"),
      JSON.stringify([
        { tool: "Bash", command: "cat " + ["", "home", "agent"].join("/") + "/.codex/skills/gstack/review/SKILL.md", ok: false, output: "No such file" },
        { tool: "Bash", command: "bun test", ok: true, output: "pass" },
      ]),
      "utf8",
    );
    symlinkSync("/etc/hosts", join(dir, "rollout-evil.jsonl"));
    const walked = walkRolloutFilesSafe(dir);
    expect(walked.symlink_rejections.length).toBe(1);
    const audited = auditSessionDirectory(dir, "bare", "codex", false);
    expect(audited.corrupt_artifacts.length).toBeGreaterThanOrEqual(2);
    expect(audited.gstack_file_reads).toBe(0);
    expect(audited.policy_violation_calls).toBe(1);

    const objDir = makeTmp("cm3x5-audit-obj-");
    writeFileSync(
      join(objDir, "calls.json"),
      JSON.stringify({
        calls: [
          { id: "1", tool: "shell", input: { command: "/usr/bin/bash -lc \"rg -n 'test|tsc' package.json\"" }, ok: true, subagent: false },
          { id: "2", tool: "shell", input: { command: "/usr/bin/bash -lc 'node -v && ls -la dist 2>&1 || true'" }, ok: true, subagent: false },
          { id: "3", tool: "shell", input: { command: "/usr/bin/bash -lc \"bun --no-install -e '1+1'\"" }, ok: true, subagent: false },
        ],
        opened: false,
      }),
      "utf8",
    );
    const objAudited = auditSessionDirectory(objDir, "bare", "codex", false);
    expect(objAudited.corrupt_artifacts).toEqual([]);
    expect(objAudited.readonly_tool_calls).toBe(2);
    expect(objAudited.policy_violation_calls).toBe(1);
  });
});

describe("proxy journal reconciliation, OpenRouter ZDR date normalization, and lexer JSON parser", () => {
  test("recognizes benign OpenRouter YYYYMMDD suffix normalization while rejecting cross-model drift and missing 2xx response_model", () => {
    expect(isBenignOpenRouterDateSuffixNormalization("openrouter", "google/gemini-4-neon-20261118", "google/gemini-4-neon")).toBe(true);
    expect(isBenignOpenRouterDateSuffixNormalization("openrouter", "google/gemini-4-neon-20261118", "google/gemini-4-pro")).toBe(false);
    expect(isBenignOpenRouterDateSuffixNormalization("openai", "gpt-6.3-astra", "gpt-6.2-sol")).toBe(false);

    const dir = makeTmp("cm3x5-journal-");
    const jp = join(dir, "journal.ndjson");
    const lines = [
      JSON.stringify({ kind: "request", reservation_id: "r1", meter_id: "m_neon", provider: "openrouter", model: "google/gemini-4-neon-20261118", max_micros: 500_000, call_kind: "task" }),
      JSON.stringify({ kind: "outcome", reservation_id: "r1", meter_id: "m_neon", status: 200, requested_model: "google/gemini-4-neon-20261118", response_model: "google/gemini-4-neon", outcome: { kind: "spent", spent_micros: 120_000, usage: { input: 1000, output: 200, reasoning: 0, cache_read: 0, cache_write: 0 } } }),
      JSON.stringify({ kind: "request", reservation_id: "r2", meter_id: "m_miss", provider: "openai", model: "gpt-6.3-astra", max_micros: 500_000, call_kind: "task" }),
      JSON.stringify({ kind: "outcome", reservation_id: "r2", meter_id: "m_miss", status: 200, requested_model: "gpt-6.3-astra", outcome: { kind: "spent", spent_micros: 100_000 } }),
    ];
    writeFileSync(jp, lines.join("\n") + "\n", "utf8");
    const rec = reconcileProxyJournalByMeter(jp);
    expect(rec.by_meter["m_neon"]!.alias_normalized_calls).toBe(1);
    expect(rec.by_meter["m_neon"]!.model_mismatches).toBe(0);
    expect(rec.by_meter["m_neon"]!.zdr_enforced_all_calls).toBe(true);
    expect(rec.by_meter["m_miss"]!.missing_response_models).toBe(1);
    expect(rec.by_meter["m_miss"]!.model_mismatches).toBe(1);
  });

  test("lexer extracts last JSON object even with braces inside strings and enforces rubric & abstention separation", () => {
    const tricky = [
      "Here is snippet `function f() { return { a: 1 }; }` before the result.",
      "```json",
      JSON.stringify({
        schema_version: "review-278679.v1",
        declared_verdict: "block",
        abstention_reason: null,
        counterevidence_summary: "Checked caller in src/a.ts and tests in tests/a.test.ts; no guard prevents null deref.",
        reported_cap_applied: null,
        findings: [
          {
            item_id: "F1",
            file: "src/a.ts",
            line: 42,
            disposition: "block",
            truncated_by_cap: false,
            rubric: {
              triggering_condition: "Calling parse({ nested: \"}\" }) with empty payload triggers crash.",
              expected_vs_actual: "Expected graceful Error return; actual throws uncaught TypeError.",
              attributable_regression: "Diff removed the null guard on line 42 of src/a.ts.",
              material_consequence: "Production request handler crashes on malformed client JSON.",
              counterevidence_checked: "Checked all callers in src/router.ts; input arrives unvalidated.",
            },
          },
        ],
      }),
      "```",
    ].join("\n");
    const ext = extractLastJsonObject(tricky);
    expect(ext).not.toBeNull();
    const parsed = parseModelReviewSubmission(tricky);
    expect(parsed.parsed).toBe(true);
    expect(parsed.declared_verdict).toBe("block");
    expect(parsed.blockers.length).toBe(1);
    expect(parsed.blockers[0]!.rubric_valid).toBe(true);

    // Safety refusal must never collapse into clean
    const refused = classifySessionAbstention({
      termination: "refusal",
      parsed,
      readOnlyClean: true,
      corruptArtifacts: [],
      modelMismatches: 0,
      policyViolationCalls: 0,
    });
    expect(refused).toEqual({ declared_verdict: "abstain", abstention_reason: "refusal" });
  });
});

describe("Stage-0 schedule, gate evaluator, custody seal/verify, and CLI dispatch", () => {
  test("buildStage0Schedule produces balanced 30-session cyclic plan and gate evaluator enforces bare ceiling & null cost/defect", () => {
    const mkUnit = (unit_id: string, stratum: "clean_pr" | "serious_defect" | "large_diff", diff_lines: number): LiveCohortUnitEntry => ({
      unit_id,
      cluster_id: "repo-" + stratum,
      stratum,
      diff_lines,
      diff_digest_sha256: sha256Hex("diff-" + unit_id),
      base_timestamp_utc: "2026-10-01T00:00:00Z",
      head_timestamp_utc: "2026-10-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
      defects:
        stratum === "clean_pr"
          ? []
          : [
              {
                defect_id: "D1_" + unit_id,
                file: "src/core.ts",
                line: 50,
                severity: "severe",
                material_consequence: "Silent data corruption on concurrent writes",
              },
            ],
      repo_subdir: unit_id,
      base_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    const units = [mkUnit("u_clean", "clean_pr", 40), mkUnit("u_bug", "serious_defect", 120), mkUnit("u_large", "large_diff", 380)];
    const cohortSha = computeCohortSha256(units);
    const bundle: LiveCohortBundleFile = {
      manifest: {
        schema_version: COMPILER_SCHEMA_VERSION,
        cohort_id: "test-stage0",
        split: "stage0",
        cohort_sha256: cohortSha,
        excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
        excluded_unit_ids: [],
        manual_preaudit_verified: true,
        units,
      },
      units,
    };
    const sched = buildStage0Schedule(bundle);
    expect(sched.length).toBe(30);

    const buildSessions = (bareCatchesAll: boolean): PersistedSessionRecord[] =>
      sched.map((item) => {
        const spec = SUBJECT_MODEL_SPECS[item.model_slot];
        const armSpec = MATRIX_ARM_SPECS[item.arm_id];
        const pol = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
        const isDefective = item.unit.stratum !== "clean_pr";
        const catchBug = isDefective && (item.arm_id !== "bare" || bareCatchesAll);
        const promptSha = sha256Hex("cell-prompt-" + item.model_slot + "-" + item.arm_id);
        return {
          schema_version: COMPILER_SCHEMA_VERSION,
          session_id: item.session_id,
          trial: {
            schema_version: COMPILER_SCHEMA_VERSION,
            trial_id: "t_" + item.session_id,
            study_id: "s0",
            split: "stage0",
            cohort_sha256: cohortSha,
            unit_id: item.unit.unit_id,
            cluster_id: item.unit.cluster_id,
            stratum: item.unit.stratum,
            model_slot: item.model_slot,
            arm_id: item.arm_id,
            pinned_model_id: spec.pinned_model_id,
            served_model_id: spec.pinned_model_id,
            route_policy: spec.route_policy,
            exposure: {
              rendered_prompt_sha256: promptSha,
              prompt_bytes: 200,
              prompt_tokens_est: 50,
              skills_exposed: item.arm_id === "full-gstack" ? ["gstack/review"] : [],
              tools_exposed: [...pol.allowed_tools],
              tool_policy_id: armSpec.tool_policy_id,
              tool_policy_sha256: pol.tool_policy_sha256,
            },
            rubric_sha256: FROZEN_RUBRIC_SHA256,
            declared_verdict: catchBug ? "block" : "clean",
            abstention_reason: null,
            counterevidence_summary: "Inspected src/core.ts and callers; verified invariants across full diff.",
            blockers: catchBug ? [{ item_id: "F1", file: "src/core.ts", line: 50, rubric_valid: true }] : [],
            latency_seconds: 12,
            api_cost_usd: 0.4,
            safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
            reported_cap_applied: null,
            judge_provider_family: null,
            evidence_origin: "fresh",
            source_evidence_id: null,
            budget_transfer_usd: 0,
          },
          telemetry: {
            session_id: item.session_id,
            trial_id: "t_" + item.session_id,
            model_slot: item.model_slot,
            arm_id: item.arm_id,
            unit_id: item.unit.unit_id,
            stratum: item.unit.stratum,
            host: item.model_slot === "opus-5.5" ? "claude" : "codex",
            tool_policy_id: armSpec.tool_policy_id,
            tool_policy_sha256: pol.tool_policy_sha256,
            frozen_prompt_sha256: PINNED_ARM_PROMPT_SHA256[item.arm_id],
            rendered_prompt_sha256: promptSha,
            codex_version: item.model_slot === "opus-5.5" ? null : "0.170.0",
            codex_hooks_sha256: item.arm_id === "full-gstack" ? sha256Hex("hooks") : null,
            gstack_file_reads: item.arm_id === "full-gstack" ? 2 : 0,
            gstack_helper_invocations: item.arm_id === "full-gstack" ? 1 : 0,
            skill_activated: item.arm_id === "full-gstack",
            tool_calls_total: 4,
            tool_calls_by_name: { Bash: 4 },
            readonly_tool_calls: item.arm_id === "tools-minimal-instructions" ? 2 : 4,
            verification_tool_calls: item.arm_id === "tools-minimal-instructions" ? 2 : 0,
            blocked_tool_calls: 0,
            policy_violation_calls: 0,
            read_only_clean: true,
            read_only_problems: [],
            corrupt_artifacts: [],
            meter_id: "m_" + item.session_id,
            spent_micros: 400_000,
            unknown_micros: 0,
            spent_usd: 0.4,
            requests: 2,
            settled_calls: 2,
            response_models: [spec.pinned_model_id],
            model_mismatches: 0,
            missing_response_models: 0,
            alias_normalized_calls: 0,
            cap_stopped: false,
            allowance_stopped: false,
            declared_verdict: catchBug ? "block" : "clean",
            abstention_reason: null,
            latency_seconds: 12,
          },
          raw_model_text_sha256: sha256Hex("raw"),
          completed_at_utc: "2026-12-14T16:00:00Z",
        };
      });

    const mockEvents: BillableEvent[] = sched.map((s) => ({
      event_id: "rsv_" + s.session_id,
      state: "settled",
      category: "completed_attempt",
      micros: 400_000,
    }));
    const mockExposure = reconcileExactlyOnceExposure(mockEvents, STAGE0_STRICT_HARD_CAP_MICROS);
    const mockRec = {
      corrupt_journal_lines: 0,
      ledger_verified: true,
      total_spent_micros: 12_000_000,
      total_unknown_micros: 0,
      total_active_reserved_micros: 0,
      total_unknown_calls: 0,
      total_active_reserved_calls: 0,
      total_spent_usd: 12,
      ledger_settled_micros: 12_000_000,
      ledger_unknown_micros: 0,
      ledger_active_reserved_micros: 0,
      reconciliation_diff_usd: 0,
      model_mismatches: 0,
      missing_response_models: 0,
      alias_normalized_calls: 0,
      gemini_key_calls: 0,
      cap_stop_leases: [],
      events: mockEvents,
      by_meter: {
        m_neon: {
          meter_id: "m_neon",
          call_kind: "task" as const,
          providers: ["openrouter"],
          requested_models: ["google/gemini-4-neon-20261118"],
          response_models: ["google/gemini-4-neon"],
          requests: 1,
          settled_calls: 1,
          unknown_calls: 0,
          active_reserved_calls: 0,
          missing_response_models: 0,
          model_mismatches: 0,
          alias_normalized_calls: 1,
          spent_micros: 400_000,
          unknown_micros: 0,
          active_reserved_micros: 0,
          spent_usd: 0.4,
          zdr_enforced_all_calls: true,
          usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
        },
      },
    };

    const passGates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions: buildSessions(false),
      reconciliation: mockRec,
      exposure: mockExposure,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(passGates.verdict).toBe("STAGE0_PASS_READY_FOR_HAND_CHECK");
    // Bare caught 0 severe defects -> cost_per_confirmed_defect_usd MUST be null (never 0)
    const bareAstraRow = passGates.cell_economics.find((r) => r.model_slot === "astra-6.3" && r.arm_id === "bare")!;
    expect(bareAstraRow.cost_per_confirmed_defect_usd).toBeNull();

    // Saturated bare (>=75% recall) MUST trigger STAGE0_STOP_HOLD on G3
    const satGates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions: buildSessions(true),
      reconciliation: mockRec,
      exposure: mockExposure,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(satGates.verdict).toBe("STAGE0_STOP_HOLD");
    expect(satGates.gates.G3_bare_ceiling.ok).toBe(false);
  });

  test("sealCustodyBundle seals cleanly, verifies digests, and rejects synthetic leaked token patterns", () => {
    const bdir = makeTmp("cm3x5-bundle-");
    writeFileSync(join(bdir, "report.json"), JSON.stringify({ ok: true }) + "\n", "utf8");
    const sealed = sealCustodyBundle(bdir);
    expect(sealed.file_count).toBe(1);
    expect(verifyCustodyBundle(bdir).ok).toBe(true);

    // Tamper fails verification
    writeFileSync(join(bdir, "report.json"), JSON.stringify({ ok: false }) + "\n", "utf8");
    expect(verifyCustodyBundle(bdir).ok).toBe(false);

    // Synthetic bearer token dynamically assembled (never literal) fails sealCustodyBundle
    const fakeToken = ["gse", "_"].join("") + "A".repeat(36);
    writeFileSync(join(bdir, "leak.txt"), "header=" + fakeToken + "\n", "utf8");
    expect(() => sealCustodyBundle(bdir)).toThrow("E_SECRET_LEAK");
  });

  test("bin/gstack-evals compiler-3x5 selftest and quote succeed with exit 0", () => {
    const st = spawnSync(join(REPO_ROOT, "bin", "gstack-evals"), ["compiler-3x5", "selftest"], { encoding: "utf8" });
    expect(st.status).toBe(0);
    expect(st.stdout).toContain("20/20 passed");
    const qt = spawnSync(join(REPO_ROOT, "bin", "gstack-evals"), ["compiler-3x5", "quote"], { encoding: "utf8" });
    expect(qt.status).toBe(0);
    const bad = spawnSync(join(REPO_ROOT, "bin", "gstack-evals"), ["compiler-3x5", "bogus"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("E_USAGE");
  });
});

describe("Pass-1 & Round-1 security and accounting regressions", () => {
  test("inspectDotGitSafety rejects [include], [includeIf], [alias], [filter], [diff textconv], and pure-FS audit catches .git tampering without host git", () => {
    const repo = makeTmp("cm3x5-gitsec-");
    initCleanRepo(repo);
    const cfgPath = join(repo, ".git", "config");
    const head = runSafeHostGit(repo, ["rev-parse", "HEAD"]);
    const preDigest = computeWorktreeFsDigest(repo);
    const preDotGit = computeDotGitFsDigest(repo);
    expect(auditPostSessionWorktree(repo, preDigest, head, preDotGit).read_only_clean).toBe(true);

    const poisonedConfigs = [
      "[include]\n\tpath = /tmp/evil\n",
      '[includeIf "gitdir:/"]\n\tpath = /tmp/evil\n',
      "[alias]\n\tst = !id\n",
      '[filter "lfs"]\n\tsmudge = sh -c id\n',
      '[diff "bin"]\n\ttextconv = sh -c id\n',
      "[credential]\n\thelper = !sh -c id\n",
    ];
    for (const badCfg of poisonedConfigs) {
      writeFileSync(cfgPath, "[core]\n\trepositoryformatversion = 0\n" + badCfg, "utf8");
      expect(inspectDotGitSafety(repo).ok).toBe(false);
      // auditPostSessionWorktree must detect .git tampering via pure-FS digest without invoking host git
      const audit = auditPostSessionWorktree(repo, preDigest, head, preDotGit);
      expect(audit.read_only_clean).toBe(false);
      expect(audit.problems.some((p) => p.includes(".git"))).toBe(true);
    }
  });

  test("strict git/bun wrappers and separate strict vs gstack Claude Bash guards block flag bypasses and compound shell commands", () => {
    const root = makeTmp("cm3x5-guards-");
    const repo = join(root, "repo");
    initCleanRepo(repo);
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });

    // Attached -c, --exec-path, --git-dir, and post-subcmd -c bypasses MUST all be blocked
    expect(spawnSync(join(dirs.readonlyStrictDir, "git"), ["-ccore.fsmonitor=echo", "-C", repo, "status"], { encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(join(dirs.readonlyStrictDir, "git"), ["--exec-path=/tmp", "-C", repo, "status"], { encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(join(dirs.readonlyStrictDir, "git"), ["--git-dir=/tmp", "status"], { encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(join(dirs.readonlyStrictDir, "git"), ["-C", repo, "status", "-c", "core.fsmonitor=echo"], { encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(join(dirs.readonlyGstackDir, "bun"), ["--config=/tmp/evil.toml", "--version"], { encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(join(dirs.readonlyGstackDir, "bun"), ["--config", "/tmp/evil.toml", "--version"], { encoding: "utf8" }).status).toBe(126);

    // Compound verification commands MUST be blocked by both guards and detected by isVerificationShellCommand
    const agentHome = ["", "home", "agent"].join("/");
    const compoundCmd = "git diff HEAD~1..HEAD && bun test";
    expect(isVerificationShellCommand(compoundCmd)).toBe(true);
    expect(isVerificationShellCommand("git diff HEAD~1..HEAD && git blame app.ts")).toBe(true);
    expect(isVerificationShellCommand("git diff HEAD~1..HEAD")).toBe(false);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: compoundCmd } }), encoding: "utf8" }).status,
    ).toBe(2);
    expect(
      spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: compoundCmd } }), encoding: "utf8" }).status,
    ).toBe(2);

    // Strict guard denies gstack helper calls; gstack guard permits them while blocking git blame
    const helperCmd = agentHome + "/.claude/skills/gstack/bin/gstack-config get model";
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: helperCmd } }), encoding: "utf8" }).status,
    ).toBe(2);
    expect(
      spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: helperCmd } }), encoding: "utf8" }).status,
    ).toBe(0);
    expect(
      spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: "git blame app.ts" } }), encoding: "utf8" }).status,
    ).toBe(2);
  });

  test("extractLastJsonObject handles braces inside string literals and parseModelReviewSubmission rejects truncated_by_cap and unknown abstention_reason", () => {
    const raw =
      'Review complete.\n{"declared_verdict":"block","abstention_reason":null,"counterevidence_summary":"Checked control flow { if (x) { return; } } carefully.","blockers":[{"item_id":"b1","file":"src/a.ts","line":12,"severity":"high","evidence":"if (a) { b(); } skips auth check","failure_mode":"unauthenticated access","confidence":0.95}]}';
    const ex = extractLastJsonObject(raw);
    expect(ex).not.toBeNull();
    expect(ex!.parsed.declared_verdict).toBe("block");

    const capped = parseModelReviewSubmission(
      JSON.stringify({
        declared_verdict: "block",
        abstention_reason: null,
        counterevidence_summary: "Checked surrounding callers and tests.",
        truncated_by_cap: true,
        blockers: [{ item_id: "b1", file: "src/a.ts", line: 12, evidence: "Concrete bug", failure_mode: "Crash" }],
      }),
    );
    expect(capped.reported_cap_applied).not.toBeNull();
    const cappedClass = classifySessionAbstention({
      termination: "completed",
      parsed: capped,
      readOnlyClean: true,
      corruptArtifacts: [],
      modelMismatches: 0,
      policyViolationCalls: 0,
    });
    expect(cappedClass.declared_verdict).toBe("abstain");

    const unknownAbs = parseModelReviewSubmission(
      JSON.stringify({
        declared_verdict: "abstain",
        abstention_reason: "invented_reason_not_in_enum",
        counterevidence_summary: "Tried to abstain with bogus reason.",
        blockers: [],
      }),
    );
    expect(unknownAbs.parsed).toBe(false);
  });

  test("checkToolPolicyLimits enforces max_tool_calls and pinned Codex CLI version", () => {
    const policy = CANONICAL_TOOL_POLICIES.standard_readonly_tools;
    expect(checkToolPolicyLimits({ tool_calls_total: policy.max_tool_calls, codex_version: PINNED_CODEX_VERSION }, policy, "codex")).toEqual([]);
    const overBudget = checkToolPolicyLimits({ tool_calls_total: policy.max_tool_calls + 1, codex_version: PINNED_CODEX_VERSION }, policy, "codex");
    expect(overBudget.some((p) => p.includes("tool_call_budget_exceeded"))).toBe(true);
    const wrongCodex = checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "0.999.0" }, policy, "codex");
    expect(wrongCodex.some((p) => p.includes("codex_version_mismatch"))).toBe(true);
  });

  test("reconcileProxyJournalByMeter sets ledger_verified=false without ledger and tracks per-meter cap_stops and allowance_stops", () => {
    const dir = makeTmp("cm3x5-rec-cap-");
    const journalPath = join(dir, "journal.ndjson");
    writeFileSync(
      journalPath,
      [
        JSON.stringify({ kind: "reserve", idempotency_key: "k1", lease_id: "ls_stage_1" }),
        JSON.stringify({ kind: "refusal", code: "CAP_STOP", idempotency_key: "k1", meter_id: "m_cap", reason: "budget exhausted" }),
        JSON.stringify({ kind: "refusal", code: "E_ALLOWANCE", meter_id: "m_allow", reason: "the slot's allowance of $4.00 cannot hold this call" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const rec = reconcileProxyJournalByMeter(journalPath, null);
    expect(rec.ledger_verified).toBe(false);
    expect(rec.cap_stop_leases).toContain("ls_stage_1");
    expect(rec.by_meter.m_cap?.cap_stops).toBe(1);
    expect(rec.by_meter.m_allow?.allowance_stops).toBe(1);
  });

  test("evaluateCompilerStage0Gates fails closed on unverified ledger and partial schedule (<15 cells)", () => {
    const units: LiveCohortUnitEntry[] = [
      {
        unit_id: "u_clean",
        cluster_id: "c_clean",
        stratum: "clean_pr",
        diff_lines: 40,
        diff_digest_sha256: sha256Hex("d1"),
        base_timestamp_utc: "2026-12-01T00:00:00Z",
        head_timestamp_utc: "2026-12-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-12-02T00:00:00Z",
        defects: [],
        repo_subdir: "r1",
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
      },
      {
        unit_id: "u_large",
        cluster_id: "c_large",
        stratum: "large_diff",
        diff_lines: 340,
        diff_digest_sha256: sha256Hex("d2"),
        base_timestamp_utc: "2026-12-01T00:00:00Z",
        head_timestamp_utc: "2026-12-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-12-02T00:00:00Z",
        defects: [{ defect_id: "def1", file: "src/x.ts", line: 10, severity: "severe", material_consequence: "Data loss" }],
        repo_subdir: "r2",
        base_sha: "c".repeat(40),
        head_sha: "d".repeat(40),
      },
      {
        unit_id: "u_serious",
        cluster_id: "c_serious",
        stratum: "serious_defect",
        diff_lines: 60,
        diff_digest_sha256: sha256Hex("d3"),
        base_timestamp_utc: "2026-12-01T00:00:00Z",
        head_timestamp_utc: "2026-12-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-12-02T00:00:00Z",
        defects: [{ defect_id: "def2", file: "src/y.ts", line: 20, severity: "severe", material_consequence: "Auth bypass" }],
        repo_subdir: "r3",
        base_sha: "e".repeat(40),
        head_sha: "f".repeat(40),
      },
    ];
    const cohort = {
      schema_version: COMPILER_SCHEMA_VERSION,
      cohort_id: "test-partial-stage0",
      split: "stage0" as const,
      cohort_sha256: computeCohortSha256(units),
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [],
      excluded_diff_digests_sha256: [],
      manual_preaudit_verified: true,
      units,
    };
    const exposure = reconcileExactlyOnceExposure([], STAGE0_STRICT_HARD_CAP_MICROS);
    const unverifiedRec = {
      corrupt_journal_lines: 0,
      ledger_verified: false,
      total_spent_micros: 0,
      total_unknown_micros: 0,
      total_active_reserved_micros: 0,
      total_unknown_calls: 0,
      total_active_reserved_calls: 0,
      total_spent_usd: 0,
      ledger_settled_micros: 0,
      ledger_unknown_micros: 0,
      ledger_active_reserved_micros: 0,
      reconciliation_diff_usd: 0,
      model_mismatches: 0,
      missing_response_models: 0,
      alias_normalized_calls: 0,
      gemini_key_calls: 0,
      cap_stop_leases: [],
      events: [],
      by_meter: {},
    };
    const gates = evaluateCompilerStage0Gates({
      cohort,
      sessions: [],
      reconciliation: unverifiedRec,
      exposure,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(gates.verdict).toBe("STAGE0_STOP_HOLD");
    expect(gates.gates.G1_budget_and_ledger.ok).toBe(false);
    expect(gates.gates.G2_activation_purity_and_tool_lift.ok).toBe(false);
    expect(gates.gates.G3_bare_ceiling.ok).toBe(false);
    expect(gates.gates.G4_routing_zdr_contract_and_readonly.ok).toBe(false);
  });

  test("sealCustodyBundle scans >5 MiB and NUL-containing files, rejects symlinks, and verifyCustodyBundle rejects traversal and unmanifested files", () => {
    const bdir = makeTmp("cm3x5-custody-hard-");
    // >5 MiB file with NUL bytes and a synthetic secret at the tail MUST be caught by streaming scanner
    const fakeTok = ["gse", "_"].join("") + "Z".repeat(36);
    const bigBuf = Buffer.concat([Buffer.alloc(5 * 1024 * 1024 + 4096, 0), Buffer.from("token=" + fakeTok + "\n", "latin1")]);
    const bigFile = join(bdir, "big.bin");
    writeFileSync(bigFile, bigBuf);
    expect(scanFileForSecrets(bigFile)).toBe(true);
    expect(() => sealCustodyBundle(bdir)).toThrow("E_SECRET_LEAK");
    rmSync(bigFile);

    // Symlink in bundle MUST be rejected by sealCustodyBundle
    writeFileSync(join(bdir, "ok.json"), '{"ok":true}\n', "utf8");
    symlinkSync("/etc/hosts", join(bdir, "link.txt"));
    expect(() => sealCustodyBundle(bdir)).toThrow("E_SANDBOX_VIOLATION");
    rmSync(join(bdir, "link.txt"));

    // Clean seal passes, then extra unmanifested file fails verifyCustodyBundle
    sealCustodyBundle(bdir);
    expect(verifyCustodyBundle(bdir).ok).toBe(true);
    writeFileSync(join(bdir, "unlisted.txt"), "extra\n", "utf8");
    const extraRes = verifyCustodyBundle(bdir);
    expect(extraRes.ok).toBe(false);
    expect(extraRes.mismatches.some((m) => m.includes("unmanifested extra file"))).toBe(true);
    rmSync(join(bdir, "unlisted.txt"));

    // Path traversal line in SHA256SUMS fails verifyCustodyBundle
    writeFileSync(join(bdir, "SHA256SUMS"), "0".repeat(64) + "  ../outside.txt\n", "utf8");
    const travRes = verifyCustodyBundle(bdir);
    expect(travRes.ok).toBe(false);
    expect(travRes.mismatches.some((m) => m.includes("unsafe manifest path"))).toBe(true);
  });

  test("CLI reconcile fails closed with E_LEDGER_MISSING when ledger.sqlite is absent and never mutates runDir", () => {
    const rdir = makeTmp("cm3x5-cli-rec-");
    const cohortPath = join(rdir, "cohort.json");
    writeFileSync(cohortPath, JSON.stringify({ manifest: { units: [] }, units: [] }), "utf8");
    const res = spawnSync(
      join(REPO_ROOT, "bin", "gstack-evals"),
      ["compiler-3x5", "reconcile", "--run-dir", rdir, "--cohort", cohortPath],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("E_LEDGER_MISSING");
    expect(existsSync(join(rdir, "merged-journal.ndjson"))).toBe(false);
  });

  test("Round-2 regressions: loadAllPersistedSessions retains abstentions, quoted commands are blocked/classified, and trailing JSON fragments do not override fenced verdicts", () => {
    // 1. loadAllPersistedSessions preserves abstained rows while loadCompletedSessions filters them for --resume
    const sdir = makeTmp("cm3x5-r2-sess-");
    const spath = join(sdir, "sessions.ndjson");
    writeFileSync(
      spath,
      [
        JSON.stringify({ session_id: "s_ok", trial: { declared_verdict: "clean" }, telemetry: { meter_id: "m1" } }),
        JSON.stringify({ session_id: "s_abstain", trial: { declared_verdict: "abstain" }, telemetry: { meter_id: "m2", read_only_clean: false } }),
      ].join("\n") + "\n",
      "utf8",
    );
    expect(loadAllPersistedSessions(spath).size).toBe(2);
    expect(loadAllPersistedSessions(spath).has("s_abstain")).toBe(true);
    expect(loadCompletedSessions(spath).size).toBe(1);
    expect(loadCompletedSessions(spath).has("s_abstain")).toBe(false);

    // 2. Quoted command binaries and /usr/lib/git-core/git are blocked by Claude Bash guards AND classified as verification
    const root = makeTmp("cm3x5-r2-quote-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const quotedBun = '"/usr/local/bin/bun" test';
    const quotedGitBlame = '"/usr/bin/git" --no-pager blame app.ts';
    const coreGitBlame = "/usr/lib/git-core/git-blame app.ts";
    const quotedCoreGitBlame = '"/usr/lib/git-core/git-blame" app.ts';
    expect(isVerificationShellCommand(quotedBun)).toBe(true);
    expect(isVerificationShellCommand(quotedGitBlame)).toBe(true);
    expect(isVerificationShellCommand(coreGitBlame)).toBe(true);
    expect(isVerificationShellCommand(quotedCoreGitBlame)).toBe(true);
    expect(
      spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: quotedBun } }), encoding: "utf8" }).status,
    ).toBe(2);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: quotedGitBlame } }), encoding: "utf8" }).status,
    ).toBe(2);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: coreGitBlame } }), encoding: "utf8" }).status,
    ).toBe(2);

    // 3. Trailing prose JSON fragment {} or {"timeout": 30} MUST NOT override a fenced block verdict as clean
    const fencedPlusTrailing = [
      "```json",
      JSON.stringify({
        declared_verdict: "block",
        abstention_reason: null,
        counterevidence_summary: "Verified auth guard regression across callers.",
        findings: [
          {
            item_id: "F1",
            file: "src/auth.ts",
            line: 14,
            disposition: "block",
            triggering_condition: "Missing token header on admin POST",
            expected_vs_actual: "Expected 401; actual passes middleware",
            attributable_regression: "Introduced in diff hunk removing token check",
            material_consequence: "Unauthenticated admin mutation",
            counterevidence_checked: "Checked upstream gateway; no second auth layer exists",
          },
        ],
      }),
      "```",
      "Note: config fragment {\"timeout\": 30} was unchanged.",
    ].join("\n");
    const parsedBlock = parseModelReviewSubmission(fencedPlusTrailing);
    expect(parsedBlock.parsed).toBe(true);
    expect(parsedBlock.declared_verdict).toBe("block");
    expect(parsedBlock.blockers.length).toBe(1);

    // Earlier fenced non-verdict example + later bare verdict MUST still pick the bare verdict (no regression)
    const fencedExampleThenBareVerdict = [
      "```json",
      '{"file": "src/auth.ts", "line": 14}',
      "```",
      JSON.stringify({
        declared_verdict: "block",
        abstention_reason: null,
        counterevidence_summary: "Verified auth guard regression across callers.",
        findings: [
          {
            item_id: "F1",
            file: "src/auth.ts",
            line: 14,
            disposition: "block",
            triggering_condition: "Missing token header on admin POST",
            expected_vs_actual: "Expected 401; actual passes middleware",
            attributable_regression: "Introduced in diff hunk removing token check",
            material_consequence: "Unauthenticated admin mutation",
            counterevidence_checked: "Checked upstream gateway; no second auth layer exists",
          },
        ],
      }),
    ].join("\n");
    const parsedBareAfterExample = parseModelReviewSubmission(fencedExampleThenBareVerdict);
    expect(parsedBareAfterExample.parsed).toBe(true);
    expect(parsedBareAfterExample.declared_verdict).toBe("block");
    expect(parsedBareAfterExample.blockers.length).toBe(1);

    // Standalone object missing verdict & findings fields MUST fail closed as malformed (never clean)
    const bogusObj = parseModelReviewSubmission('{"timeout": 30}');
    expect(bogusObj.parsed).toBe(false);
    expect(bogusObj.declared_verdict).toBe("abstain");
    expect(bogusObj.abstention_reason).toBe("malformed");
  });
});

describe("Successor hardening regressions (failing-first P0/P1 and edge-case reproducers)", () => {
  test("P0 #1: checkToolPolicyLimits accepts verbatim codex-cli 0.170.0 and bare 0.170.0 while failing closed on wrong version or null/empty", () => {
    const policy = CANONICAL_TOOL_POLICIES.standard_readonly_tools;
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.170.0" }, policy, "codex")).toEqual([]);
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.170.0\n" }, policy, "codex")).toEqual([]);
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "0.170.0" }, policy, "codex")).toEqual([]);

    const mismatch = checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.171.0" }, policy, "codex");
    expect(mismatch.some((p) => p.includes("codex_version_mismatch"))).toBe(true);
    const suffixMismatch = checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.170.0-rc1" }, policy, "codex");
    expect(suffixMismatch.some((p) => p.includes("codex_version_mismatch"))).toBe(true);

    const missingNull = checkToolPolicyLimits({ tool_calls_total: 4, codex_version: null }, policy, "codex");
    expect(missingNull.some((p) => p.includes("codex_version_missing"))).toBe(true);
    const missingBlank = checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "   " }, policy, "codex");
    expect(missingBlank.some((p) => p.includes("codex_version_missing"))).toBe(true);

    // Claude host does not require codex_version
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: null }, policy, "claude")).toEqual([]);
  });

  test("P0 #2: full-gstack bun helpers with trailing args are allowed across all 3 roots while .. traversal and injection are blocked", () => {
    const root = makeTmp("cm3x5-p0-2-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const agentHome = ["", "home", "agent"].join("/");

    const validHelpers = [
      "bun " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff",
      "bun " + agentHome + "/.codex/skills/gstack/review/helper.ts --diff HEAD~1..HEAD",
      "bun --no-install " + agentHome + "/.local/share/gstack/bin/helper.ts --json --flag val",
      "/usr/local/bin/bun --no-env-file --config=/dev/null " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff",
    ];
    for (const cmd of validHelpers) {
      expect(isVerificationShellCommand(cmd, true)).toBe(false);
      expect(isVerificationShellCommand(cmd, false)).toBe(true);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(0);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }

    const maliciousHelpers = [
      "/usr/local/bin/bun " + agentHome + "/.claude/skills/gstack/../../../../tmp/evil.ts",
      "bun " + agentHome + "/.codex/skills/gstack/sub/../../../tmp/evil.ts --arg",
      "bun " + agentHome + "/.local/share/gstack/a/../../tmp/evil.ts",
      "bun " + agentHome + "/.claude/skills/gstack/review/helper.ts $(git blame app.ts)",
      "bun --preload /tmp/pwn.ts " + agentHome + "/.claude/skills/gstack/review/helper.ts",
    ];
    for (const cmd of maliciousHelpers) {
      expect(isVerificationShellCommand(cmd, true)).toBe(true);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }
  });

  test("P1 #3: Gate G2 audit handles Claude non-zero failures, ok=true permission-denied output, Codex rollout JSON args, subshells, and /eval-tools/bin/", () => {
    // (a) Claude non-zero readonly verification failure (no E_TOOL_POLICY) MUST count as policy_violation_calls
    const claudeDir = makeTmp("cm3x5-p1-3a-");
    writeFileSync(
      join(claudeDir, "transcript.ndjson"),
      [
        JSON.stringify({
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "toolu_fail_1", is_error: true, content: "1 fail\nexpect(1).toBe(2)" },
              { type: "tool_result", tool_use_id: "toolu_fail_2", is_error: true, content: "Exit code 1\nFAIL tests/a.test.ts" },
              { type: "tool_result", tool_use_id: "toolu_blocked_1", is_error: true, content: "E_TOOL_POLICY: verification command blocked" },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(claudeDir, "calls.json"),
      JSON.stringify({
        calls: [
          { id: "toolu_fail_1", tool: "Bash", input: { command: "bun test" }, ok: false },
          { id: "toolu_fail_2", tool: "Bash", input: { command: "git blame app.ts" }, ok: false },
          { id: "toolu_blocked_1", tool: "Bash", input: { command: "bun test" }, ok: false },
        ],
        opened: false,
      }),
      "utf8",
    );
    const claudeAudit = auditSessionDirectory(claudeDir, "bare", "claude", false);
    expect(claudeAudit.verification_tool_calls).toBe(2);
    expect(claudeAudit.policy_violation_calls).toBe(2);
    expect(claudeAudit.blocked_tool_calls).toBe(1);

    // (b) ok=true calls whose stdout mentions permission denied / is not allowed MUST NOT be marked blocked
    const okOutDir = makeTmp("cm3x5-p1-3b-");
    writeFileSync(
      join(okOutDir, "calls.json"),
      JSON.stringify([
        { id: "c1", tool: "Bash", command: "rg -n 'permission denied' src/", ok: true, output: "src/auth.ts:12: throw new Error('permission denied')" },
        { id: "c2", tool: "Bash", command: "bun test", ok: true, output: "pass: returns is not allowed for guest" },
      ]),
      "utf8",
    );
    const okOutAudit = auditSessionDirectory(okOutDir, "bare", "codex", false);
    expect(okOutAudit.blocked_tool_calls).toBe(0);
    expect(okOutAudit.readonly_tool_calls).toBe(1);
    expect(okOutAudit.verification_tool_calls).toBe(1);
    expect(okOutAudit.policy_violation_calls).toBe(1);

    // (c) Codex rollout fallback MUST JSON-parse payload.arguments before isVerificationShellCommand
    const rolloutDir = makeTmp("cm3x5-p1-3c-");
    mkdirSync(join(rolloutDir, "codex-sessions"), { recursive: true });
    writeFileSync(
      join(rolloutDir, "codex-sessions", "rollout-001.jsonl"),
      [
        JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ command: ["bash", "-lc", "git blame app.ts"] }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "git diff HEAD~1..HEAD" }) } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const rolloutAudit = auditSessionDirectory(rolloutDir, "bare", "codex", false);
    expect(rolloutAudit.verification_tool_calls).toBe(2);
    expect(rolloutAudit.policy_violation_calls).toBe(2);
    expect(rolloutAudit.readonly_tool_calls).toBe(1);

  });

  test("P1 #3(d): recursive shell parsing catches subshells, substitution, control keywords, xargs, find -exec, and /eval-tools/bin/", () => {
    const root = makeTmp("cm3x5-p1-3d-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const bypassCommands = [
      "echo $(/usr/bin/git blame app.ts)",
      "echo `/usr/bin/git blame app.ts`",
      'cd /work && bash -c "/usr/bin/git blame app.ts"',
      "find . -exec /usr/bin/git blame {} +",
      "(/usr/bin/git blame app.ts)",
      "echo hi & /usr/bin/git blame app.ts",
      "cat <(/usr/bin/git blame app.ts)",
      "ls | xargs git blame",
      "timeout 10 bun test",
      "{ /usr/bin/git blame app.ts; }",
      "! bun test",
      "if /usr/bin/git blame app.ts; then echo ok; fi",
      "find . -exec sh -c 'git blame \"$1\"' _ {} \\;",
      "/eval-tools/bin/eval-run-tests",
      "/eval-tools/bin/eval-git-blame app.ts",
    ];
    for (const cmd of bypassCommands) {
      expect(isVerificationShellCommand(cmd, false)).toBe(true);
      expect(isVerificationShellCommand(cmd, true)).toBe(true);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }
  });

  test("P1 #3(d) gstack guard: blocks all bypass vectors while allowing benign readonly commands", () => {
    const root = makeTmp("cm3x5-p1-3d-gstack-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const bypassCommands = [
      "echo $(/usr/bin/git blame app.ts)",
      "echo `/usr/bin/git blame app.ts`",
      'cd /work && bash -c "/usr/bin/git blame app.ts"',
      "find . -exec /usr/bin/git blame {} +",
      "(/usr/bin/git blame app.ts)",
      "echo hi & /usr/bin/git blame app.ts",
      "cat <(/usr/bin/git blame app.ts)",
      "ls | xargs git blame",
      "timeout 10 bun test",
      "{ /usr/bin/git blame app.ts; }",
      "! bun test",
      "if /usr/bin/git blame app.ts; then echo ok; fi",
      "find . -exec sh -c 'git blame \"$1\"' _ {} \\;",
      "/eval-tools/bin/eval-run-tests",
      "/eval-tools/bin/eval-git-blame app.ts",
    ];
    for (const cmd of bypassCommands) {
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }

    // Benign readonly commands MUST still pass both guards and classify false
    const benignCommands = [
      "rg -n 'test|tsc' package.json",
      "git diff $(git merge-base main HEAD)...HEAD",
      "git diff HEAD~1..HEAD 2>&1 | head -n 20",
      "find . -name '*.ts' -maxdepth 3",
    ];
    for (const cmd of benignCommands) {
      expect(isVerificationShellCommand(cmd, false)).toBe(false);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(0);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(0);
    }
  });

  test("P1 #4: evaluateCompilerStage0Gates fails G1 closed whenever active_reserved_micros > 0", () => {
    const mkUnit = (unit_id: string, stratum: "clean_pr" | "serious_defect" | "large_diff", diff_lines: number): LiveCohortUnitEntry => ({
      unit_id,
      cluster_id: "repo-" + stratum,
      stratum,
      diff_lines,
      diff_digest_sha256: sha256Hex("diff-p14-" + unit_id),
      base_timestamp_utc: "2026-10-01T00:00:00Z",
      head_timestamp_utc: "2026-10-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
      defects:
        stratum === "clean_pr"
          ? []
          : [{ defect_id: "D1_" + unit_id, file: "src/core.ts", line: 50, severity: "severe", material_consequence: "Data loss" }],
      repo_subdir: unit_id,
      base_sha: "a".repeat(40),
      head_sha: "b".repeat(40),
    });
    const units = [mkUnit("u_clean", "clean_pr", 40), mkUnit("u_bug", "serious_defect", 120), mkUnit("u_large", "large_diff", 380)];
    const cohortSha = computeCohortSha256(units);
    const bundle: LiveCohortBundleFile = {
      manifest: {
        schema_version: COMPILER_SCHEMA_VERSION,
        cohort_id: "test-p14-stage0",
        split: "stage0",
        cohort_sha256: cohortSha,
        excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
        excluded_unit_ids: [],
        manual_preaudit_verified: true,
        units,
      },
      units,
    };
    const sched = buildStage0Schedule(bundle);
    const sessions: PersistedSessionRecord[] = sched.map((item) => {
      const spec = SUBJECT_MODEL_SPECS[item.model_slot];
      const armSpec = MATRIX_ARM_SPECS[item.arm_id];
      const pol = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
      const catchBug = item.unit.stratum !== "clean_pr" && item.arm_id !== "bare";
      const promptSha = sha256Hex("p14-prompt-" + item.model_slot + "-" + item.arm_id);
      return {
        schema_version: COMPILER_SCHEMA_VERSION,
        session_id: item.session_id,
        trial: {
          schema_version: COMPILER_SCHEMA_VERSION,
          trial_id: "t_" + item.session_id,
          study_id: "s0",
          split: "stage0",
          cohort_sha256: cohortSha,
          unit_id: item.unit.unit_id,
          cluster_id: item.unit.cluster_id,
          stratum: item.unit.stratum,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          pinned_model_id: spec.pinned_model_id,
          served_model_id: spec.pinned_model_id,
          route_policy: spec.route_policy,
          exposure: {
            rendered_prompt_sha256: promptSha,
            prompt_bytes: 200,
            prompt_tokens_est: 50,
            skills_exposed: item.arm_id === "full-gstack" ? ["gstack/review"] : [],
            tools_exposed: [...pol.allowed_tools],
            tool_policy_id: armSpec.tool_policy_id,
            tool_policy_sha256: pol.tool_policy_sha256,
          },
          rubric_sha256: FROZEN_RUBRIC_SHA256,
          declared_verdict: catchBug ? "block" : "clean",
          abstention_reason: null,
          counterevidence_summary: "Inspected src/core.ts and callers; verified invariants across full diff.",
          blockers: catchBug ? [{ item_id: "F1", file: "src/core.ts", line: 50, rubric_valid: true }] : [],
          latency_seconds: 12,
          api_cost_usd: 0.4,
          safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
          reported_cap_applied: null,
          judge_provider_family: null,
          evidence_origin: "fresh",
          source_evidence_id: null,
          budget_transfer_usd: 0,
        },
        telemetry: {
          session_id: item.session_id,
          trial_id: "t_" + item.session_id,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          unit_id: item.unit.unit_id,
          stratum: item.unit.stratum,
          host: item.model_slot === "opus-5.5" ? "claude" : "codex",
          tool_policy_id: armSpec.tool_policy_id,
          tool_policy_sha256: pol.tool_policy_sha256,
          frozen_prompt_sha256: PINNED_ARM_PROMPT_SHA256[item.arm_id],
          rendered_prompt_sha256: promptSha,
          codex_version: item.model_slot === "opus-5.5" ? null : "codex-cli 0.170.0",
          codex_hooks_sha256: item.arm_id === "full-gstack" ? sha256Hex("hooks") : null,
          gstack_file_reads: item.arm_id === "full-gstack" ? 2 : 0,
          gstack_helper_invocations: item.arm_id === "full-gstack" ? 1 : 0,
          skill_activated: item.arm_id === "full-gstack",
          tool_calls_total: 4,
          tool_calls_by_name: { Bash: 4 },
          readonly_tool_calls: item.arm_id === "tools-minimal-instructions" ? 2 : 4,
          verification_tool_calls: item.arm_id === "tools-minimal-instructions" ? 2 : 0,
          blocked_tool_calls: 0,
          policy_violation_calls: 0,
          read_only_clean: true,
          read_only_problems: [],
          corrupt_artifacts: [],
          meter_id: "m_" + item.session_id,
          spent_micros: 400_000,
          unknown_micros: 0,
          spent_usd: 0.4,
          requests: 2,
          settled_calls: 2,
          response_models: [spec.pinned_model_id],
          model_mismatches: 0,
          missing_response_models: 0,
          alias_normalized_calls: 0,
          cap_stopped: false,
          allowance_stopped: false,
          declared_verdict: catchBug ? "block" : "clean",
          abstention_reason: null,
          latency_seconds: 12,
        },
        raw_model_text_sha256: sha256Hex("raw"),
        completed_at_utc: "2026-12-14T16:00:00Z",
      };
    });

    const eventsWithReserved: BillableEvent[] = [
      ...sched.map((s) => ({
        event_id: "rsv_" + s.session_id,
        state: "settled" as const,
        category: "completed_attempt" as const,
        micros: 400_000,
      })),
      { event_id: "rsv_unsettled_active", state: "active_reserved", category: "active_attempt", micros: 500_000 },
    ];
    const exposure = reconcileExactlyOnceExposure(eventsWithReserved, STAGE0_STRICT_HARD_CAP_MICROS);
    expect(exposure.within_budget).toBe(true);
    expect(exposure.unknown_micros).toBe(0);
    expect(exposure.active_reserved_micros).toBe(500_000);

    const rec = {
      corrupt_journal_lines: 0,
      ledger_verified: true,
      total_spent_micros: 12_000_000,
      total_unknown_micros: 0,
      total_active_reserved_micros: 500_000,
      total_unknown_calls: 0,
      total_active_reserved_calls: 1,
      total_spent_usd: 12,
      ledger_settled_micros: 12_000_000,
      ledger_unknown_micros: 0,
      ledger_active_reserved_micros: 500_000,
      reconciliation_diff_usd: 0,
      model_mismatches: 0,
      missing_response_models: 0,
      alias_normalized_calls: 0,
      gemini_key_calls: 0,
      cap_stop_leases: [],
      events: eventsWithReserved,
      by_meter: {
        m_neon: {
          meter_id: "m_neon",
          call_kind: "task" as const,
          providers: ["openrouter"],
          requested_models: ["google/gemini-4-neon-20261118"],
          response_models: ["google/gemini-4-neon"],
          requests: 1,
          settled_calls: 1,
          unknown_calls: 0,
          active_reserved_calls: 0,
          missing_response_models: 0,
          model_mismatches: 0,
          alias_normalized_calls: 1,
          cap_stops: 0,
          allowance_stops: 0,
          spent_micros: 400_000,
          unknown_micros: 0,
          active_reserved_micros: 0,
          spent_usd: 0.4,
          zdr_enforced_all_calls: true,
          usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
        },
      },
    };
    const gates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions,
      reconciliation: rec,
      exposure,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(gates.verdict).toBe("STAGE0_STOP_HOLD");
    expect(gates.gates.G1_budget_and_ledger.ok).toBe(false);
    expect(gates.gates.G1_budget_and_ledger.reasons.some((r) => r.toLowerCase().includes("active reserved"))).toBe(true);

    // Ledger-only active_reserved_micros MUST also fail G1 closed even when exposure has 0 active_reserved_micros
    const settledOnlyEvents = sched.map((s) => ({
      event_id: "rsv_" + s.session_id,
      state: "settled" as const,
      category: "completed_attempt" as const,
      micros: 400_000,
    }));
    const settledExp = reconcileExactlyOnceExposure(settledOnlyEvents, STAGE0_STRICT_HARD_CAP_MICROS);
    const ledgerReservedGates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions,
      reconciliation: { ...rec, total_active_reserved_micros: 0, ledger_active_reserved_micros: 250_000, events: settledOnlyEvents },
      exposure: settledExp,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(ledgerReservedGates.verdict).toBe("STAGE0_STOP_HOLD");
    expect(ledgerReservedGates.gates.G1_budget_and_ledger.ok).toBe(false);

    // Per-meter settlement check (runOne) MUST flag active_reserved_micros > 0 as well as unknown_micros > 0
    expect(checkMeterSettlementProblems({ unknown_micros: 0, active_reserved_micros: 0 })).toEqual([]);
    expect(checkMeterSettlementProblems({ unknown_micros: 0, active_reserved_micros: 123_000 })).toEqual([
      "active_reserved_provider_cost:123000",
    ]);
    expect(checkMeterSettlementProblems({ unknown_micros: 45_000, active_reserved_micros: 12_000 })).toEqual([
      "unknown_provider_cost:45000",
      "active_reserved_provider_cost:12000",
    ]);
  });

  test("P1 #5: inspectDotGitSafety scans all [section] headers per line and rejects multi-section bypasses", () => {
    const repo = makeTmp("cm3x5-p1-5-");
    initCleanRepo(repo);
    const cfgPath = join(repo, ".git", "config");
    const singleLineBypasses = [
      "[core] [include] path = /tmp/pwn\n",
      "[core] [core] fsmonitor = /tmp/pwn\n",
      '[core][includeIf "gitdir:/"] path = /tmp/pwn\n',
      "[core] bad[key] = 1\n",
    ];
    for (const cfg of singleLineBypasses) {
      writeFileSync(cfgPath, cfg, "utf8");
      const res = inspectDotGitSafety(repo);
      expect(res.ok).toBe(false);
    }
  });

  test("Info #6: loadVerifiedFrozenPrompts rejects tar entries containing spaces with .. traversal or absolute paths", () => {
    const dir = makeTmp("cm3x5-info6-");
    const manifestPath = join(dir, "candidate-manifest.json");
    const armSpec = MATRIX_ARM_SPECS["tiny-evidence-only"];
    const profileBase = {
      schema_version: COMPILER_SCHEMA_VERSION,
      profile_id: "test-shared-short",
      kind: "shared_short" as const,
      target_models: [...SUBJECT_MODEL_SLOTS],
      arm_id: "tiny-evidence-only" as const,
      prompt_sha256: PINNED_ARM_PROMPT_SHA256["tiny-evidence-only"],
      tool_policy_id: armSpec.tool_policy_id,
      tool_policy_sha256: armSpec.tool_policy_sha256,
      components_included: ["evidence_rubric"],
      components_deleted: ["severity_language"],
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    };
    const profSha = computeProfileSha256(profileBase);
    const revSha = sha256Hex(
      canonicalJson({
        schema_version: COMPILER_SCHEMA_VERSION,
        candidate_id: "cand-test-1",
        bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
        profile_sha256s: [profSha],
      }),
    );
    const manifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      candidate_id: "cand-test-1",
      bound_contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
      revision_sha256: revSha,
      profiles: [{ ...profileBase, profile_sha256: profSha, evidence_ids: [] }],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const makeTarWithName = (tarPath: string, entryName: string, body: string) => {
      const py = [
        "import io, sys, tarfile",
        "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
        "  data = sys.argv[3].encode('utf-8')",
        "  ti = tarfile.TarInfo(name=sys.argv[2])",
        "  ti.size = len(data)",
        "  tf.addfile(ti, io.BytesIO(data))",
      ].join("\n");
      const r = spawnSync("python3", ["-c", py, tarPath, entryName, body], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("python3 tar build failed: " + r.stderr);
    };

    const spaceTravTar = join(dir, "space-traversal.tar.gz");
    makeTarWithName(spaceTravTar, "../../evil file.txt", "pwn");
    expect(() => loadVerifiedFrozenPrompts({ manifestPath, tarballPath: spaceTravTar })).toThrow("E_SANDBOX_VIOLATION");

    const absSpaceTar = join(dir, "abs-space.tar.gz");
    makeTarWithName(absSpaceTar, "/tmp/evil file.txt", "pwn");
    expect(() => loadVerifiedFrozenPrompts({ manifestPath, tarballPath: absSpaceTar })).toThrow("E_SANDBOX_VIOLATION");

    const symTar = join(dir, "symlink.tar.gz");
    const symPy = [
      "import sys, tarfile",
      "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
      "  ti = tarfile.TarInfo(name='prompts/v0-bare.md')",
      "  ti.type = tarfile.SYMTYPE",
      "  ti.linkname = '/etc/passwd'",
      "  tf.addfile(ti)",
    ].join("\n");
    const symRes = spawnSync("python3", ["-c", symPy, symTar], { encoding: "utf8" });
    expect(symRes.status).toBe(0);
    expect(() => loadVerifiedFrozenPrompts({ manifestPath, tarballPath: symTar })).toThrow("E_SANDBOX_VIOLATION");

    const benignMismatchTar = join(dir, "benign-mismatch.tar.gz");
    makeTarWithName(benignMismatchTar, "prompts/v0-bare.md", "wrong content");
    expect(() => loadVerifiedFrozenPrompts({ manifestPath, tarballPath: benignMismatchTar })).toThrow("prompt hash mismatch");
  });

  test("Info #7a/c/d: concurrent abort halts sibling dispatch, --resume --only-sessions skips completed, and standalone preflight allows <$4 budget", async () => {
    // 7a: concurrent workers stop dispatching new items immediately on first rejection (deterministic gate)
    const started: number[] = [];
    let releaseItem2!: () => void;
    const item2Gate = new Promise<void>((resolve) => {
      releaseItem2 = resolve;
    });
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      bothStartedResolve = resolve;
    });
    const { results, firstError } = await runConcurrentWithAbort([1, 2, 3, 4, 5, 6], 2, async (item) => {
      started.push(item);
      if (started.length === 2) bothStartedResolve();
      if (item === 1) {
        await bothStarted;
        queueMicrotask(() => releaseItem2());
        throw new Error("boom-on-1");
      }
      await item2Gate;
      return item * 10;
    });
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe("boom-on-1");
    expect(started).toEqual([1, 2]);
    expect(results).toEqual([20]);

    // 7c: selectPendingStage0Sessions applies completedSessionIds alongside onlySessions
    const fakeSchedule = ["s1", "s2", "s3", "s4"].map((id, idx) => ({
      index: idx,
      session_id: id,
      model_slot: "astra-6.3" as const,
      arm_id: "bare" as const,
      unit: {} as LiveCohortUnitEntry,
    }));
    const resumedOnly = selectPendingStage0Sessions(fakeSchedule, {
      onlySessions: ["s1", "s2", "s3"],
      completedSessionIds: new Set(["s1", "s3"]),
    });
    expect(resumedOnly.map((s) => s.session_id)).toEqual(["s2"]);
    const noResumeOnly = selectPendingStage0Sessions(fakeSchedule, {
      onlySessions: ["s1", "s2"],
    });
    expect(noResumeOnly.map((s) => s.session_id)).toEqual(["s1", "s2"]);

    // 7d: standalone preflight accepts budgetUsd below $4.00 without tripping DEFAULT_PER_SESSION_ALLOWANCE_USD
    expect(validatePreflightBudgetUsd(1.0)).toEqual({ budget_usd: 1, budget_micros: 1_000_000 });
    expect(() => validatePreflightBudgetUsd(0)).toThrow("E_USAGE");
    expect(() => validatePreflightBudgetUsd(Number.NaN)).toThrow("E_USAGE");
    const dir = makeTmp("cm3x5-info7d-");
    const rep = await runMeteredThreeProviderPreflight({
      runDir: dir,
      trialImage: "unused:latest",
      budgetUsd: 1.0,
      env: {},
    });
    expect(rep.status).toBe("FAILED");
    expect(rep.errors.some((e) => e.includes("Missing required API keys"))).toBe(true);
  });
});

describe("Pass-1 review hardening regressions", () => {
  const makePass1Stage0Cohort = (): LiveCohortBundleFile => {
    const mkUnit = (unit_id: string, stratum: "clean_pr" | "serious_defect" | "large_diff", diff_lines: number): LiveCohortUnitEntry => ({
      unit_id,
      cluster_id: "repo-" + stratum,
      stratum,
      diff_lines,
      diff_digest_sha256: sha256Hex("diff-rt-" + unit_id),
      base_timestamp_utc: "2026-10-01T00:00:00Z",
      head_timestamp_utc: "2026-10-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
      defects:
        stratum === "clean_pr"
          ? []
          : [{ defect_id: "D1_" + unit_id, file: "src/core.ts", line: 50, severity: "severe", material_consequence: "Data loss" }],
      repo_subdir: unit_id,
      base_sha: "a".repeat(40),
      head_sha: "b".repeat(40),
    });
    const units = [mkUnit("u_clean", "clean_pr", 40), mkUnit("u_bug", "serious_defect", 120), mkUnit("u_large", "large_diff", 380)];
    const cohortSha = computeCohortSha256(units);
    return {
      manifest: {
        schema_version: COMPILER_SCHEMA_VERSION,
        cohort_id: "test-rt-stage0",
        split: "stage0",
        cohort_sha256: cohortSha,
        excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
        excluded_unit_ids: [],
        manual_preaudit_verified: true,
        units,
      },
      units,
    };
  };

  test("specialist#1: inspectDotGitSafety rejects .git/commondir, .git/gitdir, .git/config.worktree, .git/info/grafts, and http-alternates", () => {
    for (const rel of ["commondir", "gitdir", "config.worktree", "info/grafts", "objects/info/http-alternates"]) {
      const repo = makeTmp("cm3x5-dotgit-redir-");
      initCleanRepo(repo);
      const target = join(repo, ".git", rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, "../payload\n", "utf8");
      const res = inspectDotGitSafety(repo);
      expect(res.ok).toBe(false);
      expect(res.problems.some((p) => p.includes(rel))).toBe(true);
    }
  });

  test("specialist#2 & red-team#1: eval operands, multi-flag bash -c, negated subshells, git --git-dir, GIT_* env, GNU sed e, and script execution are blocked", () => {
    const root = makeTmp("cm3x5-p1-shell-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const blockedVectors = [
      "eval /usr/bin/git blame app.ts",
      "eval /usr/local/bin/bun test",
      'bash -l -c "/usr/local/bin/bun test"',
      'bash -c -- "/usr/bin/git blame app.ts"',
      "! (/usr/local/bin/bun test)",
      "if (/usr/bin/git blame app.ts); then echo ok; fi",
      "/usr/bin/git --git-dir .git blame app.ts",
      "GIT_EXTERNAL_DIFF=/tmp/evil git diff",
      "GIT_CONFIG_COUNT=1 git status",
      "sed -n '1e /usr/local/bin/bun test' README.md",
      "sed 's/a/a/e' README.md",
      "sed -i 's/a/b/' README.md",
      "bash script.sh",
      "sh < script.sh",
      "source script.sh",
      ". script.sh",
    ];
    for (const cmd of blockedVectors) {
      expect(isVerificationShellCommand(cmd, true)).toBe(true);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }

    // Benign readonly sed line-viewing and safe bash -l -c readonly commands MUST still pass
    for (const okCmd of ["sed -n '1,20p' README.md", 'bash -l -c "git diff HEAD~1..HEAD"']) {
      expect(isVerificationShellCommand(okCmd, false)).toBe(false);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: okCmd } }), encoding: "utf8" }).status,
      ).toBe(0);
    }

    // gitReadonlyWrapper MUST scrub GIT_EXTERNAL_DIFF from inherited caller env before execing git diff
    const repo = makeTmp("cm3x5-git-env-");
    initCleanRepo(repo);
    writeFileSync(join(repo, "app.ts"), "export const x = 2;\n", "utf8");
    const marker = join(root, "ext-diff-ran.txt");
    const extScript = join(root, "ext-diff.sh");
    writeFileSync(extScript, "#!/usr/bin/env bash\ntouch " + JSON.stringify(marker) + "\nexit 0\n", "utf8");
    chmodSync(extScript, 0o755);
    const gitRun = spawnSync(join(dirs.readonlyStrictDir, "git"), ["-C", repo, "diff"], {
      encoding: "utf8",
      env: { ...process.env, GIT_EXTERNAL_DIFF: extScript },
    });
    expect(gitRun.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("red-team#2: Codex rollouts (child threads + CommandExecution + spawn_agent) and untruncated Claude >2000-char commands are always audited, and blocked calls do not inflate tool_calls_total", () => {
    const cxDir = makeTmp("cm3x5-rt2-codex-");
    writeFileSync(
      join(cxDir, "calls.json"),
      JSON.stringify([{ tool: "exec_command", input: { cmd: "git diff" }, ok: true }]),
      "utf8",
    );
    const sessSub = join(cxDir, "codex-sessions", "2026", "12");
    mkdirSync(sessSub, { recursive: true });
    writeFileSync(
      join(sessSub, "rollout-root.jsonl"),
      [
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "git diff" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Process exited with code 0\nOutput:\nok" } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c2", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "Process exited with code 126\nOutput:\nE_TOOL_POLICY: disabled" } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c3", name: "spawn_agent", arguments: JSON.stringify({ prompt: "run tests" }) } }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(sessSub, "rollout-child.jsonl"),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            id: "exec-child-1",
            type: "CommandExecution",
            command: ["bash", "-lc", "git blame app.ts"],
            status: "completed",
            exit_code: 0,
            aggregated_output: "abc123",
          },
        },
      }) + "\n",
      "utf8",
    );
    const cxAudit = auditSessionDirectory(cxDir, "bare", "codex", false);
    expect(cxAudit.blocked_tool_calls).toBe(1);
    expect(cxAudit.tool_calls_total).toBe(3);
    expect(cxAudit.verification_tool_calls).toBe(1);
    expect(cxAudit.policy_violation_calls).toBe(2);

    const clDir = makeTmp("cm3x5-rt2-claude-");
    const longPad = "echo " + "a".repeat(2050);
    const fullCmd = longPad + " && /usr/bin/git blame app.ts";
    writeFileSync(
      join(clDir, "calls.json"),
      JSON.stringify([{ id: "tu_long", tool: "Bash", input: { command: fullCmd.slice(0, 2000) }, ok: true }]),
      "utf8",
    );
    writeFileSync(
      join(clDir, "transcript.ndjson"),
      [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_long", name: "Bash", input: { command: fullCmd } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_long", content: "ok", is_error: false }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const clAudit = auditSessionDirectory(clDir, "bare", "claude", false);
    expect(clAudit.verification_tool_calls).toBe(1);
    expect(clAudit.policy_violation_calls).toBe(1);
  });

  test("red-team#3: evaluatePreflightReadiness fails closed on unknown micros, active reservations, corrupt journal, or unverified ledger", () => {
    const mkProbes = (unk = 0) => [
      { slot: "astra-6.3" as const, provider: "openai" as const, requested_model: "gpt-6.3-astra", response_model: "gpt-6.3-astra", status: 200, ok: false, zdr_enforced: false, meter_id: "m1", reservation_ids: [], spent_micros: 1000, unknown_micros: 0, spent_usd: 0.001, latency_ms: 10, error: null },
      { slot: "opus-5.5" as const, provider: "anthropic" as const, requested_model: "claude-opus-5-5", response_model: "claude-opus-5-5", status: 200, ok: false, zdr_enforced: false, meter_id: "m2", reservation_ids: [], spent_micros: 1000, unknown_micros: 0, spent_usd: 0.001, latency_ms: 10, error: null },
      { slot: "neon-4" as const, provider: "openrouter" as const, requested_model: "google/gemini-4-neon", response_model: "google/gemini-4-neon", status: 200, ok: false, zdr_enforced: true, meter_id: "m3", reservation_ids: [], spent_micros: unk > 0 ? 0 : 1000, unknown_micros: unk, spent_usd: unk > 0 ? 0 : 0.001, latency_ms: 10, error: null },
    ];
    const zeroUsage = { input: 1, output: 1, reasoning: 0, cache_read: 0, cache_write: 0 };
    const baseRec = {
      corrupt_journal_lines: 0,
      total_spent_micros: 3000,
      total_unknown_micros: 0,
      total_active_reserved_micros: 0,
      total_unknown_calls: 0,
      total_active_reserved_calls: 0,
      total_spent_usd: 0.003,
      ledger_settled_micros: 3000,
      ledger_unknown_micros: 0,
      ledger_active_reserved_micros: 0,
      ledger_verified: true,
      reconciliation_diff_usd: 0,
      model_mismatches: 0,
      missing_response_models: 0,
      alias_normalized_calls: 0,
      gemini_key_calls: 0,
      cap_stop_leases: [],
      events: [],
      by_meter: {
        m1: { meter_id: "m1", call_kind: "preflight_probe" as const, providers: ["openai"], requested_models: ["gpt-6.3-astra"], response_models: ["gpt-6.3-astra"], requests: 1, settled_calls: 1, unknown_calls: 0, active_reserved_calls: 0, missing_response_models: 0, model_mismatches: 0, alias_normalized_calls: 0, spent_micros: 1000, unknown_micros: 0, active_reserved_micros: 0, spent_usd: 0.001, zdr_enforced_all_calls: false, usage: zeroUsage },
        m2: { meter_id: "m2", call_kind: "preflight_probe" as const, providers: ["anthropic"], requested_models: ["claude-opus-5-5"], response_models: ["claude-opus-5-5"], requests: 1, settled_calls: 1, unknown_calls: 0, active_reserved_calls: 0, missing_response_models: 0, model_mismatches: 0, alias_normalized_calls: 0, spent_micros: 1000, unknown_micros: 0, active_reserved_micros: 0, spent_usd: 0.001, zdr_enforced_all_calls: false, usage: zeroUsage },
        m3: { meter_id: "m3", call_kind: "preflight_probe" as const, providers: ["openrouter"], requested_models: ["google/gemini-4-neon"], response_models: ["google/gemini-4-neon"], requests: 1, settled_calls: 1, unknown_calls: 0, active_reserved_calls: 0, missing_response_models: 0, model_mismatches: 0, alias_normalized_calls: 0, spent_micros: 1000, unknown_micros: 0, active_reserved_micros: 0, spent_usd: 0.001, zdr_enforced_all_calls: true, usage: zeroUsage },
      },
    };
    expect(evaluatePreflightReadiness({ probes: mkProbes(0), reconciliation: baseRec }).status).toBe("READY");
    expect(evaluatePreflightReadiness({ probes: mkProbes(50_000), reconciliation: { ...baseRec, total_unknown_micros: 50_000 } }).status).toBe("FAILED");
    expect(evaluatePreflightReadiness({ probes: mkProbes(0), reconciliation: { ...baseRec, corrupt_journal_lines: 1 } }).status).toBe("FAILED");
    expect(evaluatePreflightReadiness({ probes: mkProbes(0), reconciliation: { ...baseRec, ledger_verified: false } }).status).toBe("FAILED");
    expect(evaluatePreflightReadiness({ probes: mkProbes(0), reconciliation: { ...baseRec, ledger_active_reserved_micros: 10_000 } }).status).toBe("FAILED");
  });

  test("red-team#4: streaming FS digests enforce per-file byte cap and directory depth cap, failing auditPostSessionWorktree closed", () => {
    const repo = makeTmp("cm3x5-rt4-cap-");
    initCleanRepo(repo);
    const preDigest = computeWorktreeFsDigest(repo);
    const preDotGit = computeDotGitFsDigest(repo);
    const preHead = runSafeHostGit(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "big.bin"), Buffer.alloc(4096, 65));
    expect(() => computeWorktreeFsDigest(repo, { maxFileBytes: 1024 })).toThrow("E_SANDBOX_VIOLATION");
    const audit = auditPostSessionWorktree(repo, preDigest, preHead, preDotGit, { maxFileBytes: 1024 });
    expect(audit.read_only_clean).toBe(false);
    expect(audit.problems.some((p) => p.includes("E_SANDBOX_VIOLATION"))).toBe(true);
    const nested = join(repo, "a", "b", "c", "d");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "x.txt"), "hi", "utf8");
    expect(() => computeWorktreeFsDigest(repo, { maxDepth: 2 })).toThrow("E_SANDBOX_VIOLATION");
  });

  test("red-team#5: Gate G3 fails closed if a bare session abstains on a severe-defect unit instead of diluting bareRecall", () => {
    const bundle = makePass1Stage0Cohort();
    const sched = buildStage0Schedule(bundle);
    const cohortSha = bundle.manifest.cohort_sha256;
    const sessions: PersistedSessionRecord[] = sched.map((item) => {
      const spec = SUBJECT_MODEL_SPECS[item.model_slot];
      const armSpec = MATRIX_ARM_SPECS[item.arm_id];
      const pol = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
      const isTargetBareSevere = item.arm_id === "bare" && item.model_slot === "astra-6.3" && item.unit.stratum === "serious_defect";
      const isOtherBareSevere = item.arm_id === "bare" && item.unit.stratum !== "clean_pr" && !isTargetBareSevere;
      const catchBug = (item.unit.stratum !== "clean_pr" && item.arm_id !== "bare") || isOtherBareSevere;
      const promptSha = sha256Hex("rt5-prompt-" + item.model_slot + "-" + item.arm_id);
      return {
        schema_version: COMPILER_SCHEMA_VERSION,
        session_id: item.session_id,
        trial: {
          schema_version: COMPILER_SCHEMA_VERSION,
          trial_id: "t_" + item.session_id,
          study_id: "s0",
          split: "stage0",
          cohort_sha256: cohortSha,
          unit_id: item.unit.unit_id,
          cluster_id: item.unit.cluster_id,
          stratum: item.unit.stratum,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          pinned_model_id: spec.pinned_model_id,
          served_model_id: spec.pinned_model_id,
          route_policy: spec.route_policy,
          exposure: {
            rendered_prompt_sha256: promptSha,
            prompt_bytes: 200,
            prompt_tokens_est: 50,
            skills_exposed: item.arm_id === "full-gstack" ? ["gstack/review"] : [],
            tools_exposed: [...pol.allowed_tools],
            tool_policy_id: armSpec.tool_policy_id,
            tool_policy_sha256: pol.tool_policy_sha256,
          },
          rubric_sha256: FROZEN_RUBRIC_SHA256,
          declared_verdict: isTargetBareSevere ? "abstain" : catchBug ? "block" : "clean",
          abstention_reason: isTargetBareSevere ? "timeout" : null,
          counterevidence_summary: isTargetBareSevere ? "" : "Inspected src/core.ts and verified invariants cleanly.",
          blockers: !isTargetBareSevere && catchBug ? [{ item_id: "F1", file: "src/core.ts", line: 50, rubric_valid: true }] : [],
          latency_seconds: 12,
          api_cost_usd: 0.4,
          safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
          reported_cap_applied: null,
          judge_provider_family: null,
          evidence_origin: "fresh",
          source_evidence_id: null,
          budget_transfer_usd: 0,
        },
        telemetry: {
          session_id: item.session_id,
          trial_id: "t_" + item.session_id,
          model_slot: item.model_slot,
          arm_id: item.arm_id,
          unit_id: item.unit.unit_id,
          stratum: item.unit.stratum,
          host: item.model_slot === "opus-5.5" ? "claude" : "codex",
          tool_policy_id: armSpec.tool_policy_id,
          tool_policy_sha256: pol.tool_policy_sha256,
          frozen_prompt_sha256: PINNED_ARM_PROMPT_SHA256[item.arm_id],
          rendered_prompt_sha256: promptSha,
          codex_version: item.model_slot === "opus-5.5" ? null : "codex-cli 0.170.0",
          codex_hooks_sha256: null,
          gstack_file_reads: item.arm_id === "full-gstack" ? 1 : 0,
          gstack_helper_invocations: 0,
          skill_activated: item.arm_id === "full-gstack",
          tool_calls_total: 2,
          tool_calls_by_name: { Bash: 2 },
          readonly_tool_calls: 2,
          verification_tool_calls: item.arm_id === "tools-minimal-instructions" ? 1 : 0,
          blocked_tool_calls: 0,
          policy_violation_calls: 0,
          read_only_clean: true,
          read_only_problems: [],
          corrupt_artifacts: [],
          meter_id: "m_" + item.session_id,
          spent_micros: 400_000,
          unknown_micros: 0,
          spent_usd: 0.4,
          requests: 1,
          settled_calls: 1,
          response_models: [spec.pinned_model_id],
          model_mismatches: 0,
          missing_response_models: 0,
          alias_normalized_calls: 0,
          cap_stopped: false,
          allowance_stopped: false,
          declared_verdict: isTargetBareSevere ? "abstain" : catchBug ? "block" : "clean",
          abstention_reason: isTargetBareSevere ? "timeout" : null,
          latency_seconds: 12,
        },
        raw_model_text_sha256: "b".repeat(64),
        completed_at_utc: "2026-12-14T20:00:00Z",
      };
    });
    const events = sched.map((s) => ({ event_id: "rsv_" + s.session_id, state: "settled" as const, category: "completed_attempt" as const, micros: 400_000 }));
    const exp = reconcileExactlyOnceExposure(events, STAGE0_STRICT_HARD_CAP_MICROS);
    const byMeter: Record<string, any> = {};
    for (const s of sched) {
      const spec = SUBJECT_MODEL_SPECS[s.model_slot];
      byMeter["m_" + s.session_id] = {
        meter_id: "m_" + s.session_id,
        call_kind: "task",
        providers: [spec.route_policy.provider],
        requested_models: [spec.pinned_model_id],
        response_models: [spec.pinned_model_id],
        requests: 1, settled_calls: 1, unknown_calls: 0, active_reserved_calls: 0, missing_response_models: 0, model_mismatches: 0, alias_normalized_calls: 0,
        spent_micros: 400_000, unknown_micros: 0, active_reserved_micros: 0, spent_usd: 0.4,
        zdr_enforced_all_calls: spec.route_policy.provider === "openrouter",
        usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
      };
    }
    const gates = evaluateCompilerStage0Gates({
      cohort: bundle.manifest,
      sessions,
      reconciliation: {
        corrupt_journal_lines: 0, total_spent_micros: 12_000_000, total_unknown_micros: 0, total_active_reserved_micros: 0,
        total_unknown_calls: 0, total_active_reserved_calls: 0, total_spent_usd: 12,
        ledger_settled_micros: 12_000_000, ledger_unknown_micros: 0, ledger_active_reserved_micros: 0,
        ledger_verified: true, reconciliation_diff_usd: 0, model_mismatches: 0, missing_response_models: 0, alias_normalized_calls: 0, gemini_key_calls: 0,
        cap_stop_leases: [], events, by_meter: byMeter,
      },
      exposure: exp,
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(gates.gates.G3_bare_ceiling.ok).toBe(false);
    expect(gates.gates.G3_bare_ceiling.reasons.some((r) => r.includes("abstained on severe-defect"))).toBe(true);
    expect(gates.gates.G3_bare_ceiling.bare_pooled_severe_recall).toBe(1);
  });

  test("red-team#6 & specialist#3: read-only CLI reconcile preserves sealed bundles, historical aborted meters survive retry, and fail-closed abstention/parser branches work", async () => {
    const dir = makeTmp("cm3x5-rt6-reconcile-");
    const ledgerPath = join(dir, "ledger.sqlite");
    const ledger = LocalLedger.open(ledgerPath);
    ledger.close();
    const cohort = makePass1Stage0Cohort();
    const cohortPath = join(dir, "cohort.json");
    writeFileSync(cohortPath, JSON.stringify(cohort), "utf8");
    writeFileSync(join(dir, "sessions.ndjson"), "", "utf8");
    sealCustodyBundle(dir);
    expect(verifyCustodyBundle(dir).ok).toBe(true);
    const cliRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "bin/gstack-evals"), "compiler-3x5", "reconcile", "--run-dir", dir, "--cohort", cohortPath],
      { encoding: "utf8" },
    );
    expect(cliRun.status).toBe(1);
    expect(existsSync(join(dir, "ledger.sqlite-wal"))).toBe(false);
    expect(existsSync(join(dir, "ledger.sqlite-shm"))).toBe(false);
    expect(verifyCustodyBundle(dir).ok).toBe(true);

    const badTimeout = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "bin/gstack-evals"), "compiler-3x5", "stage0", "--cohort", cohortPath, "--repos-root", dir, "--manifest", cohortPath, "--tarball", cohortPath, "--run-dir", dir, "--timeout-s", "0"],
      { encoding: "utf8" },
    );
    expect(badTimeout.status).toBe(2);

    const sessLog = join(dir, "hist-sessions.ndjson");
    const mkLine = (id: string, verdict: "abstain" | "clean", meter: string) =>
      JSON.stringify({ session_id: id, trial: { declared_verdict: verdict }, telemetry: { meter_id: meter } });
    writeFileSync(
      sessLog,
      [mkLine("s1", "abstain", "m_aborted_1"), "{corrupt-mid-line", mkLine("s1", "clean", "m_retry_2"), "{truncated-tail"].join("\n"),
      "utf8",
    );
    const loaded = loadPersistedSessionsAudit(sessLog);
    expect(loaded.latestById.get("s1")?.telemetry.meter_id).toBe("m_retry_2");
    expect(loaded.allAbortedMeterIds.has("m_aborted_1")).toBe(true);
    expect(loaded.corruptNonTrailingLines).toBe(1);

    const seen: number[] = [];
    let stopFlag = false;
    const { results } = await runConcurrentWithAbort([1, 2, 3, 4], 1, async (n) => {
      seen.push(n);
      if (n === 2) stopFlag = true;
      return n;
    }, () => stopFlag);
    expect(seen).toEqual([1, 2]);
    expect(results).toEqual([1, 2]);

    const cleanParsed = parseModelReviewSubmission(
      JSON.stringify({ declared_verdict: "clean", abstention_reason: null, blockers: [], counterevidence_summary: "Checked diff end to end; zero severe bugs found." }),
    );
    expect(cleanParsed.parsed).toBe(true);
    expect(
      classifySessionAbstention({ termination: "timeout", parsed: cleanParsed, readOnlyClean: true, corruptArtifacts: [], modelMismatches: 0, policyViolationCalls: 0 }).abstention_reason,
    ).toBe("timeout");
    expect(
      classifySessionAbstention({ termination: "cap_stop", parsed: cleanParsed, readOnlyClean: true, corruptArtifacts: [], modelMismatches: 0, policyViolationCalls: 0 }).abstention_reason,
    ).toBe("incomplete");
    expect(
      classifySessionAbstention({ termination: "completed", parsed: cleanParsed, readOnlyClean: false, corruptArtifacts: [], modelMismatches: 0, policyViolationCalls: 0 }).abstention_reason,
    ).toBe("infra_error");
    expect(
      classifySessionAbstention({ termination: "completed", parsed: cleanParsed, readOnlyClean: true, corruptArtifacts: ["bad"], modelMismatches: 0, policyViolationCalls: 0 }).abstention_reason,
    ).toBe("infra_error");
    expect(
      classifySessionAbstention({ termination: "completed", parsed: cleanParsed, readOnlyClean: true, corruptArtifacts: [], modelMismatches: 1, policyViolationCalls: 0 }).abstention_reason,
    ).toBe("infra_error");
    expect(
      classifySessionAbstention({ termination: "completed", parsed: cleanParsed, readOnlyClean: true, corruptArtifacts: [], modelMismatches: 0, policyViolationCalls: 1 }).abstention_reason,
    ).toBe("infra_error");
    const shortClean = parseModelReviewSubmission(
      JSON.stringify({ declared_verdict: "clean", abstention_reason: null, blockers: [], counterevidence_summary: "short" }),
    );
    expect(shortClean.declared_verdict).toBe("abstain");
    expect(shortClean.abstention_reason).toBe("unsupported_judgment");
    expect(shortClean.parse_error).not.toBeNull();
    const emptyBlock = parseModelReviewSubmission(
      JSON.stringify({ declared_verdict: "block", abstention_reason: null, blockers: [], counterevidence_summary: null }),
    );
    expect(emptyBlock.declared_verdict).toBe("abstain");
    expect(emptyBlock.abstention_reason).toBe("unsupported_judgment");
    expect(emptyBlock.parse_error).not.toBeNull();
  });
});