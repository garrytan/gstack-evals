// Copyright (c) 2026 Garry Tan. MIT License.
// Zero-duplicate compatible evidence reuse guard and zero sample-size inflation auditor.

import {
  FROZEN_RUBRIC_SHA256,
  SHA256_HEX_RE,
  canonicalJson,
} from "../review-calibration/contract.ts";
import { PRIOR_OPENED_HELDOUT_SHA256 } from "../review-calibration/types.ts";
import {
  COMPILER_MATRIX_CONTRACT,
  MATRIX_ARM_SPECS,
  SUBJECT_MODEL_SPECS,
  computeEvidenceId,
  validateSubjectRoutePolicy,
} from "./contract.ts";
import {
  COMPILER_SCHEMA_VERSION,
  MATRIX_ARMS,
  MATRIX_SPLITS,
  SUBJECT_MODEL_SLOTS,
  type EvidenceManifestEntry,
  type EvidenceSampleSizeAudit,
  type MatrixArmId,
  type MatrixSplit,
  type MatrixTrialRecord,
  type MatrixValidationIssue,
  type ReuseCheckResult,
  type ReuseRejectionCode,
  type SubjectModelSlot,
  type ToolPolicyId,
} from "./types.ts";
import type { ModelRoutePolicy } from "../review-calibration/types.ts";

export interface ReuseTargetCellSpec {
  study_id: string;
  split: MatrixSplit;
  cohort_sha256: string;
  model_slot: SubjectModelSlot;
  pinned_model_id: string;
  route_policy: ModelRoutePolicy;
  arm_id: MatrixArmId;
  prompt_sha256: string;
  tool_policy_id: ToolPolicyId;
  tool_policy_sha256: string;
  rubric_sha256: string;
  unit_ids: readonly string[];
  budget_transfer_usd: number;
}

/**
 * Fail-closed compatibility guard for zero-duplicate evidence reuse across studies.
 * Enforces exact cohort, model, served-model, route, prompt, tool-policy, and rubric parity,
 * blocks sealed or previously unsealed confirmation cohort reuse, forbids budget transfers,
 * and verifies the immutable evidence_id digest.
 */
export function validateEvidenceReuse(
  target: ReuseTargetCellSpec,
  source: EvidenceManifestEntry,
): ReuseCheckResult {
  const reasons: Array<{ code: ReuseRejectionCode; message: string }> = [];
  const fail = (code: ReuseRejectionCode, message: string) => reasons.push({ code, message });

  if (!target || typeof target !== "object" || !source || typeof source !== "object") {
    fail("E_REUSE_SCHEMA_MISMATCH", "target and source evidence entries must be objects");
    return { compatible: false, evidence_id: null, reasons };
  }
  if (source.schema_version !== COMPILER_SCHEMA_VERSION) {
    fail("E_REUSE_SCHEMA_MISMATCH", "source schema_version must be " + COMPILER_SCHEMA_VERSION);
  }
  if (!(MATRIX_SPLITS as readonly string[]).includes(target.split) || !(MATRIX_SPLITS as readonly string[]).includes(source.split)) {
    fail("E_REUSE_SCHEMA_MISMATCH", "split must be one of: " + MATRIX_SPLITS.join(", "));
  }
  if (!(MATRIX_ARMS as readonly string[]).includes(target.arm_id) || source.arm_id !== target.arm_id) {
    fail("E_REUSE_SCHEMA_MISMATCH", "source arm_id (" + String(source.arm_id) + ") != canonical target (" + String(target.arm_id) + ")");
  }
  if (
    typeof source.settled_at_utc !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(source.settled_at_utc) ||
    !Number.isFinite(Date.parse(source.settled_at_utc))
  ) {
    fail("E_REUSE_SCHEMA_MISMATCH", "source settled_at_utc must be a valid strict ISO-8601 UTC timestamp");
  }
  if (typeof source.profile_sha256 !== "string" || !SHA256_HEX_RE.test(source.profile_sha256)) {
    fail("E_REUSE_SCHEMA_MISMATCH", "source profile_sha256 must be a valid 64-char hex sha256");
  }

  // Strict zero budget transfer rule (fail-closed if omitted or non-boolean)
  if (
    !Number.isFinite(source.budget_transfer_usd) ||
    source.budget_transfer_usd !== 0 ||
    source.draws_from_prior_study_budget !== false ||
    !Number.isFinite(target.budget_transfer_usd) ||
    target.budget_transfer_usd !== 0
  ) {
    fail(
      "E_BUDGET_TRANSFER_FORBIDDEN",
      "evidence reuse must keep study budgets 100% separate (budget_transfer_usd=0, draws_from_prior_study_budget=false)",
    );
  }

  // Sealed confirmation cohort reuse is strictly forbidden to eliminate unsealing / look-ahead bias
  if (
    target.split === "confirmation" ||
    source.split === "confirmation" ||
    source.cohort_sealed !== false ||
    source.cohort_unsealed_at_utc !== null
  ) {
    fail(
      "E_REUSE_SEALED_COHORT_FORBIDDEN",
      "sealed or previously unsealed confirmation cohorts cannot be reused across studies; confirmation must run fresh",
    );
  }

  if (source.lookahead_contamination !== false) {
    fail("E_REUSE_LOOKAHEAD_BIAS", "source evidence must explicitly certify lookahead_contamination=false");
  }
  if (source.split !== target.split) {
    fail(
      "E_REUSE_LOOKAHEAD_BIAS",
      "source split (" + source.split + ") cannot be reused in target split (" + target.split + ")",
    );
  }

  // Cohort digest parity and exclusion of previously opened suite
  if (
    typeof source.cohort_sha256 !== "string" ||
    typeof target.cohort_sha256 !== "string" ||
    !SHA256_HEX_RE.test(source.cohort_sha256) ||
    !SHA256_HEX_RE.test(target.cohort_sha256)
  ) {
    fail("E_REUSE_COHORT_MISMATCH", "cohort_sha256 must be a valid 64-char hex sha256");
  } else {
    if (
      source.cohort_sha256.toLowerCase() === PRIOR_OPENED_HELDOUT_SHA256 ||
      target.cohort_sha256.toLowerCase() === PRIOR_OPENED_HELDOUT_SHA256
    ) {
      fail("E_REUSE_COHORT_MISMATCH", "cannot reuse previously opened suite " + PRIOR_OPENED_HELDOUT_SHA256);
    }
    if (source.cohort_sha256 !== target.cohort_sha256) {
      fail(
        "E_REUSE_COHORT_MISMATCH",
        "source cohort_sha256 (" + source.cohort_sha256 + ") != target (" + target.cohort_sha256 + ")",
      );
    }
  }

  // Exact canonical pinned + served model identity and route policy
  const canonicalModel =
    typeof target.model_slot === "string" &&
    (SUBJECT_MODEL_SLOTS as readonly string[]).includes(target.model_slot) &&
    Object.hasOwn(SUBJECT_MODEL_SPECS, target.model_slot)
      ? SUBJECT_MODEL_SPECS[target.model_slot]
      : null;
  if (
    !canonicalModel ||
    target.pinned_model_id !== canonicalModel.pinned_model_id ||
    source.model_slot !== target.model_slot ||
    source.pinned_model_id !== canonicalModel.pinned_model_id ||
    source.served_model_id !== canonicalModel.pinned_model_id
  ) {
    fail(
      "E_REUSE_MODEL_MISMATCH",
      "model mismatch against canonical slot pin: source (" +
        String(source.model_slot) +
        ", pinned=" +
        String(source.pinned_model_id) +
        ", served=" +
        String(source.served_model_id) +
        ") vs target (" +
        String(target.model_slot) +
        ", pinned=" +
        String(target.pinned_model_id) +
        ")",
    );
  }

  const routeErrors = canonicalModel
    ? [
        ...validateSubjectRoutePolicy(target.model_slot, target.route_policy),
        ...(source.model_slot === target.model_slot
          ? validateSubjectRoutePolicy(source.model_slot, source.route_policy)
          : ["source model_slot disagrees with target model_slot"]),
      ]
    : ["unrecognized subject model_slot prevents route validation"];
  if (routeErrors.length > 0 || canonicalJson(source.route_policy) !== canonicalJson(target.route_policy)) {
    fail(
      "E_REUSE_ROUTE_MISMATCH",
      routeErrors.length > 0 ? routeErrors.join("; ") : "source route_policy disagrees with target route_policy",
    );
  }

  // Exact rendered prompt SHA-256
  if (
    typeof source.prompt_sha256 !== "string" ||
    typeof target.prompt_sha256 !== "string" ||
    !SHA256_HEX_RE.test(source.prompt_sha256) ||
    !SHA256_HEX_RE.test(target.prompt_sha256) ||
    source.prompt_sha256 !== target.prompt_sha256
  ) {
    fail(
      "E_REUSE_PROMPT_MISMATCH",
      "source prompt_sha256 (" + String(source.prompt_sha256) + ") != target (" + String(target.prompt_sha256) + ")",
    );
  }

  // Exact canonical tool access and budget policy SHA-256 for the arm
  const canonicalArm =
    typeof target.arm_id === "string" &&
    (MATRIX_ARMS as readonly string[]).includes(target.arm_id) &&
    Object.hasOwn(MATRIX_ARM_SPECS, target.arm_id)
      ? MATRIX_ARM_SPECS[target.arm_id]
      : null;
  if (
    !canonicalArm ||
    target.tool_policy_id !== canonicalArm.tool_policy_id ||
    target.tool_policy_sha256 !== canonicalArm.tool_policy_sha256 ||
    source.tool_policy_id !== canonicalArm.tool_policy_id ||
    typeof source.tool_policy_sha256 !== "string" ||
    !SHA256_HEX_RE.test(source.tool_policy_sha256) ||
    source.tool_policy_sha256 !== canonicalArm.tool_policy_sha256
  ) {
    fail(
      "E_REUSE_TOOL_POLICY_MISMATCH",
      "tool_policy disagrees with canonical arm policy: source (" +
        String(source.tool_policy_id) +
        ":" +
        String(source.tool_policy_sha256) +
        ") vs target (" +
        String(target.tool_policy_id) +
        ":" +
        String(target.tool_policy_sha256) +
        ")",
    );
  }

  // Frozen rubric digest parity
  if (source.rubric_sha256 !== target.rubric_sha256 || source.rubric_sha256 !== FROZEN_RUBRIC_SHA256) {
    fail("E_REUSE_RUBRIC_MISMATCH", "rubric_sha256 disagrees with frozen rubric " + FROZEN_RUBRIC_SHA256);
  }

  // Matched PR unit IDs (deduplicated, non-empty, array-guarded)
  if (!Array.isArray(source.unit_ids) || !Array.isArray(target.unit_ids)) {
    fail("E_REUSE_UNIT_COUNT_MISMATCH", "source and target unit_ids must be arrays");
  } else {
    const srcUnique = [...new Set(source.unit_ids)].sort();
    const tgtUnique = [...new Set(target.unit_ids)].sort();
    if (
      srcUnique.length === 0 ||
      srcUnique.length !== source.unit_ids.length ||
      tgtUnique.length !== target.unit_ids.length ||
      source.unit_count !== srcUnique.length ||
      srcUnique.length !== tgtUnique.length
    ) {
      fail(
        "E_REUSE_UNIT_COUNT_MISMATCH",
        "source unit_count (" + source.unit_count + ") or duplicate unit_ids do not match unique target units (" + tgtUnique.length + ")",
      );
    } else if (canonicalJson(srcUnique) !== canonicalJson(tgtUnique)) {
      fail("E_REUSE_UNIT_COUNT_MISMATCH", "source unit_ids do not cover the exact target unit set");
    }
  }

  // Immutable evidence_id cryptographic verification
  const expectedEvidenceId = computeEvidenceId({
    contract_sha256: source.contract_sha256,
    study_id: source.study_id,
    split: source.split,
    cohort_sha256: source.cohort_sha256,
    model_slot: source.model_slot,
    pinned_model_id: source.pinned_model_id,
    served_model_id: source.served_model_id,
    arm_id: source.arm_id,
    profile_sha256: source.profile_sha256,
    prompt_sha256: source.prompt_sha256,
    tool_policy_sha256: source.tool_policy_sha256,
    rubric_sha256: source.rubric_sha256,
  });
  if (
    !SHA256_HEX_RE.test(source.evidence_id) ||
    source.evidence_id !== expectedEvidenceId ||
    source.contract_sha256 !== COMPILER_MATRIX_CONTRACT.contract_sha256
  ) {
    fail(
      "E_REUSE_EVIDENCE_ID_INVALID",
      "source evidence_id failed immutable SHA-256 verification against compiler-3x5.v1 contract",
    );
  }

  return {
    compatible: reasons.length === 0,
    evidence_id: reasons.length === 0 ? source.evidence_id : null,
    reasons,
  };
}

export interface PlannedReuseCell {
  model_slot: SubjectModelSlot;
  arm_id: MatrixArmId;
  split: MatrixSplit;
  status: "REUSE_COMPATIBLE" | "RUN_FRESH";
  source_evidence_id: string | null;
  rejection_reasons: Array<{ code: ReuseRejectionCode; message: string }>;
}

/**
 * Plans zero-duplicate execution across target cells against available settled evidence manifests.
 * Each target cell is matched to at most one compatible immutable evidence_id; incompatible or
 * sealed confirmation cells always resolve to RUN_FRESH.
 */
export function planCompatibleReuse(
  targets: readonly ReuseTargetCellSpec[],
  sources: readonly EvidenceManifestEntry[],
): PlannedReuseCell[] {
  const claimedEvidenceIds = new Set<string>();
  return targets.map((target) => {
    const candidates = sources.filter(
      (s) => s.model_slot === target.model_slot && s.arm_id === target.arm_id && s.split === target.split,
    );
    const rejections: Array<{ code: ReuseRejectionCode; message: string }> = [];
    for (const src of candidates) {
      if (claimedEvidenceIds.has(src.evidence_id)) {
        rejections.push({
          code: "E_REUSE_EVIDENCE_ID_INVALID",
          message: "evidence_id " + src.evidence_id + " already claimed by another target cell",
        });
        continue;
      }
      const check = validateEvidenceReuse(target, src);
      if (check.compatible && check.evidence_id) {
        claimedEvidenceIds.add(check.evidence_id);
        return {
          model_slot: target.model_slot,
          arm_id: target.arm_id,
          split: target.split,
          status: "REUSE_COMPATIBLE",
          source_evidence_id: check.evidence_id,
          rejection_reasons: [],
        };
      }
      rejections.push(...check.reasons);
    }
    return {
      model_slot: target.model_slot,
      arm_id: target.arm_id,
      split: target.split,
      status: "RUN_FRESH",
      source_evidence_id: null,
      rejection_reasons: rejections,
    };
  });
}

/**
 * Audits one (model_slot, arm_id) cell's trial observations to guarantee reused evidence_id rows
 * NEVER inflate independent sample size (independent_n).
 */
export function auditEvidenceSampleSize(
  trials: readonly MatrixTrialRecord[],
  reportedN?: number,
): EvidenceSampleSizeAudit {
  const issues: MatrixValidationIssue[] = [];
  const freshIds = new Set<string>();
  const reusedIds = new Set<string>();
  const seenUnitKeys = new Map<string, string>();
  const duplicateEvidenceIds = new Set<string>();
  const overlappingUnitIds = new Set<string>();
  const seenReusedComposite = new Set<string>();

  const safeTrials = Array.isArray(trials) ? trials : [];
  if (!Array.isArray(trials)) {
    issues.push({
      code: "E_SCHEMA_VERSION",
      trial_id: null,
      message: "trials must be an array",
    });
  }

  for (const t of safeTrials) {
    if (!t || typeof t !== "object") {
      issues.push({
        code: "E_SCHEMA_VERSION",
        trial_id: null,
        message: "malformed null or non-object trial entry in sample-size audit",
      });
      continue;
    }
    const unitKey = String(t.model_slot) + "::" + String(t.arm_id) + "::" + String(t.unit_id);
    if (seenUnitKeys.has(unitKey)) {
      overlappingUnitIds.add(String(t.unit_id));
      issues.push({
        code: "E_SAMPLE_SIZE_INFLATION",
        trial_id: t.trial_id ?? null,
        message:
          "overlapping observation for unit " +
          String(t.unit_id) +
          " in " +
          String(t.model_slot) +
          "/" +
          String(t.arm_id) +
          " (already covered by " +
          seenUnitKeys.get(unitKey) +
          ")",
      });
    } else {
      seenUnitKeys.set(unitKey, String(t.trial_id ?? ""));
    }

    if (t.evidence_origin === "reused_compatible") {
      if (typeof t.source_evidence_id !== "string" || !SHA256_HEX_RE.test(t.source_evidence_id)) {
        issues.push({
          code: "E_REUSE_MISSING_EVIDENCE_ID",
          trial_id: t.trial_id ?? null,
          message: "reused_compatible observation lacks valid 64-char hex source_evidence_id",
        });
      } else {
        const compKey = t.source_evidence_id + "::" + String(t.unit_id);
        if (seenReusedComposite.has(compKey)) {
          duplicateEvidenceIds.add(t.source_evidence_id);
          issues.push({
            code: "E_REUSE_DUPLICATE_EVIDENCE_ID",
            trial_id: t.trial_id ?? null,
            message: "duplicate reused evidence_id " + t.source_evidence_id + " on unit " + String(t.unit_id),
          });
        } else {
          seenReusedComposite.add(compKey);
          reusedIds.add(t.source_evidence_id);
        }
      }
    } else if (t.evidence_origin === "fresh") {
      freshIds.add(String(t.trial_id ?? ""));
    } else {
      issues.push({
        code: "E_SCHEMA_VERSION",
        trial_id: t.trial_id ?? null,
        message: "unrecognized evidence_origin: " + String(t.evidence_origin),
      });
    }
  }

  const independentN = seenUnitKeys.size;
  let effectiveReportedN = safeTrials.length;
  if (reportedN !== undefined) {
    if (typeof reportedN !== "number" || !Number.isSafeInteger(reportedN) || reportedN < 0) {
      issues.push({
        code: "E_SAMPLE_SIZE_INFLATION",
        trial_id: null,
        message: "reportedN must be a finite non-negative integer, got " + String(reportedN),
      });
      effectiveReportedN = Number.isFinite(reportedN) ? reportedN : -1;
    } else {
      effectiveReportedN = reportedN;
    }
  }
  if (effectiveReportedN > independentN) {
    issues.push({
      code: "E_SAMPLE_SIZE_INFLATION",
      trial_id: null,
      message:
        "reported sample size (" +
        effectiveReportedN +
        ") exceeds unique independent_n (" +
        independentN +
        "); cost-saving reuse must never inflate independent sample size",
    });
  }

  return {
    ok: issues.length === 0,
    reported_n: effectiveReportedN,
    independent_n: independentN,
    raw_observation_rows: safeTrials.length,
    fresh_evidence_ids: [...freshIds].sort(),
    reused_evidence_ids: [...reusedIds].sort(),
    duplicate_evidence_ids: [...duplicateEvidenceIds].sort(),
    overlapping_unit_ids: [...overlappingUnitIds].sort(),
    issues,
  };
}
