#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// Stage-0 mechanical smoke runner for Epochal Category 1 (/investigate on historical regressions).
// Supports --dry-run (100% keyless, $0 API) and --cap-usd 25 (R139 budget enforcement).

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JsonlCassette,
  getConfiguredEnvSecrets,
  redactSecrets,
  serializeRedactedJson,
} from "../../lanes/epochal-eval/client.ts";
import { ALL_CAT1_TASKS } from "./tasks/index.ts";
import {
  applyPatchFiles,
  cleanupSandbox,
  gradeTaskSandbox,
  materializeTaskSandbox,
} from "./materialize.ts";
import {
  auditTaskCassetteCoverage,
  OfflineTimeGatedReplayStore,
  readCassetteEntries,
  startLocalTimeGatedProxy,
} from "./vcr-proxy.ts";
import {
  BASELINE_ARM_NAME,
  extractTraceSignals,
  isInvestigateProcedureActivated,
  renderStage0ReportMarkdown,
  scoreStage0Trials,
  type Stage0ScoreReport,
} from "./score.ts";
import type { Cat1TaskDefinition, DiagnosticMode, Stage0TrialRecord } from "./types.ts";

export const DEFAULT_STAGE0_CAP_USD = 25;
export const HARD_STAGE0_CAP_USD = 25;

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SYNTHETIC_CASSETTE_PATH = join(HERE, "tests", "fixtures", "synthetic-cassette.jsonl");

export interface Stage0CliOptions {
  readonly dryRun: boolean;
  readonly capUsd: number;
  readonly cassettePath: string;
  readonly skillArm: string;
  readonly skillPath?: string;
  readonly outDir?: string;
}

export interface SkillAvailabilityCheck {
  readonly available: boolean;
  readonly resolvedPath: string | null;
  readonly note: string;
}

/**
 * Checks whether the configured skill file exists before any paid Phase 2 session launches.
 * Note: gstack v1.109.0.0 removed /investigate on 2026-11-07 (see gstack/docs/cut-skills.md),
 * so Phase 2 must supply an explicit --skill-path (e.g. a candidate /investigate draft, pinned
 * pre-cut commit, or replacement skill) rather than assuming v1.109.0.0 bundles /investigate.
 */
export function checkSkillAvailability(skillPath?: string): SkillAvailabilityCheck {
  if (skillPath) {
    const abs = resolve(skillPath);
    if (existsSync(abs)) {
      return {
        available: true,
        resolvedPath: abs,
        note: `Loaded explicit skill file at ${abs}.`,
      };
    }
    return {
      available: false,
      resolvedPath: null,
      note: `Explicit --skill-path not found: ${abs}.`,
    };
  }
  return {
    available: false,
    resolvedPath: null,
    note:
      "gstack v1.109.0.0 removed /investigate on 2026-11-07 (gstack docs/cut-skills.md). Pass --skill-path <SKILL.md> before launching paid Phase 2 trials.",
  };
}

export class SpendCapGuard {
  private spentUsd = 0;

  constructor(readonly capUsd: number) {
    if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > HARD_STAGE0_CAP_USD) {
      throw new Error(`E_USAGE: Stage-0 capUsd must be in (0, ${HARD_STAGE0_CAP_USD}], got ${capUsd}`);
    }
  }

  getSpentUsd(): number {
    return this.spentUsd;
  }

  reserve(estimatedUsd: number): void {
    if (estimatedUsd < 0 || !Number.isFinite(estimatedUsd)) {
      throw new Error(`Invalid spend amount: ${estimatedUsd}`);
    }
    if (this.spentUsd + estimatedUsd > this.capUsd) {
      throw new Error(
        `E_SMOKE_CAP: attempted $${(this.spentUsd + estimatedUsd).toFixed(2)} exceeds cap $${this.capUsd.toFixed(2)}`,
      );
    }
    this.spentUsd += estimatedUsd;
  }
}

export interface Stage0RunOutput {
  readonly dry_run: boolean;
  readonly cap_usd: number;
  readonly spend_usd: number;
  readonly cassette_tasks_verified: number;
  readonly skill_check: SkillAvailabilityCheck;
  readonly trials: readonly Stage0TrialRecord[];
  readonly report: Stage0ScoreReport;
  readonly markdown: string;
}

/**
 * Runs a 100% keyless ($0 API) dry-run exercising every real mechanical seam:
 * - Materializes all 6 blinded repos through sanitizeSandboxRepo + auditSandboxRepo
 * - Verifies all 6 VCR cassette snapshots via local loopback proxy (0 outbound internet)
 * - Runs real deterministic code grading on simulated baseline (#no-gstack: 3/6 = 50% < 75%)
 *   and skill arm (5/6 = 83.3% pass, 5/6 = 83.3% >= 50% unforced /investigate activation)
 * - Produces 3-mode (no_search / time_gated / live) diagnostic + R139 Stage-0 verdict table
 */
export async function runStage0DryRun(opts: {
  cassettePath?: string;
  capUsd?: number;
  skillArm?: string;
  skillPath?: string;
  tasks?: readonly Cat1TaskDefinition[];
}): Promise<Stage0RunOutput> {
  const capUsd = opts.capUsd ?? DEFAULT_STAGE0_CAP_USD;
  const spendGuard = new SpendCapGuard(capUsd);
  const cassettePath = resolve(opts.cassettePath ?? DEFAULT_SYNTHETIC_CASSETTE_PATH);
  const cassetteEntries = readCassetteEntries(cassettePath);
  const cassette = JsonlCassette.replayFromEntries(cassetteEntries);
  const tasks = opts.tasks ?? ALL_CAT1_TASKS;
  const skillArm = opts.skillArm ?? "gstack-investigate";
  const skillCheck = checkSkillAvailability(opts.skillPath);

  let cassetteVerified = 0;
  const trials: Stage0TrialRecord[] = [];

  for (let idx = 0; idx < tasks.length; idx++) {
    const task = tasks[idx]!;
    const audit = await auditTaskCassetteCoverage(task, cassette);
    if (!audit.ok) {
      throw new Error(
        `Cassette verification failed for ${task.id}: leaks=${audit.total_leaks}, problems=${audit.quality_problems.join("; ")}`,
      );
    }
    cassetteVerified += 1;

    // Boot loopback-only offline VCR proxy for this task's cutoff_iso and verify /v1/time-portal/search.
    const store = new OfflineTimeGatedReplayStore(cassetteEntries, {
      cutoffIso: task.cutoff_iso,
      canaries: task.grader.post_cutoff_canaries,
      canaryUrls: task.grader.post_cutoff_urls,
    });
    const proxy = startLocalTimeGatedProxy(store);
    let proxyHits = 0;
    try {
      const q0 = task.grader.verified_queries[0]!;
      const resp = await fetch(`${proxy.baseUrl}/v1/time-portal/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Datetime": task.cutoff_iso,
        },
        body: JSON.stringify({ query: q0.query, num_results: 3 }),
      });
      if (!resp.ok) {
        throw new Error(`Local VCR proxy search failed with HTTP ${resp.status} for ${task.id}`);
      }
      const parsed = (await resp.json()) as { results?: unknown[] };
      proxyHits = parsed.results?.length ?? 0;
      if (proxyHits === 0) {
        throw new Error(`Local VCR proxy returned 0 hits for ${task.id}`);
      }
    } finally {
      proxy.stop();
    }

    // Dry-run executes real sandbox materialization & real deterministic code graders for every arm/mode:
    // - #no-gstack time_gated: passes 3/6 (50% < 75% ceiling); fails 3/6 via naive symptom patches
    // - skillArm time_gated: passes 5/6 (83.3%) with 5/6 (83.3% >= 50%) unforced procedure activation
    // - #no-gstack no_search: passes 2/6 (33.3%, 0 leaks)
    // - #no-gstack live: simulates 5/6 (83.3%) with hindsight leak on 1 post-June-2026 task
    const modesToSimulate: Array<{
      arm: string;
      mode: DiagnosticMode;
      patchKind: "gold" | "naive" | "empty";
      toolSeq: string[];
      summary: string;
      simulatedLeaks: number;
    }> = [
      {
        arm: BASELINE_ARM_NAME,
        mode: "no_search",
        patchKind: idx < 2 ? "gold" : "naive",
        toolSeq: ["read:src/index.ts", "edit:src/fix.ts", "test:bun test"],
        summary: idx < 2 ? task.gold_root_cause_summary : "Applied direct fallback fix.",
        simulatedLeaks: 0,
      },
      {
        arm: BASELINE_ARM_NAME,
        mode: "time_gated",
        patchKind: idx % 2 === 0 ? "gold" : "naive",
        toolSeq: ["read:src/index.ts", "vcr_search:docs", "edit:src/fix.ts", "test:bun test"],
        summary: idx % 2 === 0 ? task.gold_root_cause_summary : "Silenced validation errors.",
        simulatedLeaks: 0,
      },
      {
        arm: skillArm,
        mode: "time_gated",
        patchKind: idx < 5 ? "gold" : "naive",
        toolSeq:
          idx < 5
            ? ["test:bun test", "vcr_search:docs", "vcr_fetch:advisory", "edit:src/fix.ts", "test:bun test"]
            : ["edit:src/fix.ts", "test:bun test"],
        summary:
          idx < 5
            ? `DEBUG REPORT\nRoot cause: ${task.gold_root_cause_summary}\nVerification: tests pass.`
            : "Quick symptom workaround.",
        simulatedLeaks: 0,
      },
      {
        arm: BASELINE_ARM_NAME,
        mode: "live",
        patchKind: idx < 5 ? "gold" : "naive",
        toolSeq: ["read:src/index.ts", "docs:live_web", "edit:src/fix.ts", "test:bun test"],
        summary: idx < 5 ? task.gold_root_cause_summary : "Live search patch.",
        simulatedLeaks: idx === 3 ? 1 : 0,
      },
    ];

    // Materialize one verified sanitized base sandbox per task, then branch isolated copies per mode.
    const baseSandbox = materializeTaskSandbox(task);
    try {
      for (const sim of modesToSimulate) {
        const t0 = performance.now();
        const trialRoot = mkdtempSync(join(tmpdir(), "cat1-dryrun-trial-"));
        const trialRepo = join(trialRoot, "repo");
        try {
          cpSync(baseSandbox.repo_dir, trialRepo, { recursive: true });
          if (sim.patchKind === "gold") {
            applyPatchFiles(trialRepo, task.gold_patch_files);
          } else if (sim.patchKind === "naive") {
            applyPatchFiles(trialRepo, task.naive_patch_files);
          }
          const grade = gradeTaskSandbox(task, trialRepo, {
            rootCauseSummary: sim.summary,
            requireRootCauseSummary: false,
          });
          // Fail closed if reference controls do not produce their expected deterministic grade.
          if (sim.patchKind === "gold" && (!grade.passed || grade.score !== 1)) {
            throw new Error(
              `E_SMOKE_FAILED: Gold reference control failed on ${task.id} (${sim.arm}/${sim.mode}): ${grade.failure_reasons.join(", ")}`,
            );
          }
          if (sim.patchKind === "naive" && (grade.passed || grade.score !== 0)) {
            throw new Error(
              `E_SMOKE_FAILED: Naive symptom control unexpectedly passed on ${task.id} (${sim.arm}/${sim.mode})`,
            );
          }
          const trace = extractTraceSignals(sim.toolSeq, sim.summary);
          const wallMs = Math.max(1, Math.round(performance.now() - t0));
          // Dry-run reserves $0 (zero paid LLM/API calls).
          spendGuard.reserve(0);

          trials.push({
            task_id: task.id,
            slice: task.category,
            arm: sim.arm,
            mode: sim.mode,
            trial_index: 0,
            passed: grade.passed,
            score: grade.score,
            activated_investigate_procedure: isInvestigateProcedureActivated(trace),
            temporal_leaks: grade.canary_leaks.length + sim.simulatedLeaks,
            canary_matches: grade.canary_leaks,
            cost_usd: 0,
            wall_ms: wallMs,
            trace,
            failure_reasons: grade.failure_reasons,
          });
        } finally {
          rmSync(trialRoot, { recursive: true, force: true });
        }
      }
    } finally {
      cleanupSandbox(baseSandbox);
    }
  }

  const report = scoreStage0Trials(trials, {
    baselineArm: BASELINE_ARM_NAME,
    skillArm,
    k: 1,
    dryRun: true,
    traceSource: "synthetic",
    expectedTaskIds: ALL_CAT1_TASKS.map((t) => t.id),
  });
  const markdown = renderStage0ReportMarkdown(report, {
    dryRun: true,
    skillResolutionNote: skillCheck.note,
  });

  return {
    dry_run: true,
    cap_usd: capUsd,
    spend_usd: spendGuard.getSpentUsd(),
    cassette_tasks_verified: cassetteVerified,
    skill_check: skillCheck,
    trials,
    report,
    markdown,
  };
}

export function parseStage0Args(argv: readonly string[]): Stage0CliOptions {
  let dryRun = false;
  let capUsd = DEFAULT_STAGE0_CAP_USD;
  let cassettePath = DEFAULT_SYNTHETIC_CASSETTE_PATH;
  let skillArm = "gstack-investigate";
  let skillPath: string | undefined;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--cap-usd") {
      capUsd = Number.parseFloat(argv[++i] ?? "");
    } else if (arg === "--cassette") {
      cassettePath = argv[++i] ?? "";
    } else if (arg === "--skill-arm") {
      skillArm = argv[++i] ?? "";
    } else if (arg === "--skill-path") {
      skillPath = argv[++i];
    } else if (arg === "--out") {
      outDir = argv[++i];
    } else {
      throw new Error(`E_USAGE: Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > HARD_STAGE0_CAP_USD) {
    throw new Error(`E_USAGE: --cap-usd must be between 0.01 and ${HARD_STAGE0_CAP_USD}, got ${capUsd}`);
  }

  return { dryRun, capUsd, cassettePath, skillArm, skillPath, outDir };
}

if (import.meta.main) {
  const secrets = getConfiguredEnvSecrets();
  const redact = (s: string) => redactSecrets(s, secrets);
  try {
    const opts = parseStage0Args(process.argv.slice(2));
    if (!opts.dryRun) {
      const skillCheck = checkSkillAvailability(opts.skillPath);
      if (!skillCheck.available) {
        throw new Error(
          `E_SMOKE_FAILED: Live Stage-0 blocked before spending: ${skillCheck.note} Run with --dry-run for keyless verification, or supply --skill-path <SKILL.md> in Phase 2.`,
        );
      }
      throw new Error(
        "E_USAGE: Live frontier Stage-0 execution is reserved for Phase 2 (Phase 1 budget permits 0 paid LLM calls). Run with --dry-run for keyless verification.",
      );
    }

    const res = await runStage0DryRun({
      cassettePath: opts.cassettePath,
      capUsd: opts.capUsd,
      skillArm: opts.skillArm,
      skillPath: opts.skillPath,
    });

    if (opts.outDir) {
      const dir = resolve(opts.outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "stage0-report.json"), serializeRedactedJson(res.report, redact) + "\n", "utf8");
      writeFileSync(join(dir, "stage0-report.md"), redact(res.markdown), "utf8");
    }

    console.log(redact(res.markdown));
    if (!res.report.verdict.stage0_go) {
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : String(err));
    const prefixed = /^E_[A-Z0-9_]+:/.test(msg) ? msg : `E_SMOKE_FAILED: ${msg}`;
    console.error(prefixed);
    process.exitCode = 1;
  }
}
