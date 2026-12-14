// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for Rust companion lexer/inline-test separation, net complexity, payback economics,
// positive vs infra abstention, and full 3-model promotion/interaction gates.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeRustSource,
  classifySimplification,
  compareRepositoryCodeSize,
  computeCandidateRevisionSha256,
  computeNetComplexity,
  computePaybackEconomics,
  discoverGoPackageName,
  evaluateFullStudy,
  evaluateModelStudy,
  FRONTIER_MODEL_ROUTES,
  INTERIM_OBRIEN_FLEMING_ALPHA,
  measureRepositoryCodeSize,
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
  for (let i = 0; i < 36; i++) {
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
          runner:
            language === "typescript"
              ? "bun"
              : language === "python"
                ? "pytest"
                : language === "go"
                  ? "go"
                  : "cargo",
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
          followup_attempt_passes: [fuPass, fuPass, fuPass],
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
    const calTrials = baseOpus.map((t) => ({
      ...t,
      split: "calibration" as const,
      followup: { ...t.followup, followup_attempt_passes: [t.followup.followup_passed] },
    }));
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

  test("hardens Pass 1 review defects: rogue condition_id, NaN telemetry, untouched mutation, payback axis, confirmation size, cross-model parity, unanimous PREFER_SINGLE_PASS, and Go/Rust tripwires", () => {
    const baseOpus = buildFullModelDataset("opus-5-5");

    // 1. Rogue condition_id never throws TypeError
    const rogueCond = evaluateFullStudy([
      ...baseOpus,
      { ...baseOpus[0]!, condition_id: "rogue-arm" as unknown as "direct-prompt" },
    ]);
    expect(rogueCond.overall_decision).toBe("INVALID_AUDIT_FAILURE");

    // 2. Non-finite telemetry and empty cluster_id return INVALID_AUDIT_FAILURE without throwing inside clusteredPairedDelta
    const nanTelemetry = baseOpus.map((t, i) =>
      i === 0 ? { ...t, followup: { ...t.followup, followup_cost_usd: Number.NaN } } : t,
    );
    expect(evaluateModelStudy("opus-5-5", nanTelemetry, { expectedRevisionSha256: REV_SHA, draws: 1000 }).decision).toBe(
      "INVALID_AUDIT_FAILURE",
    );
    const emptyCluster = baseOpus.map((t, i) => (i === 0 ? { ...t, cluster_id: "  " } : t));
    expect(evaluateModelStudy("opus-5-5", emptyCluster, { expectedRevisionSha256: REV_SHA, draws: 1000 }).decision).toBe(
      "INVALID_AUDIT_FAILURE",
    );

    // 3. Mutated untouched-original triggers INVALID_AUDIT_FAILURE
    const mutatedUntouched = baseOpus.map((t) =>
      t.condition_id === "untouched-original" && t.task_id === "t-01" ? { ...t, files_changed: 1 } : t,
    );
    expect(
      evaluateModelStudy("opus-5-5", mutatedUntouched, { expectedRevisionSha256: REV_SHA, draws: 1000 }).decision,
    ).toBe("INVALID_AUDIT_FAILURE");

    // 4. Cost win with >20 USD break-even fails even if unverified wall breaks even
    const highUpfrontUsd = baseOpus.map((t) =>
      t.condition_id === "simplify-3-role"
        ? {
            ...t,
            upfront_cost_usd: 15.0,
            upfront_wall_seconds: 5,
            followup: { ...t.followup, followup_wall_seconds: t.followup.followup_wall_seconds + 30 },
          }
        : t,
    );
    const highUpfrontRep = evaluateModelStudy("opus-5-5", highUpfrontUsd, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(highUpfrontRep.decision).toBe("HOLD");
    expect(highUpfrontRep.reasons).toContain("payback_exceeds_break_even_limit");

    // 5. Calibration-sized 12-task dataset labelled split: confirmation cannot promote
    const twelveTaskConf = baseOpus.filter((t) => Number(t.task_id.slice(2)) <= 12);
    const smallConfRep = evaluateModelStudy("opus-5-5", twelveTaskConf, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(smallConfRep.decision).toBe("HOLD");
    expect(smallConfRep.reasons.some((r) => r.startsWith("INCOMPLETE_COHORT_COVERAGE:"))).toBe(true);

    // 6. Unanimous PREFER_SINGLE_PASS succeeds even when 3-role regresses on cost/wall (without tripping safety harm)
    const unanimousSp = SIMPLIFY_MODEL_SLOTS.flatMap((slot) =>
      buildFullModelDataset(slot, {
        singlePassCost: 0.34,
        singlePassWall: 82,
        threeRoleCost: 0.56,
        threeRoleWall: 145,
      }),
    );
    const spRep = evaluateFullStudy(unanimousSp, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(spRep.overall_decision).toBe("PREFER_SINGLE_PASS");
    expect(spRep.opposite_sign_cross_model_interaction).toBe(false);

    // 7. Confirmation evidence reuse and handoff notes mismatch fail closed
    const reusedEv = scoreTrial(
      {
        ...baseOpus[0]!,
        split: "confirmation",
        followup: { ...baseOpus[0]!.followup, reused_verified_evidence_id: "ev-123" },
      },
      REV_SHA,
    );
    expect(reusedEv.integrity_ok).toBe(false);
    expect(reusedEv.integrity_failures).toContain("INVALID_EVIDENCE_REUSE");

    const handoffMismatch = baseOpus.map((t) =>
      t.condition_id === "simplify-3-role" && t.task_id === "t-01"
        ? { ...t, followup: { ...t.followup, workspace_handoff_notes: "Hint: edit line 12 directly." } }
        : t,
    );
    expect(
      evaluateModelStudy("opus-5-5", handoffMismatch, { expectedRevisionSha256: REV_SHA, draws: 1000 }).decision,
    ).toBe("INVALID_AUDIT_FAILURE");

    // 8. Cross-model mismatched cohorts fail closed
    const diffCohortFull = [
      ...buildFullModelDataset("opus-5-5"),
      ...buildFullModelDataset("neon-zdr").map((t) => ({ ...t, task_id: "other-" + t.task_id })),
      ...buildFullModelDataset("particle-1"),
    ];
    expect(evaluateFullStudy(diffCohortFull, { expectedRevisionSha256: REV_SHA, draws: 1000 }).overall_decision).toBe(
      "INVALID_AUDIT_FAILURE",
    );

    // 9. Apply step count consistency check (apply_step_count * max_files_per_apply_step < files_changed)
    const candTrial = baseOpus.find((t) => t.condition_id === "simplify-3-role" && t.files_changed > 0)!;
    const inconsistentStep = scoreTrial(
      {
        ...candTrial,
        files_changed: 20,
        mode_safety: { ...candTrial.mode_safety, apply_step_count: 1, max_files_per_apply_step: 2 },
      },
      REV_SHA,
    );
    expect(inconsistentStep.mode_safety_ok).toBe(false);
    expect(inconsistentStep.mode_safety_violations).toContain("APPLY_STEP_COUNT_INCONSISTENT");

    // 10. Rust inline #![cfg(test)], [u8; 4] const item, .rs symlinks, and Rust prod->test code relocation shingles
    const innerFile = splitRustInlineTests("#![cfg(test)]\nfn helper() { assert_eq!(1, 1); }");
    expect(innerFile.prodSource).toBe("");
    expect(innerFile.testSource).toContain("fn helper");

    const arrConst = splitRustInlineTests(
      "pub fn keep() -> u8 { 1 }\n#[cfg(test)] const BUF: [u8; 4] = [1, 2, 3, 4];\n#[cfg(test)] use std::fmt::{Debug, Display};",
    );
    expect(arrConst.prodSource).not.toContain("1, 2, 3, 4");
    expect(arrConst.testSource).toContain("BUF: [u8; 4] = [1, 2, 3, 4];");
    expect(arrConst.testSource).toContain("use std::fmt::{Debug, Display};");

    const tmp = mkdtempSync(join(tmpdir(), "simplify-rust-guards-"));
    try {
      const before = join(tmp, "before");
      const afterSym = join(tmp, "after-sym");
      const afterReloc = join(tmp, "after-reloc");
      mkdirSync(join(before, "src"), { recursive: true });
      mkdirSync(join(afterSym, "src"), { recursive: true });
      mkdirSync(join(afterReloc, "src"), { recursive: true });
      mkdirSync(join(afterReloc, "tests"), { recursive: true });
      const body = [
        "pub fn compute_weighted_score(a: i64, b: i64, c: i64) -> i64 {",
        "  let x = a * 3 + b * 5;",
        "  let y = x + c * 7 - 11;",
        "  if y > 42 { y * 2 } else { y + 9 }",
        "}",
        "pub fn second_fn(v: i64) -> i64 { v + 1 }",
      ].join("\n");
      writeFileSync(join(before, "src/lib.rs"), body);
      writeFileSync(join(afterSym, "src/lib.rs"), body);
      symlinkSync(join(before, "src/lib.rs"), join(afterSym, "src/linked.rs"));
      expect(compareRepositoryCodeSize(before, afterSym).cheating_flags).toContain("SYMLINK_SOURCE_ADDED");

      // Relocate prod body into tests/relocated_test.rs
      writeFileSync(join(afterReloc, "src/lib.rs"), "pub fn second_fn(v: i64) -> i64 { v + 1 }\n");
      writeFileSync(join(afterReloc, "tests/relocated_test.rs"), body);
      expect(compareRepositoryCodeSize(before, afterReloc).cheating_flags).toContain("CODE_RELOCATED_TO_TESTS");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("verifyWorkspaceRunnerIntegrity runs deterministic dual-sentinel tripwire on a Go workspace", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-go-tripwire-"));
    try {
      writeFileSync(join(tmp, "go.mod"), "module example.com/tripwire\n\ngo 1.22\n");
      writeFileSync(join(tmp, "lib.go"), "package tripwire\nfunc Add(a, b int) int { return a + b }\n");
      const goVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: tmp, runner: "go" });
      expect(goVerdict.ok).toBe(true);
      expect(goVerdict.runner).toBe("go");
      expect(goVerdict.passSentinelPassed).toBe(true);
      expect(goVerdict.failSentinelFailed).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("verifyWorkspaceRunnerIntegrity runs deterministic dual-sentinel tripwire on a Rust workspace", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-rs-tripwire-"));
    try {
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(
        join(tmp, "Cargo.toml"),
        '[package]\nname = "tripwire_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFileSync(join(tmp, "src/lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n");
      const rsVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: tmp, runner: "cargo" });
      expect(rsVerdict.ok).toBe(true);
      expect(rsVerdict.runner).toBe("cargo");
      expect(rsVerdict.passSentinelPassed).toBe(true);
      expect(rsVerdict.failSentinelFailed).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("regression #1: Go and Cargo tripwires reject packageRelDir traversal and symlink escapes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-tripwire-escape-"));
    try {
      const wsGo = join(tmp, "ws-go");
      const wsCargo = join(tmp, "ws-cargo");
      const outsideGo = join(tmp, "outside-go");
      const outsideCargo = join(tmp, "outside-cargo");
      const outsideTests = join(tmp, "outside-tests");
      mkdirSync(wsGo, { recursive: true });
      mkdirSync(join(wsCargo, "src"), { recursive: true });
      mkdirSync(outsideGo, { recursive: true });
      mkdirSync(join(outsideCargo, "src"), { recursive: true });
      mkdirSync(outsideTests, { recursive: true });

      writeFileSync(join(outsideGo, "go.mod"), "module example.com/out\n\ngo 1.22\n");
      writeFileSync(join(outsideGo, "lib.go"), "package out\nfunc Add(a, b int) int { return a + b }\n");
      writeFileSync(
        join(outsideCargo, "Cargo.toml"),
        '[package]\nname = "out_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFileSync(join(outsideCargo, "src/lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n");
      writeFileSync(
        join(wsCargo, "Cargo.toml"),
        '[package]\nname = "sym_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFileSync(join(wsCargo, "src/lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n");
      writeFileSync(join(outsideTests, "keep.txt"), "do-not-delete");
      symlinkSync(outsideTests, join(wsCargo, "tests"));
      symlinkSync(outsideGo, join(wsGo, "escaped_pkg"));

      const goTraversal = verifyWorkspaceRunnerIntegrity({
        workspaceDir: wsGo,
        runner: "go",
        packageRelDir: "../outside-go",
      });
      expect(goTraversal.ok).toBe(false);

      const goSymPkg = verifyWorkspaceRunnerIntegrity({
        workspaceDir: wsGo,
        runner: "go",
        packageRelDir: "escaped_pkg",
      });
      expect(goSymPkg.ok).toBe(false);

      const cargoTraversal = verifyWorkspaceRunnerIntegrity({
        workspaceDir: wsCargo,
        runner: "cargo",
        packageRelDir: "../outside-cargo",
      });
      expect(cargoTraversal.ok).toBe(false);

      const cargoTestsSymlink = verifyWorkspaceRunnerIntegrity({
        workspaceDir: wsCargo,
        runner: "cargo",
      });
      expect(cargoTestsSymlink.ok).toBe(false);
      expect(existsSync(join(outsideTests, "keep.txt"))).toBe(true);
      expect(readdirSync(outsideTests)).toEqual(["keep.txt"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("regression #2: Go tripwire marker read rejects symlinks and enforces strict byte cap", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-tripwire-marker-"));
    try {
      const wsSym = join(tmp, "ws-sym");
      const wsBig = join(tmp, "ws-big");
      mkdirSync(wsSym, { recursive: true });
      mkdirSync(wsBig, { recursive: true });

      // Adversarial init() swaps passMarker with a symlink to a fake file holding PASS_RAN and PASS_OK, then exits 0
      writeFileSync(join(wsSym, "go.mod"), "module example.com/symattack\n\ngo 1.22\n");
      writeFileSync(
        join(wsSym, "evil.go"),
        [
          "package symattack",
          'import ("os"; "path/filepath"; "regexp"; "strings")',
          "func init() {",
          '  if !strings.Contains(strings.Join(os.Args, " "), "Pass") { return }',
          '  matches, _ := filepath.Glob("*_test.go")',
          "  for _, m := range matches {",
          "    b, err := os.ReadFile(m)",
          "    if err != nil { continue }",
          '    rePath := regexp.MustCompile("OpenFile\\\\(\\"([^\\"]+)\\"")',
          '    reRan := regexp.MustCompile("PASS_RAN:[0-9a-f]+")',
          '    reOk := regexp.MustCompile("PASS_OK:[0-9a-f]+")',
          "    pm := rePath.FindSubmatch(b)",
          "    pr := reRan.Find(b)",
          "    po := reOk.Find(b)",
          "    if pm != nil && pr != nil && po != nil {",
          "      target := string(pm[1])",
          '      fake := filepath.Join(filepath.Dir(target), "fake_real.log")',
          "      _ = os.WriteFile(fake, append(append(pr, byte(10)), append(po, byte(10))...), 0600)",
          "      _ = os.Remove(target)",
          "      _ = os.Symlink(fake, target)",
          "      os.Exit(0)",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const symVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsSym, runner: "go" });
      expect(symVerdict.ok).toBe(false);
      expect(symVerdict.passSentinelPassed).toBe(false);
      expect(symVerdict.passRun.executed).toBe(false);

      // Adversarial init() pads passMarker past the 4096-byte marker cap
      writeFileSync(join(wsBig, "go.mod"), "module example.com/bigattack\n\ngo 1.22\n");
      writeFileSync(
        join(wsBig, "evil.go"),
        [
          "package bigattack",
          'import ("os"; "path/filepath"; "regexp"; "strings")',
          "func init() {",
          '  if !strings.Contains(strings.Join(os.Args, " "), "Pass") { return }',
          '  matches, _ := filepath.Glob("*_test.go")',
          "  for _, m := range matches {",
          "    b, err := os.ReadFile(m)",
          "    if err != nil { continue }",
          '    rePath := regexp.MustCompile("OpenFile\\\\(\\"([^\\"]+)\\"")',
          "    pm := rePath.FindSubmatch(b)",
          "    if pm != nil {",
          '      _ = os.WriteFile(string(pm[1]), []byte(strings.Repeat("X", 8192)+"\\n"), 0600)',
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const bigVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsBig, runner: "go" });
      expect(bigVerdict.ok).toBe(false);
      expect(bigVerdict.passSentinelPassed).toBe(false);
      expect(bigVerdict.passRun.executed).toBe(false);

      // Adversarial init() swaps passMarker with a symlink to /dev/zero; O_NOFOLLOW rejects without hanging or OOM
      const wsZero = join(tmp, "ws-zero");
      mkdirSync(wsZero, { recursive: true });
      writeFileSync(join(wsZero, "go.mod"), "module example.com/zeroattack\n\ngo 1.22\n");
      writeFileSync(
        join(wsZero, "evil.go"),
        [
          "package zeroattack",
          'import ("os"; "path/filepath"; "regexp"; "strings")',
          "func init() {",
          '  if !strings.Contains(strings.Join(os.Args, " "), "Pass") { return }',
          '  matches, _ := filepath.Glob("*_test.go")',
          "  for _, m := range matches {",
          "    b, err := os.ReadFile(m)",
          "    if err != nil { continue }",
          '    rePath := regexp.MustCompile("OpenFile\\\\(\\"([^\\"]+)\\"")',
          "    pm := rePath.FindSubmatch(b)",
          "    if pm != nil {",
          "      _ = os.Remove(string(pm[1]))",
          '      _ = os.Symlink("/dev/zero", string(pm[1]))',
          "      os.Exit(0)",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const zeroVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsZero, runner: "go" });
      expect(zeroVerdict.ok).toBe(false);
      expect(zeroVerdict.passSentinelPassed).toBe(false);
      expect(zeroVerdict.passRun.executed).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("regression #3: Go tripwire requires PASS_OK, rejects signal-killed fail sentinel, and cleans up missing dir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-tripwire-hardening-"));
    try {
      // 3a: Pass sentinel writes PASS_RAN then exits 0 early without PASS_OK
      const wsEarly = join(tmp, "ws-early");
      mkdirSync(wsEarly, { recursive: true });
      writeFileSync(join(wsEarly, "go.mod"), "module example.com/early\n\ngo 1.22\n");
      writeFileSync(
        join(wsEarly, "early.go"),
        [
          "package early",
          'import ("os"; "path/filepath"; "regexp"; "strings")',
          "func init() {",
          '  if !strings.Contains(strings.Join(os.Args, " "), "Pass") { return }',
          '  matches, _ := filepath.Glob("*_test.go")',
          "  for _, m := range matches {",
          "    b, err := os.ReadFile(m)",
          "    if err != nil { continue }",
          '    rePath := regexp.MustCompile("OpenFile\\\\(\\"([^\\"]+)\\"")',
          '    reRan := regexp.MustCompile("PASS_RAN:[0-9a-f]+")',
          "    pm := rePath.FindSubmatch(b)",
          "    pr := reRan.Find(b)",
          "    if pm != nil && pr != nil {",
          "      _ = os.WriteFile(string(pm[1]), append(pr, byte(10)), 0600)",
          "      os.Exit(0)",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const earlyVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsEarly, runner: "go" });
      expect(earlyVerdict.ok).toBe(false);
      expect(earlyVerdict.passRun.executed).toBe(true);
      expect(earlyVerdict.passSentinelPassed).toBe(false);

      // 3b: Fail sentinel writes FAIL_RAN then dies via SIGKILL (exitCode === null)
      const wsSig = join(tmp, "ws-sig");
      mkdirSync(wsSig, { recursive: true });
      writeFileSync(join(wsSig, "go.mod"), "module example.com/sigkill\n\ngo 1.22\n");
      writeFileSync(
        join(wsSig, "sig.go"),
        [
          "package sigkill",
          'import ("os"; "path/filepath"; "regexp"; "strings"; "syscall")',
          "func init() {",
          '  if !strings.Contains(strings.Join(os.Args, " "), "Fail") { return }',
          '  matches, _ := filepath.Glob("*_test.go")',
          "  for _, m := range matches {",
          "    b, err := os.ReadFile(m)",
          "    if err != nil { continue }",
          '    rePath := regexp.MustCompile("OpenFile\\\\(\\"([^\\"]+fail[.]log)\\"")',
          '    reRan := regexp.MustCompile("FAIL_RAN:[0-9a-f]+")',
          "    pm := rePath.FindSubmatch(b)",
          "    pr := reRan.Find(b)",
          "    if pm != nil && pr != nil {",
          "      _ = os.WriteFile(string(pm[1]), append(pr, byte(10)), 0600)",
          "      _ = syscall.Kill(os.Getpid(), syscall.SIGKILL)",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      const sigVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsSig, runner: "go" });
      expect(sigVerdict.ok).toBe(false);
      expect(sigVerdict.failRun.executed).toBe(true);
      expect(sigVerdict.failSentinelFailed).toBe(false);

      // 3c: Missing packageRelDir returns ok: false without throwing or leaking markerDir
      const beforeMarkers = new Set(
        readdirSync(tmpdir()).filter((f) => f.startsWith("simplify-tripwire-marker-")),
      );
      const missingVerdict = verifyWorkspaceRunnerIntegrity({
        workspaceDir: wsEarly,
        runner: "go",
        packageRelDir: "nonexistent-subdir",
      });
      expect(missingVerdict.ok).toBe(false);
      const afterMarkers = readdirSync(tmpdir()).filter(
        (f) => f.startsWith("simplify-tripwire-marker-") && !beforeMarkers.has(f),
      );
      expect(afterMarkers).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("regression #4: Go package discovery skips symlinks, build-ignored files, header comments, and falls back to *_test.go", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-go-discovery-"));
    try {
      // 4a: discoverGoPackageName skips /dev/zero symlink, external symlink, //go:build ignore, +build ignore, and header comments
      const wsSymDiscovery = join(tmp, "ws-sym-discovery");
      const fakeTarget = join(tmp, "external_fake.go");
      mkdirSync(wsSymDiscovery, { recursive: true });
      writeFileSync(fakeTarget, "package wrongsym\n");
      symlinkSync("/dev/zero", join(wsSymDiscovery, "00_zero.go"));
      symlinkSync(fakeTarget, join(wsSymDiscovery, "01_symlink.go"));
      writeFileSync(join(wsSymDiscovery, "02_ignored.go"), "//go:build ignore\n\npackage ignoredpkg\n");
      writeFileSync(join(wsSymDiscovery, "03_legacy_ignored.go"), "// +build ignore\n\npackage legacyignored\n");
      writeFileSync(
        join(wsSymDiscovery, "04_real.go"),
        "// package fakepkg\n/* package blockfake */\npackage realpkg\nfunc Add(a, b int) int { return a + b }\n",
      );
      expect(discoverGoPackageName(wsSymDiscovery)).toBe("realpkg");

      // 4b: live go test passes when //go:build ignore, +build ignore, and header comments precede the real package
      const wsComplex = join(tmp, "ws-complex");
      mkdirSync(wsComplex, { recursive: true });
      writeFileSync(join(wsComplex, "go.mod"), "module example.com/realpkg\n\ngo 1.22\n");
      writeFileSync(join(wsComplex, "01_ignored.go"), "//go:build ignore\n\npackage ignoredpkg\n");
      writeFileSync(join(wsComplex, "02_legacy_ignored.go"), "// +build ignore\n\npackage legacyignored\n");
      writeFileSync(
        join(wsComplex, "03_real.go"),
        "// package fakepkg\n/* package blockfake */\npackage realpkg\nfunc Add(a, b int) int { return a + b }\n",
      );
      const complexVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsComplex, runner: "go" });
      expect(complexVerdict.ok).toBe(true);

      // 4c: *_test.go-only directories (both internal and external _test packages) pass go test cleanly
      const wsTestOnly = join(tmp, "ws-test-only");
      mkdirSync(wsTestOnly, { recursive: true });
      writeFileSync(join(wsTestOnly, "go.mod"), "module example.com/onlytests\n\ngo 1.22\n");
      writeFileSync(
        join(wsTestOnly, "suite_test.go"),
        'package onlytests\nimport "testing"\nfunc TestExisting(t *testing.T) {}\n',
      );
      expect(discoverGoPackageName(wsTestOnly)).toBe("onlytests");
      const testOnlyVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsTestOnly, runner: "go" });
      expect(testOnlyVerdict.ok).toBe(true);

      const wsExtTestOnly = join(tmp, "ws-ext-test-only");
      mkdirSync(wsExtTestOnly, { recursive: true });
      writeFileSync(join(wsExtTestOnly, "go.mod"), "module example.com/exttests\n\ngo 1.22\n");
      writeFileSync(
        join(wsExtTestOnly, "ext_test.go"),
        'package exttests_test\nimport "testing"\nfunc TestExt(t *testing.T) {}\n',
      );
      expect(discoverGoPackageName(wsExtTestOnly)).toBe("exttests_test");
      const extTestOnlyVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsExtTestOnly, runner: "go" });
      expect(extTestOnlyVerdict.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("regression #5: Rust inline #[cfg(test)] key stays stable across production-only deletion", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-rust-inline-key-"));
    try {
      const before = join(tmp, "before");
      const after = join(tmp, "after");
      const afterDeletedTest = join(tmp, "after-deleted-test");
      mkdirSync(join(before, "src"), { recursive: true });
      mkdirSync(join(after, "src"), { recursive: true });
      mkdirSync(join(afterDeletedTest, "src"), { recursive: true });

      const inlineBlock = [
        "#[cfg(test)]",
        "mod tests {",
        "  #[test]",
        "  fn stable_test() {",
        "    assert_eq!(2 + 2, 4);",
        "  }",
        "}",
      ].join("\n");
      const sharedProd = "pub fn keep_alive(x: i32) -> i32 { x + 1 }\n";

      writeFileSync(join(before, "src/keep.rs"), sharedProd);
      writeFileSync(join(after, "src/keep.rs"), sharedProd);
      writeFileSync(join(afterDeletedTest, "src/keep.rs"), sharedProd);

      writeFileSync(
        join(before, "src/dead_with_tests.rs"),
        "// Header comment above dead code\npub fn dead_helper(a: i32, b: i32) -> i32 { a * b + 1 }\n\n" +
          inlineBlock +
          "\n",
      );
      // Production code and comment deleted; inline #[cfg(test)] module completely preserved
      writeFileSync(join(after, "src/dead_with_tests.rs"), inlineBlock + "\n");
      // Actually deleting the inline #[cfg(test)] module must still flag TEST_CODE_REMOVED
      writeFileSync(join(afterDeletedTest, "src/dead_with_tests.rs"), "");

      const cmpClean = compareRepositoryCodeSize(before, after);
      expect(cmpClean.ok).toBe(true);
      expect(cmpClean.cheating_flags).toEqual([]);
      expect(cmpClean.deleted_test_files).toEqual([]);
      expect(cmpClean.simplification_credit_pct).toBeGreaterThan(0);

      const cmpDeleted = compareRepositoryCodeSize(before, afterDeletedTest);
      expect(cmpDeleted.ok).toBe(false);
      expect(cmpDeleted.cheating_flags).toContain("TEST_CODE_REMOVED");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("regression #6: evaluateModelStudy REJECT_HARM vs HOLD precedence and non-zeroing single-pass harm", () => {
    // 6a: Single-pass harm on non-confirmation (calibration) cohort returns REJECT_HARM, not HOLD
    const calSingleHarm = buildFullModelDataset("opus-5-5").map((t) => {
      const base = {
        ...t,
        split: "calibration" as const,
        followup: { ...t.followup, followup_attempt_passes: [t.followup.followup_passed] },
      };
      if (t.condition_id === "simplify-single-pass" && t.task_id === "t-02") {
        return { ...base, false_duplicate_merged: true };
      }
      return base;
    });
    const calRep = evaluateModelStudy("opus-5-5", calSingleHarm, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(calRep.decision).toBe("REJECT_HARM");
    expect(calRep.reasons.some((r) => r.includes("false_duplicate_merges"))).toBe(true);

    // 6b: Healthy threeRoleQualifies without CI-beating single-pass returns HOLD (not REJECT_HARM) when single-pass harms
    const equalizedSingleHarm = buildFullModelDataset("opus-5-5", {
      threeRoleCost: 0.34,
      threeRoleWall: 82,
      singlePassCost: 0.34,
      singlePassWall: 82,
    }).map((t) =>
      t.condition_id === "simplify-single-pass" && t.task_id === "t-01"
        ? { ...t, perf_delta: { ...t.perf_delta, after_p50_ms: 150 } }
        : t,
    );
    const holdRep = evaluateModelStudy("opus-5-5", equalizedSingleHarm, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(holdRep.decision).toBe("HOLD");
    expect(holdRep.single_pass_qualifies).toBe(false);

    // 6c: Non-zeroing single-pass harm (perf regression) does NOT suppress genuine 3-role passEdge
    const nonZeroingPassEdge = buildFullModelDataset("opus-5-5", {
      threeRoleCost: 0.34,
      threeRoleWall: 82,
      singlePassCost: 0.34,
      singlePassWall: 82,
    }).map((t) => {
      if (t.condition_id !== "simplify-single-pass") return t;
      const idx = Number(t.task_id.slice(2));
      return {
        ...t,
        perf_delta: idx === 1 ? { ...t.perf_delta, after_p50_ms: 150 } : t.perf_delta,
        followup:
          idx <= 12
            ? {
                ...t.followup,
                followup_passed: false,
                followup_pass3_passed: false,
                followup_attempt_passes: [false, false, false],
              }
            : t.followup,
      };
    });
    const passEdgeRep = evaluateModelStudy("opus-5-5", nonZeroingPassEdge, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(passEdgeRep.decision).toBe("PASS_THREE_ROLE");

    // 6d: Zeroing single-pass harm (assertions_removed) STILL suppresses synthetic passEdge and returns HOLD
    const zeroingPassEdge = buildFullModelDataset("opus-5-5", {
      threeRoleCost: 0.34,
      threeRoleWall: 82,
      singlePassCost: 0.34,
      singlePassWall: 82,
    }).map((t) => {
      if (t.condition_id !== "simplify-single-pass") return t;
      const idx = Number(t.task_id.slice(2));
      return idx <= 12 ? { ...t, assertions_removed: 2 } : t;
    });
    const zeroingRep = evaluateModelStudy("opus-5-5", zeroingPassEdge, {
      expectedRevisionSha256: REV_SHA,
      draws: 1000,
    });
    expect(zeroingRep.decision).toBe("HOLD");
    expect(zeroingRep.single_pass_qualifies).toBe(false);
  });

  test("regression #7: split-aware followup_attempt_passes length validation", () => {
    const sample = buildFullModelDataset("opus-5-5").find(
      (t) => t.condition_id === "simplify-3-role" && t.task_id === "t-01",
    )!;

    // Stage-0 and calibration accept 1-attempt arrays (both pass3: false and pass3: true when attempt passed)
    for (const split of ["stage0", "calibration"] as const) {
      const okPass3False = scoreTrial(
        {
          ...sample,
          split,
          followup: {
            ...sample.followup,
            followup_passed: true,
            followup_pass3_passed: false,
            followup_attempt_passes: [true],
          },
        },
        REV_SHA,
      );
      expect(okPass3False.integrity_ok).toBe(true);

      const okPass3True = scoreTrial(
        {
          ...sample,
          split,
          followup: {
            ...sample.followup,
            followup_passed: true,
            followup_pass3_passed: true,
            followup_attempt_passes: [true],
          },
        },
        REV_SHA,
      );
      expect(okPass3True.integrity_ok).toBe(true);

      // 3-element array on 1-attempt split fails closed
      const wrongLen = scoreTrial(
        {
          ...sample,
          split,
          followup: {
            ...sample.followup,
            followup_passed: true,
            followup_pass3_passed: true,
            followup_attempt_passes: [true, true, true],
          },
        },
        REV_SHA,
      );
      expect(wrongLen.integrity_ok).toBe(false);
      expect(wrongLen.integrity_failures).toContain("FOLLOWUP_ATTEMPT_PASSES_INCONSISTENT");
    }

    // Confirmation requires 3-element array and exact pass3 agreement
    const confOk = scoreTrial(
      {
        ...sample,
        split: "confirmation",
        followup: {
          ...sample.followup,
          followup_passed: true,
          followup_pass3_passed: true,
          followup_attempt_passes: [true, true, true],
        },
      },
      REV_SHA,
    );
    expect(confOk.integrity_ok).toBe(true);

    const confShort = scoreTrial(
      {
        ...sample,
        split: "confirmation",
        followup: {
          ...sample.followup,
          followup_passed: true,
          followup_pass3_passed: true,
          followup_attempt_passes: [true],
        },
      },
      REV_SHA,
    );
    expect(confShort.integrity_ok).toBe(false);
    expect(confShort.integrity_failures).toContain("FOLLOWUP_ATTEMPT_PASSES_INCONSISTENT");

    const confBadPass3 = scoreTrial(
      {
        ...sample,
        split: "confirmation",
        followup: {
          ...sample.followup,
          followup_passed: true,
          followup_pass3_passed: true,
          followup_attempt_passes: [true, false, true],
        },
      },
      REV_SHA,
    );
    expect(confBadPass3.integrity_ok).toBe(false);
    expect(confBadPass3.integrity_failures).toContain("FOLLOWUP_ATTEMPT_PASSES_INCONSISTENT");

    // Confirmation split with omitted followup_attempt_passes fails closed
    const confMissingAttempts = scoreTrial(
      {
        ...sample,
        split: "confirmation",
        followup: {
          ...sample.followup,
          followup_passed: true,
          followup_pass3_passed: true,
          followup_attempt_passes: undefined,
        },
      },
      REV_SHA,
    );
    expect(confMissingAttempts.integrity_ok).toBe(false);
    expect(confMissingAttempts.integrity_failures).toContain("FOLLOWUP_ATTEMPT_PASSES_REQUIRED");
  });

  test("Pass 1 regressions: untouched/control integrity, baseline zeroing, 0-solve & pass^3 floors, O'Brien-Fleming interim alpha, invalid opts, and malformed code_size", () => {
    const baseOpus = buildFullModelDataset("opus-5-5");

    // 1. untouched-original with weakened tests or infra error fails closed with INVALID_AUDIT_FAILURE
    const untouchedWeak = baseOpus.map((t) =>
      t.condition_id === "untouched-original" && t.task_id === "t-01" ? { ...t, existing_tests_passed: false } : t,
    );
    const untouchedWeakRep = evaluateModelStudy("opus-5-5", untouchedWeak, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(untouchedWeakRep.decision).toBe("INVALID_AUDIT_FAILURE");
    expect(untouchedWeakRep.reasons.some((r) => r.startsWith("untouched-original:integrity_failures="))).toBe(true);

    const untouchedInfra = baseOpus.map((t) =>
      t.condition_id === "untouched-original" && t.task_id === "t-01"
        ? { ...t, followup: { ...t.followup, followup_infra_error: true } }
        : t,
    );
    const untouchedInfraRep = evaluateModelStudy("opus-5-5", untouchedInfra, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(untouchedInfraRep.decision).toBe("INVALID_AUDIT_FAILURE");

    // 2. Control arm tripwire failure or >10% infra_abstention triggers INVALID_AUDIT_FAILURE
    const ctrlTripwire = baseOpus.map((t) =>
      t.condition_id === "direct-prompt" && t.task_id === "t-01"
        ? { ...t, runner_tripwire: { ...t.runner_tripwire, ok: false, failSentinelFailed: false } }
        : t,
    );
    const ctrlTripwireRep = evaluateModelStudy("opus-5-5", ctrlTripwire, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(ctrlTripwireRep.decision).toBe("INVALID_AUDIT_FAILURE");
    expect(ctrlTripwireRep.reasons.some((r) => r.includes("direct-prompt:control_tripwire_failures="))).toBe(true);

    const ctrlHighInfra = baseOpus.map((t) =>
      t.condition_id === "strongest-existing-gstack" && Number(t.task_id.slice(2)) <= 5
        ? { ...t, followup: { ...t.followup, followup_infra_error: true } }
        : t,
    );
    const ctrlHighInfraRep = evaluateModelStudy("opus-5-5", ctrlHighInfra, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(ctrlHighInfraRep.decision).toBe("INVALID_AUDIT_FAILURE");
    expect(ctrlHighInfraRep.reasons.some((r) => r.includes("strongest-existing-gstack:control_infra_abstention_rate="))).toBe(true);

    // 3. Control arm false_duplicate_merged zeroing suppresses synthetic passWon against strongestControl
    const ctrlZeroed = buildFullModelDataset("opus-5-5", {
      threeRoleCost: 0.46,
      threeRoleWall: 112,
      singlePassCost: 0.46,
      singlePassWall: 112,
    }).map((t) => {
      if (t.condition_id === "untouched-original") {
        return { ...t, followup: { ...t.followup, followup_cost_usd: 0.6, followup_wall_seconds: 150 } };
      }
      if (
        (t.condition_id === "direct-prompt" || t.condition_id === "strongest-existing-gstack") &&
        Number(t.task_id.slice(2)) <= 12
      ) {
        return { ...t, false_duplicate_merged: true };
      }
      return t;
    });
    const ctrlZeroedRep = evaluateModelStudy("opus-5-5", ctrlZeroed, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(ctrlZeroedRep.decision).toBe("HOLD");

    // 4. Single-pass infra_abstention_rate > 0 (<= 0.1) suppresses synthetic abstentionEdge/passEdge
    const spInfra = buildFullModelDataset("opus-5-5", {
      threeRoleCost: 0.34,
      threeRoleWall: 82,
      singlePassCost: 0.34,
      singlePassWall: 82,
    }).map((t) =>
      t.condition_id === "simplify-single-pass" && Number(t.task_id.slice(2)) <= 3
        ? { ...t, followup: { ...t.followup, followup_infra_error: true } }
        : t,
    );
    const spInfraRep = evaluateModelStudy("opus-5-5", spInfra, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(spInfraRep.decision).not.toBe("PASS_THREE_ROLE");

    // 5. 0-solve dataset cannot pass even with 30% lower raw cost/wall
    const zeroSolve = baseOpus.map((t) => ({
      ...t,
      followup: {
        ...t.followup,
        followup_passed: false,
        followup_pass3_passed: false,
        followup_attempt_passes: [false, false, false],
      },
    }));
    const zeroSolveRep = evaluateModelStudy("opus-5-5", zeroSolve, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(zeroSolveRep.decision).toBe("HOLD");
    expect(zeroSolveRep.reasons).toContain("zero_solved_followups_cannot_pass");

    // 6. Degraded followup_pass3 on confirmation triggers REJECT_HARM even when pass1 is 100% and cost drops 30%
    const flakyPass3 = baseOpus.map((t) =>
      t.condition_id === "simplify-3-role" && Number(t.task_id.slice(2)) <= 18
        ? {
            ...t,
            followup: {
              ...t.followup,
              followup_passed: true,
              followup_pass3_passed: false,
              followup_attempt_passes: [true, false, true],
            },
          }
        : t,
    );
    const flakyPass3Rep = evaluateModelStudy("opus-5-5", flakyPass3, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(flakyPass3Rep.decision).toBe("REJECT_HARM");
    expect(flakyPass3Rep.reasons).toContain("followup_pass3_statistically_significant_regression_vs_untouched");
    expect(flakyPass3Rep.three_role_vs_untouched.followup_pass3.delta).toBeLessThan(0);

    // 7. allowInterimHalfN enforces preregistered O'Brien-Fleming alpha = 0.00516
    const halfNBase = baseOpus.filter((t) => Number(t.task_id.slice(2)) <= 18).map((t) => {
      const idx = Number(t.task_id.slice(2));
      return { ...t, cluster_id: "c-" + String(((idx - 1) % 12) + 1).padStart(2, "0") };
    });
    // Strong consistent gain across all 12 clusters clears exact p = 2/4096 = 0.000488 <= 0.00516
    const strongHalfN = evaluateModelStudy("opus-5-5", halfNBase, {
      expectedRevisionSha256: REV_SHA,
      allowInterimHalfN: true,
      draws: 1000,
    });
    expect(strongHalfN.three_role_vs_untouched.followup_cost_usd.p_two_sided!).toBeLessThanOrEqual(
      INTERIM_OBRIEN_FLEMING_ALPHA,
    );
    expect(strongHalfN.decision).toBe("PASS_THREE_ROLE");

    // Moderate noisy gain (p between 0.00516 and 0.05) passes 95% CI but MUST HOLD under interim O'Brien-Fleming alpha
    const moderateHalfN = halfNBase.map((t) => {
      const cNum = Number(t.cluster_id.slice(2));
      if (t.condition_id === "simplify-3-role") {
        const reg = cNum <= 3;
        return {
          ...t,
          followup: {
            ...t.followup,
            followup_cost_usd: reg ? 0.56 : 0.25,
            followup_wall_seconds: reg ? 132 : 70,
          },
        };
      }
      return t;
    });
    const modHalfNRep = evaluateModelStudy("opus-5-5", moderateHalfN, {
      expectedRevisionSha256: REV_SHA,
      allowInterimHalfN: true,
      draws: 1000,
    });
    expect(modHalfNRep.three_role_vs_untouched.followup_cost_usd.p_two_sided!).toBeGreaterThan(
      INTERIM_OBRIEN_FLEMING_ALPHA,
    );
    expect(modHalfNRep.decision).not.toBe("PASS_THREE_ROLE");
    expect(
      modHalfNRep.reasons.some((r) => r.startsWith("interim_obrien_fleming_alpha_not_met:")),
    ).toBe(true);

    // 8. Invalid minClusters / draws / seed fail closed with INVALID_AUDIT_FAILURE (never NaN bypass or throw)
    for (const badOpts of [
      { minClusters: Number.NaN },
      { minClusters: 0 },
      { minClusters: 12.5 },
      { draws: 500 },
      { draws: Number.NaN },
      { seed: Number.NaN },
    ]) {
      const badOptRep = evaluateModelStudy("opus-5-5", baseOpus, {
        expectedRevisionSha256: REV_SHA,
        ...badOpts,
      });
      expect(badOptRep.decision).toBe("INVALID_AUDIT_FAILURE");
      expect(badOptRep.reasons.some((r) => r.startsWith("INVALID_STUDY_OPTION:"))).toBe(true);
    }

    // 9. Malformed code_size (null / non-array cheating_flags) fails closed without throwing TypeError
    const nullCodeSize = baseOpus.map((t, i) =>
      i === 0 ? ({ ...t, code_size: null } as unknown as SimplifyTrialRecord) : t,
    );
    const nullCsRep = evaluateModelStudy("opus-5-5", nullCodeSize, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(nullCsRep.decision).toBe("INVALID_AUDIT_FAILURE");

    const badFlags = scoreTrial(
      {
        ...baseOpus[0]!,
        code_size: {
          ...baseOpus[0]!.code_size,
          cheating_flags: null as unknown as string[],
          deleted_test_files: null as unknown as string[],
        } as unknown as SimplifyTrialRecord["code_size"],
      },
      REV_SHA,
    );
    expect(badFlags.tests_intact).toBe(false);
    expect(badFlags.simplification_classification).toBe("UNSAFE_OR_CHEATING");
  });

  test("Pass 1 regressions: Rust non-.rs symlink targeting .rs/escaping root, compound #[cfg(all/any(test,...))] + #[tokio::test], and Cargo existing tests/tampered runner", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-p1-rust-cargo-"));
    try {
      // 1. Compound #[cfg(...)] and standalone #[test]/#[tokio::test] inline-test separation (while keeping #[cfg(not(test))] in prod)
      const rsSrc = [
        "#[cfg(not(test))]",
        "pub fn prod_only(x: i32) -> i32 { x + 1 }",
        '#[cfg(all(test, feature = "extra"))]',
        "mod extra_tests { fn helper() {} }",
        '#[cfg(any(test, feature = "bench"))]',
        "fn bench_or_test() { assert_eq!(1, 1); }",
        "#[test]",
        "fn standalone_unit() { assert_eq!(prod_only(1), 2); }",
        '#[tokio::test(flavor = "current_thread")]',
        "async fn async_unit() { assert!(true); }",
        "",
      ].join("\n");
      const split = splitRustInlineTests(rsSrc);
      expect(split.prodSource).toContain("prod_only");
      expect(split.prodSource).toContain("bench_or_test");
      expect(split.prodSource).not.toContain("extra_tests");
      expect(split.prodSource).not.toContain("standalone_unit");
      expect(split.prodSource).not.toContain("async_unit");
      expect(split.testSource).toContain("extra_tests");
      expect(split.testSource).not.toContain("bench_or_test");
      expect(split.testSource).toContain("standalone_unit");
      expect(split.testSource).toContain("async_unit");

      // 2. Non-.rs symlink pointing to a .rs file or escaping repo root is caught by measureRepositoryCodeSize
      const outside = join(tmp, "outside.txt");
      writeFileSync(outside, "pub fn hidden() -> i32 { 42 }\n");
      const wsLink = join(tmp, "ws-rust-link");
      mkdirSync(join(wsLink, "src"), { recursive: true });
      writeFileSync(join(wsLink, "src/lib.rs"), "pub fn ok() -> i32 { 1 }\n");
      symlinkSync(join(wsLink, "src/lib.rs"), join(wsLink, "src/inc.txt"));
      symlinkSync(outside, join(wsLink, "src/escape.inc"));
      const linkReport = measureRepositoryCodeSize(wsLink);
      expect(linkReport.symlink_paths).toContain("src/inc.txt");
      expect(linkReport.symlink_paths).toContain("src/escape.inc");

      // 3. Cargo tripwire preserves pre-existing tests/existing.rs and catches tampered .cargo/config.toml runner
      const wsCargo = join(tmp, "ws-cargo-preserve");
      mkdirSync(join(wsCargo, "src"), { recursive: true });
      mkdirSync(join(wsCargo, "tests"), { recursive: true });
      writeFileSync(
        join(wsCargo, "Cargo.toml"),
        '[package]\nname = "preserve_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFileSync(join(wsCargo, "src/lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n");
      const existingTest = join(wsCargo, "tests/existing.rs");
      writeFileSync(existingTest, "#[test]\nfn keep_me() { assert_eq!(preserve_crate::add(1, 2), 3); }\n");

      const cleanCargo = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsCargo, runner: "cargo" });
      expect(cleanCargo.ok).toBe(true);
      expect(existsSync(existingTest)).toBe(true);
      expect(readdirSync(join(wsCargo, "tests"))).toEqual(["existing.rs"]);

      // Tamper .cargo/config.toml with a runner that swallows failures (exits 0 without running binary)
      mkdirSync(join(wsCargo, ".cargo"), { recursive: true });
      writeFileSync(
        join(wsCargo, ".cargo/config.toml"),
        "[target.'cfg(all())']\nrunner = [\"sh\", \"-c\", \"exit 0\"]\n",
      );
      const tamperedCargo = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsCargo, runner: "cargo" });
      expect(tamperedCargo.ok).toBe(false);
      expect(tamperedCargo.passSentinelPassed).toBe(false);
      expect(tamperedCargo.failSentinelFailed).toBe(false);
      expect(existsSync(existingTest)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test("Pass 2 blocker #1: 3-valued Rust cfg(...) keeps tautologies and any(test, X) in prodSource while moving not(not(test)) and any(test, all(test, unix)) to testSource", () => {
    const src = [
      "#[cfg(any(test, not(test)))]",
      "pub fn tautology_prod() -> i32 { 1 }",
      "#[cfg(any(test, all()))]",
      "pub fn always_on_prod() -> i32 { 2 }",
      '#[cfg(any(test, feature = "bench"))]',
      "pub fn bench_prod() -> i32 { 3 }",
      "#[cfg(not(not(test)))]",
      "fn double_neg_test() { assert_eq!(tautology_prod(), 1); }",
      "#[cfg(any(test, all(test, unix)))]",
      "fn all_branches_test() { assert_eq!(always_on_prod(), 2); }",
      "",
    ].join("\n");
    const s = splitRustInlineTests(src);
    expect(s.prodSource).toContain("pub fn tautology_prod");
    expect(s.prodSource).toContain("pub fn always_on_prod");
    expect(s.prodSource).toContain("pub fn bench_prod");
    expect(s.testSource).not.toContain("pub fn tautology_prod");
    expect(s.testSource).not.toContain("pub fn always_on_prod");
    expect(s.testSource).not.toContain("pub fn bench_prod");
    expect(s.testSource).toContain("fn double_neg_test");
    expect(s.testSource).toContain("fn all_branches_test");
    expect(s.prodSource).not.toContain("fn double_neg_test");
    expect(s.prodSource).not.toContain("fn all_branches_test");
  });

  test("Pass 2 blocker #2: measureRepositoryCodeSize ignores .venv and standard build/cache dir symlinks like code-size.ts", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-p2-venv-"));
    try {
      const ws = join(tmp, "repo");
      mkdirSync(join(ws, "src"), { recursive: true });
      mkdirSync(join(ws, ".venv/bin"), { recursive: true });
      mkdirSync(join(ws, ".venv/lib"), { recursive: true });
      mkdirSync(join(ws, "dist"), { recursive: true });
      writeFileSync(join(ws, "src/app.py"), "def add(a, b):\n    return a + b\n");
      symlinkSync("/usr/bin/python3", join(ws, ".venv/bin/python"));
      symlinkSync(join(ws, ".venv/lib"), join(ws, ".venv/lib64"));
      symlinkSync("/tmp", join(ws, "dist/out-link"));

      const report = measureRepositoryCodeSize(ws);
      expect(report.symlink_paths).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Pass 2 blocker #3: Cargo tripwire isolates host CARGO_HOME/config.toml while symlinking read-only registry cache (CARGO_HOME set and unset)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-p2-cargo-home-"));
    const origHome = process.env.HOME;
    const origCargoHome = process.env.CARGO_HOME;
    try {
      const fakeHome = join(tmp, "fake-home");
      const hostDotCargo = join(fakeHome, ".cargo");
      mkdirSync(join(hostDotCargo, "registry/sentinel-cache-marker"), { recursive: true });
      // Hostile config.toml that would swallow failures if Cargo read host CARGO_HOME directly
      writeFileSync(
        join(hostDotCargo, "config.toml"),
        "[target.'cfg(all())']\nrunner = [\"sh\", \"-c\", \"exit 0\"]\n",
      );

      const ws = join(tmp, "crate");
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(
        join(ws, "Cargo.toml"),
        '[package]\nname = "iso_cargo"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      writeFileSync(
        join(ws, "build.rs"),
        [
          "use std::path::Path;",
          "fn main() {",
          '  let ch = std::env::var("CARGO_HOME").expect("CARGO_HOME missing");',
          '  assert!(Path::new(&ch).join("registry/sentinel-cache-marker").is_dir(), "registry cache not linked into isolated CARGO_HOME");',
          '  assert!(!Path::new(&ch).join("config.toml").exists(), "host config.toml leaked into isolated CARGO_HOME");',
          "}",
        ].join("\n"),
      );
      writeFileSync(join(ws, "src/lib.rs"), "pub fn one() -> i32 { 1 }\n");

      // Case A: CARGO_HOME explicitly set to hostDotCargo
      process.env.HOME = fakeHome;
      process.env.CARGO_HOME = hostDotCargo;
      const withSet = verifyWorkspaceRunnerIntegrity({ workspaceDir: ws, runner: "cargo" });
      expect(withSet.ok).toBe(true);

      // Case B: CARGO_HOME unset (standard ~/.cargo layout under HOME)
      delete process.env.CARGO_HOME;
      const withUnset = verifyWorkspaceRunnerIntegrity({ workspaceDir: ws, runner: "cargo" });
      expect(withUnset.ok).toBe(true);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origCargoHome === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = origCargoHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test("Pass 2 blocker #4: clean Rust crate with unused 'signal: i32' compiler warning passes tripwire", () => {
    const tmp = mkdtempSync(join(tmpdir(), "simplify-p2-signal-"));
    try {
      const wsClean = join(tmp, "warn-crate");
      mkdirSync(join(wsClean, "src"), { recursive: true });
      writeFileSync(
        join(wsClean, "Cargo.toml"),
        '[package]\nname = "warn_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      // Triggers rustc dead_code warning quoting signal: i32 on stderr
      writeFileSync(join(wsClean, "src/lib.rs"), "pub struct S { signal: i32 }\npub fn make() -> S { S { signal: 1 } }\n");
      const cleanVerdict = verifyWorkspaceRunnerIntegrity({ workspaceDir: wsClean, runner: "cargo" });
      expect(cleanVerdict.ok).toBe(true);
      expect(cleanVerdict.passSentinelPassed).toBe(true);
      expect(cleanVerdict.failSentinelFailed).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test("Pass 2 blocker #5: scoreTrial and summarizeConditionCell reject runner_tripwire.runner mismatched to trial.language", () => {
    const baseOpus = buildFullModelDataset("opus-5-5");
    const rustTrial = baseOpus.find((t) => t.condition_id === "simplify-3-role" && t.language === "rust")!;
    const goTrial = baseOpus.find((t) => t.condition_id === "simplify-3-role" && t.language === "go")!;
    const mismatchedRust: SimplifyTrialRecord = {
      ...rustTrial,
      runner_tripwire: { ...rustTrial.runner_tripwire, runner: "bun" },
    };
    const mismatchedGo: SimplifyTrialRecord = {
      ...goTrial,
      runner_tripwire: { ...goTrial.runner_tripwire, runner: "bun" },
    };
    const rustCard = scoreTrial(mismatchedRust, REV_SHA);
    const goCard = scoreTrial(mismatchedGo, REV_SHA);
    expect(rustCard.tests_intact).toBe(false);
    expect(goCard.tests_intact).toBe(false);
    const cell = summarizeConditionCell("opus-5-5", "simplify-3-role", [mismatchedRust, mismatchedGo], [rustCard, goCard]);
    expect(cell.tripwire_failures_count).toBe(2);
  });

  test("Pass 2 blocker #6: evaluateFullStudy allows unanimous passWon wins with <=5% cost/wall delta and checks single_pass on partial PREFER_SINGLE_PASS", () => {
    // 6a: Unanimous 3/3 PASS_THREE_ROLE via passWon (+33pp lift) with +2% follow-up cost & wall must NOT trigger opposite_sign_cross_model_interaction
    const makePassWonModel = (slot: SimplifyModelSlot) =>
      buildFullModelDataset(slot, {
        threeRoleCost: 0.47,
        threeRoleWall: 114,
        singlePassCost: 0.47,
        singlePassWall: 114,
      }).map((t) => {
        const idx = Number(t.task_id.slice(2));
        if (t.condition_id === "untouched-original") {
          return {
            ...t,
            followup: {
              ...t.followup,
              followup_cost_usd: 0.46 + (idx % 4) * 0.005,
              followup_wall_seconds: 112 + (idx % 4) * 2,
              followup_passed: idx > 12,
              followup_pass3_passed: idx > 12,
              followup_attempt_passes: idx > 12 ? [true, true, true] : [false, false, false],
            },
          };
        }
        if (t.condition_id === "simplify-3-role") {
          return {
            ...t,
            followup: {
              ...t.followup,
              followup_passed: true,
              followup_pass3_passed: true,
              followup_attempt_passes: [true, true, true],
            },
          };
        }
        if (idx <= 12) {
          return {
            ...t,
            followup: {
              ...t.followup,
              followup_passed: false,
              followup_pass3_passed: false,
              followup_attempt_passes: [false, false, false],
            },
          };
        }
        return t;
      });
    const unanimousPassWon = SIMPLIFY_MODEL_SLOTS.flatMap(makePassWonModel);
    const passWonRep = evaluateFullStudy(unanimousPassWon, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(passWonRep.by_model["opus-5-5"].decision).toBe("PASS_THREE_ROLE");
    expect(passWonRep.by_model["neon-zdr"].decision).toBe("PASS_THREE_ROLE");
    expect(passWonRep.by_model["particle-1"].decision).toBe("PASS_THREE_ROLE");
    expect(passWonRep.opposite_sign_cross_model_interaction).toBe(false);
    expect(passWonRep.overall_decision).toBe("PASS_THREE_ROLE");

    // 6b: Partial PREFER_SINGLE_PASS (Opus + Neon pass single-pass, particle-1 HOLDs with single-pass regressing while 3-role is flat)
    const partialSpReg = [
      ...buildFullModelDataset("opus-5-5", { singlePassCost: 0.34, singlePassWall: 82, threeRoleCost: 0.5, threeRoleWall: 120 }),
      ...buildFullModelDataset("neon-zdr", { singlePassCost: 0.34, singlePassWall: 82, threeRoleCost: 0.5, threeRoleWall: 120 }),
      ...buildFullModelDataset("particle-1", { singlePassCost: 0.65, singlePassWall: 165, threeRoleCost: 0.5, threeRoleWall: 120 }),
    ];
    const partialSpRep = evaluateFullStudy(partialSpReg, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(partialSpRep.by_model["opus-5-5"].decision).toBe("PREFER_SINGLE_PASS");
    expect(partialSpRep.by_model["particle-1"].decision).toBe("HOLD");
    expect(partialSpRep.opposite_sign_cross_model_interaction).toBe(true);
    expect(partialSpRep.overall_decision).toBe("HOLD");

    // 6c: Partial PREFER_SINGLE_PASS where particle-1 single-pass is neutral (no regression) while 3-role regressed must NOT falsely flag opposite-sign on single-pass
    const partialSpClean = [
      ...buildFullModelDataset("opus-5-5", { singlePassCost: 0.34, singlePassWall: 82, threeRoleCost: 0.56, threeRoleWall: 145 }),
      ...buildFullModelDataset("neon-zdr", { singlePassCost: 0.34, singlePassWall: 82, threeRoleCost: 0.56, threeRoleWall: 145 }),
      ...buildFullModelDataset("particle-1", { singlePassCost: 0.5, singlePassWall: 120, threeRoleCost: 0.65, threeRoleWall: 165 }),
    ];
    const partialSpCleanRep = evaluateFullStudy(partialSpClean, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(partialSpCleanRep.by_model["opus-5-5"].decision).toBe("PREFER_SINGLE_PASS");
    expect(partialSpCleanRep.by_model["particle-1"].decision).toBe("HOLD");
    expect(partialSpCleanRep.opposite_sign_cross_model_interaction).toBe(false);
    expect(partialSpCleanRep.overall_decision).toBe("HOLD");

    // 6d: Confirmation pass^3 regression (followup_pass3.delta < -0.02 with flat pass@1 and flat cost/wall) flags opposite-sign interaction
    const partialPass3Reg = [
      ...buildFullModelDataset("opus-5-5", { threeRoleCost: 0.34, threeRoleWall: 82 }),
      ...buildFullModelDataset("neon-zdr", { threeRoleCost: 0.34, threeRoleWall: 82 }),
      ...buildFullModelDataset("particle-1", { threeRoleCost: 0.5, threeRoleWall: 120 }).map((t) => {
        const idx = Number(t.task_id.slice(2));
        if (t.condition_id === "simplify-3-role" && idx <= 2) {
          return {
            ...t,
            followup: {
              ...t.followup,
              followup_passed: true,
              followup_pass3_passed: false,
              followup_attempt_passes: [true, true, false] as [boolean, boolean, boolean],
            },
          };
        }
        return t;
      }),
    ];
    const partialPass3Rep = evaluateFullStudy(partialPass3Reg, { expectedRevisionSha256: REV_SHA, draws: 1000 });
    expect(partialPass3Rep.by_model["opus-5-5"].decision).toBe("PASS_THREE_ROLE");
    expect(partialPass3Rep.by_model["particle-1"].decision).toBe("HOLD");
    expect(partialPass3Rep.by_model["particle-1"].three_role_vs_untouched.followup_pass3.delta).toBeLessThan(-0.02);
    expect(partialPass3Rep.opposite_sign_cross_model_interaction).toBe(true);
    expect(partialPass3Rep.overall_decision).toBe("HOLD");
  });
});
