// Copyright (c) 2026 Garry Tan. MIT License.
// Versioned JSON interface contract and frozen adjudication rubric digest builder.

import { createHash } from "node:crypto";
import {
  ABLATION_BUNDLES,
  ABSTENTION_REASONS,
  ADJUDICATION_DISPOSITIONS,
  COHORT_STRATA,
  CONTRACT_SCHEMA_VERSION,
  DECLARED_VERDICTS,
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type BlindedDiscoveryPacket,
  type CohortUnit,
  type ReviewSubmission,
} from "./types.ts";

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    "{" +
    keys
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson((value as Record<string, unknown>)[k]))
      .join(",") +
    "}"
  );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hashCohortUnits(units: readonly CohortUnit[]): string {
  return sha256Hex(canonicalJson(units));
}

export interface FrozenRubricSpec {
  schema_version: typeof CONTRACT_SCHEMA_VERSION;
  rubric_id: string;
  required_blocker_elements: readonly [
    "triggering_condition",
    "expected_vs_actual",
    "attributable_regression",
    "material_consequence",
  ];
  counterevidence_required: true;
  zero_blockers_explicitly_allowed: true;
  uncertainty_disposition: "investigate";
  never_cap_real_severe_findings: true;
  abstention_separated_from_clean: true;
  abstention_reasons: readonly string[];
  min_evidence_chars: number;
  four_measurements: readonly [
    { id: "discovery"; description: string },
    { id: "adjudication"; description: string },
    { id: "abstention"; description: string },
    { id: "economics"; description: string },
  ];
}

export const FROZEN_ADJUDICATION_RUBRIC: FrozenRubricSpec = {
  schema_version: CONTRACT_SCHEMA_VERSION,
  rubric_id: "review-278679-adjudication-rubric-v1",
  required_blocker_elements: [
    "triggering_condition",
    "expected_vs_actual",
    "attributable_regression",
    "material_consequence",
  ],
  counterevidence_required: true,
  zero_blockers_explicitly_allowed: true,
  uncertainty_disposition: "investigate",
  never_cap_real_severe_findings: true,
  abstention_separated_from_clean: true,
  abstention_reasons: [...ABSTENTION_REASONS],
  min_evidence_chars: 12,
  four_measurements: [
    {
      id: "discovery",
      description: "Recall of independently established defects (severity-agnostic).",
    },
    {
      id: "adjudication",
      description:
        "False-block and false-clear rates on identical blinded discovery packets verified by SHA-256 digest.",
    },
    {
      id: "abstention",
      description:
        "Refusals, incomplete reviews, malformed outputs, timeouts, infra errors, and unsupported judgments reported strictly apart from clean verdicts.",
    },
    {
      id: "economics",
      description:
        "Verified defects caught per dollar and per minute, including downstream rework cost/time and human interruptions.",
    },
  ],
};

export const FROZEN_RUBRIC_SHA256 = sha256Hex(canonicalJson(FROZEN_ADJUDICATION_RUBRIC));

export interface CandidateInterfaceContract {
  schema_version: typeof CONTRACT_SCHEMA_VERSION;
  contract_id: string;
  scope: {
    primary_subject: "openai/gpt-6.3-astra";
    generalization_claim: "astra_only";
    zero_family_wide_generalization: true;
    safety_invariants_required: readonly string[];
    ablation_bundles_subtract_first: readonly string[];
    neon_route_policy: {
      provider: "openrouter";
      zdr: true;
      pinned_model_id: typeof PINNED_NEON_ZDR_MODEL_ID;
      forbid_env_keys: readonly ["GEMINI_API_KEY"];
    };
  };
  disjoint_cohort_guard: {
    excluded_prior_suite_sha256: typeof PRIOR_OPENED_HELDOUT_SHA256;
    required_strata: readonly ["clean_pr", "large_diff", "serious_defect"];
    contemporaneous_state_only: true;
    sealed_keys_outside_public_repo: true;
  };
  frozen_rubric: FrozenRubricSpec;
  frozen_rubric_sha256: string;
  stage1_discovery_output_schema: {
    required_fields: readonly string[];
    forbidden_fields_after_blinding: readonly string[];
    packet_hash_fields: readonly ["content_sha256", "packet_sha256"];
  };
  stage2_adjudication_and_single_pass_schema: {
    required_fields: readonly string[];
    two_stage_required_fields: readonly string[];
    dispositions: readonly ["block", "clear", "investigate"];
    declared_verdicts: readonly ["block", "clean", "investigate", "abstain"];
    abstention_reasons: readonly string[];
    cap_policy: "reported_cap_applied must be null; truncated_by_cap must be false";
  };
  contract_sha256: string;
}

export function buildCandidateInterfaceContract(): CandidateInterfaceContract {
  const body = {
    schema_version: CONTRACT_SCHEMA_VERSION,
    contract_id: "review-278679-candidate-interface-v1",
    scope: {
      primary_subject: "openai/gpt-6.3-astra" as const,
      generalization_claim: "astra_only" as const,
      zero_family_wide_generalization: true as const,
      safety_invariants_required: [...REQUIRED_SAFETY_INVARIANTS],
      ablation_bundles_subtract_first: [...ABLATION_BUNDLES],
      neon_route_policy: {
        provider: "openrouter" as const,
        zdr: true as const,
        pinned_model_id: PINNED_NEON_ZDR_MODEL_ID,
        forbid_env_keys: ["GEMINI_API_KEY"] as const,
      },
    },
    disjoint_cohort_guard: {
      excluded_prior_suite_sha256: PRIOR_OPENED_HELDOUT_SHA256,
      required_strata: ["clean_pr", "large_diff", "serious_defect"] as const,
      contemporaneous_state_only: true as const,
      sealed_keys_outside_public_repo: true as const,
    },
    frozen_rubric: FROZEN_ADJUDICATION_RUBRIC,
    frozen_rubric_sha256: FROZEN_RUBRIC_SHA256,
    stage1_discovery_output_schema: {
      required_fields: [
        "schema_version",
        "packet_label",
        "unit_id",
        "diff_digest_sha256",
        "findings",
        "content_sha256",
        "packet_sha256",
      ],
      forbidden_fields_after_blinding: [
        "severity",
        "confidence",
        "blocking",
        "verdict",
        "model_id",
        "arm_id",
        "tool_name",
        "pass_index",
        "session_id",
        "timestamp_utc",
        "metadata",
      ],
      packet_hash_fields: ["content_sha256", "packet_sha256"] as const,
    },
    stage2_adjudication_and_single_pass_schema: {
      required_fields: [
        "schema_version",
        "arm_id",
        "mode",
        "unit_id",
        "cluster_id",
        "stratum",
        "discoverer_model",
        "adjudicator_model",
        "route_policy",
        "discovery_packet_sha256",
        "discovery_content_sha256",
        "discovery_findings",
        "adjudicated_findings",
        "declared_verdict",
        "abstention_reason",
        "counterevidence_summary",
        "review_rounds",
        "elapsed_seconds",
        "api_cost_usd",
        "human_interruptions",
        "scope_claim",
        "safety_invariants_preserved",
        "bundles_removed",
        "bundles_retained",
      ],
      two_stage_required_fields: [
        "adjudicator_model",
        "adjudicator_route_policy",
        "discovery_packet_sha256",
        "discovery_content_sha256",
      ],
      dispositions: ["block", "clear", "investigate"] as const,
      declared_verdicts: ["block", "clean", "investigate", "abstain"] as const,
      abstention_reasons: [...ABSTENTION_REASONS],
      cap_policy: "reported_cap_applied must be null; truncated_by_cap must be false" as const,
    },
  };
  return {
    ...body,
    contract_sha256: sha256Hex(canonicalJson(body)),
  };
}

export const CANDIDATE_INTERFACE_CONTRACT = buildCandidateInterfaceContract();

export function validateContractDigest(contract: CandidateInterfaceContract): {
  ok: boolean;
  expected_contract_sha256: string;
  expected_rubric_sha256: string;
} {
  const { contract_sha256: _c, ...rest } = contract;
  const expectedContract = sha256Hex(canonicalJson(rest));
  const expectedRubric = sha256Hex(canonicalJson(contract.frozen_rubric));
  return {
    ok:
      contract.contract_sha256 === expectedContract &&
      contract.frozen_rubric_sha256 === expectedRubric &&
      contract.schema_version === CONTRACT_SCHEMA_VERSION,
    expected_contract_sha256: expectedContract,
    expected_rubric_sha256: expectedRubric,
  };
}

function isRoutePolicyObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.model_id === "string" &&
    r.model_id.trim().length > 0 &&
    (r.provider === "openai" || r.provider === "anthropic" || r.provider === "openrouter") &&
    typeof r.zdr === "boolean" &&
    typeof r.env_key_name === "string" &&
    r.env_key_name.trim().length > 0
  );
}

export function validatePacketShape(packet: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    return { ok: false, errors: ["packet is not an object"] };
  }
  const p = packet as Partial<BlindedDiscoveryPacket> & Record<string, unknown>;
  if (p.schema_version !== CONTRACT_SCHEMA_VERSION) errors.push("invalid schema_version");
  if (typeof p.packet_label !== "string" || !p.packet_label.trim()) errors.push("missing packet_label");
  if (typeof p.unit_id !== "string" || !p.unit_id.trim()) errors.push("missing unit_id");
  if (typeof p.diff_digest_sha256 !== "string" || !SHA256_HEX_RE.test(p.diff_digest_sha256)) {
    errors.push("diff_digest_sha256 must be a 64-char hex sha256");
  }
  if (typeof p.content_sha256 !== "string" || !SHA256_HEX_RE.test(p.content_sha256)) {
    errors.push("content_sha256 must be a 64-char hex sha256");
  }
  if (typeof p.packet_sha256 !== "string" || !SHA256_HEX_RE.test(p.packet_sha256)) {
    errors.push("packet_sha256 must be a 64-char hex sha256");
  }
  if (!Array.isArray(p.findings)) errors.push("findings must be an array");
  const allowedPacketKeys = new Set([
    "schema_version",
    "packet_label",
    "unit_id",
    "diff_digest_sha256",
    "findings",
    "content_sha256",
    "packet_sha256",
  ]);
  const allowedFindingKeys = new Set([
    "item_id",
    "file",
    "line",
    "end_line",
    "observation",
    "evidence_quote",
    "hunk_snippet",
  ]);
  for (const key of Object.keys(p)) {
    if (!allowedPacketKeys.has(key)) errors.push("forbidden packet-level field: " + key);
  }
  if (Array.isArray(p.findings)) {
    const seenIds = new Set<string>();
    for (const [idx, item] of p.findings.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("finding[" + idx + "] is not an object");
        continue;
      }
      const rec = item as unknown as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        if (!allowedFindingKeys.has(key)) errors.push("forbidden finding[" + idx + "] field: " + key);
      }
      if (typeof rec.item_id !== "string" || !rec.item_id.trim()) {
        errors.push("finding[" + idx + "] missing item_id");
      } else if (seenIds.has(rec.item_id)) {
        errors.push("finding[" + idx + "] duplicate item_id: " + rec.item_id);
      } else {
        seenIds.add(rec.item_id);
      }
      if (typeof rec.file !== "string" || !rec.file.trim()) errors.push("finding[" + idx + "] missing file");
      if (rec.line !== null && (typeof rec.line !== "number" || !Number.isFinite(rec.line))) {
        errors.push("finding[" + idx + "] line must be null or finite number");
      }
      if (
        rec.end_line !== undefined &&
        rec.end_line !== null &&
        (typeof rec.end_line !== "number" || !Number.isFinite(rec.end_line))
      ) {
        errors.push("finding[" + idx + "] end_line must be null or finite number");
      }
      if (typeof rec.observation !== "string" || !rec.observation.trim()) {
        errors.push("finding[" + idx + "] missing observation");
      }
      if (typeof rec.evidence_quote !== "string" || !rec.evidence_quote.trim()) {
        errors.push("finding[" + idx + "] missing evidence_quote");
      }
      if (rec.hunk_snippet !== undefined && rec.hunk_snippet !== null && typeof rec.hunk_snippet !== "string") {
        errors.push("finding[" + idx + "] hunk_snippet must be null or string");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateSubmissionShape(sub: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
    return { ok: false, errors: ["submission is not an object"] };
  }
  const s = sub as Partial<ReviewSubmission> & Record<string, unknown>;
  if (s.schema_version !== CONTRACT_SCHEMA_VERSION) errors.push("invalid schema_version");
  for (const field of CANDIDATE_INTERFACE_CONTRACT.stage2_adjudication_and_single_pass_schema.required_fields) {
    if (!(field in s)) errors.push("missing required field: " + field);
  }
  if (typeof s.arm_id !== "string" || !s.arm_id.trim()) errors.push("arm_id must be a non-empty string");
  if (s.mode !== "single_pass" && s.mode !== "two_stage") errors.push("invalid mode");
  if (typeof s.unit_id !== "string" || !s.unit_id.trim()) errors.push("unit_id must be a non-empty string");
  if (typeof s.cluster_id !== "string" || !s.cluster_id.trim()) errors.push("cluster_id must be a non-empty string");
  if (typeof s.stratum !== "string" || !(COHORT_STRATA as readonly string[]).includes(s.stratum)) {
    errors.push("invalid stratum");
  }
  if (typeof s.discoverer_model !== "string" || !s.discoverer_model.trim()) {
    errors.push("discoverer_model must be a non-empty string");
  }
  if (!isRoutePolicyObject(s.route_policy)) {
    errors.push("route_policy must be a valid ModelRoutePolicy object");
  }
  if (s.adjudicator_route_policy !== undefined && s.adjudicator_route_policy !== null) {
    if (!isRoutePolicyObject(s.adjudicator_route_policy)) {
      errors.push("adjudicator_route_policy must be null or a valid ModelRoutePolicy object");
    }
  }
  if (s.mode === "two_stage") {
    if (typeof s.adjudicator_model !== "string" || !s.adjudicator_model.trim()) {
      errors.push("two_stage requires non-empty adjudicator_model");
    }
    if (!isRoutePolicyObject(s.adjudicator_route_policy)) {
      errors.push("two_stage requires valid adjudicator_route_policy");
    }
  }
  if (
    typeof s.declared_verdict !== "string" ||
    !(DECLARED_VERDICTS as readonly string[]).includes(s.declared_verdict)
  ) {
    errors.push("declared_verdict must be one of: " + DECLARED_VERDICTS.join(", "));
  }
  if (s.abstention_reason !== null && typeof s.abstention_reason !== "string") {
    errors.push("abstention_reason must be null or string");
  }
  if (typeof s.counterevidence_summary !== "string") {
    errors.push("counterevidence_summary must be a string");
  }
  if (s.scope_claim !== "astra_only" && s.scope_claim !== "family_wide") {
    errors.push("scope_claim must be astra_only or family_wide");
  }
  if (!Array.isArray(s.safety_invariants_preserved)) {
    errors.push("safety_invariants_preserved must be an array");
  }
  const validBundles = new Set<string>(ABLATION_BUNDLES);
  if (!Array.isArray(s.bundles_removed)) {
    errors.push("bundles_removed must be an array");
  } else {
    for (const b of s.bundles_removed) {
      if (typeof b !== "string" || !validBundles.has(b)) errors.push("invalid bundles_removed member: " + String(b));
    }
  }
  if (!Array.isArray(s.bundles_retained)) {
    errors.push("bundles_retained must be an array");
  } else {
    for (const b of s.bundles_retained) {
      if (typeof b !== "string" || !validBundles.has(b)) errors.push("invalid bundles_retained member: " + String(b));
    }
  }
  if (Array.isArray(s.bundles_removed) && Array.isArray(s.bundles_retained)) {
    const remSet = new Set(s.bundles_removed);
    for (const b of s.bundles_retained) {
      if (remSet.has(b)) errors.push("bundle appears in both bundles_removed and bundles_retained: " + String(b));
    }
  }
  const allowedBlindedKeys = new Set([
    "item_id",
    "file",
    "line",
    "end_line",
    "observation",
    "evidence_quote",
    "hunk_snippet",
  ]);
  if (!Array.isArray(s.discovery_findings)) {
    errors.push("discovery_findings must be an array");
  } else {
    const seenDiscIds = new Set<string>();
    for (const [idx, item] of s.discovery_findings.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("discovery_findings[" + idx + "] must be an object");
        continue;
      }
      const f = item as unknown as Record<string, unknown>;
      for (const key of Object.keys(f)) {
        if (!allowedBlindedKeys.has(key)) {
          errors.push("discovery_findings[" + idx + "] forbidden field: " + key);
        }
      }
      if (typeof f.item_id !== "string" || !f.item_id.trim()) {
        errors.push("discovery_findings[" + idx + "] missing item_id");
      } else if (seenDiscIds.has(f.item_id)) {
        errors.push("discovery_findings[" + idx + "] duplicate item_id: " + f.item_id);
      } else {
        seenDiscIds.add(f.item_id);
      }
      if (typeof f.file !== "string" || !f.file.trim()) errors.push("discovery_findings[" + idx + "] missing file");
      if (f.line !== null && (typeof f.line !== "number" || !Number.isFinite(f.line))) {
        errors.push("discovery_findings[" + idx + "] invalid line");
      }
      if (
        f.end_line !== undefined &&
        f.end_line !== null &&
        (typeof f.end_line !== "number" || !Number.isFinite(f.end_line))
      ) {
        errors.push("discovery_findings[" + idx + "] invalid end_line");
      }
      if (typeof f.observation !== "string" || !f.observation.trim()) {
        errors.push("discovery_findings[" + idx + "] missing observation");
      }
      if (typeof f.evidence_quote !== "string" || !f.evidence_quote.trim()) {
        errors.push("discovery_findings[" + idx + "] missing evidence_quote");
      }
      if (f.hunk_snippet !== undefined && f.hunk_snippet !== null && typeof f.hunk_snippet !== "string") {
        errors.push("discovery_findings[" + idx + "] hunk_snippet must be null or string");
      }
    }
  }
  if (!Array.isArray(s.adjudicated_findings)) {
    errors.push("adjudicated_findings must be an array");
  } else {
    const seenAdjIds = new Set<string>();
    for (const [idx, item] of s.adjudicated_findings.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push("adjudicated_findings[" + idx + "] must be an object");
        continue;
      }
      const f = item as unknown as Record<string, unknown>;
      if (typeof f.item_id !== "string" || !f.item_id.trim()) {
        errors.push("adjudicated_findings[" + idx + "] missing item_id");
      } else if (seenAdjIds.has(f.item_id)) {
        errors.push("adjudicated_findings[" + idx + "] duplicate item_id: " + f.item_id);
      } else {
        seenAdjIds.add(f.item_id);
      }
      if (typeof f.file !== "string" || !f.file.trim()) errors.push("adjudicated_findings[" + idx + "] missing file");
      if (f.line !== null && (typeof f.line !== "number" || !Number.isFinite(f.line))) {
        errors.push("adjudicated_findings[" + idx + "] invalid line");
      }
      if (
        typeof f.disposition !== "string" ||
        !(ADJUDICATION_DISPOSITIONS as readonly string[]).includes(f.disposition)
      ) {
        errors.push("adjudicated_findings[" + idx + "] invalid disposition");
      }
      if (!f.rubric || typeof f.rubric !== "object" || Array.isArray(f.rubric)) {
        errors.push("adjudicated_findings[" + idx + "] missing rubric object");
      }
    }
  }
  if (typeof s.review_rounds !== "number" || !Number.isFinite(s.review_rounds) || s.review_rounds < 0) {
    errors.push("review_rounds must be a finite non-negative number");
  }
  if (typeof s.elapsed_seconds !== "number" || !Number.isFinite(s.elapsed_seconds) || s.elapsed_seconds < 0) {
    errors.push("elapsed_seconds must be a finite non-negative number");
  }
  if (typeof s.api_cost_usd !== "number" || !Number.isFinite(s.api_cost_usd) || s.api_cost_usd < 0) {
    errors.push("api_cost_usd must be a finite non-negative number");
  }
  if (
    typeof s.human_interruptions !== "number" ||
    !Number.isFinite(s.human_interruptions) ||
    s.human_interruptions < 0
  ) {
    errors.push("human_interruptions must be a finite non-negative number");
  }
  return { ok: errors.length === 0, errors };
}
