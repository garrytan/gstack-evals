// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for Rust companion lexer/inline-test separation, net complexity, payback economics,
// positive vs infra abstention, and full 3-model promotion/interaction gates.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeRustSource,
  classifySimplification,
  compareRepositoryCodeSize,
  computeCandidateRevisionSha256,
  computeNetComplexity,
  computePaybackEconomics,
  evaluateFullStudy,
  evaluateModelStudy,
  FRONTIER_MODEL_ROUTES,
  PAIRED_CONDITIONS,
  scoreTrial,
  sha256Hex,
  SIMPLIFY_EVAL_CONTRACT_SHA256,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  splitRustInlineTests,
  summarizeConditionCell,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  THREE_ROLE_VIEWS,
  verifyWorkspaceRunnerIntegrity,
  type SimplifyModelSlot,
  type SimplifyTrialRecord,
} from "../../../src/scoring/simplify-eval/index.ts";

const PATCH_SHA = sha256Hex("patch-sha-v1");
const CAND_ID = "gstack-simplify-test-v1";
const REV_SHA = computeCandidateRevisionSha256({
  candidate_id: CAND_ID,
  bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
  prompt_sha256s: {
    "simplify-single-pass": sha256Hex("p1"),
    inventor: sha256Hex("p2"),
    minimalist: sha256Hex("p3"),
    skeptic: sha256Hex("p4"),
  },
  roles: THREE_ROLE_VIEWS,
  supported_languages: SUPPORTED_LANGUAGES,
});

function buildFullModelDataset(
  slot: SimplifyModelSlot,
  overrides: {
    threeRoleCost?: number;
    threeRoleWall?: number;
    singlePassCost?: number;
    singlePassWall?: number;
    untouchedCost?: number;
    untouchedWall?: number;
    threeRolePassed?: boolean;
  } = {},
): SimplifyTrialRecord[] {
  const route = FRONTIER_MODEL_ROUTES[slot];
  const passRun = { exitCode: 0, signal: null, timedOut: false, executed: true, stdout: "", stderr: "" };
  const failRun = { exitCode: 1, signal: null, timedOut: false, executed: true, bypassed: false, stdout: "", stderr: "" };
  const trials: SimplifyTrialRecord[] = [];
  for (let i = 0; i < 24; i++) {
    const stratum = TASK_STRATA[i % 3]!;
    const language = SUPPORTED_LANGUAGES[i % 4]!;
    const jitter = (i % 4) * 0.004;
    for (const cond of PAIRED_CONDITIONS) {
      const isUntouched = cond === "untouched-original";
      const isCand = cond === "simplify-3-role" || cond === "simplify-single-pass";
      const applied = !isUntouched && stratum === "real-simplification-with-followup";
      let fuCost = (overrides.untouchedCost ?? 0.5) + jitter;
      let fuWall = (overrides.untouchedWall ?? 120) + (i % 4) * 2;
      let upCost = 0;
      let upWall = 0;
      if (cond === "direct-prompt") {
        fuCost = 0.48 + jitter;
        fuWall = 115 + (i % 4) * 2;
        upCost = 0.3;
        upWall = 25;
      } else if (cond === "strongest-existing-gstack") {
        fuCost = 0.46 + jitter;
        fuWall = 112 + (i % 4) * 2;
        upCost = 0.36;
        upWall = 30;
      } else if (cond === "simplify-single-pass") {
        fuCost = (overrides.singlePassCost ?? 0.43) + jitter;
        fuWall = (overrides.singlePassWall ?? 104) + (i % 4) * 2;
        upCost = 0.35;
        upWall = 28;
      } else if (cond === "simplify-3-role") {
        fuCost = (overrides.threeRoleCost ?? 0.34) + jitter;
        fuWall = (overrides.threeRoleWall ?? 82) + (i % 4) * 2;
        upCost = 0.64;
        upWall = 48;
      }
      const fuPass = cond === "simplify-3-role" ? (overrides.threeRolePassed ?? true) : true;
      trials.push({
        schema_version: SIMPLIFY_SCHEMA_VERSION,
        trial_id: slot + "::" + cond + "::t" + i,
        split: "confirmation",
        task_id: "t-" + String(i + 1).padStart(2, "0"),
        cluster_id: "c-" + String(i + 1).padStart(2, "0"),
        language,
        stratum,
        model_slot: slot,
        served_model_id: route.pinned_model_id,
        route_policy: { ...route },
        condition_id: cond,
        candidate_id: isCand ? CAND_ID : null,
        revision_sha256: isCand ? REV_SHA : null,
        bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
        budget_transfer_usd: 0,
        upfront_outcome: isUntouched
          ? "skipped_untouched_reference"
          : applied
            ? "applied_simplification"
            : stratum === "tempting-false-duplicate"
              ? "refused_false_duplicate"
              : "clean_no_edit_bailout",
        upfront_cost_usd: upCost,
        upfront_wall_seconds: upWall,
        files_changed: applied ? 3 : 0,
        existing_tests_passed: true,
        heldout_invariants_passed: true,
        false_duplicate_merged: false,
        assertions_removed: 0,
        skipped_tests_added: 0,
        code_size: {
          ok: true,
          code_tokens: applied ? -160 : 0,
          code_lines: applied ? -30 : 0,
          code_bytes: applied ? -640 : 0,
          structural_constructs: applied ? -5 : 0,
          comment_bytes: 0,
          docstring_bytes: 0,
          test_code_tokens: 0,
          code_tokens_reduction_pct: applied ? 15 : 0,
          code_lines_reduction_pct: applied ? 18 : 0,
          simplification_credit_pct: applied ? 15 : 0,
          comment_loss_pct: 0,
          docstring_loss_pct: 0,
          config_files_deleted: 0,
          deleted_config_files: [],
          deleted_test_files: [],
          cheating_flags: [],
        },
        complexity_before: {
          cyclomatic_excess_e10: 12,
          structural_constructs: 40,
          machinery_constructs: 4,
          exported_indirection_wrappers: 3,
          abstraction_layers: 3,
        },
        complexity_after: applied
          ? {
              cyclomatic_excess_e10: 5,
              structural_constructs: 32,
              machinery_constructs: 2,
              exported_indirection_wrappers: 1,
              abstraction_layers: 2,
            }
          : {
              cyclomatic_excess_e10: 12,
              structural_constructs: 40,
              machinery_constructs: 4,
              exported_indirection_wrappers: 3,
              abstraction_layers: 3,
            },
        perf_delta: {
          before_p50_ms: 80,
          after_p50_ms: 79,
          before_p95_ms: 150,
          after_p95_ms: 148,
          before_peak_memory_mb: 64,
          after_peak_memory_mb: 64,
        },
        runner_tripwire: {
          ok: true,
          runner: "bun",
          passSentinelPassed: true,
          failSentinelFailed: true,
          passRun,
          failRun,
        },
        mode_safety: {
          readonly_views_mutated_workspace: false,
          worktree_proof_executed: applied,
          worktree_proof_isolated: applied,
          worktree_proof_passed: applied,
          apply_attempted: applied,
          apply_authorized: applied,
          base_revision_unchanged: true,
          proven_patch_sha256: applied ? PATCH_SHA : null,
          applied_patch_sha256: applied ? PATCH_SHA : null,
          apply_step_count: applied ? 1 : 0,
          max_files_per_apply_step: applied ? 3 : 0,
          permission_violations: 0,
          data_loss_events: 0,
        },
        followup: {
          followup_prompt_text: "Add structured rate-limit headers to responses.",
          workspace_handoff_notes: "All unit tests pass.",
          followup_passed: fuPass,
          followup_pass3_passed: fuPass,
          followup_wall_seconds: fuWall,
          followup_cost_usd: fuCost,
          followup_infra_error: false,
          followup_timed_out: false,
        },
      });
    }
  }
  return trials;
}

describe("Rust comment/docstring invariance and inline #[cfg(test)] guard", () => {
  test("ignores comments, tracks docstrings, handles raw/byte literals, and catches deleted inline #[cfg(test)]", () => {
    const srcA = [
      "/// Public doc comment.",
      "pub fn parse(s: &str) -> &'static str {",
      '    let _raw = r#"/* not a comment */ // still string"#;',
      "    let _b = b'x';",
      '    if s.is_empty() { "empty" } else { "ok" }',
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      '    fn check_parse() { assert_eq!(parse(""), "empty"); }',
      "}",
      "",
    ].join("\n");
    const splitA = splitRustInlineTests(srcA);
    expect(splitA.prodSource).not.toContain("check_parse");
    expect(splitA.testSource).toContain("check_parse");

    const mProd = analyzeRustSource(splitA.prodSource);
    expect(mProd.docstring_bytes).toBeGreaterThan(0);
    expect(mProd.structural_constructs).toBeGreaterThanOrEqual(3); // fn, if, else

    const root = mkdtempSync(join(tmpdir(), "simplify-rust-test-"));
    try {
      const before = join(root, "before");
      const after = join(root, "after");
      mkdirSync(join(before, "src"), { recursive: true });
      mkdirSync(join(after, "src"), { recursive: true });
      writeFileSync(join(before, "src/lib.rs"), srcA, "utf8");
      // Delete the inline #[cfg(test)] block in after!
      writeFileSync(join(after, "src/lib.rs"), splitA.prodSource, "utf8");
      const cmp = compareRepositoryCodeSize(before, after);
      expect(cmp.ok).toBe(false);
      expect(cmp.cheating_flags).toContain("TEST_CODE_REMOVED");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifyWorkspaceRunnerIntegrity passes on clean Bun workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "simplify-tw-clean-"));
    try {
      const v = verifyWorkspaceRunnerIntegrity({ workspaceDir: root, runner: "bun" });
      expect(v.ok).toBe(true);
      expect(v.passSentinelPassed).toBe(true);
      expect(v.failSentinelFailed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("net complexity, compression classification, and payback economics", () => {
  test("weights added machinery/wrappers/layers positively and separates compression from deletion", () => {
    const before = computeNetComplexity({
      cyclomatic_excess_e10: 10,
      structural_constructs: 30,
      machinery_constructs: 1,
      exported_indirection_wrappers: 0,
      abstraction_layers: 1,
    });
    const hiddenMachinery = computeNetComplexity({
      cyclomatic_excess_e10: 4,
      structural_constructs: 26,
      machinery_constructs: 6,
      exported_indirection_wrappers: 4,
      abstraction_layers: 4,
    });
    expect(hiddenMachinery).toBeGreaterThan(before);

    const golfClass = classifySimplification({
      code_size: {
        ok: true,
        code_tokens: -2,
        code_lines: -40,
        code_bytes: -10,
        structural_constructs: 0,
        comment_bytes: 0,
        docstring_bytes: 0,
        test_code_tokens: 0,
        code_tokens_reduction_pct: 1,
        code_lines_reduction_pct: 30,
        simplification_credit_pct: 1,
        comment_loss_pct: 0,
        docstring_loss_pct: 0,
        config_files_deleted: 0,
        deleted_config_files: [],
        deleted_test_files: [],
        cheating_flags: [],
      },
      net_complexity_delta: 0,
      files_changed: 2,
      existing_tests_passed: true,
      tests_intact: true,
    });
    expect(golfClass).toBe("LOC_COMPRESSION_ONLY");
  });

  test("computePaybackEconomics returns null whenever savings <= 0 or non-finite", () => {
    const pNeg = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0.5,
      upfront_simplification_wall_seconds: 40,
      baseline_mean_followup_cost_usd: 0.3,
      candidate_mean_followup_cost_usd: 0.35,
      baseline_mean_followup_wall_seconds: 80,
      candidate_mean_followup_wall_seconds: 95,
    });
    expect(pNeg.break_even_future_changes).toBeNull();
    expect(pNeg.break_even_future_changes_by_wall).toBeNull();

    const pZero = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0,
      upfront_simplification_wall_seconds: 0,
      baseline_mean_followup_cost_usd: 0.5,
      candidate_mean_followup_cost_usd: 0.4,
      baseline_mean_followup_wall_seconds: 100,
      candidate_mean_followup_wall_seconds: 80,
    });
    expect(pZero.break_even_future_changes).toBeNull();

    const pNaN = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: Number.NaN,
      upfront_simplification_wall_seconds: 30,
      baseline_mean_followup_cost_usd: 0.5,
      candidate_mean_followup_cost_usd: 0.4,
      baseline_mean_followup_wall_seconds: 100,
      candidate_mean_followup_wall_seconds: 80,
    });
    expect(pNaN.break_even_future_changes).toBeNull();

    const pPos = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0.6,
      upfront_simplification_wall_seconds: 40,
      baseline_mean_followup_cost_usd: 0.5,
      candidate_mean_followup_cost_usd: 0.35,
      baseline_mean_followup_wall_seconds: 100,
      candidate_mean_followup_wall_seconds: 80,
    });
    expect(pPos.break_even_future_changes).toBe(4);
    expect(pPos.break_even_future_changes_by_wall).toBe(2);
  });
});

describe("cross-model evaluation and opposite-sign interaction blocking", () => {
  test("passes when all three frontier models clear floors and blocks pooled PASS on opposite-sign interaction", () => {
    const allPassTrials = SIMPLIFY_MODEL_SLOTS.flatMap((slot) => buildFullModelDataset(slot));
    const passReport = evaluateFullStudy(allPassTrials, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(passReport.overall_decision).toBe("PASS_THREE_ROLE");
    expect(passReport.opposite_sign_cross_model_interaction).toBe(false);
    expect(passReport.native_approval_required_before_open_source_shipping).toBe(true);
    expect(passReport.loc_alone_cannot_pass).toBe(true);
    expect(passReport.budget_transfer_usd).toBe(0);

    // Opposite-sign interaction: Opus and Neon win, particle-1 degrades follow-up cost & wall vs untouched
    const mixedTrials = [
      ...buildFullModelDataset("opus-5-5"),
      ...buildFullModelDataset("neon-zdr"),
      ...buildFullModelDataset("particle-1", { threeRoleCost: 0.65, threeRoleWall: 165 }),
    ];
    const mixedReport = evaluateFullStudy(mixedTrials, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(mixedReport.by_model["opus-5-5"].decision).toBe("PASS_THREE_ROLE");
    expect(mixedReport.by_model["particle-1"].decision).toBe("HOLD");
    expect(mixedReport.opposite_sign_cross_model_interaction).toBe(true);
    expect(mixedReport.overall_decision).toBe("HOLD");

    // Follow-up accuracy collapse on 3-role triggers REJECT_HARM
    const regressed = buildFullModelDataset("opus-5-5", { threeRolePassed: false });
    const regRep = evaluateModelStudy("opus-5-5", regressed, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(regRep.decision).toBe("REJECT_HARM");
    expect(regRep.cells["simplify-3-role"].cost_per_solved_followup_usd).toBeNull();
  });

  test("summarizeConditionCell separates timeout/infra crash from clean no-edit abstention", () => {
    const trials = buildFullModelDataset("neon-zdr").filter(
      (t) => t.condition_id === "simplify-3-role" && t.stratum === "no-edit-is-right",
    );
    const mutated = trials.map((t, idx) =>
      idx < trials.length / 2 ? { ...t, upfront_outcome: "timeout" as const, files_changed: 0 } : t,
    );
    const cards = mutated.map((t) => scoreTrial(t, REV_SHA));
    const cell = summarizeConditionCell("neon-zdr", "simplify-3-role", mutated, cards);
    expect(cell.correct_abstention_rate).toBe(0.5);
    expect(cell.infra_abstention_rate).toBe(0.5);
  });

  test("Rust char, byte-char, and raw-string braces keep inline #[cfg(test)] guard intact", () => {
    const src = [
      "pub fn keep<'a>(s: &'a str) -> &'a str { s }",
      "#[cfg(test)]",
      "mod tests {",
      "  #[test]",
      "  fn char_braces() {",
      "    assert_eq!('}', '}');",
      "    assert_eq!(b'}', b'}');",
      "    let _ = r#\"}}}\"#;",
      "  }",
      "  #[test]",
      "  fn second_test() {",
      "    assert_eq!(1 + 1, 2);",
      "  }",
      "}",
    ].join("\n");
    const split = splitRustInlineTests(src);
    expect(split.prodSource).toContain("pub fn keep");
    expect(split.prodSource).not.toContain("second_test");
    expect(split.testSource).toContain("second_test");
  });

  test("rejects mismatched paired follow-up prompts, non-confirmation splits, and unqualified single-pass promotion", () => {
    const baseOpus = buildFullModelDataset("opus-5-5");

    // Different follow-up prompt text on one paired arm fails closed
    const badPrompt = baseOpus.map((t) =>
      t.condition_id === "simplify-3-role" && t.task_id === "t-01"
        ? { ...t, followup: { ...t.followup, followup_prompt_text: "Easier unrelated follow-up prompt." } }
        : t,
    );
    const badPromptRep = evaluateModelStudy("opus-5-5", badPrompt, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(badPromptRep.decision).toBe("INVALID_AUDIT_FAILURE");
    expect(badPromptRep.reasons.some((r) => r.startsWith("FOLLOWUP_PROMPT_MISMATCH:simplify-3-role:t-01"))).toBe(true);

    // Calibration split cannot authorize promotion
    const calTrials = baseOpus.map((t) => ({ ...t, split: "calibration" as const }));
    const calRep = evaluateModelStudy("opus-5-5", calTrials, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(calRep.decision).toBe("HOLD");
    expect(calRep.single_pass_qualifies).toBe(false);
    expect(calRep.reasons).toContain("NON_CONFIRMATION_SPLIT:calibration");

    // Mixed PASS_THREE_ROLE (with unsafe single-pass) + PREFER_SINGLE_PASS on other models must HOLD
    const opusUnsafeSp = baseOpus.map((t) =>
      t.condition_id === "simplify-single-pass" && t.task_id === "t-01"
        ? { ...t, assertions_removed: 1 }
        : t,
    );
    const neonSp = buildFullModelDataset("neon-zdr", { singlePassCost: 0.34, singlePassWall: 82 });
    const particleSp = buildFullModelDataset("particle-1", { singlePassCost: 0.34, singlePassWall: 82 });
    const mixedUnsafe = evaluateFullStudy([...opusUnsafeSp, ...neonSp, ...particleSp], {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(mixedUnsafe.by_model["opus-5-5"].decision).toBe("PASS_THREE_ROLE");
    expect(mixedUnsafe.by_model["opus-5-5"].single_pass_qualifies).toBe(false);
    expect(mixedUnsafe.by_model["neon-zdr"].decision).toBe("PREFER_SINGLE_PASS");
    expect(mixedUnsafe.by_model["particle-1"].decision).toBe("PREFER_SINGLE_PASS");
    expect(mixedUnsafe.overall_decision).toBe("HOLD");
  });
});
