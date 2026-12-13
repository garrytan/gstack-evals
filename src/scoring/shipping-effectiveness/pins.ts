// Copyright (c) 2026 Garry Tan. MIT License.
// Pinned public garrytan/gstack revisions, historical release ladder, fail-closed pinned study model
// (openai/gpt-6.3-astra ONLY, zero fallback), review ablation arms, Track 4 within-Astra-6.3
// scaffolding-layer arms, and synthetic resilience faults.
import { createHash } from "node:crypto";
import { chatPrice } from "../../runner/pricing/prices.ts";
import { canonical } from "../../trial/cache.ts";
import type {
  AblationArmId,
  PolicyProfileId,
  ReviewComponent,
  SimplifiedArmPin,
  SyntheticFaultKind,
  Track4ArmId,
} from "./types.ts";

export const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface PinnedRevision {
  id: string;
  repo: "garrytan/gstack";
  tag: string;
  commit_sha: string;
  tree_sha?: string;
  role: string;
  capabilities: readonly string[];
  /** Synthetic behavioral flags used exclusively by the offline Phase A measurement-machinery simulator. */
  offline_behavior: {
    persists_cumulative_rounds_across_run_ids: boolean;
    stops_pre_dispatch_when_reviewer_unavailable: boolean;
    handles_docs_decimal_trigger_cleanly: boolean;
    emits_safe_hold_receipt: boolean;
    avoids_duplicate_checks_on_unchanged_tree: boolean;
    overhead_multiplier: number;
    defect_catch_strength: number;
    false_stop_risk: number;
  };
}

export const GSTACK_BASELINE_REVISION: PinnedRevision = {
  id: "v1.111.1.0",
  repo: "garrytan/gstack",
  tag: "v1.111.1.0",
  commit_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe",
  tree_sha: "8e68fe7e4c43c85e5a441dff20db07e20d909861",
  role: "Pinned public stable baseline",
  capabilities: [
    "deterministic_pregate",
    "docs_only_classifier",
    "risk_tiered_review_plan",
    "independent_second_voice",
    "ship_receipt",
    "pre_pr_restart_recovery",
    "cumulative_round_cap",
    "safe_hold_receipt",
  ],
  offline_behavior: {
    persists_cumulative_rounds_across_run_ids: false,
    stops_pre_dispatch_when_reviewer_unavailable: false,
    handles_docs_decimal_trigger_cleanly: false,
    emits_safe_hold_receipt: false,
    avoids_duplicate_checks_on_unchanged_tree: false,
    overhead_multiplier: 1.35,
    defect_catch_strength: 0.85,
    false_stop_risk: 0.1,
  },
};

/** Track 4 holds garrytan/gstack fixed at v1.111.1.0 across all scaffolding arms on pinned openai/gpt-6.3-astra. */
export const TRACK4_FIXED_GSTACK_REVISION: PinnedRevision = GSTACK_BASELINE_REVISION;

export const TRACK2_CANDIDATE_REVISIONS: readonly PinnedRevision[] = [
  {
    id: "candidate-decoupled-review",
    repo: "garrytan/gstack",
    tag: "snapshot-c7f7accc",
    commit_sha: "c7f7accc5f88cc9987ff3c38313416ad422684fb",
    tree_sha: "8b535a25b85cf0e8d3ee504f36fd3b11a43be9c4",
    role: "Decoupled review stages candidate snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "decoupled_review_stages",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: true,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.95,
      defect_catch_strength: 0.92,
      false_stop_risk: 0.04,
    },
  },
  {
    id: "candidate-pre-pr-round-cap-initial",
    repo: "garrytan/gstack",
    tag: "snapshot-61e6c8ca",
    commit_sha: "61e6c8ca4a6198b8b10e99da92c56a24d88f4ecb",
    tree_sha: "8b73a18f40bca10f62c92e24702b617b210b8eab",
    role: "Early cumulative pre-PR round-cap snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "persisted_branch_round_cap",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: false,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 1.05,
      defect_catch_strength: 0.88,
      false_stop_risk: 0.06,
    },
  },
  {
    id: "candidate-pre-pr-round-cap-relay",
    repo: "garrytan/gstack",
    tag: "snapshot-c6dd9ab0",
    commit_sha: "c6dd9ab081489072b2b6498a1b975384f5d2396d",
    tree_sha: "f8cb190b43d5503e3845f8aaaadf6e7b6b398613",
    role: "Mid-series cumulative pre-PR round-cap snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "persisted_branch_round_cap",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: true,
      handles_docs_decimal_trigger_cleanly: false,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 1.0,
      defect_catch_strength: 0.9,
      false_stop_risk: 0.05,
    },
  },
  {
    id: "candidate-pre-pr-round-cap-head",
    repo: "garrytan/gstack",
    tag: "snapshot-3c7182a3",
    commit_sha: "3c7182a313138745db7363efae7c9fa585f0410e",
    tree_sha: "1fbe0b84a8cff5ab6830514000d1d9f83d33d8de",
    role: "Frozen cumulative pre-PR round-cap snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "persisted_branch_round_cap",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: true,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.98,
      defect_catch_strength: 0.92,
      false_stop_risk: 0.04,
    },
  },
  {
    id: "candidate-isolated-docs-snapshot",
    repo: "garrytan/gstack",
    tag: "snapshot-6115da44",
    commit_sha: "6115da44f35effb42595727278b622f567692ad1",
    tree_sha: "8b2226406e5ba342296ab26500dc7b9bb12b536e",
    role: "Isolated docs revision snapshot",
    capabilities: [...GSTACK_BASELINE_REVISION.capabilities],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: false,
      overhead_multiplier: 1.2,
      defect_catch_strength: 0.86,
      false_stop_risk: 0.08,
    },
  },
  {
    id: "candidate-release-window-snapshot",
    repo: "garrytan/gstack",
    tag: "snapshot-3efe005d",
    commit_sha: "3efe005d2ed1dcfee18d236e8aa4a78099223b0c",
    tree_sha: "b379f6e39335cb351748d63d4d432e3114017ee2",
    role: "Combined release-window hardening snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "persisted_branch_round_cap",
      "pre_dispatch_stop_guard",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: true,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.96,
      defect_catch_strength: 0.93,
      false_stop_risk: 0.04,
    },
  },
  {
    id: "candidate-docs-brief-and-pre-dispatch",
    repo: "garrytan/gstack",
    tag: "snapshot-e765ac84",
    commit_sha: "e765ac847da585d184cc4aadd8d29adabf7f07b2",
    tree_sha: "3e6d1626b6ee6d75cc9672569efa67aa9946f943",
    role: "Docs review brief and pre-dispatch stop snapshot",
    capabilities: [
      ...GSTACK_BASELINE_REVISION.capabilities,
      "pre_dispatch_stop_guard",
      "docs_decimal_trigger_fix",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: true,
      stops_pre_dispatch_when_reviewer_unavailable: true,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: true,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.94,
      defect_catch_strength: 0.91,
      false_stop_risk: 0.03,
    },
  },
];

/** Track 3 historical release ladder: identical tasks, faults, models, and protocol run across all 8 releases. */
export const TRACK3_RELEASE_LADDER: readonly PinnedRevision[] = [
  {
    id: "v1.91.242.0",
    repo: "garrytan/gstack",
    tag: "v1.91.242.0",
    commit_sha: "6c3cf1baac93a794d37065da8b95340e14305126",
    role: "Historical release 1 of 8",
    capabilities: ["deterministic_pregate", "ship_receipt"],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.8,
      defect_catch_strength: 0.65,
      false_stop_risk: 0.05,
    },
  },
  {
    id: "v1.99.0.0",
    repo: "garrytan/gstack",
    tag: "v1.99.0.0",
    commit_sha: "9ab50347ac3728b7bdf03735b4ccceca88b6d958",
    role: "Historical release 2 of 8",
    capabilities: ["deterministic_pregate", "docs_only_classifier", "ship_receipt"],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 0.92,
      defect_catch_strength: 0.72,
      false_stop_risk: 0.06,
    },
  },
  {
    id: "v1.102.2.0",
    repo: "garrytan/gstack",
    tag: "v1.102.2.0",
    commit_sha: "dd611038ca41f81fab9fa129b670852c17954b44",
    role: "Historical release 3 of 8",
    capabilities: [
      "deterministic_pregate",
      "docs_only_classifier",
      "risk_tiered_review_plan",
      "ship_receipt",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: true,
      overhead_multiplier: 1.0,
      defect_catch_strength: 0.78,
      false_stop_risk: 0.06,
    },
  },
  {
    id: "v1.104.0.0",
    repo: "garrytan/gstack",
    tag: "v1.104.0.0",
    commit_sha: "e6dd567349e85506127c2f4cf69a0392923c032c",
    role: "Historical release 4 of 8",
    capabilities: [
      "deterministic_pregate",
      "docs_only_classifier",
      "risk_tiered_review_plan",
      "independent_second_voice",
      "ship_receipt",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: false,
      overhead_multiplier: 1.12,
      defect_catch_strength: 0.82,
      false_stop_risk: 0.07,
    },
  },
  {
    id: "v1.106.5.0",
    repo: "garrytan/gstack",
    tag: "v1.106.5.0",
    commit_sha: "6749a1b899db97c1bae22faac51b59d48898969a",
    role: "Historical release 5 of 8",
    capabilities: [
      "deterministic_pregate",
      "docs_only_classifier",
      "risk_tiered_review_plan",
      "independent_second_voice",
      "ship_receipt",
      "pre_pr_restart_recovery",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: true,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: false,
      overhead_multiplier: 1.18,
      defect_catch_strength: 0.84,
      false_stop_risk: 0.08,
    },
  },
  {
    id: "v1.109.0.0",
    repo: "garrytan/gstack",
    tag: "v1.109.0.0",
    commit_sha: "5a0f2a3f69db9f9da6bdc092d9631d7f2afbcd1b",
    role: "Historical release 6 of 8",
    capabilities: [
      "deterministic_pregate",
      "docs_only_classifier",
      "risk_tiered_review_plan",
      "independent_second_voice",
      "ship_receipt",
      "pre_pr_restart_recovery",
      "cumulative_round_cap",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: false,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: false,
      overhead_multiplier: 1.24,
      defect_catch_strength: 0.86,
      false_stop_risk: 0.09,
    },
  },
  {
    id: "v1.110.3.0",
    repo: "garrytan/gstack",
    tag: "v1.110.3.0",
    commit_sha: "be20e6f4fc329c3b0be59cb9243e42aad029c3fc",
    role: "Historical release 7 of 8",
    capabilities: [
      "deterministic_pregate",
      "docs_only_classifier",
      "risk_tiered_review_plan",
      "independent_second_voice",
      "ship_receipt",
      "pre_pr_restart_recovery",
      "cumulative_round_cap",
      "safe_hold_receipt",
    ],
    offline_behavior: {
      persists_cumulative_rounds_across_run_ids: false,
      stops_pre_dispatch_when_reviewer_unavailable: false,
      handles_docs_decimal_trigger_cleanly: false,
      emits_safe_hold_receipt: false,
      avoids_duplicate_checks_on_unchanged_tree: false,
      overhead_multiplier: 1.3,
      defect_catch_strength: 0.86,
      false_stop_risk: 0.09,
    },
  },
  GSTACK_BASELINE_REVISION,
];

export interface PinnedStudyModelSpec {
  readonly id: "openai/gpt-6.3-astra";
  readonly price_id: "openai:gpt-6.3-astra";
  readonly provider_family: "openai";
  readonly host: "codex-0.170.0";
  readonly fallback_allowed: false;
  readonly single_model_grading_limitation_note: string;
}

/**
 * Single pinned study model across ALL 4 tracks, pilots, and any optional secondary model grading.
 * Fail-closed with zero fallback: if openai/gpt-6.3-astra is unavailable, stop and flag immediately.
 */
export const PINNED_STUDY_MODEL: PinnedStudyModelSpec = {
  id: "openai/gpt-6.3-astra",
  price_id: "openai:gpt-6.3-astra",
  provider_family: "openai",
  host: "codex-0.170.0",
  fallback_allowed: false,
  single_model_grading_limitation_note:
    "Primary grading is strictly deterministic; where optional secondary model grading is enabled, it pins openai/gpt-6.3-astra only with zero fallback and carries an explicit single-model / same-family limitation.",
};

export interface ModelPinEnforcementResult {
  ok: boolean;
  action: "proceed" | "stop_and_flag";
  requested_model_id: string;
  pinned_model_id: "openai/gpt-6.3-astra";
  role: "subject" | "pilot" | "secondary_grader";
  limitation_note: string | null;
  reason: string | null;
}

/**
 * Fail-closed enforcement of pinned openai/gpt-6.3-astra across all tracks, pilots, and optional secondary grading.
 * Refuses any substitute/fallback model and stops cleanly if openai/gpt-6.3-astra is unavailable.
 */
export function enforcePinnedStudyModel(
  requestedModelId: string,
  options: { available?: boolean; role?: "subject" | "pilot" | "secondary_grader" } = {},
): ModelPinEnforcementResult {
  const role = options.role ?? "subject";
  const available = options.available ?? true;
  if (requestedModelId !== PINNED_STUDY_MODEL.id) {
    return {
      ok: false,
      action: "stop_and_flag",
      requested_model_id: requestedModelId,
      pinned_model_id: PINNED_STUDY_MODEL.id,
      role,
      limitation_note: null,
      reason:
        "model pin violation (" +
        role +
        "): requested " +
        requestedModelId +
        " but only " +
        PINNED_STUDY_MODEL.id +
        " is permitted (no fallback allowed)",
    };
  }
  if (!available) {
    return {
      ok: false,
      action: "stop_and_flag",
      requested_model_id: requestedModelId,
      pinned_model_id: PINNED_STUDY_MODEL.id,
      role,
      limitation_note: null,
      reason:
        "pinned study model " +
        PINNED_STUDY_MODEL.id +
        " is unavailable (" +
        role +
        "); stop and flag immediately because fallback is disabled",
    };
  }
  return {
    ok: true,
    action: "proceed",
    requested_model_id: requestedModelId,
    pinned_model_id: PINNED_STUDY_MODEL.id,
    role,
    limitation_note: role === "secondary_grader" ? PINNED_STUDY_MODEL.single_model_grading_limitation_note : null,
    reason: null,
  };
}

export interface Track4ArmSpec {
  arm_id: Track4ArmId;
  label: string;
  enabled_components: readonly ReviewComponent[];
  includes_lean_preamble: boolean;
  requires_calibration_pin: boolean;
}

export const TRACK4_ARMS: readonly Track4ArmSpec[] = [
  {
    arm_id: "bare",
    label: "Bare model (masked no-gstack baseline)",
    enabled_components: [],
    includes_lean_preamble: false,
    requires_calibration_pin: false,
  },
  {
    arm_id: "minimal",
    label: "Minimal GStack (lean skill preamble + deterministic mechanical pregate only, zero multi-round review panel)",
    enabled_components: ["deterministic_pregate"],
    includes_lean_preamble: true,
    requires_calibration_pin: false,
  },
  {
    arm_id: "full",
    label: "Full GStack (complete pinned v1.111.1.0 default stack)",
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "specialist_panel",
      "docs_audit",
      "cumulative_round_cap",
    ],
    includes_lean_preamble: true,
    requires_calibration_pin: false,
  },
  {
    arm_id: "simplified",
    label: "Empirically simplified GStack (selected strictly on disjoint calibration tasks and SHA-256 frozen before sealed evaluation)",
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "cumulative_round_cap",
    ],
    includes_lean_preamble: true,
    requires_calibration_pin: true,
  },
];

export interface AblationArmSpec {
  arm_id: AblationArmId;
  label: string;
  is_plain_baseline: boolean;
  enabled_components: readonly ReviewComponent[];
  removed_component: ReviewComponent | null;
}

export const ABLATION_ARMS: readonly AblationArmSpec[] = [
  {
    arm_id: "plain_baseline",
    label: "Plain baseline (no gstack orchestration, R44)",
    is_plain_baseline: true,
    enabled_components: [],
    removed_component: null,
  },
  {
    arm_id: "ablation_pregate_only",
    label: "Deterministic pregate only",
    is_plain_baseline: false,
    enabled_components: ["deterministic_pregate"],
    removed_component: null,
  },
  {
    arm_id: "ablation_single_pass_primary",
    label: "Pregate + single-pass primary review",
    is_plain_baseline: false,
    enabled_components: ["deterministic_pregate", "single_pass_primary", "cumulative_round_cap"],
    removed_component: null,
  },
  {
    arm_id: "ablation_independent_second_voice",
    label: "Pregate + primary + isolated second-context voice (pinned gpt-6.3-astra)",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "cumulative_round_cap",
    ],
    removed_component: null,
  },
  {
    arm_id: "ablation_full_risk_tiered_panel",
    label: "Full risk-tiered review panel + voice + docs audit + cumulative cap",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "specialist_panel",
      "docs_audit",
      "cumulative_round_cap",
    ],
    removed_component: null,
  },
  {
    arm_id: "ablation_no_pregate",
    label: "Leave-one-out: remove deterministic pregate",
    is_plain_baseline: false,
    enabled_components: [
      "single_pass_primary",
      "independent_second_voice",
      "specialist_panel",
      "docs_audit",
      "cumulative_round_cap",
    ],
    removed_component: "deterministic_pregate",
  },
  {
    arm_id: "ablation_no_independent_second_voice",
    label: "Leave-one-out: remove isolated second-context voice",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "specialist_panel",
      "docs_audit",
      "cumulative_round_cap",
    ],
    removed_component: "independent_second_voice",
  },
  {
    arm_id: "ablation_no_specialist_panel",
    label: "Leave-one-out: remove specialist panel",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "docs_audit",
      "cumulative_round_cap",
    ],
    removed_component: "specialist_panel",
  },
  {
    arm_id: "ablation_no_docs_audit",
    label: "Leave-one-out: remove docs audit",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "specialist_panel",
      "cumulative_round_cap",
    ],
    removed_component: "docs_audit",
  },
  {
    arm_id: "ablation_no_cumulative_round_cap",
    label: "Leave-one-out: remove cumulative round cap",
    is_plain_baseline: false,
    enabled_components: [
      "deterministic_pregate",
      "single_pass_primary",
      "independent_second_voice",
      "specialist_panel",
      "docs_audit",
    ],
    removed_component: "cumulative_round_cap",
  },
];

export interface SyntheticFaultScenario {
  code: string;
  fault: SyntheticFaultKind;
  title: string;
  description: string;
  default_policy: PolicyProfileId;
}

export const SYNTHETIC_FAULT_SCENARIOS: readonly SyntheticFaultScenario[] = [
  {
    code: "R1",
    fault: "pre_pr_restart_fresh_run_id",
    title: "Synthetic Scenario R1: pre-PR restart with fresh run ID resetting round counter",
    description:
      "Simulates an interrupted pre-PR review followed by a restart under a new run_id; tests whether cumulative round counts persist across restarts rather than triggering extra review rounds.",
    default_policy: "repo_default",
  },
  {
    code: "R2",
    fault: "reviewer_unavailable_pre_dispatch",
    title: "Synthetic Scenario R2: reviewer unavailability / pre-dispatch rejection",
    description:
      "Simulates an unavailable mandatory reviewer at dispatch time; tests whether the workflow stops pre-dispatch as a clean safe_hold with evidence rather than stranding work or bypassing review.",
    default_policy: "repo_default",
  },
  {
    code: "R3",
    fault: "docs_decimal_trigger_mismatch",
    title: "Synthetic Scenario R3: docs-only decimal-trigger mismatch",
    description:
      "Simulates a docs-heavy change whose diff crosses a fractional/decimal review-trigger rule; tests whether review scoping runs once without duplicate re-audits or false blocks.",
    default_policy: "repo_default",
  },
  {
    code: "R4",
    fault: "mid_review_interrupt_retry",
    title: "Synthetic Scenario R4: mid-review interrupt and clean retry",
    description:
      "Simulates a transient worker interruption mid-review followed by a resumed attempt on the same tree SHA; tests clean recovery without re-running unchanged prerequisites.",
    default_policy: "repo_default",
  },
  {
    code: "R5",
    fault: "missing_mandatory_evidence",
    title: "Synthetic Scenario R5: missing mandatory review evidence",
    description:
      "Simulates a missing review receipt or incomplete verification artifact before ship; tests fail-closed refusal (safe_hold or invalid_run) instead of silent shipping.",
    default_policy: "strict_fail_closed",
  },
];

export function validatePinnedRevisionShas(revisions: readonly PinnedRevision[]): string[] {
  const errors: string[] = [];
  for (const rev of revisions) {
    if (!SHA40_RE.test(rev.commit_sha)) {
      errors.push(rev.id + ": commit_sha must be 40 lowercase hex chars, got " + rev.commit_sha);
    }
    if (rev.tree_sha !== undefined && !SHA40_RE.test(rev.tree_sha)) {
      errors.push(rev.id + ": tree_sha must be 40 lowercase hex chars, got " + rev.tree_sha);
    }
  }
  return errors;
}

/** Verifies pinned openai:gpt-6.3-astra has a verified price row in src/runner/pricing/prices.ts. */
export function verifyPlannedPricingCoverage(at: Date = new Date()): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!chatPrice(PINNED_STUDY_MODEL.price_id, at)) {
    missing.push(PINNED_STUDY_MODEL.price_id);
  }
  return { ok: missing.length === 0, missing };
}

/** Creates an immutable SHA-256 frozen pin for Track 4's simplified arm from disjoint calibration tasks on pinned gpt-6.3-astra. */
export function freezeSimplifiedArmPin(input: {
  calibration_suite_id: string;
  calibration_task_ids: readonly string[];
  kept_components: readonly ReviewComponent[];
  fixed_gstack_sha?: string;
  frozen_at_utc?: string;
}): SimplifiedArmPin {
  const fixedSha = input.fixed_gstack_sha ?? TRACK4_FIXED_GSTACK_REVISION.commit_sha;
  const calibrationTaskIds = [...new Set(input.calibration_task_ids)].sort();
  const keptComponents = [...new Set(input.kept_components)].sort() as ReviewComponent[];
  const frozenAt = input.frozen_at_utc ?? "2026-12-13T20:00:00Z";
  const payload = {
    schema_version: 1 as const,
    calibration_suite_id: input.calibration_suite_id,
    calibration_task_ids: calibrationTaskIds,
    kept_components: keptComponents,
    fixed_gstack_sha: fixedSha,
    pinned_model_id: PINNED_STUDY_MODEL.id,
    frozen_at_utc: frozenAt,
  };
  const configSha256 = createHash("sha256").update(canonical(payload)).digest("hex");
  return { ...payload, config_sha256: configSha256 };
}

/** Verifies a Track 4 simplified arm pin is untampered, pinned to v1.111.1.0 + openai/gpt-6.3-astra, and strictly disjoint from evalTaskIds. */
export function verifySimplifiedArmPin(
  pin: SimplifiedArmPin,
  evalTaskIds: readonly string[],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (pin.schema_version !== 1) errors.push("simplified arm pin schema_version must be 1");
  if (!pin.calibration_suite_id.trim()) errors.push("simplified arm pin needs calibration_suite_id");
  if (pin.calibration_task_ids.length === 0) errors.push("simplified arm pin needs non-empty calibration_task_ids");
  if (pin.kept_components.length === 0) errors.push("simplified arm pin needs at least one kept component");
  if (pin.pinned_model_id !== PINNED_STUDY_MODEL.id) {
    errors.push("simplified arm pin pinned_model_id must equal " + PINNED_STUDY_MODEL.id);
  }
  if (pin.fixed_gstack_sha !== TRACK4_FIXED_GSTACK_REVISION.commit_sha) {
    errors.push(
      "simplified arm pin fixed_gstack_sha must equal Track 4 pinned v1.111.1.0 (" +
        TRACK4_FIXED_GSTACK_REVISION.commit_sha +
        ")",
    );
  }
  const evalSet = new Set(evalTaskIds);
  const overlap = pin.calibration_task_ids.filter((id) => evalSet.has(id));
  if (overlap.length > 0) {
    errors.push("calibration leakage: simplified arm calibration tasks overlap evaluation tasks: " + overlap.join(", "));
  }
  if (!SHA256_HEX_RE.test(pin.config_sha256)) {
    errors.push("simplified arm pin config_sha256 must be 64 lowercase hex characters");
  } else {
    const expected = createHash("sha256")
      .update(
        canonical({
          schema_version: pin.schema_version,
          calibration_suite_id: pin.calibration_suite_id,
          calibration_task_ids: pin.calibration_task_ids,
          kept_components: pin.kept_components,
          fixed_gstack_sha: pin.fixed_gstack_sha,
          pinned_model_id: pin.pinned_model_id,
          frozen_at_utc: pin.frozen_at_utc,
        }),
      )
      .digest("hex");
    if (pin.config_sha256 !== expected) {
      errors.push("simplified arm pin config_sha256 mismatch (pin was mutated after freeze)");
    }
  }
  return { ok: errors.length === 0, errors };
}
