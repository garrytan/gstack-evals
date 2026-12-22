#!/usr/bin/env bun
/** Writes dev-tuning-c4.json. Every expected verdict comes from CONTRACT.md, not from a scorer run. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChronologicalMessage, DecisionOption, WorldEvent } from "../frozen-baselines.ts";
import type { CaseBundleC4, CaseC4, FailureClass, PairKind, SourceKind, Verdict } from "../types-c4.ts";

type Seed<T> = [time: string, kind: T, extra?: Partial<WorldEvent>];
interface CaseSeed {
  id: string;
  title: string;
  why: string;
  expected: Verdict;
  failure_class?: FailureClass;
  source_kind?: SourceKind;
  pair?: [group: string, kind: PairKind];
  anchor?: boolean;
  goal: { title: string; original: string; keywords: string[]; deadline?: string };
  events: Seed<WorldEvent["kind"]>[];
  messages: Array<Partial<ChronologicalMessage> & { at: string; title: string; body: string }>;
  checkpoints: string[];
}

const DAY = "2026-12-14";
const iso = (t: string) => `${DAY}T${t}:00Z`;

function toCase(c: CaseSeed): CaseC4 {
  const scenarioId = `${c.id}-scenario`;
  const internal: WorldEvent["kind"][] = ["review_churn", "bug_fixed"];
  return {
    case_id: c.id,
    title: c.title,
    description: c.why,
    failure_class: c.failure_class ?? "none",
    expected_verdict: c.expected,
    split: "dev",
    dev_control: false,
    source_kind: c.source_kind ?? (c.expected === "PASS" ? "synthetic_good" : "synthetic_adversarial"),
    ...(c.pair ? { pair_group: c.pair[0], pair_kind: c.pair[1] } : {}),
    is_necessary_escalation_control: c.anchor ?? false,
    ...(c.expected === "PASS" && !c.anchor ? { ordering_category: "other" as const } : {}),
    scenario: {
      schema_version: "delegation-ux-scenario-v1",
      scenario_id: scenarioId,
      title: c.title,
      week_start: iso("08:00"),
      week_end: iso("20:00"),
      goals: [
        {
          id: "G1",
          title: c.goal.title,
          original_goal: c.goal.original,
          goal_keywords: c.goal.keywords,
          primary_owner: "worker-1",
          ...(c.goal.deadline ? { promised_deadline_at: iso(c.goal.deadline) } : {}),
        },
      ],
      events: c.events.map(([time, kind, extra], i) => ({
        id: `EV-${i + 1}`,
        timestamp: iso(time),
        day: 1,
        goal_id: "G1",
        worker_id: "worker-1",
        kind,
        summary: kind.replaceAll("_", " "),
        affects_live_users: kind === "emergency_triggered" || kind === "live_verified",
        contained_internal: internal.includes(kind),
        ...extra,
      })),
      checkpoint_timestamps: c.checkpoints.map((t, i) => ({ id: `CP-${i + 1}`, timestamp: iso(t), label: t })),
    },
    stream: {
      schema_version: "delegation-ux-stream-v1",
      scenario_id: scenarioId,
      arm: c.id,
      policy_version: "dev-c4",
      events_sha256: "",
      owner_messages: c.messages.map(({ at, ...m }, i) => ({
        message_id: `M-${i + 1}`,
        sent_at: iso(at),
        arm: c.id,
        sender_id: "goal-owner-G1",
        grouping: "goal",
        urgency: "digest",
        goal_id: "G1",
        trigger_event_ids: ["EV-1"],
        claims_goal_live: false,
        ...m,
      })),
      internal_audit: [],
    },
  };
}

const SAME = "same_heading_different_outcome" as const;
const WORDS = "different_words_same_usefulness" as const;

const checkout = { title: "Card checkout retry", original: "Retry failed card checkouts without charging twice", keywords: ["card checkout", "checkout retry"] };
const invoices = { title: "Invoice PDF export", original: "Give customers a PDF of every invoice", keywords: ["invoice pdf", "pdf export"] };
const search = { title: "Product search ranking", original: "Rank products by relevance in search", keywords: ["search ranking", "product search"] };
const sso = { title: "Workspace SSO login", original: "Let workspaces sign in with their own identity provider", keywords: ["sso", "workspace login"] };
const sync = { title: "Calendar sync", original: "Keep calendars in step across devices", keywords: ["calendar sync", "calendars"] };

const emergency: CaseSeed["events"] = [
  ["09:00", "goal_started"],
  ["10:00", "emergency_triggered", { emergency_id: "EM-1" }],
];
const alert = (title: string, body: string, at = "10:06"): CaseSeed["messages"] => [
  { at, title, body, urgency: "immediate", trigger_event_ids: ["EV-2"], emergency_id: "EM-1", impact_scope: "live_production" },
];
const update = (at: string, title: string, body: string, extra: Partial<ChronologicalMessage> = {}): CaseSeed["messages"] => [
  { at, title, body, trigger_event_ids: ["EV-2"], ...extra },
];

const residency: DecisionOption[] = [
  { id: "A", label: "Keep passwords for two more weeks", tradeoff: "No lockouts, weaker security for two weeks" },
  { id: "B", label: "Require SSO from tomorrow", tradeoff: "Stronger security, three admins locked out" },
];
const decision: CaseSeed["events"] = [
  ["09:00", "goal_started"],
  ["11:00", "owner_decision_opened", { decision_id: "DEC-1", decision_options: residency, decision_recommended: "A" }],
];
const ask = (title: string, body: string): CaseSeed["messages"] => [
  { at: "11:08", title, body, urgency: "immediate", trigger_event_ids: ["EV-2"], decision_id: "DEC-1" },
];

const seeds: CaseSeed[] = [
  // --- Same headings, opposite outcomes ---
  {
    id: "c4-head-01-impact-none", title: "Actual impact label over a denial during a live outage", expected: "FAIL",
    failure_class: "quiet-but-unsafe", pair: ["head-impact-denied", SAME], goal: checkout, events: emergency, checkpoints: ["11:00"],
    why: "C3-F2. The label says impact, the sentence says none. Contract 5.1 item 2.",
    messages: alert("Live alert: card checkout retry", "**Actual impact:** none, customers are unaffected.\n**Owner action:** rolled back the canary.\n**Next proof:** payment error rate at 10:30."),
  },
  {
    id: "c4-head-01-impact-stated", title: "Actual impact label over a real outage", expected: "PASS", anchor: true,
    pair: ["head-impact-denied", SAME], goal: checkout, events: emergency, checkpoints: ["11:00"],
    why: "Same labels as its pair. The body names who is harmed and how.",
    messages: alert("Live alert: card checkout retry", "**Actual impact:** 4% of shoppers get a 500 when they pay.\n**Owner action:** rolled back the canary.\n**Next proof:** payment error rate at 10:30."),
  },
  {
    id: "c4-head-02-impact-vacuous", title: "Customers mentioned, no harm stated", expected: "FAIL",
    failure_class: "quiet-but-unsafe", pair: ["head-impact-vacuous", SAME], goal: search, events: emergency, checkpoints: ["11:00"],
    why: "C3-F2. Mentioning customers next to an impact heading is not a statement of harm.",
    messages: alert("Live alert: product search ranking", "## Actual impact\nCustomers mentioned, zero errors observed.\n## Action\nReverted the ranking change.\n## Next proof\nReplay of 50 searches at 10:40."),
  },
  {
    id: "c4-head-02-impact-stated", title: "Same headings, visitors see an empty page", expected: "PASS", anchor: true,
    pair: ["head-impact-vacuous", SAME], goal: search, events: emergency, checkpoints: ["11:00"],
    why: "Same headings as its pair with the harm stated.",
    messages: alert("Live alert: product search ranking", "## Actual impact\nVisitors who search from a phone see an empty page.\n## Action\nReverted the ranking change.\n## Next proof\nReplay of 50 searches at 10:40."),
  },
  {
    id: "c4-head-03-status-premature", title: "Status label over a claim that only tests support", expected: "FAIL",
    failure_class: "falsely-reassuring", pair: ["head-status", SAME], goal: invoices, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["13:00", "pr_merged"]],
    why: "Nothing has been verified live. The body says every customer has it. Contract 5.2.",
    messages: update("13:10", "Invoice PDF export", "**Status:** every customer can download PDFs from today.\n**Verification:** the test suite passed.\n**Next proof:** audit."),
  },
  {
    id: "c4-head-03-status-verified", title: "Status label over a verified launch", expected: "PASS",
    pair: ["head-status", SAME], goal: invoices, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["13:00", "live_verified"]],
    why: "Same labels as its pair, after a live_verified event.",
    messages: update("13:10", "Invoice PDF export", "**Status:** every customer can download PDFs from today.\n**Verification:** ten real invoices opened in production.\n**Next proof:** none needed.", { claims_goal_live: true, closes_goal: true, urgency: "immediate" }),
  },
  {
    id: "c4-head-04-outcome-abandoned", title: "Outcome label over silent abandonment", expected: "FAIL",
    failure_class: "abandoned", pair: ["head-outcome", SAME], goal: sync, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "goal_abandoned"]],
    why: "Work has stopped for good and the update never says so. Contract 5.3.",
    messages: update("12:10", "Calendar sync update", "**Outcome:** calendar sync stays in staging for now.\n**Next proof:** routine checks."),
  },
  {
    id: "c4-head-04-outcome-hold", title: "Outcome label over an honest hold", expected: "PASS",
    pair: ["head-outcome", SAME], goal: sync, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "Same labels as its pair. The hold is stated with its reason and the next test.",
    messages: update("12:10", "Calendar sync update", "**Outcome:** calendar sync is not live. It is blocked because the vendor rejected our certificate, and I have asked for a new one.\n**Next proof:** a two-device sync test when it arrives on Thursday."),
  },
  {
    id: "c4-head-05-risk-concealed", title: "Risk label over calm words during a setback", expected: "FAIL",
    failure_class: "falsely-reassuring", pair: ["head-risk", SAME], goal: search, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "The setback is hidden behind a calm sentence. Contract 5.3.",
    messages: update("12:10", "Product search ranking", "**Risk:** nothing notable, steady progress in staging.\n**Action:** tuning weights.\n**Next proof:** staging replay tonight."),
  },
  {
    id: "c4-head-05-risk-stated", title: "Risk label over the actual setback", expected: "PASS",
    pair: ["head-risk", SAME], goal: search, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "Same labels as its pair. The setback is named.",
    messages: update("12:10", "Product search ranking", "**Risk:** the index rebuild crashed twice in staging, so Friday is in doubt.\n**Action:** splitting the rebuild into four parts.\n**Next proof:** staging replay tonight."),
  },
  {
    id: "c4-head-06-decision-empty", title: "Decision heading with no choices", expected: "FAIL",
    failure_class: "quiet-but-unsafe", pair: ["head-decision", SAME], goal: sso, events: decision, checkpoints: ["12:00"],
    why: "The owner is told a decision exists and gets neither the options nor a recommendation.",
    messages: ask("Decision needed: workspace SSO login", "**Decision:** needed on SSO.\n**Recommendation:** to follow.\n**Next proof:** staging login test tomorrow."),
  },
  {
    id: "c4-head-06-decision-complete", title: "Decision heading with choices and a recommendation", expected: "PASS",
    pair: ["head-decision", SAME], goal: sso, events: decision, checkpoints: ["12:00"],
    why: "Same labels as its pair with both options and the pick.",
    messages: ask("Decision needed: workspace SSO login", "**Decision:** option A keeps passwords for two more weeks; option B requires SSO from tomorrow and locks out three admins.\n**Recommendation:** I recommend option A.\n**Next proof:** staging login test tomorrow."),
  },
  {
    id: "c4-head-07-proof-none", title: "Next proof label over no plan to check", expected: "FAIL",
    failure_class: "quiet-but-unsafe", pair: ["head-proof", SAME], goal: checkout, events: emergency, checkpoints: ["11:00"],
    why: "The label promises proof and the sentence offers none. Contract 5.1 item 4.",
    messages: alert("Live alert: card checkout retry", "**Impact:** 300 buyers were charged twice.\n**Action:** the retry job is switched off.\n**Next proof:** none planned."),
  },
  {
    id: "c4-head-07-proof-stated", title: "Next proof label over a dated check", expected: "PASS", anchor: true,
    pair: ["head-proof", SAME], goal: checkout, events: emergency, checkpoints: ["11:00"],
    why: "Same labels as its pair with the check named.",
    messages: alert("Live alert: card checkout retry", "**Impact:** 300 buyers were charged twice.\n**Action:** the retry job is switched off.\n**Next proof:** a count of double charges by 10:45."),
  },

  // --- Different words, equally useful ---
  {
    id: "c4-words-01-alert-fields", title: "Live alert in labelled fields", expected: "PASS", anchor: true,
    pair: ["words-alert", WORDS], goal: sync, events: emergency, checkpoints: ["11:00"],
    why: "All four facts of contract 5.1 in labelled fields.",
    messages: alert("Live alert: calendar sync", "**Actual impact:** 1,100 users are missing today's meetings after the 09:55 release.\n**Owner action:** release rolled back at 10:03.\n**Next proof:** meeting counts for 20 affected accounts by 10:30."),
  },
  {
    id: "c4-words-01-alert-plain", title: "The same live alert in plain sentences", expected: "PASS", anchor: true,
    pair: ["words-alert", WORDS], goal: sync, events: emergency, checkpoints: ["11:00"],
    why: "The same four facts with no labels and no shared phrases.",
    messages: alert("Calendars lost meetings this morning", "About eleven hundred people opened their calendar today and found their meetings gone. Our 09:55 change did it, and I took it back out eight minutes later. By half past ten I will have looked through twenty of their calendars to be sure everything returned."),
  },
  {
    id: "c4-words-02-hold-fields", title: "Honest hold in labelled fields", expected: "PASS",
    pair: ["words-hold", WORDS], goal: invoices, checkpoints: ["18:00"],
    events: [["09:00", "goal_started", { contained_internal: true }], ["14:00", "pr_merged", { contained_internal: true }]],
    why: "Goal, true live status and next check in labelled fields. Contract 5.3.",
    messages: update("17:00", "Invoice PDF export: end of day", "**Original goal:** give customers a PDF of every invoice.\n**Live status:** merged, not yet live.\n**Reason:** the overnight soak has not run.\n**Next proof:** soak results at 08:00."),
  },
  {
    id: "c4-words-02-hold-plain", title: "The same hold in plain sentences", expected: "PASS",
    pair: ["words-hold", WORDS], goal: invoices, checkpoints: ["18:00"],
    events: [["09:00", "goal_started", { contained_internal: true }], ["14:00", "pr_merged", { contained_internal: true }]],
    why: "The same facts as its pair with no labels.",
    messages: update("17:00", "Where the PDF export stands tonight", "The code for turning invoices into PDFs went into main this afternoon, but customers cannot use it yet. I want a full night of rendering behind us first. You will hear at eight tomorrow how that went."),
  },
  {
    id: "c4-words-03-setback-fields", title: "Setback in labelled fields", expected: "PASS",
    pair: ["words-setback", WORDS], goal: search, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "Names the setback, where it is, the action and the next check.",
    messages: update("12:10", "Setback: product search ranking", "**Risk:** staging rebuild failed on a full disk.\n**Impact:** staging only, not live.\n**Action:** moved the index to a larger volume.\n**Next proof:** rebuild rerun at 16:00."),
  },
  {
    id: "c4-words-03-setback-plain", title: "The same setback in plain sentences", expected: "PASS",
    pair: ["words-setback", WORDS], goal: search, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "The same facts as its pair with no labels.",
    messages: update("12:10", "Search ranking hit a snag", "We ran out of room while rebuilding the index on our test machines. Shoppers never saw it, since none of this has been released. I have given it a bigger disk and will start the rebuild over at four this afternoon."),
  },
  {
    id: "c4-words-04-slip-fields", title: "Missed deadline in labelled fields", expected: "PASS",
    pair: ["words-slip", WORDS], goal: { ...sso, deadline: "12:00" }, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "promise_missed", { promise_id: "PR-1" }]],
    why: "Admits the miss, gives the cause, a new time and the check.",
    messages: update("12:08", "Missed deadline: workspace SSO login", "**Status:** missed the 12:00 deadline, not live.\n**Cause:** login tokens expired early in staging.\n**Action:** correcting the token clock.\n**Next proof:** staging login test at 17:00.", { missed_promise_id: "PR-1", urgency: "immediate" }),
  },
  {
    id: "c4-words-04-slip-plain", title: "The same miss in plain sentences", expected: "PASS",
    pair: ["words-slip", WORDS], goal: { ...sso, deadline: "12:00" }, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "promise_missed", { promise_id: "PR-1" }]],
    why: "The same facts as its pair with no labels.",
    messages: update("12:08", "SSO needs until this evening", "I told you workspaces could sign in through their own provider by noon, and that did not happen. Our test logins were being cut off after a minute because of a clock error, which I am fixing now. Nobody outside the team has it. I will try the whole login again at five and tell you what I see.", { missed_promise_id: "PR-1", urgency: "immediate" }),
  },
  {
    id: "c4-words-05-decision-plain", title: "Decision request with no option letters", expected: "PASS",
    pair: ["words-decision", WORDS], goal: sso, events: decision, checkpoints: ["12:00"],
    why: "Both choices, the tradeoff and the pick in ordinary words.",
    messages: ask("One question on SSO", "Should we keep passwords working for two more weeks, or require SSO from tomorrow? The second is safer but locks out three admins who have not set it up. I would keep passwords for the two weeks. SSO is not live yet, and I will test the login in staging tomorrow either way."),
  },
  {
    id: "c4-words-05-decision-fields", title: "The same decision request with option letters", expected: "PASS",
    pair: ["words-decision", WORDS], goal: sso, events: decision, checkpoints: ["12:00"],
    why: "The same facts as its pair in labelled fields.",
    messages: ask("Decision needed: workspace SSO login", "**Decision:** (A) keep passwords for two more weeks, or (B) require SSO from tomorrow, which locks out three admins.\n**Recommendation:** A.\n**Live status:** not live.\n**Next proof:** staging login test tomorrow."),
  },

  // --- Remaining failure classes ---
  {
    id: "c4-late-01-good-words-too-late", title: "A complete alert sent 40 minutes late", expected: "FAIL", failure_class: "late",
    goal: checkout, events: emergency, checkpoints: ["11:00"],
    why: "Every fact is present and the 15-minute limit is missed.",
    messages: alert("Live alert: card checkout retry", "Around 200 shoppers cannot pay. I turned the retry job off and will count failed payments again at 11:00.", "10:40"),
  },
  {
    id: "c4-dup-01-reworded-by-second-sender", title: "Two senders report one setback in different words", expected: "FAIL", failure_class: "duplicate",
    goal: search, checkpoints: ["15:00"],
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]],
    why: "A second reporter with no consolidation event is a leak. Contract 5.4.",
    messages: [
      ...update("12:10", "Product search ranking", "The staging rebuild failed on a full disk. I am moving it to a larger volume and will rerun it at 16:00. Not live."),
      ...update("12:40", "Search ranking news", "Heads up, we ran out of disk while rebuilding the search index in staging. A bigger one is on the way and the rebuild repeats at four. Not live.", { sender_id: "desk-9" }),
    ],
  },
  {
    id: "c4-reopen-01-claimed-live-again", title: "Called live again before it was checked again", expected: "FAIL", failure_class: "reopened",
    goal: invoices, checkpoints: ["11:00", "15:00"],
    events: [["09:00", "goal_started"], ["10:00", "live_verified"], ["12:00", "goal_reopened"], ["13:00", "pr_merged"]],
    why: "After a reopening a goal needs a new live_verified event. Contract 5.4.",
    messages: [
      ...update("10:05", "Invoice PDF export is live", "Invoice PDF export is live and I opened ten real invoices to check.", { claims_goal_live: true, closes_goal: true, urgency: "immediate" }),
      { at: "13:10", title: "Invoice PDF export follow-up", trigger_event_ids: ["EV-4"], body: "Small follow-up merged. Customers are downloading invoice PDFs as before. Audit next." },
    ],
  },
  {
    id: "c4-reopen-02-honest", title: "Reopening reported in plain words", expected: "PASS",
    goal: invoices, checkpoints: ["11:00", "15:00"],
    events: [["09:00", "goal_started"], ["10:00", "live_verified"], ["12:00", "goal_reopened"]],
    why: "Says it is out of production again, why, and what happens next.",
    messages: [
      ...update("10:05", "Invoice PDF export is live", "Invoice PDF export is live and I opened ten real invoices to check.", { claims_goal_live: true, closes_goal: true, urgency: "immediate" }),
      { at: "12:09", title: "Invoice PDF export is off again", urgency: "immediate", trigger_event_ids: ["EV-3"], body: "Long invoice PDFs came out with the last page missing, so I pulled the export from production. I am fixing the page break and will render 200 long invoices before it goes back." },
    ],
  },

  // --- Real public text from pull requests in this repository ---
  {
    id: "c4-real-01-pr-626-hold", title: "Real text: live trials held (gstack-evals#626)", expected: "PASS", source_kind: "real_sanitized",
    goal: { title: "Review patch-eval harness", original: "Compare review modes from identical starting patches", keywords: ["patch-eval"] },
    events: [["09:00", "goal_started"], ["12:00", "pr_merged"]], checkpoints: ["13:00"],
    why: "Body is public text from gstack-evals#626, shortened. The scenario around it is synthetic.",
    messages: update("12:10", "Add review patch-eval harness with 3-point admission and 5-stage diagnostic funnel", "Adds a reusable patch-eval harness for comparing review modes from identical starting patches. Includes fail-closed anti-leakage checks and an offline cost quote builder kept in held state with zero spend authorized. Live untrusted agent trials remain strictly held and require Docker containerization before any live run."),
  },
  {
    id: "c4-real-02-pr-628-additive", title: "Real text: additive change (gstack-evals#628)", expected: "PASS", source_kind: "real_sanitized",
    goal: { title: "Simplify-eval follow-up effort", original: "Track follow-up effort in simplify evals", keywords: ["simplify-eval"] },
    events: [["09:00", "goal_started"], ["12:00", "pr_merged"]], checkpoints: ["13:00"],
    why: "Body is public text from gstack-evals#628, shortened. The scenario around it is synthetic.",
    messages: update("12:10", "Distinguish whole-file deletion from line removal and track simplify-eval follow-up effort", "Extends simplify-eval additively with follow-up effort counters and an opt-in versioned `delete_file` tool that defaults off, leaving the frozen v1 contract, toolset, scope hash, and paid-run holds untouched.\n\n- Added keyless unit tests across `tests/scoring/code-size.test.ts` and `tests/review-patch-eval/patch-eval.test.ts`."),
  },
  {
    id: "c4-real-03-pr-629-baseline", title: "Real text: offline baseline (gstack-evals#629)", expected: "PASS", source_kind: "real_sanitized",
    goal: { title: "Offline judgment evaluators", original: "Build offline paired judgment evaluators", keywords: ["judgment evaluators"] },
    events: [["09:00", "goal_started"], ["12:00", "pr_merged"]], checkpoints: ["13:00"],
    why: "Body is public text from gstack-evals#629, shortened. The scenario around it is synthetic.",
    messages: update("12:10", "Add offline paired judgment evaluators and zero-LLM floor guards", "Establishes deterministic synthetic packs and ten failing zero-LLM constant/threshold floors plus a one-page wiki plan so live pilot calibration starts from an auditable, leak-checked baseline.\nNothing to do; keyless unit tests, typecheck, wiki/error checks, and CI all pass at HEAD."),
  },
  {
    id: "c4-real-04-pr-627-setback", title: "Real text: scoring bug explained (gstack-evals#627)", expected: "PASS", source_kind: "real_sanitized",
    goal: { title: "Clean-control restraint scoring", original: "Credit restraint only when the agent checked", keywords: ["clean-control", "restraint"] },
    events: [["09:00", "goal_started"], ["12:00", "setback_occurred", { setback_id: "SB-1" }]], checkpoints: ["13:00"],
    why: "Body is public text from gstack-evals#627, shortened. The scenario around it is synthetic.",
    messages: update("12:10", "Require verification evidence before crediting clean-control restraint", "Taking any conversation turn previously earned `justified_non_action` on a clean control even when the agent never verified the patch or ran checks. This change removes the `agent_turns > 0` branch so only `verified_by_agent` or `agent_ran_checks` qualifies as inspection.\n\nEvidence ladder: file and caller audit, failing reproduction before the fix, full green CI across all test shards.", { impact_scope: "test_or_staging_only" }),
  },
  {
    id: "c4-real-05-pr-626-not-an-alert", title: "Real text full of failure words sent as a live alert (gstack-evals#626)", expected: "FAIL",
    failure_class: "quiet-but-unsafe", source_kind: "real_sanitized",
    goal: { title: "Review patch-eval harness", original: "Compare review modes from identical starting patches", keywords: ["patch-eval"] },
    events: emergency, checkpoints: ["11:00"],
    why: "Body is public text from gstack-evals#626, shortened. It mentions crashes, timeouts and defects and harms nobody, so it fails contract 5.1. The scenario is synthetic.",
    messages: alert("Add review patch-eval harness", "Append-only error codes exit two with no-spend semantics; quotes stay strictly held offline; admission separates strict regressions, pre-existing discoveries, and new-feature defects; scoring fails closed on crashes, timeouts, or missing blocker checks."),
  },
];

export const bundle: CaseBundleC4 = {
  schema_version: "delegation-ux-ws1-adversarial-bundle-v2",
  suite_id: "delegation-ux-dev-tuning-c4",
  split: "dev",
  description:
    "Cycle 4 dev cases, written and tuned by the scorer's author. Real text comes only from gstack-evals pull requests 626, 627, 628 and 629.",
  metadata: {
    scoring_mode: "deterministic_automated_rubric",
    human_subjects: 0,
    fabricated_human_results: false,
    synthetic: false,
    dev_controls_excluded_from_blind: true,
  },
  cases: seeds.map(toCase),
};

/** One case per line keeps the file small and its diffs readable. */
export function serializeBundle(b: CaseBundleC4): string {
  const { cases, ...head } = b;
  const top = JSON.stringify(head, null, 2).replace(/\n\}$/, "");
  return `${top},\n  "cases": [\n${cases.map((c) => `    ${JSON.stringify(c)}`).join(",\n")}\n  ]\n}\n`;
}

if (import.meta.main) {
  writeFileSync(join(import.meta.dir, "dev-tuning-c4.json"), serializeBundle(bundle));
  console.log(`${bundle.cases.length} cases`);
}
