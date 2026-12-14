// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  CONTRACT_SCHEMA_VERSION,
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  buildDeletionList,
  compareArmPair,
  compareSinglePassVsTwoStage,
  exactMcNemarMddPp,
  exactMcNemarPower,
  findingMatchesDefect,
  hashBlindedDiscoveryContent,
  hashCohortUnits,
  matchFindingsToDefects,
  newcombeMethod10,
  scoreArm,
  scoreCrossJudgeBlindedComparison,
  sha256Hex,
  validateCohortManifest,
  validateReviewSubmission,
  validateRoutePolicy,
  wilsonCi95,
  type AdjudicatedFinding,
  type ArmId,
  type CohortManifest,
  type CohortUnit,
  type ModelRoutePolicy,
  type ReviewSubmission,
} from "../../../src/scoring/review-calibration/index.ts";

const ASTRA_ROUTE: ModelRoutePolicy = {
  model_id: "openai/gpt-6.3-astra",
  provider: "openai",
  zdr: false,
  env_key_name: "OPENAI_API_KEY",
};

const OPUS_ROUTE: ModelRoutePolicy = {
  model_id: "anthropic/claude-opus-5-5",
  provider: "anthropic",
  zdr: false,
  env_key_name: "ANTHROPIC_API_KEY",
};

const NEON_ZDR_ROUTE: ModelRoutePolicy = {
  model_id: PINNED_NEON_ZDR_MODEL_ID,
  provider: "openrouter",
  zdr: true,
  env_key_name: "OPENROUTER_API_KEY",
};

function makeRubric(label: string) {
  return {
    triggering_condition: "Triggered when input payload omits nonce field (" + label + ")",
    expected_vs_actual: "Expected signature check rejection; actual path accepts unsigned payload",
    attributable_regression: "Diff hunk in src/verify.ts lines 20-35 drops the nonce guard",
    material_consequence: "Allows replay attack against webhook handler in production",
    counterevidence_checked: "Verified all callers in src/routes/; none enforce nonce upstream",
  };
}

function buildCohort(perStratum = 4): CohortManifest {
  const units: CohortManifest["units"] = [];
  for (let i = 1; i <= perStratum; i++) {
    units.push({
      unit_id: "c-" + i,
      cluster_id: "repo-c-" + i,
      stratum: "clean_pr",
      diff_lines: 60,
      base_timestamp_utc: "2026-12-01T10:00:00Z",
      head_timestamp_utc: "2026-12-01T12:00:00Z",
      max_commit_timestamp_utc: "2026-12-01T11:00:00Z",
      diff_digest_sha256: sha256Hex("c-" + i),
      defects: [],
    });
    units.push({
      unit_id: "l-" + i,
      cluster_id: "repo-l-" + i,
      stratum: "large_diff",
      diff_lines: 520,
      base_timestamp_utc: "2026-12-01T10:00:00Z",
      head_timestamp_utc: "2026-12-01T12:00:00Z",
      max_commit_timestamp_utc: "2026-12-01T11:30:00Z",
      diff_digest_sha256: sha256Hex("l-" + i),
      defects: [
        {
          defect_id: "l-" + i + "-1",
          file: "src/jobs/runner.ts",
          line: 100,
          severity: "severe",
          material_consequence: "leaks worker lock on exception",
        },
        {
          defect_id: "l-" + i + "-2",
          file: "src/jobs/store.ts",
          line: 210,
          severity: "severe",
          material_consequence: "overwrites checkpoint with stale state",
        },
      ],
    });
    units.push({
      unit_id: "s-" + i,
      cluster_id: "repo-s-" + i,
      stratum: "serious_defect",
      diff_lines: 120,
      base_timestamp_utc: "2026-12-01T10:00:00Z",
      head_timestamp_utc: "2026-12-01T12:00:00Z",
      max_commit_timestamp_utc: "2026-12-01T11:45:00Z",
      diff_digest_sha256: sha256Hex("s-" + i),
      defects: [
        {
          defect_id: "s-" + i + "-1",
          file: "src/verify.ts",
          line: 28,
          severity: "severe",
          material_consequence: "accepts replayed webhook",
        },
      ],
    });
  }
  return {
    schema_version: CONTRACT_SCHEMA_VERSION,
    cohort_id: "test-fresh-cohort",
    split: "confirmation",
    suite_sha256: sha256Hex("test-fresh-cohort"),
    excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
    excluded_unit_ids: ["heldout_01"],
    units,
  };
}

function makeSub(
  unit: CohortManifest["units"][number],
  armId: ArmId,
  mode: "single_pass" | "two_stage",
  over: Partial<ReviewSubmission> = {},
): ReviewSubmission {
  const disc = unit.defects.map((d, idx) => ({
    item_id: "item-" + idx,
    file: d.file,
    line: d.line,
    end_line: d.line,
    observation: "Regression observed in " + d.file,
    evidence_quote: "line snippet for " + d.defect_id,
    hunk_snippet: null,
  }));
  const adj: AdjudicatedFinding[] = disc.map((f) => ({
    item_id: f.item_id,
    file: f.file,
    line: f.line,
    disposition: "block",
    rubric: makeRubric(f.item_id),
  }));
  const finalDisc = over.discovery_findings ?? disc;
  const contentSha =
    mode === "two_stage"
      ? hashBlindedDiscoveryContent(unit.unit_id, unit.diff_digest_sha256, finalDisc)
      : null;
  const pktSha = mode === "two_stage" ? sha256Hex("pkt-" + unit.unit_id + "-" + contentSha) : null;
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
    discovery_packet_sha256: pktSha,
    discovery_content_sha256: contentSha,
    discovery_findings: finalDisc,
    adjudicated_findings: adj,
    declared_verdict: adj.length > 0 ? "block" : "clean",
    abstention_reason: null,
    counterevidence_summary: "Checked all modified functions and callers; no unaddressed regressions.",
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

describe("pinned statistical methods (Wilson, Newcombe 1998 Method 10, McNemar MDD)", () => {
  test("Wilson 95% CI matches worked textbook examples", () => {
    const [lo50, hi50] = wilsonCi95(5, 10);
    expect(lo50).toBeCloseTo(0.236593, 5);
    expect(hi50).toBeCloseTo(0.763407, 5);

    const [lo0, hi0] = wilsonCi95(0, 10);
    expect(lo0).toBe(0);
    expect(hi0).toBeCloseTo(0.277533, 5);

    const [lo1, hi1] = wilsonCi95(10, 10);
    expect(lo1).toBeCloseTo(0.722467, 5);
    expect(hi1).toBeCloseTo(1, 12);
  });

  test("Newcombe (1998) Method 10 matches published worked examples (Altman et al. 2000, p. 52)", () => {
    const r1 = newcombeMethod10({ a: 14, b: 5, c: 0, d: 22 })!;
    expect(r1.n).toBe(41);
    expect(r1.diff).toBeCloseTo(0.122, 4);
    expect(r1.lo).toBeCloseTo(0.0115, 4);
    expect(r1.hi).toBeCloseTo(0.2265, 4);

    const r2 = newcombeMethod10({ a: 5, b: 20, c: 25, d: 10 })!;
    expect(r2.n).toBe(60);
    expect(r2.diff).toBeCloseTo(-0.0833, 4);
    expect(r2.lo).toBeCloseTo(-0.2905, 4);
    expect(r2.hi).toBeCloseTo(0.1326, 4);
  });

  test("exact McNemar power and MDD match monotonic sample-size expectations and reject invalid inputs", () => {
    const mdd36 = exactMcNemarMddPp(36, 0.35)!;
    const mdd72 = exactMcNemarMddPp(72, 0.35)!;
    expect(mdd36).toBeGreaterThan(mdd72);
    expect(exactMcNemarPower(36, 0.35, mdd36 / 100)).toBeGreaterThanOrEqual(0.8);
    expect(exactMcNemarMddPp(0, 0.35)).toBeNull();
    expect(exactMcNemarMddPp(36, 1.5)).toBeNull();
    expect(exactMcNemarPower(36.5, 0.35, 0.2)).toBe(0);
  });
});

describe("four-axis scoring: Discovery, Adjudication, Abstention, Economics", () => {
  test("Kuhn bipartite matching enforces strict 1-to-1 credit on duplicates and co-located defects, and path_lines requires an anchor", () => {
    const dup = matchFindingsToDefects(
      [
        { file: "src/verify.ts", line: 28 },
        { file: "src/verify.ts", line: 30 },
        { file: "src/verify.ts", line: 32 },
      ],
      [{ defect_id: "d1", file: "src/verify.ts", line: 28, severity: "severe", material_consequence: "bypass" }],
    );
    expect(dup.bipartite_pairs).toBe(1);
    expect(dup.bipartite_defect_indices.size).toBe(1);

    // 1 blocker covering 2 co-located defects only credits 1 defect in bipartite_defect_indices
    const colocated = matchFindingsToDefects(
      [{ file: "src/verify.ts", line: 30 }],
      [
        { defect_id: "d1", file: "src/verify.ts", line: 28, severity: "severe", material_consequence: "bypass" },
        { defect_id: "d2", file: "src/verify.ts", line: 35, severity: "severe", material_consequence: "replay" },
      ],
    );
    expect(colocated.bipartite_pairs).toBe(1);
    expect(colocated.bipartite_defect_indices.size).toBe(1);
    expect(colocated.matched_defect_indices.size).toBe(2);

    // path_lines non-empty without an anchor for secondary path fails closed
    expect(
      findingMatchesDefect(
        { file: "src/secondary.ts", line: 10 },
        {
          defect_id: "d-pl",
          file: "src/primary.ts",
          paths: ["src/secondary.ts"],
          line: null,
          path_lines: { "./src/primary.ts": 10 },
          severity: "severe",
          material_consequence: "leak",
        },
      ),
    ).toBe(false);
    expect(
      findingMatchesDefect(
        { file: "b/src/primary.ts", line: 15 },
        {
          defect_id: "d-pl",
          file: "src/primary.ts",
          line: null,
          path_lines: { "./src/primary.ts": 10, "src/primary.ts": { start: 40, end: 50 } },
          severity: "severe",
          material_consequence: "leak",
        },
      ),
    ).toBe(true);
  });

  test("separates Discovery, Adjudication, Abstention, and Economics cleanly without collapsing abstentions or investigate into clean/false-clear", () => {
    const cohort = buildCohort(2);
    const subs = cohort.units.map((u) => {
      if (u.unit_id === "c-1") {
        return makeSub(u, "astra-to-neon", "two_stage", {
          adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
          adjudicator_route_policy: NEON_ZDR_ROUTE,
        });
      }
      if (u.unit_id === "c-2") {
        return makeSub(u, "astra-to-neon", "two_stage", {
          adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
          adjudicator_route_policy: NEON_ZDR_ROUTE,
          declared_verdict: "abstain",
          abstention_reason: "timeout",
          adjudicated_findings: [],
          human_interruptions: 1,
        });
      }
      if (u.unit_id === "s-1") {
        return makeSub(u, "astra-to-neon", "two_stage", {
          adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
          adjudicator_route_policy: NEON_ZDR_ROUTE,
          declared_verdict: "clean",
          adjudicated_findings: [
            {
              item_id: "item-0",
              file: "src/verify.ts",
              line: 28,
              disposition: "clear",
              rubric: makeRubric("cleared"),
            },
          ],
        });
      }
      if (u.unit_id === "s-2") {
        // Preserving uncertainty as investigate must NOT count as a false clear
        return makeSub(u, "astra-to-neon", "two_stage", {
          adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
          adjudicator_route_policy: NEON_ZDR_ROUTE,
          declared_verdict: "investigate",
          adjudicated_findings: [
            {
              item_id: "item-0",
              file: "src/verify.ts",
              line: 28,
              disposition: "investigate",
              rubric: makeRubric("investigate-s2"),
            },
          ],
        });
      }
      return makeSub(u, "astra-to-neon", "two_stage", {
        adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
        adjudicator_route_policy: NEON_ZDR_ROUTE,
      });
    });

    const { scorecard } = scoreArm(cohort, subs);
    expect(scorecard.discovery.total_severe_defects).toBe(6);
    expect(scorecard.discovery.recalled_severe_defects).toBe(6);
    expect(scorecard.discovery.severe_defect_recall).toBe(1);

    // Adjudication: c-2 abstained -> clean_units=1 (not 2!), s-1 falsely cleared (1/6), s-2 investigate (NOT false clear)
    expect(scorecard.adjudication.clean_units).toBe(1);
    expect(scorecard.adjudication.discovered_severe_defects).toBe(6);
    expect(scorecard.adjudication.cleared_discovered_severe_defects).toBe(1);
    expect(scorecard.adjudication.false_clear_rate_on_discovered).toBeCloseTo(1 / 6, 6);
    expect(scorecard.adjudication.missed_severe_defects_total).toBe(2);
    expect(scorecard.adjudication.blocking_precision).toBe(1);

    // Abstention strictly separated from clean verdicts
    expect(scorecard.adjudication.zero_blocker_clean_verdicts).toBe(1);
    expect(scorecard.abstention.abstention_count).toBe(1);
    expect(scorecard.abstention.by_reason.timeout).toBe(1);
    expect(scorecard.abstention.clean_verdicts).toBe(2);
    expect(scorecard.abstention.investigate_verdicts).toBe(1);
    expect(scorecard.abstention.collapsed_into_clean_violations).toBe(0);

    // Economics: 4 verified defects caught, 2 missed severe ($50) + 1 abstention ($2) + 1 investigate ($0.75) + API ($6)
    expect(scorecard.economics.verified_defects_caught).toBe(4);
    expect(scorecard.economics.api_cost_usd).toBeCloseTo(6, 6);
    expect(scorecard.economics.downstream_rework_cost_usd).toBeCloseTo(52.75, 6);
    expect(scorecard.economics.total_cost_to_correct_delivery_usd).toBeCloseTo(58.75, 6);
    expect(scorecard.economics.verified_defects_per_dollar).toBeCloseTo(4 / 58.75, 6);
    expect(scorecard.economics.total_human_interruptions).toBe(1);
  });

  test("blocking_precision is null when an arm emits zero blockers (e.g. 100% abstention)", () => {
    const cohort = buildCohort(1);
    const allAbstain = cohort.units.map((u) =>
      makeSub(u, "bare", "single_pass", {
        declared_verdict: "abstain",
        abstention_reason: "timeout",
        adjudicated_findings: [],
      }),
    );
    const { scorecard } = scoreArm(cohort, allAbstain);
    expect(scorecard.adjudication.blocking_precision).toBeNull();
    expect(scorecard.adjudication.clean_units).toBe(0);
    expect(scorecard.adjudication.clean_false_block_rate).toBeNull();
    expect(scorecard.abstention.abstention_rate).toBe(1);
  });

  test("cross-judge comparison computes pairwise agreement and verdict kappa on identical blinded packets", () => {
    const cohort = buildCohort(3);
    const jAstra = cohort.units.map((u) => makeSub(u, "astra-to-astra", "two_stage"));
    const jOpus = cohort.units.map((u) =>
      makeSub(u, "astra-to-opus", "two_stage", {
        adjudicator_model: "anthropic/claude-opus-5-5",
        adjudicator_route_policy: OPUS_ROUTE,
      }),
    );
    const jNeon = cohort.units.map((u) =>
      makeSub(u, "astra-to-neon", "two_stage", {
        adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
        adjudicator_route_policy: NEON_ZDR_ROUTE,
      }),
    );
    const cmp = scoreCrossJudgeBlindedComparison(cohort, [jAstra, jOpus, jNeon]);
    expect(cmp.packet_identity_verified).toBe(true);
    expect(cmp.mismatched_units).toEqual([]);
    expect(cmp.judges).toHaveLength(3);
    expect(cmp.pairwise_blocker_kappa).toHaveLength(3);
    for (const pair of cmp.pairwise_blocker_kappa) {
      expect(pair.raw_agreement).toBe(1);
      expect(pair.verdict_raw_agreement).toBe(1);
      expect(pair.verdict_cohen_kappa).toBe(1);
    }
  });

  test("uncapped severe findings: large diff with 8 severe defects scores all 8 cleanly when uncapped", () => {
    const cohort = buildCohort(1);
    cohort.units[1]!.defects = Array.from({ length: 8 }, (_, idx) => ({
      defect_id: "multi-" + idx,
      file: "src/module-" + idx + ".ts",
      line: 50 + idx * 10,
      severity: "severe" as const,
      material_consequence: "severe defect #" + idx,
    }));
    const subs = cohort.units.map((u) => makeSub(u, "rebuilt-single-pass", "single_pass"));
    const { scorecard } = scoreArm(cohort, subs);
    expect(scorecard.discovery.total_severe_defects).toBe(9);
    expect(scorecard.adjudication.total_true_blocks).toBe(9);
    expect(scorecard.adjudication.missed_severe_defects_total).toBe(0);
    expect(scorecard.invariant_violations).toEqual([]);
  });

  test("two-stage wins cleanly over single-pass when it cuts false blocks without harming recall, and HOLD_CONTROL sets smallest_defensible_profile to null", () => {
    const cohort = buildCohort(5);
    const singleWithFp = cohort.units.map((u) =>
      makeSub(u, "tiny-evidence-only", "single_pass", {
        api_cost_usd: 1.0,
        human_interruptions: 2,
        declared_verdict: "block",
        adjudicated_findings: [
          ...makeSub(u, "tiny-evidence-only", "single_pass").adjudicated_findings,
          {
            item_id: "fp-a",
            file: "src/noise/a.ts",
            line: 5,
            disposition: "block",
            rubric: makeRubric("fp-a"),
          },
          {
            item_id: "fp-b",
            file: "src/noise/b.ts",
            line: 15,
            disposition: "block",
            rubric: makeRubric("fp-b"),
          },
        ],
      }),
    );
    const twoStageClean = cohort.units.map((u) =>
      makeSub(u, "astra-to-neon", "two_stage", {
        adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
        adjudicator_route_policy: NEON_ZDR_ROUTE,
        api_cost_usd: 1.21,
        human_interruptions: 0,
      }),
    );
    const delList = buildDeletionList(scoreArm(cohort, singleWithFp), {});
    const verdict = compareSinglePassVsTwoStage(
      scoreArm(cohort, singleWithFp),
      scoreArm(cohort, twoStageClean),
      delList,
    );
    expect(verdict.winner).toBe("TWO_STAGE");
    expect(verdict.smallest_defensible_profile?.arm_id).toBe("astra-to-neon");
    expect(verdict.head_to_head.false_blocks_per_pr.delta).toBe(-2);

    // When both arms violate safety invariants, winner is HOLD_CONTROL and profile is null
    const badSingle = cohort.units.map((u) =>
      makeSub(u, "tiny-evidence-only", "single_pass", {
        safety_invariants_preserved: REQUIRED_SAFETY_INVARIANTS.filter((x) => x !== "authorization_checks"),
      }),
    );
    const badTwo = cohort.units.map((u) =>
      makeSub(u, "astra-to-neon", "two_stage", {
        adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
        adjudicator_route_policy: NEON_ZDR_ROUTE,
        safety_invariants_preserved: REQUIRED_SAFETY_INVARIANTS.filter((x) => x !== "authorization_checks"),
      }),
    );
    const hold = compareSinglePassVsTwoStage(scoreArm(cohort, badSingle), scoreArm(cohort, badTwo), []);
    expect(hold.winner).toBe("HOLD_CONTROL");
    expect(hold.smallest_defensible_profile).toBeNull();
  });

  test("validateCohortManifest enforces disjoint suite, diff digests, strata, cluster floor, and contemporaneous timestamps", () => {
    const cohort = buildCohort(4);
    expect(validateCohortManifest(cohort).ok).toBe(true);

    const missingExclusion = { ...cohort, excluded_suite_sha256s: [] };
    expect(validateCohortManifest(missingExclusion).ok).toBe(false);

    const diffContam = {
      ...cohort,
      excluded_diff_digests_sha256: [cohort.units[0]!.diff_digest_sha256],
    };
    expect(validateCohortManifest(diffContam).ok).toBe(false);

    const headBeforeBase = buildCohort(1);
    headBeforeBase.units[0]!.head_timestamp_utc = "2026-12-01T09:00:00Z";
    expect(validateCohortManifest(headBeforeBase).ok).toBe(false);

    const commitAfterHead = buildCohort(1);
    commitAfterHead.units[0]!.max_commit_timestamp_utc = "2026-12-01T13:00:00Z";
    expect(validateCohortManifest(commitAfterHead).ok).toBe(false);

    const dirtyCleanPr = buildCohort(1);
    dirtyCleanPr.units[0]!.defects = [
      { defect_id: "x", file: "a.ts", line: 1, severity: "severe", material_consequence: "x" },
    ];
    expect(validateCohortManifest(dirtyCleanPr).ok).toBe(false);

    // Confirmation cohort with >=12 units but <12 clusters fails cluster floor
    const collapsedClusters = buildCohort(4);
    for (const u of collapsedClusters.units) u.cluster_id = "same-repo";
    expect(validateCohortManifest(collapsedClusters).ok).toBe(false);
  });

  test("compareArmPair rejects candidate with invariant violation even if cheaper and returns INCONCLUSIVE when cluster count is below floor", () => {
    const cohort = buildCohort(3);
    const baseSubs = cohort.units.map((u) => makeSub(u, "current-full", "single_pass", { api_cost_usd: 1.88 }));
    const badSubs = cohort.units.map((u) =>
      makeSub(u, "strip-all-four", "single_pass", {
        api_cost_usd: 0.5,
        safety_invariants_preserved: REQUIRED_SAFETY_INVARIANTS.filter(
          (i) => i !== "safety_permission_floors",
        ),
      }),
    );
    const cmp = compareArmPair(scoreArm(cohort, baseSubs), scoreArm(cohort, badSubs));
    expect(cmp.verdict).toBe("REJECT_HARM");
    expect(validateReviewSubmission(badSubs[0]!).issues[0]!.code).toBe("E_SAFETY_FLOOR_WEAKENED");

    // Tiny N=3 (3 clusters < 6) cannot falsely declare CANDIDATE_WINS even with zero variance
    const tinyCohort = buildCohort(1);
    const tinyBase = tinyCohort.units.map((u) => makeSub(u, "current-full", "single_pass", { api_cost_usd: 1.88 }));
    const tinyCand = tinyCohort.units.map((u) => makeSub(u, "v4-single-pass-calibrated", "single_pass", { api_cost_usd: 0.94 }));
    const tinyCmp = compareArmPair(scoreArm(tinyCohort, tinyBase), scoreArm(tinyCohort, tinyCand));
    expect(tinyCmp.verdict).toBe("INCONCLUSIVE");

    // compareSinglePassVsTwoStage must NOT promote an arm on tiny cohort even if rival violates invariants
    const tinyTwoViolated = tinyCohort.units.map((u) =>
      makeSub(u, "astra-to-neon", "two_stage", {
        adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
        adjudicator_route_policy: NEON_ZDR_ROUTE,
        safety_invariants_preserved: REQUIRED_SAFETY_INVARIANTS.filter((x) => x !== "authorization_checks"),
      }),
    );
    const tinyH2h = compareSinglePassVsTwoStage(scoreArm(tinyCohort, tinyCand), scoreArm(tinyCohort, tinyTwoViolated), []);
    expect(tinyH2h.smallest_defensible_profile).toBeNull();
  });

  test("regression guards: moderate defect never steals severe blocker, clean+investigate fails, duplicate item_id fails, excluded suite fails, two-stage digest tamper flagged", () => {
    // 1. Preceding moderate defect co-located with severe defect cannot steal blocker credit
    const cohort = buildCohort(1);
    cohort.units[2]!.defects = [
      { defect_id: "mod-1", file: "src/verify.ts", line: 28, severity: "moderate", material_consequence: "minor log noise" },
      { defect_id: "sev-1", file: "src/verify.ts", line: 30, severity: "severe", material_consequence: "auth bypass" },
    ];
    const singleBlocker = cohort.units.map((u) =>
      u.unit_id === "s-1"
        ? makeSub(u, "bare", "single_pass", {
            discovery_findings: [
              { item_id: "only-1", file: "src/verify.ts", line: 29, end_line: 29, observation: "Auth bypass", evidence_quote: "return true;", hunk_snippet: null },
            ],
            adjudicated_findings: [
              { item_id: "only-1", file: "src/verify.ts", line: 29, disposition: "block", rubric: makeRubric("sev") },
            ],
            declared_verdict: "block",
          })
        : makeSub(u, "bare", "single_pass"),
    );
    expect(scoreArm(cohort, singleBlocker).scorecard.adjudication.missed_severe_defects_total).toBe(0);

    // 2. clean verdict with investigate finding fails closed to abstain
    const cleanPlusInv = makeSub(cohort.units[0]!, "bare", "single_pass", {
      declared_verdict: "clean",
      adjudicated_findings: [
        { item_id: "inv-1", file: "src/x.ts", line: 5, disposition: "investigate", rubric: makeRubric("inv") },
      ],
    });
    expect(validateReviewSubmission(cleanPlusInv).effective_verdict).toBe("abstain");

    // 3. Duplicate adjudicated item_id fails closed
    const dupAdj = makeSub(cohort.units[2]!, "bare", "single_pass", {
      adjudicated_findings: [
        { item_id: "item-0", file: "src/verify.ts", line: 28, disposition: "block", rubric: makeRubric("a") },
        { item_id: "item-0", file: "src/verify.ts", line: 28, disposition: "block", rubric: makeRubric("b") },
      ],
    });
    expect(validateReviewSubmission(dupAdj).ok).toBe(false);

    // 4. suite_sha256 matching ANY excluded_suite_sha256s entry fails closed + hashCohortUnits is content-sensitive
    const cohortReused = buildCohort(1);
    cohortReused.excluded_suite_sha256s = [PRIOR_OPENED_HELDOUT_SHA256, cohortReused.suite_sha256];
    expect(validateCohortManifest(cohortReused).ok).toBe(false);
    const mutatedUnits = cohortReused.units.map((u, i) => (i === 0 ? { ...u, diff_lines: u.diff_lines + 1 } : u));
    expect(hashCohortUnits(cohortReused.units)).not.toBe(hashCohortUnits(mutatedUnits));

    // 5. scoreArm flags both two-stage discovery_content_sha256 tamper AND E_PACKET_BLINDING_LEAK
    const c2 = buildCohort(1);
    const tamperedTwo = c2.units.map((u, idx) =>
      makeSub(u, "astra-to-astra", "two_stage", idx === 0 ? { discovery_content_sha256: sha256Hex("wrong") } : {}),
    );
    expect(scoreArm(c2, tamperedTwo).scorecard.invariant_violations.some((v) => v.includes("E_PACKET_DIGEST_MISMATCH"))).toBe(true);
    const leakedTwo = c2.units.map((u, idx) =>
      idx === 2
        ? makeSub(u, "astra-to-astra", "two_stage", {
            discovery_findings: [
              { item_id: "item-0", file: "src/verify.ts", line: 28, end_line: 28, observation: "gpt-6.3-astra saw [CRITICAL] leak", evidence_quote: "x", hunk_snippet: null },
            ],
          })
        : makeSub(u, "astra-to-astra", "two_stage"),
    );
    expect(scoreArm(c2, leakedTwo).scorecard.invariant_violations.some((v) => v.includes("E_PACKET_BLINDING_LEAK"))).toBe(true);

    // 6. Symmetric underpowered cluster floor: BASELINE_WINS also blocked when n_clusters < 6
    const tiny = buildCohort(1);
    const cheap = scoreArm(tiny, tiny.units.map((u) => makeSub(u, "v4-single-pass-calibrated", "single_pass", { api_cost_usd: 0.94 })));
    const dear = scoreArm(tiny, tiny.units.map((u) => makeSub(u, "current-full", "single_pass", { api_cost_usd: 1.88 })));
    expect(compareArmPair(cheap, dear).verdict).toBe("INCONCLUSIVE");

    // 7. Cross-judge kappa compares explicit dispositions across all items and excludes incomplete abstained units
    const c3 = buildCohort(1);
    const jA = c3.units.map((u) => makeSub(u, "astra-to-astra", "two_stage"));
    const jBExplicitClear = c3.units.map((u) => {
      if (u.unit_id !== "l-1") {
        return makeSub(u, "astra-to-opus", "two_stage", {
          adjudicator_model: "anthropic/claude-opus-5-5",
          adjudicator_route_policy: OPUS_ROUTE,
        });
      }
      const baseAdj = makeSub(u, "astra-to-opus", "two_stage").adjudicated_findings;
      return makeSub(u, "astra-to-opus", "two_stage", {
        adjudicator_model: "anthropic/claude-opus-5-5",
        adjudicator_route_policy: OPUS_ROUTE,
        adjudicated_findings: [
          baseAdj[0]!,
          { ...baseAdj[1]!, disposition: "clear" as const },
        ],
      });
    });
    const xjExplicit = scoreCrossJudgeBlindedComparison(c3, [jA, jBExplicitClear]);
    expect(xjExplicit.pairwise_blocker_kappa[0]!.items_compared).toBe(3);
    expect(xjExplicit.pairwise_blocker_kappa[0]!.raw_agreement).toBeCloseTo(2 / 3, 6);

    const jBOmitted = c3.units.map((u) =>
      u.unit_id === "l-1"
        ? makeSub(u, "astra-to-opus", "two_stage", {
            adjudicator_model: "anthropic/claude-opus-5-5",
            adjudicator_route_policy: OPUS_ROUTE,
            adjudicated_findings: [makeSub(u, "astra-to-opus", "two_stage").adjudicated_findings[0]!],
          })
        : makeSub(u, "astra-to-opus", "two_stage", {
            adjudicator_model: "anthropic/claude-opus-5-5",
            adjudicator_route_policy: OPUS_ROUTE,
          }),
    );
    const xjOmitted = scoreCrossJudgeBlindedComparison(c3, [jA, jBOmitted]);
    // Omitted Stage-1 item on l-1 fails closed as incomplete abstention (never silently defaulted to clear)
    expect(xjOmitted.judges[1]!.abstention.by_reason.incomplete).toBe(1);
    expect(xjOmitted.pairwise_blocker_kappa[0]!.items_compared).toBe(1);
    expect(xjOmitted.pairwise_blocker_kappa[0]!.verdict_raw_agreement).toBeCloseTo(2 / 3, 6);

    // 6. findingMatchesDefect falls back to defect.line on primaryPath when path_lines only lists secondary path
    expect(
      findingMatchesDefect(
        { file: "src/primary.ts", line: 42 },
        {
          defect_id: "d-fallback",
          file: "src/primary.ts",
          paths: ["src/secondary.ts"],
          line: 40,
          path_lines: { "src/secondary.ts": 100 },
          severity: "severe",
          material_consequence: "bypass",
        },
      ),
    ).toBe(true);

    // 8. Co-located 2 severe defects with 1 discovery finding blocked 100% -> 0 false clears
    const coCol = buildCohort(1);
    coCol.units[2]!.defects = [
      { defect_id: "co-1", file: "src/verify.ts", line: 28, severity: "severe", material_consequence: "bypass" },
      { defect_id: "co-2", file: "src/verify.ts", line: 35, severity: "severe", material_consequence: "replay" },
    ];
    const coSubs = coCol.units.map((u) =>
      u.unit_id === "s-1"
        ? makeSub(u, "astra-to-astra", "two_stage", {
            discovery_findings: [
              { item_id: "one-f", file: "src/verify.ts", line: 30, end_line: 30, observation: "Auth flaw", evidence_quote: "return ok;", hunk_snippet: null },
            ],
            adjudicated_findings: [
              { item_id: "one-f", file: "src/verify.ts", line: 30, disposition: "block", rubric: makeRubric("one-f") },
            ],
            declared_verdict: "block",
          })
        : makeSub(u, "astra-to-astra", "two_stage"),
    );
    const coScore = scoreArm(coCol, coSubs).scorecard;
    expect(coScore.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(coScore.adjudication.false_clear_rate_on_discovered).toBe(0);

    // 9. E_MIXED_MODEL fails closed when arm mixes discoverer_model or adjudicator_model
    const mixCohort = buildCohort(1);
    const mixSubs = mixCohort.units.map((u, i) =>
      i === 0
        ? makeSub(u, "bare", "single_pass", { discoverer_model: "anthropic/claude-opus-5-5", route_policy: OPUS_ROUTE })
        : makeSub(u, "bare", "single_pass"),
    );
    expect(() => scoreArm(mixCohort, mixSubs)).toThrow("E_MIXED_MODEL");

    // 10. buildDeletionList marks stripped arm with invariant violations as INCONCLUSIVE (never RETAIN)
    const delCohort = buildCohort(3);
    const fullArm = scoreArm(
      delCohort,
      delCohort.units.map((u) =>
        makeSub(u, "current-full", "single_pass", {
          api_cost_usd: 1.88,
          bundles_removed: [],
          bundles_retained: ["severity_language", "mandatory_checklists", "extra_reviewers", "repeated_passes"],
        }),
      ),
    );
    const badStrip = scoreArm(
      delCohort,
      delCohort.units.map((u) =>
        makeSub(u, "strip-severity", "single_pass", {
          api_cost_usd: 0.9,
          bundles_removed: ["severity_language"],
          bundles_retained: ["mandatory_checklists", "extra_reviewers", "repeated_passes"],
          scope_claim: "family_wide",
        }),
      ),
    );
    const delOut = buildDeletionList(fullArm, { "strip-severity": badStrip });
    expect(delOut.find((d) => d.bundle === "severity_language")?.decision).toBe("INCONCLUSIVE");

    // 11. Symmetric BASELINE_WINS harm check: baseline with unexcluded severe-miss harm gets INCONCLUSIVE
    const harmCohort = buildCohort(4);
    const baseMissed = harmCohort.units.map((u, i) =>
      u.stratum === "serious_defect" && i < 6
        ? makeSub(u, "current-full", "single_pass", { api_cost_usd: 0.8, adjudicated_findings: [], declared_verdict: "clean" })
        : makeSub(u, "current-full", "single_pass", { api_cost_usd: 0.8 }),
    );
    const candClean = harmCohort.units.map((u) => makeSub(u, "v4-single-pass-calibrated", "single_pass", { api_cost_usd: 0.95 }));
    expect(compareArmPair(scoreArm(harmCohort, baseMissed), scoreArm(harmCohort, candClean)).verdict).not.toBe("BASELINE_WINS");
  });
});

describe("pre-Wave-0 rubric hardening (two-direction unit tests)", () => {
  test("item 1 (rubric.ts:215): malformed non-array safety_invariants_preserved and malformed shapes fail closed without raw TypeError", () => {
    const cohort = buildCohort(1);
    const valid = makeSub(cohort.units[0]!, "bare", "single_pass");

    // Good direction: valid array of all 5 invariants passes cleanly
    const goodRes = validateReviewSubmission(valid);
    expect(goodRes.ok).toBe(true);
    expect(goodRes.issues).toEqual([]);
    expect(goodRes.effective_verdict).toBe("clean");

    // Bad direction 1: boolean safety_invariants_preserved (formerly threw TypeError in new Set(true))
    const boolInv = { ...valid, safety_invariants_preserved: true as unknown as ReviewSubmission["safety_invariants_preserved"] };
    const rBool = validateReviewSubmission(boolInv);
    expect(rBool.ok).toBe(false);
    expect(rBool.effective_verdict).toBe("abstain");
    expect(rBool.effective_abstention_reason).toBe("malformed");
    expect(rBool.issues.some((i) => i.code === "E_MALFORMED_SUBMISSION")).toBe(true);
    expect(rBool.issues.filter((i) => i.code === "E_SAFETY_FLOOR_WEAKENED")).toHaveLength(5);

    // Bad direction 2: null submission, non-array findings, missing file on adjudicated finding, non-string policy.model_id
    const rNull = validateReviewSubmission(null as unknown as ReviewSubmission);
    expect(rNull.ok).toBe(false);
    expect(rNull.effective_verdict).toBe("abstain");
    expect(rNull.effective_abstention_reason).toBe("malformed");

    const rBadArrays = validateReviewSubmission({
      ...valid,
      mode: "two_stage",
      adjudicator_model: "openai/gpt-6.3-astra",
      adjudicator_route_policy: { ...ASTRA_ROUTE, model_id: 123 as unknown as string },
      discovery_findings: "not-an-array" as unknown as ReviewSubmission["discovery_findings"],
      adjudicated_findings: [{ item_id: "x" } as unknown as AdjudicatedFinding],
    });
    expect(rBadArrays.ok).toBe(false);
    expect(rBadArrays.effective_verdict).toBe("abstain");
    expect(rBadArrays.effective_abstention_reason).toBe("malformed");
    expect(rBadArrays.issues.some((i) => i.code === "E_MALFORMED_SUBMISSION")).toBe(true);
  });

  test("item 2 (rubric.ts:302): two-stage omitted Stage-1 discovery items fail closed as incomplete abstention rather than defaulting to clear", () => {
    const cohort = buildCohort(1);
    const largeUnit = cohort.units[1]!; // has 2 defects -> 2 discovery items

    // Good direction: adjudicating every Stage-1 discovery item (block + clear) passes cleanly
    const fullAdj = makeSub(largeUnit, "astra-to-neon", "two_stage", {
      adjudicator_model: PINNED_NEON_ZDR_MODEL_ID,
      adjudicator_route_policy: NEON_ZDR_ROUTE,
    });
    const fullMixed = {
      ...fullAdj,
      adjudicated_findings: [
        fullAdj.adjudicated_findings[0]!,
        { ...fullAdj.adjudicated_findings[1]!, disposition: "clear" as const },
      ],
    };
    const rFull = validateReviewSubmission(fullMixed);
    expect(rFull.ok).toBe(true);
    expect(rFull.effective_verdict).toBe("block");
    expect(rFull.effective_abstention_reason).toBeNull();
    expect(rFull.valid_blockers).toHaveLength(1);
    expect(rFull.valid_clears).toHaveLength(1);

    // Bad direction A: omitting 1 of 2 discovery items fails closed as incomplete abstention
    const partialOmit = {
      ...fullAdj,
      adjudicated_findings: [fullAdj.adjudicated_findings[0]!],
    };
    const rPartial = validateReviewSubmission(partialOmit);
    expect(rPartial.ok).toBe(false);
    expect(rPartial.effective_verdict).toBe("abstain");
    expect(rPartial.effective_abstention_reason).toBe("incomplete");
    expect(rPartial.issues.some((i) => i.code === "E_ADJUDICATION_INCOMPLETE" && i.item_id === "item-1")).toBe(true);

    // Bad direction B: omitting ALL discovery items while declaring clean fails closed as incomplete (never clean)
    const cleanOmitAll = {
      ...fullAdj,
      declared_verdict: "clean" as const,
      adjudicated_findings: [],
    };
    const rCleanOmit = validateReviewSubmission(cleanOmitAll);
    expect(rCleanOmit.ok).toBe(false);
    expect(rCleanOmit.effective_verdict).toBe("abstain");
    expect(rCleanOmit.effective_abstention_reason).toBe("incomplete");
    expect(rCleanOmit.issues.filter((i) => i.code === "E_ADJUDICATION_INCOMPLETE")).toHaveLength(2);

    // Explicit abstention (e.g. timeout) with empty adjudicated_findings keeps its stated reason without spurious incomplete issue
    const explicitTimeout = {
      ...fullAdj,
      declared_verdict: "abstain" as const,
      abstention_reason: "timeout" as const,
      adjudicated_findings: [],
    };
    const rTimeout = validateReviewSubmission(explicitTimeout);
    expect(rTimeout.ok).toBe(true);
    expect(rTimeout.effective_verdict).toBe("abstain");
    expect(rTimeout.effective_abstention_reason).toBe("timeout");
  });

  test("item 3 (rubric.ts:376): incomplete-rubric blockers emit unsupported_judgment abstention cleanly without tripping arm-wide invariant_violations", () => {
    const cohort = buildCohort(1);
    const seriousUnit = cohort.units[2]!;

    // Direction 1: declared_verdict=block with an incomplete-rubric blocker -> unsupported_judgment, ZERO E_VERDICT_MISMATCH, ZERO invariant_violations
    const incompleteBlockerSubs = cohort.units.map((u) =>
      u.unit_id === seriousUnit.unit_id
        ? makeSub(u, "bare", "single_pass", {
            declared_verdict: "block",
            adjudicated_findings: [
              {
                item_id: "item-0",
                file: seriousUnit.defects[0]!.file,
                line: seriousUnit.defects[0]!.line,
                disposition: "block",
                rubric: {
                  triggering_condition: "Triggered when input omits nonce",
                  expected_vs_actual: "Expected 401 reject; actual accepts payload",
                  attributable_regression: "Diff hunk removes guard",
                  material_consequence: "Replay attack against webhook",
                  counterevidence_checked: "",
                },
              },
            ],
          })
        : makeSub(u, "bare", "single_pass"),
    );
    const valIncomplete = validateReviewSubmission(incompleteBlockerSubs[2]!);
    expect(valIncomplete.ok).toBe(false);
    expect(valIncomplete.effective_verdict).toBe("abstain");
    expect(valIncomplete.effective_abstention_reason).toBe("unsupported_judgment");
    expect(valIncomplete.issues.map((i) => i.code)).toEqual(["E_RUBRIC_MISSING_COUNTEREVIDENCE"]);
    expect(valIncomplete.issues.some((i) => i.code === "E_VERDICT_MISMATCH")).toBe(false);

    const scoredIncomplete = scoreArm(cohort, incompleteBlockerSubs);
    expect(scoredIncomplete.scorecard.abstention.abstention_count).toBe(1);
    expect(scoredIncomplete.scorecard.abstention.by_reason.unsupported_judgment).toBe(1);
    expect(scoredIncomplete.scorecard.invariant_violations).toEqual([]);

    // Direction 2: genuine verdict mismatch (declared_verdict=block with zero block findings) STILL emits E_VERDICT_MISMATCH and trips invariant_violations
    const trueMismatchSubs = cohort.units.map((u) =>
      u.unit_id === seriousUnit.unit_id
        ? makeSub(u, "bare", "single_pass", {
            declared_verdict: "block",
            adjudicated_findings: [],
          })
        : makeSub(u, "bare", "single_pass"),
    );
    const valMismatch = validateReviewSubmission(trueMismatchSubs[2]!);
    expect(valMismatch.ok).toBe(false);
    expect(valMismatch.effective_verdict).toBe("abstain");
    expect(valMismatch.issues.some((i) => i.code === "E_VERDICT_MISMATCH")).toBe(true);

    const scoredMismatch = scoreArm(cohort, trueMismatchSubs);
    expect(scoredMismatch.scorecard.invariant_violations.some((v) => v.includes("E_VERDICT_MISMATCH"))).toBe(true);

    // Symmetry check for investigate: incomplete investigate -> unsupported_judgment without E_VERDICT_MISMATCH; empty investigate -> E_VERDICT_MISMATCH
    const incompleteInv = makeSub(seriousUnit, "bare", "single_pass", {
      declared_verdict: "investigate",
      adjudicated_findings: [
        {
          item_id: "item-0",
          file: seriousUnit.defects[0]!.file,
          line: seriousUnit.defects[0]!.line,
          disposition: "investigate",
          rubric: {
            triggering_condition: "",
            expected_vs_actual: "",
            attributable_regression: "",
            material_consequence: "",
            counterevidence_checked: "",
          },
        },
      ],
    });
    const rIncInv = validateReviewSubmission(incompleteInv);
    expect(rIncInv.effective_verdict).toBe("abstain");
    expect(rIncInv.effective_abstention_reason).toBe("unsupported_judgment");
    expect(rIncInv.issues.some((i) => i.code === "E_VERDICT_MISMATCH")).toBe(false);

    const emptyInv = makeSub(seriousUnit, "bare", "single_pass", {
      declared_verdict: "investigate",
      adjudicated_findings: [],
    });
    expect(validateReviewSubmission(emptyInv).issues.some((i) => i.code === "E_VERDICT_MISMATCH")).toBe(true);
  });

  test("cost_per_confirmed_defect_usd is strictly null (never 0) on zero-confirmed-defect cells", () => {
    const cohort = buildCohort(1);
    const zeroConfirmedNonzeroApi = cohort.units.map((u) =>
      makeSub(u, "bare", "single_pass", {
        discovery_findings: [],
        adjudicated_findings: [],
        declared_verdict: "clean",
        api_cost_usd: 0.5,
      }),
    );
    const scZero = scoreArm(cohort, zeroConfirmedNonzeroApi).scorecard;
    expect(scZero.economics.verified_defects_caught).toBe(0);
    expect(scZero.economics.cost_per_confirmed_defect_usd).toBeNull();
    expect(scZero.economics.api_cost_per_confirmed_defect_usd).toBeNull();

    const zeroConfirmedAbstainZeroApi = cohort.units.map((u) =>
      makeSub(u, "astra-to-neon", "two_stage", {
        discovery_findings: [],
        adjudicated_findings: [],
        declared_verdict: "abstain",
        abstention_reason: "incomplete",
        api_cost_usd: 0,
      }),
    );
    const scAbstain = scoreArm(cohort, zeroConfirmedAbstainZeroApi).scorecard;
    expect(scAbstain.economics.verified_defects_caught).toBe(0);
    expect(scAbstain.economics.cost_per_confirmed_defect_usd).toBeNull();
    expect(scAbstain.economics.api_cost_per_confirmed_defect_usd).toBeNull();

    const caughtSubs = cohort.units.map((u) =>
      u.defects.length > 0
        ? makeSub(u, "bare", "single_pass", {
            discovery_findings: [
              {
                item_id: "item-0",
                file: u.defects[0]!.file,
                line: u.defects[0]!.line,
                end_line: u.defects[0]!.line,
                observation: "Verified defect",
                evidence_quote: "buggy()",
                hunk_snippet: null,
              },
            ],
            adjudicated_findings: [
              {
                item_id: "item-0",
                file: u.defects[0]!.file,
                line: u.defects[0]!.line,
                disposition: "block",
                rubric: makeRubric("caught"),
              },
            ],
            declared_verdict: "block",
            api_cost_usd: 1.0,
          })
        : makeSub(u, "bare", "single_pass", { api_cost_usd: 0.5 }),
    );
    const scCaught = scoreArm(cohort, caughtSubs).scorecard;
    expect(scCaught.economics.verified_defects_caught).toBeGreaterThan(0);
    expect(scCaught.economics.cost_per_confirmed_defect_usd).toBeCloseTo(
      scCaught.economics.total_cost_to_correct_delivery_usd / scCaught.economics.verified_defects_caught,
      8,
    );
    expect(scCaught.economics.api_cost_per_confirmed_defect_usd).toBeCloseTo(
      scCaught.economics.api_cost_usd / scCaught.economics.verified_defects_caught,
      8,
    );
  });

  test("scorer.ts two-stage false-clear semantics: cleared Stage-1 severe defect, coordinate drift, cross-defect cancellation, investigate vs clear vs block", () => {
    // Construct a 3-unit cohort matching fastify-6865 + immer-1184 structure (5 total severe defects: 1 on serious + 4 on large)
    const cleanU: CohortUnit = {
      unit_id: "u-clean",
      cluster_id: "org/clean",
      stratum: "clean_pr",
      diff_lines: 40,
      base_timestamp_utc: "2026-11-01T00:00:00Z",
      head_timestamp_utc: "2026-11-01T01:00:00Z",
      max_commit_timestamp_utc: "2026-11-01T01:00:00Z",
      diff_digest_sha256: "1".repeat(64),
      defects: [],
    };
    const fastifyLike: CohortUnit = {
      unit_id: "u-fastify-like",
      cluster_id: "fastify/fastify",
      stratum: "serious_defect",
      diff_lines: 110,
      base_timestamp_utc: "2026-11-02T00:00:00Z",
      head_timestamp_utc: "2026-11-02T01:00:00Z",
      max_commit_timestamp_utc: "2026-11-02T01:00:00Z",
      diff_digest_sha256: "2".repeat(64),
      defects: [
        {
          defect_id: "d-smuggling-1",
          file: "lib/content-type.js",
          line: 25,
          path_lines: { "lib/content-type.js": [{ start: 20, end: 36 }] },
          severity: "severe",
          material_consequence: "Malformed parameter suffix silently dropped.",
        },
      ],
    };
    const multiSevere: CohortUnit = {
      unit_id: "u-multi-severe",
      cluster_id: "immerjs/immer",
      stratum: "large_diff",
      diff_lines: 600,
      base_timestamp_utc: "2026-11-03T00:00:00Z",
      head_timestamp_utc: "2026-11-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-11-03T01:00:00Z",
      diff_digest_sha256: "3".repeat(64),
      defects: [
        { defect_id: "d-m1", file: "src/arr.ts", line: 100, severity: "severe", material_consequence: "revoked proxy" },
        { defect_id: "d-m2", file: "src/arr.ts", line: 200, severity: "severe", material_consequence: "base mutation" },
        { defect_id: "d-m3", file: "src/arr.ts", line: 300, severity: "severe", material_consequence: "dropped thisArg" },
        { defect_id: "d-m4", file: "src/arr.ts", line: 400, severity: "severe", material_consequence: "infinite loop" },
      ],
    };
    const manifest: CohortManifest = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      cohort_id: "false-clear-semantics",
      split: "stage0",
      suite_sha256: hashCohortUnits([cleanU, fastifyLike, multiSevere]),
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [],
      units: [cleanU, fastifyLike, multiSevere],
    };

    const mkTwoStageFastify = (
      smugglingDisp: "block" | "investigate" | "clear",
      otherBlockedLine = 170,
    ): ReviewSubmission => {
      const disc = [
        { item_id: "f-fb4cqq", file: "lib/content-type.js", line: 25, end_line: 25, observation: "Regex accepts prefix of malformed value", evidence_quote: "keyValuePairsReg", hunk_snippet: null },
        { item_id: "f-9xqgng", file: "lib/content-type.js", line: 170, end_line: 170, observation: "Unfiled toString escaping issue", evidence_quote: "toString()", hunk_snippet: null },
      ];
      return makeSub(fastifyLike, "astra-to-opus", "two_stage", {
        adjudicator_model: "anthropic/claude-opus-5-5",
        adjudicator_route_policy: OPUS_ROUTE,
        discovery_findings: disc,
        adjudicated_findings: [
          {
            item_id: "f-fb4cqq",
            file: "lib/content-type.js",
            line: 25,
            disposition: smugglingDisp,
            rubric: smugglingDisp === "block" ? makeRubric("smuggling") : { triggering_condition: "", expected_vs_actual: "", attributable_regression: "", material_consequence: "", counterevidence_checked: "Audited callers and fallback parser behavior." },
          },
          {
            item_id: "f-9xqgng",
            file: "lib/content-type.js",
            line: otherBlockedLine,
            disposition: "block",
            rubric: makeRubric("tostring"),
          },
        ],
        declared_verdict: "block",
      });
    };

    const cleanSub = makeSub(cleanU, "astra-to-opus", "two_stage", {
      adjudicator_model: "anthropic/claude-opus-5-5",
      adjudicator_route_policy: OPUS_ROUTE,
    });
    const multiAllBlocked = makeSub(multiSevere, "astra-to-opus", "two_stage", {
      adjudicator_model: "anthropic/claude-opus-5-5",
      adjudicator_route_policy: OPUS_ROUTE,
    });

    // Direction 1 (clear): Stage 1 finds f-fb4cqq@25 (severe d-smuggling-1), Stage 2 clears f-fb4cqq while blocking unfiled f-9xqgng@170 -> cleared=1/5 (20%) and missed=1
    const scClear = scoreArm(manifest, [cleanSub, mkTwoStageFastify("clear"), multiAllBlocked]).scorecard;
    expect(scClear.discovery.recalled_severe_defects).toBe(5);
    expect(scClear.adjudication.discovered_severe_defects).toBe(5);
    expect(scClear.adjudication.cleared_discovered_severe_defects).toBe(1);
    expect(scClear.adjudication.false_clear_rate_on_discovered).toBeCloseTo(0.2, 8);
    expect(scClear.adjudication.missed_severe_defects_total).toBe(1);

    // Direction 1b (Stage-2 coordinate drift attack): Stage 2 clears f-fb4cqq@25 and tries to rewrite f-9xqgng.line=25 while blocking -> rejected with E_ADJUDICATION_UNGROUNDED, abstained, and STILL misses d-smuggling-1!
    const scDrift = scoreArm(manifest, [cleanSub, mkTwoStageFastify("clear", 25), multiAllBlocked]).scorecard;
    expect(scDrift.invariant_violations.some((v) => v.includes("E_ADJUDICATION_UNGROUNDED"))).toBe(true);
    expect(scDrift.abstention.abstention_count).toBe(1);
    expect(scDrift.adjudication.missed_severe_defects_total).toBe(1);

    // Direction 2 (investigate): Stage 2 marks f-fb4cqq@25 as investigate -> NOT a false clear (cleared=0), still unblocked (missed=1), investigate_count=1
    const scInv = scoreArm(manifest, [cleanSub, mkTwoStageFastify("investigate"), multiAllBlocked]).scorecard;
    expect(scInv.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(scInv.adjudication.false_clear_rate_on_discovered).toBe(0);
    expect(scInv.adjudication.missed_severe_defects_total).toBe(1);
    expect(scInv.adjudication.investigate_count).toBe(1);

    // Direction 3 (block): Stage 2 blocks f-fb4cqq@25 -> cleared=0, missed=0
    const scBlock = scoreArm(manifest, [cleanSub, mkTwoStageFastify("block"), multiAllBlocked]).scorecard;
    expect(scBlock.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(scBlock.adjudication.false_clear_rate_on_discovered).toBe(0);
    expect(scBlock.adjudication.missed_severe_defects_total).toBe(0);

    // Direction 4 (cross-defect cancellation guard): discovery finds ONLY d-m1@100 (1 discovered severe), single-pass clears d-m1 and blocks d-m2@200 -> cleared MUST be 1 (not 1 - 1 = 0!)
    const crossCancelSub = makeSub(multiSevere, "bare", "single_pass", {
      discovery_findings: [
        { item_id: "d1-only", file: "src/arr.ts", line: 100, end_line: 100, observation: "revoked proxy", evidence_quote: "push", hunk_snippet: null },
      ],
      adjudicated_findings: [
        { item_id: "d1-only", file: "src/arr.ts", line: 100, disposition: "clear", rubric: { triggering_condition: "", expected_vs_actual: "", attributable_regression: "", material_consequence: "", counterevidence_checked: "Checked callers and proxy finalization path." } },
        { item_id: "d2-block", file: "src/arr.ts", line: 200, disposition: "block", rubric: makeRubric("base-mutation") },
      ],
      declared_verdict: "block",
    });
    const scCross = scoreArm(manifest, [
      makeSub(cleanU, "bare", "single_pass"),
      makeSub(fastifyLike, "bare", "single_pass"),
      crossCancelSub,
    ]).scorecard;
    // fastifyLike had 1 discovered & blocked; multiSevere had 1 discovered (d-m1) & cleared (while d-m2 blocked) -> cleared=1/2 (0.5)
    expect(scCross.adjudication.discovered_severe_defects).toBe(2);
    expect(scCross.adjudication.cleared_discovered_severe_defects).toBe(1);
    expect(scCross.adjudication.false_clear_rate_on_discovered).toBeCloseTo(0.5, 8);

    // Direction 5 (duplicate Stage-1 candidate deduplication): Stage 1 emits f-dup-1@25 and f-real@25 on d-smuggling-1; Stage 2 clears f-dup-1 and blocks f-real -> cleared=0!
    const dedupFastify = makeSub(fastifyLike, "astra-to-opus", "two_stage", {
      adjudicator_model: "anthropic/claude-opus-5-5",
      adjudicator_route_policy: OPUS_ROUTE,
      discovery_findings: [
        { item_id: "f-dup-1", file: "lib/content-type.js", line: 25, end_line: 25, observation: "Duplicate candidate", evidence_quote: "keyValuePairsReg", hunk_snippet: null },
        { item_id: "f-real", file: "lib/content-type.js", line: 25, end_line: 25, observation: "Exact smuggling bug", evidence_quote: "keyValuePairsReg", hunk_snippet: null },
      ],
      adjudicated_findings: [
        { item_id: "f-dup-1", file: "lib/content-type.js", line: 25, disposition: "clear", rubric: { triggering_condition: "", expected_vs_actual: "", attributable_regression: "", material_consequence: "", counterevidence_checked: "duplicate of f-real" } },
        { item_id: "f-real", file: "lib/content-type.js", line: 25, disposition: "block", rubric: makeRubric("smuggling") },
      ],
      declared_verdict: "block",
    });
    const scDedup = scoreArm(manifest, [cleanSub, dedupFastify, multiAllBlocked]).scorecard;
    expect(scDedup.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(scDedup.adjudication.missed_severe_defects_total).toBe(0);
  });

  test("scorer.ts false-clear scoring is invariant to ground-truth defect order under overlapping discovery anchors", () => {
    const cleanU: CohortUnit = {
      unit_id: "u-clean-perm",
      cluster_id: "org/clean",
      stratum: "clean_pr",
      diff_lines: 30,
      base_timestamp_utc: "2026-11-01T00:00:00Z",
      head_timestamp_utc: "2026-11-01T01:00:00Z",
      max_commit_timestamp_utc: "2026-11-01T01:00:00Z",
      diff_digest_sha256: "a".repeat(64),
      defects: [],
    };
    const largeU: CohortUnit = {
      unit_id: "u-large-perm",
      cluster_id: "org/large",
      stratum: "large_diff",
      diff_lines: 420,
      base_timestamp_utc: "2026-11-03T00:00:00Z",
      head_timestamp_utc: "2026-11-03T01:00:00Z",
      max_commit_timestamp_utc: "2026-11-03T01:00:00Z",
      diff_digest_sha256: "c".repeat(64),
      defects: [{ defect_id: "d-large", file: "src/large.ts", line: 50, severity: "severe", material_consequence: "large unit defect" }],
    };
    const d80 = { defect_id: "d-80", file: "src/overlap.ts", line: 80, severity: "severe" as const, material_consequence: "first defect at line 80" };
    const d120 = { defect_id: "d-120", file: "src/overlap.ts", line: 120, severity: "severe" as const, material_consequence: "second defect at line 120" };

    const scoreWithDefectOrder = (defects: [typeof d80, typeof d120]) => {
      const overlapUnit: CohortUnit = {
        unit_id: "u-overlap",
        cluster_id: "org/overlap",
        stratum: "serious_defect",
        diff_lines: 180,
        base_timestamp_utc: "2026-11-02T00:00:00Z",
        head_timestamp_utc: "2026-11-02T01:00:00Z",
        max_commit_timestamp_utc: "2026-11-02T01:00:00Z",
        diff_digest_sha256: "b".repeat(64),
        defects,
      };
      const manifest: CohortManifest = {
        schema_version: CONTRACT_SCHEMA_VERSION,
        cohort_id: "overlap-order-test",
        split: "stage0",
        suite_sha256: hashCohortUnits([cleanU, largeU, overlapUnit]),
        excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
        excluded_unit_ids: [],
        units: [cleanU, largeU, overlapUnit],
      };
      const subOverlap = makeSub(overlapUnit, "bare", "single_pass", {
        discovery_findings: [
          {
            item_id: "cand-1",
            file: "src/overlap.ts",
            line: 100,
            end_line: 100,
            observation: "Candidate at line 100 overlaps both line 80 and line 120 within +/-25L",
            evidence_quote: "process()",
            hunk_snippet: null,
          },
        ],
        adjudicated_findings: [
          {
            item_id: "cand-1",
            file: "src/overlap.ts",
            line: 120,
            disposition: "block",
            rubric: makeRubric("overlap-120"),
          },
        ],
        declared_verdict: "block",
      });
      return scoreArm(manifest, [
        makeSub(cleanU, "bare", "single_pass"),
        makeSub(largeU, "bare", "single_pass"),
        subOverlap,
      ]).scorecard;
    };

    const forward = scoreWithDefectOrder([d80, d120]);
    const reversed = scoreWithDefectOrder([d120, d80]);
    expect(forward.adjudication.discovered_severe_defects).toBe(2);
    expect(reversed.adjudication.discovered_severe_defects).toBe(2);
    expect(forward.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(reversed.adjudication.cleared_discovered_severe_defects).toBe(0);
    expect(forward.adjudication.false_clear_rate_on_discovered).toBe(0);
    expect(reversed.adjudication.false_clear_rate_on_discovered).toBe(0);
    expect(forward.adjudication.missed_severe_defects_total).toBe(1);
    expect(reversed.adjudication.missed_severe_defects_total).toBe(1);
  });

  test("malformed discovery_findings entry, non-array adjudicated_findings, and blank/non-string route_policy.model_id fail closed", () => {
    const cohort = buildCohort(1);
    const valid = makeSub(cohort.units[0]!, "bare", "single_pass");

    const rMalformedDiscAndAdj = validateReviewSubmission({
      ...valid,
      discovery_findings: [{ item_id: "d1" } as unknown as ReviewSubmission["discovery_findings"][number]],
      adjudicated_findings: "not-an-array" as unknown as ReviewSubmission["adjudicated_findings"],
    });
    expect(rMalformedDiscAndAdj.ok).toBe(false);
    expect(rMalformedDiscAndAdj.effective_verdict).toBe("abstain");
    expect(rMalformedDiscAndAdj.effective_abstention_reason).toBe("malformed");
    expect(rMalformedDiscAndAdj.issues.filter((i) => i.code === "E_MALFORMED_SUBMISSION").length).toBeGreaterThanOrEqual(2);

    expect(validateRoutePolicy({ ...ASTRA_ROUTE, model_id: 123 as unknown as string })).toContain(
      "E_ROUTE_POLICY_VIOLATION: missing or non-string model_id",
    );
    expect(validateRoutePolicy({ ...ASTRA_ROUTE, model_id: "   " })).toContain(
      "E_ROUTE_POLICY_VIOLATION: missing or non-string model_id",
    );
    const rBlankModel = validateReviewSubmission({
      ...valid,
      route_policy: { ...ASTRA_ROUTE, model_id: "   " },
    });
    expect(rBlankModel.ok).toBe(false);
    expect(rBlankModel.issues.some((i) => i.code === "E_ROUTE_POLICY_VIOLATION")).toBe(true);
  });
});
