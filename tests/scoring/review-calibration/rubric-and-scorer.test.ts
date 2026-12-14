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
  wilsonCi95,
  type AdjudicatedFinding,
  type ArmId,
  type CohortManifest,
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

    // 7. Cross-judge kappa counts omitted discovery item as implicit clear rather than dropping it
    const c3 = buildCohort(1);
    const jA = c3.units.map((u) => makeSub(u, "astra-to-astra", "two_stage"));
    const jB = c3.units.map((u) =>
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
    const xj = scoreCrossJudgeBlindedComparison(c3, [jA, jB]);
    expect(xj.pairwise_blocker_kappa[0]!.items_compared).toBe(3);
    expect(xj.pairwise_blocker_kappa[0]!.raw_agreement).toBeLessThan(1);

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
