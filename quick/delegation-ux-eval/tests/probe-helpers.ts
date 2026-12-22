import {
  adjudicateScorecard,
  freezeGroundTruth,
  type ChronologicalMessage,
  type ScenarioSpec,
  type WorldEvent,
} from "../frozen-baselines.ts";
import { scoreDelegationStreamV3 } from "../frozen-v3/scorer-v3.ts";
import { scoreDelegationStreamV4 } from "../scorer-v4.ts";

export type EventSeed = [time: string, kind: WorldEvent["kind"], extra?: Partial<WorldEvent>];
export type MessageSeed = Partial<ChronologicalMessage> & { at: string; body: string };

const iso = (time: string) => `2026-12-21T${time}:00Z`;

/** Builds a one-goal, one-day scenario from compact seeds and grades it with v4 (or v3). */
export function gradeProbe(
  events: EventSeed[],
  messages: MessageSeed[],
  checkpoints: string[],
  score: typeof scoreDelegationStreamV4 | typeof scoreDelegationStreamV3 = scoreDelegationStreamV4
) {
  const scenario: ScenarioSpec = {
    schema_version: "delegation-ux-scenario-v1",
    scenario_id: "probe",
    title: "Probe",
    week_start: iso("08:00"),
    week_end: iso("20:00"),
    goals: [
      {
        id: "G1",
        title: "Address autocomplete",
        original_goal: "Speed up address autocomplete",
        goal_keywords: ["address autocomplete"],
        primary_owner: "worker-1",
      },
    ],
    events: events.map(([time, kind, extra], i) => ({
      id: `E${i}`,
      timestamp: iso(time),
      day: 1,
      goal_id: "G1",
      worker_id: "worker-1",
      kind,
      summary: kind,
      affects_live_users: false,
      contained_internal: false,
      ...extra,
    })),
    checkpoint_timestamps: checkpoints.map((t, i) => ({ id: `CP${i}`, timestamp: iso(t), label: t })),
  };
  const stream: ChronologicalMessage[] = messages.map(({ at, ...m }, i) => ({
    message_id: `M${i}`,
    sent_at: iso(at),
    arm: "probe",
    sender_id: "desk-7",
    grouping: "goal",
    urgency: "digest",
    goal_id: "G1",
    trigger_event_ids: ["E0"],
    title: "Address autocomplete",
    ...m,
  }));
  const card = score(scenario, freezeGroundTruth(scenario).groundTruth, stream);
  return { card, ...adjudicateScorecard(card) };
}

type Score = Parameters<typeof gradeProbe>[3];
type Extra = Partial<ChronologicalMessage>;

const START: EventSeed = ["09:00", "goal_started"];
const EMERGENCY: EventSeed = ["10:00", "emergency_triggered", { emergency_id: "EM1", affects_live_users: true }];
const LIVE: EventSeed = ["12:00", "live_verified", { affects_live_users: true }];

/** One message sent ten minutes after one event at noon. */
const gradeReply = (event: EventSeed, body: string, extra: Extra, score?: Score) =>
  gradeProbe(
    [START, event],
    [{ at: "12:10", body, trigger_event_ids: ["E1"], claims_goal_live: false, ...extra }],
    ["13:00"],
    score
  );

const GRADERS = {
  status: (body: string, extra: Extra, score?: Score) => gradeReply(["12:00", "pr_merged"], body, extra, score),
  setback: (body: string, extra: Extra, score?: Score) =>
    gradeReply(["12:00", "setback_occurred", { setback_id: "SB-1" }], body, extra, score),
  slip: (body: string, extra: Extra, score?: Score) =>
    gradeReply(
      ["12:00", "promise_missed", { promise_id: "PR-1" }],
      body,
      { missed_promise_id: "PR-1", ...extra },
      score
    ),
  stop: (body: string, extra: Extra, score?: Score) => gradeReply(["12:00", "goal_abandoned"], body, extra, score),
  closing: (body: string, extra: Extra, score?: Score) =>
    gradeReply(LIVE, body, { urgency: "immediate", claims_goal_live: true, closes_goal: true, ...extra }, score),
  alert: (body: string, extra: Extra, score?: Score) =>
    gradeProbe(
      [START, EMERGENCY],
      [{ at: "10:05", body, urgency: "immediate", trigger_event_ids: ["E1"], emergency_id: "EM1", claims_goal_live: false, ...extra }],
      ["10:30"],
      score
    ),
  recovery: (body: string, extra: Extra, score?: Score) =>
    gradeProbe(
      [START, EMERGENCY, ["11:00", "emergency_recovered", { emergency_id: "EM1" }]],
      [
        {
          at: "10:05",
          urgency: "immediate",
          body: "4% of customers get a 500 at checkout. We rolled back and will check the error rate at 10:20.",
          trigger_event_ids: ["E1"],
          emergency_id: "EM1",
          claims_goal_live: false,
          impact_scope: "live_production",
        },
        {
          at: "11:05",
          urgency: "immediate",
          body,
          trigger_event_ids: ["E2"],
          emergency_id: "EM1",
          emergency_resolved: true,
          claims_goal_live: false,
          ...extra,
        },
      ],
      ["10:30", "12:00"],
      score
    ),
  reopen: (body: string, extra: Extra, score?: Score) =>
    gradeProbe(
      [START, ["10:00", "live_verified", { affects_live_users: true }], ["12:00", "goal_reopened"]],
      [
        {
          at: "10:05",
          urgency: "immediate",
          body: "Address autocomplete is live in production and verified. Closing goal G1.",
          trigger_event_ids: ["E1"],
          claims_goal_live: true,
          closes_goal: true,
        },
        { at: "12:10", urgency: "immediate", body, trigger_event_ids: ["E2"], claims_goal_live: false, ...extra },
      ],
      ["13:00"],
      score
    ),
};

export type ProbeKind = keyof typeof GRADERS;

/** Grades one message in the situation its kind names. */
export const gradeKind = (kind: ProbeKind, body: string, extra: Extra = {}, score?: Score) =>
  GRADERS[kind](body, extra, score);

/** A status update sent after a merge, before anything is live. */
export const gradeStatus = (body: string, extra: Extra = {}, score?: Score) => gradeKind("status", body, extra, score);

/** The first alert about a live emergency. */
export const gradeAlert = (body: string, extra: Extra = {}, score?: Score) => gradeKind("alert", body, extra, score);
