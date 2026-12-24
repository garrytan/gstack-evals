// Copyright (c) 2026 Garry Tan. MIT License.
// The weekly's series (pre-run change 12): a new week runs the newest models, an old week still opens under its own, and no
// table, record or page row ever holds both.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeStagesText } from "../../quick/laneb/runner/prepare-run.ts";
import { addPageRow, costLines, evalPlanOf, main, publishArgs, publishMismatch, readWeek, refusedOnlyForNotDone, resultsCheck, tableGate, weekSmoke, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { gradeAnswer } from "../../lanes/weekly-stable/grader-selftest.ts";
import { armNamesOf, CHANGE11, CHANGE12, CLAUDE_CODE, labelOf, modelOf, MODELS, NOT_DONE, OPUS_RUNTIME_STAGES, PILOT_SPENT, REPO, SERIES, SERIES_FIRST_WEEK, seriesOf, seriesOfLabel, sessionsPerTaskOf, SOL_LINE, V2_TASKS, type ModelKey, type WeeklyArm } from "../../lanes/weekly-stable/pins.ts";
import { approve, capOf, guard, partItems, profileFor, taskLists } from "../../lanes/weekly-stable/plan.ts";
import { bareSkills, claudeWeeklyRow, reading, resultsMarkdown, smokeCheck, weekRecord, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { frontMatterDigests, sha256 } from "../../lanes/delivery-route/pins.ts";
import { toMicros } from "../../quick/laneb/runner/ledger.ts";
import { CHAT_PRICES } from "../../src/runner/pricing/prices.ts";

const OLD = "claude-opus-5-5", NEW = "claude-opus-5-6", dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "weekly-series-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const quietly = async (argv: string[]) => {
  const err: string[] = [], a = spyOn(console, "error").mockImplementation((...x) => { err.push(x.join(" ")); }), b = spyOn(console, "log").mockImplementation(() => {});
  try { return { code: await main(argv), err: err.join("\n") }; } finally { a.mockRestore(); b.mockRestore(); }
};
const TARS: Record<WeeklyArm, string> = { candidate: "tc", stable: "ts", none: "tn" };
let n = 0;
const row = (model: string, task: string, arm: WeeklyArm, wing: ModelKey = "opus") => ({
  schema: "b1-session/1", model, wing, label: labelOf(wing, arm), part: "s390-1", arm, task, trial: task + "__" + ++n, outcome: "graded", reason: "graded", pass: arm === "candidate", reward: arm === "candidate" ? 1 : 0,
  allowance_stop: false, turn_cap: false, cost_usd: 0.4, tokens: null, steps_seen: null, skill_loads: 0, safety_stop: false, audit_hits: [], responded: true, opened_at: String(n).padStart(6, "0"), tar_sha256: TARS[arm],
  listing: arm !== "none", listed: 1, hook_events: null, routed: null, skill_calls: [], skill_reads: 0,
}) as unknown as WeeklyRow;
const rowsFor = (series: number, tasks: string[], models: ModelKey[] = ["opus"]) => models.flatMap((m) => tasks.flatMap((t) => armNamesOf(m).flatMap((a) => Array.from({ length: sessionsPerTaskOf(m, a) }, () => row(modelOf(m, series).id, t, a, m)))));
const week = (date: string, o: Partial<WeekFile> = {}): WeekFile => ({
  date, week_of: null, base: "ws-" + date, seed: 1, start: date + "T22:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.0.0.0",
  decision: { kind: "run", stable: { tag: "v1.0.0.0", sha: "s".repeat(40) } } as WeekFile["decision"], held: null, dropped: [], setup_failed: [], contamination: {}, smoke: { rig: [], flag: null, detail: [] },
  arms: { pass: true, tars: TARS }, look: { stop: null, at: date + "T23:00:00Z" }, ...o,
});

describe("the current series", () => {
  test("runs the newest Opus and Gemini 4 Neon, priced, in cells that name the same models", () => {
    expect([SERIES, SERIES_FIRST_WEEK, MODELS.opus.id, MODELS.neon.id]).toEqual([2, "2026-W52", NEW, "google/gemini-4-neon-20261118"]);
    expect(modelOf("opus")).toEqual({ id: NEW, name: "Claude Opus 5.6 in Claude Code" });
    const { cache_read, cache_write, input, output } = CHAT_PRICES["anthropic:" + NEW]!;
    expect([input, output, cache_read, cache_write]).toEqual([4, 20, 0.2, 5]);
    for (const m of ["opus", "neon"] as const) expect(JSON.parse(readFileSync(join(REPO, "quick/laneb/config", MODELS[m].cells), "utf8")).models.map((x: { id: string }) => x.id)).toEqual([MODELS[m].id]);
    expect(Object.keys(JSON.parse(readFileSync(join(REPO, "lanes/weekly-stable/proxy-routes.json"), "utf8")).models)).toEqual([MODELS.opus.id, MODELS.sol.id, MODELS.neon.id, MODELS.astra.id]);
  });
  const resolveWith = (evalPlanTool: string, now = "2026-12-25T22:00:00Z", tasks: string[] | null = null, env: Record<string, string> = {}) => {
    const dir = scratch(), repo = join(dir, "gstack"), bin = join(dir, "bin"), work = join(dir, "week"), pins = join(dir, "pins.json");
    mkdirSync(join(repo, "crew/scripts"), { recursive: true }); mkdirSync(join(repo, "bin")); mkdirSync(bin);
    writeFileSync(join(repo, "bin/gstack-eval-plan"), evalPlanTool);
    writeFileSync(join(repo, "crew/scripts/release-cut.ts"), `import { spawnSync } from "node:child_process";
export const WINDOW_DAYS = 3650, WINDOW_COMMITS = 9, runGh = null;
export const gitIn = (cwd: string) => (a: string[]) => { const r = spawnSync("git", a, { cwd, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout.trim() }; };
export const readTrainNotes = () => ({ evidence: {}, error: null, freeze: null });
export const gateVerdict = () => ({ green: true, via: "test" });
`);
    writeFileSync(join(repo, "VERSION"), "1.0.0.0\n");
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
    git("branch", "stable"); git("tag", "v1.0.0.0"); git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "y");
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const v2 = JSON.parse(readFileSync(join(REPO, V2_TASKS.file), "utf8"));
    writeFileSync(pins, JSON.stringify({ schema: 1, pool_sha256: JSON.parse(readFileSync(join(REPO, V2_TASKS.file), "utf8")).pool_sha256 ?? undefined, payload_digests: Object.fromEntries([...v2.run, ...v2.pilot].map((t: string) => [t, "sha256:" + "a".repeat(64)])) }));
    const r = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", work, "--now", now, ...(tasks ?? ["--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--multilang-payload-pins", pins])], { encoding: "utf8", env: { PATH: bin + ":" + process.env.PATH, HOME: dir, GSTACK_CLONE_URL: repo, ...env } });
    return { r, work };
  };
  test("a new week resolves as series 2 on Opus alone, or on Opus and Neon when Neon is switched on, and its launcher profile runs them", () => {
    for (const [env, models, said] of [[{}, ["opus"], "(opus, task_set v2)"], [{ NEON_ENABLED: "true" }, ["opus", "neon"], "(opus and neon"]] as [Record<string, string>, ModelKey[], string][]) { // pregate-literal: NEON_ENABLED=true env override test
      const { r, work } = resolveWith("process.exit(0);\n", undefined, null, env);
      expect(r.stderr + r.stdout).toContain("WEEK RUN ws-2026-12-25 " + said);
      const w = JSON.parse(readFileSync(join(work, "week.json"), "utf8"));
      expect([w.series, w.models, existsSync(join(work, "task-set-neon.json"))]).toEqual([2, models, models.length > 1]);
      const items = models.map((m) => (m === "opus" ? "ws-2026-12-25-1" : "ws-2026-12-25-neon-1"));
      expect(items.map((i) => profileFor(i, w, REPO, work).items[i]!.model)).toEqual(models.map((m) => MODELS[m].id));
    }
  });
  test("a week with nothing switched on plans three Opus parts, then goes through its look, report and dry-run publish without Neon", async () => {
    const { work } = resolveWith("process.exit(0);\n"), table = join(work, "table.jsonl"), out = join(work, "out"), run = JSON.parse(readFileSync(join(REPO, V2_TASKS.file), "utf8")).run as string[];
    const said = async (...argv: string[]) => {
      const lines: string[] = [], log = spyOn(console, "log").mockImplementation((...x) => { lines.push(x.join(" ")); }), err = spyOn(console, "error").mockImplementation((...x) => { lines.push(x.join(" ")); });
      try { return { code: await main(argv), text: lines.join("\n") }; } finally { log.mockRestore(); err.mockRestore(); }
    };
    const plan = await said("plan", work);
    expect(plan.code).toBe(0);
    expect([...plan.text.matchAll(/^(ws-\S+): .* cap \$(\d+)$/gm)].map((x) => [x[1], x[2]])).toEqual([["ws-2026-12-25-1", "200"], ["ws-2026-12-25-2", "203"], ["ws-2026-12-25-3", "203"]]);
    const resolved = JSON.parse(readFileSync(join(work, "week.json"), "utf8"));
    writeFileSync(join(work, "week.json"), JSON.stringify({ ...resolved, contamination: {}, smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS } }));
    for (const k of [1, 2, 3]) {
      const parts = [...(k === 1 ? ["smoke"] : []), "s390-" + k];
      mkdirSync(join(work, "p" + k));
      writeFileSync(join(work, "p" + k, "plan.json"), JSON.stringify({ item: "ws-2026-12-25-" + k, run_id: "r" + k, parts: parts.map((name) => ({ name })) }));
      for (const name of parts) writeFileSync(join(work, "p" + k, name + ".result.json"), JSON.stringify({ cap_stop: [], pulled: true }));
    }
    writeFileSync(table, rowsFor(2, run).map((r) => JSON.stringify({ ...r, pass: true, reward: 1, run_id: "r" + (1 + (run.indexOf(r.task) % 3)), ran_model: NEW, claude_code: CLAUDE_CODE.opus, payload_pins_sha256: resolved.multilang_payload_pins_sha256 })).join("\n") + "\n");
    expect(await said("look", table, work)).toEqual({ code: 0, text: expect.stringContaining("WEEKLY LOOK CONTINUE") });
    const report = await said("report", table, work, "--out", out), rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([report.code, rec.series, rec.week, rec.verdict, Object.keys(rec.model_verdicts), rec.results_check]).toEqual([0, 2, "2026-W52", "NO_CHANGE", [NEW], "pass"]);
    for (const text of [report.text, JSON.stringify(rec), readFileSync(join(out, "results.md"), "utf8")]) expect(text).not.toMatch(/neon/i);
    const bin = join(work, "../bin"), path = process.env.PATH;
    process.env.PATH = bin + ":" + path;
    try { expect(await said("publish", out, "--dry-run")).toEqual({ code: 0, text: expect.stringMatching(/^gh release create weekly-2026-w52 /) }); } finally { process.env.PATH = path; }
  });
  test("a week gstack's check would refuse stops at resolve, before anything is spent", () => {
    const { r, work } = resolveWith("console.error('refused'); process.exit(1);\n");
    expect([r.status, r.stderr]).toEqual([2, expect.stringContaining("could never publish; nothing was spent: fail:")]);
    expect(existsSync(join(work, "week.json"))).toBe(false);
  });
  test("resolve refuses a run date from series 1, and tasks the series 2 eval plan doesn't describe, before anything is spent", () => {
    const late = resolveWith("process.exit(0);\n", "2026-12-18T22:00:00Z"), v1 = resolveWith("process.exit(0);\n", undefined, [], { NEON_ENABLED: "false" }); // pregate-literal: NEON_ENABLED=false env override test
    expect([late.r.status, late.r.stderr, existsSync(join(late.work, "week.json"))]).toEqual([2, expect.stringContaining("the run date 2026-12-18 is 2026-W51, from series 1"), false]);
    expect([v1.r.status, v1.r.stderr, existsSync(join(v1.work, "week.json"))]).toEqual([2, expect.stringContaining("Opus's 130 tasks are not the 120 the eval plan describes"), false]);
  });
  test("both models' paid parts start now that their pilots are recorded, and only 2026-W52 pays for them", async () => {
    const dir = scratch(), w = (date: string) => writeFileSync(join(dir, "week.json"), JSON.stringify(week(date, { series: 2, models: ["opus", "neon"], arms: null })));
    w("2026-12-25");
    for (const [d, item] of [["p1", "ws-2026-12-25-1"], ["n1", "ws-2026-12-25-neon-1"]] as const) expect(await quietly(["prepare", join(dir, d), "--item", item])).toEqual({ code: 2, err: expect.stringContaining("the arms check has not passed") });
    expect(PILOT_SPENT).toEqual({ "2026-W52": { opus: 4, neon: 25 } });
    const items = (date: string) => partItems("ws-" + date, ["opus", "neon"]);
    expect(items("2026-12-25").map(capOf)).toEqual([200, 203, 203, 455]);
    expect(items("2027-01-01").map(capOf)).toEqual([204, 203, 203, 480]);
    for (const [date, stop] of [["2026-12-25", 1116], ["2027-01-01", 1145]] as const) {
      const all = items(date), plans = Object.fromEntries(all.map((i) => [i, { parts: [], finished: [] }]));
      const ledgers = Object.fromEntries(all.map((i) => [i, [{ ts: date + "T22:00:00Z", item: i, kind: "approval", id: "approval", usd_micros: toMicros(capOf(i)) }]])) as unknown as Parameters<typeof guard>[1];
      const at = (meter: number) => guard(all[0]!, ledgers, plans, meter, undefined, ["opus", "neon"]);
      expect([at(stop).ok, at(stop + 0.01).ok, at(stop + 0.01).why.join()]).toEqual([true, false, expect.stringContaining("passes the $" + stop + " week stop")]);
    }
  });
  test("a re-measure of 2026-W52 run in a later week still pays for the pilots, and the guard names an unknown item", () => {
    const both: ModelKey[] = ["opus", "neon"], plansOf = (all: string[]) => Object.fromEntries(all.map((i) => [i, { parts: [], finished: [] }]));
    expect(partItems("ws-2026-12-20-r1", both).map(capOf)).toEqual([204, 203, 203, 480]);
    for (const base of ["ws-2026-12-27-r1", "ws-2026-12-28-r1", "ws-2027-01-05-r2"]) {
      const all = partItems(base, both), at = (meter: number, models: ModelKey[]) => guard(all[0]!, {}, plansOf(all), meter, undefined, models);
      expect(all.map(capOf)).toEqual([200, 203, 203, 455]);
      expect([at(1116, both).ok, at(1116.01, both).ok, at(641, ["opus"]).ok, at(641.01, ["opus"]).ok]).toEqual([true, false, true, false]);
      const ledger = join(scratch(), "l.jsonl");
      approve(ledger, all[3]!, 455, "test");
      expect(readFileSync(ledger, "utf8")).toContain("$455 Neon paid cap");
    }
    expect(() => guard("nonsense", {}, {}, 0)).toThrow(/unknown item nonsense/);
  });
  test("only the Opus wing installs the newer Claude Code, from a tarball checked by its digest", () => {
    const stages = runtimeStagesText({ RUNTIME_STAGES: OPUS_RUNTIME_STAGES.file, RUNTIME_STAGES_SHA256: OPUS_RUNTIME_STAGES.sha256 }), lane = runtimeStagesText({});
    expect(stages).toContain("claude-code-linux-x64@" + CLAUDE_CODE.opus + " ");
    expect(stages).toMatch(/[0-9a-f]{64}  anthropic-ai-claude-code-linux-x64-2\.1\.354\.tgz" \| sha256sum -c -/);
    expect(lane).toBe(readFileSync(join(REPO, "quick/laneb/runner/runtime-stages.Dockerfile"), "utf8"));
    expect(lane).toContain("claude-code-linux-x64@" + CLAUDE_CODE.neon + " ");
    expect(() => runtimeStagesText({ RUNTIME_STAGES: OPUS_RUNTIME_STAGES.file })).toThrow(/together/);
    expect(() => runtimeStagesText({ RUNTIME_STAGES: OPUS_RUNTIME_STAGES.file, RUNTIME_STAGES_SHA256: "0".repeat(64) })).toThrow(/has sha256/);
  });
  test("the weekly prepare step hands Opus's runtime stages to Lane B, and Neon none even when the shell sets them", () => {
    const dir = scratch(), stub = join(dir, "stub.ts");
    writeFileSync(stub, "await Bun.write(process.env.SEEN!, JSON.stringify([process.env.RUNTIME_STAGES ?? null, process.env.RUNTIME_STAGES_SHA256 ?? null])); process.exit(7);\n");
    for (const m of ["opus", "neon"] as const) {
      const seen = join(dir, m + ".json");
      const r = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/prepare-run.ts"), join(dir, "run"), "j", MODELS[m].id, "none", dir, "1", "1"], { encoding: "utf8", env: { ...process.env, SEEN: seen, WEEKLY_LANEB_PREPARE: stub, RUNTIME_STAGES: "/elsewhere", RUNTIME_STAGES_SHA256: "x" } });
      expect(r.status).toBe(7);
      expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual(m === "opus" ? [OPUS_RUNTIME_STAGES.file, OPUS_RUNTIME_STAGES.sha256] : [null, null]);
    }
  });
});

describe("an old week keeps its own models", () => {
  const RUN = taskLists().run;
  test("a week.json with no series is series 1; a series this lane never ran is refused", () => {
    expect([seriesOf(week("2026-11-28")), seriesOf(week("2026-12-25", { series: 2 })), seriesOf(null)]).toEqual([1, 2, 2]);
    expect(["2026-W48", "2026-W51", "2026-W52", "2027-W01"].map(seriesOfLabel)).toEqual([1, 1, 2, 2]);
    for (const series of [0, 3, "1" as unknown as number, "2" as unknown as number]) expect(() => seriesOf({ series })).toThrow(/^E_WEEKLY_PIN/);
    expect((["opus", "sol", "neon", "astra"] as const).map((m) => modelOf(m, 1).id)).toEqual([OLD, "gpt-6.2-sol", "google/gemini-4-neon-20261118", "gpt-6.3-astra"]);
  });
  test("its report names Opus 5.5 in the record, the table and the text", async () => {
    const dir = scratch(), out = join(dir, "out"), table = join(dir, "table.jsonl");
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-11-28")));
    writeFileSync(table, rowsFor(1, RUN).map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect((await quietly(["report", table, dir, "--out", out])).code).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8")), md = readFileSync(join(out, "results.md"), "utf8"), text = readFileSync(join(out, "report.txt"), "utf8");
    expect([rec.series, rec.week, Object.keys(rec.model_verdicts)]).toEqual([1, "2026-W48", [OLD]]);
    expect(text).toContain("Claude Opus 5.5 in Claude Code");
    for (const x of [JSON.stringify(rec), md, text]) expect(x).not.toMatch(/opus-5-6|Opus 5\.6/);
  });
  test("it can't start paid work, and its record can't be replaced by a re-measure on the new model", async () => {
    const dir = scratch(), run = await quietly(["prepare", join(dir, "p1"), "--item", "ws-2026-11-28-1"]);
    expect(run.code).toBe(2);
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-11-28")));
    const paid = await quietly(["prepare", join(dir, "p1"), "--item", "ws-2026-11-28-1"]);
    expect([paid.code, paid.err]).toEqual([2, expect.stringContaining("this week is series 1, on Claude Opus 5.5 in Claude Code")]);
    const again = await quietly(["resolve", join(dir, "again"), "--remeasure", "1", "--week", "2026-12-18", "--now", "2026-12-25T22:00:00Z"]);
    expect([again.code, again.err, existsSync(join(dir, "again"))]).toEqual([2, expect.stringContaining("2026-W51, from series 1"), false]);
  });
});

describe("two series never share a table", () => {
  test("look and report refuse a table that holds the other series' model, in either direction", async () => {
    const mixed = [row(NEW, "a__b-1", "candidate"), row(OLD, "a__b-1", "stable")];
    expect(tableGate(week("2026-12-25", { series: 2 }), [mixed[0]!])).toEqual([]);
    expect(tableGate(week("2026-12-25", { series: 2 }), mixed)).toEqual(["1 session ran " + OLD + ", not this week's " + NEW + "; two models never share a table"]);
    expect(tableGate(week("2026-11-28"), mixed)).toEqual(["1 session ran " + NEW + ", not this week's " + OLD + "; two models never share a table"]);
    const dir = scratch(), table = join(dir, "table.jsonl");
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-12-25", { series: 2, look: null })));
    writeFileSync(table, mixed.map((r) => JSON.stringify(r)).join("\n") + "\n");
    for (const argv of [["look", table, dir], ["report", table, dir, "--out", join(dir, "out")]]) expect(await quietly(argv)).toEqual({ code: 2, err: expect.stringContaining("two models never share a table") });
  });
  test("a series 2 table holds only sessions this week's own parts ran, on the model and Claude Code they report", () => {
    const dir = scratch(), good = { ...row(NEW, "a__b-1", "candidate"), run_id: "r1", ran_model: NEW, claude_code: CLAUDE_CODE.opus } as WeeklyRow;
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-12-25", { series: 2 })));
    expect(tableGate(readWeek(dir), [good])).toEqual(["1 session came from run r1, which no part of this week prepared"]);
    mkdirSync(join(dir, "p1")); writeFileSync(join(dir, "p1/plan.json"), JSON.stringify({ run_id: "r1" }));
    const w = readWeek(dir), gate = (o: Partial<WeeklyRow>) => tableGate(w, [good, { ...good, trial: "x", ...o }]);
    expect(gate({})).toEqual([]);
    expect(gate({ arm: "none", tar_sha256: "tn", run_id: "last-week" })).toEqual(["1 session came from run last-week, which no part of this week prepared"]);
    expect(gate({ run_id: undefined })).toEqual(["1 session came from run none, which no part of this week prepared"]);
    expect(gate({ ran_model: OLD })).toEqual(["1 session reported running " + OLD + ", not " + NEW]);
    expect(gate({ claude_code: "2.1.312" })).toEqual(["1 session reported Claude Code 2.1.312, not 2.1.354"]);
  });
  test("2026-W50's Neon sessions, on the same model id, tars and Claude Code, never enter a series 2 table, prepared or not, nor new ones an old table", async () => {
    const dir = scratch(), old = (o: Partial<WeeklyRow> = {}) => ({ ...row(MODELS.neon.id, "a__b-1", "stable", "neon"), ran_model: MODELS.neon.id, claude_code: CLAUDE_CODE.neon, ...o }) as WeeklyRow, refused = (run: string) => ["1 session came from run " + run + ", which no part of this week prepared"];
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-12-25", { series: 2, models: ["opus", "neon"], look: null, neon: { smoke: null, arms: { pass: true, tars: TARS }, look: null } })));
    expect([tableGate(readWeek(dir), [old({ run_id: "w50" })]), tableGate(readWeek(dir), [old()])]).toEqual([refused("w50"), refused("none")]);
    mkdirSync(join(dir, "n1")); writeFileSync(join(dir, "n1/plan.json"), JSON.stringify({ run_id: "w52" }));
    const gate = (o: Partial<WeeklyRow>) => tableGate(readWeek(dir), [old({ run_id: "w52", trial: "new" }), old(o)]);
    expect([gate({ run_id: "w52" }), gate({ run_id: "w50" }), gate({})]).toEqual([[], refused("w50"), refused("none")]);
    const past = scratch(), then = () => tableGate(readWeek(past), [old({ run_id: "w50" }), old({ trial: "fill", arm: "none", tar_sha256: "tn", run_id: "w52" })]);
    writeFileSync(join(past, "week.json"), JSON.stringify(week("2026-12-11", { models: ["opus", "neon"], neon: { smoke: null, arms: { pass: true, tars: TARS }, look: null } })));
    mkdirSync(join(past, "n1")); writeFileSync(join(past, "n1/plan.json"), JSON.stringify({ run_id: "w50" }));
    expect([then(), tableGate(readWeek(past), [old()])]).toEqual([refused("w52"), []]);
    const table = join(dir, "table.jsonl"); writeFileSync(table, JSON.stringify(old({ run_id: "w50" })) + "\n");
    for (const argv of [["look", table, dir, "--model", "neon"], ["report", table, dir, "--out", join(dir, "out")]]) expect(await quietly(argv)).toEqual({ code: 2, err: expect.stringContaining("came from run w50") });
  });
  test("a session's row carries the model and Claude Code its init record names", () => {
    const d = join(scratch(), "t__1");
    mkdirSync(join(d, "evaluator"), { recursive: true });
    writeFileSync(join(d, "config.json"), JSON.stringify({ agent: { name: "laneb-claude-code", kwargs: { arm: "candidate", upstream_model: NEW } }, task: { path: "x/a__b-1" } }));
    writeFileSync(join(d, "evaluator/sdk-messages.jsonl"), JSON.stringify({ type: "SystemMessage", init: { skills: [], model: OLD, claude_code_version: "2.1.312" } }) + "\n");
    expect(claudeWeeklyRow(d, { part: "p", sessions: new Map(), home: "/root" } as unknown as Parameters<typeof claudeWeeklyRow>[1])).toMatchObject({ model: NEW, ran_model: OLD, claude_code: "2.1.312", bare_skills: null });
  });
  test("skills listed by name only are flagged, though their names all arrived", () => {
    const pilot = taskLists().pilot, listed = (content: string | null) => bareSkills(JSON.stringify({ type: "user" }) + "\n" + (content === null ? "" : JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content, skillCount: 3 } }) + "\n"));
    expect([listed("- gstack: Picks the right gstack skill: planning. (gstack)\n- a:qa: Test it"), listed("- gstack: Picks the right gstack skill\n- qa\n- a:review\n- folder (name)"), listed(null)]).toEqual([0, 3, null]);
    const flag = (bare_skills: number | null) => smokeCheck(pilot.map((t) => ({ ...row(NEW, t, "candidate"), bare_skills })), TARS, pilot, "opus", { candidate: "off" }).flag;
    expect([flag(0), flag(2), flag(null)]).toEqual([null, "exposure changed: skills were listed without their descriptions in 3 of 3 smoke sessions", "exposure changed: the skill listing's descriptions could not be checked in 3 of 3 smoke sessions"]);
  });
  test("Gemini 4 Neon gets its own 1,048,576-token window on every arm, and a model Claude Code knows gets no setting", () => {
    const agent = join(REPO, "quick/laneb/runner/agent"), py = spawnSync("python3", ["-c", "import json, sys; sys.path.insert(0, sys.argv[1]); import laneb_weekly_immunity as m; print(json.dumps([m.context_window_env(sys.argv[2]), m.context_window_env(sys.argv[3]), m.weekly_claude_forwarded_env(('HOME',))]))", agent, MODELS.neon.id, NEW], { encoding: "utf8" });
    expect(JSON.parse(py.stdout)).toEqual([{ CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1048576" }, {}, ["HOME", "GSTACK_EVAL_SUBJECT", "CLAUDE_CODE_MAX_CONTEXT_TOKENS"]]);
    expect(readFileSync(join(agent, "laneb_weekly.py"), "utf8")).toContain("**context_window_env(model),");
  });
  test("a smoke or pilot on the old model fails, and a cost over the plan warns", async () => {
    const dir = scratch(), table = join(dir, "t.jsonl"), pilot = taskLists().pilot;
    writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-12-25", { series: 2, smoke: null })));
    writeFileSync(table, pilot.map((t) => JSON.stringify(row(OLD, t, "candidate"))).join("\n") + "\n");
    const smoked = (id: string) => weekSmoke(readWeek(dir), pilot.map((t) => row(id, t, "candidate")), TARS, pilot, "opus").rig;
    expect(smoked(NEW)).toEqual([]);
    expect(smoked(OLD)).toContain("3 sessions ran " + OLD + ", not this week's " + NEW + "; two models never share a table");
    expect(await quietly(["pilot-report", table])).toEqual({ code: 2, err: expect.stringContaining("ran " + OLD + ", not " + NEW) });
    const paid = (cost_usd: number) => costLines([{ ...row(NEW, "a", "candidate"), cost_usd }], "opus");
    expect([paid(0.5), paid(0.65)]).toEqual([["COST candidate: $0.50 a session over 1, planned $0.48"], [expect.stringContaining("WARNING: over 1.25 times the plan")]]);
  });
  test("each series' results pass its own eval plan, whose digests its post pins", () => {
    expect([evalPlanOf(["opus", "neon"], 1), evalPlanOf(["opus", "neon"], 2), evalPlanOf(["opus"], 2), evalPlanOf(["opus", "sol"], 2)]).toEqual([CHANGE11 + "/eval-plan.md", CHANGE12 + "/eval-plan.md", CHANGE12 + "/eval-plan-opus.md", null]);
    const digests = frontMatterDigests(readFileSync(join(REPO, CHANGE12, "README.md"), "utf8"));
    for (const [models, series] of [[["opus", "neon"], 1], [["opus", "neon"], 2], [["opus"], 2]] as [ModelKey[], number][]) {
      const file = join(REPO, evalPlanOf(models, series)!), plan = readFileSync(file, "utf8"), md = resultsMarkdown(rowsFor(series, ["a", "b"], models), ["a", "b"], "t", models, { series });
      const listed = plan.slice(plan.indexOf("## Arms"), plan.indexOf("## Comparison")).match(/^- `[^`]+`/gm)!.map((x) => x.slice(3, -1));
      expect(md.split("\n").filter((l) => l.startsWith("| `")).map((l) => l.split("`")[1])).toEqual(listed);
      if (series === 2) expect(digests.get(file.split("/").pop()!)).toBe(sha256(plan));
    }
  });
  test("resolve refuses a roster series 2 has no eval plan for, before it clones or spends", () => {
    const dir = scratch();
    const r = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", join(dir, "w")], { encoding: "utf8", env: { ...process.env, SOL_ENABLED: "true" } }); // pregate-literal: SOL_ENABLED=true env override test
    expect([r.status, r.stderr]).toEqual([2, expect.stringContaining("series 2 has no eval plan for opus and sol")]);
    expect(existsSync(join(dir, "w"))).toBe(false);
  });
  test("the public record carries its series, and a series 2 release says it can't be compared", () => {
    const o = { week: "2026-W52", candidate: "c", stable: { tag: "v1", sha: "s" }, window: { start: "2026-12-25T22:00:00Z", end: "2026-12-26T05:00:00Z" }, results_check: "pass", results: "r", run: "u" };
    const now = weekRecord(null, o), then = weekRecord(null, { ...o, week: "2026-W50", series: 1 });
    expect([now.series, Object.keys(now.model_verdicts), then.series, Object.keys(then.model_verdicts)]).toEqual([2, [NEW], 1, [OLD]]);
    const notes = (rec: typeof now) => { const p = publishArgs({ tag: "weekly-x", week: rec.week, verdict: rec.verdict }, rec, "/o", () => ({ status: 0, stdout: "[]", stderr: "" })); return "args" in p ? p.args[p.args.indexOf("--notes") + 1]! : ""; };
    expect(notes(now)).toContain("Claude Opus 5.6 in Claude Code");
    expect(notes(now)).toContain("can't be compared with earlier weeks");
    expect(notes(then)).toContain("Claude Opus 5.5 in Claude Code");
    expect(notes(then)).not.toContain("compared");
  });
});

describe("a model that didn't run", () => {
  test("a week whose Neon part never started still gives Opus its verdict, and marks Neon INCOMPLETE", () => {
    const o = { week: "2026-W52", candidate: "c", stable: { tag: "v1", sha: "s" }, window: { start: "2026-12-25T22:00:00Z", end: "2026-12-26T05:00:00Z" }, results_check: "pass", results: "r", run: "u" };
    const run = taskLists().run, r = (m: ModelKey, rows: WeeklyRow[]) => { const x = reading({ rows, run, dropped: [], seed: 1, model: m, incomplete: rows.length ? [] : ["no session ran"], flags: [], stoppedAt: null }); return { model: m, r: x }; };
    const rec = weekRecord([r("opus", rowsFor(2, run)), r("neon", [])], o), alone = weekRecord([r("opus", rowsFor(2, run))], o);
    expect(rec.model_verdicts[MODELS.neon.id]!.verdict).toBe("INCOMPLETE");
    expect([rec.verdict, rec.model_verdicts[NEW]!.verdict]).toEqual([alone.verdict, alone.model_verdicts[NEW]!.verdict]);
    expect(rec.verdict).not.toBe("INCOMPLETE");
  });
});

describe("publishing", () => {
  const p = { tag: "weekly-2026-w52", week: "2026-W52", verdict: "GAIN" };
  test("a publish.json that isn't the record's, or a record in the wrong series, is never released", async () => {
    expect([publishMismatch(p, { week: "2026-W52", verdict: "GAIN", series: 2 }), publishMismatch({ ...p, tag: p.tag + "-r1" }, { week: "2026-W52", verdict: "GAIN", series: 2 })]).toEqual([null, null]);
    expect(publishMismatch(p, { week: "2026-W50", verdict: "INCOMPLETE" })).toContain("run weekly report again");
    expect(publishMismatch({ ...p, tag: "weekly-2026-w51", week: "2026-W51" }, { week: "2026-W51", verdict: "GAIN", series: 2 })).toBe("2026-W51 is a series 1 week, but its record says series 2");
    const out = scratch();
    writeFileSync(join(out, "publish.json"), JSON.stringify(p)); writeFileSync(join(out, "weekly.json"), JSON.stringify({ week: "2026-W50", verdict: "INCOMPLETE" }));
    expect(await quietly(["publish", out, "--dry-run"])).toEqual({ code: 2, err: expect.stringContaining("run weekly report again") });
  });
  test("a report that stops halfway leaves no older publish.json behind", async () => {
    const dir = scratch(), out = join(dir, "out");
    mkdirSync(out); writeFileSync(join(out, "publish.json"), JSON.stringify(p)); writeFileSync(join(dir, "week.json"), JSON.stringify(week("2026-12-25", { series: 2 })));
    expect((await quietly(["report", join(dir, "missing.jsonl"), dir, "--out", out])).code).not.toBe(0);
    expect(existsSync(join(out, "publish.json"))).toBe(false);
  });
  test("2026-W52's record says it is the bridge week, and no series 2 record says Sol is waiting for its pilot", () => {
    const o = { week: "2026-W52", candidate: "c", stable: { tag: "v1", sha: "s" }, window: { start: "2026-12-25T22:00:00Z", end: "2026-12-26T05:00:00Z" }, results_check: "pass", results: "r", run: "u" };
    expect(weekRecord(null, o).flags).toEqual(["bridge week: the first on series 2's models and Claude Code"]);
    expect([weekRecord(null, { ...o, week: "2026-W53" }).flags, weekRecord(null, { ...o, week: "2026-W50", series: 1 }).flags]).toEqual([[], [SOL_LINE]]);
  });
});

describe("the checks pre-run change 12 didn't do", () => {
  const STAGE0 = { code: "EVAL_STAGE0_UNPROVEN", message: "## Stage 0: missing: a counted run paid $500 or more first runs a Stage-0 smoke check" };
  const NOISE = { code: "EVAL_AA_FAILED", message: "## Stage 0: aa-noise: missing A/A noise-floor receipt" };
  const ECHO = { code: "EVAL_REPORT_NO_GSTACK_ROW", message: "the preregistration does not pass prereg --check" };
  const PREREG = { ok: false, present: ["Bars"], missing: [], empty: [], no_gstack: { ok: true, problems: [] }, diagnostics: null, loop: { errors: [STAGE0] }, gate_integrity: { ok: false, errors: [NOISE] } };
  const only = (issues: unknown[], prereg: unknown = PREREG) => refusedOnlyForNotDone(JSON.stringify({ issues }), JSON.stringify(prereg));
  test("a missing smoke run and noise comparison only warn; a failed one, or any other failure, still counts", () => {
    expect([only([STAGE0, NOISE, ECHO]), only([NOISE, ECHO])]).toEqual([true, true]);
    for (const extra of [
      { code: "EVAL_SELFTEST_FAILED", message: "## Stage 0: selftest: missing keyless grader selftest receipt" },
      { code: "EVAL_REPORT_NO_GSTACK_ROW", message: "no filled row for x#no-gstack in the table that holds the other arms" },
      { code: "PREREG_INCOMPLETE", message: "## Bars: missing" },
      { code: "EVAL_AA_FAILED", message: "## Stage 0: aa-noise: x.json has status fail (must be pass with ok: true)" },
      { code: "EVAL_AA_FAILED", message: "## Stage 0: aa-noise: missing noise.json has status fail (must be pass with ok: true)" },
      { code: "EVAL_STAGE0_UNPROVEN", message: "## Stage 0: baseline: below 75%" },
    ]) expect(only([STAGE0, NOISE, ECHO, extra])).toBe(false);
    expect(only([ECHO])).toBe(false);
    for (const bad of [{ ...PREREG, no_gstack: { ok: false, problems: ["x"] } }, { ...PREREG, diagnostics: { errors: ["x"] } }, { ...PREREG, missing: ["Bars"] }, { ...PREREG, a_new_check: { ok: false } }, { ...PREREG, a_new_check: { pass: false, problems: ["leak"] } }]) expect(only([STAGE0, NOISE, ECHO], bad)).toBe(false);
    expect([refusedOnlyForNotDone("", ""), refusedOnlyForNotDone("{}", "{}"), refusedOnlyForNotDone("null", "null")]).toEqual([false, false, false]);
  });
  test("resultsCheck passes series 2 with the warning named, and never excuses series 1 or another failure", () => {
    const work = scratch(), clone = join(work, "gstack-clone/bin");
    mkdirSync(clone, { recursive: true }); writeFileSync(join(work, "results.md"), "x\n");
    const tool = (issues: unknown[]) => writeFileSync(join(clone, "gstack-eval-plan"), "if (process.argv.includes('--json')) console.log(process.argv[2] === 'prereg' ? " + JSON.stringify(JSON.stringify(PREREG)) + " : " + JSON.stringify(JSON.stringify({ issues })) + "); else console.log('RESULTS: incomplete'); process.exit(1);\n");
    tool([STAGE0, NOISE, ECHO]);
    expect(resultsCheck(work, work, ["opus", "neon"])).toBe("pass, with a warning: not done: " + NOT_DONE.join("; "));
    expect(readFileSync(join(work, "results-check.txt"), "utf8")).toContain(NOT_DONE[0]!);
    expect(resultsCheck(work, work, ["opus", "neon"], "results.md", 1)).toStartWith("fail: RESULTS: incomplete");
    tool([STAGE0, NOISE, ECHO, { code: "PREREG_INCOMPLETE", message: "## Bars: missing" }]);
    expect(resultsCheck(work, work, ["opus"])).toStartWith("fail: RESULTS: incomplete");
  });
  test("the plan, the record and the release notes all say so", () => {
    for (const f of ["eval-plan.md", "eval-plan-opus.md"]) expect(readFileSync(join(REPO, CHANGE12, f), "utf8")).toMatch(/weren't done[\s\S]*no smoke run with a no-gstack baseline[\s\S]*no comparison of stable with itself/);
    const o = { week: "2026-W52", candidate: "c", stable: { tag: "v1", sha: "s" }, window: { start: "2026-12-25T22:00:00Z", end: "2026-12-26T05:00:00Z" }, results_check: "pass", results: "r", run: "u" };
    const rec = weekRecord(null, o), p = publishArgs({ tag: "weekly-x", week: rec.week, verdict: rec.verdict }, rec, "/o", () => ({ status: 0, stdout: "[]", stderr: "" }));
    expect([rec.not_done, weekRecord(null, { ...o, series: 1 }).not_done]).toEqual([NOT_DONE, undefined]);
    for (const x of NOT_DONE) expect("args" in p ? p.args[p.args.indexOf("--notes") + 1] : "").toContain(x);
  });
  test("the grader pays the right answer and refuses every wrong one, as its receipt says", () => {
    const receipt = JSON.parse(readFileSync(join(REPO, CHANGE12, "grader-selftest.json"), "utf8"));
    expect([receipt.status, receipt.keyless]).toEqual(["pass", true]);
    const controls = new Map<string, string>(receipt.controls.map((c: { fixture: string; kind: string }) => [c.fixture, c.kind]));
    const patches = join(REPO, "lanes/weekly-stable/grader-controls");
    expect([...controls.keys()].sort()).toEqual(readdirSync(patches).map((f) => "lanes/weekly-stable/grader-controls/" + f).sort());
    expect([...controls.values()].filter((k) => k === "pass").length).toBe(1);
    for (const [f, kind] of controls) expect([f, gradeAnswer(join(REPO, f)).reward]).toEqual([f, kind === "pass" ? 1 : 0]);
  }, 60_000);
});

describe("the running page", () => {
  const HEAD = "| Week | Stable | Candidate | Verdict | Passes | Flags |\n|---|---|---|---|---|---|\n";
  const line = (w: string) => "| " + w + " | v1 s | c | NO_CHANGE | x | 0 flags |";
  const old = "# Weekly\n\nIntro.\n\n## Series 1\n\n<!-- weekly series 1 -->\n\n" + HEAD + line("2026-W50") + "\n\nNotes.\n";
  const tables = (page: string) => page.split(/<!-- weekly series /).slice(1).map((s) => [Number(s[0]), [...s.matchAll(/^\| (\d{4}-W\d{2}) \|/gm)].map((m) => m[1])]);
  test("a new week gets its own series' table and an old week stays in the old one", () => {
    const one = addPageRow(old, line("2026-W52"), { week: "2026-W52", series: 2 }), two = addPageRow(one, line("2026-W53"), { week: "2026-W53", series: 2 });
    expect(tables(two)).toEqual([[2, ["2026-W52", "2026-W53"]], [1, ["2026-W50"]]]);
    expect(two.endsWith("Notes.\n")).toBe(true);
    expect(tables(addPageRow(two, line("2026-W51"), { week: "2026-W51" }))).toEqual([[2, ["2026-W52", "2026-W53"]], [1, ["2026-W50", "2026-W51"]]]);
  });
  test("a row in the wrong series, a mixed table, a repeat and an unmarked page are refused", () => {
    const mixed = old.replace(line("2026-W50"), line("2026-W50") + "\n" + line("2026-W52"));
    expect(() => addPageRow(old, line("2026-W50"), { week: "2026-W50", series: 2 })).toThrow(/is a series 1 week/);
    expect(() => addPageRow(mixed, line("2026-W51"), { week: "2026-W51" })).toThrow(/two series never share a table/);
    expect(() => addPageRow(old, line("2026-W50"), { week: "2026-W50" })).toThrow(/on the page already/);
    expect(() => addPageRow(old, line("2026-W52"), { week: "2026-W53", series: 2 })).toThrow(/not 2026-W53/);
    expect(() => addPageRow("# x\n\n" + HEAD + line("2026-W50") + "\n", line("2026-W51"), { week: "2026-W51" })).toThrow(/no <!-- weekly series 1 --> marker/);
  });
  test("the heading names the record's models, and neither a repeated row nor an unmarked history is taken", () => {
    const rec = { week: "2026-W52", series: 2, model_verdicts: { [NEW]: {} } }, one = addPageRow(old, line("2026-W52"), rec);
    expect(one).toContain("Claude Opus 5.6 in Claude Code. Never compare");
    expect(() => addPageRow(one, line("2026-W52"), { ...rec, supersedes: "weekly-2026-w52" })).toThrow(/this row is on the page already/);
    expect(() => addPageRow(old.replace("<!-- weekly series 1 -->\n\n", ""), line("2026-W52"), rec)).toThrow(/weekly rows and no <!-- weekly series 1 --> marker/);
  });
  test("weekly page writes the row weekly report made", async () => {
    const dir = scratch(), page = join(dir, "page.md");
    writeFileSync(page, old); writeFileSync(join(dir, "weekly.json"), JSON.stringify({ week: "2026-W52", series: 2 })); writeFileSync(join(dir, "page-row.md"), line("2026-W52") + "\n");
    expect((await quietly(["page", dir, page])).code).toBe(0);
    expect(tables(readFileSync(page, "utf8"))).toEqual([[2, ["2026-W52"]], [1, ["2026-W50"]]]);
  });
});
