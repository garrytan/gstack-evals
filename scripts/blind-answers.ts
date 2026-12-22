#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// Blind answers stay out of this public repo. A push publishes every commit it carries, so this check reads every file version
// a push would publish and refuses one that puts a blind, held-out or sealed case beside its answer.
//   bun scripts/blind-answers.ts                       what pushing HEAD to origin would publish
//   bun scripts/blind-answers.ts --range <a>..<b>      a pull request's or a push's commits (sealed.yml)
//   bun scripts/blind-answers.ts --tree <commit>       every file at one commit
//   bun scripts/blind-answers.ts --pre-push <remote> <url>   git's pre-push hook, with the pushed refs on stdin
//   bun scripts/blind-answers.ts install               write that hook; .capy/setup.json and bun install both run this
// It prints "blind-answers: ok" and exits 0, or one E_BLIND_ANSWERS line per finding (file, line and field names, never an ID or
// an answer) and exits 2. A git failure is E_BLIND_SCAN, exit 2: what could not be read was not checked.
//
// A record is a TSV or CSV row, a JSON object, a JSONL line or a Markdown table row, fenced blocks in Markdown included. It is
// refused when either holds:
//   - its case ID says blind, held-out, holdout or sealed, and a field named verdict, label, class, answer or expected is filled;
//   - its file name, split field or parent key says so, it has a case ID field, and a field that can only be an answer key
//     (expected, gold, ground_truth, correct_label and the like) is filled. A split marked dev, train or public is not blind.
// "Blind" alone is weaker evidence in a file name, since a blind judge's own verdicts are ordinary results. A row of totals
// has no case ID, so it passes. Not read: code, YAML, patches, archives, prose, and columnar JSON.
//
// A deliberate exception is one line in .gstack/sealed-allow.tsv, already on main: sealed.blind_answers<TAB>path<TAB>blob
// sha<TAB>reason. It names the file's blob, not a commit, so it covers those exact bytes and survives a squash merge.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const RULE = "sealed.blind_answers";
export const ALLOW_FILE = ".gstack/sealed-allow.tsv";
export type Hit = { line: number; fields: string[] };
export type Finding = Hit & { path: string; blob: string };
type Fields = Record<string, unknown>;
type Context = { blind: boolean; id?: string; answerKey?: string };

const MARK = /(?<![a-z])(?:blind(?:ed)?(?![-_ ]?spot)|held[-_ ]?out|hold[-_ ]?outs?|sealed)(?![a-z])/i;
const DEV = /(?<![a-z])(?:dev|development|train|training|public|practice)(?![a-z])/i;
const GENERIC = /(?<![a-z])(?:sets?|splits?|suites?|panels?|pools?|subsets?|groups?|arms?|cases?|items?|tasks?|rows?|totals?|all|overall|v\d+)(?![a-z])/gi;
const ID_FIELD = /(?:^|_)(?:id|case|item|task|scenario|example|sample|instance|question|prompt|fixture|unit|pair|key|name)$/;
const GROUP_FIELD = /^(?:run|study|post|report|plan|eval|experiment|suite|set|split|subset|partition|fold|arm|branch|commit|url|link)(?:_(?:id|name|key))?$/;
const SPLIT_FIELD = /^(?:split|set|subset|partition|suite|fold|pool|visibility|source)$/;
const FLAG_FIELD = /^(?:is_)?(?:blind|held_?out|hold_?out|sealed)$/;
const KEY_ONLY = /^(?:expected|expect|gold|golden|truth|ground_truth|oracle|answers?|answer_key)$|^(?:expected|gold|golden|true|truth|ground_truth|correct|reference|target|answer)_(?:verdict|label|class|answer|outcome|result|decision|grade|status|value|category|choice|action)s?$/;
const ANSWER = /(?:^|_)(?:verdict|label|class|answer)s?$/;
const WITHHELD = /^(?:|[-–—?.…]+|n\/?a|tbd|null|\[?(?:withheld|redacted|hidden|sealed|removed)\]?)$/i;
const VERDICT = /^(?:pass|fail|yes|no|true|false|good|bad|accept|reject|block|clear)(?:ed)?$/i;

const plain = (v: unknown) => String(v ?? "").trim().replace(/^\[([^\]]+)\]\([^)]*\)$/, "$1").replace(/^[`*_"' ]+|[`*"' ]+$/g, "");
const fieldName = (k: string) => plain(k).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const filled = (v: unknown): boolean => (v !== null && typeof v === "object" ? Object.values(v).some(filled) : !WITHHELD.test(plain(v)));
const isKeyOnly = (k: string) => KEY_ONLY.test(fieldName(k));
const isAnswer = (k: string) => isKeyOnly(k) || ANSWER.test(fieldName(k));

/** Whether a value names one blind case: "WS9-BLIND-V1-03" does; "held-out", "blind panel v2" and a dated post name do not. */
function blindId(value: unknown, field: string): boolean {
  if (typeof value !== "string" || GROUP_FIELD.test(fieldName(field))) return false;
  const v = plain(value).split("/").pop()!;
  if (v.length > 120 || !MARK.test(v) || /^\d{4}-\d{2}-\d{2}/.test(v)) return false;
  if (/\s/.test(v) && !(ID_FIELD.test(fieldName(field)) && /\d$/.test(v))) return false;
  return /[a-z0-9]/i.test(v.replace(MARK, "").replace(GENERIC, ""));
}

/** The answer fields a record publishes next to a blind case, or none. */
function judge(rec: Fields, ctx: Context): string[] {
  const keys = Object.keys(rec);
  const named = keys.find((k) => blindId(rec[k], k));
  const answers = keys.filter((k) => k !== named && isAnswer(k) && filled(rec[k]));
  if (named || ctx.id) return answers;
  if (!blindContext(rec, ctx) || !keys.some((k) => ID_FIELD.test(fieldName(k)) && !GROUP_FIELD.test(fieldName(k)) && filled(rec[k]))) return [];
  return answers.filter(isKeyOnly);
}

function blindContext(rec: Fields, ctx: Context): boolean {
  let blind = ctx.blind;
  for (const [k, v] of Object.entries(rec)) {
    if (SPLIT_FIELD.test(fieldName(k)) && typeof v === "string") blind = MARK.test(v) || (blind && !DEV.test(v));
    if (FLAG_FIELD.test(fieldName(k)) && /^(?:true|yes|1)$/i.test(plain(v))) blind = true;
  }
  return blind;
}

function scanJson(root: unknown, ctx: Context, lineOf: (id: string) => number): Hit[] {
  const hits: Hit[] = [];
  const walk = (v: unknown, c: Context): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, c));
    if (v === null || typeof v !== "object") return;
    const rec = v as Fields;
    const named = Object.keys(rec).find((k) => blindId(rec[k], k));
    const caseKey = Object.keys(rec).find((k) => ID_FIELD.test(fieldName(k)));
    const id = named ? String(rec[named]) : c.id;
    const fields = judge(rec, c);
    if (fields.length) hits.push({ line: lineOf(id ?? String(rec[caseKey ?? ""] ?? "")), fields });
    const inner = { ...c, blind: blindContext(rec, c), id: fields.length ? undefined : id };
    for (const [k, x] of Object.entries(rec)) {
      if (fields.includes(k)) continue;
      const key = blindId(k, "id") && /\d[a-z]?$/i.test(k);
      if (key && (x === null || typeof x !== "object" ? filled(x) && (c.answerKey || VERDICT.test(plain(x))) : false)) hits.push({ line: lineOf(k), fields: [c.answerKey ?? "value"] });
      else walk(x, { blind: inner.blind || (MARK.test(k) && !DEV.test(k)), id: key ? k : inner.id, answerKey: isAnswer(k) ? k : undefined });
    }
    for (const k of fields) if (rec[k] !== null && typeof rec[k] === "object" && !id) walk(rec[k], { ...inner, answerKey: k });
  };
  walk(root, ctx);
  return hits;
}

function lineFinder(text: string, first: number): (id: string) => number {
  let at = 0;
  return (id) => {
    const quoted = JSON.stringify(id);
    let i = text.indexOf(quoted, at);
    if (i < 0) i = text.indexOf(quoted);
    if (i < 0) return first;
    at = i + quoted.length;
    return first + text.slice(0, i).split("\n").length - 1;
  };
}

type Row = { line: number; cells: string[] };

/** CSV records, each at the line it starts on. A quote opens a cell only at its start, and a quoted cell may hold commas and line breaks. */
export function csvRows(text: string, first: number): Row[] {
  const rows: Row[] = [];
  let line = first;
  let row: Row = { line, cells: [""] };
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") line++;
    if (quoted && ch === '"' && text[i + 1] === '"') row.cells[row.cells.length - 1] += text[i++];
    else if (ch === '"' && (quoted || !row.cells.at(-1)!.trim())) quoted = !quoted;
    else if (quoted || (ch !== "," && ch !== "\n")) row.cells[row.cells.length - 1] += ch;
    else if (ch === ",") row.cells.push("");
    else {
      rows.push(row);
      row = { line, cells: [""] };
    }
  }
  return [...rows, row];
}

function scanRows(header: string[], rows: Row[], ctx: Context): Hit[] {
  const headless = header.some((h) => blindId(h, "id"));
  return rows.flatMap(({ line, cells: row }) => {
    const rec: Fields = Object.fromEntries(row.map((c, i) => [headless ? (VERDICT.test(plain(c)) ? "verdict " : "column ") + (i + 1) : header[i] || "column " + (i + 1), c]));
    const fields = headless ? (row.some((c) => blindId(c, "id")) ? Object.keys(rec).filter((k) => k.startsWith("verdict ")) : []) : judge(rec, ctx);
    return fields.length ? [{ line, fields }] : [];
  });
}

const lineRows = (text: string, sep: string, first: number): Row[] => text.split(/\r?\n/).map((l, i) => ({ line: first + i, cells: l.split(sep) }));

/** CSV is read twice, as records and line by line, so a stray quote that swallows rows in one reading can't hide them in the other. */
function scanTable(text: string, sep: string, ctx: Context, first: number): Hit[] {
  if (sep !== ",") return tableHits(lineRows(text, sep, first), ctx);
  const hits = [...tableHits(csvRows(text, first), ctx), ...tableHits(lineRows(text.replaceAll('"', ""), sep, first), ctx)];
  return [...new Map(hits.map((h) => [h.line, h])).values()].sort((a, b) => a.line - b.line);
}

function tableHits(rows: Row[], ctx: Context): Hit[] {
  const lines = rows.filter((r) => r.cells.some((c) => c.trim())).map((r) => ({ ...r, comment: r.cells[0]!.startsWith("#") }));
  const start = lines.findIndex((l) => !l.comment);
  const body = lines[start];
  if (!body || body.cells.length < 2) return [];
  const above = lines[start - 1];
  const header = above && above.cells.length === body.cells.length ? above : body;
  const names = header.cells.map((c) => c.replace(/^#\s*/, ""));
  return scanRows(names, lines.filter((l) => !l.comment && (l !== header || names.some((h) => blindId(h, "id")))), ctx);
}

function scanMarkdown(text: string, path: string, ctx: Context): Hit[] {
  const lines = text.split(/\r?\n/);
  const row = (l: string) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
  const hits: Hit[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})\s*(\w*)/.exec(lines[i]!);
    if (fence) {
      const from = i + 1;
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence[1]!));
      const kind = /^(?:json|jsonl|ndjson|csv|tsv)$/i.test(fence[2]!) ? fence[2]!.toLowerCase() : "txt";
      hits.push(...scanText(lines.slice(from, i).join("\n"), path + "." + kind, ctx, from + 1));
    } else if (lines[i]!.includes("|") && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("|")) {
      const header = row(lines[i]!);
      const rows: Row[] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) rows.push({ line: i + 1, cells: row(lines[i]!) });
      i--;
      hits.push(...scanRows(header, rows, ctx));
    }
  }
  return hits;
}

const READ = /\.(?:json|jsonl|ndjson|csv|tsv|tab|txt|md|mdx|markdown)$|(?:^|\/)[^./]+$/i;

export function scanText(text: string, path: string, ctx?: Context, first = 1): Hit[] {
  const c = ctx ?? { blind: MARK.test(path) && !DEV.test(path.split("/").pop()!) };
  if (!READ.test(path) || text.includes("\0")) return [];
  if (!ctx && /\.(?:md|mdx|markdown)$/i.test(path)) return scanMarkdown(text, path, c);
  const lines = text.split(/\r?\n/);
  if (/\.json$/i.test(path)) {
    try {
      return scanJson(JSON.parse(text), c, lineFinder(text, first));
    } catch {}
  }
  if (/\.(?:json|jsonl|ndjson)$/i.test(path) || /^\s*[{[]/.test(text)) {
    return lines.flatMap((l, i) => {
      try {
        return scanJson(JSON.parse(l), c, () => first + i);
      } catch {
        return [];
      }
    });
  }
  return scanTable(text, /\.csv$/i.test(path) ? "," : "\t", c, first);
}

class ScanError extends Error {}

function git(args: string[], input?: string): Buffer {
  const r = spawnSync("git", args, { input, maxBuffer: 2 ** 31 - 1 });
  if (r.status !== 0) throw new ScanError("git " + args[0] + " failed: " + (r.stderr?.toString().trim().split("\n")[0] || r.error?.message || "exit " + r.status));
  return r.stdout;
}
const tryGit = (args: string[]) => spawnSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 31 - 1 });

type Blob = { blob: string; path: string };

/** Every file version the commits add that the excluded refs do not already hold, one that a later commit deletes included. */
function published(revs: string[]): Blob[] {
  const names = git(["rev-list", "--objects", "--no-object-names", ...revs]).toString().split("\n").filter(Boolean);
  if (!names.length) return [];
  const commits = git(["rev-list", ...revs]).toString().split("\n").filter(Boolean);
  const fresh = new Set(names);
  const out = new Map<string, Blob>();
  const raw = git(["diff-tree", "--stdin", "-r", "-m", "--root", "--no-renames", "--no-commit-id", "--raw", "--no-abbrev", "-z"], commits.join("\n") + "\n").toString().split("\0");
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , blob] = raw[i]!.split(" ");
    if (mode!.startsWith("100") && fresh.has(blob!)) out.set(blob + "\0" + raw[i + 1], { blob: blob!, path: raw[i + 1]! });
  }
  return [...out.values()];
}

function treeBlobs(commit: string): Blob[] {
  return git(["ls-tree", "-r", "-z", commit]).toString().split("\0").filter((l) => l.startsWith("100")).map((l) => ({ blob: l.slice(12, l.indexOf("\t")), path: l.slice(l.indexOf("\t") + 1) }));
}

function scanBlobs(all: Blob[]): Finding[] {
  const list = all.filter((b) => READ.test(b.path));
  if (!list.length) return [];
  const data = git(["cat-file", "--batch"], list.map((b) => b.blob).join("\n") + "\n");
  let at = 0;
  return list.flatMap((b) => {
    const nl = data.indexOf(10, at);
    const [, type, size] = data.toString("utf8", at, nl).split(" ");
    if (type !== "blob") throw new ScanError("cannot read " + b.path + " (blob " + b.blob + ")");
    at = nl + 1 + Number(size) + 1;
    return scanText(data.toString("utf8", nl + 1, at - 1), b.path).map((h) => ({ ...b, ...h }));
  });
}

function waivers(base: string): Map<string, string> {
  const r = tryGit(["cat-file", "blob", base + ":" + ALLOW_FILE]);
  const rows = r.status === 0 ? r.stdout.split("\n").map((l) => l.split("\t")) : [];
  return new Map(rows.filter((f) => f[0] === RULE && f[3]?.trim()).map((f) => [f[1] + "\0" + f[2], f[3]!.trim()]));
}

function report(findings: Finding[], files: number, base: string): number {
  const allowed = waivers(base);
  const open = findings.filter((f) => !allowed.has(f.path + "\0" + f.blob));
  for (const key of new Set(findings.map((f) => f.path + "\0" + f.blob))) if (allowed.has(key)) console.log("blind-answers: waived " + key.split("\0")[0] + ": " + allowed.get(key));
  if (!open.length) {
    console.log("blind-answers: ok, " + files + " file versions checked");
    return 0;
  }
  for (const f of open.slice(0, 20)) console.error("E_BLIND_ANSWERS " + f.path + ":" + f.line + ": a blind, held-out or sealed case sits beside its answer (" + f.fields.map(plain).join(", ") + ")");
  if (open.length > 20) console.error("E_BLIND_ANSWERS and " + (open.length - 20) + " more lines");
  const files_ = [...new Map(open.map((f) => [f.path + f.blob, f])).values()];
  console.error(
    "This repo is public, so a push publishes these answers for good, even when a later commit deletes them.\n" +
      "Do this instead: keep the per-case file outside the repo, commit only counts and a sha256 digest, and rewrite the commit that\n" +
      "added it (git commit --amend or git rebase -i), since every commit in a push is public.\n" +
      "If publishing is deliberate, first land this line on main in " + ALLOW_FILE + ", in its own pull request, with your reason:\n" +
      files_.map((f) => "  " + [RULE, f.path, f.blob, "<reason>"].join("\t")).join("\n"),
  );
  return 2;
}

const HOOK_MARK = "# gstack-evals blind-answers hook, written by scripts/blind-answers.ts install";
const HOOK = `#!/bin/sh
${HOOK_MARK}
rule="$(git rev-parse --show-toplevel)/scripts/blind-answers.ts"
if [ ! -f "$rule" ]; then
  rule="$(git rev-parse --git-path blind-answers.ts)"
  git show refs/remotes/origin/main:scripts/blind-answers.ts > "$rule" 2>/dev/null || { echo "blind-answers: not checked, because neither this branch nor origin/main has scripts/blind-answers.ts" >&2; exit 0; }
fi
exec bun --no-env-file --config=/dev/null "$rule" --pre-push "$@"
`;

/** gstack's own pre-push hook runs pre-push.local first, so beside it this hook goes there. Any other hook is left alone. */
function install(): number {
  if (tryGit(["config", "core.hooksPath"]).stdout.trim()) {
    console.error("E_BLIND_SCAN the hook was not installed: core.hooksPath is set. Run `bun scripts/blind-answers.ts` before each push, or unset it and install again");
    return 2;
  }
  const dir = resolve(git(["rev-parse", "--git-path", "hooks"]).toString().trim());
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const gstack = read("pre-push").includes("gstack-redact-prepush");
  const name = gstack ? "pre-push.local" : "pre-push";
  const now = read(name);
  if (now && !now.includes(HOOK_MARK)) {
    console.error("E_BLIND_SCAN the hook was not installed: " + join(dir, name) + " is someone else's. Call `bun scripts/blind-answers.ts --pre-push \"$@\"` from it");
    return 2;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), HOOK);
  chmodSync(join(dir, name), 0o755);
  console.log("blind-answers: pre-push hook installed");
  return 0;
}

const USAGE = "E_USAGE usage: bun scripts/blind-answers.ts [install | --range <a>..<b> | --tree <commit> | --pre-push <remote> <url>] [--base <commit>]";

export function main(argv: string[]): number {
  let base = "refs/remotes/origin/main";
  const args = [...argv];
  const b = args.indexOf("--base");
  if (b >= 0) base = args.splice(b, 2)[1] ?? "";
  const [mode, value] = args;
  try {
    if (mode === "install" && args.length === 1) return install();
    let blobs: Blob[];
    if (!base) return console.error(USAGE), 2;
    if (!mode) blobs = published(["HEAD", "--not", "--remotes=origin"]);
    else if (mode === "--range" && args.length === 2 && /^[^-.][^ ]*[^.]\.\.[^.-][^ ]*$/.test(value!)) blobs = published([value!]);
    else if (mode === "--tree" && args.length === 2 && !value!.startsWith("-")) blobs = treeBlobs(value!);
    else if (mode === "--pre-push" && value) {
      // Tracking refs say what the fetch URL holds, so they count only when the push goes to that same URL.
      const known = tryGit(["remote", "get-url", value]).stdout.trim() === args[2];
      blobs = readFileSync(0, "utf8").split("\n").filter(Boolean).flatMap((l) => {
        const [, local, , remote] = l.split(" ");
        if (/^0+$/.test(local!)) return [];
        const has = !/^0+$/.test(remote!) && tryGit(["cat-file", "-e", remote + "^{commit}"]).status === 0;
        const not = [...(known ? ["--remotes=" + value] : []), ...(has ? [remote!] : [])];
        return published([local!, ...(not.length ? ["--not", ...not] : [])]);
      });
    } else return console.error(USAGE), 2;
    return report(scanBlobs(blobs), blobs.length, base);
  } catch (e) {
    if (!(e instanceof ScanError)) throw e;
    console.error("E_BLIND_SCAN " + e.message + ", so nothing here is known to be safe to push");
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
