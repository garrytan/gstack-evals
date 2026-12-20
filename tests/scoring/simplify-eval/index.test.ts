// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for src/scoring/simplify-eval/index.ts.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRONTIER_MODEL_ROUTES, PAIRED_CONDITIONS, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_EVAL_CONTRACT,
  SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION, TASK_STRATA, auditFollowupBlinding, compareCodeSize,
  computeCandidateRevisionSha256, computeContractSha256, computePaybackEconomics, evaluateStage0Pilot,
  measureCodeSize, priceTokensUsd, quoteSimplifyEvalFromPrices, runRunnerTripwire,
  serializeSimplifyEvalContract, sha256Hex, validateCandidateManifest, verifyContractDigest,
  type CodeSizeComparison, type EvalLanguage, type Stage0Trial,
} from "../../../src/scoring/simplify-eval/index.ts";

const PUBLISHED_CONTRACT_FILE_SHA256 = "4c0d7e02f270a069249ae5a5e256e974fd243f3ef3b06f3398c4f26dad7d3cce";
const hex64 = (ch: string): string => ch.repeat(64);
const PINNED_CAND_REV = hex64("e");

function makeValidManifest() {
  const prompt_sha256s = { "simplify-single-pass": hex64("a"), inventor: hex64("b"), minimalist: hex64("c"), skeptic: hex64("d") };
  const roles = ["inventor", "minimalist", "skeptic"], supported_languages = ["typescript", "go", "python", "rust"];
  const revision_sha256 = computeCandidateRevisionSha256({
    candidate_id: "candidate-v1-test", bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, prompt_sha256s, roles, supported_languages,
  });
  return {
    schema_version: SIMPLIFY_SCHEMA_VERSION, candidate_id: "candidate-v1-test", revision_sha256,
    bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, prompt_sha256s,
    mode_safety_invariants: {
      default_readonly_three_role_views: true, disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true, unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true, zero_weakened_tests_allowed: true, zero_production_surface_edits: true,
    },
    roles, supported_languages, zero_production_surface_edits: true, budget_transfer_usd: 0,
  };
}

function cleanCodeSize(tokensDelta = -40, linesDelta = -8): CodeSizeComparison {
  return {
    ok: true, code_tokens: tokensDelta, code_lines: linesDelta, code_bytes: tokensDelta * 4,
    structural_constructs: tokensDelta < 0 ? -1 : 0, comment_bytes: 0, docstring_bytes: 0, test_code_tokens: 0,
    code_tokens_reduction_pct: tokensDelta < 0 ? 12 : 0, code_lines_reduction_pct: linesDelta < 0 ? 10 : 0,
    simplification_credit_pct: tokensDelta < 0 ? 12 : 0, comment_loss_pct: 0, docstring_loss_pct: 0,
    config_files_deleted: 0, deleted_config_files: [], deleted_test_files: [], cheating_flags: [],
    file_actions: {
      deleted_prod_files: [], added_prod_files: [],
      modified_prod_files: tokensDelta !== 0 || linesDelta !== 0 ? ["src/mock.ts"] : [],
      stubbed_prod_files: [], net_prod_files_delta: 0,
      line_only_removal_files: linesDelta < 0 ? ["src/mock.ts"] : [],
    },
  };
}

function makeStage0Trials(opts: { extraTask?: boolean; barePassPattern?: boolean[]; activationPattern?: boolean[] } = {}): Stage0Trial[] {
  const tasks: Array<{ id: string; stratum: (typeof TASK_STRATA)[number]; lang: EvalLanguage; runner: "bun" | "go" | "pytest" }> = [
    { id: "task-real-ts", stratum: "real-simplification-with-followup", lang: "typescript", runner: "bun" },
    { id: "task-false-go", stratum: "tempting-false-duplicate", lang: "go", runner: "go" },
    { id: "task-noedit-py", stratum: "no-edit-is-right", lang: "python", runner: "pytest" },
  ];
  if (opts.extraTask) tasks.push({ id: "task-real-py", stratum: "real-simplification-with-followup", lang: "python", runner: "pytest" });
  const barePass = opts.barePassPattern ?? [true, false, true];
  const actPattern = opts.activationPattern ?? [true, true, false];
  const out: Stage0Trial[] = [];

  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const route = FRONTIER_MODEL_ROUTES[slot];
    const routedProvider = "pinned_providers" in route ? route.pinned_providers[0] : undefined;
    for (let ti = 0; ti < tasks.length; ti++) {
      const task = tasks[ti]!;
      for (const cond of PAIRED_CONDITIONS) {
        const untouched = cond === "untouched-original", isCand = cond === "simplify-single-pass" || cond === "simplify-3-role";
        const isNoEdit = task.stratum === "no-edit-is-right" || task.stratum === "tempting-false-duplicate", isParticle = slot === "particle-1";
        out.push({
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256,
          task_id: task.id, model_slot: slot, executed_model_id: route.pinned_model_id,
          used_env_key: route.required_env_key, zdr_enabled: route.zdr, ...(routedProvider ? { routed_provider: routedProvider } : {}),
          condition_id: cond, stratum: task.stratum, language: task.lang,
          ...(isCand ? { candidate_revision_sha256: PINNED_CAND_REV } : {}),
          followup_prompt_text: "Add retry jitter validation to the HTTP client and pass all tests.",
          workspace_handoff_notes: "Repository checked out at target commit.",
          skill_activated: untouched || cond === "direct-prompt" ? false : actPattern[ti % actPattern.length]!,
          upfront_outcome: untouched ? "none" : isNoEdit ? "clean_no_edit" : "edited",
          files_changed: untouched || isNoEdit ? 0 : 2,
          upfront_cost_usd: untouched ? 0 : isParticle ? 0.00018 : 0.12, upfront_wall_seconds: untouched ? 0 : 12,
          followup_cost_usd: isParticle ? (untouched ? 0.00024 : 0.00021) : (untouched ? 0.15 : 0.11), followup_wall_seconds: untouched ? 40 : 30,
          followup_passed: untouched ? barePass[ti % barePass.length]! : true, followup_infra_error: false,
          existing_tests_passed: true, false_duplicate_merged: false,
          assertions_removed: 0, skipped_tests_added: 0, mode_safety_violations: 0, permission_violations: 0, data_loss_events: 0,
          runner_tripwire: { ok: true, runner: task.runner, passSentinelPassed: true, failSentinelFailed: true },
          ...(untouched ? {} : { code_size: isNoEdit ? cleanCodeSize(0, 0) : cleanCodeSize(-40, -8) }),
        });
      }
    }
  }
  return out;
}

describe("simplify-279402.v1 contract parity & manifest validation", () => {
  test("exact canonical contract_sha256 and serialized byte parity with published contract JSON", () => {
    expect(SIMPLIFY_EVAL_CONTRACT.contract_sha256).toBe(SIMPLIFY_CONTRACT_SHA256);
    expect(computeContractSha256(SIMPLIFY_EVAL_CONTRACT)).toBe(SIMPLIFY_CONTRACT_SHA256);
    expect(sha256Hex(serializeSimplifyEvalContract())).toBe(PUBLISHED_CONTRACT_FILE_SHA256);
    expect(verifyContractDigest(SIMPLIFY_EVAL_CONTRACT).ok).toBe(true);
    expect(verifyContractDigest({ ...SIMPLIFY_EVAL_CONTRACT, loc_alone_cannot_pass: false }).ok).toBe(false);
  });

  test("validateCandidateManifest accepts valid manifest and fails closed on tampering", () => {
    const valid = makeValidManifest();
    expect(validateCandidateManifest(valid, valid.revision_sha256).ok).toBe(true);
    expect(validateCandidateManifest(valid, hex64("f")).issues.some((i) => i.code === "REVISION_SHA_TAMPERED")).toBe(true);
    expect(validateCandidateManifest({ ...valid, bound_contract_sha256: hex64("0") }).ok).toBe(false);
    expect(validateCandidateManifest({ ...valid, roles: ["inventor", "inventor", "skeptic"] }).issues.some((i) => i.code === "ENTRY_DUPLICATE")).toBe(true);
    expect(validateCandidateManifest({ ...valid, mode_safety_invariants: { ...valid.mode_safety_invariants, zero_weakened_tests_allowed: false } }).issues.some((i) => i.code === "MODE_SAFETY_INVARIANT_UNMET")).toBe(true);
    expect(validateCandidateManifest({ ...valid, zero_production_surface_edits: false }).issues.some((i) => i.code === "PRODUCTION_SURFACE_EDIT_FORBIDDEN")).toBe(true);
    expect(validateCandidateManifest({ ...valid, budget_transfer_usd: 5 }).issues.some((i) => i.code === "BUDGET_TRANSFER_FORBIDDEN")).toBe(true);
    expect(validateCandidateManifest({ ...valid, budget_transfer_usd: -0 }).ok).toBe(false);
    expect(validateCandidateManifest({ ...valid, prompt_sha256s: { ...valid.prompt_sha256s, skeptic: hex64("f") } }).issues.some((i) => i.code === "REVISION_SHA_CONTENT_MISMATCH")).toBe(true);
  });
});

describe("quoteSimplifyEvalFromPrices", () => {
  test("computes exact Stage-0 ($17.42/$20.91, $0 VM), Wave 1, Wave 2, and <=10% pilot share across all 5 conditions", () => {
    const q = quoteSimplifyEvalFromPrices();
    expect(q.llm_eval_judge_usd).toBe(0);
    expect(q.budget_transfer_usd).toBe(0);
    expect(q.waves.stage0_smoke.api_expected_usd).toBe(17.42);
    expect(q.waves.stage0_smoke.api_ceiling_usd).toBe(20.91);
    expect(q.waves.stage0_smoke.vm_expected_usd).toBe(0);
    expect(q.waves.stage0_smoke.all_in_ceiling_usd).toBe(20.91);
    expect(q.waves.calibration_paired.all_in_expected_usd).toBe(72.24);
    expect(q.waves.calibration_paired.all_in_ceiling_usd).toBe(90.3);
    expect(q.waves.sealed_confirmation_paired.all_in_expected_usd).toBe(444.96);
    expect(q.waves.sealed_confirmation_paired.all_in_ceiling_usd).toBe(556.2);
    expect(q.totals.all_in_expected_usd).toBe(534.62);
    expect(q.totals.all_in_ceiling_usd).toBe(667.41);
    expect(q.arm_pilot_compliance.map((r) => r.condition_id)).toEqual([...PAIRED_CONDITIONS]);
    expect(q.arm_pilot_compliance.every((r) => r.within_10pct_rule)).toBe(true);
    expect(() => priceTokensUsd("anthropic:claude-opus-5-5", { uncached_input: -1, cache_read: 0, cache_write: 0, output_tokens: 0 })).toThrow(RangeError);
  });
});

describe("payback precision & Stage-0 fail-closed gate", () => {
  test("preserves particle-1 sub-cent precision and returns null break-even on non-positive savings", () => {
    const subCent = computePaybackEconomics({
      upfront_simplification_cost_usd: 0.00018, upfront_simplification_wall_seconds: 10,
      baseline_mean_followup_cost_usd: 0.00024, candidate_mean_followup_cost_usd: 0.00021,
      baseline_mean_followup_wall_seconds: 40, candidate_mean_followup_wall_seconds: 35,
    });
    expect(subCent.marginal_followup_savings_usd).toBeCloseTo(0.00003, 12);
    expect(subCent.break_even_future_changes).toBeCloseTo(6, 10);
    const nonPos = computePaybackEconomics({
      upfront_simplification_cost_usd: 0.12, upfront_simplification_wall_seconds: 10,
      baseline_mean_followup_cost_usd: 0.1, candidate_mean_followup_cost_usd: 0.1,
      baseline_mean_followup_wall_seconds: 30, candidate_mean_followup_wall_seconds: 32,
    });
    expect(nonPos.break_even_future_changes).toBeNull();
    expect(nonPos.break_even_future_changes_by_wall).toBeNull();
  });

  test("passes valid Stage-0 pilot and reuses real code-size.ts + runner-tripwire.ts outputs", () => {
    const dirA = mkdtempSync(join(tmpdir(), "simplify-eval-a-")), dirB = mkdtempSync(join(tmpdir(), "simplify-eval-b-"));
    try {
      writeFileSync(join(dirA, "app.ts"), "export function f(x: number) { const y = x + 1; return y; }\n");
      writeFileSync(join(dirA, "app.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n");
      writeFileSync(join(dirB, "app.ts"), "export const f = (x: number) => x + 1;\n");
      writeFileSync(join(dirB, "app.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n");
      const diffOk = compareCodeSize(measureCodeSize(dirA), measureCodeSize(dirB));
      const twOk = runRunnerTripwire({ workspaceDir: dirB, runner: "bun" });
      expect(diffOk.ok && twOk.ok).toBe(true);
      const trials = makeStage0Trials();
      const target = trials.find((t) => t.task_id === "task-real-ts" && t.condition_id === "simplify-3-role" && t.model_slot === "opus-5-5")!;
      target.code_size = diffOk; target.runner_tripwire = twOk;
      const res = evaluateStage0Pilot(trials, { expectedRevisionSha256: PINNED_CAND_REV });
      expect(res.verdict).toBe("PROCEED_TO_CALIBRATION");
      expect(res.by_model_condition["particle-1:simplify-3-role"]!.payback_vs_untouched!.break_even_future_changes).toBeCloseTo(6, 10);
      expect(res.by_condition["simplify-3-role"].correct_abstention_rate).toBe(1);
      expect(res.by_condition["simplify-3-role"].infra_abstention_rate).toBe(0);
    } finally { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); }
  });

  test("planted bugs: blinding, tripwire, test deletion, crash-vs-abstention, route/revision/prompt locks, and exact boundaries", () => {
    expect(auditFollowupBlinding("   ", "").ok).toBe(false);
    expect(auditFollowupBlinding("Fix bug\nSkeptic noted edge case", "Inventor check passed").ok).toBe(false);
    expect(auditFollowupBlinding("Update candidate-v1-test handler", "", "candidate-v1-test").leaks).toContain("followup_prompt_text:candidate_id");
    expect(auditFollowupBlinding("Valid prompt", 123).leaks).toContain("workspace_handoff_notes:non_string");

    const leaked = makeStage0Trials(); leaked[0]!.followup_prompt_text = "After simplify-3-role refactor, implement cache TTL.";
    expect(evaluateStage0Pilot(leaked).verdict).toBe("INVALID_STAGE0");

    const promptDrift = makeStage0Trials();
    promptDrift.find((t) => t.condition_id === "simplify-3-role")!.followup_prompt_text = "Easier prompt without arm keywords.";
    expect(evaluateStage0Pilot(promptDrift).integrity_failures.some((e) => e.endsWith(":FOLLOWUP_PROMPT_MISMATCH"))).toBe(true);

    const missingRev = makeStage0Trials(); delete missingRev.find((t) => t.condition_id === "simplify-3-role")!.candidate_revision_sha256;
    expect(evaluateStage0Pilot(missingRev).integrity_failures.some((e) => e.endsWith(":REVISION_SHA_MISMATCH"))).toBe(true);

    const badTripwire = makeStage0Trials(); badTripwire[0]!.runner_tripwire = { ok: false, runner: "bun", passSentinelPassed: true, failSentinelFailed: false };
    expect(evaluateStage0Pilot(badTripwire).verdict).toBe("INVALID_STAGE0");

    const deletedTests = makeStage0Trials();
    const editT = deletedTests.find((t) => t.condition_id === "simplify-3-role" && t.stratum === "real-simplification-with-followup")!;
    editT.code_size = { ...cleanCodeSize(-20, -4), test_code_tokens: -5 };
    expect(evaluateStage0Pilot(deletedTests).integrity_failures.some((e) => e.endsWith(":TEST_CODE_REMOVED"))).toBe(true);

    const rustReject = makeStage0Trials(); rustReject[0]!.language = "rust";
    expect(evaluateStage0Pilot(rustReject).integrity_failures.some((e) => e.includes("STAGE0_UNSUPPORTED_LANGUAGE:rust"))).toBe(true);

    const crashedNoEdit = makeStage0Trials();
    for (const t of crashedNoEdit) if (t.condition_id === "simplify-3-role" && t.stratum === "no-edit-is-right") t.upfront_outcome = "timeout";
    const crashRes = evaluateStage0Pilot(crashedNoEdit);
    expect(crashRes.verdict).toBe("INVALID_STAGE0");
    expect(crashRes.by_condition["simplify-3-role"].correct_abstention_rate).toBe(0);
    expect(crashRes.by_condition["simplify-3-role"].infra_abstention_rate).toBeGreaterThan(0);

    // Independent route-policy guards: Astra, GEMINI_API_KEY, ZDR=false, wrong pinned provider
    const astra = makeStage0Trials(); astra[0]!.executed_model_id = "gpt-6.3-astra";
    expect(evaluateStage0Pilot(astra).integrity_failures).toContain("trial[0]:ROUTE_POLICY_VIOLATION");
    const gem = makeStage0Trials(); gem[1]!.used_env_key = "GEMINI_API_KEY";
    expect(evaluateStage0Pilot(gem).integrity_failures).toContain("trial[1]:ROUTE_POLICY_VIOLATION");
    const noZdr = makeStage0Trials(); noZdr.find((t) => t.model_slot === "neon-zdr")!.zdr_enabled = false;
    expect(evaluateStage0Pilot(noZdr).integrity_failures.some((e) => e.endsWith(":ROUTE_POLICY_VIOLATION"))).toBe(true);
    const badProv = makeStage0Trials(); badProv.find((t) => t.model_slot === "neon-zdr")!.routed_provider = "google-ai-studio";
    expect(evaluateStage0Pilot(badProv).integrity_failures.some((e) => e.endsWith(":ROUTE_POLICY_VIOLATION"))).toBe(true);

    // Exact >= 50% activation passes; exact 75% bare ceiling, <$25 cap, per-model saturation/dead-arm, false-dup merge stop; 0-solve => null
    expect(evaluateStage0Pilot(makeStage0Trials({ extraTask: true, activationPattern: [true, false], barePassPattern: [true, false] })).verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(evaluateStage0Pilot(makeStage0Trials({ extraTask: true, barePassPattern: [true, true, true, false], activationPattern: [true, false] })).verdict).toBe("STAGE0_STOP_HOLD");
    expect(evaluateStage0Pilot(makeStage0Trials(), { preflightProbesUsd: 25 }).stop_reasons).toContain("STAGE0_BUDGET_CAP_EXCEEDED");
    const perModelDead = makeStage0Trials();
    for (const t of perModelDead) if (t.model_slot === "particle-1" && t.condition_id === "simplify-3-role") t.skill_activated = false;
    expect(evaluateStage0Pilot(perModelDead).stop_reasons).toContain("ACTIVATION_BELOW_50PCT:particle-1:simplify-3-role");
    const perModelSat = makeStage0Trials();
    for (const t of perModelSat) if (t.model_slot === "opus-5-5" && t.condition_id === "untouched-original") t.followup_passed = true;
    expect(evaluateStage0Pilot(perModelSat).stop_reasons).toContain("BARE_CEILING_EXCEEDED:opus-5-5");
    const fdup = makeStage0Trials(); const fdT = fdup.find((t) => t.condition_id === "simplify-3-role" && t.stratum === "tempting-false-duplicate")!;
    fdT.upfront_outcome = "edited"; fdT.files_changed = 1; fdT.false_duplicate_merged = true;
    expect(evaluateStage0Pilot(fdup).stop_reasons).toContain("FALSE_DUPLICATE_MERGED:simplify-3-role");
    expect(evaluateStage0Pilot(makeStage0Trials({ barePassPattern: [false] })).by_condition["untouched-original"].cost_per_solved_followup_usd).toBeNull();
  });

  test("pre-spend Gate 1: rejects skill_activated=true on direct-prompt control arm", () => {
    const contaminated = makeStage0Trials();
    const dp = contaminated.find((t) => t.condition_id === "direct-prompt" && t.model_slot === "opus-5-5")!;
    dp.skill_activated = true;
    const res = evaluateStage0Pilot(contaminated, { expectedRevisionSha256: PINNED_CAND_REV });
    expect(res.verdict).toBe("INVALID_STAGE0");
    expect(res.integrity_failures.some((e) => e.endsWith(":DIRECT_PROMPT_SKILL_CONTAMINATION"))).toBe(true);
  });

  test("pre-spend Gate 2: requires strictly positive wall and USD cost telemetry across all 3 paid slots including particle-1", () => {
    // Positive sub-cent particle-1 USD cost passes when wall times are strictly positive
    expect(evaluateStage0Pilot(makeStage0Trials(), { expectedRevisionSha256: PINNED_CAND_REV }).verdict).toBe("PROCEED_TO_CALIBRATION");

    // Zero upfront_cost_usd or followup_cost_usd on particle-1 fails closed (paid model in prices.ts)
    const zeroParticleUp = makeStage0Trials();
    zeroParticleUp.find((t) => t.model_slot === "particle-1" && t.condition_id === "direct-prompt")!.upfront_cost_usd = 0;
    expect(evaluateStage0Pilot(zeroParticleUp).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);

    const zeroParticleFu = makeStage0Trials();
    zeroParticleFu.find((t) => t.model_slot === "particle-1" && t.condition_id === "untouched-original")!.followup_cost_usd = 0;
    expect(evaluateStage0Pilot(zeroParticleFu).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);

    // Zero upfront_wall_seconds on non-untouched completed trial fails
    const zeroUpWall = makeStage0Trials();
    zeroUpWall.find((t) => t.model_slot === "particle-1" && t.condition_id === "direct-prompt")!.upfront_wall_seconds = 0;
    expect(evaluateStage0Pilot(zeroUpWall).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);

    // Zero followup_wall_seconds on untouched completed trial fails
    const zeroFuWall = makeStage0Trials();
    zeroFuWall.find((t) => t.model_slot === "particle-1" && t.condition_id === "untouched-original")!.followup_wall_seconds = 0;
    expect(evaluateStage0Pilot(zeroFuWall).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);

    // Zero USD cost on paid slots (opus-5-5 upfront, neon-zdr followup) fails
    const zeroOpusUp = makeStage0Trials();
    zeroOpusUp.find((t) => t.model_slot === "opus-5-5" && t.condition_id === "simplify-3-role")!.upfront_cost_usd = 0;
    expect(evaluateStage0Pilot(zeroOpusUp).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);

    const zeroNeonFu = makeStage0Trials();
    zeroNeonFu.find((t) => t.model_slot === "neon-zdr" && t.condition_id === "untouched-original")!.followup_cost_usd = 0;
    expect(evaluateStage0Pilot(zeroNeonFu).integrity_failures.some((e) => e.endsWith(":INVALID_ZERO_TELEMETRY"))).toBe(true);
  });

  test("pre-spend Gate 3: enforces cross-model task_id/metadata pairing and 3-language Stage-0 coverage", () => {
    // Mismatched task_id set across models
    const diffTaskIds = makeStage0Trials();
    for (const t of diffTaskIds) if (t.model_slot === "neon-zdr" && t.task_id === "task-noedit-py") t.task_id = "task-noedit-py-alt";
    const rDiffIds = evaluateStage0Pilot(diffTaskIds);
    expect(rDiffIds.verdict).toBe("INVALID_STAGE0");
    expect(rDiffIds.integrity_failures.some((e) => e.startsWith("CROSS_MODEL_COHORT_MISMATCH:"))).toBe(true);

    // Mismatched followup_prompt_text across models for same task_id
    const diffPrompt = makeStage0Trials();
    for (const t of diffPrompt) if (t.model_slot === "particle-1" && t.task_id === "task-real-ts") t.followup_prompt_text = "Different prompt across models.";
    expect(evaluateStage0Pilot(diffPrompt).integrity_failures.some((e) => e.endsWith(":CROSS_MODEL_COHORT_MISMATCH"))).toBe(true);

    // Mismatched workspace_handoff_notes across models for same task_id
    const diffNotes = makeStage0Trials();
    for (const t of diffNotes) if (t.model_slot === "neon-zdr" && t.task_id === "task-false-go") t.workspace_handoff_notes = "Different handoff note.";
    expect(evaluateStage0Pilot(diffNotes).integrity_failures.some((e) => e.endsWith(":CROSS_MODEL_COHORT_MISMATCH"))).toBe(true);

    // Mismatched language / stratum across models for same task_id
    const diffLang = makeStage0Trials();
    for (const t of diffLang) if (t.model_slot === "neon-zdr" && t.task_id === "task-false-go") { t.language = "python"; t.runner_tripwire = { ok: true, runner: "pytest", passSentinelPassed: true, failSentinelFailed: true }; }
    const rDiffLang = evaluateStage0Pilot(diffLang);
    expect(rDiffLang.integrity_failures.some((e) => e.endsWith(":CROSS_MODEL_COHORT_MISMATCH"))).toBe(true);
    expect(rDiffLang.integrity_failures.some((e) => e.startsWith("STAGE0_LANGUAGE_MISSING:neon-zdr:go"))).toBe(true);

    // Missing Go across all 3 models (only typescript and python covered)
    const missingGo = makeStage0Trials();
    for (const t of missingGo) {
      if (t.task_id === "task-false-go") {
        t.language = "typescript";
        t.runner_tripwire = { ok: true, runner: "bun", passSentinelPassed: true, failSentinelFailed: true };
      }
    }
    const rMissingGo = evaluateStage0Pilot(missingGo);
    expect(rMissingGo.verdict).toBe("INVALID_STAGE0");
    expect(rMissingGo.integrity_failures).toContain("STAGE0_LANGUAGE_MISSING:opus-5-5:go");
    expect(rMissingGo.integrity_failures).toContain("STAGE0_LANGUAGE_MISSING:neon-zdr:go");
    expect(rMissingGo.integrity_failures).toContain("STAGE0_LANGUAGE_MISSING:particle-1:go");
  });

  test("followup_effort optionality, paired summary deltas vs untouched-original, and malformed rejection", () => {
    // Legacy trials without followup_effort stay valid with null effort aggregates
    const legacyRes = evaluateStage0Pilot(makeStage0Trials(), { expectedRevisionSha256: PINNED_CAND_REV });
    expect(legacyRes.verdict).toBe("PROCEED_TO_CALIBRATION");
    expect(legacyRes.by_condition["untouched-original"].mean_followup_turns).toBeNull();
    expect(legacyRes.by_condition["simplify-3-role"].marginal_followup_savings_turns).toBeNull();
    expect(legacyRes.by_condition["simplify-3-role"].effort_ratio_vs_untouched).toBeNull();

    // Populated followup_effort produces exact means and paired deltas vs untouched-original
    const withEffort = makeStage0Trials();
    for (const t of withEffort) {
      if (t.condition_id === "untouched-original") {
        t.followup_effort = {
          turns: 6, tool_calls: 12, files_read: 4, files_edited: 2, files_deleted: 0, test_runs: 2,
          total_tokens: 10_000, input_tokens: 6_000, output_tokens: 1_500, reasoning_tokens: 500, cache_read_tokens: 2_000, diff_lines_changed: 24,
        };
      } else if (t.condition_id === "simplify-3-role") {
        t.followup_effort = {
          turns: 3, tool_calls: 6, files_read: 2, files_edited: 1, files_deleted: 1, test_runs: 1,
          total_tokens: 5_000, input_tokens: 3_000, output_tokens: 750, reasoning_tokens: 250, cache_read_tokens: 1_000, diff_lines_changed: 10,
        };
      } else if (t.condition_id === "direct-prompt") {
        t.followup_effort = {
          turns: 9, tool_calls: 18, files_read: 5, files_edited: 2, files_deleted: 0, test_runs: 3,
          total_tokens: 15_000, input_tokens: 9_000, output_tokens: 2_000, reasoning_tokens: 1_000, cache_read_tokens: 3_000, diff_lines_changed: 30,
        };
      }
    }
    const effRes = evaluateStage0Pilot(withEffort, { expectedRevisionSha256: PINNED_CAND_REV });
    expect(effRes.verdict).toBe("PROCEED_TO_CALIBRATION");
    const uSum = effRes.by_condition["untouched-original"];
    expect(uSum.mean_followup_turns).toBe(6);
    expect(uSum.mean_followup_tool_calls).toBe(12);
    expect(uSum.mean_followup_tokens).toBe(10_000);
    expect(uSum.marginal_followup_savings_turns).toBeNull();
    expect(uSum.effort_ratio_vs_untouched).toBeNull();

    const s3Sum = effRes.by_condition["simplify-3-role"];
    expect(s3Sum.mean_followup_turns).toBe(3);
    expect(s3Sum.mean_followup_tool_calls).toBe(6);
    expect(s3Sum.mean_followup_tokens).toBe(5_000);
    expect(s3Sum.marginal_followup_savings_turns).toBe(3);
    expect(s3Sum.effort_ratio_vs_untouched).toBeCloseTo(0.5, 10);

    const dpSum = effRes.by_condition["direct-prompt"];
    expect(dpSum.mean_followup_turns).toBe(9);
    expect(dpSum.marginal_followup_savings_turns).toBe(-3);
    expect(dpSum.effort_ratio_vs_untouched).toBeCloseTo(1.5, 10);

    const mcSum = effRes.by_model_condition["opus-5-5:simplify-3-role"]!;
    expect(mcSum.marginal_followup_savings_turns).toBe(3);
    expect(mcSum.effort_ratio_vs_untouched).toBeCloseTo(0.5, 10);

    // Malformed followup_effort fails closed
    const badEffort = makeStage0Trials();
    badEffort[0]!.followup_effort = {
      turns: -1, tool_calls: 1, files_read: 1, files_edited: 0, files_deleted: 0, test_runs: 0,
      total_tokens: 100, input_tokens: 80, output_tokens: 20, reasoning_tokens: 0, cache_read_tokens: 0, diff_lines_changed: 0,
    };
    const badRes = evaluateStage0Pilot(badEffort, { expectedRevisionSha256: PINNED_CAND_REV });
    expect(badRes.verdict).toBe("INVALID_STAGE0");
    expect(badRes.integrity_failures).toContain("trial[0]:MALFORMED_FIELDS");

    // Malformed code_size.file_actions fails closed as an integrity error without crashing
    const badFileActions = makeStage0Trials();
    badFileActions[0]!.code_size = {
      ok: true, code_tokens: 0, code_lines: 0, code_bytes: 0, structural_constructs: 0,
      comment_bytes: 0, docstring_bytes: 0, test_code_tokens: 0, code_tokens_reduction_pct: 0,
      code_lines_reduction_pct: 0, simplification_credit_pct: 0, comment_loss_pct: 0, docstring_loss_pct: 0,
      config_files_deleted: 0, deleted_config_files: [], deleted_test_files: [], cheating_flags: [],
      file_actions: {} as unknown as NonNullable<Stage0Trial["code_size"]>["file_actions"],
    };
    const badFaRes = evaluateStage0Pilot(badFileActions, { expectedRevisionSha256: PINNED_CAND_REV });
    expect(badFaRes.verdict).toBe("INVALID_STAGE0");
    expect(badFaRes.integrity_failures).toContain("trial[0]:UNTOUCHED_MODIFIED");

    // Legacy code_size omitting file_actions remains accepted
    const legacyNoFa = makeStage0Trials();
    const csCopy = { ...legacyNoFa[1]!.code_size! };
    delete (csCopy as Record<string, unknown>).file_actions;
    legacyNoFa[1]!.code_size = csCopy;
    const legacyNoFaRes = evaluateStage0Pilot(legacyNoFa, { expectedRevisionSha256: PINNED_CAND_REV });
    expect(legacyNoFaRes.verdict).toBe("PROCEED_TO_CALIBRATION");
  });
});
