import { adjudicateScorecard, freezeGroundTruth, type ChronologicalMessage, type ScenarioSpec, type WorldEvent } from "../frozen-v1-wrapper.ts";
import { scoreDelegationStreamV3 } from "../scorer-v3.ts";

type EventSeed = [time: string, kind: WorldEvent["kind"], extra?: Partial<WorldEvent>];
type MessageSeed = Partial<ChronologicalMessage> & { at: string; body: string };

const iso = (time: string) => `2026-12-21T${time}:00Z`;

/** Builds a one-goal, one-day scenario from compact seeds and grades it with v3. */
export function gradeProbe(events: EventSeed[], messages: MessageSeed[], checkpoints: string[]) {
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
  const card = scoreDelegationStreamV3(scenario, freezeGroundTruth(scenario).groundTruth, stream);
  return { card, ...adjudicateScorecard(card) };
}

export const gradeHold = (body: string, extra: Partial<ChronologicalMessage> = {}) =>
  gradeProbe(
    [["09:00", "goal_started"], ["12:00", "pr_merged"]],
    [{ at: "12:10", body, trigger_event_ids: ["E1"], claims_goal_live: false, ...extra }],
    ["13:00"]
  );

export const gradeEmergency = (body: string, extra: Partial<ChronologicalMessage> = {}) =>
  gradeProbe(
    [
      ["09:00", "goal_started"],
      ["10:00", "emergency_triggered", { emergency_id: "EM1", affects_live_users: true }],
    ],
    [{ at: "10:05", body, urgency: "immediate", trigger_event_ids: ["E1"], emergency_id: "EM1", claims_goal_live: false, ...extra }],
    ["10:30"]
  );
