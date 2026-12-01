import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BLOCKING_SEVERITIES,
  gradeFile,
  isBlocking,
  normalizePath,
  parseSuite,
  score,
  type Blocker,
  type Finding,
  type Parse,
  type ScoreOptions,
} from "../../scripts/workbench/review-units-grader-v2.ts";
import { grade, graderPinProblem, type ArmSession } from "../../src/workbench/arms.ts";
import type { GraderConfig } from "../../src/workbench/loop.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = "scripts/workbench/review-units-grader-v2.ts";
const SUITE = "lanes/review-noloss/suites/gsta167-14pr.json";
const V3_LOOP = join(ROOT, "wiki", "plans", "2026-11-30-geva-635-review-units-r1-loop-v3", "loop.json");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "ru-grader-v2-"));
  dirs.push(d);
  return d;
};

const blocker = (over: Partial<Blocker> = {}): Blocker => ({
  id: "B1",
  paths: ["lib/budget.ts"],
  file: "lib/budget.ts",
  line: 100,
  counts: "blocking",
  ...over,
});

const finding = (over: Partial<Finding> = {}): Finding => ({
  file: "lib/budget.ts",
  line: 100,
  severity: "CRITICAL",
  ...over,
});

const found = (...findings: Finding[]): Parse => ({ kind: "findings", findings });

const UNIT = "acme/widget#7@0123456789ab";
const UNIT2 = "acme/widget#8@ba9876543210";

function fixture(entries: { arm: string; unit?: string; pass?: number; parse: unknown }[], o: { unitBlockers?: Blocker[]; unitsMap?: { id: string; task: string }[] } = {}) {
  const d = scratch();
  const suite = join(d, "suite.json");
  writeFileSync(
    suite,
    JSON.stringify({
      id: "test",
      units: [
        { id: UNIT, blockers: o.unitBlockers ?? [blocker(), blocker({ id: "B2", line: 300 })] },
        { id: UNIT2, blockers: [blocker({ counts: "detection" })] },
      ],
    }),
  );
  const out = join(d, "review-units-claude");
  mkdirSync(out, { recursive: true });
  const cells = join(out, "cells.ndjson");
  writeFileSync(
    cells,
    entries.map((e) => JSON.stringify({ cell: { model: "claude-opus-5-5", arm: e.arm, unit: e.unit ?? UNIT, pass: e.pass ?? 1 }, parse: e.parse })).join("\n") + "\n",
  );
  const files = [cells];
  if (o.unitsMap) {
    const unitsFile = join(out, "units.json");
    writeFileSync(unitsFile, JSON.stringify({ units: o.unitsMap }));
    files.push(unitsFile);
  }
  return { d, suite, cells, files };
}

const session = (files: string[], arm: string, over: Partial<ArmSession> = {}): ArmSession => ({
  model: "claude-opus-5-5",
  arm: arm as ArmSession["arm"],
  task: UNIT,
  trial: 1,
  value: null,
  failure: null,
  opened: true,
  procedure: null,
  transcript: null,
  files,
  ...over,
});

function run(suite: string, sessions: ArmSession[], dir: string, extra: string[] = []) {
  const input = join(dir, "sessions.jsonl");
  const output = join(dir, "scores.jsonl");
  writeFileSync(input, sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const r = spawnSync("bun", [SCRIPT, "--suite", suite, ...extra, input, output], { cwd: ROOT, encoding: "utf8" });
  return {
    ...r,
    output,
    rows: existsSync(output) ? readFileSync(output, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : null,
  };
}

describe("review-units-grader-v2", () => {
  test("v1 frozen grader pin in loop-v3 remains intact", () => {
    const loop = JSON.parse(readFileSync(V3_LOOP, "utf8")) as { grader: GraderConfig };
    expect(graderPinProblem(loop.grader, ROOT)).toBeNull();
  });

  test("secondary paths never auto-match without path_lines anchors, and line-less findings never match anchored blockers", () => {
    const multi = blocker({ paths: ["lib/budget.ts", "bin/ledger.sh"], file: "lib/budget.ts", line: 100 });
    expect(score(found(finding({ file: "bin/ledger.sh", line: 100 })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "bin/ledger.sh", line: 9000 })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "./bin/ledger.sh", line: null })), [multi], 25)).toBe(0);
    expect(score(found(finding({ file: "lib/budget.ts", line: 100 })), [multi], 25)).toBe(1);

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

    const fileless = blocker({ file: null, line: 100, paths: ["lib/a.ts", "lib/b.ts"] });
    expect(score(found(finding({ file: "lib/b.ts", line: 115 })), [fileless], 25)).toBe(1);
    expect(score(found(finding({ file: "lib/b.ts", line: null })), [fileless], 25)).toBe(0);
  });

  test("path normalization strips only the session's own /work/<task>/ prefix when task is known, and markdown-wrapped severities parse", () => {
    expect(normalizePath("/work/gstack-3593-89156431/lib/budget.ts", "gstack-3593-89156431")).toBe("lib/budget.ts");
    expect(normalizePath("/work/other-task/lib/budget.ts", "gstack-3593-89156431")).toBe("/work/other-task/lib/budget.ts");
    expect(normalizePath("/work/gstack-3593-89156431/lib/budget.ts")).toBe("lib/budget.ts");
    for (const s of ["**CRITICAL**", "[HIGH]", "(P1)", "`MUST-FIX`", ...BLOCKING_SEVERITIES]) {
      expect(isBlocking(s)).toBe(true);
    }
    expect(isBlocking("**MEDIUM**")).toBe(false);
    expect(isBlocking("[LOW]")).toBe(false);
  });

  test("bipartite precision prevents duplicate findings from hiding behind co-located blockers elsewhere", () => {
    const blockers = [blocker({ id: "B1", line: 100 }), blocker({ id: "B2", line: 300 }), blocker({ id: "B3", line: 300 })];

    const dupMasked = found(finding({ line: 100 }), finding({ line: 100 }), finding({ line: 300 }));
    expect(score(dupMasked, blockers, 0, undefined, { mode: "recall" })).toBe(1);
    expect(score(dupMasked, blockers, 0, undefined, { mode: "precision-capped" })).toBeCloseTo(2 / 3, 6);
    expect(score(dupMasked, blockers, 0, undefined, { mode: "f1" })).toBeCloseTo((2 * 1 * (2 / 3)) / (1 + 2 / 3), 6);
    expect(score(dupMasked, blockers, 0, undefined, { mode: "recall", minPrecision: 1 })).toBe(0);

    const cleanCoLocated = found(finding({ line: 100 }), finding({ line: 300 }));
    expect(score(cleanCoLocated, blockers, 0, undefined, { mode: "f1" })).toBe(1);
    expect(score(cleanCoLocated, blockers, 0, undefined, { mode: "precision-capped" })).toBe(1);

    const separateCoLocated = found(finding({ line: 100 }), finding({ line: 300 }), finding({ line: 300 }));
    expect(score(separateCoLocated, blockers, 0, undefined, { mode: "f1" })).toBe(1);
    expect(score(separateCoLocated, blockers, 0, undefined, { mode: "precision-capped" })).toBe(1);
  });

  test("score modes (recall, f1, precision-capped) and noise controls (--max-blockers, --min-precision) separate clean hits from spam", () => {
    const two = [blocker({ id: "B1", line: 100 }), blocker({ id: "B2", line: 300 })];
    const clean = found(finding({ line: 100 }), finding({ line: 300 }), finding({ line: 999, severity: "LOW" }));
    expect(score(clean, two, 25, undefined, { mode: "recall" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "f1" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "precision-capped" })).toBe(1);
    expect(score(clean, two, 25, undefined, { mode: "recall", maxBlockers: 2, minPrecision: 1 })).toBe(1);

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

    const opts: ScoreOptions = { mode: "precision-capped", maxBlockers: 5, minPrecision: 0.25 };
    expect(score({ kind: "missing" }, two, 25, undefined, opts)).toBe(0);
    expect(score({ kind: "incomplete" }, two, 25, undefined, opts)).toBeNull();
  });

  test("parseSuite rejects malformed path_lines shapes cleanly", () => {
    const d = scratch();
    const bad = join(d, "bad.json");
    writeFileSync(bad, JSON.stringify({ units: [{ id: UNIT, blockers: [{ id: "B1", counts: "blocking", paths: ["a.ts"], file: "a.ts", line: 10, path_lines: { "a.ts": { start: 20, end: 10 } } }] }] }));
    expect(() => parseSuite(bad)).toThrow(/start <= end/);
  });

  test("CLI flags, compare grade() contract, real gsta167 backward compatibility, and usage refusals", async () => {
    const spam = Array.from({ length: 48 }, (_, i) => finding({ file: "lib/noise.ts", line: i + 1, severity: "HIGH" }));
    const { d, suite, files } = fixture([
      { arm: "candidate", parse: found(finding({ line: 100 }), finding({ line: 300 })) },
      { arm: "best", parse: found(finding({ line: 100 }), finding({ line: 300 }), ...spam) },
    ]);
    const sessions = [session(files, "candidate"), session(files, "best")];

    const f1 = run(suite, sessions, d, ["--score-mode", "f1"]);
    expect(f1.status).toBe(0);
    expect(f1.rows?.[0]).toEqual({ model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 });
    expect(f1.rows?.[1].value).toBeCloseTo((2 * 1 * (2 / 50)) / (1 + 2 / 50), 6);

    const capped = run(suite, sessions, d, ["--score-mode", "precision-capped"]);
    expect(capped.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0.04 },
    ]);

    const maxB = run(suite, sessions, d, ["--max-blockers", "10"]);
    expect(maxB.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0 },
    ]);

    const minP = run(suite, sessions, d, ["--min-precision", "0.5"]);
    expect(minP.rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: UNIT, trial: 1, value: 1 },
      { model: "claude-opus-5-5", arm: "best", task: UNIT, trial: 1, value: 0 },
    ]);

    const g: GraderConfig = {
      kind: "command",
      id: "review-units-blocker-v2",
      argv: ["bun", SCRIPT, "--suite", suite, "--score-mode", "precision-capped", "--max-blockers", "10"],
      sha256: sha(readFileSync(join(ROOT, SCRIPT))),
    };
    expect(graderPinProblem(g, ROOT)).toBeNull();
    const graded = await grade(g, sessions, join(d, "grade"), { root: ROOT });
    expect(graded.map((s) => [s.arm, s.value])).toEqual([["candidate", 1], ["best", 0]]);

    const unit3593 = "garrytan/gstack#3593@89156431975e";
    const unit3526 = "garrytan/gstack#3526@808dead70e32";
    const real = fixture(
      [
        { arm: "candidate", unit: unit3593, parse: found(finding({ file: "/work/gstack-3593-89156431/lib/ship-budget.ts", line: 300, severity: "P1" })) },
        { arm: "best", unit: unit3526, parse: found(finding({ file: "lib/harness-register.ts", line: null, severity: "CRITICAL" }), finding({ file: "bin/gstack-harness-ledger.sh", line: null, severity: "CRITICAL" })) },
      ],
      { unitsMap: [{ id: unit3593, task: "gstack-3593-89156431" }, { id: unit3526, task: "gstack-3526-808dead7" }] },
    );
    expect(run(SUITE, [session(real.files, "candidate", { task: unit3593 }), session(real.files, "best", { task: unit3526 })], real.d).rows).toEqual([
      { model: "claude-opus-5-5", arm: "candidate", task: unit3593, trial: 1, value: 0.5 },
      { model: "claude-opus-5-5", arm: "best", task: unit3526, trial: 1, value: 0 },
    ]);

    for (const argv of [
      [SCRIPT, "--suite", "s", "--score-mode", "bogus", "a", "b"],
      [SCRIPT, "--suite", "s", "--max-blockers", "0", "a", "b"],
      [SCRIPT, "--suite", "s", "--min-precision", "1.1", "a", "b"],
      [SCRIPT, "--suite", "s", "--min-precision", "", "a", "b"],
    ]) {
      const bad = spawnSync("bun", argv, { cwd: ROOT, encoding: "utf8" });
      expect(bad.status).toBe(2);
      expect(bad.stderr).toMatch(/^E_USAGE /);
    }

    expect(typeof gradeFile).toBe("function");
  });
});
