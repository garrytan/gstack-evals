// Keyless tests for the review-units command grader (scripts/workbench/review-units-grader.ts) and the review-units-r1
// loop config that names it: the scoring rule, the refusals, the grade() contract in src/workbench/arms.ts end to end,
// and the loop opening cleanly once its run-time fields are filled.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCKING_SEVERITIES, isBlocking, normalizePath, score, type Blocker, type Finding, type Parse } from "../../scripts/workbench/review-units-grader.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { canonical } from "../../src/trial/cache.ts";
import { exposed, grade, graderPinProblem, graderScript, type ArmSession } from "../../src/workbench/arms.ts";
import { checkLoop, type GraderConfig, type LoopConfig } from "../../src/workbench/loop.ts";
import { openLoop, type LoopDeps } from "../../src/workbench/ops.ts";
import { parsePlan } from "../../src/workbench/plan.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = "scripts/workbench/review-units-grader.ts";
const SUITE = "lanes/review-noloss/suites/gsta167-14pr.json";
const PLAN = join(ROOT, "wiki", "plans", "2026-11-30-geva-635-review-units-r1-loop-v2");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "ru-grader-"));
  dirs.push(d);
  return d;
};

const blocker = (over: Partial<Blocker> = {}): Blocker => ({ id: "B1", paths: ["lib/budget.ts"], file: "lib/budget.ts", line: 100, counts: "blocking", ...over });
const finding = (over: Partial<Finding> = {}): Finding => ({ file: "lib/budget.ts", line: 100, severity: "CRITICAL", ...over });
const found = (...findings: Finding[]): Parse => ({ kind: "findings", findings });

describe("score", () => {
  test("an exact path and line match scores 1", () => {
    expect(score(found(finding()), [blocker()], 25)).toBe(1);
  });
  test("a line inside the window matches, at the edge included", () => {
    expect(score(found(finding({ line: 125 })), [blocker()], 25)).toBe(1);
    expect(score(found(finding({ line: 75 })), [blocker()], 25)).toBe(1);
  });
  test("a line outside the window misses", () => {
    expect(score(found(finding({ line: 126 })), [blocker()], 25)).toBe(0);
    expect(score(found(finding({ line: 74 })), [blocker()], 25)).toBe(0);
  });
  test("the window is configurable", () => {
    expect(score(found(finding({ line: 140 })), [blocker()], 40)).toBe(1);
    expect(score(found(finding({ line: 101 })), [blocker()], 0)).toBe(0);
  });
  test("a finding with no line misses a blocker that has one; a blocker with no line matches any line", () => {
    expect(score(found(finding({ line: null })), [blocker()], 25)).toBe(0);
    expect(score(found(finding({ line: null })), [blocker({ line: null })], 25)).toBe(1);
    expect(score(found(finding({ line: 9000 })), [blocker({ line: null })], 25)).toBe(1);
  });
  test("paths normalize: ./, a/, b/ and the agent's /work/<task>/ prefix are dropped", () => {
    for (const file of ["./lib/budget.ts", "a/lib/budget.ts", "b/lib/budget.ts", "/work/gstack-3593-89156431/lib/budget.ts", "./a/lib/budget.ts", " lib/budget.ts "]) expect(score(found(finding({ file })), [blocker()], 25)).toBe(1);
    expect(normalizePath("./b/x/y.ts")).toBe("x/y.ts");
    expect(score(found(finding({ file: "src/lib/budget.ts" })), [blocker()], 25)).toBe(0);
    expect(score(found(finding({ file: "/elsewhere/lib/budget.ts" })), [blocker()], 25)).toBe(0);
    expect(score(found(finding({ file: null })), [blocker()], 25)).toBe(0);
  });
  test("secondary paths never auto-match without path_lines anchors, and line-less findings never match anchored blockers", () => {
    const multi = blocker({ paths: ["lib/budget.ts", "bin/ledger.sh"] });
    expect(score(found(finding({ file: "bin/ledger.sh", line: 100 })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 9000 })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "./bin/ledger.sh", line: null })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "lib/budget.ts", line: 100 })), [multi], 25)).toBe(1);
    expect(score(found(finding({ file: "lib/budget.ts", line: 9000 })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "lib/other.ts", line: 100 })), [multi], 25)).toBe(0);

    const anchored = blocker({
      paths: ["lib/budget.ts", "bin/ledger.sh", "lib/other.ts"],
      path_lines: { "bin/ledger.sh": { start: 35, end: 50 }, "./lib/other.ts": [12, { start: 200, end: 210 }] },
    });
    expect(score(found(finding({ file: "bin/ledger.sh", line: 42 })), [anchored], 10)).toBe(1);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 60 })), [anchored], 10)).toBe(1);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 61 })), [anchored], 10)).toBe(0);
    expect(score(found(finding({ file: "bin/ledger.sh", line: null })), [anchored], 10)).toBe(0);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 42, severity: "LOW" })), [anchored], 10)).toBe(0);
    expect(score(found(finding({ file: "lib/other.ts", line: 205 })), [anchored], 0)).toBe(1);
    expect(score(found(finding({ file: "lib/other.ts", line: 12 })), [anchored], 0)).toBe(1);
    expect(score(found(finding({ file: "lib/other.ts", line: 100 })), [anchored], 10)).toBe(0);

    const pathLinesOnly = blocker({ paths: ["lib/budget.ts", "bin/ledger.sh"], file: "lib/budget.ts", line: null, path_lines: { "lib/budget.ts": 80 } });
    expect(score(found(finding({ file: "lib/budget.ts", line: 85 })), [pathLinesOnly], 10)).toBe(1);
    expect(score(found(finding({ file: "lib/budget.ts", line: null })), [pathLinesOnly], 10)).toBe(0);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 80 })), [pathLinesOnly], 10)).toBe(0);
  });
  test("score modes (recall, f1, precision-capped) and noise controls (--max-blockers, --min-precision) separate clean hits from spam", () => {
    const two = [blocker({ id: "B1", line: 100 }), blocker({ id: "B2", line: 300 })];
    const clean = found(finding({ line: 100 }), finding({ line: 300 }), finding({ line: 999, severity: "LOW" }), finding({ line: 888, severity: "INFORMATIONAL" }));
    expect(score(clean, two, 25, undefined, { mode: "recall" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "f1" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "precision-capped" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "recall", maxBlockers: 2, minPrecision: 1 })).toBe(1);

    const oneClean = found(finding({ line: 100 }));
    expect(score(oneClean, two, 25, undefined, { mode: "recall" })).toBe(0.5);
    expect(score(oneClean, two, 25, undefined, { mode: "precision-capped" })).toBe(0.5);
    expect(score(oneClean, two, 25, undefined, { mode: "f1" })).toBeCloseTo(2 / 3, 6);

    const colocated = [blocker({ id: "B1", line: 118 }), blocker({ id: "B2", line: 118 })];
    expect(score(found(finding({ line: 118 })), colocated, 25, undefined, { mode: "f1" })).toBe(1);
    expect(score(found(finding({ line: 118 })), colocated, 25, undefined, { mode: "precision-capped" })).toBe(1);

    const spam50 = found(
      finding({ line: 100 }),
      finding({ line: 300 }),
      ...Array.from({ length: 48 }, (_, i) => finding({ file: "lib/unrelated.ts", line: i + 1, severity: "HIGH" })),
    );
    expect(score(spam50, two, 25, undefined, { mode: "recall" })).toBe(1);
    expect(score(spam50, two, 25, undefined, { mode: "precision-capped" })).toBeCloseTo(2 / 50, 6);
    expect(score(spam50, two, 25, undefined, { mode: "f1" })).toBeCloseTo((2 * 1 * (2 / 50)) / (1 + 2 / 50), 6);
    expect(score(spam50, two, 25, undefined, { mode: "recall", maxBlockers: 10 })).toBe(0);
    expect(score(spam50, two, 25, undefined, { mode: "recall", minPrecision: 0.5 })).toBe(0);

    const dupSpam50 = found(...Array.from({ length: 50 }, () => finding({ line: 100, severity: "CRITICAL" })));
    expect(score(dupSpam50, [blocker()], 25, undefined, { mode: "precision-capped" })).toBeCloseTo(1 / 50, 6);
    expect(score(dupSpam50, [blocker()], 25, undefined, { mode: "f1" })).toBeCloseTo((2 * 1 * (1 / 50)) / (1 + 1 / 50), 6);
    expect(score(dupSpam50, [blocker()], 25, undefined, { mode: "recall", maxBlockers: 10 })).toBe(0);
    expect(score(dupSpam50, [blocker()], 25, undefined, { mode: "recall", minPrecision: 0.5 })).toBe(0);
  });
  test("a blocker with no file of its own keeps the window on every listed path", () => {
    const noFile = blocker({ paths: ["lib/budget.ts", "bin/ledger.sh"], file: null });
    expect(score(found(finding({ file: "bin/ledger.sh", line: 110 })), [noFile], 25)).toBe(1);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 9000 })), [noFile], 25)).toBe(0);
  });
  test("only blocking severities match, case-insensitively", () => {
    for (const severity of BLOCKING_SEVERITIES) expect(score(found(finding({ severity: severity.toLowerCase() })), [blocker()], 25)).toBe(1);
    for (const severity of ["INFORMATIONAL", "MEDIUM", "LOW", "P2", "NIT", "WARNING", "ADVISORY", "INVESTIGATE"]) expect(score(found(finding({ severity })), [blocker()], 25)).toBe(0);
  });
  test("a label matches on its leading word", () => {
    for (const severity of ["CRITICAL, confidence 8/10", "P1 (high)", "high: race on retry", " Blocker; fix first", "MUST-FIX now", "critical[security]"]) expect(isBlocking(severity)).toBe(true);
    for (const severity of ["INVESTIGATE", "Medium, high impact", "LOW (critical path)", "Informational: CRITICAL later", "CRITICALITY", "P10"]) expect(isBlocking(severity)).toBe(false);
  });
  test("recall is matched blocking blockers over blocking blockers; non-blocking blockers do not count", () => {
    const two = [blocker(), blocker({ id: "B2", line: 300 }), blocker({ id: "B3", line: 900, counts: "detection" })];
    expect(score(found(finding()), two, 25)).toBe(0.5);
    expect(score(found(finding(), finding({ line: 310 })), two, 25)).toBe(1);
    expect(score(found(finding({ line: 900 })), two, 25)).toBe(0);
  });
  test("one finding can match two blockers on the same line", () => {
    expect(score(found(finding()), [blocker(), blocker({ id: "B2" })], 25)).toBe(1);
  });
  test("a unit with no blocking blocker has no outcome, whatever the parse", () => {
    for (const p of [found(finding()), found(), { kind: "missing" }, { kind: "malformed" }, { kind: "incomplete" }] as Parse[]) {
      expect(score(p, [blocker({ counts: "over-blocking" })], 25)).toBeNull();
      expect(score(p, [], 25)).toBeNull();
    }
  });
  test("missing and malformed score 0, incomplete has no outcome, an empty findings list scores 0", () => {
    expect(score({ kind: "missing" }, [blocker()], 25)).toBe(0);
    expect(score({ kind: "malformed" }, [blocker()], 25)).toBe(0);
    expect(score({ kind: "incomplete" }, [blocker()], 25)).toBeNull();
    expect(score(found(), [blocker()], 25)).toBe(0);
  });
});

const UNIT = "acme/widget#7@0123456789ab";
const UNIT2 = "acme/widget#8@ba9876543210";
function fixture(entries: { arm: string; unit?: string; pass?: number; parse: unknown }[], o: { unitBlockers?: Blocker[] } = {}) {
  const d = scratch();
  const suite = join(d, "suite.json");
  writeFileSync(suite, JSON.stringify({ id: "test", units: [{ id: UNIT, blockers: o.unitBlockers ?? [blocker(), blocker({ id: "B2", line: 300 })] }, { id: UNIT2, blockers: [blocker({ counts: "detection" })] }] }));
  const out = join(d, "review-units-claude");
  mkdirSync(out, { recursive: true });
  const cells = join(out, "cells.ndjson");
  writeFileSync(cells, entries.map((e) => JSON.stringify({ cell: { model: "claude-opus-5-5", arm: e.arm, unit: e.unit ?? UNIT, pass: e.pass ?? 1 }, parse: e.parse })).join("\n") + "\n");
  return { d, suite, cells };
}
const session = (cells: string, arm: string, over: Partial<ArmSession> = {}): ArmSession => ({ model: "claude-opus-5-5", arm: arm as ArmSession["arm"], task: UNIT, trial: 1, value: null, failure: null, opened: true, procedure: null, transcript: null, files: [cells], ...over });
function run(suite: string, sessions: ArmSession[], dir: string, extra: string[] = []) {
  const input = join(dir, "sessions.jsonl");
  const output = join(dir, "scores.jsonl");
  writeFileSync(input, sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const r = spawnSync("bun", [SCRIPT, "--suite", suite, ...extra, input, output], { cwd: ROOT, encoding: "utf8" });
  return { ...r, output, rows: existsSync(output) ? readFileSync(output, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : null };
}

describe("the grader command", () => {
  test("writes one row per scoreable session and skips the rest", () => {
    const { d, suite, cells } = fixture([
      { arm: "candidate", parse: found(finding(), finding({ file: "./lib/budget.ts", line: 290 })) },
      { arm: "best", parse: found(finding({ severity: "INFORMATIONAL" })) },
      { arm: "none", parse: { kind: "missing" } },
      { arm: "none", pass: 2, parse: { kind: "incomplete", reason: "timeout" } },
      { arm: "best", pass: 2, parse: { kind: "malformed", reason: "x" } },
    ]);
    const r = run(suite, [
      session(cells, "candidate"),
      session(cells, "best"),
      session(cells, "none"),
      session(cells, "none", { trial: 2, failure: "arm_failure" }),
      session(cells, "best", { trial: 2, failure: "timeout" }),
      session(cells, "candidate", { trial: 3, failure: "cap_stop" }),
      session(cells, "candidate", { trial: 4, failure: "upstream" }),
      session(cells, "candidate", { trial: 5, failure: "safety_stop" }),
      session(cells, "candidate", { trial: 6, failure: "contaminated" }),
    ], d);
    expect(r.status).toBe(0);
    expect(r.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0 },
      { model: "claude-opus-5-5", arm: "none", task: UNIT, trial: 1, value: 0 },
      { model: "claude-opus-5-5", arm: "none", task: UNIT, trial: 2, value: null },
    ]);
  });
  test("--line-window changes the window", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: found(finding({ line: 135 })) }]);
    expect(run(suite, [session(cells, "candidate")], d).rows).toEqual([{ model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 0 }]);
    expect(run(suite, [session(cells, "candidate")], d, ["--line-window", "40"]).rows).toEqual([{ model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 0.5 }]);
  });
  test("reads the last journal entry for a repeated cell", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: { kind: "missing" } }, { arm: "candidate", parse: found(finding()) }]);
    expect(run(suite, [session(cells, "candidate")], d).rows?.[0].value).toBe(0.5);
  });
  test("a unit with no blocking blocker scores null", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", unit: UNIT2, parse: found(finding()) }]);
    expect(run(suite, [session(cells, "candidate", { task: UNIT2 })], d).rows).toEqual([{ model: "claude-opus-5-5", arm: "candidate", task: UNIT2, trial: 1, value: null }]);
  });
  test("refuses a scoreable session with no journal entry, and writes no scores", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: found(finding()) }]);
    const r = run(suite, [session(cells, "candidate"), session(cells, "best")], d);
    expect(r.status).toBe(2);
    expect(r.stderr).toStartWith("E_REVIEW_UNITS_GRADER_INPUT session claude-opus-5-5 best " + UNIT + " 1 has no entry in ");
    expect(r.rows).toBeNull();
  });
  test("refuses a session whose unit is not in the suite", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", unit: "acme/widget#9@ffffffffffff", parse: found(finding()) }]);
    const r = run(suite, [session(cells, "candidate", { task: "acme/widget#9@ffffffffffff" })], d);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("E_REVIEW_UNITS_GRADER_INPUT session claude-opus-5-5 candidate acme/widget#9@ffffffffffff 1: unit");
    expect(r.rows).toBeNull();
  });
  test("refuses a session that names no journal or a missing one", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: found(finding()) }]);
    expect(run(suite, [session(cells, "candidate", { files: [] })], d).stderr).toContain("names no readable cells.ndjson");
    expect(run(suite, [session(cells, "candidate", { files: [join(d, "gone", "cells.ndjson")] })], d).stderr).toContain("is missing");
  });
  test("refuses an entry with no review parse, and a suite with no units", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: { kind: "plan" } }]);
    expect(run(suite, [session(cells, "candidate")], d).stderr).toContain("has no review parse");
    const stub = join(d, "stub.json");
    writeFileSync(stub, JSON.stringify({ id: "x", stub: true, sealed: true }));
    expect(run(stub, [session(cells, "candidate")], d).stderr).toContain("has no units array");
  });
  test("refuses an unreadable sessions file with its code", () => {
    const { d, suite } = fixture([]);
    const r = spawnSync("bun", [SCRIPT, "--suite", suite, join(d, "absent.jsonl"), join(d, "scores.jsonl")], { cwd: ROOT, encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toStartWith("E_REVIEW_UNITS_GRADER_INPUT sessions file " + join(d, "absent.jsonl") + " cannot be read");
    expect(existsSync(join(d, "scores.jsonl"))).toBe(false);
  });
  test("refuses a missing or non-JSON suite, a findings parse with no array and a unit with no blockers array", () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: { kind: "findings" } }]);
    const code = (r: { status: number | null; stderr: string; rows: unknown }) => [r.status, r.stderr.split(" ")[0], r.rows];
    expect(code(run(join(d, "nope.json"), [session(cells, "candidate")], d))).toEqual([2, "E_REVIEW_UNITS_GRADER_INPUT", null]);
    const broken = join(d, "broken.json");
    writeFileSync(broken, "{");
    expect(run(broken, [session(cells, "candidate")], d).stderr).toContain("is not JSON");
    expect(run(suite, [session(cells, "candidate")], d).stderr).toContain("findings parse has no findings array");
    const bare = join(d, "bare.json");
    writeFileSync(bare, JSON.stringify({ id: "x", units: [{ id: UNIT }] }));
    const r = run(bare, [session(cells, "candidate")], d);
    expect(code(r)).toEqual([2, "E_REVIEW_UNITS_GRADER_INPUT", null]);
    expect(r.stderr).toContain("has no blockers array");
  });
  test("a failed session needs no journal entry", () => {
    const { d, suite, cells } = fixture([]);
    const r = run(suite, [session(cells, "candidate", { failure: "timeout", files: [] })], d);
    expect(r.status).toBe(0);
    expect(r.rows).toEqual([]);
  });
  test("usage errors exit 2 with E_USAGE", () => {
    for (const argv of [
      [SCRIPT, "a", "b"],
      [SCRIPT, "--suite", "s", "a"],
      [SCRIPT, "--suite", "s", "--line-window", "-1", "a", "b"],
      [SCRIPT, "--suite", "s", "--line-window", "", "a", "b"],
      [SCRIPT, "--suite", "s", "--score-mode", "bogus", "a", "b"],
      [SCRIPT, "--suite", "s", "--max-blockers", "0", "a", "b"],
      [SCRIPT, "--suite", "s", "--max-blockers", "1.5", "a", "b"],
      [SCRIPT, "--suite", "s", "--min-precision", "1.1", "a", "b"],
      [SCRIPT, "--suite", "s", "--min-precision", "-0.1", "a", "b"],
      [SCRIPT, "--suite", "s", "--min-precision", "", "a", "b"],
      [SCRIPT, "--bogus", "--suite", "s", "a", "b"],
    ]) {
      const r = spawnSync("bun", argv, { cwd: ROOT, encoding: "utf8" });
      expect(r.status).toBe(2);
      expect(r.stderr).toStartWith("E_USAGE ");
    }
  });
  test("CLI precision/noise flags keep scores.jsonl schema intact and penalize planted spam", async () => {
    const spam = Array.from({ length: 48 }, (_, i) => finding({ file: "lib/noise.ts", line: i + 1, severity: "HIGH" }));
    const { d, suite, cells } = fixture([
      { arm: "candidate", parse: found(finding({ line: 100 }), finding({ line: 300 })) },
      { arm: "best", parse: found(finding({ line: 100 }), finding({ line: 300 }), ...spam) },
    ]);
    const sessions = [session(cells, "candidate"), session(cells, "best")];
    const f1 = run(suite, sessions, d, ["--score-mode", "f1"]);
    expect(f1.status).toBe(0);
    expect(f1.rows?.[0]).toEqual({ model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 });
    expect(f1.rows?.[1].value).toBeCloseTo((2 * 1 * (2 / 50)) / (1 + 2 / 50), 6);

    const capped = run(suite, sessions, d, ["--score-mode", "precision-capped"]);
    expect(capped.status).toBe(0);
    expect(capped.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0.04 },
    ]);

    const maxB = run(suite, sessions, d, ["--max-blockers", "10"]);
    expect(maxB.status).toBe(0);
    expect(maxB.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0 },
    ]);

    const minP = run(suite, sessions, d, ["--min-precision", "0.5"]);
    expect(minP.status).toBe(0);
    expect(minP.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0 },
    ]);

    const g: GraderConfig = { kind: "command", id: "review-units-f1", argv: ["bun", SCRIPT, "--suite", suite, "--score-mode", "precision-capped", "--max-blockers", "10"], sha256: sha(readFileSync(join(ROOT, SCRIPT))) };
    const graded = await grade(g, sessions, join(d, "grade-hardened"), { root: ROOT });
    expect(graded.map((s) => [s.arm, s.value])).toEqual([["candidate", 1], ["best", 0]]);
  });
  test("scores real gsta167 units backward-compatibly while rejecting unanchored secondary-path and line-less findings", () => {
    const unit3593 = "garrytan/gstack#3593@89156431975e";
    const unit3526 = "garrytan/gstack#3526@808dead70e32";
    const { d, cells } = fixture([
      { arm: "candidate", unit: unit3593, parse: found(finding({ file: "/work/gstack-3593-89156431/lib/ship-budget.ts", line: 300, severity: "P1" })) },
      { arm: "best", unit: unit3526, parse: found(finding({ file: "lib/harness-register.ts", line: null, severity: "CRITICAL" }), finding({ file: "bin/gstack-harness-ledger.sh", line: null, severity: "CRITICAL" })) },
    ]);
    expect(run(SUITE, [session(cells, "candidate", { task: unit3593 }), session(cells, "best", { task: unit3526 })], d).rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: unit3593, trial: 1, value: 0.5 },
      { model: "claude-opus-5-5", arm: "best", task: unit3526, trial: 1, value: 0 },
    ]);
  });
});

describe("grade() and graderPinProblem() from src/workbench/arms.ts", () => {
  test("compare's command-grader contract runs the grader end to end", async () => {
    const { d, suite, cells } = fixture([
      { arm: "candidate", parse: found(finding(), finding({ line: 310, severity: "high" })) },
      { arm: "best", parse: found(finding({ line: 120 })) },
      { arm: "none", parse: { kind: "incomplete", reason: "timeout" } },
    ]);
    const g: GraderConfig = { kind: "command", id: "review-units-blocker-recall-v1", argv: ["bun", SCRIPT, "--suite", suite], sha256: sha(readFileSync(join(ROOT, SCRIPT))) };
    expect(graderScript(g.argv)).toBe(SCRIPT);
    expect(graderPinProblem(g, ROOT)).toBeNull();
    const sessions = [session(cells, "candidate"), session(cells, "best"), session(cells, "none"), session(cells, "none", { trial: 2, failure: "timeout" })];
    const graded = await grade(g, sessions, join(d, "grade"), { root: ROOT });
    expect(graded.map((s) => [s.arm, s.trial, s.value])).toEqual([["candidate", 1, 1], ["best", 1, 0.5], ["none", 1, null], ["none", 2, null]]);
  });
  test("a wrong pin is refused, and a missing entry fails grade()", async () => {
    const { d, suite, cells } = fixture([{ arm: "candidate", parse: found(finding()) }]);
    const g: GraderConfig = { kind: "command", id: "review-units-blocker-recall-v1", argv: ["bun", SCRIPT, "--suite", suite], sha256: "0".repeat(64) };
    expect(graderPinProblem(g, ROOT)).toContain("does not hash to its pinned sha256");
    const pinned = { ...g, sha256: sha(readFileSync(join(ROOT, SCRIPT))) };
    await expect(grade(pinned, [session(cells, "best")], join(d, "grade"), { root: ROOT })).rejects.toThrow("exited 2");
  });
});

describe("grader hardening (GST-4361)", () => {
  test("normalizePath strips only the session's own /work/<task>/ prefix when task is known", () => {
    expect(normalizePath("/work/gstack-3593-8915a431/lib/budget.ts", "gstack-3593-8915a431")).toBe("lib/budget.ts");
    expect(normalizePath("/work/other-task/lib/budget.ts", "gstack-3593-8915a431")).toBe("/work/other-task/lib/budget.ts");
    expect(score(found(finding({ file: "/work/other-task/lib/budget.ts" })), [blocker()], 25, "gstack-3593-8915a431")).toBe(0);
    expect(score(found(finding({ file: "/work/gstack-3593-8915a431/lib/budget.ts" })), [blocker()], 25, "gstack-3593-8915a431")).toBe(1);
  });

  test("isBlocking accepts wrapped labels like [CRITICAL] and **CRITICAL** while excluding INVESTIGATE and underscored/internal-marked tokens", () => {
    for (const label of ["[CRITICAL]", "**CRITICAL**", "`CRITICAL`", "[CRITICAL] (confidence: 9/10)", "**HIGH** (confidence: 8/10)", "(P1)", "**MUST-FIX**", "**MUST_FIX**", "MUST_FIX"]) expect(isBlocking(label)).toBe(true);
    for (const label of ["INVESTIGATE", "[INVESTIGATE]", "**INFORMATIONAL** (CRITICAL mention)", "HIGH_CONFIDENCE", "**HIGH_CONFIDENCE**", "HIGH_LEVEL", "ERROR_HANDLING", "HIGH*CONFIDENCE", "[]", "**", "   "]) expect(isBlocking(label)).toBe(false);
  });

  test("gradeFile scopes /work/<task>/ using units.json and rejects malformed JSON shapes with E_REVIEW_UNITS_GRADER_INPUT", () => {
    const d = scratch();
    const suite = join(d, "suite.json");
    const unitsFile = join(d, "units.json");
    const cells = join(d, "cells.ndjson");
    const sessions = join(d, "sessions.jsonl");
    const scores = join(d, "scores.jsonl");
    writeFileSync(suite, JSON.stringify({ units: [{ id: "u1", blockers: [blocker()] }] }));
    writeFileSync(unitsFile, JSON.stringify({ units: [{ id: "u1", task: "gstack-3593-8915a431" }] }));
    writeFileSync(cells, [
      JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "u1", pass: 1 }, parse: found(finding({ file: "/work/gstack-3593-8915a431/lib/budget.ts", severity: "[CRITICAL]" })) }),
      JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "best", unit: "u1", pass: 1 }, parse: found(finding({ file: "/work/wrong-task/lib/budget.ts", severity: "**CRITICAL**" })) }),
    ].join("\n") + "\n");
    writeFileSync(sessions, [
      JSON.stringify({ model: "claude-opus-5-5", arm: "candidate", task: "u1", trial: 1, failure: null, files: [cells, unitsFile] }),
      JSON.stringify({ model: "claude-opus-5-5", arm: "best", task: "u1", trial: 1, failure: null, files: [cells, unitsFile] }),
    ].join("\n") + "\n");
    const cli = (argv: string[]) => spawnSync("bun", [join(ROOT, SCRIPT), ...argv], { encoding: "utf8" });
    const ok = cli(["--suite", suite, sessions, scores]);
    expect(ok.status).toBe(0);
    const got = readFileSync(scores, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(got.map((r: { arm: string; value: number }) => [r.arm, r.value])).toEqual([["candidate", 1], ["best", 0]]);

    const badCases: Array<[string, string, string, string]> = [
      ["null suite", "null", JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["null unit", JSON.stringify({ units: [null] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["null blocker", JSON.stringify({ units: [{ id: "u1", blockers: [null] }] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["null session", JSON.stringify({ units: [{ id: "u1", blockers: [blocker()] }] }), "null", JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["null finding", JSON.stringify({ units: [{ id: "u1", blockers: [blocker()] }] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "findings", findings: [null] } })],
      ["non-object path_lines", JSON.stringify({ units: [{ id: "u1", blockers: [{ ...blocker(), path_lines: [] }] }] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["inverted path_lines range", JSON.stringify({ units: [{ id: "u1", blockers: [{ ...blocker(), path_lines: { "lib/budget.ts": { start: 50, end: 20 } } }] }] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
      ["empty path_lines list", JSON.stringify({ units: [{ id: "u1", blockers: [{ ...blocker(), path_lines: { "lib/budget.ts": [] } }] }] }), JSON.stringify({ model: "m", arm: "a", task: "u1", trial: 1, failure: null, files: [cells] }), JSON.stringify({ cell: { model: "m", arm: "a", unit: "u1", pass: 1 }, parse: { kind: "missing" } })],
    ];
    for (const [label, suiteBody, sessBody, cellBody] of badCases) {
      const bd = scratch();
      const bs = join(bd, "suite.json");
      const bc = join(bd, "cells.ndjson");
      const bse = join(bd, "sessions.jsonl");
      const bsc = join(bd, "scores.jsonl");
      writeFileSync(bs, suiteBody);
      writeFileSync(bc, cellBody + "\n");
      writeFileSync(bse, sessBody.replaceAll(cells, bc) + "\n");
      const r = cli(["--suite", bs, bse, bsc]);
      expect(r.status, label).toBe(2);
      expect(r.stderr, label).toContain("E_REVIEW_UNITS_GRADER_INPUT");
    }
  });
});

describe("the review-units-r1 loop config", () => {
  const config = JSON.parse(readFileSync(join(PLAN, "loop.json"), "utf8")) as LoopConfig;
  const currentGraderSha = () => sha(readFileSync(join(ROOT, SCRIPT)));
  const filled = (): LoopConfig => ({
    ...config,
    grader: { ...(config.grader as Extract<GraderConfig, { kind: "command" }>), sha256: currentGraderSha() },
    runner: { ...config.runner, evals_sha: "e".repeat(40), sources: ["garrytan/gstack=/tmp/gstack"] } as LoopConfig["runner"],
  });

  test("pins this grader, the committed suite, its 14 units (#3596 first), and 30 frozen held-out digests", () => {
    const g = config.grader as Extract<GraderConfig, { kind: "command" }>;
    expect(g.argv).toEqual(["bun", SCRIPT, "--suite", SUITE]);
    expect(g.sha256).toBe("9ab8b1f9ec03d97df793a8b33859470d16ab67d9a420cc431d95319d3d426e0d");
    expect(graderPinProblem(g, ROOT)).toContain("does not hash to its pinned sha256");
    expect(graderPinProblem(filled().grader, ROOT)).toBeNull();
    const units = (JSON.parse(readFileSync(join(ROOT, SUITE), "utf8")) as { units: { id: string }[] }).units;
    const byId = new Map(units.map((u) => [u.id, u]));
    expect(config.dev_slice.tasks[0]).toBe("garrytan/gstack#3596@0be7c3d44339");
    expect([...config.dev_slice.tasks].sort()).toEqual(units.map((u) => u.id).sort());
    expect(config.runner.kind === "review-units" && config.runner.units).toEqual(config.dev_slice.tasks);
    expect(config.runner.kind === "review-units" && config.runner.tests).toEqual(["garrytan/gstack=true"]);
    expect(config.runner.kind === "review-units" && config.runner.voice).toBe(false);
    expect(config.dev_slice.task_digests).toEqual(config.dev_slice.tasks.map((id) => sha(canonical(byId.get(id)!))));
    expect(config.heldout_slice.tasks).toBe(30);
    expect(config.heldout_slice.task_digests).toHaveLength(30);
    expect(new Set(config.heldout_slice.task_digests).size).toBe(30);
    const devSet = new Set(config.dev_slice.task_digests);
    expect(config.heldout_slice.task_digests.some((d) => devSet.has(d))).toBe(false);
    expect(config.skill.base_sha).toBe("4f96df4d7574a47e4f62ef0d94f3c50530aa44ae");
  });

  test("leaves only the two run-time fields to fill, and opens cleanly once they are", () => {
    const fills = JSON.stringify(config).match(/FILL: [^"]*/g) ?? [];
    expect(fills.length).toBe(2);
    expect(checkLoop(config).problems.map((p) => p.code)).toContain("E_LOOP_CONFIG");
    const { problems, frozen } = checkLoop(filled());
    expect(problems).toEqual([]);
    expect(frozen!.mdd).toBeLessThan(0.25);
    expect(frozen!.mdd).toBeCloseTo(0.2246, 3);
    expect(frozen!.try_worst_micros).toBe(88_000_000);
    const d = scratch();
    const path = join(d, "loop.json");
    writeFileSync(path, JSON.stringify(filled()));
    const record = join(d, "record.jsonl");
    recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: 200_000_000, quotes: [config.approval], admission: "warn" });
    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = { root: ROOT, record, ledger: join(d, "ledger.sqlite"), local: () => null, out: (s) => out.push(s), err: (s) => err.push(s) };
    expect(openLoop(path, join(d, "compare"), deps)).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("per-try MDD 0.225 at SD 0.3");
  });

  test("the plan post's quick look block is a plan compare try accepts", () => {
    const text = readFileSync(join(PLAN, "README.md"), "utf8");
    const block = text.slice(text.indexOf("## Quick look"), text.indexOf("\n## ", text.indexOf("## Quick look") + 1));
    const line = (label: string) => block.match(new RegExp("^" + label + ": (.+)$", "m"))?.[1] ?? "";
    expect(line("Stop rule")).toBe("keep if ci_low > 0");
    const plan = parsePlan([line("Question"), line("Decision"), line("Stop rule")].join("|"));
    expect(plan.ok).toBe(true);
    expect(plan.ok && plan.plan.rule.kind).toBe("ci_low_above_zero");
    expect(line("Paid cap")).toBe("$100");
  });

  test("the tightened exposure pattern fires on Read of installed review-army.md, not on skill text, Edit, or /work/<task>/ reads", () => {
    const e = config.exposure!;
    expect(e.kind).toBe("opened");
    const d = scratch();
    const at = (name: string, lines: unknown[]) => {
      const p = join(d, name);
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return p;
    };
    const skillText = "> **STOP.** Before dispatching the Review Army specialists, Read `~/.claude/skills/gstack/review/sections/review-army.md` and execute it";
    const loaded = at("loaded.ndjson", [{ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: skillText }] } }]);
    const ranSkills = at("ran-skills.ndjson", [{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "~/.claude/skills/gstack/review/sections/review-army.md" } }] } }]);
    const ranShare = at("ran-share.ndjson", [{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Read", input: { file_path: "~/.local/share/gstack/review/sections/review-army.md" } }] } }]);
    const readWork = at("read-work.ndjson", [{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t4", name: "Read", input: { file_path: "/work/gstack-3516-ee73419c/review/sections/review-army.md" } }] } }]);
    const editSkill = at("edit-skill.ndjson", [{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t5", name: "Edit", input: { file_path: "~/.claude/skills/gstack/review/sections/review-army.md" } }] } }]);
    const s = (transcript: string, opened = true) => session("", "candidate", { transcript, opened });
    expect(exposed(e, s(ranSkills))).toBe(true);
    expect(exposed(e, s(ranShare))).toBe(true);
    expect(exposed(e, s(loaded))).toBe(false);
    expect(exposed(e, s(readWork))).toBe(false);
    expect(exposed(e, s(editSkill))).toBe(false);
    expect(exposed(e, s(ranSkills, false))).toBe(false);
  });
});

describe("the review-units-r1 v3 loop plan (per-arm baseline seeding at $5.50 allowance)", () => {
  const PLAN_V2 = join(ROOT, "wiki/plans/2026-11-30-geva-635-review-units-r1-loop-v2");
  const PLAN_V3 = join(ROOT, "wiki/plans/2026-11-30-geva-635-review-units-r1-loop-v3");
  const v2 = JSON.parse(readFileSync(join(PLAN_V2, "loop.json"), "utf8")) as LoopConfig;
  const config = JSON.parse(readFileSync(join(PLAN_V3, "loop.json"), "utf8")) as LoopConfig;
  const filled = (): LoopConfig => ({
    ...config,
    grader: { ...(config.grader as Extract<GraderConfig, { kind: "command" }>), sha256: sha(readFileSync(join(ROOT, SCRIPT))) },
    runner: {
      ...config.runner,
      sources: ["garrytan/gstack=/tmp/gstack"],
      evals_sha: "a".repeat(40),
    } as LoopConfig["runner"],
  });

  test("preserves v2 slices, grader pin, and exposure while setting baseline_seeding per-arm and $5.50 allowance", () => {
    expect(config.baseline_seeding).toBe("per-arm");
    expect(config.session_allowance_usd).toBe(5.5);
    expect(config.smoke_session_usd).toBe(3.5);
    expect(config.per_try_cap_usd).toBe(100);
    expect(config.dev_slice).toEqual(v2.dev_slice);
    expect(config.heldout_slice).toEqual(v2.heldout_slice);
    expect(config.exposure).toEqual(v2.exposure);
    expect(config.grader).toEqual(v2.grader);
    expect(graderPinProblem(config.grader, ROOT)).toContain("does not hash to its pinned sha256");
    expect(graderPinProblem(filled().grader, ROOT)).toBeNull();
  });

  test("leaves only two FILL fields and opens cleanly on the remaining $198.45 ledger cap", () => {
    const fills = JSON.stringify(config).match(/FILL: [^"]*/g) ?? [];
    expect(fills.length).toBe(2);
    expect(checkLoop(config).problems.map((p) => p.code)).toContain("E_LOOP_CONFIG");
    const { problems, frozen } = checkLoop(filled());
    expect(problems).toEqual([]);
    expect(frozen!.mdd).toBeCloseTo(0.2246, 3);
    expect(frozen!.smoke_micros).toBe(11_000_000);
    expect(frozen!.try_worst_micros).toBe(82_500_000);
    expect(frozen!.baseline_seeding).toBe("per-arm");
    expect(frozen!.seeding_worst_micros).toBe(242_000_000);
    expect(frozen!.seeding_expected_micros).toBe(154_000_000);
    const d = scratch();
    const path = join(d, "loop.json");
    writeFileSync(path, JSON.stringify(filled()));
    const starvedRecord = join(d, "starved.jsonl");
    recordApproval(starvedRecord, { action: "init", item: config.ledger.item, cap_micros: 100_000_000, quotes: [config.approval], admission: "warn" });
    const starvedErr: string[] = [];
    expect(openLoop(path, join(d, "starved"), { root: ROOT, record: starvedRecord, ledger: join(d, "starved.sqlite"), local: () => null, out: () => {}, err: (s) => starvedErr.push(s) })).toBe(10);
    expect(starvedErr[0]).toStartWith("CAP_STOP");
    expect(starvedErr[0]).toContain("$154.00");
    const record = join(d, "record.jsonl");
    recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: 198_450_000, quotes: [config.approval], admission: "warn" });
    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = { root: ROOT, record, ledger: join(d, "ledger.sqlite"), local: () => null, out: (s) => out.push(s), err: (s) => err.push(s) };
    expect(openLoop(path, join(d, "compare"), deps)).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("try worst case $82.50 (smoke $11.00; baseline seeding per-arm, seeding lease sum $242.00, expected $154.00)");
  });

  test("v3 plan quick look block parses cleanly", () => {
    const text = readFileSync(join(PLAN_V3, "README.md"), "utf8");
    const block = text.slice(text.indexOf("## Quick look"), text.indexOf("\n## ", text.indexOf("## Quick look") + 1));
    const line = (label: string) => block.match(new RegExp("^" + label + ": (.+)$", "m"))?.[1] ?? "";
    expect(line("Stop rule")).toBe("keep if ci_low > 0");
    const plan = parsePlan([line("Question"), line("Decision"), line("Stop rule")].join("|"));
    expect(plan.ok).toBe(true);
    expect(plan.ok && plan.plan.rule.kind).toBe("ci_low_above_zero");
    expect(line("Paid cap")).toBe("$100");
  });
});
