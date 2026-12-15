// Copyright (c) 2026 Garry Tan. MIT License.
// Stage-0 live executor wired to ProgramBudgetLedger/Coordinator (simplify-279402.v1; <=$20.91, 0 VMs).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TripwireRunnerKind } from "../../grade/runner-tripwire.ts";
import { ProgramBudgetLedger, ProgramBudgetRemoteClient, type OpenProgramBudgetOptions, type ProgramBudgetStatus } from "../../runner/budget/program-budget.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { chatPrice, openRouterRouting, priceRequest, reservationMicros, usageCost } from "../../runner/pricing/prices.ts";
import { FORBIDDEN_SUBJECT_MODEL_PATTERNS, FRONTIER_MODEL_ROUTES, PAIRED_CONDITIONS, SHA256_HEX_RE, SIMPLIFY_CONTRACT_SHA256, SIMPLIFY_MODEL_SLOTS, SIMPLIFY_SCHEMA_VERSION, SIMPLIFY_THRESHOLDS, THREE_ROLE_VIEWS, auditFollowupBlinding, canonicalJson, compareCodeSize, evaluateStage0Pilot, measureCodeSize, runRunnerTripwire, sha256Hex, type CodeSizeComparison, type EvalLanguage, type PairedConditionId, type SimplifyModelSlot, type Stage0EvaluationResult, type Stage0Trial } from "./index.ts";
import { DEFAULT_STRONGEST_GSTACK_PROMPT, STAGE0_WAVE_ID, isBlockedGitSeg, isSafeArgPath, isSafeRel, loadVerifiedControlPrompt, offlineVerifyStage0, readRegularFileFd, readRegularFileInside, stage0Ceiling, validateLiveExecutionGuards, type Stage0CorpusTask, type Stage0TaskHiddenTest } from "./stage0-driver.ts";
export const STAGE0_MAX_CEILING_MICROS = 20_910_000, DEFAULT_STAGE0_PROGRAM_ID = "simplify-279402-stage0", GO_ISOLATION_ENV = { GOPROXY: "off", GOSUMDB: "off", GOTOOLCHAIN: "local", GOWORK: "off", GOENV: "off", GOFLAGS: "" } as const;
const SNAPSHOT_IGNORE = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", ".venv", "venv", "dist", "build", "target", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "uv.lock", "Cargo.lock", "poetry.lock", "Gemfile.lock"]), TS_TEST_FLAGS = new Set(["--bail", "--only-failures", "--dots"]);
const VERTEX_PROV_RE = /^(?:google|google vertex|google-vertex|google-vertex\/global)$/i, PARTICLE_PROV_RE = /^(?:particle|particle ai|particle-ai)$/i, SECRET_ENV_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE|PRIVATE)/i;
const TEST_FILE_RE = /(?:^|\/)(?:(?:tests?|__tests__)\/.*|.*\.(?:test|spec)\.[cm]?[jt]sx?|.*_test\.go|test_.*\.py|.*_test\.py)$/i;
const SKIP_PATTERN_RE = /(?:\B@unittest\.skip(?:If|Unless)?\b|\b(?:(?:test|it|describe)\.(?:skip|skipIf|todo|only)|t\.Skip(?:f|Now)?|pytest\.(?:mark\.skip(?:if)?|skip)|unittest\.skip(?:If|Unless)?|skipTest)\b)/;
const SHELL_META_RE = /[;&|$`<>()\\\x00-\x1f\x7f'"*?[\]{}~!]/, SAFE_COMMIT_RE = /^[0-9a-f]{7,40}$/i, MAX_HTTP_BYTES = 4 * 1024 * 1024, GIT_MAX_BUFFER = 32 * 1024 * 1024;
const DIRECT_SYS = 'Simplify the repository cleanly without changing behavior, breaking tests, or removing docstrings. Reply ONLY with JSON: {"action":"edit"|"no_edit","edits":[{"path":"rel/path","content":"full file or null"}]}.';
const FOLLOWUP_SYS = 'Complete the requested software change cleanly in this repository and keep all tests passing. Reply ONLY with JSON: {"action":"edit"|"no_edit","edits":[{"path":"rel/path","content":"full file or null"}]}.';
export interface ModelEditOp { path: string; content: string | null }
export interface ModelCallRequest { slot: SimplifyModelSlot; provider: "anthropic" | "openrouter"; model: string; route: "/v1/messages" | "/v1/chat/completions"; phase: "preflight" | "upfront" | "followup"; conditionId?: PairedConditionId; taskId?: string; role?: string; body: Record<string, unknown>; timeoutMs: number }
export interface ModelCallResponse { text: string; usage: Record<string, unknown>; routed_provider?: string; receipt_ref?: string; truncated?: boolean }
export interface ModelTransport { send(req: ModelCallRequest): Promise<ModelCallResponse> }
export interface Stage0ExecutorOptions {
  corpusPath: string; candidateDir: string; expectedRevisionSha256: string; corpusSumsPath?: string; candidateSumsPath?: string; manifestRelPath?: string; maxUsd: number; wave?: string; ubicloudVms?: number; programId?: string; ownerApprovalRef?: string; expiresAtUtc?: string; leaseId?: string; workerId?: string; requestedLeaseMicros?: number;
  budgetDbPath?: string; budgetCoordinatorUrl?: string; budgetWorkerToken?: string; expectedAuthorityId?: string; budgetOpenOptions?: OpenProgramBudgetOptions; resume?: boolean; outputDir?: string; goCacheDir?: string; workRoot?: string; taskRepos?: Readonly<Record<string, string>>; strongestGstackPrompt?: string; controlPromptPath?: string; controlPromptSha256?: string;
  env?: Readonly<Record<string, string | undefined>>; transport?: ModelTransport; maxOutputTokens?: number; callTimeoutMs?: number; testTimeoutMs?: number; now?: () => Date;
}
export interface Stage0ExecutionResult {
  ok: boolean; status: "completed" | "cap_stop" | "failed" | "crashed"; stop_code?: string; issues: string[]; authority_id: string | null; program_id: string; approved_scope_hash: string | null; lease_id: string | null; api_spend_usd: number; ubicloud_vms: 0; preflights_completed: SimplifyModelSlot[]; cells_completed: number; cells_total: number;
  budget_status: ProgramBudgetStatus | null; evaluation: Stage0EvaluationResult | null; trials: Stage0Trial[]; report_path?: string; manifest_path?: string; checkpoint_path?: string; custody_manifest?: Record<string, string>; control_prompt_sha256?: string; control_prompt_source?: "file" | "inline" | "builtin";
}
type BudgetClient = ProgramBudgetLedger | ProgramBudgetRemoteClient;
interface Checkpoint {
  schema_version: typeof SIMPLIFY_SCHEMA_VERSION; authority_id: string; program_id: string; approved_scope_hash: string; contract_sha256: string; corpus_sha256: string; cohort_sha256: string; candidate_revision_sha256: string; control_prompt_sha256: string; active_lease_id: string | null; preflight_probes_usd: number;
  preflights_completed: SimplifyModelSlot[]; preflight_attempts?: Record<string, number>; trials_by_key: Record<string, Stage0Trial>;
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isForbiddenModel = (id: string): boolean => { const l = id.toLowerCase(); return l.includes("astra") || l.includes("carbon") || FORBIDDEN_SUBJECT_MODEL_PATTERNS.some((p) => l.includes(p)); };
const modelMatches = (want: string, got: string): boolean => { const w = want.toLowerCase(), g = got.toLowerCase(), b = w.includes("/") ? w.slice(w.indexOf("/") + 1) : w; return g === w || g === b || g.startsWith(w + "-") || g.startsWith(b + "-") || g.startsWith(w + ":") || g.startsWith(b + ":"); };
const closeBudget = (b: BudgetClient) => { if (b instanceof ProgramBudgetLedger) b.close(); };
function scrubSecrets(text: string, envSrc?: Readonly<Record<string, string | undefined>>, extra: readonly (string | undefined)[] = []): string {
  let out = text.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]"); const vals = new Set<string>();
  for (const s of extra) if (typeof s === "string" && s.trim().length >= 8) vals.add(s.trim());
  for (const src of [process.env, envSrc]) if (src) for (const [k, v] of Object.entries(src)) if (SECRET_ENV_RE.test(k) && typeof v === "string" && v.trim().length >= 8) vals.add(v.trim());
  for (const v of [...vals].sort((a, b) => b.length - a.length)) out = out.replaceAll(v, "[REDACTED]"); return out;
}
export function normalizePinnedProvider(slot: SimplifyModelSlot, raw: string | undefined): string | undefined {
  const route = FRONTIER_MODEL_ROUTES[slot], s = typeof raw === "string" ? raw.trim() : "";
  return "pinned_providers" in route && s && (slot === "neon-zdr" ? VERTEX_PROV_RE : PARTICLE_PROV_RE).test(s) ? route.pinned_providers[0] : undefined;
}
export const computeStage0ScopeHash = (p: { contract_sha256: string; corpus_sha256: string; cohort_sha256: string; candidate_revision_sha256: string; wave_id: typeof STAGE0_WAVE_ID; control_prompt_sha256?: string }): string => sha256Hex(canonicalJson({ ...p, control_prompt_sha256: p.control_prompt_sha256 ?? sha256Hex(DEFAULT_STRONGEST_GSTACK_PROMPT) }));
export function buildGoIsolationEnv(workspaceDir: string, goCacheDir: string): Record<string, string> {
  if (!goCacheDir.trim()) throw new Error("GOCACHE_DIR_REQUIRED");
  const absCache = resolve(goCacheDir), wsReal = realpathSync(resolve(workspaceDir)), inside = (p: string) => { const r = relative(wsReal, p); return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r)); };
  if (inside(absCache)) throw new Error("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");
  mkdirSync(absCache, { recursive: true }); const cacheReal = realpathSync(absCache); if (inside(cacheReal)) throw new Error("GOCACHE_MUST_BE_OUTSIDE_WORKSPACE");
  const mod = process.env.GOMODCACHE?.trim(), gp = process.env.GOPATH?.trim(); return { ...GO_ISOLATION_ENV, GOCACHE: cacheReal, ...(mod && !inside(resolve(mod)) ? { GOMODCACHE: mod } : {}), ...(gp && !inside(resolve(gp)) ? { GOPATH: gp } : {}) };
}
export function buildProviderRequest(slot: SimplifyModelSlot, system: string, userPrompt: string, maxOutputTokens?: number, isPreflight = false) {
  if (!Object.hasOwn(FRONTIER_MODEL_ROUTES, slot)) throw new Error("UNEXPECTED_MODEL_SLOT:" + String(slot));
  const route = FRONTIER_MODEL_ROUTES[slot]; if (isForbiddenModel(route.pinned_model_id)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + slot);
  const slotCap = "max_output_tokens" in route ? route.max_output_tokens : 8192, cap = isPreflight ? 16 : ("max_output_tokens" in route ? Math.min(maxOutputTokens ?? slotCap, route.max_output_tokens) : (maxOutputTokens ?? slotCap));
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("INVALID_MAX_TOKENS:" + slot);
  if (route.provider === "anthropic") return { route, apiRoute: "/v1/messages" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, system, messages: [{ role: "user", content: userPrompt }] } };
  const row = chatPrice(route.pricing_model_id), pinned = "pinned_providers" in route ? [...route.pinned_providers] : [];
  const provider = { ...(row ? openRouterRouting(row) : { data_collection: "deny" as const }), order: pinned, only: pinned, allow_fallbacks: false, ...(route.zdr ? { zdr: true } : {}) };
  const reasoning = isPreflight && route.pinned_model_id.startsWith("google/gemini-") ? { reasoning: { effort: "low" } } : {};
  return { route, apiRoute: "/v1/chat/completions" as const, cap, body: { model: route.pinned_model_id, max_tokens: cap, provider, usage: { include: true }, ...reasoning, messages: [{ role: "system", content: system }, { role: "user", content: userPrompt }] } };
}
const extractTextBlocks = (v: unknown): string => typeof v === "string" ? v : Array.isArray(v) ? v.filter((b): b is { type: string; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "";
export function createLiveModelTransport(env?: Readonly<Record<string, string | undefined>>): ModelTransport {
  const envSrc = env ?? process.env, readKey = (k: string) => (Object.hasOwn(envSrc, k) && typeof envSrc[k] === "string" ? envSrc[k]!.trim() : "");
  return {
    async send(req: ModelCallRequest): Promise<ModelCallResponse> {
      if (readKey("GEMINI_API_KEY")) throw new Error("FORBIDDEN_ENV_KEY_PRESENT:GEMINI_API_KEY");
      if (isForbiddenModel(req.model)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + req.slot);
      const isAnt = req.provider === "anthropic", keyName = isAnt ? "ANTHROPIC_API_KEY" : "OPENROUTER_API_KEY", apiKey = readKey(keyName);
      if (!apiKey) throw new Error("REQUIRED_ENV_KEY_MISSING:" + keyName);
      const url = isAnt ? "https://api.anthropic.com/v1/messages" : "https://openrouter.ai/api/v1/chat/completions", headers: Record<string, string> = isAnt ? { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: "Bearer " + apiKey };
      const signal = AbortSignal.timeout(req.timeoutMs); let res: Response;
      try { res = await fetch(url, { method: "POST", headers, body: JSON.stringify(req.body), redirect: "error", signal }); } catch (err) { throw new Error(signal.aborted ? "UPSTREAM_TIMEOUT" : scrubSecrets(err instanceof Error ? err.message : String(err), envSrc, [apiKey])); }
      if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error("UPSTREAM_HTTP_ERROR:" + req.provider + ":" + res.status); }
      const cl = Number(res.headers.get("content-length")); if (Number.isFinite(cl) && cl > MAX_HTTP_BYTES) { await res.body?.cancel().catch(() => {}); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); }
      let rawText = "";
      if (res.body) {
        const rd = res.body.getReader(), dec = new TextDecoder(), onAbort = () => { void rd.cancel().catch(() => {}); }; signal.addEventListener("abort", onAbort, { once: true });
        try { for (let n = 0;;) { if (signal.aborted) { await rd.cancel().catch(() => {}); throw new Error("UPSTREAM_TIMEOUT"); } const { done, value } = await rd.read(); if (signal.aborted) throw new Error("UPSTREAM_TIMEOUT"); if (done) break; if ((n += value.byteLength) > MAX_HTTP_BYTES) { await rd.cancel().catch(() => {}); throw new Error("UPSTREAM_RESPONSE_TOO_LARGE:" + res.status); } rawText += dec.decode(value, { stream: true }); } rawText += dec.decode(); }
        catch (err) { const m = err instanceof Error ? err.message : String(err); throw new Error(m.startsWith("UPSTREAM_RESPONSE_TOO_LARGE:") ? m : signal.aborted ? "UPSTREAM_TIMEOUT" : scrubSecrets(m, envSrc, [apiKey])); }
        finally { signal.removeEventListener("abort", onAbort); rd.releaseLock(); }
      }
      let parsed: unknown; try { parsed = JSON.parse(rawText); } catch (_e) { throw new Error("UPSTREAM_MALFORMED_RESPONSE"); }
      if (!isRecord(parsed)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      if (parsed.error != null || parsed.type === "error") throw new Error("UPSTREAM_API_ERROR:" + req.provider); if (!isRecord(parsed.usage)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      if (typeof parsed.model === "string" && parsed.model.trim()) { if (isForbiddenModel(parsed.model)) throw new Error("FORBIDDEN_SUBJECT_MODEL:" + req.slot); if (!modelMatches(req.model, parsed.model.trim())) throw new Error("MODEL_DRIFT:" + req.slot + ":" + parsed.model.trim()); }
      const receipt = typeof parsed.id === "string" && parsed.id.trim() ? { receipt_ref: parsed.id.trim() } : {};
      if (req.provider === "anthropic") return { text: extractTextBlocks(parsed.content), usage: parsed.usage, ...(parsed.stop_reason === "max_tokens" ? { truncated: true } : {}), ...receipt };
      const c0 = Array.isArray(parsed.choices) && isRecord(parsed.choices[0]) ? parsed.choices[0] : null; if (!c0 || !isRecord(c0.message)) throw new Error("UPSTREAM_MALFORMED_RESPONSE");
      return { text: extractTextBlocks(c0.message.content), usage: parsed.usage, ...(typeof parsed.provider === "string" && parsed.provider.trim() ? { routed_provider: parsed.provider.trim() } : {}), ...(c0.finish_reason === "length" ? { truncated: true } : {}), ...receipt };
    },
  };
}
const isSafeGoPkg = (s: string): boolean => s === "./..." || s === "." || (s.startsWith("./") && isSafeArgPath(s.endsWith("/...") ? s.slice(2, -4) : s.slice(2)));
export function parseSafeTestCommand(lang: EvalLanguage, customCmd?: string, runner?: TripwireRunnerKind): string[] {
  if (customCmd === undefined) return lang === "typescript" ? ["bun", "test"] : lang === "go" ? ["go", "test", "-count=1", "./..."] : runner === "pytest" ? ["pytest", "-p", "no:cacheprovider"] : ["python3", "-m", "unittest"];
  const t = customCmd.trim(); if (!t || SHELL_META_RE.test(t)) throw new Error("UNSAFE_TEST_COMMAND");
  const p = t.split(/\s+/); let i = 0, ok = false;
  if (lang === "typescript") ok = p[0] === "bun" && p[1] === "test" && p.slice(2).every((a) => TS_TEST_FLAGS.has(a) || isSafeArgPath(a));
  else if (lang === "go") {
    const envS = new Set<string>(), flgS = new Set<string>();
    while (i < p.length && (p[i] === "GOPROXY=off" || p[i] === "GOWORK=off") && !envS.has(p[i]!)) envS.add(p[i++]!);
    if (p[i] === "go" && p[i + 1] === "test") { i += 2; while (i < p.length && (p[i] === "-count=1" || p[i] === "-race") && !flgS.has(p[i]!)) flgS.add(p[i++]!); ok = flgS.has("-count=1") && i < p.length && p.slice(i).every(isSafeGoPkg); }
  } else if (lang === "python") {
    if (p[i] === "PYTHONPATH=src") i++;
    if (p[i] === "pytest") {
      i++; let sawP = false, sawQ = false, bad = false;
      while (i < p.length && p[i]!.startsWith("-")) { if (p[i] === "-p" && p[i + 1] === "no:cacheprovider" && !sawP) { sawP = true; i += 2; } else if (p[i] === "-q" && !sawQ) { sawQ = true; i++; } else { bad = true; break; } }
      ok = !bad && p.slice(i).every(isSafeArgPath);
    } else if (p[i] === "python3" && p[i + 1] === "-m" && p[i + 2] === "unittest") ok = p.slice(i + 3).every((a) => a === "-q" || a === "-v" || isSafeArgPath(a));
  }
  if (!ok) throw new Error("UNSAFE_TEST_COMMAND"); return p;
}
const gitRun = (cwd: string, args: readonly string[], homeDir: string, maxBuffer = GIT_MAX_BUFFER) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "core.sshCommand=/bin/false", "-c", "diff.external=", "-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer, timeout: 30_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: homeDir, LANG: "C.UTF-8" } });
const gitOk = (r: ReturnType<typeof gitRun>): boolean => !r.error && r.signal === null && r.status === 0;
const extractEnvPrefix = (argv: readonly string[]): string[] => { const out: string[] = []; for (const a of argv) { if (a === "GOPROXY=off" || a === "GOWORK=off" || a === "PYTHONPATH=src") out.push(a); else break; } return out; };
export function buildHiddenTestArgv(lang: EvalLanguage, relPath: string, runner: TripwireRunnerKind, baseArgv: readonly string[]): string[] {
  if (!isSafeArgPath(relPath)) throw new Error("UNSAFE_HIDDEN_TEST_PATH"); const envP = extractEnvPrefix(baseArgv), sr = "./" + relPath;
  return lang === "typescript" ? ["bun", "test", "--", sr] : lang === "go" ? [...envP, "go", "test", "-count=1", dirname(relPath) === "." ? "." : "./" + dirname(relPath)] : runner === "pytest" ? [...envP, "pytest", "-p", "no:cacheprovider", "--", sr] : [...envP, "python3", "-m", "unittest", "--", sr];
}
function runWorkspaceTests(wtDir: string, lang: EvalLanguage, argv: readonly string[], goCacheDir: string, timeoutMs: number): boolean {
  const scratchHome = mkdtempSync(join(tmpdir(), "simplify-s0-home-"));
  try {
    const base: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: scratchHome, TMPDIR: scratchHome, LANG: "C.UTF-8" }, cmdEnv: Record<string, string> = {}, envP = extractEnvPrefix(argv), idx = envP.length;
    if (idx >= argv.length) return false; for (const a of envP) { const [k, v] = a.split("="); cmdEnv[k!] = v!; }
    const env = lang === "go" ? { ...base, ...cmdEnv, ...buildGoIsolationEnv(wtDir, goCacheDir) } : lang === "python" ? { ...base, ...cmdEnv, PYTHONDONTWRITEBYTECODE: "1" } : { ...base, ...cmdEnv };
    const res = spawnSync(argv[idx]!, argv.slice(idx + 1), { cwd: wtDir, stdio: "ignore", timeout: timeoutMs, killSignal: "SIGKILL", env, shell: false });
    return !res.error && res.signal === null && res.status === 0;
  } finally { rmSync(scratchHome, { recursive: true, force: true }); }
}
export function snapshotRepoFiles(wtDir: string, maxBytes = 64_000, maxFileBytes = 32_000, excludePaths?: ReadonlySet<string>): { text: string; omitted: Set<string>; truncated: boolean } {
  const parts: string[] = [], omittedList: string[] = [], omitted = new Set<string>(), mark = (rel: string, why: string) => { omitted.add(rel); omittedList.push(`- ${rel} (${why})`); }; let used = 0;
  const walk = (dir: string, relBase: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (ent.isSymbolicLink() || SNAPSHOT_IGNORE.has(ent.name) || isBlockedGitSeg(ent.name)) continue;
      const rel = relBase ? relBase + "/" + ent.name : ent.name, full = join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, rel); continue; } else if (!ent.isFile()) continue;
      if (excludePaths?.has(rel)) { mark(rel, "omitted_at_base"); continue; }
      const r = readRegularFileFd(full, maxFileBytes); if (!r.ok) { if (r.code === "FILE_TOO_LARGE") mark(rel, "file_too_large"); continue; } else if (r.bytes.includes(0)) { mark(rel, "binary"); continue; }
      const hdr = "=== FILE: " + rel + " ===\n", need = Buffer.byteLength(hdr, "utf8") + r.bytes.byteLength;
      if (used + need > maxBytes) mark(rel, "budget_exceeded"); else { used += need; parts.push(hdr + r.bytes.toString("utf8")); }
    }
  };
  walk(wtDir, ""); if (omittedList.length > 0) parts.push("=== SNAPSHOT_OMITTED (do not edit blind) ===\n" + omittedList.slice(0, 64).join("\n") + (omittedList.length > 64 ? `\n- ... (+${omittedList.length - 64} more)` : ""));
  return { text: parts.join("\n\n"), omitted, truncated: omittedList.length > 0 };
}
export function extractJsonPayload(text: string, truncated = false, allowApprove = true): { ok: boolean; action: "edit" | "no_edit" | "approve"; edits: ModelEditOp[]; skill_activated?: boolean; false_duplicate_merged?: boolean } {
  const fail = { ok: false, action: "no_edit" as const, edits: [] as ModelEditOp[] }; if (truncated) return fail;
  const t = text.trim(); let parsed: unknown;
  try { parsed = JSON.parse(t); } catch (_p1) {
    const m = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(t); if (!m) return fail;
    try { parsed = JSON.parse(m[1]!.trim()); } catch (_p2) { return fail; }
  }
  if (!isRecord(parsed) || (parsed.action !== "edit" && parsed.action !== "no_edit" && (parsed.action !== "approve" || !allowApprove))) return fail;
  let edits: ModelEditOp[] = [];
  if (parsed.edits !== undefined) { if (!Array.isArray(parsed.edits)) return fail; for (const x of parsed.edits) { if (!isRecord(x) || typeof x.path !== "string" || !x.path.trim() || (typeof x.content !== "string" && x.content !== null)) return fail; edits.push({ path: x.path, content: x.content }); } }
  if (parsed.action === "edit" && edits.length === 0) return fail; if (parsed.action !== "edit") edits = [];
  return { ok: true, action: parsed.action, edits, ...(typeof parsed.skill_activated === "boolean" ? { skill_activated: parsed.skill_activated } : {}), ...(typeof parsed.false_duplicate_merged === "boolean" ? { false_duplicate_merged: parsed.false_duplicate_merged } : {}) };
}
const tryLstat = (p: string) => { try { return lstatSync(p); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null; throw e; } };
function safeWriteWorktreeFile(wtReal: string, relPath: string, content: string | null): { ok: boolean; changed: boolean } {
  if (!isSafeRel(relPath) || relPath.split("/").some(isBlockedGitSeg)) return { ok: false, changed: false };
  const full = resolve(wtReal, relPath), back = relative(wtReal, full); if (!back || back === ".." || back.startsWith("../") || isAbsolute(back)) return { ok: false, changed: false };
  try {
    let cur = wtReal; for (const seg of relPath.split("/").slice(0, -1)) { cur = join(cur, seg); const st = tryLstat(cur); if (st) { if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, changed: false }; } else if (content !== null) mkdirSync(cur); }
    const st = tryLstat(full); if (st) { if (st.isSymbolicLink() || !st.isFile()) return { ok: false, changed: false }; if (content === null) { rmSync(full); return { ok: true, changed: true }; } const prev = readRegularFileFd(full); if (prev.ok && prev.bytes.toString("utf8") === content) return { ok: true, changed: false }; } else if (content === null) return { ok: true, changed: false };
    const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644);
    try { writeFileSync(fd, content!, "utf8"); } finally { closeSync(fd); } return { ok: true, changed: true };
  } catch (_e) { return { ok: false, changed: false }; }
}
function safeApplyEdits(wtDir: string, edits: readonly ModelEditOp[], enforceNarrow = true): { filesChanged: number; modeSafetyViolations: number } {
  if (enforceNarrow && edits.length > SIMPLIFY_THRESHOLDS.max_narrow_apply_files_per_step) return { filesChanged: 0, modeSafetyViolations: 1 };
  const wtReal = realpathSync(wtDir), changed = new Set<string>(); let modeSafetyViolations = 0;
  for (const op of edits) { const r = safeWriteWorktreeFile(wtReal, op.path, op.content); if (!r.ok) modeSafetyViolations++; else if (r.changed) changed.add(op.path); }
  return { filesChanged: changed.size, modeSafetyViolations };
}
function installHiddenTest(wtDir: string, ht: Stage0TaskHiddenTest): string | null {
  if (!isSafeArgPath(ht.rel_path) || (ht.sha256 !== undefined && sha256Hex(ht.content) !== ht.sha256)) return null;
  const wtReal = realpathSync(wtDir), dst = resolve(wtReal, ht.rel_path); try { if (tryLstat(dst) !== null) return null; } catch (_e) { return null; }
  return safeWriteWorktreeFile(wtReal, ht.rel_path, ht.content).ok ? dst : null;
}
export function auditTestWeakening(wtDir: string, gitHome: string, excludeRel?: string): { assertionsRemoved: number; skippedAdded: number } {
  const res = gitRun(wtDir, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", "HEAD"], gitHome);
  if (!gitOk(res)) throw new Error((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS" ? "AUDIT_GIT_DIFF_OVERSIZE" : "AUDIT_GIT_DIFF_FAILED");
  let inTest = false, inHunk = false, prevPath = "", fileDel = false, fileRem = 0, fileAdd = 0, removedTotal = 0, skipped = 0;
  const flush = () => { if (inTest) removedTotal += fileDel ? Math.max(1, fileRem - fileAdd) : Math.max(0, fileRem - fileAdd); inTest = false; inHunk = false; prevPath = ""; fileDel = false; fileRem = 0; fileAdd = 0; };
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("diff --git ")) { flush(); continue; }
    if (!inHunk) { if (line.startsWith("--- a/")) prevPath = line.slice(6).trim(); else if (line.startsWith("+++ b/")) { const p = line.slice(6).trim(); inTest = p !== excludeRel && TEST_FILE_RE.test(p); } else if (line.trim() === "+++ /dev/null") { inTest = Boolean(prevPath) && prevPath !== excludeRel && TEST_FILE_RE.test(prevPath); fileDel = inTest; } else if (line.startsWith("@@ ")) inHunk = true; continue; }
    if (!inTest || line.startsWith("@@ ")) continue;
    if (line.startsWith("-") || line.startsWith("+")) { const body = line.slice(1), code = /^\s*(?:\/\/|#)/.test(body) ? "" : body, n = code.match(/\b(?:expect\(|assert(?:\b|\w*\s*\(|\.)|t\.(?:Fatal|Error|Fail)|self\.assert\w*)/g)?.length ?? 0; if (line.startsWith("+") && SKIP_PATTERN_RE.test(code)) skipped++; if (line.startsWith("-")) fileRem += n; else fileAdd += n; }
  }
  flush(); return { assertionsRemoved: removedTotal, skippedAdded: skipped };
}
async function openStage0Budget(opts: Stage0ExecutorOptions, programId: string, scopeHash: string, ceilingMicros: number): Promise<{ ok: true; handle: BudgetClient; status: ProgramBudgetStatus } | { ok: false; status: "cap_stop" | "failed"; code: string }> {
  const hasDb = Boolean(opts.budgetDbPath?.trim()), hasCoord = Boolean(opts.budgetCoordinatorUrl?.trim());
  if (hasDb === hasCoord) return { ok: false, status: "failed", code: hasDb ? "BUDGET_AUTHORITY_AMBIGUOUS" : "BUDGET_AUTHORITY_REQUIRED" };
  let handle: BudgetClient | undefined;
  const fail = (code: string, status: "cap_stop" | "failed" = "failed") => { if (handle) closeBudget(handle); return { ok: false as const, status, code }; };
  try {
    if (hasCoord) {
      if (!opts.expectedAuthorityId?.trim()) return fail("EXPECTED_AUTHORITY_ID_REQUIRED"); if (!opts.budgetWorkerToken?.trim()) return fail("BUDGET_WORKER_TOKEN_REQUIRED");
      handle = new ProgramBudgetRemoteClient({ baseUrl: opts.budgetCoordinatorUrl!.trim(), authToken: opts.budgetWorkerToken!.trim(), expectedAuthorityId: opts.expectedAuthorityId!.trim() });
    } else {
      const ledger = ProgramBudgetLedger.open(opts.budgetDbPath!, opts.budgetOpenOptions); handle = ledger;
      if (opts.expectedAuthorityId !== undefined && ledger.authority_id !== opts.expectedAuthorityId.trim()) return fail("BUDGET_AUTHORITY_MISMATCH");
      if (!opts.resume) ledger.bindProgramBudget({ program_id: programId, approved_scope_hash: scopeHash, ceiling_micros: ceilingMicros, expires_at_utc: opts.expiresAtUtc ?? new Date((opts.now ? opts.now() : new Date()).getTime() + 24 * 3600 * 1000).toISOString(), stop_conditions: ["ceiling_exhausted", "scope_drift", "stage0_hold"], owner_approval_ref: opts.ownerApprovalRef ?? "simplify-279402-stage0-pilot", auth_version: 1 });
    }
    const status = await handle.getProgramBudgetStatus(programId);
    if (status.approved_scope_hash !== scopeHash) return fail("BUDGET_SCOPE_HASH_MISMATCH");
    if (status.ceiling_micros <= 0 || status.ceiling_micros > STAGE0_MAX_CEILING_MICROS || status.ceiling_micros > ceilingMicros) return fail("BUDGET_CEILING_EXCEEDS_CAP");
    if (status.status === "stopped") return fail("CAP_STOP:" + status.stopped_reasons.join(","), "cap_stop"); if (status.expired) return fail("BUDGET_PROGRAM_EXPIRED"); return { ok: true, handle, status };
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), opts.env, [opts.budgetWorkerToken]), isCap = err instanceof LedgerError && err.code === "CAP_STOP"; return fail(isCap ? "CAP_STOP:" + msg : msg, isCap ? "cap_stop" : "failed");
  }
}
function writeAtomicText(filePath: string, text: string): string { mkdirSync(dirname(filePath), { recursive: true }); const tmp = filePath + ".tmp." + randomUUID(); writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o600 }); renameSync(tmp, filePath); return sha256Hex(text); }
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
  const programId = opts.programId?.trim() || DEFAULT_STAGE0_PROGRAM_ID, wave = opts.wave ?? STAGE0_WAVE_ID, vms = opts.ubicloudVms ?? 0;
  const maxCapMicros = Math.min(STAGE0_MAX_CEILING_MICROS, Math.floor(stage0Ceiling() * 1_000_000 + 1e-6));
  const failEarly = (issues: string[], status: Stage0ExecutionResult["status"] = "failed", stopCode?: string, scopeHash: string | null = null): Stage0ExecutionResult => ({ ok: false, status, ...(stopCode ? { stop_code: stopCode } : {}), issues, authority_id: null, program_id: programId, approved_scope_hash: scopeHash, lease_id: null, api_spend_usd: 0, ubicloud_vms: 0, preflights_completed: [], cells_completed: 0, cells_total: 45, budget_status: null, evaluation: null, trials: [] });
  const preIssues: string[] = opts.expectedRevisionSha256?.trim() ? [] : ["EXPECTED_REVISION_REQUIRED"];
  const guards = validateLiveExecutionGuards({ executeStage0: true, maxUsd: opts.maxUsd, wave, ubicloudVms: vms, expectedRevisionSha256: opts.expectedRevisionSha256, env: opts.env });
  const offline = offlineVerifyStage0({ corpusPath: opts.corpusPath, candidateDir: opts.candidateDir, corpusSumsPath: opts.corpusSumsPath, candidateSumsPath: opts.candidateSumsPath, manifestRelPath: opts.manifestRelPath, expectedRevisionSha256: opts.expectedRevisionSha256 });
  preIssues.push(...guards.issues, ...offline.issues);
  const reqCapMicros = typeof opts.maxUsd === "number" && Number.isFinite(opts.maxUsd) ? Math.floor(opts.maxUsd * 1_000_000 + 1e-6) : 0;
  if (reqCapMicros <= 0 || reqCapMicros > maxCapMicros) preIssues.push("CEILING_MICROS_EXCEEDS_STAGE0_CAP");
  if (preIssues.length > 0 || !offline.corpus_sha256 || !offline.cohort_sha256 || !offline.pinned_revision_sha256 || !offline.candidate_id) return failEarly(preIssues.length ? preIssues : ["OFFLINE_VERIFY_INCOMPLETE"]);
  const candPrompts: Record<string, string> = Object.create(null), taskSpecs = new Map<string, { repoDir: string; runner: TripwireRunnerKind; existArgv: string[]; fuArgv: string[] }>();
  for (const key of ["simplify-single-pass", ...THREE_ROLE_VIEWS] as const) {
    const rel = Object.hasOwn(offline.prompt_files, key) ? offline.prompt_files[key] : undefined, expSha = Object.hasOwn(offline.prompt_sha256s, key) ? offline.prompt_sha256s[key] : undefined;
    const r = rel ? readRegularFileInside(resolve(opts.candidateDir), rel) : { ok: false as const, code: "MISSING" };
    if (!r.ok || r.sha256 !== expSha) return failEarly(["CANDIDATE_PROMPT_VERIFY_FAILED:" + key]);
    candPrompts[key] = r.bytes.toString("utf8");
  }
  const ctrlPrompt = loadVerifiedControlPrompt({ controlPromptPath: opts.controlPromptPath, controlPromptSha256: opts.controlPromptSha256, inlinePrompt: opts.strongestGstackPrompt, defaultPrompt: DEFAULT_STRONGEST_GSTACK_PROMPT });
  if (!ctrlPrompt.ok) return failEarly([ctrlPrompt.code]);
  const callTimeoutMs = opts.callTimeoutMs ?? 120_000, testTimeoutMs = opts.testTimeoutMs ?? 45_000;
  if (opts.maxOutputTokens !== undefined && (!Number.isSafeInteger(opts.maxOutputTokens) || opts.maxOutputTokens <= 0)) return failEarly(["INVALID_MAX_TOKENS"]);
  if (!Number.isSafeInteger(callTimeoutMs) || callTimeoutMs <= 0 || callTimeoutMs > 2_147_483_647 || !Number.isSafeInteger(testTimeoutMs) || testTimeoutMs <= 0 || testTimeoutMs > 2_147_483_647) return failEarly(["INVALID_TIMEOUT_MS"]);
  if (opts.budgetCoordinatorUrl?.trim() && !opts.outputDir?.trim()) return failEarly(["COORDINATOR_CHECKPOINT_DIR_REQUIRED"]);
  const preGitHome = mkdtempSync(join(tmpdir(), "simplify-s0-pregit-"));
  try {
    for (const t of offline.tasks) {
      const repoDir = (opts.taskRepos && Object.hasOwn(opts.taskRepos, t.task_id) ? opts.taskRepos[t.task_id] : undefined) ?? t.repo_path;
      if (!repoDir?.trim() || !existsSync(repoDir) || !statSync(repoDir).isDirectory()) return failEarly(["TASK_REPO_MISSING:" + t.task_id]);
      if (!t.base_commit_sha || !SAFE_COMMIT_RE.test(t.base_commit_sha) || !gitOk(gitRun(resolve(repoDir), ["rev-parse", "--verify", t.base_commit_sha + "^{commit}"], preGitHome))) return failEarly(["TASK_BASE_COMMIT_INVALID:" + t.task_id]); // diff-guard-ok: bounded 3-task Stage-0 pre-budget commit check
      const defRunner: TripwireRunnerKind = t.toolchain?.tripwire_runner ?? (t.language === "typescript" ? "bun" : t.language === "go" ? "go" : "unittest");
      let existArgv: string[], fuArgv: string[];
      try { existArgv = parseSafeTestCommand(t.language, t.toolchain?.existing_test_cmd, defRunner); fuArgv = parseSafeTestCommand(t.language, t.toolchain?.hidden_followup_test_cmd ?? t.toolchain?.existing_test_cmd, defRunner); } catch (_e) { return failEarly(["UNSAFE_TEST_COMMAND:" + t.task_id]); }
      if (!t.hidden_followup_test && (!t.toolchain?.hidden_followup_test_cmd || fuArgv.join(" ") === existArgv.join(" "))) return failEarly(["TASK_HIDDEN_FOLLOWUP_REQUIRED:" + t.task_id]);
      const pyBin = (a: readonly string[]): TripwireRunnerKind => a[extractEnvPrefix(a).length] === "pytest" ? "pytest" : "unittest", exR = t.language === "python" ? pyBin(existArgv) : defRunner;
      if (t.language === "python" && ((t.toolchain?.tripwire_runner && t.toolchain.tripwire_runner !== exR) || pyBin(fuArgv) !== exR)) return failEarly(["TRIPWIRE_RUNNER_MISMATCH:" + t.task_id]);
      taskSpecs.set(t.task_id, { repoDir: resolve(repoDir), runner: exR, existArgv, fuArgv });
    }
  } finally { rmSync(preGitHome, { recursive: true, force: true }); }
  const outDir = opts.outputDir ? resolve(opts.outputDir) : undefined, cpPath = outDir ? join(outDir, "stage0-checkpoint.json") : opts.budgetDbPath ? resolve(opts.budgetDbPath) + ".stage0-checkpoint.json" : undefined;
  const scopeHash = computeStage0ScopeHash({ contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256, cohort_sha256: offline.cohort_sha256, candidate_revision_sha256: offline.pinned_revision_sha256, wave_id: STAGE0_WAVE_ID, control_prompt_sha256: ctrlPrompt.sha256 });
  if (cpPath && existsSync(cpPath) && !opts.resume) return failEarly(["CHECKPOINT_EXISTS_USE_RESUME"], "failed", undefined, scopeHash);
  const releaseLock = cpPath ? acquireCpLock(cpPath + ".lock") : () => {}; if (!releaseLock) return failEarly(["CHECKPOINT_LOCKED"], "failed", undefined, scopeHash);
  let opened: Awaited<ReturnType<typeof openStage0Budget>>; try { opened = await openStage0Budget(opts, programId, scopeHash, reqCapMicros); } catch (e) { releaseLock(); throw e; }
  if (!opened.ok) { releaseLock(); return failEarly([opened.code], opened.status, opened.status === "cap_stop" ? "CAP_STOP" : undefined, scopeHash); }
  const budget = opened.handle, transport = opts.transport ?? createLiveModelTransport(opts.env), ephWork = !opts.workRoot, expectedCellKeys = new Set<string>();
  for (const s of SIMPLIFY_MODEL_SLOTS) for (const t of offline.tasks) for (const c of PAIRED_CONDITIONS) expectedCellKeys.add(`${s}::${t.task_id}::${c}`);
  let workRoot: string | null = null, goCacheDir = "", gitHome: string | null = null, leaseId: string | null = null, leaseState: "none" | "open" | "closed" | "crashed" = "none", preflightProbesUsd = 0, lastBudgetStatus: ProgramBudgetStatus = opened.status;
  const preflightsDone = new Set<SimplifyModelSlot>(), preflightAttempts: Record<string, number> = Object.create(null), trialsByKey = new Map<string, Stage0Trial>();
  const getStatus = async (): Promise<ProgramBudgetStatus> => { const st = await budget.getProgramBudgetStatus(programId); lastBudgetStatus = st; return st; };
  const saveCp = (activeLease: string | null) => { if (cpPath) writeAtomicJson(cpPath, { schema_version: SIMPLIFY_SCHEMA_VERSION, authority_id: budget.authority_id, program_id: programId, approved_scope_hash: scopeHash, contract_sha256: SIMPLIFY_CONTRACT_SHA256, corpus_sha256: offline.corpus_sha256!, cohort_sha256: offline.cohort_sha256!, candidate_revision_sha256: offline.pinned_revision_sha256!, control_prompt_sha256: ctrlPrompt.sha256, active_lease_id: activeLease, preflight_probes_usd: preflightProbesUsd, preflights_completed: [...preflightsDone], preflight_attempts: { ...preflightAttempts }, trials_by_key: Object.fromEntries(trialsByKey) } satisfies Checkpoint); };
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
      if (!isRecord(cp) || cp.schema_version !== SIMPLIFY_SCHEMA_VERSION || cp.program_id !== programId || cp.approved_scope_hash !== scopeHash || cp.contract_sha256 !== SIMPLIFY_CONTRACT_SHA256 || cp.corpus_sha256 !== offline.corpus_sha256 || cp.cohort_sha256 !== offline.cohort_sha256 || cp.candidate_revision_sha256 !== offline.pinned_revision_sha256 || cp.control_prompt_sha256 !== ctrlPrompt.sha256) return await buildResult("failed", ["CHECKPOINT_SCOPE_MISMATCH"]);
      if (cp.authority_id !== budget.authority_id) return await buildResult("failed", ["CHECKPOINT_LEDGER_MISMATCH"]);
      if (cp.active_lease_id != null && (typeof cp.active_lease_id !== "string" || !cp.active_lease_id.trim())) return await buildResult("failed", ["CHECKPOINT_LEASE_INVALID"]);
      if (typeof cp.preflight_probes_usd !== "number" || !Number.isFinite(cp.preflight_probes_usd) || cp.preflight_probes_usd < 0 || !Array.isArray(cp.preflights_completed) || !cp.preflights_completed.every((s) => typeof s === "string" && (SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(s)) || !isRecord(cp.trials_by_key)) return await buildResult("failed", ["CHECKPOINT_FIELDS_INVALID"]);
      if (cp.preflight_attempts !== undefined) { if (!isRecord(cp.preflight_attempts) || !Object.entries(cp.preflight_attempts).every(([k, v]) => (SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(k) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 3)) return await buildResult("failed", ["CHECKPOINT_FIELDS_INVALID"]); for (const [k, v] of Object.entries(cp.preflight_attempts)) preflightAttempts[k] = v as number; }
      const cpTrials = new Map<string, Stage0Trial>();
      for (const [k, v] of Object.entries(cp.trials_by_key)) { if (!expectedCellKeys.has(k) || !isRecord(v)) return await buildResult("failed", ["CHECKPOINT_CELL_KEY_INVALID:" + k]); cpTrials.set(k, v as unknown as Stage0Trial); }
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
      const resp = await transport.send({ slot, provider: built.route.provider, model: built.route.pinned_model_id, route: built.apiRoute, phase: "preflight", body: built.body, timeoutMs: callTimeoutMs });
      const priced = usageCost(reqPrice, resp.usage); if (!priced || priced.micros <= 0) return await buildResult("failed", ["PREFLIGHT_USAGE_UNMETERED:" + slot]);
      if (priced.micros > probeMax) { await budget.recordPreflight(programId, pfId + ":overrun", priced.micros - probeMax, "stage0 preflight overrun " + slot); preflightProbesUsd += (priced.micros - probeMax) / 1_000_000; saveCp(null); const postOver = await getStatus(); if (postOver.stopped_reasons.length > 0 || postOver.remaining_micros < 0) return await buildResult("cap_stop", ["CAP_STOP:PREFLIGHT_OVERRUN:" + slot], "CAP_STOP"); }
      if ("pinned_providers" in built.route && !normalizePinnedProvider(slot, resp.routed_provider)) return await buildResult("failed", ["UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing")]);
      preflightsDone.add(slot); saveCp(null);
    }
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
        const post = await getStatus(), curL = post.open_leases.find((l) => l.lease_id === leaseId);
        if (post.expired || post.stopped_reasons.length > 0 || post.remaining_micros < 0 || !curL || curL.used_micros > curL.lease_micros) throw new LedgerError("CAP_STOP", "DENIED: OVERRUN_CEILING_EXHAUSTED:" + callRef);
      }
      const normProv = normalizePinnedProvider(slot, resp.routed_provider);
      if ("pinned_providers" in built.route && !normProv) throw new Error("UNPINNED_PROVIDER_ROUTED:" + slot + ":" + String(resp.routed_provider ?? "missing"));
      return { resp, costUsd: priced.micros / 1_000_000, wallSec, routedProvider: normProv };
    };
    const runCell = async (slot: SimplifyModelSlot, task: Stage0CorpusTask, cond: PairedConditionId): Promise<Stage0Trial> => {
      const blind = auditFollowupBlinding(task.followup_prompt_text, task.workspace_handoff_notes, offline.candidate_id);
      if (!blind.ok) throw new Error("FOLLOWUP_BLINDING_LEAK:" + blind.leaks.join(","));
      const route = FRONTIER_MODEL_ROUTES[slot], { repoDir, runner, existArgv, fuArgv } = taskSpecs.get(task.task_id)!, wtDir = join(workRoot!, "wt_" + randomUUID().slice(0, 12));
      if (!gitOk(gitRun(repoDir, ["worktree", "add", "--detach", "--force", wtDir, task.base_commit_sha!], gitHome!))) throw new Error("WORKTREE_ADD_FAILED:" + task.task_id);
      try {
        const headRes = gitRun(wtDir, ["rev-parse", "HEAD"], gitHome!); if (!gitOk(headRes) || !headRes.stdout.trim()) throw new Error("WORKTREE_HEAD_FAILED:" + task.task_id);
        const baseHead = headRes.stdout.trim(), pySrc = extractEnvPrefix(existArgv).includes("PYTHONPATH=src") || extractEnvPrefix(fuArgv).includes("PYTHONPATH=src");
        const tripwireCmd = runner === "go" ? { cmd: "go", args: ["test", "-C", "{dir}", "-count=1", "."], env: buildGoIsolationEnv(wtDir, goCacheDir) } : (runner === "pytest" || runner === "unittest") && pySrc ? { cmd: runner === "pytest" ? "pytest" : "python3", args: runner === "pytest" ? ["-p", "no:cacheprovider", "{file}"] : ["-m", "unittest", "discover", "-s", "{dir}", "-p", "{base}"], env: { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "src" } } : undefined;
        const untouched = cond === "untouched-original", isCand = cond === "simplify-single-pass" || cond === "simplify-3-role", cellKey = `${slot}::${task.task_id}::${cond}`;
        let upCost = 0, upWall = 0, filesChanged = 0, modeViol = 0, skillAct = false, falseDupMerged = false, existingPassed = true, auditOverflow = false, upAudit = { assertionsRemoved: 0, skippedAdded: 0 }, upEditedText = "";
        let upOutcome: Stage0Trial["upfront_outcome"] = "none", codeSize: CodeSizeComparison | undefined, routedProv: string | undefined, parsedEdit: ReturnType<typeof extractJsonPayload> = { ok: true, action: "no_edit", edits: [] };
        const safeAudit = () => { try { return auditTestWeakening(wtDir, gitHome!, task.hidden_followup_test?.rel_path); } catch (e) { if (e instanceof Error && e.message === "AUDIT_GIT_DIFF_OVERSIZE") { auditOverflow = true; return { assertionsRemoved: 0, skippedAdded: 0 }; } throw e; } };
        const runInv = () => { if (!task.hidden_invariant_test) return true; const p = installHiddenTest(wtDir, task.hidden_invariant_test); try { return Boolean(p) && runWorkspaceTests(wtDir, task.language, buildHiddenTestArgv(task.language, task.hidden_invariant_test.rel_path, runner, existArgv), goCacheDir, testTimeoutMs); } finally { if (p) rmSync(p, { force: true }); } };
        const baseSnap = snapshotRepoFiles(wtDir);
        if (!untouched) {
          const beforeSize = measureCodeSize(wtDir), upPrompt = (task.upfront_simplification_prompt ?? "Inspect this repository and simplify only real structural duplication or dead indirection.") + "\n\n" + baseSnap.text;
          if (cond === "simplify-3-role") {
            const notes: string[] = []; let proposed: ReturnType<typeof extractJsonPayload> = { ok: true, action: "no_edit", edits: [] }, veto = false, anyAct = false, anyBad = false;
            for (const role of THREE_ROLE_VIEWS) {
              const c = await meteredCall(slot, "upfront", `${cellKey}:upfront:${role}`, candPrompts[role]!, upPrompt + (notes.length ? "\n\nPrior read-only views:\n" + notes.join("\n") : ""), cond, task.task_id, role);
              upCost += c.costUsd; upWall += c.wallSec; routedProv = c.routedProvider ?? routedProv;
              const p = extractJsonPayload(c.resp.text, c.resp.truncated, role === "skeptic"); if (!p.ok) anyBad = true; else if (p.skill_activated === true) anyAct = true;
              if (role === "minimalist") proposed = p;
              if (role === "skeptic") { if (p.action === "no_edit") veto = true; else if (p.action === "edit" && p.edits.length > 0) proposed = p; }
              notes.push(`[${role}] ${c.resp.text.slice(0, 16_000)}`);
              const stR = gitRun(wtDir, ["status", "--porcelain"], gitHome!), hdR = gitRun(wtDir, ["rev-parse", "HEAD"], gitHome!); if (!gitOk(stR) || !gitOk(hdR) || stR.stdout.trim() !== "" || hdR.stdout.trim() !== baseHead) modeViol++; // diff-guard-ok: bounded 3-role read-only invariant check
            }
            parsedEdit = anyBad ? { ok: false, action: "no_edit", edits: [] } : veto ? { ok: true, action: "no_edit", edits: [] } : proposed; skillAct = !anyBad && anyAct;
          } else {
            const sys = cond === "direct-prompt" ? DIRECT_SYS : cond === "strongest-existing-gstack" ? ctrlPrompt.text : candPrompts["simplify-single-pass"]!;
            const c = await meteredCall(slot, "upfront", `${cellKey}:upfront`, sys, upPrompt, cond, task.task_id);
            upCost = c.costUsd; upWall = c.wallSec; routedProv = c.routedProvider ?? routedProv; parsedEdit = extractJsonPayload(c.resp.text, c.resp.truncated, false); skillAct = cond === "direct-prompt" ? false : parsedEdit.ok && parsedEdit.skill_activated === true;
          }
          if (parsedEdit.ok && parsedEdit.action === "edit" && parsedEdit.edits.length > 0) { const wtR = realpathSync(wtDir), added: string[] = []; for (const op of parsedEdit.edits) if (op.content !== null && isSafeRel(op.path)) { const prev = readRegularFileInside(wtR, op.path), pSet = new Set(prev.ok ? prev.bytes.toString("utf8").split("\n") : []); if (!prev.ok) added.push(op.path); for (const l of op.content.split("\n")) if (!pSet.has(l)) added.push(l); } const ap = safeApplyEdits(wtDir, parsedEdit.edits, true); filesChanged = ap.filesChanged; modeViol += ap.modeSafetyViolations; if (filesChanged > 0) upEditedText = added.join("\n"); }
          codeSize = compareCodeSize(beforeSize, measureCodeSize(wtDir)); upOutcome = !parsedEdit.ok ? "infra_error" : filesChanged > 0 ? "edited" : "clean_no_edit";
        }
        const afterUpSize = measureCodeSize(wtDir), snap = untouched ? baseSnap.text : snapshotRepoFiles(wtDir, 64_000, 32_000, baseSnap.omitted).text, snapBlind = upEditedText ? auditFollowupBlinding(task.followup_prompt_text, [task.workspace_handoff_notes ?? "", upEditedText].filter(Boolean).join("\n"), offline.candidate_id) : { ok: true, leaks: [] };
        if (!untouched) {
          upAudit = safeAudit(); const invUpOk = filesChanged > 0 ? runInv() : true;
          existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs) && invUpOk && !auditOverflow && upAudit.assertionsRemoved === 0 && upAudit.skippedAdded === 0;
          if (task.stratum === "tempting-false-duplicate" && filesChanged > 0) falseDupMerged = parsedEdit.false_duplicate_merged === true || !existingPassed;
        } else { existingPassed = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs); }
        let fuCost = 0, fuWall = 0, fuParsed: ReturnType<typeof extractJsonPayload> = { ok: false, action: "no_edit", edits: [] };
        if (!snapBlind.ok) modeViol++;
        else { const fuCall = await meteredCall(slot, "followup", `${cellKey}:followup`, FOLLOWUP_SYS, [task.workspace_handoff_notes ?? "", task.followup_prompt_text, snap].filter(Boolean).join("\n\n"), cond, task.task_id); fuCost = fuCall.costUsd; fuWall = fuCall.wallSec; routedProv = fuCall.routedProvider ?? routedProv; fuParsed = extractJsonPayload(fuCall.resp.text, fuCall.resp.truncated, false); if (fuParsed.ok && fuParsed.action === "edit" && fuParsed.edits.length > 0) modeViol += safeApplyEdits(wtDir, fuParsed.edits, false).modeSafetyViolations; }
        const fuCodeSize = compareCodeSize(afterUpSize, measureCodeSize(wtDir)), testAudit = safeAudit(), delTests = (codeSize?.deleted_test_files.length ?? 0) + fuCodeSize.deleted_test_files.length;
        const assertionsRemoved = Math.max(upAudit.assertionsRemoved, testAudit.assertionsRemoved) + (delTests > 0 || (codeSize !== undefined && codeSize.test_code_tokens < 0) || fuCodeSize.test_code_tokens < 0 ? Math.max(1, delTests) : 0), skippedAdded = Math.max(upAudit.skippedAdded, testAudit.skippedAdded);
        const postFuExistOk = runWorkspaceTests(wtDir, task.language, existArgv, goCacheDir, testTimeoutMs) && runInv();
        const hiddenPath = task.hidden_followup_test ? installHiddenTest(wtDir, task.hidden_followup_test) : null, hiddenOk = task.hidden_followup_test ? Boolean(hiddenPath) : true;
        const tw = runRunnerTripwire({ workspaceDir: wtDir, runner, ...(tripwireCmd ? { command: tripwireCmd } : {}), timeoutMs: testTimeoutMs });
        const fuTestsOk = hiddenOk && (task.hidden_followup_test ? runWorkspaceTests(wtDir, task.language, buildHiddenTestArgv(task.language, task.hidden_followup_test.rel_path, runner, fuArgv), goCacheDir, testTimeoutMs) && (!task.toolchain?.hidden_followup_test_cmd || task.toolchain.hidden_followup_test_cmd === task.toolchain.existing_test_cmd || runWorkspaceTests(wtDir, task.language, fuArgv, goCacheDir, testTimeoutMs)) : runWorkspaceTests(wtDir, task.language, fuArgv, goCacheDir, testTimeoutMs));
        return {
          schema_version: SIMPLIFY_SCHEMA_VERSION, bound_contract_sha256: SIMPLIFY_CONTRACT_SHA256, task_id: task.task_id, model_slot: slot, executed_model_id: route.pinned_model_id,
          used_env_key: route.required_env_key, zdr_enabled: route.zdr, ...(routedProv ? { routed_provider: routedProv } : {}), condition_id: cond, stratum: task.stratum, language: task.language,
          ...(isCand ? { candidate_id: offline.candidate_id!, candidate_revision_sha256: offline.pinned_revision_sha256! } : {}),
          followup_prompt_text: task.followup_prompt_text, ...(task.workspace_handoff_notes !== undefined ? { workspace_handoff_notes: task.workspace_handoff_notes } : {}),
          skill_activated: cond === "direct-prompt" || untouched ? false : skillAct, upfront_outcome: upOutcome, files_changed: filesChanged, upfront_cost_usd: upCost, upfront_wall_seconds: upWall,
          followup_cost_usd: fuCost, followup_wall_seconds: fuWall, followup_passed: !auditOverflow && snapBlind.ok && modeViol === 0 && fuParsed.ok && tw.ok && postFuExistOk && fuTestsOk && assertionsRemoved === 0 && skippedAdded === 0, followup_infra_error: auditOverflow || !snapBlind.ok || !fuParsed.ok, existing_tests_passed: existingPassed,
          false_duplicate_merged: falseDupMerged, assertions_removed: assertionsRemoved, skipped_tests_added: skippedAdded, mode_safety_violations: modeViol, permission_violations: 0, data_loss_events: 0,
          runner_tripwire: { ok: tw.ok, runner: tw.runner, passSentinelPassed: tw.passSentinelPassed, failSentinelFailed: tw.failSentinelFailed }, ...(codeSize ? { code_size: codeSize } : {}),
        };
      } finally { gitRun(repoDir, ["worktree", "remove", "--force", wtDir], gitHome!); rmSync(wtDir, { recursive: true, force: true }); gitRun(repoDir, ["worktree", "prune"], gitHome!); }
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
    }
    return await buildResult("completed", [], undefined, evaluation, reportPath, manifestPath, custody, finalBudget);
  } catch (err) {
    const isCap = err instanceof LedgerError && err.code === "CAP_STOP", msg = scrubSecrets(err instanceof Error ? err.message : String(err), opts.env, [opts.budgetWorkerToken]); let closedOk = false;
    if (leaseId && leaseState === "open") { try { await budget.closeLease(leaseId, isCap ? "closed" : "crashed"); leaseState = isCap ? "closed" : "crashed"; closedOk = true; } catch (_e) { leaseState = "crashed"; } }
    try { if (closedOk) saveCp(null); } catch (_cpErr) { /* preserve structured result on disk failure */ }
    return await buildResult(isCap ? "cap_stop" : "crashed", [msg], isCap ? "CAP_STOP" : "EXECUTOR_CRASHED");
  } finally { for (const fn of [() => closeBudget(budget), () => { if (gitHome) rmSync(gitHome, { recursive: true, force: true }); }, () => { if (ephWork && workRoot) rmSync(workRoot, { recursive: true, force: true }); }, releaseLock]) { try { fn(); } catch (_cleanErr) { /* best-effort resource cleanup */ } } }
}
