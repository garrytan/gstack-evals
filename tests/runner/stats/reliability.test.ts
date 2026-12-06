// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { clusteredPairedDelta } from "../../../src/runner/stats/paired.ts";
import {
  buildSliceMatrix,
  classifyLanes,
  classifyTaskLane,
  compareReliability,
  evaluateRegressionGate,
  formatSliceMatrixMarkdown,
  pairedReliabilityDelta,
  passAt1,
  passAtK,
  passPowerK,
  percentile,
  summarizeReliability,
  type SliceTrialRow,
} from "../../../src/runner/stats/reliability.ts";
import { reliabilityByModel, reliabilitySummary, type WorkbenchReliabilitySession } from "../../../src/workbench/stats.ts";

describe("combinatorial pass@1, pass@k, and pass^k", () => {
  test("pins exact worked examples (Chen et al. 2021 pass@k and finite-sample pass^k)", () => {
    // n=10, c=3, k=3: C(7,3)/C(10,3) = 35/120 => pass@3 = 85/120 = 17/24; C(3,3)/C(10,3) = 1/120
    expect(passAt1(10, 3)).toBe(0.3);
    expect(passAtK(10, 3, 1)).toBe(0.3);
    expect(passPowerK(10, 3, 1)).toBe(0.3);
    expect(passAtK(10, 3, 3)).toBeCloseTo(17 / 24, 15);
    expect(passPowerK(10, 3, 3)).toBeCloseTo(1 / 120, 15);

    // n=5, c=4, k=3: n-c=1 < 3 => pass@3 = 1; C(4,3)/C(5,3) = 4/10 = 0.4
    expect(passAtK(5, 4, 3)).toBe(1);
    expect(passPowerK(5, 4, 3)).toBeCloseTo(0.4, 15);

    // n=10, c=5, k=3: C(5,3)/C(10,3) = 10/120 = 1/12; pass@3 = 1 - 10/120 = 11/12
    expect(passAtK(10, 5, 3)).toBeCloseTo(11 / 12, 15);
    expect(passPowerK(10, 5, 3)).toBeCloseTo(1 / 12, 15);

    // k=1 avoids 1 - (n-c)/n IEEE-754 drift
    expect(passAtK(3, 1, 1)).toBe(1 / 3);
    expect(passPowerK(3, 1, 1)).toBe(1 / 3);
  });

  test("for n = k = 3, pass^3 is 1 iff all 3/3 pass else 0", () => {
    expect([passPowerK(3, 3, 3), passPowerK(3, 2, 3), passPowerK(3, 1, 3), passPowerK(3, 0, 3)]).toEqual([1, 0, 0, 0]);
    expect([passAtK(3, 3, 3), passAtK(3, 2, 3), passAtK(3, 1, 3), passAtK(3, 0, 3)]).toEqual([1, 1, 1, 0]);
  });

  test("returns null when k > n and stays finite for large n without factorial overflow", () => {
    expect(passAt1(0, 0)).toBeNull();
    expect(passAtK(2, 2, 3)).toBeNull();
    expect(passPowerK(2, 2, 3)).toBeNull();
    expect(passAtK(0, 0, 1)).toBeNull();
    expect(passPowerK(0, 0, 1)).toBeNull();

    const bigAt = passAtK(1000, 500, 10);
    const bigPow = passPowerK(1000, 500, 10);
    expect(bigAt).not.toBeNull();
    expect(bigPow).not.toBeNull();
    expect(bigAt!).toBeGreaterThan(0.99);
    expect(bigAt!).toBeLessThan(1);
    expect(bigPow!).toBeGreaterThan(0);
    expect(bigPow!).toBeLessThan(0.002);
  });

  test("rejects invalid counts", () => {
    expect(() => passAt1(-1, 0)).toThrow(RangeError);
    expect(() => passAtK(3, 4, 3)).toThrow(RangeError);
    expect(() => passPowerK(3, -1, 3)).toThrow(RangeError);
    expect(() => passPowerK(3, 2, 0)).toThrow(RangeError);
    expect(() => passAtK(3.5, 1, 1)).toThrow(RangeError);
  });
});

describe("suite reliability and clustered paired arm deltas", () => {
  test("summarizeReliability handles mixed trial counts and skips ungraded null trials", () => {
    const summary = summarizeReliability([
      { task: "t1", passed: true },
      { task: "t1", passed: true },
      { task: "t1", passed: true },
      { task: "t2", passed: true },
      { task: "t2", passed: false },
      { task: "t2", passed: true },
      { task: "t3", passed: 1 },
      { task: "t3", passed: 0 },
      { task: "t3", passed: null },
    ]);
    expect(summary.tasks).toBe(3);
    expect(summary.eligible_k_tasks).toBe(2);
    expect(summary.trials).toBe(8);
    expect(summary.ungraded_trials).toBe(1);
    expect(summary.min_trials_per_task).toBe(2);
    // pass@1: mean(1, 2/3, 1/2) = 13/18
    expect(summary.pass_at_1!).toBeCloseTo(13 / 18, 12);
    // pass^3 over eligible tasks (t1=1, t2=0) = 0.5
    expect(summary.pass_pow_k!).toBeCloseTo(0.5, 12);
    expect(summary.pass_at_k!).toBeCloseTo(1, 12);

    // ungraded_trials respects options.tasks filter and ungraded-only tasks stay in per_task when unfiltered
    const filtered = summarizeReliability(
      [
        { task: "A", passed: true },
        { task: "B", passed: null },
      ],
      { tasks: ["A"] },
    );
    expect(filtered.ungraded_trials).toBe(0);
    expect(filtered.min_trials_per_task).toBe(1);
    expect(filtered.per_task.map((t) => t.task)).toEqual(["A"]);

    const filteredOwnUngraded = summarizeReliability(
      [
        { task: "A", passed: true },
        { task: "A", passed: null },
        { task: "B", passed: null },
      ],
      { tasks: ["A"] },
    );
    expect(filteredOwnUngraded.ungraded_trials).toBe(1);

    const unfilteredUngradedOnly = summarizeReliability([
      { task: "A", passed: true },
      { task: "A", passed: true },
      { task: "A", passed: true },
      { task: "B", passed: null },
    ]);
    expect(unfilteredUngradedOnly.tasks).toBe(1);
    expect(unfilteredUngradedOnly.pass_at_1).toBe(1);
    expect(unfilteredUngradedOnly.ungraded_trials).toBe(1);
    expect(unfilteredUngradedOnly.min_trials_per_task).toBe(0);
    expect(unfilteredUngradedOnly.per_task.map((t) => [t.task, t.n, t.pass_at_1])).toEqual([
      ["A", 3, 1],
      ["B", 0, null],
    ]);
  });

  test("paired arm delta matches clusteredPairedDelta from paired.ts with task and family clustering", () => {
    // 6 tasks across 3 clusters; candidate converts 2/3 tasks into 3/3 so pass^3 jumps +0.5 while pass@1 jumps +1/6
    const control = [
      ...["a1", "a2", "b1", "b2", "c1", "c2"].flatMap((t) => [
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: false },
      ]),
    ];
    const candidate = [
      ...["a1", "a2", "b1"].flatMap((t) => [
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: true },
      ]),
      ...["b2", "c1", "c2"].flatMap((t) => [
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: true },
        { task: t, cluster: t[0], passed: false },
      ]),
    ];

    const comp = compareReliability(control, candidate, { k: 3, seed: 42, draws: 2000 });
    expect(comp.pass_pow_k).not.toBeNull();
    expect(comp.pass_pow_k!.n_tasks).toBe(6);
    expect(comp.pass_pow_k!.n_clusters).toBe(3);
    expect(comp.pass_pow_k!.control_mean).toBe(0);
    expect(comp.pass_pow_k!.candidate_mean).toBe(0.5);
    expect(comp.pass_pow_k!.delta).toBe(0.5);

    const direct = clusteredPairedDelta(
      [
        { id: "a1", cluster: "a", a: 0, b: 1 },
        { id: "a2", cluster: "a", a: 0, b: 1 },
        { id: "b1", cluster: "b", a: 0, b: 1 },
        { id: "b2", cluster: "b", a: 0, b: 0 },
        { id: "c1", cluster: "c", a: 0, b: 0 },
        { id: "c2", cluster: "c", a: 0, b: 0 },
      ],
      { seed: 42, draws: 2000 },
    );
    expect(comp.pass_pow_k!.ci95).toEqual(direct.ci95);
    expect(comp.pass_pow_k!.p_two_sided).toBe(direct.p_two_sided);
    expect(comp.pass_pow_k!.p_method).toBe("exact-sign-flip");

    // 1-trial control yields null pass^3 delta while pass@1 delta still computes
    const singleTrialControl = ["a1", "a2", "b1", "b2"].map((task) => ({ task, passed: false }));
    const threeTrialCand = ["a1", "a2", "b1", "b2"].flatMap((task) => [
      { task, passed: true },
      { task, passed: true },
      { task, passed: true },
    ]);
    expect(pairedReliabilityDelta(singleTrialControl, threeTrialCand, { metric: "pass_pow_k", k: 3 })).toBeNull();
    const p1 = pairedReliabilityDelta(singleTrialControl, threeTrialCand, { metric: "pass_at_1", k: 3, seed: 7, draws: 1000 });
    expect(p1?.delta).toBe(1);

    // Conflicting cluster ids across arms fail closed
    expect(() =>
      compareReliability(
        [{ task: "t1", cluster: "repoA", passed: true }],
        [{ task: "t1", cluster: "repoB", passed: true }],
      ),
    ).toThrow(/cluster differs/);
  });
});

describe("classifyLanes and evaluateRegressionGate", () => {
  test("classifies every boundary cleanly into regression, above_target, capability, below_target, and floor", () => {
    expect(classifyTaskLane(1.0)).toBe("regression");
    expect(classifyTaskLane(0.95)).toBe("regression");
    expect(classifyTaskLane(0.9499)).toBe("above_target");
    expect(classifyTaskLane(0.7001)).toBe("above_target");
    expect(classifyTaskLane(0.70)).toBe("capability");
    expect(classifyTaskLane(0.55)).toBe("capability");
    expect(classifyTaskLane(0.40)).toBe("capability");
    expect(classifyTaskLane(0.3999)).toBe("below_target");
    expect(classifyTaskLane(0.10)).toBe("below_target");
    expect(classifyTaskLane(0.0999)).toBe("floor");
    expect(classifyTaskLane(0.0)).toBe("floor");
    expect(() => classifyTaskLane(-0.01)).toThrow(RangeError);
    expect(() => classifyTaskLane(1.01)).toThrow(RangeError);

    const out = classifyLanes({
      t_reg: 0.95,
      t_watch: 0.80,
      t_cap_hi: 0.70,
      t_cap_lo: 0.40,
      t_below: 0.25,
      t_floor: 0.05,
      t_missing: null,
    });
    expect(out.counts).toEqual({ regression: 1, capability: 2, above_target: 1, below_target: 1, floor: 1 });
    expect(out.total).toBe(6);
    expect(out.unclassified).toEqual(["t_missing"]);
    expect(out.by_lane.regression).toEqual(["t_reg"]);
    expect(out.by_lane.capability).toEqual(["t_cap_hi", "t_cap_lo"]);
  });

  test("classifyLanes emits regression_alerts when optional current vs ref metrics regress on regression-lane tasks", () => {
    const out = classifyLanes([
      { task: "t_reg", pass_rate: 1.0, current_pass_rate: 0.95, cost_usd: 1.30, ref_cost_usd: 1.0, p95_latency_s: 15, ref_p95_latency_s: 10 },
      { task: "t_cap", pass_rate: 0.50, current_pass_rate: 0.30, cost_usd: 2.00, ref_cost_usd: 1.0, p95_latency_s: 30, ref_p95_latency_s: 10 },
    ]);
    expect(out.regression_alerts.map((f) => f.kind).sort()).toEqual(["cost_spike", "latency_spike", "pass_rate_drop"]);
    expect(out.regression_alerts.every((f) => f.slice === "t_reg")).toBe(true);
  });

  test("evaluateRegressionGate enforces strict >2pp pass drop and >20% cost/p95 latency spikes with float-safe boundaries", () => {
    const ref = [
      { slice: "exact_bound", pass_at_1: 0.98, mean_cost_usd: 0.14, p95_latency_s: 10.0 },
      { slice: "over_bound", pass_at_1: 0.98, mean_cost_usd: 1.00, p95_latency_s: 10.0 },
      { slice: "cap_slice", pass_at_1: 0.60, mean_cost_usd: 1.00, p95_latency_s: 10.0 },
      { slice: "zero_ref", pass_at_1: 1.00, mean_cost_usd: 0, p95_latency_s: 0 },
    ];
    const cur = [
      // Exact 2.0pp drop (0.98 - 0.96 = 0.020000000000000018 in IEEE-754) and exact +20% (0.14 * 1.2 = 0.168)
      { slice: "exact_bound", arm: "cand", pass_at_1: 0.96, mean_cost_usd: 0.168, p95_latency_s: 12.0 },
      // Strict violations: 2.1pp drop, +21% cost, +21% p95 latency
      { slice: "over_bound", arm: "cand", pass_at_1: 0.959, mean_cost_usd: 1.21, p95_latency_s: 12.1 },
      // Capability slice regresses heavily but is outside >=95% regression lane
      { slice: "cap_slice", arm: "cand", pass_at_1: 0.40, mean_cost_usd: 3.00, p95_latency_s: 30.0 },
      // Zero reference cost/latency never yields Infinity/NaN or false spike flags
      { slice: "zero_ref", arm: "cand", pass_at_1: 1.00, mean_cost_usd: 0.50, p95_latency_s: 5.0 },
    ];

    const gate = evaluateRegressionGate(cur, ref);
    expect(gate.passed).toBe(false);
    expect(gate.checked_slices).toBe(4);
    expect(gate.regression_slices).toEqual(["exact_bound", "over_bound", "zero_ref"]);
    expect(gate.flags.map((f) => [f.slice, f.kind])).toEqual([
      ["over_bound", "pass_rate_drop"],
      ["over_bound", "cost_spike"],
      ["over_bound", "latency_spike"],
    ]);

    // Empty inputs report insufficient_data rather than a false pass
    const emptyGate = evaluateRegressionGate([], []);
    expect([emptyGate.status, emptyGate.passed, emptyGate.checked_slices]).toEqual(["insufficient_data", null, 0]);
    expect(evaluateRegressionGate([], ref).status).toBe("insufficient_data");

    // Candidate's degraded lane label must never exempt a saturated reference from the regression gate
    const overrideAttempt = evaluateRegressionGate(
      [{ slice: "s", arm: "cand", lane: "capability", pass_at_1: 0.50 }],
      [{ slice: "s", pass_at_1: 1.0 }],
    );
    expect(overrideAttempt.status).toBe("fail");
    expect(overrideAttempt.passed).toBe(false);
    expect(overrideAttempt.flags.map((f) => f.kind)).toEqual(["pass_rate_drop"]);

    // Missing candidate observations on a regression slice report insufficient_data
    const missingCand = evaluateRegressionGate(
      [{ slice: "s", arm: "cand", pass_at_1: null }],
      [{ slice: "s", pass_at_1: 1.0 }],
    );
    expect(missingCand.status).toBe("insufficient_data");
    expect(missingCand.passed).toBeNull();
    expect(missingCand.unmeasured_regression_slices).toEqual(["s"]);
  });

  test("classifyLanes honors custom regression_min_pass_rate for both lane counts and alerts", () => {
    const out = classifyLanes(
      [{ task: "a", pass_rate: 0.92, current_pass_rate: 0.60 }],
      { thresholds: { regression_min_pass_rate: 0.90 } },
    );
    expect(out.counts.regression).toBe(1);
    expect(out.regression_alerts.map((f) => f.kind)).toEqual(["pass_rate_drop"]);
  });
});

describe("percentile, buildSliceMatrix, and formatSliceMatrixMarkdown", () => {
  test("percentile matches Type-7 linear interpolation and handles empty/zero inputs", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95)!).toBeCloseTo(19.05, 12);
    expect(percentile([0, 0, 0], 0.95)).toBe(0);
  });

  test("buildSliceMatrix handles 3-trial pass^3, <3-trial null pass^3, empty slices, zero cost/latency, and regression flags", () => {
    const trials: SliceTrialRow[] = [
      // Slice "<=300L" (regression lane on stable: 100% pass@1, 3 trials/task)
      ...["s1", "s2"].flatMap((task) => [
        { task, arm: "stable", slice: "<=300L", passed: true, cost_usd: 0.50, wall_ms: 10_000 },
        { task, arm: "stable", slice: "<=300L", passed: true, cost_usd: 0.50, wall_ms: 20_000 },
        { task, arm: "stable", slice: "<=300L", passed: true, cost_usd: 0.50, wall_ms: 30_000 },
        // candidate drops 1 of 3 on s2 (5/6 = 83.3% -> 16.7pp drop), costs 0.70 (+40%), latency 40s (+33% p95)
        { task, arm: "candidate", slice: "<=300L", passed: true, cost_usd: 0.70, wall_s: 15 },
        { task, arm: "candidate", slice: "<=300L", passed: true, cost_usd: 0.70, wall_s: 25 },
        { task, arm: "candidate", slice: "<=300L", passed: task === "s1", cost_usd: 0.70, wall_s: 40 },
      ]),
      // Slice ">300L": only 2 trials on task b2 => pass_pow_3 MUST be null; zero cost and zero latency
      { task: "b1", arm: "stable", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b1", arm: "stable", slice: ">300L", passed: false, cost_usd: 0, wall_ms: 0 },
      { task: "b1", arm: "stable", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b2", arm: "stable", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b2", arm: "stable", slice: ">300L", passed: false, cost_usd: 0, wall_ms: 0 },
      { task: "b1", arm: "candidate", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b1", arm: "candidate", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b1", arm: "candidate", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b2", arm: "candidate", slice: ">300L", passed: true, cost_usd: 0, wall_ms: 0 },
      { task: "b2", arm: "candidate", slice: ">300L", passed: false, cost_usd: 0, wall_ms: 0 },
    ];

    const matrix = buildSliceMatrix(trials, {
      controlArm: "stable",
      slices: ["<=300L", ">300L", "empty_slice"],
      arms: ["stable", "candidate"],
    });
    expect(matrix.slices).toEqual(["<=300L", ">300L", "empty_slice"]);

    const smallCand = matrix.rows.find((r) => r.slice === "<=300L" && r.arm === "candidate")!;
    expect(smallCand.tasks).toBe(2);
    expect(smallCand.trials).toBe(6);
    expect(smallCand.pass_at_1!).toBeCloseTo(5 / 6, 12);
    expect(smallCand.pass_pow_3!).toBeCloseTo(0.5, 12);
    expect(smallCand.delta_pass_at_1!).toBeCloseTo(-1 / 6, 12);
    expect(smallCand.delta_pass_pow_3!).toBeCloseTo(-0.5, 12);
    expect(smallCand.cost_ratio!).toBeCloseTo(1.4, 12);
    expect(smallCand.p95_latency_ratio!).toBeGreaterThan(1.2);
    expect(smallCand.regression_flags.map((f) => f.kind).sort()).toEqual(["cost_spike", "latency_spike", "pass_rate_drop"]);

    const largeCand = matrix.rows.find((r) => r.slice === ">300L" && r.arm === "candidate")!;
    expect(largeCand.min_trials_per_task).toBe(2);
    expect(largeCand.pass_pow_3).toBeNull();
    expect(largeCand.delta_pass_pow_3).toBeNull();
    expect(largeCand.mean_cost_usd).toBe(0);
    expect(largeCand.cost_ratio).toBeNull();
    expect(largeCand.p50_latency_s).toBe(0);
    expect(largeCand.p95_latency_s).toBe(0);
    expect(largeCand.p95_latency_ratio).toBeNull();
    expect(largeCand.regression_flags).toEqual([]);

    const emptyRow = matrix.rows.find((r) => r.slice === "empty_slice" && r.arm === "candidate")!;
    expect([emptyRow.tasks, emptyRow.trials, emptyRow.pass_at_1, emptyRow.pass_pow_3, emptyRow.mean_cost_usd, emptyRow.p95_latency_s]).toEqual([0, 0, null, null, null, null]);

    const md = formatSliceMatrixMarkdown(matrix, { title: "Slice Matrix" });
    expect(md).toContain("### Slice Matrix");
    expect(md).toContain("| <=300L | candidate | 2 | 6 | 83.3% | 50.0% |");
    expect(md).toContain("pass_rate_drop, cost_spike, latency_spike");
    expect(md).not.toContain("\u2014");

    const safeMd = formatSliceMatrixMarkdown(matrix, { evalPlanSafe: true });
    for (const line of safeMd.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Slice |"))) {
      for (const cell of line.slice(1, -1).split("|").map((c) => c.trim()).slice(1)) {
        expect(cell).not.toMatch(/^0(?:\.0+)?(?:%|\/\d+)?$/);
      }
    }
    expect(formatSliceMatrixMarkdown([])).toBe("No slice rows.\n");
  });

  test("buildSliceMatrix gates pre-frozen regression taskLanes without post-hoc selection bias, pairs shared tasks, retains ungraded task denominators, and keeps ungraded spend", () => {
    // 1a. Mixed slice WITH pre-frozen taskLanes: t_sat is frozen as regression, t_zero as floor. Candidate collapses t_sat -> must flag!
    const mixedRows: SliceTrialRow[] = [
      { task: "t_sat", arm: "stable", slice: "mix", passed: true, cost_usd: 1, wall_s: 10 },
      { task: "t_zero", arm: "stable", slice: "mix", passed: false, cost_usd: 1, wall_s: 10 },
      { task: "t_sat", arm: "candidate", slice: "mix", passed: false, cost_usd: 1, wall_s: 10 },
      { task: "t_zero", arm: "candidate", slice: "mix", passed: false, cost_usd: 1, wall_s: 10 },
    ];
    const mixedFrozen = buildSliceMatrix(mixedRows, {
      controlArm: "stable",
      taskLanes: { t_sat: "regression", t_zero: "floor" },
    });
    expect(mixedFrozen.regression_gate!.status).toBe("fail");
    expect(mixedFrozen.regression_gate!.passed).toBe(false);
    expect(mixedFrozen.rows.find((r) => r.arm === "candidate")!.regression_flags.map((f) => f.kind)).toEqual(["pass_rate_drop"]);

    // 1b. Without pre-frozen taskLanes, identical null arms at p=0.80 (10 tasks x 3 trials/task) must NOT suffer regression-to-the-mean false alarms
    let state = 20261206 >>> 0;
    const nextRand = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let falseFails = 0;
    for (let w = 0; w < 200; w++) {
      const simRows: SliceTrialRow[] = [];
      for (let i = 0; i < 10; i++) {
        for (let tr = 0; tr < 3; tr++) {
          simRows.push({ task: "t" + i, arm: "stable", slice: "go", passed: nextRand() < 0.80, cost_usd: 0.5, wall_s: 10 });
          simRows.push({ task: "t" + i, arm: "candidate", slice: "go", passed: nextRand() < 0.80, cost_usd: 0.5, wall_s: 10 });
        }
      }
      if (buildSliceMatrix(simRows, { controlArm: "stable" }).regression_gate!.status === "fail") falseFails++;
    }
    expect(falseFails / 200).toBeLessThan(0.05);

    // 2. Unmatched task: stable graded only A=pass; candidate graded A=pass and B=fail -> shared delta is 0, no false flag
    const unmatched = buildSliceMatrix(
      [
        { task: "A", arm: "stable", slice: "go", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "A", arm: "candidate", slice: "go", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "go", passed: false, cost_usd: 1, wall_s: 10 },
      ],
      { controlArm: "stable" },
    );
    const uCand = unmatched.rows.find((r) => r.arm === "candidate")!;
    expect([uCand.shared_tasks, uCand.unmatched_tasks, uCand.delta_pass_at_1]).toEqual([1, 1, 0]);
    expect(uCand.regression_flags).toEqual([]);
    expect(unmatched.regression_gate!.passed).toBe(true);

    // 3. Ungraded task B retains min_trials_per_task=0 so pass_pow_3 is null, and ungraded $100 spend still triggers cost_spike
    const ungraded = buildSliceMatrix(
      [
        ...[0, 1, 2].map(() => ({ task: "A", arm: "stable", slice: "go", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "A", arm: "candidate", slice: "go", passed: true, cost_usd: 1, wall_s: 10 })),
        { task: "A", arm: "candidate", slice: "go", passed: null, cost_usd: 100, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "go", passed: null, cost_usd: 0, wall_s: 10 },
      ],
      { controlArm: "stable" },
    );
    const gCand = ungraded.rows.find((r) => r.arm === "candidate")!;
    expect(gCand.min_trials_per_task).toBe(0);
    expect(gCand.pass_pow_3).toBeNull();
    expect(gCand.cost_ratio!).toBeGreaterThan(20);
    expect(gCand.regression_flags.map((f) => f.kind)).toEqual(["cost_spike"]);

    // 4. Missing candidate rows on a saturated stable slice -> insufficient_data (passed: null)
    const noCand = buildSliceMatrix(
      [{ task: "A", arm: "stable", slice: "go", passed: true, cost_usd: 1, wall_s: 10 }],
      { controlArm: "stable", arms: ["stable", "candidate"] },
    );
    expect(noCand.regression_gate!.status).toBe("insufficient_data");
    expect(noCand.regression_gate!.passed).toBeNull();
    expect(noCand.regression_gate!.unmeasured_regression_slices).toEqual(["go"]);

    // 5. evaluateRegressionGate checks missing candidate regression slices (both directions)
    const missingRefSlice = evaluateRegressionGate(
      [{ slice: "go", pass_at_1: 0.98 }],
      [
        { slice: "go", pass_at_1: 0.98 },
        { slice: "rust", pass_at_1: 0.97 },
      ],
    );
    expect(missingRefSlice.status).toBe("insufficient_data");
    expect(missingRefSlice.passed).toBeNull();
    expect(missingRefSlice.checked_slices).toBe(2);
    expect(missingRefSlice.regression_slices).toEqual(["go", "rust"]);
    expect(missingRefSlice.unmeasured_regression_slices).toEqual(["rust"]);

    const presentAllRefs = evaluateRegressionGate(
      [
        { slice: "go", pass_at_1: 0.98 },
        { slice: "rust", pass_at_1: 0.97 },
      ],
      [
        { slice: "go", pass_at_1: 0.98 },
        { slice: "rust", pass_at_1: 0.97 },
      ],
    );
    expect(presentAllRefs.status).toBe("pass");
    expect(presentAllRefs.passed).toBe(true);
    expect(presentAllRefs.unmeasured_regression_slices).toEqual([]);

    // Missing capability reference slice does not fail or invalidate the regression gate
    const missingCapRef = evaluateRegressionGate(
      [{ slice: "go", pass_at_1: 0.98 }],
      [
        { slice: "go", pass_at_1: 0.98 },
        { slice: "py", pass_at_1: 0.55 },
      ],
    );
    expect(missingCapRef.status).toBe("pass");
    expect(missingCapRef.regression_slices).toEqual(["go"]);
    expect(missingCapRef.unmeasured_regression_slices).toEqual([]);

    // Missing candidate cost/latency telemetry when reference is metered -> insufficient_data
    const missingCost = evaluateRegressionGate(
      [{ slice: "go", pass_at_1: 0.98, mean_cost_usd: null, p95_latency_s: 10 }],
      [{ slice: "go", pass_at_1: 0.98, mean_cost_usd: 1.0, p95_latency_s: 10 }],
    );
    expect(missingCost.status).toBe("insufficient_data");
    expect(missingCost.unmeasured_regression_slices).toEqual(["go"]);

    // 6. Frozen taskLanes preserves frozen regression membership even when control grade is missing (both directions)
    const frozenMissingCtrl = buildSliceMatrix(
      [
        { task: "A", arm: "candidate", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "stable", slice: "s", passed: false, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "s", passed: false, cost_usd: 1, wall_s: 10 },
      ],
      { controlArm: "stable", taskLanes: { A: "regression", B: "floor" } },
    );
    expect(frozenMissingCtrl.regression_gate!.status).toBe("insufficient_data");
    expect(frozenMissingCtrl.regression_gate!.passed).toBeNull();
    expect(frozenMissingCtrl.regression_gate!.regression_slices).toEqual(["s"]);
    expect(frozenMissingCtrl.regression_gate!.unmeasured_regression_slices).toEqual(["s"]);

    // Frozen regression task with ungraded control still catches candidate 5x cost spike as fail
    const frozenUngradedCtrlSpike = buildSliceMatrix(
      [
        ...[0, 1, 2].map(() => ({ task: "R", arm: "stable", slice: "s", passed: null, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "R", arm: "candidate", slice: "s", passed: false, cost_usd: 5, wall_s: 10 })),
      ],
      { controlArm: "stable", taskLanes: { R: "regression" } },
    );
    expect(frozenUngradedCtrlSpike.regression_gate!.status).toBe("fail");
    expect(frozenUngradedCtrlSpike.regression_gate!.flags.map((f) => f.kind)).toEqual(["cost_spike"]);

    // Frozen regression task graded on both arms cleanly passes alongside a floor task
    const frozenClean = buildSliceMatrix(
      [
        { task: "A", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "A", arm: "candidate", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "stable", slice: "s", passed: false, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "s", passed: false, cost_usd: 1, wall_s: 10 },
      ],
      { controlArm: "stable", taskLanes: { A: "regression", B: "floor" } },
    );
    expect(frozenClean.regression_gate!.status).toBe("pass");
    expect(frozenClean.regression_gate!.regression_slices).toEqual(["s"]);

    // 7. Unfrozen capability slice is never promoted into regression gate by candidate dropping a failing task (both directions)
    const capDroppedFail = buildSliceMatrix(
      [
        ...[0, 1, 2].map(() => ({ task: "A", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "B", arm: "stable", slice: "s", passed: false, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map((i) => ({ task: "A", arm: "candidate", slice: "s", passed: i < 2, cost_usd: 1, wall_s: 10 })),
      ],
      { controlArm: "stable" },
    );
    expect(capDroppedFail.regression_gate!.status).toBe("pass");
    expect(capDroppedFail.regression_gate!.regression_slices).toEqual([]);
    expect(capDroppedFail.regression_gate!.flags).toEqual([]);

    // Conversely, a genuinely saturated whole control slice (>=95%) still fails on a drop in shared tasks
    const regSharedDrop = buildSliceMatrix(
      [
        ...[0, 1, 2].map(() => ({ task: "A", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "B", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map((i) => ({ task: "A", arm: "candidate", slice: "s", passed: i < 2, cost_usd: 1, wall_s: 10 })),
      ],
      { controlArm: "stable" },
    );
    expect(regSharedDrop.regression_gate!.status).toBe("fail");
    expect(regSharedDrop.regression_gate!.regression_slices).toEqual(["s"]);
    expect(regSharedDrop.regression_gate!.flags.map((f) => f.kind)).toEqual(["pass_rate_drop"]);

    // 8. Cost and latency ratios pair tasks per metric (both directions)
    const unmeteredT2 = buildSliceMatrix(
      [
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t2", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 1 },
        { task: "t1", arm: "candidate", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: null },
      ],
      { controlArm: "stable" },
    );
    const unmeteredCand = unmeteredT2.rows.find((r) => r.arm === "candidate")!;
    expect(unmeteredCand.cost_ratio).toBeCloseTo(1.0, 12);
    expect(unmeteredCand.p95_latency_ratio).toBeCloseTo(1.0, 12);
    expect(unmeteredT2.regression_gate!.status).toBe("pass");

    // True spike on the paired metered task still fails even when another task is unmetered
    const realSpikeOnPaired = buildSliceMatrix(
      [
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t2", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 1 },
        { task: "t1", arm: "candidate", slice: "s", passed: true, cost_usd: 15, wall_s: 15 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: null },
      ],
      { controlArm: "stable" },
    );
    expect(realSpikeOnPaired.regression_gate!.status).toBe("fail");
    expect(realSpikeOnPaired.regression_gate!.flags.map((f) => f.kind).sort()).toEqual(["cost_spike", "latency_spike"]);

    // Zero paired cost tasks when reference has metered cost -> insufficient_data
    const allCandUnmetered = buildSliceMatrix(
      [
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t1", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
      ],
      { controlArm: "stable" },
    );
    expect(allCandUnmetered.rows.find((r) => r.arm === "candidate")!.cost_ratio).toBeNull();
    expect(allCandUnmetered.regression_gate!.status).toBe("insufficient_data");
    expect(allCandUnmetered.regression_gate!.unmeasured_regression_slices).toEqual(["s"]);

    // 9. evalPlanSafe prints "(0 of N)" only for exact zero, and "0.0 pct" for tiny non-zero rates
    const tinyNonZeroMd = formatSliceMatrixMarkdown(
      [
        {
          slice: "huge",
          arm: "candidate",
          tasks: 3000,
          trials: 3000,
          min_trials_per_task: 1,
          pass_at_1: 1 / 3000,
          pass_pow_3: 0,
          mean_cost_usd: 0,
          p50_latency_s: 0,
          p95_latency_s: 0,
          lane_counts: { regression: 0, capability: 0, above_target: 0, below_target: 0, floor: 3000 },
          shared_tasks: null,
          unmatched_tasks: null,
          delta_pass_at_1: null,
          delta_pass_pow_3: null,
          cost_ratio: null,
          p95_latency_ratio: null,
          regression_flags: [],
        },
      ],
      { evalPlanSafe: true },
    );
    expect(tinyNonZeroMd).toContain("| 0.0 pct |");
    expect(tinyNonZeroMd).toContain("| 0.0% (0 of 3000) |");

    // 10. Exact 95% (57/60) IEEE-754 boundary (0.9499999999999998) enters regression gate; 56/60 stays above_target
    const rows57: SliceTrialRow[] = [];
    for (let i = 0; i < 20; i++) {
      const stablePasses = i === 14 ? 2 : i === 19 ? 1 : 3;
      for (let tr = 0; tr < 3; tr++) {
        rows57.push({ task: "t" + i, arm: "stable", slice: "s", passed: tr < stablePasses, cost_usd: 1, wall_s: 10 });
        rows57.push({ task: "t" + i, arm: "candidate", slice: "s", passed: false, cost_usd: 1, wall_s: 10 });
      }
    }
    const m57 = buildSliceMatrix(rows57, { controlArm: "stable" });
    expect(m57.regression_gate!.status).toBe("fail");
    expect(m57.regression_gate!.regression_slices).toEqual(["s"]);
    expect(m57.regression_gate!.flags.map((f) => f.kind)).toEqual(["pass_rate_drop"]);
    expect(classifyTaskLane(0.9499999999999998)).toBe("regression");

    const rows56 = rows57.map((r) => (r.arm === "stable" && r.task === "t0" ? { ...r, passed: false } : r));
    const m56 = buildSliceMatrix(rows56, { controlArm: "stable" });
    expect(m56.regression_gate!.regression_slices).toEqual([]);
    expect(m56.regression_gate!.status).toBe("pass");

    // 11. Partial missing frozen regression task returns insufficient_data (never silent pass), while a measured drop still fails
    const partialFrozen = buildSliceMatrix(
      [
        { task: "A", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
      ],
      { controlArm: "stable", taskLanes: { A: "regression", B: "regression" } },
    );
    expect(partialFrozen.regression_gate!.status).toBe("insufficient_data");
    expect(partialFrozen.regression_gate!.passed).toBeNull();
    expect(partialFrozen.regression_gate!.unmeasured_regression_slices).toEqual(["s"]);

    const partialFrozenFail = buildSliceMatrix(
      [
        { task: "A", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "B", arm: "candidate", slice: "s", passed: false, cost_usd: 1, wall_s: 10 },
      ],
      { controlArm: "stable", taskLanes: { A: "regression", B: "regression" } },
    );
    expect(partialFrozenFail.regression_gate!.status).toBe("fail");
    expect(partialFrozenFail.regression_gate!.passed).toBe(false);
    expect(partialFrozenFail.regression_gate!.flags.map((f) => f.kind)).toEqual(["pass_rate_drop"]);

    // 12. Equal per-task weighting in paired cost prevents unequal metering counts from firing false spikes (both directions)
    const unequalMetering = buildSliceMatrix(
      [
        // Stable: 1 metered $10 on t1 + 3 metered $1 on t2; Candidate: 3 metered $10 on t1 + 1 metered $1 on t2
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        ...[0, 1, 2].map(() => ({ task: "t2", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "t1", arm: "candidate", slice: "s", passed: true, cost_usd: 10, wall_s: 10 })),
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
      ],
      { controlArm: "stable" },
    );
    expect(unequalMetering.rows.find((r) => r.arm === "candidate")!.cost_ratio).toBeCloseTo(1.0, 12);
    expect(unequalMetering.regression_gate!.status).toBe("pass");

    const unequalMeteringTrueSpike = buildSliceMatrix(
      [
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: 10, wall_s: 10 },
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        { task: "t1", arm: "stable", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        ...[0, 1, 2].map(() => ({ task: "t2", arm: "stable", slice: "s", passed: true, cost_usd: 1, wall_s: 10 })),
        ...[0, 1, 2].map(() => ({ task: "t1", arm: "candidate", slice: "s", passed: true, cost_usd: 15, wall_s: 10 })),
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: 1, wall_s: 10 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
        { task: "t2", arm: "candidate", slice: "s", passed: true, cost_usd: null, wall_s: 10 },
      ],
      { controlArm: "stable" },
    );
    expect(unequalMeteringTrueSpike.rows.find((r) => r.arm === "candidate")!.cost_ratio).toBeCloseTo(8 / 5.5, 12);
    expect(unequalMeteringTrueSpike.regression_gate!.status).toBe("fail");
    expect(unequalMeteringTrueSpike.regression_gate!.flags.map((f) => f.kind)).toEqual(["cost_spike"]);
  });
});

describe("workbench reliabilitySummary and reliabilityByModel", () => {
  test("computes pass^3, lane counts, and slice matrix without gating the plain none baseline", () => {
    const mk = (model: string, arm: "best" | "candidate" | "none", task: string, trial: number, value: number, slice: string, cost_usd: number, wall_ms: number): WorkbenchReliabilitySession => ({
      model, arm, task, trial, value, cost_usd, slice, wall_ms,
    });
    const sessions: WorkbenchReliabilitySession[] = [
      // go: regression slice (best=100%, candidate=100%, none=0% -> gate must PASS because none is not gated)
      ...[1, 2, 3].flatMap((tr) => [
        mk("claude-opus-5-5", "best", "g1", tr, 1, "go", 0.40, 10_000),
        mk("claude-opus-5-5", "best", "g2", tr, 1, "go", 0.40, 10_000),
        mk("claude-opus-5-5", "candidate", "g1", tr, 1, "go", 0.42, 10_500),
        mk("claude-opus-5-5", "candidate", "g2", tr, 1, "go", 0.42, 10_500),
      ]),
      mk("claude-opus-5-5", "none", "g1", 1, 0, "go", 0.25, 8_000),
      mk("claude-opus-5-5", "none", "g2", 1, 0, "go", 0.25, 8_000),
      // rust: capability slice (best=2/3 each -> capability, candidate=3/3 each -> pass^3 +100pp)
      ...[1, 2, 3].flatMap((tr) => [
        mk("claude-opus-5-5", "best", "r1", tr, tr <= 2 ? 1 : 0, "rust", 0.50, 15_000),
        mk("claude-opus-5-5", "best", "r2", tr, tr <= 2 ? 1 : 0, "rust", 0.50, 15_000),
        mk("claude-opus-5-5", "candidate", "r1", tr, 1, "rust", 0.50, 15_000),
        mk("claude-opus-5-5", "candidate", "r2", tr, 1, "rust", 0.50, 15_000),
      ]),
    ];

    const rep = reliabilitySummary(sessions, { seed: 11, draws: 1000 });
    expect(rep.model).toBe("claude-opus-5-5");
    expect(rep.arms.best!.pass_pow_k).toBe(0.5);
    expect(rep.arms.candidate!.pass_pow_k).toBe(1.0);
    expect(rep.arms.none!.pass_pow_k).toBeNull();
    expect(rep.paired.pass_pow_3!.delta).toBe(0.5);
    expect(rep.lanes.counts).toEqual({ regression: 2, capability: 2, above_target: 0, below_target: 0, floor: 0 });
    expect(rep.slice_matrix.regression_gate!.passed).toBe(true);
    expect(rep.markdown).toContain("| go | candidate |");

    // Multi-model sessions require reliabilityByModel or options.model
    const multi = [...sessions, mk("gpt-6.2-sol", "best", "g1", 1, 1, "go", 0.15, 5_000)];
    expect(() => reliabilitySummary(multi)).toThrow(/reliabilityByModel/);
    const byModel = reliabilityByModel(multi, { seed: 11, draws: 1000 });
    expect(Object.keys(byModel).sort()).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
    expect(byModel["gpt-6.2-sol"]!.arms.best!.pass_pow_k).toBeNull();

    // Duplicate (model, arm, task, trial) rows are refused so one execution cannot fabricate pass^3
    expect(() =>
      reliabilitySummary([
        mk("claude-opus-5-5", "candidate", "g1", 1, 1, "go", 0.4, 10_000),
        mk("claude-opus-5-5", "candidate", "g1", 1, 1, "go", 0.4, 10_000),
      ]),
    ).toThrow(/duplicate trial/);

    // NaN scores are treated as ungraded (null), never silently counted as failures
    const withNan = reliabilitySummary(
      [
        mk("claude-opus-5-5", "best", "g1", 1, 1, "go", 0.4, 10_000),
        mk("claude-opus-5-5", "candidate", "g1", 1, 1, "go", 0.4, 10_000),
        mk("claude-opus-5-5", "candidate", "g1", 2, Number.NaN, "go", 0.4, 10_000),
      ],
      { seed: 11, draws: 1000 },
    );
    expect(withNan.arms.candidate!.pass_at_1).toBe(1);
    expect(withNan.arms.candidate!.trials).toBe(1);
    expect(withNan.arms.candidate!.ungraded_trials).toBe(1);
  });
});
