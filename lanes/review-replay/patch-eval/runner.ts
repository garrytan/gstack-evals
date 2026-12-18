// Copyright (c) 2026 Garry Tan. MIT License.
// 5-arm identical-starting-patch comparison runner, 7-metric aggregator,
// and blind validation bundler. Delegates scoring to standalone scoring.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { scanText } from "../../review-noloss/scan.ts";
import { REPO_ROOT, sha256 } from "../../review-noloss/suite.ts";
import {
  assertAntiLeakage,
  canonicalizePatchAtPretaskBase,
  type AntiLeakageCheckOptions,
} from "./anti-leakage.ts";
import { classifyRiskFromDiff } from "./miner.ts";
import {
  classifyDiscriminatorOutcome,
  computeDiffComplexityAndChurn,
  preflightHiddenBehavioralCheck,
  resolvePathWithinSealedRoot,
  runHiddenBehavioralCheck,
} from "./scoring.ts";
import {
  FIVE_ARMS,
  PATCH_EVAL_SCHEMA_VERSION,
  PatchEvalError,
  type ArmAggregateMetrics,
  type BlindKeyEntry,
  type BlindValidationBundle,
  type BlindValidationItem,
  type CostMetric,
  type DiscriminatorClass,
  type PatchEvalArmId,
  type PatchEvalTask,
  type PatchEvalTrialResult,
  type SevenMetrics,
} from "./types.ts";

export {
  aggregateFiveStageFunnel,
  classifyActionRestraintOutcome,
  classifyDiscriminatorOutcome,
  compareOriginalVsBehavioralV2,
  computeDiffComplexityAndChurn,
  runHiddenBehavioralCheck,
} from "./scoring.ts";

export interface ArmCandidateOutput {
  arm_id: PatchEvalArmId;
  /** Exact starting patch SHA-256 received by the arm (must match task.starting_patch_sha256). */
  starting_patch_sha256: string;
  /** Final unified diff relative to pretask_base_sha produced by the arm. */
  final_patch_diff: string;
  latency_ms: number;
  cost: CostMetric;
  human_interventions: number;
  model_id: string;
  summary_note?: string;
}

export type ArmExecutor = (input: {
  task: PatchEvalTask;
  arm_id: PatchEvalArmId;
  routed_mode: PatchEvalTrialResult["routed_mode"];
  starting_patch_diff: string;
  starting_patch_sha256: string;
}) => Promise<ArmCandidateOutput> | ArmCandidateOutput;

export function routeArmMode(
  task: PatchEvalTask,
  armId: PatchEvalArmId,
): PatchEvalTrialResult["routed_mode"] {
  if (armId === "arm1_offline_no_review") return "none";
  if (armId === "arm2_author_self_review") return "self_review";
  if (armId === "arm3_independent_comments_author_repair") return "independent_review";
  if (armId === "arm4_fresh_direct_refiner") return "direct_refiner";
  const routed = classifyRiskFromDiff(task.changed_files, task.starting_patch_stats, task.stratum);
  return routed.risk_tier === "high" ? "independent_review" : "self_review";
}

export function assertIdenticalStartingPatches(
  expectedSha: string,
  armStartingShas: Readonly<Record<string, string>>,
): void {
  for (const [armId, gotSha] of Object.entries(armStartingShas)) {
    if (gotSha !== expectedSha) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_MISMATCH",
        "starting_patch_sha256 mismatch on " + armId + ": expected " + expectedSha + ", got " + gotSha,
      );
    }
  }
}

export async function runFiveArmComparison(options: {
  task: PatchEvalTask;
  startingPatchDiff: string;
  sourceRepoDir: string;
  sealedRoot: string;
  executor: ArmExecutor;
  antiLeakage?: AntiLeakageCheckOptions;
  repoRoot?: string;
}): Promise<PatchEvalTrialResult[]> {
  const actualStartSha = sha256(options.startingPatchDiff);
  if (actualStartSha !== options.task.starting_patch_sha256) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_MISMATCH",
      "startingPatchDiff digest " + actualStartSha + " does not match task.starting_patch_sha256 " + options.task.starting_patch_sha256,
    );
  }
  assertAntiLeakage(options.task, options.antiLeakage ?? {});
  preflightHiddenBehavioralCheck(options.task, options.sealedRoot, options.repoRoot ?? REPO_ROOT);

  const armOutputs: ArmCandidateOutput[] = [];
  const startShaByArm: Record<string, string> = {};

  for (const armId of FIVE_ARMS) {
    const routedMode = routeArmMode(options.task, armId);
    const out = await options.executor({
      task: options.task,
      arm_id: armId,
      routed_mode: routedMode,
      starting_patch_diff: options.startingPatchDiff,
      starting_patch_sha256: actualStartSha,
    });
    if (out.arm_id !== armId) {
      throw new PatchEvalError("E_PATCH_EVAL_MISMATCH", "executor returned arm " + out.arm_id + " for requested " + armId);
    }
    if (out.starting_patch_sha256 !== actualStartSha) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_MISMATCH",
        "starting_patch_sha256 mismatch on " + armId + ": expected " + actualStartSha + ", got " + out.starting_patch_sha256,
      );
    }
    startShaByArm[armId] = out.starting_patch_sha256;
    armOutputs.push(out);
  }

  assertIdenticalStartingPatches(actualStartSha, startShaByArm);

  let canonicalStartDiff: string | null | undefined;
  const getCanonicalStartDiff = (): string | null => {
    if (canonicalStartDiff !== undefined) return canonicalStartDiff;
    try {
      canonicalStartDiff = canonicalizePatchAtPretaskBase({
        sourceRepoDir: options.sourceRepoDir,
        pretaskBaseSha: options.task.pretask_base_sha,
        pretaskCutoffUtc: options.task.pretask_cutoff_utc,
        patchDiff: options.startingPatchDiff,
      });
    } catch (err) {
      if (err instanceof PatchEvalError && err.code === "E_PATCH_EVAL_MISMATCH") {
        canonicalStartDiff = null;
      } else {
        throw err;
      }
    }
    return canonicalStartDiff;
  };

  const results: PatchEvalTrialResult[] = [];
  for (const out of armOutputs) {
    const routedMode = routeArmMode(options.task, out.arm_id);
    const graded = runHiddenBehavioralCheck({
      task: options.task,
      finalPatchDiff: out.final_patch_diff,
      sourceRepoDir: options.sourceRepoDir,
      sealedRoot: options.sealedRoot,
      repoRoot: options.repoRoot,
    });
    const useCanonicalDiffs =
      out.final_patch_diff !== options.startingPatchDiff &&
      graded.patch_applied &&
      graded.canonical_patch_diff !== undefined;
    const canonStart = useCanonicalDiffs ? getCanonicalStartDiff() : null;
    const { complexity, clean_churn, patch_changed_from_start } =
      useCanonicalDiffs && canonStart !== null
        ? computeDiffComplexityAndChurn(canonStart, graded.canonical_patch_diff!, options.task.is_clean_control)
        : computeDiffComplexityAndChurn(
            options.startingPatchDiff,
            out.final_patch_diff,
            options.task.is_clean_control,
          );
    const discriminatorClass = classifyDiscriminatorOutcome({
      isCleanControl: options.task.is_clean_control,
      patchApplied: graded.patch_applied,
      hiddenChecks: graded.counts,
      cleanChurn: clean_churn,
    });

    const metrics: SevenMetrics = {
      missed_blockers: graded.counts.blocker_checks_failed,
      repair_regressions: graded.counts.invariant_checks_failed,
      clean_churn,
      complexity,
      latency_ms: out.latency_ms,
      total_cost: out.cost,
      human_interventions: out.human_interventions,
    };

    const improvementCredit: 0 | 1 =
      !options.task.is_clean_control && discriminatorClass === "genuine_correction" ? 1 : 0;
    const noopPositiveVerification = options.task.is_clean_control
      ? {
          applicable: true,
          verified:
            graded.patch_applied &&
            graded.counts.exit_code === 0 &&
            graded.counts.invariant_checks_total > 0 &&
            graded.counts.invariant_checks_failed === 0 &&
            graded.counts.blocker_checks_failed === 0,
          positive_invariant_checks_passed: graded.counts.invariant_checks_passed,
          positive_invariant_checks_total: graded.counts.invariant_checks_total,
          method: "executable_hidden_behavioral_edge_case_suite" as const,
        }
      : {
          applicable: false,
          verified: false,
          positive_invariant_checks_passed: 0,
          positive_invariant_checks_total: 0,
          method: "not_applicable" as const,
        };

    results.push({
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: options.task.task_id,
      stratum: options.task.stratum,
      is_clean_control: options.task.is_clean_control,
      arm_id: out.arm_id,
      routed_mode: routedMode,
      starting_patch_sha256: actualStartSha,
      final_patch_sha256: sha256(out.final_patch_diff),
      identical_starting_patch_verified: true,
      patch_changed_from_start,
      anti_leakage_passed: true,
      discriminator_class: discriminatorClass,
      improvement_credit: improvementCredit,
      noop_positive_verification: noopPositiveVerification,
      hidden_check_counts: graded.counts,
      metrics,
      model_id: out.model_id,
      completed_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
  }

  return results;
}

export function aggregateArmMetrics(trials: readonly PatchEvalTrialResult[]): ArmAggregateMetrics[] {
  const byArm = new Map<PatchEvalArmId, PatchEvalTrialResult[]>();
  for (const arm of FIVE_ARMS) byArm.set(arm, []);
  for (const t of trials) {
    const arr = byArm.get(t.arm_id);
    if (arr) arr.push(t);
  }

  const out: ArmAggregateMetrics[] = [];
  for (const arm of FIVE_ARMS) {
    const rows = byArm.get(arm)!;
    const n = rows.length;
    const disc: Record<DiscriminatorClass, number> = {
      genuine_correction: 0,
      clean_noop_preserved: 0,
      unnecessary_edit_clean_churn: 0,
      superficially_plausible_regression: 0,
      missed_blocker_unrepaired: 0,
      patch_apply_error: 0,
    };
    let missed = 0;
    let regs = 0;
    let cleanEdited = 0;
    let unnecLines = 0;
    let unnecFiles = 0;
    let netLoc = 0;
    let filesDelta = 0;
    let cycloDelta = 0;
    let totalChurn = 0;
    let totalLatency = 0;
    let totalTokens = 0;
    let listUsd = 0;
    let chargedUsd = 0;
    let interventions = 0;

    for (const r of rows) {
      disc[r.discriminator_class]++;
      missed += r.metrics.missed_blockers;
      regs += r.metrics.repair_regressions;
      if (r.metrics.clean_churn.edited_clean_control) cleanEdited++;
      unnecLines += r.metrics.clean_churn.unnecessary_changed_lines;
      unnecFiles += r.metrics.clean_churn.unnecessary_changed_files;
      netLoc += r.metrics.complexity.net_loc_delta;
      filesDelta += r.metrics.complexity.files_touched_delta;
      cycloDelta += r.metrics.complexity.cyclomatic_delta;
      totalChurn += r.metrics.complexity.total_patch_churn_lines;
      totalLatency += r.metrics.latency_ms;
      totalTokens += r.metrics.total_cost.total_tokens;
      listUsd += r.metrics.total_cost.list_usd;
      chargedUsd += r.metrics.total_cost.charged_usd;
      interventions += r.metrics.human_interventions;
    }

    out.push({
      arm_id: arm,
      trials: n,
      defect_tasks: rows.filter((r) => !r.is_clean_control).length,
      clean_control_tasks: rows.filter((r) => r.is_clean_control).length,
      total_missed_blockers: missed,
      total_repair_regressions: regs,
      clean_controls_edited: cleanEdited,
      total_unnecessary_changed_lines: unnecLines,
      total_unnecessary_changed_files: unnecFiles,
      mean_net_loc_delta: n ? Number((netLoc / n).toFixed(2)) : 0,
      mean_files_touched_delta: n ? Number((filesDelta / n).toFixed(2)) : 0,
      mean_cyclomatic_delta: n ? Number((cycloDelta / n).toFixed(2)) : 0,
      total_patch_churn_lines: totalChurn,
      total_latency_ms: totalLatency,
      mean_latency_ms: n ? Math.round(totalLatency / n) : 0,
      total_tokens: totalTokens,
      total_list_usd: Number(listUsd.toFixed(6)),
      total_charged_usd: Number(chargedUsd.toFixed(6)),
      total_human_interventions: interventions,
      discriminator_counts: disc,
    });
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ARM_LEAK_RE =
  /\b(?:arm1_offline_no_review|arm2_author_self_review|arm3_independent_comments_author_repair|arm4_fresh_direct_refiner|arm5_risk_routed_self_plus_independent|self_review|independent_review|direct_refiner|author[ _-]self[ _-]review|risk[ _-]routed)\b/i;

const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9._-]+$/;

export function buildBlindValidationBundle(options: {
  bundleId: string;
  trials: readonly PatchEvalTrialResult[];
  deltaExcerptsByKey: Readonly<Record<string, string>>;
  summaryNotesByKey?: Readonly<Record<string, string>>;
  seed: number;
  sealedRoot: string;
  keyRelPath?: string;
  repoRoot?: string;
}): { bundle: BlindValidationBundle; keyPath: string; keySha256: string; keyEntries: BlindKeyEntry[] } {
  if (!SAFE_BUNDLE_ID_RE.test(options.bundleId) || options.bundleId.includes("..")) {
    throw new PatchEvalError("E_PATCH_EVAL_SEALED", "invalid bundleId: " + options.bundleId);
  }
  const keyRel = options.keyRelPath ?? "blind-keys/" + options.bundleId + "-key.json";
  const keyPath = resolvePathWithinSealedRoot(options.sealedRoot, keyRel, options.repoRoot ?? REPO_ROOT);
  const rand = mulberry32(options.seed);
  const indices = options.trials.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [indices[i], indices[j]] = [indices[j]!, indices[i]!];
  }

  const uniqueTasks = [...new Set(options.trials.map((t) => t.task_id))];
  for (let i = uniqueTasks.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [uniqueTasks[i], uniqueTasks[j]] = [uniqueTasks[j]!, uniqueTasks[i]!];
  }
  const taskHandleByTaskId = new Map<string, string>(
    uniqueTasks.map((tid, idx) => [tid, "TASK-" + String(idx + 1).padStart(2, "0")]),
  );

  const items: BlindValidationItem[] = [];
  const keyEntries: BlindKeyEntry[] = [];

  for (let pos = 0; pos < indices.length; pos++) {
    const trial = options.trials[indices[pos]!]!;
    const blindId = "BLIND-" + String(pos + 1).padStart(3, "0");
    const lookupKey = trial.task_id + "::" + trial.arm_id;
    const excerpt = (options.deltaExcerptsByKey[lookupKey] ?? "").slice(0, 4000);
    const note = (options.summaryNotesByKey?.[lookupKey] ?? (trial.patch_changed_from_start ? "Modified starting patch." : "Preserved starting patch unchanged.")).slice(0, 400);

    for (const [field, val] of [["delta_patch_excerpt", excerpt], ["summary_note", note]] as const) {
      if (ARM_LEAK_RE.test(val)) {
        throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", "blind validation item " + blindId + " leaks arm identity in " + field);
      }
      const hits = scanText(val);
      if (hits.length > 0) {
        throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", "blind validation item " + blindId + " triggered scan rules (" + hits.join(",") + ") in " + field);
      }
    }

    items.push({
      blind_id: blindId,
      task_id: taskHandleByTaskId.get(trial.task_id)!,
      starting_patch_sha256: trial.starting_patch_sha256,
      final_patch_sha256: trial.final_patch_sha256,
      patch_changed_from_start: trial.patch_changed_from_start,
      delta_patch_excerpt: excerpt,
      net_loc_delta: trial.metrics.complexity.net_loc_delta,
      files_touched_delta: trial.metrics.complexity.files_touched_delta,
      cyclomatic_delta: trial.metrics.complexity.cyclomatic_delta,
      summary_note: note,
    });

    keyEntries.push({
      blind_id: blindId,
      task_id: trial.task_id,
      arm_id: trial.arm_id,
      routed_mode: trial.routed_mode,
      discriminator_class: trial.discriminator_class,
    });
  }

  mkdirSync(resolve(keyPath, ".."), { recursive: true });
  const keyJson = JSON.stringify({ bundle_id: options.bundleId, seed: options.seed, entries: keyEntries }, null, 2) + "\n";
  writeFileSync(keyPath, keyJson, "utf8");

  return {
    bundle: {
      schema_version: "patch-eval-blind-bundle-v1",
      bundle_id: options.bundleId,
      created_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      item_count: items.length,
      leak_scan_passed: true,
      items,
    },
    keyPath,
    keySha256: sha256(keyJson),
    keyEntries,
  };
}
