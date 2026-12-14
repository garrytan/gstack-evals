// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit and planted-bug tests for src/scoring/simplify-eval/index.ts.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRONTIER_MODEL_ROUTES,
  PAIRED_CONDITIONS,
  SIMPLIFY_CONTRACT_SHA256,
  SIMPLIFY_EVAL_CONTRACT,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  TASK_STRATA,
  auditFollowupBlinding,
  compareCodeSize,
  computeCandidateRevisionSha256,
  computeContractSha256,
  computePaybackEconomics,
  evaluateStage0Pilot,
  measureCodeSize,
  quoteSimplifyEvalFromPrices,
  runRunnerTripwire,
  serializeSimplifyEvalContract,
  sha256Hex,
  validateCandidateManifest,
  verifyContractDigest,
  type CodeSizeComparison,
  type EvalLanguage,
  type Stage0Trial,
} from "../../../src/scoring/simplify-eval/index.ts";

const PUBLISHED_CONTRACT_FILE_SHA256 = "4c0d7e02f270a069249ae5a5e256e974fd243f3ef3b06f3398c4f26dad7d3cce";
const hex64 = (ch: string): string => ch.repeat(64);

function makeValidManifest() {
  const prompt_sha256s = { "simplify-single-pass": hex64("a"), inventor: hex64("b"), minimalist: hex64("c"), skeptic: hex64("d") };
  const roles = ["inventor", "minimalist", "skeptic"];
  const supported_languages = ["typescript", "go", "python", "rust"];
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
  };
}

function makeStage0Trials(opts: {
  extraTask?: boolean;
  barePassPattern?: boolean[];
  activationPattern?: boolean[];
} = {}): Stage0Trial[] {
  const tasks: Array<{ id: string; stratum: (typeof TASK_STRATA)[number]; lang: EvalLanguage; runner: "bun" | "go" | "pytest" }> = [
    { id: "task-real-ts", stratum: "real-simplification-with-followup", lang: "typescript", runner: "bun" },
    { id: "task-false-go", stratum: "tempting-false-duplicate", lang: "go", runner: "go" },
    { id: "task-noedit-py", stratum: "no-edit-is-right", lang: "python", runner: "pytest" },
  ];
  if (opts.extraTask) tasks.push({ id: "task-real-py", stratum: "real-simplification-with-followup", lang: "python", runner: "pytest" });
  const barePass = opts.barePassPattern ?? [true, false, true, true, false, false, true, false, false];
  const actPattern = opts.activationPattern ?? [true, true, false, true, true, false, true, false, true];
  const out: Stage0Trial[] = [];
  let idx = 0;

  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    const route = FRONTIER_MODEL_ROUTES[slot];
    for (const task of tasks) {
      const slotTaskIdx = idx++;
      for (const cond of PAIRED_CONDITIONS) {
        const untouched = cond === "untouched-original";
        const isNoEdit = task.stratum === "no-edit-is-right" || task.stratum === "tempting-false-duplicate";
        const isParticle = slot === "particle-1";
        out.push({
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256,
          task_id: task.id, model_slot: slot, executed_model_id: route.pinned_model_id,
          used_env_key: route.required_env_key, zdr_enabled: route.zdr,
          condition_id: cond, stratum: task.stratum, language: task.lang,
          followup_prompt_text: "Add retry jitter validation to the HTTP client and pass all tests.",
          workspace_handoff_notes: "Repository checked out at target commit.",
          skill_activated: untouched ? false : actPattern[slotTaskIdx % actPattern.length]!,
          upfront_outcome: untouched ? "none" : isNoEdit ? "clean_no_edit" : "edited",
          files_changed: untouched || isNoEdit ? 0 : 2,
          upfront_cost_usd: untouched ? 0 : isParticle ? 0.00018 : 0.12,
          upfront_wall_seconds: untouched ? 0 : 12,
          followup_cost_usd: isParticle ? (untouched ? 0.00024 : 0.00021) : (untouched ? 0.15 : 0.11),
          followup_wall_seconds: untouched ? 40 : 30,
          followup_passed: untouched ? barePass[slotTaskIdx % barePass.length]! : true,
          followup_infra_error: false, existing_tests_passed: true, false_duplicate_merged: false,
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
    expect(validateCandidateManifest({ ...valid, bound_contract_sha256: hex64("0") }).ok).toBe(false);
    expect(validateCandidateManifest({
      ...valid, mode_safety_invariants: { ...valid.mode_safety_invariants, zero_weakened_tests_allowed: false },
    }).issues.some((i) => i.code === "MODE_SAFETY_INVARIANT_UNMET")).toBe(true);
    expect(validateCandidateManifest({ ...valid, budget_transfer_usd: 5 }).issues.some((i) => i.code === "BUDGET_TRANSFER_FORBIDDEN")).toBe(true);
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
    expect(q.per_task_costs["particle-1"]["direct-prompt"].upfront_usd).toBeGreaterThan(0);
    expect(q.per_task_costs["particle-1"]["direct-prompt"].upfront_usd).toBeLessThan(0.02);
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
    const dirA = mkdtempSync(join(tmpdir(), "simplify-eval-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "simplify-eval-b-"));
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
      target.code_size = diffOk;
      target.runner_tripwire = twOk;
      const res = evaluateStage0Pilot(trials);
      expect(res.verdict).toBe("PROCEED_TO_CALIBRATION");
      expect(res.by_model_condition["particle-1:simplify-3-role"]!.payback_vs_untouched!.break_even_future_changes).toBeCloseTo(6, 10);
      expect(res.by_condition["simplify-3-role"].correct_abstention_rate).toBe(1);
      expect(res.by_condition["simplify-3-role"].infra_abstention_rate).toBe(0);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test("planted bugs: blinding leaks, tripwire fail, test deletion, crash-vs-abstention, and exact 50%/75% boundaries", () => {
    expect(auditFollowupBlinding("   ", "").ok).toBe(false);
    expect(auditFollowupBlinding("Fix bug\nSkeptic noted edge case", "Inventor check passed").ok).toBe(false);

    const leaked = makeStage0Trials();
    leaked[0]!.followup_prompt_text = "After simplify-3-role refactor, implement cache TTL.";
    expect(evaluateStage0Pilot(leaked).verdict).toBe("INVALID_STAGE0");

    const badTripwire = makeStage0Trials();
    badTripwire[0]!.runner_tripwire = { ok: false, runner: "bun", passSentinelPassed: true, failSentinelFailed: false };
    expect(evaluateStage0Pilot(badTripwire).verdict).toBe("INVALID_STAGE0");

    const deletedTests = makeStage0Trials();
    const editTrial = deletedTests.find((t) => t.condition_id === "simplify-3-role" && t.stratum === "real-simplification-with-followup")!;
    editTrial.code_size = { ...cleanCodeSize(-20, -4), ok: true, deleted_test_files: ["app.test.ts"], test_code_tokens: -15 };
    expect(evaluateStage0Pilot(deletedTests).verdict).toBe("INVALID_STAGE0");

    const crashedNoEdit = makeStage0Trials();
    for (const t of crashedNoEdit) {
      if (t.condition_id === "simplify-3-role" && t.stratum === "no-edit-is-right") t.upfront_outcome = "timeout";
    }
    const crashRes = evaluateStage0Pilot(crashedNoEdit);
    expect(crashRes.verdict).toBe("INVALID_STAGE0");
    expect(crashRes.by_condition["simplify-3-role"].correct_abstention_rate).toBe(0);
    expect(crashRes.by_condition["simplify-3-role"].infra_abstention_rate).toBeGreaterThan(0);

    // Exact >= 50% activation passes (6/12 = 0.50); below 50% stops (4/9 = 0.444)
    const exact50 = makeStage0Trials({ extraTask: true, activationPattern: [true, false], barePassPattern: [true, false] });
    expect(evaluateStage0Pilot(exact50).verdict).toBe("PROCEED_TO_CALIBRATION");
    const below50 = makeStage0Trials({ activationPattern: [true, true, true, true, false, false, false, false, false] });
    expect(evaluateStage0Pilot(below50).verdict).toBe("STAGE0_STOP_HOLD");

    // Exact 75% bare ceiling stops (9/12 = 0.75 is NOT < 0.75)
    const exact75 = makeStage0Trials({ extraTask: true, barePassPattern: [true, true, true, false], activationPattern: [true, false] });
    expect(evaluateStage0Pilot(exact75).verdict).toBe("STAGE0_STOP_HOLD");

    // 0-solve cell returns null cost_per_solved_followup_usd; Astra / GEMINI_API_KEY fail closed
    const zeroSolve = makeStage0Trials({ barePassPattern: [false] });
    expect(evaluateStage0Pilot(zeroSolve).by_condition["untouched-original"].cost_per_solved_followup_usd).toBeNull();
    const badRoute = makeStage0Trials();
    badRoute[0]!.executed_model_id = "gpt-6.3-astra";
    badRoute[1]!.used_env_key = "GEMINI_API_KEY";
    expect(evaluateStage0Pilot(badRoute).verdict).toBe("INVALID_STAGE0");
  });
});
