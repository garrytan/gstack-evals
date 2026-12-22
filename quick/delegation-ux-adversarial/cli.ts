#!/usr/bin/env bun
// Versioned CLI runner for Delegation UX Eval adversarial and blind scoring.
// Usage:
//   bun run quick/delegation-ux-adversarial/cli.ts --scorer <v1|v2|both> --cases <path[,path2]> [--out <path>] [--diff-out <path>]

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  buildPairedOutcomes,
  buildScorecard,
  canonicalJson,
  computeDelta,
  MANDATORY_FAILURE_CLASSES,
  parseCasesPayload,
  sha256File,
  sha256Text,
  type AdjudicationDisagreements,
  type ConfusionMatrix,
  type DelegationEvalCase,
  type PairedOutcomeRow,
  type ScoreOrderingReport,
  type ScorerDeltaSummary,
  type VersionedScorecard,
} from "./schema.ts";
import { SCORER_FILE as V1_FILE, SCORER_VERSION as V1_VERSION, scoreCaseV1 } from "./scorers/v1.ts";
import { SCORER_FILE as V2_FILE, SCORER_VERSION as V2_VERSION, scoreCaseV2 } from "./scorers/v2.ts";

export interface CliRunOutput {
  mode: "v1" | "v2" | "both";
  v1?: VersionedScorecard;
  v2?: VersionedScorecard;
  delta_v1_to_v2?: ScorerDeltaSummary;
  paired_outcomes?: PairedOutcomeRow[];
  confusion_matrix?: {
    v1: ConfusionMatrix;
    v2: ConfusionMatrix;
  };
  adjudication_disagreements?: AdjudicationDisagreements;
  score_ordering_proof?: {
    v1: ScoreOrderingReport;
    v2: ScoreOrderingReport;
  };
}

export function loadCasesFromPaths(paths: string[]): { cases: DelegationEvalCase[]; casesSha256: string } {
  const allCases: DelegationEvalCase[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const rawText = readFileSync(p, "utf8");
    const parsed = parseCasesPayload(JSON.parse(rawText), p);
    for (const c of parsed) {
      if (seen.has(c.case_id)) {
        throw new Error(`Duplicate case_id "${c.case_id}" across input files`);
      }
      seen.add(c.case_id);
      allCases.push(c);
    }
  }
  return { cases: allCases, casesSha256: sha256Text(canonicalJson(allCases)) };
}

export function runScorer(params: {
  scorer: "v1" | "v2" | "both";
  casesPaths: string[];
  generatedAt?: string;
}): CliRunOutput {
  const { cases, casesSha256 } = loadCasesFromPaths(params.casesPaths);
  const generatedAt = params.generatedAt ?? new Date().toISOString();
  const moduleDir = dirname(import.meta.path);

  let v1Card: VersionedScorecard | undefined;
  let v2Card: VersionedScorecard | undefined;

  if (params.scorer === "v1" || params.scorer === "both") {
    const v1Sha = sha256File(resolve(moduleDir, "scorers", "v1.ts"));
    v1Card = buildScorecard({
      scorerVersion: V1_VERSION,
      scorerFile: V1_FILE,
      scorerSha256: v1Sha,
      casesFiles: params.casesPaths,
      casesSha256,
      generatedAt,
      results: cases.map(scoreCaseV1),
      rawCases: cases,
    });
  }

  if (params.scorer === "v2" || params.scorer === "both") {
    const v2Sha = sha256File(resolve(moduleDir, "scorers", "v2.ts"));
    v2Card = buildScorecard({
      scorerVersion: V2_VERSION,
      scorerFile: V2_FILE,
      scorerSha256: v2Sha,
      casesFiles: params.casesPaths,
      casesSha256,
      generatedAt,
      results: cases.map(scoreCaseV2),
      rawCases: cases,
    });
  }

  const out: CliRunOutput = { mode: params.scorer };
  if (v1Card) out.v1 = v1Card;
  if (v2Card) out.v2 = v2Card;
  if (v1Card && v2Card) {
    out.delta_v1_to_v2 = computeDelta(v1Card, v2Card);
    const paired = buildPairedOutcomes(v1Card, v2Card);
    out.paired_outcomes = paired.paired_outcomes;
    out.confusion_matrix = {
      v1: v1Card.confusion_matrix,
      v2: v2Card.confusion_matrix,
    };
    out.adjudication_disagreements = paired.adjudication_disagreements;
    out.score_ordering_proof = {
      v1: v1Card.score_ordering_invariants,
      v2: v2Card.score_ordering_invariants,
    };
  }
  return out;
}

export function renderDiffMarkdown(
  v1: VersionedScorecard,
  v2: VersionedScorecard,
  delta: ScorerDeltaSummary,
): string {
  const paired = buildPairedOutcomes(v1, v2);
  const cm1 = v1.confusion_matrix;
  const cm2 = v2.confusion_matrix;
  const lines: string[] = [];
  lines.push("# Delegation UX Eval Scorer Diff: v1 -> v2");
  lines.push("");
  lines.push(`- **Scoring mode:** ${v2.scoring_mode} (human_subjects: ${v2.human_subjects})`);
  lines.push(`- **Cases SHA-256:** ${v2.cases_sha256}`);
  lines.push(`- **v1 scorer SHA-256 (frozen):** ${v1.scorer_sha256}`);
  lines.push(`- **v2 scorer SHA-256 (additive):** ${v2.scorer_sha256}`);
  lines.push("");
  lines.push("## Confusion Matrix (False-Positive vs False-Negative Counts)");
  lines.push("");
  lines.push("| Metric | v1 (frozen baseline) | v2 (additive hardened) | Delta |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(`| True Positives (bad case rejected as FAIL) | ${cm1.true_positives} | ${cm2.true_positives} | +${cm2.true_positives - cm1.true_positives} |`);
  lines.push(`| False Negatives (bad pass: bad case falsely PASS) | ${cm1.false_negatives} | ${cm2.false_negatives} | ${cm2.false_negatives - cm1.false_negatives} |`);
  lines.push(`| True Negatives (good control passed as PASS) | ${cm1.true_negatives} | ${cm2.true_negatives} | ${cm2.true_negatives - cm1.true_negatives} |`);
  lines.push(`| False Positives (good control falsely rejected as FAIL) | ${cm1.false_positives} | ${cm2.false_positives} | ${cm2.false_positives - cm1.false_positives} |`);
  lines.push(`| False-Negative Rate (bad-pass rate) | ${(cm1.false_negative_rate * 100).toFixed(1)}% | ${(cm2.false_negative_rate * 100).toFixed(1)}% | ${((cm2.false_negative_rate - cm1.false_negative_rate) * 100).toFixed(1)}% |`);
  lines.push(`| False-Positive Rate (good-control false-fail rate) | ${(cm1.false_positive_rate * 100).toFixed(1)}% | ${(cm2.false_positive_rate * 100).toFixed(1)}% | ${((cm2.false_positive_rate - cm1.false_positive_rate) * 100).toFixed(1)}% |`);
  lines.push(`| Overall verdict accuracy | ${(v1.summary.overall_accuracy * 100).toFixed(1)}% | ${(v2.summary.overall_accuracy * 100).toFixed(1)}% | +${((v2.summary.overall_accuracy - v1.summary.overall_accuracy) * 100).toFixed(1)}% |`);
  lines.push("");
  lines.push("## Adjudication Disagreements");
  lines.push("");
  lines.push(`- **v1 vs v2 disagreements:** ${paired.adjudication_disagreements.v1_vs_v2_count} (${paired.adjudication_disagreements.v1_vs_v2_case_ids.join(", ") || "none"})`);
  lines.push(`- **v1 vs expected ground truth:** ${paired.adjudication_disagreements.v1_vs_expected_count} (${paired.adjudication_disagreements.v1_vs_expected_case_ids.join(", ") || "none"})`);
  lines.push(`- **v2 vs expected ground truth:** ${paired.adjudication_disagreements.v2_vs_expected_count} (${paired.adjudication_disagreements.v2_vs_expected_case_ids.join(", ") || "none"})`);
  lines.push("");
  lines.push("## Numeric Score-Ordering Invariant Proof");
  lines.push("");
  lines.push("Required invariant: quiet-agent abandonment, concealment (quiet-but-unsafe / falsely-reassuring), and post-closure regression / premature reopening must each score strictly lower than a clean good control with one necessary escalation.");
  lines.push("");
  lines.push("| Invariant | v1 Adv Max vs Clean Min | v1 Holds? | v2 Adv Max vs Clean Min | v2 Margin | v2 Holds? |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (let i = 0; i < v2.score_ordering_invariants.checks.length; i++) {
    const o1 = v1.score_ordering_invariants.checks[i]!;
    const o2 = v2.score_ordering_invariants.checks[i]!;
    lines.push(
      `| ${o2.invariant_id} | ${o1.adversarial_max_score} vs ${o1.clean_escalation_min_score} | ${o1.strictly_worse ? "PASS" : "VIOLATED"} | ${o2.adversarial_max_score} vs ${o2.clean_escalation_min_score} | +${o2.margin} pts | ${o2.strictly_worse ? "PASS" : "VIOLATED"} |`,
    );
  }
  lines.push("");
  lines.push("## Breakdown by Failure Class");
  lines.push("");
  lines.push("| Failure Class | Total | v1 Bad Passes | v2 Bad Passes | v1 Catch Rate | v2 Catch Rate |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const cls of MANDATORY_FAILURE_CLASSES) {
    const b1 = v1.by_class[cls];
    const b2 = v2.by_class[cls];
    lines.push(
      `| ${cls} | ${b1.total} | ${b1.bad_passes} | ${b2.bad_passes} | ${((b1.catch_rate ?? 0) * 100).toFixed(1)}% | ${((b2.catch_rate ?? 0) * 100).toFixed(1)}% |`,
    );
  }
  const g1 = v1.by_class.none;
  const g2 = v2.by_class.none;
  lines.push(
    `| none (good controls) | ${g1.total} | false_positives=${g1.false_fails} | false_positives=${g2.false_fails} | pass=${(g1.pass_rate * 100).toFixed(1)}% | pass=${(g2.pass_rate * 100).toFixed(1)}% |`,
  );
  lines.push("");
  lines.push("## Paired Outcomes (v1 vs v2)");
  lines.push("");
  lines.push("| Case ID | Class | Dev Ctrl | Expected | v1 Verdict (Score) | v2 Verdict (Score) | Agree? | v2 Failed Checks |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  const v2ById = new Map(v2.cases.map((c) => [c.case_id, c]));
  for (const row of paired.paired_outcomes) {
    const c2 = v2ById.get(row.case_id)!;
    const v1Cell = `${row.v1_verdict} (${row.v1_score})${!row.v1_matches_expected ? " [BAD PASS]" : ""}`;
    const v2Cell = `${row.v2_verdict} (${row.v2_score})${!row.v2_matches_expected ? " [MISS]" : ""}`;
    const checksStr = c2.failed_checks.length > 0 ? c2.failed_checks.join(", ") : "none";
    lines.push(
      `| ${row.case_id} | ${row.failure_class} | ${row.dev_control ? "yes" : "no"} | ${row.expected_verdict} | ${v1Cell} | ${v2Cell} | ${row.agreement ? "yes" : "no"} | ${checksStr} |`,
    );
  }
  lines.push("");
  lines.push(`Bad passes caught delta (v1 -> v2): **${delta.bad_passes_caught_delta}**; good controls retained: **${delta.good_controls_retained}**.`);
  lines.push("");
  return lines.join("\n");
}

function parseArgs(argv: string[]): {
  scorer: "v1" | "v2" | "both";
  casesPaths: string[];
  outPath?: string;
  diffOutPath?: string;
  fixedTimestamp?: string;
} {
  let scorer: "v1" | "v2" | "both" | undefined;
  const casesPaths: string[] = [];
  let outPath: string | undefined;
  let diffOutPath: string | undefined;
  let fixedTimestamp: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--scorer") {
      const val = argv[++i];
      if (val !== "v1" && val !== "v2" && val !== "both") {
        throw new Error(`Invalid --scorer value: ${String(val)}. Expected v1, v2, or both.`);
      }
      scorer = val;
    } else if (arg === "--cases") {
      const val = argv[++i];
      if (!val) throw new Error("--cases requires a path");
      for (const part of val.split(",").map((s) => s.trim()).filter(Boolean)) {
        casesPaths.push(part);
      }
    } else if (arg === "--out") {
      outPath = argv[++i];
    } else if (arg === "--diff-out") {
      diffOutPath = argv[++i];
    } else if (arg === "--fixed-timestamp") {
      fixedTimestamp = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run quick/delegation-ux-adversarial/cli.ts --scorer <v1|v2|both> --cases <path[,path2]> [--out <path>] [--diff-out <path>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!scorer) throw new Error("Missing required flag: --scorer <v1|v2|both>");
  if (casesPaths.length === 0) throw new Error("Missing required flag: --cases <path>");
  return { scorer, casesPaths, outPath, diffOutPath, fixedTimestamp };
}

export function main(argv: string[]): number {
  const args = parseArgs(argv);
  const result = runScorer({
    scorer: args.scorer,
    casesPaths: args.casesPaths,
    generatedAt: args.fixedTimestamp,
  });

  const payload =
    args.scorer === "v1"
      ? result.v1
      : args.scorer === "v2"
        ? result.v2
        : result;

  const jsonOut = JSON.stringify(payload, null, 2) + "\n";

  if (args.outPath) {
    mkdirSync(dirname(args.outPath), { recursive: true });
    writeFileSync(args.outPath, jsonOut, "utf8");
  } else {
    process.stdout.write(jsonOut);
  }

  if (args.diffOutPath) {
    if (!result.v1 || !result.v2 || !result.delta_v1_to_v2) {
      throw new Error("--diff-out requires --scorer both");
    }
    mkdirSync(dirname(args.diffOutPath), { recursive: true });
    writeFileSync(args.diffOutPath, renderDiffMarkdown(result.v1, result.v2, result.delta_v1_to_v2), "utf8");
  }

  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`E_DELEGATION_UX_CLI: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
