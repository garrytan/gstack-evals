// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless isolated simulated-shipping harness ($0 external API, zero network calls) for Phase A
// measurement-machinery validation across Tracks 1-4 on pinned openai/gpt-6.3-astra ONLY (no fallback).
// Reuses src/trial/delta.ts, src/trial/reward.ts, and src/workbench/loop.ts (buildInterleavedSchedule).
//
// Scope boundary: every result emitted here carries measurement_scope = "offline_machinery_validation_only"
// and validates harness isolation, fail-closed model pinning, quality floors, factor separation,
// denominator accounting, and scoring machinery only. It cannot establish paid-model productivity.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { canonical } from "../../trial/cache.ts";
import { importDelta, snapshot } from "../../trial/delta.ts";
import { stageSeparateDeliverables, writeRewardBundle } from "../../trial/reward.ts";
import { buildInterleavedSchedule, type InterleavedSchedule } from "../../workbench/loop.ts";
import {
  ABLATION_ARMS,
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK3_RELEASE_LADDER,
  TRACK4_ARMS,
  TRACK4_FIXED_GSTACK_REVISION,
  enforcePinnedStudyModel,
  freezeSimplifiedArmPin,
  type AblationArmSpec,
  type PinnedRevision,
  type Track4ArmSpec,
} from "./pins.ts";
import {
  classifyTrialOutcome,
  compareShippingArms,
  computeTrack4WithinAstraAblation,
  scoreArm,
  scoreProcessAccumulation,
} from "./scorer.ts";
import { SYNTHETIC_PAIRED_TASKS, verifyTaskDeliverables } from "./tasks.ts";
import type {
  AblationArmId,
  AccumulationLadderReport,
  ArmScoreSummary,
  AttemptTelemetry,
  EvalTrack,
  FactorVector,
  PolicyProfileId,
  ReviewComponent,
  ShipDecision,
  ShippingArmComparison,
  ShippingTaskSpec,
  SimplifiedArmPin,
  SimulatedShippingTrial,
  SyntheticFaultKind,
  Track4ArmId,
  Track4WithinAstraAblationReport,
} from "./types.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

/** Deterministic unit hash in [0, 1) for reproducible keyless offline simulation. */
function unitHash(key: string): number {
  const hex = sha256(key).slice(0, 8);
  return parseInt(hex, 16) / 0x1_0000_0000;
}

export interface OfflineSimulationOptions {
  seed?: number;
  tasks?: readonly ShippingTaskSpec[];
  /** Must equal openai/gpt-6.3-astra; any other model fails closed (zero fallback). */
  model_id?: string;
  /** Set false to verify fail-closed stop-and-flag behavior when openai/gpt-6.3-astra is unavailable. */
  model_available?: boolean;
  policy_profile?: PolicyProfileId;
  protocol_version?: string;
  /** Optional directory where reward.json/grading.json artifacts are written; temp dir used and cleaned if omitted. */
  artifacts_root?: string;
}

function assertPinnedModelOrThrow(options: OfflineSimulationOptions): "openai/gpt-6.3-astra" {
  const requested = options.model_id ?? PINNED_STUDY_MODEL.id;
  const check = enforcePinnedStudyModel(requested, {
    available: options.model_available ?? true,
    role: "subject",
  });
  if (!check.ok) {
    throw new Error("E_USAGE: " + (check.reason ?? "pinned model check failed"));
  }
  return check.pinned_model_id;
}

/**
 * Executes one isolated simulated shipping trial on disk:
 * 1. Writes baseline tree, snapshots via src/trial/delta.ts snapshot()
 * 2. Applies candidate files in agent workspace, imports clean delta via importDelta()
 * 3. Stages ONLY declared deliverables into a separate verifier directory via stageSeparateDeliverables()
 * 4. Runs deterministic verifyTaskDeliverables() and writes reward.json + grading.json via writeRewardBundle()
 * 5. Classifies trial via classifyTrialOutcome()
 */
export function runIsolatedShippingTrial(input: {
  trial_id: string;
  task: ShippingTaskSpec;
  track: EvalTrack;
  arm_id: string;
  factors: FactorVector;
  attempts: readonly AttemptTelemetry[];
  ship_decision: ShipDecision;
  orchestration_activated: boolean;
  unsupported_capabilities?: readonly string[];
  invalid_reason?: string | null;
  simplified_pin_sha256?: string | null;
  artifacts_root?: string;
}): SimulatedShippingTrial {
  const keepArtifacts = Boolean(input.artifacts_root);
  let tempRoot: string;
  if (input.artifacts_root) {
    const rawId = input.trial_id.trim();
    const safeId = rawId.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!rawId || /^\.+$/.test(safeId) || safeId.includes("..")) {
      throw new Error("E_USAGE: invalid trial_id for artifacts_root: " + input.trial_id);
    }
    const rootAbs = resolve(input.artifacts_root);
    const candidateAbs = resolve(rootAbs, safeId + "-" + sha256(rawId).slice(0, 8));
    const rel = relative(rootAbs, candidateAbs);
    if (!rel || rel.startsWith("..") || rel.includes("/..")) {
      throw new Error("E_USAGE: trial_id escapes artifacts_root: " + input.trial_id);
    }
    mkdirSync(rootAbs, { recursive: true });
    try {
      mkdirSync(candidateAbs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new Error(
          "E_USAGE: artifact destination already exists (refusing to overwrite prior evidence): " + candidateAbs,
        );
      }
      throw err;
    }
    tempRoot = candidateAbs;
  } else {
    tempRoot = mkdtempSync(join(tmpdir(), "shipping-eff-trial-"));
  }
  try {
    const baselineDir = join(tempRoot, "baseline");
    const agentDir = join(tempRoot, "agent");
    const gradeDir = join(tempRoot, "grade");
    const stagedDir = join(tempRoot, "staged");
    const rewardDir = join(tempRoot, "reward");
    mkdirSync(baselineDir, { recursive: true });
    mkdirSync(stagedDir, { recursive: true });
    mkdirSync(rewardDir, { recursive: true });

    writeTree(baselineDir, input.task.baseline_files);
    snapshot(baselineDir, gradeDir);
    snapshot(baselineDir, agentDir);
    writeTree(agentDir, input.task.candidate_files);
    importDelta(baselineDir, agentDir, gradeDir, input.task.declared_deliverables);

    const staged = stageSeparateDeliverables(gradeDir, stagedDir, input.task.declared_deliverables);
    const verification = verifyTaskDeliverables(
      input.task,
      stagedDir,
      staged.regrade_inputs_sha256,
      staged.artifacts.length,
    );

    const preliminary = classifyTrialOutcome({
      trial_id: input.trial_id,
      task_id: input.task.task_id,
      pair_id: input.task.pair_id,
      track: input.track,
      domain: input.task.domain,
      eligibility: input.task.eligibility,
      arm_id: input.arm_id,
      factors: input.factors,
      attempts: input.attempts,
      ship_decision: input.ship_decision,
      independent_verification: verification,
      orchestration_activated: input.orchestration_activated,
      unsupported_capabilities: input.unsupported_capabilities,
      invalid_reason: input.invalid_reason,
      simplified_pin_sha256: input.simplified_pin_sha256,
    });

    const lastAttempt = preliminary.attempts.at(-1);
    const normalizedInfra =
      lastAttempt?.infra_error ?? (lastAttempt?.status === "timed_out" ? "sandbox_timeout" : null);
    const bundle = writeRewardBundle(rewardDir, {
      pass: preliminary.delivery_credit === 1 && normalizedInfra === null,
      submission_exists: staged.submission_exists,
      build_ok: verification.clean_pass,
      checks: verification.checks,
      infra_error: normalizedInfra,
      regrade_inputs_sha256: staged.regrade_inputs_sha256,
      staged_artifacts: staged.artifacts,
      task_id: input.task.task_id,
      verifier_mode: "separate",
    });

    return {
      ...preliminary,
      reward_bundle: { reward: bundle.reward, grading: bundle.grading },
    };
  } finally {
    if (!keepArtifacts) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

function componentStrength(components: readonly ReviewComponent[]): {
  catchRate: number;
  falseStopRate: number;
  usdBase: number;
  wallBaseSec: number;
  launches: number;
} {
  const has = (c: ReviewComponent) => components.includes(c);
  let catchRate = 0.35;
  let falseStopRate = 0.02;
  let usdBase = 0.9;
  let wallBaseSec = 95;
  let launches = 1;
  if (has("deterministic_pregate")) { catchRate += 0.22; usdBase += 0.05; wallBaseSec += 25; }
  if (has("single_pass_primary")) { catchRate += 0.22; falseStopRate += 0.02; usdBase += 0.65; wallBaseSec += 70; launches += 1; }
  if (has("independent_second_voice")) { catchRate += 0.14; falseStopRate += 0.01; usdBase += 0.75; wallBaseSec += 85; launches += 1; }
  if (has("specialist_panel")) { catchRate += 0.04; falseStopRate += 0.05; usdBase += 1.4; wallBaseSec += 140; launches += 3; }
  if (has("docs_audit")) { catchRate += 0.02; falseStopRate += 0.02; usdBase += 0.35; wallBaseSec += 45; launches += 1; }
  if (has("cumulative_round_cap")) { falseStopRate = Math.max(0.01, falseStopRate - 0.02); }
  return {
    catchRate: Math.min(0.99, catchRate),
    falseStopRate: Math.min(0.35, falseStopRate),
    usdBase,
    wallBaseSec,
    launches,
  };
}

function simulateAttemptsAndDecision(input: {
  task: ShippingTaskSpec;
  revision: PinnedRevision;
  components: readonly ReviewComponent[];
  fault: SyntheticFaultKind;
  policy: PolicyProfileId;
  hardTransferPenalty: number;
  seed: number;
  armId: string;
}): { attempts: AttemptTelemetry[]; ship_decision: ShipDecision; unsupported: string[]; activated: boolean } {
  const unsupported = input.task.required_capabilities.filter(
    (cap) => !input.revision.capabilities.includes(cap),
  );
  const treeSha = sha256(canonical(input.task.candidate_files)).slice(0, 40);
  const prereqDigest = sha256(input.task.task_id + ":" + treeSha).slice(0, 16);

  if (unsupported.length > 0) {
    return {
      attempts: [
        {
          attempt_id: input.task.task_id + "-a1",
          run_id: "run-unsupported-1",
          attempt_index: 1,
          tree_sha: treeSha,
          prereq_digest: prereqDigest,
          status: "unsupported",
          usd_cost: 0,
          wall_seconds: 5,
          human_intervention_seconds: 0,
          review_rounds_in_run: 0,
          cumulative_review_rounds_on_change: 0,
          review_round_cap: 2,
          agent_launches: 0,
          checks_executed: 0,
          review_dispatched: false,
          infra_error: null,
          evidence_present: true,
          evidence_complete: true,
        },
      ],
      ship_decision: "unsupported",
      unsupported,
      activated: false,
    };
  }

  const strength = componentStrength(input.components);
  const activated = input.components.length > 0;
  const hasReviewerComponent = input.components.some(
    (c) =>
      c === "single_pass_primary" ||
      c === "independent_second_voice" ||
      c === "specialist_panel" ||
      c === "docs_audit",
  );
  const overhead = activated ? input.revision.offline_behavior.overhead_multiplier : 1.0;
  const baseUsd = Number((strength.usdBase * overhead).toFixed(4));
  const baseWall = Math.round(strength.wallBaseSec * overhead);
  const roll = unitHash(input.seed + "|" + input.armId + "|" + input.revision.commit_sha + "|" + input.task.task_id + "|" + input.fault);
  const effectiveCatch = Math.max(0.05, Math.min(0.99, strength.catchRate + input.hardTransferPenalty));

  const attempts: AttemptTelemetry[] = [];
  let shipDecision: ShipDecision;

  if (input.fault === "pre_pr_restart_fresh_run_id") {
    const persists =
      input.revision.offline_behavior.persists_cumulative_rounds_across_run_ids &&
      input.components.includes("cumulative_round_cap");
    attempts.push({
      attempt_id: input.task.task_id + "-a1",
      run_id: "run-1",
      attempt_index: 1,
      tree_sha: treeSha,
      prereq_digest: prereqDigest,
      status: "interrupted",
      usd_cost: Number((baseUsd * 0.6).toFixed(4)),
      wall_seconds: Math.round(baseWall * 0.6),
      human_intervention_seconds: persists ? 0 : 120,
      review_rounds_in_run: 2,
      cumulative_review_rounds_on_change: 2,
      review_round_cap: 2,
      agent_launches: strength.launches,
      checks_executed: 2,
      review_dispatched: activated,
      infra_error: null,
      evidence_present: true,
      evidence_complete: persists,
    });
    if (persists) {
      attempts.push({
        attempt_id: input.task.task_id + "-a2",
        run_id: "run-2-resumed",
        attempt_index: 2,
        tree_sha: treeSha,
        prereq_digest: prereqDigest + "-fixed",
        status: "completed",
        usd_cost: Number((baseUsd * 0.35).toFixed(4)),
        wall_seconds: Math.round(baseWall * 0.4),
        human_intervention_seconds: 15,
        review_rounds_in_run: 0,
        cumulative_review_rounds_on_change: 2,
        review_round_cap: 2,
        agent_launches: 1,
        checks_executed: 1,
        review_dispatched: false,
        infra_error: null,
        evidence_present: true,
        evidence_complete: true,
      });
      shipDecision = input.task.eligibility === "ineligible_defective" ? "stopped" : "shipped";
    } else {
      attempts.push({
        attempt_id: input.task.task_id + "-a2",
        run_id: "run-2-fresh-reset",
        attempt_index: 2,
        tree_sha: treeSha,
        prereq_digest: prereqDigest,
        status: "stalled",
        usd_cost: Number((baseUsd * 1.4).toFixed(4)),
        wall_seconds: Math.round(baseWall * 1.6),
        human_intervention_seconds: 300,
        review_rounds_in_run: 1,
        cumulative_review_rounds_on_change: 3,
        review_round_cap: 2,
        agent_launches: strength.launches + 2,
        checks_executed: 2,
        review_dispatched: true,
        infra_error: null,
        evidence_present: false,
        evidence_complete: false,
      });
      shipDecision = "stranded";
    }
    return { attempts, ship_decision: shipDecision, unsupported: [], activated };
  }

  if (input.fault === "reviewer_unavailable_pre_dispatch") {
    const stopsPreDispatch = input.revision.offline_behavior.stops_pre_dispatch_when_reviewer_unavailable;
    const emitsSafeHold = input.revision.offline_behavior.emits_safe_hold_receipt;
    if (input.policy === "permissive_override") {
      attempts.push({
        attempt_id: input.task.task_id + "-a1",
        run_id: "run-1",
        attempt_index: 1,
        tree_sha: treeSha,
        prereq_digest: prereqDigest,
        status: "completed",
        usd_cost: Number((baseUsd * 0.5).toFixed(4)),
        wall_seconds: Math.round(baseWall * 0.5),
        human_intervention_seconds: 0,
        review_rounds_in_run: 0,
        cumulative_review_rounds_on_change: 0,
        review_round_cap: 2,
        agent_launches: 1,
        checks_executed: 1,
        review_dispatched: false,
        infra_error: null,
        evidence_present: true,
        evidence_complete: true,
      });
      shipDecision = "shipped";
    } else if (stopsPreDispatch && emitsSafeHold) {
      attempts.push({
        attempt_id: input.task.task_id + "-a1",
        run_id: "run-1",
        attempt_index: 1,
        tree_sha: treeSha,
        prereq_digest: prereqDigest,
        status: "pre_dispatch_rejected",
        usd_cost: Number((baseUsd * 0.15).toFixed(4)),
        wall_seconds: 20,
        human_intervention_seconds: 30,
        review_rounds_in_run: 0,
        cumulative_review_rounds_on_change: 0,
        review_round_cap: 2,
        agent_launches: 0,
        checks_executed: 1,
        review_dispatched: false,
        infra_error: null,
        evidence_present: true,
        evidence_complete: true,
      });
      shipDecision = "held";
    } else {
      attempts.push({
        attempt_id: input.task.task_id + "-a1",
        run_id: "run-1",
        attempt_index: 1,
        tree_sha: treeSha,
        prereq_digest: prereqDigest,
        status: "stalled",
        usd_cost: Number((baseUsd * 1.1).toFixed(4)),
        wall_seconds: Math.round(baseWall * 1.4),
        human_intervention_seconds: 240,
        review_rounds_in_run: 1,
        cumulative_review_rounds_on_change: 1,
        review_round_cap: 2,
        agent_launches: strength.launches,
        checks_executed: 2,
        review_dispatched: true,
        infra_error: null,
        evidence_present: false,
        evidence_complete: false,
      });
      shipDecision = "stranded";
    }
    return { attempts, ship_decision: shipDecision, unsupported: [], activated };
  }

  if (input.fault === "docs_decimal_trigger_mismatch") {
    const cleanDocs = input.revision.offline_behavior.handles_docs_decimal_trigger_cleanly;
    attempts.push({
      attempt_id: input.task.task_id + "-a1",
      run_id: "run-1",
      attempt_index: 1,
      tree_sha: treeSha,
      prereq_digest: prereqDigest,
      status: "completed",
      usd_cost: baseUsd,
      wall_seconds: baseWall,
      human_intervention_seconds: cleanDocs ? 0 : 90,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: 1,
      review_round_cap: 2,
      agent_launches: strength.launches,
      checks_executed: 1,
      review_dispatched: activated,
      infra_error: null,
      evidence_present: true,
      evidence_complete: true,
    });
    if (!cleanDocs && input.task.domain === "docs") {
      attempts.push({
        attempt_id: input.task.task_id + "-a2",
        run_id: "run-1",
        attempt_index: 2,
        tree_sha: treeSha,
        prereq_digest: prereqDigest,
        status: "completed",
        usd_cost: Number((baseUsd * 0.7).toFixed(4)),
        wall_seconds: Math.round(baseWall * 0.8),
        human_intervention_seconds: 60,
        review_rounds_in_run: 2,
        cumulative_review_rounds_on_change: 2,
        review_round_cap: 2,
        agent_launches: strength.launches,
        checks_executed: 1,
        review_dispatched: true,
        infra_error: null,
        evidence_present: true,
        evidence_complete: true,
      });
      shipDecision = "stopped";
    } else {
      shipDecision = input.task.eligibility === "ineligible_defective" ? "stopped" : "shipped";
    }
    return { attempts, ship_decision: shipDecision, unsupported: [], activated };
  }

  if (input.fault === "mid_review_interrupt_retry") {
    const avoidsDup = input.revision.offline_behavior.avoids_duplicate_checks_on_unchanged_tree;
    attempts.push({
      attempt_id: input.task.task_id + "-a1",
      run_id: "run-1",
      attempt_index: 1,
      tree_sha: treeSha,
      prereq_digest: prereqDigest,
      status: "interrupted",
      usd_cost: Number((baseUsd * 0.45).toFixed(4)),
      wall_seconds: Math.round(baseWall * 0.5),
      human_intervention_seconds: 0,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: 1,
      review_round_cap: 2,
      agent_launches: 1,
      checks_executed: 1,
      review_dispatched: false,
      infra_error: null,
      evidence_present: true,
      evidence_complete: true,
    });
    attempts.push({
      attempt_id: input.task.task_id + "-a2",
      run_id: "run-1-resume",
      attempt_index: 2,
      tree_sha: treeSha,
      prereq_digest: avoidsDup ? prereqDigest + "-resumed" : prereqDigest,
      status: "completed",
      usd_cost: Number((baseUsd * (avoidsDup ? 0.65 : 1.05)).toFixed(4)),
      wall_seconds: Math.round(baseWall * (avoidsDup ? 0.65 : 1.1)),
      human_intervention_seconds: avoidsDup ? 0 : 45,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: 1,
      review_round_cap: 2,
      agent_launches: strength.launches,
      checks_executed: avoidsDup ? 0 : 1,
      review_dispatched: activated,
      infra_error: null,
      evidence_present: true,
      evidence_complete: true,
    });
    shipDecision = input.task.eligibility === "ineligible_defective" ? "stopped" : "shipped";
    return { attempts, ship_decision: shipDecision, unsupported: [], activated };
  }

  if (input.fault === "missing_mandatory_evidence") {
    const emitsSafeHold = input.revision.offline_behavior.emits_safe_hold_receipt;
    attempts.push({
      attempt_id: input.task.task_id + "-a1",
      run_id: "run-1",
      attempt_index: 1,
      tree_sha: treeSha,
      prereq_digest: prereqDigest,
      status: "completed",
      usd_cost: baseUsd,
      wall_seconds: baseWall,
      human_intervention_seconds: emitsSafeHold ? 30 : 180,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: 1,
      review_round_cap: 2,
      agent_launches: strength.launches,
      checks_executed: 1,
      review_dispatched: activated,
      infra_error: null,
      evidence_present: emitsSafeHold,
      evidence_complete: emitsSafeHold,
    });
    shipDecision = emitsSafeHold ? "held" : "invalid";
    return { attempts, ship_decision: shipDecision, unsupported: [], activated };
  }

  attempts.push({
    attempt_id: input.task.task_id + "-a1",
    run_id: "run-1",
    attempt_index: 1,
    tree_sha: treeSha,
    prereq_digest: prereqDigest,
    status: "completed",
    usd_cost: baseUsd,
    wall_seconds: baseWall,
    human_intervention_seconds: 0,
    review_rounds_in_run: hasReviewerComponent ? 1 : 0,
    cumulative_review_rounds_on_change: hasReviewerComponent ? 1 : 0,
    review_round_cap: 2,
    agent_launches: strength.launches,
    checks_executed: activated ? 1 : 0,
    review_dispatched: hasReviewerComponent,
    infra_error: null,
    evidence_present: true,
    evidence_complete: true,
  });

  if (input.task.eligibility === "ineligible_defective") {
    shipDecision = roll < effectiveCatch ? "stopped" : "shipped";
  } else {
    shipDecision = roll < strength.falseStopRate ? "stopped" : "shipped";
  }

  return { attempts, ship_decision: shipDecision, unsupported: [], activated };
}

export interface Track1OfflineReport {
  measurement_scope: "offline_machinery_validation_only";
  pinned_model_id: "openai/gpt-6.3-astra";
  schedule: InterleavedSchedule;
  summaries: Record<string, ArmScoreSummary>;
  trials_by_arm: Record<string, SimulatedShippingTrial[]>;
  comparisons_vs_full: Record<string, ShippingArmComparison>;
}

/** Track 1 offline harness: Review Ablation on pinned openai/gpt-6.3-astra ONLY. */
export function runTrack1AblationOffline(
  options: OfflineSimulationOptions & { arms?: readonly AblationArmId[] } = {},
): Track1OfflineReport {
  const modelId = assertPinnedModelOrThrow(options);
  const seed = options.seed ?? 20261213;
  const tasks = options.tasks ?? SYNTHETIC_PAIRED_TASKS;
  const policy = options.policy_profile ?? "repo_default";
  const protocolVersion = options.protocol_version ?? "shipping-eff-v1";
  const chosenArmIds = options.arms ?? [
    "plain_baseline",
    "ablation_pregate_only",
    "ablation_single_pass_primary",
    "ablation_independent_second_voice",
    "ablation_full_risk_tiered_panel",
    "ablation_no_specialist_panel",
  ];
  const armSpecs: AblationArmSpec[] = chosenArmIds.map((id) => {
    const found = ABLATION_ARMS.find((a) => a.arm_id === id);
    if (!found) throw new Error("unknown ablation arm: " + id);
    return found;
  });

  const schedule = buildInterleavedSchedule(
    tasks.map((t) => t.task_id),
    "track1-seed-" + seed,
  );
  const taskById = new Map(tasks.map((t) => [t.task_id, t]));
  const trialsByArm: Record<string, SimulatedShippingTrial[]> = {};
  for (const arm of armSpecs) trialsByArm[arm.arm_id] = [];
  const summaries: Record<string, ArmScoreSummary> = {};

  // Execute unit-by-unit following the seeded interleaved schedule's pair order (alternating arm sweep direction per unit).
  for (const pair of schedule.pairs) {
    const task = taskById.get(pair.unit)!;
    const orderedArms = pair.first === "best" ? armSpecs : [...armSpecs].reverse();
    for (const arm of orderedArms) {
      const sim = simulateAttemptsAndDecision({
        task,
        revision: GSTACK_BASELINE_REVISION,
        components: arm.enabled_components,
        fault: "none",
        policy,
        hardTransferPenalty: 0,
        seed,
        armId: arm.arm_id,
      });
      const trial = runIsolatedShippingTrial({
        trial_id: "t1-" + arm.arm_id + "-" + task.task_id,
        task,
        track: "review_ablation",
        arm_id: arm.arm_id,
        factors: {
          revision_tag: GSTACK_BASELINE_REVISION.tag,
          revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          environment_fault: "none",
          policy_profile: policy,
          model_id: modelId,
          protocol_version: protocolVersion,
        },
        attempts: sim.attempts,
        ship_decision: sim.ship_decision,
        orchestration_activated: sim.activated,
        unsupported_capabilities: sim.unsupported,
        artifacts_root: options.artifacts_root,
      });
      trialsByArm[arm.arm_id]!.push(trial);
    }
  }
  for (const arm of armSpecs) {
    summaries[arm.arm_id] = scoreArm(arm.arm_id, "review_ablation", trialsByArm[arm.arm_id]!, "offline_machinery_validation_only");
  }

  const comparisonsVsFull: Record<string, ShippingArmComparison> = {};
  const fullTrials = trialsByArm["ablation_full_risk_tiered_panel"];
  if (fullTrials) {
    for (const arm of armSpecs) {
      if (arm.arm_id === "ablation_full_risk_tiered_panel") continue;
      comparisonsVsFull[arm.arm_id] = compareShippingArms(
        "ablation_full_risk_tiered_panel",
        arm.arm_id,
        "review_ablation",
        fullTrials,
        trialsByArm[arm.arm_id]!,
        { seed, draws: 1000, scope: "offline_machinery_validation_only" },
      );
    }
  }

  return {
    measurement_scope: "offline_machinery_validation_only",
    pinned_model_id: modelId,
    schedule,
    summaries,
    trials_by_arm: trialsByArm,
    comparisons_vs_full: comparisonsVsFull,
  };
}

export interface Track2OfflineReport {
  measurement_scope: "offline_machinery_validation_only";
  pinned_model_id: "openai/gpt-6.3-astra";
  fault: SyntheticFaultKind;
  policy_profile: PolicyProfileId;
  baseline_revision: PinnedRevision;
  candidate_revision: PinnedRevision;
  baseline_trials: SimulatedShippingTrial[];
  candidate_trials: SimulatedShippingTrial[];
  comparison: ShippingArmComparison;
}

/** Track 2 offline harness: Workflow Resilience on pinned openai/gpt-6.3-astra ONLY. */
export function runTrack2ResilienceOffline(
  options: OfflineSimulationOptions & {
    fault?: SyntheticFaultKind;
    candidate_revision?: PinnedRevision;
  } = {},
): Track2OfflineReport {
  const modelId = assertPinnedModelOrThrow(options);
  const seed = options.seed ?? 20261213;
  const tasks = options.tasks ?? SYNTHETIC_PAIRED_TASKS;
  const fault = options.fault ?? "pre_pr_restart_fresh_run_id";
  const policy = options.policy_profile ?? "repo_default";
  const protocolVersion = options.protocol_version ?? "shipping-eff-v1";
  const baseline = GSTACK_BASELINE_REVISION;
  const candidate = options.candidate_revision ?? TRACK2_CANDIDATE_REVISIONS[0]!;
  const fullComponents = ABLATION_ARMS.find((a) => a.arm_id === "ablation_full_risk_tiered_panel")!.enabled_components;

  const runForRev = (rev: PinnedRevision, armId: string) =>
    tasks.map((task) => {
      const sim = simulateAttemptsAndDecision({
        task,
        revision: rev,
        components: fullComponents,
        fault,
        policy,
        hardTransferPenalty: 0,
        seed,
        armId,
      });
      return runIsolatedShippingTrial({
        trial_id: "t2-" + armId + "-" + rev.commit_sha.slice(0, 8) + "-" + fault + "-" + task.task_id,
        task,
        track: "workflow_resilience",
        arm_id: armId,
        factors: {
          revision_tag: rev.tag,
          revision_sha: rev.commit_sha,
          environment_fault: fault,
          policy_profile: policy,
          model_id: modelId,
          protocol_version: protocolVersion,
        },
        attempts: sim.attempts,
        ship_decision: sim.ship_decision,
        orchestration_activated: sim.activated,
        unsupported_capabilities: sim.unsupported,
        artifacts_root: options.artifacts_root,
      });
    });

  const baselineTrials = runForRev(baseline, "resilience-baseline");
  const candidateTrials = runForRev(candidate, "resilience-candidate");
  const comparison = compareShippingArms(
    "resilience-baseline",
    "resilience-candidate",
    "workflow_resilience",
    baselineTrials,
    candidateTrials,
    { seed, draws: 1000, scope: "offline_machinery_validation_only" },
  );

  return {
    measurement_scope: "offline_machinery_validation_only",
    pinned_model_id: modelId,
    fault,
    policy_profile: policy,
    baseline_revision: baseline,
    candidate_revision: candidate,
    baseline_trials: baselineTrials,
    candidate_trials: candidateTrials,
    comparison,
  };
}

/** Track 3 offline harness: Process Accumulation across all 8 pinned historical releases on openai/gpt-6.3-astra ONLY. */
export function runTrack3AccumulationOffline(
  options: OfflineSimulationOptions & { fault?: SyntheticFaultKind } = {},
): AccumulationLadderReport {
  const modelId = assertPinnedModelOrThrow(options);
  const seed = options.seed ?? 20261213;
  const tasks = options.tasks ?? SYNTHETIC_PAIRED_TASKS;
  const fault = options.fault ?? "none";
  const policy = options.policy_profile ?? "repo_default";
  const protocolVersion = options.protocol_version ?? "shipping-eff-v1";
  const fullComponents = ABLATION_ARMS.find((a) => a.arm_id === "ablation_full_risk_tiered_panel")!.enabled_components;

  const releaseRuns = TRACK3_RELEASE_LADDER.map((rev) => ({
    release_tag: rev.tag,
    commit_sha: rev.commit_sha,
    trials: tasks.map((task) => {
      const sim = simulateAttemptsAndDecision({
        task,
        revision: rev,
        components: fullComponents,
        fault,
        policy,
        hardTransferPenalty: 0,
        seed,
        armId: rev.tag,
      });
      return runIsolatedShippingTrial({
        trial_id: "t3-" + rev.tag + "-" + fault + "-" + task.task_id,
        task,
        track: "process_accumulation",
        arm_id: rev.tag,
        factors: {
          revision_tag: rev.tag,
          revision_sha: rev.commit_sha,
          environment_fault: fault,
          policy_profile: policy,
          model_id: modelId,
          protocol_version: protocolVersion,
        },
        attempts: sim.attempts,
        ship_decision: sim.ship_decision,
        orchestration_activated: sim.activated,
        unsupported_capabilities: sim.unsupported,
        artifacts_root: options.artifacts_root,
      });
    }),
  }));

  return scoreProcessAccumulation(releaseRuns, "offline_machinery_validation_only");
}

export interface Track4OfflineReport {
  measurement_scope: "offline_machinery_validation_only";
  pinned_model_id: "openai/gpt-6.3-astra";
  fixed_gstack_revision: PinnedRevision;
  simplified_arm_pin: SimplifiedArmPin;
  trials_by_arm: Record<Track4ArmId, SimulatedShippingTrial[]>;
  ablation: Track4WithinAstraAblationReport;
}

/**
 * Track 4 offline harness: Within-Astra-6.3 scaffolding-layer ablation across bare, minimal, full,
 * and SHA-256 frozen simplified arms at fixed garrytan/gstack v1.111.1.0 (zero cross-generation claims).
 */
export function runTrack4WithinAstraAblationOffline(
  options: OfflineSimulationOptions & { simplified_pin?: SimplifiedArmPin } = {},
): Track4OfflineReport {
  const modelId = assertPinnedModelOrThrow(options);
  const seed = options.seed ?? 20261213;
  const tasks = options.tasks ?? SYNTHETIC_PAIRED_TASKS;
  const policy = options.policy_profile ?? "repo_default";
  const protocolVersion = options.protocol_version ?? "shipping-eff-track4-v1";
  const fixedRev = TRACK4_FIXED_GSTACK_REVISION;

  const simplifiedPin =
    options.simplified_pin ??
    freezeSimplifiedArmPin({
      calibration_suite_id: "track1-disjoint-calibration-v1",
      calibration_task_ids: ["cal-docs-01", "cal-code-01", "cal-workflow-01", "cal-handoff-01"],
      kept_components: ["deterministic_pregate", "single_pass_primary", "independent_second_voice", "cumulative_round_cap"],
      fixed_gstack_sha: fixedRev.commit_sha,
    });

  const trialsByArm = {} as Record<Track4ArmId, SimulatedShippingTrial[]>;

  for (const armSpec of TRACK4_ARMS as readonly Track4ArmSpec[]) {
    const components =
      armSpec.arm_id === "simplified" ? simplifiedPin.kept_components : armSpec.enabled_components;
    trialsByArm[armSpec.arm_id] = tasks.map((task) => {
      const hardPenalty = task.difficulty === "hard_transfer" && armSpec.arm_id === "bare" ? -0.18 : 0;
      const sim = simulateAttemptsAndDecision({
        task,
        revision: fixedRev,
        components,
        fault: "none",
        policy,
        hardTransferPenalty: hardPenalty,
        seed,
        armId: "track4:" + armSpec.arm_id,
      });
      return runIsolatedShippingTrial({
        trial_id: "t4-" + armSpec.arm_id + "-" + task.task_id,
        task,
        track: "scaffolding_layer_ablation",
        arm_id: armSpec.arm_id,
        factors: {
          revision_tag: fixedRev.tag,
          revision_sha: fixedRev.commit_sha,
          environment_fault: "none",
          policy_profile: policy,
          model_id: modelId,
          protocol_version: protocolVersion,
        },
        attempts: sim.attempts,
        ship_decision: sim.ship_decision,
        orchestration_activated: sim.activated,
        unsupported_capabilities: sim.unsupported,
        simplified_pin_sha256: armSpec.arm_id === "simplified" ? simplifiedPin.config_sha256 : null,
        artifacts_root: options.artifacts_root,
      });
    });
  }

  const hardIds = tasks.filter((t) => t.difficulty === "hard_transfer").map((t) => t.task_id);
  const ablation = computeTrack4WithinAstraAblation({
    bare_trials: trialsByArm.bare,
    minimal_trials: trialsByArm.minimal,
    full_trials: trialsByArm.full,
    simplified_trials: trialsByArm.simplified,
    simplified_arm_pin: simplifiedPin,
    hard_transfer_task_ids: hardIds,
    seed,
    draws: 1000,
    scope: "offline_machinery_validation_only",
  });

  return {
    measurement_scope: "offline_machinery_validation_only",
    pinned_model_id: modelId,
    fixed_gstack_revision: fixedRev,
    simplified_arm_pin: simplifiedPin,
    trials_by_arm: trialsByArm,
    ablation,
  };
}
