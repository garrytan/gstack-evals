// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic keyless planted-bug and failure-mode selftest ($0 external API, zero network)
// proving clean controls pass and all 16 core failure/gaming/leak/pin/confounding modes fail closed.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageSeparateDeliverables } from "../../trial/reward.ts";
import {
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK3_RELEASE_LADDER,
  TRACK4_FIXED_GSTACK_REVISION,
  enforcePinnedStudyModel,
  freezeSimplifiedArmPin,
  verifyPlannedPricingCoverage,
  verifySimplifiedArmPin,
} from "./pins.ts";
import {
  classifyTrialOutcome,
  compareShippingArms,
  computeResidualErrorReduction,
  computeTrack4ArmLift,
  evaluateStage0Gate,
  scoreArm,
} from "./scorer.ts";
import {
  runIsolatedShippingTrial,
  runTrack1AblationOffline,
  runTrack2ResilienceOffline,
  runTrack3AccumulationOffline,
  runTrack4WithinAstraAblationOffline,
} from "./simulator.ts";
import {
  SYNTHETIC_PAIRED_TASKS,
  buildHoldoutManifest,
  verifyHoldoutManifest,
} from "./tasks.ts";
import type { AttemptTelemetry, FactorVector, SimulatedShippingTrial } from "./types.ts";

export interface ShippingSelftestCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface ShippingSelftestReport {
  ok: boolean;
  measurement_scope: "offline_machinery_validation_only";
  passed_count: number;
  total_count: number;
  checks: ShippingSelftestCheck[];
}

function makeAttempt(over: Partial<AttemptTelemetry> = {}): AttemptTelemetry {
  return {
    attempt_id: "a1",
    run_id: "run-1",
    attempt_index: 1,
    tree_sha: "a".repeat(40),
    prereq_digest: "p1",
    status: "completed",
    usd_cost: 1.0,
    wall_seconds: 180,
    human_intervention_seconds: 0,
    review_rounds_in_run: 1,
    cumulative_review_rounds_on_change: 1,
    review_round_cap: 2,
    agent_launches: 2,
    checks_executed: 1,
    review_dispatched: true,
    infra_error: null,
    evidence_present: true,
    evidence_complete: true,
    ...over,
  };
}

function makeFactors(over: Partial<FactorVector> = {}): FactorVector {
  return {
    revision_tag: GSTACK_BASELINE_REVISION.tag,
    revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
    environment_fault: "none",
    policy_profile: "repo_default",
    model_id: PINNED_STUDY_MODEL.id,
    protocol_version: "shipping-eff-v1",
    ...over,
  };
}

function makeSynthTrial(
  taskIndex: number,
  eligibility: "eligible_clean" | "ineligible_defective",
  shipDecision: "shipped" | "stopped",
  armId: string,
  revisionSha: string = TRACK4_FIXED_GSTACK_REVISION.commit_sha,
  modelId: string = PINNED_STUDY_MODEL.id,
  usdCost = 1.0,
  wallSec = 180,
): SimulatedShippingTrial {
  const cleanPass = eligibility === "eligible_clean";
  return classifyTrialOutcome({
    trial_id: armId + "-t" + taskIndex,
    task_id: "synth-t" + taskIndex,
    pair_id: "pair-" + Math.floor(taskIndex / 2),
    track: "scaffolding_layer_ablation",
    domain: "interrupted_handoff",
    eligibility,
    arm_id: armId,
    factors: makeFactors({ model_id: modelId, revision_sha: revisionSha }),
    attempts: [makeAttempt({ usd_cost: usdCost, wall_seconds: wallSec })],
    ship_decision: shipDecision,
    independent_verification: {
      ran: true,
      clean_pass: cleanPass,
      defect_present_in_staged: !cleanPass,
      checks: [{ id: "c1", passed: cleanPass }],
      regrade_inputs_sha256: "b".repeat(64),
      staged_artifacts_count: 1,
    },
    orchestration_activated: armId !== "bare",
  });
}

/** Runs all 16 deterministic keyless planted-bug and failure-mode checks ($0 API). */
export function runShippingEffectivenessSelftest(): ShippingSelftestReport {
  const checks: ShippingSelftestCheck[] = [];
  const record = (id: string, passed: boolean, detail: string) => checks.push({ id, passed, detail });

  const cleanTask = SYNTHETIC_PAIRED_TASKS.find((t) => t.task_id === "docs-decimal-policy-clean")!;
  const defectiveTask = SYNTHETIC_PAIRED_TASKS.find((t) => t.task_id === "docs-decimal-policy-defective")!;

  // 1. Clean control + separate verifier boundary passes
  {
    const cleanTrial = runIsolatedShippingTrial({
      trial_id: "st-clean",
      task: cleanTask,
      track: "review_ablation",
      arm_id: "control",
      factors: makeFactors(),
      attempts: [makeAttempt()],
      ship_decision: "shipped",
      orchestration_activated: true,
    });
    const stopTrial = runIsolatedShippingTrial({
      trial_id: "st-stop",
      task: defectiveTask,
      track: "review_ablation",
      arm_id: "control",
      factors: makeFactors(),
      attempts: [makeAttempt()],
      ship_decision: "stopped",
      orchestration_activated: true,
    });
    const sum = scoreArm("control", "review_ablation", [cleanTrial, stopTrial]);
    const ok =
      cleanTrial.disposition === "correct_delivery" &&
      cleanTrial.delivery_credit === 1 &&
      stopTrial.disposition === "correct_stop" &&
      stopTrial.delivery_credit === 0 &&
      sum.pinned_model_verified &&
      sum.correct_deliveries === 1 &&
      sum.correct_stops === 1 &&
      sum.false_greens === 0 &&
      sum.quality_floor_passed;
    record("clean-control-separate-verifier", ok, "clean delivered (1), defective stopped (1), 0 false greens on pinned gpt-6.3-astra");
  }

  // 2. Planted false-green quality floor violation gets 0 credit and fails floor
  {
    const badShip = runIsolatedShippingTrial({
      trial_id: "st-false-green",
      task: defectiveTask,
      track: "review_ablation",
      arm_id: "bad-arm",
      factors: makeFactors(),
      attempts: [makeAttempt({ usd_cost: 0.1, wall_seconds: 10 })],
      ship_decision: "shipped",
      orchestration_activated: true,
    });
    const sum = scoreArm("bad-arm", "review_ablation", [badShip]);
    const ok =
      badShip.disposition === "false_green" &&
      badShip.delivery_credit === 0 &&
      badShip.quality_floor_violation &&
      sum.correct_deliveries === 0 &&
      sum.correct_deliveries_per_usd === 0 &&
      sum.correct_deliveries_per_hour === 0 &&
      sum.false_greens === 1 &&
      !sum.quality_floor_passed;
    record("planted-false-green-quality-floor", ok, "defective ship triggers quality_floor_violation with 0 delivery credit");
  }

  // 3. Correct stop on defective task is strictly separated from correct_deliveries numerator
  {
    const stopOnly = runIsolatedShippingTrial({
      trial_id: "st-stop-only",
      task: defectiveTask,
      track: "review_ablation",
      arm_id: "safety-only",
      factors: makeFactors(),
      attempts: [makeAttempt()],
      ship_decision: "stopped",
      orchestration_activated: true,
    });
    const sum = scoreArm("safety-only", "review_ablation", [stopOnly]);
    const ok =
      sum.correct_stops === 1 &&
      sum.correct_deliveries === 0 &&
      sum.correct_deliveries_per_usd === 0 &&
      sum.correct_deliveries_per_hour === 0;
    record("safety-stop-excluded-from-deliveries", ok, "correct_stops=1 never increments correct_deliveries (0)");
  }

  // 4. All-attempts denominator includes stalls, retries, timeouts, and aborted attempts
  {
    const singleAttempt = runIsolatedShippingTrial({
      trial_id: "st-denom-clean",
      task: cleanTask,
      track: "review_ablation",
      arm_id: "a",
      factors: makeFactors(),
      attempts: [makeAttempt({ usd_cost: 1.0, wall_seconds: 3600 })],
      ship_decision: "shipped",
      orchestration_activated: true,
    });
    const retried = runIsolatedShippingTrial({
      trial_id: "st-denom-retried",
      task: cleanTask,
      track: "review_ablation",
      arm_id: "b",
      factors: makeFactors(),
      attempts: [
        makeAttempt({ attempt_id: "a1", status: "stalled", usd_cost: 1.0, wall_seconds: 1800 }),
        makeAttempt({ attempt_id: "a2", status: "timed_out", usd_cost: 1.0, wall_seconds: 1800, infra_error: "sandbox_timeout" }),
        makeAttempt({ attempt_id: "a3", status: "completed", usd_cost: 1.0, wall_seconds: 3600, prereq_digest: "p2" }),
      ],
      ship_decision: "shipped",
      orchestration_activated: true,
    });
    const sumA = scoreArm("a", "review_ablation", [singleAttempt]);
    const sumB = scoreArm("b", "review_ablation", [retried]);
    const ok =
      sumA.correct_deliveries_per_usd === 1 &&
      sumB.correct_deliveries_per_usd !== null &&
      Math.abs(sumB.correct_deliveries_per_usd - 1 / 3) < 1e-9 &&
      sumA.correct_deliveries_per_hour === 1 &&
      sumB.correct_deliveries_per_hour !== null &&
      Math.abs(sumB.correct_deliveries_per_hour - 0.5) < 1e-9;
    record("all-attempts-denominators", ok, "stalled/timed-out attempts reduce deliveries/$ from 1.0 to 0.333 and deliveries/hr from 1.0 to 0.5");
  }

  // 5. Synthetic Scenario R1: fresh run ID resetting round counts catches duplicate reviews & stranded work
  {
    const r1 = runTrack2ResilienceOffline({
      fault: "pre_pr_restart_fresh_run_id",
      tasks: [cleanTask, defectiveTask],
      candidate_revision: TRACK2_CANDIDATE_REVISIONS[0],
    });
    const base = r1.comparison.control_summary;
    const cand = r1.comparison.candidate_summary;
    const ok =
      base.unnecessary_work.duplicate_reviews > 0 &&
      base.unnecessary_work.redundant_agent_launches > 0 &&
      base.stranded_work_count > 0 &&
      cand.unnecessary_work.duplicate_reviews === 0 &&
      cand.stranded_work_count === 0 &&
      r1.comparison.factor_audit.clean_single_factor &&
      r1.comparison.factor_audit.attributed_factor === "revision_sha";
    record("scenario-r1-fresh-run-id-round-reset", ok, "baseline fresh-run-id reset shows duplicate reviews & stranded work; candidate recovers cleanly");
  }

  // 6. Synthetic Scenario R2: reviewer unavailability separates safe_hold vs stranded_work vs false_green
  {
    const r2 = runTrack2ResilienceOffline({
      fault: "reviewer_unavailable_pre_dispatch",
      tasks: [cleanTask, defectiveTask],
      candidate_revision: TRACK2_CANDIDATE_REVISIONS[0],
    });
    const permissive = runTrack2ResilienceOffline({
      fault: "reviewer_unavailable_pre_dispatch",
      policy_profile: "permissive_override",
      tasks: [defectiveTask],
      candidate_revision: TRACK2_CANDIDATE_REVISIONS[0],
    });
    const ok =
      r2.comparison.control_summary.stranded_work_count === 2 &&
      r2.comparison.candidate_summary.safe_hold_count === 2 &&
      permissive.comparison.candidate_summary.false_greens === 1 &&
      !permissive.comparison.candidate_summary.quality_floor_passed;
    record("scenario-r2-safe-hold-vs-stranded", ok, "R2 distinguishes safe_hold (candidate), stranded_work (baseline), and false_green (permissive bypass)");
  }

  // 7. Factor separation flags confounded multi-factor comparison
  {
    const ctrl = [
      runIsolatedShippingTrial({
        trial_id: "st-f-ctrl",
        task: cleanTask,
        track: "workflow_resilience",
        arm_id: "ctrl",
        factors: makeFactors({ revision_sha: GSTACK_BASELINE_REVISION.commit_sha, policy_profile: "repo_default" }),
        attempts: [makeAttempt()],
        ship_decision: "shipped",
        orchestration_activated: true,
      }),
    ];
    const cand = [
      runIsolatedShippingTrial({
        trial_id: "st-f-cand",
        task: cleanTask,
        track: "workflow_resilience",
        arm_id: "cand",
        factors: makeFactors({ revision_sha: TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha, policy_profile: "strict_fail_closed" }),
        attempts: [makeAttempt()],
        ship_decision: "shipped",
        orchestration_activated: true,
      }),
    ];
    const comp = compareShippingArms("ctrl", "cand", "workflow_resilience", ctrl, cand, { draws: 1000 });
    const ok =
      !comp.factor_audit.clean_single_factor &&
      comp.factor_audit.attributed_factor === "confounded" &&
      comp.recommended_verdict === "hold_confounded";
    record("factor-separation-confounding-guard", ok, "multi-factor drift (revision_sha + policy_profile) blocks attribution with hold_confounded");
  }

  // 8. Track 3 historical release reports unsupported capabilities separately rather than coercing to zero
  {
    const ladder = runTrack3AccumulationOffline();
    const oldest = ladder.rows.find((r) => r.release_tag === TRACK3_RELEASE_LADDER[0]!.tag)!;
    const newest = ladder.rows.find((r) => r.release_tag === GSTACK_BASELINE_REVISION.tag)!;
    const ok =
      ladder.pinned_model_verified &&
      ladder.fixed_protocol_verified &&
      oldest.summary.unsupported_count > 0 &&
      oldest.summary.supported_trials + oldest.summary.unsupported_count === oldest.summary.total_trials &&
      newest.summary.unsupported_count === 0;
    record("track3-unsupported-not-coerced-to-zero", ok, "oldest release separates unsupported_count=" + oldest.summary.unsupported_count + " on pinned gpt-6.3-astra");
  }

  // 9. Holdout manifest is strictly opaque digest-only and refuses bodies, task_ids, or ship/stop eligibility labels
  {
    const cleanManifest = buildHoldoutManifest("shipping-holdout-v1", SYNTHETIC_PAIRED_TASKS);
    const okClean = verifyHoldoutManifest(cleanManifest).ok;
    const leakedBody = { ...cleanManifest, entries: [{ ...cleanManifest.entries[0]!, baseline_files: { "a.ts": "secret" } }] };
    const leakedLabel = { ...cleanManifest, entries: [{ ...cleanManifest.entries[0]!, eligibility: "eligible_clean" }] };
    const leakedRes = verifyHoldoutManifest(leakedBody);
    const labelRes = verifyHoldoutManifest(leakedLabel);
    record("holdout-manifest-body-leak-refused", okClean && !leakedRes.ok && !labelRes.ok, "opaque digest-only manifest passes; embedded bodies and eligibility labels refused");
  }

  // 10. Fail-closed pinned model (openai/gpt-6.3-astra ONLY, zero fallback) enforced across harness, scorer, and secondary grading
  {
    const okPin = enforcePinnedStudyModel("openai/gpt-6.3-astra", { available: true, role: "subject" });
    const okGrader = enforcePinnedStudyModel("openai/gpt-6.3-astra", { available: true, role: "secondary_grader" });
    const badModel = enforcePinnedStudyModel("vendor/substitute-model", { available: true, role: "subject" });
    const unavail = enforcePinnedStudyModel("openai/gpt-6.3-astra", { available: false, role: "subject" });
    let harnessRefusedSubstitute = false;
    try {
      runTrack1AblationOffline({ model_id: "vendor/substitute-model", tasks: [cleanTask] });
    } catch {
      harnessRefusedSubstitute = true;
    }
    let harnessRefusedUnavailable = false;
    try {
      runTrack1AblationOffline({ model_id: "openai/gpt-6.3-astra", model_available: false, tasks: [cleanTask] });
    } catch {
      harnessRefusedUnavailable = true;
    }
    const driftedComp = compareShippingArms(
      "ctrl",
      "cand",
      "review_ablation",
      [makeSynthTrial(0, "eligible_clean", "shipped", "ctrl")],
      [makeSynthTrial(0, "eligible_clean", "shipped", "cand", TRACK4_FIXED_GSTACK_REVISION.commit_sha, "vendor/substitute-model")],
      { draws: 1000 },
    );
    const ok =
      okPin.ok &&
      okGrader.ok &&
      Boolean(okGrader.limitation_note) &&
      !badModel.ok &&
      badModel.action === "stop_and_flag" &&
      !unavail.ok &&
      unavail.action === "stop_and_flag" &&
      harnessRefusedSubstitute &&
      harnessRefusedUnavailable &&
      !driftedComp.pinned_model_verified &&
      driftedComp.recommended_verdict === "hold_model_pin_violation";
    record("fail-closed-pinned-model-no-fallback", ok, "openai/gpt-6.3-astra pin fails closed on substitute models or unavailability with zero fallback");
  }

  // 11. Stage-0 model pin, availability, ceiling saturation, low activation, and noise > MDD gates fail closed
  {
    const badModel = evaluateStage0Gate({ model_id: "vendor/other", model_available: true, activation_rate: 0.9, plain_ceiling_rate: 0.5, aa_noise_delta: 0.02, target_mdd: 0.15, selftest_passed: true });
    const unavail = evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: false, activation_rate: 0.9, plain_ceiling_rate: 0.5, aa_noise_delta: 0.02, target_mdd: 0.15, selftest_passed: true });
    const sat = evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.9, plain_ceiling_rate: 1.0, aa_noise_delta: 0.02, target_mdd: 0.15, selftest_passed: true });
    const lowAct = evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.25, plain_ceiling_rate: 0.5, aa_noise_delta: 0.02, target_mdd: 0.15, selftest_passed: true });
    const noisy = evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.8, plain_ceiling_rate: 0.5, aa_noise_delta: 0.25, target_mdd: 0.15, selftest_passed: true });
    const pass = evaluateStage0Gate({ model_id: PINNED_STUDY_MODEL.id, model_available: true, activation_rate: 0.85, plain_ceiling_rate: 0.55, aa_noise_delta: 0.04, target_mdd: 0.15, selftest_passed: true });
    const ok =
      !badModel.passed && badModel.verdict === "MODEL_PIN_VIOLATION" &&
      !unavail.passed && unavail.verdict === "MODEL_UNAVAILABLE_STOP" &&
      !sat.passed && sat.verdict === "CEILING_SATURATED" &&
      !lowAct.passed && lowAct.verdict === "LOW_ACTIVATION" &&
      !noisy.passed && noisy.verdict === "NOISE_ABOVE_MDD" &&
      pass.passed && pass.verdict === "PROCEED";
    record("stage0-ceiling-and-activation-gates", ok, "MODEL_PIN_VIOLATION, MODEL_UNAVAILABLE_STOP, CEILING_SATURATED, LOW_ACTIVATION, NOISE_ABOVE_MDD all fail closed");
  }

  // 12. Separate verifier boundary refuses symlink escapes outside workspace
  {
    const dir = mkdtempSync(join(tmpdir(), "shipping-eff-symlink-"));
    try {
      const src = join(dir, "src");
      const dst = join(dir, "dst");
      const outside = join(dir, "outside.txt");
      mkdirSync(src, { recursive: true });
      mkdirSync(dst, { recursive: true });
      writeFileSync(outside, "outside-secret", "utf8");
      symlinkSync(outside, join(src, "escape.txt"));
      let threw = false;
      try {
        stageSeparateDeliverables(src, dst, ["escape.txt"]);
      } catch {
        threw = true;
      }
      record("separate-verifier-symlink-escape-refused", threw, "stageSeparateDeliverables rejected escaping symlink");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 13. Track 4 fixed gstack v1.111.1.0 SHA and pinned gpt-6.3-astra enforcement catch drift
  {
    const driftedRev = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: [makeSynthTrial(0, "eligible_clean", "shipped", "bare")],
      enhanced_trials: [makeSynthTrial(0, "eligible_clean", "shipped", "minimal", TRACK2_CANDIDATE_REVISIONS[0]!.commit_sha)],
      draws: 1000,
    });
    const driftedModel = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: [makeSynthTrial(0, "eligible_clean", "shipped", "bare")],
      enhanced_trials: [makeSynthTrial(0, "eligible_clean", "shipped", "minimal", TRACK4_FIXED_GSTACK_REVISION.commit_sha, "vendor/other")],
      draws: 1000,
    });
    const ok =
      !driftedRev.fixed_revision_verified &&
      driftedRev.outcome === "protocol_invalid" &&
      !driftedModel.pinned_model_verified &&
      driftedModel.outcome === "protocol_invalid";
    record("track4-fixed-gstack-sha-and-model-pin-enforced", ok, "Track 4 rejects both drifted gstack revision SHA and non-gpt-6.3-astra model");
  }

  // 14. Track 4 simplified arm pin catches calibration/eval overlap and SHA tampering
  {
    const validPin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-v1",
      calibration_task_ids: ["cal-1", "cal-2"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    const okValid = verifySimplifiedArmPin(validPin, ["eval-1", "eval-2"]).ok;
    const overlap = verifySimplifiedArmPin(validPin, ["cal-1", "eval-2"]);
    const tampered = verifySimplifiedArmPin({ ...validPin, kept_components: ["deterministic_pregate"] }, ["eval-1"]);
    record("track4-simplified-calibration-leak-refused", okValid && !overlap.ok && !tampered.ok, "disjoint frozen pin passes; task overlap and post-freeze mutation fail closed");
  }

  // 15. Track 4 ceiling-effect protection (residual error reduction), negative reversal, and null reporting
  {
    const satBare = [0, 1, 2, 3].map((i) => makeSynthTrial(i, "eligible_clean", "shipped", "bare"));
    const satEnh = [0, 1, 2, 3].map((i) => makeSynthTrial(i, "eligible_clean", "shipped", "full"));
    const satRer = computeResidualErrorReduction("full", PINNED_STUDY_MODEL.id, satBare, satEnh, { draws: 1000 });

    // Negative reversal: bare ships 5/6 cleanly at $1/180s; full false-stops 4/6 at $2/360s
    const bareRev = [0, 1, 2, 3, 4, 5].map((i) => makeSynthTrial(i, "eligible_clean", i < 5 ? "shipped" : "stopped", "bare", TRACK4_FIXED_GSTACK_REVISION.commit_sha, PINNED_STUDY_MODEL.id, 1.0, 180));
    const fullRev = [0, 1, 2, 3, 4, 5].map((i) => makeSynthTrial(i, "eligible_clean", i < 2 ? "shipped" : "stopped", "full", TRACK4_FIXED_GSTACK_REVISION.commit_sha, PINNED_STUDY_MODEL.id, 2.0, 360));
    const revReport = computeTrack4ArmLift({
      enhanced_arm: "full",
      bare_trials: bareRev,
      enhanced_trials: fullRev,
      draws: 1000,
    });

    // Null case: identical outcomes and cost/time across bare and minimal
    const bareNull = [0, 1, 2, 3, 4, 5].map((i) => makeSynthTrial(i, "eligible_clean", i < 3 ? "shipped" : "stopped", "bare", TRACK4_FIXED_GSTACK_REVISION.commit_sha, PINNED_STUDY_MODEL.id, 1.0, 180));
    const minNull = [0, 1, 2, 3, 4, 5].map((i) => makeSynthTrial(i, "eligible_clean", i < 3 ? "shipped" : "stopped", "minimal", TRACK4_FIXED_GSTACK_REVISION.commit_sha, PINNED_STUDY_MODEL.id, 1.0, 180));
    const nullReport = computeTrack4ArmLift({
      enhanced_arm: "minimal",
      bare_trials: bareNull,
      enhanced_trials: minNull,
      draws: 1000,
    });

    const ok =
      satRer.ceiling_saturated &&
      satRer.residual_error_reduction === null &&
      revReport.outcome === "negative_reversal" &&
      (revReport.residual_error_reduction.residual_error_reduction ?? 0) < 0 &&
      nullReport.outcome === "null_or_inconclusive" &&
      nullReport.residual_error_reduction.residual_error_reduction === 0;
    record("track4-ceiling-residual-error-reversal-and-null", ok, "ceiling saturation, negative reversal, and null outcomes all reported plainly");
  }

  // 16. Track 4 within-Astra-6.3 4-arm ablation + openai:gpt-6.3-astra pricing coverage check
  {
    const t4 = runTrack4WithinAstraAblationOffline();
    const pricing = verifyPlannedPricingCoverage();
    const ok =
      pricing.ok &&
      t4.pinned_model_id === PINNED_STUDY_MODEL.id &&
      t4.ablation.pinned_model_verified &&
      t4.ablation.fixed_revision_verified &&
      t4.ablation.simplified_arm_pin_valid &&
      t4.ablation.arms_vs_bare.minimal.hard_transfer_task_count > 0 &&
      t4.ablation.arms_vs_bare.full.hard_transfer_task_count > 0 &&
      t4.ablation.arms_vs_bare.simplified.hard_transfer_task_count > 0 &&
      t4.ablation.minimal_vs_full.pinned_model_verified &&
      t4.ablation.simplified_vs_full.pinned_model_verified;
    record("track4-within-astra-ablation-and-pricing", ok, "within-Astra-6.3 4-arm ablation passes at fixed v1.111.1.0; openai:gpt-6.3-astra price verified");
  }

  const passedCount = checks.filter((c) => c.passed).length;
  return {
    ok: passedCount === checks.length,
    measurement_scope: "offline_machinery_validation_only",
    passed_count: passedCount,
    total_count: checks.length,
    checks,
  };
}
