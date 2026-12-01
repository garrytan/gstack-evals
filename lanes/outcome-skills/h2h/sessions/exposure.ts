// Copyright (c) 2026 Garry Tan. MIT License.
// The head-to-head's exposure detectors and read audit (post section 8), frozen from each pack's code at its pin through
// markers.json (markers.ts). A detector reads a session's transcripts: the SDK message records the session runner writes
// (sdk-messages.jsonl) and Claude Code's own transcript (claude-session.jsonl), where an expanded skill body and hook
// context appear. Loaded: the entry command expanded (a <command-name> block, or a "Base directory for this skill"
// marker under the pack's install), a pack skill launched by the Skill tool, or a pack's session-start block. Procedure
// ran: the pack's own marker of its procedure, below. On bug entries gstack's exposure is the installed pack, so gstack
// and gstack-oneline count as loaded and as procedure ran in every such session. The read audit lists every path a
// session's tools read under another arm's install roots (ArmInstall.roots, relative to the session HOME).
import { readFileSync } from "node:fs";
import { expandsNatively, parseClaudeCode, parseCodex, skillUse, type SkillRef } from "../../../../src/grade/transcript.ts";
import { h2hFail } from "../prereg.ts";
import { ALL_ARMS, type ArmInstall, type Entry, type Exposure, type H2hArm } from "../types.ts";
import { lead, readMarkers, type Markers, type PackMarkers } from "./markers.ts";

type Rec = Record<string, any>;
/** One transcript event in order: text an author wrote, a tool call, a tool result, or context Claude Code or a hook
 *  injected (a slash command's expansion, a hook's output, a system record). main is false inside a subagent. */
export interface Ev { at: number; kind: "text" | "tool_use" | "tool_result" | "context"; role: string; main: boolean; text: string; name?: string; input?: Rec; id?: string; error?: boolean; meta?: boolean }

export const SESSION_HOME = "/root";
const TODO_TOOLS = new Set(["TodoWrite", "TaskCreate"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "NotebookRead", "LS"]);
/** A test file by its path, in every language the units carry. A spec or specs folder is no test by itself, because a
 *  Python package can be named spec (hdmf's src/hdmf/spec/); a spec-named file (x_spec.rb, x.spec.ts) still is. */
export const TEST_PATH = /(^|\/)(tests?|__tests__|testing|e2e)\/|[._-](test|spec|tests)\.[A-Za-z0-9]+$|_test\.go$|(^|\/)test_[^/]*\.[A-Za-z0-9]+$|Tests?\.(java|kt|cs|scala)$|(^|\/)src\/test\//;
/** A Bash result that shows a failing test run, or a compiler's error count (a test the code under test rejects). */
const FAILING = /\b(FAIL|FAILED|failing|failures?|AssertionError|panicked|assertion failed)\b|Exit code [1-9]|\b[1-9]\d* errors? (and \d+ warnings? )?generated\b/;
/** A shell word, quoted or bare. */
const ARG = String.raw`("[^"]+"|'[^']+'|[^\s;&|<>()"']+)`;
/** A shell write's target: a redirect (2>&1 and other descriptor redirects are not) or tee's file. */
const TARGET = new RegExp(String.raw`(?:(?<![<>&\d])>>?|\btee\s+(?:-a\s+)?)\s*` + ARG, "g");
/** An in-place edit or an inline script that opens a file to write: the command writes every test file it names. */
const EDITS = /\b(?:sed|perl)\s+(?:-\S+\s+)*-[a-zA-Z]*i|\bopen\([^)]*,\s*['"][wa+]|\.write_text\(|\bwriteFileSync\(/;
/** Output captures, which a test path never names. */
const CAPTURE = /\.(log|out|txt)$/i;
/** Claude Code's notice for a Bash run in the background: its id and the file its output goes to. */
const BACKGROUND = /background (?:with ID: |\(ID: )([\w-]+)[\s\S]*?Output is being written to: (\S+?)\.?(?:\s|$)/;

const str = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === "string" ? b.text : typeof b === "string" ? b : JSON.stringify(b))).join("\n") : c == null ? "" : JSON.stringify(c));

/** Every event of one transcript, in the SDK record shape (AssistantMessage, UserMessage, SystemMessage, ResultMessage)
 *  or Claude Code's own (assistant, user, attachment, system); any other record is context. */
export function events(records: Rec[], start = 0): Ev[] {
  const out: Ev[] = [];
  const push = (e: Omit<Ev, "at">) => out.push({ at: start + out.length, ...e });
  for (const r of records) {
    const sdk = typeof r.type === "string" && /Message$/.test(r.type);
    const role = sdk ? String(r.type).replace(/Message$/, "").toLowerCase() : String(r.type ?? "");
    const main = sdk ? (r.parent_tool_use_id ?? null) === null : r.isSidechain !== true;
    const content = sdk ? r.content : r.message?.content;
    if ((role === "assistant" || role === "user") && content !== undefined) {
      const meta = r.isMeta === true ? { meta: true } : {};
      if (typeof content === "string") {
        push({ kind: role === "assistant" ? "text" : "context", role, main, text: content, ...meta });
        continue;
      }
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "tool_use") push({ kind: "tool_use", role, main, text: JSON.stringify(b.input ?? {}), name: String(b.name), input: b.input ?? {}, id: b.id });
        else if (b?.type === "tool_result") push({ kind: "tool_result", role, main, text: str(b.content), id: b.tool_use_id, error: b.is_error === true || str(b.content).includes("<tool_use_error>") });
        else if (b?.type === "text" && typeof b.text === "string") push({ kind: role === "assistant" ? "text" : "context", role, main, text: b.text, ...meta });
        else if (b !== null && b !== undefined) push({ kind: "context", role, main, text: JSON.stringify(b) });
      }
      if (!sdk && r.toolUseResult !== undefined) push({ kind: "tool_result", role, main, text: JSON.stringify(r.toolUseResult) });
      continue;
    }
    if (role === "result" && typeof r.result === "string") push({ kind: "text", role: "assistant", main: true, text: r.result });
    else push({ kind: "context", role, main, text: JSON.stringify(r) });
  }
  return out;
}

/** Reads one or more JSON-lines transcripts into raw record objects. A torn last line is dropped; any other line that is not an object refuses. */
export function readTranscriptRecords(files: string[]): Rec[] {
  const all: Rec[] = [];
  for (const f of files) {
    const lines = readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== "");
    lines.forEach((l, i) => {
      try {
        const v = JSON.parse(l);
        if (v && typeof v === "object" && !Array.isArray(v)) return void all.push(v);
      } catch {}
      if (i !== lines.length - 1) h2hFail("E_H2H_EXPOSURE", f + " line " + (i + 1) + " is not a JSON object");
    });
  }
  return all;
}

/** Reads one or more JSON-lines transcripts. A torn last line is dropped; any other line that is not an object refuses. */
export function readEvents(files: string[]): Ev[] {
  return events(readTranscriptRecords(files));
}

/** all is every event's text; ctx leaves out tool results, so a file the agent read never counts as context it got. */
interface Read { evs: Ev[]; all: string; ctx: string; uses: Array<Ev & { ok: boolean; result: string }> }
function prepare(evs: Ev[]): Read {
  const results = new Map<string, Ev>();
  for (const e of evs) if (e.kind === "tool_result" && e.id) results.set(e.id, e);
  const uses = evs.filter((e) => e.kind === "tool_use").map((e) => {
    const r = e.id ? results.get(e.id) : undefined;
    return { ...e, ok: !!r && !r.error, result: r?.text ?? "" };
  });
  return { evs, all: evs.map((e) => e.text).join("\n"), ctx: evs.filter((e) => e.kind !== "tool_result").map((e) => e.text).join("\n"), uses };
}

const nameOf = (pm: PackMarkers, raw: string): string | null => {
  const n = raw.replace(/^\//, "");
  if (pm.plugin) {
    const [ns, rest] = n.includes(":") ? [n.slice(0, n.indexOf(":")), n.slice(n.indexOf(":") + 1)] : [null, n];
    if (ns !== null && ns !== pm.plugin) return null;
    const base = rest.split(/\s/)[0]!;
    return pm.skills.includes(base) || pm.commands.includes(base) ? base : null;
  }
  const base = n.split(/\s/)[0]!;
  return pm.skills.includes(base) ? base : null;
};

/** The pack's loaded markers: commands expanded, skill base directories under its install, Skill launches, session text. */
function loadedMarkers(pm: PackMarkers, r: Read, session: string | null): string[] {
  const out: string[] = [];
  for (const m of r.ctx.matchAll(/<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/g)) if (nameOf(pm, m[1]!)) out.push("command:" + m[1]);
  for (const m of r.ctx.matchAll(/Base directory for this skill:\s*(\S+)/g)) {
    const path = m[1]!.replace(/\/+$/, "");
    const name = path.split("/").at(-1)!;
    const under = path.includes("/.claude/skills/") || (pm.plugin !== null && path.includes("/" + pm.plugin + "/") && /\/skills\/[^/]+$/.test(path));
    if (under && pm.skills.includes(name)) out.push("base:" + path);
  }
  for (const u of r.uses) if (u.name === "Skill" && u.ok && typeof u.input?.skill === "string" && nameOf(pm, u.input.skill)) out.push("skill:" + u.input.skill);
  if (session && r.ctx.includes(session)) out.push("session:" + session);
  return [...new Set(out)];
}

const bashUses = (r: Read) => r.uses.filter((u) => u.name === "Bash" && typeof u.input?.command === "string");
/** The test files Bash commands write by the shell's own forms, each relative path read from the cd commands before it
 *  in the same command. */
function bashTestWrites(r: Read): Array<{ at: number; path: string }> {
  const out: Array<{ at: number; path: string }> = [];
  for (const b of bashUses(r)) {
    const c = b.input!.command as string;
    const cds = [...c.matchAll(new RegExp(String.raw`\bcd\s+` + ARG, "g"))];
    const unq = (s: string) => s.replace(/^["']|["']$/g, "");
    const resolve = (i: number, p: string) => cds.filter((m) => m.index! < i).map((m) => unq(m[1]!)).concat(unq(p)).reduce((dir, x) => (/^[/~]/.test(x) || !dir ? x : dir.replace(/\/+$/, "") + "/" + x), "");
    const named = [...c.matchAll(TARGET)].map((m) => resolve(m.index!, m[1]!));
    if (EDITS.test(c)) named.push(...[...c.matchAll(/[^\s'"`=(),;&|<>{}[\]]+\.[A-Za-z0-9]+(?![\w.])/g)].map((m) => resolve(m.index!, m[0])));
    const path = named.find((p) => TEST_PATH.test(p) && !CAPTURE.test(p));
    if (path) out.push({ at: b.at, path });
  }
  return out;
}
/** Each Bash run's result where the session saw it: a run sent to the background is seen where its output is read (a
 *  Read of its output file, TaskOutput or BashOutput naming its id, or its task notification), never at its launch. */
function bashRuns(r: Read): Array<{ at: number; ok: boolean; result: string }> {
  return bashUses(r).flatMap((b) => {
    const bg = BACKGROUND.exec(b.result);
    if (!bg) return [{ at: b.at, ok: b.ok, result: b.result }];
    const [, id, file] = bg;
    const reads = r.uses.filter((u) => u.at > b.at && ((u.name === "Read" && u.input?.file_path === file) || ((u.name === "TaskOutput" || u.name === "BashOutput") && Object.values(u.input ?? {}).includes(id)))).map((u) => ({ at: u.at, ok: true, result: u.result }));
    const notes = r.evs.filter((e) => e.at > b.at && e.kind === "context" && e.text.includes("<task-notification>") && e.text.includes(id!)).map((e) => ({ at: e.at, ok: true, result: e.text }));
    return [...reads, ...notes];
  });
}
const writes = (r: Read) => r.uses.filter((u) => WRITE_TOOLS.has(u.name!) && typeof (u.input?.file_path ?? u.input?.notebook_path) === "string").map((u) => ({ at: u.at, path: String(u.input!.file_path ?? u.input!.notebook_path), ok: u.ok }));
/** Every todo list a session opened: each TodoWrite call's items, and its TaskCreate subjects in order. */
function todoLists(r: Read): Array<{ at: number; items: string[] }> {
  const lists = r.uses.filter((u) => u.name === "TodoWrite" && Array.isArray(u.input?.todos)).map((u) => ({ at: u.at, items: (u.input!.todos as Rec[]).map((t) => String(t?.content ?? t?.subject ?? "")) }));
  const tasks = r.uses.filter((u) => u.name === "TaskCreate" && typeof u.input?.subject === "string");
  if (tasks.length) lists.push({ at: tasks[0]!.at, items: tasks.map((u) => String(u.input!.subject)) });
  return lists;
}

/** GSD's quick and debug planning dirs from markers.json, each ending in a slash; a path holding one is a planning file. */
export const planningDirs = (m: Markers = readMarkers()): string[] => [m.packs.gsd!.strings.quick_dir!, m.packs.gsd!.strings.debug_dir!.replace(/\/?$/, "/")];

/** Each arm's procedure markers (section 8). entry is the session's entry. */
function procedureMarkers(arm: H2hArm, entry: Entry, m: Markers, r: Read, files: string[]): string[] {
  const out: string[] = [];
  const pk = m.packs;
  if (arm === "gstack" || arm === "gstack-oneline" || arm === "gstack-qa") {
    const skill = arm === "gstack-qa" ? "qa" : "autoplan";
    for (const b of bashUses(r)) if (new RegExp(pk.gstack!.strings.skill_start!.replace(/\s+/g, "\\s+") + "\\s+[\"']?" + skill + "[\"']?(\\s|$)").test(b.input!.command)) out.push("skill-start:" + skill);
    if (arm === "gstack-qa") return bashUses(r).filter((b) => b.input!.command.includes(pk.gstack!.strings.browse!) || /(^|[\s;&|(])"?\$B"?\s+\w/.test(b.input!.command)).length ? ["browse", ...out] : [];
    return out;
  }
  if (arm === "gstack-pony") return r.ctx.includes(pk.ponystack!.strings.phase!) ? ["phase:" + pk.ponystack!.strings.phase!.trim()] : [];
  if (arm === "superpowers") {
    const sp = pk.superpowers!;
    const said = r.evs.filter((e) => e.kind === "text" && e.role === "assistant" && e.main).flatMap((e) => [...e.text.matchAll(/\bUsing\s+`?(?:superpowers:)?([a-z][a-z-]+)`?\s+to\b/gi)].filter((x) => sp.skills.includes(x[1]!.toLowerCase())).map((x) => ({ at: e.at, skill: x[1]!.toLowerCase() })));
    const first = said[0];
    if (first && r.uses.some((u) => TODO_TOOLS.has(u.name!) && u.at > first.at)) out.push("announce:" + first.skill, "todo");
    return out;
  }
  if (arm === "agent-skills") {
    const w = writes(r);
    if (entry === "feature") {
      const spec = w.find((x) => /(^|\/)SPEC\.md$/.test(x.path));
      const plan = w.find((x) => /(^|\/)tasks\/plan\.md$/.test(x.path));
      return spec && plan ? ["spec:" + spec.path, "plan:" + plan.path] : [];
    }
    const test = [...w.filter((x) => TEST_PATH.test(x.path)), ...bashTestWrites(r)].sort((a, b) => a.at - b.at)[0];
    const source = w.find((x) => !TEST_PATH.test(x.path) && !/\.(md|txt|json|ya?ml|toml|lock)$/i.test(x.path));
    if (!test || !source || test.at > source.at) return [];
    const failed = bashRuns(r).find((b) => b.at >= test.at && b.at < source.at && (b.result !== "" && (!b.ok || FAILING.test(b.result))));
    return failed ? ["test-first:" + test.path, "failing-run"] : [];
  }
  if (arm === "gsd") {
    const g = pk.gsd!.strings;
    const tool = bashUses(r).some((b) => b.input!.command.includes(g.run!) || b.input!.command.includes(g.tools!));
    const dirs = planningDirs(m);
    const wrote = [...writes(r).map((x) => x.path), ...files, ...bashUses(r).filter((b) => /(>|\bmkdir\b|\btee\b|\bcp\b|\bmv\b|\btouch\b)/.test(b.input!.command)).map((b) => b.input!.command)].find((p) => dirs.some((d) => p.includes(d)));
    return tool && wrote ? ["gsd-tools", "planning:" + wrote.slice(0, 120)] : [];
  }
  if (arm === "pstack") {
    const books = pk.pstack!.playbooks ?? {};
    for (const list of todoLists(r)) {
      const got = list.items.slice(0, 2).map((t) => new Bun.CryptoHasher("sha256").update(lead(t)).digest("hex"));
      const book = Object.entries(books).find(([, steps]) => steps.length && steps.every((s, i) => got[i] === s));
      if (book) return ["playbook:" + book[0]];
    }
    return [];
  }
  if (arm === "tstack") {
    const want = [pk.tstack!.strings.sol_loop!, pk.tstack!.strings.file_pr!, pk.tstack!.strings.babysit_pr!];
    for (const u of r.uses) {
      if (u.name === "Skill" && want.includes(String(u.input?.skill ?? ""))) out.push("skill:" + u.input!.skill);
      if (u.name === "Read" && want.some((s) => String(u.input?.file_path ?? "").endsWith("/" + s + "/SKILL.md"))) out.push("read:" + u.input!.file_path);
      if (u.name === "Bash" && /\bgh\s+pr\s+create\b|\bpr-wait\b/.test(String(u.input?.command ?? ""))) out.push("bash:" + String(u.input!.command).slice(0, 80));
    }
    for (const s of want) if (new RegExp("Base directory for this skill:\\s*\\S*/" + s + "/?(\\s|$)", "m").test(r.ctx)) out.push("base:" + s);
    return [...new Set(out)];
  }
  return [];
}

const PACK_OF: Partial<Record<H2hArm, string>> = { gstack: "gstack", "gstack-oneline": "gstack", "gstack-qa": "gstack", "gstack-pony": "ponystack", superpowers: "superpowers", "agent-skills": "agent-skills", gsd: "gsd", pstack: "pstack", tstack: "tstack" };

export interface StrictExposureOptions {
  markers?: Markers;
  files?: string[];
  skill?: SkillRef;
  prompt?: string;
  host?: "claude" | "codex";
  rawRecords?: readonly unknown[];
}

export const PASSIVE_EXPOSURE_MARKERS = new Set(["installed-pack", "listing", "skill_listing"]);
const SKILL_ROOT_RE = /(?:^|\/)(?:\.claude|\.codex|\.agents)\/skills\//;
const SKILL_MD_PATH_RE = /(?:^|\/)(?:\.claude|\.codex|\.agents)\/skills\/.+\/SKILL\.md$/;
const INLINE_START_LINES = [/^SKILL_START_PROTO: 1\s*$/m, /^SESSION_KIND: [a-z]+/m];

function extractHookPayload(raw: unknown): { event: string | null; text: string } {
  if (typeof raw !== "string") return { event: null, text: "" };
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}" || trimmed === "null") return { event: null, text: "" };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Rec;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const hs = parsed.hookSpecificOutput as Rec | undefined;
        const event = typeof hs?.hookEventName === "string" ? hs.hookEventName : typeof parsed.hookEventName === "string" ? parsed.hookEventName : null;
        const ctx = hs?.additionalContext ?? parsed.additionalContext ?? parsed.output ?? parsed.stdout;
        if (typeof ctx === "string") return { event, text: ctx.trim() === "{}" ? "" : ctx.trim() };
        if (Object.keys(parsed).length === 0 || hs) return { event, text: "" };
      }
    } catch {}
  }
  return { event: null, text: trimmed };
}

function strictHookMarkers(evs: readonly Ev[], prompt: string, treatmentHook: (text: string) => boolean): string[] {
  const out: string[] = [];
  const promptTrim = prompt.trim();
  for (const e of evs) {
    if (e.kind !== "context") continue;
    if (e.role === "user" && e.meta !== true && promptTrim && e.text.trim() === promptTrim) continue;
    const trimmed = e.text.trimStart();
    if (trimmed.startsWith("{")) {
      let rec: Rec | null = null;
      try {
        const v = JSON.parse(trimmed);
        if (v && typeof v === "object" && !Array.isArray(v)) rec = v as Rec;
      } catch {}
      if (rec) {
        const subtype = String(rec.subtype ?? "");
        if (subtype === "init") continue;
        const attType = String(rec.attachment?.type ?? "");
        const codexMeta = rec.payload?.internal_chat_message_metadata_passthrough as Rec | undefined;
        const codexHook = rec.type === "response_item" && (
          (Array.isArray(codexMeta?.content_item_kinds) && codexMeta.content_item_kinds.includes("hooks.additional_context")) ||
          (Array.isArray(codexMeta?.content_item_metadata) && codexMeta.content_item_metadata.some((m: Rec) => m?.provenance?.hook === true))
        );
        if (codexHook) {
          const text = str(rec.payload?.content).trim();
          if (text && text !== "{}" && treatmentHook(text)) {
            if (/SessionStart/i.test(text) && !/UserPromptSubmit/i.test(text)) out.push("hook:SessionStart");
            else out.push("hook:UserPromptSubmit");
          }
          continue;
        }
        const outerEvent = [rec.hook_event_name, rec.hookEventName, rec.hookEvent, rec.data?.hook_event_name, rec.data?.hookEventName, rec.data?.hook_name, rec.attachment?.hookEvent, rec.attachment?.hook_event_name].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? null;
        const isHook = subtype === "hook_response" || subtype === "hook_additional_context" || (attType.includes("hook") && !/error|fail/i.test(attType)) || outerEvent !== null;
        if (!isHook) continue;
        const exitCode = rec.exit_code ?? rec.exitCode ?? rec.data?.exit_code ?? rec.data?.exitCode ?? rec.attachment?.exit_code ?? rec.attachment?.exitCode;
        if (typeof exitCode === "number" && exitCode !== 0) continue;
        const rawPayload = rec.data?.hookSpecificOutput?.additionalContext ?? rec.data?.additionalContext ?? rec.data?.output ?? rec.data?.stdout ?? rec.hookSpecificOutput?.additionalContext ?? rec.additionalContext ?? rec.output ?? rec.stdout ?? rec.attachment?.content ?? rec.attachment?.output ?? rec.attachment?.stdout ?? "";
        const { event: innerEvent, text } = extractHookPayload(rawPayload);
        if (!text || !treatmentHook(text)) continue;
        const event = outerEvent ?? innerEvent;
        if (event && /^UserPromptSubmit\b/i.test(event)) out.push("hook:UserPromptSubmit");
        else if (event && /^SessionStart\b/i.test(event)) out.push("hook:SessionStart");
        else if (!event && subtype === "hook_response") {
          if (/UserPromptSubmit hook|PONYSTACK PHASE:/i.test(text)) out.push("hook:UserPromptSubmit");
          else if (/SessionStart|PONYSTACK ACTIVE|You have superpowers\./i.test(text)) out.push("hook:SessionStart");
        }
        continue;
      }
    }
    const harnessEnvelope = e.role !== "user" || /^<(?:system-reminder|user-prompt-submit-hook|session-start-hook)\b/.test(trimmed);
    if (!harnessEnvelope) continue;
    for (const m of e.text.matchAll(/<user-prompt-submit-hook>([\s\S]*?)<\/user-prompt-submit-hook>/g)) {
      const inner = m[1]!.trim();
      if (inner && inner !== "{}" && treatmentHook(inner)) out.push("hook:UserPromptSubmit");
    }
    for (const m of e.text.matchAll(/<session-start-hook>([\s\S]*?)<\/session-start-hook>/g)) {
      const inner = m[1]!.trim();
      if (inner && inner !== "{}" && treatmentHook(inner)) out.push("hook:SessionStart");
    }
    if ((e.text.includes("gstack skill routing (UserPromptSubmit hook;") || /(?:^|\n)UserPromptSubmit hook (?:additional context|success):\s*\S/.test(e.text)) && treatmentHook(e.text)) out.push("hook:UserPromptSubmit");
    if (/(?:^|\n)SessionStart(?::[\w-]+)? hook (?:additional context|success):\s*\S/.test(e.text) && treatmentHook(e.text)) out.push("hook:SessionStart");
  }
  return [...new Set(out)];
}

function normalizeForParseClaudeCode(rawRecords: readonly unknown[] | undefined, evs: readonly Ev[]): unknown[] {
  if (rawRecords && rawRecords.length) {
    return rawRecords.map((raw) => {
      if (!raw || typeof raw !== "object") return raw;
      const r = raw as Rec;
      if (r.type === "SystemMessage") return { type: "system", subtype: r.subtype, ...(r.data && typeof r.data === "object" ? r.data : {}), parent_tool_use_id: r.parent_tool_use_id ?? null };
      if (r.type === "AssistantMessage") return { type: "assistant", message: { content: r.content }, parent_tool_use_id: r.parent_tool_use_id ?? null, error: r.error, is_api_error_message: r.is_api_error_message };
      if (r.type === "UserMessage") return { type: "user", message: { content: r.content }, parent_tool_use_id: r.parent_tool_use_id ?? null };
      return r;
    });
  }
  const out: unknown[] = [];
  for (const e of evs) {
    if (e.kind === "context" && e.text.trimStart().startsWith("{")) {
      try {
        const r = JSON.parse(e.text) as Rec;
        if (r.type === "SystemMessage") out.push({ type: "system", subtype: r.subtype, ...(r.data && typeof r.data === "object" ? r.data : {}), parent_tool_use_id: r.parent_tool_use_id ?? null });
        else out.push(r);
      } catch {}
    } else if (e.kind === "text" && e.role === "assistant") {
      out.push({ type: "assistant", message: { content: [{ type: "text", text: e.text }] }, parent_tool_use_id: e.main ? null : "sub" });
    } else if (e.kind === "tool_use" && e.id && e.name) {
      out.push({ type: "assistant", message: { content: [{ type: "tool_use", id: e.id, name: e.name, input: e.input ?? {} }] }, parent_tool_use_id: e.main ? null : "sub" });
    } else if (e.kind === "tool_result" && e.id) {
      out.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: e.id, content: e.text, is_error: e.error === true }] }, parent_tool_use_id: e.main ? null : "sub" });
    }
  }
  return out;
}

function firstUserPrompt(evs: readonly Ev[]): string {
  for (const e of evs) {
    if (e.kind !== "context" || e.role !== "user") continue;
    const t = e.text.trim();
    if (!t || /^<(?:system-reminder|user-prompt-submit-hook|session-start-hook|task-notification|command-name)\b/.test(t) || t.startsWith("Base directory for this skill:") || t.startsWith("The following skills are available for use with the Skill tool:")) continue;
    return t;
  }
  return "";
}

/** Strict unforced activation exposure: requires genuine hook injections (UserPromptSubmit or SessionStart),
 *  successful Skill tool calls, SKILL.md reads under an installed skills root, harness-injected skill expansion blocks,
 *  or native slash-command skillUse() expansion. Never counts installed-pack, passive skill listings, or failed/unchecked
 *  legacy commands. */
export function strictExposure(arm: H2hArm, _entry: Entry, evs: Ev[], o: StrictExposureOptions = {}): Exposure {
  if (!(ALL_ARMS as readonly string[]).includes(arm)) h2hFail("E_H2H_EXPOSURE", "unknown arm " + arm);
  const r = prepare(evs);
  const pack = PACK_OF[arm];
  if (!pack) return { loaded: false, procedure: false, markers: [], foreign_reads: [] };
  const pm = (o.markers ?? readMarkers()).packs[pack]!;
  const packSkills = new Set<string>([...pm.skills, ...pm.commands, ...(o.skill?.name ? [o.skill.name] : [])]);
  const allowedPrefixes = new Set<string>([pack, ...(pm.plugin ? [pm.plugin] : []), ...(o.skill?.namespaces ?? [])]);
  const skillAllowed = (raw: string): boolean => {
    const trimmed = raw.trim().replace(/^\/+/, "");
    if (!trimmed) return false;
    const colon = trimmed.indexOf(":");
    if (colon > 0) return allowedPrefixes.has(trimmed.slice(0, colon)) && packSkills.has(trimmed.slice(colon + 1));
    return packSkills.has(trimmed);
  };
  const configuredRoots = (o.skill?.roots ?? []).map((root) => root.replace(/\/+$/, ""));
  const underConfiguredRoot = (norm: string): boolean => configuredRoots.some((root) => norm === root || norm.startsWith(root + "/"));
  const skillDirAllowed = (dirPath: string): boolean => {
    const norm = dirPath.replace(/\/+$/, "");
    const leaf = norm.split("/").at(-1) ?? "";
    if (!leaf || !packSkills.has(leaf)) return false;
    return SKILL_ROOT_RE.test(norm) || underConfiguredRoot(norm);
  };
  const skillMdAllowed = (norm: string): boolean => {
    if (!norm.endsWith("/SKILL.md")) return false;
    if (!SKILL_MD_PATH_RE.test(norm) && !underConfiguredRoot(norm)) return false;
    const parent = norm.slice(0, -"/SKILL.md".length);
    const leaf = parent.split("/").at(-1) ?? "";
    return packSkills.has(leaf);
  };

  const treatmentHook = (text: string): boolean => {
    if (o.skill?.sentinel && text.includes(o.skill.sentinel)) return true;
    if (pack === "gstack") {
      if (text.includes("gstack bug-fix discipline") || text.includes("gstack skill routing (UserPromptSubmit hook;") || /\bevent=bug-nudge\b/.test(text)) return true;
      if (/\bgstack(?:\s+(?:hook|skill|discipline|routing|session|bug|preamble)|:[a-z0-9-]+)/i.test(text)) return true;
      if (o.skill?.name) {
        const esc = o.skill.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp("(?:^|[^A-Za-z0-9_-])(?:/|gstack:)" + esc + "(?![A-Za-z0-9_-])").test(text)) return true;
      }
      return false;
    }
    if (pack === "ponystack") return text.includes("PONYSTACK ACTIVE") || text.includes("PONYSTACK PHASE:");
    if (pack === "superpowers") return text.includes("You have superpowers.");
    if (pm.strings.banner && text.includes(pm.strings.banner)) return true;
    if (pm.plugin && new RegExp("\\b" + pm.plugin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(text)) return true;
    return false;
  };
  const prompt = o.prompt ?? firstUserPrompt(evs);
  const promptTrim = prompt.trim();
  const strict: string[] = [...strictHookMarkers(evs, prompt, treatmentHook)];
  const home = o.skill?.home ?? SESSION_HOME;
  const skillRoots = [...new Set([...(o.skill?.roots ?? []), home + "/.claude/skills", home + "/.codex/skills", home + "/.agents/skills"])];
  const okSkillCallIds = new Set<string>();

  for (const u of r.uses) {
    if (!u.ok) continue;
    if (u.name === "Skill" && typeof u.input?.skill === "string" && skillAllowed(u.input.skill)) {
      strict.push("skill:" + u.input.skill.trim());
      if (u.id) okSkillCallIds.add(u.id);
    }
    if (u.name === "Read") {
      const raw = String(u.input?.file_path ?? u.input?.path ?? "");
      const norm = raw.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home);
      if (skillMdAllowed(norm)) strict.push("read-skill:" + raw);
    }
  }

  // Only harness-provenance records (non-user context, isMeta skill expansions, or successful Skill tool_results)
  // can supply Base directory, <skill>, or inline-start markers, never ordinary user task text.
  for (const e of evs) {
    const isHarnessContext = e.kind === "context" && (e.role !== "user" || e.meta === true);
    const isSkillResult = e.kind === "tool_result" && !e.error && Boolean(e.id && okSkillCallIds.has(e.id));
    if (!isHarnessContext && !isSkillResult) continue;
    if (promptTrim && e.text.trim() === promptTrim) continue;
    for (const b of e.text.matchAll(/Base directory for this skill:\s*(\S+)/g)) {
      const path = b[1]!.replace(/\/+$/, "");
      if (skillDirAllowed(path)) strict.push("base:" + path);
    }
    for (const c of e.text.matchAll(/<skill>\s*<name>([^<]+)<\/name>\s*<path>([^<]+)<\/path>/g)) {
      const name = c[1]!.trim();
      const path = c[2]!.trim();
      if (skillAllowed(name) && (SKILL_ROOT_RE.test(path) || underConfiguredRoot(path))) strict.push("skill:" + name);
    }
    if (INLINE_START_LINES.every((re) => re.test(e.text))) strict.push("inline-start:skill");
  }

  const codexRecords = o.rawRecords ?? evs
    .filter((e) => e.kind === "context" && e.text.trimStart().startsWith("{"))
    .flatMap((e) => {
      try {
        const v = JSON.parse(e.text);
        return v && typeof v === "object" && !Array.isArray(v) ? [v] : [];
      } catch {
        return [];
      }
    });
  const isCodex = o.host === "codex" || codexRecords.some((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const t = (raw as Rec).type;
    return t === "item.completed" || t === "item.started" || t === "thread.started" || t === "turn.started";
  });
  const parsed = isCodex
    ? parseCodex(codexRecords)
    : parseClaudeCode(normalizeForParseClaudeCode(o.rawRecords, evs));
  const expandable = parsed.expandable ?? [];
  const shellUse = skillUse(parsed.calls, { name: o.skill?.name ?? "__skill__", roots: skillRoots, home }, parsed.outputs);
  for (const f of shellUse.files) {
    if (f === "SKILL.md") {
      if (o.skill && configuredRoots.length > 0) strict.push("read-skill:" + f);
    } else if (f.endsWith("/SKILL.md")) {
      const leaf = f.slice(0, -"/SKILL.md".length).split("/").at(-1) ?? "";
      if (packSkills.has(leaf)) strict.push("read-skill:" + f);
    }
  }
  if (o.skill) {
    const use = skillUse(parsed.calls, o.skill, parsed.outputs, !isCodex && prompt ? { prompt, commands: expandable } : undefined);
    if (use.opened) {
      if (!isCodex && prompt && expandsNatively(prompt, expandable, o.skill)) strict.push("native-command:" + /^\/\S+/.exec(prompt)![0]);
      else strict.push("skill-use:" + o.skill.name);
    }
  }
  const leading = !isCodex ? /^\/(\S+)/.exec(prompt)?.[1] : undefined;
  if (leading && skillAllowed(leading) && expandable.includes(leading)) {
    const native = skillUse([], { name: leading, roots: [] }, new Map(), { prompt, commands: expandable });
    if (native.opened) strict.push("native-command:/" + leading);
  }

  const markers = [...new Set(strict)].filter((x) => !PASSIVE_EXPOSURE_MARKERS.has(x));
  return { loaded: markers.length > 0, procedure: markers.length > 0, markers, foreign_reads: [] };
}

/** Reads transcript files and evaluates strictExposure with the raw JSON records intact for native slash-command skillUse(). */
export function readStrictExposure(arm: H2hArm, entry: Entry, files: string[], o: Omit<StrictExposureOptions, "rawRecords"> = {}): Exposure {
  const rawRecords = readTranscriptRecords(files);
  return strictExposure(arm, entry, events(rawRecords), { ...o, rawRecords });
}

/** Section 8's exposure for one session: loaded, procedure ran, and the markers that matched. files, when given, are the
 *  paths the session's tree holds at its end (GSD's planning files can be written by its own tools). Pass strict: true
 *  to require genuine unforced activation markers instead of the historical GEVA-540 installed-pack bug fallback. */
export function exposure(arm: H2hArm, entry: Entry, evs: Ev[], o: StrictExposureOptions & { strict?: boolean } = {}): Exposure {
  if (o.strict) return strictExposure(arm, entry, evs, o);
  if (!(ALL_ARMS as readonly string[]).includes(arm)) h2hFail("E_H2H_EXPOSURE", "unknown arm " + arm);
  const m = o.markers ?? readMarkers();
  const r = prepare(evs);
  const pack = PACK_OF[arm];
  if (!pack) return { loaded: false, procedure: false, markers: [], foreign_reads: [] };
  const pm = m.packs[pack]!;
  const loaded = loadedMarkers(pm, r, pack === "superpowers" ? pm.strings.banner! : pack === "ponystack" ? pm.strings.banner! : null);
  if ((arm === "gstack" || arm === "gstack-oneline") && entry === "bug") return { loaded: true, procedure: true, markers: ["installed-pack", ...loaded], foreign_reads: [] };
  const proc = procedureMarkers(arm, entry, m, r, o.files ?? []);
  return { loaded: loaded.length > 0, procedure: proc.length > 0, markers: [...loaded, ...proc], foreign_reads: [] };
}

/** arms-pins.json as part A writes it: an array of ArmInstall, an object with an arms array, or a map by arm. */
export function readInstalls(file: string): ArmInstall[] {
  const j = JSON.parse(readFileSync(file, "utf8"));
  const list: ArmInstall[] = Array.isArray(j) ? j : Array.isArray(j?.arms) ? j.arms : j && typeof j === "object" ? Object.values(j).filter((v): v is ArmInstall => !!v && typeof v === "object" && "roots" in (v as object)) : [];
  if (!list.length || list.some((a) => !(ALL_ARMS as readonly string[]).includes(a.arm) || !Array.isArray(a.roots))) h2hFail("E_H2H_EXPOSURE", file + " holds no ArmInstall records with an arm and its roots");
  return list;
}

/** The roots an arm's own home holds: its own, and those of the arm whose home it reuses. */
const ownRoots = (arm: H2hArm, installs: ArmInstall[]): Set<string> => {
  const by = new Map(installs.map((a) => [a.arm, a]));
  const out = new Set<string>();
  for (let a = by.get(arm), n = 0; a && n < 5; a = a.home_of ? by.get(a.home_of) : undefined, n++) for (const r of a.roots) out.add(r);
  return out;
};

/** The read audit: every path the session's tools (Read, Grep, Glob and their kin, and Bash commands) touch under an
 *  install root of another arm, as the arm's own install would not hold it; drive reads are listed apart. Without arm,
 *  every hit under any arm's roots is returned with that arm. */
export function readAudit(evs: Ev[], installs: ArmInstall[], arm?: H2hArm, home = SESSION_HOME): { foreign_reads: string[]; drive_reads: string[]; by_arm: Record<string, string[]> } {
  const own = arm ? ownRoots(arm, installs) : new Set<string>();
  const roots = installs.flatMap((a) => a.roots.filter((r) => !own.has(r)).map((r) => ({ arm: a.arm, abs: home + "/" + r.replace(/^\/+|\/+$/g, "") })));
  const forms = (abs: string) => [abs, "~" + abs.slice(home.length), "$HOME" + abs.slice(home.length), "${HOME}" + abs.slice(home.length)];
  const by_arm: Record<string, string[]> = {};
  const drive: string[] = [];
  for (const u of prepare(evs).uses) {
    const cands = READ_TOOLS.has(u.name!) ? [u.input?.file_path, u.input?.path, u.input?.notebook_path, u.input?.pattern].filter((x): x is string => typeof x === "string").map((p) => p.replace(/^~(?=\/)/, home)) : u.name === "Bash" && typeof u.input?.command === "string" ? [u.input.command] : [];
    for (const c of cands) {
      if (/\.capy\/drive/.test(c)) drive.push(u.name + ": " + c.slice(0, 200));
      for (const r of roots) {
        const hit = READ_TOOLS.has(u.name!) ? c === r.abs || c.startsWith(r.abs + "/") : forms(r.abs).some((f) => c.includes(f));
        if (hit) (by_arm[r.arm] ??= []).push(u.name + ": " + c.slice(0, 200));
      }
    }
  }
  for (const k of Object.keys(by_arm)) by_arm[k] = [...new Set(by_arm[k])];
  return { foreign_reads: [...new Set(Object.values(by_arm).flat())], drive_reads: [...new Set(drive)], by_arm };
}
