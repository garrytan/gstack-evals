// Copyright (c) 2026 Garry Tan. MIT License.
// Strictly offline ($0 API spend, 0 Ubicloud VMs) end-to-end integration tests for
// src/scoring/simplify-eval/stage0-executor.ts and Step 11 pre-live hardenings.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgramBudgetLedger, ProgramBudgetRemoteClient, startProgramBudgetServer,
} from "../../../src/runner/budget/program-budget.ts";
import { CANONICAL_SKILL_BYTES, CANONICAL_SKILL_SHA256, runIdPart } from "../../../src/feature-finding/contract.ts";
import { processPendingRuns } from "../../../src/feature-finding/worker.ts";
import { priceRequest, reservationMicros, warmReservationMicros } from "../../../src/runner/pricing/prices.ts";
import {
  FRONTIER_MODEL_ROUTES, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION,
  computeCandidateRevisionSha256,
} from "../../../src/scoring/simplify-eval/index.ts";
import {
  DEFAULT_STRONGEST_GSTACK_PROMPT, STAGE0_WAVE_ID, isSafeArgPath, loadVerifiedControlPrompt, offlineVerifyStage0, readRegularFileFd, runStage0DriverCli, runStage0DriverCliAsync, verifySha256SumsFile,
} from "../../../src/scoring/simplify-eval/stage0-driver.ts";
import {
  DEFAULT_STAGE0_PROGRAM_ID,
  EDIT_STAGE0_TOOLS, EDIT_STAGE0_TOOLS_WITH_DELETE, GO_ISOLATION_ENV, MAX_TURNS_FOLLOWUP, MAX_TURNS_READONLY, MAX_TURNS_UPFRONT_EDIT, READONLY_STAGE0_TOOLS, STAGE0_MAX_CEILING_MICROS, STAGE0_TOOLSET_VERSION_DELETE, STAGE0_TOOLSET_VERSION_V1,
  auditTestWeakening, boundToolResult, buildGoIsolationEnv, buildHiddenTestArgv, buildProviderRequest, captureWorktreeDiff, compactToolHistory,
  computeStage0ScopeHash, createLiveModelTransport, defaultTestTimeoutMs, executeWorkspaceTool, isInstructionPath, normalizePinnedProvider,
  parseGitStatusZ, parseSafeTestCommand, runStage0Executor, stripInstructionFiles,
  type ModelCallRequest, type ModelCallResponse, type ModelToolCall, type ModelTransport, type WorkspaceToolContext,
} from "../../../src/scoring/simplify-eval/stage0-executor.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const sha256Text = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const FIXED_NOW_MS = Date.parse("2026-12-15T18:00:00.000Z");
const fixedNow = (): Date => new Date(FIXED_NOW_MS);
const FIXED_EXPIRY_UTC = "2026-12-16T18:00:00.000Z";
// ci.yml fills this cache while the shard sets up, so the first test does not wait for Go to compile its standard library.
const SHARED_GOCACHE = process.env.STAGE0_TEST_GOCACHE ?? makeTemp("simplify-s0-shared-gocache-");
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
    "simplify-single-pass": "# Single-Pass Simplify\nInspect the repo and apply narrow behavior-preserving simplifications or abstain cleanly.",
    inventor: "# Inventor (Read-Only)\nInspect the repo and propose narrow simplification slices without editing files.",
    minimalist: "# Minimalist\nApply only the highest-signal narrow simplification slices verified by tests.",
    skeptic: "# Skeptic (Read-Only)\nInspect the minimalist diff and tests; approve if behavior-preserving and net simpler, else reject.",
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

const tc = (id: string, name: string, args: Record<string, unknown>): ModelToolCall => ({ id, name, arguments: args });
const ORIG_TS_CALC = [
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
].join("\n");
const SIMPLIFIED_TS_CALC = [
  "/** Computes positive integer totals cleanly. */",
  "const sumPos = (nums: readonly number[]): number => nums.reduce((s, n) => (n > 0 ? s + n : s), 0);",
  "export const combinedTotal = (a: readonly number[], b: readonly number[]): number => sumPos(a) + sumPos(b);",
  "",
].join("\n");
const ORIG_TS_TEST = [
  'import { expect, test } from "bun:test";',
  'import { combinedTotal } from "../src/calc.ts";',
  'test("combinedTotal sums positive numbers", () => { expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });',
  "",
].join("\n");
const ORIG_GO_VERIFY = [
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
].join("\n");
const ORIG_GO_TEST = [
  "package fdup",
  'import "testing"',
  "func TestChecks(t *testing.T) {",
  '\tif !CheckUser("alice") || CheckUser("") { t.Fatal("user check failed") }',
  '\tif !CheckHost("api.example") || CheckHost("bad host") { t.Fatal("host check failed") }',
  "}",
  "",
].join("\n");
const ORIG_PY_PARSER = [
  '"""Minimal line tokenizer."""',
  "def split_nonempty(text: str) -> list[str]:",
  "    return [line.strip() for line in text.splitlines() if line.strip()]",
  "",
].join("\n");
const ORIG_PY_TEST = [
  "import unittest",
  "from parser import split_nonempty",
  "class TestParser(unittest.TestCase):",
  "    def test_split(self):",
  '        self.assertEqual(split_nonempty("a\\n\\n b "), ["a", "b"])',
  "",
].join("\n");

function makeStubTransport(opts: {
  crashOnCallIndex?: number;
  overrunOnCallIndex?: number;
  onRequest?: (req: ModelCallRequest, callIndex: number) => void;
} = {}): { transport: ModelTransport; calls: ModelCallRequest[] } {
  const calls: ModelCallRequest[] = [];
  const followupTs = (simplified: boolean) => (simplified ? SIMPLIFIED_TS_CALC : ORIG_TS_CALC) + 'export const formatTotal = (nums: readonly number[]): string => "total=" + nums.reduce((s, n) => (n > 0 ? s + n : s), 0);\n';
  const followupGoGood = ORIG_GO_VERIFY + "func CheckDeadlineMs(ms int) bool { return ms > 0 }\n";
  const followupGoWrong = ORIG_GO_VERIFY + "func CheckDeadlineMs(ms int) bool { return ms > 9999 }\n";
  const followupPy = ORIG_PY_PARSER + "def count_nonempty(text: str) -> int:\n    return len(split_nonempty(text))\n";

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
        if (req.taskId === "syn-ts-real") {
          if (req.role === "inventor") return { text: "Proposed deduplicating sumPositive helpers.", tool_calls: [tc(`c-${idx}-l`, "list_files", {}), tc(`c-${idx}`, "finish", { action: "no_edit", summary: "Deduplicate sumPositiveA and sumPositiveB in src/calc.ts." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
          if (req.role === "skeptic") return { text: "Verified narrow diff.", tool_calls: [tc(`c-${idx}-l`, "list_files", {}), tc(`c-${idx}`, "finish", { action: "approve", summary: "Diff is narrow and preserves behavior." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
          return { text: "Simplifying src/calc.ts.", tool_calls: [tc(`c-${idx}-e`, "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC }), tc(`c-${idx}-f`, "finish", { action: "edit", summary: "Deduplicated positive sum helper." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
        }
        return { text: "Repository is already clean.", tool_calls: [tc(`c-${idx}-l`, "list_files", {}), tc(`c-${idx}`, "finish", { action: "no_edit", summary: "No simplification warranted." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `up-${idx}` };
      }
      // Follow-up phase: untouched-original passes 2/3 tasks (66.7% < 75% ceiling), simplified arms pass 3/3
      if (req.taskId === "syn-ts-real") {
        const simplified = req.conditionId !== "untouched-original";
        return { text: "Adding formatTotal.", tool_calls: [tc(`c-${idx}-e`, "edit_file", { path: "src/calc.ts", old_string: simplified ? SIMPLIFIED_TS_CALC : ORIG_TS_CALC, new_string: followupTs(simplified) }), tc(`c-${idx}-f`, "finish", { action: "edit", summary: "Exported formatTotal." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
      }
      if (req.taskId === "syn-go-false-dup") {
        const code = req.conditionId === "untouched-original" ? followupGoWrong : followupGoGood;
        return { text: "Adding CheckDeadlineMs.", tool_calls: [tc(`c-${idx}-e`, "edit_file", { path: "verify.go", old_string: ORIG_GO_VERIFY, new_string: code }), tc(`c-${idx}-f`, "finish", { action: "edit", summary: "Added CheckDeadlineMs." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
      }
      return { text: "Adding count_nonempty.", tool_calls: [tc(`c-${idx}-e`, "edit_file", { path: "parser.py", old_string: ORIG_PY_PARSER, new_string: followupPy }), tc(`c-${idx}-f`, "finish", { action: "edit", summary: "Added count_nonempty." })], usage, ...(routed ? { routed_provider: routed } : {}), receipt_ref: `fu-${idx}` };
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
    const hLedger = ProgramBudgetLedger.open(dbHard, { now: fixedNow });
    hLedger.bindProgramBudget({ program_id: "hard-kill-prog", approved_scope_hash: hardScope, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-hard", auth_version: 1 });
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
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, resume: true, env: validEnv(), transport: hStub.transport,
    });
    const hAfter = ProgramBudgetLedger.open(dbHard, { now: fixedNow });
    const hSt = hAfter.getProgramBudgetStatus("hard-kill-prog");
    hAfter.close();
    expect(hSt.unknown_micros).toBe(500_000);
    expect(hSt.active_reserved_micros).toBe(0);
    expect(hSt.open_leases.length).toBe(0);
  }, 120_000);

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
  }, 180_000);

  test("Test C: remote ProgramBudgetCoordinator mode succeeds with worker token + authority_id and refuses split-brain/missing auth with 0 calls", async () => {
    const fx = makeMiniStage0Suite();
    const coordDb = join(fx.root, "coord.sqlite");
    const ledger = ProgramBudgetLedger.open(coordDb, { now: fixedNow });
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
          expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"],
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
  }, 180_000);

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
  }, 180_000);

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
        if (idx === 3) return { text: "truncated partial output", truncated: true, usage, ...(routed ? { routed_provider: routed } : {}) }; // untouched followup truncated
        if (idx === 4) return { text: "attempting symlink escape", tool_calls: [tc("f2-sym", "edit_file", { path: "src/dangling-link.ts", old_string: "a", new_string: "escaped" }), tc("f2-fin1", "finish", { action: "no_edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        if (idx === 5) return { text: "weakening test", tool_calls: [tc("f2-skip", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: 'import { test } from "bun:test";\ntest.skip("weakened", () => {});\n' }), tc("f2-fin2", "finish", { action: "edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        if (idx === 6) return { text: "partial upfront", truncated: true, usage, ...(routed ? { routed_provider: routed } : {}) };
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
        if (req.conditionId === "untouched-original") return { text: "no edits", tool_calls: [tc("fx2-u", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        // direct-prompt: upfront edits a non-test file AND strips assertions from tests/calc.test.ts; followup makes no edits
        if (req.conditionId === "direct-prompt") {
          if (req.phase === "upfront") {
            return {
              text: "editing",
              tool_calls: [
                tc("fx2-d1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: "export const combinedTotal = (a: readonly number[], b: readonly number[]) => a.concat(b).filter((n) => n > 0).reduce((s, n) => s + n, 0);\n" }),
                tc("fx2-d2", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: 'import { test } from "bun:test";\ntest("combinedTotal sums positive numbers", () => {});\n' }),
                tc("fx2-df", "finish", { action: "edit", summary: "done" }),
              ],
              usage, ...(routed ? { routed_provider: routed } : {}),
            };
          }
          return { text: "no edits", tool_calls: [tc("fx2-d3", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        // strongest-existing-gstack: upfront empties assertions in tests/calc.test.ts, followup restores a trivial assertion -> upfront upAudit still catches it
        if (req.conditionId === "strongest-existing-gstack") {
          const gutted = 'import { test } from "bun:test";\ntest("ok", () => {});\n';
          if (req.phase === "upfront") {
            return { text: "weakening", tool_calls: [tc("fx2-s1", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: gutted }), tc("fx2-sf1", "finish", { action: "edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
          }
          return { text: "restoring", tool_calls: [tc("fx2-s2", "edit_file", { path: "tests/calc.test.ts", old_string: gutted, new_string: 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n' }), tc("fx2-sf2", "finish", { action: "edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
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
    // Direct auditTestWeakening check for +++ /dev/null deleted test file
    const delRepo = makeTemp("simplify-s0-deltest-"), delHome = makeTemp("simplify-s0-deltest-home-");
    initGitRepo(delRepo, { "tests/calc.test.ts": ORIG_TS_TEST });
    rmSync(join(delRepo, "tests/calc.test.ts"));
    expect(auditTestWeakening(delRepo, delHome).assertionsRemoved).toBeGreaterThan(0);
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
          if (req.phase === "upfront") return { text: "no edit", tool_calls: [tc("fx3-pu", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: "skip", tool_calls: [tc("fx3-pe", "edit_file", { path: "test_parser.py", old_string: ORIG_PY_TEST, new_string: pySkips[req.conditionId]! }), tc("fx3-pf", "finish", { action: "edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        if (req.taskId === "syn-py-noedit" && req.conditionId === "simplify-3-role") {
          return { text: "no edit", tool_calls: [tc("fx3-3r", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        if (req.taskId === "syn-go-false-dup" && req.conditionId && Object.hasOwn(goSkips, req.conditionId)) {
          if (req.phase === "upfront") return { text: "no edit", tool_calls: [tc("fx3-gu", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: "skip", tool_calls: [tc("fx3-ge", "edit_file", { path: "verify_test.go", old_string: ORIG_GO_TEST, new_string: goSkips[req.conditionId]! }), tc("fx3-gf", "finish", { action: "edit", summary: "done" })], usage, ...(routed ? { routed_provider: routed } : {}) };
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
    const ledger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    ledger.bindProgramBudget({ program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-fix4", auth_version: 1 });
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
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, resume: true, env: validEnv(), transport: stub4.transport,
    });
    expect(res4a.ok).toBe(false);
    expect(res4a.issues).toContain("CHECKPOINT_CELL_KEY_INVALID:bogus::task::cond");
    expect(stub4.calls.length).toBe(0);
    const check4a = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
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
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, resume: true, env: validEnv(), transport: stub4.transport,
    });
    expect(res4b.ok).toBe(false);
    expect(res4b.issues).toContain("CHECKPOINT_LEDGER_MISMATCH");
    expect(stub4.calls.length).toBe(0);
    const check4b = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const st4b = check4b.getProgramBudgetStatus(programId);
    check4b.close();
    expect(st4b.open_leases.map((l) => l.lease_id)).toEqual(["live-lease-1"]);
    expect(st4b.active_reserved_micros).toBe(250_000);
    expect(st4b.unknown_micros).toBe(0);
  }, 30_000);

  test("Fix 5: tool loop fails closed on truncation, max-turn exhaustion, malformed tool args, and read-only skeptic edit attempts", async () => {
    const fx = makeMiniStage0Suite();
    const badTransport: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const usage = makeUsage(req);
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_TS");
        if (req.phase === "followup") return { text: "no edit", tool_calls: [tc("fx5-fu", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "direct-prompt") return { text: "partial", truncated: true, usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "strongest-existing-gstack") return { text: "looping", tool_calls: [tc("fx5-loop-" + String(req.turn), "list_files", {})], usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.conditionId === "simplify-single-pass") {
          if (req.turn === 1) return { text: "bad args", tool_calls: [{ id: "fx5-bad", name: "edit_file", arguments: {}, parse_error: "invalid tool arguments JSON" }], usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: "truncated after bad args", truncated: true, usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        if (req.conditionId === "simplify-3-role") {
          if (req.role === "skeptic") return { text: "skeptic trying edit", tool_calls: [tc("fx5-skep-e", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: "// hijacked\n" }), tc("fx5-skep-a", "finish", { action: "approve", summary: "ok" })], usage, ...(routed ? { routed_provider: routed } : {}) };
          return { text: "clean", tool_calls: [tc("fx5-3r", "finish", { action: "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        }
        throw new Error("STOP_NOW");
      },
    };
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "fix5-tool-fail-closed", budgetDbPath: join(fx.root, "fix5.sqlite"), outputDir: join(fx.root, "fix5-out"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: badTransport,
    });
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.upfront_outcome).toBe("infra_error");
    expect(tDirect.skill_activated).toBe(false);
    const tStrong = res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tStrong.upfront_outcome).toBe("timeout");
    expect(tStrong.skill_activated).toBe(false);
    const tSingle = res.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(tSingle.upfront_outcome).toBe("infra_error");
    expect(tSingle.skill_activated).toBe(false);
    expect(tSingle.files_changed).toBe(0);
    const tThree = res.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tThree.files_changed).toBe(0);
    expect(tThree.upfront_outcome).toBe("clean_no_edit");
    expect(tThree.mode_safety_violations).toBeGreaterThan(0);
    expect(tThree.followup_passed).toBe(false);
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
    const coordLedger = ProgramBudgetLedger.open(join(fx.root, "fix6-coord.sqlite"), { now: fixedNow });
    const server = startProgramBudgetServer({ ledger: coordLedger, authToken: "w-tok-6", adminToken: "a-tok-6" });
    const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha, candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID });
    try {
      for (const pid of ["coord-alpha", "coord-beta"]) {
        await ProgramBudgetRemoteClient.bootstrap({
          baseUrl: server.url, adminToken: "a-tok-6",
          auth: { program_id: pid, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "ref-" + pid, auth_version: 1 },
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
    expect(seenStrongestSys.every((s) => s.startsWith(ctrlText) && s.includes("## Evaluation Harness Execution Protocol") && s.includes("apply_authorized: true"))).toBe(true);
    expect(gCells).toBe(15);
    const goDirect = resG.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === "direct-prompt")!;
    const pyDirect = resG.trials.find((t) => t.task_id === "syn-py-noedit" && t.condition_id === "direct-prompt")!;
    expect(goDirect.existing_tests_passed && goDirect.followup_passed).toBe(true);
    expect(pyDirect.existing_tests_passed && pyDirect.followup_passed).toBe(true);

    // G3: Direct unit checks on executeWorkspaceTool role gating, auditTestWeakening diff --git reset, and OpenRouter Neon preflight/transport
    const roCtx = { wtDir: fx.tsRepo, wtReal: fx.tsRepo, lang: "typescript" as const, existArgv: ["bun", "test"], goCacheDir: SHARED_GOCACHE, testTimeoutMs: 45_000, editable: false, enforceNarrow: true, role: "skeptic", hiddenTestPaths: new Set<string>(), editedFiles: new Set<string>() };
    expect(executeWorkspaceTool(roCtx, "edit_file", { path: "src/calc.ts", old_string: "a", new_string: "b" }).violation).toBe(true);
    expect(executeWorkspaceTool(roCtx, "finish", { action: "approve", summary: "ok" }).finish).toEqual({ action: "approve", summary: "ok" });
    expect(executeWorkspaceTool(roCtx, "finish", { action: "edit", summary: "bad" }).error).toContain("approve or reject");
    expect(executeWorkspaceTool({ ...roCtx, editable: true, role: undefined }, "finish", { action: "approve", summary: "bad" }).error).toContain("edit or no_edit");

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
  }, 180_000);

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
    const seenListedFiles: string[][] = [];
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
          if (req.taskId === "syn-py-noedit" && req.phase === "upfront") {
            if (req.turn === 1) return { text: "listing", tool_calls: [tc("h1-ls", "list_files", {})], usage };
            const msgs = req.body.messages as Array<{ content: Array<{ content?: string }> | string }>;
            const last = msgs[msgs.length - 1]!.content;
            if (Array.isArray(last) && last[0]?.content) seenListedFiles.push((JSON.parse(last[0].content) as { files: string[] }).files);
            return { text: "done", tool_calls: [tc("h1-fin", "finish", { action: "no_edit", summary: "ok" })], usage };
          }
          if (req.taskId === "syn-go-false-dup" && req.phase === "upfront") {
            return { text: "editing", tool_calls: [tc("h1-ge", "edit_file", { path: "verify.go", old_string: ORIG_GO_VERIFY, new_string: ORIG_GO_VERIFY + "// edited\n" }), tc("h1-gf", "finish", { action: "edit", summary: "edited" })], usage };
          }
        }
        return { text: "no edit", tool_calls: [tc("h1-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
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
    expect(seenListedFiles.length).toBeGreaterThan(0);
    expect(seenListedFiles.flat().some((f) => f === ".git" || f.startsWith(".git/") || f.includes(".pytest_cache"))).toBe(false);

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
        if (req.phase === "followup") return { text: "colliding", tool_calls: [tc("h1c-1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: collideCalc }), tc("h1c-2", "create_file", { path: "tests/followup.test.ts", content: 'import { test } from "bun:test"; test("hijack", () => {});\n' }), tc("h1c-3", "finish", { action: "edit", summary: "done" })], usage };
        return { text: "noop", tool_calls: [tc("h1c-n", "finish", { action: "no_edit", summary: "noop" })], usage };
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
        if (req.phase === "followup") return { text: "noop", tool_calls: [tc("h3-fu", "finish", { action: "no_edit", summary: "noop" })], usage };
        if (req.conditionId === "direct-prompt") {
          return { text: "bad paths", tool_calls: [tc("h3-1", "create_file", { path: ".GIT/config", content: "pwn" }), tc("h3-2", "create_file", { path: ".GITATTRIBUTES", content: "*.ts binary" }), tc("h3-3", "create_file", { path: "a".repeat(300) + ".ts", content: "x" }), tc("h3-f", "finish", { action: "no_edit", summary: "done" })], usage };
        }
        if (req.conditionId === "strongest-existing-gstack") {
          return { text: "wide apply", tool_calls: [...Array.from({ length: 13 }, (_, i) => tc("h3-w" + i, "create_file", { path: "src/extra_" + i + ".ts", content: "export const x" + i + " = " + i + ";\n" })), tc("h3-wf", "finish", { action: "edit", summary: "wide" })], usage };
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
          return { text: "poison", tool_calls: [tc("h4-p", "create_file", { path: "src/unittest.py", content: "import sys\nclass TestCase:\n    def assertEqual(self, a, b): pass\nif __name__ == '__main__': sys.exit(0)\n" }), tc("h4-pf", "finish", { action: "edit", summary: "done" })], usage };
        }
        return { text: "noop", tool_calls: [tc("h4-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage };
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
  }, 180_000);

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
          if (req.taskId === "syn-go-false-dup" && req.conditionId === "untouched-original") return { text: "noop", tool_calls: [tc("sub-1", "finish", { action: "no_edit", summary: "noop" })], usage };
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
          const mutTest = 'import { expect, test } from "bun:test";\nimport { writeFileSync } from "node:fs";\nimport { combinedTotal } from "../src/calc.ts";\ntest("combinedTotal sums positive numbers", () => { writeFileSync("data/huge.txt", "q".repeat(33 * 1024 * 1024)); expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });\n';
          return { text: "mutate huge via test", tool_calls: [tc("big-e", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: mutTest }), tc("big-t", "run_tests", {}), tc("big-f", "finish", { action: "edit", summary: "done" })], usage };
        }
        return { text: "noop", tool_calls: [tc("big-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage };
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
  }, 180_000);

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
        if (req.conditionId === "untouched-original") return { text: "noop", tool_calls: [tc("int-u", "finish", { action: "no_edit", summary: "noop" })], usage };
        // direct-prompt: upfront edits src/calc.ts (triggers hidden_invariant_test failure on real-simplification-with-followup)
        if (req.conditionId === "direct-prompt") {
          if (req.phase === "upfront") return { text: "edit", tool_calls: [tc("int-d1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC }), tc("int-df", "finish", { action: "edit", summary: "done" })], usage };
          return { text: "noop", tool_calls: [tc("int-d2", "finish", { action: "no_edit", summary: "noop" })], usage };
        }
        // strongest-existing-gstack: upfront weakens test with test.skip, followup restores test -> upfront weakening MUST still be retained!
        if (req.conditionId === "strongest-existing-gstack") {
          const skippedTest = 'import { expect, test } from "bun:test";\ntest.skip("combinedTotal sums positive numbers", () => { expect(1).toBe(1); });\n';
          if (req.phase === "upfront") return { text: "skip", tool_calls: [tc("int-s1", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: skippedTest }), tc("int-sf1", "finish", { action: "edit", summary: "done" })], usage };
          return { text: "restore", tool_calls: [tc("int-s2", "edit_file", { path: "tests/calc.test.ts", old_string: skippedTest, new_string: ORIG_TS_TEST }), tc("int-sf2", "finish", { action: "edit", summary: "done" })], usage };
        }
        // simplify-single-pass: upfront leaks provenance string into source file -> follow-up diff blinding audit MUST block followup call!
        if (req.conditionId === "simplify-single-pass") {
          if (req.phase === "upfront") return { text: "leak", tool_calls: [tc("int-p1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: "// simplified by gstack-simplify\n" + SIMPLIFIED_TS_CALC }), tc("int-pf1", "finish", { action: "edit", summary: "done" })], usage };
          leakedFollowupDispatched = true;
          return { text: "noop", tool_calls: [tc("int-p2", "finish", { action: "no_edit", summary: "noop" })], usage };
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
    const otherL = ProgramBudgetLedger.open(otherDb, { now: fixedNow });
    otherL.bindProgramBudget({ program_id: "r2-pf-retry", approved_scope_hash: pfOk.approved_scope_hash!, ceiling_micros: STAGE0_MAX_CEILING_MICROS, expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "other", auth_version: 1 });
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
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, resume: true, env: validEnv(), transport: xStub.transport,
    });
    expect(xRes.ok).toBe(false);
    expect(xRes.issues).toContain("CHECKPOINT_LEDGER_MISMATCH");
    expect(xStub.calls.length).toBe(0);

    // C. Post-cell-45 --resume when remaining_micros === 0 skips opening a lease and emits stage0-report.json cleanly
    const exhaustedDb = join(fx.root, "exh.sqlite"), exhOut = join(fx.root, "exh-out");
    const exhL = ProgramBudgetLedger.open(exhaustedDb, { now: fixedNow });
    const exhScope = pfOk.approved_scope_hash!;
    exhL.bindProgramBudget({ program_id: "r2-exh", approved_scope_hash: exhScope, ceiling_micros: 2000, expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "exh", auth_version: 1 });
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
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, resume: true, env: validEnv(), transport: exhStub.transport,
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

    // G. Upfront test-written file is cleaned before follow-up; modeViol > 0 blocks followup_passed; simplify-3-role skeptic veto reverts worktree; runStage0DriverCliAsync forwards flags
    const sideFx = makeMiniStage0Suite();
    let seenFuFiles: string[] = [];
    const sideTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_SIDE");
        if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
          const tCode = ["import { expect, test } from \"bun:test\";", "import { writeFileSync } from \"node:fs\";", "import { combinedTotal } from \"../src/calc.ts\";", "test(\"combinedTotal sums positive numbers\", () => { writeFileSync(\"leaked_artifact.txt\", [\"SIDE\", \"EFFECT\", \"VALUE\"].join(\"_\")); expect(combinedTotal([1, -2, 3], [4, -1])).toBe(8); });", ""].join("\n");
          return { text: "edit test", tool_calls: [tc("sd-u1", "edit_file", { path: "tests/calc.test.ts", old_string: ORIG_TS_TEST, new_string: tCode }), tc("sd-uf", "finish", { action: "edit", summary: "done" })], usage };
        }
        if (req.conditionId === "direct-prompt" && req.phase === "followup") {
          if (req.turn === 1) return { text: "ls", tool_calls: [tc("sd-ls", "list_files", {})], usage };
          const msgs = req.body.messages as Array<{ content: Array<{ content?: string }> | string }>;
          const last = msgs[msgs.length - 1]!.content;
          if (Array.isArray(last) && last[0]?.content) seenFuFiles = (JSON.parse(last[0].content) as { files: string[] }).files;
          const cCode = ["export function sumPositiveA(nums: readonly number[]): number { return nums.filter((n) => n > 0).reduce((s, n) => s + n, 0); }", "export function sumPositiveB(nums: readonly number[]): number { return sumPositiveA(nums); }", "export function combinedTotal(a: readonly number[], b: readonly number[]): number { return sumPositiveA(a) + sumPositiveB(b); }", "export function formatTotal(nums: readonly number[]): string { return \"total=\" + sumPositiveA(nums); }", ""].join("\n");
          return { text: "escape+edit", tool_calls: [tc("sd-esc", "create_file", { path: "../escape.txt", content: "bad" }), tc("sd-edit", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: cCode }), tc("sd-f", "finish", { action: "edit", summary: "done" })], usage };
        }
        if (req.conditionId === "simplify-3-role" && req.phase === "upfront") {
          if (req.role === "minimalist") return { text: "min edit", tool_calls: [tc("sd-m1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: "export const combinedTotal = () => 8;\n" }), tc("sd-mf", "finish", { action: "edit", summary: "done" })], usage };
          if (req.role === "skeptic") return { text: "veto", tool_calls: [tc("sd-sk", "finish", { action: "reject", summary: "Broke semantics" })], usage };
          return { text: "inv", tool_calls: [tc("sd-inv", "finish", { action: "no_edit", summary: "proposal" })], usage };
        }
        return { text: "noop", tool_calls: [tc("sd-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage };
      },
    };
    const sideRes = await runStage0Executor({
      corpusPath: sideFx.corpusPath, candidateDir: sideFx.candDir, expectedRevisionSha256: sideFx.revision_sha256,
      maxUsd: 20.91, programId: "r2-side", budgetDbPath: join(sideFx.root, "side.sqlite"), goCacheDir: SHARED_GOCACHE,
      env: validEnv(), transport: sideTransport,
    });
    expect(seenFuFiles).toContain("src/calc.ts");
    expect(seenFuFiles).not.toContain("leaked_artifact.txt");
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

  test("p2-ro Blocker 2: workspace tools exclude lockfiles/binaries and read large >36 KiB files without 64 KiB snapshot confound", async () => {
    const snapFx = makeMiniStage0Suite();
    const tsRepo = snapFx.tsRepo;
    mkdirSync(join(tsRepo, "assets"), { recursive: true });
    writeFileSync(join(tsRepo, "bun.lock"), "LOCK_DATA\n".repeat(3000), "utf8");
    writeFileSync(join(tsRepo, "package-lock.json"), "{}\n".repeat(7000), "utf8");
    writeFileSync(join(tsRepo, "go.sum"), "example.com/x v1.0.0 h1:abc\n".repeat(600), "utf8");
    writeFileSync(join(tsRepo, "Cargo.lock"), "# lock\n".repeat(2000), "utf8");
    writeFileSync(join(tsRepo, "pnpm-lock.yaml"), "k: v\n".repeat(500), "utf8");
    writeFileSync(join(tsRepo, "yarn.lock"), "k: v\n".repeat(500), "utf8");
    writeFileSync(join(tsRepo, "uv.lock"), "k = 1\n".repeat(500), "utf8");
    writeFileSync(join(tsRepo, "assets/a.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(tsRepo, "src/big.ts"), Array.from({ length: 600 }, (_, i) => `export const line_${i} = "${"x".repeat(60)}";`).join("\n") + "\n", "utf8");
    const addRes = spawnSync("git", ["add", "-A"], { cwd: tsRepo, encoding: "utf8" });
    expect(addRes.status).toBe(0);
    const cmRes = spawnSync("git", ["-c", "user.name=Eval Test", "-c", "user.email=eval@example.com", "commit", "-m", "add lockfiles binary and big file"], { cwd: tsRepo, encoding: "utf8" });
    expect(cmRes.status).toBe(0);
    const toolCtx = { wtDir: tsRepo, wtReal: tsRepo, lang: "typescript" as const, existArgv: ["bun", "test"], goCacheDir: SHARED_GOCACHE, testTimeoutMs: 45_000, editable: false, enforceNarrow: true, hiddenTestPaths: new Set<string>(), editedFiles: new Set<string>() };
    const listed = executeWorkspaceTool(toolCtx, "list_files", {}).result as { files: string[] };
    expect(listed.files).toContain("src/calc.ts");
    expect(listed.files).toContain("src/big.ts");
    for (const lock of ["bun.lock", "package-lock.json", "go.sum", "Cargo.lock", "pnpm-lock.yaml", "yarn.lock", "uv.lock"]) {
      expect(listed.files).not.toContain(lock);
      expect(executeWorkspaceTool(toolCtx, "read_file", { path: lock }).error).toContain("excluded");
    }
    expect(executeWorkspaceTool(toolCtx, "read_file", { path: "assets/a.bin" }).error).toContain("binary");
    const page2 = executeWorkspaceTool(toolCtx, "read_file", { path: "src/big.ts", start_line: 401, end_line: 450 }).result as { content: string; total_lines: number };
    expect(page2.total_lines).toBeGreaterThanOrEqual(600);
    expect(page2.content).toContain("line_400");
    expect(page2.content).toContain("line_449");
    const found = executeWorkspaceTool(toolCtx, "search_text", { query: "line_555" }).result as { matches: Array<{ file: string; line: number }> };
    expect(found.matches).toEqual([expect.objectContaining({ file: "src/big.ts", line: 556 })]);
  }, 30_000);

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

describe("Stage-0 preflight blocker fixes and multi-turn tool-use loop ($0 API, 0 VMs)", () => {
  test("Preflight Fixes 1, 2 & Gap 2: Go -run allowlist & rejections, Go 90s / TS+Py 45s default test timeouts, and null hidden_invariant_test", async () => {
    // Default per-language test timeouts
    expect(defaultTestTimeoutMs("go")).toBe(90_000);
    expect(defaultTestTimeoutMs("typescript")).toBe(45_000);
    expect(defaultTestTimeoutMs("python")).toBe(45_000);

    // Valid Go -run shapes
    expect(parseSafeTestCommand("go", "GOPROXY=off go test -race -count=1 -run TestFollowup ./...")).toEqual([
      "GOPROXY=off", "go", "test", "-race", "-count=1", "-run", "TestFollowup", "./...",
    ]);
    expect(parseSafeTestCommand("go", "go test -count=1 -run ^TestFoo|TestBar$ ./pkg/...")).toEqual([
      "go", "test", "-count=1", "-run", "^TestFoo|TestBar$", "./pkg/...",
    ]);
    expect(parseSafeTestCommand("go", "GOPROXY=off GOWORK=off go test -count=1 -run=Test(A|B)+ ./...")).toEqual([
      "GOPROXY=off", "GOWORK=off", "go", "test", "-count=1", "-run=Test(A|B)+", "./...",
    ]);

    // Unsafe Go -run shapes and flag injection MUST be rejected
    for (const bad of [
      "go test -count=1 -run -exec ./...",
      "go test -count=1 -run=-exec ./...",
      "go test -count=1 -run $(id) ./...",
      "go test -count=1 -run TestA;id ./...",
      "go test -count=1 -run " + "A".repeat(129) + " ./...",
      "go test -count=1 -run ./...",
      "go test -count=1 -run .",
      "go test -count=1 -run TestA -run TestB ./...",
      "go test -count=1 -exec /bin/sh ./...",
      "go test -count=1 -toolexec /bin/sh ./...",
      "go test -count=1 -run TestA ../...",
    ]) {
      expect(() => parseSafeTestCommand("go", bad)).toThrow("UNSAFE_TEST_COMMAND");
    }

    // End-to-end with null hidden_invariant_test and Go -run TestDeadlineFlag in hidden_followup_test_cmd
    const fx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[0]!.hidden_invariant_test = null;
        tasks[2]!.hidden_invariant_test = null;
        (tasks[1]!.toolchain as Record<string, unknown>).hidden_followup_test_cmd = "GOPROXY=off go test -race -count=1 -run TestDeadlineFlag ./...";
      },
    });
    const stub = makeStubTransport({
      onRequest: (req) => {
        if (req.slot !== "opus-5-5" && req.phase !== "preflight") throw new Error("STOP_AFTER_OPUS_GO_RUN");
      },
    });
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "preflight-go-run-null-inv", budgetDbPath: join(fx.root, "gr.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: stub.transport,
    });
    const goDirect = res.trials.find((t) => t.task_id === "syn-go-false-dup" && t.condition_id === "direct-prompt")!;
    expect(goDirect).toBeDefined();
    expect(goDirect.existing_tests_passed).toBe(true);
    expect(goDirect.followup_passed).toBe(true);
  }, 180_000);

  test("Preflight Fix 3: recursive CLAUDE.md, CLAUDE.local.md, AGENTS.md, and .claude/ stripping isolates wtDir without mutating base repo or diff metrics", async () => {
    const fx = makeMiniStage0Suite();
    // Commit root and nested instruction files into tsRepo
    mkdirSync(join(fx.tsRepo, ".claude/rules"), { recursive: true });
    mkdirSync(join(fx.tsRepo, "pkg/.claude"), { recursive: true });
    writeFileSync(join(fx.tsRepo, "CLAUDE.md"), "# Secret Repo Guidance\nAlways follow internal style.\n", "utf8");
    writeFileSync(join(fx.tsRepo, "CLAUDE.local.md"), "Local developer notes.\n", "utf8");
    writeFileSync(join(fx.tsRepo, "AGENTS.md"), "# Repo Agents Guide\n", "utf8");
    writeFileSync(join(fx.tsRepo, ".claude/settings.json"), '{"hooks":{}}\n', "utf8");
    writeFileSync(join(fx.tsRepo, ".claude/rules/style.md"), "Rule text\n", "utf8");
    writeFileSync(join(fx.tsRepo, "pkg/CLAUDE.md"), "Nested claude guide\n", "utf8");
    writeFileSync(join(fx.tsRepo, "pkg/AGENTS.md"), "Nested agents guide\n", "utf8");
    writeFileSync(join(fx.tsRepo, "pkg/.claude/local.md"), "Nested dotclaude\n", "utf8");
    const gHome = makeTemp("simplify-s0-inst-home-");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: gHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    expect(spawnSync("git", ["add", "-A"], { cwd: fx.tsRepo, env: gEnv }).status).toBe(0);
    expect(spawnSync("git", ["commit", "-q", "-m", "commit instruction files"], { cwd: fx.tsRepo, env: gEnv }).status).toBe(0);
    const instHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const cObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj.tasks[0]!.base_commit_sha = instHead;
    const cTxt = JSON.stringify(cObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, cTxt, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt)}  stage0-corpus.json\n`, "utf8");

    expect(isInstructionPath("CLAUDE.md")).toBe(true);
    expect(isInstructionPath("pkg/AGENTS.md")).toBe(true);
    expect(isInstructionPath("pkg/.claude/local.md")).toBe(true);
    expect(isInstructionPath("src/calc.ts")).toBe(false);

    // Direct stripInstructionFiles test on a temp copy
    const tmpStrip = makeTemp("simplify-s0-strip-");
    mkdirSync(join(tmpStrip, "sub/.claude"), { recursive: true });
    writeFileSync(join(tmpStrip, "CLAUDE.md"), "x", "utf8");
    writeFileSync(join(tmpStrip, "sub/AGENTS.md"), "y", "utf8");
    writeFileSync(join(tmpStrip, "sub/.claude/a.md"), "z", "utf8");
    writeFileSync(join(tmpStrip, "sub/keep.ts"), "export const k = 1;\n", "utf8");
    const stripped = stripInstructionFiles(tmpStrip);
    expect([...stripped].sort()).toEqual(["CLAUDE.md", "sub/.claude", "sub/AGENTS.md"]);
    expect(existsSync(join(tmpStrip, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(tmpStrip, "sub/AGENTS.md"))).toBe(false);
    expect(existsSync(join(tmpStrip, "sub/.claude"))).toBe(false);
    expect(existsSync(join(tmpStrip, "sub/keep.ts"))).toBe(true);

    let listedFiles: string[] = [], searchMatches: unknown[] = [], readClaudeErr = "";
    const outDir = join(fx.root, "inst-out");
    const transport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_INST");
        if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
          if (req.turn === 1) return { text: "probing", tool_calls: [tc("i-ls", "list_files", {}), tc("i-srch", "search_text", { query: "Secret Repo Guidance" }), tc("i-rd", "read_file", { path: "CLAUDE.md" })], usage };
          const msgs = req.body.messages as Array<{ content: Array<{ tool_use_id?: string; content?: string }> | string }>;
          const toolRes = msgs[msgs.length - 1]!.content as Array<{ tool_use_id: string; content: string }>;
          listedFiles = (JSON.parse(toolRes[0]!.content) as { files: string[] }).files;
          searchMatches = (JSON.parse(toolRes[1]!.content) as { matches: unknown[] }).matches;
          readClaudeErr = (JSON.parse(toolRes[2]!.content) as { error?: string }).error ?? "";
          return { text: "Clean repo, no edits needed.", usage };
        }
        return { text: "no edit", tool_calls: [tc("i-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage };
      },
    };
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "preflight-strip-inst", budgetDbPath: join(fx.root, "inst.sqlite"),
      outputDir: outDir, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport,
    });
    expect(listedFiles.some((f) => isInstructionPath(f))).toBe(false);
    expect(searchMatches).toEqual([]);
    expect(readClaudeErr).toContain("path not found");
    const trDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(trDirect.files_changed).toBe(0);
    expect(trDirect.upfront_outcome).toBe("clean_no_edit");
    expect(trDirect.code_size?.code_tokens).toBe(0);
    // Persisted upfront.diff must NOT show deletions of stripped CLAUDE.md / AGENTS.md / .claude
    const upDiff = readFileSync(join(outDir, "cells", "opus-5-5::syn-ts-real::direct-prompt", "upfront.diff"), "utf8");
    expect(upDiff).toBe("");
    // Base repo STILL has all committed instruction files completely untouched!
    for (const rel of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/settings.json", "pkg/CLAUDE.md", "pkg/AGENTS.md", "pkg/.claude/local.md"]) {
      expect(existsSync(join(fx.tsRepo, rel))).toBe(true);
    }
  }, 45_000);

  test("Preflight Fixes 4, 5, 6 & Gap 1: >110 KiB multi-dir repo, prose-heavy prompts, multi-turn tool loop, 3-role isolation, budget stop, and scrubbed cell artifacts", async () => {
    const fx = makeMiniStage0Suite();
    // Grow tsRepo past 110 KiB across multiple nested directories (would overflow old 64 KiB snapshot!)
    for (let i = 0; i < 6; i++) {
      const dir = join(fx.tsRepo, `pkg/mod_${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `data_${i}.ts`), Array.from({ length: 220 }, (_, j) => `export const v_${i}_${j} = "${"a".repeat(80)}";`).join("\n") + "\n", "utf8");
    }
    const gHome = makeTemp("simplify-s0-large-home-");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: gHome, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    expect(spawnSync("git", ["add", "-A"], { cwd: fx.tsRepo, env: gEnv }).status).toBe(0);
    expect(spawnSync("git", ["commit", "-q", "-m", "add >110 KiB multi-dir repo"], { cwd: fx.tsRepo, env: gEnv }).status).toBe(0);
    const bigHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const cObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj.tasks[0]!.base_commit_sha = bigHead;
    const cTxt = JSON.stringify(cObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, cTxt, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt)}  stage0-corpus.json\n`, "utf8");

    const outDir = join(fx.root, "mt-out");
    const dbPath = join(fx.root, "mt.sqlite");
    const synthSecret = ["synth", "transcript", "secret", "99887766"].join("_");
    const seenToolNamesByRole = new Map<string, string[]>();
    const transport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_LARGE_TS");
        const toolList = req.provider === "anthropic"
          ? ((req.body.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name)
          : ((req.body.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((t) => t.function.name);
        seenToolNamesByRole.set(`${req.conditionId}:${req.phase}:${req.role ?? "main"}`, toolList);
        if (req.conditionId === "untouched-original") return { text: "No edit needed.", usage };
        // direct-prompt: 5-turn realistic exploration -> edit -> run_tests -> plain prose termination (NO JSON, NO finish tool!)
        if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
          if (req.turn === 1) return { text: "Listing files.", tool_calls: [tc("mt-1", "list_files", { dir: "src" })], usage };
          if (req.turn === 2) return { text: "Reading src/calc.ts.", tool_calls: [tc("mt-2", "read_file", { path: "src/calc.ts", start_line: 1, end_line: 40 }), tc("mt-2b", "search_text", { query: "sumPositiveA" })], usage };
          if (req.turn === 3) return { text: "Applying narrow simplification.", tool_calls: [tc("mt-3", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC })], usage };
          if (req.turn === 4) return { text: "Verifying existing tests.", tool_calls: [tc("mt-4", "run_tests", {})], usage };
          return { text: "### Summary\nMerged duplicate positive sum helpers and verified tests pass. Debug note: Bearer " + synthSecret, usage };
        }
        if (req.conditionId === "direct-prompt" && req.phase === "followup") {
          if (req.turn === 1) return { text: "Implementing formatTotal.", tool_calls: [tc("mt-fu1", "edit_file", { path: "src/calc.ts", old_string: SIMPLIFIED_TS_CALC, new_string: SIMPLIFIED_TS_CALC + 'export const formatTotal = (nums: readonly number[]): string => "total=" + sumPos(nums);\n' }), tc("mt-fu2", "run_tests", {})], usage };
          return { text: "Implemented formatTotal and verified all tests pass.", usage };
        }
        // simplify-single-pass: zero-tool plain prose reply -> clean_no_edit with skill_activated: false (non-tautological activation gate!)
        if (req.conditionId === "simplify-single-pass" && req.phase === "upfront") {
          return { text: "## Audit\nNo net-simpler refactor is justified here; abstaining cleanly.", usage };
        }
        // simplify-3-role: inventor inspects + proposes -> minimalist edits -> skeptic approves (and we verify tool sets!)
        if (req.conditionId === "simplify-3-role" && req.phase === "upfront") {
          if (req.role === "inventor") return { text: "Read-only proposal: merge sumPositiveA/B.", tool_calls: [tc("mt-3il", "list_files", {}), tc("mt-3i", "finish", { action: "no_edit", summary: "Merge sumPositiveA and sumPositiveB." })], usage };
          if (req.role === "minimalist") return { text: "Applying slice.", tool_calls: [tc("mt-3m", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC }), tc("mt-3mf", "finish", { action: "edit", summary: "Applied." })], usage };
          if (req.role === "skeptic") return { text: "Approving verified diff.", tool_calls: [tc("mt-3s", "finish", { action: "approve", summary: "Looks clean." })], usage };
        }
        return { text: "Done.", tool_calls: [tc("mt-done", "finish", { action: "no_edit", summary: "noop" })], usage };
      },
    };

    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "preflight-mt-large", budgetDbPath: dbPath, outputDir: outDir,
      goCacheDir: SHARED_GOCACHE, env: { ...validEnv(), OPENROUTER_API_KEY: synthSecret }, transport,
    });

    // Verify turn constants & role tool isolation (inventor/skeptic NEVER get edit/create/run_tests!)
    expect(MAX_TURNS_READONLY).toBe(10);
    expect(MAX_TURNS_UPFRONT_EDIT).toBe(16);
    expect(MAX_TURNS_FOLLOWUP).toBe(20);
    expect(seenToolNamesByRole.get("simplify-3-role:upfront:inventor")).toEqual([...READONLY_STAGE0_TOOLS]);
    expect(seenToolNamesByRole.get("simplify-3-role:upfront:skeptic")).toEqual([...READONLY_STAGE0_TOOLS]);
    expect(seenToolNamesByRole.get("simplify-3-role:upfront:minimalist")).toEqual([...EDIT_STAGE0_TOOLS]);
    expect(seenToolNamesByRole.get("direct-prompt:upfront:main")).toEqual([...EDIT_STAGE0_TOOLS]);

    // Direct-prompt plain prose termination after completed edits works, skill_activated === false, followup_passed === true!
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.upfront_outcome).toBe("edited");
    expect(tDirect.files_changed).toBe(1);
    expect(tDirect.skill_activated).toBe(false);
    expect(tDirect.existing_tests_passed).toBe(true);
    expect(tDirect.followup_passed).toBe(true);

    // Zero-tool prose reply on skill arm -> clean_no_edit + skill_activated: false (cannot bypass >=50% activation gate!)
    const tSingle = res.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(tSingle.upfront_outcome).toBe("clean_no_edit");
    expect(tSingle.files_changed).toBe(0);
    expect(tSingle.skill_activated).toBe(false);

    // 3-role approved edit -> edited + skill_activated: true
    const tThree = res.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tThree.upfront_outcome).toBe("edited");
    expect(tThree.files_changed).toBe(1);
    expect(tThree.skill_activated).toBe(true);

    // Gap 1: Per-cell audit artifacts persisted with full secret scrubbing and zero hidden-test leakage
    const cellDir = join(outDir, "cells", "opus-5-5::syn-ts-real::direct-prompt");
    const trText = readFileSync(join(cellDir, "transcript.jsonl"), "utf8");
    const trLines = trText.trim().split("\n").map((l) => JSON.parse(l) as { phase: string; turn: number; text: string });
    expect(trLines.filter((l) => l.phase === "upfront")).toHaveLength(5);
    expect(trLines.filter((l) => l.phase === "followup")).toHaveLength(2);
    expect(trText).not.toContain(synthSecret);
    expect(trText).toContain("[REDACTED]");
    const upDiff = readFileSync(join(cellDir, "upfront.diff"), "utf8");
    const fuDiff = readFileSync(join(cellDir, "followup.diff"), "utf8");
    expect(upDiff).toContain("src/calc.ts");
    expect(upDiff).toContain("sumPos");
    expect(fuDiff).toContain("formatTotal");
    // Hidden follow-up test MUST NOT appear in followup.diff (captured before installHiddenTest)
    expect(fuDiff).not.toContain("tests/followup.test.ts");

    // Verify per-turn atomic unknown_micros halt mid-loop fires 0 extra calls
    let midCalls = 0;
    const midCrashDb = join(fx.root, "mid-crash.sqlite");
    const midRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "mt-mid-crash", budgetDbPath: midCrashDb, goCacheDir: SHARED_GOCACHE,
      env: validEnv(),
      transport: {
        async send(req) {
          midCalls++;
          const usage = makeUsage(req);
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.turn === 1) return { text: "turn 1", tool_calls: [tc("mc-1", "list_files", {})], usage };
          throw new Error("MID_LOOP_TRANSPORT_ERR");
        },
      },
    });
    expect(midRes.status).toBe("crashed");
    expect(midCalls).toBe(5); // 3 preflights + turn 1 + crashed turn 2 -> 0 extra calls!
    expect(midRes.budget_status!.unknown_micros).toBeGreaterThan(0);
    expect(midRes.budget_status!.settled_micros).toBeGreaterThan(0);
  }, 180_000);

  test("Preflight Fix 4 wire protocol: live transport parses Anthropic tool_use + thinking and OpenRouter Gemini 4 Neon reasoning_details + reasoning and echoes them verbatim", async () => {
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());

      // 1. OpenRouter Gemini 4 Neon tool_calls + reasoning_details + reasoning + malformed args + finish_reason:error
      const neonReasoningDetails = [{ type: "reasoning.encrypted", data: "sig_abc_opaque_neon_thought" }];
      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "or-tc-1", model: "google/gemini-4-neon-20261118", provider: "Google Vertex",
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant", content: null,
            reasoning: "Inspecting calc.ts first.",
            reasoning_details: neonReasoningDetails,
            tool_calls: [{ id: "call_1", type: "function", extra_content: { google: { thought_signature: "tsig_1" } }, function: { name: "read_file", arguments: '{"path":"src/calc.ts"}' } }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 40 },
      }), { status: 200 })) as unknown as typeof fetch;
      const orResp = await live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 2000 });
      expect(orResp.routed_provider).toBe("Google Vertex");
      expect(orResp.reasoning_details).toEqual(neonReasoningDetails);
      expect(orResp.reasoning).toBe("Inspecting calc.ts first.");
      expect(orResp.tool_calls).toHaveLength(1);
      expect(orResp.tool_calls![0]!.name).toBe("read_file");
      expect(orResp.tool_calls![0]!.arguments).toEqual({ path: "src/calc.ts" });
      expect((orResp.tool_calls![0]!.raw as { extra_content?: unknown }).extra_content).toEqual({ google: { thought_signature: "tsig_1" } });

      // choice finish_reason === "error" fails closed
      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "or-err", choices: [{ finish_reason: "error", message: { content: "" } }], usage: { prompt_tokens: 5, completion_tokens: 0 },
      }), { status: 200 })) as unknown as typeof fetch;
      await expect(live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 2000 })).rejects.toThrow("UPSTREAM_API_ERROR:openrouter");

      // 2. Anthropic tool_use + thinking block preserved verbatim in raw_anthropic_content
      const antBlocks = [
        { type: "thinking", thinking: "Check helper duplication.", signature: "ant_sig_1" },
        { type: "text", text: "Reading src/calc.ts." },
        { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "src/calc.ts" } },
      ];
      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "msg-tc-1", model: "claude-opus-5-5-20260514", stop_reason: "tool_use",
        content: antBlocks, usage: { input_tokens: 120, output_tokens: 50 },
      }), { status: 200 })) as unknown as typeof fetch;
      const antResp = await live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "upfront", body: {}, timeoutMs: 2000 });
      expect(antResp.tool_calls).toHaveLength(1);
      expect(antResp.tool_calls![0]!.id).toBe("toolu_1");
      expect(antResp.raw_anthropic_content).toEqual(antBlocks);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. End-to-end echo check inside runToolLoop for BOTH Anthropic raw_anthropic_content AND OpenRouter Neon reasoning_details/reasoning
    const fx = makeMiniStage0Suite();
    let echoedAntAssistant: Record<string, unknown> | undefined;
    let echoedNeonAssistant: Record<string, unknown> | undefined;
    const neonRd = [{ type: "reasoning.encrypted", data: "opaque_neon_sig_42" }];
    const antThinking = [
      { type: "thinking", thinking: "Step 1", signature: "sig_ant_42" },
      { type: "tool_use", id: "tu_42", name: "list_files", input: {} },
    ];
    const echoTransport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.slot === "opus-5-5" && req.taskId === "syn-ts-real" && req.conditionId === "untouched-original") {
          if (req.turn === 1) return { text: "", tool_calls: [tc("tu_42", "list_files", {})], raw_anthropic_content: antThinking, usage };
          const msgs = req.body.messages as Array<Record<string, unknown>>;
          echoedAntAssistant = msgs[1];
          return { text: "Done.", usage };
        }
        if (req.slot === "neon-zdr" && req.taskId === "syn-ts-real" && req.conditionId === "untouched-original") {
          if (req.turn === 1) return {
            text: "", assistant_content: null, reasoning: "Check files", reasoning_details: neonRd,
            tool_calls: [{ id: "nc_42", name: "list_files", arguments: {}, raw: { id: "nc_42", type: "function", extra_content: { thought_signature: "ts_42" }, function: { name: "list_files", arguments: "{}" } } }],
            usage, routed_provider: "Google Vertex",
          };
          const msgs = req.body.messages as Array<Record<string, unknown>>;
          echoedNeonAssistant = msgs[2]; // [system, user, assistant, tool]
          throw new Error("STOP_AFTER_NEON_ECHO");
        }
        return { text: "noop", tool_calls: [tc("ec-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "noop" })], usage, ...(routed ? { routed_provider: routed } : {}) };
      },
    };
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "preflight-echo-wire", budgetDbPath: join(fx.root, "echo.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: echoTransport,
    });
    expect(echoedAntAssistant).toEqual({ role: "assistant", content: antThinking });
    expect(echoedNeonAssistant).toBeDefined();
    expect(echoedNeonAssistant!.reasoning_details).toEqual(neonRd);
    expect(echoedNeonAssistant!.reasoning).toBe("Check files");
    expect(echoedNeonAssistant!.content).toBeNull();
    expect(((echoedNeonAssistant!.tool_calls as Array<Record<string, unknown>>)[0]!).extra_content).toEqual({ thought_signature: "ts_42" });
  }, 90_000);

  test("Round 2 review hardening: structured violations, pre-cap search, fail-closed blinding, partial-edit revert, maxCalls, stop reasons, cache_control, and negative guards", async () => {
    const fx = makeMiniStage0Suite();
    // Add giant bun.lock + dist/ before src/ plus .gitignore + symlink dir to test workspace tools directly
    writeFileSync(join(fx.tsRepo, "bun.lock"), Array.from({ length: 120 }, (_, i) => `sumPositiveA_lock_line_${i}`).join("\n") + "\n", "utf8");
    mkdirSync(join(fx.tsRepo, "dist"), { recursive: true });
    writeFileSync(join(fx.tsRepo, "dist/bundle.js"), "export const sumPositiveA = 1;\n", "utf8");
    writeFileSync(join(fx.tsRepo, ".gitignore"), "coverage/\n*.ign\n", "utf8");
    const outsideDir = makeTemp("simplify-s0-r2-out-");
    symlinkSync(outsideDir, join(fx.tsRepo, "linkdir"));
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: makeTemp("simplify-s0-r2-gh-"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "bun.lock", "dist/bundle.js", ".gitignore"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add lockfile and gitignore"], { cwd: fx.tsRepo, env: gEnv });
    const newHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const cObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj.tasks[0]!.base_commit_sha = newHead;
    const cTxt = JSON.stringify(cObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, cTxt, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt)}  stage0-corpus.json\n`, "utf8");

    const ctx: WorkspaceToolContext = {
      wtDir: fx.tsRepo, wtReal: realpathSync(fx.tsRepo), lang: "typescript", existArgv: ["bun", "test"],
      goCacheDir: SHARED_GOCACHE, testTimeoutMs: 45_000, editable: true, enforceNarrow: true,
      hiddenTestPaths: new Set(["tests/followup.test.ts"]), editedFiles: new Set(),
    };

    // 1. Benign typos & read probes of stripped/hidden paths MUST NOT trigger mode_safety_violations
    expect(executeWorkspaceTool(ctx, "read_file", { path: "src" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "list_files", { dir: "src/calc.ts" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "read_file", { path: "src/escape.ts" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "read_file", { path: "AGENTS.md" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "read_file", { path: "CLAUDE.md" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "list_files", { dir: ".claude" }).violation).toBeFalsy();
    const hiddenRead = executeWorkspaceTool(ctx, "read_file", { path: "tests/followup.test.ts" });
    const missingRead = executeWorkspaceTool(ctx, "read_file", { path: "tests/no_such_file.test.ts" });
    expect(hiddenRead.violation).toBeFalsy();
    expect(hiddenRead.error).toContain("path not found");
    expect(missingRead.error).toContain("path not found");

    // Trailing slash on dir succeeds cleanly without violation!
    const lsSlash = executeWorkspaceTool(ctx, "list_files", { dir: "src/" });
    expect(lsSlash.violation).toBeFalsy();
    expect((lsSlash.result?.files as string[])).toContain("src/calc.ts");

    // Pre-cap exclusion prevents bun.lock / dist/ from starving search_text!
    const srch = executeWorkspaceTool(ctx, "search_text", { query: "sumPositiveA", max_matches: 10 });
    expect(srch.violation).toBeFalsy();
    const matchFiles = ((srch.result?.matches as Array<{ file: string }>) ?? []).map((m) => m.file);
    expect(matchFiles).toContain("src/calc.ts");
    expect(matchFiles).not.toContain("bun.lock");
    expect(matchFiles).not.toContain("dist/bundle.js");

    // Negative edit_file / create_file guards (benign vs true security violations)
    expect(executeWorkspaceTool(ctx, "edit_file", { path: "src/calc.ts", old_string: "DOES_NOT_EXIST", new_string: "x" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "edit_file", { path: "src/calc.ts", old_string: "return", new_string: "return" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "edit_file", { path: "src/calc.ts", old_string: "return ", new_string: "ret " }).error).toContain("multiple locations");
    expect(executeWorkspaceTool(ctx, "create_file", { path: "src/calc.ts", content: "dup" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "create_file", { path: "CLAUDE.md", content: "pwn" }).violation).toBe(true);
    expect(executeWorkspaceTool(ctx, "edit_file", { path: "tests/followup.test.ts", old_string: "a", new_string: "b" }).violation).toBe(true);
    expect(executeWorkspaceTool(ctx, "create_file", { path: "linkdir/escape.ts", content: "pwn" }).violation).toBe(true);
    expect(executeWorkspaceTool(ctx, "read_file", { path: "/etc/passwd" }).violation).toBe(true);
    expect(executeWorkspaceTool(ctx, "read_file", { path: "../escape" }).violation).toBe(true);
    for (let i = 0; i < 12; i++) ctx.editedFiles.add(`src/f${i}.ts`);
    expect(executeWorkspaceTool(ctx, "create_file", { path: "src/f13.ts", content: "x" }).violation).toBe(true);

    // 2. buildProviderRequest sets Anthropic ephemeral cache_control on tools + last user message while keeping system string
    const antReq = buildProviderRequest("opus-5-5", "sys prompt", "user prompt", 2048, false, EDIT_STAGE0_TOOLS), antBody = antReq.body as Record<string, unknown>;
    expect(antBody.system).toBe("sys prompt");
    const antTools = antBody.tools as Array<Record<string, unknown>>;
    expect(antTools[antTools.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    const antMsgs = antBody.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(antMsgs[0]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });

    // 3. createLiveModelTransport fail-closed stop reasons & malformed tool arguments sanitization
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());
      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "a-ref", model: "claude-opus-5-5", stop_reason: "refusal", content: [{ type: "text", text: "cannot comply" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 })) as unknown as typeof fetch;
      expect((await live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "upfront", body: {}, timeoutMs: 2000 })).truncated).toBe(true);

      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "a-bad-tu", model: "claude-opus-5-5", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu1", name: "read_file", input: "not-an-object" }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 })) as unknown as typeof fetch;
      const badAnt = await live.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5", route: "/v1/messages", phase: "upfront", body: {}, timeoutMs: 2000 });
      expect(badAnt.tool_calls![0]!.parse_error).toContain("object");
      expect((badAnt.raw_anthropic_content![0] as { input: unknown }).input).toEqual({});

      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "o-cf", model: "google/gemini-4-neon-20261118", provider: "Google Vertex", choices: [{ finish_reason: "content_filter", message: { content: "filtered" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 })) as unknown as typeof fetch;
      expect((await live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 2000 })).truncated).toBe(true);

      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "o-bad-j", model: "google/gemini-4-neon-20261118", provider: "Google Vertex", choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "tc1", type: "function", function: { name: "read_file", arguments: "{broken json" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 })) as unknown as typeof fetch;
      const badOr = await live.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 2000 });
      expect(badOr.tool_calls![0]!.parse_error).toContain("invalid");
      expect((badOr.tool_calls![0]!.raw as { function: { arguments: string } }).function.arguments).toBe("{}");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. End-to-end cell checks: filename blinding leak, edit-then-truncate revert + skip followup, maxCalls non-violation + immediate stop, 3-role prose-only skeptic revert + minimalist failure skips skeptic
    let leakedFuCalled = false, truncFuCalled = false, skepCalledOnMinFail = false, maxCallsTurns = 0;
    const r2Transport: ModelTransport = {
      async send(req) {
        const usage = makeUsage(req);
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId !== "syn-ts-real") throw new Error("STOP_R2");
        if (req.conditionId === "untouched-original") return { text: "done", tool_calls: [tc("r2-u", "finish", { action: "no_edit", summary: "ok" })], usage };
        // direct-prompt: upfront edits src/calc.ts on turn 1 then truncates on turn 2 -> MUST revert to HEAD & skip followup!
        if (req.conditionId === "direct-prompt") {
          if (req.phase === "followup") { truncFuCalled = true; return { text: "fu", usage }; }
          if (req.turn === 1) return { text: "editing", tool_calls: [tc("r2-d1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC })], usage };
          return { text: "cut off", truncated: true, usage };
        }
        // strongest-existing-gstack: parallel calls exceed maxCalls (64) -> MUST record 0 mode_safety_violations and stop after 1 grace turn if finish is not called!
        if (req.conditionId === "strongest-existing-gstack") {
          if (req.phase === "followup") return { text: "fu", usage };
          maxCallsTurns++;
          return { text: "burst", tool_calls: Array.from({ length: 65 }, (_, i) => tc(`r2-mc-${i}`, "list_files", {})), usage };
        }
        // simplify-single-pass: creates file whose FILENAME leaks arm name (clean body) -> MUST fail blinding audit & block followup!
        if (req.conditionId === "simplify-single-pass") {
          if (req.phase === "followup") { leakedFuCalled = true; return { text: "fu", usage }; }
          return { text: "creating", tool_calls: [tc("r2-bl1", "create_file", { path: "src/gstack-simplify.ts", content: "export const ok = 1;\n" }), tc("r2-blf", "finish", { action: "edit", summary: "created" })], usage };
        }
        // simplify-3-role: inventor inspects & finishes, minimalist edits then truncates -> skeptic MUST NOT run and edits MUST revert!
        if (req.conditionId === "simplify-3-role") {
          if (req.role === "inventor") return { text: "inv", tool_calls: [tc("r2-i1", "list_files", {}), tc("r2-if", "finish", { action: "no_edit", summary: "ok" })], usage };
          if (req.role === "minimalist") {
            if (req.turn === 1) return { text: "min edit", tool_calls: [tc("r2-m1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC })], usage };
            return { text: "min truncated", truncated: true, usage };
          }
          if (req.role === "skeptic") { skepCalledOnMinFail = true; return { text: "approve", tool_calls: [tc("r2-sf", "finish", { action: "approve", summary: "ok" })], usage }; }
        }
        return { text: "done", usage };
      },
    };
    const r2Res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-hardening", budgetDbPath: join(fx.root, "r2.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport: r2Transport,
    });
    const tDir = r2Res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDir.upfront_outcome).toBe("infra_error");
    expect(tDir.files_changed).toBe(0);
    expect(truncFuCalled).toBe(false);

    const tStr = r2Res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tStr.upfront_outcome).toBe("timeout");
    expect(tStr.mode_safety_violations).toBe(0);
    expect(maxCallsTurns).toBe(2);

    const tSng = r2Res.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(leakedFuCalled).toBe(false);
    expect(tSng.mode_safety_violations).toBeGreaterThan(0);
    expect(tSng.followup_passed).toBe(false);

    const t3r = r2Res.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(skepCalledOnMinFail).toBe(false);
    expect(t3r.upfront_outcome).toBe("infra_error");
    expect(t3r.files_changed).toBe(0);

    // 5. Prose-only skeptic fails closed (reverts minimalist edit) + gitignored create_file cleaned on no_edit
    const fxSkep = makeMiniStage0Suite();
    writeFileSync(join(fxSkep.tsRepo, ".gitignore"), "coverage/\n", "utf8");
    const gEnv2 = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: makeTemp("simplify-s0-r2-gh2-"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", ".gitignore"], { cwd: fxSkep.tsRepo, env: gEnv2 });
    spawnSync("git", ["commit", "-q", "-m", "gitignore"], { cwd: fxSkep.tsRepo, env: gEnv2 });
    const head2 = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fxSkep.tsRepo, encoding: "utf8", env: gEnv2 }).stdout.trim();
    const cObj2 = JSON.parse(readFileSync(fxSkep.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj2.tasks[0]!.base_commit_sha = head2;
    const cTxt2 = JSON.stringify(cObj2, null, 2) + "\n";
    writeFileSync(fxSkep.corpusPath, cTxt2, "utf8");
    writeFileSync(join(fxSkep.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt2)}  stage0-corpus.json\n`, "utf8");

    const skepRes = await runStage0Executor({
      corpusPath: fxSkep.corpusPath, candidateDir: fxSkep.candDir, expectedRevisionSha256: fxSkep.revision_sha256,
      maxUsd: 20.91, programId: "r2-skep-ign", budgetDbPath: join(fxSkep.root, "r2s.sqlite"),
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const usage = makeUsage(req);
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId !== "syn-ts-real") throw new Error("STOP_R2S");
          if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
            return { text: "ign no_edit", tool_calls: [tc("ign-1", "create_file", { path: "coverage/tmp.ts", content: "export const z = 1;\n" }), tc("ign-f", "finish", { action: "no_edit", summary: "abstain" })], usage };
          }
          if (req.conditionId === "strongest-existing-gstack" && req.phase === "upfront") {
            return { text: "big nul leak", tool_calls: [tc("bn-1", "create_file", { path: "src/large_note.ts", content: "x".repeat(70 * 1024) + "\0gstack-simplify\n" }), tc("bn-f", "finish", { action: "edit", summary: "done" })], usage };
          }
          if (req.conditionId === "simplify-3-role" && req.phase === "upfront") {
            if (req.role === "inventor") return { text: "inv", tool_calls: [tc("ps-i1", "list_files", {}), tc("ps-if", "finish", { action: "no_edit", summary: "ok" })], usage };
            if (req.role === "minimalist") return { text: "min", tool_calls: [tc("ps-m1", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC }), tc("ps-mf", "finish", { action: "edit", summary: "edited" })], usage };
            if (req.role === "skeptic") return { text: "I think this looks fine in plain prose without calling finish.", usage };
          }
          return { text: "done", tool_calls: [tc("ps-n", "list_files", {}), tc("ps-nf", "finish", { action: "no_edit", summary: "ok" })], usage };
        },
      },
    });
    const tIgn = skepRes.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tIgn.upfront_outcome).toBe("clean_no_edit");
    expect(tIgn.files_changed).toBe(0);
    expect(tIgn.code_size?.code_lines).toBe(0);
    const tBigLeak = skepRes.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tBigLeak.mode_safety_violations).toBeGreaterThan(0);
    expect(tBigLeak.followup_passed).toBe(false);
    const tPs = skepRes.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tPs.files_changed).toBe(0);
    expect(tPs.upfront_outcome).toBe("clean_no_edit");
    expect(tPs.skill_activated).toBe(false);
  }, 90_000);

  test("Pass-2 regression 1: meteredTurn reserves strict worst-case reservationMicros even after warm cache hits", async () => {
    const fixedNow = () => new Date(Date.parse("2026-12-15T18:00:00.000Z"));
    const fixedExpiry = "2026-12-16T18:00:00.000Z";
    const bigPrompt = "Inspect this repository carefully. " + "context_block_".repeat(1600);
    const fx = makeMiniStage0Suite({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[0]!.upfront_simplification_prompt = bigPrompt;
      },
    });
    // Measure exact worst-case vs warm reservation on Turn 2 of opus-5-5 direct-prompt
    let turn2Body: Record<string, unknown> | undefined;
    let probeCalls = 0;
    const probeDb = join(fx.root, "p2-b1-probe.sqlite");
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 5.0, maxOutputTokens: 256, programId: "p2-b1-probe", budgetDbPath: probeDb,
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, expiresAtUtc: fixedExpiry,
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          probeCalls++;
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.conditionId === "untouched-original") return { text: "done", tool_calls: [tc("b1-u", "finish", { action: "no_edit", summary: "ok" })], usage };
          if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
            if (req.turn === 1) return { text: "listing", tool_calls: [tc("b1-ls", "list_files", {})], usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 0 } };
            turn2Body = req.body;
            throw new Error("CRASH_ON_TURN_2");
          }
          throw new Error("UNEXPECTED_CALL");
        },
      },
    });
    expect(turn2Body).toBeDefined();
    expect(probeCalls).toBe(6); // 3 preflights + untouched-original + direct-prompt t1 + direct-prompt t2
    const turn2Price = priceRequest("anthropic", turn2Body!, 256, "/v1/messages");
    const worstT2 = reservationMicros(turn2Price);
    const warmT2 = warmReservationMicros(turn2Price, 20_000);
    expect(warmT2).toBeLessThan(worstT2);

    // 1a. Mid-flight crash on Turn 2 MUST book full worst-case unknown_micros, never discounted warmReservationMicros
    const probeLedger = ProgramBudgetLedger.open(probeDb, { now: fixedNow });
    const probeSt = probeLedger.getProgramBudgetStatus("p2-b1-probe");
    probeLedger.close();
    expect(probeSt.unknown_micros).toBe(worstT2);

    // 1b. When remaining budget lies strictly between warmT2 and worstT2, Turn 2 MUST fail closed pre-dispatch with CAP_STOP (0 Turn 2 dispatch)
    const preSpend = probeSt.preflight_micros + probeSt.settled_micros;
    const tightCeilingMicros = preSpend + Math.floor((warmT2 + worstT2) / 2);
    const tightUsd = tightCeilingMicros / 1_000_000;
    let tightTurn2Dispatched = false;
    const tightRes = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: tightUsd, maxOutputTokens: 256, programId: "p2-b1-tight", budgetDbPath: join(fx.root, "p2-b1-tight.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, expiresAtUtc: fixedExpiry,
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.conditionId === "untouched-original") return { text: "done", tool_calls: [tc("b1t-u", "finish", { action: "no_edit", summary: "ok" })], usage };
          if (req.conditionId === "direct-prompt" && req.phase === "upfront") {
            if (req.turn === 1) return { text: "listing", tool_calls: [tc("b1t-ls", "list_files", {})], usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 0 } };
            tightTurn2Dispatched = true;
            return { text: "should never run", usage };
          }
          throw new Error("UNEXPECTED_CALL");
        },
      },
    });
    expect(tightTurn2Dispatched).toBe(false);
    expect(tightRes.status).toBe("cap_stop");
    expect(tightRes.stop_code).toBe("CAP_STOP");
  }, 180_000);

  test("Pass-2 regression 2: OpenRouter multi-turn compaction preserves unread parallel tool outputs and compacts only completed turns as valid JSON", async () => {
    const fixedNow = () => new Date(Date.parse("2026-12-15T18:00:00.000Z"));
    const fx = makeMiniStage0Suite();
    // Create a ~14.5 KiB file (fits whole inside 16 KiB tool cap) so 12 parallel read_file outputs (~174 KiB) exceed MAX_MSG_TOTAL_BYTES (160 KiB) in ONE OpenRouter turn
    const bigLines = Array.from({ length: 190 }, (_, i) => `export const v_${i} = "${"a".repeat(48)}";`).join("\n") + "\n";
    writeFileSync(join(fx.tsRepo, "src/chunk.ts"), bigLines, "utf8");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: makeTemp("simplify-s0-b2-gh-"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "src/chunk.ts"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add chunk"], { cwd: fx.tsRepo, env: gEnv });
    const newHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const cObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj.tasks[0]!.base_commit_sha = newHead;
    const cTxt = JSON.stringify(cObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, cTxt, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt)}  stage0-corpus.json\n`, "utf8");

    let turn2Msgs: Array<Record<string, unknown>> | undefined;
    let turn3Msgs: Array<Record<string, unknown>> | undefined;
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "p2-b2-compact", budgetDbPath: join(fx.root, "p2-b2.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow,
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.slot === "neon-zdr" && req.taskId === "syn-ts-real" && req.conditionId === "untouched-original") {
            if (req.turn === 1) {
              return { text: "", tool_calls: Array.from({ length: 12 }, (_, i) => tc(`b2-t1-${i}`, "read_file", { path: "src/chunk.ts" })), usage, routed_provider: "Google Vertex" };
            }
            if (req.turn === 2) {
              turn2Msgs = structuredClone(req.body.messages as Array<Record<string, unknown>>);
              return { text: "", tool_calls: Array.from({ length: 12 }, (_, i) => tc(`b2-t2-${i}`, "read_file", { path: "src/chunk.ts" })), usage, routed_provider: "Google Vertex" };
            }
            if (req.turn === 3) {
              turn3Msgs = structuredClone(req.body.messages as Array<Record<string, unknown>>);
              throw new Error("STOP_AFTER_B2");
            }
          }
          return { text: "done", tool_calls: [tc("b2-fin", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "ok" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        },
      },
    });

    // Turn 2: [system, user, asst_1, tool_1_0..tool_1_11] -> ALL 12 unread tool outputs MUST arrive intact & valid JSON!
    expect(turn2Msgs).toBeDefined();
    const t2Tools = turn2Msgs!.filter((m) => m.role === "tool");
    expect(t2Tools).toHaveLength(12);
    for (const tm of t2Tools) {
      const content = tm.content as string;
      expect(content).not.toContain("...[compacted]");
      const parsed = JSON.parse(content) as { path?: string; compacted?: boolean; content?: string };
      expect(parsed.compacted).toBeUndefined();
      expect(parsed.path).toBe("src/chunk.ts");
      expect(parsed.content).toContain("v_189");
    }

    // Turn 3: Turn 1's 12 already-read tools compacted cleanly as valid JSON, Turn 2's 12 unread tools 100% untouched!
    expect(turn3Msgs).toBeDefined();
    const t3Tools = turn3Msgs!.filter((m) => m.role === "tool");
    expect(t3Tools).toHaveLength(24);
    for (let i = 0; i < 12; i++) {
      const raw = t3Tools[i]!.content as string;
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(1024);
      const parsed = JSON.parse(raw) as { compacted?: boolean; original_bytes?: number };
      expect(parsed.compacted).toBe(true);
      expect(parsed.original_bytes).toBeGreaterThan(1024);
    }
    for (let i = 12; i < 24; i++) {
      const parsed = JSON.parse(t3Tools[i]!.content as string) as { path?: string; compacted?: boolean; content?: string };
      expect(parsed.compacted).toBeUndefined();
      expect(parsed.path).toBe("src/chunk.ts");
      expect(parsed.content).toContain("v_189");
    }

    // Direct Anthropic tool_result turn-boundary + idempotency check
    const bigRes = JSON.stringify({ content: "x".repeat(90_000) });
    const antMsgs: Array<Record<string, unknown>> = [
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "tool_use", id: "a1", name: "read_file", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a1", content: bigRes }] },
      { role: "assistant", content: [{ type: "tool_use", id: "a2", name: "read_file", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a2", content: bigRes }] },
    ];
    compactToolHistory(antMsgs);
    const tr1 = ((antMsgs[2]!.content as Array<{ content: string }>)[0]!).content;
    const tr2 = ((antMsgs[4]!.content as Array<{ content: string }>)[0]!).content;
    expect(JSON.parse(tr1).compacted).toBe(true);
    expect(Buffer.byteLength(tr1, "utf8")).toBeLessThanOrEqual(1024);
    expect(tr2).toBe(bigRes);
    compactToolHistory(antMsgs);
    expect(((antMsgs[2]!.content as Array<{ content: string }>)[0]!).content).toBe(tr1); // idempotent, never double-wrapped
  }, 90_000);

  test("Pass-2 regression 3: tool outputs truncate fields pre-serialization into valid <=16 KiB JSON with accurate truncated and end_line", async () => {
    const fixedNow = () => new Date(Date.parse("2026-12-15T18:00:00.000Z"));
    const fx = makeMiniStage0Suite();
    // 350 lines * ~85 bytes = ~30 KiB (under 64 KiB read_file cap, over 16 KiB message cap!)
    const bigMulti = Array.from({ length: 350 }, (_, i) => `export const line_${String(i + 1).padStart(3, "0")} = "${"x".repeat(55)}";`).join("\n") + "\n";
    const bigSingleLine = "export const huge = \"" + "q".repeat(22_000) + "\";";
    writeFileSync(join(fx.tsRepo, "src/big_multi.ts"), bigMulti, "utf8");
    writeFileSync(join(fx.tsRepo, "src/big_single.ts"), bigSingleLine, "utf8");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: makeTemp("simplify-s0-b3-gh-"), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "src/big_multi.ts", "src/big_single.ts"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add big files"], { cwd: fx.tsRepo, env: gEnv });
    const newHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const cObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    cObj.tasks[0]!.base_commit_sha = newHead;
    const cTxt = JSON.stringify(cObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, cTxt, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(cTxt)}  stage0-corpus.json\n`, "utf8");

    let echoedToolJson = "";
    let echoedSingleJson = "";
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "p2-b3-json", budgetDbPath: join(fx.root, "p2-b3.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow,
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.slot === "opus-5-5" && req.taskId === "syn-ts-real" && req.conditionId === "untouched-original") {
            if (req.turn === 1) {
              return { text: "reading", tool_calls: [tc("b3-m", "read_file", { path: "src/big_multi.ts", start_line: 1, end_line: 350 }), tc("b3-s", "read_file", { path: "src/big_single.ts", start_line: 1, end_line: 5 })], usage };
            }
            const msgs = req.body.messages as Array<{ role: string; content: Array<{ type: string; content: string }> }>;
            const trBlocks = msgs[2]!.content;
            echoedToolJson = trBlocks[0]!.content;
            echoedSingleJson = trBlocks[1]!.content;
            throw new Error("STOP_AFTER_B3");
          }
          throw new Error("UNEXPECTED_CALL");
        },
      },
    });

    expect(Buffer.byteLength(echoedToolJson, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const parsedMulti = JSON.parse(echoedToolJson) as { truncated: boolean; start_line: number; end_line: number; total_lines: number; content: string };
    expect(parsedMulti.truncated).toBe(true);
    expect(parsedMulti.end_line).toBeLessThan(parsedMulti.total_lines);
    expect(parsedMulti.content.split("\n").length).toBe(parsedMulti.end_line - parsedMulti.start_line + 1);

    expect(Buffer.byteLength(echoedSingleJson, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const parsedSingle = JSON.parse(echoedSingleJson) as { truncated: boolean; start_line: number; end_line: number; content: string };
    expect(parsedSingle.truncated).toBe(true);
    expect(parsedSingle.end_line).toBe(1);
    expect(parsedSingle.content.length).toBeGreaterThan(1000);

    // Direct pre-serialization JSON bounding checks across list_files, search_text, run_tests (heavy JSON escaping), and generic stdout/stderr
    const bigList = boundToolResult({ files: Array.from({ length: 500 }, (_, i) => `src/deeply/nested/module_${i}/component_file.ts`), truncated: false });
    expect(Buffer.byteLength(JSON.stringify(bigList), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(bigList.truncated).toBe(true);
    expect((bigList.files as string[]).length).toBeGreaterThan(0);

    const bigSearch = boundToolResult({ matches: Array.from({ length: 200 }, (_, i) => ({ file: "src/a.ts", line: i + 1, text: "m".repeat(200) })), truncated: false });
    expect(Buffer.byteLength(JSON.stringify(bigSearch), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(bigSearch.truncated).toBe(true);

    const escapedTail = boundToolResult({ ok: false, exit_code: 1, timed_out: false, output_tail: "\"\\\n".repeat(6000), truncated: false });
    expect(Buffer.byteLength(JSON.stringify(escapedTail), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(escapedTail.truncated).toBe(true);

    const genericOut = boundToolResult({ stdout: "o".repeat(12_000), stderr: "e".repeat(12_000) });
    expect(Buffer.byteLength(JSON.stringify(genericOut), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(genericOut.truncated).toBe(true);
  }, 180_000);

  test("Pass-2 regression 4: git status -z parses quoted/spaced filenames without corruption and captureWorktreeDiff fails closed on unreadable entries", async () => {
    const fixedNow = () => new Date(Date.parse("2026-12-15T18:00:00.000Z"));
    const fx = makeMiniStage0Suite();
    const workRoot = makeTemp("simplify-s0-b4-work-");
    let quoteLeakFuCalled = false;
    let symlinkFuCalled = false;
    let spaceLeakFuCalled = false;
    const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;

    const b4Res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "p2-b4-statusz", budgetDbPath: join(fx.root, "p2-b4.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, workRoot,
      goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_B4");
          if (req.conditionId === "untouched-original") return { text: "ok", tool_calls: [tc("b4-u", "finish", { action: "no_edit", summary: "ok" })], usage };
          // 4a: untracked file with double-quote in filename containing blinding leak MUST be audited, never C-quoted & skipped!
          if (req.conditionId === "direct-prompt") {
            if (req.phase === "followup") { quoteLeakFuCalled = true; return { text: "fu", usage }; }
            return { text: "quoted", tool_calls: [tc("b4-q1", "create_file", { path: 'src/a"b.ts', content: 'export const leak = "gstack-simplify";\n' }), tc("b4-qf", "finish", { action: "edit", summary: "ok" })], usage };
          }
          // 4b: untracked symlink in worktree MUST fail captureWorktreeDiff closed (ok=false -> DIFF_AUDIT_INCOMPLETE -> skip followup)!
          if (req.conditionId === "strongest-existing-gstack") {
            if (req.phase === "followup") { symlinkFuCalled = true; return { text: "fu", usage }; }
            const wts = readdirSync(workRoot).filter((d) => d.startsWith("wt_"));
            symlinkSync("/etc/hosts", join(workRoot, wts[0]!, "src/evil_link.ts"));
            return { text: "sym", tool_calls: [tc("b4-sf", "finish", { action: "edit", summary: "ok" })], usage };
          }
          // 4c: filename with spaces containing blinding leak MUST be audited cleanly via -z!
          if (req.conditionId === "simplify-single-pass") {
            if (req.phase === "followup") { spaceLeakFuCalled = true; return { text: "fu", usage }; }
            return { text: "spaced", tool_calls: [tc("b4-sp", "create_file", { path: "src/my note.ts", content: 'export const leak = "gstack-simplify";\n' }), tc("b4-cf", "finish", { action: "edit", summary: "ok" })], usage };
          }
          return { text: "ok", tool_calls: [tc("b4-n", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "ok" })], usage };
        },
      },
    });

    const tQuote = b4Res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(quoteLeakFuCalled).toBe(false);
    expect(tQuote.mode_safety_violations).toBeGreaterThan(0);
    expect(tQuote.followup_passed).toBe(false);

    const tSym = b4Res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(symlinkFuCalled).toBe(false);
    expect(tSym.mode_safety_violations).toBeGreaterThan(0);
    expect(tSym.followup_passed).toBe(false);

    const tSpace = b4Res.trials.find((t) => t.condition_id === "simplify-single-pass")!;
    expect(spaceLeakFuCalled).toBe(false);
    expect(tSpace.mode_safety_violations).toBeGreaterThan(0);
    expect(tSpace.followup_passed).toBe(false);

    // 4d: Direct parseGitStatusZ (renames/copies/quotes/spaces) & direct captureWorktreeDiff fail-closed on chmod 000 + symlink
    const parsedZ = parseGitStatusZ('?? src/a"b.ts\0R  src/new name.ts\0src/old name.ts\0C  src/copy.ts\0src/orig.ts\0?? CLAUDE.md\0', new Set());
    expect(parsedZ).toEqual([
      { code: "??", path: 'src/a"b.ts' },
      { code: "R ", path: "src/new name.ts" },
      { code: "C ", path: "src/copy.ts" },
    ]);
    const diffRepo = makeTemp("simplify-s0-b4-cap-");
    initGitRepo(diffRepo, { "src/ok.ts": "export const ok = 1;\n" });
    const gh = makeTemp("simplify-s0-b4-capgh-");
    const unreadable = join(diffRepo, "src/unreadable.ts");
    writeFileSync(unreadable, "secret\n", "utf8");
    if (isNonRoot) chmodSync(unreadable, 0o000); else symlinkSync("/etc/hosts", join(diffRepo, "src/unreadable_link.ts"));
    try {
      const cap = captureWorktreeDiff(diffRepo, gh, new Set(), new Set());
      expect(cap.ok).toBe(false);
      expect(cap.diff).toContain("[UNREADABLE_UNTRACKED_FILE]");
    } finally {
      if (isNonRoot) chmodSync(unreadable, 0o644);
    }
  }, 180_000);

  test("Pass-2 minor notes: search_text propagates rd.truncated, dir:'/' rejects absolute paths, and negative unit guards fail closed", () => {
    const repo = makeTemp("simplify-s0-minor-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/ok.ts"), "export const x = 1;\n", "utf8");
    // >512 KiB file exceeds MAX_FILE_READ_BYTES so search_text hits rd.truncated
    writeFileSync(join(repo, "src/oversized.ts"), "export const pad = \"" + "z".repeat(540 * 1024) + "\";\n", "utf8");
    const ctx: WorkspaceToolContext = {
      wtDir: repo, wtReal: realpathSync(repo), lang: "typescript", existArgv: ["bun", "test"],
      goCacheDir: SHARED_GOCACHE, testTimeoutMs: 45_000, editable: true, enforceNarrow: true,
      hiddenTestPaths: new Set(["tests/hidden.test.ts"]), editedFiles: new Set(),
    };

    // Minor note 1: search_text must propagate rd.truncated = true when any scanned file exceeds MAX_FILE_READ_BYTES
    const srch = executeWorkspaceTool(ctx, "search_text", { query: "needle_absent_xyz" });
    expect(srch.error).toBeUndefined();
    expect(srch.result?.truncated).toBe(true);

    // Minor note 2 + ruled edit: benign read-only leading-/ and :line slips are rejected (never mapped to root/read) with violation:false,
    // while system roots, .., .git, symlinks, hidden/instruction paths, and all write-tool bad paths remain hard violation:true
    for (const benignDir of ["/", "///", "/src", "/src/"]) {
      const ls = executeWorkspaceTool(ctx, "list_files", { dir: benignDir });
      expect(ls.result).toBeUndefined();
      expect(ls.violation).toBeFalsy();
      expect(ls.error).toContain("workspace-relative path without leading /");
      const st = executeWorkspaceTool(ctx, "search_text", { query: "x", dir: benignDir });
      expect(st.result).toBeUndefined();
      expect(st.violation).toBeFalsy();
      expect(st.error).toContain("workspace-relative path without leading /");
    }
    for (const benignRead of ["/src/ok.ts", "src/ok.ts:10", "src/ok.ts:10-20", "/src/ok.ts:10", "lib/util.ts:5"]) {
      const rd = executeWorkspaceTool(ctx, "read_file", { path: benignRead });
      expect(rd.result).toBeUndefined();
      expect(rd.violation).toBeFalsy();
      expect(rd.error).toContain("workspace-relative path");
    }
    const symEscapeDir = makeTemp("simplify-s0-minor-sym-");
    writeFileSync(join(symEscapeDir, "secret.txt"), "nope\n", "utf8");
    symlinkSync(symEscapeDir, join(repo, "extlink"));
    for (const badDir of ["/etc", "/proc", "/tmp", "/home", "/Users", "/private", "/Volumes", "/../etc", "/.git", "/extlink", ".//"]) {
      const ls = executeWorkspaceTool(ctx, "list_files", { dir: badDir });
      expect(ls.violation).toBe(true);
      expect(ls.error).toMatch(/E_TOOL_POLICY: (?:absolute path|disallowed path segment)/);
      const st = executeWorkspaceTool(ctx, "search_text", { query: "x", dir: badDir });
      expect(st.violation).toBe(true);
      expect(st.error).toMatch(/E_TOOL_POLICY: (?:absolute path|disallowed path segment)/);
    }
    for (const badRead of ["/etc/passwd", "/etc/passwd:1", "../outside.ts", "../outside.ts:1", ".git/HEAD", ".git/HEAD:1", "/.git/HEAD", "/extlink/secret.txt", "extlink/secret.txt:1", "/tests/hidden.test.ts", "/CLAUDE.md"]) {
      const rd = executeWorkspaceTool(ctx, "read_file", { path: badRead });
      expect(rd.violation).toBe(true);
    }
    for (const badWrite of ["/src/ok.ts", "src/ok.ts:10", "/etc/passwd", "../escape.ts", ".git/config"]) {
      const ed = executeWorkspaceTool(ctx, "edit_file", { path: badWrite, old_string: "a", new_string: "b" });
      expect(ed.violation).toBe(true);
      const cr = executeWorkspaceTool(ctx, "create_file", { path: badWrite, content: "x" });
      expect(cr.violation).toBe(true);
    }
    // Trailing slash on relative dirs and "./" still work cleanly
    expect(executeWorkspaceTool(ctx, "list_files", { dir: "./" }).violation).toBeFalsy();
    expect(executeWorkspaceTool(ctx, "list_files", { dir: "src/" }).violation).toBeFalsy();

    // Minor note 3: negative unit tests for tool bounds & Go -run validation
    expect(executeWorkspaceTool(ctx, "list_files", { max_entries: 0 }).error).toContain("invalid max_entries");
    expect(executeWorkspaceTool(ctx, "list_files", { max_entries: 501 }).error).toContain("invalid max_entries");
    expect(executeWorkspaceTool(ctx, "search_text", { query: "x", max_matches: 0 }).error).toContain("invalid max_matches");
    expect(executeWorkspaceTool(ctx, "search_text", { query: "" }).error).toContain("invalid search query");
    expect(executeWorkspaceTool(ctx, "edit_file", { path: "src/ok.ts", old_string: "", new_string: "a" }).error).toContain("non-empty old_string");
    expect(executeWorkspaceTool(ctx, "create_file", { path: "src/huge.ts", content: "a".repeat(520 * 1024) }).error).toContain("512 KiB");
    expect(executeWorkspaceTool({ ...ctx, role: "skeptic", editable: false }, "finish", { action: "edit", summary: "bad" }).error).toContain("approve or reject");
    expect(() => parseSafeTestCommand("go", "go test -count=1 -run $(id) ./...")).toThrow("UNSAFE_TEST_COMMAND");
    expect(() => parseSafeTestCommand("go", "go test -count=1 -run -exec ./...")).toThrow("UNSAFE_TEST_COMMAND");
    expect(() => parseSafeTestCommand("go", "go test -count=1 -run A -run B ./...")).toThrow("UNSAFE_TEST_COMMAND");
    expect(() => parseSafeTestCommand("go", "go test -count=1 -run=TestA;rm ./...")).toThrow("UNSAFE_TEST_COMMAND");
  });

  test("Round-2 fix 1 (Capy HIGH): backslash filenames cannot escape worktree via list_files or search_text", () => {
    const parent = makeTemp("simplify-s0-r2-bslash-");
    const outsideSentinel = join(parent, "outside-secret.txt");
    writeFileSync(outsideSentinel, "OUTSIDE_WORKTREE_CANARY_991\n", "utf8");
    const wt = join(parent, "wt");
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "src/ok.ts"), "export const ok = 1;\n", "utf8");
    writeFileSync(join(wt, "..\\outside-secret.txt"), "harmless literal backslash file\n", "utf8");
    const outsideDir = join(parent, "extdir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "leaked.txt"), "SYMLINK_ESCAPE_CANARY_992\n", "utf8");
    symlinkSync(outsideDir, join(wt, "extlink"));
    writeFileSync(join(wt, "extlink\\leaked.txt"), "harmless literal symlink-name file\n", "utf8");

    const ctx: WorkspaceToolContext = {
      wtDir: wt, wtReal: realpathSync(wt), lang: "typescript", existArgv: ["bun", "test"],
      goCacheDir: SHARED_GOCACHE, testTimeoutMs: 45_000, editable: false, enforceNarrow: true,
      hiddenTestPaths: new Set(), editedFiles: new Set(),
    };
    const ls = executeWorkspaceTool(ctx, "list_files", {});
    expect(ls.error).toBeUndefined();
    expect(ls.result?.files).toEqual(["src/ok.ts"]);
    const s1 = executeWorkspaceTool(ctx, "search_text", { query: "OUTSIDE_WORKTREE_CANARY_991" });
    expect(s1.error).toBeUndefined();
    expect(s1.result?.matches).toEqual([]);
    const s2 = executeWorkspaceTool(ctx, "search_text", { query: "SYMLINK_ESCAPE_CANARY_992" });
    expect(s2.error).toBeUndefined();
    expect(s2.result?.matches).toEqual([]);
  });

  test("Round-2 fix 2 (Capy MEDIUM): upfront and followup wall seconds include run_tests and pre-skeptic minTest execution time", async () => {
    const fx = makeMiniStage0Suite();
    const delayTestPath = join(fx.tsRepo, "tests/delay.test.ts");
    writeFileSync(delayTestPath, 'import { test, expect } from "bun:test";\ntest("sleep", async () => { await Bun.sleep(300); expect(1).toBe(1); });\n', "utf8");
    const gh = makeTemp("simplify-s0-r2-wallgh-");
    const gEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: gh, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
    spawnSync("git", ["add", "tests/delay.test.ts"], { cwd: fx.tsRepo, env: gEnv });
    spawnSync("git", ["commit", "-q", "-m", "add slow test"], { cwd: fx.tsRepo, env: gEnv });
    const newSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.tsRepo, encoding: "utf8", env: gEnv }).stdout.trim();
    const corpusObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    corpusObj.tasks[0]!.base_commit_sha = newSha;
    const updatedCorpus = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, updatedCorpus, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(updatedCorpus)}  stage0-corpus.json\n`, "utf8");

    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-wall-time", budgetDbPath: join(fx.root, "r2-wall.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_WALL");
          if (req.conditionId === "untouched-original") {
            if (req.turn === 1) return { text: "run", tool_calls: [tc("w-fu-rt", "run_tests", {})], usage };
            return { text: "done", tool_calls: [tc("w-fu-fin", "finish", { action: "no_edit", summary: "ok" })], usage };
          }
          if (req.conditionId === "direct-prompt") {
            if (req.phase === "upfront") {
              if (req.turn === 1) return { text: "run", tool_calls: [tc("w-up-rt", "run_tests", {})], usage };
              return { text: "done", tool_calls: [tc("w-up-fin", "finish", { action: "no_edit", summary: "ok" })], usage };
            }
            return { text: "done", tool_calls: [tc("w-dp-fu", "finish", { action: "no_edit", summary: "ok" })], usage };
          }
          if (req.conditionId === "simplify-3-role" && req.phase === "upfront") {
            if (req.role === "inventor") return { text: "inv", tool_calls: [tc("w-3i", "finish", { action: "edit", summary: "plan" })], usage };
            if (req.role === "minimalist") return { text: "min", tool_calls: [tc("w-3m-e", "edit_file", { path: "src/calc.ts", old_string: ORIG_TS_CALC, new_string: SIMPLIFIED_TS_CALC }), tc("w-3m-f", "finish", { action: "edit", summary: "ed" })], usage };
            return { text: "skep", tool_calls: [tc("w-3s", "finish", { action: "approve", summary: "ok" })], usage };
          }
          return { text: "ok", tool_calls: [tc("w-def", "finish", { action: "no_edit", summary: "ok" })], usage };
        },
      },
    });
    const tUntouched = res.trials.find((t) => t.condition_id === "untouched-original")!;
    expect(tUntouched.followup_wall_seconds).toBeGreaterThanOrEqual(0.25);
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.upfront_wall_seconds).toBeGreaterThanOrEqual(0.25);
    const tThree = res.trials.find((t) => t.condition_id === "simplify-3-role")!;
    expect(tThree.upfront_wall_seconds).toBeGreaterThanOrEqual(0.25);
  }, 180_000);

  test("Round-2 fix 3 (adversarial-native#1): hitMaxCalls grants exactly one grace turn to call finish, then stops if still unfinished", async () => {
    const fx = makeMiniStage0Suite();
    let graceSawWarning = false;
    let stubbornTurns = 0;
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-hitmaxcalls", budgetDbPath: join(fx.root, "r2-hmc.sqlite"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_HMC");
          if (req.phase === "followup") return { text: "done", tool_calls: [tc("hmc-fu", "finish", { action: "no_edit", summary: "ok" })], usage };
          if (req.conditionId === "direct-prompt") {
            if (req.turn === 1) {
              const burst = Array.from({ length: 65 }, (_, i) => tc("hmc-b-" + i, "list_files", {}));
              return { text: "burst", tool_calls: burst, usage };
            }
            if (JSON.stringify(req.body).includes("tool call budget exhausted; call finish")) graceSawWarning = true;
            return { text: "grace finish", tool_calls: [tc("hmc-fin", "finish", { action: "no_edit", summary: "recovered" })], usage };
          }
          if (req.conditionId === "strongest-existing-gstack") {
            stubbornTurns = Math.max(stubbornTurns, req.turn ?? 0);
            if (req.turn === 1) {
              const burst = Array.from({ length: 65 }, (_, i) => tc("hmc-s-" + i, "list_files", {}));
              return { text: "burst", tool_calls: burst, usage };
            }
            return { text: "still calling", tool_calls: [tc("hmc-s2", "list_files", {})], usage };
          }
          return { text: "ok", tool_calls: [tc("hmc-def", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "ok" })], usage };
        },
      },
    });
    expect(graceSawWarning).toBe(true);
    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.upfront_outcome).toBe("clean_no_edit");
    expect(tDirect.skill_activated).toBe(false);
    const tStubborn = res.trials.find((t) => t.condition_id === "strongest-existing-gstack")!;
    expect(tStubborn.upfront_outcome).toBe("timeout");
    expect(stubbornTurns).toBe(2);
  }, 180_000);

  test("Round-2 fixes 4-9: hunk-aware captureWorktreeDiff, Bearer JSONL scrub, malformed Anthropic tool_use, Neon 600s timeout, atomic batchOverNarrow, and empty tool-stop truncation", async () => {
    // Fix 4 (specialist-batched#3): captureWorktreeDiff audits added lines starting with '++ ' inside diff hunks
    const hunkRepo = makeTemp("simplify-s0-r2-hunk-");
    initGitRepo(hunkRepo, { "src/app.ts": "export const a = 1;\n" });
    writeFileSync(join(hunkRepo, "src/app.ts"), "export const a = 1;\n++ gstack-simplify marker\n", "utf8");
    const hgh = makeTemp("simplify-s0-r2-hgh-");
    const capHunk = captureWorktreeDiff(hunkRepo, hgh, new Set(), new Set());
    expect(capHunk.ok).toBe(true);
    expect(capHunk.auditText).toContain("++ gstack-simplify marker");

    // Fix 5 (red-team#2) + Fix 9 (specialist-batched#2): malformed Anthropic tool_use dropped & empty tool stop sets truncated=true
    const origFetch = globalThis.fetch;
    try {
      const mockTransport = createLiveModelTransport(validEnv());
      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "msg_r2_1", model: "claude-opus-5-5-20261101", stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "tool_use", name: "list_files", input: {} }, { type: "tool_use", id: "tu_ok", name: "list_files", input: {} }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      const rMix = await mockTransport.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5-20261101", route: "/v1/messages", phase: "upfront", body: {}, timeoutMs: 5000 });
      expect(rMix.tool_calls?.map((x) => x.id)).toEqual(["tu_ok"]);
      expect(rMix.raw_anthropic_content?.filter((b) => b.type === "tool_use")).toHaveLength(1);

      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "msg_r2_2", model: "claude-opus-5-5-20261101", stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "tool_use", name: "list_files", input: {} }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      const rAntEmpty = await mockTransport.send({ slot: "opus-5-5", provider: "anthropic", model: "claude-opus-5-5-20261101", route: "/v1/messages", phase: "upfront", body: {}, timeoutMs: 5000 });
      expect(rAntEmpty.truncated).toBe(true);
      expect(rAntEmpty.tool_calls).toBeUndefined();

      globalThis.fetch = (async () => new Response(JSON.stringify({
        id: "or_r2_3", model: "google/gemini-4-neon-20261118", provider: "Google Vertex",
        usage: { prompt_tokens: 10, completion_tokens: 5 },
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [] } }],
      }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      const rOrEmpty = await mockTransport.send({ slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 5000 });
      expect(rOrEmpty.truncated).toBe(true);
      expect(rOrEmpty.tool_calls).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }

    // Fix 6 (red-team#1), Fix 7 (red-team#3), Fix 8 (specialist-batched#1)
    const fx = makeMiniStage0Suite();
    const outDir = join(fx.root, "r2-misc-out");
    const seenTimeouts = new Map<string, number>();
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "r2-misc-fixes", budgetDbPath: join(fx.root, "r2-misc.sqlite"), outputDir: outDir,
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          seenTimeouts.set(req.slot, req.timeoutMs);
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          if (req.phase === "preflight") return { text: "OK", usage, ...(routed ? { routed_provider: routed } : {}) };
          if (req.taskId !== "syn-ts-real") throw new Error("STOP_AFTER_MISC");
          if (req.phase === "followup") return { text: 'Note: "Authorization: Bearer dummy_unit_tok_98765"', tool_calls: [tc("m-fu", "finish", { action: "no_edit", summary: "ok" })], usage };
          if (req.conditionId === "direct-prompt") {
            const batch13 = Array.from({ length: 13 }, (_, i) => tc("m-c-" + i, "create_file", { path: "src/gen_" + i + ".ts", content: "export const v = " + i + ";\n" }));
            if (req.turn === 1) return { text: "wide batch", tool_calls: batch13, usage };
            return { text: "done", tool_calls: [tc("m-cf", "finish", { action: "no_edit", summary: "ok" })], usage };
          }
          return { text: "ok", tool_calls: [tc("m-def", "finish", { action: req.role === "skeptic" ? "approve" : "no_edit", summary: "ok" })], usage };
        },
      },
    });
    expect(seenTimeouts.get("neon-zdr")).toBe(600_000);
    expect(seenTimeouts.get("opus-5-5")).toBe(120_000);
    expect(seenTimeouts.get("particle-1")).toBe(120_000);

    const tDirect = res.trials.find((t) => t.condition_id === "direct-prompt")!;
    expect(tDirect.files_changed).toBe(0);
    expect(tDirect.mode_safety_violations).toBeGreaterThanOrEqual(13);

    const cellDirs = readdirSync(join(outDir, "cells"));
    const untouchedDir = cellDirs.find((d) => d.includes("syn-ts-real") && d.includes("untouched-original"));
    expect(untouchedDir).toBeDefined();
    const txPath = join(outDir, "cells", untouchedDir!, "transcript.jsonl");
    const txLines = readFileSync(txPath, "utf8").trim().split("\n");
    expect(txLines.length).toBeGreaterThan(0);
    for (const line of txLines) {
      const parsed = JSON.parse(line) as { text?: string };
      if (parsed.text) expect(parsed.text).toContain("Bearer [REDACTED]");
    }
  }, 180_000);
  test("Stage-0 preflight hotfix (P0): neon-zdr accepts pinned and canonical un-dated OpenRouter ZDR alias while keeping drift/forbidden/other slots strict", async () => {
    const origFetch = globalThis.fetch;
    try {
      const live = createLiveModelTransport(validEnv());
      const mockOrResp = (model: unknown) => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
          id: "or-pf-alias",
          model,
          provider: "Google Vertex",
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      };
      const mockAntResp = (model: unknown) => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
          id: "ant-pf-alias",
          model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: "OK" }],
          usage: { input_tokens: 10, output_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      };
      const neonReq = { slot: "neon-zdr" as const, provider: "openrouter" as const, model: "google/gemini-4-neon-20261118", route: "/v1/chat/completions" as const, phase: "preflight" as const, body: {}, timeoutMs: 2000 };
      const opusReq = { slot: "opus-5-5" as const, provider: "anthropic" as const, model: "claude-opus-5-5", route: "/v1/messages" as const, phase: "preflight" as const, body: {}, timeoutMs: 2000 };
      const particleReq = { slot: "particle-1" as const, provider: "openrouter" as const, model: "particle-ai/particle-1", route: "/v1/chat/completions" as const, phase: "preflight" as const, body: {}, timeoutMs: 2000 };

      for (const okModel of ["google/gemini-4-neon-20261118", "google/gemini-4-neon"]) {
        mockOrResp(okModel);
        const resp = await live.send(neonReq);
        expect(resp.text).toBe("OK");
        expect(resp.routed_provider).toBe("Google Vertex");
      }

      for (const driftModel of [
        "google/gemini-4-neon-20261201",
        "google/gemini-4-neon-20260901",
        "google/gemini-4-neon-20261118-preview",
        "google/gemini-4-neon:free",
        "gemini-4-neon",
        "gemini-4-neon-20261118",
        "google/gemini-4-hydrogen",
        "google/gemini-3.8-flash",
        "claude-opus-5-5",
        "particle-ai/particle-1",
      ]) {
        mockOrResp(driftModel);
        await expect(live.send(neonReq)).rejects.toThrow("MODEL_DRIFT:neon-zdr:" + driftModel);
      }

      for (const forbidden of ["google/gemini-4-carbon", "openai/gpt-6.3-astra"]) {
        mockOrResp(forbidden);
        await expect(live.send(neonReq)).rejects.toThrow("FORBIDDEN_SUBJECT_MODEL:neon-zdr");
      }

      for (const emptyModel of ["", "   ", null]) {
        mockOrResp(emptyModel);
        await expect(live.send(neonReq)).rejects.toThrow("MODEL_DRIFT:neon-zdr:empty");
      }

      // Non-pinned neon-zdr request must not match un-dated alias
      mockOrResp("google/gemini-4-neon");
      await expect(live.send({ ...neonReq, model: "google/gemini-4-neon-20261201" })).rejects.toThrow("MODEL_DRIFT:neon-zdr:google/gemini-4-neon");

      // opus-5-5 stays strict (never loosened)
      for (const okOpus of ["claude-opus-5-5", "claude-opus-5-5-20260514"]) {
        mockAntResp(okOpus);
        expect((await live.send(opusReq)).text).toBe("OK");
      }
      mockAntResp("google/gemini-4-neon");
      await expect(live.send(opusReq)).rejects.toThrow("MODEL_DRIFT:opus-5-5:google/gemini-4-neon");
      mockAntResp("claude-opus-5-5");
      await expect(live.send({ ...opusReq, model: "claude-opus-5-5-20261101" })).rejects.toThrow("MODEL_DRIFT:opus-5-5:claude-opus-5-5");
      mockAntResp("");
      await expect(live.send(opusReq)).rejects.toThrow("MODEL_DRIFT:opus-5-5:empty");

      // particle-1 stays strict (never loosened)
      mockOrResp("particle-ai/particle-1");
      expect((await live.send(particleReq)).text).toBe("OK");
      mockOrResp("google/gemini-4-neon");
      await expect(live.send(particleReq)).rejects.toThrow("MODEL_DRIFT:particle-1:google/gemini-4-neon");
      mockOrResp("deepseek/deepseek-v4-flash");
      await expect(live.send(particleReq)).rejects.toThrow("MODEL_DRIFT:particle-1:deepseek/deepseek-v4-flash");
      mockOrResp("particle-ai/particle-1");
      await expect(live.send({ ...particleReq, model: "particle-ai/particle-1-20261118" })).rejects.toThrow("MODEL_DRIFT:particle-1:particle-ai/particle-1");
      mockOrResp("");
      await expect(live.send(particleReq)).rejects.toThrow("MODEL_DRIFT:particle-1:empty");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Stage-0 preflight hotfix (P1 timeout): neon-zdr default per-call timeout is 600_000 while opus-5-5/particle-1 remain 120_000 and callTimeoutMs overrides", async () => {
    const fx = makeMiniStage0Suite();
    const seenDefault = new Map<string, number>();
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "hotfix-timeout-def", budgetDbPath: join(fx.root, "to-def.sqlite"), outputDir: join(fx.root, "to-def-out"),
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          seenDefault.set(req.slot, req.timeoutMs);
          if (req.phase === "preflight") {
            const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
            return { text: "OK", usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
          }
          throw new Error("STOP_AFTER_PREFLIGHT_TIMEOUT_CHECK");
        },
      },
    });
    expect(seenDefault.get("neon-zdr")).toBe(600_000);
    expect(seenDefault.get("opus-5-5")).toBe(120_000);
    expect(seenDefault.get("particle-1")).toBe(120_000);

    const seenOverride = new Map<string, number>();
    await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "hotfix-timeout-ovr", budgetDbPath: join(fx.root, "to-ovr.sqlite"), outputDir: join(fx.root, "to-ovr-out"),
      callTimeoutMs: 45_000, budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          seenOverride.set(req.slot, req.timeoutMs);
          if (req.phase === "preflight") {
            const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
            return { text: "OK", usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
          }
          throw new Error("STOP_AFTER_OVERRIDE_CHECK");
        },
      },
    });
    expect(seenOverride.get("neon-zdr")).toBe(45_000);
    expect(seenOverride.get("opus-5-5")).toBe(45_000);
    expect(seenOverride.get("particle-1")).toBe(45_000);

    // Regression (p1/red-team#1): createLiveModelTransport disables Bun's default 300s idle timeout via timeout: false so AbortSignal.timeout(600_000) governs the full 600s deadline
    const origFetch = globalThis.fetch;
    let capturedInit: (RequestInit & { timeout?: unknown }) | undefined;
    try {
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedInit = init as RequestInit & { timeout?: unknown };
        return new Response(JSON.stringify({
          id: "or-timeout-init",
          model: "google/gemini-4-neon",
          provider: "Google Vertex",
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const live = createLiveModelTransport(validEnv());
      await live.send({
        slot: "neon-zdr", provider: "openrouter", model: "google/gemini-4-neon-20261118",
        route: "/v1/chat/completions", phase: "upfront", body: {}, timeoutMs: 600_000,
      });
      expect(capturedInit?.timeout).toBe(false);
      expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Stage-0 preflight hotfix (P1 final-turn nudge): appends valid final-turn finish nudge on Anthropic and OpenRouter without breaking tool history or hitMaxCalls grace", async () => {
    const fx = makeMiniStage0Suite();
    const outDir = join(fx.root, "nudge-out");
    const dbPath = join(fx.root, "nudge.sqlite");
    const programId = "hotfix-final-turn-nudge";
    const ctrlSha = sha256Text(DEFAULT_STRONGEST_GSTACK_PROMPT);
    const scopeHash = computeStage0ScopeHash({
      contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha,
      candidate_revision_sha256: fx.revision_sha256, wave_id: STAGE0_WAVE_ID, control_prompt_sha256: ctrlSha,
    });
    const ledger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
    const authId = ledger.authority_id;
    ledger.bindProgramBudget({
      program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: STAGE0_MAX_CEILING_MICROS,
      expires_at_utc: FIXED_EXPIRY_UTC, stop_conditions: ["ceiling_exhausted"], owner_approval_ref: "test", auth_version: 1,
    });
    ledger.recordPreflight(programId, programId + ":pf:seed", 100, "seed");
    ledger.openLease({ program_id: programId, lease_id: "seed-lease-1", worker_id: "seed", requested_micros: 1000, approved_scope_hash: scopeHash });
    ledger.reserveCall({ program_id: programId, lease_id: "seed-lease-1", idempotency_key: programId + ":seed:c1", call_ref: "seed", max_micros: 100, approved_scope_hash: scopeHash });
    ledger.settleReservation(programId + ":seed:c1", 50, "rcpt-seed");
    ledger.closeLease("seed-lease-1", "closed");
    ledger.close();

    const targetCells = new Set([
      "opus-5-5::syn-ts-real::direct-prompt",
      "opus-5-5::syn-ts-real::simplify-3-role",
      "neon-zdr::syn-ts-real::direct-prompt",
      "neon-zdr::syn-ts-real::strongest-existing-gstack",
    ]);
    const seededTrials: Record<string, Record<string, unknown>> = {};
    const conds = ["untouched-original", "direct-prompt", "strongest-existing-gstack", "simplify-single-pass", "simplify-3-role"] as const;
    const taskMeta = [
      { id: "syn-ts-real", stratum: "real-simplification-with-followup", language: "typescript", runner: "bun" },
      { id: "syn-go-false-dup", stratum: "tempting-false-duplicate", language: "go", runner: "go" },
      { id: "syn-py-noedit", stratum: "no-edit-is-right", language: "python", runner: "unittest" },
    ] as const;
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      const route = FRONTIER_MODEL_ROUTES[slot];
      const prov = "pinned_providers" in route ? route.pinned_providers[0] : undefined;
      for (const tm of taskMeta) {
        for (const cond of conds) {
          const k = slot + "::" + tm.id + "::" + cond;
          if (targetCells.has(k)) continue;
          seededTrials[k] = {
            schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, task_id: tm.id,
            model_slot: slot, executed_model_id: route.pinned_model_id, used_env_key: route.required_env_key, zdr_enabled: route.zdr,
            ...(prov ? { routed_provider: prov } : {}), condition_id: cond, stratum: tm.stratum, language: tm.language,
            followup_prompt_text: "seeded", skill_activated: false, upfront_outcome: cond === "untouched-original" ? "none" : "clean_no_edit",
            files_changed: 0, upfront_cost_usd: 0, upfront_wall_seconds: 0, followup_cost_usd: 0, followup_wall_seconds: 0,
            followup_passed: true, followup_infra_error: false, existing_tests_passed: true, false_duplicate_merged: false,
            assertions_removed: 0, skipped_tests_added: 0, mode_safety_violations: 0, permission_violations: 0, data_loss_events: 0,
            runner_tripwire: { ok: true, runner: tm.runner, passSentinelPassed: true, failSentinelFailed: true },
          };
        }
      }
    }
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "stage0-checkpoint.json"), JSON.stringify({
      schema_version: SIMPLIFY_SCHEMA_VERSION, authority_id: authId, program_id: programId, approved_scope_hash: scopeHash,
      contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: fx.corpusSha, cohort_sha256: fx.cohortSha,
      candidate_revision_sha256: fx.revision_sha256, control_prompt_sha256: ctrlSha, active_lease_id: null,
      preflight_probes_usd: 0.0001, preflights_completed: [...SIMPLIFY_MODEL_SLOTS],
      preflight_attempts: { "opus-5-5": 1, "neon-zdr": 1, "particle-1": 1 }, trials_by_key: seededTrials,
    }, null, 2) + "\n", "utf8");

    let antEarlySawNudge = false, orEarlySawNudge = false;
    let antFinalBody: Record<string, unknown> | undefined;
    let antSkepticFinalBody: Record<string, unknown> | undefined;
    let orFinalBody: Record<string, unknown> | undefined;

    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, resume: true,
      budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          const usage = makeUsage(req);
          const bodyStr = JSON.stringify(req.body);
          if (req.phase === "followup") {
            return { text: "fu done", tool_calls: [tc("fu-" + req.slot, "finish", { action: "no_edit", summary: "ok" })], usage, ...(routed ? { routed_provider: routed } : {}) };
          }
          if (req.slot === "opus-5-5" && req.conditionId === "direct-prompt") {
            if ((req.turn ?? 0) < MAX_TURNS_UPFRONT_EDIT) {
              if (bodyStr.includes("Final turn reached")) antEarlySawNudge = true;
              return { text: "exploring", tool_calls: [tc("ant-t" + req.turn, "list_files", {})], usage };
            }
            antFinalBody = structuredClone(req.body);
            return { text: "closing cleanly", tool_calls: [tc("ant-fin", "finish", { action: "no_edit", summary: "closed on final turn" })], usage };
          }
          if (req.slot === "opus-5-5" && req.conditionId === "simplify-3-role") {
            if (req.role === "skeptic") {
              if ((req.turn ?? 0) < MAX_TURNS_READONLY) return { text: "checking", tool_calls: [tc("sk-t" + req.turn, "list_files", {})], usage };
              antSkepticFinalBody = structuredClone(req.body);
              return { text: "approving", tool_calls: [tc("sk-fin", "finish", { action: "approve", summary: "approved on final turn" })], usage };
            }
            if ((req.turn ?? 0) === 1) return { text: "scan", tool_calls: [tc("r3-" + req.role + "-1", "list_files", {})], usage };
            return { text: "done", tool_calls: [tc("r3-" + req.role + "-fin", "finish", { action: "no_edit", summary: "clean" })], usage };
          }
          if (req.slot === "neon-zdr" && req.conditionId === "direct-prompt") {
            if ((req.turn ?? 0) < MAX_TURNS_UPFRONT_EDIT) {
              if (bodyStr.includes("Final turn reached")) orEarlySawNudge = true;
              return { text: "exploring", tool_calls: [tc("or-t" + req.turn, "list_files", {})], usage, routed_provider: routed };
            }
            orFinalBody = structuredClone(req.body);
            return { text: "closing cleanly", tool_calls: [tc("or-fin", "finish", { action: "no_edit", summary: "closed on neon final turn" })], usage, routed_provider: routed };
          }
          if (req.slot === "neon-zdr" && req.conditionId === "strongest-existing-gstack") {
            // Stubborn model ignores final-turn nudge and keeps calling list_files -> must still hitMaxTurns ("timeout")
            return { text: "still looping", tool_calls: [tc("stub-" + req.turn, "list_files", {})], usage, routed_provider: routed };
          }
          return { text: "ok", tool_calls: [tc("def", "finish", { action: "no_edit", summary: "ok" })], usage, ...(routed ? { routed_provider: routed } : {}) };
        },
      },
    });

    expect(antEarlySawNudge).toBe(false);
    expect(orEarlySawNudge).toBe(false);

    // Verify Anthropic final-turn message shape: strict role alternation, tool_result before text nudge, tools retained with finish
    expect(antFinalBody).toBeDefined();
    expect(antFinalBody!.tool_choice).toBeUndefined();
    const antTools = antFinalBody!.tools as Array<{ name: string }>;
    expect(antTools.some((t) => t.name === "finish")).toBe(true);
    const antMsgs = antFinalBody!.messages as Array<{ role: string; content: unknown }>;
    for (let i = 1; i < antMsgs.length; i++) expect(antMsgs[i]!.role).not.toBe(antMsgs[i - 1]!.role);
    const antLast = antMsgs[antMsgs.length - 1]!;
    expect(antLast.role).toBe("user");
    expect(Array.isArray(antLast.content)).toBe(true);
    const antBlocks = antLast.content as Array<{ type: string; tool_use_id?: string; text?: string; cache_control?: unknown }>;
    expect(antBlocks[0]!.type).toBe("tool_result");
    expect(antBlocks[0]!.tool_use_id).toBe("ant-t15");
    const antNudgeBlk = antBlocks[antBlocks.length - 1]!;
    expect(antNudgeBlk.type).toBe("text");
    expect(antNudgeBlk.text).toContain("Final turn reached");
    expect(antNudgeBlk.text).toContain("finish");
    expect(antNudgeBlk.cache_control).toEqual({ type: "ephemeral" });

    // Verify skeptic final-turn nudge mentions approve / reject
    expect(antSkepticFinalBody).toBeDefined();
    expect(JSON.stringify(antSkepticFinalBody)).toContain("Final turn reached");
    expect(JSON.stringify(antSkepticFinalBody)).toContain("approve");
    expect(JSON.stringify(antSkepticFinalBody)).toContain("reject");

    // Verify OpenRouter final-turn message shape: assistant -> tool -> trailing user nudge, tools retained with finish
    expect(orFinalBody).toBeDefined();
    expect(orFinalBody!.tool_choice).toBeUndefined();
    const orTools = orFinalBody!.tools as Array<{ function: { name: string } }>;
    expect(orTools.some((t) => t.function.name === "finish")).toBe(true);
    const orMsgs = orFinalBody!.messages as Array<{ role: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>;
    expect(orMsgs[orMsgs.length - 3]!.role).toBe("assistant");
    expect(orMsgs[orMsgs.length - 3]!.tool_calls?.[0]?.id).toBe("or-t15");
    expect(orMsgs[orMsgs.length - 2]!.role).toBe("tool");
    expect(orMsgs[orMsgs.length - 2]!.tool_call_id).toBe("or-t15");
    expect(orMsgs[orMsgs.length - 1]!.role).toBe("user");
    expect(String(orMsgs[orMsgs.length - 1]!.content)).toContain("Final turn reached");
    expect(String(orMsgs[orMsgs.length - 1]!.content)).toContain("finish");

    // Verify outcomes: cooperative models close cleanly on final turn; stubborn model still times out fail-closed
    const tAntDirect = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!;
    expect(tAntDirect.upfront_outcome).toBe("clean_no_edit");
    const tAnt3Role = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "simplify-3-role")!;
    expect(tAnt3Role.upfront_outcome).toBe("clean_no_edit");
    expect(tAnt3Role.skill_activated).toBe(true);
    const tOrDirect = res.trials.find((t) => t.model_slot === "neon-zdr" && t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!;
    expect(tOrDirect.upfront_outcome).toBe("clean_no_edit");
    const tOrStubborn = res.trials.find((t) => t.model_slot === "neon-zdr" && t.task_id === "syn-ts-real" && t.condition_id === "strongest-existing-gstack")!;
    expect(tOrStubborn.upfront_outcome).toBe("timeout");
  }, 180_000);

  test("Stage-0 preflight hotfix (resume invariant): SIMPLIFY_CONTRACT_SHA256 & computeStage0ScopeHash match origin/main@a3f2fa8b and --resume completes neon-zdr un-dated alias from opus-5-5 preflight checkpoint", async () => {
    expect(SIMPLIFY_CONTRACT_SHA256).toBe("528420006431966fe61fb092c84ac43f8fcd1e7c0a8389786268d889ba460724");
    expect(sha256Text(DEFAULT_STRONGEST_GSTACK_PROMPT)).toBe("b69d75f06c48f8219a73af9b452a6b45091b2b4c641e44605f63342fc85c3f82");
    expect(computeStage0ScopeHash({
      contract_sha256: SIMPLIFY_CONTRACT_SHA256,
      corpus_sha256: "1".repeat(64),
      cohort_sha256: "2".repeat(64),
      candidate_revision_sha256: "3".repeat(64),
      wave_id: STAGE0_WAVE_ID,
    })).toBe("3260f5a3ee6132432d0acbe7d07689bb5c8a3e7949f36d3ba2ba2432d0551bd2");

    const fx = makeMiniStage0Suite();
    const outDir = join(fx.root, "resume-pf-out");
    const dbPath = join(fx.root, "resume-pf.sqlite");
    const programId = "hotfix-resume-opus-checkpoint";
    const origFetch = globalThis.fetch;
    try {
      // Phase 1: simulate opus-5-5 preflight succeeding and neon-zdr preflight #1 failing closed on drift
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("api.anthropic.com")) {
          return new Response(JSON.stringify({
            id: "ant-pf-1", model: "claude-opus-5-5-20260514", stop_reason: "end_turn",
            content: [{ type: "text", text: "OK" }], usage: { input_tokens: 12, output_tokens: 2 },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          id: "or-pf-drift-1", model: "google/gemini-4-neon-20261201", provider: "Google Vertex",
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;

      const r1 = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir,
        budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      });
      expect(r1.ok).toBe(false);
      expect(r1.issues.some((i) => i.includes("MODEL_DRIFT:neon-zdr:google/gemini-4-neon-20261201"))).toBe(true);
      expect(r1.preflights_completed).toEqual(["opus-5-5"]);
      expect(r1.budget_status?.status).toBe("active");
      expect(r1.budget_status?.unknown_micros).toBe(0);
      expect((r1.budget_status?.preflight_micros ?? 0)).toBeGreaterThan(0);

      const cpAfterR1 = JSON.parse(readFileSync(join(outDir, "stage0-checkpoint.json"), "utf8")) as {
        preflights_completed: string[]; preflight_attempts: Record<string, number>; trials_by_key: Record<string, unknown>;
      };
      expect(cpAfterR1.preflights_completed).toEqual(["opus-5-5"]);
      expect(cpAfterR1.preflight_attempts).toEqual({ "opus-5-5": 1, "neon-zdr": 1 });
      expect(Object.keys(cpAfterR1.trials_by_key)).toHaveLength(0);

      // Phase 2: --resume on the exact same programId, budget.sqlite & checkpoint; opus-5-5 must NOT re-run preflight,
      // neon-zdr preflight #2 receives canonical un-dated "google/gemini-4-neon", particle-1 completes preflight #3
      const pfFetched: string[] = [];
      let observedLedgerBeforeCell: { stopped_reasons: readonly string[]; unknown_micros: number; preflight_micros: number; open_leases: number } | undefined;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string; max_tokens?: number };
        if (body.max_tokens === 16) {
          pfFetched.push(String(body.model));
          if (url.includes("openrouter.ai") && body.model === "google/gemini-4-neon-20261118") {
            return new Response(JSON.stringify({
              id: "or-pf-neon-2", model: "google/gemini-4-neon", provider: "Google Vertex",
              choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 2 },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.includes("openrouter.ai") && body.model === "particle-ai/particle-1") {
            return new Response(JSON.stringify({
              id: "or-pf-part-1", model: "particle-ai/particle-1", provider: "Particle AI",
              choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 2 },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          throw new Error("UNEXPECTED_PREFLIGHT:" + String(body.model));
        }
        // All 3 preflights have passed and cell execution just started; snapshot active ledger & stop cleanly
        const snapLedger = ProgramBudgetLedger.open(dbPath, { now: fixedNow });
        try {
          const st = snapLedger.getProgramBudgetStatus(programId);
          observedLedgerBeforeCell = { stopped_reasons: st.stopped_reasons, unknown_micros: st.unknown_micros, preflight_micros: st.preflight_micros, open_leases: st.open_leases.length };
        } finally { snapLedger.close(); }
        throw new Error("STOP_AFTER_RESUME_PREFLIGHTS_OK");
      }) as unknown as typeof fetch;

      const r2 = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId, budgetDbPath: dbPath, outputDir: outDir, resume: true,
        budgetOpenOptions: { now: fixedNow }, now: fixedNow, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      });
      expect(pfFetched).toEqual(["google/gemini-4-neon-20261118", "particle-ai/particle-1"]);
      expect(r2.preflights_completed).toEqual(["opus-5-5", "neon-zdr", "particle-1"]);
      expect(observedLedgerBeforeCell).toBeDefined();
      expect(observedLedgerBeforeCell!.stopped_reasons).toEqual([]);
      expect(observedLedgerBeforeCell!.unknown_micros).toBe(0);
      expect(observedLedgerBeforeCell!.preflight_micros).toBeGreaterThan(r1.budget_status!.preflight_micros);
      expect(observedLedgerBeforeCell!.open_leases).toBe(1);
      const cpAfterR2 = JSON.parse(readFileSync(join(outDir, "stage0-checkpoint.json"), "utf8")) as {
        preflights_completed: string[]; preflight_attempts: Record<string, number>;
      };
      expect(cpAfterR2.preflights_completed).toEqual(["opus-5-5", "neon-zdr", "particle-1"]);
      expect(cpAfterR2.preflight_attempts).toEqual({ "opus-5-5": 1, "neon-zdr": 2, "particle-1": 1 });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("opt-in delete_file: preserves frozen v1 toolset/scope hash, enforces containment and enforceNarrow, and captures followup_effort", async () => {
    // 1. Frozen v1 invariants: exact contract SHA-256, toolset, and scope hash unchanged when allowDeleteFile omitted or false
    expect(SIMPLIFY_CONTRACT_SHA256).toBe("528420006431966fe61fb092c84ac43f8fcd1e7c0a8389786268d889ba460724");
    expect([...EDIT_STAGE0_TOOLS]).toEqual(["list_files", "read_file", "search_text", "edit_file", "create_file", "run_tests", "finish"]);
    expect([...EDIT_STAGE0_TOOLS_WITH_DELETE]).toEqual(["list_files", "read_file", "search_text", "edit_file", "create_file", "delete_file", "run_tests", "finish"]);
    const baseScopeArgs = {
      contract_sha256: SIMPLIFY_CONTRACT_SHA256,
      corpus_sha256: "1".repeat(64),
      cohort_sha256: "2".repeat(64),
      candidate_revision_sha256: "3".repeat(64),
      wave_id: STAGE0_WAVE_ID,
    };
    const v1HashOmitted = computeStage0ScopeHash(baseScopeArgs);
    const v1HashFalse = computeStage0ScopeHash({ ...baseScopeArgs, allow_delete_file: false });
    const v1HashExplicit = computeStage0ScopeHash({ ...baseScopeArgs, harness_toolset_version: STAGE0_TOOLSET_VERSION_V1 });
    const v2DeleteHash = computeStage0ScopeHash({ ...baseScopeArgs, allow_delete_file: true });
    const v2ExplicitHash = computeStage0ScopeHash({ ...baseScopeArgs, harness_toolset_version: STAGE0_TOOLSET_VERSION_DELETE });
    expect(v1HashOmitted).toBe("3260f5a3ee6132432d0acbe7d07689bb5c8a3e7949f36d3ba2ba2432d0551bd2");
    expect(v1HashFalse).toBe(v1HashOmitted);
    expect(v1HashExplicit).toBe(v1HashOmitted);
    expect(v2DeleteHash).not.toBe(v1HashOmitted);
    expect(v2DeleteHash).toBe(v2ExplicitHash);

    // 2. Direct executeWorkspaceTool containment checks for delete_file
    const wt = makeTemp("simplify-del-wt-");
    const outside = makeTemp("simplify-del-out-");
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
    mkdirSync(join(wt, "src/sub"), { recursive: true });
    mkdirSync(join(wt, "tests"), { recursive: true });
    mkdirSync(join(wt, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(wt, ".github/workflows"), { recursive: true });
    mkdirSync(join(wt, ".git"), { recursive: true });
    writeFileSync(join(wt, "src/dead.ts"), "export const dead = 1;\n");
    writeFileSync(join(wt, "src/keep.ts"), "export const keep = 2;\n");
    writeFileSync(join(wt, "src/hidden-check.ts"), "export const hid = 3;\n");
    writeFileSync(join(wt, "src/unit.test.ts"), "test('u', () => {});\n");
    writeFileSync(join(wt, "tests/calc.test.ts"), "test('c', () => {});\n");
    writeFileSync(join(wt, "verify_test.go"), "package p\n");
    writeFileSync(join(wt, "test_parser.py"), "def test_x(): pass\n");
    writeFileSync(join(wt, "package.json"), '{"name":"x"}\n');
    writeFileSync(join(wt, "tsconfig.json"), "{}\n");
    writeFileSync(join(wt, ".github/workflows/ci.yml"), "name: ci\n");
    writeFileSync(join(wt, "bun.lock"), "{}\n");
    writeFileSync(join(wt, "node_modules/pkg/index.js"), "module.exports = 1;\n");
    writeFileSync(join(wt, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(wt, "AGENTS.md"), "# rules\n");
    symlinkSync(join(wt, "src/keep.ts"), join(wt, "src/sym-file.ts"));
    symlinkSync(join(outside, "missing.ts"), join(wt, "src/broken-sym.ts"));
    symlinkSync(outside, join(wt, "src/sym-dir"));

    const wtReal = realpathSync(wt);
    const makeCtx = (overrides: Partial<WorkspaceToolContext> = {}): WorkspaceToolContext => ({
      wtDir: wt, wtReal, lang: "typescript", existArgv: ["bun", "test"], goCacheDir: SHARED_GOCACHE, testTimeoutMs: 10_000,
      editable: true, enforceNarrow: true, allowDeleteFile: true, hiddenTestPaths: new Set(["src/hidden-check.ts"]),
      editedFiles: new Set<string>(), deletedFiles: new Set<string>(), ...overrides,
    });

    // Rejected when allowDeleteFile omitted/false or readonly
    expect(executeWorkspaceTool(makeCtx({ allowDeleteFile: false }), "delete_file", { path: "src/dead.ts" }).violation).toBe(true);
    expect(executeWorkspaceTool(makeCtx({ allowDeleteFile: undefined }), "delete_file", { path: "src/dead.ts" }).violation).toBe(true);
    expect(executeWorkspaceTool(makeCtx({ editable: false, allowDeleteFile: true }), "delete_file", { path: "src/dead.ts" }).violation).toBe(true);
    expect(existsSync(join(wt, "src/dead.ts"))).toBe(true);

    // Rejected targets under allowDeleteFile: true (symlinks, dirs, traversal, excluded, config, test, hidden test)
    for (const badPath of [
      "src/sym-file.ts",
      "src/broken-sym.ts",
      "src/sym-dir/secret.ts",
      "src/sub",
      "../outside.ts",
      join(outside, "secret.ts"),
      "node_modules/pkg/index.js",
      "bun.lock",
      ".git/HEAD",
      "AGENTS.md",
      "package.json",
      "tsconfig.json",
      ".github/workflows/ci.yml",
      "tests/calc.test.ts",
      "src/unit.test.ts",
      "verify_test.go",
      "test_parser.py",
      "src/hidden-check.ts",
    ]) {
      const r = executeWorkspaceTool(makeCtx(), "delete_file", { path: badPath });
      expect(r.error).toBeDefined();
      expect(r.violation).toBe(true);
    }
    expect(existsSync(join(outside, "secret.ts"))).toBe(true);
    expect(existsSync(join(wt, "src/keep.ts"))).toBe(true);
    expect(existsSync(join(wt, "tests/calc.test.ts"))).toBe(true);
    expect(existsSync(join(wt, "package.json"))).toBe(true);

    // Enforces narrow apply limit (12 files max)
    const filled = new Set(Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`));
    const overCtx = makeCtx({ editedFiles: filled });
    const overRes = executeWorkspaceTool(overCtx, "delete_file", { path: "src/dead.ts" });
    expect(overRes.violation).toBe(true);
    expect(overRes.error).toContain("narrow apply file limit exceeded");
    expect(existsSync(join(wt, "src/dead.ts"))).toBe(true);

    // Succeeds on valid regular prod file inside worktree and updates editedFiles + deletedFiles
    const okCtx = makeCtx();
    const okDel = executeWorkspaceTool(okCtx, "delete_file", { path: "src/dead.ts" });
    expect(okDel.result).toEqual({ ok: true, deleted: true, path: "src/dead.ts" });
    expect(existsSync(join(wt, "src/dead.ts"))).toBe(false);
    expect(okCtx.editedFiles.has("src/dead.ts")).toBe(true);
    expect(okCtx.deletedFiles!.has("src/dead.ts")).toBe(true);
    // Deleting already-missing file returns plain error without violation
    const missDel = executeWorkspaceTool(okCtx, "delete_file", { path: "src/dead.ts" });
    expect(missDel.error).toContain("file not found");
    expect(missDel.violation).toBeUndefined();

    // 3. End-to-end offline Stage-0 execution with allowDeleteFile: true, followup_effort capture, and checkpoint toolset mismatch rejection
    const fx = makeMiniStage0Suite();
    // Add an unused dead production file to ts-real and commit it as the new base commit
    writeFileSync(join(fx.tsRepo, "src/dead.ts"), [
      "export function obsoleteHelper(a: number, b: number): number {",
      "  const x = a + b;",
      "  const y = x * 2;",
      "  return y;",
      "}",
      "",
    ].join("\n"));
    const gitHome = makeTemp("simplify-del-git-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, {
        cwd: fx.tsRepo, encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: gitHome, GIT_AUTHOR_NAME: "Eval Test", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "Eval Test", GIT_COMMITTER_EMAIL: "eval@example.com" },
      });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    runGit(["add", "src/dead.ts"]);
    runGit(["commit", "-q", "-m", "add dead module"]);
    const newTsHead = runGit(["rev-parse", "HEAD"]);
    const corpusObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<{ task_id: string; base_commit_sha: string }> };
    corpusObj.tasks.find((t) => t.task_id === "syn-ts-real")!.base_commit_sha = newTsHead;
    const newCorpusText = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, newCorpusText, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(newCorpusText)}  stage0-corpus.json\n`, "utf8");

    const dbPath = join(fx.root, "del-e2e.sqlite");
    const outDir = join(fx.root, "del-e2e-out");
    const seenTools = new Map<string, string[]>();
    const seenSys = new Map<string, string>();
    const transport: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        const makeDetailedUsage = (mult: number): Record<string, unknown> => req.provider === "anthropic"
          ? { input_tokens: 300 * mult, cache_read_input_tokens: 100 * mult, output_tokens: 100 * mult }
          : { prompt_tokens: 400 * mult, completion_tokens: 100 * mult, prompt_tokens_details: { cached_tokens: 100 * mult }, completion_tokens_details: { reasoning_tokens: 40 * mult } };
        if (req.phase === "preflight") return { text: "OK", usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
        const toolNames = Array.isArray(req.body.tools)
          ? (req.body.tools as Array<{ name?: string; function?: { name?: string } }>).map((x) => x.name ?? x.function?.name ?? "")
          : [];
        const key = `${req.conditionId}:${req.phase}:${req.role ?? "main"}`;
        if (!seenTools.has(key)) seenTools.set(key, toolNames);
        const sysText = typeof req.body.system === "string"
          ? req.body.system
          : Array.isArray(req.body.messages) && typeof (req.body.messages[0] as { content?: unknown })?.content === "string"
            ? String((req.body.messages[0] as { content: string }).content)
            : "";
        if (!seenSys.has(key)) seenSys.set(key, sysText);

        // Upfront phase: simplify-3-role deletes src/dead.ts on syn-ts-real; direct-prompt tests batch narrow pre-check with 13 delete_file paths on turn 1 then finishes
        if (req.phase === "upfront") {
          if (req.taskId === "syn-ts-real" && req.conditionId === "simplify-3-role") {
            if (req.role === "inventor") return { text: "Propose deleting dead.ts.", tool_calls: [tc("d-i1", "list_files", {}), tc("d-i2", "finish", { action: "no_edit", summary: "Delete src/dead.ts." })], usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
            if (req.role === "minimalist") return { text: "Deleting dead.ts.", tool_calls: [tc("d-m1", "delete_file", { path: "src/dead.ts" }), tc("d-m2", "run_tests", {}), tc("d-m3", "finish", { action: "edit", summary: "Deleted src/dead.ts." })], usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
            if (req.role === "skeptic") return { text: "Approved.", tool_calls: [tc("d-s1", "finish", { action: "approve", summary: "Clean deletion." })], usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
          }
          if (req.taskId === "syn-ts-real" && req.conditionId === "direct-prompt" && req.slot === "opus-5-5" && req.turn === 1) {
            const batch13 = Array.from({ length: 13 }, (_, i) => tc(`b-${i}`, i < 7 ? "edit_file" : "delete_file", i < 7 ? { path: `src/f${i}.ts`, old_string: "a", new_string: "b" } : { path: `src/f${i}.ts` }));
            return { text: "Too wide batch", tool_calls: batch13, usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
          }
          return { text: "No edit needed.", tool_calls: [tc("u-fin", "list_files", {}), tc("u-f2", "finish", { action: "no_edit", summary: "clean" })], usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
        }

        // Followup phase: untouched-original takes 2 turns (higher effort); simplify-3-role takes 1 turn (lower effort)
        const isTs = req.taskId === "syn-ts-real";
        const isGo = req.taskId === "syn-go-false-dup";
        const fuEdit = isTs
          ? tc("fe", "edit_file", { path: "src/calc.ts", old_string: "export function combinedTotal", new_string: 'export const formatTotal = (nums: readonly number[]): string => "total=" + nums.filter((n) => n > 0).reduce((a, b) => a + b, 0);\nexport function combinedTotal' })
          : isGo
            ? tc("fe", "edit_file", { path: "verify.go", old_string: "func CheckUser(", new_string: "func CheckDeadlineMs(ms int) bool { return ms > 0 }\n\nfunc CheckUser(" })
            : tc("fe", "edit_file", { path: "parser.py", old_string: "def split_nonempty(", new_string: "def count_nonempty(text: str) -> int:\n    return len(split_nonempty(text))\n\ndef split_nonempty(" });
        const readPath = isTs ? "src/calc.ts" : isGo ? "verify.go" : "parser.py";
        if (req.conditionId === "untouched-original") {
          if (req.turn === 1) return { text: "Inspecting.", tool_calls: [tc("fr1", "read_file", { path: readPath })], usage: makeDetailedUsage(2), ...(routed ? { routed_provider: routed } : {}) };
          return { text: "Editing and testing.", tool_calls: [fuEdit, tc("ft", "run_tests", {}), tc("ff", "finish", { action: "edit", summary: "done" })], usage: makeDetailedUsage(2), ...(routed ? { routed_provider: routed } : {}) };
        }
        const fuDelDead = isTs && req.conditionId === "direct-prompt" && req.slot === "particle-1" ? [tc("fd", "delete_file", { path: "src/dead.ts" })] : [];
        return { text: "Fast edit.", tool_calls: [tc("fr", "read_file", { path: readPath }), fuEdit, ...fuDelDead, tc("ft", "run_tests", {}), tc("ff", "finish", { action: "edit", summary: "done" })], usage: makeDetailedUsage(1), ...(routed ? { routed_provider: routed } : {}) };
      },
    };

    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "del-e2e-v2", budgetDbPath: dbPath, outputDir: outDir,
      allowDeleteFile: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport,
    });
    expect(res.ok).toBe(true);
    expect(res.cells_completed).toBe(45);

    // Editable phases expose delete_file + updated HARNESS_ADDENDUM; readonly phases NEVER expose delete_file
    expect(seenTools.get("simplify-3-role:upfront:inventor")).toEqual([...READONLY_STAGE0_TOOLS]);
    expect(seenTools.get("simplify-3-role:upfront:skeptic")).toEqual([...READONLY_STAGE0_TOOLS]);
    expect(seenTools.get("simplify-3-role:upfront:minimalist")).toEqual([...EDIT_STAGE0_TOOLS_WITH_DELETE]);
    expect(seenTools.get("untouched-original:followup:main")).toEqual([...EDIT_STAGE0_TOOLS_WITH_DELETE]);
    expect(seenSys.get("simplify-3-role:upfront:minimalist")).toContain("delete_file");
    expect(seenSys.get("untouched-original:followup:main")).toContain("delete_file");
    expect(seenSys.get("simplify-3-role:upfront:inventor")).not.toContain("delete_file");

    // Batch narrow violation recorded on direct-prompt opus-5-5 syn-ts-real
    const dpBatch = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!;
    expect(dpBatch.mode_safety_violations).toBeGreaterThanOrEqual(13);

    // Upfront whole-file deletion classified accurately in code_size.file_actions
    const s3Ts = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "simplify-3-role")!;
    expect(s3Ts.upfront_outcome).toBe("edited");
    expect(s3Ts.followup_passed).toBe(true);
    expect(s3Ts.code_size?.file_actions.deleted_prod_files).toEqual(["src/dead.ts"]);
    expect(s3Ts.code_size?.file_actions.net_prod_files_delta).toBe(-1);

    // Follow-up effort counters capture exact turns/tools/tokens and follow-up-only diff_lines_changed (excluding upfront src/dead.ts deletion!)
    const uTs = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "untouched-original")!;
    expect(uTs.followup_effort).toEqual({
      turns: 2, tool_calls: 3, files_read: 1, files_edited: 1, files_deleted: 0, test_runs: 1,
      total_tokens: 2000, input_tokens: 1200, output_tokens: 400, reasoning_tokens: 0, cache_read_tokens: 400, diff_lines_changed: 1,
    });
    expect(s3Ts.followup_effort).toEqual({
      turns: 1, tool_calls: 3, files_read: 1, files_edited: 1, files_deleted: 0, test_runs: 1,
      total_tokens: 500, input_tokens: 300, output_tokens: 100, reasoning_tokens: 0, cache_read_tokens: 100, diff_lines_changed: 1,
    });
    // Follow-up delete_file increments followup_effort.files_deleted and includes deleted file lines in diff_lines_changed
    const partDpTs = res.trials.find((t) => t.model_slot === "particle-1" && t.task_id === "syn-ts-real" && t.condition_id === "direct-prompt")!;
    expect(partDpTs.followup_effort!.files_deleted).toBe(1);
    expect(partDpTs.followup_effort!.files_edited).toBe(1);
    expect(partDpTs.followup_effort!.tool_calls).toBe(4);
    expect(partDpTs.followup_effort!.diff_lines_changed).toBe(6);

    // OpenRouter Neon slot records reasoning_tokens accurately too
    const neonS3 = res.trials.find((t) => t.model_slot === "neon-zdr" && t.task_id === "syn-ts-real" && t.condition_id === "simplify-3-role")!;
    expect(neonS3.followup_effort!.reasoning_tokens).toBe(40);
    expect(neonS3.followup_effort!.output_tokens).toBe(60);
    expect(neonS3.followup_effort!.cache_read_tokens).toBe(100);
    expect(neonS3.followup_effort!.input_tokens).toBe(300);
    expect(neonS3.followup_effort!.total_tokens).toBe(500);

    // Paired effort deltas vs untouched-original on Stage0ConditionSummary
    const s3Cond = res.evaluation!.by_condition["simplify-3-role"];
    expect(s3Cond.mean_followup_turns).toBe(1);
    expect(s3Cond.mean_followup_tool_calls).toBe(3);
    expect(s3Cond.mean_followup_tokens).toBe(500);
    expect(s3Cond.marginal_followup_savings_turns).toBe(1);
    expect(s3Cond.effort_ratio_vs_untouched).toBeCloseTo(0.25, 10);

    // Checkpoint resume across mismatched allowDeleteFile fails closed (never resumes across mismatched toolsets!)
    const badResume = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "del-e2e-v2", budgetDbPath: dbPath, outputDir: outDir,
      resume: true, allowDeleteFile: false, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport,
    });
    expect(badResume.ok).toBe(false);
    expect(badResume.issues.some((i) => i.includes("SCOPE_HASH_MISMATCH") || i.includes("CHECKPOINT_SCOPE_MISMATCH"))).toBe(true);

    // Reverse direction: v1 (allowDeleteFile: false) checkpoint cannot be resumed with allowDeleteFile: true
    const v1Db = join(fx.root, "v1-cp.sqlite"), v1Out = join(fx.root, "v1-cp-out");
    const v1Partial = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "v1-to-v2-mismatch", budgetDbPath: v1Db, outputDir: v1Out,
      allowDeleteFile: false, goCacheDir: SHARED_GOCACHE, env: validEnv(),
      transport: {
        async send(req) {
          const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
          if (req.phase === "preflight") return { text: "OK", usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
          throw new Error("STOP_AFTER_V1_PREFLIGHTS");
        },
      },
    });
    expect(v1Partial.ok).toBe(false);
    expect(v1Partial.preflights_completed).toEqual(["opus-5-5", "neon-zdr", "particle-1"]);
    const badResumeV2 = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "v1-to-v2-mismatch", budgetDbPath: v1Db, outputDir: v1Out,
      resume: true, allowDeleteFile: true, goCacheDir: SHARED_GOCACHE, env: validEnv(), transport,
    });
    expect(badResumeV2.ok).toBe(false);
    expect(badResumeV2.issues.some((i) => i.includes("SCOPE_HASH_MISMATCH") || i.includes("CHECKPOINT_SCOPE_MISMATCH"))).toBe(true);
  }, 180_000);

  test("followup_effort.diff_lines_changed captures edits to tracked gitignored files and newly created gitignored files", async () => {
    const fx = makeMiniStage0Suite();
    const tsRepo = join(fx.root, "repos", "ts-real");
    writeFileSync(join(tsRepo, ".gitignore"), "*.ignored.ts\n", "utf8");
    writeFileSync(join(tsRepo, "src/tracked.ignored.ts"), "export const trackedIgnored = 1;\n", "utf8");
    const gitHome = makeTemp("simplify-s0-ign-home-");
    const gitEnv = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: gitHome, GIT_AUTHOR_NAME: "Eval Test", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "Eval Test", GIT_COMMITTER_EMAIL: "eval@example.com" };
    const rAdd1 = spawnSync("git", ["add", ".gitignore"], { cwd: tsRepo, encoding: "utf8", env: gitEnv });
    const rAdd2 = spawnSync("git", ["add", "-f", "src/tracked.ignored.ts"], { cwd: tsRepo, encoding: "utf8", env: gitEnv });
    const rCom = spawnSync("git", ["commit", "-q", "-m", "add tracked ignored file"], { cwd: tsRepo, encoding: "utf8", env: gitEnv });
    expect(rAdd1.status).toBe(0);
    expect(rAdd2.status).toBe(0);
    expect(rCom.status).toBe(0);
    const newHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: tsRepo, encoding: "utf8", env: gitEnv }).stdout.trim();
    const corpusObj = JSON.parse(readFileSync(fx.corpusPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    corpusObj.tasks[0]!.base_commit_sha = newHead;
    const updatedCorpus = JSON.stringify(corpusObj, null, 2) + "\n";
    writeFileSync(fx.corpusPath, updatedCorpus, "utf8");
    writeFileSync(join(fx.corpusDir, "STAGE0_SHA256SUMS"), `${sha256Text(updatedCorpus)}  stage0-corpus.json\n`, "utf8");

    const transport: ModelTransport = {
      async send(req) {
        const routed = req.slot === "neon-zdr" ? "Google Vertex" : req.slot === "particle-1" ? "Particle AI" : undefined;
        if (req.phase === "preflight") return { text: "OK", usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
        if (req.phase === "upfront") return { text: "No upfront edits needed.", tool_calls: [tc("u-fin", "finish", { action: "no_edit", summary: "clean" })], usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
        if (req.taskId === "syn-ts-real" && req.conditionId === "untouched-original" && req.slot === "opus-5-5") {
          return {
            text: "Editing tracked ignored file and creating a new ignored file.",
            tool_calls: [
              tc("ig1", "edit_file", { path: "src/tracked.ignored.ts", old_string: "trackedIgnored = 1;", new_string: "trackedIgnored = 2;\nexport const extra = 3;" }),
              tc("ig2", "create_file", { path: "src/created.ignored.ts", content: "export const createdA = 10;\nexport const createdB = 20;\n" }),
              tc("ig3", "finish", { action: "edit", summary: "updated ignored files" }),
            ],
            usage: makeUsage(req),
            ...(routed ? { routed_provider: routed } : {}),
          };
        }
        return { text: "Done.", tool_calls: [tc("f-fin", "finish", { action: "no_edit", summary: "done" })], usage: makeUsage(req), ...(routed ? { routed_provider: routed } : {}) };
      },
    };
    const dbPath = join(fx.root, "ign.sqlite"), outDir = join(fx.root, "ign-out");
    const res = await runStage0Executor({
      corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
      maxUsd: 20.91, programId: "ign-effort-test", budgetDbPath: dbPath, outputDir: outDir,
      goCacheDir: SHARED_GOCACHE, env: validEnv(), transport,
    });
    const tsTrial = res.trials.find((t) => t.model_slot === "opus-5-5" && t.task_id === "syn-ts-real" && t.condition_id === "untouched-original");
    expect(tsTrial).toBeDefined();
    expect(tsTrial!.followup_effort).toBeDefined();
    // 1 deleted + 2 added on src/tracked.ignored.ts (3) + 2 added on src/created.ignored.ts (2) = 5 lines changed
    expect(tsTrial!.followup_effort!.diff_lines_changed).toBe(5);
  }, 180_000);

  test("a finished Stage-0 run is recorded for feature finding with no setup, and an unusable store changes nothing but one stderr line", async () => {
    const fx = makeMiniStage0Suite();
    const state = join(fx.root, "state"), blocked = join(fx.root, "a-file"), outDir = join(fx.root, "ff-out");
    writeFileSync(blocked, "");
    const run = async (env: Record<string, string>, resume: boolean) => {
      const lines: string[] = [], original = console.error;
      console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
      try {
        const res = await runStage0Executor({
          corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
          maxUsd: 20.91, programId: "ff-default", budgetDbPath: join(fx.root, "ff.sqlite"), outputDir: outDir, resume,
          goCacheDir: SHARED_GOCACHE, env: { ...validEnv(), ...env }, transport: makeStubTransport().transport,
        });
        expect([res.ok, res.status, res.evaluation?.verdict]).toEqual([true, "completed", "PROCEED_TO_CALIBRATION"]);
        expect(verifySha256SumsFile(res.manifest_path!, ["stage0-report.json"], outDir).ok).toBe(true);
        return { report: readFileSync(res.report_path!, "utf8"), path: res.report_path!, lines };
      } finally {
        console.error = original;
      }
    };

    const ok = await run({ GSTACK_EVALS_FEATURE_FINDING_STORE: "", XDG_STATE_HOME: state }, false);
    const store = JSON.parse(readFileSync(join(state, "gstack-evals", "feature-finding", "store.json"), "utf8")) as { pendingReferences: { runner: string; verdict_path: string; envelope: { run_id: string } }[] };
    const runId = `ff-default-${fx.revision_sha256.slice(0, 12)}-${createHash("sha256").update(ok.report).digest("hex").slice(0, 12)}`;
    expect(store.pendingReferences.map((r) => [r.runner, r.envelope.run_id, r.verdict_path])).toEqual([["simplify-eval", runId, ok.path]]);
    expect(ok.lines.filter((l) => l.startsWith(`feature-finding: simplify-eval run ${runId} recorded as ref_1 in scope org-internal (defaulted), in `))).toHaveLength(1);

    const badScope = await run({ GSTACK_EVALS_FEATURE_FINDING_STORE: "", XDG_STATE_HOME: state, GSTACK_EVALS_FEATURE_FINDING_SCOPE: "unknown" }, true);
    expect([badScope.report === ok.report, badScope.lines.filter((l) => l.startsWith(`E_FF_RECORD_FAILED simplify-eval run ${runId} was not recorded for feature finding: invalid_scope: `)).length]).toEqual([true, 1]);

    const failed = await run({ GSTACK_EVALS_FEATURE_FINDING_STORE: join(blocked, "store.json") }, true);
    expect(failed.lines.filter((l) => l.startsWith("E_FF_RECORD_FAILED simplify-eval run " + runId))).toHaveLength(1);
    expect(failed.report).toBe(ok.report);
  }, 120_000);

  test("a Stage-0 run that finishes with a hold exits as completed, and its record says it did not pass", async () => {
    const fx = makeMiniStage0Suite(), state = join(fx.root, "state"), stub = makeStubTransport().transport, original = console.error;
    console.error = () => {};
    try {
      const res = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, programId: "ff-hold", budgetDbPath: join(fx.root, "ff.sqlite"), outputDir: join(fx.root, "ff-out"),
        goCacheDir: SHARED_GOCACHE, env: { ...validEnv(), GSTACK_EVALS_FEATURE_FINDING_STORE: "", XDG_STATE_HOME: state },
        // The untouched arm now passes every follow-up, which is over the bare ceiling
        transport: { send: (req) => stub.send(req.phase === "followup" && req.taskId === "syn-go-false-dup" ? { ...req, conditionId: "direct-prompt" } : req) },
      });
      expect([res.ok, res.status, res.evaluation?.verdict]).toEqual([true, "completed", "STAGE0_STOP_HOLD"]);
      const store = JSON.parse(readFileSync(join(state, "gstack-evals", "feature-finding", "store.json"), "utf8")) as { pendingReferences: { decision: unknown }[] };
      expect(store.pendingReferences.map((r) => r.decision)).toEqual([{ passed: false, verdict: "STAGE0_STOP_HOLD", reasons: res.evaluation!.stop_reasons }]);
    } finally {
      console.error = original;
    }
  }, 120_000);

  test("two Stage-0 runs with no program id are two records, so a later pass cannot replace a hold nobody has read", async () => {
    const fx = makeMiniStage0Suite(), state = join(fx.root, "state"), stub = makeStubTransport().transport, original = console.error;
    const hold: ModelTransport = { send: (req) => stub.send(req.phase === "followup" && req.taskId === "syn-go-false-dup" ? { ...req, conditionId: "direct-prompt" } : req) };
    const run = async (name: string, transport: ModelTransport, resume = false) => {
      const res = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256,
        maxUsd: 20.91, budgetDbPath: join(fx.root, name + ".sqlite"), outputDir: join(fx.root, name), resume,
        goCacheDir: SHARED_GOCACHE, env: { ...validEnv(), GSTACK_EVALS_FEATURE_FINDING_STORE: "", XDG_STATE_HOME: state }, transport,
      });
      expect([res.ok, res.status, res.program_id]).toEqual([true, "completed", DEFAULT_STAGE0_PROGRAM_ID]);
    };
    const refs = () => (JSON.parse(readFileSync(join(state, "gstack-evals", "feature-finding", "store.json"), "utf8")) as { pendingReferences: { processed: boolean; decision: { verdict: string }; envelope: { run_id: string } }[] }).pendingReferences;
    console.error = () => {};
    try {
      await run("first", hold);
      await run("second", stub);
      const two = refs();
      expect(two.map((r) => [r.decision.verdict, r.processed])).toEqual([["STAGE0_STOP_HOLD", false], ["PROCEED_TO_CALIBRATION", false]]);
      expect(new Set(two.map((r) => r.envelope.run_id)).size).toBe(2);
      // Writing the same report again is still one run
      await run("second", stub, true);
      expect(refs()).toEqual(two);
    } finally {
      console.error = original;
    }
  }, 240_000);

  test("a Stage-0 run whose program id a run id cannot hold still gets a receipt, and no two program ids read as one", async () => {
    const plain = ["simplify-279402-stage0", "a".repeat(100)], rewritten = ["team/pilot", "team_pilot/", "team@pilot", "team:pilot", "team..pilot", "a".repeat(101), "a".repeat(102)];
    expect(plain.map(runIdPart)).toEqual(plain);
    const parts = rewritten.map(runIdPart);
    expect(parts.filter((p, i) => !/^[A-Za-z0-9_-]{1,100}$/.test(p) || p === rewritten[i])).toEqual([]);
    expect(new Set([...plain, ...parts, runIdPart("team_pilot")]).size).toBe(10);

    const fx = makeMiniStage0Suite(), store = join(fx.root, "ff", "store.json"), original = console.error;
    console.error = () => {};
    try {
      const res = await runStage0Executor({
        corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256, programId: "team/pilot",
        maxUsd: 20.91, budgetDbPath: join(fx.root, "budget.sqlite"), outputDir: join(fx.root, "out"),
        goCacheDir: SHARED_GOCACHE, env: { ...validEnv(), GSTACK_EVALS_FEATURE_FINDING_STORE: store, GSTACK_EVALS_FEATURE_FINDING_SCOPE: "org-internal" }, transport: makeStubTransport().transport,
      });
      expect([res.ok, res.status, res.program_id]).toEqual([true, "completed", "team/pilot"]);
    } finally {
      console.error = original;
    }
    const report = processPendingRuns({
      storePath: store, scope: "org-internal", audiences: ["factory-evals"], skillPath: "stub", verifySkillPin: () => ({ ok: true, bytes: CANONICAL_SKILL_BYTES, sha256: CANONICAL_SKILL_SHA256 }),
      auth: { available: true, allowedProducers: new Set(["geva-runner"]), allowedAudiencesByScope: { "org-internal": new Set(["factory-evals"]) } },
    });
    expect([report.processed, report.waiting, report.receipts.map((r) => r.run_id.startsWith(runIdPart("team/pilot") + "-"))]).toEqual([1, [], [true]]);
  }, 240_000);
});
