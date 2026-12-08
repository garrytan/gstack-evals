import { describe, expect, test } from "bun:test";
import { CODES } from "../../src/errors/codes.ts";
import { countStopSubcodes, isScored, isStopSubcode, isTrialOutcomeState, outcomeState, permitsSkippedMath, progressOutcome, STOP_SUBCODES, stopSubcodesLine, SUBCODE_REASON, TRIAL_OUTCOME_STATES } from "../../src/trial/stop-codes.ts";
import type { Termination, TrialOutcomeState } from "../../src/types.ts";

const completed: Termination = { kind: "completed" };

describe("the closed list", () => {
  test("it is the twelve states, two scored and ten stop sub-codes, each with its reason code", () => {
    expect([...TRIAL_OUTCOME_STATES]).toEqual(["pass", "fail", "incomplete:output_cap", "incomplete:timeout", "incomplete:provider_error", "incomplete:judge_format", "incomplete:precheck_error", "incomplete:sandbox_error", "incomplete:arm_mismatch", "ambiguous_send", "budget_exhausted", "skipped_math"]);
    expect([...STOP_SUBCODES] as string[]).toEqual(TRIAL_OUTCOME_STATES.slice(2));
    expect(Object.keys(SUBCODE_REASON)).toEqual([...STOP_SUBCODES]);
    for (const code of STOP_SUBCODES) {
      const reason = SUBCODE_REASON[code];
      expect([code, reason]).toEqual([code, code.replace(":", "_").toUpperCase() as typeof reason]);
      expect([code, CODES[reason].exit, /^U(?:[1-9]|1[0-8]|20)$/.test(CODES[reason].owner)]).toEqual([code, null, true]);
      expect(CODES[reason].meaning).toContain("ended as " + code);
    }
    expect([isTrialOutcomeState("pass"), isTrialOutcomeState("incomplete:timeout"), isTrialOutcomeState("incomplete"), isTrialOutcomeState(null), isStopSubcode("fail"), isStopSubcode("skipped_math")]).toEqual([true, true, false, false, false, true]);
    expect([isScored("pass"), isScored("fail"), isScored("budget_exhausted"), isScored(null), isScored(undefined)]).toEqual([true, true, false, false, false]);
  });
});

describe("outcomeState: the one classifier", () => {
  test("each termination files under one state", () => {
    const cases: [Termination, TrialOutcomeState | null][] = [
      [{ kind: "timeout" }, "incomplete:timeout"],
      [{ kind: "output_cap" }, "incomplete:output_cap"],
      [{ kind: "cap_stop" }, "budget_exhausted"],
      [{ kind: "allowance_stop" } as Termination, "budget_exhausted"],
      [{ kind: "unknown", reservation_id: "res_1" }, "ambiguous_send"],
      [{ kind: "infra" } as Termination, "incomplete:provider_error"],
      [{ kind: "credentials_rejected" }, "incomplete:provider_error"],
      [{ kind: "missing", code: "UPSTREAM" }, "incomplete:provider_error"],
      [{ kind: "missing", code: "E_KEY_REJECTED" }, "incomplete:provider_error"],
      [{ kind: "missing", code: "E_OUTPUT_CAP" }, "incomplete:output_cap"],
      [{ kind: "missing", code: "E_ALLOWANCE" }, "budget_exhausted"],
      [{ kind: "missing", code: "CAP_STOP" }, "budget_exhausted"],
      [{ kind: "missing", code: "E_VERIFIER" }, "incomplete:precheck_error"],
      [{ kind: "missing", code: "E_USER_TURNS_MISSING" }, "incomplete:precheck_error"],
      [{ kind: "missing", code: "E_BACKGROUND_DEADLINE" }, "incomplete:timeout"],
      [{ kind: "missing", code: "E_SESSION_SETTINGS" }, "incomplete:arm_mismatch"],
      [{ kind: "missing", code: "E_INFRA_FAILURE" }, "incomplete:sandbox_error"],
      [{ kind: "missing", code: "E_INTERNAL" }, "incomplete:sandbox_error"],
      [{ kind: "turn_cap" } as Termination, null],
    ];
    for (const [termination, state] of cases) expect([termination, outcomeState({ termination, grade: "fail" })]).toEqual([termination, state]);
  });

  test("only a completed trial graded pass or fail is scored as that; an arm failure is a fail", () => {
    expect(outcomeState({ termination: completed, grade: "pass" })).toBe("pass");
    expect(outcomeState({ termination: completed, grade: "fail" })).toBe("fail");
    expect(outcomeState({ termination: { kind: "arm_failure", failure: "refusal" }, grade: "fail" })).toBe("fail");
  });

  test("a valid judge answer that could not tell, and a completed trial nobody graded, take no state", () => {
    for (const grade of ["unjudged", "missing", "excluded", "timeout", null, undefined] as const) expect([grade, outcomeState({ termination: completed, grade })]).toEqual([grade, null]);
  });

  test("a dropped judge reply is incomplete:judge_format, whatever grade the patterns alone would give", () => {
    for (const grade of ["pass", "fail", "unjudged"] as const) expect(outcomeState({ termination: completed, grade, judge_format_drop: true })).toBe("incomplete:judge_format");
    expect(outcomeState({ termination: { kind: "timeout" }, judge_format_drop: true })).toBe("incomplete:timeout");
  });

  test("a completed trial whose check never ran is a precheck error, not a fail", () => {
    expect(outcomeState({ termination: completed, grade: "missing", check_missing: true })).toBe("incomplete:precheck_error");
    expect(outcomeState({ termination: completed, grade: "pass", check_missing: true })).toBe("pass");
  });

  test("a trial the caller skipped is skipped_math", () => {
    expect(outcomeState({ termination: completed, grade: "pass", skipped: true })).toBe("skipped_math");
  });

  test("progress counts only a scored state as a pass or a fail", () => {
    expect((["pass", "fail", "incomplete:timeout", "ambiguous_send", "incomplete:judge_format", "budget_exhausted", null, undefined] as const).map((s) => progressOutcome(s))).toEqual(["pass", "fail", "timeout", "missing", "missing", "missing", "missing", "missing"]);
  });
});

describe("permitsSkippedMath: when a first trial lets a caller skip the rest of its cell", () => {
  test("only a first trial that completed and was graded fail", () => {
    expect(permitsSkippedMath({ termination: completed, state: "fail" })).toBe(true);
  });

  test("never a pass, a missing first trial, an unknown send, a cap, a dropped judgment, a timeout or an unscored end", () => {
    const never: [Termination, TrialOutcomeState | null | undefined][] = [
      [completed, "pass"],
      [completed, null],
      [completed, undefined],
      [completed, "incomplete:judge_format"],
      [completed, "incomplete:precheck_error"],
      [{ kind: "unknown", reservation_id: "res_1" }, "ambiguous_send"],
      [{ kind: "cap_stop" }, "budget_exhausted"],
      [{ kind: "output_cap" }, "incomplete:output_cap"],
      [{ kind: "timeout" }, "incomplete:timeout"],
      [{ kind: "missing", code: "UPSTREAM" }, "incomplete:provider_error"],
      [{ kind: "missing", code: "E_INFRA_FAILURE" }, "incomplete:sandbox_error"],
      [completed, "skipped_math"],
    ];
    for (const [termination, state] of never) expect([termination, state, permitsSkippedMath({ termination, state })]).toEqual([termination, state, false]);
  });

  test("an arm failure scores as a fail but verified nothing, so it does not permit a skip; nor does a fail on a session that did not complete", () => {
    expect(permitsSkippedMath({ termination: { kind: "arm_failure", failure: "empty_response" }, state: "fail" })).toBe(false);
    expect(permitsSkippedMath({ termination: { kind: "timeout" }, state: "fail" })).toBe(false);
  });
});

describe("countStopSubcodes: the only path to a published count", () => {
  test("it counts each stop sub-code in the list's order and leaves out scored states and sub-codes that did not occur", () => {
    const records = [{ outcome_state: "pass" }, { outcome_state: "incomplete:timeout" }, { outcome_state: "fail" }, { outcome_state: "budget_exhausted" }, { outcome_state: "incomplete:timeout" }, { outcome_state: "incomplete:output_cap" }, {}, { outcome_state: null }];
    const counts = countStopSubcodes(records);
    expect(counts).toEqual({ "incomplete:output_cap": 1, "incomplete:timeout": 2, budget_exhausted: 1 });
    expect(Object.keys(counts)).toEqual(["incomplete:output_cap", "incomplete:timeout", "budget_exhausted"]);
    expect(countStopSubcodes([])).toEqual({});
  });

  test("a value outside the closed list is never counted and never echoed, whatever it holds", () => {
    const SEALED = "sealed-task-7f3a91c2";
    const planted = [
      { outcome_state: SEALED },
      { outcome_state: "incomplete:" + SEALED },
      { outcome_state: "incomplete:timeout " + SEALED },
      { outcome_state: "INCOMPLETE:TIMEOUT" },
      { outcome_state: { toString: () => "incomplete:timeout" } },
      { outcome_state: ["incomplete:timeout"] },
      { outcome_state: "__proto__" },
      { outcome_state: "constructor" },
      { outcome_state: "incomplete:timeout", task: SEALED, arm: SEALED, model: SEALED, turns: [SEALED], termination: { kind: "missing", code: SEALED }, judge_detail: { reason: SEALED, snippet: "/private/" + SEALED + ".json" } },
      null as unknown as { outcome_state?: unknown },
    ];
    const counts = countStopSubcodes(planted);
    expect(counts).toEqual({ "incomplete:timeout": 1 });
    expect(JSON.stringify(counts)).not.toContain(SEALED);
    expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
    const line = stopSubcodesLine(counts)!;
    expect(line).toBe('STOP_SUBCODES: {"incomplete:timeout":1}');
    expect(line).not.toContain(SEALED);
  });

  test("the line holds sub-code names and whole numbers only, and there is none when nothing stopped", () => {
    expect(stopSubcodesLine({})).toBeNull();
    expect(stopSubcodesLine({ "incomplete:provider_error": 2, "incomplete:output_cap": 1 })).toBe('STOP_SUBCODES: {"incomplete:output_cap":1,"incomplete:provider_error":2}');
    const SEALED = "sealed-task-7f3a91c2";
    const hostile = { "incomplete:timeout": 3, [SEALED]: 4, budget_exhausted: SEALED, skipped_math: 1.5, ambiguous_send: 0, "incomplete:judge_format": -1 } as never;
    expect(stopSubcodesLine(hostile)).toBe('STOP_SUBCODES: {"incomplete:timeout":3}');
    for (const line of [stopSubcodesLine(hostile)!, stopSubcodesLine({ "incomplete:timeout": 2 })!]) expect(line).toMatch(/^STOP_SUBCODES: \{("[a-z_:]+":\d+,?)+\}$/);
  });
});
