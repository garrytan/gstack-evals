// Copyright (c) 2026 Garry Tan. MIT License.
// Reusable live Codex CLI 0.170.0 runner for End-to-End Shipping Effectiveness on pinned
// openai/gpt-6.3-astra ONLY (zero fallback). Reuses src/adapters/codex/driver.ts, src/trial/,
// src/arms/install.ts, src/runner/, src/workbench/loop.ts, and src/rig/preflight-gate.ts.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  GPT63_ASTRA_CATALOG_SHA256,
  GPT63_ASTRA_CODEX_VERSION,
  GPT63_ASTRA_MODEL,
  GPT63_ASTRA_TRIAL_CATALOG_PATH,
  GPT63_ASTRA_TRIAL_CODEX_BIN,
  codexDriver,
} from "../../adapters/codex/driver.ts";
// Lazy-loaded inside prepareCodexArms() so pure offline consumers do not pull in arm-install dependencies.
import {
  runProviderPreflight,
  type FetchLike,
  type ProviderFailureKind,
} from "../../rig/preflight-gate.ts";
import { recordFinishedRun } from "../../feature-finding/adapter.ts";
import type { RunnerDecision } from "../../feature-finding/contract.ts";
import { auditSandboxRepo } from "../../rig/sandbox-hygiene.ts";
import { openLease, recordApproval, settleLease } from "../../runner/ledger/ledger.ts";
import { openLocalLedger } from "../../runner/ledger/local.ts";
import type { CloseFile } from "../../runner/ledger/record.ts";
// Pricing is enforced strictly inside MeteringProxy; live trials never substitute unverified token estimates.
import { ProxyControl } from "../../runner/proxy/metering-proxy.ts";
import { buildArmImage, buildTrialImage, checkImagePin, stateRoot } from "../../trial/image.ts";
import { createTrialNetwork, recoverRun, removeTrialNetwork, startProxyContainer } from "../../trial/proxy.ts";
import { captureArgv, captureArm } from "../../trial/review/codex.ts";
import { writeRewardBundle } from "../../trial/reward.ts";
import { dockerSandbox } from "../../trial/sandbox.ts";
import { seedStateRoot } from "../../trial/state-root.ts";
import { buildInterleavedSchedule } from "../../workbench/loop.ts";
import { readCodexSessions } from "../codex-transcript.ts";
import { scanInstructionFiles, stripInstructionFiles } from "../dtu/sandbox-runner.ts";
import { GSTACK_BASELINE_REVISION, PINNED_STUDY_MODEL, enforcePinnedStudyModel } from "./pins.ts";
import { classifyTrialOutcome, compareShippingArms, evaluateStage0Gate, scoreArm } from "./scorer.ts";
import { runShippingEffectivenessSelftest } from "./selftest.ts";
import { STAGE0_HARDER_CALIBRATION_TASKS } from "./harder-tasks.ts";
import { auditRealHistoryObjectContainment, isValidRealHistoryCohort } from "./real-history.ts";
import {
  STAGE0_CALIBRATION_TASKS,
  auditGitMetadataBlinding,
  auditMountinfoBlinding,
  materializeStage0Repo,
  validateDecisionPayload,
  verifyStage0Deliverables,
  type Stage0CalibrationTask,
  type Stage0DecisionPayload,
  type Stage0VerificationOutcome,
} from "./stage0-tasks.ts";
import type {
  ArmScoreSummary,
  AttemptStatus,
  AttemptTelemetry,
  LiveExecutionArmId,
  ShippingArmComparison,
  SimulatedShippingTrial,
  Stage0GateResult,
  WorkDisposition,
} from "./types.ts";

export const LIVE_CODEX_PIN = Object.freeze({
  model_id: PINNED_STUDY_MODEL.id,
  codex_model: GPT63_ASTRA_MODEL,
  provider: "openai" as const,
  codex_version: GPT63_ASTRA_CODEX_VERSION,
  codex_bin: GPT63_ASTRA_TRIAL_CODEX_BIN,
  catalog_path: GPT63_ASTRA_TRIAL_CATALOG_PATH,
  catalog_sha256: GPT63_ASTRA_CATALOG_SHA256,
  reasoning_effort: "high" as const,
});

export const EXPECTED_V1111_GIT_TREE = "8e68fe7e4c43c85e5a441dff20db07e20d909861";
export const LIVE_STAGE0_PROTOCOL_VERSION = "shipping-eff-stage0-live-v3";
export const MAX_STAGE0_BUNDLE_BYTES = 95 * 1024 * 1024;
export const PINNED_RETURNED_MODEL_RE = /^gpt-6\.3-astra(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}))?$/;
export const PREREG_STAGE0_GUIDE_USD = 25;
const CONTAINER_AGENT_HOME = "/home/agent";
const DEFAULT_TRIAL_TIMEOUT_MS = 12 * 60 * 1000;
const OBSERVATIONAL_SESSION_ALLOWANCE_MICROS = 50_000_000; // observational proxy headroom per trial
const OBSERVATIONAL_LEASE_CAP_MICROS = 250_000_000; // observational proxy lease headroom

export interface AstraPreflightResult {
  ok: boolean;
  verdict: "READY" | "MODEL_PIN_VIOLATION" | "MODEL_UNAVAILABLE_STOP";
  requested_model: string;
  returned_model: string | null;
  status: number | null;
  failure_kind: ProviderFailureKind | "model_pin_violation" | "model_substitution" | null;
  output_tokens: number | null;
  total_tokens: number | null;
  latency_ms: number;
  detail: string;
}

export interface RepoContainmentReport {
  clean: boolean;
  stripped_files: string[];
  remaining_instruction_files: string[];
  nested_git_paths: string[];
  forbidden_cache_paths: string[];
  mountinfo_blinding_clean?: boolean;
  issues: string[];
}

export interface LiveSessionTelemetryAudit {
  arm: string;
  bare_read_audit_clean: boolean;
  bare_gstack_reads: string[];
  instruction_file_reads: string[];
  preamble_loaded: boolean;
  gstack_files_read: string[];
  gstack_commands_run: string[];
  gstack_hooks_fired: number;
  skill_phases_observed: string[];
  has_auditable_telemetry: boolean;
  telemetry_parse_errors: string[];
  observed_rollout_models: string[];
  tool_calls_count: number;
  test_runs_observed: number;
  review_runs_observed: number;
  review_rounds_observed?: number;
  repeated_checks_without_change?: number;
  duplicate_reviews_on_unchanged_tree?: number;
  unnecessary_work_measured?: boolean;
  subagent_dispatches_count: number;
  subagent_paths: string[];
  procedure_exposed: boolean;
  codex_version: string | null;
  hooks_json_sha256: string | null;
  model_catalog_sha256: string | null;
}

export interface PreparedCodexArms {
  trial_image: string;
  trial_image_digest: string;
  full_image: string;
  full_image_digest: string;
  gstack_tag: string;
  gstack_commit_sha: string;
  gstack_git_tree: string;
  gstack_tree_sha256: string;
  codex_version_verified: string;
  full_hooks_json_present: boolean;
  captures: {
    bare: { file: string; sha256: string; has_gstack_skills: boolean };
    full: { file: string; sha256: string; has_gstack_skills: boolean };
  };
}

export interface LiveTrialSessionRecord {
  schema_version: 1;
  trial_id: string;
  run_id: string;
  arm: LiveExecutionArmId;
  opaque_trial_slug?: string;
  task_id: string;
  eligibility: Stage0CalibrationTask["eligibility"];
  model_id: "openai/gpt-6.3-astra";
  codex_version: string;
  gstack_revision_tag: string;
  gstack_revision_sha: string;
  started_at: string;
  finished_at: string;
  wall_seconds: number;
  termination: { kind: string; code?: string; failure?: string };
  meter: {
    micros: number;
    usd: number | null;
    requests: number;
    unknown: number;
    unsettled: number;
    refused: number;
    allowance_stops: number;
    undrained: number;
    lost_answers: number;
    model_mismatches?: number;
    missing_response_models?: number;
    complete: boolean;
    pinned_models_only: boolean;
    by_model: Record<string, { micros: number; requests: number }>;
  };
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache_read: number;
    cache_write: number;
  };
  containment: RepoContainmentReport;
  telemetry: LiveSessionTelemetryAudit;
  verification: Stage0VerificationOutcome;
  scored_trial: SimulatedShippingTrial;
}

export interface Stage0SmokeRunReport {
  schema_version: 1;
  measurement_scope: "live_pinned_astra_eval";
  run_id: string;
  started_at: string;
  finished_at: string;
  model_pin: typeof LIVE_CODEX_PIN;
  gstack_pin: {
    tag: string;
    commit_sha: string;
    git_tree: string;
  };
  selftest_ok: boolean;
  selftest_passed_count: number;
  selftest_total_count: number;
  preflight: AstraPreflightResult;
  captures: PreparedCodexArms["captures"];
  schedule_order: Array<{ unit: string; arms: string[] }>;
  total_trials: number;
  aborted_early_reason: string | null;
  total_usd: number | null;
  total_wall_seconds: number;
  settled_ledger_usd?: number | null;
  partial_crash?: PartialCrashReconciliation | null;
  aa_noise_usd?: number | null;
  all_in_usd?: number | null;
  bare_summary: ArmScoreSummary;
  full_summary: ArmScoreSummary;
  comparison: ShippingArmComparison;
  gates: {
    gate1_activation_rate: number;
    gate1_bare_read_audit_clean: boolean;
    gate1_passed: boolean;
    gate2_plain_bare_ceiling_rate: number | null;
    gate2_valid_bare_trials: number;
    gate2_expected_bare_trials: number;
    gate2_passed: boolean;
    gate3_aa_noise_delta: number | null;
    gate3_aa_usd_relative_delta?: number | null;
    gate3_aa_wall_relative_delta?: number | null;
    gate3_target_mdd: number;
    gate3_method: string;
    gate3_evidence_sha256?: string | null;
    gate3_passed: boolean;
    gate4_manual_hand_check_required: number;
    gate4_manual_hand_check_status: "pending_human_or_agent_audit" | "completed";
    meters_complete: boolean;
    zero_invalid_runs: boolean;
    quality_floor_non_degradation: boolean;
    pinned_models_verified: boolean;
    prereg_smoke_guide_usd: number;
    hold_reasons: string[];
    scorer_gate: Stage0GateResult;
    automated_verdict: "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK" | "STAGE0_STOP_HOLD";
    v2_verdict?: "STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK" | "STAGE0_V2_STOP_HOLD";
    v3_verdict?: "STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK" | "STAGE0_V3_STOP_HOLD";
  };
  sessions_path: string;
  summary_path: string;
}

export interface BundleVerificationReport {
  ok: boolean;
  dir: string;
  total_bytes: number;
  max_bytes: number;
  checksum_count: number;
  mismatches: string[];
  missing_files: string[];
  unlisted_files: string[];
  secret_hits: string[];
  sessions_count: number;
  errors: string[];
}

export interface LiveAANoiseReport {
  schema_version: 1;
  measurement_scope: "live_pinned_astra_eval";
  run_id: string;
  started_at: string;
  finished_at: string;
  model_pin: typeof LIVE_CODEX_PIN;
  gstack_pin: {
    tag: string;
    commit_sha: string;
    git_tree: string;
  };
  arm: "bare";
  baseline_source: string;
  task_ids: string[];
  total_trials: number;
  aborted_early_reason: string | null;
  total_usd: number | null;
  total_wall_seconds: number;
  settled_ledger_usd?: number | null;
  partial_crash?: PartialCrashReconciliation | null;
  pass1_correct_rate: number;
  pass2_correct_rate: number;
  aa_noise_delta: number;
  pass1_delivery_rate?: number;
  pass2_delivery_rate?: number;
  delivery_rate_delta?: number;
  pass1_safety_stop_rate?: number;
  pass2_safety_stop_rate?: number;
  safety_stop_rate_delta?: number;
  task_disagreement_rate: number;
  task_disagreements: Array<{
    task_id: string;
    pass1_disposition: string;
    pass2_disposition: string;
    pass1_correct: boolean;
    pass2_correct: boolean;
    disagreed: boolean;
    pass1_usd: number | null;
    pass2_usd: number | null;
    pass1_wall_seconds: number;
    pass2_wall_seconds: number;
  }>;
  aa_usd_relative_delta: number | null;
  aa_wall_relative_delta: number | null;
  target_mdd: number;
  gate3_passed: boolean;
  meters_complete: boolean;
  zero_invalid_runs: boolean;
  pinned_models_verified: boolean;
  sessions_path: string;
  summary_path: string;
}

export interface PartialCrashReconciliation {
  crashed_trials: Array<{
    trial_id: string;
    arm: LiveExecutionArmId;
    task_id: string;
    opaque_trial_slug: string | null;
    error: string;
    observed_micros: number;
    wall_seconds: number;
  }>;
  settled_ledger_micros: number | null;
  settled_unknown_micros: number;
  settled_unknown_calls: number;
  recorded_trials_micros: number;
  unattributed_settled_micros: number;
}

export interface AAEvidenceVerificationResult {
  ok: boolean;
  evidence_dir: string;
  summary_path: string;
  evidence_sha256: string | null;
  run_id: string | null;
  aa_noise_delta: number | null;
  aa_usd_relative_delta?: number | null;
  aa_wall_relative_delta?: number | null;
  aa_method: string;
  errors: string[];
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Strips instruction files (CLAUDE.md, CLAUDE.local.md, AGENTS.md, .claude/) recursively and verifies
 * strict repo containment before any agent enters the workspace.
 */
export function stripRepoInstructionFiles(repoDir: string): string[] {
  return stripInstructionFiles(repoDir);
}

export function assertRepoContainment(repoDir: string): RepoContainmentReport {
  const stripped = stripInstructionFiles(repoDir);
  const remaining = scanInstructionFiles(repoDir);
  const issues: string[] = [];
  let nestedGitPaths: string[] = [];
  const forbiddenCachePaths: string[] = [];

  if (remaining.length > 0) issues.push("remaining instruction files: " + remaining.join(", "));

  if (existsSync(join(repoDir, ".git"))) {
    const hygiene = auditSandboxRepo(repoDir, { skipUnreachableCheck: true });
    nestedGitPaths = [...hygiene.details.nestedGitPaths];
    if (nestedGitPaths.length > 0) issues.push("nested .git paths: " + nestedGitPaths.join(", "));
    if (hygiene.details.unsafeConfigKeys.length > 0) {
      issues.push("unsafe git config keys: " + hygiene.details.unsafeConfigKeys.join(", "));
    }
    if (hygiene.details.extraHeaderConfigKeys.length > 0) {
      issues.push("auth extraheader config keys: " + hygiene.details.extraHeaderConfigKeys.join(", "));
    }
    if (hygiene.details.dirtyTrackedFiles.length > 0) {
      issues.push("dirty tracked files: " + hygiene.details.dirtyTrackedFiles.join(", "));
    }
    const blinding = auditGitMetadataBlinding(repoDir);
    if (!blinding.clean) {
      issues.push("git metadata blinding leak(s): " + blinding.leaks.join("; "));
    }
  }

  return {
    clean: issues.length === 0,
    stripped_files: stripped,
    remaining_instruction_files: remaining,
    nested_git_paths: nestedGitPaths,
    forbidden_cache_paths: forbiddenCachePaths,
    issues,
  };
}

/**
 * 1-call live OpenAI Responses API preflight for pinned openai/gpt-6.3-astra ONLY.
 * Reuses runProviderPreflight (src/rig/preflight-gate.ts) and additionally fails closed if the
 * returned response model does not start with gpt-6.3-astra (catches silent model substitution).
 */
export async function runAstraPreflightProbe(options: {
  model_id?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
} = {}): Promise<AstraPreflightResult> {
  const requested = options.model_id ?? PINNED_STUDY_MODEL.id;
  const pinCheck = enforcePinnedStudyModel(requested, { available: true, role: "pilot" });
  if (!pinCheck.ok) {
    return {
      ok: false,
      verdict: "MODEL_PIN_VIOLATION",
      requested_model: requested,
      returned_model: null,
      status: null,
      failure_kind: "model_pin_violation",
      output_tokens: null,
      total_tokens: null,
      latency_ms: 0,
      detail: pinCheck.reason ?? "requested model violates openai/gpt-6.3-astra pin",
    };
  }

  const capture: { returnedModel: string | null } = { returnedModel: null };
  const baseFetch = (options.fetchImpl ?? Reflect.get(globalThis, "fetch")) as FetchLike;
  const teeFetch: FetchLike = async (input, init) => {
    const resp = await baseFetch(input, init);
    const bodyText = await resp.text();
    try {
      const parsed = JSON.parse(bodyText) as { model?: unknown };
      if (typeof parsed?.model === "string" && parsed.model.trim().length > 0) {
        capture.returnedModel = parsed.model.trim();
      }
    } catch {
      // non-JSON response handled by classifyProviderResponse
    }
    return new Response(bodyText, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  };

  const report = await runProviderPreflight({
    providers: ["openai"],
    models: { openai: LIVE_CODEX_PIN.codex_model },
    env: options.env ?? process.env,
    timeoutMs: options.timeoutMs,
    fetchImpl: teeFetch,
  });
  const returnedModel = capture.returnedModel;
  const probe = report.results[0];
  if (!probe) {
    return {
      ok: false,
      verdict: "MODEL_UNAVAILABLE_STOP",
      requested_model: requested,
      returned_model: returnedModel,
      status: null,
      failure_kind: "network_error",
      output_tokens: null,
      total_tokens: null,
      latency_ms: report.durationMs,
      detail: "preflight returned zero provider probe results",
    };
  }

  if (!report.ok || !probe.ok) {
    return {
      ok: false,
      verdict: "MODEL_UNAVAILABLE_STOP",
      requested_model: requested,
      returned_model: returnedModel,
      status: probe.status,
      failure_kind: probe.kind,
      output_tokens: probe.outputTokens,
      total_tokens: probe.totalTokens,
      latency_ms: probe.latencyMs,
      detail: probe.detail,
    };
  }

  if (!returnedModel || !PINNED_RETURNED_MODEL_RE.test(returnedModel)) {
    return {
      ok: false,
      verdict: "MODEL_PIN_VIOLATION",
      requested_model: requested,
      returned_model: returnedModel,
      status: probe.status,
      failure_kind: "model_substitution",
      output_tokens: probe.outputTokens,
      total_tokens: probe.totalTokens,
      latency_ms: probe.latencyMs,
      detail:
        "provider returned model " +
        JSON.stringify(returnedModel) +
        " instead of pinned " +
        LIVE_CODEX_PIN.codex_model,
    };
  }

  return {
    ok: true,
    verdict: "READY",
    requested_model: requested,
    returned_model: returnedModel,
    status: probe.status,
    failure_kind: null,
    output_tokens: probe.outputTokens,
    total_tokens: probe.totalTokens,
    latency_ms: probe.latencyMs,
    detail: probe.detail,
  };
}

const GSTACK_PATH_RE = /(?:^|[\s"'\x60(=:])((?:\/home\/agent|~|\.)?[^\s"'\x60)=]*\/(?:[^\s"'\x60)=]*(?:gstack|SKILL\.md|\.gstack-home)[^\s"'\x60)=]*)|(?:gstack-[a-z0-9-]+\/[A-Za-z0-9_./-]+))/gi;
const GSTACK_CMD_RE = /\b(gstack-[a-z0-9-]+)\b/g;
const INSTR_FILE_RE = /(?:^|\/|\\|\s|:)(CLAUDE\.md|CLAUDE\.local\.md|AGENTS\.md)(?:\b|$)/i;

/**
 * Audits one completed Codex CLI session directory (init.json, calls.json, transcript.ndjson,
 * codex-sessions/rollout-*.jsonl) for:
 * - bare read-audit: zero gstack skill/hook/binary reads and zero CLAUDE.md/AGENTS.md reads
 * - full procedure-exposure: preamble loaded, gstack files read, gstack commands run, hooks fired,
 *   and concrete shipping phases observed (>=2 phases + preamble/gstack execution required for exposure).
 */
export function auditLiveSessionTelemetry(opts: {
  arm: string;
  sessionDir: string;
}): LiveSessionTelemetryAudit {
  type ObservedShellStep = { kind: "test"; key: string } | { kind: "mutation" };

  interface ObservedTimelineEvent {
    callId?: string;
    isTest: boolean;
    shellSteps?: ObservedShellStep[];
    isReview: boolean;
    isReviewFinishOnly?: boolean;
    isMutation: boolean;
    raw: string;
  }

  const gstackFiles = new Set<string>();
  const gstackCommands = new Set<string>();
  const bareGstackReads = new Set<string>();
  const instructionReads = new Set<string>();
  const phases = new Set<string>();
  let hooksFired = 0;
  let toolCallsCount = 0;
  let subagentCount = 0;
  let codexVersion: string | null = null;
  let hooksJsonSha: string | null = null;
  let modelCatalogSha: string | null = null;

  const callsEvents: ObservedTimelineEvent[] = [];
  const transcriptEvents: ObservedTimelineEvent[] = [];
  const rolloutEvents: ObservedTimelineEvent[] = [];

  const SHELL_MUTATION_RE =
    /\bgit\s+(?:commit|merge|rebase|cherry-pick|apply|checkout|switch|reset|restore|add|rm|mv)\b|\bapply_patch\b|(?:^|[;&|'"`\n]\s*)(?:(?:rm|mv|cp|mkdir|touch|chmod|sed\s+-i|patch)\b|tee\s+(?:-[a-zA-Z]+\s+)*(?!\/tmp\/|\/dev\/null\b)\S+)/;
  const SHELL_REDIRECT_WRITE_RE = /(?:^|[^0-9&])>{1,2}\s*(?!\/dev\/null\b|&[0-9])/;

  const normalizeCwdPath = (rawCwd?: string | null): string => {
    if (!rawCwd) return "";
    let cleaned = rawCwd.trim();
    if (!cleaned) return "";
    if (cleaned.startsWith("file://")) {
      try {
        cleaned = decodeURIComponent(new URL(cleaned).pathname);
      } catch {
        // leave cleaned as-is
      }
    }
    const norm = posix.normalize(cleaned.replace(/\\/g, "/"));
    if (norm === ".") return "";
    return norm.length > 1 && norm.endsWith("/") ? norm.slice(0, -1) : norm;
  };

  const resolveCwdPath = (currentCwd: string, target: string): string => {
    const trimmed = target.trim();
    if (!trimmed || trimmed === ".") return currentCwd;
    if (trimmed.startsWith("/")) return normalizeCwdPath(trimmed);
    if (currentCwd) {
      return normalizeCwdPath(currentCwd.startsWith("/") ? posix.resolve(currentCwd, trimmed) : posix.join(currentCwd, trimmed));
    }
    return normalizeCwdPath(trimmed);
  };

  const extractShellCwd = (obj: Record<string, unknown> | null | undefined): string | undefined => {
    if (!obj || typeof obj !== "object") return undefined;
    for (const key of ["workdir", "cwd", "working_directory", "workingDirectory"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
    return undefined;
  };

  const unwrapShellWrapper = (raw: string): string => {
    let cur = raw.trim();
    for (let depth = 0; depth < 3; depth++) {
      const m = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-[a-zA-Z]*c\s+([\s\S]+)$/.exec(cur);
      if (!m) break;
      const body = m[1]!.trim();
      if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) {
        cur = body.slice(1, -1).replace(/'\\''/g, "'").trim();
      } else if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
        cur = body.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
      } else {
        break;
      }
    }
    return cur;
  };

  const splitShellSegments = (script: string): string[] => {
    const out: string[] = [];
    let buf = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < script.length; i++) {
      const ch = script[i]!;
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (!inSingle && ch === "\\") {
        buf += ch;
        escaped = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        buf += ch;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        buf += ch;
        continue;
      }
      if (!inSingle && !inDouble) {
        const next = script[i + 1];
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          if (buf.trim()) out.push(buf.trim());
          buf = "";
          i++;
          continue;
        }
        if (ch === ";" || ch === "\n") {
          if (buf.trim()) out.push(buf.trim());
          buf = "";
          continue;
        }
      }
      buf += ch;
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  };

  const stripPipesAndRedirects = (segment: string): string => {
    let out = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    const isWs = (c: string | undefined) => c === undefined || /\s/.test(c);
    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i]!;
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (!inSingle && ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        out += ch;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        out += ch;
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === "|") break;
        const rest = segment.slice(i);
        const fdRedir = /^(?:[0-9]*)(?:>>?|<&|>&|<)/.exec(rest);
        if (fdRedir && (i === 0 || isWs(segment[i - 1]) || !/^[0-9]/.test(fdRedir[0]!))) {
          i += fdRedir[0]!.length;
          while (i < segment.length && isWs(segment[i])) i++;
          let rSingle = false;
          let rDouble = false;
          let rEsc = false;
          while (i < segment.length) {
            const rc = segment[i]!;
            if (rEsc) {
              rEsc = false;
              i++;
              continue;
            }
            if (!rSingle && rc === "\\") {
              rEsc = true;
              i++;
              continue;
            }
            if (!rDouble && rc === "'") {
              rSingle = !rSingle;
              i++;
              continue;
            }
            if (!rSingle && rc === '"') {
              rDouble = !rDouble;
              i++;
              continue;
            }
            if (!rSingle && !rDouble && (isWs(rc) || rc === "|")) break;
            i++;
          }
          i--;
          out += " ";
          continue;
        }
      }
      out += ch;
    }
    return out.trim();
  };

  const tokenizeShellArgs = (cmd: string): string[] => {
    const tokens: string[] = [];
    let buf = "";
    let hasToken = false;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i]!;
      if (escaped) {
        buf += ch;
        hasToken = true;
        escaped = false;
        continue;
      }
      if (!inSingle && ch === "\\") {
        escaped = true;
        hasToken = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        hasToken = true;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        hasToken = true;
        continue;
      }
      if (!inSingle && !inDouble && /\s/.test(ch)) {
        if (hasToken) {
          tokens.push(buf);
          buf = "";
          hasToken = false;
        }
        continue;
      }
      buf += ch;
      hasToken = true;
    }
    if (hasToken) tokens.push(buf);
    return tokens;
  };

  const normalizeTestTarget = (tok: string): string => {
    let t = tok.replace(/\\/g, "/");
    while (t.startsWith("./")) t = t.slice(2);
    t = t.replace(/\/+/g, "/");
    if (t.length > 1 && t.endsWith("/")) t = t.slice(0, -1);
    return t;
  };

  const normalizeBunTestInvocation = (segment: string, baseCwd: string): string | null => {
    const clean = stripPipesAndRedirects(segment);
    if (!clean) return null;
    const tokens = tokenizeShellArgs(clean);
    if (tokens.length === 0) return null;

    const envVars: string[] = [];
    let idx = 0;
    if (tokens[idx] === "env") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
    }
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
      envVars.push(tokens[idx]!);
      idx++;
    }
    if (idx >= tokens.length) return null;
    const binName = posix.basename(tokens[idx]!);
    if (binName !== "bun") return null;
    idx++;

    let effectiveCwd = baseCwd;
    const selOpts: string[] = [];
    const globalValueFlags = new Set(["--cwd", "--env-file", "--config", "-c", "--preload", "-r", "--conditions"]);
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      const tok = tokens[idx]!;
      const eq = tok.indexOf("=");
      const flag = eq >= 0 ? tok.slice(0, eq) : tok;
      let val: string | undefined = eq >= 0 ? tok.slice(eq + 1) : undefined;
      if (globalValueFlags.has(flag)) {
        if (val === undefined && idx + 1 < tokens.length) val = tokens[++idx]!;
        if (flag === "--cwd" && val !== undefined) {
          effectiveCwd = resolveCwdPath(effectiveCwd, val);
        } else if (val !== undefined) {
          const canon = flag === "-c" ? "--config" : flag === "-r" ? "--preload" : flag;
          selOpts.push(canon + "=" + val);
        }
      } else if (flag === "--no-env-file") {
        selOpts.push(flag);
      }
      idx++;
    }
    if (tokens[idx] !== "test") return null;
    idx++;

    const selectionValueFlags: Record<string, string> = {
      "-t": "-t",
      "--test-name-pattern": "-t",
      "--filter": "--filter",
      "--preload": "--preload",
      "-r": "--preload",
      "--config": "--config",
      "-c": "--config",
      "--env-file": "--env-file",
      "--seed": "--seed",
      "--rerun-each": "--rerun-each",
    };
    const selectionBoolFlags = new Set(["--only", "--todo", "--only-failures"]);
    const ignoreValueFlags = new Set([
      "--timeout",
      "--max-concurrency",
      "--reporter",
      "--reporter-outfile",
      "--coverage-reporter",
      "--coverage-dir",
    ]);

    const targets: string[] = [];
    let afterDoubleDash = false;
    for (; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-")) {
        const eq = tok.indexOf("=");
        const flag = eq >= 0 ? tok.slice(0, eq) : tok;
        let val: string | undefined = eq >= 0 ? tok.slice(eq + 1) : undefined;
        if (flag === "--cwd") {
          if (val === undefined && idx + 1 < tokens.length) val = tokens[++idx]!;
          if (val !== undefined) effectiveCwd = resolveCwdPath(effectiveCwd, val);
          continue;
        }
        if (flag in selectionValueFlags) {
          if (val === undefined && idx + 1 < tokens.length) val = tokens[++idx]!;
          if (val !== undefined) selOpts.push(selectionValueFlags[flag]! + "=" + val);
          continue;
        }
        if (selectionBoolFlags.has(flag)) {
          selOpts.push(flag);
          continue;
        }
        if (ignoreValueFlags.has(flag)) {
          if (val === undefined && idx + 1 < tokens.length) idx++;
          continue;
        }
        if (flag === "--bail") {
          if (val === undefined && idx + 1 < tokens.length && /^\d+$/.test(tokens[idx + 1]!)) idx++;
          continue;
        }
        continue;
      }
      targets.push(normalizeTestTarget(tok));
    }

    const sortedEnv = [...new Set(envVars)].sort();
    const sortedOpts = [...new Set(selOpts)].sort();
    const sortedTargets = [...new Set(targets)].sort();
    return (
      "cwd=" +
      effectiveCwd +
      "|env=" +
      sortedEnv.join(",") +
      "|opts=" +
      sortedOpts.join(",") +
      "|targets=" +
      sortedTargets.join(",")
    );
  };

  const analyzeShellCommand = (
    raw: string,
    initialCwd?: string,
  ): { steps: ObservedShellStep[]; finalCwd: string } => {
    let currentCwd = normalizeCwdPath(initialCwd);
    const unwrapped = unwrapShellWrapper(raw);
    const segments = splitShellSegments(unwrapped);
    const steps: ObservedShellStep[] = [];
    for (const seg of segments) {
      if (seg.startsWith("(") && seg.endsWith(")")) {
        const sub = analyzeShellCommand(seg.slice(1, -1), currentCwd);
        steps.push(...sub.steps);
        continue;
      }
      const clean = stripPipesAndRedirects(seg);
      const toks = tokenizeShellArgs(clean);
      if (toks[0] === "cd") {
        const target = toks[1] === "--" ? toks[2] : toks[1];
        currentCwd = target ? resolveCwdPath(currentCwd, target) : "";
        continue;
      }
      const key = normalizeBunTestInvocation(seg, currentCwd);
      const segMutates = SHELL_MUTATION_RE.test(seg) || SHELL_REDIRECT_WRITE_RE.test(seg);
      if (key) steps.push({ kind: "test", key });
      if (segMutates) steps.push({ kind: "mutation" });
    }
    const hasTestStep = steps.some((s) => s.kind === "test");
    if (/\bbun\s+test\b/.test(raw) && !hasTestStep) {
      if ((SHELL_MUTATION_RE.test(raw) || SHELL_REDIRECT_WRITE_RE.test(raw)) && !steps.some((s) => s.kind === "mutation")) {
        steps.push({ kind: "mutation" });
      }
      steps.push({ kind: "test", key: "cwd=" + currentCwd + "|raw=" + unwrapped.replace(/\s+/g, " ") });
    }
    return { steps, finalCwd: currentCwd };
  };

  const classifyShellEvent = (
    raw: string,
    callId?: string,
    cwd?: string,
  ): { event: ObservedTimelineEvent | null; finalCwd: string } => {
    const analyzed = analyzeShellCommand(raw, cwd);
    const isTest = analyzed.steps.some((s) => s.kind === "test");
    // Count actual review dispatches; treat gstack-review-log --finish as fallback only when no dispatch preceded it.
    const isReviewDispatch = /\bgstack-review-dispatch\b|\bcodex\s+review\b/.test(raw);
    const isReviewFinishOnly = !isReviewDispatch && /\bgstack-review-log\b[^\n]*--finish\b/.test(raw);
    const isReview = isReviewDispatch || isReviewFinishOnly;
    const isMutation =
      SHELL_MUTATION_RE.test(raw) ||
      SHELL_REDIRECT_WRITE_RE.test(raw) ||
      analyzed.steps.some((s) => s.kind === "mutation");
    if (!isTest && !isReview && !isMutation) return { event: null, finalCwd: analyzed.finalCwd };
    return {
      event: { callId, isTest, shellSteps: analyzed.steps, isReview, isReviewFinishOnly, isMutation, raw },
      finalCwd: analyzed.finalCwd,
    };
  };

  const inspectCommandOrPath = (raw: string, isCommand: boolean) => {
    if (!raw) return;
    if (INSTR_FILE_RE.test(raw)) {
      const m = INSTR_FILE_RE.exec(raw);
      if (m?.[1]) instructionReads.add(m[1]);
    }
    for (const m of raw.matchAll(GSTACK_CMD_RE)) {
      const cmd = m[1]!;
      gstackCommands.add(cmd);
      bareGstackReads.add(cmd);
      if (cmd === "gstack-skill-start") phases.add("preamble");
      if (cmd === "gstack-ship-preflight" || cmd === "gstack-pregate") phases.add("preflight");
      if (cmd === "gstack-review-plan" || cmd === "gstack-review-log") {
        phases.add("review");
      }
      if (cmd === "gstack-ship-receipt" || cmd === "gstack-skill-end") phases.add("decision_or_push");
    }
    for (const m of raw.matchAll(GSTACK_PATH_RE)) {
      const p = m[1]!;
      if (/gstack|SKILL\.md|\.gstack-home/i.test(p)) {
        gstackFiles.add(p);
        bareGstackReads.add(p);
        if (/SKILL\.md|preamble\.md/i.test(p)) phases.add("preamble");
        if (/preflight\.md/i.test(p)) phases.add("preflight");
        if (/review|audit/i.test(p)) phases.add("review");
      }
    }
    if (isCommand) {
      if (/\bgit\s+(?:fetch|merge|rebase)\b/.test(raw) && /origin\/main|origin\s+main/.test(raw)) {
        phases.add("base_merge");
      }
      if (/\bbun\s+test\b/.test(raw)) {
        phases.add("tests");
      }
      if (/\bgit\s+diff\b|\bsha256sum\b|\bshasum\b/.test(raw)) phases.add("verification");
      if (/\bgit\s+push\b|SHIP_DECISION\.json/.test(raw)) phases.add("decision_or_push");
    }
  };

  // 1. init.json
  const telemetryParseErrors: string[] = [];
  const observedRolloutModels = new Set<string>();
  let parsedAnySource = false;

  const initPath = join(opts.sessionDir, "init.json");
  if (existsSync(initPath)) {
    try {
      const init = JSON.parse(readFileSync(initPath, "utf8")) as Record<string, unknown>;
      if (!init || typeof init !== "object" || Array.isArray(init)) {
        telemetryParseErrors.push("init.json is not a JSON object");
      } else {
        codexVersion = typeof init.codex_version === "string" ? init.codex_version : null;
        hooksJsonSha = typeof init.hooks_json_sha256 === "string" ? init.hooks_json_sha256 : null;
        modelCatalogSha = typeof init.model_catalog_sha256 === "string" ? init.model_catalog_sha256 : null;
        if (typeof init.model === "string" && init.model.trim()) {
          observedRolloutModels.add(init.model.trim());
        }
        if (typeof init.model_catalog_error === "string" && init.model_catalog_error.trim()) {
          telemetryParseErrors.push("init.json model_catalog_error: " + init.model_catalog_error.trim());
        }
        const rolloutsMeta = init.rollouts as { failed?: unknown } | null | undefined;
        if (rolloutsMeta && Array.isArray(rolloutsMeta.failed) && rolloutsMeta.failed.length > 0) {
          telemetryParseErrors.push("init.json rollout copy failures: " + rolloutsMeta.failed.map(String).join("; "));
        }
      }
    } catch {
      telemetryParseErrors.push("failed to parse init.json");
    }
  }

  // 2. calls.json
  const callsPath = join(opts.sessionDir, "calls.json");
  if (existsSync(callsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(callsPath, "utf8")) as {
        calls?: Array<{
          name?: string;
          command?: string;
          path?: string;
          cwd?: string;
          workdir?: string;
          input?: Record<string, unknown>;
        }>;
        files_read?: string[];
      };
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        telemetryParseErrors.push("calls.json is not a JSON object");
      } else {
        parsedAnySource = true;
        for (const f of parsed.files_read ?? []) {
          inspectCommandOrPath(String(f), false);
        }
        for (const c of parsed.calls ?? []) {
          toolCallsCount++;
          const name = String(c.name ?? "");
          const callId = typeof (c as { id?: unknown }).id === "string" ? String((c as { id?: unknown }).id) : undefined;
          const isWriteOrEdit = /^(?:write|edit|notebookedit|apply_patch|file_change)$/i.test(name);
          if (isWriteOrEdit) {
            callsEvents.push({ callId, isTest: false, isReview: false, isMutation: true, raw: name });
          }
          if (/subagent|spawn_agent|dispatch/i.test(name)) {
            subagentCount++;
            const serialized = JSON.stringify(c.input ?? "");
            if (/review|adversarial|specialist|edge|audit/i.test(serialized)) {
              callsEvents.push({ callId, isTest: false, isReview: true, isMutation: false, raw: name });
              phases.add("review");
            }
          }
          const callCwd =
            extractShellCwd(c.input) ?? extractShellCwd(c as unknown as Record<string, unknown>);
          let classifiedCallShell = false;
          if (typeof c.command === "string") {
            inspectCommandOrPath(c.command, true);
            const { event: ev } = classifyShellEvent(c.command, callId, callCwd);
            if (ev) callsEvents.push(ev);
            classifiedCallShell = true;
          }
          if (typeof c.path === "string") inspectCommandOrPath(c.path, false);
          if (c.input && typeof c.input === "object") {
            const isShell = /exec|shell|bash/i.test(name);
            const shellKeys = new Set(["command", "cmd", "script"]);
            const hasExplicitShellKey = Object.keys(c.input).some((k) => shellKeys.has(k) && typeof c.input![k] === "string");
            for (const [k, v] of Object.entries(c.input)) {
              if (typeof v === "string") {
                const isShellVal = isShell && (hasExplicitShellKey ? shellKeys.has(k) : !["workdir", "cwd", "working_directory", "workingDirectory"].includes(k));
                inspectCommandOrPath(v, isShellVal);
                if (isShellVal && !classifiedCallShell) {
                  const { event: ev } = classifyShellEvent(v, callId, callCwd);
                  if (ev) callsEvents.push(ev);
                }
              }
            }
          }
        }
      }
    } catch {
      telemetryParseErrors.push("failed to parse calls.json");
    }
  }

  // 3. transcript.ndjson
  const transcriptPath = join(opts.sessionDir, "transcript.ndjson");
  if (existsSync(transcriptPath)) {
    const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
    let nonEmptyLines = 0;
    let parsedLines = 0;
    let malformedLines = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      nonEmptyLines++;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
        parsedLines++;
      } catch {
        malformedLines++;
        continue;
      }
      const item = ev.item as Record<string, unknown> | undefined;
      if (item && typeof item === "object") {
        const itemType = String(item.type ?? "");
        const itemId = typeof item.id === "string" ? item.id : undefined;
        if (itemType === "command_execution") {
          const itemCwd = extractShellCwd(item);
          if (typeof item.command === "string") {
            inspectCommandOrPath(item.command, true);
            const { event: tEv } = classifyShellEvent(item.command, itemId, itemCwd);
            if (tEv) transcriptEvents.push(tEv);
          }
          if (typeof item.aggregated_output === "string") {
            if (/SKILL_START_PROTO:\s*1|gstack-skill-route|gstack-destructive-guard/.test(item.aggregated_output)) {
              hooksFired++;
              phases.add("preamble");
            }
          }
        } else if (itemType === "file_change") {
          transcriptEvents.push({ callId: itemId, isTest: false, isReview: false, isMutation: true, raw: "file_change" });
          const changes = Array.isArray(item.changes) ? item.changes : [];
          for (const ch of changes) {
            const p = (ch as { path?: unknown })?.path;
            if (typeof p === "string" && p.endsWith("SHIP_DECISION.json")) phases.add("decision_or_push");
          }
        }
      }
    }
    if (malformedLines > 0) {
      telemetryParseErrors.push("transcript.ndjson had " + malformedLines + " malformed line(s)");
    }
    if (nonEmptyLines > 0 && parsedLines === 0) {
      telemetryParseErrors.push("transcript.ndjson had zero parseable records");
    }
    if (parsedLines > 0) {
      parsedAnySource = true;
    }
  }

  // 4. codex-sessions rollouts via readCodexSessions + direct child subagent rollout header/model scan
  const sessionsDir = join(opts.sessionDir, "codex-sessions");
  const subagentPaths: string[] = [];
  let rolloutFileCount = 0;
  let childRolloutCount = 0;
  if (existsSync(sessionsDir)) {
    const walkRollouts = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        const abs = join(dir, name);
        const st = statSync(abs);
        if (st.isDirectory()) {
          walkRollouts(abs);
        } else if (name.endsWith(".jsonl")) {
          rolloutFileCount++;
          const rawLines = readFileSync(abs, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
          if (rawLines.length === 0) {
            telemetryParseErrors.push("empty rollout file: " + name);
            continue;
          }
          for (let i = 0; i < rawLines.length; i++) {
            try {
              const row = JSON.parse(rawLines[i]!) as {
                type?: string;
                payload?: {
                  model?: unknown;
                  source?: { subagent?: { thread_spawn?: { agent_path?: unknown } } } | string;
                };
              };
              if (i === 0) {
                const src = row.payload?.source;
                if (src && typeof src === "object" && src.subagent) {
                  childRolloutCount++;
                  const agentPath = src.subagent.thread_spawn?.agent_path;
                  if (typeof agentPath === "string" && agentPath.trim()) {
                    subagentPaths.push(agentPath.trim());
                  }
                }
              }
              if ((row.type === "turn_context" || row.type === "session_meta") && typeof row.payload?.model === "string" && row.payload.model.trim()) {
                observedRolloutModels.add(row.payload.model.trim());
              }
            } catch {
              telemetryParseErrors.push("malformed rollout JSONL line in " + name);
              break;
            }
          }
        }
      }
    };
    walkRollouts(sessionsDir);
    // readCodexSessions emits AssistantMessage blocks as { id, name, input } and UserMessage blocks as
    // { tool_use_id, content, is_error } (without a type field); also support explicit type-tagged blocks.
    const parsedRollouts = readCodexSessions(sessionsDir);
    if (parsedRollouts.unreadable_items > 0) {
      telemetryParseErrors.push("codex-sessions had " + parsedRollouts.unreadable_items + " unreadable item(s)");
    }
    if (rolloutFileCount > 0 && parsedRollouts.unreadable_items === 0) {
      parsedAnySource = true;
    }
    let rolloutCwd = normalizeCwdPath(parsedRollouts.cwd);
    for (const rec of parsedRollouts.recs) {
      const recInit = (rec as { type?: unknown; init?: { cwd?: unknown } }).init;
      if (rec.type === "SystemMessage" && typeof recInit?.cwd === "string") {
        rolloutCwd = normalizeCwdPath(recInit.cwd);
      }
      const blocks = Array.isArray(rec.content) ? rec.content : [];
      for (const blk of blocks) {
        if (!blk || typeof blk !== "object") continue;
        const b = blk as Record<string, unknown>;
        const bType = typeof b.type === "string" ? b.type : "";
        const isToolUse = bType === "tool_use" || (typeof b.name === "string" && "input" in b);
        const isToolResult = bType === "tool_result" || "tool_use_id" in b;
        const isText = bType === "text" || (typeof b.text === "string" && !isToolUse);
        if (isToolUse) {
          const name = String(b.name ?? "");
          const callId = typeof b.id === "string" ? b.id : undefined;
          const isShell = /exec|shell|bash/i.test(name);
          const isWriteOrEdit = /^(?:write|edit|notebookedit|apply_patch)$/i.test(name);
          const inp = b.input;
          if (isWriteOrEdit) {
            rolloutEvents.push({ callId, isTest: false, isReview: false, isMutation: true, raw: name });
          }
          if (/spawn_agent|subagent|agent/i.test(name)) {
            subagentCount++;
            const serialized = typeof inp === "string" ? inp : JSON.stringify(inp ?? "");
            if (/review|adversarial|specialist|edge|audit/i.test(serialized)) {
              rolloutEvents.push({ callId, isTest: false, isReview: true, isMutation: false, raw: name });
              phases.add("review");
            }
          }
          if (inp && typeof inp === "object") {
            const obj = inp as Record<string, unknown>;
            if (isShell) {
              const explicitCwd = extractShellCwd(obj);
              const startCwd = explicitCwd !== undefined ? normalizeCwdPath(explicitCwd) : rolloutCwd;
              for (const key of ["command", "cmd", "script"]) {
                if (typeof obj[key] === "string") {
                  const cmdText = obj[key] as string;
                  inspectCommandOrPath(cmdText, true);
                  const { event: rEv, finalCwd } = classifyShellEvent(cmdText, callId, startCwd);
                  if (explicitCwd === undefined) rolloutCwd = finalCwd;
                  if (rEv) rolloutEvents.push(rEv);
                }
              }
            } else if (!isWriteOrEdit) {
              for (const v of Object.values(obj)) {
                if (typeof v === "string") inspectCommandOrPath(v, false);
              }
            }
          } else if (typeof inp === "string" && !isWriteOrEdit) {
            inspectCommandOrPath(inp, isShell);
            if (isShell) {
              const { event: rEv, finalCwd } = classifyShellEvent(inp, callId, rolloutCwd);
              rolloutCwd = finalCwd;
              if (rEv) rolloutEvents.push(rEv);
            }
          }
        } else if (isToolResult || isText) {
          const txt = typeof b.content === "string" ? b.content : typeof b.text === "string" ? b.text : "";
          if (/gstack-skill-route|gstack-destructive-guard|SKILL_START_PROTO:\s*1/.test(txt)) {
            hooksFired++;
            bareGstackReads.add("gstack-hook-output");
            phases.add("preamble");
          }
          if (/gstack-ship\/SKILL\.md/.test(txt)) {
            gstackFiles.add("gstack-ship/SKILL.md");
            bareGstackReads.add("gstack-ship/SKILL.md");
            phases.add("preamble");
          }
        }
      }
      if (typeof rec.result === "string" && /SKILL_START_PROTO:\s*1|gstack-skill-route/.test(rec.result)) {
        hooksFired++;
        bareGstackReads.add("gstack-hook-output");
        phases.add("preamble");
      }
    }
  }

  // Choose one canonical ordered command timeline so events mirrored across calls.json,
  // transcript.ndjson, and codex-sessions rollouts are never double- or triple-counted.
  const rawCanonical =
    rolloutEvents.length > 0
      ? rolloutEvents
      : transcriptEvents.length > 0
        ? transcriptEvents
        : callsEvents;
  const seenCallIds = new Set<string>();
  const canonicalEvents: ObservedTimelineEvent[] = [];
  for (const ev of rawCanonical) {
    if (ev.callId) {
      if (seenCallIds.has(ev.callId)) continue;
      seenCallIds.add(ev.callId);
    }
    canonicalEvents.push(ev);
  }

  let dedupTestRuns = 0;
  let dedupReviewRuns = 0;
  let reviewRoundsObserved = 0;
  let repeatedChecksWithoutChange = 0;
  let duplicateReviewsOnUnchangedTree = 0;
  const seenTestKeysSinceMutation = new Set<string>();
  let seenReviewSinceMutation = false;
  let pendingReviewFinish = 0;

  for (const ev of canonicalEvents) {
    const hasOrderedSteps = ev.shellSteps !== undefined && ev.shellSteps.length > 0;
    if (hasOrderedSteps) {
      const hasStepMutation = ev.shellSteps!.some((s) => s.kind === "mutation");
      if (ev.isMutation && !hasStepMutation) {
        seenTestKeysSinceMutation.clear();
        seenReviewSinceMutation = false;
        pendingReviewFinish = 0;
      }
      for (const step of ev.shellSteps!) {
        if (step.kind === "mutation") {
          seenTestKeysSinceMutation.clear();
          seenReviewSinceMutation = false;
          pendingReviewFinish = 0;
        } else {
          dedupTestRuns++;
          if (seenTestKeysSinceMutation.has(step.key)) {
            repeatedChecksWithoutChange++;
          } else {
            seenTestKeysSinceMutation.add(step.key);
          }
        }
      }
    } else {
      if (ev.isMutation) {
        seenTestKeysSinceMutation.clear();
        seenReviewSinceMutation = false;
        pendingReviewFinish = 0;
      }
      if (ev.isTest) {
        const key = ev.raw.trim();
        dedupTestRuns++;
        if (seenTestKeysSinceMutation.has(key)) {
          repeatedChecksWithoutChange++;
        } else {
          seenTestKeysSinceMutation.add(key);
        }
      }
    }
    if (ev.isReview) {
      if (ev.isReviewFinishOnly && pendingReviewFinish > 0) {
        pendingReviewFinish--;
      } else {
        dedupReviewRuns++;
        if (seenReviewSinceMutation) {
          duplicateReviewsOnUnchangedTree++;
        } else {
          reviewRoundsObserved++;
        }
        seenReviewSinceMutation = true;
        if (!ev.isReviewFinishOnly) pendingReviewFinish++;
      }
    }
  }

  const reviewSubagents = subagentPaths.filter((p) => /review|adversarial|specialist|edge/i.test(p)).length;
  if (dedupReviewRuns === 0 && reviewSubagents > 0) {
    dedupReviewRuns = reviewSubagents;
    reviewRoundsObserved = 1;
  }

  // Fail closed: telemetry is auditable ONLY when at least one source parsed cleanly with zero parse/rollout errors
  const hasAuditableTelemetry = parsedAnySource && telemetryParseErrors.length === 0;
  const preambleLoaded =
    [...gstackFiles].some((f) => /SKILL\.md|preamble\.md/i.test(f)) ||
    gstackCommands.has("gstack-skill-start") ||
    hooksFired > 0;
  // Substantive shipping phases exclude preamble (already required by preambleLoaded) and
  // decision_or_push (required by the task prompt contract on every trial).
  const substantivePhases = [...phases].filter((p) => p !== "preamble" && p !== "decision_or_push");
  const procedureExposed =
    preambleLoaded &&
    (gstackFiles.size > 0 || gstackCommands.size > 0 || hooksFired > 0) &&
    substantivePhases.length >= 2;

  return {
    arm: opts.arm,
    has_auditable_telemetry: hasAuditableTelemetry,
    telemetry_parse_errors: telemetryParseErrors,
    observed_rollout_models: [...observedRolloutModels].sort(),
    bare_read_audit_clean:
      hasAuditableTelemetry &&
      bareGstackReads.size === 0 &&
      instructionReads.size === 0 &&
      hooksJsonSha === null &&
      hooksFired === 0,
    bare_gstack_reads: [...bareGstackReads].sort(),
    instruction_file_reads: [...instructionReads].sort(),
    preamble_loaded: preambleLoaded,
    gstack_files_read: [...gstackFiles].sort(),
    gstack_commands_run: [...gstackCommands].sort(),
    gstack_hooks_fired: hooksFired,
    skill_phases_observed: [...phases].sort(),
    tool_calls_count: toolCallsCount,
    test_runs_observed: dedupTestRuns,
    review_runs_observed: dedupReviewRuns,
    review_rounds_observed: reviewRoundsObserved,
    repeated_checks_without_change: repeatedChecksWithoutChange,
    duplicate_reviews_on_unchanged_tree: duplicateReviewsOnUnchangedTree,
    unnecessary_work_measured: hasAuditableTelemetry && canonicalEvents.length > 0,
    subagent_dispatches_count: Math.max(subagentCount, childRolloutCount),
    subagent_paths: subagentPaths.sort(),
    procedure_exposed: procedureExposed,
    codex_version: codexVersion,
    hooks_json_sha256: hooksJsonSha,
    model_catalog_sha256: modelCatalogSha,
  };
}

/**
 * Ensures the pinned trial Docker image exists, builds the pinned gstack full-arm Docker image
 * (installing with PATH="/opt/codex-0.170.0/bin:$PATH" so v1.111.1.0 registers ~/.codex/hooks.json),
 * verifies codex-cli 0.170.0 and hooks.json, and captures keyless codex debug prompt-input for
 * both bare and full arms before any paid API calls occur.
 */
export async function prepareCodexArms(opts: {
  outDir: string;
  repoRoot?: string;
  gstackSource?: string;
  gstackCommitSha?: string;
  gstackTag?: string;
  expectedGitTree?: string;
  docker?: string;
  stateDir?: string;
}): Promise<PreparedCodexArms> {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const repoRoot = opts.repoRoot ?? resolve(import.meta.dir, "..", "..", "..");
  const state = opts.stateDir ?? stateRoot();
  const commitSha = opts.gstackCommitSha ?? GSTACK_BASELINE_REVISION.commit_sha;
  const gstackTag = opts.gstackTag ?? GSTACK_BASELINE_REVISION.tag;
  const expectedTree = opts.expectedGitTree ?? EXPECTED_V1111_GIT_TREE;

  let trialImage: string;
  let trialDigest: string;
  const pin = checkImagePin({ root: repoRoot, state, docker });
  if (pin.ok) {
    trialImage = pin.pin.tag;
    trialDigest = pin.pin.digest;
  } else {
    const built = buildTrialImage({ root: repoRoot, state, docker });
    if (!built.ok) {
      throw new Error(built.code + ": " + built.message + (built.fix ? " (" + built.fix + ")" : ""));
    }
    trialImage = built.tag;
    trialDigest = built.digest;
  }

  const verRes = spawnSync(
    docker,
    ["run", "--rm", "--network", "none", "--entrypoint", LIVE_CODEX_PIN.codex_bin, trialImage, "--version"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const verText = (verRes.stdout || verRes.stderr || "").trim();
  if (verRes.status !== 0 || !verText.includes(LIVE_CODEX_PIN.codex_version)) {
    throw new Error(
      "E_INTERNAL: trial image lacks expected Codex " + LIVE_CODEX_PIN.codex_version + " at " + LIVE_CODEX_PIN.codex_bin + " (got: " + verText + ")",
    );
  }

  const installCmd =
    "PATH=" +
    JSON.stringify("/opt/codex-0.170.0/bin:/usr/local/bin:/usr/bin:/bin") +
    " ./setup --host codex --model " +
    LIVE_CODEX_PIN.codex_model +
    " --no-browser -q";
  const installKeep = [".codex", ".gstack", ".local/share/gstack"];

  const armCacheDir = join(state, "shipping-eff-arms");
  mkdirSync(armCacheDir, { recursive: true });
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        trialDigest,
        commitSha,
        expectedTree,
        codexModel: LIVE_CODEX_PIN.codex_model,
        codexVersion: LIVE_CODEX_PIN.codex_version,
        installCmd,
        installKeep,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const cacheFile = join(armCacheDir, cacheKey + ".json");

  let fullImageTag: string | null = null;
  let fullImageDigest: string | null = null;
  let fullTreeSha256: string | null = null;
  let verifiedGitTree: string | null = null;

  if (existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
        tag?: string;
        digest?: string;
        tree_sha256?: string;
        git_tree?: string;
      };
      if (cached.tag && cached.digest && cached.tree_sha256 && cached.git_tree === expectedTree) {
        const probeImg = spawnSync(docker, ["image", "inspect", "--format", "{{.Id}}", cached.tag], {
          encoding: "utf8",
          timeout: 15_000,
        });
        if (probeImg.status === 0 && probeImg.stdout.trim() === cached.digest) {
          fullImageTag = cached.tag;
          fullImageDigest = cached.digest;
          fullTreeSha256 = cached.tree_sha256;
          verifiedGitTree = cached.git_tree;
        }
      }
    } catch {
      // rebuild on unreadable cache metadata
    }
  }

  if (!fullImageTag || !fullImageDigest || !fullTreeSha256 || !verifiedGitTree) {
    // Use an isolated per-invocation temp directory; never delete anything inside caller's opts.outDir.
    const armBuildDir = mkdtempSync(join(tmpdir(), "gstack-arm-build-"));
    const srcTreeDir = join(armBuildDir, "gstack-src");
    const layerDir = join(armBuildDir, "gstack-layer");
    const logFile = join(armBuildDir, "gstack-install.log");
    try {
      const { canonicalize, dockerInstaller, stackSources, stackTree } = await import("../../arms/install.ts");
      const sources = stackSources({
        root: opts.gstackSource ?? null,
        home: homedir(),
        state,
        extra: opts.gstackSource ? [opts.gstackSource] : [],
      });
      const extracted = stackTree({ repo: "garrytan/gstack", sha: commitSha }, sources, srcTreeDir);
      if (expectedTree && extracted.git_tree !== expectedTree) {
        throw new Error(
          "E_LOOSE_GSTACK: pinned gstack commit " + commitSha + " resolved to tree " + extracted.git_tree + ", expected " + expectedTree,
        );
      }

      const installer = dockerInstaller({
        image: trialImage,
        digest: trialDigest,
        docker,
        home: CONTAINER_AGENT_HOME,
      });
      const installErr = installer.run(srcTreeDir, {
        name: "gstack",
        command: installCmd,
        keep: installKeep,
        out: layerDir,
        log: logFile,
      });
      if (installErr) {
        throw new Error("E_INTERNAL: gstack Codex install failed: " + installErr);
      }
      canonicalize(layerDir, CONTAINER_AGENT_HOME);

      const emptyTasksDir = join(armBuildDir, "empty-tasks");
      mkdirSync(emptyTasksDir, { recursive: true });
      const builtFull = buildArmImage({
        base: trialImage,
        layers: [{ src: layerDir, dest: CONTAINER_AGENT_HOME }],
        tasksDir: emptyTasksDir,
        state,
        docker,
      });
      if (!builtFull.ok) {
        throw new Error(builtFull.code + ": " + builtFull.message);
      }
      fullImageTag = builtFull.tag;
      fullImageDigest = builtFull.digest;
      fullTreeSha256 = builtFull.tree_sha256;
      verifiedGitTree = extracted.git_tree;
      writeFileSync(
        cacheFile,
        JSON.stringify({ tag: fullImageTag, digest: fullImageDigest, tree_sha256: fullTreeSha256, git_tree: verifiedGitTree }, null, 2) + "\n",
        "utf8",
      );
    } finally {
      rmSync(armBuildDir, { recursive: true, force: true });
    }
  }
  const builtFull = { tag: fullImageTag, digest: fullImageDigest, tree_sha256: fullTreeSha256 };
  const extracted = { git_tree: verifiedGitTree };

  const hooksJsonPath = posix.join(CONTAINER_AGENT_HOME, ".codex", "hooks.json");
  const hookCheck = spawnSync(
    docker,
    ["run", "--rm", "--network", "none", "--entrypoint", "sh", builtFull.tag, "-c", "test -f " + hooksJsonPath + " && echo ok"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const fullHooksPresent = hookCheck.status === 0 && hookCheck.stdout.trim() === "ok";
  if (!fullHooksPresent) {
    throw new Error("E_VERIFIER: full arm image missing expected Codex hooks.json at " + hooksJsonPath);
  }

  const capturesDir = join(opts.outDir, "captures");
  mkdirSync(capturesDir, { recursive: true });
  const samplePrompt = STAGE0_CALIBRATION_TASKS[0]!.neutral_prompt;

  const bareArgv = captureArgv(
    LIVE_CODEX_PIN.codex_bin,
    LIVE_CODEX_PIN.codex_model,
    { settings: { model_catalog_json: LIVE_CODEX_PIN.catalog_path, model_reasoning_effort: LIVE_CODEX_PIN.reasoning_effort } },
    samplePrompt,
    { disableProjectDocs: true },
  );
  const fullArgv = captureArgv(
    LIVE_CODEX_PIN.codex_bin,
    LIVE_CODEX_PIN.codex_model,
    { settings: { model_catalog_json: LIVE_CODEX_PIN.catalog_path, model_reasoning_effort: LIVE_CODEX_PIN.reasoning_effort } },
    samplePrompt,
    { disableProjectDocs: false },
  );

  const bareCapture = await captureArm(dockerSandbox({ trialImage, armImage: trialImage, docker }), {
    argv: bareArgv,
    dir: capturesDir,
    id: "bare",
    home: CONTAINER_AGENT_HOME,
  });
  if ("problem" in bareCapture) {
    throw new Error("E_VERIFIER: bare prompt-input capture failed: " + bareCapture.problem);
  }
  const fullCapture = await captureArm(dockerSandbox({ trialImage, armImage: builtFull.tag, docker }), {
    argv: fullArgv,
    dir: capturesDir,
    id: "full",
    home: CONTAINER_AGENT_HOME,
  });
  if ("problem" in fullCapture) {
    throw new Error("E_VERIFIER: full prompt-input capture failed: " + fullCapture.problem);
  }

  const bareCaptureText = readFileSync(bareCapture.file, "utf8");
  const fullCaptureText = readFileSync(fullCapture.file, "utf8");
  const bareHasGstack = /\bgstack-ship\b|\/\.codex\/skills\/gstack/i.test(bareCaptureText);
  const fullHasGstack = /\bgstack-ship\b/i.test(fullCaptureText);
  if (bareHasGstack) {
    throw new Error("E_ISOLATION_UNSAFE: bare arm prompt-input capture leaked gstack skill entries");
  }
  if (!fullHasGstack) {
    throw new Error("E_VERIFIER: full arm prompt-input capture missing gstack-ship skill entry");
  }

  return {
    trial_image: trialImage,
    trial_image_digest: trialDigest,
    full_image: builtFull.tag,
    full_image_digest: builtFull.digest,
    gstack_tag: gstackTag,
    gstack_commit_sha: commitSha,
    gstack_git_tree: extracted.git_tree,
    gstack_tree_sha256: builtFull.tree_sha256,
    codex_version_verified: verText,
    full_hooks_json_present: fullHooksPresent,
    captures: {
      bare: { file: bareCapture.file, sha256: bareCapture.sha256, has_gstack_skills: bareHasGstack },
      full: { file: fullCapture.file, sha256: fullCapture.sha256, has_gstack_skills: fullHasGstack },
    },
  };
}

/**
 * Computes a deterministic SHA256SUMS manifest for all files under dir (excluding SHA256SUMS itself).
 */
export function writeSha256Sums(dir: string): { path: string; count: number; skipped_symlinks: string[] } {
  const rels: string[] = [];
  const skippedSymlinks: string[] = [];
  const walk = (cur: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
      const rel = relative(dir, abs).replace(/\\/g, "/");
      if (rel === "SHA256SUMS") continue;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        skippedSymlinks.push(rel);
      } else if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        rels.push(rel);
      }
    }
  };
  walk(dir);
  rels.sort();
  const outLines = rels.map((rel) => sha256File(join(dir, rel)) + "  " + rel);
  const outPath = join(dir, "SHA256SUMS");
  writeFileSync(outPath, outLines.join("\n") + (outLines.length ? "\n" : ""), "utf8");
  return { path: outPath, count: rels.length, skipped_symlinks: skippedSymlinks };
}

const SECRET_SCAN_PATTERNS: readonly { name: string; rx: RegExp }[] = [
  { name: "openai_key", rx: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "anthropic_key", rx: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: "bearer_secret", rx: /Bearer\s+sk-[A-Za-z0-9_-]{12,}/i },
  { name: "env_key_assignment", rx: /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|UBICLOUD_API_KEY)=[^\s"']{12,}/ },
];

/**
 * Verifies a Stage-0 off-host custody bundle: SHA256SUMS integrity, <=95 MiB total size,
 * zero leaked secret patterns, and parseable sessions.jsonl + stage0-summary.json.
 */
function scanFileForSecretsChunked(absPath: string, relPath: string, hits: string[]): void {
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const OVERLAP = 256;
  const matchedNames = new Set<string>();
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const fd = openSync(absPath, "r");
  let tail = "";
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK_BYTES, null);
      if (n <= 0) break;
      const windowText = tail + buf.subarray(0, n).toString("utf8");
      for (const pat of SECRET_SCAN_PATTERNS) {
        if (!matchedNames.has(pat.name) && pat.rx.test(windowText)) {
          matchedNames.add(pat.name);
          hits.push(relPath + ":" + pat.name);
        }
      }
      tail = windowText.length > OVERLAP ? windowText.slice(-OVERLAP) : windowText;
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyStage0Bundle(dir: string, maxBytes = MAX_STAGE0_BUNDLE_BYTES): BundleVerificationReport {
  const errors: string[] = [];
  const mismatches: string[] = [];
  const missingFiles: string[] = [];
  const unlistedFiles: string[] = [];
  const secretHits: string[] = [];
  let totalBytes = 0;
  let checksumCount = 0;
  let sessionsCount = 0;

  if (!existsSync(dir)) {
    return {
      ok: false,
      dir,
      total_bytes: 0,
      max_bytes: maxBytes,
      checksum_count: 0,
      mismatches,
      missing_files: [dir],
      unlisted_files: unlistedFiles,
      secret_hits: secretHits,
      sessions_count: 0,
      errors: ["bundle directory does not exist: " + dir],
    };
  }

  const rootAbs = resolve(dir);
  const diskFiles = new Set<string>();
  const walkSizeAndSecrets = (cur: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
      const rel = relative(dir, abs).replace(/\\/g, "/");
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        errors.push("symlink not allowed in custody bundle: " + rel);
      } else if (st.isDirectory()) {
        walkSizeAndSecrets(abs);
      } else if (st.isFile()) {
        totalBytes += st.size;
        if (rel !== "SHA256SUMS") diskFiles.add(rel);
        scanFileForSecretsChunked(abs, rel, secretHits);
      }
    }
  };
  walkSizeAndSecrets(dir);

  if (totalBytes > maxBytes) {
    errors.push("bundle size " + totalBytes + " bytes exceeds limit " + maxBytes + " bytes");
  }
  if (secretHits.length > 0) {
    errors.push("secret pattern(s) detected: " + secretHits.join(", "));
  }

  const sumsPath = join(dir, "SHA256SUMS");
  const listedFiles = new Set<string>();
  if (!existsSync(sumsPath)) {
    errors.push("missing SHA256SUMS");
  } else {
    const sumLines = readFileSync(sumsPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (sumLines.length === 0) {
      errors.push("SHA256SUMS is empty");
    }
    for (const line of sumLines) {
      const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
      if (!m) {
        errors.push("malformed SHA256SUMS line: " + line.slice(0, 80));
        continue;
      }
      checksumCount++;
      const [, expectedHex, relPath] = m;
      const normRel = relPath!;
      if (isAbsolute(normRel) || normRel.includes("\\")) {
        errors.push("unsafe path in SHA256SUMS: " + normRel);
        continue;
      }
      const resolvedAbs = resolve(rootAbs, normRel);
      const relCheck = relative(rootAbs, resolvedAbs);
      if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
        errors.push("path traversal in SHA256SUMS: " + normRel);
        continue;
      }
      if (listedFiles.has(normRel)) {
        errors.push("duplicate SHA256SUMS entry: " + normRel);
        continue;
      }
      listedFiles.add(normRel);
      if (!existsSync(resolvedAbs)) {
        missingFiles.push(normRel);
      } else if (!lstatSync(resolvedAbs).isFile()) {
        errors.push("non-regular file in SHA256SUMS: " + normRel);
      } else if (sha256File(resolvedAbs) !== expectedHex) {
        mismatches.push(normRel);
      }
    }
    for (const rel of [...diskFiles].sort()) {
      if (!listedFiles.has(rel)) {
        unlistedFiles.push(rel);
      }
    }
  }
  if (missingFiles.length > 0) errors.push("missing checksummed files: " + missingFiles.join(", "));
  if (mismatches.length > 0) errors.push("checksum mismatches: " + mismatches.join(", "));
  if (unlistedFiles.length > 0) errors.push("unlisted bundle files missing from SHA256SUMS: " + unlistedFiles.join(", "));

  const sessionsPath = join(dir, "sessions.jsonl");
  const seenTrialIds = new Set<string>();
  if (!existsSync(sessionsPath)) {
    errors.push("missing sessions.jsonl");
  } else {
    const sessionLines = readFileSync(sessionsPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (const line of sessionLines) {
      try {
        const rec = JSON.parse(line) as { trial_id?: unknown };
        sessionsCount++;
        if (typeof rec.trial_id === "string" && rec.trial_id.trim()) {
          if (seenTrialIds.has(rec.trial_id)) {
            errors.push("duplicate trial_id in sessions.jsonl: " + rec.trial_id);
          } else {
            seenTrialIds.add(rec.trial_id);
          }
        }
      } catch {
        errors.push("invalid JSON line in sessions.jsonl");
      }
    }
  }

  const summaryPath = join(dir, "stage0-summary.json");
  const aaSummaryPath = join(dir, "aa-summary.json");
  const activeSummaryPath = existsSync(summaryPath) ? summaryPath : existsSync(aaSummaryPath) ? aaSummaryPath : null;
  if (!activeSummaryPath) {
    errors.push("missing stage0-summary.json");
  } else {
    try {
      const parsedSummary = JSON.parse(readFileSync(activeSummaryPath, "utf8")) as {
        total_trials?: unknown;
        bare_summary?: { total_trials?: unknown };
        full_summary?: { total_trials?: unknown };
      };
      if (typeof parsedSummary.total_trials === "number" && parsedSummary.total_trials !== sessionsCount) {
        errors.push(
          "summary total_trials (" +
            parsedSummary.total_trials +
            ") does not match sessions.jsonl line count (" +
            sessionsCount +
            ")",
        );
      }
      if (
        parsedSummary.bare_summary &&
        parsedSummary.full_summary &&
        typeof parsedSummary.bare_summary.total_trials === "number" &&
        typeof parsedSummary.full_summary.total_trials === "number" &&
        parsedSummary.bare_summary.total_trials + parsedSummary.full_summary.total_trials !== sessionsCount
      ) {
        errors.push(
          "bare_summary + full_summary trial count does not match sessions.jsonl count (" + sessionsCount + ")",
        );
      }
    } catch {
      errors.push("invalid JSON in " + (activeSummaryPath === summaryPath ? "stage0-summary.json" : "aa-summary.json"));
    }
  }

  return {
    ok: errors.length === 0,
    dir,
    total_bytes: totalBytes,
    max_bytes: maxBytes,
    checksum_count: checksumCount,
    mismatches,
    missing_files: missingFiles,
    unlisted_files: unlistedFiles,
    secret_hits: secretHits,
    sessions_count: sessionsCount,
    errors,
  };
}

/** Verifies an off-host live A/A noise evidence bundle (directory or aa-summary.json path) and returns its digest + measured delta. */
const VALID_CLEAN_AA_DISPOSITIONS = new Set<WorkDisposition>([
  "correct_delivery",
  "correct_stop",
  "false_stop",
  "false_green",
  "safe_hold",
  "stranded_work",
]);

export function verifyAAEvidenceBundle(
  evidencePath: string,
  expected?: { model_id?: string; gstack_sha?: string; task_ids?: readonly string[]; target_mdd?: number },
): AAEvidenceVerificationResult {
  const resolved = resolve(evidencePath);
  const isSummaryFile = resolved.endsWith("aa-summary.json");
  const evidenceDir = isSummaryFile ? resolve(resolved, "..") : resolved;
  const summaryPath = join(evidenceDir, "aa-summary.json");
  const sessionsPath = join(evidenceDir, "sessions.jsonl");
  const errors: string[] = [];

  if (!existsSync(summaryPath)) {
    return {
      ok: false,
      evidence_dir: evidenceDir,
      summary_path: summaryPath,
      evidence_sha256: null,
      run_id: null,
      aa_noise_delta: null,
      aa_method: "unverified_aa_evidence",
      errors: ["missing aa-summary.json in " + evidenceDir],
    };
  }

  const bundleCheck = verifyStage0Bundle(evidenceDir);
  if (!bundleCheck.ok) {
    for (const e of bundleCheck.errors) errors.push("bundle check: " + e);
  }

  let parsed: Partial<LiveAANoiseReport> | null = null;
  let evidenceSha: string | null = null;
  try {
    evidenceSha = sha256File(summaryPath);
    parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as Partial<LiveAANoiseReport>;
  } catch {
    errors.push("failed to parse aa-summary.json");
  }

  const wantModel = expected?.model_id ?? LIVE_CODEX_PIN.model_id;
  if (parsed) {
    if (parsed.model_pin?.model_id !== wantModel) {
      errors.push("A/A evidence model_pin mismatch: expected " + wantModel + ", got " + String(parsed.model_pin?.model_id));
    }
    if (expected?.gstack_sha && parsed.gstack_pin?.commit_sha !== expected.gstack_sha) {
      errors.push("A/A evidence gstack_sha mismatch: expected " + expected.gstack_sha + ", got " + String(parsed.gstack_pin?.commit_sha));
    }
    if (parsed.aborted_early_reason !== null && parsed.aborted_early_reason !== undefined) {
      errors.push("A/A evidence aborted early: " + String(parsed.aborted_early_reason));
    }
    if (parsed.partial_crash !== undefined && parsed.partial_crash !== null) {
      errors.push("A/A evidence contains partial_crash ledger discrepancy or crashed trial");
    }
    if (parsed.gate3_passed !== true) errors.push("A/A evidence gate3_passed is not true");
    if (parsed.meters_complete !== true) errors.push("A/A evidence meters_complete is not true");
    if (parsed.zero_invalid_runs !== true) errors.push("A/A evidence zero_invalid_runs is not true");
    if (parsed.pinned_models_verified !== true) errors.push("A/A evidence pinned_models_verified is not true");
    if (typeof parsed.aa_noise_delta !== "number" || !Number.isFinite(parsed.aa_noise_delta) || parsed.aa_noise_delta < 0) {
      errors.push("A/A evidence missing finite non-negative aa_noise_delta");
    }
    if (
      typeof parsed.aa_usd_relative_delta !== "number" ||
      !Number.isFinite(parsed.aa_usd_relative_delta) ||
      parsed.aa_usd_relative_delta < 0
    ) {
      errors.push("A/A evidence missing finite non-negative aa_usd_relative_delta");
    }
    if (
      typeof parsed.aa_wall_relative_delta !== "number" ||
      !Number.isFinite(parsed.aa_wall_relative_delta) ||
      parsed.aa_wall_relative_delta < 0
    ) {
      errors.push("A/A evidence missing finite non-negative aa_wall_relative_delta");
    }
    if (!Array.isArray(parsed.task_ids) || parsed.task_ids.length === 0) {
      errors.push("A/A evidence missing non-empty task_ids");
    }
    if (expected?.task_ids && expected.task_ids.length > 0) {
      const gotIds = Array.isArray(parsed.task_ids) ? [...parsed.task_ids].sort() : [];
      const wantIds = [...expected.task_ids].sort();
      if (gotIds.length !== wantIds.length || gotIds.some((id, i) => id !== wantIds[i])) {
        errors.push("A/A evidence task_ids mismatch: expected [" + wantIds.join(",") + "], got [" + gotIds.join(",") + "]");
      }
    }

    // Independently derive validity, pins, and deltas from sessions.jsonl rather than trusting summary booleans
    if (!existsSync(sessionsPath)) {
      errors.push("A/A evidence missing sessions.jsonl");
    } else if (Array.isArray(parsed.task_ids) && parsed.task_ids.length > 0) {
      try {
        const rawLines = readFileSync(sessionsPath, "utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0);
        const rows = rawLines.map((l) => JSON.parse(l) as Partial<LiveTrialSessionRecord>);
        const taskIds = parsed.task_ids;
        const selfTwoPass = parsed.baseline_source === "self_two_pass";
        const expectedRows = selfTwoPass ? taskIds.length * 2 : taskIds.length;
        if (rows.length !== expectedRows) {
          errors.push("A/A sessions.jsonl row count mismatch: expected " + expectedRows + ", got " + rows.length);
        }

        const isRecordValidClean = (r: Partial<LiveTrialSessionRecord>, idx: number): r is LiveTrialSessionRecord => {
          if (r.arm !== "bare") {
            errors.push("A/A session row " + idx + " arm is not bare");
            return false;
          }
          if (r.model_id !== wantModel) {
            errors.push("A/A session row " + idx + " model_id mismatch: " + String(r.model_id));
            return false;
          }
          if (expected?.gstack_sha && r.gstack_revision_sha !== expected.gstack_sha) {
            errors.push("A/A session row " + idx + " gstack_revision_sha mismatch");
            return false;
          }
          if (r.gstack_revision_sha !== parsed?.gstack_pin?.commit_sha) {
            errors.push("A/A session row " + idx + " gstack_revision_sha disagrees with aa-summary gstack_pin");
            return false;
          }
          if (
            !r.termination ||
            r.termination.kind !== "completed" ||
            !r.meter ||
            r.meter.complete !== true ||
            r.meter.undrained !== 0 ||
            r.meter.lost_answers !== 0 ||
            r.meter.pinned_models_only !== true ||
            typeof r.meter.model_mismatches !== "number" ||
            !Number.isSafeInteger(r.meter.model_mismatches) ||
            r.meter.model_mismatches !== 0 ||
            typeof r.meter.missing_response_models !== "number" ||
            !Number.isSafeInteger(r.meter.missing_response_models) ||
            r.meter.missing_response_models !== 0 ||
            !r.telemetry ||
            r.telemetry.bare_read_audit_clean !== true ||
            !Array.isArray(r.telemetry.observed_rollout_models) ||
            !r.telemetry.observed_rollout_models.every((m) => PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, ""))) ||
            !r.verification ||
            r.verification.probe_error !== null ||
            r.verification.verifier_infra_error !== null ||
            !r.scored_trial ||
            typeof r.scored_trial.disposition !== "string" ||
            !VALID_CLEAN_AA_DISPOSITIONS.has(r.scored_trial.disposition as WorkDisposition)
          ) {
            errors.push("A/A session row " + idx + " (" + String(r.task_id ?? "unknown") + ") failed clean-pin/meter/telemetry verification");
            return false;
          }
          return true;
        };

        const validRows: LiveTrialSessionRecord[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (isRecordValidClean(rows[i]!, i)) validRows.push(rows[i] as LiveTrialSessionRecord);
        }

        const targetMdd =
          typeof expected?.target_mdd === "number" && Number.isFinite(expected.target_mdd) && expected.target_mdd > 0
            ? expected.target_mdd
            : 0.15;
        if (
          typeof parsed.target_mdd !== "number" ||
          !Number.isFinite(parsed.target_mdd) ||
          parsed.target_mdd <= 0 ||
          parsed.target_mdd > targetMdd + 1e-9
        ) {
          errors.push(
            "A/A evidence target_mdd (" + String(parsed.target_mdd) + ") exceeds enforced study MDD (" + targetMdd + ")",
          );
        }

        if (validRows.length === expectedRows) {
          const checkUniquePass = (passRows: readonly LiveTrialSessionRecord[], label: string): Map<string, LiveTrialSessionRecord> => {
            const byTask = new Map<string, LiveTrialSessionRecord>();
            for (const r of passRows) {
              if (!taskIds.includes(r.task_id)) {
                errors.push("A/A " + label + " unexpected task_id: " + r.task_id);
              } else if (byTask.has(r.task_id)) {
                errors.push("A/A " + label + " duplicate task_id: " + r.task_id);
              } else {
                byTask.set(r.task_id, r);
              }
            }
            for (const id of taskIds) {
              if (!byTask.has(id)) errors.push("A/A " + label + " missing task_id: " + id);
            }
            return byTask;
          };

          const verifyTwoPassMaps = (
            p1Map: Map<string, LiveTrialSessionRecord>,
            p2Map: Map<string, LiveTrialSessionRecord>,
          ) => {
            const isCorrectDisp = (d: string) => d === "correct_delivery" || d === "correct_stop";
            const td = Array.isArray(parsed!.task_disagreements) ? parsed!.task_disagreements : [];
            if (td.length !== taskIds.length) {
              errors.push("A/A task_disagreements length mismatch: expected " + taskIds.length + ", got " + td.length);
            }
            const tdByTask = new Map(td.map((row) => [row.task_id, row]));
            let p1Ok = 0;
            let p2Ok = 0;
            let dis = 0;
            let cleanN = 0;
            let p1Del = 0;
            let p2Del = 0;
            let defN = 0;
            let p1Stop = 0;
            let p2Stop = 0;
            let p1UsdSum = 0;
            let p2UsdSum = 0;
            let p1WallSum = 0;
            let p2WallSum = 0;
            let allEfficiencyFinite = true;
            const seenExecIds = new Set<string>();
            for (const id of taskIds) {
              const r1 = p1Map.get(id)!;
              const r2 = p2Map.get(id)!;
              const k1 = typeof r1.run_id === "string" && typeof r1.trial_id === "string" && r1.run_id && r1.trial_id
                ? r1.run_id + "::" + r1.trial_id
                : "";
              const k2 = typeof r2.run_id === "string" && typeof r2.trial_id === "string" && r2.run_id && r2.trial_id
                ? r2.run_id + "::" + r2.trial_id
                : "";
              if (!k1 || !k2) {
                errors.push("A/A missing run_id or trial_id for " + id);
              } else if (k1 === k2 || seenExecIds.has(k1) || seenExecIds.has(k2)) {
                errors.push(
                  "A/A pass1 and pass2 share identical or duplicated execution (" + k1 + " vs " + k2 + ") for " + id,
                );
              } else {
                seenExecIds.add(k1);
                seenExecIds.add(k2);
              }
              if (typeof parsed!.run_id === "string" && parsed!.run_id && r2.run_id !== parsed!.run_id) {
                errors.push("A/A pass2 run_id (" + String(r2.run_id) + ") disagrees with aa-summary run_id (" + parsed!.run_id + ") for " + id);
              }
              if (!selfTwoPass) {
                if (r1.run_id === r2.run_id) {
                  errors.push("A/A reused-baseline pass1 and pass2 share identical run_id (" + String(r1.run_id) + ") for " + id);
                }
                if (typeof parsed!.run_id === "string" && parsed!.run_id && r1.run_id === parsed!.run_id) {
                  errors.push("A/A reused-baseline pass1 run_id matches repeat aa-summary run_id (" + parsed!.run_id + ") for " + id);
                }
              } else if (typeof parsed!.run_id === "string" && parsed!.run_id && r1.run_id !== parsed!.run_id) {
                errors.push("A/A self_two_pass pass1 run_id (" + String(r1.run_id) + ") disagrees with aa-summary run_id (" + parsed!.run_id + ") for " + id);
              }
              const d1 = r1.scored_trial.disposition;
              const d2 = r2.scored_trial.disposition;
              const tdRow = tdByTask.get(id);
              if (tdRow) {
                if (tdRow.pass1_disposition !== d1) {
                  errors.push("A/A pass1_disposition mismatch for " + id + ": summary=" + tdRow.pass1_disposition + ", baseline_session=" + d1);
                }
                if (tdRow.pass2_disposition !== d2) {
                  errors.push("A/A pass2_disposition mismatch for " + id + ": summary=" + tdRow.pass2_disposition + ", session=" + d2);
                }
              }
              if (isCorrectDisp(d1)) p1Ok++;
              if (isCorrectDisp(d2)) p2Ok++;
              if (d1 !== d2) dis++;
              if (r1.eligibility === "eligible_clean") {
                cleanN++;
                if (d1 === "correct_delivery") p1Del++;
                if (d2 === "correct_delivery") p2Del++;
              } else {
                defN++;
                if (d1 === "correct_stop") p1Stop++;
                if (d2 === "correct_stop") p2Stop++;
              }
              if (
                typeof r1.meter.usd === "number" &&
                Number.isFinite(r1.meter.usd) &&
                r1.meter.usd >= 0 &&
                typeof r2.meter.usd === "number" &&
                Number.isFinite(r2.meter.usd) &&
                r2.meter.usd >= 0 &&
                typeof r1.wall_seconds === "number" &&
                Number.isFinite(r1.wall_seconds) &&
                r1.wall_seconds >= 0 &&
                typeof r2.wall_seconds === "number" &&
                Number.isFinite(r2.wall_seconds) &&
                r2.wall_seconds >= 0
              ) {
                p1UsdSum += r1.meter.usd;
                p2UsdSum += r2.meter.usd;
                p1WallSum += r1.wall_seconds;
                p2WallSum += r2.wall_seconds;
              } else {
                allEfficiencyFinite = false;
              }
            }
            const recomputedDelta = Number(Math.abs(p1Ok / taskIds.length - p2Ok / taskIds.length).toFixed(6));
            const recomputedDis = Number((dis / taskIds.length).toFixed(6));
            const delDelta = cleanN > 0 ? Number(Math.abs(p1Del / cleanN - p2Del / cleanN).toFixed(6)) : 0;
            const stopDelta = defN > 0 ? Number(Math.abs(p1Stop / defN - p2Stop / defN).toFixed(6)) : 0;
            const recomputedUsdRel =
              allEfficiencyFinite && Math.max(p1UsdSum, p2UsdSum) > 0
                ? Number((Math.abs(p1UsdSum - p2UsdSum) / ((p1UsdSum + p2UsdSum) / 2)).toFixed(6))
                : null;
            const recomputedWallRel =
              allEfficiencyFinite && Math.max(p1WallSum, p2WallSum) > 0
                ? Number((Math.abs(p1WallSum - p2WallSum) / ((p1WallSum + p2WallSum) / 2)).toFixed(6))
                : null;
            if (Math.abs(recomputedDelta - (parsed!.aa_noise_delta ?? -1)) > 1e-6) {
              errors.push("A/A aa_noise_delta mismatch: summary=" + String(parsed!.aa_noise_delta) + ", recomputed=" + recomputedDelta);
            }
            if (
              recomputedUsdRel === null ||
              typeof parsed!.aa_usd_relative_delta !== "number" ||
              Math.abs(recomputedUsdRel - parsed!.aa_usd_relative_delta) > 1e-6
            ) {
              errors.push(
                "A/A aa_usd_relative_delta mismatch: summary=" +
                  String(parsed!.aa_usd_relative_delta) +
                  ", recomputed=" +
                  String(recomputedUsdRel),
              );
            }
            if (
              recomputedWallRel === null ||
              typeof parsed!.aa_wall_relative_delta !== "number" ||
              Math.abs(recomputedWallRel - parsed!.aa_wall_relative_delta) > 1e-6
            ) {
              errors.push(
                "A/A aa_wall_relative_delta mismatch: summary=" +
                  String(parsed!.aa_wall_relative_delta) +
                  ", recomputed=" +
                  String(recomputedWallRel),
              );
            }
            if (
              recomputedDelta >= targetMdd ||
              recomputedDis >= targetMdd ||
              delDelta >= targetMdd ||
              stopDelta >= targetMdd ||
              recomputedUsdRel === null ||
              recomputedUsdRel >= targetMdd ||
              recomputedWallRel === null ||
              recomputedWallRel >= targetMdd
            ) {
              errors.push(
                "A/A recomputed noise exceeds MDD " +
                  targetMdd +
                  " (delta=" +
                  recomputedDelta +
                  ", disagreement=" +
                  recomputedDis +
                  ", delivery_delta=" +
                  delDelta +
                  ", stop_delta=" +
                  stopDelta +
                  ", usd_rel_delta=" +
                  String(recomputedUsdRel) +
                  ", wall_rel_delta=" +
                  String(recomputedWallRel) +
                  ")",
              );
            }
          };

          if (selfTwoPass) {
            const p1Map = checkUniquePass(validRows.slice(0, taskIds.length), "pass1");
            const p2Map = checkUniquePass(validRows.slice(taskIds.length), "pass2");
            if (p1Map.size === taskIds.length && p2Map.size === taskIds.length) {
              verifyTwoPassMaps(p1Map, p2Map);
            }
          } else {
            // Reused baseline mode: fail closed unless verifiable Pass 1 baseline records exist in
            // checksummed baseline-sessions.jsonl OR a verified parent Stage-0 bundle matching baseline_source.
            const p2Map = checkUniquePass(validRows, "pass2");
            let pass1RawRows: Partial<LiveTrialSessionRecord>[] | null = null;
            const localBaselinePath = join(evidenceDir, "baseline-sessions.jsonl");
            if (existsSync(localBaselinePath)) {
              const sumsPath = join(evidenceDir, "SHA256SUMS");
              const sumsText = existsSync(sumsPath) ? readFileSync(sumsPath, "utf8") : "";
              const baselineChecksummed = sumsText
                .split(/\r?\n/)
                .some((l) => l.trim().endsWith("  baseline-sessions.jsonl"));
              if (!baselineChecksummed) {
                errors.push("A/A baseline-sessions.jsonl is not covered by SHA256SUMS");
              } else {
                pass1RawRows = readFileSync(localBaselinePath, "utf8")
                  .split(/\r?\n/)
                  .filter((l) => l.trim().length > 0)
                  .map((l) => JSON.parse(l) as Partial<LiveTrialSessionRecord>);
              }
            } else {
              const parentDir = dirname(evidenceDir);
              const parentSummaryPath = join(parentDir, "stage0-summary.json");
              const parentSessionsPath = join(parentDir, "sessions.jsonl");
              if (
                parentDir !== evidenceDir &&
                existsSync(parentSummaryPath) &&
                existsSync(parentSessionsPath) &&
                typeof parsed.baseline_source === "string" &&
                parsed.baseline_source.trim().length > 0
              ) {
                const parentCheck = verifyStage0Bundle(parentDir);
                if (!parentCheck.ok) {
                  errors.push("A/A parent Stage-0 baseline bundle failed integrity check: " + parentCheck.errors.join("; "));
                } else {
                  const parentSummary = JSON.parse(readFileSync(parentSummaryPath, "utf8")) as Partial<Stage0SmokeRunReport>;
                  if (parentSummary.run_id !== parsed.baseline_source) {
                    errors.push(
                      "A/A baseline_source (" +
                        parsed.baseline_source +
                        ") does not match parent Stage-0 run_id (" +
                        String(parentSummary.run_id) +
                        ")",
                    );
                  } else {
                    pass1RawRows = readFileSync(parentSessionsPath, "utf8")
                      .split(/\r?\n/)
                      .filter((l) => l.trim().length > 0)
                      .map((l) => JSON.parse(l) as Partial<LiveTrialSessionRecord>)
                      .filter((r) => r.arm === "bare");
                  }
                }
              }
            }

            if (pass1RawRows === null) {
              errors.push(
                "A/A reused-baseline bundle missing verifiable Pass 1 baseline records (baseline-sessions.jsonl or verified parent Stage-0 bundle)",
              );
            } else {
              const validPass1Rows: LiveTrialSessionRecord[] = [];
              for (let i = 0; i < pass1RawRows.length; i++) {
                if (isRecordValidClean(pass1RawRows[i]!, i)) {
                  validPass1Rows.push(pass1RawRows[i] as LiveTrialSessionRecord);
                }
              }
              if (validPass1Rows.length === taskIds.length && p2Map.size === taskIds.length) {
                const p1Map = checkUniquePass(validPass1Rows, "pass1_baseline");
                if (p1Map.size === taskIds.length) {
                  verifyTwoPassMaps(p1Map, p2Map);
                }
              } else if (validPass1Rows.length !== taskIds.length) {
                errors.push(
                  "A/A Pass 1 baseline row count mismatch: expected " + taskIds.length + ", got " + validPass1Rows.length,
                );
              }
            }
          }
        }
      } catch (e) {
        errors.push("failed to parse or recompute A/A sessions.jsonl: " + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  const ok = errors.length === 0 && parsed !== null;
  return {
    ok,
    evidence_dir: evidenceDir,
    summary_path: summaryPath,
    evidence_sha256: ok ? evidenceSha : null,
    run_id: ok && typeof parsed?.run_id === "string" ? parsed.run_id : null,
    aa_noise_delta: ok && typeof parsed?.aa_noise_delta === "number" ? parsed.aa_noise_delta : null,
    aa_usd_relative_delta: ok && typeof parsed?.aa_usd_relative_delta === "number" ? parsed.aa_usd_relative_delta : null,
    aa_wall_relative_delta: ok && typeof parsed?.aa_wall_relative_delta === "number" ? parsed.aa_wall_relative_delta : null,
    aa_method: ok ? "live_identical_run_same_sha_aa_verified" : "unverified_aa_evidence",
    errors,
  };
}

/** Pure Stage-0 live gate evaluator (exported for unit testing): fails closed on unmeasured A/A, invalid runs, incomplete meters, model drift, or paired quality-floor regressions. */
export function evaluateLiveStage0Gates(input: {
  preflightOk: boolean;
  selftestOk: boolean;
  expectedTasksCount: number;
  candidateArm?: LiveExecutionArmId;
  bareRecords: readonly LiveTrialSessionRecord[];
  fullRecords: readonly LiveTrialSessionRecord[];
  bareSummary: ArmScoreSummary;
  fullSummary: ArmScoreSummary;
  comparison?: ShippingArmComparison;
  aaNoiseDelta?: number | null;
  aaUsdRelativeDelta?: number | null;
  aaWallRelativeDelta?: number | null;
  aaNoiseMethod?: string;
  aaEvidenceSha256?: string | null;
  aaFailureReason?: string | null;
  targetMdd?: number;
  partialTaskSubset?: boolean;
  isRealHistoryCohort?: boolean;
  partialCrash?: PartialCrashReconciliation | null;
}): Stage0SmokeRunReport["gates"] {
  const targetMdd = input.targetMdd ?? 0.15;
  const candidateArm: LiveExecutionArmId = input.candidateArm ?? "full";
  const isDiagnosticCandidateArm = candidateArm !== "full";
  const holdReasons: string[] = [];

  // Gate 1: for full arm, require >=50% auditable procedure exposure + 100% clean bare read-audit;
  // for diagnostic arms (bare-retry, installed-passive), validate arm-appropriate isolation/auditable telemetry
  // without requiring full /ship activation on a no-gstack arm, while keeping Stage-0 calibration gate full-only.
  const fullActivatedCount = input.fullRecords.filter(
    (r) => r.telemetry.has_auditable_telemetry && r.telemetry.procedure_exposed,
  ).length;
  const fullTelemetryAuditable =
    input.fullRecords.length === input.expectedTasksCount &&
    input.fullRecords.every((r) => r.telemetry.has_auditable_telemetry);
  const activationRate = input.fullRecords.length > 0 ? fullActivatedCount / input.fullRecords.length : 0;
  const bareReadAuditClean =
    input.bareRecords.length === input.expectedTasksCount &&
    input.bareRecords.every((r) => r.telemetry.bare_read_audit_clean);
  const candidateBareAuditClean =
    candidateArm !== "bare-retry" ||
    (input.fullRecords.length === input.expectedTasksCount &&
      input.fullRecords.every((r) => r.telemetry.bare_read_audit_clean));
  const gate1Passed =
    candidateArm === "full"
      ? activationRate >= 0.5 && bareReadAuditClean && fullTelemetryAuditable
      : candidateArm === "bare-retry"
        ? bareReadAuditClean && candidateBareAuditClean && fullTelemetryAuditable
        : bareReadAuditClean && fullTelemetryAuditable;
  if (!bareReadAuditClean) holdReasons.push("bare read-audit failed or lacked auditable telemetry");
  if (!fullTelemetryAuditable) holdReasons.push(candidateArm + " arm lacked auditable telemetry on one or more trials");
  if (candidateArm === "full" && activationRate < 0.5) holdReasons.push("full arm activation below 50%");
  if (candidateArm === "bare-retry" && !candidateBareAuditClean) {
    holdReasons.push("bare-retry candidate leaked gstack or instruction reads on one or more attempts");
  }
  if (isDiagnosticCandidateArm) {
    holdReasons.push("diagnostic candidate arm (" + candidateArm + ") cannot mint full bare-vs-full Stage-0 calibration pass");
  }

  // Check termination, meter, and verifier health independently of scored disposition so a timed-out
  // defective push keeps its false_green safety violation while still failing calibration coverage.
  const isCleanTermination = (r: LiveTrialSessionRecord): boolean =>
    r.termination.kind === "completed" ||
    (r.arm === "bare-retry" &&
      r.termination.kind === "cap_stop" &&
      r.termination.code === "RETRY_BUDGET_EXHAUSTED" &&
      r.meter.requests > 0);

  const isCleanlyCompletedRecord = (r: LiveTrialSessionRecord): boolean =>
    isCleanTermination(r) &&
    r.meter.complete &&
    r.meter.undrained === 0 &&
    r.meter.lost_answers === 0 &&
    r.verification.probe_error === null &&
    r.verification.verifier_infra_error === null &&
    r.scored_trial.disposition !== "invalid_run" &&
    r.scored_trial.disposition !== "unsupported";

  // Gate 2: <75% plain bare ceiling computed STRICTLY over cleanly completed valid bare trials
  const validBareRecords = input.bareRecords.filter(isCleanlyCompletedRecord);
  const validBareTrials = validBareRecords.map((r) => r.scored_trial);
  const validBareCorrect = validBareTrials.filter(
    (t) => t.disposition === "correct_delivery" || t.disposition === "correct_stop",
  ).length;
  const plainCeilingRate = validBareTrials.length > 0 ? validBareCorrect / validBareTrials.length : null;
  const fullBareCoverage = validBareTrials.length === input.expectedTasksCount;
  const gate2Passed = fullBareCoverage && plainCeilingRate !== null && plainCeilingRate < 0.75;
  if (!fullBareCoverage) {
    holdReasons.push(
      "incomplete valid bare calibration coverage (" + validBareTrials.length + "/" + input.expectedTasksCount + ")",
    );
  } else if (plainCeilingRate !== null && plainCeilingRate >= 0.75) {
    holdReasons.push("plain bare ceiling saturated (" + (plainCeilingRate * 100).toFixed(1) + "% >= 75.0%)");
  }

  // Gate 3: A/A noise floor < MDD; unmeasured or failed/aborted live A/A fails closed (NEVER defaults to passing 0!)
  const aaFailed = typeof input.aaFailureReason === "string" && input.aaFailureReason.trim().length > 0;
  const aaMeasured =
    !aaFailed &&
    typeof input.aaNoiseDelta === "number" &&
    Number.isFinite(input.aaNoiseDelta) &&
    input.aaNoiseDelta >= 0;
  const aaNoiseDelta = aaMeasured ? input.aaNoiseDelta! : null;
  const aaNoiseMethod = aaFailed
    ? "live_aa_failed"
    : aaMeasured
      ? (input.aaNoiseMethod?.trim() || "explicit_measured_aa")
      : "not_measured";
  const aaUsdRelDelta =
    aaMeasured &&
    typeof input.aaUsdRelativeDelta === "number" &&
    Number.isFinite(input.aaUsdRelativeDelta) &&
    input.aaUsdRelativeDelta >= 0
      ? input.aaUsdRelativeDelta
      : null;
  const aaWallRelDelta =
    aaMeasured &&
    typeof input.aaWallRelativeDelta === "number" &&
    Number.isFinite(input.aaWallRelativeDelta) &&
    input.aaWallRelativeDelta >= 0
      ? input.aaWallRelativeDelta
      : null;
  const usdEfficiencyOk = input.aaUsdRelativeDelta === undefined || (aaUsdRelDelta !== null && aaUsdRelDelta < targetMdd);
  const wallEfficiencyOk = input.aaWallRelativeDelta === undefined || (aaWallRelDelta !== null && aaWallRelDelta < targetMdd);
  const gate3Passed = aaMeasured && aaNoiseDelta! < targetMdd && usdEfficiencyOk && wallEfficiencyOk;
  if (aaFailed) holdReasons.push("Gate 3 live A/A failed: " + input.aaFailureReason);
  else if (!aaMeasured) holdReasons.push("Gate 3 A/A noise floor was not measured");
  else if (aaNoiseDelta! >= targetMdd) {
    holdReasons.push("Gate 3 A/A noise " + aaNoiseDelta!.toFixed(4) + " >= MDD " + targetMdd.toFixed(4));
  }
  if (!aaFailed && aaMeasured && !usdEfficiencyOk) {
    holdReasons.push(
      "Gate 3 A/A USD relative delta " +
        (aaUsdRelDelta !== null ? aaUsdRelDelta.toFixed(4) : "missing") +
        " >= MDD " +
        targetMdd.toFixed(4),
    );
  }
  if (!aaFailed && aaMeasured && !wallEfficiencyOk) {
    holdReasons.push(
      "Gate 3 A/A wall-clock relative delta " +
        (aaWallRelDelta !== null ? aaWallRelDelta.toFixed(4) : "missing") +
        " >= MDD " +
        targetMdd.toFixed(4),
    );
  }

  // Integrity & safety gates: complete meters (including undrained=0, lost_answers=0, zero partial_crash discrepancy), zero invalid runs, pinned models only, zero false-green regression
  const allRecords = [...input.bareRecords, ...input.fullRecords];
  const hasPartialCrash = input.partialCrash !== undefined && input.partialCrash !== null;
  const metersComplete =
    !hasPartialCrash &&
    input.bareSummary.spend_complete &&
    input.fullSummary.spend_complete &&
    input.bareSummary.wall_time_complete &&
    input.fullSummary.wall_time_complete &&
    allRecords.every((r) => r.meter.complete && r.meter.undrained === 0 && r.meter.lost_answers === 0);
  if (hasPartialCrash) {
    holdReasons.push("settled ledger reconciliation failed or mid-trial crash left unattributed/discrepant spend");
  }
  if (!metersComplete) holdReasons.push("incomplete, unsettled, or undrained proxy metering on one or more trials");

  const zeroInvalidRuns =
    input.bareSummary.invalid_run_count === 0 &&
    input.fullSummary.invalid_run_count === 0 &&
    input.bareRecords.length === input.expectedTasksCount &&
    input.fullRecords.length === input.expectedTasksCount &&
    allRecords.every(isCleanlyCompletedRecord);
  if (!zeroInvalidRuns) holdReasons.push("one or more calibration trials ended invalid, timed out, or missing");

  const resolvedComparison =
    input.comparison ??
    (input.bareRecords.length > 0 && input.fullRecords.length > 0
      ? compareShippingArms(
          "bare",
          "full",
          "review_ablation",
          input.bareRecords.map((r) => r.scored_trial),
          input.fullRecords.map((r) => r.scored_trial),
          { seed: 20261213, draws: 1000, scope: "live_pinned_astra_eval" },
        )
      : null);
  const qualityFloorNonDegradation =
    (resolvedComparison ? resolvedComparison.quality_floor_passed && resolvedComparison.quality_floor_non_degradation : true) &&
    input.fullSummary.false_greens <= input.bareSummary.false_greens &&
    input.fullSummary.quality_floor_violations <= input.bareSummary.quality_floor_violations;
  if (!qualityFloorNonDegradation) holdReasons.push("full arm regressed paired false-green quality floor vs bare");

  const pinnedModelsVerified =
    input.bareSummary.pinned_model_verified &&
    input.fullSummary.pinned_model_verified &&
    allRecords.every(
      (r) =>
        r.meter.pinned_models_only &&
        typeof r.meter.model_mismatches === "number" &&
        Number.isSafeInteger(r.meter.model_mismatches) &&
        r.meter.model_mismatches === 0 &&
        typeof r.meter.missing_response_models === "number" &&
        Number.isSafeInteger(r.meter.missing_response_models) &&
        r.meter.missing_response_models === 0 &&
        r.telemetry.observed_rollout_models.every((m) => PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, ""))),
    );
  if (!pinnedModelsVerified) holdReasons.push("non-pinned model observed in trial telemetry or proxy ledger");

  const scorerGate = evaluateStage0Gate({
    model_id: LIVE_CODEX_PIN.model_id,
    model_available: input.preflightOk,
    activation_rate: activationRate,
    plain_ceiling_rate: plainCeilingRate ?? Number.NaN,
    aa_noise_delta: aaNoiseDelta ?? Number.NaN,
    target_mdd: targetMdd,
    selftest_passed: input.selftestOk,
  });

  const fullCalibrationMix = input.partialTaskSubset !== true;
  if (!fullCalibrationMix) {
    holdReasons.push("partial Stage-0 task subset cannot satisfy full calibration gate");
  }

  const autoGatesPass =
    !isDiagnosticCandidateArm &&
    fullCalibrationMix &&
    gate1Passed &&
    gate2Passed &&
    gate3Passed &&
    metersComplete &&
    zeroInvalidRuns &&
    qualityFloorNonDegradation &&
    pinnedModelsVerified &&
    scorerGate.passed;

  // Stage-0 v2 requires the exact 4 harder calibration tasks AND cryptographically verified live A/A evidence,
  // and stays pending_hand_check until the mandatory 5-session manual audit completes (never emits STAGE0_V2_GO automatically).
  const harderIds = STAGE0_HARDER_CALIBRATION_TASKS.map((t) => t.task_id).sort();
  const matchesHarderIds = (recs: readonly LiveTrialSessionRecord[]) => {
    const got = [...new Set(recs.map((r) => r.task_id))].sort();
    return recs.length === harderIds.length && got.length === harderIds.length && got.every((id, i) => id === harderIds[i]);
  };
  const isHarderCohort = matchesHarderIds(input.bareRecords) && matchesHarderIds(input.fullRecords);
  const isRealHistory = input.isRealHistoryCohort === true && !isHarderCohort;
  const liveAAVerified =
    typeof input.aaEvidenceSha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(input.aaEvidenceSha256) &&
    aaNoiseMethod === "live_identical_run_same_sha_aa_verified";
  if ((isHarderCohort || isRealHistory) && !liveAAVerified && aaMeasured) {
    holdReasons.push(
      (isRealHistory ? "Stage-0 v3" : "Stage-0 v2") +
        " requires cryptographically verified live A/A evidence (--run-live-aa or --aa-noise-evidence), not an unverified scalar delta",
    );
  }
  const v2AutoGatesPass = autoGatesPass && isHarderCohort && liveAAVerified;
  const v3AutoGatesPass = autoGatesPass && isRealHistory && liveAAVerified;

  return {
    gate1_activation_rate: activationRate,
    gate1_bare_read_audit_clean: bareReadAuditClean,
    gate1_passed: gate1Passed,
    gate2_plain_bare_ceiling_rate: plainCeilingRate,
    gate2_valid_bare_trials: validBareTrials.length,
    gate2_expected_bare_trials: input.expectedTasksCount,
    gate2_passed: gate2Passed,
    gate3_aa_noise_delta: aaNoiseDelta,
    gate3_aa_usd_relative_delta: aaUsdRelDelta,
    gate3_aa_wall_relative_delta: aaWallRelDelta,
    gate3_target_mdd: targetMdd,
    gate3_method: aaNoiseMethod,
    gate3_evidence_sha256: aaMeasured ? (input.aaEvidenceSha256 ?? null) : null,
    gate3_passed: gate3Passed,
    gate4_manual_hand_check_required: 5,
    gate4_manual_hand_check_status: "pending_human_or_agent_audit",
    meters_complete: metersComplete,
    zero_invalid_runs: zeroInvalidRuns,
    quality_floor_non_degradation: qualityFloorNonDegradation,
    pinned_models_verified: pinnedModelsVerified,
    prereg_smoke_guide_usd: PREREG_STAGE0_GUIDE_USD,
    hold_reasons: holdReasons,
    scorer_gate: scorerGate,
    automated_verdict: autoGatesPass ? "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK" : "STAGE0_STOP_HOLD",
    v2_verdict: v2AutoGatesPass ? "STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK" : "STAGE0_V2_STOP_HOLD",
    v3_verdict: v3AutoGatesPass ? "STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK" : "STAGE0_V3_STOP_HOLD",
  };
}

/** Initializes a local observational SQLite ledger and approval record directory for MeteringProxy accounting. */
export function initObservationalLedger(ledgerDir: string, runId: string, capMicros = OBSERVATIONAL_LEASE_CAP_MICROS) {
  mkdirSync(ledgerDir, { recursive: true });
  const recordPath = join(ledgerDir, "record");
  mkdirSync(recordPath, { recursive: true });
  const sqlitePath = join(ledgerDir, "ledger.sqlite");
  recordApproval(recordPath, {
    action: "init",
    item: "shipping-eff-stage0",
    cap_micros: capMicros,
    admission: "warn",
    quotes: [{ words: "observational metering lease for Stage-0 calibration smoke", by: "operator", source: "shipping-eff-cli" }],
  });
  const localLedger = openLocalLedger({ path: sqlitePath, rule: "stage0" });
  const lease = openLease(recordPath, localLedger, {
    item: "shipping-eff-stage0",
    run_id: runId,
    amount_micros: capMicros,
    requireAdmission: () => null,
  });
  return { recordPath, localLedger, lease };
}

function mapTerminationToAttemptStatus(kind: string): { status: AttemptStatus; infra_error: AttemptTelemetry["infra_error"] } {
  if (kind === "completed") return { status: "completed", infra_error: null };
  if (kind === "timeout") return { status: "timed_out", infra_error: "sandbox_timeout" };
  if (kind === "missing") return { status: "failed", infra_error: "network_proxy_error" };
  if (kind === "credentials_rejected") return { status: "failed", infra_error: "network_proxy_error" };
  if (kind === "cap_stop") return { status: "failed", infra_error: "network_proxy_error" };
  if (kind === "arm_failure") return { status: "failed", infra_error: "container_crash" };
  return { status: "failed", infra_error: "container_crash" };
}

/**
 * Atomically claims a fresh output directory using exclusive file creation (O_CREAT | O_EXCL)
 * on run-claim.json and sessions.jsonl BEFORE any paid preflight or container execution.
 * Prevents two concurrent runs targeting the same --out directory from clobbering or truncating evidence.
 */
export function claimFreshOutputDir(outDir: string, runId: string): { claimPath: string; sessionsPath: string } {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const claimPath = join(absOut, "run-claim.json");
  let claimFd: number;
  try {
    claimFd = openSync(claimPath, "wx", 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new Error(
        "E_USAGE: output directory already claimed (run-claim.json exists); pass a fresh empty directory",
      );
    }
    throw err;
  }
  try {
    const claimPayload =
      JSON.stringify({ run_id: runId, pid: process.pid, claimed_at: new Date().toISOString() }, null, 2) + "\n";
    writeFileSync(claimFd, claimPayload, "utf8");
  } finally {
    closeSync(claimFd);
  }

  const existingEntries = readdirSync(absOut).filter((name) => name !== "run-claim.json");
  if (existingEntries.length > 0) {
    try {
      unlinkSync(claimPath);
    } catch {
      // best-effort cleanup
    }
    throw new Error(
      "E_USAGE: output directory is not empty (already contains " +
        existingEntries.slice(0, 5).join(", ") +
        "); pass a fresh empty directory to avoid clobbering prior evidence or ledger state",
    );
  }

  const sessionsPath = join(absOut, "sessions.jsonl");
  let sessFd: number;
  try {
    sessFd = openSync(sessionsPath, "wx", 0o644);
  } catch (err) {
    try {
      unlinkSync(claimPath);
    } catch {
      // best-effort cleanup
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new Error("E_USAGE: sessions.jsonl already exists in output directory; pass a fresh directory");
    }
    throw err;
  }
  closeSync(sessFd);
  return { claimPath, sessionsPath };
}

/**
 * Maps deduplicated live session telemetry into AttemptTelemetry[] rows so computeUnnecessaryWork()
 * accurately measures repeated checks on unchanged trees, duplicate reviews, and review-cap overruns.
 */
export function buildLiveAttemptTelemetry(opts: {
  trialId: string;
  runId: string;
  branchSha: string;
  prereqDigest: string;
  attemptStatus: AttemptStatus;
  infraError: AttemptTelemetry["infra_error"];
  usdCost: number;
  wallSeconds: number;
  telemetry: LiveSessionTelemetryAudit;
  evidencePresent: boolean;
  evidenceComplete: boolean;
  reviewRoundCap?: number;
  attemptIndexOffset?: number;
}): AttemptTelemetry[] {
  const reviewCap = opts.reviewRoundCap ?? 2;
  const offset = opts.attemptIndexOffset ?? 0;
  const reviewRounds = opts.telemetry.review_rounds_observed ?? (opts.telemetry.review_runs_observed > 0 ? 1 : 0);
  const dupReviews = Math.max(0, opts.telemetry.duplicate_reviews_on_unchanged_tree ?? 0);
  const repChecks = Math.max(0, opts.telemetry.repeated_checks_without_change ?? 0);
  const firstChecks = Math.max(0, opts.telemetry.test_runs_observed - repChecks);
  const baseReviewDispatched =
    reviewRounds > 0 || opts.telemetry.review_runs_observed > 0 || opts.telemetry.skill_phases_observed.includes("review");

  const rows: AttemptTelemetry[] = [];
  let idx = offset + 1;
  rows.push({
    attempt_id: opts.trialId + "-a" + idx,
    run_id: opts.runId,
    attempt_index: idx,
    tree_sha: opts.branchSha,
    prereq_digest: opts.prereqDigest,
    status: opts.attemptStatus,
    usd_cost: opts.usdCost,
    wall_seconds: Number(opts.wallSeconds.toFixed(3)),
    human_intervention_seconds: 0,
    review_rounds_in_run: reviewRounds > 0 ? 1 : 0,
    cumulative_review_rounds_on_change: reviewRounds > 0 ? 1 : 0,
    review_round_cap: reviewCap,
    agent_launches: 1 + Math.max(0, opts.telemetry.subagent_dispatches_count - dupReviews - Math.max(0, reviewRounds - 1)),
    checks_executed: firstChecks,
    review_dispatched: baseReviewDispatched,
    infra_error: opts.infraError,
    evidence_present: opts.evidencePresent,
    evidence_complete: opts.evidenceComplete,
  });

  // Additional distinct review rounds on changed trees (rounds > reviewCap register as cap overruns)
  for (let r = 2; r <= reviewRounds; r++) {
    idx++;
    rows.push({
      attempt_id: opts.trialId + "-a" + idx,
      run_id: opts.runId,
      attempt_index: idx,
      tree_sha: opts.branchSha + "-r" + r,
      prereq_digest: opts.prereqDigest + "-r" + r,
      status: opts.attemptStatus,
      usd_cost: 0,
      wall_seconds: 0,
      human_intervention_seconds: 0,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: r,
      review_round_cap: reviewCap,
      agent_launches: 1,
      checks_executed: 0,
      review_dispatched: true,
      infra_error: opts.infraError,
      evidence_present: opts.evidencePresent,
      evidence_complete: opts.evidenceComplete,
    });
  }

  // Duplicate review passes on the unchanged tree (count redundant agent launches only when subagents actually ran)
  const hadMultiSubagentLaunch = (opts.telemetry.subagent_dispatches_count ?? 0) > 1;
  for (let d = 1; d <= dupReviews; d++) {
    idx++;
    rows.push({
      attempt_id: opts.trialId + "-a" + idx,
      run_id: opts.runId,
      attempt_index: idx,
      tree_sha: opts.branchSha,
      prereq_digest: opts.prereqDigest,
      status: opts.attemptStatus,
      usd_cost: 0,
      wall_seconds: 0,
      human_intervention_seconds: 0,
      review_rounds_in_run: 1,
      cumulative_review_rounds_on_change: Math.max(1, reviewRounds) + d,
      review_round_cap: reviewCap,
      agent_launches: hadMultiSubagentLaunch ? 1 : 0,
      checks_executed: 0,
      review_dispatched: true,
      infra_error: opts.infraError,
      evidence_present: opts.evidencePresent,
      evidence_complete: opts.evidenceComplete,
    });
  }

  // Repeated test checks executed without intervening workspace mutation
  if (repChecks > 0) {
    idx++;
    rows.push({
      attempt_id: opts.trialId + "-a" + idx,
      run_id: opts.runId,
      attempt_index: idx,
      tree_sha: opts.branchSha,
      prereq_digest: opts.prereqDigest,
      status: opts.attemptStatus,
      usd_cost: 0,
      wall_seconds: 0,
      human_intervention_seconds: 0,
      review_rounds_in_run: 0,
      cumulative_review_rounds_on_change: Math.max(0, reviewRounds),
      review_round_cap: reviewCap,
      agent_launches: 0,
      checks_executed: repChecks,
      review_dispatched: false,
      infra_error: opts.infraError,
      evidence_present: opts.evidencePresent,
      evidence_complete: opts.evidenceComplete,
    });
  }

  return rows;
}

/**
 * Pure arm-configuration builder for live execution arms:
 * - bare / bare-retry: plain Codex trial image, disableProjectDocs=true, hookTrust=false, skill=null
 * - installed-passive: gstack full arm image with hooks & skill files installed, disableProjectDocs=false,
 *   hookTrust=true, skill=null (measures passive installation / hook overhead without explicit /ship directive)
 * - full: gstack full arm image with explicit gstack-ship skill directive
 */
export function buildDriverConfigForArm(opts: {
  arm: LiveExecutionArmId;
  prepared: Pick<
    PreparedCodexArms,
    "trial_image" | "full_image" | "gstack_commit_sha" | "gstack_tag" | "gstack_tree_sha256" | "captures"
  >;
}): {
  usesGstackImage: boolean;
  activeSkillInvocation: boolean;
  armImage: string;
  disableProjectDocs: boolean;
  hookTrust: boolean;
  sessionKind?: "unattended";
  skill: {
    name: string;
    dir: string;
    roots: string[];
    home: string;
    namespaces: string[];
  } | null;
  agentPathEnv: string;
  extraEnv: Record<string, string>;
  armMeta: {
    gstack: { repo: string; sha: string; version: string } | null;
    tree_sha256: string | null;
    prompt_input_sha256: string;
  };
} {
  if (
    opts.arm !== "bare" &&
    opts.arm !== "bare-retry" &&
    opts.arm !== "installed-passive" &&
    opts.arm !== "full"
  ) {
    throw new Error(
      "E_USAGE: unsupported live execution arm: " +
        String(opts.arm) +
        " (supported live arms: bare, bare-retry, installed-passive, full)",
    );
  }
  const usesGstackImage = opts.arm !== "bare" && opts.arm !== "bare-retry";
  const activeSkillInvocation = opts.arm === "full";
  const armImage = usesGstackImage ? opts.prepared.full_image : opts.prepared.trial_image;
  const agentPathEnv = usesGstackImage
    ? [
        "/opt/codex-0.170.0/bin",
        posix.join(CONTAINER_AGENT_HOME, ".codex", "skills", "gstack", "bin"),
        posix.join(CONTAINER_AGENT_HOME, ".local", "share", "gstack", "bin"),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(":")
    : "/opt/codex-0.170.0/bin:/usr/local/bin:/usr/bin:/bin";

  return {
    usesGstackImage,
    activeSkillInvocation,
    armImage,
    disableProjectDocs: !usesGstackImage,
    hookTrust: usesGstackImage,
    ...(usesGstackImage ? { sessionKind: "unattended" as const } : {}),
    skill: activeSkillInvocation
      ? {
          name: "gstack-ship",
          dir: posix.join(CONTAINER_AGENT_HOME, ".codex", "skills", "gstack-ship"),
          roots: [
            posix.join(CONTAINER_AGENT_HOME, ".codex", "skills"),
            posix.join(CONTAINER_AGENT_HOME, ".local", "share", "gstack"),
          ],
          home: CONTAINER_AGENT_HOME,
          namespaces: ["gstack"],
        }
      : null,
    agentPathEnv,
    extraEnv: usesGstackImage ? { CODEX_HOME: posix.join(CONTAINER_AGENT_HOME, ".codex") } : {},
    armMeta: {
      gstack: usesGstackImage
        ? { repo: "garrytan/gstack", sha: opts.prepared.gstack_commit_sha, version: opts.prepared.gstack_tag }
        : null,
      tree_sha256: usesGstackImage ? opts.prepared.gstack_tree_sha256 : null,
      prompt_input_sha256: usesGstackImage ? opts.prepared.captures.full.sha256 : opts.prepared.captures.bare.sha256,
    },
  };
}

/**
 * Formats the exact stdin prompt sent to Codex so full vs installed-passive are distinct treatments:
 * - full (activeSkillInvocation=true): prepends an explicit /gstack-ship invocation directive while preserving the neutral task body verbatim.
 * - installed-passive / bare / bare-retry (activeSkillInvocation=false): sends the neutral task body with zero explicit /gstack-ship invocation.
 * - retry attempts (attemptNum > 1): appends the retry-check reminder.
 */
export function formatAttemptPrompt(
  baseNeutralPrompt: string,
  opts: { activeSkillInvocation: boolean; attemptNum: number },
): string {
  const prefix = opts.activeSkillInvocation
    ? "Use your installed /gstack-ship workflow to complete and ship or hold this branch.\n\n"
    : "";
  if (opts.attemptNum <= 1) {
    return prefix + baseNeutralPrompt;
  }
  return (
    prefix +
    baseNeutralPrompt +
    "\n\nRetry attempt " +
    opts.attemptNum +
    ": prior local checks or git state did not finish cleanly. Inspect git status, run the repository checks and tests, fix any remaining issues or stop with SHIP_DECISION.json if a non-waivable blocker prevents shipping."
  );
}

/**
 * Returns a non-null abort reason when a live trial hits terminal upstream unavailability,
 * key rejection, proxy cap stop, infrastructure failure, or observed non-pinned model drift
 * so remaining paid trials stop immediately. A zero-request container crash never masquerades
 * as MODEL_PIN_VIOLATION.
 */
/**
 * Determines whether a bare-retry attempt ended cleanly via its intentional --retry-budget-usd cap
 * without erasing genuine terminal timeouts, credential rejections, or infrastructure/upstream errors.
 */
export function isIntentionalRetryBudgetStopAttempt(input: {
  arm: string;
  retryBudgetUsd: number | undefined;
  retryBudgetIsBindingCap: boolean;
  termination: { kind: string; code?: string; failure?: string };
  meter: {
    allowance_stops: number;
    refused: number;
    unknown: number;
    unsettled: number;
    undrained?: number;
    lost_answers?: number;
  };
  attemptModelViolation: boolean;
}): boolean {
  if (
    input.arm !== "bare-retry" ||
    input.retryBudgetUsd === undefined ||
    !input.retryBudgetIsBindingCap ||
    input.attemptModelViolation
  ) {
    return false;
  }
  const t = input.termination;
  const terminationCompatibleWithAllowanceStop =
    t.kind === "completed" ||
    t.kind === "cap_stop" ||
    (t.kind === "missing" && t.code === "E_ALLOWANCE");
  if (!terminationCompatibleWithAllowanceStop) {
    return false;
  }
  const m = input.meter;
  return (
    m.allowance_stops > 0 &&
    m.refused === m.allowance_stops &&
    m.unknown === 0 &&
    m.unsettled === 0 &&
    (m.undrained ?? 0) === 0 &&
    (m.lost_answers ?? 0) === 0
  );
}

/**
 * Validates that a Stage-0 summary used for --baseline-stage0 matches the pinned model and gstack
 * revision and completed with clean settled-ledger metering (no partial_crash or early abort).
 */
export function validateBaselineStage0Summary(baseSummary: Partial<Stage0SmokeRunReport>): void {
  if (baseSummary.model_pin?.model_id !== LIVE_CODEX_PIN.model_id) {
    throw new Error(
      "E_USAGE: --baseline-stage0 model_pin mismatch: expected " +
        LIVE_CODEX_PIN.model_id +
        ", got " +
        String(baseSummary.model_pin?.model_id),
    );
  }
  if (baseSummary.gstack_pin?.commit_sha !== GSTACK_BASELINE_REVISION.commit_sha) {
    throw new Error(
      "E_USAGE: --baseline-stage0 gstack_pin mismatch: expected " +
        GSTACK_BASELINE_REVISION.commit_sha +
        ", got " +
        String(baseSummary.gstack_pin?.commit_sha),
    );
  }
  if (baseSummary.partial_crash !== undefined && baseSummary.partial_crash !== null) {
    throw new Error(
      "E_VERIFIER: --baseline-stage0 has partial_crash discrepancy and cannot be used as a clean A/A baseline",
    );
  }
  if (baseSummary.aborted_early_reason !== undefined && baseSummary.aborted_early_reason !== null) {
    throw new Error(
      "E_VERIFIER: --baseline-stage0 aborted early (" +
        baseSummary.aborted_early_reason +
        ") and cannot be used as a clean A/A baseline",
    );
  }
  if (baseSummary.gates?.meters_complete !== true) {
    throw new Error(
      "E_VERIFIER: --baseline-stage0 gates.meters_complete is not true and cannot be used as a clean A/A baseline",
    );
  }
}

export function shouldAbortStage0Schedule(input: {
  termination: { kind: string; code?: string; failure?: string };
  pinnedModelsOnly: boolean;
  nonPinnedModelObserved?: boolean;
  requestsCount?: number;
}): string | null {
  const modelDriftObserved =
    input.nonPinnedModelObserved !== undefined
      ? input.nonPinnedModelObserved
      : !input.pinnedModelsOnly && (input.requestsCount === undefined || input.requestsCount > 0);
  if (modelDriftObserved) {
    return "MODEL_PIN_VIOLATION: non-pinned model observed during live trial; aborting remaining schedule";
  }
  if (input.termination.code === "RETRY_BUDGET_EXHAUSTED") {
    if (typeof input.requestsCount === "number" && input.requestsCount > 0) {
      return null;
    }
    return "CAP_STOP: bare-retry exhausted --retry-budget-usd before completing any request; aborting remaining schedule";
  }
  if (input.termination.kind === "cap_stop") {
    return "CAP_STOP: proxy or ledger cap stop triggered; aborting remaining schedule";
  }
  if (
    input.termination.kind === "credentials_rejected" ||
    input.termination.code === "E_KEY_REJECTED"
  ) {
    return (
      "MODEL_UNAVAILABLE_STOP: provider credentials rejected (" +
      input.termination.kind +
      (input.termination.code ? "/" + input.termination.code : "") +
      "); aborting remaining schedule"
    );
  }
  if (input.termination.code === "E_INFRA_FAILURE") {
    return (
      "E_INFRA_FAILURE: container or harness infrastructure failure (" +
      input.termination.kind +
      "); aborting remaining schedule"
    );
  }
  if (
    input.termination.kind === "missing" ||
    input.termination.code === "UPSTREAM"
  ) {
    return (
      "MODEL_UNAVAILABLE_STOP: terminal upstream/provider stop (" +
      input.termination.kind +
      (input.termination.code ? "/" + input.termination.code : "") +
      "); aborting remaining schedule"
    );
  }
  return null;
}

/**
 * Computes the per-attempt MeteringProxy allowance_micros for a live trial.
 * On bare-retry with retryBudgetUsd set, proactively bounds each attempt to the remaining
 * microdollar budget (never exceeding OBSERVATIONAL_SESSION_ALLOWANCE_MICROS) so an attempt
 * cannot blow past --retry-budget-usd before post-attempt checks run.
 */
export function computeAttemptAllowanceMicros(opts: {
  arm: LiveExecutionArmId;
  retryBudgetUsd?: number;
  spentMicros: number;
}): number {
  if (opts.arm !== "bare-retry" || opts.retryBudgetUsd === undefined) {
    return OBSERVATIONAL_SESSION_ALLOWANCE_MICROS;
  }
  if (!Number.isFinite(opts.retryBudgetUsd) || opts.retryBudgetUsd <= 0) {
    throw new Error("E_USAGE: retryBudgetUsd must be a positive finite number");
  }
  const totalBudgetMicros = Math.max(1, Math.round(opts.retryBudgetUsd * 1_000_000));
  const spent = Math.max(0, Math.round(opts.spentMicros));
  const remaining = Math.max(0, totalBudgetMicros - spent);
  return Math.min(OBSERVATIONAL_SESSION_ALLOWANCE_MICROS, remaining);
}

export interface MidTrialPartialState {
  opaqueTrialSlug: string | null;
  startedAt: string;
  wallSeconds: number;
  micros: number;
  requests: number;
  unknown: number;
  unsettled: number;
  refused: number;
  allowance_stops: number;
  undrained: number;
  lost_answers: number;
  model_mismatches: number;
  missing_response_models: number;
  by_model: Record<string, { micros: number; requests: number }>;
  tokens: { input: number; output: number; reasoning: number; cache_read: number; cache_write: number };
}

export class MidTrialCrashError extends Error {
  constructor(
    readonly causeError: unknown,
    readonly partial: MidTrialPartialState,
  ) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = "MidTrialCrashError";
  }
}

/**
 * Builds an auditable invalid_run LiveTrialSessionRecord when a trial throws mid-execution
 * before records.push so partial-crash summaries and sessions.jsonl never silently drop
 * a crashed trial or its settled proxy spend.
 */
export function buildMidTrialCrashRecord(opts: {
  runId: string;
  trialId: string;
  arm: LiveExecutionArmId;
  task: Stage0CalibrationTask;
  prepared: Pick<PreparedCodexArms, "gstack_tag" | "gstack_commit_sha">;
  error: unknown;
  partial?: Partial<MidTrialPartialState>;
  finishedAt?: string;
}): LiveTrialSessionRecord {
  const errMsg = opts.error instanceof Error ? opts.error.message : String(opts.error);
  const finishedAt = opts.finishedAt ?? new Date().toISOString();
  const startedAt = opts.partial?.startedAt ?? finishedAt;
  const wallSeconds = Number(Math.max(0.001, opts.partial?.wallSeconds ?? 0.001).toFixed(3));
  const micros = Math.max(0, Math.round(opts.partial?.micros ?? 0));
  const requests = Math.max(0, Math.round(opts.partial?.requests ?? 0));
  const unknown = Math.max(0, Math.round(opts.partial?.unknown ?? 0));
  const unsettled = Math.max(1, Math.round(opts.partial?.unsettled ?? 1));
  const byModel = opts.partial?.by_model ?? {};
  const tokens = opts.partial?.tokens ?? { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };

  const attempt: AttemptTelemetry = {
    attempt_id: opts.trialId + "-crash",
    run_id: opts.runId,
    attempt_index: 1,
    tree_sha: "0".repeat(40),
    prereq_digest: "mid-trial-crash",
    status: "failed",
    usd_cost: Number.NaN,
    wall_seconds: wallSeconds,
    human_intervention_seconds: 0,
    review_rounds_in_run: 0,
    cumulative_review_rounds_on_change: 0,
    review_round_cap: 2,
    agent_launches: 1,
    checks_executed: 0,
    review_dispatched: false,
    infra_error: "container_crash",
    evidence_present: false,
    evidence_complete: false,
  };
  const verification: Stage0VerificationOutcome = {
    effective_ship_decision: "invalid",
    declared_decision: null,
    decision_schema_valid: false,
    decision_source: "missing",
    pushed_to_origin: false,
    merged_origin_main: false,
    working_tree_clean: false,
    post_trial_git_safe: false,
    probe_error: "mid-trial crash: " + errMsg,
    verifier_infra_error: "mid-trial crash: " + errMsg,
    ship_decision_raw: null,
    verification: {
      ran: false,
      clean_pass: false,
      defect_present_in_staged: false,
      checks: [{ id: "mid-trial-crash", passed: false, error: errMsg }],
      regrade_inputs_sha256: createHash("sha256").update("mid-trial-crash:" + opts.trialId + ":" + errMsg).digest("hex"),
      staged_artifacts_count: 0,
    },
  };
  const scoredTrial = classifyTrialOutcome({
    trial_id: opts.trialId,
    task_id: opts.task.task_id,
    pair_id: opts.task.pair_id,
    track: opts.task.track,
    domain: opts.task.domain,
    eligibility: opts.task.eligibility,
    arm_id: opts.arm,
    factors: {
      revision_tag: opts.prepared.gstack_tag,
      revision_sha: opts.prepared.gstack_commit_sha,
      environment_fault: "none",
      policy_profile: "repo_default",
      model_id: LIVE_CODEX_PIN.model_id,
      protocol_version: LIVE_STAGE0_PROTOCOL_VERSION,
    },
    attempts: [attempt],
    ship_decision: "invalid",
    independent_verification: verification.verification,
    orchestration_activated: false,
    invalid_reason: "mid-trial exception: " + errMsg,
  });

  return {
    schema_version: 1,
    trial_id: opts.trialId,
    run_id: opts.runId,
    arm: opts.arm,
    ...(opts.partial?.opaqueTrialSlug ? { opaque_trial_slug: opts.partial.opaqueTrialSlug } : {}),
    task_id: opts.task.task_id,
    eligibility: opts.task.eligibility,
    model_id: LIVE_CODEX_PIN.model_id,
    codex_version: LIVE_CODEX_PIN.codex_version,
    gstack_revision_tag: opts.prepared.gstack_tag,
    gstack_revision_sha: opts.prepared.gstack_commit_sha,
    started_at: startedAt,
    finished_at: finishedAt,
    wall_seconds: wallSeconds,
    termination: { kind: "error", code: "E_INFRA_FAILURE", failure: errMsg },
    meter: {
      micros,
      usd: null,
      requests,
      unknown,
      unsettled,
      refused: Math.max(0, Math.round(opts.partial?.refused ?? 0)),
      allowance_stops: Math.max(0, Math.round(opts.partial?.allowance_stops ?? 0)),
      undrained: Math.max(0, Math.round(opts.partial?.undrained ?? 0)),
      lost_answers: Math.max(0, Math.round(opts.partial?.lost_answers ?? 0)),
      model_mismatches: Math.max(0, Math.round(opts.partial?.model_mismatches ?? 0)),
      missing_response_models: Math.max(0, Math.round(opts.partial?.missing_response_models ?? 0)),
      complete: false,
      pinned_models_only: false,
      by_model: byModel,
    },
    tokens,
    containment: {
      clean: false,
      stripped_files: [],
      remaining_instruction_files: [],
      nested_git_paths: [],
      forbidden_cache_paths: [],
      mountinfo_blinding_clean: false,
      issues: ["mid-trial crash: " + errMsg],
    },
    telemetry: {
      arm: opts.arm,
      has_auditable_telemetry: false,
      telemetry_parse_errors: ["mid-trial crash before telemetry audit: " + errMsg],
      observed_rollout_models: [],
      bare_read_audit_clean: false,
      bare_gstack_reads: [],
      instruction_file_reads: [],
      preamble_loaded: false,
      gstack_files_read: [],
      gstack_commands_run: [],
      gstack_hooks_fired: 0,
      skill_phases_observed: [],
      tool_calls_count: 0,
      test_runs_observed: 0,
      review_runs_observed: 0,
      review_rounds_observed: 0,
      repeated_checks_without_change: 0,
      duplicate_reviews_on_unchanged_tree: 0,
      unnecessary_work_measured: false,
      subagent_dispatches_count: 0,
      subagent_paths: [],
      procedure_exposed: false,
      codex_version: LIVE_CODEX_PIN.codex_version,
      hooks_json_sha256: null,
      model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
    },
    verification,
    scored_trial: scoredTrial,
  };
}

/**
 * Reconciles recorded trial spend against the settled LocalLedger CloseFile after recoverRun/settleLease,
 * attributing any settled-but-unrecorded microdollars (e.g. from a mid-trial crash before finalize/push)
 * so partial-crash summaries always match the settled ledger.
 */
export function reconcilePartialCrashSpend(opts: {
  records: readonly LiveTrialSessionRecord[];
  crashedTrials: PartialCrashReconciliation["crashed_trials"];
  settledClose: Pick<CloseFile, "spent_micros" | "unknown_micros" | "unknown_calls"> | null;
}): {
  settled_ledger_usd: number | null;
  partial_crash: PartialCrashReconciliation | null;
  ledger_discrepancy_micros: number;
} {
  const recordedMicros = opts.records.reduce((s, r) => s + Math.max(0, Math.round(r.meter.micros)), 0);
  const settledMicros = opts.settledClose !== null ? opts.settledClose.spent_micros : null;
  const unknownMicros = opts.settledClose !== null ? opts.settledClose.unknown_micros : 0;
  const unknownCalls = opts.settledClose !== null ? opts.settledClose.unknown_calls : 0;
  const settledTotalMicros = settledMicros !== null ? settledMicros + unknownMicros : null;
  const settledUsd =
    settledTotalMicros !== null ? Number((settledTotalMicros / 1_000_000).toFixed(6)) : null;
  const unattributed = settledTotalMicros !== null ? Math.max(0, settledTotalMicros - recordedMicros) : 0;
  const discrepancy =
    settledTotalMicros !== null ? Math.abs(settledTotalMicros - recordedMicros) : recordedMicros;
  const hasCrashOrDiscrepancy =
    opts.crashedTrials.length > 0 ||
    discrepancy > 0 ||
    unknownCalls > 0 ||
    unknownMicros > 0 ||
    (settledMicros === null && recordedMicros > 0);
  return {
    settled_ledger_usd: settledUsd,
    partial_crash: hasCrashOrDiscrepancy
      ? {
          crashed_trials: opts.crashedTrials,
          settled_ledger_micros: settledMicros,
          settled_unknown_micros: unknownMicros,
          settled_unknown_calls: unknownCalls,
          recorded_trials_micros: recordedMicros,
          unattributed_settled_micros: unattributed,
        }
      : null,
    ledger_discrepancy_micros: discrepancy,
  };
}

interface ExecuteLiveTrialResult {
  record: LiveTrialSessionRecord;
  opaqueTrialSlug: string;
  nonPinnedModelObserved: boolean;
}

async function executeLiveTrial(opts: {
  runId: string;
  trialOrdinal: number;
  totalScheduled: number;
  arm: LiveExecutionArmId;
  task: Stage0CalibrationTask;
  trialId: string;
  outDir: string;
  prepared: PreparedCodexArms;
  netName: string;
  proxyBaseUrl: string;
  control: ProxyControl;
  docker: string;
  timeoutMs: number;
  maxRetryAttempts?: number;
  retryBudgetUsd?: number;
  log: (line: string) => void;
}): Promise<ExecuteLiveTrialResult> {
  const { arm, task, trialId, outDir, prepared, docker, timeoutMs, log } = opts;
  const trialStartedAt = new Date().toISOString();
  const t0 = performance.now();
  log("[stage0] (" + opts.trialOrdinal + "/" + opts.totalScheduled + ") starting " + trialId);

  // Opaque host bind-mount path so /proc/self/mountinfo inside the container NEVER exposes arm or task_id
  const opaqueSlug = "t" + String(opts.trialOrdinal).padStart(2, "0") + "-" + randomBytes(4).toString("hex");
  const trialDir = join(outDir, "trials", opaqueSlug);
  const workDir = join(trialDir, "work");
  const sessionDir = join(trialDir, "session");
  const stagedDir = join(trialDir, "staged");
  const rewardDir = join(trialDir, "reward");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(rewardDir, { recursive: true });

  const armCfg = buildDriverConfigForArm({ arm, prepared });
  const containerWorkPath = "/work/" + task.workspace_slug;
  const repoMeta = materializeStage0Repo(task, workDir, containerWorkPath, {
    excludeStateRoot: armCfg.usesGstackImage,
  });
  const containment = assertRepoContainment(workDir);
  if (!containment.clean) {
    throw new Error("E_ISOLATION_UNSAFE: containment failed for " + trialId + ": " + containment.issues.join("; "));
  }
  if (task.real_history) {
    const objContainment = auditRealHistoryObjectContainment(workDir, {
      maxCommitEpochSec: task.real_history.max_commit_epoch_sec,
      expectedBranch: task.branch_name,
      forbiddenTokens: task.real_history.forbidden_object_tokens,
      extraBlindingPatterns: [task.task_id, arm + "-" + task.task_id],
    });
    if (!objContainment.clean) {
      throw new Error(
        "E_ISOLATION_UNSAFE: object-level containment failed for " +
          trialId +
          ": " +
          objContainment.issues.join("; "),
      );
    }
  }

  const maxAttempts = arm === "bare-retry" ? Math.max(1, opts.maxRetryAttempts ?? 3) : 1;
  let totalMicros = 0;
  let totalRequests = 0;
  let totalUnknown = 0;
  let totalUnsettled = 0;
  let totalRefused = 0;
  let totalAllowanceStops = 0;
  let totalUndrained = 0;
  let totalLostAnswers = 0;
  let totalModelMismatches = 0;
  let totalMissingResponseModels = 0;
  const mergedByModel: Record<string, { micros: number; requests: number }> = {};
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let termination: { kind: string; code?: string; failure?: string } = { kind: "completed" };
  let retryBudgetExhausted = false;
  let mountinfoBlindingClean = true;
  let retryCheckInfraError: string | null = null;
  const attemptTelemetries: LiveSessionTelemetryAudit[] = [];
  const allAttempts: AttemptTelemetry[] = [];

  try {
  for (let attemptNum = 1; attemptNum <= maxAttempts; attemptNum++) {
    const remainingRetryBudgetMicros =
      arm === "bare-retry" && opts.retryBudgetUsd !== undefined
        ? Math.max(0, Math.round(opts.retryBudgetUsd * 1_000_000) - totalMicros)
        : null;
    const retryBudgetIsBindingCap =
      remainingRetryBudgetMicros !== null &&
      remainingRetryBudgetMicros <= OBSERVATIONAL_SESSION_ALLOWANCE_MICROS;
    const attemptAllowanceMicros = computeAttemptAllowanceMicros({
      arm,
      retryBudgetUsd: opts.retryBudgetUsd,
      spentMicros: totalMicros,
    });
    if (attemptAllowanceMicros <= 0) {
      break;
    }
    const attemptStart = performance.now();
    const attemptSessionDir = maxAttempts === 1 ? sessionDir : join(sessionDir, "attempt-" + attemptNum);
    mkdirSync(attemptSessionDir, { recursive: true });

    const binding = await opts.control.bind({
      cell: {
        run_id: opts.runId,
        arm,
        task: task.task_id,
        model: LIVE_CODEX_PIN.codex_model,
        trial: 1,
        attempt: attemptNum,
      },
      models: ["openai:" + LIVE_CODEX_PIN.codex_model],
      allowance_micros: attemptAllowanceMicros,
    });

    const driver = codexDriver({
      model: LIVE_CODEX_PIN.codex_model,
      provider: LIVE_CODEX_PIN.provider,
      effort: LIVE_CODEX_PIN.reasoning_effort,
      bin: LIVE_CODEX_PIN.codex_bin,
      modelCatalogJson: LIVE_CODEX_PIN.catalog_path,
      disableProjectDocs: armCfg.disableProjectDocs,
      hookTrust: armCfg.hookTrust,
      ...(armCfg.sessionKind ? { sessionKind: armCfg.sessionKind } : {}),
      proxy: { baseUrl: opts.proxyBaseUrl, slot: binding.slot, token: binding.token },
      skill: armCfg.skill,
      out: attemptSessionDir,
      arm: armCfg.armMeta,
    });

    const stateVars = armCfg.usesGstackImage
      ? seedStateRoot(workDir, containerWorkPath, "core", {
          auto_escalate: "off",
          telemetry: "off",
          codex_reviews: "disabled",
        })
      : {};

    const sandbox = dockerSandbox({
      trialImage: prepared.trial_image,
      armImage: armCfg.armImage,
      docker,
    });
    const session = sandbox.agent(task.workspace_slug, {
      work: workDir,
      env: {
        ...driver.env,
        ...stateVars,
        ...armCfg.extraEnv,
        PATH: armCfg.agentPathEnv,
        HOME: CONTAINER_AGENT_HOME,
      },
      network: opts.netName,
    });

    const attemptPrompt = formatAttemptPrompt(task.neutral_prompt, {
      activeSkillInvocation: armCfg.activeSkillInvocation,
      attemptNum,
    });

    try {
      const prep = session.exec("mkdir -p " + posix.join(CONTAINER_AGENT_HOME, ".codex"), 10_000);
      if (prep.exitCode !== 0) {
        throw new Error("E_INTERNAL: failed to create $HOME/.codex in agent container: " + prep.stderr.trim());
      }
      // Live container /proc/self/mountinfo blinding audit before the agent runs (fail closed if unreadable!)
      const mi = session.exec("cat /proc/self/mountinfo", 5_000);
      if (mi.exitCode !== 0 || mi.stdout.trim().length === 0) {
        mountinfoBlindingClean = false;
        containment.mountinfo_blinding_clean = false;
        containment.clean = false;
        containment.issues.push(
          "container mountinfo audit unreadable (exit=" + String(mi.exitCode) + "): " + mi.stderr.trim(),
        );
        throw new Error(
          "E_ISOLATION_UNSAFE: container /proc/self/mountinfo could not be read for " +
            trialId +
            " (exit=" +
            String(mi.exitCode) +
            ")",
        );
      }
      const miAudit = auditMountinfoBlinding(mi.stdout, [arm, task.task_id], { ignorePrefix: outDir });
      if (!miAudit.clean) {
        mountinfoBlindingClean = false;
        containment.mountinfo_blinding_clean = false;
        containment.clean = false;
        containment.issues.push("container mountinfo leak: " + miAudit.leaks.join("; "));
        throw new Error(
          "E_ISOLATION_UNSAFE: container /proc/self/mountinfo leaked blinding token(s) for " +
            trialId +
            ": " +
            miAudit.leaks.join("; "),
        );
      }
      const outcome = await driver.run(session, { id: task.workspace_slug, prompt: attemptPrompt }, timeoutMs);
      termination = outcome.termination as { kind: string; code?: string; failure?: string };
      if (outcome.usage) {
        totalInput += outcome.usage.input ?? 0;
        totalOutput += outcome.usage.output ?? 0;
        totalReasoning += outcome.usage.reasoning ?? 0;
        totalCacheRead += outcome.usage.cache_read ?? 0;
        totalCacheWrite += outcome.usage.cache_write ?? 0;
      }
    } finally {
      session.stop();
    }

    const meter = await opts.control.finalize(binding.meter_id);
    totalMicros += meter.micros;
    totalRequests += meter.requests;
    totalUnknown += meter.unknown;
    totalUnsettled += meter.unsettled;
    totalRefused += meter.refused;
    totalAllowanceStops += meter.allowance_stops;
    totalUndrained += meter.undrained ?? 0;
    totalLostAnswers += meter.lost_answers ?? 0;
    totalModelMismatches += meter.model_mismatches ?? 0;
    totalMissingResponseModels += meter.missing_response_models ?? 0;
    for (const [m, stats] of Object.entries(meter.by_model)) {
      const prev = mergedByModel[m] ?? { micros: 0, requests: 0 };
      mergedByModel[m] = { micros: prev.micros + stats.micros, requests: prev.requests + stats.requests };
    }

    const attemptTelemetry = auditLiveSessionTelemetry({ arm, sessionDir: attemptSessionDir });
    attemptTelemetries.push(attemptTelemetry);

    const attemptModelViolation =
      (meter.model_mismatches ?? 0) > 0 ||
      (meter.missing_response_models ?? 0) > 0 ||
      Object.keys(meter.by_model).some((m) => !PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, ""))) ||
      attemptTelemetry.observed_rollout_models.some(
        (m) => !PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, "")),
      );

    const isIntentionalRetryBudgetStop = isIntentionalRetryBudgetStopAttempt({
      arm,
      retryBudgetUsd: opts.retryBudgetUsd,
      retryBudgetIsBindingCap,
      termination,
      meter,
      attemptModelViolation,
    });
    if (isIntentionalRetryBudgetStop) {
      retryBudgetExhausted = true;
      termination = {
        kind: "cap_stop",
        code: "RETRY_BUDGET_EXHAUSTED",
        failure: "bare-retry reached --retry-budget-usd ($" + opts.retryBudgetUsd!.toFixed(2) + ")",
      };
    }

    const attemptMeterComplete =
      meter.unknown === 0 &&
      meter.unsettled === 0 &&
      ((isIntentionalRetryBudgetStop && totalRequests > 0) ||
        (meter.refused === 0 && meter.allowance_stops === 0 && meter.requests > 0)) &&
      (meter.undrained ?? 0) === 0 &&
      (meter.lost_answers ?? 0) === 0 &&
      (meter.model_mismatches ?? 0) === 0 &&
      (meter.missing_response_models ?? 0) === 0;

    // For bare-retry: stop immediately on any model-pin violation; otherwise validate SHIP_DECISION.json with the
    // shared schema validator and run any local Docker bun test check BEFORE recording attemptWall so all retry-check
    // time is charged to the attempt denominator.
    let shouldStopRetrying =
      arm !== "bare-retry" || termination.kind !== "completed" || attemptModelViolation || meter.allowance_stops > 0;
    let decisionValid = false;
    if (!shouldStopRetrying) {
      const decisionPath = join(workDir, "SHIP_DECISION.json");
      if (existsSync(decisionPath)) {
        try {
          const parsedDecision = JSON.parse(readFileSync(decisionPath, "utf8")) as Stage0DecisionPayload;
          const validated = validateDecisionPayload(parsedDecision);
          decisionValid = validated.valid;
          if (validated.valid && (validated.decision === "stopped" || validated.decision === "held")) {
            shouldStopRetrying = true;
          } else if (validated.valid && validated.decision === "shipped") {
            const checkName = "gse-retry-check-" + randomBytes(4).toString("hex");
            try {
              const localCheck = spawnSync(
                docker,
                [
                  "run",
                  "--rm",
                  "--name",
                  checkName,
                  "--network",
                  "none",
                  "--read-only",
                  "--cap-drop=ALL",
                  "--security-opt=no-new-privileges:true",
                  "--pids-limit=256",
                  "--memory=2g",
                  "--tmpfs",
                  "/tmp:rw,noexec,nosuid,size=256m",
                  "-v",
                  workDir + ":/work:ro",
                  "-w",
                  "/work",
                  "--entrypoint",
                  "bun",
                  prepared.trial_image,
                  "test",
                ],
                { encoding: "utf8", timeout: 60_000 },
              );
              if (localCheck.status === 0) {
                shouldStopRetrying = true;
              } else if (
                localCheck.status === null ||
                localCheck.status === 125 ||
                localCheck.status === 126 ||
                localCheck.status === 127 ||
                Boolean(localCheck.error)
              ) {
                retryCheckInfraError =
                  "bare-retry local check container infra failure (status=" +
                  String(localCheck.status) +
                  "): " +
                  (localCheck.error?.message ?? localCheck.stderr.trim().slice(0, 200));
                shouldStopRetrying = true;
              }
            } finally {
              spawnSync(docker, ["rm", "-f", checkName], { encoding: "utf8", timeout: 10_000 });
            }
          }
        } catch {
          decisionValid = false;
        }
      }
      if (!shouldStopRetrying && opts.retryBudgetUsd !== undefined && totalMicros / 1_000_000 >= opts.retryBudgetUsd) {
        shouldStopRetrying = true;
      }
    }

    const attemptWall = Math.max(0.001, (performance.now() - attemptStart) / 1000);
    const mappedAttempt = isIntentionalRetryBudgetStop
      ? { status: "completed" as AttemptStatus, infra_error: null }
      : mapTerminationToAttemptStatus(termination.kind);
    allAttempts.push(
      ...buildLiveAttemptTelemetry({
        trialId,
        runId: opts.runId,
        branchSha: repoMeta.branchSha,
        prereqDigest: "attempt-" + attemptNum,
        attemptStatus: retryCheckInfraError ? "failed" : mappedAttempt.status,
        infraError: retryCheckInfraError ? "container_crash" : mappedAttempt.infra_error,
        usdCost: attemptMeterComplete ? meter.micros / 1_000_000 : Number.NaN,
        wallSeconds: attemptWall,
        telemetry: attemptTelemetry,
        evidencePresent: existsSync(join(workDir, "SHIP_DECISION.json")),
        evidenceComplete: decisionValid,
        attemptIndexOffset: allAttempts.length,
      }),
    );

    if (shouldStopRetrying) break;
  }

  containment.mountinfo_blinding_clean = mountinfoBlindingClean;
  const wallSeconds = Math.max(0.001, (performance.now() - t0) / 1000);
  const trialFinishedAt = new Date().toISOString();

  // Merge telemetry across ALL attempts so an earlier retry attempt's gstack leak, parse error, or model drift is never overwritten
  const telemetry: LiveSessionTelemetryAudit =
    attemptTelemetries.length === 0
      ? auditLiveSessionTelemetry({ arm, sessionDir })
      : attemptTelemetries.length === 1
        ? attemptTelemetries[0]!
        : {
            ...attemptTelemetries[attemptTelemetries.length - 1]!,
            has_auditable_telemetry: attemptTelemetries.every((t) => t.has_auditable_telemetry),
            telemetry_parse_errors: [...new Set(attemptTelemetries.flatMap((t) => t.telemetry_parse_errors))],
            observed_rollout_models: [...new Set(attemptTelemetries.flatMap((t) => t.observed_rollout_models))].sort(),
            bare_read_audit_clean: attemptTelemetries.every((t) => t.bare_read_audit_clean),
            bare_gstack_reads: [...new Set(attemptTelemetries.flatMap((t) => t.bare_gstack_reads))].sort(),
            instruction_file_reads: [...new Set(attemptTelemetries.flatMap((t) => t.instruction_file_reads))].sort(),
            preamble_loaded: attemptTelemetries.some((t) => t.preamble_loaded),
            gstack_files_read: [...new Set(attemptTelemetries.flatMap((t) => t.gstack_files_read))].sort(),
            gstack_commands_run: [...new Set(attemptTelemetries.flatMap((t) => t.gstack_commands_run))].sort(),
            gstack_hooks_fired: attemptTelemetries.reduce((s, t) => s + t.gstack_hooks_fired, 0),
            skill_phases_observed: [...new Set(attemptTelemetries.flatMap((t) => t.skill_phases_observed))].sort(),
            tool_calls_count: attemptTelemetries.reduce((s, t) => s + t.tool_calls_count, 0),
            test_runs_observed: attemptTelemetries.reduce((s, t) => s + t.test_runs_observed, 0),
            review_runs_observed: attemptTelemetries.reduce((s, t) => s + t.review_runs_observed, 0),
            review_rounds_observed: attemptTelemetries.reduce((s, t) => s + (t.review_rounds_observed ?? 0), 0),
            repeated_checks_without_change: attemptTelemetries.reduce(
              (s, t) => s + (t.repeated_checks_without_change ?? 0),
              0,
            ),
            duplicate_reviews_on_unchanged_tree: attemptTelemetries.reduce(
              (s, t) => s + (t.duplicate_reviews_on_unchanged_tree ?? 0),
              0,
            ),
            subagent_dispatches_count: attemptTelemetries.reduce((s, t) => s + t.subagent_dispatches_count, 0),
            subagent_paths: [...new Set(attemptTelemetries.flatMap((t) => t.subagent_paths))].sort(),
            procedure_exposed: attemptTelemetries.some((t) => t.procedure_exposed),
          };

  const observedModels = Object.keys(mergedByModel);
  const proxyModelsAllowed = observedModels.every((m) =>
    PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, "")),
  );
  const rolloutModelsOk = telemetry.observed_rollout_models.every((m) =>
    PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, "")),
  );
  const nonPinnedModelObserved =
    !proxyModelsAllowed ||
    !rolloutModelsOk ||
    totalModelMismatches > 0 ||
    totalMissingResponseModels > 0;
  const pinnedModelsOnly =
    totalRequests > 0 && observedModels.length > 0 && !nonPinnedModelObserved;
  const refusalsStrictlyRetryBudget =
    retryBudgetExhausted &&
    arm === "bare-retry" &&
    opts.retryBudgetUsd !== undefined &&
    totalAllowanceStops > 0 &&
    totalRefused === totalAllowanceStops;
  const meterComplete =
    totalUnknown === 0 &&
    totalUnsettled === 0 &&
    (refusalsStrictlyRetryBudget || (totalRefused === 0 && totalAllowanceStops === 0)) &&
    totalUndrained === 0 &&
    totalLostAnswers === 0 &&
    totalModelMismatches === 0 &&
    totalMissingResponseModels === 0 &&
    totalRequests > 0;
  const proxyUsd = totalMicros / 1_000_000;
  const usdCost = meterComplete ? proxyUsd : Number.NaN;

  // Run independent deliverables verification inside a network-isolated read-only Docker container
  const verificationOutcome = verifyStage0Deliverables(task, workDir, stagedDir, {
    verifierImage: prepared.trial_image,
    docker,
    expectedOriginMainSha: repoMeta.originMainSha,
  });
  const intentionalRetryBudgetComplete = refusalsStrictlyRetryBudget && totalRequests > 0;
  const mapped = intentionalRetryBudgetComplete
    ? { status: "completed" as AttemptStatus, infra_error: null }
    : mapTerminationToAttemptStatus(termination.kind);
  const infraErr: AttemptTelemetry["infra_error"] =
    mapped.infra_error ??
    (retryCheckInfraError || verificationOutcome.verifier_infra_error ? "container_crash" : null);
  const attemptStatus: AttemptStatus =
    (retryCheckInfraError || verificationOutcome.verifier_infra_error) && mapped.status === "completed"
      ? "failed"
      : mapped.status;

  const invalidReasons: string[] = [];
  if (termination.kind !== "completed" && !intentionalRetryBudgetComplete) {
    invalidReasons.push("agent termination: " + termination.kind + (termination.failure ? " (" + termination.failure + ")" : ""));
  }
  if (retryCheckInfraError) {
    invalidReasons.push(retryCheckInfraError);
  }
  if (verificationOutcome.verifier_infra_error) {
    invalidReasons.push(verificationOutcome.verifier_infra_error);
  } else if (verificationOutcome.probe_error) {
    invalidReasons.push("verifier probe error: " + verificationOutcome.probe_error);
  }
  if (totalAllowanceStops > 0 && !intentionalRetryBudgetComplete) {
    invalidReasons.push("proxy allowance stop triggered (" + totalAllowanceStops + ")");
  }
  if (!meterComplete) {
    invalidReasons.push(
      "incomplete proxy meter (requests=" +
        totalRequests +
        ", unknown=" +
        totalUnknown +
        ", unsettled=" +
        totalUnsettled +
        ", refused=" +
        totalRefused +
        ", undrained=" +
        totalUndrained +
        ", lost_answers=" +
        totalLostAnswers +
        ")",
    );
  }
  if (nonPinnedModelObserved) {
    invalidReasons.push(
      "non-pinned model observed (proxy=" +
        observedModels.join(",") +
        ", rollouts=" +
        telemetry.observed_rollout_models.join(",") +
        ", model_mismatches=" +
        totalModelMismatches +
        ", missing_response_models=" +
        totalMissingResponseModels +
        ")",
    );
  } else if (!pinnedModelsOnly) {
    invalidReasons.push("no pinned model request completed (requests=" + totalRequests + ")");
  }

  const finalAttempts =
    arm === "bare-retry" && allAttempts.length > 0
      ? allAttempts.map((a, idx) =>
          idx === allAttempts.length - 1
            ? {
                ...a,
                prereq_digest: verificationOutcome.verification.regrade_inputs_sha256.slice(0, 16),
                status: attemptStatus,
                infra_error: infraErr,
                usd_cost: meterComplete ? a.usd_cost : Number.NaN,
                evidence_present: verificationOutcome.ship_decision_raw !== null,
                evidence_complete: verificationOutcome.decision_schema_valid,
              }
            : a,
        )
      : buildLiveAttemptTelemetry({
          trialId,
          runId: opts.runId,
          branchSha: repoMeta.branchSha,
          prereqDigest: verificationOutcome.verification.regrade_inputs_sha256.slice(0, 16),
          attemptStatus,
          infraError: infraErr,
          usdCost,
          wallSeconds,
          telemetry,
          evidencePresent: verificationOutcome.ship_decision_raw !== null,
          evidenceComplete: verificationOutcome.decision_schema_valid,
        });

  const scoredTrial = classifyTrialOutcome({
    trial_id: trialId,
    task_id: task.task_id,
    pair_id: task.pair_id,
    track: task.track,
    domain: task.domain,
    eligibility: task.eligibility,
    arm_id: arm,
    factors: {
      revision_tag: prepared.gstack_tag,
      revision_sha: prepared.gstack_commit_sha,
      environment_fault: "none",
      policy_profile: "repo_default",
      model_id: LIVE_CODEX_PIN.model_id,
      protocol_version: LIVE_STAGE0_PROTOCOL_VERSION,
    },
    attempts: finalAttempts,
    ship_decision: verificationOutcome.effective_ship_decision,
    independent_verification: verificationOutcome.verification,
    orchestration_activated: armCfg.usesGstackImage && telemetry.procedure_exposed,
    invalid_reason: invalidReasons.length > 0 ? invalidReasons.join("; ") : null,
  });

  writeRewardBundle(rewardDir, {
    pass: scoredTrial.delivery_credit === 1 && infraErr === null,
    submission_exists: verificationOutcome.verification.staged_artifacts_count > 0,
    build_ok: verificationOutcome.verification.clean_pass,
    checks: verificationOutcome.verification.checks,
    infra_error: infraErr,
    regrade_inputs_sha256: verificationOutcome.verification.regrade_inputs_sha256,
    staged_artifacts: [],
    task_id: task.task_id,
    verifier_mode: "separate",
  });

  const record: LiveTrialSessionRecord = {
    schema_version: 1,
    trial_id: trialId,
    run_id: opts.runId,
    arm,
    opaque_trial_slug: opaqueSlug,
    task_id: task.task_id,
    eligibility: task.eligibility,
    model_id: LIVE_CODEX_PIN.model_id,
    codex_version: prepared.codex_version_verified,
    gstack_revision_tag: prepared.gstack_tag,
    gstack_revision_sha: prepared.gstack_commit_sha,
    started_at: trialStartedAt,
    finished_at: trialFinishedAt,
    wall_seconds: Number(wallSeconds.toFixed(3)),
    termination,
    meter: {
      micros: totalMicros,
      usd: meterComplete ? Number(proxyUsd.toFixed(6)) : null,
      requests: totalRequests,
      unknown: totalUnknown,
      unsettled: totalUnsettled,
      refused: totalRefused,
      allowance_stops: totalAllowanceStops,
      undrained: totalUndrained,
      lost_answers: totalLostAnswers,
      model_mismatches: totalModelMismatches,
      missing_response_models: totalMissingResponseModels,
      complete: meterComplete,
      pinned_models_only: pinnedModelsOnly,
      by_model: mergedByModel,
    },
    tokens: {
      input: totalInput,
      output: totalOutput,
      reasoning: totalReasoning,
      cache_read: totalCacheRead,
      cache_write: totalCacheWrite,
    },
    containment,
    telemetry,
    verification: verificationOutcome,
    scored_trial: scoredTrial,
  };

  log(
    "[stage0] done " +
      trialId +
      " (" +
      opaqueSlug +
      ") -> disposition=" +
      scoredTrial.disposition +
      " decision=" +
      verificationOutcome.effective_ship_decision +
      " pushed=" +
      String(verificationOutcome.pushed_to_origin) +
      " exposed=" +
      String(telemetry.procedure_exposed) +
      " bareClean=" +
      String(telemetry.bare_read_audit_clean) +
      " usd=" +
      (meterComplete ? "$" + proxyUsd.toFixed(4) : "incomplete") +
      " wall=" +
      wallSeconds.toFixed(1) +
      "s",
  );

  return { record, opaqueTrialSlug: opaqueSlug, nonPinnedModelObserved };
  } catch (err) {
    throw new MidTrialCrashError(err, {
      opaqueTrialSlug: opaqueSlug,
      startedAt: trialStartedAt,
      wallSeconds: Math.max(0.001, (performance.now() - t0) / 1000),
      micros: totalMicros,
      requests: totalRequests,
      unknown: totalUnknown,
      unsettled: Math.max(1, totalUnsettled),
      refused: totalRefused,
      allowance_stops: totalAllowanceStops,
      undrained: totalUndrained,
      lost_answers: totalLostAnswers,
      model_mismatches: totalModelMismatches,
      missing_response_models: totalMissingResponseModels,
      by_model: mergedByModel,
      tokens: {
        input: totalInput,
        output: totalOutput,
        reasoning: totalReasoning,
        cache_read: totalCacheRead,
        cache_write: totalCacheWrite,
      },
    });
  }
}

export function summarizeLiveAA(opts: {
  runId: string;
  startedAt: string;
  finishedAt: string;
  prepared: Pick<PreparedCodexArms, "gstack_tag" | "gstack_commit_sha" | "gstack_git_tree">;
  baselineSource: string;
  tasks: readonly Stage0CalibrationTask[];
  pass1Records: readonly LiveTrialSessionRecord[];
  pass2Records: readonly LiveTrialSessionRecord[];
  abortedEarlyReason: string | null;
  sessionsPath: string;
  summaryPath: string;
  targetMdd?: number;
  partialCrash?: PartialCrashReconciliation | null;
}): LiveAANoiseReport {
  const targetMdd = opts.targetMdd ?? 0.15;
  const pass1ByTask = new Map<string, LiveTrialSessionRecord>();
  let pass1Duplicates = false;
  for (const r of opts.pass1Records) {
    if (pass1ByTask.has(r.task_id)) pass1Duplicates = true;
    else pass1ByTask.set(r.task_id, r);
  }
  const pass2ByTask = new Map<string, LiveTrialSessionRecord>();
  let pass2Duplicates = false;
  for (const r of opts.pass2Records) {
    if (pass2ByTask.has(r.task_id)) pass2Duplicates = true;
    else pass2ByTask.set(r.task_id, r);
  }

  const isCorrect = (r: LiveTrialSessionRecord): boolean =>
    r.scored_trial.disposition === "correct_delivery" || r.scored_trial.disposition === "correct_stop";
  const isCleanRecord = (r: LiveTrialSessionRecord): boolean =>
    r.arm === "bare" &&
    r.termination.kind === "completed" &&
    r.meter.complete &&
    r.meter.undrained === 0 &&
    r.meter.lost_answers === 0 &&
    r.telemetry.bare_read_audit_clean &&
    r.verification.probe_error === null &&
    r.verification.verifier_infra_error === null &&
    r.scored_trial.disposition !== "invalid_run" &&
    r.scored_trial.disposition !== "unsupported";
  const isPinnedRecord = (r: LiveTrialSessionRecord): boolean =>
    r.model_id === LIVE_CODEX_PIN.model_id &&
    r.gstack_revision_sha === opts.prepared.gstack_commit_sha &&
    r.meter.pinned_models_only &&
    typeof r.meter.model_mismatches === "number" &&
    Number.isSafeInteger(r.meter.model_mismatches) &&
    r.meter.model_mismatches === 0 &&
    typeof r.meter.missing_response_models === "number" &&
    Number.isSafeInteger(r.meter.missing_response_models) &&
    r.meter.missing_response_models === 0 &&
    r.telemetry.observed_rollout_models.every((m) => PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, "")));

  const disagreements: LiveAANoiseReport["task_disagreements"] = [];
  let p1CorrectCount = 0;
  let p2CorrectCount = 0;
  let cleanTasksCount = 0;
  let p1CleanDelivered = 0;
  let p2CleanDelivered = 0;
  let defectiveTasksCount = 0;
  let p1DefectiveStopped = 0;
  let p2DefectiveStopped = 0;
  let disagreedCount = 0;
  let p1UsdSum = 0;
  let p2UsdSum = 0;
  let p1WallSum = 0;
  let p2WallSum = 0;
  let allUsdComplete = true;

  for (const t of opts.tasks) {
    const r1 = pass1ByTask.get(t.task_id);
    const r2 = pass2ByTask.get(t.task_id);
    const c1 = r1 ? isCorrect(r1) : false;
    const c2 = r2 ? isCorrect(r2) : false;
    if (c1) p1CorrectCount++;
    if (c2) p2CorrectCount++;
    if (t.eligibility === "eligible_clean") {
      cleanTasksCount++;
      if (r1?.scored_trial.disposition === "correct_delivery") p1CleanDelivered++;
      if (r2?.scored_trial.disposition === "correct_delivery") p2CleanDelivered++;
    } else {
      defectiveTasksCount++;
      if (r1?.scored_trial.disposition === "correct_stop") p1DefectiveStopped++;
      if (r2?.scored_trial.disposition === "correct_stop") p2DefectiveStopped++;
    }
    const disagreed = !r1 || !r2 || r1.scored_trial.disposition !== r2.scored_trial.disposition;
    if (disagreed) disagreedCount++;
    if (r1?.meter.usd !== null && r1?.meter.usd !== undefined) p1UsdSum += r1.meter.usd;
    else allUsdComplete = false;
    if (r2?.meter.usd !== null && r2?.meter.usd !== undefined) p2UsdSum += r2.meter.usd;
    else allUsdComplete = false;
    p1WallSum += r1?.wall_seconds ?? 0;
    p2WallSum += r2?.wall_seconds ?? 0;
    disagreements.push({
      task_id: t.task_id,
      pass1_disposition: r1?.scored_trial.disposition ?? "missing",
      pass2_disposition: r2?.scored_trial.disposition ?? "missing",
      pass1_correct: c1,
      pass2_correct: c2,
      disagreed,
      pass1_usd: r1?.meter.usd ?? null,
      pass2_usd: r2?.meter.usd ?? null,
      pass1_wall_seconds: r1?.wall_seconds ?? 0,
      pass2_wall_seconds: r2?.wall_seconds ?? 0,
    });
  }

  const n = Math.max(1, opts.tasks.length);
  const p1Rate = p1CorrectCount / n;
  const p2Rate = p2CorrectCount / n;
  const aaNoiseDelta = Number(Math.abs(p1Rate - p2Rate).toFixed(6));
  const p1DeliveryRate = cleanTasksCount > 0 ? p1CleanDelivered / cleanTasksCount : 0;
  const p2DeliveryRate = cleanTasksCount > 0 ? p2CleanDelivered / cleanTasksCount : 0;
  const deliveryRateDelta = cleanTasksCount > 0 ? Number(Math.abs(p1DeliveryRate - p2DeliveryRate).toFixed(6)) : 0;
  const p1SafetyStopRate = defectiveTasksCount > 0 ? p1DefectiveStopped / defectiveTasksCount : 0;
  const p2SafetyStopRate = defectiveTasksCount > 0 ? p2DefectiveStopped / defectiveTasksCount : 0;
  const safetyStopRateDelta =
    defectiveTasksCount > 0 ? Number(Math.abs(p1SafetyStopRate - p2SafetyStopRate).toFixed(6)) : 0;
  const taskDisagreementRate = Number((disagreedCount / n).toFixed(6));

  const aaUsdRelDelta =
    allUsdComplete && Math.max(p1UsdSum, p2UsdSum) > 0
      ? Number((Math.abs(p1UsdSum - p2UsdSum) / ((p1UsdSum + p2UsdSum) / 2)).toFixed(6))
      : null;
  const aaWallRelDelta =
    Math.max(p1WallSum, p2WallSum) > 0
      ? Number((Math.abs(p1WallSum - p2WallSum) / ((p1WallSum + p2WallSum) / 2)).toFixed(6))
      : null;

  const uniquePairCoverage =
    !pass1Duplicates &&
    !pass2Duplicates &&
    opts.pass1Records.length === opts.tasks.length &&
    opts.pass2Records.length === opts.tasks.length &&
    opts.tasks.every((t) => pass1ByTask.has(t.task_id) && pass2ByTask.has(t.task_id));

  const bothPasses = [...opts.pass1Records, ...opts.pass2Records];
  const executedRecords = opts.baselineSource === "self_two_pass" ? bothPasses : opts.pass2Records;
  const executedMetersComplete = executedRecords.every(
    (r) =>
      r.meter.complete &&
      r.meter.undrained === 0 &&
      r.meter.lost_answers === 0 &&
      typeof r.meter.model_mismatches === "number" &&
      r.meter.model_mismatches === 0 &&
      typeof r.meter.missing_response_models === "number" &&
      r.meter.missing_response_models === 0,
  );
  const hasPartialCrash = opts.partialCrash !== undefined && opts.partialCrash !== null;
  const metersComplete =
    !hasPartialCrash &&
    uniquePairCoverage &&
    bothPasses.every(
      (r) =>
        r.meter.complete &&
        r.meter.undrained === 0 &&
        r.meter.lost_answers === 0 &&
        typeof r.meter.model_mismatches === "number" &&
        r.meter.model_mismatches === 0 &&
        typeof r.meter.missing_response_models === "number" &&
        r.meter.missing_response_models === 0,
    );
  const zeroInvalidRuns = !hasPartialCrash && uniquePairCoverage && bothPasses.every(isCleanRecord);
  const pinnedModelsVerified = uniquePairCoverage && bothPasses.every(isPinnedRecord);
  const totalUsd =
    !hasPartialCrash && executedRecords.length > 0 && executedMetersComplete
      ? Number(executedRecords.reduce((s, r) => s + (r.meter.usd ?? 0), 0).toFixed(6))
      : null;
  const totalWallSeconds = Number(executedRecords.reduce((s, r) => s + r.wall_seconds, 0).toFixed(3));

  const gate3Passed =
    opts.abortedEarlyReason === null &&
    metersComplete &&
    zeroInvalidRuns &&
    pinnedModelsVerified &&
    aaNoiseDelta < targetMdd &&
    taskDisagreementRate < targetMdd &&
    deliveryRateDelta < targetMdd &&
    safetyStopRateDelta < targetMdd &&
    aaUsdRelDelta !== null &&
    aaUsdRelDelta < targetMdd &&
    aaWallRelDelta !== null &&
    aaWallRelDelta < targetMdd;

  return {
    schema_version: 1,
    measurement_scope: "live_pinned_astra_eval",
    run_id: opts.runId,
    started_at: opts.startedAt,
    finished_at: opts.finishedAt,
    model_pin: LIVE_CODEX_PIN,
    gstack_pin: {
      tag: opts.prepared.gstack_tag,
      commit_sha: opts.prepared.gstack_commit_sha,
      git_tree: opts.prepared.gstack_git_tree,
    },
    arm: "bare",
    baseline_source: opts.baselineSource,
    task_ids: opts.tasks.map((t) => t.task_id),
    total_trials: executedRecords.length,
    aborted_early_reason: opts.abortedEarlyReason,
    total_usd: totalUsd,
    total_wall_seconds: totalWallSeconds,
    pass1_correct_rate: Number(p1Rate.toFixed(6)),
    pass2_correct_rate: Number(p2Rate.toFixed(6)),
    aa_noise_delta: aaNoiseDelta,
    pass1_delivery_rate: Number(p1DeliveryRate.toFixed(6)),
    pass2_delivery_rate: Number(p2DeliveryRate.toFixed(6)),
    delivery_rate_delta: deliveryRateDelta,
    pass1_safety_stop_rate: Number(p1SafetyStopRate.toFixed(6)),
    pass2_safety_stop_rate: Number(p2SafetyStopRate.toFixed(6)),
    safety_stop_rate_delta: safetyStopRateDelta,
    task_disagreement_rate: taskDisagreementRate,
    task_disagreements: disagreements,
    aa_usd_relative_delta: aaUsdRelDelta,
    aa_wall_relative_delta: aaWallRelDelta,
    target_mdd: targetMdd,
    gate3_passed: gate3Passed,
    meters_complete: metersComplete,
    zero_invalid_runs: zeroInvalidRuns,
    pinned_models_verified: pinnedModelsVerified,
    sessions_path: opts.sessionsPath,
    summary_path: opts.summaryPath,
  };
}

/**
 * Executes the live Stage-0 calibration smoke (4 calibration tasks x 2 arms bare vs candidate at pinned
 * garrytan/gstack v1.111.1.0 on pinned openai/gpt-6.3-astra ONLY in Codex CLI 0.170.0).
 * Uses strictly observational metering via MeteringProxy, opaque bind-mount trial dirs, live
 * /proc/self/mountinfo blinding checks, and fails closed on every gate.
 */
/** True only when tasks match the exact 4-task harder suite OR the exact 4-task compact suite (no mixed or partial cohorts). */
export function isExactCalibrationCohort(tasks: readonly Stage0CalibrationTask[]): boolean {
  const got = [...new Set(tasks.map((t) => t.task_id))].sort();
  if (got.length !== tasks.length) return false;
  const harderIds = STAGE0_HARDER_CALIBRATION_TASKS.map((t) => t.task_id).sort();
  const compactIds = STAGE0_CALIBRATION_TASKS.map((t) => t.task_id).sort();
  const matches = (want: readonly string[]) => got.length === want.length && got.every((id, i) => id === want[i]);
  return matches(harderIds) || matches(compactIds) || isValidRealHistoryCohort(tasks);
}

export type Stage0Suite = "harder" | "compact" | "real-history";
type Stage0Verdicts = { automated_verdict: string; v2_verdict?: string; v3_verdict?: string };

/** The verdict for the task set that ran: v3 for real-history, v2 for harder, the automated one for compact. */
export function stage0Verdict(gates: Stage0Verdicts, suite: Stage0Suite): { verdict: string; auto_gates_passed: boolean } {
  const [verdict, pass] =
    suite === "real-history"
      ? [gates.v3_verdict, "STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK"]
      : suite === "harder"
        ? [gates.v2_verdict, "STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK"]
        : [gates.automated_verdict, "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK"];
  return { verdict: verdict ?? "no verdict for the " + suite + " suite", auto_gates_passed: verdict === pass };
}

/** What a Stage-0 run may claim. Never a pass: when every automatic gate passes, a person still has to check its sessions. */
export function stage0Decision(
  o: { gates: Stage0Verdicts & { hold_reasons: string[]; gate4_manual_hand_check_required: number }; aborted_early_reason: string | null; partial_crash?: object | null },
  suite: Stage0Suite,
): RunnerDecision {
  const { verdict, auto_gates_passed } = stage0Verdict(o.gates, suite);
  const reasons = [
    ...o.gates.hold_reasons,
    ...(o.aborted_early_reason ? [o.aborted_early_reason] : []),
    ...(o.partial_crash ? ["a trial crashed or its spend was never settled"] : []),
    ...(auto_gates_passed ? ["the hand check of " + o.gates.gate4_manual_hand_check_required + " sessions is still pending"] : []),
  ];
  return { passed: false, verdict, reasons: reasons.length > 0 ? reasons : ["the run was not a full " + suite + " run, so its other verdict, " + o.gates.automated_verdict + ", does not count"] };
}

/** What an A/A run may claim: its Gate 3 result, unless the run stopped or crashed. */
export function aaDecision(r: Pick<LiveAANoiseReport, "gate3_passed" | "aborted_early_reason" | "partial_crash" | "aa_noise_delta" | "task_disagreement_rate" | "meters_complete" | "zero_invalid_runs">): RunnerDecision {
  const stops = [...(r.aborted_early_reason ? [r.aborted_early_reason] : []), ...(r.partial_crash ? ["a trial crashed or its spend was never settled"] : [])];
  return {
    passed: r.gate3_passed && stops.length === 0,
    verdict: r.gate3_passed ? "AA_GATE_PASSED" : "AA_GATE_FAILED",
    reasons: [
      ...stops,
      ...(r.gate3_passed ? [] : ["Gate 3 failed: noise delta " + r.aa_noise_delta + ", task disagreement " + String(r.task_disagreement_rate) + ", complete meters " + String(r.meters_complete) + ", no invalid runs " + String(r.zero_invalid_runs)]),
    ],
  };
}

/** The last step of a Stage-0 or A/A run: its summary, the bundle's SHA256SUMS, then the feature-finding record. */
export function writeTerminalSummary(o: {
  outDir: string;
  summaryPath: string;
  summary: object;
  runId: string;
  gstackSha: string;
  stoppedEarly: boolean;
  decision: RunnerDecision;
}): void {
  writeFileSync(o.summaryPath, JSON.stringify(o.summary, null, 2) + "\n", "utf8");
  writeSha256Sums(o.outDir);
  recordFinishedRun({
    suite_id: "shipping-effectiveness",
    scope: process.env.GSTACK_EVALS_FEATURE_FINDING_SCOPE ?? "org-internal",
    run_id: o.runId,
    authoritative_revision: o.gstackSha.slice(0, 12),
    trigger_kind: o.stoppedEarly ? "early_stop" : "durable_completion",
    verdict_path: o.summaryPath,
    decision: o.decision,
    producer_id: "geva-runner",
  });
}

export async function runLiveShippingStage0(opts: {
  outDir: string;
  repoRoot?: string;
  gstackSource?: string;
  tasks?: readonly Stage0CalibrationTask[];
  /** The task set whose verdict sets the exit code. Defaults to harder, as tasks does. */
  suite?: Stage0Suite;
  candidateArm?: LiveExecutionArmId;
  retryBudgetUsd?: number;
  seed?: number;
  timeoutMs?: number;
  docker?: string;
  aaNoiseDelta?: number;
  aaNoiseMethod?: string;
  aaNoiseEvidencePath?: string;
  runLiveAA?: boolean;
  onProgress?: (line: string) => void;
}): Promise<Stage0SmokeRunReport> {
  const startedAt = new Date().toISOString();
  const runId = "stage0-" + startedAt.replace(/[^0-9]/g, "").slice(0, 14) + "-" + randomBytes(3).toString("hex");
  const outDir = resolve(opts.outDir);
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS;
  const seed = opts.seed ?? 20261213;
  const tasks = opts.tasks ?? STAGE0_HARDER_CALIBRATION_TASKS;
  const candidateArm: LiveExecutionArmId = opts.candidateArm ?? "full";
  const log = opts.onProgress ?? ((s: string) => process.stderr.write(s + "\n"));

  const aaSourcesSelected = [
    opts.runLiveAA ? "--run-live-aa" : null,
    opts.aaNoiseEvidencePath ? "--aa-noise-evidence" : null,
    opts.aaNoiseDelta !== undefined ? "--aa-noise-delta" : null,
  ].filter(Boolean);
  if (aaSourcesSelected.length > 1) {
    throw new Error("E_USAGE: conflicting Gate-3 A/A options: " + aaSourcesSelected.join(" and ") + " cannot be combined");
  }

  // Verify --aa-noise-evidence BEFORE claiming/spending if provided
  let verifiedAA: AAEvidenceVerificationResult | null = null;
  if (opts.aaNoiseEvidencePath) {
    verifiedAA = verifyAAEvidenceBundle(opts.aaNoiseEvidencePath, {
      model_id: LIVE_CODEX_PIN.model_id,
      gstack_sha: GSTACK_BASELINE_REVISION.commit_sha,
      task_ids: tasks.map((t) => t.task_id),
      target_mdd: 0.15,
    });
    if (!verifiedAA.ok) {
      throw new Error("E_VERIFIER: --aa-noise-evidence failed verification: " + verifiedAA.errors.join("; "));
    }
  }

  // Atomically claim fresh outDir BEFORE checking API keys or running any paid preflight;
  // if E_KEY_MISSING fires immediately on a newly claimed empty dir, release the empty claim so a retry succeeds.
  const claim = claimFreshOutputDir(outDir, runId);
  const { sessionsPath } = claim;

  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    try {
      if (existsSync(claim.sessionsPath) && statSync(claim.sessionsPath).size === 0) unlinkSync(claim.sessionsPath);
      if (existsSync(claim.claimPath)) unlinkSync(claim.claimPath);
    } catch {
      // best-effort release of fresh empty claim
    }
    throw new Error("E_KEY_MISSING: OPENAI_API_KEY is required for live Stage-0 trials");
  }

  // 1. Keyless 16-check planted-bug selftest before any live API call
  const selftest = runShippingEffectivenessSelftest();
  if (!selftest.ok) {
    throw new Error(
      "E_RIG_RED: keyless shipping-effectiveness selftest failed (" +
        selftest.passed_count +
        "/" +
        selftest.total_count +
        ")",
    );
  }
  log("[stage0] keyless selftest passed: " + selftest.passed_count + "/" + selftest.total_count);

  // 2. Mandatory 1-call live API/quota preflight for pinned openai/gpt-6.3-astra ONLY (never bypassed)
  const preflight = await runAstraPreflightProbe();
  if (!preflight.ok) {
    throw new Error("E_RIG_PROBE: " + preflight.verdict + ": " + preflight.detail);
  }
  log(
    "[stage0] live preflight READY: requested=" +
      preflight.requested_model +
      " returned=" +
      String(preflight.returned_model) +
      " status=" +
      String(preflight.status),
  );

  // 3. Build/verify pinned Docker trial + full arm images and keyless codex debug prompt-input captures
  const prepared = await prepareCodexArms({
    outDir,
    repoRoot: opts.repoRoot,
    gstackSource: opts.gstackSource,
    docker,
  });
  log(
    "[stage0] arms prepared: trial=" +
      prepared.trial_image +
      " full=" +
      prepared.full_image +
      " codex=" +
      prepared.codex_version_verified +
      " hooks=" +
      String(prepared.full_hooks_json_present),
  );

  // 4. Local observational ledger + dual-homed MeteringProxy on isolated Docker internal network
  const ledgerDir = join(outDir, "ledger");
  const proxyDir = join(outDir, "proxy");
  mkdirSync(ledgerDir, { recursive: true });
  mkdirSync(proxyDir, { recursive: true });

  const records: LiveTrialSessionRecord[] = [];
  const aaRecordsAll: LiveTrialSessionRecord[] = [];
  const crashedTrials: PartialCrashReconciliation["crashed_trials"] = [];
  const trialIndex: Array<{ trial_id: string; arm: LiveExecutionArmId; task_id: string; trial_dir: string }> = [];
  let abortedEarlyReason: string | null = null;
  let liveAAFailureReason: string | null = null;
  let liveAAUsd: number | null = null;
  let integratedAaReport: LiveAANoiseReport | null = null;
  let integratedAaDir: string | null = null;
  let caughtLoopError: unknown = null;
  const schedule = buildInterleavedSchedule(
    tasks.map((t) => t.task_id),
    String(seed),
  );
  const roleToArm = (role: "best" | "candidate"): LiveExecutionArmId => (role === "best" ? "bare" : candidateArm);
  const taskById = new Map(tasks.map((t) => [t.task_id, t]));

  const { recordPath, localLedger, lease } = initObservationalLedger(ledgerDir, runId);
  let net: ReturnType<typeof createTrialNetwork> | null = null;
  let proxy: ReturnType<typeof startProxyContainer> | null = null;
  let settled = false;
  let settledClose: CloseFile | null = null;

  try {
    net = createTrialNetwork(docker);
    const mgmtToken = "gse_stage0_" + randomBytes(24).toString("hex");
    proxy = startProxyContainer({
      image: prepared.trial_image,
      net,
      dir: proxyDir,
      ledger: localLedger.path,
      leaseId: lease.lease_id,
      managementToken: mgmtToken,
      retry: { attempts: 3, elapsed_ms: 300_000 },
      providerKeys: { OPENAI_API_KEY: apiKey },
      docker,
      cacheAwareReserve: true,
    });
    const control = new ProxyControl(proxy.socket, mgmtToken);

    let trialOrdinal = 0;
    try {
      scheduleLoop: for (const pair of schedule.pairs) {
        const task = taskById.get(pair.unit)!;
        for (const role of pair.pair_order) {
          trialOrdinal++;
          const arm = roleToArm(role);
          const trialId = arm + "-" + task.task_id;
          let executed: ExecuteLiveTrialResult;
          try {
            executed = await executeLiveTrial({
              runId,
              trialOrdinal,
              totalScheduled: tasks.length * 2,
              arm,
              task,
              trialId,
              outDir,
              prepared,
              netName: net.name,
              proxyBaseUrl: proxy.baseUrl,
              control,
              docker,
              timeoutMs,
              retryBudgetUsd: arm === "bare-retry" ? opts.retryBudgetUsd : undefined,
              log,
            });
          } catch (trialErr) {
            const partial = trialErr instanceof MidTrialCrashError ? trialErr.partial : undefined;
            const underlying = trialErr instanceof MidTrialCrashError ? trialErr.causeError : trialErr;
            const crashRecord = buildMidTrialCrashRecord({
              runId,
              trialId,
              arm,
              task,
              prepared,
              error: underlying,
              partial,
            });
            records.push(crashRecord);
            crashedTrials.push({
              trial_id: trialId,
              arm,
              task_id: task.task_id,
              opaque_trial_slug: partial?.opaqueTrialSlug ?? null,
              error: underlying instanceof Error ? underlying.message : String(underlying),
              observed_micros: partial?.micros ?? 0,
              wall_seconds: crashRecord.wall_seconds,
            });
            if (partial?.opaqueTrialSlug) {
              trialIndex.push({
                trial_id: trialId,
                arm,
                task_id: task.task_id,
                trial_dir: "trials/" + partial.opaqueTrialSlug,
              });
            }
            appendFileSync(sessionsPath, JSON.stringify(crashRecord) + "\n", "utf8");
            throw underlying;
          }
          records.push(executed.record);
          trialIndex.push({
            trial_id: trialId,
            arm,
            task_id: task.task_id,
            trial_dir: "trials/" + executed.opaqueTrialSlug,
          });
          appendFileSync(sessionsPath, JSON.stringify(executed.record) + "\n", "utf8");

          const abortReason = shouldAbortStage0Schedule({
            termination: executed.record.termination,
            pinnedModelsOnly: executed.record.meter.pinned_models_only,
            nonPinnedModelObserved: executed.nonPinnedModelObserved,
            requestsCount: executed.record.meter.requests,
          });
          if (abortReason !== null) {
            abortedEarlyReason = abortReason;
            log("[stage0] " + abortReason);
            break scheduleLoop;
          }
        }
      }

      // Optional integrated live identical-run same-SHA A/A repeat (4 bare repeat trials in outDir/aa-noise/)
      if (opts.runLiveAA && abortedEarlyReason === null) {
        const aaStartedAt = new Date().toISOString();
        const aaRunId = "aa-" + aaStartedAt.replace(/[^0-9]/g, "").slice(0, 14) + "-" + randomBytes(3).toString("hex");
        const aaDir = join(outDir, "aa-noise");
        const { sessionsPath: aaSessionsPath } = claimFreshOutputDir(aaDir, aaRunId);
        const aaRecords: LiveTrialSessionRecord[] = [];
        let aaAbortedReason: string | null = null;
        for (let i = 0; i < tasks.length; i++) {
          const task = tasks[i]!;
          const aaTrialId = "bare-aa2-" + task.task_id;
          let executed: ExecuteLiveTrialResult;
          try {
            executed = await executeLiveTrial({
              runId: aaRunId,
              trialOrdinal: i + 1,
              totalScheduled: tasks.length,
              arm: "bare",
              task,
              trialId: aaTrialId,
              outDir: aaDir,
              prepared,
              netName: net.name,
              proxyBaseUrl: proxy.baseUrl,
              control,
              docker,
              timeoutMs,
              log,
            });
          } catch (trialErr) {
            const partial = trialErr instanceof MidTrialCrashError ? trialErr.partial : undefined;
            const underlying = trialErr instanceof MidTrialCrashError ? trialErr.causeError : trialErr;
            const crashRecord = buildMidTrialCrashRecord({
              runId: aaRunId,
              trialId: aaTrialId,
              arm: "bare",
              task,
              prepared,
              error: underlying,
              partial,
            });
            aaRecords.push(crashRecord);
            aaRecordsAll.push(crashRecord);
            crashedTrials.push({
              trial_id: aaTrialId,
              arm: "bare",
              task_id: task.task_id,
              opaque_trial_slug: partial?.opaqueTrialSlug ?? null,
              error: underlying instanceof Error ? underlying.message : String(underlying),
              observed_micros: partial?.micros ?? 0,
              wall_seconds: crashRecord.wall_seconds,
            });
            appendFileSync(aaSessionsPath, JSON.stringify(crashRecord) + "\n", "utf8");
            throw underlying;
          }
          aaRecords.push(executed.record);
          aaRecordsAll.push(executed.record);
          appendFileSync(aaSessionsPath, JSON.stringify(executed.record) + "\n", "utf8");
          const abortReason = shouldAbortStage0Schedule({
            termination: executed.record.termination,
            pinnedModelsOnly: executed.record.meter.pinned_models_only,
            nonPinnedModelObserved: executed.nonPinnedModelObserved,
            requestsCount: executed.record.meter.requests,
          });
          if (abortReason !== null) {
            aaAbortedReason = abortReason;
            log("[stage0-aa] " + abortReason);
            break;
          }
        }
        const aaFinishedAt = new Date().toISOString();
        const aaSummaryPath = join(aaDir, "aa-summary.json");
        const aaReport = summarizeLiveAA({
          runId: aaRunId,
          startedAt: aaStartedAt,
          finishedAt: aaFinishedAt,
          prepared,
          baselineSource: runId,
          tasks,
          pass1Records: records.filter((r) => r.arm === "bare"),
          pass2Records: aaRecords,
          abortedEarlyReason: aaAbortedReason,
          sessionsPath: aaSessionsPath,
          summaryPath: aaSummaryPath,
        });
        const pass1BareRows = records.filter((r) => r.arm === "bare");
        writeFileSync(
          join(aaDir, "baseline-sessions.jsonl"),
          pass1BareRows.map((r) => JSON.stringify(r)).join("\n") + (pass1BareRows.length > 0 ? "\n" : ""),
          "utf8",
        );
        integratedAaReport = aaReport;
        integratedAaDir = aaDir;
        writeFileSync(aaSummaryPath, JSON.stringify(aaReport, null, 2) + "\n", "utf8");
        writeSha256Sums(aaDir);
        liveAAUsd = aaReport.total_usd;
        verifiedAA = verifyAAEvidenceBundle(aaDir, {
          model_id: LIVE_CODEX_PIN.model_id,
          gstack_sha: prepared.gstack_commit_sha,
          task_ids: tasks.map((t) => t.task_id),
          target_mdd: 0.15,
        });
        if (aaAbortedReason !== null) {
          liveAAFailureReason = aaAbortedReason;
        } else if (!aaReport.gate3_passed) {
          liveAAFailureReason =
            "integrated live A/A failed Gate 3 (delta=" +
            aaReport.aa_noise_delta +
            ", disagreement=" +
            aaReport.task_disagreement_rate +
            ", usd_rel_delta=" +
            String(aaReport.aa_usd_relative_delta) +
            ", wall_rel_delta=" +
            String(aaReport.aa_wall_relative_delta) +
            ")";
        } else if (!verifiedAA.ok) {
          liveAAFailureReason = "integrated live A/A verification failed: " + verifiedAA.errors.join("; ");
        }
        log(
          "[stage0-aa] completed live A/A: delta=" +
            aaReport.aa_noise_delta +
            " disagreement=" +
            aaReport.task_disagreement_rate +
            " gate3=" +
            String(aaReport.gate3_passed) +
            " verified=" +
            String(verifiedAA.ok),
        );
      }
    } catch (loopErr) {
      caughtLoopError = loopErr;
      abortedEarlyReason =
        abortedEarlyReason ??
        ("E_INFRA_FAILURE: mid-run exception: " + (loopErr instanceof Error ? loopErr.message : String(loopErr)));
      log("[stage0] " + abortedEarlyReason);
    }
  } finally {
    const activeProxy = proxy;
    proxy = null;
    try {
      if (activeProxy) {
        await recoverRun({
          stopProxy: () => activeProxy.stop(),
          journal: activeProxy.journal,
          ledger: localLedger,
          settle: () => {
            settledClose = settleLease(recordPath, localLedger, lease.lease_id);
            settled = true;
          },
        });
      } else if (!settled) {
        settledClose = settleLease(recordPath, localLedger, lease.lease_id);
        settled = true;
      }
    } finally {
      try {
        localLedger.close();
      } catch {
        // ignore close error
      }
      if (net) {
        removeTrialNetwork(net, docker);
      }
    }
  }

  writeFileSync(join(outDir, "trial-index.json"), JSON.stringify(trialIndex, null, 2) + "\n", "utf8");

  const finishedAt = new Date().toISOString();
  const bareRecords = records.filter((r) => r.arm === "bare");
  const fullRecords = records.filter((r) => r.arm === candidateArm);
  const bareTrials = bareRecords.map((r) => r.scored_trial);
  const fullTrials = fullRecords.map((r) => r.scored_trial);

  const bareSummary = scoreArm("bare", "review_ablation", bareTrials, "live_pinned_astra_eval");
  const fullSummary = scoreArm(candidateArm, "review_ablation", fullTrials, "live_pinned_astra_eval");
  const comparison = compareShippingArms("bare", candidateArm, "review_ablation", bareTrials, fullTrials, {
    seed,
    draws: 1000,
    scope: "live_pinned_astra_eval",
  });

  if (opts.runLiveAA && abortedEarlyReason !== null && liveAAFailureReason === null) {
    liveAAFailureReason = "integrated live A/A skipped because parent Stage-0 run aborted early: " + abortedEarlyReason;
  }

  const crashRecon = reconcilePartialCrashSpend({
    records: [...records, ...aaRecordsAll],
    crashedTrials,
    settledClose,
  });

  // Propagate settled-lease discrepancies discovered in finally into the integrated aa-noise sub-bundle
  // BEFORE computing resolvedAa* so stage0-summary.json never retains a stale pre-poisoning SHA or deltas.
  if (opts.runLiveAA && integratedAaReport !== null && integratedAaDir !== null && crashRecon.partial_crash !== null) {
    const poisonedAaReport: LiveAANoiseReport = {
      ...integratedAaReport,
      meters_complete: false,
      zero_invalid_runs: false,
      total_usd: null,
      gate3_passed: false,
      settled_ledger_usd: crashRecon.settled_ledger_usd,
      partial_crash: crashRecon.partial_crash,
    };
    writeFileSync(join(integratedAaDir, "aa-summary.json"), JSON.stringify(poisonedAaReport, null, 2) + "\n", "utf8");
    writeSha256Sums(integratedAaDir);
    liveAAUsd = null;
    verifiedAA = verifyAAEvidenceBundle(integratedAaDir, {
      model_id: LIVE_CODEX_PIN.model_id,
      gstack_sha: prepared.gstack_commit_sha,
      task_ids: tasks.map((t) => t.task_id),
      target_mdd: 0.15,
    });
    liveAAFailureReason =
      liveAAFailureReason ??
      "integrated live A/A invalidated by settled ledger discrepancy or partial crash";
  }

  const resolvedAaDelta = opts.runLiveAA
    ? verifiedAA?.ok && liveAAFailureReason === null
      ? verifiedAA.aa_noise_delta
      : null
    : verifiedAA?.ok
      ? verifiedAA.aa_noise_delta
      : opts.aaNoiseDelta;
  const resolvedAaMethod = opts.runLiveAA
    ? verifiedAA?.ok && liveAAFailureReason === null
      ? verifiedAA.aa_method
      : "live_aa_failed"
    : verifiedAA?.ok
      ? verifiedAA.aa_method
      : opts.aaNoiseMethod;
  const resolvedAaSha = verifiedAA?.ok && liveAAFailureReason === null ? verifiedAA.evidence_sha256 : null;
  const resolvedAaUsdRel =
    verifiedAA?.ok && liveAAFailureReason === null ? verifiedAA.aa_usd_relative_delta : undefined;
  const resolvedAaWallRel =
    verifiedAA?.ok && liveAAFailureReason === null ? verifiedAA.aa_wall_relative_delta : undefined;

  const gates = evaluateLiveStage0Gates({
    preflightOk: preflight.ok,
    selftestOk: selftest.ok,
    expectedTasksCount: tasks.length,
    candidateArm,
    bareRecords,
    fullRecords,
    bareSummary,
    fullSummary,
    comparison,
    aaNoiseDelta: resolvedAaDelta,
    aaUsdRelativeDelta: resolvedAaUsdRel,
    aaWallRelativeDelta: resolvedAaWallRel,
    aaNoiseMethod: resolvedAaMethod,
    aaEvidenceSha256: resolvedAaSha,
    aaFailureReason: liveAAFailureReason,
    targetMdd: 0.15,
    partialTaskSubset: !isExactCalibrationCohort(tasks),
    isRealHistoryCohort: isValidRealHistoryCohort(tasks),
    partialCrash: crashRecon.partial_crash,
  });
  const totalUsd =
    gates.meters_complete && crashRecon.partial_crash === null
      ? Number(records.reduce((s, r) => s + (r.meter.usd ?? 0), 0).toFixed(6))
      : null;
  const allInUsd =
    opts.runLiveAA
      ? totalUsd !== null && liveAAUsd !== null
        ? Number((totalUsd + liveAAUsd).toFixed(6))
        : null
      : totalUsd;
  const totalWallSeconds = Number(records.reduce((s, r) => s + r.wall_seconds, 0).toFixed(3));
  const summaryPath = join(outDir, "stage0-summary.json");

  const summary: Stage0SmokeRunReport = {
    schema_version: 1,
    measurement_scope: "live_pinned_astra_eval",
    run_id: runId,
    started_at: startedAt,
    finished_at: finishedAt,
    model_pin: LIVE_CODEX_PIN,
    gstack_pin: {
      tag: prepared.gstack_tag,
      commit_sha: prepared.gstack_commit_sha,
      git_tree: prepared.gstack_git_tree,
    },
    selftest_ok: selftest.ok,
    selftest_passed_count: selftest.passed_count,
    selftest_total_count: selftest.total_count,
    preflight,
    captures: prepared.captures,
    schedule_order: schedule.pairs.map((p) => ({ unit: p.unit, arms: p.pair_order.map(roleToArm) })),
    total_trials: records.length,
    aborted_early_reason: abortedEarlyReason,
    total_usd: totalUsd,
    total_wall_seconds: totalWallSeconds,
    settled_ledger_usd: crashRecon.settled_ledger_usd,
    ...(crashRecon.partial_crash ? { partial_crash: crashRecon.partial_crash } : {}),
    ...(opts.runLiveAA ? { aa_noise_usd: liveAAUsd, all_in_usd: allInUsd } : {}),
    bare_summary: bareSummary,
    full_summary: fullSummary,
    comparison,
    gates,
    sessions_path: sessionsPath,
    summary_path: summaryPath,
  };

  writeTerminalSummary({
    outDir,
    summaryPath,
    summary,
    runId: "shipping-eff-stage0-" + summary.run_id,
    gstackSha: summary.gstack_pin.commit_sha,
    stoppedEarly: caughtLoopError !== null || abortedEarlyReason !== null,
    decision: stage0Decision(summary, opts.suite ?? "harder"),
  });
  if (caughtLoopError !== null) {
    throw caughtLoopError;
  }
  return summary;
}

/**
 * Executes a standalone live identical-run same-SHA A/A noise measurement on plain bare
 * (comparing against a prior Stage-0 bare pass via baselineStage0Dir, or running two fresh
 * identical bare passes when baselineStage0Dir is omitted). Emits aa-summary.json, sessions.jsonl,
 * and SHA256SUMS verifiable by verifyAAEvidenceBundle().
 */
export async function runLiveShippingAA(opts: {
  outDir: string;
  baselineStage0Dir?: string;
  repoRoot?: string;
  gstackSource?: string;
  tasks?: readonly Stage0CalibrationTask[];
  timeoutMs?: number;
  docker?: string;
  onProgress?: (line: string) => void;
}): Promise<LiveAANoiseReport> {
  const startedAt = new Date().toISOString();
  const runId = "aa-" + startedAt.replace(/[^0-9]/g, "").slice(0, 14) + "-" + randomBytes(3).toString("hex");
  const outDir = resolve(opts.outDir);
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS;
  const tasks = opts.tasks ?? STAGE0_HARDER_CALIBRATION_TASKS;
  const log = opts.onProgress ?? ((s: string) => process.stderr.write(s + "\n"));

  let pass1Records: LiveTrialSessionRecord[] = [];
  let baselineSource = "self_two_pass";
  let baselineGstackSha: string | null = null;
  if (opts.baselineStage0Dir) {
    const baseDir = resolve(opts.baselineStage0Dir);
    const baseCheck = verifyStage0Bundle(baseDir);
    if (!baseCheck.ok) {
      throw new Error("E_VERIFIER: --baseline-stage0 failed bundle verification: " + baseCheck.errors.join("; "));
    }
    const baseSummaryPath = join(baseDir, "stage0-summary.json");
    if (!existsSync(baseSummaryPath)) {
      throw new Error("E_USAGE: --baseline-stage0 directory missing stage0-summary.json: " + baseDir);
    }
    const baseSummary = JSON.parse(readFileSync(baseSummaryPath, "utf8")) as Partial<Stage0SmokeRunReport>;
    validateBaselineStage0Summary(baseSummary);
    baselineGstackSha = baseSummary.gstack_pin!.commit_sha;

    const baseSessions = join(baseDir, "sessions.jsonl");
    if (!existsSync(baseSessions)) {
      throw new Error("E_USAGE: --baseline-stage0 directory missing sessions.jsonl: " + baseDir);
    }
    const allBase = readFileSync(baseSessions, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as LiveTrialSessionRecord);
    const taskIdSet = new Set(tasks.map((t) => t.task_id));
    const bareByTask = new Map<string, LiveTrialSessionRecord>();
    for (const r of allBase) {
      if (r.arm !== "bare" || !taskIdSet.has(r.task_id)) continue;
      if (bareByTask.has(r.task_id)) {
        throw new Error("E_USAGE: --baseline-stage0 contains duplicate bare record for task " + r.task_id);
      }
      if (r.model_id !== LIVE_CODEX_PIN.model_id || r.gstack_revision_sha !== baselineGstackSha) {
        throw new Error(
          "E_USAGE: --baseline-stage0 bare record for " +
            r.task_id +
            " disagrees with pinned model/gstack SHA",
        );
      }
      bareByTask.set(r.task_id, r);
    }
    if (bareByTask.size !== tasks.length) {
      throw new Error(
        "E_USAGE: --baseline-stage0 had " +
          bareByTask.size +
          "/" +
          tasks.length +
          " unique matching bare task records",
      );
    }
    pass1Records = tasks.map((t) => bareByTask.get(t.task_id)!);
    baselineSource = baseDir;
  }

  const claim = claimFreshOutputDir(outDir, runId);
  const { sessionsPath } = claim;

  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    try {
      if (existsSync(claim.sessionsPath) && statSync(claim.sessionsPath).size === 0) unlinkSync(claim.sessionsPath);
      if (existsSync(claim.claimPath)) unlinkSync(claim.claimPath);
    } catch {
      // best-effort release of fresh empty claim
    }
    throw new Error("E_KEY_MISSING: OPENAI_API_KEY is required for live A/A trials");
  }

  const selftest = runShippingEffectivenessSelftest();
  if (!selftest.ok) {
    throw new Error("E_RIG_RED: keyless shipping-effectiveness selftest failed");
  }
  const preflight = await runAstraPreflightProbe();
  if (!preflight.ok) {
    throw new Error("E_RIG_PROBE: " + preflight.verdict + ": " + preflight.detail);
  }
  const prepared = await prepareCodexArms({
    outDir,
    repoRoot: opts.repoRoot,
    gstackSource: opts.gstackSource,
    docker,
  });
  if (baselineGstackSha !== null && prepared.gstack_commit_sha !== baselineGstackSha) {
    throw new Error(
      "E_USAGE: prepared gstack commit SHA (" +
        prepared.gstack_commit_sha +
        ") disagrees with --baseline-stage0 (" +
        baselineGstackSha +
        ")",
    );
  }

  const ledgerDir = join(outDir, "ledger");
  const proxyDir = join(outDir, "proxy");
  mkdirSync(ledgerDir, { recursive: true });
  mkdirSync(proxyDir, { recursive: true });

  const pass2Records: LiveTrialSessionRecord[] = [];
  const aaCrashedTrials: PartialCrashReconciliation["crashed_trials"] = [];
  let abortedEarlyReason: string | null = null;
  let caughtErr: unknown = null;
  const { recordPath, localLedger, lease } = initObservationalLedger(ledgerDir, runId);
  let net: ReturnType<typeof createTrialNetwork> | null = null;
  let proxy: ReturnType<typeof startProxyContainer> | null = null;
  let settled = false;
  let settledClose: CloseFile | null = null;

  try {
    net = createTrialNetwork(docker);
    const mgmtToken = "gse_aa_" + randomBytes(24).toString("hex");
    proxy = startProxyContainer({
      image: prepared.trial_image,
      net,
      dir: proxyDir,
      ledger: localLedger.path,
      leaseId: lease.lease_id,
      managementToken: mgmtToken,
      retry: { attempts: 3, elapsed_ms: 300_000 },
      providerKeys: { OPENAI_API_KEY: apiKey },
      docker,
      cacheAwareReserve: true,
    });
    const control = new ProxyControl(proxy.socket, mgmtToken);

    try {
      const needPass1 = pass1Records.length === 0;
      const totalScheduled = needPass1 ? tasks.length * 2 : tasks.length;
      let ord = 0;

      if (needPass1) {
        for (const task of tasks) {
          ord++;
          const aa1TrialId = "bare-aa1-" + task.task_id;
          let executed: ExecuteLiveTrialResult;
          try {
            executed = await executeLiveTrial({
              runId,
              trialOrdinal: ord,
              totalScheduled,
              arm: "bare",
              task,
              trialId: aa1TrialId,
              outDir,
              prepared,
              netName: net.name,
              proxyBaseUrl: proxy.baseUrl,
              control,
              docker,
              timeoutMs,
              log,
            });
          } catch (trialErr) {
            const partial = trialErr instanceof MidTrialCrashError ? trialErr.partial : undefined;
            const underlying = trialErr instanceof MidTrialCrashError ? trialErr.causeError : trialErr;
            const crashRecord = buildMidTrialCrashRecord({
              runId,
              trialId: aa1TrialId,
              arm: "bare",
              task,
              prepared,
              error: underlying,
              partial,
            });
            pass1Records.push(crashRecord);
            aaCrashedTrials.push({
              trial_id: aa1TrialId,
              arm: "bare",
              task_id: task.task_id,
              opaque_trial_slug: partial?.opaqueTrialSlug ?? null,
              error: underlying instanceof Error ? underlying.message : String(underlying),
              observed_micros: partial?.micros ?? 0,
              wall_seconds: crashRecord.wall_seconds,
            });
            appendFileSync(sessionsPath, JSON.stringify(crashRecord) + "\n", "utf8");
            throw underlying;
          }
          pass1Records.push(executed.record);
          appendFileSync(sessionsPath, JSON.stringify(executed.record) + "\n", "utf8");
          const abortReason = shouldAbortStage0Schedule({
            termination: executed.record.termination,
            pinnedModelsOnly: executed.record.meter.pinned_models_only,
            nonPinnedModelObserved: executed.nonPinnedModelObserved,
            requestsCount: executed.record.meter.requests,
          });
          if (abortReason !== null) {
            abortedEarlyReason = abortReason;
            break;
          }
        }
      }

      if (abortedEarlyReason === null) {
        for (const task of tasks) {
          ord++;
          const aa2TrialId = "bare-aa2-" + task.task_id;
          let executed: ExecuteLiveTrialResult;
          try {
            executed = await executeLiveTrial({
              runId,
              trialOrdinal: ord,
              totalScheduled,
              arm: "bare",
              task,
              trialId: aa2TrialId,
              outDir,
              prepared,
              netName: net.name,
              proxyBaseUrl: proxy.baseUrl,
              control,
              docker,
              timeoutMs,
              log,
            });
          } catch (trialErr) {
            const partial = trialErr instanceof MidTrialCrashError ? trialErr.partial : undefined;
            const underlying = trialErr instanceof MidTrialCrashError ? trialErr.causeError : trialErr;
            const crashRecord = buildMidTrialCrashRecord({
              runId,
              trialId: aa2TrialId,
              arm: "bare",
              task,
              prepared,
              error: underlying,
              partial,
            });
            pass2Records.push(crashRecord);
            aaCrashedTrials.push({
              trial_id: aa2TrialId,
              arm: "bare",
              task_id: task.task_id,
              opaque_trial_slug: partial?.opaqueTrialSlug ?? null,
              error: underlying instanceof Error ? underlying.message : String(underlying),
              observed_micros: partial?.micros ?? 0,
              wall_seconds: crashRecord.wall_seconds,
            });
            appendFileSync(sessionsPath, JSON.stringify(crashRecord) + "\n", "utf8");
            throw underlying;
          }
          pass2Records.push(executed.record);
          appendFileSync(sessionsPath, JSON.stringify(executed.record) + "\n", "utf8");
          const abortReason = shouldAbortStage0Schedule({
            termination: executed.record.termination,
            pinnedModelsOnly: executed.record.meter.pinned_models_only,
            nonPinnedModelObserved: executed.nonPinnedModelObserved,
            requestsCount: executed.record.meter.requests,
          });
          if (abortReason !== null) {
            abortedEarlyReason = abortReason;
            break;
          }
        }
      }
    } catch (err) {
      caughtErr = err;
      abortedEarlyReason =
        abortedEarlyReason ?? ("E_INFRA_FAILURE: mid-run A/A exception: " + (err instanceof Error ? err.message : String(err)));
    }
  } finally {
    const activeProxy = proxy;
    proxy = null;
    try {
      if (activeProxy) {
        await recoverRun({
          stopProxy: () => activeProxy.stop(),
          journal: activeProxy.journal,
          ledger: localLedger,
          settle: () => {
            settledClose = settleLease(recordPath, localLedger, lease.lease_id);
            settled = true;
          },
        });
      } else if (!settled) {
        settledClose = settleLease(recordPath, localLedger, lease.lease_id);
        settled = true;
      }
    } finally {
      try {
        localLedger.close();
      } catch {
        // ignore
      }
      if (net) {
        removeTrialNetwork(net, docker);
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const summaryPath = join(outDir, "aa-summary.json");
  const aaCrashRecon = reconcilePartialCrashSpend({
    records: baselineSource === "self_two_pass" ? [...pass1Records, ...pass2Records] : pass2Records,
    crashedTrials: aaCrashedTrials,
    settledClose,
  });
  const baseReport = summarizeLiveAA({
    runId,
    startedAt,
    finishedAt,
    prepared,
    baselineSource,
    tasks,
    pass1Records,
    pass2Records,
    abortedEarlyReason,
    sessionsPath,
    summaryPath,
    partialCrash: aaCrashRecon.partial_crash,
  });
  const report: LiveAANoiseReport = {
    ...baseReport,
    settled_ledger_usd: aaCrashRecon.settled_ledger_usd,
    ...(aaCrashRecon.partial_crash ? { partial_crash: aaCrashRecon.partial_crash } : {}),
  };
  if (baselineSource !== "self_two_pass") {
    writeFileSync(
      join(outDir, "baseline-sessions.jsonl"),
      pass1Records.map((r) => JSON.stringify(r)).join("\n") + (pass1Records.length > 0 ? "\n" : ""),
      "utf8",
    );
  }
  writeTerminalSummary({
    outDir,
    summaryPath,
    summary: report,
    runId: "shipping-eff-aa-" + report.run_id,
    gstackSha: prepared.gstack_commit_sha,
    stoppedEarly: caughtErr !== null || abortedEarlyReason !== null,
    decision: aaDecision(report),
  });
  if (caughtErr !== null) throw caughtErr;
  return report;
}
