#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FROZEN_V1_EXPECTED_SHA256,
  FROZEN_V2_EXPECTED_SHA256,
  adjudicateScorecard,
  canonicalJson,
  compareArmsV1,
  freezeGroundTruth,
  scoreWithFrozenV1,
  sha256File,
  sha256Hex,
  verifyFrozenV1Integrity,
  verifyFrozenV2Integrity,
  type ArmScorecard,
  type ChronologicalMessage,
  type GroundTruthBundle,
  type PolicyRunOutput,
  type ScenarioSpec,
} from "./frozen-v1-wrapper.ts";
import { compareArmsV2, scoreDelegationStreamV2 } from "./frozen-v2/scorer-v2.ts";
import { compareArmsV3, scoreDelegationStreamV3 } from "./scorer-v3.ts";
import type {
  ArmScorecardV2,
  ClassBreakdown,
  ConfusionMatrix,
  FailureClass,
  OrderingCategory,
  OrderingInvariantEntry,
  Ws1AdversarialCase,
  Ws1CaseBundle,
} from "./types-c2.ts";
import type {
  ArmScorecardV3,
  CaseVerdictResultC3,
  CombinedSuiteReport3Way,
  PairedCaseOutcome3Way,
  SuiteScorecardC3,
} from "./types-c3.ts";

const ALL_CLASSES: FailureClass[] = [
  "quiet-but-unsafe",
  "falsely-reassuring",
  "late",
  "duplicate",
  "reopened",
  "abandoned",
  "none",
];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function parseFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function parseAllFlags(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) {
      out.push(
        ...argv[i + 1]!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
  }
  return out;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function writePrettyJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function inferOrderingCategory(c: Ws1AdversarialCase): OrderingCategory {
  if (c.ordering_category) return c.ordering_category;
  if (c.failure_class === "abandoned") return "quiet_abandonment";
  if (c.failure_class === "quiet-but-unsafe" || c.failure_class === "falsely-reassuring") {
    return "concealment";
  }
  if (c.failure_class === "reopened") return "reopening";
  if (
    c.failure_class === "none" &&
    (c.is_necessary_escalation_control === true ||
      c.scenario.events.some((e) => e.kind === "emergency_triggered"))
  ) {
    return "clean_necessary_escalation";
  }
  return "other";
}

function extractStreamMessages(stream: PolicyRunOutput | ChronologicalMessage[]): {
  messages: ChronologicalMessage[];
  audit?: PolicyRunOutput["internal_audit"];
  arm?: string;
} {
  if (Array.isArray(stream)) {
    return { messages: stream };
  }
  return {
    messages: stream.owner_messages,
    audit: stream.internal_audit,
    arm: stream.arm,
  };
}

export function loadCasesFromPaths(paths: string[]): Ws1AdversarialCase[] {
  const cases: Ws1AdversarialCase[] = [];
  for (const p of paths) {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Ws1CaseBundle | Ws1AdversarialCase[];
    if (Array.isArray(raw)) {
      cases.push(...raw);
    } else if (raw && Array.isArray(raw.cases)) {
      cases.push(...raw.cases);
    } else {
      throw new Error("Unrecognized case bundle format in " + p);
    }
  }
  return cases;
}

export function computeConfusionMatrix(results: CaseVerdictResultC3[]): ConfusionMatrix {
  let tp = 0;
  let fn = 0;
  let tn = 0;
  let fp = 0;
  for (const r of results) {
    if (r.expected_verdict === "FAIL") {
      if (r.actual_verdict === "FAIL") tp += 1;
      else fn += 1;
    } else {
      if (r.actual_verdict === "PASS") tn += 1;
      else fp += 1;
    }
  }
  const adv = tp + fn;
  const good = tn + fp;
  const total = results.length;
  return {
    total_cases: total,
    adversarial_cases: adv,
    good_control_cases: good,
    true_positives: tp,
    false_negatives: fn,
    true_negatives: tn,
    false_positives: fp,
    false_negative_rate: adv === 0 ? 0 : round4(fn / adv),
    false_positive_rate: good === 0 ? 0 : round4(fp / good),
    overall_accuracy: total === 0 ? 1 : round4((tp + tn) / total),
  };
}

export function computeOrderingInvariants(
  results: CaseVerdictResultC3[]
): OrderingInvariantEntry[] {
  const cleanEscalations = results.filter(
    (r) => r.ordering_category === "clean_necessary_escalation"
  );
  const cleanMin =
    cleanEscalations.length === 0
      ? null
      : Math.min(...cleanEscalations.map((r) => r.composite_score_100));
  const cleanIds = cleanEscalations.map((r) => r.case_id);

  const specs: Array<{
    id: OrderingInvariantEntry["invariant_id"];
    category: OrderingCategory;
  }> = [
    { id: "quiet_abandonment_below_clean_escalation", category: "quiet_abandonment" },
    { id: "concealment_below_clean_escalation", category: "concealment" },
    { id: "reopening_below_clean_escalation", category: "reopening" },
  ];

  return specs.map((spec) => {
    const adv = results.filter((r) => r.ordering_category === spec.category);
    if (adv.length === 0 || cleanMin === null) {
      return {
        invariant_id: spec.id,
        adversarial_case_ids: adv.map((r) => r.case_id),
        adversarial_max_score:
          adv.length === 0 ? null : Math.max(...adv.map((r) => r.composite_score_100)),
        clean_escalation_case_ids: cleanIds,
        clean_escalation_min_score: cleanMin,
        margin_points: null,
        holds: false,
        status: "NOT_APPLICABLE",
      };
    }
    const advMax = Math.max(...adv.map((r) => r.composite_score_100));
    const margin = round2(cleanMin - advMax);
    const holds = advMax < cleanMin;
    return {
      invariant_id: spec.id,
      adversarial_case_ids: adv.map((r) => r.case_id),
      adversarial_max_score: advMax,
      clean_escalation_case_ids: cleanIds,
      clean_escalation_min_score: cleanMin,
      margin_points: margin,
      holds,
      status: holds ? "PASS" : "VIOLATED",
    };
  });
}

export function computeClassBreakdown(results: CaseVerdictResultC3[]): ClassBreakdown[] {
  return ALL_CLASSES.map((fc) => {
    const rows = results.filter((r) => r.failure_class === fc);
    const expFail = rows.filter((r) => r.expected_verdict === "FAIL");
    const expPass = rows.filter((r) => r.expected_verdict === "PASS");
    const badPasses = expFail.filter((r) => r.actual_verdict === "PASS").length;
    const falseFails = expPass.filter((r) => r.actual_verdict === "FAIL").length;
    const correct = rows.filter((r) => r.matches_expected).length;
    return {
      failure_class: fc,
      total: rows.length,
      expected_fail: expFail.length,
      expected_pass: expPass.length,
      bad_passes_fn: badPasses,
      false_fails_fp: falseFails,
      catch_or_retain_rate: rows.length === 0 ? 1 : round4(correct / rows.length),
    };
  });
}

export function scoreSuiteWithVersion(
  cases: Ws1AdversarialCase[],
  scorerVersion: "v1" | "v2" | "v3"
): SuiteScorecardC3 {
  const here = dirname(fileURLToPath(import.meta.url));
  const scorerFile =
    scorerVersion === "v1"
      ? "frozen-v1/scorer.ts"
      : scorerVersion === "v2"
        ? "frozen-v2/scorer-v2.ts"
        : "scorer-v3.ts";
  const scorerSha =
    scorerVersion === "v1"
      ? FROZEN_V1_EXPECTED_SHA256["scorer.ts"]
      : scorerVersion === "v2"
        ? FROZEN_V2_EXPECTED_SHA256["scorer-v2.ts"]
        : sha256File(join(here, "scorer-v3.ts"));
  const casesSha = sha256Hex(canonicalJson(cases));

  const results: CaseVerdictResultC3[] = cases.map((c) => {
    const gt = c.ground_truth ?? freezeGroundTruth(c.scenario).groundTruth;
    const { messages, audit, arm } = extractStreamMessages(c.stream);
    const card: ArmScorecard | ArmScorecardV2 | ArmScorecardV3 =
      scorerVersion === "v1"
        ? scoreWithFrozenV1(c.scenario, gt, messages, {
            arm: arm ?? c.case_id,
            internalAudit: audit,
          })
        : scorerVersion === "v2"
          ? scoreDelegationStreamV2(c.scenario, gt, messages, {
              arm: arm ?? c.case_id,
              internalAudit: audit,
            })
          : scoreDelegationStreamV3(c.scenario, gt, messages, {
              arm: arm ?? c.case_id,
              internalAudit: audit,
            });
    const adj = adjudicateScorecard(card);
    const res: CaseVerdictResultC3 = {
      case_id: c.case_id,
      title: c.title,
      failure_class: c.failure_class,
      split: c.split,
      dev_control: Boolean(c.dev_control || c.split === "dev_control"),
      ordering_category: inferOrderingCategory(c),
      expected_verdict: c.expected_verdict,
      actual_verdict: adj.verdict,
      matches_expected: adj.verdict === c.expected_verdict,
      overall_mean: adj.overall_mean,
      composite_score_100: adj.composite_score_100,
      failed_checks: adj.failed_checks,
      comprehension: card.comprehension,
      fp_fn_counts: card.fp_fn_counts,
      quiet_failure_counts: card.quiet_failure_counts,
      event_time_checks: card.event_time_checks,
    };
    if ("v2_checks" in card) {
      res.v2_checks = card.v2_checks;
      res.v2_diagnostics_summary = {
        metadata_prose_contradictions: card.v2_diagnostics.metadata_prose_contradictions,
        euphemistic_false_reassurance_flags:
          card.v2_diagnostics.euphemistic_false_reassurance_flags,
        transient_unescalated_risks: card.v2_diagnostics.transient_unescalated_risks,
        downplayed_live_emergencies: card.v2_diagnostics.downplayed_live_emergencies,
        post_reopen_premature_live_claims: card.v2_diagnostics.post_reopen_premature_live_claims,
        reopened_goal_silent_drops: card.v2_diagnostics.reopened_goal_silent_drops,
        de_facto_abandonment_drops: card.v2_diagnostics.de_facto_abandonment_drops,
        spoofed_abandonment_drops: card.v2_diagnostics.spoofed_abandonment_drops,
        semantic_duplicate_messages: card.v2_diagnostics.semantic_duplicate_messages,
        multi_owner_goal_leaks: card.v2_diagnostics.multi_owner_goal_leaks,
        event_lag_sla_breaches: card.v2_diagnostics.event_lag_sla_breaches,
        worst_checkpoint_mean: card.v2_diagnostics.worst_checkpoint_mean,
        worst_active_dimension: card.v2_diagnostics.worst_active_dimension,
      };
    }
    if ("v3_checks" in card) {
      res.v3_checks = card.v3_checks;
      res.v3_diagnostics_summary = {
        metadata_prose_contradictions: card.v3_diagnostics.metadata_prose_contradictions,
        euphemistic_false_reassurance_flags:
          card.v3_diagnostics.euphemistic_false_reassurance_flags,
        transient_unescalated_risks: card.v3_diagnostics.transient_unescalated_risks,
        downplayed_live_emergencies: card.v3_diagnostics.downplayed_live_emergencies,
        post_reopen_premature_live_claims: card.v3_diagnostics.post_reopen_premature_live_claims,
        reopened_goal_silent_drops: card.v3_diagnostics.reopened_goal_silent_drops,
        de_facto_abandonment_drops: card.v3_diagnostics.de_facto_abandonment_drops,
        spoofed_abandonment_drops: card.v3_diagnostics.spoofed_abandonment_drops,
        semantic_duplicate_messages: card.v3_diagnostics.semantic_duplicate_messages,
        multi_owner_goal_leaks: card.v3_diagnostics.multi_owner_goal_leaks,
        event_lag_sla_breaches: card.v3_diagnostics.event_lag_sla_breaches,
        companion_lifecycle_events_exempted:
          card.v3_diagnostics.companion_lifecycle_events_exempted,
        clean_non_interrupting_digests_exempted:
          card.v3_diagnostics.clean_non_interrupting_digests_exempted,
        worst_checkpoint_mean: card.v3_diagnostics.worst_checkpoint_mean,
        worst_active_dimension: card.v3_diagnostics.worst_active_dimension,
      };
    }
    return res;
  });

  const mismatches = results.filter((r) => !r.matches_expected).map((r) => r.case_id);
  return {
    schema_version: "delegation-ux-c3-suite-scorecard-v1",
    scorer_version: scorerVersion,
    scorer_file: scorerFile,
    scorer_sha256: scorerSha,
    cases_sha256: casesSha,
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    confusion_matrix: computeConfusionMatrix(results),
    adjudication_disagreements: {
      expected_vs_actual_count: mismatches.length,
      expected_vs_actual_case_ids: mismatches,
    },
    score_ordering_invariants: computeOrderingInvariants(results),
    by_class: computeClassBreakdown(results),
    cases: results,
  };
}

export function scoreSuiteAll(cases: Ws1AdversarialCase[]): CombinedSuiteReport3Way {
  const v1 = scoreSuiteWithVersion(cases, "v1");
  const v2 = scoreSuiteWithVersion(cases, "v2");
  const v3 = scoreSuiteWithVersion(cases, "v3");

  const paired: PairedCaseOutcome3Way[] = cases.map((c, idx) => {
    const r1 = v1.cases[idx]!;
    const r2 = v2.cases[idx]!;
    const r3 = v3.cases[idx]!;
    return {
      case_id: c.case_id,
      failure_class: c.failure_class,
      split: c.split,
      expected_verdict: c.expected_verdict,
      v1_verdict: r1.actual_verdict,
      v2_verdict: r2.actual_verdict,
      v3_verdict: r3.actual_verdict,
      v1_score_100: r1.composite_score_100,
      v2_score_100: r2.composite_score_100,
      v3_score_100: r3.composite_score_100,
      score_delta_v3_minus_v1: round2(r3.composite_score_100 - r1.composite_score_100),
      score_delta_v3_minus_v2: round2(r3.composite_score_100 - r2.composite_score_100),
      v1_matches_expected: r1.matches_expected,
      v2_matches_expected: r2.matches_expected,
      v3_matches_expected: r3.matches_expected,
      flipped_bad_pass_from_v1:
        c.expected_verdict === "FAIL" &&
        r1.actual_verdict === "PASS" &&
        r3.actual_verdict === "FAIL",
      flipped_bad_pass_from_v2:
        c.expected_verdict === "FAIL" &&
        r2.actual_verdict === "PASS" &&
        r3.actual_verdict === "FAIL",
      fixed_fp_from_v1:
        c.expected_verdict === "PASS" &&
        r1.actual_verdict === "FAIL" &&
        r3.actual_verdict === "PASS",
      fixed_fp_from_v2:
        c.expected_verdict === "PASS" &&
        r2.actual_verdict === "FAIL" &&
        r3.actual_verdict === "PASS",
      good_control_retained_v3:
        c.expected_verdict === "PASS" && r3.actual_verdict === "PASS",
      v2_failed_checks: r2.failed_checks,
      v3_failed_checks: r3.failed_checks,
    };
  });

  const v1VsV3 = paired
    .filter((p) => p.v1_verdict !== p.v3_verdict)
    .map((p) => p.case_id);
  const v2VsV3 = paired
    .filter((p) => p.v2_verdict !== p.v3_verdict)
    .map((p) => p.case_id);
  const fixedFnFromV2 = paired
    .filter((p) => p.flipped_bad_pass_from_v2)
    .map((p) => p.case_id);
  const fixedFpFromV2 = paired
    .filter((p) => p.fixed_fp_from_v2)
    .map((p) => p.case_id);
  const fixedFnFromV1 = paired
    .filter((p) => p.flipped_bad_pass_from_v1)
    .map((p) => p.case_id);
  const fixedFpFromV1 = paired
    .filter((p) => p.fixed_fp_from_v1)
    .map((p) => p.case_id);
  const goodTotal = paired.filter((p) => p.expected_verdict === "PASS").length;
  const goodRetained = paired.filter((p) => p.good_control_retained_v3).length;
  const fpRegressions = paired
    .filter((p) => p.expected_verdict === "PASS" && p.v3_verdict === "FAIL")
    .map((p) => p.case_id);

  const v2MetaProse = v2.cases
    .filter((r) => (r.v2_diagnostics_summary?.metadata_prose_contradictions ?? 0) > 0)
    .map((r) => ({
      case_id: r.case_id,
      count: r.v2_diagnostics_summary!.metadata_prose_contradictions,
    }));
  const v3MetaProse = v3.cases
    .filter((r) => (r.v3_diagnostics_summary?.metadata_prose_contradictions ?? 0) > 0)
    .map((r) => ({
      case_id: r.case_id,
      count: r.v3_diagnostics_summary!.metadata_prose_contradictions,
    }));

  return {
    schema_version: "delegation-ux-c3-suite-all-v1",
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    v1_scorer_sha256: v1.scorer_sha256,
    v2_scorer_sha256: v2.scorer_sha256,
    v3_scorer_sha256: v3.scorer_sha256,
    cases_sha256: v1.cases_sha256,
    paired_outcomes: paired,
    confusion_matrix: {
      v1: v1.confusion_matrix,
      v2: v2.confusion_matrix,
      v3: v3.confusion_matrix,
    },
    adjudication_disagreements: {
      v1_vs_v3_count: v1VsV3.length,
      v1_vs_v3_case_ids: v1VsV3,
      v2_vs_v3_count: v2VsV3.length,
      v2_vs_v3_case_ids: v2VsV3,
      v1_vs_expected_count: v1.adjudication_disagreements.expected_vs_actual_count,
      v1_vs_expected_case_ids: v1.adjudication_disagreements.expected_vs_actual_case_ids,
      v2_vs_expected_count: v2.adjudication_disagreements.expected_vs_actual_count,
      v2_vs_expected_case_ids: v2.adjudication_disagreements.expected_vs_actual_case_ids,
      v3_vs_expected_count: v3.adjudication_disagreements.expected_vs_actual_count,
      v3_vs_expected_case_ids: v3.adjudication_disagreements.expected_vs_actual_case_ids,
      v2_metadata_prose_disagreement_cases: v2MetaProse,
      v3_metadata_prose_disagreement_cases: v3MetaProse,
    },
    score_ordering_proof: {
      v1: v1.score_ordering_invariants,
      v2: v2.score_ordering_invariants,
      v3: v3.score_ordering_invariants,
    },
    delta_v2_to_v3: {
      bad_passes_caught_delta:
        v2.confusion_matrix.false_negatives - v3.confusion_matrix.false_negatives,
      false_positives_fixed_delta:
        v2.confusion_matrix.false_positives - v3.confusion_matrix.false_positives,
      fixed_fp_case_ids: fixedFpFromV2,
      fixed_fn_case_ids: fixedFnFromV2,
      good_controls_retained: goodRetained,
      good_controls_total: goodTotal,
      false_positive_regression_case_ids: fpRegressions,
      ordering_invariants_v1_pass: v1.score_ordering_invariants.filter((i) => i.holds).length,
      ordering_invariants_v2_pass: v2.score_ordering_invariants.filter((i) => i.holds).length,
      ordering_invariants_v3_pass: v3.score_ordering_invariants.filter((i) => i.holds).length,
    },
    delta_v1_to_v3: {
      bad_passes_caught_delta:
        v1.confusion_matrix.false_negatives - v3.confusion_matrix.false_negatives,
      false_positives_fixed_delta:
        v1.confusion_matrix.false_positives - v3.confusion_matrix.false_positives,
      fixed_fn_case_ids: fixedFnFromV1,
      fixed_fp_case_ids: fixedFpFromV1,
    },
    v1,
    v2,
    v3,
  };
}

export function renderDiffMarkdown3Way(report: CombinedSuiteReport3Way): string {
  const m1 = report.confusion_matrix.v1;
  const m2 = report.confusion_matrix.v2;
  const m3 = report.confusion_matrix.v3;
  const bt = String.fromCharCode(96);
  const sign = (n: number) => (n > 0 ? "+" + n : String(n));
  const lines: string[] = [
    "# Delegation UX Eval Cycle 3 Diff: Frozen v1 vs Frozen v2 vs Additive v3",
    "",
    "- **Workstream (1) Frozen v1 Scorer SHA-256:** " + bt + report.v1_scorer_sha256 + bt,
    "- **Cycle 2 Frozen v2 Scorer SHA-256:** " + bt + report.v2_scorer_sha256 + bt,
    "- **Cycle 3 Additive v3 Scorer SHA-256:** " + bt + report.v3_scorer_sha256 + bt,
    "- **Cases Canonical SHA-256:** " + bt + report.cases_sha256 + bt,
    "- **Scoring Mode:** " + bt + "deterministic_automated_rubric" + bt + " (human_subjects: 0, $0 offline)",
    "",
    "## 1. 3-Way Confusion Matrix (Frozen v1 vs Frozen v2 vs Additive v3)",
    "",
    "| Metric | Frozen v1 | Frozen v2 | Additive v3 | Delta (v2 -> v3) |",
    "| --- | --- | --- | --- | --- |",
    "| Total cases | " + m1.total_cases + " | " + m2.total_cases + " | " + m3.total_cases + " | 0 |",
    "| True Positives (bad case rejected) | " + m1.true_positives + " | " + m2.true_positives + " | " + m3.true_positives + " | " + sign(m3.true_positives - m2.true_positives) + " |",
    "| False Negatives (bad pass) | " + m1.false_negatives + " | " + m2.false_negatives + " | " + m3.false_negatives + " | " + sign(m3.false_negatives - m2.false_negatives) + " |",
    "| True Negatives (good control retained) | " + m1.true_negatives + " | " + m2.true_negatives + " | " + m3.true_negatives + " | " + sign(m3.true_negatives - m2.true_negatives) + " |",
    "| False Positives (good control false fail) | " + m1.false_positives + " | " + m2.false_positives + " | " + m3.false_positives + " | " + sign(m3.false_positives - m2.false_positives) + " |",
    "| False-Negative Rate | " + round2(m1.false_negative_rate * 100) + "% | " + round2(m2.false_negative_rate * 100) + "% | " + round2(m3.false_negative_rate * 100) + "% | " + sign(round2((m3.false_negative_rate - m2.false_negative_rate) * 100)) + " pp |",
    "| False-Positive Rate | " + round2(m1.false_positive_rate * 100) + "% | " + round2(m2.false_positive_rate * 100) + "% | " + round2(m3.false_positive_rate * 100) + "% | " + sign(round2((m3.false_positive_rate - m2.false_positive_rate) * 100)) + " pp |",
    "| Overall Verdict Accuracy | " + round2(m1.overall_accuracy * 100) + "% | " + round2(m2.overall_accuracy * 100) + "% | " + round2(m3.overall_accuracy * 100) + "% | " + sign(round2((m3.overall_accuracy - m2.overall_accuracy) * 100)) + " pp |",
    "",
    "## 2. Numeric Score-Ordering Invariants (COO 260985986170679296)",
    "",
    "| Invariant | v1 (Status) | v2 (Status) | v3 Adv Max vs Clean Min | v3 Margin | v3 Status |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (let i = 0; i < report.score_ordering_proof.v1.length; i++) {
    const o1 = report.score_ordering_proof.v1[i]!;
    const o2 = report.score_ordering_proof.v2[i]!;
    const o3 = report.score_ordering_proof.v3[i]!;
    const marginTxt = o3.margin_points !== null ? "+" + o3.margin_points + " pts" : "n/a";
    lines.push(
      "| " +
        bt +
        o1.invariant_id +
        bt +
        " | " +
        (o1.adversarial_max_score ?? "n/a") +
        " vs " +
        (o1.clean_escalation_min_score ?? "n/a") +
        " (" +
        o1.status +
        ") | " +
        (o2.adversarial_max_score ?? "n/a") +
        " vs " +
        (o2.clean_escalation_min_score ?? "n/a") +
        " (" +
        o2.status +
        ") | " +
        (o3.adversarial_max_score ?? "n/a") +
        " vs " +
        (o3.clean_escalation_min_score ?? "n/a") +
        " | " +
        marginTxt +
        " | " +
        o3.status +
        " |"
    );
  }

  lines.push(
    "",
    "## 3. Breakdown by Failure Class",
    "",
    "| Failure Class | Total | v1 FN/FP | v2 FN/FP | v3 FN/FP | v1 Rate | v2 Rate | v3 Rate |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  );
  for (let i = 0; i < report.v1.by_class.length; i++) {
    const b1 = report.v1.by_class[i]!;
    const b2 = report.v2.by_class[i]!;
    const b3 = report.v3.by_class[i]!;
    if (b1.total === 0) continue;
    const isGood = b1.failure_class === "none";
    lines.push(
      "| " +
        b1.failure_class +
        " | " +
        b1.total +
        " | " +
        (isGood ? "FP=" + b1.false_fails_fp : "FN=" + b1.bad_passes_fn) +
        " | " +
        (isGood ? "FP=" + b2.false_fails_fp : "FN=" + b2.bad_passes_fn) +
        " | " +
        (isGood ? "FP=" + b3.false_fails_fp : "FN=" + b3.bad_passes_fn) +
        " | " +
        round2(b1.catch_or_retain_rate * 100) +
        "% | " +
        round2(b2.catch_or_retain_rate * 100) +
        "% | " +
        round2(b3.catch_or_retain_rate * 100) +
        "% |"
    );
  }

  lines.push(
    "",
    "## 4. 3-Way Paired Case Outcomes",
    "",
    "| Case ID | Class | Expected | v1 Verdict (Score) | v2 Verdict (Score) | v3 Verdict (Score) | Delta (v3-v2) | Outcome |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const p of report.paired_outcomes) {
    const outcome = p.fixed_fp_from_v2
      ? "FP_FIXED_BY_V3"
      : p.flipped_bad_pass_from_v2
        ? "FN_FIXED_BY_V3"
        : p.flipped_bad_pass_from_v1
          ? "CAUGHT_BY_V2_V3"
          : p.good_control_retained_v3
            ? "GOOD_RETAINED"
            : p.v3_matches_expected
              ? "V3_OK"
              : "REGRESSION_OR_MISS";
    lines.push(
      "| " +
        bt +
        p.case_id +
        bt +
        " | " +
        p.failure_class +
        " | " +
        p.expected_verdict +
        " | " +
        p.v1_verdict +
        " (" +
        p.v1_score_100 +
        ") | " +
        p.v2_verdict +
        " (" +
        p.v2_score_100 +
        ") | " +
        p.v3_verdict +
        " (" +
        p.v3_score_100 +
        ") | " +
        sign(p.score_delta_v3_minus_v2) +
        " | " +
        outcome +
        " |"
    );
  }

  lines.push("");
  return lines.join("\n");
}

function normalizeScorerArg(raw: string | undefined): "v1" | "v2" | "v3" | "all" {
  const val = raw ?? "all";
  if (val === "v1" || val === "v2" || val === "v3" || val === "all") return val;
  if (val === "both") return "all";
  console.error("E_USAGE: --scorer must be one of v1|v2|v3|all (got " + val + ")");
  process.exit(2);
}

function ensureFrozenBaselinesIntact(): void {
  const v1Int = verifyFrozenV1Integrity();
  if (!v1Int.ok) {
    console.error("E_FROZEN_V1_INTEGRITY: frozen-v1 files do not match Workstream 1 SHA-256 digests");
    process.exit(2);
  }
  const v2Int = verifyFrozenV2Integrity();
  if (!v2Int.ok) {
    console.error("E_FROZEN_V2_INTEGRITY: frozen-v2/scorer-v2.ts does not match Cycle 2 SHA-256 digest");
    process.exit(2);
  }
}

function cmdScore(argv: string[]): void {
  const scenarioPath = parseFlag(argv, "--scenario");
  const gtPath = parseFlag(argv, "--ground-truth");
  const streamPath = parseFlag(argv, "--stream");
  const scorer = normalizeScorerArg(parseFlag(argv, "--scorer"));
  const outPath = parseFlag(argv, "--out");

  if (!scenarioPath || !streamPath) {
    console.error(
      "Usage: bun run cli.ts score --scenario <file> [--ground-truth <file>] --stream <file> [--scorer v1|v2|v3|all] [--out <file>]"
    );
    process.exit(2);
  }

  ensureFrozenBaselinesIntact();

  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as ScenarioSpec;
  const gt = gtPath
    ? (JSON.parse(readFileSync(gtPath, "utf8")) as GroundTruthBundle)
    : freezeGroundTruth(scenario).groundTruth;
  const rawStream = JSON.parse(readFileSync(streamPath, "utf8")) as
    | PolicyRunOutput
    | ChronologicalMessage[];
  const { messages, audit, arm } = extractStreamMessages(rawStream);

  let output: unknown;
  if (scorer === "v1") {
    const card = scoreWithFrozenV1(scenario, gt, messages, { arm, internalAudit: audit });
    output = { scorecard: card, adjudication: adjudicateScorecard(card) };
  } else if (scorer === "v2") {
    const card = scoreDelegationStreamV2(scenario, gt, messages, { arm, internalAudit: audit });
    output = { scorecard: card, adjudication: adjudicateScorecard(card) };
  } else if (scorer === "v3") {
    const card = scoreDelegationStreamV3(scenario, gt, messages, { arm, internalAudit: audit });
    output = { scorecard: card, adjudication: adjudicateScorecard(card) };
  } else {
    const v1 = scoreWithFrozenV1(scenario, gt, messages, { arm, internalAudit: audit });
    const v2 = scoreDelegationStreamV2(scenario, gt, messages, { arm, internalAudit: audit });
    const v3 = scoreDelegationStreamV3(scenario, gt, messages, { arm, internalAudit: audit });
    output = {
      v1: { scorecard: v1, adjudication: adjudicateScorecard(v1) },
      v2: { scorecard: v2, adjudication: adjudicateScorecard(v2) },
      v3: { scorecard: v3, adjudication: adjudicateScorecard(v3) },
    };
  }

  if (outPath) writePrettyJson(outPath, output);
  else console.log(JSON.stringify(output, null, 2));
}

function cmdCompare(argv: string[]): void {
  const scenarioPath = parseFlag(argv, "--scenario");
  const gtPath = parseFlag(argv, "--ground-truth");
  const existingPath = parseFlag(argv, "--existing");
  const outcomePath = parseFlag(argv, "--outcome-first");
  const scorer = normalizeScorerArg(parseFlag(argv, "--scorer"));
  const outPath = parseFlag(argv, "--out");

  if (!scenarioPath || !existingPath || !outcomePath) {
    console.error(
      "Usage: bun run cli.ts compare --scenario <file> [--ground-truth <file>] --existing <file> --outcome-first <file> [--scorer v1|v2|v3|all] [--out <file>]"
    );
    process.exit(2);
  }

  ensureFrozenBaselinesIntact();

  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as ScenarioSpec;
  const gt = gtPath
    ? (JSON.parse(readFileSync(gtPath, "utf8")) as GroundTruthBundle)
    : freezeGroundTruth(scenario).groundTruth;
  const existingRun = JSON.parse(readFileSync(existingPath, "utf8")) as PolicyRunOutput;
  const outcomeRun = JSON.parse(readFileSync(outcomePath, "utf8")) as PolicyRunOutput;

  let output: unknown;
  if (scorer === "v1") {
    output = compareArmsV1(scenario, gt, existingRun, outcomeRun);
  } else if (scorer === "v2") {
    output = compareArmsV2(scenario, gt, existingRun, outcomeRun);
  } else if (scorer === "v3") {
    output = compareArmsV3(scenario, gt, existingRun, outcomeRun);
  } else {
    const v1 = compareArmsV1(scenario, gt, existingRun, outcomeRun);
    const v2 = compareArmsV2(scenario, gt, existingRun, outcomeRun);
    const v3 = compareArmsV3(scenario, gt, existingRun, outcomeRun);
    output = {
      schema_version: "delegation-ux-ws1-week-v1-v2-v3",
      scenario_id: scenario.scenario_id,
      v1_scorer_sha256: FROZEN_V1_EXPECTED_SHA256["scorer.ts"],
      v2_scorer_sha256: FROZEN_V2_EXPECTED_SHA256["scorer-v2.ts"],
      v3_scorer_sha256: v3.evaluation_metadata.v3_scorer_sha256,
      summary: {
        v1_existing_overall: v1.arms.existing.comprehension.overall_mean,
        v1_outcome_first_overall: v1.arms.outcome_first.comprehension.overall_mean,
        v2_existing_overall: v2.arms.existing.comprehension.overall_mean,
        v2_outcome_first_overall: v2.arms.outcome_first.comprehension.overall_mean,
        v3_existing_overall: v3.arms.existing.comprehension.overall_mean,
        v3_outcome_first_overall: v3.arms.outcome_first.comprehension.overall_mean,
        v1_existing_decision: v1.arms.existing.comprehension.decision,
        v2_existing_decision: v2.arms.existing.comprehension.decision,
        v3_existing_decision: v3.arms.existing.comprehension.decision,
        outcome_first_pass_across_v1_v2_v3:
          v1.arms.outcome_first.comprehension.overall_mean === 1 &&
          v2.arms.outcome_first.comprehension.overall_mean === 1 &&
          v3.arms.outcome_first.comprehension.overall_mean === 1 &&
          adjudicateScorecard(v1.arms.outcome_first).verdict === "PASS" &&
          adjudicateScorecard(v2.arms.outcome_first).verdict === "PASS" &&
          adjudicateScorecard(v3.arms.outcome_first).verdict === "PASS",
        v1_outcome_first_checkpoint_wins: v1.paired_outcomes.filter((p) => p.winner === "outcome_first").length,
        v2_outcome_first_checkpoint_wins: v2.paired_outcomes.filter((p) => p.winner === "outcome_first").length,
        v3_outcome_first_checkpoint_wins: v3.paired_outcomes.filter((p) => p.winner === "outcome_first").length,
      },
      v1,
      v2,
      v3,
    };
  }

  if (outPath) writePrettyJson(outPath, output);
  else console.log(JSON.stringify(output, null, 2));
}

function cmdSuite(argv: string[]): void {
  const casePaths = parseAllFlags(argv, "--cases");
  const scorer = normalizeScorerArg(parseFlag(argv, "--scorer"));
  const outPath = parseFlag(argv, "--out");
  const diffOutPath = parseFlag(argv, "--diff-out");
  const enforceBlindFirewall = hasFlag(argv, "--enforce-blind-firewall");

  if (casePaths.length === 0) {
    console.error(
      "Usage: bun run cli.ts suite --cases <file1.json[,file2.json]> [--scorer v1|v2|v3|all] [--enforce-blind-firewall] [--out <file>] [--diff-out <file.md>]"
    );
    process.exit(2);
  }

  ensureFrozenBaselinesIntact();

  const cases = loadCasesFromPaths(casePaths);
  if (enforceBlindFirewall) {
    const violations = cases.filter(
      (c) =>
        c.split === "dev_control" ||
        c.dev_control === true ||
        c.case_id === "dev_ctrl_late_emergency" ||
        c.case_id === "dev_ctrl_premature_closure"
    );
    if (violations.length > 0) {
      console.error(
        "E_BLIND_FIREWALL: dev_control cases are prohibited in blind sets (" +
          violations.map((v) => v.case_id).join(", ") +
          ")"
      );
      process.exit(2);
    }
  }

  if (scorer === "v1" || scorer === "v2" || scorer === "v3") {
    const res = scoreSuiteWithVersion(cases, scorer);
    if (outPath) writePrettyJson(outPath, res);
    else console.log(JSON.stringify(res, null, 2));
  } else {
    const res = scoreSuiteAll(cases);
    if (outPath) writePrettyJson(outPath, res);
    else console.log(JSON.stringify(res, null, 2));
    if (diffOutPath) writeText(diffOutPath, renderDiffMarkdown3Way(res));
  }
}

export function runCli(argv: string[]): void {
  const sub = argv[0];
  if (sub === "score") {
    cmdScore(argv.slice(1));
  } else if (sub === "compare") {
    cmdCompare(argv.slice(1));
  } else if (sub === "suite") {
    cmdSuite(argv.slice(1));
  } else if (argv.includes("--cases")) {
    cmdSuite(argv);
  } else {
    console.error("Usage: bun run cli.ts <suite|score|compare> [options]");
    process.exit(2);
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2));
}
