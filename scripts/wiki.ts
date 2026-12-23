#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isStrict, report, type Problem } from "./check-report.ts";

export const KINDS = ["plan", "design", "research", "decision", "finding", "handoff", "report", "question"];
export const STATUSES = ["open", "done", "superseded", "answered"];
export const SECTIONS: Record<string, string[]> = {
  board: ["decision", "finding", "handoff", "report", "question"],
  plans: ["plan", "design"],
  research: ["research"],
};
const REQUIRED = ["id", "kind", "title", "summary", "author", "date", "status"];
const SCALARS = new Set([...REQUIRED, "model", "captain", "source"]);
const LISTS = new Set(["supersedes", "answers", "links", "attachments"]);
const NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PREREG_ID = /-prereg(?:-v?\d+)?$/i;
const PREREG_TITLE = /^preregistration\b/i;
const SUMMARY_MAX = 200;

export const SECRET_RULES: [string, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["sk-key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["stripe-key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["huggingface-token", /\bhf_[A-Za-z0-9]{30,}/],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["assigned-secret", /\b(?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-\/+=]{24,}/i],
];
export const SEALED_MARKER = /\bSEALED(?: [A-Z]+)*:/;

export type FrontMatter = Record<string, string | string[]>;
export type Entry = { id: string; section: string; path: string; bundle: boolean; fm: FrontMatter };
/** A file loadWiki could only warn about, or a folder with no README.md (dir), whose text is that of the .md files under it. checkPractices still reads both. */
export type Unread = { id: string; path: string; text: string; dir?: true };

function scalar(raw: string): string | null {
  const v = raw.trim();
  if (v.startsWith('"')) return /^"[^"\\]*"$/.test(v) ? v.slice(1, -1) : null;
  if (v.startsWith("'")) return /^'(?:[^']|'')*'$/.test(v) ? v.slice(1, -1).replaceAll("''", "'") : null;
  if (/^[[\]{}#&*!|>%@\x60,]/.test(v) || /^[-?:](?:\s|$)/.test(v)) return null;
  if (v.includes(": ") || v.includes(" #") || v.endsWith(":")) return null;
  return v;
}

function splitFlowList(inner: string): string[] | null {
  const parts: string[] = [];
  let quote = "";
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "'" && quote === "'" && inner[i + 1] === "'") i++;
      else if (ch === quote) quote = "";
    } else if ((ch === '"' || ch === "'") && inner.slice(start, i).trim() === "") {
      quote = ch;
    } else if (ch === ",") {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote) return null;
  parts.push(inner.slice(start));
  return parts;
}

export function parseFrontMatter(text: string): { fm: FrontMatter } | { error: string; line?: number } {
  if (text.includes("\r")) return { error: "use LF line endings" };
  const lines = text.split("\n");
  if (lines[0] !== "---") return { error: "no front matter: the file must start with a --- line", line: 1 };
  const close = lines.indexOf("---", 1);
  if (close < 0) return { error: "front matter is not closed by a --- line", line: 1 };
  const fm: FrontMatter = {};
  let listKey: string | null = null;
  let listIndent: string | null = null;
  for (let i = 1; i < close; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const unquotable = { error: "value is not a plain or quoted YAML string; quote it with double quotes", line: i + 1 };
    const item = line.match(/^((?:  )?)- (.*)$/);
    if (item) {
      if (!listKey) return { error: "list item without a list field above it", line: i + 1 };
      if (listIndent !== null && item[1] !== listIndent) return { error: "items of one list must share one indentation", line: i + 1 };
      listIndent = item[1];
      const v = scalar(item[2]);
      if (v === null) return unquotable;
      (fm[listKey] as string[]).push(v);
      continue;
    }
    const kv = line.match(/^([a-z_]+):(?: (.*))?$/);
    if (!kv) return { error: 'front matter lines are "key: value", "key: [a, b]", "key:" or "  - item"', line: i + 1 };
    const key = kv[1];
    const value = (kv[2] ?? "").trim();
    if (key in fm) return { error: 'duplicate field "' + key + '"', line: i + 1 };
    listKey = null;
    listIndent = null;
    if (value === "") {
      fm[key] = [];
      listKey = key;
    } else if (value.startsWith("[")) {
      if (!value.endsWith("]")) return { error: "inline list must end with ]", line: i + 1 };
      const parts = splitFlowList(value.slice(1, -1));
      if (!parts) return { error: "inline list has an unclosed quote", line: i + 1 };
      const items: string[] = [];
      for (const part of parts.length === 1 && parts[0].trim() === "" ? [] : parts) {
        if (part.trim() === "") return { error: "inline list has an empty item", line: i + 1 };
        const v = scalar(part);
        if (v === null || (!/^\s*["']/.test(part) && /[[\]{}]/.test(v))) return unquotable;
        items.push(v);
      }
      fm[key] = items;
    } else {
      const v = scalar(value);
      if (v === null) return unquotable;
      fm[key] = v;
    }
  }
  return { fm };
}

const str = (e: Entry, k: string) => (typeof e.fm[k] === "string" ? (e.fm[k] as string) : "");
const list = (e: Entry, k: string) => (Array.isArray(e.fm[k]) ? (e.fm[k] as string[]) : []);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** A file's bytes, or null when it cannot be opened, such as a link to nothing. scanText blocks on every such file. */
function tryRead(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}
const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const rel = prefix ? prefix + "/" + name : name;
      return isDir(join(dir, name)) ? filesUnder(join(dir, name), rel) : [rel];
    });
}

export function loadWiki(root: string): { entries: Entry[]; unread: Unread[]; problems: Problem[] } {
  const wiki = join(root, "wiki");
  const entries: Entry[] = [];
  const unread: Unread[] = [];
  const problems: Problem[] = [];
  if (!existsSync(wiki)) return { entries, unread, problems: [{ file: "wiki", message: "no wiki/ folder", severity: "block" }] };
  const text = (path: string) => tryRead(join(root, path))?.toString("utf8") ?? "";
  const read = (section: string, id: string, path: string, bundle: boolean) => {
    const parsed = parseFrontMatter(text(path));
    if ("error" in parsed) {
      problems.push({ file: path, line: parsed.line, message: parsed.error, severity: "warn" });
      unread.push({ id, path, text: text(path) });
    } else entries.push({ id, section, path, bundle, fm: parsed.fm });
  };
  const keep = (rel: string) => {
    const parts = rel.split("/");
    if (!isDir(join(root, rel))) {
      unread.push({ id: parts.at(parts.at(-1) === "README.md" ? -2 : -1)!.replace(/\.[^.]*$/, ""), path: rel, text: text(rel) });
      return;
    }
    if (!existsSync(join(root, rel, "README.md"))) unread.push({ id: parts.at(-1)!, path: rel, text: filesUnder(join(root, rel), rel).filter((f) => f.endsWith(".md")).map(text).join("\n"), dir: true });
    for (const name of readdirSync(join(root, rel)).sort()) keep(rel + "/" + name);
  };
  const stray = (rel: string, message: string) => {
    problems.push({ file: rel, message, severity: "warn" });
    keep(rel);
  };
  for (const name of readdirSync(wiki).sort()) {
    if (name === "README.md" || name === "INDEX.md") continue;
    const rel = "wiki/" + name;
    if (name === "edits" && isDir(join(wiki, name))) {
      for (const item of readdirSync(join(wiki, name)).sort()) {
        if (!item.endsWith(".tsv") || isDir(join(wiki, name, item))) stray(rel + "/" + item, "unexpected file: wiki/edits/ holds only <name>.tsv waiver files");
      }
      continue;
    }
    if (!(name in SECTIONS) || !isDir(join(wiki, name))) {
      stray(rel, "unexpected file: wiki/ holds README.md, INDEX.md, board/, plans/, research/ and edits/");
      continue;
    }
    for (const item of readdirSync(join(wiki, name)).sort()) {
      const itemRel = rel + "/" + item;
      if (isDir(join(root, itemRel))) {
        if (existsSync(join(root, itemRel, "README.md"))) read(name, item, itemRel + "/README.md", true);
        else stray(itemRel, "bundle has no README.md");
      } else if (item.endsWith(".md")) {
        read(name, item.slice(0, -3), itemRel, false);
      } else {
        stray(itemRel, "unexpected file: a post is <id>.md or a bundle <id>/README.md");
      }
    }
  }
  return { entries, unread, problems };
}

const realDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().startsWith(s);

function checkEntry(root: string, e: Entry, problems: Problem[]) {
  const p = (message: string) => problems.push({ file: e.path, message, severity: "warn" });
  for (const k of Object.keys(e.fm)) if (!SCALARS.has(k) && !LISTS.has(k)) p('unknown field "' + k + '"');
  for (const k of REQUIRED) if (!str(e, k)) p('missing required field "' + k + '"');
  for (const k of SCALARS) if (k in e.fm && typeof e.fm[k] !== "string") p('"' + k + '" takes one value, not a list');
  for (const k of LISTS) if (k in e.fm && !Array.isArray(e.fm[k])) p('"' + k + '" takes a list');
  const kind = str(e, "kind");
  const status = str(e, "status");
  const date = str(e, "date");
  if (str(e, "id") && str(e, "id") !== e.id) p('id "' + str(e, "id") + '" must equal the ' + (e.bundle ? "bundle folder" : "file") + ' name "' + e.id + '"');
  if (!NAME.test(e.id)) p('name "' + e.id + '" must be YYYY-MM-DD-<author>-<slug>, lowercase letters, digits and hyphens');
  if (kind && !KINDS.includes(kind)) p('kind "' + kind + '" is not one of ' + KINDS.join(", "));
  else if (kind && !SECTIONS[e.section].includes(kind)) {
    const home = Object.keys(SECTIONS).find((s) => SECTIONS[s].includes(kind));
    p("a " + kind + " belongs in wiki/" + home + "/, not wiki/" + e.section + "/");
  }
  if (status && !STATUSES.includes(status)) p('status "' + status + '" is not one of ' + STATUSES.join(", "));
  if (status === "answered" && kind !== "question") p('only a question can have status "answered"');
  if (date && !realDate(date)) p('date "' + date + '" is not a real YYYY-MM-DD date');
  if (date && str(e, "author") && !e.id.startsWith(date + "-" + slug(str(e, "author")) + "-")) {
    p('name must start with "' + date + "-" + slug(str(e, "author")) + '-" (date, then author)');
  }
  if (str(e, "summary").length > SUMMARY_MAX) p("summary is longer than " + SUMMARY_MAX + " characters");
  if (e.section === "board" && PREREG_TITLE.test(str(e, "title")) && !PREREG_ID.test(e.id) && evalKind(e) !== "results") {
    p('a preregistration in wiki/board/ must have an id ending in -prereg (or -prereg-v2 / -prereg-2), or live in wiki/plans/');
  }
  if (!e.bundle) {
    if (list(e, "attachments").length) p("only a bundle (<id>/README.md) can have attachments");
    return;
  }
  const dir = e.path.slice(0, -"/README.md".length);
  const listed = new Set<string>();
  for (const a of list(e, "attachments")) {
    const m = a.match(/^([0-9a-f]{64}) {2}(\S.*)$/);
    if (!m) {
      p('attachment "' + a + '" must be "<sha256>  <path>", as sha256sum prints it');
      continue;
    }
    const [, sha, rel] = m;
    listed.add(rel);
    if (rel.startsWith("/") || rel.split("/").includes("..") || rel === "README.md" || (existsSync(join(root, dir, rel)) && !statSync(join(root, dir, rel)).isFile())) {
      p('attachment path "' + rel + '" must be a file inside the bundle other than README.md');
      continue;
    }
    if (!existsSync(join(root, dir, rel))) {
      p('attachment "' + rel + '" is listed but missing');
      continue;
    }
    if (sha256(tryRead(join(root, dir, rel)) ?? Buffer.alloc(0)) !== sha) {
      p('attachment "' + rel + '" does not match its sha256');
    }
  }
  for (const rel of filesUnder(join(root, dir))) {
    if (rel !== "README.md" && !listed.has(rel)) p('file "' + rel + '" in the bundle is not listed in attachments');
  }
}

function checkLinks(entries: Entry[], problems: Problem[]) {
  const byId = new Map<string, Entry>();
  for (const e of entries) {
    const first = byId.get(e.id);
    if (first) problems.push({ file: e.path, message: 'duplicate id "' + e.id + '" (also ' + first.path + ")", severity: "warn" });
    else byId.set(e.id, e);
  }
  const named = { supersedes: new Set<string>(), answers: new Set<string>() };
  for (const e of entries) {
    for (const field of ["supersedes", "answers"] as const) {
      for (const target of list(e, field)) {
        named[field].add(target);
        const t = byId.get(target);
        if (target === e.id) problems.push({ file: e.path, message: field + " names the post itself", severity: "warn" });
        else if (!t) problems.push({ file: e.path, message: field + ' names "' + target + '", which does not exist', severity: "warn" });
        else if (field === "supersedes" && str(t, "status") !== "superseded") {
          problems.push({ file: t.path, message: 'status must be "superseded": ' + e.id + " supersedes it", severity: "warn" });
        } else if (field === "answers" && str(t, "kind") !== "question") {
          problems.push({ file: e.path, message: 'answers names "' + target + '", which is a ' + str(t, "kind") + ", not a question", severity: "warn" });
        } else if (field === "answers" && str(t, "status") !== "answered") {
          problems.push({ file: t.path, message: 'status must be "answered": ' + e.id + " answers it", severity: "warn" });
        }
      }
    }
  }
  for (const e of entries) {
    if (str(e, "status") === "superseded" && !named.supersedes.has(e.id)) problems.push({ file: e.path, message: 'status is "superseded" but no post supersedes it', severity: "warn" });
    if (str(e, "status") === "answered" && !named.answers.has(e.id)) problems.push({ file: e.path, message: 'status is "answered" but no post answers it', severity: "warn" });
  }
}

export function sealedMarkers(root: string): string[] {
  const path = join(root, ".gstack", "pregate.json");
  if (!existsSync(path)) return [];
  const markers = JSON.parse(readFileSync(path, "utf8"))?.sealed?.answer_markers;
  return Array.isArray(markers) ? markers.filter((m: unknown) => typeof m === "string" && m !== "") : [];
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const isText = (bytes: Buffer) => {
  try {
    UTF8.decode(bytes);
  } catch {
    return false;
  }
  return !bytes.includes(0);
};

function scanText(root: string, entries: Entry[], markers: string[], problems: Problem[]) {
  const patterns: RegExp[] = [];
  for (const m of markers) {
    try {
      patterns.push(new RegExp(m));
    } catch {
      problems.push({ file: ".gstack/pregate.json", message: "sealed.answer_markers holds a pattern that does not compile: " + JSON.stringify(m), severity: "block" });
    }
  }
  const pinned = new Set(entries.filter((e) => e.bundle).flatMap((e) => list(e, "attachments").map((a) => a.replace("  ", "  " + e.path.slice(0, -"README.md".length)))));
  for (const rel of filesUnder(join(root, "wiki"), "wiki")) {
    const unscanned = (why: string) => problems.push({ file: rel, message: why + ", so it was not scanned for secrets and sealed markers", severity: "block" });
    const bytes = tryRead(join(root, rel));
    if (!bytes) {
      unscanned("cannot be opened");
      continue;
    }
    if (!isText(bytes) && !pinned.has(sha256(bytes) + "  " + rel)) unscanned("is not UTF-8 text");
    const lines = bytes.toString("utf8").split("\n");
    lines.forEach((line, i) => {
      for (const [rule, re] of SECRET_RULES) if (re.test(line)) problems.push({ file: rel, line: i + 1, message: "possible secret (" + rule + "); remove it and rotate the key if it was real", severity: "block" });
      if (SEALED_MARKER.test(line) || patterns.some((re) => re.test(line))) problems.push({ file: rel, line: i + 1, message: "sealed marker: sealed material never goes in wiki/", severity: "block" });
    });
  }
}

/** The post without its first status line, and that line. A second status line is never the status, so changing one is an edit. */
const splitStatus = (text: string) => {
  const lines = text.split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const at = lines.findIndex((l, i) => i > 0 && i < close && l.startsWith("status:"));
  return { rest: lines.filter((_, i) => i !== at).join("\n"), status: lines[at] };
};
/** Whether a merged post changed in anything but its status, or its status line became something other than a status. */
const postEdited = (before: string, now: string) => {
  const [a, b] = [splitStatus(before), splitStatus(now)];
  return a.rest !== b.rest || (a.status !== b.status && !STATUSES.includes(scalar(b.status?.slice("status:".length) ?? "") ?? ""));
};

const isEntryPath = (path: string) => {
  const parts = path.split("/");
  return (parts.length === 3 && parts[2].endsWith(".md")) || (parts.length === 4 && parts[3] === "README.md");
};

const DIGEST = /^[0-9a-f]{64}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const attachmentNames = (bytes: Buffer) => {
  const parsed = parseFrontMatter(bytes.toString("utf8"));
  if ("error" in parsed || typeof parsed.fm.attachments === "string") return null;
  return (parsed.fm.attachments ?? []).map((a) => a.replace(/^[0-9a-f]{64} {2}/, "")).sort().join("\n");
};

export function checkImmutable(root: string, baseFiles: Map<string, Buffer>, problems: Problem[]) {
  const merged = new Set<string>();
  for (const [path, bytes] of baseFiles) if (path.startsWith("wiki/edits/")) for (const line of bytes.toString("utf8").split("\n")) merged.add(line.split("\t").slice(0, 3).join("\t"));
  const waived = new Set<string>();
  const baseAttachments = (readme: string) => {
    const dir = readme.slice(0, -"README.md".length);
    return attachmentNames(baseFiles.get(readme)!) ?? [...baseFiles.keys()].filter((f) => f.startsWith(dir) && f !== readme).map((f) => f.slice(dir.length)).sort().join("\n");
  };
  const edits = join(root, "wiki", "edits");
  for (const name of existsSync(edits) && statSync(edits).isDirectory() ? readdirSync(edits).sort() : []) {
    if (!name.endsWith(".tsv") || statSync(join(edits, name)).isDirectory()) continue;
    readFileSync(join(edits, name), "utf8").split("\n").forEach((line, i) => {
      if (line === "") return;
      const p = (message: string) => problems.push({ file: "wiki/edits/" + name, line: i + 1, message, severity: "block" });
      const f = line.split("\t");
      if (f.length !== 4) p("a waiver row is four tab-separated fields: path, sha256 before, sha256 after, reason");
      else if (!DIGEST.test(f[1]) || !DIGEST.test(f[2])) p("a waiver digest must be 64 lowercase hex characters");
      else if (!f[3].trim()) p("a waiver row needs a reason");
      else if (merged.has(f.slice(0, 3).join("\t"))) return;
      else if (!baseFiles.has(f[0])) p('waiver path "' + f[0] + '" is not a merged file at the base');
      else if (!(f[0].split("/")[1] in SECTIONS) || !f[0].endsWith(".md")) p('waiver path "' + f[0] + '" is not a markdown file in a wiki section; a row may waive a post, a bundle README.md or a .md attachment');
      else if (sha256(baseFiles.get(f[0])!) !== f[1] || !existsSync(join(root, f[0])) || sha256(readFileSync(join(root, f[0]))) !== f[2]) p('waiver row for "' + f[0] + '" matches no edit in this change: before must be its sha256 at the base and after its sha256 now');
      else if (f[0].split("/").length === 4 && f[0].endsWith("/README.md") && baseAttachments(f[0]) !== attachmentNames(readFileSync(join(root, f[0])))) p('waiver row for "' + f[0] + "\" changes the bundle's attachment names; a waived README keeps the attachments it had at the base");
      else waived.add(f.slice(0, 3).join("\t"));
    });
  }
  for (const [path, before] of baseFiles) {
    const abs = join(root, path);
    if (!existsSync(abs)) {
      problems.push({ file: path, message: "merged file was removed or renamed; merged posts are permanent (supersede instead)", severity: "block" });
      continue;
    }
    const now = readFileSync(abs);
    const changed = isEntryPath(path) ? postEdited(before.toString("utf8"), now.toString("utf8")) : !before.equals(now);
    if (changed && !waived.has([path, sha256(before), sha256(now)].join("\t"))) problems.push({ file: path, message: "merged post was edited; only its status may change (write a new post that supersedes it)", severity: "block" });
  }
}

export type EvalKind = "prereg" | "quick-look" | "results";

const kindOf = (id: string, title: string): EvalKind | null => {
  if (/-results(?:-v?\d+)?$/i.test(id)) return "results";
  if (/-quick-look$/i.test(id) || /^quick look\b/i.test(title)) return "quick-look";
  if (PREREG_ID.test(id) || PREREG_TITLE.test(title)) return "prereg";
  return null;
};
export const evalKind = (e: Entry): EvalKind | null => kindOf(e.id, str(e, "title"));

function bodyLines(text: string): string[] {
  const lines = text.split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  let fence = "";
  let comment = false;
  const visible = (l: string) => {
    let kept = "";
    let i = 0;
    while (i < l.length) {
      if (l.startsWith("<!--", i)) {
        const end = l.indexOf("-->", i + 4);
        if (end < 0) {
          comment = true;
          return kept;
        }
        i = end + 3;
        continue;
      }
      const run = l.slice(i).match(/^`+/)?.[0];
      if (!run) {
        kept += l[i++];
        continue;
      }
      const closer = new RegExp("(?<!`)" + run + "(?!`)", "g");
      closer.lastIndex = i + run.length;
      const shut = closer.exec(l);
      const stop = shut ? shut.index + run.length : i + run.length;
      kept += l.slice(i, stop);
      i = stop;
    }
    return kept;
  };
  return lines.slice(close + 1).flatMap((l) => {
    const f = l.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = "";
      return [];
    }
    if (comment) {
      const end = l.indexOf("-->");
      if (end < 0) return [];
      comment = false;
      return [visible(l.slice(end + 3))];
    }
    if (f && !(f[1][0] === "`" && f[2].includes("`"))) {
      fence = f[1];
      return [];
    }
    return [visible(l)];
  });
}

/** A "## <name>" heading, optionally numbered, with an optional (note) after it and optional closing hashes. */
const sectionHead = (name: string) => new RegExp("^## +(?:\\d+[.)]? +)?" + name + "(?: *\\(.*\\))?(?: +#+)? *$", "i");

function sectionLines(lines: string[], name: string): string[] | null {
  const head = sectionHead(name);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
}

function labelled(lines: string[], name: string): string[] {
  const re = new RegExp("^(?:[-*] )?" + name + ": *(.*)$", "i");
  return lines.flatMap((l) => {
    const m = l.match(re);
    return m ? [m[1].trim()] : [];
  });
}

function tableRows(lines: string[]): string[][] {
  const rows: string[][] = [];
  let inBody = false;
  for (const l of lines) {
    if (!l.startsWith("|")) inBody = false;
    else if (/^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(l)) inBody = true;
    else if (inBody) rows.push(l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim()));
  }
  return rows;
}

const dollars = (s: string | undefined) => {
  if ((s ?? "").split("$").length !== 2 || ((s ?? "").match(/\d[\d,.]*/g) ?? []).length !== 1) return null;
  const m = (s ?? "").match(/\$ *(\d[\d,]*(?:\.\d+)?)([km])?(?![\d.,]*(?:[a-z]|\s+(?:[km]|thousand|million|billion)\b))/i);
  return m ? Number(m[1].replaceAll(",", "")) * (m[2] ? (m[2].toLowerCase() === "k" ? 1e3 : 1e6) : 1) : null;
};
const labOf = (model: string) => {
  const parts = model.toLowerCase().split("/").filter(Boolean);
  const lab = (parts[0] === "openrouter" && parts.length > 2 ? parts[1] : parts[0]) ?? "";
  return lab === "xai" ? "x-ai" : lab;
};
const blank = (s: string | undefined) => !s || /^(?:-|none|n\/a)$/i.test(s.trim());
const HOW = " (wiki/README.md, Eval plans and results, gives the format)";

const MORE_LABELS_FROM = "2026-11-22";
const LABELS_BY_FROM = "2026-11-26";
const FAMILY_WEIGHTED_FROM = "2026-11-30";
const AMENDED_R138_FROM = "2026-12-01";
export const ASTRA_63_FROM = "2026-12-11";
export const OPUS_56_FROM = "2026-12-24";
const PANEL = ["gemini-4-neon", "gemini-4-carbon", "gpt-6.3-astra", "claude-opus-5-6"];
const ASTRA_63_PANEL = ["gemini-4-neon", "gemini-4-carbon", "gpt-6.3-astra", "claude-opus-5-5"];
const LEGACY_PANEL = ["gemini-4-neon", "gemini-4-carbon", "gpt-6.2-astra", "claude-opus-5-5"];
const PANEL_FAMILIES: Record<string, string> = {
  "gemini-4-neon": "google",
  "gemini-4-carbon": "google",
  "gpt-6-3-astra": "openai",
  "gpt-6-2-astra": "openai",
  "claude-opus-5-5": "anthropic",
  "claude-opus-5-6": "anthropic",
};
const PANEL_BACKUPS: { id: string; family: string }[] = [
  { id: "grok-4.7", family: "x-ai" },
  { id: "deepseek-v4-pro", family: "deepseek" },
  { id: "muse-spark-1.3", family: "meta" },
];

/**
 * A new preregistration's rules. The ones that limit spending block. So do the four no later step is sure to catch before a
 * judged number is published: a judge from another lab than the models it scores, a labeller from another lab than the
 * judge, enough labelled outputs, and enough agreement. Whatever would leave the judge, count or kappa unread blocks too.
 * The rest warn.
 */
function checkPrereg(lines: string[], date: string, block: (message: string) => void, warn: (message: string) => void) {
  const decision = sectionLines(lines, "Decisions?");
  if (!decision) warn('practice 1: no "## Decision" section naming what we do for each way the result could come out' + HOW);
  else {
    const outcomes = decision.filter((l) => /^[-*] If \S.*?: \S/.test(l)).length + tableRows(decision).filter((r) => r.filter((c) => c).length >= 2).length;
    if (outcomes < 2) warn('practice 1: "## Decision" names ' + outcomes + ' outcome(s); give at least two, as "- If <outcome>: <what we do>" lines or table rows' + HOW);
  }

  const judge = sectionLines(lines, "Judge check");
  const judges = judge ? labelled(judge, "Judge") : [];
  if (lines.filter((l) => sectionHead("Judge check").test(l)).length > 1 && lines.some((l) => /^(?:[-*] )?(?:\*\*|__)?Labels by(?:\*\*|__)?:(?:\*\*|__)?[ \t]*[`*_]*panel[`*_]*\.?[ \t]*$/i.test(l)))
    block('practice 5: "Labels by: panel" needs one "## Judge check" section; a second judge needs its own preregistration or a judge from outside the panel' + HOW);
  const emptyJudge = (j: string) => blank(j) && !/^none$/i.test(j);
  const hasJudge = judges.some((j) => !blank(j));
  if (!judge) block('practice 5: no "## Judge check" section; write "Judge: none" there when no model judge scores the run' + HOW);
  else if (!judges.length) block('practice 5: "## Judge check" has no "Judge:" line; write "Judge: none" when no model judge scores the run' + HOW);
  if (judges.some(emptyJudge)) block('practice 5: "Judge:" line is empty; write "Judge: none" or "<lab>/<model> scores <lab>/<model>"' + HOW);
  if (judge && hasJudge) {
    const knownPanelModels: { id: string; family: string }[] = [
      ...[...new Set([...PANEL, ...ASTRA_63_PANEL, ...LEGACY_PANEL])].map((id) => ({ id, family: PANEL_FAMILIES[id.replaceAll(".", "-")]! })),
      ...PANEL_BACKUPS,
    ];
    for (const j of judges.filter((j) => !emptyJudge(j))) {
      const m = j.match(/^(\S+\/\S+) scores (.+)$/);
      if (!m) {
        block('practice 5: judge line "' + j + '" must read "<lab>/<model> scores <lab>/<model>[, ...]"' + HOW);
        continue;
      }
      const judgeId = m[1];
      const judgeParts = judgeId.toLowerCase().split("/");
      const judgeLab = labOf(judgeId);
      const hasEmptyInner = judgeParts.some((seg) => !seg);
      const hasMissingModel = judgeParts[0] === "openrouter" ? judgeParts.length < 3 || !judgeParts[2] : judgeParts.length < 2 || !judgeParts[1];
      const labSegment = (judgeParts[0] === "openrouter" && judgeParts.length > 2 ? judgeParts[1] : judgeParts[0]) ?? "";
      if (
        hasEmptyInner ||
        hasMissingModel ||
        labSegment.includes(":") ||
        (judgeParts[0] ?? "").includes(":") ||
        !/^[a-z0-9][a-z0-9-]*$/.test(judgeLab) ||
        judgeLab === "openrouter"
      ) {
        block('practice 5: judge "' + judgeId + '" must be written <lab>/<model> (or openrouter/<lab>/<model>), not a price id' + HOW);
      } else {
        const nonEmpty = judgeParts.filter(Boolean);
        const modelSeg = nonEmpty[0] === "openrouter" && nonEmpty.length > 2 ? nonEmpty[2] : nonEmpty[1];
        const bareJudge = (modelSeg ?? "").replace(/[:@].*$/, "").replaceAll(".", "-");
        for (const known of knownPanelModels) {
          const kn = known.id.replaceAll(".", "-");
          const sameKnown = bareJudge === kn || (bareJudge.startsWith(kn) && /^(?:-(?:\d{3,8}|\d{2}-\d{2}|preview|latest|exp))+$/.test(bareJudge.slice(kn.length)));
          if ((sameKnown || bareJudge.startsWith(kn + "-")) && known.family !== judgeLab) {
            block('practice 5: judge "' + judgeId + '" names panel model ' + known.id + ", whose provider lab is " + known.family + ", not " + judgeLab + HOW);
            break;
          }
        }
      }
      for (const scored of m[2].split(",").map((s) => s.trim())) {
        if (!/^\S+\/\S+$/.test(scored)) block('practice 5: scored model "' + scored + '" must be written <lab>/<model>' + HOW);
        else if (labOf(scored) === judgeLab) block('practice 5: judge "' + j.split(" ")[0] + '" is from the same model family as "' + scored + '" it scores; use a judge from another lab');
      }
    }
    const labels = Number(labelled(judge, "Labelled outputs")[0]?.replaceAll(",", "").match(/^\d+/)?.[0] ?? NaN);
    const later = date >= MORE_LABELS_FROM;
    const floor = later ? 100 : 40;
    const why = later ? "the plan is dated " + MORE_LABELS_FROM + " or later (plans dated earlier need 40)" : "the plan is dated before " + MORE_LABELS_FROM + " (plans dated " + MORE_LABELS_FROM + " or later need 100)";
    if (!(labels >= floor)) block('practice 5: "Labelled outputs:" must give at least ' + floor + " labelled outputs for the judge check, because " + why + HOW);
    const kappa = Number(labelled(judge, "Kappa at least")[0]?.match(/^\d*\.?\d+/)?.[0] ?? NaN);
    if (!(kappa >= 0.6)) block('practice 5: "Kappa at least:" must be 0.6 or more' + HOW);
    if (!/^per arm\b/i.test(labelled(judge, "Errors read")[0] ?? "")) warn('practice 5: "Errors read: per arm" is missing; the judge\'s errors are read per arm, not pooled' + HOW);
    const labelsBy = judge.flatMap((l) => l.match(/^(?:[-*] )?(?:\*\*|__)?Labels by(?:\*\*|__)?:(?:\*\*|__)? *(.*)$/i)?.slice(1) ?? []);
    const by = labelsBy.length === 1 ? labelsBy[0].trim().replace(/^[`*_]+|[`*_]+$/g, "").replace(/\.$/, "").toLowerCase() : "";
    const labellers: Record<string, string> = { "gemini-4-neon": "google", "grok-4.7": "x-ai", "kimi-k3.1-pro": "moonshotai" };
    const labellerLab = labellers[by] ?? (by.includes("/") ? labOf(by) : knownPanelModels.find((m) => m.id.replaceAll(".", "-") === by.replaceAll(".", "-"))?.family);
    const sharesJudgeLab = judges.some((j) => / scores /.test(j) && labOf(j.split(" ")[0]) === labellerLab);
    const labellerRule = sharesJudgeLab ? block : warn;
    if ((date >= LABELS_BY_FROM || labelsBy.length) && !/^(?:people|construction|rule|panel)$/.test(by) && !Object.hasOwn(labellers, by))
      labellerRule('practice 5: write one "Labels by:" line that says only people, construction (each label is fixed by how its item was built), rule (a deterministic rule computes it), panel (the R131 model panel, with its "Panel:" and "Panel vote:" lines), or for code labels the bare model id of the third-model labeller (gemini-4-neon, or grok-4.7 or kimi-k3.1-pro where wiki/README.md allows), and put any detail on a "Label notes:" line; other labels a model made, settled or agreed on are not a label set' + HOW);
    const field = (name: string) => judge.flatMap((l) => l.match(new RegExp("^(?:[-*] )?(?:\\*\\*|__)?" + name + "(?:\\*\\*|__)?:(?:\\*\\*|__)? *(.*)$", "i"))?.slice(1) ?? []).map((v) => v.trim());
    const bare = (v: string) => v.replace(/^[`*_]+|[`*_]+$/g, "").replace(/\.$/, "").trim().toLowerCase();
    if (by === "panel") {
      const same = (id: string) => id.replaceAll(".", "-");
      const judgeModels = judges.flatMap((j) => j.match(/^(\S+\/\S+) scores /)?.slice(1) ?? []);
      const panels = field("Panel");
      const members = panels.length === 1 ? bare(panels[0]).split(",").map((m) => same(bare(m))) : [];
      const checkAmended = (): string[] => {
        const errs: string[] = [];
        const excludedLabs = new Set<string>(judgeModels.map(labOf));
        const excludes = field("Panel exclude");
        if (excludes.length > 1) errs.push('practice 5: "Panel exclude:" may appear at most once' + HOW);
        else if (excludes.length === 1) {
          const knownPanelFamilies = new Set([...Object.values(PANEL_FAMILIES), ...PANEL_BACKUPS.map((b) => b.family)]);
          const parts = excludes[0].split(",");
          for (const rawPart of parts) {
            const cleaned = bare(rawPart);
            const hasBadSlash = cleaned.includes("/") && cleaned.split("/").some((s) => !s);
            const fam = cleaned.includes("/") ? labOf(cleaned) : cleaned === "xai" ? "x-ai" : cleaned;
            if (hasBadSlash || !/^[a-z0-9][a-z0-9-]*$/.test(fam) || fam === "openrouter" || !knownPanelFamilies.has(fam)) {
              errs.push('practice 5: "Panel exclude:" must list known panel provider families (' + [...knownPanelFamilies].join(", ") + ")" + HOW);
              break;
            }
            excludedLabs.add(fam);
          }
        }
        const activePanel = date >= OPUS_56_FROM ? PANEL : date >= ASTRA_63_FROM ? ASTRA_63_PANEL : LEGACY_PANEL;
        const coreWant = activePanel.filter((m) => !excludedLabs.has(PANEL_FAMILIES[same(m)]!));
        const coreFamilies = new Set(coreWant.map((m) => PANEL_FAMILIES[same(m)]!));
        const backupsNeeded = Math.max(0, 3 - coreFamilies.size);
        const eligibleBackups = PANEL_BACKUPS.filter((b) => !excludedLabs.has(b.family) && !coreFamilies.has(b.family));
        if (coreFamilies.size + eligibleBackups.length < 3) {
          errs.push('practice 5: "Labels by: panel" needs at least three distinct provider families once excluded families sit out; reduce exclusions or label with people' + HOW);
        } else {
          const want = [...coreWant, ...eligibleBackups.slice(0, backupsNeeded).map((b) => b.id)];
          const wantSame = want.map(same);
          const ok =
            panels.length === 1 &&
            members.length === wantSame.length &&
            new Set(members).size === members.length &&
            wantSame.every((m) => members.includes(m));
          if (!ok) {
            errs.push(
              'practice 5: "Labels by: panel" needs one "Panel:" line naming exactly ' +
                want.join(", ") +
                ", covering at least three distinct provider families after excluding " +
                ([...excludedLabs].join(", ") || "none") +
                HOW,
            );
          }
        }
        return errs;
      };
      if (date >= AMENDED_R138_FROM || field("Panel exclude").length > 0) {
        for (const err of checkAmended()) warn(err);
      } else {
        const judgeIds = judgeModels.map((m) => same((m.toLowerCase().split("/").filter(Boolean).pop() ?? "").replace(/[:@].*$/, "")));
        const member = (j: string, m: string) => j === same(m) || (j.startsWith(same(m)) && /^(?:-(?:\d{3,8}|\d{2}-\d{2}|preview|latest|exp))+$/.test(j.slice(m.length)));
        for (const j of judgeIds)
          for (const m of LEGACY_PANEL.filter((m) => !member(j, m) && j.startsWith(same(m) + "-")))
            warn('practice 5: judge "' + j + '" has an id that starts with panel member ' + m + "'s but is not that model or a dated or tagged id of it; name the judge by its exact model id" + HOW);
        const want = LEGACY_PANEL.filter((m) => !judgeIds.some((j) => member(j, m)));
        if (want.length < 3) warn('practice 5: "Labels by: panel" needs at least three panel members once each judge sits out; use a judge from outside the panel, or label with people' + HOW);
        else if (members.length !== want.length || new Set(members).size !== members.length || members.some((m) => !want.map(same).includes(m)))
          warn('practice 5: "Labels by: panel" needs one "Panel:" line naming exactly ' + want.join(", ") + ", the R131 panel (" + LEGACY_PANEL.join(", ") + ") less the judge's own model" + HOW);
      }
      const vote = field("Panel vote");
      const voteVal = vote.length === 1 ? bare(vote[0]) : "";
      if (date >= FAMILY_WEIGHTED_FROM) {
        if (voteVal !== "family-weighted majority")
          warn('practice 5: "Labels by: panel" needs one "Panel vote: family-weighted majority" line (R138, 1.0 vote per provider family; plans dated before ' + FAMILY_WEIGHTED_FROM + ' may use "Panel vote: majority")' + HOW);
      } else if (voteVal !== "majority" && voteVal !== "family-weighted majority") {
        warn('practice 5: "Labels by: panel" needs one "Panel vote: majority" line' + HOW);
      }
    }
    if (Object.hasOwn(labellers, by)) {
      const judged = judges.filter((j) => !emptyJudge(j)).flatMap((j) => j.match(/^(\S+\/\S+) scores (.+)$/)?.slice(1) ?? []);
      const labs = new Set(judged.flatMap((x, i) => (i % 2 ? x.split(",") : [x]).map((m) => labOf(m.trim()))));
      const geminiJudges = judged
        .filter((m, i) => i % 2 === 0 && labOf(m) === "google")
        .map((m) => (m.toLowerCase().split("/").pop() ?? "").replace(/[:@].*$/, ""))
        .filter((m) => /^gemini-/.test(m));
      const kind = field("Label kind");
      const fallback = field("Label fallback").map((v) => v.replace(/^[`*_]+|[`*_]+$/g, "").replace(/\.$/, "").trim().toLowerCase());
      const fb = fallback.length === 1 ? fallback[0].match(/^judge (\S+)$|^anchor-run (\S*\d\S*) failed$/) : null;
      if (kind.length !== 1 || !/^code$/i.test(kind[0].replace(/^[`*_]+|[`*_]+$/g, "").replace(/\.$/, "")))
        warn('practice 5: a model labeller needs one "Label kind: code" line; labels for anything other than code come from people' + HOW);
      if (labs.has(labellers[by]))
        labellerRule('practice 5: "Labels by: ' + by + '" needs a judge and scored models from other labs; a Gemini judge is checked with grok-4.7 or kimi-k3.1-pro, and a Gemini model under test goes to the Captain' + HOW);
      if (by !== "gemini-4-neon" && !(fb && (fb[2] || geminiJudges.includes(fb[1]))))
        warn('practice 5: "Labels by: ' + by + '" needs one "Label fallback:" line, "judge <the Gemini judge\'s model id>" or "anchor-run <run id> failed" for a failed gemini-4-neon known-answer anchor run' + HOW);
    }
  }

  const pilots = sectionLines(lines, "Pilots");
  const rows = pilots ? tableRows(pilots) : [];
  if (!pilots) block('practice 3: no "## Pilots" section with one row per arm' + HOW);
  else if (!rows.length) block('practice 3: "## Pilots" has no table rows; give one row per arm: Arm | Budget | Pilot cap | Part ran | Judge check | Supply' + HOW);
  for (const r of rows) {
    const [arm, budgetCell, pilotCell, ran, judged, supply] = r;
    const budget = dollars(budgetCell);
    const pilot = dollars(pilotCell);
    if (r.length !== 6) {
      const readable = budget !== null && pilot !== null;
      (readable ? warn : block)('practice 3: pilot row "' + r.join(" | ") + '" needs six cells: Arm | Budget | Pilot cap | Part ran | Judge check | Supply' + HOW);
      if (!readable) continue;
    }
    if (budget === null || pilot === null) block('practice 3: arm "' + arm + '" needs its budget and pilot cap in dollars, such as $400 and $40');
    else if (pilot * 10 > budget + 1e-9) block('practice 3: arm "' + arm + '" pilot cap $' + pilot + " is more than a tenth of its budget $" + budget);
    if (r.length !== 6) continue;
    if (blank(ran)) warn('practice 3: arm "' + arm + '" does not say how its pilot shows the part under test ran');
    if (blank(supply)) warn('practice 3: arm "' + arm + '" does not say how its pilot shows the tasks can be supplied at the planned rate');
    if (hasJudge && blank(judged)) warn('practice 3: arm "' + arm + '" does not say how its pilot shows the judge passes its check on this arm\'s outputs');
  }

  const look = sectionLines(lines, "Interim look");
  if (!look) {
    block('practice 6: no "## Interim look" section with a "Planned paid spend:" line' + HOW);
    return;
  }
  const spend = dollars(labelled(look, "Planned paid spend")[0]);
  if (spend === null) block('practice 6: "## Interim look" needs "Planned paid spend: $<n>", the largest counted run\'s planned paid spend' + HOW);
  else if (spend > 500) {
    if (!/\bhalf\b/i.test(labelled(look, "At")[0] ?? "")) warn('practice 6: a run planned above $500 paid needs "At: half the units ..." for its one look' + HOW);
    if (blank(labelled(look, "Stop bounds")[0])) warn('practice 6: a run planned above $500 paid needs "Stop bounds:" fixed in the plan' + HOW);
    if (!/^none\b/i.test(labelled(look, "Other looks")[0] ?? "")) warn('practice 6: a run planned above $500 paid needs "Other looks: none"' + HOW);
  }
}

function checkQuickLook(lines: string[], block: (message: string) => void, warn: (message: string) => void) {
  const q = sectionLines(lines, "Quick look");
  if (!q) {
    block('quick look: no "## Quick look" section with its three-line plan (Question, Decision, Stop rule)' + HOW);
    return;
  }
  for (const name of ["Question", "Decision", "Stop rule"]) if (blank(labelled(q, name)[0])) warn('quick look: "' + name + ':" line is missing or empty' + HOW);
  const cap = dollars(labelled(q, "Paid cap")[0]);
  if (cap === null) block('quick look: "Paid cap: $<n>" is missing' + HOW);
  else if (cap > 100) block("quick look: paid cap $" + cap + " is above $100, so this is a counted run and needs a preregistration (id ending -prereg)");
  const days = Number(labelled(q, "Days")[0]?.match(/^\d*\.?\d+/)?.[0] ?? NaN);
  if (!(days > 0)) warn('quick look: "Days: 1" is missing' + HOW);
  else if (days > 1) warn("quick look: " + days + " days is longer than one day, so this is a counted run and needs a preregistration (id ending -prereg)");
}

const CALL_SETTLED = /^Call settled: \S/;

/** A front matter value read straight from the text, for a post whose front matter is broken or lacks it. */
const looseField = (text: string, key: string) => text.match(new RegExp("^" + key + ":[\\s\"'>|-]*(\\S.*)", "m"))?.[1] ?? "";

/** The later of the real dates a post gives and has in its name, or the newest rules when neither is a real date: bad front matter never picks an older, looser rule. */
const planDate = (id: string, date: string) => [date, id].flatMap((s) => s.match(/^\d{4}-\d{2}-\d{2}(?!\d)/)?.[0] ?? []).filter(realDate).sort().at(-1) ?? "9999-12-31";

export function checkPractices(root: string, entries: Entry[], unread: Unread[], baseFiles: Map<string, Buffer>, problems: Problem[]) {
  const posts = [
    ...entries.map((e) => ({ id: e.id, path: e.path, text: readFileSync(join(root, e.path), "utf8"), title: str(e, "title"), named: str(e, "id"), date: str(e, "date") })),
    ...unread.map((u) => ({ ...u, text: u.text.replace(/\r\n?/g, "\n"), title: "", named: u.dir ? "" : looseField(u.text, "id"), date: u.dir ? "" : looseField(u.text, "date") })),
  ];
  for (const e of posts) {
    const titles = e.title || "dir" in e ? [e.title] : [looseField(e.text, "title"), e.text.match(/^# +(.+)/m)?.[1] ?? ""];
    const kind = titles.flatMap((t) => kindOf(e.id, t) ?? kindOf(e.named.replace(/["'\s]+$/, ""), t) ?? [])[0];
    if (!kind || [...baseFiles.keys()].some((f) => f === e.path || f.startsWith(e.path + "/"))) continue;
    const lines = bodyLines(e.text);
    const block = (message: string) => problems.push({ file: e.path, message, severity: "block" });
    const warn = (message: string) => problems.push({ file: e.path, message, severity: "warn" });
    if (kind === "prereg") checkPrereg(lines, planDate(e.id, e.date), block, warn);
    else if (kind === "quick-look") checkQuickLook(lines, block, warn);
    else if (!lines.some((l) => CALL_SETTLED.test(l))) warn('practice 12: no "Call settled: <the ship-or-kill call, or none>" line' + HOW);
  }
}

export function renderIndex(entries: Entry[]): string {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const by = { supersedes: new Map<string, string[]>(), answers: new Map<string, string[]>() };
  for (const e of entries) for (const f of ["supersedes", "answers"] as const) for (const t of list(e, f)) by[f].set(t, [...(by[f].get(t) ?? []), e.id]);
  const cell = (s: string) => s.replaceAll("|", "\\|");
  const href = (e: Entry) => e.path.slice("wiki/".length);
  const link = (e: Entry) => "[" + cell(str(e, "title")) + "](" + href(e) + ")";
  const status = (e: Entry) => {
    const s = str(e, "status");
    const ids = s === "superseded" ? by.supersedes.get(e.id) : s === "answered" ? by.answers.get(e.id) : undefined;
    if (!ids?.length) return s;
    return s + " by " + ids.map((id) => (byId.has(id) ? "[" + id + "](" + href(byId.get(id)!) + ")" : id)).join(", ");
  };
  const sorted = [...entries].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const out = [
    "# Wiki index",
    "",
    "Generated from each post's front matter by \x60bun run wiki:index\x60. It is not committed: run the command again to refresh it. The rules are in [README.md](README.md).",
    "",
    "## Open",
    "",
  ];
  const open = sorted.filter((e) => str(e, "status") === "open");
  if (!open.length) out.push("Nothing is open.");
  for (const e of open) out.push("- " + link(e) + " (" + str(e, "kind") + ", " + str(e, "author") + ", " + str(e, "date") + "): " + str(e, "summary"));
  for (const section of Object.keys(SECTIONS)) {
    out.push("", "## " + section[0].toUpperCase() + section.slice(1), "");
    const rows = sorted.filter((e) => e.section === section);
    if (!rows.length) {
      out.push("No posts yet.");
      continue;
    }
    out.push("| Date | Post | Kind | Status | Author | Summary |", "|---|---|---|---|---|---|");
    for (const e of rows) out.push("| " + [str(e, "date"), link(e), str(e, "kind"), status(e), cell(str(e, "author")), cell(str(e, "summary"))].join(" | ") + " |");
  }
  return out.join("\n") + "\n";
}

export function checkWiki(root: string, opts: { baseFiles?: Map<string, Buffer> | null; markers?: string[] } = {}) {
  const { entries, unread, problems } = loadWiki(root);
  if (!existsSync(join(root, "wiki", "README.md"))) problems.push({ file: "wiki/README.md", message: "the rules file is missing", severity: "block" });
  for (const e of entries) checkEntry(root, e, problems);
  checkLinks(entries, problems);
  if (existsSync(join(root, "wiki"))) scanText(root, entries, opts.markers ?? sealedMarkers(root), problems);
  const tracked = git(root, ["ls-files", "--", "wiki/INDEX.md"]);
  if (!tracked.ok && existsSync(join(root, ".git"))) {
    problems.push({ file: "wiki/INDEX.md", message: "git ls-files failed, so the check cannot tell whether INDEX.md is committed", severity: "warn" });
  } else if (tracked.out.toString().trim()) {
    problems.push({ file: "wiki/INDEX.md", message: "generated, so it must not be committed; run git rm --cached wiki/INDEX.md", severity: "warn" });
  }
  if (opts.baseFiles) {
    checkImmutable(root, opts.baseFiles, problems);
    checkPractices(root, entries, unread, opts.baseFiles, problems);
  }
  return { entries, problems };
}

function git(root: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd: root, input, maxBuffer: Infinity });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0) };
}

export function resolveBase(root: string, requested?: string): { ref: string | null; note: string; error?: string } {
  if (requested === "none") return { ref: null, note: "immutability not checked (--base none)" };
  if (requested && /^0+$/.test(requested)) return { ref: null, note: "immutability not checked: the push created the branch, so there is no previous commit" };
  for (const candidate of requested ? [requested] : ["origin/HEAD", "origin/main", "origin/master"]) {
    const mb = git(root, ["merge-base", "HEAD", candidate]);
    if (mb.ok) return { ref: mb.out.toString().trim(), note: "immutability checked against " + candidate + " (merge base " + mb.out.toString().trim().slice(0, 12) + ")" };
  }
  if (requested) return { ref: null, note: "", error: "base " + requested + " has no merge base with HEAD in this clone; fetch full history or pass --base none" };
  return { ref: null, note: "immutability not checked: no origin/HEAD, origin/main or origin/master in this clone" };
}

export function gitBaseFiles(root: string, ref: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const blobs: [string, string][] = [];
  const listing = git(root, ["ls-tree", "-r", "-z", ref, "--", "wiki/"]);
  if (!listing.ok) throw new Error("wiki: git ls-tree failed listing wiki/ at " + ref);
  for (const record of listing.out.toString().split("\0")) {
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    if (tab < 0 || path === "wiki/README.md" || path === "wiki/INDEX.md") continue;
    const [, type, oid] = record.slice(0, tab).split(" ");
    files.set(path, Buffer.alloc(0));
    if (type === "blob") blobs.push([path, oid]);
  }
  if (!blobs.length) return files;
  const read = git(root, ["cat-file", "--batch"], blobs.map(([, oid]) => oid + "\n").join(""));
  if (!read.ok) throw new Error("wiki: git cat-file --batch failed reading wiki/ at " + ref);
  const out = read.out;
  let at = 0;
  for (const [path, oid] of blobs) {
    const nl = out.indexOf(10, at);
    const [name, type, size] = out.subarray(at, Math.max(at, nl)).toString().split(" ");
    const end = nl + 1 + Number(size);
    if (name !== oid || type !== "blob" || !(end < out.length) || out[end] !== 10) throw new Error("wiki: git cat-file --batch could not read " + path + " at " + ref);
    files.set(path, out.subarray(nl + 1, end));
    at = end + 1;
  }
  return files;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const [command, ...args] = process.argv.slice(2);
  const strict = isStrict(args);
  if (command === "index") {
    const { entries, problems } = loadWiki(root);
    writeFileSync(join(root, "wiki", "INDEX.md"), renderIndex(entries));
    console.log("wrote wiki/INDEX.md (" + entries.length + " posts)");
    process.exit(report("wiki:index", problems, strict).blocking ? 1 : 0);
  } else if (command === "check") {
    const at = args.indexOf("--base");
    const base = resolveBase(root, (at >= 0 ? args[at + 1] : process.env.WIKI_BASE) || undefined);
    if (base.error) {
      console.error("wiki: " + base.error);
      process.exit(1);
    }
    let baseFiles: Map<string, Buffer> | null = null;
    try {
      baseFiles = base.ref ? gitBaseFiles(root, base.ref) : null;
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
    const { entries, problems } = checkWiki(root, { baseFiles });
    const { blocking, warnings } = report("wiki:check", problems, strict);
    const found = [...(blocking ? [blocking + " problem(s)"] : []), ...(warnings ? [warnings + " warning(s)"] : [])];
    console.log("wiki: " + (found.join(", ") || "ok") + ", " + entries.length + " posts; " + base.note);
    if (warnings) console.error("fix the warnings before you merge: a merged post can't be edited, except for its status, without an owner-directed waiver row (wiki/README.md, rule 2)");
    process.exit(blocking ? 1 : 0);
  } else {
    console.error("usage: bun scripts/wiki.ts index | check [--base <ref>|none] [--strict]");
    process.exit(2);
  }
}
