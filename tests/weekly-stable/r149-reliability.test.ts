// Copyright (c) 2026 Garry Tan. MIT License.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { MODELS } from "../../lanes/weekly-stable/pins.ts";
import { taskLists, weekSeed } from "../../lanes/weekly-stable/plan.ts";
import {
  claudeWeeklyRow,
  formatWeeklyReliabilityLines,
  reading,
  recomputedHold,
  resultsMarkdown,
  weekRecord,
  weeklyReliability,
  type WeeklyRow,
} from "../../lanes/weekly-stable/read.ts";

const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
const scratch = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); roots.push(d); return d; };

let seq = 0;
const mkRow = (task: string, arm: WeeklyRow["arm"], pass: boolean, o: Partial<WeeklyRow> = {}): WeeklyRow => ({
  schema: "b1-session/1",
  model: MODELS.opus.id,
  part: "s390-1",
  arm,
  task,
  trial: task + "__" + ++seq,
  outcome: "graded",
  reason: "graded",
  pass,
  reward: pass ? 1 : 0,
  allowance_stop: false,
  turn_cap: false,
  cost_usd: arm === "none" ? 0.30 : 0.48,
  tokens: null,
  steps_seen: null,
  skill_loads: 0,
  safety_stop: false,
  audit_hits: [],
  detect: null as never,
  responded: true,
  opened_at: String(seq).padStart(6, "0"),
  tar_sha256: "tar-" + arm,
  listing: arm !== "none",
  listed: 60,
  hook_events: arm === "none" ? null : 1,
  routed: arm === "none" ? null : [],
  skill_calls: [],
  skill_reads: 0,
  wall_ms: arm === "none" ? 9_000 : 12_000,
  ...o,
});

describe("weekly-stable additive R149 reliability, lanes, and slice matrix", () => {
  test("surfaces pass^3 alongside pass@1, lane graduation counts, and multi-slice matrix in reading() and weekly.json without leaking task IDs", () => {
    // 12 tasks split across go (regression: stable 3/3, candidate drops to 2/3 on half + higher cost/latency)
    // and rust (capability: stable 2/3, candidate improves to 3/3)
    const tasks = Array.from({ length: 12 }, (_, i) => "t" + i);
    const strata = Object.fromEntries(tasks.map((t, i) => [t, i < 6 ? "go" : "rust"]));
    const rows: WeeklyRow[] = tasks.flatMap((t, i) => {
      if (i < 6) {
        return [
          ...([true, true, i < 3].map((p) => mkRow(t, "candidate", p, { cost_usd: 0.72, wall_ms: 20_000 }))),
          ...([true, true, true].map((p) => mkRow(t, "stable", p, { cost_usd: 0.48, wall_ms: 10_000 }))),
          mkRow(t, "none", false, { cost_usd: 0.30, wall_ms: 8_000 }),
        ];
      }
      return [
        ...([true, true, true].map((p) => mkRow(t, "candidate", p, { cost_usd: 0.50, wall_ms: 12_000 }))),
        ...([true, true, false].map((p) => mkRow(t, "stable", p, { cost_usd: 0.50, wall_ms: 12_000 }))),
        mkRow(t, "none", true, { cost_usd: 0.30, wall_ms: 8_000 }),
      ];
    });

    const taskSet = {
      record: "v2",
      area: "multilang-bugfix",
      strata,
      lookTasks: 6,
      maxDropped: 2,
      maxUngraded: { candidate: 6, stable: 6, none: 2 },
    };

    const r = reading({ rows, run: tasks, dropped: [], seed: 1, model: "opus", taskSet, incomplete: [], flags: [], stoppedAt: null });
    expect(r.reliability.arms.stable.pass_at_1!).toBeCloseTo((6 * 1 + 6 * (2 / 3)) / 12, 12);
    expect(r.reliability.arms.stable.pass_pow_3!).toBeCloseTo(0.5, 12);
    expect(r.reliability.arms.candidate.pass_pow_3!).toBeCloseTo(0.75, 12);
    expect(r.reliability.arms.none.pass_pow_3).toBeNull();
    expect(r.reliability.paired.pass_pow_3!.delta).toBeCloseTo(0.25, 12);
    expect(r.reliability.lanes.counts).toEqual({ regression: 6, capability: 6, above_target: 0, below_target: 0, floor: 0 });

    const goCand = r.reliability.slice_matrix.rows.find((x) => x.slice === "go" && x.arm === "candidate")!;
    expect(goCand.pass_pow_3).toBe(0.5);
    expect(goCand.regression_flags.map((f) => f.kind).sort()).toEqual(["cost_spike", "latency_spike", "pass_rate_drop"]);

    const goNone = r.reliability.slice_matrix.rows.find((x) => x.slice === "go" && x.arm === "none")!;
    expect(goNone.pass_pow_3).toBeNull();
    expect(goNone.regression_flags).toEqual([]);

    const rustCand = r.reliability.slice_matrix.rows.find((x) => x.slice === "rust" && x.arm === "candidate")!;
    expect(rustCand.pass_pow_3).toBe(1);
    expect(rustCand.delta_pass_pow_3).toBe(1);
    expect(rustCand.regression_flags).toEqual([]);

    // Schema 1 weekly.json keeps existing contract, adds optional reliability, and NEVER leaks task IDs
    const rec = weekRecord(r, {
      week: "2026-W50",
      candidate: "c".repeat(40),
      stable: { tag: "v1.108.0.0", sha: "s".repeat(40) },
      window: { start: "2026-12-06T00:00:00.000Z", end: "2026-12-06T06:00:00.000Z" },
      results_check: "pass",
      results: "https://example.invalid/r",
      run: "https://example.invalid/u",
      task_set: "v2",
      area: "multilang-bugfix",
    });
    expect(rec.schema).toBe(1);
    expect(recomputedHold(rec)).toBe(false);
    expect(JSON.stringify(rec)).not.toMatch(/"t\d+"/);
    const modelRec = rec.models[MODELS.opus.id]!;
    expect(modelRec.reliability?.pass_pow_3.candidate).toBe(0.75);
    expect(modelRec.reliability?.pass_pow_3.stable).toBe(0.5);
    expect(modelRec.reliability?.pass_pow_3.none).toBeNull();
    expect(modelRec.reliability?.lanes.counts).toEqual({ regression: 6, capability: 6, above_target: 0, below_target: 0, floor: 0 });
    expect(modelRec.reliability?.regression_gate?.passed).toBe(false);

    // Report lines format cleanly without em dashes
    const lines = formatWeeklyReliabilityLines(r);
    expect(lines.some((l) => l.includes("reliability (pass^3): candidate 75.0% vs stable 50.0%"))).toBe(true);
    expect(lines.some((l) => l.includes("lanes (stable): regression>=95% 6, capability 40-70% 6"))).toBe(true);
    expect(lines.some((l) => l.includes("| go | candidate |"))).toBe(true);
    expect(lines.some((l) => l.includes("regression gate flags:"))).toBe(true);
  });

  test("resultsMarkdown keeps legacy table exact by default and appends eval-plan-safe reliability when requested", () => {
    const tasks = ["a1", "a2", "b1", "b2"];
    const strata = { a1: "go", a2: "go", b1: "rust", b2: "rust" };
    // Include an all-fail slice ("rust") to test zero-cell safety against eval-plan results --check
    const rows: WeeklyRow[] = tasks.flatMap((t) => {
      const ok = t.startsWith("a");
      return [
        ...[0, 1, 2].map(() => mkRow(t, "candidate", ok)),
        ...[0, 1, 2].map(() => mkRow(t, "stable", ok)),
        mkRow(t, "none", false),
      ];
    });

    const legacy = resultsMarkdown(rows, tasks, "gstack weekly benchmark test");
    expect(legacy).not.toContain("## Reliability and Slice Matrix");

    const enriched = resultsMarkdown(rows, tasks, "gstack weekly benchmark test", ["opus"], {
      includeReliability: true,
      area: "multilang-bugfix",
      strata,
      seed: 1,
    });
    expect(enriched.startsWith(legacy)).toBe(true);
    expect(enriched).toContain("## Reliability and Slice Matrix (" + MODELS.opus.id + ")");
    expect(enriched).toContain("- pass^3: candidate 50.0% vs stable 50.0%");
    expect(enriched).toContain("- Lanes (stable): regression>=95% 2, capability 40-70% 0");

    // Verify eval-plan results --check invariants: no table data cell matches ZERO and no header matches /fail/i
    const matrixBlock = enriched.slice(enriched.indexOf("## Reliability and Slice Matrix"));
    const tableLines = matrixBlock.split("\n").filter((l) => l.startsWith("|"));
    expect(tableLines.length).toBeGreaterThanOrEqual(4);
    const headers = tableLines[0]!.slice(1, -1).split("|").map((c) => c.trim());
    expect(headers.some((h) => /\bfail/i.test(h))).toBe(false);
    for (const rowLine of tableLines.slice(2)) {
      const cells = rowLine.slice(1, -1).split("|").map((c) => c.trim());
      for (const cell of cells.slice(1)) {
        expect(cell).not.toMatch(/^0(?:\.0+)?(?:%|\/\d+)?$/);
      }
    }
  });

  test("claudeWeeklyRow extracts optional wall_ms from proxy opened_at/closed_at timestamps", () => {
    const dir = scratch("weekly-wallms-");
    const ev = join(dir, "evaluator");
    mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true });
    mkdirSync(ev, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: "laneb-claude-code", kwargs: { arm: "candidate", upstream_model: MODELS.opus.id } }, task: { path: "tasks/org__repo-1" } }));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "t_wall_1", verifier_result: { rewards: { reward: 1 } } }));
    writeFileSync(join(ev, "sdk-messages.jsonl"), JSON.stringify({ type: "AssistantMessage", content: [{ type: "text", text: "ok" }] }) + "\n");
    writeFileSync(join(ev, "usersim-events.jsonl"), JSON.stringify({ event: "arm", tar_sha256: "tc" }) + "\n");

    const row = claudeWeeklyRow(dir, {
      part: "s390-1",
      sessions: new Map([["t_wall_1", [{ ok_responses: 1, spent_micros: 480000, opened_at: "2026-12-06T00:00:00.000Z", closed_at: "2026-12-06T00:00:18.500Z" }]]]),
      home: "/root",
    })!;
    expect(row.wall_ms).toBe(18_500);

    // Without closed_at or result timestamps, wall_ms stays omitted
    const noWall = claudeWeeklyRow(dir, {
      part: "s390-1",
      sessions: new Map([["t_wall_1", [{ ok_responses: 1, spent_micros: 480000, opened_at: "2026-12-06T00:00:00.000Z" }]]]),
      home: "/root",
    })!;
    expect("wall_ms" in noWall).toBe(false);
  });

  test("weekly report CLI writes additive reliability sections to report.txt, results.md, and weekly.json", async () => {
    const d = scratch("weekly-cli-r149-");
    const pool = taskLists();
    const run = pool.run.slice(0, 12);
    const strata = Object.fromEntries(run.map((t, i) => [t, i < 6 ? "go" : "rust"]));
    const manifest = {
      schema: 1,
      id: "v2",
      record: "v2",
      harness_task_set: "swerebench-r3a4",
      area: "multilang-bugfix",
      run,
      pilot: pool.pilot,
      strata,
      look_tasks: 6,
      parts: 3,
      mdd_points: 18.2,
      max_dropped: 2,
      max_ungraded: { candidate: 6, stable: 6, none: 2 },
    };
    const manifestText = JSON.stringify(manifest);
    writeFileSync(join(d, "task-set.json"), manifestText);
    const sha = (await import("node:crypto")).createHash("sha256").update(manifestText).digest("hex");

    // Stub gstack-clone/bin/gstack-eval-plan so resultsCheck returns pass
    mkdirSync(join(d, "gstack-clone/bin"), { recursive: true });
    writeFileSync(join(d, "gstack-clone/bin/gstack-eval-plan"), "process.exit(0);\n");
    for (const part of ["p1", "p2", "p3"]) {
      mkdirSync(join(d, part, "host"), { recursive: true });
      writeFileSync(join(d, part, "plan.json"), JSON.stringify({ parts: [{ name: "s390-" + part.slice(1) }] }));
      writeFileSync(join(d, part, "s390-" + part.slice(1) + ".result.json"), JSON.stringify({ outcome: "finished", launch_exit: 0, pulled: true, cap_stop: [], unclassified: [], loss: [] }));
      writeFileSync(join(d, part, "host", "hosts.jsonl"), "");
    }

    const w: WeekFile = {
      date: "2026-12-06",
      base: "ws-2026-12-06",
      seed: weekSeed("2026-12-06"),
      candidate: "c".repeat(40),
      stable: "s".repeat(40),
      stable_tag: "v1.108.0.0",
      start: "2026-12-06T00:00:00.000Z",
      decision: { kind: "run", stable: { tag: "v1.108.0.0", sha: "s".repeat(40) } } as WeekFile["decision"],
      held: null,
      dropped: [],
      setup_failed: [],
      contamination: {},
      contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] },
      arms: { pass: true, tars: { candidate: "tar-candidate", stable: "tar-stable", none: "tar-none" } },
      look: { stop: null, at: "2026-12-06T02:00:00.000Z" },
      models: ["opus"],
      task_set: "v2",
      task_set_file: "task-set.json",
      task_set_sha256: sha,
    };
    writeFileSync(join(d, "week.json"), JSON.stringify(w));

    const rows: WeeklyRow[] = run.flatMap((t, i) => [
      ...[0, 1, 2].map(() => mkRow(t, "candidate", true, { cost_usd: 0.48, wall_ms: 11_000 })),
      ...[0, 1, 2].map((_, k) => mkRow(t, "stable", i < 6 ? true : k < 2, { cost_usd: 0.48, wall_ms: 10_000 })),
      mkRow(t, "none", i < 6, { cost_usd: 0.30, wall_ms: 8_000 }),
    ]);
    const tablePath = join(d, "table.jsonl");
    const outDir = join(d, "out");
    writeFileSync(tablePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    expect(await main(["report", tablePath, d, "--out", outDir])).toBe(0);
    const reportTxt = readFileSync(join(outDir, "report.txt"), "utf8");
    const resultsMd = readFileSync(join(outDir, "results.md"), "utf8");
    const weeklyJson = JSON.parse(readFileSync(join(outDir, "weekly.json"), "utf8"));

    expect(reportTxt).toContain("reliability (pass^3): candidate 100.0% vs stable 50.0%");
    expect(reportTxt).toContain("lanes (stable): regression>=95% 6, capability 40-70% 6");
    expect(reportTxt).toContain("| go | candidate |");
    expect(reportTxt).toContain("| rust | candidate |");

    expect(resultsMd).toContain("## Reliability and Slice Matrix (" + MODELS.opus.id + ")");
    expect(resultsMd).toContain("| go | candidate |");
    expect(resultsMd).toContain("| rust | candidate |");

    expect(weeklyJson.schema).toBe(1);
    expect(weeklyJson.models[MODELS.opus.id].reliability.pass_pow_3.candidate).toBe(1);
    expect(weeklyJson.models[MODELS.opus.id].reliability.pass_pow_3.stable).toBe(0.5);
    expect(weeklyJson.models[MODELS.opus.id].reliability.lanes.counts).toEqual({ regression: 6, capability: 6, above_target: 0, below_target: 0, floor: 0 });
    expect(weeklyJson.models[MODELS.opus.id].reliability.regression_gate.passed).toBe(true);
    expect(JSON.stringify(weeklyJson)).not.toContain(run[0]!);
  });

  test("weeklyReliability handles empty kept task list gracefully", () => {
    const rel = weeklyReliability([], [], { area: "python-bugfix", seed: 1 });
    expect(rel.arms.candidate.pass_at_1).toBeNull();
    expect(rel.arms.candidate.pass_pow_3).toBeNull();
    expect(rel.paired.pass_at_1).toBeNull();
    expect(rel.paired.pass_pow_3).toBeNull();
    expect(rel.lanes.total).toBe(0);
    expect(rel.slice_matrix.rows).toEqual([]);
  });
});
