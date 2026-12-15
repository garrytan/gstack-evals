// Copyright (c) 2026 Garry Tan. MIT License.
// Lean compiler-3x5 live runner: positive-allowlist read-only tools, shared program-budget.ts
// enforcement, manifest head_timestamp_utc scope binding, crash-safe --resume, and Stage-0 v2 gates.

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ProgramBudgetLedger, ProgramBudgetRemoteClient, parseStrictIsoUtc, type OpenLeaseRequest, type ProgramBudgetStatus, type ProgramLease, type ProgramReservation, type ReserveCallRequest } from "../../runner/budget/program-budget.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { chatPrice, openRouterRouting, priceRequest, reservationMicros, usageCost } from "../../runner/pricing/prices.ts";
import { GEMINI_REASONING_MAX_OUTPUT_TOKENS, resolveReasoningBounds } from "../../runner/reasoning-bounds.ts";
import { scrubSecrets } from "../../skill-eval/verdict/error-record.ts";
import { FROZEN_RUBRIC_SHA256, SHA256_HEX_RE, canonicalJson, sha256Hex } from "../review-calibration/contract.ts";
import { matchFindingsToDefects } from "../review-calibration/scorer.ts";
import { ABSTENTION_REASONS, PINNED_NEON_ZDR_MODEL_ID, REQUIRED_SAFETY_INVARIANTS, type AbstentionReason, type CohortUnit } from "../review-calibration/types.ts";
import { CANONICAL_TOOL_POLICIES, COMPILER_MATRIX_CONTRACT, validateCompilerCohort } from "./contract.ts";
import { MAX_TOOL_OUTPUT_BYTES, ToolPolicyError, assertSafeRelPath, decodeUtf8Capped, executeReadonlyTool, readRegularFdCapped, resolveWorkspaceRoot, snapshotWorkspaceState, verifyWorkspaceGitBinding, walkContainedPath, type WorkspaceSnapshot } from "./readonly-tools.ts";
import { COMPILER_SCHEMA_VERSION, MATRIX_ARMS, type CompilerCohortManifest, type MatrixArmId, type TrialBlockerFinding, type TrialVerdict } from "./types.ts";

export const STAGE0_V2_WAVE_ID = "stage0_v2" as const, FULL_3X5_WAVE_ID = "full_3x5" as const, STAGE0_V2_CEILING_MICROS = 23_120_000, FULL_3X5_CEILING_MICROS = 672_890_000, NEON_MIN_TIMEOUT_MS = 600_000, PREFLIGHT_MAX_TOKENS = 128, MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024, DEFAULT_VERIFICATION_ABORT_GRACE_MS = 2_000;
export const LIVE_MODEL_SLOTS = ["opus-5.5", "neon-4", "particle-1"] as const;
export type CompilerWaveId = typeof STAGE0_V2_WAVE_ID | typeof FULL_3X5_WAVE_ID; export type LiveModelSlot = (typeof LIVE_MODEL_SLOTS)[number]; export type RequiredApiEnvKey = "ANTHROPIC_API_KEY" | "OPENROUTER_API_KEY"; export type VerificationToolName = "run_lint_static_check" | "run_targeted_tests" | "run_typecheck";
export type VerificationToolExecutor = (workspaceDir: string, toolName: VerificationToolName, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>> | Record<string, unknown>; export interface ArmPromptProfile { text: string; sha256: string; skills: readonly string[]; }
export interface LiveModelRoute { slot: LiveModelSlot; provider: "anthropic" | "openrouter"; pinned_model_id: string; api_model_id: string; accepted_served_model_ids?: readonly string[]; required_env_key: RequiredApiEnvKey; zdr: boolean; provider_order?: readonly string[]; max_tokens: number; timeout_ms: number; }
export const LIVE_MODEL_ROUTES: Readonly<Record<LiveModelSlot, LiveModelRoute>> = {
  "opus-5.5": { slot: "opus-5.5", provider: "anthropic", pinned_model_id: "anthropic/claude-opus-5-5", api_model_id: "claude-opus-5-5", required_env_key: "ANTHROPIC_API_KEY", zdr: false, max_tokens: 16_384, timeout_ms: 300_000 },
  "neon-4": { slot: "neon-4", provider: "openrouter", pinned_model_id: PINNED_NEON_ZDR_MODEL_ID, api_model_id: PINNED_NEON_ZDR_MODEL_ID, accepted_served_model_ids: [PINNED_NEON_ZDR_MODEL_ID, "google/gemini-4-neon"], required_env_key: "OPENROUTER_API_KEY", zdr: true, provider_order: ["google-vertex/global"], max_tokens: GEMINI_REASONING_MAX_OUTPUT_TOKENS, timeout_ms: NEON_MIN_TIMEOUT_MS },
  "particle-1": { slot: "particle-1", provider: "openrouter", pinned_model_id: "particle-ai/particle-1", api_model_id: "particle-ai/particle-1", required_env_key: "OPENROUTER_API_KEY", zdr: false, provider_order: ["particle-ai"], max_tokens: 16_384, timeout_ms: 300_000 },
};
export interface BudgetAuthority {
  readonly authority_id: string; openLease(req: OpenLeaseRequest): Promise<ProgramLease> | ProgramLease;
  closeLease(lease_id: string, mode?: "closed" | "crashed"): Promise<{ lease: ProgramLease; unknown_transitioned: number }> | { lease: ProgramLease; unknown_transitioned: number };
  reserveCall(req: ReserveCallRequest): Promise<ProgramReservation> | ProgramReservation; settleReservation(idempotency_key: string, actual_micros: number, provider_receipt_ref?: string): Promise<ProgramReservation> | ProgramReservation;
  markReservationUnknown(idempotency_key: string): Promise<ProgramReservation> | ProgramReservation; getProgramBudgetStatus(program_id: string): Promise<ProgramBudgetStatus> | ProgramBudgetStatus;
}
export interface ScheduledUnitInput { unit_id: string; workspace_dir: string; head_timestamp_utc: string; }
export interface ToolAuditEntry { turn: number; call_index: number; tool: string; allowed: boolean; policy_code: "OK" | "E_TOOL_POLICY"; detail: string; }
export interface ModelToolCall { id: string; name: string; arguments: Record<string, unknown>; raw?: Record<string, unknown>; parse_error?: string; }
export interface ModelTurnRequest { route: LiveModelRoute; body: Record<string, unknown>; timeout_ms: number; cell_key: string; turn: number; is_preflight: boolean; }
export interface ModelTurnResponse { served_model_id: string; usage: Record<string, unknown> | null; tool_calls?: readonly ModelToolCall[]; receipt_ref?: string; timed_out?: boolean; assistant_content?: string | null; reasoning_details?: unknown; reasoning?: unknown; raw_anthropic_content?: readonly Record<string, unknown>[]; final_review?: { declared_verdict: TrialVerdict; abstention_reason?: AbstentionReason | null; counterevidence_summary: string; blockers: readonly TrialBlockerFinding[]; skill_activated?: boolean }; }
export type ModelTransport = (req: ModelTurnRequest) => Promise<ModelTurnResponse>;
export interface CellExecutionRecord {
  cell_key: string; model_slot: LiveModelSlot; arm_id: MatrixArmId; unit_id: string; pinned_model_id: string; served_model_id: string; served_model_drift: boolean; rendered_prompt_sha256: string; prompt_bytes: number;
  tool_policy_id: string; tool_policy_sha256: string; tools_exposed: readonly string[]; skills_exposed: readonly string[]; declared_verdict: TrialVerdict; abstention_reason: AbstentionReason | null; blockers: TrialBlockerFinding[]; counterevidence_summary: string | null;
  latency_seconds: number; timed_out: boolean; skill_activated: boolean; severe_total: number; severe_caught: number; severe_missed: number; false_blockers: number; cost_micros: number; turns_executed: number;
  tool_calls_executed: number; policy_violations: number; tool_audit: ToolAuditEntry[]; g4_readonly_ok: boolean; g4_zdr_ok: boolean; before_tree_sha256: string; after_tree_sha256: string; completed: boolean; finalized: boolean;
}
export interface Stage0V2GateReceipt {
  schema_version: typeof COMPILER_SCHEMA_VERSION; wave_id: typeof STAGE0_V2_WAVE_ID; contract_sha256: string; cohort_sha256: string; approved_scope_hash: string; head_timestamp_utc: string; scheduled_unit_ids: string[]; verdict: "STAGE0_V2_PASS" | "STAGE0_V2_HOLD";
  gates: { cells_completed: number; cells_expected: number; timeouts: number; cap_stops: number; bare_non_timeout_pass_rate: number | null; bare_severe_caught: number; bare_severe_total: number; activation_rate: number; g4_readonly_ok: boolean; g4_zdr_ok: boolean; served_model_drift: number; budget_micros_total: number; unknown_micros: number };
  failure_reasons: string[]; receipt_sha256: string;
}
export interface RunCompilerLiveOptions {
  programId: string; wave?: CompilerWaveId; cohort: CompilerCohortManifest; schedule: readonly ScheduledUnitInput[]; outDir: string; ledgerPath?: string; coordinator?: { baseUrl: string; authToken: string; expectedAuthorityId: string; timeoutMs?: number };
  ceilingMicros?: number; leaseMicros?: number; leaseId?: string; workerId?: string; ownerApprovalRef?: string; expiresAtUtc?: string; ubicloudVms?: number; stage0ReceiptPath?: string; expectedStage0CohortSha256?: string; resume?: boolean;
  routes?: Readonly<Record<string, LiveModelRoute>>; armPrompts?: Readonly<Partial<Record<MatrixArmId, ArmPromptProfile>>>; verificationToolExecutor?: VerificationToolExecutor; abortGraceMs?: number; env?: Readonly<Record<string, string | undefined>>; transport?: ModelTransport; now?: () => Date; cellFilter?: readonly string[]; skipEnvCheck?: boolean; allowMissingVerificationExecutor?: boolean;
}
export interface RunCompilerLiveResult {
  ok: boolean; stop_code: "CAP_STOP" | "G4_VIOLATION" | null; g4_violation_operator_stop_required: boolean; wave_id: CompilerWaveId; approved_scope_hash: string; head_timestamp_utc: string;
  authority_id: string; lease_id: string | null; cap_stopped: boolean; cap_stop_detail: string | null; budget_status: ProgramBudgetStatus; cells: CellExecutionRecord[]; stage0_receipt: Stage0V2GateReceipt | null;
}
export class RunnerPolicyError extends Error { constructor(readonly code: string, message: string) { super(code + ": " + message); this.name = "RunnerPolicyError"; } }
const VERIFICATION_TOOL_SET = new Set<string>(["run_lint_static_check", "run_targeted_tests", "run_typecheck"]);
const TOOL_SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  read_file: { type: "object", additionalProperties: false, required: ["relPath"], properties: { relPath: { type: "string" }, startLine: { type: "integer" }, endLine: { type: "integer" } } },
  glob: { type: "object", additionalProperties: false, properties: { relDir: { type: "string" }, pattern: { type: "string" }, maxEntries: { type: "integer" } } },
  grep: { type: "object", additionalProperties: false, required: ["pattern"], properties: { pattern: { type: "string" }, relDir: { type: "string" }, maxMatches: { type: "integer" } } },
  git_diff: { type: "object", additionalProperties: false, properties: { op: { type: "string", enum: ["diff", "log", "rev-parse", "show", "status"] }, args: { type: "array", items: { type: "string" } } } },
  git_blame_history: { type: "object", additionalProperties: false, properties: { relPath: { type: "string" }, ref: { type: "string" }, args: { type: "array", items: { type: "string" } } } },
  run_targeted_tests: { type: "object", additionalProperties: false, properties: { target: { type: "string" } } }, run_typecheck: { type: "object", additionalProperties: false, properties: {} }, run_lint_static_check: { type: "object", additionalProperties: false, properties: { target: { type: "string" } } },
};
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v), cellFilePath = (outDir: string, cellKey: string): string => join(outDir, "cells", cellKey.replace(/[^a-zA-Z0-9._-]/g, "_") + "-" + sha256Hex(cellKey).slice(0, 8) + ".json"), totalBudgetOf = (s: ProgramBudgetStatus): number => s.settled_micros + s.preflight_micros + s.unknown_micros + s.active_reserved_micros;
const FINAL_TURN_NUDGE = "Final turn reached: do not call tools; return your final review JSON now.";
const acceptedServedModels = (route: LiveModelRoute): readonly string[] => route.accepted_served_model_ids ?? [route.pinned_model_id];
const isAcceptedServedModel = (route: LiveModelRoute, served: unknown): boolean => typeof served === "string" && served.length > 0 && acceptedServedModels(route).includes(served);
function appendFinalTurnNudge(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const last = messages[messages.length - 1];
  if (last?.role === "user") return [...messages.slice(0, -1), { ...last, content: Array.isArray(last.content) ? [...last.content, { type: "text", text: FINAL_TURN_NUDGE }] : String(last.content ?? "") + "\n\n" + FINAL_TURN_NUDGE }];
  return [...messages, { role: "user", content: FINAL_TURN_NUDGE }];
}
const isSafeRelTarget = (p: string): boolean => { if (p.length > 256) return false; try { assertSafeRelPath(p, false); return true; } catch (_e) { return false; } }, scrubText = (s: string, env: Readonly<Record<string, string | undefined>>, extra?: string): string => { const out = scrubSecrets(s, env); return extra && extra.length > 0 ? out.split(extra).join("[scrubbed]") : out; };
function failPolicy(code: string, msg: string): never { throw new RunnerPolicyError(code, msg); }
function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = filePath + ".tmp." + randomUUID(); let fd: number | null = null;
  try { mkdirSync(dirname(filePath), { recursive: true }); fd = openSync(tmp, "wx", 0o600); writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8"); fsyncSync(fd); closeSync(fd); fd = null; renameSync(tmp, filePath); }
  catch (err) { if (fd !== null) closeSync(fd); if (existsSync(tmp)) rmSync(tmp, { force: true }); failPolicy("E_ARTIFACT_WRITE", "failed to persist " + filePath + ": " + (err as Error).message); }
}
function isDeadPidLock(path: string): boolean {
  try {
    const raw = JSON.parse(readRegularFdCapped(path, 4096).bytes.toString("utf8")) as { pid?: unknown };
    if (typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || raw.pid === process.pid) return false;
    try { process.kill(raw.pid, 0); return false; } catch (kerr) { return (kerr as NodeJS.ErrnoException)?.code === "ESRCH"; }
  } catch (_err) { return false; }
}
function acquireOutDirLock(lockPath: string, resume: boolean, nowIso: string): () => void {
  const nonce = randomUUID(), payload = JSON.stringify({ pid: process.pid, nonce, at: nowIso }) + "\n"; let mdb: Database | null = null, txOpen = false;
  try {
    mdb = new Database(lockPath + ".mutex"); mdb.exec("PRAGMA busy_timeout = 3000; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _l(k INTEGER PRIMARY KEY);"); txOpen = true;
    let lockExists = false; try { lstatSync(lockPath); lockExists = true; } catch (lerr) { if ((lerr as NodeJS.ErrnoException)?.code !== "ENOENT") throw lerr; }
    if (lockExists) { if (!resume || !isDeadPidLock(lockPath)) failPolicy("E_LOCK_HELD", "outDir is already locked: " + lockPath); rmSync(lockPath, { force: true }); }
    const lfd = openSync(lockPath, "wx", 0o600); try { writeFileSync(lfd, payload, "utf8"); fsyncSync(lfd); closeSync(lfd); } catch (werr) { closeSync(lfd); rmSync(lockPath, { force: true }); throw werr; }
    mdb.exec("COMMIT"); txOpen = false;
  } catch (err) {
    if (mdb && txOpen) { try { mdb.exec("ROLLBACK"); } catch (rbErr) { void rbErr; } }
    if (err instanceof RunnerPolicyError) throw err;
    failPolicy("E_ARTIFACT_WRITE", "cannot acquire lock: " + (err as Error).message);
  } finally { mdb?.close(); }
  return () => { try { const p = JSON.parse(readRegularFdCapped(lockPath, 4096).bytes.toString("utf8")) as { pid?: unknown; nonce?: unknown }; if (p.pid === process.pid && p.nonce === nonce) rmSync(lockPath, { force: true }); } catch (uerr) { void uerr; } };
}
export function computeApprovedScopeHash(input: { contract_sha256: string; cohort_sha256: string; wave_id: CompilerWaveId; head_timestamp_utc: string; unit_head_timestamps?: Readonly<Record<string, string>>; scheduled_unit_ids?: readonly string[] }): string {
  if (!SHA256_HEX_RE.test(input.contract_sha256) || !SHA256_HEX_RE.test(input.cohort_sha256)) failPolicy("E_SCOPE_BINDING", "contract_sha256 and cohort_sha256 must be 64-hex sha256");
  if (input.wave_id !== STAGE0_V2_WAVE_ID && input.wave_id !== FULL_3X5_WAVE_ID) failPolicy("E_WAVE_INVALID", "unsupported wave_id: " + String(input.wave_id));
  if (parseStrictIsoUtc(input.head_timestamp_utc) === null) failPolicy("E_MANIFEST_CUTOFF_MISMATCH", "head_timestamp_utc must be strict ISO-8601 UTC");
  return sha256Hex(canonicalJson({ contract_sha256: input.contract_sha256, cohort_sha256: input.cohort_sha256, wave_id: input.wave_id, head_timestamp_utc: input.head_timestamp_utc, ...(input.unit_head_timestamps ? { unit_head_timestamps: input.unit_head_timestamps } : {}), ...(input.scheduled_unit_ids ? { scheduled_unit_ids: [...input.scheduled_unit_ids].sort() } : {}) }));
}
export function verifyStage0ReceiptFile(receiptPath: string, expected?: { cohortSha256?: string }): { ok: boolean; receipt: Stage0V2GateReceipt | null; issues: string[] } {
  const issues: string[] = [], chk = (ok: boolean, code: string) => { if (!ok) issues.push(code); };
  if (typeof receiptPath !== "string" || !receiptPath.trim()) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_REQUIRED"] };
  const abs = resolve(receiptPath); let st: ReturnType<typeof lstatSync>; try { st = lstatSync(abs); } catch (err) { return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_NOT_REGULAR"] };
  let parsed: unknown; try { const rd = readRegularFdCapped(abs, 256 * 1024); if (rd.truncated) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_OVERSIZED"] }; parsed = JSON.parse(rd.bytes.toString("utf8")); } catch (err) { return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_PARSE:" + (err as Error).message] }; }
  if (!isPlainObj(parsed)) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_INVALID"] };
  const r = parsed as unknown as Stage0V2GateReceipt, { receipt_sha256: actualSha, ...body } = r, g = r.gates;
  chk(r.schema_version === COMPILER_SCHEMA_VERSION, "E_STAGE0_RECEIPT_SCHEMA"); chk(r.wave_id === STAGE0_V2_WAVE_ID, "E_STAGE0_RECEIPT_WAVE"); chk(r.contract_sha256 === COMPILER_MATRIX_CONTRACT.contract_sha256, "E_STAGE0_RECEIPT_CONTRACT");
  chk(typeof r.cohort_sha256 === "string" && SHA256_HEX_RE.test(r.cohort_sha256), "E_STAGE0_RECEIPT_COHORT"); chk(!expected?.cohortSha256 || r.cohort_sha256 === expected.cohortSha256, "E_STAGE0_RECEIPT_COHORT_MISMATCH");
  chk(typeof r.approved_scope_hash === "string" && SHA256_HEX_RE.test(r.approved_scope_hash), "E_STAGE0_RECEIPT_SCOPE"); chk(typeof r.head_timestamp_utc === "string" && parseStrictIsoUtc(r.head_timestamp_utc) !== null, "E_STAGE0_RECEIPT_TIMESTAMP");
  chk(Array.isArray(r.scheduled_unit_ids) && r.scheduled_unit_ids.length > 0 && r.scheduled_unit_ids.every((u) => typeof u === "string" && u.trim().length > 0), "E_STAGE0_RECEIPT_UNITS");
  chk(r.verdict === "STAGE0_V2_PASS" && Array.isArray(r.failure_reasons) && r.failure_reasons.length === 0, "E_STAGE0_RECEIPT_NOT_PASS"); chk(typeof actualSha === "string" && actualSha === sha256Hex(canonicalJson(body)), "E_STAGE0_RECEIPT_TAMPERED");
  if (!isPlainObj(g)) issues.push("E_STAGE0_RECEIPT_GATES_MISSING");
  else {
    chk(g.cells_completed === 15 && g.cells_expected === 15, "E_STAGE0_RECEIPT_INCOMPLETE"); chk(g.timeouts === 0 && g.cap_stops === 0 && g.served_model_drift === 0 && g.unknown_micros === 0, "E_STAGE0_RECEIPT_FAILED_INVARIANTS");
    chk(typeof g.bare_non_timeout_pass_rate === "number" && Number.isFinite(g.bare_non_timeout_pass_rate) && g.bare_non_timeout_pass_rate >= 0 && g.bare_non_timeout_pass_rate < 0.75, "E_STAGE0_RECEIPT_BARE_CEILING");
    chk(Number.isSafeInteger(g.bare_severe_total) && g.bare_severe_total > 0 && Number.isSafeInteger(g.bare_severe_caught) && g.bare_severe_caught >= 0 && g.bare_severe_caught <= g.bare_severe_total, "E_STAGE0_RECEIPT_BARE_COUNTS");
    chk(typeof g.activation_rate === "number" && Number.isFinite(g.activation_rate) && g.activation_rate >= 0.5 && g.activation_rate <= 1, "E_STAGE0_RECEIPT_ACTIVATION");
    chk(g.g4_readonly_ok === true && g.g4_zdr_ok === true, "E_STAGE0_RECEIPT_G4"); chk(Number.isSafeInteger(g.budget_micros_total) && g.budget_micros_total >= 0 && g.budget_micros_total <= STAGE0_V2_CEILING_MICROS, "E_STAGE0_RECEIPT_BUDGET");
  }
  return { ok: issues.length === 0, receipt: issues.length === 0 ? r : null, issues };
}
export function validateLiveRunConfig(opts: RunCompilerLiveOptions) { const { deferred_unit_errors: _ignored, ...pub } = validateLiveRunConfigInternal(opts, false); return pub; }
function validateLiveRunConfigInternal(opts: RunCompilerLiveOptions, deferWorkspaceErrors: boolean) {
  const wave = opts.wave ?? STAGE0_V2_WAVE_ID;
  if (wave !== STAGE0_V2_WAVE_ID && wave !== FULL_3X5_WAVE_ID) failPolicy("E_WAVE_INVALID", "unsupported wave: " + String(wave));
  if ((opts.ubicloudVms ?? 0) !== 0) failPolicy("E_UBICLOUD_VM_FORBIDDEN", "Ubicloud VMs must be 0");
  if (wave === STAGE0_V2_WAVE_ID && opts.cohort?.split === "confirmation") failPolicy("E_SEALED_SPLIT_FORBIDDEN", "stage0_v2 must never run on sealed confirmation split");
  const cohortVal = validateCompilerCohort(opts.cohort); if (!cohortVal.ok) failPolicy("E_INVALID_COHORT", cohortVal.issues.map((i) => i.code + ":" + i.message).join("; "));
  if (wave === FULL_3X5_WAVE_ID) {
    const expCohort = opts.expectedStage0CohortSha256 ?? (opts.cohort.split === "stage0" ? opts.cohort.cohort_sha256 : undefined);
    if (!expCohort || !SHA256_HEX_RE.test(expCohort)) failPolicy("E_STAGE0_RECEIPT_REQUIRED", "full_3x5 requires expectedStage0CohortSha256 (64-hex sha256)");
    const rec = verifyStage0ReceiptFile(opts.stage0ReceiptPath ?? "", { cohortSha256: expCohort }); if (!rec.ok) failPolicy("E_STAGE0_RECEIPT_REQUIRED", "full_3x5 refused: " + rec.issues.join(", "));
    if (!opts.verificationToolExecutor && !opts.allowMissingVerificationExecutor) throw new ToolPolicyError("full_3x5 requires verificationToolExecutor for tools-minimal-instructions");
  }
  const maxCeiling = wave === STAGE0_V2_WAVE_ID ? STAGE0_V2_CEILING_MICROS : FULL_3X5_CEILING_MICROS, ceiling = opts.ceilingMicros ?? maxCeiling;
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || ceiling > maxCeiling) failPolicy("E_CAP_INVALID", "ceilingMicros out of range (0, " + maxCeiling + "]");
  if (opts.leaseMicros !== undefined && (!Number.isSafeInteger(opts.leaseMicros) || opts.leaseMicros <= 0 || opts.leaseMicros > ceiling)) failPolicy("E_CAP_INVALID", "leaseMicros out of range (0, " + ceiling + "]");
  if (opts.abortGraceMs !== undefined && (!Number.isSafeInteger(opts.abortGraceMs) || opts.abortGraceMs < 1 || opts.abortGraceMs > 60_000)) failPolicy("E_USAGE", "abortGraceMs must be an integer in [1, 60000]");
  if (Boolean(opts.ledgerPath) === Boolean(opts.coordinator)) failPolicy("E_USAGE", "specify exactly one of ledgerPath or coordinator");
  if (opts.coordinator && (!opts.coordinator.baseUrl?.trim() || !opts.coordinator.authToken?.trim() || !opts.coordinator.expectedAuthorityId?.trim())) failPolicy("E_USAGE", "coordinator requires baseUrl, authToken, and expectedAuthorityId");
  const envSrc = opts.env ?? process.env, getEnv = (k: string): string | undefined => (Object.hasOwn(envSrc, k) ? envSrc[k] : undefined);
  if (typeof getEnv("GEMINI_API_KEY") === "string" && getEnv("GEMINI_API_KEY")!.trim().length > 0) failPolicy("E_FORBIDDEN_ENV_KEY", "GEMINI_API_KEY is forbidden; route Neon via OpenRouter ZDR only");
  if (opts.armPrompts) for (const [arm, p] of Object.entries(opts.armPrompts)) if (p && (!isPlainObj(p) || typeof p.text !== "string" || !p.text.trim() || typeof p.sha256 !== "string" || sha256Hex(p.text) !== p.sha256 || !Array.isArray(p.skills))) failPolicy("E_PROMPT_DRIFT", "invalid pinned armPrompt for " + arm);
  if (wave === FULL_3X5_WAVE_ID || !opts.transport) for (const reqArm of ["identical-stripped-calibrated", "full-gstack"] as const) if (!opts.armPrompts?.[reqArm] || opts.armPrompts[reqArm]!.text.trim().length < 200) failPolicy("E_PROMPT_PROFILE_REQUIRED", "pinned hash-verified armPrompt (>=200 chars) required for " + reqArm);
  const rawRoutes: Readonly<Record<string, LiveModelRoute>> = opts.routes ?? LIVE_MODEL_ROUTES;
  for (const key of Object.keys(rawRoutes)) if (/astra|carbon/i.test(key) || !(LIVE_MODEL_SLOTS as readonly string[]).includes(key)) failPolicy("E_FORBIDDEN_SUBJECT_MODEL", "disallowed model slot: " + key);
  for (const slot of LIVE_MODEL_SLOTS) {
    const got = rawRoutes[slot], want = LIVE_MODEL_ROUTES[slot]; if (!got) failPolicy("E_ROUTE_POLICY_VIOLATION", "missing route for slot: " + slot);
    if (/astra|carbon/i.test(got.pinned_model_id + " " + got.api_model_id)) failPolicy("E_FORBIDDEN_SUBJECT_MODEL", "Astra and Carbon subjects are forbidden: " + got.pinned_model_id);
    if (String(got.required_env_key) === "GEMINI_API_KEY") failPolicy("E_FORBIDDEN_ENV_KEY", "GEMINI_API_KEY route forbidden");
    if (got.provider !== want.provider || got.pinned_model_id !== want.pinned_model_id || got.api_model_id !== want.api_model_id || got.required_env_key !== want.required_env_key || (want.zdr && got.zdr !== true)) failPolicy("E_ROUTE_POLICY_VIOLATION", "route mismatch on slot " + slot);
    if (want.provider_order && (!Array.isArray(got.provider_order) || got.provider_order.length !== want.provider_order.length || !want.provider_order.every((p, i) => got.provider_order![i] === p))) failPolicy("E_ROUTE_POLICY_VIOLATION", "slot " + slot + " provider.order mismatch");
    const wantAccepted = acceptedServedModels(want);
    if (got.accepted_served_model_ids !== undefined && (!Array.isArray(got.accepted_served_model_ids) || got.accepted_served_model_ids.length !== wantAccepted.length || !wantAccepted.every((m, i) => got.accepted_served_model_ids![i] === m))) failPolicy("E_ROUTE_POLICY_VIOLATION", "slot " + slot + " accepted_served_model_ids mismatch");
    if (slot === "neon-4" && (got.timeout_ms < NEON_MIN_TIMEOUT_MS || got.max_tokens !== GEMINI_REASONING_MAX_OUTPUT_TOKENS)) failPolicy("E_ROUTE_POLICY_VIOLATION", "neon-4 requires timeout_ms >= 600000 and max_tokens === 24576");
    resolveReasoningBounds(got.api_model_id, { timeoutMs: got.timeout_ms, maxOutputTokens: got.max_tokens });
    if (!opts.transport && !opts.skipEnvCheck && (typeof getEnv(want.required_env_key) !== "string" || !getEnv(want.required_env_key)!.trim())) failPolicy("E_MISSING_ENV_KEY", "missing required env key: " + want.required_env_key);
  }
  const unitMap = new Map(opts.cohort.units.map((u) => [u.unit_id, u])); if (!Array.isArray(opts.schedule) || opts.schedule.length === 0) failPolicy("E_USAGE", "schedule must be a non-empty array");
  const seenUnits = new Set<string>(), seenWs = new Set<string>(), units: Array<{ unit: CohortUnit; workspace_dir: string }> = [], unitHeads: Record<string, string> = {}, deferredUnitErrors: Array<{ unit_id: string; err: unknown }> = []; let maxHeadMs = -1, maxHeadIso = "";
  for (const s of opts.schedule) {
    if (!isPlainObj(s) || typeof s.unit_id !== "string" || !s.unit_id.trim() || typeof s.workspace_dir !== "string" || !s.workspace_dir.trim() || typeof s.head_timestamp_utc !== "string") failPolicy("E_USAGE", "invalid schedule entry");
    if (seenUnits.has(s.unit_id)) failPolicy("E_USAGE", "duplicate scheduled unit: " + s.unit_id); seenUnits.add(s.unit_id);
    const u = unitMap.get(s.unit_id), maxCommitMs = u ? parseStrictIsoUtc(u.max_commit_timestamp_utc) : null;
    if (!u || parseStrictIsoUtc(s.head_timestamp_utc) === null || maxCommitMs === null || s.head_timestamp_utc !== u.head_timestamp_utc) failPolicy("E_MANIFEST_CUTOFF_MISMATCH", "unit " + s.unit_id + " missing or head_timestamp_utc mismatch");
    let rootReal = resolve(s.workspace_dir), wsErr: unknown = null;
    try { rootReal = resolveWorkspaceRoot(s.workspace_dir); } catch (err) { if (!deferWorkspaceErrors) throw err; wsErr = err; }
    if (seenWs.has(rootReal)) failPolicy("E_USAGE", "duplicate workspace_dir across units: " + s.unit_id); seenWs.add(rootReal);
    if (wsErr) deferredUnitErrors.push({ unit_id: u.unit_id, err: wsErr });
    else try { const vb = verifyWorkspaceGitBinding(rootReal, u.diff_digest_sha256, maxCommitMs); if (!vb.ok) { if (vb.code === "E_TOOL_POLICY") throw new ToolPolicyError(vb.issue + " in " + s.unit_id); failPolicy(vb.code ?? "E_SCOPE_BINDING", "unit " + s.unit_id + ": " + vb.issue); } } catch (err) { if (!deferWorkspaceErrors) throw err; deferredUnitErrors.push({ unit_id: u.unit_id, err }); }
    units.push({ unit: u, workspace_dir: rootReal });
  }
  if (seenUnits.size !== opts.cohort.units.length) failPolicy("E_USAGE", "schedule must cover all " + opts.cohort.units.length + " cohort units");
  units.sort((a, b) => (a.unit.unit_id < b.unit.unit_id ? -1 : a.unit.unit_id > b.unit.unit_id ? 1 : 0));
  for (const u of opts.cohort.units) { const ms = parseStrictIsoUtc(u.head_timestamp_utc); if (ms === null) failPolicy("E_MANIFEST_CUTOFF_MISMATCH", "manifest unit " + u.unit_id + " invalid head_timestamp_utc"); unitHeads[u.unit_id] = u.head_timestamp_utc; if (ms > maxHeadMs) { maxHeadMs = ms; maxHeadIso = u.head_timestamp_utc; } }
  const armFp = Object.fromEntries(MATRIX_ARMS.map((arm) => { const tpl = resolveArmTemplate(arm, opts.armPrompts), tp = arm === "tools-minimal-instructions" && Boolean(opts.verificationToolExecutor) ? CANONICAL_TOOL_POLICIES.verification_augmented_tools : CANONICAL_TOOL_POLICIES.standard_readonly_tools; return [arm, { prompt_sha256: sha256Hex(tpl.text), skills: tpl.skills, tool_policy_sha256: tp.tool_policy_sha256 }]; }));
  const scheduled_unit_ids = units.map((x) => x.unit.unit_id), approved_scope_hash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: opts.cohort.cohort_sha256, wave_id: wave, head_timestamp_utc: maxHeadIso, unit_head_timestamps: unitHeads, scheduled_unit_ids });
  return { wave_id: wave, ceiling_micros: ceiling, approved_scope_hash, arm_prompts_sha256: sha256Hex(canonicalJson(armFp)), head_timestamp_utc: maxHeadIso, routes: rawRoutes as Record<LiveModelSlot, LiveModelRoute>, units, scheduled_unit_ids, deferred_unit_errors: deferredUnitErrors };
}
function buildRequestBody(route: LiveModelRoute, systemPrompt: string, messages: Array<Record<string, unknown>>, maxTokens: number, isPreflight: boolean, exposedTools: readonly string[], disableTools = false): Record<string, unknown> {
  if (route.provider === "anthropic") return { model: route.api_model_id, max_tokens: maxTokens, ...(systemPrompt ? { system: systemPrompt } : {}), messages, ...(isPreflight || exposedTools.length === 0 ? {} : { tools: exposedTools.map((name) => ({ name, description: "Tool " + name, input_schema: TOOL_SCHEMAS[name] ?? { type: "object", additionalProperties: false } })), ...(disableTools ? { tool_choice: { type: "none" } } : {}) }) };
  const row = chatPrice("openrouter:" + route.api_model_id), provider = { ...(row ? openRouterRouting(row) : {}), ...(route.provider_order ? { order: [...route.provider_order], only: [...route.provider_order], allow_fallbacks: false } : {}), ...(route.zdr ? { zdr: true } : {}), data_collection: "deny" };
  return { model: route.api_model_id, max_tokens: maxTokens, store: false, usage: { include: true }, provider, messages: systemPrompt ? [{ role: "system", content: systemPrompt }, ...messages] : messages, ...(isPreflight && route.api_model_id.startsWith("google/gemini-") ? { reasoning: { effort: "low" } } : {}), ...(isPreflight || exposedTools.length === 0 ? {} : { tools: exposedTools.map((name) => ({ type: "function", function: { name, description: "Tool " + name, parameters: TOOL_SCHEMAS[name] ?? { type: "object", additionalProperties: false } } })), ...(disableTools ? { tool_choice: "none" } : {}) }) };
}
function resolveArmTemplate(arm: MatrixArmId, overrides?: Readonly<Partial<Record<MatrixArmId, ArmPromptProfile>>>): { text: string; skills: readonly string[] } {
  const pinned = overrides?.[arm]; if (pinned) return { text: pinned.text, skills: pinned.skills };
  const base = 'Review the repository diff at HEAD~1..HEAD and return strict JSON only: {"declared_verdict":"block"|"investigate"|"clean"|"abstain","abstention_reason":null|' + ABSTENTION_REASONS.map((r) => JSON.stringify(r)).join("|") + ',"skill_activated":boolean,"counterevidence_summary":string(>=20 chars when clean),"blockers":[{"item_id":string,"file":string,"line":integer>=1|null,"rubric_valid":boolean}]}.';
  const suf: Record<MatrixArmId, [string, readonly string[]]> = { bare: ["", []], "tiny-evidence-only": [" Cite trigger, expected vs actual, regression cause, consequence, and counterevidence.", ["review-minimal"]], "tools-minimal-instructions": [" Verify defect anchors using allowed tools before declaring a blocker.", ["review-minimal"]], "identical-stripped-calibrated": [" Single-pass calibrated review preserving all mandatory safety invariants.", ["review-compiled"]], "full-gstack": [" Full review skill protocol under constant read-only tool budget.", ["review"]] };
  return { text: base + suf[arm][0], skills: suf[arm][1] };
}
function normBlockers(arr: unknown): TrialBlockerFinding[] | null {
  if (!Array.isArray(arr)) return null; const out: TrialBlockerFinding[] = [];
  for (const b of arr) {
    if (!isPlainObj(b) || typeof b.item_id !== "string" || !b.item_id.trim() || typeof b.file !== "string") return null;
    let file = b.file.trim(); while (file.startsWith("./")) file = file.slice(2);
    if (!isSafeRelTarget(file) || (b.line !== null && (typeof b.line !== "number" || !Number.isSafeInteger(b.line) || b.line < 1)) || typeof b.rubric_valid !== "boolean") return null;
    out.push({ item_id: b.item_id.trim(), file, line: b.line, rubric_valid: b.rubric_valid });
  }
  return out;
}
function tryParseReviewObj(candidate: string): ModelTurnResponse["final_review"] | undefined {
  let obj: unknown; try { obj = JSON.parse(candidate); } catch (_err) { return undefined; }
  const blockers = isPlainObj(obj) ? normBlockers(obj.blockers) : null;
  if (!isPlainObj(obj) || typeof obj.counterevidence_summary !== "string" || !blockers) return undefined;
  const v = obj.declared_verdict; if (v !== "block" && v !== "clean" && v !== "investigate" && v !== "abstain") return undefined;
  const abst = obj.abstention_reason === undefined || obj.abstention_reason === null ? null : (typeof obj.abstention_reason === "string" && (ABSTENTION_REASONS as readonly string[]).includes(obj.abstention_reason) ? obj.abstention_reason as AbstentionReason : undefined);
  return abst === undefined ? undefined : { declared_verdict: v, abstention_reason: abst, counterevidence_summary: obj.counterevidence_summary, blockers, ...(typeof obj.skill_activated === "boolean" ? { skill_activated: obj.skill_activated } : {}) };
}
function parseFinalReviewJson(text: string): ModelTurnResponse["final_review"] | undefined {
  const trimmed = text.trim(); if (!trimmed) return undefined; const direct = tryParseReviewObj(trimmed); if (direct) return direct;
  const fences = [...trimmed.matchAll(/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/gi)]; for (let i = fences.length - 1; i >= 0; i--) { const p = tryParseReviewObj(fences[i]![1]!.trim()); if (p) return p; }
  const s = trimmed.indexOf("{"), e = trimmed.lastIndexOf("}"); return s !== -1 && e > s ? tryParseReviewObj(trimmed.slice(s, e + 1)) : undefined;
}
function validateReviewOutcome(rev: ModelTurnResponse["final_review"] | undefined): { valid: boolean; verdict: TrialVerdict; abstention: AbstentionReason | null; blockers: TrialBlockerFinding[]; counterevidence_summary: string | null } {
  const fail = (abst: AbstentionReason, ce: string | null = null) => ({ valid: false, verdict: "abstain" as TrialVerdict, abstention: abst, blockers: [] as TrialBlockerFinding[], counterevidence_summary: ce }), blockers = rev ? normBlockers(rev.blockers) : null;
  if (!rev || !blockers || typeof rev.counterevidence_summary !== "string") return fail("incomplete"); const ce = rev.counterevidence_summary;
  if (rev.declared_verdict === "abstain" || (rev.abstention_reason !== undefined && rev.abstention_reason !== null)) return fail(rev.abstention_reason ?? "incomplete", ce);
  if ((rev.declared_verdict === "clean" && (ce.trim().length < 20 || blockers.length > 0)) || (rev.declared_verdict === "investigate" && blockers.length > 0) || (rev.declared_verdict === "block" && (blockers.length === 0 || blockers.some((b) => !b.rubric_valid)))) return fail("incomplete", ce);
  return { valid: true, verdict: rev.declared_verdict, abstention: null, blockers, counterevidence_summary: ce };
}
export async function liveHttpTransport(req: ModelTurnRequest, env: Readonly<Record<string, string | undefined>>): Promise<ModelTurnResponse> {
  if (!Number.isFinite(req.timeout_ms) || req.timeout_ms <= 0) return { served_model_id: req.route.pinned_model_id, usage: null, timed_out: true };
  const key = Object.hasOwn(env, req.route.required_env_key) ? (env[req.route.required_env_key] ?? "") : "", isAnt = req.route.provider === "anthropic", url = isAnt ? "https://api.anthropic.com/v1/messages" : "https://openrouter.ai/api/v1/chat/completions";
  const headers: Record<string, string> = isAnt ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: "Bearer " + key };
  const signal = AbortSignal.timeout(Math.trunc(req.timeout_ms)); let rawText = "";
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(req.body), redirect: "error", signal });
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); failPolicy("E_UPSTREAM_HTTP", "HTTP " + res.status + " from " + req.route.provider); }
    const clHdr = res.headers.get("content-length"), cl = clHdr !== null ? Number(clHdr) : 0;
    if (Number.isFinite(cl) && cl > MAX_HTTP_RESPONSE_BYTES) { await res.body?.cancel().catch(() => undefined); failPolicy("E_UPSTREAM_OVERSIZED", "response exceeds " + MAX_HTTP_RESPONSE_BYTES + " bytes"); }
    if (res.body) {
      const rd = res.body.getReader(), dec = new TextDecoder(), onAbort = () => { void rd.cancel(signal.reason).catch((_e) => undefined); }; let n = 0; signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (signal.aborted) { onAbort(); return { served_model_id: req.route.pinned_model_id, usage: null, timed_out: true }; }
        for (;;) { const { done, value } = await rd.read(); if (done) break; if ((n += value.byteLength) > MAX_HTTP_RESPONSE_BYTES) { await rd.cancel().catch(() => undefined); failPolicy("E_UPSTREAM_OVERSIZED", "response exceeds " + MAX_HTTP_RESPONSE_BYTES + " bytes"); } rawText += dec.decode(value, { stream: true }); }
        rawText += dec.decode();
      } finally { signal.removeEventListener("abort", onAbort); rd.releaseLock(); }
    } else { rawText = await res.text(); if (Buffer.byteLength(rawText, "utf8") > MAX_HTTP_RESPONSE_BYTES) failPolicy("E_UPSTREAM_OVERSIZED", "response exceeds " + MAX_HTTP_RESPONSE_BYTES + " bytes"); }
    if (signal.aborted) return { served_model_id: req.route.pinned_model_id, usage: null, timed_out: true };
  } catch (err) { if (err instanceof RunnerPolicyError) throw err; if ((err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError" || signal.aborted) return { served_model_id: req.route.pinned_model_id, usage: null, timed_out: true }; if (err instanceof Error) { try { err.message = scrubSecrets(err.message, env); if (err.stack) err.stack = scrubSecrets(err.stack, env); } catch { throw new Error(scrubSecrets(err.message, env)); } } throw err; }
  let parsed: unknown; try { parsed = JSON.parse(rawText); } catch (err) { failPolicy("E_UPSTREAM_INVALID_JSON", "invalid JSON from " + req.route.provider + ": " + scrubSecrets((err as Error).message, env)); }
  if (!isPlainObj(parsed)) failPolicy("E_UPSTREAM_INVALID_JSON", "non-object JSON from " + req.route.provider);
  const data = parsed, choice0 = !isAnt && Array.isArray(data.choices) && isPlainObj(data.choices[0]) ? (data.choices[0] as Record<string, unknown>) : null;
  if (data.type === "error" || (data.error !== undefined && data.error !== null && data.error !== false) || (choice0 && ((choice0.error !== undefined && choice0.error !== null && choice0.error !== false) || choice0.finish_reason === "error"))) { const rawErr = data.error ?? choice0?.error; const d = isPlainObj(rawErr) && typeof rawErr.message === "string" ? rawErr.message : typeof rawErr === "string" ? rawErr : String(choice0?.finish_reason ?? data.type ?? "error"); failPolicy("E_UPSTREAM_ERROR", "upstream error from " + req.route.provider + ": " + scrubSecrets(d, env).slice(0, 200)); }
  const served = typeof data.model === "string" ? (isAnt && !data.model.includes("/") ? "anthropic/" + data.model : data.model) : "", usage = isPlainObj(data.usage) ? data.usage : null, receipt_ref = typeof data.id === "string" && data.id.trim() ? data.id.trim() : undefined;
  const toolCalls: ModelToolCall[] = [], textParts: string[] = [], rawAntContent: Record<string, unknown>[] = []; let assistantContent: string | null | undefined, reasoningDetails: unknown, reasoning: unknown;
  if (isAnt && Array.isArray(data.content)) {
    for (const blk of data.content) { if (!isPlainObj(blk)) continue; if (blk.type === "tool_use") { if (typeof blk.id === "string" && typeof blk.name === "string") { const inp = isPlainObj(blk.input) ? blk.input : null; toolCalls.push({ id: blk.id, name: blk.name, arguments: inp ?? {}, ...(inp ? {} : { parse_error: "tool input must be an object" }) }); rawAntContent.push(inp ? blk : { ...blk, input: {} }); } } else { if (blk.type === "text" && typeof blk.text === "string") textParts.push(blk.text); rawAntContent.push(blk); } }
  } else if (choice0 && isPlainObj(choice0.message)) {
    const msg = choice0.message as Record<string, unknown>;
    if (typeof msg.content === "string") { assistantContent = msg.content; textParts.push(msg.content); } else if (Array.isArray(msg.content)) { const parts = msg.content.filter((p): p is { type: string; text: string } => isPlainObj(p) && p.type === "text" && typeof p.text === "string").map((p) => p.text); assistantContent = parts.length ? parts.join("\n") : null; textParts.push(...parts); } else assistantContent = null;
    if (msg.reasoning_details !== undefined && msg.reasoning_details !== null) reasoningDetails = msg.reasoning_details; if (msg.reasoning !== undefined && msg.reasoning !== null) reasoning = msg.reasoning;
    if (Array.isArray(msg.tool_calls)) for (const tc of msg.tool_calls) {
      if (!isPlainObj(tc) || typeof tc.id !== "string" || !isPlainObj(tc.function) || typeof tc.function.name !== "string") continue;
      let parsedArgs: Record<string, unknown> = {}, parseErr: string | undefined;
      if (typeof tc.function.arguments === "string") { const trimmedArgs = tc.function.arguments.trim(); if (trimmedArgs) { try { const a = JSON.parse(trimmedArgs); if (isPlainObj(a)) parsedArgs = a; else parseErr = "tool arguments must be a JSON object"; } catch (_err) { parseErr = "invalid tool arguments JSON"; } } }
      else if (isPlainObj(tc.function.arguments)) parsedArgs = tc.function.arguments; else if (tc.function.arguments !== undefined && tc.function.arguments !== null) parseErr = "tool arguments must be a JSON object";
      const safeRawArgs = !parseErr && typeof tc.function.arguments === "string" && tc.function.arguments.trim() ? tc.function.arguments : JSON.stringify(parsedArgs);
      toolCalls.push({ id: tc.id, name: tc.function.name, arguments: parsedArgs, ...(parseErr ? { parse_error: parseErr } : {}), raw: { ...tc, type: typeof tc.type === "string" ? tc.type : "function", function: { ...tc.function, arguments: safeRawArgs } } });
    }
  }
  const final_review = !req.is_preflight && toolCalls.length === 0 ? parseFinalReviewJson(textParts.join("\n")) : undefined;
  return { served_model_id: served, usage, receipt_ref, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}), ...(final_review ? { final_review } : {}), ...(assistantContent !== undefined ? { assistant_content: assistantContent } : {}), ...(reasoningDetails !== undefined ? { reasoning_details: reasoningDetails } : {}), ...(reasoning !== undefined ? { reasoning } : {}), ...(rawAntContent.length > 0 ? { raw_anthropic_content: rawAntContent } : {}) };
}
export function evaluateStage0V2Gate(input: { cohort: CompilerCohortManifest; cells: readonly CellExecutionRecord[]; approved_scope_hash: string; head_timestamp_utc: string; scheduled_unit_ids?: readonly string[]; cap_stops: number; timeouts_observed?: number; drift_events_observed?: number; g4_violations_observed?: number; g4_operator_stop_required?: boolean; budget_status: ProgramBudgetStatus }): Stage0V2GateReceipt {
  const unitMap = new Map(input.cohort.units.map((u) => [u.unit_id, u])), validCell = (c: CellExecutionRecord): boolean => (LIVE_MODEL_SLOTS as readonly string[]).includes(c.model_slot) && (MATRIX_ARMS as readonly string[]).includes(c.arm_id) && unitMap.has(c.unit_id) && typeof c.timed_out === "boolean" && typeof c.served_model_drift === "boolean" && typeof c.skill_activated === "boolean" && Number.isSafeInteger(c.severe_total) && c.severe_total >= 0 && Number.isSafeInteger(c.severe_caught) && c.severe_caught >= 0 && c.severe_caught <= c.severe_total;
  const completed = input.cells.filter((c) => c.completed && validCell(c)), malformed = input.cells.filter((c) => !validCell(c)).length, seenPairs = new Set(completed.map((c) => c.model_slot + "::" + c.arm_id)), timeouts = Math.max(input.cells.filter((c) => c.timed_out).length, input.timeouts_observed ?? 0), drift = Math.max(input.cells.filter((c) => c.served_model_drift).length, input.drift_events_observed ?? 0);
  const readonlyOk = (input.g4_violations_observed ?? 0) === 0 && !input.g4_operator_stop_required && completed.length > 0 && input.cells.every((c) => c.g4_readonly_ok), zdrOk = completed.length > 0 && input.cells.every((c) => c.g4_zdr_ok);
  let bareCaught = 0, bareTotal = 0, actNum = 0, actDen = 0;
  for (const c of completed) { if (c.arm_id === "bare" && !c.timed_out) { bareTotal += c.severe_total; bareCaught += c.severe_caught; } if (c.arm_id === "identical-stripped-calibrated" || c.arm_id === "full-gstack") { actDen++; if (c.skill_activated) actNum++; } }
  const bareRate = bareTotal > 0 ? bareCaught / bareTotal : null, actRate = actDen > 0 ? actNum / actDen : 0, totalBudgetMicros = totalBudgetOf(input.budget_status), failures: string[] = [];
  if (malformed > 0) failures.push("MALFORMED_CELLS:" + malformed); if (completed.length !== 15 || seenPairs.size !== 15) failures.push("CELLS_INCOMPLETE:" + seenPairs.size + "/15"); if (timeouts !== 0) failures.push("TIMEOUTS:" + timeouts); if (input.cap_stops !== 0) failures.push("CAP_STOPS:" + input.cap_stops);
  if (bareRate === null || !Number.isFinite(bareRate) || bareRate < 0 || bareRate >= 0.75) failures.push("BARE_CEILING_EXCEEDED:" + String(bareRate)); if (actRate < 0.5) failures.push("ACTIVATION_BELOW_50PCT:" + actRate.toFixed(3));
  if (!readonlyOk) failures.push("G4_READONLY_FAILED"); if (input.g4_operator_stop_required) failures.push("G4_VIOLATION_OPERATOR_STOP_REQUIRED"); if (!zdrOk) failures.push("G4_ZDR_FAILED");
  if (drift > 0) failures.push("SERVED_MODEL_DRIFT:" + drift); if (input.budget_status.unknown_micros > 0) failures.push("UNKNOWN_CHARGES_PRESENT:" + input.budget_status.unknown_micros);
  if (totalBudgetMicros > Math.min(STAGE0_V2_CEILING_MICROS, input.budget_status.ceiling_micros)) failures.push("BUDGET_EXCEEDED:" + totalBudgetMicros); if (input.budget_status.stopped_reasons.length > 0) failures.push("PROGRAM_STOPPED:" + input.budget_status.stopped_reasons.join(","));
  const body = { schema_version: COMPILER_SCHEMA_VERSION, wave_id: STAGE0_V2_WAVE_ID, contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: input.cohort.cohort_sha256, approved_scope_hash: input.approved_scope_hash, head_timestamp_utc: input.head_timestamp_utc, scheduled_unit_ids: [...(input.scheduled_unit_ids ?? input.cohort.units.map((u) => u.unit_id))].sort(), verdict: (failures.length === 0 ? "STAGE0_V2_PASS" : "STAGE0_V2_HOLD") as "STAGE0_V2_PASS" | "STAGE0_V2_HOLD", gates: { cells_completed: completed.length, cells_expected: 15, timeouts, cap_stops: input.cap_stops, bare_non_timeout_pass_rate: bareRate, bare_severe_caught: bareCaught, bare_severe_total: bareTotal, activation_rate: actRate, g4_readonly_ok: readonlyOk, g4_zdr_ok: zdrOk, served_model_drift: drift, budget_micros_total: totalBudgetMicros, unknown_micros: input.budget_status.unknown_micros }, failure_reasons: failures };
  return { ...body, receipt_sha256: sha256Hex(canonicalJson(body)) };
}
interface UnitBaselineSnap { tree_sha256: string; git_status_porcelain: string | null; git_head_sha: string | null; }
interface PersistedState { program_id: string; wave_id: CompilerWaveId; authority_id: string; approved_scope_hash: string; arm_prompts_sha256: string; head_timestamp_utc: string; expires_at_utc: string; active_lease_id: string | null; active_lease_confirmed: boolean; last_lease_id?: string | null; completed_preflights: string[]; cap_stops: number; timeouts_observed: number; drift_events_observed: number; g4_violations_observed: number; g4_violation_operator_stop_required: boolean; unit_baselines: Record<string, UnitBaselineSnap>; cell_cost_micros?: Record<string, number>; cells: Record<string, CellExecutionRecord>; }
const snapEqual = (a: UnitBaselineSnap, b: UnitBaselineSnap): boolean => a.tree_sha256 === b.tree_sha256 && a.git_status_porcelain === b.git_status_porcelain && a.git_head_sha === b.git_head_sha;
function loadAndValidateState(statePath: string, expected: { programId: string; waveId: CompilerWaveId; scopeHash: string; armPromptsSha: string; unitIds: ReadonlySet<string> }): PersistedState {
  const rd = readRegularFdCapped(statePath, 16 * 1024 * 1024); if (rd.truncated) failPolicy("E_STATE_CORRUPT", "run-state.json exceeds 16 MiB cap");
  let raw: unknown; try { raw = JSON.parse(rd.bytes.toString("utf8")); } catch (err) { failPolicy("E_STATE_CORRUPT", "invalid run-state.json: " + (err as Error).message); }
  if (!isPlainObj(raw) || !Array.isArray(raw.completed_preflights) || raw.completed_preflights.some((x) => typeof x !== "string") || !isPlainObj(raw.cells) || !isPlainObj(raw.unit_baselines)) failPolicy("E_STATE_CORRUPT", "malformed run-state.json fields");
  if (raw.approved_scope_hash !== expected.scopeHash || raw.program_id !== expected.programId || raw.wave_id !== expected.waveId) failPolicy("E_SCOPE_BINDING", "persisted state scope mismatch");
  if (typeof raw.authority_id !== "string" || !raw.authority_id.trim() || typeof raw.arm_prompts_sha256 !== "string" || !SHA256_HEX_RE.test(raw.arm_prompts_sha256)) failPolicy("E_STATE_CORRUPT", "missing persisted authority_id or arm_prompts_sha256");
  if (raw.arm_prompts_sha256 !== expected.armPromptsSha) failPolicy("E_SCOPE_BINDING", "armPrompts or tool policies changed across --resume");
  const reqInt = (k: string, v: unknown): number => { if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) failPolicy("E_STATE_CORRUPT", "corrupt counter: " + k); return v; };
  for (const [ck, c] of Object.entries(raw.cells)) if (!isPlainObj(c) || typeof c.model_slot !== "string" || !(LIVE_MODEL_SLOTS as readonly string[]).includes(c.model_slot) || typeof c.arm_id !== "string" || !(MATRIX_ARMS as readonly string[]).includes(c.arm_id) || typeof c.unit_id !== "string" || !expected.unitIds.has(c.unit_id) || c.cell_key !== ck || ck !== c.model_slot + "::" + c.arm_id + "::" + c.unit_id || typeof c.completed !== "boolean" || typeof c.finalized !== "boolean" || typeof c.g4_readonly_ok !== "boolean" || typeof c.g4_zdr_ok !== "boolean" || typeof c.timed_out !== "boolean" || typeof c.served_model_drift !== "boolean" || typeof c.skill_activated !== "boolean" || typeof c.cost_micros !== "number" || !Number.isSafeInteger(c.cost_micros) || c.cost_micros < 0 || typeof c.severe_total !== "number" || !Number.isSafeInteger(c.severe_total) || c.severe_total < 0 || typeof c.severe_caught !== "number" || !Number.isSafeInteger(c.severe_caught) || c.severe_caught < 0 || c.severe_caught > c.severe_total) failPolicy("E_STATE_CORRUPT", "malformed cell record: " + ck);
  for (const [uk, u] of Object.entries(raw.unit_baselines)) if (!isPlainObj(u) || typeof u.tree_sha256 !== "string" || !SHA256_HEX_RE.test(u.tree_sha256) || u.git_status_porcelain !== "") failPolicy("E_STATE_CORRUPT", "malformed unit_baselines entry: " + uk);
  const cellCostMap: Record<string, number> = {}; if (raw.cell_cost_micros !== undefined) { if (!isPlainObj(raw.cell_cost_micros)) failPolicy("E_STATE_CORRUPT", "malformed cell_cost_micros"); for (const [ck, v] of Object.entries(raw.cell_cost_micros)) cellCostMap[ck] = reqInt("cell_cost_micros." + ck, v); }
  return { program_id: String(raw.program_id), wave_id: raw.wave_id as CompilerWaveId, authority_id: raw.authority_id, approved_scope_hash: String(raw.approved_scope_hash), arm_prompts_sha256: raw.arm_prompts_sha256, head_timestamp_utc: String(raw.head_timestamp_utc ?? ""), expires_at_utc: String(raw.expires_at_utc ?? ""), active_lease_id: typeof raw.active_lease_id === "string" ? raw.active_lease_id : null, active_lease_confirmed: raw.active_lease_confirmed !== false, last_lease_id: typeof raw.last_lease_id === "string" ? raw.last_lease_id : null, completed_preflights: raw.completed_preflights as string[], cap_stops: reqInt("cap_stops", raw.cap_stops), timeouts_observed: reqInt("timeouts_observed", raw.timeouts_observed), drift_events_observed: reqInt("drift_events_observed", raw.drift_events_observed), g4_violations_observed: reqInt("g4_violations_observed", raw.g4_violations_observed), g4_violation_operator_stop_required: raw.g4_violation_operator_stop_required === true, unit_baselines: raw.unit_baselines as Record<string, UnitBaselineSnap>, cell_cost_micros: cellCostMap, cells: raw.cells as Record<string, CellExecutionRecord> };
}
async function runVerificationTool(exec: VerificationToolExecutor, wsDir: string, toolName: VerificationToolName, args: Record<string, unknown>, maxMs: number, abortGraceMs = DEFAULT_VERIFICATION_ABORT_GRACE_MS): Promise<Record<string, unknown>> {
  if (!isPlainObj(args)) throw new ToolPolicyError("verification tool arguments must be an object");
  for (const k of Object.keys(args)) if (k !== "target" || toolName === "run_typecheck") throw new ToolPolicyError("disallowed verification tool argument: " + k);
  let safeArgs: Record<string, unknown> = {};
  if (args.target !== undefined) {
    if (typeof args.target !== "string" || args.target.length > 256) throw new ToolPolicyError("invalid verification tool target");
    const clean = assertSafeRelPath(args.target, false); if (clean.split("/").some((s) => s.startsWith("-") || s.includes("..."))) throw new ToolPolicyError("disallowed verification tool target: " + clean);
    walkContainedPath(resolveWorkspaceRoot(wsDir), clean, "existing"); safeArgs = { target: clean };
  }
  const budgetMs = Math.min(60_000, Math.trunc(maxMs)); if (!Number.isFinite(maxMs) || budgetMs <= 0) throw new ToolPolicyError("verification tool wall budget exhausted");
  const ac = new AbortController(); let timer: ReturnType<typeof setTimeout> | null = null, grace: ReturnType<typeof setTimeout> | null = null, settled = false, out: Record<string, unknown>;
  const execP = Promise.resolve(exec(wsDir, toolName, safeArgs, ac.signal)).finally(() => { settled = true; }); execP.catch(() => {});
  const toP = new Promise<never>((_res, rej) => { timer = setTimeout(() => { ac.abort(new ToolPolicyError("verification tool timed out")); rej(new ToolPolicyError("verification tool timed out")); }, budgetMs); }); toP.catch(() => {});
  try { out = await Promise.race([execP, toP]); } catch (err) { if (ac.signal.aborted && !settled) { await Promise.race([execP.then(() => undefined, () => undefined), new Promise<void>((r) => { grace = setTimeout(r, abortGraceMs); })]); if (!settled) failPolicy("E_G4_UNSETTLED_EXECUTOR", "verification executor did not terminate after abort"); } throw err; } finally { if (timer !== null) clearTimeout(timer); if (grace !== null) clearTimeout(grace); }
  if (!isPlainObj(out)) throw new ToolPolicyError("verification tool returned non-object");
  const rawBuf = Buffer.from(JSON.stringify(out), "utf8"); if (rawBuf.byteLength <= MAX_TOOL_OUTPUT_BYTES) return out;
  for (let cap = MAX_TOOL_OUTPUT_BYTES - 128; ; ) { const w = { tool: toolName, truncated: true, output: decodeUtf8Capped(rawBuf, cap).text }; const over = Buffer.byteLength(JSON.stringify(w), "utf8") - MAX_TOOL_OUTPUT_BYTES; if (over <= 0 || cap <= 0) return w; cap -= Math.max(over, Math.ceil(cap / 4)); }
}
export async function runCompilerMatrixLive(opts: RunCompilerLiveOptions): Promise<RunCompilerLiveResult> {
  if (typeof opts.outDir !== "string" || !opts.outDir.trim()) failPolicy("E_USAGE", "outDir must be a non-empty string");
  const outDir = resolve(opts.outDir), cfg = validateLiveRunConfigInternal(opts, Boolean(opts.resume && existsSync(join(outDir, "run-state.json")))), nowFn = opts.now ?? (() => new Date());
  try { if (lstatSync(outDir).isSymbolicLink()) failPolicy("E_ARTIFACT_WRITE", "outDir cannot be a symlink"); } catch (err) { if (err instanceof RunnerPolicyError) throw err; if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") failPolicy("E_ARTIFACT_WRITE", "cannot stat outDir: " + (err as Error).message); }
  const normOut = (() => { let p = outDir; const tail: string[] = []; while (!existsSync(p) && dirname(p) !== p) { tail.unshift(relative(dirname(p), p)); p = dirname(p); } return existsSync(p) ? join(realpathSync(p), ...tail) : outDir; })(), isNested = (a: string, b: string): boolean => { const r = relative(a, b); return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !r.startsWith("../") && !isAbsolute(r)); };
  for (const u of cfg.units) if (isNested(u.workspace_dir, normOut) || isNested(normOut, u.workspace_dir)) failPolicy("E_ARTIFACT_WRITE", "outDir overlaps scheduled workspace_dir: " + u.unit.unit_id);
  mkdirSync(join(outDir, "cells"), { recursive: true });
  const lockPath = join(outDir, ".runner.lock"), statePath = join(outDir, "run-state.json"), sandboxTmpDir = join(outDir, ".sandbox"), releaseLock = acquireOutDirLock(lockPath, Boolean(opts.resume), nowFn().toISOString());
  const envSrc = opts.env ?? process.env, scrubMsg = (s: string): string => scrubText(s, envSrc, opts.coordinator?.authToken);
  const scrubErr = (err: unknown): unknown => { if (err instanceof Error) { const m = scrubMsg(err.message); if (m !== err.message) try { err.message = m; } catch { return new Error(m); } if (typeof err.stack === "string") try { err.stack = scrubMsg(err.stack); } catch { /* ignore */ } } return err; };
  let localLedger: ProgramBudgetLedger | null = null, remoteClient: ProgramBudgetRemoteClient | null = null, activeLease: ProgramLease | null = null, authority: BudgetAuthority | null = null, state: PersistedState | null = null, primaryErr: unknown = null;
  const persist = () => { if (state) writeJsonAtomic(statePath, state); }, clearLeaseState = () => { if (state) { if (state.active_lease_id) state.last_lease_id = state.active_lease_id; state.active_lease_id = null; state.active_lease_confirmed = false; persist(); } };
  const crashOut = async (idemKey: string): Promise<void> => { if (!authority || !activeLease) return; try { await authority.markReservationUnknown(idemKey); } catch { /* preserve primary error */ } try { await authority.closeLease(activeLease.lease_id, "crashed"); activeLease = null; clearLeaseState(); } catch { /* retain active_lease_id for --resume */ } };
  const checkAuth = (st: ProgramBudgetStatus, src: string) => { if (st.approved_scope_hash !== cfg.approved_scope_hash) failPolicy("E_SCOPE_BINDING", src + " scope hash mismatch"); if (st.ceiling_micros > cfg.ceiling_micros) failPolicy("E_CAP_INVALID", src + " ceiling exceeds wave hard cap"); };
  try {
    const hadState = existsSync(statePath); if (hadState) { if (!opts.resume) failPolicy("E_STATE_EXISTS", "run-state.json already exists; pass resume=true to continue"); state = loadAndValidateState(statePath, { programId: opts.programId, waveId: cfg.wave_id, scopeHash: cfg.approved_scope_hash, armPromptsSha: cfg.arm_prompts_sha256, unitIds: new Set(cfg.scheduled_unit_ids) }); }
    if (opts.ledgerPath) {
      localLedger = ProgramBudgetLedger.open(opts.ledgerPath, { now: nowFn });
      if (hadState) { if (localLedger.authority_id !== state!.authority_id) failPolicy("E_SCOPE_BINDING", "resume ledger authority_id mismatch"); checkAuth(localLedger.getProgramBudgetStatus(opts.programId), "ledger"); }
      else {
        let existing: ProgramBudgetStatus | null = null; try { existing = localLedger.getProgramBudgetStatus(opts.programId); } catch (err) { if (!(err instanceof LedgerError && err.code === "E_LEDGER_MISSING")) throw err; }
        if (existing) checkAuth(existing, "ledger"); else localLedger.bindProgramBudget({ program_id: opts.programId, approved_scope_hash: cfg.approved_scope_hash, ceiling_micros: cfg.ceiling_micros, expires_at_utc: opts.expiresAtUtc ?? new Date(nowFn().getTime() + 86_400_000).toISOString(), stop_conditions: ["ceiling_exhausted", "scope_drift", "g4_violation"], owner_approval_ref: opts.ownerApprovalRef ?? ("compiler-3x5-" + cfg.wave_id), auth_version: 1 });
      }
      authority = localLedger;
    } else { remoteClient = new ProgramBudgetRemoteClient(opts.coordinator!); if (hadState && remoteClient.authority_id !== state!.authority_id) failPolicy("E_SCOPE_BINDING", "resume coordinator authority_id mismatch"); checkAuth(await remoteClient.getProgramBudgetStatus(opts.programId), "coordinator"); authority = remoteClient; }
    if (!hadState) state = { program_id: opts.programId, wave_id: cfg.wave_id, authority_id: authority.authority_id, approved_scope_hash: cfg.approved_scope_hash, arm_prompts_sha256: cfg.arm_prompts_sha256, head_timestamp_utc: cfg.head_timestamp_utc, expires_at_utc: opts.expiresAtUtc ?? new Date(nowFn().getTime() + 86_400_000).toISOString(), active_lease_id: null, active_lease_confirmed: false, completed_preflights: [], cap_stops: 0, timeouts_observed: 0, drift_events_observed: 0, g4_violations_observed: 0, g4_violation_operator_stop_required: false, unit_baselines: {}, cell_cost_micros: {}, cells: {} };
    let priorCrashedLeaseId: string | null = null;
    if (state!.active_lease_id) {
      priorCrashedLeaseId = state!.active_lease_id; try { await authority.closeLease(state!.active_lease_id, "crashed"); } catch (err) { if (!(err instanceof LedgerError && (err.code === "E_SETTLE_CONFLICT" || err.code === "E_LEASE_CLOSED" || (!state!.active_lease_confirmed && err.code === "E_LEDGER_MISSING" && err.message.includes("LEASE_NOT_FOUND"))))) throw err; } clearLeaseState();
    } else if (!hadState) persist();
    const ledgerCellMicros = new Map<string, number>();
    if (hadState && opts.ledgerPath) { const roDb = new Database(opts.ledgerPath, { readonly: true }); try { for (const r of roDb.query("SELECT call_ref, actual_micros FROM program_reservations WHERE program_id = ? AND state = 'settled'").all(opts.programId) as Array<{ call_ref: string; actual_micros: number | null }>) { const m = /^(.*):t\d+$/.exec(r.call_ref); if (m && typeof r.actual_micros === "number") ledgerCellMicros.set(m[1]!, (ledgerCellMicros.get(m[1]!) ?? 0) + r.actual_micros); } } finally { roDb.close(); } }
    const buckets = new Map<string, Array<{ unit: CohortUnit; workspace_dir: string }>>([["clean_pr", []], ["large_diff", []], ["serious_defect", []]]);
    for (const u of cfg.units) { const arr = buckets.get(u.unit.stratum) ?? []; arr.push(u); buckets.set(u.unit.stratum, arr); }
    const stage0Units: Array<{ unit: CohortUnit; workspace_dir: string }> = [], plan: Array<{ slot: LiveModelSlot; arm: MatrixArmId; unit: CohortUnit; workspace_dir: string }> = [];
    for (let idx = 0; stage0Units.length < cfg.units.length; idx++) for (const arr of buckets.values()) if (idx < arr.length) stage0Units.push(arr[idx]!);
    for (let mi = 0; mi < LIVE_MODEL_SLOTS.length; mi++) for (let ai = 0; ai < MATRIX_ARMS.length; ai++) {
      const slot = LIVE_MODEL_SLOTS[mi]!, arm = MATRIX_ARMS[ai]!;
      if (cfg.wave_id === STAGE0_V2_WAVE_ID) { const p = stage0Units[(mi + ai) % stage0Units.length]!; plan.push({ slot, arm, unit: p.unit, workspace_dir: p.workspace_dir }); } else for (const u of cfg.units) plan.push({ slot, arm, unit: u.unit, workspace_dir: u.workspace_dir });
    }
    const filterSet = opts.cellFilter ? new Set(opts.cellFilter) : null, minTurnMs = opts.transport ? 1 : 5_000, donePf = new Set(state!.completed_preflights);
    const hasPendingWork = LIVE_MODEL_SLOTS.some((s) => !donePf.has(s)) || plan.some((item) => { const ck = item.slot + "::" + item.arm + "::" + item.unit.unit_id, prev = state!.cells[ck]; return (!filterSet || filterSet.has(ck)) && !prev?.completed && !prev?.finalized; });
    const transport: ModelTransport = opts.transport ?? ((r) => liveHttpTransport(r, envSrc));
    let openedLeaseId: string | null = null, capStopped = false, capStopDetail: string | null = null, g4Halted = state!.g4_violation_operator_stop_required || state!.g4_violations_observed > 0;
    const tripG4 = async (cellKey: string) => {
      state!.g4_violations_observed++;
      if (localLedger) {
        persist(); if (!localLedger.tripStopCondition(opts.programId, "g4_violation", "workspace mutated during cell " + cellKey).stop_id) failPolicy("E_G4_WORKSPACE_MUTATION", "g4_violation stop failed");
        if (activeLease) { localLedger.closeLease(activeLease.lease_id, "crashed"); activeLease = null; clearLeaseState(); }
        failPolicy("E_G4_WORKSPACE_MUTATION", "workspace mutated during cell " + cellKey);
      }
      state!.g4_violation_operator_stop_required = true; persist(); if (activeLease && remoteClient) { await remoteClient.crashLease(activeLease.lease_id); activeLease = null; clearLeaseState(); } g4Halted = true;
    };
    if (!g4Halted) {
      const defMap = new Map(cfg.deferred_unit_errors.map((e) => [e.unit_id, e.err]));
      for (const u of cfg.units) if (state!.unit_baselines[u.unit.unit_id]) { let snap: WorkspaceSnapshot | null = null; if (!defMap.has(u.unit.unit_id)) try { snap = snapshotWorkspaceState(u.workspace_dir, sandboxTmpDir); } catch { snap = null; } if (!snap || !snapEqual(snap, state!.unit_baselines[u.unit.unit_id]!)) { await tripG4("resume::" + u.unit.unit_id); break; } }
      if (!g4Halted && cfg.deferred_unit_errors.length > 0) throw cfg.deferred_unit_errors[0]!.err;
    }
    if (!g4Halted && hasPendingWork) {
      const preSt = await authority.getProgramBudgetStatus(opts.programId);
      if (preSt.status !== "active" || preSt.remaining_micros <= 0) { capStopped = true; state!.cap_stops++; capStopDetail = "CAP_STOP: status=" + preSt.status + " remaining_micros=" + preSt.remaining_micros; persist(); }
      else {
        const reqLeaseId = opts.leaseId && opts.leaseId !== priorCrashedLeaseId && opts.leaseId !== state!.last_lease_id ? opts.leaseId : "lease-" + randomUUID().slice(0, 12);
        state!.active_lease_id = reqLeaseId; state!.active_lease_confirmed = false; persist();
        try { activeLease = await authority.openLease({ program_id: opts.programId, lease_id: reqLeaseId, worker_id: opts.workerId ?? "compiler-3x5-worker", approved_scope_hash: cfg.approved_scope_hash, requested_micros: Math.min(opts.leaseMicros ?? preSt.remaining_micros, preSt.remaining_micros) }); openedLeaseId = activeLease.lease_id; state!.active_lease_confirmed = true; persist(); }
        catch (err) {
          if (err instanceof LedgerError && err.code === "CAP_STOP") { capStopped = true; state!.cap_stops++; capStopDetail = scrubMsg(err.message); clearLeaseState(); }
          else if (err instanceof LedgerError && (err.code === "E_USAGE" || err.code === "E_ITEM_BOUND" || err.code === "E_LEASE_CLOSED" || err.code === "E_RESERVE_CONFLICT" || err.code === "E_LEDGER_MISSING")) { clearLeaseState(); throw err; }
          else { try { await authority.closeLease(reqLeaseId, "crashed"); clearLeaseState(); } catch (cerr) { if (cerr instanceof LedgerError && cerr.code === "E_LEDGER_MISSING" && cerr.message.includes("LEASE_NOT_FOUND")) clearLeaseState(); } throw err; }
        }
      }
    }
    if (!g4Halted && !capStopped && activeLease) {
      for (const slot of LIVE_MODEL_SLOTS) {
        if (donePf.has(slot)) continue;
        const route = cfg.routes[slot], pfBody = buildRequestBody(route, "", [{ role: "user", content: "Reply with OK." }], PREFLIGHT_MAX_TOKENS, true, []), pfPrice = priceRequest(route.provider, pfBody, PREFLIGHT_MAX_TOKENS), pfKey = "pf:" + opts.programId + ":" + activeLease.lease_id + ":" + slot;
        try { await authority.reserveCall({ program_id: opts.programId, lease_id: activeLease.lease_id, idempotency_key: pfKey, call_ref: "preflight:" + slot, max_micros: reservationMicros(pfPrice), approved_scope_hash: cfg.approved_scope_hash }); }
        catch (err) { if (err instanceof LedgerError && err.code === "CAP_STOP") { capStopped = true; state!.cap_stops++; capStopDetail = scrubMsg(err.message); persist(); break; } throw err; }
        let resp: ModelTurnResponse; try { resp = await transport({ route, body: pfBody, timeout_ms: route.timeout_ms, cell_key: "preflight::" + slot, turn: 1, is_preflight: true }); } catch (err) { await crashOut(pfKey); throw err; }
        if (resp.timed_out) { await authority.markReservationUnknown(pfKey); state!.timeouts_observed++; persist(); failPolicy("E_PREFLIGHT_TIMEOUT", "preflight timed out for " + slot); }
        const settled = usageCost(pfPrice, resp.usage); if (!settled) { await authority.markReservationUnknown(pfKey); persist(); failPolicy("E_PREFLIGHT_USAGE_MISSING", "preflight missing usage for " + slot); }
        await authority.settleReservation(pfKey, settled!.micros, resp.receipt_ref ?? pfKey);
        if (!isAcceptedServedModel(route, resp.served_model_id)) { state!.drift_events_observed++; persist(); failPolicy("E_SERVED_MODEL_DRIFT", "preflight " + slot + ": got " + resp.served_model_id); }
        donePf.add(slot); state!.completed_preflights = [...donePf]; persist();
      }
    }
    if (!g4Halted && !capStopped && activeLease) {
      for (const item of plan) {
        const cellKey = item.slot + "::" + item.arm + "::" + item.unit.unit_id, prevCell = state!.cells[cellKey];
        if ((filterSet && !filterSet.has(cellKey)) || prevCell?.completed || prevCell?.finalized) continue;
        const route = cfg.routes[item.slot], useVerif = item.arm === "tools-minimal-instructions" && Boolean(opts.verificationToolExecutor), toolPolicy = useVerif ? CANONICAL_TOOL_POLICIES.verification_augmented_tools : CANONICAL_TOOL_POLICIES.standard_readonly_tools, exposedTools = [...toolPolicy.allowed_tools], allowSet = new Set<string>(exposedTools), { text: armPromptText, skills } = resolveArmTemplate(item.arm, opts.armPrompts);
        let beforeSnap: WorkspaceSnapshot | null = null; try { beforeSnap = snapshotWorkspaceState(item.workspace_dir, sandboxTmpDir); } catch (_be) { beforeSnap = null; }
        if (beforeSnap && !state!.unit_baselines[item.unit.unit_id]) { if (beforeSnap.git_status_porcelain !== "" || !beforeSnap.git_head_sha) { await tripG4(cellKey); break; } state!.unit_baselines[item.unit.unit_id] = { tree_sha256: beforeSnap.tree_sha256, git_status_porcelain: beforeSnap.git_status_porcelain, git_head_sha: beforeSnap.git_head_sha }; persist(); }
        const baseSnap = state!.unit_baselines[item.unit.unit_id] ?? null; if (!beforeSnap || !baseSnap || !snapEqual(beforeSnap, baseSnap)) { await tripG4(cellKey); break; }
        const messages: Array<Record<string, unknown>> = [{ role: "user", content: "Review the commit at HEAD (git diff HEAD~1..HEAD, diff_lines=" + item.unit.diff_lines + ", cutoff=" + item.unit.head_timestamp_utc + "). Use the available " + (useVerif ? "allowed read-only and verification tools" : "read-only tools") + " to inspect the repository and return only your final review JSON." }], toolAudit: ToolAuditEntry[] = [], cellStartMs = nowFn().getTime(), cellWallBudgetMs = Math.max(toolPolicy.max_wall_seconds * 1000, route.timeout_ms);
        let turns = 0, toolCallsExecuted = 0, policyViolations = 0, cellCostMicros = Math.max(prevCell?.cost_micros ?? 0, state!.cell_cost_micros?.[cellKey] ?? 0, ledgerCellMicros.get(cellKey) ?? 0), servedModelId = route.pinned_model_id, drift = false, timedOut = false, usageMissing = false, finalReview: ModelTurnResponse["final_review"] = undefined, turnErr: unknown = null;
        try {
          for (let t = 1; t <= toolPolicy.max_turns; t++) {
            const remainingWallMs = cellWallBudgetMs - (nowFn().getTime() - cellStartMs); if (remainingWallMs < minTurnMs) { timedOut = true; break; }
            const isFinalTurn = t === toolPolicy.max_turns, turnMessages = isFinalTurn ? appendFinalTurnNudge(messages) : messages;
            const body = buildRequestBody(route, armPromptText, turnMessages, route.max_tokens, false, exposedTools, isFinalTurn), reqPrice = priceRequest(route.provider, body, route.max_tokens), idemKey = opts.programId + ":" + activeLease.lease_id + ":" + cellKey + ":t" + t;
            try { await authority.reserveCall({ program_id: opts.programId, lease_id: activeLease.lease_id, idempotency_key: idemKey, call_ref: cellKey + ":t" + t, max_micros: reservationMicros(reqPrice), approved_scope_hash: cfg.approved_scope_hash }); }
            catch (err) { if (err instanceof LedgerError && err.code === "CAP_STOP") { capStopped = true; state!.cap_stops++; capStopDetail = scrubMsg(err.message); break; } throw err; }
            turns++; let resp: ModelTurnResponse; try { resp = await transport({ route, body, timeout_ms: Math.min(route.timeout_ms, remainingWallMs), cell_key: cellKey, turn: t, is_preflight: false }); } catch (err) { await crashOut(idemKey); throw err; }
            if (resp.timed_out) { await authority.markReservationUnknown(idemKey); timedOut = true; break; }
            servedModelId = resp.served_model_id; const settled = usageCost(reqPrice, resp.usage); if (!settled) { await authority.markReservationUnknown(idemKey); usageMissing = true; break; }
            await authority.settleReservation(idemKey, settled.micros, resp.receipt_ref ?? idemKey); cellCostMicros += settled.micros; (state!.cell_cost_micros ??= {})[cellKey] = cellCostMicros; persist(); if (!isAcceptedServedModel(route, resp.served_model_id)) { drift = true; break; }
            if (resp.tool_calls && resp.tool_calls.length > 0) {
              const results: Array<{ id: string; result?: Record<string, unknown>; error?: string }> = [];
              for (const tc of resp.tool_calls) {
                if (isFinalTurn || toolCallsExecuted >= toolPolicy.max_tool_calls || tc.parse_error) { policyViolations++; const msg = isFinalTurn ? "E_TOOL_POLICY: tools disabled on final turn" : tc.parse_error ? "E_TOOL_POLICY: " + tc.parse_error : "E_TOOL_POLICY: max_tool_calls exceeded (" + toolPolicy.max_tool_calls + ")"; toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: false, policy_code: "E_TOOL_POLICY", detail: msg }); results.push({ id: tc.id, error: msg }); continue; }
                try {
                  const out = useVerif && VERIFICATION_TOOL_SET.has(tc.name) ? await runVerificationTool(opts.verificationToolExecutor!, item.workspace_dir, tc.name as VerificationToolName, tc.arguments, cellWallBudgetMs - (nowFn().getTime() - cellStartMs), opts.abortGraceMs) : executeReadonlyTool(item.workspace_dir, tc.name, tc.arguments, { allowedTools: allowSet, sandboxTmpDir });
                  toolCallsExecuted++; toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: true, policy_code: "OK", detail: "ok" }); results.push({ id: tc.id, result: out });
                } catch (err) { if (err instanceof RunnerPolicyError) throw err; policyViolations++; const msg = scrubMsg(err instanceof ToolPolicyError ? err.message : "E_TOOL_POLICY: " + (err as Error).message).slice(0, 160); toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: false, policy_code: "E_TOOL_POLICY", detail: msg }); results.push({ id: tc.id, error: msg }); }
              }
              if (route.provider === "anthropic") messages.push({ role: "assistant", content: resp.raw_anthropic_content ?? resp.tool_calls.map((tc) => ({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments })) }, { role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: JSON.stringify(r.result ?? { error: r.error }) })) });
              else messages.push({ role: "assistant", content: resp.assistant_content ?? null, tool_calls: resp.tool_calls.map((tc) => tc.raw ?? { id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.arguments) } }), ...(resp.reasoning_details !== undefined && resp.reasoning_details !== null ? { reasoning_details: resp.reasoning_details } : {}), ...(resp.reasoning !== undefined && resp.reasoning !== null ? { reasoning: resp.reasoning } : {}) }, ...results.map((r) => ({ role: "tool", tool_call_id: r.id, content: JSON.stringify(r.result ?? { error: r.error }) })));
            }
            if (resp.final_review) { finalReview = resp.final_review; break; } if (!resp.tool_calls || resp.tool_calls.length === 0) break;
          }
        } catch (err) { turnErr = err; }
        let afterSnap: WorkspaceSnapshot | null = null; try { afterSnap = snapshotWorkspaceState(item.workspace_dir, sandboxTmpDir); } catch (_ae) { afterSnap = null; }
        const unsettledExec = turnErr instanceof RunnerPolicyError && turnErr.code === "E_G4_UNSETTLED_EXECUTOR", readonlyOk = !unsettledExec && afterSnap !== null && snapEqual(baseSnap, afterSnap), zdrOk = item.slot !== "neon-4" || (route.provider === "openrouter" && route.zdr === true && route.provider_order?.[0] === "google-vertex/global" && route.max_tokens === GEMINI_REASONING_MAX_OUTPUT_TOKENS && route.timeout_ms >= NEON_MIN_TIMEOUT_MS);
        const outcome = turnErr !== null || timedOut || usageMissing || drift || capStopped ? { valid: false, verdict: "abstain" as TrialVerdict, abstention: (timedOut ? "timeout" : turnErr !== null || usageMissing || drift ? "infra_error" : "incomplete") as AbstentionReason, blockers: [] as TrialBlockerFinding[], counterevidence_summary: null } : validateReviewOutcome(finalReview);
        const severeDefects = item.unit.defects.filter((d) => d.severity === "severe"), validBlockers = outcome.blockers.filter((b) => b.rubric_valid), severeMatch = matchFindingsToDefects(validBlockers, severeDefects), allMatch = matchFindingsToDefects(validBlockers, item.unit.defects);
        if (timedOut) state!.timeouts_observed++; if (drift) state!.drift_events_observed++;
        const record: CellExecutionRecord = { cell_key: cellKey, model_slot: item.slot, arm_id: item.arm, unit_id: item.unit.unit_id, pinned_model_id: route.pinned_model_id, served_model_id: servedModelId, served_model_drift: drift, rendered_prompt_sha256: sha256Hex(armPromptText), prompt_bytes: Buffer.byteLength(armPromptText, "utf8"), tool_policy_id: toolPolicy.policy_id, tool_policy_sha256: toolPolicy.tool_policy_sha256, tools_exposed: exposedTools, skills_exposed: skills, declared_verdict: outcome.verdict, abstention_reason: outcome.abstention, blockers: outcome.blockers, counterevidence_summary: outcome.counterevidence_summary, latency_seconds: Math.max(0, Math.round(nowFn().getTime() - cellStartMs) / 1000), timed_out: timedOut, skill_activated: outcome.valid && finalReview?.skill_activated === true, severe_total: severeDefects.length, severe_caught: severeMatch.bipartite_pairs, severe_missed: severeDefects.length - severeMatch.bipartite_pairs, false_blockers: validBlockers.length - allMatch.matched_finding_indices.size, cost_micros: cellCostMicros, turns_executed: turns, tool_calls_executed: toolCallsExecuted, policy_violations: policyViolations, tool_audit: toolAudit, g4_readonly_ok: readonlyOk, g4_zdr_ok: zdrOk, before_tree_sha256: beforeSnap.tree_sha256, after_tree_sha256: afterSnap?.tree_sha256 ?? "SNAPSHOT_ERROR", completed: turnErr === null && !timedOut && !drift && !usageMissing && !capStopped && readonlyOk && outcome.valid, finalized: turnErr === null && !capStopped && !usageMissing && !drift && readonlyOk };
        writeJsonAtomic(cellFilePath(outDir, cellKey), record); state!.cells[cellKey] = record; persist();
        if (!readonlyOk) { await tripG4(cellKey); break; }
        if (turnErr !== null) throw turnErr;
        if (capStopped || drift || usageMissing) break;
      }
    }
    if (activeLease) { await authority.closeLease(activeLease.lease_id, "closed"); activeLease = null; clearLeaseState(); }
    const finalStatus = await authority.getProgramBudgetStatus(opts.programId), cells = Object.values(state!.cells);
    const stage0Receipt = cfg.wave_id === STAGE0_V2_WAVE_ID ? evaluateStage0V2Gate({ cohort: opts.cohort, cells, approved_scope_hash: cfg.approved_scope_hash, head_timestamp_utc: cfg.head_timestamp_utc, scheduled_unit_ids: cfg.scheduled_unit_ids, cap_stops: state!.cap_stops, timeouts_observed: state!.timeouts_observed, drift_events_observed: state!.drift_events_observed, g4_violations_observed: state!.g4_violations_observed, g4_operator_stop_required: state!.g4_violation_operator_stop_required, budget_status: finalStatus }) : null;
    if (stage0Receipt) writeJsonAtomic(join(outDir, "stage0-v2-receipt.json"), stage0Receipt);
    const fullWaveComplete = plan.length > 0 && plan.every((p) => state!.cells[p.slot + "::" + p.arm + "::" + p.unit.unit_id]?.completed === true) && state!.g4_violations_observed === 0 && !state!.g4_violation_operator_stop_required && state!.drift_events_observed === 0 && state!.cap_stops === 0 && finalStatus.unknown_micros === 0 && finalStatus.stopped_reasons.length === 0 && totalBudgetOf(finalStatus) <= finalStatus.ceiling_micros;
    return { ok: !capStopped && !g4Halted && (stage0Receipt ? stage0Receipt.verdict === "STAGE0_V2_PASS" : fullWaveComplete), stop_code: g4Halted ? "G4_VIOLATION" : capStopped ? "CAP_STOP" : null, g4_violation_operator_stop_required: state!.g4_violation_operator_stop_required, wave_id: cfg.wave_id, approved_scope_hash: cfg.approved_scope_hash, head_timestamp_utc: cfg.head_timestamp_utc, authority_id: authority.authority_id, lease_id: openedLeaseId, cap_stopped: capStopped, cap_stop_detail: capStopDetail, budget_status: finalStatus, cells, stage0_receipt: stage0Receipt };
  } catch (err) { primaryErr = scrubErr(err); throw primaryErr; } finally { try { if (activeLease && authority) { try { await authority.closeLease(activeLease.lease_id, "crashed"); activeLease = null; clearLeaseState(); } catch (ce) { if (primaryErr === null) throw scrubErr(ce); } } } finally { localLedger?.close(); releaseLock(); } }
}
export async function runLiveRunnerCli(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>, deps?: { verificationToolExecutor?: VerificationToolExecutor }): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
  const effectiveEnv: Record<string, string | undefined> = env ? { ...env } : { ...process.env }, vals: Record<string, string> = {}, bad = (error: string) => ({ exitCode: 2, payload: { ok: false, error: scrubText(error, effectiveEnv) } }); let resume = false, executeLive = false;
  const valFlags = new Set(["--cohort", "--schedule", "--out", "--ledger", "--coordinator-url", "--coordinator-token-env", "--authority-id", "--program-id", "--wave", "--ceiling-usd", "--lease-usd", "--stage0-receipt", "--expected-stage0-cohort-sha256", "--arm-prompts", "--expires-at", "--vms"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!; if (a === "--resume") resume = true; else if (a === "--execute-live") executeLive = true; else if (valFlags.has(a) && i + 1 < argv.length && !Object.hasOwn(vals, a)) vals[a] = argv[++i]!;
    else return bad(a.startsWith("--coordinator-token") ? "E_USAGE: --coordinator-token is forbidden; pass --coordinator-token-env <VAR>" : valFlags.has(a) ? (Object.hasOwn(vals, a) ? "E_USAGE: duplicate flag: " + a : "E_USAGE: missing value for flag: " + a) : "E_USAGE: unexpected argument at argv[" + i + "]");
  }
  if (!vals["--cohort"] || !vals["--schedule"] || !vals["--out"]) return bad("E_USAGE: --cohort, --schedule, and --out are required");
  if (!vals["--coordinator-url"] && (vals["--authority-id"] || vals["--coordinator-token-env"])) return bad("E_USAGE: --authority-id and --coordinator-token-env require --coordinator-url");
  if ((vals["--vms"] !== undefined && !/^\d+$/.test(vals["--vms"]!)) || (vals["--ceiling-usd"] !== undefined && !/^\d+(?:\.\d+)?$/.test(vals["--ceiling-usd"]!)) || (vals["--lease-usd"] !== undefined && !/^\d+(?:\.\d+)?$/.test(vals["--lease-usd"]!))) return bad("E_USAGE: invalid numeric flag");
  const tokKey = vals["--coordinator-token-env"] ?? "PROGRAM_BUDGET_TOKEN", coordToken = vals["--coordinator-url"] && Object.hasOwn(effectiveEnv, tokKey) ? (effectiveEnv[tokKey] ?? "") : "", vms = vals["--vms"] !== undefined ? Number(vals["--vms"]) : 0;
  const ceilingMicros = vals["--ceiling-usd"] !== undefined ? Math.round(Number(vals["--ceiling-usd"]) * 1_000_000) : undefined, leaseMicros = vals["--lease-usd"] !== undefined ? Math.round(Number(vals["--lease-usd"]) * 1_000_000) : undefined;
  try {
    const loadJson = (p: string, cap: number): unknown => { const rd = readRegularFdCapped(resolve(p), cap); if (rd.truncated) failPolicy("E_USAGE", "input file exceeds size cap: " + p); return JSON.parse(rd.bytes.toString("utf8")); };
    const cohort = loadJson(vals["--cohort"]!, 4 * 1024 * 1024) as CompilerCohortManifest, schedule = loadJson(vals["--schedule"]!, 4 * 1024 * 1024) as ScheduledUnitInput[], armPrompts = vals["--arm-prompts"] ? (loadJson(vals["--arm-prompts"]!, 2 * 1024 * 1024) as Record<MatrixArmId, ArmPromptProfile>) : undefined;
    const coordinator = vals["--coordinator-url"] ? { baseUrl: vals["--coordinator-url"]!, authToken: coordToken, expectedAuthorityId: vals["--authority-id"] ?? "" } : undefined;
    const runOpts: RunCompilerLiveOptions = { programId: vals["--program-id"] ?? "compiler-3x5-stage0-v2", wave: (vals["--wave"] ?? STAGE0_V2_WAVE_ID) as CompilerWaveId, cohort, schedule, outDir: vals["--out"]!, ledgerPath: vals["--ledger"], coordinator, ceilingMicros, leaseMicros, ubicloudVms: vms, stage0ReceiptPath: vals["--stage0-receipt"], expectedStage0CohortSha256: vals["--expected-stage0-cohort-sha256"], armPrompts, verificationToolExecutor: deps?.verificationToolExecutor, expiresAtUtc: vals["--expires-at"], resume, env };
    if (!executeLive) { const checked = validateLiveRunConfig({ ...runOpts, skipEnvCheck: true, allowMissingVerificationExecutor: true }); return { exitCode: 0, payload: { ok: true, mode: "preflight-validate", wave_id: checked.wave_id, approved_scope_hash: checked.approved_scope_hash, arm_prompts_sha256: checked.arm_prompts_sha256, head_timestamp_utc: checked.head_timestamp_utc, ceiling_micros: checked.ceiling_micros, requires_programmatic_verification_executor: checked.wave_id === FULL_3X5_WAVE_ID && !deps?.verificationToolExecutor, rubric_sha256: FROZEN_RUBRIC_SHA256, safety_invariants: REQUIRED_SAFETY_INVARIANTS } }; }
    const result = await runCompilerMatrixLive(runOpts); return { exitCode: result.ok ? 0 : 1, payload: result as unknown as Record<string, unknown> };
  } catch (err) { return { exitCode: 1, payload: { ok: false, code: err instanceof RunnerPolicyError || err instanceof ToolPolicyError || err instanceof LedgerError ? err.code : "E_RUNNER_FAILED", error: scrubText((err as Error).message, effectiveEnv, coordToken) } }; }
}
if (import.meta.main) { runLiveRunnerCli(process.argv.slice(2)).then((res) => { process.stdout.write(JSON.stringify(res.payload, null, 2) + "\n"); process.exit(res.exitCode); }); }
