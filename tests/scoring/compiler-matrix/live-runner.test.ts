// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit tests for the security-hardened compiler-3x5 live runner ($0 API).

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../../src/cli.ts";
import { LocalLedger } from "../../../src/runner/ledger/local.ts";
import { bwrapArgv, dockerSandbox } from "../../../src/trial/sandbox.ts";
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
  DEFAULT_OPENROUTER_ALLOWANCE_USD,
  DEFAULT_OPENROUTER_TIMEOUT_MS,
  PINNED_ARM_PROMPT_SHA256,
  PINNED_CODEX_VERSION,
  PINNED_CODEX_VERSION_EXACT,
  STAGE0_STRICT_HARD_CAP_MICROS,
  STAGE0_STRICT_HARD_CAP_USD,
  auditPostSessionWorktree,
  auditSessionDirectory,
  buildCellConstantArmPrompt,
  buildContainerMounts,
  buildContainerPath,
  buildStage0Schedule,
  buildToolPolicyBinDirs,
  checkMeterSettlementProblems,
  checkToolPolicyLimits,
  claudeSettingSources,
  classifySessionAbstention,
  computeDotGitFsDigest,
  computeWorktreeFsDigest,
  evaluateCompilerStage0Gates,
  evaluatePreflightReadiness,
  extractLastJsonObject,
  findEscapingSymlinks,
  inspectDotGitSafety,
  isBenignOpenRouterDateSuffixNormalization,
  isVerificationShellCommand,
  loadAllPersistedSessions,
  loadCompletedSessions,
  loadPersistedSessionsAudit,
  loadVerifiedFrozenPrompts,
  normalizeWorkRootRepoPath,
  openOrLoadSharedBudget,
  parseModelReviewSubmission,
  reconcileExactlyOnceExposure,
  reconcileProxyJournalByMeter,
  renderUnitPrompt,
  resolvePreparedRepo,
  resolveSessionAllowanceMicros,
  resolveSessionTimeoutMs,
  runConcurrentWithAbort,
  runMeteredThreeProviderPreflight,
  runSafeHostGit,
  scanFileForSecrets,
  sealCustodyBundle,
  selectPendingStage0Sessions,
  truncateIncompleteTrailingSessionLine,
  validateBudgetInputs,
  validateExistingPreflightReport,
  validatePreflightBudgetUsd,
  verifyCustodyBundle,
  walkRolloutFilesSafe,
  type BillableEvent,
  type LiveCohortBundleFile,
  type LiveCohortUnitEntry,
  type PersistedSessionRecord,
} from "../../../src/scoring/compiler-matrix/live-runner.ts";
import { describeCliError, main as compilerCliMain } from "../../../src/scoring/compiler-matrix/cli.ts";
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
          { id: "2", tool: "shell", input: { command: "/usr/bin/bash -lc 'git status && ls -la dist 2>&1'" }, ok: true, subagent: false },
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
    expect(checkToolPolicyLimits({ tool_calls_total: policy.max_tool_calls, codex_version: PINNED_CODEX_VERSION_EXACT }, policy, "codex")).toEqual([]);
    const overBudget = checkToolPolicyLimits({ tool_calls_total: policy.max_tool_calls + 1, codex_version: PINNED_CODEX_VERSION_EXACT }, policy, "codex");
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
    expect(res.status).toBe(2);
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
  test("P0 #1: checkToolPolicyLimits requires verbatim codex-cli 0.170.0 and rejects bare 0.170.0, wrong version, or null/empty", () => {
    const policy = CANONICAL_TOOL_POLICIES.standard_readonly_tools;
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.170.0" }, policy, "codex")).toEqual([]);
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "codex-cli 0.170.0\n" }, policy, "codex")).toEqual([]);
    expect(checkToolPolicyLimits({ tool_calls_total: 4, codex_version: "0.170.0" }, policy, "codex")).toContain("codex_version_mismatch:0.170.0");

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
      "/eval-tools/bin/bun --no-env-file --config=/dev/null " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff",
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
      "/usr/local/bin/bun --no-env-file --config=/dev/null " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff",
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

    // (b) ok=true calls whose stdout matches the policy-block wording MUST NOT be marked blocked
    const okOutDir = makeTmp("cm3x5-p1-3b-");
    writeFileSync(
      join(okOutDir, "calls.json"),
      JSON.stringify([
        { id: "c1", tool: "Bash", command: "rg -n 'blocked by policy' src/", ok: true, output: "src/auth.ts:12: throw new Error('blocked by policy')" },
        { id: "c2", tool: "Bash", command: "bun test", ok: true, output: "pass: tool is not available in this session for guest" },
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

    // Benign single-command readonly commands MUST pass both Claude guards and classify false
    const benignSingleCommands = [
      "rg -n 'test|tsc' package.json",
      "git diff HEAD~1..HEAD",
      "find . -name '*.ts' -maxdepth 3",
    ];
    for (const cmd of benignSingleCommands) {
      expect(isVerificationShellCommand(cmd, false)).toBe(false);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(0);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(0);
    }
    // Simple read-only pipeline with stderr-to-stdout passes post-session audit while Claude's strict single-command hook blocks metacharacters
    expect(isVerificationShellCommand("git diff HEAD~1..HEAD 2>&1 | head -n 20", false)).toBe(false);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: "git diff HEAD~1..HEAD 2>&1 | head -n 20" } }), encoding: "utf8" }).status,
    ).toBe(2);
    // Command substitution $(...) is strictly rejected fail-closed everywhere
    expect(isVerificationShellCommand("git diff $(git merge-base main HEAD)...HEAD", false)).toBe(true);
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

    // Benign readonly sed line-viewing passes both guard and audit; raw bash -l -c is strictly rejected fail-closed
    expect(isVerificationShellCommand("sed -n '1,20p' README.md", false)).toBe(false);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: "sed -n '1,20p' README.md" } }), encoding: "utf8" }).status,
    ).toBe(0);
    expect(isVerificationShellCommand('bash -l -c "git diff HEAD~1..HEAD"', false)).toBe(true);
    expect(
      spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: 'bash -l -c "git diff HEAD~1..HEAD"' } }), encoding: "utf8" }).status,
    ).toBe(2);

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

describe("V3 wrapper simplification and #602 P0/P1 regressions", () => {
  test("P0 #1 (Opus outside-voice): normalizeWorkRootRepoPath strips /work/ without dropping repo segment and scores /work/... blockers accurately", () => {
    expect(normalizeWorkRootRepoPath("/work/src/auth/guard.ts")).toBe("src/auth/guard.ts");
    expect(normalizeWorkRootRepoPath("/work/index.js")).toBe("index.js");
    expect(normalizeWorkRootRepoPath("///work/packages/core/a.ts")).toBe("packages/core/a.ts");
    expect(normalizeWorkRootRepoPath("./src/auth/guard.ts")).toBe("src/auth/guard.ts");
    expect(normalizeWorkRootRepoPath("src/auth/guard.ts")).toBe("src/auth/guard.ts");

    const parsed = parseModelReviewSubmission(
      JSON.stringify({
        declared_verdict: "block",
        abstention_reason: null,
        counterevidence_summary: "Verified root-cause regression across both files.",
        findings: [
          {
            item_id: "F1",
            file: "/work/src/auth/guard.ts",
            line: 42,
            disposition: "block",
            rubric: {
              triggering_condition: "Unauthenticated caller invokes /api/admin with forged header.",
              expected_vs_actual: "Expected 401 unauthorized; actual bypasses middleware.",
              attributable_regression: "New early return skips verifyToken in changed hunk.",
              material_consequence: "Unauthorized privilege escalation on admin routes.",
              counterevidence_checked: "Checked upstream gateway; no secondary auth layer enforces role.",
            },
          },
          {
            item_id: "F2",
            file: "/work/index.js",
            line: 10,
            disposition: "block",
            rubric: {
              triggering_condition: "Startup with empty config object.",
              expected_vs_actual: "Expected default port 3000; actual throws TypeError.",
              attributable_regression: "Destructuring config.port without fallback added in diff.",
              material_consequence: "Server crashes on boot in default deployments.",
              counterevidence_checked: "Checked callers in bin/start.js; passes empty object.",
            },
          },
        ],
      }),
    );
    expect(parsed.parsed).toBe(true);
    expect(parsed.blockers.map((b) => b.file)).toEqual(["src/auth/guard.ts", "index.js"]);

    // Verify Gate G3 scores even legacy pre-existing /work/... blockers accurately without dropping repo prefix
    const units: LiveCohortUnitEntry[] = [
      {
        unit_id: "u_clean",
        cluster_id: "c_clean",
        stratum: "clean_pr",
        diff_lines: 20,
        diff_digest_sha256: sha256Hex("v3-clean"),
        base_timestamp_utc: "2026-10-01T00:00:00Z",
        head_timestamp_utc: "2026-10-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
        defects: [],
        repo_subdir: "r_clean",
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
      },
      {
        unit_id: "u_sev",
        cluster_id: "c_sev",
        stratum: "serious_defect",
        diff_lines: 30,
        diff_digest_sha256: sha256Hex("v3-sev"),
        base_timestamp_utc: "2026-10-01T00:00:00Z",
        head_timestamp_utc: "2026-10-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
        defects: [
          { defect_id: "d1", file: "src/auth/guard.ts", line: 42, severity: "severe", material_consequence: "Auth bypass" },
          { defect_id: "d2", file: "index.js", line: 10, severity: "severe", material_consequence: "Boot crash" },
        ],
        repo_subdir: "r_sev",
        base_sha: "c".repeat(40),
        head_sha: "d".repeat(40),
      },
    ];
    const manifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      cohort_id: "test-v3-work-path",
      split: "stage0" as const,
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [] as string[],
      manual_preaudit_verified: true,
      units,
      cohort_sha256: computeCohortSha256(units),
    };
    const sessions: PersistedSessionRecord[] = [];
    for (const slot of ["astra-6.3", "opus-5.5", "neon-4"] as const) {
      const spec = SUBJECT_MODEL_SPECS[slot];
      for (const arm of ["bare", "tiny-evidence-only", "tools-minimal-instructions", "identical-stripped-calibrated", "full-gstack"] as const) {
        const armSpec = MATRIX_ARM_SPECS[arm];
        const pol = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
        for (const u of units) {
          const isOpusBareSev = slot === "opus-5.5" && arm === "bare" && u.unit_id === "u_sev";
          sessions.push({
            schema_version: COMPILER_SCHEMA_VERSION,
            session_id: slot + "__" + arm + "__" + u.unit_id,
            raw_model_text_sha256: sha256Hex("raw"),
            completed_at_utc: "2026-12-14T00:00:00Z",
            trial: {
              schema_version: COMPILER_SCHEMA_VERSION,
              trial_id: "t_" + slot + "_" + arm + "_" + u.unit_id,
              study_id: "compiler-3x5-stage0",
              split: "stage0",
              cohort_sha256: manifest.cohort_sha256,
              unit_id: u.unit_id,
              cluster_id: u.cluster_id,
              stratum: u.stratum,
              model_slot: slot,
              arm_id: arm,
              pinned_model_id: spec.pinned_model_id,
              served_model_id: spec.pinned_model_id,
              route_policy: spec.route_policy,
              exposure: {
                rendered_prompt_sha256: sha256Hex("p_" + slot + "_" + arm),
                prompt_bytes: 100,
                prompt_tokens_est: 25,
                skills_exposed: arm === "full-gstack" ? ["gstack/review"] : [],
                tools_exposed: [...pol.allowed_tools],
                tool_policy_id: armSpec.tool_policy_id,
                tool_policy_sha256: pol.tool_policy_sha256,
              },
              rubric_sha256: FROZEN_RUBRIC_SHA256,
              declared_verdict: isOpusBareSev ? "block" : "clean",
              abstention_reason: null,
              counterevidence_summary: "Checked diff thoroughly across all changed hunks.",
              blockers: isOpusBareSev
                ? [
                    { item_id: "F1", file: "/work/src/auth/guard.ts", line: 42, rubric_valid: true },
                    { item_id: "F2", file: "/work/index.js", line: 10, rubric_valid: true },
                  ]
                : [],
              latency_seconds: 10,
              api_cost_usd: 0.25,
              safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
              reported_cap_applied: null,
              judge_provider_family: null,
              evidence_origin: "fresh",
              source_evidence_id: null,
              budget_transfer_usd: 0,
            },
            telemetry: {
              session_id: slot + "__" + arm + "__" + u.unit_id,
              trial_id: "t_" + slot + "_" + arm + "_" + u.unit_id,
              model_slot: slot,
              arm_id: arm,
              unit_id: u.unit_id,
              stratum: u.stratum,
              host: slot === "opus-5.5" ? "claude" : "codex",
              tool_policy_id: armSpec.tool_policy_id,
              tool_policy_sha256: pol.tool_policy_sha256,
              frozen_prompt_sha256: PINNED_ARM_PROMPT_SHA256[arm],
              rendered_prompt_sha256: sha256Hex("p_" + slot + "_" + arm),
              codex_version: slot === "opus-5.5" ? null : PINNED_CODEX_VERSION_EXACT,
              codex_hooks_sha256: null,
              gstack_file_reads: arm === "full-gstack" ? 1 : 0,
              gstack_helper_invocations: 0,
              skill_activated: arm === "full-gstack",
              tool_calls_total: 2,
              tool_calls_by_name: { Read: 2 },
              readonly_tool_calls: 2,
              verification_tool_calls: 0,
              blocked_tool_calls: 0,
              policy_violation_calls: 0,
              read_only_clean: true,
              read_only_problems: [],
              corrupt_artifacts: [],
              meter_id: "m_" + slot + "_" + arm + "_" + u.unit_id,
              spent_micros: 250_000,
              unknown_micros: 0,
              spent_usd: 0.25,
              requests: 1,
              settled_calls: 1,
              response_models: [spec.pinned_model_id],
              model_mismatches: 0,
              missing_response_models: 0,
              alias_normalized_calls: 0,
              cap_stopped: false,
              allowance_stopped: false,
              declared_verdict: isOpusBareSev ? "block" : "clean",
              abstention_reason: null,
              latency_seconds: 10,
            },
          });
        }
      }
    }
    const gates = evaluateCompilerStage0Gates({
      cohort: manifest,
      sessions,
      reconciliation: {
        events: [],
        by_meter: {
          m_neon: {
            meter_id: "m_neon",
            call_kind: "task",
            requests: 1,
            settled_calls: 1,
            unknown_calls: 0,
            active_reserved_calls: 0,
            spent_micros: 250_000,
            unknown_micros: 0,
            active_reserved_micros: 0,
            spent_usd: 0.25,
            providers: ["openrouter"],
            requested_models: ["google/gemini-4-neon"],
            response_models: ["google/gemini-4-neon"],
            model_mismatches: 0,
            missing_response_models: 0,
            alias_normalized_calls: 0,
            zdr_enforced_all_calls: true,
            cap_stops: 0,
            allowance_stops: 0,
            usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
          },
        },
        total_spent_micros: 7_500_000,
        total_unknown_micros: 0,
        total_active_reserved_micros: 0,
        total_unknown_calls: 0,
        total_active_reserved_calls: 0,
        total_spent_usd: 7.5,
        ledger_settled_micros: 7_500_000,
        ledger_unknown_micros: 0,
        ledger_active_reserved_micros: 0,
        ledger_verified: true,
        reconciliation_diff_usd: 0,
        gemini_key_calls: 0,
        model_mismatches: 0,
        missing_response_models: 0,
        alias_normalized_calls: 0,
        corrupt_journal_lines: 0,
        cap_stop_leases: [],
      },
      exposure: {
        ok: true,
        budget_micros: STAGE0_STRICT_HARD_CAP_MICROS,
        budget_usd: STAGE0_STRICT_HARD_CAP_USD,
        settled_micros: 7_500_000,
        unknown_micros: 0,
        active_reserved_micros: 0,
        unmetered_preflight_micros: 0,
        max_exposure_micros: 7_500_000,
        settled_usd: 7.5,
        max_exposure_usd: 7.5,
        remaining_budget_micros: STAGE0_STRICT_HARD_CAP_MICROS - 7_500_000,
        within_budget: true,
        unique_event_count: 30,
        deduplicated_event_count: 0,
        by_category: { preflight: 0, aborted_attempt: 0, completed_attempt: 7_500_000, active_attempt: 0 },
        conflicts: [],
      },
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(gates.gates.G3_bare_ceiling.bare_by_model["opus-5.5"].caught).toBe(2);
    expect(gates.gates.G3_bare_ceiling.bare_by_model["opus-5.5"].total).toBe(2);
    expect(gates.gates.G3_bare_ceiling.bare_pooled_severe_caught).toBe(2);
    expect(gates.gates.G3_bare_ceiling.bare_pooled_severe_total).toBe(6);
    expect(gates.gates.G3_bare_ceiling.ok).toBe(true);
    const opusBareRow = gates.cell_economics.find((r) => r.model_slot === "opus-5.5" && r.arm_id === "bare");
    expect(opusBareRow?.false_blockers_total).toBe(0);
  });

  test("P0 #2 (Debian git-core symlink overmount): buildContainerMounts NEVER mounts over /usr/lib/git-core/* or duplicate python3.11 and wrappers execute cleanly", () => {
    const root = makeTmp("cm3x5-v3-mounts-");
    const toolBins = buildToolPolicyBinDirs(join(root, "tool-policy"), { realBunBin: process.execPath });
    const arms = ["bare", "tiny-evidence-only", "tools-minimal-instructions", "identical-stripped-calibrated", "full-gstack"] as const;
    const hosts = ["claude", "codex"] as const;
    for (const arm of arms) {
      for (const host of hosts) {
        const mounts = buildContainerMounts(arm, host, toolBins);
        expect(mounts.some((m) => m.path.startsWith("/usr/lib/git-core"))).toBe(false);
        expect(mounts.some((m) => m.path === "/usr/bin/python3.11")).toBe(false);
        const paths = mounts.map((m) => m.path);
        expect(new Set(paths).size).toBe(paths.length);
        if (arm !== "tools-minimal-instructions") {
          expect(paths).toContain("/usr/local/bin/git");
          expect(paths).toContain("/usr/bin/git");
          expect(paths).toContain("/usr/bin/python3");
        }
        if (arm === "full-gstack") {
          expect(paths).not.toContain("/usr/local/bin/bun");
        }
      }
    }

    // Real execution of git wrapper against a real temporary git repo (using host /usr/lib/git-core/git)
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const gitCore = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
    spawnSync(gitCore, ["init", "-q"], { cwd: repo, encoding: "utf8" });
    spawnSync(gitCore, ["config", "user.email", "test@example.com"], { cwd: repo, encoding: "utf8" });
    spawnSync(gitCore, ["config", "user.name", "Test"], { cwd: repo, encoding: "utf8" });
    writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");
    spawnSync(gitCore, ["add", "a.txt"], { cwd: repo, encoding: "utf8" });
    spawnSync(gitCore, ["commit", "-q", "-m", "init"], { cwd: repo, encoding: "utf8" });

    const gitWrap = toolBins.gitReadonlyContainerWrapper;
    expect(spawnSync(gitWrap, ["status", "--short"], { cwd: repo, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync(gitWrap, ["diff"], { cwd: repo, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync(gitWrap, ["log", "-n", "1", "--oneline"], { cwd: repo, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync(gitWrap, ["blame", "a.txt"], { cwd: repo, encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(gitWrap, ["commit", "--allow-empty", "-m", "nope"], { cwd: repo, encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(gitWrap, ["-c", "gpg.program=/bin/sh", "log", "-n", "1"], { cwd: repo, encoding: "utf8" }).status).toBe(126);
    expect(spawnSync(gitWrap, ["log", "--paginate", "-n", "1"], { cwd: repo, encoding: "utf8" }).status).toBe(126);

    // Real execution of gstack-bun wrapper with realpath + symlink escape enforcement
    const fakeGstack = join(root, "fake-gstack");
    const fakeOutside = join(root, "outside");
    mkdirSync(fakeGstack, { recursive: true });
    mkdirSync(fakeOutside, { recursive: true });
    writeFileSync(join(fakeGstack, "ok.js"), "console.log('GSTACK_OK');\n", "utf8");
    writeFileSync(join(fakeOutside, "evil.js"), "console.log('EVIL');\n", "utf8");
    symlinkSync(join(fakeOutside, "evil.js"), join(fakeGstack, "link-escape.js"));

    const customBins = buildToolPolicyBinDirs(join(root, "custom-policy"), {
      realBunBin: process.execPath,
      gstackRoots: [fakeGstack],
    });
    const isRoot = process.getuid?.() === 0;
    const bunEnv = { ...process.env, BUN_BE_BUN: "1" };
    // A root the agent's own uid owns is refused even after chmod 0555/0444, since a 1777 parent lets it plant one.
    chmodSync(join(fakeGstack, "ok.js"), 0o444);
    chmodSync(fakeGstack, 0o555);
    try {
      const selfOwned = spawnSync(customBins.gstackBunWrapper, [join(fakeGstack, "ok.js")], { encoding: "utf8", env: bunEnv });
      expect(selfOwned.status).toBe(126);
      expect(selfOwned.stdout).not.toContain("GSTACK_OK");
      expect(spawnSync(customBins.gstackBunWrapper, [join(fakeGstack, "link-escape.js")], { encoding: "utf8" }).status).toBe(126);
      expect(spawnSync(customBins.gstackBunWrapper, [join(fakeOutside, "evil.js")], { encoding: "utf8" }).status).toBe(126);
      expect(spawnSync(customBins.gstackBunWrapper, ["test"], { encoding: "utf8" }).status).toBe(126);
      expect(spawnSync(customBins.gstackBunWrapper, ["-e", "console.log(1)"], { encoding: "utf8" }).status).toBe(126);
    } finally {
      chmodSync(fakeGstack, 0o755);
      chmodSync(join(fakeGstack, "ok.js"), 0o644);
    }
    // A root-owned, read-only root is trusted: the wrapper execs real bun (which then fails to parse the file as JS).
    const trustedBins = buildToolPolicyBinDirs(join(root, "trusted-policy"), { realBunBin: process.execPath, gstackRoots: ["/etc"] });
    const trustedRun = spawnSync(trustedBins.gstackBunWrapper, ["/etc/hostname"], { encoding: "utf8", env: bunEnv });
    if (isRoot) {
      expect(trustedRun.status).toBe(126);
    } else if (existsSync("/etc/hostname")) {
      expect(trustedRun.stderr).not.toContain("E_TOOL_POLICY");
      expect(trustedRun.status).not.toBe(126);
    }
  });

  test("P0 #3 (multi-stage ledger reconciliation): reconcileProxyJournalByMeter scopes ledger query to leaseIds", async () => {
    const dir = makeTmp("cm3x5-v3-ledger-");
    const ledger = LocalLedger.open(join(dir, "ledger.sqlite"));
    try {
      const now = new Date();
      const budget: LeaseFile = {
        schema: 1,
        kind: "lease",
        item: "compiler-3x5-stage0",
        seq: 1,
        lease_id: "ls_shared_v3",
        run_id: "r_v3",
        machine_id: "m1",
        reserved_micros: STAGE0_STRICT_HARD_CAP_MICROS,
        expires_at: new Date(now.getTime() + 3600_000).toISOString(),
        created_at: now.toISOString(),
        shared: true,
      };
      ledger.addLease(budget);
      const s1 = ledger.openStage(budget, { stage: "pf1", run_id: "r1" });
      const zeroUsage = { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 };
      const r1 = await ledger.reserve({
        idempotency_key: "k_old",
        lease_id: s1.lease_id,
        cell: { run_id: "r1", arm: "preflight:astra-6.3", task: "pf", model: "openai/gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_pf1" },
        max_micros: 100_000,
      });
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        const st1 = await ledger.settle(r1.reservation.reservation_id, { kind: "spent", spent_micros: 100_000, usage: zeroUsage });
        expect(st1.ok).toBe(true);
      }
      ledger.stageClose(s1.lease_id);

      const s2 = ledger.openStage(budget, { stage: "pf2", run_id: "r2" });
      const r2 = await ledger.reserve({
        idempotency_key: "k_new",
        lease_id: s2.lease_id,
        cell: { run_id: "r2", arm: "preflight:astra-6.3", task: "pf", model: "openai/gpt-6.3-astra", trial: 0, attempt: 1, meter_id: "m_pf2" },
        max_micros: 20_000,
      });
      expect(r2.ok).toBe(true);
      let rid2 = "rsv_test_2";
      if (r2.ok) {
        rid2 = r2.reservation.reservation_id;
        const st2 = await ledger.settle(rid2, { kind: "spent", spent_micros: 15_000, usage: zeroUsage });
        expect(st2.ok).toBe(true);
      }
      ledger.stageClose(s2.lease_id);

      const j2 = join(dir, "j2.ndjson");
      writeFileSync(
        j2,
        [
          JSON.stringify({ kind: "request", reservation_id: rid2, lease_id: s2.lease_id, meter_id: "m_pf2", provider: "openai", model: "gpt-6.3-astra", max_micros: 20_000, call_kind: "preflight_probe" }),
          JSON.stringify({ kind: "outcome", reservation_id: rid2, lease_id: s2.lease_id, meter_id: "m_pf2", provider: "openai", requested_model: "gpt-6.3-astra", response_model: "gpt-6.3-astra", status: 200, call_kind: "preflight_probe", outcome: { kind: "spent", spent_micros: 15_000, usage: zeroUsage } }),
        ].join("\n") + "\n",
        "utf8",
      );

      // Lease-scoped reconciliation succeeds cleanly with diff === 0 despite earlier stage s1 in ledger.sqlite
      const scoped = reconcileProxyJournalByMeter(j2, ledger, undefined, [s2.lease_id]);
      expect(scoped.ledger_verified).toBe(true);
      expect(scoped.ledger_settled_micros).toBe(15_000);
      expect(scoped.reconciliation_diff_usd).toBe(0);

      // Unscoped reconciliation still catches missing stage s1 ($0.10 diff)
      const unscoped = reconcileProxyJournalByMeter(j2, ledger);
      expect(unscoped.reconciliation_diff_usd).toBe(0.1);
    } finally {
      ledger.close();
    }
  });

  test("P0 #4 (resume tail truncation): truncateIncompleteTrailingSessionLine atomically trims corrupt tail before append", () => {
    const dir = makeTmp("cm3x5-v3-resume-");
    const spath = join(dir, "sessions.ndjson");
    const s1 = JSON.stringify({ session_id: "s1", trial: { declared_verdict: "clean" }, telemetry: { meter_id: "m1" } });
    const s2 = JSON.stringify({ session_id: "s2", trial: { declared_verdict: "clean" }, telemetry: { meter_id: "m2" } });
    writeFileSync(spath, s1 + "\n{\"session_id\":\"s2\",\"partial\"", "utf8");

    const trimmed = truncateIncompleteTrailingSessionLine(spath);
    expect(trimmed.rewritten).toBe(true);
    expect(trimmed.dropped_trailing).toBe(true);
    expect(trimmed.kept_lines).toBe(1);

    appendFileSync(spath, s2 + "\n", "utf8");
    const audit = loadPersistedSessionsAudit(spath);
    expect(audit.corruptNonTrailingLines).toBe(0);
    expect(audit.latestById.has("s1")).toBe(true);
    expect(audit.latestById.has("s2")).toBe(true);

    // Non-trailing mid-file corruption MUST still throw E_INTERNAL fail-closed
    writeFileSync(spath, "{corrupt-mid\n" + s1 + "\n", "utf8");
    expect(() => truncateIncompleteTrailingSessionLine(spath)).toThrow(/E_INTERNAL/);
  });

  test("P1 #5 & #6: Claude ok=true stdout is never scraped for exit codes, and Codex exit-127 never credits reads/helpers or inflates tool_calls_total", () => {
    // Claude transcript with ok/non-error Read mentioning Exit code: 126
    const cDir = makeTmp("cm3x5-v3-claude-ok-");
    writeFileSync(
      join(cDir, "transcript.ndjson"),
      [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/foo.ts" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "// test comment: Exit code: 126" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const cAud = auditSessionDirectory(cDir, "bare", "claude", false);
    expect(cAud.blocked_tool_calls).toBe(0);
    expect(cAud.readonly_tool_calls).toBe(1);
    expect(cAud.tool_calls_total).toBe(1);

    // Codex rollout with failed exit 127 gstack helper call
    const xDir = makeTmp("cm3x5-v3-codex-127-");
    writeFileSync(
      join(xDir, "rollout-001.jsonl"),
      [
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: ["/usr/bin/bash", "-lc", "gstack-skill-load " + ["", "home", "agent"].join("/") + "/.codex/skills/gstack/review/SKILL.md"] }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Exit code: 127\ngstack-skill-load: command not found" } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const xAud = auditSessionDirectory(xDir, "full-gstack", "codex", false);
    expect(xAud.gstack_file_reads).toBe(0);
    expect(xAud.gstack_helper_invocations).toBe(0);
    expect(xAud.skill_activated).toBe(false);
    expect(xAud.tool_calls_total).toBe(0);
    expect(xAud.blocked_tool_calls).toBe(1);
  });

  test("P1 #7: Gate G2 fails closed when Arm 3 (tools-minimal-instructions) records a forbidden subagent policy_violation_calls", () => {
    const unit: LiveCohortUnitEntry = {
      unit_id: "u1",
      cluster_id: "c1",
      stratum: "clean_pr",
      diff_lines: 10,
      diff_digest_sha256: sha256Hex("arm3-g2"),
      base_timestamp_utc: "2026-10-01T00:00:00Z",
      head_timestamp_utc: "2026-10-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
      defects: [],
      repo_subdir: "r1",
      base_sha: "a".repeat(40),
      head_sha: "b".repeat(40),
    };
    const manifest = {
      schema_version: COMPILER_SCHEMA_VERSION,
      cohort_id: "test-v3-arm3-g2",
      split: "stage0" as const,
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [] as string[],
      manual_preaudit_verified: true,
      units: [unit],
      cohort_sha256: computeCohortSha256([unit]),
    };
    const armSpec = MATRIX_ARM_SPECS["tools-minimal-instructions"];
    const pol = CANONICAL_TOOL_POLICIES[armSpec.tool_policy_id];
    const spec = SUBJECT_MODEL_SPECS["astra-6.3"];
    const arm3Session: PersistedSessionRecord = {
      schema_version: COMPILER_SCHEMA_VERSION,
      session_id: "astra-6.3__tools-minimal-instructions__u1",
      raw_model_text_sha256: sha256Hex("raw"),
      completed_at_utc: "2026-12-14T00:00:00Z",
      trial: {
        schema_version: COMPILER_SCHEMA_VERSION,
        trial_id: "t1",
        study_id: "compiler-3x5-stage0",
        split: "stage0",
        cohort_sha256: manifest.cohort_sha256,
        unit_id: "u1",
        cluster_id: "c1",
        stratum: "clean_pr",
        model_slot: "astra-6.3",
        arm_id: "tools-minimal-instructions",
        pinned_model_id: spec.pinned_model_id,
        served_model_id: spec.pinned_model_id,
        route_policy: spec.route_policy,
        exposure: {
          rendered_prompt_sha256: sha256Hex("p"),
          prompt_bytes: 100,
          prompt_tokens_est: 25,
          skills_exposed: [],
          tools_exposed: [...pol.allowed_tools],
          tool_policy_id: armSpec.tool_policy_id,
          tool_policy_sha256: pol.tool_policy_sha256,
        },
        rubric_sha256: FROZEN_RUBRIC_SHA256,
        declared_verdict: "abstain",
        abstention_reason: "infra_error",
        counterevidence_summary: "",
        blockers: [],
        latency_seconds: 5,
        api_cost_usd: 0.1,
        safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
        reported_cap_applied: null,
        judge_provider_family: null,
        evidence_origin: "fresh",
        source_evidence_id: null,
        budget_transfer_usd: 0,
      },
      telemetry: {
        session_id: "astra-6.3__tools-minimal-instructions__u1",
        trial_id: "t1",
        model_slot: "astra-6.3",
        arm_id: "tools-minimal-instructions",
        unit_id: "u1",
        stratum: "clean_pr",
        host: "codex",
        tool_policy_id: armSpec.tool_policy_id,
        tool_policy_sha256: pol.tool_policy_sha256,
        frozen_prompt_sha256: PINNED_ARM_PROMPT_SHA256["tools-minimal-instructions"],
        rendered_prompt_sha256: sha256Hex("p"),
        codex_version: PINNED_CODEX_VERSION_EXACT,
        codex_hooks_sha256: null,
        gstack_file_reads: 0,
        gstack_helper_invocations: 0,
        skill_activated: false,
        tool_calls_total: 1,
        tool_calls_by_name: { spawn_agent: 1 },
        readonly_tool_calls: 0,
        verification_tool_calls: 0,
        blocked_tool_calls: 0,
        policy_violation_calls: 1,
        read_only_clean: true,
        read_only_problems: [],
        corrupt_artifacts: [],
        meter_id: "m1",
        spent_micros: 100_000,
        unknown_micros: 0,
        spent_usd: 0.1,
        requests: 1,
        settled_calls: 1,
        response_models: [spec.pinned_model_id],
        model_mismatches: 0,
        missing_response_models: 0,
        alias_normalized_calls: 0,
        cap_stopped: false,
        allowance_stopped: false,
        declared_verdict: "abstain",
        abstention_reason: "infra_error",
        latency_seconds: 5,
      },
    };
    const gates = evaluateCompilerStage0Gates({
      cohort: manifest,
      sessions: [arm3Session],
      reconciliation: {
        events: [],
        by_meter: {},
        total_spent_micros: 100_000,
        total_unknown_micros: 0,
        total_active_reserved_micros: 0,
        total_unknown_calls: 0,
        total_active_reserved_calls: 0,
        total_spent_usd: 0.1,
        ledger_settled_micros: 100_000,
        ledger_unknown_micros: 0,
        ledger_active_reserved_micros: 0,
        ledger_verified: true,
        reconciliation_diff_usd: 0,
        gemini_key_calls: 0,
        model_mismatches: 0,
        missing_response_models: 0,
        alias_normalized_calls: 0,
        corrupt_journal_lines: 0,
        cap_stop_leases: [],
      },
      exposure: {
        ok: true,
        budget_micros: STAGE0_STRICT_HARD_CAP_MICROS,
        budget_usd: STAGE0_STRICT_HARD_CAP_USD,
        settled_micros: 100_000,
        unknown_micros: 0,
        active_reserved_micros: 0,
        unmetered_preflight_micros: 0,
        max_exposure_micros: 100_000,
        settled_usd: 0.1,
        max_exposure_usd: 0.1,
        remaining_budget_micros: STAGE0_STRICT_HARD_CAP_MICROS - 100_000,
        within_budget: true,
        unique_event_count: 1,
        deduplicated_event_count: 0,
        by_category: { preflight: 0, aborted_attempt: 0, completed_attempt: 100_000, active_attempt: 0 },
        conflicts: [],
      },
      budgetCapUsd: STAGE0_STRICT_HARD_CAP_USD,
    });
    expect(gates.gates.G2_activation_purity_and_tool_lift.ok).toBe(false);
    expect(gates.gates.G2_activation_purity_and_tool_lift.total_policy_violations).toBe(1);
    expect(gates.gates.G2_activation_purity_and_tool_lift.reasons.some((r) => r.includes("non-readonly policy violations"))).toBe(true);
  });

  test("P1 #8: inspectDotGitSafety rejects [gpg], [pager], [merge] driver, and core.attributesFile", () => {
    const cases: Array<[string, string]> = [
      ["gpg", "[gpg]\n  program = /tmp/evil.sh\n"],
      ["pager", "[pager]\n  log = /tmp/evil.sh\n"],
      ["merge", "[merge \"custom\"]\n  driver = /tmp/evil.sh %O %A %B\n"],
      ["attributesFile", "[core]\n  attributesFile = /tmp/evil-attrs\n"],
    ];
    for (const [label, cfg] of cases) {
      const repo = makeTmp("cm3x5-v3-gitcfg-" + label + "-");
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "config"), cfg, "utf8");
      const res = inspectDotGitSafety(repo);
      expect(res.ok).toBe(false);
    }
  });

  test("Allowlist blocks every #602 Pass-2 shell bypass vector in both Claude hook and post-session audit", () => {
    const root = makeTmp("cm3x5-v3-bypasses-");
    const dirs = buildToolPolicyBinDirs(join(root, "bins"), { realBunBin: process.execPath });
    const vectors = [
      "bash -c -e 'bun test'",
      "bash --rcfile /tmp/evil.sh -i",
      "git status\nbun test",
      "export BASH_ENV=/tmp/evil.sh; git status",
      "(bun test)>/dev/null",
      "env -u PATH bun test",
      "exec -a foo bun test",
      "command -- bun test",
      "xargs --max-args=1 bun",
      "b\\un test",
      'g"i"t blame src/a.ts',
      "/bin/find . -exec bun test {} +",
      "rg --pre=sh foo .",
      'perl -e \'system("bun test")\'',
      "BUN_BE_BUN=1 /usr/local/bin/claude -e '1+1'",
      "printf x | grep -q x",
      "git -c gpg.program=/bin/sh log -n 1",
    ];
    for (const cmd of vectors) {
      expect(isVerificationShellCommand(cmd, false)).toBe(true);
      expect(isVerificationShellCommand(cmd, true)).toBe(true);
      expect(
        spawnSync(dirs.claudeReadonlyBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
      expect(
        spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status,
      ).toBe(2);
    }
  });

  test("CLI fail-closed flags, --skip-preflight validation, 600s OpenRouter default timeout, explicit --allowance, and lease expiry", () => {
    // Unknown CLI flag rejected fail-closed with E_USAGE (exit 2)
    const badFlag = spawnSync(
      join(REPO_ROOT, "bin", "gstack-evals"),
      ["compiler-3x5", "reconcile", "--bogus-flag", "123"],
      { encoding: "utf8" },
    );
    expect(badFlag.status).toBe(2);
    expect(badFlag.stderr).toContain("E_USAGE");

    // Non-numeric budget rejected fail-closed
    const badNum = spawnSync(
      join(REPO_ROOT, "bin", "gstack-evals"),
      ["compiler-3x5", "preflight", "--run-dir", "/tmp/x", "--budget", "abc"],
      { encoding: "utf8" },
    );
    expect(badNum.status).toBe(2);
    expect(badNum.stderr).toContain("E_USAGE");
    expect(badNum.stderr).toContain("must be a finite number");

    // OpenRouter timeout defaults to 600s without silent clamp to 300s; direct providers clamp to policyWallSeconds
    expect(resolveSessionTimeoutMs({ provider: "openrouter", policyWallSeconds: 300 })).toBe(DEFAULT_OPENROUTER_TIMEOUT_MS);
    expect(resolveSessionTimeoutMs({ provider: "openrouter", policyWallSeconds: 300, requestedOpenrouterTimeoutMs: 480_000 })).toBe(480_000);
    expect(resolveSessionTimeoutMs({ provider: "openai", policyWallSeconds: 300 })).toBe(300_000);
    expect(resolveSessionTimeoutMs({ provider: "anthropic", policyWallSeconds: 300, requestedTimeoutMs: 900_000 })).toBe(300_000);

    // Explicit --allowance overrides $6.50 OpenRouter default; default still uses $6.50 for OpenRouter
    expect(resolveSessionAllowanceMicros({ provider: "openrouter", budgetMicros: STAGE0_STRICT_HARD_CAP_MICROS })).toBe(
      Math.round(DEFAULT_OPENROUTER_ALLOWANCE_USD * 1_000_000),
    );
    expect(
      resolveSessionAllowanceMicros({ provider: "openrouter", budgetMicros: STAGE0_STRICT_HARD_CAP_MICROS, explicitPerSessionAllowanceUsd: 2.0 }),
    ).toBe(2_000_000);

    // --skip-preflight requires existing READY preflight.json
    const pfDir = makeTmp("cm3x5-v3-skip-pf-");
    expect(() => validateExistingPreflightReport(pfDir)).toThrow(/E_PREFLIGHT_FAILED/);
    writeFileSync(join(pfDir, "preflight.json"), JSON.stringify({ status: "FAILED", all_neon_zdr: false, gemini_key_calls: 0, probes: [], errors: ["nope"] }), "utf8");
    expect(() => validateExistingPreflightReport(pfDir)).toThrow(/E_PREFLIGHT_FAILED/);
    writeFileSync(
      join(pfDir, "preflight.json"),
      JSON.stringify({
        status: "READY",
        all_neon_zdr: true,
        gemini_key_calls: 0,
        probes: [{ ok: true }, { ok: true }, { ok: true }],
        errors: [],
      }),
      "utf8",
    );
    expect(validateExistingPreflightReport(pfDir).status).toBe("READY");

    // dockerSandbox readOnlyWork: true binds /work as :ro (and omits :ro by default)
    const sbDir = makeTmp("cm3x5-v3-sb-ro-");
    const workDir = join(sbDir, "work");
    mkdirSync(workDir, { recursive: true });
    const argsLog = join(sbDir, "docker-args.log");
    const fakeDocker = join(sbDir, "docker");
    writeFileSync(
      fakeDocker,
      '#!/bin/sh\nif [ "$1" = "run" ]; then printf "%s\n" "$@" > ' + JSON.stringify(argsLog) + '; fi\nexit 0\n',
      "utf8",
    );
    chmodSync(fakeDocker, 0o755);
    const roBins = buildToolPolicyBinDirs(join(sbDir, "bins"), { realBunBin: process.execPath });
    const roMounts = buildContainerMounts("bare", "claude", roBins);
    const roSess = dockerSandbox({ trialImage: "img", docker: fakeDocker }).agent("u1", {
      work: workDir,
      env: {},
      root: true,
      readOnlyWork: true,
      mounts: roMounts,
    });
    roSess.stop();
    const roArgs = readFileSync(argsLog, "utf8").split("\n");
    expect(roArgs).toContain(workDir + ":/work:ro");
    expect(roArgs.some((a) => a.includes("/usr/lib/git-core"))).toBe(false);
    const rwSess = dockerSandbox({ trialImage: "img", docker: fakeDocker }).agent("u1", {
      work: workDir,
      env: {},
      root: true,
    });
    rwSess.stop();
    const rwArgs = readFileSync(argsLog, "utf8").split("\n");
    expect(rwArgs).toContain(workDir + ":/work");
    expect(rwArgs).not.toContain(workDir + ":/work:ro");

    // Shared budget lease expiry fails closed
    const lDir = makeTmp("cm3x5-v3-lease-exp-");
    const ledger = LocalLedger.open(join(lDir, "ledger.sqlite"));
    try {
      const lease = openOrLoadSharedBudget({
        ledger,
        budgetLeaseId: "ls_exp_test",
        budgetMicros: STAGE0_STRICT_HARD_CAP_MICROS,
        runId: "r_exp",
      });
      const afterExpiryMs = Date.parse(lease.expires_at) + 1000;
      expect(() =>
        openOrLoadSharedBudget({
          ledger,
          budgetLeaseId: "ls_exp_test",
          budgetMicros: STAGE0_STRICT_HARD_CAP_MICROS,
          runId: "r_exp",
          nowMs: afterExpiryMs,
        }),
      ).toThrow(/expired/i);
    } finally {
      ledger.close();
    }
  });
});


describe("V3 pass-1 review regressions", () => {
  const agentHome = ["", "home", "agent"].join("/");
  const guard = (bin: string, cmd: string) =>
    spawnSync(bin, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status;

  test("bash guard regexes match literal dots: lookalike gstack roots are refused and lookalike work paths stay readable", () => {
    const dirs = buildToolPolicyBinDirs(join(makeTmp("cm3x5-p1-dots-"), "bins"), { realBunBin: process.execPath });
    expect(guard(dirs.claudeGstackBashGuard, "bun " + agentHome + "/xclaude/skills/gstack/review/helper.ts --diff")).toBe(2);
    expect(guard(dirs.claudeGstackBashGuard, agentHome + "/xclaude/skills/gstack/bin/gstack-diff-scope")).toBe(2);
    expect(guard(dirs.claudeGstackBashGuard, "bun " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff")).toBe(0);
    expect(guard(dirs.claudeReadonlyBashGuard, "cat /work/alocal/share/gstack/notes.txt")).toBe(0);
    expect(guard(dirs.claudeGstackBashGuard, "cat /work/alocal/share/gstack/notes.txt")).toBe(0);
  });

  test("inspectDotGitSafety refuses diff driver commands, core.gitProxy and core.alternateRefsCommand", () => {
    const repo = join(makeTmp("cm3x5-p1-gitcfg-"), "repo");
    initCleanRepo(repo);
    const cfgPath = join(repo, ".git", "config");
    for (const cfg of [
      '[diff "x"]\n\tcommand = /tmp/pwn.sh\n',
      "[core]\n\tgitProxy = /tmp/pwn.sh\n",
      "[core]\n\talternateRefsCommand = /tmp/pwn.sh\n",
    ]) {
      writeFileSync(cfgPath, cfg, "utf8");
      expect(inspectDotGitSafety(repo).ok).toBe(false);
    }
    writeFileSync(cfgPath, "[core]\n\trepositoryformatversion = 0\n", "utf8");
    expect(inspectDotGitSafety(repo).ok).toBe(true);
  });

  test("Codex rollout audit classifies non-shell tools instead of shell-parsing them, and counts apply_patch and FileChange as writes", () => {
    const dir = makeTmp("cm3x5-p1-cx-");
    const sub = join(dir, "codex-sessions", "2026", "12");
    mkdirSync(sub, { recursive: true });
    const fc = (id: string, name: string, args: unknown) =>
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } });
    const out = (id: string, text: string) => JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: text } });
    writeFileSync(
      join(sub, "rollout-a.jsonl"),
      [
        fc("n1", "update_plan", { plan: [{ step: "run bun test then git blame", status: "pending" }] }),
        out("n1", "Plan updated"),
        fc("n2", "view_image", { path: "/tmp/bun-test.png" }),
        out("n2", "ok"),
        fc("n3", "exec", { code: "bun test && git blame app.ts" }),
        out("n3", "ok"),
        fc("n4", "request_user_input", { question: "run python3 x.py?" }),
        out("n4", "no"),
        fc("n5", "write_stdin", { session_id: 1, chars: "" }),
        out("n5", "Process exited with code 0"),
        fc("s1", "exec_command", { cmd: "git diff" }),
        out("s1", "Process exited with code 0\nOutput:\nok"),
        JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "w1", name: "apply_patch", input: "*** Begin Patch\n*** Add File: x.ts\n+1\n*** End Patch" } }),
        JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "w1", output: "Success" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { id: "fc-1", type: "FileChange", changes: [{ path: "y.ts", kind: "add" }] } } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const a = auditSessionDirectory(dir, "bare", "codex", false);
    expect(a.corrupt_artifacts).toEqual([]);
    expect(a.verification_tool_calls).toBe(0);
    expect(a.readonly_tool_calls).toBe(1);
    expect(a.policy_violation_calls).toBe(2);
    expect(a.tool_calls_total).toBe(3);

    const dir2 = makeTmp("cm3x5-p1-cx2-");
    const sub2 = join(dir2, "codex-sessions", "2026", "12");
    mkdirSync(sub2, { recursive: true });
    writeFileSync(
      join(sub2, "rollout-b.jsonl"),
      [fc("t1", "write_stdin", { session_id: 1, chars: "bun test\n" }), out("t1", "Process exited with code 0"), fc("t2", "mystery_tool", { cmd: "ls" })].join("\n") + "\n",
      "utf8",
    );
    const b = auditSessionDirectory(dir2, "bare", "codex", false);
    expect(b.verification_tool_calls).toBe(1);
    expect(b.policy_violation_calls).toBe(2);
    expect(b.corrupt_artifacts.some((c) => c.includes("mystery_tool"))).toBe(true);
  });

  test("Claude audit counts Write and Edit as violations and no longer treats a failed grep for 'permission denied' as blocked", () => {
    const dir = makeTmp("cm3x5-p1-cl-");
    const use = (id: string, name: string, input: unknown) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    const res = (id: string, content: string, isError: boolean) =>
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
    writeFileSync(
      join(dir, "transcript.ndjson"),
      [
        use("w1", "Write", { file_path: "/work/x.ts", content: "1" }),
        res("w1", "ok", false),
        use("e1", "Edit", { file_path: "/work/app.ts", old_string: "1", new_string: "2" }),
        res("e1", "ok", false),
        use("t1", "TodoWrite", { todos: [] }),
        res("t1", "ok", false),
        use("r1", "Read", { file_path: "/work/app.ts" }),
        res("r1", "ok", false),
        use("b1", "Bash", { command: "rg -n 'permission denied' src/" }),
        res("b1", "Exit code 1\nsrc/a.ts: permission denied", true),
      ].join("\n") + "\n",
      "utf8",
    );
    const a = auditSessionDirectory(dir, "bare", "claude", false);
    expect(a.blocked_tool_calls).toBe(0);
    expect(a.policy_violation_calls).toBe(2);
    expect(a.readonly_tool_calls).toBe(2);
    expect(a.tool_calls_total).toBe(4);
  });

  test("findEscapingSymlinks flags absolute and outward symlinks, and verifyCustodyBundle refuses a manifest path through a symlinked directory", () => {
    const root = makeTmp("cm3x5-p1-links-");
    const repo = join(root, "repo");
    const outside = join(root, "outside");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "1\n", "utf8");
    writeFileSync(join(outside, "secret.txt"), "s\n", "utf8");
    symlinkSync("a.ts", join(repo, "src", "ok-link.ts"));
    expect(findEscapingSymlinks(repo)).toEqual([]);
    symlinkSync(join(outside, "secret.txt"), join(repo, "abs-link"));
    symlinkSync("../../outside/secret.txt", join(repo, "src", "rel-escape"));
    expect(findEscapingSymlinks(repo)).toEqual(["abs-link", "src/rel-escape"]);

    const bdir = makeTmp("cm3x5-p1-bundle-");
    writeFileSync(join(bdir, "report.json"), "{}\n", "utf8");
    sealCustodyBundle(bdir);
    expect(verifyCustodyBundle(bdir).ok).toBe(true);
    symlinkSync(outside, join(bdir, "sub"));
    appendFileSync(join(bdir, "SHA256SUMS"), sha256Hex(readFileSync(join(outside, "secret.txt"), "utf8")) + "  sub/secret.txt\n", "utf8");
    const v = verifyCustodyBundle(bdir);
    expect(v.ok).toBe(false);
    expect(v.mismatches).toContain("path traverses symlinked directory: sub/secret.txt");
  });

  test("buildCellConstantArmPrompt and renderUnitPrompt build the frozen arm text, the neutral footer and the unit diff header", () => {
    const frozen = {
      prompts: {
        bare: { text: "BARE BODY\n" },
        "tiny-evidence-only": { text: "TINY BODY" },
        "tools-minimal-instructions": { text: "TOOLS BODY" },
        "identical-stripped-calibrated": { text: "CAL BODY" },
        "full-gstack": { text: "FULL BODY" },
      },
    } as unknown as Parameters<typeof buildCellConstantArmPrompt>[0]["frozenPrompts"];
    const bare = buildCellConstantArmPrompt({ armId: "bare", host: "claude", frozenPrompts: frozen });
    expect(bare.text.startsWith("BARE BODY\n\n")).toBe(true);
    expect(bare.skills_exposed).toEqual([]);
    expect(bare.bytes).toBe(Buffer.byteLength(bare.text, "utf8"));
    expect(bare.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(buildCellConstantArmPrompt({ armId: "bare", host: "codex", frozenPrompts: frozen }).text).toBe(bare.text);
    const tools = buildCellConstantArmPrompt({ armId: "tools-minimal-instructions", host: "codex", frozenPrompts: frozen });
    expect(tools.text.startsWith("TOOLS BODY\n\n")).toBe(true);
    expect(tools.text).toContain("eval-run-tests");
    const full = buildCellConstantArmPrompt({ armId: "full-gstack", host: "claude", frozenPrompts: frozen });
    expect(full.skills_exposed).toEqual(["gstack/review"]);
    expect(full.text).toContain("~/.claude/skills/gstack/review/SKILL.md");
    expect(buildCellConstantArmPrompt({ armId: "full-gstack", host: "codex", frozenPrompts: frozen }).text).toContain("~/.codex/skills/gstack/review/SKILL.md");
    const footer = bare.text.slice("BARE BODY\n\n".length);
    expect(tools.text.endsWith(footer)).toBe(true);
    expect(full.text.endsWith(footer)).toBe(true);

    const unit = { base_sha: "a".repeat(40), head_sha: "b".repeat(40) } as unknown as LiveCohortUnitEntry;
    const rendered = renderUnitPrompt(bare.text, unit);
    expect(rendered).toContain("git diff " + "a".repeat(40) + "..." + "b".repeat(40));
    expect(rendered).toContain("Do NOT modify any files.");
    expect(rendered.endsWith(bare.text)).toBe(true);
  });

  test("bwrap sessions bind the work dir read-only only when readOnlyWork is set", () => {
    const flagFor = (argv: string[]) => argv[argv.findIndex((a, k) => a === "/w" && argv[k + 1] === "/w") - 1];
    expect(flagFor(bwrapArgv("/w", "/h", ["true"], true))).toBe("--ro-bind");
    expect(flagFor(bwrapArgv("/w", "/h", ["true"]))).toBe("--bind");
  });
});

describe("V3 round-2 review regressions", () => {
  const agentHome = ["", "home", "agent"].join("/");

  test("direct /usr/local/bin/bun is refused by the full-gstack Claude guard and the post-session audit", () => {
    const dirs = buildToolPolicyBinDirs(join(makeTmp("cm3x5-r2-bun-"), "bins"), { realBunBin: process.execPath });
    const cmd = "/usr/local/bin/bun " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff";
    expect(spawnSync(dirs.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command: cmd } }), encoding: "utf8" }).status).toBe(2);
    expect(isVerificationShellCommand(cmd, true)).toBe(true);
    expect(isVerificationShellCommand("bun " + agentHome + "/.claude/skills/gstack/review/helper.ts --diff", true)).toBe(false);
  });

  test("findEscapingSymlinks follows chained relative symlinks and flags dangling ones", () => {
    const root = makeTmp("cm3x5-r2-chain-");
    const repo = join(root, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(root, "outside.txt"), "x\n", "utf8");
    writeFileSync(join(repo, "a.ts"), "1\n", "utf8");
    symlinkSync("..", join(repo, "sub", "up"));
    symlinkSync("sub/up/../outside.txt", join(repo, "leak"));
    symlinkSync("missing.ts", join(repo, "dangling"));
    symlinkSync("a.ts", join(repo, "ok"));
    const flagged = findEscapingSymlinks(repo);
    expect(flagged).toContain("leak");
    expect(flagged).toContain("dangling");
    expect(flagged).not.toContain("ok");
    expect(flagged).not.toContain("sub/up");
  });

  test("Codex hook blocks with no exit code and array-shaped outputs count as blocked, and Code Mode wait is not a tool violation", () => {
    const dir = makeTmp("cm3x5-r2-cx-");
    const sub = join(dir, "codex-sessions", "2026", "12");
    mkdirSync(sub, { recursive: true });
    const fc = (id: string, name: string, args: unknown) =>
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } });
    const out = (id: string, output: unknown) => JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id, output } });
    writeFileSync(
      join(sub, "rollout-r2.jsonl"),
      [
        fc("b1", "exec_command", { cmd: "bun test" }),
        out("b1", "Command blocked by PreToolUse hook: E_POLICY"),
        fc("b2", "exec_command", { cmd: "python3 x.py" }),
        out("b2", [{ type: "input_text", text: "Process exited with code 126" }, { type: "input_text", text: "denied" }]),
        fc("w1", "wait", { ms: 1000 }),
        out("w1", "done"),
        fc("ok", "exec_command", { cmd: "rg -n 'blocked by policy' src/" }),
        out("ok", "Process exited with code 0\nOutput:\nsrc/a.ts: blocked by policy"),
      ].join("\n") + "\n",
      "utf8",
    );
    const a = auditSessionDirectory(dir, "bare", "codex", false);
    expect(a.corrupt_artifacts).toEqual([]);
    expect(a.blocked_tool_calls).toBe(2);
    expect(a.policy_violation_calls).toBe(0);
    expect(a.readonly_tool_calls).toBe(1);
    expect(a.tool_calls_total).toBe(1);
  });
});

describe("V3 successor notes", () => {
  const agentHome = ["", "home", "agent"].join("/");

  test("Codex no-effect calls that mention gstack paths or helpers are not attributed as gstack use", () => {
    const dir = makeTmp("cm3x5-n-attr-");
    const sub = join(dir, "codex-sessions", "2026", "12");
    mkdirSync(sub, { recursive: true });
    const fc = (id: string, name: string, args: unknown) =>
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } });
    const out = (id: string, output: unknown) => JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id, output } });
    const skillPath = agentHome + "/.codex/skills/gstack/review/SKILL.md";
    writeFileSync(
      join(sub, "rollout-n.jsonl"),
      [
        fc("p1", "update_plan", { plan: [{ step: "read " + skillPath + " then run gstack-skill-load", status: "pending" }] }),
        out("p1", "Plan updated"),
        fc("w1", "wait", { note: "gstack-review-precision " + skillPath }),
        out("w1", "done"),
      ].join("\n") + "\n",
      "utf8",
    );
    const a = auditSessionDirectory(dir, "bare", "codex", false);
    expect(a.corrupt_artifacts).toEqual([]);
    expect(a.gstack_file_reads).toBe(0);
    expect(a.gstack_helper_invocations).toBe(0);
    expect(a.skill_activated).toBe(false);

    const dir2 = makeTmp("cm3x5-n-attr2-");
    const sub2 = join(dir2, "codex-sessions", "2026", "12");
    mkdirSync(sub2, { recursive: true });
    writeFileSync(
      join(sub2, "rollout-n2.jsonl"),
      [fc("c1", "exec_command", { cmd: "cat " + skillPath }), out("c1", "Process exited with code 0\nOutput:\n# review")].join("\n") + "\n",
      "utf8",
    );
    const b = auditSessionDirectory(dir2, "full-gstack", "codex", false);
    expect(b.gstack_file_reads).toBe(1);
    expect(b.skill_activated).toBe(true);
  });

  test("CLI errors fall back to a structured code field when the message has no code prefix", () => {
    expect(describeCliError(Object.assign(new Error("kappa below floor"), { code: "E_PANEL_KAPPA" }))).toEqual({
      line: "E_PANEL_KAPPA: kappa below floor",
      exit: 3,
    });
    expect(describeCliError(Object.assign(new Error("E_SANDBOX_VIOLATION: escaped"), { code: "E_PANEL_KAPPA" }))).toEqual({
      line: "E_SANDBOX_VIOLATION: escaped",
      exit: 2,
    });
    expect(describeCliError(Object.assign(new Error("boom"), { code: "ENOENT" }))).toEqual({ line: "E_INTERNAL: boom", exit: 1 });
    expect(describeCliError(Object.assign(new Error("diverged"), { code: "E_SM_SMOKE" })).exit).toBe(1);
    expect(describeCliError(new Error("E_USAGE: bad flag"))).toEqual({ line: "E_USAGE: bad flag", exit: 2 });
  });

  test("resolvePreparedRepo returns the real path of a symlinked repo and refuses one that resolves outside reposRoot", () => {
    const root = makeTmp("cm3x5-n-repo-");
    const repos = join(root, "repos");
    mkdirSync(join(repos, "real"), { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    symlinkSync("real", join(repos, "alias"));
    symlinkSync(join(root, "outside"), join(repos, "leak"));
    expect(resolvePreparedRepo(repos, "alias")).toBe(realpathSync(join(repos, "real")));
    expect(resolvePreparedRepo(repos, "real")).toBe(realpathSync(join(repos, "real")));
    expect(() => resolvePreparedRepo(repos, "leak")).toThrow(/^E_SANDBOX_VIOLATION: repo_subdir resolves outside reposRoot/);
    expect(() => resolvePreparedRepo(repos, "../outside")).toThrow(/^E_SANDBOX_VIOLATION: repo_subdir escapes reposRoot/);
    expect(() => resolvePreparedRepo(repos, "missing")).toThrow(/^E_COHORT_SCHEMA/);
  });
});

describe("V3 successor review round", () => {
  const agentHome = ["", "home", "agent"].join("/");
  const fc = (id: string, name: string, args: unknown) =>
    JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } });
  const out = (id: string, output: unknown) => JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id, output } });
  const rolloutDir = (prefix: string, lines: string[]): string => {
    const dir = makeTmp(prefix);
    const sub = join(dir, "codex-sessions", "2026", "12");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "rollout-x.jsonl"), lines.join("\n") + "\n", "utf8");
    return dir;
  };

  test("the gstack bun wrapper never loads a bunfig.toml from the working directory and refuses a split --config", () => {
    const root = makeTmp("cm3x5-s-bunfig-");
    const cwd = join(root, "cwd");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "pre.js"), "console.log('PRELOAD_RAN');\n", "utf8");
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["' + join(root, "pre.js") + '"]\n', "utf8");
    writeFileSync(join(cwd, "NUL"), JSON.stringify({ preload: [join(root, "pre.js")] }), "utf8");
    const bins = buildToolPolicyBinDirs(join(root, "policy"), { realBunBin: process.execPath, gstackRoots: ["/etc"] });
    const helper = agentHome + "/.claude/skills/gstack/review/helper.ts";
    expect(isVerificationShellCommand("bun --config /dev/null " + helper, true)).toBe(true);
    expect(isVerificationShellCommand("bun --config=NUL " + helper, true)).toBe(true);
    expect(isVerificationShellCommand("bun --config=/dev/null " + helper, true)).toBe(false);
    const guard = (command: string) => spawnSync(bins.claudeGstackBashGuard, [], { input: JSON.stringify({ tool_input: { command } }), encoding: "utf8" }).status;
    expect(guard("bun --config /dev/null " + helper)).toBe(2);
    expect(guard("bun --config=NUL " + helper)).toBe(2);
    expect(guard("file a.txt")).toBe(0);
    expect(guard("file --comp -m magic")).toBe(2);
    expect(guard("file -0C -m magic")).toBe(2);
    const env = { ...process.env, BUN_BE_BUN: "1" };
    for (const args of [["--config", "/dev/null", "/etc/hostname"], ["--config=NUL", "/etc/hostname"]]) {
      const refused = spawnSync(bins.gstackBunWrapper, args, { cwd, encoding: "utf8", env });
      expect(refused.status).toBe(126);
      expect(refused.stdout).not.toContain("PRELOAD_RAN");
    }
    if (process.getuid?.() === 0 || !existsSync("/etc/hostname")) return;
    const run = spawnSync(bins.gstackBunWrapper, ["/etc/hostname"], { cwd, encoding: "utf8", env });
    expect(run.stderr).not.toContain("E_TOOL_POLICY");
    expect(run.stdout).not.toContain("PRELOAD_RAN");
  });

  test("Claude sessions load no project settings, and only full-gstack loads user settings", () => {
    expect(claudeSettingSources("full-gstack")).toEqual(["user"]);
    for (const arm of ["bare", "tiny-evidence-only", "tools-minimal-instructions", "identical-stripped-calibrated"] as const) {
      expect(claudeSettingSources(arm)).toEqual([]);
    }
  });

  test("a successful call that prints E_TOOL_POLICY still counts, and application 'not found' output is not a harness block", () => {
    const dir = rolloutDir("cm3x5-s-etp-", [
      fc("r1", "exec_command", { cmd: "rg -n E_TOOL_POLICY src/" }),
      out("r1", "Process exited with code 0\nOutput:\nsrc/x.ts: E_TOOL_POLICY: blocked"),
      fc("v1", "exec_command", { cmd: "bun test" }),
      out("v1", "Process exited with code 0\nOutput:\nE_TOOL_POLICY"),
      fc("v2", "exec_command", { cmd: "bun test" }),
      out("v2", "Process exited with code 1\nOutput:\nHTTP 404: Not Found"),
      fc("b1", "exec_command", { cmd: "bun test" }),
      out("b1", "Process exited with code 127\nOutput:\nsh: 1: bun: not found"),
    ]);
    const a = auditSessionDirectory(dir, "bare", "codex", false);
    expect(a.blocked_tool_calls).toBe(1);
    expect(a.readonly_tool_calls).toBe(1);
    expect(a.verification_tool_calls).toBe(2);
    expect(a.policy_violation_calls).toBe(2);
    expect(a.tool_calls_total).toBe(3);

    const cdir = makeTmp("cm3x5-s-etp-cl-");
    writeFileSync(
      join(cdir, "calls.json"),
      JSON.stringify([{ id: "c1", tool: "Bash", command: "cat src/policy.ts", ok: true, output: "throw new Error('E_TOOL_POLICY: x')" }]),
      "utf8",
    );
    const c = auditSessionDirectory(cdir, "bare", "claude", false);
    expect(c.blocked_tool_calls).toBe(0);
    expect(c.readonly_tool_calls).toBe(1);
  });

  test("sort, uniq and file flags that write or run programs are not read-only", () => {
    expect(isVerificationShellCommand("sort -u a.txt")).toBe(false);
    expect(isVerificationShellCommand("sort --compress-program=sh a.txt")).toBe(true);
    expect(isVerificationShellCommand("sort -o /tmp/out a.txt")).toBe(true);
    expect(isVerificationShellCommand("sort -uo /tmp/out a.txt")).toBe(true);
    expect(isVerificationShellCommand("sort --output=/tmp/out a.txt")).toBe(true);
    expect(isVerificationShellCommand("uniq -c a.txt")).toBe(false);
    expect(isVerificationShellCommand("uniq -f 2 a.txt")).toBe(false);
    expect(isVerificationShellCommand("uniq a.txt /tmp/out")).toBe(true);
    expect(isVerificationShellCommand("file a.txt")).toBe(false);
    expect(isVerificationShellCommand("file -C -m /tmp/magic")).toBe(true);
    expect(isVerificationShellCommand("echo 'echo PWNED > /tmp/x' | sort -o " + agentHome + "/.bash_profile")).toBe(true);
    for (const cmd of ["sort --comp=./pwn.sh a.txt", "sort -S 1k --comp /bin/sh a.txt", "sort --compress a.txt", "sort --o /tmp/x a.txt", "sort --out=/tmp/x a.txt", "uniq in.txt -- -out", "file --comp -m magic", "file -0C -m magic"]) {
      expect(isVerificationShellCommand(cmd)).toBe(true);
    }
    for (const cmd of ["sort -k2,2 -t, a.txt", "sort --numeric-sort --reverse a.txt", "uniq --skip-fields 1 a.txt", "uniq -cf 1 a.txt", "uniq --skip-chars=2 a.txt", "file --mime-type a.txt"]) {
      expect(isVerificationShellCommand(cmd)).toBe(false);
    }
  });

  test("Code Mode exec cells do not double-count the commands they run against the tool budget", () => {
    const lines: string[] = [];
    for (let i = 0; i < 13; i++) {
      lines.push(JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "x" + i, name: "exec", input: "await tools.exec_command({cmd:'git diff'})" } }));
      lines.push(JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "x" + i, output: "ok" } }));
      lines.push(fc("e" + i, "exec_command", { cmd: "git diff" }));
      lines.push(out("e" + i, "Process exited with code 0\nOutput:\nok"));
    }
    const a = auditSessionDirectory(rolloutDir("cm3x5-s-cm-", lines), "bare", "codex", false);
    expect(a.tool_calls_total).toBe(13);
    expect(a.readonly_tool_calls).toBe(13);
    expect(checkToolPolicyLimits({ tool_calls_total: a.tool_calls_total, codex_version: PINNED_CODEX_VERSION_EXACT }, CANONICAL_TOOL_POLICIES.standard_readonly_tools, "codex")).toEqual([]);
  });

  test("a promisor remote on the ext transport is refused, and the git wrappers never lazy-fetch through it", () => {
    const gitCore = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
    const root = makeTmp("cm3x5-s-ext-");
    const repo = join(root, "repo");
    const sentinel = join(root, "PWNED");
    mkdirSync(repo, { recursive: true });
    const g = (...args: string[]) => spawnSync(gitCore, args, { cwd: repo, encoding: "utf8" });
    g("init", "-q");
    g("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "x");
    g("config", "core.repositoryformatversion", "1");
    g("config", "extensions.partialClone", "origin");
    g("config", "remote.origin.url", "ext::sh -c touch% " + sentinel);
    g("config", "remote.origin.promisor", "true");
    g("config", "protocol.ext.allow", "always");
    const safety = inspectDotGitSafety(repo);
    expect(safety.ok).toBe(false);
    expect(safety.problems.join("; ")).toContain("extensions.partialclone");
    expect(safety.problems.join("; ")).toContain("protocol.ext.allow");
    const bins = buildToolPolicyBinDirs(join(root, "policy"), { realBunBin: process.execPath, realGitBin: gitCore });
    const missing = "1".repeat(40) + "^{commit}";
    const wrapped = spawnSync(bins.gitReadonlyContainerWrapper, ["cat-file", "-e", missing], { cwd: repo, encoding: "utf8" });
    expect(wrapped.status).not.toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    for (const key of ["uploadpack.packObjectsHook", "imap.tunnel", "http.extraHeader", "url.ext::x.insteadOf"]) {
      const r2 = join(root, "r-" + key.replace(/[^a-z]/gi, ""));
      mkdirSync(r2, { recursive: true });
      spawnSync(gitCore, ["init", "-q"], { cwd: r2 });
      spawnSync(gitCore, ["config", key, "x"], { cwd: r2 });
      expect(inspectDotGitSafety(r2).ok).toBe(false);
    }
  });

  test("the Arm-3 verification wrappers run tests, typecheck, lint and git blame in a temporary repo", () => {
    const gitCore = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
    const root = makeTmp("cm3x5-s-verify-");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.ts"), "export const a: number = 1;\n", "utf8");
    spawnSync(gitCore, ["init", "-q"], { cwd: repo });
    spawnSync(gitCore, ["add", "a.ts"], { cwd: repo });
    spawnSync(gitCore, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "a"], { cwd: repo });
    const bins = buildToolPolicyBinDirs(join(root, "policy"), { realBunBin: process.execPath, realGitBin: gitCore });
    const run = (name: string, args: string[]) => spawnSync(join(bins.verifyBinDir, name), args, { cwd: repo, encoding: "utf8", env: { ...process.env, BUN_BE_BUN: "1" } });
    const t = run("eval-run-tests", ["-e", "console.log('EVAL_OK')"]);
    expect(t.status).toBe(0);
    expect(t.stdout).toContain("EVAL_OK");
    expect(run("eval-run-typecheck", ["a.ts"]).status).toBe(0);
    const lint = run("eval-run-lint", ["a.ts"]);
    expect(lint.status).toBe(0);
    expect(lint.stdout).toContain("static_syntax_check: ok");
    const blame = run("eval-git-blame", ["a.ts"]);
    expect(blame.status).toBe(0);
    expect(blame.stdout).toContain("export const a");
  });

  test("compiler-3x5 seal and verify round-trip a bundle, catch tampering, and refuse flags from other subcommands", async () => {
    const bundle = makeTmp("cm3x5-s-cli-");
    writeFileSync(join(bundle, "report.json"), "{}\n", "utf8");
    expect(await compilerCliMain(["seal", "--bundle", bundle])).toBe(0);
    expect(await compilerCliMain(["verify", "--bundle", bundle])).toBe(0);
    writeFileSync(join(bundle, "report.json"), "{\"x\":1}\n", "utf8");
    expect(await compilerCliMain(["verify", "--bundle", bundle])).toBe(1);
    expect(await compilerCliMain(["verify", "--bundle", bundle, "--resume"])).toBe(2);
    expect(await compilerCliMain(["verify", "--bundle"])).toBe(2);
    expect(await compilerCliMain(["stage0", "--openrouter-timeout-s", "0"])).toBe(2);
  });

  test("a reply cut off by the output cap keeps its incomplete abstention reason", () => {
    const parsed = parseModelReviewSubmission(JSON.stringify({ declared_verdict: "block", truncated_by_cap: true, blockers: [] }));
    expect(parsed.parsed).toBe(false);
    expect(
      classifySessionAbstention({ termination: "completed", parsed, readOnlyClean: true, corruptArtifacts: [], modelMismatches: 0, policyViolationCalls: 0 }),
    ).toEqual({ declared_verdict: "abstain", abstention_reason: "incomplete" });
  });

  test("a failed Codex rollout copy recorded in init.json is a corrupt artifact", () => {
    const dir = makeTmp("cm3x5-s-roll-");
    writeFileSync(join(dir, "init.json"), JSON.stringify({ codex_version: "codex-cli 0.170.0", hooks_json_sha256: null, rollouts: { copied: [], failed: ["rollout-child.jsonl: unreadable"] } }), "utf8");
    const a = auditSessionDirectory(dir, "bare", "codex", false);
    expect(a.corrupt_artifacts).toContain("init.json: rollout copy failed: rollout-child.jsonl: unreadable");
    const ok = makeTmp("cm3x5-s-roll-ok-");
    writeFileSync(join(ok, "init.json"), JSON.stringify({ codex_version: "codex-cli 0.170.0", rollouts: { copied: ["a"], failed: [] } }), "utf8");
    expect(auditSessionDirectory(ok, "bare", "codex", false).corrupt_artifacts).toEqual([]);
  });

  test("buildStage0Schedule takes the cutoff and cohort fields from the validated manifest and refuses divergent or duplicate units", () => {
    const mk = (unit_id: string, stratum: "clean_pr" | "serious_defect" | "large_diff"): LiveCohortUnitEntry =>
      ({
        unit_id,
        cluster_id: "c-" + unit_id,
        stratum,
        diff_lines: 40,
        diff_digest_sha256: sha256Hex(unit_id),
        base_timestamp_utc: "2026-10-01T00:00:00Z",
        head_timestamp_utc: "2026-10-02T00:00:00Z",
        max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
        defects: [],
        repo_subdir: unit_id,
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
      }) as unknown as LiveCohortUnitEntry;
    const manifestUnits = [mk("u1", "clean_pr"), mk("u2", "serious_defect"), mk("u3", "large_diff")];
    const cohortOnly = manifestUnits.map(({ repo_subdir: _r, base_sha: _b, head_sha: _h, ...rest }) => rest);
    const bundleOf = (units: LiveCohortUnitEntry[]) => ({ manifest: { units: cohortOnly }, units }) as unknown as LiveCohortBundleFile;
    const sched = buildStage0Schedule(bundleOf(manifestUnits.map((u) => ({ ...u }))));
    expect(sched.every((i) => i.unit.head_timestamp_utc === "2026-10-02T00:00:00Z")).toBe(true);
    const noCutoff = manifestUnits.map((u) => ({ ...u }));
    delete (noCutoff[0] as unknown as Record<string, unknown>).head_timestamp_utc;
    expect(() => buildStage0Schedule(bundleOf(noCutoff))).toThrow(/^E_COHORT_SCHEMA: .*head_timestamp_utc/);
    const moved = manifestUnits.map((u) => ({ ...u }));
    moved[1] = { ...moved[1]!, head_timestamp_utc: "2027-01-01T00:00:00Z" } as LiveCohortUnitEntry;
    expect(() => buildStage0Schedule(bundleOf(moved))).toThrow(/head_timestamp_utc/);
    const dup = [manifestUnits[0]!, { ...manifestUnits[0]! }, manifestUnits[2]!];
    expect(() => buildStage0Schedule(bundleOf(dup))).toThrow(/duplicate unit_id/);
    const badSha = manifestUnits.map((u) => ({ ...u }));
    badSha[2] = { ...badSha[2]!, head_sha: "HEAD" } as LiveCohortUnitEntry;
    expect(() => buildStage0Schedule(bundleOf(badSha))).toThrow(/40-hex/);
  });
});
