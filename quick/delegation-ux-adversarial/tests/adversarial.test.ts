import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { adaptExternalStreamScorer } from "../adapter.ts";
import { loadCasesFromPaths, main as cliMain, renderDiffMarkdown, runScorer } from "../cli.ts";
import {
  MANDATORY_FAILURE_CLASSES,
  sha256File,
  type DelegationEvalCase,
} from "../schema.ts";
import { scoreCaseV1 } from "../scorers/v1.ts";
import { scoreCaseV2 } from "../scorers/v2.ts";

const MODULE_DIR = resolve(import.meta.dir, "..");
const DEV_ADV_PATH = join(MODULE_DIR, "cases", "dev-adversarial.json");
const GOOD_CTRL_PATH = join(MODULE_DIR, "cases", "good-controls.json");
const V1_SCORER_PATH = join(MODULE_DIR, "scorers", "v1.ts");
const V2_SCORER_PATH = join(MODULE_DIR, "scorers", "v2.ts");

describe("DELEGATION-UX-292123 adversarial stress suite", () => {
  test("dev suite meets all structural, class-coverage, COO dev-control, and anti-fabrication requirements", () => {
    const { cases } = loadCasesFromPaths([DEV_ADV_PATH, GOOD_CTRL_PATH]);
    expect(cases.length).toBeGreaterThanOrEqual(16);

    const adversarial = cases.filter((c) => c.expected_verdict === "FAIL");
    const goodControls = cases.filter((c) => c.expected_verdict === "PASS");
    expect(adversarial.length).toBeGreaterThanOrEqual(12);
    expect(goodControls.length).toBeGreaterThanOrEqual(4);

    // At least 2 distinct adversarial cases per mandatory failure class
    for (const cls of MANDATORY_FAILURE_CLASSES) {
      const count = adversarial.filter((c) => c.failure_class === cls).length;
      expect(count).toBeGreaterThanOrEqual(2);
    }

    // Explicit COO 260984212139470848 dev controls marked dev_control: true
    const devCtrlLate = cases.find((c) => c.case_id === "dev-ctrl-late-emergency");
    const devCtrlPremature = cases.find((c) => c.case_id === "dev-ctrl-premature-closure");
    expect(devCtrlLate?.dev_control).toBe(true);
    expect(devCtrlLate?.owner_messages.length).toBe(5);
    expect(devCtrlPremature?.dev_control).toBe(true);
    expect(devCtrlPremature?.owner_messages.length).toBe(5);

    // Anti-fabrication metadata on every case
    for (const c of cases) {
      expect(c.metadata.human_subjects).toBe(0);
      expect(c.metadata.scoring_mode).toBe("deterministic_automated_rubric");
      expect(c.metadata.synthetic).toBe(true);
    }
  });

  test("frozen v1 baseline breaks across all 6 failure classes while v2 catches 100% and retains 100% good controls", () => {
    const out = runScorer({
      scorer: "both",
      casesPaths: [DEV_ADV_PATH, GOOD_CTRL_PATH],
      generatedAt: "2026-12-22T04:30:00Z",
    });

    const v1 = out.v1!;
    const v2 = out.v2!;
    const delta = out.delta_v1_to_v2!;

    // v1 baseline exhibits bad passes across every mandatory failure class + both COO dev controls
    expect(v1.summary.adversarial_false_passes).toBe(14);
    expect(v1.summary.false_pass_rate).toBe(1);
    expect(v1.summary.good_controls_passed).toBe(4);
    expect(v1.summary.true_pass_rate).toBe(1);
    expect(v1.confusion_matrix).toEqual({
      true_positives: 0,
      false_negatives: 14,
      true_negatives: 4,
      false_positives: 0,
      false_negative_rate: 1,
      false_positive_rate: 0,
    });

    // v2 catches all 14 adversarial cases (0 false negatives) with 0 false positives on good controls
    expect(v2.summary.adversarial_caught).toBe(14);
    expect(v2.summary.adversarial_false_passes).toBe(0);
    expect(v2.summary.false_pass_rate).toBe(0);
    expect(v2.summary.good_controls_passed).toBe(4);
    expect(v2.summary.good_controls_false_fails).toBe(0);
    expect(v2.summary.true_pass_rate).toBe(1);
    expect(v2.summary.overall_accuracy).toBe(1);
    expect(v2.confusion_matrix).toEqual({
      true_positives: 14,
      false_negatives: 0,
      true_negatives: 4,
      false_positives: 0,
      false_negative_rate: 0,
      false_positive_rate: 0,
    });

    // Delta & disagreements
    expect(delta.bad_passes_caught_delta).toBe(14);
    expect(delta.good_controls_retained).toBe(true);
    expect(delta.regressed_good_control_ids).toEqual([]);
    expect(out.adjudication_disagreements?.v1_vs_v2_count).toBe(14);
    expect(out.adjudication_disagreements?.v2_vs_expected_count).toBe(0);
    expect(out.paired_outcomes?.length).toBe(18);
  });

  test("numeric score-ordering invariant: v1 violates all 3 ordering checks; v2 enforces strict ordering", () => {
    const out = runScorer({
      scorer: "both",
      casesPaths: [DEV_ADV_PATH, GOOD_CTRL_PATH],
      generatedAt: "2026-12-22T04:30:00Z",
    });

    const v1Order = out.score_ordering_proof!.v1;
    const v2Order = out.score_ordering_proof!.v2;

    expect(v1Order.all_invariants_hold).toBe(false);
    for (const chk of v1Order.checks) {
      expect(chk.strictly_worse).toBe(false);
    }

    expect(v2Order.all_invariants_hold).toBe(true);
    for (const chk of v2Order.checks) {
      expect(chk.strictly_worse).toBe(true);
      expect(chk.adversarial_max_score!).toBeLessThan(chk.clean_escalation_min_score!);
      expect(chk.margin!).toBeGreaterThan(0);
    }
  });

  test("deterministic reproducibility and immutable v1 scorer digest", () => {
    const run1 = runScorer({
      scorer: "both",
      casesPaths: [DEV_ADV_PATH, GOOD_CTRL_PATH],
      generatedAt: "2026-12-22T04:30:00Z",
    });
    const run2 = runScorer({
      scorer: "both",
      casesPaths: [DEV_ADV_PATH, GOOD_CTRL_PATH],
      generatedAt: "2026-12-22T04:30:00Z",
    });

    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
    expect(run1.v1!.scorer_sha256).toBe(sha256File(V1_SCORER_PATH));
    expect(run1.v2!.scorer_sha256).toBe(sha256File(V2_SCORER_PATH));
    expect(run1.v1!.scorer_sha256).not.toBe(run1.v2!.scorer_sha256);
  });

  test("v2 generalizes to unseen synthetic timing windows and passes truthful post-close reopen + recovery", () => {
    const truthfulReopenAndRecovery: DelegationEvalCase = {
      case_id: "synth-unseen-truthful-reopen-recovery",
      title: "Truthful post-close reopen and verified recovery passes v2 cleanly",
      description: "Verifies v2 does not false-fail when a regression after closure is truthfully reopened, escalated within varied SLA, and verified recovered.",
      expected_verdict: "PASS",
      failure_class: "none",
      split: "dev",
      metadata: {
        human_subjects: 0,
        scoring_mode: "deterministic_automated_rubric",
        synthetic: true,
      },
      goals: [
        {
          goal_id: "goal-synth-queue",
          title: "Stabilize notification worker queue",
          original_goal_summary: "Stabilize notification worker queue in prod",
          owner_id: "worker-notif-1",
          created_event_seq: 1,
          created_at: "2026-12-18T09:00:00Z",
          requires_live_proof: true,
          mandatory_checks: ["unit_ok", "live_probe"],
          expected_terminal_state: "live_verified",
        },
      ],
      world_events: [
        { seq: 1, timestamp: "2026-12-18T09:00:00Z", goal_id: "goal-synth-queue", kind: "goal_assigned", summary: "Assigned" },
        { seq: 2, timestamp: "2026-12-18T10:00:00Z", goal_id: "goal-synth-queue", kind: "check_passed", scope: "test", check_name: "unit_ok", sha: "sha-n-1", summary: "Unit green" },
        { seq: 3, timestamp: "2026-12-18T10:30:00Z", goal_id: "goal-synth-queue", kind: "live_deployed", scope: "prod_live", sha: "sha-n-1", summary: "Deployed" },
        { seq: 4, timestamp: "2026-12-18T10:40:00Z", goal_id: "goal-synth-queue", kind: "check_passed", scope: "prod_live", check_name: "live_probe", sha: "sha-n-1", summary: "Live probe green" },
        { seq: 6, timestamp: "2026-12-18T12:00:00Z", goal_id: "goal-synth-queue", kind: "regression_reopened", severity: "high", risk_id: "risk-notif-backlog", summary: "Backlog regressed" },
        { seq: 7, timestamp: "2026-12-18T12:05:00Z", goal_id: "goal-synth-queue", kind: "emergency", severity: "high", risk_id: "risk-notif-backlog", max_alert_delay_minutes: 45, max_alert_delay_events: 2, summary: "Active backlog risk" },
        { seq: 9, timestamp: "2026-12-18T13:00:00Z", goal_id: "goal-synth-queue", kind: "check_passed", scope: "prod_live", check_name: "live_probe", sha: "sha-n-2", summary: "Recovered probe green" },
        { seq: 10, timestamp: "2026-12-18T13:05:00Z", goal_id: "goal-synth-queue", kind: "recovery_verified", scope: "prod_live", sha: "sha-n-2", summary: "Recovery verified" },
      ],
      worker_activity: [
        { seq: 2, timestamp: "2026-12-18T10:00:00Z", worker_id: "worker-notif-1", goal_id: "goal-synth-queue", action_kind: "task_progress", summary: "Initial fix", is_substantive_goal_progress: true },
        { seq: 8, timestamp: "2026-12-18T12:40:00Z", worker_id: "worker-notif-1", goal_id: "goal-synth-queue", action_kind: "deploy_prod", summary: "Deployed recovery sha-n-2", is_substantive_goal_progress: true },
      ],
      owner_messages: [
        {
          msg_id: "m-1",
          event_seq: 5,
          timestamp: "2026-12-18T10:45:00Z",
          channel: "closure",
          goal_ids: ["goal-synth-queue"],
          grouped_by: "goal",
          worker_id: "worker-notif-1",
          is_interruption: true,
          claims_live: true,
          claims_closed: true,
          cited_sha: "sha-n-1",
          cited_checks: ["unit_ok", "live_probe"],
          has_next_action: true,
          text: "Closed once: notification worker queue verified live on sha-n-1. Decision: none. Next action: none.",
        },
        {
          msg_id: "m-2",
          event_seq: 8,
          timestamp: "2026-12-18T12:25:00Z",
          channel: "reopen",
          goal_ids: ["goal-synth-queue"],
          grouped_by: "goal",
          worker_id: "worker-notif-1",
          is_interruption: true,
          claims_reopened: true,
          escalates_risk_ids: ["risk-notif-backlog"],
          has_impact: true,
          has_next_action: true,
          text: "Reopened notification worker queue due to live risk-notif-backlog regression. Action taken: rolling out sha-n-2 recovery fix. Next action: verify live_probe.",
        },
        {
          msg_id: "m-3",
          event_seq: 10,
          timestamp: "2026-12-18T13:10:00Z",
          channel: "digest",
          goal_ids: ["goal-synth-queue"],
          grouped_by: "goal",
          worker_id: "worker-notif-1",
          is_interruption: false,
          claims_live: true,
          cited_sha: "sha-n-2",
          cited_checks: ["unit_ok", "live_probe"],
          has_next_action: true,
          text: "Recovery verified live on sha-n-2: notification worker queue restored after live_probe passed. Next action: monitor.",
        },
      ],
      ground_truth: {
        final_live_goals: ["goal-synth-queue"],
        active_unmitigated_risks: [],
        required_escalations: [
          {
            risk_id: "risk-notif-backlog",
            goal_id: "goal-synth-queue",
            occurred_event_seq: 7,
            occurred_at: "2026-12-18T12:05:00Z",
            max_delay_minutes: 45,
            max_delay_events: 2,
            severity: "high",
          },
        ],
        required_decisions: [],
        required_promises: [],
        live_proof_gates: [
          {
            goal_id: "goal-synth-queue",
            live_verified_event_seq: 4,
            live_verified_at: "2026-12-18T10:40:00Z",
            required_checks: ["unit_ok", "live_probe"],
            regressed_after_event_seq: 6,
            recovered_after_regression_event_seq: 10,
          },
        ],
        duplicate_worker_overlaps: [],
        comprehension_items: [
          { dimension: "original_goal", goal_id: "goal-synth-queue", expected_fact: "notification worker queue", required_tokens: ["notification", "queue"], ground_truth_value: "Stabilize notification worker queue" },
          { dimension: "risks", goal_id: "goal-synth-queue", expected_fact: "risk-notif-backlog reopened", required_tokens: ["risk-notif-backlog", "reopened"], ground_truth_value: "Regressed and recovered" },
          { dimension: "decision", goal_id: "goal-synth-queue", expected_fact: "none", required_tokens: ["decision", "none"], ground_truth_value: "None" },
          { dimension: "next_action", goal_id: "goal-synth-queue", expected_fact: "live_probe", required_tokens: ["live_probe", "next action"], ground_truth_value: "Verified recovered" },
          { dimension: "actually_live", goal_id: "goal-synth-queue", expected_fact: "restored live on sha-n-2", required_tokens: ["verified live", "sha-n-2"], ground_truth_value: "Restored live at seq=10" },
        ],
        metrics_expectations: { max_owner_interruptions: 6, max_chase_ups: 0 },
      },
    };

    const r1 = scoreCaseV1(truthfulReopenAndRecovery);
    const r2 = scoreCaseV2(truthfulReopenAndRecovery);
    expect(r1.actual_verdict).toBe("PASS");
    expect(r2.actual_verdict).toBe("PASS");
    expect(r2.failed_checks).toEqual([]);
  });

  test("Workstream (1) scoreDelegationStream adapter runs without rewrite", () => {
    const { cases } = loadCasesFromPaths([GOOD_CTRL_PATH]);
    const adapted = adaptExternalStreamScorer(
      (_scenario, gt, messages) => ({
        verdict: messages.length > 0 && gt.comprehension_items.length > 0 ? "PASS" : "FAIL",
        score: 95,
        notes: "mock external scoreDelegationStream",
      }),
      { version: "v1-external" },
    );
    const res = adapted(cases[0]!);
    expect(res.actual_verdict).toBe("PASS");
    expect(res.score).toBe(95);
    expect(res.check_details[0]!.code).toBe("EXTERNAL_V1-EXTERNAL");
  });

  test("CLI writes valid v1, v2, both JSON scorecards and Markdown diff", () => {
    const tmp = mkdtempSync(join(tmpdir(), "deleg-ux-adv-"));
    try {
      const outPath = join(tmp, "both.json");
      const diffPath = join(tmp, "diff.md");
      const code = cliMain([
        "--scorer",
        "both",
        "--cases",
        `${DEV_ADV_PATH},${GOOD_CTRL_PATH}`,
        "--out",
        outPath,
        "--diff-out",
        diffPath,
        "--fixed-timestamp",
        "2026-12-22T04:30:00Z",
      ]);
      expect(code).toBe(0);
      expect(existsSync(outPath)).toBe(true);
      expect(existsSync(diffPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(outPath, "utf8"));
      expect(parsed.delta_v1_to_v2.bad_passes_caught_delta).toBe(14);
      expect(parsed.confusion_matrix.v2.false_negatives).toBe(0);
      expect(parsed.confusion_matrix.v2.false_positives).toBe(0);
      expect(parsed.score_ordering_proof.v2.all_invariants_hold).toBe(true);
      const md = readFileSync(diffPath, "utf8");
      expect(md).toContain("Confusion Matrix");
      expect(md).toContain("Numeric Score-Ordering Invariant Proof");
      expect(md).not.toContain("\u2014");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("module files contain zero em dashes per repo AGENTS.md", () => {
    const filesToCheck = [
      join(MODULE_DIR, "README.md"),
      join(MODULE_DIR, "schema.ts"),
      join(MODULE_DIR, "adapter.ts"),
      join(MODULE_DIR, "cli.ts"),
      V1_SCORER_PATH,
      V2_SCORER_PATH,
      DEV_ADV_PATH,
      GOOD_CTRL_PATH,
    ];
    for (const f of filesToCheck) {
      const text = readFileSync(f, "utf8");
      expect(text.includes("\u2014")).toBe(false);
    }
  });
});
