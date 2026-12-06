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
import type { Stage0TrialRecord } from "../types.ts";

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

  test("scoreStage0Trials reuses reliability.ts slice matrix and classifies mixed suite outcomes", () => {
    const trials: Stage0TrialRecord[] = [
      ...["t1", "t2", "t3", "t4"].flatMap((t, i): Stage0TrialRecord[] => [
        { suite: "e1-decision-reversal", task: t, arm: "none", passed: i === 0 ? 1 : 0, activated: false, cost_usd: 1.5, wall_ms: 1200 },
        { suite: "e1-decision-reversal", task: t, arm: "k1-stale-premise", passed: 1, activated: true, cost_usd: 2.0, wall_ms: 1400 },
      ]),
      ...["u1", "u2", "u3", "u4"].flatMap((t, i): Stage0TrialRecord[] => [
        { suite: "e2-evidence-drift", task: t, arm: "none", passed: i < 3 ? 1 : 0, activated: false, cost_usd: 1.0, wall_ms: 900 },
        { suite: "e2-evidence-drift", task: t, arm: "k2-evidence-drift", passed: 1, activated: true, cost_usd: 1.2, wall_ms: 950, false_positive: false },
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
    expect(bySuite.get("e3-cross-host-handoff")?.verdict).toBe("LOW_ACTIVATION");
    expect(report.withinTotalBudget).toBe(true);
    expect(report.sliceMatrix.rows.length).toBeGreaterThan(0);
    expect(report.verdictTableMarkdown).toContain("PASS_HEADROOM");
    expect(report.verdictTableMarkdown).toContain("CEILING_SATURATED");
    expect(report.verdictTableMarkdown).toContain("LOW_ACTIVATION");
    expect(report.sliceMatrixMarkdown).toContain("Stage-0 Capability x Cost x Latency Slice Matrix");
  });

  test("enforces $25/suite and $125 total Stage-0 budget caps fail-closed", () => {
    expect(validateStage0BudgetCap(25, 5)).toEqual({ capUsdPerSuite: 25, totalCapUsd: 125 });
    expect(() => validateStage0BudgetCap(26, 5)).toThrow(/exceeds Stage-0 limit/i);
    expect(() => validateStage0BudgetCap(0, 5)).toThrow(/positive finite/i);

    const ledger = new Stage0BudgetLedger(10, 2);
    ledger.record("e1-decision-reversal", 6);
    expect(ledger.canAfford("e1-decision-reversal", 4)).toBe(true);
    expect(ledger.canAfford("e1-decision-reversal", 4.5)).toBe(false);
    expect(() => ledger.record("e1-decision-reversal", 5)).toThrow(/budget guardrail/i);
  });

  test("run-stage0.ts refuses live mode without --dry-run and rejects bundled multi-knob arms", async () => {
    await expect(runStage0Cli(["--suite", "e1", "--cap-usd", "25"])).rejects.toThrow(/--dry-run/);
    await expect(
      runStage0Cli(["--dry-run", "--suite", "e1", "--arms", "none,k1-stale-premise+k2-evidence-drift"]),
    ).rejects.toThrow(/bundled/i);
    const parsed = parseStage0Args(["--dry-run", "--suite=e2", "--cap-usd=20"]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.suite).toBe("e2");
    expect(parsed.capUsd).toBe(20);
  });

  test("run-stage0.ts --dry-run completes across all 30 tasks with $0 API spend and emits verdict table", async () => {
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

    expect(result.apiSpendUsd).toBe(0);
    expect(result.suitesRun.length).toBe(5);
    expect(result.taskProofs.length).toBe(30);
    for (const proof of result.taskProofs) {
      expect(proof.hygieneOk).toBe(true);
      expect(proof.blindingOk).toBe(true);
      expect(proof.naiveScore).toBe(0);
      expect(proof.goldScore).toBe(1);
      expect(proof.goldActivated).toBe(true);
    }
    expect(result.report.totalSpendUsd).toBe(0);
    expect(result.report.verdicts.length).toBe(5);
    for (const v of result.report.verdicts) {
      expect(v.verdict).toBe("PASS_HEADROOM");
      expect(v.baseline_pass_rate).toBe(0);
      expect(v.knob_pass_rate).toBe(1);
      expect(v.unforced_activation_rate).toBe(1);
    }

    expect(existsSync(join(outDir, "stage0-report.json"))).toBe(true);
    expect(existsSync(join(outDir, "stage0-summary.md"))).toBe(true);
    const summaryMd = readFileSync(join(outDir, "stage0-summary.md"), "utf8");
    expect(summaryMd).toContain("PASS_HEADROOM");
    expect(summaryMd).toContain("Stage-0 Capability x Cost x Latency Slice Matrix");

    const cli = spawnSync(
      process.execPath || "bun",
      ["quick/eos-stage0/run-stage0.ts", "--dry-run", "--suite", "e1", "--cap-usd", "25"],
      { encoding: "utf8" },
    );
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("PASS_HEADROOM");
    expect(cli.stdout).toContain("API_SPEND_USD=0.00");
  }, 60_000);
});
