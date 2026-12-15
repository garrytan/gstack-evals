// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless tests for src/scoring/simplify-eval/stage0-driver.ts using synthetic temp fixtures only.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXCLUDED_PRIOR_SUITE_SHA256S, FRONTIER_MODEL_ROUTES, SIMPLIFY_CONTRACT_SHA256,
  SIMPLIFY_SCHEMA_VERSION, computeCandidateRevisionSha256,
} from "../../../src/scoring/simplify-eval/index.ts";
import {
  STAGE0_EXPECTED_USD, STAGE0_MAX_USD_CEILING, STAGE0_WAVE_ID,
  createStage0SpendCapGuard, dryRunStage0, offlineVerifyStage0, parseDriverArgs,
  runStage0DriverCli, validateLiveExecutionGuards, verifySha256SumsFile,
} from "../../../src/scoring/simplify-eval/stage0-driver.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const sha256Text = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const K_ANT = FRONTIER_MODEL_ROUTES["opus-5-5"].required_env_key;
const K_OR = FRONTIER_MODEL_ROUTES["neon-zdr"].required_env_key;
const K_GEM = FRONTIER_MODEL_ROUTES["opus-5-5"].forbid_env_keys[0];
const validEnv = (): Record<string, string> => ({ [K_ANT]: "present", [K_OR]: "present" });

afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

function makeSyntheticFixtures(opts: {
  corpusMutate?: (c: Record<string, unknown>) => void;
  manifestMutate?: (m: Record<string, unknown>) => void;
  tamperCorpusAfterSums?: boolean;
  tamperManifestAfterSums?: boolean;
  tamperPromptFile?: boolean;
} = {}) {
  const root = makeTemp("simplify-stage0-driver-");
  const corpusDir = join(root, "corpus"), candDir = join(root, "candidate");
  mkdirSync(corpusDir, { recursive: true });
  mkdirSync(join(candDir, "prompts"), { recursive: true });

  const prompts: Record<string, string> = {
    "simplify-single-pass": "Single-pass prompt fixture text\n",
    inventor: "Read-only inventor prompt fixture\n",
    minimalist: "Read-only minimalist prompt fixture\n",
    skeptic: "Read-only skeptic prompt fixture\n",
  };
  const prompt_sha256s: Record<string, string> = {};
  const prompt_files: Record<string, string> = {};
  const candSumLines: string[] = [];
  for (const [k, text] of Object.entries(prompts)) {
    const rel = "prompts/" + k + ".txt";
    writeFileSync(join(candDir, rel), text, "utf8");
    const digest = sha256Text(text);
    prompt_sha256s[k] = digest;
    prompt_files[k] = rel;
    candSumLines.push(digest + "  " + rel);
  }
  const roles = ["inventor", "minimalist", "skeptic"];
  const supported_languages = ["typescript", "go", "python", "rust"];
  const candidate_id = "synthetic-cand-v1";
  const revision_sha256 = computeCandidateRevisionSha256({
    candidate_id, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, prompt_sha256s, roles, supported_languages,
  });
  const manifest: Record<string, unknown> = {
    schema_version: SIMPLIFY_SCHEMA_VERSION, candidate_id, revision_sha256,
    bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, prompt_sha256s, prompt_files,
    mode_safety_invariants: {
      default_readonly_three_role_views: true, disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true, unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true, zero_weakened_tests_allowed: true, zero_production_surface_edits: true,
    },
    roles, supported_languages, zero_production_surface_edits: true, budget_transfer_usd: 0,
  };
  opts.manifestMutate?.(manifest);
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(candDir, "candidate-manifest.json"), manifestText, "utf8");
  candSumLines.push(sha256Text(manifestText) + "  candidate-manifest.json");
  writeFileSync(join(candDir, "SHA256SUMS"), candSumLines.join("\n") + "\n", "utf8");
  if (opts.tamperManifestAfterSums) writeFileSync(join(candDir, "candidate-manifest.json"), manifestText + " ", "utf8");
  if (opts.tamperPromptFile) writeFileSync(join(candDir, "prompts/skeptic.txt"), "Tampered skeptic text\n", "utf8");

  const corpus: Record<string, unknown> = {
    schema_version: SIMPLIFY_SCHEMA_VERSION,
    corpus_id: "synthetic-stage0-v1",
    wave_id: STAGE0_WAVE_ID,
    bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256,
    frozen_before_candidate_inspection: true,
    cohort_sha256: "a".repeat(64),
    tasks: [
      {
        task_id: "syn-ts-real", repo_cluster_id: "cluster-a", stratum: "real-simplification-with-followup", language: "typescript",
        contemporaneous_cutoff_ok: true, followup_prompt_text: "Add deterministic query-param sorting and pass all unit tests.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
      },
      {
        task_id: "syn-go-false-dup", repo_cluster_id: "cluster-b", stratum: "tempting-false-duplicate", language: "go",
        contemporaneous_cutoff_ok: true, followup_prompt_text: "Add context deadline propagation to the signature verifier.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
      },
      {
        task_id: "syn-py-noedit", repo_cluster_id: "cluster-c", stratum: "no-edit-is-right", language: "python",
        contemporaneous_cutoff_ok: true, followup_prompt_text: "Support multi-paragraph footnotes in the block parser.",
        workspace_handoff_notes: "Workspace checked out at pinned base commit.",
      },
    ],
  };
  opts.corpusMutate?.(corpus);
  const corpusText = JSON.stringify(corpus, null, 2) + "\n";
  const corpusPath = join(corpusDir, "stage0-corpus.json");
  writeFileSync(corpusPath, corpusText, "utf8");
  writeFileSync(join(corpusDir, "STAGE0_SHA256SUMS"), sha256Text(corpusText) + "  stage0-corpus.json\n", "utf8");
  if (opts.tamperCorpusAfterSums) writeFileSync(corpusPath, corpusText + " ", "utf8");

  return { root, corpusDir, corpusPath, candDir, revision_sha256 };
}

describe("verifySha256SumsFile security and integrity", () => {
  test("verifies valid checksums and rejects tampering, missing targets, traversal, symlinks, and base-dir mismatch", () => {
    const dir = makeTemp("sums-check-");
    const outside = makeTemp("sums-outside-");
    writeFileSync(join(outside, "secret.txt"), "outside\n", "utf8");
    writeFileSync(join(dir, "a.txt"), "hello\n", "utf8");
    writeFileSync(join(dir, "SHA256SUMS"), sha256Text("hello\n") + "  a.txt\n", "utf8");

    expect(verifySha256SumsFile(join(dir, "SHA256SUMS"), ["a.txt"], dir).ok).toBe(true);
    expect(verifySha256SumsFile(join(dir, "SHA256SUMS"), ["missing.txt"], dir).issues).toContain("CHECKSUM_REQUIRED_MISSING:missing.txt");
    expect(verifySha256SumsFile(join(dir, "SHA256SUMS"), ["a.txt"], outside).issues).toContain("CHECKSUM_BASE_DIR_MISMATCH");

    writeFileSync(join(dir, "SHA256SUMS"), sha256Text("outside\n") + "  ../outside/secret.txt\n", "utf8");
    expect(verifySha256SumsFile(join(dir, "SHA256SUMS")).issues.some((e) => e.includes("PATH_TRAVERSAL_REJECTED"))).toBe(true);

    symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"));
    writeFileSync(join(dir, "SHA256SUMS"), sha256Text("outside\n") + "  link.txt\n", "utf8");
    expect(verifySha256SumsFile(join(dir, "SHA256SUMS")).issues.some((e) => e.includes("NON_REGULAR_FILE"))).toBe(true);

    writeFileSync(join(dir, "SHA256SUMS"), "not-a-valid-line\n", "utf8");
    expect(verifySha256SumsFile(join(dir, "SHA256SUMS")).issues).toContain("CHECKSUM_LINE_MALFORMED:line_1");

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const sumsPath = join(dir, "SHA256SUMS");
      chmodSync(sumsPath, 0o000);
      try {
        expect(verifySha256SumsFile(sumsPath).issues).toContain("CHECKSUM_FILE_UNREADABLE");
      } finally { chmodSync(sumsPath, 0o644); }
    }
  });
});

describe("stage0-driver --offline-verify and --dry-run ($0 API)", () => {
  test("passes --offline-verify and --dry-run on valid synthetic fixtures including CLI subprocess", () => {
    const fx = makeSyntheticFixtures();
    const off = offlineVerifyStage0({ corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256 });
    expect(off.ok).toBe(true);
    expect(off.contract_sha256).toBe(SIMPLIFY_CONTRACT_SHA256);
    expect(off.pinned_revision_sha256).toBe(fx.revision_sha256);
    expect(off.tasks).toHaveLength(3);

    const dry = dryRunStage0({ corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: fx.revision_sha256 });
    expect(dry.ok).toBe(true);
    expect(dry.api_spend_usd).toBe(0);
    expect(dry.ubicloud_vms).toBe(0);
    expect(dry.quote.expected_usd).toBe(STAGE0_EXPECTED_USD);
    expect(dry.quote.ceiling_usd).toBe(STAGE0_MAX_USD_CEILING);
    expect(dry.quote.vm_expected_usd).toBe(0);
    expect(dry.synthetic_gate?.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(dry.tamper_pin_rejected).toBe(true);

    const cliOff = runStage0DriverCli(["--offline-verify", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--expected-revision", fx.revision_sha256]);
    expect(cliOff.exitCode).toBe(0);
    expect(cliOff.payload.ok).toBe(true);

    const proc = spawnSync("bun", ["src/scoring/simplify-eval/stage0-driver.ts", "--dry-run", "--corpus", fx.corpusPath, "--candidate", fx.candDir], { encoding: "utf8" });
    expect(proc.status).toBe(0);
    const out = JSON.parse(proc.stdout);
    expect(out.ok).toBe(true);
    expect(out.api_spend_usd).toBe(0);
    expect(out.quote.ceiling_usd).toBe(20.91);

    // Explicit null hidden_invariant_test is valid (only tasks with extra invariant tests populate it)
    const nullInvFx = makeSyntheticFixtures({
      corpusMutate: (c) => {
        const tasks = c.tasks as Array<Record<string, unknown>>;
        tasks[0]!.hidden_invariant_test = null;
        tasks[2]!.hidden_invariant_test = null;
      },
    });
    const nullInvOff = offlineVerifyStage0({ corpusPath: nullInvFx.corpusPath, candidateDir: nullInvFx.candDir, expectedRevisionSha256: nullInvFx.revision_sha256 });
    expect(nullInvOff.ok).toBe(true);
    expect(nullInvOff.issues).toEqual([]);
    const nullInvDry = dryRunStage0({ corpusPath: nullInvFx.corpusPath, candidateDir: nullInvFx.candDir, expectedRevisionSha256: nullInvFx.revision_sha256 });
    expect(nullInvDry.ok).toBe(true);
    // Non-null malformed hidden_invariant_test still fails closed
    const badInvFx = makeSyntheticFixtures({ corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[0]!.hidden_invariant_test = "bad"; } });
    expect(offlineVerifyStage0({ corpusPath: badInvFx.corpusPath, candidateDir: badInvFx.candDir }).issues).toContain("CORPUS_TASK[0]:INVALID_HIDDEN_INVARIANT_TEST");
  });

  test("fails closed on tampered checksums, wrong revision pin, blinding leaks, contract drift, excluded suite, and missing Stage-0 language", () => {
    const fx = makeSyntheticFixtures();
    const wrongPin = offlineVerifyStage0({ corpusPath: fx.corpusPath, candidateDir: fx.candDir, expectedRevisionSha256: "0".repeat(64) });
    expect(wrongPin.ok).toBe(false);
    expect(wrongPin.issues).toContain("MANIFEST:REVISION_SHA_TAMPERED:revision_sha256");

    const badCorpusSum = makeSyntheticFixtures({ tamperCorpusAfterSums: true });
    expect(offlineVerifyStage0({ corpusPath: badCorpusSum.corpusPath, candidateDir: badCorpusSum.candDir }).issues).toContain("CORPUS_CHECKSUM_MISMATCH:stage0-corpus.json");

    const badCandSum = makeSyntheticFixtures({ tamperManifestAfterSums: true });
    expect(offlineVerifyStage0({ corpusPath: badCandSum.corpusPath, candidateDir: badCandSum.candDir }).issues).toContain("CANDIDATE_CHECKSUM_MISMATCH:candidate-manifest.json");

    const badPrompt = makeSyntheticFixtures({ tamperPromptFile: true });
    expect(offlineVerifyStage0({ corpusPath: badPrompt.corpusPath, candidateDir: badPrompt.candDir }).issues).toContain("PROMPT_FILE_SHA_MISMATCH:skeptic");

    const leaked = makeSyntheticFixtures({
      corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[0]!.followup_prompt_text = "After simplify-3-role refactor, add parser option."; },
    });
    const rLeaked = dryRunStage0({ corpusPath: leaked.corpusPath, candidateDir: leaked.candDir });
    expect(rLeaked.ok).toBe(false);
    expect(rLeaked.synthetic_gate).toBeNull();
    expect(rLeaked.issues.some((e) => e.includes("BLINDING_LEAK"))).toBe(true);

    const candLeak = makeSyntheticFixtures({
      corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[1]!.workspace_handoff_notes = "Prepared by synthetic-cand-v1"; },
    });
    expect(offlineVerifyStage0({ corpusPath: candLeak.corpusPath, candidateDir: candLeak.candDir }).issues.some((e) => e.includes("candidate_id"))).toBe(true);

    const badContract = makeSyntheticFixtures({ corpusMutate: (c) => { c.bound_contract_sha256 = "f".repeat(64); } });
    expect(offlineVerifyStage0({ corpusPath: badContract.corpusPath, candidateDir: badContract.candDir }).issues).toContain("CORPUS_CONTRACT_SHA_MISMATCH");

    const excluded = makeSyntheticFixtures({ corpusMutate: (c) => { c.cohort_sha256 = EXCLUDED_PRIOR_SUITE_SHA256S[0]; } });
    expect(offlineVerifyStage0({ corpusPath: excluded.corpusPath, candidateDir: excluded.candDir }).issues).toContain("CORPUS_OVERLAPS_EXCLUDED_SUITE");

    const rustStage0 = makeSyntheticFixtures({ corpusMutate: (c) => { (c.tasks as Array<Record<string, unknown>>)[1]!.language = "rust"; } });
    const rRust = offlineVerifyStage0({ corpusPath: rustStage0.corpusPath, candidateDir: rustStage0.candDir });
    expect(rRust.issues).toContain("CORPUS_TASK[1]:UNSUPPORTED_STAGE0_LANGUAGE");
    expect(rRust.issues).toContain("CORPUS_STAGE0_LANGUAGE_MISSING:go");

    // Missing or non-boolean contemporaneous_cutoff_ok fails closed
    const missingCutoff = makeSyntheticFixtures({ corpusMutate: (c) => { delete (c.tasks as Array<Record<string, unknown>>)[0]!.contemporaneous_cutoff_ok; } });
    expect(offlineVerifyStage0({ corpusPath: missingCutoff.corpusPath, candidateDir: missingCutoff.candDir }).issues).toContain("CORPUS_TASK[0]:CUTOFF_VIOLATION");

    // Incomplete, omitted, manifest-aliased, or extra-key unmapped prompt_files fail closed
    const partialPromptMap = makeSyntheticFixtures({ manifestMutate: (m) => { delete (m.prompt_files as Record<string, string>).skeptic; } });
    expect(offlineVerifyStage0({ corpusPath: partialPromptMap.corpusPath, candidateDir: partialPromptMap.candDir }).issues).toContain("PROMPT_FILE_MAPPING_MISSING:skeptic");

    const noPromptMap = makeSyntheticFixtures({ manifestMutate: (m) => { delete m.prompt_files; } });
    expect(offlineVerifyStage0({ corpusPath: noPromptMap.corpusPath, candidateDir: noPromptMap.candDir }).issues).toContain("PROMPT_FILES_MISSING");

    const manifestAlias = makeSyntheticFixtures({ manifestMutate: (m) => { (m.prompt_files as Record<string, string>).skeptic = "candidate-manifest.json"; } });
    expect(offlineVerifyStage0({ corpusPath: manifestAlias.corpusPath, candidateDir: manifestAlias.candDir }).issues).toContain("PROMPT_FILE_CANNOT_BE_MANIFEST:skeptic");

    const extraPromptKey = makeSyntheticFixtures({
      manifestMutate: (m) => {
        const ps = { ...(m.prompt_sha256s as Record<string, string>), extra_helper: "e".repeat(64) };
        m.prompt_sha256s = ps;
        m.revision_sha256 = computeCandidateRevisionSha256({
          candidate_id: m.candidate_id as string, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256,
          prompt_sha256s: ps, roles: m.roles as string[], supported_languages: m.supported_languages as string[],
        });
      },
    });
    expect(offlineVerifyStage0({ corpusPath: extraPromptKey.corpusPath, candidateDir: extraPromptKey.candDir }).issues).toContain("PROMPT_FILE_MAPPING_MISSING:extra_helper");
  });
});

describe("live-execution guards, spend reservation cap, and CLI parsing", () => {
  test("enforces --execute-stage0, maxUsd <= 20.91, zero Waves 1/2, zero VMs, zero GEMINI_API_KEY, zero Astra, and ZDR/Anthropic routing", () => {
    const okRes = validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv() });
    expect(okRes.ok).toBe(true);

    expect(validateLiveExecutionGuards({ executeStage0: false, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv() }).issues).toContain("EXECUTE_STAGE0_FLAG_REQUIRED");
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.92, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv() }).issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 0, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv() }).issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: "calibration_paired", ubicloudVms: 0, env: validEnv() }).issues).toContain("NON_STAGE0_WAVE_FORBIDDEN:calibration_paired");
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 1, env: validEnv() }).issues).toContain("UBICLOUD_VM_FORBIDDEN");
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: { ...validEnv(), [K_GEM]: "present" } }).issues).toContain("FORBIDDEN_ENV_KEY_PRESENT:" + K_GEM);
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: { [K_ANT]: "present" } }).issues).toContain("REQUIRED_ENV_KEY_MISSING:" + K_OR);

    const astraRoute = { ...FRONTIER_MODEL_ROUTES, "opus-5-5": { ...FRONTIER_MODEL_ROUTES["opus-5-5"], pinned_model_id: "gpt-6.3-astra" } };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: astraRoute }).issues).toContain("FORBIDDEN_SUBJECT_MODEL:opus-5-5");

    const noZdr = { ...FRONTIER_MODEL_ROUTES, "neon-zdr": { ...FRONTIER_MODEL_ROUTES["neon-zdr"], zdr: false } };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: noZdr }).issues).toContain("OPENROUTER_ZDR_REQUIRED:neon-zdr");

    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 0.0000005, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv() }).issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");
    const extraSlot = { ...FRONTIER_MODEL_ROUTES, "extra-slot": FRONTIER_MODEL_ROUTES["opus-5-5"] };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: extraSlot }).issues).toContain("UNEXPECTED_MODEL_SLOT:extra-slot");
    const missingSlot = { "opus-5-5": FRONTIER_MODEL_ROUTES["opus-5-5"], "neon-zdr": FRONTIER_MODEL_ROUTES["neon-zdr"] };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: missingSlot }).issues).toContain("MISSING_MODEL_SLOT:particle-1");
    const wrongProv = { ...FRONTIER_MODEL_ROUTES, "neon-zdr": { ...FRONTIER_MODEL_ROUTES["neon-zdr"], pinned_providers: ["google-ai-studio"] } };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: wrongProv }).issues).toContain("PINNED_PROVIDER_MISMATCH:neon-zdr");
    const badMaxTok = { ...FRONTIER_MODEL_ROUTES, "neon-zdr": { ...FRONTIER_MODEL_ROUTES["neon-zdr"], max_output_tokens: 65536 } };
    expect(validateLiveExecutionGuards({ executeStage0: true, maxUsd: 20.91, wave: STAGE0_WAVE_ID, ubicloudVms: 0, env: validEnv(), modelRoutes: badMaxTok }).issues).toContain("MAX_OUTPUT_TOKENS_INVALID:neon-zdr");
  });

  test("fail-closed Stage-0 spend reservation cap accounts for active, settled, and aborted-unknown exposure", () => {
    expect(() => createStage0SpendCapGuard(20.92)).toThrow(RangeError);
    expect(() => createStage0SpendCapGuard(0)).toThrow(RangeError);
    const guard = createStage0SpendCapGuard(20.91);

    expect(guard.reserve("r1", 10.0).ok).toBe(true);
    expect(guard.reserve("r1", 1.0).code).toBe("INVALID_RESERVATION_ID");
    expect(guard.reserve("r2", 11.0).code).toBe("SPEND_CAP_EXCEEDED");
    expect(guard.reserve("r2", 10.91).ok).toBe(true);
    expect(guard.snapshot().active_reserved_usd).toBe(20.91);
    expect(guard.snapshot().remaining_usd).toBe(0);

    // Aborted/unknown settlement retains full worst-case reservation permanently
    expect(guard.settle("r2", null).ok).toBe(true);
    expect(guard.snapshot().aborted_unknown_usd).toBe(10.91);
    expect(guard.reserve("r3", 0.01).code).toBe("SPEND_CAP_EXCEEDED");

    // Normal lower settlement frees only the unused delta
    expect(guard.settle("r1", 4.5).ok).toBe(true);
    expect(guard.snapshot().settled_usd).toBe(4.5);
    expect(guard.snapshot().remaining_usd).toBeCloseTo(5.5, 6);

    // Overspend on settlement trips guard permanently
    expect(guard.reserve("r4", 5.0).ok).toBe(true);
    expect(guard.settle("r4", 6.0).code).toBe("SPEND_CAP_EXCEEDED_ON_SETTLE");
    expect(guard.snapshot().tripped).toBe(true);
    expect(guard.reserve("r5", 0.01).code).toBe("SPEND_CAP_TRIPPED");

    // Exact-cent IEEE-754 boundary precision (e.g. 4.03, 8.05) and tripped remaining_usd === 0
    for (const cents of [403, 805, 1999, 2091]) {
      const amt = cents / 100;
      const gExact = createStage0SpendCapGuard(amt);
      expect(gExact.reserve("e1", amt).ok).toBe(true);
      expect(gExact.settle("e1", amt).ok).toBe(true);
      expect(gExact.snapshot().tripped).toBe(false);
    }
    const gTrip = createStage0SpendCapGuard(10);
    expect(gTrip.reserve("a", 5).ok).toBe(true);
    expect(gTrip.reserve("b", 5).ok).toBe(true);
    expect(gTrip.settle("a", 6).code).toBe("SPEND_CAP_EXCEEDED_ON_SETTLE");
    expect(gTrip.settle("b", 1).ok).toBe(true);
    expect(gTrip.snapshot().tripped).toBe(true);
    expect(gTrip.snapshot().remaining_usd).toBe(0);
  });

  test("CLI parser and --execute-stage0 fail closed with $0 API spend", () => {
    expect(parseDriverArgs([]).ok).toBe(false);
    expect(parseDriverArgs(["--offline-verify", "--dry-run", "--corpus", "a", "--candidate", "b"]).ok).toBe(false);
    expect(parseDriverArgs(["--offline-verify", "--corpus", "a", "--corpus", "b", "--candidate", "c"]).ok).toBe(false);
    expect(parseDriverArgs(["--execute-stage0", "--corpus", "a", "--candidate", "b", "--max-usd", "abc"]).ok).toBe(false);

    const fx = makeSyntheticFixtures();
    const noCap = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir], validEnv());
    expect(noCap.exitCode).toBe(1);
    expect(noCap.payload.issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");

    const subMicro = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--max-usd", "0.0000005"], validEnv());
    expect(subMicro.exitCode).toBe(1);
    expect(subMicro.payload.issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");

    const badDry = runStage0DriverCli(["--dry-run", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--wave", "sealed_confirmation_paired", "--vms", "4", "--max-usd", "500"]);
    expect(badDry.exitCode).toBe(1);
    expect(badDry.payload.issues).toContain("NON_STAGE0_WAVE_FORBIDDEN:sealed_confirmation_paired");
    expect(badDry.payload.issues).toContain("UBICLOUD_VM_FORBIDDEN");
    expect(badDry.payload.issues).toContain("MAX_USD_INVALID_OR_EXCEEDS_CEILING");

    const missingPinAndBudget = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--max-usd", "20.91"], validEnv());
    expect(missingPinAndBudget.exitCode).toBe(1);
    expect(missingPinAndBudget.payload.api_spend_usd).toBe(0);
    expect(missingPinAndBudget.payload.ubicloud_vms).toBe(0);
    expect(missingPinAndBudget.payload.issues).toContain("EXPECTED_REVISION_REQUIRED");
    expect(missingPinAndBudget.payload.issues).toContain("BUDGET_AUTHORITY_REQUIRED");

    const guarded = runStage0DriverCli(["--execute-stage0", "--corpus", fx.corpusPath, "--candidate", fx.candDir, "--expected-revision", fx.revision_sha256, "--max-usd", "20.91", "--budget-db", join(fx.root, "budget.sqlite")], validEnv());
    expect(guarded.exitCode).toBe(1);
    expect(guarded.payload.api_spend_usd).toBe(0);
    expect(guarded.payload.ubicloud_vms).toBe(0);
    expect(guarded.payload.issues).toContain("ASYNC_EXECUTOR_REQUIRED");
  });
});
