// Copyright (c) 2026 Garry Tan. MIT License.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pulledInputs } from "../../lanes/delivery-route/table.ts";
import { labelOf, MODELS, PILOTS, S390, SOL_LINE } from "../../lanes/weekly-stable/pins.ts";
const MODEL = MODELS.opus;
import { buildWeeklyTable, clusterStat, costRatio, look, pairsOf, pilotCheck, reading, recomputedHold, replacedTrials, resultsMarkdown, smokeCheck, unsettledCost, vsNone, weekRecord, type Pair, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";

const FIX = join(import.meta.dir, "fixtures"), CAPTURED = join(import.meta.dir, "../delivery-route/fixtures/b1f-sessions"), roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

let n = 0;
const row = (task: string, arm: WeeklyRow["arm"], pass: boolean, o: Partial<WeeklyRow> = {}): WeeklyRow => ({
  schema: "b1-session/1", model: MODEL.id, part: "s390-1", arm, task, trial: task + "__" + ++n, outcome: "graded", reason: "graded", pass, reward: pass ? 1 : 0, allowance_stop: false, turn_cap: false,
  cost_usd: arm === "none" ? 0.31 : 0.48, tokens: null, steps_seen: null, skill_loads: 0, safety_stop: false, audit_hits: [], detect: null as never, responded: true, opened_at: String(n).padStart(6, "0"),
  tar_sha256: "tar-" + arm, listing: arm !== "none", listed: 60, hook_events: arm === "none" ? null : 1, routed: arm === "none" ? null : [], skill_calls: [], skill_reads: 0, ...o,
});
const task = (t: string, c: number[], s: number[], none = 1) => [...c.map((p) => row(t, "candidate", !!p)), ...s.map((p) => row(t, "stable", !!p)), row(t, "none", !!none)];

describe("the paired reading", () => {
  // Three tasks, three pairs each, worked by hand: D = 1/9, V = 3/2 x ((5/3)^2 + (4/3)^2 + (1/3)^2) / 81 = 7/81, the iid
  // variance (44/9)/8/9 = 11/162, so the design effect is 14/11 and rho (14/11 - 1)/(3 - 1) = 3/22.
  const P: Pair[] = [[1, 0], [1, 0], [0, 0], [0, 1], [0, 0], [1, 1], [1, 0], [0, 0], [0, 1]].map(([c, s], i) => ({ task: "ABC"[Math.floor(i / 3)]!, k: (i % 3) + 1, c: c!, s: s! }));
  test("a difference with no spread is a stop at the look, not a z of 0", () => {
    const pairs: Pair[] = Array.from({ length: 65 }, (_, i) => [1, 2, 3].map((k) => ({ task: "t" + i, k, c: 0, s: 1 }))).flat();
    const s = clusterStat(pairs, S390.look.z);
    expect([s.se, s.z]).toEqual([0, -Infinity]);
    expect(clusterStat(pairs.map((p) => ({ ...p, c: 1 })), S390.look.z).z).toBe(0);
  });
  test("the cluster-robust interval matches the hand-worked table", () => {
    const s = clusterStat(P, 1.977);
    expect([s.n, s.tasks]).toEqual([9, 3]);
    expect(s.d).toBeCloseTo(1 / 9, 12);
    expect(s.se).toBeCloseTo(Math.sqrt(7 / 81), 12);
    expect(s.lo).toBeCloseTo(1 / 9 - 1.977 * Math.sqrt(7 / 81), 12);
    expect(s.disagree).toBeCloseTo(5 / 9, 12);
    expect(s.rho!).toBeCloseTo(3 / 22, 12);
    expect(s.mdd).toBeCloseTo((1.977 + 0.8416) * Math.sqrt(7 / 81), 12);
  });
  test("session k pairs by open order among graded sessions; an ungraded session drops out of the numbering", () => {
    const rows = [row("T", "stable", true, { opened_at: "3" }), row("T", "candidate", false, { opened_at: "2" }), row("T", "candidate", true, { opened_at: "1" }), row("T", "stable", false, { opened_at: "4", outcome: "infra" }), row("T", "stable", false, { opened_at: "5" })];
    expect(pairsOf(rows, ["T"])).toEqual([{ task: "T", k: 1, c: 1, s: 1 }, { task: "T", k: 2, c: 0, s: 0 }]);
  });
  test("candidate minus none pairs each task's first candidate session with its none session", () => {
    const rows = [...task("A", [0, 1, 1], [1, 1, 1], 1), ...task("B", [1, 0, 0], [0, 0, 0], 0)];
    expect(vsNone(rows, ["A", "B"])).toMatchObject({ pairs: 2 });
    expect(vsNone(rows, ["A", "B"]).diff).toBeCloseTo(0, 12);
  });
  test("the cost ratio is a geometric mean over tasks, with a seeded bootstrap that repeats", () => {
    const rows = [...task("A", [1, 1, 1], [1, 1, 1]).map((r) => (r.arm === "candidate" ? { ...r, cost_usd: 1 } : r.arm === "stable" ? { ...r, cost_usd: 0.5 } : r)), ...task("B", [1, 1, 1], [1, 1, 1]).map((r) => (r.arm === "candidate" ? { ...r, cost_usd: 0.5 } : r.arm === "stable" ? { ...r, cost_usd: 1 } : r))];
    const c = costRatio(rows, ["A", "B"], 1275945340, 2000)!;
    expect(c.ratio).toBeCloseTo(1, 12);
    expect(costRatio(rows, ["A", "B"], 1275945340, 2000)).toEqual(c);
    expect(c.lo).toBeLessThan(1);
    expect(c.hi).toBeGreaterThan(1);
  });
});

describe("verdicts, flags and the record", () => {
  const RUN = Array.from({ length: 70 }, (_, i) => "t" + i);
  const week = (f: (i: number) => [number[], number[], number?]) => RUN.flatMap((t, i) => { const [c, s, none] = f(i); return task(t, c, s, none ?? 1); });
  const read = (rows: WeeklyRow[], o: Partial<Parameters<typeof reading>[0]> = {}) => reading({ rows, run: RUN, dropped: [], seed: 1, incomplete: [], flags: [], stoppedAt: null, ...o });
  test("a candidate that loses about a third of stable's passes is a HOLD, with the area FLAG; gstack's recomputation agrees", () => {
    const r = read(week((i) => (i % 3 === 0 ? [[1, 1, 1], [1, 1, 1]] : [[0, 1, 0], [1, 1, 1]])));
    expect(r.verdict).toBe("HOLD");
    expect(r.flags.some((f) => f.startsWith("area python-bugfix:"))).toBe(true);
    const rec = weekRecord(r, { week: "2026-W48", candidate: "c".repeat(40), stable: { tag: "v1.0.0.0", sha: "s".repeat(40) }, window: { start: "2026-11-28T06:00:00.000Z", end: "2026-11-30T06:00:00.000Z" }, results_check: "pass", results: "r", run: "u" });
    expect([rec.verdict, recomputedHold(rec), rec.models[MODEL.id]!.n, rec.flags.at(-1)]).toEqual(["HOLD", true, 210, SOL_LINE]);
    expect(JSON.stringify(rec)).not.toMatch(/"t\d+"/);
    expect(rec.stale_after).toEqual({ verdict: null, flags: "2026-12-07T06:00:00.000Z" });
  });
  test("equal arms are NO CHANGE; a clear gain is a GAIN and holds nothing", () => {
    const same = read(week((i) => [[i % 2, 1, 0], [i % 2, 1, 0]]));
    expect(same.verdict).toBe("NO_CHANGE");
    const gain = read(week((i) => (i % 3 === 0 ? [[1, 1, 1], [1, 1, 1]] : [[1, 1, 1], [0, 1, 0]])));
    expect(gain.verdict).toBe("GAIN");
    expect(recomputedHold(weekRecord(gain, { week: "w", candidate: "c", stable: { tag: "v", sha: "s" }, window: { start: "2026-11-28T06:00:00.000Z", end: "2026-11-30T06:00:00.000Z" }, results_check: "pass", results: "r", run: "u" }))).toBe(false);
  });
  test("INCOMPLETE: too many ungraded sessions, a cap stop, too many dropped tasks or an outside reason; never a HOLD", () => {
    const rows = week(() => [[0, 0, 0], [1, 1, 1]]);
    expect(read(rows).verdict).toBe("HOLD");
    const gaps = rows.map((r) => (r.arm === "stable" && Number(r.task.slice(1)) < 14 ? { ...r, outcome: "infra" as const, pass: false } : r));
    expect(read(gaps).incomplete_reason).toBe("stable has 42 of 210 sessions ungraded, more than 39");
    expect(read([...rows, row("t1", "candidate", false, { outcome: "cap_stop" })]).verdict).toBe("INCOMPLETE");
    expect(read(rows, { dropped: RUN.slice(0, 14) }).incomplete_reason).toMatch(/dropped 14 tasks/);
    const failed = read(rows, { incomplete: ["gstack's results check: fail"] });
    expect(failed.verdict).toBe("INCOMPLETE");
    const rec = weekRecord(failed, { week: "w", candidate: "c", stable: { tag: "v", sha: "s" }, window: { start: "2026-11-28T06:00:00.000Z", end: "2026-11-30T06:00:00.000Z" }, results_check: "fail", results: "r", run: "u" });
    expect([rec.verdict, rec.models, rec.areas, rec.realized, recomputedHold(rec)]).toEqual(["INCOMPLETE", {}, [], null, false]);
    expect(rec.stale_after).toEqual({ verdict: "2026-12-07T06:00:00.000Z", flags: "2026-12-07T06:00:00.000Z" });
    expect(() => weekRecord(failed, { week: "w", candidate: "c", stable: { tag: "v", sha: "s" }, window: { start: "a", end: "b" }, results_check: "fail", results: "r", run: "u" })).toThrow(/not an ISO time/);
  });
  test("the FLAG lines: losing to none, a costlier candidate, safety stops", () => {
    const r = read(week((i) => [[i % 2, 1, 1], [i % 2, 1, 1], 1]).map((x) => (x.arm === "candidate" ? { ...x, cost_usd: 0.6, safety_stop: x.task < "t2" } : x)));
    expect(r.verdict).toBe("NO_CHANGE");
    expect(r.flags.map((f) => f.split(" ").slice(0, 3).join(" "))).toEqual(expect.arrayContaining(["candidate minus none", "the candidate costs", "provider safety stops:"]));
  });
  test("the look waits for the first 65 tasks' sessions, then stops only past 2.797", () => {
    const rows = week((i) => (i % 3 === 0 ? [[1, 1, 1], [1, 1, 1]] : [[0, 1, 0], [1, 1, 1]]));
    expect(look(rows.filter((r) => r.task !== "t64" || r.arm === "none"), RUN, []).ready).toBe(false);
    const l = look(rows, RUN, []);
    expect([l.ready, l.stop, l.tasks.length]).toEqual([true, "HOLD", 65]);
    expect(look(week((i) => [[i % 2, 1, 1], [1 - (i % 2), 1, 1]]), RUN, []).stop).toBeNull();
    const early = read(rows, { stoppedAt: "HOLD" });
    expect([early.verdict, early.stopped_early, early.stat.n, early.stat.bound]).toEqual(["HOLD", true, 195, 2.797]);
  });
  test("a stop at the look on 130 planned tasks reads only the look's rows: the unrun half is never ungraded", () => {
    const run = Array.from({ length: 130 }, (_, i) => "u" + i), look65 = run.slice(0, 65).flatMap((t, i) => task(t, i % 3 === 0 ? [1, 1, 1] : [0, 1, 0], [1, 1, 1]));
    expect(look(look65, run, []).stop).toBe("HOLD");
    const r = reading({ rows: look65, run, dropped: [], seed: 1, incomplete: [], flags: [], stoppedAt: "HOLD" });
    expect([r.verdict, r.incomplete_reason, r.kept, r.ungraded]).toEqual(["HOLD", null, 65, { candidate: 0, stable: 0, none: 0 }]);
    expect(reading({ rows: look65, run, dropped: [], seed: 1, incomplete: [], flags: [], stoppedAt: null }).verdict).toBe("INCOMPLETE");
  });
  test("after a stop at the look, results.md over the look's 65 tasks and their rows counts only those tasks' sessions and cost", () => {
    const run = Array.from({ length: 130 }, (_, i) => "u" + i), rows = run.flatMap((t) => task(t, [1, 1, 0], [1, 0, 0]));
    const kept = run.slice(0, S390.look.tasks), md = resultsMarkdown(rows.filter((r) => kept.includes(r.task)), kept, "gstack weekly benchmark test");
    expect(md).toContain("| 195 of 195 | 130 of 195 | $93.60 |");
    expect(md).toContain("| 195 of 195 | 65 of 195 | $93.60 |");
    expect(md).toContain("| 65 of 65 | 65 of 65 | $20.15 |");
    expect(resultsMarkdown(rows, kept, "gstack weekly benchmark test")).toContain("| 195 of 195 | 130 of 195 | $187.20 |");
  });
  test("the results table has the shape gstack's results check passed on 2026-11-22 (fixtures/results-check-ok.txt)", () => {
    const ok = readFileSync(join(FIX, "results-check-ok.md"), "utf8"), md = resultsMarkdown(week(() => [[1, 0, 1], [1, 1, 0]]), RUN, "gstack weekly benchmark test");
    const shape = (s: string) => s.split("\n").map((l) => l.replace(/\d+(\.\d+)?/g, "N"));
    expect(shape(md)).toEqual(shape(ok));
    expect(readFileSync(join(FIX, "results-check-ok.txt"), "utf8")).toMatch(/RESULTS: ok no_gstack_rows=1\/1 rows=3\/3/);
  });
});

describe("rows from trial folders, on sessions Claude Code really ran (B1f's captured sessions)", () => {
  const rig = () => {
    const root = mkdtempSync(join(tmpdir(), "weekly-table-")), sessions: object[] = [];
    roots.push(root);
    const trial = (arm: string, t: string, capture: string, o: { hook?: string } = {}) => {
      const name = t + "__" + ++n, dir = join(root, "jobs", "job1", name);
      mkdirSync(join(dir, "evaluator", "gstack-hooks", "hooks"), { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: "laneb-claude-code", kwargs: { arm, upstream_model: MODEL.id } }, task: { path: "tasks/" + t } }));
      writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: name, verifier_result: { rewards: { reward: 1 } } }));
      writeFileSync(join(dir, "evaluator", "sdk-messages.jsonl"), readFileSync(join(CAPTURED, capture, "sdk-messages.jsonl"), "utf8"));
      mkdirSync(join(dir, "evaluator/claude-projects/w"), { recursive: true }); writeFileSync(join(dir, "evaluator/claude-projects/w/s.jsonl"), JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- gstack: Routes to the right skill" } }) + "\n");
      writeFileSync(join(dir, "evaluator", "usersim-events.jsonl"), JSON.stringify({ event: "arm", tar_sha256: "tar-" + arm }) + "\n");
      if (o.hook !== undefined) writeFileSync(join(dir, "evaluator", "gstack-hooks", "hooks", "skill-route.log"), o.hook);
      sessions.push({ id: "s" + n, trial: name, opened_at: String(n).padStart(4, "0"), ok_responses: 3, refused_budget: 0, spent_micros: arm === "none" ? 310_000 : 480_000 });
    };
    const table = () => { mkdirSync(join(root, "out"), { recursive: true }); writeFileSync(join(root, "out", "proxy-sessions.jsonl"), sessions.map((s) => JSON.stringify(s) + "\n").join("")); return buildWeeklyTable(pulledInputs(root, "pilot")); };
    return { trial, table };
  };
  const TARS = { candidate: "tar-candidate", stable: "tar-stable", none: "tar-none" };
  const PILOT = ["psd-tools__psd-tools-593", "BerriAI__litellm-16526", "schemathesis__schemathesis-3195"];
  test("gstack sessions read the listing and the hook's event; none reads no listing and no hook; the pilot passes each arm", () => {
    const t = rig();
    for (const task of PILOT) { t.trial("candidate", task, "hook-load", { hook: "ts=1 event=routed skill=prove-it session=x\n" }); t.trial("stable", task, "hook-load", { hook: "ts=1 event=routed skill=prove-it session=x\n" }); t.trial("none", task, "none-stop"); }
    const rows = t.table();
    expect(rows.filter((r) => r.task === PILOT[0]).map((r) => [r.arm, r.outcome, r.listing, r.hook_events, r.routed, r.skill_calls, r.cost_usd])).toEqual([
      ["candidate", "graded", true, 1, ["prove-it"], ["prove-it"], 0.48], ["stable", "graded", true, 1, ["prove-it"], ["prove-it"], 0.48], ["none", "graded", false, null, null, [], 0.31]]);
    const p = pilotCheck(rows, TARS, PILOT);
    expect(p.failed).toEqual([]);
    expect(smokeCheck(rows, TARS, PILOT)).toEqual({ rig: [], flag: null, detail: [] });
  });
  test("a job listed twice in the table config is read once; one trial in two folders is refused", () => {
    const t = rig();
    for (const task of PILOT) t.trial("candidate", task, "hook-load", { hook: "ts=1 event=routed skill=prove-it\n" });
    const rows = t.table(), root = roots.at(-1)!, cfg = pulledInputs(root, "pilot");
    expect(buildWeeklyTable({ ...cfg, jobs: [...cfg.jobs, ...cfg.jobs] }).length).toBe(rows.length);
    const copy = join(root, "jobs", "job2");
    mkdirSync(copy, { recursive: true });
    spawnSync("cp", ["-r", join(root, "jobs", "job1", rows[0]!.trial), copy]);
    expect(() => buildWeeklyTable({ ...cfg, jobs: [...cfg.jobs, { ...cfg.jobs[0]!, dir: copy }] })).toThrow(/twice/);
  });
  test("a candidate whose hook logged nothing is the release's own change (a smoke FLAG) and fails the pilot; a wrong tar is a rig failure", () => {
    const t = rig();
    for (const task of PILOT) { t.trial("candidate", task, "own-load", { hook: "" }); t.trial("stable", task, "hook-load", { hook: "ts=1 event=routed skill=prove-it\n" }); t.trial("none", task, "none-stop"); }
    const rows = t.table(), s = smokeCheck(rows, TARS, PILOT);
    expect([s.rig, s.flag]).toEqual([[], "exposure changed: gstack's routing hook logged no event in 3 of 3 smoke sessions"]);
    expect(s.detail[0]).toMatch(/^psd-tools__psd-tools-593: gstack's routing hook logged no event/);
    expect(pilotCheck(rows, TARS, PILOT).failed).toEqual(["candidate"]);
    expect(smokeCheck(rows, { ...TARS, candidate: "other" }, PILOT).rig.length).toBe(3);
  });
});

describe("pilot settlement verification across models", () => {
  const TASKS = ["a", "b", "c"];
  const TARS = { candidate: "aa", stable: "bb", none: "cc" };

  const buildPilotFixture = (model: "opus" | "neon", candidateMicros: readonly unknown[], opts?: { neverStartedTrial?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-pilot-spend-" + model + "-"));
    roots.push(dir);
    const sessions: string[] = [];
    for (let i = 0; i < TASKS.length; i++) {
      const t = TASKS[i]!;
      for (const arm of ["candidate", "stable", "none"] as const) {
        const trial = t + "_" + model + "_" + arm;
        const d = join(dir, trial);
        const g = arm !== "none";
        mkdirSync(join(d, "evaluator/gstack-hooks/hooks"), { recursive: true });
        writeFileSync(join(d, "config.json"), JSON.stringify({ agent: { name: "laneb-weekly-claude", kwargs: { arm: labelOf(model, arm), upstream_model: MODELS[model].id } }, task: { path: t } }) + "\n");
        writeFileSync(join(d, "result.json"), JSON.stringify({ trial_name: trial, verifier_result: { rewards: { reward: 1 } } }) + "\n");
        const micros = arm === "candidate" ? candidateMicros[i] : 200_000;
        const session: Record<string, unknown> = { id: trial, trial, ok_responses: 1, opened_at: "2026-01-01", closed_at: "2026-01-02" };
        if (micros !== undefined) session.spent_micros = micros;
        writeFileSync(join(d, "evaluator/laneb-summary.json"), JSON.stringify({ session }) + "\n");
        sessions.push(JSON.stringify(session));
        writeFileSync(join(d, "evaluator/usersim-events.jsonl"), JSON.stringify({ event: "arm", tar_sha256: TARS[arm] }) + "\n");
        writeFileSync(join(d, "evaluator/sdk-messages.jsonl"), JSON.stringify({ type: "SystemMessage", init: { skills: g ? ["gstack"] : [] } }) + "\n");
        mkdirSync(join(d, "evaluator/claude-projects/w"), { recursive: true }); writeFileSync(join(d, "evaluator/claude-projects/w/s.jsonl"), JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- gstack: Routes to the right skill" } }) + "\n");
        if (g) writeFileSync(join(d, "evaluator/gstack-hooks/hooks/skill-route.log"), "event=route\n");
      }
    }
    if (opts?.neverStartedTrial) {
      const trial = "a_" + model + "_candidate_prestart";
      const d = join(dir, trial);
      mkdirSync(join(d, "evaluator"), { recursive: true });
      writeFileSync(join(d, "config.json"), JSON.stringify({ agent: { name: "laneb-weekly-claude", kwargs: { arm: labelOf(model, "candidate"), upstream_model: MODELS[model].id } }, task: { path: "a" } }) + "\n");
      writeFileSync(join(d, "result.json"), JSON.stringify({ trial_name: trial, agent_execution: null, exception_info: { exception_type: "RuntimeError", exception_message: "docker compose build failed" } }) + "\n");
    }
    return { dir, sessions };
  };

  for (const cfg of [
    { model: "opus" as const, over: [2_000_000, 2_000_000, 2_000_000], overText: "$6.00", under: [1_000_000, 1_000_000, 2_000_000], underText: "$4.00", droppedTotal: "$4.00" },
    { model: "neon" as const, over: [4_000_000, 4_000_000, 4_000_000], overText: "$12.00", under: [2_000_000, 3_000_000, 3_000_000], underText: "$8.00", droppedTotal: "$8.00" },
  ]) {
    test(cfg.model + ": over-cap pilot fails, dropped session row fails closed as unsettled, malformed spent_micros fails closed, complete under-cap passes, and never-started rows are preserved", () => {
      const cap = PILOTS[cfg.model].settleCaps.candidate;

      // (a) Full over-cap sessions stay FAIL
      const overFx = buildPilotFixture(cfg.model, cfg.over);
      const allPath = join(overFx.dir, "all.jsonl");
      const partialPath = join(overFx.dir, "partial.jsonl");
      writeFileSync(allPath, overFx.sessions.join("\n") + "\n");
      writeFileSync(partialPath, overFx.sessions.slice(1).join("\n") + "\n");

      const allRows = buildWeeklyTable({ jobs: [{ dir: overFx.dir, part: "pilot" }], sessions: [allPath] });
      const allPilot = pilotCheck(allRows, TARS, TASKS, cfg.model);
      expect(allPilot.failed).toEqual(["candidate"]);
      expect(allPilot.lines[0]).toContain("settled " + cfg.overText + ", above its pilot cap $" + cap);
      const allMd = resultsMarkdown(allRows, TASKS, "test", [cfg.model]).split("\n")[4]!;
      expect(allMd).toContain("| " + cfg.overText + " |");

      // (b) Dropping the first candidate session row never turns FAIL into PASS and renders unsettled in markdown
      const partialRows = buildWeeklyTable({ jobs: [{ dir: overFx.dir, part: "pilot" }], sessions: [partialPath] });
      expect(partialRows.find((r) => r.arm === "candidate" && r.task === "a")!.cost_usd).toBeNull();
      const partialPilot = pilotCheck(partialRows, TARS, TASKS, cfg.model);
      expect(partialPilot.failed).toEqual(["candidate"]);
      expect(partialPilot.lines[0]).toContain("pilot FAIL candidate:");
      expect(partialPilot.lines[0]).toContain("1 session(s) missing verified proxy settlement");
      expect(partialPilot.lines[0]).not.toContain("pilot PASS");
      const partialMd = resultsMarkdown(partialRows, TASKS, "test", [cfg.model]).split("\n")[4]!;
      expect(partialMd).toContain("| n/a (unsettled) |");
      expect(partialMd).not.toContain(cfg.droppedTotal);

      // (c) Absent, null, non-numeric, negative, and non-integer spent_micros all fail closed as unsettled
      for (const bad of [undefined, null, "2000000", -100, 12.5]) {
        const badFx = buildPilotFixture(cfg.model, [bad, cfg.under[1], cfg.under[2]]);
        const badPath = join(badFx.dir, "sessions.jsonl");
        writeFileSync(badPath, badFx.sessions.join("\n") + "\n");
        const badRows = buildWeeklyTable({ jobs: [{ dir: badFx.dir, part: "pilot" }], sessions: [badPath] });
        expect(badRows.find((r) => r.arm === "candidate" && r.task === "a")!.cost_usd).toBeNull();
        const badPilot = pilotCheck(badRows, TARS, TASKS, cfg.model);
        expect(badPilot.failed).toEqual(["candidate"]);
        expect(badPilot.lines[0]).toContain("missing verified proxy settlement");
        expect(resultsMarkdown(badRows, TASKS, "test", [cfg.model]).split("\n")[4]).toContain("| n/a (unsettled) |");
      }

      // Non-finite or negative cost_usd directly on a WeeklyRow also fails closed without masking a cap overrun on remaining rows
      const nanRows = allRows.map((r) => (r.arm === "candidate" && r.task === "a" ? { ...r, cost_usd: Number.NaN } : r.arm === "candidate" ? { ...r, cost_usd: cap } : r));
      const nanPilot = pilotCheck(nanRows, TARS, TASKS, cfg.model);
      expect(nanPilot.failed).toEqual(["candidate"]);
      expect(nanPilot.lines[0]).toContain("missing verified proxy settlement");
      expect(nanPilot.lines[0]).toContain("above its pilot cap $" + cap);
      expect(resultsMarkdown(nanRows, TASKS, "test", [cfg.model]).split("\n")[4]).toContain("| n/a (unsettled) |");

      // (d) Genuine complete under-cap pilot stays PASS green
      const underFx = buildPilotFixture(cfg.model, cfg.under);
      const underPath = join(underFx.dir, "sessions.jsonl");
      writeFileSync(underPath, underFx.sessions.join("\n") + "\n");
      const underRows = buildWeeklyTable({ jobs: [{ dir: underFx.dir, part: "pilot" }], sessions: [underPath] });
      const underPilot = pilotCheck(underRows, TARS, TASKS, cfg.model);
      expect(underPilot.failed).toEqual([]);
      expect(underPilot.lines[0]).toContain("pilot PASS candidate: 3 graded, tar aa, settled " + cfg.underText + " of $" + cap);
      expect(resultsMarkdown(underRows, TASKS, "test", [cfg.model]).split("\n")[4]).toContain("| " + cfg.underText + " |");

      // (e) A genuinely never-started pre-start failure row is preserved cleanly; a started-only row with null cost fails closed
      const nsFx = buildPilotFixture(cfg.model, cfg.under, { neverStartedTrial: true });
      const nsPath = join(nsFx.dir, "sessions.jsonl");
      writeFileSync(nsPath, nsFx.sessions.join("\n") + "\n");
      const nsRows = buildWeeklyTable({ jobs: [{ dir: nsFx.dir, part: "pilot" }], sessions: [nsPath] });
      const neverStarted = nsRows.find((r) => r.trial.endsWith("_prestart"))!;
      expect([neverStarted.outcome, neverStarted.responded, neverStarted.started, neverStarted.opened_at, neverStarted.cost_usd]).toEqual(["infra", false, false, null, null]);
      expect(unsettledCost(neverStarted)).toBe(false);
      expect(pilotCheck(nsRows, TARS, TASKS, cfg.model).failed).toEqual([]);
      expect(resultsMarkdown(nsRows, TASKS, "test", [cfg.model]).split("\n")[4]).toContain("| " + cfg.underText + " |");

      const startedUnsettled = nsRows.map((r) => (r.trial === neverStarted.trial ? { ...r, started: true } : r));
      expect(unsettledCost(startedUnsettled.find((r) => r.trial === neverStarted.trial)!)).toBe(true);
      expect(pilotCheck(startedUnsettled, TARS, TASKS, cfg.model).failed).toEqual(["candidate"]);
      expect(resultsMarkdown(startedUnsettled, TASKS, "test", [cfg.model]).split("\n")[4]).toContain("| n/a (unsettled) |");
    });
  }

  test("multi-session retry with a missing close row fails closed via agent events, proxy request log, and ledger reserves", () => {
    // 1. Agent evaluator usersim-events.jsonl recorded two session_open IDs; only the second closed ($2 + $1 + $1 = $4 under $5 cap, hiding $2 failed attempt)
    const fxEvents = buildPilotFixture("opus", [2_000_000, 1_000_000, 1_000_000]);
    const t0 = "a_opus_candidate";
    writeFileSync(
      join(fxEvents.dir, t0, "evaluator/usersim-events.jsonl"),
      [
        JSON.stringify({ event: "arm", tar_sha256: TARS.candidate }),
        JSON.stringify({ event: "session_open", session: t0 + "_retry0" }),
        JSON.stringify({ event: "session_open", session: t0 }),
      ].join("\n") + "\n",
    );
    const sEvents = join(fxEvents.dir, "sessions.jsonl");
    writeFileSync(sEvents, fxEvents.sessions.join("\n") + "\n");
    const rowsEvents = buildWeeklyTable({ jobs: [{ dir: fxEvents.dir, part: "pilot" }], sessions: [sEvents] });
    expect(rowsEvents.find((r) => r.trial === t0)!.cost_usd).toBeNull();
    expect(pilotCheck(rowsEvents, TARS, TASKS, "opus").failed).toEqual(["candidate"]);
    expect(resultsMarkdown(rowsEvents, TASKS, "test", ["opus"]).split("\n")[4]).toContain("| n/a (unsettled) |");

    // 2. Proxy request log recorded session_open for missing retry ID on the same trial
    const fxReq = buildPilotFixture("opus", [2_000_000, 1_000_000, 1_000_000]);
    const sReq = join(fxReq.dir, "sessions.jsonl");
    const reqLog = join(fxReq.dir, "proxy-requests.jsonl");
    writeFileSync(sReq, fxReq.sessions.join("\n") + "\n");
    writeFileSync(
      reqLog,
      [
        JSON.stringify({ event: "session_open", session: t0 + "_lost", trial: t0 }),
        JSON.stringify({ event: "session_open", session: t0, trial: t0 }),
      ].join("\n") + "\n",
    );
    const rowsReq = buildWeeklyTable({ jobs: [{ dir: fxReq.dir, part: "pilot" }], sessions: [sReq], requests: [reqLog] });
    expect(rowsReq.find((r) => r.trial === t0)!.cost_usd).toBeNull();
    expect(pilotCheck(rowsReq, TARS, TASKS, "opus").failed).toEqual(["candidate"]);

    // 3. Layout workdir host/ledger.jsonl recorded two distinct reserves for the trial while only one closed
    const work = mkdtempSync(join(tmpdir(), "weekly-pilot-ledger-"));
    const jobDir = join(work, "pilot", "pulled", "jobs", "j1");
    mkdirSync(join(work, "host"), { recursive: true });
    const fxLed = buildPilotFixture("opus", [2_000_000, 1_000_000, 1_000_000]);
    mkdirSync(join(work, "pilot", "pulled", "jobs"), { recursive: true });
    cpSync(fxLed.dir, jobDir, { recursive: true });
    const sLed = join(work, "pilot", "pulled", "sessions.jsonl");
    writeFileSync(sLed, fxLed.sessions.join("\n") + "\n");
    writeFileSync(
      join(work, "host", "ledger.jsonl"),
      [
        JSON.stringify({ kind: "reserve", id: "ws:s-lost", trial: t0 + "__env" }),
        JSON.stringify({ kind: "reserve", id: "ws:" + t0, trial: t0 + "__env" }),
      ].join("\n") + "\n",
    );
    const rowsLed = buildWeeklyTable({ jobs: [{ dir: jobDir }], sessions: [sLed] });
    expect(rowsLed.find((r) => r.trial === t0)!.cost_usd).toBeNull();
    expect(pilotCheck(rowsLed, TARS, TASKS, "opus").failed).toEqual(["candidate"]);

    // 4. When both retries close in sessions.jsonl, the full $6.00 subtotal is summed and trips the $5 cap cleanly
    const bothSessions = [
      JSON.stringify({ id: t0 + "_retry0", trial: t0, ok_responses: 1, spent_micros: 2_000_000, opened_at: "2026-01-01T00:00:00Z" }),
      ...fxEvents.sessions,
    ];
    writeFileSync(sEvents, bothSessions.join("\n") + "\n");
    const rowsBoth = buildWeeklyTable({ jobs: [{ dir: fxEvents.dir, part: "pilot" }], sessions: [sEvents] });
    expect(rowsBoth.find((r) => r.trial === t0)!.cost_usd).toBe(4);
    const bothPilot = pilotCheck(rowsBoth, TARS, TASKS, "opus");
    expect(bothPilot.failed).toEqual(["candidate"]);
    expect(bothPilot.lines[0]).toContain("settled $6.00, above its pilot cap $5");
    expect(bothPilot.lines[0]).not.toContain("unsettled");
    rmSync(work, { recursive: true, force: true });
  });

  test("exact-cap micro sums pass without floating-point drift, proxy rows with null opened_at mark started, and undefined opened_at stays non-started", () => {
    // 1.06 + 2.99 + 0.95 === 5.000000000000001 in IEEE-754 float, but exact integer micros equal 5,000,000 <= $5 cap
    const exactFx = buildPilotFixture("opus", [1_060_000, 2_990_000, 950_000]);
    const exactPath = join(exactFx.dir, "sessions.jsonl");
    writeFileSync(exactPath, exactFx.sessions.join("\n") + "\n");
    const exactRows = buildWeeklyTable({ jobs: [{ dir: exactFx.dir, part: "pilot" }], sessions: [exactPath] });
    const exactPilot = pilotCheck(exactRows, TARS, TASKS, "opus");
    expect(exactPilot.failed).toEqual([]);
    expect(exactPilot.lines[0]).toContain("pilot PASS candidate: 3 graded, tar aa, settled $5.00 of $5");

    // 1 micro above cap fails
    const over1Fx = buildPilotFixture("opus", [1_060_000, 2_990_000, 950_001]);
    const over1Path = join(over1Fx.dir, "sessions.jsonl");
    writeFileSync(over1Path, over1Fx.sessions.join("\n") + "\n");
    expect(pilotCheck(buildWeeklyTable({ jobs: [{ dir: over1Fx.dir, part: "pilot" }], sessions: [over1Path] }), TARS, TASKS, "opus").failed).toEqual(["candidate"]);

    // Proxy session row with no opened_at and no ledger reserve still marks started=true, unsettledCost=true, and is not replaceable
    const noOpenFx = buildPilotFixture("opus", [undefined, 1_000_000, 1_000_000]);
    const t0 = "a_opus_candidate";
    const noOpenSessions = [
      JSON.stringify({ id: t0, trial: t0, ok_responses: 0 }),
      ...noOpenFx.sessions.slice(1),
    ];
    const noOpenPath = join(noOpenFx.dir, "sessions.jsonl");
    writeFileSync(noOpenPath, noOpenSessions.join("\n") + "\n");
    const noOpenRows = buildWeeklyTable({ jobs: [{ dir: noOpenFx.dir, part: "pilot" }], sessions: [noOpenPath] });
    const r0 = noOpenRows.find((r) => r.trial === t0)!;
    expect(r0.opened_at).toBeNull();
    expect(r0.started).toBe(true);
    expect(unsettledCost(r0)).toBe(true);
    const relaunchRow: WeeklyRow = { ...r0, trial: t0 + "_relaunch", part: "pilot-relaunch" };
    expect(replacedTrials([...noOpenRows, relaunchRow]).has(t0)).toBe(false);

    // Hand-built row omitting both started and opened_at with infra/non-responded/null cost is not treated as started
    const bareInfra = { ...r0, outcome: "infra" as const, responded: false, cost_usd: null, started: undefined, opened_at: undefined as unknown as null };
    expect(unsettledCost(bareInfra)).toBe(false);
  });
});
