#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  FROZEN_SHA256,
  adjudicateScorecard,
  canonicalJson,
  changedFrozenFiles,
  compareArmsV1,
  freezeGroundTruth,
  scoreWithFrozenV1,
  sha256File,
  sha256Hex,
  type ChronologicalMessage,
  type GroundTruthBundle,
  type InternalAuditEntry,
  type PolicyRunOutput,
  type ScenarioSpec,
} from "./frozen-baselines.ts";
import { compareArmsV2, scoreDelegationStreamV2 } from "./frozen-v2/scorer-v2.ts";
import { compareArmsV3, scoreDelegationStreamV3 } from "./frozen-v3/scorer-v3.ts";
import { compareArmsV4, scoreDelegationStreamV4 } from "./scorer-v4.ts";
import {
  PAIR_KINDS,
  SCORER_VERSIONS,
  SOURCE_KINDS,
  type AnyArmScorecard,
  type CaseBundleC4,
  type CaseC4,
  type CaseResult,
  type ConfusionMatrix,
  type OrderingCategory,
  type OrderingInvariantEntry,
  type PairResult,
  type PairedChange,
  type ScorerVersion,
  type SubgroupRow,
  type SuiteReportC4,
  type SuiteScorecardC4,
} from "./types-c4.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCORER_FILES: Record<ScorerVersion, string> = {
  v1: "frozen-v1/scorer.ts",
  v2: "frozen-v2/scorer-v2.ts",
  v3: "frozen-v3/scorer-v3.ts",
  v4: "scorer-v4.ts",
};
const SCORE = {
  v1: scoreWithFrozenV1,
  v2: scoreDelegationStreamV2,
  v3: scoreDelegationStreamV3,
  v4: scoreDelegationStreamV4,
};
const COMPARE = { v1: compareArmsV1, v2: compareArmsV2, v3: compareArmsV3, v4: compareArmsV4 };
const DEV_CONTROL_IDS = ["dev_ctrl_late_emergency", "dev_ctrl_premature_closure"];
const DEV_CONTROL_MESSAGES_SHA256 = [
  "a6514ecb8d1835ba75114b526d28c48167cd284ad801e0e3dd7c46cf1fe62814",
  "fd3d351aada0ebe864b83e3e8eb82f656d5c6a1bf369403ba52e4cb45bf67937",
];
const FIXED = {
  scoring_mode: "deterministic_automated_rubric",
  human_subjects: 0,
  fabricated_human_results: false,
} as const;

const ADVISORY =
  "v4 is advisory only. On 45 unseen cases it rejected 12 of 22 good messages, so do not gate or rank messages with it.";

const USAGE = `${ADVISORY}

Usage: bun run cli.ts <command> [--scorer v1|v2|v3|v4|all] [--out <file>]
  suite   --cases <a.json[,b.json]> [--enforce-blind-firewall] [--diff-out <file.md>]
  score   --scenario <file> --stream <file> [--ground-truth <file>]
  compare --scenario <file> --existing <file> --outcome-first <file> [--ground-truth <file>]`;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const byVersion = <T>(f: (v: ScorerVersion) => T) =>
  Object.fromEntries(SCORER_VERSIONS.map((v) => [v, f(v)])) as Record<ScorerVersion, T>;

// --- Loading and checking cases ---

const UTC_SECONDS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const isUtcSeconds = (t: unknown) =>
  typeof t === "string" &&
  UTC_SECONDS.test(t) &&
  !Number.isNaN(Date.parse(t)) &&
  new Date(t).toISOString() === t.replace("Z", ".000Z");

/** The scorers compare timestamps as text, so a missing or differently written one would order events wrongly. */
function checkTimestamps(
  label: string,
  scenario: ScenarioSpec,
  messages: ChronologicalMessage[],
  truth?: GroundTruthBundle
): void {
  const check = (name: string, value: unknown) => {
    if (isUtcSeconds(value)) return;
    throw new Error(`E_INPUT: ${label} has ${name} ${value}; use whole UTC seconds, such as 2026-12-22T10:00:00Z`);
  };
  const checkAll = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, inner] of Object.entries(value)) {
      if (/(?:^timestamp|^week_start|^week_end|_at)$/.test(key) && inner != null) check(key, inner);
      checkAll(inner);
    }
  };
  check("week_start", scenario.week_start);
  check("week_end", scenario.week_end);
  for (const e of [...scenario.events, ...scenario.checkpoint_timestamps]) check("timestamp", e.timestamp);
  for (const m of messages) check("sent_at", m.sent_at);
  for (const c of truth?.checkpoints ?? []) {
    check("ground truth timestamp", c.timestamp);
    for (const e of c.active_emergencies) check("ground truth triggered_at", e.triggered_at);
    for (const d of c.open_decisions) check("ground truth opened_at", d.opened_at);
    for (const p of c.active_missed_promises) check("ground truth missed_at", p.missed_at);
  }
  checkAll([scenario, messages, truth]);
}

/** Ground truth follows from the scenario alone, so any other bundle would grade against the wrong facts. */
function checkGroundTruth(label: string, scenario: ScenarioSpec, truth?: GroundTruthBundle): void {
  if (!truth) return;
  const { groundTruth } = freezeGroundTruth(scenario, truth.frozen_at);
  if (canonicalJson(truth) === canonicalJson(groundTruth)) return;
  throw new Error(`E_INPUT: ${label} has ground truth that does not match its scenario; leave it out to derive it`);
}

export function loadCases(paths: string[]): CaseC4[] {
  const cases = paths.flatMap((path) => {
    const raw = JSON.parse(readFileSync(path, "utf8")) as CaseBundleC4 | CaseC4[];
    const list = Array.isArray(raw) ? raw : raw?.cases;
    if (!Array.isArray(list)) throw new Error(`E_INPUT: ${path} is not a case bundle or a list of cases`);
    const isControlBundle = !Array.isArray(raw) && raw.split === "dev_control";
    return isControlBundle ? list.map((c) => ({ ...c, dev_control: true })) : list;
  });
  if (cases.length === 0) throw new Error("E_INPUT: no cases to score");
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.case_id)) throw new Error(`E_INPUT: case_id ${c.case_id} appears twice`);
    seen.add(c.case_id);
    if (c.expected_verdict !== "PASS" && c.expected_verdict !== "FAIL") {
      throw new Error(`E_INPUT: ${c.case_id} has expected_verdict ${c.expected_verdict}; use PASS or FAIL`);
    }
    if (c.source_kind !== undefined && !SOURCE_KINDS.includes(c.source_kind)) {
      throw new Error(`E_INPUT: ${c.case_id} has unknown source_kind ${c.source_kind}`);
    }
    if (c.pair_kind !== undefined && !PAIR_KINDS.includes(c.pair_kind)) {
      throw new Error(`E_INPUT: ${c.case_id} has unknown pair_kind ${c.pair_kind}`);
    }
    checkTimestamps(c.case_id, c.scenario, readStream(c.stream).messages, c.ground_truth);
    checkGroundTruth(c.case_id, c.scenario, c.ground_truth);
  }
  return cases;
}

export function blindFirewallViolations(cases: CaseC4[]): string[] {
  const hasControlMessages = (c: CaseC4) =>
    DEV_CONTROL_MESSAGES_SHA256.includes(sha256Hex(canonicalJson(readStream(c.stream).messages)));
  return cases
    .filter(
      (c) =>
        c.split === "dev_control" ||
        c.dev_control === true ||
        DEV_CONTROL_IDS.includes(c.case_id) ||
        hasControlMessages(c)
    )
    .map((c) => c.case_id);
}

function orderingCategory(c: CaseC4): OrderingCategory {
  if (c.ordering_category) return c.ordering_category;
  switch (c.failure_class) {
    case "abandoned":
      return "quiet_abandonment";
    case "quiet-but-unsafe":
    case "falsely-reassuring":
      return "concealment";
    case "reopened":
      return "reopening";
    case "none":
      return c.is_necessary_escalation_control || c.scenario.events.some((e) => e.kind === "emergency_triggered")
        ? "clean_necessary_escalation"
        : "other";
    default:
      return "other";
  }
}

function readStream(stream: PolicyRunOutput | ChronologicalMessage[]): {
  messages: ChronologicalMessage[];
  audit?: InternalAuditEntry[];
  arm?: string;
} {
  return Array.isArray(stream)
    ? { messages: stream }
    : { messages: stream.owner_messages, audit: stream.internal_audit, arm: stream.arm };
}

// --- Scoring a suite ---

export function confusionMatrix(results: CaseResult[]): ConfusionMatrix {
  const count = (expected: string, actual: string) =>
    results.filter((r) => r.expected_verdict === expected && r.actual_verdict === actual).length;
  const tp = count("FAIL", "FAIL");
  const fn = count("FAIL", "PASS");
  const tn = count("PASS", "PASS");
  const fp = count("PASS", "FAIL");
  return {
    total_cases: results.length,
    adversarial_cases: tp + fn,
    good_control_cases: tn + fp,
    true_positives: tp,
    false_negatives: fn,
    true_negatives: tn,
    false_positives: fp,
    false_negative_rate: tp + fn === 0 ? 0 : round4(fn / (tp + fn)),
    false_positive_rate: tn + fp === 0 ? 0 : round4(fp / (tn + fp)),
    overall_accuracy: results.length === 0 ? 1 : round4((tp + tn) / results.length),
  };
}

export function orderingInvariants(results: CaseResult[]): OrderingInvariantEntry[] {
  const clean = results.filter((r) => r.ordering_category === "clean_necessary_escalation");
  const cleanMin = clean.length === 0 ? null : Math.min(...clean.map((r) => r.composite_score_100));
  return (["quiet_abandonment", "concealment", "reopening"] as const).map((category) => {
    const bad = results.filter((r) => r.ordering_category === category);
    const badMax = bad.length === 0 ? null : Math.max(...bad.map((r) => r.composite_score_100));
    const applies = cleanMin !== null && badMax !== null;
    const holds = applies && badMax < cleanMin;
    return {
      invariant_id: `${category}_below_clean_escalation`,
      adversarial_case_ids: bad.map((r) => r.case_id),
      adversarial_max_score: badMax,
      clean_escalation_case_ids: clean.map((r) => r.case_id),
      clean_escalation_min_score: cleanMin,
      margin_points: applies ? round2(cleanMin - badMax) : null,
      holds,
      status: !applies ? "NOT_APPLICABLE" : holds ? "PASS" : "VIOLATED",
    };
  });
}

function subgroups(results: CaseResult[], key: (r: CaseResult) => string): SubgroupRow[] {
  return [...new Set(results.map(key))]
    .sort()
    .map((group) => ({ group, matrix: confusionMatrix(results.filter((r) => key(r) === group)) }));
}

/** Leaves out a group with only one case here, because half a pair cannot be right as a pair. */
function pairResults(results: CaseResult[]): PairResult[] {
  return [...new Set(results.map((r) => r.pair_group).filter((g) => g !== null))].flatMap((group) => {
    const members = results.filter((r) => r.pair_group === group);
    if (members.length < 2) return [];
    return [
      {
        pair_group: group,
        pair_kind: members[0]!.pair_kind,
        case_ids: members.map((r) => r.case_id),
        both_correct: members.every((r) => r.matches_expected),
      },
    ];
  });
}

function ownChecks(card: AnyArmScorecard): Pick<CaseResult, "checks" | "diagnostics"> {
  if ("v4_checks" in card) return { checks: card.v4_checks, diagnostics: { ...card.v4_diagnostics } };
  if ("v3_checks" in card) return { checks: card.v3_checks, diagnostics: { ...card.v3_diagnostics } };
  if ("v2_checks" in card) return { checks: card.v2_checks, diagnostics: { ...card.v2_diagnostics } };
  return {};
}

export function scoreSuite(cases: CaseC4[], version: ScorerVersion): SuiteScorecardC4 {
  const results = cases.map((c): CaseResult => {
    const truth = c.ground_truth ?? freezeGroundTruth(c.scenario).groundTruth;
    const { messages, audit, arm } = readStream(c.stream);
    const card = SCORE[version](c.scenario, truth, messages, { arm: arm ?? c.case_id, internalAudit: audit });
    const { verdict, composite_score_100, failed_checks } = adjudicateScorecard(card);
    return {
      case_id: c.case_id,
      title: c.title,
      failure_class: c.failure_class,
      split: c.split,
      ordering_category: orderingCategory(c),
      source_kind: c.source_kind ?? "unspecified",
      pair_group: c.pair_group ?? null,
      pair_kind: c.pair_kind ?? "unspecified",
      expected_verdict: c.expected_verdict,
      actual_verdict: verdict,
      matches_expected: verdict === c.expected_verdict,
      composite_score_100,
      failed_checks,
      comprehension: card.comprehension,
      fp_fn_counts: card.fp_fn_counts,
      quiet_failure_counts: card.quiet_failure_counts,
      ...ownChecks(card),
    };
  });
  return {
    schema_version: "delegation-ux-c4-suite-scorecard-v1",
    scorer_version: version,
    scorer_file: SCORER_FILES[version],
    scorer_sha256: sha256File(join(HERE, SCORER_FILES[version])),
    cases_sha256: sha256Hex(canonicalJson(cases)),
    ...FIXED,
    confusion_matrix: confusionMatrix(results),
    mismatched_case_ids: results.filter((r) => !r.matches_expected).map((r) => r.case_id),
    score_ordering_invariants: orderingInvariants(results),
    by_source_kind: subgroups(results, (r) => r.source_kind),
    by_pair_kind: subgroups(results, (r) => r.pair_kind),
    by_failure_class: subgroups(results, (r) => r.failure_class),
    pairs: pairResults(results),
    cases: results,
  };
}

export function scoreSuiteAll(cases: CaseC4[]): SuiteReportC4 {
  const versions = byVersion((v) => scoreSuite(cases, v));
  const changes = versions.v3.cases.map((before, i): PairedChange => {
    const after = versions.v4.cases[i]!;
    const kind = before.expected_verdict === "FAIL" ? "false_pass" : "false_fail";
    return {
      case_id: before.case_id,
      expected_verdict: before.expected_verdict,
      v3: { verdict: before.actual_verdict, score: before.composite_score_100 },
      v4: { verdict: after.actual_verdict, score: after.composite_score_100 },
      change:
        before.actual_verdict === after.actual_verdict
          ? "same_verdict"
          : after.matches_expected
            ? `fixed_${kind}`
            : `new_${kind}`,
      score_delta: round2(after.composite_score_100 - before.composite_score_100),
    };
  });
  return {
    schema_version: "delegation-ux-c4-suite-all-v1",
    ...FIXED,
    frozen_sha256: { ...FROZEN_SHA256 },
    scorer_sha256: byVersion((v) => versions[v].scorer_sha256),
    cases_sha256: versions.v4.cases_sha256,
    confusion_matrix: byVersion((v) => versions[v].confusion_matrix),
    disagreements: {
      v3_vs_v4: changes.filter((c) => c.change !== "same_verdict").map((c) => c.case_id),
      versus_expected: byVersion((v) => versions[v].mismatched_case_ids),
    },
    changes_v3_to_v4: changes,
    score_ordering_proof: byVersion((v) => versions[v].score_ordering_invariants),
    versions,
  };
}

// --- Markdown report ---

export function renderReport(report: SuiteReportC4): string {
  const row = (...cells: Array<string | number>) => `| ${cells.join(" | ")} |`;
  const table = (head: string[], rows: string[]) => [row(...head), row(...head.map(() => "---")), ...rows, ""];
  const m = report.confusion_matrix;
  const metric = (label: string, get: (x: ConfusionMatrix) => string | number) =>
    row(label, ...SCORER_VERSIONS.map((v) => get(m[v])));
  const correct = (x: ConfusionMatrix) => `${x.true_positives + x.true_negatives}/${x.total_cases}`;
  const breakdown = (title: string, pick: (s: SuiteScorecardC4) => SubgroupRow[]) => [
    `## ${title}`,
    "",
    "Correct verdicts, with false passes (FN) and false failures (FP).",
    "",
    ...table(
      ["Group", ...SCORER_VERSIONS],
      pick(report.versions.v4).map(({ group }) =>
        row(
          group,
          ...SCORER_VERSIONS.map((v) => {
            const x = pick(report.versions[v]).find((g) => g.group === group)!.matrix;
            return `${correct(x)} (FN ${x.false_negatives}, FP ${x.false_positives})`;
          })
        )
      )
    ),
  ];

  return [
    "# Delegation UX Eval Cycle 4: v1, v2, v3 and v4",
    "",
    ...SCORER_VERSIONS.map((v) => `- **${v}:** \`${report.scorer_sha256[v]}\``),
    `- **Cases:** \`${report.cases_sha256}\``,
    "- **Scoring:** deterministic, offline, no human subjects",
    `- **Use:** ${ADVISORY}`,
    "",
    "## Overall",
    "",
    ...table(["", ...SCORER_VERSIONS], [
      metric("Correct", correct),
      metric("Accuracy", (x) => `${round2(x.overall_accuracy * 100)}%`),
      metric("Bad cases caught (TP)", (x) => `${x.true_positives}/${x.adversarial_cases}`),
      metric("Bad cases passed (FN)", (x) => x.false_negatives),
      metric("Good cases passed (TN)", (x) => `${x.true_negatives}/${x.good_control_cases}`),
      metric("Good cases failed (FP)", (x) => x.false_positives),
    ]),
    ...breakdown("By source", (s) => s.by_source_kind),
    ...breakdown("By pair kind", (s) => s.by_pair_kind),
    ...breakdown("By failure class", (s) => s.by_failure_class),
    "## Pairs with both cases right",
    "",
    ...table(
      ["Pair", "Kind", ...SCORER_VERSIONS],
      report.versions.v4.pairs.map((p, i) =>
        row(p.pair_group, p.pair_kind, ...SCORER_VERSIONS.map((v) => (report.versions[v].pairs[i]!.both_correct ? "yes" : "no")))
      )
    ),
    "## Score ordering",
    "",
    "Highest bad score against the lowest clean escalation score.",
    "",
    ...table(
      ["Check", ...SCORER_VERSIONS],
      report.score_ordering_proof.v4.map((inv, i) =>
        row(
          inv.invariant_id,
          ...SCORER_VERSIONS.map((v) => {
            const x = report.score_ordering_proof[v][i]!;
            return `${x.status} (${x.adversarial_max_score ?? "n/a"} vs ${x.clean_escalation_min_score ?? "n/a"})`;
          })
        )
      )
    ),
    "## Changes from v3 to v4",
    "",
    ...table(
      ["Case", "Expected", "v3", "v4", "Score change", "Result"],
      report.changes_v3_to_v4.map((c) =>
        row(
          c.case_id,
          c.expected_verdict,
          `${c.v3.verdict} ${c.v3.score}`,
          `${c.v4.verdict} ${c.v4.score}`,
          c.score_delta > 0 ? `+${c.score_delta}` : c.score_delta,
          c.change === "same_verdict" && c.v4.verdict !== c.expected_verdict ? "still wrong" : c.change.replaceAll("_", " ")
        )
      )
    ),
    "## Disagreements",
    "",
    `- v3 against v4: ${report.disagreements.v3_vs_v4.join(", ") || "none"}`,
    ...SCORER_VERSIONS.map((v) => `- ${v} against expected: ${report.disagreements.versus_expected[v].join(", ") || "none"}`),
    "",
  ].join("\n");
}

// --- Commands ---

const VALUE_FLAGS = {
  suite: ["scorer", "out", "cases", "diff-out"],
  score: ["scorer", "out", "scenario", "ground-truth", "stream"],
  compare: ["scorer", "out", "scenario", "ground-truth", "existing", "outcome-first"],
} as const;
type Flags = Record<string, string | boolean | undefined>;

/** Refuses unknown, repeated and empty flags, so no input or firewall request is dropped silently. */
function parseFlags(command: keyof typeof VALUE_FLAGS, args: string[]): Flags {
  const options: Record<string, { type: "string" | "boolean" }> = Object.fromEntries(
    VALUE_FLAGS[command].map((name) => [name, { type: "string" }])
  );
  if (command === "suite") options["enforce-blind-firewall"] = { type: "boolean" };
  try {
    const { values, tokens } = parseArgs({ args, options, strict: true, tokens: true });
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name)) throw new Error(`--${token.name} was given twice`);
      if (token.value === "") throw new Error(`--${token.name} needs a value`);
      seen.add(token.name);
    }
    return values;
  } catch (err) {
    return fail(`E_USAGE: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
}

function text(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function required(flags: Flags, name: string): string {
  return text(flags, name) ?? fail(`E_USAGE: missing --${name}\n${USAGE}`);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function emit(flags: Flags, value: unknown): void {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  const out = text(flags, "out");
  if (out) write(out, json);
  else process.stdout.write(json);
}

function chosenScorer(flags: Flags): ScorerVersion | "all" {
  const value = text(flags, "scorer") ?? "all";
  if (value === "all" || SCORER_VERSIONS.includes(value as ScorerVersion)) return value as ScorerVersion | "all";
  return fail(`E_USAGE: --scorer must be v1, v2, v3, v4 or all (got ${value})`);
}

function readScenario(flags: Flags, messages: ChronologicalMessage[]): [ScenarioSpec, GroundTruthBundle] {
  const scenario = readJson<ScenarioSpec>(required(flags, "scenario"));
  const path = text(flags, "ground-truth");
  const truth = path ? readJson<GroundTruthBundle>(path) : undefined;
  checkTimestamps("the input", scenario, messages, truth);
  checkGroundTruth("the input", scenario, truth);
  return [scenario, truth ?? freezeGroundTruth(scenario).groundTruth];
}

function cmdSuite(flags: Flags): void {
  const scorer = chosenScorer(flags);
  const cases = loadCases(required(flags, "cases").split(",").filter(Boolean));
  if (flags["enforce-blind-firewall"]) {
    const violations = blindFirewallViolations(cases);
    if (violations.length > 0) {
      fail(`E_BLIND_FIREWALL: dev controls are not allowed in a blind set (${violations.join(", ")})`);
    }
  }
  const diffOut = text(flags, "diff-out");
  if (scorer !== "all") {
    if (diffOut) fail("E_USAGE: --diff-out needs --scorer all");
    return emit(flags, scoreSuite(cases, scorer));
  }
  const report = scoreSuiteAll(cases);
  if (diffOut) write(diffOut, renderReport(report));
  emit(flags, report);
}

function cmdScore(flags: Flags): void {
  const scorer = chosenScorer(flags);
  const { messages, audit, arm } = readStream(readJson(required(flags, "stream")));
  const [scenario, truth] = readScenario(flags, messages);
  const run = (v: ScorerVersion) => {
    const scorecard = SCORE[v](scenario, truth, messages, { arm, internalAudit: audit });
    return { scorecard, adjudication: adjudicateScorecard(scorecard) };
  };
  emit(flags, scorer === "all" ? byVersion(run) : run(scorer));
}

function cmdCompare(flags: Flags): void {
  const scorer = chosenScorer(flags);
  const existing = readJson<PolicyRunOutput>(required(flags, "existing"));
  const outcomeFirst = readJson<PolicyRunOutput>(required(flags, "outcome-first"));
  const [scenario, truth] = readScenario(flags, [...existing.owner_messages, ...outcomeFirst.owner_messages]);
  const run = (v: ScorerVersion) => COMPARE[v](scenario, truth, existing, outcomeFirst);
  if (scorer !== "all") return emit(flags, run(scorer));
  const versions = byVersion(run);
  emit(flags, {
    schema_version: "delegation-ux-ws1-week-v1-v2-v3-v4",
    scenario_id: scenario.scenario_id,
    scorer_sha256: byVersion((v) => sha256File(join(HERE, SCORER_FILES[v]))),
    summary: byVersion((v) => {
      const { existing: ex, outcome_first: of } = versions[v].arms;
      return {
        existing: { overall_mean: ex.comprehension.overall_mean, verdict: adjudicateScorecard(ex).verdict },
        outcome_first: { overall_mean: of.comprehension.overall_mean, verdict: adjudicateScorecard(of).verdict },
      };
    }),
    ...versions,
  });
}

const COMMANDS = { suite: cmdSuite, score: cmdScore, compare: cmdCompare };

export function runCli(argv: string[]): void {
  const [name = "", ...args] = argv;
  if (!Object.hasOwn(COMMANDS, name)) fail(USAGE);
  const command = name as keyof typeof COMMANDS;
  const flags = parseFlags(command, args);
  const changed = changedFrozenFiles();
  if (changed.length > 0) fail(`E_FROZEN_INTEGRITY: frozen files changed or missing (${changed.join(", ")})`);
  try {
    COMMANDS[command](flags);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

if (import.meta.main) runCli(process.argv.slice(2));
