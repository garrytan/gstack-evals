#!/usr/bin/env bun
// review-units-grader: the workbench's deterministic command grader for review-units loops (src/workbench/arms.ts, grade).
// It makes no model call and spends nothing. compare runs it as
//
//   bun scripts/workbench/review-units-grader.ts --suite <suite.json> [--line-window <n>] <sessions.jsonl> <scores.jsonl>
//
// and it writes one {model, arm, task, trial, value} row per scoreable session (failure null or arm_failure). Each
// session's parse comes from its review-units journal (the cells.ndjson in its files), matched by model, arm, unit and
// pass; its unit comes from the suite file, read as plain JSON. The value is deterministic blocker recall on the unit's
// blocking blockers:
//
// - incomplete parse: null (no outcome to count).
// - missing or malformed parse: 0.
// - findings: a blocker is matched when one finding has a blocking severity (BLOCKING_SEVERITIES, case-insensitive, on the
//   whole label or its leading word) and
//   a path that normalizes to one of the blocker's paths. The blocker's line is a line in its own file, so a finding in
//   that file must also sit within the window (default 25) of it when the blocker has a line; a finding in another of
//   the blocker's paths matches on path alone, as the suite's judging rule lets its line differ. One finding may match
//   more than one blocker. value = matched / blocking blockers.
//
// A unit with no blocking blocker has no outcome (null) whatever the parse.
//
// This is a quick-look proxy for a dev slice: it publishes no number. A missing journal entry or unit is refused with a
// non-zero exit, never scored as zero, and scores.jsonl is written whole through a temp file and a rename.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

export const BLOCKING_SEVERITIES: readonly string[] = ["CRITICAL", "HIGH", "P0", "P1", "BLOCKER", "BLOCKING", "FIXABLE", "MUST-FIX", "MUST_FIX", "ERROR"];
export const DEFAULT_LINE_WINDOW = 25;
const INPUT = "E_REVIEW_UNITS_GRADER_INPUT";
const USAGE = "Usage: bun scripts/workbench/review-units-grader.ts --suite <suite.json> [--line-window <n>] <sessions.jsonl> <scores.jsonl>";

export interface Finding {
  file: string | null;
  line: number | null;
  severity: string;
}
export interface Blocker {
  id: string;
  paths: string[];
  file?: string | null;
  line: number | null;
  counts: string;
}
export type Parse = { kind: "findings"; findings: Finding[] } | { kind: "missing" } | { kind: "malformed" } | { kind: "incomplete" };
interface Session {
  model: string;
  arm: string;
  task: string;
  trial: number;
  failure: string | null;
  files: string[];
}
interface Entry {
  cell: { model: string; arm: string; unit: string; pass: number };
  parse: Parse;
}

class InputError extends Error {}

/** A finding's or blocker's path relative to the repository: the agent's /work/<task>/ prefix, ./ and a diff's a/ or b/ dropped. */
export function normalizePath(path: string): string {
  let p = path.trim().replace(/\\/g, "/").replace(/^\/work\/[^/]+\//, "");
  for (;;) {
    const next = p.replace(/^\.\//, "").replace(/^[ab]\//, "");
    if (next === p) return p;
    p = next;
  }
}

/** Whether a native label is blocking: the whole label, or its leading word ("CRITICAL, confidence 8/10", "P1 (high)"), is in BLOCKING_SEVERITIES. */
export function isBlocking(severity: string): boolean {
  const label = severity.trim().toUpperCase();
  return BLOCKING_SEVERITIES.includes(label) || BLOCKING_SEVERITIES.includes(label.split(/[\s,;:()[\]]/)[0]!);
}

/** Whether one finding matches a blocker: blocking severity, a path the blocker lists and, in the blocker's own file when it has a line, a line within the window. */
export function matches(f: Finding, b: Blocker, window: number): boolean {
  if (!isBlocking(f.severity) || f.file === null) return false;
  const path = normalizePath(f.file);
  if (!b.paths.some((p) => normalizePath(p) === path)) return false;
  if (b.line === null || b.line === undefined || (typeof b.file === "string" && normalizePath(b.file) !== path)) return true;
  return typeof f.line === "number" && Number.isFinite(f.line) && Math.abs(f.line - b.line) <= window;
}

/** A session's value from its parse and its unit's blockers. */
export function score(parse: Parse, blockers: readonly Blocker[], window: number): number | null {
  const blocking = blockers.filter((b) => b.counts === "blocking");
  if (!blocking.length || parse.kind === "incomplete") return null;
  if (parse.kind === "missing" || parse.kind === "malformed") return 0;
  return blocking.filter((b) => parse.findings.some((f) => matches(f, b, window))).length / blocking.length;
}

function readJsonl<T>(path: string, what: string): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new InputError(what + " " + path + " cannot be read: " + (e as Error).message);
  }
  return text.split("\n").flatMap((l, i) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l) as T];
    } catch {
      throw new InputError(what + " " + path + " line " + (i + 1) + " is not JSON");
    }
  });
}

function parseArgs(argv: string[]): { suite: string; window: number; sessions: string; scores: string } {
  const rest: string[] = [];
  let suite: string | undefined;
  let window = DEFAULT_LINE_WINDOW;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--suite") suite = argv[++i];
    else if (a === "--line-window") {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error("E_USAGE --line-window takes a whole number of lines from 0\n" + USAGE);
      window = n;
    } else if (a.startsWith("-")) throw new Error("E_USAGE unknown flag " + a + "\n" + USAGE);
    else rest.push(a);
  }
  if (!suite || rest.length !== 2) throw new Error("E_USAGE --suite and exactly two paths (sessions.jsonl, scores.jsonl) are required\n" + USAGE);
  return { suite, window, sessions: rest[0]!, scores: rest[1]! };
}

/** Scores every scoreable session in sessionsPath and writes scoresPath whole; throws InputError on a missing entry or unit. */
export function gradeFile(suitePath: string, sessionsPath: string, scoresPath: string, window = DEFAULT_LINE_WINDOW): number {
  if (!existsSync(suitePath)) throw new InputError("suite " + suitePath + " does not exist");
  let suite: { units?: { id: string; blockers: Blocker[] }[] };
  try {
    suite = JSON.parse(readFileSync(suitePath, "utf8"));
  } catch (e) {
    throw new InputError("suite " + suitePath + " is not JSON: " + (e as Error).message);
  }
  if (!Array.isArray(suite.units)) throw new InputError("suite " + suitePath + " has no units array (a sealed stub cannot be graded from the repo)");
  const units = new Map(suite.units.map((u) => [u.id, u]));
  const journals = new Map<string, Entry[]>();
  const rows: string[] = [];
  for (const s of readJsonl<Session>(sessionsPath, "sessions file")) {
    if (s.failure !== null && s.failure !== "arm_failure") continue;
    const cell = [s.model, s.arm, s.task, s.trial].join(" ");
    const unit = units.get(s.task);
    if (!unit) throw new InputError("session " + cell + ": unit " + JSON.stringify(s.task) + " is not in suite " + suitePath);
    if (!Array.isArray(unit.blockers)) throw new InputError("session " + cell + ": unit " + JSON.stringify(s.task) + " in suite " + suitePath + " has no blockers array");
    const journal = (s.files ?? []).find((f) => basename(f) === "cells.ndjson");
    if (!journal || !existsSync(journal)) throw new InputError("session " + cell + " names no readable cells.ndjson in its files" + (journal ? " (" + journal + " is missing)" : ""));
    if (!journals.has(journal)) journals.set(journal, readJsonl<Entry>(journal, "journal"));
    const entry = journals.get(journal)!.filter((e) => e.cell?.model === s.model && e.cell.arm === s.arm && e.cell.unit === s.task && e.cell.pass === s.trial).at(-1);
    if (!entry) throw new InputError("session " + cell + " has no entry in " + journal);
    const kind = entry.parse?.kind;
    if (kind !== "findings" && kind !== "missing" && kind !== "malformed" && kind !== "incomplete") throw new InputError("session " + cell + "'s journal entry has no review parse (kind " + JSON.stringify(kind) + ")");
    if (kind === "findings" && !Array.isArray((entry.parse as { findings?: unknown }).findings)) throw new InputError("session " + cell + "'s findings parse has no findings array");
    rows.push(JSON.stringify({ model: s.model, arm: s.arm, task: s.task, trial: s.trial, value: score(entry.parse, unit.blockers, window) }));
  }
  const tmp = scoresPath + ".tmp-" + process.pid;
  writeFileSync(tmp, rows.length ? rows.join("\n") + "\n" : "");
  renameSync(tmp, scoresPath);
  return rows.length;
}

export function main(argv: string[]): number {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write((e as Error).message + "\n");
    return 2;
  }
  try {
    const n = gradeFile(args.suite, args.sessions, args.scores, args.window);
    process.stdout.write("review-units-grader: scored " + n + " session(s) into " + args.scores + "\n");
    return 0;
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    process.stderr.write(INPUT + " " + e.message + "\n");
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
