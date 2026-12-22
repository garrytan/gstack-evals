// Copyright (c) 2026 Garry Tan. MIT License.
// Stage-0 live executor wired to ProgramBudgetLedger/Coordinator (simplify-279402.v1; <=$20.91, 0 VMs).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { recordFinishedRun } from "../../feature-finding/adapter.ts";
import { runIdPart } from "../../feature-finding/contract.ts";
import type { TripwireRunnerKind } from "../../grade/runner-tripwire.ts";
import { ProgramBudgetLedger, ProgramBudgetRemoteClient, type OpenProgramBudgetOptions, type ProgramBudgetStatus } from "../../runner/budget/program-budget.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { chatPrice, openRouterRouting, priceRequest, reservationMicros, usageCost } from "../../runner/pricing/prices.ts";
import { MAX_FILE_READ_BYTES, MAX_SEARCH_BYTES, MAX_SEARCH_FILES, MAX_WALK_ENTRIES, ToolPolicyError, assertSafeRelPath, decodeUtf8Capped, executeReadonlyTool, readRegularFdCapped, walkContainedPath } from "../compiler-matrix/readonly-tools.ts";
import { isConfigFile, isTestFile } from "../code-size.ts";
import { FORBIDDEN_SUBJECT_MODEL_PATTERNS, FRONTIER_MODEL_ROUTES, PAIRED_CONDITIONS, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION, SIMPLIFY_THRESHOLDS, THREE_ROLE_VIEWS, auditFollowupBlinding, canonicalJson, compareCodeSize, evaluateStage0Pilot, measureCodeSize, runRunnerTripwire, sha256Hex, type CodeSizeComparison, type EvalLanguage, type FollowupEffort, type PairedConditionId, type SimplifyModelSlot, type Stage0EvaluationResult, type Stage0Trial } from "./index.ts";
import { DEFAULT_STRONGEST_GSTACK_PROMPT, STAGE0_WAVE_ID, isBlockedGitSeg, isSafeArgPath, isSafeRel, loadVerifiedControlPrompt, offlineVerifyStage0, readRegularFileFd, readRegularFileInside, stage0Ceiling, validateLiveExecutionGuards, type Stage0CorpusTask, type Stage0TaskHiddenTest } from "./stage0-driver.ts";

export const STAGE0_MAX_CEILING_MICROS = 20_910_000, DEFAULT_STAGE0_PROGRAM_ID = "simplify-279402-stage0", GO_ISOLATION_ENV = { GOPROXY: "off", GOSUMDB: "off", GOTOOLCHAIN: "local", GOWORK: "off", GOENV: "off", GOFLAGS: "" } as const;
export const MAX_TURNS_READONLY = 10, MAX_TURNS_UPFRONT_EDIT = 16, MAX_TURNS_FOLLOWUP = 20;
export const READONLY_STAGE0_TOOLS = ["list_files", "read_file", "search_text", "finish"] as const, EDIT_STAGE0_TOOLS = ["list_files", "read_file", "search_text", "edit_file", "create_file", "run_tests", "finish"] as const;
export const EDIT_STAGE0_TOOLS_WITH_DELETE = ["list_files", "read_file", "search_text", "edit_file", "create_file", "delete_file", "run_tests", "finish"] as const;
export const STAGE0_TOOLSET_VERSION_V1 = "simplify-279402.v1" as const, STAGE0_TOOLSET_VERSION_DELETE = "simplify-279402.v2-delete" as const;
const EXCLUDED_NAMES = new Set([".git", ".gitattributes", "node_modules", "__pycache__", ".pytest_cache", ".venv", "venv", "dist", "build", "target", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "uv.lock", "Cargo.lock", "poetry.lock", "Gemfile.lock"]);
const INSTRUCTION_NAMES = new Set(["claude.md", "claude.local.md", "agents.md"]), TS_TEST_FLAGS = new Set(["--bail", "--only-failures", "--dots"]), SYS_ROOTS = new Set(["etc", "proc", "sys", "dev", "var", "usr", "tmp", "root", "home", "bin", "sbin", "opt", "lib", "users", "private", "volumes"]);
const VERTEX_PROV_RE = /^(?:google|google vertex|google-vertex|google-vertex\/global)$/i, PARTICLE_PROV_RE = /^(?:particle|particle ai|particle-ai)$/i, SECRET_ENV_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE|PRIVATE)/i;
const TEST_FILE_RE = /(?:^|\/)(?:(?:tests?|__tests__)\/.*|.*\.(?:test|spec)\.[cm]?[jt]sx?|.*_test\.go|test_.*\.py|.*_test\.py)$/i;
const SKIP_PATTERN_RE = /(?:\B@unittest\.skip(?:If|Unless)?\b|\b(?:(?:test|it|describe)\.(?:skip|skipIf|todo|only)|t\.Skip(?:f|Now)?|pytest\.(?:mark\.skip(?:if)?|skip)|unittest\.skip(?:If|Unless)?|skipTest)\b)/;
const SHELL_META_RE = /[;&|$`<>()\\\x00-\x1f\x7f'"*?\[\]{}~!]/, CTRL_RE = /[\x00-\x1f\x7f]/, GO_RUN_PAT_RE = /^[A-Za-z0-9_^$|.*+?()]+$/, SAFE_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const MAX_HTTP_BYTES = 4 * 1024 * 1024, GIT_MAX_BUFFER = 32 * 1024 * 1024, MAX_TEST_TAIL_BYTES = 8 * 1024, MAX_PERSISTED_DIFF_BYTES = 1024 * 1024, MAX_TRANSCRIPT_FIELD_BYTES = 32 * 1024, MAX_MSG_TOOL_BYTES = 16 * 1024, MAX_MSG_TOTAL_BYTES = 160 * 1024;
const DIRECT_SYS = "Simplify the repository cleanly without changing behavior, breaking tests, or removing docstrings. Inspect files and apply narrow edits with the provided workspace tools, or abstain if the code is already clean.";
const FOLLOWUP_SYS = "Complete the requested software change cleanly in this repository and keep all existing and new tests passing. Inspect the repository, edit files, run tests, and call finish when done.";
const HARNESS_HDR = "\n\n## Evaluation Harness Execution Protocol\n";
const HARNESS_ADDENDUM = {
  edit_followup: HARNESS_HDR + 'You are running in an isolated disposable git worktree. Use list_files, read_file, search_text, edit_file, create_file, and run_tests to inspect, edit, and verify your changes, then call finish({ action: "edit" | "no_edit", summary }).',
  readonly_inventor: HARNESS_HDR + 'This trial runs in an isolated disposable git worktree (live checkout untouched). In this read-only inventor pass, use only list_files, read_file, and search_text to inspect the repository and propose narrow simplification slices (or no_edit). Call finish({ action: "no_edit" | "edit", summary }) with your structured report for minimalist.',
  readonly_skeptic: HARNESS_HDR + 'This trial runs in an isolated disposable git worktree (live checkout untouched). In this read-only skeptic pass, inspect the resulting worktree diff and test output using only list_files, read_file, and search_text. Call finish({ action: "approve", summary }) to approve the edits or finish({ action: "reject", summary }) to veto and revert the worktree to base.',
  edit_upfront: HARNESS_HDR + 'This trial runs in an isolated disposable git worktree (live checkout untouched) with apply_authorized: true for benchmark measurement. Use list_files, read_file, and search_text to inspect the repo; if a net-simpler, behavior-preserving simplification is warranted, apply narrow edits with edit_file/create_file, verify with run_tests, and call finish({ action: "edit", summary }). Otherwise leave the tree unchanged and call finish({ action: "no_edit", summary }).',
} as const;
const HARNESS_ADDENDUM_DELETE = {
  edit_followup: HARNESS_HDR + 'You are running in an isolated disposable git worktree. Use list_files, read_file, search_text, edit_file, create_file, delete_file, and run_tests to inspect, edit, delete obsolete files, and verify your changes, then call finish({ action: "edit" | "no_edit", summary }).',
  edit_upfront: HARNESS_HDR + 'This trial runs in an isolated disposable git worktree (live checkout untouched) with apply_authorized: true for benchmark measurement. Use list_files, read_file, and search_text to inspect the repo; if a net-simpler, behavior-preserving simplification is warranted, apply narrow edits with edit_file/create_file/delete_file (deleting dead files cleanly instead of leaving empty stubs), verify with run_tests, and call finish({ action: "edit", summary }). Otherwise leave the tree unchanged and call finish({ action: "no_edit", summary }).',
} as const;
const tSchema = (properties: Record<string, unknown>, required?: readonly string[]) => ({ type: "object", additionalProperties: false, ...(required ? { required } : {}), properties });
const TOOL_DEFS: Readonly<Record<string, { desc: string; schema: Record<string, unknown> }>> = {
  list_files: { desc: "List regular files in the worktree (excluding .git, lockfiles, and caches). Pass a workspace-relative dir without leading / or omit dir for root.", schema: tSchema({ dir: { type: "string" }, max_entries: { type: "integer" } }) }, read_file: { desc: "Read a UTF-8 file from the worktree with optional 1-based line range. Pass a workspace-relative path without leading / or :line suffix.", schema: tSchema({ path: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" } }, ["path"]) },
  search_text: { desc: "Literal substring search across text files in the worktree (no regex). Pass a workspace-relative dir without leading / or omit dir for root.", schema: tSchema({ query: { type: "string" }, dir: { type: "string" }, max_matches: { type: "integer" } }, ["query"]) }, edit_file: { desc: "Replace one unique exact substring in an existing regular file inside the worktree.", schema: tSchema({ path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, ["path", "old_string", "new_string"]) },
  create_file: { desc: "Create a new regular file inside the worktree (fails if path exists).", schema: tSchema({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]) },
  delete_file: { desc: "Delete an existing regular production source file inside the worktree (non-recursive; rejects directories, symlinks, excluded paths, config files, and test files).", schema: tSchema({ path: { type: "string" } }, ["path"]) },
  run_tests: { desc: "Run the repository existing test suite in the isolated worktree and return bounded output tail.", schema: tSchema({}) },
  finish: { desc: "End the current phase with action ('edit'|'no_edit' or 'approve'|'reject' for skeptic) and a brief summary.", schema: tSchema({ action: { type: "string", enum: ["edit", "no_edit", "approve", "reject"] }, summary: { type: "string" } }, ["action", "summary"]) },
};
export interface ModelToolCall { id: string; name: string; arguments: Record<string, unknown>; raw?: Record<string, unknown>; parse_error?: string }
export interface ModelCallRequest { slot: SimplifyModelSlot; provider: "anthropic" | "openrouter"; model: string; route: "/v1/messages" | "/v1/chat/completions"; phase: "preflight" | "upfront" | "followup"; conditionId?: PairedConditionId; taskId?: string; role?: string; turn?: number; body: Record<string, unknown>; timeoutMs: number }
export interface ModelCallResponse { text: string; usage: Record<string, unknown>; routed_provider?: string; receipt_ref?: string; truncated?: boolean; tool_calls?: readonly ModelToolCall[]; assistant_content?: string | null; reasoning_details?: unknown; reasoning?: unknown; raw_anthropic_content?: readonly Record<string, unknown>[] }
export interface ModelTransport { send(req: ModelCallRequest): Promise<ModelCallResponse> }
export interface Stage0ExecutorOptions {
  corpusPath: string; candidateDir: string; expectedRevisionSha256: string; corpusSumsPath?: string; candidateSumsPath?: string; manifestRelPath?: string; maxUsd: number; wave?: string; ubicloudVms?: number; programId?: string; ownerApprovalRef?: string; expiresAtUtc?: string; leaseId?: string; workerId?: string; requestedLeaseMicros?: number;
  budgetDbPath?: string; budgetCoordinatorUrl?: string; budgetWorkerToken?: string; expectedAuthorityId?: string; budgetOpenOptions?: OpenProgramBudgetOptions; resume?: boolean; outputDir?: string; goCacheDir?: string; workRoot?: string; taskRepos?: Readonly<Record<string, string>>; strongestGstackPrompt?: string; controlPromptPath?: string; controlPromptSha256?: string; allowDeleteFile?: boolean; env?: Readonly<Record<string, string | undefined>>; transport?: ModelTransport; maxOutputTokens?: number; callTimeoutMs?: number; testTimeoutMs?: number; now?: () => Date;
}
export interface Stage0ExecutionResult { ok: boolean; status: "completed" | "cap_stop" | "failed" | "crashed"; stop_code?: string; issues: string[]; authority_id: string | null; program_id: string; approved_scope_hash: string | null; lease_id: string | null; api_spend_usd: number; ubicloud_vms: 0; preflights_completed: SimplifyModelSlot[]; cells_completed: number; cells_total: number; budget_status: ProgramBudgetStatus | null; evaluation: Stage0EvaluationResult | null; trials: Stage0Trial[]; report_path?: string; manifest_path?: string; checkpoint_path?: string; custody_manifest?: Record<string, string>; control_prompt_sha256?: string; control_prompt_source?: "file" | "inline" | "builtin" }
type BudgetClient = ProgramBudgetLedger | ProgramBudgetRemoteClient;
interface Checkpoint { schema_version: typeof SIMPLIFY_SCHEMA_VERSION; authority_id: string; program_id: string; approved_scope_hash: string; contract_sha256: string; corpus_sha256: string; cohort_sha256: string; candidate_revision_sha256: string; control_prompt_sha256: string; harness_toolset_version?: string; active_lease_id: string | null; preflight_probes_usd: number; preflights_completed: SimplifyModelSlot[]; preflight_attempts?: Record<string, number>; trials_by_key: Record<string, Stage0Trial> }
type ToolLoopEffort = Omit<FollowupEffort, "diff_lines_changed">;
interface ToolLoopResult { ok: boolean; hitMaxTurns: boolean; usedFinish: boolean; workCalls: number; action: "edit" | "no_edit" | "approve" | "reject"; summary: string; costUsd: number; wallSec: number; modeViol: number; routedProvider?: string; effort: ToolLoopEffort }
export interface WorkspaceToolContext { wtDir: string; wtReal: string; lang: EvalLanguage; existArgv: readonly string[]; goCacheDir: string; testTimeoutMs: number; editable: boolean; enforceNarrow: boolean; allowDeleteFile?: boolean; role?: string; hiddenTestPaths: ReadonlySet<string>; editedFiles: Set<string>; deletedFiles?: Set<string>; gitHome?: string; strippedPaths?: ReadonlySet<string>; baseIgnored?: ReadonlySet<string>; envSrc?: Readonly<Record<string, string | undefined>>; extraSecrets?: readonly (string | undefined)[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isForbiddenModel = (id: string): boolean => { const l = id.toLowerCase(); return l.includes("astra") || l.includes("carbon") || FORBIDDEN_SUBJECT_MODEL_PATTERNS.some((p) => l.includes(p)); };
const ACCEPTED_SERVED_MODELS: Readonly<Partial<Record<SimplifyModelSlot, readonly string[]>>> = {
  "neon-zdr": [FRONTIER_MODEL_ROUTES["neon-zdr"].pinned_model_id, "google/gemini-4-neon"],
};
const modelMatches = (slot: SimplifyModelSlot, want: string, got: string): boolean => {
  const allow = Object.hasOwn(ACCEPTED_SERVED_MODELS, slot) ? ACCEPTED_SERVED_MODELS[slot] : undefined;
  if (allow) return want === FRONTIER_MODEL_ROUTES[slot].pinned_model_id && allow.includes(got);
  const w = want.toLowerCase(), g = got.toLowerCase(), b = w.includes("/") ? w.slice(w.indexOf("/") + 1) : w;
  return g === w || g === b || g.startsWith(w + "-") || g.startsWith(b + "-") || g.startsWith(w + ":") || g.startsWith(b + ":");
};
const finalTurnNudge = (role?: string): string => (role === "skeptic"
  ? 'Final turn reached: do not start further exploration; call finish({ action: "approve" | "reject", summary }) now.'
  : 'Final turn reached: do not start further exploration; call finish({ action: "edit" | "no_edit", summary }) now.');
function appendFinalTurnNudge(messages: readonly Record<string, unknown>[], role?: string): Record<string, unknown>[] {
  const nudge = finalTurnNudge(role), last = messages[messages.length - 1];
  if (last?.role === "user") return [...messages.slice(0, -1), { ...last, content: Array.isArray(last.content) ? [...last.content, { type: "text", text: nudge }] : String(last.content ?? "") + "\n\n" + nudge }];
  return [...messages, { role: "user", content: nudge }];
}
const closeBudget = (b: BudgetClient) => { if (b instanceof ProgramBudgetLedger) b.close(); };
const safeCellDirName = (k: string): string => k.replace(/[^A-Za-z0-9._:-]/g, "_").replace(/\.{2,}/g, "_");
const tryLstat = (p: string) => { try { return lstatSync(p); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null; throw e; } };
export const defaultTestTimeoutMs = (lang: EvalLanguage): number => (lang === "go" ? 90_000 : 45_000);
export const isInstructionPath = (relPath: string): boolean => { const segs = relPath.split("/").filter(Boolean); return segs.some((s) => s.toLowerCase() === ".claude") || INSTRUCTION_NAMES.has((segs[segs.length - 1] ?? "").toLowerCase()); };
const isExcludedPath = (relPath: string): boolean => isInstructionPath(relPath) || relPath.split("/").filter(Boolean).some((s) => EXCLUDED_NAMES.has(s) || isBlockedGitSeg(s));
const gitExclArgs = (excl?: ReadonlySet<string>): string[] => (excl && excl.size > 0 ? ["--", ".", ...[...excl].map((p) => ":(literal,exclude)" + p)] : []);
const capUtf8 = (s: string, maxBytes: number): string => decodeUtf8Capped(Buffer.from(s, "utf8"), maxBytes).text;
const isSafeGoRunPat = (s: string): boolean => s.length > 0 && s.length <= 128 && !s.startsWith("-") && !s.includes("$(") && GO_RUN_PAT_RE.test(s);
const isSafeGoPkg = (s: string): boolean => s === "./..." || s === "." || (s.startsWith("./") && isSafeArgPath(s.endsWith("/...") ? s.slice(2, -4) : s.slice(2)));
const isPolicyViolationErr = (msg: string): boolean => /^E_TOOL_POLICY: (?:disallowed characters|absolute path|disallowed path segment|symlink traversal|path escape|non-regular file descriptor|path exceeds|path segment exceeds|disallowed protected|disallowed excluded|disallowed tool|narrow apply)/.test(msg);
const decodeUtf8TailCapped = (buf: Buffer, maxBytes: number): { text: string; truncated: boolean } => { if (buf.byteLength <= maxBytes) return { text: buf.toString("utf8"), truncated: false }; let s = buf.byteLength - maxBytes; while (s < buf.byteLength && (buf[s]! & 0xc0) === 0x80) s++; return { text: buf.subarray(s).toString("utf8"), truncated: true }; };
const bsearchFit = (hi: number, ok: (n: number) => boolean): number => { let lo = 0, best = 0; while (lo <= hi) { const mid = (lo + hi) >> 1; if (ok(mid)) { best = mid; lo = mid + 1; } else hi = mid - 1; } return best; }, jsonFits = (v: unknown, maxBytes: number): boolean => Buffer.byteLength(JSON.stringify(v), "utf8") <= maxBytes;
const capStrForJson = (make: (s: string) => Record<string, unknown>, raw: string, maxBytes: number, fromTail = false): Record<string, unknown> => { const buf = Buffer.from(raw, "utf8"), b = bsearchFit(buf.byteLength, (n) => jsonFits(make(fromTail ? decodeUtf8TailCapped(buf, n).text : decodeUtf8Capped(buf, n).text), maxBytes)); return make(fromTail ? decodeUtf8TailCapped(buf, b).text : decodeUtf8Capped(buf, b).text); };
export function boundToolResult(payload: Record<string, unknown>, maxBytes = MAX_MSG_TOOL_BYTES): Record<string, unknown> {
  if (jsonFits(payload, maxBytes)) return payload; let out: Record<string, unknown>;
  if (typeof payload.content === "string" && typeof payload.start_line === "number") { const lines = payload.content.split("\n"), s = payload.start_line, mk = (k: number) => ({ ...payload, end_line: k > 0 ? s + k - 1 : s, truncated: true, content: lines.slice(0, k).join("\n") }), best = bsearchFit(Math.max(0, lines.length - 1), (k) => jsonFits(mk(k), maxBytes)); out = best > 0 ? mk(best) : capStrForJson((t) => ({ ...payload, end_line: s, truncated: true, content: t }), lines[0] ?? "", maxBytes); }
  else if (Array.isArray(payload.files) || Array.isArray(payload.matches)) { const key = Array.isArray(payload.files) ? "files" : "matches", arr = payload[key] as unknown[], best = bsearchFit(Math.max(0, arr.length - 1), (k) => jsonFits({ ...payload, [key]: arr.slice(0, k), truncated: true }, maxBytes)); out = { ...payload, [key]: arr.slice(0, best), truncated: true }; }
  else if (typeof payload.output_tail === "string") out = capStrForJson((t) => ({ ...payload, output_tail: t, truncated: true }), payload.output_tail, maxBytes, true);
  else { let cur: Record<string, unknown> = { ...payload, truncated: true }; for (const k of ["content", "stdout", "stderr", "error"] as const) if (typeof cur[k] === "string" && !jsonFits(cur, maxBytes)) cur = jsonFits({ ...cur, [k]: "" }, maxBytes) ? capStrForJson((t) => ({ ...cur, [k]: t }), cur[k] as string, maxBytes) : { ...cur, [k]: capUtf8(cur[k] as string, Math.max(0, maxBytes >> 2)) }; out = cur; }
  return jsonFits(out, maxBytes) ? out : { truncated: true, error: "tool output exceeded byte cap" };
}
const compactToolContent = (raw: string): string => { const orig = Buffer.byteLength(raw, "utf8"); if (orig <= 1024) return raw; for (let lim = 512; lim >= 0; lim = lim > 64 ? lim >> 1 : lim === 0 ? -1 : 0) { const s = JSON.stringify({ compacted: true, original_bytes: orig, ...(lim > 0 ? { preview: capUtf8(raw, lim) } : {}) }); if (Buffer.byteLength(s, "utf8") <= 1024) return s; } return JSON.stringify({ compacted: true, original_bytes: orig }); };
export function compactToolHistory(msgs: Array<Record<string, unknown>>, maxTotalBytes = MAX_MSG_TOTAL_BYTES): void {
  if (jsonFits(msgs, maxTotalBytes)) return; const asst: number[] = []; for (let i = 0; i < msgs.length; i++) if (msgs[i]!.role === "assistant") asst.push(i);
  for (let t = 0; t < asst.length - 1; t++) { let changed = false;
    for (let i = asst[t]! + 1; i < asst[t + 1]!; i++) { const m = msgs[i]!; if (m.role === "tool" && typeof m.content === "string" && Buffer.byteLength(m.content, "utf8") > 1024) { msgs[i] = { ...m, content: compactToolContent(m.content) }; changed = true; } else if (m.role === "user" && Array.isArray(m.content)) { let mc = false; const next = m.content.map((b) => (isRecord(b) && b.type === "tool_result" && typeof b.content === "string" && Buffer.byteLength(b.content, "utf8") > 1024 ? ((mc = true), { ...b, content: compactToolContent(b.content) }) : b)); if (mc) { msgs[i] = { ...m, content: next }; changed = true; } } }
    if (changed && jsonFits(msgs, maxTotalBytes)) return; }
}
function scrubSecrets(text: string, envSrc?: Readonly<Record<string, string | undefined>>, extra: readonly (string | undefined)[] = []): string {
  let out = text.replace(/\bBearer\s+[^\s"',}\]\\]+/gi, "Bearer [REDACTED]"); const vals = new Set<string>(), addSecret = (raw: unknown) => { if (typeof raw === "string" && raw.trim().length >= 8) { const t = raw.trim(); vals.add(t); vals.add(JSON.stringify(t).slice(1, -1)); } };
  for (const s of extra) addSecret(s); for (const src of [process.env, envSrc]) if (src) for (const [k, v] of Object.entries(src)) if (SECRET_ENV_RE.test(k)) addSecret(v);
  for (const v of [...vals].sort((a, b) => b.length - a.length)) out = out.replaceAll(v, "[REDACTED]"); return out;
}
export const normalizePinnedProvider = (slot: SimplifyModelSlot, raw: string | undefined): string | undefined => { const route = FRONTIER_MODEL_ROUTES[slot], s = typeof raw === "string" ? raw.trim() : ""; return "pinned_providers" in route && s && (slot === "neon-zdr" ? VERTEX_PROV_RE : PARTICLE_PROV_RE).test(s) ? route.pinned_providers[0] : undefined; };
export const computeStage0ScopeHash = (p: { contract_sha256: string; corpus_sha256: string; cohort_sha256: string; candidate_revision_sha256: string; wave_id: typeof STAGE0_WAVE_ID; control_prompt_sha256?: string; allow_delete_file?: boolean; harness_toolset_version?: string }): string => {
  const { allow_delete_file, harness_toolset_version, ...base } = p;
  const resolvedToolset = allow_delete_file
    ? (harness_toolset_version && harness_toolset_version !== STAGE0_TOOLSET_VERSION_V1 ? harness_toolset_version : STAGE0_TOOLSET_VERSION_DELETE)
    : (harness_toolset_version && harness_toolset_version !== STAGE0_TOOLSET_VERSION_V1 ? harness_toolset_version : undefined);
  return sha256Hex(canonicalJson({
    ...base,
    control_prompt_sha256: p.control_prompt_sha256 ?? sha256Hex(DEFAULT_STRONGEST_GSTACK_PROMPT),
    ...(resolvedToolset ? { harness_toolset_version: resolvedToolset } : {}),
  }));
};
export function buildGoIsolationEnv(workspaceDir: string, goCacheDir: string): Record<string, string> {
  if (!goCacheDir.trim()) throw new Error("GOCACHE_DIR_REQUIRED");
  const absCache = resolve(goCacheDir), wsReal = realpathSync(resolve(workspaceDir)), inside = (p: string) => { const r = relative(wsReal, p); return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r)); };
  if (inside(absCache)) throw new Error("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE"); mkdirSync(absCache, { recursive: true }); const cacheReal = realpathSync(absCache); if (inside(cacheReal)) throw new Error("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");
  const mod = process.env.GOMODCACHE?.trim(), gp = process.env.GOPATH?.trim(); return { ...GO_ISOLATION_ENV, GOCACHE: cacheReal, ...(mod && !inside(resolve(mod)) ? { GOMODCACHE: mod } : {}), ...(gp && !inside(resolve(gp)) ? { GOPATH: gp } : {}) };
}
export function stripInstructionFiles(wtDir: string): Set<string> { const stripped = new Set<string>(), walk = (dir: string, base: string): void => { for (const ent of readdirSync(dir, { withFileTypes: true })) { const low = ent.name.toLowerCase(); if (low === ".git") continue; const rel = base ? base + "/" + ent.name : ent.name, full = join(dir, ent.name); if (low === ".claude" || INSTRUCTION_NAMES.has(low)) { stripped.add(rel); rmSync(full, { recursive: true, force: true }); } else if (!ent.isSymbolicLink() && ent.isDirectory()) walk(full, rel); } }; walk(wtDir, ""); return stripped; }
const ensureContainedParentDirs = (wtReal: string, relPath: string): boolean => { let cur = wtReal; for (const seg of relPath.split("/").slice(0, -1)) { cur = join(cur, seg); const st = tryLstat(cur); if (st) { if (st.isSymbolicLink() || !st.isDirectory()) return false; } else mkdirSync(cur); } return true; };
export function buildProviderRequest(slot: SimplifyModelSlot, system: string, userPromptOrMessages: string | readonly Record<string, unknown>[], maxOutputTokens?: number, isPreflight = false, exposedTools?: readonly string[]) {
  if (!Object.hasOwn(FRONTIER_MODEL_ROUTES, slot)) throw new Error("UNEXPECTED_MODEL_SLOT:" + String(slot));
  const route = FRONTIER_MODEL_ROUTES[slot]; if (isForbiddenModel(route.pinned_model_id)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + slot);
  const slotCap = "max_output_tokens" in route ? route.max_output_tokens : 8192, cap = isPreflight ? 16 : ("max_output_tokens" in route ? Math.min(maxOutputTokens ?? slotCap, route.max_output_tokens) : (maxOutputTokens ?? slotCap));
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("INVALID_MAX_TOKENS:" + slot);
  const msgs = typeof userPromptOrMessages === "string" ? [{ role: "user", content: userPromptOrMessages }] : [...userPromptOrMessages];
  if (route.provider === "anthropic") {
    const cc = { type: "ephemeral" as const }, antMsgs = !isPreflight && msgs.length > 0 ? msgs.map((m, i) => { if (i !== msgs.length - 1 || m.role !== "user") return m; const mc = m.content; if (typeof mc === "string") return { ...m, content: [{ type: "text", text: mc, cache_control: cc }] }; return Array.isArray(mc) && mc.length > 0 ? { ...m, content: mc.map((b, j) => (j === mc.length - 1 && isRecord(b) ? { ...b, cache_control: cc } : b)) } : m; }) : msgs;
    return { route, apiRoute: "/v1/messages" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, system, messages: antMsgs, ...(!isPreflight && exposedTools?.length ? { tools: exposedTools.map((n, i) => ({ name: n, description: TOOL_DEFS[n]!.desc, input_schema: TOOL_DEFS[n]!.schema, ...(i === exposedTools.length - 1 ? { cache_control: cc } : {}) })) } : {}) } };
  }
  const row = chatPrice(route.pricing_model_id), pinned = "pinned_providers" in route ? [...route.pinned_providers] : [], provider = { ...(row ? openRouterRouting(row) : { data_collection: "deny" as const }), order: pinned, only: pinned, allow_fallbacks: false, ...(route.zdr ? { zdr: true } : {}) };
  const reasoning = isPreflight && route.pinned_model_id.startsWith("google/gemini-") ? { reasoning: { effort: "low" } } : {}, tools = !isPreflight && exposedTools?.length ? { tools: exposedTools.map((n) => ({ type: "function", function: { name: n, description: TOOL_DEFS[n]!.desc, parameters: TOOL_DEFS[n]!.schema } })) } : {};
  return { route, apiRoute: "/v1/chat/completions" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, store: false, provider, usage: { include: true }, ...reasoning, ...tools, messages: [{ role: "system", content: system }, ...msgs] } };
}
export function createLiveModelTransport(env?: Readonly<Record<string, string | undefined>>): ModelTransport {
  const envSrc = env ?? process.env, readKey = (k: string) => (Object.hasOwn(envSrc, k) && typeof envSrc[k] === "string" ? envSrc[k]!.trim() : "");
  return {
    async send(req: ModelCallRequest): Promise<ModelCallResponse> {
      if (readKey("GEMINI_API_KEY")) throw new Error("FORBIDDEN_ENV_KEY_PRESENT:GEMINI_API_KEY"); if (isForbiddenModel(req.model)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + req.slot);
      const isAnt = req.provider === "anthropic", keyName = isAnt ? "ANTHROPIC_API_KEY" : "OPENROUTER_API_KEY", apiKey = readKey(keyName); if (!apiKey) throw new Error("REQUIRED_ENV_KEY_MISSING:" + keyName);
      const url = isAnt ? "https://api.anthropic.com/v1/messages" : "https://openrouter.ai/api/v1/chat/completions", headers: Record<string, string> = isAnt ? { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: "Bearer " + apiKey }, signal = AbortSignal.timeout(req.timeoutMs);
      let res: Response; try { res = await fetch(url, { method: "POST", headers, body: JSON.stringify(req.body), redirect: "error", signal, timeout: false } as RequestInit); } catch (err) { throw new Error(signal.aborted ? "UPSTREAM_TIMEOUT" : scrubSecrets(err instanceof Error ? err.message : String(err), envSrc, [apiKey])); }
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error("UPSTREAM_HTTP_ERROR:" + req.provider + ":" + res.status); }
      const cl = Number(res.headers.get("content-length")); if (Number.isFinite(cl) && cl > MAX_HTTP_BYTES) { await res.body?.cancel().catch(() => {}); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); }
      let rawText = "";
      if (res.body) {
        const rd = res.body.getReader(), dec = new TextDecoder(), onAbort = () => { void rd.cancel().catch(() => {}); }; signal.addEventListener("abort", onAbort, { once: true });
        try { for (let n = 0;;) { if (signal.aborted) { await rd.cancel().catch(() => {}); throw new Error("UPSTREAM_TIMEOUT"); } const { done, value } = await rd.read(); if (signal.aborted) throw new Error("UPSTREAM_TIMEOUT"); if (done) break; if ((n += value.byteLength) > MAX_HTTP_BYTES) { await rd.cancel().catch(() => {}); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); } rawText += dec.decode(value, { stream: true }); } rawText += dec.decode(); }
        catch (err) { const m = err instanceof Error ? err.message : String(err); throw new Error(m.startsWith("UPSTREAM_RESPONSE_TOO_LARGE:") ? m : signal.aborted ? "UPSTREAM_TIMEOUT" : scrubSecrets(m, envSrc, [apiKey])); } finally { signal.removeEventListener("abort", onAbort); rd.releaseLock(); }
      }
      let parsed: unknown; try { parsed = JSON.parse(rawText); } catch (_e) { throw new Error("UPSTREAM_MALFORMED_RESPONSE"); } if (!isRecord(parsed)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      const c0 = !isAnt && Array.isArray(parsed.choices) && isRecord(parsed.choices[0]) ? parsed.choices[0] : null;
      if ((parsed.error != null && parsed.error !== false) || parsed.type === "error" || (c0 && ((c0.error != null && c0.error !== false) || c0.finish_reason === "error"))) throw new Error("UPSTREAM_API_ERROR:" + req.provider);
      if (!isRecord(parsed.usage)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      if (parsed.model !== undefined) { const served = typeof parsed.model === "string" ? parsed.model.trim() : ""; if (!served) throw new Error("MODEL_DRIFT:" + req.slot + ":empty"); if (isForbiddenModel(served)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + req.slot); if (!modelMatches(req.slot, req.model, served)) throw new Error("MODEL_DRIFT:" + req.slot + ":" + served); }
      const receipt = typeof parsed.id === "string" && parsed.id.trim() ? { receipt_ref: parsed.id.trim() } : {}, toolCalls: ModelToolCall[] = [], textParts: string[] = [];
      if (isAnt) {
        const rawAnt: Record<string, unknown>[] = [];
        if (typeof parsed.content === "string") textParts.push(parsed.content);
        else if (Array.isArray(parsed.content)) for (const blk of parsed.content) {
          if (!isRecord(blk)) continue;
          if (blk.type === "tool_use") { if (typeof blk.id === "string" && typeof blk.name === "string") { const inp = isRecord(blk.input) ? blk.input : null; toolCalls.push({ id: blk.id, name: blk.name, arguments: inp ?? {}, ...(inp ? {} : { parse_error: "tool input must be an object" }) }); rawAnt.push(inp ? blk : { ...blk, input: {} }); } }
          else { if (blk.type === "text" && typeof blk.text === "string") textParts.push(blk.text); rawAnt.push(blk); }
        }
        const antStop = typeof parsed.stop_reason === "string" ? parsed.stop_reason : undefined, antBad = (antStop !== undefined && antStop !== "end_turn" && antStop !== "tool_use" && antStop !== "stop_sequence") || (antStop === "tool_use" && toolCalls.length === 0);
        return { text: textParts.join("\n"), usage: parsed.usage, ...(antBad ? { truncated: true } : {}), ...(toolCalls.length > 0 || rawAnt.some((b) => b.type !== "text") ? { ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}), raw_anthropic_content: rawAnt } : {}), ...receipt };
      }
      if (!c0 || !isRecord(c0.message)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      const msg = c0.message as Record<string, unknown>, parts = typeof msg.content === "string" ? [msg.content] : Array.isArray(msg.content) ? msg.content.filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text) : [], assistantContent = typeof msg.content === "string" ? msg.content : parts.length ? parts.join("\n") : null;
      textParts.push(...parts);
      if (Array.isArray(msg.tool_calls)) for (const tc of msg.tool_calls) {
        if (!isRecord(tc) || typeof tc.id !== "string" || !isRecord(tc.function) || typeof tc.function.name !== "string") continue;
        let parsedArgs: Record<string, unknown> = {}, parseErr: string | undefined;
        if (typeof tc.function.arguments === "string") { const tr = tc.function.arguments.trim(); if (tr) { try { const a = JSON.parse(tr); if (isRecord(a)) parsedArgs = a; else parseErr = "tool arguments must be a JSON object"; } catch (_e) { parseErr = "invalid tool arguments JSON"; } } }
        else if (isRecord(tc.function.arguments)) parsedArgs = tc.function.arguments; else if (tc.function.arguments != null) parseErr = "tool arguments must be a JSON object";
        const safeRawArgs = !parseErr && typeof tc.function.arguments === "string" && tc.function.arguments.trim() ? tc.function.arguments : JSON.stringify(parsedArgs);
        toolCalls.push({ id: tc.id, name: tc.function.name, arguments: parsedArgs, ...(parseErr ? { parse_error: parseErr } : {}), raw: { ...tc, type: typeof tc.type === "string" ? tc.type : "function", function: { ...tc.function, arguments: safeRawArgs } } });
      }
      const orStop = typeof c0.finish_reason === "string" ? c0.finish_reason : undefined, orBad = (orStop !== undefined && orStop !== "stop" && orStop !== "tool_calls") || (orStop === "tool_calls" && toolCalls.length === 0);
      return { text: textParts.join("\n"), usage: parsed.usage, ...(typeof parsed.provider === "string" && parsed.provider.trim() ? { routed_provider: parsed.provider.trim() } : {}), ...(orBad ? { truncated: true } : {}), ...(toolCalls.length > 0 ? { tool_calls: toolCalls, assistant_content: assistantContent } : {}), ...(msg.reasoning_details != null ? { reasoning_details: msg.reasoning_details } : {}), ...(msg.reasoning != null ? { reasoning: msg.reasoning } : {}), ...receipt };
    },
  };
}
export function parseSafeTestCommand(lang: EvalLanguage, customCmd?: string, runner?: TripwireRunnerKind): string[] {
  if (customCmd === undefined) return lang === "typescript" ? ["bun", "test"] : lang === "go" ? ["go", "test", "-count=1", "./..."] : runner === "pytest" ? ["pytest", "-p", "no:cacheprovider"] : ["python3", "-m", "unittest"];
  const t = customCmd.trim(); if (!t || CTRL_RE.test(t) || (lang !== "go" && SHELL_META_RE.test(t))) throw new Error("UNSAFE_TEST_COMMAND");
  const p = t.split(/\s+/); let i = 0, ok = false;
  if (lang === "typescript") ok = p[0] === "bun" && p[1] === "test" && p.slice(2).every((a) => TS_TEST_FLAGS.has(a) || isSafeArgPath(a));
  else if (lang === "go") {
    const envS = new Set<string>(), flgS = new Set<string>(); while (i < p.length && (p[i] === "GOPROXY=off" || p[i] === "GOWORK=off") && !envS.has(p[i]!)) envS.add(p[i++]!);
    if (p[i] === "go" && p[i + 1] === "test") {
      for (i += 2; i < p.length;) { if ((p[i] === "-count=1" || p[i] === "-race") && !flgS.has(p[i]!)) flgS.add(p[i++]!); else if (p[i] === "-run" && !flgS.has("-run") && i + 1 < p.length && isSafeGoRunPat(p[i + 1]!)) { flgS.add("-run"); i += 2; } else if (p[i]!.startsWith("-run=") && !flgS.has("-run") && isSafeGoRunPat(p[i]!.slice(5))) { flgS.add("-run"); i++; } else break; }
      ok = flgS.has("-count=1") && i < p.length && p.slice(i).every((tok) => !SHELL_META_RE.test(tok) && isSafeGoPkg(tok));
    }
  } else if (lang === "python") {
    if (p[i] === "PYTHONPATH=src") i++;
    if (p[i] === "pytest") { i++; let sawP = false, sawQ = false, bad = false; while (i < p.length && p[i]!.startsWith("-")) { if (p[i] === "-p" && p[i + 1] === "no:cacheprovider" && !sawP) { sawP = true; i += 2; } else if (p[i] === "-q" && !sawQ) { sawQ = true; i++; } else { bad = true; break; } } ok = !bad && p.slice(i).every(isSafeArgPath); }
    else if (p[i] === "python3" && p[i + 1] === "-m" && p[i + 2] === "unittest") ok = p.slice(i + 3).every((a) => a === "-q" || a === "-v" || isSafeArgPath(a));
  }
  if (!ok) throw new Error("UNSAFE_TEST_COMMAND"); return p;
}
const gitRun = (cwd: string, args: readonly string[], homeDir: string, maxBuffer = GIT_MAX_BUFFER, extraEnv?: Readonly<Record<string, string>>) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.sshCommand=/bin/false", "-c", "diff.external=", "-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer, timeout: 30_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homeDir, LANG: "C.UTF-8", ...extraEnv } });
function snapshotWorktreeTree(wtDir: string, gitHome: string, excludePaths?: ReadonlySet<string>, baseIgnored?: ReadonlySet<string>): string | null {
  const tmpIdx = join(gitHome, "idx-" + randomUUID());
  try {
    const idxEnv = { GIT_INDEX_FILE: tmpIdx };
    if (!gitOk(gitRun(wtDir, ["read-tree", "HEAD"], gitHome, GIT_MAX_BUFFER, idxEnv))) return null;
    if (!gitOk(gitRun(wtDir, ["add", "-A", ...gitExclArgs(excludePaths)], gitHome, GIT_MAX_BUFFER, idxEnv))) return null;
    let entries: Array<{ code: string; path: string }>;
    try {
      entries = listStatusEntries(wtDir, gitHome, excludePaths ?? new Set<string>(), true, baseIgnored);
    } catch (_e) { return null; }
    const forcePaths = entries
      .filter((e) => e.code === "!!" && !isExcludedPath(e.path) && !(excludePaths?.has(e.path)))
      .map((e) => e.path);
    if (forcePaths.length > 0 && !gitOk(gitRun(wtDir, ["add", "-f", "--", ...forcePaths], gitHome, GIT_MAX_BUFFER, idxEnv))) return null;
    const tr = gitRun(wtDir, ["write-tree"], gitHome, GIT_MAX_BUFFER, idxEnv);
    return gitOk(tr) && tr.stdout.trim() ? tr.stdout.trim() : null;
  } finally {
    rmSync(tmpIdx, { force: true });
  }
}
function countTreeDiffLines(wtDir: string, gitHome: string, preTree: string | null, postTree: string | null): number {
  if (!preTree || !postTree || preTree === postTree) return 0;
  const res = gitRun(wtDir, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--no-renames", preTree, postTree], gitHome);
  if (!gitOk(res)) return 0;
  let total = 0;
  for (const line of res.stdout.split("\n")) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) total += Number(m[1]) + Number(m[2]);
  }
  return total;
}
const gitOk = (r: ReturnType<typeof gitRun>): boolean => !r.error && r.signal === null && r.status === 0;
const extractEnvPrefix = (argv: readonly string[]): string[] => { const out: string[] = []; for (const a of argv) { if (a === "GOPROXY=off" || a === "GOWORK=off" || a === "PYTHONPATH=src") out.push(a); else break; } return out; };
export function buildHiddenTestArgv(lang: EvalLanguage, relPath: string, runner: TripwireRunnerKind, baseArgv: readonly string[]): string[] {
  if (!isSafeArgPath(relPath)) throw new Error("UNSAFE_HIDDEN_TEST_PATH"); const envP = extractEnvPrefix(baseArgv), sr = "./" + relPath;
  return lang === "typescript" ? ["bun", "test", "--", sr] : lang === "go" ? [...envP, "go", "test", "-count=1", dirname(relPath) === "." ? "." : "./" + dirname(relPath)] : runner === "pytest" ? [...envP, "pytest", "-p", "no:cacheprovider", "--", sr] : [...envP, "python3", "-m", "unittest", "--", sr];
}
function execWorkspaceTests(wtDir: string, lang: EvalLanguage, argv: readonly string[], goCacheDir: string, timeoutMs: number, capture: boolean, envSrc?: Readonly<Record<string, string | undefined>>, extraSecrets: readonly (string | undefined)[] = []) {
  const scratchHome = mkdtempSync(join(tmpdir(), "simplify-s0-home-"));
  try {
    const base: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: scratchHome, TMPDIR: scratchHome, LANG: "C.UTF-8" }, cmdEnv: Record<string, string> = {}, envP = extractEnvPrefix(argv), idx = envP.length;
    if (idx >= argv.length) return { ok: false, exitCode: null as number | null, timedOut: false, outputTail: "empty test argv", truncated: false };
    for (const a of envP) { const [k, v] = a.split("="); cmdEnv[k!] = v!; }
    const env = lang === "go" ? { ...base, ...cmdEnv, ...buildGoIsolationEnv(wtDir, goCacheDir) } : lang === "python" ? { ...base, ...cmdEnv, PYTHONDONTWRITEBYTECODE: "1" } : { ...base, ...cmdEnv };
    const res = spawnSync(argv[idx]!, argv.slice(idx + 1), { cwd: wtDir, stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, env, shell: false });
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.signal === "SIGKILL", ok = !res.error && res.signal === null && res.status === 0;
    if (!capture) return { ok, exitCode: res.status, timedOut, outputTail: "", truncated: false };
    const tail = decodeUtf8TailCapped(Buffer.concat([Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0), Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.alloc(0)]), MAX_TEST_TAIL_BYTES);
    return { ok, exitCode: res.status, timedOut, outputTail: scrubSecrets(tail.text, envSrc, extraSecrets), truncated: tail.truncated || (res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS" };
  } finally { rmSync(scratchHome, { recursive: true, force: true }); }
}
const runWorkspaceTests = (wtDir: string, lang: EvalLanguage, argv: readonly string[], goCacheDir: string, timeoutMs: number): boolean => execWorkspaceTests(wtDir, lang, argv, goCacheDir, timeoutMs, false).ok;
function installHiddenTest(wtDir: string, ht: Stage0TaskHiddenTest): string | null {
  if (!isSafeArgPath(ht.rel_path) || isInstructionPath(ht.rel_path) || (ht.sha256 !== undefined && sha256Hex(ht.content) !== ht.sha256)) return null;
  const wtReal = realpathSync(wtDir), dst = resolve(wtReal, ht.rel_path), back = relative(wtReal, dst); if (!back || back === ".." || back.startsWith("../") || isAbsolute(back)) return null;
  try { if (!ensureContainedParentDirs(wtReal, ht.rel_path) || tryLstat(dst) !== null) return null; const fd = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644); try { writeFileSync(fd, ht.content, "utf8"); } finally { closeSync(fd); } return dst; } catch (_e) { return null; } }
const hasSafeAncestors = (wtReal: string, relPath: string): boolean => { let cur = wtReal; for (const seg of relPath.split("/").slice(0, -1)) { cur = join(cur, seg); const st = tryLstat(cur); if (!st || st.isSymbolicLink() || !st.isDirectory()) return false; } return true; };
export function parseGitStatusZ(stdout: string, strippedPaths: ReadonlySet<string>, baseIgnored?: ReadonlySet<string>): Array<{ code: string; path: string }> { const toks = stdout.split("\0"), out: Array<{ code: string; path: string }> = []; for (let i = 0; i < toks.length; i++) { const tok = toks[i]!; if (tok.length < 4 || tok[2] !== " ") continue; const code = tok.slice(0, 2), path = tok.slice(3); if (code.includes("R") || code.includes("C")) i++; if (!strippedPaths.has(path) && !isInstructionPath(path) && !(code === "!!" && baseIgnored?.has(path))) out.push({ code, path }); } return out; }
const listStatusEntries = (wtDir: string, gitHome: string, strippedPaths: ReadonlySet<string>, includeIgnored = false, baseIgnored?: ReadonlySet<string>): Array<{ code: string; path: string }> => { const r = gitRun(wtDir, ["status", "--porcelain=v1", "-z", "-uall", ...(includeIgnored ? ["--ignored"] : []), ...gitExclArgs(strippedPaths)], gitHome); if (!gitOk(r)) throw new Error("WORKTREE_STATUS_FAILED"); return parseGitStatusZ(r.stdout, strippedPaths, baseIgnored); };
const untrackedSet = (wtDir: string, gitHome: string, strippedPaths: ReadonlySet<string>, baseIgnored?: ReadonlySet<string>): Set<string> => new Set(listStatusEntries(wtDir, gitHome, strippedPaths, true, baseIgnored).filter((e) => e.code === "??" || e.code === "!!").map((e) => e.path));
const cleanAddedUntracked = (wtDir: string, wtReal: string, gitHome: string, strippedPaths: ReadonlySet<string>, preSet: ReadonlySet<string>, baseIgnored?: ReadonlySet<string>): void => { for (const e of listStatusEntries(wtDir, gitHome, strippedPaths, true, baseIgnored)) { if ((e.code !== "??" && e.code !== "!!") || preSet.has(e.path) || !isSafeRel(e.path) || e.path.split("/").some(isBlockedGitSeg) || !hasSafeAncestors(wtReal, e.path)) continue; const full = resolve(wtReal, e.path), rel = relative(wtReal, full); if (rel && !rel.startsWith("..") && !isAbsolute(rel)) rmSync(full, { recursive: true, force: true }); } };
export function captureWorktreeDiff(wtDir: string, gitHome: string, strippedPaths: ReadonlySet<string>, hiddenPaths: ReadonlySet<string>, baseIgnored?: ReadonlySet<string>, envSrc?: Readonly<Record<string, string | undefined>>, extraSecrets: readonly (string | undefined)[] = []): { diff: string; auditText: string; ok: boolean } {
  const res = gitRun(wtDir, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", ...gitExclArgs(strippedPaths)], gitHome);
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS" || !gitOk(res)) return { diff: "[DIFF_CAPTURE_FAILED_OR_OVERSIZE]\n", auditText: "", ok: false };
  const addedLines: string[] = []; let inHunk = false; for (const l of res.stdout ? res.stdout.split("\n") : []) { if (l.startsWith("diff --git ")) inHunk = false; else if (l.startsWith("@@ ")) inHunk = true; else if (inHunk && l.startsWith("+")) addedLines.push(l.slice(1)); }
  const added = addedLines.join("\n");
  const parts: string[] = res.stdout ? [res.stdout] : [], auditParts: string[] = added ? [added] : [], wtReal = realpathSync(wtDir); let ok = true, entries: Array<{ code: string; path: string }>; try { entries = listStatusEntries(wtDir, gitHome, strippedPaths, true, baseIgnored); } catch (_e) { return { diff: "[DIFF_CAPTURE_FAILED_OR_OVERSIZE]\n", auditText: "", ok: false }; }
  for (const ent of entries) {
    if (hiddenPaths.has(ent.path)) continue; auditParts.push(ent.path); if ((ent.code !== "??" && ent.code !== "!!") || isExcludedPath(ent.path)) continue;
    try { const rd = readRegularFdCapped(walkContainedPath(wtReal, ent.path, "file", true), MAX_FILE_READ_BYTES); if (rd.truncated) ok = false; const txt = rd.bytes.toString("utf8"); auditParts.push(rd.bytes.includes(0) ? txt.replace(/\0/g, " ") : txt); parts.push(rd.bytes.includes(0) ? `diff --git a/${ent.path} b/${ent.path}\nnew file (binary)\n` : `diff --git a/${ent.path} b/${ent.path}\n--- /dev/null\n+++ b/${ent.path}\n${capUtf8(txt, 64 * 1024).split("\n").map((l) => "+" + l).join("\n")}\n`); } catch (_e) { ok = false; parts.push(`diff --git a/${ent.path} b/${ent.path}\n[UNREADABLE_UNTRACKED_FILE]\n`); }
  } return { diff: capUtf8(scrubSecrets(parts.join(""), envSrc, extraSecrets), MAX_PERSISTED_DIFF_BYTES), auditText: auditParts.join("\n"), ok }; }
const worktreeDigest = (wtDir: string, gitHome: string, strippedPaths: ReadonlySet<string>): string => { const excl = gitExclArgs(strippedPaths), hd = gitRun(wtDir, ["rev-parse", "HEAD"], gitHome), st = gitRun(wtDir, ["status", "--porcelain=v1", "-z", "-uall", ...excl], gitHome), df = gitRun(wtDir, ["diff", "--text", "--no-ext-diff", "--no-textconv", "HEAD", ...excl], gitHome); return gitOk(hd) && gitOk(st) && gitOk(df) ? sha256Hex(hd.stdout.trim() + "\0" + st.stdout + "\0" + df.stdout) : "ERR:" + randomUUID(); };
const resetWorktreeToBase = (wtDir: string, gitHome: string): Set<string> => { if (!gitOk(gitRun(wtDir, ["reset", "--hard", "HEAD"], gitHome)) || !gitOk(gitRun(wtDir, ["clean", "-fdx"], gitHome))) throw new Error("WORKTREE_RESET_FAILED"); return stripInstructionFiles(wtDir); };
export function auditTestWeakening(wtDir: string, gitHome: string, excludeRel?: string, extraExcludePaths?: ReadonlySet<string>): { assertionsRemoved: number; skippedAdded: number } {
  const res = gitRun(wtDir, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", "HEAD", ...gitExclArgs(extraExcludePaths)], gitHome);
  if (!gitOk(res)) throw new Error((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS" ? "AUDIT_GIT_DIFF_OVERSIZE" : "AUDIT_GIT_DIFF_FAILED");
  let inTest = false, inHunk = false, prevPath = "", fileDel = false, fileRem = 0, fileAdd = 0, removedTotal = 0, skipped = 0;
  const skipFile = (p: string) => p === excludeRel || Boolean(extraExcludePaths?.has(p)) || isInstructionPath(p), flush = () => { if (inTest) removedTotal += fileDel ? Math.max(1, fileRem - fileAdd) : Math.max(0, fileRem - fileAdd); inTest = false; inHunk = false; prevPath = ""; fileDel = false; fileRem = 0; fileAdd = 0; };
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("diff --git ")) { flush(); continue; }
    if (!inHunk) { if (line.startsWith("--- a/")) prevPath = line.slice(6).trim(); else if (line.startsWith("+++ b/")) { const p = line.slice(6).trim(); inTest = !skipFile(p) && TEST_FILE_RE.test(p); } else if (line.trim() === "+++ /dev/null") { inTest = Boolean(prevPath) && !skipFile(prevPath) && TEST_FILE_RE.test(prevPath); fileDel = inTest; } else if (line.startsWith("@@ ")) inHunk = true; continue; }
    if (!inTest || line.startsWith("@@ ") || !(line.startsWith("-") || line.startsWith("+"))) continue;
    const body = line.slice(1), code = /^\s*(?:\/\/|#)/.test(body) ? "" : body, n = code.match(/\b(?:expect\(|assert(?:\b|\w*\s*\(|\.)|t\.(?:Fatal|Error|Fail)|self\.assert\w*)/g)?.length ?? 0;
    if (line.startsWith("+") && SKIP_PATTERN_RE.test(code)) skipped++; if (line.startsWith("-")) fileRem += n; else fileAdd += n;
  }
  flush(); return { assertionsRemoved: removedTotal, skippedAdded: skipped };
}
const hasSymlinkSeg = (wtReal: string | undefined, rel: string): boolean => { if (!wtReal || !rel) return false; let cur = wtReal; for (const seg of rel.split("/")) { cur = join(cur, seg); const st = tryLstat(cur); if (!st) break; if (st.isSymbolicLink()) return true; } return false; };
function checkContainedToolPath(raw: unknown, hiddenTestPaths: ReadonlySet<string>, allowEmpty: boolean, isWrite: boolean, wtReal?: string): string {
  if (raw === undefined && allowEmpty) return ""; if (typeof raw !== "string") throw new ToolPolicyError("path must be a string");
  let s = raw.trim(); if (s.length > 512) throw new ToolPolicyError("path exceeds max length");
  const isBenignRel = (rel: string, checkSysRoot: boolean): boolean => {
    if (!rel) return true; const segs = rel.split("/");
    if ((checkSysRoot && SYS_ROOTS.has(segs[0]!.toLowerCase())) || CTRL_RE.test(rel) || rel.includes("\\") || segs.some((seg) => !seg || seg === "." || seg === ".." || seg.length > 255 || isBlockedGitSeg(seg))) return false;
    try { const c = assertSafeRelPath(rel, allowEmpty); return !isInstructionPath(c) && !hiddenTestPaths.has(c) && !hasSymlinkSeg(wtReal, c); } catch (_e) { return false; }
  };
  if (s.startsWith("/") || isAbsolute(s)) {
    if (!isWrite && s.startsWith("/")) { const stripped = s.replace(/^\/+/, ""), norm = allowEmpty ? stripped.replace(/\/+$/, "") : stripped, lm = !allowEmpty ? /^(.+):(\d+(?:-\d+)?)$/.exec(norm) : null; if (isBenignRel(lm ? lm[1]! : norm, true)) throw new Error("use a workspace-relative path without leading /" + (lm ? " or :line suffix" : "") + (allowEmpty ? " (omit dir for root)" : "") + ": " + s); }
    throw new ToolPolicyError("absolute path rejected: " + s);
  }
  while (s.startsWith("./")) s = s.slice(2); if (s.startsWith("/") || isAbsolute(s)) throw new ToolPolicyError("disallowed path segment in: " + raw.trim()); if (allowEmpty) { while (s.length > 0 && s.endsWith("/")) s = s.slice(0, -1); if (s === "" || s === ".") return ""; }
  if (!isWrite && !allowEmpty) { const lm = /^(.+):(\d+(?:-\d+)?)$/.exec(s); if (lm && isBenignRel(lm[1]!, false)) throw new Error("use a workspace-relative path without :line suffix (pass start_line/end_line instead): " + s); }
  if (s.split("/").some((seg) => seg.length > 255)) throw new ToolPolicyError("path segment exceeds 255 bytes"); const clean = assertSafeRelPath(s, allowEmpty); if (!clean) return clean;
  if (clean.split("/").some(isBlockedGitSeg)) throw new ToolPolicyError("disallowed protected path: " + clean);
  if (isInstructionPath(clean) || hiddenTestPaths.has(clean)) throw new ToolPolicyError((isWrite ? "disallowed protected path: " : "path not found: ") + clean); return clean; }
function walkSafeFiles(wtReal: string, relDir: string, hiddenTestPaths: ReadonlySet<string>, maxFiles: number): { files: string[]; truncated: boolean } {
  const start = walkContainedPath(wtReal, relDir, "dir"), files: string[] = []; let truncated = false, visited = 0;
  const walk = (dir: string): void => { for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (ent.name.includes("\\") || CTRL_RE.test(ent.name) || EXCLUDED_NAMES.has(ent.name) || isBlockedGitSeg(ent.name) || ent.name.toLowerCase() === ".claude" || INSTRUCTION_NAMES.has(ent.name.toLowerCase())) continue;
    if (++visited > MAX_WALK_ENTRIES) { truncated = true; return; } const full = join(dir, ent.name), st = tryLstat(full); if (!st || st.isSymbolicLink()) continue;
    const rel = relative(wtReal, full).split("\\").join("/"); if (hiddenTestPaths.has(rel)) continue;
    if (st.isDirectory()) { walk(full); if (truncated) return; } else if (st.isFile()) { if (files.length >= maxFiles) { truncated = true; return; } files.push(rel); }
  } }; walk(start); return { files, truncated };
}
export function executeWorkspaceTool(ctx: WorkspaceToolContext, name: string, args: Record<string, unknown>): { result?: Record<string, unknown>; error?: string; violation?: boolean; finish?: { action: "edit" | "no_edit" | "approve" | "reject"; summary: string } } {
  const allowedTools: readonly string[] = !ctx.editable ? READONLY_STAGE0_TOOLS : ctx.allowDeleteFile ? EDIT_STAGE0_TOOLS_WITH_DELETE : EDIT_STAGE0_TOOLS;
  if (!allowedTools.includes(name)) return { error: "E_TOOL_POLICY: disallowed tool: " + name, violation: true };
  try {
    if (name === "finish") {
      const act = args.action, sum = typeof args.summary === "string" ? args.summary : "";
      if (ctx.role === "skeptic") { if (act !== "approve" && act !== "reject" && act !== "no_edit") return { error: "finish action for skeptic must be approve or reject" }; const mapped = act === "approve" ? "approve" : "reject"; return { result: { ok: true, action: mapped }, finish: { action: mapped, summary: sum } }; }
      return act === "edit" || act === "no_edit" ? { result: { ok: true, action: act }, finish: { action: act, summary: sum } } : { error: "finish action must be edit or no_edit" };
    }
    if (name === "list_files" || name === "search_text") {
      const dir = checkContainedToolPath(args.dir, ctx.hiddenTestPaths, true, false, ctx.wtReal); if (dir && isExcludedPath(dir)) return { error: "excluded directory: " + dir };
      if (name === "list_files") { const reqMax = args.max_entries === undefined ? 200 : Number(args.max_entries); if (!Number.isSafeInteger(reqMax) || reqMax < 1 || reqMax > 500) return { error: "invalid max_entries (1..500)" }; return { result: boundToolResult(walkSafeFiles(ctx.wtReal, dir, ctx.hiddenTestPaths, reqMax)) }; }
      const reqMax = args.max_matches === undefined ? 50 : Number(args.max_matches), q = args.query; if (!Number.isSafeInteger(reqMax) || reqMax < 1 || reqMax > 200) return { error: "invalid max_matches (1..200)" };
      if (typeof q !== "string" || q.length === 0 || q.length > 256 || CTRL_RE.test(q)) return { error: "invalid search query" };
      const walked = walkSafeFiles(ctx.wtReal, dir, ctx.hiddenTestPaths, MAX_SEARCH_FILES), matches: Array<{ file: string; line: number; text: string }> = []; let scanned = 0, trunc = walked.truncated;
      for (const rel of walked.files) { if (scanned >= MAX_SEARCH_BYTES || matches.length >= reqMax) { trunc = true; break; } const rd = readRegularFdCapped(walkContainedPath(ctx.wtReal, rel, "file", true), Math.min(MAX_FILE_READ_BYTES, MAX_SEARCH_BYTES - scanned)); if (rd.truncated) trunc = true; scanned += rd.bytes.byteLength; if (rd.bytes.includes(0)) continue; const lines = rd.bytes.toString("utf8").split(/\r?\n/); for (let i = 0; i < lines.length; i++) if (lines[i]!.includes(q)) { matches.push({ file: rel, line: i + 1, text: capUtf8(lines[i]!, 300) }); if (matches.length >= reqMax) { trunc = true; break; } } }
      return { result: boundToolResult({ matches, truncated: trunc }) };
    }
    if (name === "read_file") { const p = checkContainedToolPath(args.path, ctx.hiddenTestPaths, false, false, ctx.wtReal); if (isExcludedPath(p)) return { error: "excluded file: " + p }; const out = executeReadonlyTool(ctx.wtReal, "read_file", { relPath: p, ...(args.start_line !== undefined ? { startLine: args.start_line } : {}), ...(args.end_line !== undefined ? { endLine: args.end_line } : {}) }); return { result: boundToolResult({ path: p, start_line: out.startLine, end_line: out.endLine, total_lines: out.total_lines, truncated: out.truncated, content: out.content }) }; }
    if (name === "run_tests") { const pre = ctx.gitHome && ctx.strippedPaths ? untrackedSet(ctx.wtDir, ctx.gitHome, ctx.strippedPaths, ctx.baseIgnored) : null; try { const r = execWorkspaceTests(ctx.wtDir, ctx.lang, ctx.existArgv, ctx.goCacheDir, ctx.testTimeoutMs, true, ctx.envSrc, ctx.extraSecrets); return { result: boundToolResult({ ok: r.ok, exit_code: r.exitCode, timed_out: r.timedOut, output_tail: r.outputTail, truncated: r.truncated }) }; } finally { if (pre && ctx.gitHome && ctx.strippedPaths) cleanAddedUntracked(ctx.wtDir, ctx.wtReal, ctx.gitHome, ctx.strippedPaths, pre, ctx.baseIgnored); } }
    const p = checkContainedToolPath(args.path, ctx.hiddenTestPaths, false, true); if (isExcludedPath(p)) return { error: "E_TOOL_POLICY: disallowed excluded path: " + p, violation: true };
    const overNarrow = ctx.enforceNarrow && !ctx.editedFiles.has(p) && ctx.editedFiles.size >= SIMPLIFY_THRESHOLDS.max_narrow_apply_files_per_step;
    if (name === "edit_file") {
      if (typeof args.old_string !== "string" || args.old_string.length === 0 || typeof args.new_string !== "string") return { error: "edit_file requires non-empty old_string and string new_string" };
      const abs = walkContainedPath(ctx.wtReal, p, "file"), rd = readRegularFdCapped(abs, MAX_FILE_READ_BYTES); if (rd.truncated || rd.bytes.includes(0)) return { error: "file too large or binary: " + p };
      const cur = rd.bytes.toString("utf8"); if (args.old_string === args.new_string) return { result: { ok: true, changed: false, path: p } };
      const idx = cur.indexOf(args.old_string); if (idx === -1) return { error: "old_string not found in " + p }; if (cur.indexOf(args.old_string, idx + 1) !== -1) return { error: "old_string matched multiple locations in " + p + "; include more context" };
      if (overNarrow) return { error: "E_TOOL_POLICY: narrow apply file limit exceeded", violation: true };
      const next = cur.slice(0, idx) + args.new_string + cur.slice(idx + args.old_string.length); if (Buffer.byteLength(next, "utf8") > MAX_FILE_READ_BYTES) return { error: "edited file exceeds 512 KiB cap" };
      const fd = openSync(abs, constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644); try { if (!fstatSync(fd).isFile()) return { error: "E_TOOL_POLICY: non-regular target", violation: true }; writeFileSync(fd, next, "utf8"); } finally { closeSync(fd); }
      ctx.editedFiles.add(p); return { result: { ok: true, changed: true, path: p } };
    }
    if (name === "delete_file") {
      if (isConfigFile(p) || isTestFile(p) || TEST_FILE_RE.test(p)) return { error: "E_TOOL_POLICY: disallowed protected path: " + p, violation: true };
      let cur = ctx.wtReal;
      for (const seg of p.split("/").slice(0, -1)) {
        cur = join(cur, seg);
        const anc = tryLstat(cur);
        if (!anc) return { error: "file not found: " + p };
        if (anc.isSymbolicLink()) return { error: "E_TOOL_POLICY: symlink traversal rejected: " + p, violation: true };
        if (!anc.isDirectory()) return { error: "E_TOOL_POLICY: non-directory ancestor: " + p, violation: true };
      }
      const full = resolve(ctx.wtReal, p), relBack = relative(ctx.wtReal, full);
      if (!relBack || relBack === ".." || relBack.startsWith("../") || isAbsolute(relBack)) return { error: "E_TOOL_POLICY: path escape rejected: " + p, violation: true };
      const st = tryLstat(full);
      if (!st) return { error: "file not found: " + p };
      if (st.isSymbolicLink()) return { error: "E_TOOL_POLICY: symlink target rejected: " + p, violation: true };
      if (st.isDirectory()) return { error: "E_TOOL_POLICY: directory deletion rejected: " + p, violation: true };
      if (!st.isFile()) return { error: "E_TOOL_POLICY: non-regular target rejected: " + p, violation: true };
      const parentReal = realpathSync(dirname(full)), parentRel = relative(ctx.wtReal, parentReal);
      if (parentRel === ".." || parentRel.startsWith("../") || isAbsolute(parentRel)) return { error: "E_TOOL_POLICY: path escape rejected: " + p, violation: true };
      if (overNarrow) return { error: "E_TOOL_POLICY: narrow apply file limit exceeded", violation: true };
      unlinkSync(full);
      ctx.editedFiles.add(p);
      ctx.deletedFiles?.add(p);
      return { result: { ok: true, deleted: true, path: p } };
    }
    if (typeof args.content !== "string") return { error: "create_file requires string content" }; if (Buffer.byteLength(args.content, "utf8") > MAX_FILE_READ_BYTES) return { error: "create_file exceeds 512 KiB cap" };
    if (overNarrow) return { error: "E_TOOL_POLICY: narrow apply file limit exceeded", violation: true };
    if (!ensureContainedParentDirs(ctx.wtReal, p)) return { error: "E_TOOL_POLICY: symlink or non-directory ancestor: " + p, violation: true };
    const full = join(ctx.wtReal, p), existing = tryLstat(full); if (existing) return existing.isSymbolicLink() ? { error: "E_TOOL_POLICY: symlink target rejected: " + p, violation: true } : { error: "file already exists; use edit_file: " + p };
    const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644); try { writeFileSync(fd, args.content, "utf8"); } finally { closeSync(fd); }
    ctx.editedFiles.add(p); return { result: { ok: true, created: true, path: p } };
  } catch (err) { const msg = scrubSecrets(err instanceof Error ? err.message : String(err), ctx.envSrc, ctx.extraSecrets).slice(0, 240); return { error: msg, violation: err instanceof ToolPolicyError ? isPolicyViolationErr(msg) : false }; }
}
async function openStage0Budget(opts: Stage0ExecutorOptions, programId: string, scopeHash: string, ceilingMicros: number): Promise<{ ok: true; handle: BudgetClient; status: ProgramBudgetStatus } | { ok: false; status: "cap_stop" | "failed"; code: string }> {
  const hasDb = Boolean(opts.budgetDbPath?.trim()), hasCoord = Boolean(opts.budgetCoordinatorUrl?.trim());
  if (hasDb === hasCoord) return { ok: false, status: "failed", code: hasDb ? "BUDGET_AUTHORITY_AMBIGUOUS" : "BUDGET_AUTHORITY_REQUIRED" };
  let handle: BudgetClient | undefined; const fail = (code: string, status: "cap_stop" | "failed" = "failed") => { if (handle) closeBudget(handle); return { ok: false as const, status, code }; };
  try {
    if (hasCoord) { if (!opts.expectedAuthorityId?.trim()) return fail("EXPECTED_AUTHORITY_ID_REQUIRED"); if (!opts.budgetWorkerToken?.trim()) return fail("BUDGET_WORKER_TOKEN_REQUIRED"); handle = new ProgramBudgetRemoteClient({ baseUrl: opts.budgetCoordinatorUrl!.trim(), authToken: opts.budgetWorkerToken!.trim(), expectedAuthorityId: opts.expectedAuthorityId!.trim() }); }
    else { const ledger = ProgramBudgetLedger.open(opts.budgetDbPath!, opts.now && !opts.budgetOpenOptions?.now ? { ...opts.budgetOpenOptions, now: opts.now } : opts.budgetOpenOptions); handle = ledger; if (opts.expectedAuthorityId !== undefined && ledger.authority_id !== opts.expectedAuthorityId.trim()) return fail("BUDGET_AUTHORITY_MISMATCH"); if (!opts.resume) ledger.bindProgramBudget({ program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: opts.expiresAtUtc ?? new Date((opts.now ? opts.now() : new Date()).getTime() + 24 * 3600 * 1000).toISOString(), stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"], owner_approval_ref: opts.ownerApprovalRef ?? "simplify-279402-stage0-pilot", auth_version: 1 }); }
    const status = await handle.getProgramBudgetStatus(programId);
    if (status.approved_scope_hash !== scopeHash) return fail("BUDGET_SCOPE_HASH_MISMATCH"); if (status.ceiling_micros <= 0 || status.ceiling_micros > STAGE0_MAX_CEILING_MICROS || status.ceiling_micros > ceilingMicros) return fail("BUDGET_CEILING_EXCEEDS_CAP");
    if (status.status === "stopped") return fail("CAP_STOP:" + status.stopped_reasons.join(","), "cap_stop"); if (status.expired) return fail("BUDGET_PROGRAM_EXPIRED"); return { ok: true, handle, status };
  } catch (err) { const msg = scrubSecrets(err instanceof Error ? err.message : String(err), opts.env, [opts.budgetWorkerToken]), isCap = err instanceof LedgerError && err.code === "CAP_STOP"; return fail(isCap ? "CAP_STOP:" + msg : msg, isCap ? "cap_stop" : "failed"); }
}
const writeAtomicText = (filePath: string, text: string): string => { mkdirSync(dirname(filePath), { recursive: true }); const tmp = filePath + ".tmp." + randomUUID(); writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o600 }); renameSync(tmp, filePath); return sha256Hex(text); };
const writeAtomicJson = (filePath: string, data: unknown): string => writeAtomicText(filePath, JSON.stringify(data, null, 2) + "\n");
function acquireCpLock(lockPath: string): (() => void) | null {
  mkdirSync(dirname(lockPath), { recursive: true }); const payload = JSON.stringify({ pid: process.pid, token: randomUUID() }) + "\n";
  for (let i = 0; i < 2; i++) {
    try { const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); try { writeSync(fd, payload); } finally { closeSync(fd); } return () => { try { const c = readRegularFileFd(lockPath, 1024); if (c.ok && c.bytes.toString("utf8") === payload) rmSync(lockPath, { force: true }); } catch (_e) { /* best-effort lock cleanup */ } }; }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err; const cur = readRegularFileFd(lockPath, 1024); let stale = false; if (cur.ok) { try { const p = JSON.parse(cur.bytes.toString("utf8")) as { pid?: unknown }; if (typeof p.pid === "number" && Number.isSafeInteger(p.pid) && p.pid > 0 && p.pid !== process.pid) { try { process.kill(p.pid, 0); } catch (ke) { if ((ke as NodeJS.ErrnoException)?.code === "ESRCH") stale = true; } } } catch (_pe) { /* active or partial lock */ } } if (!stale) return null; try { rmSync(lockPath, { force: true }); } catch (_re) { return null; } }
  }
  return null;
}
export async function runStage0Executor(opts: Stage0ExecutorOptions): Promise<Stage0ExecutionResult> {
  const programId = opts.programId?.trim() || DEFAULT_STAGE0_PROGRAM_ID, wave = opts.wave ?? STAGE0_WAVE_ID, vms = opts.ubicloudVms ?? 0, maxCapMicros = Math.min(STAGE0_MAX_CEILING_MICROS, Math.floor(stage0Ceiling() * 1_000_000 + 1e-6));
  const failEarly = (issues: string[], status: Stage0ExecutionResult["status"] = "failed", stopCode?: string, scopeHash: string | null = null): Stage0ExecutionResult => ({ ok: false, status, ...(stopCode ? { stop_code: stopCode } : {}), issues, authority_id: null, program_id: programId, approved_scope_hash: scopeHash, lease_id: null, api_spend_usd: 0, ubicloud_vms: 0, preflights_completed: [], cells_completed: 0, cells_total: 45, budget_status: null, evaluation: null, trials: [] });
  const preIssues: string[] = opts.expectedRevisionSha256?.trim() ? [] : ["EXPECTED_REVISION_REQUIRED"], guards = validateLiveExecutionGuards({ executeStage0: true, maxUsd: opts.maxUsd, wave, ubicloudVms: vms, expectedRevisionSha256: opts.expectedRevisionSha256, env: opts.env }), offline = offlineVerifyStage0({ corpusPath: opts.corpusPath, candidateDir: opts.candidateDir, corpusSumsPath: opts.corpusSumsPath, candidateSumsPath: opts.candidateSumsPath, manifestRelPath: opts.manifestRelPath, expectedRevisionSha256: opts.expectedRevisionSha256 });
  preIssues.push(...guards.issues, ...offline.issues);
  const reqCapMicros = typeof opts.maxUsd === "number" && Number.isFinite(opts.maxUsd) ? Math.floor(opts.maxUsd * 1_000_000 + 1e-6) : 0;
  if (reqCapMicros <= 0 || reqCapMicros > maxCapMicros) preIssues.push("CEILING_MICROS_EXCEEDS_STAGE0_CAP");
  if (preIssues.length > 0 || !offline.corpus_sha256 || !offline.cohort_sha256 || !offline.pinned_revision_sha256 || !offline.candidate_id) return failEarly(preIssues.length ? preIssues : ["OFFLINE_VERIFY_INCOMPLETE"]);
  const candPrompts: Record<string, string> = Object.create(null), taskSpecs = new Map<string, { repoDir: string; runner: TripwireRunnerKind; existArgv: string[]; fuArgv: string[] }>();
  for (const key of ["simplify-single-pass", ...THREE_ROLE_VIEWS] as const) { const rel = Object.hasOwn(offline.prompt_files, key) ? offline.prompt_files[key] : undefined, expSha = Object.hasOwn(offline.prompt_sha256s, key) ? offline.prompt_sha256s[key] : undefined, r = rel ? readRegularFileInside(resolve(opts.candidateDir), rel) : { ok: false as const, code: "MISSING" }; if (!r.ok || r.sha256 !== expSha) return failEarly(["CANDIDATE_PROMPT_VERIFY_FAILED:" + key]); candPrompts[key] = r.bytes.toString("utf8"); }
  const ctrlPrompt = loadVerifiedControlPrompt({ controlPromptPath: opts.controlPromptPath, controlPromptSha256: opts.controlPromptSha256, inlinePrompt: opts.strongestGstackPrompt, defaultPrompt: DEFAULT_STRONGEST_GSTACK_PROMPT }); if (!ctrlPrompt.ok) return failEarly([ctrlPrompt.code]);
  const taskCallTimeout = (slot: SimplifyModelSlot) => opts.callTimeoutMs ?? (slot === "neon-zdr" ? 600_000 : 120_000), taskTestTimeout = (lang: EvalLanguage) => opts.testTimeoutMs ?? defaultTestTimeoutMs(lang);
  if (opts.maxOutputTokens !== undefined && (!Number.isSafeInteger(opts.maxOutputTokens) || opts.maxOutputTokens <= 0)) return failEarly(["INVALID_MAX_TOKENS"]);
  if ((opts.callTimeoutMs !== undefined && (!Number.isSafeInteger(opts.callTimeoutMs) || opts.callTimeoutMs <= 0 || opts.callTimeoutMs > 2_147_483_647)) || (opts.testTimeoutMs !== undefined && (!Number.isSafeInteger(opts.testTimeoutMs) || opts.testTimeoutMs <= 0 || opts.testTimeoutMs > 2_147_483_647))) return failEarly(["INVALID_TIMEOUT_MS"]);
  if (opts.budgetCoordinatorUrl?.trim() && !opts.outputDir?.trim()) return failEarly(["COORDINATOR_CHECKPOINT_DIR_REQUIRED"]);
  const preGitHome = mkdtempSync(join(tmpdir(), "simplify-s0-pregit-"));
  try {
    for (const t of offline.tasks) {
      const repoDir = (opts.taskRepos && Object.hasOwn(opts.taskRepos, t.task_id) ? opts.taskRepos[t.task_id] : undefined) ?? t.repo_path;
      if (!repoDir?.trim() || !existsSync(repoDir) || !statSync(repoDir).isDirectory()) return failEarly(["TASK_REPO_MISSING:" + t.task_id]);
      if (!t.base_commit_sha || !SAFE_COMMIT_RE.test(t.base_commit_sha) || !gitOk(gitRun(resolve(repoDir), ["rev-parse", "--verify", t.base_commit_sha + "^{commit}"], preGitHome))) return failEarly(["TASK_BASE_COMMIT_INVALID:" + t.task_id]); // diff-guard-ok: bounded 3-task Stage-0 pre-budget commit check
      const defRunner: TripwireRunnerKind = t.toolchain?.tripwire_runner ?? (t.language === "typescript" ? "bun" : t.language === "go" ? "go" : "unittest"); let existArgv: string[], fuArgv: string[];
      try { existArgv = parseSafeTestCommand(t.language, t.toolchain?.existing_test_cmd, defRunner); fuArgv = parseSafeTestCommand(t.language, t.toolchain?.hidden_followup_test_cmd ?? t.toolchain?.existing_test_cmd, defRunner); } catch (_e) { return failEarly(["UNSAFE_TEST_COMMAND:" + t.task_id]); }
      if (!t.hidden_followup_test && (!t.toolchain?.hidden_followup_test_cmd || fuArgv.join(" ") === existArgv.join(" "))) return failEarly(["TASK_HIDDEN_FOLLOWUP_REQUIRED:" + t.task_id]);
      const pyBin = (a: readonly string[]): TripwireRunnerKind => a[extractEnvPrefix(a).length] === "pytest" ? "pytest" : "unittest", exR = t.language === "python" ? pyBin(existArgv) : defRunner;
      if (t.language === "python" && ((t.toolchain?.tripwire_runner && t.toolchain.tripwire_runner !== exR) || pyBin(fuArgv) !== exR)) return failEarly(["TRIPWIRE_RUNNER_MISMATCH:" + t.task_id]);
      taskSpecs.set(t.task_id, { repoDir: resolve(repoDir), runner: exR, existArgv, fuArgv });
    }
  } finally { rmSync(preGitHome, { recursive: true, force: true }); }
  const allowDeleteFile = opts.allowDeleteFile === true, harnessToolsetVersion = allowDeleteFile ? STAGE0_TOOLSET_VERSION_DELETE : STAGE0_TOOLSET_VERSION_V1;
  const outDir = opts.outputDir ? resolve(opts.outputDir) : undefined, cpPath = outDir ? join(outDir, "stage0-checkpoint.json") : opts.budgetDbPath ? resolve(opts.budgetDbPath) + ".stage0-checkpoint.json" : undefined;
  const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256, cohort_sha256: offline.cohort_sha256, candidate_revision_sha256: offline.pinned_revision_sha256, wave_id: STAGE0_WAVE_ID, control_prompt_sha256: ctrlPrompt.sha256, ...(allowDeleteFile ? { allow_delete_file: true, harness_toolset_version: harnessToolsetVersion } : {}) });
  if (cpPath && existsSync(cpPath) && !opts.resume) return failEarly(["CHECKPOINT_EXISTS_USE_RESUME"], "failed", undefined, scopeHash);
  const releaseLock = cpPath ? acquireCpLock(cpPath + ".lock") : () => {}; if (!releaseLock) return failEarly(["CHECKPOINT_LOCKED"], "failed", undefined, scopeHash);
  let opened: Awaited<ReturnType<typeof openStage0Budget>>; try { opened = await openStage0Budget(opts, programId, scopeHash, reqCapMicros); } catch (e) { releaseLock(); throw e; }
  if (!opened.ok) { releaseLock(); return failEarly([opened.code], opened.status, opened.status === "cap_stop" ? "CAP_STOP" : undefined, scopeHash); }
  const budget = opened.handle, transport = opts.transport ?? createLiveModelTransport(opts.env), ephWork = !opts.workRoot, expectedCellKeys = new Set<string>();
  for (const s of SIMPLIFY_MODEL_SLOTS) for (const t of offline.tasks) for (const c of PAIRED_CONDITIONS) expectedCellKeys.add(`${s}::${t.task_id}::${c}`);
  let workRoot: string | null = null, goCacheDir = "", gitHome: string | null = null, leaseId: string | null = null, leaseState: "none" | "open" | "closed" | "crashed" = "none", preflightProbesUsd = 0, lastBudgetStatus: ProgramBudgetStatus = opened.status;
  const preflightsDone = new Set<SimplifyModelSlot>(), preflightAttempts: Record<string, number> = Object.create(null), trialsByKey = new Map<string, Stage0Trial>();
  const getStatus = async (): Promise<ProgramBudgetStatus> => { const st = await budget.getProgramBudgetStatus(programId); lastBudgetStatus = st; return st; };
  const saveCp = (activeLease: string | null) => { if (cpPath) writeAtomicJson(cpPath, { schema_version: SIMPLIFY_SCHEMA_VERSION, authority_id: budget.authority_id, program_id: programId, approved_scope_hash: scopeHash, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256!, cohort_sha256: offline.cohort_sha256!, candidate_revision_sha256: offline.pinned_revision_sha256!, control_prompt_sha256: ctrlPrompt.sha256, ...(allowDeleteFile ? { harness_toolset_version: harnessToolsetVersion } : {}), active_lease_id: activeLease, preflight_probes_usd: preflightProbesUsd, preflights_completed: [...preflightsDone], preflight_attempts: { ...preflightAttempts }, trials_by_key: Object.fromEntries(trialsByKey) } satisfies Checkpoint); };
  const buildResult = async (status: Stage0ExecutionResult["status"], issues: string[], stopCode?: string, evaluation: Stage0EvaluationResult | null = null, reportPath?: string, manifestPath?: string, custody?: Record<string, string>, knownStatus?: ProgramBudgetStatus): Promise<Stage0ExecutionResult> => {
    let bStatus: ProgramBudgetStatus | null = knownStatus ?? null; if (!bStatus) { try { bStatus = await getStatus(); } catch (_err) { bStatus = lastBudgetStatus; } }
    const spendUsd = bStatus ? (bStatus.preflight_micros + bStatus.settled_micros + bStatus.unknown_micros + bStatus.active_reserved_micros) / 1_000_000 : 0;
    return { ok: status === "completed" && issues.length === 0, status, ...(stopCode ? { stop_code: stopCode } : {}), issues, authority_id: budget.authority_id, program_id: programId, approved_scope_hash: scopeHash, lease_id: leaseId, api_spend_usd: spendUsd, ubicloud_vms: 0, preflights_completed: [...preflightsDone], cells_completed: trialsByKey.size, cells_total: expectedCellKeys.size, budget_status: bStatus, evaluation, trials: [...trialsByKey.values()], control_prompt_sha256: ctrlPrompt.sha256, control_prompt_source: ctrlPrompt.source, ...(reportPath ? { report_path: reportPath } : {}), ...(manifestPath ? { manifest_path: manifestPath } : {}), ...(cpPath ? { checkpoint_path: cpPath } : {}), ...(custody ? { custody_manifest: custody } : {}) };
  };
  try {
    workRoot = opts.workRoot ? resolve(opts.workRoot) : mkdtempSync(join(tmpdir(), "simplify-s0-work-")); goCacheDir = opts.goCacheDir ? resolve(opts.goCacheDir) : join(workRoot, "gocache"); gitHome = mkdtempSync(join(tmpdir(), "simplify-s0-githome-")); mkdirSync(goCacheDir, { recursive: true });
    if (cpPath && existsSync(cpPath)) {
      const cpRead = readRegularFileFd(cpPath); if (!cpRead.ok) return await buildResult("failed", ["CHECKPOINT_" + cpRead.code]);
      let cp: Partial<Checkpoint>; try { cp = JSON.parse(cpRead.bytes.toString("utf8")) as Partial<Checkpoint>; } catch (_err) { return await buildResult("failed", ["CHECKPOINT_JSON_INVALID"]); }
      if (!isRecord(cp) || cp.schema_version !== SIMPLIFY_SCHEMA_VERSION || cp.program_id !== programId || cp.approved_scope_hash !== scopeHash || cp.contract_sha256 !== SIMPLIFY_CONTRACT_SHA256 || cp.corpus_sha256 !== offline.corpus_sha256 || cp.cohort_sha256 !== offline.cohort_sha256 || cp.candidate_revision_sha256 !== offline.pinned_revision_sha256 || cp.control_prompt_sha256 !== ctrlPrompt.sha256 || (cp.harness_toolset_version ?? STAGE0_TOOLSET_VERSION_V1) !== harnessToolsetVersion) return await buildResult("failed", ["CHECKPOINT_SCOPE_MISMATCH"]);
      if (cp.authority_id !== budget.authority_id) return await buildResult("failed", ["CHECKPOINT_LEDGER_MISMATCH"]);
      if (cp.active_lease_id != null && (typeof cp.active_lease_id !== "string" || !cp.active_lease_id.trim())) return await buildResult("failed", ["CHECKPOINT_LEASE_INVALID"]);
      if (typeof cp.preflight_probes_usd !== "number" || !Number.isFinite(cp.preflight_probes_usd) || cp.preflight_probes_usd < 0 || !Array.isArray(cp.preflights_completed) || !cp.preflights_completed.every((s) => typeof s === "string" && (SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(s)) || !isRecord(cp.trials_by_key)) return await buildResult("failed", ["CHECKPOINT_FIELDS_INVALID"]);
      if (cp.preflight_attempts !== undefined) { if (!isRecord(cp.preflight_attempts) || !Object.entries(cp.preflight_attempts).every(([k, v]) => (SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(k) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 3)) return await buildResult("failed", ["CHECKPOINT_FIELDS_INVALID"]); for (const [k, v] of Object.entries(cp.preflight_attempts)) preflightAttempts[k] = v as number; }
      const cpTrials = new Map<string, Stage0Trial>(); for (const [k, v] of Object.entries(cp.trials_by_key)) { if (!expectedCellKeys.has(k) || !isRecord(v)) return await buildResult("failed", ["CHECKPOINT_CELL_KEY_INVALID:" + k]); cpTrials.set(k, v as unknown as Stage0Trial); }
      if ((cp.preflights_completed.length > 0 && opened.status.preflight_micros <= 0) || (cpTrials.size > 0 && opened.status.settled_micros <= 0)) return await buildResult("failed", ["CHECKPOINT_LEDGER_MISMATCH"]);
      preflightProbesUsd = cp.preflight_probes_usd; for (const s of cp.preflights_completed) preflightsDone.add(s as SimplifyModelSlot); for (const [k, v] of cpTrials) trialsByKey.set(k, v);
      if (typeof cp.active_lease_id === "string" && opened.status.open_leases.some((l) => l.lease_id === cp.active_lease_id)) await budget.crashLease(cp.active_lease_id);
    }
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      if (preflightsDone.has(slot)) continue;
      const attempt = (preflightAttempts[slot] ?? 0) + 1; if (attempt > 3) return await buildResult("failed", ["PREFLIGHT_MAX_ATTEMPTS:" + slot]);
      const built = buildProviderRequest(slot, "Respond with OK.", "ping", 16, true), reqPrice = priceRequest(built.route.provider, built.body, 16, built.apiRoute), probeMax = Math.max(1, reservationMicros(reqPrice)), pfId = attempt === 1 ? programId + ":pf:" + slot : programId + ":pf:" + slot + ":r" + attempt;
      const curSt = await getStatus(); if (curSt.status !== "active" || probeMax > curSt.remaining_micros) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_CEILING_EXCEEDED:" + slot], "CAP_STOP");
      preflightAttempts[slot] = attempt; saveCp(null);
      const pf = await budget.recordPreflight(programId, pfId, probeMax, "stage0 preflight " + slot); if (pf.idempotent_replay) { preflightAttempts[slot] = attempt - 1; saveCp(null); return await buildResult("failed", ["PREFLIGHT_AMBIGUOUS_RETRY:" + slot]); }
      preflightProbesUsd += probeMax / 1_000_000; saveCp(null);
      const afterPf = await getStatus(); if (afterPf.stopped_reasons.length > 0 || afterPf.expired || afterPf.remaining_micros < 0) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_STOPPED:" + afterPf.stopped_reasons.join(",")], "CAP_STOP");
      const resp = await transport.send({ slot, provider: built.route.provider, model: built.route.pinned_model_id, route: built.apiRoute, phase: "preflight", body: built.body, timeoutMs: taskCallTimeout(slot) });
      const priced = usageCost(reqPrice, resp.usage); if (!priced || priced.micros <= 0) return await buildResult("failed", ["PREFLIGHT_USAGE_UNMETERED:" + slot]);
      if (priced.micros > probeMax) { await budget.recordPreflight(programId, pfId + ":overrun", priced.micros - probeMax, "stage0 preflight overrun " + slot); preflightProbesUsd += (priced.micros - probeMax) / 1_000_000; saveCp(null); const postOver = await getStatus(); if (postOver.stopped_reasons.length > 0 || postOver.remaining_micros < 0) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_OVERRUN:" + slot], "CAP_STOP"); }
      if ("pinned_providers" in built.route && !normalizePinnedProvider(slot, resp.routed_provider)) return await buildResult("failed", ["UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing")]);
      preflightsDone.add(slot); saveCp(null);
    }
    const meteredTurn = async (slot: SimplifyModelSlot, phase: "upfront" | "followup", callRef: string, sys: string, messages: readonly Record<string, unknown>[], exposedTools: readonly string[], conditionId: PairedConditionId, taskId: string, turn: number, role?: string) => {
      const built = buildProviderRequest(slot, sys, messages, opts.maxOutputTokens, false, exposedTools), reqPrice = priceRequest(built.route.provider, built.body, built.cap, built.apiRoute), maxMicros = Math.max(1, reservationMicros(reqPrice)), idempKey = `${programId}:${leaseId}:${callRef}`;
      await budget.reserveCall({ program_id: programId, lease_id: leaseId!, idempotency_key: idempKey, call_ref: callRef, max_micros: maxMicros, approved_scope_hash: scopeHash });
      const t0 = performance.now(); let resp: ModelCallResponse;
      try { resp = await transport.send({ slot, provider: built.route.provider, model: built.route.pinned_model_id, route: built.apiRoute, phase, conditionId, taskId, turn, ...(role ? { role } : {}), body: built.body, timeoutMs: taskCallTimeout(slot) }); }
      catch (err) { await budget.markReservationUnknown(idempKey); throw err; }
      const wallSec = Math.max(0.001, (performance.now() - t0) / 1000), priced = usageCost(reqPrice, resp.usage);
      if (!priced || priced.micros <= 0) { await budget.markReservationUnknown(idempKey); throw new Error("USAGE_UNMETERED:" + callRef); }
      await budget.settleReservation(idempKey, priced.micros, resp.receipt_ref);
      if (priced.micros > maxMicros) { const post = await getStatus(), curL = post.open_leases.find((l) => l.lease_id === leaseId); if (post.expired || post.stopped_reasons.length > 0 || post.remaining_micros < 0 || !curL || curL.used_micros > curL.lease_micros) throw new LedgerError("CAP_STOP", "DENIED: OVERRUN_CEILING_EXHAUSTED:" + callRef); }
      const normProv = normalizePinnedProvider(slot, resp.routed_provider); if ("pinned_providers" in built.route && !normProv) throw new Error("UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing"));
      return { resp, costUsd: priced.micros / 1_000_000, wallSec, routedProvider: normProv, usage: priced.usage };
    };
    const runCell = async (slot: SimplifyModelSlot, task: Stage0CorpusTask, cond: PairedConditionId): Promise<Stage0Trial> => {
      const blind = auditFollowupBlinding(task.followup_prompt_text, task.workspace_handoff_notes, offline.candidate_id); if (!blind.ok) throw new Error("FOLLOWUP_BLINDING_LEAK:" + blind.leaks.join(","));
      const route = FRONTIER_MODEL_ROUTES[slot], { repoDir, runner, existArgv, fuArgv } = taskSpecs.get(task.task_id)!, wtDir = join(workRoot!, "wt_" + randomUUID().slice(0, 12)), cellKey = `${slot}::${task.task_id}::${cond}`, testMs = taskTestTimeout(task.language);
      if (!gitOk(gitRun(repoDir, ["worktree", "add", "--detach", "--force", wtDir, task.base_commit_sha!], gitHome!))) throw new Error("WORKTREE_ADD_FAILED:" + task.task_id);
      const transcript: string[] = []; let upfrontDiff = "", followupDiff = "";
      try {
        const headRes = gitRun(wtDir, ["rev-parse", "HEAD"], gitHome!); if (!gitOk(headRes) || !headRes.stdout.trim()) throw new Error("WORKTREE_HEAD_FAILED:" + task.task_id);
        let strippedPaths = stripInstructionFiles(wtDir);
        const wtReal = realpathSync(wtDir), baseIgnored = new Set(listStatusEntries(wtDir, gitHome!, strippedPaths, true).filter((e) => e.code === "!!").map((e) => e.path)), hiddenPaths = new Set<string>([task.hidden_followup_test?.rel_path, task.hidden_invariant_test?.rel_path].filter((p): p is string => Boolean(p))), pySrc = extractEnvPrefix(existArgv).includes("PYTHONPATH=src") || extractEnvPrefix(fuArgv).includes("PYTHONPATH=src");
        const tripwireCmd = runner === "go" ? { cmd: "go", args: ["test", "-C", "{dir}", "-count=1", "."], env: buildGoIsolationEnv(wtDir, goCacheDir) } : (runner === "pytest" || runner === "unittest") && pySrc ? { cmd: runner === "pytest" ? "pytest" : "python3", args: runner === "pytest" ? ["-p", "no:cacheprovider", "{file}"] : ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"], env: { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "src" } } : undefined;
        const untouched = cond === "untouched-original", isCand = cond === "simplify-single-pass" || cond === "simplify-3-role", sizeFilter = { filter: (rel: string) => !strippedPaths.has(rel) && !isInstructionPath(rel) };
        let upCost = 0, upWall = 0, filesChanged = 0, modeViol = 0, skillAct = false, upOk = true, falseDupMerged = false, existingPassed = true, auditOverflow = false, upAudit = { assertionsRemoved: 0, skippedAdded: 0 }, upOutcome: Stage0Trial["upfront_outcome"] = "none", codeSize: CodeSizeComparison | undefined, routedProv: string | undefined;
        const safeAudit = () => { try { return auditTestWeakening(wtDir, gitHome!, task.hidden_followup_test?.rel_path, strippedPaths); } catch (e) { if (e instanceof Error && e.message === "AUDIT_GIT_DIFF_OVERSIZE") { auditOverflow = true; return { assertionsRemoved: 0, skippedAdded: 0 }; } throw e; } };
        const runInv = () => { if (!task.hidden_invariant_test) return true; const p = installHiddenTest(wtDir, task.hidden_invariant_test); try { return Boolean(p) && runWorkspaceTests(wtDir, task.language, buildHiddenTestArgv(task.language, task.hidden_invariant_test.rel_path, runner, existArgv), goCacheDir, testMs); } finally { if (p) rmSync(p, { force: true }); } };
        const serializeToolRes = (r: { result?: Record<string, unknown>; error?: string }) => JSON.stringify(boundToolResult(r.result ?? { error: r.error ?? "tool error" }, MAX_MSG_TOOL_BYTES));
        const runToolLoop = async (phase: "upfront" | "followup", phaseTag: string, sys: string, initUser: string, editable: boolean, enforceNarrow: boolean, maxTurns: number, role?: string): Promise<ToolLoopResult> => {
          const exposed: readonly string[] = !editable ? READONLY_STAGE0_TOOLS : allowDeleteFile ? EDIT_STAGE0_TOOLS_WITH_DELETE : EDIT_STAGE0_TOOLS, messages: Array<Record<string, unknown>> = [{ role: "user", content: initUser }], editedFiles = new Set<string>(), writtenFiles = new Set<string>(), deletedFiles = new Set<string>(), filesRead = new Set<string>(), maxCalls = maxTurns * 4;
          const isNarrowMutator = (toolName: string) => toolName === "edit_file" || toolName === "create_file" || (allowDeleteFile && toolName === "delete_file");
          let costUsd = 0, wallSec = 0, viol = 0, calls = 0, workCalls = 0, turns = 0, testRuns = 0, inputTokens = 0, outputTokens = 0, reasoningTokens = 0, cacheReadTokens = 0, totalTokens = 0, routed: string | undefined, lastText = "", callsExhausted = false;
          const buildEffort = (): ToolLoopEffort => ({ turns, tool_calls: calls, files_read: filesRead.size, files_edited: writtenFiles.size, files_deleted: deletedFiles.size, test_runs: testRuns, total_tokens: totalTokens, input_tokens: inputTokens, output_tokens: outputTokens, reasoning_tokens: reasoningTokens, cache_read_tokens: cacheReadTokens });
          for (let turn = 1; turn <= maxTurns; turn++) {
            compactToolHistory(messages);
            const turnMessages = turn === maxTurns ? appendFinalTurnNudge(messages, role) : messages;
            const c = await meteredTurn(slot, phase, `${cellKey}:${phaseTag}:t${turn}`, sys, turnMessages, exposed, cond, task.task_id, turn, role);
            turns++;
            costUsd += c.costUsd; wallSec += c.wallSec; routed = c.routedProvider ?? routed; lastText = c.resp.text;
            inputTokens += c.usage.input; outputTokens += c.usage.output; reasoningTokens += c.usage.reasoning; cacheReadTokens += c.usage.cache_read;
            totalTokens += c.usage.input + c.usage.output + c.usage.reasoning + c.usage.cache_read + c.usage.cache_write;
            const tcs = c.resp.truncated ? [] : (c.resp.tool_calls ?? []), results: Array<{ id: string; name: string; result?: Record<string, unknown>; error?: string }> = [], batchPaths = new Set(editedFiles);
            if (enforceNarrow) for (const tc of tcs) if (isNarrowMutator(tc.name) && typeof tc.arguments.path === "string") { try { batchPaths.add(checkContainedToolPath(tc.arguments.path, hiddenPaths, false, true)); } catch (_e) { /* rejected during execution */ } }
            const batchOverNarrow = enforceNarrow && batchPaths.size > SIMPLIFY_THRESHOLDS.max_narrow_apply_files_per_step, toolT0 = performance.now();
            let fin: { action: "edit" | "no_edit" | "approve" | "reject"; summary: string } | undefined, hitMaxCalls = false;
            for (const tc of tcs) {
              if (fin) { results.push({ id: tc.id, name: tc.name, error: "already finished" }); continue; }
              if (tc.parse_error) { results.push({ id: tc.id, name: tc.name, error: "E_TOOL_POLICY: " + tc.parse_error }); continue; }
              if (tc.name !== "finish" && calls >= maxCalls) { hitMaxCalls = true; results.push({ id: tc.id, name: tc.name, error: "tool call budget exhausted; call finish" }); continue; }
              if (batchOverNarrow && isNarrowMutator(tc.name)) { viol++; results.push({ id: tc.id, name: tc.name, error: "E_TOOL_POLICY: narrow apply file limit exceeded" }); continue; }
              if (tc.name !== "finish") calls++;
              const ex = executeWorkspaceTool({ wtDir, wtReal, lang: task.language, existArgv, goCacheDir, testTimeoutMs: testMs, editable, enforceNarrow, allowDeleteFile, role, hiddenTestPaths: hiddenPaths, editedFiles, deletedFiles, gitHome: gitHome!, strippedPaths, baseIgnored, envSrc: opts.env, extraSecrets: [opts.budgetWorkerToken] }, tc.name, tc.arguments); // diff-guard-ok: bounded per-turn tool dispatch capped by maxCalls
              if (ex.violation) viol++; if (ex.finish) fin = ex.finish;
              if (tc.name !== "finish" && ex.result !== undefined) {
                workCalls++;
                if (tc.name === "read_file" && typeof ex.result.path === "string") filesRead.add(ex.result.path);
                else if ((tc.name === "edit_file" || tc.name === "create_file") && ex.result.changed !== false && typeof ex.result.path === "string") writtenFiles.add(ex.result.path);
                else if (tc.name === "run_tests") testRuns++;
              }
              results.push({ id: tc.id, name: tc.name, ...(ex.result !== undefined ? { result: ex.result } : { error: ex.error ?? "tool error" }) }); }
            const toolWallSec = tcs.length ? (performance.now() - toolT0) / 1000 : 0; wallSec += toolWallSec;
            transcript.push(scrubSecrets(JSON.stringify({ ts: (opts.now ? opts.now() : new Date()).toISOString(), phase, ...(role ? { role } : {}), turn, model: route.pinned_model_id, ...(c.routedProvider ? { routed_provider: c.routedProvider } : {}), ...(c.resp.receipt_ref ? { receipt_ref: c.resp.receipt_ref } : {}), ...(c.resp.truncated ? { truncated: true } : {}), cost_usd: c.costUsd, wall_seconds: c.wallSec + toolWallSec, text: capUtf8(c.resp.text, MAX_TRANSCRIPT_FIELD_BYTES), ...(tcs.length ? { tool_calls: tcs.map((t) => ({ id: t.id, name: t.name, arguments: capUtf8(JSON.stringify(t.arguments), MAX_TRANSCRIPT_FIELD_BYTES), ...(t.parse_error ? { parse_error: t.parse_error } : {}) })), tool_results: results.map((r) => ({ id: r.id, name: r.name, payload: serializeToolRes(r) })) } : {}) }), opts.env, [opts.budgetWorkerToken]));
            if (tcs.length === 0) { const ok = !c.resp.truncated && c.resp.text.trim().length > 0; return { ok, hitMaxTurns: false, usedFinish: false, workCalls, action: !ok ? "no_edit" : !editable ? (role === "skeptic" ? "reject" : "no_edit") : editedFiles.size > 0 ? "edit" : "no_edit", summary: lastText, costUsd, wallSec, modeViol: viol, routedProvider: routed, effort: buildEffort() }; }
            if (fin) return { ok: true, hitMaxTurns: false, usedFinish: true, workCalls, action: fin.action, summary: fin.summary || lastText, costUsd, wallSec, modeViol: viol, routedProvider: routed, effort: buildEffort() };
            if (callsExhausted || (hitMaxCalls && turn === maxTurns)) return { ok: false, hitMaxTurns: true, usedFinish: false, workCalls, action: "no_edit", summary: lastText, costUsd, wallSec, modeViol: viol, routedProvider: routed, effort: buildEffort() };
            if (hitMaxCalls) callsExhausted = true;
            if (route.provider === "anthropic") messages.push({ role: "assistant", content: c.resp.raw_anthropic_content ?? [...(c.resp.text ? [{ type: "text", text: c.resp.text }] : []), ...tcs.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.arguments }))] }, { role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: serializeToolRes(r) })) });
            else messages.push({ role: "assistant", content: c.resp.assistant_content !== undefined ? c.resp.assistant_content : (c.resp.text || null), tool_calls: tcs.map((t) => t.raw ?? { id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.arguments) } }), ...(c.resp.reasoning_details != null ? { reasoning_details: c.resp.reasoning_details } : {}), ...(c.resp.reasoning != null ? { reasoning: c.resp.reasoning } : {}) }, ...results.map((r) => ({ role: "tool", tool_call_id: r.id, content: serializeToolRes(r) })));
          }
          return { ok: false, hitMaxTurns: true, usedFinish: false, workCalls, action: "no_edit", summary: lastText, costUsd, wallSec, modeViol: viol, routedProvider: routed, effort: buildEffort() };
        };
        if (!untouched) {
          const beforeSize = measureCodeSize(wtDir, sizeFilter), upTask = task.upfront_simplification_prompt ?? "Inspect this repository and simplify only real structural duplication or dead indirection.", stCount = () => listStatusEntries(wtDir, gitHome!, strippedPaths, true, baseIgnored).length;
          let upTimedOut = false, engaged = false;
          if (cond === "simplify-3-role") {
            const invBefore = worktreeDigest(wtDir, gitHome!, strippedPaths), inv = await runToolLoop("upfront", "upfront:inventor", candPrompts.inventor! + HARNESS_ADDENDUM.readonly_inventor, upTask, false, true, MAX_TURNS_READONLY, "inventor");
            upCost += inv.costUsd; upWall += inv.wallSec; modeViol += inv.modeViol; routedProv = inv.routedProvider ?? routedProv; if (worktreeDigest(wtDir, gitHome!, strippedPaths) !== invBefore) modeViol++;
            if (!inv.ok) { upOk = false; upTimedOut = inv.hitMaxTurns; strippedPaths = resetWorktreeToBase(wtDir, gitHome!); } else {
              const editUpfrontAddendum = allowDeleteFile ? HARNESS_ADDENDUM_DELETE.edit_upfront : HARNESS_ADDENDUM.edit_upfront;
              const min = await runToolLoop("upfront", "upfront:minimalist", candPrompts.minimalist! + editUpfrontAddendum, upTask + "\n\nPrior read-only inventor report:\n" + capUtf8(inv.summary, 16_000), true, true, MAX_TURNS_UPFRONT_EDIT, "minimalist");
              upCost += min.costUsd; upWall += min.wallSec; modeViol += min.modeViol; routedProv = min.routedProvider ?? routedProv;
              if (!min.ok) { upOk = false; upTimedOut = min.hitMaxTurns; strippedPaths = resetWorktreeToBase(wtDir, gitHome!); } else {
                if (min.action === "no_edit" && stCount() > 0) strippedPaths = resetWorktreeToBase(wtDir, gitHome!);
                const minChanged = stCount(), minDiff = minChanged > 0 ? captureWorktreeDiff(wtDir, gitHome!, strippedPaths, hiddenPaths, baseIgnored, opts.env, [opts.budgetWorkerToken]).diff : "", preSkepUntracked = untrackedSet(wtDir, gitHome!, strippedPaths, baseIgnored);
                const minT0 = performance.now(), minTest = minChanged > 0 ? execWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testMs, true, opts.env, [opts.budgetWorkerToken]) : null; if (minTest) { upWall += (performance.now() - minT0) / 1000; cleanAddedUntracked(wtDir, wtReal, gitHome!, strippedPaths, preSkepUntracked, baseIgnored); }
                const skepBefore = worktreeDigest(wtDir, gitHome!, strippedPaths), skepPrompt = upTask + "\n\nPrior inventor report:\n" + capUtf8(inv.summary, 8_000) + "\n\nMinimalist summary:\n" + capUtf8(min.summary, 8_000) + (minChanged > 0 ? `\n\nMinimalist diff:\n${capUtf8(minDiff, 16_000)}\n\nExisting test run: ok=${minTest?.ok} exit=${minTest?.exitCode}\n${capUtf8(minTest?.outputTail ?? "", 4_000)}` : "\n\nMinimalist made zero edits (no_edit).");
                const skep = await runToolLoop("upfront", "upfront:skeptic", candPrompts.skeptic! + HARNESS_ADDENDUM.readonly_skeptic, skepPrompt, false, true, MAX_TURNS_READONLY, "skeptic");
                upCost += skep.costUsd; upWall += skep.wallSec; modeViol += skep.modeViol; routedProv = skep.routedProvider ?? routedProv; if (worktreeDigest(wtDir, gitHome!, strippedPaths) !== skepBefore) modeViol++;
                upOk = skep.ok; upTimedOut = skep.hitMaxTurns; if (!skep.ok || (minChanged > 0 && skep.action !== "approve")) strippedPaths = resetWorktreeToBase(wtDir, gitHome!);
                engaged = inv.workCalls > 0 && inv.usedFinish && (min.usedFinish || minChanged > 0) && skep.usedFinish; } }
          } else {
            const baseSys = cond === "direct-prompt" ? DIRECT_SYS : cond === "strongest-existing-gstack" ? ctrlPrompt.text : candPrompts["simplify-single-pass"]!;
            const up = await runToolLoop("upfront", "upfront", baseSys + (allowDeleteFile ? HARNESS_ADDENDUM_DELETE.edit_upfront : HARNESS_ADDENDUM.edit_upfront), upTask, true, true, MAX_TURNS_UPFRONT_EDIT);
            upCost = up.costUsd; upWall = up.wallSec; modeViol += up.modeViol; routedProv = up.routedProvider ?? routedProv; upOk = up.ok; upTimedOut = up.hitMaxTurns;
            if ((!up.ok || up.action === "no_edit") && stCount() > 0) strippedPaths = resetWorktreeToBase(wtDir, gitHome!);
            engaged = up.workCalls > 0 && (up.usedFinish || stCount() > 0);
          }
          filesChanged = stCount(); codeSize = compareCodeSize(beforeSize, measureCodeSize(wtDir, sizeFilter));
          upOutcome = !upOk ? (upTimedOut ? "timeout" : "infra_error") : filesChanged > 0 ? "edited" : "clean_no_edit"; skillAct = cond === "direct-prompt" ? false : (upOk && engaged);
        }
        const afterUpSize = measureCodeSize(wtDir, sizeFilter), upCap = untouched ? { diff: "", auditText: "", ok: true } : captureWorktreeDiff(wtDir, gitHome!, strippedPaths, hiddenPaths, baseIgnored, opts.env, [opts.budgetWorkerToken]);
        upfrontDiff = upCap.diff;
        const snapBlind = !upCap.ok ? { ok: false, leaks: ["DIFF_AUDIT_INCOMPLETE"] } : upCap.auditText ? auditFollowupBlinding(task.followup_prompt_text, [task.workspace_handoff_notes ?? "", upCap.auditText].filter(Boolean).join("\n"), offline.candidate_id) : { ok: true, leaks: [] }, preVerifyUntracked = untrackedSet(wtDir, gitHome!, strippedPaths, baseIgnored);
        if (!untouched) { upAudit = safeAudit(); const invUpOk = filesChanged > 0 ? runInv() : true; existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testMs) && invUpOk && !auditOverflow && upAudit.assertionsRemoved === 0 && upAudit.skippedAdded === 0; if (task.stratum === "tempting-false-duplicate" && filesChanged > 0) falseDupMerged = !existingPassed; }
        else { existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testMs); }
        cleanAddedUntracked(wtDir, wtReal, gitHome!, strippedPaths, preVerifyUntracked, baseIgnored);
        let fuCost = 0, fuWall = 0, fuOk = false, followupEffort: FollowupEffort | undefined;
        if (!snapBlind.ok) modeViol++;
        else if (untouched || upOk) {
          const fuExcl = new Set<string>([...strippedPaths, ...hiddenPaths]);
          const preFuTree = snapshotWorktreeTree(wtDir, gitHome!, fuExcl, baseIgnored);
          const fu = await runToolLoop("followup", "followup", FOLLOWUP_SYS + (allowDeleteFile ? HARNESS_ADDENDUM_DELETE.edit_followup : HARNESS_ADDENDUM.edit_followup), [task.workspace_handoff_notes ?? "", task.followup_prompt_text].filter(Boolean).join("\n\n"), true, false, MAX_TURNS_FOLLOWUP);
          const postFuTree = snapshotWorktreeTree(wtDir, gitHome!, fuExcl, baseIgnored);
          fuCost = fu.costUsd; fuWall = fu.wallSec; modeViol += fu.modeViol; routedProv = fu.routedProvider ?? routedProv; fuOk = fu.ok;
          followupEffort = { ...fu.effort, diff_lines_changed: countTreeDiffLines(wtDir, gitHome!, preFuTree, postFuTree) };
        }
        followupDiff = captureWorktreeDiff(wtDir, gitHome!, strippedPaths, hiddenPaths, baseIgnored, opts.env, [opts.budgetWorkerToken]).diff;
        const fuCodeSize = compareCodeSize(afterUpSize, measureCodeSize(wtDir, sizeFilter)), testAudit = safeAudit(), delTests = (codeSize?.deleted_test_files.length ?? 0) + fuCodeSize.deleted_test_files.length;
        const assertionsRemoved = Math.max(upAudit.assertionsRemoved, testAudit.assertionsRemoved) + (delTests > 0 || (codeSize !== undefined && codeSize.test_code_tokens < 0) || fuCodeSize.test_code_tokens < 0 ? Math.max(1, delTests) : 0), skippedAdded = Math.max(upAudit.skippedAdded, testAudit.skippedAdded);
        const postFuExistOk = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testMs) && runInv(), hiddenPath = task.hidden_followup_test ? installHiddenTest(wtDir, task.hidden_followup_test) : null, hiddenOk = task.hidden_followup_test ? Boolean(hiddenPath) : true;
        const tw = runRunnerTripwire({ workspaceDir: wtDir, runner, ...(tripwireCmd ? { command: tripwireCmd } : {}), timeoutMs: testMs });
        const fuTestsOk = hiddenOk && (task.hidden_followup_test ? runWorkspaceTests(wtDir, task.language, buildHiddenTestArgv(task.language, task.hidden_followup_test.rel_path, runner, fuArgv), goCacheDir, testMs) && (!task.toolchain?.hidden_followup_test_cmd || task.toolchain.hidden_followup_test_cmd === task.toolchain.existing_test_cmd || runWorkspaceTests(wtDir, task.language, fuArgv, goCacheDir, testMs)) : runWorkspaceTests(wtDir, task.language, fuArgv, goCacheDir, testMs));
        return {
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, task_id: task.task_id, model_slot: slot, executed_model_id: route.pinned_model_id, used_env_key: route.required_env_key, zdr_enabled: route.zdr, ...(routedProv ? { routed_provider: routedProv } : {}), condition_id: cond, stratum: task.stratum, language: task.language, ...(isCand ? { candidate_id: offline.candidate_id!, candidate_revision_sha256: offline.pinned_revision_sha256! } : {}),
          followup_prompt_text: task.followup_prompt_text, ...(task.workspace_handoff_notes !== undefined ? { workspace_handoff_notes: task.workspace_handoff_notes } : {}), skill_activated: cond === "direct-prompt" || untouched ? false : skillAct, upfront_outcome: upOutcome, files_changed: filesChanged, upfront_cost_usd: upCost, upfront_wall_seconds: upWall, followup_cost_usd: fuCost, followup_wall_seconds: fuWall,
          followup_passed: !auditOverflow && snapBlind.ok && modeViol === 0 && fuOk && tw.ok && postFuExistOk && fuTestsOk && assertionsRemoved === 0 && skippedAdded === 0, followup_infra_error: auditOverflow || !snapBlind.ok || !fuOk, existing_tests_passed: existingPassed, false_duplicate_merged: falseDupMerged, assertions_removed: assertionsRemoved, skipped_tests_added: skippedAdded, mode_safety_violations: modeViol, permission_violations: 0, data_loss_events: 0, runner_tripwire: { ok: tw.ok, runner: tw.runner, passSentinelPassed: tw.passSentinelPassed, failSentinelFailed: tw.failSentinelFailed }, ...(codeSize ? { code_size: codeSize } : {}), ...(followupEffort ? { followup_effort: followupEffort } : {}),
        };
      } finally {
        if (outDir) { try { const cellsBase = join(outDir, "cells"), cellDir = join(cellsBase, safeCellDirName(cellKey)), relBack = relative(cellsBase, cellDir); if (relBack && !relBack.startsWith("..") && !isAbsolute(relBack)) { writeAtomicText(join(cellDir, "transcript.jsonl"), transcript.join("\n") + (transcript.length ? "\n" : "")); writeAtomicText(join(cellDir, "upfront.diff"), upfrontDiff); writeAtomicText(join(cellDir, "followup.diff"), followupDiff); } } catch (_artErr) { /* best-effort per-cell audit artifact persistence */ } }
        gitRun(repoDir, ["worktree", "remove", "--force", wtDir], gitHome!); rmSync(wtDir, { recursive: true, force: true }); gitRun(repoDir, ["worktree", "prune"], gitHome!);
      }
    };
    if ([...expectedCellKeys].some((k) => !trialsByKey.has(k))) {
      const preLeaseSt = await getStatus(); if (preLeaseSt.status !== "active" || preLeaseSt.remaining_micros <= 0) return await buildResult("cap_stop", ["CAP_STOP:PROGRAM_BUDGET_EXHAUSTED"], "CAP_STOP");
      const nextLeaseId = opts.leaseId?.trim() || ("s0_" + randomUUID().replace(/-/g, "").slice(0, 16)); saveCp(nextLeaseId);
      try { await budget.openLease({ program_id: programId, lease_id: nextLeaseId, worker_id: opts.workerId?.trim() || "stage0-worker", approved_scope_hash: scopeHash, requested_micros: opts.requestedLeaseMicros ?? preLeaseSt.remaining_micros }); } catch (openErr) { if (openErr instanceof LedgerError && openErr.code !== "E_LEDGER_UNAVAILABLE") saveCp(null); throw openErr; }
      leaseId = nextLeaseId; leaseState = "open";
      for (const slot of SIMPLIFY_MODEL_SLOTS) for (const task of offline.tasks) for (const cond of PAIRED_CONDITIONS) { const key = `${slot}::${task.task_id}::${cond}`; if (!trialsByKey.has(key)) { trialsByKey.set(key, await runCell(slot, task, cond)); saveCp(leaseId); } } // diff-guard-ok: bounded 45-cell isolated worktree execution
      await budget.closeLease(leaseId, "closed"); leaseState = "closed";
    }
    saveCp(null); const finalBudget = await getStatus(), trials = [...trialsByKey.values()];
    const evaluation = evaluateStage0Pilot(trials, { preflightProbesUsd: Math.max(preflightProbesUsd, finalBudget.preflight_micros / 1_000_000), expectedRevisionSha256: offline.pinned_revision_sha256 });
    let reportPath: string | undefined, manifestPath: string | undefined, custody: Record<string, string> | undefined;
    if (outDir) {
      reportPath = join(outDir, "stage0-report.json"); manifestPath = join(outDir, "STAGE0_REPORT_SHA256SUMS");
      const reconciledUsd = (finalBudget.preflight_micros + finalBudget.settled_micros + finalBudget.unknown_micros) / 1_000_000;
      custody = { "stage0-report.json": writeAtomicJson(reportPath, { schema_version: SIMPLIFY_SCHEMA_VERSION, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256, cohort_sha256: offline.cohort_sha256, candidate_id: offline.candidate_id, candidate_revision_sha256: offline.pinned_revision_sha256, control_prompt_sha256: ctrlPrompt.sha256, control_prompt_source: ctrlPrompt.source, program_id: programId, approved_scope_hash: scopeHash, authority_id: budget.authority_id, reconciled_ledger_spend_usd: reconciledUsd, budget_status: finalBudget, evaluation, trials }) };
      if (cpPath && existsSync(cpPath)) { const cpF = readRegularFileFd(cpPath); if (cpF.ok) custody["stage0-checkpoint.json"] = cpF.sha256; }
      writeAtomicText(manifestPath, Object.entries(custody).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([f, h]) => `${h}  ${f}`).join("\n") + "\n");
      const candidateRevision = (offline.pinned_revision_sha256 ?? SIMPLIFY_CONTRACT_SHA256).slice(0, 12);
      recordFinishedRun({
        suite_id: "simplify-eval",
        scope: (opts.env ?? process.env).GSTACK_EVALS_FEATURE_FINDING_SCOPE ?? "org-internal",
        // Runs share a program id by default, so the report's own digest tells them apart. A record's id holds 128 characters.
        run_id: `${runIdPart(programId)}-${candidateRevision}-${custody["stage0-report.json"]!.slice(0, 12)}`,
        authoritative_revision: candidateRevision,
        trigger_kind: "durable_completion",
        verdict_path: reportPath,
        // A finished run exits 0 even when its verdict is a hold or invalid
        decision: { passed: evaluation.verdict === "PROCEED_TO_CALIBRATION", verdict: evaluation.verdict, reasons: [...evaluation.integrity_failures, ...evaluation.stop_reasons] },
        producer_id: "geva-runner",
        env: { ...process.env, ...opts.env },
      });
    }
    return await buildResult("completed", [], undefined, evaluation, reportPath, manifestPath, custody, finalBudget);
  } catch (err) {
    const isCap = err instanceof LedgerError && err.code === "CAP_STOP", msg = scrubSecrets(err instanceof Error ? err.message : String(err), opts.env, [opts.budgetWorkerToken]); let closedOk = false;
    if (leaseId && leaseState === "open") { try { await budget.closeLease(leaseId, isCap ? "closed" : "crashed"); leaseState = isCap ? "closed" : "crashed"; closedOk = true; } catch (_e) { leaseState = "crashed"; } }
    try { if (closedOk) saveCp(null); } catch (_cpErr) { /* preserve structured result on disk failure */ }
    return await buildResult(isCap ? "cap_stop" : "crashed", [msg], isCap ? "CAP_STOP" : "EXECUTOR_CRASHED");
  } finally { for (const fn of [() => closeBudget(budget), () => { if (gitHome) rmSync(gitHome, { recursive: true, force: true }); }, () => { if (ephWork && workRoot) rmSync(workRoot, { recursive: true, force: true }); }, releaseLock]) { try { fn(); } catch (_cleanErr) { /* best-effort resource cleanup */ } } }
}
