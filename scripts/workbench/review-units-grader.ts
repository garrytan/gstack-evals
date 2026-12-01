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
//   whole label or its leading word, after stripping surrounding brackets, parens or markdown emphasis) and
//   a path that normalizes to one of the blocker's paths (stripping only the session's own /work/<task>/ prefix when
//   the task directory is known). The blocker's line is a line in its own file, so a finding in that file must also sit
//   within the window (default 25) of it when the blocker has a line; a finding in another of the blocker's paths matches
//   on path alone, as the suite's judging rule lets its line differ. One finding may match more than one blocker.
//   value = matched / blocking blockers.
//
// A unit with no blocking blocker has no outcome (null) whatever the parse.
//
// This is a quick-look proxy for a dev slice: it publishes no number. A missing journal entry, unit, or malformed input
// object is refused with E_REVIEW_UNITS_GRADER_INPUT (exit 2), never scored as zero, and scores.jsonl is written whole
// through a temp file and a rename.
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
interface SuiteUnit {
  id: string;
  repo?: string;
  pr?: number;
  head?: string;
  blockers: Blocker[];
}
export type Parse = { kind: "findings"; findings: Finding[] } | { kind: "missing" } | { kind: "malformed" } | { kind: "incomplete" };
interface Session {
  model: string;
  arm: string;
  task: string;
  trial: number;
  failure: string | null;
  files?: string[];
}
interface Entry {
  cell: { model: string; arm: string; unit: string; pass: number };
  parse: Parse;
}

class InputError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function suiteUnitTask(u: SuiteUnit): string | null {
  if (typeof u.repo === "string" && typeof u.pr === "number" && Number.isSafeInteger(u.pr) && typeof u.head === "string" && u.head.length >= 8) {
    return u.repo.split("/").pop() + "-" + u.pr + "-" + u.head.slice(0, 8);
  }
  return null;
}

/** A finding's or blocker's path relative to the repository: the session's /work/<task>/ prefix (when task is known), ./ and a diff's a/ or b/ dropped. */
export function normalizePath(path: string, task?: string | null): string {
  let p = path.trim().replace(/\\/g, "/");
  if (task) {
    const prefix = "/work/" + task + "/";
    if (p.startsWith(prefix)) p = p.slice(prefix.length);
  } else if (task === undefined) {
    p = p.replace(/^\/work\/[^/]+\//, "");
  }
  for (;;) {
    const next = p.replace(/^\.\//, "").replace(/^[ab]\//, "");
    if (next === p) return p;
    p = next;
  }
}

/** Whether a native label is blocking: the whole label, or its leading word (after stripping surrounding brackets, parens or markdown markers), is in BLOCKING_SEVERITIES. */
export function isBlocking(severity: string): boolean {
  const strip = (s: string) => s.replace(/^[*_`[\]()'"]+/, "").replace(/[*_`[\]()'"]+$/, "");
  const cleaned = severity.trim().toUpperCase().replace(/^[*_`[\]()'"]+/, "");
  const whole = strip(cleaned);
  const lead = strip(cleaned.split(/[\s,;:()[\]]+/)[0] ?? "");
  return BLOCKING_SEVERITIES.includes(whole) || BLOCKING_SEVERITIES.includes(lead);
}

/** Whether one finding matches a blocker: blocking severity, a path the blocker lists and, in the blocker's own file when it has a line, a line within the window. */
export function matches(f: Finding, b: Blocker, window: number, task?: string | null): boolean {
  if (!isBlocking(f.severity) || f.file === null) return false;
  const path = normalizePath(f.file, task);
  if (!b.paths.some((p) => normalizePath(p, task) === path)) return false;
  if (b.line === null || b.line === undefined || (typeof b.file === "string" && normalizePath(b.file, task) !== path)) return true;
  return typeof f.line === "number" && Number.isFinite(f.line) && Math.abs(f.line - b.line) <= window;
}

/** A session's value from its parse and its unit's blockers. */
export function score(parse: Parse, blockers: readonly Blocker[], window: number, task?: string | null): number | null {
  const blocking = blockers.filter((b) => b.counts === "blocking");
  if (!blocking.length || parse.kind === "incomplete") return null;
  if (parse.kind === "missing" || parse.kind === "malformed") return 0;
  return blocking.filter((b) => parse.findings.some((f) => matches(f, b, window, task))).length / blocking.length;
}

function readJsonl(path: string, what: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new InputError(what + " " + path + " cannot be read: " + (e as Error).message);
  }
  return text.split("\n").flatMap((l, i) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l)];
    } catch {
      throw new InputError(what + " " + path + " line " + (i + 1) + " is not JSON");
    }
  });
}

function readUnitsMap(path: string): Map<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new InputError("units file " + path + " is not JSON: " + (e as Error).message);
  }
  if (!isObj(raw) || !Array.isArray(raw.units)) throw new InputError("units file " + path + " has no units array");
  const out = new Map<string, string>();
  for (const [i, item] of raw.units.entries()) {
    if (!isObj(item) || typeof item.id !== "string" || typeof item.task !== "string") throw new InputError("units file " + path + " units[" + i + "] must be an object with string id and task");
    out.set(item.id, item.task);
  }
  return out;
}

function parseSuite(suitePath: string): Map<string, SuiteUnit> {
  if (!existsSync(suitePath)) throw new InputError("suite " + suitePath + " does not exist");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(suitePath, "utf8"));
  } catch (e) {
    throw new InputError("suite " + suitePath + " is not JSON: " + (e as Error).message);
  }
  if (!isObj(raw) || !Array.isArray(raw.units)) throw new InputError("suite " + suitePath + " has no units array (a sealed stub cannot be graded from the repo)");
  const units = new Map<string, SuiteUnit>();
  for (const [i, u] of raw.units.entries()) {
    if (!isObj(u) || typeof u.id !== "string") throw new InputError("suite " + suitePath + " units[" + i + "] must be an object with string id");
    if (!Array.isArray(u.blockers)) throw new InputError("suite " + suitePath + " unit " + JSON.stringify(u.id) + " has no blockers array");
    for (const [j, b] of u.blockers.entries()) {
      if (!isObj(b) || typeof b.counts !== "string" || !Array.isArray(b.paths) || b.paths.some((p) => typeof p !== "string")) {
        throw new InputError("suite " + suitePath + " unit " + JSON.stringify(u.id) + " blockers[" + j + "] must be an object with string counts and string[] paths");
      }
      if (b.file !== undefined && b.file !== null && typeof b.file !== "string") {
        throw new InputError("suite " + suitePath + " unit " + JSON.stringify(u.id) + " blockers[" + j + "].file must be a string or null");
      }
      if (b.line !== undefined && b.line !== null && (typeof b.line !== "number" || !Number.isFinite(b.line))) {
        throw new InputError("suite " + suitePath + " unit " + JSON.stringify(u.id) + " blockers[" + j + "].line must be a finite number or null");
      }
    }
    units.set(u.id, u as unknown as SuiteUnit);
  }
  return units;
}

function parseSession(raw: unknown, index: number, path: string): Session {
  if (!isObj(raw)) throw new InputError("sessions file " + path + " row " + (index + 1) + " is not a JSON object");
  if (typeof raw.model !== "string" || typeof raw.arm !== "string" || typeof raw.task !== "string" || typeof raw.trial !== "number" || !Number.isFinite(raw.trial)) {
    throw new InputError("sessions file " + path + " row " + (index + 1) + " must have string model, arm, task and finite number trial");
  }
  if (raw.failure !== null && typeof raw.failure !== "string") {
    throw new InputError("sessions file " + path + " row " + (index + 1) + " failure must be a string or null");
  }
  if (raw.files !== undefined && (!Array.isArray(raw.files) || raw.files.some((f) => typeof f !== "string"))) {
    throw new InputError("sessions file " + path + " row " + (index + 1) + " files must be a string array");
  }
  return raw as unknown as Session;
}

function parseJournal(path: string): Entry[] {
  const rows = readJsonl(path, "journal");
  return rows.map((raw, i) => {
    if (!isObj(raw) || !isObj(raw.cell)) throw new InputError("journal " + path + " row " + (i + 1) + " must be an object with a cell object");
    return raw as unknown as Entry;
  });
}

function validateFindings(findings: unknown[], cell: string): Finding[] {
  for (const [i, f] of findings.entries()) {
    if (!isObj(f) || typeof f.severity !== "string" || (f.file !== null && typeof f.file !== "string") || (f.line !== null && f.line !== undefined && (typeof f.line !== "number" || !Number.isFinite(f.line)))) {
      throw new InputError("session " + cell + "'s findings[" + i + "] must be an object with string severity, string|null file, and finite number|null line");
    }
  }
  return findings as Finding[];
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

/** Scores every scoreable session in sessionsPath and writes scoresPath whole; throws InputError on a missing entry, unit, or malformed object. */
export function gradeFile(suitePath: string, sessionsPath: string, scoresPath: string, window = DEFAULT_LINE_WINDOW): number {
  const units = parseSuite(suitePath);
  const journals = new Map<string, Entry[]>();
  const unitMaps = new Map<string, Map<string, string>>();
  const rows: string[] = [];
  for (const [idx, rawSession] of readJsonl(sessionsPath, "sessions file").entries()) {
    const s = parseSession(rawSession, idx, sessionsPath);
    if (s.failure !== null && s.failure !== "arm_failure") continue;
    const cell = [s.model, s.arm, s.task, s.trial].join(" ");
    const unit = units.get(s.task);
    if (!unit) throw new InputError("session " + cell + ": unit " + JSON.stringify(s.task) + " is not in suite " + suitePath);
    const files = s.files ?? [];
    const journal = files.find((f) => basename(f) === "cells.ndjson");
    if (!journal || !existsSync(journal)) throw new InputError("session " + cell + " names no readable cells.ndjson in its files" + (journal ? " (" + journal + " is missing)" : ""));
    if (!journals.has(journal)) journals.set(journal, parseJournal(journal));
    const entry = journals.get(journal)!.filter((e) => e.cell.model === s.model && e.cell.arm === s.arm && e.cell.unit === s.task && e.cell.pass === s.trial).at(-1);
    if (!entry) throw new InputError("session " + cell + " has no entry in " + journal);
    if (!isObj(entry.parse)) throw new InputError("session " + cell + "'s journal entry has no review parse object");
    const kind = entry.parse.kind;
    if (kind !== "findings" && kind !== "missing" && kind !== "malformed" && kind !== "incomplete") throw new InputError("session " + cell + "'s journal entry has no review parse (kind " + JSON.stringify(kind) + ")");
    let parse: Parse;
    if (kind === "findings") {
      if (!Array.isArray((entry.parse as { findings?: unknown }).findings)) throw new InputError("session " + cell + "'s findings parse has no findings array");
      parse = { kind: "findings", findings: validateFindings((entry.parse as { findings: unknown[] }).findings, cell) };
    } else {
      parse = { kind };
    }
    let task: string | null = null;
    const unitsFile = files.find((f) => basename(f) === "units.json");
    if (unitsFile && existsSync(unitsFile)) {
      if (!unitMaps.has(unitsFile)) unitMaps.set(unitsFile, readUnitsMap(unitsFile));
      task = unitMaps.get(unitsFile)!.get(s.task) ?? null;
    }
    if (task === null) task = suiteUnitTask(unit);
    rows.push(JSON.stringify({ model: s.model, arm: s.arm, task: s.task, trial: s.trial, value: score(parse, unit.blockers, window, task) }));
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
