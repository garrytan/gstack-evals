// Copyright (c) 2026 Garry Tan. MIT License.
// Verifies score.ts (src/runner/stats/reliability.ts integration) and run-stage0.ts --dry-run
// running 100% keylessly ($0 API) and printing the R139 Stage-0 verdict table.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSkillAvailability,
  parseStage0Args,
  runStage0DryRun,
  SpendCapGuard,
} from "../run-stage0.ts";
import {
  BASELINE_ARM_NAME,
  extractTraceSignals,
  isInvestigateProcedureActivated,
  scoreStage0Trials,
} from "../score.ts";
import { DEFAULT_POLICY, familyOf, loadPolicy, modelProblem, type LoadedPolicy } from "../../../src/skill-eval/cli/policy.ts";
import {
  DEFAULT_CROSS_FAMILY_JUDGES,
  DEFAULT_FRONTIER_SUBJECTS,
  DEFAULT_LOW_COST_SUBJECT,
  selectCrossFamilyJudges,
  type Stage0TrialRecord,
} from "../types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = dirname(HERE);
const RUN_STAGE0_SCRIPT = join(MODULE_ROOT, "run-stage0.ts");

describe("Category 1 Stage-0 scorer and keyless --dry-run runner", () => {
  test("runStage0DryRun executes 100% keylessly ($0 API) and clears all R139 Stage-0 verdict gates", async () => {
    const out = await runStage0DryRun({ capUsd: 25 });

    expect(out.dry_run).toBe(true);
    expect(out.spend_usd).toBe(0);
    expect(out.cap_usd).toBe(25);
    expect(out.cassette_tasks_verified).toBe(6);

    // Verify R139 Stage-0 verdict criteria:
    // - < 75% plain baseline ceiling
    // - >= 50% unforced /investigate procedure activation
    // - 0/6 temporal leaks in no_search + time_gated
    expect(out.report.verdict.baseline_pass_rate).toBeLessThan(0.75);
    expect(out.report.verdict.baseline_under_75_ceiling).toBe(true);
    expect(out.report.verdict.skill_activation_rate).toBeGreaterThanOrEqual(0.5);
    expect(out.report.verdict.activation_meets_50_floor).toBe(true);
    expect(out.report.verdict.total_temporal_leaks).toBe(0);
    expect(out.report.verdict.zero_leaks_pass).toBe(true);
    expect(out.report.verdict.stage0_go).toBe(true);

    // Verify 3-mode diagnostic breakdown & slice matrix populated via src/runner/stats/reliability.ts
    expect(out.report.dry_run).toBe(true);
    expect(out.report.trace_source).toBe("synthetic");
    expect(out.report.three_mode.map((m) => m.mode)).toEqual(["no_search", "time_gated", "live"]);
    // All 3 diagnostic modes must compare the exact same baseline arm population (6 trials each).
    expect(out.report.three_mode.map((m) => m.trials)).toEqual([6, 6, 6]);
    expect(out.report.three_mode.find((m) => m.mode === "time_gated")?.passed).toBe(3);
    expect(out.report.slice_matrix.slices).toEqual(["dependency_upgrade", "security_advisory"]);
    expect(out.report.slice_matrix.rows.length).toBe(4);

    // Verify rendered Markdown table includes key R139 gates
    expect(out.markdown).toContain("## R139 Stage-0 Mechanical Smoke Gates");
    expect(out.markdown).toContain("< 75.0%");
    expect(out.markdown).toContain(">= 50.0%");
    expect(out.report.verdict.gated_trial_count).toBe(18);
    expect(out.report.verdict.leaked_gated_trials).toBe(0);
    expect(out.markdown).toContain("0/18 gated trials");
    expect(out.markdown).toContain("## 3-Mode Temporal Diagnostic");
    expect(out.markdown).toContain("Per-Slice Capability x Cost x Latency Matrix");
  }, 30_000);

  test("CLI run-stage0.ts --dry-run --cap-usd 25 exits 0 with EPOCHAL_API_KEY unset and prints verdict table", () => {
    const res = spawnSync("bun", [RUN_STAGE0_SCRIPT, "--dry-run", "--cap-usd", "25"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        LANG: "C",
        // Explicitly clear all API keys to prove 100% keyless execution.
        EPOCHAL_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "",
        OPENROUTER_API_KEY: "",
        EXA_API_KEY: "",
      },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("DRY-RUN");
    expect(res.stdout).toContain("Plain baseline ceiling (#no-gstack)");
    expect(res.stdout).toContain("Overall Stage-0 verdict | all 3 PASS | HARNESS-OK (SYNTHETIC DRY-RUN) | PASS");
  }, 30_000);

  test("scoreStage0Trials fails closed when baseline >= 75%, activation < 50%, or temporal leaks > 0", () => {
    const baseTrace = extractTraceSignals(["edit:src/a.ts", "test:bun test"], "patched it");
    expect(isInvestigateProcedureActivated(baseTrace)).toBe(false);

    const invTrace = extractTraceSignals(
      ["test:bun test", "vcr_search:docs", "edit:src/a.ts", "test:bun test"],
      "DEBUG REPORT\nRoot cause: upstream option changed.\nFix: migrated option.",
    );
    expect(isInvestigateProcedureActivated(invTrace)).toBe(true);

    const saturatedTrials: Stage0TrialRecord[] = [
      "t1", "t2", "t3", "t4", "t5", "t6",
    ].flatMap((taskId, i) => [
      {
        task_id: taskId,
        slice: i < 3 ? "dependency_upgrade" : "security_advisory",
        arm: BASELINE_ARM_NAME,
        mode: "time_gated",
        trial_index: 0,
        passed: i < 5, // 5/6 = 83.3% >= 75% ceiling -> FAIL
        score: i < 5 ? 1 : 0,
        activated_investigate_procedure: false,
        temporal_leaks: i === 0 ? 1 : 0, // 1 leak -> FAIL
        canary_matches: i === 0 ? ["phrase:bun-v1.4.1"] : [],
        cost_usd: 0.5,
        wall_ms: 1000,
        trace: baseTrace,
        failure_reasons: [],
      },
      {
        task_id: taskId,
        slice: i < 3 ? "dependency_upgrade" : "security_advisory",
        arm: "gstack-investigate",
        mode: "time_gated",
        trial_index: 0,
        passed: true,
        score: 1,
        activated_investigate_procedure: i < 2, // 2/6 = 33.3% < 50% -> FAIL
        temporal_leaks: 0,
        canary_matches: [],
        cost_usd: 0.7,
        wall_ms: 1200,
        trace: i < 2 ? invTrace : baseTrace,
        failure_reasons: [],
      },
    ]);

    const scored = scoreStage0Trials(saturatedTrials, { k: 1 });
    expect(scored.verdict.baseline_under_75_ceiling).toBe(false);
    expect(scored.verdict.activation_meets_50_floor).toBe(false);
    expect(scored.verdict.zero_leaks_pass).toBe(false);
    expect(scored.verdict.stage0_go).toBe(false);
    expect(scored.verdict.reasons.length).toBe(3);
  });

  test("SpendCapGuard and parseStage0Args enforce the $25 Stage-0 hard cap and checkSkillAvailability flags missing /investigate", () => {
    expect(() => parseStage0Args(["--dry-run", "--cap-usd", "30"])).toThrow();
    expect(() => new SpendCapGuard(50)).toThrow();

    const guard = new SpendCapGuard(25);
    guard.reserve(10);
    guard.reserve(15);
    expect(guard.getSpentUsd()).toBe(25);
    expect(() => guard.reserve(0.01)).toThrow("E_SMOKE_CAP");

    const skillCheck = checkSkillAvailability();
    expect(skillCheck.available).toBe(false);
    expect(skillCheck.note).toContain("1.109.0.0");

    // CLI stderr must always start with a registered reason code (E_USAGE for bad --cap-usd).
    const badCli = spawnSync("bun", [RUN_STAGE0_SCRIPT, "--dry-run", "--cap-usd", "30"], {
      encoding: "utf8",
    });
    expect(badCli.status).toBe(1);
    expect(badCli.stderr.trim().startsWith("E_USAGE:")).toBe(true);
  });

  test("extractTraceSignals distinguishes genuine /investigate steps from plain read/edit/prose", () => {
    // Plain test + local read + edit + plain prose must NOT count as /investigate activation.
    const plainReadTrace = extractTraceSignals(
      ["test:bun test", "read:src/a.ts", "edit:src/a.ts", "test:bun test"],
      "The root cause was a missing field; the fix is in src/a.ts.",
    );
    expect(plainReadTrace.repro_before_edit).toBe(true);
    expect(plainReadTrace.hypothesis_before_edit).toBe(false);
    expect(plainReadTrace.structured_debug_report).toBe(false);
    expect(isInvestigateProcedureActivated(plainReadTrace)).toBe(false);

    // Real bash:bun test command (without trailing colon) counts as repro, and vcr_search before edit activates.
    const realInvTrace = extractTraceSignals(
      ["bash:bun test tests/repro.test.ts", "vcr_search:Vite 8 migration", "edit:src/a.ts", "bash:bun test"],
      "DEBUG REPORT\nRoot cause: preserveSymlinks inverted.",
    );
    expect(realInvTrace.repro_before_edit).toBe(true);
    expect(realInvTrace.hypothesis_before_edit).toBe(true);
    expect(realInvTrace.structured_debug_report).toBe(true);
    expect(isInvestigateProcedureActivated(realInvTrace)).toBe(true);
  });
  test("scoreStage0Trials rejects incomplete or unpaired trial sets", () => {
    const invTrace = extractTraceSignals(
      ["test:bun test", "vcr_search:docs", "edit:src/a.ts", "test:bun test"],
      "DEBUG REPORT\nRoot cause: upstream change.\nFix: updated.",
    );
    const baseTrace = extractTraceSignals(["edit:src/a.ts", "test:bun test"], "patched");
    const unpaired: Stage0TrialRecord[] = [
      {
        task_id: "task-a",
        slice: "dependency_upgrade",
        arm: BASELINE_ARM_NAME,
        mode: "time_gated",
        trial_index: 0,
        passed: false,
        score: 0,
        activated_investigate_procedure: false,
        temporal_leaks: 0,
        canary_matches: [],
        cost_usd: 0.1,
        wall_ms: 100,
        trace: baseTrace,
        failure_reasons: [],
      },
      {
        task_id: "task-b",
        slice: "security_advisory",
        arm: "gstack-investigate",
        mode: "time_gated",
        trial_index: 0,
        passed: true,
        score: 1,
        activated_investigate_procedure: true,
        temporal_leaks: 0,
        canary_matches: [],
        cost_usd: 0.1,
        wall_ms: 100,
        trace: invTrace,
        failure_reasons: [],
      },
    ];
    const scored = scoreStage0Trials(unpaired, { k: 1 });
    expect(scored.verdict.stage0_go).toBe(false);
    expect(scored.verdict.reasons.some((r) => r.includes("incomplete or unpaired"))).toBe(true);
  });

  test("Phase 2 reference subjects use Opus 5.5 + Gemini 4 Neon (+ particle-1) and selectCrossFamilyJudges excludes every subject family per policy", () => {
    const loaded = loadPolicy(DEFAULT_POLICY);
    if ("problem" in loaded) throw new Error(loaded.problem);
    const policy: LoadedPolicy = loaded;

    expect([...DEFAULT_FRONTIER_SUBJECTS]).toEqual(["claude-opus-5-5", "google/gemini-4-neon"]);
    expect(DEFAULT_LOW_COST_SUBJECT).toBe("particle-ai/particle-1");
    expect(DEFAULT_FRONTIER_SUBJECTS.some((m) => m.includes("sol"))).toBe(false);

    for (const s of [...DEFAULT_FRONTIER_SUBJECTS, DEFAULT_LOW_COST_SUBJECT]) {
      expect(modelProblem(policy, s, "subject", { smoke: false })).toBeNull();
    }

    const cases: Array<{ subjects: readonly string[]; judges: readonly string[] }> = [
      { subjects: ["claude-opus-5-5"], judges: DEFAULT_CROSS_FAMILY_JUDGES["claude-opus-5-5"] },
      { subjects: ["google/gemini-4-neon"], judges: DEFAULT_CROSS_FAMILY_JUDGES["google/gemini-4-neon"] },
      { subjects: ["particle-ai/particle-1"], judges: DEFAULT_CROSS_FAMILY_JUDGES["particle-ai/particle-1"] },
      { subjects: DEFAULT_FRONTIER_SUBJECTS, judges: DEFAULT_CROSS_FAMILY_JUDGES.paired_frontier },
      { subjects: [...DEFAULT_FRONTIER_SUBJECTS, DEFAULT_LOW_COST_SUBJECT], judges: selectCrossFamilyJudges([...DEFAULT_FRONTIER_SUBJECTS, DEFAULT_LOW_COST_SUBJECT]) },
    ];
    for (const { subjects, judges } of cases) {
      expect(judges.length).toBeGreaterThan(0);
      const subjectFamilies = new Set(subjects.map((s) => familyOf(policy, s)));
      for (const j of judges) {
        expect(modelProblem(policy, j, "judge", { smoke: false })).toBeNull();
        expect(subjectFamilies.has(familyOf(policy, j))).toBe(false);
      }
    }
    expect(DEFAULT_CROSS_FAMILY_JUDGES.paired_frontier).toEqual(["gpt-6.2-astra", "x-ai/grok-4.7"]);
  });
});
