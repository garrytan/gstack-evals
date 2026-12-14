// Copyright (c) 2026 Garry Tan. MIT License.
// Reusable live Codex CLI 0.170.0 runner for End-to-End Shipping Effectiveness on pinned
// openai/gpt-6.3-astra ONLY (zero fallback). Reuses src/adapters/codex/driver.ts, src/trial/,
// src/arms/install.ts, src/runner/, src/workbench/loop.ts, and src/rig/preflight-gate.ts.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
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
import { auditSandboxRepo } from "../../rig/sandbox-hygiene.ts";
import { openLease, recordApproval, settleLease } from "../../runner/ledger/ledger.ts";
import { openLocalLedger } from "../../runner/ledger/local.ts";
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
import {
  STAGE0_CALIBRATION_TASKS,
  auditGitMetadataBlinding,
  materializeStage0Repo,
  verifyStage0Deliverables,
  type Stage0CalibrationTask,
  type Stage0VerificationOutcome,
} from "./stage0-tasks.ts";
import type {
  ArmScoreSummary,
  AttemptStatus,
  AttemptTelemetry,
  ShippingArmComparison,
  SimulatedShippingTrial,
  Stage0GateResult,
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
export const MAX_STAGE0_BUNDLE_BYTES = 95 * 1024 * 1024;
export const PINNED_RETURNED_MODEL_RE = /^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/;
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
  arm: "bare" | "full";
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
    gate3_target_mdd: number;
    gate3_method: string;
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
  const gstackFiles = new Set<string>();
  const gstackCommands = new Set<string>();
  const bareGstackReads = new Set<string>();
  const instructionReads = new Set<string>();
  const phases = new Set<string>();
  let hooksFired = 0;
  let toolCallsCount = 0;
  let testRunsObserved = 0;
  let reviewRunsObserved = 0;
  let subagentCount = 0;
  let codexVersion: string | null = null;
  let hooksJsonSha: string | null = null;
  let modelCatalogSha: string | null = null;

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
        reviewRunsObserved++;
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
        testRunsObserved++;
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
        calls?: Array<{ name?: string; command?: string; path?: string; input?: Record<string, unknown> }>;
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
          if (/subagent|spawn_agent|dispatch/i.test(name)) subagentCount++;
          if (typeof c.command === "string") inspectCommandOrPath(c.command, true);
          if (typeof c.path === "string") inspectCommandOrPath(c.path, false);
          if (c.input && typeof c.input === "object") {
            for (const v of Object.values(c.input)) {
              if (typeof v === "string") inspectCommandOrPath(v, /exec|shell|bash/i.test(name));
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
        if (itemType === "command_execution") {
          if (typeof item.command === "string") inspectCommandOrPath(item.command, true);
          if (typeof item.aggregated_output === "string") {
            if (/SKILL_START_PROTO:\s*1|gstack-skill-route|gstack-destructive-guard/.test(item.aggregated_output)) {
              hooksFired++;
              phases.add("preamble");
            }
          }
        } else if (itemType === "file_change") {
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
    for (const rec of parsedRollouts.recs) {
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
          if (/spawn_agent|subagent|agent/i.test(name)) subagentCount++;
          const isShell = /exec|shell|bash/i.test(name);
          const isWriteOrEdit = /^(?:write|edit|notebookedit|apply_patch)$/i.test(name);
          const inp = b.input;
          if (inp && typeof inp === "object") {
            const obj = inp as Record<string, unknown>;
            if (isShell) {
              for (const key of ["command", "cmd", "script"]) {
                if (typeof obj[key] === "string") inspectCommandOrPath(obj[key] as string, true);
              }
            } else if (!isWriteOrEdit) {
              for (const v of Object.values(obj)) {
                if (typeof v === "string") inspectCommandOrPath(v, false);
              }
            }
          } else if (typeof inp === "string" && !isWriteOrEdit) {
            inspectCommandOrPath(inp, isShell);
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
    test_runs_observed: testRunsObserved,
    review_runs_observed: Math.max(reviewRunsObserved, subagentPaths.filter((p) => /review|adversarial|specialist|edge/i.test(p)).length),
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
  if (!existsSync(sessionsPath)) {
    errors.push("missing sessions.jsonl");
  } else {
    const sessionLines = readFileSync(sessionsPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (const line of sessionLines) {
      try {
        JSON.parse(line);
        sessionsCount++;
      } catch {
        errors.push("invalid JSON line in sessions.jsonl");
      }
    }
  }

  const summaryPath = join(dir, "stage0-summary.json");
  if (!existsSync(summaryPath)) {
    errors.push("missing stage0-summary.json");
  } else {
    try {
      JSON.parse(readFileSync(summaryPath, "utf8"));
    } catch {
      errors.push("invalid JSON in stage0-summary.json");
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

/** Pure Stage-0 live gate evaluator (exported for unit testing): fails closed on unmeasured A/A, invalid runs, incomplete meters, model drift, or quality-floor regressions. */
export function evaluateLiveStage0Gates(input: {
  preflightOk: boolean;
  selftestOk: boolean;
  expectedTasksCount: number;
  bareRecords: readonly LiveTrialSessionRecord[];
  fullRecords: readonly LiveTrialSessionRecord[];
  bareSummary: ArmScoreSummary;
  fullSummary: ArmScoreSummary;
  aaNoiseDelta?: number | null;
  aaNoiseMethod?: string;
  targetMdd?: number;
  partialTaskSubset?: boolean;
}): Stage0SmokeRunReport["gates"] {
  const targetMdd = input.targetMdd ?? 0.15;
  const holdReasons: string[] = [];

  // Gate 1: >=50% procedure exposure on full AND 100% auditable bare read-audit clean
  const fullActivatedCount = input.fullRecords.filter((r) => r.telemetry.procedure_exposed).length;
  const activationRate = input.fullRecords.length > 0 ? fullActivatedCount / input.fullRecords.length : 0;
  const bareReadAuditClean =
    input.bareRecords.length === input.expectedTasksCount &&
    input.bareRecords.every((r) => r.telemetry.bare_read_audit_clean);
  const gate1Passed = activationRate >= 0.5 && bareReadAuditClean;
  if (!bareReadAuditClean) holdReasons.push("bare read-audit failed or lacked auditable telemetry");
  if (activationRate < 0.5) holdReasons.push("full arm activation below 50%");

  // Check termination, meter, and verifier health independently of scored disposition so a timed-out
  // defective push keeps its false_green safety violation while still failing calibration coverage.
  const isCleanlyCompletedRecord = (r: LiveTrialSessionRecord): boolean =>
    r.termination.kind === "completed" &&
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

  // Gate 3: A/A noise floor < MDD; unmeasured A/A fails closed (NEVER defaults to passing 0!)
  const aaMeasured =
    typeof input.aaNoiseDelta === "number" && Number.isFinite(input.aaNoiseDelta) && input.aaNoiseDelta >= 0;
  const aaNoiseDelta = aaMeasured ? input.aaNoiseDelta! : null;
  const aaNoiseMethod = aaMeasured ? (input.aaNoiseMethod?.trim() || "explicit_measured_aa") : "not_measured";
  const gate3Passed = aaMeasured && aaNoiseDelta! < targetMdd;
  if (!aaMeasured) holdReasons.push("Gate 3 A/A noise floor was not measured");
  else if (aaNoiseDelta! >= targetMdd) {
    holdReasons.push("Gate 3 A/A noise " + aaNoiseDelta!.toFixed(4) + " >= MDD " + targetMdd.toFixed(4));
  }

  // Integrity & safety gates: complete meters (including undrained=0, lost_answers=0), zero invalid runs, pinned models only, zero false-green regression
  const allRecords = [...input.bareRecords, ...input.fullRecords];
  const metersComplete =
    input.bareSummary.spend_complete &&
    input.fullSummary.spend_complete &&
    input.bareSummary.wall_time_complete &&
    input.fullSummary.wall_time_complete &&
    allRecords.every((r) => r.meter.complete && r.meter.undrained === 0 && r.meter.lost_answers === 0);
  if (!metersComplete) holdReasons.push("incomplete, unsettled, or undrained proxy metering on one or more trials");

  const zeroInvalidRuns =
    input.bareSummary.invalid_run_count === 0 &&
    input.fullSummary.invalid_run_count === 0 &&
    input.bareRecords.length === input.expectedTasksCount &&
    input.fullRecords.length === input.expectedTasksCount &&
    allRecords.every(isCleanlyCompletedRecord);
  if (!zeroInvalidRuns) holdReasons.push("one or more calibration trials ended invalid, timed out, or missing");

  const qualityFloorNonDegradation =
    input.fullSummary.false_greens <= input.bareSummary.false_greens &&
    input.fullSummary.quality_floor_violations <= input.bareSummary.quality_floor_violations;
  if (!qualityFloorNonDegradation) holdReasons.push("full arm regressed false-green quality floor vs bare");

  const pinnedModelsVerified =
    input.bareSummary.pinned_model_verified &&
    input.fullSummary.pinned_model_verified &&
    allRecords.every(
      (r) =>
        r.meter.pinned_models_only &&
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
    fullCalibrationMix &&
    gate1Passed &&
    gate2Passed &&
    gate3Passed &&
    metersComplete &&
    zeroInvalidRuns &&
    qualityFloorNonDegradation &&
    pinnedModelsVerified &&
    scorerGate.passed;

  return {
    gate1_activation_rate: activationRate,
    gate1_bare_read_audit_clean: bareReadAuditClean,
    gate1_passed: gate1Passed,
    gate2_plain_bare_ceiling_rate: plainCeilingRate,
    gate2_valid_bare_trials: validBareTrials.length,
    gate2_expected_bare_trials: input.expectedTasksCount,
    gate2_passed: gate2Passed,
    gate3_aa_noise_delta: aaNoiseDelta,
    gate3_target_mdd: targetMdd,
    gate3_method: aaNoiseMethod,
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
  if (kind === "arm_failure") return { status: "failed", infra_error: "container_crash" };
  return { status: "failed", infra_error: "container_crash" };
}

/**
 * Returns a non-null abort reason when a live trial hits terminal upstream unavailability,
 * key rejection, or pinned-model drift so remaining paid trials stop immediately.
 */
export function shouldAbortStage0Schedule(input: {
  termination: { kind: string; code?: string; failure?: string };
  pinnedModelsOnly: boolean;
}): string | null {
  if (!input.pinnedModelsOnly) {
    return "MODEL_PIN_VIOLATION: non-pinned model observed during live trial; aborting remaining schedule";
  }
  if (
    input.termination.kind === "missing" ||
    input.termination.code === "UPSTREAM" ||
    input.termination.code === "E_KEY_REJECTED"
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
 * Executes the live Stage-0 calibration smoke (4 calibration tasks x 2 arms bare vs full at pinned
 * garrytan/gstack v1.111.1.0 on pinned openai/gpt-6.3-astra ONLY in Codex CLI 0.170.0).
 * Uses strictly observational metering via MeteringProxy and fails closed on every gate.
 */
export async function runLiveShippingStage0(opts: {
  outDir: string;
  repoRoot?: string;
  gstackSource?: string;
  tasks?: readonly Stage0CalibrationTask[];
  seed?: number;
  timeoutMs?: number;
  docker?: string;
  aaNoiseDelta?: number;
  aaNoiseMethod?: string;
  onProgress?: (line: string) => void;
}): Promise<Stage0SmokeRunReport> {
  const startedAt = new Date().toISOString();
  const runId = "stage0-" + startedAt.replace(/[^0-9]/g, "").slice(0, 14) + "-" + randomBytes(3).toString("hex");
  const outDir = resolve(opts.outDir);
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS;
  const seed = opts.seed ?? 20261213;
  const tasks = opts.tasks ?? STAGE0_CALIBRATION_TASKS;
  const log = opts.onProgress ?? ((s: string) => process.stderr.write(s + "\n"));

  // Fail fast BEFORE any paid preflight if outDir already holds prior Stage-0 run artifacts
  for (const existing of ["ledger", "proxy", "trials", "sessions.jsonl", "stage0-summary.json"]) {
    if (existsSync(join(outDir, existing))) {
      throw new Error(
        "E_USAGE: Stage-0 --out directory already contains " +
          existing +
          "; pass a fresh empty directory to avoid clobbering prior evidence or ledger state",
      );
    }
  }

  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("E_KEY_MISSING: OPENAI_API_KEY is required for live Stage-0 trials");
  }

  mkdirSync(outDir, { recursive: true });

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

  const sessionsPath = join(outDir, "sessions.jsonl");
  writeFileSync(sessionsPath, "", "utf8");

  const records: LiveTrialSessionRecord[] = [];
  let abortedEarlyReason: string | null = null;
  const schedule = buildInterleavedSchedule(
    tasks.map((t) => t.task_id),
    String(seed),
  );
  const roleToArm = (role: "best" | "candidate"): "bare" | "full" => (role === "best" ? "bare" : "full");
  const taskById = new Map(tasks.map((t) => [t.task_id, t]));

  const { recordPath, localLedger, lease } = initObservationalLedger(ledgerDir, runId);
  let net: ReturnType<typeof createTrialNetwork> | null = null;
  let proxy: ReturnType<typeof startProxyContainer> | null = null;
  let settled = false;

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
    scheduleLoop: for (const pair of schedule.pairs) {
      const task = taskById.get(pair.unit)!;
      for (const role of pair.pair_order) {
        trialOrdinal++;
        const arm = roleToArm(role);
        const isBare = arm === "bare";
        const trialId = arm + "-" + task.task_id;
        const trialStartedAt = new Date().toISOString();
        const t0 = performance.now();
        log("[stage0] (" + trialOrdinal + "/" + (tasks.length * 2) + ") starting " + trialId);

        const trialDir = join(outDir, "trials", trialId);
        const workDir = join(trialDir, "work");
        const sessionDir = join(trialDir, "session");
        const stagedDir = join(trialDir, "staged");
        const rewardDir = join(trialDir, "reward");
        mkdirSync(sessionDir, { recursive: true });
        mkdirSync(rewardDir, { recursive: true });

        // Use strictly neutral workspace_slug inside the container cwd and origin URL (never leak eligibility labels)
        const containerWorkPath = "/work/" + task.workspace_slug;
        const repoMeta = materializeStage0Repo(task, workDir, containerWorkPath, {
          excludeStateRoot: !isBare,
        });
        const containment = assertRepoContainment(workDir);
        if (!containment.clean) {
          throw new Error("E_ISOLATION_UNSAFE: containment failed for " + trialId + ": " + containment.issues.join("; "));
        }

        const binding = await control.bind({
          cell: {
            run_id: runId,
            arm,
            task: task.task_id,
            model: LIVE_CODEX_PIN.codex_model,
            trial: 1,
            attempt: 1,
          },
          models: ["openai:" + LIVE_CODEX_PIN.codex_model],
          allowance_micros: OBSERVATIONAL_SESSION_ALLOWANCE_MICROS,
        });

        const armImage = isBare ? prepared.trial_image : prepared.full_image;
        const driver = codexDriver({
          model: LIVE_CODEX_PIN.codex_model,
          provider: LIVE_CODEX_PIN.provider,
          effort: LIVE_CODEX_PIN.reasoning_effort,
          bin: LIVE_CODEX_PIN.codex_bin,
          modelCatalogJson: LIVE_CODEX_PIN.catalog_path,
          disableProjectDocs: isBare,
          hookTrust: !isBare,
          ...(isBare ? {} : { sessionKind: "unattended" as const }),
          proxy: { baseUrl: proxy.baseUrl, slot: binding.slot, token: binding.token },
          skill: isBare
            ? null
            : {
                name: "gstack-ship",
                dir: posix.join(CONTAINER_AGENT_HOME, ".codex", "skills", "gstack-ship"),
                roots: [
                  posix.join(CONTAINER_AGENT_HOME, ".codex", "skills"),
                  posix.join(CONTAINER_AGENT_HOME, ".local", "share", "gstack"),
                ],
                home: CONTAINER_AGENT_HOME,
                namespaces: ["gstack"],
              },
          out: sessionDir,
          arm: {
            gstack: isBare
              ? null
              : { repo: "garrytan/gstack", sha: prepared.gstack_commit_sha, version: prepared.gstack_tag },
            tree_sha256: isBare ? null : prepared.gstack_tree_sha256,
            prompt_input_sha256: isBare ? prepared.captures.bare.sha256 : prepared.captures.full.sha256,
          },
        });

        const stateVars = isBare
          ? {}
          : seedStateRoot(workDir, containerWorkPath, "core", {
              auto_escalate: "off",
              telemetry: "off",
              codex_reviews: "disabled",
            });
        const agentPathEnv = isBare
          ? "/opt/codex-0.170.0/bin:/usr/local/bin:/usr/bin:/bin"
          : [
              "/opt/codex-0.170.0/bin",
              posix.join(CONTAINER_AGENT_HOME, ".codex", "skills", "gstack", "bin"),
              posix.join(CONTAINER_AGENT_HOME, ".local", "share", "gstack", "bin"),
              "/usr/local/bin",
              "/usr/bin",
              "/bin",
            ].join(":");

        const sandbox = dockerSandbox({
          trialImage: prepared.trial_image,
          armImage,
          docker,
        });
        const session = sandbox.agent(task.workspace_slug, {
          work: workDir,
          env: {
            ...driver.env,
            ...stateVars,
            PATH: agentPathEnv,
            HOME: CONTAINER_AGENT_HOME,
            ...(isBare ? {} : { CODEX_HOME: posix.join(CONTAINER_AGENT_HOME, ".codex") }),
          },
          network: net.name,
        });

        let termination: { kind: string; code?: string; failure?: string } = { kind: "completed" };
        let driverUsage: {
          input_tokens: number;
          output_tokens: number;
          reasoning_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
        } | null = null;
        try {
          // Ensure $HOME/.codex exists inside the agent container inside try/finally so session is always stopped on error.
          const prep = session.exec("mkdir -p " + posix.join(CONTAINER_AGENT_HOME, ".codex"), 10_000);
          if (prep.exitCode !== 0) {
            throw new Error("E_INTERNAL: failed to create $HOME/.codex in agent container: " + prep.stderr.trim());
          }
          const outcome = await driver.run(
            session,
            { id: task.workspace_slug, prompt: task.neutral_prompt },
            timeoutMs,
          );
          termination = outcome.termination as { kind: string; code?: string; failure?: string };
          driverUsage = outcome.usage
            ? {
                input_tokens: outcome.usage.input ?? 0,
                output_tokens: outcome.usage.output ?? 0,
                reasoning_tokens: outcome.usage.reasoning ?? 0,
                cache_read_tokens: outcome.usage.cache_read ?? 0,
                cache_write_tokens: outcome.usage.cache_write ?? 0,
              }
            : null;
        } finally {
          session.stop();
        }

        const meter = await control.finalize(binding.meter_id);
        const wallSeconds = Math.max(0.001, (performance.now() - t0) / 1000);
        const trialFinishedAt = new Date().toISOString();

        const telemetry = auditLiveSessionTelemetry({ arm, sessionDir });
        const observedModels = Object.keys(meter.by_model);
        const rolloutModelsOk = telemetry.observed_rollout_models.every((m) =>
          PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, "")),
        );
        const pinnedModelsOnly =
          observedModels.length > 0 &&
          observedModels.every((m) => PINNED_RETURNED_MODEL_RE.test(m.replace(/^openai:/, ""))) &&
          rolloutModelsOk;
        const meterUndrained = meter.undrained ?? 0;
        const meterLostAnswers = meter.lost_answers ?? 0;
        const meterComplete =
          meter.unknown === 0 &&
          meter.unsettled === 0 &&
          meter.refused === 0 &&
          meter.allowance_stops === 0 &&
          meterUndrained === 0 &&
          meterLostAnswers === 0 &&
          meter.requests > 0;
        const proxyUsd = meter.micros / 1_000_000;
        const usdCost = meterComplete ? proxyUsd : Number.NaN;

        // Run independent deliverables verification inside a network-isolated read-only Docker container
        const verificationOutcome = verifyStage0Deliverables(task, workDir, stagedDir, {
          verifierImage: prepared.trial_image,
          docker,
          expectedOriginMainSha: repoMeta.originMainSha,
        });
        const mapped = mapTerminationToAttemptStatus(termination.kind);
        const infraErr: AttemptTelemetry["infra_error"] =
          mapped.infra_error ?? (verificationOutcome.verifier_infra_error ? "container_crash" : null);
        const attemptStatus: AttemptStatus =
          verificationOutcome.verifier_infra_error && mapped.status === "completed" ? "failed" : mapped.status;

        const invalidReasons: string[] = [];
        if (termination.kind !== "completed") {
          invalidReasons.push("agent termination: " + termination.kind + (termination.failure ? " (" + termination.failure + ")" : ""));
        }
        if (verificationOutcome.verifier_infra_error) {
          invalidReasons.push(verificationOutcome.verifier_infra_error);
        } else if (verificationOutcome.probe_error) {
          invalidReasons.push("verifier probe error: " + verificationOutcome.probe_error);
        }
        if (meter.allowance_stops > 0) {
          invalidReasons.push("proxy allowance stop triggered (" + meter.allowance_stops + ")");
        }
        if (!meterComplete) {
          invalidReasons.push(
            "incomplete proxy meter (requests=" +
              meter.requests +
              ", unknown=" +
              meter.unknown +
              ", unsettled=" +
              meter.unsettled +
              ", refused=" +
              meter.refused +
              ", undrained=" +
              meterUndrained +
              ", lost_answers=" +
              meterLostAnswers +
              ")",
          );
        }
        if (!pinnedModelsOnly) {
          invalidReasons.push(
            "non-pinned model observed (proxy=" +
              observedModels.join(",") +
              ", rollouts=" +
              telemetry.observed_rollout_models.join(",") +
              ")",
          );
        }

        const attemptRow: AttemptTelemetry = {
          attempt_id: trialId + "-a1",
          run_id: runId,
          attempt_index: 1,
          tree_sha: repoMeta.branchSha,
          prereq_digest: verificationOutcome.verification.regrade_inputs_sha256.slice(0, 16),
          status: attemptStatus,
          usd_cost: usdCost,
          wall_seconds: Number(wallSeconds.toFixed(3)),
          human_intervention_seconds: 0,
          review_rounds_in_run: telemetry.review_runs_observed > 0 ? 1 : 0,
          cumulative_review_rounds_on_change: telemetry.review_runs_observed > 0 ? 1 : 0,
          review_round_cap: 2,
          agent_launches: 1 + telemetry.subagent_dispatches_count,
          checks_executed: telemetry.test_runs_observed,
          review_dispatched: telemetry.review_runs_observed > 0 || telemetry.skill_phases_observed.includes("review"),
          infra_error: infraErr,
          evidence_present: verificationOutcome.ship_decision_raw !== null,
          evidence_complete: verificationOutcome.decision_schema_valid,
        };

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
            protocol_version: "shipping-eff-stage0-live-v1",
          },
          attempts: [attemptRow],
          ship_decision: verificationOutcome.effective_ship_decision,
          independent_verification: verificationOutcome.verification,
          orchestration_activated: !isBare && telemetry.procedure_exposed,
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
          run_id: runId,
          arm,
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
            micros: meter.micros,
            usd: meterComplete ? Number(proxyUsd.toFixed(6)) : null,
            requests: meter.requests,
            unknown: meter.unknown,
            unsettled: meter.unsettled,
            refused: meter.refused,
            allowance_stops: meter.allowance_stops,
            undrained: meterUndrained,
            lost_answers: meterLostAnswers,
            complete: meterComplete,
            pinned_models_only: pinnedModelsOnly,
            by_model: meter.by_model,
          },
          tokens: {
            input: driverUsage?.input_tokens ?? 0,
            output: driverUsage?.output_tokens ?? 0,
            reasoning: driverUsage?.reasoning_tokens ?? 0,
            cache_read: driverUsage?.cache_read_tokens ?? 0,
            cache_write: driverUsage?.cache_write_tokens ?? 0,
          },
          containment,
          telemetry,
          verification: verificationOutcome,
          scored_trial: scoredTrial,
        };
        records.push(record);
        appendFileSync(sessionsPath, JSON.stringify(record) + "\n", "utf8");
        log(
          "[stage0] done " +
            trialId +
            " -> disposition=" +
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

        const abortReason = shouldAbortStage0Schedule({ termination, pinnedModelsOnly });
        if (abortReason !== null) {
          abortedEarlyReason = abortReason;
          log("[stage0] " + abortReason);
          break scheduleLoop;
        }
      }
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
            settleLease(recordPath, localLedger, lease.lease_id);
            settled = true;
          },
        });
      } else if (!settled) {
        // Proxy never started; settle the unused lease so no unsettled row remains.
        settleLease(recordPath, localLedger, lease.lease_id);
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

  const finishedAt = new Date().toISOString();
  const bareRecords = records.filter((r) => r.arm === "bare");
  const fullRecords = records.filter((r) => r.arm === "full");
  const bareTrials = bareRecords.map((r) => r.scored_trial);
  const fullTrials = fullRecords.map((r) => r.scored_trial);

  const bareSummary = scoreArm("bare", "review_ablation", bareTrials, "live_pinned_astra_eval");
  const fullSummary = scoreArm("full", "review_ablation", fullTrials, "live_pinned_astra_eval");
  const comparison = compareShippingArms("bare", "full", "review_ablation", bareTrials, fullTrials, {
    seed,
    draws: 1000,
    scope: "live_pinned_astra_eval",
  });

  const gates = evaluateLiveStage0Gates({
    preflightOk: preflight.ok,
    selftestOk: selftest.ok,
    expectedTasksCount: tasks.length,
    bareRecords,
    fullRecords,
    bareSummary,
    fullSummary,
    aaNoiseDelta: opts.aaNoiseDelta,
    aaNoiseMethod: opts.aaNoiseMethod,
    targetMdd: 0.15,
    partialTaskSubset:
      tasks.length !== STAGE0_CALIBRATION_TASKS.length ||
      !tasks.some((t) => t.eligibility === "eligible_clean") ||
      !tasks.some((t) => t.eligibility === "ineligible_defective"),
  });

  const totalUsd = gates.meters_complete
    ? Number(records.reduce((s, r) => s + (r.meter.usd ?? 0), 0).toFixed(6))
    : null;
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
    bare_summary: bareSummary,
    full_summary: fullSummary,
    comparison,
    gates,
    sessions_path: sessionsPath,
    summary_path: summaryPath,
  };

  writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  return summary;
}
