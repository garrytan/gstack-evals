// Copyright (c) 2026 Garry Tan. MIT License.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { capStopReason, main, paidGate, meterReading, partCapStops, planDroppedGate, publishArgs, recordLook, reportGate, reportRows, tableGate, withWeek, type GhRun, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import type { WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { MODELS, SERIES } from "../../lanes/weekly-stable/pins.ts";
import { approve, profileFor, taskLists } from "../../lanes/weekly-stable/plan.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const TARS = { candidate: "tar-c", stable: "tar-s", none: "tar-n" };
const week = (o: Partial<WeekFile> = {}): WeekFile => ({
  date: "2026-11-28", week_of: null, base: "ws-2026-11-28", seed: 1, start: "2026-11-28T06:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.0.0.0",
  series: SERIES, decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [], contamination: {}, smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null, ...o,
});
const row = (task: string, arm: "candidate" | "stable" | "none", tar: string | null = TARS[arm], cost = 0.48): WeeklyRow => ({ model: MODELS.opus.id, task, arm, trial: task + arm + Math.random(), outcome: "graded", pass: true, cost_usd: cost, tar_sha256: tar, opened_at: "1" } as unknown as WeeklyRow);

describe("a counted launch needs the week's checks first", () => {
  test("the smoke needs the arms check and the contamination search; a counted part also needs a smoke with no rig failure", () => {
    expect(paidGate(week(), "launch", "p1", "smoke")).toEqual([]);
    expect(paidGate(week(), "launch", "p2", "s390-2")).toEqual([]);
    expect(paidGate(week({ arms: null }), "launch", "p1", "smoke")[0]).toMatch(/arms check/);
    expect(paidGate(week({ contamination: null }), "launch", "p1", "smoke")[0]).toMatch(/contamination search/);
    expect(paidGate(week({ smoke: null }), "launch", "p1", "s390-1")[0]).toMatch(/smoke/);
    expect(paidGate(week({ smoke: { rig: ["t: wrong tar"], flag: null, detail: [] } }), "launch", "p3", "s390-3")[0]).toMatch(/smoke/);
  });
});

describe("launch reads the dropped list its plan was prepared from", () => {
  const run = taskLists().run, item = "ws-2026-11-28-2";
  const prepared = (w: WeekFile) => { const inputs: Record<string, string> = {}; profileFor(item, w).parts(item, () => "", inputs); return { item, parts: [{ name: "s390-2" }], inputs }; };
  test("a plan prepared before a contamination search changed week.json's dropped list is refused; one prepared after it passes", () => {
    const before = prepared(week()), after = prepared(week({ dropped: [run[1]!] })), work = mkdtempSync(join(tmpdir(), "weekly-stale-"));
    roots.push(work);
    expect(before.inputs["week:dropped"]).toBe("-");
    expect(planDroppedGate(before, week({ dropped: [run[1]!] }), work)).toEqual(["plan.json was prepared with dropped tasks -, and week.json now drops " + run[1] + "; no host has come up for this part, so delete what prepare made (" + join(work, "plan.json") + ", " + join(work, "s390-2") + ") and run weekly prepare " + work + " --item " + item + " again"]);
    expect(planDroppedGate(after, week({ dropped: [run[1]!] }), work)).toEqual([]);
    expect(planDroppedGate(before, week(), work)).toEqual([]);
    expect(planDroppedGate({}, week(), work)[0]).toMatch(/records no week:dropped.*; no host has come up for this part, so delete what prepare made \(.*plan\.json\) and run weekly prepare/);
    mkdirSync(join(work, "host"));
    expect(planDroppedGate(before, week({ dropped: [run[1]!] }), work)).toEqual(["plan.json was prepared with dropped tasks -, and week.json now drops " + run[1] + "; this part has had a host, so keep its plan.json and take it to the Captain"]);
  });
  test("following the refusal's advice re-prepares the part with week.json's dropped list; deleting plan.json alone does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-reprep-")), work = join(dir, "p2"), ledger = join(dir, item + ".jsonl"), fake = join(dir, "fake-prepare-run.ts");
    roots.push(dir);
    writeFileSync(fake, [
      'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
      'const [dir, job, , arms] = Bun.argv.slice(2);',
      'if (existsSync(dir)) { console.error(dir + " exists; use a fresh run directory"); process.exit(1); }',
      'const tasks = process.env.TASKS!.split(",");',
      'for (const t of tasks) { mkdirSync(dir + "/tasks/" + t, { recursive: true }); writeFileSync(dir + "/tasks/" + t + "/instruction.md", "fix it\\n"); }',
      'writeFileSync(dir + "/job.json", JSON.stringify({ job_name: job, tasks: tasks.map((t) => ({ path: "/run/tasks/" + t })), agents: arms.split(",").map((a) => ({ kwargs: { arm: a.split(":")[0] } })) }));',
    ].join("\n"));
    approve(ledger, item, 203, "test");
    const cli = (...a: string[]) => spawnSync(process.execPath, [join(import.meta.dir, "../../lanes/weekly-stable/cli.ts"), ...a], { encoding: "utf8", env: { PATH: process.env.PATH, LEDGER: ledger, ARMS: dir, L1_PREPARE_RUN: fake } });
    writeFileSync(join(dir, "week.json"), JSON.stringify(week()));
    expect(cli("prepare", work, "--item", item).status).toBe(0);
    writeFileSync(join(dir, "week.json"), JSON.stringify(week({ dropped: [run[1]!] })));
    const refused = cli("launch", work, "--part", "s390-2");
    expect(refused.status).toBe(2);
    const made = /delete what prepare made \((.*)\) and run weekly prepare/.exec(refused.stderr)![1]!.split(", ");
    expect(made).toEqual([join(work, "plan.json"), join(work, "s390-2")]);
    rmSync(made[0]!);
    const half = cli("prepare", work, "--item", item);
    expect([half.status, half.stderr]).toEqual([1, expect.stringContaining("exists; use a fresh run directory")]);
    rmSync(join(work, "plan.json"), { force: true });
    for (const p of made) rmSync(p, { recursive: true, force: true });
    const again = cli("prepare", work, "--item", item);
    expect([again.status, again.stderr]).toEqual([0, ""]);
    expect(JSON.parse(readFileSync(join(work, "plan.json"), "utf8")).inputs["week:dropped"]).toBe(run[1]);
    expect(planDroppedGate(JSON.parse(readFileSync(join(work, "plan.json"), "utf8")), week({ dropped: [run[1]!] }), work)).toEqual([]);
  });
  test("host-up, launch, relaunch and rerun refuse the stale plan before the launch guard or any host call", () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-race-")), work = join(dir, "p2");
    roots.push(dir);
    mkdirSync(work);
    writeFileSync(join(dir, "week.json"), JSON.stringify(week({ dropped: [run[1]!] })));
    writeFileSync(join(work, "plan.json"), JSON.stringify(prepared(week())));
    for (const cmd of ["host-up", "launch", "relaunch", "rerun"]) {
      const r = spawnSync(process.execPath, [join(import.meta.dir, "../../lanes/weekly-stable/cli.ts"), cmd, work, ...(cmd === "host-up" ? [] : ["--part", "s390-2"])], { encoding: "utf8", env: { PATH: process.env.PATH } });
      expect([r.status, r.stderr.trim()]).toEqual([2, "E_USAGE refused: plan.json was prepared with dropped tasks -, and week.json now drops " + run[1] + "; no host has come up for this part, so delete what prepare made (" + join(work, "plan.json") + ", " + join(work, "s390-2") + ") and run weekly prepare " + work + " --item " + item + " again"]);
    }
    rmSync(join(work, "plan.json"));
    const none = spawnSync(process.execPath, [join(import.meta.dir, "../../lanes/weekly-stable/cli.ts"), "launch", work, "--part", "s390-2"], { encoding: "utf8", env: { PATH: process.env.PATH } });
    expect([none.status, none.stderr.trim()]).toEqual([2, "E_USAGE " + work + " has no plan.json; run weekly prepare first"]);
  });
});

describe("the meter reading", () => {
  const dir = mkdtempSync(join(tmpdir(), "weekly-meter-")), f = join(dir, "meter.json"), now = Date.parse("2026-11-28T08:00:00Z");
  roots.push(dir);
  test("a reading taken in the last hour passes; an older, future or missing as_of is refused", () => {
    writeFileSync(f, JSON.stringify({ as_of: "2026-11-28T07:30:00Z", usd: 12.5 }));
    expect(meterReading(f, now)).toBe(12.5);
    writeFileSync(f, JSON.stringify({ as_of: "2026-11-28T06:30:00Z", usd: 12.5 }));
    expect(() => meterReading(f, now)).toThrow(/older than 60 minutes/);
    writeFileSync(f, JSON.stringify({ as_of: "2026-11-28T09:00:00Z", usd: 12.5 }));
    expect(() => meterReading(f, now)).toThrow(/future/);
    writeFileSync(f, JSON.stringify({ usd: 12.5 }));
    expect(() => meterReading(f, now)).toThrow(/as_of/);
  });
});

describe("the report reads only this week's sessions", () => {
  const run = taskLists().run, pilot = taskLists().pilot;
  test("a graded row from another tar, a missing contamination search or arms check is refused", () => {
    const rows = [row(run[0]!, "candidate"), row(run[0]!, "stable"), row(run[0]!, "none")];
    expect(reportGate(week(), rows, undefined)).toEqual([]);
    expect(reportGate(week(), [...rows, row(run[1]!, "candidate", "tar-last-week")], undefined)[0]).toMatch(/1 graded session.*not this week's/);
    expect(reportGate(week({ contamination: null }), rows, undefined)[0]).toMatch(/contamination search/);
    expect(reportGate(week({ arms: null }), rows, undefined)[0]).toMatch(/arms check/);
  });
  test("--stopped must match the recorded look, and a recorded STOP needs --stopped", () => {
    const rows = [row(run[0]!, "candidate")];
    const stopped = week({ look: { stop: "HOLD", at: "2026-11-29T00:00:00Z", rows: "look-rows.jsonl", rows_sha256: "a".repeat(64) } });
    expect(reportGate(stopped, rows, "HOLD")).toEqual([]);
    expect(reportGate(stopped, rows, undefined)[0]).toMatch(/look stopped for HOLD/);
    expect(reportGate(stopped, rows, "GAIN")[0]).toMatch(/look stopped for HOLD/);
    expect(reportGate(week(), rows, "HOLD")[0]).toMatch(/no look recorded a stop/);
    expect(reportGate(week({ look: { stop: "HOLD", at: "2026-11-29T00:00:00Z" } }), rows, "HOLD")[0]).toMatch(/no frozen rows/);
  });
  test("the counted rows and results.md leave out the smoke's sessions and dropped tasks", () => {
    const rows = [row(run[0]!, "candidate"), row(run[1]!, "candidate"), row(pilot[0]!, "candidate")];
    const r = reportRows(week({ dropped: [run[1]!] }), rows, undefined);
    expect([r.kept.length, r.rows.map((x) => x.task)]).toEqual([129, [run[0]]]);
    expect(reportRows(week(), rows, "HOLD").kept.length).toBe(65);
  });
});

describe("the look runs once and is recorded", () => {
  test("a ready look is written to week.json; a second is refused; a look that is not ready records nothing", () => {
    const w = week();
    const snap = (c: string) => ({ rows: "look-rows.jsonl", rows_sha256: c.repeat(64) });
    expect(recordLook(w, { ready: false, stop: null }, "2026-11-29T00:00:00Z", snap("a"))).toBe(false);
    expect(w.look).toBeNull();
    expect(recordLook(w, { ready: true, stop: "GAIN" }, "2026-11-29T00:00:00Z", snap("a"))).toBe(true);
    expect(w.look).toEqual({ stop: "GAIN", at: "2026-11-29T00:00:00Z", ...snap("a") });
    expect(() => recordLook(w, { ready: true, stop: null }, "2026-11-29T01:00:00Z", snap("b"))).toThrow(/look already ran/);
    const continued = week();
    expect(recordLook(continued, { ready: true, stop: null }, "2026-11-29T01:00:00Z", snap("b"))).toBe(true);
    expect(continued.look).toEqual({ stop: null, at: "2026-11-29T01:00:00Z", ...snap("b") });
  });
  test("a look on a table with another week's tar is refused and records nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-look-"));
    roots.push(dir);
    const first = taskLists().run.slice(0, 65), rows = first.flatMap((t) => [row(t, "candidate"), row(t, "stable")]);
    rows[0] = row(first[0]!, "candidate", "tar-last-week");
    writeFileSync(join(dir, "week.json"), JSON.stringify(week()));
    writeFileSync(join(dir, "rows.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(tableGate(week(), rows)[0]).toMatch(/1 graded session.*not this week's/);
    expect(await main(["look", join(dir, "rows.jsonl"), dir])).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "week.json"), "utf8")).look).toBeNull();
  });
});

describe("report cap stops", () => {
  test("cap stops are read from each part's result files beside week.json", () => {
    const w = mkdtempSync(join(tmpdir(), "weekly-cap-"));
    roots.push(w);
    mkdirSync(join(w, "p2"), { recursive: true });
    writeFileSync(join(w, "p2", "s390-2.result.json"), JSON.stringify({ cap_stop: ["the proxy latched a cap stop"], loss: [] }));
    mkdirSync(join(w, "p1"), { recursive: true });
    writeFileSync(join(w, "p1", "smoke.result.json"), JSON.stringify({ cap_stop: [], loss: [] }));
    expect(partCapStops(w)).toEqual(["p2/s390-2: the proxy latched a cap stop"]);
  });
  test("the public INCOMPLETE reason counts cap stops and names no part, trial or task", () => {
    const caps = ["p2/s390-2: trial weekly-task-a1b2 latched a cap stop on task-x", "p3/s390-3: the proxy latched a cap stop"];
    expect(capStopReason([])).toEqual([]);
    const [reason] = capStopReason(caps);
    expect(reason).toBe("a part ended at a cap stop (2 cap-stop lines across parts; detail in the private report)");
    for (const bit of ["p2", "p3", "s390", "trial", "task", "proxy"]) expect(reason).not.toContain(bit);
  });
  test.each([
    { name: "a full report is INCOMPLETE on a part cap stop, with details only in report.txt", stopped: false, partStop: true, rowStop: false, verdict: "INCOMPLETE" },
    { name: "a STOP for HOLD stands after a later part cap stop", stopped: true, partStop: true, rowStop: false, verdict: "HOLD" },
    { name: "a cap-stop row inside the look still makes a stopped report INCOMPLETE", stopped: true, partStop: false, rowStop: true, verdict: "INCOMPLETE" },
  ])("$name", async ({ stopped, partStop, rowStop, verdict }) => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-report-")), out = join(dir, "out"), table = join(dir, "table.jsonl");
    roots.push(dir);
    mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
    writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
    const run = taskLists().run, rows = run.slice(0, stopped ? 65 : run.length).flatMap((t) => [
      ...Array.from({ length: 3 }, () => ({ ...row(t, "candidate"), pass: false })),
      ...Array.from({ length: 3 }, () => row(t, "stable")),
      row(t, "none"),
    ]);
    if (rowStop) rows[0] = { ...rows[0]!, outcome: "cap_stop", pass: false };
    const detail = "trial test-only-id reached a cap stop";
    if (partStop) {
      for (const k of [1, 2]) {
        mkdirSync(join(dir, "p" + k), { recursive: true });
        writeFileSync(join(dir, "p" + k, "plan.json"), JSON.stringify({ item: "ws-2026-11-28-" + k, parts: [{ name: "s390-" + k }] }));
        writeFileSync(join(dir, "p" + k, "s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
      }
      mkdirSync(join(dir, "p3"), { recursive: true });
      writeFileSync(join(dir, "p3", "plan.json"), JSON.stringify({ item: "ws-2026-11-28-3", parts: [{ name: "s390-3" }] }));
      writeFileSync(join(dir, "p3", "s390-3.result.json"), JSON.stringify({ cap_stop: [detail] }));
    }
    const body = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    if (stopped) writeFileSync(join(dir, "look-rows.jsonl"), body);
    writeFileSync(join(dir, "week.json"), JSON.stringify(week({ look: { stop: stopped ? "HOLD" : null, at: "2026-11-28T08:00:00Z", rows: "look-rows.jsonl", rows_sha256: createHash("sha256").update(stopped ? body : "").digest("hex") } })));
    writeFileSync(table, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(await main(["report", table, dir, "--out", out, ...(stopped ? ["--stopped", "HOLD"] : [])])).toBe(0);
    const record = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect(record.verdict).toBe(verdict);
    if (!stopped) {
      expect(record.incomplete_reason).toBe("a part ended at a cap stop (1 cap-stop line across parts; detail in the private report)");
      expect(readFileSync(join(out, "report.txt"), "utf8")).toContain("  cap stop: p3/s390-3: " + detail);
    } else if (rowStop) {
      expect(record.incomplete_reason).toBe("a ledger item hit a cap stop");
    } else {
      expect(record.incomplete_reason).toBeNull();
    }
  });
});

test.each(["cap_stop", "graded"] as const)("a late %s rerun on a look task is not read by a stopped report", async (outcome) => {
  const dir = mkdtempSync(join(tmpdir(), "weekly-look-report-")), out = join(dir, "out"), table = join(dir, "table.jsonl");
  roots.push(dir);
  mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
  writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
  const run = taskLists().run, rows = run.slice(0, 65).flatMap((t) => [
    ...Array.from({ length: 3 }, () => ({ ...row(t, "candidate"), pass: false })),
    ...Array.from({ length: 3 }, () => row(t, "stable")),
    row(t, "none"),
  ]);
  const weekPath = join(dir, "week.json");
  writeFileSync(weekPath, JSON.stringify(week()));
  writeFileSync(table, [...rows, row(run[65]!, "candidate")].map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect(await main(["look", table, dir])).toBe(0);
  const recorded = JSON.parse(readFileSync(weekPath, "utf8")).look;
  const late = { ...row(run[0]!, "candidate"), trial: "late-rerun", outcome, pass: outcome === "graded" };
  writeFileSync(table, [...rows, late].map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect(await main(["report", table, dir, "--out", out, "--stopped", "HOLD"])).toBe(0);
  expect(JSON.parse(readFileSync(join(out, "weekly.json"), "utf8")).verdict).toBe("HOLD");
  expect(readFileSync(join(out, "results.md"), "utf8")).toMatch(/#candidate` \| 195 of 195 \| 0 of 195 \|/);
  expect(readFileSync(join(dir, recorded.rows), "utf8")).toBe(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
});

describe("publish", () => {
  const ok = { tag: "weekly-2026-w48", week: "2026-W48", verdict: "NO_CHANGE" }, rec = { candidate: { sha: "c".repeat(40) }, stable: { tag: "v1.0.0.0" } };
  const list = (stdout: string, status = 0): GhRun => () => ({ status, stdout, stderr: status ? "HTTP 502" : "" });
  test("a failed or unreadable release list is refused, never read as empty", () => {
    expect(publishArgs(ok, rec, "/o", list("", 1))).toMatchObject({ error: expect.stringMatching(/release list failed/) });
    expect(publishArgs(ok, rec, "/o", list("not json"))).toMatchObject({ error: expect.stringMatching(/did not return JSON/) });
    const a = publishArgs(ok, rec, "/o", list(JSON.stringify([{ tagName: "weekly-2026-w49" }])));
    expect("args" in a && a.args.includes("--latest=false")).toBe(true);
  });
});

describe("a STOP at the look publishes from its frozen rows alone", () => {
  const stoppedWeek = () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-stop-live-")), out = join(dir, "out");
    roots.push(dir);
    mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
    writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
    const body = taskLists().run.slice(0, 65).flatMap((t) => [...Array.from({ length: 3 }, () => ({ ...row(t, "candidate"), pass: false })), ...Array.from({ length: 3 }, () => row(t, "stable")), row(t, "none")]).map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "look-rows.jsonl"), body);
    writeFileSync(join(dir, "week.json"), JSON.stringify(week({ look: { stop: "HOLD", at: "2026-11-28T08:00:00Z", rows: "look-rows.jsonl", rows_sha256: createHash("sha256").update(body).digest("hex") } })));
    return { dir, out };
  };
  test.each([
    { name: "a live table that is missing", live: null },
    { name: "a live table holding one trial twice", live: [{ trial: "dup", task: "x" }, { trial: "dup", task: "x" }] },
    { name: "a live table that is not JSON", live: "{\"cut off" },
  ])("an Opus HOLD publishes past $name", async ({ live }) => {
    const { dir, out } = stoppedWeek(), table = join(dir, "table.jsonl");
    if (live !== null) writeFileSync(table, typeof live === "string" ? live + "\n" : live.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(await main(["report", table, dir, "--out", out, "--stopped", "HOLD"])).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "weekly.json"), "utf8")).verdict).toBe("HOLD");
    expect(readFileSync(join(out, "report.txt"), "utf8")).toContain("rows: the look's frozen look-rows.jsonl, not " + table);
  });
  test("a report with no STOP still reads the live table and refuses a broken one", async () => {
    const { dir, out } = stoppedWeek();
    writeFileSync(join(dir, "week.json"), JSON.stringify(week()));
    expect(await main(["report", join(dir, "missing.jsonl"), dir, "--out", out])).not.toBe(0);
  });
});

describe("week.json is written whole", () => {
  test("each write puts a new file in place by rename, so the old one is never cut short", () => {
    const work = mkdtempSync(join(tmpdir(), "weekly-atomic-")), f = join(work, "week.json");
    roots.push(work);
    writeFileSync(f, JSON.stringify(week()));
    const before = statSync(f).ino;
    withWeek(work, (w) => { w.dropped = ["a"]; });
    expect(statSync(f).ino).not.toBe(before);
    expect(JSON.parse(readFileSync(f, "utf8")).dropped).toEqual(["a"]);
    expect(readdirSync(work)).toEqual(["week.json"]);
  });
  test("a write that fails leaves the old week.json byte for byte", () => {
    const work = mkdtempSync(join(tmpdir(), "weekly-atomic-")), f = join(work, "week.json");
    roots.push(work);
    writeFileSync(f, JSON.stringify(week()));
    const bytes = readFileSync(f, "utf8");
    mkdirSync(f + "." + process.pid + ".tmp");
    expect(() => withWeek(work, (w) => { w.dropped = ["b"]; })).toThrow();
    expect(readFileSync(f, "utf8")).toBe(bytes);
    expect(readdirSync(work).sort()).toEqual(["week.json", "week.json." + process.pid + ".tmp"]);
  });
});

describe("the contamination gates read the search's outcome", () => {
  test("every model's paid commands and table need the search to have read the gstack trees of every model the week runs", () => {
    const solWeek = (searched?: string[]) => week({ models: ["opus", "sol"], contamination_searched: searched, sol: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null } });
    expect(paidGate(solWeek(), "launch", "p2", "s390-2", "opus")).toEqual(["the contamination search never read cx-candidate and cx-stable; run weekly contamination --model sol"]);
    expect(paidGate(solWeek(), "launch", "s2", "sol-s390-2", "sol")).toEqual(["the contamination search never read cx-candidate and cx-stable; run weekly contamination --model sol"]);
    expect(paidGate({ ...solWeek(), models: ["opus"] }, "launch", "p2", "s390-2", "opus")).toEqual([]);
    expect(paidGate(solWeek(["candidate", "stable", "cx-candidate"]), "launch", "s2", "sol-s390-2", "sol")).toEqual(["the contamination search never read cx-stable; run weekly contamination --model sol"]);
    expect(paidGate(solWeek(["candidate", "stable", "cx-candidate", "cx-stable"]), "launch", "s2", "sol-s390-2", "sol")).toEqual([]);
    expect(paidGate(solWeek(["cx-candidate", "cx-stable"]), "launch", "p2", "s390-2", "opus")).toEqual(["the contamination search never read candidate and stable; run weekly contamination"]);
    expect(paidGate(solWeek(["candidate", "stable"]), "launch", "p2", "s390-2", "opus")).toEqual(["the contamination search never read cx-candidate and cx-stable; run weekly contamination --model sol"]);
    expect(paidGate({ ...solWeek(["candidate", "stable"]), setup_failed: ["cx-stable"] }, "launch", "s2", "sol-s390-2", "sol")).toEqual(["the contamination search never read cx-candidate; run weekly contamination --model sol"]);
    expect(paidGate({ ...solWeek(["candidate", "stable"]), setup_failed: ["cx-candidate", "cx-stable"] }, "launch", "p2", "s390-2", "opus")).toEqual([]);
    const sol = { wing: "sol", model: MODELS.sol.id, label: "cx-candidate", arm: "candidate", outcome: "graded", tar_sha256: TARS.candidate } as WeeklyRow;
    expect(tableGate(solWeek(["candidate", "stable"]), [sol])).toEqual(["the contamination search never read cx-candidate and cx-stable; run weekly contamination --model sol"]);
  });
  test("a Sol build that failed before ./setup is final: Sol's paid commands refuse, no gate waits for Sol's trees, and Opus's search, paid commands and table go on", async () => {
    const failed = week({ models: ["opus", "sol"], build_failed: ["cx-candidate"], contamination_searched: ["candidate", "stable"], sol: { smoke: null, arms: null, look: null } });
    expect(paidGate(failed, "launch", "p2", "s390-2", "opus")).toEqual([]);
    expect(tableGate(failed, [row(taskLists().run[0]!, "candidate")])).toEqual([]);
    const cached = { ...failed, sol: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true as const, tars: TARS }, look: null } };
    for (const cmd of ["prepare", "host-up", "launch", "relaunch", "rerun"]) for (const w of [failed, cached]) expect(paidGate(w, cmd, "s2", "sol-s390-2", "sol")).toEqual(["Sol's arm build failed before ./setup for cx-candidate (BUILD_FAILED), a final state for the week, so Sol runs nothing paid"]);
    expect(paidGate(cached, "launch", "p2", "s390-2", "opus")).toEqual([]);
    const work = mkdtempSync(join(tmpdir(), "weekly-contam-sol-")), arms = join(work, "arms"), f = join(work, "week.json"), was = process.env.WEEKLY_ARMS_DIR;
    roots.push(work);
    for (const l of ["candidate", "stable"]) mkdirSync(join(arms, "trees", l), { recursive: true });
    writeFileSync(f, JSON.stringify({ ...failed, contamination: null, contamination_searched: undefined }));
    process.env.WEEKLY_ARMS_DIR = arms;
    try {
      expect(await main(["contamination", work])).toBe(0);
      const w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.contamination, w.contamination_searched, w.build_failed]).toEqual([{}, ["candidate", "stable"], ["cx-candidate"]]);
      expect(paidGate(w, "launch", "p2", "s390-2", "opus")).toEqual([]);
    } finally { if (was === undefined) delete process.env.WEEKLY_ARMS_DIR; else process.env.WEEKLY_ARMS_DIR = was; }
  });
  test("a search that dropped more than 13 tasks makes the week INCOMPLETE, so nothing paid runs", () => {
    const run = taskLists().run;
    expect(paidGate(week({ dropped: run.slice(0, 13) }), "launch", "p2", "s390-2")).toEqual([]);
    expect(paidGate(week({ dropped: run.slice(0, 14) }), "prepare", "p1")).toEqual(["the contamination search dropped 14 tasks, more than 13, so the week is INCOMPLETE and runs nothing paid"]);
  });
  test("each search clears its trees' old hits, and a search for a model the week does not run leaves week.json alone", async () => {
    const work = mkdtempSync(join(tmpdir(), "weekly-contam-")), arms = join(work, "arms"), run = taskLists().run, f = join(work, "week.json"), was = process.env.WEEKLY_ARMS_DIR;
    roots.push(work);
    for (const l of ["candidate", "stable", "cx-candidate", "cx-stable"]) mkdirSync(join(arms, "trees", l), { recursive: true });
    writeFileSync(join(arms, "trees", "candidate", "notes.txt"), "see " + run[1] + "\n");
    writeFileSync(join(arms, "trees", "cx-candidate", "notes.txt"), "see " + run[2] + "\n");
    writeFileSync(f, JSON.stringify(week({ contamination: null })));
    process.env.WEEKLY_ARMS_DIR = arms;
    try {
      expect(await main(["contamination", work])).toBe(0);
      let w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.dropped, Object.keys(w.contamination), w.contamination_searched]).toEqual([[run[1]], [run[1]], ["candidate", "stable"]]);
      const opusOnly = readFileSync(f, "utf8");
      expect(await main(["contamination", work, "--model", "sol"])).toBe(0);
      expect(readFileSync(f, "utf8")).toBe(opusOnly);
      rmSync(join(arms, "trees", "candidate", "notes.txt"));
      expect(await main(["contamination", work])).toBe(0);
      w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.dropped, w.contamination]).toEqual([[], {}]);
      writeFileSync(join(arms, "trees", "candidate", "notes.txt"), "see " + run[1] + "\n");
      writeFileSync(f, JSON.stringify(week({ contamination: null, models: ["opus", "sol"] })));
      expect(await main(["contamination", work, "--model", "opus"])).toBe(0);
      expect(await main(["contamination", work, "--model", "sol"])).toBe(0);
      w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.dropped, w.contamination_searched]).toEqual([[run[1], run[2]], ["candidate", "stable", "cx-candidate", "cx-stable"]]);
      writeFileSync(f, JSON.stringify(week({ contamination: null, models: ["opus", "sol"] })));
      expect(await main(["contamination", work, "--model", "sol"])).toBe(0);
      w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.dropped, w.contamination_searched]).toEqual([[run[2]], ["cx-candidate", "cx-stable"]]);
      expect(paidGate(w, "launch", "p2", "s390-2", "opus")).toEqual(["the contamination search never read candidate and stable; run weekly contamination"]);
      expect(await main(["contamination", work, "--model", "opus"])).toBe(0);
      rmSync(join(arms, "trees", "cx-candidate", "notes.txt"));
      expect(await main(["contamination", work, "--model", "sol"])).toBe(0);
      w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.dropped, Object.keys(w.contamination)]).toEqual([[run[1]], [run[1]]]);
    } finally { if (was === undefined) delete process.env.WEEKLY_ARMS_DIR; else process.env.WEEKLY_ARMS_DIR = was; }
  });
});

