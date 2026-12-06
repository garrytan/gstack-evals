#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// Stage-0 mechanical smoke CLI runner supporting keyless --dry-run verification ($0 API spend)
// and strict $25/suite ($125 total) budget guardrails.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditCandidateBlinding } from "./blinding.ts";
import { assertSingleKnobIsolation } from "./knobs/index.ts";
import { materializeTaskRepo } from "./materialize.ts";
import {
  scoreStage0Trials,
  Stage0BudgetLedger,
  validateStage0BudgetCap,
  type Stage0Report,
} from "./score.ts";
import { resolveSuiteSelection } from "./suites/index.ts";
import {
  GSTACK_BASELINE_COMMIT,
  GSTACK_BASELINE_PIN,
  STAGE0_MAX_CAP_PER_SUITE_USD,
  type ArmId,
  type GradeResult,
  type Stage0TrialRecord,
  type SuiteModule,
} from "./types.ts";

export interface Stage0CliArgs {
  dryRun: boolean;
  suite: string;
  capUsd: number;
  arms: string[];
  outDir: string | null;
  json: boolean;
}

export interface DryRunTaskProof {
  suite: string;
  taskId: string;
  hygieneOk: boolean;
  blindingOk: boolean;
  naiveScore: 0 | 1;
  goldScore: 0 | 1;
  goldActivated: boolean;
}

export interface Stage0RunResult {
  mode: "dry-run";
  gstackPin: string;
  gstackCommit: string;
  apiSpendUsd: 0;
  suitesRun: string[];
  taskProofs: DryRunTaskProof[];
  report: Stage0Report;
}

export function parseStage0Args(argv: readonly string[]): Stage0CliArgs {
  let dryRun = false;
  let suite = "all";
  let capUsd = STAGE0_MAX_CAP_PER_SUITE_USD;
  let arms = ["none", "gstack-v1.109.0.0", "knob"];
  let outDir: string | null = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--suite") {
      const next = argv[++i];
      if (!next) throw new Error("--suite requires a value (e1..e5 or all)");
      suite = next;
    } else if (arg.startsWith("--suite=")) {
      suite = arg.slice("--suite=".length);
    } else if (arg === "--cap-usd") {
      const next = argv[++i];
      if (!next) throw new Error("--cap-usd requires a numeric value");
      capUsd = Number(next);
    } else if (arg.startsWith("--cap-usd=")) {
      capUsd = Number(arg.slice("--cap-usd=".length));
    } else if (arg === "--arms") {
      const next = argv[++i];
      if (!next) throw new Error("--arms requires a comma-separated list");
      arms = next.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith("--arms=")) {
      arms = arg.slice("--arms=".length).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("--out requires a directory path");
      outDir = next;
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: bun quick/eos-stage0/run-stage0.ts [options]",
          "",
          "Options:",
          "  --dry-run                Run keyless offline verification ($0 API spend)",
          "  --suite <e1..e5|all>     Suites to run (default: all)",
          "  --cap-usd <n>            Per-suite USD cap (default: 25, max: 25)",
          "  --arms <list>            Comma-separated arms (default: none,gstack-v1.109.0.0,knob)",
          "  --out <dir>              Optional directory for JSON and Markdown artifacts",
          "  --json                   Print machine-readable JSON summary to stdout",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error("Unknown argument: " + arg);
    }
  }

  return { dryRun, suite, capUsd, arms, outDir, json };
}

/**
 * Execute keyless Stage-0 dry-run: materializes every selected task through
 * sandbox-hygiene, runs candidate-side blinding audits, grades both naive (0) and
 * gold (1) references, enforces single-knob isolation & budget guardrails, and
 * computes the R139 verdict table + reliability slice matrix with $0 API spend.
 */
export async function runStage0DryRun(args: Stage0CliArgs): Promise<Stage0RunResult> {
  const suites: SuiteModule[] = resolveSuiteSelection(args.suite);
  const { capUsdPerSuite, totalCapUsd } = validateStage0BudgetCap(args.capUsd, suites.length);
  const ledger = new Stage0BudgetLedger(capUsdPerSuite, suites.length);

  // Enforce strict single-knob isolation for every selected suite before executing.
  const armsBySuite = new Map<string, ArmId[]>();
  for (const suite of suites) {
    armsBySuite.set(suite.id, assertSingleKnobIsolation(suite.id, args.arms));
  }

  const taskProofs: DryRunTaskProof[] = [];
  const trials: Stage0TrialRecord[] = [];

  for (const suite of suites) {
    const resolvedArms = armsBySuite.get(suite.id)!;

    for (const task of suite.tasks) {
      // 1. Naive baseline pass (Arm 0 = none)
      const tNaiveStart = performance.now();
      const matNaive = materializeTaskRepo(task);
      let naiveGrade: GradeResult;
      let blindingOk = false;
      try {
        const blinding = auditCandidateBlinding({
          repoDir: matNaive.repoDir,
          prompt: task.prompt,
          directiveText: task.directiveText,
        });
        blindingOk = blinding.ok;
        if (!blinding.ok) {
          throw new Error(
            "Candidate-side blinding failed on " +
              task.id +
              ": " +
              blinding.violations.map((v) => v.surface + ":" + v.term).join(", "),
          );
        }
        await suite.applyNaiveBaseline(matNaive);
        naiveGrade = await suite.grade(matNaive);
      } finally {
        matNaive.cleanup();
      }
      const naiveWallMs = Math.max(1, Math.round(performance.now() - tNaiveStart));

      // 2. Gold reference pass (Single-Knob arm)
      const tGoldStart = performance.now();
      const matGold = materializeTaskRepo(task);
      let goldGrade: GradeResult;
      try {
        await suite.applyGoldReference(matGold);
        goldGrade = await suite.grade(matGold);
      } finally {
        matGold.cleanup();
      }
      const goldWallMs = Math.max(1, Math.round(performance.now() - tGoldStart));

      taskProofs.push({
        suite: suite.id,
        taskId: task.id,
        hygieneOk: matNaive.auditResult.ok && matGold.auditResult.ok,
        blindingOk,
        naiveScore: naiveGrade.score,
        goldScore: goldGrade.score,
        goldActivated: goldGrade.activation.activated,
      });

      // Record $0 keyless dry-run trials for each configured arm.
      for (const arm of resolvedArms) {
        ledger.record(suite.id, 0);
        if (arm === "none") {
          trials.push({
            suite: suite.id,
            task: task.id,
            arm: "none",
            passed: naiveGrade.score,
            activated: naiveGrade.activation.activated,
            cost_usd: 0,
            wall_ms: naiveWallMs,
            false_positive: naiveGrade.metrics?.falsePositive,
            merge_conflicts: naiveGrade.metrics?.mergeConflicts,
            double_claims: naiveGrade.metrics?.doubleClaims,
          });
        } else if (arm === "gstack-v1.109.0.0") {
          // Dry-run stub for pinned gstack baseline (no LLM calls in Phase 1).
          trials.push({
            suite: suite.id,
            task: task.id,
            arm: "gstack-v1.109.0.0",
            passed: naiveGrade.score,
            activated: false,
            cost_usd: 0,
            wall_ms: naiveWallMs,
            false_positive: naiveGrade.metrics?.falsePositive,
            merge_conflicts: naiveGrade.metrics?.mergeConflicts,
            double_claims: naiveGrade.metrics?.doubleClaims,
          });
        } else {
          // Single-knob candidate arm verified with gold reference proof.
          trials.push({
            suite: suite.id,
            task: task.id,
            arm,
            passed: goldGrade.score,
            activated: goldGrade.activation.activated,
            cost_usd: 0,
            wall_ms: goldWallMs,
            false_positive: goldGrade.metrics?.falsePositive,
            merge_conflicts: goldGrade.metrics?.mergeConflicts,
            double_claims: goldGrade.metrics?.doubleClaims,
          });
        }
      }
    }
  }

  const report = scoreStage0Trials(trials, {
    suites: suites.map((s) => s.id),
    baselineArm: "none",
    capUsdPerSuite,
    totalCapUsd,
  });

  if (args.outDir) {
    mkdirSync(args.outDir, { recursive: true });
    writeFileSync(
      join(args.outDir, "stage0-report.json"),
      JSON.stringify({ mode: "dry-run", apiSpendUsd: 0, taskProofs, report }, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(
      join(args.outDir, "stage0-summary.md"),
      report.verdictTableMarkdown + "\n\n" + report.sliceMatrixMarkdown + "\n",
      "utf8",
    );
  }

  return {
    mode: "dry-run",
    gstackPin: GSTACK_BASELINE_PIN,
    gstackCommit: GSTACK_BASELINE_COMMIT,
    apiSpendUsd: 0,
    suitesRun: suites.map((s) => s.id),
    taskProofs,
    report,
  };
}

export async function runStage0Cli(argv: readonly string[]): Promise<Stage0RunResult> {
  const parsed = parseStage0Args(argv);
  const suites = resolveSuiteSelection(parsed.suite);
  validateStage0BudgetCap(parsed.capUsd, suites.length);
  for (const s of suites) assertSingleKnobIsolation(s.id, parsed.arms);

  if (!parsed.dryRun) {
    throw new Error(
      "Live paid execution is disabled in Phase 1 keyless mode. Re-run with --dry-run for $0 offline verification, or wire a Phase 2 frontier model driver.",
    );
  }

  const result = await runStage0DryRun(parsed);
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.report.verdictTableMarkdown);
    console.log("");
    console.log(result.report.sliceMatrixMarkdown);
    console.log("");
    console.log("API_SPEND_USD=0.00");
  }
  return result;
}

if (import.meta.main) {
  runStage0Cli(process.argv.slice(2)).catch((err) => {
    console.error("E_STAGE0_RUN:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
