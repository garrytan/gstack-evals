// Copyright (c) 2026 Garry Tan. MIT License.
// Unit tests for Rust companion lexer/inline-test separation, net complexity, payback economics,
// positive vs infra abstention, and full 3-model promotion/interaction gates.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
});
