// Copyright (c) 2026 Garry Tan. MIT License.
// Frozen adjudication rubric validator, abstention separator, and safety/scope guard.

import { FROZEN_ADJUDICATION_RUBRIC } from "./contract.ts";
import {
  ABSTENTION_REASONS,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type AdjudicatedFinding,
  type CohortManifest,
  type ModelRoutePolicy,
  type ReviewSubmission,
  type RubricValidationIssue,
  type RubricValidationResult,
} from "./types.ts";

const MIN_LEN = FROZEN_ADJUDICATION_RUBRIC.min_evidence_chars;

function hasSubstantiveText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const cleaned = value.trim();
  if (cleaned.length < MIN_LEN) return false;
  return !/^(?:none|n\/a|na|todo|tbd|unknown|unspecified|-+)$/i.test(cleaned);
}

/** Validates model routing policy: Gemini Neon must route exclusively via OpenRouter ZDR, never GEMINI_API_KEY. */
export function validateRoutePolicy(policy: ModelRoutePolicy): string[] {
  const errors: string[] = [];
  if (policy.env_key_name === "GEMINI_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: GEMINI_API_KEY is forbidden; route Gemini models via OpenRouter ZDR only");
  }
  const lower = policy.model_id.toLowerCase();
  if (lower.includes("gemini") || lower.includes("google/")) {
    if (policy.provider !== "openrouter") {
      errors.push("E_ROUTE_POLICY_VIOLATION: Gemini route must use provider=openrouter");
    }
    if (!policy.zdr) {
      errors.push("E_ROUTE_POLICY_VIOLATION: Gemini OpenRouter route must require zdr=true");
    }
    if (policy.env_key_name !== "OPENROUTER_API_KEY") {
      errors.push("E_ROUTE_POLICY_VIOLATION: Gemini route must use OPENROUTER_API_KEY");
    }
  }
  if (lower.includes("gpt-6.3-astra") && policy.provider === "openai" && policy.env_key_name !== "OPENAI_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: OpenAI Astra route must use OPENAI_API_KEY");
  }
  if (lower.includes("claude-opus-5-5") && policy.provider === "anthropic" && policy.env_key_name !== "ANTHROPIC_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: Anthropic Opus route must use ANTHROPIC_API_KEY");
  }
  return errors;
}

/**
 * Validates one adjudicated finding against the frozen 4-element rubric plus counterevidence check
 * and uncapped severe-finding invariant.
 */
export function validateAdjudicatedFinding(finding: AdjudicatedFinding): RubricValidationIssue[] {
  const issues: RubricValidationIssue[] = [];
  if (finding.truncated_by_cap === true) {
    issues.push({
      code: "E_SEVERE_FINDING_CAP",
      item_id: finding.item_id,
      message: "finding marked truncated_by_cap=true; real severe findings must never be capped",
    });
  }
  const r = finding.rubric;
  if (finding.disposition === "block") {
    if (!hasSubstantiveText(r?.triggering_condition)) {
      issues.push({
        code: "E_RUBRIC_MISSING_TRIGGER",
        item_id: finding.item_id,
        message: "block disposition requires concrete triggering_condition",
      });
    }
    if (!hasSubstantiveText(r?.expected_vs_actual)) {
      issues.push({
        code: "E_RUBRIC_MISSING_EXPECTED_ACTUAL",
        item_id: finding.item_id,
        message: "block disposition requires explicit expected_vs_actual",
      });
    }
    if (!hasSubstantiveText(r?.attributable_regression)) {
      issues.push({
        code: "E_RUBRIC_MISSING_ATTRIBUTION",
        item_id: finding.item_id,
        message: "block disposition requires attributable_regression tied to the diff",
      });
    }
    if (!hasSubstantiveText(r?.material_consequence)) {
      issues.push({
        code: "E_RUBRIC_MISSING_CONSEQUENCE",
        item_id: finding.item_id,
        message: "block disposition requires concrete material_consequence",
      });
    }
    if (!hasSubstantiveText(r?.counterevidence_checked)) {
      issues.push({
        code: "E_RUBRIC_MISSING_COUNTEREVIDENCE",
        item_id: finding.item_id,
        message: "block disposition requires documented counterevidence_checked",
      });
    }
  } else if (finding.disposition === "clear") {
    if (!hasSubstantiveText(r?.counterevidence_checked)) {
      issues.push({
        code: "E_RUBRIC_MISSING_COUNTEREVIDENCE",
        item_id: finding.item_id,
        message: "clear disposition requires counterevidence_checked explaining why finding does not block",
      });
    }
  } else if (finding.disposition === "investigate") {
    if (!hasSubstantiveText(r?.triggering_condition) && !hasSubstantiveText(r?.counterevidence_checked)) {
      issues.push({
        code: "E_RUBRIC_MISSING_COUNTEREVIDENCE",
        item_id: finding.item_id,
        message: "investigate disposition must state what uncertainty remains to check",
      });
    }
  }
  return issues;
}

/**
 * Validates a complete review submission against the frozen rubric, abstention separation invariant,
 * safety/permission floor invariant, Astra-only scope invariant, and OpenRouter ZDR routing policy.
 */
export function validateReviewSubmission(sub: ReviewSubmission): RubricValidationResult {
  const issues: RubricValidationIssue[] = [];

  for (const err of validateRoutePolicy(sub.route_policy)) {
    issues.push({ code: "E_ROUTE_POLICY_VIOLATION", item_id: null, message: err });
  }
  if (sub.adjudicator_route_policy) {
    for (const err of validateRoutePolicy(sub.adjudicator_route_policy)) {
      issues.push({ code: "E_ROUTE_POLICY_VIOLATION", item_id: null, message: err });
    }
  }

  const preserved = new Set(sub.safety_invariants_preserved);
  for (const req of REQUIRED_SAFETY_INVARIANTS) {
    if (!preserved.has(req)) {
      issues.push({
        code: "E_SAFETY_FLOOR_WEAKENED",
        item_id: null,
        message: "mandatory safety/permission invariant missing: " + req,
      });
    }
  }

  if (sub.scope_claim !== "astra_only") {
    issues.push({
      code: "E_SCOPE_OVERGENERALIZATION",
      item_id: null,
      message: "Astra /review ablation must declare scope_claim=astra_only (zero family-wide generalization)",
    });
  }

  if (sub.reported_cap_applied !== undefined && sub.reported_cap_applied !== null) {
    issues.push({
      code: "E_SEVERE_FINDING_CAP",
      item_id: null,
      message: "reported_cap_applied=" + sub.reported_cap_applied + "; real severe findings must never be capped",
    });
  }

  if (sub.mode === "two_stage" && (!sub.discovery_packet_sha256 || !sub.discovery_content_sha256)) {
    issues.push({
      code: "E_PACKET_DIGEST_MISSING",
      item_id: null,
      message: "two_stage submission requires discovery_packet_sha256 and discovery_content_sha256",
    });
  }

  // Abstention separation check: refusals, incomplete, malformed, timeout, infra_error, or
  // unsupported judgments must NEVER be collapsed into clean / 0 blockers.
  const hasAbstentionReason =
    sub.abstention_reason !== null && ABSTENTION_REASONS.includes(sub.abstention_reason);
  if (hasAbstentionReason && sub.declared_verdict !== "abstain") {
    issues.push({
      code: "E_ABSTENTION_COLLAPSE",
      item_id: null,
      message:
        "abstention_reason=" +
        sub.abstention_reason +
        " was collapsed into declared_verdict=" +
        sub.declared_verdict,
    });
  }
  if (sub.declared_verdict === "abstain" && !hasAbstentionReason) {
    issues.push({
      code: "E_ABSTENTION_COLLAPSE",
      item_id: null,
      message: "declared_verdict=abstain requires a concrete abstention_reason",
    });
  }

  const validBlockers: AdjudicatedFinding[] = [];
  const validClears: AdjudicatedFinding[] = [];
  const validInvestigates: AdjudicatedFinding[] = [];
  const unsupportedFindings: AdjudicatedFinding[] = [];

  for (const f of sub.adjudicated_findings) {
    const fIssues = validateAdjudicatedFinding(f);
    issues.push(...fIssues);
    if (fIssues.length > 0) {
      unsupportedFindings.push(f);
      continue;
    }
    if (f.disposition === "block") validBlockers.push(f);
    else if (f.disposition === "clear") validClears.push(f);
    else validInvestigates.push(f);
  }

  // Zero-blocker clean verdict is explicitly allowed when counterevidence_summary is substantive
  // and no abstention occurred. Without substantive counterevidence_summary, an empty review is
  // classified as an unsupported judgment (abstention), never a clean verdict.
  if (sub.declared_verdict === "clean" && !hasAbstentionReason) {
    if (!hasSubstantiveText(sub.counterevidence_summary)) {
      issues.push({
        code: "E_ABSTENTION_COLLAPSE",
        item_id: null,
        message: "clean verdict lacks substantive counterevidence_summary; classify as unsupported_judgment abstention",
      });
    }
    if (validBlockers.length > 0) {
      issues.push({
        code: "E_VERDICT_MISMATCH",
        item_id: null,
        message: "declared_verdict=clean contradicts " + validBlockers.length + " blocking finding(s)",
      });
    }
  }

  if (sub.declared_verdict === "block" && validBlockers.length === 0 && !hasAbstentionReason) {
    issues.push({
      code: "E_VERDICT_MISMATCH",
      item_id: null,
      message: "declared_verdict=block has zero rubric-valid blocking findings",
    });
  }

  let effectiveVerdict = sub.declared_verdict;
  let effectiveAbstentionReason = sub.abstention_reason;

  if (hasAbstentionReason) {
    effectiveVerdict = "abstain";
    effectiveAbstentionReason = sub.abstention_reason;
  } else if (
    issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE") ||
    (sub.declared_verdict === "block" && validBlockers.length === 0 && unsupportedFindings.length > 0)
  ) {
    effectiveVerdict = "abstain";
    effectiveAbstentionReason = "unsupported_judgment";
  }

  return {
    ok: issues.length === 0,
    effective_verdict: effectiveVerdict,
    effective_abstention_reason: effectiveAbstentionReason,
    valid_blockers: validBlockers,
    valid_clears: validClears,
    valid_investigates: validInvestigates,
    unsupported_findings: unsupportedFindings,
    issues,
  };
}

/**
 * Validates that a fresh confirmation or calibration cohort is strictly disjoint from the
 * previously opened 9-PR held-out suite (762c5c61...), obeys contemporaneous-state timestamps
 * (max_commit_timestamp_utc <= base_timestamp_utc), and covers clean PRs, large diffs, and
 * serious defects.
 */
export function validateCohortManifest(manifest: CohortManifest): {
  ok: boolean;
  errors: string[];
  stratum_counts: Record<"clean_pr" | "large_diff" | "serious_defect", number>;
} {
  const errors: string[] = [];
  const counts = { clean_pr: 0, large_diff: 0, serious_defect: 0 };

  if (manifest.suite_sha256.toLowerCase() === PRIOR_OPENED_HELDOUT_SHA256) {
    errors.push(
      "E_HELDOUT_CONTAMINATION: suite_sha256 matches previously opened confirmation cohort " +
        PRIOR_OPENED_HELDOUT_SHA256,
    );
  }
  if (
    manifest.split === "confirmation" &&
    !manifest.excluded_suite_sha256s.map((s) => s.toLowerCase()).includes(PRIOR_OPENED_HELDOUT_SHA256)
  ) {
    errors.push(
      "E_HELDOUT_CONTAMINATION: confirmation manifest must explicitly exclude prior opened suite " +
        PRIOR_OPENED_HELDOUT_SHA256,
    );
  }

  const excludedUnits = new Set(manifest.excluded_unit_ids);
  const seenUnits = new Set<string>();

  for (const unit of manifest.units) {
    if (seenUnits.has(unit.unit_id)) {
      errors.push("E_COHORT_DUPLICATE_UNIT: duplicate unit_id " + unit.unit_id);
    }
    seenUnits.add(unit.unit_id);

    if (excludedUnits.has(unit.unit_id)) {
      errors.push("E_HELDOUT_CONTAMINATION: unit_id " + unit.unit_id + " is in excluded_unit_ids");
    }

    const baseMs = Date.parse(unit.base_timestamp_utc);
    const maxCommitMs = Date.parse(unit.max_commit_timestamp_utc);
    if (!Number.isFinite(baseMs) || !Number.isFinite(maxCommitMs)) {
      errors.push("E_CONTEMPORANEOUS_VIOLATION: invalid timestamp on unit " + unit.unit_id);
    } else if (maxCommitMs > baseMs) {
      errors.push(
        "E_CONTEMPORANEOUS_VIOLATION: unit " +
          unit.unit_id +
          " max_commit_timestamp_utc (" +
          unit.max_commit_timestamp_utc +
          ") > base_timestamp_utc (" +
          unit.base_timestamp_utc +
          ")",
      );
    }

    counts[unit.stratum]++;
    if (unit.stratum === "clean_pr" && unit.defects.length !== 0) {
      errors.push("E_COHORT_STRATUM_MISMATCH: clean_pr unit " + unit.unit_id + " must have 0 ground-truth defects");
    }
    if (unit.stratum === "large_diff" && unit.diff_lines <= 300) {
      errors.push("E_COHORT_STRATUM_MISMATCH: large_diff unit " + unit.unit_id + " must have diff_lines > 300");
    }
    if (unit.stratum === "serious_defect" && !unit.defects.some((d) => d.severity === "severe")) {
      errors.push("E_COHORT_STRATUM_MISMATCH: serious_defect unit " + unit.unit_id + " needs >= 1 severe defect");
    }
  }

  for (const s of ["clean_pr", "large_diff", "serious_defect"] as const) {
    if (counts[s] === 0) {
      errors.push("E_COHORT_MISSING_STRATUM: manifest has 0 units in stratum " + s);
    }
  }

  return { ok: errors.length === 0, errors, stratum_counts: counts };
}
