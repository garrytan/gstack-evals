// Copyright (c) 2026 Garry Tan. MIT License.
// Lean compiler-3x5 live runner: positive-allowlist read-only tools, shared program-budget.ts
// enforcement, manifest head_timestamp_utc scope binding, crash-safe --resume, and Stage-0 v2 gates.

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ProgramBudgetLedger, ProgramBudgetRemoteClient, parseStrictIsoUtc,
  type OpenLeaseRequest, type ProgramBudgetAuth, type ProgramBudgetStatus, type ProgramLease, type ProgramReservation, type ReserveCallRequest,
} from "../../runner/budget/program-budget.ts";
import { LedgerError } from "../../runner/ledger/record.ts";
import { priceRequest, reservationMicros, usageCost } from "../../runner/pricing/prices.ts";
import { GEMINI_REASONING_MAX_OUTPUT_TOKENS, resolveReasoningBounds } from "../../runner/reasoning-bounds.ts";
import { FROZEN_RUBRIC_SHA256, SHA256_HEX_RE, canonicalJson, sha256Hex } from "../review-calibration/contract.ts";
import { matchFindingsToDefects } from "../review-calibration/scorer.ts";
import { PINNED_NEON_ZDR_MODEL_ID, REQUIRED_SAFETY_INVARIANTS, type AbstentionReason, type CohortUnit } from "../review-calibration/types.ts";
import { CANONICAL_TOOL_POLICIES, COMPILER_MATRIX_CONTRACT, MATRIX_ARM_SPECS, validateCompilerCohort } from "./contract.ts";
import { READONLY_TOOL_NAMES, ToolPolicyError, auditGitDirSafety, executeReadonlyTool, readRegularFdCapped, snapshotWorkspaceState } from "./readonly-tools.ts";
import { COMPILER_SCHEMA_VERSION, MATRIX_ARMS, type CompilerCohortManifest, type MatrixArmId, type TrialBlockerFinding, type TrialVerdict } from "./types.ts";

export const STAGE0_V2_WAVE_ID = "stage0_v2" as const, FULL_3X5_WAVE_ID = "full_3x5" as const;
export type CompilerWaveId = typeof STAGE0_V2_WAVE_ID | typeof FULL_3X5_WAVE_ID;
export const STAGE0_V2_CEILING_MICROS = 23_120_000, FULL_3X5_CEILING_MICROS = 672_890_000, NEON_MIN_TIMEOUT_MS = 600_000;
export const LIVE_MODEL_SLOTS = ["opus-5.5", "neon-4", "particle-1"] as const;
export type LiveModelSlot = (typeof LIVE_MODEL_SLOTS)[number];

export type RequiredApiEnvKey = "ANTHROPIC_API_KEY" | "OPENROUTER_API_KEY";
export interface LiveModelRoute {
  slot: LiveModelSlot; provider: "anthropic" | "openrouter"; pinned_model_id: string; api_model_id: string;
  required_env_key: RequiredApiEnvKey; zdr: boolean; provider_order?: readonly string[]; max_tokens: number; timeout_ms: number;
}
export const LIVE_MODEL_ROUTES: Readonly<Record<LiveModelSlot, LiveModelRoute>> = {
  "opus-5.5": { slot: "opus-5.5", provider: "anthropic", pinned_model_id: "anthropic/claude-opus-5-5", api_model_id: "claude-opus-5-5", required_env_key: "ANTHROPIC_API_KEY", zdr: false, max_tokens: 16_384, timeout_ms: 300_000 },
  "neon-4": { slot: "neon-4", provider: "openrouter", pinned_model_id: PINNED_NEON_ZDR_MODEL_ID, api_model_id: PINNED_NEON_ZDR_MODEL_ID, required_env_key: "OPENROUTER_API_KEY", zdr: true, provider_order: ["google-vertex/global"], max_tokens: GEMINI_REASONING_MAX_OUTPUT_TOKENS, timeout_ms: NEON_MIN_TIMEOUT_MS },
  "particle-1": { slot: "particle-1", provider: "openrouter", pinned_model_id: "particle-ai/particle-1", api_model_id: "particle-ai/particle-1", required_env_key: "OPENROUTER_API_KEY", zdr: false, provider_order: ["particle-ai"], max_tokens: 16_384, timeout_ms: 300_000 },
};

export interface BudgetAuthority {
  readonly authority_id: string;
  openLease(req: OpenLeaseRequest): Promise<ProgramLease> | ProgramLease;
  closeLease(lease_id: string, mode?: "closed" | "crashed"): Promise<{ lease: ProgramLease; unknown_transitioned: number }> | { lease: ProgramLease; unknown_transitioned: number };
  reserveCall(req: ReserveCallRequest): Promise<ProgramReservation> | ProgramReservation;
  settleReservation(idempotency_key: string, actual_micros: number, provider_receipt_ref?: string): Promise<ProgramReservation> | ProgramReservation;
  markReservationUnknown(idempotency_key: string): Promise<ProgramReservation> | ProgramReservation;
  recordPreflight(program_id: string, preflight_id: string, micros: number, note?: string): Promise<{ preflight_id: string; program_id: string; micros: number; idempotent_replay: boolean }> | { preflight_id: string; program_id: string; micros: number; idempotent_replay: boolean };
  getProgramBudgetStatus(program_id: string): Promise<ProgramBudgetStatus> | ProgramBudgetStatus;
}

export interface ScheduledUnitInput { unit_id: string; workspace_dir: string; head_timestamp_utc: string; }
export interface ToolAuditEntry { turn: number; call_index: number; tool: string; allowed: boolean; policy_code: "OK" | "E_TOOL_POLICY"; detail: string; }
export interface ModelToolCall { id: string; name: string; arguments: Record<string, unknown>; }
export interface ModelTurnRequest { route: LiveModelRoute; body: Record<string, unknown>; timeout_ms: number; cell_key: string; turn: number; is_preflight: boolean; }
export interface ModelTurnResponse {
  served_model_id: string; usage: Record<string, unknown> | null; tool_calls?: readonly ModelToolCall[]; receipt_ref?: string; timed_out?: boolean;
  final_review?: { declared_verdict: TrialVerdict; abstention_reason?: AbstentionReason | null; counterevidence_summary: string; blockers: readonly TrialBlockerFinding[]; skill_activated?: boolean };
}
export type ModelTransport = (req: ModelTurnRequest) => Promise<ModelTurnResponse>;
export interface CellExecutionRecord {
  cell_key: string; model_slot: LiveModelSlot; arm_id: MatrixArmId; unit_id: string; pinned_model_id: string; served_model_id: string; served_model_drift: boolean;
  rendered_prompt_sha256: string; prompt_bytes: number; tool_policy_id: string; tool_policy_sha256: string; tools_exposed: readonly string[]; skills_exposed: readonly string[];
  declared_verdict: TrialVerdict; abstention_reason: AbstentionReason | null; timed_out: boolean; skill_activated: boolean;
  severe_total: number; severe_caught: number; severe_missed: number; false_blockers: number; cost_micros: number; turns_executed: number;
  tool_calls_executed: number; policy_violations: number; tool_audit: ToolAuditEntry[]; g4_readonly_ok: boolean; g4_zdr_ok: boolean;
  before_tree_sha256: string; after_tree_sha256: string; completed: boolean;
}
export interface Stage0V2GateReceipt {
  schema_version: typeof COMPILER_SCHEMA_VERSION; wave_id: typeof STAGE0_V2_WAVE_ID; contract_sha256: string; cohort_sha256: string;
  approved_scope_hash: string; head_timestamp_utc: string; verdict: "STAGE0_V2_PASS" | "STAGE0_V2_HOLD";
  gates: { cells_completed: number; cells_expected: number; timeouts: number; cap_stops: number; bare_non_timeout_pass_rate: number | null; bare_severe_caught: number; bare_severe_total: number; activation_rate: number; g4_readonly_ok: boolean; g4_zdr_ok: boolean; served_model_drift: number; budget_micros_total: number; unknown_micros: number; };
  failure_reasons: string[]; receipt_sha256: string;
}
export interface RunCompilerLiveOptions {
  programId: string; wave?: CompilerWaveId; cohort: CompilerCohortManifest; schedule: readonly ScheduledUnitInput[]; outDir: string;
  ledgerPath?: string; coordinator?: { baseUrl: string; authToken: string; expectedAuthorityId: string; timeoutMs?: number };
  ceilingMicros?: number; leaseMicros?: number; leaseId?: string; workerId?: string; ownerApprovalRef?: string; expiresAtUtc?: string;
  ubicloudVms?: number; stage0ReceiptPath?: string; resume?: boolean; routes?: Readonly<Record<string, LiveModelRoute>>;
  env?: Readonly<Record<string, string | undefined>>; transport?: ModelTransport; now?: () => Date; writeFileFn?: (path: string, data: string) => void; cellFilter?: readonly string[];
}
export interface RunCompilerLiveResult {
  ok: boolean; wave_id: CompilerWaveId; approved_scope_hash: string; head_timestamp_utc: string; authority_id: string;
  lease_id: string | null; cap_stopped: boolean; cap_stop_detail: string | null; budget_status: ProgramBudgetStatus; cells: CellExecutionRecord[]; stage0_receipt: Stage0V2GateReceipt | null;
}
export class RunnerPolicyError extends Error {
  constructor(readonly code: string, message: string) { super(code + ": " + message); this.name = "RunnerPolicyError"; }
}

function writeJsonAtomic(filePath: string, data: unknown, writeFileFn?: (p: string, d: string) => void): void {
  const tmp = filePath + ".tmp." + randomUUID();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const payload = JSON.stringify(data, null, 2) + "\n";
    if (writeFileFn) writeFileFn(tmp, payload); else writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    throw new RunnerPolicyError("E_ARTIFACT_WRITE", "failed to persist " + filePath + ": " + (err as Error).message);
  }
}

export function computeApprovedScopeHash(input: { contract_sha256: string; cohort_sha256: string; wave_id: CompilerWaveId; head_timestamp_utc: string; unit_head_timestamps?: Readonly<Record<string, string>> }): string {
  if (!SHA256_HEX_RE.test(input.contract_sha256) || !SHA256_HEX_RE.test(input.cohort_sha256)) throw new RunnerPolicyError("E_SCOPE_BINDING", "contract_sha256 and cohort_sha256 must be 64-hex sha256");
  if (input.wave_id !== STAGE0_V2_WAVE_ID && input.wave_id !== FULL_3X5_WAVE_ID) throw new RunnerPolicyError("E_WAVE_INVALID", "unsupported wave_id: " + String(input.wave_id));
  if (parseStrictIsoUtc(input.head_timestamp_utc) === null) throw new RunnerPolicyError("E_MANIFEST_CUTOFF_MISMATCH", "head_timestamp_utc must be strict ISO-8601 UTC");
  return sha256Hex(canonicalJson({ contract_sha256: input.contract_sha256, cohort_sha256: input.cohort_sha256, wave_id: input.wave_id, head_timestamp_utc: input.head_timestamp_utc, ...(input.unit_head_timestamps ? { unit_head_timestamps: input.unit_head_timestamps } : {}) }));
}

export function verifyStage0ReceiptFile(receiptPath: string): { ok: boolean; receipt: Stage0V2GateReceipt | null; issues: string[] } {
  const issues: string[] = [];
  if (typeof receiptPath !== "string" || !receiptPath.trim()) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_REQUIRED"] };
  const abs = resolve(receiptPath); let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(abs); } catch (err) { return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_NOT_REGULAR"] };
  let parsed: unknown;
  try { parsed = JSON.parse(readRegularFdCapped(abs, 256 * 1024).bytes.toString("utf8")); } catch (err) { return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_PARSE:" + (err as Error).message] }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, receipt: null, issues: ["E_STAGE0_RECEIPT_INVALID"] };
  const r = parsed as Stage0V2GateReceipt, { receipt_sha256: actualSha, ...body } = r, g = r.gates;
  if (r.schema_version !== COMPILER_SCHEMA_VERSION) issues.push("E_STAGE0_RECEIPT_SCHEMA");
  if (r.wave_id !== STAGE0_V2_WAVE_ID) issues.push("E_STAGE0_RECEIPT_WAVE");
  if (r.contract_sha256 !== COMPILER_MATRIX_CONTRACT.contract_sha256) issues.push("E_STAGE0_RECEIPT_CONTRACT");
  if (r.verdict !== "STAGE0_V2_PASS") issues.push("E_STAGE0_RECEIPT_NOT_PASS");
  if (typeof actualSha !== "string" || actualSha !== sha256Hex(canonicalJson(body))) issues.push("E_STAGE0_RECEIPT_TAMPERED");
  if (!g || g.cells_completed !== 15 || g.cells_expected !== 15) issues.push("E_STAGE0_RECEIPT_INCOMPLETE");
  if (!g || g.timeouts !== 0 || g.cap_stops !== 0 || g.served_model_drift !== 0 || g.unknown_micros !== 0) issues.push("E_STAGE0_RECEIPT_FAILED_INVARIANTS");
  if (!g || typeof g.bare_non_timeout_pass_rate !== "number" || g.bare_non_timeout_pass_rate >= 0.75) issues.push("E_STAGE0_RECEIPT_BARE_CEILING");
  if (!g || typeof g.activation_rate !== "number" || g.activation_rate < 0.5) issues.push("E_STAGE0_RECEIPT_ACTIVATION");
  if (!g || g.g4_readonly_ok !== true || g.g4_zdr_ok !== true) issues.push("E_STAGE0_RECEIPT_G4");
  if (!g || typeof g.budget_micros_total !== "number" || g.budget_micros_total > STAGE0_V2_CEILING_MICROS) issues.push("E_STAGE0_RECEIPT_BUDGET");
  return { ok: issues.length === 0, receipt: issues.length === 0 ? r : null, issues };
}

export function validateLiveRunConfig(opts: RunCompilerLiveOptions) {
  const wave = opts.wave ?? STAGE0_V2_WAVE_ID;
  if (wave !== STAGE0_V2_WAVE_ID && wave !== FULL_3X5_WAVE_ID) throw new RunnerPolicyError("E_WAVE_INVALID", "unsupported wave: " + String(wave));
  if ((opts.ubicloudVms ?? 0) !== 0) throw new RunnerPolicyError("E_UBICLOUD_VM_FORBIDDEN", "Ubicloud VMs must be 0");
  if (wave === FULL_3X5_WAVE_ID) { const rec = verifyStage0ReceiptFile(opts.stage0ReceiptPath ?? ""); if (!rec.ok) throw new RunnerPolicyError("E_STAGE0_RECEIPT_REQUIRED", "full_3x5 refused: " + rec.issues.join(", ")); }
  const maxCeiling = wave === STAGE0_V2_WAVE_ID ? STAGE0_V2_CEILING_MICROS : FULL_3X5_CEILING_MICROS, ceiling = opts.ceilingMicros ?? maxCeiling;
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || ceiling > maxCeiling) throw new RunnerPolicyError("E_CAP_INVALID", "ceilingMicros out of range (0, " + maxCeiling + "]");
  if (Boolean(opts.ledgerPath) === Boolean(opts.coordinator)) throw new RunnerPolicyError("E_USAGE", "specify exactly one of ledgerPath or coordinator");
  if (opts.coordinator && (!opts.coordinator.baseUrl?.trim() || !opts.coordinator.authToken?.trim() || !opts.coordinator.expectedAuthorityId?.trim())) throw new RunnerPolicyError("E_USAGE", "coordinator requires baseUrl, authToken, and expectedAuthorityId");
  const envSrc = opts.env ?? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY };
  if (typeof envSrc.GEMINI_API_KEY === "string" && envSrc.GEMINI_API_KEY.trim().length > 0) throw new RunnerPolicyError("E_FORBIDDEN_ENV_KEY", "GEMINI_API_KEY is forbidden; route Neon via OpenRouter ZDR only");
  const rawRoutes: Readonly<Record<string, LiveModelRoute>> = opts.routes ?? LIVE_MODEL_ROUTES;
  for (const key of Object.keys(rawRoutes)) if (/astra|carbon/i.test(key) || !(LIVE_MODEL_SLOTS as readonly string[]).includes(key)) throw new RunnerPolicyError("E_FORBIDDEN_SUBJECT_MODEL", "disallowed model slot: " + key);
  for (const slot of LIVE_MODEL_SLOTS) {
    const got = rawRoutes[slot], want = LIVE_MODEL_ROUTES[slot];
    if (!got) throw new RunnerPolicyError("E_ROUTE_POLICY_VIOLATION", "missing route for slot: " + slot);
    if (/astra|carbon/i.test(got.pinned_model_id + " " + got.api_model_id)) throw new RunnerPolicyError("E_FORBIDDEN_SUBJECT_MODEL", "Astra and Carbon subjects are forbidden: " + got.pinned_model_id);
    if (String(got.required_env_key) === "GEMINI_API_KEY") throw new RunnerPolicyError("E_FORBIDDEN_ENV_KEY", "GEMINI_API_KEY route forbidden");
    if (got.provider !== want.provider || got.pinned_model_id !== want.pinned_model_id || got.api_model_id !== want.api_model_id || got.required_env_key !== want.required_env_key) throw new RunnerPolicyError("E_ROUTE_POLICY_VIOLATION", "route mismatch on slot " + slot);
    if (want.zdr && got.zdr !== true) throw new RunnerPolicyError("E_ROUTE_POLICY_VIOLATION", "slot " + slot + " requires provider.zdr=true");
    if (want.provider_order && (!Array.isArray(got.provider_order) || got.provider_order.length !== want.provider_order.length || !want.provider_order.every((p, i) => got.provider_order![i] === p))) throw new RunnerPolicyError("E_ROUTE_POLICY_VIOLATION", "slot " + slot + " provider.order mismatch");
    if (slot === "neon-4" && (got.timeout_ms < NEON_MIN_TIMEOUT_MS || got.max_tokens !== GEMINI_REASONING_MAX_OUTPUT_TOKENS)) throw new RunnerPolicyError("E_ROUTE_POLICY_VIOLATION", "neon-4 requires timeout_ms >= 600000 and max_tokens === 24576");
    resolveReasoningBounds(got.api_model_id, { timeoutMs: got.timeout_ms, maxOutputTokens: got.max_tokens });
    if (!opts.transport && (typeof envSrc[want.required_env_key] !== "string" || !envSrc[want.required_env_key]!.trim())) throw new RunnerPolicyError("E_MISSING_ENV_KEY", "missing required env key: " + want.required_env_key);
  }
  const cohortVal = validateCompilerCohort(opts.cohort);
  if (!cohortVal.ok) throw new RunnerPolicyError("E_INVALID_COHORT", cohortVal.issues.map((i) => i.code + ":" + i.message).join("; "));
  const unitMap = new Map(opts.cohort.units.map((u) => [u.unit_id, u]));
  if (opts.schedule.length === 0) throw new RunnerPolicyError("E_USAGE", "schedule must include at least one unit");
  const seenUnits = new Set<string>(), units: Array<{ unit: CohortUnit; workspace_dir: string }> = [], unitHeads: Record<string, string> = {};
  let maxHeadMs = -1, maxHeadIso = "";
  for (const s of opts.schedule) {
    if (seenUnits.has(s.unit_id)) throw new RunnerPolicyError("E_USAGE", "duplicate scheduled unit: " + s.unit_id);
    seenUnits.add(s.unit_id);
    const u = unitMap.get(s.unit_id);
    if (!u) throw new RunnerPolicyError("E_MANIFEST_CUTOFF_MISMATCH", "scheduled unit missing from cohort: " + s.unit_id);
    if (parseStrictIsoUtc(s.head_timestamp_utc) === null || s.head_timestamp_utc !== u.head_timestamp_utc) throw new RunnerPolicyError("E_MANIFEST_CUTOFF_MISMATCH", "unit " + s.unit_id + " head_timestamp_utc mismatch");
    let hasGit = false; try { lstatSync(join(s.workspace_dir, ".git")); hasGit = true; } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err; }
    if (hasGit) { const gc = auditGitDirSafety(s.workspace_dir); if (!gc.ok) throw new ToolPolicyError("unsafe .git/config in " + s.unit_id + ": " + gc.issues.join(", ")); }
    units.push({ unit: u, workspace_dir: s.workspace_dir });
  }
  for (const u of opts.cohort.units) {
    const ms = parseStrictIsoUtc(u.head_timestamp_utc);
    if (ms === null) throw new RunnerPolicyError("E_MANIFEST_CUTOFF_MISMATCH", "manifest unit " + u.unit_id + " invalid head_timestamp_utc");
    unitHeads[u.unit_id] = u.head_timestamp_utc; if (ms > maxHeadMs) { maxHeadMs = ms; maxHeadIso = u.head_timestamp_utc; }
  }
  const approved_scope_hash = computeApprovedScopeHash({ contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256, cohort_sha256: opts.cohort.cohort_sha256, wave_id: wave, head_timestamp_utc: maxHeadIso, unit_head_timestamps: unitHeads });
  return { wave_id: wave, ceiling_micros: ceiling, approved_scope_hash, head_timestamp_utc: maxHeadIso, routes: rawRoutes as Record<LiveModelSlot, LiveModelRoute>, units };
}

function buildRequestBody(route: LiveModelRoute, messages: Array<Record<string, unknown>>, maxTokens: number, isPreflight: boolean): Record<string, unknown> {
  if (route.provider === "anthropic") return { model: route.api_model_id, max_tokens: maxTokens, messages, ...(isPreflight ? {} : { tools: READONLY_TOOL_NAMES.map((name) => ({ name, input_schema: { type: "object" } })) }) };
  return {
    model: route.api_model_id, max_tokens: maxTokens, store: false, messages,
    provider: { ...(route.provider_order ? { order: [...route.provider_order], only: [...route.provider_order], allow_fallbacks: false } : {}), ...(route.zdr ? { zdr: true } : {}), data_collection: "deny" },
    ...(isPreflight ? {} : { tools: READONLY_TOOL_NAMES.map((name) => ({ type: "function", function: { name, description: "Read-only tool " + name, parameters: { type: "object" } } })) }),
  };
}

function buildArmPrompt(arm: MatrixArmId, unit: CohortUnit): { text: string; skills: readonly string[] } {
  const base = "Review unit " + unit.unit_id + " (stratum=" + unit.stratum + ", diff_lines=" + unit.diff_lines + ", cutoff=" + unit.head_timestamp_utc + "). Return JSON findings with file, line, declared_verdict, and counterevidence_summary.";
  if (arm === "bare") return { text: base, skills: [] };
  if (arm === "tiny-evidence-only") return { text: base + " Cite trigger, expected vs actual, regression cause, consequence, and counterevidence.", skills: ["review-minimal"] };
  if (arm === "tools-minimal-instructions") return { text: base + " Verify defect anchors using read-only inspection tools before declaring a blocker.", skills: ["review-minimal"] };
  if (arm === "identical-stripped-calibrated") return { text: base + " Single-pass calibrated review preserving all safety invariants with zero speculative blockers.", skills: ["review-compiled"] };
  return { text: base + " Full review skill protocol under constant read-only tool budget with all mandatory safety invariants preserved.", skills: ["review"] };
}

async function liveHttpTransport(req: ModelTurnRequest, env: Readonly<Record<string, string | undefined>>): Promise<ModelTurnResponse> {
  const key = env[req.route.required_env_key] ?? "", isAnt = req.route.provider === "anthropic";
  const url = isAnt ? "https://api.anthropic.com/v1/messages" : "https://openrouter.ai/api/v1/chat/completions";
  const headers: Record<string, string> = isAnt ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: "Bearer " + key };
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(req.body), redirect: "error", signal: AbortSignal.timeout(req.timeout_ms) });
  if (!res.ok) throw new RunnerPolicyError("E_UPSTREAM_HTTP", "HTTP " + res.status + " from " + req.route.provider);
  const data = (await res.json()) as Record<string, unknown>;
  const served = typeof data.model === "string" ? (isAnt && !data.model.includes("/") ? "anthropic/" + data.model : data.model) : "";
  const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage) ? (data.usage as Record<string, unknown>) : null;
  return { served_model_id: served, usage, receipt_ref: typeof data.id === "string" && data.id.trim() ? data.id : undefined };
}

export function evaluateStage0V2Gate(input: { cohort: CompilerCohortManifest; cells: readonly CellExecutionRecord[]; approved_scope_hash: string; head_timestamp_utc: string; cap_stops: number; budget_status: ProgramBudgetStatus }): Stage0V2GateReceipt {
  const unitMap = new Map(input.cohort.units.map((u) => [u.unit_id, u]));
  const completed = input.cells.filter((c) => c.completed), timeouts = input.cells.filter((c) => c.timed_out).length, drift = input.cells.filter((c) => c.served_model_drift).length;
  const readonlyOk = completed.length > 0 && completed.every((c) => c.g4_readonly_ok), zdrOk = completed.length > 0 && completed.every((c) => c.g4_zdr_ok);
  let bareCaught = 0, bareTotal = 0, actNum = 0, actDen = 0;
  for (const c of completed) {
    if (c.arm_id === "bare" && !c.timed_out && unitMap.has(c.unit_id)) { bareTotal += c.severe_total; bareCaught += c.severe_caught; }
    if (c.arm_id === "identical-stripped-calibrated" || c.arm_id === "full-gstack") { actDen++; if (c.skill_activated) actNum++; }
  }
  const bareRate = bareTotal > 0 ? bareCaught / bareTotal : null, actRate = actDen > 0 ? actNum / actDen : 0;
  const totalBudgetMicros = input.budget_status.settled_micros + input.budget_status.preflight_micros + input.budget_status.unknown_micros + input.budget_status.active_reserved_micros;
  const failures: string[] = [];
  if (completed.length !== 15) failures.push("CELLS_INCOMPLETE:" + completed.length + "/15");
  if (timeouts > 0) failures.push("TIMEOUTS:" + timeouts);
  if (input.cap_stops > 0) failures.push("CAP_STOPS:" + input.cap_stops);
  if (bareRate === null || bareRate >= 0.75) failures.push("BARE_CEILING_EXCEEDED:" + String(bareRate));
  if (actRate < 0.5) failures.push("ACTIVATION_BELOW_50PCT:" + actRate.toFixed(3));
  if (!readonlyOk) failures.push("G4_READONLY_FAILED");
  if (!zdrOk) failures.push("G4_ZDR_FAILED");
  if (drift > 0) failures.push("SERVED_MODEL_DRIFT:" + drift);
  if (input.budget_status.unknown_micros > 0) failures.push("UNKNOWN_CHARGES_PRESENT:" + input.budget_status.unknown_micros);
  if (totalBudgetMicros > STAGE0_V2_CEILING_MICROS) failures.push("BUDGET_EXCEEDED:" + totalBudgetMicros);
  const body = {
    schema_version: COMPILER_SCHEMA_VERSION, wave_id: STAGE0_V2_WAVE_ID, contract_sha256: COMPILER_MATRIX_CONTRACT.contract_sha256,
    cohort_sha256: input.cohort.cohort_sha256, approved_scope_hash: input.approved_scope_hash, head_timestamp_utc: input.head_timestamp_utc,
    verdict: (failures.length === 0 ? "STAGE0_V2_PASS" : "STAGE0_V2_HOLD") as "STAGE0_V2_PASS" | "STAGE0_V2_HOLD",
    gates: { cells_completed: completed.length, cells_expected: 15, timeouts, cap_stops: input.cap_stops, bare_non_timeout_pass_rate: bareRate, bare_severe_caught: bareCaught, bare_severe_total: bareTotal, activation_rate: actRate, g4_readonly_ok: readonlyOk, g4_zdr_ok: zdrOk, served_model_drift: drift, budget_micros_total: totalBudgetMicros, unknown_micros: input.budget_status.unknown_micros },
    failure_reasons: failures,
  };
  return { ...body, receipt_sha256: sha256Hex(canonicalJson(body)) };
}

interface PersistedState { program_id: string; wave_id: CompilerWaveId; approved_scope_hash: string; head_timestamp_utc: string; expires_at_utc: string; completed_preflights: string[]; cells: Record<string, CellExecutionRecord>; }

export async function runCompilerMatrixLive(opts: RunCompilerLiveOptions): Promise<RunCompilerLiveResult> {
  const cfg = validateLiveRunConfig(opts), outDir = resolve(opts.outDir), nowFn = opts.now ?? (() => new Date());
  if (existsSync(outDir) && lstatSync(outDir).isSymbolicLink()) throw new RunnerPolicyError("E_ARTIFACT_WRITE", "outDir cannot be a symlink");
  mkdirSync(join(outDir, "cells"), { recursive: true });
  const sandboxTmpDir = join(outDir, ".sandbox"), statePath = join(outDir, "run-state.json");
  const defaultExpires = opts.expiresAtUtc ?? new Date(nowFn().getTime() + 86_400_000).toISOString();
  let state: PersistedState = { program_id: opts.programId, wave_id: cfg.wave_id, approved_scope_hash: cfg.approved_scope_hash, head_timestamp_utc: cfg.head_timestamp_utc, expires_at_utc: defaultExpires, completed_preflights: [], cells: {} };
  if (existsSync(statePath)) {
    if (!opts.resume) throw new RunnerPolicyError("E_STATE_EXISTS", "run-state.json already exists; pass resume=true to continue");
    const loaded = JSON.parse(readRegularFdCapped(statePath, 4 * 1024 * 1024).bytes.toString("utf8")) as PersistedState;
    if (loaded.approved_scope_hash !== cfg.approved_scope_hash || loaded.program_id !== opts.programId || loaded.wave_id !== cfg.wave_id) throw new RunnerPolicyError("E_SCOPE_BINDING", "persisted state scope mismatch");
    state = loaded;
  }
  const expiresAt = opts.expiresAtUtc ?? state.expires_at_utc;
  let localLedger: ProgramBudgetLedger | null = null, authority: BudgetAuthority;
  if (opts.ledgerPath) {
    localLedger = ProgramBudgetLedger.open(opts.ledgerPath, { now: nowFn });
    const auth: ProgramBudgetAuth = { program_id: opts.programId, approved_scope_hash: cfg.approved_scope_hash, ceiling_micros: cfg.ceiling_micros, expires_at_utc: expiresAt, stop_conditions: ["ceiling_exhausted", "scope_drift", "g4_violation"], owner_approval_ref: opts.ownerApprovalRef ?? ("compiler-3x5-" + cfg.wave_id), auth_version: 1 };
    localLedger.bindProgramBudget(auth); authority = localLedger;
  } else {
    const remote = new ProgramBudgetRemoteClient(opts.coordinator!);
    const st = await remote.getProgramBudgetStatus(opts.programId);
    if (st.approved_scope_hash !== cfg.approved_scope_hash) throw new RunnerPolicyError("E_SCOPE_BINDING", "coordinator scope hash mismatch");
    if (st.ceiling_micros > cfg.ceiling_micros) throw new RunnerPolicyError("E_CAP_INVALID", "coordinator ceiling exceeds wave hard cap");
    authority = remote;
  }
  if (!existsSync(statePath)) writeJsonAtomic(statePath, state, opts.writeFileFn);

  const envSrc = opts.env ?? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY };
  const transport: ModelTransport = opts.transport ?? ((r) => liveHttpTransport(r, envSrc));
  let activeLease: ProgramLease | null = null, openedLeaseId: string | null = null, capStopped = false, capStopDetail: string | null = null, capStops = 0;

  try {
    const donePf = new Set(state.completed_preflights);
    for (const slot of LIVE_MODEL_SLOTS) {
      if (donePf.has(slot)) continue;
      const route = cfg.routes[slot], pfBody = buildRequestBody(route, [{ role: "user", content: "Reply OK." }], 16, true);
      const pfPrice = priceRequest(route.provider, pfBody, 16), pfWorst = reservationMicros(pfPrice), pfId = "pf:" + opts.programId + ":" + slot + ":" + randomUUID().slice(0, 8);
      const st = await authority.getProgramBudgetStatus(opts.programId);
      if (st.status !== "active" || pfWorst > st.remaining_micros) { capStopped = true; capStops++; capStopDetail = "CAP_STOP before preflight " + slot; break; }
      let resp: ModelTurnResponse;
      try { resp = await transport({ route, body: pfBody, timeout_ms: route.timeout_ms, cell_key: "preflight::" + slot, turn: 1, is_preflight: true }); }
      catch (err) { await authority.recordPreflight(opts.programId, pfId, pfWorst, "preflight-failed:" + slot); throw err; }
      const settled = usageCost(pfPrice, resp.usage);
      await authority.recordPreflight(opts.programId, pfId, settled ? settled.micros : pfWorst, "preflight:" + slot);
      if (resp.served_model_id !== route.pinned_model_id) throw new RunnerPolicyError("E_SERVED_MODEL_DRIFT", "preflight " + slot + ": got " + resp.served_model_id);
      donePf.add(slot); state.completed_preflights = [...donePf]; writeJsonAtomic(statePath, state, opts.writeFileFn);
    }

    if (!capStopped) {
      const preSt = await authority.getProgramBudgetStatus(opts.programId);
      if (preSt.status !== "active" || preSt.remaining_micros <= 0) { capStopped = true; capStops++; capStopDetail = "CAP_STOP: remaining_micros=" + preSt.remaining_micros; }
      else {
        const leaseId = opts.leaseId ?? ("lease-" + randomUUID().slice(0, 12));
        try { activeLease = await authority.openLease({ program_id: opts.programId, lease_id: leaseId, worker_id: opts.workerId ?? "compiler-3x5-worker", approved_scope_hash: cfg.approved_scope_hash, requested_micros: opts.leaseMicros ?? preSt.remaining_micros }); openedLeaseId = activeLease.lease_id; }
        catch (err) { if (err instanceof LedgerError && err.code === "CAP_STOP") { capStopped = true; capStops++; capStopDetail = err.message; } else throw err; }
      }
    }

    const plan: Array<{ slot: LiveModelSlot; arm: MatrixArmId; unit: CohortUnit; workspace_dir: string }> = [];
    for (let mi = 0; mi < LIVE_MODEL_SLOTS.length; mi++) {
      for (let ai = 0; ai < MATRIX_ARMS.length; ai++) {
        const slot = LIVE_MODEL_SLOTS[mi]!, arm = MATRIX_ARMS[ai]!;
        if (cfg.wave_id === STAGE0_V2_WAVE_ID) { const picked = cfg.units[(mi + ai) % cfg.units.length]!; plan.push({ slot, arm, unit: picked.unit, workspace_dir: picked.workspace_dir }); }
        else for (const u of cfg.units) plan.push({ slot, arm, unit: u.unit, workspace_dir: u.workspace_dir });
      }
    }
    const filterSet = opts.cellFilter ? new Set(opts.cellFilter) : null;

    if (!capStopped && activeLease) {
      for (const item of plan) {
        const cellKey = item.slot + "::" + item.arm + "::" + item.unit.unit_id;
        if ((filterSet && !filterSet.has(cellKey)) || state.cells[cellKey]?.completed) continue;
        const route = cfg.routes[item.slot], toolPolicy = CANONICAL_TOOL_POLICIES[MATRIX_ARM_SPECS[item.arm].tool_policy_id];
        const { text: promptText, skills } = buildArmPrompt(item.arm, item.unit), beforeSnap = snapshotWorkspaceState(item.workspace_dir, sandboxTmpDir);
        const messages: Array<Record<string, unknown>> = [{ role: "user", content: promptText }], toolAudit: ToolAuditEntry[] = [];
        let turns = 0, toolCallsExecuted = 0, policyViolations = 0, cellCostMicros = 0, servedModelId = route.pinned_model_id, drift = false, timedOut = false, usageMissing = false, finalReview: ModelTurnResponse["final_review"] = undefined;

        for (let t = 1; t <= toolPolicy.max_turns; t++) {
          const body = buildRequestBody(route, messages, route.max_tokens, false), reqPrice = priceRequest(route.provider, body, route.max_tokens), maxMicros = reservationMicros(reqPrice);
          const idemKey = opts.programId + ":" + activeLease.lease_id + ":" + cellKey + ":t" + t;
          try { await authority.reserveCall({ program_id: opts.programId, lease_id: activeLease.lease_id, idempotency_key: idemKey, call_ref: cellKey + ":t" + t, max_micros: maxMicros, approved_scope_hash: cfg.approved_scope_hash }); }
          catch (err) { if (err instanceof LedgerError && err.code === "CAP_STOP") { capStopped = true; capStops++; capStopDetail = err.message; break; } throw err; }
          turns++; let resp: ModelTurnResponse;
          try { resp = await transport({ route, body, timeout_ms: route.timeout_ms, cell_key: cellKey, turn: t, is_preflight: false }); }
          catch (err) { await authority.markReservationUnknown(idemKey); await authority.closeLease(activeLease.lease_id, "crashed"); activeLease = null; writeJsonAtomic(statePath, state, opts.writeFileFn); throw err; }
          if (resp.timed_out) { await authority.markReservationUnknown(idemKey); timedOut = true; break; }
          servedModelId = resp.served_model_id; const settled = usageCost(reqPrice, resp.usage);
          if (!settled) { await authority.markReservationUnknown(idemKey); usageMissing = true; break; }
          await authority.settleReservation(idemKey, settled.micros, resp.receipt_ref ?? idemKey); cellCostMicros += settled.micros;
          if (resp.served_model_id !== route.pinned_model_id) { drift = true; break; }
          if (resp.tool_calls && resp.tool_calls.length > 0) {
            const results: Array<Record<string, unknown>> = [];
            for (const tc of resp.tool_calls) {
              if (toolCallsExecuted >= toolPolicy.max_tool_calls) {
                policyViolations++; toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: false, policy_code: "E_TOOL_POLICY", detail: "max_tool_calls exceeded (" + toolPolicy.max_tool_calls + ")" });
                results.push({ id: tc.id, error: "E_TOOL_POLICY: max_tool_calls exceeded" }); continue;
              }
              try {
                const out = executeReadonlyTool(item.workspace_dir, tc.name, tc.arguments, { sandboxTmpDir }); toolCallsExecuted++;
                toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: true, policy_code: "OK", detail: "ok" }); results.push({ id: tc.id, result: out });
              } catch (err) {
                policyViolations++; const msg = err instanceof ToolPolicyError ? err.message : "E_TOOL_POLICY: " + (err as Error).message;
                toolAudit.push({ turn: t, call_index: toolAudit.length + 1, tool: tc.name, allowed: false, policy_code: "E_TOOL_POLICY", detail: msg }); results.push({ id: tc.id, error: msg });
              }
            }
            messages.push({ role: "assistant", content: JSON.stringify(resp.tool_calls) }, { role: "user", content: JSON.stringify(results) });
          }
          if (resp.final_review) { finalReview = resp.final_review; break; }
          if (!resp.tool_calls || resp.tool_calls.length === 0) break;
        }
        if (capStopped) break;
        const afterSnap = snapshotWorkspaceState(item.workspace_dir, sandboxTmpDir);
        const readonlyOk = beforeSnap.tree_sha256 === afterSnap.tree_sha256 && beforeSnap.git_status_porcelain === afterSnap.git_status_porcelain && beforeSnap.git_head_sha === afterSnap.git_head_sha;
        const zdrOk = item.slot !== "neon-4" || (route.provider === "openrouter" && route.zdr === true && route.provider_order?.[0] === "google-vertex/global" && route.max_tokens === GEMINI_REASONING_MAX_OUTPUT_TOKENS && route.timeout_ms >= NEON_MIN_TIMEOUT_MS);
        const severeDefects = item.unit.defects.filter((d) => d.severity === "severe"), validBlockers = (finalReview?.blockers ?? []).filter((b) => b.rubric_valid), match = matchFindingsToDefects(validBlockers, severeDefects);
        const record: CellExecutionRecord = {
          cell_key: cellKey, model_slot: item.slot, arm_id: item.arm, unit_id: item.unit.unit_id, pinned_model_id: route.pinned_model_id, served_model_id: servedModelId, served_model_drift: drift,
          rendered_prompt_sha256: sha256Hex(promptText), prompt_bytes: Buffer.byteLength(promptText, "utf8"), tool_policy_id: toolPolicy.policy_id, tool_policy_sha256: toolPolicy.tool_policy_sha256,
          tools_exposed: [...READONLY_TOOL_NAMES], skills_exposed: skills, declared_verdict: timedOut || usageMissing ? "abstain" : (finalReview?.declared_verdict ?? "abstain"),
          abstention_reason: timedOut ? "timeout" : usageMissing ? "infra_error" : (finalReview?.abstention_reason ?? (finalReview ? null : "incomplete")),
          timed_out: timedOut, skill_activated: finalReview?.skill_activated ?? (skills.length > 0 && Boolean(finalReview)), severe_total: severeDefects.length, severe_caught: match.bipartite_pairs,
          severe_missed: severeDefects.length - match.bipartite_pairs, false_blockers: validBlockers.length - match.matched_finding_indices.size, cost_micros: cellCostMicros, turns_executed: turns,
          tool_calls_executed: toolCallsExecuted, policy_violations: policyViolations, tool_audit: toolAudit, g4_readonly_ok: readonlyOk, g4_zdr_ok: zdrOk,
          before_tree_sha256: beforeSnap.tree_sha256, after_tree_sha256: afterSnap.tree_sha256, completed: !timedOut && !drift && !usageMissing && readonlyOk && Boolean(finalReview),
        };
        writeJsonAtomic(join(outDir, "cells", cellKey.replace(/[^a-zA-Z0-9._-]/g, "_") + ".json"), record, opts.writeFileFn);
        if (!readonlyOk) throw new RunnerPolicyError("E_G4_WORKSPACE_MUTATION", "workspace mutated during cell " + cellKey);
        state.cells[cellKey] = record; writeJsonAtomic(statePath, state, opts.writeFileFn);
      }
    }
    if (activeLease) { await authority.closeLease(activeLease.lease_id, "closed"); activeLease = null; }
    const finalStatus = await authority.getProgramBudgetStatus(opts.programId), cells = Object.values(state.cells);
    const stage0Receipt = cfg.wave_id === STAGE0_V2_WAVE_ID ? evaluateStage0V2Gate({ cohort: opts.cohort, cells, approved_scope_hash: cfg.approved_scope_hash, head_timestamp_utc: cfg.head_timestamp_utc, cap_stops: capStops, budget_status: finalStatus }) : null;
    if (stage0Receipt) writeJsonAtomic(join(outDir, "stage0-v2-receipt.json"), stage0Receipt, opts.writeFileFn);
    return { ok: !capStopped && (stage0Receipt ? stage0Receipt.verdict === "STAGE0_V2_PASS" : cells.every((c) => c.completed)), wave_id: cfg.wave_id, approved_scope_hash: cfg.approved_scope_hash, head_timestamp_utc: cfg.head_timestamp_utc, authority_id: authority.authority_id, lease_id: openedLeaseId, cap_stopped: capStopped, cap_stop_detail: capStopDetail, budget_status: finalStatus, cells, stage0_receipt: stage0Receipt };
  } finally {
    try { if (activeLease) await authority.closeLease(activeLease.lease_id, "crashed"); } finally { localLedger?.close(); }
  }
}

export async function runLiveRunnerCli(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
  const vals: Record<string, string> = {}; let resume = false, executeLive = false;
  const valFlags = new Set(["--cohort", "--schedule", "--out", "--ledger", "--coordinator-url", "--coordinator-token", "--authority-id", "--program-id", "--wave", "--ceiling-usd", "--stage0-receipt", "--vms"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--resume") resume = true; else if (a === "--execute-live") executeLive = true;
    else if (valFlags.has(a) && i + 1 < argv.length && !Object.hasOwn(vals, a)) vals[a] = argv[++i]!;
    else return { exitCode: 2, payload: { ok: false, error: "E_USAGE: invalid or duplicate flag: " + a } };
  }
  if (!vals["--cohort"] || !vals["--schedule"] || !vals["--out"]) return { exitCode: 2, payload: { ok: false, error: "E_USAGE: --cohort, --schedule, and --out are required" } };
  if (vals["--vms"] !== undefined && !/^\d+$/.test(vals["--vms"]!)) return { exitCode: 2, payload: { ok: false, error: "E_USAGE: invalid --vms" } };
  if (vals["--ceiling-usd"] !== undefined && !/^\d+(?:\.\d+)?$/.test(vals["--ceiling-usd"]!)) return { exitCode: 2, payload: { ok: false, error: "E_USAGE: invalid --ceiling-usd" } };
  const vms = vals["--vms"] !== undefined ? Number(vals["--vms"]) : 0;
  const ceilingMicros = vals["--ceiling-usd"] !== undefined ? Math.round(Number(vals["--ceiling-usd"]) * 1_000_000) : undefined;
  try {
    const cohort = JSON.parse(readRegularFdCapped(resolve(vals["--cohort"]!), 4 * 1024 * 1024).bytes.toString("utf8")) as CompilerCohortManifest;
    const schedule = JSON.parse(readRegularFdCapped(resolve(vals["--schedule"]!), 4 * 1024 * 1024).bytes.toString("utf8")) as ScheduledUnitInput[];
    const coordinator = vals["--coordinator-url"] ? { baseUrl: vals["--coordinator-url"]!, authToken: vals["--coordinator-token"] ?? "", expectedAuthorityId: vals["--authority-id"] ?? "" } : undefined;
    const runOpts: RunCompilerLiveOptions = { programId: vals["--program-id"] ?? "compiler-3x5-stage0-v2", wave: (vals["--wave"] ?? STAGE0_V2_WAVE_ID) as CompilerWaveId, cohort, schedule, outDir: vals["--out"]!, ledgerPath: vals["--ledger"], coordinator, ceilingMicros, ubicloudVms: vms, stage0ReceiptPath: vals["--stage0-receipt"], resume, env };
    if (!executeLive) {
      const checked = validateLiveRunConfig({ ...runOpts, transport: async () => { throw new Error("dry-check"); } });
      return { exitCode: 0, payload: { ok: true, mode: "preflight-validate", wave_id: checked.wave_id, approved_scope_hash: checked.approved_scope_hash, head_timestamp_utc: checked.head_timestamp_utc, ceiling_micros: checked.ceiling_micros, rubric_sha256: FROZEN_RUBRIC_SHA256, safety_invariants: REQUIRED_SAFETY_INVARIANTS } };
    }
    const result = await runCompilerMatrixLive(runOpts);
    return { exitCode: result.ok ? 0 : 1, payload: result as unknown as Record<string, unknown> };
  } catch (err) {
    const code = err instanceof RunnerPolicyError || err instanceof ToolPolicyError || err instanceof LedgerError ? err.code : "E_RUNNER_FAILED";
    return { exitCode: 1, payload: { ok: false, code, error: (err as Error).message } };
  }
}

if (import.meta.main) { runLiveRunnerCli(process.argv.slice(2)).then((res) => { process.stdout.write(JSON.stringify(res.payload, null, 2) + "\n"); process.exit(res.exitCode); }); }
