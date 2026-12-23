// Copyright (c) 2026 Garry Tan. MIT License.
// Step 6 of a week (lanes/weekly-stable/README.md): the session rows, the paired reading, the verdict and FLAG lines, the
// interim look, the public record (weekly.json), the results table gstack's results check reads, and the pilot's and the
// smoke's checks on their own outputs. Each model (Opus in Claude Code, Sol in Codex CLI, Neon in Claude Code via OpenRouter)
// is read on its own: its own pairs, look, verdict, INCOMPLETE limits, smoke and pilot; the record's top-level verdict is
// HOLD when any model is.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { readSessionRows, rng, sessionsByTrial } from "../../quick/laneb/analysis/analyze.ts";
import {
  buildSliceMatrix,
  classifyLanes,
  compareReliability,
  formatSliceMatrixMarkdown,
  summarizeReliability,
  type LaneCounts,
  type PairedReliabilityDelta,
  type RegressionGateResult,
  type ReliabilityTrial,
  type SliceMatrix,
  type SliceMatrixRow,
  type SliceTrialRow,
} from "../../src/runner/stats/reliability.ts";
import { relaunchRects, trialName } from "../../quick/laneb/l1/l1.ts";
import { parseLog, runProbes, type Rec } from "../../quick/laneb/l1/probes.ts";
import { newcombe } from "../delivery-route/analyze.ts";
import { namedOf } from "../delivery-route/b1d.ts";
import { detect } from "../delivery-route/detect.ts";
import { needsRerun } from "../delivery-route/money.ts";
import { pulledInputs, safetyStop, stepsSeen, type B1Row, type B1TableConfig } from "../delivery-route/table.ts";
import { callInput as codexCallInput, detect as codexLoads, readHookLog } from "../codex-hooks/r/detect.ts";
import { readThread, safetyStop as codexSafety } from "../codex-hooks/r/table.ts";
import { AGENT as CODEX_AGENT } from "../test-first/prepare-run.ts";
import { codexTranscript, detectB2 } from "../test-first/scorer.ts";
import { codexGstackLoads, codexListed, meteredEfforts, SKILL_LINES } from "../test-first/table.ts";
import type { SkillSwitch } from "./arms.ts";
import { setOwedReruns, type TaskSetSpec } from "./plan.ts";
import { armNamesOf, armOfLabel, baselineArmOf, CODEX, GSTACK_ARMS, isCodexModel, labelOf, modelOf, MODELS, NOT_DONE, PILOTS, RECORD, releasedNote, S390, SERIES, SERIES_FIRST_WEEK, seriesOfLabel, sessionsPerTaskOf, SOL_LINE, TASK_SET, WEEKLY, WEEKLY_ARM_NAMES, WEEKLY_ARMS, WEEKLY_CLAUDE_AGENT, WEEKLY_CODEX_AGENT, type GstackArm, type ModelKey, type WeeklyArm } from "./pins.ts";

// ---- Session rows: B1's row shape, plus when the session opened, the arm tar it ran, and exposure.
export type WeeklyRow = Omit<B1Row, "arm"> & {
  arm: WeeklyArm; responded: boolean; opened_at: string | null; tar_sha256: string | null;
  /** The model the session ran and its arm label (bare on Opus, cx-<arm> on Sol, neon-<arm> on Neon); absent defaults by model. */
  wing?: ModelKey; label?: string;
  /** Claude Code's init record lists gstack's skills (the "gstack" skill among them); null with no init record. */
  listing: boolean | null; listed: number | null;
  /** Skills the model saw by name only, with no description, from the session transcript; null when the transcript shows no skill list. */
  bare_skills?: number | null;
  /** Events gstack's routing hook logged, and the skills it routed to; null with no hook log. */
  hook_events: number | null; routed: string[] | null;
  /** Skill tool calls by name, and reads of a SKILL.md under ~/.claude/skills. On Codex: the gstack skills the session's calls
   *  named or Codex injected (a floor, #471: a brace-list read is not counted), and their count. */
  skill_calls: string[]; skill_reads: number;
  /** L1's start evidence (startedCells): a proxy session row, or a ledger reserve for the trial in the part's ledger mirror. */
  started?: boolean;
  /** Sol only: why its proxy request log can't be read (a torn line), so the session's metered efforts are unknown. */
  meter_error?: string;
  /** Verified reasoning effort for Codex sessions (recorded at table build time; reflects observed mismatch rather than expected). */
  effort?: string;
  /** Recorded model or effort mismatch reason on a Codex session (preserved even on infra rows so zero-mismatch gates fail closed). */
  config_mismatch?: string;
  /** Frozen MultiLang payload-pins sha256 from <part>/manifest.json when built from an L1 pulled part directory. */
  payload_pins_sha256?: string;
  /** L1 plan.json run_id when built from an L1 pulled part directory. */
  run_id?: string;
  /** What Claude Code's own init record says it ran, and its version; absent with no init record. */
  ran_model?: string; claude_code?: string;
  /** Optional trial wall-clock duration in milliseconds (from proxy opened_at/closed_at or result.json timestamps). */
  wall_ms?: number | null;
};
const CLAUDE_AGENT_NAMES: ReadonlySet<string> = new Set(["laneb-claude-code", WEEKLY_CLAUDE_AGENT.name]);
const CODEX_AGENT_NAMES: ReadonlySet<string> = new Set([CODEX_AGENT.name, WEEKLY_CODEX_AGENT.name]);
const OWN_WEEKLY: Record<WeeklyArm, string[]> = { candidate: ["/.claude/skills", "/.gstack"], stable: ["/.claude/skills", "/.gstack"], none: [] };
const blocks = (recs: Rec[]) => recs.filter((r) => r.type === "AssistantMessage").flatMap((r) => (Array.isArray(r.content) ? r.content : [])) as any[];
function armEvent(dir: string, events = "usersim-events.jsonl"): string | null {
  const f = join(dir, "evaluator", events);
  for (const l of existsSync(f) ? readFileSync(f, "utf8").split("\n") : []) { try { const e = JSON.parse(l); if (e?.event === "arm") return typeof e.tar_sha256 === "string" ? e.tar_sha256 : null; } catch { continue; } }
  return null;
}
const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const walk = (d: string): string[] => (existsSync(d) ? readdirSync(d).sort().flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)])) : []);
/** Agent execution wall time in ms: prefers result.agent_execution.started_at..finished_at (authoritative full agent interval, never truncating if a trailing proxy session died before drain() appended to proxy-sessions.jsonl), else falls back to min(opened_at)..max(closed_at) when result.exception_info is absent and every opened proxy session closed cleanly; never reads outer trial setup/verifier timestamps. */
function sessionWallMs(sessions: any[], result: any): number | undefined {
  const ae = result?.agent_execution;
  const rStart = typeof ae?.started_at === "string" ? Date.parse(ae.started_at) : NaN;
  const rEnd = typeof ae?.finished_at === "string" ? Date.parse(ae.finished_at) : NaN;
  if (Number.isFinite(rStart) && Number.isFinite(rEnd) && rEnd >= rStart) return rEnd - rStart;
  if (result?.exception_info) return undefined;
  let minOpen = Infinity;
  let maxClose = -Infinity;
  let hasOpen = false;
  let anyUnclosed = false;
  for (const s of sessions) {
    const o = typeof s?.opened_at === "string" ? Date.parse(s.opened_at) : NaN;
    const c = typeof s?.closed_at === "string" ? Date.parse(s.closed_at) : NaN;
    if (Number.isFinite(o)) {
      hasOpen = true;
      if (o < minOpen) minOpen = o;
      if (!Number.isFinite(c)) anyUnclosed = true;
    }
    if (Number.isFinite(c) && c > maxClose) maxClose = c;
  }
  if (hasOpen && !anyUnclosed && Number.isFinite(maxClose) && maxClose >= minOpen) return maxClose - minOpen;
  return undefined;
}
const patchExportFailed = (summary: any): string | null => {
  const p = summary?.patch;
  if (!p || typeof p !== "object" || p.skipped) return null;
  if (p.error) return "patch export failed (" + String(p.error).slice(0, 120) + ")";
  if (typeof p.rc === "number" && p.rc !== 0) return "patch export failed (rc=" + p.rc + ")";
  return null;
};
let LINES: any = null;

function openedSessionIds(dir: string, events = "usersim-events.jsonl"): string[] {
  const f = join(dir, "evaluator", events), out = new Set<string>();
  for (const l of existsSync(f) ? readFileSync(f, "utf8").split("\n") : []) {
    try { const e = JSON.parse(l); if (e?.event === "session_open" && typeof e.session === "string" && e.session) out.add(e.session); } catch { continue; }
  }
  return [...out];
}
function proxyOpenedSessions(paths: Iterable<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const p of paths) {
    if (!existsSync(p)) continue;
    for (const l of readFileSync(p, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        const e = JSON.parse(l);
        if ((e?.event === "session_open" || e?.event === "request" || e?.event === "charged_at_worst") && typeof e.trial === "string" && typeof e.session === "string" && e.session) {
          const key = trialName(e.trial);
          let set = out.get(key);
          if (!set) { set = new Set<string>(); out.set(key, set); }
          set.add(e.session);
        }
      } catch { continue; }
    }
  }
  return out;
}
const verifiedCostUsd = (rows: readonly { id?: unknown; spent_micros?: unknown }[], expectedIds?: Iterable<string>, minClosedCount = 0): number | null => {
  if (!rows.length || rows.length < minClosedCount) return null;
  if (!rows.every((r) => typeof r.spent_micros === "number" && Number.isSafeInteger(r.spent_micros) && r.spent_micros >= 0)) return null;
  if (expectedIds) {
    const closedIds = new Set(rows.map((r) => (typeof r.id === "string" ? r.id : "")));
    for (const id of expectedIds) if (!closedIds.has(id)) return null;
  }
  return rows.reduce((x, r) => x + (r.spent_micros as number), 0) / 1e6;
};
const verifiedCost = (cost: unknown): cost is number => typeof cost === "number" && Number.isFinite(cost) && cost >= 0;

const CAPY_DRIVE_PATH = /(?:^|\/)\.capy\/drive(?:\/|$)/i;
const USER_HOME_GSTACK_ROOT = /^\/(?:home|Users)\/[^/]+\/(?:\.agents\/skills|\.codex\/skills|\.claude\/skills|\.gstack|gstack|\.local\/share\/gstack)(?:\/|$)/;
const USER_HOME_PARENT_ROOT = /^\/(?:home|Users)\/[^/]+\/(?:\.agents|\.codex|\.claude)(?:\/|$)/;
const OUTSIDE_GSTACK_OR_SKILL_PATH = /(?:^|\/)gstack(?:\/|$)|(?:^|\/)SKILL\.md$/i;
const GSTACK_OR_SKILL_TERM = /(?:^|[^A-Za-z0-9_.-])(?:SKILL\.md|gstack)(?=$|[^A-Za-z0-9_-])/i;
const PARENT_GLOB_OR_SKILL = /[*?\[]|(?:^|\/)(?:skills|gstack|SKILL\.md)(?:\/|$)/i;

/** Gstack skill and install roots audited on Codex sessions (never bare target-repo SKILL.md or /testbed/skills/). */
export function codexAuditRoots(home = "/root"): string[] {
  const h = home.replace(/\/+$/, "") || "/root";
  const homes = h === "/root" ? ["/root"] : [h, "/root"];
  return homes.flatMap((base) => [
    base + "/.agents/skills",
    base + "/.codex/skills",
    base + "/.claude/skills",
    base + "/.gstack",
    base + "/gstack",
    base + "/.local/share/gstack",
  ]);
}

function codexAuditParentRoots(home: string): string[] {
  const h = home.replace(/\/+$/, "") || "/root";
  const homes = h === "/root" ? ["/root"] : [h, "/root"];
  return homes.flatMap((base) => [base + "/.agents", base + "/.codex", base + "/.claude"]);
}

function isBroadSearchRoot(normPath: string, home: string, parentRoots: readonly string[]): boolean {
  if (normPath === "/" || normPath === home || normPath === "/home" || normPath === "/Users" || normPath === "/opt" || normPath === "/usr") return true;
  if (/^\/(?:home|Users)\/[^/]+$/.test(normPath)) return true;
  return parentRoots.includes(normPath);
}

function expandCodexHomeVars(text: string, home: string): string {
  return text
    .replace(/(^|[\s='":;(&|<>])~(?=\/|$|[\s='":;)&|<>])/g, "$1" + home)
    .replace(/\$\{CODEX_HOME(?::?[-=?][^}]*)?\}|\$CODEX_HOME(?![A-Za-z0-9_])/g, home + "/.codex")
    .replace(/\$\{HOME(?::?[-=?][^}]*)?\}|\$HOME(?![A-Za-z0-9_])/g, home);
}

function normalizePosixPath(p: string): string {
  const norm = posix.normalize(p);
  return norm.length > 1 ? norm.replace(/\/+$/, "") || "/" : norm;
}

function isInsideDir(normPath: string, dir: string | null): boolean {
  if (dir === null) return false;
  const p = normalizePosixPath(normPath);
  const d = normalizePosixPath(dir);
  return d === "/" ? p.startsWith("/") : p === d || p.startsWith(d + "/");
}

function resolveWorkspaceRoot(cwd: string, home: string, allRoots: readonly string[]): string | null {
  const norm = normalizePosixPath(cwd);
  if (!norm.startsWith("/") || norm === "/" || norm === home) return null;
  if (allRoots.some((r) => norm === r || norm.startsWith(r + "/"))) return null;
  if (USER_HOME_GSTACK_ROOT.test(norm) || CAPY_DRIVE_PATH.test(norm)) return null;
  return norm;
}

function splitShellSegments(input: string): string[] {
  const segs: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        cur += input[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      cur += ch + input[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      if (cur.trim()) segs.push(cur);
      cur = "";
      if (ch === "|" && input[i + 1] === "|") i++;
      continue;
    }
    if (ch === "&" && input[i + 1] === "&") {
      if (cur.trim()) segs.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur);
  return segs;
}

interface ShellWord {
  text: string;
  redirect: boolean;
}

function parseShellWords(seg: string): { words: ShellWord[]; quotedBodies: string[] } {
  const words: ShellWord[] = [];
  const quotedBodies: string[] = [];
  let cur = "";
  let inWord = false;
  let nextIsRedirect = false;
  let quote: "'" | '"' | null = null;
  let qBody = "";
  const flush = () => {
    if (inWord) {
      words.push({ text: cur, redirect: nextIsRedirect });
      nextIsRedirect = false;
    }
    cur = "";
    inWord = false;
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < seg.length) {
        const nxt = seg[++i]!;
        cur += nxt;
        qBody += nxt;
      } else if (ch === quote) {
        if (qBody.length > 0 && /[\s/\\]/.test(qBody)) quotedBodies.push(qBody);
        qBody = "";
        quote = null;
      } else {
        cur += ch;
        qBody += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      cur += seg[++i]!;
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      qBody = "";
      inWord = true;
      continue;
    }
    if (ch === ">" || ch === "<") {
      flush();
      while (i + 1 < seg.length && (seg[i + 1] === ">" || seg[i + 1] === "<" || seg[i + 1] === "&")) i++;
      nextIsRedirect = true;
      continue;
    }
    if (/[\s&()]/.test(ch)) {
      flush();
      continue;
    }
    cur += ch;
    inWord = true;
  }
  if (quote && qBody.length > 0 && /[\s/\\]/.test(qBody)) quotedBodies.push(qBody);
  flush();
  return { words, quotedBodies };
}

function matchCodexAuditPath(
  raw: string,
  cwd: string,
  roots: readonly string[],
  parentRoots: readonly string[],
  workspaceRoot: string | null,
  onlyDrive: boolean,
  allowExactParent = true,
): string | null {
  const clean = raw.replace(/^["'{]+|["'}]+$/g, "");
  if (!clean || clean.startsWith("-")) return null;
  const normalized = normalizePosixPath(clean.startsWith("/") ? clean : posix.resolve(cwd, clean));
  if (CAPY_DRIVE_PATH.test(normalized)) return normalized;
  if (onlyDrive) return null;
  if (roots.some((r) => normalized === r || normalized.startsWith(r + "/"))) return normalized;
  if (USER_HOME_GSTACK_ROOT.test(normalized)) return normalized;
  for (const pr of parentRoots) {
    if (normalized === pr) {
      if (allowExactParent) return normalized;
      return null;
    }
    if (normalized.startsWith(pr + "/")) {
      const rel = normalized.slice(pr.length + 1);
      if (PARENT_GLOB_OR_SKILL.test(rel)) return normalized;
      return null;
    }
  }
  if (USER_HOME_PARENT_ROOT.test(normalized)) {
    const m = /^\/(?:home|Users)\/[^/]+\/(?:\.agents|\.codex|\.claude)(?:\/(.*))?$/.exec(normalized);
    if (m) {
      if (!m[1]) return allowExactParent ? normalized : null;
      if (PARENT_GLOB_OR_SKILL.test(m[1])) return normalized;
      return null;
    }
  }
  const pathLike = clean.includes("/") || !isInsideDir(cwd, workspaceRoot);
  if (pathLike && !isInsideDir(normalized, workspaceRoot) && OUTSIDE_GSTACK_OR_SKILL_PATH.test(normalized)) {
    return normalized;
  }
  return null;
}

function checkCodexToken(
  tok: string,
  curCwd: string,
  roots: readonly string[],
  parentRoots: readonly string[],
  workspaceRoot: string | null,
  onlyDrive: boolean,
): string | null {
  if (!tok) return null;
  const checkOne = (piece: string): string | null => {
    const trimmed = piece.replace(/^\{+|\}+$/g, "");
    if (!trimmed) return null;
    const direct = matchCodexAuditPath(trimmed, curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
    if (direct) return direct;
    const eq = trimmed.indexOf("=");
    if (eq > 0 && eq < trimmed.length - 1) {
      const rhs = matchCodexAuditPath(trimmed.slice(eq + 1), curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
      if (rhs) return rhs;
    }
    if (trimmed.startsWith("-")) {
      const slash = trimmed.indexOf("/");
      if (slash > 0) {
        const embedded = matchCodexAuditPath(trimmed.slice(slash), curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
        if (embedded) return embedded;
      }
    }
    if (trimmed.includes(":")) {
      for (const segTok of trimmed.split(":")) {
        if (!segTok) continue;
        const partHit = matchCodexAuditPath(segTok, curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
        if (partHit) return partHit;
      }
    }
    return null;
  };
  const whole = checkOne(tok);
  if (whole) return whole;
  if (tok.includes(",") || tok.includes("{") || tok.includes("}")) {
    for (const part of tok.split(",")) {
      const h = checkOne(part);
      if (h) return h;
    }
  }
  return null;
}

function findCodexAuditHit(
  input: string,
  baseCwd: string,
  home: string,
  roots: readonly string[],
  parentRoots: readonly string[],
  workspaceRoot: string | null,
  onlyDrive: boolean,
  depth = 0,
): string | null {
  const expanded = expandCodexHomeVars(input, home);
  let curCwd = baseCwd;
  for (const seg of splitShellSegments(expanded)) {
    const { words, quotedBodies } = parseShellWords(seg);
    if (!words.length) continue;
    if (words[0]!.text === "cd") {
      let i = 1;
      while (i < words.length && (words[i]!.text === "-L" || words[i]!.text === "-P" || words[i]!.text === "--")) {
        const stop = words[i]!.text === "--";
        i++;
        if (stop) break;
      }
      const target = words[i]?.text ?? home;
      if (target && target !== "-") {
        const nextCwd = normalizePosixPath(target.startsWith("/") ? target : posix.resolve(curCwd, target));
        const cdHit = matchCodexAuditPath(nextCwd, curCwd, roots, parentRoots, workspaceRoot, onlyDrive, false);
        if (cdHit) return cdHit;
        curCwd = nextCwd;
      }
      continue;
    }
    const segMentionsSkillOrGstack = !onlyDrive && GSTACK_OR_SKILL_TERM.test(seg);
    let outsideSearchRoot: string | null = null;
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi]!;
      const tok = w.text;
      const hit = checkCodexToken(tok, curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
      if (hit) return hit;
      if (segMentionsSkillOrGstack && wi > 0 && !w.redirect && !tok.startsWith("-") && (tok.startsWith("/") || tok === ".." || tok.startsWith("../"))) {
        const resolved = normalizePosixPath(tok.startsWith("/") ? tok : posix.resolve(curCwd, tok));
        if (!isInsideDir(resolved, workspaceRoot) && isBroadSearchRoot(resolved, home, parentRoots)) {
          outsideSearchRoot ??= resolved;
        }
      }
    }
    if (segMentionsSkillOrGstack && outsideSearchRoot) return outsideSearchRoot;
    if (depth < 1) {
      for (const body of quotedBodies) {
        const nested = findCodexAuditHit(body, curCwd, home, roots, parentRoots, workspaceRoot, onlyDrive, depth + 1);
        if (nested) return nested;
        for (const sub of body.split(/[\s"'`;|&()<>,]+/)) {
          const subHit = checkCodexToken(sub, curCwd, roots, parentRoots, workspaceRoot, onlyDrive);
          if (subHit) return subHit;
        }
      }
    }
  }
  return null;
}

function parseCallWorkdir(p: any): string | null {
  if (!p) return null;
  let obj: any = null;
  if (typeof p.arguments === "string") {
    try { obj = JSON.parse(p.arguments); } catch { obj = null; }
  } else if (p.arguments && typeof p.arguments === "object") {
    obj = p.arguments;
  }
  const wd = obj?.workdir ?? obj?.cwd ?? p.cwd;
  return typeof wd === "string" && wd.trim() ? wd.trim() : null;
}

/** Scoped Codex read audit over rollout JSONL texts: flags accesses to gstack skill roots (~/.agents/skills, ~/.codex/skills,
 *  ~/.claude/skills, ~/.gstack, ~/gstack, ~/.local/share/gstack, $HOME/..., $CODEX_HOME/skills, /root/...) and .capy/drive,
 *  while never flagging target-repository files like /testbed/SKILL.md. */
export function codexReadAudit(texts: readonly string[], home = "/root", opts: { onlyDrive?: boolean } = {}): string[] {
  const cleanHome = home.replace(/\/+$/, "") || "/root";
  const roots = codexAuditRoots(cleanHome);
  const parentRoots = codexAuditParentRoots(cleanHome);
  const allRoots = [...roots, ...parentRoots];
  const onlyDrive = opts.onlyDrive === true;
  const hits: string[] = [];
  const pushHit = (hit: string) => hits.push("codex read audit call " + (hits.length + 1) + ": " + hit.slice(0, 200));
  for (const text of texts) {
    let threadCwd = "/testbed";
    let workspaceRoot = resolveWorkspaceRoot(threadCwd, cleanHome, allRoots);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      const p = e?.payload ?? {};
      if ((e.type === "session_meta" || e.type === "turn_context") && typeof p.cwd === "string" && p.cwd.trim()) {
        const expandedThreadWd = expandCodexHomeVars(p.cwd.trim(), cleanHome);
        threadCwd = normalizePosixPath(expandedThreadWd.startsWith("/") ? expandedThreadWd : posix.resolve(threadCwd, expandedThreadWd));
        workspaceRoot = resolveWorkspaceRoot(threadCwd, cleanHome, allRoots);
        continue;
      }
      if (e.type === "response_item" && typeof p.type === "string" && p.type.endsWith("_call")) {
        const rawWd = parseCallWorkdir(p);
        let callCwd = threadCwd;
        if (rawWd) {
          const expandedWd = expandCodexHomeVars(rawWd, cleanHome);
          callCwd = normalizePosixPath(expandedWd.startsWith("/") ? expandedWd : posix.resolve(threadCwd, expandedWd));
          const wdHit = matchCodexAuditPath(callCwd, threadCwd, roots, parentRoots, workspaceRoot, onlyDrive, false);
          if (wdHit) { pushHit(wdHit); continue; }
        }
        const hit = findCodexAuditHit(codexCallInput(p), callCwd, cleanHome, roots, parentRoots, workspaceRoot, onlyDrive);
        if (hit) pushHit(hit);
        continue;
      }
      if (e.type === "event_msg" && p.type === "item_completed" && p.item?.type === "CommandExecution" && typeof p.item.id === "string" && p.item.id.startsWith("exec-")) {
        const cmdText = Array.isArray(p.item.command) ? p.item.command.join(" ") : typeof p.item.command === "string" ? p.item.command : "";
        const rawWd = typeof p.item.cwd === "string" && p.item.cwd.trim() ? p.item.cwd.trim() : null;
        let callCwd = threadCwd;
        if (rawWd) {
          const expandedWd = expandCodexHomeVars(rawWd, cleanHome);
          callCwd = normalizePosixPath(expandedWd.startsWith("/") ? expandedWd : posix.resolve(threadCwd, expandedWd));
          const wdHit = matchCodexAuditPath(callCwd, threadCwd, roots, parentRoots, workspaceRoot, onlyDrive, false);
          if (wdHit) { pushHit(wdHit); continue; }
        }
        const hit = findCodexAuditHit(cmdText, callCwd, cleanHome, roots, parentRoots, workspaceRoot, onlyDrive);
        if (hit) pushHit(hit);
        continue;
      }
      if (e.type === "response_item" && p.type === "message" && p.role === "user") {
        const msgText = (Array.isArray(p.content) ? p.content : []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
        if (msgText.includes("<skill>")) {
          for (const m of msgText.matchAll(/<path>([^<]+)<\/path>/g)) {
            const expandedPath = expandCodexHomeVars(m[1]!.trim(), cleanHome);
            const pathHit = matchCodexAuditPath(expandedPath, threadCwd, roots, parentRoots, workspaceRoot, onlyDrive);
            if (pathHit) pushHit(pathHit);
          }
        }
      }
    }
  }
  return hits;
}

export type WeeklyRowCtx = { part: string | null; sessions: Map<string, any[]>; home: string; metered?: Map<string, Set<string>>; meterError?: string | null; expectedEffort?: string; opened?: Map<string, Set<string>>; reservedCount?: Map<string, number> };

/** A Sol session's row from the weekly (or B2) Codex agent's records, on B2's outcome rules: graded when it has a verifier
 *  reward and a model response reached the agent, its root rollout was copied out, every thread ran gpt-6.2-sol at Sol's
 *  pinned effort (high; overridable via ctx.expectedEffort) in Codex 0.170.0, and the proxy metered at least one request for
 *  the trial, every one at that effort; a ledger cap stop is a cap stop; anything else is infrastructure. */
export function codexWeeklyRow(dir: string, ctx: WeeklyRowCtx): WeeklyRow | null {
  const config = readJson(join(dir, "config.json"));
  if (!config || !CODEX_AGENT_NAMES.has(String(config.agent?.name ?? ""))) return null;
  const result = readJson(join(dir, "result.json")), kwargs = config.agent.kwargs ?? {}, a = armOfLabel(String(kwargs.arm ?? ""));
  if (!a || !isCodexModel(a.model)) throw new Error("E_USAGE weekly table: " + dir + " has arm " + JSON.stringify(kwargs.arm) + ", not one of " + [...WEEKLY_ARM_NAMES.map((x) => labelOf("sol", x)), ...WEEKLY_ARM_NAMES.map((x) => labelOf("astra", x))].join(", "));
  const task = String(config.task?.path ?? result?.task_name ?? "").split("/").filter(Boolean).at(-1) ?? "?";
  const trial = String(result?.trial_name ?? dir.split("/").filter(Boolean).at(-1)), rows = ctx.sessions.get(trial) ?? [], last: any = rows.at(-1);
  const ev = join(dir, "evaluator"), summary = readJson(join(ev, "laneb-summary.json")), patchFile = join(dir, "artifacts", "logs", "artifacts", "model.patch"), patch = existsSync(patchFile) ? readFileSync(patchFile, "utf8") : "";
  const files = walk(join(ev, "codex-sessions")).filter((f) => /rollout-.*\.jsonl$/.test(f)), threads = files.map(readThread), texts = files.map((f) => readFileSync(f, "utf8"));
  const rootId: string | null = summary?.result?.thread_id ?? null;
  const root = threads.find((t) => rootId !== null && t.id === rootId) ?? (rootId === null ? threads.find((t) => t.parent === null) ?? null : null);
  const exc = result?.exception_info?.exception_type ?? null, rewards = result?.verifier_result?.rewards, keys = rewards && typeof rewards === "object" ? Object.keys(rewards) : [];
  const responded = (last ? (last.ok_responses ?? 0) > 0 : (summary?.session?.ok_responses ?? 0) > 0) || exc === "WeeklyPatchExportError";
  const efforts = [...new Set(threads.flatMap((t) => t.efforts))], metered = [...(ctx.metered?.get(trial) ?? [])].sort(), M = MODELS[a.model], wantEffort = a.model === "sol" ? (ctx.expectedEffort ?? M.effort) : M.effort;
  const v = keys.includes("reward") ? rewards.reward : keys.length === 1 ? rewards[keys[0]!] : undefined, raw = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  const reward = result && Number.isFinite(raw) ? raw : null, allowance = (last?.refused_budget ?? 0) > 0, time = exc === "AgentTimeoutError";
  const patchErr = patchExportFailed(summary);
  const allObservedModels = [...new Set(threads.flatMap((t) => t.models))];
  const modelMismatch = root
    ? (a.model === "astra" && root.models.length === 0
      ? "the root thread recorded no observed model in its rollout (expected " + M.id + ")"
      : root.models.some((m) => m !== M.id)
        ? "the root thread ran " + root.models.join("/") + ", not " + M.id
        : a.model === "astra" && allObservedModels.some((m) => m !== M.id)
          ? "a child thread ran " + allObservedModels.join("/") + ", not " + M.id
          : null)
    : null;
  const rolloutEffMismatch = efforts.some((e) => e !== wantEffort) ? "a thread ran at effort " + efforts.join("/") + ", not " + wantEffort : null;
  const meteredEffMismatch = metered.some((e) => e !== wantEffort) ? "the proxy metered a request at effort " + metered.join("/") + ", not " + wantEffort : null;
  const configMismatch = modelMismatch ?? rolloutEffMismatch ?? meteredEffMismatch;
  const observedEffort = meteredEffMismatch ? metered.join("/") : rolloutEffMismatch ? efforts.join("/") : wantEffort;
  const other = patchErr ? patchErr : !root ? "no rollout copied out for the root thread"
    : root.cli_version !== CODEX.version ? "the root rollout's Codex is " + root.cli_version + ", not " + CODEX.version
    : modelMismatch ? modelMismatch
    : rolloutEffMismatch ? rolloutEffMismatch
    : ctx.meterError ? ctx.meterError
    : !metered.length ? "no metered request for the trial in the proxy's request log"
    : meteredEffMismatch ? meteredEffMismatch : null;
  const limit = allowance ? "allowance stop" : time ? "time limit stop" : "";
  let outcome: B1Row["outcome"] = "infra", reason: string;
  if (exc === "LedgerCapStop") { outcome = "cap_stop"; reason = "ledger cap stop"; }
  else if (!result) reason = "no result.json";
  else if (exc === "WeeklyPatchExportError") reason = patchErr ?? "patch export failed (WeeklyPatchExportError)";
  else if (!responded) reason = "no model response reached the agent" + (exc ? " (" + exc + ")" : "");
  else if (other) reason = other;
  else if (reward === null) reason = "no verifier reward, verifier infrastructure error" + (limit ? " (" + limit + ")" : exc ? " (" + exc + ")" : "");
  else { outcome = "graded"; reason = limit ? limit + ", graded on the shipped diff" : exc ? exc + ", graded on the shipped diff" : "graded"; }
  const c = texts.length ? codexTranscript(texts) : null, gstack = a.arm !== "none";
  const loads = texts.length ? codexLoads(ev, (LINES ??= JSON.parse(readFileSync(SKILL_LINES, "utf8")))) : null;
  const hookFile = join(ev, "gstack-hooks", "hooks", "skill-route.log"), hook = existsSync(hookFile) ? readHookLog(ev, root?.id ?? loads?.root ?? null) : null;
  const rootText = root ? texts[threads.indexOf(root)] : undefined, listed = rootText === undefined ? null : codexListed([rootText]), calls = texts.length ? codexGstackLoads(texts) : [];
  const usage = summary?.session?.usage, auditHits = texts.length ? codexReadAudit(texts, ctx.home, { onlyDrive: gstack }) : [], wallMs = sessionWallMs(rows, result);
  const expectedSessions = new Set([...openedSessionIds(dir, "codex-agent-events.jsonl"), ...(ctx.opened?.get(trial) ?? [])]);
  return {
    schema: "b1-session/1", model: String(kwargs.upstream_model ?? "?"), part: ctx.part, arm: a.arm, task, trial, outcome, reason,
    pass: outcome === "graded" && reward !== null && reward >= 1, reward, allowance_stop: allowance, turn_cap: false,
    cost_usd: verifiedCostUsd(rows, expectedSessions, ctx.reservedCount?.get(trial) ?? 0),
    tokens: usage ? ["input_tokens", "cache_creation_input_tokens", "cache_creation_1h_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((x, k) => x + (Number(usage[k]) || 0), 0) : null,
    steps_seen: null, skill_loads: calls.length, safety_stop: codexSafety(existsSync(join(ev, "codex-events.jsonl")) ? readFileSync(join(ev, "codex-events.jsonl"), "utf8") : ""),
    audit_hits: auditHits, detect: c ? detectB2(c.recs, patch, c.cwd ?? "/testbed") : (null as unknown as B1Row["detect"]),
    wing: a.model, label: labelOf(a.model, a.arm),
    responded: outcome !== "cap_stop" && responded, opened_at: rows[0]?.opened_at ?? null, tar_sha256: armEvent(dir, "codex-agent-events.jsonl"),
    listing: listed === null ? null : listed.includes("gstack"), listed: listed === null ? null : listed.length,
    hook_events: hook === null ? null : hook.event === null ? 0 : hook.lines, routed: hook === null ? null : hook.named,
    skill_calls: calls, skill_reads: calls.length,
    effort: observedEffort,
    ...(expectedSessions.size > 0 ? { started: true } : {}),
    ...(configMismatch ? { config_mismatch: configMismatch } : {}),
    ...(wallMs !== undefined ? { wall_ms: wallMs } : {}),
    ...(ctx.meterError && outcome !== "cap_stop" ? { meter_error: ctx.meterError } : {}),
  };
}

/** How many skills Claude Code's first skill list gave the model by name only. It drops descriptions, never names, when the list
 *  outgrows a share of the context window, so the init record's names can't show it. */
export function bareSkills(transcript: string): number | null {
  const at = (parseLog(transcript) as any[]).find((r) => r?.attachment?.type === "skill_listing")?.attachment;
  return typeof at?.content === "string" ? at.content.split("\n").filter((l: string) => /^- \S+( \([^)]*\))?\s*$/.test(l)).length : null;
}
/** A Claude Code session's row (Opus on Anthropic or Neon on OpenRouter) from either laneb-weekly-claude or legacy
 *  laneb-claude-code, reusing B1's outcome, safety-stop, read-audit and detector logic without mutating frozen delivery-route. */
export function claudeWeeklyRow(dir: string, ctx: WeeklyRowCtx): WeeklyRow | null {
  const config = readJson(join(dir, "config.json"));
  if (!config || !CLAUDE_AGENT_NAMES.has(String(config.agent?.name ?? ""))) return null;
  const result = readJson(join(dir, "result.json")), kwargs = config.agent.kwargs ?? {}, rawArm = String(kwargs.arm ?? ""), a = armOfLabel(rawArm);
  if (!a || (a.model !== "opus" && a.model !== "neon")) throw new Error("E_USAGE weekly table: " + dir + " has arm " + JSON.stringify(kwargs.arm) + ", not one of " + [...WEEKLY_ARM_NAMES, ...WEEKLY_ARM_NAMES.map((x) => labelOf("neon", x))].join(", "));
  const task = String(config.task?.path ?? result?.task_name ?? "").split("/").filter(Boolean).at(-1) ?? "?";
  const trial = String(result?.trial_name ?? dir.split("/").filter(Boolean).at(-1));
  const msgs = join(dir, "evaluator", "sdk-messages.jsonl"), recs = existsSync(msgs) ? parseLog(readFileSync(msgs, "utf8")) : [];
  const p = runProbes(recs, { gstackRoots: [], investigatePrefix: null, home: ctx.home });
  const sessions = ctx.sessions.get(trial) ?? [], last: any = sessions.at(-1);
  const exc = result?.exception_info?.exception_type ?? null, rewards = result?.verifier_result?.rewards, keys = rewards && typeof rewards === "object" ? Object.keys(rewards) : [];
  const summary = readJson(join(dir, "evaluator", "laneb-summary.json"));
  const responded = (last ? (last.ok_responses ?? 0) > 0 : p.model_text || (summary?.session?.ok_responses ?? 0) > 0) || exc === "WeeklyPatchExportError";
  const v = keys.includes("reward") ? rewards.reward : keys.length === 1 ? rewards[keys[0]!] : undefined, raw = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  const patchErr = patchExportFailed(summary);
  const reward = result && Number.isFinite(raw) ? raw : null, allowance = (last?.refused_budget ?? 0) > 0;
  let outcome: B1Row["outcome"] = "infra", reason: string;
  if (exc === "LedgerCapStop") { outcome = "cap_stop"; reason = "ledger cap stop"; }
  else if (!result) reason = "no result.json";
  else if (exc === "WeeklyPatchExportError") reason = patchErr ?? "patch export failed (WeeklyPatchExportError)";
  else if (!responded) reason = "no model response reached the agent" + (exc ? " (" + exc + ")" : "");
  else if (patchErr) reason = patchErr;
  else if (reward === null) reason = "no verifier reward, verifier infrastructure error" + (allowance ? " (allowance stop)" : p.turn_cap ? " (turn cap)" : exc ? " (" + exc + ")" : "");
  else { outcome = "graded"; reason = allowance ? "allowance stop, graded on the shipped diff" : p.turn_cap ? "turn cap, graded on the shipped diff" : exc ? exc + ", graded on the shipped diff" : "graded"; }
  const cc = join(dir, "evaluator", "claude-projects");
  const main = existsSync(cc) ? readdirSync(cc).flatMap((d) => (statSync(join(cc, d)).isDirectory() ? readdirSync(join(cc, d)).filter((f) => f.endsWith(".jsonl")).map((f) => join(cc, d, f)) : [])) : [];
  const transcript = main.length === 1 ? readFileSync(main[0]!, "utf8") : null;
  const patchFile = join(dir, "artifacts", "logs", "artifacts", "model.patch"), usage = summary?.session?.usage;
  const init = recs.find((r) => r.type === "SystemMessage" && Array.isArray(r.init?.skills))?.init;
  const logFile = join(dir, "evaluator", "gstack-hooks", "hooks", "skill-route.log"), log = existsSync(logFile) ? readFileSync(logFile, "utf8") : null;
  const b = blocks(recs), wallMs = sessionWallMs(sessions, result);
  const expectedSessions = new Set([...openedSessionIds(dir, "usersim-events.jsonl"), ...(ctx.opened?.get(trial) ?? [])]);
  return {
    schema: "b1-session/1", model: String(kwargs.upstream_model ?? "?"), part: ctx.part, arm: a.arm, task, trial, outcome, reason,
    pass: outcome === "graded" && reward !== null && reward >= 1, reward, allowance_stop: allowance, turn_cap: p.turn_cap,
    cost_usd: verifiedCostUsd(sessions, expectedSessions, ctx.reservedCount?.get(trial) ?? 0),
    tokens: usage ? ["input_tokens", "cache_creation_input_tokens", "cache_creation_1h_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((x, k) => x + (Number(usage[k]) || 0), 0) : null,
    steps_seen: transcript === null ? null : stepsSeen(transcript), skill_loads: 0,
    safety_stop: transcript !== null && safetyStop(transcript),
    audit_hits: p.audit_hits.filter((h) => !OWN_WEEKLY[a.arm].some((o) => h.includes(ctx.home + o + "/") || h.endsWith(ctx.home + o))),
    detect: detect(recs, existsSync(patchFile) ? readFileSync(patchFile, "utf8") : ""),
    wing: a.model, label: labelOf(a.model, a.arm),
    responded: outcome !== "cap_stop" && ((last ? (last.ok_responses ?? 0) > 0 : b.length > 0 || (summary?.session?.ok_responses ?? 0) > 0) || exc === "WeeklyPatchExportError"), opened_at: sessions[0]?.opened_at ?? null, tar_sha256: armEvent(dir),
    ...(typeof init?.model === "string" ? { ran_model: init.model } : {}), ...(typeof init?.claude_code_version === "string" ? { claude_code: init.claude_code_version } : {}),
    listing: init ? init.skills.includes("gstack") : null, listed: init ? init.skills.length : null,
    bare_skills: transcript === null ? null : bareSkills(transcript),
    hook_events: log === null ? null : log.split("\n").filter((l) => /\bevent=/.test(l)).length, routed: namedOf(log),
    skill_calls: b.filter((x) => x?.name === "Skill" && x.input).map((x) => String(x.input?.skill ?? "").replace(/^\//, "")),
    skill_reads: b.filter((x) => x?.name === "Read" && x.input && /\/\.claude\/skills\/.+\/SKILL\.md$/.test(String(x.input?.file_path ?? ""))).length,
    ...(expectedSessions.size > 0 ? { started: true } : {}),
    ...(wallMs !== undefined ? { wall_ms: wallMs } : {}),
  };
}

export function weeklyRow(dir: string, ctx: WeeklyRowCtx): WeeklyRow | null {
  const name = String(readJson(join(dir, "config.json"))?.agent?.name ?? "");
  if (CODEX_AGENT_NAMES.has(name)) return codexWeeklyRow(dir, ctx);
  return claudeWeeklyRow(dir, ctx);
}
/** A job's L1 part id from L1's folder layout, <part>/pulled/jobs/<job>; null outside that layout. */
const layoutPart = (dir: string) => /([^/]+)\/pulled\/jobs\/[^/]+\/?$/.exec(dir)?.[1] ?? null;
/** Distinct ledger reserve IDs per trial in the part work dir's ledger mirror (<work>/host/ledger.jsonl), the evidence L1's
 *  relaunch reads besides proxy rows: the proxy writes a session's row only when it closes. */
function reservedSessions(jobDir: string): Map<string, Set<string>> {
  const mirror = join(jobDir, "../../../../host/ledger.jsonl"), out = new Map<string, Set<string>>();
  const lines = existsSync(mirror) ? readFileSync(mirror, "utf8").split("\n") : [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const r = JSON.parse(lines[i]!);
      if (r?.kind === "reserve" && r.trial) {
        const key = trialName(String(r.trial));
        let set = out.get(key);
        if (!set) { set = new Set<string>(); out.set(key, set); }
        set.add(typeof r.id === "string" && r.id ? r.id : "#" + i);
      }
    } catch { continue; }
  }
  return out;
}
/** Every trial folder under the config's jobs, each job folder read once; one trial found in two folders is refused, so no
 *  session counts twice. Each row's part is L1's part id from the folder layout, else the config's label (pre-run change 4
 *  section 2), so a Harbor job suffix never hides an attempt 2; a job with neither is refused. Each proxy request log is read
 *  on its own: a torn one (a line that is not JSON) fails only the Sol sessions of its own part, or every Sol session when the
 *  config names it apart from any job, and never stops the table, so Opus and Neon rows stand. */
export function buildWeeklyTable(cfg: B1TableConfig & { requests?: string[]; expectedEffort?: string }): WeeklyRow[] {
  const sessions = sessionsByTrial(readSessionRows(cfg.sessions)), out: WeeklyRow[] = [], jobs = new Set<string>(), trials = new Map<string, string>();
  const requests = new Set((cfg.requests ?? []).map((p) => realpathSync(p)));
  const allRequestLogs = new Set(requests);
  const codexJob = (d: string) => readdirSync(d).some((t) => CODEX_AGENT_NAMES.has(String(readJson(join(d, t, "config.json"))?.agent?.name ?? "")));
  const ownLog = (real: string) => { const q = join(real, "../../out/proxy-requests.jsonl"); return layoutPart(real) && existsSync(q) ? realpathSync(q) : null; };
  for (const job of cfg.jobs) {
    const real = realpathSync(job.dir), q = ownLog(real);
    if (q) {
      allRequestLogs.add(q);
      if (codexJob(real)) requests.add(q);
    }
  }
  const opened = proxyOpenedSessions(allRequestLogs);
  const metered = new Map<string, Set<string>>(), torn = new Map<string, string>();
  for (const q of requests) {
    try { for (const [t, e] of meteredEfforts([q])) metered.set(t, new Set([...(metered.get(t) ?? []), ...e])); }
    catch (e) { const m = (e as Error).message; if (!m.startsWith("E_B2_TABLE ")) throw e; torn.set(q, "the proxy's request log is torn (" + m.slice("E_B2_TABLE ".length) + ")"); }
  }
  const owned = new Set(cfg.jobs.map((j) => ownLog(realpathSync(j.dir))).filter((x): x is string => x !== null));
  const loose = (cfg.requests ?? []).map((p) => realpathSync(p)).filter((p) => !owned.has(p)).map((p) => torn.get(p)).find(Boolean) ?? null;
  for (const job of cfg.jobs) {
    const real = realpathSync(job.dir);
    if (jobs.has(real)) continue;
    jobs.add(real);
    const part = layoutPart(real) ?? job.part ?? null;
    if (!part) throw new Error("E_USAGE job " + job.dir + " names no L1 part: its path is not <part>/pulled/jobs/<job> and the config gives none");
    const fromLayout = layoutPart(real) !== null;
    const partManifest = fromLayout ? readJson(join(real, "../../../manifest.json")) : null;
    const partPinsSha = typeof partManifest?.multilang_payload_pins_sha256 === "string" && /^[0-9a-f]{64}$/.test(partManifest.multilang_payload_pins_sha256) ? partManifest.multilang_payload_pins_sha256 : undefined;
    const workPlan = fromLayout ? readJson(join(real, "../../../../plan.json")) : null;
    const workRunId = typeof workPlan?.run_id === "string" && workPlan.run_id.trim() ? workPlan.run_id.trim() : undefined;
    const reserved = fromLayout ? reservedSessions(real) : new Map<string, Set<string>>(), q = ownLog(real), meterError = (q && torn.get(q)) || loose;
    const reservedCount = new Map<string, number>([...reserved].map(([k, v]) => [k, v.size]));
    for (const name of readdirSync(job.dir).sort()) {
      const d = join(job.dir, name);
      if (!statSync(d).isDirectory()) continue;
      const row = weeklyRow(d, { part, sessions, home: cfg.home ?? "/root", metered, meterError, expectedEffort: cfg.expectedEffort, opened, reservedCount });
      if (!row) continue;
      if (trials.has(row.trial)) throw new Error("E_USAGE trial " + row.trial + " appears twice, in " + trials.get(row.trial) + " and " + d + "; a session is read once");
      trials.set(row.trial, d);
      out.push({
        ...row,
        started: row.started === true || row.opened_at !== null || (sessions.get(row.trial)?.length ?? 0) > 0 || (opened.get(row.trial)?.size ?? 0) > 0 || (reserved.get(row.trial)?.size ?? 0) > 0,
        ...(partPinsSha ? { payload_pins_sha256: partPinsSha } : {}),
        ...(workRunId ? { run_id: workRunId } : {}),
      });
    }
  }
  return out;
}
/** Refuses a trial that appears twice in a table, from any source (pre-run change 4 section 7). */
export function uniqueTrials<T extends { trial: string }>(rows: T[], source: string): T[] {
  const seen = new Set<string>();
  for (const r of rows) { if (seen.has(r.trial)) throw new Error("E_USAGE trial " + r.trial + " appears twice in " + source + "; a session is read once"); seen.add(r.trial); }
  return rows;
}
/** Sessions a relaunch replaced (pre-run change 4 section 2): in part P, rows L1 counts as never started (no proxy row and no
 *  ledger reserve), for a task and arm that P-relaunch ran, up to the number of rows P-relaunch holds there. */
export function replacedTrials(rows: WeeklyRow[]): Set<string> {
  const key = (p: string, t: string, a: string) => p + "\t" + t + "\t" + a, left = new Map<string, number>(), out = new Set<string>();
  for (const r of rows) if (/-relaunch$/.test(r.part ?? "")) { const k = key(r.part!.slice(0, -"-relaunch".length), r.task, r.arm); left.set(k, (left.get(k) ?? 0) + 1); }
  for (const r of [...rows].sort((a, b) => a.trial.localeCompare(b.trial))) {
    const k = key(r.part ?? "", r.task, r.arm), n = left.get(k) ?? 0;
    if (n > 0 && !(r.started ?? r.opened_at !== null) && r.outcome !== "graded") { out.add(r.trial); left.set(k, n - 1); }
  }
  return out;
}
/** An infrastructure session (no model response) reruns once, in a part of its own after its part ends. */
export function owed(runs: { part: string; dir: string }[], expectedEffort?: string) {
  const rows = uniqueTrials(runs.flatMap((r) => { const c = pulledInputs(r.dir, r.part); return c.jobs.length ? buildWeeklyTable({ ...c, ...(expectedEffort !== undefined ? { expectedEffort } : {}) }) : []; }), "the attempt-2 planner's pulls of " + runs.map((r) => r.part).join(", ")), gone = replacedTrials(rows), owe = rows.filter((r) => needsRerun(r as unknown as B1Row) && !gone.has(r.trial) && !r.meter_error);
  const n = new Map<string, number>(), label = (r: WeeklyRow) => r.label ?? r.arm;
  for (const r of owe) n.set(r.task + "\t" + label(r), (n.get(r.task + "\t" + label(r)) ?? 0) + 1);
  return { owed: owe.map((r) => ({ task: r.task, arm: label(r), reason: r.reason })), rects: relaunchRects([...n].map(([k, replicates]) => ({ task: k.split("\t")[0]!, arm: k.split("\t")[1]!, replicates }))) };
}
setOwedReruns(owed);

/** A row's model: its wing; a row with none is inferred from its model id (Sol, Neon, Astra, else Opus). */
export const wingOf = (r: { wing?: ModelKey; model?: string }): ModelKey => r.wing ?? (r.model === MODELS.sol.id ? "sol" : r.model === MODELS.neon.id ? "neon" : r.model === MODELS.astra.id ? "astra" : "opus");
/** One model's rows. */
export const ofModel = (rows: WeeklyRow[], m: ModelKey) => rows.filter((r) => wingOf(r) === m);
/** Any attempt that started, reached the model, or graded without verified non-negative finite proxy settlement is unsettled, never $0; a malformed non-null cost_usd is unsettled too. */
export const unsettledCost = (r: WeeklyRow): boolean =>
  (r.cost_usd !== null && r.cost_usd !== undefined && !verifiedCost(r.cost_usd)) ||
  ((r.outcome === "graded" || r.responded || (r.started ?? r.opened_at != null)) && !verifiedCost(r.cost_usd));
export const astraUnsettled = unsettledCost;
/** An Astra attempt that failed containment: positive evidence (a read-audit hit, gstack in a plain session's listing or a
 *  hook log) on any attempt, graded or not, or a graded plain session whose listing was never read. */
export const astraContaminated = (r: WeeklyRow) =>
  r.audit_hits.length > 0 || (r.arm === "none" && (r.listing === true || (r.hook_events ?? null) !== null || (r.outcome === "graded" && r.listing !== false)));
/** Astra's zero-mismatch and zero-containment rules over every attempt (a retried or ungraded one included), for its smoke and pilot. */
export const astraIntegrity = (rows: WeeklyRow[]) => {
  const mismatch = rows.filter((r) => Boolean(r.config_mismatch) || (r.effort && r.effort !== MODELS.astra.effort)).length, contam = rows.filter(astraContaminated).length;
  return [...(mismatch ? [mismatch + " session(s) had a model or effort mismatch"] : []), ...(contam ? [contam + " session(s) failed containment"] : [])];
};

// ---- Pairs and cluster-robust statistics (preregistration section 3, pre-run change 1 sections 4 and 5).
const graded = (r: WeeklyRow) => r.outcome === "graded";
const attempt2 = (r: WeeklyRow) => /-a2$/.test(r.part ?? "");
const openOrder = (a: WeeklyRow, b: WeeklyRow) => (a.opened_at ?? "~").localeCompare(b.opened_at ?? "~") || a.trial.localeCompare(b.trial);
/** A task's graded sessions for an arm, in session-open order, at most the arm's planned count for its wing. */
export function gradedOf(rows: WeeklyRow[], task: string, arm: WeeklyArm, model?: ModelKey): WeeklyRow[] {
  const cap = model ? sessionsPerTaskOf(model, arm) : WEEKLY_ARMS[arm].sessions;
  return rows.filter((r) => r.task === task && r.arm === arm && graded(r)).sort(openOrder).slice(0, cap);
}
export type Pair = { task: string; k: number; c: number; s: number };
/** Every task's paired sessions: the k-th graded candidate session with the k-th graded baseline session (stable, or none for 2-arm Astra), in open order. */
export function pairsOf(rows: WeeklyRow[], tasks: string[], baselineArm: WeeklyArm = "stable", model?: ModelKey): Pair[] {
  const out: Pair[] = [];
  for (const t of tasks) { const c = gradedOf(rows, t, "candidate", model), s = gradedOf(rows, t, baselineArm, model); for (let k = 0; k < Math.min(c.length, s.length); k++) out.push({ task: t, k: k + 1, c: c[k]!.pass ? 1 : 0, s: s[k]!.pass ? 1 : 0 }); }
  return out;
}
export type Stat = { n: number; tasks: number; d: number; se: number; z: number; lo: number; hi: number; bound: number; disagree: number; rho: number | null; mdd: number };
/** Candidate minus stable over pairs, with the preregistration's cluster-robust variance by task:
 *  V = G/(G-1) x sum over tasks of (s_g - n_g D)^2 / N^2, and the interval D +/- bound x sqrt(V). */
export function clusterStat(pairs: Pair[], bound: number): Stat {
  const N = pairs.length, by = new Map<string, { s: number; n: number }>();
  for (const p of pairs) { const g = by.get(p.task) ?? { s: 0, n: 0 }; g.s += p.c - p.s; g.n++; by.set(p.task, g); }
  const G = by.size, D = N ? pairs.reduce((x, p) => x + p.c - p.s, 0) / N : 0;
  const V = G > 1 ? (G / (G - 1)) * [...by.values()].reduce((x, g) => x + (g.s - g.n * D) ** 2, 0) / (N * N) : NaN, se = Math.sqrt(V);
  const iid = N > 1 ? pairs.reduce((x, p) => x + (p.c - p.s - D) ** 2, 0) / (N - 1) / N : NaN, m = N / G;
  const rho = iid > 0 && m > 1 ? (V / iid - 1) / (m - 1) : null;
  return { n: N, tasks: G, d: D, se, z: se > 0 ? D / se : se === 0 && D !== 0 ? Math.sign(D) * Infinity : 0, lo: D - bound * se, hi: D + bound * se, bound, disagree: N ? pairs.filter((p) => p.c !== p.s).length / N : 0, rho, mdd: (S390.zEnd + S390.zPower) * se };
}
/** A stop or a verdict (pre-run change 4 section 1): HOLD when the interval at bound SE lies wholly below 0, GAIN when it
 *  lies wholly above. Both tests are strict, so a z of exactly the bound is neither, as gstack's HOLD check (hi below 0) reads it. */
export function beyond(d: number, se: number, bound: number): "HOLD" | "GAIN" | null {
  return d + bound * se < 0 ? "HOLD" : d - bound * se > 0 ? "GAIN" : null;
}
/** Candidate minus none: each task's first graded candidate session against its none session, Newcombe's 95% interval. */
export function vsNone(rows: WeeklyRow[], tasks: string[]) {
  let a = 0, b = 0, c = 0, d = 0;
  for (const t of tasks) { const x = gradedOf(rows, t, "candidate")[0], y = gradedOf(rows, t, "none")[0]; if (!x || !y) continue; if (x.pass && y.pass) a++; else if (x.pass) b++; else if (y.pass) c++; else d++; }
  return { pairs: a + b + c + d, ...newcombe(a, b, c, d) };
}
/** The cost ratio, candidate over stable: the geometric mean over tasks of the ratio of each arm's mean dollars per graded
 *  session, with a 95% bootstrap interval over tasks (10,000 resamples, L1's generator seeded with the week's seed). */
export function costRatio(rows: WeeklyRow[], tasks: string[], seed: number, resamples: number = S390.bootstrap, baselineArm: WeeklyArm = "stable", model?: ModelKey) {
  const mean = (xs: WeeklyRow[]) => xs.reduce((x, r) => x + (r.cost_usd ?? 0), 0) / xs.length;
  const logs = tasks.flatMap((t) => { const c = gradedOf(rows, t, "candidate", model).filter((r) => (r.cost_usd ?? 0) > 0), s = gradedOf(rows, t, baselineArm, model).filter((r) => (r.cost_usd ?? 0) > 0); return c.length && s.length ? [Math.log(mean(c) / mean(s))] : []; });
  if (!logs.length) return null;
  const r = rng(seed), means: number[] = [];
  for (let i = 0; i < resamples; i++) { let x = 0; for (let j = 0; j < logs.length; j++) x += logs[Math.floor(r() * logs.length)]!; means.push(x / logs.length); }
  means.sort((x, y) => x - y);
  return { tasks: logs.length, ratio: Math.exp(logs.reduce((x, y) => x + y, 0) / logs.length), lo: Math.exp(means[Math.floor(0.025 * resamples)]!), hi: Math.exp(means[Math.ceil(0.975 * resamples) - 1]!) };
}

const PRE_START_BUILD_ERROR = "no model response reached the agent (RuntimeError)";
const preStartBuildError = (r: WeeklyRow) =>
  r.outcome === "infra" && !r.responded && !(r.started ?? r.opened_at !== null) && r.reason === PRE_START_BUILD_ERROR;

// ---- The interim look (pre-run change 1 section 5, change 4 sections 1 and 2): the first lookTasks tasks in run order,
// once every arm of each has settled. It prints STOP or CONTINUE and no estimate.
export function openCells(rows: WeeklyRow[], tasks: string[], model?: ModelKey): string[] {
  const gone = replacedTrials(rows), arms = model ? armNamesOf(model) : WEEKLY_ARM_NAMES;
  return tasks.flatMap((t) => arms.flatMap((a) => {
    const planned = model ? sessionsPerTaskOf(model, a) : WEEKLY_ARMS[a].sessions;
    const mine = rows.filter((r) => r.task === t && r.arm === a && !gone.has(r.trial)), first = mine.filter((r) => !attempt2(r)), owe = first.filter((r) => needsRerun(r as unknown as B1Row)).length;
    if (mine.some((r) => r.meter_error)) return [t + " " + a + ": the proxy's request log is torn, so its sessions' metered efforts are unknown"];
    const a2 = mine.filter(attempt2);
    const startedA2 = a2.filter((r) => (r.started ?? r.opened_at !== null) || r.outcome === "cap_stop").length;
    const buildErrA2 = Math.min(first.filter(preStartBuildError).length, a2.filter(preStartBuildError).length);
    const ran = startedA2 + buildErrA2;
    if (first.length < planned) return [t + " " + a + ": " + first.length + " of " + planned + " sessions"];
    return ran < owe ? [t + " " + a + ": " + owe + " attempt 2 owed, " + ran + " ran"] : [];
  }));
}
/** One model's look, on that model's rows only. */
export function look(all: WeeklyRow[], run: string[], dropped: string[], model: ModelKey = "opus", lookTasks: number = S390.look.tasks) {
  const rows = ofModel(all, model), tasks = run.slice(0, lookTasks).filter((t) => !dropped.includes(t)), open = openCells(rows, tasks, model);
  if (open.length) return { ready: false as const, stop: null, stat: null, tasks, open };
  const stat = clusterStat(pairsOf(rows, tasks, baselineArmOf(model), model), S390.look.z);
  return { ready: true as const, stop: beyond(stat.d, stat.se, S390.look.z), stat, tasks, open };
}

// ---- The week's verdict and record.
/** A verdict as published. A released comparison (pre-run change 13) says REGRESSION where a candidate week says HOLD. */
export type Verdict = "HOLD" | "REGRESSION" | "GAIN" | "NO_CHANGE" | "INCOMPLETE";
export type ReadingTaskSet = Pick<TaskSetSpec, "record" | "area" | "strata" | "lookTasks" | "maxDropped" | "maxUngraded"> & { mddPoints?: number };
export type WeekInput = {
  rows: WeeklyRow[]; run: string[]; dropped: string[]; seed: number;
  /** The model this reading is for; its rows only are read. Opus when not given. */
  model?: ModelKey;
  /** Optional task-set parameters for pluggable v2 task sets; defaults to frozen v1 (S390). */
  taskSet?: ReadingTaskSet;
  /** Expected Sol reasoning effort bound to the resolved week; mismatched or mixed row efforts mark Sol INCOMPLETE. */
  expectedEffort?: string;
  /** Reasons the week is INCOMPLETE before any reading. */
  incomplete: string[];
  /** FLAG lines decided outside the reading: an exposure change the smoke saw, a bridge week. */
  flags: string[];
  /** The look's stop, when the week stopped there. */
  stoppedAt: "HOLD" | "GAIN" | null;
};
const pts = (x: number) => 100 * x;
const f1 = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(1);
/** The week's reading. After a stop at the look, every count and statistic reads only the look's tasks. */
export function reading(w: WeekInput) {
  const model = w.model ?? "opus";
  const lookTasks = w.taskSet?.lookTasks ?? S390.look.tasks;
  const maxDropped = w.taskSet?.maxDropped ?? S390.maxDropped;
  const maxUngraded = w.taskSet?.maxUngraded ?? S390.maxUngraded;
  const mddPoints = w.taskSet?.mddPoints ?? S390.mddPoints;
  const area = w.taskSet?.area ?? TASK_SET.area;
  const runSet = new Set(w.run), modelDropped = w.dropped.filter((t) => runSet.has(t));
  const early = w.stoppedAt !== null, kept = w.run.slice(0, early ? lookTasks : w.run.length).filter((t) => !w.dropped.includes(t)), why = [...w.incomplete], flags = [...w.flags];
  const rows = ofModel(w.rows, model).filter((r) => kept.includes(r.task));
  if (modelDropped.length > maxDropped) why.push("the contamination check dropped " + modelDropped.length + " tasks, more than " + maxDropped);
  const torn = rows.filter((r) => r.meter_error).length;
  if (torn) why.push("a proxy request log is torn, so " + torn + " session" + (torn === 1 ? "'s" : "s'") + " metered efforts can't be checked");
  const capStop = rows.some((r) => r.outcome === "cap_stop");
  if (capStop) why.push("a ledger item hit a cap stop");
  const codexWing = isCodexModel(model), wingName = model === "astra" ? "Astra" : "Sol", baselineArm = baselineArmOf(model), activeArms = armNamesOf(model);
  const gradedCodex = codexWing ? rows.filter((r) => r.outcome === "graded") : [];
  const effs = [...new Set(gradedCodex.filter((r) => r.effort).map((r) => r.effort!))];
  const missingEff = gradedCodex.filter((r) => !r.effort).length;
  const expectedCodexEff = codexWing ? (w.expectedEffort ?? (model === "astra" ? MODELS.astra.effort : undefined)) : undefined;
  if (model === "astra") {
    const allAstra = ofModel(w.rows, model);
    const mismatches = allAstra.filter((r) => Boolean(r.config_mismatch) || (expectedCodexEff && r.effort && r.effort !== expectedCodexEff));
    if (mismatches.length) why.push(mismatches.length + " Astra session" + (mismatches.length === 1 ? " had" : "s had") + " a model or effort mismatch (" + (mismatches[0]!.config_mismatch ?? ("effort " + mismatches[0]!.effort + ", not " + expectedCodexEff)) + ")");
    const unsettled = rows.filter(astraUnsettled);
    if (unsettled.length) why.push(unsettled.length + " paid Astra session" + (unsettled.length === 1 ? " is" : "s are") + " missing verified proxy cost_usd settlement");
    const contam = rows.filter(astraContaminated);
    if (contam.length) why.push(contam.length + " Astra session" + (contam.length === 1 ? " failed" : "s failed") + " containment (" + contam[0]!.arm + " on " + contam[0]!.task + ")");
  }
  if (codexWing && expectedCodexEff && (model === "astra" || expectedCodexEff !== "low") && missingEff > 0) {
    why.push(missingEff + " graded " + wingName + " session" + (missingEff === 1 ? " is" : "s are") + " missing a verified effort field for effort " + expectedCodexEff);
  }
  if (codexWing && effs.length > 1) why.push(wingName + " sessions mixed reasoning efforts (" + effs.join(", ") + ")");
  else if (codexWing && expectedCodexEff && effs.length === 1 && effs[0] !== expectedCodexEff) why.push(wingName + " sessions ran at effort " + effs[0] + ", not " + expectedCodexEff);
  const effort = codexWing ? (effs[0] ?? expectedCodexEff ?? MODELS[model].effort) : MODELS[model].effort;
  const totalKept = w.run.filter((t) => !w.dropped.includes(t)).length;
  const share = totalKept ? kept.length / totalKept : 1;
  const ungraded = Object.fromEntries(WEEKLY_ARM_NAMES.map((a) => [a, kept.reduce((x, t) => x + Math.max(0, sessionsPerTaskOf(model, a) - gradedOf(rows, t, a, model).length), 0)])) as Record<WeeklyArm, number>;
  const ungradedScale = model === "astra" ? (w.run.length ? kept.length / w.run.length : 1) : early ? share : 1;
  for (const a of activeArms) { const max = Math.floor(maxUngraded[a] * ungradedScale); if (ungraded[a] > max) why.push(a + " has " + ungraded[a] + " of " + kept.length * sessionsPerTaskOf(model, a) + " sessions ungraded, more than " + max); }
  const bound = early ? S390.look.z : S390.zEnd;
  const stat = clusterStat(pairsOf(rows, kept, baselineArm, model), bound);
  if (stat.tasks < 2 || !Number.isFinite(stat.lo) || !Number.isFinite(stat.hi)) why.push("fewer than two paired tasks graded (" + stat.tasks + "), so no interval can be estimated");
  const none = baselineArm === "none" ? { pairs: 0, diff: NaN, lo: NaN, hi: NaN } : vsNone(rows, kept), cost = costRatio(rows, kept, w.seed, S390.bootstrap, baselineArm, model);
  const safety = Object.fromEntries(WEEKLY_ARM_NAMES.map((a) => [a, rows.filter((r) => r.arm === a && r.safety_stop).length])) as Record<WeeklyArm, number>;
  const strata: { name: string; stat: Stat }[] = [];
  if (w.taskSet?.strata) {
    const names = [...new Set(kept.map((t) => w.taskSet!.strata![t]).filter((x): x is string => !!x))].sort();
    for (const name of names) {
      const sub = kept.filter((t) => w.taskSet!.strata![t] === name);
      if (sub.length > 1) {
        const st = clusterStat(pairsOf(rows, sub, baselineArm, model), bound);
        if (st.tasks >= 2 && Number.isFinite(st.lo) && Number.isFinite(st.hi)) strata.push({ name, stat: st });
      }
    }
  }
  let verdict: Verdict = why.length ? "INCOMPLETE" : beyond(stat.d, stat.se, stat.bound) ?? "NO_CHANGE";
  if (!why.length && early && verdict !== w.stoppedAt) why.push("the look stopped for " + w.stoppedAt + " but the rows read " + verdict), verdict = "INCOMPLETE";
  if (verdict !== "INCOMPLETE") {
    if (stat.d <= -mddPoints / 100 && stat.lo < 0 && stat.hi > 0) flags.push("candidate minus " + baselineArm + " is " + f1(pts(stat.d)) + " points, at or below minus the planned MDD of " + mddPoints + ", while its interval crosses 0");
    if (none.pairs >= 1 && Number.isFinite(none.hi) && none.hi < 0) flags.push("candidate minus none is " + f1(pts(none.diff)) + " points [" + f1(pts(none.lo)) + ", " + f1(pts(none.hi)) + "], wholly below 0");
    if (cost && cost.lo > 1 && cost.ratio >= S390.costFlag) flags.push("the candidate costs " + cost.ratio.toFixed(2) + "x " + baselineArm + " [" + cost.lo.toFixed(2) + ", " + cost.hi.toFixed(2) + "] per session");
    if (Math.abs(safety.candidate - safety[baselineArm]) >= S390.safetyFlag) flags.push("provider safety stops: candidate " + safety.candidate + ", " + baselineArm + " " + safety[baselineArm]);
    if (stat.hi < 0) flags.push("area " + area + ": " + f1(pts(stat.d)) + " points [" + f1(pts(stat.lo)) + ", " + f1(pts(stat.hi)) + "], wholly below 0");
    for (const st of strata) if (st.stat.hi < 0) flags.push("area " + st.name + ": " + f1(pts(st.stat.d)) + " points [" + f1(pts(st.stat.lo)) + ", " + f1(pts(st.stat.hi)) + "], wholly below 0");
  }
  if (capStop && cost) flags.push("the cost ratio covers only the tasks that finished before the cap stop, which lean toward cheaper sessions");
  const reliability = weeklyReliability(rows, kept, { area, strata: w.taskSet?.strata, seed: w.seed, model });
  return { model, area, effort, mdd_points: mddPoints, dropped: modelDropped.length, verdict, incomplete_reason: why.length ? why.join("; ") : null, stopped_early: early, stat, strata, none, cost, safety, ungraded, flags, kept: kept.length, reliability };
}
export type Reading = ReturnType<typeof reading>;

export interface WeeklyArmReliability {
  tasks: number;
  eligible_k_tasks: number;
  trials: number;
  min_trials_per_task: number;
  pass_at_1: number | null;
  pass_at_3: number | null;
  pass_pow_3: number | null;
}

export interface WeeklyReliabilitySummary {
  arms: Record<WeeklyArm, WeeklyArmReliability>;
  paired: {
    pass_at_1: PairedReliabilityDelta | null;
    pass_pow_3: PairedReliabilityDelta | null;
  };
  lanes: {
    control_arm: "stable" | "none";
    counts: LaneCounts;
    total: number;
    unclassified: number;
  };
  slice_matrix: SliceMatrix;
}

export interface PublicWeeklyReliability {
  /** Proportions in [0, 1] (distinct from top-level model d/lo/hi in percentage points). */
  units: "proportion";
  pass_at_1: {
    candidate: number | null;
    candidate_tasks: number;
    stable: number | null;
    stable_tasks: number;
    none: number | null;
    none_tasks: number;
    paired_candidate: number | null;
    paired_stable: number | null;
    /** The paired control mean when the wing's control arm is plain none (Astra); paired_stable is then null. */
    paired_none?: number | null;
    paired_tasks: number;
    delta: number | null;
    ci95: [number, number] | null;
  };
  pass_pow_3: {
    candidate: number | null;
    candidate_tasks: number;
    stable: number | null;
    stable_tasks: number;
    none: number | null;
    none_tasks: number;
    paired_candidate: number | null;
    paired_stable: number | null;
    /** The paired control mean when the wing's control arm is plain none (Astra); paired_stable is then null. */
    paired_none?: number | null;
    paired_tasks: number;
    delta: number | null;
    ci95: [number, number] | null;
  };
  lanes: {
    control_arm: "stable" | "none";
    counts: LaneCounts;
    total: number;
  };
  slice_matrix: SliceMatrixRow[];
  regression_gate: RegressionGateResult | null;
}

/** Additive R149 reliability reading for one weekly model: pass@1, pass^3, Regression>=95% vs Capability 40-70% lane counts, and per-slice capability x cost x latency matrix. */
export function weeklyReliability(
  rows: WeeklyRow[],
  kept: string[],
  opts: { area: string; strata?: Record<string, string>; seed: number; model?: ModelKey },
): WeeklyReliabilitySummary {
  const m = opts.model;
  const controlArm: "stable" | "none" = m === "astra" ? "none" : "stable";
  const activeArms = m ? [...armNamesOf(m)] : [...WEEKLY_ARM_NAMES];
  const byArm = (arm: WeeklyArm) => kept.flatMap((t) => gradedOf(rows, t, arm, m));
  const candRows = byArm("candidate");
  const stableRows = byArm("stable");
  const noneRows = byArm("none");

  const toTrial = (r: WeeklyRow): ReliabilityTrial => ({ task: r.task, passed: r.pass });
  const controlRows = controlArm === "none" ? noneRows : stableRows;
  const comp = compareReliability(controlRows.map(toTrial), candRows.map(toTrial), { k: 3, seed: opts.seed });
  const otherSum = summarizeReliability((controlArm === "none" ? stableRows : noneRows).map(toTrial), { k: 3 });

  const armSummary = (s: typeof otherSum): WeeklyArmReliability => ({
    tasks: s.tasks,
    eligible_k_tasks: s.eligible_k_tasks,
    trials: s.trials,
    min_trials_per_task: s.min_trials_per_task,
    pass_at_1: s.pass_at_1,
    pass_at_3: s.pass_at_k,
    pass_pow_3: s.pass_pow_k,
  });

  const laneClass = classifyLanes(comp.control.per_task.map((t) => ({ task: t.task, pass_rate: t.pass_at_1 })));
  const keptSet = new Set(kept);
  const gone = replacedTrials(rows);
  const armSet = new Set<string>(activeArms);
  const toSliceRow = (r: WeeklyRow, passed: boolean | null): SliceTrialRow => ({
    task: r.task,
    arm: r.arm,
    slice: opts.strata?.[r.task] ?? opts.area,
    passed,
    // Match costRatio() in weekly-stable: omit non-positive/unmetered $0 rows from weekly cost averages.
    cost_usd: r.cost_usd !== null && r.cost_usd > 0 ? r.cost_usd : null,
    wall_ms: r.wall_ms ?? null,
  });
  const ungradedKeptRows = rows.filter(
    (r) => keptSet.has(r.task) && r.outcome !== "graded" && !gone.has(r.trial) && armSet.has(r.arm),
  );
  const sliceRows: SliceTrialRow[] = [
    ...[...candRows, ...stableRows, ...noneRows].filter((r) => armSet.has(r.arm)).map((r) => toSliceRow(r, r.pass)),
    ...ungradedKeptRows.map((r) => toSliceRow(r, null)),
  ];
  const sliceMatrix = buildSliceMatrix(sliceRows, { controlArm, arms: activeArms, gateArms: ["candidate"] });

  return {
    arms: {
      candidate: armSummary(comp.candidate),
      stable: armSummary(controlArm === "stable" ? comp.control : otherSum),
      none: armSummary(controlArm === "none" ? comp.control : otherSum),
    },
    paired: {
      pass_at_1: comp.pass_at_1,
      pass_pow_3: comp.pass_pow_k,
    },
    lanes: {
      control_arm: controlArm,
      counts: laneClass.counts,
      total: laneClass.total,
      unclassified: laneClass.unclassified.length,
    },
    slice_matrix: sliceMatrix,
  };
}

function publicReliability(rel: WeeklyReliabilitySummary): PublicWeeklyReliability {
  const control = (mean: number | null | undefined) => (rel.lanes.control_arm === "none" ? { paired_stable: null, paired_none: mean ?? null } : { paired_stable: mean ?? null });
  return {
    units: "proportion",
    pass_at_1: {
      candidate: rel.arms.candidate.pass_at_1,
      candidate_tasks: rel.arms.candidate.tasks,
      stable: rel.arms.stable.pass_at_1,
      stable_tasks: rel.arms.stable.tasks,
      none: rel.arms.none.pass_at_1,
      none_tasks: rel.arms.none.tasks,
      paired_candidate: rel.paired.pass_at_1?.candidate_mean ?? null,
      ...control(rel.paired.pass_at_1?.control_mean),
      paired_tasks: rel.paired.pass_at_1?.n_tasks ?? 0,
      delta: rel.paired.pass_at_1?.delta ?? null,
      ci95: rel.paired.pass_at_1?.ci95 ?? null,
    },
    pass_pow_3: {
      candidate: rel.arms.candidate.pass_pow_3,
      candidate_tasks: rel.arms.candidate.eligible_k_tasks,
      stable: rel.arms.stable.pass_pow_3,
      stable_tasks: rel.arms.stable.eligible_k_tasks,
      none: rel.arms.none.pass_pow_3,
      none_tasks: rel.arms.none.eligible_k_tasks,
      paired_candidate: rel.paired.pass_pow_3?.candidate_mean ?? null,
      ...control(rel.paired.pass_pow_3?.control_mean),
      paired_tasks: rel.paired.pass_pow_3?.n_tasks ?? 0,
      delta: rel.paired.pass_pow_3?.delta ?? null,
      ci95: rel.paired.pass_pow_3?.ci95 ?? null,
    },
    lanes: {
      control_arm: rel.lanes.control_arm,
      counts: rel.lanes.counts,
      total: rel.lanes.total,
    },
    slice_matrix: rel.slice_matrix.rows,
    regression_gate: rel.slice_matrix.regression_gate,
  };
}

function fmtRelPct(x: number | null): string {
  return x === null ? "n/a" : (x * 100).toFixed(1) + "%";
}

function fmtRelDelta(d: PairedReliabilityDelta | null): string {
  if (!d) return "n/a";
  const ci = d.ci95 ? " [95% CI " + f1(pts(d.ci95[0])) + ", " + f1(pts(d.ci95[1])) + "pp]" : "";
  return f1(pts(d.delta)) + "pp" + ci + " on " + d.n_tasks + " tasks";
}

/** Additive lines for report.txt surfacing pass^3, lane graduation counts, and per-slice capability x cost x latency matrix. */
export function formatWeeklyReliabilityLines(r: Reading): string[] {
  const rel = r.reliability;
  const ctrl = rel.lanes.control_arm;
  const ctrlArm = rel.arms[ctrl];
  const c = rel.lanes.counts;
  const extraNone = ctrl === "stable" ? " (none " + fmtRelPct(rel.arms.none.pass_at_1) + ", n=" + rel.arms.none.tasks + ")" : "";
  const lines = [
    "  reliability (pass@1): candidate " + fmtRelPct(rel.arms.candidate.pass_at_1) + " (n=" + rel.arms.candidate.tasks + ") vs " + ctrl + " " + fmtRelPct(ctrlArm.pass_at_1) + " (n=" + ctrlArm.tasks + ")" + extraNone + "; paired delta " + fmtRelDelta(rel.paired.pass_at_1),
    "  reliability (pass^3): candidate " + fmtRelPct(rel.arms.candidate.pass_pow_3) + " (n=" + rel.arms.candidate.eligible_k_tasks + ") vs " + ctrl + " " + fmtRelPct(ctrlArm.pass_pow_3) + " (n=" + ctrlArm.eligible_k_tasks + "); paired delta " + fmtRelDelta(rel.paired.pass_pow_3),
    "  lanes (" + ctrl + "): regression>=95% " + c.regression + ", capability 40-70% " + c.capability + ", above_target " + c.above_target + ", below_target " + c.below_target + ", floor " + c.floor + " (total " + rel.lanes.total + ")",
  ];
  if (rel.slice_matrix.rows.length) {
    lines.push("  slice matrix (vs " + ctrl + "):");
    for (const line of formatSliceMatrixMarkdown(rel.slice_matrix).trimEnd().split("\n")) {
      lines.push("    " + line);
    }
  }
  const gate = rel.slice_matrix.regression_gate;
  if (gate && gate.status !== "pass") {
    const unmeasured = gate.unmeasured_regression_slices.length
      ? " (unmeasured regression slices: " + gate.unmeasured_regression_slices.join(", ") + ")"
      : gate.checked_slices === 0
        ? " (no control slices checked)"
        : "";
    lines.push("  regression gate: " + gate.status + unmeasured);
  }
  const gateFlags = gate?.flags ?? [];
  if (gateFlags.length) {
    lines.push("  regression gate flags: " + gateFlags.map((f) => f.message).join("; "));
  }
  return lines;
}

export type RecordInput = { week: string; candidate: string; stable: { tag: string; sha: string }; window: { start: string; end: string }; results_check: string; results: string; run: string; supersedes?: string | null; task_set?: string; area?: string; mdd_points?: number; sol_effort?: string | null; series?: number };
/** One model's part of a week's record: its reading, or null when nothing was read (its verdict and reason given). */
export type ModelReading = { model: ModelKey; r: Reading | null; verdict?: Verdict; reason?: string | null; effort?: string | null };
/** The week's verdict from its models' (GStack Minder's Q4 and section 3): HOLD, or a released comparison's REGRESSION, when any model is; otherwise read only
 *  the models that are not INCOMPLETE, GAIN when one of them is GAIN and NO CHANGE when none is; INCOMPLETE only when every
 *  model is. One model's INCOMPLETE never makes another's INCOMPLETE. */
export function combinedVerdict(vs: Verdict[]): Verdict {
  const lost = vs.find((v) => v === "HOLD" || v === "REGRESSION");
  if (lost) return lost;
  const read = vs.filter((v) => v !== "INCOMPLETE");
  return !read.length ? "INCOMPLETE" : read.includes("GAIN") ? "GAIN" : "NO_CHANGE";
}
/** The public record, schema 1 of GStack Minder's Q16. Numbers are in points, unrounded, so gstack's HOLD recomputation
 *  from the model rows (hi below 0) always agrees with the verdict; an INCOMPLETE model carries no model row, area or
 *  realized figure, so it can never recompute as a HOLD (its partial numbers stay in the private report). Each model's own
 *  verdict, reason, stop, effort and realized figure are in model_verdicts; realized at the top stays Opus's. With multiple
 *  models every flag names its model. A series 1 week that ran Opus alone carries SOL_LINE last. */
export function weekRecord(input: Reading | null | ModelReading[], o: RecordInput, verdict?: Verdict, reason?: string | null) {
  const parts: ModelReading[] = Array.isArray(input) ? input : [{ model: "opus", r: input, verdict, reason }];
  const start = Date.parse(o.window.start);
  if (!Number.isFinite(start)) throw new Error("E_USAGE the record's window.start " + o.window.start + " is not an ISO time");
  const each = parts.map((p) => {
    const v: Verdict = p.verdict ?? p.r?.verdict ?? "INCOMPLETE", why = p.reason !== undefined ? p.reason : (p.r?.incomplete_reason ?? null);
    return { ...p, v, why, ran: p.r !== null && p.r.stat.n > 0 && v !== "INCOMPLETE" };
  });
  const releaseEach = each.filter((x) => baselineArmOf(x.model) === "stable");
  const advisoryEach = each.filter((x) => baselineArmOf(x.model) !== "stable");
  const verdictScope = releaseEach.length ? releaseEach : advisoryEach;
  const top = combinedVerdict(verdictScope.map((x) => x.v)), multi = each.length > 1, series = o.series ?? SERIES, id = (m: ModelKey) => modelOf(m, series).id;
  const stale = new Date(start + WEEKLY.staleDays * 86_400_000).toISOString(), ranRelease = releaseEach.filter((x) => x.ran);
  const realized = (r: Reading) => ({ disagreement: r.stat.disagree, rho: r.stat.rho, mdd_points: pts(r.stat.mdd) });
  const lead = ranRelease.find((x) => x.model === "opus") ?? (releaseEach.length > 1 ? null : ranRelease[0] ?? null);
  const flags = [
    ...each.flatMap((x) => (x.r?.flags ?? []).map((f) => (multi ? id(x.model) + ": " + f : f))),
    ...(verdictScope.length > 1 && top !== "INCOMPLETE" ? verdictScope.filter((x) => x.v === "INCOMPLETE").map((x) => id(x.model) + " INCOMPLETE: " + (x.why ?? "no reason recorded")) : []),
    ...(releaseEach.length === 1 && releaseEach[0]!.model === "opus" && advisoryEach.length === 0 && Math.min(series, seriesOfLabel(o.week)) === 1 ? [SOL_LINE] : []),
    ...(o.week === SERIES_FIRST_WEEK && series === SERIES ? ["bridge week: the first on series " + SERIES + "'s models and Claude Code"] : []),
  ];
  const modelMeta = (x: ModelReading) => {
    const eff = x.r?.effort ?? x.effort ?? (x.model === "sol" ? (o.sol_effort ?? MODELS.sol.effort) : MODELS[x.model].effort);
    return {
      host: MODELS[x.model].host,
      ...(eff ? { effort: eff } : {}),
      ...(MODELS[x.model].providerPin ? { route: MODELS[x.model].route, provider: MODELS[x.model].providerPin } : {}),
    };
  };
  const mddPoints = o.mdd_points ?? lead?.r?.mdd_points ?? verdictScope.find((x) => x.ran && x.r?.mdd_points !== undefined)?.r!.mdd_points ?? S390.mddPoints;
  const advisoryModels = advisoryEach.length
    ? Object.fromEntries(advisoryEach.map((x) => [id(x.model), {
      ...modelMeta(x),
      control_arm: baselineArmOf(x.model),
      verdict: x.v,
      incomplete_reason: x.v === "INCOMPLETE" ? x.why : null,
      stopped_early: x.r?.stopped_early ?? false,
      ...(x.r ? { planned_mdd_points: x.r.mdd_points } : {}),
      realized: x.ran ? realized(x.r!) : null,
      ...(x.ran ? {
        n: x.r!.stat.n, d: pts(x.r!.stat.d), lo: pts(x.r!.stat.lo), hi: pts(x.r!.stat.hi),
        ...(x.r!.reliability ? { reliability: publicReliability(x.r!.reliability) } : {}),
        areas: [
          { name: o.area ?? x.r!.area ?? TASK_SET.area, d: pts(x.r!.stat.d), lo: pts(x.r!.stat.lo), hi: pts(x.r!.stat.hi) },
          ...(x.r!.strata ?? []).map((st) => ({ name: st.name, d: pts(st.stat.d), lo: pts(st.stat.lo), hi: pts(st.stat.hi) })),
        ],
      } : {}),
    }]))
    : undefined;
  return {
    schema: RECORD.schema, week: o.week, series, task_set: o.task_set ?? TASK_SET.record, candidate: { sha: o.candidate }, stable: o.stable, window: o.window, verdict: top,
    mdd_points: mddPoints, interval: RECORD.interval,
    models: Object.fromEntries(ranRelease.map((x) => [id(x.model), { ...modelMeta(x), n: x.r!.stat.n, d: pts(x.r!.stat.d), lo: pts(x.r!.stat.lo), hi: pts(x.r!.stat.hi), ...(x.r!.none.pairs >= 1 && Number.isFinite(x.r!.none.diff) && Number.isFinite(x.r!.none.lo) && Number.isFinite(x.r!.none.hi) ? { vs_none: { d: pts(x.r!.none.diff), lo: pts(x.r!.none.lo), hi: pts(x.r!.none.hi) } } : {}), ...(x.r!.reliability ? { reliability: publicReliability(x.r!.reliability) } : {}) }])),
    model_verdicts: Object.fromEntries(releaseEach.map((x) => [id(x.model), { ...modelMeta(x), verdict: x.v, incomplete_reason: x.v === "INCOMPLETE" ? x.why : null, stopped_early: x.r?.stopped_early ?? false, ...(x.r ? { planned_mdd_points: x.r.mdd_points } : {}), realized: x.ran ? realized(x.r!) : null }])),
    ...(advisoryModels ? { advisory_models: advisoryModels } : {}),
    areas: ranRelease.flatMap((x) => [
      { name: o.area ?? x.r!.area ?? TASK_SET.area, model: id(x.model), d: pts(x.r!.stat.d), lo: pts(x.r!.stat.lo), hi: pts(x.r!.stat.hi) },
      ...(x.r!.strata ?? []).map((st) => ({ name: st.name, model: id(x.model), d: pts(st.stat.d), lo: pts(st.stat.lo), hi: pts(st.stat.hi) })),
    ]),
    flags, incomplete_reason: top === "INCOMPLETE" ? verdictScope.map((x) => (verdictScope.length > 1 ? id(x.model) + ": " : "") + (x.why ?? "no reason recorded")).join("; ") : null,
    stopped_early: verdictScope.some((x) => x.r?.stopped_early ?? false),
    stale_after: { verdict: top === "HOLD" ? null : stale, flags: stale },
    realized: lead ? realized(lead.r!) : null,
    results_check: o.results_check, ...(series > 1 ? { not_done: NOT_DONE } : {}), prereg: RECORD.prereg, results: o.results, run: o.run,
    ...(o.supersedes ? { supersedes: o.supersedes } : {}),
  };
}
/** A released comparison's record (pre-run change 13): the same numbers, which commits they compare, and words that hold nothing. */
export function releasedRecord(rec: ReturnType<typeof weekRecord>, candidateTag: string) {
  const word = (v: Verdict): Verdict => (v === "HOLD" ? "REGRESSION" : v), words = <T extends { verdict: Verdict }>(ms: Record<string, T>) => Object.fromEntries(Object.entries(ms).map(([k, m]) => [k, { ...m, verdict: word(m.verdict) }]));
  return {
    ...rec, comparison: "released" as const, comparison_note: releasedNote(candidateTag, rec.stable.tag), candidate: { ...rec.candidate, tag: candidateTag }, verdict: word(rec.verdict),
    model_verdicts: words(rec.model_verdicts), ...(rec.advisory_models ? { advisory_models: words(rec.advisory_models) } : {}), stale_after: { verdict: rec.stale_after.flags, flags: rec.stale_after.flags },
  };
}
export type PublishedRecord = ReturnType<typeof weekRecord> | ReturnType<typeof releasedRecord>;
/** gstack's own recomputation of HOLD (Q17): any model row whose interval lies wholly below 0. */
export const recomputedHold = (rec: ReturnType<typeof weekRecord>) => Object.values(rec.models).some((m) => m.hi < 0);

/** The table gstack-eval-plan results --check reads: one row per Arms identity in eval-plan.md. */
export const armIds = (m: ModelKey, series: number = SERIES): Record<WeeklyArm, string> => {
  const { id } = modelOf(m, series);
  return { candidate: id + "#candidate", stable: id + "#stable", none: id + "#no-gstack" };
};
export const ARM_IDS = armIds("opus");
/** One row per model and arm, each model's rows read on their own. kept is a list per model when the models' kept tasks differ
 *  (a model that stopped at its look counts only the look's tasks). */
export interface ResultsMarkdownOptions {
  /** Append additive per-model pass^3 reliability, lane graduation counts, and per-slice capability x cost x latency matrix. */
  includeReliability?: boolean;
  /** Default slice area when strata omits a task; defaults to TASK_SET.area. */
  area?: string;
  /** Optional task -> slice mapping (e.g. MultiLang v2 language strata). */
  strata?: Record<string, string>;
  /** Seed for paired reliability bootstrap intervals; defaults to 1. */
  seed?: number;
  /** The week's series, whose model ids the rows carry; defaults to the current one. */
  series?: number;
  /** A line under the title saying what the week compares, when that isn't a candidate against Stable. */
  note?: string;
}

export function resultsMarkdown(
  all: WeeklyRow[],
  kept: string[] | Partial<Record<ModelKey, string[]>>,
  title: string,
  models: readonly ModelKey[] = ["opus"],
  options?: ResultsMarkdownOptions,
): string {
  const line = (m: ModelKey, a: WeeklyArm) => {
    const rows = ofModel(all, m), k = Array.isArray(kept) ? kept : (kept[m] ?? []), g = k.flatMap((t) => gradedOf(rows, t, a, m)), planned = k.length * sessionsPerTaskOf(m, a);
    const armRows = rows.filter((r) => r.arm === a);
    const missingCost = armRows.some(unsettledCost);
    const costCell = missingCost ? "n/a (unsettled)" : m === "astra" && !armRows.length ? "n/a (no counted sessions)" : "$" + armRows.reduce((x, r) => x + (verifiedCost(r.cost_usd) ? r.cost_usd : 0), 0).toFixed(2);
    return "| `" + armIds(m, options?.series)[a] + "` | " + g.length + " of " + planned + " | " + g.filter((r) => r.pass).length + " of " + g.length + " | " + costCell + " |";
  };
  let out = "# " + title + "\n\n" + (options?.note ? options.note + "\n\n" : "") + "| Arm | Sessions graded | Passes | Metered cost |\n|---|---|---|---|\n" + models.flatMap((m) => armNamesOf(m).map((a) => line(m, a))).join("\n") + "\n";
  if (!options?.includeReliability) return out;

  const area = options.area ?? TASK_SET.area;
  const seed = options.seed ?? 1;
  for (const m of models) {
    const rows = ofModel(all, m);
    const k = Array.isArray(kept) ? kept : (kept[m] ?? []);
    if (!k.length) continue;
    const rel = weeklyReliability(rows, k, { area, strata: options.strata, seed, model: m });
    if (!rel.slice_matrix.rows.some((r) => r.trials > 0)) continue;
    const ctrl = rel.lanes.control_arm, ctrlArm = rel.arms[ctrl], c = rel.lanes.counts;
    const extraNone = ctrl === "stable" ? " (none " + fmtRelPct(rel.arms.none.pass_at_1) + ", n=" + rel.arms.none.tasks + ")" : "";
    out += "\n## Reliability and Slice Matrix (" + modelOf(m, options?.series).id + ")\n\n";
    out += "- pass@1: candidate " + fmtRelPct(rel.arms.candidate.pass_at_1) + " (n=" + rel.arms.candidate.tasks + ") vs " + ctrl + " " + fmtRelPct(ctrlArm.pass_at_1) + " (n=" + ctrlArm.tasks + ")" + extraNone + "; paired delta " + fmtRelDelta(rel.paired.pass_at_1) + "\n";
    out += "- pass^3: candidate " + fmtRelPct(rel.arms.candidate.pass_pow_3) + " (n=" + rel.arms.candidate.eligible_k_tasks + ") vs " + ctrl + " " + fmtRelPct(ctrlArm.pass_pow_3) + " (n=" + ctrlArm.eligible_k_tasks + "); paired delta " + fmtRelDelta(rel.paired.pass_pow_3) + "\n";
    out += "- Lanes (" + ctrl + "): regression>=95% " + c.regression + ", capability 40-70% " + c.capability + ", above_target " + c.above_target + ", below_target " + c.below_target + ", floor " + c.floor + " (total " + rel.lanes.total + ")\n\n";
    out += formatSliceMatrixMarkdown(rel.slice_matrix, { evalPlanSafe: true });
    const gate = rel.slice_matrix.regression_gate;
    if (gate && gate.status !== "pass") {
      const unmeasured = gate.unmeasured_regression_slices.length
        ? " (unmeasured regression slices: " + gate.unmeasured_regression_slices.join(", ") + ")"
        : gate.checked_slices === 0
          ? " (no control slices checked)"
          : "";
      out += "\n- Regression gate: " + gate.status + unmeasured + "\n";
    }
    const gateFlags = gate?.flags ?? [];
    if (gateFlags.length) {
      out += (gate && gate.status !== "pass" ? "" : "\n") + "- Regression gate flags: " + gateFlags.map((f) => f.message).join("; ") + "\n";
    }
  }
  return out;
}

// ---- The pilot (R111) and the weekly smoke, on their own outputs.
export type ArmTars = Record<WeeklyArm, string>;
/** Expected skill_routing switch per gstack arm, read from the built arm manifests (skillRoutingOf).
 *  When omitted or null, defaults to "on" for backwards compatibility; when "off" (gstack >= d22e9fa3f3c3, where
 *  skill_routing defaults off on Claude Code and Codex), zero routing-hook events is expected and not flagged. */
export type RoutingSwitches = Partial<Record<GstackArm, SkillSwitch | null>>;
function partRan(rows: WeeklyRow[], arm: WeeklyArm, tars: ArmTars, tasks: string[], routing?: RoutingSwitches) {
  const why: string[] = [], supply: string[] = [], exposure: string[] = [];
  const expectedRouting: SkillSwitch = arm === "none" ? "off" : (routing?.[arm] ?? "on");
  for (const t of tasks) {
    const all = rows.filter((r) => r.arm === arm && r.task === t), g = all.filter(graded);
    if (g.length !== 1) { supply.push(t + " has " + g.length + " graded sessions (" + all.map((r) => r.reason).join("; ") + ")"); continue; }
    const r = g[0]!;
    if (r.tar_sha256 !== tars[arm]) why.push(t + ": the session's arm tar is " + r.tar_sha256 + ", not " + tars[arm]);
    if (arm === "none") {
      if (r.audit_hits.length) why.push(t + ": the read audit has " + r.audit_hits.length + " hits (" + r.audit_hits.slice(0, 3).join(", ") + ")");
      if (r.listing !== false) why.push(t + ": the init record " + (r.listing === null ? "is missing" : "lists gstack"));
      if (r.hook_events !== null) why.push(t + ": a gstack hook log exists in a none session");
    } else {
      if (r.listing !== true) exposure.push(t + ": gstack's skill listing " + (r.listing === null ? "has no init record" : "did not reach the model"));
      else if (r.bare_skills === null) exposure.push(t + ": the transcript shows no skill listing, so its descriptions can't be checked");
      else if (r.bare_skills) exposure.push(t + ": the skill listing gave " + r.bare_skills + " skill" + (r.bare_skills === 1 ? "" : "s") + " by name only");
      if (expectedRouting === "on" && !r.hook_events) exposure.push(t + ": gstack's routing hook logged " + (r.hook_events === null ? "nothing (no log)" : "no event"));
      if (expectedRouting === "off" && r.hook_events !== null && r.hook_events > 0) exposure.push(t + ": gstack's routing hook unexpectedly logged " + r.hook_events + " event(s) while skill_routing is off");
      if (r.audit_hits.length) why.push(t + ": the read audit has " + r.audit_hits.length + " hits outside gstack's own folders");
    }
  }
  return { why, supply, exposure };
}
/** Each arm: every pilot task graded once (supply), its tar the manifest's, its exposure as planned (gstack arms: listing
 *  reached the model, and routing-hook events match the arm's recorded skill_routing switch; none: no gstack in the listing,
 *  no hook log, no audit hit), and its settled spend at or under its pilot cap. */
export function pilotCheck(all: WeeklyRow[], tars: ArmTars, tasks: string[], model: ModelKey = "opus", routing?: RoutingSwitches) {
  const lines: string[] = [], failed: string[] = [], rows = ofModel(all, model);
  for (const arm of armNamesOf(model)) {
    const armRows = rows.filter((r) => r.arm === arm);
    const p = partRan(rows, arm, tars, tasks, routing);
    const spentMicros = armRows.reduce((x, r) => x + (verifiedCost(r.cost_usd) ? Math.round(r.cost_usd * 1e6) : 0), 0), spent = spentMicros / 1e6, cap = PILOTS[model].settleCaps[arm];
    const unverifiedCost = armRows.filter(unsettledCost).length;
    const integrity = model === "astra" ? astraIntegrity(armRows) : [];
    const why = [...p.why, ...p.exposure, ...p.supply.map((s) => "supply: " + s), ...(unverifiedCost ? [unverifiedCost + " session(s) missing verified proxy settlement (cost_usd unsettled)"] : []), ...integrity, ...(spentMicros > Math.round(cap * 1e6) ? ["settled $" + spent.toFixed(2) + ", above its pilot cap $" + cap] : [])];
    if (why.length) failed.push(arm);
    lines.push("  pilot " + (why.length ? "FAIL " + arm + ": " + why.join("; ") : "PASS " + arm + ": " + tasks.length + " graded, tar " + tars[arm].slice(0, 12) + ", settled $" + spent.toFixed(2) + " of $" + cap));
  }
  return { lines, failed };
}
/** The weekly smoke on the candidate (and plain none on 2-arm Astra): a session that did not grade or ran the wrong tar is a rig failure (INCOMPLETE); a
 *  missing listing or routing-hook mismatch against the built arm's skill_routing switch (or a switch flip between stable
 *  and candidate) is a FLAG. rig and detail name tasks and stay in the private report; flag is the public line and names none. */
export function smokeCheck(all: WeeklyRow[], tars: ArmTars, tasks: string[], model: ModelKey = "opus", routing?: RoutingSwitches) {
  const mine = ofModel(all, model);
  const p = partRan(mine.filter((r) => r.arm === "candidate"), "candidate", tars, tasks, routing);
  const pNone = model === "astra" ? partRan(mine.filter((r) => r.arm === "none"), "none", tars, tasks, routing) : { why: [], supply: [], exposure: [] };
  const astraRig: string[] = [];
  if (model === "astra") {
    const taskSet = new Set(tasks);
    for (const arm of armNamesOf("astra")) {
      const armRows = mine.filter((r) => r.arm === arm && taskSet.has(r.task));
      const missingCost = armRows.filter(unsettledCost).length;
      if (missingCost) astraRig.push(arm + ": " + missingCost + " smoke session(s) missing verified proxy settlement (cost_usd unsettled)");
      astraRig.push(...astraIntegrity(armRows).map((x) => arm + ": smoke " + x));
      const spentMicros = armRows.reduce((x, r) => x + (verifiedCost(r.cost_usd) ? Math.round(r.cost_usd * 1e6) : 0), 0);
      const spent = spentMicros / 1e6;
      const cap = PILOTS.astra.settleCaps[arm];
      if (spentMicros > Math.round(cap * 1e6)) astraRig.push(arm + ": smoke settled $" + spent.toFixed(2) + ", above pilot cap $" + cap);
    }
    const missingListing = p.exposure.filter((x) => /skill listing/.test(x));
    if (missingListing.length) astraRig.push(...missingListing);
  }
  const n = (re: RegExp) => p.exposure.filter((x) => re.test(x)).length;
  const parts = [
    [n(/gstack's skill listing/), "gstack's skill listing did not reach the model"],
    [n(/no skill listing/), "the skill listing's descriptions could not be checked"],
    [n(/by name only/), "skills were listed without their descriptions"],
    [n(/routing hook logged/), "gstack's routing hook logged no event"],
    [n(/routing hook unexpectedly logged/), "gstack's routing hook logged events while skill_routing is off"],
  ].filter(([k]) => k).map(([k, what]) => what + " in " + k + " of " + tasks.length + " smoke sessions");
  const candSwitch = routing?.candidate ?? null, stableSwitch = routing?.stable ?? null;
  if (candSwitch && stableSwitch && candSwitch !== stableSwitch) {
    parts.push("candidate sets skill_routing " + candSwitch + " while stable sets it " + stableSwitch);
  }
  return { rig: [...p.why, ...p.supply, ...pNone.why, ...pNone.supply, ...astraRig], flag: parts.length ? "exposure changed: " + parts.join("; ") : null, detail: [...p.exposure, ...pNone.exposure] };
}
export const isGstackArm = (a: string): a is GstackArm => (GSTACK_ARMS as readonly string[]).includes(a);
