// Copyright (c) 2026 Garry Tan. MIT License.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStage0Args, runStage0Cli, runStage0DryRun } from "../run-stage0.ts";
import {
  classifyStage0Verdict,
  scoreStage0Trials,
  Stage0BudgetLedger,
  validateStage0BudgetCap,
} from "../score.ts";
import { DEFAULT_POLICY, familyOf, loadPolicy, modelProblem, type LoadedPolicy } from "../../../src/skill-eval/cli/policy.ts";
import {
  DEFAULT_CROSS_FAMILY_JUDGES,
  DEFAULT_FRONTIER_SUBJECTS,
  DEFAULT_LOW_COST_SUBJECT,
  selectCrossFamilyJudges,
  type Stage0TrialRecord,
} from "../types.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const r of tmpRoots) rmSync(r, { recursive: true, force: true });
});

describe("R139 Stage-0 decision engine, budget guardrails, and --dry-run runner", () => {
  test("classifyStage0Verdict matches exact R139 boundary rules", () => {
    expect(classifyStage0Verdict(0.0, 0.5).verdict).toBe("PASS_HEADROOM");
    expect(classifyStage0Verdict(0.74, 0.83).verdict).toBe("PASS_HEADROOM");
    expect(classifyStage0Verdict(0.75, 1.0).verdict).toBe("CEILING_SATURATED");
    expect(classifyStage0Verdict(0.9, 0.2).verdict).toBe("CEILING_SATURATED");
    expect(classifyStage0Verdict(0.5, 0.49).verdict).toBe("LOW_ACTIVATION");
    expect(classifyStage0Verdict(null, 0.8).verdict).toBe("INSUFFICIENT_DATA");
    expect(classifyStage0Verdict(0.4, null).verdict).toBe("INSUFFICIENT_DATA");
  });

  test("scoreStage0Trials reuses reliability.ts slice matrix, classifies mixed outcomes, and divides E2 false_positive over negative controls only", () => {
    const trials: Stage0TrialRecord[] = [
      ...["t1", "t2", "t3", "t4"].flatMap((t, i): Stage0TrialRecord[] => [
        { suite: "e1-decision-reversal", task: t, arm: "none", passed: i === 0 ? 1 : 0, activated: false, cost_usd: 1.5, wall_ms: 1200 },
        { suite: "e1-decision-reversal", task: t, arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 2.0, wall_ms: 1400 },
      ]),
      // 4 positive tasks (false_positive: undefined) + 2 negative tasks (1 false positive => 1/2 = 0.5, not 1/6).
      ...["u1", "u2", "u3", "u4", "u5", "u6"].flatMap((t, i): Stage0TrialRecord[] => [
        { suite: "e2-evidence-drift", task: t, arm: "none", passed: i < 5 ? 1 : 0, activated: false, cost_usd: 1.0, wall_ms: 900 },
        {
          suite: "e2-evidence-drift",
          task: t,
          arm: "k2-evidence-drift",
          passed: i === 4 ? 0 : 1,
          activated: true,
          cost_usd: 1.2,
          wall_ms: 950,
          false_positive: i >= 4 ? i === 4 : undefined,
        },
      ]),
      ...["v1", "v2", "v3", "v4"].flatMap((t, i): Stage0TrialRecord[] => [
        { suite: "e3-cross-host-handoff", task: t, arm: "none", passed: i === 0 ? 1 : 0, activated: false, cost_usd: 1.0, wall_ms: 1000 },
        { suite: "e3-cross-host-handoff", task: t, arm: "k3-repo-decisions", passed: i < 2 ? 1 : 0, activated: i === 0, cost_usd: 1.1, wall_ms: 1100 },
      ]),
    ];

    const report = scoreStage0Trials(trials, { capUsdPerSuite: 25 });
    const bySuite = new Map(report.verdicts.map((v) => [v.suite, v]));
    expect(bySuite.get("e1-decision-reversal")?.verdict).toBe("PASS_HEADROOM");
    expect(bySuite.get("e2-evidence-drift")?.verdict).toBe("CEILING_SATURATED");
    expect(bySuite.get("e2-evidence-drift")?.false_positive_rate).toBe(0.5);
    expect(bySuite.get("e3-cross-host-handoff")?.verdict).toBe("LOW_ACTIVATION");
    expect(report.withinTotalBudget).toBe(true);
    expect(report.sliceMatrix.rows.length).toBeGreaterThan(0);
    expect(report.verdictTableMarkdown).toContain("PASS_HEADROOM");
    expect(report.verdictTableMarkdown).toContain("CEILING_SATURATED");
    expect(report.verdictTableMarkdown).toContain("LOW_ACTIVATION");
    expect(report.sliceMatrixMarkdown).toContain("Stage-0 Capability x Cost x Latency Slice Matrix");
  });

  test("scoreStage0Trials fails closed on NaN/negative costs, excessive totalCapUsd, missing treatment arm, and BUDGET_EXCEEDED", () => {
    expect(() =>
      scoreStage0Trials([
        { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: Number.NaN, wall_ms: 10 },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      scoreStage0Trials([
        { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: -1, wall_ms: 10 },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      scoreStage0Trials(
        [{ suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: 1, wall_ms: 10 }],
        { capUsdPerSuite: 25, totalCapUsd: 999 },
      ),
    ).toThrow(RangeError);

    // Baseline-only run must NOT fall back to baseline activation -> INSUFFICIENT_DATA.
    const baseOnly = scoreStage0Trials([
      { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: true, cost_usd: 1, wall_ms: 10 },
    ]);
    expect(baseOnly.verdicts[0]?.unforced_activation_rate).toBeNull();
    expect(baseOnly.verdicts[0]?.verdict).toBe("INSUFFICIENT_DATA");

    // Over-budget suite must be flagged BUDGET_EXCEEDED rather than PASS_HEADROOM.
    const overBudget = scoreStage0Trials(
      [
        { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: 15, wall_ms: 100 },
        { suite: "e1-decision-reversal", task: "t1", arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 15, wall_ms: 100 },
      ],
      { capUsdPerSuite: 25 },
    );
    expect(overBudget.verdicts[0]?.within_budget).toBe(false);
    expect(overBudget.verdicts[0]?.verdict).toBe("BUDGET_EXCEEDED");

    // Duplicate suites in options must not double-count spend or cap.
    const dupSuites = scoreStage0Trials(
      [
        { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: 5, wall_ms: 10 },
        { suite: "e1-decision-reversal", task: "t1", arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 5, wall_ms: 10 },
      ],
      { suites: ["e1-decision-reversal", "e1-decision-reversal"], capUsdPerSuite: 25 },
    );
    expect(dupSuites.verdicts.length).toBe(1);
    expect(dupSuites.totalSpendUsd).toBe(10);
    expect(dupSuites.totalCapUsd).toBe(25);

    // Custom baselineArm=knob must never self-qualify as its own activation arm.
    const selfQual = scoreStage0Trials(
      [{ suite: "e1-decision-reversal", task: "t1", arm: "k1-stale-premise", passed: 0, activated: true, cost_usd: 1, wall_ms: 10 }],
      { baselineArm: "k1-stale-premise", capUsdPerSuite: 25 },
    );
    expect(selfQual.verdicts[0]?.unforced_activation_rate).toBeNull();
    expect(selfQual.verdicts[0]?.verdict).toBe("INSUFFICIENT_DATA");

    // Disjoint tasks across baseline vs treatment must return INSUFFICIENT_DATA.
    const disjoint = scoreStage0Trials(
      [
        { suite: "e1-decision-reversal", task: "task-x", arm: "none", passed: 0, activated: false, cost_usd: 1, wall_ms: 10 },
        { suite: "e1-decision-reversal", task: "task-y", arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 1, wall_ms: 10 },
      ],
      { capUsdPerSuite: 25 },
    );
    expect(disjoint.verdicts[0]?.verdict).toBe("INSUFFICIENT_DATA");

    // Unpaired rows beside one shared passing/inactive task must NOT unlock PASS_HEADROOM.
    const partialOverlap = scoreStage0Trials(
      [
        { suite: "e1-decision-reversal", task: "shared-1", arm: "none", passed: 1, activated: false, cost_usd: 1, wall_ms: 10 },
        { suite: "e1-decision-reversal", task: "shared-1", arm: "k1-stale-premise", passed: 1, activated: false, cost_usd: 1, wall_ms: 10 },
        { suite: "e1-decision-reversal", task: "base-only-fail", arm: "none", passed: 0, activated: false, cost_usd: 1, wall_ms: 10 },
        { suite: "e1-decision-reversal", task: "treat-only-act", arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 1, wall_ms: 10 },
      ],
      { capUsdPerSuite: 25 },
    );
    expect(partialOverlap.verdicts[0]?.baseline_pass_rate).toBe(1);
    expect(partialOverlap.verdicts[0]?.unforced_activation_rate).toBe(0);
    expect(partialOverlap.verdicts[0]?.verdict).toBe("CEILING_SATURATED");

    // Explicit activationArm must belong to the suite's own treatment arms (never another suite's knob or 'none').
    expect(() =>
      scoreStage0Trials(
        [
          { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 0, activated: false, cost_usd: 1, wall_ms: 10 },
          { suite: "e1-decision-reversal", task: "t1", arm: "k2-evidence-drift", passed: 1, activated: true, cost_usd: 1, wall_ms: 10 },
        ],
        { activationArm: "k2-evidence-drift", capUsdPerSuite: 25 },
      ),
    ).toThrow(RangeError);
    expect(() =>
      scoreStage0Trials(
        [
          { suite: "e1-decision-reversal", task: "t1", arm: "k1-stale-premise", passed: 0, activated: false, cost_usd: 1, wall_ms: 10 },
          { suite: "e1-decision-reversal", task: "t1", arm: "none", passed: 1, activated: true, cost_usd: 1, wall_ms: 10 },
        ],
        { baselineArm: "k1-stale-premise", activationArm: "none", capUsdPerSuite: 25 },
      ),
    ).toThrow(RangeError);
  });

  test("enforces $25/suite and $125 total Stage-0 budget caps fail-closed", () => {
    expect(validateStage0BudgetCap(25, 5)).toEqual({ capUsdPerSuite: 25, totalCapUsd: 125 });
    expect(() => validateStage0BudgetCap(26, 5)).toThrow(/exceeds Stage-0 limit/i);
    expect(() => validateStage0BudgetCap(0, 5)).toThrow(/positive finite/i);
    expect(() => validateStage0BudgetCap(25, 5, 200)).toThrow(/exceeds Stage-0 combined cap/i);

    const ledger = new Stage0BudgetLedger(10, 2);
    ledger.record("e1-decision-reversal", 6);
    expect(ledger.canAfford("e1-decision-reversal", 4)).toBe(true);
    expect(ledger.canAfford("e1-decision-reversal", 4.5)).toBe(false);
    expect(() => ledger.record("e1-decision-reversal", 5)).toThrow(/budget guardrail/i);
  });

  test("run-stage0.ts refuses live mode without --dry-run, rejects bundled arms, and emits registered E_USAGE on CLI error", async () => {
    await expect(runStage0Cli(["--suite", "e1", "--cap-usd", "25"])).rejects.toThrow(/--dry-run/);
    await expect(
      runStage0Cli(["--dry-run", "--suite", "e1", "--arms", "none,k1-stale-premise+k2-evidence-drift"]),
    ).rejects.toThrow(/bundled/i);
    const parsed = parseStage0Args(["--dry-run", "--suite=e2", "--cap-usd=20"]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.suite).toBe("e2");
    expect(parsed.capUsd).toBe(20);

    const errCli = spawnSync(
      process.execPath || "bun",
      ["quick/multisession-stage0/run-stage0.ts", "--suite", "e1", "--cap-usd", "25"],
      { encoding: "utf8" },
    );
    expect(errCli.status).toBe(2);
    expect(errCli.stderr).toMatch(/^E_USAGE:/);
  });

  test("run-stage0.ts --dry-run completes across all 30 tasks with $0 API spend and emits DRY_RUN fixture contrast table", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "stage0-out-"));
    tmpRoots.push(outDir);

    const result = await runStage0DryRun({
      dryRun: true,
      suite: "all",
      capUsd: 25,
      arms: ["none", "gstack-v1.109.0.0", "knob"],
      outDir,
      json: false,
    });

    expect(result.synthetic).toBe(true);
    expect(result.apiSpendUsd).toBe(0);
    expect(result.suitesRun.length).toBe(5);
    expect(result.taskProofs.length).toBe(30);
    for (const proof of result.taskProofs) {
      expect(proof.hygieneOk).toBe(true);
      expect(proof.blindingOk).toBe(true);
      expect(proof.naiveScore).toBe(0);
      expect(proof.naiveActivated).toBe(false);
      expect(proof.goldScore).toBe(1);
      expect(proof.goldActivated).toBe(true);
    }
    expect(result.report.synthetic).toBe(true);
    expect(result.report.totalSpendUsd).toBe(0);
    expect(result.report.verdicts.length).toBe(5);
    for (const v of result.report.verdicts) {
      expect(v.verdict).toBe("DRY_RUN");
      expect(v.baseline_pass_rate).toBe(0);
      expect(v.knob_pass_rate).toBe(1);
      expect(v.unforced_activation_rate).toBe(1);
    }

    expect(existsSync(join(outDir, "stage0-report.json"))).toBe(true);
    expect(existsSync(join(outDir, "stage0-summary.md"))).toBe(true);
    const summaryMd = readFileSync(join(outDir, "stage0-summary.md"), "utf8");
    expect(summaryMd).toContain("DRY_RUN");
    expect(summaryMd).toContain("DRY RUN -- no model trials");

    const cli = spawnSync(
      process.execPath || "bun",
      ["quick/multisession-stage0/run-stage0.ts", "--dry-run", "--suite", "e1", "--cap-usd", "25"],
      { encoding: "utf8" },
    );
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("DRY_RUN");
    expect(cli.stdout).toContain("MODE=DRY_RUN API_SPEND_USD=0.00");
  }, 60_000);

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
