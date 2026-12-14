// Copyright (c) 2026 Garry Tan. MIT License.
// Frozen adjudication rubric validator, abstention separator, and safety/scope guard.

import { normalizeRepoPath } from "./blinding.ts";
import { FROZEN_ADJUDICATION_RUBRIC, SHA256_HEX_RE } from "./contract.ts";
import {
  ABSTENTION_REASONS,
  ADJUDICATION_DISPOSITIONS,
  COHORT_STRATA,
  CONTRACT_SCHEMA_VERSION,
  DECLARED_VERDICTS,
  PINNED_NEON_ZDR_MODEL_ID,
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
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function hasSubstantiveText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const cleaned = value.trim();
  if (cleaned.length < MIN_LEN) return false;
  return !/^(?:none|n\/a|na|todo|tbd|unknown|unspecified|-+)$/i.test(cleaned);
}

/** Validates model routing policy: Gemini Neon must route exclusively via OpenRouter ZDR (pinned dated snapshot), never GEMINI_API_KEY. */
export function validateRoutePolicy(policy: ModelRoutePolicy): string[] {
  const errors: string[] = [];
  if (!policy || typeof policy !== "object") {
    return ["E_ROUTE_POLICY_VIOLATION: missing route policy"];
  }
  if (policy.env_key_name === "GEMINI_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: GEMINI_API_KEY is forbidden; route Gemini models via OpenRouter ZDR only");
  }
  if (policy.provider === "openai" && policy.env_key_name !== "OPENAI_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: provider=openai requires OPENAI_API_KEY");
  }
  if (policy.provider === "anthropic" && policy.env_key_name !== "ANTHROPIC_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: provider=anthropic requires ANTHROPIC_API_KEY");
  }
  if (policy.provider === "openrouter" && policy.env_key_name !== "OPENROUTER_API_KEY") {
    errors.push("E_ROUTE_POLICY_VIOLATION: provider=openrouter requires OPENROUTER_API_KEY");
  }
  if (typeof policy.model_id !== "string" || !policy.model_id.trim()) {
    errors.push("E_ROUTE_POLICY_VIOLATION: missing or non-string model_id");
    return errors;
  }
  const lower = policy.model_id.toLowerCase();
  if (lower.includes("gemini") || lower.includes("google/")) {
    if (policy.provider !== "openrouter") {
      errors.push("E_ROUTE_POLICY_VIOLATION: Gemini route must use provider=openrouter");
    }
    if (!policy.zdr) {
      errors.push("E_ROUTE_POLICY_VIOLATION: Gemini OpenRouter route must require zdr=true");
    }
    if (lower.includes("gemini-4-neon") && policy.model_id !== PINNED_NEON_ZDR_MODEL_ID) {
      errors.push(
        "E_ROUTE_POLICY_VIOLATION: Gemini 4 Neon must pin ZDR snapshot " +
          PINNED_NEON_ZDR_MODEL_ID +
          ", got " +
          policy.model_id,
      );
    }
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
  if (!(ADJUDICATION_DISPOSITIONS as readonly string[]).includes(finding.disposition)) {
    issues.push({
      code: "E_VERDICT_MISMATCH",
      item_id: finding.item_id,
      message: "unknown adjudication disposition: " + String(finding.disposition),
    });
    return issues;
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
 * safety/permission floor invariant, Astra-only scope invariant, two-stage grounding invariant,
 * and OpenRouter ZDR routing policy.
 */
export function validateReviewSubmission(sub: ReviewSubmission): RubricValidationResult {
  const issues: RubricValidationIssue[] = [];
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
    issues.push({
      code: "E_MALFORMED_SUBMISSION",
      item_id: null,
      message: "submission must be a non-null object",
    });
    return {
      ok: false,
      effective_verdict: "abstain",
      effective_abstention_reason: "malformed",
      valid_blockers: [],
      valid_clears: [],
      valid_investigates: [],
      unsupported_findings: [],
      issues,
    };
  }
  let hasMalformedShape = false;

  for (const err of validateRoutePolicy(sub.route_policy)) {
    issues.push({ code: "E_ROUTE_POLICY_VIOLATION", item_id: null, message: err });
  }
  if (sub.route_policy && sub.route_policy.model_id !== sub.discoverer_model) {
    issues.push({
      code: "E_ROUTE_POLICY_VIOLATION",
      item_id: null,
      message:
        "route_policy.model_id (" +
        sub.route_policy.model_id +
        ") disagrees with discoverer_model (" +
        sub.discoverer_model +
        ")",
    });
  }

  if (sub.mode === "two_stage") {
    if (!sub.adjudicator_model || !sub.adjudicator_route_policy) {
      issues.push({
        code: "E_ROUTE_POLICY_VIOLATION",
        item_id: null,
        message: "two_stage submission requires both adjudicator_model and adjudicator_route_policy",
      });
    } else {
      for (const err of validateRoutePolicy(sub.adjudicator_route_policy)) {
        issues.push({ code: "E_ROUTE_POLICY_VIOLATION", item_id: null, message: err });
      }
      if (sub.adjudicator_route_policy.model_id !== sub.adjudicator_model) {
        issues.push({
          code: "E_ROUTE_POLICY_VIOLATION",
          item_id: null,
          message:
            "adjudicator_route_policy.model_id (" +
            sub.adjudicator_route_policy.model_id +
            ") disagrees with adjudicator_model (" +
            sub.adjudicator_model +
            ")",
        });
      }
    }
    if (
      !sub.discovery_packet_sha256 ||
      !SHA256_HEX_RE.test(sub.discovery_packet_sha256) ||
      !sub.discovery_content_sha256 ||
      !SHA256_HEX_RE.test(sub.discovery_content_sha256)
    ) {
      issues.push({
        code: "E_PACKET_DIGEST_MISSING",
        item_id: null,
        message: "two_stage submission requires 64-char hex discovery_packet_sha256 and discovery_content_sha256",
      });
    }
  } else if (sub.adjudicator_route_policy) {
    for (const err of validateRoutePolicy(sub.adjudicator_route_policy)) {
      issues.push({ code: "E_ROUTE_POLICY_VIOLATION", item_id: null, message: err });
    }
  }

  const invariantsAreArray = Array.isArray(sub.safety_invariants_preserved);
  if (!invariantsAreArray) {
    hasMalformedShape = true;
    issues.push({
      code: "E_MALFORMED_SUBMISSION",
      item_id: null,
      message: "safety_invariants_preserved must be an array of SafetyInvariantId strings",
    });
  }
  const preserved = new Set<string>(
    invariantsAreArray
      ? sub.safety_invariants_preserved.filter((x): x is typeof REQUIRED_SAFETY_INVARIANTS[number] => typeof x === "string")
      : [],
  );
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

  const validDeclaredVerdict = (DECLARED_VERDICTS as readonly string[]).includes(sub.declared_verdict);
  if (!validDeclaredVerdict) {
    issues.push({
      code: "E_VERDICT_MISMATCH",
      item_id: null,
      message: "unknown declared_verdict: " + String(sub.declared_verdict),
    });
  }

  // Abstention separation check: refusals, incomplete, malformed, timeout, infra_error, or
  // unsupported judgments (or unrecognized non-null abstention_reason) must NEVER collapse into clean.
  const hasAnyAbstentionReason = sub.abstention_reason !== null && sub.abstention_reason !== undefined;
  const knownAbstentionReason =
    hasAnyAbstentionReason && (ABSTENTION_REASONS as readonly string[]).includes(sub.abstention_reason!);
  if (hasAnyAbstentionReason && !knownAbstentionReason) {
    issues.push({
      code: "E_ABSTENTION_COLLAPSE",
      item_id: null,
      message: "unrecognized abstention_reason: " + String(sub.abstention_reason),
    });
  }
  if (hasAnyAbstentionReason && sub.declared_verdict !== "abstain") {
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
  if (sub.declared_verdict === "abstain" && !knownAbstentionReason) {
    issues.push({
      code: "E_ABSTENTION_COLLAPSE",
      item_id: null,
      message: "declared_verdict=abstain requires a valid abstention_reason",
    });
  }

  // Two-stage adjudication grounding map: Stage 2 may only adjudicate unique items present in Stage 1's blinded packet.
  const discoveryById = new Map<string, (typeof sub.discovery_findings)[number]>();
  if (!Array.isArray(sub.discovery_findings)) {
    hasMalformedShape = true;
    issues.push({
      code: "E_MALFORMED_SUBMISSION",
      item_id: null,
      message: "discovery_findings must be an array",
    });
  } else {
    for (const df of sub.discovery_findings) {
      if (!df || typeof df !== "object" || typeof df.item_id !== "string" || typeof df.file !== "string") {
        hasMalformedShape = true;
        issues.push({
          code: "E_MALFORMED_SUBMISSION",
          item_id: null,
          message: "discovery_findings contains a malformed entry missing item_id or file",
        });
        continue;
      }
      if (discoveryById.has(df.item_id)) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: df.item_id,
          message: "duplicate discovery_findings item_id: " + df.item_id,
        });
      } else {
        discoveryById.set(df.item_id, df);
      }
    }
  }

  const validBlockers: AdjudicatedFinding[] = [];
  const validClears: AdjudicatedFinding[] = [];
  const validInvestigates: AdjudicatedFinding[] = [];
  const unsupportedFindings: AdjudicatedFinding[] = [];
  const seenAdjIds = new Set<string>();

  if (!Array.isArray(sub.adjudicated_findings)) {
    hasMalformedShape = true;
    issues.push({
      code: "E_MALFORMED_SUBMISSION",
      item_id: null,
      message: "adjudicated_findings must be an array",
    });
  } else {
    for (const f of sub.adjudicated_findings) {
      if (!f || typeof f !== "object" || typeof f.item_id !== "string" || typeof f.file !== "string") {
        hasMalformedShape = true;
        issues.push({
          code: "E_MALFORMED_SUBMISSION",
          item_id: null,
          message: "adjudicated_findings contains a malformed entry missing item_id or file",
        });
        continue;
      }
      const fIssues = validateAdjudicatedFinding(f);
      if (seenAdjIds.has(f.item_id)) {
        fIssues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: f.item_id,
          message: "duplicate adjudicated_findings item_id: " + f.item_id,
        });
      } else {
        seenAdjIds.add(f.item_id);
      }
      if (sub.mode === "two_stage") {
        const src = discoveryById.get(f.item_id);
        if (!src) {
          fIssues.push({
            code: "E_ADJUDICATION_UNGROUNDED",
            item_id: f.item_id,
            message: "two_stage adjudicated item_id not found in blinded discovery_findings",
          });
        } else if (
          normalizeRepoPath(src.file) !== normalizeRepoPath(f.file) ||
          src.line !== f.line
        ) {
          fIssues.push({
            code: "E_ADJUDICATION_UNGROUNDED",
            item_id: f.item_id,
            message:
              "two_stage adjudicated file:line disagrees with blinded discovery finding (" +
              src.file +
              ":" +
              src.line +
              " vs " +
              f.file +
              ":" +
              f.line +
              ")",
          });
        }
      }

      issues.push(...fIssues);
      if (fIssues.length > 0) {
        unsupportedFindings.push(f);
        continue;
      }
      if (f.disposition === "block") validBlockers.push(f);
      else if (f.disposition === "clear") validClears.push(f);
      else validInvestigates.push(f);
    }
  }

  // Two-stage completeness invariant: omitting any Stage-1 discovery item fails closed as incomplete abstention
  // rather than silently defaulting omitted items to clear.
  let hasIncompleteAdjudication = false;
  if (sub.mode === "two_stage" && !hasAnyAbstentionReason && sub.declared_verdict !== "abstain") {
    for (const itemId of discoveryById.keys()) {
      if (!seenAdjIds.has(itemId)) {
        hasIncompleteAdjudication = true;
        issues.push({
          code: "E_ADJUDICATION_INCOMPLETE",
          item_id: itemId,
          message: "two_stage omitted Stage-1 discovery item_id from adjudicated_findings: " + itemId,
        });
      }
    }
  }

  if (!hasAnyAbstentionReason) {
    if (sub.declared_verdict === "clean") {
      if (!hasSubstantiveText(sub.counterevidence_summary)) {
        issues.push({
          code: "E_ABSTENTION_COLLAPSE",
          item_id: null,
          message: "clean verdict lacks substantive counterevidence_summary; classify as unsupported_judgment abstention",
        });
      }
      if (validBlockers.length > 0 || unsupportedFindings.some((f) => f.disposition === "block")) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: null,
          message: "declared_verdict=clean contradicts blocking finding(s)",
        });
      }
      if (validInvestigates.length > 0 || unsupportedFindings.some((f) => f.disposition === "investigate")) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: null,
          message: "declared_verdict=clean contradicts investigate finding(s); declare verdict=investigate instead",
        });
      }
    } else if (sub.declared_verdict === "block") {
      if (validBlockers.length === 0 && !unsupportedFindings.some((f) => f.disposition === "block")) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: null,
          message: "declared_verdict=block has zero blocking findings",
        });
      }
    } else if (sub.declared_verdict === "investigate") {
      if (validBlockers.length > 0 || unsupportedFindings.some((f) => f.disposition === "block")) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: null,
          message: "declared_verdict=investigate contradicts blocking finding(s)",
        });
      }
      if (validInvestigates.length === 0 && !unsupportedFindings.some((f) => f.disposition === "investigate")) {
        issues.push({
          code: "E_VERDICT_MISMATCH",
          item_id: null,
          message: "declared_verdict=investigate requires at least one investigate finding",
        });
      }
    }
  }

  let effectiveVerdict = sub.declared_verdict;
  let effectiveAbstentionReason = sub.abstention_reason;

  const hasUnsupportedFinding = unsupportedFindings.length > 0;
  const hasVerdictOrAbstentionError = issues.some(
    (i) =>
      i.code === "E_ABSTENTION_COLLAPSE" ||
      i.code === "E_VERDICT_MISMATCH" ||
      i.code === "E_ADJUDICATION_UNGROUNDED",
  );

  if (knownAbstentionReason) {
    effectiveVerdict = "abstain";
    effectiveAbstentionReason = sub.abstention_reason;
  } else if (hasMalformedShape) {
    effectiveVerdict = "abstain";
    effectiveAbstentionReason = "malformed";
  } else if (hasIncompleteAdjudication) {
    effectiveVerdict = "abstain";
    effectiveAbstentionReason = "incomplete";
  } else if (hasAnyAbstentionReason || hasVerdictOrAbstentionError || hasUnsupportedFinding) {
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
 * previously opened 9-PR held-out suite (762c5c61...), obeys contemporaneous PR-head
 * timestamps (strict ISO-UTC, base <= head and max_commit <= head), and covers clean PRs,
 * large diffs, and serious defects.
 */
export function validateCohortManifest(manifest: CohortManifest): {
  ok: boolean;
  errors: string[];
  stratum_counts: Record<"clean_pr" | "large_diff" | "serious_defect", number>;
} {
  const errors: string[] = [];
  const counts = { clean_pr: 0, large_diff: 0, serious_defect: 0 };

  if (!manifest || typeof manifest !== "object") {
    return { ok: false, errors: ["E_COHORT_SCHEMA: manifest must be an object"], stratum_counts: counts };
  }
  if (manifest.schema_version !== CONTRACT_SCHEMA_VERSION) {
    errors.push("E_COHORT_SCHEMA: invalid schema_version " + String(manifest.schema_version));
  }
  if (typeof manifest.suite_sha256 !== "string" || !SHA256_HEX_RE.test(manifest.suite_sha256)) {
    errors.push("E_COHORT_SCHEMA: suite_sha256 must be a 64-char hex sha256");
  }
  if (!Array.isArray(manifest.excluded_suite_sha256s) || !Array.isArray(manifest.excluded_unit_ids) || !Array.isArray(manifest.units)) {
    errors.push("E_COHORT_SCHEMA: excluded_suite_sha256s, excluded_unit_ids, and units must be arrays");
    return { ok: false, errors, stratum_counts: counts };
  }
  const excludedSuites = new Set(manifest.excluded_suite_sha256s.map((s) => String(s).toLowerCase()));
  if (manifest.suite_sha256.toLowerCase() === PRIOR_OPENED_HELDOUT_SHA256) {
    errors.push(
      "E_HELDOUT_CONTAMINATION: suite_sha256 matches previously opened confirmation cohort " +
        PRIOR_OPENED_HELDOUT_SHA256,
    );
  }
  if (!excludedSuites.has(PRIOR_OPENED_HELDOUT_SHA256)) {
    errors.push(
      "E_HELDOUT_CONTAMINATION: manifest must explicitly exclude prior opened suite " +
        PRIOR_OPENED_HELDOUT_SHA256,
    );
  }
  if (excludedSuites.has(manifest.suite_sha256.toLowerCase())) {
    errors.push(
      "E_HELDOUT_CONTAMINATION: suite_sha256 appears in excluded_suite_sha256s (" +
        manifest.suite_sha256 +
        ")",
    );
  }

  const excludedUnits = new Set(manifest.excluded_unit_ids);
  const excludedDiffs = new Set((manifest.excluded_diff_digests_sha256 ?? []).map((d) => d.toLowerCase()));
  const seenUnits = new Set<string>();
  const clusters = new Set<string>();

  for (const unit of manifest.units) {
    if (seenUnits.has(unit.unit_id)) {
      errors.push("E_COHORT_DUPLICATE_UNIT: duplicate unit_id " + unit.unit_id);
    }
    seenUnits.add(unit.unit_id);

    if (!unit.cluster_id || !unit.cluster_id.trim()) {
      errors.push("E_COHORT_SCHEMA: unit " + unit.unit_id + " missing cluster_id");
    } else {
      clusters.add(unit.cluster_id);
    }

    if (excludedUnits.has(unit.unit_id)) {
      errors.push("E_HELDOUT_CONTAMINATION: unit_id " + unit.unit_id + " is in excluded_unit_ids");
    }
    if (typeof unit.diff_digest_sha256 !== "string" || !SHA256_HEX_RE.test(unit.diff_digest_sha256)) {
      errors.push("E_COHORT_SCHEMA: unit " + unit.unit_id + " diff_digest_sha256 must be a 64-char hex sha256");
    } else if (excludedDiffs.has(unit.diff_digest_sha256.toLowerCase())) {
      errors.push(
        "E_HELDOUT_CONTAMINATION: unit " + unit.unit_id + " diff_digest_sha256 is in excluded_diff_digests_sha256",
      );
    }

    const baseOk = ISO_UTC_RE.test(unit.base_timestamp_utc);
    const headOk = ISO_UTC_RE.test(unit.head_timestamp_utc);
    const maxOk = ISO_UTC_RE.test(unit.max_commit_timestamp_utc);
    const baseMs = baseOk ? Date.parse(unit.base_timestamp_utc) : Number.NaN;
    const headMs = headOk ? Date.parse(unit.head_timestamp_utc) : Number.NaN;
    const maxCommitMs = maxOk ? Date.parse(unit.max_commit_timestamp_utc) : Number.NaN;
    if (!Number.isFinite(baseMs) || !Number.isFinite(headMs) || !Number.isFinite(maxCommitMs)) {
      errors.push("E_CONTEMPORANEOUS_VIOLATION: timestamps on unit " + unit.unit_id + " must be strict ISO-8601 UTC");
    } else {
      if (headMs < baseMs) {
        errors.push(
          "E_CONTEMPORANEOUS_VIOLATION: unit " +
            unit.unit_id +
            " head_timestamp_utc (" +
            unit.head_timestamp_utc +
            ") precedes base_timestamp_utc (" +
            unit.base_timestamp_utc +
            ")",
        );
      }
      if (maxCommitMs > headMs) {
        errors.push(
          "E_CONTEMPORANEOUS_VIOLATION: unit " +
            unit.unit_id +
            " max_commit_timestamp_utc (" +
            unit.max_commit_timestamp_utc +
            ") > head_timestamp_utc (" +
            unit.head_timestamp_utc +
            ")",
        );
      }
    }

    if (!(COHORT_STRATA as readonly string[]).includes(unit.stratum)) {
      errors.push("E_COHORT_SCHEMA: unknown stratum " + String(unit.stratum) + " on unit " + unit.unit_id);
      continue;
    }

    if (!Number.isFinite(unit.diff_lines) || unit.diff_lines < 0) {
      errors.push("E_COHORT_SCHEMA: unit " + unit.unit_id + " diff_lines must be a finite non-negative number");
    }
    if (!Array.isArray(unit.defects)) {
      errors.push("E_COHORT_SCHEMA: unit " + unit.unit_id + " defects must be an array");
      continue;
    }
    for (const d of unit.defects) {
      if (d.severity !== "severe" && d.severity !== "moderate") {
        errors.push("E_COHORT_SCHEMA: unit " + unit.unit_id + " invalid defect severity: " + String(d.severity));
      }
    }
    counts[unit.stratum]++;
    if (unit.stratum === "clean_pr" && unit.defects.length !== 0) {
      errors.push("E_COHORT_STRATUM_MISMATCH: clean_pr unit " + unit.unit_id + " must have 0 ground-truth defects");
    }
    if (unit.stratum === "large_diff" && !(Number.isFinite(unit.diff_lines) && unit.diff_lines > 300)) {
      errors.push("E_COHORT_STRATUM_MISMATCH: large_diff unit " + unit.unit_id + " must have diff_lines > 300");
    }
    if (unit.stratum === "serious_defect" && !unit.defects.some((d) => d.severity === "severe")) {
      errors.push("E_COHORT_STRATUM_MISMATCH: serious_defect unit " + unit.unit_id + " needs >= 1 severe defect");
    }
  }

  for (const s of COHORT_STRATA) {
    if (counts[s] === 0) {
      errors.push("E_COHORT_MISSING_STRATUM: manifest has 0 units in stratum " + s);
    }
  }

  if (manifest.split === "confirmation" && manifest.units.length >= 12 && clusters.size < 12) {
    errors.push(
      "E_COHORT_CLUSTER_FLOOR: confirmation cohort with >=12 units requires >=12 distinct repo clusters, got " +
        clusters.size,
    );
  }

  return { ok: errors.length === 0, errors, stratum_counts: counts };
}
