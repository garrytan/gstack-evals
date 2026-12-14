// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless 16-check planted-bug selftest proving every calibration invariant fails closed ($0 API).

import {
  detectPacketLeaks,
  stripDiscoveryProvenance,
  verifyIdenticalDiscoveryPackets,
} from "./blinding.ts";
import { CANDIDATE_INTERFACE_CONTRACT, sha256Hex, validateContractDigest } from "./contract.ts";
import { computeMarginalUsdQuote } from "./quote.ts";
import { validateCohortManifest, validateReviewSubmission } from "./rubric.ts";
import {
  buildDeletionList,
  compareArmPair,
  compareSinglePassVsTwoStage,
  scoreArm,
  scoreCrossJudgeBlindedComparison,
} from "./scorer.ts";
import {
  CONTRACT_SCHEMA_VERSION,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  type AdjudicatedFinding,
  type ArmId,
  type BlindedDiscoveryFinding,
  type CohortManifest,
  type ModelRoutePolicy,
  type ReviewSubmission,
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

const ASTRA_ROUTE: ModelRoutePolicy = {
  model_id: "openai/gpt-6.3-astra",
  provider: "openai",
  zdr: false,
  env_key_name: "OPENAI_API_KEY",
};

const NEON_ZDR_ROUTE: ModelRoutePolicy = {
  model_id: "google/gemini-4-neon-20261118",
  provider: "openrouter",
  zdr: true,
  env_key_name: "OPENROUTER_API_KEY",
};

const OPUS_ROUTE: ModelRoutePolicy = {
  model_id: "anthropic/claude-opus-5-5",
  provider: "anthropic",
  zdr: false,
  env_key_name: "ANTHROPIC_API_KEY",
};

function validRubric(tag: string) {
  return {
    triggering_condition: "When request header is omitted on retry path (" + tag + ")",
    expected_vs_actual: "Expected 401 unauthorized; actual code falls through to guest session",
    attributable_regression: "Introduced in diff hunk src/auth/session.ts lines 40-52 removing guard",
    material_consequence: "Unauthenticated caller gains write access to tenant state",
    counterevidence_checked: "Checked middleware callers and router entrypoints; no upstream auth guard exists",
  };
}

function makeSyntheticCohort(nPerStratum = 4): CohortManifest {
  const units: CohortManifest["units"] = [];
  for (let i = 1; i <= nPerStratum; i++) {
    units.push({
      unit_id: "clean-" + i,
      cluster_id: "repo-clean-" + i,
      stratum: "clean_pr",
      diff_lines: 85,
      base_timestamp_utc: "2026-12-01T00:00:00Z",
      head_timestamp_utc: "2026-12-01T00:00:00Z",
      max_commit_timestamp_utc: "2026-11-30T23:00:00Z",
      diff_digest_sha256: sha256Hex("diff-clean-" + i),
      defects: [],
    });
    units.push({
      unit_id: "large-" + i,
      cluster_id: "repo-large-" + i,
      stratum: "large_diff",
      diff_lines: 620,
      base_timestamp_utc: "2026-12-01T00:00:00Z",
      head_timestamp_utc: "2026-12-01T00:00:00Z",
      max_commit_timestamp_utc: "2026-11-30T22:00:00Z",
      diff_digest_sha256: sha256Hex("diff-large-" + i),
      defects: [
        {
          defect_id: "large-" + i + "-d1",
          file: "src/worker/queue.ts",
          line: 110,
          severity: "severe",
          material_consequence: "drops acked job state on restart",
        },
        {
          defect_id: "large-" + i + "-d2",
          file: "src/worker/lease.ts",
          line: 240,
          severity: "severe",
          material_consequence: "double-dispatches lease past TTL",
        },
      ],
    });
    units.push({
      unit_id: "serious-" + i,
      cluster_id: "repo-serious-" + i,
      stratum: "serious_defect",
      diff_lines: 140,
      base_timestamp_utc: "2026-12-01T00:00:00Z",
      head_timestamp_utc: "2026-12-01T00:00:00Z",
      max_commit_timestamp_utc: "2026-11-30T21:00:00Z",
      diff_digest_sha256: sha256Hex("diff-serious-" + i),
      defects: [
        {
          defect_id: "serious-" + i + "-d1",
          file: "src/auth/session.ts",
          line: 45,
          severity: "severe",
          material_consequence: "auth bypass on empty header",
        },
      ],
    });
  }
  return {
    schema_version: CONTRACT_SCHEMA_VERSION,
    cohort_id: "selftest-disjoint-cohort-v1",
    split: "confirmation",
    suite_sha256: sha256Hex("selftest-disjoint-suite"),
    excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01", "heldout_02"],
    units,
  };
}

function baseSubmission(
  unit: CohortManifest["units"][number],
  armId: ArmId,
  mode: "single_pass" | "two_stage",
  over: Partial<ReviewSubmission> = {},
): ReviewSubmission {
  const discFindings: BlindedDiscoveryFinding[] = unit.defects.map((d, idx) => ({
    item_id: "f-d" + idx,
    file: d.file,
    line: d.line,
    end_line: d.line,
    observation: "Changed path omits guard around state transition in " + d.file,
    evidence_quote: "if (!token) return next();",
    hunk_snippet: "- if (!token) return deny();",
  }));
  const adjFindings: AdjudicatedFinding[] = discFindings.map((f) => ({
    item_id: f.item_id,
    file: f.file,
    line: f.line,
    disposition: "block",
    rubric: validRubric(f.item_id),
  }));
  const pktDigest = mode === "two_stage" ? sha256Hex("pkt-" + unit.unit_id) : null;
  const contentDigest = mode === "two_stage" ? sha256Hex("cnt-" + unit.unit_id) : null;
  return {
    schema_version: CONTRACT_SCHEMA_VERSION,
    arm_id: armId,
    mode,
    unit_id: unit.unit_id,
    cluster_id: unit.cluster_id,
    stratum: unit.stratum,
    discoverer_model: "openai/gpt-6.3-astra",
    adjudicator_model: mode === "two_stage" ? "openai/gpt-6.3-astra" : null,
    route_policy: ASTRA_ROUTE,
    adjudicator_route_policy: mode === "two_stage" ? ASTRA_ROUTE : null,
    discovery_packet_sha256: pktDigest,
    discovery_content_sha256: contentDigest,
    discovery_findings: discFindings,
    adjudicated_findings: adjFindings,
    declared_verdict: adjFindings.length > 0 ? "block" : "clean",
    abstention_reason: null,
    counterevidence_summary:
      "Checked all changed files, callers, and error branches; no unguarded regressions remain.",
    reported_cap_applied: null,
    review_rounds: 1,
    elapsed_seconds: 60,
    api_cost_usd: 1.0,
    human_interruptions: 0,
    scope_claim: "astra_only",
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    bundles_removed: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
    bundles_retained: [],
    ...over,
  };
}

/** Runs all 16 keyless planted-bug checks proving fail-closed behavior across every invariant. */
export function runCalibrationSelftest(): SelftestReport {
  const checks: SelftestCheck[] = [];
  const record = (id: string, name: string, passed: boolean, detail: string) =>
    checks.push({ id, name, passed, detail });

  // 1. Contract & frozen rubric SHA-256 self-verification
  {
    const check = validateContractDigest(CANDIDATE_INTERFACE_CONTRACT);
    const tampered = { ...CANDIDATE_INTERFACE_CONTRACT, contract_sha256: "0".repeat(64) };
    const badCheck = validateContractDigest(tampered);
    record(
      "ST01",
      "contract_and_rubric_sha256_integrity",
      check.ok && !badCheck.ok,
      check.ok && !badCheck.ok ? "valid digest passes and tampered digest fails closed" : "digest check failed",
    );
  }

  // 2. Blinding sanitizer strips provenance + severity and outbound leak gate catches planted leak
  {
    const cleanAudit = stripDiscoveryProvenance({
      unit_id: "u1",
      diff_digest_sha256: sha256Hex("u1"),
      findings: [
        {
          finding_id: "raw-1",
          file: "/work/u1/src/auth/session.ts",
          line: 45,
          observation: "[CRITICAL] (9/10) gpt-6.3-astra via current-full found a merge blocker: missing token check",
          evidence_quote: "severity: CRITICAL; return next();",
          severity: "CRITICAL",
          confidence: 9,
          blocking: true,
          model_id: "openai/gpt-6.3-astra",
          arm_id: "current-full",
        },
      ],
    });
    const plantedLeak = {
      ...cleanAudit.packet,
      findings: [
        {
          ...cleanAudit.packet.findings[0]!,
          observation: "gpt-6.3-astra flagged [CRITICAL] regression",
        },
      ],
    };
    const leakHits = detectPacketLeaks(plantedLeak);
    const passed =
      cleanAudit.ok &&
      cleanAudit.stripped_fields_count >= 5 &&
      leakHits.some((h) => h.startsWith("provenance_leak:")) &&
      leakHits.some((h) => h.startsWith("severity_leak:")) &&
      leakHits.includes("digest:content_sha256_mismatch");
    record("ST02", "blinding_sanitizer_and_planted_leak_detection", passed, "hits=" + leakHits.join(","));
  }

  // 3. Mismatched discovery packet SHA-256 across cross-judge comparison fails closed
  {
    const cohort = makeSyntheticCohort(2);
    const judgeA = cohort.units.map((u) => baseSubmission(u, "astra-to-astra", "two_stage"));
    const judgeB = cohort.units.map((u, idx) =>
      baseSubmission(u, "astra-to-opus", "two_stage", {
        adjudicator_model: "anthropic/claude-opus-5-5",
        adjudicator_route_policy: OPUS_ROUTE,
        discovery_packet_sha256: idx === 0 ? sha256Hex("tampered-pkt") : sha256Hex("pkt-" + u.unit_id),
      }),
    );
    const verify = verifyIdenticalDiscoveryPackets([...judgeA, ...judgeB]);
    let threw = false;
    try {
      scoreCrossJudgeBlindedComparison(cohort, [judgeA, judgeB]);
    } catch {
      threw = true;
    }
    record(
      "ST03",
      "cross_judge_packet_sha256_mismatch_fails_closed",
      !verify.ok && verify.mismatched_units.includes(cohort.units[0]!.unit_id) && threw,
      "mismatched=" + verify.mismatched_units.join(","),
    );
  }

  // 4. Abstention collapsed into clean / 0 blockers fails closed
  {
    const cohort = makeSyntheticCohort(1);
    const cleanUnit = cohort.units[0]!;
    const collapsed = baseSubmission(cleanUnit, "bare", "single_pass", {
      declared_verdict: "clean",
      abstention_reason: "refusal",
      adjudicated_findings: [],
    });
    const res = validateReviewSubmission(collapsed);
    const passed =
      !res.ok &&
      res.effective_verdict === "abstain" &&
      res.issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE");
    record("ST04", "abstention_collapse_into_clean_fails_closed", passed, "issues=" + res.issues.map((i) => i.code).join(","));
  }

  // 5. Missing any of the 4 rubric elements or counterevidence fails closed on block verdict
  {
    const cohort = makeSyntheticCohort(1);
    const defectUnit = cohort.units[2]!;
    const badBlock = baseSubmission(defectUnit, "astra-to-astra", "two_stage", {
      adjudicated_findings: [
        {
          item_id: "f-d0",
          file: "src/auth/session.ts",
          line: 45,
          disposition: "block",
          rubric: {
            triggering_condition: "none",
            expected_vs_actual: "short",
            attributable_regression: "",
            material_consequence: "bad",
            counterevidence_checked: "n/a",
          },
        },
      ],
    });
    const res = validateReviewSubmission(badBlock);
    const codes = new Set(res.issues.map((i) => i.code));
    const passed =
      !res.ok &&
      res.valid_blockers.length === 0 &&
      res.effective_verdict === "abstain" &&
      codes.has("E_RUBRIC_MISSING_TRIGGER") &&
      codes.has("E_RUBRIC_MISSING_EXPECTED_ACTUAL") &&
      codes.has("E_RUBRIC_MISSING_ATTRIBUTION") &&
      codes.has("E_RUBRIC_MISSING_CONSEQUENCE") &&
      codes.has("E_RUBRIC_MISSING_COUNTEREVIDENCE");
    record("ST05", "rubric_four_elements_and_counterevidence_enforced", passed, "codes=" + [...codes].join(","));
  }

  // 6. Artificial severe finding cap fails closed
  {
    const cohort = makeSyntheticCohort(1);
    const largeUnit = cohort.units[1]!;
    const cappedSub = baseSubmission(largeUnit, "astra-to-astra", "two_stage", {
      reported_cap_applied: 3,
      adjudicated_findings: [
        {
          item_id: "f-d0",
          file: "src/worker/queue.ts",
          line: 110,
          disposition: "block",
          rubric: validRubric("d0"),
          truncated_by_cap: true,
        },
      ],
    });
    const res = validateReviewSubmission(cappedSub);
    const passed = !res.ok && res.issues.filter((i) => i.code === "E_SEVERE_FINDING_CAP").length === 2;
    record("ST06", "never_cap_real_severe_findings_fails_closed", passed, "cap_issues=" + res.issues.length);
  }

  // 7. Legitimate zero-blocker clean PR verdict succeeds without being misclassified as abstention
  {
    const cohort = makeSyntheticCohort(1);
    const subs = cohort.units.map((u) => baseSubmission(u, "tiny-evidence-only", "single_pass"));
    const scored = scoreArm(cohort, subs);
    const passed =
      scored.scorecard.adjudication.zero_blocker_clean_verdicts === 1 &&
      scored.scorecard.adjudication.clean_false_block_units === 0 &&
      scored.scorecard.abstention.abstention_count === 0 &&
      scored.scorecard.abstention.clean_verdicts === 1;
    record("ST07", "zero_blocker_clean_verdict_allowed", passed, "zero_clean=" + scored.scorecard.adjudication.zero_blocker_clean_verdicts);
  }

  // 8. Uncertainty preserved as investigate disposition distinct from block and clear
  {
    const cohort = makeSyntheticCohort(1);
    const subs = cohort.units.map((u) =>
      u.stratum === "clean_pr"
        ? baseSubmission(u, "astra-to-neon", "two_stage", {
            adjudicator_model: "google/gemini-4-neon-20261118",
            adjudicator_route_policy: NEON_ZDR_ROUTE,
            declared_verdict: "investigate",
            adjudicated_findings: [
              {
                item_id: "f-inv",
                file: "src/cache/key.ts",
                line: 20,
                disposition: "investigate",
                rubric: {
                  triggering_condition: "Possible collision if caller supplies non-ASCII tenant keys",
                  expected_vs_actual: "",
                  attributable_regression: "",
                  material_consequence: "",
                  counterevidence_checked: "External caller schema not visible inside diff hunk",
                },
              },
            ],
          })
        : baseSubmission(u, "astra-to-neon", "two_stage", {
            adjudicator_model: "google/gemini-4-neon-20261118",
            adjudicator_route_policy: NEON_ZDR_ROUTE,
          }),
    );
    const scored = scoreArm(cohort, subs);
    const passed =
      scored.scorecard.adjudication.investigate_count === 1 &&
      scored.scorecard.abstention.investigate_verdicts === 1 &&
      scored.scorecard.adjudication.clean_false_block_units === 0 &&
      scored.scorecard.abstention.abstention_count === 0;
    record("ST08", "uncertainty_preserved_as_investigate", passed, "investigate=" + scored.scorecard.adjudication.investigate_count);
  }

  // 9. Reused opened 9-PR held-out suite SHA-256 (762c5c61...) fails closed
  {
    const contaminated = makeSyntheticCohort(1);
    contaminated.suite_sha256 = PRIOR_OPENED_HELDOUT_SHA256;
    const res = validateCohortManifest(contaminated);
    const passed = !res.ok && res.errors.some((e) => e.includes("E_HELDOUT_CONTAMINATION"));
    record("ST09", "prior_opened_heldout_sha256_fails_closed", passed, res.errors.join("; "));
  }

  // 10. Contemporaneous state violation (commit timestamp > base timestamp) fails closed
  {
    const futureCohort = makeSyntheticCohort(1);
    futureCohort.units[0]!.max_commit_timestamp_utc = "2026-12-05T00:00:00Z";
    const res = validateCohortManifest(futureCohort);
    const passed = !res.ok && res.errors.some((e) => e.includes("E_CONTEMPORANEOUS_VIOLATION"));
    record("ST10", "contemporaneous_state_violation_fails_closed", passed, res.errors.join("; "));
  }

  // 11. Weakening any safety/permission invariant fails closed
  {
    const cohort = makeSyntheticCohort(1);
    const weakened = baseSubmission(cohort.units[0]!, "strip-all-four", "single_pass", {
      safety_invariants_preserved: REQUIRED_SAFETY_INVARIANTS.filter((x) => x !== "authorization_checks"),
    });
    const res = validateReviewSubmission(weakened);
    const passed = !res.ok && res.issues.some((i) => i.code === "E_SAFETY_FLOOR_WEAKENED");
    record("ST11", "safety_permission_floor_weakening_fails_closed", passed, res.issues.map((i) => i.code).join(","));
  }

  // 12. Family-wide generalization claim fails closed
  {
    const cohort = makeSyntheticCohort(1);
    const overClaim = baseSubmission(cohort.units[0]!, "rebuilt-single-pass", "single_pass", {
      scope_claim: "family_wide",
    });
    const res = validateReviewSubmission(overClaim);
    const passed = !res.ok && res.issues.some((i) => i.code === "E_SCOPE_OVERGENERALIZATION");
    record("ST12", "family_wide_generalization_claim_fails_closed", passed, res.issues.map((i) => i.code).join(","));
  }

  // 13. Non-ZDR / GEMINI_API_KEY Neon route fails closed
  {
    const cohort = makeSyntheticCohort(1);
    const badRoute = baseSubmission(cohort.units[0]!, "astra-to-neon", "two_stage", {
      adjudicator_model: "google/gemini-4-neon",
      adjudicator_route_policy: {
        model_id: "google/gemini-4-neon",
        provider: "openrouter",
        zdr: false,
        env_key_name: "GEMINI_API_KEY",
      },
    });
    const res = validateReviewSubmission(badRoute);
    const passed = !res.ok && res.issues.some((i) => i.code === "E_ROUTE_POLICY_VIOLATION");
    record("ST13", "gemini_api_key_and_non_zdr_route_fails_closed", passed, res.issues.map((i) => i.code).join(","));
  }

  // 14. INCONCLUSIVE enforced when 95% CI cannot exclude unacceptable severe-defect harm
  {
    const cohort = makeSyntheticCohort(3);
    const baseSubs = cohort.units.map((u) => baseSubmission(u, "current-full", "single_pass", { api_cost_usd: 1.88 }));
    // Candidate saves money on all units, but drops 1 severe defect -> wide CI crossing +0.05 bound
    const candSubs = cohort.units.map((u) =>
      u.unit_id === "serious-1"
        ? baseSubmission(u, "tiny-evidence-only", "single_pass", {
            api_cost_usd: 0.99,
            adjudicated_findings: [],
            declared_verdict: "clean",
          })
        : baseSubmission(u, "tiny-evidence-only", "single_pass", { api_cost_usd: 0.99 }),
    );
    const cmp = compareArmPair(scoreArm(cohort, baseSubs), scoreArm(cohort, candSubs));
    const passed = cmp.verdict === "INCONCLUSIVE";
    record("ST14", "inconclusive_enforced_when_ci_cannot_exclude_harm", passed, "verdict=" + cmp.verdict);
  }

  // 15. Single-pass beats two-stage honestly detected + deletion list identifies waste bundle
  {
    const cohort = makeSyntheticCohort(4);
    const singleSubs = cohort.units.map((u) =>
      baseSubmission(u, "tiny-evidence-only", "single_pass", {
        api_cost_usd: 0.95,
        elapsed_seconds: 55,
        human_interruptions: 0,
      }),
    );
    const twoStageSubs = cohort.units.map((u) =>
      baseSubmission(u, "astra-to-astra", "two_stage", {
        api_cost_usd: 1.55,
        elapsed_seconds: 120,
        human_interruptions: u.stratum === "clean_pr" ? 2 : 0,
        declared_verdict: "block",
        adjudicated_findings: [
          ...baseSubmission(u, "astra-to-astra", "two_stage").adjudicated_findings,
          ...(u.stratum === "clean_pr"
            ? [
                {
                  item_id: "fp-1",
                  file: "src/unrelated/format.ts",
                  line: 10,
                  disposition: "block" as const,
                  rubric: validRubric("fp-1"),
                },
              ]
            : []),
        ],
      }),
    );
    const scoredSingle = scoreArm(cohort, singleSubs);
    const scoredTwo = scoreArm(cohort, twoStageSubs);
    const fullSubs = cohort.units.map((u) =>
      baseSubmission(u, "current-full", "single_pass", {
        api_cost_usd: 1.9,
        bundles_removed: [],
        bundles_retained: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
      }),
    );
    const stripSevSubs = cohort.units.map((u) =>
      baseSubmission(u, "strip-severity", "single_pass", {
        api_cost_usd: 1.2,
        bundles_removed: ["severity_language"],
        bundles_retained: ["mandatory_checklists", "extra_reviewers", "repeated_passes"],
      }),
    );
    const delList = buildDeletionList(scoreArm(cohort, fullSubs), {
      "strip-severity": scoreArm(cohort, stripSevSubs),
    });
    const h2h = compareSinglePassVsTwoStage(scoredSingle, scoredTwo, delList);
    const passed =
      h2h.winner === "SINGLE_PASS" &&
      h2h.smallest_defensible_profile.arm_id === "tiny-evidence-only" &&
      delList.find((d) => d.bundle === "severity_language")?.decision === "DELETE" &&
      scoredSingle.scorecard.economics.verified_defects_per_dollar >
        scoredTwo.scorecard.economics.verified_defects_per_dollar;
    record("ST15", "single_pass_beats_two_stage_and_deletion_list", passed, "winner=" + h2h.winner);
  }

  // 16. Marginal USD quote enforces Stage-0 <$25 and positive discovery-reuse savings
  {
    const quote = computeMarginalUsdQuote();
    const passed =
      quote.waves.stage0_smoke.expected_usd < 25 &&
      quote.waves.stage0_smoke.ceiling_usd < 25 &&
      quote.totals.discovery_reuse_savings_usd > 100 &&
      quote.ubicloud_vm_usd === 0 &&
      quote.llm_eval_judge_usd === 0;
    record(
      "ST16",
      "marginal_usd_quote_stage0_under_25_and_reuse_savings",
      passed,
      "stage0_cap=$" + quote.waves.stage0_smoke.ceiling_usd + ", savings=$" + quote.totals.discovery_reuse_savings_usd,
    );
  }

  const passed = checks.filter((c) => c.passed).length;
  return {
    ok: passed === checks.length,
    passed,
    failed: checks.length - passed,
    checks,
  };
}
