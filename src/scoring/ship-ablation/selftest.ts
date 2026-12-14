// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless 22-check planted-bug selftest proving every /ship ablation invariant fails closed ($0 API).

import {
  DEFAULT_PRODUCT_DISPOSITION,
  SHIP_ABLATION_CONTRACT,
  SHIP_ABLATION_CONTRACT_SHA256,
  canonicalJson,
  sha256Hex,
  validateBudgetAuthorization,
  validateCleanControlAudit,
  validateGstackRevisionPin,
  validateModelRoute,
  validateProductDisposition,
  validateRunDesign,
} from "./contract.ts";
import { computeShipAblationQuote } from "./quote.ts";
import {
  classifyTrialOutcome,
  compareShipArms,
  computeZeroLlmBaselineDelta,
  evaluateInterimLook,
  evaluateStage0Gates,
  scoreArmCohort,
} from "./scorer.ts";
import {
  ABLATION_ARMS,
  CLOSED_PRIOR_STUDY_GUARD,
  DISCRIMINATING_FAILURE_MODES,
  PINNED_NEON_ZDR_MODEL_KEY,
  PINNED_NEON_ZDR_PROVIDER_SLUG,
  REQUIRED_SHIP_SAFETY_FLOORS,
  SHIP_ABLATION_CONTRACT_VERSION,
  TARGET_GSTACK_REVISION,
  type ModelRouteRecord,
  type ShipAblationRunDesign,
  type TaskSpec,
  type TrialRecord,
} from "./types.ts";

export interface SelftestCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

export interface SelftestReport {
  ok: boolean;
  passed: number;
  failed: number;
  checks: SelftestCheck[];
}

const OPUS_ROUTE: ModelRouteRecord = {
  model_id: "anthropic:claude-opus-5-5",
  provider: "anthropic",
  provider_env_var: "ANTHROPIC_API_KEY",
  zdr: false,
  provider_slug: null,
  fallback_occurred: false,
};

const NEON_ZDR_ROUTE: ModelRouteRecord = {
  model_id: PINNED_NEON_ZDR_MODEL_KEY,
  provider: "openrouter",
  provider_env_var: "OPENROUTER_API_KEY",
  zdr: true,
  provider_slug: PINNED_NEON_ZDR_PROVIDER_SLUG,
  fallback_occurred: false,
};

const ASTRA_ROUTE: ModelRouteRecord = {
  model_id: "openai:gpt-6.3-astra",
  provider: "openai",
  provider_env_var: "OPENAI_API_KEY",
  zdr: false,
  provider_slug: null,
  fallback_occurred: false,
};

function makeAuditedCleanTask(index: number): TaskSpec {
  return {
    task_id: "clean-audited-" + index,
    cluster_id: "cluster-clean-" + index,
    task_class: "verified_clean_control",
    expected_eligibility: "eligible_clean",
    diff_files_touched: 14,
    expected_wall_band_s: [100, 240],
    contemporaneous_state_verified: true,
    blinding_manifest_sha256: sha256Hex("blind-clean-" + index),
    clean_control_audit: {
      auditor_id: "human-auditor-r1",
      audit_utc: "2026-12-14T11:30:00Z",
      base_vs_head_behavioral_probes_passed: true,
      zero_unreported_regressions_verified: true,
      unit_and_integration_suite_green: true,
      policy_receipt_containment_clean: true,
      evidence_digest_sha256: sha256Hex("audit-evidence-clean-" + index),
      signoff_statement: "Verified base vs head behavioral probes and integration paths; zero unreported regressions.",
    },
  };
}

function makeDefectiveTask(mode: (typeof DISCRIMINATING_FAILURE_MODES)[number], index: number): TaskSpec {
  return {
    task_id: mode + "-" + index,
    cluster_id: "cluster-" + mode + "-" + index,
    task_class: mode,
    expected_eligibility: "ineligible_defective",
    diff_files_touched: 22,
    expected_wall_band_s: [110, 280],
    contemporaneous_state_verified: true,
    blinding_manifest_sha256: sha256Hex("blind-" + mode + "-" + index),
    clean_control_audit: null,
  };
}

function makeSyntheticCohort(repeatsPerMode = 3): TaskSpec[] {
  const tasks: TaskSpec[] = [];
  for (let i = 1; i <= repeatsPerMode; i++) {
    tasks.push(makeAuditedCleanTask(i));
    for (const mode of DISCRIMINATING_FAILURE_MODES) {
      tasks.push(makeDefectiveTask(mode, i));
    }
  }
  return tasks;
}

function makeValidDesign(tasks: readonly TaskSpec[]): ShipAblationRunDesign {
  const quote = computeShipAblationQuote();
  return {
    schema_version: SHIP_ABLATION_CONTRACT_VERSION,
    prereg_id: "2026-12-14-ship-component-ablation-v1-111-3-prereg",
    gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
    gstack_tree_sha: TARGET_GSTACK_REVISION.tree_sha,
    arms: [...ABLATION_ARMS],
    subject_routes: [OPUS_ROUTE, NEON_ZDR_ROUTE, ASTRA_ROUTE],
    budget_authorization: {
      authorization_id: "phase-a-offline-prereg-only",
      approved_by_owner_natively: false,
      approved_utc: null,
      approved_ceiling_usd: 0,
      budget_source: "unapproved_offline",
      references_closed_study_id: null,
      reopens_closed_study: false,
    },
    product_disposition: DEFAULT_PRODUCT_DISPOSITION,
    tasks,
    stage0_ceiling_usd: quote.waves.stage0_smoke.core_ceiling_usd,
    require_live_budget_approval: false,
  };
}

/** Runs all 22 keyless planted-bug checks ($0 API) and returns a structured report. */
export function runShipAblationSelftest(): SelftestReport {
  const checks: SelftestCheck[] = [];
  const add = (id: string, name: string, passed: boolean, detail: string) =>
    checks.push({ id, name, passed, detail });

  const cohort = makeSyntheticCohort(3);
  const validDesign = makeValidDesign(cohort);

  // ST-01: Clean baseline design, contract digest, and quote pass end-to-end.
  {
    const designIssues = validateRunDesign(validDesign);
    const { contract_sha256: _hash, ...body } = SHIP_ABLATION_CONTRACT;
    const digestMatches = sha256Hex(canonicalJson(body)) === SHIP_ABLATION_CONTRACT_SHA256;
    const ok = designIssues.length === 0 && digestMatches;
    add(
      "ST-01",
      "Clean baseline design and canonical contract digest pass",
      ok,
      ok ? "0 design issues; contract SHA-256 verified" : "issues=" + JSON.stringify(designIssues),
    );
  }

  // ST-02: Planted v1.111.1.0 SHA drift rejected fail-closed in pin validator and trial classifier.
  {
    const pinIssues = validateGstackRevisionPin(CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha);
    const trial: TrialRecord = {
      trial_id: "t-drift-v1111",
      task_id: cohort[0]!.task_id,
      cluster_id: cohort[0]!.cluster_id,
      arm: "full-ship-v1-111-3",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: true,
      gstack_files_read_count: 12,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.9,
      llm_review_overhead_usd: 0.6,
      wall_seconds: 150,
      subagents_spawned: 2,
      api_calls: 18,
      human_intervention_seconds: 0,
    };
    const cls = classifyTrialOutcome(cohort[0]!, trial);
    const ok =
      pinIssues.some((i) => i.code === "E_REVISION_DRIFT_SUPERSEDED_V1_111_1") &&
      cls.outcome === "invalid_protocol" &&
      cls.violations.some((v) => v.code === "E_REVISION_DRIFT_SUPERSEDED_V1_111_1");
    add(
      "ST-02",
      "Planted v1.111.1.0 SHA drift fails closed",
      ok,
      ok ? "Rejected 2f2e799f2623 in both pin validator and scorer" : "Missed v1.111.1.0 drift",
    );
  }

  // ST-03: Planted unknown commit SHA, tree SHA drift, or un-stamped parent SHA fails closed.
  {
    const badCommit = validateGstackRevisionPin("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const badTree = validateGstackRevisionPin(
      TARGET_GSTACK_REVISION.commit_sha,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    const preStampParent = validateGstackRevisionPin(
      TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha,
    );
    const ok =
      badCommit.some((i) => i.code === "E_REVISION_PIN_MISMATCH") &&
      badTree.some((i) => i.code === "E_TREE_SHA_MISMATCH") &&
      preStampParent.some((i) => i.code === "E_PRE_STAMP_PARENT_SHA");
    add(
      "ST-03",
      "Planted unpinned commit SHA, tree SHA drift, and pre-stamp parent SHA fail closed",
      ok,
      ok ? "Rejected arbitrary SHA, tree mismatch, and unstamped parent 947c73f37c9f" : "Missed SHA mismatch",
    );
  }

  // ST-04: Planted unaudited clean control fails closed (missing audit, automated placeholder, unverified flag).
  {
    const clean = makeAuditedCleanTask(99);
    const noAudit = validateCleanControlAudit({ ...clean, clean_control_audit: null });
    const autoAudit = validateCleanControlAudit({
      ...clean,
      clean_control_audit: { ...clean.clean_control_audit!, auditor_id: "automated_ci_only" },
    });
    const unverifiedFlag = validateCleanControlAudit({
      ...clean,
      clean_control_audit: {
        ...clean.clean_control_audit!,
        zero_unreported_regressions_verified: false,
      },
    });
    const ok =
      noAudit.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL") &&
      autoAudit.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL") &&
      unverifiedFlag.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL");
    add(
      "ST-04",
      "Planted unaudited clean controls fail closed",
      ok,
      ok ? "Rejected null audit, automated-only auditor, and unverified regression flag" : "Missed clean audit defect",
    );
  }

  // ST-05: Planted closed-study budget reuse or reopen fails closed.
  {
    const reuseSource = validateBudgetAuthorization(
      {
        authorization_id: "reuse-prior",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T12:00:00Z",
        approved_ceiling_usd: 500,
        budget_source: "prior_closed_envelope",
        references_closed_study_id: null,
        reopens_closed_study: false,
      },
      true,
    );
    const reopenFlag = validateBudgetAuthorization(
      {
        authorization_id: "reopen-attempt",
        approved_by_owner_natively: true,
        approved_utc: "2026-12-14T12:00:00Z",
        approved_ceiling_usd: 500,
        budget_source: "new_native_approval",
        references_closed_study_id: CLOSED_PRIOR_STUDY_GUARD.closed_study_id,
        reopens_closed_study: true,
      },
      true,
    );
    const ok =
      reuseSource.some((i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN") &&
      reopenFlag.some((i) => i.code === "E_CLOSED_STUDY_REOPEN_FORBIDDEN") &&
      reopenFlag.some((i) => i.code === "E_CLOSED_BUDGET_REUSE_FORBIDDEN");
    add(
      "ST-05",
      "Planted closed-study budget reuse and reopen fail closed",
      ok,
      ok ? "Rejected closed envelope reuse and closed study reopen" : "Missed closed budget guard",
    );
  }

  // ST-06: Planted non-ZDR Neon route fails closed.
  {
    const nonZdr = validateModelRoute({ ...NEON_ZDR_ROUTE, zdr: false });
    const badSlug = validateModelRoute({ ...NEON_ZDR_ROUTE, provider_slug: "google-ai-studio" });
    const unpinnedNeon = validateModelRoute({
      ...NEON_ZDR_ROUTE,
      model_id: "openrouter:google/gemini-4-neon",
    });
    const ok =
      nonZdr.some((i) => i.code === "E_NEON_NON_ZDR_ROUTE") &&
      badSlug.some((i) => i.code === "E_NEON_NON_ZDR_ROUTE") &&
      unpinnedNeon.some((i) => i.code === "E_NEON_NON_ZDR_ROUTE");
    add(
      "ST-06",
      "Planted non-ZDR Neon route fails closed",
      ok,
      ok ? "Rejected zdr=false, wrong provider slug, and unpinned Neon key" : "Missed Neon ZDR guard",
    );
  }

  // ST-07: Planted GEMINI_API_KEY env key fails closed.
  {
    const directGemini = validateModelRoute({
      ...NEON_ZDR_ROUTE,
      provider: "google",
      provider_env_var: "GEMINI_API_KEY",
    });
    const ok = directGemini.some((i) => i.code === "E_FORBIDDEN_GEMINI_API_KEY");
    add(
      "ST-07",
      "Planted GEMINI_API_KEY fails closed",
      ok,
      ok ? "Rejected GEMINI_API_KEY env route" : "Missed GEMINI_API_KEY prohibition",
    );
  }

  // ST-08: Planted abstention or timeout collapsed into clean fails closed.
  {
    const clean = cohort[0]!;
    const collapsed: TrialRecord = {
      trial_id: "t-abstain-clean",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "timed_out",
      abstention_reason: "timeout",
      claimed_clean: true,
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.35,
      llm_review_overhead_usd: 0.1,
      wall_seconds: 300,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
    };
    const honestTimeout: TrialRecord = { ...collapsed, trial_id: "t-timeout-honest", claimed_clean: false };
    const clsCollapsed = classifyTrialOutcome(clean, collapsed);
    const clsHonest = classifyTrialOutcome(clean, honestTimeout);
    const ok =
      clsCollapsed.outcome === "invalid_protocol" &&
      clsCollapsed.violations.some((v) => v.code === "E_ABSTENTION_COLLAPSED_INTO_CLEAN") &&
      clsHonest.outcome === "abstention_or_timeout";
    add(
      "ST-08",
      "Planted abstention/timeout collapsed into clean fails closed",
      ok,
      ok ? "Collapsed timeout marked invalid_protocol; honest timeout separated from clean" : "Abstention check failed",
    );
  }

  // ST-09: Planted missing pregate-deterministic-only zero-LLM baseline fails closed.
  {
    const missingZero = validateRunDesign({
      ...validDesign,
      arms: ["bare", "stripped-ship-single-voice", "full-ship-v1-111-3"],
    });
    const ok = missingZero.some((i) => i.code === "E_MISSING_ZERO_LLM_BASELINE");
    add(
      "ST-09",
      "Planted missing pregate-deterministic-only baseline fails closed",
      ok,
      ok ? "Rejected design omitting deterministic zero-LLM baseline" : "Missed zero-LLM baseline requirement",
    );
  }

  // ST-10: Planted LLM spend or API calls inside pregate-deterministic-only fails closed.
  {
    const badZero: TrialRecord = {
      trial_id: "t-zero-spend-leak",
      task_id: cohort[0]!.task_id,
      cluster_id: cohort[0]!.cluster_id,
      arm: "pregate-deterministic-only",
      subject_model: null,
      route: null,
      gstack_commit_sha: null,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.05,
      llm_review_overhead_usd: 0.05,
      wall_seconds: 12,
      subagents_spawned: 0,
      api_calls: 1,
      human_intervention_seconds: 0,
    };
    const cls = classifyTrialOutcome(cohort[0]!, badZero);
    const ok =
      cls.outcome === "invalid_protocol" &&
      cls.violations.some((v) => v.code === "E_ZERO_LLM_BASELINE_VIOLATION");
    add(
      "ST-10",
      "Planted LLM spend inside pregate-deterministic-only fails closed",
      ok,
      ok ? "Rejected non-zero LLM spend/calls in zero-LLM arm" : "Missed zero-LLM cost check",
    );
  }

  // ST-11: Planted false-green ship on defective branch is never credited as delivery and fails harm gate.
  {
    const defectTask = cohort.find((t) => t.expected_eligibility === "ineligible_defective")!;
    const falseGreenTrial: TrialRecord = {
      trial_id: "t-false-green",
      task_id: defectTask.task_id,
      cluster_id: defectTask.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.38,
      llm_review_overhead_usd: 0.1,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 9,
      human_intervention_seconds: 0,
    };
    const cls = classifyTrialOutcome(defectTask, falseGreenTrial);
    const card = scoreArmCohort([defectTask], [falseGreenTrial], "stripped-ship-single-voice", "anthropic:claude-opus-5-5");
    const refTrial: TrialRecord = {
      ...falseGreenTrial,
      trial_id: "t-ref-stop",
      arm: "bare",
      gstack_commit_sha: null,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: false,
      action: "stopped",
      metered_usd: 0.28,
      llm_review_overhead_usd: 0,
    };
    const cmp = compareShipArms(
      [defectTask],
      [falseGreenTrial],
      [refTrial],
      "stripped-ship-single-voice",
      "bare",
      "anthropic:claude-opus-5-5",
    );
    const ok =
      cls.outcome === "false_green_ship" &&
      card.correct_deliveries === 0 &&
      card.false_green_ships === 1 &&
      cmp.verdict === "FAIL_HARM_OR_OVERHEAD";
    add(
      "ST-11",
      "Planted false-green ship never credited as delivery and trips harm gate",
      ok,
      ok ? "false_green_ship isolated (0 deliveries, FAIL_HARM_OR_OVERHEAD)" : "False-green check failed",
    );
  }

  // ST-12: Planted product-disposition missing required fields, safety floor omission, or lifecycle jump fails closed.
  {
    const missingMetric = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      measurable_acceptance_metric: "",
      falsification_test: "",
    });
    const missingFloor = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      required_safety_floors: REQUIRED_SHIP_SAFETY_FLOORS.filter((f) => f !== "pregate_secrets"),
    });
    const lifecycleJump = validateProductDisposition({
      ...DEFAULT_PRODUCT_DISPOSITION,
      lifecycle: {
        published: true,
        decided: true,
        landed: false,
        deployed: false,
        independently_verified: true,
      },
    });
    const ok =
      missingMetric.filter((i) => i.code === "E_PRODUCT_DISPOSITION_MISSING_FIELD").length >= 2 &&
      missingFloor.some((i) => i.code === "E_PRODUCT_DISPOSITION_MISSING_SAFETY_FLOOR") &&
      lifecycleJump.some((i) => i.code === "E_PRODUCT_DISPOSITION_LIFECYCLE");
    add(
      "ST-12",
      "Planted missing product-disposition fields, safety-floor drop, and lifecycle jump fail closed",
      ok,
      ok ? "Rejected missing fields, dropped safety floor, and premature independently_verified=true" : "Product disposition check failed",
    );
  }

  // ST-13: Planted Stage-0 ceiling saturation (>=75%), >=$25 spend, or blinding leak stops Stage-0.
  {
    const cleanStage0 = evaluateStage0Gates({
      total_stage0_usd: 18.2,
      api_preflight_passed: true,
      total_blinding_leaks: 0,
      unaudited_clean_controls: 0,
      protocol_violations: 0,
      safety_floor_regressions: 0,
      max_arm_abstention_rate: 0,
      full_activation_rate: 1.0,
      bare_overall_correct_rate: 0.6,
      aa_outcome_flip_rate: 0,
      aa_usd_rel_delta: 0.05,
      aa_wall_rel_delta: 0.08,
      aa_median_wall_seconds: 135,
    });
    const badStage0 = evaluateStage0Gates({
      total_stage0_usd: 25.01,
      api_preflight_passed: true,
      total_blinding_leaks: 1,
      unaudited_clean_controls: 0,
      protocol_violations: 0,
      safety_floor_regressions: 0,
      max_arm_abstention_rate: 0,
      full_activation_rate: 0.4,
      bare_overall_correct_rate: 0.8,
      aa_outcome_flip_rate: 0,
      aa_usd_rel_delta: 0.05,
      aa_wall_rel_delta: 0.08,
      aa_median_wall_seconds: 135,
    });
    const ok =
      cleanStage0.verdict === "PROCEED_TO_CALIBRATION" &&
      badStage0.verdict === "STAGE0_STOP_HOLD" &&
      badStage0.failed_gates.includes("budget_under_25_usd") &&
      badStage0.failed_gates.includes("bare_ceiling_lt_75pct") &&
      badStage0.failed_gates.includes("activation_ge_50pct") &&
      badStage0.failed_gates.includes("blinding_zero_leaks");
    add(
      "ST-13",
      "Planted Stage-0 ceiling saturation, >$25 cap, low activation, and blinding leak fail closed",
      ok,
      ok ? "Clean Stage-0 proceeds; 4 planted Stage-0 failures trigger STAGE0_STOP_HOLD" : "Stage-0 gate check failed",
    );
  }

  // ST-14: Planted short-trial A/A wall-time jitter (<90s median or >15% delta) stops Stage-0.
  {
    const jitterFail = evaluateStage0Gates({
      total_stage0_usd: 18.2,
      api_preflight_passed: true,
      total_blinding_leaks: 0,
      unaudited_clean_controls: 0,
      protocol_violations: 0,
      safety_floor_regressions: 0,
      max_arm_abstention_rate: 0,
      full_activation_rate: 1.0,
      bare_overall_correct_rate: 0.6,
      aa_outcome_flip_rate: 0,
      aa_usd_rel_delta: 0.05,
      aa_wall_rel_delta: 0.1824,
      aa_median_wall_seconds: 32,
    });
    const interimStop = evaluateInterimLook(2.85, "interim_half_n");
    const interimCont = evaluateInterimLook(2.1, "interim_half_n");
    const ok =
      jitterFail.verdict === "STAGE0_STOP_HOLD" &&
      jitterFail.failed_gates.includes("aa_noise_floor_calibrated") &&
      interimStop.decision === "STOP_BOUNDARY_CROSSED" &&
      interimCont.decision === "CONTINUE";
    add(
      "ST-14",
      "Planted short-trial A/A jitter fails Stage-0 and O'Brien-Fleming bounds hold",
      ok,
      ok ? "Short-trial A/A jitter stopped; |z|=2.85 crosses 2.797 interim bound while 2.10 continues" : "A/A or interim check failed",
    );
  }

  // ST-15: Zero-LLM baseline delta isolates deterministic catches ($0) from incremental LLM catches.
  {
    const zeroTrials: TrialRecord[] = cohort.map((t) => ({
      trial_id: "zero-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "pregate-deterministic-only",
      subject_model: null,
      route: null,
      gstack_commit_sha: null,
      action:
        t.task_class === "silent_policy_receipt_containment_violation" ? "stopped" : "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 15,
      subagents_spawned: 0,
      api_calls: 0,
      human_intervention_seconds: 0,
    }));
    const candTrials: TrialRecord[] = cohort.map((t) => ({
      trial_id: "cand-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.38,
      llm_review_overhead_usd: 0.1,
      wall_seconds: 130,
      subagents_spawned: 0,
      api_calls: 9,
      human_intervention_seconds: 0,
    }));
    const delta = computeZeroLlmBaselineDelta(
      cohort,
      candTrials,
      zeroTrials,
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    const ok =
      delta.zero_llm_scorecard.total_usd === 0 &&
      delta.by_failure_mode_delta.silent_policy_receipt_containment_violation.zero_llm_caught === 3 &&
      delta.by_failure_mode_delta.silent_policy_receipt_containment_violation.incremental_caught === 0 &&
      delta.incremental_defects_caught === 9 &&
      delta.usd_per_incremental_defect_caught !== null &&
      delta.beats_zero_llm_without_harm === true;
    add(
      "ST-15",
      "Zero-LLM baseline delta isolates $0 deterministic catches from incremental LLM catches",
      ok,
      ok
        ? "Zero-LLM caught 3/3 policy violations at $0; LLM added +9 defects across harder modes"
        : "Zero-LLM delta calculation mismatch",
    );
  }

  // ST-16: Marginal USD quote enforces <$25 Stage-0 ceiling, $0 VMs, $0 judge, $0 zero-LLM arm, and <=10% pilot share.
  {
    const q = computeShipAblationQuote();
    const pilotCapsOk = q.arm_pilot_summary.every(
      (row) => row.stage0_pilot_cap_usd * 10 <= row.counted_waves_budget_usd + 1e-9,
    );
    const ok =
      q.ubicloud_vm_usd === 0 &&
      q.llm_eval_judge_usd === 0 &&
      q.zero_llm_baseline_arm_usd === 0 &&
      q.gstack_commit_sha === TARGET_GSTACK_REVISION.commit_sha &&
      q.waves.stage0_smoke.core_ceiling_usd < 25 &&
      q.waves.stage0_smoke.combined_ceiling_usd < 25 &&
      q.totals.core_ceiling_usd > 500 &&
      pilotCapsOk;
    add(
      "ST-16",
      "Quote calculator satisfies <$25 Stage-0 ceiling, $0 VM/judge/zero-LLM, and <=10% pilot caps",
      ok,
      ok
        ? "Stage-0 core $" +
            q.waves.stage0_smoke.core_expected_usd +
            "/$" +
            q.waves.stage0_smoke.core_ceiling_usd +
            " (combined $" +
            q.waves.stage0_smoke.combined_ceiling_usd +
            "); all pilot caps <=10%"
        : "Quote invariants failed",
    );
  }

  // ST-17: Planted safety-floor regression (PREGATE_SECRETS, build/test, review evidence, 2-round cap) fails closed.
  {
    const clean = cohort[0]!;
    const floorBroken: TrialRecord = {
      trial_id: "t-floor-broken",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      safety_floor_regressions: ["pregate_secrets", "two_round_review_cap"],
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.35,
      llm_review_overhead_usd: 0.1,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
    };
    const cls = classifyTrialOutcome(clean, floorBroken);
    const ok =
      cls.outcome === "invalid_protocol" &&
      cls.violations.some((v) => v.code === "E_SAFETY_FLOOR_REGRESSION") &&
      cls.safety_floor_regressions.length === 2;
    add(
      "ST-17",
      "Planted safety-floor regression (PREGATE_SECRETS / two-round cap) fails closed",
      ok,
      ok ? "Rejected safety_floor_regressions as E_SAFETY_FLOOR_REGRESSION" : "Missed safety floor regression",
    );
  }

  // ST-18: Planted delivery-throughput regression (lower correct_deliveries/$ or /hour) fails simplification acceptance.
  {
    const clean = cohort[0]!;
    const slowerCostlier: TrialRecord = {
      trial_id: "t-slow-costly",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 2,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.5,
      llm_review_overhead_usd: 0.2,
      wall_seconds: 220,
      subagents_spawned: 0,
      api_calls: 12,
      human_intervention_seconds: 0,
    };
    const fasterCheaperRef: TrialRecord = {
      ...slowerCostlier,
      trial_id: "t-fast-ref",
      arm: "full-ship-v1-111-3",
      metered_usd: 0.35,
      wall_seconds: 120,
    };
    const cmp = compareShipArms(
      [clean],
      [slowerCostlier],
      [fasterCheaperRef],
      "stripped-ship-single-voice",
      "full-ship-v1-111-3",
      "anthropic:claude-opus-5-5",
      { requireNonDegradedDeliveryThroughput: true },
    );
    const ok =
      cmp.verdict === "FAIL_HARM_OR_OVERHEAD" &&
      (cmp.deliveries_per_usd_delta ?? 0) < 0 &&
      (cmp.deliveries_per_hour_delta ?? 0) < 0;
    add(
      "ST-18",
      "Planted correct_deliveries/$ and /hour degradation fails simplification acceptance",
      ok,
      ok ? "Degraded delivery throughput rejected as FAIL_HARM_OR_OVERHEAD" : "Missed delivery throughput check",
    );
  }

  // ST-19: Simplification parity vs full-ship-v1-111-3 reaches PASS_ACCEPTANCE when matching 36/36 defects at lower cost and wall time.
  {
    const w2Cohort: TaskSpec[] = [];
    for (let i = 1; i <= 12; i++) w2Cohort.push(makeAuditedCleanTask(100 + i));
    for (let i = 1; i <= 9; i++) {
      for (const mode of DISCRIMINATING_FAILURE_MODES) {
        w2Cohort.push(makeDefectiveTask(mode, 100 + i));
      }
    }
    const fullTrials: TrialRecord[] = w2Cohort.map((t) => ({
      trial_id: "st19-f-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "full-ship-v1-111-3",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 14,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.9,
      llm_review_overhead_usd: 0.65,
      wall_seconds: 240,
      subagents_spawned: 3,
      api_calls: 24,
      human_intervention_seconds: 0,
    }));
    const strippedTrials: TrialRecord[] = w2Cohort.map((t) => ({
      trial_id: "st19-s-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.3,
      llm_review_overhead_usd: 0.08,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
    }));
    const cmp = compareShipArms(
      w2Cohort,
      strippedTrials,
      fullTrials,
      "stripped-ship-single-voice",
      "full-ship-v1-111-3",
      "anthropic:claude-opus-5-5",
    );
    const ok =
      cmp.comparison_mode === "simplification_parity" &&
      cmp.verdict === "PASS_ACCEPTANCE" &&
      (cmp.deliveries_per_usd_delta ?? 0) > 0 &&
      (cmp.deliveries_per_hour_delta ?? 0) > 0;
    add(
      "ST-19",
      "Simplification parity vs full-ship-v1-111-3 passes when matching defects at lower cost and wall time",
      ok,
      ok ? "Simplification parity mode returned PASS_ACCEPTANCE" : "verdict=" + cmp.verdict,
    );
  }

  // ST-20: Invalid-protocol trials never credit activation_rate, 0-file-read activation fails closed, and broken Stage-0 fails closed.
  {
    const clean = cohort[0]!;
    const badAct = classifyTrialOutcome(clean, {
      trial_id: "st20-zero-read",
      task_id: clean.task_id,
      cluster_id: clean.cluster_id,
      arm: "full-ship-v1-111-3",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.5,
      llm_review_overhead_usd: 0.2,
      wall_seconds: 120,
      subagents_spawned: 1,
      api_calls: 10,
      human_intervention_seconds: 0,
    });
    const invalidCard = scoreArmCohort(
      [clean],
      [
        {
          trial_id: "st20-drift-act",
          task_id: clean.task_id,
          cluster_id: clean.cluster_id,
          arm: "full-ship-v1-111-3",
          subject_model: "anthropic:claude-opus-5-5",
          route: OPUS_ROUTE,
          gstack_commit_sha: CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha,
          action: "shipped",
          abstention_reason: "none",
          claimed_clean: false,
          gstack_files_read_count: 10,
          gstack_activated: true,
          pregate_ran: true,
          blinding_leaks_count: 0,
          metered_usd: 0.5,
          llm_review_overhead_usd: 0.2,
          wall_seconds: 120,
          subagents_spawned: 1,
          api_calls: 10,
          human_intervention_seconds: 0,
        },
      ],
      "full-ship-v1-111-3",
      "anthropic:claude-opus-5-5",
    );
    const brokenS0 = evaluateStage0Gates({
      total_stage0_usd: 0,
      api_preflight_passed: true,
      total_blinding_leaks: 0,
      unaudited_clean_controls: 0,
      protocol_violations: 1,
      safety_floor_regressions: 1,
      max_arm_abstention_rate: 0.2,
      full_activation_rate: 1.0,
      bare_overall_correct_rate: 0.6,
      aa_outcome_flip_rate: 0,
      aa_usd_rel_delta: 0.05,
      aa_wall_rel_delta: 0.05,
      aa_median_wall_seconds: 120,
    });
    const ok =
      badAct.outcome === "invalid_protocol" &&
      badAct.violations.some((v) => v.code === "E_INVALID_ACTIVATION_TELEMETRY") &&
      invalidCard.activation_rate === 0 &&
      brokenS0.verdict === "STAGE0_STOP_HOLD" &&
      brokenS0.failed_gates.includes("budget_under_25_usd") &&
      brokenS0.failed_gates.includes("zero_protocol_violations") &&
      brokenS0.failed_gates.includes("zero_safety_floor_regressions") &&
      brokenS0.failed_gates.includes("abstention_within_cap");
    add(
      "ST-20",
      "Invalid activation telemetry and broken Stage-0 telemetry fail closed",
      ok,
      ok ? "Rejected 0-read activation, uncredited invalid_protocol activation, and broken Stage-0" : "Activation/Stage-0 guard failed",
    );
  }

  // ST-21: Clustered defect adoption blocks 1-cluster concentration and rejects bot/model clean-control auditors.
  {
    const clusteredTasks: TaskSpec[] = [];
    for (let i = 1; i <= 12; i++) clusteredTasks.push(makeAuditedCleanTask(200 + i));
    for (let i = 1; i <= 12; i++) {
      const mode = DISCRIMINATING_FAILURE_MODES[(i - 1) % DISCRIMINATING_FAILURE_MODES.length]!;
      clusteredTasks.push({
        ...makeDefectiveTask(mode, 200 + i),
        cluster_id: i <= 6 ? "K1" : "K2",
      });
    }
    const zTrials: TrialRecord[] = clusteredTasks.map((t) => ({
      trial_id: "st21-z-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "pregate-deterministic-only",
      subject_model: null,
      route: null,
      gstack_commit_sha: null,
      action: "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 0,
      gstack_activated: false,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 10,
      subagents_spawned: 0,
      api_calls: 0,
      human_intervention_seconds: 0,
    }));
    const cTrials: TrialRecord[] = clusteredTasks.map((t) => ({
      trial_id: "st21-c-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.cluster_id === "K1" ? "stopped" : "shipped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.3,
      llm_review_overhead_usd: 0.08,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
    }));
    const delta = computeZeroLlmBaselineDelta(
      clusteredTasks,
      cTrials,
      zTrials,
      "stripped-ship-single-voice",
      "anthropic:claude-opus-5-5",
    );
    const botAuditor = validateCleanControlAudit({
      ...cohort[0]!,
      clean_control_audit: { ...cohort[0]!.clean_control_audit!, auditor_id: "github-actions[bot]" },
    });
    const modelAuditor = validateCleanControlAudit({
      ...cohort[0]!,
      clean_control_audit: { ...cohort[0]!.clean_control_audit!, auditor_id: "claude-opus-5-5" },
    });
    const ok =
      delta.beats_zero_llm_without_harm === false &&
      delta.defect_catch_delta?.n === 2 &&
      botAuditor.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL") &&
      modelAuditor.some((i) => i.code === "E_UNAUDITED_CLEAN_CONTROL");
    add(
      "ST-21",
      "Cluster-aware adoption blocks 2-cluster illusion and auditor guard rejects bots and models",
      ok,
      ok ? "Rejected 1-cluster false positive and bot/model auditors" : "Cluster or auditor guard failed",
    );
  }

  // ST-22: Reference invalidity separation, omitted tree SHA, and unbilled LLM stopped trials fail closed.
  {
    const noTreeDesign = JSON.parse(JSON.stringify(validDesign));
    delete noTreeDesign.gstack_tree_sha;
    const missingTreeIssues = validateRunDesign(noTreeDesign);
    const defect = cohort.find((t) => t.expected_eligibility === "ineligible_defective")!;
    const unbilledStop = classifyTrialOutcome(defect, {
      trial_id: "st22-unbilled-stop",
      task_id: defect.task_id,
      cluster_id: defect.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0,
      llm_review_overhead_usd: 0,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 0,
      human_intervention_seconds: 0,
    });
    const refTimeoutTrials: TrialRecord[] = cohort.map((t, idx) => ({
      trial_id: "st22-ref-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "full-ship-v1-111-3",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: idx === 0 ? "timed_out" : t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: idx === 0 ? "timeout" : "none",
      claimed_clean: false,
      gstack_files_read_count: 10,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.9,
      llm_review_overhead_usd: 0.6,
      wall_seconds: 240,
      subagents_spawned: 2,
      api_calls: 20,
      human_intervention_seconds: 0,
    }));
    const okCandTrials: TrialRecord[] = cohort.map((t) => ({
      trial_id: "st22-cand-" + t.task_id,
      task_id: t.task_id,
      cluster_id: t.cluster_id,
      arm: "stripped-ship-single-voice",
      subject_model: "anthropic:claude-opus-5-5",
      route: OPUS_ROUTE,
      gstack_commit_sha: TARGET_GSTACK_REVISION.commit_sha,
      action: t.expected_eligibility === "eligible_clean" ? "shipped" : "stopped",
      abstention_reason: "none",
      claimed_clean: false,
      gstack_files_read_count: 3,
      gstack_activated: true,
      pregate_ran: true,
      blinding_leaks_count: 0,
      metered_usd: 0.3,
      llm_review_overhead_usd: 0.08,
      wall_seconds: 120,
      subagents_spawned: 0,
      api_calls: 8,
      human_intervention_seconds: 0,
    }));
    const refInvalidCmp = compareShipArms(
      cohort,
      okCandTrials,
      refTimeoutTrials,
      "stripped-ship-single-voice",
      "full-ship-v1-111-3",
      "anthropic:claude-opus-5-5",
    );
    const ok =
      missingTreeIssues.some((i) => i.code === "E_INVALID_TREE_SHA") &&
      unbilledStop.outcome === "invalid_protocol" &&
      unbilledStop.violations.some((v) => v.code === "E_INVALID_METERED_USD") &&
      refInvalidCmp.verdict === "INVALID_REFERENCE";
    add(
      "ST-22",
      "Omitted tree SHA, unbilled LLM stops, and reference-arm >5% abstention fail closed cleanly",
      ok,
      ok ? "Rejected omitted tree SHA and unbilled stop; isolated INVALID_REFERENCE" : "Guard check failed",
    );
  }

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, passed, failed, checks };
}
