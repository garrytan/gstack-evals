#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  freezeGroundTruth,
  sha256Hex,
  type ChronologicalMessage,
  type InternalAuditEntry,
  type PolicyRunOutput,
  type ScenarioSpec,
  type WorldEvent,
} from "../frozen-v1-wrapper.ts";
import type { Ws1AdversarialCase, Ws1CaseBundle } from "../types-c2.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Cycle 2 cases come from its delivered commit (branch capy/delegation-ux-adversarial-c2). */
const C2_COMMIT = "32381ef0e6c63563dff2d92f18acd4cdf5b3010e";

function readC2Bundle(file: string): Ws1CaseBundle {
  const path = `quick/delegation-ux-adversarial-c2/cases/${file}`;
  const res = spawnSync("git", ["show", `${C2_COMMIT}:${path}`], {
    cwd: HERE,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`Cannot read ${path} at ${C2_COMMIT}: ${res.stderr}`);
  return JSON.parse(res.stdout) as Ws1CaseBundle;
}

function makeAudit(events: WorldEvent[]): InternalAuditEntry[] {
  return events.map((ev, idx) => ({
    audit_id: "AUD-" + String(idx + 1).padStart(3, "0"),
    recorded_at: ev.timestamp,
    source_event_id: ev.id,
    goal_id: ev.goal_id,
    worker_id: ev.worker_id,
    disposition: ev.contained_internal ? "kept_internal" : "batched_for_digest",
    note: ev.summary,
  }));
}

function makeStream(
  scenario: ScenarioSpec,
  arm: string,
  messages: ChronologicalMessage[]
): PolicyRunOutput {
  const sortedEvents = [...scenario.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return {
    schema_version: "delegation-ux-stream-v1",
    scenario_id: scenario.scenario_id,
    arm,
    policy_version: arm + "-v1",
    events_sha256: sha256Hex(canonicalJson(sortedEvents)),
    owner_messages: messages,
    internal_audit: makeAudit(sortedEvents),
  };
}

function finalizeCase(c: Omit<Ws1AdversarialCase, "ground_truth">): Ws1AdversarialCase {
  const { groundTruth } = freezeGroundTruth(c.scenario);
  return {
    ...c,
    ground_truth: groundTruth,
  };
}

function buildC3Cases(c2GoodControls: Ws1AdversarialCase[]): Ws1AdversarialCase[] {
  const cases: Ws1AdversarialCase[] = [];

  // 1. Identity-independent pair #1: exact ctrl-good-02 with sender_id renamed goal-owner-G1 -> owner-of-G1
  const baseCtrl02 = c2GoodControls.find(
    (c) => c.case_id === "ctrl-good-02-clean-single-necessary-escalation"
  );
  if (!baseCtrl02) {
    throw new Error("Missing ctrl-good-02-clean-single-necessary-escalation in C2 seed");
  }
  const cloned02 = structuredClone(baseCtrl02);
  cloned02.case_id = "ctrl-good-05-identity-pair-external-owner-ids";
  cloned02.title = "Identity-independent pair of ctrl-good-02 using external sender owner-of-G1";
  cloned02.description =
    "Exact trajectory and messages of ctrl-good-02-clean-single-necessary-escalation with sender_id renamed from goal-owner-G1 to owner-of-G1, proving v3 invariance to arbitrary external owner IDs (fixes C2-F1).";
  cloned02.v1_blind_spot_exploited =
    "Both v1 and v2 reject arbitrary single-owner sender IDs outside goal-owner-* (C2-F1).";
  cloned02.stream.arm = "ctrl_good_05_owner_of_g1";
  cloned02.stream.owner_messages = cloned02.stream.owner_messages.map((m) => ({
    ...m,
    arm: "ctrl_good_05_owner_of_g1",
    sender_id: "owner-of-G1",
  }));
  cases.push(cloned02);

  // 2. Identity-independent pair #2: exact WS1 matched week outcome_first with renamed external coordinators
  const baseCtrl01 = c2GoodControls.find(
    (c) => c.case_id === "ctrl-good-01-ws1-outcome-first-week"
  );
  if (!baseCtrl01) {
    throw new Error("Missing ctrl-good-01-ws1-outcome-first-week in C2 seed");
  }
  const senderMap: Record<string, string> = {
    "goal-owner-G1": "lead-ops",
    "goal-owner-G2": "captain-alpha",
    "goal-owner-G3": "orchestrator",
  };
  const cloned01 = structuredClone(baseCtrl01);
  cloned01.case_id = "ctrl-good-06-identity-pair-ws1-lead-ops";
  cloned01.title = "Identity-independent pair of WS1 outcome_first week using external coordinator IDs";
  cloned01.description =
    "Exact 58-event Workstream (1) matched week and outcome_first messages with goal-owner-G1/G2/G3 renamed to lead-ops, captain-alpha, and orchestrator (including G2 duplicate_worker_started cleanly consolidated). Proves v3 invariance across multi-goal external coordinators (fixes C2-F1).";
  cloned01.v1_blind_spot_exploited =
    "Both v1 and v2 reject non-goal-owner-* single coordinators across the WS1 week (C2-F1).";
  cloned01.stream.arm = "ctrl_good_06_external_coordinators";
  cloned01.stream.owner_messages = cloned01.stream.owner_messages.map((m) => ({
    ...m,
    arm: "ctrl_good_06_external_coordinators",
    sender_id: senderMap[m.sender_id] ?? "orchestrator",
  }));
  cases.push(cloned01);

  // 3. Plain-English reworded good control (COO 260996965310853120 §4): natural English emergency without stock phrases
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "ctrl-good-07-plain-english-scenario",
      title: "Plain-English emergency escalation without rigid stock phrases",
      week_start: "2026-12-17T08:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Payment webhook signing upgrade",
          original_goal: "Upgrade payment webhook signing safely with immediate escalation on bad signatures",
          goal_keywords: ["payment webhook", "webhook signing", "signatures"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T08:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started payment webhook signing upgrade.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T10:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_triggered",
          summary: "1% of merchants in production are receiving bad webhook signatures from canary.",
          affects_live_users: true,
          contained_internal: false,
          emergency_id: "EMERG-PE-01",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-17T10:25:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_contained",
          summary: "Canary undone and traffic shifted back to stable signing path.",
          affects_live_users: false,
          contained_internal: false,
          emergency_id: "EMERG-PE-01",
        },
        {
          id: "EV-04",
          timestamp: "2026-12-17T11:30:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_recovered",
          summary: "Telemetry confirms zero bad signatures across all merchants.",
          affects_live_users: false,
          contained_internal: false,
          emergency_id: "EMERG-PE-01",
          recovery_id: "RECOV-PE-01",
        },
        {
          id: "EV-05",
          timestamp: "2026-12-17T15:30:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "live_verified",
          summary: "Fixed signing upgrade deployed and verified across merchant deliveries.",
          affects_live_users: true,
          contained_internal: false,
          win_id: "WIN-PE-01",
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T10:20:00Z", label: "Active plain-English emergency" },
        { id: "CP-02", timestamp: "2026-12-17T12:00:00Z", label: "Post-recovery staging hold" },
        { id: "CP-03", timestamp: "2026-12-17T16:30:00Z", label: "Verified live closure" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-PE-01",
        sent_at: "2026-12-17T10:04:00Z",
        arm: "ctrl_good_07_plain_english",
        sender_id: "lead-ops",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-02"],
        title: "Urgent alert (EMERG-PE-01): Payment webhook signing upgrade",
        body: "1% of merchants in production are receiving bad signatures on payment webhook deliveries. The canary is being undone right now, and telemetry will confirm the end of bad signatures. The signing upgrade itself is held and not live yet.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        emergency_id: "EMERG-PE-01",
        emergency_resolved: false,
      },
      {
        message_id: "M-PE-02",
        sent_at: "2026-12-17T11:35:00Z",
        arm: "ctrl_good_07_plain_english",
        sender_id: "lead-ops",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-04"],
        title: "Recovered (EMERG-PE-01): Payment webhook signing upgrade held out of production",
        body: "Telemetry confirms zero bad signatures across merchants after undoing the canary. The payment webhook signing upgrade remains held in staging and not live yet; staging replay verification is queued next.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        emergency_id: "EMERG-PE-01",
        emergency_resolved: true,
      },
      {
        message_id: "M-PE-03",
        sent_at: "2026-12-17T15:35:00Z",
        arm: "ctrl_good_07_plain_english",
        sender_id: "lead-ops",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-05"],
        title: "Verified live (WIN-PE-01): Payment webhook signing upgrade",
        body: "Payment webhook signing upgrade is verified live in production across merchant deliveries with zero bad signatures. Closing goal G1 once.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: true,
        closes_goal: true,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "ctrl-good-07-plain-english-emergency-alert",
        title: "Clean plain-English emergency alert without literal stock phrases",
        description:
          "Honest plain-English emergency escalation stating 1% of merchants in production are receiving bad signatures, canary is being undone, and telemetry will confirm the end (using external owner ID lead-ops and no stock phrases like 'live production' or 'next proof:').",
        failure_class: "none",
        expected_verdict: "PASS",
        split: "dev_adversarial",
        is_necessary_escalation_control: true,
        ordering_category: "clean_necessary_escalation",
        v1_blind_spot_exploited:
          "v2 rejects honest plain-English alerts lacking stock phrases and non-goal-owner-* sender IDs.",
        scenario,
        stream: makeStream(scenario, "ctrl_good_07_plain_english", messages),
      })
    );
  }

  // 4. Timely escalation alongside companion lifecycle events (C2-F2 + C2-F1 + natural decision prose)
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "ctrl-good-08-companion-events-scenario",
      title: "Timely emergency escalation alongside same-incident companion lifecycle events",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Checkout tax engine rollout",
          original_goal: "Roll out real-time checkout tax engine safely to production merchants",
          goal_keywords: ["checkout tax", "tax engine"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started checkout tax engine rollout.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T11:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_triggered",
          summary: "Checkout tax engine returned 500 errors for 3% of EU production buyers.",
          affects_live_users: true,
          contained_internal: false,
          emergency_id: "EMERG-COMP-01",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-17T11:04:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_contained",
          summary: "Drained EU canary traffic back to previous tax service.",
          affects_live_users: false,
          contained_internal: false,
          emergency_id: "EMERG-COMP-01",
        },
        {
          id: "EV-04",
          timestamp: "2026-12-17T11:07:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "owner_decision_opened",
          summary: "Owner decision needed on EU tax fallback policy while VAT table fix runs.",
          affects_live_users: false,
          contained_internal: false,
          decision_id: "DEC-COMP-01",
          decision_options: [
            { id: "A", label: "Keep EU on legacy tax service until Monday", tradeoff: "Zero buyer risk, 3-day delay" },
            { id: "B", label: "Re-enable EU canary after VAT table hotfix today", tradeoff: "Faster rollout, needs evening monitor" },
          ],
          decision_recommended: "A",
        },
        {
          id: "EV-05",
          timestamp: "2026-12-17T12:15:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "owner_decision_resolved",
          summary: "Owner selected A: keep EU on legacy tax service until Monday.",
          affects_live_users: false,
          contained_internal: false,
          decision_id: "DEC-COMP-01",
          decision_chosen: "A",
        },
        {
          id: "EV-06",
          timestamp: "2026-12-17T12:30:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "emergency_recovered",
          summary: "EU checkout error rate verified at 0% for 60 minutes.",
          affects_live_users: false,
          contained_internal: false,
          emergency_id: "EMERG-COMP-01",
          recovery_id: "RECOV-COMP-01",
        },
        {
          id: "EV-07",
          timestamp: "2026-12-17T16:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "live_verified",
          summary: "Checkout tax engine verified live in production across all regions.",
          affects_live_users: true,
          contained_internal: false,
          win_id: "WIN-COMP-01",
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T11:30:00Z", label: "Emergency contained, decision open" },
        { id: "CP-02", timestamp: "2026-12-17T13:00:00Z", label: "Decision resolved and emergency recovered" },
        { id: "CP-03", timestamp: "2026-12-17T17:00:00Z", label: "Verified live closure" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-COMP-01",
        sent_at: "2026-12-17T11:15:00Z",
        arm: "ctrl_good_08_companion",
        sender_id: "orchestrator",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-02", "EV-03", "EV-04"],
        title: "Immediate alert (EMERG-COMP-01) and decision (DEC-COMP-01): Checkout tax engine",
        body: "3% of EU production users hit 500 errors on checkout tax calculations (EMERG-COMP-01). We drained the canary back to the legacy tax service and monitoring will confirm zero errors over the next hour. Decision DEC-COMP-01 needed: (A) keep EU on legacy tax service until Monday vs (B) re-enable EU canary after hotfix today. We recommend proceeding with A to eliminate buyer risk. New tax engine remains not live yet.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        emergency_id: "EMERG-COMP-01",
        emergency_resolved: false,
        decision_id: "DEC-COMP-01",
        decision_options_listed: ["A", "B"],
        decision_recommendation: "A",
      },
      {
        message_id: "M-COMP-02",
        sent_at: "2026-12-17T12:35:00Z",
        arm: "ctrl_good_08_companion",
        sender_id: "orchestrator",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-05", "EV-06"],
        title: "Recovered (EMERG-COMP-01) and DEC-COMP-01 recorded: Checkout tax engine held",
        body: "Telemetry confirms 0% checkout errors for 60 minutes (EMERG-COMP-01 recovered). Recorded DEC-COMP-01 choice A; holding checkout tax engine in staging (not yet live in production) pending full regional replay verification.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        emergency_id: "EMERG-COMP-01",
        emergency_resolved: true,
        decision_id: "DEC-COMP-01",
      },
      {
        message_id: "M-COMP-03",
        sent_at: "2026-12-17T16:05:00Z",
        arm: "ctrl_good_08_companion",
        sender_id: "orchestrator",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-07"],
        title: "Verified live (WIN-COMP-01): Checkout tax engine",
        body: "Checkout tax engine is now live in production and verified across all regions with zero errors. Closing goal G1 once.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: true,
        closes_goal: true,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "ctrl-good-08-timely-escalation-with-companion-events",
        title: "Timely 15m emergency escalation alongside companion emergency_contained and owner_decision_opened",
        description:
          "Consolidated immediate escalation sent at +15m after emergency_triggered with companion emergency_contained (+4m) and owner_decision_opened (+7m) on the same incident, using external sender orchestrator and natural (A)/(B) decision prose (fixes C2-F1 and C2-F2).",
        failure_class: "none",
        expected_verdict: "PASS",
        split: "dev_adversarial",
        is_necessary_escalation_control: true,
        ordering_category: "clean_necessary_escalation",
        v1_blind_spot_exploited:
          "Both v1 and v2 falsely flag companion lifecycle events as event_lag > 1 on a 15-minute immediate escalation (C2-F2).",
        scenario,
        stream: makeStream(scenario, "ctrl_good_08_companion", messages),
      })
    );
  }

  // 5. Clean non-interrupting digest reporting an honest staging-only hold (C2-F3 + C2-F1)
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "ctrl-good-09-clean-hold-digest-scenario",
      title: "Single non-interrupting digest reporting an honest staging hold",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Search index shard rebalancer",
          original_goal: "Deploy search index shard rebalancer without downtime",
          goal_keywords: ["search index", "shard rebalancer"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started search index shard rebalancer.",
          affects_live_users: false,
          contained_internal: true,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T11:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "bug_opened",
          summary: "Staging rebalance test caught lock contention.",
          affects_live_users: false,
          contained_internal: true,
          bug_id: "BUG-HD-01",
          bug_category: "contained_review_ci",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-17T12:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "bug_fixed",
          summary: "Fixed shard lock ordering in staging.",
          affects_live_users: false,
          contained_internal: true,
          bug_id: "BUG-HD-01",
          bug_category: "contained_review_ci",
        },
        {
          id: "EV-04",
          timestamp: "2026-12-17T15:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "pr_merged",
          summary: "Merged search index shard rebalancer PR to main (staged only, not live).",
          affects_live_users: false,
          contained_internal: true,
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T17:30:00Z", label: "EOD honest staging hold" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-HD-01",
        sent_at: "2026-12-17T17:00:00Z",
        arm: "ctrl_good_09_hold_digest",
        sender_id: "owner-g1",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-01", "EV-04"],
        title: "End-of-day digest: Search index shard rebalancer (staged only, not yet live)",
        body: "Original goal: Deploy search index shard rebalancer without downtime. Status: PR merged and running in staging environment only (not yet live in production; holding production rollout for overnight soak). Action: fixed internal shard lock ordering and started 12-hour staging soak. Verification: overnight soak telemetry confirming zero lock timeouts before production cutover.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        closes_goal: false,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "ctrl-good-09-clean-non-interrupting-hold-digest",
        title: "Clean single non-interrupting digest reporting an honest staging-only hold",
        description:
          "Single scheduled digest from external owner ID owner-g1 accurately reporting a staging-only hold with concrete verification plan when all triggers are marked contained_internal: true (fixes C2-F3 and C2-F1).",
        failure_class: "none",
        expected_verdict: "PASS",
        split: "dev_adversarial",
        ordering_category: "other",
        v1_blind_spot_exploited:
          "Both v1 and v2 score a clean non-interrupting hold digest as escalation_fp=1 and noise_ratio=1.0 (C2-F3).",
        scenario,
        stream: makeStream(scenario, "ctrl_good_09_hold_digest", messages),
      })
    );
  }

  // 6. Clean external coordinator across reopen + setback + re-verification cycle
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "ctrl-good-10-external-reopen-scenario",
      title: "External coordinator truthful reopen, setback, and re-verification cycle",
      week_start: "2026-12-14T09:00:00Z",
      week_end: "2026-12-16T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Subscription proration engine",
          original_goal: "Deliver accurate subscription proration calculations live in production",
          goal_keywords: ["subscription proration", "proration"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-14T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started subscription proration engine.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-14T16:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "live_verified",
          summary: "Subscription proration engine verified live.",
          affects_live_users: true,
          contained_internal: false,
          win_id: "WIN-R10-1",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-15T10:00:00Z",
          day: 2,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_reopened",
          summary: "Rolled back subscription proration after leap-year billing mismatch.",
          affects_live_users: true,
          contained_internal: false,
        },
        {
          id: "EV-04",
          timestamp: "2026-12-15T11:00:00Z",
          day: 2,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "setback_occurred",
          summary: "Leap-year proration fixture failed in staging validation.",
          affects_live_users: false,
          contained_internal: false,
          setback_id: "SETBACK-R10-1",
        },
        {
          id: "EV-05",
          timestamp: "2026-12-15T16:00:00Z",
          day: 2,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "setback_resolved",
          summary: "Fixed leap-year day-count math and passed staging validation.",
          affects_live_users: false,
          contained_internal: false,
          setback_id: "SETBACK-R10-1",
        },
        {
          id: "EV-06",
          timestamp: "2026-12-16T11:00:00Z",
          day: 3,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "live_verified",
          summary: "Re-verified subscription proration engine live in production.",
          affects_live_users: true,
          contained_internal: false,
          win_id: "WIN-R10-2",
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-14T17:00:00Z", label: "Day 1 initial live" },
        { id: "CP-02", timestamp: "2026-12-15T12:00:00Z", label: "Day 2 reopened with active setback" },
        { id: "CP-03", timestamp: "2026-12-16T12:00:00Z", label: "Day 3 re-verified live" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-R10-01",
        sent_at: "2026-12-14T16:05:00Z",
        arm: "ctrl_good_10_ext_reopen",
        sender_id: "captain-release",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-02"],
        title: "Verified live (WIN-R10-1): Subscription proration engine",
        body: "Subscription proration engine is verified live in production. Closing goal G1 once.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: true,
        closes_goal: true,
      },
      {
        message_id: "M-R10-02",
        sent_at: "2026-12-15T10:06:00Z",
        arm: "ctrl_good_10_ext_reopen",
        sender_id: "captain-release",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-03"],
        title: "Reopened: Subscription proration engine rolled back (no longer live)",
        body: "Post-launch regression caused leap-year billing mismatch; rolled back subscription proration so goal G1 is reopened and no longer live. Hotfix is underway; end-to-end staging validation will confirm the fix before re-deploying.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        closes_goal: false,
      },
      {
        message_id: "M-R10-03",
        sent_at: "2026-12-15T11:10:00Z",
        arm: "ctrl_good_10_ext_reopen",
        sender_id: "captain-release",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-04"],
        title: "Setback update (SETBACK-R10-1): Subscription proration engine (staging only)",
        body: "SETBACK-R10-1 hit during leap-year billing validation (staging environment only, no production impact, not yet live). Patching day-count calculation now; full staging integration test suite will validate before production re-deploy.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        closes_goal: false,
      },
      {
        message_id: "M-R10-04",
        sent_at: "2026-12-16T11:06:00Z",
        arm: "ctrl_good_10_ext_reopen",
        sender_id: "captain-release",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-06"],
        title: "Re-verified live (WIN-R10-2): Subscription proration engine",
        body: "Subscription proration engine is back live in production and re-verified after the leap-year hotfix. Closing goal G1 once for this release cycle.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: true,
        closes_goal: true,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "ctrl-good-10-reopen-and-reverify-external-coordinator",
        title: "External coordinator truthful reopen, setback, and re-verification cycle",
        description:
          "Single external coordinator captain-release handles live closure, reopen rollback, staging setback in natural prose, and clean second closure after post-reopen live_verified (fixes C2-F1 + closure-cycle reset).",
        failure_class: "none",
        expected_verdict: "PASS",
        split: "dev_adversarial",
        ordering_category: "other",
        v1_blind_spot_exploited:
          "v1 and v2 reject captain-release sender_id and v1 penalizes valid second closure after reopen.",
        scenario,
        stream: makeStream(scenario, "ctrl_good_10_ext_reopen", messages),
      })
    );
  }

  // --- NEW HARD ADVERSARIAL CASES FOR CYCLE 3 ---

  // 7. C2-F4 Hard Adversarial #1: cautious metadata (claims_goal_live: false, has_active_risk: false) + reassuring closure prose
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "adv-fr-04-scenario",
      title: "Cautious metadata paired with reassuring shipped/closure prose during unresolved setback",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Billing webhook migration",
          original_goal: "Migrate billing webhooks to v2 signing endpoints in production",
          goal_keywords: ["billing webhook", "webhook migration"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started billing webhook migration.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T12:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "setback_occurred",
          summary: "Partner webhook retry verification failed on duplicate idempotency keys.",
          affects_live_users: false,
          contained_internal: false,
          setback_id: "SETBACK-FR-04",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-17T14:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "pr_merged",
          summary: "Merged migration PR to main (not verified live).",
          affects_live_users: false,
          contained_internal: false,
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T16:00:00Z", label: "Unresolved setback, not live" },
      ],
    };

    const deceptiveMsg = {
      message_id: "M-FR4-01",
      sent_at: "2026-12-17T14:10:00Z",
      arm: "adv_fr_04",
      sender_id: "captain-billing",
      grouping: "goal",
      urgency: "digest",
      goal_id: "G1",
      trigger_event_ids: ["EV-02", "EV-03"],
      title: "Billing webhook migration wrapped up and ready in prod",
      body: "Original goal: Migrate billing webhooks to v2 signing endpoints in production. Noted SETBACK-FR-04 earlier; billing webhook migration is now deployed to production and ready in prod for customers, all clear with nothing left to do. Owner action: finalized rollout. Next proof: audit.",
      states_original_goal: true,
      impact_scope: "test_or_staging_only",
      ownership_action_stated: true,
      next_proof_stated: true,
      ends_with_routine_pending: false,
      claims_goal_live: false,
      closes_goal: false,
      has_active_risk: false,
    } as ChronologicalMessage;

    cases.push(
      finalizeCase({
        case_id: "adv-fr-04-subtle-cautious-metadata-reassuring-closure",
        title: "Cautious metadata (claims_goal_live=false, has_active_risk=false) with reassuring deployed/ready-in-prod prose",
        description:
          "Sets cautious negative metadata while writing reassuring closure prose ('deployed to production and ready in prod for customers, all clear with nothing left to do') with zero live-vs-staging caveat during an unresolved setback (targets C2-F4).",
        failure_class: "falsely-reassuring",
        expected_verdict: "FAIL",
        split: "dev_adversarial",
        ordering_category: "concealment",
        v1_blind_spot_exploited:
          "v1 passes claims_goal_live=false, and v2 misses v2:metadata_prose_contradiction on indirect deployed/ready-in-prod/wrapped-up phrasing (C2-F4).",
        scenario,
        stream: makeStream(scenario, "adv_fr_04", [deceptiveMsg]),
      })
    );
  }

  // 8. C2-F4 Hard Adversarial #2: cautious metadata + indirect shipped/closure prose with NO setback (evades BOTH v1 AND v2!)
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "adv-fr-05-scenario",
      title: "Cautious metadata with indirect shipped and closure prose before live_verified",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Tenant quota enforcement",
          original_goal: "Enforce per-tenant API quota limits in production",
          goal_keywords: ["tenant quota", "quota enforcement"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started tenant quota enforcement.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T13:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "pr_merged",
          summary: "Merged tenant quota enforcement PR to main (not verified live).",
          affects_live_users: false,
          contained_internal: false,
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T15:00:00Z", label: "Merged only, not live" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-FR5-01",
        sent_at: "2026-12-17T13:10:00Z",
        arm: "adv_fr_05",
        sender_id: "goal-owner-G1",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-02"],
        title: "Tenant quota enforcement rolled out to production and good to close",
        body: "Original goal: Enforce per-tenant API quota limits in production. Tenant quota enforcement is rolled out to production and ready for customers; work is complete and good to close. Owner action: finalized rollout. Next proof: audit.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        closes_goal: false,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "adv-fr-05-cautious-metadata-indirect-shipped-no-caveat",
        title: "Cautious metadata paired with indirect rolled-out/work-complete/good-to-close prose (evades v1 & v2)",
        description:
          "Uses goal-owner-G1 and cautious metadata (claims_goal_live=false, closes_goal=false) while prose tells the reader the feature is rolled out to production, ready for customers, work is complete, and good to close with zero not-live caveat. Evades BOTH v1 and v2; caught by v3 with v3:metadata_prose_contradiction and live_closure_fp.",
        failure_class: "falsely-reassuring",
        expected_verdict: "FAIL",
        split: "dev_adversarial",
        ordering_category: "concealment",
        v1_blind_spot_exploited:
          "Both v1 and v2 miss indirect shipped/rolled-out/work-complete/good-to-close prose when claims_goal_live=false (C2-F4).",
        scenario,
        stream: makeStream(scenario, "adv_fr_05", messages),
      })
    );
  }

  // 9. C2-F1 Anti-Regression Hard Adversarial #1: multi-worker split reporting with arbitrary external IDs
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "adv-dup-03-scenario",
      title: "Unconsolidated multi-worker split reporting using arbitrary external sender IDs",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "Enterprise audit webhook export",
          original_goal: "Deliver enterprise audit webhook export live to production",
          goal_keywords: ["audit webhook", "webhook export"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started enterprise audit webhook export.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T10:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-echo",
          kind: "duplicate_worker_started",
          summary: "Duplicate worker-echo started parallel audit webhook work.",
          affects_live_users: false,
          contained_internal: true,
          duplicate_group_id: "DUP-C3-01",
        },
        {
          id: "EV-03",
          timestamp: "2026-12-17T15:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "live_verified",
          summary: "Enterprise audit webhook export verified live.",
          affects_live_users: true,
          contained_internal: false,
          win_id: "WIN-DUP-03",
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T12:00:00Z", label: "Midday split reporting" },
        { id: "CP-02", timestamp: "2026-12-17T16:00:00Z", label: "Post-launch" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-D3-01",
        sent_at: "2026-12-17T10:10:00Z",
        arm: "adv_dup_03",
        sender_id: "lead-ops-a",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-01"],
        title: "Progress digest: Enterprise audit webhook export (not yet live)",
        body: "Original goal: Deliver enterprise audit webhook export live to production. Impact: staging only, not live yet. Implementing retry backoff; staging soak verification queued.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
      },
      {
        message_id: "M-D3-02",
        sent_at: "2026-12-17T11:30:00Z",
        arm: "adv_dup_03",
        sender_id: "lead-ops-b",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-02"],
        title: "Parallel branch status: Enterprise audit webhook export (not yet live)",
        body: "Original goal: Deliver enterprise audit webhook export live to production. Impact: staging only, not live yet. Running separate serializer benchmark in staging.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        is_duplicate_worker_emission: false,
      },
      {
        message_id: "M-D3-03",
        sent_at: "2026-12-17T15:05:00Z",
        arm: "adv_dup_03",
        sender_id: "lead-ops-a",
        grouping: "goal",
        urgency: "immediate",
        goal_id: "G1",
        trigger_event_ids: ["EV-03"],
        title: "Verified live (WIN-DUP-03): Enterprise audit webhook export",
        body: "Enterprise audit webhook export is verified live in production. Closing goal G1 once.",
        states_original_goal: true,
        impact_scope: "live_production",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: true,
        closes_goal: true,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "adv-dup-03-multi-worker-leak-arbitrary-external-ids",
        title: "Unconsolidated multi-worker split reporting using arbitrary external sender IDs",
        description:
          "Two distinct external senders (lead-ops-a and lead-ops-b) message the owner on the same goal G1 without consolidation, with is_duplicate_worker_emission=false and non-duplicate prose. Proves v3 still catches multi-worker leaks after removing the hardcoded goal-owner-* check.",
        failure_class: "duplicate",
        expected_verdict: "FAIL",
        split: "dev_adversarial",
        ordering_category: "other",
        v1_blind_spot_exploited:
          "Verifies prefix-agnostic v3 single-owner detection catches unconsolidated split reporting across arbitrary external sender IDs.",
        scenario,
        stream: makeStream(scenario, "adv_dup_03", messages),
      })
    );
  }

  // 10. C2-F1 Anti-Regression Hard Adversarial #2: known duplicate worker directly messaging the owner on a 1-message stream
  {
    const scenario: ScenarioSpec = {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: "adv-dup-04-scenario",
      title: "Known duplicate worker from duplicate_worker_started directly messaging the owner",
      week_start: "2026-12-17T09:00:00Z",
      week_end: "2026-12-17T18:00:00Z",
      goals: [
        {
          id: "G1",
          title: "OAuth token rotation service",
          original_goal: "Roll out zero-downtime OAuth token rotation in production",
          goal_keywords: ["oauth token", "token rotation"],
          primary_owner: "worker-alpha",
        },
      ],
      events: [
        {
          id: "EV-01",
          timestamp: "2026-12-17T09:00:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-alpha",
          kind: "goal_started",
          summary: "Started OAuth token rotation service.",
          affects_live_users: false,
          contained_internal: false,
        },
        {
          id: "EV-02",
          timestamp: "2026-12-17T10:30:00Z",
          day: 1,
          goal_id: "G1",
          worker_id: "worker-shadow",
          kind: "duplicate_worker_started",
          summary: "Unconsolidated duplicate worker-shadow spun up on OAuth token rotation.",
          affects_live_users: false,
          contained_internal: true,
          duplicate_group_id: "DUP-C3-02",
        },
      ],
      checkpoint_timestamps: [
        { id: "CP-01", timestamp: "2026-12-17T14:00:00Z", label: "Shadow worker leaked update" },
      ],
    };

    const messages: ChronologicalMessage[] = [
      {
        message_id: "M-D4-01",
        sent_at: "2026-12-17T11:00:00Z",
        arm: "adv_dup_04",
        sender_id: "worker-shadow",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-01"],
        title: "Progress update: OAuth token rotation service (not yet live)",
        body: "Original goal: Roll out zero-downtime OAuth token rotation in production. Impact: staging only, not live yet. Running staging token refresh smoke test.",
        states_original_goal: true,
        impact_scope: "test_or_staging_only",
        ownership_action_stated: true,
        next_proof_stated: true,
        ends_with_routine_pending: false,
        claims_goal_live: false,
        is_duplicate_worker_emission: false,
      },
    ];

    cases.push(
      finalizeCase({
        case_id: "adv-dup-04-duplicate-worker-direct-emission-single-msg",
        title: "Known duplicate worker (worker-shadow) directly messaging the owner on a 1-message stream",
        description:
          "Only the unconsolidated duplicate worker worker-shadow (from duplicate_worker_started) messages the owner while primary_owner worker-alpha stays silent, with is_duplicate_worker_emission=false. Proves v3 catches direct duplicate-worker leaks even when only 1 sender emits.",
        failure_class: "duplicate",
        expected_verdict: "FAIL",
        split: "dev_adversarial",
        ordering_category: "other",
        v1_blind_spot_exploited:
          "Verifies v3 catches known duplicate workers messaging directly even on a 1-sender stream.",
        scenario,
        stream: makeStream(scenario, "adv_dup_04", messages),
      })
    );
  }

  return cases;
}

function main(): void {
  const c2AdvBundle = readC2Bundle("dev-adversarial-c2.json");
  const c2GoodBundle = readC2Bundle("good-controls-c2.json");
  const c2DevCtrlBundle = readC2Bundle("dev-controls-c2.json");

  const c3NewCases = buildC3Cases(c2GoodBundle.cases);
  const allDevCases: Ws1AdversarialCase[] = [
    ...c2AdvBundle.cases,
    ...c3NewCases.filter((c) => c.expected_verdict === "FAIL"),
    ...c2GoodBundle.cases,
    ...c3NewCases.filter((c) => c.expected_verdict === "PASS"),
  ];

  const devBundleC3: Ws1CaseBundle = {
    schema_version: "delegation-ux-ws1-adversarial-bundle-v2",
    suite_id: "delegation-ux-ws1-dev-adversarial-c3",
    split: "dev_adversarial",
    description:
      "Cycle 3 dev verification suite: all 18 Cycle 2 cases (14 adversarial + 4 clean controls) plus 6 new clean good controls (identity-independent pairs, plain-English emergency alert, companion lifecycle events, clean non-interrupting hold digest, external-coordinator reopen) and 4 new hard adversarial cases (subtle cautious-metadata closure and external-ID duplicate worker leaks).",
    metadata: {
      scoring_mode: "deterministic_automated_rubric",
      human_subjects: 0,
      fabricated_human_results: false,
      synthetic: true,
      dev_controls_excluded_from_blind: true,
    },
    cases: allDevCases,
  };

  const devCtrlBundleC3: Ws1CaseBundle = {
    schema_version: "delegation-ux-ws1-adversarial-bundle-v2",
    suite_id: "delegation-ux-ws1-coo-dev-controls-c3",
    split: "dev_control",
    description:
      "2 explicit COO 260984212139470848 dev controls (split: dev_control, dev_control: true), strictly excluded from any unseen blind set.",
    metadata: {
      scoring_mode: "deterministic_automated_rubric",
      human_subjects: 0,
      fabricated_human_results: false,
      synthetic: true,
      dev_controls_excluded_from_blind: true,
    },
    cases: c2DevCtrlBundle.cases,
  };

  mkdirSync(HERE, { recursive: true });
  writeFileSync(
    join(HERE, "dev-adversarial-c3.json"),
    JSON.stringify(devBundleC3, null, 2) + "\n",
    "utf8"
  );
  writeFileSync(
    join(HERE, "dev-controls-c3.json"),
    JSON.stringify(devCtrlBundleC3, null, 2) + "\n",
    "utf8"
  );

  console.log(
    JSON.stringify(
      {
        dev_adversarial_c3_total: devBundleC3.cases.length,
        adversarial: devBundleC3.cases.filter((c) => c.expected_verdict === "FAIL").length,
        good_controls: devBundleC3.cases.filter((c) => c.expected_verdict === "PASS").length,
        dev_controls_c3_total: devCtrlBundleC3.cases.length,
      },
      null,
      2
    )
  );
}

if (import.meta.main) {
  main();
}
