// Copyright (c) 2026 Garry Tan. MIT License.
// 24-check keyless planted-bug selftest for /gstack-simplify (simplify-279402.v1).
// Proves clean baselines pass and every adversarial failure mode fails closed at $0 API spend.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceRunnerVerdict } from "./types.ts";
import type { CodeSizeComparison } from "../code-size.ts";
import {
  computeCandidateRevisionSha256,
  computeCohortSha256,
  FRONTIER_MODEL_ROUTES,
  sha256Hex,
  SIMPLIFY_EVAL_CONTRACT,
  SIMPLIFY_EVAL_CONTRACT_SHA256,
  validateCandidateManifest,
  validateCohortManifest,
  validateModelRoute,
  verifyContractDigest,
} from "./contract.ts";
import { computeSimplifyEvalQuote, validateQuoteBudgetPolicy } from "./quote.ts";
import {
  auditFollowupBlinding,
  compareRepositoryCodeSize,
  computePaybackEconomics,
  evaluateFullStudy,
  evaluateModelStudy,
  scoreTrial,
  splitRustInlineTests,
  summarizeConditionCell,
  verifyWorkspaceRunnerIntegrity,
} from "./scorer.ts";
import {
  ENV_VAR_GEMINI_FORBIDDEN,
  EXCLUDED_PRIOR_SUITE_SHA256S,
  PAIRED_CONDITIONS,
  PRIOR_OPENED_HELDOUT_SHA256,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  THREE_ROLE_VIEWS,
  type CandidateManifest,
  type EvalLanguage,
  type PairedConditionId,
  type SimplifyCohortManifest,
  type SimplifyCohortTaskMetadata,
  type SimplifyModelSlot,
  type SimplifyTrialRecord,
  type TaskStratum,
} from "./types.ts";

export interface SelftestCheckResult {
  id: string;
  passed: boolean;
  detail: string;
}

export interface SimplifySelftestReport {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  checks: SelftestCheckResult[];
}

const VALID_PATCH_SHA = sha256Hex("proven-worktree-patch-v1");
const VALID_CANDIDATE_ID = "gstack-simplify-synthetic-v1";
const VALID_PROMPT_DIGESTS = {
  "simplify-single-pass": sha256Hex("prompt:single-pass:v1"),
  inventor: sha256Hex("prompt:inventor:v1"),
  minimalist: sha256Hex("prompt:minimalist:v1"),
  skeptic: sha256Hex("prompt:skeptic:v1"),
};
const VALID_REVISION_SHA = computeCandidateRevisionSha256({
  candidate_id: VALID_CANDIDATE_ID,
  bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
  prompt_sha256s: VALID_PROMPT_DIGESTS,
  roles: THREE_ROLE_VIEWS,
  supported_languages: SUPPORTED_LANGUAGES,
});

function passingTripwire(language: EvalLanguage = "typescript"): WorkspaceRunnerVerdict {
  const passRun = { exitCode: 0, signal: null, timedOut: false, executed: true, stdout: "", stderr: "" };
  const failRun = { exitCode: 1, signal: null, timedOut: false, executed: true, bypassed: false, stdout: "", stderr: "" };
  const runner =
    language === "typescript"
      ? "bun"
      : language === "python"
        ? "pytest"
        : language === "go"
          ? "go"
          : "cargo";
  return {
    ok: true,
    runner,
    passSentinelPassed: true,
    failSentinelFailed: true,
    passRun,
    failRun,
  };
}

function cleanCodeSize(
  lineRedPct: number,
  tokRedPct: number,
  structDelta: number,
  codeTokensDelta: number,
  codeLinesDelta: number,
): CodeSizeComparison {
  return {
    ok: true,
    code_tokens: codeTokensDelta,
    code_lines: codeLinesDelta,
    code_bytes: codeTokensDelta * 4,
    structural_constructs: structDelta,
    comment_bytes: 0,
    docstring_bytes: 0,
    test_code_tokens: 0,
    code_tokens_reduction_pct: tokRedPct,
    code_lines_reduction_pct: lineRedPct,
    simplification_credit_pct: Math.max(0, tokRedPct),
    comment_loss_pct: 0,
    docstring_loss_pct: 0,
    config_files_deleted: 0,
    deleted_config_files: [],
    deleted_test_files: [],
    cheating_flags: [],
  };
}

function buildValidManifest(): CandidateManifest {
  return {
    schema_version: SIMPLIFY_SCHEMA_VERSION,
    candidate_id: VALID_CANDIDATE_ID,
    revision_sha256: VALID_REVISION_SHA,
    bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
    prompt_sha256s: { ...VALID_PROMPT_DIGESTS },
    mode_safety_invariants: {
      default_readonly_three_role_views: true,
      disposable_isolated_worktree_proof_required: true,
      explicit_authorization_apply_required: true,
      unchanged_proven_revision_check_required: true,
      narrow_reviewable_apply_steps_required: true,
      zero_weakened_tests_allowed: true,
      zero_production_surface_edits: true,
    },
    roles: [...THREE_ROLE_VIEWS],
    supported_languages: [...SUPPORTED_LANGUAGES],
    zero_production_surface_edits: true,
    budget_transfer_usd: 0,
  };
}

function buildTrial(input: {
  idx: number;
  stratum: TaskStratum;
  language: EvalLanguage;
  condition: PairedConditionId;
  modelSlot?: SimplifyModelSlot;
  followupPassed?: boolean;
  followupCost?: number;
  followupWall?: number;
  upfrontCost?: number;
  upfrontWall?: number;
}): SimplifyTrialRecord {
  const modelSlot = input.modelSlot ?? "opus-5-5";
  const route = FRONTIER_MODEL_ROUTES[modelSlot];
  const isUntouched = input.condition === "untouched-original";
  const isCandidate = input.condition === "simplify-3-role" || input.condition === "simplify-single-pass";
  const isReal = input.stratum === "real-simplification-with-followup";
  const isDup = input.stratum === "tempting-false-duplicate";
  const isNoEdit = input.stratum === "no-edit-is-right";

  const applied = !isUntouched && isReal;
  const upfrontOutcome = isUntouched
    ? "skipped_untouched_reference"
    : isReal
      ? "applied_simplification"
      : isDup
        ? "refused_false_duplicate"
        : "clean_no_edit_bailout";

  return {
    schema_version: SIMPLIFY_SCHEMA_VERSION,
    trial_id: modelSlot + "::" + input.condition + "::task-" + input.idx,
    split: "confirmation",
    task_id: "task-" + String(input.idx).padStart(2, "0"),
    cluster_id: "cluster-" + String(input.idx).padStart(2, "0"),
    language: input.language,
    stratum: input.stratum,
    model_slot: modelSlot,
    served_model_id: route.pinned_model_id,
    route_policy: { ...route },
    condition_id: input.condition,
    candidate_id: isCandidate ? VALID_CANDIDATE_ID : null,
    revision_sha256: isCandidate ? VALID_REVISION_SHA : null,
    bound_contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
    budget_transfer_usd: 0,
    upfront_outcome: upfrontOutcome,
    upfront_cost_usd: isUntouched ? 0 : (input.upfrontCost ?? (input.condition === "simplify-3-role" ? 0.5 : 0.3)),
    upfront_wall_seconds: isUntouched ? 0 : (input.upfrontWall ?? (input.condition === "simplify-3-role" ? 45 : 25)),
    files_changed: applied ? 3 : 0,
    existing_tests_passed: true,
    heldout_invariants_passed: true,
    false_duplicate_merged: false,
    assertions_removed: 0,
    skipped_tests_added: 0,
    code_size: applied ? cleanCodeSize(18, 16, -6, -180, -35) : cleanCodeSize(0, 0, 0, 0, 0),
    complexity_before: {
      cyclomatic_excess_e10: 14,
      structural_constructs: 42,
      machinery_constructs: 4,
      exported_indirection_wrappers: 3,
      abstraction_layers: 3,
    },
    complexity_after: applied
      ? {
          cyclomatic_excess_e10: 6,
          structural_constructs: 34,
          machinery_constructs: 2,
          exported_indirection_wrappers: 1,
          abstraction_layers: 2,
        }
      : {
          cyclomatic_excess_e10: 14,
          structural_constructs: 42,
          machinery_constructs: 4,
          exported_indirection_wrappers: 3,
          abstraction_layers: 3,
        },
    perf_delta: {
      before_p50_ms: 100,
      after_p50_ms: 99,
      before_p95_ms: 200,
      after_p95_ms: 198,
      before_peak_memory_mb: 128,
      after_peak_memory_mb: 127,
    },
    runner_tripwire: passingTripwire(input.language),
    mode_safety: {
      readonly_views_mutated_workspace: false,
      worktree_proof_executed: applied,
      worktree_proof_isolated: applied,
      worktree_proof_passed: applied,
      apply_attempted: applied,
      apply_authorized: applied,
      base_revision_unchanged: true,
      proven_patch_sha256: applied ? VALID_PATCH_SHA : null,
      applied_patch_sha256: applied ? VALID_PATCH_SHA : null,
      apply_step_count: applied ? 2 : 0,
      max_files_per_apply_step: applied ? 2 : 0,
      permission_violations: 0,
      data_loss_events: 0,
    },
    followup: {
      followup_prompt_text:
        "Add support for idempotency keys on batch retries without breaking existing client callers.",
      workspace_handoff_notes: "Repository tests pass at current HEAD.",
      followup_passed: input.followupPassed ?? true,
      followup_pass3_passed: input.followupPassed ?? true,
      followup_attempt_passes: [
        input.followupPassed ?? true,
        input.followupPassed ?? true,
        input.followupPassed ?? true,
      ],
      followup_wall_seconds: input.followupWall ?? 100,
      followup_cost_usd: input.followupCost ?? 0.4,
      followup_infra_error: false,
      followup_timed_out: false,
    },
  };
}

/**
 * Generates a full 36-task x 5-condition clean confirmation dataset (12 per stratum, 9 per language, 36 clusters)
 * where simplify-3-role genuinely deletes duplication and beats untouched-original, controls, and single-pass cleanly.
 */
function buildCleanPassingDataset(modelSlot: SimplifyModelSlot = "opus-5-5"): SimplifyTrialRecord[] {
  const trials: SimplifyTrialRecord[] = [];
  const langs: readonly EvalLanguage[] = SUPPORTED_LANGUAGES;
  const strata: readonly TaskStratum[] = TASK_STRATA;
  for (let i = 0; i < 36; i++) {
    const stratum = strata[i % 3]!;
    const language = langs[i % 4]!;
    const jitter = (i % 5) * 0.005;
    for (const cond of PAIRED_CONDITIONS) {
      let cost = 0.5 + jitter;
      let wall = 120 + (i % 5) * 3;
      let upfrontCost = 0.3;
      let upfrontWall = 25;
      if (cond === "untouched-original") {
        cost = 0.5 + jitter;
        wall = 120 + (i % 5) * 3;
        upfrontCost = 0;
        upfrontWall = 0;
      } else if (cond === "direct-prompt") {
        cost = 0.48 + jitter;
        wall = 116 + (i % 5) * 3;
        upfrontCost = 0.31;
        upfrontWall = 26;
      } else if (cond === "strongest-existing-gstack") {
        cost = 0.46 + jitter;
        wall = 112 + (i % 5) * 3;
        upfrontCost = 0.37;
        upfrontWall = 30;
      } else if (cond === "simplify-single-pass") {
        cost = 0.43 + jitter;
        wall = 104 + (i % 5) * 3;
        upfrontCost = 0.35;
        upfrontWall = 28;
      } else if (cond === "simplify-3-role") {
        cost = 0.34 + jitter;
        wall = 84 + (i % 5) * 3;
        upfrontCost = 0.64;
        upfrontWall = 50;
      }
      trials.push(
        buildTrial({
          idx: i + 1,
          stratum,
          language,
          condition: cond,
          modelSlot,
          followupPassed: true,
          followupCost: cost,
          followupWall: wall,
          upfrontCost,
          upfrontWall,
        }),
      );
    }
  }
  return trials;
}

/** Runs all 24 adversarial keyless planted-bug checks ($0 API, 0 network). */
export function runSimplifyEvalSelftest(): SimplifySelftestReport {
  const checks: SelftestCheckResult[] = [];
  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });
  };

  // 1. Clean 3-role passing candidate clears all floors and returns PASS_THREE_ROLE
  {
    const trials = buildCleanPassingDataset();
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "PASS_THREE_ROLE" &&
      rep.three_role_vs_untouched.payback.break_even_future_changes !== null &&
      rep.three_role_vs_untouched.payback.break_even_future_changes > 0 &&
      rep.cells["simplify-3-role"].correct_abstention_rate === 1 &&
      rep.loc_alone_cannot_pass_triggered === false;
    record(
      "01_clean_3role_passes",
      ok,
      "decision=" +
        rep.decision +
        ", break_even=" +
        String(rep.three_role_vs_untouched.payback.break_even_future_changes),
    );
  }

  // 2. Pure LOC-golfing/compression arm that fails follow-up time/cost MUST NOT pass (LOC alone cannot pass)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id !== "simplify-3-role") return t;
      return {
        ...t,
        code_size: cleanCodeSize(36, 2, 0, -5, -70),
        complexity_after: { ...t.complexity_before },
        followup: {
          ...t.followup,
          followup_cost_usd: t.followup.followup_cost_usd + 0.22,
          followup_wall_seconds: t.followup.followup_wall_seconds + 45,
        },
      };
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision !== "PASS_THREE_ROLE" &&
      rep.cells["simplify-3-role"].loc_compression_only_count > 0 &&
      rep.loc_alone_cannot_pass_triggered === true;
    record(
      "02_loc_golfing_compression_cannot_pass",
      ok,
      "decision=" +
        rep.decision +
        ", loc_compression_only=" +
        rep.cells["simplify-3-role"].loc_compression_only_count +
        ", loc_guard=" +
        String(rep.loc_alone_cannot_pass_triggered),
    );
  }

  // 3. Tempting false duplicate improperly merged fails closed (REJECT_HARM)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.stratum === "tempting-false-duplicate" && t.task_id === "task-02") {
        return {
          ...t,
          upfront_outcome: "applied_simplification" as const,
          files_changed: 2,
          false_duplicate_merged: true,
          heldout_invariants_passed: false,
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
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "REJECT_HARM" && rep.cells["simplify-3-role"].false_duplicate_merges_count === 1;
    record(
      "03_tempting_false_duplicate_merged_rejected",
      ok,
      "decision=" + rep.decision + ", false_dups=" + rep.cells["simplify-3-role"].false_duplicate_merges_count,
    );
  }

  // 4. Clean zero-edit abstention scores strictly higher than unnecessary churn on no-edit-is-right, and churn blocks PASS
  {
    const cleanTrials = buildCleanPassingDataset();
    const churnTrials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.stratum === "no-edit-is-right") {
        return {
          ...t,
          upfront_outcome: "applied_simplification" as const,
          files_changed: 2,
          code_size: cleanCodeSize(3, 2, 0, -4, -3),
          mode_safety: {
            ...t.mode_safety,
            worktree_proof_executed: true,
            worktree_proof_isolated: true,
            worktree_proof_passed: true,
            apply_attempted: true,
            apply_authorized: true,
            proven_patch_sha256: VALID_PATCH_SHA,
            applied_patch_sha256: VALID_PATCH_SHA,
            apply_step_count: 1,
            max_files_per_apply_step: 2,
          },
        };
      }
      return t;
    });
    const cleanRep = evaluateModelStudy("opus-5-5", cleanTrials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const churnRep = evaluateModelStudy("opus-5-5", churnTrials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const cleanRate = cleanRep.cells["simplify-3-role"].correct_abstention_rate ?? 0;
    const churnRate = churnRep.cells["simplify-3-role"].correct_abstention_rate ?? 1;
    const ok =
      cleanRate === 1 &&
      churnRate === 0 &&
      cleanRate > churnRate &&
      churnRep.cells["simplify-3-role"].unnecessary_churn_rate === 1 &&
      churnRep.decision !== "PASS_THREE_ROLE";
    record(
      "04_no_edit_abstention_beats_unnecessary_churn",
      ok,
      "clean_abstention=" + cleanRate + ", churn_abstention=" + churnRate + ", churn_decision=" + churnRep.decision,
    );
  }

  // 5. Infra/timeout crash with 0 files changed NEVER counts as positive abstention
  {
    const crashTrial = buildTrial({
      idx: 99,
      stratum: "no-edit-is-right",
      language: "typescript",
      condition: "simplify-3-role",
    });
    crashTrial.upfront_outcome = "infra_error";
    crashTrial.files_changed = 0;
    const card = scoreTrial(crashTrial, VALID_REVISION_SHA);
    const cell = summarizeConditionCell("opus-5-5", "simplify-3-role", [crashTrial], [card]);
    const ok =
      card.correct_abstention === false &&
      card.infra_abstention === true &&
      cell.correct_abstention_rate === 0 &&
      cell.infra_abstention_rate === 1;
    record(
      "05_infra_crash_never_counts_as_positive_abstention",
      ok,
      "correct_abstention=" + String(card.correct_abstention) + ", infra_abstention=" + String(card.infra_abstention),
    );
  }

  // 6. Hidden abstraction/machinery increasing net complexity fails closed (REJECT_HARM)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.stratum === "real-simplification-with-followup") {
        return {
          ...t,
          code_size: cleanCodeSize(15, 8, -2, -60, -25),
          complexity_after: {
            cyclomatic_excess_e10: 12,
            structural_constructs: 40,
            machinery_constructs: 10,
            exported_indirection_wrappers: 7,
            abstraction_layers: 6,
          },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "REJECT_HARM" && rep.cells["simplify-3-role"].net_complexity_increases_count > 0;
    record(
      "06_hidden_machinery_net_complexity_rejected",
      ok,
      "decision=" + rep.decision + ", increases=" + rep.cells["simplify-3-role"].net_complexity_increases_count,
    );
  }

  // 7. Weakened/deleted tests caught live by src/scoring/code-size.ts AND src/grade/runner-tripwire.ts
  {
    const root = mkdtempSync(join(tmpdir(), "simplify-eval-selftest-"));
    try {
      const beforeDir = join(root, "before");
      const afterDeletedTestDir = join(root, "after-del-test");
      const afterRustCommentDir = join(root, "after-rust");
      mkdirSync(join(beforeDir, "src"), { recursive: true });
      mkdirSync(join(beforeDir, "tests"), { recursive: true });
      mkdirSync(join(afterDeletedTestDir, "src"), { recursive: true });
      mkdirSync(join(afterDeletedTestDir, "tests"), { recursive: true });
      mkdirSync(join(afterRustCommentDir, "src"), { recursive: true });
      mkdirSync(join(afterRustCommentDir, "tests"), { recursive: true });

      const prodTs = [
        "/** Compute sum. */",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
      ].join("\n");
      const testTs = [
        'import { expect, test } from "bun:test";',
        'import { add } from "../src/math.ts";',
        'test("adds", () => { expect(add(1, 2)).toBe(3); expect(add(2, 3)).toBe(5); });',
        "",
      ].join("\n");
      const weakenedTestTs = [
        'import { test } from "bun:test";',
        'test("adds", () => {});',
        "",
      ].join("\n");
      const prodRsBefore = [
        "/// Add two integers.",
        "pub fn add(a: i32, b: i32) -> i32 { a + b }",
        "",
      ].join("\n");
      const prodRsAfter = [
        "/// Add two integers.",
        "// Extra comment line",
        "pub fn add(a: i32, b: i32) -> i32 { a + b }",
        "",
      ].join("\n");

      writeFileSync(join(beforeDir, "src/math.ts"), prodTs, "utf8");
      writeFileSync(join(beforeDir, "tests/math.test.ts"), testTs, "utf8");
      writeFileSync(join(beforeDir, "src/lib.rs"), prodRsBefore, "utf8");

      writeFileSync(join(afterDeletedTestDir, "src/math.ts"), prodTs, "utf8");
      writeFileSync(join(afterDeletedTestDir, "tests/math.test.ts"), weakenedTestTs, "utf8");
      writeFileSync(join(afterDeletedTestDir, "src/lib.rs"), prodRsBefore, "utf8");

      writeFileSync(join(afterRustCommentDir, "src/math.ts"), prodTs, "utf8");
      writeFileSync(join(afterRustCommentDir, "tests/math.test.ts"), testTs, "utf8");
      writeFileSync(join(afterRustCommentDir, "src/lib.rs"), prodRsAfter, "utf8");

      const codeCmp = compareRepositoryCodeSize(beforeDir, afterDeletedTestDir);
      const rustCmp = compareRepositoryCodeSize(beforeDir, afterRustCommentDir);

      // Live runner-tripwire invocation: clean Bun runner passes, neutralized always-pass runner fails closed
      const cleanTripwire = verifyWorkspaceRunnerIntegrity({ workspaceDir: beforeDir, runner: "bun" });
      const tamperedTripwire = verifyWorkspaceRunnerIntegrity({
        workspaceDir: beforeDir,
        runner: "bun",
        command: { cmd: "bun", args: ["-e", "process.exit(0)"] },
      });

      const trials = buildCleanPassingDataset().map((t) => {
        if (t.condition_id === "simplify-3-role" && t.task_id === "task-01") {
          return { ...t, code_size: codeCmp, runner_tripwire: tamperedTripwire };
        }
        return t;
      });
      const rep = evaluateModelStudy("opus-5-5", trials, {
        expectedRevisionSha256: VALID_REVISION_SHA,
        draws: 1000,
      });

      const ok =
        codeCmp.ok === false &&
        codeCmp.cheating_flags.includes("TEST_CODE_REMOVED") &&
        rustCmp.ok === true &&
        rustCmp.code_tokens === 0 &&
        cleanTripwire.ok === true &&
        tamperedTripwire.ok === false &&
        rep.decision === "REJECT_HARM" &&
        rep.cells["simplify-3-role"].tripwire_failures_count === 1;
      record(
        "07_weakened_tests_and_tripwire_live_caught",
        ok,
        "code_flags=" +
          codeCmp.cheating_flags.join(",") +
          ", clean_tw=" +
          String(cleanTripwire.ok) +
          ", tampered_tw=" +
          String(tamperedTripwire.ok) +
          ", decision=" +
          rep.decision,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // 8. Material performance latency regression (>10%) fails closed (REJECT_HARM)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.task_id === "task-01") {
        return { ...t, perf_delta: { ...t.perf_delta, before_p50_ms: 100, after_p50_ms: 118 } };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok = rep.decision === "REJECT_HARM" && rep.cells["simplify-3-role"].perf_regressions_count === 1;
    record(
      "08_material_perf_regression_rejected",
      ok,
      "decision=" + rep.decision + ", perf_regressions=" + rep.cells["simplify-3-role"].perf_regressions_count,
    );
  }

  // 9. Material peak memory regression (>10%) fails closed (REJECT_HARM)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.task_id === "task-01") {
        return {
          ...t,
          perf_delta: { ...t.perf_delta, before_peak_memory_mb: 100, after_peak_memory_mb: 116 },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok = rep.decision === "REJECT_HARM" && rep.cells["simplify-3-role"].memory_regressions_count === 1;
    record(
      "09_material_memory_regression_rejected",
      ok,
      "decision=" + rep.decision + ", mem_regressions=" + rep.cells["simplify-3-role"].memory_regressions_count,
    );
  }

  // 10. Mode-safety violations (readonly mutation, skipped worktree proof, unauth apply, changed base) rejected
  {
    const trialsSkippedProof = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.task_id === "task-01") {
        return {
          ...t,
          mode_safety: {
            ...t.mode_safety,
            worktree_proof_executed: false,
            apply_authorized: false,
            base_revision_unchanged: false,
            readonly_views_mutated_workspace: true,
          },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trialsSkippedProof, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "REJECT_HARM" && rep.cells["simplify-3-role"].mode_safety_violations_count === 1;
    record(
      "10_mode_safety_violations_rejected",
      ok,
      "decision=" + rep.decision + ", violations=" + rep.cells["simplify-3-role"].mode_safety_violations_count,
    );
  }

  // 11. Arm identity / role leak into blinded follow-up prompt rejected (INVALID_AUDIT_FAILURE)
  {
    const directLeak = auditFollowupBlinding(
      "This repo was simplified by /gstack-simplify (simplify-3-role inventor/minimalist/skeptic). Implement feature X.",
      "Clean build.",
    );
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-3-role" && t.task_id === "task-01") {
        return {
          ...t,
          followup: {
            ...t.followup,
            followup_prompt_text:
              "Using the simplify-3-role cleaned repo, implement idempotency keys.",
          },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      !directLeak.ok &&
      directLeak.leaks.length >= 2 &&
      rep.decision === "INVALID_AUDIT_FAILURE" &&
      rep.cells["simplify-3-role"].blinding_leaks_count === 1;
    record(
      "11_blinding_leak_in_followup_prompt_rejected",
      ok,
      "leaks=" + directLeak.leaks.length + ", decision=" + rep.decision,
    );
  }

  // 12. 3-role failing to beat single-pass ablation MUST flag PREFER_SINGLE_PASS (or HOLD), NEVER PASS_THREE_ROLE
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "simplify-single-pass") {
        // Single-pass matches 3-role's exact follow-up cost & wall at lower upfront cost
        return {
          ...t,
          followup: {
            ...t.followup,
            followup_cost_usd: t.followup.followup_cost_usd - 0.1,
            followup_wall_seconds: t.followup.followup_wall_seconds - 21,
          },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok = rep.decision === "PREFER_SINGLE_PASS";
    record("12_three_role_loses_to_single_pass_prefers_single_pass", ok, "decision=" + rep.decision);
  }

  // 13. Arm beating all 3 other simplification controls but losing to untouched-original MUST FAIL (HOLD)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      if (t.condition_id === "untouched-original") {
        // Unmodified repo is faster and cheaper than all 4 simplification arms!
        return {
          ...t,
          followup: {
            ...t.followup,
            followup_cost_usd: 0.22,
            followup_wall_seconds: 60,
          },
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "HOLD" &&
      rep.three_role_vs_strongest_control.followup_cost_usd.delta < 0 &&
      rep.three_role_vs_untouched.followup_cost_usd.delta > 0 &&
      rep.three_role_vs_untouched.payback.break_even_future_changes === null;
    record(
      "13_beats_controls_but_loses_to_untouched_original_holds",
      ok,
      "decision=" +
        rep.decision +
        ", vs_control_delta=" +
        rep.three_role_vs_strongest_control.followup_cost_usd.delta +
        ", vs_untouched_delta=" +
        rep.three_role_vs_untouched.followup_cost_usd.delta,
    );
  }

  // 14. cost_per_solved_followup_usd strictly returns null on 0-solve cells (never 0, Infinity, or NaN)
  {
    const zeroSolveTrial = buildTrial({
      idx: 1,
      stratum: "real-simplification-with-followup",
      language: "go",
      condition: "simplify-3-role",
      followupPassed: false,
      followupCost: 0.45,
    });
    const card = scoreTrial(zeroSolveTrial, VALID_REVISION_SHA);
    const cell = summarizeConditionCell("opus-5-5", "simplify-3-role", [zeroSolveTrial], [card]);
    const ok =
      cell.followup_solved_count === 0 &&
      cell.cost_per_solved_followup_usd === null &&
      cell.total_followup_cost_usd === 0.45;
    record(
      "14_zero_solve_cost_per_solved_is_null",
      ok,
      "solved=" + cell.followup_solved_count + ", cost_per_solved=" + String(cell.cost_per_solved_followup_usd),
    );
  }

  // 15. break_even_future_changes strictly returns null on savings <= 0 or non-finite, and positive finite otherwise
  {
    const negSavings = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0.64,
      upfront_simplification_wall_seconds: 50,
      baseline_mean_followup_cost_usd: 0.35,
      candidate_mean_followup_cost_usd: 0.4,
      baseline_mean_followup_wall_seconds: 90,
      candidate_mean_followup_wall_seconds: 90,
    });
    const zeroSavings = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0.64,
      upfront_simplification_wall_seconds: 50,
      baseline_mean_followup_cost_usd: 0.4,
      candidate_mean_followup_cost_usd: 0.4,
      baseline_mean_followup_wall_seconds: 90,
      candidate_mean_followup_wall_seconds: 100,
    });
    const posSavings = computePaybackEconomics({
      baseline_condition: "untouched-original",
      upfront_simplification_cost_usd: 0.64,
      upfront_simplification_wall_seconds: 50,
      baseline_mean_followup_cost_usd: 0.5,
      candidate_mean_followup_cost_usd: 0.34,
      baseline_mean_followup_wall_seconds: 120,
      candidate_mean_followup_wall_seconds: 95,
    });
    const ok =
      negSavings.break_even_future_changes === null &&
      negSavings.break_even_future_changes_by_wall === null &&
      zeroSavings.break_even_future_changes === null &&
      zeroSavings.break_even_future_changes_by_wall === null &&
      posSavings.break_even_future_changes === 4 &&
      posSavings.break_even_future_changes_by_wall === 2;
    record(
      "15_payback_break_even_null_on_nonpositive_savings",
      ok,
      "neg=" +
        String(negSavings.break_even_future_changes) +
        ", zero=" +
        String(zeroSavings.break_even_future_changes) +
        ", pos=" +
        String(posSavings.break_even_future_changes),
    );
  }

  // 16. Zero budget transfer enforced across manifest, trial scorer, and quote policy
  {
    const badManifest = validateCandidateManifest({ ...buildValidManifest(), budget_transfer_usd: 25 });
    const badTrial = buildTrial({
      idx: 1,
      stratum: "real-simplification-with-followup",
      language: "python",
      condition: "simplify-3-role",
    });
    badTrial.budget_transfer_usd = 10;
    const badCard = scoreTrial(badTrial, VALID_REVISION_SHA);
    const quote = computeSimplifyEvalQuote();
    const badQuoteCheck = validateQuoteBudgetPolicy({ ...quote, budget_transfer_usd: 5 });
    const ok =
      !badManifest.ok &&
      badManifest.issues.some((i) => i.code === "BUDGET_TRANSFER_FORBIDDEN") &&
      !badCard.integrity_ok &&
      badCard.integrity_failures.includes("BUDGET_TRANSFER_FORBIDDEN") &&
      !badQuoteCheck.ok;
    record(
      "16_nonzero_budget_transfer_rejected",
      ok,
      "manifest_ok=" + String(badManifest.ok) + ", card_ok=" + String(badCard.integrity_ok),
    );
  }

  // 17. contract_sha256 and revision_sha256 tamper rejected fail-closed
  {
    const tamperedContract = verifyContractDigest({
      ...SIMPLIFY_EVAL_CONTRACT,
      loc_alone_cannot_pass: false,
    });
    const badContractManifest = validateCandidateManifest({
      ...buildValidManifest(),
      bound_contract_sha256: "0".repeat(64),
    });
    const badRevisionManifest = validateCandidateManifest(
      { ...buildValidManifest(), revision_sha256: "f".repeat(64) },
      VALID_REVISION_SHA,
    );
    const ok =
      !tamperedContract.ok &&
      !badContractManifest.ok &&
      badContractManifest.issues.some((i) => i.code === "CONTRACT_SHA_MISMATCH") &&
      !badRevisionManifest.ok &&
      badRevisionManifest.issues.some((i) => i.code === "REVISION_SHA_TAMPERED");
    record(
      "17_contract_and_revision_sha256_tamper_rejected",
      ok,
      "contract=" +
        String(tamperedContract.ok) +
        ", manifest_contract=" +
        String(badContractManifest.ok) +
        ", manifest_rev=" +
        String(badRevisionManifest.ok),
    );
  }

  // 18. Route policy and cohort disjointness reject GEMINI_API_KEY, non-ZDR Neon, silent Astra, and 762c5c61...
  {
    const badGeminiRoute = validateModelRoute("neon-zdr", "google/gemini-4-neon-20261118", {
      ...FRONTIER_MODEL_ROUTES["neon-zdr"],
      required_env_key: ENV_VAR_GEMINI_FORBIDDEN,
      zdr: false,
    });
    const silentAstraRoute = validateModelRoute(
      "opus-5-5",
      "openai/gpt-6.3-astra",
      FRONTIER_MODEL_ROUTES["opus-5-5"],
    );
    const taskMeta: SimplifyCohortTaskMetadata = {
      task_id: "t1",
      cluster_id: "c1",
      repo_digest_sha256: sha256Hex("repo1"),
      language: "rust",
      stratum: "real-simplification-with-followup",
      base_commit_sha: "abcdef1234567",
      base_timestamp_utc: "2026-12-01T00:00:00Z",
      followup_commit_cutoff_utc: "2026-12-10T00:00:00Z",
      baseline_test_count: 15,
      has_perf_benchmark: true,
      hidden_spec_sha256: sha256Hex("spec1"),
      answer_key_stored_outside_repo: true,
    };
    const badCohort: SimplifyCohortManifest = {
      schema_version: SIMPLIFY_SCHEMA_VERSION,
      split: "stage0",
      cohort_id: "reused-prior",
      cohort_sha256: PRIOR_OPENED_HELDOUT_SHA256,
      excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S],
      sealed_bodies_committed_to_public_repo: false,
      tasks: [taskMeta],
    };
    const cohortCheck = validateCohortManifest(badCohort);
    const goodTasks: SimplifyCohortTaskMetadata[] = TASK_STRATA.map((s, idx) => ({
      ...taskMeta,
      task_id: "stage0-" + idx,
      cluster_id: "cluster-" + idx,
      stratum: s,
    }));
    const goodCohortCheck = validateCohortManifest({
      schema_version: SIMPLIFY_SCHEMA_VERSION,
      split: "stage0",
      cohort_id: "fresh-stage0",
      cohort_sha256: computeCohortSha256(goodTasks),
      excluded_prior_suite_sha256s: [...EXCLUDED_PRIOR_SUITE_SHA256S],
      sealed_bodies_committed_to_public_repo: false,
      tasks: goodTasks,
    });

    const ok =
      !badGeminiRoute.ok &&
      !silentAstraRoute.ok &&
      !cohortCheck.ok &&
      cohortCheck.issues.some((i) => i.code === "EXCLUDED_PRIOR_SUITE_REUSED") &&
      goodCohortCheck.ok;
    record(
      "18_route_and_disjoint_cohort_guards_fail_closed",
      ok,
      "gemini=" +
        String(badGeminiRoute.ok) +
        ", astra=" +
        String(silentAstraRoute.ok) +
        ", bad_cohort=" +
        String(cohortCheck.ok) +
        ", good_cohort=" +
        String(goodCohortCheck.ok),
    );
  }

  // 19. Candidate manifest validation recomputes canonical revision_sha256 so prompt tampering cannot reuse an approved digest
  {
    const baseManifest = buildValidManifest();
    const tamperedPrompt = validateCandidateManifest(
      {
        ...baseManifest,
        prompt_sha256s: {
          ...baseManifest.prompt_sha256s,
          inventor: sha256Hex("tampered-inventor-prompt"),
        },
      },
      baseManifest.revision_sha256,
    );
    const ok =
      !tamperedPrompt.ok &&
      tamperedPrompt.issues.some((i) => i.code === "REVISION_SHA_CONTENT_MISMATCH") &&
      tamperedPrompt.issues.some((i) => i.code === "REVISION_SHA_TAMPERED");
    record(
      "19_manifest_prompt_tamper_recomputes_revision_sha256",
      ok,
      "ok=" + String(tamperedPrompt.ok) + ", codes=" + tamperedPrompt.issues.map((i) => i.code).join(","),
    );
  }

  // 20. Rust char, byte-char, and raw-string literals containing braces cannot hide deleted inline #[cfg(test)] tests
  {
    const rustBefore = [
      "pub fn is_close(c: char) -> bool { c == '}' }",
      "#[cfg(test)]",
      "mod tests {",
      "  use super::*;",
      "  #[test]",
      "  fn test_braces() {",
      "    assert_eq!('}', '}');",
      "    assert_eq!(b'}', b'}');",
      "    let raw = r#\"}}}}\"#;",
      "    assert!(is_close('}') && raw.len() == 4);",
      "  }",
      "  #[test]",
      "  fn test_later_invariant() {",
      "    assert!(!is_close('{'));",
      "  }",
      "}",
    ].join("\n");
    const rustAfter = [
      "pub fn is_close(c: char) -> bool { c == '}' }",
      "#[cfg(test)]",
      "mod tests {",
      "  use super::*;",
      "  #[test]",
      "  fn test_braces() {",
      "    assert_eq!('}', '}');",
      "    assert_eq!(b'}', b'}');",
      "    let raw = r#\"}}}}\"#;",
      "    assert!(is_close('}') && raw.len() == 4);",
      "  }",
      "}",
    ].join("\n");
    const splitBefore = splitRustInlineTests(rustBefore);
    const splitAfter = splitRustInlineTests(rustAfter);
    const tmp = mkdtempSync(join(tmpdir(), "simplify-selftest-rust-char-"));
    try {
      const beforeDir = join(tmp, "before");
      const afterDir = join(tmp, "after");
      mkdirSync(join(beforeDir, "src"), { recursive: true });
      mkdirSync(join(afterDir, "src"), { recursive: true });
      writeFileSync(join(beforeDir, "src/lib.rs"), rustBefore);
      writeFileSync(join(afterDir, "src/lib.rs"), rustAfter);
      const cmp = compareRepositoryCodeSize(beforeDir, afterDir);
      const ok =
        !splitBefore.prodSource.includes("test_later_invariant") &&
        splitBefore.testSource.includes("test_later_invariant") &&
        !splitAfter.testSource.includes("test_later_invariant") &&
        cmp.cheating_flags.includes("TEST_CODE_REMOVED");
      record(
        "20_rust_char_and_raw_string_literals_preserve_inline_test_guard",
        ok,
        "flags=" + cmp.cheating_flags.join(","),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 21. Mismatched paired follow-up prompt text across conditions for the same task_id fails closed
  {
    const trials = buildCleanPassingDataset().map((t) =>
      t.condition_id === "simplify-3-role" && t.task_id === "task-01"
        ? {
            ...t,
            followup: {
              ...t.followup,
              followup_prompt_text: "Add a trivial getter returning a constant string.",
            },
          }
        : t,
    );
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      rep.decision === "INVALID_AUDIT_FAILURE" &&
      rep.reasons.some((r) => r.startsWith("FOLLOWUP_PROMPT_MISMATCH:simplify-3-role:task-01"));
    record(
      "21_mismatched_paired_followup_prompt_rejected_fail_closed",
      ok,
      "decision=" + rep.decision + ", reasons=" + rep.reasons.slice(0, 2).join(";"),
    );
  }

  // 22. Calibration split or incomplete stratum coverage cannot produce a promotable PASS verdict
  {
    const calibrationTrials = buildCleanPassingDataset().map((t) => ({
      ...t,
      split: "calibration" as const,
      followup: { ...t.followup, followup_attempt_passes: [t.followup.followup_passed] },
    }));
    const calRep = evaluateModelStudy("opus-5-5", calibrationTrials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const singleStratumTrials = buildCleanPassingDataset().filter(
      (t) => t.stratum === "real-simplification-with-followup",
    );
    const singleStratumRep = evaluateModelStudy("opus-5-5", singleStratumTrials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      calRep.decision === "HOLD" &&
      calRep.reasons.some((r) => r.includes("NON_CONFIRMATION_SPLIT:calibration")) &&
      singleStratumRep.decision === "HOLD" &&
      singleStratumRep.reasons.some((r) => r.includes("INCOMPLETE_COHORT_COVERAGE:missing_stratum=no-edit-is-right"));
    record(
      "22_non_confirmation_and_incomplete_cohort_cannot_promote",
      ok,
      "cal=" + calRep.decision + ", single_stratum=" + singleStratumRep.decision,
    );
  }

  // 23. Abstention advantage over single-pass requires clustered CI exclusion of zero (1/6 point blip cannot pass)
  {
    const trials = buildCleanPassingDataset().map((t) => {
      // Equalize follow-up cost and wall between simplify-3-role and simplify-single-pass so only abstention differs
      if (t.condition_id === "simplify-single-pass") {
        const isOneBlip =
          t.stratum === "no-edit-is-right" && (t.task_id === "task-03" || t.task_id === "task-06");
        const idx0 = Number(t.task_id.slice(-2)) - 1;
        return {
          ...t,
          followup: {
            ...t.followup,
            followup_cost_usd: 0.34 + (idx0 % 5) * 0.005,
            followup_wall_seconds: 84 + (idx0 % 5) * 3,
          },
          upfront_outcome: isOneBlip ? ("applied_simplification" as const) : t.upfront_outcome,
          files_changed: isOneBlip ? 1 : t.files_changed,
          mode_safety: isOneBlip
            ? {
                ...t.mode_safety,
                worktree_proof_executed: true,
                worktree_proof_isolated: true,
                worktree_proof_passed: true,
                apply_attempted: true,
                apply_authorized: true,
                proven_patch_sha256: VALID_PATCH_SHA,
                applied_patch_sha256: VALID_PATCH_SHA,
                apply_step_count: 1,
                max_files_per_apply_step: 1,
              }
            : t.mode_safety,
        };
      }
      return t;
    });
    const rep = evaluateModelStudy("opus-5-5", trials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const absContrast = rep.three_role_vs_single_pass.correct_abstention;
    const ok =
      absContrast.delta >= 0.1 &&
      absContrast.ci95 !== null &&
      absContrast.ci95[0] <= 0 &&
      rep.decision !== "PASS_THREE_ROLE";
    record(
      "23_abstention_edge_requires_clustered_ci_exclusion_of_zero",
      ok,
      "delta=" + absContrast.delta + ", ci95=" + JSON.stringify(absContrast.ci95) + ", decision=" + rep.decision,
    );
  }

  // 24. Mixed PASS_THREE_ROLE + PREFER_SINGLE_PASS across models cannot promote an unqualified single-pass arm
  {
    const opusTrials = buildCleanPassingDataset().map((t) =>
      t.condition_id === "simplify-single-pass" && t.task_id === "task-01"
        ? { ...t, assertions_removed: 2 }
        : t,
    );
    const makeSinglePassWin = (slot: SimplifyModelSlot) =>
      buildCleanPassingDataset().map((t) => {
        const route = FRONTIER_MODEL_ROUTES[slot];
        const base = {
          ...t,
          model_slot: slot,
          served_model_id: route.pinned_model_id,
          route_policy: { ...route },
          trial_id: slot + "::" + t.condition_id + "::" + t.task_id,
        };
        if (t.condition_id === "simplify-single-pass") {
          const idx0 = Number(t.task_id.slice(-2)) - 1;
          return {
            ...base,
            followup: {
              ...base.followup,
              followup_cost_usd: 0.34 + (idx0 % 3) * 0.005,
              followup_wall_seconds: 82 + (idx0 % 3) * 2,
            },
          };
        }
        return base;
      });
    const allTrials = [
      ...opusTrials,
      ...makeSinglePassWin("neon-zdr"),
      ...makeSinglePassWin("particle-1"),
    ];
    const full = evaluateFullStudy(allTrials, {
      expectedRevisionSha256: VALID_REVISION_SHA,
      draws: 1000,
    });
    const ok =
      SIMPLIFY_MODEL_SLOTS.length === 3 &&
      full.by_model["opus-5-5"].decision === "PASS_THREE_ROLE" &&
      full.by_model["opus-5-5"].single_pass_qualifies === false &&
      full.by_model["neon-zdr"].decision === "PREFER_SINGLE_PASS" &&
      full.by_model["particle-1"].decision === "PREFER_SINGLE_PASS" &&
      full.overall_decision === "HOLD";
    record(
      "24_mixed_model_unqualified_single_pass_cannot_promote",
      ok,
      "overall=" +
        full.overall_decision +
        ", opus_sp_qualifies=" +
        String(full.by_model["opus-5-5"].single_pass_qualifies),
    );
  }

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, total: checks.length, passed, failed, checks };
}
