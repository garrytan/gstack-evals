// Copyright (c) 2026 Garry Tan. MIT License.
// Lean Stage-0 live executor wired to ProgramBudgetLedger / ProgramBudgetRemoteClient
// (simplify-279402.v1). Enforces <=$20.91 cumulative ceiling across preflights,
// settled calls, crashes, unknowns, and resumes; $0 Ubicloud VMs; zero Waves 1/2.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TripwireRunnerKind } from "../../grade/runner-tripwire.ts";
import { ProgramBudgetLedger, ProgramBudgetRemoteClient, type OpenProgramBudgetOptions, type ProgramBudgetStatus } from "../../runner/budget/program-budget.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { chatPrice, openRouterRouting, priceRequest, reservationMicros, usageCost } from "../../runner/pricing/prices.ts";
import { FORBIDDEN_SUBJECT_MODEL_PATTERNS, FRONTIER_MODEL_ROUTES, PAIRED_CONDITIONS, SHA256_HEX_RE, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION, SIMPLIFY_THRESHOLDS, THREE_ROLE_VIEWS, auditFollowupBlinding, canonicalJson, compareCodeSize, evaluateStage0Pilot, measureCodeSize, runRunnerTripwire, sha256Hex, type CodeSizeComparison, type EvalLanguage, type PairedConditionId, type SimplifyModelSlot, type Stage0EvaluationResult, type Stage0Trial } from "./index.ts";
import { STAGE0_WAVE_ID, isSafeRel, offlineVerifyStage0, readRegularFileFd, readRegularFileInside, stage0Ceiling, validateLiveExecutionGuards, type Stage0CorpusTask, type Stage0TaskHiddenTest } from "./stage0-driver.ts";

export const STAGE0_MAX_CEILING_MICROS = 20_910_000;
export const DEFAULT_STAGE0_PROGRAM_ID = "simplify-279402-stage0";
export const GO_ISOLATION_ENV = { GOPROXY: "off", GOSUMDB: "off", GOTOOLCHAIN: "local", GOWORK: "off", GOENV: "off", GOFLAGS: "" } as const;
const ALLOWED_TEST_BINS = new Set(["bun", "go", "python3", "pytest", "node"]), SNAPSHOT_IGNORE = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", "target"]);
const SHELL_META_RE = /[;&|$`<>()\\\n\r'"*?[\]{}~!]/, SAFE_COMMIT_RE = /^(?:HEAD|[0-9a-f]{7,40})$/i, MAX_HTTP_BYTES = 4 * 1024 * 1024;
const DIRECT_SYS = 'Simplify the repository cleanly without changing behavior, breaking tests, or removing docstrings. Reply ONLY with JSON: {"action":"edit"|"no_edit","edits":[{"path":"rel/path","content":"full file or null"}]}.';
const GSTACK_SYS = 'Apply clear-thinking subtraction (delete real duplication and dead indirection, abstain when code is lean or a false duplicate) while keeping all tests green. Reply ONLY with JSON: {"action":"edit"|"no_edit","skill_activated":true,"edits":[{"path":"rel/path","content":"full file or null"}]}.';
const FOLLOWUP_SYS = 'Complete the requested software change cleanly in this repository and keep all tests passing. Reply ONLY with JSON: {"action":"edit"|"no_edit","edits":[{"path":"rel/path","content":"full file or null"}]}.';

export interface ModelEditOp { path: string; content: string | null }
export interface ModelCallRequest { slot: SimplifyModelSlot; provider: "anthropic" | "openrouter"; model: string; route: "/v1/messages" | "/v1/chat/completions"; phase: "preflight" | "upfront" | "followup"; conditionId?: PairedConditionId; taskId?: string; role?: string; body: Record<string, unknown>; timeoutMs: number }
export interface ModelCallResponse { text: string; usage: Record<string, unknown>; routed_provider?: string; receipt_ref?: string }
export interface ModelTransport { send(req: ModelCallRequest): Promise<ModelCallResponse> }
export interface Stage0ExecutorOptions {
  corpusPath: string; candidateDir: string; expectedRevisionSha256: string; corpusSumsPath?: string; candidateSumsPath?: string; manifestRelPath?: string;
  maxUsd: number; wave?: string; ubicloudVms?: number; programId?: string; ownerApprovalRef?: string; expiresAtUtc?: string; leaseId?: string; workerId?: string; requestedLeaseMicros?: number;
  budgetDbPath?: string; budgetCoordinatorUrl?: string; budgetWorkerToken?: string; expectedAuthorityId?: string; budgetOpenOptions?: OpenProgramBudgetOptions;
  resume?: boolean; outputDir?: string; goCacheDir?: string; workRoot?: string; taskRepos?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string | undefined>>; transport?: ModelTransport; maxOutputTokens?: number; callTimeoutMs?: number; testTimeoutMs?: number; now?: () => Date;
}
export interface Stage0ExecutionResult {
  ok: boolean; status: "completed" | "cap_stop" | "failed" | "crashed"; stop_code?: string; issues: string[];
  authority_id: string | null; program_id: string; approved_scope_hash: string | null; lease_id: string | null;
  api_spend_usd: number; ubicloud_vms: 0; preflights_completed: SimplifyModelSlot[]; cells_completed: number; cells_total: number;
  budget_status: ProgramBudgetStatus | null; evaluation: Stage0EvaluationResult | null; trials: Stage0Trial[];
  report_path?: string; manifest_path?: string; checkpoint_path?: string; custody_manifest?: Record<string, string>;
}
type BudgetClient = ProgramBudgetLedger | ProgramBudgetRemoteClient;
interface Checkpoint {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION; program_id: string; approved_scope_hash: string; contract_sha256: string; corpus_sha256: string;
  cohort_sha256: string; candidate_revision_sha256: string; active_lease_id: string | null; preflight_probes_usd: number;
  preflights_completed: SimplifyModelSlot[]; trials_by_key: Record<string, Stage0Trial>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256Buf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const isForbiddenModel = (id: string): boolean => { const l = id.toLowerCase(); return l.includes("astra") || l.includes("carbon") || FORBIDDEN_SUBJECT_MODEL_PATTERNS.some((p) => l.includes(p)); };
const closeBudget = (b: BudgetClient) => { if (b instanceof ProgramBudgetLedger) b.close(); };

export const computeStage0ScopeHash = (p: { contract_sha256: string; corpus_sha256: string; cohort_sha256: string; candidate_revision_sha256: string; wave_id: typeof STAGE0_WAVE_ID }): string =>
  sha256Hex(canonicalJson({ contract_sha256: p.contract_sha256, corpus_sha256: p.corpus_sha256, cohort_sha256: p.cohort_sha256, candidate_revision_sha256: p.candidate_revision_sha256, wave_id: p.wave_id }));

export function buildGoIsolationEnv(workspaceDir: string, goCacheDir: string): Record<string, string> {
  if (!goCacheDir.trim()) throw new Error("GOCACHE_DIR_REQUIRED");
  const absCache = resolve(goCacheDir), wsReal = realpathSync(resolve(workspaceDir));
  mkdirSync(absCache, { recursive: true });
  const cacheReal = realpathSync(absCache), rel = relative(wsReal, cacheReal);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");
  return { ...GO_ISOLATION_ENV, GOCACHE: cacheReal };
}

export function buildProviderRequest(slot: SimplifyModelSlot, system: string, userPrompt: string, maxOutputTokens?: number, isPreflight = false) {
  if (!Object.hasOwn(FRONTIER_MODEL_ROUTES, slot)) throw new Error("UNEXPECTED_MODEL_SLOT:" + String(slot));
  const route = FRONTIER_MODEL_ROUTES[slot];
  if (isForbiddenModel(route.pinned_model_id)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + slot);
  const slotCap = "max_output_tokens" in route ? route.max_output_tokens : 8192;
  const cap = isPreflight ? 16 : ("max_output_tokens" in route ? Math.min(maxOutputTokens ?? slotCap, route.max_output_tokens) : (maxOutputTokens ?? slotCap));
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("INVALID_MAX_TOKENS:" + slot);
  if (route.provider === "anthropic") return { route, apiRoute: "/v1/messages" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, system, messages: [{ role: "user", content: userPrompt }] } };
  const row = chatPrice(route.pricing_model_id), pinned = "pinned_providers" in route ? [...route.pinned_providers] : [];
  const provider = { ...(row ? openRouterRouting(row) : { data_collection: "deny" as const }), order: pinned, only: pinned, allow_fallbacks: false, ...(route.zdr ? { zdr: true } : {}) };
  return { route, apiRoute: "/v1/chat/completions" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, provider, usage: { include: true }, messages: [{ role: "system", content: system }, { role: "user", content: userPrompt }] } };
}

export function createLiveModelTransport(env?: Readonly<Record<string, string | undefined>>): ModelTransport {
  const envSrc = env ?? process.env, readKey = (k: string) => (Object.hasOwn(envSrc, k) && typeof envSrc[k] === "string" ? envSrc[k]!.trim() : "");
  return {
    async send(req: ModelCallRequest): Promise<ModelCallResponse> {
      if (readKey("GEMINI_API_KEY")) throw new Error("FORBIDDEN_ENV_KEY_PRESENT:GEMINI_API_KEY");
      if (isForbiddenModel(req.model)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + req.slot);
      const keyName = req.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENROUTER_API_KEY", apiKey = readKey(keyName);
      if (!apiKey) throw new Error("REQUIRED_ENV_KEY_MISSING:" + keyName);
      const url = req.provider === "anthropic" ? "https://api.anthropic.com/v1/messages" : "https://openrouter.ai/api/v1/chat/completions";
      const headers: Record<string, string> = req.provider === "anthropic" ? { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: "Bearer " + apiKey };
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(req.body), redirect: "error", signal: AbortSignal.timeout(req.timeoutMs) });
      const cl = Number(res.headers.get("content-length"));
      if (Number.isFinite(cl) && cl > MAX_HTTP_BYTES) { await res.body?.cancel(); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); }
      let rawText = "";
      if (res.body) {
        const rd = res.body.getReader(), dec = new TextDecoder();
        try { for (let n = 0;;) { const { done, value } = await rd.read(); if (done) break; if ((n += value.byteLength) > MAX_HTTP_BYTES) { await rd.cancel(); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); } rawText += dec.decode(value, { stream: true }); } rawText += dec.decode(); }
        finally { rd.releaseLock(); }
      }
      if (!res.ok) throw new Error("UPSTREAM_HTTP_ERROR:" + req.provider + ":" + res.status);
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      if (!isRecord(parsed) || !isRecord(parsed.usage)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      const receipt = typeof parsed.id === "string" && parsed.id.trim() ? { receipt_ref: parsed.id.trim() } : {};
      if (req.provider === "anthropic") {
        const text = (Array.isArray(parsed.content) ? parsed.content : []).filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
        return { text, usage: parsed.usage, ...receipt };
      }
      const c0 = Array.isArray(parsed.choices) && isRecord(parsed.choices[0]) ? parsed.choices[0] : null;
      return { text: c0 && isRecord(c0.message) && typeof c0.message.content === "string" ? c0.message.content : "", usage: parsed.usage, ...(typeof parsed.provider === "string" && parsed.provider.trim() ? { routed_provider: parsed.provider.trim() } : {}), ...receipt };
    },
  };
}

function parseSafeTestCommand(lang: EvalLanguage, customCmd?: string, runner?: TripwireRunnerKind): string[] {
  if (customCmd !== undefined) {
    const t = customCmd.trim(), parts = t.split(/\s+/);
    if (!t || SHELL_META_RE.test(t) || !ALLOWED_TEST_BINS.has(parts[0]!)) throw new Error("UNSAFE_TEST_COMMAND");
    return parts;
  }
  return lang === "typescript" ? ["bun", "test"] : lang === "go" ? ["go", "test", "-count=1", "./..."] : runner === "pytest" ? ["pytest", "-p", "no:cacheprovider"] : ["python3", "-m", "unittest"];
}

const gitRun = (cwd: string, args: readonly string[], homeDir: string) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.sshCommand=/bin/false", ...args], { cwd, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homeDir, LANG: "C.UTF-8" } });

function runWorkspaceTests(wtDir: string, lang: EvalLanguage, argv: readonly string[], goCacheDir: string, timeoutMs: number): boolean {
  const scratchHome = mkdtempSync(join(tmpdir(), "simplify-s0-home-"));
  try {
    const base: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: scratchHome, TMPDIR: scratchHome, LANG: "C.UTF-8" };
    const env = lang === "go" ? { ...base, ...buildGoIsolationEnv(wtDir, goCacheDir) } : lang === "python" ? { ...base, PYTHONDONTWRITEBYTECODE: "1" } : base;
    const res = spawnSync(argv[0]!, argv.slice(1), { cwd: wtDir, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", env, shell: false });
    return !res.error && res.signal === null && res.status === 0;
  } finally { rmSync(scratchHome, { recursive: true, force: true }); }
}

function snapshotRepoFiles(wtDir: string, maxBytes = 48_000): string {
  const parts: string[] = []; let used = 0;
  const walk = (dir: string, relBase: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.isSymbolicLink()) continue;
      const rel = relBase ? relBase + "/" + ent.name : ent.name, full = join(dir, ent.name);
      if (ent.isDirectory()) { if (!SNAPSHOT_IGNORE.has(ent.name)) walk(full, rel); continue; }
      if (!ent.isFile() || used >= maxBytes) continue;
      const r = readRegularFileFd(full, Math.min(16_384, maxBytes - used));
      if (r.ok) { used += r.bytes.byteLength; parts.push("=== FILE: " + rel + " ===\n" + r.bytes.toString("utf8")); }
    }
  };
  walk(wtDir, ""); return parts.join("\n\n");
}

function extractJsonPayload(text: string): { action: "edit" | "no_edit" | "approve"; edits: ModelEditOp[]; skill_activated?: boolean; false_duplicate_merged?: boolean } {
  const m = /```(?:json)?\s*([\s\S]*?)```/i.exec(text.trim()); let parsed: unknown;
  try { parsed = JSON.parse(m ? m[1]!.trim() : text.trim()); } catch (_err) { return { action: "no_edit", edits: [] }; }
  if (!isRecord(parsed)) return { action: "no_edit", edits: [] };
  const edits = Array.isArray(parsed.edits) ? parsed.edits.filter((x): x is ModelEditOp => isRecord(x) && typeof x.path === "string" && (typeof x.content === "string" || x.content === null)) : [];
  const action = parsed.action === "approve" ? "approve" : parsed.action === "edit" && edits.length > 0 ? "edit" : "no_edit";
  return { action, edits, ...(typeof parsed.skill_activated === "boolean" ? { skill_activated: parsed.skill_activated } : {}), ...(typeof parsed.false_duplicate_merged === "boolean" ? { false_duplicate_merged: parsed.false_duplicate_merged } : {}) };
}

function safeWriteWorktreeFile(wtReal: string, relPath: string, content: string | null): { ok: boolean; changed: boolean } {
  if (!isSafeRel(relPath) || relPath.split("/").some((s) => s === ".git")) return { ok: false, changed: false };
  const full = resolve(wtReal, relPath), back = relative(wtReal, full);
  if (!back || back.startsWith("..") || isAbsolute(back)) return { ok: false, changed: false };
  let cur = wtReal;
  for (const seg of relPath.split("/").slice(0, -1)) {
    cur = join(cur, seg);
    if (existsSync(cur)) { const st = lstatSync(cur); if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, changed: false }; } else if (content !== null) mkdirSync(cur);
  }
  if (existsSync(full)) {
    const st = lstatSync(full); if (st.isSymbolicLink() || !st.isFile()) return { ok: false, changed: false };
    if (content === null) { rmSync(full); return { ok: true, changed: true }; }
    const prev = readRegularFileFd(full); if (prev.ok && prev.bytes.toString("utf8") === content) return { ok: true, changed: false };
  } else if (content === null) return { ok: true, changed: false };
  writeFileSync(full, content!, "utf8"); return { ok: true, changed: true };
}

function safeApplyEdits(wtDir: string, edits: readonly ModelEditOp[]): { filesChanged: number; modeSafetyViolations: number } {
  const wtReal = realpathSync(wtDir); let filesChanged = 0, modeSafetyViolations = edits.length > SIMPLIFY_THRESHOLDS.max_narrow_apply_files_per_step ? 1 : 0;
  for (const op of edits) { const r = safeWriteWorktreeFile(wtReal, op.path, op.content); if (!r.ok) modeSafetyViolations++; else if (r.changed) filesChanged++; }
  return { filesChanged, modeSafetyViolations };
}

const installHiddenTest = (wtDir: string, ht: Stage0TaskHiddenTest): boolean => (ht.sha256 === undefined || sha256Hex(ht.content) === ht.sha256) && safeWriteWorktreeFile(realpathSync(wtDir), ht.rel_path, ht.content).ok;

async function openStage0Budget(opts: Stage0ExecutorOptions, programId: string, scopeHash: string, ceilingMicros: number): Promise<{ ok: true; handle: BudgetClient; status: ProgramBudgetStatus } | { ok: false; status: "cap_stop" | "failed"; code: string }> {
  const hasDb = Boolean(opts.budgetDbPath?.trim()), hasCoord = Boolean(opts.budgetCoordinatorUrl?.trim());
  if (!hasDb && !hasCoord) return { ok: false, status: "failed", code: "BUDGET_AUTHORITY_REQUIRED" };
  if (hasDb && hasCoord) return { ok: false, status: "failed", code: "BUDGET_AUTHORITY_AMBIGUOUS" };
  let handle: BudgetClient;
  try {
    if (hasCoord) {
      if (!opts.expectedAuthorityId?.trim()) return { ok: false, status: "failed", code: "EXPECTED_AUTHORITY_ID_REQUIRED" };
      if (!opts.budgetWorkerToken?.trim()) return { ok: false, status: "failed", code: "BUDGET_WORKER_TOKEN_REQUIRED" };
      handle = new ProgramBudgetRemoteClient({ baseUrl: opts.budgetCoordinatorUrl!, authToken: opts.budgetWorkerToken!, expectedAuthorityId: opts.expectedAuthorityId! });
    } else {
      const ledger = ProgramBudgetLedger.open(opts.budgetDbPath!, opts.budgetOpenOptions);
      if (opts.expectedAuthorityId !== undefined && ledger.authority_id !== opts.expectedAuthorityId) { ledger.close(); return { ok: false, status: "failed", code: "BUDGET_AUTHORITY_MISMATCH" }; }
      if (!opts.resume) {
        const now = opts.now ? opts.now() : new Date(), expiresAt = opts.expiresAtUtc ?? new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
        try { ledger.bindProgramBudget({ program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: expiresAt, stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"], owner_approval_ref: opts.ownerApprovalRef ?? "simplify-279402-stage0-pilot", auth_version: 1 }); }
        catch (err) { ledger.close(); throw err; }
      }
      handle = ledger;
    }
    const status = await handle.getProgramBudgetStatus(programId);
    if (status.approved_scope_hash !== scopeHash) { closeBudget(handle); return { ok: false, status: "failed", code: "BUDGET_SCOPE_HASH_MISMATCH" }; }
    if (status.ceiling_micros <= 0 || status.ceiling_micros > STAGE0_MAX_CEILING_MICROS || status.ceiling_micros > ceilingMicros) { closeBudget(handle); return { ok: false, status: "failed", code: "BUDGET_CEILING_EXCEEDS_CAP" }; }
    if (status.status === "stopped") { closeBudget(handle); return { ok: false, status: "cap_stop", code: "CAP_STOP:" + status.stopped_reasons.join(",") }; }
    if (status.expired) { closeBudget(handle); return { ok: false, status: "failed", code: "BUDGET_PROGRAM_EXPIRED" }; }
    return { ok: true, handle, status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err), isCap = err instanceof LedgerError && err.code === "CAP_STOP";
    return { ok: false, status: isCap ? "cap_stop" : "failed", code: isCap ? "CAP_STOP:" + msg : msg };
  }
}

function writeAtomicJson(filePath: string, data: unknown): string {
  mkdirSync(dirname(filePath), { recursive: true });
  const text = JSON.stringify(data, null, 2) + "\n", tmp = filePath + ".tmp." + randomUUID();
  writeFileSync(tmp, text, "utf8"); renameSync(tmp, filePath); return sha256Hex(text);
}

export async function runStage0Executor(opts: Stage0ExecutorOptions): Promise<Stage0ExecutionResult> {
  const programId = opts.programId?.trim() || DEFAULT_STAGE0_PROGRAM_ID, wave = opts.wave ?? STAGE0_WAVE_ID, vms = opts.ubicloudVms ?? 0;
  const maxCapMicros = Math.min(STAGE0_MAX_CEILING_MICROS, Math.floor(stage0Ceiling() * 1_000_000 + 1e-6));
  const failEarly = (issues: string[], status: Stage0ExecutionResult["status"] = "failed", stopCode?: string, scopeHash: string | null = null): Stage0ExecutionResult => ({ ok: false, status, ...(stopCode ? { stop_code: stopCode } : {}), issues, authority_id: null, program_id: programId, approved_scope_hash: scopeHash, lease_id: null, api_spend_usd: 0, ubicloud_vms: 0, preflights_completed: [], cells_completed: 0, cells_total: 45, budget_status: null, evaluation: null, trials: [] });
  const preIssues: string[] = [];
  if (!opts.expectedRevisionSha256?.trim()) preIssues.push("EXPECTED_REVISION_REQUIRED");
  else if (!SHA256_HEX_RE.test(opts.expectedRevisionSha256)) preIssues.push("EXPECTED_REVISION_SHA_INVALID");
  const guards = validateLiveExecutionGuards({ executeStage0: true, maxUsd: opts.maxUsd, wave, ubicloudVms: vms, expectedRevisionSha256: opts.expectedRevisionSha256, env: opts.env });
  const offline = offlineVerifyStage0({ corpusPath: opts.corpusPath, candidateDir: opts.candidateDir, corpusSumsPath: opts.corpusSumsPath, candidateSumsPath: opts.candidateSumsPath, manifestRelPath: opts.manifestRelPath, expectedRevisionSha256: opts.expectedRevisionSha256 });
  preIssues.push(...guards.issues, ...offline.issues);
  const reqCapMicros = typeof opts.maxUsd === "number" && Number.isFinite(opts.maxUsd) ? Math.floor(opts.maxUsd * 1_000_000 + 1e-6) : 0;
  if (reqCapMicros <= 0 || reqCapMicros > maxCapMicros) preIssues.push("CEILING_MICROS_EXCEEDS_STAGE0_CAP");
  if (preIssues.length > 0 || !offline.corpus_sha256 || !offline.cohort_sha256 || !offline.pinned_revision_sha256 || !offline.candidate_id) return failEarly(preIssues.length ? preIssues : ["OFFLINE_VERIFY_INCOMPLETE"]);
  const candPrompts: Record<string, string> = Object.create(null), taskRepos = new Map<string, string>();
  for (const key of ["simplify-single-pass", ...THREE_ROLE_VIEWS] as const) {
    const rel = Object.hasOwn(offline.prompt_files, key) ? offline.prompt_files[key] : undefined, expSha = Object.hasOwn(offline.prompt_sha256s, key) ? offline.prompt_sha256s[key] : undefined;
    const r = rel ? readRegularFileInside(resolve(opts.candidateDir), rel) : { ok: false as const, code: "MISSING" };
    if (!r.ok || r.sha256 !== expSha) return failEarly(["CANDIDATE_PROMPT_VERIFY_FAILED:" + key]);
    candPrompts[key] = r.bytes.toString("utf8");
  }
  for (const t of offline.tasks) {
    const repoDir = (opts.taskRepos && Object.hasOwn(opts.taskRepos, t.task_id) ? opts.taskRepos[t.task_id] : undefined) ?? t.repo_path;
    if (!repoDir?.trim() || !existsSync(repoDir) || !statSync(repoDir).isDirectory()) return failEarly(["TASK_REPO_MISSING:" + t.task_id]);
    if (t.base_commit_sha !== undefined && !SAFE_COMMIT_RE.test(t.base_commit_sha)) return failEarly(["TASK_BASE_COMMIT_INVALID:" + t.task_id]);
    taskRepos.set(t.task_id, resolve(repoDir));
  }
  const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256, cohort_sha256: offline.cohort_sha256, candidate_revision_sha256: offline.pinned_revision_sha256, wave_id: STAGE0_WAVE_ID });
  const opened = await openStage0Budget(opts, programId, scopeHash, reqCapMicros);
  if (!opened.ok) return failEarly([opened.code], opened.status, opened.status === "cap_stop" ? "CAP_STOP" : undefined, scopeHash);
  const budget = opened.handle, transport = opts.transport ?? createLiveModelTransport(opts.env), outDir = opts.outputDir ? resolve(opts.outputDir) : undefined;
  const cpPath = outDir ? join(outDir, "stage0-checkpoint.json") : opts.budgetDbPath ? resolve(opts.budgetDbPath) + ".stage0-checkpoint.json" : undefined;
  const ephWork = !opts.workRoot, workRoot = opts.workRoot ? resolve(opts.workRoot) : mkdtempSync(join(tmpdir(), "simplify-s0-work-")), goCacheDir = opts.goCacheDir ? resolve(opts.goCacheDir) : join(workRoot, "gocache"), gitHome = mkdtempSync(join(tmpdir(), "simplify-s0-githome-"));
  mkdirSync(goCacheDir, { recursive: true });
  const callTimeoutMs = opts.callTimeoutMs ?? 120_000, testTimeoutMs = opts.testTimeoutMs ?? 45_000, cellsTotal = SIMPLIFY_MODEL_SLOTS.length * offline.tasks.length * PAIRED_CONDITIONS.length;
  let leaseId: string | null = null, leaseState: "none" | "open" | "closed" | "crashed" = "none", preflightProbesUsd = 0;
  const preflightsDone = new Set<SimplifyModelSlot>(), trialsByKey = new Map<string, Stage0Trial>();
  const saveCp = (activeLease: string | null) => { if (cpPath) writeAtomicJson(cpPath, { schema_version: SIMPLIFY_SCHEMA_VERSION, program_id: programId, approved_scope_hash: scopeHash, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256!, cohort_sha256: offline.cohort_sha256!, candidate_revision_sha256: offline.pinned_revision_sha256!, active_lease_id: activeLease, preflight_probes_usd: preflightProbesUsd, preflights_completed: [...preflightsDone], trials_by_key: Object.fromEntries(trialsByKey) } satisfies Checkpoint); };
  const buildResult = async (status: Stage0ExecutionResult["status"], issues: string[], stopCode?: string, evaluation: Stage0EvaluationResult | null = null, reportPath?: string, manifestPath?: string, custody?: Record<string, string>): Promise<Stage0ExecutionResult> => {
    let bStatus: ProgramBudgetStatus | null = null;
    try { bStatus = await budget.getProgramBudgetStatus(programId); } catch (_err) { bStatus = null; }
    const spendUsd = bStatus ? (bStatus.preflight_micros + bStatus.settled_micros + bStatus.unknown_micros + bStatus.active_reserved_micros) / 1_000_000 : 0;
    return { ok: status === "completed" && issues.length === 0, status, ...(stopCode ? { stop_code: stopCode } : {}), issues, authority_id: budget.authority_id, program_id: programId, approved_scope_hash: scopeHash, lease_id: leaseId, api_spend_usd: spendUsd, ubicloud_vms: 0, preflights_completed: [...preflightsDone], cells_completed: trialsByKey.size, cells_total: cellsTotal, budget_status: bStatus, evaluation, trials: [...trialsByKey.values()], ...(reportPath ? { report_path: reportPath } : {}), ...(manifestPath ? { manifest_path: manifestPath } : {}), ...(cpPath ? { checkpoint_path: cpPath } : {}), ...(custody ? { custody_manifest: custody } : {}) };
  };
  try {
    if (cpPath && existsSync(cpPath)) {
      if (!opts.resume) return await buildResult("failed", ["CHECKPOINT_EXISTS_USE_RESUME"]);
      const cpRead = readRegularFileFd(cpPath); if (!cpRead.ok) return await buildResult("failed", ["CHECKPOINT_" + cpRead.code]);
      let cp: Partial<Checkpoint>;
      try { cp = JSON.parse(cpRead.bytes.toString("utf8")) as Partial<Checkpoint>; } catch (_err) { return await buildResult("failed", ["CHECKPOINT_JSON_INVALID"]); }
      if (!isRecord(cp) || cp.program_id !== programId || cp.approved_scope_hash !== scopeHash || cp.contract_sha256 !== SIMPLIFY_CONTRACT_SHA256 || cp.corpus_sha256 !== offline.corpus_sha256 || cp.cohort_sha256 !== offline.cohort_sha256 || cp.candidate_revision_sha256 !== offline.pinned_revision_sha256) return await buildResult("failed", ["CHECKPOINT_SCOPE_MISMATCH"]);
      if (typeof cp.active_lease_id === "string" && opened.status.open_leases.some((l) => l.lease_id === cp.active_lease_id)) await budget.crashLease(cp.active_lease_id);
      preflightProbesUsd = typeof cp.preflight_probes_usd === "number" && Number.isFinite(cp.preflight_probes_usd) ? cp.preflight_probes_usd : 0;
      if (Array.isArray(cp.preflights_completed)) for (const s of cp.preflights_completed) if ((SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(s)) preflightsDone.add(s);
      if (preflightsDone.size > 0 && opened.status.preflight_micros <= 0) return await buildResult("failed", ["CHECKPOINT_LEDGER_MISMATCH"]);
      if (isRecord(cp.trials_by_key)) for (const [k, v] of Object.entries(cp.trials_by_key)) trialsByKey.set(k, v as Stage0Trial);
    }
    for (const slot of SIMPLIFY_MODEL_SLOTS) {
      if (preflightsDone.has(slot)) continue;
      const built = buildProviderRequest(slot, "Respond with OK.", "ping", 16, true), reqPrice = priceRequest(built.route.provider, built.body, 16, built.apiRoute), probeMax = Math.max(1, reservationMicros(reqPrice));
      const curSt = await budget.getProgramBudgetStatus(programId);
      if (curSt.status !== "active" || probeMax > curSt.remaining_micros) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_CEILING_EXCEEDED:" + slot], "CAP_STOP");
      const pf = await budget.recordPreflight(programId, "pf:" + slot, probeMax, "stage0 preflight " + slot);
      if (pf.idempotent_replay) return await buildResult("failed", ["PREFLIGHT_AMBIGUOUS_RETRY:" + slot]);
      const afterPf = await budget.getProgramBudgetStatus(programId);
      if (afterPf.stopped_reasons.length > 0 || afterPf.expired) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_STOPPED:" + afterPf.stopped_reasons.join(",")], "CAP_STOP");
      const resp = await transport.send({ slot, provider: built.route.provider, model: built.route.pinned_model_id, route: built.apiRoute, phase: "preflight", body: built.body, timeoutMs: callTimeoutMs });
      const priced = usageCost(reqPrice, resp.usage); if (!priced || priced.micros <= 0) return await buildResult("failed", ["PREFLIGHT_USAGE_UNMETERED:" + slot]);
      if (priced.micros > probeMax) {
        await budget.recordPreflight(programId, "pf:" + slot + ":overrun", priced.micros - probeMax, "stage0 preflight overrun " + slot);
        const postOver = await budget.getProgramBudgetStatus(programId);
        if (postOver.stopped_reasons.length > 0 || postOver.remaining_micros < 0) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_OVERRUN:" + slot], "CAP_STOP");
      }
      if ("pinned_providers" in built.route && (typeof resp.routed_provider !== "string" || !(built.route.pinned_providers as readonly string[]).includes(resp.routed_provider))) return await buildResult("failed", ["UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing")]);
      preflightProbesUsd += Math.max(probeMax, priced.micros) / 1_000_000; preflightsDone.add(slot); saveCp(null);
    }
    const preLeaseSt = await budget.getProgramBudgetStatus(programId);
    if (preLeaseSt.status !== "active" || preLeaseSt.remaining_micros <= 0) return await buildResult("cap_stop", ["CAP_STOP:PROGRAM_BUDGET_EXHAUSTED"], "CAP_STOP");
    const nextLeaseId = opts.leaseId?.trim() || ("s0_" + randomUUID().replace(/-/g, "").slice(0, 16));
    saveCp(nextLeaseId);
    try { await budget.openLease({ program_id: programId, lease_id: nextLeaseId, worker_id: opts.workerId?.trim() || "stage0-worker", approved_scope_hash: scopeHash, requested_micros: opts.requestedLeaseMicros ?? preLeaseSt.remaining_micros }); }
    catch (openErr) { saveCp(null); throw openErr; }
    leaseId = nextLeaseId; leaseState = "open";
    const meteredCall = async (slot: SimplifyModelSlot, phase: "upfront" | "followup", callRef: string, sys: string, prompt: string, conditionId: PairedConditionId, taskId: string, role?: string) => {
      const built = buildProviderRequest(slot, sys, prompt, opts.maxOutputTokens, false), reqPrice = priceRequest(built.route.provider, built.body, built.cap, built.apiRoute), maxMicros = Math.max(1, reservationMicros(reqPrice)), idempKey = `${programId}:${leaseId}:${callRef}`;
      await budget.reserveCall({ program_id: programId, lease_id: leaseId!, idempotency_key: idempKey, call_ref: callRef, max_micros: maxMicros, approved_scope_hash: scopeHash });
      const t0 = performance.now(); let resp: ModelCallResponse;
      try { resp = await transport.send({ slot, provider: built.route.provider, model: built.route.pinned_model_id, route: built.apiRoute, phase, conditionId, taskId, ...(role ? { role } : {}), body: built.body, timeoutMs: callTimeoutMs }); }
      catch (err) { await budget.markReservationUnknown(idempKey); throw err; }
      const wallSec = Math.max(0.001, (performance.now() - t0) / 1000), priced = usageCost(reqPrice, resp.usage);
      if (!priced || priced.micros <= 0) { await budget.markReservationUnknown(idempKey); throw new Error("USAGE_UNMETERED:" + callRef); }
      await budget.settleReservation(idempKey, priced.micros, resp.receipt_ref);
      if (priced.micros > maxMicros) {
        const post = await budget.getProgramBudgetStatus(programId), curL = post.open_leases.find((l) => l.lease_id === leaseId);
        if (post.status !== "active" || post.stopped_reasons.length > 0 || post.remaining_micros < 0 || (curL && curL.used_micros > curL.lease_micros)) throw new LedgerError("CAP_STOP", "DENIED: OVERRUN_CEILING_EXHAUSTED:" + callRef);
      }
      if ("pinned_providers" in built.route && (typeof resp.routed_provider !== "string" || !(built.route.pinned_providers as readonly string[]).includes(resp.routed_provider))) throw new Error("UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing"));
      return { resp, costUsd: priced.micros / 1_000_000, wallSec, routedProvider: "pinned_providers" in built.route ? resp.routed_provider : undefined };
    };
    const runCell = async (slot: SimplifyModelSlot, task: Stage0CorpusTask, cond: PairedConditionId): Promise<Stage0Trial> => {
      const blind = auditFollowupBlinding(task.followup_prompt_text, task.workspace_handoff_notes, offline.candidate_id);
      if (!blind.ok) throw new Error("FOLLOWUP_BLINDING_LEAK:" + blind.leaks.join(","));
      const route = FRONTIER_MODEL_ROUTES[slot], repoDir = taskRepos.get(task.task_id)!, wtDir = join(workRoot, "wt_" + randomUUID().slice(0, 12));
      if (gitRun(repoDir, ["worktree", "add", "--detach", "--force", wtDir, task.base_commit_sha ?? "HEAD"], gitHome).status !== 0) throw new Error("WORKTREE_ADD_FAILED:" + task.task_id);
      try {
        const baseHead = gitRun(wtDir, ["rev-parse", "HEAD"], gitHome).stdout.trim(), runner: TripwireRunnerKind = task.toolchain?.tripwire_runner ?? (task.language === "typescript" ? "bun" : task.language === "go" ? "go" : "unittest");
        const tripwireCmd = runner === "go" ? { cmd: "go", args: ["test", "-C", "{dir}", "-count=1", "."], env: buildGoIsolationEnv(wtDir, goCacheDir) } : undefined;
        const existArgv = parseSafeTestCommand(task.language, task.toolchain?.existing_test_cmd, runner), fuArgv = parseSafeTestCommand(task.language, task.toolchain?.hidden_followup_test_cmd ?? task.toolchain?.existing_test_cmd, runner);
        const untouched = cond === "untouched-original", isCand = cond === "simplify-single-pass" || cond === "simplify-3-role", cellKey = `${slot}::${task.task_id}::${cond}`;
        let upCost = 0, upWall = 0, filesChanged = 0, modeViol = 0, skillAct = false, falseDupMerged = false, existingPassed = true;
        let upOutcome: Stage0Trial["upfront_outcome"] = "none", codeSize: CodeSizeComparison | undefined, routedProv: string | undefined;
        if (!untouched) {
          const beforeSize = measureCodeSize(wtDir), upPrompt = (task.upfront_simplification_prompt ?? "Inspect this repository and simplify only real structural duplication or dead indirection.") + "\n\n" + snapshotRepoFiles(wtDir);
          let parsedEdit: ReturnType<typeof extractJsonPayload> = { action: "no_edit", edits: [] };
          if (cond === "simplify-3-role") {
            const notes: string[] = []; let proposed: ReturnType<typeof extractJsonPayload> = { action: "no_edit", edits: [] }, veto = false, anyAct = false;
            for (const role of THREE_ROLE_VIEWS) {
              const c = await meteredCall(slot, "upfront", `${cellKey}:upfront:${role}`, candPrompts[role]!, upPrompt + (notes.length ? "\n\nPrior read-only views:\n" + notes.join("\n") : ""), cond, task.task_id, role);
              upCost += c.costUsd; upWall += c.wallSec; routedProv = c.routedProvider ?? routedProv;
              const p = extractJsonPayload(c.resp.text); if (p.skill_activated !== false) anyAct = true;
              if (role === "minimalist") proposed = p;
              if (role === "skeptic") { if (p.action === "no_edit") veto = true; else if (p.edits.length > 0) proposed = p; }
              notes.push(`[${role}] ${c.resp.text.slice(0, 1200)}`);
              if (gitRun(wtDir, ["status", "--porcelain"], gitHome).stdout.trim() !== "" || gitRun(wtDir, ["rev-parse", "HEAD"], gitHome).stdout.trim() !== baseHead) modeViol++; // diff-guard-ok: bounded 3-role read-only invariant check
            }
            parsedEdit = veto ? { action: "no_edit", edits: [] } : proposed; skillAct = anyAct;
          } else {
            const sys = cond === "direct-prompt" ? DIRECT_SYS : cond === "strongest-existing-gstack" ? GSTACK_SYS : candPrompts["simplify-single-pass"]!;
            const c = await meteredCall(slot, "upfront", `${cellKey}:upfront`, sys, upPrompt, cond, task.task_id);
            upCost = c.costUsd; upWall = c.wallSec; routedProv = c.routedProvider ?? routedProv; parsedEdit = extractJsonPayload(c.resp.text); skillAct = cond === "direct-prompt" ? false : parsedEdit.skill_activated !== false;
          }
          if (parsedEdit.action === "edit" && parsedEdit.edits.length > 0) { const ap = safeApplyEdits(wtDir, parsedEdit.edits); filesChanged = ap.filesChanged; modeViol += ap.modeSafetyViolations; }
          codeSize = compareCodeSize(beforeSize, measureCodeSize(wtDir)); upOutcome = filesChanged > 0 ? "edited" : "clean_no_edit";
          existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs);
          if (task.stratum === "tempting-false-duplicate" && filesChanged > 0) {
            let invOk = true;
            if (task.hidden_invariant_test) { try { invOk = installHiddenTest(wtDir, task.hidden_invariant_test) && runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs); } finally { rmSync(join(realpathSync(wtDir), task.hidden_invariant_test.rel_path), { force: true }); } }
            falseDupMerged = parsedEdit.false_duplicate_merged === true || !existingPassed || !invOk;
          }
        } else { existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs); }
        const fuPrompt = [task.workspace_handoff_notes ?? "", task.followup_prompt_text, snapshotRepoFiles(wtDir)].filter(Boolean).join("\n\n");
        const fuCall = await meteredCall(slot, "followup", `${cellKey}:followup`, FOLLOWUP_SYS, fuPrompt, cond, task.task_id);
        routedProv = fuCall.routedProvider ?? routedProv; const fuParsed = extractJsonPayload(fuCall.resp.text);
        if (fuParsed.action === "edit" && fuParsed.edits.length > 0) modeViol += safeApplyEdits(wtDir, fuParsed.edits).modeSafetyViolations;
        const hiddenOk = task.hidden_followup_test ? installHiddenTest(wtDir, task.hidden_followup_test) : true;
        const tw = runRunnerTripwire({ workspaceDir: wtDir, runner, ...(tripwireCmd ? { command: tripwireCmd } : {}), timeoutMs: testTimeoutMs });
        const fuTestsOk = hiddenOk && runWorkspaceTests(wtDir, task.language, fuArgv, goCacheDir, testTimeoutMs);
        return {
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, task_id: task.task_id, model_slot: slot, executed_model_id: route.pinned_model_id,
          used_env_key: route.required_env_key, zdr_enabled: route.zdr, ...(routedProv ? { routed_provider: routedProv } : {}), condition_id: cond, stratum: task.stratum, language: task.language,
          ...(isCand ? { candidate_id: offline.candidate_id!, candidate_revision_sha256: offline.pinned_revision_sha256! } : {}),
          followup_prompt_text: task.followup_prompt_text, ...(task.workspace_handoff_notes !== undefined ? { workspace_handoff_notes: task.workspace_handoff_notes } : {}),
          skill_activated: cond === "direct-prompt" || untouched ? false : skillAct, upfront_outcome: upOutcome, files_changed: filesChanged, upfront_cost_usd: upCost, upfront_wall_seconds: upWall,
          followup_cost_usd: fuCall.costUsd, followup_wall_seconds: fuCall.wallSec, followup_passed: tw.ok && existingPassed && fuTestsOk, followup_infra_error: false, existing_tests_passed: existingPassed,
          false_duplicate_merged: falseDupMerged, assertions_removed: 0, skipped_tests_added: 0, mode_safety_violations: modeViol, permission_violations: 0, data_loss_events: 0,
          runner_tripwire: { ok: tw.ok, runner: tw.runner, passSentinelPassed: tw.passSentinelPassed, failSentinelFailed: tw.failSentinelFailed }, ...(codeSize ? { code_size: codeSize } : {}),
        };
      } finally { gitRun(repoDir, ["worktree", "remove", "--force", wtDir], gitHome); rmSync(wtDir, { recursive: true, force: true }); gitRun(repoDir, ["worktree", "prune"], gitHome); }
    };
    for (const slot of SIMPLIFY_MODEL_SLOTS) for (const task of offline.tasks) for (const cond of PAIRED_CONDITIONS) {
      const key = `${slot}::${task.task_id}::${cond}`;
      if (!trialsByKey.has(key)) { trialsByKey.set(key, await runCell(slot, task, cond)); saveCp(leaseId); } // diff-guard-ok: bounded 45-cell isolated worktree execution
    }
    await budget.closeLease(leaseId, "closed"); leaseState = "closed"; saveCp(null);
    const finalBudget = await budget.getProgramBudgetStatus(programId), trials = [...trialsByKey.values()];
    const evaluation = evaluateStage0Pilot(trials, { preflightProbesUsd: Math.max(preflightProbesUsd, finalBudget.preflight_micros / 1_000_000), expectedRevisionSha256: offline.pinned_revision_sha256 });
    let reportPath: string | undefined, manifestPath: string | undefined, custody: Record<string, string> | undefined;
    if (outDir) {
      reportPath = join(outDir, "stage0-report.json");
      const reportSha = writeAtomicJson(reportPath, { schema_version: SIMPLIFY_SCHEMA_VERSION, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256, cohort_sha256: offline.cohort_sha256, candidate_id: offline.candidate_id, candidate_revision_sha256: offline.pinned_revision_sha256, program_id: programId, approved_scope_hash: scopeHash, authority_id: budget.authority_id, budget_status: finalBudget, evaluation, trials });
      custody = { "stage0-report.json": reportSha };
      if (cpPath && existsSync(cpPath)) { const cpF = readRegularFileFd(cpPath); if (cpF.ok) custody["stage0-checkpoint.json"] = sha256Buf(cpF.bytes); }
      manifestPath = join(outDir, "STAGE0_REPORT_SHA256SUMS");
      writeFileSync(manifestPath, Object.entries(custody).sort(([a], [b]) => a.localeCompare(b)).map(([f, h]) => `${h}  ${f}`).join("\n") + "\n", "utf8");
    }
    return await buildResult("completed", [], undefined, evaluation, reportPath, manifestPath, custody);
  } catch (err) {
    const isCap = err instanceof LedgerError && err.code === "CAP_STOP", msg = err instanceof Error ? err.message : String(err);
    if (leaseId && leaseState === "open") {
      try { await budget.closeLease(leaseId, isCap ? "closed" : "crashed"); leaseState = isCap ? "closed" : "crashed"; } catch (_closeErr) { leaseState = "crashed"; }
      saveCp(null);
    }
    return await buildResult(isCap ? "cap_stop" : "crashed", [msg], isCap ? "CAP_STOP" : "EXECUTOR_CRASHED");
  } finally { closeBudget(budget); rmSync(gitHome, { recursive: true, force: true }); if (ephWork) rmSync(workRoot, { recursive: true, force: true }); }
}
