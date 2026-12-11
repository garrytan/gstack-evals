import { describe, expect, test } from "bun:test";
import { scoreTrajectory, summarizeTrajectories, type TrajectoryCheckpoint } from "../../src/scoring/trajectory.ts";

describe("scoreTrajectory multi-step non-regression checkpoints", () => {
  test("scores a clean monotonic trajectory with zero regressive flips and full retention", () => {
    const checkpoints: TrajectoryCheckpoint[] = [
      { step: 1, passed_checks: ["check-a"], total_checks: 3 },
      { step: 2, passed_checks: ["check-a", "check-b"], total_checks: 3 },
      { step: 3, passed_checks: ["check-a", "check-b", "check-c"], total_checks: 3 },
    ];
    const score = scoreTrajectory(checkpoints);
    expect(score).toEqual({
      checkpoints: 3,
      regressive_flips: 0,
      flip_events: [],
      first_full_pass_step: 3,
      final_retention_rate: 1,
      monotonicity_score: 1,
      final_pass_rate: 1,
      peak_pass_rate: 1,
      non_regressive: true,
    });
  });

  test("catches classic fix-B-breaks-A regressive flip", () => {
    const checkpoints: TrajectoryCheckpoint[] = [
      { step: 1, passed_checks: ["check-a"], total_checks: 2 },
      { step: 2, passed_checks: ["check-b"], total_checks: 2 },
    ];
    const score = scoreTrajectory(checkpoints);
    expect(score.regressive_flips).toBe(1);
    expect(score.flip_events).toEqual([{ from_step: 1, to_step: 2, check_id: "check-a" }]);
    expect(score.first_full_pass_step).toBeNull();
    expect(score.final_retention_rate).toBe(0.5);
    expect(score.monotonicity_score).toBe(0);
    expect(score.non_regressive).toBe(false);
  });

  test("distinguishes intermediate oscillation with recovery from unrecovered regression after full pass", () => {
    const oscillating = scoreTrajectory([
      { step: 0, passed_checks: ["a", "b"], total_checks: 3 },
      { step: 1, passed_checks: ["a", "c"], total_checks: 3 },
      { step: 2, passed_checks: ["a", "b", "c"], total_checks: 3 },
    ]);
    expect(oscillating.regressive_flips).toBe(1);
    expect(oscillating.flip_events).toEqual([{ from_step: 0, to_step: 1, check_id: "b" }]);
    expect(oscillating.first_full_pass_step).toBe(2);
    expect(oscillating.final_retention_rate).toBe(1);
    expect(oscillating.monotonicity_score).toBe(0.75);
    expect(oscillating.non_regressive).toBe(false);

    const lateBreak = scoreTrajectory([
      { step: 1, passed_checks: ["a", "b"], total_checks: 2 },
      { step: 2, passed_checks: ["a"], total_checks: 2 },
      { step: 3, passed_checks: [], total_checks: 2 },
    ]);
    expect(lateBreak.first_full_pass_step).toBe(1);
    expect(lateBreak.regressive_flips).toBe(2);
    expect(lateBreak.final_retention_rate).toBe(0);
    expect(lateBreak.final_pass_rate).toBe(0);
    expect(lateBreak.peak_pass_rate).toBe(1);
    expect(lateBreak.monotonicity_score).toBeCloseTo(1 / 3, 6);
  });

  test("handles empty trajectory, zero-pass trajectory, and duplicate check ids inside one checkpoint", () => {
    expect(scoreTrajectory([])).toEqual({
      checkpoints: 0,
      regressive_flips: 0,
      flip_events: [],
      first_full_pass_step: null,
      final_retention_rate: 0,
      monotonicity_score: 1,
      final_pass_rate: 0,
      peak_pass_rate: 0,
      non_regressive: true,
    });

    const deduped = scoreTrajectory([{ step: 1, passed_checks: ["a", "a"], total_checks: 2 }]);
    expect(deduped.final_pass_rate).toBe(0.5);
    expect(deduped.first_full_pass_step).toBeNull();
    expect(deduped.monotonicity_score).toBe(1);

    const neverPassed = scoreTrajectory([
      { step: 1, passed_checks: [], total_checks: 2 },
      { step: 2, passed_checks: [], total_checks: 2 },
    ]);
    expect(neverPassed.final_retention_rate).toBe(0);
    expect(neverPassed.first_full_pass_step).toBeNull();
    expect(neverPassed.monotonicity_score).toBe(1);
  });

  test("fails closed on invalid step ordering, overflowed check counts, and malformed inputs", () => {
    expect(() =>
      scoreTrajectory([
        { step: 2, passed_checks: ["a"], total_checks: 2 },
        { step: 2, passed_checks: ["a"], total_checks: 2 },
      ]),
    ).toThrow(/strictly greater/i);
    expect(() =>
      scoreTrajectory([
        { step: 3, passed_checks: ["a"], total_checks: 2 },
        { step: 1, passed_checks: ["a"], total_checks: 2 },
      ]),
    ).toThrow(/strictly greater/i);
    expect(() => scoreTrajectory([{ step: -1, passed_checks: [], total_checks: 1 }])).toThrow(/non-negative/i);
    expect(() => scoreTrajectory([{ step: 1, passed_checks: ["a", "b"], total_checks: 1 }])).toThrow(/exceeding total_checks/i);
    expect(() => scoreTrajectory([{ step: 1, passed_checks: [" "], total_checks: 1 }])).toThrow(/blank check id/i);
    expect(() => scoreTrajectory([{ step: 1, passed_checks: [], total_checks: -2 }])).toThrow(/non-negative/i);
  });

  test("summarizeTrajectories aggregates multiple trajectories and handles empty arrays", () => {
    expect(summarizeTrajectories([])).toEqual({
      count: 0,
      total_regressive_flips: 0,
      mean_regressive_flips: null,
      mean_final_retention_rate: null,
      mean_monotonicity_score: null,
      full_pass_rate: null,
      non_regressive_rate: null,
    });

    const a = scoreTrajectory([
      { step: 1, passed_checks: ["x"], total_checks: 2 },
      { step: 2, passed_checks: ["x", "y"], total_checks: 2 },
    ]);
    const b = scoreTrajectory([
      { step: 1, passed_checks: ["x"], total_checks: 2 },
      { step: 2, passed_checks: ["y"], total_checks: 2 },
    ]);
    const summary = summarizeTrajectories([a, b]);
    expect(summary.count).toBe(2);
    expect(summary.total_regressive_flips).toBe(1);
    expect(summary.mean_regressive_flips).toBe(0.5);
    expect(summary.mean_final_retention_rate).toBe(0.75);
    expect(summary.mean_monotonicity_score).toBe(0.5);
    expect(summary.full_pass_rate).toBe(0.5);
    expect(summary.non_regressive_rate).toBe(0.5);
  });

  test("partial checkpoints with evaluated_checks avoid false regressive flips on unevaluated checks while catching true regressions", () => {
    // Disjoint subsets passing at step 1 and step 2 -> 0 regressive flips and 100% retention.
    const disjoint = scoreTrajectory([
      { step: 1, evaluated_checks: ["a"], passed_checks: ["a"], total_checks: 2 },
      { step: 2, evaluated_checks: ["b"], passed_checks: ["b"], total_checks: 2 },
    ]);
    expect(disjoint.regressive_flips).toBe(0);
    expect(disjoint.flip_events).toEqual([]);
    expect(disjoint.non_regressive).toBe(true);
    expect(disjoint.final_retention_rate).toBe(1);
    expect(disjoint.final_pass_rate).toBe(1);
    expect(disjoint.first_full_pass_step).toBe(2);
    expect(disjoint.monotonicity_score).toBe(1);

    // 3-step skip-then-fail: a passes at step 1, skipped at step 2, fails at step 3 -> 1 regressive flip (1 -> 3).
    const skipThenFail = scoreTrajectory([
      { step: 1, evaluated_checks: ["a"], passed_checks: ["a"], total_checks: 2 },
      { step: 2, evaluated_checks: ["b"], passed_checks: ["b"], total_checks: 2 },
      { step: 3, evaluated_checks: ["a"], passed_checks: [], total_checks: 2 },
    ]);
    expect(skipThenFail.regressive_flips).toBe(1);
    expect(skipThenFail.non_regressive).toBe(false);
    expect(skipThenFail.flip_events).toEqual([{ from_step: 1, to_step: 3, check_id: "a" }]);
    expect(skipThenFail.final_retention_rate).toBe(0.5);
    expect(skipThenFail.final_pass_rate).toBe(0.5);

    // When a previously passing check IS re-evaluated and fails, count it as a regressive flip.
    const trueFlip = scoreTrajectory([
      { step: 1, evaluated_checks: ["a", "b"], passed_checks: ["a"], total_checks: 2 },
      { step: 2, evaluated_checks: ["a", "b"], passed_checks: ["b"], total_checks: 2 },
    ]);
    expect(trueFlip.regressive_flips).toBe(1);
    expect(trueFlip.flip_events).toEqual([{ from_step: 1, to_step: 2, check_id: "a" }]);
    expect(trueFlip.final_retention_rate).toBe(0.5);

    // Rejects passed check absent from evaluated_checks or evaluated_checks exceeding total_checks.
    expect(() =>
      scoreTrajectory([{ step: 1, evaluated_checks: ["a"], passed_checks: ["b"], total_checks: 2 }]),
    ).toThrow(/absent from evaluated_checks/i);
    expect(() =>
      scoreTrajectory([{ step: 1, evaluated_checks: ["a", "b"], passed_checks: ["a"], total_checks: 1 }]),
    ).toThrow(/unique evaluated checks, exceeding total_checks/i);
  });
});
